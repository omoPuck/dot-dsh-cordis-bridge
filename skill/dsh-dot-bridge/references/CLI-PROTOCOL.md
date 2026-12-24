# CLI protocol (real commands)

All operations use the local client `client/dot-bridge.mjs` (client v5 in `0.8.2-staged`). It sends strict
JSON over loopback HTTP `POST /v1/<action>` with `Authorization: Bearer <token>`; it never prints the token
and never sends it to Dot. One JSON object is printed to stdout. Exit codes: `0` ok (for `archive`/
`unarchive`, only when readback is verified), `1` usage/transport/config/local validation, `2` bridge
semantic error or explicit refusal (including `SESSION_DELETE_UNSUPPORTED`), `3` accepted-but-unverified
(including `archive`/`unarchive` returned unverified/uncertain), `--wait` timeout, `subscribe` timeout, or
`dispatch` per-task errors.

Run `node <skill-root>/client/dot-bridge.mjs --help` for the authoritative flag list. The bridge plugin
reports authoritative versions/capabilities in `doctor`/`status`.

## Preflight commands

| Command | Bridge action | Notes |
| --- | --- | --- |
| `discover [--endpoint-file <path>]` | none | Local-only discovery of canonical data dir (`DSH_DOT_BRIDGE_DIR` > `DSH_HOME/data/dot-dsh-bridge` > `~/.dsh/data/dot-dsh-bridge`), endpoint, and token presence. Never prints token. Exit `1` when not found/unsafe. |
| `doctor` | `doctor` | Read-only capabilities, protocol, roots, models/default, concurrency, outbox/subscription state, store health, `ready`. |
| `status` | `status` | Runtime status; includes model/completion capabilities/counts. |
| `models` | `models` | Read-only native catalog + plugin/native/effective defaults. No credentials/URLs. |
| `workspaces` | `workspaces` | Registered native workspaces and allowed roots (read-only). |

`discover` output shape (no token):

```json
{"ok":true,"command":"discover","clientVersion":4,"found":true,"canonicalDataDir":"<DSH_HOME>/data/dot-dsh-bridge","endpointPresent":true,"tokenPresent":true,"endpoint":{"bridge":"dsh-dot-bridge","host":"127.0.0.1","port":<loopback-port>,"pid":1234,"startedAt":"<iso>"},"nextStep":"run doctor, then models; use this client (or the Skill-bundled copy) for all bridge calls"}
```

## Session commands

| Command | Key flags / payload | Behavior |
| --- | --- | --- |
| `list` | `--query`, `--include-blank`, `--limit`, `--include-archived`, `--archived-only` | Bounded sanitized list. Archived sessions are hidden by default; `--include-archived` includes them, `--archived-only` returns only archived (`archivedOnly` wins if both are given); rows carry `archived:boolean`; top-level `archivedCount` is the total host archived-set size (independent of query/filters), `total` is the filtered row count. |
| `resolve` | `--title <exact>` \| `--id <full sessionId>` \| `--target <exact>` | Exact target only; ambiguity/not found denied. Includes `archived:boolean`; archived sessions still resolve. |
| `session` | target flags | Meta/events summary + `model` readback (`actual`/`pending`/`effectiveNext`/`source`); includes `archived:boolean`; works on archived sessions. |
| `archive` | `--id <full sessionId> --owner <owner-identity>`; optional `--expect-title`, `--expect-cwd`, `--request-id` | Reversible native archive (0.7; see below). Active work, deny-listed, sub-agent, and out-of-scope sessions are refused; readback verified; never stops a turn. |
| `unarchive` | `--id <full sessionId> --owner <owner-identity>`; optional `--expect-title`, `--expect-cwd`, `--request-id` | Reversible native restore; idempotent when already active; readback verified. |
| `delete` | (diagnostic only) | **Unavailable**: always refuses locally with `SESSION_DELETE_UNSUPPORTED` (exit `2`), no bridge/native/filesystem call; no flag enables it. |
| `history` | target flags, `--limit`, `--after-seq` | Sanitized history. |
| `verify-history` | `--id`, `--marker`, `--assistant-contains`, `--limit` | Read-only two-part verification: exact assistant FINAL marker + terminal idle state; exit 0 only when both pass (0.8.2). |
| `create` | `--request-id <id>` + exactly one of `--cwd`/`--workspace-id`; optional `--session-title`, `--workspace-title`, `--agent-preset`, `--create-workspace`, model flags; or `--request-file <json>` | At-most-once native create; optional model for the new session. Derived workspace/title attached and verified; replay safe. |
| `send` | target flags; `--text`/`--text-file` or request file; `--request-id` (default server-generated); `--wait <0..300>` default 120 | Sends to an existing session without changing its model. `waitSeconds=0` returns `accepted`; `waitSeconds>0` returns verified completion/reply/artifacts or timeout/correlation state. `model` in a send payload is rejected with `MODEL_SWITCH_REQUIRES_EXPLICIT`. |
| `request` | `--request-id <id>` | Read stored request state/reply/artifacts + current `model` readback. Does not wait for a new turn. |
| `control` | `--request-id <id> --action queue|steer|withdraw|promote|stop|continue|pause|resume` + target; text for prompts; `--expected-turn`, `--expected-request-id`, `--target-request-id`, `--after-stop-request-id`, `--wait`; or request file | Explicit runtime control with stable operation ID. `stop` requires exact `expectedTurn`; `pause`/`resume` return 501 unsupported; completion events follow prompt control request IDs. |
| `control-status` | `--request-id <id> [--after-seq <n>] [--wait <seconds>]` | Read-only control lifecycle; bounded local polling only; timeout means stopped waiting. |
| `queue` | target flags | Read-only sanitized native inbox (`next-turn`/`next-step`) and active turn. |
| `dispatch` | `--request-file <json>` | Async batch (see below). |

Targets: exact full `sessionId` or exact session title; never fuzzy. `send` accepts only existing targets;
a dispatch task must either create (`cwd`/`workspaceId`) or target an existing session, not both.

### `create` request/response (model-relevant fields)

Request:

```json
{
  "requestId": "task-create-0001",
  "cwd": "<allowed-workspace-dir>",
  "sessionTitle": "optional title",
  "model": {"provider": "<provider-id>", "model": "<model-id>", "reasoningEffort": "<optional-effort>"}
}
```

`model` is optional. New-session priority: task `model` > plugin `defaultModel` > native default. Response
(additive fields; existing fields unchanged) includes:

```json
{
  "command":"create","requestId":"task-create-0001","created":true,"replay":false,"deduplicated":false,
  "sessionId":"<native-session-id>","cwd":"<resolved-cwd>","workspaceId":"<workspace-id>","title":"",
  "agentPreset":null,"running":false,
  "model":{
    "requested":{"provider":"<p>","model":"<m>","reasoningEffort":"<e>"},
    "resolved":{"provider":"<p>","model":"<m>","reasoningEffort":"<e>"},
    "defaultSource":"task",
    "catalogListed":true,
    "matched":true,
    "native":{
      "actual":null,
      "pending":{"provider":"<p>","model":"<m>","reasoningEffort":"<e>"},
      "effectiveNext":{"provider":"<p>","model":"<m>","reasoningEffort":"<e>"},
      "source":"model/selection",
      "actualSource":"unknown","pendingSource":"model/selection",
      "observedSeqs":{"requestHeader":null,"modelSelection":2},
      "observedAt":"<iso>"
    }
  },
  "verified":{"native":true,"cwd":true,"workspace":true,"title":false,"model":true}
}
```

- `defaultSource`: `task` (explicit task/request model), `plugin` (plugin `defaultModel`), `native`
  (DSH native default for a new session).
- For a native-default create: `model.requested=null`, `resolved` = native catalog default, `matched=null`,
  `native.actual=null`, `native.pending=null`, `native.source="unknown"` until a request/header exists.
- Explicit/plugin models must be catalog-listed and resolvable; otherwise no native create occurs and an
  error is returned. If create succeeded but model apply/readback failed, the operation is **uncertain**
  (`CREATE_UNCERTAIN`); do not retry with a new ID blindly.
- Replay with the same `requestId`/payload returns the stored session and re-reads current model state
  (`matched` may be `false` if the session was later explicitly switched). No second create/selection.

### `send` request/response (async)

```json
{"requestId":"task-send-0001","target":"<sessionId-or-exact-title>","text":"...","waitSeconds":0}
```

`waitSeconds=0` response is `accepted` with `inProgress:true` and `resultHint` pointing to `request`/replay.
A `wait=0` request's stored `request` state stays `accepted` until finalized: replay the **same**
`send` requestId + target + text with `waitSeconds>0`; it joins the existing request (no duplicate prompt)
and materializes `completed`, reply, artifacts, and `request` state. `subscribe`/outbox events report
completion independently; `request` alone does not advance the wait. A repeated send with the same
`requestId` and payload joins/replays safely; different payload/session conflicts. `send` never changes
the model; `request.model` reports the session's durable readback.

### `dispatch` request/response

```json
{
  "tasks":[
    {"requestId":"task-a-0001","cwd":"<allowed-dir>","sessionTitle":"A","text":"...","model":{"provider":"<p>","model":"<m>"}},
    {"requestId":"task-b-0001","workspaceId":"<workspace-id>","text":"...","inputFiles":[{"path":"<allowed-input-file>","name":"x","as":"file"}]},
    {"requestId":"task-c-0001","target":"<existing-session-id>","text":"..."}
  ]
}
```

- Async only: task `waitSeconds` must be absent or `0`. `requestId` is unique within the batch; derived
  `createRequestId` defaults to `<requestId>.create`. Max tasks/config bounds in `doctor`.
- A task's `model` applies only when the task creates a new session. `target`+`model` is rejected per-task
  with `MODEL_SWITCH_REQUIRES_EXPLICIT`; use `select-model` for an existing session.
- HTTP 200 batch response has per-task `ok`, `sessionId`, `accepted`, `status`, `replay`, `deduplicated`;
  successful new-session tasks include `model` and `workspaceId`; failures include
  `error:{code,message}` and `retryable`. Per-task errors do not roll back other tasks. Batch-level
  validation errors are 4xx. Replaying the same batch only joins/replays; it does not create or select
  again.
- Collect completions by `requestId` via `subscribe`/outbox events, or replay the task `send` with
  `--wait` (same `requestId` + target + text) to finalize reply/artifacts/request state. `request` alone
  does not advance a `wait=0` task; it stays `accepted` until a wait replay finalizes it, while completion
  events may already show `completed`. Also available: `session`/`history`.

