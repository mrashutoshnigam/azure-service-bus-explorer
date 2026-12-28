/**
 * Send panel webview script. Runs in the sandboxed webview (browser, no Node). The form is built
 * with DOM APIs (no innerHTML); only the preview and result areas re-render on host messages. Every
 * change is posted (debounced) as a `preview` request; the host resolves placeholders and answers,
 * so the preview and the real send share one implementation.
 */
import type { FormProperty, PreviewDto, SendForm, SendIn, SendMode, SendOut, SendTarget } from "../sendProtocol";
import { btn, captureFocus, h, highlightJson, icon, segmented } from "./dom";
import { formatJson, jsonError, minifyJson } from "./text";

interface VsCodeApi {
  postMessage(message: SendIn): void;
  getState(): SendForm | undefined;
  setState(state: SendForm): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const app = document.getElementById("app") as HTMLElement;
const CONTENT_TYPES = ["application/json", "text/plain", "application/xml", "text/csv", "application/octet-stream"];
const PREVIEW_DEBOUNCE_MS = 250;
const MODES: { value: SendMode; text: string; icon: string }[] = [
  { value: "single", text: "Single", icon: "mail" },
  { value: "repeat", text: "Repeat N times", icon: "layers" },
  { value: "jsonArray", text: "JSON array", icon: "json" },
];

let form: SendForm | undefined;
let target: SendTarget | undefined;
let recent: SendForm[] = [];
let busy = false;
let previewError = true;
let debounce: ReturnType<typeof setTimeout> | undefined;

const progress = h("div", { class: "progress", "aria-hidden": "true" });
const previewArea = h("section", { class: "card preview", "aria-labelledby": "preview-title" });
const resultArea = h("div", { class: "live", role: "status", "aria-live": "polite" });
const sendButton = btn("Send", () => {
  if (form && !busy && !previewError) vscode.postMessage({ type: "send", form });
}, { icon: "send", variant: "primary", id: "send" });

window.addEventListener("message", (event: MessageEvent<SendOut>) => {
  const message = event.data;
  switch (message.type) {
    case "init":
      target = message.target;
      recent = message.recent;
      // The webview's own state (if the panel was hidden and restored) wins over the host's copy.
      form = vscode.getState() ?? message.form;
      renderForm();
      requestPreview(0);
      break;
    case "recent":
      recent = message.forms;
      renderForm();
      break;
    case "preview":
      renderPreview(message);
      break;
    case "busy":
      busy = message.on;
      document.body.classList.toggle("busy", busy);
      if (busy) resultArea.replaceChildren(callout("info", "loading", "Sending…"));
      updateSendButton();
      break;
    case "result":
      resultArea.replaceChildren(
        callout("success", "pass", `Sent ${message.sent} message${message.sent === 1 ? "" : "s"} in ${message.batches} batch${message.batches === 1 ? "" : "es"}.`),
      );
      break;
    case "sendError": {
      // Headline from the structured fields; the full message (which carries the cause) is always shown below it.
      const headline =
        message.sent !== undefined && message.total !== undefined
          ? `Partial send: ${message.sent} of ${message.total} sent.`
          : message.index !== undefined
            ? `Message ${message.index} too large: nothing sent.`
            : "Send failed.";
      resultArea.replaceChildren(callout("error", "error", h("div", {}, h("strong", {}, headline), h("div", {}, message.message))));
      break;
    }
  }
});
vscode.postMessage({ type: "ready" });

/** Applies a change, persists it in webview state and schedules a preview. */
function update(change: Partial<SendForm>, rerender = false): void {
  if (!form) return;
  form = { ...form, ...change };
  vscode.setState(form);
  if (rerender) renderForm();
  requestPreview(PREVIEW_DEBOUNCE_MS);
}

function requestPreview(delayMs: number): void {
  clearTimeout(debounce);
  debounce = setTimeout(() => form && vscode.postMessage({ type: "preview", form }), delayMs);
}

function updateSendButton(): void {
  sendButton.disabled = busy || previewError;
  sendButton.title = previewError ? "Fix the errors shown in the preview first" : "Send (Ctrl+Enter)";
}

// Ctrl/Cmd+Enter sends from anywhere in the form.
document.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !sendButton.disabled) {
    event.preventDefault();
    sendButton.click();
  }
});

