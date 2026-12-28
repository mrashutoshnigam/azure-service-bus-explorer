/**
 * Entity panel webview script. Runs in the sandboxed webview (browser, no Node). Renders with DOM
 * APIs and `textContent` only, so message content is never parsed as HTML. All state the host can
 * rebuild (messages, header) is re-sent on `ready`; only UI choices are kept in `setState`.
 */
import type { EntityHeaderDto, EntityIn, EntityOut, FailureDto, MessageDto, SettleAction, ViewMode } from "../protocol";

declare function acquireVsCodeApi(): {
  postMessage(message: EntityIn): void;
  getState(): UiState | undefined;
  setState(state: UiState): void;
};

/** UI choices that survive the webview being hidden and rebuilt. */
interface UiState {
  selectedSeq?: string;
  receiveMax: number;
  regenerateMessageId: boolean;
}

const vscode = acquireVsCodeApi();
const ui: UiState = { receiveMax: 10, regenerateMessageId: true, ...vscode.getState() };
const saveUi = () => vscode.setState(ui);

let header: EntityHeaderDto | undefined;
let mode: ViewMode = "peek";
let deadLetter = false;
let canPeek = true;
let notice: string | undefined;
let messages: MessageDto[] = [];
let hasMore = false;
let busy = false;
/** Receive mode: sequence numbers ticked for a bulk action. */
const checked = new Set<string>();

// ---------- tiny DOM helpers (textContent only) ----------

type Child = Node | string | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, string | boolean | number>> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (key === "class") el.className = String(value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children) {
    if (child === undefined || child === false) continue;
    el.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return el;
}

function button(label: string, onClick: () => void, props: Partial<Record<string, string | boolean>> = {}): HTMLButtonElement {
  const el = h("button", { type: "button", disabled: busy, "data-focus": label, ...props }, label);
  el.addEventListener("click", onClick);
  return el;
}

const post = (message: EntityIn) => vscode.postMessage(message);

// ---------- rendering ----------

const app = document.getElementById("app")!;
const live = h("div", { class: "live", role: "status", "aria-live": "polite" });
const alerts = h("div", { class: "alerts", role: "alert" });

/** Re-renders everything, keeping scroll position and keyboard focus (matched by id / data-focus / data-seq). */
function render(): void {
  const scrollTop = document.querySelector(".table-wrap")?.scrollTop ?? 0;
  const focused = document.activeElement as HTMLElement | null;
  const focusSelector = focused?.id
    ? `#${CSS.escape(focused.id)}`
    : focused?.dataset.focus
      ? `[data-focus="${CSS.escape(focused.dataset.focus)}"]`
      : focused?.dataset.seq
        ? `tr[data-seq="${CSS.escape(focused.dataset.seq)}"]`
        : undefined;
  app.replaceChildren(renderHeader(), alerts, live, renderBody());
  const wrap = document.querySelector(".table-wrap");
  if (wrap) wrap.scrollTop = scrollTop;
  if (focusSelector) (document.querySelector(focusSelector) as HTMLElement | null)?.focus();
  updateCountdowns();
}

function renderHeader(): HTMLElement {
  if (!header) return h("header", {}, h("h1", {}, "Loading…"));
  const counts = header.counts;
  const facts = h(
    "p",
    { class: "facts" },
    h("span", { class: "badge" }, header.kind),
    h("span", { class: header.status === "Active" ? "badge" : "badge warn" }, header.status),
    counts && `Active ${counts.active} · Dead-letter ${counts.deadLetter}${counts.scheduled !== undefined ? ` · Scheduled ${counts.scheduled}` : ""}`,
    header.subscriptionCount !== undefined && `${header.subscriptionCount} subscriptions`,
  );
  const sendTitle = header.kind === "subscription" ? "Send to this subscription's topic (all matching subscriptions receive it)" : "Send messages";
  const controls = h(
    "div",
    { class: "controls" },
    button("Refresh", () => post({ type: "refresh" }), { title: "Reload counts and messages" }),
    // Opens another panel, so it stays enabled while this one is busy.
    button("Send…", () => post({ type: "openSend" }), { title: sendTitle, disabled: false }),
  );
  if (canPeek) {
    controls.append(
      segmented("Queue", [["Normal", !deadLetter], ["Dead-letter", deadLetter]], (i) => post({ type: "setView", deadLetter: i === 1, mode })),
      segmented("Mode", [["Peek", mode === "peek"], ["Receive", mode === "receive"]], (i) =>
        post({ type: "setView", deadLetter, mode: i === 0 ? "peek" : "receive" }),
      ),
    );
  }
  return h(
    "header",
    {},
    h("h1", {}, header.title, deadLetter ? h("span", { class: "dlq-tag" }, " — dead-letter queue") : undefined),
    facts,
    controls,
  );
}