## Model commands

### `models`

No payload. Returns:

```json
{
  "protocol":1,
  "defaultSource":"plugin|native",
  "effectiveDefault":{"provider":"<p>","model":"<m>","reasoningEffort":"<e>"},
  "nativeDefault":{"provider":"<p>","model":"<m>","reasoningEffort":"<e>"},
  "pluginDefault":{"configured":true,"valid":true,"selection":{"provider":"<p>","model":"<m>"},"resolved":{"provider":"<p>","model":"<m>","reasoningEffort":"<e>"},"errorCode":null},
  "newSessionPrecedence":["task","plugin","native"],
  "existingSessionPolicy":"preserve-unless-explicit-select-model",
  "defaultMutation":"never",
  "catalog":{"providers":[{"id":"<p>","displayName":"<name>","models":[{"id":"<m>","displayName":"<name>","capabilities":{"inputModalities":["text"],"contextWindow":100000,"maxTokens":8000,"defaultReasoningEffort":"high","reasoningEfforts":[{"id":"high","displayName":"high"}]}}] }],"failures":[{"provider":"<p>","displayName":"<name>","errorCode":"PROVIDER_CATALOG_FAILED"}]},
  "credentialStatus":"not_checked",
  "sessionModelSwitch":{"supported":true,"endpoint":"/v1/select-model","mode":"session-local-next-request-or-step","globalDefaultMutated":false,"requiresExplicitTarget":true}
}
```

- Only provider/model IDs, display names, and minimal capabilities are exposed. Provider failure messages
  and URLs/credentials are not returned; failures are reduced to a stable `errorCode`.
- `nativeDefault` is read-only. `effectiveDefault` is `null` when a configured plugin default is invalid
  (`pluginDefault.valid=false`); the bridge fails closed for new sessions rather than falling back.
- `credentialStatus` is always `not_checked`: catalog membership is not a guarantee of credentials,
  quota, or inference reachability, and no credential API is called.

### `select-model`

Request (explicit target required; `sessionId` is an alias for `target`):

```json
{
  "requestId":"model-switch-0001",
  "target":"<full-session-id-or-exact-title>",
  "model":{"provider":"<p>","model":"<m>","reasoningEffort":"<optional-e>"},
  "expected":{"provider":"<p>","model":"<m>","reasoningEffort":"<optional-e>"}
}
```

Flat CLI flags are `--model-provider`, `--model`, `--model-reasoning-effort`, plus optional
`--expected-provider`, `--expected-model`, `--expected-reasoning-effort`. `expected` is an optimistic guard:
if the current effective selection does not match, the switch is rejected with
`MODEL_SWITCH_EXPECTATION_MISMATCH` and nothing is applied.

Response (selected, non-replay):

```json
{
  "command":"select-model","requestId":"model-switch-0001","sessionId":"<session-id>","targetKind":"sessionId",
  "title":"...","cwd":"...","provider":"<p>","model":"<m>","reasoningEffort":"<e>",
  "requested":{"provider":"<p>","model":"<m>","reasoningEffort":"<e>"},
  "resolved":{"provider":"<p>","model":"<m>","reasoningEffort":"<e>"},
  "defaultSource":"explicit",
  "native":{"actual":{...},"pending":{...},"effectiveNext":{...},"source":"model/selection", "...":"..."},
  "matched":true,"changed":true,
  "previousEffectiveNext":{"provider":"<old-p>","model":"<old-m>","reasoningEffort":"<old-e>"},
  "runningAtSwitch":false,"appliesTo":"next-request-or-step","interrupted":false,"paused":false,
  "replay":false,"deduplicated":false
}
```

- Applies through the native **session-local next-request/step selection** and verifies the durable
  `model/selection` readback. It does **not** call the native public `selectModel` path that saves the
  global default; `defaultMutation` is always `never`.
- If the session is running, the switch does not interrupt or pause it: the current turn keeps its
  current request header; the new model is used by a later turn/step (`appliesTo`). Do not call `stop` to
  apply it.
- Replay of the same `requestId` + target + model + expected returns `replay:true`, `deduplicated:true`
  and current readback without selecting again. Same ID with different payload/session returns
  `MODEL_REQUEST_ID_CONFLICT`; a pending/uncertain prior attempt returns `MODEL_SWITCH_UNCERTAIN`.
- A concurrent switch on the same session returns `MODEL_SWITCH_BUSY` (retry with the same ID after it
  finishes). Concurrent switches on different sessions do not block each other. Same-ID concurrent
  requests join and apply once.
- Catalog membership + `resolveCallConfig` must both succeed; failures return `MODEL_SELECTION_INVALID`,
  `MODEL_NOT_AVAILABLE`, `MODEL_REASONING_UNSUPPORTED`, `MODEL_CATALOG_UNAVAILABLE`,
  `MODEL_RESOLVE_FAILED`, `MODEL_SELECTION_UNSUPPORTED` (501), `MODEL_SELECTION_FAILED` (502),
  `MODEL_SWITCH_UNVERIFIED` (502), or `MODEL_STORE_UNAVAILABLE` (503). A failed apply is recorded
  `uncertain`; the same ID cannot be reapplied blindly.

## Completion commands

### `subscribe` → `completions`

```json
{"afterCursor":0,"waitSeconds":5,"limit":50,"sessionId":"<optional>","requestId":"<optional>","includeAcked":false}
```

`waitSeconds` is bounded `0..30` (fractions allowed, rounded to ms). Response:

```json
{
  "protocol":1,"mode":"native-session-event-push","pushAvailable":true,
  "waitSeconds":5,"waitedMs":12,"timedOut":false,
  "events":[{"eventId":"evt_<32hex>","requestId":"task-send-0001","sessionId":"<id>","status":"completed","timestamp":"<iso>","observedAt":"<iso>","cursor":1,"turn":1,"seq":9,"acked":false,"ackedAt":null}],
  "nextCursor":1,"headCursor":1,"oldestCursor":1,"hasMore":false,"cursorExpired":false,"prunedCursor":0,
  "filters":{"sessionId":null,"requestId":null,"includeAcked":false},"observedAt":"<iso>"
}
```

- `eventId`, `requestId`, `sessionId`, `status`, `timestamp` are the required minimum; the remaining
  fields are cursors/dedupe/ack metadata. Events never include task/reply/file content, paths, titles,
  hidden reasoning, or secrets.
- `status` ∈ `completed | aborted | failed | interrupted | ended` (mapped from native turn-end reason;
  unknown reasons map to `ended`).
- Only bridge-authorized task request IDs emit: send-store records and prompt control operations
  (`queue`/`steer`/`continue`); foreign native turns and out-of-scope sessions are excluded. A `stop` op
  itself has no user turn and emits nothing; the stopped active send/control task gets `aborted`.
- Long-poll wakes on a matching event without blocking other requests; on timeout returns
  `timedOut:true` with empty events and exit code `3` (not a task failure). A filter that does not match
  is not woken by other sessions' events.
- After a bridge restart, a one-shot inspect recovers `turn/end` events for unresolved bridge tasks;
  events are deduped by stable `eventId`. Offline clients replay from `afterCursor`/`nextCursor`.
- Outbox is bounded (500 events, 7-day TTL for acked events; oldest acked pruned first, then oldest
  overall). `cursorExpired:true` means `afterCursor` is older than `prunedCursor`; do not invent events —
  reconcile via `request`/`session`/`history`.
- If the host has no native `session/event` subscription: `doctor`/`status` report
  `completionMode:"unavailable"`, `completionPush:false`; `completions` and `completions-ack` return
  `501 COMPLETION_SUBSCRIPTION_UNAVAILABLE`; no events are fabricated. If the outbox is corrupt/degraded,
  completion endpoints return `503 COMPLETION_STORE_UNAVAILABLE` while core send/create/control remain
  usable and `doctor` reports the condition (`completionMode:"degraded"`).
- `completions` validates: `afterCursor` integer ≥0 and ≤ `headCursor` (`BAD_COMPLETION_CURSOR`), `limit`
  integer (clamped to 100; `BAD_COMPLETION_LIMIT`), `waitSeconds` bounded, filters
  (`BAD_COMPLETION_FILTER`).

### `ack` → `completions-ack`

```json
{"eventIds":["evt_<32hex>"],"upToCursor":null}
```

At least one of `eventIds` (non-empty, ≤100, exact format) or `upToCursor` (integer ≥0) is required;
`upToCursor` acks all retained events with `cursor <= upToCursor`. Response includes
`newlyAckedEventIds`, `alreadyAckedEventIds`, `unknownEventIds`, `ackedCount`, `remainingUnacked`,
`nextCursor`, `headCursor`. Ack is idempotent and persisted; default `subscribe` replay hides acked
events, `includeAcked:true` shows retained acked events. Malformed requests return
`COMPLETION_ACK_INVALID`.

## Common error codes

| Code | HTTP | Meaning / action |
| --- | --- | --- |
| `BAD_USAGE`, `BAD_REQUEST_ID`, bad target/paths/titles | 400 | Fix request; do not retry unchanged. |
| `TARGET_NOT_FOUND`, `AMBIGUOUS_TARGET`, `TARGET_DENIED`, `WORKSPACE_NOT_FOUND` | 4xx | Use exact authorized target; never bypass deny/roots. |
| `UNAUTHORIZED`, `FORBIDDEN`, ACL/preflight errors | 401/403/503 | Local auth/ACL problem; do not start another server or reinstall live. |
| `BRIDGE_BUSY`, `SESSION_BUSY`, `CONTROL_CONCURRENCY_LIMIT`, `SEND_CONCURRENCY_LIMIT`, `CREATE_CONCURRENCY_LIMIT`, `MODEL_SWITCH_BUSY` | 409 | Retry same `requestId` after active op finishes. |
| `REQUEST_ID_CONFLICT`, `CREATE_REQUEST_ID_CONFLICT`, `CONTROL_REQUEST_ID_CONFLICT`, `MODEL_REQUEST_ID_CONFLICT` | 409 | Same ID used for different payload; use a new ID only for a genuinely new operation. |
| `*_UNCERTAIN` (`CREATE_UNCERTAIN`, `REQUEST_UNCERTAIN`, `MODEL_SWITCH_UNCERTAIN`) | 409 | Inspect state; do not blindly retry same ID or mint a new one. |
| `MODEL_NOT_AVAILABLE`, `MODEL_REASONING_UNSUPPORTED`, `MODEL_SELECTION_INVALID`, `MODEL_DEFAULT_UNAVAILABLE`, `MODEL_SWITCH_EXPECTATION_MISMATCH` | 400/409 | Model request rejected before native application; report and ask. |
| `MODEL_CATALOG_UNAVAILABLE`, `MODEL_RESOLVE_FAILED`, `MODEL_SELECTION_FAILED`, `MODEL_SWITCH_UNVERIFIED`, `MODEL_STORE_UNAVAILABLE`, `MODEL_SELECTION_UNSUPPORTED` | 501/502/503 | Host/native/model-store limitation; fail closed, do not change global default/config. |
| `COMPLETION_SUBSCRIPTION_UNAVAILABLE`, `COMPLETION_STORE_UNAVAILABLE`, `BAD_COMPLETION_*`, `COMPLETION_ACK_INVALID` | 400/501/503 | Completion feature state; core task operations may still work. Report honestly. |
| `*_STORE_UNAVAILABLE`, `*_STORE_CORRUPT` | 503 | Durable store corruption/limitation; fail closed for that scope; do not delete store files. |

