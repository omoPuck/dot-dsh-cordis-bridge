# Multi-host discovery, pairing, and routing (portable guide)

Status: **design + synthetic two-host acceptance; real multi-machine/cloud-Dot/phone discovery is NOT live-verified.** The current tested release is `0.8.2-staged`; explicit host alias/endpoint/pin behavior is unchanged. This guide uses placeholders only; never commit real device names,
paths, host registries, session IDs, tokens, or photos.

## 1. What "multi-device" means here

```text
Connected computer A (local executor/agent + Skill + bridge host A)
        ^  already-connected control channel (owner's existing Dot/agent integration)
Cloud Dot / user
        v  already-connected control channel
Connected computer B (local executor/agent + Skill + bridge host B)
```

- The bridge listens only on `127.0.0.1` inside each DSH host. **Cloud Dot cannot call `127.0.0.1` on a
  remote computer.** For a task on computer A, cloud Dot must ask the already-connected local
  executor/agent on A to run the Skill's local client there. Nothing in this repository creates that
  cloud control channel, deploys a public relay, or wakes a phone.
- Install the companion Skill **once per connected computer** (in that computer's DSH/agent skills root).
  It is an ephemeral local client: no resident companion daemon/window, no second HTTP server. The one
  DSH Cordis plugin on that computer owns the local HTTP listener and the native `message_dot` tool.
- **Phone/laptop discovery is not automatic.** Do not claim a phone can discover this computer, that a
  LAN scan finds it, or that cloud Dot can reach the local port. If the user wants mobile access, that
  requires their own already-connected executor/remote-desktop/tunnel strategy outside this release.
- A single computer can host multiple bridge data dirs (e.g. separate DSH profiles/homes). Those are
  independent hosts to the client; `hosts`/`--host` selects among them explicitly. Separate physical
  computers have separate Skill installs and separate local executors.

## 2. Host identity and ownership

- Each bridge data dir has a persisted random `hostId` (`host-<uuid>`, file `host-identity.json`) and an
  optional owner-chosen `hostLabel` (`hostLabel` config). These are not hardware serials, MAC addresses,
  user names, or device fingerprints. Do not hardcode real device names in templates.
- Every successful HTTP response has top-level `hostInfo: {hostId, hostLabel}`. Completion and message
  events include `hostId`. Session, request, batch, cursor, and artifact ownership belongs to the host
  that created them. Artifacts are local files on that host (metadata only over HTTP).
- A session/request ID from host A is normally `TARGET_NOT_FOUND` / `REQUEST_NOT_FOUND` on host B.
  IDs are independent per host: the same request ID may exist independently on two hosts, but they are
  different operations. There is **no automatic migration, replay, or duplication** across hosts.
- Do not copy a bridge data dir to another machine and expect sessions to move. Copying keeps the same
  `hostId` but has no native sessions; treat it as a clone and delete it, never as a live migration.

## 3. One-computer pairing steps (owner-authorized)

1. **Plugin (owner, one DSH host):** install/upgrade the single `dsh-dot-bridge` plugin using
   `scripts/install.ps1` with explicit authorized roots and optional explicit deny lists
   (`-DenySessionIds`, `-DenyTitles`). Activation may require an explicit owner restart (installer exit
   `12` / `10`); verify with read-only `status` that the running `bridgeVersion` is the expected source
   version. Protect unrelated live work (e.g. an active translation session) with explicit deny IDs/titles.
2. **Skill (one-time per connected computer):** install the companion Skill into the local skills root:
   `node scripts/skill-install.mjs install` (or `upgrade`). The bundle contains the full CLI at
   `<skill-root>/client/dot-bridge.mjs` and a tiny one-call HTTP script at
   `<skill-root>/scripts/dot-http.mjs`. No resident service is installed.
3. **Local preflight on that computer:**
   `hosts` (see aliases/online/hostId/label), `discover [--host <alias>]`, `doctor --host <alias>`,
   `models --host <alias>`. Stop on any failed preflight or host pin mismatch.
4. **Optional local aliases** (only if this computer serves multiple bridge data dirs): create a private
   owner-only hosts registry file, e.g. `<DSH_HOME>/data/dot-dsh-bridge-hosts.json`:

   ```json
   {
     "hosts": [
       { "alias": "project-pc", "dataDir": "<bridge-data-dir-for-profile-1>", "hostId": "<optional-pin-from-hosts>" },
       { "alias": "lab-pc", "dataDir": "<bridge-data-dir-for-profile-2>" }
     ]
   }
   ```

   - Aliases: `^[a-z0-9][a-z0-9._-]{0,39}$`; `local` is reserved for
     `DSH_DOT_BRIDGE_DIR` / `DSH_HOME/data/dot-dsh-bridge`.
   - `hostId` is an optional pin: the client verifies `/v1/status.hostInfo.hostId` before routing and
     fails with `HOST_IDENTITY_MISMATCH` if the alias points at a different host. No fallback.
   - Point `DSH_DOT_HOSTS_FILE` at a different registry path if needed. The registry is local config; do
     not include real registries in release/public repos.
5. **Route explicitly:** for any computer, run the local client/agent there and choose the alias with
   `--host <alias>` after confirming `online:true` and the expected `hostId`/`hostLabel`. For separate
   computers, choose the connected computer/executor first (through the owner's existing control
   channel), then run the Skill locally on that computer. Workspace choice remains explicit
   (`create --cwd ...`/`--workspace-id` under authorized roots, or an exact existing target/session).
6. **Verify ownership:** check `hostInfo.hostId` in create/send/request/session responses and `hostId` in
   completion/message events before acting. If a host is offline, stop or ask the owner; never silently
   route the same request to another host or resend a session ID that belongs to another host.

## 4. Online selection and workspace selection

- Online state comes from `hosts` (a read-only `status` probe with a short timeout), not from network
  scanning. Offline aliases include a stable reason code; do not infer an endpoint/token path.
- Selection order: (1) owner-specified host alias/connected computer; (2) online + pin match;
  (3) authorized workspace/target on that host. If the requested host/workspace is unavailable, report
  the concrete error; do not migrate the task to another host or create duplicate copies on both.
- Same request ID on another host is a different request (host-scoped idempotency). Do not reuse a
  request ID from host A to "continue" on host B unless the owner explicitly wants a new independent task
  there; even then, use a fresh ID to avoid confusing ownership.

## 5. Synthetic isolation acceptance (mock only)

`test/field-regression-selftest.mjs` starts two independent mock bridges with separate data dirs/hostIds
(`office-pc`, `laptop-pc`), a temporary hosts registry, and runs the real client:

- `hosts` reports both online with distinct hostIds/labels and never prints tokens;
- `--host` create/send/request on host A returns A's `hostInfo`; completion event carries A's `hostId`;
- host B `list` does not contain A's session; cross-host target returns `TARGET_NOT_FOUND` and cross-host
  request is not found; cross-host probes cause no prompt/create on either host;
- the same requestId can exist independently on both hosts, each owned by its host;
- a wrong pinned `hostId` fails `HOST_IDENTITY_MISMATCH` before any prompt; unknown alias → `HOST_NOT_FOUND`;
- `discover --host` reports the selected endpoint's hostId without calling another host or printing a token.

This proves the explicit-routing/isolation protocol against a fake controller. It does **not** prove real
cloud Dot routing, real multi-machine connectivity, phone discovery, or true wake.

## 6. Unverified / owner steps

- Real second computer + Skill install + local executor integration.
- Real cloud Dot selecting a connected computer and surviving reconnect/offline host changes.
- Real phone/mobile discovery (not provided; do not claim).
- Host firewalls/ACL/registry file permissions on other machines.

Keep live evidence anonymized (pass/fail, synthetic IDs only). See `docs/FIELD-ACCEPTANCE.md`.
