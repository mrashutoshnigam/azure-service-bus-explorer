import * as vscode from "vscode";
import {
  ServiceBusService,
  createGateway,
  describeError,
  parseConnectionString,
  toManagementConnectionString,
} from "./services";

/** Activates the extension. UI (tree view, webviews) is added in the next step. */
export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("serviceBusExplorer.testConnection", testConnection),
  );
}

export function deactivate(): void {}

/** Smoke test of the full stack: prompts for a connection string and reports what discovery finds. */
async function testConnection(): Promise<void> {
  const connectionString = await vscode.window.showInputBox({
    prompt: "Service Bus connection string",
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
  if (!connectionString) return;

  const { host } = parseConnectionString(connectionString);
  const gateway = createGateway(connectionString, {
    managementConnectionString: toManagementConnectionString(connectionString),
  });
  try {
    const namespace = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Connecting to ${host}…` },
      () => new ServiceBusService(gateway).discover(),
    );
    const subscriptions = namespace.topics.reduce((n, t) => n + t.subscriptions.length, 0);
    void vscode.window.showInformationMessage(
      `${host}: ${namespace.queues.length} queues, ${namespace.topics.length} topics, ${subscriptions} subscriptions.`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Service Bus: ${describeError(error)}`);
  } finally {
    await gateway.close();
  }
}