## Native source basis (read-only research, not copied upstream source)

The design was derived from the installed DSH `0.2.0-rc.2` package behavior, including:
session create schema (no model field), `modelCatalog`, session-local Agent `selectForNextRequest`
(`model/selection` + `request/header` projection), and durable `session/event` publication. The global
`sessionController.selectModel`/`saveSelection` path is deliberately not used because it persists the
deployment default. These are read-only facts recorded in the stage evidence, not live acceptance.

## Hosts, images, delivery modes, abort semantics, messages, batches

This section supersedes any older statement that sends/creates/controls/dispatch are capped. No plugin-owned task, concurrency, or batch-count limit exists. One HTTP request is one finite transport segment; any task count that fits the HTTP body limit (96 MiB) is accepted. Native/provider limits and HTTP 429 are reported explicitly per request (`NATIVE_RATE_LIMITED`, `retryable`, `retryAfterMs`) and are never retried indefinitely.

### Host identity and explicit multi-host routing

- Every successful HTTP response includes `hostInfo: {hostId, hostLabel}` at top level. `hostId` is a random persistent `host-<uuid>` stored in the bridge data dir (`host-identity.json`) — never a hardware serial, MAC, or user name. `hostLabel` is an optional owner config string.
- Completion and message events include `hostId`; create/send/request/session/dispatch responses carry `hostInfo`. Session/request/event/artifact ownership is the selected host; IDs are not migrated or duplicated across hosts.
- Client: `hosts` lists the implicit `local` host plus explicit aliases from `DSH_DOT_HOSTS_FILE` (default `<DSH_HOME>/data/dot-dsh-bridge-hosts.json`). Registry format: `{"hosts":[{"alias":"office-pc","dataDir":"<bridge data dir>","hostId":"<optional pin>"}]}`. Aliases match `^[a-z0-9][a-z0-9._-]{0,39}$`, `local` is reserved. No network discovery, no phone discovery.
- Any client command accepts `--host <alias>`; selection is explicit. If the registry pins `hostId`, the client verifies `/v1/status.hostInfo.hostId` first and fails with `HOST_IDENTITY_MISMATCH` (exit 1) before routing work. Unknown alias → `HOST_NOT_FOUND` (exit 1). No implicit fallback to another host.
- Cloud Dot cannot reach another computer's `127.0.0.1`. Run this Skill's local client on the connected computer/executor; select that computer first, then optionally a local `--host` alias. Artifacts are local files on the owning host; only metadata is returned.

### Native image / document / text input

- `send` accepts `images: [{path, name?}] | string[]` plus `inputFiles` and `text` (any combination; text may be empty when media is present). CLI: repeatable `--image <path>` (and `--images <csv>` alias); request-file `images` supported.
- Deterministic native content order: explicit `images[]` (request order), then `inputFiles[]` (request order), then text. Each image part is `{type:"image", mediaType, data:<base64>, name}`, not path text and not a `read_image` instruction. Documents are uploaded via native `fileUploads` and sent as `{type:"file", receiptId}`. Native admission replaces them with durable attachment refs in the real `user/message` event.
- Only authorized input/workspace roots; regular files, no symlink/reparse escape; extension + byte signature must match `.png/.jpg/.jpeg/.webp/.gif`; image count ≤ `imageMaxFiles` (default 20, hard 64); file/total byte limits are finite transport/attachment limits. Order, safe name, bytes, and SHA-256 are part of the request payload hash.
- Model image modality: when native model readback + `llm.resolveModelInfo` are available and the effective model's `inputModalities` excludes `image`, the bridge fails before prompting with `IMAGE_MODEL_UNSUPPORTED` (400, reason `MODEL_DOES_NOT_SUPPORT_IMAGES`). Otherwise native `sessionController.prompt` admission is authoritative; native `session/attachment-invalid` maps to `IMAGE_MODEL_UNSUPPORTED` or `IMAGE_INPUT_REJECTED` and the request state becomes `failed`. No path-text/read_image fallback is ever used.
- Same `requestId` with the same text/input/files/image order and bytes replays without re-prompting; changed bytes/names/order conflicts with `REQUEST_ID_CONFLICT`. Error codes for explicit `images[]`: `IMAGES_INVALID`, `IMAGE_PATH_INVALID`, `IMAGE_UNSUPPORTED_TYPE`, `IMAGE_TYPE_MISMATCH`, `IMAGE_TOO_LARGE`, `IMAGE_UNREADABLE`, `IMAGES_TOO_MANY`, `INPUT_PATH_NOT_AUTHORIZED`, `INPUT_TOTAL_TOO_LARGE`. Legacy `inputFiles[].as="image"` keeps its existing `INPUT_*` error codes.

### Delivery modes and abort semantics

- `send` accepts `mode: "send" | "queue" | "steer"` (default `send`) and optional `inReplyTo` / `--in-reply-to <messageId>` stored and returned for explicit correlation. `send` remains idle-only (`SESSION_BUSY` when a turn is open); `queue` maps to native next-turn followup; `steer` maps to native next-step steering. Explicit queue/steer do not use the per-session idle-send flight slot. Dispatch task `mode` supports `send|queue|steer` (target tasks can add an addendum while running).
- `send`/request responses now include `final`, `finalAvailable`, `partial`, `stopped`, `stopCause`, `abortCause`, `errorCode`, `retryable`, `retryAfterMs`, `nativeErrorCode`, `deliveryMode`, `inReplyTo`. `replyAvailable` is true when public text was preserved even if non-final.
- Terminal states: `completed`/`completed_no_text` are final; `aborted` (native reason `aborted`, e.g. stop), `failed` (native reason `error`; e.g. `NATIVE_RATE_LIMITED` or `NATIVE_TURN_FAILED`), `interrupted`, `ended` are distinct non-final outcomes. `completed_no_text` is never used for aborted/failed turns. Committed public assistant partial text is preserved in `reply` and history but is marked `partial:true`, `final:false`, `finalAvailable:false`; artifacts are `unavailable` with `TURN_REASON_NOT_COMPLETED`. No hidden reasoning or raw provider error text is returned.
- `continue` is always an explicit new turn/request (new `requestId`); there is no same-turn pause/resume. The old aborted/failed request keeps its partial result and remains non-final.
- Prompt rejection before admission (native 429/rate limit or attachment/model rejection) is recorded as terminal `failed` with explicit HTTP 429/400, `retryable`/`retryAfterMs` where applicable, and is not auto-retried. Uncertain prompt failures remain `uncertain`/`PROMPT_FAILED` fail-closed and must not be retried with a new ID.

### Proactive messages: native `message_dot` tool + local inbox

- Plugin registers the restricted DSH tool `message_dot` through `ctx.tools` when the host provides the service. Arguments: `messageId` (stable ID, `^[A-Za-z0-9._:-]{8,100}$`), `kind` (`clarification|risk|decision|progress`), `text` (1..4000 chars, no disallowed control chars), optional `requestId`/`operationId` alias, optional `turn`. Output: `{accepted, duplicate, messageId, requestId, sessionId, turn, kind, cursor}`.
- Scope is enforced from the live agent's durable events: the turn must be active, the session must be the tool's agent session, and `requestId` must be a bridge-authorized user message in that same turn (send/control prompt). Direct/foreign turns → `NOT_AUTHORIZED`; wrong turn → `TURN_MISMATCH`; invalid/foreign request → `SCOPE_MISMATCH`. Each bridge request accepts at most 50 messages (51st → `MESSAGE_LOOP_GUARD`; exact replays of existing `messageId` still return `duplicate:true`). No recursive task/turn is created.
- Local inbox endpoints: `messages` (long-poll; `afterCursor`, `waitSeconds` 0..30, `limit` 1..100, filters `sessionId`/`requestId`/`kind`, `includeAcked`); `messages-ack` (`messageIds` max 100 and/or `upToCursor`). Events include `hostId, messageId, requestId, sessionId, turn, kind, text, cursor, createdAt, observedAt, acked, ackedAt`; acked messages are pruned after 7 days (unacked retained; no message count cap). Inbox corruption returns 503 only for message endpoints; core send/create/control remain available.
- Dot replies are ordinary `send --mode steer|queue --in-reply-to <messageId>` requests; they create a new turn/request (native queue/steer), never a recursive task. The original task keeps its own requestId. Use the same reply requestId for replay.

### Dispatch batches and dispatch-status

- `dispatch` accepts `batchId` (or alias `correlationId`; auto-generated `batch-<uuid>` if absent) and returns `batchId, correlationId, batchProtocol:1, batchSegmentIndex, batchSegmentReplay, batchTaskCount, batchSegmentCount, taskIds, batch, tasks` plus per-task results. Tasks include optional `images`, `mode`, `createWorkspace`, `model` (new sessions only); task IDs must be unique within a batch; same ID in a later segment must carry the same payload or returns `DISPATCH_BATCH_TASK_CONFLICT`.
- One dispatch call = one finite transport segment. Repeat/extend with the same `batchId` for more tasks; all tasks in a segment launch concurrently (no worker pool/cap) and per-task failures are isolated. `POST /v1/dispatch-status {batchId}` returns durable per-task `sendState/createState/inFlight/turn/turnReasonKind/stopped`, segments, and task IDs; state survives restart. Unknown batch → 404 `DISPATCH_BATCH_NOT_FOUND`; corrupt store → 503 before any task runs. Replaying a segment does not duplicate creates/prompts.
- Client: `dispatch --request-file <json> [--batch-id <id>]`; `dispatch-status --batch-id <id>`.

