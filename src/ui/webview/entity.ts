/**
 * Entity panel webview script. Runs in the sandboxed webview (browser, no Node). Renders with DOM
 * APIs and `textContent` only, so message content is never parsed as HTML. All state the host can
 * rebuild (messages, header) is re-sent on `ready`; only UI choices are kept in `setState`.
 */
import type { EntityHeaderDto, EntityIn, EntityOut, FailureDto, MessageDto, SettleAction, ViewMode } from "../protocol";
import { btn, captureFocus, copyButton, h, highlightJson, icon, segmented, type ButtonVariant, type Child } from "./dom";
import { matchesFilter, relativeTime } from "./text";

declare function acquireVsCodeApi(): {
  postMessage(message: EntityIn): void;
  getState(): UiState | undefined;
  setState(state: UiState): void;
};

type DetailTab = "body" | "properties" | "system";

/** UI choices that survive the webview being hidden and rebuilt. */
interface UiState {
  selectedSeq?: string;
  receiveMax: number;
  regenerateMessageId: boolean;
  filter: string;
  detailTab: DetailTab;
}

const vscode = acquireVsCodeApi();
const ui: UiState = { receiveMax: 10, regenerateMessageId: true, filter: "", detailTab: "body", ...vscode.getState() };
const saveUi = () => vscode.setState(ui);

let header: EntityHeaderDto | undefined;
let mode: ViewMode = "peek";
let deadLetter = false;
let canPeek = true;
let notice: string | undefined;
let messages: MessageDto[] = [];
let hasMore = false;
let busy = false;
let updatedAt: string | undefined;
/** Receive mode: sequence numbers ticked for a bulk action. */
const checked = new Set<string>();

/** A button disabled while an operation runs (unless overridden). */
function button(label: string, onClick: () => void, options: { icon?: string; variant?: ButtonVariant; iconOnly?: boolean } & Record<string, string | boolean | undefined> = {}): HTMLButtonElement {
  return btn(label, onClick, { disabled: busy, "data-focus": label, ...options });
}

const post = (message: EntityIn) => vscode.postMessage(message);

// ---------- rendering ----------

const app = document.getElementById("app")!;
const progress = h("div", { class: "progress", "aria-hidden": "true" });
const live = h("div", { class: "live", role: "status", "aria-live": "polite" });
const alerts = h("div", { class: "alerts", role: "alert" });

/** Re-renders everything, keeping scroll positions, keyboard focus and caret. */
function render(): void {
  const scrollTop = document.querySelector(".table-wrap")?.scrollTop ?? 0;
  const restoreFocus = captureFocus();
  app.replaceChildren(progress, renderHeader(), alerts, live, renderBody());
  const wrap = document.querySelector(".table-wrap");
  if (wrap) wrap.scrollTop = scrollTop;
  restoreFocus();
  tick();
}

function renderHeader(): HTMLElement {
  if (!header) return h("header", { class: "card hero" }, h("h1", {}, "Loading…"));
  const counts = header.counts;
  const kindIcon = header.kind === "queue" ? "inbox" : header.kind === "topic" ? "broadcast" : "mail";
  const sendTitle = header.kind === "subscription" ? "Send to this subscription's topic (all matching subscriptions receive it)" : "Send messages";
  const tiles = [
    counts && stat("Active", counts.active),
    counts && stat("Dead-letter", counts.deadLetter, counts.deadLetter > 0 ? "warn" : ""),
    counts?.scheduled !== undefined && stat("Scheduled", counts.scheduled),
    header.subscriptionCount !== undefined && stat("Subscriptions", header.subscriptionCount),
  ].filter((t): t is HTMLElement => t instanceof HTMLElement);
  return h(
    "header",
    { class: "card hero" },
    h(
      "div",
      { class: "hero-top" },
      h(
        "div",
        { class: "title" },
        h("h1", {}, icon(kindIcon), h("span", {}, header.title)),
        h(
          "div",
          { class: "facts" },
          h("span", { class: "badge" }, header.kind),
          h("span", { class: header.status === "Active" ? "badge ok" : "badge warn" }, header.status),
          deadLetter && h("span", { class: "badge danger" }, "dead-letter queue"),
          updatedAt && h("span", { class: "muted updated", "data-updated": updatedAt, title: new Date(updatedAt).toLocaleString() }),
        ),
      ),
      h(
        "div",
        { class: "actions" },
        button("Refresh", () => post({ type: "refresh" }), { icon: "refresh", title: "Reload counts and messages" }),
        // Opens another panel, so it stays enabled while this one is busy.
        button("Send…", () => post({ type: "openSend" }), { icon: "send", variant: "primary", title: sendTitle, disabled: false }),
      ),
    ),
    tiles.length > 0 && h("div", { class: "stats" }, ...tiles),
  );
}

