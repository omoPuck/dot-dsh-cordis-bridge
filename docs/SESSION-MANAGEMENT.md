# Session management: archive, unarchive, and the delete boundary (0.8.2-staged)

Status: **verified on the live host for `0.8.2-staged`**: synthetic `archive` → `unarchive` → `archive` succeeded, and another test session was archived. Active-refusal races, wrong-owner/opt-in/delete-refusal paths are covered by mock/synthetic checks, not all by live tests.

> **0.8.2 note:** `sessionManagement.enabled:false` now explicitly disables archive/unarchive even when `ownerIdentity` is configured (`403 SESSION_MANAGEMENT_DISABLED`, zero native archive calls); a non-boolean `enabled` is `SESSION_MANAGEMENT_CONFIG_INVALID` and disabled. Without an owner identity, `enabled:false` + `archiveSupported:true` remains the expected opt-in state, not a native failure. Pre-0.8.2 builds ignore `enabled`; there, remove `ownerIdentity` to close archive. This stage did not activate archive or change owner config/scope. All other 0.7 archive/unarchive/delete rules below remain; 0.8.2 adds no new archive operation.
This guide uses placeholders only (`<sid>`, `<owner-identity>`, `<exact title>`, `<allowed-cwd>`). Never
commit real session IDs, real owner identities, machine paths, tokens, logs, or photos.

## 1. What this gives you (plain language)

| You want to... | What to use | Is it reversible? | What actually happens |
| --- | --- | --- | --- |
| Tidy away a finished session without losing it | `archive` | **Yes — `unarchive` restores it** | The session is added to DSH's native workspace archive set. Its history/logs are **not deleted**; it is hidden from the default session list and late wakes are blocked. |
| Bring an archived session back | `unarchive` | Yes | The session leaves the archive set, reappears in the default list, and can be continued again. |
| Permanently remove a session | **Not available** (`delete` refuses) | n/a | DSH has **no native session-delete API**. The bridge never deletes session files/directories and never fakes deletion through the GUI, ACP, or filesystem removal. |

- **Archive is the safe, reversible alternative to delete.** It changes native workspace archive metadata,
  not your conversation files. Archiving is preferred over trying to stop/remove work just to "hide" it.
- **Exact native semantics (so you do not over-promise):** archiving drops the session's pin (`unarchive`
  does not restore it). The native activity check and archive write are **not atomic** (TOCTOU): if a new
  turn starts in the gap, it may run one step; after the archive lands, subsequent model steps are blocked
  by the native archived gate. The honest statement is "active sessions are refused; archive blocks
  subsequent steps; a step already started in a race may finish" — never "no work at all after archive".
  If a native `session.prompt` were sent to an archived session anyway, it may be accepted but
  `agent/pre-step` rejects the step, the turn ends `blocked`, claimed messages are discarded, and no model
  request happens; the bridge refuses earlier with `409 SESSION_ARCHIVED`, so never rely on "silent no-op".
- **Delete is not "off by default": it is unavailable.** The CLI's `delete` command is a refusal
  diagnostic: it exits `2` with `SESSION_DELETE_UNSUPPORTED`, makes **no bridge call, no native call, and
  no filesystem change**, and no flag can enable it. A direct HTTP call to `/v1/session-delete` returns
  `501 SESSION_DELETE_UNSUPPORTED` without any native or filesystem action.
- The 0.8.2 installation preserved the original authorization config, original package manifests and the
  Skill explicit policy; live synthetic `archive`/`unarchive`/re-archive passed on test sessions. Active-
  refusal races, restart persistence and other unexercised paths remain mock-only/unverified; see §9.

## 2. The 30-second user flow

```text
# 1. Find the exact session ID (read-only; archived sessions are hidden by default)
node <skill-root>/client/dot-bridge.mjs list --query "<text>"
#    See archived ones too:                  list --include-archived
#    See ONLY archived ones:                 list --archived-only
#    Rows carry archived:true/false; top-level archivedCount is reported.

# 2. Optional preflight: confirm identity/archived state and that no turn is running
node <skill-root>/client/dot-bridge.mjs session --id <sid>     # includes archived:boolean

# 3. Archive it (reversible). Title/cwd guards are optional but recommended.
node <skill-root>/client/dot-bridge.mjs archive --id <sid> \
  --owner "<owner-identity>" \
  --expect-title "<exact title>" --expect-cwd "<allowed-cwd>"

# 4. Read the JSON result: look at `ok`, `archived`, `changed`, `alreadyInState`, `before`/`after`,
#    `expected.*Matched`, `activeWork`, `verification.*`, `warnings`.
#    Exit 0 only when the bridge verified the archived state by native readback.

# 5. Undo at any time:
node <skill-root>/client/dot-bridge.mjs unarchive --id <sid> \
  --owner "<owner-identity>" --expect-title "<exact title>" --expect-cwd "<allowed-cwd>"
```

