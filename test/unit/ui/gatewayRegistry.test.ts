import { describe, expect, it } from "vitest";
import type { GatewayOptions } from "../../../src/services/gateway";
import { GatewayRegistry } from "../../../src/ui/gatewayRegistry";
import { FakeGateway } from "../fakes";

const CLOUD = "Endpoint=sb://my-ns.servicebus.windows.net/;SharedAccessKeyName=Root;SharedAccessKey=k=";
const EMULATOR = "Endpoint=sb://localhost;SharedAccessKeyName=Root;SharedAccessKey=k;UseDevelopmentEmulator=true;";
const SCOPED = `${CLOUD};EntityPath=queue.1`;

function setup(secrets: Record<string, string>) {
  const created: { connectionString: string; options: GatewayOptions; gateway: FakeGateway }[] = [];
  const registry = new GatewayRegistry(
    { getConnectionString: async (id) => secrets[id] },
    (connectionString, options = {}) => {
      const gateway = new FakeGateway();
      created.push({ connectionString, options, gateway });
      return gateway;
    },
  );
  return { registry, created };
}

describe("GatewayRegistry", () => {
  /** Two lookups for one connection. Expected: one gateway created and reused. */
  it("creates one gateway per connection and reuses it", async () => {
    const { registry, created } = setup({ a: CLOUD });
    const first = await registry.get("a");
    const second = await registry.get("a");
    expect(first.service).toBe(second.service);
    expect(created).toHaveLength(1);
  });

  /** Concurrent first lookups (tree expanding two nodes at once). Expected: still a single gateway. */
  it("does not create duplicates under concurrent lookups", async () => {
    const { registry, created } = setup({ a: CLOUD });
    await Promise.all([registry.get("a"), registry.get("a")]);
    expect(created).toHaveLength(1);
  });

  /** Emulator string. Expected: management string rewritten to port 5300. Cloud: unchanged. */
  it("passes the management connection string", async () => {
    const { registry, created } = setup({ e: EMULATOR, c: CLOUD });
    await registry.get("e");
    await registry.get("c");
    expect(created[0]?.options.managementConnectionString).toContain("sb://localhost:5300");
    expect(created[1]?.options.managementConnectionString).toBe(CLOUD);
  });

  /** Entity-scoped string. Expected: entityPath exposed so the tree can explain it cannot list. */
  it("exposes the entity path of scoped strings", async () => {
    const { registry } = setup({ s: SCOPED });
    expect((await registry.get("s")).entityPath).toBe("queue.1");
  });

  /** Secret missing (removed elsewhere). Expected: clear error, no gateway created. */
  it("fails clearly when the connection no longer exists", async () => {
    const { registry, created } = setup({});
    await expect(registry.get("gone")).rejects.toThrow(/no longer exists/);
    expect(created).toHaveLength(0);
  });

  /** Disposing one connection. Expected: its gateway closed; next lookup creates a fresh one. */
  it("closes and forgets a disposed connection", async () => {
    const { registry, created } = setup({ a: CLOUD });
    await registry.get("a");
    await registry.dispose("a");
    expect(created[0]?.gateway.closed).toBe(true);
    await registry.get("a");
    expect(created).toHaveLength(2);
  });

  /** Deactivation. Expected: every gateway closed, even if one close throws. */
  it("closes all gateways on disposeAll", async () => {
    const { registry, created } = setup({ a: CLOUD, b: CLOUD });
    await registry.get("a");
    await registry.get("b");
    created[0]!.gateway.close = async () => {
      throw new Error("already closed");
    };
    await registry.disposeAll();
    expect(created[1]?.gateway.closed).toBe(true);
  });
});
