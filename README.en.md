# DSH Dot Bridge — local DSH bridge (0.8.2-staged)

`dsh-dot-bridge` is a loopback-only, same-user-token-authenticated DSH plugin plus a local CLI and a distributable companion Skill. It maps Dot/Agent requests to native DSH session operations: model/image/file input, create/send/queue/steer/stop/continue, reversible archive, completion events, `message_dot` messages, low-frequency heartbeat, and conservative reconciliation for uncertain outcomes.

**Version and status:** `0.8.2-staged`. Dot independently confirmed that the 43 release file hashes match, all 215 mock tests and 12 isolated installer tests pass, and the build is installed safely on the live host with the original authorization configuration, original package manifests and Skill explicit policy preserved. This release package changes no runtime configuration and contains no deployment credentials or private acceptance records.

**Live synthetic acceptance (Dot, 0.8.2-staged):**
- Two creates with the same ID return the same native session; the second replay creates nothing new.
- While running, marker verification is false and `STARTED` is not treated as final; one heartbeat is observed over 40 seconds.
- Real final, terminal state and the completion event pass; replay of the original send ID is `completed`/deduplicated.
- A separate synthetic turn reports `stopConfirmed:true`; a continue associated with the same stop is `delivered` on turn 2, replay stays on that turn, and final marker verification is true.
- archive → unarchive → archive again succeeds; a second test session is archived.

**Not claimed:** all arbitrary failure paths pass, cloud wake, real pause/resume, or high-load stress. This is evidence for the synthetic paths exercised, not proof for every failure mode. Prior-version field narratives are not carried into this release; technical decisions and limits remain in [HEARTBEAT-AND-RECOVERY.md](docs/HEARTBEAT-AND-RECOVERY.md).

## Current behavior and design trade-offs

### create: explicit ID and conservative reconciliation

- A new create persists an explicit `intendedSessionId` and a bounded baseline (IDs/counts/hashes only; no body/title) before the native call. It commits only on the exact intended ID, an actual ID returned directly by native, or an owner-verified `confirmedSessionId`; replay queries only — no blind create, title guessing, replacement ID, or automatic send.
- **No single-candidate auto-claim:** an unrelated session may appear in the same workspace while a create is in flight, so even one unbound candidate returns `409 CREATE_UNCERTAIN` (`reconciliation.verdict:"ambiguous"`, `candidateCount`, `candidateSessionIds<=5`, `requiresOwnerConfirmation:true`). The owner verifies and replays the same requestId with `confirmedSessionId`. The cost is occasional manual confirmation; the benefit is not mistaking someone else's session for our result.
- An explicit **first-attempt** pre-session rejection (native `gateway/bad-request`/`workspace/not-found` before ensureSession, or failure before session creation) returns `409 CREATE_NATIVE_REJECTED`, clears pending, and allows a fresh same-ID attempt. A **retry-attempt** rejection/timeout/lost receipt keeps the record/intended ID/attempt count and reconciles read-only: it no longer clears the record or claims “no side effect.” The original request makes at most 2 same-ID native calls; replay only queries.
- Post-commit title/model/workspace failure still returns 200 `created:true` + phases/warnings with state `created`, and replay completes missing phases; `CREATE_STATE_MISMATCH` refuses to replace a created session that disappeared or changed cwd.

### stop / continue: confirm the stop, then continue

- `continue` requires an observed stop: native cancel accepted and an inspected turn/end `aborted`. A stored `stop_accepted` without an observed aborted end, `stop_uncertain`, pending/no-cancel, an external-unattributed abort, or completed => `409 STOP_NOT_CONFIRMED`, 0 prompts/cancels.
- Continue re-inspects first: an active/newer turn, or queue/steer input inserted **after** stop acceptance (`pendingSeq > stop.acceptedSeq`) => `409 CONTINUE_STALE_STOP`. Pre-stop queued/steer items stay FIFO and may run first; a legacy stop without `acceptedSeq` treats any queued item as stale.
- At most one continuation per stop: concurrent different IDs or recovery re-entry => `409 CONTINUE_ALREADY_ATTEMPTED`; when a new turn is already observed, a new ID may hit `CONTINUE_STALE_STOP` first; either way 0 prompts and no retry. A rejected concurrent/new ID is final-failed; replay of the original ID is idempotent.
- A prompt throw/no acknowledgment => `502 CONTROL_PROMPT_UNCERTAIN` with record `uncertain`, `nativeMutationAttempted:true`. **Same-requestId replay observes only:** no second prompt and no rewrite of uncertain to failed; it finalizes if the message/turn is observed, otherwise returns 502 (`observationOnly:true`). If the prompt never landed, confirm idle and use a new `send` for a new turn; never mint a new continue ID for the old stop. After `throwAfterAccept` finalization the record may be delivered/completed while retaining `errorCode:"CONTROL_PROMPT_FAILED"` as attempt history; state/nativeAccepted/observation are authoritative.
- Limits: the precheck is a point-in-time snapshot with no native CAS; new input cannot duplicate the prompt but may queue the continuation to a later turn. High-load stop/continue is not stress-proven; native `pause`/`resume` are unsupported and explicitly refused, never simulated.

