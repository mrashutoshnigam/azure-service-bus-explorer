import { describe, expect, it } from "vitest";
import { InvalidConnectionStringError } from "../../../src/services/errors";
import { ConnectionStore, type MementoLike, type SecretStorageLike } from "../../../src/ui/connectionStore";

const KEY = "abc123+/def456ghi789=";
const CS = `Endpoint=sb://my-ns.servicebus.windows.net/;SharedAccessKeyName=Root;SharedAccessKey=${KEY}`;

class FakeSecrets implements SecretStorageLike {
  readonly map = new Map<string, string>();
  async get(key: string) {
    return this.map.get(key);
  }
  async store(key: string, value: string) {
    this.map.set(key, value);
  }
  async delete(key: string) {
    this.map.delete(key);
  }
}

class FakeMemento implements MementoLike {
  readonly map = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  async update(key: string, value: unknown) {
    this.map.set(key, value);
  }
}

function setup() {
  const secrets = new FakeSecrets();
  const state = new FakeMemento();
  return { secrets, state, store: new ConnectionStore(secrets, state) };
}

describe("ConnectionStore", () => {
  /** Fresh install. Expected: empty list. */
  it("starts empty", () => {
    expect(setup().store.list()).toEqual([]);
  });

  /** Adding a connection. Expected: secret in SecretStorage only; globalState holds id, name and host, never the key. */
  it("stores the secret separately from the non-secret index", async () => {
    const { secrets, state, store } = setup();
    const added = await store.add("Prod", CS);
    expect(added).toMatchObject({ name: "Prod", host: "my-ns.servicebus.windows.net" });
    expect(store.list()).toEqual([added]);
    expect(await store.getConnectionString(added.id)).toBe(CS);
    expect([...secrets.map.values()]).toEqual([CS]);
    expect(JSON.stringify([...state.map.values()])).not.toContain(KEY);
  });

  /** Blank name. Expected: the host is used as the name. */
  it("defaults a blank name to the host", async () => {
    const { store } = setup();
    expect((await store.add("  ", CS)).name).toBe("my-ns.servicebus.windows.net");
  });

  /** Invalid connection string. Expected: InvalidConnectionStringError and nothing stored. */
  it("rejects invalid connection strings without storing anything", async () => {
    const { secrets, store } = setup();
    await expect(store.add("x", "Endpoint=sb://h/;SharedAccessKey=k")).rejects.toBeInstanceOf(InvalidConnectionStringError);
    expect(secrets.map.size).toBe(0);
    expect(store.list()).toEqual([]);
  });

  /** Two connections with the same name. Expected: both kept with distinct ids. */
  it("allows duplicate names with distinct ids", async () => {
    const { store } = setup();
    const a = await store.add("Same", CS);
    const b = await store.add("Same", CS);
    expect(a.id).not.toBe(b.id);
    expect(store.list()).toHaveLength(2);
  });

  /** Renaming. Expected: name changes, secret untouched; blank names are rejected. */
  it("renames a connection", async () => {
    const { store } = setup();
    const added = await store.add("Old", CS);
    await store.rename(added.id, " New ");
    expect(store.list()[0]?.name).toBe("New");
    await expect(store.rename(added.id, "  ")).rejects.toThrow(/name/i);
    expect(await store.getConnectionString(added.id)).toBe(CS);
  });

  /** Removing. Expected: index entry and secret both gone; other connections kept. */
  it("removes the secret and index entry", async () => {
    const { secrets, store } = setup();
    const a = await store.add("A", CS);
    const b = await store.add("B", CS);
    await store.remove(a.id);
    expect(store.list()).toEqual([b]);
    expect(await store.getConnectionString(a.id)).toBeUndefined();
    expect(secrets.map.size).toBe(1);
  });

  /** Unknown id for rename/remove. Expected: no-op, no throw. */
  it("ignores unknown ids", async () => {
    const { store } = setup();
    await store.rename("missing", "x");
    await store.remove("missing");
    expect(store.list()).toEqual([]);
  });
});
