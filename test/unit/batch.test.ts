import { describe, expect, it } from "vitest";
import { MAX_BATCH_SIZE, buildFromJsonArray, buildFromTemplate, resolveTemplate } from "../../src/services/batch";
import { InputValidationError } from "../../src/services/errors";
import type { MessageTemplate } from "../../src/services/model";

const base: MessageTemplate = { body: '{"id":{{id}},"ref":"{{guid}}"}', contentType: "application/json" };

describe("resolveTemplate", () => {
  /** Placeholders in body, text fields and string properties are expanded; other property types pass through. Expected: all resolved. */
  it("resolves placeholders in body, text fields and application properties", () => {
    const message = resolveTemplate(
      {
        body: "n={{index}}",
        subject: "s-{{index}}",
        correlationId: "{{guid}}",
        applicationProperties: { tag: "t{{index}}", count: 5, flag: true, none: null },
      },
      { index: 3, guid: () => "G" },
    );
    expect(message.body).toBe("n=3");
    expect(message.subject).toBe("s-3");
    expect(message.correlationId).toBe("G");
    expect(message.applicationProperties).toEqual({ tag: "t3", count: 5, flag: true, none: null });
  });

  /** Empty strings from blank form inputs mean "unset". Expected: those fields are absent. */
  it("treats empty-string fields as unset", () => {
    const message = resolveTemplate({ body: "x", subject: "", to: "", contentType: "" });
    expect(message).toEqual({ body: "x" });
  });

  /** TTL must be a positive integer. Expected: InputValidationError for 0, negative and fractional values. */
  it("rejects invalid timeToLiveMs", () => {
    for (const ttl of [0, -5, 1.5]) {
      expect(() => resolveTemplate({ body: "x", timeToLiveMs: ttl }), String(ttl)).toThrow(InputValidationError);
    }
    expect(resolveTemplate({ body: "x", timeToLiveMs: 60_000 }).timeToLive).toBe(60_000);
  });

  /** The schedule time may itself be a placeholder. Expected: parsed Date; garbage rejected. */
  it("parses scheduledEnqueueTimeUtc and rejects invalid dates", () => {
    const ok = resolveTemplate(
      { body: "x", scheduledEnqueueTimeUtc: "{{now}}" },
      { now: () => new Date("2026-05-01T10:00:00.000Z") },
    );
    expect(ok.scheduledEnqueueTimeUtc?.toISOString()).toBe("2026-05-01T10:00:00.000Z");
    expect(() => resolveTemplate({ body: "x", scheduledEnqueueTimeUtc: "tomorrow-ish" })).toThrow(InputValidationError);
  });
});