### Heartbeat: local inbox only, bounded reads

- Only for bridge-authorized, genuinely active native tasks: candidates come from `pending_prompt`/`accepted`/`timeout` and control prompt records, and inspect must show an active turn containing that requestId. Events are `kind:"progress"`, `heartbeat:true`, `reportToUser:false` over the existing `dot-messages.json` + `/v1/messages` long-poll/ACK; no new endpoint/command/resident process; default 30 s, configurable/off; never forwarded; `delivery:"local-inbox-only"`, `externalRelay:false`, `trueWake:false`.
- Public progress is limited to assistant `type:"text"` after the active turn started, normalized and bounded; no hidden reasoning, user body, tool arguments or raw errors.
- Each candidate inspect has its own timeout bounded by the tick deadline; one outstanding read per session and a global cap of 100. A pending read is skipped (`HEARTBEAT_INSPECT_PENDING`/timeout), other candidates and later ticks continue, and late results only clear pending — they never publish or backfill. A never-settling read keeps that session skipped (fail-closed); the cap of 100 is not stress-tested beyond cap.
- Timer prefers Cordis `host.interval`. The real root cause was Cordis 4's timer accessor throwing `cannot get property "timer" without inject` at the **getter** because the fiber did not inject `timer` (not a timer-service outage). 0.8.2 reads/calls and validates the disposer inside try; missing/throw/incompatible => raw `setInterval`+`unref`+`clearInterval` with mode+generation gating so a partially registered native callback is inert and never duplicates ticks; cleanup disables native and raw; `timerRunning`/`timerSource` (`raw-setinterval` or `cordis-interval`) are reported only after establishment, and both failing leaves false/null while the bridge still starts. Heartbeat is **not** cloud wake; `lastTickAt` stays null until the first tick.

### Archive: reversible, explicit off, opt-in

- `archive`/`unarchive` require the full sessionId plus the owner authorization label; they change native archive state only, never delete session files or stop active work. `delete` is unsupported and never faked; `/v1/session-delete` is a refusal diagnostic only.
- `sessionManagement.enabled:false` **explicitly disables** archive/restore even with `ownerIdentity` (`403 SESSION_MANAGEMENT_DISABLED`, 0 native calls). A non-boolean `enabled` disables and surfaces `status.sessionManagement.configError:"SESSION_MANAGEMENT_CONFIG_INVALID"`; archive keeps top-level `403 SESSION_MANAGEMENT_DISABLED` with `details.configError` set the same.
- Without an owner identity, `enabled:false` + `archiveSupported:true` is the expected opt-in state, not a failure. Builds older than 0.8.2 ignore `enabled:false`; there, remove `ownerIdentity` to close archive. On 0.8.2 either works; removal remains defense-in-depth.
- Archived sessions reject send and all control mutations (`SESSION_ARCHIVED`); read-only `session`/`history`/`queue`/request state still work. Archive/restore passed live synthetic checks; this is not a claim that every active-refusal race is live-covered.

### `verify-history`: separate exact assistant final and terminal state

- Old defect: after finding a user message containing the marker, the client treated the first assistant text after it (possibly only a start reply, even without the marker) as the reply and returned `verified:true`, never checking terminal state. 0.8.2 performs two independent checks:
  1. **Exact assistant final:** anchor at the latest user message containing the marker; take the **last** non-empty assistant text before the next user. `assistantFinalOk` requires no intervening user, a final reply, seq after the anchor, the exact marker in the final text, and `--assistant-contains` in the final text if supplied. A running turn with only `STARTED`/a start reply cannot pass.
  2. **Terminal state:** read-only `session`; `terminalOk` requires `idle===true`, `running!==true`, and `seqAligned` (`lastSeq>=finalSeq` and `>=historyLastSeq` with a final; history snapshot when there is no final — a missing final reports an assistant error, not a sequence mismatch).
