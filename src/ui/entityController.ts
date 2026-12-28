import { describeError } from "../services/errors";
import type { NamespaceInfo, QueueInfo, ReceivedMessage, SubscriptionInfo, TopicInfo } from "../services/model";
import type { EntityRef, ReceiveTarget } from "../services/ports";
import type { ReceiveSession, ServiceBusService } from "../services/service";
import {
  PEEK_PAGE_SIZE,
  parseEntityIn,
  toMessageDto,
  type EntityHeaderDto,
  type EntityIn,
  type EntityOut,
  type FailureDto,
  type MessageDto,
  type SettleAction,
  type ViewMode,
} from "./protocol";
import type { TreeNode } from "./treeModel";

/** What an entity panel shows: a receivable entity, or a topic (header only). */
export type PanelEntity = EntityRef | { kind: "topic"; topic: string };

/** The VS Code side of a panel, abstracted so the controller is unit-testable. */
export interface EntityHost {
  /** Sends a message to the webview (dropped silently if the webview is not visible). */
  post(message: EntityOut): void;
  /** Modal confirmation; resolves true only if the user chose `action`. */
  confirm(message: string, action: string): Promise<boolean>;
  /** Asks for dead-letter reason/description; undefined when dismissed. */
  promptDeadLetter(): Promise<{ reason?: string; description?: string } | undefined>;
  /** Runs `task` with progress UI; a cancellable run shows a Cancel button wired to `signal`. */
  run<T>(title: string, task: (signal: AbortSignal) => Promise<T>, cancellable?: boolean): Promise<T>;
  /** Opens the send panel for this entity (a subscription sends to its topic). */
  openSend(): void;
}

/** How long one Receive click waits for messages to arrive. */
export const RECEIVE_WAIT_MS = 5_000;

/**
 * State and behaviour of one entity panel: peek paging, the peek-lock receive session, settlement
 * and DLQ resubmit. Every webview message is validated, and operations run one at a time.
 * The host-side message cache lets a hidden webview (retainContextWhenHidden: false) be rebuilt on
 * `ready` without touching the broker.
 */
export class EntityController {
  private readonly service: ServiceBusService;
  private readonly entity: PanelEntity;
  private readonly host: EntityHost;
  private header?: EntityHeaderDto;
  private deadLetter: boolean;
  private mode: ViewMode = "peek";
  private peeked: MessageDto[] = [];
  private nextSequenceNumber?: bigint;
  private hasMore = false;
  private loaded = false;
  private session?: ReceiveSession;
  /** Messages locked by {@link session}, by sequence number, in arrival order. */
  private readonly locked = new Map<string, { message: ReceivedMessage; dto: MessageDto }>();
  private busy = false;

  constructor(options: {
    service: ServiceBusService;
    entity: PanelEntity;
    deadLetter: boolean;
    /** Known header (from the tree); loaded via discovery on first `ready` when absent. */
    header?: EntityHeaderDto;
    host: EntityHost;
  }) {
    this.service = options.service;
    this.entity = options.entity;
    this.deadLetter = options.deadLetter;
    this.header = options.header;
    this.host = options.host;
  }

  /** Whether the panel currently shows the dead-letter queue (used when reusing an open panel). */
  get showingDeadLetter(): boolean {
    return this.deadLetter;
  }

  /** Whether a receive session holds locks (the panel should not silently switch views). */
  get holdsLocks(): boolean {
    return this.locked.size > 0;
  }

  /** Validates and runs one webview message. Never throws: failures are posted as `error`. */
  async handle(raw: unknown): Promise<void> {
    let message: EntityIn;
    try {
      message = parseEntityIn(raw);
    } catch (error) {
      this.host.post({ type: "error", message: describeError(error) });
      return;
    }
    if (message.type === "openSend") {
      // Opens another panel; touches none of this panel's state, so it is allowed while busy.
      this.host.openSend();
      return;
    }
    if (this.busy) {
      this.host.post({ type: "error", message: "Another operation is in progress. Wait for it to finish." });
      return;
    }
    this.busy = true;
    this.host.post({ type: "busy", on: true });
    try {
      await this.dispatch(message);
    } catch (error) {
      this.host.post({ type: "error", message: describeError(error) });
    } finally {
      this.busy = false;
      this.host.post({ type: "busy", on: false });
    }
  }

