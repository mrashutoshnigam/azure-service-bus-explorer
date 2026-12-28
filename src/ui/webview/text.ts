/**
 * Pure text helpers for the webviews: JSON format/minify/validate (placeholder-aware), a JSON
 * tokenizer for highlighting, relative times and the message filter. No DOM, so unit-testable.
 */

/** A JSON syntax error with a 1-based position in the original text. */
export interface JsonErrorInfo {
  message: string;
  line: number;
  column: number;
}

/** Pretty-prints JSON text with two-space indent. `{{placeholders}}` are kept as written. Throws on invalid JSON. */
export function formatJson(text: string): string {
  return reformat(text, 2);
}

/** Removes insignificant whitespace from JSON text, keeping `{{placeholders}}`. Throws on invalid JSON. */
export function minifyJson(text: string): string {
  return reformat(text, 0);
}

/** The first syntax error in `text`, or undefined when it is valid JSON (placeholders allowed) or blank. */
export function jsonError(text: string): JsonErrorInfo | undefined {
  if (text.trim() === "") return undefined;
  const masked = mask(text);
  try {
    JSON.parse(masked.text);
    return undefined;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const at = /position (\d+)/.exec(raw);
    const position = masked.toOriginal(at ? Number(at[1]) : masked.text.length);
    const before = text.slice(0, position).split("\n");
    return {
      message: raw.replace(/\s*in JSON at position \d+.*$/, "").replace(/^JSON\.parse: /, ""),
      line: before.length,
      column: (before.at(-1)?.length ?? 0) + 1,
    };
  }
}

function reformat(text: string, indent: number): string {
  const masked = mask(text);
  return masked.unmask(JSON.stringify(JSON.parse(masked.text), null, indent));
}

const PLACEHOLDER = /\{\{[^{}]*\}\}/g;

/**
 * Replaces each `{{token}}` with a fixed-width integer sentinel, which is valid JSON both as a bare
 * value and inside a string, so placeholder templates can be parsed and re-serialised losslessly.
 */
function mask(text: string): { text: string; unmask: (json: string) => string; toOriginal: (position: number) => number } {
  const tokens = text.match(PLACEHOLDER) ?? [];
  // 15 digits: exact as a double, and every sentinel has the same width (up to 10 000 tokens).
  const base = [900719925470000, 800719925470000, 700719925470000].find((b) => !text.includes(String(b).slice(0, 10))) ?? 900719925470000;
  const sentinel = (i: number) => String(base + i);
  const edits: { at: number; added: number }[] = [];
  let i = 0;
  let shift = 0;
  const out = text.replace(PLACEHOLDER, (token, offset: number) => {
    const s = sentinel(i++);
    edits.push({ at: offset + shift, added: s.length - token.length });
    shift += s.length - token.length;
    return s;
  });
  return {
    text: out,
    unmask: (json) => json.replace(new RegExp(`${String(base).slice(0, 11)}\\d{4}`, "g"), (s) => tokens[Number(s) - base] ?? s),
    toOriginal: (position) => position - edits.filter((e) => e.at < position).reduce((sum, e) => sum + e.added, 0),
  };
}

/** A highlighting token; concatenating every token's text gives back the input exactly. */
export interface JsonToken {
  text: string;
  kind: "key" | "string" | "number" | "literal" | "punct" | "plain";
}

/** Splits JSON(-ish) text into tokens for highlighting. Never throws; tolerant of truncated or invalid input. */
export function jsonTokens(text: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  const re = /("(?:[^"\\]|\\.)*"?)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])|([^"\-\d{}[\],:tfn]+|.)/gs;
  const colonNext = /\s*:/y;
  for (const m of text.matchAll(re)) {
    const isKey = () => {
      colonNext.lastIndex = (m.index ?? 0) + m[0].length;
      return colonNext.test(text);
    };
    const kind: JsonToken["kind"] =
      m[1] !== undefined ? (isKey() ? "key" : "string") : m[2] !== undefined ? "number" : m[3] !== undefined ? "literal" : m[4] !== undefined ? "punct" : "plain";
    const last = tokens.at(-1);
    if (kind === "plain" && last?.kind === "plain") last.text += m[0];
    else tokens.push({ text: m[0], kind });
  }
  return tokens;
}

/** "just now", "45s ago", "2 min ago", "3 h ago", "3 d ago" (or "in …" for the future); "" when unparsable. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const seconds = Math.round((now - time) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 5) return "just now";
  const amount =
    abs < 60 ? `${abs}s` : abs < 3600 ? `${Math.floor(abs / 60)} min` : abs < 86_400 ? `${Math.floor(abs / 3600)} h` : `${Math.floor(abs / 86_400)} d`;
  return seconds >= 0 ? `${amount} ago` : `in ${amount}`;
}

/** Case-insensitive substring match of `query` against a message's sequence number, ids, subject and body. */
export function matchesFilter(
  m: { seq: string; messageId?: string; correlationId?: string; subject?: string; body: string },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return [m.seq, m.messageId, m.correlationId, m.subject, m.body].some((v) => v !== undefined && v.toLowerCase().includes(q));
}
