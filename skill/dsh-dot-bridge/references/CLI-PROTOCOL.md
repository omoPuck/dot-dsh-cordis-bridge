# Local bridge CLI

Run `node "<skill-root>/client/dot-bridge.mjs" <command> [options]` on the selected computer. Use `--help` for the full flag list. Client v5 speaks protocol 1. The plugin reports `0.8.3-staged`. Each operation prints one JSON object. Keep raw output local.

| Exit | Meaning |
| --- | --- |
| 0 | The command succeeded. An asynchronous receipt can still be pending. |
| 1 | Usage, local validation, configuration, transport or host selection failed. |
| 2 | The bridge rejected the operation, a readback check failed or the client refused a command. |
| 3 | Inspect the receipt. The wait expired, the result is non-final, archive readback is uncertain or a batch contains failures. |

The client reads the local token and uses loopback `POST /v1/<action>`. Commands normally use their own name as the action. The mappings below cover exceptions. The bundled `scripts/dot-http.mjs <action> [--request-file <json>]` accepts protocol actions directly on the local profile. Prefer the client for host selection, validation and combined checks.

## Host and workspace

| Command | Use |
| --- | --- |
| `hosts` | List explicit local aliases, online status and host identity. |
| `discover` | Check the selected data directory, endpoint and token presence without a bridge call. Optional `--endpoint-file` must stay inside the directory. |
| `status` | Read local version, `hostInfo`, `localHealth`, stores and capabilities. |
| `workspaces` | Find registered workspaces and allowed roots. A listing grants no additional access. |
| `doctor` | Diagnose native capabilities, stores and feature readiness. Provider discovery may contact remote services. |
| `models` | Read the catalog and native, plugin and effective defaults. A listed model does not establish credentials, quota or reachability. |

Add `--host <alias>` consistently. Aliases select local data directories. On `HOST_NOT_FOUND` or `HOST_IDENTITY_MISMATCH`, stop without fallback. See [configuration](CONFIG.md) for routing, API selection and limits.

Quick install restricts access to one project and sessions created under its `sessionScopeId`. A saved receipt for the exact intended session ID is required. Treat `TARGET_DENIED` as final. Never remove the scope or change exclusions.

## Session lookup

A target is `--id <full-id>`, `--title "<exact-title>"` or `--target "<exact-id-or-title>"`. Prefer the ID returned by `create`. A search result alone cannot authorize a mutation.

- `list [--query <text>] [--include-blank] [--limit <n>]` hides archived sessions. Add `--include-archived` for both states or `--archived-only` for archived sessions. Read the row's `archived` flag.
- `resolve <target>` checks an exact match. Stop on ambiguity. `session <target>` returns state, activity and model readback.
- `queue <target>` reads the active turn and pending next-turn and next-step items. `history <target> [--limit <n>] [--after-seq <n>]` reads public messages. List and history return up to 200 entries per request.
- `verify-history --id <full-id> --marker "<exact-text>" [--assistant-contains "<text>"] [--limit <n>]` reads history and session state. It finds the latest matching user message, requires the last assistant text to contain the marker and any extra phrase, and rejects an intervening user message. The session must independently be idle with `lastSeq` covering the history and final reply. Only `assistantFinalOk && terminalOk` yields `verified:true` and exit 0. Read `errorCodes` on failure. This check sends no prompt and cannot establish the native turn's end reason.

## Create and recover

Use distinct, stable `--request-id` values of 8–100 letters, digits or `._:-`. Keep each original payload so retries can be correlated. A changed payload with the same ID causes a conflict. Use a new ID only for a new operation.

```text
create --request-id <create-id> --cwd "<project>" [--session-title "<title>"]
create --request-id <create-id> --workspace-id <workspace-id> [--agent-preset <id>]
```

Choose exactly one workspace selector. Additional options include `--workspace-title`, model flags and `--request-file <json>`. Creating a missing folder needs both `--create-workspace` and an explicitly enabled configuration. Quick install only uses an existing project.

| Receipt or error | Next action |
| --- | --- |
| `created:true` | Save `sessionId`. A successful replay of a committed session can show `created:false` and `replay:true`. Check `workspacePhase`, `titlePhase`, `modelPhase`, `warnings` and `replayable`. Creation can commit even if setup fails. Never create a second session to repair setup. |
| `CREATE_STATE_PERSIST_FAILED` | Stop. The receipt may be missing from the store. Do not assume replay or access will work. |
| Lost receipt or `CREATE_UNCERTAIN` | Replay the original request ID and payload to reconcile. Check `reconciliation`, `safeQuery` and `requiresOwnerConfirmation`. Never prompt, adopt a candidate, or start another create while unresolved. |
| `CREATE_NATIVE_REJECTED` on the first attempt | No session committed. Workspace registration may remain. Correct the cause before retrying the original request. A rejection after an uncertain attempt does not clear that uncertainty. |
| `CREATE_ID_CONFLICT` or `CREATE_STATE_MISMATCH` | Stop. The returned ID or recorded session no longer matches the request. |

