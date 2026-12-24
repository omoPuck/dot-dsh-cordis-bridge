# Install, discover, and first-enable

This Skill does **not** install, activate, restart, or hot-reload the live DSH plugin or DSH itself. It
only documents the owner-run companion Skill installation and the real discovery roots. Installing DSH
or this Skill does not prove that Dot (or any agent) auto-discovers or auto-loads it.

## What "installed" means

There are two separate pieces:

1. **Bridge plugin** (`plugin/dsh-dot-bridge.mjs`) — runs inside the desktop DSH host, exposes loopback
   HTTP; installed/activated only by the owner through the release/local deployment process.
2. **Companion Skill** (`skill/dsh-dot-bridge/` + bundled `client/dot-bridge.mjs`) — static instructions
   and a local CLI copy. It is useful only when the bridge plugin is already active and reachable on
   loopback.

`discover` / `doctor` / `models` are the source of truth for the local runtime state. A clean profile
with only the Skill installed will report `found:false` or bridge-inactive from `discover`/`doctor`;
that is expected and must be reported honestly.

## Real DSH local Skill discovery (desktop DSH `0.2.0-rc.2` package docs)

From the read-only package documentation (`dsh-skill`, `dsh-skill-filesystem`, `dsh-tool-skill`):

- A local skill is a directory bundle `<name>/SKILL.md` or a top-level flat `<name>.md` under a scanned
  root. **Nested `**/SKILL.md` is deliberately not discovered.** Recommended form here:
  `<skill-root>/dsh-dot-bridge/SKILL.md`.
- Required frontmatter: `name`, `description`; optional `whenToUse`, `metadata`, `disable-model-invocation`,
  `user-invocable`. Defaults allow model and user surfaces. `disable-model-invocation: true` hides it from
  model-facing catalogs; `user-invocable: false` hides it from human `/name` commands.
- Discovery roots and rank (lower wins): project `.dsh/skills` (100), project `.agents/skills` (200),
  configured custom dirs (300), **user `<dshHome>/skills` (400)**, user agents-home `skills` (500),
  optional bundled root (600). `<dshHome>` is the host's DSH home; `<dshHome>/skills/.system` is skipped.
- The provider watches roots so catalog changes can appear without restart, but that requires the DSH
  composition to mount the skill provider/tool (below) and the agent/session surface to read the catalog.
- The skill tool/catalog is provided by `@deepseek-ai/dsh-skill` + `@deepseek-ai/dsh-skill-filesystem` +
  `@deepseek-ai/dsh-tool-skill` (or an equivalent composition). If those are not loaded for the target
  agent, files on disk alone do not give the agent a Skill tool. This is a host composition decision the
  owner must make; the Skill never edits the live profile.
- The model receives a catalog of skill names/descriptions before the first request and loads the full
  body on demand; a `/dsh-dot-bridge` user invocation may inject the body if the surface is user-invocable.
  The catalog is per-session; a session that started before installation may need a new session or manual
  open.

**Dot is separate.** Dot's own automation/webhook/MCP or Skill discovery is not the DSH session catalog.
If Dot does not auto-discover local DSH Skills, use the manual first-enable instructions below; never
claim that installing DSH/plugin gives Dot an automatic tool. True remote wake is a separately deployed
relay/custom MCP/OAuth problem (see [RELAY-WAKE.md](RELAY-WAKE.md)).

## Portable Skill install / upgrade / rollback / uninstall

Use the release's Node script (`scripts/skill-install.mjs`, zero dependencies) on the owner machine. It
defaults to `<DSH_HOME>/skills` (fallback `<user-home>/.dsh/skills`); `--skill-root <dir>` selects another
owner-chosen root. It never touches DSH's live config or the bridge plugin/data dir.

```text
node scripts/skill-install.mjs install   [--skill-root <dir>] [--source <skill-dir>] [--client <client-file>]
node scripts/skill-install.mjs upgrade   [--skill-root <dir>] [--source <skill-dir>] [--client <client-file>]
node scripts/skill-install.mjs rollback  [--skill-root <dir>]
node scripts/skill-install.mjs uninstall [--skill-root <dir>] [--purge-backup]
node scripts/skill-install.mjs status    [--skill-root <dir>]
```

