# Azure Service Bus Lens

Work with Azure Service Bus without leaving VS Code. Browse queues, topics and subscriptions, look inside messages, recover dead-lettered ones, and send test messages one at a time or in batches.

![Browsing a namespace and peeking at a message in the orders queue](media/screenshots/peek.png)

*Screenshots show sample data.*

## Features

- **Browse a namespace:** queues, topics and subscriptions with active, dead-letter and scheduled counts.
- **Peek safely:** read message bodies, application properties and system properties without changing anything.
- **Receive and settle:** lock messages, then complete, abandon or dead-letter them.
- **Recover dead-lettered messages:** see why each message failed and resubmit it.
- **Send messages:** a single message, a template repeated N times, or a JSON array, with a live preview.
- **Keep keys private:** connection strings stay in VS Code's secret storage and are never shown or logged.

## Get a connection string from Azure

You need a connection string for the **namespace**, from a policy with the **Manage** claim. Without Manage, the extension cannot list your queues and topics.

1. Sign in to the [Azure portal](https://portal.azure.com) and open your **Service Bus namespace**.
2. In the left menu, expand **Settings** and select **Shared access policies**.
3. Select a policy that has **Manage**. Every namespace starts with one named `RootManageSharedAccessKey`. To avoid sharing that root key, select **Add**, name a new policy, tick **Manage** and create it.
4. In the policy pane, copy the **Primary Connection String**.

It looks like this:

```text
Endpoint=sb://<namespace>.servicebus.windows.net/;SharedAccessKeyName=<policy>;SharedAccessKey=<key>
```

Or use the Azure CLI:

```bash
az servicebus namespace authorization-rule keys list \
  --resource-group <resource-group> \
  --namespace-name <namespace> \
  --name RootManageSharedAccessKey \
  --query primaryConnectionString --output tsv
```

**Treat the connection string like a password.** Anyone who has it can read, send and delete messages, and change the namespace's queues and topics.

If the string ends with `EntityPath=...`, it was copied from a single queue or topic and cannot list the namespace. Copy it from the namespace's own **Shared access policies** page instead.

## Connect

1. Select the **Azure Service Bus Lens** icon in the activity bar, then **Add Connection**.
2. Paste the connection string, press Enter, and give the connection a name.
3. Expand the connection to see **Queues** and **Topics**. Select a queue, a subscription or a **Dead-letter** node to open it.

![Adding a connection; the connection string is masked](media/screenshots/add-connection.png)

## Read and settle messages

**Peek** is the default and never changes a message. Select a row to see its body, properties and, for dead-lettered messages, the reason.

**Receive** locks messages so that you can act on them:

- Receiving raises the delivery count. Service Bus dead-letters a message that goes over the queue's maximum.
- Each message shows a lock countdown. Locks usually last about a minute and are **not renewed**.
- Closing the panel or switching back to Peek releases the locks.
- **Complete** removes the message for good. Complete and **Dead-letter** both ask you to confirm.

### Resubmit dead-lettered messages

Open the **Dead-letter** view, switch to **Receive**, tick the messages and select **Resubmit**. The extension sends a copy and then completes the original.

- Resubmitting from a subscription publishes to its **topic**, so every matching subscription gets a copy. You are asked to confirm this.
- Keep **New message id** ticked if the queue or topic uses duplicate detection. Otherwise the copy may be dropped silently.

![Dead-lettered messages locked for review, with the failure reason and the Resubmit action](media/screenshots/dead-letter.png)

## Work with topics and subscriptions

A topic does not store messages itself. It passes a copy of each message to every subscription whose rules match, so you **send to the topic** and **read from a subscription**.

### Send a message to a topic

1. Expand **Topics**, right-click the topic and select **Send Message**.

   ![Right-click menu on the order-events topic](media/screenshots/topic-menu.png)

2. Fill in the body and any properties your subscription rules filter on, such as **Subject** or application properties.
3. Check the preview, then select **Send**.

   ![Sending a message to the order-events topic](media/screenshots/topic-send.png)

### Read messages from a subscription

1. Expand the topic to see its subscriptions, each with its own active and dead-letter counts.
2. Select a subscription to peek at its messages. Peek, Receive and the dead-letter view work as they do for a queue.

![Peeking at messages in the billing subscription of the order-events topic](media/screenshots/subscription.png)

Each subscription holds its own copies. Completing a message in one subscription does not remove it from the others. **Send…** in a subscription panel sends to the **topic**, so other matching subscriptions receive the message too.

**A message did not arrive?** Select **Refresh** first. If it is still missing, check the subscription's rules in the Azure portal: a message that matches no rule is not delivered to that subscription.

## Send messages

Right-click a queue or topic and select **Send Message**, or select **Send…** in an open panel. Choose a single message, a template repeated N times, or a JSON array in which each item overrides the form. The preview shows the first two messages with their placeholders filled in.

![Sending 50 messages from a template, with a live preview](media/screenshots/send.png)

| Placeholder | Value |
|---|---|
| `{{guid}}` | A new GUID each time it appears |
| `{{id}}` | Single message: a random number. Batch: start id + index |
| `{{index}}` | Position in the batch, starting at 0 |
| `{{now}}` | Current UTC time in ISO 8601 format |
| `{{random(min,max)}}` | Random whole number, including both ends |

In JSON, `{{id}}` without quotes gives a number and `"{{id}}"` gives a string.

## Limitations

Queues and subscriptions that require sessions appear in the tree, but you cannot read their messages.

## Feedback

Report bugs and request features on [GitHub](https://github.com/mrashutoshnigam/azure-service-bus-explorer/issues).

This is an independent project, not affiliated with or endorsed by Microsoft.
