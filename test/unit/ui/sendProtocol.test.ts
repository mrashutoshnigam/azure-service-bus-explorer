import { describe, expect, it } from "vitest";
import { InputValidationError } from "../../../src/services/errors";
import {
  MAX_PROPERTIES,
  buildMessages,
  defaultSendForm,
  formToTemplate,
  parseSendIn,
  previewForm,
  type SendForm,
} from "../../../src/ui/sendProtocol";

const form = (extra: Partial<SendForm> = {}): SendForm => ({ ...defaultSendForm(), ...extra });

describe("parseSendIn", () => {
  /** ready / preview / send with a well-formed form. Expected: returned with only known fields. */
  it("accepts well-formed messages and drops unknown fields", () => {
    expect(parseSendIn({ type: "ready", extra: 1 })).toEqual({ type: "ready" });
    const parsed = parseSendIn({ type: "send", form: { ...form(), injected: "x" } });
    expect(parsed).toEqual({ type: "send", form: form() });
  });

  /** Non-objects, unknown types and missing forms. Expected: InputValidationError each. */
  it("rejects malformed envelopes", () => {
    for (const bad of [null, "send", [], { type: "nope" }, { type: "preview" }, { type: "send", form: [] }]) {
      expect(() => parseSendIn(bad), JSON.stringify(bad)).toThrow(InputValidationError);
    }
  });

  /** Wrong-typed form fields (mode, body, count, ttlUnit, properties). Expected: InputValidationError naming the field. */
  it("rejects wrong-typed form fields", () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ mode: "loop" }, /mode/],
      [{ body: 5 }, /body/],
      [{ subject: null }, /subject/],
      [{ count: "10" }, /count/],
      [{ startId: 1.5 }, /startId/],
      [{ ttlUnit: "h" }, /ttlUnit/],
      [{ properties: {} }, /properties/],
      [{ properties: [{ key: "k", value: "v", type: "date" }] }, /properties/],
      [{ properties: [{ key: 1, value: "v", type: "string" }] }, /properties/],
    ];
    for (const [patch, pattern] of cases) {
      expect(() => parseSendIn({ type: "preview", form: { ...form(), ...patch } }), JSON.stringify(patch)).toThrow(pattern);
    }
  });

  /** More properties than the limit. Expected: InputValidationError. */
  it("caps the number of properties", () => {
    const properties = Array.from({ length: MAX_PROPERTIES + 1 }, (_, i) => ({ key: `k${i}`, value: "v", type: "string" }));
    expect(() => parseSendIn({ type: "preview", form: { ...form(), properties } })).toThrow(/properties/);
  });
});

describe("formToTemplate", () => {
  /** Empty-string fields and blank TTL. Expected: those fields are absent from the template (unset). */
  it("treats empty fields as unset", () => {
    const template = formToTemplate(form({ body: "b", contentType: "", messageId: "", ttlValue: "" }));
    expect(template).toEqual({ body: "b" });
  });

  /** TTL in ms, seconds and minutes. Expected: converted to whole milliseconds. */
  it("converts TTL units to milliseconds", () => {
    expect(formToTemplate(form({ ttlValue: "250", ttlUnit: "ms" })).timeToLiveMs).toBe(250);
    expect(formToTemplate(form({ ttlValue: "1.5", ttlUnit: "s" })).timeToLiveMs).toBe(1500);
    expect(formToTemplate(form({ ttlValue: "2", ttlUnit: "min" })).timeToLiveMs).toBe(120_000);
  });

  /** Zero, negative, non-numeric and sub-millisecond TTLs. Expected: InputValidationError mentioning TTL. */
  it("rejects invalid TTLs", () => {
    for (const ttlValue of ["0", "-5", "abc", "0.0001"]) {
      expect(() => formToTemplate(form({ ttlValue, ttlUnit: "s" })), ttlValue).toThrow(/TTL/);
    }
  });

  /** String, number and boolean properties. Expected: typed values; strings keep placeholders for later resolution. */
  it("parses typed application properties", () => {
    const template = formToTemplate(
      form({
        properties: [
          { key: "tenant", value: "{{guid}}", type: "string" },
          { key: "attempt", value: "3", type: "number" },
          { key: "urgent", value: "true", type: "boolean" },
          { key: "dry", value: "false", type: "boolean" },
        ],
      }),
    );
    expect(template.applicationProperties).toEqual({ tenant: "{{guid}}", attempt: 3, urgent: true, dry: false });
  });

  /** Bad property rows: empty key, duplicate key, non-numeric number, non-boolean boolean. Expected: InputValidationError. */
  it("rejects invalid properties", () => {
    const bad = [
      [{ key: " ", value: "v", type: "string" }],
      [
        { key: "a", value: "1", type: "string" },
        { key: "a", value: "2", type: "string" },
      ],
      [{ key: "n", value: "1x", type: "number" }],
      [{ key: "n", value: "", type: "number" }],
      [{ key: "b", value: "yes", type: "boolean" }],
    ] as SendForm["properties"][];
    for (const properties of bad) {
      expect(() => formToTemplate(form({ properties })), JSON.stringify(properties)).toThrow(InputValidationError);
    }
  });
});

