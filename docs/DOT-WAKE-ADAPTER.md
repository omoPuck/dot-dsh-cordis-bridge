# Dot wake adapter — evaluation and placeholder contract

Status: **evaluation only; no relay client implemented or deployed; no outbound traffic; no real Dot wake
verified.** This document is public-release-safe (placeholders only). It accompanies
`adapters/dot-mcp-relay.example.json` and the offline validator `scripts/relay-config-check.mjs`.

## Current local capability (honest scope)

- The bridge subscribes to the native durable `session/event` stream while the DSH host is running,
  filters to bridge-authorized task turns, and stores completion metadata in a bounded local outbox.
- A local client can `subscribe` (bounded long-poll up to 30 s) and `ack`; offline clients replay from a
  cursor; missed terminal events for unresolved tasks are recovered once at bridge start.
- This is a **runtime listener + durable local replay**, not a background wake for Dot. If no client is
  running/subscribed, the event waits in the local outbox; Dot is not started, pushed, or woken.
- Mock tests cover push latency, dedupe, ack/replay, offline client/bridge recovery, scoping, non-blocking
  wait, no content leakage, and honest "unavailable"/"degraded" reporting. Live Dot wake is **not** tested.

The current Dot automation webhook schema has no native DSH completion source. Real-time Dot wake
therefore needs a custom integration, not just this bridge.

## Public relay options reviewed (READMEs only)

Fetched read-only; no install, deployment, calls, or external data:

- <https://github.com/hartienyu/dsh-dot-bridge> (reported v0.6.1): self-hosted MCP Events relay; DSH uses
  its HTTPS management API; relay sends a `job.created` webhook to Dot; Dot claims/completes; tools
  `dot_status`, `dot_delegate`, `dot_job`, `dot_cancel`; private-prefix HTTPS relay URL, admin token from
  env, state/journal. `model` is requested; `reportedModel` is Dot-reported (not native actual).
  `dot_delegate`'s `read_only: true` is a tool default, not proven isolation. Subscription is not delivery.
- <https://github.com/hartienyu/dsh-dot-mcp-server> (reported v0.2.0): self-hosted queue: REST submit →
  SQLite transaction → signed `job.created` webhook → MCP claim/complete → REST query. Node ≥ 22.13,
  single instance, separate `ADMIN_TOKEN` and MCP identity/OAuth, management Bearer, `Idempotency-Key` on
  `POST /api/jobs` (201/200/409), operations/jobs/cancel/recover endpoints, at-least-once webhook with
  stable `webhook-id`/retries/dead-letter, claim/fencing tokens. Production callbacks are accepted only by
  `https://connectors.api.openai.com:443` with public DNS/TLS, signature challenge, no redirects;
  `allowLocalTest` is an explicit isolated-test bool; the custom MCP must be connected to the target Dot
  workspace. The README requires joint deployment/testing in the actual environment.

These are external README claims, not independently verified here and not copied source.

## Feasibility: opt-in companion adapter (future, not in this release)

A configurable adapter is feasible as a **separate, outbound-only forwarder** that reads the local outbox
and posts sanitized completion events to a self-hosted relay. It must not expose a public port, weaken the
bridge's loopback-only server, or be enabled by default. This release ships only the placeholder config and
offline validator; **no forwarder code exists**.

Example placeholder: `adapters/dot-mcp-relay.example.json` (`enabled:false`, `https://relay.example.invalid/
PRIVATE_PREFIX`, secret **env names** only, no real IDs/URLs). Validate offline:

```text
node scripts/relay-config-check.mjs
```

The validator performs no network I/O, rejects `enabled:true`, real relay URLs, secret fields/values,
`allowLocalTest:true`, missing TLS verification/no-redirect policy, and non-placeholder content. It is a
contract check, not a relay client.

### Minimal event protocol (future forwarder)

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

No task text, reply, artifact content/path, title, hidden reasoning, provider URLs, or secrets.

- `POST <relay-base>/api/jobs` with `Authorization: Bearer <admin token from env/secret store>` and
  `Idempotency-Key: <eventId>`. 201/200 = durably accepted; 409 = same key with different body → fail
  closed, never reuse a key for different data; 408/429/5xx retry with bounded exponential backoff/jitter;
  other 4xx permanent. Ack the local outbox event only after relay 2xx, and never treat local ack as proof
  of Dot delivery/action.
