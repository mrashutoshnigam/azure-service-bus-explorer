import { describe, expect, it } from "vitest";
import { InputValidationError, describeError } from "../../src/services/errors";

/** Builds an Error carrying the duck-typed fields the Azure SDK sets (`code`, `statusCode`). */
function sdkError(message: string, fields: { code?: string; statusCode?: number; name?: string }): Error {
  return Object.assign(new Error(message), fields);
}

describe("describeError", () => {
  /** Our own typed errors already carry user-facing text. Expected: message returned unchanged. */
  it("returns typed error messages unchanged", () => {
    expect(describeError(new InputValidationError("count must be an integer"))).toBe("count must be an integer");
  });

  /** Non-Error values (strings, objects) are thrown by some libraries. Expected: stringified. */
  it("stringifies non-Error values", () => {
    expect(describeError("boom")).toBe("boom");
  });

  /** 401/403 from the admin API or UnauthorizedAccess from AMQP. Expected: access-denied text naming Manage rights. */
  it("explains missing rights", () => {
    for (const error of [
      sdkError("Unauthorized", { statusCode: 401 }),
      sdkError("Forbidden", { statusCode: 403 }),
      sdkError("claim missing", { code: "UnauthorizedAccess" }),
    ]) {
      expect(describeError(error)).toMatch(/^Access denied: .*Manage/);
    }
  });

  /** 404 or MessagingEntityNotFound. Expected: not-found text suggesting a refresh. */
  it("explains a missing entity", () => {
    for (const error of [
      sdkError("Not Found", { statusCode: 404 }),
      sdkError("gone", { code: "MessagingEntityNotFound" }),
    ]) {
      expect(describeError(error)).toMatch(/^Entity not found.*Refresh/);
    }
  });

  /** DNS failure, refused connection, or AMQP communication failure. Expected: cannot-reach text mentioning the emulator. */
  it("explains an unreachable namespace", () => {
    for (const error of [
      sdkError("getaddrinfo ENOTFOUND x", { code: "ENOTFOUND" }),
      sdkError("connect ECONNREFUSED", { code: "ECONNREFUSED" }),
      sdkError("socket closed", { code: "ServiceCommunicationProblem" }),
    ]) {
      expect(describeError(error)).toMatch(/^Cannot reach the namespace.*emulator/);
    }
  });

  /** Lock expired before settlement. Expected: lock-lost text telling the user to receive again. */
  it("explains a lost lock", () => {
    expect(describeError(sdkError("lock", { code: "MessageLockLost" }))).toMatch(/^Message lock lost.*receive/i);
  });

  /** Broker rejected the payload size. Expected: payload-too-large text. */
  it("explains an oversized payload", () => {
    expect(describeError(sdkError("too big", { code: "MessageSizeExceeded" }))).toMatch(/^Message too large/);
  });

  /** User cancelled (AbortError). Expected: "Cancelled." */
  it("reports cancellation", () => {
    expect(describeError(sdkError("The operation was aborted.", { name: "AbortError" }))).toBe("Cancelled.");
  });

  /** Unclassified SDK error. Expected: the SDK message is kept. */
  it("keeps unclassified messages", () => {
    expect(describeError(sdkError("quota exceeded", { code: "QuotaExceeded" }))).toBe("quota exceeded");
  });
});