describe("buildFromTemplate", () => {
  /** Batch mode A with defaults. Expected: N messages, ids 1..N in order, all GUIDs unique. */
  it("produces sequential ids and unique GUIDs", () => {
    const messages = buildFromTemplate(base, 25);
    expect(messages).toHaveLength(25);
    const bodies = messages.map((m) => JSON.parse(m.body as string) as { id: number; ref: string });
    expect(bodies.map((b) => b.id)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(new Set(bodies.map((b) => b.ref)).size).toBe(25);
  });

  /** startId shifts the sequence. Expected: ids start at 1000. */
  it("honours startId", () => {
    const ids = buildFromTemplate({ body: "{{id}}" }, 3, { startId: 1000 }).map((m) => m.body);
    expect(ids).toEqual(["1000", "1001", "1002"]);
  });

  /** Random strategy can be requested explicitly. Expected: ids are valid positive integers (not startId+index). */
  it("supports the random id strategy", () => {
    const ids = buildFromTemplate({ body: "{{id}}" }, 5, { idStrategy: "random" }).map((m) => Number(m.body));
    expect(ids.every((n) => Number.isInteger(n) && n >= 1 && n <= 2_147_483_647)).toBe(true);
  });

  /** Count must be an integer in 1..MAX. Expected: InputValidationError for 0, negative, fractional, NaN and too large. */
  it("validates count", () => {
    for (const count of [0, -1, 1.5, Number.NaN, MAX_BATCH_SIZE + 1]) {
      expect(() => buildFromTemplate(base, count), String(count)).toThrow(InputValidationError);
    }
  });
});

describe("buildFromJsonArray", () => {
  /** Item values override defaults; properties are merged with the item winning. Expected: merged result. */
  it("merges items over defaults", () => {
    const json = JSON.stringify([
      { body: "a", subject: "item-subject", applicationProperties: { x: "item", y: 2 } },
      { body: "b" },
    ]);
    const [first, second] = buildFromJsonArray(json, {
      body: "default",
      subject: "default-subject",
      applicationProperties: { x: "default", z: true },
    });
    expect(first?.subject).toBe("item-subject");
    expect(first?.applicationProperties).toEqual({ x: "item", y: 2, z: true });
    expect(second?.subject).toBe("default-subject");
  });

  /** Object bodies are serialised, defaulting the content type; string bodies are left alone. Expected: JSON text + application/json. */
  it("serialises object bodies and defaults contentType to JSON", () => {
    const [obj, text] = buildFromJsonArray(JSON.stringify([{ body: { id: "{{index}}" } }, { body: "plain" }]), { body: "" });
    expect(obj?.body).toBe('{"id":"0"}');
    expect(obj?.contentType).toBe("application/json");
    expect(text?.body).toBe("plain");
    expect(text?.contentType).toBeUndefined();
  });

  /** An item without a body falls back to the default body. Expected: default body, resolved per item. */
  it("falls back to the default body and resolves {{index}} by array position", () => {
    const messages = buildFromJsonArray("[{},{}]", { body: "row-{{index}}" });
    expect(messages.map((m) => m.body)).toEqual(["row-0", "row-1"]);
  });

  /** Structural problems are reported clearly. Expected: InputValidationError for each. */
  it("rejects malformed input", () => {
    const template = { body: "x" };
    for (const bad of ["{not json", '{"a":1}', "[]", "[1]", "[null]", "[[1]]"]) {
      expect(() => buildFromJsonArray(bad, template), bad).toThrow(InputValidationError);
    }
  });

  /** Failures inside an item identify the item. Expected: message starts with the item index. */
  it("prefixes item errors with the item index", () => {
    const json = JSON.stringify([{ body: "ok" }, { body: "{{random(5,1)}}" }]);
    expect(() => buildFromJsonArray(json, { body: "" })).toThrow(/^Item 1:/);
    const badTtl = JSON.stringify([{ body: "ok", timeToLiveMs: -1 }]);
    expect(() => buildFromJsonArray(badTtl, { body: "" })).toThrow(/^Item 0:/);
  });

  /** Untrusted JSON with wrong-typed fields. Expected: InputValidationError "Item n: <field> ..." for each, never a TypeError. */
  it("rejects wrong-typed item fields with the item prefix", () => {
    const badItems: [object, RegExp][] = [
      [{ messageId: 5 }, /^Item 1: messageId must be a string/],
      [{ contentType: true }, /^Item 1: contentType must be a string/],
      [{ scheduledEnqueueTimeUtc: 0 }, /^Item 1: scheduledEnqueueTimeUtc must be a string/],
      [{ timeToLiveMs: "100" }, /^Item 1: timeToLiveMs must be an integer/],
      [{ applicationProperties: "x" }, /^Item 1: applicationProperties must be an object/],
      [{ applicationProperties: [1] }, /^Item 1: applicationProperties must be an object/],
      [{ applicationProperties: { nested: { a: 1 } } }, /^Item 1: applicationProperties\.nested must be a string, number, boolean or null/],
    ];
    for (const [item, expected] of badItems) {
      const json = JSON.stringify([{ body: "ok" }, item]);
      const act = () => buildFromJsonArray(json, { body: "" });
      expect(act, JSON.stringify(item)).toThrow(InputValidationError);
      expect(act, JSON.stringify(item)).toThrow(expected);
    }
  });

  /** Valid scalar property types and explicit nulls in items. Expected: accepted and merged as-is. */
  it("accepts string, number, boolean and null application property values", () => {
    const json = JSON.stringify([{ applicationProperties: { s: "a", n: 1, b: false, z: null } }]);
    const [message] = buildFromJsonArray(json, { body: "x" });
    expect(message?.applicationProperties).toEqual({ s: "a", n: 1, b: false, z: null });
  });
});
