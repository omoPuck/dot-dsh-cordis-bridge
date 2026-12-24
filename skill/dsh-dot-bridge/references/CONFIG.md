# Local plugin configuration and data directory

This document describes the companion plugin's configuration contract. It contains placeholders only.
Real values (allowed roots, deny IDs, provider/model IDs, profile paths) are supplied in the owner's
**independent local config** and must not be committed to the public release.

## Data directory and secrets

- Canonical data dir: `DSH_DOT_BRIDGE_DIR` if set; otherwise `<DSH_HOME>/data/dot-dsh-bridge`, where
  `DSH_HOME` defaults to `<user-home>/.dsh`. The client and plugin compute the same path.
- Files inside the data dir (owner-only ACL; preflight required): `endpoint.json`, `token` (64-hex,
  per-run/owner-only, never printed/logged/sent to Dot), `requests.json`, `create-requests.json`,
  `control-requests.json`, `model-requests.json`, `session-operations.json` (0.7 archive/unarchive
  idempotency + audit store), `completion-outbox.json`, plus owner-only audit store.
- Never put API keys, provider tokens, cookies, or credentials in plugin config, task payloads, prompts,
  artifacts, completion events, or this Skill. The bridge does not read provider credentials; `models`
  only calls the native catalog/LLM metadata APIs.
- The client reads the token **only** from `<canonical data dir>/token`; it never trusts a `tokenFile`
  path from `endpoint.json`. Symlink/reparse escapes and out-of-dir files are rejected.

## Plugin config fields (`0.8.2-staged`)

| Field | Default | Meaning |
| --- | --- | --- |
| `dataDir` | derived as above | Owner-only data/store dir; must pass local ACL preflight when enabled. |
| `denySessionIds` | `[]` in release code | **Local deployment must configure this** with real non-target IDs (e.g. a translation session). Release code contains no user/session-specific IDs. Explicit IDs are refused for read/write/control/model/completion and archive/unarchive. |
| `denyTitles` | `[]` | Exact-title deny list; also configured locally, not shipped with owner values. |
| `waitSecondsDefault` | `120` | Default send wait. |
| `waitSecondsMax` | hard max `300` | Cap for send wait. |
| `artifactsEnabled` | `true` | Enables sanitized artifact bundle discovery on completed requests. |
| `artifactSettleMs` | bounded default | Settle window before artifact discovery. |
| `allowedWorkspaceRoots` | `[]` | Allowed roots for session workspaces/created dirs. |
| `allowedOutputRoots` | `[]` | Allowed roots for returned file artifacts. |
| `allowedInputRoots` | `[]` | Allowed roots for `inputFiles`. |
| `allowWorkspaceCreation` | `false` | Whether `cwd` may create a new workspace directory under allowed roots. |
| `maxConcurrentSends` | `3` | Per-session send flight + global send concurrency cap (1..8). |
| `maxConcurrentCreates` | `3` | Concurrent create cap (1..8). |
| `maxConcurrentControls` | `4` | Concurrent control-operation cap (1..8). |
| `maxDispatchTasks` | `8` | Dispatch batch task cap (1..16). |
| `defaultModel` | unset | Optional **new-session** default `{provider, model, reasoningEffort?}`. Exact catalog IDs only. Invalid/unavailable config fails closed (`MODEL_DEFAULT_UNAVAILABLE`); never silently falls back to native default. Never changes the native global default. |
| `sessionManagement` | `{ownerIdentity: unset}` | 0.7 archive/unarchive authorization; **0.8.2:** `enabled:false` explicitly disables even with `ownerIdentity` (`enabled` must be boolean if present); absent/empty owner or explicit false → `403 SESSION_MANAGEMENT_DISABLED` (fail-closed; unconfigured opt-in reports `enabled:false`/`archiveSupported:true`, expected not a failure). Not a password/token; never shipped with a real value. Delete is not configurable/enabled (no native API). See 0.7/0.8.2 sections below. |

`defaultModel` is the only model-related plugin config. It does not affect existing sessions. A
task/request `model` always wins for a new session. Precedence: task > plugin `defaultModel` > DSH native
default. `defaultSource` reports which applied (`task`, `plugin`, `native`).

## Local model semantics

