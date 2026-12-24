# Field acceptance — DSH Dot Bridge 0.8.2-staged

Status: **`0.8.2-staged` independently confirmed and installed on the live host; this package contains the public source only.** The acceptance records themselves (logs, ephemeral synthetic session IDs, private host details) are held by Dot/owner outside this release. Do not add real request/session IDs, owner identities, machine names, absolute paths, tokens or logs to this file or any release file.

## 1. Independent confirmation and installation

Dot independently verified and reported at 2026-12-25 00:22 (local):

- **43 release file hashes match**; the release gate is 43 files / 0 findings.
- **215 mock + 12 isolated installer** checks pass.
- **0.8.2-staged was installed safely on the live host**: the original authorization configuration, original package manifests and the Skill's explicit policy were preserved. No live/diagnostic/other-workspace files were modified by this documentation closeout.

This is the real acceptance basis for the release. The 0.8.2 task stage was isolated mock/fault-injection; it did not deploy or restart the host. Older field narratives are not repeated here; only decisions and limits that still matter are kept.

## 2. Live synthetic acceptance (version `0.8.2-staged`)

The following were exercised on the installed host with synthetic sessions/turns:

| Area | Observed |
| --- | --- |
| create same ID | Two `create` calls with the same ID returned the same native session; the second replay did not create another session. |
| Heartbeat + running marker | A running task produced one heartbeat over a 40-second observation; marker verification while running was `false`, and the `STARTED`/start reply was not treated as final. |
| Final + completion | Real final, terminal state and the completion event passed; replay of the original send ID was `completed` and deduplicated. |
| stop / continue | A separate synthetic turn reached `stopConfirmed:true`; a `continue` associated with that same stop was `delivered` on turn 2; replay stayed on the same turn; final marker verification was `true`. |
| Archive | `archive` → `unarchive` → `archive` again succeeded on synthetic session(s); another test session was archived. |

**What this does not prove:** it is not a claim that every create failure path (delayed/lost receipt, unrelated same-cwd session, ambiguity, owner-confirmation conflicts, workspace-attach failure), every `verify-history` error branch, heartbeat behavior under high load, or every stop/continue race was exercised live. It is not a real pause/resume result (native pause/resume is unsupported and refused), not high-load stress, and not cloud wake. The 0.6 high-load stop incident and other historical residuals are not claimed fixed by this acceptance.

## 3. Decisions that drive the conservative behavior

- **Create never auto-claims a single candidate.** An unrelated native session can appear in the same workspace while a create is in flight, and a unique candidate is not ownership proof. Candidates (even one) therefore return `409 CREATE_UNCERTAIN` / `reconciliation.verdict:"ambiguous"` / `requiresOwnerConfirmation:true`. The owner verifies and replays with `confirmedSessionId`; the bridge never guesses by title, retries blindly, or auto-sends. Only the exact intended ID, a directly returned native ID, or owner confirmation commits; replay is query-only.
- **First-attempt rejection vs retry-attempt rejection.** A fresh first attempt rejected before session creation is `409 CREATE_NATIVE_REJECTED`: pending is cleared and a fresh same-ID attempt is safe. A retry attempt rejected/timeout/lost receipt may still have a first call in flight or completed: the record, intended ID and consumed attempts are kept and reconciled read-only; no clearing, no “no side effect” claim, no second session.
- **Continue requires an observed stop.** A stored `stop_accepted` while the turn is still aborting, `stop_uncertain`, pending/no-cancel or an external-unattributed abort cannot justify continuing; only accepted cancel + inspected `aborted` turn/end does. Pre-stop queued/steer items are legitimate FIFO work and are allowed; queued input inserted after stop acceptance, or an active/newer turn, is stale. One continuation per stop is enforced to prevent duplicate turns; a prompt-uncertain continuation is observation-only on same-ID replay.
- **Heartbeat must not block other tasks.** A native inspect that ignores cancellation must not consume the whole heartbeat loop; each read is bounded by its own timeout and tick deadline, one pending read per session, global cap 100, late results never publish. The timer's Cordis `host.interval` getter failure is handled by a gated raw `setInterval` fallback, not by disabling heartbeat silently.
- **Archive explicit off and opt-in.** `sessionManagement.enabled:false` must mean off even with an identity; unconfigured `enabled:false` + `archiveSupported:true` is the expected opt-in state, not a native failure. No owner config is changed or activated by the bridge.
- **`verify-history` must not accept a start reply or user marker as final.** The old client returned `verified:true` from a user marker plus the first assistant text, without checking exact final marker or terminal state. The current check separately verifies the last assistant text after the marker (exact marker, optional `--assistant-contains` in the final) and an independent idle/sequence terminal snapshot. `verified`/exit 0 require both.

