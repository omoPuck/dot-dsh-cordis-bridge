# Installation and discovery

For a fresh Windows profile, follow the package README. Run `scripts/quick-install.ps1 -Project <absolute-directory>` from the package root with one authorized existing project. The entry installs the desktop plugin, Skill and client. Stop at `LOCAL_READY`. No demonstration, model call, session enumeration or repeated discovery is required.

## Finding the Skill

The default Skill path is `<DSH_HOME>/skills/dsh-dot-bridge/SKILL.md`, with `DSH_HOME` defaulting to `~/.dsh`. Read that file directly on the selected computer when Dot does not discover the Skill. The installed client is `client/dot-bridge.mjs` relative to the Skill directory. It reads the local token itself.

DSH and Dot have separate Skill catalogs. DSH discovery depends on the local Skill provider, filesystem scanner and Skill tool. A project Skill may outrank the user copy. An existing agent may retain a previous catalog. Manual reading avoids opening a new session just to refresh it.

## Existing installations

Quick install refuses conflicting files and authorization changes. Never replace an existing managed block with a new set of defaults. Preserve the original configuration and back up the profile, plugin, Skill and protected data before a manual upgrade. Avoid changing files while DSH is working.

- Manual plugin deployments use `scripts/install.ps1`. Preview without `-Activate`. Preserve all workspace, file and session restrictions. A manual deployment without `sessionScopeId` needs explicit session exclusions. Do not downgrade a scoped profile to an older plugin that ignores this setting.
- Exit `10` means the endpoint is absent. Exit `12` means the running version differs. Start or reload Desktop when safe and repeat once. On `11`, inspect the failure reason. Quick install reverts its own deployment changes. The manual installer's probe leaves files in place.
- `scripts/rollback.ps1` removes the managed block, plugin and endpoint. It does not restore an older build or unload a running module. Preserve the original backup for upgrades. See `docs/INSTALL.en.md` in the package for cleanup.
- Keep unresolved requests and scoped create receipts. Losing the receipts blocks access to their sessions. Never adopt an unrelated session to work around missing or uncertain create state.

## Standalone Skill maintenance

Run `node scripts/skill-install.mjs <command>` from the package root. Use `--skill-root <directory>` for a custom parent. These operations affect the Skill and client only.

| Command | Effect |
| --- | --- |
| `status` | Check managed files and the previous backup. |
| `ensure` | Install if absent. Verify matching files without rewriting. Refuse conflicting contents. |
| `install` | Stage the Skill, client and file manifest. Refuse an existing target unless explicitly replaced. |
| `upgrade` | Replace a managed copy and keep one previous version in `.dsh-dot-bridge.backup`. |
| `rollback` | Restore that verified backup and consume it. |
| `uninstall` | Remove the managed copy. Keep the backup unless `--purge-backup` is supplied. |

The installer rejects linked source files and unsafe targets. Check for local additions before replacement or removal. To diagnose a specific host or model, see the [CLI reference](CLI-PROTOCOL.md). Provider discovery can contact remote services. Never paste tokens, configuration or raw history into chat.