A matching intended ID can resolve a lost receipt. Even one unbound candidate is ambiguous. A scoped installation refuses `confirmedSessionId` with `403 TARGET_DENIED` and rejects a different native ID with `409 CREATE_ID_CONFLICT`. A generic recovery hint cannot override that policy. Only a separately configured unscoped installation supports owner confirmation on a replay after independent identification of the exact native session.

## Model selection

Use `--model-provider <provider> --model <model> [--model-reasoning-effort <effort>]` on `create` or `select-model`. A new task's explicit selection takes priority over the configured `defaultModel`, then the DSH default. Use exact catalog IDs. Reject unsupported effort, missing catalog entries and unavailable defaults without silently changing models.

```text
select-model --id <session-id> --request-id <switch-id> --model-provider <provider> --model <model> --expected-provider <old-provider> --expected-model <old-model>
```

The command also accepts a target and `--request-file`. Use `--expected-reasoning-effort` when needed. On `MODEL_SWITCH_EXPECTATION_MISMATCH`, reread the session. An active request keeps its current header. The selection applies to the next request or step. Never interrupt the turn or mutate deployment defaults.

Read `requested`, `resolved`, `defaultSource` and `matched` alongside native readback. `actual` comes from the latest request header. `pending` is a saved selection that has yet to appear in a header. `effectiveNext` prefers `pending` over `actual`. Missing evidence means unknown. `MODEL_CATALOG_UNAVAILABLE`, `MODEL_SELECTION_UNSUPPORTED` and `MODEL_SWITCH_UNVERIFIED` require diagnosis before relying on the requested model.

## Send and collect

```text
send --id <session-id> --request-id <send-id> --text "<task>" [--wait <seconds>]
send --request-file <payload.json>
request --request-id <send-id>
```

- `send` accepts a target, `--text` or `--text-file`, and repeatable `--image <path>`. JSON uses `target`, `requestId`, `text`, `images`, `inputFiles`, `mode`, `inReplyTo` and `waitSeconds`. Text can be omitted for attachments. A model field returns `MODEL_SWITCH_REQUIRES_EXPLICIT`.
- Use `images` entries shaped like `{"path":"<path>","name":"picture.png"}` and `inputFiles` entries like `{"path":"<path>","as":"file"}`. Image parts precede input files, then text. File names, order and bytes matter on replay. Use only approved files. On `IMAGE_MODEL_UNSUPPORTED` or `IMAGE_INPUT_REJECTED`, report the error without replacing images with path text.
- Default `--mode send` requires an idle session. `--mode queue` schedules the next turn. `--mode steer` supplies input for the next step. `--in-reply-to <message-id>` correlates a reply with a local message.
- `--wait 0` returns an asynchronous receipt. `request` reads stored state without advancing it. To materialize a reply and artifact metadata, replay the same `send` with an identical payload and positive wait. The default wait is 120 seconds with a 300-second ceiling. A timeout only ends the wait.
- `completed` and `completed_no_text` are final states. Check `final` and `replyAvailable`. `aborted`, `failed`, `interrupted` and `ended` can preserve partial text with `final:false`. Never label a partial reply as completed. Report rate limits using `retryable` and `retryAfterMs`. On uncertain delivery, inspect state before further action.

## Dispatch a batch

`dispatch --request-file <json> [--batch-id <id>]` accepts `{"tasks":[...]}`. Each task has its own `requestId` and input. Choose an existing `target` or a new session's `cwd` or `workspaceId`. New sessions accept `createRequestId`, `sessionTitle` and `model`. Existing targets keep their model and accept delivery modes.

All tasks run asynchronously. Save `batchId`, `taskIds` and individual receipts. A failed task does not cancel the others. One request is one finite segment. Append another segment with the same batch ID and fresh task IDs, or replay the original segment unchanged. A changed task conflicts with `DISPATCH_BATCH_TASK_CONFLICT`. Read `dispatch-status --batch-id <id>` for each task's `createState`, `sendState`, `inFlight` and turn status. Collect accepted tasks by replaying the corresponding send payload as above.

