# DSH Dot Bridge — 本地 DSH 桥（0.8.2-staged）

`dsh-dot-bridge` 是一个只监听本机回环、同用户令牌认证的 DSH 插件 + 本地 CLI + 可分发 companion Skill。它把 Dot/Agent 的请求转成 DSH 原生会话操作：模型/图片/文件输入、create/send/queue/steer/stop/continue、可逆归档、完成事件、`message_dot` 双向消息与低频心跳，以及面向不确定结果的保守对账。

**版本与验收状态：** `0.8.2-staged`。Dot 独立确认 43 个发布文件哈希一致、215 项 mock + 12 项隔离 installer 全部通过，并已在实机安全安装：原授权配置、原 package 清单和 Skill 显式策略保持不变。本发布包不改变任何运行配置，也不包含部署凭据或私有验收记录。

**实机合成验收（Dot，0.8.2-staged）：**
- 同 ID create 两次返回同一原生会话；第二次 replay 不创建新会话。
- 运行中 marker 校验为 false，`STARTED` 不被当作 final；40 秒观测到 1 条心跳。
- 真实 final、终态与 completion 事件通过；原 send ID 重放为 `completed`/去重。
- 另一合成回合：`stopConfirmed:true`，关联同一 stop 的 continue `delivered`、turn 2；重放仍为同一 turn；最终 marker 核验 true。
- archive → unarchive → 再 archive 实测成功；另一个测试会话归档成功。

**不声称：** 任意故障现场全部通过、云唤醒、真正 pause/resume、高负载压力测试。上面是合成验收覆盖的路径，不是所有失败模式的实机证明。0.8.1 及更早的现场记录不再随本发布叙述；技术决定与限制保留在 [HEARTBEAT-AND-RECOVERY.md](docs/HEARTBEAT-AND-RECOVERY.md)。

## 当前行为与设计取舍

### create：显式 ID + 保守对账

- 新 create 在 native 前持久化显式 `intendedSessionId` 与有界基线（仅 ID/计数/哈希，无正文/标题）。只有精确 intended ID、native 直接返回的实际 ID，或 owner 对 `confirmedSessionId` 的明确核验才提交；重放只查询，不盲建、不猜标题、不换 ID 补发、不自动 send。
- **单候选不自动认领：** 同工作区可能同时出现无关会话，因此即使只有一个未绑定候选，也返回 `409 CREATE_UNCERTAIN`（`reconciliation.verdict:"ambiguous"`、`candidateCount`、`candidateSessionIds<=5`、`requiresOwnerConfirmation:true`）；由 owner 核对后以同一 requestId + `confirmedSessionId` 重放。代价是偶发人工确认，换来不把别人的会话误当成果。
- 首次尝试的明确预会话拒绝（native 在 ensureSession 前报 `gateway/bad-request`/`workspace/not-found`，或会话创建前失败）返回 `409 CREATE_NATIVE_REJECTED`、清 pending，可同 ID 重新发起。**重试尝试**被拒绝/超时/回执丢失时，第一次调用仍可能成功：保留记录/意图 ID/尝试次数，只读对账；不再清记录或声称“无副作用”。首次请求最多 2 次同 ID 原生调用；replay 只查询。
- 提交后 title/model/workspace 失败仍返回 200 `created:true` + phases/warnings，state 保持 `created`，重放补全缺失阶段；`CREATE_STATE_MISMATCH` 拒绝替换已消失/改 cwd 的已建会话。

### stop / continue：先证实已停，再续跑

- `continue` 要求实际观察到停止：native cancel 已接受且 inspect 看到该 turn/end 为 `aborted`。仅存储为 `stop_accepted` 但尚未观察到 aborted 结束、`stop_uncertain`、pending/无 cancel、外部未归因 abort、completed 等 => `409 STOP_NOT_CONFIRMED`，0 prompt、0 cancel。
- 续跑前重新读取：有活动/更新回合，或停止接受后新插入的 `next-turn`/`next-step` 排队项（`pendingSeq > stop.acceptedSeq`）=> `409 CONTINUE_STALE_STOP`。停止前已有的队列/steer 保留 FIFO，可先运行；无 `acceptedSeq` 的旧 stop 保守视为 stale。
- 同一 stop 最多一次续跑：并发不同 ID 或恢复重入 => `409 CONTINUE_ALREADY_ATTEMPTED`；已观察到新回合时新 ID 可先触发 `CONTINUE_STALE_STOP`；两者均 0 prompt、不重试。被拒的并发/新 ID 为 final 失败，原 ID 重放幂等。
- prompt 抛错/未确认 => `502 CONTROL_PROMPT_UNCERTAIN`，记录 `uncertain`、`nativeMutationAttempted:true`。**同 requestId 重放只观察**：不二次 prompt、不把 uncertain 改写成 failed；观察到消息/回合则收口，否则仍 502（`observationOnly:true`）。若 prompt 从未落地，只读确认空闲后用新的 `send` 开新 turn；不要为旧 stop 另造 continue ID。`throwAfterAccept` 收口后记录可为 delivered/completed，但可能保留 `errorCode:"CONTROL_PROMPT_FAILED"` 作为尝试历史；以 state/nativeAccepted/观察为准。
- 边界：precheck 是时间点快照，无 native CAS；期间新输入不会造成重复 prompt，但可能把续跑排到更晚回合。高负载 stop/continue 未做压力证明；`pause`/`resume` 无 native 支持，始终明确拒绝，不伪装。