## 4. Tests confirmed

- **215 mock** = 192 baseline/expanded (133 baseline/control + 39 heartbeat/stop/timer + 20 create) + 11 independent fault scenarios + 12 `verify-history` regressions.
  - 0.8.2 keeps all 191 prior mocks running; create C7 and the control "continue while stop is unobserved" assertion were updated for the stricter semantics, and one new control continuation-recovery test was added (control 20).
  - Independent 11 covers retry-rejection, unrelated same-cwd session, query-only replay, duplicate send, unconfirmed/confirmed/racing continue, archive absent/explicit-off/on, abort-ignoring heartbeat.
  - `verify-history` 12 covers start reply without marker, start-only with marker, final marker + running, intervening user, missing assistant, missing marker, session timeout, stale sequence, literal marker/`--assistant-contains`, latest anchor, usage/unknown target, and read-only deltas.
- **12 isolated installer/upgrade/restart-probe/rollback** checks; real profile only hash-checked read-only.
- Release gate **43 files / 0 findings**; relay check disabled/no network. Technical detail: an earlier create C20 timing run was flaky under load because a 550 ms delayed create could land before the 300 ms timeout response; the test-only margin was widened to 1200 ms and the suite passed three consecutive create runs plus the final full run. No plugin/client change.

## 5. Provenance and MIT

- 0.8.2 is an increment over this project's own 0.8.1 source, absorbing correct fixes from this project's independent review, plus the `verify-history` fix and two continuation refinements (pre-stop FIFO; observation-only replay). No third-party code, copied upstream source or private history is included.
- The public tree is the 43-file allowlist; Git publication uses a fresh local parentless snapshot prepared by Dot. No private `.git` history is imported. Private acceptance records, release artifacts, candidate patches/reports, runtime stores, logs, screenshots and isolated fixtures are not part of the release.
- MIT license; owner reviews the copyright line before publication.

## 6. Residual limits (not blockers, not hidden)

- **Continue is snapshot-based:** precheck has no native CAS; a new turn/input between precheck and prompt cannot duplicate the prompt but may queue the continuation to a later turn. One attempt per stop. After `throwAfterAccept` + observation finalization the record may be delivered/completed while retaining `errorCode:"CONTROL_PROMPT_FAILED"` as attempt history; state/nativeAccepted/observation are authoritative. If the prompt never landed, confirm idle and use a new `send` — a new continue ID for the old stop is not a recovery path.
- **verify-history terminal is a point-in-time snapshot:** `history` and `session` are separate reads; a turn/input may arrive between them. Idle does not prove the native turn ended `completed` (aborted/interrupted or queued work can be idle). Strict completion proof is the send/request receipt (`final`, `turnEnded`, `turnReasonKind`, `state`) or control-status for a bridge-owned stop. `--limit` truncation may miss the anchor/final; the raw title/message output is owner-local and must not be pasted into public material.
- **Heartbeat cap:** pending-map cap 100 is code-enforced and fail-closed but was not stress-tested above the cap; a never-settling read keeps that session skipped. One heartbeat over 40 s was observed live; high-load cadence is unverified.
- **Create:** single unbound candidate is reported as `ambiguous` (conservative bucket; `candidateCount` is explicit); missing/unusable baseline yields `not_found` / bounded retry / `insufficient` / `CREATE_OTHER_CREATE_ACTIVE` depending on what is provable; fresh first-attempt `CREATE_NATIVE_REJECTED` relies on `rejected` being pre-session (verified against native source); legacy `baseline_evidence` is replay-only.
- **Archive:** explicit `enabled:false` is 0.8.2 semantics; older builds ignore it and require removing `ownerIdentity`. Archive/restore does not stop active work or delete data; native activity-check vs archive-write is not atomic, so in-flight work may finish while subsequent steps are blocked.
- **Heartbeat is not cloud wake.** No relay/public port or true wake was enabled or verified. Native pause/resume is unsupported and refused. High-load stop/continue and the historical 0.6 high-load stop incident are not claimed fixed. All current limits are implementation boundaries, not acceptance successes.
