import { describeError } from "../services/errors";
import type { EntityCounts, NamespaceInfo, QueueInfo, SubscriptionInfo, TopicInfo } from "../services/model";
import type { EntityRef } from "../services/ports";
import type { ConnectionInfo } from "./connectionStore";

/**
 * Explorer tree nodes. Pure data (no `vscode` import) so structure and presentation are unit-tested;
 * `explorerTree.ts` only maps {@link presentNode} output onto `TreeItem`s. Nodes carry the data their
 * children need, so expanding never re-queries the broker.
 */
export type TreeNode =
  | { kind: "connection"; connectionId: string; name: string; host: string }
  | { kind: "queues"; connectionId: string; queues: QueueInfo[] }
  | { kind: "topics"; connectionId: string; topics: TopicInfo[] }
  | { kind: "queue"; connectionId: string; info: QueueInfo }
  | { kind: "topic"; connectionId: string; info: TopicInfo }
  | { kind: "subscription"; connectionId: string; info: SubscriptionInfo }
  | { kind: "deadLetter"; connectionId: string; entity: EntityRef; count: number }
  | { kind: "notice"; connectionId: string; severity: "info" | "error"; message: string; retry: boolean };

/** What the tree shows for a node. `icon` is a codicon id; `contextValue` drives menus in package.json. */
export interface NodeView {
  /** Stable id (keeps expansion state across refreshes); undefined for notices, which can repeat. */
  id?: string;
  label: string;
  description?: string;
  icon: string;
  contextValue: string;
  collapsible: boolean;
}

/** Root node for a saved connection. */
export function connectionNode(info: ConnectionInfo): TreeNode {
  return { kind: "connection", connectionId: info.id, name: info.name, host: info.host };
}

/** Children of a connection once discovery succeeded: the Queues and Topics groups. */
export function namespaceChildren(connectionId: string, ns: NamespaceInfo): TreeNode[] {
  return [
    { kind: "queues", connectionId, queues: ns.queues },
    { kind: "topics", connectionId, topics: ns.topics },
  ];
}

/** Error shown under a connection whose discovery failed; offers Retry. */
export function errorNotice(connectionId: string, error: unknown): TreeNode {
  return { kind: "notice", connectionId, severity: "error", message: describeError(error), retry: true };
}

/** Shown under a connection whose string has `EntityPath`: it cannot list the namespace. */
export function entityScopedNotice(connectionId: string, entityPath: string): TreeNode {
  return {
    kind: "notice",
    connectionId,
    severity: "info",
    message: `This connection string is scoped to '${entityPath}', so it cannot list the namespace. Add a namespace-level connection string to browse.`,
    retry: false,
  };
}

/**
 * Children of any node except a connection (whose children come from discovery).
 * Queues and subscriptions get a Dead-letter child; empty lists get an info notice.
 */
export function childrenOf(node: TreeNode): TreeNode[] {
  const { connectionId } = node;
  const info = (message: string): TreeNode[] => [{ kind: "notice", connectionId, severity: "info", message, retry: false }];
  switch (node.kind) {
    case "queues":
      return node.queues.length ? node.queues.map((info) => ({ kind: "queue", connectionId, info })) : info("No queues.");
    case "topics":
      return node.topics.length ? node.topics.map((info) => ({ kind: "topic", connectionId, info })) : info("No topics.");
    case "topic":
      return node.info.subscriptions.length
        ? node.info.subscriptions.map((info) => ({ kind: "subscription", connectionId, info }))
        : info("No subscriptions.");
    case "queue":
      return [{ kind: "deadLetter", connectionId, entity: { kind: "queue", queue: node.info.name }, count: node.info.counts.deadLetter }];
    case "subscription": {
      const entity: EntityRef = { kind: "subscription", topic: node.info.topic, subscription: node.info.name };
      return [{ kind: "deadLetter", connectionId, entity, count: node.info.counts.deadLetter }];
    }
    default:
      return [];
  }
}

/** "5 active · 2 DLQ · 1 scheduled" (scheduled only when non-zero). */
export function countsText(counts: EntityCounts): string {
  const parts = [`${counts.active} active`, `${counts.deadLetter} DLQ`];
  if (counts.scheduled) parts.push(`${counts.scheduled} scheduled`);
  return parts.join(" · ");
}

/** Maps a node to its label, description, icon, menu context and expandability. */
export function presentNode(node: TreeNode): NodeView {
  const c = node.connectionId;
  switch (node.kind) {
    case "connection":
      return { id: c, label: node.name, description: node.host, icon: "server", contextValue: "connection", collapsible: true };
    case "queues":
      return { id: key(c, "queues"), label: `Queues (${node.queues.length})`, icon: "folder", contextValue: "group", collapsible: true };
    case "topics":
      return { id: key(c, "topics"), label: `Topics (${node.topics.length})`, icon: "folder", contextValue: "group", collapsible: true };
    case "queue":
      return {
        id: key(c, "queue", node.info.name),
        label: node.info.name,
        description: entityDescription(node.info.counts, node.info.status, node.info.requiresSession),
        icon: "inbox",
        contextValue: "queue",
        collapsible: true,
      };
    case "topic":
      return {
        id: key(c, "topic", node.info.name),
        label: node.info.name,
        description: statusSuffix(`${node.info.subscriptions.length} subscriptions`, node.info.status),
        icon: "broadcast",
        contextValue: "topic",
        collapsible: true,
      };
    case "subscription":
      return {
        id: key(c, "subscription", node.info.topic, node.info.name),
        label: node.info.name,
        description: entityDescription(node.info.counts, "Active", node.info.requiresSession),
        icon: "mail",
        contextValue: "subscription",
        collapsible: true,
      };
    case "deadLetter": {
      const e = node.entity;
      const entityKey = e.kind === "queue" ? ["queue", e.queue] : ["subscription", e.topic, e.subscription];
      return {
        id: key(c, ...entityKey, "$deadletter"),
        label: "Dead-letter",
        description: String(node.count),
        icon: "warning",
        contextValue: "deadLetter",
        collapsible: false,
      };
    }
    case "notice":
      return {
        label: node.message,
        icon: node.severity,
        contextValue: node.retry ? "error" : "notice",
        collapsible: false,
      };
  }
}

/** Collision-free id: entity names may contain "/", so join with JSON rather than a separator. */
function key(...parts: string[]): string {
  return JSON.stringify(parts);
}

function entityDescription(counts: EntityCounts, status: string, requiresSession: boolean): string {
  const text = statusSuffix(countsText(counts), status);
  return requiresSession ? `${text} · sessions (not supported)` : text;
}

function statusSuffix(text: string, status: string): string {
  return status === "Active" ? text : `${text} · ${status}`;
}
