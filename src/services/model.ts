/** Scalar values allowed in Service Bus application properties. */
export type PropertyValue = string | number | boolean | Date | null;

/** A message ready to be sent. Structurally compatible with the SDK's `ServiceBusMessage`. */
export interface OutgoingMessage {
  body: unknown;
  contentType?: string;
  messageId?: string | number;
  correlationId?: string | number;
  sessionId?: string;
  subject?: string;
  to?: string;
  replyTo?: string;
  partitionKey?: string;
  /** Time to live in milliseconds. */
  timeToLive?: number;
  scheduledEnqueueTimeUtc?: Date;
  applicationProperties?: Record<string, PropertyValue>;
}

/**
 * User-authored message definition. Text fields may contain `{{placeholders}}`
 * (see `placeholders.ts`). Resolved into an {@link OutgoingMessage} per message sent.
 */
export interface MessageTemplate {
  body: string;
  contentType?: string;
  messageId?: string;
  correlationId?: string;
  sessionId?: string;
  subject?: string;
  to?: string;
  replyTo?: string;
  partitionKey?: string;
  timeToLiveMs?: number;
  /** ISO-8601 timestamp (may itself be a placeholder such as `{{now}}`). */
  scheduledEnqueueTimeUtc?: string;
  applicationProperties?: Record<string, PropertyValue>;
}

/** A message read from the broker. `raw` is an opaque handle used for settlement; never serialise it. */
export interface ReceivedMessage extends OutgoingMessage {
  sequenceNumber?: bigint;
  deliveryCount?: number;
  enqueuedTimeUtc?: Date;
  lockedUntilUtc?: Date;
  expiresAtUtc?: Date;
  deadLetterReason?: string;
  deadLetterErrorDescription?: string;
  raw: unknown;
}

export interface EntityCounts {
  active: number;
  deadLetter: number;
  /** Not reported by the broker for subscriptions. */
  scheduled?: number;
}

export interface QueueInfo {
  name: string;
  status: string;
  requiresSession: boolean;
  counts: EntityCounts;
}

export interface SubscriptionInfo {
  topic: string;
  name: string;
  requiresSession: boolean;
  counts: EntityCounts;
}

export interface TopicInfo {
  name: string;
  status: string;
  subscriptions: SubscriptionInfo[];
}

export interface NamespaceInfo {
  queues: QueueInfo[];
  topics: TopicInfo[];
}