- `verified = assistantFinalOk && terminalOk`; exit 0 only then; otherwise exit 2 with `errorCode` (primary) and `errorCodes`: `MARKER_NOT_FOUND`, `INTERVENING_USER_MESSAGE`, `ASSISTANT_FINAL_NOT_FOUND`, `ASSISTANT_FINAL_BEFORE_USER`, `ASSISTANT_FINAL_MARKER_NOT_FOUND`, `ASSISTANT_FINAL_CONTAINS_MISSING`, `TERMINAL_STATE_UNAVAILABLE` (with `terminal.detailCode`), `TERMINAL_STATE_NOT_IDLE`, `TERMINAL_STATE_SEQ_MISMATCH`. It calls only `history` and `session`; no mutation.
- Live checks covered: running marker false, `STARTED` not final; real final and terminal pass. Boundary: terminal is a point-in-time idle/sequence snapshot from two non-atomic reads, not proof of the native turn/end reason (aborted/interrupted or queued work may be idle); for strict completion use send/request receipts (`final`/`turnEnded`/`turnReasonKind`/`state`) or control-status for a bridge-owned stop. `--limit` truncation may miss the anchor/final. Output contains raw public title/message text on local stdout; keep it out of public material.

## Security model

- Loopback `127.0.0.1` random port only; every `/v1/*` uses a 256-bit same-user Bearer token (read after ACL preflight). No unauthenticated endpoint, LAN/tunnel/public port, generic proxy/exec or arbitrary file read.
- Explicit roots and deny: artifact/input limited to session cwd or explicit `allowed*Roots` (empty default = fail closed); deny ID/title hits rejected; exact identity/scope checks cover send/control/create/archive; cross-host requires explicit host alias/endpoint/pin.
- Data minimization: stores/audits keep IDs, state, hashes/lengths and bounded metadata; no message bodies, assistant text, reasoning, tool content, raw errors, titles or tokens. `message_dot`/heartbeat stay in the local inbox; forwarder is off by default and never receives heartbeats.
- Not provided: cloud Dot wake, real session delete, real pause/resume, bypassing native permissions/ACL/high-load/concurrency limits, unauthorized session operations, silent cross-host routing.

## Verification and release hygiene

- **Tests:** 215 mock (192 baseline/expanded: 133 baseline/control + 39 heartbeat/stop + 20 create; 11 independent fault scenarios; 12 `verify-history` regressions) + 12 isolated installer/upgrade/rollback = **227 checks**, all passing; release gate **43 files / 0 findings**, relay disabled/no network.
- Dot independently confirmed the 0.8.2 code/test/allowlist facts. This package contains only generic source, synthetic tests, concise docs, Skill references and the MIT LICENSE; no acceptance records, private repositories/history, runtime stores, logs, screenshots or real IDs/tokens/machine paths.
- Technical decisions and residual risks: [FIELD-ACCEPTANCE.md](docs/FIELD-ACCEPTANCE.md), [HEARTBEAT-AND-RECOVERY.md](docs/HEARTBEAT-AND-RECOVERY.md). CLI/HTTP contract: [Skill](skill/dsh-dot-bridge/SKILL.md), [CLI-PROTOCOL.md](skill/dsh-dot-bridge/references/CLI-PROTOCOL.md). Config/install/security/archive/multi-host/wake: [CONFIG.md](skill/dsh-dot-bridge/references/CONFIG.md), [INSTALL-ENABLE.md](skill/dsh-dot-bridge/references/INSTALL-ENABLE.md), [SECURITY.md](skill/dsh-dot-bridge/references/SECURITY.md), [SESSION-MANAGEMENT.md](docs/SESSION-MANAGEMENT.md), [MULTI-HOST-PAIRING.md](docs/MULTI-HOST-PAIRING.md), [DOT-WAKE-ADAPTER.md](docs/DOT-WAKE-ADAPTER.md), [RELAY-WAKE.md](skill/dsh-dot-bridge/references/RELAY-WAKE.md).

## License

MIT; see [LICENSE](LICENSE).
