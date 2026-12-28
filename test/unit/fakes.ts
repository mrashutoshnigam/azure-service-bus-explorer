import type { OutgoingMessage, QueueInfo, ReceivedMessage, TopicInfo } from "../../src/services/model";
import type {
  BatchLike,
  GatewayPort,
  ReceiveTarget,
  ReceiverPort,
  SenderPort,
} from "../../src/services/ports";

/** In-memory batch that holds at most `capacity` messages and rejects any message matching `rejects`. */
export class FakeBatch implements BatchLike {
  readonly messages: OutgoingMessage[] = [];

  constructor(
    private readonly capacity: number,
    private readonly rejects: (message: OutgoingMessage) => boolean,
  ) {}

  get count(): number {
    return this.messages.length;
  }

  tryAddMessage(message: OutgoingMessage): boolean {
    if (this.rejects(message) || this.messages.length >= this.capacity) return false;
    this.messages.push(message);
    return true;
  }
}

export class FakeSender implements SenderPort {
  readonly sentBatches: FakeBatch[] = [];
  createdBatches = 0;
  closed = false;
  private sendAttempts = 0;

  /**
   * @param capacity   max messages per batch
   * @param rejects    messages that never fit (simulates oversized payloads)
   * @param failWhen   called with the 1-based send attempt number and the batch's messages; true => throw
   */
  constructor(
    readonly path: string,
    private readonly capacity = 100,
    private readonly rejects: (message: OutgoingMessage) => boolean = () => false,
    private readonly failWhen: (attempt: number, messages: OutgoingMessage[]) => boolean = () => false,
  ) {}

  async createMessageBatch(): Promise<BatchLike> {
    this.createdBatches++;
    return new FakeBatch(this.capacity, this.rejects);
  }

  async sendBatch(batch: BatchLike): Promise<void> {
    const fake = batch as FakeBatch;
    this.sendAttempts++;
    if (this.failWhen(this.sendAttempts, fake.messages)) throw new Error("broker unavailable");
    this.sentBatches.push(fake);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  get allMessages(): OutgoingMessage[] {
    return this.sentBatches.flatMap((b) => b.messages);
  }
}

export class FakeReceiver implements ReceiverPort {
  peekResult: ReceivedMessage[] = [];
  /** Each receive call returns the next scripted batch (or throws it); empty once exhausted. */
  receiveScript: (ReceivedMessage[] | Error)[] = [];
  readonly peekCalls: { max: number; from?: bigint; signal?: AbortSignal }[] = [];
  readonly receiveCalls: { max: number; maxWaitTimeMs: number; signal?: AbortSignal }[] = [];
  readonly settled: { action: "complete" | "abandon" | "deadLetter"; message: ReceivedMessage; reason?: string }[] = [];
  closed = false;
  failComplete: (message: ReceivedMessage) => boolean = () => false;
  /** Runs before each receive returns, e.g. to advance a fake clock or abort a signal. */
  onReceive: () => void = () => {};

  async peek(max: number, from?: bigint, signal?: AbortSignal): Promise<ReceivedMessage[]> {
    this.peekCalls.push(signal ? { max, from, signal } : { max, from });
    return this.peekResult;
  }

  async receive(max: number, maxWaitTimeMs: number, signal?: AbortSignal): Promise<ReceivedMessage[]> {
    this.receiveCalls.push({ max, maxWaitTimeMs, signal });
    this.onReceive();
    const next = this.receiveScript.shift() ?? [];
    if (next instanceof Error) throw next;
    return next;
  }

  async complete(message: ReceivedMessage): Promise<void> {
    if (this.failComplete(message)) throw new Error("lock lost");
    this.settled.push({ action: "complete", message });
  }

  async abandon(message: ReceivedMessage): Promise<void> {
    this.settled.push({ action: "abandon", message });
  }

  async deadLetter(message: ReceivedMessage, options?: { reason?: string }): Promise<void> {
    this.settled.push({ action: "deadLetter", message, reason: options?.reason });
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class FakeGateway implements GatewayPort {
  queues: QueueInfo[] = [];
  topics: TopicInfo[] = [];
  readonly senders: FakeSender[] = [];
  readonly receiverTargets: ReceiveTarget[] = [];
  readonly receiver = new FakeReceiver();
  senderFactory: (path: string) => FakeSender = (path) => new FakeSender(path);

  readonly discoverySignals: (AbortSignal | undefined)[] = [];

  async listQueues(signal?: AbortSignal): Promise<QueueInfo[]> {
    this.discoverySignals.push(signal);
    return this.queues;
  }

  async listTopics(signal?: AbortSignal): Promise<TopicInfo[]> {
    this.discoverySignals.push(signal);
    return this.topics;
  }

  createSender(entityPath: string): SenderPort {
    const sender = this.senderFactory(entityPath);
    this.senders.push(sender);
    return sender;
  }

  createReceiver(target: ReceiveTarget): ReceiverPort {
    this.receiverTargets.push(target);
    return this.receiver;
  }

  closed = false;

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** Builds a received message with a sequence number and a recognisable body. */
export function received(sequenceNumber: number, extra: Partial<ReceivedMessage> = {}): ReceivedMessage {
  return { body: `body-${sequenceNumber}`, sequenceNumber: BigInt(sequenceNumber), raw: { sequenceNumber }, ...extra };
}

/** `count` trivial outgoing messages. */
export function outgoing(count: number): OutgoingMessage[] {
  return Array.from({ length: count }, (_, i) => ({ body: `m${i}` }));
}
