import { randomUUID } from "node:crypto";
import { parseConnectionString } from "../services/connectionString";

/** The subset of `vscode.SecretStorage` the store needs (lets unit tests use an in-memory fake). */
export interface SecretStorageLike {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

/** The subset of `vscode.Memento` (globalState) the store needs. */
export interface MementoLike {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** Non-secret description of a saved connection. Safe to show, persist in globalState, or log. */
export interface ConnectionInfo {
  id: string;
  name: string;
  host: string;
}

const INDEX_KEY = "serviceBusExplorer.connections";
const secretKey = (id: string) => `serviceBusExplorer.connection.${id}`;

/**
 * Named connections. The connection string lives only in SecretStorage; globalState holds the
 * non-secret index (id, name, host) so the tree can render without unlocking secrets.
 */
export class ConnectionStore {
  constructor(
    private readonly secrets: SecretStorageLike,
    private readonly state: MementoLike,
  ) {}

  /** Saved connections in insertion order. */
  list(): ConnectionInfo[] {
    return this.state.get<ConnectionInfo[]>(INDEX_KEY) ?? [];
  }

  /**
   * Validates and saves a connection. A blank name defaults to the namespace host.
   * @throws {InvalidConnectionStringError} before anything is stored.
   */
  async add(name: string, connectionString: string): Promise<ConnectionInfo> {
    const { host } = parseConnectionString(connectionString);
    const info: ConnectionInfo = { id: randomUUID(), name: name.trim() || host, host };
    // Secret first: an index entry must never point at a missing secret.
    await this.secrets.store(secretKey(info.id), connectionString);
    await this.state.update(INDEX_KEY, [...this.list(), info]);
    return info;
  }

  /**
   * Renames a connection; unknown ids are ignored.
   * @throws {Error} when `name` is blank.
   */
  async rename(id: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Connection name cannot be empty.");
    await this.state.update(
      INDEX_KEY,
      this.list().map((c) => (c.id === id ? { ...c, name: trimmed } : c)),
    );
  }

  /** Removes the index entry, then the secret. Unknown ids are ignored. */
  async remove(id: string): Promise<void> {
    await this.state.update(
      INDEX_KEY,
      this.list().filter((c) => c.id !== id),
    );
    await this.secrets.delete(secretKey(id));
  }

  /** The stored connection string, or undefined if the connection was removed. Never log the result. */
  async getConnectionString(id: string): Promise<string | undefined> {
    return this.secrets.get(secretKey(id));
  }
}