### Optional signed HTTP forwarder (disabled by default)

- Config `messageForwarder: {enabled:true, url, secretFile, timeoutMs?, maxAttempts?, retryDelayMs?}` with `secretFile` a single safe filename inside the bridge data dir (`<dataDir>/<secretFile>`, secret ≥16 chars). Disabled by default; no URL/secret is returned in status; no network occurs while disabled. Transport policy: external destinations MUST be HTTPS; plain HTTP is allowed only for explicit loopback mocks (`127.0.0.1`, `localhost`, `[::1]`); any other HTTP is rejected with `FORWARDER_HTTP_NOT_ALLOWED` (forwarder disabled/not sent). Requests use `fetch(..., {redirect:"error"})`: any 3xx redirect is blocked (`REDIRECT_BLOCKED`, failed, no retry) so the signed body/headers are never followed to another origin. `status/doctor.messageForwarder` reports `enabled, mode (disabled|configured|degraded), delivered, failed, pending, lastErrorCode, maxAttempts`.
- When enabled, new `message_dot` events are POSTed as JSON `{protocol:1, eventId, hostId, hostLabel, messageId, requestId, sessionId, turn, kind, text, cursor, createdAt, source:"dsh-dot-bridge"}` with headers `x-dsh-dot-event-id`, `x-dsh-dot-host-id`, `x-dsh-dot-timestamp`, `x-dsh-dot-signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + rawBody)>`.
- Bounded retry: default 3, hard 5 attempts; 2xx = Ack; non-2xx/network/timeout recorded by stable code; after attempts exhausted the delivery is `failed` and never retried automatically. `REDIRECT_BLOCKED` and `FORWARDER_HTTP_NOT_ALLOWED` are non-retryable configuration errors. A small durable outbox (`message-forwarder.json`, metadata only) resumes pending deliveries with remaining attempts after restart. Delivery is at-least-once; consumers should dedupe on `eventId`/`messageId`. Local inbox/ACK does not depend on forwarding. A local loopback mock is used in tests; no external network/relay/Dot deployment is performed or claimed.

### Client exit codes (updated)

- 0: success, including final `completed`/`completed_no_text`, accepted `wait=0`, or long-poll with messages/events.
- 1: usage/local config/transport/host selection errors (including `HOST_NOT_FOUND`, `HOST_IDENTITY_MISMATCH`).
- 2: bridge semantic error.
- 3: non-final send/control outcome (`aborted`, `failed`, `interrupted`, `ended`, timeout, correlation conflict), bounded long-poll timeout with no items, or dispatch with per-task errors.
- Installer (not client) exit codes: 0 active+source version verified (or dry-run); 10 endpoint not present/restart required; 11 explicit probe failure; 12 installed files written but running module reports a different/older version → RESTART REQUIRED / NOT EFFECTIVE YET.

## Reversible session archive/unarchive, archived gating, delete boundary

Status: archive contract retained in `0.8.2-staged`. Live synthetic `archive` → `unarchive` → `archive` and one further archive succeeded; active-refusal races, archived gating, owner/opt-in/delete refusals and persistence are covered by mock/synthetic tests. See `docs/SESSION-MANAGEMENT.md` for the user flow, safety gates and limits.

### Commands and flags

- `archive --id <full sessionId> --owner <owner-identity> [--expect-title <exact title>] [--expect-cwd <path>] [--request-id <id>]`
- `unarchive --id <full sessionId> --owner <owner-identity> [--expect-title <exact title>] [--expect-cwd <path>] [--request-id <id>]`
- `list ... [--include-archived] [--archived-only]` (also request fields `includeArchived`, `archivedOnly`).
- `delete` — refusal diagnostic only: exits `2` with `SESSION_DELETE_UNSUPPORTED`, **no bridge call, no
  native call, no filesystem change**. No `--confirm-*`/acknowledgment flag exists or enables it.
- `--title`/`--target` are rejected for `archive`/`unarchive` (`SESSION_ID_ONLY`); only the exact full
  session ID is accepted. `--owner` is required and is an owner-chosen **non-secret** authorization label
  (not the bridge token, not a password). Client-side malformed input exits `1` with the same codes the
  bridge uses (`SESSION_ID_REQUIRED`, `SESSION_ID_INVALID`, `SESSION_ID_ONLY`,
  `OWNER_IDENTITY_REQUIRED`, `OWNER_IDENTITY_INVALID`, `EXPECTED_TITLE_INVALID`,
  `EXPECTED_CWD_INVALID`, `BAD_REQUEST_ID`).

### `archive` / `unarchive` request → `/v1/session-archive` / `/v1/session-unarchive`

Flat payload (contract v1):

```json
{
  "sessionId": "<full-session-id>",
  "ownerIdentity": "<owner-identity>",
  "expectedTitle": "<optional exact title>",
  "expectedCwd": "<optional cwd>",
  "requestId": "session-op-0001"
}
```

- `ownerIdentity` must equal the locally configured `sessionManagement.ownerIdentity` (non-empty label,
  max 80 chars); absent/empty/invalid config → `403 SESSION_MANAGEMENT_DISABLED` (details may include
  `configError`); missing/invalid payload field → `400 OWNER_IDENTITY_REQUIRED`/`OWNER_IDENTITY_INVALID`;
  mismatch → `403 OWNER_IDENTITY_MISMATCH`.
- Target validation: exact full session ID only (`SESSION_ID_REQUIRED`/`SESSION_ID_INVALID`/
  `SESSION_ID_ONLY`), must exist on the selected host (`404 SESSION_NOT_FOUND`; no cross-host lookup),
  not deny-listed (`403 TARGET_DENIED`), cwd inside `allowedWorkspaceRoots`
  (`403 SESSION_TARGET_NOT_AUTHORIZED`), not a sub-agent session (`403 SESSION_SUBAGENT_UNSUPPORTED`;
  target resolves to a sub-agent-origin session or has non-empty `parentSessionId`).
- `expectedTitle`/`expectedCwd` are optional strict stale-target guards (title max 2000 chars, cwd max
  4000 chars): invalid shape → `400 EXPECTED_TITLE_INVALID`/`EXPECTED_CWD_INVALID`; mismatch →
  `409 EXPECTED_TITLE_MISMATCH`/`EXPECTED_CWD_MISMATCH` with **nothing written**. `expectedCwd` is compared
  after path normalization/realpath when possible.
- `requestId` is optional; if omitted the bridge generates `dot-<uuid>` and echoes it in the response.
- Active work: the bridge calls native `workspaceRegistry.archiveSession(sessionId)` **without**
  `stopActivity` and never sets `stopActivity:true`. Native `workspace/session-active` (running turn incl.
  awaiting approval/answer, running/stopping jobs, running sub-agent descendants, armed schedules) maps to
  `409 SESSION_ACTIVE` with details `activityKinds` (`turn`/`subagent`/`job`/`schedule`),
  `stopped:false`, `interrupted:false`, `native:true` (native refusal), `changed:false`, `verified:false`;
  **nothing is archived and nothing is stopped or interrupted**. Wait for the work to finish or let the
  owner explicitly stop it; never stop a turn just to archive. `native.stopActivity` is always `false`.
- `unarchive` calls native `workspaceRegistry.unarchiveSession(sessionId)` and is idempotent for an already
  active session (native no-op, reported as `changed:false`/`alreadyInState:true` with verified readback).
- No filesystem, GUI, or ACP action is ever performed for archive/unarchive/delete; `filesystemTouched` is
  always `false`, and session logs/history are never deleted.

### `archive` / `unarchive` response (contract v1)

```json
{
  "action": "archive",
  "requestId": "session-op-0001",
  "sessionId": "<full-session-id>",
  "title": "<actual title>",
  "cwd": "<actual cwd>",
  "owner": { "identity": "<owner-identity>", "authorized": true },
  "expected": { "title": "<title-or-null>", "cwd": "<cwd-or-null>", "titleMatched": true, "cwdMatched": true },
  "before": { "archived": false },
  "after": { "archived": true },
  "archived": true,
  "changed": true,
  "alreadyInState": false,
  "replayed": false,
  "deduplicated": false,
  "recovered": false,
  "verified": true,
  "reversible": true,
  "irreversible": false,
  "activeWork": { "stopped": false, "interrupted": false, "activityKinds": [] },
  "stoppedActiveTurn": false,
  "filesystemTouched": false,
  "verification": {
    "verified": true,
    "checkedAt": "<iso>",
    "source": "workspaceRegistry.archivedSessionIds",
    "archived": true,
    "archiveSetSize": 1,
    "sessionFound": true
  },
  "native": { "service": "workspaceRegistry", "method": "archiveSession", "stopActivity": false, "called": true },
  "warnings": []
}
```

- `unarchive` has `action:"unarchive"`, `native.method:"unarchiveSession"`, `before.archived:true` →
  `after.archived:false`.
- `verified`/`verification.verified` is `true` only when the readback of
  `workspaceRegistry.archivedSessionIds` matches the intended state. The full returned archive set is not
  exposed (privacy): only `archiveSetSize` (total host archived-set size), `archived`, and `sessionFound`.
- `recovered:true` = the operation was finalized via readback or **one** bounded native retry after a prior
  error/crash/uncertain state (including a post-write native error); `native.called` reports whether that
  request invoked the native method (`native.method` is `null` when no native call was needed because the
  desired state already held). `uncertain` is `false` on success responses; uncertain *errors* carry
  `uncertain:true` in their error details. `warnings` may include `native_error_after_write_verified`
  (native call reported an error but readback confirmed the write) or `state_drift_after_replay` (a replay
  found the state changed after the original operation; `verified:false`).
- Replay of a `completed` record re-reads current state (`changed:false,replayed:true`, `native.called:false`,
  `alreadyInState:true` when verified); replay of a `failed` record throws the same terminal error
  (`SESSION_NOT_FOUND`/`SESSION_ACTIVE`/`SESSION_ARCHIVE_FAILED`/`SESSION_UNARCHIVE_FAILED` with
  `replayed:true` in details).
- Client exit: `0` only when verified; `3` when the bridge returns `200` with `verified:false`
  (e.g. state drift after replay); `2` for bridge errors (including `..._UNCERTAIN` 502); `1` for local
  validation/transport.

