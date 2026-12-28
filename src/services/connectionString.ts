import { InvalidConnectionStringError } from "./errors";

/** Non-secret facts extracted from a connection string. Key material is deliberately not exposed. */
export interface ParsedConnectionString {
  /** Normalised endpoint, e.g. `sb://my-ns.servicebus.windows.net/`. */
  endpoint: string;
  /** Host including port when present, e.g. `localhost:5300`. */
  host: string;
  sharedAccessKeyName?: string;
  /** Present when the string is scoped to a single entity (such entities cannot be discovered). */
  entityPath?: string;
  useDevelopmentEmulator: boolean;
}

/** Default port of the Service Bus emulator's management (HTTP) endpoint. */
export const DEFAULT_EMULATOR_MANAGEMENT_PORT = 5300;

/**
 * Parses and validates a Service Bus connection string.
 * Keys are case-insensitive and values may contain `=` (base64 keys, SAS tokens).
 * Error messages never echo any part of the input, so secrets cannot leak into logs or UI.
 *
 * @throws {InvalidConnectionStringError} when the string is empty, malformed, or lacks credentials.
 */
export function parseConnectionString(connectionString: string): ParsedConnectionString {
  if (!connectionString || !connectionString.trim()) {
    throw new InvalidConnectionStringError("Connection string is empty.");
  }

  const fields = new Map<string, string>();
  for (const segment of connectionString.split(";")) {
    const text = segment.trim();
    if (!text) continue;
    const eq = text.indexOf("=");
    if (eq <= 0) {
      throw new InvalidConnectionStringError("Connection string contains a segment that is not in key=value form.");
    }
    fields.set(text.slice(0, eq).trim().toLowerCase(), text.slice(eq + 1).trim());
  }

  const endpoint = fields.get("endpoint");
  if (!endpoint) throw new InvalidConnectionStringError("Connection string is missing Endpoint.");

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new InvalidConnectionStringError("Endpoint is not a valid URL.");
  }
  if (url.protocol !== "sb:") throw new InvalidConnectionStringError("Endpoint must use the sb:// scheme.");

  const keyName = fields.get("sharedaccesskeyname");
  const key = fields.get("sharedaccesskey");
  const signature = fields.get("sharedaccesssignature");
  if (!signature && !(keyName && key)) {
    throw new InvalidConnectionStringError(
      "Connection string must include SharedAccessKeyName and SharedAccessKey, or SharedAccessSignature.",
    );
  }

  return {
    endpoint: `sb://${url.host}/`,
    host: url.host,
    sharedAccessKeyName: keyName || undefined,
    entityPath: fields.get("entitypath") || undefined,
    useDevelopmentEmulator: fields.get("usedevelopmentemulator")?.toLowerCase() === "true",
  };
}

/** Replaces key and signature values with `***` so the string can be displayed or logged. */
export function maskConnectionString(connectionString: string): string {
  return connectionString.replace(/(SharedAccessKey|SharedAccessSignature)\s*=[^;]*/gi, "$1=***");
}

/**
 * The emulator serves the management API on a separate port (5300 by default) from AMQP.
 * Returns a connection string whose endpoint targets that port. For any other namespace, or
 * when a port is already present, the input is returned unchanged.
 */
export function toManagementConnectionString(
  connectionString: string,
  port: number = DEFAULT_EMULATOR_MANAGEMENT_PORT,
): string {
  const parsed = parseConnectionString(connectionString);
  if (!parsed.useDevelopmentEmulator || parsed.host.includes(":")) return connectionString;
  return connectionString.replace(
    /(^|;)(\s*Endpoint\s*=)[^;]*/i,
    (_match, prefix: string, key: string) => `${prefix}${key}sb://${parsed.host}:${port}`,
  );
}
