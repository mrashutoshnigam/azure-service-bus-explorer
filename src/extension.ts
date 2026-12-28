import * as vscode from "vscode";
import { describeError, parseConnectionString } from "./services";
import { ConnectionStore } from "./ui/connectionStore";
import { panelTargetFor } from "./ui/entityController";
import { EntityPanels } from "./ui/entityPanel";
import { ExplorerTree } from "./ui/explorerTree";
import { GatewayRegistry } from "./ui/gatewayRegistry";
import { sendTargetFor } from "./ui/sendController";
import { SendPanels } from "./ui/sendPanel";
import type { TreeNode } from "./ui/treeModel";

let gateways: GatewayRegistry | undefined;

/** Wires the connection store, gateway registry, explorer tree and commands. */
export function activate(context: vscode.ExtensionContext): void {
  const store = new ConnectionStore(context.secrets, context.globalState);
  gateways = new GatewayRegistry(store);
  const registry = gateways;
  const tree = new ExplorerTree(store, registry);
  const sendPanels = new SendPanels(context.extensionUri, registry);
  const showSend = (connectionId: string, entity: Parameters<typeof sendTargetFor>[0], name: string) =>
    sendPanels.show(connectionId, sendTargetFor(entity), name).catch((error: unknown) => {
      void vscode.window.showErrorMessage(describeError(error));
    });
  const panels = new EntityPanels(context.extensionUri, registry, (id, entity, name) => void showSend(id, entity, name));
  const connectionName = (id: string) => store.list().find((c) => c.id === id)?.name ?? "";

  const command = (id: string, run: (node?: TreeNode) => Promise<void> | void) =>
    vscode.commands.registerCommand(`serviceBusExplorer.${id}`, async (node?: TreeNode) => {
      try {
        await run(node);
      } catch (error) {
        void vscode.window.showErrorMessage(describeError(error));
      }
    });

  context.subscriptions.push(
    tree,
    panels,
    sendPanels,
    vscode.window.createTreeView("serviceBusExplorer.view", { treeDataProvider: tree, showCollapseAll: true }),
    command("addConnection", async () => {
      const info = await addConnection(store);
      if (info) tree.refresh();
    }),
    command("removeConnection", async (node) => {
      const target = await pickConnection(store, node, "Remove which connection?");
      if (!target) return;
      const confirmed = await vscode.window.showWarningMessage(
        `Remove connection '${target.name}'? Its stored connection string is deleted.`,
        { modal: true },
        "Remove",
      );
      if (confirmed !== "Remove") return;
      panels.closeConnection(target.id);
      sendPanels.closeConnection(target.id);
      await registry.dispose(target.id);
      await store.remove(target.id);
      tree.refresh();
    }),
    command("renameConnection", async (node) => {
      const target = await pickConnection(store, node, "Rename which connection?");
      if (!target) return;
      const name = await vscode.window.showInputBox({
        prompt: "New display name",
        value: target.name,
        validateInput: (value) => (value.trim() ? undefined : "Name cannot be empty."),
      });
      if (name === undefined) return;
      await store.rename(target.id, name);
      tree.refresh(target.id);
    }),
    command("open", async (node) => {
      const target = node && panelTargetFor(node);
      if (!target) return;
      await panels.show(target, connectionName(target.connectionId));
    }),
    command("sendMessage", async (node) => {
      const target = node && panelTargetFor(node);
      // Queues and topics only: sending "to a subscription" would really fan out through its topic.
      if (!target || target.deadLetter || target.entity.kind === "subscription") return;
      await showSend(target.connectionId, target.entity, connectionName(target.connectionId));
    }),
    command("refresh", async (node) => {
      if (node) {
        // A fresh gateway on Retry: the old one may hold a broken AMQP link.
        if (node.kind === "connection" || node.kind === "notice") await registry.dispose(node.connectionId);
        tree.refresh(node.connectionId);
      } else {
        await registry.disposeAll();
        tree.refresh();
      }
    }),
  );
}

/** Closes every gateway (AMQP connections and admin clients). */
export async function deactivate(): Promise<void> {
  await gateways?.disposeAll();
  gateways = undefined;
}

/** Prompts for a connection string (masked input) and a display name, then saves both. */
async function addConnection(store: ConnectionStore) {
  const connectionString = await vscode.window.showInputBox({
    title: "Add Service Bus Connection (1/2)",
    prompt: "Connection string (stored in VS Code SecretStorage). Needs a Manage key to list entities.",
    password: true,
    ignoreFocusOut: true,
    validateInput: (value) => {
      try {
        parseConnectionString(value);
        return undefined;
      } catch (error) {
        return describeError(error);
      }
    },
  });
  if (!connectionString) return undefined;
  const { host } = parseConnectionString(connectionString);
  const name = await vscode.window.showInputBox({
    title: "Add Service Bus Connection (2/2)",
    prompt: "Display name",
    value: host,
    ignoreFocusOut: true,
  });
  if (name === undefined) return undefined;
  return store.add(name, connectionString);
}

/** The connection a command targets: the clicked tree node, or a quick-pick when run from the palette. */
async function pickConnection(store: ConnectionStore, node: TreeNode | undefined, placeHolder: string) {
  const connections = store.list();
  if (node) return connections.find((c) => c.id === node.connectionId);
  if (connections.length === 0) {
    void vscode.window.showInformationMessage("No saved connections.");
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    connections.map((c) => ({ label: c.name, description: c.host, id: c.id })),
    { placeHolder },
  );
  return picked && connections.find((c) => c.id === picked.id);
}
