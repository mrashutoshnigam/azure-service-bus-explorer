import { describe, expect, it } from "vitest";
import { ServiceBusService } from "../../../src/services/service";
import { SendController, sendTargetFor, type SendHost } from "../../../src/ui/sendController";
import { defaultSendForm, type SendForm, type SendOut } from "../../../src/ui/sendProtocol";
import { FakeGateway, FakeSender } from "../fakes";

/** Records posts and progress titles; runs tasks immediately. */
class FakeHost implements SendHost {
  readonly posts: SendOut[] = [];
  readonly runs: string[] = [];
  post(message: SendOut): void {
    this.posts.push(message);
  }
  run<T>(title: string, task: () => Promise<T>): Promise<T> {
    this.runs.push(title);
    return task();
  }
  last<K extends SendOut["type"]>(type: K): Extract<SendOut, { type: K }> | undefined {
    return this.posts.filter((p): p is Extract<SendOut, { type: K }> => p.type === type).at(-1);
  }
}

function setup(remembered?: SendForm, recent: SendForm[] = []) {
  const gateway = new FakeGateway();
  const host = new FakeHost();
  const saved: SendForm[] = [];
  const controller = new SendController({
    service: new ServiceBusService(gateway),
    target: { entityPath: "q1", kind: "queue" },
    host,
    form: remembered,
    onFormChange: (form) => saved.push(form),
    recent,
  });
  return { gateway, host, controller, saved, recent };
}

const repeat = (count: number): SendForm => ({ ...defaultSendForm(), mode: "repeat", body: "{{id}}", count });

