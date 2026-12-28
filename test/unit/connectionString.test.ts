import { describe, expect, it } from "vitest";
import {
  maskConnectionString,
  parseConnectionString,
  toManagementConnectionString,
} from "../../src/services/connectionString";
import { InvalidConnectionStringError } from "../../src/services/errors";

const KEY = "abc123+/def456ghi789jkl012mno345pqr678stu90AB=";
const CLOUD = `Endpoint=sb://my-ns.servicebus.windows.net/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=${KEY}`;
const EMULATOR =
  "Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;";

describe("parseConnectionString", () => {
  /** A standard namespace string whose key ends in '='. Expected: host and key name parsed, no error. */
  it("parses a cloud connection string with a base64 key", () => {
    const parsed = parseConnectionString(CLOUD);
    expect(parsed.host).toBe("my-ns.servicebus.windows.net");
    expect(parsed.endpoint).toBe("sb://my-ns.servicebus.windows.net/");
    expect(parsed.sharedAccessKeyName).toBe("RootManageSharedAccessKey");
    expect(parsed.useDevelopmentEmulator).toBe(false);
  });

  /** The emulator string. Expected: emulator flag set, host is localhost. */
  it("detects the development emulator", () => {
    const parsed = parseConnectionString(EMULATOR);
    expect(parsed.useDevelopmentEmulator).toBe(true);
    expect(parsed.host).toBe("localhost");
  });

  /** Keys are case-insensitive and whitespace/trailing semicolons are harmless. Expected: parses. */
  it("is case-insensitive and tolerant of whitespace and trailing semicolons", () => {
    const text = " ENDPOINT = sb://ns.servicebus.windows.net/ ; sharedaccesskeyname=n ; SHAREDACCESSKEY=k ;; ";
    expect(parseConnectionString(text).host).toBe("ns.servicebus.windows.net");
  });

  /** A SAS-token credential contains spaces, '=' and '&'. Expected: accepted without key name/key. */
  it("accepts a SharedAccessSignature instead of a key", () => {
    const text = "Endpoint=sb://ns.servicebus.windows.net/;SharedAccessSignature=SharedAccessSignature sr=x&sig=y%3D&se=1&skn=n";
    expect(parseConnectionString(text).host).toBe("ns.servicebus.windows.net");
  });

  /** EntityPath marks an entity-scoped string. Expected: surfaced so callers can warn about discovery. */
  it("exposes EntityPath", () => {
    expect(parseConnectionString(`${CLOUD};EntityPath=orders`).entityPath).toBe("orders");
  });

  /** Each malformed input is rejected. Expected: InvalidConnectionStringError, never leaking the key. */
  it("rejects invalid strings without echoing secrets", () => {
    const bad = [
      "",
      "   ",
      "not a connection string",
      `SharedAccessKeyName=n;SharedAccessKey=${KEY}`,
      `Endpoint=https://ns.servicebus.windows.net/;SharedAccessKeyName=n;SharedAccessKey=${KEY}`,
      "Endpoint=sb://ns.servicebus.windows.net/;SharedAccessKeyName=n",
      "Endpoint=sb://ns.servicebus.windows.net/;SharedAccessKey=only-key",
      `Endpoint=::::;SharedAccessKeyName=n;SharedAccessKey=${KEY}`,
    ];
    for (const text of bad) {
      let error: unknown;
      try {
        parseConnectionString(text);
      } catch (e) {
        error = e;
      }
      expect(error, text).toBeInstanceOf(InvalidConnectionStringError);
      expect((error as Error).message).not.toContain(KEY);
    }
  });
});

describe("maskConnectionString", () => {
  /** Masking hides key and signature but keeps endpoint and key name. Expected: no secret in output. */
  it("hides secrets and keeps non-secret parts", () => {
    const masked = maskConnectionString(`${CLOUD};SharedAccessSignature=secret-sas`);
    expect(masked).not.toContain(KEY);
    expect(masked).not.toContain("secret-sas");
    expect(masked).toContain("SharedAccessKeyName=RootManageSharedAccessKey");
    expect(masked).toContain("Endpoint=sb://my-ns.servicebus.windows.net/");
  });
});

describe("toManagementConnectionString", () => {
  /** Emulator without a port gets the management port. Expected: Endpoint targets :5300. */
  it("adds the management port for the emulator", () => {
    const result = toManagementConnectionString(EMULATOR);
    expect(result).toContain("Endpoint=sb://localhost:5300");
    expect(parseConnectionString(result).host).toBe("localhost:5300");
  });

  /** A custom port is honoured. Expected: :9999. */
  it("honours a custom management port", () => {
    expect(toManagementConnectionString(EMULATOR, 9999)).toContain("sb://localhost:9999");
  });

  /** Emulator string that already has a port, and real namespaces, are left alone. Expected: unchanged. */
  it("leaves already-ported and cloud strings unchanged", () => {
    const ported = EMULATOR.replace("sb://localhost", "sb://localhost:5300");
    expect(toManagementConnectionString(ported)).toBe(ported);
    expect(toManagementConnectionString(CLOUD)).toBe(CLOUD);
  });
});