// ---------- form ----------

function renderForm(): void {
  if (!form || !target) return;
  const f = form;
  const restoreFocus = captureFocus();
  app.replaceChildren(
    progress,
    h(
      "header",
      { class: "card hero" },
      h(
        "div",
        { class: "hero-top" },
        h(
          "div",
          { class: "title" },
          h("h1", {}, icon("send"), h("span", {}, "Send message")),
          h("div", { class: "facts" }, h("span", { class: "badge" }, target.kind), h("span", { class: "mono target" }, target.entityPath)),
        ),
        recentPicker(),
      ),
    ),
    h(
      "div",
      { class: "toolbar" },
      segmented("Mode", MODES.map((m) => ({ text: m.text, icon: m.icon, selected: f.mode === m.value })), (i) => update({ mode: MODES[i]?.value ?? "single" }, true), "mode"),
    ),
    h(
      "div",
      { class: "columns" },
      h(
        "div",
        { class: "editor" },
        f.mode === "repeat" ? repeatFields(f) : "",
        f.mode === "jsonArray" ? jsonArrayFields(f) : "",
        ...messageFields(f),
      ),
      previewArea,
    ),
    h("footer", { class: "send-bar" }, sendButton, h("span", { class: "muted small" }, "Ctrl+Enter"), resultArea),
  );
  updateSendButton();
  restoreFocus();
}

/** Drop-down of the last few successfully sent forms (this session, all send panels). */
function recentPicker(): HTMLElement | string {
  if (recent.length === 0) return "";
  const select = h(
    "select",
    { id: "recent", "aria-label": "Load a recent template" },
    h("option", { value: "" }, "Recent templates…"),
    ...recent.map((r, i) => h("option", { value: String(i) }, summarize(r))),
  );
  select.addEventListener("change", () => {
    const chosen = recent[Number(select.value)];
    if (!chosen || select.value === "") return;
    form = structuredClone(chosen);
    vscode.setState(form);
    renderForm();
    requestPreview(0);
  });
  return h("label", { class: "recent" }, icon("history"), select);
}

function summarize(f: SendForm): string {
  const mode = MODES.find((m) => m.value === f.mode)?.text ?? f.mode;
  const count = f.mode === "repeat" ? ` ×${f.count}` : "";
  const text = (f.mode === "jsonArray" ? f.jsonArray : f.body).replace(/\s+/g, " ").trim();
  return `${mode}${count} · ${text.length > 48 ? `${text.slice(0, 47)}…` : text || "(empty body)"}`;
}

function section(title: string, ...children: (Node | string)[]): HTMLElement {
  return h("section", { class: "card" }, h("h2", {}, title), ...children);
}

function repeatFields(f: SendForm): HTMLElement {
  return section(
    "Repeat",
    h(
      "div",
      { class: "row" },
      numberField("count", "Count", f.count, 1, 100_000, (count) => update({ count })),
      numberField("startId", "Start id", f.startId, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, (startId) => update({ startId })),
    ),
    h("p", { class: "muted small" }, "{{id}} = start id + {{index}}; {{index}} runs 0…count−1."),
  );
}

function jsonArrayFields(f: SendForm): HTMLElement {
  return section(
    "Messages (JSON array)",
    jsonEditor("jsonArray", f.jsonArray, 8, true, (jsonArray) => update({ jsonArray }), "Messages (JSON array)"),
    h(
      "p",
      { class: "muted small" },
      "Each item may set any field below (body, contentType, messageId, applicationProperties…). Defaults come from the form below; an item's fields win and application properties merge. A non-string body is sent as JSON. {{index}} is the array position.",
    ),
  );
}

