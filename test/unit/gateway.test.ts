import { describe, expect, it } from "vitest";
import { toSdkMessage } from "../../src/services/gateway";

describe("toSdkMessage", () => {
  /** Text body from the send panel. Expected: UTF-8 bytes (AMQP data section), so non-JS consumers get raw JSON, not a quoted string. */
  it("encodes string bodies as UTF-8 bytes", () => {
    const json = '{\n  "name": "Café ✓"\n}';
    const out = toSdkMessage({ body: json, contentType: "application/json", messageId: "m1" });
    expect(Buffer.isBuffer(out.body)).toBe(true);
    expect((out.body as Buffer).toString("utf8")).toBe(json);
    expect(out).toMatchObject({ contentType: "application/json", messageId: "m1" });
  });

  /** Empty text body. Expected: zero-length bytes, not undefined. */
  it("encodes an empty string as empty bytes", () => {
    const out = toSdkMessage({ body: "" });
    expect(Buffer.isBuffer(out.body)).toBe(true);
    expect((out.body as Buffer).length).toBe(0);
  });

  /** Resubmitted raw bytes. Expected: passed through as the same instance, unchanged. */
  it("passes byte bodies through unchanged", () => {
    const bytes = Buffer.from([1, 2, 3]);
    expect(toSdkMessage({ body: bytes }).body).toBe(bytes);
  });

  /** Non-string bodies (e.g. a resubmitted AMQP value). Expected: left to the SDK as-is. */
  it("leaves non-string bodies untouched", () => {
    const body = { a: 1 };
    expect(toSdkMessage({ body }).body).toBe(body);
  });
});
