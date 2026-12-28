/**
 * Message protocol for the send panel, plus the pure form → message logic shared by the live
 * preview and the real send (so what you preview is built by the same code that sends).
 * No `vscode` import; the webview imports types only.
 */
import { MAX_BATCH_SIZE, buildFromJsonArray, buildFromTemplate, resolveTemplate } from "../services/batch";
import { InputValidationError, describeError } from "../services/errors";
import type { MessageTemplate, OutgoingMessage, PropertyValue } from "../services/model";
import type { PlaceholderOptions } from "../services/placeholders";
import { assertIntInRange } from "../services/validation";
import type { PropertyDto } from "./protocol";

/** Single message, the template repeated `count` times, or a JSON array of messages. */
export type SendMode = "single" | "repeat" | "jsonArray";
export type TtlUnit = "ms" | "s" | "min";
export type FormPropertyType = "string" | "number" | "boolean";

/** One row of the application-properties editor. `value` is text; it is parsed by `type`. */
export interface FormProperty {
  key: string;
  value: string;
  type: FormPropertyType;
}

/** Everything the send form holds. Empty strings mean "unset". */
export interface SendForm {
  mode: SendMode;
  body: string;
  contentType: string;
  messageId: string;
  correlationId: string;
  sessionId: string;
  subject: string;
  to: string;
  replyTo: string;
  partitionKey: string;
  ttlValue: string;
  ttlUnit: TtlUnit;
  /** ISO-8601 or a placeholder such as `{{now}}`. */
  scheduledEnqueueTimeUtc: string;
  properties: FormProperty[];
  /** Repeat mode. */
  count: number;
  /** Repeat mode: first sequential `{{id}}`. */
  startId: number;
  /** JSON-array mode. */
  jsonArray: string;
}

/** Where sends go: a queue or a topic. */
export interface SendTarget {
  entityPath: string;
  kind: "queue" | "topic";
}

/** One resolved message as shown in the preview. */
export interface PreviewItemDto {
  body: string;
  /** System properties as [label, value]. */
  fields: [string, string][];
  properties: PropertyDto[];
}

/** Preview of the first (and second) resolved message; `error` disables Send. */
export interface PreviewDto {
  total: number;
  items: PreviewItemDto[];
  error?: string;
}

/** Webview → host. */
export type SendIn = { type: "ready" } | { type: "preview"; form: SendForm } | { type: "send"; form: SendForm };

/** Host → webview. */
export type SendOut =
  | { type: "init"; target: SendTarget; form: SendForm; recent: SendForm[] }
  | { type: "recent"; forms: SendForm[] }
  | ({ type: "preview" } & PreviewDto)
  | { type: "busy"; on: boolean }
  | { type: "result"; sent: number; batches: number }
  | { type: "sendError"; message: string; sent?: number; total?: number; index?: number };

/** How many successfully sent forms are kept as "recent templates" (in memory, per session). */
export const MAX_RECENT_FORMS = 5;

/** Upper bound on application-property rows (sanity limit on untrusted input). */
export const MAX_PROPERTIES = 100;

const MODES: readonly string[] = ["single", "repeat", "jsonArray"] satisfies SendMode[];
const TTL_UNITS: readonly string[] = ["ms", "s", "min"] satisfies TtlUnit[];
const PROPERTY_TYPES: readonly string[] = ["string", "number", "boolean"] satisfies FormPropertyType[];
const TTL_FACTOR: Record<TtlUnit, number> = { ms: 1, s: 1_000, min: 60_000 };
const TEXT_FIELDS = [
  "body",
  "contentType",
  "messageId",
  "correlationId",
  "sessionId",
  "subject",
  "to",
  "replyTo",
  "partitionKey",
  "ttlValue",
  "scheduledEnqueueTimeUtc",
  "jsonArray",
] as const satisfies readonly (keyof SendForm)[];