- Catalog source: native `sessionController.modelCatalog()` (provider adapters' advertised models) plus
  optional native `llm.resolveModelInfo` / `resolveCallConfig` for capabilities/call defaults. No
  credentials, base URLs, or failure messages are exposed; failed providers reduce to
  `PROVIDER_CATALOG_FAILED`.
- Explicit/plugin model must be **exact catalog membership** and resolvable. Unavailable/invalid/effort-
  unsupported selections are rejected before native create/switch. Never silently pick another model.
- New session create: native `sessionController.create` has no model parameter. If an explicit/plugin
  model applies, the bridge creates the session, then applies native **session-local** Agent selection
  (`resolveAgent` + `agents.selectForNextRequest`) and verifies the durable `model/selection` readback.
  If apply/verification fails, create becomes `CREATE_UNCERTAIN` (no prompt; never claims success).
- Existing session switch: only `POST /v1/select-model` with an explicit target (and optional expected
  guard). It uses the same native session-local selection path and verifies readback. It never calls the
  native public `sessionController.selectModel` / `agentDefaultModel.saveSelection`, because that path
  persists the deployment default. The bridge's `defaultMutation` is `never`.
- Running session: the native session-local selection is consistent for later requests/steps; the
  current in-flight request keeps its existing header. `select-model` does not cancel/interrupt/pause;
  it returns `runningAtSwitch:true` and `appliesTo:"next-request-or-step"`. The current turn may still
  finish on the old model; a later turn/step uses the new one. Do not stop the turn to apply it.
- Readback: fold durable `model/selection` and `request/header` events. `actual` = last logged
  request/header model; `pending` = session-local selection not yet matching a header; `effectiveNext` =
  `pending ?? actual`; `source` = `model/selection` | `request/header` | `unknown`. If no evidence,
  `actual`/`pending` are `null` and `source` is `unknown`; never assume the native default actually ran.
- `requested`/`resolved`/`defaultSource` describe intent; native actual is separate. `matched` is true
  only when readback matches the resolved selection.
- Host without the session-local API: explicit/plugin model operations return
  `501 MODEL_SELECTION_UNSUPPORTED`; `models` still reports `sessionModelSwitch.supported:false`; native-
  default new sessions remain available. Do not work around by changing global config/default.
- `send` never switches an existing session's model; a `model` field on `send` is rejected
  (`MODEL_SWITCH_REQUIRES_EXPLICIT`). Dispatch task `model` is accepted only for new-session tasks.
- Concurrency: `model-requests.json` is durable and idempotent by `requestId` + target + model + expected.
  Same session overlapping switch → `MODEL_SWITCH_BUSY`; different sessions run independently; same-ID
  concurrent requests join once. Pending/uncertain records are fail-closed on retry.

## Completion outbox configuration (constants, not user config)

- Source: native durable `session/event` subscription (Cordis `session/event`, global) delivered as
  `turn/end` events. The event carrier's session view is used if it exposes a durable event snapshot;
  otherwise a single inspect fallback is used; a one-shot startup inspect recovers unresolved tasks.
  There is no periodic polling loop and no fabricated event when the upstream subscription is absent.
- Only bridge-authorized request IDs emit: send-store records and prompt control operations
  (`queue`/`steer`/`continue`); user messages are correlated within the turn window; foreign rpcIds,
  denied sessions/titles, and out-of-scope cwds are excluded.
- Event fields (minimum): `eventId` (`evt_<32hex>`, stable across replay/restart), `requestId`,
  `sessionId`, `status`, `timestamp`; plus `observedAt`, `cursor`, `turn`, `seq`, `acked`, `ackedAt`.
  No task text, reply, artifact/file content or path, title, hidden reasoning, or secret is persisted.
- Bounded: max 500 events, acked TTL 7 days; pruning oldest acked first, then oldest overall; cursors
  monotonic. `cursorExpired` when `afterCursor < prunedCursor`.
- Delivery: POST `completions` (long-poll up to 30 s); `completions-ack` by event IDs or cursor;
  duplicate native delivery/event ID dedupes; ack is durable; events/cursor/ack persist across restart.
- Failure scoping: no upstream subscription → `completionMode:"unavailable"`, 501 for completion
  endpoints; corrupt/degraded outbox → `completionMode:"degraded"`, 503 for completion endpoints; core
  send/create/control remain usable. Do not delete store files to "fix" corruption; report and repair
  deliberately.
- This is a **runtime listener + durable replay**, not Dot auto-wake. See
  [RELAY-WAKE.md](RELAY-WAKE.md).

## Release vs. deployment

Release code has `DEFAULT_DENY_SESSION_IDS = []` and no owner paths/IDs. The owner's real local config
must supply `denySessionIds`/`denyTitles`, allowed roots, and optional `defaultModel`. Never copy real
deny IDs, profiles, logs, or evidence into the MIT release. Do not alter the live deny config or live
plugin from this Skill.

## 0.6.0 field increment — no plugin caps, images, messages, forwarder, host routing

- **No plugin-owned task/concurrency/dispatch caps.** Legacy keys `maxConcurrentSends`, `maxConcurrentCreates`, `maxConcurrentControls`, `maxDispatchTasks` are ignored; `status/doctor` report `unlimitedTaskConcurrency:true`, null limits, and active counts. Finite transport/attachment limits remain: `httpBodyBytes` 96 MiB, `inputMaxFiles` default 16/hard 32, `imageMaxFiles` default 20/hard 64, `inputMaxFileBytes` 25 MiB default/hard 64 MiB, `inputMaxTotalBytes` 64 MiB default/hard 128 MiB. Same-session ordinary sends stay mutually exclusive (`BRIDGE_BUSY`/`SESSION_BUSY`); explicit `send.mode` `queue`/`steer` use native ordering and dispatch tasks use native scheduling. Native/provider limits and 429 are reported per request, never hidden behind a plugin limit.
- **`hostLabel`** (optional string, ≤80 chars, no control chars): display-only label in response `hostInfo` and forwarder events. `hostId` is random persistent per data dir (`host-identity.json`); never a hardware serial/MAC/user name. Do not copy a data dir to another machine expecting sessions to migrate; each data dir is its own host scope.
- **`images[]` / `inputFiles`**: authorized roots only; extension+signature image check; per-file/total/count limits above; deterministic order in payload hash. Image parts are native typed content, not path text. Unsupported model → `IMAGE_MODEL_UNSUPPORTED`; native admission errors → `IMAGE_MODEL_UNSUPPORTED`/`IMAGE_INPUT_REJECTED`.
- **Messages:** durable local inbox `dot-messages.json` (no count cap; acked events pruned after 7 days); native tool `message_dot` registered via `ctx.tools` when available; max 50 messages per bridge request (`MESSAGE_LOOP_GUARD`); scope requires an active bridge-authorized turn; inbox corruption only disables `/v1/messages*`, core operations continue. The native tool requires a DSH composition with the tools service; `doctor.ready.messageTool` reports registration honestly.
- **Optional forwarder** `messageForwarder`: disabled by default. Owner-run connector example: `{enabled:true, url:"http://127.0.0.1:<port>/events", secretFile:"forwarder-secret", timeoutMs:2000, maxAttempts:3, retryDelayMs:120}`; write the secret (≥16 chars) to `<dataDir>/forwarder-secret` with owner-only ACL. The secret is read locally, never logged/printed/returned/model-visible. Transport: external destinations must be HTTPS; plain HTTP is allowed only for explicit loopback mocks (`127.0.0.1`/`localhost`/`[::1]`); other HTTP → `FORWARDER_HTTP_NOT_ALLOWED` (disabled, no request). `fetch` uses `redirect:"error"`: 3xx is blocked as `REDIRECT_BLOCKED` (failed, no retry) and the signed body is never followed to another origin. 2xx=Ack, bounded retries, durable pending outbox metadata; local inbox is independent. In full deployment use an owner-controlled HTTPS endpoint; this stage tests only loopback mocks and performs no external network calls.
- **Explicit deny lists:** `denySessionIds` / `denyTitles` stay empty in release defaults and are owner-supplied local config. The installer accepts `-DenySessionIds` / `-DenyTitles` and writes them into the managed block (never hardcodes personal IDs). Denied targets/control/create/artifact return `TARGET_DENIED`; completion/message ingestion for denied sessions is skipped.
- **Hosts registry (client-side, local):** `DSH_DOT_HOSTS_FILE` or `<DSH_HOME>/data/dot-dsh-bridge-hosts.json`; format `{hosts:[{alias,dataDir,hostId?}]}`; aliases explicit, `local` reserved. No network discovery, no phone discovery, no implicit migration. See `docs/MULTI-HOST-PAIRING.md`.
- **Installation/restart:** file copy/patch write does not hot-reload the loaded module; installer exits 12 when source version ≠ running `bridgeVersion`. Owner restarts DSH explicitly at a safe time, then re-runs the installer/probe; rollback also needs reload/restart for full effect (`endpoint.json` removal makes clients fail closed meanwhile). Bump `BRIDGE_VERSION` on every rollout; same-version file changes cannot be detected via status.

## Session management (`sessionManagement`, owner identity, operation store)

- **Config:** `sessionManagement: { ownerIdentity: "<owner-chosen non-secret label>" }` in the owner's
  independent local config (same managed local config block as the other bridge settings; never committed
  or shipped with a real value). Flat field only; the label is trimmed, max 80 chars, single-line. Absent/
  empty/invalid → **`403 SESSION_MANAGEMENT_DISABLED`** for `archive`/`unarchive` (fail-closed; details may
  include `configError:"SESSION_MANAGEMENT_CONFIG_INVALID"`); `doctor`/`status` report
  `ownerIdentityConfigured:false` and the `configError`.
- **Owner identity is an intent/authorization label, not authentication.** The real local auth remains the
  per-user 64-hex Bearer token; `ownerIdentity` is sent in the archive/unarchive payload and compared with
  the local config (`OWNER_IDENTITY_MISMATCH` 403). Do not reuse the bridge token, a password, or API keys
  as the owner identity; do not print it into logs/tasks/artifacts; rotate by editing local config if
  exposed. Missing/invalid payload field → `OWNER_IDENTITY_REQUIRED`/`OWNER_IDENTITY_INVALID` (400).
- **Durable operation store `session-operations.json`** (in the bridge data dir, owner-only ACL): records
  archive/unarchive operations for requestId idempotency/replay and audit (no session content beyond IDs /
  state metadata). It is **required** for archive/unarchive: a missing file is fine and is created; a
  corrupt or unwritable store fails closed with `503 SESSION_MANAGEMENT_STORE_UNAVAILABLE` **before** any
  native call. Do not delete or hand-edit store files to "fix" corruption. `doctor`/`status` expose
  `sessionManagement.store = {file:"session-operations.json", available, corrupt, count}`.
- **Capabilities snapshot** in both `doctor` and `status`:
  `sessionManagementProtocol:1` and `sessionManagement:{protocol:1, enabled, configError, ownerIdentityConfigured,
  archiveSupported, unarchiveSupported, nativeService:"workspaceRegistry", nativeDeleteSupported:false,
  deleteSupported:false, stopActivityUsed:false, store:{file, available, corrupt, count}}`. `enabled` is
  true only with a valid owner identity **and** an available/uncorrupted store; `nativeDeleteSupported`/
  `deleteSupported` are always `false`; `stopActivityUsed` is always `false`.
- **Native behavior:** archive/unarchive call `workspaceRegistry.archiveSession(sessionId)` /
  `unarchiveSession(sessionId)` **without** `stopActivity` and verify readback from
  `workspaceRegistry.archivedSessionIds`. Active work (turn/job/subagent/schedule) is refused natively as
  `workspace/session-active` → `409 SESSION_ACTIVE`; the bridge never stops/aborts a turn to archive and
  never passes `stopActivity:true` (active sessions cannot be archived; let the owner stop/withdraw them
  first). Archive drops pin; unarchive does not restore it. Native activity check + archive write are not
  atomic (TOCTOU): a step starting in the gap may run, while archive blocks subsequent model steps; never
  promise "no work at all after archive". Native `unarchiveSession` is idempotent with no existence check;
  the bridge validates the exact target first (`SESSION_NOT_FOUND`). Deny list (`TARGET_DENIED`), allowed
  workspace roots (`SESSION_TARGET_NOT_AUTHORIZED`), sub-agent sessions (`SESSION_SUBAGENT_UNSUPPORTED`),
  and exact-ID validation (`SESSION_ID_*`/`SESSION_NOT_FOUND`) apply as for other session operations.
  Nothing is deleted from disk; `filesystemTouched:false`; no GUI/ACP/filesystem fallback.
- **Archived gating:** `list` hides archived sessions by default (`includeArchived`/`archivedOnly` opt in;
  rows carry `archived`; top-level `archivedCount`); `resolve`/`session` include `archived`; `send` and all
  `control` mutations and dispatch target tasks on an archived session return `409 SESSION_ARCHIVED` before
  any prompt/native mutation. Read-only operations still work. `unarchive` restores the session.
- **Delete:** unavailable. DSH `0.2.0-rc.2` has no native session-delete API (workspace delete retains
  files/sessions; the session persistence seam has no deletion API; ACP `session/delete` is not a native
  session-controller capability and is not used). `/v1/session-delete` always returns
  `501 SESSION_DELETE_UNSUPPORTED` with no mutation/native/filesystem action; the CLI's `delete` refuses
  locally (exit `2`, no bridge call). Never delete session directories/files or fake deletion via the
  GUI/ACP. A future controlled delete would require a real native API plus stricter confirmation guards and
  is not implemented or configurable now.
- **Real-field caution:** `control stop` can time out or return HTTP 500; that is not a confirmed stop.
  Diagnose via `control-status`/`session`/`queue` before any retry; do not blindly repeat `stop`. Archive
  (reversible) is the preferred way to hide a finished session. A synthetic stop/continue turn was live-verified;
  high-load stop/HTTP500 behavior is not claimed.
- **Acceptance and limits (`0.8.2-staged`):** live synthetic archive/unarchive/re-archive and one further archive succeeded; active-refusal races, archived gate, list filtering, restart persistence and owner-identity config loading are mock/synthetic covered. High-load stop/HTTP500 and the historical 0.6 high-load stop failure are not claimed fixed. See `docs/FIELD-ACCEPTANCE.md` / `docs/SESSION-MANAGEMENT.md`.

## Heartbeat + stop admission + create reconciliation

All new settings are optional; omitted values use safe defaults. No new install step, daemon, endpoint, or
public port. Live plugin changes still require the owner's explicit restart/reload; this stage did not
restart/install anything.

### `heartbeat` (default local-only, enabled)
```jsonc
"heartbeat": {
  "enabled": true,                 // false => no timer, no heartbeat events; messages/message_dot unaffected
  "intervalMs": 30000,             // clamped 1000..3600000
  "throttleMs": 30000,             // clamped 0..3600000; effective cadence = max(intervalMs, throttleMs)
  "maxTasksPerTick": 20,           // clamped 1..100; candidate requests inspected/emitted per tick
  "publicExcerptChars": 160,       // clamped 0..400; 0 => lastVisibleProgress.excerpt omitted
  "retainPerRequest": 120          // clamped 2..500; oldest heartbeat events per request pruned
}
```
- Heartbeat is **local inbox only**: events go to `dot-messages.json` and are read by the existing
  `/v1/messages` long-poll/`messages-ack`. It never uses `messageForwarder`, never opens an outbound
  connection, and is **not** a true cloud Dot wake. `enabled:false` removes the timer entirely;
  `status.heartbeat.timerRunning` and `doctor.ready.heartbeat` reflect the actual state.
- Timer: Cordis `host.interval` inside the existing `host.effect` is preferred; since 0.8.1, if the native
  access/call is missing, throws (including a property-getter throw such as Cordis's `cannot get property
  "timer" without inject` when `timer` is not in the inject set), or returns an incompatible disposer, the bridge
  immediately falls back to raw `setInterval` + `unref` (when available) + `clearInterval`, with mode+generation
  gating so a partially registered native callback cannot tick alongside raw or after cleanup. `status.heartbeat`
  reports actual `timerRunning`/`timerSource` (`cordis-interval` or `raw-setinterval`); if both fail it reports
  `false`/`null` and the bridge still starts. Timer is cleaned on plugin unload/reload and in `stop()`; no global or
  cross-instance timer state. Ticks are serial, non-overlap, inspect-only, at most `maxTasksPerTick`; inspect
  failures/timeouts skip without fabricating progress. Raw fallback uses the same configured cadence/default 30 s.
- State files (owner-only data dir, no secrets/raw text):
  - `heartbeat-state.json` — optional accelerator only: `{version:1, requests:{<requestId>:{requestId,
    sessionId,turn,beatSeq,lastEmittedAt,lastPublicSeq,lastState,lastMessageId,updatedAt}}}`; **no excerpt,
    text, or pending intent**. Corrupt state => inbox-derived seq/throttle fallback, corrupt file untouched;
    TTL prune runs on ticks (7 days). Empty/missing state is valid; manually deleting it is safe (seq derives
    from inbox; an immediate post-delete tick may emit the next sequence).
  - `control-admissions.json` — v1 separate admission/pre-admission store keyed by control requestId;
    `control-operations.json` remains v1/downgrade-safe. Deleting admissions loses only unadmitted visibility/
    attempt caps; admitted control records remain.
  - `dot-messages.json` keeps version 1; heartbeat events are additive fields. Downgrade behavior: an older
    0.6/0.7 plugin can load the file and will see heartbeat events only as ordinary `progress` messages (safe
    template text, no excerpt/private body); it does not understand `heartbeat:true` metadata or the state
    accelerator. Rollback guidance: stop the bridge, back up the data dir, restore the previous plugin build;
    do not hand-edit stores.
- Loop guard: `heartbeat.retainPerRequest` bounds heartbeat events per request; the 50-message `message_dot`
  guard counts non-heartbeat messages only. Heartbeats never rewrite send/request records or completion outbox.

### `createTimeoutMs` / `modelSelectTimeoutMs`
```jsonc
"createTimeoutMs": 30000,        // clamp 250..30000; native create phase timeout (baseline was 30s)
"modelSelectTimeoutMs": 15000    // clamp 250..30000; model-selection phase timeout (after commit, separate)
```
Effective values and a safe reconciliation snapshot are returned in `status`/`doctor`; model selection
timestamps are distinct from create timestamps. Short values are intended for owner/mock tests; native
create/observe behavior and live acceptance remain unverified in this stage.

### Stop admission / rollout
- No new config key is required for stop: `control-admissions.json` is created on demand and bounded by
  attempt cap 3 + TTL; `control-operations.json` stays schema-compatible. Policy `denySessionIds`/`denyTitles`,
  roots, archive, and owner authorization apply exactly as before; admission-bound retries re-check them.
- Rollback of 0.8 to 0.7: revert plugin/Skill/client; `control-operations.json` is untouched and loads as
  before. Extra admission/heartbeat/create fields in other stores are additive; do not delete stores while
  a request may still be unresolved. No automatic migration, no auto-retry/auto-resume is introduced.
- The real 0.6 high-load stop failure is not made successful by configuration; timeouts were not raised and
  no automatic retry loop was added. `messageForwarder` still requires explicit owner opt-in and never
  forwards heartbeats. See repository `docs/HEARTBEAT-AND-RECOVERY.md`.

---

## 0.8.2 configuration notes

- **`sessionManagement.enabled` tri-state (new):** absent or `true` with a valid `ownerIdentity` => enabled; `false` => explicitly disabled even with `ownerIdentity` (`403 SESSION_MANAGEMENT_DISABLED`, zero native archive calls); non-boolean => `SESSION_MANAGEMENT_CONFIG_INVALID`, disabled. Unconfigured (`ownerIdentity` absent) reports `enabled:false` + `archiveSupported:true` — expected opt-in, not a native failure. This stage does not change owner config/scope or activate archive. Pre-0.8.2 builds ignore `enabled`; there, remove `ownerIdentity` to close archive. On 0.8.2 either works; removal is defense-in-depth.
- **Heartbeat read bound (no new keys):** existing `heartbeat.intervalMs/throttleMs/maxTasksPerTick/...`; native inspect timeout is bounded per candidate and by the tick deadline, with one pending read per session and a global outstanding-read cap (`HEARTBEAT_MAX_TASKS_MAX`). `HEARTBEAT_INSPECT_PENDING` appears as `lastErrorCode` for skipped pending sessions. Timer fallback/gating unchanged from 0.8.1 (see `docs/HEARTBEAT-AND-RECOVERY.md` §14/§15).
- **Create/continue/verify-history (no new config keys):** `createTimeoutMs`/`modelSelectTimeoutMs` unchanged; continue guards use observed native state and stop/cancel records; client `verify-history` adds `--assistant-contains <text>` and uses existing `--limit`; no new endpoint/command or config.
- **Downgrade/rollback:** 0.8.2 additively changes behavior (no new runtime file/format). Rolling back to 0.8.1 restores single-candidate auto-adopt, legacy continue semantics and ignores explicit `enabled:false`; remove `ownerIdentity` if archive must be off under an older build. Each version bump requires an owner-approved restart/reload; never hot-reload unresolved control/create state.