### 心跳：本地 inbox-only，读取有界

- 仅对 bridge 授权且 native 实际活跃的任务：candidate 来自 `pending_prompt`/`accepted`/`timeout` 与控制 prompt 记录，且必须由 inspect 观察到包含该 requestId 的活动 turn。事件 `kind:"progress"`、`heartbeat:true`、`reportToUser:false`，经既有 `dot-messages.json` + `/v1/messages` 长轮询/ACK，不新增端点/命令/常驻进程；默认 30 秒，可配/关闭；不进入 forwarder；`delivery:"local-inbox-only"`、`externalRelay:false`、`trueWake:false`。
- 公开进度只取活动 turn 开始后的 assistant `type:"text"`，空白/控制字符规范化后有界截断；不含隐藏推理、用户正文、tool 参数、原始错误。
- 每个候选 inspect 有独立超时并受 tick deadline 约束；同一 session 最多一个未完成读、全局上限 100。挂起读被跳过（`HEARTBEAT_INSPECT_PENDING`/超时），其他候选/下一 tick 继续，晚到结果只清 pending、不发布不回填。never-settling 读保持该 session 跳过（fail-closed），cap 100 未做超 cap 压测。
- timer 优先 Cordis `host.interval`；实际根因是 Cordis 4 的 timer accessor 读取 `host.interval` 时因 fiber 未 inject `timer` 而在 getter 阶段抛 `cannot get property "timer" without inject`（非 timer 服务宕机）。0.8.2 在 try 中读取/调用并校验 disposer；缺失、抛错或不兼容 => 回退 raw `setInterval`+`unref`+`clearInterval`，mode+generation 使部分注册的原生回调惰性、不重复 tick；清理同时禁用 native/raw；只有选定 timer 建立后才报告 `timerRunning:true`/`timerSource`（`raw-setinterval` 或 `cordis-interval`），两者皆败为 false/null 且桥仍启动。心跳仍**不是**云唤醒；`lastTickAt` 首次 tick 前为 null。

### 归档：可逆、显式关闭、opt-in

- `archive`/`unarchive` 需完整 sessionId + owner 授权标签；只改 native 归档状态，不删会话文件、不停止活动回合；`delete` 不支持且不伪造，`/v1/session-delete` 仅作为拒绝诊断。
- `sessionManagement.enabled:false` **显式关闭**归档/恢复，即使配置了 `ownerIdentity`（`403 SESSION_MANAGEMENT_DISABLED`，0 native 调用）；`enabled` 非布尔 => 关闭并在 `status.sessionManagement.configError` 报 `SESSION_MANAGEMENT_CONFIG_INVALID`，归档顶层仍 `403 SESSION_MANAGEMENT_DISABLED`、`details.configError` 同上。
- 未配置 `ownerIdentity` 时 `enabled:false` + `archiveSupported:true` 是 opt-in 预期，不是故障。旧于 0.8.2 的构建忽略 `enabled:false`，关闭归档需移除 `ownerIdentity`；0.8.2 两种方式均可，移除仍是纵深防御。
- 已归档会话禁止发送与所有 control mutation（`SESSION_ARCHIVED`）；只读 `session`/`history`/`queue`/请求状态仍可用。归档/恢复在实机已通过合成会话验证；不据此声称所有 active-refusal 竞争路径均已现场覆盖。

### `verify-history`：区分精确 assistant final 与终态

- 旧缺陷：找到含 marker 的 user 消息后，把其后第一条 assistant 文本（可能只是开始回复、甚至不含 marker）当作回复并返回 `verified:true`，且不检查会话终态。0.8.2 改为两个独立检查：
  1. **精确 assistant final：** 以最新含 marker 的 user 消息为锚，取下一 user 之前**最后一条**非空 assistant 文本；`assistantFinalOk` 要求无插入 user、final 存在、seq 在锚点之后、final 文本包含精确 marker（`--assistant-contains` 也必须在 final 中）。运行中仅有 `STARTED`/开始回复时不得通过。
  2. **终态：** 只读 `session` 检查；`terminalOk` 要求 `idle===true`、`running!==true`、`seqAligned`（有 final 时 `lastSeq>=finalSeq` 且 `>=historyLastSeq`；无 final 时以 history 快照为准；缺 final 只报 assistant 错误，不误报 seq mismatch）。