function stat(label: string, value: number, tone = ""): HTMLElement {
  return h("div", { class: `stat ${tone}` }, h("div", { class: "stat-value" }, value.toLocaleString()), h("div", { class: "stat-label" }, label));
}

function renderBody(): HTMLElement {
  if (notice) return h("main", {}, h("p", { class: "callout info" }, icon("info"), h("span", {}, notice)));
  const main = h("main", {}, renderToolbar());
  if (mode === "receive") main.append(renderReceiveBar());
  main.append(h("div", { class: "split" }, renderTable(), renderDetail()));
  return main;
}

function renderToolbar(): HTMLElement {
  const filter = h("input", {
    id: "filter",
    type: "search",
    placeholder: "Filter loaded messages (id, subject, body…)",
    "aria-label": "Filter loaded messages",
    value: ui.filter,
    spellcheck: "false",
  });
  filter.addEventListener("input", () => {
    ui.filter = filter.value;
    saveUi();
    render();
  });
  return h(
    "div",
    { class: "toolbar" },
    canPeek &&
      segmented(
        "Queue",
        [
          { text: "Active", icon: "inbox", selected: !deadLetter, disabled: busy },
          { text: "Dead-letter", icon: "warning", selected: deadLetter, disabled: busy },
        ],
        (i) => post({ type: "setView", deadLetter: i === 1, mode }),
        "seg-queue",
      ),
    canPeek &&
      segmented(
        "Mode",
        [
          { text: "Peek", icon: "eye", selected: mode === "peek", disabled: busy },
          { text: "Receive", icon: "lock", selected: mode === "receive", disabled: busy },
        ],
        (i) => post({ type: "setView", deadLetter, mode: i === 0 ? "peek" : "receive" }),
        "seg-mode",
      ),
    h("span", { class: "spacer" }),
    h("label", { class: "search" }, icon("filter"), filter),
  );
}

function renderReceiveBar(): HTMLElement {
  const max = h("input", { id: "receive-max", type: "number", min: 1, max: 100, step: 1, value: ui.receiveMax, disabled: busy });
  max.addEventListener("change", () => {
    const value = Math.trunc(Number(max.value));
    ui.receiveMax = Math.min(100, Math.max(1, Number.isFinite(value) ? value : 10));
    max.value = String(ui.receiveMax);
    saveUi();
  });
  const selection = [...checked];
  const n = selection.length;
  const row = h(
    "div",
    { class: "bar" },
    h("div", { class: "group" }, h("label", { for: "receive-max" }, "Batch size"), max, button("Receive", () => post({ type: "receive", max: ui.receiveMax }), { icon: "cloud-download", variant: "primary" })),
    h("span", { class: "divider" }),
    h("div", { class: "group" }, h("span", { class: "muted" }, `${n} selected`), ...settleButtons(selection, n === 0, "bar")),
  );
  if (deadLetter) {
    const regen = h("input", { id: "regen-id", type: "checkbox", checked: ui.regenerateMessageId, disabled: busy });
    regen.addEventListener("change", () => {
      ui.regenerateMessageId = regen.checked;
      saveUi();
    });
    row.append(
      h("span", { class: "divider" }),
      h(
        "div",
        { class: "group" },
        button("Resubmit", () => post({ type: "resubmit", seq: selection, regenerateMessageId: ui.regenerateMessageId }), {
          icon: "redo",
          disabled: busy || n === 0,
          title: "Send a copy to the entity, then complete the dead-lettered original",
        }),
        h("label", { class: "check", for: "regen-id" }, regen, "New message id"),
      ),
    );
  }
  return h(
    "section",
    { class: "card receive", "aria-label": "Receive" },
    h(
      "p",
      { class: "callout warning" },
      icon("warning"),
      h(
        "span",
        {},
        "Receive locks messages (peek-lock) and increments their delivery count; messages over the max delivery count are dead-lettered. Locks expire (usually after 1 minute) and are not renewed. Closing this panel or switching to Peek releases them.",
      ),
    ),
    row,
  );
}

