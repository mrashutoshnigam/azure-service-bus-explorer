import { describe, expect, it } from "vitest";
import { formatJson, jsonError, jsonTokens, matchesFilter, minifyJson, relativeTime } from "../../../src/ui/webview/text";

describe("formatJson / minifyJson", () => {
  /** Compact object. Expected: two-space indented output. */
  it("pretty-prints JSON", () => {
    expect(formatJson('{"a":1,"b":[true,null]}')).toBe('{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}');
  });

  /** Indented object. Expected: all insignificant whitespace removed. */
  it("minifies JSON", () => {
    expect(minifyJson('{\n  "a": 1,\n  "b": "x y"\n}')).toBe('{"a":1,"b":"x y"}');
  });

  /** Unquoted and quoted placeholders. Expected: both survive formatting byte-for-byte. */
  it("keeps {{placeholders}} intact, quoted or not", () => {
    expect(formatJson('{"id":{{id}},"ref":"{{guid}}-x","n":{{random(1,5)}}}')).toBe(
      '{\n  "id": {{id}},\n  "ref": "{{guid}}-x",\n  "n": {{random(1,5)}}\n}',
    );
    expect(minifyJson('{ "id": {{id}} }')).toBe('{"id":{{id}}}');
  });

  /** Invalid JSON. Expected: throws, and jsonError reports 1-based line and column. */
  it("reports the line and column of a syntax error", () => {
    const text = '{\n  "a": 1\n  "b": 2\n}';
    expect(() => formatJson(text)).toThrow();
    expect(jsonError(text)).toMatchObject({ line: 3, column: 3 });
  });

  /** Valid JSON, blank text and placeholder JSON. Expected: no error for any of them. */
  it("returns undefined for valid or blank input", () => {
    expect(jsonError('{"a":[1,2]}')).toBeUndefined();
    expect(jsonError("   ")).toBeUndefined();
    expect(jsonError('{"id":{{id}}}')).toBeUndefined();
  });

  /** Error at end of input. Expected: still a usable position (last line). */
  it("locates unexpected end of input", () => {
    expect(jsonError('{"a":')).toMatchObject({ line: 1 });
  });
});

describe("jsonTokens", () => {
  /** Mixed JSON. Expected: keys, strings, numbers, literals and punctuation classified; text round-trips. */
  it("classifies tokens and round-trips the text", () => {
    const text = '{"k": "v", "n": -1.5e3, "t": true, "z": null}';
    const tokens = jsonTokens(text);
    expect(tokens.map((t) => t.text).join("")).toBe(text);
    const kinds = (kind: string) => tokens.filter((t) => t.kind === kind).map((t) => t.text);
    expect(kinds("key")).toEqual(['"k"', '"n"', '"t"', '"z"']);
    expect(kinds("string")).toEqual(['"v"']);
    expect(kinds("number")).toEqual(["-1.5e3"]);
    expect(kinds("literal")).toEqual(["true", "null"]);
  });

  /** Strings with escaped quotes and markup. Expected: one string token, text unchanged (rendered via textContent). */
  it("handles escapes and keeps markup as plain text", () => {
    const text = '["a\\"b<script>"]';
    const tokens = jsonTokens(text);
    expect(tokens.find((t) => t.kind === "string")?.text).toBe('"a\\"b<script>"');
    expect(tokens.map((t) => t.text).join("")).toBe(text);
  });

  /** Truncated body (cut mid-string). Expected: no throw, text round-trips. */
  it("tolerates truncated input", () => {
    const text = '{"a": "unterminated';
    expect(jsonTokens(text).map((t) => t.text).join("")).toBe(text);
  });
});

describe("relativeTime", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  /** Various ages. Expected: compact human phrases; future and invalid handled. */
  it.each([
    ["2026-01-01T11:59:58Z", "just now"],
    ["2026-01-01T11:59:15Z", "45s ago"],
    ["2026-01-01T11:58:00Z", "2 min ago"],
    ["2026-01-01T09:00:00Z", "3 h ago"],
    ["2025-12-29T12:00:00Z", "3 d ago"],
    ["2026-01-01T12:05:00Z", "in 5 min"],
    ["not a date", ""],
  ])("%s → %s", (iso, expected) => {
    expect(relativeTime(iso, now)).toBe(expected);
  });
});

describe("matchesFilter", () => {
  const m = { seq: "42", messageId: "order-7", subject: "Created", correlationId: undefined, body: '{"customer":"Ada"}' };
  /** Blank, id, subject, body and miss. Expected: case-insensitive substring match across fields. */
  it("matches seq, ids, subject and body case-insensitively", () => {
    expect(matchesFilter(m, "")).toBe(true);
    expect(matchesFilter(m, "ORDER")).toBe(true);
    expect(matchesFilter(m, "created")).toBe(true);
    expect(matchesFilter(m, "ada")).toBe(true);
    expect(matchesFilter(m, "42")).toBe(true);
    expect(matchesFilter(m, "bob")).toBe(false);
  });
});
