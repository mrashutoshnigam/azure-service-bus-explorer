import { randomUUID } from "node:crypto";
import {
  FanOutNotAcknowledgedError,
  InputValidationError,
  MessageTooLargeError,
  PartialSendError,
  describeError,
} from "./errors";
import type { NamespaceInfo, OutgoingMessage, ReceivedMessage } from "./model";
import type { BatchLike, GatewayPort, ReceiveTarget, ReceiverPort, SenderPort } from "./ports";
import { assertIntInRange } from "./validation";

export const MAX_PEEK_PAGE_SIZE = 250;
export const MAX_RECEIVE_BATCH = 100;

export interface SendResult {
  sent: number;
  batches: number;
}

/**
 * Packs messages into as few batches as the broker allows. All batches are built before any is
 * sent, so a message that is too large fails the whole call with nothing published.
 *
 * @throws {MessageTooLargeError} if a single message cannot fit in an empty batch.
 */
export async function buildBatches(sender: SenderPort, messages: OutgoingMessage[]): Promise<BatchLike[]> {
  const batches: BatchLike[] = [];
  let current = await sender.createMessageBatch();
  for (const [index, message] of messages.entries()) {
    if (current.tryAddMessage(message)) continue;
    if (current.count === 0) throw new MessageTooLargeError(index);
    batches.push(current);
    current = await sender.createMessageBatch();
    if (!current.tryAddMessage(message)) throw new MessageTooLargeError(index);
  }
  if (current.count > 0) batches.push(current);
  return batches;
}

/**
 * Sends `messages` in as many batches as needed.
 * @throws {MessageTooLargeError} before sending anything.
 * @throws {PartialSendError} if a batch fails after earlier ones were accepted.
 */
export async function sendInBatches(sender: SenderPort, messages: OutgoingMessage[]): Promise<SendResult> {
  if (messages.length === 0) return { sent: 0, batches: 0 };
  const batches = await buildBatches(sender, messages);
  let sent = 0;
  for (const batch of batches) {
    const size = batch.count;
    try {
      await sender.sendBatch(batch);
    } catch (error) {
      throw new PartialSendError(sent, messages.length, error);
    }
    sent += size;
  }
  return { sent, batches: batches.length };
}

export interface PeekPage {
  messages: ReceivedMessage[];
  /** Pass as `fromSequenceNumber` to fetch the next page; undefined when this page was empty. */
  nextSequenceNumber?: bigint;
}

export interface ResubmitOptions {
  /** Required when resubmitting from a subscription DLQ (the message goes to the whole topic). */
  acknowledgeFanOut?: boolean;
  /** Assign a fresh messageId so duplicate detection cannot silently drop the resubmitted copy. */
  regenerateMessageId?: boolean;
}

export interface ResubmitFailure {
  sequenceNumber?: bigint;
  messageId?: string | number;
  error: string;
}

export interface ResubmitResult {
  resubmitted: number;
  failures: ResubmitFailure[];
}

/** High-level operations used by the UI. All broker access goes through a {@link GatewayPort}. */
export class ServiceBusService {
  constructor(private readonly gateway: GatewayPort) {}

  /**
   * Lists all queues, topics and subscriptions with their message counts.
   * @param signal Cancels the listing (e.g. when the user cancels the progress notification).
   */
  async discover(signal?: AbortSignal): Promise<NamespaceInfo> {
    const [queues, topics] = await Promise.all([this.gateway.listQueues(signal), this.gateway.listTopics(signal)]);
    return { queues, topics };
  }

  /**
   * Sends messages to a queue or topic, splitting into batches automatically.
   * @param entityPath Queue name or topic name.
   */
  async send(entityPath: string, messages: OutgoingMessage[]): Promise<SendResult> {
    const sender = this.gateway.createSender(entityPath);
    try {
      return await sendInBatches(sender, messages);
    } finally {
      await sender.close();
    }
  }

  /**
   * Non-destructive read of up to `pageSize` messages starting at `fromSequenceNumber` (inclusive).
   * @throws {InputValidationError} when `pageSize` is outside 1..{@link MAX_PEEK_PAGE_SIZE}.
   */
  async peekPage(
    target: ReceiveTarget,
    options: { pageSize: number; fromSequenceNumber?: bigint; signal?: AbortSignal },
  ): Promise<PeekPage> {
    assertIntInRange("pageSize", options.pageSize, 1, MAX_PEEK_PAGE_SIZE);
    const receiver = this.gateway.createReceiver(target);
    try {
      const messages = await receiver.peek(options.pageSize, options.fromSequenceNumber, options.signal);
      const last = messages.at(-1)?.sequenceNumber;
      return { messages, nextSequenceNumber: last === undefined ? undefined : last + 1n };
    } finally {
      await receiver.close();
    }
  }

