import { describe, expect, it } from "vitest";
import { ServiceBusService } from "../../../src/services/service";
import {
  EntityController,
  panelTargetFor,
  queueHeader,
  subscriptionHeader,
  type EntityHost,
  type PanelEntity,
} from "../../../src/ui/entityController";
import { PEEK_PAGE_SIZE, type EntityHeaderDto, type EntityOut } from "../../../src/ui/protocol";
import { FakeGateway, FakeSender, received } from "../fakes";

/** Scriptable stand-in for the VS Code side: records posts, answers prompts from queues. */
class FakeHost implements EntityHost {
  readonly posts: EntityOut[] = [];
  readonly confirms: string[] = [];
  confirmAnswers: boolean[] = [];
  deadLetterAnswer: { reason?: string; description?: string } | undefined = { reason: "bad", description: "why" };
  readonly runs: { title: string; cancellable: boolean }[] = [];
  sendOpened = 0;

  openSend(): void {
    this.sendOpened++;
  }

  post(message: EntityOut): void {
    this.posts.push(message);
  }
  async confirm(message: string): Promise<boolean> {
    this.confirms.push(message);
    return this.confirmAnswers.shift() ?? false;
  }
  async promptDeadLetter() {
    return this.deadLetterAnswer;
  }
  run<T>(title: string, task: (signal: AbortSignal) => Promise<T>, cancellable = false): Promise<T> {
    this.runs.push({ title, cancellable });
    return task(new AbortController().signal);
  }
  of<K extends EntityOut["type"]>(type: K): Extract<EntityOut, { type: K }>[] {
    return this.posts.filter((p): p is Extract<EntityOut, { type: K }> => p.type === type);
  }
  last<K extends EntityOut["type"]>(type: K): Extract<EntityOut, { type: K }> | undefined {
    return this.of(type).at(-1);
  }
}

const queue: PanelEntity = { kind: "queue", queue: "q1" };
const sub: PanelEntity = { kind: "subscription", topic: "t1", subscription: "s1" };
const header = (extra: Partial<EntityHeaderDto> = {}): EntityHeaderDto => ({
  kind: "queue",
  title: "q1",
  status: "Active",
  requiresSession: false,
  counts: { active: 3, deadLetter: 0 },
  ...extra,
});

function setup(entity: PanelEntity = queue, options: { deadLetter?: boolean; header?: EntityHeaderDto } = {}) {
  const gateway = new FakeGateway();
  const host = new FakeHost();
  const controller = new EntityController({
    service: new ServiceBusService(gateway),
    entity,
    deadLetter: options.deadLetter ?? false,
    header: "header" in options ? options.header : header(),
    host,
  });
  return { gateway, host, controller };
}

/** Puts the controller in receive mode and locks messages with the given sequence numbers. */
async function lock(controller: EntityController, gateway: FakeGateway, seqs: number[], deadLetter = false) {
  await controller.handle({ type: "setView", deadLetter, mode: "receive" });
  gateway.receiver.receiveScript = [seqs.map((n) => received(n))];
  await controller.handle({ type: "receive", max: seqs.length });
}

