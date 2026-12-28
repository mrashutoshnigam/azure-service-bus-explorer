/**
 * Send panel webview script. Runs in the sandboxed webview (browser, no Node). The form is built
 * once with DOM APIs (no innerHTML); only the preview and result areas re-render. Every change is
 * posted (debounced) as a `preview` request; the host resolves placeholders and answers, so the
 * preview and the real send share one implementation.
 */
import type { FormProperty, PreviewDto, SendForm, SendIn, SendMode, SendOut, SendTarget } from "../sendProtocol";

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

let form: SendForm | undefined;
let target: SendTarget | undefined;
let busy = false;
let previewError = true;
let debounce: ReturnType<typeof setTimeout> | undefined;

const previewArea = h("section", { class: "preview", "aria-labelledby": "preview-title" });
const resultArea = h("div", { class: "live", role: "status", "aria-live": "polite" });
const sendButton = h("button", { type: "button", class: "primary", id: "send" }, "Send");
sendButton.addEventListener("click", () => {
  if (form && !busy && !previewError) vscode.postMessage({ type: "send", form });
});

window.addEventListener("message", (event: MessageEvent<SendOut>) => {
  const message = event.data;
  switch (message.type) {
    case "init":
      target = message.target;
      // The webview's own state (if the panel was hidden and restored) wins over the host's copy.
      form = vscode.getState() ?? message.form;
      renderForm();
      requestPreview(0);
      break;
    case "preview":
      renderPreview(message);
      break;
    case "busy":
      busy = message.on;
      if (busy) resultArea.replaceChildren(h("p", {}, "Sending…"));
      updateSendButton();
      break;
    case "result":
      resultArea.replaceChildren(
        h("p", { class: "ok" }, `Sent ${message.sent} message${message.sent === 1 ? "" : "s"} in ${message.batches} batch${message.batches === 1 ? "" : "es"}.`),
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
      resultArea.replaceChildren(h("p", { class: "error" }, h("strong", {}, headline), h("br"), message.message));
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
  sendButton.title = previewError ? "Fix the errors shown in the preview first" : "";
}

// ---------- form ----------

function renderForm(): void {
  if (!form || !target) return;
  const f = form;
  const focusedId = document.activeElement?.id;
  app.replaceChildren(
    h(
      "header",
      {},
      h("h1", {}, "Send message"),
      h("p", { class: "facts" }, h("span", { class: "badge" }, target.kind), h("span", { class: "target" }, target.entityPath)),
    ),
    h(
      "fieldset",
      { class: "mode" },
      h("legend", {}, "Mode"),
      ...(
        [
          ["single", "Single message"],
          ["repeat", "Batch: repeat template N times"],
          ["jsonArray", "Batch: JSON array"],
        ] as [SendMode, string][]
      ).map(([value, label]) => {
        const radio = h("input", { type: "radio", name: "mode", id: `mode-${value}`, value, checked: f.mode === value });
        radio.addEventListener("change", () => update({ mode: value }, true));
        return h("label", { for: `mode-${value}` }, radio, ` ${label}`);
      }),
    ),
    f.mode === "repeat" ? repeatFields(f) : "",
    f.mode === "jsonArray" ? jsonArrayFields(f) : "",
    h("div", { class: "columns" }, h("div", { class: "editor" }, ...messageFields(f)), previewArea),
    h("div", { class: "actions" }, sendButton, resultArea),
  );
  updateSendButton();
  if (focusedId) document.getElementById(focusedId)?.focus();
}

function repeatFields(f: SendForm): HTMLElement {
  return h(
    "div",
    { class: "row" },
    numberField("count", "Count", f.count, 1, 100_000, (count) => update({ count })),
    numberField("startId", "Start id", f.startId, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, (startId) => update({ startId })),
    h("p", { class: "hint" }, "{{id}} = start id + {{index}}; {{index}} runs 0…count−1."),
  );
}

function jsonArrayFields(f: SendForm): HTMLElement {
  const area = textarea("jsonArray", f.jsonArray, 8, (jsonArray) => update({ jsonArray }));
  return h(
    "div",
    { class: "field" },
    h("label", { for: "jsonArray" }, "Messages (JSON array)"),
    area,
    h(
      "p",
      { class: "hint" },
      "Each item may set any field below (body, contentType, messageId, applicationProperties…). Defaults come from the form below; an item's fields win and application properties merge. A non-string body is sent as JSON. {{index}} is the array position.",
    ),
  );
}

function messageFields(f: SendForm): (HTMLElement | string)[] {
  return [
    h("div", { class: "field" }, h("label", { for: "body" }, f.mode === "jsonArray" ? "Default body" : "Body"), textarea("body", f.body, 10, (body) => update({ body }))),
    placeholderHelp(),
    contentTypeField(f),
    h(
      "details",
      { open: hasSystemValues(f) },
      h("summary", {}, "System properties"),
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
        textField("scheduledEnqueueTimeUtc", "Scheduled enqueue (UTC, ISO-8601)", f.scheduledEnqueueTimeUtc, (scheduledEnqueueTimeUtc) =>
          update({ scheduledEnqueueTimeUtc }),
        ),
      ),
    ),
    propertiesEditor(f),
  ];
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
    h("dl", {}, ...rows.flatMap(([token, meaning]) => [h("dt", {}, h("code", {}, token)), h("dd", {}, meaning)])),
    h("p", { class: "hint" }, 'Unquoted {{id}} in JSON is a number ("id": 5); quoted is a string ("id": "5"). Unknown tokens are left as-is.'),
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
  if (custom) field.append(textField("contentTypeCustom", "Custom content type (blank = unset)", f.contentType, (contentType) => update({ contentType })));
  return field;
}

function ttlField(f: SendForm): HTMLElement {
  const value = h("input", { id: "ttlValue", type: "text", inputmode: "decimal", value: f.ttlValue, "aria-describedby": "ttl-hint" });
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
    h("span", { id: "ttl-hint", class: "hint" }, "Blank = entity default."),
  );
}

function propertiesEditor(f: SendForm): HTMLElement {
  // Handlers read the live `form`, not the `f` captured at render time (inputs don't re-render).
  const current = () => form?.properties ?? [];
  const set = (properties: FormProperty[], rerender: boolean) => update({ properties }, rerender);
  const rows = f.properties.map((p, i) => {
    const change = (patch: Partial<FormProperty>, rerender = false) => set(current().map((q, j) => (j === i ? { ...q, ...patch } : q)), rerender);
    const key = h("input", { id: `prop-key-${i}`, type: "text", value: p.key, "aria-label": `Property ${i + 1} key` });
    key.addEventListener("input", () => change({ key: key.value }));
    const valueInput =
      p.type === "boolean"
        ? h("select", { id: `prop-value-${i}`, "aria-label": `Property ${i + 1} value` }, ...["true", "false"].map((b) => h("option", { value: b, selected: p.value === b }, b)))
        : h("input", { id: `prop-value-${i}`, type: "text", value: p.value, inputmode: p.type === "number" ? "decimal" : "text", "aria-label": `Property ${i + 1} value` });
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
    const remove = h("button", { type: "button", class: "secondary", id: `prop-remove-${i}`, "aria-label": `Remove property ${i + 1}` }, "Remove");
    remove.addEventListener("click", () => set(current().filter((_, j) => j !== i), true));
    return h("tr", {}, h("td", {}, key), h("td", {}, valueInput), h("td", {}, type), h("td", {}, remove));
  });
  const add = h("button", { type: "button", class: "secondary", id: "prop-add" }, "Add property");
  add.addEventListener("click", () => set([...current(), { key: "", value: "", type: "string" }], true));
  return h(
    "fieldset",
    { class: "properties" },
    h("legend", {}, `Application properties (${f.properties.length})`),
    rows.length === 0
      ? h("p", { class: "hint" }, "None. String values may use placeholders.")
      : h(
          "table",
          {},
          h("thead", {}, h("tr", {}, ...["Key", "Value", "Type", ""].map((t) => h("th", { scope: "col" }, t)))),
          h("tbody", {}, ...rows),
        ),
    add,
  );
}

// ---------- preview ----------

function renderPreview(preview: PreviewDto): void {
  previewError = preview.error !== undefined;
  updateSendButton();
  const title = h("h2", { id: "preview-title" }, "Preview");
  if (preview.error !== undefined) {
    previewArea.replaceChildren(title, h("p", { class: "error", role: "alert" }, preview.error));
    return;
  }
  const noun = preview.total === 1 ? "message" : "messages";
  previewArea.replaceChildren(
    title,
    h("p", { class: "hint" }, `${preview.total} ${noun} will be sent. Placeholders resolve again when you press Send.`),
    ...preview.items.map((item, i) =>
      h(
        "article",
        {},
        h("h3", {}, `Message ${i + 1}`),
        h("pre", { class: "body", tabindex: "0", "aria-label": `Message ${i + 1} body` }, item.body),
        item.fields.length === 0 ? "" : h("dl", {}, ...item.fields.flatMap(([label, value]) => [h("dt", {}, label), h("dd", {}, value)])),
        item.properties.length === 0
          ? ""
          : h("dl", { class: "props" }, ...item.properties.flatMap((p) => [h("dt", {}, p.key), h("dd", {}, `${p.value} (${p.type})`)])),
      ),
    ),
  );
}

// ---------- DOM helpers ----------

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
    else if (key === "value") (el as HTMLInputElement).value = String(value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children) {
    if (child === undefined || child === false) continue;
    el.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return el;
}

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

function textarea(id: string, value: string, rows: number, onInput: (value: string) => void): HTMLTextAreaElement {
  const area = h("textarea", { id, rows, spellcheck: "false", class: "mono" });
  area.value = value;
  area.addEventListener("input", () => onInput(area.value));
  return area;
}