If you ask the bridge to delete a session, the CLI refuses locally:

```json
{
  "ok": false,
  "command": "delete",
  "clientVersion": 5,
  "error": {
    "code": "SESSION_DELETE_UNSUPPORTED",
    "message": "delete is not available: native session-delete API is unavailable in DSH, and this bridge never deletes session files or directories. Use archive (reversible) / unarchive instead; never use filesystem deletion, GUI automation, or ACP as a workaround. No bridge call, native call, or filesystem change was made.",
    "details": {
      "available": false,
      "nativeSessionDelete": false,
      "filesystemDeletion": "never",
      "guiOrAcpFallback": "never",
      "alternative": "archive",
      "noSideEffects": true
    }
  }
}
```

## 3. Safety gates (in order)

Archive and unarchive go through every gate below; a refusal happens **before** any native state change
unless noted. The bridge never bypasses a failed gate.

1. **Local-only transport/auth** — loopback `127.0.0.1`, Host/Origin fences, strict POST JSON, per-user
   Bearer token read from the canonical bridge data dir. The token is never printed, logged, or passed to
   Dot; `--owner` is never the token.
2. **Feature configured** — local plugin config must define the owner identity
   (`sessionManagement.ownerIdentity`). Absent/empty/invalid fails closed with
   **`SESSION_MANAGEMENT_DISABLED` (403)** (details may include `configError`); release code ships **no**
   owner identity or session-specific values. See [§6](#6-owner-setup).
3. **Owner authorization identity** — the CLI requires `--owner "<owner-identity>"`, sent as
   `ownerIdentity`; the bridge compares it with the locally configured owner identity. Missing/invalid →
   `OWNER_IDENTITY_REQUIRED` / `OWNER_IDENTITY_INVALID` (400; the client catches the obvious cases locally
   with exit `1`); mismatch → **`OWNER_IDENTITY_MISMATCH` (403)**. Nothing is written. This identity is an
   owner-chosen **non-secret** authorization label that makes the owner's intent explicit; the real local
   authentication is still the per-user bridge token. Never use the bridge token or a password as the
   owner identity, and never put the owner identity in a public release/task prompt.
4. **Exact target only** — `--id <full sessionId>` is required. `--title`/`--target` aliases are rejected
   (`SESSION_ID_ONLY`); there is no fuzzy/title-based archive. Missing/invalid ID →
   `SESSION_ID_REQUIRED` / `SESSION_ID_INVALID`. The session must exist on the selected host
   (`SESSION_NOT_FOUND`, 404 — no cross-host lookup), not be on the local deny list (`TARGET_DENIED`, 403),
   have its cwd inside the configured `allowedWorkspaceRoots` (`SESSION_TARGET_NOT_AUTHORIZED`, 403), and
   not be a sub-agent session (`SESSION_SUBAGENT_UNSUPPORTED`, 403). Out-of-scope, foreign, denied, or
   unsupported sessions are refused; no probe or partial write happens.
5. **Stale-target guards (optional)** — `--expect-title` / `--expect-cwd` are strictly compared with the
   native session metadata. A mismatch returns **`EXPECTED_TITLE_MISMATCH`** or **`EXPECTED_CWD_MISMATCH`**
   (409) and **nothing is written** (useful when a session ID may have been reused/renamed). Invalid guard
   values are `EXPECTED_TITLE_INVALID` / `EXPECTED_CWD_INVALID` (400; client exit `1`). Omit the guards only
   when you intentionally accept the session's current title/cwd; the response always reports the actual
   `title`/`cwd` read back.
6. **Active work is protected** — the bridge archives through the native `workspaceRegistry.archiveSession`
   **without** `stopActivity` (`native.stopActivity:false`). Native DSH refuses to archive while any work
   is present: a running turn (including one awaiting approval/answer), running/stopping owned jobs,
   running sub-agent descendants, or armed schedules. The bridge maps `workspace/session-active` to
   **`SESSION_ACTIVE` (409)** with the activity kinds (`turn`, `subagent`, `job`, `schedule`) and does
   **not** stop, cancel, pause, or abort anything. The active turn keeps running unchanged; nothing is
   written. **Active sessions cannot be archived:** wait for the work to finish, or let the owner
   explicitly stop it first (`control stop` / `withdraw`), then archive. **Never use `stop`/`cancel` merely
   to make an archive succeed; the bridge never passes `stopActivity: true`** (native's GUI
   stop-and-archive path is intentionally not exposed). Because the native activity check + archive write
   are not atomic, a turn starting in the gap may run one step; archive still blocks subsequent model
   steps — do not promise "no work at all after archive".
7. **Native call + readback verification** — the bridge calls the native archive/unarchive method, then
   reads back the native archived state from **`workspaceRegistry.archivedSessionIds`** and checks
   membership against the intended state. `verified` / `verification.verified` is `true` only when the
   readback matches (`after.archived` matches the intended state, `sessionFound:true`). A native exception
   maps to `SESSION_ARCHIVE_FAILED` / `SESSION_UNARCHIVE_FAILED` (502) — or `SESSION_ARCHIVE_UNCERTAIN` /
   `SESSION_UNARCHIVE_UNCERTAIN` (502, with `uncertain:true` in error details) when the state cannot be
   confirmed; a target lookup failure is `SESSION_LOOKUP_FAILED` (502). A `200` response can still carry
   `verified:false` (for example a replay that finds the state drifted afterwards, with warning
   `state_drift_after_replay`), which the client maps to exit **`3`**. The bridge never claims success from
   the call alone. (The full `archivedSessionIds` set is **not** returned or documented — only counts and
   booleans.)
8. **No filesystem changes** — the bridge never touches `~/.dsh/sessions`, session directories, logs, or
   any file for archive/unarchive/delete. `filesystemTouched` is always `false`. Archive does not delete
   history; unarchive does not restore files that were never removed. It never opens/uses the GUI or ACP.
9. **Idempotent by state + durable operation store** — archiving an already-archived session and
   unarchiving an already-active session are safe no-ops reported as `changed:false`,
   `alreadyInState:true`, with successful readback verification. Repeating a lost-response call is safe.
   An optional `--request-id` is echoed for audit/correlation; the bridge records operations in
   `session-operations.json` inside the owner-only bridge data dir. Same `requestId` + same payload after
   completion → `replayed:true, deduplicated:false` (no re-apply); concurrent same-ID join →
   `replayed:true, deduplicated:true`; a same-ID request with a different payload/action or another
   operation kind → `REQUEST_ID_CONFLICT` (409). Replaying a prior `pending`/`uncertain` record is **not**
   a 409: the bridge reads back state; if the desired state already holds it finalizes `200` with
   `replayed:true, recovered:true`; otherwise it performs **exactly one** bounded native retry and then
   finalizes as `200` (`recovered:true`) or a terminal `502 SESSION_ARCHIVE_FAILED`/`SESSION_UNARCHIVE_FAILED`
   (or `502 ..._UNCERTAIN` if readback itself throws). There are no unlimited retries. `recovered:true`
   means the operation was finalized via readback/one bounded retry after a prior error, crash, or
   uncertain state (including a post-write native error). `native.called` reports whether that request
   invoked the native archive/unarchive method. Bad `--request-id` shape → `BAD_REQUEST_ID` (400; client
   exit `1`). The store is **required** for archive/unarchive: a missing store file is fine (it is created),
   but a corrupt or unwritable store fails closed with `SESSION_MANAGEMENT_STORE_UNAVAILABLE` (503) before
   any native call — do not delete or hand-edit store files to "fix" it.
10. **Archived sessions cannot run** — after archive, `send` and **all** control mutations
    (`queue`/`steer`/`withdraw`/`promote`/`stop`/`continue`/`pause`/`resume`) on the archived session
    return **`SESSION_ARCHIVED` (409)** before any prompt/native mutation; dispatch tasks that target an
    existing archived session reject per task through the same path. Read-only operations (`session`,
    `history`, `queue`, `request`, `control-status`, `resolve`) still work and report `archived:true` via
    `session`/`resolve`/`list`. `unarchive` restores the ability to continue. Archived state lives in
    native workspace metadata, so it survives bridge/DSH restarts (source research; live persistence is not
    yet accepted).

## 4. Result, verification, and honest reporting

A successful archive response (contract v1 shape; real values come from the bridge) contains:

```json
{
  "ok": true,
  "command": "archive",
  "clientVersion": 5,
  "protocol": 1,
  "action": "archive",
  "requestId": "session-op-0001",
  "sessionId": "<sid>",
  "title": "<exact title>",
  "cwd": "<allowed-cwd>",
  "owner": { "identity": "<owner-identity>", "authorized": true },
  "expected": { "title": "<exact title>", "cwd": "<allowed-cwd>", "titleMatched": true, "cwdMatched": true },
  "before": { "archived": false },
  "after": { "archived": true },
  "archived": true,
  "changed": true,
  "alreadyInState": false,
  "replayed": false,
  "deduplicated": false,
  "recovered": false,
  "uncertain": false,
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
  "native": { "service": "workspaceRegistry", "method": "archiveSession", "called": true, "stopActivity": false },
  "warnings": [],
  "hostInfo": { "hostId": "<host-id>", "hostLabel": "<optional label>" }
}
```

`unarchive` is the same shape with `action:"unarchive"`, `native.method:"unarchiveSession"`,
`before.archived:true` → `after.archived:false`. `native.called` reports whether this request invoked the
native method (`native.method` is `null` when the desired state already held and no native call was
needed). `uncertain` is `false` on success responses; when an operation fails, error details carry
`uncertain:true` for uncertain states and `state`/`replayed`/`activityKinds`/`native` as applicable.
`recovered:true` means a prior pending/uncertain record was finalized (see below). `warnings` may include
`native_error_after_write_verified` (the native call reported an error but readback confirmed the write)
or `state_drift_after_replay` (a replay found the state changed after the original operation, with
`verified:false`). The full archived-session ID set is never returned — only booleans and counts
(`archiveSetSize`, `archivedCount`).

How to read it (agents/Dot must follow this):

- **Exit `0` only when `verified` / `verification.verified` is `true`** and `uncertain` is not set. The
  client maps any `200` response whose readback is unverified/uncertain to exit **`3`** ("accepted but not
  verified") and prints the warning; do not report that as success (e.g. `state_drift_after_replay`).
- **`changed:false` + `alreadyInState:true` + verified**: the desired state already held (idempotent
  replay); report "already archived/active; verified". `alreadyInState` is true whenever the operation is
  verified and no state change was needed (`changed:false`).
- **`replayed:true`**: a same-`requestId` replay; nothing was applied a second time. `deduplicated:true`
  means a concurrent same-ID request joined the in-flight one (that joiner did not call native itself:
  `native.called:false`, `native.method:null`); `deduplicated:false` with `replayed:true` means it replayed
  a stored record. A completed-record replay re-reads current state: if the state drifted since the
  original operation it returns `verified:false` with warning `state_drift_after_replay` (client exit `3`).
  `recovered:true` (when present) means the bridge finalized a prior `pending`/`uncertain` record via
  readback or one bounded native retry after an error/crash; it is still subject to `verified` and may
  carry `native.called`/`warnings`. A prior record that ended `failed` replays the same terminal error
  (`SESSION_NOT_FOUND`, `SESSION_ACTIVE`, or `SESSION_ARCHIVE_FAILED`/`SESSION_UNARCHIVE_FAILED`) instead of
  re-applying.
- **`reversible:true` / `irreversible:false`**: archive/unarchive can always be undone with the opposite
  command. `filesystemTouched:false` confirms no files were deleted or moved.
- **`activeWork.stopped:false` / `interrupted:false` / `stoppedActiveTurn:false`** on archive: nothing was
  interrupted. `native.stopActivity:false` confirms the bridge did not ask native to stop work.
- **`title`/`cwd` and `expected.*Matched` in the response** are actual native readback/comparison; if they
  differ from what the user expected, stop and report rather than claiming the intended session was
  archived.
- **Archive verification depends on the native archived set**, not on `session`/`list` membership: DSH's
  raw `session.list` does not filter archived sessions, and session data remains readable. The bridge's
  `list` hides archived rows by default; `--include-archived` (`includeArchived:true`) includes them with
  `archived:true` per row, and `--archived-only` (`archivedOnly:true`) returns only archived rows
  (`archivedOnly` wins if both are given). `archivedCount` is the total host archived-set size independent
  of query/filters; `total` is the returned/filtered row count. `resolve`/`session` include
  `archived:boolean` and still work on archived sessions. Do not claim "the session is gone" or "deleted" —
  the correct statement is "archived; history retained and reversible". The `archive`/`unarchive` response
  and the `doctor`/`status` `sessionManagement` snapshot are the source of truth for archived state.
- **Never report a refusal as a partial success.** If the bridge returns an error code, report the code
  and the unchanged state; do not retry with a different session ID, title, owner identity, or bypass.

## 5. Error handling for Dot / agents

**Validation precedence (stable, documented for tests/agents):** (1) local transport/auth → `401 UNAUTHORIZED`;
(2) feature config (`sessionManagement.ownerIdentity` absent/empty/invalid) → `403 SESSION_MANAGEMENT_DISABLED`;
(3) payload shape / explicit-ID-only / `sessionId` → `SESSION_ID_*` (400); (4) `ownerIdentity` required/invalid
(400) then **owner match** (`403 OWNER_IDENTITY_MISMATCH`) — owner authorization is checked **before**
expected-guard/requestId value validation, requestId regex/conflict, capability, and target lookup; (5)
expected guard value shape (`EXPECTED_TITLE_INVALID`/`EXPECTED_CWD_INVALID`) and requestId regex
(`BAD_REQUEST_ID`) (400); (6) operation store availability (`503 SESSION_MANAGEMENT_STORE_UNAVAILABLE`) and
requestId conflicts (`409 REQUEST_ID_CONFLICT` — same owner + different payload/action/session or another
operation kind; a wrong owner is still `403 OWNER_IDENTITY_MISMATCH`, never 409); (7) native capability absent
(`501 SESSION_ARCHIVE_UNSUPPORTED`/`SESSION_UNARCHIVE_UNSUPPORTED`) — checked **before** target lookup/list,
so an unsupported host returns 501 without listing/inspecting sessions; (8) target lookup/scope
(`502 SESSION_LOOKUP_FAILED`, `404 SESSION_NOT_FOUND`, `403 TARGET_DENIED`/`SESSION_TARGET_NOT_AUTHORIZED`/
`SESSION_SUBAGENT_UNSUPPORTED`); (9) expected guard comparison (`409 EXPECTED_TITLE_MISMATCH`/
`EXPECTED_CWD_MISMATCH`, nothing written); (10) native active-work refusal (`409 SESSION_ACTIVE`, nothing
written/stopped); (11) native failure/readback (`502 ..._FAILED`/`..._UNCERTAIN`, or `200` with
`verified:false`). `..._UNCERTAIN` and failure error details include `changed:false`, `verified:false`,
`uncertain`/`state`/`replayed` and, where applicable, `activityKinds`/`native`.

| Bridge code | HTTP | Meaning / what to say and do |
| --- | --- | --- |
| `SESSION_MANAGEMENT_DISABLED` | 403 | Local bridge has no/empty/invalid `sessionManagement.ownerIdentity` (feature fail-closed; details may include `configError:"SESSION_MANAGEMENT_CONFIG_INVALID"`). The owner must configure it locally; do not edit live config or guess an identity. |
| `OWNER_IDENTITY_REQUIRED`, `OWNER_IDENTITY_INVALID` | 400 (client exit 1 if caught locally) | `--owner` missing/empty or malformed. Ask the owner for the exact non-secret identity; never try alternatives or the bridge token. Nothing was written. |
| `OWNER_IDENTITY_MISMATCH` | 403 | `--owner` does not match the locally configured owner identity. Checked **before** expected/requestId validation, requestId conflict, capability, and target lookup: a wrong owner on a reused/malformed requestId or unknown session is still 403 here. Stop and ask the owner; nothing was written. |
| `SESSION_ID_REQUIRED`, `SESSION_ID_INVALID`, `SESSION_ID_ONLY` | 400 (client exit 1 if caught locally) | Use one full session ID (`--id`), no `--title`/`--target`; fix the request. |
| `SESSION_NOT_FOUND` | 404 | No such session on this host; check `list --include-archived`/`session` on the selected `--host`. Do not create/invent an ID or try another host. |
| `TARGET_DENIED` | 403 | The session is on the local deny list. Stop; never change config or try another ID to reach it. |
| `SESSION_TARGET_NOT_AUTHORIZED` | 403 | Session cwd is outside `allowedWorkspaceRoots`. Stop; do not widen roots. |
| `SESSION_SUBAGENT_UNSUPPORTED` | 403 | The target is a sub-agent session; archive/unarchive is not supported for it. Report; do not try its parent/child ID as a workaround. |
| `EXPECTED_TITLE_INVALID`, `EXPECTED_CWD_INVALID` | 400 (client exit 1 if caught locally) | Guard value malformed. Fix the flag; nothing was written. |
| `EXPECTED_TITLE_MISMATCH`, `EXPECTED_CWD_MISMATCH` | 409 | `--expect-title`/`--expect-cwd` did not match native metadata. Nothing was written; re-check the exact title/cwd with the owner and retry with correct values only. |
| `SESSION_ACTIVE` | 409 | A turn/job/subagent/schedule is active (details list `activityKinds`). **Nothing was archived and nothing was stopped.** Ask the owner; wait for the work to finish (or let the owner explicitly stop it via `control stop`), then retry. Never call `stop` just to archive. |
| `SESSION_ARCHIVED` | 409 | `send`, **any** control mutation (`queue`/`steer`/`withdraw`/`promote`/`stop`/`continue`/`pause`/`resume`), or a dispatch target task was refused because the session is archived (before any prompt/native mutation). Read-only `session`/`history`/`queue`/`request`/`control-status`/`resolve` still work. Tell the user it is archived; use `unarchive` (reversible) only with owner authorization, then retry the work explicitly. |
| `REQUEST_ID_CONFLICT` | 409 | Same (authorized) `--request-id` with a different payload/action/session or another operation kind. A wrong owner is `OWNER_IDENTITY_MISMATCH` (403) instead. Use a new ID only for a genuinely new operation; for a lost response replay the same ID + same payload or simply re-run (state-idempotent). |
| `SESSION_ARCHIVE_UNSUPPORTED`, `SESSION_UNARCHIVE_UNSUPPORTED` | 501 | The host's native workspace registry lacks archive/unarchive. Checked **before target lookup/list** (no list/inspect/native call). Report the host limitation; do not fall back to GUI/ACP/filesystem or claim success. |
| `SESSION_ARCHIVE_FAILED`, `SESSION_UNARCHIVE_FAILED`, `SESSION_ARCHIVE_UNCERTAIN`, `SESSION_UNARCHIVE_UNCERTAIN`, `SESSION_LOOKUP_FAILED` | 502 | Native call failed, lookup failed, or readback could not confirm the state. Inspect readback/report uncertainty; do not blindly retry with a new ID or assert success. (A `200` with `verified:false` also yields client exit 3.) |
| `SESSION_MANAGEMENT_STORE_UNAVAILABLE` | 503 | `session-operations.json` is corrupt or unwritable; archive/unarchive fail closed **before** any native call (a missing store file is fine and is created). Report; do not delete or hand-edit store files; read-only session commands do not depend on this store and may still work. |
| `SESSION_DELETE_UNSUPPORTED` | 501 (HTTP) / exit 2 (CLI local refusal) | Delete is unavailable natively. Say so, explain archive is the reversible alternative, and never delete files/dirs or use GUI/ACP as a workaround. |
| `BAD_REQUEST_ID`, `BAD_USAGE` | 400 (client exit 1) | Malformed request; fix and retry. |

## 6. Owner setup

- Session management is **opt-in and fail-closed** through the local plugin config (owner-only, never
  shipped in the release):

  ```jsonc
  {
    "sessionManagement": {
      "ownerIdentity": "<owner-identity>"
    }
  }
  ```

  Absent/empty `ownerIdentity` → `SESSION_MANAGEMENT_DISABLED` (403); release defaults contain no owner
  identity and no real session IDs. The config is deployed through the same owner-managed local config
  block as the other bridge settings (see `skill/dsh-dot-bridge/references/CONFIG.md`).
- Existing `denySessionIds`/`denyTitles` and `allowedWorkspaceRoots` stay in force: archive/unarchive
  respect the same deny list and workspace roots as every other session operation.
- Capability/health source of truth: `doctor` and `status` both expose the same snapshot:

  ```json
  "sessionManagementProtocol": 1,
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

  `deleteSupported` and `nativeDeleteSupported` are always `false`; `stopActivityUsed` is always `false`;
  `store` reports the durable operation store health (`session-operations.json` in the owner-only bridge
  data dir) without exposing session content. `enabled` is true only when a valid local owner identity is
  configured **and** the operation store is available/uncorrupted; `ownerIdentityConfigured` reflects the
  config only; `configError` is `null` or `SESSION_MANAGEMENT_CONFIG_INVALID`. `archiveSupported`/
  `unarchiveSupported` reflect whether the host's native workspace registry exposes both archive methods.
  Do not infer capability from this document.
- Owner identity hygiene: do not reuse the bridge token, a password, an API key, or personal secrets; do
  not commit it; rotate it by editing the local config if it was exposed. It is an intent/authorization
  label, not an authentication secret.

## 7. Recovery and rollback

- **Undo an archive:** run `unarchive` with the same `--id` and `--owner` (and, recommended, the same
  `--expect-title`/`--expect-cwd`). It is idempotent; an already-active session reports
  `changed:false`/`alreadyInState:true` and verified readback.
- **If archive is refused (`SESSION_ACTIVE`)**: nothing changed; let the active work finish or ask the
  owner to stop it explicitly, then retry. The turn keeps running; do not archive by stopping it.
- **If the response is lost/times out**: re-read state first. `session --id <sid>` plus a fresh
  `archive`/`unarchive` call is state-idempotent: an already-archived session returns
  `changed:false`/`alreadyInState:true` with readback; an already-active one behaves the same for
  `unarchive`. Replaying the same `requestId` + payload returns `replayed:true` without re-applying
  (`deduplicated:false` after completion; `deduplicated:true` for a concurrent join). If the prior request
  was left `pending`/`uncertain`, replaying it makes the bridge read back the state and finalize with
  `recovered:true` (or perform exactly one bounded native retry), never an unbounded retry loop. Never mint
  a new owner/session identity to "retry", and never delete files to reset state.
- **If readback is unverified (exit 3 / `SESSION_ARCHIVE_UNCERTAIN`)**: report uncertainty; do not claim
  archived/restored. Inspect `session`/`list` and the response `verification`/`warnings`; the owner can
  retry the same command or unarchive to restore a known state. Escalate before any manual repair.
- **Real-field caution — `control stop` may time out or return HTTP 500**: a stop operation can be slow or
  fail in the field. **Diagnose before retrying**: read `control-status --request-id <id>`, `session`,
  and `queue` to learn whether the turn actually ended (it may be `aborted`/`ended` even if the HTTP call
  timed out or returned 500); then decide with the owner. Do not blindly repeat `stop` (and never use
  `stop` merely to make an archive succeed). **Archive is the preferred reversible way to hide a finished
  session**; stop/continue are for runtime control, archive/unarchive are for session state.
  A real-field high-concurrency stop incident (known 0.6 risk, **not fixed** in this 0.7 archive increment):
  a `control stop` returned a pre-admission **500 INTERNAL**, the control record was **not persisted**, and
  the audit pointed to a likely native session-list timeout. That was **not a successful stop** — do not
  report it as stopped; inspect `control-status`/`session`/`queue` and treat the absence of a persisted
  record as "stop not accepted/confirmed". Archive/unarchive in 0.7 does not change stop semantics.
- **Rollback of the release** does not touch session data: Skill rollback restores Skill files; plugin
  rollback restores plugin files/removes the endpoint (a restart may be required — see
  [INSTALL-ENABLE](../skill/dsh-dot-bridge/references/INSTALL-ENABLE.md)). Archived state lives in native
  workspace metadata, not in the bridge/Skill files; rolling back the bridge does not unarchive sessions
  and does not delete them.
- **Rollback of an archive** is always `unarchive` (reversible-first). There is no "delete rollback"
  because delete is not offered.

## 8. Delete: why it is unavailable, and the exact boundary

What DSH `0.2.0-rc.2` actually provides (read-only source/doc research):

- **No native session-delete API.** Native package docs say it explicitly:
  `dsh-client-ui-workspace` — “No Session deletion — sessions can be archived but never deleted … archived
  rows stay recoverable in place through the archived view filter and the search results' unarchive
  action, and Workspace registration deletion does not delete Sessions.”; `dsh-workspace` — removal never
  deletes data and session deletion/folder removal are “separate, absent capabilities”;
  `dsh-session-persistence` — “No deletion or retention API — pruning stored sessions is out-of-band
  backend maintenance.”; `dsh-acp` lists session deletion as outside ACP. `sessionController`/`session`
  expose no archive, unarchive, or delete.
- **`workspace.delete` is not session delete.** It unregisters a workspace while explicitly retaining
  files and sessions.
- **ACP `session/delete` is not a DSH native session-controller capability.** It belongs to the external
  ACP agent protocol, is listed outside ACP, and is not a supported way to delete DSH sessions; this
  release does not call it, and does not automate the GUI, to simulate deletion.
- **Filesystem deletion of session directories is forbidden** — it would bypass native integrity, leave no
  verification, and is precisely the unsafe "fake delete" this stage rejects. Only out-of-band backend
  pruning (owner/external maintenance, outside this bridge) could reclaim stored session data.

Therefore in `0.8.2-staged`:

- There is **no working `delete` CLI command and no working bridge delete endpoint**. `client delete`
  refuses locally (`SESSION_DELETE_UNSUPPORTED`, exit `2`, `noSideEffects:true`) without contacting the
  bridge; `POST /v1/session-delete` (any valid JSON object) is a refusal-only endpoint returning
  `501 SESSION_DELETE_UNSUPPORTED` with details `{available:false, nativeSessionDelete:false, nativeApi:null,
  deleted:false, filesystemTouched:false, guiOrAcpFallback:false, alternatives:['/v1/session-archive',
  '/v1/session-unarchive']}` and performs no native, filesystem, or list operation.
- `doctor`/`status` report delete as unsupported (`sessionManagement.deleteSupported:false`) rather than
  pretending it is available. Help text marks delete as unavailable, not as a feature; no confirmation flag
  enables it.
- If a future DSH version ships a true native session-delete API, a separate opt-in version would have to
  require **all** of: explicit full `sessionId`; verifiable `--expect-title` **and** `--expect-cwd` (not
  optional); an explicit irreversible acknowledgment and second confirmation tied to the exact session ID;
  the owner authorization identity; refusal for active/running, deny-listed, and out-of-scope sessions; a
  clear irreversible warning in help and JSON; a native-only call with readback verification; and
  `filesystemTouched:false` (never filesystem/GUI/ACP deletion). **None of that is implemented or exposed
  now**, and nothing in this stage should be described as a controlled delete.

## 9. Verified and not verified

- **Live synthetic (`0.8.2-staged`):** archive succeeded with readback, unarchive restored the session, re-archive succeeded; another synthetic test session was archived. The bridge did not delete session files.
- **Mock/synthetic only:** active-turn/`SESSION_ACTIVE` refusal without stopping work, archived-session gate on late wakes, list hiding/showing archived, wrong-owner and explicit `enabled:false` refusal, idempotent replay, delete refusal (`SESSION_DELETE_UNSUPPORTED`), and permission/root/deny interactions. These prove the protocol against synthetic registries, not every live race.
- **Not live-verified:** archive persistence across a real DSH restart; GUI behavior for archived rows; subagent/job/schedule active-refusal combinations; high-contention archive/active races. Native facts are read-only research on installed DSH `0.2.0-rc.2`.
- Version `0.8.2-staged` was independently confirmed and installed on the live host; this public tree is the release source, not a deployment bundle.

## 10. Related references

- [CLI-PROTOCOL](../skill/dsh-dot-bridge/references/CLI-PROTOCOL.md) — exact commands, payloads, response
  fields, error codes, list flags, stop-control caution.
- [CONFIG](../skill/dsh-dot-bridge/references/CONFIG.md) — local `sessionManagement` config, owner
  identity, deny/roots, store.
- [SECURITY](../skill/dsh-dot-bridge/references/SECURITY.md) — authorization identity, untrusted prompts,
  no filesystem deletion, release hygiene.
- [EXAMPLE-TASKS](../skill/dsh-dot-bridge/references/EXAMPLE-TASKS.md) — natural-language archive/undo
  recipes.
- [FIELD-ACCEPTANCE.md](FIELD-ACCEPTANCE.md) — real acceptance summary and remaining boundaries.
