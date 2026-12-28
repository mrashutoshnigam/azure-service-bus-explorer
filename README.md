# Azure Service Bus Lens (VS Code extension)

Browse an Azure Service Bus namespace from VS Code: see queues, topics and subscriptions with message counts, peek and receive messages, complete / abandon / dead-letter them, resubmit from the dead-letter queue, and send single or batched messages with `{{placeholders}}`.

This is an independent project, not affiliated with or endorsed by Microsoft.

## Install

Install [Azure Service Bus Lens](https://marketplace.visualstudio.com/items?itemName=mrashutoshnigam.azure-service-bus-lens) from the VS Code Marketplace, or run:

```bash
code --install-extension mrashutoshnigam.azure-service-bus-lens
```

## Use

1. Click the **Azure Service Bus Lens** icon in the activity bar, then **Add Connection** and paste a connection string. It is stored only in VS Code's secret storage and is never shown or logged.
2. Expand the connection to list **Queues** and **Topics**. Listing needs a key with **Manage** rights; Send/Listen keys can message but not list. A connection string with `EntityPath` is scoped to one entity and cannot list the namespace.
3. Click a queue, subscription or **Dead-letter** node to open it in a panel.

### Entity panel
- **Peek** (default) reads messages without changing them. Select a row to see the body, system and application properties, and the dead-letter reason.
- **Receive** locks messages (peek-lock) and **increments their delivery count**; messages over the max delivery count are dead-lettered by the broker. Each message shows its lock countdown. Locks last about a minute and are **not renewed**. Closing the panel or switching back to Peek releases them.
- **Complete** and **Dead-letter** ask for confirmation. **Resubmit** appears only on a dead-letter queue in Receive mode. Resubmitting from a *subscription's* DLQ republishes to the topic, so every matching subscription receives a copy; you are asked to confirm that. Tick **New message id** if the entity uses duplicate detection, or the copy may be silently dropped.

### Send panel
Right-click a queue or topic → **Send Message**, or use **Send…** in an entity panel. Modes: single message, repeat a template N times, or a JSON array (each item overrides the form). A live preview shows the first two resolved messages.

| Placeholder | Value |
|---|---|
| `{{guid}}` | new GUID per occurrence |
| `{{id}}` | single: random 1..2147483647; batch: start id + index |
| `{{index}}` | 0-based position in the batch |
| `{{now}}` | current UTC time, ISO-8601 |
| `{{random(min,max)}}` | random integer, inclusive |

`{{id}}` unquoted in JSON gives a number, quoted gives a string.

## Local emulator

```bash
export ACCEPT_EULA=Y MSSQL_SA_PASSWORD='<strong password>'
docker compose -f docker-compose.emulator.yml up -d
```
Connection string: `Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;`

Entities come from `emulator/Config.json` (`queue.1`, `topic.1/subscription.1`) and are reset to it on restart. The emulator serves messaging on port 5672 and its management API on 5300; the extension adds the port for you. Microsoft officially supports the emulator's management API only from .NET, so listing entities against the emulator may not work.

## Develop

```bash
npm install
npm run typecheck        # extension + webview scripts
npm test                 # unit tests, no network
npm run build            # dist/extension.js and dist/webview/*
npm run watch
npm run package          # azure-service-bus-lens-<version>.vsix
```
Press **F5** in VS Code to run the extension in an Extension Development Host window.

| Path | Purpose |
|---|---|
| `src/services/` | Service Bus logic with no `vscode` import; `gateway.ts` is the only file using `@azure/service-bus` |
| `src/ui/` | tree, panels and their controllers; `*Controller.ts` / `*Protocol.ts` have no `vscode` import so they are unit-tested |
| `src/ui/webview/` | panel scripts and styles (browser bundles, VS Code theme variables only) |

## Integration tests

Opt-in; skipped unless the variables are set.

```bash
export SB_CONNECTION_STRING='<emulator string above>'   # SB_TEST_QUEUE defaults to queue.1
npm run test:integration
export SB_DISCOVERY_CONNECTION_STRING='<real namespace, Manage key>'
npm run test:integration
```
**Warning: the tests delete every message in the test queue and its dead-letter queue, before and after each test.** Never point them at a queue holding data you need.

## Releasing

Add the `Deploy` label to a pull request before merging it to `master`. On merge, `.github/workflows/publish.yml` bumps the patch version, runs the tests, pushes the version commit and tag, and publishes to the VS Code Marketplace. Run `git pull` afterwards to get the version commit. Merges without the label, and direct pushes to `master`, publish nothing.

For a minor or major release, leave off the label, set the version yourself (`npm version minor --no-git-tag-version`), commit it to `master`, then push a matching tag:

```bash
git tag v<version>
git push origin v<version>
```
Publishing uses trusted publishing (OIDC), so there is no token secret; the publisher needs a trusted publishing policy for this repository and `publish.yml`.