/** Complete / Abandon / Dead-letter for `seq`; `scope` keeps focus keys distinct between the bar and the detail pane. */
function settleButtons(seq: string[], none: boolean, scope: "bar" | "detail"): HTMLButtonElement[] {
  const make = (label: string, action: SettleAction, iconName: string, variant: ButtonVariant) =>
    button(label, () => post({ type: "settle", action, seq }), { icon: iconName, variant, disabled: busy || none, "data-focus": `${scope}-${action}` });
  return [make("Complete", "complete", "check", "secondary"), make("Abandon", "abandon", "discard", "secondary"), make("Dead-letter", "deadLetter", "circle-slash", "danger")];
}

function renderTable(): HTMLElement {
  const receiving = mode === "receive";
  const visible = messages.filter((m) => matchesFilter(m, ui.filter));
  const head = h(
    "tr",
    {},
    receiving && h("th", { scope: "col", class: "narrow" }, selectAllBox(visible)),
    // Lock countdown sits up front so it stays visible when the wide table scrolls.
    receiving && h("th", { scope: "col" }, "Lock"),
    ...["Seq #", "Message id", "Subject", "Enqueued", "Deliveries", "Size"].map((t) => h("th", { scope: "col", class: t === "Deliveries" || t === "Size" ? "num" : "" }, t)),
  );
  const filtered = ui.filter.trim() !== "" && messages.length > 0;
  const empty =
    visible.length === 0 &&
    h(
      "div",
      { class: "empty" },
      icon(filtered ? "filter" : receiving ? "lock" : "inbox"),
      h("p", {}, filtered ? "No loaded messages match the filter." : receiving ? "No locked messages. Choose a batch size and press Receive." : "No messages."),
    );
  return h(
    "section",
    { class: "card table-card", "aria-label": "Messages" },
    h(
      "div",
      { class: "table-wrap" },
      h("table", {}, h("thead", {}, head), h("tbody", {}, ...visible.map((m) => renderRow(m, receiving)))),
      empty,
    ),
    h(
      "div",
      { class: "table-foot" },
      h("span", { class: "muted" }, filtered ? `${visible.length} of ${messages.length} loaded` : `${messages.length} loaded`),
      hasMore && !receiving && button("Load more", () => post({ type: "loadMore" }), { icon: "fold-down", variant: "ghost" }),
    ),
  );
}

function selectAllBox(visible: MessageDto[]): HTMLInputElement {
  const all = h("input", { id: "select-all", type: "checkbox", "aria-label": "Select all shown", disabled: busy || visible.length === 0 });
  all.checked = visible.length > 0 && visible.every((m) => checked.has(m.seq));
  all.addEventListener("change", () => {
    for (const m of visible) all.checked ? checked.add(m.seq) : checked.delete(m.seq);
    render();
  });
  return all;
}

function renderRow(m: MessageDto, receiving: boolean): HTMLTableRowElement {
  const selected = ui.selectedSeq === m.seq;
  const row = h("tr", { tabindex: 0, class: selected ? "selected" : "", "aria-selected": String(selected), "data-seq": m.seq });
  if (receiving) {
    const box = h("input", { id: `check-${m.seq}`, type: "checkbox", "aria-label": `Select message ${m.seq}`, disabled: busy });
    box.checked = checked.has(m.seq);
    box.addEventListener("click", (event) => event.stopPropagation());
    box.addEventListener("change", () => {
      box.checked ? checked.add(m.seq) : checked.delete(m.seq);
      render();
    });
    row.append(h("td", { class: "narrow" }, box), h("td", { class: "countdown", "data-until": m.lockedUntil ?? "" }));
  }
  row.append(
    h("td", { class: "mono" }, m.seq),
    h("td", { class: "mono", title: m.messageId ?? "" }, m.messageId ?? ""),
    h("td", { title: m.subject ?? "" }, m.subject ?? ""),
    h("td", { class: "relative", "data-time": m.enqueuedTime ?? "", title: m.enqueuedTime ? `${formatTime(m.enqueuedTime)} UTC` : "" }),
    h("td", { class: m.deliveryCount && m.deliveryCount > 1 ? "num warn-text" : "num" }, String(m.deliveryCount ?? "")),
    h("td", { class: "num" }, formatBytes(m.bodySize)),
  );
  row.addEventListener("click", () => select(m.seq));
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      select(m.seq);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const sibling = (event.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling) as HTMLElement | null;
      sibling?.focus();
    }
  });
  return row;
}