- Signed webhook from relay to Dot: `job.created` with stable `webhook-id`; sign `timestamp + "\n" +
  rawBody` using HMAC-SHA256 with a separate webhook secret loaded from env/secret storage; receiver
  enforces clock skew and constant-time verification, dedupes `webhook-id`/`eventId`, claims with
  claim/fencing token, and acts while not waiting.
- Admin-token and webhook secrets are separate and stored in env/secret storage — never in the planning
  config, prompts, task payloads, event metadata, logs, or the Skill.

### Real deployment dependencies (none satisfied here)

1. Separately deployed relay with HTTPS/private prefix, durable DB/journal, admin + webhook secrets,
   egress/TLS trust, backups/monitoring/dead-letter handling.
2. A custom MCP server connected to the target Dot workspace, OAuth/identity for the MCP client, and a
   public HTTPS callback accepted by the provider's allowlist (for the reviewed server,
   `https://connectors.api.openai.com:443`) with public DNS/TLS, signature challenge, no redirects.
   `allowLocalTest` is only for an explicit isolated test, never production.
3. Real Dot receiving `job.created` while **not waiting** and actually acting (claim/run/complete); its
   reported model is Dot-reported, not native DSH readback.
4. Forwarder implementation + review (idempotency, retry, secret handling, egress allowlist,
   observability, offline/duplicate/signature-failure tests) — not present in this stage.
5. Real end-to-end acceptance evidence showing delivery + Dot action + dedupe/retry in the actual
   deployment. **Not performed; do not claim true wake.**

## What to tell the owner

- Locally available now: completion events while a client is connected/subscribed, plus durable replay
  after reconnect/restart; real runtime push from native `turn/end` in the mock harness.
- For true Dot wake: it requires the relay/custom MCP/OAuth/public-callback deployment above and a real
  Dot-not-waiting acceptance test. Current bridge does not do it by default; this release has not deployed or
  verified it. An opt-in adapter/config contract can be prepared for later explicit approval, with no data
  sent until the owner configures and approves it.

## Optional in-plugin HTTP forwarder (disabled by default; true Dot wake unverified)

The plugin now includes an optional, disabled-by-default `messageForwarder` for `message_dot` events.
It is an owner-configured outbound HTTP hook, not a deployed relay or proven cloud wake:

- Disabled unless `messageForwarder.enabled === true`; while disabled, status reports `mode:"disabled"`
  and no network call occurs for messages.
- Config: `{enabled:true, url:"https://<owner-run-connector>/events", secretFile:"forwarder-secret",
  timeoutMs:2000, maxAttempts:3, retryDelayMs:120}`. `secretFile` is a single safe filename inside the
  bridge data dir; the ≥16-char secret is read locally and never returned/logged/model-visible.
- Request JSON: `{protocol:1, eventId, hostId, hostLabel, messageId, requestId, sessionId, turn, kind,
  text, cursor, createdAt, source:"dsh-dot-bridge"}`. Headers: `x-dsh-dot-event-id`,
  `x-dsh-dot-host-id`, `x-dsh-dot-timestamp`, `x-dsh-dot-signature: sha256=<HMAC-SHA256(secret,
  timestamp + "." + rawBody)>`. 2xx = Ack. Retries are bounded (default 3/hard 5); after exhaustion the
  delivery is `failed` and not retried automatically. A metadata-only durable outbox resumes pending
  deliveries after restart (at-least-once; dedupe on `eventId`). Local inbox/ACK is independent of
  forwarding.
- Verification boundary: only a **local loopback mock** was used (signature, fail-once retry, always-fail
  bound, restart recovery). No external network/relay/Dot call, no public callback, no deployment, and
  no true "Dot acts while not waiting" test was performed.
- The existing disabled planning adapter (`adapters/dot-mcp-relay.example.json`) and offline validator
  (`scripts/relay-config-check.mjs`) are preserved; they still describe a separate future relay/MCP
  Events deployment, not this in-plugin forwarder. A real deployment needs an owner-run official
  connector/MCP Events/OAuth callback, a real Dot that reacts when not waiting, and independent
  end-to-end verification. Never claim cloud auto-wake, phone discovery, or that the local forwarder
  alone wakes Dot.
