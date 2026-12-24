# Completion events vs. true Dot wake — evaluation and prerequisites

## What is implemented and verified in 0.8.2

- **Implemented:** the bridge subscribes to the native durable `session/event` stream inside the
  running DSH host, filters to bridge-authorized turns, and writes a bounded durable local outbox. A
  local client can `subscribe` (bounded long-poll up to 30 s) and `ack`; events survive client/bridge
  restarts; missed turn endings for unresolved tasks are recovered once at bridge start.
- **Verified:** a real completion event was observed on the live synthetic turn with terminal/final state; the local outbox/long-poll path (latency, wake, dedupe, ack/replay, offline client/bridge recovery, scoping, non-blocking wait, no content/path/reply/reasoning leakage, dirty-outbox containment, honest 501 without native subscription) is exercised in mock/synthetic tests. Private acceptance records are not part of this release.
- **Not implemented / not claimed:** background wake-up of Dot, remote delivery, third-party relay
  deployment, public ports, or a running adapter that sends completion events anywhere. The local
  long-poll only works **while a client is running and waiting**. Nothing here starts Dot or makes an
  offline Dot act. The user's current Dot automation webhook schema has no DSH/native event source; this
  was a stated starting fact and remains a real integration gap.

## Relay research (public READMEs only; no install/deploy/outbound calls)

Two public, MIT-licensed companion projects were reviewed by fetching their public README documents only
(no install, no network deployment, no relay calls, no external data submitted):

- `https://github.com/hartienyu/dsh-dot-bridge` (README: `main`; reported v0.6.1): a self-hosted **MCP
  Events relay**. DSH calls the relay's HTTPS management API; the relay sends a `job.created` webhook to
  Dot; Dot claims the job and writes the result; exposed tools include `dot_status`, `dot_delegate`,
  `dot_job`, `dot_cancel`. The README distinguishes requested `model` from Dot-reported `reportedModel`
  (not native actual), uses a private-prefix HTTPS `mcpRelayUrl`, an admin token via environment variable,
  relay state/journal files, and `dot_delegate` default `read_only: true` (a tool default, not proven
  isolation). A subscription is not delivery; actual Dot receipt must be verified.
- `https://github.com/hartienyu/dsh-dot-mcp-server` (README: `main`; reported v0.2.0): a self-hosted queue
  service. REST submit → SQLite transaction → signed `job.created` webhook → MCP client `claim_job` →
  `complete_job` → REST query. Documented prerequisites/behaviors: Node ≥ 22.13; single instance; a
  separate `ADMIN_TOKEN` plus MCP identity/OAuth; management API with Bearer; `POST /api/jobs` requires
  `Idempotency-Key` (201 create / 200 replay / 409 conflict); `/api/operations/:key`, `GET
  /api/jobs/:id?wait=1&timeout=N`, cancel, recover; webhook at-least-once with stable `webhook-id`,
  retries and dead-letter; `claim_job` returns claim/fencing tokens; production callbacks accepted only by
  `https://connectors.api.openai.com:443`, with public DNS/TLS and signature challenge, no redirects;
  local test is an explicit `allowLocalTest` boolean, not a production path; the custom MCP must be
  connected to the target Dot workspace. The README requires the custom MCP/OAuth/public callback to be
  jointly deployed and tested in the target environment.

These README claims are external data, not independently verified here and not copied into this release;
only the public URLs and high-level integration facts are recorded.

## Can a configurable companion adapter be added later?

**Technically yes, as an explicit opt-in, separately deployed bridge-side relay forwarder — not as part of
the default local bridge and not as a verified wake feature now.** It does not require relaxing the local
plugin's loopback-only, no-public-port design: the forwarder would be a separate component (or an
explicitly disabled optional config) making **outbound** HTTPS calls to a self-hosted relay, while the
local plugin remains loopback-only.

This stage deliberately does **not** ship an enabled outbound adapter or deploy anything. It provides:

- `adapters/dot-mcp-relay.example.json` — a placeholder-only planning config (`enabled:false`,
  `.invalid` URL, env-var secret names, no real values) that a future owner-reviewed adapter could
  validate/consume;
- `scripts/relay-config-check.mjs` — offline validator for that config shape; it performs **no** network
  I/O and refuses enabled/non-placeholder production URLs by default. It is not a relay client;
- this document's minimum protocol/security requirements and acceptance criteria.

### Minimum event protocol (for a future forwarder)

Outbound event → relay queue (no task/reply/file content; metadata only):

