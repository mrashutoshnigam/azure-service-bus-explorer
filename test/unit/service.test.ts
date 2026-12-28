import { describe, expect, it, vi } from "vitest";
import {
  FanOutNotAcknowledgedError,
  InputValidationError,
  MessageTooLargeError,
  PartialSendError,
} from "../../src/services/errors";
import type { ReceiveTarget } from "../../src/services/ports";
import { ServiceBusService, sendInBatches } from "../../src/services/service";
import { FakeGateway, FakeSender, outgoing, received } from "./fakes";

const queueTarget: ReceiveTarget = { entity: { kind: "queue", queue: "orders" }, deadLetter: false };
const queueDlq: ReceiveTarget = { entity: { kind: "queue", queue: "orders" }, deadLetter: true };
const subscriptionDlq: ReceiveTarget = {
  entity: { kind: "subscription", topic: "events", subscription: "audit" },
  deadLetter: true,
};

describe("sendInBatches", () => {
  /** 5 messages, 2 per batch. Expected: three batches [2,2,1] and a matching result. */
  it("splits messages across batches when capacity is reached", async () => {
    const sender = new FakeSender("q", 2);
    const result = await sendInBatches(sender, outgoing(5));
    expect(result).toEqual({ sent: 5, batches: 3 });
    expect(sender.sentBatches.map((b) => b.count)).toEqual([2, 2, 1]);
  });

  /** Order is preserved across batches. Expected: m0..m4 in sequence. */
  it("preserves message order", async () => {
    const sender = new FakeSender("q", 2);
    await sendInBatches(sender, outgoing(5));
    expect(sender.allMessages.map((m) => m.body)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
  });

  /** Nothing to send. Expected: zero result and no batch is even created. */
  it("does nothing for an empty list", async () => {
    const sender = new FakeSender("q");
    expect(await sendInBatches(sender, [])).toEqual({ sent: 0, batches: 0 });
    expect(sender.createdBatches).toBe(0);
  });

  /** An oversized message in the middle. Expected: MessageTooLargeError(index 2) and nothing sent at all. */
  it("fails before sending anything when a message is too large", async () => {
    const sender = new FakeSender("q", 10, (m) => m.body === "HUGE");
    const messages = [{ body: "a" }, { body: "b" }, { body: "HUGE" }, { body: "c" }];
    const error = await sendInBatches(sender, messages).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MessageTooLargeError);
    expect((error as MessageTooLargeError).index).toBe(2);
    expect(sender.sentBatches).toHaveLength(0);
  });

  /** The first message is oversized (empty batch rejects it). Expected: MessageTooLargeError(index 0). */
  it("detects an oversized first message", async () => {
    const sender = new FakeSender("q", 10, (m) => m.body === "HUGE");
    await expect(sendInBatches(sender, [{ body: "HUGE" }])).rejects.toBeInstanceOf(MessageTooLargeError);
  });

  /** The second of three batches fails. Expected: PartialSendError reporting the 2 messages already sent. */
  it("reports progress when a later batch fails", async () => {
    const sender = new FakeSender("q", 2, () => false, (attempt) => attempt === 2);
    const error = await sendInBatches(sender, outgoing(5)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialSendError);
    expect((error as PartialSendError).sent).toBe(2);
    expect((error as PartialSendError).total).toBe(5);
    expect(sender.sentBatches).toHaveLength(1);
  });
});

describe("ServiceBusService.send", () => {
  /** Happy path. Expected: sender opened for the entity path, messages delivered, sender closed. */
  it("opens a sender for the entity path and closes it afterwards", async () => {
    const gateway = new FakeGateway();
    const result = await new ServiceBusService(gateway).send("orders", outgoing(3));
    expect(result.sent).toBe(3);
    expect(gateway.senders.map((s) => s.path)).toEqual(["orders"]);
    expect(gateway.senders[0]?.closed).toBe(true);
  });

  /** The broker rejects the send. Expected: error propagates and the sender is still closed. */
  it("closes the sender even when sending fails", async () => {
    const gateway = new FakeGateway();
    gateway.senderFactory = (path) => new FakeSender(path, 100, () => false, () => true);
    await expect(new ServiceBusService(gateway).send("orders", outgoing(1))).rejects.toBeInstanceOf(PartialSendError);
    expect(gateway.senders[0]?.closed).toBe(true);
  });
});