function select(seq: string): void {
  ui.selectedSeq = seq;
  saveUi();
  render();
}

// ---------- detail pane ----------

function renderDetail(): HTMLElement {
  const m = messages.find((x) => x.seq === ui.selectedSeq);
  if (!m) {
    return h(
      "aside",
      { class: "card detail", "aria-label": "Message detail" },
      h("div", { class: "empty" }, icon("preview"), h("p", {}, "Select a message to see its body and properties.")),
    );
  }
  const detail = h(
    "aside",
    { class: "card detail", "aria-label": `Message ${m.seq} detail` },
    h(
      "div",
      { class: "detail-head" },
      h("h2", {}, `Message #${m.seq}`),
      m.messageId && h("span", { class: "id mono", title: m.messageId }, m.messageId),
      m.messageId && copyButton("Copy message id", () => m.messageId ?? "", { "data-focus": "copy-id" }),
    ),
  );
  if (mode === "receive") detail.append(h("div", { class: "bar" }, ...settleButtons([m.seq], false, "detail")));
  if (m.deadLetterReason || m.deadLetterErrorDescription) {
    detail.append(
      h(
        "div",
        { class: "callout error" },
        icon("error"),
        h("div", {}, h("strong", {}, m.deadLetterReason ?? "Dead-lettered"), m.deadLetterErrorDescription && h("div", {}, m.deadLetterErrorDescription)),
      ),
    );
  }
  const tabs: [DetailTab, string][] = [
    ["body", "Body"],
    ["properties", `Properties (${m.properties.length})`],
    ["system", "System"],
  ];
  const tablist = h("div", { class: "tabs", role: "tablist", "aria-label": "Message sections" });
  tabs.forEach(([id, label], index) => {
    const selected = ui.detailTab === id;
    const tab = h("button", { type: "button", role: "tab", id: `tab-${id}`, "aria-selected": String(selected), "aria-controls": "tabpanel", tabindex: selected ? 0 : -1, class: selected ? "tab selected" : "tab" }, label);
    tab.addEventListener("click", () => {
      ui.detailTab = id;
      saveUi();
      render();
    });
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      ui.detailTab = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]?.[0] ?? ui.detailTab;
      saveUi();
      render();
      document.getElementById(`tab-${ui.detailTab}`)?.focus();
    });
    tablist.append(tab);
  });
  detail.append(tablist, h("div", { id: "tabpanel", role: "tabpanel", "aria-labelledby": `tab-${ui.detailTab}`, class: "tabpanel" }, ...tabContent(m)));
  return detail;
}