describe("buildMessages", () => {
  /** Single mode with {{id}}. Expected: one message, random id strategy (not 1). */
  it("builds one message in single mode with random ids", () => {
    const messages = buildMessages(form({ mode: "single", body: "{{id}}" }), { random: () => 0.5 });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).not.toBe("1");
  });

  /** Repeat mode, count 3, startId 10. Expected: 3 messages with ids 10, 11, 12. */
  it("repeats the template with sequential ids", () => {
    const messages = buildMessages(form({ mode: "repeat", body: "{{id}}", count: 3, startId: 10 }));
    expect(messages.map((m) => m.body)).toEqual(["10", "11", "12"]);
  });

  /** JSON array mode. Expected: items override form defaults; {{index}} is the array position. */
  it("builds from a JSON array using the form as defaults", () => {
    const messages = buildMessages(
      form({ mode: "jsonArray", body: "default", subject: "s", jsonArray: '[{"body":"{{index}}"},{}]' }),
    );
    expect(messages.map((m) => [m.body, m.subject])).toEqual([
      ["0", "s"],
      ["default", "s"],
    ]);
  });
});

describe("previewForm", () => {
  /** Repeat mode, count 5. Expected: total 5, two previews showing id/index progression. */
  it("previews the first two messages of a batch", () => {
    const preview = previewForm(form({ mode: "repeat", body: '{"id":{{id}},"i":{{index}}}', count: 5, startId: 7 }));
    expect(preview.total).toBe(5);
    expect(preview.items.map((i) => i.body)).toEqual(['{"id":7,"i":0}', '{"id":8,"i":1}']);
    expect(preview.error).toBeUndefined();
  });

  /** Single mode. Expected: total 1 and exactly one preview. */
  it("previews one message in single mode", () => {
    const preview = previewForm(form({ mode: "single", body: "x" }));
    expect(preview).toMatchObject({ total: 1 });
    expect(preview.items).toHaveLength(1);
  });

  /** System properties and typed application properties. Expected: shown as label/value pairs, dates as ISO strings. */
  it("lists resolved fields and properties", () => {
    const preview = previewForm(
      form({
        mode: "single",
        body: "b",
        subject: "sub-{{index}}",
        ttlValue: "1",
        ttlUnit: "min",
        scheduledEnqueueTimeUtc: "2030-01-02T03:04:05Z",
        properties: [{ key: "n", value: "2", type: "number" }],
      }),
    );
    const item = preview.items[0];
    expect(item?.fields).toEqual(
      expect.arrayContaining([
        ["Subject", "sub-0"],
        ["Time to live", "60000 ms"],
        ["Scheduled enqueue (UTC)", "2030-01-02T03:04:05.000Z"],
      ]),
    );
    expect(item?.properties).toEqual([{ key: "n", value: "2", type: "number" }]);
  });

  /** Invalid random(), bad JSON array, bad date, count 0. Expected: an inline error and no items (Send disabled). */
  it("reports errors inline instead of throwing", () => {
    const bad: Partial<SendForm>[] = [
      { mode: "single", body: "{{random(5,1)}}" },
      { mode: "jsonArray", jsonArray: "[{" },
      { mode: "single", scheduledEnqueueTimeUtc: "not a date" },
      { mode: "repeat", count: 0 },
    ];
    for (const patch of bad) {
      const preview = previewForm(form(patch));
      expect(preview.error, JSON.stringify(patch)).toBeTruthy();
      expect(preview.items).toEqual([]);
    }
  });

  /** A repeat count of 100000. Expected: only two messages are built for the preview (fast), total still 100000. */
  it("does not build the whole batch for a repeat preview", () => {
    const started = Date.now();
    const preview = previewForm(form({ mode: "repeat", body: "{{guid}}", count: 100_000 }));
    expect(preview.total).toBe(100_000);
    expect(preview.items).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