describe("ServiceBusService.discover", () => {
  /** Queues and topics come from the gateway. Expected: both lists returned unchanged. */
  it("returns queues and topics", async () => {
    const gateway = new FakeGateway();
    gateway.queues = [{ name: "q1", status: "Active", requiresSession: false, counts: { active: 1, deadLetter: 2 } }];
    gateway.topics = [{ name: "t1", status: "Active", subscriptions: [] }];
    const namespace = await new ServiceBusService(gateway).discover();
    expect(namespace.queues.map((q) => q.name)).toEqual(["q1"]);
    expect(namespace.topics.map((t) => t.name)).toEqual(["t1"]);
  });

  /** An empty namespace. Expected: empty lists, not an error. */
  it("handles an empty namespace", async () => {
    expect(await new ServiceBusService(new FakeGateway()).discover()).toEqual({ queues: [], topics: [] });
  });

  /** A cancellation signal is supplied. Expected: it reaches both listing calls. */
  it("passes the abort signal to the gateway", async () => {
    const gateway = new FakeGateway();
    const { signal } = new AbortController();
    await new ServiceBusService(gateway).discover(signal);
    expect(gateway.discoverySignals).toEqual([signal, signal]);
  });
});

describe("ServiceBusService.peekPage", () => {
  /** A page ending at sequence 6. Expected: next page starts at 7 and the receiver is closed. */
  it("returns the next sequence number and closes the receiver", async () => {
    const gateway = new FakeGateway();
    gateway.receiver.peekResult = [received(5), received(6)];
    const page = await new ServiceBusService(gateway).peekPage(queueTarget, { pageSize: 10 });
    expect(page.messages).toHaveLength(2);
    expect(page.nextSequenceNumber).toBe(7n);
    expect(gateway.receiver.closed).toBe(true);
  });

  /** An empty entity. Expected: no messages and no next page. */
  it("returns no next page for an empty entity", async () => {
    const page = await new ServiceBusService(new FakeGateway()).peekPage(queueTarget, { pageSize: 10 });
    expect(page.messages).toEqual([]);
    expect(page.nextSequenceNumber).toBeUndefined();
  });

  /** Paging parameters reach the receiver. Expected: max 10 from sequence 42. */
  it("passes the start sequence number through", async () => {
    const gateway = new FakeGateway();
    await new ServiceBusService(gateway).peekPage(queueTarget, { pageSize: 10, fromSequenceNumber: 42n });
    expect(gateway.receiver.peekCalls).toEqual([{ max: 10, from: 42n }]);
  });

  /** A cancellation signal is supplied. Expected: it reaches the receiver's peek. */
  it("passes the abort signal to peek", async () => {
    const gateway = new FakeGateway();
    const { signal } = new AbortController();
    await new ServiceBusService(gateway).peekPage(queueTarget, { pageSize: 10, signal });
    expect(gateway.receiver.peekCalls[0]?.signal).toBe(signal);
  });

  /** Page size outside 1..250. Expected: InputValidationError and no receiver is opened. */
  it("validates page size before opening a receiver", async () => {
    const gateway = new FakeGateway();
    const service = new ServiceBusService(gateway);
    for (const pageSize of [0, 251, 1.5]) {
      await expect(service.peekPage(queueTarget, { pageSize })).rejects.toBeInstanceOf(InputValidationError);
    }
    expect(gateway.receiverTargets).toHaveLength(0);
  });
});