  /** Closes the receive session. Returns how many locks were released, so the caller can say so. */
  async dispose(): Promise<number> {
    return this.closeSession();
  }

  private async dispatch(message: EntityIn): Promise<void> {
    switch (message.type) {
      case "ready":
        if (!this.header) await this.loadHeader();
        this.postState();
        if (this.mode === "receive") this.postLocked();
        else if (this.canPeek && !this.loaded) await this.loadPage();
        else this.postPeeked(true);
        return;
      case "refresh":
        await this.loadHeader();
        this.postState();
        if (this.mode === "peek" && this.canPeek) await this.loadPage();
        return;
      case "loadMore":
        this.requireMode("peek");
        if (this.hasMore) await this.loadPage(this.nextSequenceNumber);
        return;
      case "setView":
        return this.setView(message.deadLetter, message.mode);
      case "receive":
        return this.receive(message.max);
      case "settle":
        return this.settle(message.action, message.seq);
      case "resubmit":
        return this.resubmit(message.seq, message.regenerateMessageId);
    }
  }

  private get canPeek(): boolean {
    return this.entity.kind !== "topic" && !this.header?.requiresSession;
  }

  private get target(): ReceiveTarget {
    if (this.entity.kind === "topic") throw new Error("Topics do not hold messages.");
    return { entity: this.entity, deadLetter: this.deadLetter };
  }

  private async loadHeader(): Promise<void> {
    const namespace = await this.host.run("Loading entity…", (signal) => this.service.discover(signal));
    this.header = headerFor(this.entity, namespace);
  }

  private postState(): void {
    if (!this.header) return;
    const notice =
      this.entity.kind === "topic"
        ? "Topics don't store messages. Open one of its subscriptions to peek or receive."
        : this.header.requiresSession
          ? "Session-enabled entities aren't supported in this version, so messages can't be peeked or received here."
          : undefined;
    this.host.post({
      type: "state",
      header: this.header,
      deadLetter: this.deadLetter,
      mode: this.mode,
      canPeek: this.canPeek,
      ...(notice ? { notice } : {}),
    });
  }

  private async loadPage(fromSequenceNumber?: bigint): Promise<void> {
    const target = this.target;
    const page = await this.host.run("Peeking messages…", (signal) =>
      this.service.peekPage(target, { pageSize: PEEK_PAGE_SIZE, fromSequenceNumber, signal }),
    );
    const items = page.messages.map(toMessageDto);
    const replace = fromSequenceNumber === undefined;
    this.peeked = replace ? items : [...this.peeked, ...items];
    this.nextSequenceNumber = page.nextSequenceNumber;
    this.hasMore = page.messages.length === PEEK_PAGE_SIZE;
    this.loaded = true;
    this.host.post({ type: "messages", replace, items, hasMore: this.hasMore });
  }

  private postPeeked(replace: boolean): void {
    this.host.post({ type: "messages", replace, items: this.peeked, hasMore: this.hasMore });
  }

  private postLocked(): void {
    this.host.post({ type: "messages", replace: true, items: [...this.locked.values()].map((l) => l.dto), hasMore: false });
  }

  private async setView(deadLetter: boolean, mode: ViewMode): Promise<void> {
    if (!this.canPeek) {
      this.postState(); // header-only panels stay in peek mode
      return;
    }
    if (deadLetter === this.deadLetter && mode === this.mode) {
      this.postState();
      return;
    }
    const released = await this.closeSession();
    this.deadLetter = deadLetter;
    this.mode = mode;
    this.postState();
    if (released > 0) {
      this.host.post({
        type: "report",
        text: `Receive session closed: ${released} locks released. Those messages are available again and keep their increased delivery count.`,
        failures: [],
      });
    }
    if (mode === "peek") await this.loadPage();
    else this.postLocked();
  }

