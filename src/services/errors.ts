/** Returns a human-readable message for any thrown value. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
