import { describe, expect, it } from "vitest";
import { PlaceholderError } from "../../src/services/errors";
import { resolvePlaceholders } from "../../src/services/placeholders";

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

describe("resolvePlaceholders", () => {
  /** Each {{guid}} occurrence is replaced independently. Expected: two valid, different GUIDs. */
  it("generates a distinct GUID per occurrence", () => {
    const [a, b] = resolvePlaceholders("{{guid}}|{{guid}}").split("|");
    expect(a).toMatch(GUID);
    expect(b).toMatch(GUID);
    expect(a).not.toBe(b);
  });

  /** An injected generator replaces the default. Expected: the injected value appears verbatim. */
  it("uses the injected GUID generator", () => {
    expect(resolvePlaceholders("id={{guid}}", { guid: () => "fixed" })).toBe("id=fixed");
  });

  /** Sequential ids are startId + index. Expected: 100 + 4 = 104. */
  it("generates a sequential {{id}} from startId and index", () => {
    expect(resolvePlaceholders("{{id}}", { idStrategy: "sequential", startId: 100, index: 4 })).toBe("104");
  });

  /** Random ids stay within 1..2^31-1 at both extremes of the random source. Expected: 1 and 2147483647. */
  it("keeps random {{id}} inside the positive int32 range", () => {
    expect(resolvePlaceholders("{{id}}", { random: () => 0 })).toBe("1");
    expect(resolvePlaceholders("{{id}}", { random: () => 0.9999999999 })).toBe("2147483647");
  });

  /** {{index}} echoes the batch position. Expected: "7". */
  it("resolves {{index}} to the batch position", () => {
    expect(resolvePlaceholders("{{index}}", { index: 7 })).toBe("7");
  });

  /** {{now}} uses the injected clock in ISO-8601 UTC. Expected: exact ISO string. */
  it("resolves {{now}} as an ISO-8601 UTC timestamp", () => {
    const now = () => new Date("2026-01-02T03:04:05.000Z");
    expect(resolvePlaceholders("{{now}}", { now })).toBe("2026-01-02T03:04:05.000Z");
  });

  /** random(min,max) is inclusive at both ends. Expected: min for 0, max for ~1. */
  it("resolves {{random(min,max)}} with inclusive bounds", () => {
    expect(resolvePlaceholders("{{random(1,10)}}", { random: () => 0 })).toBe("1");
    expect(resolvePlaceholders("{{random(1,10)}}", { random: () => 0.999999 })).toBe("10");
  });

  /** Negative bounds and inner whitespace are accepted. Expected: -5 at the low end. */
  it("accepts negative bounds and whitespace in random()", () => {
    expect(resolvePlaceholders("{{ random( -5 , 5 ) }}", { random: () => 0 })).toBe("-5");
  });

  /** Token names are case-insensitive and tolerate inner spaces. Expected: both replaced. */
  it("is case-insensitive and whitespace-tolerant", () => {
    expect(resolvePlaceholders("{{ GUID }}-{{Index}}", { guid: () => "g", index: 2 })).toBe("g-2");
  });

  /** Several different tokens in one string. Expected: all replaced, surrounding text intact. */
  it("replaces multiple tokens in one string", () => {
    const text = '{"id":{{id}},"at":"{{now}}","n":{{index}}}';
    const result = resolvePlaceholders(text, {
      idStrategy: "sequential",
      startId: 10,
      index: 1,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(result).toBe('{"id":11,"at":"2026-01-01T00:00:00.000Z","n":1}');
  });

  /** Unknown tokens and plain JSON braces are not ours. Expected: text returned unchanged. */
  it("leaves unknown tokens and ordinary braces untouched", () => {
    const text = '{"a":{"b":1}} {{unknown}} {{ }} {{}}';
    expect(resolvePlaceholders(text)).toBe(text);
  });

  /** A known token given arguments it does not take is not recognised. Expected: unchanged. */
  it("leaves {{guid(1)}} untouched", () => {
    expect(resolvePlaceholders("{{guid(1)}}", { guid: () => "g" })).toBe("{{guid(1)}}");
  });

  /** Extra outer braces survive. Expected: "{g}". */
  it("resolves the inner token of {{{guid}}}", () => {
    expect(resolvePlaceholders("{{{guid}}}", { guid: () => "g" })).toBe("{g}");
  });

  /** Invalid random() usages fail loudly rather than sending a bad message. Expected: PlaceholderError. */
  it("throws PlaceholderError for invalid random() arguments", () => {
    for (const bad of ["{{random}}", "{{random()}}", "{{random(1)}}", "{{random(a,b)}}", "{{random(1.5,3)}}", "{{random(5,1)}}"]) {
      expect(() => resolvePlaceholders(bad), bad).toThrow(PlaceholderError);
    }
  });
});
