import * as vscode from "vscode";
import type { GatewayRegistry } from "./gatewayRegistry";
import { SendController, type SendHost } from "./sendController";
import type { SendForm, SendOut, SendTarget } from "./sendProtocol";
import { createNonce, webviewHtml } from "./webviewHtml";

/**
 * Opens and tracks send panels: one per (connection, queue/topic), reused when already open.
 * Remembers the last form per target in memory for the session (lost on reload by design).
 */
export class SendPanels implements vscode.Disposable {
  private readonly open = new Map<string, vscode.WebviewPanel>();
  private readonly forms = new Map<string, SendForm>();
  /** Recently sent forms, newest first, shared by every send panel for the session. */
  private readonly recent: SendForm[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly gateways: GatewayRegistry,
  ) {}

  /** Shows the send panel for `target` on `connectionId`, creating it if needed. */
  async show(connectionId: string, target: SendTarget, connectionName: string): Promise<void> {
    const key = JSON.stringify([connectionId, target.entityPath]);
    const existing = this.open.get(key);
    if (existing) {
      existing.reveal();
      return;
    }

    const { service } = await this.gateways.get(connectionId);
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
    const title = `Send: ${target.entityPath}`;
    const panel = vscode.window.createWebviewPanel("serviceBusExplorer.send", title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: false,
      localResourceRoots: [webviewRoot],
    });
    panel.iconPath = new vscode.ThemeIcon("send");
    this.open.set(key, panel);

    const controller = new SendController({
      service,
      target,
      host: new PanelHost(panel),
      form: this.forms.get(key),
      onFormChange: (form) => this.forms.set(key, form),
      recent: this.recent,
    });
    panel.webview.html = webviewHtml({
      title: `${title} (${connectionName})`,
      cspSource: panel.webview.cspSource,
      nonce: createNonce(),
      scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "send.js")).toString(),
      styleUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "send.css")).toString(),
    });
    panel.webview.onDidReceiveMessage((message: unknown) => void controller.handle(message));
    panel.onDidDispose(() => this.open.delete(key));
  }

  /** Closes a connection's send panels and forgets their remembered forms (e.g. when it is removed). */
  closeConnection(connectionId: string): void {
    for (const [key, panel] of this.open) {
      if ((JSON.parse(key) as [string])[0] === connectionId) panel.dispose();
    }
    for (const key of this.forms.keys()) {
      if ((JSON.parse(key) as [string])[0] === connectionId) this.forms.delete(key);
    }
  }

  dispose(): void {
    for (const panel of [...this.open.values()]) panel.dispose();
  }
}

/** {@link SendHost} backed by a webview panel and a progress notification. */
class PanelHost implements SendHost {
  constructor(private readonly panel: vscode.WebviewPanel) {}

  post(message: SendOut): void {
    // Rejected while the webview is hidden; the webview re-requests state on `ready`.
    void this.panel.webview.postMessage(message).then(undefined, () => undefined);
  }

  run<T>(title: string, task: () => Promise<T>): Promise<T> {
    return Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task));
  }
}