- `install`: copies the Skill bundle and `client/dot-bridge.mjs` into a staging dir, writes a manifest
  (files + SHA-256 + version), and only then swaps into `<skill-root>/dsh-dot-bridge`. If a previous
  install exists, `install` refuses unless `--replace` is given; use `upgrade` for replacing.
- `upgrade`: installs even when an existing install is present; the previous install is kept at
  `<skill-root>/.dsh-dot-bridge.backup` for rollback. Re-running with the same source is safe (same files
  and version are recorded).
- `rollback`: restores `<skill-root>/.dsh-dot-bridge.backup` to `<skill-root>/dsh-dot-bridge` and removes
  the backup; an error is reported if no backup exists. Re-running rollback is reported as no backup.
- `uninstall`: removes only `<skill-root>/dsh-dot-bridge`; the backup is kept unless `--purge-backup` is
  passed. It never deletes the skill root or unrelated skills.
- No admin rights, network, DSH restart, or live plugin changes are involved. The script rejects
  symlinked source files/destination root and copies regular files only. It refuses paths whose real
  target is not a regular directory under the chosen root where applicable.
- Run `status` after any lifecycle action. Then, with the bridge active, rerun `discover`, `doctor`,
  `models` using the installed client (`<skill-root>/dsh-dot-bridge/client/dot-bridge.mjs`).

## First explicit enable (when auto-discovery does not happen)

1. Confirm with the owner that local Skill installation is desired and which skill root is appropriate.
2. Run `skill-install.mjs install` (or `upgrade`) from the unpacked release; note the printed installed
   path and manifest; no live config changes.
3. Confirm the DSH composition for the target agent mounts the local skill registry/provider/tool
   (`dsh-skill`, `dsh-skill-filesystem`, `dsh-tool-skill`, or a deployment equivalent). If not, the owner
   must enable those in their own profile/composition; do not claim the Skill is auto-available.
4. Start a **new** DSH session/agent so the catalog can publish, or open `SKILL.md` manually for the agent.
   For a human surface, try `/dsh-dot-bridge` if user invocation is enabled. Dot: give the owner this
   file and the manual-open steps; only an explicitly configured Dot with a reachable local bridge or a
   separately reviewed relay can use it. No automatic Dot tool is implied.
5. Verify runtime from the agent: `discover` → `doctor` → `models` (all through the local client). If the
   bridge is not active, stop and report; do not start/replace servers or install the live plugin.

## Manual documentation path

If the Skill is present but not loaded, the user can point the agent at these files directly:

- `<skill-root>/dsh-dot-bridge/SKILL.md`
- `<skill-root>/dsh-dot-bridge/references/CLI-PROTOCOL.md`
- `<skill-root>/dsh-dot-bridge/references/CONFIG.md`
- `<skill-root>/dsh-dot-bridge/references/EXAMPLE-TASKS.md`
- `<skill-root>/dsh-dot-bridge/references/RELAY-WAKE.md`
- `<skill-root>/dsh-dot-bridge/references/SECURITY.md`

Repository guide (not bundled in the Skill install): `docs/SESSION-MANAGEMENT.md` — plain-language
archive/unarchive flow, safety gates, recovery/rollback, and the delete-unavailable boundary.

No machine name, owner path, session ID, or token is needed from the user; the client derives the
canonical local endpoint/data dir from `DSH_HOME`/`DSH_DOT_BRIDGE_DIR`. (The owner identity for
session archive/unarchive comes from the owner and the local `sessionManagement.ownerIdentity` config;
it is never derived from the token or from a machine path.)

## Clean synthetic profile demo (mock only)

The stage includes `test/skill-selftest.mjs`. It creates a clean temporary `DSH_HOME`, installs the Skill
with `skill-install.mjs`, checks upgrade/rollback/uninstall, and runs a synthetic loopback bridge with a
mock native controller while invoking the **installed client copy** under that clean profile. It is a
protocol/demo test only: no live DSH, profile, plugin, session, credentials, network, or Dot wake is
touched. Real local deployment and live acceptance remain owner actions.

