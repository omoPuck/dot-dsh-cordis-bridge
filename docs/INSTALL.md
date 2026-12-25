# 安装诊断与回滚

[快速安装](../README.md) · [English](INSTALL.en.md)

## 安装改了什么

用运行桌面 DSH 的 Windows 用户执行。脚本在 `DSH_HOME`（默认 `~\.dsh`）下检查 `profiles\desktop\cordis.patch.yml`，收紧桥数据目录的 ACL，安装 `skills\dsh-dot-bridge` 和插件，再备份并更新桌面配置。它不会安装 DSH、重启进程或改写会话日志。

`-Project` 接受一个现有本地目录的绝对路径。拒绝磁盘根、用户主目录、临时目录根、系统目录、DSH 目录及重解析路径。没有额外输入、输出目录或创建工作区目录的授权。项目限制约束桥的选址和文件接口，DSH 工具仍受自身权限控制。

同一路径重跑会核对文件、权限和本机状态，内容相同时不重写。加 `-CheckOnly` 可只预检环境和配置计划，不验证激活。若 DSH 未运行，可用 `-DesktopExe` 指定桌面程序的完整路径。多套安装时确认选中的程序和配置属于同一套 DSH。

v0.8.3 的插件和 Skill 显示为 `0.8.3-staged`。如果这个版本已正常工作，无需为文档更新重新安装。

## 看退出码

| 结果 | 处理 |
| --- | --- |
| `0 LOCAL_READY` | 本机状态检查通过。没有验证模型凭据、Dot 自动发现或真实派单。 |
| `1` | 按首条错误修正环境、路径、权限或安装冲突。先打开桌面 DSH 初始化配置，无需对话。 |
| `10` / `12` | 本机端点尚未出现，或仍在运行旧插件。等工作结束后启动或重开 DSH，再运行原命令一次。 |
| `11` | 本机验证失败。查看 `reason` 和回滚提示，别重试派单。 |

- `DSH_DESKTOP_UNSUPPORTED` 以桌面程序文件版本为准。快速入口只接受 `0.2.0-rc.2` 和 `0.3.0-rc.2`。CLI 版本可能不同。找不到 Node 时，检查 PATH、桌面内置运行时或标准安装目录。
- `EXISTING_INSTALL`、`EXISTING_DATA` 或 Skill 冲突会阻止覆盖。保留原授权、拒绝名单、数据和本地修改，先核对[配置](../skill/dsh-dot-bridge/references/CONFIG.md)和[独立 Skill 升级](../skill/dsh-dot-bridge/references/INSTALL-ENABLE.md)。不要用 `-Force` 绕过保护。
- `control_disabled` 表示缺少发送、列会话或完整快照接口。`local_services_unavailable` 要检查工作区、创建接口和请求存储。`scope_mismatch` 要核对运行中的配置、项目和用户。`model_catalog_api_unavailable` 表示宿主没有提供目录服务。不要禁用检查。
- 安装离线运行，只检查代理环境变量格式。Skill 安装子进程不继承代理，客户端和探针直连 `127.0.0.1`。若提示 `proxy invalid`，先修正环境变量再用客户端，避免 Node 启动报错并打印原值。不要公开端口、复制令牌或分享代理值、配置备份和日志。

只有排查模型时才运行下面的命令。`doctor` 和 `models` 可能查询提供商。目录可读不代表模型调用一定成功。

```powershell
$root = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$client = Join-Path $root 'skills\dsh-dot-bridge\client\dot-bridge.mjs'
node $client doctor
node $client models
```

## 撤销安装

写入失败或快速入口退出 `11` 时，只撤销本次部署改动。首次激活失败时还会移走新端点，让客户端停止发现它。`ROLLED BACK` 表示已撤销，`ROLLBACK_CONFLICT` 表示文件已被其他程序修改，需保留现场并比对备份。运行中的模块可能一直保留到 DSH 重新加载。

只在要撤销本次全新安装时运行以下命令。先结束任务并退出 DSH，确认插件和 Skill 都属于这次安装。若 Skill 原已存在，跳过最后一行。

```powershell
$root = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
.\scripts\rollback.ps1 -ProfileDir "$root\profiles\desktop" -DataDir "$root\data\dot-dsh-bridge"
node .\scripts\skill-install.mjs uninstall --skill-root "$root\skills"
```

配置备份、受保护的 `data\dot-dsh-bridge` 和失败时的 `*.failed-*` 副本会保留。彻底清理前先确认归属和保留需求，只移走本次安装产生的文件。切勿删除 DSH 会话或整个 `.dsh`。