/** The form a new send panel starts with. */
export function defaultSendForm(): SendForm {
  return {
    mode: "single",
    body: '{\n  "id": {{id}},\n  "ref": "{{guid}}",\n  "createdAt": "{{now}}"\n}',
    contentType: "application/json",
    messageId: "",
    correlationId: "",
    sessionId: "",
    subject: "",
    to: "",
    replyTo: "",
    partitionKey: "",
    ttlValue: "",
    ttlUnit: "s",
    scheduledEnqueueTimeUtc: "",
    properties: [],
    count: 10,
    startId: 1,
    jsonArray: '[\n  { "body": { "n": {{index}} } },\n  { "subject": "second" }\n]',
  };
}

/**
 * Validates an untrusted webview message and returns a fresh object holding only known fields.
 * Checks shape and types only; meaning (dates, placeholders, TTL) is checked by {@link formToTemplate}.
 * @throws {InputValidationError} for anything malformed.
 */
export function parseSendIn(value: unknown): SendIn {
  const m = asObject(value, "message");
  switch (m.type) {
    case "ready":
      return { type: "ready" };
    case "preview":
    case "send":
      return { type: m.type, form: parseForm(m.form) };
    default:
      return invalid("unknown message type");
  }
}

function parseForm(value: unknown): SendForm {
  const f = asObject(value, "form");
  if (typeof f.mode !== "string" || !MODES.includes(f.mode)) invalid("form.mode must be single, repeat or jsonArray");
  if (typeof f.ttlUnit !== "string" || !TTL_UNITS.includes(f.ttlUnit)) invalid("form.ttlUnit must be ms, s or min");
  for (const key of ["count", "startId"] as const) {
    if (typeof f[key] !== "number" || !Number.isSafeInteger(f[key])) invalid(`form.${key} must be an integer`);
  }
  const text = {} as Record<(typeof TEXT_FIELDS)[number], string>;
  for (const key of TEXT_FIELDS) {
    if (typeof f[key] !== "string") invalid(`form.${key} must be a string`);
    text[key] = f[key] as string;
  }
  if (!Array.isArray(f.properties) || f.properties.length > MAX_PROPERTIES) {
    invalid(`form.properties must be an array of at most ${MAX_PROPERTIES} rows`);
  }
  const properties = (f.properties as unknown[]).map((row): FormProperty => {
    const p = asObject(row, "form.properties row");
    if (typeof p.key !== "string" || typeof p.value !== "string" || typeof p.type !== "string" || !PROPERTY_TYPES.includes(p.type)) {
      invalid("form.properties rows need string key/value and type string, number or boolean");
    }
    return { key: p.key as string, value: p.value as string, type: p.type as FormPropertyType };
  });
  return {
    ...text,
    mode: f.mode as SendMode,
    ttlUnit: f.ttlUnit as TtlUnit,
    count: f.count as number,
    startId: f.startId as number,
    properties,
  };
}

/**
 * Converts the form's shared fields into a {@link MessageTemplate}. Blank fields are omitted (unset);
 * TTL is converted to whole milliseconds; property values are parsed by their declared type.
 * @throws {InputValidationError} for an invalid TTL or property row.
 * @example
 * formToTemplate({ ...defaultSendForm(), ttlValue: "2", ttlUnit: "min" }).timeToLiveMs // 120000
 */
export function formToTemplate(form: SendForm): MessageTemplate {
  const template: MessageTemplate = { body: form.body };
  for (const key of [
    "contentType",
    "messageId",
    "correlationId",
    "sessionId",
    "subject",
    "to",
    "replyTo",
    "partitionKey",
    "scheduledEnqueueTimeUtc",
  ] as const) {
    if (form[key] !== "") template[key] = form[key];
  }
  if (form.ttlValue.trim() !== "") {
    const ms = Math.round(Number(form.ttlValue) * TTL_FACTOR[form.ttlUnit]);
    if (!Number.isSafeInteger(ms) || ms < 1) {
      throw new InputValidationError("TTL must be a positive number of at least 1 ms.");
    }
    template.timeToLiveMs = ms;
  }
  if (form.properties.length > 0) template.applicationProperties = parseProperties(form.properties);
  return template;
}