- `verified = assistantFinalOk && terminalOk`，仅此时 exit 0；否则 exit 2，返回 `errorCode`（主因）与 `errorCodes`：`MARKER_NOT_FOUND`、`INTERVENING_USER_MESSAGE`、`ASSISTANT_FINAL_NOT_FOUND`、`ASSISTANT_FINAL_BEFORE_USER`、`ASSISTANT_FINAL_MARKER_NOT_FOUND`、`ASSISTANT_FINAL_CONTAINS_MISSING`、`TERMINAL_STATE_UNAVAILABLE`（带 `terminal.detailCode`）、`TERMINAL_STATE_NOT_IDLE`、`TERMINAL_STATE_SEQ_MISMATCH`。只调用 `history`+`session`，无变更。
- 实机已核：运行中 marker 为 false 且 `STARTED` 不当 final；真实 final、终态通过。边界：终态是两次非原子读取的空闲/序号快照，不是 native turn/end 原因证明（aborted/interrupted 或仍有排队也可能 idle）；严格完成语义用 send/request 回执的 `final`/`turnEnded`/`turnReasonKind`/`state` 或 bridge 自有 stop 的 control-status。`--limit` 截断可能漏锚点/final；输出含本机原始公开标题/消息文本，仅 owner 本机查看，不要复制进公开材料。

## 安全模型

- 只监听 `127.0.0.1` 随机端口；所有 `/v1/*` 使用 256-bit 同用户 Bearer token（ACL 预检后读取），无未认证端点、无 LAN/隧道/公网端口、无通用代理/exec/任意文件读。
- 显式授权根与 deny：artifact/input 仅限 session cwd 或显式 `allowed*Roots`（默认空 = fail closed）；deny ID/title 命中即拒绝；精确身份/作用域检查覆盖 send/control/create/archive；跨主机必须显式 host alias/endpoint/pin。
- 数据最小化：store/audit 只保留 ID、状态、哈希/长度与有界元数据；不存消息正文、assistant 文本、推理、tool 内容、原始错误、标题/token。`message_dot`/心跳为本地 inbox；forwarder 默认关闭且心跳永不转发。
- 明确不提供：云端 Dot 唤醒、真实 session 删除、真实 pause/resume、绕过 native 权限/ACL/高负载/并发限制、未授权会话操作、跨主机静默路由。

## 验证与发布卫生

- **测试：** 215 mock（192 基线/扩展：133 基线/control + 39 heartbeat/stop + 20 create；11 独立故障模拟；12 `verify-history` 回归）+ 12 隔离 installer/升级/回滚 = **227 项**，全通过；发布闸门 **43 文件 / 0 findings**，relay 禁用无网络。
- 0.8.2 的代码/测试/白名单事实已由 Dot 独立确认；本发布包只含通用源码、合成测试、精简文档、Skill 参考与 MIT LICENSE，不含验收记录、私有仓库/历史、运行时 store、日志、截图或真实 ID/令牌/机器路径。
- 技术决定与残余风险见 [FIELD-ACCEPTANCE.md](docs/FIELD-ACCEPTANCE.md)、[HEARTBEAT-AND-RECOVERY.md](docs/HEARTBEAT-AND-RECOVERY.md)；命令行/HTTP 契约见 [Skill](skill/dsh-dot-bridge/SKILL.md) 与 [CLI-PROTOCOL.md](skill/dsh-dot-bridge/references/CLI-PROTOCOL.md)；配置/安装/安全/归档/多主机/唤醒边界分别见 [CONFIG.md](skill/dsh-dot-bridge/references/CONFIG.md)、[INSTALL-ENABLE.md](skill/dsh-dot-bridge/references/INSTALL-ENABLE.md)、[SECURITY.md](skill/dsh-dot-bridge/references/SECURITY.md)、[SESSION-MANAGEMENT.md](docs/SESSION-MANAGEMENT.md)、[MULTI-HOST-PAIRING.md](docs/MULTI-HOST-PAIRING.md)、[DOT-WAKE-ADAPTER.md](docs/DOT-WAKE-ADAPTER.md)、[RELAY-WAKE.md](skill/dsh-dot-bridge/references/RELAY-WAKE.md)。

## License

MIT；见 [LICENSE](LICENSE)。