describe("EntityController: peek", () => {
  /** First ready on a queue. Expected: state posted, then the first page peeked and posted as DTOs. */
  it("posts state and the first page on ready", async () => {
    const { gateway, host, controller } = setup();
    gateway.receiver.peekResult = [received(1), received(2)];
    await controller.handle({ type: "ready" });

    expect(host.last("state")).toMatchObject({ type: "state", mode: "peek", deadLetter: false, canPeek: true });
    expect(gateway.receiver.peekCalls).toEqual([{ max: PEEK_PAGE_SIZE, from: undefined, signal: expect.any(AbortSignal) }]);
    expect(host.last("messages")).toMatchObject({ replace: true, hasMore: false });
    expect(host.last("messages")?.items.map((m) => m.seq)).toEqual(["1", "2"]);
    expect(gateway.receiver.closed).toBe(true); // peek receivers are short-lived
  });

  /** A second ready (webview recreated after being hidden). Expected: cached messages replayed, no new peek. */
  it("replays state without re-peeking", async () => {
    const { gateway, host, controller } = setup();
    gateway.receiver.peekResult = [received(1)];
    await controller.handle({ type: "ready" });
    await controller.handle({ type: "ready" });
    expect(gateway.receiver.peekCalls).toHaveLength(1);
    expect(host.of("messages")).toHaveLength(2);
    expect(host.last("messages")?.items.map((m) => m.seq)).toEqual(["1"]);
  });

  /** A full page then Load more. Expected: hasMore true, second peek starts after the last sequence. */
  it("pages with load more", async () => {
    const { gateway, host, controller } = setup();
    gateway.receiver.peekResult = Array.from({ length: PEEK_PAGE_SIZE }, (_, i) => received(i + 1));
    await controller.handle({ type: "ready" });
    expect(host.last("messages")?.hasMore).toBe(true);

    gateway.receiver.peekResult = [received(PEEK_PAGE_SIZE + 1)];
    await controller.handle({ type: "loadMore" });
    expect(gateway.receiver.peekCalls[1]?.from).toBe(BigInt(PEEK_PAGE_SIZE + 1));
    expect(host.last("messages")).toMatchObject({ replace: false, hasMore: false });
  });

  /** Switching to the DLQ in peek mode. Expected: list replaced from a dead-letter receiver. */
  it("peeks the dead-letter queue", async () => {
    const { gateway, host, controller } = setup();
    await controller.handle({ type: "ready" });
    await controller.handle({ type: "setView", deadLetter: true, mode: "peek" });
    expect(gateway.receiverTargets.at(-1)).toEqual({ entity: { kind: "queue", queue: "q1" }, deadLetter: true });
    expect(host.last("state")).toMatchObject({ deadLetter: true, mode: "peek" });
  });

  /** A topic panel. Expected: header only, canPeek false with an explanation, no receiver opened. */
  it("does not read messages for topics", async () => {
    const { gateway, host, controller } = setup({ kind: "topic", topic: "t1" }, { header: header({ kind: "topic", title: "t1" }) });
    await controller.handle({ type: "ready" });
    await controller.handle({ type: "setView", deadLetter: false, mode: "receive" });
    expect(host.last("state")).toMatchObject({ canPeek: false, mode: "peek" });
    expect(host.last("state")?.notice).toMatch(/subscription/);
    expect(gateway.receiverTargets).toHaveLength(0);
  });

  /** A session-enabled queue (non-goal). Expected: explained, nothing read. */
  it("does not read session-enabled entities", async () => {
    const { gateway, host, controller } = setup(queue, { header: header({ requiresSession: true }) });
    await controller.handle({ type: "ready" });
    expect(host.last("state")).toMatchObject({ canPeek: false });
    expect(host.last("state")?.notice).toMatch(/[Ss]ession/);
    expect(gateway.receiverTargets).toHaveLength(0);
  });

  /** Opened from a DLQ tree node with no header. Expected: header loaded through discovery. */
  it("loads a missing header via discovery", async () => {
    const { gateway, host, controller } = setup(sub, { header: undefined });
    gateway.topics = [
      { name: "t1", status: "Active", subscriptions: [{ topic: "t1", name: "s1", requiresSession: false, counts: { active: 4, deadLetter: 2 } }] },
    ];
    await controller.handle({ type: "ready" });
    expect(host.last("state")?.header).toMatchObject({ kind: "subscription", title: "t1/s1", counts: { active: 4, deadLetter: 2 } });
  });

  /** The entity was deleted. Expected: an error, and no peek against a missing entity. */
  it("reports a missing entity on refresh", async () => {
    const { gateway, host, controller } = setup();
    await controller.handle({ type: "refresh" });
    expect(host.last("error")?.message).toMatch(/not found/i);
    expect(gateway.receiver.peekCalls).toHaveLength(0);
  });

  /** Refresh in peek mode. Expected: header re-read and list replaced from the start. */
  it("refreshes header and first page", async () => {
    const { gateway, host, controller } = setup();
    gateway.queues = [{ name: "q1", status: "Disabled", requiresSession: false, counts: { active: 9, deadLetter: 1, scheduled: 2 } }];
    await controller.handle({ type: "ready" });
    await controller.handle({ type: "refresh" });
    expect(host.last("state")?.header).toMatchObject({ status: "Disabled", counts: { active: 9, deadLetter: 1, scheduled: 2 } });
    expect(gateway.receiver.peekCalls.map((c) => c.from)).toEqual([undefined, undefined]);
  });
});

