import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ServiceBusService,
  buildFromTemplate,
  createGateway,
  type GatewayPort,
  type ReceiveTarget,
  type ReceivedMessage,
} from "../../src/services";

/**
 * Messaging tests run against the Service Bus emulator (or any namespace) and need:
 *   SB_CONNECTION_STRING  e.g. the emulator string in docker-compose.emulator.yml
 *   SB_TEST_QUEUE         queue to use (default "queue.1", defined in emulator/Config.json)
 * WARNING: the queue and its DLQ are drained (messages deleted) before and after each test.
 *
 * Discovery tests need a real namespace (the emulator's management API is only officially
 * supported from .NET): SB_DISCOVERY_CONNECTION_STRING with Manage rights.
 */
const connectionString = process.env.SB_CONNECTION_STRING;
const discoveryConnectionString = process.env.SB_DISCOVERY_CONNECTION_STRING;
const queue = process.env.SB_TEST_QUEUE ?? "queue.1";

const main: ReceiveTarget = { entity: { kind: "queue", queue }, deadLetter: false };
const dlq: ReceiveTarget = { entity: { kind: "queue", queue }, deadLetter: true };

describe.skipIf(!connectionString)("messaging (integration)", () => {
  let gateway: GatewayPort;
  let service: ServiceBusService;
  const runId = randomUUID();

  /** Receives and completes everything currently in the target. */
  async function drain(target: ReceiveTarget): Promise<void> {
    const session = service.openReceiveSession(target);
    try {
      for (let empty = 0; empty < 2; ) {
        const messages = await session.receive(50, 2_000);
        empty = messages.length === 0 ? empty + 1 : 0;
        for (const message of messages) await session.complete(message);
      }
    } finally {
      await session.close();
    }
  }

  /** Receives until `count` messages tagged with this run arrive (receive may return fewer per call). */
  async function receiveMine(target: ReceiveTarget, count: number) {
    const session = service.openReceiveSession(target);
    const mine: ReceivedMessage[] = [];
    for (let attempt = 0; attempt < 10 && mine.length < count; attempt++) {
      const batch = await session.receive(count, 3_000);
      mine.push(...batch.filter((m) => m.applicationProperties?.runId === runId));
    }
    return { session, mine };
  }

  /** Asserts exactly one message was received and returns it. */
  function only(messages: ReceivedMessage[]): ReceivedMessage {
    expect(messages).toHaveLength(1);
    return messages[0] as ReceivedMessage;
  }

  const template = (extra: Record<string, string> = {}) => ({
    body: JSON.stringify({ ref: "{{guid}}", n: "{{id}}" }),
    contentType: "application/json",
    applicationProperties: { runId, seq: "{{id}}", ...extra },
  });

  beforeAll(async () => {
    gateway = createGateway(connectionString as string);
    service = new ServiceBusService(gateway);
    await drain(main);
    await drain(dlq);
  });

  afterEach(async () => {
    await drain(main);
    await drain(dlq);
  });

  afterAll(async () => {
    await gateway.close();
  });

  /** Sends 25 templated messages in one call, then peeks. Expected: all 25 present, seq values 1..25. */
  it("sends a templated batch and peeks every message back", async () => {
    const result = await service.send(queue, buildFromTemplate(template(), 25));
    expect(result.sent).toBe(25);

    const page = await service.peekPage(main, { pageSize: 100 });
    const mine = page.messages.filter((m) => m.applicationProperties?.runId === runId);
    expect(mine).toHaveLength(25);
    const seqs = mine.map((m) => Number(m.applicationProperties?.seq)).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  });

  /** Peeking twice. Expected: peek is non-destructive, the second page continues after the first. */
  it("pages with sequence numbers without consuming messages", async () => {
    await service.send(queue, buildFromTemplate(template(), 6));
    const first = await service.peekPage(main, { pageSize: 4 });
    const second = await service.peekPage(main, { pageSize: 4, fromSequenceNumber: first.nextSequenceNumber });
    expect(first.messages).toHaveLength(4);
    expect(second.messages).toHaveLength(2);
    const again = await service.peekPage(main, { pageSize: 100 });
    expect(again.messages).toHaveLength(6);
  });

  /** Receive then complete. Expected: completed messages are gone from the queue. */
  it("removes completed messages", async () => {
    await service.send(queue, buildFromTemplate(template(), 3));
    const { session, mine } = await receiveMine(main, 3);
    expect(mine).toHaveLength(3);
    for (const message of mine) await session.complete(message);
    await session.close();

    const page = await service.peekPage(main, { pageSize: 100 });
    expect(page.messages).toHaveLength(0);
  });

  /** Sends a JSON text body. Expected: received as raw UTF-8 bytes (data section) that parse to the original object, not a quoted string. */
  it("sends text bodies as bytes, not an AMQP string value", async () => {
    await service.send(queue, buildFromTemplate(template(), 1));
    const { session, mine } = await receiveMine(main, 1);
    await session.close();

    const body = only(mine).body;
    expect(body).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(Buffer.from(body as Uint8Array).toString("utf8"))).toMatchObject({ ref: expect.any(String) });
  });

  /** Resubmits a JSON message from the DLQ. Expected: the body arrives back as the same bytes, not a re-encoded AMQP map. */
  it("resubmits the original body bytes", async () => {
    await service.send(queue, buildFromTemplate(template(), 1));
    const first = await receiveMine(main, 1);
    const sent = only(first.mine);
    const original = Buffer.from(sent.body as Uint8Array).toString("utf8");
    await first.session.deadLetter(sent, "integration-test", "forced");
    await first.session.close();

    const dead = await receiveMine(dlq, 1);
    expect(await dead.session.resubmit(dead.mine, { regenerateMessageId: true })).toEqual({ resubmitted: 1, failures: [] });
    await dead.session.close();

    const back = await receiveMine(main, 1);
    await back.session.close();
    const returned = only(back.mine).body;
    expect(returned).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(returned as Uint8Array).toString("utf8")).toBe(original);
  });

  /** Dead-letter two messages, then resubmit from the DLQ. Expected: DLQ shows the reason; messages return to the queue; DLQ ends empty. */
  it("dead-letters and resubmits", async () => {
    await service.send(queue, buildFromTemplate(template(), 2));

    const first = await receiveMine(main, 2);
    for (const message of first.mine) await first.session.deadLetter(message, "integration-test", "forced");
    await first.session.close();
    expect(first.mine).toHaveLength(2);

    const dead = await receiveMine(dlq, 2);
    expect(dead.mine).toHaveLength(2);
    expect(dead.mine.every((m) => m.deadLetterReason === "integration-test")).toBe(true);
    const result = await dead.session.resubmit(dead.mine, { regenerateMessageId: true });
    await dead.session.close();
    expect(result).toEqual({ resubmitted: 2, failures: [] });

    const back = await receiveMine(main, 2);
    expect(back.mine).toHaveLength(2);
    for (const message of back.mine) await back.session.complete(message);
    await back.session.close();

    const dlqPage = await service.peekPage(dlq, { pageSize: 100 });
    expect(dlqPage.messages).toHaveLength(0);
  });
});

describe.skipIf(!discoveryConnectionString)("discovery (integration)", () => {
  /** Lists the namespace. Expected: the test queue appears with numeric counts. */
  it("lists queues with message counts", async () => {
    const gateway = createGateway(discoveryConnectionString as string);
    try {
      const namespace = await new ServiceBusService(gateway).discover();
      const found = namespace.queues.find((q) => q.name === queue);
      expect(found).toBeDefined();
      expect(typeof found?.counts.active).toBe("number");
    } finally {
      await gateway.close();
    }
  });
});