### Idempotency and the durable operation store

- Archive/unarchive require the bridge's durable operation store `session-operations.json` (in the
  owner-only bridge data dir). A missing file is fine and is created; a corrupt or unwritable store fails
  closed with `503 SESSION_MANAGEMENT_STORE_UNAVAILABLE` **before** any native call. Do not delete or
  hand-edit store files.
- State-idempotent: archiving an already-archived session, or unarchiving an already-active session, is a
  verified `changed:false`/`alreadyInState:true` no-op.
- With `requestId`: same ID + same payload after completion → `replayed:true, deduplicated:false` (no
  re-apply); concurrent same-ID join → `replayed:true, deduplicated:true` with `native.called:false`,
  `native.method:null` on the joiner (that request did not call native); same owner + different
  payload/action/session or another operation kind → `409 REQUEST_ID_CONFLICT`. A wrong owner is always
  `403 OWNER_IDENTITY_MISMATCH` (owner authorization precedes requestId conflict/regex).
- Replaying a prior `pending`/`uncertain` record is **not** a 409: the bridge reads back state; if the
  desired state already holds it finalizes `200` with `replayed:true, recovered:true`; otherwise it
  performs **exactly one** bounded native retry and finalizes as `200` (`recovered:true`) or terminal `502`
  (`SESSION_ARCHIVE_FAILED`/`SESSION_UNARCHIVE_FAILED`, or `..._UNCERTAIN` if readback itself throws). No
  unlimited retries.

### Archived-session gating and list visibility

- `list` hides archived sessions by default (`includeArchived:false`); `includeArchived:true` includes them
  with `archived:true` per row; `archivedOnly:true` returns only archived rows (`archivedOnly` wins if both
  are true). Response: `sessions` rows (with `archived:boolean`, sliced by `limit`), `total` = filtered row
  count before the limit, `archivedCount` = total host archived-set size (independent of query/filters),
  and `archivedStateReadable` (false if the native archive set could not be read).
- `resolve`/`session` include `archived:boolean` (top-level and on the `session` object) and still work on
  archived sessions; `history`, `queue`, `request`, `control-status` remain read-only available.
- `send` and **all** `control` mutations (`queue`/`steer`/`withdraw`/`promote`/`stop`/`continue`/`pause`/
  `resume`) on an archived session return `409 SESSION_ARCHIVED` before any prompt/native mutation; dispatch
  tasks targeting an existing archived session reject per task through the same send path. `unarchive`
  first (with owner authorization), then retry the work explicitly. Native behavior even without the bridge
  guard: a `session.prompt` to an archived session may be accepted but the `agent/pre-step` gate rejects
  the step, the turn ends with `turn/end.reason.kind="blocked"`, claimed messages are discarded, and no
  model request happens — never treat "send to archived silently does nothing" as a usable path.
- Archive drops the session's pin; `unarchive` does not restore it. Native activity check + archive write
  are **not atomic** (TOCTOU): a turn starting in the gap may run one step, while later model steps are
  blocked. Report "active refused; archive blocks subsequent steps; in-flight step may finish", not "no
  work at all after archive". Native `unarchiveSession` is idempotent with no existence check (unknown/
  not-archived ID is a harmless no-op); the bridge validates the exact target first, so unknown targets
  return `404 SESSION_NOT_FOUND` here.

### Status / doctor snapshot

Both `status` and `doctor` expose `sessionManagementProtocol: 1` and:

```json
"sessionManagement": {
  "protocol": 1,
  "enabled": true,
  "configError": null,
  "ownerIdentityConfigured": true,
  "archiveSupported": true,
  "unarchiveSupported": true,
  "nativeService": "workspaceRegistry",
  "nativeDeleteSupported": false,
  "deleteSupported": false,
  "stopActivityUsed": false,
  "store": { "file": "session-operations.json", "available": true, "corrupt": false, "count": 0 }
}
```

`enabled` requires a valid local owner identity **and** an available/uncorrupted operation store;
`ownerIdentityConfigured` reflects config only; `configError` is `null` or
`SESSION_MANAGEMENT_CONFIG_INVALID`. `nativeDeleteSupported`/`deleteSupported` are always `false`;
`stopActivityUsed` is always `false`.

### Validation precedence (0.7, stable)

1. Local transport/auth → `401 UNAUTHORIZED`.
2. Feature config (`sessionManagement.ownerIdentity` absent/empty/invalid) → `403 SESSION_MANAGEMENT_DISABLED`.
3. Payload shape / explicit-ID-only / `sessionId` → `SESSION_ID_ONLY`/`SESSION_ID_REQUIRED`/`SESSION_ID_INVALID` (400).
4. `ownerIdentity` required/invalid (400) → **owner match** (`403 OWNER_IDENTITY_MISMATCH`). Owner authorization
   is checked **before** expected-guard value validation, requestId regex/conflict, capability check, and
   target lookup: a wrong owner on a reused/malformed requestId or unknown session is still 403.
5. Expected guard value shape (`EXPECTED_TITLE_INVALID`/`EXPECTED_CWD_INVALID`) and requestId regex
   (`BAD_REQUEST_ID`) → 400.
6. Operation store availability (`503 SESSION_MANAGEMENT_STORE_UNAVAILABLE`) → requestId conflicts
   (`409 REQUEST_ID_CONFLICT`; only with the correct owner and different payload/action/session or another
   operation kind).
7. Native capability absent (`501 SESSION_ARCHIVE_UNSUPPORTED`/`SESSION_UNARCHIVE_UNSUPPORTED`) — checked
   **before** target lookup/list, so no list/inspect/native call happens.
8. Target lookup/scope: `502 SESSION_LOOKUP_FAILED`, `404 SESSION_NOT_FOUND`, `403 TARGET_DENIED`/
   `SESSION_TARGET_NOT_AUTHORIZED`/`SESSION_SUBAGENT_UNSUPPORTED`.
9. Expected guard comparison (`409 EXPECTED_TITLE_MISMATCH`/`EXPECTED_CWD_MISMATCH`; nothing written).
10. Native active-work refusal (`409 SESSION_ACTIVE`; nothing written/stopped).
11. Native failure/readback (`502 ..._FAILED`/`..._UNCERTAIN`, or `200` with `verified:false`).

`..._UNCERTAIN` and failure error details include `changed:false`, `verified:false`, `uncertain`/`state`/
`replayed` and, where applicable, `activityKinds`/`native`.

### Error codes (0.7)

| Code | HTTP | Meaning |
| --- | --- | --- |
| `SESSION_MANAGEMENT_DISABLED` | 403 | No/empty/invalid `sessionManagement.ownerIdentity` in local config (fail-closed; details may include `configError:"SESSION_MANAGEMENT_CONFIG_INVALID"`). |
| `OWNER_IDENTITY_REQUIRED`, `OWNER_IDENTITY_INVALID` | 400 | Missing/empty or malformed `ownerIdentity` (client also validates: exit 1). |
| `OWNER_IDENTITY_MISMATCH` | 403 | `ownerIdentity` does not match local config (checked before expected/requestId validation, requestId conflict, capability, and target lookup). |
| `SESSION_ID_REQUIRED`, `SESSION_ID_INVALID`, `SESSION_ID_ONLY` | 400 | Full session ID missing/invalid, or `--title`/`--target` shortcut used (client also validates: exit 1). |
| `SESSION_NOT_FOUND` | 404 | No such session on the selected host. |
| `TARGET_DENIED` | 403 | Session is on the local deny list. |
| `SESSION_TARGET_NOT_AUTHORIZED` | 403 | Session cwd is outside `allowedWorkspaceRoots`. |
| `SESSION_SUBAGENT_UNSUPPORTED` | 403 | Target is a sub-agent session (`parentSessionId` non-empty / subagent-origin). |
| `EXPECTED_TITLE_INVALID`, `EXPECTED_CWD_INVALID` | 400 | Malformed guard value (client also validates: exit 1). |
| `EXPECTED_TITLE_MISMATCH`, `EXPECTED_CWD_MISMATCH` | 409 | Guard mismatch; nothing written. |
| `SESSION_ACTIVE` | 409 | Active turn/job/subagent/schedule; nothing archived, nothing stopped. Details: `activityKinds`, `stopped:false`, `interrupted:false`, `native:true` (native refusal), `changed:false`, `verified:false`. |
| `SESSION_ARCHIVED` | 409 | `send`/control mutation/dispatch target refused because the session is archived. |
| `REQUEST_ID_CONFLICT` | 409 | Same (correct-owner) `requestId` with a different payload/action/session/other operation kind; wrong owner is `OWNER_IDENTITY_MISMATCH` (403). |
| `SESSION_ARCHIVE_UNSUPPORTED`, `SESSION_UNARCHIVE_UNSUPPORTED` | 501 | Host's workspace registry lacks the native method; checked before target lookup/list (no list/inspect/native call). |
| `SESSION_DELETE_UNSUPPORTED` | 501 | Delete is unavailable: `/v1/session-delete` always refuses (no native/FS/list action, details include `available:false`, `nativeSessionDelete:false`, `nativeApi:null`, `deleted:false`, `filesystemTouched:false`, `guiOrAcpFallback:false`); CLI `delete` refuses locally (exit 2, no bridge call). |
| `SESSION_ARCHIVE_FAILED`, `SESSION_UNARCHIVE_FAILED`, `SESSION_ARCHIVE_UNCERTAIN`, `SESSION_UNARCHIVE_UNCERTAIN`, `SESSION_LOOKUP_FAILED` | 502 | Native failure, lookup failure, or unverifiable readback. UNCERTAIN errors carry `uncertain:true` in details; a terminal FAILED/ACTIVE/NOT_FOUND record is replayed as the same error on same-ID retry. |
| `SESSION_MANAGEMENT_STORE_UNAVAILABLE` | 503 | `session-operations.json` corrupt/unwritable; fail closed before native. |
| `BAD_REQUEST_ID`, `BAD_USAGE` | 400 | Malformed request; fix and retry. |

### Delete boundary