function messageFields(f: SendForm): HTMLElement[] {
  const isJson = () => (form?.contentType ?? "").toLowerCase().includes("json");
  return [
    section(
      f.mode === "jsonArray" ? "Default body" : "Body",
      h("div", { class: "row" }, contentTypeField(f)),
      jsonEditor("body", f.body, 12, isJson, (body) => update({ body }), f.mode === "jsonArray" ? "Default body" : "Body"),
      placeholderHelp(),
    ),
    section(
      "System properties",
      h(
        "details",
        { open: hasSystemValues(f) },
        h("summary", {}, "Message id, correlation, session, TTL, schedule…"),
        h(
          "div",
          { class: "grid" },
          ...(
            [
              ["messageId", "Message id"],
              ["correlationId", "Correlation id"],
              ["sessionId", "Session id"],
              ["subject", "Subject (label)"],
              ["to", "To"],
              ["replyTo", "Reply to"],
              ["partitionKey", "Partition key"],
            ] as const
          ).map(([key, label]) => textField(key, label, f[key], (value) => update({ [key]: value }))),
          ttlField(f),
          textField("scheduledEnqueueTimeUtc", "Scheduled enqueue (UTC, ISO-8601)", f.scheduledEnqueueTimeUtc, (scheduledEnqueueTimeUtc) => update({ scheduledEnqueueTimeUtc })),
        ),
      ),
    ),
    propertiesEditor(f),
  ];
}

/**
 * A monospace editor with Format / Minify buttons and a live JSON syntax hint. `checkJson` decides
 * whether the hint applies (always for the JSON array; for the body only when the content type is JSON).
 */
function jsonEditor(id: string, value: string, rows: number, checkJson: boolean | (() => boolean), onInput: (value: string) => void, label: string): HTMLElement {
  const wantsJson = typeof checkJson === "function" ? checkJson : () => checkJson;
  const area = h("textarea", { id, rows, spellcheck: "false", class: "code-input", "aria-label": label, "aria-describedby": `${id}-hint` });
  area.value = value;
  const hint = h("p", { id: `${id}-hint`, class: "json-hint", "aria-live": "polite" });
  const refreshHint = () => {
    const error = wantsJson() ? jsonError(area.value) : undefined;
    hint.replaceChildren(...(error ? [icon("warning"), ` Invalid JSON at line ${error.line}, column ${error.column}: ${error.message}`] : []));
    hint.classList.toggle("visible", error !== undefined);
  };
  const apply = (transform: (text: string) => string) => {
    try {
      area.value = transform(area.value);
      onInput(area.value);
    } catch {
      // The hint already shows where the JSON is invalid.
    }
    refreshHint();
    area.focus();
  };
  area.addEventListener("input", () => {
    onInput(area.value);
    refreshHint();
  });
  refreshHint();
  return h(
    "div",
    { class: "code-editor" },
    h(
      "div",
      { class: "editor-tools" },
      btn("Format JSON", () => apply(formatJson), { icon: "json", variant: "ghost", id: `${id}-format`, title: "Pretty-print (placeholders are kept)" }),
      btn("Minify", () => apply(minifyJson), { icon: "fold", variant: "ghost", id: `${id}-minify`, title: "Remove whitespace (placeholders are kept)" }),
    ),
    area,
    hint,
  );
}

function hasSystemValues(f: SendForm): boolean {
  return [f.messageId, f.correlationId, f.sessionId, f.subject, f.to, f.replyTo, f.partitionKey, f.ttlValue, f.scheduledEnqueueTimeUtc].some((v) => v !== "");
}

