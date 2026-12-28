import { describe, expect, it } from "vitest";
import { InputValidationError } from "../../../src/services/errors";
import { MAX_SELECTION, parseEntityIn, renderBody, toMessageDto } from "../../../src/ui/protocol";
import { received } from "../fakes";

describe("parseEntityIn", () => {
  /** Every well-formed message type. Expected: returned as-is (only known fields kept). */
  it("accepts each valid message", () => {
    const valid = [
      { type: "ready" },
      { type: "refresh" },
      { type: "loadMore" },
      { type: "setView", deadLetter: true, mode: "receive" },
      { type: "receive", max: 100 },
      { type: "settle", action: "deadLetter", seq: ["1", "9223372036854775807"] },
      { type: "resubmit", seq: ["5"], regenerateMessageId: false },
    ];
    for (const message of valid) expect(parseEntityIn(message)).toEqual(message);
  });

  /** Extra fields from the webview. Expected: dropped, so nothing unvalidated reaches the controller. */
  it("strips unknown fields", () => {
    expect(parseEntityIn({ type: "receive", max: 5, evil: "x" })).toEqual({ type: "receive", max: 5 });
  });

  /** Malformed input of every kind. Expected: InputValidationError, never a crash or partial object. */
  it("rejects malformed messages", () => {
    const invalid: unknown[] = [
      null,
      "ready",
      [],
      {},
      { type: "nope" },
      { type: "__proto__" },
      { type: "setView", deadLetter: "true", mode: "peek" },
      { type: "setView", deadLetter: false, mode: "browse" },
      { type: "receive", max: 0 },
      { type: "receive", max: 101 },
      { type: "receive", max: 2.5 },
      { type: "receive", max: "5" },
      { type: "settle", action: "delete", seq: ["1"] },
      { type: "settle", action: "complete", seq: [] },
      { type: "settle", action: "complete", seq: [1] },
      { type: "settle", action: "complete", seq: ["-1"] },
      { type: "settle", action: "complete", seq: ["1e3"] },
      { type: "settle", action: "complete", seq: ["123456789012345678901"] },
      { type: "settle", action: "complete", seq: "1" },
      { type: "settle", action: "complete", seq: Array.from({ length: MAX_SELECTION + 1 }, (_, i) => String(i)) },
      { type: "resubmit", seq: ["1"] },
    ];
    for (const message of invalid) {
      expect(() => parseEntityIn(message), JSON.stringify(message)?.slice(0, 80)).toThrow(InputValidationError);
    }
  });
});

describe("renderBody", () => {
  /** JSON text. Expected: pretty-printed, format json, size = UTF-8 bytes of the original. */
  it("pretty-prints JSON strings", () => {
    expect(renderBody('{"a":1}', "application/json")).toEqual({ text: '{\n  "a": 1\n}', format: "json", size: 7, truncated: false });
  });

  /** JSON-looking text without a JSON content type. Expected: still pretty-printed. */
  it("detects JSON by shape", () => {
    expect(renderBody("[1,2]", undefined).format).toBe("json");
  });

  /** Text that merely starts with "{". Expected: shown verbatim as text. */
  it("leaves invalid JSON as text", () => {
    expect(renderBody("{not json", "application/json")).toMatchObject({ text: "{not json", format: "text" });
  });

  /** Multi-byte characters. Expected: size counts UTF-8 bytes, not characters. */
  it("counts UTF-8 bytes", () => {
    expect(renderBody("é€", "text/plain").size).toBe(5);
  });

  /** Object body (SDK-decoded JSON). Expected: pretty JSON. */
  it("serialises object bodies", () => {
    expect(renderBody({ id: 1 }, undefined)).toMatchObject({ text: '{\n  "id": 1\n}', format: "json" });
  });

  /** UTF-8 bytes. Expected: decoded to text; JSON bytes pretty-printed. */
  it("decodes UTF-8 binary", () => {
    expect(renderBody(Buffer.from("hello"), "application/octet-stream")).toMatchObject({ text: "hello", format: "text", size: 5 });
    expect(renderBody(new Uint8Array(Buffer.from('{"x":true}')), undefined).format).toBe("json");
  });

  /** Non-text bytes (invalid UTF-8 or control characters). Expected: hex dump, size in bytes. */
  it("falls back to hex for binary", () => {
    expect(renderBody(Buffer.from([0xff, 0x00, 0x10]), undefined)).toEqual({ text: "ff 00 10", format: "hex", size: 3, truncated: false });
    expect(renderBody(Buffer.from([0x01, 0x41]), undefined).format).toBe("hex");
  });

  /** Missing body. Expected: empty text, size 0. */
  it("handles empty bodies", () => {
    expect(renderBody(undefined, undefined)).toEqual({ text: "", format: "text", size: 0, truncated: false });
  });

  /** A body above the display cap. Expected: text truncated and flagged; size still the full size. */
  it("truncates very large bodies", () => {
    const big = "x".repeat(300 * 1024);
    const result = renderBody(big, "text/plain");
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBe(256 * 1024);
    expect(result.size).toBe(300 * 1024);
  });
});

describe("toMessageDto", () => {
  /** A fully populated message. Expected: strings/numbers/ISO dates only; no bigint, no raw handle. */
  it("maps to a JSON-safe DTO", () => {
    const message = received(9007199254740993, {
      messageId: "m-1",
      correlationId: 42,
      subject: "<b>hi</b>",
      contentType: "application/json",
      body: '{"a":1}',
      deliveryCount: 3,
      enqueuedTimeUtc: new Date("2026-01-02T03:04:05.000Z"),
      lockedUntilUtc: new Date("2026-01-02T03:05:05.000Z"),
      timeToLive: 60_000,
      applicationProperties: { s: "x", n: 1, b: false, d: new Date("2026-01-01T00:00:00.000Z"), z: null },
      deadLetterReason: "MaxDeliveryCountExceeded",
      raw: { secret: "sdk object" },
    });
    message.sequenceNumber = 9007199254740993n;
    const dto = toMessageDto(message);

    expect(dto.seq).toBe("9007199254740993");
    expect(dto.correlationId).toBe("42");
    expect(dto.subject).toBe("<b>hi</b>"); // escaping happens at render time (textContent), not in data
    expect(dto.enqueuedTime).toBe("2026-01-02T03:04:05.000Z");
    expect(dto.lockedUntil).toBe("2026-01-02T03:05:05.000Z");
    expect(dto.properties).toEqual([
      { key: "s", value: "x", type: "string" },
      { key: "n", value: "1", type: "number" },
      { key: "b", value: "false", type: "boolean" },
      { key: "d", value: "2026-01-01T00:00:00.000Z", type: "date" },
      { key: "z", value: "null", type: "null" },
    ]);
    expect(dto.deadLetterReason).toBe("MaxDeliveryCountExceeded");
    expect(dto.bodyFormat).toBe("json");
    // Round-trips through JSON (postMessage) unchanged: proves no bigint, Date or raw object leaked.
    expect(JSON.parse(JSON.stringify(dto))).toEqual(dto);
    expect(JSON.stringify(dto)).not.toContain("sdk object");
  });

  /** A message without a sequence number. Expected: empty seq rather than "undefined". */
  it("handles a missing sequence number", () => {
    const message = received(1);
    delete message.sequenceNumber;
    expect(toMessageDto(message).seq).toBe("");
  });
});