Native research (DSH `0.2.0-rc.2`) found **no native session-delete API**: `sessionController`/`session`
expose no archive/unarchive/delete; native docs state “No Session deletion — sessions can be archived but
never deleted … Workspace registration deletion does not delete Sessions.” (`dsh-client-ui-workspace`),
removal never deletes data and session deletion is a “separate, absent capability” (`dsh-workspace`),
“No deletion or retention API” (`dsh-session-persistence`), and `dsh-acp` lists session deletion as outside
ACP. `workspace.delete` only unregisters a workspace while retaining files/sessions; only out-of-band
backend pruning exists. The bridge never deletes session files/dirs and never fakes deletion via
filesystem, GUI, or ACP. `POST /v1/session-delete` with any valid JSON object always returns
`501 SESSION_DELETE_UNSUPPORTED` with details `{available:false, nativeSessionDelete:false, nativeApi:null,
deleted:false, filesystemTouched:false, guiOrAcpFallback:false, alternatives:['/v1/session-archive',
'/v1/session-unarchive']}` and no mutation/native/filesystem/list action (non-object bodies are rejected
at the HTTP layer with 400). A future controlled delete
would require a real native API plus explicit session ID, verifiable title **and** cwd, irreversible
acknowledgment/second confirmation, owner identity, active/deny/out-of-scope refusal, explicit irreversible
warning, and readback verification — none of that is implemented or exposed in `0.8.2-staged`.

### Real-field caution: `control stop` timeout / HTTP 500

A `control stop` call can time out or return HTTP 500 in the field. That is **not** a confirmed stop.
Diagnose before retrying: `control-status --request-id <id>`, `session --id <sid>`, and `queue --id <sid>`
show whether the turn actually ended (`aborted`/`ended`) or is still running. Decide with the owner; never
blindly repeat `stop`. **Archive (reversible) is the preferred way to hide a finished session**; stop is
runtime control, not a hiding mechanism. A synthetic stop/continue turn was live-verified; high-load
stop/HTTP500 behavior and the historical 0.6 high-load stop failure are **not** claimed fixed.

Known historical high-load stop risk (**not fixed**; stop semantics unchanged): a
high-concurrency `control stop` returned a **pre-admission 500 INTERNAL**; the control record was **not
persisted**; the audit pointed to a likely native session-list timeout. That was **not a successful stop** —
do not report it as stopped; `control-status` will not show a persisted record; verify `session`/`queue` and
treat it as "stop not accepted/confirmed"; never blindly retry. Archive/unarchive is not a substitute for
stop and does not change stop/continue behavior.

### Native source basis and unverified scope

- Native archive/unarchive live on the workspace registry (`workspaceRegistry.archiveSession(sessionId,
  {stopActivity?}) → {archivedSessionIds}`, `workspaceRegistry.unarchiveSession(sessionId) →
  {archivedSessionIds}`, readback via `archivedSessionIds`), **not** on `sessionController`; the bridge uses
  them directly and verifies readback. Native archive refuses active work as `workspace/session-active`
  unless `stopActivity:true`, which the bridge never uses (native's GUI stop-and-archive path is not
  exposed). Archive drops pin; unarchive does not restore it. Native activity check + archive write are not
  atomic (TOCTOU), so a step starting in the gap may run; archive blocks subsequent model steps. Native
  archived gate: `agent/pre-step` rejects an archived session/descendant; a late wake ends `blocked` with
  no model request.
- Native has **no per-session owner/identity/ACL** and its RPC auth is single-operator transport (launch
  token + cookie + Host/Origin); archive/unarchive authorization is therefore purely the bridge's own
  token/config/deny/roots/ownerIdentity. Do not claim a native owner check exists.
- Live synthetic verified in `0.8.2-staged`: archive + readback, unarchive restore, re-archive, and one further session archive; delete refusal is local/diagnostic only. **Mock/synthetic only**: active-refusal races, archived gate/late wake, list filtering, restart persistence, wrong-owner/opt-in/`enabled:false`, and owner-identity config loading. High-load stop/HTTP500 and the historical 0.6 high-load stop failure are unverified/not claimed fixed.

## Heartbeat, stop recovery, create reconciliation

Client v5 is unchanged: **no new CLI command**. Error codes / new receipt fields below are additive;
old commands keep their baseline JSON/exit behavior.

### Heartbeat (existing messages/messages-ack only)
- No `/v1/heartbeat`, `/v1/heartbeat-ack`, `/v1/heartbeat-tick` or `/v1/heartbeat-config` endpoint exists
  (unknown actions return 404 `NOT_FOUND`). Heartbeat events are ordinary inbox events read via `messages`
  (optionally `kind:"progress"`) and ACKed via `messages-ack`; long-poll `waitSeconds` wakes on append.
- Event (only when `heartbeat:true`): `kind:"progress"`, `heartbeat:true`, `reportToUser:false`,
  `state:"running"`, `recordState` (real send/control record state or null), `heartbeatSeq` (>=1),
  `observedAt`, `lastVisibleProgress:null|{seq,kind:"assistant_message",excerpt?,length,at}`.
  `text` is exactly `heartbeat: task <requestId> still running (turn <turn>, state running, observed <iso>); routine liveness event only`
  (no excerpt/private body). `messageId = "hb-" + sha256(requestId|sessionId|turn|heartbeatSeq).slice(0,32)`.
  `excerpt` is omitted when `heartbeat.publicExcerptChars=0`; only public `assistant/message` `type:"text"` blocks
  after the active turn start are used. Heartbeats are never sent to `messageForwarder` and never set
  `reportToUser:true`; treat them as liveness observation only (not completion, not a user-visible answer).
- `status` and `doctor` carry `heartbeatProtocol:1` and `heartbeat:{protocol,enabled,intervalMs,throttleMs,
  effectiveIntervalMs,maxTasksPerTick,publicExcerptChars,retainPerRequest,timerRunning,timerSource,
  delivery:"local-inbox-only",localOnly:true,externalRelay:false,trueWake:false,activeCandidates,emittedTotal,
  skippedTotal,recoveredTotal,lastTickAt,lastErrorCode,storedEvents,unackedEvents,store:{file:"heartbeat-state.json",
  available,corrupt,count}}`. Doctor checks `heartbeatStore`/`heartbeatTimer` and `ready.heartbeat`; stores include
  `heartbeatStateCount`/`heartbeatStateStoreCorrupt`. `timerSource` is `cordis-interval` or `raw-setinterval` (or null). Since 0.8.1, if native `host.interval` throws,
is missing, or returns an incompatible disposer, the bridge falls back to raw `setInterval` (unref + clear) and
reports `timerSource:"raw-setinterval"`/`timerRunning:true`; partially registered native callbacks are mode+generation
inert (no duplicate ticks) and cleanup disables native/raw callbacks. If both native and raw registration fail,
`timerRunning:false`/`timerSource:null` and the bridge still starts; `doctor.ready.heartbeat` reflects this.
- The ordinary 50-message-per-request loop guard counts non-heartbeat messages only; heartbeats are bounded by
  `heartbeat.retainPerRequest` (oldest heartbeat events pruned; `prunedCursor`/`cursorExpired` advance). A failed
  heartbeat append appends nothing and never rewrites a corrupt `heartbeat-state.json`; normal messages, completion
  outbox, and send/request records are not rewritten by heartbeat ticks.

### Stop: pre-admission errors, status, retry, and success proof
- New explicit error codes: `504 NATIVE_LIST_TIMEOUT` (list timeout; `timeoutKind:"list"`, `timeoutMs:10000`),
  `504 CONTROL_INSPECT_TIMEOUT` (pre-admission inspect; `timeoutKind:"inspect"`, `timeoutMs:15000`),
  `504 INSPECT_TIMEOUT` (read paths), and non-timeout `502 NATIVE_LIST_FAILED` / `CONTROL_INSPECT_FAILED` /
  `INSPECT_FAILED`. No raw native timeout/error message or 500 `INTERNAL` is returned; unknown internal errors
  return `500 {code:"INTERNAL",message:"internal bridge error"}` with a stable string audit class. Archive endpoints
  keep their `502 SESSION_LOOKUP_FAILED` wrapper; `/v1/messages` makes no native call.
- Pre-admission failure `details` include `requestId`, `action`, `stage:"pre_admission"`, `admissionStage`
  (`target_resolve`|`inspect`), `operationState:"unadmitted"`, `admissionState:"unadmitted"`, `serverBusy`,
  `errorClass` (`TIMEOUT|NATIVE_ERROR|POLICY|GUARD|STORE|ADMISSION`), `timeoutKind/timeoutMs` when applicable,
  `nativeErrorName`, `attempts` (1..3), `maxAttempts:3`, `attemptsRemaining`, `retryable`, `retryExhausted`,
  `safeToRetrySameRequestId`, `nativeCancelCalled:false`, `nativeMutationAttempted:false`, `nativeAccepted:null`,
  `recordPersisted:false`, `controlRecordPersisted:false`, `admissionPersisted:true`, `hint`.
  Transient list/inspect failures/timeouts are retryable while `attempts<3`; the 4th unadmitted POST for that ID
  returns `429 CONTROL_ADMISSION_RETRY_EXHAUSTED` (no native call). Policy/guard refusals are final
  (`retryable:false`, `safeToRetrySameRequestId:false`, no 429). Concurrent same-ID joins the claim; `control-status`
  reads are unlimited and consume no attempt. No automatic retries.
- `control-status` on an unadmitted-only ID returns **200** (never 404), with `state` in
  `unadmitted|server_busy|inspect_pending|uncertain` (stop uncertain: `stop_uncertain`), `operationState`,
  `admissionState`, `admissionStage`, `admissionPersisted:true`, `controlRecordPersisted:false`, `recordPersisted:false`,
  `observed:false`, `liveAvailable:false`, `inFlight`, `nativeAccepted`, `nativeCancelCalled`,
  `nativeMutationAttempted`, `stopAttribution`, `stopConfirmed:false`, `turnAbortedUnattributed:false`, `turnEnded:false`,
  `turnEndReasonKind:null`, `turn:null`, expected/turn/request fields, `serverBusy`, `retryable`,
  `safeToRetrySameRequestId`, `automaticRetry:false`, `attempts/maxAttempts/attemptsRemaining`, `errorCode`,
  `errorClass`, `lifecycle:[]`, `nextSeq:null`, `waitedMs`, `timedOut`, `stoppedWaiting`. 404
  `CONTROL_OPERATION_NOT_FOUND` remains only for never-persisted/never-in-flight IDs. Admitted records keep the
  baseline receipt plus `operationState`, `admissionState`, `admissionPersisted`, `recordPersisted:true`,
  `controlRecordPersisted:true`, `attempts/maxAttempts`, `serverBusy`, `retryable`, `safeToRetrySameRequestId`,
  `automaticRetry:false`, `nativeCancelCalled`, `nativeMutationAttempted`, `stopAttribution`, `stopConfirmed`,
  `turnAbortedUnattributed`, `observationError|null`, `awaited`. `control-status` is read-only and never rewrites
  recorded state or admits operations.
