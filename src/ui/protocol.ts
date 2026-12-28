/**
 * Message protocol between the entity panel's webview and the extension host, plus the mapping of
 * broker messages to webview-safe DTOs. No `vscode` import and no runtime SDK import: the webview
 * bundle imports this file's types, and unit tests exercise validation and mapping directly.
 *
 * Rules: sequence numbers cross the boundary as decimal strings (never bigint); the SDK `raw`
 * handle never leaves the host; every inbound message is validated by {@link parseEntityIn}.
 */
import { InputValidationError } from "../services/errors";
import type { EntityCounts, PropertyValue, ReceivedMessage } from "../services/model";
import { MAX_RECEIVE_BATCH } from "../services/service";

/** Messages per peek page. */
export const PEEK_PAGE_SIZE = 50;
/** Upper bound on sequence numbers in one settle/resubmit request (sanity limit on untrusted input). */
export const MAX_SELECTION = 1_000;
/** Bodies longer than this many characters are truncated for display. */
export const MAX_BODY_DISPLAY_CHARS = 256 * 1024;

/** Peek is non-destructive (default); receive locks messages for settlement. */
export type ViewMode = "peek" | "receive";
export type SettleAction = "complete" | "abandon" | "deadLetter";

/** Header shown at the top of the panel. */
export interface EntityHeaderDto {
  kind: "queue" | "topic" | "subscription";
  /** `queue`, `topic`, or `topic/subscription`. */
  title: string;
  status: string;
  requiresSession: boolean;
  /** Absent for topics. */
  counts?: EntityCounts;
  /** Topics only. */
  subscriptionCount?: number;
}

export interface PropertyDto {
  key: string;
  value: string;
  type: "string" | "number" | "boolean" | "date" | "null";
}

/** A message as the webview sees it. Every field is a JSON primitive. */
export interface MessageDto {
  /** Decimal sequence number; empty if the broker did not supply one. */
  seq: string;
  messageId?: string;
  correlationId?: string;
  sessionId?: string;
  subject?: string;
  contentType?: string;
  to?: string;
  replyTo?: string;
  partitionKey?: string;
  /** ISO-8601. */
  enqueuedTime?: string;
  expiresAt?: string;
  /** Set only for received (locked) messages. */
  lockedUntil?: string;
  deliveryCount?: number;
  timeToLiveMs?: number;
  body: string;
  bodyFormat: BodyFormat;
  /** Encoded body size in bytes (the broker does not report total message size). */
  bodySize: number;
  bodyTruncated: boolean;
  properties: PropertyDto[];
  deadLetterReason?: string;
  deadLetterErrorDescription?: string;
}

export interface FailureDto {
  seq?: string;
  messageId?: string;
  error: string;
}

/** Webview → host. */
export type EntityIn =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "loadMore" }
  | { type: "setView"; deadLetter: boolean; mode: ViewMode }
  | { type: "receive"; max: number }
  | { type: "settle"; action: SettleAction; seq: string[] }
  | { type: "resubmit"; seq: string[]; regenerateMessageId: boolean }
  | { type: "openSend" };

/** Host → webview. */
export type EntityOut =
  | { type: "state"; header: EntityHeaderDto; deadLetter: boolean; mode: ViewMode; canPeek: boolean; notice?: string }
  | { type: "messages"; replace: boolean; items: MessageDto[]; hasMore: boolean }
  | { type: "removed"; seq: string[] }
  | { type: "report"; text: string; failures: FailureDto[] }
  | { type: "busy"; on: boolean }
  | { type: "error"; message: string };

const SEQ_PATTERN = /^\d{1,20}$/;
const MODES: readonly string[] = ["peek", "receive"] satisfies ViewMode[];
const ACTIONS: readonly string[] = ["complete", "abandon", "deadLetter"] satisfies SettleAction[];

/**
 * Validates an untrusted webview message and returns a fresh object holding only known fields.
 * @throws {InputValidationError} for anything malformed.
 */
export function parseEntityIn(value: unknown): EntityIn {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid("message must be an object");
  const m = value as Record<string, unknown>;
  switch (m.type) {
    case "ready":
    case "refresh":
    case "loadMore":
    case "openSend":
      return { type: m.type };
    case "setView":
      if (typeof m.deadLetter !== "boolean") invalid("deadLetter must be a boolean");
      if (typeof m.mode !== "string" || !MODES.includes(m.mode)) invalid("mode must be peek or receive");
      return { type: "setView", deadLetter: m.deadLetter, mode: m.mode as ViewMode };
    case "receive":
      if (typeof m.max !== "number" || !Number.isInteger(m.max) || m.max < 1 || m.max > MAX_RECEIVE_BATCH) {
        invalid(`max must be an integer from 1 to ${MAX_RECEIVE_BATCH}`);
      }
      return { type: "receive", max: m.max };
    case "settle":
      if (typeof m.action !== "string" || !ACTIONS.includes(m.action)) invalid("unknown settle action");
      return { type: "settle", action: m.action as SettleAction, seq: parseSeqList(m.seq) };
    case "resubmit":
      if (typeof m.regenerateMessageId !== "boolean") invalid("regenerateMessageId must be a boolean");
      return { type: "resubmit", seq: parseSeqList(m.seq), regenerateMessageId: m.regenerateMessageId };
    default:
      invalid("unknown message type");
  }
}

