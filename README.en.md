# DSH Dot Bridge

[简体中文](README.md) · [MIT](LICENSE) · v0.8.3

Send tasks from Dot to DeepSeek Harness (DSH) on this Windows computer and read the results in Dot.

## Install with Codex

Open DSH Desktop and send this line to Codex on the same computer.

> Install https://github.com/omoPuck/dot-dsh-cordis-bridge following its README.

Choose one existing project folder to authorize. Quick install limits access to sessions the bridge creates under this installation. Existing sessions stay untouched.

**Instructions for Codex**

1. If the user has not specified an authorized folder, ask only for that path. Run as the Windows user who runs DSH.
2. Use the extracted package for this version, or download the [installation ZIP](https://github.com/omoPuck/dot-dsh-cordis-bridge/releases/download/v0.8.3/dot-dsh-bridge-0.8.3.zip), check its SHA-256 against the [release](https://github.com/omoPuck/dot-dsh-cordis-bridge/releases/tag/v0.8.3) and extract it. Run the command below with the authorized path.
3. Report local status, exit code and any required next step. Do not create demo folders, enumerate history, start a session, send messages, query models or restart DSH.

## Manual installation

Requires DSH Desktop `0.2.0-rc.2` or `0.3.0-rc.2`, PowerShell 7 and Node.js 24 or 22. The script selects the runtime, preferring Node.js 24. Open PowerShell in the extracted folder and replace the example path with the authorized folder.

```powershell
.\scripts\quick-install.ps1 -Project 'D:\Projects\MyApp'
```

**`LOCAL_READY` means local installation is complete.** Installation makes no model calls. For exit code `10` or `12`, start or reopen DSH when idle and run the same command once more. See [diagnostics and rollback](docs/INSTALL.en.md) for other issues.

## Use the bridge in Dot

Select this computer in Dot with command execution available. For your first task, ask Dot to read `~\.dsh\skills\dsh-dot-bridge\SKILL.md`, create a session in the authorized project and carry out your task. If set, `DSH_HOME` replaces `~\.dsh`.

Tasks may incur model charges. Check the reply when you see `status: completed` and `final: true`. On `accepted` or a timeout, check progress with the same request ID to avoid duplicate work.

This release supports Dot → DSH. A connected client can read local messages and heartbeats. They cannot wake Dot offline. Reverse MCP wake is outside this release.

[Commands](skill/dsh-dot-bridge/references/CLI-PROTOCOL.md) · [Security and permissions](skill/dsh-dot-bridge/references/SECURITY.md) · [Multiple computers](docs/MULTI-HOST-PAIRING.md)
