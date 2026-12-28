import type { OutgoingMessage, QueueInfo, ReceivedMessage, TopicInfo } from "./model";

/** A receivable entity: a queue, or a subscription under a topic. */
export type EntityRef =
  | { kind: "queue"; queue: string }
  | { kind: "subscription"; topic: string; subscription: string };

/** What to read from: the entity itself, or its dead-letter sub-queue. */
export interface ReceiveTarget {
  entity: EntityRef;
  deadLetter: boolean;
}

/** A message batch under construction. */
export interface BatchLike {
  readonly count: number;
  /** Returns false when the message does not fit. */
  tryAddMessage(message: OutgoingMessage): boolean;
}

/** Sends pre-built batches to one queue or topic. */
export interface SenderPort {
  createMessageBatch(): Promise<BatchLike>;
  sendBatch(batch: BatchLike): Promise<void>;
  close(): Promise<void>;
}

/** Reads and settles messages on one queue, subscription or dead-letter sub-queue. */
export interface ReceiverPort {
  /** Non-destructive read starting at `fromSequenceNumber` (inclusive). */
  peek(max: number, fromSequenceNumber?: bigint, signal?: AbortSignal): Promise<ReceivedMessage[]>;
  /** Peek-lock receive: messages stay locked until settled or the lock expires. May return fewer than `max`. */
  receive(max: number, maxWaitTimeMs: number, signal?: AbortSignal): Promise<ReceivedMessage[]>;
  complete(message: ReceivedMessage): Promise<void>;
  abandon(message: ReceivedMessage): Promise<void>;
  deadLetter(message: ReceivedMessage, options?: { reason?: string; description?: string }): Promise<void>;
  close(): Promise<void>;
}

/**
 * Everything the service layer needs from Azure Service Bus. The real implementation is
 * `createGateway` (SDK-backed); unit tests use in-memory fakes.
 */
export interface GatewayPort {
  listQueues(signal?: AbortSignal): Promise<QueueInfo[]>;
  listTopics(signal?: AbortSignal): Promise<TopicInfo[]>;
  createSender(entityPath: string): SenderPort;
  createReceiver(target: ReceiveTarget): ReceiverPort;
  close(): Promise<void>;
}