  private async receive(max: number): Promise<void> {
    this.requireMode("receive");
    this.session ??= this.service.openReceiveSession(this.target);
    const session = this.session;
    const messages = await this.host.run(
      `Receiving up to ${max} messages…`,
      (signal) => session.receive(max, RECEIVE_WAIT_MS, signal),
      true,
    );
    const items = messages.map((message) => {
      const dto = toMessageDto(message);
      this.locked.set(dto.seq, { message, dto });
      return dto;
    });
    this.host.post({ type: "messages", replace: false, items, hasMore: false });
    if (items.length === 0) {
      this.host.post({ type: "report", text: `No messages available (waited ${RECEIVE_WAIT_MS / 1000}s).`, failures: [] });
    }
  }

  private async settle(action: SettleAction, seqs: string[]): Promise<void> {
    this.requireMode("receive");
    const n = seqs.length;
    let reason: { reason?: string; description?: string } = {};
    if (action === "complete") {
      const where = this.deadLetter ? "dead-letter queue" : "entity";
      if (!(await this.host.confirm(`Complete ${n} message(s)? They are removed from the ${where} permanently.`, "Complete"))) return;
    } else if (action === "deadLetter") {
      const answer = await this.host.promptDeadLetter();
      if (!answer) return;
      reason = answer;
      if (!(await this.host.confirm(`Dead-letter ${n} message(s)?`, "Dead-letter"))) return;
    }

    const session = this.session;
    const removed: string[] = [];
    const failures: FailureDto[] = [];
    await this.host.run(`${VERBS[action].progress} ${n} message(s)…`, async () => {
      for (const seq of seqs) {
        const entry = this.locked.get(seq);
        if (!entry || !session) {
          failures.push({ seq, error: NOT_LOCKED });
          continue;
        }
        try {
          if (action === "complete") await session.complete(entry.message);
          else if (action === "abandon") await session.abandon(entry.message);
          else await session.deadLetter(entry.message, reason.reason, reason.description);
          this.locked.delete(seq);
          removed.push(seq);
        } catch (error) {
          failures.push({ seq, messageId: entry.dto.messageId, error: describeError(error) });
        }
      }
    });
    if (removed.length) this.host.post({ type: "removed", seq: removed });
    this.host.post({ type: "report", text: `${VERBS[action].done} ${removed.length} of ${n} message(s).`, failures });
  }

  private async resubmit(seqs: string[], regenerateMessageId: boolean): Promise<void> {
    this.requireMode("receive");
    if (!this.deadLetter) throw new Error("Resubmit is only available in the dead-letter queue.");
    const session = this.session;
    const failures: FailureDto[] = [];
    const found: { seq: string; message: ReceivedMessage }[] = [];
    for (const seq of seqs) {
      const entry = this.locked.get(seq);
      if (entry && session) found.push({ seq, message: entry.message });
      else failures.push({ seq, error: NOT_LOCKED });
    }

    let acknowledgeFanOut = false;
    if (this.entity.kind === "subscription" && found.length) {
      const { topic, subscription } = this.entity;
      acknowledgeFanOut = await this.host.confirm(
        `Resubmitting publishes to topic '${topic}'. Every subscription whose rules match receives a copy, not only '${subscription}'.`,
        "Resubmit to topic",
      );
      if (!acknowledgeFanOut) return;
    }

    let resubmitted = 0;
    if (session && found.length) {
      const result = await this.host.run(`Resubmitting ${found.length} message(s)…`, () =>
        session.resubmit(
          found.map((f) => f.message),
          { acknowledgeFanOut, regenerateMessageId },
        ),
      );
      resubmitted = result.resubmitted;
      failures.push(
        ...result.failures.map((f) => ({
          seq: f.sequenceNumber?.toString(),
          messageId: f.messageId === undefined ? undefined : String(f.messageId),
          error: f.error,
        })),
      );
      // Each original was completed (resubmitted) or abandoned (send failed): no longer locked here.
      for (const { seq } of found) this.locked.delete(seq);
      this.host.post({ type: "removed", seq: found.map((f) => f.seq) });
    }
    this.host.post({ type: "report", text: `Resubmitted ${resubmitted} of ${seqs.length} message(s).`, failures });
  }

