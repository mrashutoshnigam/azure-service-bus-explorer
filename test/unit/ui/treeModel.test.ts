import { describe, expect, it } from "vitest";
import type { NamespaceInfo, QueueInfo, SubscriptionInfo } from "../../../src/services/model";
import {
  childrenOf,
  connectionNode,
  countsText,
  entityScopedNotice,
  errorNotice,
  namespaceChildren,
  presentNode,
  type TreeNode,
} from "../../../src/ui/treeModel";

const queue = (name: string, extra: Partial<QueueInfo> = {}): QueueInfo => ({
  name,
  status: "Active",
  requiresSession: false,
  counts: { active: 5, deadLetter: 2, scheduled: 1 },
  ...extra,
});
const sub = (topic: string, name: string): SubscriptionInfo => ({
  topic,
  name,
  requiresSession: false,
  counts: { active: 3, deadLetter: 0 },
});
const ns: NamespaceInfo = {
  queues: [queue("queue.1"), queue("queue.2")],
  topics: [{ name: "topic.1", status: "Active", subscriptions: [sub("topic.1", "subscription.1")] }],
};
const conn = connectionNode({ id: "c1", name: "Emulator", host: "localhost" });

describe("countsText", () => {
  /** Queue counts. Expected: active and dead-letter shown, scheduled only when non-zero. */
  it("formats counts", () => {
    expect(countsText({ active: 5, deadLetter: 2, scheduled: 1 })).toBe("5 active · 2 DLQ · 1 scheduled");
    expect(countsText({ active: 0, deadLetter: 0, scheduled: 0 })).toBe("0 active · 0 DLQ");
    expect(countsText({ active: 3, deadLetter: 0 })).toBe("3 active · 0 DLQ");
  });
});

describe("tree structure", () => {
  /** A discovered namespace. Expected: Queues and Topics groups with counts in the label. */
  it("groups a namespace into Queues and Topics", () => {
    const groups = namespaceChildren("c1", ns);
    expect(groups.map((g) => presentNode(g).label)).toEqual(["Queues (2)", "Topics (1)"]);
  });

  /** Expanding groups and a topic. Expected: queues, topics, then subscriptions under the topic. */
  it("expands groups and topics", () => {
    const [queues, topics] = namespaceChildren("c1", ns) as [TreeNode, TreeNode];
    expect(childrenOf(queues).map((n) => presentNode(n).label)).toEqual(["queue.1", "queue.2"]);
    const [topic] = childrenOf(topics) as [TreeNode];
    expect(childrenOf(topic).map((n) => presentNode(n).label)).toEqual(["subscription.1"]);
  });

  /** Queues and subscriptions each get a Dead-letter child carrying the DLQ count. Expected: one child with the count. */
  it("adds a Dead-letter child to queues and subscriptions", () => {
    const [queues, topics] = namespaceChildren("c1", ns) as [TreeNode, TreeNode];
    const [q] = childrenOf(queues) as [TreeNode];
    const dlq = childrenOf(q);
    expect(dlq).toEqual([{ kind: "deadLetter", connectionId: "c1", entity: { kind: "queue", queue: "queue.1" }, count: 2 }]);
    const [s] = childrenOf(childrenOf(topics)[0]!) as [TreeNode];
    expect(childrenOf(s)[0]).toMatchObject({
      kind: "deadLetter",
      entity: { kind: "subscription", topic: "topic.1", subscription: "subscription.1" },
    });
  });

  /** Empty namespace. Expected: an info notice under each empty group, not an empty expansion. */
  it("shows a notice for empty groups and topics without subscriptions", () => {
    const empty: NamespaceInfo = { queues: [], topics: [{ name: "t", status: "Active", subscriptions: [] }] };
    const [queues, topics] = namespaceChildren("c1", empty) as [TreeNode, TreeNode];
    expect(childrenOf(queues)).toEqual([{ kind: "notice", connectionId: "c1", severity: "info", message: "No queues.", retry: false }]);
    expect(presentNode(childrenOf(childrenOf(topics)[0]!)[0]!).label).toBe("No subscriptions.");
  });

  /** Leaves (dead-letter, notices). Expected: no children and not collapsible. */
  it("treats dead-letter and notice nodes as leaves", () => {
    const leaf = errorNotice("c1", new Error("x"));
    expect(childrenOf(leaf)).toEqual([]);
    expect(presentNode(leaf).collapsible).toBe(false);
  });
});

describe("presentNode", () => {
  /** Connection node. Expected: name label, host description, collapsible, 'connection' context. */
  it("presents connections", () => {
    expect(presentNode(conn)).toMatchObject({
      id: "c1",
      label: "Emulator",
      description: "localhost",
      contextValue: "connection",
      collapsible: true,
    });
  });

  /** Queue node. Expected: counts in the description, collapsible (has DLQ child), 'queue' context, unique id. */
  it("presents queues with counts", () => {
    const [queues] = namespaceChildren("c1", ns) as [TreeNode];
    const view = presentNode(childrenOf(queues)[0]!);
    expect(view).toMatchObject({
      id: JSON.stringify(["c1", "queue", "queue.1"]),
      description: "5 active · 2 DLQ · 1 scheduled",
      contextValue: "queue",
      collapsible: true,
    });
  });

  /** Disabled, session-enabled queue. Expected: status and "sessions" flagged in the description. */
  it("flags non-active status and session-enabled entities", () => {
    const [queues] = namespaceChildren("c1", { queues: [queue("q", { status: "Disabled", requiresSession: true })], topics: [] }) as [
      TreeNode,
    ];
    expect(presentNode(childrenOf(queues)[0]!).description).toBe("5 active · 2 DLQ · 1 scheduled · Disabled · sessions (not supported)");
  });

  /** Same-named entities across kinds/connections, and names containing "/". Expected: every id distinct (VS Code rejects duplicates). */
  it("produces distinct ids across connections and entity kinds", () => {
    const sameName: NamespaceInfo = {
      queues: [queue("x")],
      topics: [
        { name: "x", status: "Active", subscriptions: [sub("x", "x")] },
        { name: "a", status: "Active", subscriptions: [sub("a", "b")] },
        { name: "a/subscription/b", status: "Active", subscriptions: [sub("a/subscription/b", "c")] },
      ],
    };
    const ids = new Set<string>();
    const walk = (nodes: TreeNode[]) => nodes.forEach((n) => (ids.add(presentNode(n).id ?? "<no id>"), walk(childrenOf(n))));
    walk(namespaceChildren("c1", sameName));
    walk(namespaceChildren("c2", sameName));
    // per connection: 2 groups + queue + its DLQ + 3 topics + 3 subscriptions + their 3 DLQs = 13
    expect(ids.size).toBe(2 * 13);
  });

  /** Discovery failure. Expected: error notice using describeError text, Retry offered via 'error' context. */
  it("presents errors with retry", () => {
    const view = presentNode(errorNotice("c1", Object.assign(new Error("Unauthorized"), { statusCode: 401 })));
    expect(view.label).toMatch(/^Access denied/);
    expect(view.contextValue).toBe("error");
    expect(view.icon).toBe("error");
  });

  /** Entity-scoped connection string. Expected: info notice naming the entity, no Retry. */
  it("explains entity-scoped connection strings", () => {
    const view = presentNode(entityScopedNotice("c1", "queue.1"));
    expect(view.label).toMatch(/scoped to 'queue.1'.*cannot list/);
    expect(view.contextValue).toBe("notice");
  });
});
