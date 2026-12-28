import * as vscode from "vscode";
import { EntityController, type EntityHost, type PanelTarget } from "./entityController";
import type { GatewayRegistry } from "./gatewayRegistry";
import type { EntityOut } from "./protocol";
import { createNonce, webviewHtml } from "./webviewHtml";

/**
 * Opens and tracks entity panels: one per (connection, entity), reused when already open. The
 * VS Code glue lives here; behaviour lives in {@link EntityController}.
 */
export class EntityPanels implements vscode.Disposable {
  private readonly open = new Map<string, { panel: vscode.WebviewPanel; controller: EntityController }>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly gateways: GatewayRegistry,
    /** Opens the send panel for an entity (wired to SendPanels by the extension). */
    private readonly openSend: (connectionId: string, entity: PanelTarget["entity"], connectionName: string) => void,
  ) {}

  /** Shows the panel for `target`, creating it if needed. */
  async show(target: PanelTarget, connectionName: string): Promise<void> {
    const key = JSON.stringify([target.connectionId, target.entity]);
    const existing = this.open.get(key);
    if (existing) {
      existing.panel.reveal();
      // Opening the DLQ node of an open queue panel switches its view, unless that would drop locks.
      if (existing.controller.showingDeadLetter !== target.deadLetter && !existing.controller.holdsLocks) {
        await existing.controller.handle({ type: "setView", deadLetter: target.deadLetter, mode: "peek" });
      }
      return;
    }

    const { service } = await this.gateways.get(target.connectionId);
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
    const panel = vscode.window.createWebviewPanel("serviceBusExplorer.entity", panelTitle(target), vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: false,
      localResourceRoots: [webviewRoot],
    });
    panel.iconPath = new vscode.ThemeIcon(target.entity.kind === "topic" ? "broadcast" : target.entity.kind === "queue" ? "inbox" : "mail");

    const controller = new EntityController({
      service,
      entity: target.entity,
      deadLetter: target.deadLetter,
      header: target.header,
      host: new PanelHost(panel, () => this.openSend(target.connectionId, target.entity, connectionName)),
    });
    this.open.set(key, { panel, controller });

    const nonce = createNonce();
    panel.webview.html = webviewHtml({
      title: `${panelTitle(target)} (${connectionName})`,
      cspSource: panel.webview.cspSource,
      nonce,
      scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "entity.js")).toString(),
      styleUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "entity.css")).toString(),
    });
    panel.webview.onDidReceiveMessage((message: unknown) => void controller.handle(message));
    panel.onDidDispose(async () => {
      this.open.delete(key);
      const released = await controller.dispose();
      if (released > 0) {
        void vscode.window.showInformationMessage(
          `${panelTitle(target)}: panel closed, ${released} message lock(s) released. Those messages are available again.`,
        );
      }
    });
  }

  /** Closes every panel of one connection (e.g. when the connection is removed). */
  closeConnection(connectionId: string): void {
    for (const [key, { panel }] of this.open) {
      if ((JSON.parse(key) as [string])[0] === connectionId) panel.dispose();
    }
  }

  /** Closes all panels; each closes its receive session. */
  dispose(): void {
    for (const { panel } of [...this.open.values()]) panel.dispose();
  }
}

function panelTitle(target: PanelTarget): string {
  const e = target.entity;
  const name = e.kind === "queue" ? e.queue : e.kind === "topic" ? e.topic : `${e.topic}/${e.subscription}`;
  return target.deadLetter ? `${name} (DLQ)` : name;
}

/** {@link EntityHost} backed by a webview panel and VS Code dialogs. */
class PanelHost implements EntityHost {
  constructor(
    private readonly panel: vscode.WebviewPanel,
    readonly openSend: () => void,
  ) {}

  post(message: EntityOut): void {
    // Rejected while the webview is hidden; the webview re-requests everything on `ready`.
    void this.panel.webview.postMessage(message).then(undefined, () => undefined);
  }

  async confirm(message: string, action: string): Promise<boolean> {
    return (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action;
  }

  async promptDeadLetter(): Promise<{ reason?: string; description?: string } | undefined> {
    const reason = await vscode.window.showInputBox({
      title: "Dead-letter (1/2)",
      prompt: "Dead-letter reason (optional). Press Escape to cancel.",
      value: "ManualDeadLetter",
    });
    if (reason === undefined) return undefined;
    const description = await vscode.window.showInputBox({ title: "Dead-letter (2/2)", prompt: "Error description (optional)" });
    if (description === undefined) return undefined;
    return { reason: reason.trim() || undefined, description: description.trim() || undefined };
  }

  run<T>(title: string, task: (signal: AbortSignal) => Promise<T>, cancellable = false): Promise<T> {
    return Promise.resolve(
      vscode.window.withProgress(
        { location: cancellable ? vscode.ProgressLocation.Notification : vscode.ProgressLocation.Window, title, cancellable },
        (_progress, token) => {
          const abort = new AbortController();
          const subscription = token.onCancellationRequested(() => abort.abort());
          return task(abort.signal).finally(() => subscription.dispose());
        },
      ),
    );
  }
}