function parseSeqList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SELECTION) {
    invalid(`select between 1 and ${MAX_SELECTION} messages`);
  }
  for (const seq of value) {
    if (typeof seq !== "string" || !SEQ_PATTERN.test(seq)) invalid("sequence numbers must be decimal strings");
  }
  return [...(value as string[])];
}

function invalid(detail: string): never {
  throw new InputValidationError(`Invalid request from panel: ${detail}.`);
}

/** Maps a broker message to a {@link MessageDto}. Never copies `raw`. */
export function toMessageDto(message: ReceivedMessage): MessageDto {
  const body = renderBody(message.body, message.contentType);
  return {
    seq: message.sequenceNumber?.toString() ?? "",
    messageId: optionalString(message.messageId),
    correlationId: optionalString(message.correlationId),
    sessionId: message.sessionId,
    subject: message.subject,
    contentType: message.contentType,
    to: message.to,
    replyTo: message.replyTo,
    partitionKey: message.partitionKey,
    enqueuedTime: message.enqueuedTimeUtc?.toISOString(),
    expiresAt: validIso(message.expiresAtUtc),
    lockedUntil: message.lockedUntilUtc?.toISOString(),
    deliveryCount: message.deliveryCount,
    timeToLiveMs: message.timeToLive,
    body: body.text,
    bodyFormat: body.format,
    bodySize: body.size,
    bodyTruncated: body.truncated,
    properties: Object.entries(message.applicationProperties ?? {}).map(([key, value]) => toPropertyDto(key, value)),
    deadLetterReason: message.deadLetterReason,
    deadLetterErrorDescription: message.deadLetterErrorDescription,
  };
}

/** How a body is displayed: pretty JSON, plain text, or a hex dump of binary. */
export type BodyFormat = "json" | "text" | "hex";

/**
 * Renders a message body for display (pitfall 7: bodies may be strings, SDK-decoded JSON values,
 * or bytes). JSON is pretty-printed; bytes are decoded as UTF-8 when they are clean text, otherwise
 * shown as hex. Text is capped at {@link MAX_BODY_DISPLAY_CHARS}.
 * @example
 * renderBody('{"a":1}', "application/json") // { text: '{\n  "a": 1\n}', format: "json", size: 7, truncated: false }
 */
export function renderBody(
  body: unknown,
  contentType: string | undefined,
): { text: string; format: BodyFormat; size: number; truncated: boolean } {
  if (body === undefined || body === null) return cap("", "text", 0);
  if (body instanceof Uint8Array) {
    const text = decodeCleanUtf8(body);
    return text === undefined ? cap(hex(body), "hex", body.byteLength) : textOrJson(text, contentType, body.byteLength);
  }
  if (typeof body === "string") return textOrJson(body, contentType, utf8Length(body));
  let json: string | undefined;
  try {
    json = JSON.stringify(body);
  } catch {
    // Circular or bigint-holding values: fall through to String().
  }
  if (json === undefined) return cap(String(body), "text", utf8Length(String(body)));
  return cap(JSON.stringify(body, null, 2), "json", utf8Length(json));
}

function textOrJson(text: string, contentType: string | undefined, size: number) {
  const trimmed = text.trimStart();
  if (/json/i.test(contentType ?? "") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return cap(JSON.stringify(JSON.parse(text), null, 2), "json", size);
    } catch {
      // Not JSON after all: show verbatim.
    }
  }
  return cap(text, "text", size);
}

function cap(text: string, format: BodyFormat, size: number) {
  const truncated = text.length > MAX_BODY_DISPLAY_CHARS;
  return { text: truncated ? text.slice(0, MAX_BODY_DISPLAY_CHARS) : text, format, size, truncated };
}

/** UTF-8 text, or undefined when the bytes are not valid UTF-8 or contain control characters. */
function decodeCleanUtf8(bytes: Uint8Array): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
}

function hex(bytes: Uint8Array): string {
  // Cap before formatting: 3 display chars per byte.
  const shown = bytes.subarray(0, Math.ceil(MAX_BODY_DISPLAY_CHARS / 3) + 1);
  return Array.from(shown, (b) => b.toString(16).padStart(2, "0")).join(" ");
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function optionalString(value: string | number | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

/** Messages without a TTL report an expiry far beyond what Date can serialise; omit those. */
function validIso(date: Date | undefined): string | undefined {
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

function toPropertyDto(key: string, value: PropertyValue | undefined): PropertyDto {
  if (value === null || value === undefined) return { key, value: "null", type: "null" };
  if (value instanceof Date) return { key, value: validIso(value) ?? String(value), type: "date" };
  const type = typeof value;
  return { key, value: String(value), type: type === "number" || type === "boolean" ? type : "string" };
}