function placeholderHelp(): HTMLElement {
  const rows: [string, string][] = [
    ["{{guid}}", "new GUID per occurrence"],
    ["{{id}}", "single: random 1…2147483647; repeat/array: start id + index"],
    ["{{index}}", "0-based position in the batch"],
    ["{{now}}", "current UTC time, ISO-8601"],
    ["{{random(min,max)}}", "random integer, inclusive"],
  ];
  return h(
    "details",
    { class: "placeholders" },
    h("summary", {}, "Placeholders"),
    h("dl", { class: "kv-list" }, ...rows.flatMap(([token, meaning]) => [h("dt", {}, h("code", {}, token)), h("dd", {}, meaning)])),
    h("p", { class: "muted small" }, 'Unquoted {{id}} in JSON is a number ("id": 5); quoted is a string ("id": "5"). Unknown tokens are left as-is.'),
  );
}

function contentTypeField(f: SendForm): HTMLElement {
  const custom = !CONTENT_TYPES.includes(f.contentType);
  const select = h(
    "select",
    { id: "contentType" },
    ...CONTENT_TYPES.map((t) => h("option", { value: t, selected: !custom && f.contentType === t }, t)),
    h("option", { value: "", selected: custom }, "Custom…"),
  );
  select.addEventListener("change", () => update({ contentType: select.value }, true));
  const field = h("div", { class: "field" }, h("label", { for: "contentType" }, "Content type"), select);
  return custom
    ? h("div", { class: "row" }, field, textField("contentTypeCustom", "Custom content type (blank = unset)", f.contentType, (contentType) => update({ contentType })))
    : field;
}

function ttlField(f: SendForm): HTMLElement {
  const value = h("input", { id: "ttlValue", type: "text", inputmode: "decimal", value: f.ttlValue, "aria-describedby": "ttl-hint", placeholder: "entity default" });
  value.addEventListener("input", () => update({ ttlValue: value.value }));
  const unit = h(
    "select",
    { id: "ttlUnit", "aria-label": "Time to live unit" },
    ...(["ms", "s", "min"] as const).map((u) => h("option", { value: u, selected: f.ttlUnit === u }, { ms: "milliseconds", s: "seconds", min: "minutes" }[u])),
  );
  unit.addEventListener("change", () => update({ ttlUnit: unit.value as SendForm["ttlUnit"] }));
  return h(
    "div",
    { class: "field" },
    h("label", { for: "ttlValue" }, "Time to live"),
    h("div", { class: "inline" }, value, unit),
    h("span", { id: "ttl-hint", class: "muted small" }, "Blank = entity default."),
  );
}

function propertiesEditor(f: SendForm): HTMLElement {
  // Handlers read the live `form`, not the `f` captured at render time (inputs don't re-render).
  const current = () => form?.properties ?? [];
  const set = (properties: FormProperty[], rerender: boolean) => update({ properties }, rerender);
  const rows = f.properties.map((p, i) => {
    const change = (patch: Partial<FormProperty>, rerender = false) => set(current().map((q, j) => (j === i ? { ...q, ...patch } : q)), rerender);
    const key = h("input", { id: `prop-key-${i}`, type: "text", value: p.key, placeholder: "key", "aria-label": `Property ${i + 1} key`, spellcheck: "false" });
    key.addEventListener("input", () => change({ key: key.value }));
    const valueInput =
      p.type === "boolean"
        ? h("select", { id: `prop-value-${i}`, "aria-label": `Property ${i + 1} value` }, ...["true", "false"].map((b) => h("option", { value: b, selected: p.value === b }, b)))
        : h("input", { id: `prop-value-${i}`, type: "text", value: p.value, placeholder: "value", inputmode: p.type === "number" ? "decimal" : "text", "aria-label": `Property ${i + 1} value`, spellcheck: "false" });
    valueInput.addEventListener(p.type === "boolean" ? "change" : "input", () => change({ value: valueInput.value }));
    const type = h(
      "select",
      { id: `prop-type-${i}`, "aria-label": `Property ${i + 1} type` },
      ...(["string", "number", "boolean"] as const).map((t) => h("option", { value: t, selected: p.type === t }, t)),
    );
    type.addEventListener("change", () => {
      const next = type.value as FormProperty["type"];
      const value = current()[i]?.value ?? "";
      change({ type: next, value: next === "boolean" ? (value === "false" ? "false" : "true") : value }, true);
    });
    const remove = btn(`Remove property ${i + 1}`, () => set(current().filter((_, j) => j !== i), true), { icon: "trash", variant: "ghost", iconOnly: true, id: `prop-remove-${i}` });
    return h("tr", {}, h("td", {}, key), h("td", {}, valueInput), h("td", { class: "type" }, type), h("td", { class: "narrow" }, remove));
  });
  const add = btn("Add property", () => set([...current(), { key: "", value: "", type: "string" }], true), { icon: "add", variant: "ghost", id: "prop-add" });
  return h(
    "section",
    { class: "card properties" },
    h("div", { class: "section-head" }, h("h2", {}, `Application properties (${f.properties.length})`), add),
    rows.length === 0
      ? h("p", { class: "muted small" }, "None. String values may use placeholders.")
      : h("table", { class: "kv edit" }, h("thead", {}, h("tr", {}, ...["Key", "Value", "Type", ""].map((t) => h("th", { scope: "col" }, t)))), h("tbody", {}, ...rows)),
  );
}