- Stop success/uncertainty: `state:"stopped"`/`stopConfirmed:true` **only** when `nativeAccepted===true` and an
  observed turn/end `reasonKind==="aborted"`. `nativeAccepted:true` with open turn => `stop_accepted`
  (`stopAttribution:"native_cancel_accepted_awaiting_turn_end"`); completed => `turn_completed`; other end reason =>
  `stop_uncertain` + 502 `CONTROL_CANCEL_UNCERTAIN`. Turn aborted without confirmed cancel (external abort or
  unadmitted/guard-rejected pending) => `stop_uncertain`, `turnAbortedUnattributed:true`,
  `stopAttribution:"turn_aborted_unattributed"`, never stopped. `nativeCancelCalled:true` + `nativeAccepted!==true`
  with open turn => `stop_uncertain`, `stopAttribution:"cancel_outcome_uncertain"`; initial/replay 502
  `CONTROL_CANCEL_UNCERTAIN`; replay never cancels again and never auto-continues/resumes. `stop_failed` with open
  turn => 409 `CONTROL_OPERATION_FAILED` (baseline). Stop replay returns 200 only for `stopped/stop_accepted/
  turn_completed`; unobserved `pending_control/stop_uncertain/stop_failed` (and unobserved `turn_completed`) return
  504/502 observation error with `observed:false`, `liveAvailable:false`, `stopConfirmed:false`, `observationError`;
  `control-status` stays 200. `stopAttribution` stable values: `native_cancel_confirmed_turn_aborted`,
  `native_cancel_accepted_awaiting_turn_end`, `native_cancel_accepted_turn_completed`,
  `native_cancel_accepted_turn_ended_other_reason`, `turn_aborted_unattributed`, `cancel_outcome_uncertain`,
  `turn_completed_without_confirmed_cancel`, `turn_ended_without_confirmed_cancel`, `guard_rejected_no_cancel`,
  `not_attempted`, `observation_unavailable`.
- Admission store: separate `control-admissions.json` v1, no raw target/title/text/body/error. Admission-bound
  replay skips `listAll` and re-checks deny id/title via inspect meta, origin, cwd/root, archive; legacy 0.6/0.7
  control records without admission derive fallback/one guarded cancel. `control-operations.json` schema/states are
  unchanged for downgrade.

### Create: reconciliation fields, codes, and replay

> **0.8.2 supersedes the auto-adopt/retry wording below.** A single unbound candidate is never auto-adopted: any `candidateCount>0` (with usable baseline, no blocking same-cwd create) returns `409 CREATE_UNCERTAIN` with `verdict:"ambiguous"` and `requiresOwnerConfirmation:true`; `baseline_evidence` is a legacy created-record value only and is never emitted by 0.8.2. Replay is query-only and never starts a create/retry; only the original non-replay request can make the one bounded same-ID retry. A **retry-attempt** rejection never clears the record or claims "no side effect"; only a fresh first-attempt pre-session rejection is `CREATE_NATIVE_REJECTED` with pending cleared. See the 0.8.2 section at the end for the exact decision table.
- `create-requests.json` stays v1 with states `pending_create|created|uncertain`; additive fields include
  `intendedSessionId`, `nativeCreateAttempts` (0..2), `nativeCreateStartedAt`, `createCommittedAt`, `createPhase`
  (`pending|native_started|committed|failed_before_native`), `baseline` (bounded IDs/counts; no raw title/body),
  `titlePhase/effectiveTitleHash`, `modelPhase` (`not_requested|native_default|pending|applied|failed|uncertain`),
  `modelSelectionStartedAt/SettledAt/modelErrorCode`, `workspacePhase/workspaceAttachedAt`, `reconciliation`
  (`verdict`: `exact_id|baseline_evidence|owner_confirmed|ambiguous|not_found|insufficient|id_conflict|native_id_mismatch|none`; `baseline_evidence` is legacy-only in 0.8.2,
  `candidateCount`, `candidateSessionIds` <=5, `evidence`, `requiresOwnerConfirmation`, `confirmedByOwner`).
- Normal create: 200 with existing fields plus `createPhase:"committed"`, phase fields, `reconciled:false` (replay:
  `replay:true`, `created:false`, `deduplicated:true`). Post-commit title/model/workspace failure: **200**
  `{created:true, sessionId, createPhase:"committed", titlePhase, modelPhase, workspacePhase, warnings, replayable:true}`;
  state stays `created`; replay completes missing phases idempotently, never creates again. `createTimeoutMs`
  (default 30000, clamp 250..30000) and `modelSelectTimeoutMs` (default 15000, clamp 250..30000) are reported in
  status/doctor; `modelSelectionStartedAt/SettledAt` are separate from create phase timestamps.
- New error codes: `503 CREATE_BASELINE_UNAVAILABLE` (baseline list failure; `nativeCreateAttempted:false`,
  `sideEffectPossible:false`, `retryable:true`, `safeToRetrySameRequestId:true`), `409 CREATE_ID_CONFLICT`
  (intended ID already present or mismatch; no native create/adopt/send), `409 CREATE_NATIVE_REJECTED`
  (fresh **first-attempt** pre-session `gateway/bad-request`/`workspace/not-found`; no session side effect; pending cleared; same-ID fresh retry safe; a retry-attempt rejection keeps the record instead),
  and `409 CREATE_UNCERTAIN` with `details:{requestId,state:"uncertain",reason,reconciliation:{verdict,candidateCount,
  candidateSessionIds,requiresOwnerConfirmation},sideEffectPossible:true,retryable:false,safeToRetrySameRequestId:true,
  queryOnly:true,safeQuery,hint}`. `CREATE_UNCERTAIN` is never success; do not create a new requestId or guess by
  title/name/time. Replay same requestId + same payload queries native inspect/list first and is **query-only** (no
  new create/retry); only the original non-replay request may make one bounded retry with the same explicit ID when
  it is proven absent and `nativeCreateAttempts<2`; transient inspect/list failure stays uncertain (query only);
  present with mismatched cwd/preset => `CREATE_ID_CONFLICT`.
- Legacy records without `intendedSessionId`/`baseline` stay `CREATE_UNCERTAIN` (candidates <=5, owner confirmation
  required; no create retry, no auto-adopt). Replay-only additive `confirmedSessionId` (excluded from payloadHash;
  provide only in replay; invalid/unknown => 400 `INVALID_REQUEST`/`UNEXPECTED_FIELD`): after list+inspect verification
  (exists, exact cwd, `createdAt` in create window, ordinary, not archived/denied/out-of-root, not in baseline, preset
  consistent; optional title match) it becomes `owner_confirmed`/`reconciled:true`; completes only requested title/model
  phases and **never auto-sends**. Wrong cwd/time/pre-existing => 409 `CREATE_ID_CONFLICT`; unverifiable => 409
  `CREATE_UNCERTAIN`. `CREATE_REQUEST_ID_CONFLICT` / `CREATE_STORE_UNAVAILABLE` keep baseline meaning.
- Cross-request claim safety: candidates claimed by another create record (`sessionId`/`intendedSessionId`/
  `reconciliation.sessionId`) are never candidates. If **any** other create record in the same cwd exists (created or
  pending/uncertain), auto-adoption is disabled (removed globally in 0.8.2) and same-ID bounded retry is disabled: replay returns
  `409 CREATE_UNCERTAIN` with `reason:"CREATE_OTHER_CREATE_ACTIVE"`, `blockedByOtherCreate:true`,
  `otherSameCwdCreateCount`, and `verdict:"insufficient"|"ambiguous"` (candidates exclude claimed IDs); only the
  request's **own** intended ID present (exact_id) still commits. `confirmedSessionId` claimed by another request =>
  `409 CREATE_ID_CONFLICT` reason `CONFIRMED_ID_CLAIMED_ELSEWHERE`, `claimedByOtherRequest:true`,
  `conflictingRequestId` (unresolved/candidate-claimed => `claimedByOtherRequest:false`,
  `blockedByOtherUnresolvedCreate:true`); `details.sessionId` is null. This is fail-closed: a request whose create
  produced nothing in a workspace with other bridge create rows may stay `CREATE_UNCERTAIN`; recover with a new
  requestId or owner-verified `confirmedSessionId` only if a real session exists.
- `409 CREATE_STATE_MISMATCH`: a stored created row's native session is missing or its cwd changed; the bridge
  refuses to replace it or auto-send. Stable enrichment warnings (always with HTTP 200 `created:true` + phases,
  never uncertain): `TITLE_APPLY_FAILED|TITLE_UNVERIFIED|TITLE_TIMEOUT`,
  `MODEL_SELECTION_FAILED|MODEL_SELECTION_UNVERIFIED|MODEL_SELECTION_TIMEOUT`,
  `WORKSPACE_CREATE_FAILED|WORKSPACE_ATTACH_FAILED|WORKSPACE_UNVERIFIED|WORKSPACE_TIMEOUT`, and
  `CREATE_STATE_PERSIST_FAILED`. `409 CREATE_NATIVE_REJECTED` also covers a cwd-existing pre-session
  `WORKSPACE_CREATE_FAILED` (pending cleared; no session side effect; same-ID retry is fresh; details include
  `workspaceRegistrationPossible:true` because an idempotent workspace registration may remain; no session is created).
- `status`/`doctor` include effective `createTimeoutMs`, `modelSelectTimeoutMs`, and a safe `createReconciliation`
  snapshot (store counts incl. `created`/`pendingCreate`/`uncertain`/`legacyWithoutIntendedId`; no raw titles/bodies/real IDs);
  no raw title/body/error/real incident IDs in status/audit/store. Heartbeat/stop/create details and residual risks:
  repository `docs/HEARTBEAT-AND-RECOVERY.md` (not bundled in the Skill install).

---

## 0.8.2 — conservative create, guarded continuation, bounded heartbeat reads, explicit archive off, verify-history two-part check

This section is authoritative where it differs from the 0.8.0/0.8.1 text above.

### Create decision table (0.8.2)

