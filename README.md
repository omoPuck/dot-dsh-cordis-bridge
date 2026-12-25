# DSH Dot Bridge

[English](README.en.md) · [MIT](LICENSE) · v0.8.3

在 Dot 里把任务交给这台 Windows 电脑上的 DeepSeek Harness（DSH），再从 Dot 取回结果。

## 让 Codex 安装

打开桌面版 DSH，把下面这句话发给同一台电脑上的 Codex。

> 请依照 https://github.com/omoPuck/dot-dsh-cordis-bridge 的 README 安装。

只需指定一个允许使用的现有项目文件夹。快速安装只允许桥操作本次安装后由它新建的会话，原有会话保持不变。

**给 Codex 的安装说明**

1. 若用户还没指定授权目录，只问这一个路径。用运行 DSH 的 Windows 账号操作。
2. 使用已解压的本版安装包，或下载[安装 ZIP](https://github.com/omoPuck/dot-dsh-cordis-bridge/releases/download/v0.8.3/dot-dsh-bridge-0.8.3.zip)，对照[发布页](https://github.com/omoPuck/dot-dsh-cordis-bridge/releases/tag/v0.8.3)核对 SHA-256 后解压。用授权路径运行下方命令。
3. 报告本机状态、退出码和必要的下一步。不要创建示例目录、枚举历史、新建会话、发送消息、查询模型或重启 DSH。

## 手动安装

需要 DSH Desktop `0.2.0-rc.2` 或 `0.3.0-rc.2`、PowerShell 7 和 Node.js 24 或 22。脚本自动选择运行时，优先用 Node.js 24。在解压目录打开 PowerShell，把示例路径换成授权目录。

```powershell
.\scripts\quick-install.ps1 -Project 'D:\Projects\MyApp'
```

**`LOCAL_READY` 表示本机安装完成。** 安装不调用模型。若退出码为 `10` 或 `12`，等手头任务结束后启动或重开 DSH，再运行原命令一次。其他问题见[诊断与回滚](docs/INSTALL.md)。

## 在 Dot 中使用

在 Dot 选中能执行命令的这台电脑。第一次派单时，让 Dot 读取 `~\.dsh\skills\dsh-dot-bridge\SKILL.md`，在授权项目中新建会话并执行你的任务。若设置了 `DSH_HOME`，用它替换 `~\.dsh`。

实际任务可能产生模型费用。收到 `status: completed` 和 `final: true` 后核对回复。若仅收到 `accepted` 或等待超时，用原请求 ID 查询进度，避免重复派单。

本版支持 Dot → DSH。已连接的客户端可以读取本机消息和心跳。它们不会唤醒离线的 Dot，本版不提供反向 MCP 唤醒。

[命令](skill/dsh-dot-bridge/references/CLI-PROTOCOL.md) · [安全与权限](skill/dsh-dot-bridge/references/SECURITY.md) · [多台电脑](docs/MULTI-HOST-PAIRING.md)