```json
{
  "schemaVersion": 1,
  "source": "dsh-dot-bridge",
  "type": "dsh.task.completion",
  "eventId": "evt_<32hex>",
  "requestId": "<bridge-request-id>",
  "sessionId": "<native-session-id>",
  "status": "completed|aborted|failed|interrupted|ended",
  "timestamp": "<iso>"
}
```

- `POST <relay-base>/api/jobs` with `Idempotency-Key: <eventId>` (retry-safe; 201/200 replay, 409 means
  same key different body — fail closed, do not reuse the key for different data); `Authorization:
  Bearer <admin token from env/secret store>`; `Content-Type: application/json`.
- Integrity: HMAC-SHA256 over `timestamp + "\n" + rawBody` with a shared webhook secret loaded from
  env/secret store; header e.g. `X-DSH-Timestamp`, `X-DSH-Signature: sha256=<hex>`; receiver enforces a
  short clock skew window and constant-time comparison. Admin-token and webhook secrets are **separate**
  and never placed in config files, prompts, task payloads, logs, or event metadata.
- Delivery: relay sends signed `job.created` to Dot (at-least-once, stable `webhook-id`); Dot dedupes by
  `webhook-id`/`eventId`, claims with claim/fencing token, and acts while **not** waiting for a local
  long-poll. Forwarder retries on 429/5xx/timeout with bounded exponential backoff + jitter, sends
  `Idempotency-Key` every time, treats 4xx (except 408/429) as permanent, and reports/records dead-letter
  state without replaying a different payload under the same key. Ack the local outbox event only after
  the relay has durably accepted it (2xx); local ack is not proof that Dot received or acted on it.
- Ordering/duplicates: events carry `eventId` + `requestId` + `status`; consumers dedupe by `eventId` and
  treat repeated `webhook-id` as the same delivery. Never use "subscribed" as evidence of delivery.

### Required real deployment dependencies (none are satisfied in this stage)

1. **Relay:** a separately deployed instance (self-hosted; single instance, durable DB/journal) with
   HTTPS and a private URL prefix; admin token and webhook signing secret provisioned via secret
   storage; egress/TLS trust from the bridge host; state/backup/monitoring and dead-letter handling.
2. **Custom MCP/OAuth + public callback:** a custom MCP server connected to the target Dot workspace;
   OAuth/identity per the relay's requirements; a publicly reachable HTTPS callback matching the
   provider's allowlist (e.g. `https://connectors.api.openai.com:443` for the reviewed server);
   public DNS/TLS, signature challenge, no redirects; `allowLocalTest` only for an explicit isolated test,
   never production.
3. **Dot behavior:** real Dot must receive the `job.created` webhook while not waiting and actually act
   (claim/run/complete). The reviewed relay's `reportedModel` is Dot-reported, not native actual; native
   DSH model readback still comes only from the local bridge.
4. **Forwarder implementation + review:** not present in this stage; would need its own idempotency,
   retry, secret handling, egress allowlist, observability, and failure tests (offline, 429, timeout,
   duplicate webhook, signature failure, dead-letter) and must never expose a public port or weaken the
   local bridge's loopback-only fences.
5. **Acceptance evidence:** a real end-to-end test with real Dot not waiting, real relay/MCP/OAuth
   connection, showing delivery + Dot action + dedupe/retry behavior. This has **not** happened.

### What the user should be told now

- Locally: "Completion events are available while a client is connected/subscribed and can be replayed
  from the durable local outbox after reconnect/restart; this is not a background wake."
- For real-time Dot wake: "That requires the separate relay/custom MCP/OAuth deployment and a real Dot
  acceptance test. The current bridge does not do it by default, and this stage has not deployed or
  verified it. I can prepare an opt-in adapter/config contract for a later, explicitly approved
  deployment; no data will be sent to any relay until you configure and approve it."

No public port, no third-party installation, no outbound relay traffic, no real Dot control, and no claim
of delivered/acted wake are part of this stage.

## 0.6.0 update — local proactive messages + optional forwarder; true cloud Dot wake still unverified

