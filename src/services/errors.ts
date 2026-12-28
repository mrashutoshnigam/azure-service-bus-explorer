const ACCESS_DENIED =
  "Access denied: the key lacks the rights this needs. Listing entities needs a Manage key; " +
  "sending needs Send; peeking and receiving need Listen.";
const NOT_FOUND = "Entity not found: it may have been deleted or renamed. Refresh the explorer.";
const UNREACHABLE =
  "Cannot reach the namespace: check the host name and your network, or that the emulator is running.";

/** SDK error codes (ServiceBusError.code / RestError.code) mapped to actionable text. */
const MESSAGES_BY_CODE = new Map<unknown, string>(Object.entries({
  UnauthorizedAccess: ACCESS_DENIED,
  MessagingEntityNotFound: NOT_FOUND,
  ServiceCommunicationProblem: UNREACHABLE,
  ENOTFOUND: UNREACHABLE,
  ECONNREFUSED: UNREACHABLE,
  ETIMEDOUT: UNREACHABLE,
  MessageLockLost: "Message lock lost: the lock expired or the session was closed. Receive the message again.",
  MessageSizeExceeded: "Message too large: the broker rejected the payload size for this tier.",
}));

const MESSAGES_BY_STATUS = new Map<unknown, string>([[401, ACCESS_DENIED], [403, ACCESS_DENIED], [404, NOT_FOUND]]);

/**
 * Returns a user-facing message for any thrown value. Azure SDK errors are recognised by their
 * `code` / `statusCode` fields (duck-typed, so this file stays SDK-free) and mapped to actionable
 * text; anything else keeps its own message.
 * @example
 * describeError(Object.assign(new Error("401"), { statusCode: 401 })) // "Access denied: ..."
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "AbortError") return "Cancelled.";
  const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
  return MESSAGES_BY_CODE.get(code) ?? MESSAGES_BY_STATUS.get(statusCode) ?? error.message;
}

/** The connection string is empty or malformed. Messages never contain secret values. */
export class InvalidConnectionStringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidConnectionStringError";
  }
}

/** A `{{placeholder}}` token was recognised but its arguments are invalid. */
export class PlaceholderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlaceholderError";
  }
}

/** User-supplied input (counts, JSON batches, TTLs, page sizes...) failed validation. */
export class InputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputValidationError";
  }
}

/** A single message cannot fit in a Service Bus batch. Raised before anything is sent. */
export class MessageTooLargeError extends Error {
  constructor(readonly index: number) {
    super(`Message at index ${index} is too large for a Service Bus batch. Nothing was sent.`);
    this.name = "MessageTooLargeError";
  }
}

/** A batch send failed part-way; `sent` messages were already accepted by the broker. */
export class PartialSendError extends Error {
  constructor(
    readonly sent: number,
    readonly total: number,
    cause: unknown,
  ) {
    super(`Sent ${sent} of ${total} messages before failing: ${describeError(cause)}`, { cause });
    this.name = "PartialSendError";
  }
}

/** Resubmitting from a subscription DLQ publishes to the topic, reaching every matching subscription. */
export class FanOutNotAcknowledgedError extends Error {
  constructor(topic: string, subscription: string) {
    super(
      `Resubmitting from "${topic}/${subscription}" publishes to topic "${topic}", ` +
        `so every matching subscription receives the message. Acknowledge this to proceed.`,
    );
    this.name = "FanOutNotAcknowledgedError";
  }
}
