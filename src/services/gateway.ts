import {
  ServiceBusAdministrationClient,
  ServiceBusClient,
  type ServiceBusMessageBatch,
  type ServiceBusReceivedMessage,
} from "@azure/service-bus";
import Long from "long";
import { parseConnectionString } from "./connectionString";
import type { OutgoingMessage, QueueInfo, ReceivedMessage, TopicInfo } from "./model";
import type { BatchLike, GatewayPort, ReceiveTarget, ReceiverPort, SenderPort } from "./ports";

export interface GatewayOptions {
  /**
   * Connection string for the management (ATOM/HTTP) API when it differs from the messaging one,
   * e.g. the emulator's port 5300. Defaults to the main connection string.
   */
  managementConnectionString?: string;
}

/** Wraps the SDK batch so the service layer only sees {@link BatchLike}. */
class SdkBatch implements BatchLike {
  constructor(readonly inner: ServiceBusMessageBatch) {}

  get count(): number {
    return this.inner.count;
  }

  tryAddMessage(message: OutgoingMessage): boolean {
    return this.inner.tryAddMessage(toSdkMessage(message));
  }
}

/**
 * Prepares a message for the SDK. String bodies become UTF-8 bytes: the SDK would otherwise send
 * them as an AMQP string value, which non-JS consumers (e.g. .NET `Body`) read as a JSON-quoted string.
 */
export function toSdkMessage(message: OutgoingMessage): OutgoingMessage {
  return typeof message.body === "string" ? { ...message, body: Buffer.from(message.body, "utf8") } : message;
}

/**
 * Creates the SDK-backed gateway. Messaging uses AMQP; discovery uses the administration client
 * (needs Manage rights on the namespace).
 *
 * @throws {InvalidConnectionStringError} when the connection string is malformed.
 */
export function createGateway(connectionString: string, options: GatewayOptions = {}): GatewayPort {
  parseConnectionString(connectionString);
  const client = new ServiceBusClient(connectionString);
  const admin = new ServiceBusAdministrationClient(options.managementConnectionString ?? connectionString);

  return {
    async listQueues(signal?: AbortSignal): Promise<QueueInfo[]> {
      const [properties, runtime] = await Promise.all([
        collect(admin.listQueues({ abortSignal: signal })),
        collect(admin.listQueuesRuntimeProperties({ abortSignal: signal })),
      ]);
      const counts = new Map(runtime.map((r) => [r.name, r] as const));
      return properties
        .map((q): QueueInfo => {
          const r = counts.get(q.name);
          return {
            name: q.name,
            status: q.status,
            requiresSession: q.requiresSession,
            counts: {
              active: r?.activeMessageCount ?? 0,
              deadLetter: r?.deadLetterMessageCount ?? 0,
              scheduled: r?.scheduledMessageCount ?? 0,
            },
          };
        })
        .sort(byName);
    },

    async listTopics(signal?: AbortSignal): Promise<TopicInfo[]> {
      const topics = await collect(admin.listTopics({ abortSignal: signal }));
      const result = await mapWithConcurrency(topics, 5, async (topic): Promise<TopicInfo> => {
        const [properties, runtime] = await Promise.all([
          collect(admin.listSubscriptions(topic.name, { abortSignal: signal })),
          collect(admin.listSubscriptionsRuntimeProperties(topic.name, { abortSignal: signal })),
        ]);
        const counts = new Map(runtime.map((r) => [r.subscriptionName, r] as const));
        return {
          name: topic.name,
          status: topic.status,
          subscriptions: properties
            .map((s) => {
              const r = counts.get(s.subscriptionName);
              return {
                topic: topic.name,
                name: s.subscriptionName,
                requiresSession: s.requiresSession,
                counts: { active: r?.activeMessageCount ?? 0, deadLetter: r?.deadLetterMessageCount ?? 0 },
              };
            })
            .sort(byName),
        };
      });
      return result.sort(byName);
    },

    createSender(entityPath: string): SenderPort {
      const sender = client.createSender(entityPath);
      return {
        createMessageBatch: async () => new SdkBatch(await sender.createMessageBatch()),
        sendBatch: (batch) => sender.sendMessages((batch as SdkBatch).inner),
        close: () => sender.close(),
      };
    },

    createReceiver(target: ReceiveTarget): ReceiverPort {
      const receiverOptions = {
        receiveMode: "peekLock" as const,
        subQueueType: target.deadLetter ? ("deadLetter" as const) : undefined,
        // Keep byte bodies as bytes so resubmit re-sends the original payload, not a parsed AMQP map.
        skipParsingBodyAsJson: true,
      };
      const receiver =
        target.entity.kind === "queue"
          ? client.createReceiver(target.entity.queue, receiverOptions)
          : client.createReceiver(target.entity.topic, target.entity.subscription, receiverOptions);
      const sdk = (message: ReceivedMessage) => message.raw as ServiceBusReceivedMessage;

      return {
        peek: async (max, fromSequenceNumber, signal) => {
          const messages = await receiver.peekMessages(max, {
            abortSignal: signal,
            ...(fromSequenceNumber === undefined
              ? {}
              : { fromSequenceNumber: Long.fromString(fromSequenceNumber.toString()) }),
          });
          return messages.map(toReceived);
        },
        receive: async (max, maxWaitTimeInMs, signal) =>
          (await receiver.receiveMessages(max, { maxWaitTimeInMs, abortSignal: signal })).map(toReceived),
        complete: (message) => receiver.completeMessage(sdk(message)),
        abandon: (message) => receiver.abandonMessage(sdk(message)),
        deadLetter: (message, options) =>
          // The SDK reads both fields as optional at runtime; only its type marks them required. Blank = unset.
          receiver.deadLetterMessage(sdk(message), {
            deadLetterReason: options?.reason || undefined,
            deadLetterErrorDescription: options?.description || undefined,
          } as Parameters<typeof receiver.deadLetterMessage>[1]),
        close: () => receiver.close(),
      };
    },

    close: () => client.close(),
  };
}

function toReceived(message: ServiceBusReceivedMessage): ReceivedMessage {
  return {
    body: message.body,
    contentType: message.contentType,
    messageId: normalizeId(message.messageId),
    correlationId: normalizeId(message.correlationId),
    sessionId: message.sessionId,
    subject: message.subject,
    to: message.to,
    replyTo: message.replyTo,
    partitionKey: message.partitionKey,
    timeToLive: message.timeToLive,
    applicationProperties: message.applicationProperties,
    sequenceNumber: message.sequenceNumber === undefined ? undefined : BigInt(message.sequenceNumber.toString()),
    deliveryCount: message.deliveryCount,
    enqueuedTimeUtc: message.enqueuedTimeUtc,
    lockedUntilUtc: message.lockedUntilUtc,
    expiresAtUtc: message.expiresAtUtc,
    deadLetterReason: message.deadLetterReason,
    deadLetterErrorDescription: message.deadLetterErrorDescription,
    raw: message,
  };
}

/** Ids may arrive as Buffers; the UI only handles string or number. */
function normalizeId(value: unknown): string | number | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" || typeof value === "number" ? value : String(value);
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name);
}

/** Maps with a bounded number of concurrent calls, preserving input order. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
