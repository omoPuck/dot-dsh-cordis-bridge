# DSH Dot Bridge

[简体中文](README.md) | [MIT](LICENSE) · `0.8.2-staged`

Give Dot a task, let DeepSeek Harness (DSH) run it on your computer, and read the result in Dot.
Ask DSH to review your project’s README. Then ask Dot to follow up with “Which step is most likely to trip up a newcomer?” Both questions can go to the same DSH session, so you don’t have to paste the document or the previous reply again.

```text
Dot              Local client             Desktop DSH
 │── task ──────────▶│── 127.0.0.1 ──────────▶│
 │◀─ reply ──────────│◀─ final result ────────│
```

This repository ships only the **Dot → DSH bridge**. Dot must already be able to run commands on the target computer. The local client retrieves replies. Heartbeats cannot wake an offline Dot. Reverse MCP wake still requires production credentials and end-to-end verification.

[Install](#first-installation) · [Connect](#connect-dot-to-this-computer) · [Send a task](#send-your-first-task) · [Guides](#next-steps)

## First installation

This example uses Windows, PowerShell 7 (`pwsh`) and Node.js 24 (`node`) with the default DSH directories.

1. Get a reply from the default model in desktop DSH. Check that `~\.dsh\profiles\desktop\cordis.patch.yml` exists.
2. Download and extract this repository. Open PowerShell at its root as the Windows user who runs DSH.

**Protect existing sessions.** Using an empty directory does not prevent the bridge from sending messages to other sessions. To protect a session, add `-DenySessionIds` and its full ID to both `install.ps1` commands below. If the plugin is already installed, follow the [upgrade and rollback guide](skill/dsh-dot-bridge/references/INSTALL-ENABLE.md) to preserve your permissions.

Preview the changes to the desktop profile. Stop and investigate if the directory already exists or the preview fails.

```powershell
$work = Join-Path $env:USERPROFILE 'dot-dsh-demo'
New-Item -ItemType Directory -Path $work -ErrorAction Stop
pwsh -File .\scripts\install.ps1 -AllowedWorkspaceRoots $work
```

Check the paths and protected sessions, then activate the plugin in the same window. The installer updates the desktop profile and leaves DSH running.

```powershell
pwsh -File .\scripts\install.ps1 -Activate -AllowedWorkspaceRoots $work
```

Continue when you see `ACTIVE + VERSION VERIFIED`. For exit code `10` (missing endpoint) or `12` (old version running), wait for active tasks to finish. Restart desktop DSH manually and repeat the activation command. Code `11` means the version check failed. Check that DSH is running and inspect the version reported by the installer.

## Connect Dot to this computer

Install the companion Skill and client in the same PowerShell window.

```powershell
node .\scripts\skill-install.mjs install
```

In Dot, select the computer running DSH. Ask Dot to run these checks as the same Windows user. If you have multiple profiles, [check the host and alias](docs/MULTI-HOST-PAIRING.md) first.

```powershell
$client = "$env:USERPROFILE\.dsh\skills\dsh-dot-bridge\client\dot-bridge.mjs"
node $client hosts
node $client discover
node $client doctor
node $client models
```

Check these results in order. If any check fails, verify the computer, user and DSH profile before continuing.

| Command | Expected result |
| --- | --- |
| `hosts` | The `local` entry shows `online: true`. |
| `discover` | `found: true` |
| `doctor` | `bridgeVersion` is `0.8.2-staged`. Session creation requires `services.workspaceRegistry` to be `true`. |
| `models` | The list includes your model. |

The client reads the local token automatically. The bridge listens only on `127.0.0.1`. Never send the token to Dot or expose the port.

## Send your first task

Send this request to Dot. The file path lets Dot read the instructions even if it didn’t discover the Skill automatically. This step calls the model configured in DSH.

> Read `~\.dsh\skills\dsh-dot-bridge\SKILL.md` on this computer. Create a DSH session called `Bridge check` in `~\dot-dsh-demo`. Send “Reply only with BRIDGE_OK. Do not use tools.” to that new session only. Wait for DSH, then return `status`, `final` and the reply from the send receipt. If unfinished, keep the request ID and do not answer for DSH.

**Verify the result.** Open `Bridge check` in DSH. The final assistant reply should be `BRIDGE_OK`. Dot should return the same text with `status: completed` and `final: true` in the send receipt.

If you see only `accepted` or a timeout, the task may still be running. Ask Dot to check the original request ID. To keep waiting, reuse that ID, session and message. A new ID can run the task twice. If creation returns `CREATE_UNCERTAIN`, verify which session belongs to the request before sending anything.

## Next steps

- [Task examples](skill/dsh-dot-bridge/references/EXAMPLE-TASKS.md) and the [command reference](skill/dsh-dot-bridge/references/CLI-PROTOCOL.md) cover follow-ups, file inputs and result queries.
- [Configuration](skill/dsh-dot-bridge/references/CONFIG.md) and [security](skill/dsh-dot-bridge/references/SECURITY.md) explain file access and storage. The model provider may be remote. Keep secrets out of tasks.
- [Stopping and recovery](docs/HEARTBEAT-AND-RECOVERY.md) explains how to confirm a stop. `continue` starts another turn. In-place pause and resume are unsupported. [Archiving](docs/SESSION-MANAGEMENT.md) is reversible and preserves the session.
- [Field acceptance and test coverage](docs/FIELD-ACCEPTANCE.md) describes what was verified. The [wake adapter guide](docs/DOT-WAKE-ADAPTER.md) lists external requirements.