describe("EntityController: validation and errors", () => {
  /** Garbage from the webview. Expected: error posted, gateway untouched. */
  it("rejects invalid webview messages", async () => {
    const { gateway, host, controller } = setup();
    await controller.handle({ type: "receive", max: 1000 });
    await controller.handle("not an object");
    expect(host.of("error")).toHaveLength(2);
    expect(gateway.receiverTargets).toHaveLength(0);
  });

  /** Receive while in peek mode (stale webview). Expected: error, nothing locked. */
  it("refuses to receive in peek mode", async () => {
    const { gateway, host, controller } = setup();
    await controller.handle({ type: "receive", max: 5 });
    expect(host.last("error")?.message).toMatch(/Receive mode/);
    expect(gateway.receiver.receiveCalls).toHaveLength(0);
  });

  /** A second operation while one is running. Expected: rejected with a busy error; busy flags bracket the first. */
  it("serialises operations", async () => {
    const { gateway, host, controller } = setup();
    let release!: () => void;
    const original = gateway.receiver.peek.bind(gateway.receiver);
    gateway.receiver.peek = async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return original(...args);
    };
    const first = controller.handle({ type: "ready" });
    await new Promise((resolve) => setTimeout(resolve, 0)); // let `ready` reach the blocked peek
    await controller.handle({ type: "loadMore" });
    expect(host.last("error")?.message).toMatch(/in progress/);
    release();
    await first;
    expect(gateway.receiver.peekCalls).toHaveLength(1);
    expect(host.of("busy").map((b) => b.on)).toEqual([true, false]);
  });
});

