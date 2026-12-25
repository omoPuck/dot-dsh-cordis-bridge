# DSH Dot Bridge

[English](README.en.md) | [MIT](LICENSE) · `0.8.2-staged`

在 Dot 里派任务，让本机的 DeepSeek Harness（DSH）执行，直接在 Dot 看结果。
比如，你可以先让 DSH 审阅项目里的 README，再让 Dot 追问「哪一步最容易让新手卡住？」两次提问可以发到同一个 DSH 会话，你不用重新粘贴文档和上一轮回复。

```text
Dot              Local client             Desktop DSH
 │── task ──────────▶│── 127.0.0.1 ──────────▶│
 │◀─ reply ──────────│◀─ final result ────────│
```

本仓库只发布 **Dot → DSH 正向桥**。Dot 必须已经能在目标电脑上运行命令。客户端在本机取回结果，心跳不会唤醒离线的 Dot。反向 MCP 唤醒仍待正式凭据和端到端验收。

[首次安装](#首次安装) · [连接电脑](#让-dot-连到这台电脑) · [试发任务](#试发一条任务) · [使用指南](#继续使用)

## 首次安装

以下示例使用 Windows、PowerShell 7（`pwsh`）和 Node.js 24（`node`），假定 DSH 使用默认目录。

1. 在桌面 DSH 里用默认模型完成一次对话，确认 `~\.dsh\profiles\desktop\cordis.patch.yml` 已存在。
2. 下载并解压本仓库。用运行 DSH 的 Windows 用户在仓库根目录打开 PowerShell。

**保护已有会话。** 新建空目录不能阻止桥向其他会话发送消息。要保护某个会话，请在下面两条 `install.ps1` 命令中都加上 `-DenySessionIds` 和它的完整 ID。若已装过插件，请先看[升级与回滚说明](skill/dsh-dot-bridge/references/INSTALL-ENABLE.md)，以免覆盖原有授权。

先预览插件将修改的桌面配置。目录已存在或预览报错时请停下检查。

```powershell
$work = Join-Path $env:USERPROFILE 'dot-dsh-demo'
New-Item -ItemType Directory -Path $work -ErrorAction Stop
pwsh -File .\scripts\install.ps1 -AllowedWorkspaceRoots $work
```

确认路径和保护名单后，在同一窗口激活插件。安装器会修改桌面配置，不会重启 DSH。

```powershell
pwsh -File .\scripts\install.ps1 -Activate -AllowedWorkspaceRoots $work
```

看到 `ACTIVE + VERSION VERIFIED` 即可继续。若退出码为 `10`（未找到端点）或 `12`（仍在运行旧版），请等任务结束后手动重启桌面 DSH，再运行同一条激活命令。若为 `11`，版本探测失败，请先检查 DSH 运行状态和安装器报告的版本。

## 让 Dot 连到这台电脑

在刚才的 PowerShell 窗口安装配套 Skill 和客户端。

```powershell
node .\scripts\skill-install.mjs install
```

在 Dot 里选中运行 DSH 的电脑，请 Dot 用同一 Windows 用户执行以下检查。如果有多套配置，请先[核对主机和别名](docs/MULTI-HOST-PAIRING.md)。

```powershell
$client = "$env:USERPROFILE\.dsh\skills\dsh-dot-bridge\client\dot-bridge.mjs"
node $client hosts
node $client discover
node $client doctor
node $client models
```

依次核对四项结果。任何一项不符，先检查所选电脑、用户和 DSH 配置。

| 命令 | 预期结果 |
| --- | --- |
| `hosts` | `local` 显示 `online: true` |
| `discover` | `found: true` |
| `doctor` | `bridgeVersion` 为 `0.8.2-staged`，创建会话所需的 `services.workspaceRegistry` 为 `true` |
| `models` | 列表里有你要用的模型 |

客户端自动读取本机令牌，桥只监听 `127.0.0.1`。不要把令牌发给 Dot 或对外开放端口。

## 试发一条任务

把下面的请求发给 Dot。指定文件路径后，即使 Dot 没有自动发现技能，也能按文件里的说明操作。这一步会调用 DSH 配置的模型。

> 请读取本机 `~\.dsh\skills\dsh-dot-bridge\SKILL.md`，在 `~\dot-dsh-demo` 新建一个名为 `Bridge check` 的 DSH 会话。把“Reply only with BRIDGE_OK. Do not use tools.”原样发给这个新会话，不要发到别处。等 DSH 完成后，返回发送回执里的 `status`、`final` 和最终回复。若未完成，请保留请求 ID，不要代答。

**验证结果。** 在 DSH 里打开 `Bridge check`，核对最后一条助手回复是 `BRIDGE_OK`。Dot 应返回相同结果，且发送回执为 `status: completed`、`final: true`。

如果只看到 `accepted` 或等待超时，任务可能仍在运行。让 Dot 用原请求 ID 查询，必要时用同一 ID、同一会话和原消息继续等待。换 ID 重发可能重复执行。若创建结果为 `CREATE_UNCERTAIN`，先核实会话归属，暂时不要发送。

## 继续使用

- [更多任务示例](skill/dsh-dot-bridge/references/EXAMPLE-TASKS.md)和[命令参数](skill/dsh-dot-bridge/references/CLI-PROTOCOL.md)涵盖追加消息、文件输入和结果查询。
- [配置](skill/dsh-dot-bridge/references/CONFIG.md)与[安全说明](skill/dsh-dot-bridge/references/SECURITY.md)解释文件权限和数据存放位置。模型服务可能在远端，请勿把密钥放进任务。
- [停止与恢复](docs/HEARTBEAT-AND-RECOVERY.md)说明如何确认停止。`continue` 会开启新回合，不支持原地暂停和恢复。[归档](docs/SESSION-MANAGEMENT.md)可撤销，不会删除会话。
- [实机验收与测试范围](docs/FIELD-ACCEPTANCE.md)记录了哪些行为经过验证。[唤醒适配说明](docs/DOT-WAKE-ADAPTER.md)列出外部接入条件。