## Version notes and upgrade/rollback (0.6–0.8.2, compact)

The release is still **one Cordis plugin + one companion Skill**; 0.7/0.8/0.8.2 add no package, daemon, service, port, relay, activation step or new CLI command. Updating a live install always requires the owner's explicit restart/reload at a safe time and a version-probe readback; this stage did not install, restart, publish or modify the running host, source-git, reverse workspace or Skill install.

- **Installer:** `scripts/install.ps1 -Activate ... [-DenySessionIds '<id>'] [-DenyTitles '<exact title>']` writes explicit deny lists into the managed local config; `scripts/rollback.ps1` restores a previous build. Exit codes: `0` active + running version verified (or dry-run); `10` endpoint not present yet; `11` explicit probe failure; `12` files updated but the running module still reports an old version (restart required; never claim success from files alone). `/v1/status` exposes `bridgeVersion`; bump `BRIDGE_VERSION` for every rollout so the installer can distinguish old/new modules. Follow the 0.6 rolling-upgrade rule: choose a safe time, confirm no protected task needs the old module, install/activate, restart, then verify version/doctor.
- **Skill lifecycle:** `node scripts/skill-install.mjs install|upgrade|rollback|uninstall|status` remains local to the chosen skills root; the bundle is SKILL.md + 6 references + `scripts/dot-http.mjs` + `client/dot-bridge.mjs` (9 files). The human guides (`docs/SESSION-MANAGEMENT.md`, `docs/HEARTBEAT-AND-RECOVERY.md`, `docs/FIELD-ACCEPTANCE.md`) are repository docs, not bundled references. Auto-discovery is not guaranteed; follow the first-enable steps above if the Skill is not in the catalog.
- **Session management opt-in (0.7 / 0.8.2):** add `sessionManagement: { ownerIdentity: "<owner-chosen non-secret label>" }` to the independent local config; absent/empty => archive/unarchive `403 SESSION_MANAGEMENT_DISABLED`. The label is an intent/authorization label, not a password/token. **0.8.2:** `enabled:false` explicitly disables even with an identity; non-boolean `enabled` is config-invalid; unconfigured `enabled:false` + `archiveSupported:true` is expected, not a failure. `session-operations.json` is required for archive/unarchive; corrupt/unwritable fails closed before native. `delete` is unsupported and never faked. Rollback does not delete or unarchive session data.
- **0.8.0/0.8.1 runtime files (same data dir; back up before upgrade):** `control-admissions.json`, `heartbeat-state.json`; `create-requests.json` gains additive fields (v1 states unchanged); `control-operations.json` stays v1. Do not delete/hand-edit stores while unresolved; new create rows carry baseline fields and old replay is fail-closed where it cannot verify. No automatic migration.
- **0.8.2 (no new files/formats):** create no longer auto-adopts a single unbound candidate; replay is query-only; continue requires an observed aborted stop and at most one attempt per stop (pre-stop FIFO queue allowed); heartbeat inspect reads are bounded; `enabled:false` archive disable; `verify-history` separately checks exact assistant final + terminal idle. See `references/CLI-PROTOCOL.md` 0.8.2, `references/CONFIG.md`, `docs/HEARTBEAT-AND-RECOVERY.md` §15. Rolling back to 0.8.1 restores old auto-adopt/continue semantics and ignores explicit `enabled:false`; remove `ownerIdentity` if archive must be off under an older build.
- **Boundaries:** heartbeat is local inbox only, never forwarded, not a true cloud wake; no public relay/port. `0.8.2-staged` was independently confirmed and installed safely; live synthetic acceptance covered same-ID create/replay, heartbeat, final/terminal/completion, one same-stop continue, and archive/unarchive/re-archive. Failure branches, high-load stop and cloud wake remain unproven; installation/restart/publication remain owner/Dot actions. Never paste verify-history output (raw public title/message text) or runtime stores/logs into public material.