- **Implemented and mock-verified locally:** native DSH tool `message_dot` → durable local message inbox (`/v1/messages`, cursor/ACK) → a local Dot/executor that is *already listening/waiting on the selected computer* can receive mid-turn clarification/risk/decision/progress messages before `turn/end`. Dot can reply via native `send --mode queue|steer --in-reply-to <messageId>`. This is real local bidirectional collaboration in the tested scope, not a wake mechanism: it does not start Dot, a browser, a phone, or another computer.
- **Optional pluggable HTTP forwarder (implemented, disabled by default):** with `messageForwarder.enabled=true`, new messages are POSTed to an owner-configured HTTPS URL (plain HTTP is accepted only for explicit loopback mock destinations; other HTTP is rejected with `FORWARDER_HTTP_NOT_ALLOWED`) with HMAC-SHA256 signature headers (`x-dsh-dot-event-id`, `x-dsh-dot-host-id`, `x-dsh-dot-timestamp`, `x-dsh-dot-signature`), bounded retries (default 3/hard 5), 2xx Ack, and a durable pending outbox resumed after restart. `adapters/dot-mcp-relay.example.json` and `scripts/relay-config-check.mjs` remain a disabled planning adapter; they do not deploy or call a relay. In this stage the forwarder is exercised only against a local loopback mock; no external relay, public callback, MCP Events service, or real Dot auto-wake was deployed or verified. Redirects are refused (`fetch redirect:"error"`; 3xx → `REDIRECT_BLOCKED`, no retry) so signed headers/body are never followed to another origin.
- **True cloud Dot auto-wake requirements remain:** an owner-run public connector/MCP Events relay with a real callback/OAuth or equivalent, a real Dot that can act when not waiting, and the owner's explicit configuration/privacy approval. The bridge cannot make a phone discover a computer or make cloud Dot reach `127.0.0.1`; a connected local executor on each selected computer is required. If a user needs true wake, state clearly that it still needs the official connector/relay deployment and an independent end-to-end test; do not claim it from mock tests or from the local forwarder alone.
- **Multi-host delivery:** each host has its own local inbox/outbox and `hostId`; a consumer must select the intended connected host and must not merge/replay one host's cursor against another host's inbox. Completion and message events carry `hostId` so misrouting is detectable.

## 0.7.0 note — archive is not a wake or notification mechanism

- Archiving or unarchiving a session does **not** wake Dot, a phone, or the user, and it emits no
  completion event. It is a reversible session-state change (hide/restore from the normal session list),
  not a delivery, scheduler, or relay feature; the wake prerequisites above are unchanged and still
  unverified.
- Archived sessions are blocked from running new work by the native archived-session gate: `send` and all
  `control` mutations return `409 SESSION_ARCHIVED` (no prompt, no late wake-up turn). Read-only
  `session`/`history`/`queue`/`request`/`control-status` still work. Use `unarchive` (owner-authorized,
  reversible) before continuing the session; do not try to "wake" an archived session via messages,
  dispatch, or relay events.
- `audit`/session-management operations are local bridge actions; they are not forwarded to the optional
  message forwarder or any relay, and they do not change the no-public-port/no-third-party-relay boundary.
  Delete is unavailable (see `docs/SESSION-MANAGEMENT.md`); never treat archive as a substitute wake
  acknowledgement or deletion.

## 0.8.0 note — heartbeat is local-only and never forwarded; true wake remains unverified

- Heartbeat events (`heartbeat:true`, `reportToUser:false`, `kind:"progress"`) are written to the local
  `dot-messages.json` inbox and delivered only through the existing `/v1/messages` long-poll + `messages-ack`.
  They are **not** sent to `messageForwarder` (both the heartbeat emit path and `notify()` gate them), so an
  owner-enabled 0.6/0.7 forwarder that receives ordinary `message_dot` messages receives **zero** heartbeat
  payloads. `status.heartbeat` reports `delivery:"local-inbox-only"`, `localOnly:true`, `externalRelay:false`,
  `trueWake:false`.
- Heartbeat is "observed still active at native inspect", not completion, not a wake, and not a user-visible
  answer. Completion push/`completions` and final `request` state remain authoritative for turn end. A Dot
  client that is offline receives unacked heartbeat events on reconnect via cursor/ACK replay (bounded by
  `retainPerRequest`), with no fabricated catch-up beats; this still requires the client to poll/connect.
- The true-wake verdict is unchanged from 0.6/0.7: no publicly supported DSH-native mechanism wakes an offline
  third-party Dot. `dsh-webhook` is an inbound event that creates a new DSH session; `dsh-schedule` creates
  DSH-internal follow-up messages; the optional HMAC forwarder is an owner-run outbound HTTP hook (disabled by
  default, HTTPS/loopback-HTTP only, no redirects) and is **not verified** cloud Dot wake. This stage configured
  no relay, sent no private content, opened no public port, and did not test live wake.
- Create reconciliation (`CREATE_UNCERTAIN`/`confirmedSessionId`) and stop admission are also local-only control
  plane changes; neither is a notification/wake channel and neither auto-sends to a reconstructed or real
  session.
