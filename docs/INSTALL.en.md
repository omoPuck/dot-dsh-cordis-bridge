# Installation diagnostics and rollback

[Quick install](../README.en.md) · [简体中文](INSTALL.md)

## What changes

Run as the Windows user who runs DSH Desktop. Under `DSH_HOME` (default `~\.dsh`), the script checks `profiles\desktop\cordis.patch.yml`, restricts the bridge data directory ACL, installs `skills\dsh-dot-bridge` and the plugin, then backs up and updates the desktop profile. It never installs DSH, restarts processes or edits session logs.

`-Project` takes an absolute path to one existing local directory. Drive roots, the user home, the temp root, system directories, DSH home and reparse paths are rejected. No additional input or output directories or workspace directory creation are authorized. The bridge restricts workspace selection and file operations. DSH tools retain their own permissions.

Repeat with the same path to check files, permissions and local status. Matching files stay untouched. Add `-CheckOnly` to preview the environment and configuration plan without verifying activation. If DSH is closed, supply its full executable path with `-DesktopExe`. On computers with multiple installations, match the executable to the profile.

The plugin and Skill in v0.8.3 report `0.8.3-staged`. If that build is working, keep it. Documentation changes alone do not require a reinstall.

## Exit codes

| Result | Action |
| --- | --- |
| `0 LOCAL_READY` | Local checks passed. Model credentials, Dot discovery and real dispatch remain unverified. |
| `1` | Resolve the first environment, path, permission or installation error. Open Desktop to initialize its profile. No conversation is needed. |
| `10` / `12` | Endpoint absent or old module still running. Start or reopen Desktop when idle and repeat the command once. |
| `11` | Local verification failed. Check `reason` and rollback output before any dispatch. |

- `DSH_DESKTOP_UNSUPPORTED` uses the executable file version. Quick install accepts only `0.2.0-rc.2` and `0.3.0-rc.2`. CLI versions may differ. For missing Node, check PATH, the bundled desktop runtime or the standard installation directory.
- `EXISTING_INSTALL`, `EXISTING_DATA` or a Skill conflict prevents replacement. Preserve grants, deny lists, data and local edits. Review [configuration](../skill/dsh-dot-bridge/references/CONFIG.md) and [standalone Skill upgrades](../skill/dsh-dot-bridge/references/INSTALL-ENABLE.md) first. Do not use `-Force` to bypass protection.
- `control_disabled` means prompt, list or full inspection is missing. For `local_services_unavailable` check workspace, create and request stores. For `scope_mismatch` check the loaded profile, project and user. `model_catalog_api_unavailable` means the host lacks a catalog service. Keep the checks enabled.
- Installation works offline and checks proxy syntax only. The Skill installer runs without inherited proxies. Clients and the probe connect directly to `127.0.0.1`. For `proxy invalid`, fix the environment before running clients. Node startup errors can print the raw value. Keep ports private and never share tokens, proxy values, profile backups or logs.

Run these commands only for model diagnostics. `doctor` and `models` may query providers. A readable catalog does not guarantee successful inference.

```powershell
$root = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$client = Join-Path $root 'skills\dsh-dot-bridge\client\dot-bridge.mjs'
node $client doctor
node $client models
```

## Undo installation

A write failure or quick-install exit `11` rolls back only that invocation’s deployment changes. Failed first activation also moves the new endpoint out of client discovery. `ROLLED BACK` confirms restoration. `ROLLBACK_CONFLICT` means another process changed a file. Preserve it and compare the backup. A loaded module may persist until DSH reloads.

Use these commands only to remove a fresh installation. Finish work and exit DSH first. Check that both the plugin and Skill belong to this installation. Skip the last line if the Skill predates it.

```powershell
$root = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
.\scripts\rollback.ps1 -ProfileDir "$root\profiles\desktop" -DataDir "$root\data\dot-dsh-bridge"
node .\scripts\skill-install.mjs uninstall --skill-root "$root\skills"
```

Profile backups, protected `data\dot-dsh-bridge` and any `*.failed-*` copies remain. Before further cleanup, verify ownership and retention needs. Remove only this installation’s files. Never delete DSH sessions or the entire `.dsh` directory.
