import { randomUUID } from "node:crypto";
import { PlaceholderError } from "./errors";

/** How `{{id}}` is generated: `sequential` = startId + index, `random` = random positive int32. */
export type IdStrategy = "sequential" | "random";

export interface PlaceholderOptions {
  /** 0-based position of the message in its batch. Default 0. */
  index?: number;
  /** Default `random` (single send). Batch builders default to `sequential`. */
  idStrategy?: IdStrategy;
  /** First sequential id. Default 1. */
  startId?: number;
  /** Injectable sources for deterministic tests. */
  guid?: () => string;
  now?: () => Date;
  random?: () => number;
}

const MAX_INT32 = 2_147_483_647;
const TOKEN = /\{\{\s*([A-Za-z]+)\s*(?:\(([^)]*)\))?\s*\}\}/g;

/**
 * Replaces `{{placeholders}}` in `text`. Supported tokens (case-insensitive, whitespace-tolerant):
 *
 * - `{{guid}}`           a new GUID per occurrence
 * - `{{id}}`             integer id (sequential `startId + index`, or random 1..2^31-1)
 * - `{{index}}`          0-based position in the batch
 * - `{{now}}`            current UTC time, ISO-8601
 * - `{{random(min,max)}}` random integer, inclusive bounds
 *
 * Unknown tokens (and known tokens given arguments they do not take) are left untouched,
 * so ordinary braces in JSON or templates are safe.
 *
 * @example
 * resolvePlaceholders('{"id":{{id}}}', { idStrategy: "sequential", startId: 100, index: 4 }) // '{"id":104}'
 * @throws {PlaceholderError} when `random(...)` has missing or invalid arguments.
 */
export function resolvePlaceholders(text: string, options: PlaceholderOptions = {}): string {
  const { index = 0, idStrategy = "random", startId = 1 } = options;
  const guid = options.guid ?? randomUUID;
  const now = options.now ?? (() => new Date());
  const random = options.random ?? Math.random;

  return text.replace(TOKEN, (match: string, rawName: string, rawArgs: string | undefined) => {
    const name = rawName.toLowerCase();
    if (rawArgs !== undefined && name !== "random") return match;

    switch (name) {
      case "guid":
        return guid();
      case "id":
        return String(idStrategy === "sequential" ? startId + index : randomInt(1, MAX_INT32, random));
      case "index":
        return String(index);
      case "now":
        return now().toISOString();
      case "random":
        return String(parseRandom(rawArgs, match, random));
      default:
        return match;
    }
  });
}

function randomInt(min: number, max: number, random: () => number): number {
  return min + Math.floor(random() * (max - min + 1));
}

function parseRandom(rawArgs: string | undefined, token: string, random: () => number): number {
  const parts = rawArgs?.split(",").map((p) => p.trim()) ?? [];
  if (parts.length !== 2) throw new PlaceholderError(`${token} requires two arguments: random(min,max).`);
  const [min, max] = parts.map(Number) as [number, number];
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) {
    throw new PlaceholderError(`${token}: min and max must be integers.`);
  }
  if (min > max) throw new PlaceholderError(`${token}: min must not be greater than max.`);
  return randomInt(min, max, random);
}
