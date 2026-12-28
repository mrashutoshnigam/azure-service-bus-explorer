import { InputValidationError, PlaceholderError, describeError } from "./errors";
import type { MessageTemplate, OutgoingMessage, PropertyValue } from "./model";
import { resolvePlaceholders, type IdStrategy, type PlaceholderOptions } from "./placeholders";
import { assertIntInRange } from "./validation";

/** Upper bound for one batch request; guards against accidental huge counts. */
export const MAX_BATCH_SIZE = 100_000;

export interface BatchBuildOptions {
  /** First `{{id}}` when sequential. Default 1. */
  startId?: number;
  /** Default `sequential` for batches. */
  idStrategy?: IdStrategy;
}

type TextField = "messageId" | "correlationId" | "sessionId" | "subject" | "to" | "replyTo" | "partitionKey";
const TEXT_FIELDS: readonly TextField[] = [
  "messageId",
  "correlationId",
  "sessionId",
  "subject",
  "to",
  "replyTo",
  "partitionKey",
];

/**
 * Resolves one template into a sendable message: placeholders are expanded in the body,
 * text properties, `scheduledEnqueueTimeUtc` and string-valued application properties.
 * Empty-string fields are treated as unset.
 *
 * @throws {InputValidationError} for an invalid TTL or schedule time.
 * @throws {PlaceholderError} for invalid placeholder arguments.
 */
export function resolveTemplate(template: MessageTemplate, options: PlaceholderOptions = {}): OutgoingMessage {
  const resolve = (text: string): string => resolvePlaceholders(text, options);
  const message: OutgoingMessage = { body: resolve(template.body) };

  if (template.contentType) message.contentType = template.contentType;
  for (const field of TEXT_FIELDS) {
    const value = template[field];
    if (value) message[field] = resolve(value);
  }

  if (template.timeToLiveMs !== undefined) {
    assertIntInRange("timeToLiveMs", template.timeToLiveMs, 1, Number.MAX_SAFE_INTEGER);
    message.timeToLive = template.timeToLiveMs;
  }

  if (template.scheduledEnqueueTimeUtc) {
    const text = resolve(template.scheduledEnqueueTimeUtc);
    const date = new Date(text);
    if (Number.isNaN(date.getTime())) {
      throw new InputValidationError(`scheduledEnqueueTimeUtc "${text}" is not a valid date.`);
    }
    message.scheduledEnqueueTimeUtc = date;
  }

  if (template.applicationProperties) {
    const entries = Object.entries(template.applicationProperties).map(
      ([key, value]): [string, PropertyValue] => [key, typeof value === "string" ? resolve(value) : value],
    );
    message.applicationProperties = Object.fromEntries(entries);
  }

  return message;
}

/**
 * Batch mode A: the same template sent `count` times; placeholders resolve per message.
 * `{{index}}` is 0..count-1 and, by default, `{{id}}` is `startId + index`.
 *
 * @throws {InputValidationError} when `count` is not an integer in 1..{@link MAX_BATCH_SIZE}.
 */
export function buildFromTemplate(
  template: MessageTemplate,
  count: number,
  options: BatchBuildOptions = {},
): OutgoingMessage[] {
  assertIntInRange("count", count, 1, MAX_BATCH_SIZE);
  const { startId = 1, idStrategy = "sequential" } = options;
  return Array.from({ length: count }, (_, index) => resolveTemplate(template, { index, startId, idStrategy }));
}

/** An element of the batch-mode-B JSON array: any template field, with `body` as text or a JSON value. */
type BatchItem = Partial<Omit<MessageTemplate, "body">> & { body?: unknown };

/**
 * Batch mode B: a JSON array of messages. Each item overrides `defaults`; application properties
 * are merged (item wins). A non-string `body` is serialised to JSON and `contentType` defaults to
 * `application/json`. `{{index}}` is the item's position in the array.
 *
 * @throws {InputValidationError} for invalid JSON, a non-array/empty array, a non-object item, or
 *         an invalid field; item problems are prefixed with `Item <n>:`.
 */
export function buildFromJsonArray(
  json: string,
  defaults: MessageTemplate,
  options: BatchBuildOptions = {},
): OutgoingMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new InputValidationError(`Batch JSON is not valid: ${describeError(error)}`);
  }
  if (!Array.isArray(parsed)) throw new InputValidationError("Batch JSON must be an array of messages.");
  assertIntInRange("Batch item count", parsed.length, 1, MAX_BATCH_SIZE);

  const { startId = 1, idStrategy = "sequential" } = options;
  return parsed.map((item: unknown, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new InputValidationError(`Item ${index}: must be a JSON object.`);
    }
    const entry = item as BatchItem;
    assertItemFieldTypes(entry, index);
    const rawBody = entry.body === undefined ? defaults.body : entry.body;
    const isText = typeof rawBody === "string";
    const merged: MessageTemplate = {
      ...defaults,
      ...(entry as Partial<MessageTemplate>),
      body: isText ? rawBody : JSON.stringify(rawBody),
      contentType: entry.contentType ?? defaults.contentType ?? (isText ? undefined : "application/json"),
      applicationProperties: { ...defaults.applicationProperties, ...entry.applicationProperties },
    };
    try {
      return resolveTemplate(merged, { index, startId, idStrategy });
    } catch (error) {
      if (error instanceof InputValidationError || error instanceof PlaceholderError) {
        throw new InputValidationError(`Item ${index}: ${error.message}`);
      }
      throw error;
    }
  });
}

const ITEM_STRING_FIELDS = [...TEXT_FIELDS, "contentType", "scheduledEnqueueTimeUtc"] as const;

/**
 * JSON items are untrusted: rejects wrong-typed fields with an `Item <n>:` error before they reach
 * {@link resolveTemplate}, which would otherwise fail with a bare TypeError.
 * @throws {InputValidationError} naming the item and the field.
 */
function assertItemFieldTypes(item: BatchItem, index: number): void {
  const fail = (detail: string): never => {
    throw new InputValidationError(`Item ${index}: ${detail}`);
  };
  for (const field of ITEM_STRING_FIELDS) {
    if (item[field] !== undefined && typeof item[field] !== "string") fail(`${field} must be a string.`);
  }
  if (item.timeToLiveMs !== undefined) {
    assertIntInRange(`Item ${index}: timeToLiveMs`, item.timeToLiveMs, 1, Number.MAX_SAFE_INTEGER);
  }
  const props: unknown = item.applicationProperties;
  if (props === undefined) return;
  if (props === null || typeof props !== "object" || Array.isArray(props)) fail("applicationProperties must be an object.");
  for (const [key, value] of Object.entries(props as object)) {
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) {
      fail(`applicationProperties.${key} must be a string, number, boolean or null.`);
    }
  }
}