/** A labelled radio group rendered as buttons (keyboard: Tab to the group, Space/Enter to choose). */
function segmented(label: string, options: [string, boolean][], onChoose: (index: number) => void): HTMLElement {
  const group = h("div", { class: "segmented", role: "radiogroup", "aria-label": label }, h("span", { class: "seg-label" }, `${label}:`));
  options.forEach(([text, selected], index) => {
    group.append(
      button(text, () => !selected && onChoose(index), {
        role: "radio",
        "aria-checked": String(selected),
        class: selected ? "selected" : "",
      }),
    );
  });
  return group;
}

function renderBody(): HTMLElement {
  if (notice) return h("main", {}, h("p", { class: "notice" }, notice));
  const main = h("main", {});
  if (mode === "receive") main.append(renderReceiveBar());
  main.append(h("div", { class: "split" }, renderTable(), renderDetail()));
  return main;
}

function renderReceiveBar(): HTMLElement {
  const bar = h(
    "section",
    { class: "receive-bar", "aria-label": "Receive" },
    h(
      "p",
      { class: "warning" },
      "Receive mode locks messages (peek-lock) and increments their delivery count. Messages that exceed the max delivery count are dead-lettered by the broker. Locks expire (usually after 1 minute) and are not renewed; closing this panel or switching to Peek releases them.",
    ),
  );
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
    { class: "controls" },
    h("label", { for: "receive-max" }, "Batch size"),
    max,
    button("Receive", () => post({ type: "receive", max: ui.receiveMax }), { class: "primary" }),
    h("span", { class: "sep" }),
    h("span", {}, `${n} selected`),
    ...settleButtons(selection, n === 0, "bar"),
  );
  if (deadLetter) {
    const regen = h("input", { id: "regen-id", type: "checkbox", checked: ui.regenerateMessageId, disabled: busy });
    regen.addEventListener("change", () => {
      ui.regenerateMessageId = regen.checked;
      saveUi();
    });
    row.append(
      button("Resubmit", () => post({ type: "resubmit", seq: selection, regenerateMessageId: ui.regenerateMessageId }), {
        disabled: busy || n === 0,
        title: "Send a copy to the entity, then complete the dead-lettered original",
      }),
      h("span", { class: "check" }, regen, h("label", { for: "regen-id" }, "New message id")),
    );
  }
  bar.append(row);
  return bar;
}

/** Complete / Abandon / Dead-letter for `seq`; `scope` keeps focus keys distinct between the bar and the detail pane. */
function settleButtons(seq: string[], none: boolean, scope: "bar" | "detail"): HTMLButtonElement[] {
  const make = (label: string, action: SettleAction) =>
    button(label, () => post({ type: "settle", action, seq }), { disabled: busy || none, "data-focus": `${scope}-${action}` });
  return [make("Complete", "complete"), make("Abandon", "abandon"), make("Dead-letter", "deadLetter")];
}

function renderTable(): HTMLElement {
  const receiving = mode === "receive";
  const head = h(
    "tr",
    {},
    receiving && h("th", { scope: "col" }, selectAllBox()),
    // Lock countdown sits up front so it stays visible when the wide table scrolls.
    receiving && h("th", { scope: "col" }, "Lock expires"),
    ...["Seq #", "Message id", "Enqueued (UTC)", "Deliveries", "Subject", "Content type", "Body size"].map((t) => h("th", { scope: "col" }, t)),
  );
  const rows = messages.map((m) => renderRow(m, receiving));
  const empty = messages.length === 0 && h("p", { class: "empty" }, receiving ? "No locked messages. Choose a batch size and Receive." : "No messages.");
  return h(
    "section",
    { class: "table-wrap", "aria-label": "Messages" },
    h("table", {}, h("thead", {}, head), h("tbody", {}, ...rows)),
    empty,
    hasMore && !receiving && button("Load more", () => post({ type: "loadMore" }), { class: "load-more" }),
  );
}