// ---------- preview & results ----------

function renderPreview(preview: PreviewDto): void {
  previewError = preview.error !== undefined;
  updateSendButton();
  const title = h("h2", { id: "preview-title" }, icon("preview"), h("span", {}, "Preview"));
  if (preview.error !== undefined) {
    previewArea.replaceChildren(title, callout("error", "error", preview.error));
    return;
  }
  const noun = preview.total === 1 ? "message" : "messages";
  previewArea.replaceChildren(
    title,
    h("p", { class: "muted small" }, h("strong", {}, `${preview.total.toLocaleString()} ${noun}`), " will be sent. Placeholders resolve again when you press Send."),
    ...preview.items.map((item, i) => {
      const pre = h("pre", { class: "code", tabindex: "0", "aria-label": `Message ${i + 1} body` });
      const isJson = item.body.trim() !== "" && jsonError(item.body) === undefined;
      pre.append(isJson ? highlightJson(formatJson(item.body)) : item.body);
      return h(
        "article",
        {},
        h("h3", {}, `Message ${i + 1}`),
        pre,
        item.fields.length === 0 ? "" : h("dl", { class: "kv-list" }, ...item.fields.flatMap(([label, value]) => [h("dt", {}, label), h("dd", {}, value)])),
        item.properties.length === 0
          ? ""
          : h("dl", { class: "kv-list" }, ...item.properties.flatMap((p) => [h("dt", {}, p.key), h("dd", {}, `${p.value} (${p.type})`)])),
      );
    }),
  );
}

function callout(tone: "info" | "success" | "error", iconName: string, content: Node | string): HTMLElement {
  return h("div", { class: `callout ${tone}` }, icon(iconName === "loading" ? "loading codicon-modifier-spin" : iconName), typeof content === "string" ? h("span", {}, content) : content);
}

// ---------- fields ----------

function textField(id: string, label: string, value: string, onInput: (value: string) => void): HTMLElement {
  const input = h("input", { id, type: "text", value, spellcheck: "false" });
  input.addEventListener("input", () => onInput(input.value));
  return h("div", { class: "field" }, h("label", { for: id }, label), input);
}

function numberField(id: string, label: string, value: number, min: number, max: number, onInput: (value: number) => void): HTMLElement {
  const input = h("input", { id, type: "number", value, min, max, step: 1 });
  // NaN for blank/garbage: the host rejects it and the preview shows why.
  input.addEventListener("input", () => onInput(input.value.trim() === "" ? Number.NaN : Number(input.value)));
  return h("div", { class: "field" }, h("label", { for: id }, label), input);
}
