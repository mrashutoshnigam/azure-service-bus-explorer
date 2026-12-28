# Service Bus Explorer (VS Code)

Browse, peek, receive/settle and send Azure Service Bus messages.

**Status:** service layer + smoke-test command. Tree view and webviews are the next step.

## Develop

```bash
npm install
npm run typecheck
npm test                 # unit tests (no network)
npm run build            # bundles to dist/extension.js
```
Press F5 in VS Code, then run **Service Bus: Test Connection**.

## Layout

| Path | Purpose |
|---|---|
| `src/services/placeholders.ts` | `{{guid}}`, `{{id}}`, `{{index}}`, `{{now}}`, `{{random(a,b)}}` |
| `src/services/batch.ts` | template ×N and JSON-array batch builders |
| `src/services/service.ts` | send/peek/receive/settle/resubmit logic (pure, port-based) |
| `src/services/gateway.ts` | the only file that touches `@azure/service-bus` |
| `src/services/connectionString.ts` | parse / mask / emulator management endpoint |

## Integration tests

Messaging against the emulator:
```bash
export ACCEPT_EULA=Y MSSQL_SA_PASSWORD='<strong password>'
docker compose -f docker-compose.emulator.yml up -d
export SB_CONNECTION_STRING='Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;'
npm run test:integration
```
Discovery needs a real namespace with Manage rights (the emulator's management API is only officially supported from .NET):
```bash
export SB_DISCOVERY_CONNECTION_STRING='<namespace connection string>' SB_TEST_QUEUE='<existing queue>'
npm run test:integration
```
**The tests drain the test queue and its DLQ.** Never point them at a queue with data you need.