function selectAllBox(): HTMLInputElement {
  const all = h("input", { id: "select-all", type: "checkbox", "aria-label": "Select all", disabled: busy || messages.length === 0 });
  all.checked = messages.length > 0 && messages.every((m) => checked.has(m.seq));
  all.addEventListener("change", () => {
    for (const m of messages) all.checked ? checked.add(m.seq) : checked.delete(m.seq);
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
    row.append(h("td", {}, box), h("td", { class: "countdown", "data-until": m.lockedUntil ?? "" }));
  }
  for (const text of [m.seq, m.messageId ?? "", formatTime(m.enqueuedTime), String(m.deliveryCount ?? ""), m.subject ?? "", m.contentType ?? "", formatBytes(m.bodySize)]) {
    row.append(h("td", { title: text }, text));
  }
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

function renderDetail(): HTMLElement {
  const m = messages.find((x) => x.seq === ui.selectedSeq);
  if (!m) return h("aside", { class: "detail", "aria-label": "Message detail" }, h("p", { class: "empty" }, "Select a message to see its body and properties."));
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
    ["Enqueued (UTC)", m.enqueuedTime],
    ["Expires (UTC)", m.expiresAt],
    ["Time to live (ms)", m.timeToLiveMs],
    ["Delivery count", m.deliveryCount],
    ["Locked until (UTC)", m.lockedUntil],
  ];
  const detail = h("aside", { class: "detail", "aria-label": `Message ${m.seq} detail` });
  if (mode === "receive") detail.append(h("div", { class: "controls" }, ...settleButtons([m.seq], false, "detail")));
  if (m.deadLetterReason || m.deadLetterErrorDescription) {
    detail.append(
      h("h2", {}, "Dead-letter reason"),
      h("dl", {}, ...pair("Reason", m.deadLetterReason), ...pair("Description", m.deadLetterErrorDescription)),
    );
  }
  detail.append(
    h("h2", {}, `Body (${m.bodyFormat === "hex" ? "binary, hex" : m.bodyFormat}, ${formatBytes(m.bodySize)})`),
    h("pre", { class: "body", tabindex: 0, "aria-label": "Message body" }, m.body),
    m.bodyTruncated ? h("p", { class: "hint" }, "Body truncated for display.") : "",
    h("h2", {}, "System properties"),
    h("dl", {}, ...system.flatMap(([k, v]) => pair(k, v === undefined ? undefined : String(v)))),
    h("h2", {}, `Application properties (${m.properties.length})`),
    m.properties.length
      ? h(
          "table",
          { class: "props" },
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Key"), h("th", { scope: "col" }, "Value"), h("th", { scope: "col" }, "Type"))),
          h("tbody", {}, ...m.properties.map((p) => h("tr", {}, h("td", {}, p.key), h("td", {}, p.value), h("td", {}, p.type)))),
        )
      : h("p", { class: "empty" }, "None."),
  );
  return detail;
}

function pair(key: string, value: string | undefined): HTMLElement[] {
  return value === undefined || value === "" ? [] : [h("dt", {}, key), h("dd", {}, value)];
}

// ---------- formatting & timers ----------

function formatTime(iso: string | undefined): string {
  return iso ? iso.replace("T", " ").replace(/\.\d+Z$/, "Z") : "";
}

function formatBytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function updateCountdowns(): void {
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
}
setInterval(updateCountdowns, 1000);

function showReport(text: string, failures: FailureDto[]): void {
  live.replaceChildren(
    h("p", {}, text),
    failures.length === 0
      ? ""
      : h(
        "ul",
        { class: "failures" },
        ...failures.map((f) => h("li", {}, `${f.seq ? `#${f.seq}` : ""}${f.messageId ? ` (${f.messageId})` : ""}: ${f.error}`)),
      ),
  );
}

function showError(message: string): void {
  alerts.replaceChildren(h("p", { class: "error" }, message, " ", button("Dismiss", () => alerts.replaceChildren(), { disabled: false })));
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
      if (message.replace) checked.clear();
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
