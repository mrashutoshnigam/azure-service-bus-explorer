import {
  ServiceBusService,
  createGateway,
  parseConnectionString,
  toManagementConnectionString,
  type GatewayPort,
} from "../services";

/** A live connection: the service used by the tree and panels, plus scope info from the string. */
export interface ConnectionHandle {
  service: ServiceBusService;
  /** Set when the connection string is scoped to one entity; such strings cannot list the namespace. */
  entityPath?: string;
}

interface Entry extends ConnectionHandle {
  gateway: GatewayPort;
}

/**
 * One gateway (AMQP client + admin client) per saved connection, created on first use and shared
 * by the tree and every panel of that connection. Close via {@link dispose} / {@link disposeAll}.
 */
export class GatewayRegistry {
  private readonly entries = new Map<string, Promise<Entry>>();

  /**
   * @param store Source of connection strings (the ConnectionStore).
   * @param create Gateway factory; injectable for tests.
   */
  constructor(
    private readonly store: { getConnectionString(id: string): PromiseLike<string | undefined> },
    private readonly create: typeof createGateway = createGateway,
  ) {}

  /**
   * Returns the shared handle for a connection, creating its gateway on first use.
   * @throws {Error} when the connection no longer exists, or {@link InvalidConnectionStringError}.
   */
  get(connectionId: string): Promise<ConnectionHandle> {
    let entry = this.entries.get(connectionId);
    if (!entry) {
      entry = this.open(connectionId);
      this.entries.set(connectionId, entry);
      // A failed open must not be cached, so Retry can try again.
      const opening = entry;
      opening.catch(() => {
        if (this.entries.get(connectionId) === opening) this.entries.delete(connectionId);
      });
    }
    return entry;
  }

  /** Closes and forgets one connection's gateway (after remove, or to force a reconnect). */
  async dispose(connectionId: string): Promise<void> {
    const entry = this.entries.get(connectionId);
    this.entries.delete(connectionId);
    await closeQuietly(entry);
  }

  /** Closes every gateway; one failing close does not stop the others. */
  async disposeAll(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(entries.map(closeQuietly));
  }

  private async open(connectionId: string): Promise<Entry> {
    const connectionString = await this.store.getConnectionString(connectionId);
    if (!connectionString) throw new Error("This connection no longer exists. Refresh the explorer.");
    const { entityPath } = parseConnectionString(connectionString);
    const gateway = this.create(connectionString, {
      managementConnectionString: toManagementConnectionString(connectionString),
    });
    return { gateway, service: new ServiceBusService(gateway), entityPath };
  }
}

async function closeQuietly(entry: Promise<Entry> | undefined): Promise<void> {
  try {
    await (await entry)?.gateway.close();
  } catch {
    // Already closed or never opened: nothing to release.
  }
}
