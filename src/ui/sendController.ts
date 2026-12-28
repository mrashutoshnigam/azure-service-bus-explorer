import { MessageTooLargeError, PartialSendError, describeError } from "../services/errors";
import type { ServiceBusService } from "../services/service";
import type { PanelEntity } from "./entityController";
import {
  MAX_RECENT_FORMS,
  buildMessages,
  defaultSendForm,
  parseSendIn,
  previewForm,
  type SendForm,
  type SendIn,
  type SendOut,
  type SendTarget,
} from "./sendProtocol";

/** The VS Code side of a send panel, abstracted so the controller is unit-testable. */
export interface SendHost {
  /** Sends a message to the webview (dropped silently if the webview is not visible). */
  post(message: SendOut): void;
  /** Runs `task` with a progress notification titled `title`. */
  run<T>(title: string, task: () => Promise<T>): Promise<T>;
}

/**
 * Behaviour of one send panel: validates every webview message, answers live-preview requests,
 * and sends (one send at a time). The form is reported through `onFormChange` so the caller can
 * remember it per entity for the session.
 */
export class SendController {
  private readonly service: ServiceBusService;
  private readonly target: SendTarget;
  private readonly host: SendHost;
  private readonly onFormChange: (form: SendForm) => void;
  private readonly recent: SendForm[];
  private form: SendForm;
  private sending = false;

  constructor(options: {
    service: ServiceBusService;
    target: SendTarget;
    host: SendHost;
    /** Last form used for this entity in this session, if any. */
    form?: SendForm;
    onFormChange?: (form: SendForm) => void;
    /** Recently sent forms, newest first. Shared between panels and updated in place after each successful send. */
    recent?: SendForm[];
  }) {
    this.service = options.service;
    this.target = options.target;
    this.host = options.host;
    this.form = options.form ?? defaultSendForm();
    this.onFormChange = options.onFormChange ?? (() => undefined);
    this.recent = options.recent ?? [];
  }

  /** Validates and runs one webview message. Never throws: failures are posted as `sendError`. */
  async handle(raw: unknown): Promise<void> {
    let message: SendIn;
    try {
      message = parseSendIn(raw);
    } catch (error) {
      // Shown as a preview error so the webview disables Send until the form is valid again.
      this.host.post({ type: "preview", total: 0, items: [], error: describeError(error) });
      this.host.post({ type: "sendError", message: describeError(error) });
      return;
    }
    switch (message.type) {
      case "ready":
        this.host.post({ type: "init", target: this.target, form: this.form, recent: this.recent });
        this.host.post({ type: "preview", ...previewForm(this.form) });
        return;
      case "preview":
        this.remember(message.form);
        this.host.post({ type: "preview", ...previewForm(message.form) });
        return;
      case "send":
        this.remember(message.form);
        await this.send(message.form);
        return;
    }
  }

  private remember(form: SendForm): void {
    this.form = form;
    this.onFormChange(form);
  }

  /** Moves `form` to the front of the shared recent list (dropping an identical older entry) and caps it. */
  private addRecent(form: SendForm): void {
    const key = JSON.stringify(form);
    const kept = this.recent.filter((f) => JSON.stringify(f) !== key);
    this.recent.splice(0, this.recent.length, form, ...kept.slice(0, MAX_RECENT_FORMS - 1));
    this.host.post({ type: "recent", forms: this.recent });
  }

  private async send(form: SendForm): Promise<void> {
    if (this.sending) {
      this.host.post({ type: "sendError", message: "A send is already in progress. Wait for it to finish." });
      return;
    }
    this.sending = true;
    this.host.post({ type: "busy", on: true });
    try {
      // Rebuilt here (not taken from the preview): placeholders such as {{guid}} resolve fresh per send.
      const messages = buildMessages(form);
      const noun = messages.length === 1 ? "message" : "messages";
      const result = await this.host.run(`Sending ${messages.length} ${noun} to ${this.target.entityPath}…`, () =>
        this.service.send(this.target.entityPath, messages),
      );
      this.host.post({ type: "result", sent: result.sent, batches: result.batches });
      this.addRecent(form);
    } catch (error) {
      this.host.post({
        type: "sendError",
        message: describeError(error),
        ...(error instanceof PartialSendError ? { sent: error.sent, total: error.total } : {}),
        ...(error instanceof MessageTooLargeError ? { index: error.index } : {}),
      });
    } finally {
      this.sending = false;
      this.host.post({ type: "busy", on: false });
    }
  }
}

/** Where a panel's Send goes: queues and topics receive directly; a subscription sends to its topic. */
export function sendTargetFor(entity: PanelEntity): SendTarget {
  return entity.kind === "queue" ? { entityPath: entity.queue, kind: "queue" } : { entityPath: entity.topic, kind: "topic" };
}