describe("EntityController: receive and settle", () => {
  /** Receive mode then Receive 2. Expected: peek-lock receiver on the entity; DTOs carry lock expiry. */
  it("receives locked messages", async () => {
    const { gateway, host, controller } = setup();
    gateway.receiver.receiveScript = [[received(7, { lockedUntilUtc: new Date("2026-01-01T00:01:00Z") })]];
    await controller.handle({ type: "setView", deadLetter: false, mode: "receive" });
    expect(host.last("messages")).toMatchObject({ replace: true, items: [] });
    await controller.handle({ type: "receive", max: 2 });

    expect(gateway.receiverTargets).toEqual([{ entity: { kind: "queue", queue: "q1" }, deadLetter: false }]);
    expect(host.last("messages")?.items[0]).toMatchObject({ seq: "7", lockedUntil: "2026-01-01T00:01:00.000Z" });
    expect(host.runs.at(-1)).toMatchObject({ cancellable: true });
  });

  /** Nothing available. Expected: a report saying so, not an error. */
  it("reports an empty receive", async () => {
    const { host, controller } = setup();
    await controller.handle({ type: "setView", deadLetter: false, mode: "receive" });
    await controller.handle({ type: "receive", max: 5 });
    expect(host.last("report")?.text).toMatch(/No messages/);
  });

  /** Complete, user declines the confirmation. Expected: nothing settled. */
  it("asks before completing", async () => {
    const { gateway, host, controller } = setup();
    await lock(controller, gateway, [1]);
    host.confirmAnswers = [false];
    await controller.handle({ type: "settle", action: "complete", seq: ["1"] });
    expect(host.confirms[0]).toMatch(/Complete 1 message/);
    expect(gateway.receiver.settled).toHaveLength(0);
  });

  /** Complete two, confirmed. Expected: both completed and removed from the list. */
  it("completes the selection", async () => {
    const { gateway, host, controller } = setup();
    await lock(controller, gateway, [1, 2]);
    host.confirmAnswers = [true];
    await controller.handle({ type: "settle", action: "complete", seq: ["1", "2"] });
    expect(gateway.receiver.settled.map((s) => s.action)).toEqual(["complete", "complete"]);
    expect(host.last("removed")?.seq).toEqual(["1", "2"]);
  });

  /** Abandon. Expected: no confirmation needed; message released and removed from the list. */
  it("abandons without confirmation", async () => {
    const { gateway, host, controller } = setup();
    await lock(controller, gateway, [3]);
    await controller.handle({ type: "settle", action: "abandon", seq: ["3"] });
    expect(host.confirms).toHaveLength(0);
    expect(gateway.receiver.settled).toMatchObject([{ action: "abandon" }]);
    expect(host.last("removed")?.seq).toEqual(["3"]);
  });

  /** Dead-letter: reason prompt then confirm. Expected: reason passed through to the broker. */
  it("dead-letters with a reason", async () => {
    const { gateway, host, controller } = setup();
    await lock(controller, gateway, [4]);
    host.confirmAnswers = [true];
    await controller.handle({ type: "settle", action: "deadLetter", seq: ["4"] });
    expect(gateway.receiver.settled).toMatchObject([{ action: "deadLetter", reason: "bad" }]);
  });

  /** Dead-letter prompt dismissed. Expected: nothing settled, no confirmation shown. */
  it("cancels dead-letter when the prompt is dismissed", async () => {
    const { gateway, host, controller } = setup();
    await lock(controller, gateway, [4]);
    host.deadLetterAnswer = undefined;
    await controller.handle({ type: "settle", action: "deadLetter", seq: ["4"] });
    expect(host.confirms).toHaveLength(0);
    expect(gateway.receiver.settled).toHaveLength(0);
  });

  /** One completion fails (lock lost) and one sequence is unknown. Expected: the rest settle; failures reported per message. */
  it("reports per-message failures and continues", async () => {
    const { gateway, host, controller } = setup();
    await lock(controller, gateway, [1, 2]);
    gateway.receiver.failComplete = (m) => m.sequenceNumber === 1n;
    host.confirmAnswers = [true];
    await controller.handle({ type: "settle", action: "complete", seq: ["1", "2", "99"] });

    expect(host.last("removed")?.seq).toEqual(["2"]);
    const report = host.last("report");
    expect(report?.text).toMatch(/1 of 3/);
    expect(report?.failures.map((f) => f.seq)).toEqual(["1", "99"]);
    expect(report?.failures[1]?.error).toMatch(/not locked/i);
  });

  /** Back to peek with locks held. Expected: receiver closed and the user told the locks were released. */
  it("closes the session when leaving receive mode", async () => {
    const { gateway, host, controller } = setup();
    await lock(controller, gateway, [1, 2]);
    await controller.handle({ type: "setView", deadLetter: false, mode: "peek" });
    expect(gateway.receiver.closed).toBe(true);
    expect(host.last("report")?.text).toMatch(/2 locks released/);
  });

  /** Panel closed during receive mode. Expected: session closed; count of released locks returned. */
  it("closes the session on dispose", async () => {
    const { gateway, controller } = setup();
    await lock(controller, gateway, [1, 2, 3]);
    expect(await controller.dispose()).toBe(3);
    expect(gateway.receiver.closed).toBe(true);
  });

  /** Dispose with no session. Expected: 0 and no receiver created. */
  it("disposes cleanly without a session", async () => {
    const { gateway, controller } = setup();
    expect(await controller.dispose()).toBe(0);
    expect(gateway.receiverTargets).toHaveLength(0);
  });
});