  private requireMode(mode: ViewMode): void {
    if (this.mode !== mode) {
      throw new Error(mode === "receive" ? "Switch to Receive mode first." : "Switch to Peek mode first.");
    }
  }

  private async closeSession(): Promise<number> {
    const released = this.locked.size;
    const session = this.session;
    this.session = undefined;
    this.locked.clear();
    try {
      await session?.close();
    } catch {
      // The link is already gone; its locks are released either way.
    }
    return released;
  }
}

const NOT_LOCKED = "Not locked in this session (already settled, or the session was closed).";

const VERBS: Record<SettleAction, { progress: string; done: string }> = {
  complete: { progress: "Completing", done: "Completed" },
  abandon: { progress: "Abandoning", done: "Abandoned" },
  deadLetter: { progress: "Dead-lettering", done: "Dead-lettered" },
};

/** Header for a queue from discovery or the tree. */
export function queueHeader(info: QueueInfo): EntityHeaderDto {
  return { kind: "queue", title: info.name, status: info.status, requiresSession: info.requiresSession, counts: info.counts };
}

/** Header for a subscription; subscriptions report no status of their own. */
export function subscriptionHeader(info: SubscriptionInfo): EntityHeaderDto {
  return {
    kind: "subscription",
    title: `${info.topic}/${info.name}`,
    status: "Active",
    requiresSession: info.requiresSession,
    counts: info.counts,
  };
}

/** Header for a topic (no message counts; topics hold no messages). */
export function topicHeader(info: TopicInfo): EntityHeaderDto {
  return { kind: "topic", title: info.name, status: info.status, requiresSession: false, subscriptionCount: info.subscriptions.length };
}

/**
 * Finds the entity in a discovery result.
 * @throws {Error} when it no longer exists.
 */
export function headerFor(entity: PanelEntity, namespace: NamespaceInfo): EntityHeaderDto {
  const notFound = (name: string) => new Error(`Entity '${name}' not found. It may have been deleted; refresh the explorer.`);
  switch (entity.kind) {
    case "queue": {
      const queue = namespace.queues.find((q) => q.name === entity.queue);
      if (!queue) throw notFound(entity.queue);
      return queueHeader(queue);
    }
    case "topic": {
      const topic = namespace.topics.find((t) => t.name === entity.topic);
      if (!topic) throw notFound(entity.topic);
      return topicHeader(topic);
    }
    case "subscription": {
      const sub = namespace.topics.find((t) => t.name === entity.topic)?.subscriptions.find((s) => s.name === entity.subscription);
      if (!sub) throw notFound(`${entity.topic}/${entity.subscription}`);
      return subscriptionHeader(sub);
    }
  }
}

/** What opening a tree node shows: which connection, entity and queue, and a header when known. */
export interface PanelTarget {
  connectionId: string;
  entity: PanelEntity;
  deadLetter: boolean;
  header?: EntityHeaderDto;
}

/** Maps a tree node to the panel it opens; undefined for nodes that are not entities. */
export function panelTargetFor(node: TreeNode): PanelTarget | undefined {
  const connectionId = node.connectionId;
  switch (node.kind) {
    case "queue":
      return { connectionId, entity: { kind: "queue", queue: node.info.name }, deadLetter: false, header: queueHeader(node.info) };
    case "topic":
      return { connectionId, entity: { kind: "topic", topic: node.info.name }, deadLetter: false, header: topicHeader(node.info) };
    case "subscription":
      return {
        connectionId,
        entity: { kind: "subscription", topic: node.info.topic, subscription: node.info.name },
        deadLetter: false,
        header: subscriptionHeader(node.info),
      };
    case "deadLetter":
      return { connectionId, entity: node.entity, deadLetter: true };
    default:
      return undefined;
  }
}