describe("ReceiveSession", () => {
  /** Settlement calls are delegated. Expected: complete, abandon and dead-letter (with reason) recorded. */
  it("delegates complete, abandon and deadLetter", async () => {
    const gateway = new FakeGateway();
    const session = new ServiceBusService(gateway).openReceiveSession(queueTarget);
    const [a, b, c] = [received(1), received(2), received(3)];
    await session.complete(a);
    await session.abandon(b);
    await session.deadLetter(c, "bad-payload");
    expect(gateway.receiver.settled.map((s) => s.action)).toEqual(["complete", "abandon", "deadLetter"]);
    expect(gateway.receiver.settled[2]?.reason).toBe("bad-payload");
  });

  /** Batch size outside 1..100. Expected: InputValidationError. */
  it("validates the receive batch size", async () => {
    const gateway = new FakeGateway();
    const session = new ServiceBusService(gateway).openReceiveSession(queueTarget);
    for (const max of [0, 101, 2.5]) {
      await expect(session.receive(max), String(max)).rejects.toBeInstanceOf(InputValidationError);
    }
    expect(gateway.receiver.receiveCalls).toHaveLength(0);
  });

  /** The broker returns 2 then 1 messages for max 3. Expected: 3 messages; the second call asks only for 1. */
  it("keeps receiving until max messages arrive", async () => {
    const gateway = new FakeGateway();
    gateway.receiver.receiveScript = [[received(1), received(2)], [received(3)]];
    const messages = await new ServiceBusService(gateway).openReceiveSession(queueTarget).receive(3);
    expect(messages.map((m) => m.sequenceNumber)).toEqual([1n, 2n, 3n]);
    expect(gateway.receiver.receiveCalls.map((c) => c.max)).toEqual([3, 1]);
  });

  /** The broker returns 1 message then nothing for max 5. Expected: 1 message, no third call. */
  it("stops when a receive call returns nothing", async () => {
    const gateway = new FakeGateway();
    gateway.receiver.receiveScript = [[received(1)], []];
    const messages = await new ServiceBusService(gateway).openReceiveSession(queueTarget).receive(5);
    expect(messages).toHaveLength(1);
    expect(gateway.receiver.receiveCalls).toHaveLength(2);
  });

  /** Each call consumes 600ms of a 1000ms budget. Expected: second call gets the 400ms left, then it stops. */
  it("shares one wait budget across calls and stops at the deadline", async () => {
    const gateway = new FakeGateway();
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    gateway.receiver.onReceive = () => (clock += 600);
    gateway.receiver.receiveScript = [[received(1)], [received(2)], [received(3)]];
    const messages = await new ServiceBusService(gateway).openReceiveSession(queueTarget).receive(10, 1_000);
    expect(messages).toHaveLength(2);
    expect(gateway.receiver.receiveCalls.map((c) => c.maxWaitTimeMs)).toEqual([1_000, 400]);
    vi.restoreAllMocks();
  });

  /** The user cancels after 1 message was locked. Expected: that message is returned, not lost behind an error. */
  it("returns already-locked messages when cancelled", async () => {
    const gateway = new FakeGateway();
    const controller = new AbortController();
    gateway.receiver.receiveScript = [[received(1)], new Error("aborted")];
    gateway.receiver.onReceive = () => {
      if (gateway.receiver.receiveCalls.length === 2) controller.abort();
    };
    const session = new ServiceBusService(gateway).openReceiveSession(queueTarget);
    const messages = await session.receive(5, 5_000, controller.signal);
    expect(messages.map((m) => m.sequenceNumber)).toEqual([1n]);
    expect(gateway.receiver.receiveCalls[0]?.signal).toBe(controller.signal);
  });

  /** A broker error that is not a cancellation. Expected: the error propagates. */
  it("rethrows receive errors that are not cancellations", async () => {
    const gateway = new FakeGateway();
    gateway.receiver.receiveScript = [new Error("entity not found")];
    const session = new ServiceBusService(gateway).openReceiveSession(queueTarget);
    await expect(session.receive(5)).rejects.toThrow("entity not found");
  });

  /** Closing the session. Expected: underlying receiver closed. */
  it("closes the receiver", async () => {
    const gateway = new FakeGateway();
    await new ServiceBusService(gateway).openReceiveSession(queueTarget).close();
    expect(gateway.receiver.closed).toBe(true);
  });
});