describe("EntityController: resubmit", () => {
  /** Resubmit outside the DLQ (stale webview). Expected: error, nothing sent. */
  it("rejects resubmit outside the DLQ", async () => {
    const { gateway, host, controller } = setup();
    await lock(controller, gateway, [1]);
    await controller.handle({ type: "resubmit", seq: ["1"], regenerateMessageId: false });
    expect(host.last("error")?.message).toMatch(/dead-letter/);
    expect(gateway.senders).toHaveLength(0);
  });

  /** Queue DLQ resubmit with a new id. Expected: copy sent to the queue, original completed, report and removal posted. */
  it("resubmits from a queue DLQ", async () => {
    const { gateway, host, controller } = setup();
    await lock(controller, gateway, [5], true);
    await controller.handle({ type: "resubmit", seq: ["5"], regenerateMessageId: true });
    expect(gateway.senders[0]?.path).toBe("q1");
    expect(gateway.senders[0]?.allMessages[0]?.messageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(host.last("report")?.text).toMatch(/Resubmitted 1 of 1/);
    expect(host.last("removed")?.seq).toEqual(["5"]);
  });

  /** Subscription DLQ, fan-out warning declined. Expected: nothing sent, messages stay locked. */
  it("requires fan-out acknowledgement for subscriptions", async () => {
    const { gateway, host, controller } = setup(sub, { header: header({ kind: "subscription", title: "t1/s1" }) });
    await lock(controller, gateway, [5], true);
    host.confirmAnswers = [false];
    await controller.handle({ type: "resubmit", seq: ["5"], regenerateMessageId: false });
    expect(host.confirms[0]).toMatch(/topic 't1'/);
    expect(gateway.senders).toHaveLength(0);
    expect(host.of("removed")).toHaveLength(0);
  });

  /** Subscription DLQ, fan-out acknowledged; one send fails. Expected: sent to the topic, failure reported, all selected removed (completed or abandoned). */
  it("resubmits to the topic and reports failures", async () => {
    const { gateway, host, controller } = setup(sub, { header: header({ kind: "subscription", title: "t1/s1" }) });
    gateway.senderFactory = (path) => new FakeSender(path, 100, () => false, (attempt) => attempt === 2);
    await lock(controller, gateway, [5, 6], true);
    host.confirmAnswers = [true];
    await controller.handle({ type: "resubmit", seq: ["5", "6"], regenerateMessageId: false });
    expect(gateway.senders[0]?.path).toBe("t1");
    const report = host.last("report");
    expect(report?.text).toMatch(/Resubmitted 1 of 2/);
    expect(report?.failures).toMatchObject([{ seq: "6" }]);
    expect(host.last("removed")?.seq).toEqual(["5", "6"]);
  });
});

describe("EntityController: send", () => {
  /** Send clicked while a receive is running. Expected: the send panel opens anyway (it does not touch this panel's state). */
  it("opens the send panel even while busy", async () => {
    const { gateway, host, controller } = setup();
    let release!: () => void;
    gateway.receiver.peek = () => new Promise((resolve) => (release = () => resolve([])));
    const ready = controller.handle({ type: "ready" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await controller.handle({ type: "openSend" });
    expect(host.sendOpened).toBe(1);
    expect(host.last("error")).toBeUndefined();
    release();
    await ready;
  });
});

describe("panelTargetFor", () => {
  const counts = { active: 1, deadLetter: 2 };
  const q = { name: "q1", status: "Active", requiresSession: false, counts };
  const s = { topic: "t1", name: "s1", requiresSession: false, counts };

  /** A queue node. Expected: queue entity, normal view, header from the node's info. */
  it("maps a queue node", () => {
    expect(panelTargetFor({ kind: "queue", connectionId: "c", info: q })).toEqual({
      connectionId: "c",
      entity: { kind: "queue", queue: "q1" },
      deadLetter: false,
      header: queueHeader(q),
    });
  });

  /** A subscription's dead-letter node. Expected: subscription entity in DLQ view, no header (loaded on demand). */
  it("maps a dead-letter node", () => {
    const entity = { kind: "subscription", topic: "t1", subscription: "s1" } as const;
    expect(panelTargetFor({ kind: "deadLetter", connectionId: "c", entity, count: 2 })).toEqual({
      connectionId: "c",
      entity,
      deadLetter: true,
    });
  });

  /** Topic and subscription nodes. Expected: topic header-only panel; subscription with header. */
  it("maps topic and subscription nodes", () => {
    const topic = { name: "t1", status: "Active", subscriptions: [s] };
    expect(panelTargetFor({ kind: "topic", connectionId: "c", info: topic })?.entity).toEqual({ kind: "topic", topic: "t1" });
    expect(panelTargetFor({ kind: "subscription", connectionId: "c", info: s })?.header).toEqual(subscriptionHeader(s));
  });

  /** Group, connection and notice nodes. Expected: undefined (nothing to open). */
  it("returns undefined for non-entity nodes", () => {
    expect(panelTargetFor({ kind: "queues", connectionId: "c", queues: [] })).toBeUndefined();
    expect(panelTargetFor({ kind: "connection", connectionId: "c", name: "n", host: "h" })).toBeUndefined();
  });
});