  /** Opens a peek-lock session. The caller must `close()` it; locks are lost when it closes. */
  openReceiveSession(target: ReceiveTarget): ReceiveSession {
    return new ReceiveSession(this.gateway, target, this.gateway.createReceiver(target));
  }
}

/** A live peek-lock receiver: receive, settle, and (for DLQs) resubmit messages. */
export class ReceiveSession {
  constructor(
    private readonly gateway: GatewayPort,
    private readonly target: ReceiveTarget,
    private readonly receiver: ReceiverPort,
  ) {}

  /**
   * Receives and locks up to `max` messages within one `maxWaitTimeMs` budget. The broker may hand
   * back fewer than requested per call, so this keeps asking until `max` arrive, a call returns
   * nothing, or the budget is spent. Each received message's delivery count is incremented.
   * @param signal Cancels the wait; messages already locked are still returned (never dropped).
   * @throws {InputValidationError} when `max` is outside 1..{@link MAX_RECEIVE_BATCH}.
   * @example
   * const messages = await session.receive(10, 5_000); // 0..10 locked messages
   */
  async receive(max: number, maxWaitTimeMs = 5_000, signal?: AbortSignal): Promise<ReceivedMessage[]> {
    assertIntInRange("max", max, 1, MAX_RECEIVE_BATCH);
    const deadline = Date.now() + maxWaitTimeMs;
    const messages: ReceivedMessage[] = [];
    while (messages.length < max && !signal?.aborted) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      let batch: ReceivedMessage[];
      try {
        batch = await this.receiver.receive(max - messages.length, remainingMs, signal);
      } catch (error) {
        // Locked messages must reach the caller so they can be settled; swallow only cancellations.
        if (signal?.aborted) break;
        throw error;
      }
      if (batch.length === 0) break;
      messages.push(...batch);
    }
    return messages;
  }

  complete(message: ReceivedMessage): Promise<void> {
    return this.receiver.complete(message);
  }

  abandon(message: ReceivedMessage): Promise<void> {
    return this.receiver.abandon(message);
  }

  deadLetter(message: ReceivedMessage, reason?: string, description?: string): Promise<void> {
    return this.receiver.deadLetter(message, { reason, description });
  }

  /**
   * Re-sends dead-lettered messages to their entity and completes each original only after its
   * copy was accepted. A failed send abandons the original (it stays in the DLQ); the loop continues
   * and reports per-message failures instead of aborting.
   *
   * @throws {InputValidationError} if this session is not reading a dead-letter queue.
   * @throws {FanOutNotAcknowledgedError} for a subscription DLQ without `acknowledgeFanOut`.
   */
  async resubmit(messages: ReceivedMessage[], options: ResubmitOptions = {}): Promise<ResubmitResult> {
    if (!this.target.deadLetter) {
      throw new InputValidationError("Resubmit is only available when reading a dead-letter queue.");
    }
    const entity = this.target.entity;
    if (entity.kind === "subscription" && !options.acknowledgeFanOut) {
      throw new FanOutNotAcknowledgedError(entity.topic, entity.subscription);
    }

    const sender = this.gateway.createSender(entity.kind === "queue" ? entity.queue : entity.topic);
    const failures: ResubmitFailure[] = [];
    let resubmitted = 0;
    try {
      for (const message of messages) {
        const id = { sequenceNumber: message.sequenceNumber, messageId: message.messageId };
        try {
          await sendInBatches(sender, [toResubmitMessage(message, options)]);
        } catch (error) {
          await this.receiver.abandon(message).catch(() => undefined);
          failures.push({ ...id, error: describeError(error) });
          continue;
        }
        try {
          await this.receiver.complete(message);
          resubmitted++;
        } catch (error) {
          failures.push({
            ...id,
            error: `Re-sent, but could not remove it from the dead-letter queue (it may now be duplicated): ${describeError(error)}`,
          });
        }
      }
    } finally {
      await sender.close();
    }
    return { resubmitted, failures };
  }

  close(): Promise<void> {
    return this.receiver.close();
  }
}

/** Copies user-visible content and drops broker-assigned state (schedule, delivery count, DLQ reason). */
function toResubmitMessage(message: ReceivedMessage, options: ResubmitOptions): OutgoingMessage {
  return {
    body: message.body,
    contentType: message.contentType,
    messageId: options.regenerateMessageId ? randomUUID() : message.messageId,
    correlationId: message.correlationId,
    sessionId: message.sessionId,
    subject: message.subject,
    to: message.to,
    replyTo: message.replyTo,
    partitionKey: message.partitionKey,
    timeToLive: message.timeToLive,
    applicationProperties: message.applicationProperties ? { ...message.applicationProperties } : undefined,
  };
}