describe("ReceiveSession.resubmit", () => {
  const dlqMessage = (n: number) =>
    received(n, {
      contentType: "application/json",
      messageId: `id-${n}`,
      applicationProperties: { runId: "r1" },
      timeToLive: 60_000,
      scheduledEnqueueTimeUtc: new Date("2020-01-01T00:00:00Z"),
      deliveryCount: 10,
      deadLetterReason: "MaxDeliveryCountExceeded",
    });

  /** Resubmit on a normal queue makes no sense. Expected: InputValidationError, nothing sent. */
  it("is rejected when not reading a dead-letter queue", async () => {
    const gateway = new FakeGateway();
    const session = new ServiceBusService(gateway).openReceiveSession(queueTarget);
    await expect(session.resubmit([received(1)])).rejects.toBeInstanceOf(InputValidationError);
    expect(gateway.senders).toHaveLength(0);
  });

  /** A subscription DLQ would fan out through the topic. Expected: FanOutNotAcknowledgedError until acknowledged. */
  it("requires fan-out acknowledgement for subscription DLQs", async () => {
    const gateway = new FakeGateway();
    const session = new ServiceBusService(gateway).openReceiveSession(subscriptionDlq);
    await expect(session.resubmit([received(1)])).rejects.toBeInstanceOf(FanOutNotAcknowledgedError);
    expect(gateway.senders).toHaveLength(0);

    const result = await session.resubmit([received(1)], { acknowledgeFanOut: true });
    expect(result.resubmitted).toBe(1);
    expect(gateway.senders.map((s) => s.path)).toEqual(["events"]);
  });

  /** Two DLQ messages on a queue. Expected: both re-sent to the queue, then completed; broker state fields dropped. */
  it("re-sends to the queue, completes originals and drops broker-assigned fields", async () => {
    const gateway = new FakeGateway();
    const session = new ServiceBusService(gateway).openReceiveSession(queueDlq);
    const result = await session.resubmit([dlqMessage(1), dlqMessage(2)]);

    expect(result).toEqual({ resubmitted: 2, failures: [] });
    expect(gateway.senders[0]?.path).toBe("orders");
    expect(gateway.senders[0]?.closed).toBe(true);
    const sent = gateway.senders[0]?.allMessages ?? [];
    expect(sent.map((m) => m.messageId)).toEqual(["id-1", "id-2"]);
    expect(sent[0]).toEqual({
      body: "body-1",
      contentType: "application/json",
      messageId: "id-1",
      timeToLive: 60_000,
      applicationProperties: { runId: "r1" },
    });
    expect("deadLetterReason" in (sent[0] ?? {})).toBe(false);
    expect("scheduledEnqueueTimeUtc" in (sent[0] ?? {})).toBe(false);
    expect(gateway.receiver.settled.map((s) => s.action)).toEqual(["complete", "complete"]);
  });

  /** Duplicate detection could swallow a re-used id. Expected: a fresh GUID messageId when requested. */
  it("can assign a fresh messageId", async () => {
    const gateway = new FakeGateway();
    const session = new ServiceBusService(gateway).openReceiveSession(queueDlq);
    await session.resubmit([dlqMessage(1)], { regenerateMessageId: true });
    const id = gateway.senders[0]?.allMessages[0]?.messageId;
    expect(id).not.toBe("id-1");
    expect(String(id)).toMatch(/^[0-9a-f-]{36}$/);
  });

  /** The send for message 1 fails. Expected: it is abandoned (stays in DLQ), message 2 still processed, failure reported. */
  it("abandons failed sends and keeps going", async () => {
    const gateway = new FakeGateway();
    gateway.senderFactory = (path) => new FakeSender(path, 100, () => false, (_, messages) => messages[0]?.messageId === "id-1");
    const session = new ServiceBusService(gateway).openReceiveSession(queueDlq);
    const result = await session.resubmit([dlqMessage(1), dlqMessage(2)]);

    expect(result.resubmitted).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.messageId).toBe("id-1");
    expect(gateway.receiver.settled.map((s) => `${s.action}:${s.message.sequenceNumber}`)).toEqual([
      "abandon:1",
      "complete:2",
    ]);
  });

  /** Send succeeds but completing the original fails (e.g. lock expired). Expected: failure flags possible duplication. */
  it("reports possible duplication when completion fails after a successful send", async () => {
    const gateway = new FakeGateway();
    gateway.receiver.failComplete = () => true;
    const session = new ServiceBusService(gateway).openReceiveSession(queueDlq);
    const result = await session.resubmit([dlqMessage(1)]);

    expect(result.resubmitted).toBe(0);
    expect(result.failures[0]?.error).toMatch(/duplicated/);
    expect(gateway.senders[0]?.allMessages).toHaveLength(1);
  });

  /** Nothing selected. Expected: zero result and no failures. */
  it("handles an empty selection", async () => {
    const session = new ServiceBusService(new FakeGateway()).openReceiveSession(queueDlq);
    expect(await session.resubmit([])).toEqual({ resubmitted: 0, failures: [] });
  });
});
