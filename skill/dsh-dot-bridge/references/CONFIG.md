# Local configuration

Quick install grants one existing project. Keep the generated scope and protected files together. A matching module version alone does not establish which configuration the running host loaded. Check `status.localHealth` for the active project, scope, API routes and stores. Keep this output private.

## Profiles and permissions

The client uses `DSH_DOT_BRIDGE_DIR` or `<DSH_HOME>/data/dot-dsh-bridge`. The default `DSH_HOME` is `<user-home>/.dsh`. The plugin can also set `dataDir`. The client's selected directory must match the plugin. Protect it with the local account's access controls. The client reads `token` only from that directory. `endpoint.json` supplies loopback connection details.

`hosts` reads `DSH_DOT_HOSTS_FILE` or `<DSH_HOME>/data/dot-dsh-bridge-hosts.json`. An entry has this shape.

```json
{"hosts":[{"alias":"secondary","dataDir":"<local-directory>","hostId":"<optional-pin>"}]}
```

Omit `hostId` if unpinned. The reserved alias `local` selects the default directory. Other aliases match `^[a-z0-9][a-z0-9._-]{0,39}$`. The persistent host ID belongs to the directory. A profile's sessions, requests, event cursors and artifacts stay on that host.

| Setting | Behavior |
| --- | --- |
| `sessionScopeId` | Quick install generates a scope and reuses it on matching installs. Only committed receipts in `create-requests.json` with this scope and the intended session ID grant access. These receipts survive ordinary replay pruning. |
| `denySessionIds`, `denyTitles` | Additional exclusions by ID or exact title. Manual installations without a scope must protect old sessions explicitly. A workspace root alone cannot isolate historical sessions. |
| `allowedWorkspaceRoots` | Authorized project directories. Quick install grants one. |
| `allowedInputRoots`, `allowedOutputRoots` | Extra roots for input files and output artifacts outside the authorized session directory. Quick install grants no extra roots. |
| `allowWorkspaceCreation` | Defaults to false. A missing directory requires explicit permission, an existing parent inside the allowed roots and the request's `createWorkspace` flag. |
| `hostLabel` | Optional display label of up to 80 characters. Use a neutral label without private information. |

## Models and native APIs

`status.localHealth.inspect` identifies `sessionController.inspect` or `sessionQuery.observeSession`. The catalog route is `sessionController.modelCatalog` or `modelController.catalog`. Selection uses `agents.selectForNextRequest` or a matching resolved agent's `model.select`. An advertised route still needs the actual agent and durable readback. Only query `doctor` or `models` when provider discovery is appropriate.

The optional `defaultModel` object takes `provider`, `model` and optional `reasoningEffort`. It applies to new sessions without a task-specific model. Leave it unset for the native default. Invalid configured defaults fail with `MODEL_DEFAULT_UNAVAILABLE`. Use `select-model` to change one existing session. Do not change the global default to work around an unavailable selector.

## Timing and size limits

| Setting | Default | Range or ceiling |
| --- | --- | --- |
| `waitSecondsDefault`, `waitSecondsMax` | 120, 300 seconds | 0–300 seconds |
| `createTimeoutMs`, `modelSelectTimeoutMs` | 30000, 15000 | 250–30000 ms each |
| `artifactsEnabled`, `artifactSettleMs` | true, 2500 | Settle window 0–10000 ms |
| `inputMaxFiles`, `imageMaxFiles` | 16, 20 | 32 files, 64 images |
| `inputMaxFileBytes`, `inputMaxTotalBytes` | 25 MiB, 64 MiB | 64 MiB per file, 128 MiB total |

Keep each HTTP request within 96 MiB and text within 32,000 characters. Split larger batches into segments. Legacy `maxConcurrentSends`, `maxConcurrentCreates`, `maxConcurrentControls` and `maxDispatchTasks` settings are ignored. Ordinary sends to the same session remain mutually exclusive. Native scheduling and provider rate limits still apply.

## Local messages and completion events

`completion-outbox.json` retains up to 500 completion events. Acknowledged events expire after seven days. The outbox drops acknowledged entries first under pressure. `dot-messages.json` holds ordinary messages and heartbeats. Acknowledged messages also expire after seven days. Keep the two cursors separate. If an event store is unavailable, diagnose the affected stream without deleting state.

| Heartbeat setting | Default | Range |
| --- | --- | --- |
| `heartbeat.enabled` | true | Set false to stop the timer while retaining ordinary messages. |
| `intervalMs` | 30000 | 1000–3600000 ms |
| `throttleMs` | 30000 | 0–3600000 ms |
| `maxTasksPerTick` | 20 | 1–100 |
| `publicExcerptChars` | 160 | 0–400. Zero omits the public excerpt. |
| `retainPerRequest` | 120 | 2–500 heartbeat messages |

All fields in this table are inside `heartbeat`. Check `status.heartbeat.timerRunning` and `timerSource`. The timer skips pending or timed-out inspections. A late result cannot generate a heartbeat. Heartbeats stay in the local inbox even when `messageForwarder` is enabled. The optional forwarder is off by default. See [delivery limits](RELAY-WAKE.md).

## Archive authorization

Archive and restore require `sessionManagement.ownerIdentity`, a single-line, non-secret label of up to 80 characters. A matching `--owner` expresses intent. The local token authenticates the caller. Explicit `sessionManagement.enabled:false` disables both actions even with a configured label. A non-boolean value is invalid.

Check `sessionManagement.enabled`, `ownerIdentityConfigured`, `archiveSupported`, `unarchiveSupported` and `store`. Native support can coexist with disabled authorization. A corrupt or unwritable `session-operations.json` blocks changes. No setting enables deletion.

## Persistent state

`requests.json`, `create-requests.json`, `model-requests.json`, `control-admissions.json`, `control-operations.json` and `dispatch-batches.json` support replay and recovery. An incomplete record may represent a native action already in progress. Preserve these files and their permissions. Never delete records to force a retry or remove `sessionScopeId` to restore visibility. See [recovery rules](CLI-PROTOCOL.md) before replaying an operation.