## Control active work

Use `control <target> --request-id <operation-id> --action <action>` plus the flags below or a JSON request file. Use `control-status --request-id <operation-id> [--after-seq <n>] [--wait <seconds>]` for observation. Control waits are bounded at 30 seconds.

| Action | Arguments and effect |
| --- | --- |
| `queue` | Text for the next turn. Optional `--expected-turn`. |
| `steer` | Text and `--expected-turn <n>` for the next step. |
| `withdraw` | `--target-request-id <queued-id>` removes a pending bridge-managed item if still eligible. |
| `promote` | `--target-request-id <queued-id> --expected-turn <n>` requests steering for the active turn. |
| `stop` | `--expected-turn <n>` targets an exact active turn. Check the cancellation outcome below. |
| `continue` | `--after-stop-request-id <stop-id>` and explicit text start a new turn after a confirmed stop. |
| `pause`, `resume` | Unsupported. Neither preserves a frozen turn. |

Supply text with `--text` or `--text-file`. `queue`, `steer`, `promote` and `stop` also accept `--expected-request-id`. Use a distinct operation ID for each action.

1. On timeout, HTTP 500 or loss of a receipt, observe `control-status`, `session` and `queue`. A list or inspect failure before admission can permit the same request again when `retryable` and `safeToRetrySameRequestId` are true and no native mutation was attempted. Up to three admission attempts are allowed for transient failures. Status reads consume none. Do not retry a policy or guard rejection.
2. Report a stop only for `state:"stopped"` with `stopConfirmed:true`. DSH must accept the cancellation and the bridge must observe the aborted turn. `stop_accepted`, `stop_uncertain`, an unattributed abort or a turn that completed before cancellation cannot confirm a stop. After a cancellation attempt, observe the receipt without issuing a second cancel.
3. Continue only once per confirmed stop. A newer turn, an active turn or input queued after DSH accepted the stop can cause `CONTINUE_STALE_STOP`. Earlier pending items keep their order and may run first. Stop on `STOP_NOT_CONFIRMED` or `CONTINUE_ALREADY_ATTEMPTED`. An uncertain continuation replay observes the original attempt without prompting again. Never mint another ID to bypass these guards.

## Local events

| Stream | Read | Acknowledge after durable receipt |
| --- | --- | --- |
| Turn completions | `subscribe` → `completions` | `ack --event-id <id>` → `completions-ack` |
| Messages and heartbeats | `messages` | `messages-ack --message-id <id>` |

Both support `--after-cursor`, `--wait` (0–30 seconds), `--limit` (1–100), `--session-id`, `--request-id` and `--include-acked`. Messages also support `--kind`. Save `nextCursor` per host, stream and filter. Deduplicate by event or message ID. Use `--event-ids` or `--message-ids` with comma-separated IDs. Only use `--up-to-cursor` when all earlier items have been processed. On `cursorExpired`, reconcile outstanding requests before advancing.

Completion events identify authorized requests and turn outcomes. Retrieve replies separately. If native subscriptions or the outbox are unavailable, check stored state and session activity. A long-poll timeout says nothing about task success.

When available, DSH's `message_dot` tool can post `clarification`, `risk`, `decision` or `progress` during an active authorized turn. Supply a stable `messageId`, `kind` and `text` of 1–4,000 characters, optionally `requestId` or `operationId` and `turn`. The tool limits ordinary messages to 50 per request. Heartbeats use `kind:"progress"`, `heartbeat:true` and `reportToUser:false`. Treat them as local liveness only. See [delivery limits](RELAY-WAKE.md).

## Reversible session management

`archive` and `unarchive` map to `session-archive` and `session-unarchive`. Both require `--id <full-id> --owner "<configured-label>"`. Use `--request-id`, `--expect-title` and `--expect-cwd` to guard the exact target. Check `sessionManagement.enabled` and the matching native capability before attempting a change.

The bridge refuses unauthorized, denied, subagent and out-of-scope targets. Never stop active work to archive it. A native activity check and archive write are separate operations, so a concurrent step can still start. Archive clears a pin. Restoring the session does not recreate the pin. For success, check `verification.verified:true` and the requested `archived` state. Repeating the same state is safe. A readback failure requires inspection before retry.

Archived sessions remain readable. Send, control and dispatch to them return `SESSION_ARCHIVED`. The client refuses `delete` locally with `SESSION_DELETE_UNSUPPORTED`. The `session-delete` action also refuses deletion. Never delete files or automate a workaround.