function tabContent(m: MessageDto): Child[] {
  if (ui.detailTab === "body") {
    const pre = h("pre", { class: "code", tabindex: 0, "aria-label": "Message body" });
    pre.append(m.bodyFormat === "json" ? highlightJson(m.body) : m.body);
    return [
      h(
        "div",
        { class: "body-head" },
        h("span", { class: "badge" }, m.bodyFormat === "hex" ? "binary · hex" : m.bodyFormat),
        h("span", { class: "muted" }, formatBytes(m.bodySize)),
        m.contentType && h("span", { class: "muted mono" }, m.contentType),
        h("span", { class: "spacer" }),
        copyButton("Copy body", () => m.body, { "data-focus": "copy-body" }),
      ),
      pre,
      m.bodyTruncated && h("p", { class: "muted small" }, "Body truncated for display."),
    ];
  }
  if (ui.detailTab === "properties") {
    return m.properties.length
      ? [
          h(
            "table",
            { class: "kv" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Key"), h("th", { scope: "col" }, "Value"), h("th", { scope: "col" }, "Type"))),
            h("tbody", {}, ...m.properties.map((p) => h("tr", {}, h("td", { class: "mono" }, p.key), h("td", {}, p.value), h("td", {}, h("span", { class: "badge" }, p.type))))),
          ),
        ]
      : [h("div", { class: "empty" }, icon("symbol-key"), h("p", {}, "No application properties."))];
  }
  const system: [string, string | number | undefined][] = [
    ["Sequence number", m.seq],
    ["Message id", m.messageId],
    ["Correlation id", m.correlationId],
    ["Session id", m.sessionId],
    ["Subject", m.subject],
    ["Content type", m.contentType],
    ["To", m.to],
    ["Reply to", m.replyTo],
    ["Partition key", m.partitionKey],
    ["Enqueued (UTC)", m.enqueuedTime && formatTime(m.enqueuedTime)],
    ["Expires (UTC)", m.expiresAt && formatTime(m.expiresAt)],
    ["Time to live (ms)", m.timeToLiveMs],
    ["Delivery count", m.deliveryCount],
    ["Locked until (UTC)", m.lockedUntil && formatTime(m.lockedUntil)],
  ];
  return [h("dl", { class: "kv-list" }, ...system.flatMap(([k, v]) => (v === undefined || v === "" ? [] : [h("dt", {}, k), h("dd", {}, String(v))])))];
}


// ---------- formatting & timers ----------

function formatTime(iso: string): string {
  return iso.replace("T", " ").replace(/\.\d+Z$/, "Z").replace(/Z$/, "");
}

function formatBytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Updates lock countdowns and relative times in place (no re-render). */
function tick(): void {
  for (const cell of document.querySelectorAll<HTMLElement>("td.countdown")) {
    const until = Date.parse(cell.dataset.until ?? "");
    if (Number.isNaN(until)) {
      cell.textContent = "";
      continue;
    }
    const seconds = Math.floor((until - Date.now()) / 1000);
    cell.textContent = seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : "expired";
    cell.classList.toggle("expired", seconds <= 0);
    cell.classList.toggle("soon", seconds > 0 && seconds <= 10);
  }
  for (const cell of document.querySelectorAll<HTMLElement>("[data-time]")) cell.textContent = relativeTime(cell.dataset.time ?? "");
  for (const el of document.querySelectorAll<HTMLElement>("[data-updated]")) el.textContent = `Updated ${relativeTime(el.dataset.updated ?? "")}`;
}
setInterval(tick, 1000);

function showReport(text: string, failures: FailureDto[]): void {
  live.replaceChildren(
    h(
      "div",
      { class: failures.length ? "callout error" : "callout success" },
      icon(failures.length ? "error" : "pass"),
      h(
        "div",
        {},
        h("span", {}, text),
        failures.length > 0 &&
          h("ul", { class: "failures" }, ...failures.map((f) => h("li", {}, `${f.seq ? `#${f.seq}` : ""}${f.messageId ? ` (${f.messageId})` : ""}: ${f.error}`))),
      ),
      btn("Dismiss", () => live.replaceChildren(), { icon: "close", variant: "ghost", iconOnly: true }),
    ),
  );
}

function showError(message: string): void {
  alerts.replaceChildren(
    h("div", { class: "callout error" }, icon("error"), h("span", {}, message), btn("Dismiss", () => alerts.replaceChildren(), { icon: "close", variant: "ghost", iconOnly: true })),
  );
}

// ---------- host messages ----------

window.addEventListener("message", (event: MessageEvent<EntityOut>) => {
  const message = event.data;
  switch (message.type) {
    case "state": {
      const viewChanged = message.mode !== mode || message.deadLetter !== deadLetter;
      header = message.header;
      mode = message.mode;
      deadLetter = message.deadLetter;
      canPeek = message.canPeek;
      notice = message.notice;
      updatedAt = new Date().toISOString();
      if (viewChanged) {
        messages = [];
        checked.clear();
        live.replaceChildren();
      }
      break;
    }
    case "messages":
      messages = message.replace ? message.items : [...messages, ...message.items.filter((i) => !messages.some((m) => m.seq === i.seq))];
      hasMore = message.hasMore;
      if (message.replace) {
        checked.clear();
        updatedAt = new Date().toISOString();
      }
      break;
    case "removed": {
      const gone = new Set(message.seq);
      messages = messages.filter((m) => !gone.has(m.seq));
      for (const seq of gone) checked.delete(seq);
      break;
    }
    case "report":
      showReport(message.text, message.failures);
      break;
    case "busy":
      busy = message.on;
      document.body.classList.toggle("busy", busy);
      if (busy) alerts.replaceChildren();
      break;
    case "error":
      showError(message.message);
      return; // no re-render needed
  }
  render();
});

render();
post({ type: "ready" });