| Situation | Result |
| --- | --- |
| Native returned the intended/actual ID with matching checks | 200 committed (`exact_id`; or actual ID with `native_id_mismatch`, committed without retry) |
| Explicit intended ID appears after delay/lost receipt | 200 committed (`exact_id`); replay first, no second create |
| Owner supplies verified `confirmedSessionId` on replay | 200 committed (`owner_confirmed`); never auto-sends; completes only requested title/model |
| Usable baseline, `candidateCount>0` (including exactly 1) and no blocking other create | 409 `CREATE_UNCERTAIN`, `reconciliation.verdict:"ambiguous"` (conservative "unbound candidates" bucket), `candidateCount`, `candidateSessionIds<=5`, `requiresOwnerConfirmation:true`; no adopt/send |
| Any other same-cwd create record (created or pending/uncertain) and no own exact ID | 409 `CREATE_UNCERTAIN`, `reason:"CREATE_OTHER_CREATE_ACTIVE"`, `blockedByOtherCreate:true`, `verdict:"insufficient"|"ambiguous"`; no adopt, no bounded retry |
| Baseline missing/unusable/overflow, or intended ID not found and attempts exhausted / replay | 409 `CREATE_UNCERTAIN` (`not_found`); no adopt; replay query-only |
| Inspect/list/archive read transient/unavailable during probe | 409 `CREATE_UNCERTAIN` (`insufficient`); no adopt/retry |
| Fresh first attempt rejected before session creation | 409 `CREATE_NATIVE_REJECTED`, pending cleared, same-ID fresh retry allowed; `workspaceRegistrationPossible` may be true; no session side effect |
| **Retry attempt** rejected after an earlier attempt may have succeeded | Record/intended ID/attempts kept; read-only reconciliation; never "no side effect"; no further retry; 409 `CREATE_UNCERTAIN` unless the intended ID is found |
| Intended ID present with wrong cwd/preset or confirmed candidate claimed elsewhere | 409 `CREATE_ID_CONFLICT` |

- `CREATE_UNCERTAIN` is never success. Replay the same requestId + same payload; do not mint a new ID, guess a title/name/time, or auto-send. `safeToRetrySameRequestId:true` means query-only replay, not a second create.
- `baseline_evidence` may appear only on replay/completion of a legacy 0.8.0/0.8.1 row; 0.8.2 never creates a new auto-adopt.

### Continue guards (0.8.2)

- A continuation requires an **observed stop**: native cancel accepted and an inspected `turn/end` with `reasonKind:"aborted"` (`observeControlRecord` => `stopped`). A stored `stop_accepted` **without** an observed aborted end, `stop_uncertain`, pending/no-cancel, or an external/unattributed abort => `409 STOP_NOT_CONFIRMED`; no prompt, no cancel. Once the abort is observed, the same confirmed stop record may continue (the on-disk record may still say `stop_accepted`), subject to stale/one-continuation rules. This applies to the first and any later continuation; the old "queue during stop_accepted" behavior is intentionally removed.
- Re-inspect before continuing: an active turn, any turn newer than the stopped expected turn, or queued `next-turn`/`next-step` input **inserted after the stop was accepted** (`pendingSeq > stop.acceptedSeq`) => `409 CONTINUE_STALE_STOP`; the continuation is not sent. Queued/steer items that existed **before** the stop are preserved FIFO and do not block a confirmed continuation (they run first; if such an item has already started a newer turn, the newer-turn rule rejects). A legacy stop record with no `acceptedSeq` is conservative: any queued item is stale. Cancel keeps pending inbox; preserve/drain it deliberately or use a new turn.
- **At most one continuation per stop:** concurrent different request IDs for the same stop, or a recovery-path re-entry after an earlier continuation attempt, => `409 CONTINUE_ALREADY_ATTEMPTED`; no second prompt. Rejected guards produce zero prompts/cancels; error codes are final for that attempt (do not mint IDs to bypass).
- **Prompt-uncertain recovery:** if the native `continue` prompt throws/does not acknowledge (`502 CONTROL_PROMPT_UNCERTAIN`, record `uncertain`, `nativeAccepted:null`, admission `nativeMutationAttempted:true`), same-requestId replay is **observation-only**: it never re-prompts and never overwrites the uncertain record with `failed`; if the message/turn is observed it finalizes, otherwise it returns `502 CONTROL_PROMPT_UNCERTAIN` with `details:{replay:true,observationOnly:true,state:"uncertain",nativeMutationAttempted:true,messageObserved:false,retryable:false,safeToRetrySameRequestId:false,automaticRetry:false}`. A different requestId for the same stop returns `409` with zero prompts: `CONTINUE_STALE_STOP` if the prompt actually landed and a newer/active turn is already observed, otherwise `CONTINUE_ALREADY_ATTEMPTED` (never retried). If the prompt never landed, confirm the idle state read-only and use a new `send` for a new turn; start a new stop cycle only after new work is stopped — never mint a new continue requestId for the old stop. Note: after `throwAfterAccept` + observation finalization the record may show delivered/completed/nativeAccepted:true while retaining `errorCode:"CONTROL_PROMPT_FAILED"` as attempt history; `state`/`nativeAccepted`/observation are authoritative and no second prompt is sent.
- Archive fence is rechecked immediately before the native prompt. A continuation whose native call was attempted but whose outcome is unknown is never retried; inspect its receipt (`request`/`control-status`).
- Residual: the precheck is a point-in-time snapshot; a newer turn/queued input arriving between precheck and prompt is not rechecked atomically (native has no conditional prompt/CAS). It does not create a duplicate prompt; it may queue the continuation to a later turn. At-most-one remains enforced.

### Heartbeat read bound (0.8.2)

- Native `inspect` per candidate is capped by `min(HEARTBEAT_INSPECT_TIMEOUT_MS, deadline-now)` (deadline derived from interval, bounded); each session has at most one outstanding read (`heartbeatReads`), globally capped at `HEARTBEAT_MAX_TASKS_MAX`. A pending session is skipped with `HEARTBEAT_INSPECT_PENDING`; a timed-out or never-settling read is skipped with `HEARTBEAT_INSPECT_TIMEOUT`/`HEARTBEAT_INSPECT_FAILED`; later candidates/ticks continue, so other tasks still heartbeat. Late results only clear pending state and can never publish a heartbeat or backfill state. A never-settling read keeps its map entry (the session is skipped; fail-closed); the cap is per-tick + outstanding-map, not a kill of the native call.
- Heartbeat remains local-inbox-only, never forwarded, not a true cloud wake; timer fallback/gating is unchanged from 0.8.1 (see repository `docs/HEARTBEAT-AND-RECOVERY.md` §14/§15).

### Archive explicit disable (0.8.2)

- `sessionManagement.enabled:false` disables archive/unarchive even when `ownerIdentity` is configured: archive returns `403 SESSION_MANAGEMENT_DISABLED`; zero native archive calls. A non-boolean `enabled` is disabled and surfaced as `status.sessionManagement.configError:"SESSION_MANAGEMENT_CONFIG_INVALID"`; archive still returns top-level `403 SESSION_MANAGEMENT_DISABLED` with `details.configError:"SESSION_MANAGEMENT_CONFIG_INVALID"`. `enabled:true` or omitted + owner identity => enabled.
- An unconfigured opt-in (`enabled:false` + `archiveSupported:true` in status) is expected, not a native failure. Pre-0.8.2 hosts ignore `enabled`; there, remove `ownerIdentity` to close archive. On 0.8.2, either `enabled:false` or removing identity works; removal remains defense-in-depth. This stage does not change owner config/scope or activate archive.

### `verify-history` (0.8.2, two-part read-only check)

Command: `verify-history --id <full session id> --marker "<exact text>" [--assistant-contains "<text>"] [--limit <n>]`. Exit 0 only when `verified:true`; exit 2 when unverified; exit 1 for usage/transport/config errors. It calls only `history` and `session`; no prompt/control/archive/ack mutation.

1. **Anchor:** latest user message whose text includes the exact marker. No such message => `verified:false`, `MARKER_NOT_FOUND`, `terminal.checked:false`, `assistantFinalOk/terminalOk:false`, `userMarkerOk:false`, exit 2.
2. **Exact assistant final:** collect non-empty assistant texts after the anchor until the next user message. `assistantStartReply` is the first, `assistantReply` is the **last** (final), `assistantReplies` counts them. `assistantFinalOk` requires no intervening user, a final reply, final seq > user seq, the exact marker in the final text, and `--assistant-contains` in the final text if supplied. A start/partial reply, a marker only in the user message, or a marker only in an earlier assistant message is not enough.
3. **Terminal state (independent):** read-only `session` check. `terminalOk` requires `idle===true`, `running!==true`, and `seqAligned`; `seqAligned` requires `lastSeq >= finalSeq` and `>= historyLastSeq` when a final reply exists, and `lastSeq >= historyLastSeq` when there is no final reply (missing final is an assistant error, not a seq mismatch). `terminal` carries `checked/ok/idle/running/lastSeq/historyLastSeq/seqAligned/errorCode/detailCode`.
4. **Result:** `verified = assistantFinalOk && terminalOk`; `assistantOk` aliases `assistantFinalOk`; `errorCode` is the first failure and `errorCodes` lists all: `MARKER_NOT_FOUND`, `INTERVENING_USER_MESSAGE`, `ASSISTANT_FINAL_NOT_FOUND`, `ASSISTANT_FINAL_BEFORE_USER`, `ASSISTANT_FINAL_MARKER_NOT_FOUND`, `ASSISTANT_FINAL_CONTAINS_MISSING`, `TERMINAL_STATE_UNAVAILABLE` (with `terminal.detailCode` e.g. `INSPECT_TIMEOUT`), `TERMINAL_STATE_NOT_IDLE`, `TERMINAL_STATE_SEQ_MISMATCH`.
5. **Output fields:** `verified, sessionId, title, marker, userMarkerOk, userMessage, assistantReply, assistantReplies, assistantStartReply, assistantFinalOk, assistantOk, terminalOk, terminal, interveningUser, errorCode, errorCodes, total`; on `MARKER_NOT_FOUND`, `messagesTail` is included. Output contains raw public title/message text on local stdout; do not paste into evidence, release files, or shared logs.
6. **Real limits:** terminal is a point-in-time idle snapshot (history+session are two non-atomic reads; a new turn/input may arrive after the check) and **not proof of the native turn/end reason**; an aborted/interrupted turn can be idle. For strict completion use send/request receipts (`final`, `turnEnded`, `turnReasonKind`, `state`) or control-status for a bridge-owned stop. `--limit` truncation may hide the anchor/final; increase the limit. Archived/idle sessions are not rejected by verify-history (read-only), but this is not archive verification.