function parseProperties(rows: FormProperty[]): Record<string, PropertyValue> {
  const result: Record<string, PropertyValue> = {};
  for (const [i, row] of rows.entries()) {
    const key = row.key.trim();
    const where = `Property ${i + 1}`;
    if (key === "") throw new InputValidationError(`${where}: key is empty.`);
    if (Object.hasOwn(result, key)) throw new InputValidationError(`${where}: duplicate key "${key}".`);
    if (row.type === "number") {
      const value = row.value.trim() === "" ? Number.NaN : Number(row.value);
      if (!Number.isFinite(value)) throw new InputValidationError(`${where} (${key}): "${row.value}" is not a number.`);
      result[key] = value;
    } else if (row.type === "boolean") {
      if (row.value !== "true" && row.value !== "false") {
        throw new InputValidationError(`${where} (${key}): boolean must be true or false.`);
      }
      result[key] = row.value === "true";
    } else {
      result[key] = row.value;
    }
  }
  return result;
}

/**
 * Builds every message the form describes: single (random `{{id}}`), repeat (sequential from
 * `startId`) or JSON array (form fields are the defaults).
 * @param placeholders Injectable generators for tests.
 * @throws {InputValidationError} / {@link PlaceholderError} for invalid input.
 */
export function buildMessages(form: SendForm, placeholders: Pick<PlaceholderOptions, "guid" | "now" | "random"> = {}): OutgoingMessage[] {
  const template = formToTemplate(form);
  switch (form.mode) {
    case "single":
      return [resolveTemplate(template, { ...placeholders, idStrategy: "random" })];
    case "repeat":
      return buildFromTemplate(template, form.count, { startId: form.startId });
    case "jsonArray":
      return buildFromJsonArray(form.jsonArray, template, { startId: form.startId });
  }
}

/**
 * Resolves the first two messages for the live preview. Never throws: problems come back as
 * `error` (with no items) so the webview can show them inline and disable Send.
 */
export function previewForm(form: SendForm): PreviewDto {
  try {
    let total: number;
    let messages: OutgoingMessage[];
    if (form.mode === "repeat") {
      // Same count check as a real send, but only resolve the messages the preview shows.
      assertIntInRange("count", form.count, 1, MAX_BATCH_SIZE);
      messages = buildMessages({ ...form, count: Math.min(form.count, 2) });
      total = form.count;
    } else {
      messages = buildMessages(form);
      total = messages.length;
    }
    return { total, items: messages.slice(0, 2).map(toPreviewItem) };
  } catch (error) {
    return { total: 0, items: [], error: describeError(error) };
  }
}

function toPreviewItem(message: OutgoingMessage): PreviewItemDto {
  const fields: [string, string][] = [];
  const add = (label: string, value: unknown) => {
    if (value !== undefined && value !== "") fields.push([label, value instanceof Date ? value.toISOString() : String(value)]);
  };
  add("Content type", message.contentType);
  add("Message id", message.messageId);
  add("Correlation id", message.correlationId);
  add("Session id", message.sessionId);
  add("Subject", message.subject);
  add("To", message.to);
  add("Reply to", message.replyTo);
  add("Partition key", message.partitionKey);
  add("Time to live", message.timeToLive === undefined ? undefined : `${message.timeToLive} ms`);
  add("Scheduled enqueue (UTC)", message.scheduledEnqueueTimeUtc);
  const properties = Object.entries(message.applicationProperties ?? {}).map(([key, value]): PropertyDto => ({
    key,
    value: value instanceof Date ? value.toISOString() : String(value),
    type: value === null ? "null" : value instanceof Date ? "date" : (typeof value as "string" | "number" | "boolean"),
  }));
  return { body: typeof message.body === "string" ? message.body : JSON.stringify(message.body), fields, properties };
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function invalid(detail: string): never {
  throw new InputValidationError(`Invalid send panel message: ${detail}.`);
}