describe("SendController", () => {
  /** First ready with nothing remembered. Expected: init with the target and the default form, plus a preview. */
  it("initialises with the default form and a preview", async () => {
    const { host, controller } = setup();
    await controller.handle({ type: "ready" });
    expect(host.last("init")).toEqual({ type: "init", target: { entityPath: "q1", kind: "queue" }, form: defaultSendForm(), recent: [] });
    expect(host.last("preview")?.items).toHaveLength(1);
  });

  /** Recent templates already in the shared list. Expected: init carries them, newest first. */
  it("initialises with the shared recent templates", async () => {
    const { host, controller } = setup(undefined, [repeat(2), repeat(1)]);
    await controller.handle({ type: "ready" });
    expect(host.last("init")?.recent).toEqual([repeat(2), repeat(1)]);
  });

  /** Successful sends. Expected: each form moves to the front of the shared list, duplicates collapse, max 5 kept, and `recent` is posted. */
  it("records successful sends as recent templates (deduped, newest first, max 5)", async () => {
    const { host, controller, recent } = setup();
    for (const n of [1, 2, 3, 4, 5, 6, 2]) await controller.handle({ type: "send", form: repeat(n) });
    expect(recent.map((f) => f.count)).toEqual([2, 6, 5, 4, 3]);
    expect(host.last("recent")?.forms.map((f) => f.count)).toEqual([2, 6, 5, 4, 3]);
  });

  /** A send that fails. Expected: nothing added to the recent list. */
  it("does not record failed sends", async () => {
    const { gateway, controller, recent } = setup();
    gateway.senderFactory = () => {
      throw new Error("boom");
    };
    await controller.handle({ type: "send", form: repeat(1) });
    expect(recent).toEqual([]);
  });

  /** A remembered form. Expected: init carries it, so values survive closing and reopening the panel. */
  it("restores the remembered form", async () => {
    const { host, controller } = setup(repeat(4));
    await controller.handle({ type: "ready" });
    expect(host.last("init")?.form).toEqual(repeat(4));
  });

  /** A preview request. Expected: preview posted and the form passed to onFormChange (remembered). */
  it("previews and remembers the form", async () => {
    const { host, controller, saved } = setup();
    await controller.handle({ type: "preview", form: repeat(3) });
    expect(host.last("preview")).toMatchObject({ total: 3 });
    expect(saved.at(-1)).toEqual(repeat(3));
  });

  /** Send 250 messages with batch capacity 100. Expected: result 250 sent in 3 batches, progress shown. */
  it("sends and reports messages and batches", async () => {
    const { gateway, host, controller } = setup();
    gateway.senderFactory = (path) => new FakeSender(path, 100);
    await controller.handle({ type: "send", form: repeat(250) });
    expect(host.last("result")).toEqual({ type: "result", sent: 250, batches: 3 });
    expect(host.runs).toEqual(["Sending 250 messages to q1…"]);
  });

  /** Second batch fails. Expected: sendError with sent 100 of 250 and the cause kept in the message. */
  it("reports a partial send with its cause", async () => {
    const { gateway, host, controller } = setup();
    gateway.senderFactory = (path) => new FakeSender(path, 100, () => false, (attempt) => attempt === 2);
    await controller.handle({ type: "send", form: repeat(250) });
    const error = host.last("sendError");
    expect(error).toMatchObject({ sent: 100, total: 250 });
    expect(error?.message).toMatch(/broker unavailable/);
  });

  /** Message at index 2 never fits a batch. Expected: sendError naming index 2, nothing sent. */
  it("names the oversized message", async () => {
    const { gateway, host, controller } = setup();
    const sender = new FakeSender("q1", 100, (m) => m.body === "3");
    gateway.senderFactory = () => sender;
    await controller.handle({ type: "send", form: repeat(5) });
    expect(host.last("sendError")).toMatchObject({ index: 2 });
    expect(sender.sentBatches).toHaveLength(0);
  });

  /** Send with an invalid form (bad random()). Expected: sendError, no sender created. */
  it("does not send an invalid form", async () => {
    const { gateway, host, controller } = setup();
    let created = 0;
    gateway.senderFactory = (path) => (created++, new FakeSender(path));
    await controller.handle({ type: "send", form: { ...defaultSendForm(), body: "{{random(9,1)}}" } });
    expect(host.last("sendError")?.message).toMatch(/random/);
    expect(created).toBe(0);
  });

  /** Malformed webview message. Expected: sendError posted, nothing thrown. */
  it("rejects malformed messages", async () => {
    const { host, controller } = setup();
    await controller.handle({ type: "send", form: "x" });
    expect(host.last("sendError")).toBeTruthy();
  });

  /** Preview of a form with a blank count (NaN arrives as null over postMessage). Expected: a preview error, so Send is disabled. */
  it("reports malformed forms as preview errors", async () => {
    const { host, controller } = setup();
    await controller.handle({ type: "preview", form: { ...defaultSendForm(), mode: "repeat", count: null } });
    expect(host.last("preview")?.error).toMatch(/count/);
  });

  /** A second send while the first is running. Expected: rejected with an "in progress" error; only one send happens. */
  it("runs one send at a time", async () => {
    const { gateway, host, controller } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sender = new FakeSender("q1");
    const original = sender.sendBatch.bind(sender);
    sender.sendBatch = async (batch) => (await gate, original(batch));
    gateway.senderFactory = () => sender;
    const first = controller.handle({ type: "send", form: repeat(1) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await controller.handle({ type: "send", form: repeat(1) });
    expect(host.last("sendError")?.message).toMatch(/in progress/);
    release();
    await first;
    expect(sender.sentBatches).toHaveLength(1);
  });
});

describe("sendTargetFor", () => {
  /** Queue, topic and subscription entities. Expected: queue→queue, topic→topic, subscription→its topic. */
  it("maps entities to the entity that receives sends", () => {
    expect(sendTargetFor({ kind: "queue", queue: "q" })).toEqual({ entityPath: "q", kind: "queue" });
    expect(sendTargetFor({ kind: "topic", topic: "t" })).toEqual({ entityPath: "t", kind: "topic" });
    expect(sendTargetFor({ kind: "subscription", topic: "t", subscription: "s" })).toEqual({ entityPath: "t", kind: "topic" });
  });
});
