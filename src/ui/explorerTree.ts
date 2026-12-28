import * as vscode from "vscode";
import type { ConnectionStore } from "./connectionStore";
import type { GatewayRegistry } from "./gatewayRegistry";
import {
  childrenOf,
  connectionNode,
  entityScopedNotice,
  errorNotice,
  namespaceChildren,
  presentNode,
  type TreeNode,
} from "./treeModel";

/**
 * Tree data provider for the Service Bus view. Discovery runs lazily when a connection is first
 * expanded (with a progress spinner on the view) and is cached until Refresh or Retry.
 */
export class ExplorerTree implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  /** Discovery results per connection id; cleared by refresh. */
  private readonly cache = new Map<string, Thenable<TreeNode[]>>();

  constructor(
    private readonly store: ConnectionStore,
    private readonly gateways: GatewayRegistry,
  ) {}

  /** Re-discovers one connection, or reloads everything when no id is given. */
  refresh(connectionId?: string): void {
    if (connectionId) this.cache.delete(connectionId);
    else this.cache.clear();
    this.changed.fire(undefined);
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    const view = presentNode(node);
    const item = new vscode.TreeItem(
      view.label,
      view.collapsible ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    );
    item.id = view.id;
    item.description = view.description;
    item.contextValue = view.contextValue;
    item.iconPath =
      view.icon === "error"
        ? new vscode.ThemeIcon("error", new vscode.ThemeColor("errorForeground"))
        : new vscode.ThemeIcon(view.icon);
    if (node.kind === "notice") item.tooltip = node.message;
    if (node.kind === "queue" || node.kind === "subscription" || node.kind === "deadLetter") {
      item.command = { command: "serviceBusExplorer.open", title: "Open", arguments: [node] };
    }
    if (node.kind === "notice" && node.retry) {
      item.command = { command: "serviceBusExplorer.refresh", title: "Retry", arguments: [node] };
    }
    return item;
  }

  getChildren(node?: TreeNode): vscode.ProviderResult<TreeNode[]> {
    if (!node) return this.store.list().map(connectionNode);
    if (node.kind === "connection") return this.discover(node.connectionId);
    return childrenOf(node);
  }

  dispose(): void {
    this.changed.dispose();
  }

  private discover(connectionId: string): Thenable<TreeNode[]> {
    let result = this.cache.get(connectionId);
    if (!result) {
      result = vscode.window.withProgress({ location: { viewId: "serviceBusExplorer.view" } }, () =>
        this.load(connectionId),
      );
      this.cache.set(connectionId, result);
    }
    return result;
  }

  /** Never rejects: failures become an error node with Retry, so the tree never shows a blank. */
  private async load(connectionId: string): Promise<TreeNode[]> {
    try {
      const { service, entityPath } = await this.gateways.get(connectionId);
      if (entityPath) return [entityScopedNotice(connectionId, entityPath)];
      return namespaceChildren(connectionId, await service.discover());
    } catch (error) {
      // A failed discovery must not stick: the next expand or Retry tries again.
      this.cache.delete(connectionId);
      return [errorNotice(connectionId, error)];
    }
  }
}
