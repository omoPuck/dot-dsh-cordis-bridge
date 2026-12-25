/**
 * dsh-dot-bridge — 极窄的、仅本机回环、同用户令牌认证的桥：
 *
 *   Dot 的本地执行器 ──HTTP(127.0.0.1, Bearer token)──► 正在运行的桌面 DSH 宿主内的本插件
 *                                                        └── sessionController.list/inspect/prompt/create/rename/
 *                                                            resolveAgent; workspaceRegistry; fileUploads
 *                                                            (plus optional workspaceChanges)
 *
 * 设计边界（硬约束，勿放宽）：
 *   - 只监听 127.0.0.1 的随机端口；不监听 LAN、不建隧道、不注册到 DSH webServer 路由。
 *   - 没有未认证端点：除本机回环 + Host/Origin 栅栏外，每个 /v1/* 都要求 256-bit Bearer token。
 *     数据目录必须先由 install.ps1 做 ACL 预检（Windows 上读取 acl-preflight.json，且只允许
 *     当前用户 / Administrators / SYSTEM 三个 SID）；预检不通过则 fail closed，既不创建 token
 *     也不启动监听。
 *   - 仅 POST + application/json，请求体有上限；无 exec、无泛化代理、无任意文件系统访问、
 *     无 artifact 字节下载，也没有任何“任意会话广播”。运行控制只经显式 /v1/control 的窄操作。
 *     create/rename 只经 native sessionController/workspaceRegistry；桥自身不 mkdir/shell/exec；
 *     inputFiles 只读显式授权根内的声明文档；artifact 只做定向 lstat/realpath/stat/有界哈希。
 *   - 目标解析只接受【完整 sessionId】或【与标题完全相等】；子串/模糊/多候选一律拒绝，绝不猜。
 *   - 发布代码的默认 deny 名单为空（DEFAULT_DENY_SESSION_IDS = []，不含任何 owner 会话/环境专属 ID）；
 *     快速安装仅授权本次安装新建的会话。手动配置可用 denySessionIds / denyTitles 保护特定会话。
 *     任何目标操作命中该名单都返回 403 TARGET_DENIED。
 *   - send / request (0.6):
 *       * 普通 mode="send" 目标必须空闲（running=false 且事件流最后回合边界不是 turn/start），否则 409 SESSION_BUSY；
 *         显式 mode="queue"（native next-turn）或 "steer"（native next-step）可对运行中会话追加，由 native 排队；
 *         支持 images[]/inputFiles[]/text 原生 typed 输入（图片经 native modality/admission 校验，绝不降级为路径文本）。
 *       * requestId 幂等：同一 requestId+同 payload 不重复 prompt；不同目标/正文/图片顺序或字节 → REQUEST_ID_CONFLICT；
 *         超时后重试同一 requestId 只继续轮询原回合；wait=0 的 accepted 记录由同 ID send --wait 重放 finalize。
 *       * aborted/failed/interrupted/ended 与 completed/completed_no_text 明确区分；保留已提交公共部分文本并标记
 *         partial/final/finalAvailable，不暴露隐藏推理/原始 provider 错误；continue 永远是显式新 turn/request。
 *       * 在调用 prompt 之前先原子落盘 pending_prompt；重启/重载后 pending_prompt/uncertain fail closed（REQUEST_UNCERTAIN）；
 *         native 明确拒绝（429/模型或附件准入失败）在 prompt 前/准入阶段 fail closed 为 failed，受控重试提示、不自动重发。
 *       * 归属判定只认 user/message.data.source.rpcId === requestId（不使用同正文兜底）；不确定时 correlation_conflict。
 *   - 不修改会话日志/历史，不注入伪造回复；只调用宿主自己的 sessionController.prompt 走正常输入框路径。
 *   - 不设插件自己的任务/并发/dispatch 数量上限：普通 send 仅同 session 互斥；显式 queue/steer、create、control、dispatch
 *     由 native DSH/provider 调度；仅保留有限 HTTP body/输入文件/图片传输限制；同一 requestId 的并发请求仍全局去重。
 *   - 原生 DSH 工具 message_dot（通过 ctx.tools 注册）与本地 /v1/messages 持久 inbox；可选 messageForwarder 默认关闭。
 *   - 审计 audit.jsonl 只写白名单内的脱敏元数据（无正文、无标题、无原始错误消息、无 token）。
 *
 * 增补（artifact-stage，默认开启，可用 config.artifactsEnabled=false 关闭）：
 *   - 保持 reply 原文完全不变，额外返回 artifacts[]（仅安全、已验证、同 turn 相关的输出文件/类型化附件引用）。
 *   - 证据优先级：deliverables/presented（显式声明）> assistant/message 的 image/file 块（类型化引用）
 *     > 本 turn 内成功的 write/edit/str_replace_editor tool/result（自己的工具输出）> workspace/changes
 *     的 workspaceChanges.summary（仅“本 turn 变化”的保守清单，显式标记 changed，不等于已交付）。
 *   - 只做声明/已验证文件的定向 lstat/realpath/大小/SHA256；不扫描文件系统、不跟随 symlink/reparse、
 *     不读敏感路径（.dsh/.ssh/.env/token 等）、不读 bridge 自己的数据目录、不访问外部 URL。
 *   - 不接受 assistant 文本里的 markdown 链接/裸路径作为 artifact（不猜）；assistant 非文本块若无法
 *     形成安全类型化引用，会进入 unsupportedContent[]，绝不伪造 path。
 *   - 无原生 assistant attachment 事件时，退化为“同 turn 生成文件清单”；workspaceChanges 摘要
 *     仅宿主存活期间可用，不可用时返回 partial + 原因，不阻塞原 reply。
 *
 * P0 增补（create / workspaces / typed input / 显式根 / P1 公共游标）：
 *   - 显式授权根：allowedWorkspaceRoots / allowedOutputRoots / allowedInputRoots（默认空 = fail closed）。
 *     artifact/input 只允许 session cwd 或对应的显式根；不提供 home/tmp 默认白名单；跨根/symlink/敏感拒绝。
 *   - POST /v1/create：native sessionController.create（不传 sessionId，不 adopt/rebind 既有会话）+
 *     workspaceRegistry + 可选 sessionController.rename；create-requests.json 先写 pending 再调用 native，
 *     成功写 created，任何错误/不确定写 uncertain 并 fail closed；同 payload 重放返回同一 session，
 *     不同 payload 冲突；不得修改既有运行中会话。
 *   - 缺失 cwd 仅在允许根内、父目录真实存在、createWorkspace=true 且 allowWorkspaceCreation=true 时，由
 *     native sessionController.create({cwd}) 的 ensureSession 创建；桥自身不 mkdir。
 *   - POST /v1/send 可带 inputFiles（精确授权路径、有界读取、sha256/bytes/name 校验）：file 走 native
 *     fileUploads receipt + prompt {type:'file',receiptId}；image 走 native prompt content part；
 *     inputHash 写入 requests.json；没有通用文件读取 RPC。
 *   - POST /v1/workspaces 只读；POST /v1/history 支持 afterSeq/nextSeq 与 user attachments 元数据，
 *     只返回已提交公共消息，不暴露 reasoning/tool-call/tool-result。
 *
 * P0 原生运行控制（queue / steer / withdraw / promote / stop / continue；additive）：
 *   - 只操作显式精确会话（完整 sessionId 或精确 title），且会话 cwd 必须在 allowedWorkspaceRoots 内；
 *     默认 deny 列表、subagent 拒绝、跨会话隔离；旧 send 的 idle-only 语义保持不变。
 *   - POST /v1/control：稳定 requestId + action；先核对自身 control-operations.json（同 ID 同 payload 重放，
 *     不同 payload 冲突），再调用 native sessionController.prompt(mode queue/steer) 或 updateQueue
 *     (remove/steer) 或 cancel；权威队列/生命周期只从 durable 事件（agent/inbox/spliced、user/message、
 *     turn/start/end）与只读 agent 快照推导，不修改隐藏 session store、不自造 native 队列。
 *   - queue -> native followup(next-turn FIFO，每个后续 turn 消费一个)；steer -> native steer(next-step，
 *     仅当前 active turn 的下一步)；promote 用 native updateQueue{kind:'steer'} 把 next-turn 提升为 next-step；
 *     withdraw 用 native updateQueue{kind:'remove'} 清除未发送项（已 claimed/delivered 则失败关闭）。
 *   - steer/promote/stop 需要 expectedTurn（可选 expectedRequestId）；steer/promote 事后报告
 *     targetTurnMatched（迟到进入下一 turn 时 false，不重复注入）；native cancel 无 turn 参数，stop 先读
 *     live Agent status/snapshotEvents 再在同一 tick 调用 cancel，事后以 turn/end 核对。
 *   - DSH 0.2.0-rc.2 无 active turn pause/resume：pause/resume 返回独立 501 错误码；stop 是 native cancel
 *     (keepInbox=true) 并保留 pending inbox；continue 是带显式文本的新 native turn，需要已确认的 stop，
 *     不冒充冻结恢复；宿主只有 abort + checkpoint/新 turn 续跑。
 *   - POST /v1/control-status：只读生命周期/状态（afterSeq 游标 + 有界 waitSeconds，仅停止等待，不等于失败）；
 *     POST /v1/queue：只读脱敏 inbox/active turn；POST /v1/doctor：只读能力/版本/store 预检。
 *   - 审计与 control-operations.json 只存 ID/状态/哈希/长度；绝不含消息正文、assistant 文本、reasoning 或
 *     tool 内容。queue/steer/continue 当前仅支持 text（inputFiles 明确拒绝，保留旧 send 的 typed input）。
 *
 * 运行环境：DSH 桌面宿主（Electron, @deepseek-ai/dsh 0.2.0-rc.2, @deepseek-ai/cordis 4.0.4）。
 * Cordis 4 插件形状：export const name + export function apply(ctx, config)；
 * ctx.inject(['sessionController'], host => host.effect(() => { ...; return disposer }, label))。
 */

import { createServer } from 'node:http'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'

/** Cordis 插件名（也是 cordis.patch.yml 里 insert 的 id）。 */
export const name = 'dsh-dot-bridge'

const BRIDGE_ID = 'dsh-dot-bridge'
const PROTOCOL_VERSION = 1

// Explicit exclusions remain independent of the quick install's create receipts.
const DEFAULT_DENY_SESSION_IDS = []

// Finite transport limit only (not a logical task/concurrency cap). Sized for 64 MiB of raw
// documents/images plus base64 overhead and JSON envelope; larger logical work is split into
// sequential requests/segments with stable requestIds/batchId.
const MAX_BODY_BYTES = 96 * 1024 * 1024
const MAX_TEXT_CHARS = 32_000
const MAX_LIST_LIMIT = 200
const MAX_HISTORY_LIMIT = 200
const POLL_INTERVAL_MS = 700
const PROMPT_TIMEOUT_MS = 30_000
const LIST_TIMEOUT_MS = 10_000
const INSPECT_TIMEOUT_MS = 15_000
const MAX_AUTH_FAILURES = 10
const AUTH_WINDOW_MS = 60_000
const AUTH_LOCK_MS = 60_000
const WAIT_HARD_MAX_SECONDS = 300
const ALLOWED_ACTIONS = new Set([
  'status', 'list', 'resolve', 'send', 'history', 'session', 'request', 'create', 'workspaces',
  'control', 'control-status', 'queue', 'doctor', 'dispatch', 'dispatch-status', 'models', 'select-model',
  'completions', 'completions-ack', 'messages', 'messages-ack',
  'session-archive', 'session-unarchive', 'session-delete',
])

/** Bridge release/version marker used by read-only status/doctor and install/upgrade version probes. */
const BRIDGE_VERSION = '0.8.3-staged'
const CONTROL_PROTOCOL_VERSION = 1
const DISPATCH_PROTOCOL_VERSION = 1
const MODEL_PROTOCOL_VERSION = 1
const COMPLETION_PROTOCOL_VERSION = 1
const MODEL_STORE_FILE = 'model-requests.json'
const MODEL_STORE_VERSION = 1
const MODEL_STATES = new Set(['pending_select', 'selected', 'uncertain'])
const COMPLETION_OUTBOX_FILE = 'completion-outbox.json'
const COMPLETION_OUTBOX_VERSION = 1
const COMPLETION_OUTBOX_MAX_EVENTS = 500
const COMPLETION_OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000
const COMPLETION_WAIT_MAX_SECONDS = 30
const COMPLETION_MAX_LIMIT = 100
const COMPLETION_PROMPT_ACTIONS = new Set(['queue', 'steer', 'continue'])
const CONTROL_STORE_FILE = 'control-operations.json'
const CONTROL_STORE_VERSION = 1
const CONTROL_WAIT_MAX_SECONDS = 30
const CONTROL_POLL_INTERVAL_MS = 150
const CONTROL_ACTIONS = new Set(['queue', 'steer', 'withdraw', 'promote', 'stop', 'continue', 'pause', 'resume'])
const CONTROL_PROMPT_ACTIONS = new Set(['queue', 'steer', 'continue'])
const CONTROL_STATES = new Set([
  'pending_control', 'uncertain', 'failed', 'accepted',
  'queued', 'steering_queued', 'claimed', 'delivered', 'completed', 'aborted', 'failed_turn', 'blocked', 'turn_ended',
  'withdrawn', 'too_late', 'withdraw_accepted', 'promote_accepted', 'not_promoted', 'steer_unavailable',
  'stop_accepted', 'stopped', 'stop_uncertain', 'turn_completed', 'stop_failed',
])
const CONTROL_TERMINAL_STATES = new Set([
  'completed', 'aborted', 'failed_turn', 'blocked', 'turn_ended', 'withdrawn', 'too_late', 'not_promoted', 'steer_unavailable',
  'stopped', 'turn_completed', 'stop_failed', 'failed',
])
const CONTROL_UNRESOLVED_STATES = new Set(['pending_control', 'uncertain', 'accepted', 'stop_accepted', 'stop_uncertain', 'withdraw_accepted', 'promote_accepted', 'queued', 'steering_queued', 'claimed', 'delivered'])

/**
 * 0.7 stop-incident recovery: a separate, additive admission store keyed by the same control requestId.
 * control-operations.json keeps its exact 0.7 schema/states so an old plugin can always load it on downgrade;
 * this file only adds pre-admission visibility/retry bounding and the durable native-cancel-attempted marker.
 */
const CONTROL_ADMISSION_STORE_FILE = 'control-admissions.json'
const CONTROL_ADMISSION_STORE_VERSION = 1
// One initial admission attempt + at most two same-requestId retries; control-status reads are unlimited.
const CONTROL_ADMISSION_MAX_ATTEMPTS = 3
const CONTROL_ADMISSION_STATES = new Set(['admitting', 'unadmitted', 'admitted'])
const CONTROL_ADMISSION_STAGES = new Set(['target_resolve', 'inspect', 'native'])
const CONTROL_ADMISSION_ERROR_CLASSES = new Set(['TIMEOUT', 'NATIVE_ERROR', 'POLICY', 'GUARD', 'STORE', 'ADMISSION'])
// 0.8 stop attribution/recovery diagnostics (never stored as new control-operations.json states).
const CONTROL_READ_TIMEOUT_CODES = new Set(['NATIVE_LIST_TIMEOUT', 'CONTROL_INSPECT_TIMEOUT', 'INSPECT_TIMEOUT'])
const CONTROL_STOP_ATTRIBUTION = {
  confirmedAborted: 'native_cancel_confirmed_turn_aborted',
  acceptedAwaitingEnd: 'native_cancel_accepted_awaiting_turn_end',
  acceptedCompleted: 'native_cancel_accepted_turn_completed',
  acceptedOtherEnd: 'native_cancel_accepted_turn_ended_other_reason',
  cancelUncertain: 'cancel_outcome_uncertain',
  abortedUnattributed: 'turn_aborted_unattributed',
  completedWithoutCancel: 'turn_completed_without_confirmed_cancel',
  endedWithoutCancel: 'turn_ended_without_confirmed_cancel',
  guardRejected: 'guard_rejected_no_cancel',
  notAttempted: 'not_attempted',
  observationUnavailable: 'observation_unavailable',
}

/** Native create / typed input protocol (additive; old actions unchanged). */
const NATIVE_PROTOCOL_VERSION = 1
const CREATE_STORE_FILE = 'create-requests.json'
const CREATE_STORE_VERSION = 1
const CREATE_TIMEOUT_MS = 30_000
const CREATE_STATES = new Set(['pending_create', 'created', 'uncertain'])
// 0.8 create-uncertain native reconciliation (explicit intended sessionId + baseline evidence + owner confirmation).
const CREATE_TIMEOUT_DEFAULT_MS = 30_000
const CREATE_TIMEOUT_MIN_MS = 250
const CREATE_TIMEOUT_MAX_MS = 30_000
const MODEL_SELECT_TIMEOUT_DEFAULT_MS = 15_000
const MODEL_SELECT_TIMEOUT_MIN_MS = 250
const MODEL_SELECT_TIMEOUT_MAX_MS = 30_000
const CREATE_RECONCILIATION_PROTOCOL_VERSION = 1
const CREATE_MAX_NATIVE_ATTEMPTS = 2
const CREATE_EVIDENCE_SKEW_MS = 2_000
const CREATE_EVIDENCE_FUTURE_SKEW_MS = 1_000
const CREATE_BASELINE_ID_CAP = 200
const CREATE_BASELINE_TITLE_CAP = 20
const CREATE_CANDIDATE_OUTPUT_CAP = 5
const CREATE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/
const CONFIRMED_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/
const CREATE_PHASES = new Set(['pending', 'native_started', 'committed', 'failed_before_native'])
const CREATE_TITLE_PHASES = new Set(['not_requested', 'pending', 'applied', 'failed', 'unverified'])
const CREATE_MODEL_PHASES = new Set(['not_requested', 'native_default', 'pending', 'applied', 'failed', 'uncertain'])
const CREATE_WORKSPACE_PHASES = new Set(['not_requested', 'pending', 'attached', 'failed', 'uncertain'])
const CREATE_RECONCILIATION_VERDICTS = new Set(['none', 'exact_id', 'baseline_evidence', 'owner_confirmed', 'ambiguous', 'not_found', 'insufficient', 'id_conflict', 'native_id_mismatch'])
const CREATE_WARNING_CODES = new Set([
  'TITLE_APPLY_FAILED', 'TITLE_UNVERIFIED', 'TITLE_TIMEOUT',
  'MODEL_SELECTION_FAILED', 'MODEL_SELECTION_UNVERIFIED', 'MODEL_SELECTION_TIMEOUT',
  'WORKSPACE_CREATE_FAILED', 'WORKSPACE_ATTACH_FAILED', 'WORKSPACE_UNVERIFIED', 'WORKSPACE_TIMEOUT',
  'CREATE_STATE_PERSIST_FAILED',
])
const INPUT_MAX_FILES_DEFAULT = 16
const IMAGE_MAX_FILES_DEFAULT = 20
const IMAGE_MAX_FILES_HARD_MAX = 64
const MESSAGE_PROTOCOL_VERSION = 1
const BATCH_PROTOCOL_VERSION = 1
const MESSAGE_STORE_FILE = 'dot-messages.json'
const MESSAGE_STORE_VERSION = 1
const MESSAGE_MAX_TEXT_CHARS = 4_000
const MESSAGE_MAX_PER_REQUEST = 50
const MESSAGE_MAX_LIMIT = 100
const MESSAGE_WAIT_MAX_SECONDS = 30
const MESSAGE_KINDS = new Set(['clarification', 'risk', 'decision', 'progress'])
const MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const BATCH_STORE_FILE = 'dispatch-batches.json'
const BATCH_STORE_VERSION = 1
const HOST_IDENTITY_FILE = 'host-identity.json'
const HOST_IDENTITY_VERSION = 1
const HOST_ID_RE = /^host-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MESSAGE_FORWARDER_FILE = 'message-forwarder.json'
const MESSAGE_FORWARDER_VERSION = 1
// 0.7 session management: native workspaceRegistry archive/unarchive only (no native session delete).
const SESSION_MANAGEMENT_PROTOCOL_VERSION = 1
const SESSION_ADMIN_STORE_FILE = 'session-operations.json'
const SESSION_ADMIN_STORE_VERSION = 1
const SESSION_ADMIN_STATES = new Set(['pending', 'completed', 'failed', 'uncertain'])
const SESSION_ADMIN_ACTIONS = new Set(['archive', 'unarchive'])
const SESSION_ID_ONLY_FIELDS = ['target', 'title', 'sessionTitle', 'cwd', 'id', 'query', 'session']
const SESSION_ACTIVE_KINDS = new Set(['turn', 'job', 'subagent', 'schedule'])
const SESSION_OWNER_IDENTITY_MAX = 80
const SESSION_ARCHIVE_METHODS = { archive: 'archiveSession', unarchive: 'unarchiveSession' }
// 0.8 proactive heartbeat: local inbox-only liveness events for owner-authorized active tasks.
// Reuses the existing dot-messages.json inbox + /v1/messages long-poll + messages-ack; no new endpoint,
// no second resident client, no external relay, and no claim of true cloud wake.
const HEARTBEAT_PROTOCOL_VERSION = 1
const HEARTBEAT_STATE_FILE = 'heartbeat-state.json'
const HEARTBEAT_STATE_VERSION = 1
const HEARTBEAT_CONFIG_DEFAULT = Object.freeze({
  enabled: true,
  intervalMs: 30_000,
  throttleMs: 30_000,
  maxTasksPerTick: 20,
  publicExcerptChars: 160,
  retainPerRequest: 120,
})
const HEARTBEAT_INTERVAL_MIN = 1_000
const HEARTBEAT_INTERVAL_MAX = 3_600_000
const HEARTBEAT_THROTTLE_MAX = 3_600_000
const HEARTBEAT_MAX_TASKS_MAX = 100
const HEARTBEAT_EXCERPT_MAX = 400
const HEARTBEAT_RETAIN_MAX = 500
const HEARTBEAT_INSPECT_TIMEOUT_MS = 5_000
const HEARTBEAT_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const HEARTBEAT_ENDED_MAX = 1_000
const HEARTBEAT_RECORD_STATE_RE = /^[a-z][a-z0-9_]{0,39}$/
const MESSAGE_FORWARDER_URL_MAX = 1000
const MESSAGE_FORWARDER_SECRET_MIN = 16
const MESSAGE_FORWARDER_TIMEOUT_DEFAULT = 2_000
const MESSAGE_FORWARDER_TIMEOUT_MIN = 250
const MESSAGE_FORWARDER_TIMEOUT_MAX = 5_000
const MESSAGE_FORWARDER_ATTEMPTS_DEFAULT = 3
const MESSAGE_FORWARDER_ATTEMPTS_HARD = 5
const MESSAGE_FORWARDER_RETRY_DELAY_DEFAULT = 120
const MESSAGE_FORWARDER_RETRY_DELAY_MAX = 1_000
const INPUT_MAX_FILE_BYTES_DEFAULT = 25 * 1024 * 1024
const INPUT_MAX_FILE_BYTES_HARD_MAX = 64 * 1024 * 1024
const INPUT_MAX_TOTAL_BYTES_DEFAULT = 64 * 1024 * 1024
const INPUT_MAX_TOTAL_BYTES_HARD_MAX = 128 * 1024 * 1024
const IMAGE_MEDIA_TYPE_BY_EXT = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif'],
])

/** 增补 artifact 协议版本（additive；不改既有 reply/状态字段的含义）。 */
const ARTIFACT_PROTOCOL_VERSION = 1
const ARTIFACT_DEFAULT_SETTLE_MS = 2_500
const ARTIFACT_SETTLE_HARD_MAX_MS = 10_000
const ARTIFACT_POLL_INTERVAL_MS = 150
const ARTIFACT_MAX_FILES = 200
const ARTIFACT_MAX_HASH_BYTES = 32 * 1024 * 1024
const ARTIFACT_HASH_TOTAL_BUDGET = 64 * 1024 * 1024
const ARTIFACT_MAX_ISSUES = 50
const ARTIFACT_MAX_UNSUPPORTED = 25
const ARTIFACT_PRIORITY = { presented: 4, attachment: 3, 'tool-output': 2, changed: 1 }

/** 敏感目录/文件名/扩展名（按真实路径的 lower-case 段判断；不用于放宽任何边界）。 */
const SENSITIVE_SEGMENTS = new Set([
  '.ssh', '.aws', '.gnupg', '.kube', '.dsh', '.azure', '.gcloud', '.password-store',
  '.config', '.local', '.git', '.svn', '.hg',
])
const SENSITIVE_BASENAMES = new Set([
  '.credentials.yaml', '.credentials.yml', '.credentials', '.env', '.npmrc', '.netrc',
  '.git-credentials', '.envrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'token',
  'credentials.json', 'credentials.yaml', 'credentials.yml', 'secrets.json', 'secrets.yaml', 'secrets.yml',
  'auth.json', 'cookies', 'cookies.sqlite', 'login data', 'web data', 'credentials', 'secrets',
  'local state', 'key4.db', 'logins.json', 'cert9.db', 'ntuser.dat', 'sam', 'system',
  'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'shadow', 'passwd', 'master.key',
])
const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.p8', '.ppk', '.ovpn', '.jks', '.keystore', '.kdbx', '.gpg'])
const SENSITIVE_PATH_PATTERNS = [
  'appdata/roaming/microsoft/credentials',
  'appdata/local/microsoft/credentials',
  'appdata/local/microsoft/vault',
  'appdata/roaming/microsoft/protect',
  'appdata/local/google/chrome/user data',
  'appdata/local/microsoft/edge/user data',
  'appdata/local/bravesoftware/brave-browser/user data',
  'appdata/roaming/mozilla/firefox/profiles',
  'appdata/roaming/microsoft/windows/recent',
]

/** 系统目录（本机平台相关；即使误被声明为 presented 也不返回）。 */
const SYSTEM_ROOTS = (() => {
  if (process.platform === 'win32') {
    return [
      process.env.SystemRoot ?? 'C:\\Windows',
      process.env.ProgramFiles ?? 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
      process.env.ProgramData ?? 'C:\\ProgramData',
      'C:\\$Recycle.Bin', 'C:\\System Volume Information', 'C:\\Recovery',
    ].map((p) => resolve(p))
  }
  return ['/etc', '/proc', '/sys', '/dev', '/root', '/var', '/usr', '/bin', '/sbin', '/boot', '/opt', '/System', '/Library']
    .map((p) => resolve(p))
})()

/** 文件扩展名 -> artifact kind / mediaType（只用于展示分类，不参与安全判断）。 */
const ARTIFACT_KIND_BY_EXT = new Map([
  ['txt', 'text'], ['md', 'text'], ['markdown', 'text'], ['rst', 'text'], ['log', 'text'], ['tex', 'text'], ['bib', 'text'],
  ['js', 'code'], ['mjs', 'code'], ['cjs', 'code'], ['ts', 'code'], ['tsx', 'code'], ['jsx', 'code'], ['py', 'code'],
  ['ps1', 'code'], ['sh', 'code'], ['bat', 'code'], ['cmd', 'code'], ['c', 'code'], ['h', 'code'], ['cpp', 'code'],
  ['hpp', 'code'], ['cc', 'code'], ['cs', 'code'], ['java', 'code'], ['go', 'code'], ['rs', 'code'], ['rb', 'code'],
  ['php', 'code'], ['sql', 'code'], ['json', 'data'], ['jsonl', 'data'], ['yaml', 'data'], ['yml', 'data'],
  ['xml', 'data'], ['csv', 'data'], ['tsv', 'data'], ['html', 'text'], ['htm', 'text'], ['css', 'text'],
  ['docx', 'document'], ['doc', 'document'], ['odt', 'document'], ['rtf', 'document'],
  ['xlsx', 'spreadsheet'], ['xls', 'spreadsheet'], ['ods', 'spreadsheet'],
  ['pptx', 'presentation'], ['ppt', 'presentation'], ['odp', 'presentation'],
  ['pdf', 'pdf'], ['png', 'image'], ['jpg', 'image'], ['jpeg', 'image'], ['webp', 'image'], ['gif', 'image'],
  ['bmp', 'image'], ['tif', 'image'], ['tiff', 'image'], ['svg', 'image'], ['ico', 'image'],
  ['zip', 'archive'], ['7z', 'archive'], ['tar', 'archive'], ['gz', 'archive'], ['tgz', 'archive'], ['rar', 'archive'],
  ['mp3', 'audio'], ['wav', 'audio'], ['m4a', 'audio'], ['flac', 'audio'], ['ogg', 'audio'], ['aac', 'audio'],
  ['mp4', 'video'], ['mov', 'video'], ['mkv', 'video'], ['avi', 'video'], ['webm', 'video'],
])
const ARTIFACT_MEDIA_TYPE_BY_EXT = new Map([
  ['txt', 'text/plain'], ['md', 'text/markdown'], ['markdown', 'text/markdown'], ['rst', 'text/x-rst'], ['log', 'text/plain'],
  ['tex', 'text/x-tex'], ['bib', 'text/plain'], ['js', 'text/javascript'], ['mjs', 'text/javascript'], ['cjs', 'text/javascript'],
  ['ts', 'text/plain'], ['tsx', 'text/plain'], ['jsx', 'text/javascript'], ['py', 'text/x-python'], ['ps1', 'text/plain'],
  ['sh', 'text/x-shellscript'], ['bat', 'text/plain'], ['cmd', 'text/plain'], ['c', 'text/x-c'], ['h', 'text/x-c'],
  ['cpp', 'text/x-c++'], ['hpp', 'text/x-c++'], ['cs', 'text/plain'], ['java', 'text/x-java'], ['go', 'text/x-go'],
  ['rs', 'text/x-rust'], ['rb', 'text/x-ruby'], ['php', 'text/x-php'], ['sql', 'application/sql'],
  ['json', 'application/json'], ['jsonl', 'application/x-ndjson'], ['yaml', 'application/yaml'], ['yml', 'application/yaml'],
  ['xml', 'application/xml'], ['csv', 'text/csv'], ['tsv', 'text/tab-separated-values'], ['html', 'text/html'],
  ['htm', 'text/html'], ['css', 'text/css'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['pdf', 'application/pdf'], ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'], ['gif', 'image/gif'], ['bmp', 'image/bmp'], ['svg', 'image/svg+xml'],
  ['zip', 'application/zip'], ['7z', 'application/x-7z-compressed'], ['tar', 'application/x-tar'],
  ['gz', 'application/gzip'], ['tgz', 'application/gzip'], ['rar', 'application/vnd.rar'],
  ['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['m4a', 'audio/mp4'], ['flac', 'audio/flac'], ['ogg', 'audio/ogg'],
  ['mp4', 'video/mp4'], ['mov', 'video/quicktime'], ['mkv', 'video/x-matroska'], ['avi', 'video/x-msvideo'],
  ['webm', 'video/webm'],
])

const TOKEN_RE = /^[0-9a-f]{64}$/
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,100}$/
const REQUEST_STORE_FILE = 'requests.json'
const REQUEST_STORE_VERSION = 1
const PREFLIGHT_FILE = 'acl-preflight.json'
const SETTLED_TTL_MS = 7 * 24 * 60 * 60 * 1000
const ALLOWED_WINDOWS_SIDS = new Set(['S-1-5-18', 'S-1-5-32-544'])
const TERMINAL_STATES = new Set([
  'completed', 'completed_no_text', 'aborted', 'failed', 'interrupted', 'ended', 'timeout', 'correlation_conflict',
])
const KNOWN_STATES = new Set([
  'pending_prompt', 'accepted', 'completed', 'completed_no_text', 'aborted', 'failed', 'interrupted', 'ended',
  'timeout', 'correlation_conflict', 'uncertain',
])
const FINAL_STATES = new Set(['completed', 'completed_no_text'])
const AUDIT_ALLOWED_KEYS = new Set([
  'action', 'outcome', 'phase', 'requestId', 'sessionId', 'targetKind', 'status', 'userSeq', 'replySeq',
  'turn', 'timedOut', 'count', 'limit', 'textLength', 'waitSeconds', 'failures', 'locked', 'port', 'pid',
  'tokenCreated', 'errorCode', 'replayed', 'resumed', 'requestCount',
])

/** 带稳定 code 的桥语义错误（会被转成 HTTP 状态 + JSON 错误体）。 */
class BridgeError extends Error {
  /**
   * @param {number} status - HTTP 状态码。
   * @param {string} code - 稳定错误码。
   * @param {string} message - 说明。
   * @param {unknown} [details] - 可选结构化细节（无敏感内容）。
   */
  constructor(status, code, message, details) {
    super(message)
    this.name = 'BridgeError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/** 把 Loader 传入的原始 config 归一化成带默认值的配置。 */
function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const str = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)
  const dshHome = str(process.env.DSH_HOME) ?? join(homedir(), '.dsh')
  const dataDir = str(input.dataDir)
    ?? str(process.env.DSH_DOT_BRIDGE_DIR)
    ?? join(dshHome, 'data', 'dot-dsh-bridge')

  if (input.sessionScopeId !== undefined && (typeof input.sessionScopeId !== 'string' || !/^[a-f0-9]{32}$/.test(input.sessionScopeId))) {
    throw new Error('invalid sessionScopeId, refusing to open a bridge with an ambiguous history policy')
  }
  const denySessionIds = Array.isArray(input.denySessionIds)
    ? input.denySessionIds.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
    : DEFAULT_DENY_SESSION_IDS
  const denyTitles = Array.isArray(input.denyTitles)
    ? input.denyTitles.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
    : []

  const waitDefaultRaw = Number.isInteger(input.waitSecondsDefault) ? input.waitSecondsDefault : 120
  const waitMaxRaw = Number.isInteger(input.waitSecondsMax) ? input.waitSecondsMax : WAIT_HARD_MAX_SECONDS
  const waitDefault = Math.min(Math.max(waitDefaultRaw, 0), WAIT_HARD_MAX_SECONDS)
  const waitMax = Math.min(Math.max(waitMaxRaw, waitDefault), WAIT_HARD_MAX_SECONDS)

  const artifactSettleRaw = Number.isFinite(Number(input.artifactSettleMs))
    ? Number(input.artifactSettleMs)
    : ARTIFACT_DEFAULT_SETTLE_MS
  const artifactSettleMs = Math.min(Math.max(Math.floor(artifactSettleRaw), 0), ARTIFACT_SETTLE_HARD_MAX_MS)

  const rootList = (value) => (Array.isArray(value)
    ? value.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
    : [])
  const boundedInt = (value, fallback, min, max) => {
    const n = Number(value)
    return Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), min), max) : fallback
  }

  // Optional plugin defaultModel: only provider/model IDs + optional reasoning effort (never credentials/URLs).
  let defaultModel = null
  let defaultModelError = null
  if (input.defaultModel !== undefined && input.defaultModel !== null) {
    if (typeof input.defaultModel !== 'object' || Array.isArray(input.defaultModel)) {
      defaultModelError = 'invalid_shape'
    } else {
      const provider = typeof input.defaultModel.provider === 'string' ? input.defaultModel.provider.trim() : ''
      const model = typeof input.defaultModel.model === 'string' ? input.defaultModel.model.trim() : ''
      const effortRaw = input.defaultModel.reasoningEffort
      const effort = effortRaw === undefined || effortRaw === null ? undefined : (typeof effortRaw === 'string' ? effortRaw.trim() : '')
      if (provider === '' || model === '' || (effortRaw !== undefined && effortRaw !== null && effort === '')) {
        defaultModelError = 'invalid_shape'
      } else {
        defaultModel = { provider, model, ...(effort !== undefined ? { reasoningEffort: effort } : {}) }
      }
    }
  }

  return {
    dataDir,
    sessionScopeId: input.sessionScopeId ?? null,
    denySessionIds,
    denyTitles,
    waitDefault,
    waitMax,
    artifactsEnabled: input.artifactsEnabled !== false,
    artifactSettleMs,
    // Bounded native create/model-selection timeouts (short values usable in mock/fault tests).
    createTimeoutMs: boundedInt(input.createTimeoutMs, CREATE_TIMEOUT_DEFAULT_MS, CREATE_TIMEOUT_MIN_MS, CREATE_TIMEOUT_MAX_MS),
    modelSelectTimeoutMs: boundedInt(input.modelSelectTimeoutMs, MODEL_SELECT_TIMEOUT_DEFAULT_MS, MODEL_SELECT_TIMEOUT_MIN_MS, MODEL_SELECT_TIMEOUT_MAX_MS),
    // Explicit authorization roots. Empty = fail closed for create / typed input / artifact lookup.
    allowedWorkspaceRoots: rootList(input.allowedWorkspaceRoots),
    allowedOutputRoots: rootList(input.allowedOutputRoots),
    allowedInputRoots: rootList(input.allowedInputRoots),
    allowWorkspaceCreation: input.allowWorkspaceCreation === true,
    inputMaxFiles: boundedInt(input.inputMaxFiles, INPUT_MAX_FILES_DEFAULT, 1, 32),
    imageMaxFiles: boundedInt(input.imageMaxFiles, IMAGE_MAX_FILES_DEFAULT, 1, IMAGE_MAX_FILES_HARD_MAX),
    inputMaxFileBytes: boundedInt(input.inputMaxFileBytes, INPUT_MAX_FILE_BYTES_DEFAULT, 1, INPUT_MAX_FILE_BYTES_HARD_MAX),
    inputMaxTotalBytes: boundedInt(input.inputMaxTotalBytes, INPUT_MAX_TOTAL_BYTES_DEFAULT, 1, INPUT_MAX_TOTAL_BYTES_HARD_MAX),
    // Optional new-session model default (task model > plugin defaultModel > native default). Never mutates native default.
    defaultModel,
    defaultModelError,
    // Optional owner-chosen display label for multi-host routing; never a device serial/MAC/user name.
    hostLabel: normalizeHostLabel(input.hostLabel),
    // 0.7 explicit opt-in for session archive/unarchive. Disabled unless a non-empty owner label is configured.
    sessionManagement: normalizeSessionManagementConfig(input.sessionManagement),
    // 0.8 low-frequency real heartbeat for owner-authorized active tasks. Default enabled, local-only
    // (existing message inbox/long-poll); never an external relay and never a true cloud wake.
    heartbeat: normalizeHeartbeatConfig(input.heartbeat),
    // Optional pluggable HTTP event forwarder for an owner-run connector (e.g. MCP Events relay).
    // Disabled by default; no outbound network is used unless the owner explicitly enables it.
    messageForwarder: normalizeMessageForwarderConfig(input.messageForwarder),
    // No plugin-defined task/concurrency/dispatch caps. Logical work is scheduled by native DSH/provider;
    // finite HTTP body/segments and input-size limits are transport limits only. Legacy cap config is ignored.
    unlimitedTaskConcurrency: true,
    maxConcurrentSends: null,
    maxConcurrentCreates: null,
    maxConcurrentControls: null,
    maxDispatchTasks: null,
  }
}

function normalizeHostLabel(raw) {
  if (typeof raw !== 'string') return null
  const label = raw.trim()
  if (label === '' || label.length > 80 || /[\u0000-\u001f\u007f]/.test(label)) return null
  return label
}

/**
 * Optional 0.7 session-management config. Archive/unarchive stay disabled unless the local owner explicitly
 * configures a non-secret identity label; the loopback owner token remains the cryptographic authorization.
 */
function normalizeSessionManagementConfig(raw) {
  const disabled = { enabled: false, configured: false, ownerIdentity: null, error: null }
  if (raw === undefined || raw === null) return disabled
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ...disabled, configured: true, error: 'SESSION_MANAGEMENT_CONFIG_INVALID' }
  if (raw.enabled === false) return { ...disabled, configured: true }
  if (raw.enabled !== undefined && raw.enabled !== true) return { ...disabled, configured: true, error: 'SESSION_MANAGEMENT_CONFIG_INVALID' }
  if (raw.ownerIdentity === undefined || raw.ownerIdentity === null) return { ...disabled, configured: true }
  if (typeof raw.ownerIdentity !== 'string') return { ...disabled, configured: true, error: 'SESSION_MANAGEMENT_CONFIG_INVALID' }
  const ownerIdentity = raw.ownerIdentity.trim()
  if (ownerIdentity === '') return { ...disabled, configured: true }
  if (ownerIdentity.length > SESSION_OWNER_IDENTITY_MAX || /[\u0000-\u001f\u007f]/.test(ownerIdentity)) {
    return { ...disabled, configured: true, error: 'SESSION_MANAGEMENT_CONFIG_INVALID' }
  }
  return { enabled: true, configured: true, ownerIdentity, error: null }
}

/**
 * 0.8 heartbeat config. Bounded and fail-safe: invalid individual fields fall back to safe defaults;
 * disabled (enabled:false) disables the timer entirely. The cadence is further bounded by throttleMs
 * (effective = max(intervalMs, throttleMs)). Heartbeat is local inbox only: no new endpoint, no relay.
 */
function normalizeHeartbeatConfig(raw) {
  const defaults = { ...HEARTBEAT_CONFIG_DEFAULT }
  if (raw === undefined || raw === null) return { ...defaults, effectiveIntervalMs: Math.max(defaults.intervalMs, defaults.throttleMs) }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ...defaults, effectiveIntervalMs: Math.max(defaults.intervalMs, defaults.throttleMs) }
  const clampInt = (value, min, max, fallback) => {
    if (value === undefined || value === null || value === '') return fallback
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(Math.max(Math.floor(n), min), max)
  }
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled
  const intervalMs = clampInt(raw.intervalMs, HEARTBEAT_INTERVAL_MIN, HEARTBEAT_INTERVAL_MAX, defaults.intervalMs)
  const throttleMs = clampInt(raw.throttleMs, 0, HEARTBEAT_THROTTLE_MAX, defaults.throttleMs)
  const maxTasksPerTick = clampInt(raw.maxTasksPerTick, 1, HEARTBEAT_MAX_TASKS_MAX, defaults.maxTasksPerTick)
  const publicExcerptChars = clampInt(raw.publicExcerptChars, 0, HEARTBEAT_EXCERPT_MAX, defaults.publicExcerptChars)
  const retainPerRequest = clampInt(raw.retainPerRequest, 2, HEARTBEAT_RETAIN_MAX, defaults.retainPerRequest)
  return {
    enabled, intervalMs, throttleMs,
    effectiveIntervalMs: Math.max(intervalMs, throttleMs),
    maxTasksPerTick, publicExcerptChars, retainPerRequest,
  }
}

/**
 * Optional forwarder config. Disabled unless enabled===true. The secret file must be a single safe
 * filename inside the bridge data directory; the secret is read locally for HMAC-SHA256 signing and is
 * never returned, logged, or passed to the model. Retry count is bounded; no unbounded resend loop.
 */
function isLoopbackForwarderHost(hostname) {
  const host = String(hostname ?? '').toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
}

/** Transport safety: external destinations must be HTTPS; plain HTTP is allowed only for explicit loopback mocks. */
function classifyForwarderDestination(rawUrl) {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (url === '' || url.length > MESSAGE_FORWARDER_URL_MAX) return { ok: false, error: 'FORWARDER_URL_INVALID' }
  let parsed
  try { parsed = new URL(url) } catch { return { ok: false, error: 'FORWARDER_URL_INVALID' } }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username !== '' || parsed.password !== '') return { ok: false, error: 'FORWARDER_URL_INVALID' }
  if (parsed.protocol === 'http:' && !isLoopbackForwarderHost(parsed.hostname)) return { ok: false, error: 'FORWARDER_HTTP_NOT_ALLOWED' }
  return { ok: true, url: parsed.href }
}

function normalizeMessageForwarderConfig(raw) {
  const disabled = { enabled: false, configured: false, error: null, url: null, secretFile: null, timeoutMs: MESSAGE_FORWARDER_TIMEOUT_DEFAULT, maxAttempts: MESSAGE_FORWARDER_ATTEMPTS_DEFAULT, retryDelayMs: MESSAGE_FORWARDER_RETRY_DELAY_DEFAULT }
  if (raw === undefined || raw === null) return disabled
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ...disabled, error: 'FORWARDER_CONFIG_INVALID' }
  if (raw.enabled !== true) return { ...disabled, configured: true, error: raw.enabled === false ? null : 'FORWARDER_CONFIG_INVALID' }
  const destination = classifyForwarderDestination(raw.url)
  if (!destination.ok) return { ...disabled, configured: true, error: destination.error }
  const secretFile = typeof raw.secretFile === 'string' ? raw.secretFile.trim() : ''
  if (secretFile === '' || secretFile.length > 100 || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(secretFile) || secretFile === '.' || secretFile === '..') {
    return { ...disabled, configured: true, error: 'FORWARDER_SECRET_FILE_INVALID' }
  }
  const timeoutRaw = Number(raw.timeoutMs)
  const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(Math.max(Math.floor(timeoutRaw), MESSAGE_FORWARDER_TIMEOUT_MIN), MESSAGE_FORWARDER_TIMEOUT_MAX) : MESSAGE_FORWARDER_TIMEOUT_DEFAULT
  const attemptsRaw = Number(raw.maxAttempts)
  const maxAttempts = Number.isFinite(attemptsRaw) ? Math.min(Math.max(Math.floor(attemptsRaw), 1), MESSAGE_FORWARDER_ATTEMPTS_HARD) : MESSAGE_FORWARDER_ATTEMPTS_DEFAULT
  const delayRaw = Number(raw.retryDelayMs)
  const retryDelayMs = Number.isFinite(delayRaw) ? Math.min(Math.max(Math.floor(delayRaw), 20), MESSAGE_FORWARDER_RETRY_DELAY_MAX) : MESSAGE_FORWARDER_RETRY_DELAY_DEFAULT
  return { enabled: true, configured: true, error: null, url: destination.url, secretFile, timeoutMs, maxAttempts, retryDelayMs }
}

function nowIso() {
  return new Date().toISOString()
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function normalizePathForCompare(p) {
  const normalized = resolve(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function samePath(a, b) {
  return normalizePathForCompare(a) === normalizePathForCompare(b)
}

/** 判断一个路径对象是否符号链接 / 重解析点逃逸；返回 lstat。 */
function safeLstat(path, label) {
  let st
  try {
    st = lstatSync(path)
  } catch (error) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${label} cannot be inspected: ${error?.code ?? 'stat_failed'}`)
  }
  if (st.isSymbolicLink()) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${label} must not be a symlink/reparse point`)
  }
  return st
}

/** 原子写 JSON 文件（先临时文件再 rename），尽量减少半写状态。 */
function atomicWriteJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(tmp, file)
    } catch (renameError) {
      try { rmSync(tmp, { force: true }) } catch { /* 忽略 */ }
      throw renameError
    }
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 忽略 */ }
    throw error
  }
}

/**
 * Host identity is a random, persistent bridge-scoped ID (never a hardware serial/MAC/user name).
 * Each data directory is one endpoint/host; copying the files to another machine does not migrate
 * sessions — the copy keeps the same ID but has no native sessions, so it must be treated as a copy,
 * not a live migration. Multi-host routing is explicit via endpoint/alias selection, never implicit.
 */
function ensureHostIdentity(dir, realDir) {
  const file = join(dir, HOST_IDENTITY_FILE)
  if (existsSync(file)) {
    let st
    try { st = lstatSync(file) } catch { throw new BridgeError(500, 'HOST_IDENTITY_INVALID', 'host identity file cannot be inspected') }
    if (st.isSymbolicLink() || !st.isFile()) throw new BridgeError(500, 'HOST_IDENTITY_INVALID', 'host identity file must be a regular file inside the bridge data directory')
    let real
    try { real = realpathSync(file) } catch { throw new BridgeError(500, 'HOST_IDENTITY_INVALID', 'host identity file cannot be resolved') }
    if (!samePath(dirname(real), realDir)) throw new BridgeError(500, 'HOST_IDENTITY_INVALID', 'host identity file escapes the bridge data directory')
    let parsed
    try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { throw new BridgeError(500, 'HOST_IDENTITY_INVALID', 'host identity file is not valid JSON') }
    if (parsed?.version !== HOST_IDENTITY_VERSION || typeof parsed?.hostId !== 'string' || !HOST_ID_RE.test(parsed.hostId)) {
      throw new BridgeError(500, 'HOST_IDENTITY_INVALID', 'host identity file has an invalid schema/hostId; refusing to generate a new identity over existing state')
    }
    return parsed.hostId
  }
  const hostId = `host-${randomUUID()}`
  try {
    atomicWriteJson(file, { version: HOST_IDENTITY_VERSION, hostId, createdAt: nowIso() })
  } catch {
    throw new BridgeError(500, 'HOST_IDENTITY_INVALID', 'cannot persist host identity file')
  }
  return hostId
}

/**
 * 取当前 Windows 用户的 SID（whoami CSV 输出与系统语言无关）。
 * 用临时文件承接子进程输出（而不是管道），这样在受限 shell 沙箱里也不会因命名管道 EPERM 失败。
 */
function currentWindowsUserSid() {
  const outFile = join(tmpdir(), `dsh-dot-bridge-whoami-${process.pid}-${randomBytes(6).toString('hex')}.txt`)
  let fd
  try {
    fd = openSync(outFile, 'w')
    const result = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      stdio: ['ignore', fd, fd],
      timeout: 5_000,
      windowsHide: true,
    })
    closeSync(fd)
    fd = undefined
    if (result.error !== undefined || result.status !== 0) {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'cannot determine current user SID via whoami')
    }
    const out = readFileSync(outFile, 'utf8')
    const match = /"(S-1-[0-9]+(?:-[0-9]+)+)"/.exec(out)
    if (match === null) {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'cannot parse current user SID from whoami')
    }
    return match[1]
  } catch (error) {
    if (error instanceof BridgeError) throw error
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `cannot determine current user SID: ${error?.code ?? 'whoami_failed'}`)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* 忽略 */ }
    }
    try { rmSync(outFile, { force: true }) } catch { /* 忽略 */ }
  }
}

/**
 * 校验 install.ps1 在收紧 ACL 后写出的预检证明。
 * 只允许当前用户 SID、BUILTIN\Administrators (S-1-5-32-544)、NT AUTHORITY\SYSTEM (S-1-5-18)；
 * 继承必须已关闭；三个主体都必须是 Allow + FullControl + 非继承。
 * 任何无法证明的情况都抛 DATA_DIR_UNSAFE（fail closed）。
 */
function verifyWindowsDataDir(dir, realDir) {
  const preflightPath = join(dir, PREFLIGHT_FILE)
  const st = safeLstat(preflightPath, PREFLIGHT_FILE)
  if (!st.isFile()) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${PREFLIGHT_FILE} is not a regular file`)
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(preflightPath, 'utf8'))
  } catch {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${PREFLIGHT_FILE} is missing or invalid JSON`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${PREFLIGHT_FILE} must be a JSON object`)
  }
  if (parsed.schema !== 1 || parsed.bridge !== BRIDGE_ID) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${PREFLIGHT_FILE} has an unexpected schema/bridge`)
  }
  if (typeof parsed.dataDir !== 'string' || !samePath(parsed.dataDir, realDir)) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${PREFLIGHT_FILE} does not match this data directory`)
  }
  if (parsed.inheritanceDisabled !== true) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'data directory ACL inheritance is not disabled')
  }
  const currentSid = currentWindowsUserSid()
  if (parsed.currentUserSid !== currentSid) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${PREFLIGHT_FILE} was issued for a different user SID`)
  }
  if (!Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${PREFLIGHT_FILE} has no ACL entries`)
  }
  const allowed = new Set([currentSid, ...ALLOWED_WINDOWS_SIDS])
  const rights = new Map()
  for (const entry of parsed.entries) {
    if (entry === null || typeof entry !== 'object') {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${PREFLIGHT_FILE} has a malformed ACL entry`)
    }
    if (typeof entry.sid !== 'string' || !allowed.has(entry.sid)) {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'data directory ACL contains an unintended principal')
    }
    if (entry.access !== 'Allow' || entry.inherited !== false) {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'data directory ACL entry is not a non-inherited Allow ACE')
    }
    if (typeof entry.rights !== 'string' || !/FullControl/i.test(entry.rights)) {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'data directory ACL entry is not FullControl')
    }
    rights.set(entry.sid, true)
  }
  for (const required of [currentSid, ...ALLOWED_WINDOWS_SIDS]) {
    if (!rights.has(required)) {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'data directory ACL is missing a required principal')
    }
  }
}

/**
 * 数据目录安全准备：不跟随 symlink/reparse，Win32 要求 ACL 预检证明，POSIX 收紧到 0700。
 * 这是创建 token / 启动监听之前的硬闸门。
 */
function prepareDataDir(dirInput) {
  const dir = resolve(dirInput)
  if (existsSync(dir)) {
    const st = safeLstat(dir, 'data directory')
    if (!st.isDirectory()) {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'data directory path exists but is not a directory')
    }
  } else {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (error) {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', `cannot create data directory: ${error?.code ?? 'mkdir_failed'}`)
    }
  }
  const st = safeLstat(dir, 'data directory')
  if (!st.isDirectory()) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'data directory is not a directory')
  }
  let realDir
  try {
    realDir = realpathSync(dir)
  } catch {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'cannot resolve data directory real path')
  }
  if (!samePath(realDir, dir)) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'data directory resolves through a symlink/reparse point')
  }

  if (process.platform === 'win32') {
    verifyWindowsDataDir(dir, realDir)
  } else {
    try {
      chmodSync(dir, 0o700)
    } catch {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'cannot restrict data directory permissions to 0700')
    }
    const mode = statSync(dir).mode
    if ((mode & 0o077) !== 0) {
      throw new BridgeError(500, 'DATA_DIR_UNSAFE', 'data directory is group/world accessible')
    }
  }
  return { dir, realDir }
}

/** 校验文件位于安全数据目录内且不是 symlink/reparse。 */
function assertSafeFileInside(file, dir, realDir, label) {
  const st = safeLstat(file, label)
  if (!st.isFile()) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${label} is not a regular file`)
  }
  let realFile
  try {
    realFile = realpathSync(file)
  } catch {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `cannot resolve ${label} real path`)
  }
  if (!samePath(dirname(realFile), realDir)) {
    throw new BridgeError(500, 'DATA_DIR_UNSAFE', `${label} resolves outside the bridge data directory`)
  }
  return realFile
}

/** 首次启动生成 256-bit token；已有合法 token 时复用（重启不轮换，客户端无需重配）。 */
function ensureToken(dir, realDir) {
  const file = join(dir, 'token')
  if (existsSync(file)) {
    assertSafeFileInside(file, dir, realDir, 'token file')
    let existing = ''
    try {
      existing = readFileSync(file, 'utf8').trim()
    } catch {
      throw new BridgeError(500, 'TOKEN_UNSAFE', 'cannot read existing bridge token file')
    }
    if (!TOKEN_RE.test(existing)) {
      throw new BridgeError(500, 'TOKEN_UNSAFE', 'existing bridge token file is malformed; refusing to overwrite')
    }
    if (process.platform !== 'win32') {
      try { chmodSync(file, 0o600) } catch { /* 下面用 stat 验证 */ }
      if ((statSync(file).mode & 0o077) !== 0) {
        throw new BridgeError(500, 'TOKEN_UNSAFE', 'token file is group/world accessible')
      }
    }
    return { token: existing, file, created: false }
  }
  const fresh = randomBytes(32).toString('hex')
  try {
    writeFileSync(file, `${fresh}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') {
      return ensureToken(dir, realDir)
    }
    throw new BridgeError(500, 'TOKEN_UNSAFE', `cannot create bridge token file: ${error?.code ?? 'write_failed'}`)
  }
  assertSafeFileInside(file, dir, realDir, 'token file')
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600) } catch { /* 下面用 stat 验证 */ }
    if ((statSync(file).mode & 0o077) !== 0) {
      throw new BridgeError(500, 'TOKEN_UNSAFE', 'new token file is group/world accessible')
    }
  }
  return { token: fresh, file, created: true }
}

/** 审计白名单过滤：只允许脱敏元数据键 + 原始值类型，防止正文/标题意外落盘。 */
function sanitizeAudit(entry) {
  const out = {}
  for (const [key, value] of Object.entries(entry ?? {})) {
    if (!AUDIT_ALLOWED_KEYS.has(key)) continue
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = typeof value === 'string' && value.length > 200 ? `${value.slice(0, 200)}…` : value
    }
  }
  return out
}

/** 追加一行审计日志（白名单脱敏；任何失败都吞掉）。 */
function audit(state, entry) {
  if (!state.auditEnabled) return
  try {
    appendFileSync(
      join(state.cfg.dataDir, 'audit.jsonl'),
      `${JSON.stringify({ time: nowIso(), ...sanitizeAudit(entry) })}\n`,
      'utf8',
    )
  } catch {
    /* 忽略 */
  }
}

/** 把事件里的 text 块拼成正文（忽略 reasoning / tool-call 等块）。 */
function textOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('').trim()
}

/** 取事件流里最大的 seq；空流返回 0。 */
function lastSeqOf(events) {
  let last = 0
  for (const event of events) {
    const seq = Number(event?.seq ?? 0)
    if (Number.isFinite(seq) && seq > last) last = seq
  }
  return last
}

/** 会话摘要归一化成纯 JSON（只保留需要且无敏感内容的字段）。 */
function toSessionSummary(item) {
  const values = item?.projections?.values
  const titleFromProjection = typeof values?.title === 'string' ? values.title : ''
  const title = titleFromProjection !== '' ? titleFromProjection : (typeof item?.title === 'string' ? item.title : '')
  return {
    sessionId: String(item?.sessionId ?? ''),
    title,
    running: item?.running === true,
    updatedAt: Number.isFinite(item?.updatedAt) ? Number(item.updatedAt) : 0,
    cwd: typeof item?.cwd === 'string' ? item.cwd : '',
    blank: item?.blank === true,
    ...(typeof item?.origin === 'string' && item.origin !== '' ? { origin: item.origin } : {}),
    ...(typeof item?.parentSessionId === 'string' && item.parentSessionId !== '' ? { parentSessionId: item.parentSessionId } : {}),
  }
}

/** 把事件流压成对话正文（只含真人 user 与 assistant 文本）。 */
function attachmentsOfContent(content) {
  const out = []
  if (!Array.isArray(content)) return out
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'file' && block.type !== 'image') continue
    const ref = block.attachment
    if (ref === null || typeof ref !== 'object') continue
    const row = { type: block.type }
    if (typeof ref.attachmentId === 'string' && ref.attachmentId !== '') row.attachmentId = ref.attachmentId
    if (typeof ref.name === 'string' && ref.name !== '') row.name = ref.name
    if (Number.isFinite(ref.bytes) && ref.bytes >= 0) row.bytes = Number(ref.bytes)
    if (block.type === 'image' && typeof ref.mediaType === 'string') row.mediaType = ref.mediaType
    if (Object.keys(row).length > 1) out.push(row)
  }
  return out
}

function eventsToDialogue(events) {
  const out = []
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const seq = Number(event.seq ?? 0)
    if (event.type === 'user/message') {
      const sourceKind = event.data?.source?.kind
      if (sourceKind !== undefined && sourceKind !== 'user') continue
      const text = textOf(event.data?.content)
      const attachments = attachmentsOfContent(event.data?.content)
      if (text === '' && attachments.length === 0) continue
      const row = { role: 'user', text, seq: Number.isFinite(seq) ? seq : 0 }
      if (attachments.length > 0) row.attachments = attachments
      const rpcId = event.data?.source?.rpcId
      if (typeof rpcId === 'string' && rpcId !== '') row.rpcId = rpcId
      out.push(row)
      continue
    }
    if (event.type === 'assistant/message') {
      const text = textOf(event.data?.message?.content)
      if (text !== '') out.push({ role: 'assistant', text, seq: Number.isFinite(seq) ? seq : 0 })
    }
  }
  return out
}

/**
 * Classify a native read (list/inspect) failure without ever leaking a raw native error message.
 * TimeoutError/AbortError (from our own AbortSignal.timeout or a native abort) are explicit 504
 * server-busy diagnostics; all other read failures are explicit 502s.
 */
function safeNativeErrorName(error) {
  const name = typeof error?.name === 'string' ? error.name : ''
  return /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) ? name : 'Error'
}

function isNativeTimeoutError(error) {
  if (error === null || typeof error !== 'object') return false
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true
  return ['ETIMEDOUT', 'ABORT_ERR', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(error.code)
}

function nativeReadError(error, { codeTimeout, codeFailed, timeoutMs, timeoutKind, stage, sessionId = null, timeoutMessage, failedMessage }) {
  if (error instanceof BridgeError) return error
  const errorName = safeNativeErrorName(error)
  const nameField = errorName !== 'Error' ? { nativeErrorName: errorName } : {}
  const sessionField = typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}
  if (isNativeTimeoutError(error)) {
    return new BridgeError(504, codeTimeout, timeoutMessage, {
      stage, timeoutKind, timeoutMs, errorClass: 'TIMEOUT', retryable: true, ...sessionField, ...nameField,
    })
  }
  return new BridgeError(502, codeFailed, failedMessage, {
    stage, errorClass: 'NATIVE_ERROR', retryable: true, ...sessionField, ...nameField,
  })
}

/** Stable string audit class for unexpected (non-BridgeError) exceptions; never a numeric code or raw message. */
function internalErrorAuditClass(error) {
  const name = typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(error.name) ? error.name : 'Error'
  if (name === 'Error') return 'INTERNAL'
  return `INTERNAL_${name.toUpperCase()}`
}

/** 读取一个会话的事件流（inspect 不会激活 Agent，也不会写日志）。 */
async function inspectEvents(controller, sessionId, timeoutMs = INSPECT_TIMEOUT_MS) {
  let inspection
  try {
    inspection = await controller.inspect(sessionId, AbortSignal.timeout(timeoutMs))
  } catch (error) {
    throw nativeReadError(error, {
      codeTimeout: 'INSPECT_TIMEOUT', codeFailed: 'INSPECT_FAILED',
      timeoutMs, timeoutKind: 'inspect', stage: 'inspect', sessionId,
      timeoutMessage: 'native session inspect timed out; no native mutation was attempted',
      failedMessage: 'native session inspect failed; no native mutation was attempted',
    })
  }
  const events = inspection?.events
  if (!Array.isArray(events)) {
    throw new BridgeError(502, 'INSPECT_FAILED', `inspect returned no events for ${sessionId}`, {
      stage: 'inspect', sessionId, errorClass: 'NATIVE_ERROR', retryable: true,
    })
  }
  return events
}

// ---------------------------------------------------------------------------
// Artifact-aware replies (additive; artifact-stage)
//
// Evidence model (all from the same rpcId-correlated turn, never from text):
//   1. deliverables/presented — explicit assistant declaration via `present`;
//      data: { turn, callId, files: [{ path, description? }] }
//   2. assistant/message image/file content blocks — durable typed references
//      (schema-level support; current production adapters are text-only output)
//   3. tool/result of write/edit/str_replace_editor — the assistant's own
//      successful file-tool outputs in this turn
//   4. workspace/changes + live workspaceChanges.summary(sessionId, seq) —
//      conservative same-turn changed-file manifest; marked "changed" because
//      it is not an explicit delivery and may include user edits.
// ---------------------------------------------------------------------------

function toPosixPath(p) {
  return String(p).replaceAll('\\', '/')
}

function realOrNull(p) {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

function isInsidePath(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string') return false
  const rel = relative(normalizePathForCompare(root), normalizePathForCompare(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function classifyArtifact(pathOrName, mediaTypeHint) {
  const ext = extname(String(pathOrName)).toLowerCase().replace(/^\./, '')
  if (typeof mediaTypeHint === 'string') {
    if (mediaTypeHint === 'application/pdf') return { kind: 'pdf', mediaType: mediaTypeHint }
    if (mediaTypeHint.startsWith('image/')) return { kind: 'image', mediaType: mediaTypeHint }
  }
  const kind = ARTIFACT_KIND_BY_EXT.get(ext) ?? 'file'
  const mediaType = ARTIFACT_MEDIA_TYPE_BY_EXT.get(ext) ?? (kind === 'text' || kind === 'code' ? 'text/plain' : 'application/octet-stream')
  return { kind, mediaType }
}

/** Resolve configured explicit roots to canonical existing directories; invalid/missing entries are dropped (fail closed). */
function resolveConfiguredRoots(list) {
  const out = []
  if (!Array.isArray(list)) return out
  for (const raw of list) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const lexical = resolve(raw.trim())
    let real
    try {
      const st = lstatSync(lexical)
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      real = realpathSync(lexical)
      if (!statSync(real).isDirectory()) continue
    } catch {
      continue
    }
    if (!out.some((root) => samePath(root, real))) out.push(real)
  }
  return out
}

/**
 * Construct explicit authorization roots for one session:
 *   - workspaceRoots: approved roots; session cwd must resolve inside one.
 *   - outputRoots: approved roots for artifacts outside the workspace cwd.
 *   - inputRoots: approved roots for input documents outside the workspace cwd.
 * No home/tmp implicit fallback. cwdAuthorized=false makes all path lookups fail closed.
 */
function buildArtifactRoots(cfg, cwdRaw) {
  const home = realOrNull(homedir()) ?? resolve(homedir())
  const tmp = realOrNull(tmpdir()) ?? resolve(tmpdir())
  const dataDir = realOrNull(cfg.dataDir) ?? resolve(cfg.dataDir)
  const workspaceRoots = resolveConfiguredRoots(cfg.allowedWorkspaceRoots)
  const outputRoots = resolveConfiguredRoots(cfg.allowedOutputRoots)
  const inputRoots = resolveConfiguredRoots(cfg.allowedInputRoots)
  const cwdLex = typeof cwdRaw === 'string' && cwdRaw.trim() !== '' ? resolve(cwdRaw) : null
  const cwd = cwdLex === null ? null : (realOrNull(cwdLex) ?? cwdLex)
  const cwdAuthorized = cwd !== null && workspaceRoots.some((root) => isInsidePath(root, cwd))
  return { home, tmp, dataDir, cwd, cwdLex, workspaceRoots, outputRoots, inputRoots, cwdAuthorized }
}

/**
 * 判断真实路径是否属于必须拒绝的敏感/系统位置。
 * 返回 null 表示可继续；否则返回稳定的内部原因码（不把路径写进响应）。
 */
function sensitiveArtifactReason(realPath, roots) {
  const norm = normalizePathForCompare(realPath)
  if (isInsidePath(roots.dataDir, norm)) return 'bridge_data_dir'
  const inTmp = isInsidePath(roots.tmp, norm)
  if (!inTmp) {
    for (const root of SYSTEM_ROOTS) {
      if (isInsidePath(root, norm)) return 'system_path'
    }
  }
  const slash = toPosixPath(norm).toLowerCase()
  const segments = slash.split('/').filter((s) => s !== '')
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(segment)) return 'sensitive_path'
  }
  for (const pattern of SENSITIVE_PATH_PATTERNS) {
    if (slash.includes(pattern)) return 'sensitive_path'
  }
  const base = basename(norm).toLowerCase()
  if (SENSITIVE_BASENAMES.has(base) || base.startsWith('.env.') || base.startsWith('.credentials')) return 'sensitive_path'
  if (SENSITIVE_EXTENSIONS.has(extname(base))) return 'sensitive_path'
  if (!inTmp && segments.includes('appdata')) return 'sensitive_path'
  return null
}

function pathPolicyIssueCode(code) {
  switch (code) {
    case 'missing': return 'ARTIFACT_FILE_MISSING'
    case 'unreadable': return 'ARTIFACT_FILE_UNREADABLE'
    case 'not_regular_file': return 'ARTIFACT_NOT_REGULAR_FILE'
    case 'sensitive_path': return 'ARTIFACT_PATH_SENSITIVE'
    case 'system_path': return 'ARTIFACT_PATH_SYSTEM'
    case 'bridge_data_dir': return 'ARTIFACT_PATH_BRIDGE_DATA'
    case 'symlink_or_reparse': return 'ARTIFACT_PATH_SYMLINK'
    case 'symlink_escape': return 'ARTIFACT_PATH_SYMLINK_ESCAPE'
    case 'outside_authorized_roots': return 'ARTIFACT_PATH_OUTSIDE_AUTHORIZED_ROOTS'
    case 'relative_path_escape': return 'ARTIFACT_PATH_TRAVERSAL'
    case 'network_or_device_path': return 'ARTIFACT_PATH_NETWORK_OR_DEVICE'
    case 'workspace_unavailable': return 'ARTIFACT_WORKSPACE_UNAVAILABLE'
    case 'workspace_not_authorized': return 'ARTIFACT_WORKSPACE_NOT_AUTHORIZED'
    case 'invalid_path':
    case 'invalid_drive_relative_path':
    default: return 'ARTIFACT_PATH_INVALID'
  }
}

/**
 * Validate one candidate path with directed lstat/realpath only (no directory scan, no content read).
 * - Relative paths must stay inside the session cwd; absolute paths must stay inside the cwd or one of
 *   the explicitly supplied extraRoots (outputRoots for artifacts, inputRoots for input documents).
 * - No implicit home/tmp allowance; no UNC/device paths; sensitive/system/bridge-data paths rejected;
 *   symlink/reparse targets and any realpath displacement rejected.
 * - Only an existing regular file whose realpath equals its lexical path returns ok.
 */
function artifactPathPolicy(rawPath, { roots, extraRoots = [] } = {}) {
  if (typeof rawPath !== 'string') return { ok: false, code: 'invalid_path' }
  const raw = rawPath
  if (raw.length === 0 || raw.length > 4096 || /[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, code: 'invalid_path' }
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return { ok: false, code: 'network_or_device_path' }
  if (/^[A-Za-z]:[^\\/]/.test(raw)) return { ok: false, code: 'invalid_drive_relative_path' }
  if (roots === undefined || roots === null || roots.cwd === null) return { ok: false, code: 'workspace_unavailable' }
  if (roots.cwdAuthorized !== true) return { ok: false, code: 'workspace_not_authorized' }

  const extras = Array.isArray(extraRoots) ? extraRoots.filter((root) => typeof root === 'string') : []
  const absolute = isAbsolute(raw)
  const lexical = absolute ? resolve(raw) : resolve(roots.cwd, raw)
  const lexicalInCwd = isInsidePath(roots.cwd, lexical)
  if (!absolute && !lexicalInCwd) return { ok: false, code: 'relative_path_escape' }

  const lexicalSensitive = sensitiveArtifactReason(lexical, roots)
  if (lexicalSensitive !== null) return { ok: false, code: lexicalSensitive }

  let st
  try {
    st = lstatSync(lexical)
  } catch (error) {
    const hint = lexicalInCwd ? { workspaceHint: toPosixPath(relative(roots.cwd, lexical)) } : {}
    return { ok: false, code: error?.code === 'ENOENT' ? 'missing' : 'unreadable', ...hint }
  }
  if (st.isSymbolicLink()) return { ok: false, code: 'symlink_or_reparse' }

  let real
  try {
    real = realpathSync(lexical)
  } catch {
    return { ok: false, code: 'unreadable' }
  }
  if (normalizePathForCompare(real) !== normalizePathForCompare(lexical)) return { ok: false, code: 'symlink_or_reparse' }

  const realSensitive = sensitiveArtifactReason(real, roots)
  if (realSensitive !== null) return { ok: false, code: realSensitive }

  const inWorkspace = isInsidePath(roots.cwd, real)
  let inExtra = false
  if (!inWorkspace) {
    for (const root of extras) {
      if (isInsidePath(root, real)) {
        inExtra = true
        break
      }
    }
  }
  if (!inWorkspace && !inExtra) {
    return { ok: false, code: lexicalInCwd ? 'symlink_escape' : 'outside_authorized_roots' }
  }

  let finalStat
  try {
    finalStat = statSync(real)
  } catch {
    return { ok: false, code: 'unreadable' }
  }
  if (!finalStat.isFile()) return { ok: false, code: 'not_regular_file' }

  return {
    ok: true,
    path: real,
    stat: finalStat,
    inWorkspace,
    scope: inWorkspace ? 'workspace' : 'output',
    workspaceRelative: inWorkspace ? toPosixPath(relative(roots.cwd, real)) : null,
  }
}

function readBoundedFile(path, limit) {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(limit)
    let offset = 0
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, null)
      if (n <= 0) break
      offset += n
    }
    return buffer.subarray(0, offset)
  } finally {
    try { closeSync(fd) } catch { /* 忽略 */ }
  }
}

function artifactIssue(code, meta = {}) {
  const issue = { code }
  if (typeof meta.sourceEvent === 'string') issue.sourceEvent = meta.sourceEvent
  if (Number.isInteger(meta.seq)) issue.seq = meta.seq
  if (Number.isInteger(meta.turn)) issue.turn = meta.turn
  if (typeof meta.tool === 'string' && meta.tool !== '') issue.tool = meta.tool
  if (typeof meta.callId === 'string' && meta.callId !== '') issue.callId = meta.callId
  if (typeof meta.workspacePath === 'string' && meta.workspacePath !== '') issue.workspacePath = meta.workspacePath
  return issue
}

function emptyArtifactSummary(status, note = null) {
  return {
    version: ARTIFACT_PROTOCOL_VERSION,
    status,
    note,
    count: 0,
    discovered: 0,
    declared: 0,
    attachmentReferences: 0,
    toolOutput: 0,
    changedOnly: 0,
    explicit: 0,
    workspaceChanges: {
      status: 'not_applicable',
      eventSeq: null,
      total: null,
      returned: null,
      truncated: false,
      waitedMs: 0,
      lateWaitTimedOut: false,
      serviceAvailable: false,
      note: null,
    },
    unsupportedCount: 0,
    issueCount: 0,
    issuesTruncated: false,
    unsupportedTruncated: false,
    artifactsTruncated: false,
    ignored: { userAttachmentBlocks: 0, toolAttachmentBlocks: 0 },
    inference: { textLinks: false, filesystemScan: false, externalFetch: false },
    scope: {
      workspaceAuthorized: false,
      workspaceRootsConfigured: 0,
      outputRootsConfigured: 0,
      inputRootsConfigured: 0,
    },
  }
}

function emptyArtifactBundle(status, { issues = [], unsupported = [], note = null } = {}) {
  const summary = emptyArtifactSummary(status, note)
  summary.issueCount = issues.length
  summary.unsupportedCount = unsupported.length
  return {
    artifactStatus: status,
    artifacts: [],
    artifactSummary: summary,
    unsupportedContent: unsupported,
    artifactIssues: issues,
  }
}

function artifactFields(bundle) {
  return {
    artifacts: bundle.artifacts,
    artifactStatus: bundle.artifactStatus,
    artifactSummary: bundle.artifactSummary,
    unsupportedContent: bundle.unsupportedContent,
    artifactIssues: bundle.artifactIssues,
  }
}

/**
 * 扫描围绕本次 requestId 的精确 turn 证据。
 * 只接受：seq 在 (userSeq, windowEnd) 内、data.turn === ourTurn 的 typed 事件；
 * windowEnd 是紧邻本次 turn/end 之后的下一个 turn/start（没有则 Infinity），
 * 这样既能承载 turn/end 之后迟到的 workspace/changes，也不会跨入下一个 turn。
 */
function scanTurnEvidence(events, { turn, userSeq, requestId, baselineSeq }) {
  const sorted = [...events]
    .filter((event) => event !== null && typeof event === 'object')
    .sort((a, b) => Number(a?.seq ?? 0) - Number(b?.seq ?? 0))

  let uSeq = Number.isInteger(userSeq) ? userSeq : undefined
  if (uSeq === undefined && typeof requestId === 'string' && requestId !== '') {
    const floor = Number.isFinite(Number(baselineSeq)) ? Number(baselineSeq) : -1
    for (const event of sorted) {
      if (event.type !== 'user/message') continue
      const seq = Number(event.seq ?? NaN)
      if (!Number.isFinite(seq) || seq <= floor) continue
      if (event.data?.source?.rpcId === requestId) {
        uSeq = seq
        break
      }
    }
  }

  let ourTurn = Number.isFinite(Number(turn)) ? Number(turn) : null
  if (ourTurn === null && uSeq !== undefined) {
    for (const event of sorted) {
      const seq = Number(event?.seq ?? NaN)
      if (!Number.isFinite(seq) || seq >= uSeq) continue
      if (event.type === 'turn/start' && Number.isFinite(Number(event.data?.turn))) ourTurn = Number(event.data.turn)
    }
  }

  const empty = {
    sorted, turn: ourTurn, userSeq: uSeq ?? null, turnStartSeq: null, turnEndSeq: null,
    nextTurnStartSeq: null, windowEnd: null, assistantMessages: [], presentEvents: [],
    toolCalls: new Map(), toolResults: new Map(), workspaceEvents: [], workspaceEvent: null,
    toolSeen: false, mutatingToolSeen: false, shellSeen: false, presentSeen: false,
    userAttachmentBlocks: 0, toolAttachmentBlocks: 0,
  }
  if (uSeq === undefined || ourTurn === null) return empty

  let turnStartSeq = null
  for (const event of sorted) {
    const seq = Number(event?.seq ?? NaN)
    if (!Number.isFinite(seq) || seq >= uSeq) continue
    if (event.type === 'turn/start' && Number(event.data?.turn) === ourTurn) turnStartSeq = seq
  }

  let turnEndSeq = null
  for (const event of sorted) {
    const seq = Number(event?.seq ?? NaN)
    if (!Number.isFinite(seq) || seq <= uSeq) continue
    if (event.type === 'turn/end' && Number(event.data?.turn) === ourTurn) {
      turnEndSeq = seq
      break
    }
  }

  let nextTurnStartSeq = null
  const afterSeq = turnEndSeq ?? uSeq
  for (const event of sorted) {
    const seq = Number(event?.seq ?? NaN)
    if (!Number.isFinite(seq) || seq <= afterSeq) continue
    if (event.type === 'turn/start' && Number(event.data?.turn) !== ourTurn) {
      nextTurnStartSeq = seq
      break
    }
  }
  const windowEnd = nextTurnStartSeq ?? Number.POSITIVE_INFINITY

  const result = {
    ...empty, turn: ourTurn, userSeq: uSeq, turnStartSeq, turnEndSeq, nextTurnStartSeq, windowEnd,
    toolCalls: new Map(), toolResults: new Map(), assistantMessages: [], presentEvents: [], workspaceEvents: [],
  }

  const inWindow = (seq) => Number.isFinite(seq) && seq > uSeq && seq < windowEnd
  const beforeOrAtTurnEnd = (seq) => turnEndSeq === null || seq <= turnEndSeq

  // 本次请求自己的 user 消息（seq === uSeq）也要计入用户附件引用；它只用于 ignored 计数，
  // 绝不作为 assistant 输出 artifact 的来源。
  const anchoredUser = sorted.find((event) => event.type === 'user/message' && Number(event.seq) === uSeq)
  if (anchoredUser !== undefined) {
    for (const block of Array.isArray(anchoredUser.data?.content) ? anchoredUser.data.content : []) {
      if (block?.type === 'image' || block?.type === 'file') result.userAttachmentBlocks += 1
    }
  }

  for (const event of sorted) {
    const seq = Number(event?.seq ?? NaN)
    if (!inWindow(seq)) continue
    const eventTurn = Number(event?.data?.turn)
    if (event.type === 'user/message' && seq > (turnStartSeq ?? uSeq) && beforeOrAtTurnEnd(seq)) {
      for (const block of Array.isArray(event.data?.content) ? event.data.content : []) {
        if (block?.type === 'image' || block?.type === 'file') result.userAttachmentBlocks += 1
      }
      continue
    }
    if (!Number.isFinite(eventTurn) || eventTurn !== ourTurn) continue
    if (event.type === 'assistant/message' && beforeOrAtTurnEnd(seq)) {
      result.assistantMessages.push(event)
      continue
    }
    if (event.type === 'deliverables/presented' && beforeOrAtTurnEnd(seq)) {
      result.presentEvents.push(event)
      continue
    }
    if (event.type === 'tool/call' && beforeOrAtTurnEnd(seq)) {
      const callId = typeof event.data?.callId === 'string' ? event.data.callId : ''
      if (callId !== '' && !result.toolCalls.has(callId)) result.toolCalls.set(callId, event)
      continue
    }
    if (event.type === 'tool/result' && beforeOrAtTurnEnd(seq)) {
      const message = event.data?.message
      const callId = String(message?.toolCallId ?? message?.source?.callId ?? '')
      if (callId !== '' && !result.toolResults.has(callId)) result.toolResults.set(callId, event)
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (block?.type === 'image' || block?.type === 'file') result.toolAttachmentBlocks += 1
      }
      continue
    }
    if (event.type === 'workspace/changes') {
      // 允许 turn/end 之后、下一个 turn/start 之前迟到的 workspace/changes。
      result.workspaceEvents.push(event)
    }
  }

  result.workspaceEvent = result.workspaceEvents.length > 0 ? result.workspaceEvents.at(-1) : null
  result.toolSeen = result.toolCalls.size > 0
  result.presentSeen = result.presentEvents.length > 0
  for (const [callId, call] of result.toolCalls) {
    const name = call.data?.name
    if (name === 'present') result.presentSeen = true
    if (name === 'pwsh' || name === 'bash' || name === 'shell' || name === 'terminal') result.shellSeen = true
    let mutating = name === 'write' || name === 'edit'
    if (name === 'str_replace_editor') {
      let args = {}
      try { args = JSON.parse(call.data?.arguments ?? '{}') } catch { args = {} }
      mutating = args?.command === 'create' || args?.command === 'str_replace' || args?.command === 'insert'
    }
    if (!mutating) continue
    const toolResult = result.toolResults.get(callId)
    if (toolResult !== undefined && toolResult.data?.message?.isError !== true && toolResult.data?.isError !== true) {
      result.mutatingToolSeen = true
    }
  }
  return result
}

function evidencePriority(type) {
  if (type === 'deliverables/presented') return 4
  if (type === 'assistant/message') return 3
  if (type === 'tool/result') return 2
  if (type === 'workspace/changes') return 1
  return 0
}

function evidenceKey(evidence) {
  return `${evidence?.type ?? ''}|${evidence?.seq ?? ''}|${evidence?.callId ?? ''}|${evidence?.blockIndex ?? ''}`
}

function validateImageAttachment(ref) {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) return null
  if (typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0 || ref.attachmentId.length > 256) return null
  if (typeof ref.mediaType !== 'string' || !/^image\/(png|jpeg|webp|gif)$/.test(ref.mediaType)) return null
  const out = { attachmentId: ref.attachmentId, mediaType: ref.mediaType }
  if (Number.isFinite(ref.bytes) && ref.bytes >= 0) out.bytes = Number(ref.bytes)
  if (Number.isInteger(ref.width) && ref.width > 0) out.width = ref.width
  if (Number.isInteger(ref.height) && ref.height > 0) out.height = ref.height
  if (typeof ref.name === 'string' && ref.name.trim() !== '') out.name = ref.name.trim()
  if (ref.originalDimensions !== null && typeof ref.originalDimensions === 'object') {
    const w = ref.originalDimensions.width
    const h = ref.originalDimensions.height
    if (Number.isInteger(w) && w > 0 && Number.isInteger(h) && h > 0) out.originalDimensions = { width: w, height: h }
  }
  return out
}

function validateFileAttachment(ref) {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) return null
  if (typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0 || ref.attachmentId.length > 256) return null
  if (typeof ref.name !== 'string' || ref.name.trim() === '' || ref.name.length > 512) return null
  if (!Number.isFinite(ref.bytes) || ref.bytes < 0) return null
  return { attachmentId: ref.attachmentId, name: ref.name.trim(), bytes: Number(ref.bytes) }
}

/**
 * 从同 turn typed 事件构造 artifact manifest。
 * @param {{ cfg: object, session: object, scan: object, workspaceInfo: object, replySeq: number|null, requestId: string, baselineSeq: number|null }} input
 */
function buildArtifactManifest({ cfg, session, scan, workspaceInfo, replySeq, requestId, baselineSeq }) {
  const artifacts = new Map()
  const issues = []
  const unsupported = []
  const issueSeen = new Set()
  const unsupportedSeen = new Set()
  const hashBudget = { remaining: ARTIFACT_HASH_TOTAL_BUDGET }
  let discovered = 0
  let issuesTruncated = false
  let artifactsTruncated = false
  let unsupportedTruncated = false
  let workspaceCaveat = false

  const roots = buildArtifactRoots(cfg, session.cwd)

  function addIssue(code, meta = {}) {
    const key = `${code}|${meta.sourceEvent ?? ''}|${meta.seq ?? ''}|${meta.tool ?? ''}|${meta.workspacePath ?? ''}`
    if (issueSeen.has(key)) return
    issueSeen.add(key)
    if (issues.length >= ARTIFACT_MAX_ISSUES) {
      issuesTruncated = true
      return
    }
    issues.push(artifactIssue(code, meta))
  }

  function addUnsupported(entry) {
    const key = `${entry.blockType ?? ''}|${entry.seq ?? ''}|${entry.reason ?? ''}`
    if (unsupportedSeen.has(key)) return
    unsupportedSeen.add(key)
    if (unsupported.length >= ARTIFACT_MAX_UNSUPPORTED) {
      unsupportedTruncated = true
      return
    }
    unsupported.push(entry)
  }

  function addPathArtifact(rawPath, {
    presented, declaration, evidence, description = null, change = null, tool = null, callId = null,
    rootsOverride = null, sourceEvent,
  }) {
    discovered += 1
    const issueMeta = {
      sourceEvent,
      seq: evidence?.seq,
      turn: scan.turn,
      tool,
      callId: callId ?? evidence?.callId ?? null,
    }
    if (typeof rawPath !== 'string' || rawPath.trim() === '') {
      addIssue('ARTIFACT_PATH_INVALID', issueMeta)
      return null
    }
    const activeRoots = rootsOverride ?? roots
    const resolved = artifactPathPolicy(rawPath, { roots: activeRoots, extraRoots: activeRoots.outputRoots })
    if (!resolved.ok) {
      addIssue(pathPolicyIssueCode(resolved.code), { ...issueMeta, workspacePath: resolved.workspaceHint })
      return null
    }
    const key = `file:${normalizePathForCompare(resolved.path)}`
    const classification = classifyArtifact(resolved.path)
    let art = artifacts.get(key)
    if (art === undefined) {
      art = {
        type: 'file',
        path: resolved.path,
        scope: resolved.scope,
        workspaceRelativePath: resolved.workspaceRelative,
        name: basename(resolved.path),
        kind: classification.kind,
        mediaType: classification.mediaType,
        size: resolved.stat.size,
        sha256: null,
        availability: 'available',
        declaration,
        explicit: declaration === 'presented',
        description: typeof description === 'string' && description.trim() !== '' ? description.trim() : null,
        change: change === null ? null : { ...change },
        evidence: [],
        source: null,
        verification: {
          reference: false, path: true, regularFile: true, symlinkFree: true,
          sizeVerified: true, sha256Verified: false, hashStatus: 'pending',
        },
        correlation: null,
      }
      artifacts.set(key, art)
    } else {
      if ((ARTIFACT_PRIORITY[declaration] ?? 0) > (ARTIFACT_PRIORITY[art.declaration] ?? 0)) {
        art.declaration = declaration
      }
      if (art.description === null && typeof description === 'string' && description.trim() !== '') art.description = description.trim()
      if (change !== null) art.change = art.change === null ? { ...change } : { ...art.change, ...change }
    }
    if (evidence !== null && typeof evidence === 'object' && !art.evidence.some((e) => evidenceKey(e) === evidenceKey(evidence))) {
      art.evidence.push(evidence)
    }
    return art
  }

  // --- 1. deliverables/presented (explicit declarations) ---------------------
  for (const event of scan.presentEvents) {
    const files = event.data?.files
    const callId = typeof event.data?.callId === 'string' ? event.data.callId : null
    if (!Array.isArray(files) || files.length === 0) {
      discovered += 1
      addIssue('PRESENT_EVENT_INVALID', { sourceEvent: 'deliverables/presented', seq: event.seq, turn: scan.turn, callId })
      continue
    }
    let callVerified = false
    if (callId !== null) {
      const call = scan.toolCalls.get(callId)
      const result = scan.toolResults.get(callId)
      if (call !== undefined && call.data?.name === 'present') {
        if (result !== undefined && (result.data?.message?.isError === true || result.data?.isError === true)) {
          discovered += 1
          addIssue('PRESENT_CALL_FAILED', { sourceEvent: 'deliverables/presented', seq: event.seq, turn: scan.turn, tool: 'present', callId })
          continue
        }
        callVerified = result !== undefined
      }
    }
    for (const file of files) {
      if (file === null || typeof file !== 'object' || Array.isArray(file) || typeof file.path !== 'string') {
        discovered += 1
        addIssue('PRESENT_FILE_INVALID', { sourceEvent: 'deliverables/presented', seq: event.seq, turn: scan.turn, tool: 'present', callId })
        continue
      }
      const evidence = {
        type: 'deliverables/presented',
        seq: event.seq,
        turn: scan.turn,
        callId,
        tool: 'present',
        callVerified,
      }
      if (typeof file.description === 'string' && file.description.trim() !== '') evidence.description = file.description.trim()
      addPathArtifact(file.path, {
        presented: true,
        declaration: 'presented',
        evidence,
        description: typeof file.description === 'string' ? file.description : null,
        tool: 'present',
        callId,
        sourceEvent: 'deliverables/presented',
      })
    }
  }
  // 成功的 present 调用本应同步追加 deliverables/presented；缺失时不凭 tool 文本猜路径，只报 issue。
  const presentEventCalls = new Set(
    scan.presentEvents
      .map((event) => (typeof event.data?.callId === 'string' ? event.data.callId : null))
      .filter((callId) => callId !== null),
  )
  for (const [callId, call] of scan.toolCalls) {
    if (call.data?.name !== 'present' || callId === '') continue
    const result = scan.toolResults.get(callId)
    if (result === undefined) continue
    if (result.data?.message?.isError === true || result.data?.isError === true) continue
    if (!presentEventCalls.has(callId)) {
      discovered += 1
      addIssue('PRESENT_EVENT_MISSING', {
        sourceEvent: 'tool/result', seq: result.seq, turn: scan.turn, tool: 'present', callId,
      })
    }
  }

  // --- 2. own successful file-tool outputs (write / edit / str_replace_editor) ---
  const mutatingCommands = new Set(['create', 'str_replace', 'insert'])
  for (const call of [...scan.toolCalls.values()].sort((a, b) => Number(a.seq) - Number(b.seq))) {
    const name = call.data?.name
    if (name !== 'write' && name !== 'edit' && name !== 'str_replace_editor') continue
    const callId = typeof call.data?.callId === 'string' ? call.data.callId : ''
    let args = {}
    try { args = JSON.parse(call.data?.arguments ?? '{}') } catch { args = {} }
    if (name === 'str_replace_editor' && !mutatingCommands.has(args?.command)) continue
    const result = scan.toolResults.get(callId)
    const issueMeta = { sourceEvent: 'tool/result', seq: result?.seq ?? call.seq, turn: scan.turn, tool: name, callId }
    if (result === undefined) {
      discovered += 1
      addIssue('TOOL_RESULT_MISSING', issueMeta)
      continue
    }
    const message = result.data?.message
    if (message?.isError === true || result.data?.isError === true) {
      discovered += 1
      addIssue('TOOL_RESULT_FAILED', issueMeta)
      continue
    }
    let rawPath = null
    let operation = null
    if (name === 'write') {
      const text = textOf(message?.content)
      const match = /<path>([^\n]+)<\/path>/.exec(text)
      rawPath = match?.[1] ?? (typeof args.file_path === 'string' ? args.file_path : null)
      operation = typeof result.data?.meta?.operation === 'string' ? result.data.meta.operation : null
    } else if (name === 'edit') {
      rawPath = typeof args.file_path === 'string' ? args.file_path : null
      if (rawPath === null) {
        const diffs = Array.isArray(result.data?.meta?.diffs) ? result.data.meta.diffs : []
        const first = diffs.find((diff) => diff !== null && typeof diff === 'object' && typeof diff.path === 'string')
        rawPath = first?.path ?? null
      }
    } else {
      rawPath = typeof args.path === 'string' ? args.path : null
      operation = typeof args.command === 'string' ? args.command : null
    }
    if (rawPath === null || rawPath.trim() === '') {
      discovered += 1
      addIssue('TOOL_OUTPUT_PATH_MISSING', issueMeta)
      continue
    }
    const evidence = {
      type: 'tool/result',
      seq: result.seq,
      turn: scan.turn,
      step: Number.isFinite(Number(result.data?.step)) ? Number(result.data.step) : null,
      callId,
      tool: name,
      operation,
    }
    addPathArtifact(rawPath, {
      presented: false,
      declaration: 'tool-output',
      evidence,
      tool: name,
      callId,
      operation,
      sourceEvent: 'tool/result',
    })
  }

  // --- 3. assistant image/file blocks as durable typed references ------------
  for (const event of scan.assistantMessages) {
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    content.forEach((block, blockIndex) => {
      if (block === null || typeof block !== 'object') {
        discovered += 1
        addUnsupported({ type: 'assistant-content-block', blockType: 'invalid', seq: event.seq, turn: scan.turn, reason: 'invalid_block' })
        return
      }
      if (block.type === 'text' || block.type === 'reasoning' || block.type === 'tool-call') return
      discovered += 1
      if (block.type === 'image' || block.type === 'file') {
        const isImage = block.type === 'image'
        const ref = isImage ? validateImageAttachment(block.attachment) : validateFileAttachment(block.attachment)
        if (ref === null) {
          addUnsupported({
            type: 'assistant-content-block', blockType: block.type, seq: event.seq, turn: scan.turn,
            reason: 'invalid_attachment_reference',
          })
          return
        }
        const key = `ref:${ref.attachmentId}`
        let art = artifacts.get(key)
        const evidence = {
          type: 'assistant/message', seq: event.seq, turn: scan.turn,
          step: Number.isFinite(Number(event.data?.step)) ? Number(event.data.step) : null,
          blockIndex, blockType: block.type,
        }
        if (art === undefined) {
          const name = ref.name ?? (isImage ? 'image' : 'file')
          const classification = isImage
            ? { kind: 'image', mediaType: ref.mediaType }
            : classifyArtifact(name)
          art = {
            type: 'attachment-reference',
            path: null,
            scope: 'attachment',
            workspaceRelativePath: null,
            name,
            kind: classification.kind,
            mediaType: classification.mediaType,
            size: null,
            sha256: null,
            availability: 'reference',
            declaration: 'attachment',
            explicit: true,
            description: null,
            change: null,
            reference: ref,
            evidence: [],
            source: null,
            verification: {
              reference: true, path: false, regularFile: false, symlinkFree: null,
              sizeVerified: false, sha256Verified: false, hashStatus: 'not_applicable',
            },
            correlation: null,
          }
          artifacts.set(key, art)
        }
        if (!art.evidence.some((e) => evidenceKey(e) === evidenceKey(evidence))) {
          art.evidence.push(evidence)
        }
        return
      }
      addUnsupported({
        type: 'assistant-content-block', blockType: String(block.type ?? 'unknown'), seq: event.seq, turn: scan.turn,
        reason: 'unsupported_assistant_content_block',
      })
    })
  }

  // --- 4. workspace/changes + live workspaceChanges summary -------------------
  let wsStatus = workspaceInfo?.status ?? 'not_applicable'
  let wsNote = null
  let wsTruncated = false
  const wsEventSeq = Number.isInteger(workspaceInfo?.eventSeq)
    ? workspaceInfo.eventSeq
    : (Number.isInteger(scan.workspaceEvent?.seq) ? Number(scan.workspaceEvent.seq) : null)
  const wsSummary = workspaceInfo?.summary
  let wsTotal = null
  let wsReturned = null

  if (wsStatus === 'available') {
    if (wsSummary === null || typeof wsSummary !== 'object' || !Array.isArray(wsSummary.files)) {
      wsStatus = 'summary_error'
      wsNote = 'workspaceChanges.summary returned an invalid value'
    } else {
      wsTotal = Number.isFinite(Number(wsSummary.total)) ? Number(wsSummary.total) : wsSummary.files.length
      wsReturned = wsSummary.files.length
      if (wsTotal > wsSummary.files.length) wsTruncated = true
      const wsCwd = typeof wsSummary.cwd === 'string' && wsSummary.cwd.trim() !== '' ? wsSummary.cwd : session.cwd
      const wsCwdMatches = samePath(wsCwd, session.cwd ?? '')
      const wsRoots = wsCwdMatches ? roots : null
      if (!wsCwdMatches) {
        wsStatus = 'summary_error'
        wsNote = 'workspaceChanges.summary cwd does not match the session cwd'
        workspaceCaveat = true
        addIssue('WORKSPACE_CHANGE_CWD_MISMATCH', { sourceEvent: 'workspace/changes', seq: wsEventSeq, turn: scan.turn })
      }
      const slice = wsCwdMatches ? wsSummary.files.slice(0, ARTIFACT_MAX_FILES) : []
      if (wsSummary.files.length > slice.length) wsTruncated = true
      for (const file of slice) {
        if (file === null || typeof file !== 'object' || Array.isArray(file) || typeof file.path !== 'string') {
          discovered += 1
          addIssue('WORKSPACE_CHANGE_INVALID_ENTRY', { sourceEvent: 'workspace/changes', seq: wsEventSeq, turn: scan.turn })
          continue
        }
        const change = {
          added: Number.isFinite(file.added) ? Number(file.added) : 0,
          deleted: Number.isFinite(file.deleted) ? Number(file.deleted) : 0,
          ...(file.binary === true ? { binary: true } : {}),
          ...(file.oversized === true ? { oversized: true } : {}),
        }
        const evidence = {
          type: 'workspace/changes',
          seq: wsEventSeq,
          turn: scan.turn,
          added: change.added,
          deleted: change.deleted,
          ...(change.binary === true ? { binary: true } : {}),
          ...(change.oversized === true ? { oversized: true } : {}),
        }
        addPathArtifact(file.path, {
          presented: false,
          declaration: 'changed',
          evidence,
          change,
          rootsOverride: wsRoots,
          sourceEvent: 'workspace/changes',
        })
      }
      if (wsTruncated) workspaceCaveat = true
    }
  }

  if (wsStatus === 'event_only') {
    workspaceCaveat = true
    wsNote = 'workspace/changes event observed but live summary is unavailable (host may have restarted or discarded it)'
    addIssue('WORKSPACE_CHANGE_SUMMARY_UNAVAILABLE', { sourceEvent: 'workspace/changes', seq: wsEventSeq, turn: scan.turn })
  } else if (wsStatus === 'summary_error') {
    workspaceCaveat = true
    wsNote = wsNote ?? 'workspaceChanges.summary failed'
    addIssue('WORKSPACE_CHANGE_SUMMARY_FAILED', { sourceEvent: 'workspace/changes', seq: wsEventSeq, turn: scan.turn })
  } else if (wsStatus === 'service_unavailable') {
    wsNote = 'workspaceChanges service is not available in this host composition'
    if (wsEventSeq !== null || scan.mutatingToolSeen || scan.shellSeen) {
      workspaceCaveat = true
      addIssue('WORKSPACE_CHANGE_SERVICE_UNAVAILABLE', { sourceEvent: 'workspace/changes', seq: wsEventSeq, turn: scan.turn })
    }
  } else if (wsStatus === 'no_event') {
    wsNote = 'no workspace/changes event for this turn was observed within the bounded wait'
    if (workspaceInfo?.lateWaitTimedOut === true) {
      // 只读 shell 回合可能永远没有 workspace/changes；只有已有输出/写工具/事件时才视为缺失。
      if (scan.mutatingToolSeen || artifacts.size > 0 || wsEventSeq !== null) {
        workspaceCaveat = true
        addIssue('WORKSPACE_CHANGE_LATE_EVENT_TIMEOUT', { turn: scan.turn })
      }
    } else if (scan.mutatingToolSeen) {
      workspaceCaveat = true
      addIssue('WORKSPACE_CHANGE_NOT_RECORDED', { turn: scan.turn })
    }
  } else if (wsStatus === 'not_applicable') {
    wsNote = null
  }

  // --- 5. verify size/hash only for safe resolved regular files --------------
  for (const [key, art] of [...artifacts.entries()]) {
    if (art.type !== 'file') continue
    try {
      const st = lstatSync(art.path)
      if (!st.isFile() || st.isSymbolicLink()) throw new Error('not a stable regular file')
      art.size = st.size
      if (st.size <= ARTIFACT_MAX_HASH_BYTES && st.size <= hashBudget.remaining) {
        try {
          const data = readBoundedFile(art.path, st.size)
          art.size = data.length
          art.sha256 = sha256Buffer(data)
          art.verification.sha256Verified = true
          art.verification.hashStatus = 'verified'
          hashBudget.remaining -= data.length
        } catch {
          art.verification.sha256Verified = false
          art.verification.hashStatus = 'read_failed'
          addIssue('ARTIFACT_HASH_FAILED', {
            sourceEvent: art.evidence[0]?.type, seq: art.evidence[0]?.seq, turn: scan.turn,
            workspacePath: art.workspaceRelativePath ?? undefined,
          })
        }
      } else {
        art.verification.sha256Verified = false
        art.verification.hashStatus = st.size > ARTIFACT_MAX_HASH_BYTES ? 'skipped_too_large' : 'skipped_budget'
      }
    } catch {
      artifacts.delete(key)
      addIssue('ARTIFACT_FILE_UNAVAILABLE', {
        sourceEvent: art.evidence[0]?.type, seq: art.evidence[0]?.seq, turn: scan.turn,
        workspacePath: art.workspaceRelativePath ?? undefined,
      })
    }
  }

  // --- 6. finalize, dedupe, sort, truncate -----------------------------------
  let effectiveReplySeq = Number.isInteger(replySeq) ? replySeq : null
  if (effectiveReplySeq === null) {
    for (const event of scan.assistantMessages) {
      if (textOf(event.data?.message?.content) !== '') effectiveReplySeq = Number(event.seq)
    }
  }

  const finalized = [...artifacts.values()]
    .map((art) => {
      art.evidence.sort((a, b) => evidencePriority(b.type) - evidencePriority(a.type) || Number(a.seq) - Number(b.seq) || Number(a.blockIndex ?? 0) - Number(b.blockIndex ?? 0))
      art.source = art.evidence[0] ?? null
      art.explicit = art.declaration === 'presented' || art.declaration === 'attachment'
      art.correlation = {
        sessionId: session.sessionId,
        requestId: typeof requestId === 'string' ? requestId : null,
        turn: scan.turn,
        userSeq: scan.userSeq,
        replySeq: effectiveReplySeq,
        turnStartSeq: scan.turnStartSeq,
        turnEndSeq: scan.turnEndSeq,
        baselineSeq: Number.isFinite(Number(baselineSeq)) ? Number(baselineSeq) : null,
      }
      return art
    })
    .sort((a, b) => {
      const pa = ARTIFACT_PRIORITY[a.declaration] ?? 0
      const pb = ARTIFACT_PRIORITY[b.declaration] ?? 0
      if (pa !== pb) return pb - pa
      const sa = Number(a.source?.seq ?? 0)
      const sb = Number(b.source?.seq ?? 0)
      if (sa !== sb) return sa - sb
      return String(a.name).localeCompare(String(b.name))
    })

  if (finalized.length > ARTIFACT_MAX_FILES) {
    artifactsTruncated = true
    addIssue('ARTIFACTS_TRUNCATED', { turn: scan.turn })
  }
  const kept = finalized.slice(0, ARTIFACT_MAX_FILES)

  const declared = kept.filter((a) => a.declaration === 'presented').length
  const attachmentReferences = kept.filter((a) => a.type === 'attachment-reference').length
  const toolOutput = kept.filter((a) => a.declaration === 'tool-output').length
  const changedOnly = kept.filter((a) => a.declaration === 'changed').length
  const explicit = kept.filter((a) => a.explicit === true).length

  const hasCaveat = issues.length > 0 || unsupported.length > 0 || workspaceCaveat || wsTruncated || artifactsTruncated || issuesTruncated || unsupportedTruncated
  let status
  if (kept.length > 0) status = hasCaveat ? 'partial' : 'available'
  else if (discovered > 0 || issues.length > 0 || unsupported.length > 0) status = 'unavailable'
  else status = 'none'

  const summary = emptyArtifactSummary(status, wsNote)
  summary.count = kept.length
  summary.discovered = discovered
  summary.declared = declared
  summary.attachmentReferences = attachmentReferences
  summary.toolOutput = toolOutput
  summary.changedOnly = changedOnly
  summary.explicit = explicit
  summary.workspaceChanges = {
    status: wsStatus,
    eventSeq: wsEventSeq,
    total: wsTotal,
    returned: wsReturned,
    truncated: wsTruncated,
    waitedMs: Number.isFinite(Number(workspaceInfo?.waitedMs)) ? Number(workspaceInfo.waitedMs) : 0,
    lateWaitTimedOut: workspaceInfo?.lateWaitTimedOut === true,
    serviceAvailable: workspaceInfo?.serviceAvailable === true,
    note: wsNote,
  }
  summary.unsupportedCount = unsupported.length
  summary.issueCount = issues.length
  summary.issuesTruncated = issuesTruncated
  summary.unsupportedTruncated = unsupportedTruncated
  summary.artifactsTruncated = artifactsTruncated
  summary.ignored = {
    userAttachmentBlocks: scan.userAttachmentBlocks,
    toolAttachmentBlocks: scan.toolAttachmentBlocks,
  }
  summary.scope = {
    workspaceAuthorized: roots.cwdAuthorized,
    workspaceRootsConfigured: roots.workspaceRoots.length,
    outputRootsConfigured: roots.outputRoots.length,
    inputRootsConfigured: roots.inputRoots.length,
  }

  return {
    artifactStatus: status,
    artifacts: kept,
    artifactSummary: summary,
    unsupportedContent: unsupported,
    artifactIssues: issues,
  }
}

/** 读取全部会话摘要（超时/失败显式分类为 504/502；不泄漏原始错误消息）。 */
async function listAll(controller) {
  let listed
  try {
    listed = await controller.list({}, AbortSignal.timeout(LIST_TIMEOUT_MS))
  } catch (error) {
    throw nativeReadError(error, {
      codeTimeout: 'NATIVE_LIST_TIMEOUT', codeFailed: 'NATIVE_LIST_FAILED',
      timeoutMs: LIST_TIMEOUT_MS, timeoutKind: 'list', stage: 'list',
      timeoutMessage: 'native session list timed out; no native mutation was attempted',
      failedMessage: 'native session list failed; no native mutation was attempted',
    })
  }
  const items = Array.isArray(listed?.items) ? listed.items : []
  return items.map(toSessionSummary).filter((s) => s.sessionId !== '')
}

/**
 * 精确目标解析：只接受完整 sessionId，或与某个会话标题完全相等。
 * 子串、大小写变体、模糊匹配一律不猜。
 */
function resolveExact(summaries, rawTarget) {
  const target = typeof rawTarget === 'string' ? rawTarget.trim() : ''
  if (target === '') {
    throw new BridgeError(400, 'TARGET_REQUIRED', 'target must be a non-empty exact session id or exact session title')
  }
  const byId = summaries.filter((s) => s.sessionId === target)
  const byTitle = summaries.filter((s) => s.title !== '' && s.title === target)

  if (byId.length === 1 && byTitle.length === 0) return { kind: 'id', session: byId[0] }
  if (byTitle.length === 1 && byId.length === 0) return { kind: 'title', session: byTitle[0] }
  if (byId.length === 1 && byTitle.length === 1 && byId[0].sessionId === byTitle[0].sessionId) {
    return { kind: 'id', session: byId[0] }
  }

  const candidates = []
  const seen = new Set()
  for (const s of [...byId, ...byTitle]) {
    if (seen.has(s.sessionId)) continue
    seen.add(s.sessionId)
    candidates.push({ sessionId: s.sessionId, title: s.title, cwd: s.cwd, running: s.running })
  }
  if (candidates.length > 1) {
    throw new BridgeError(409, 'AMBIGUOUS_TARGET', `target matches ${candidates.length} sessions; refusing to guess`, { candidates })
  }
  throw new BridgeError(404, 'TARGET_NOT_FOUND', `no session has this exact id or exact title: ${JSON.stringify(target)}`, {
    target,
    hint: 'call /v1/list with the exact title or full session id; substring matching is intentionally not supported',
  })
}

/** deny 名单（发布默认空；真实本地部署在独立 config 配置）；任何目标操作命中即拒绝。 */
function assertNotDenied(cfg, session) {
  const deniedById = cfg.denySessionIds.includes(session.sessionId)
  const deniedByTitle = session.title !== '' && cfg.denyTitles.includes(session.title)
  if (deniedById || deniedByTitle) {
    throw new BridgeError(403, 'TARGET_DENIED', 'target session is on the bridge deny list', {
      sessionId: session.sessionId,
      title: session.title,
    })
  }
}

/** 常量时间 token 比较（先哈希到等长，避免长度差异泄露）。 */
function tokenMatches(expectedToken, providedToken) {
  const a = createHash('sha256').update(expectedToken, 'utf8').digest()
  const b = createHash('sha256').update(providedToken, 'utf8').digest()
  return timingSafeEqual(a, b)
}

/** 小工具：等待 ms 毫秒。 */
function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

/** Race a native promise against a bound; timeout is reported as a stable BridgeError. */
function withTimeout(promise, ms, code) {
  let timer
  const timeout = new Promise((_, rejectPromise) => {
    timer = setTimeout(() => rejectPromise(new BridgeError(504, code, 'native operation timed out')), ms)
  })
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer))
}

function looksLikeImage(data, mediaType) {
  if (!Buffer.isBuffer(data)) return false
  if (mediaType === 'image/png') {
    return data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
      && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  }
  if (mediaType === 'image/jpeg') return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
  if (mediaType === 'image/gif') return data.length >= 6 && (data.subarray(0, 6).toString('ascii') === 'GIF87a' || data.subarray(0, 6).toString('ascii') === 'GIF89a')
  if (mediaType === 'image/webp') {
    return data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP'
  }
  return false
}

/** 构造错误体（对外只暴露稳定 code/message/无敏感 details）。 */
function errorBody(code, message, details) {
  const error = { code, message }
  if (details !== undefined) error.details = details
  return { ok: false, error }
}

/** 写 JSON 响应。 */
function sendJson(res, status, payload) {
  let body
  try {
    body = JSON.stringify(payload)
  } catch {
    body = '{"ok":false,"error":{"code":"SERIALIZE_FAILED","message":"response is not JSON-serializable"}}'
    status = 500
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

/** 有上限地读取请求体。 */
function readBody(req, max) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > max) {
        settled = true
        rejectPromise(new BridgeError(413, 'BODY_TOO_LARGE', `request body exceeds ${max} bytes`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolvePromise(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('aborted', () => {
      if (settled) return
      settled = true
      rejectPromise(new BridgeError(400, 'BAD_BODY', 'request aborted'))
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      rejectPromise(error)
    })
  })
}

/** 判断会话是否空闲：summary.running 为 false，且事件流最后回合边界不是 turn/start。 */
function isSessionIdle(session, events) {
  if (session.running === true) return false
  let boundary = null
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'turn/start' || event.type === 'turn/end') boundary = event.type
  }
  return boundary !== 'turn/start'
}

/**
 * 严格归属的回复等待：
 *   - 只认 user/message.data.source.rpcId === requestId 且 seq > baselineSeq 的 user 消息；
 *   - 不使用“正文完全相等”兜底；
 *   - 该 user 消息所在 turn（由最近的 turn/start 决定）内若出现其他 source.kind='user' 消息，
 *     直接返回 correlation_conflict，不把共享回合的回复冒充成本次请求的回复；
 *   - 只在该 turn 的 turn/end 且 reason.kind === 'completed' 时，取该 turn 内最后一条非空
 *     assistant/message 文本。
 */
/**
 * Map native turn/end reasons to user-visible terminal semantics without revealing hidden reasoning
 * or raw provider error text. Only committed public assistant text is carried as reply/partial.
 */
function turnEndOutcome(reason, candidateText, candidateSeq) {
  const kind = typeof reason?.kind === 'string' ? reason.kind : null
  const reply = candidateText ?? ''
  const replySeq = candidateSeq && candidateSeq > 0 ? candidateSeq : null
  const stopCause = kind === 'aborted' && typeof reason?.reason?.kind === 'string' ? reason.reason.kind : null
  const nativeErrorCode = kind === 'error' && typeof reason?.error?.code === 'string' ? reason.error.code : null
  const rawRetryAfter = Number(reason?.error?.retryAfterMs)
  const retryAfterMs = kind === 'error' && Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0 ? Math.min(Math.floor(rawRetryAfter), 60_000) : null
  const rateLimited = kind === 'error' && (nativeErrorCode === '429' || /rate.?limit|too many requests|quota|overloaded/i.test(nativeErrorCode ?? ''))
  const retryable = kind === 'error' && (reason?.error?.retryable === true || rateLimited)
  const status = kind === 'completed'
    ? (reply !== '' ? 'completed' : 'completed_no_text')
    : kind === 'aborted' ? 'aborted' : kind === 'error' ? 'failed' : kind === 'interrupted' ? 'interrupted' : 'ended'
  const final = FINAL_STATES.has(status)
  return {
    status,
    reply,
    replySeq,
    turnReasonKind: kind,
    stopped: status === 'aborted',
    stopCause,
    abortCause: stopCause,
    nativeErrorCode,
    retryable,
    retryAfterMs,
    rateLimited,
    errorCode: status === 'failed' ? (rateLimited ? 'NATIVE_RATE_LIMITED' : 'NATIVE_TURN_FAILED')
      : status === 'aborted' ? 'TURN_ABORTED'
        : status === 'interrupted' ? 'TURN_INTERRUPTED'
          : status === 'ended' ? 'TURN_ENDED' : null,
    final,
    finalAvailable: final,
    partial: !final && reply !== '',
  }
}

/** Extract only safe native error metadata; never expose raw provider messages/URLs/secrets. */
function nativeErrorDetails(error) {
  const data = error?.data !== null && typeof error?.data === 'object' ? error.data : {}
  const code = typeof error?.code === 'string' ? error.code : (typeof data.code === 'string' ? data.code : '')
  const reason = typeof data.reason === 'string' ? data.reason : (typeof error?.reason === 'string' ? error.reason : '')
  const httpStatus = Number(error?.status ?? error?.statusCode ?? data.status ?? data.statusCode)
  const status = Number.isFinite(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? Math.floor(httpStatus) : null
  const rawRetryAfter = Number(error?.retryAfterMs ?? data.retryAfterMs ?? error?.retryAfter ?? data.retryAfter)
  const retryAfterMs = Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0 ? Math.min(Math.floor(rawRetryAfter), 60_000) : null
  const rateLimited = status === 429 || /rate.?limit|too many requests|quota/i.test(`${code} ${reason}`)
  return { code, reason, status, retryAfterMs, rateLimited }
}

function outcomeFields(state, { reply = '', stopped = false, stopCause = null, abortCause = null, nativeErrorCode = null, retryable = false, retryAfterMs = null, errorCode = null } = {}) {
  const final = FINAL_STATES.has(state)
  const aborted = state === 'aborted'
  return {
    final,
    finalAvailable: final,
    partial: !final && reply !== '',
    stopped: aborted && stopped === true,
    stopCause: aborted ? (stopCause ?? null) : null,
    abortCause: aborted ? (abortCause ?? stopCause ?? null) : null,
    nativeErrorCode: nativeErrorCode ?? null,
    retryable: retryable === true,
    retryAfterMs: retryAfterMs ?? null,
    errorCode: errorCode ?? null,
  }
}

async function waitForReply(controller, sessionId, baselineSeq, requestId, timeoutMs, existingUserSeq) {
  const deadline = Date.now() + timeoutMs
  let userSeq = Number.isInteger(existingUserSeq) && existingUserSeq > baselineSeq ? existingUserSeq : undefined
  let reply = ''
  let replySeq = 0
  let turn = null
  let turnReasonKind = null
  let lastSeq = baselineSeq
  let pollError = null

  for (;;) {
    let events
    try {
      events = await inspectEvents(controller, sessionId)
    } catch (error) {
      pollError = error instanceof BridgeError ? error.code : (error?.code ?? error?.name ?? 'INSPECT_FAILED')
      events = undefined
    }

    if (events !== undefined) {
      const sorted = [...events].sort((a, b) => Number(a?.seq ?? 0) - Number(b?.seq ?? 0))
      lastSeq = lastSeqOf(sorted)

      if (userSeq === undefined) {
        for (const event of sorted) {
          if (event === null || typeof event !== 'object' || event.type !== 'user/message') continue
          const seq = Number(event.seq ?? 0)
          if (!Number.isFinite(seq) || seq <= baselineSeq) continue
          const rpc = event.data?.source?.rpcId
          if (typeof rpc === 'string' && rpc === requestId) {
            userSeq = seq
            break
          }
        }
      }

      if (userSeq !== undefined) {
        // 找 user 消息之前最近的 turn/start，确定所属 turn 与起点。
        let ourTurn = null
        let turnStartSeq = null
        for (const event of sorted) {
          const seq = Number(event?.seq ?? 0)
          if (!Number.isFinite(seq) || seq >= userSeq) continue
          if (event?.type === 'turn/start') {
            const t = Number(event?.data?.turn)
            if (Number.isFinite(t)) {
              ourTurn = t
              turnStartSeq = seq
            }
          }
        }
        turn = ourTurn

        // 同 turn 内、我们这条 user 消息之前是否已有其他真人 user 消息（排队批次共享回合）。
        let foreign = false
        if (ourTurn !== null && turnStartSeq !== null) {
          for (const event of sorted) {
            const seq = Number(event?.seq ?? 0)
            if (!Number.isFinite(seq) || seq <= turnStartSeq || seq >= userSeq) continue
            if (event?.type !== 'user/message') continue
            const rpc = event?.data?.source?.rpcId
            const kind = event?.data?.source?.kind
            if (rpc !== requestId && (kind === undefined || kind === 'user')) {
              foreign = true
              break
            }
          }
        }
        if (foreign) {
          return {
            status: 'correlation_conflict',
            reply: '',
            replySeq: null,
            userSeq,
            turnEnded: false,
            timedOut: false,
            lastSeq,
            pollError,
            turn,
            turnReasonKind: null,
            correlationConflict: 'foreign_user_message_in_same_turn',
          }
        }

        let candidateText = ''
        let candidateSeq = 0
        let ended = false
        let reasonKind = null

        for (const event of sorted) {
          if (event === null || typeof event !== 'object') continue
          const seq = Number(event.seq ?? 0)
          if (!Number.isFinite(seq) || seq <= userSeq) continue

          if (ourTurn !== null) {
            if (event.type === 'user/message') {
              const rpc = event?.data?.source?.rpcId
              const kind = event?.data?.source?.kind
              if (rpc !== requestId && (kind === undefined || kind === 'user')) {
                foreign = true
                break
              }
              continue
            }
            if (event.type === 'assistant/message') {
              const t = Number(event?.data?.turn)
              if (t === ourTurn) {
                const text = textOf(event.data?.message?.content)
                if (text !== '') {
                  candidateText = text
                  candidateSeq = seq
                }
              }
              continue
            }
            if (event.type === 'turn/end') {
              const t = Number(event?.data?.turn)
              if (t === ourTurn) {
                ended = true
                reasonKind = event?.data?.reason?.kind ?? null
                break
              }
              continue
            }
            continue
          }

          // 没有 turn/start 的退化事件流（只用于兼容）：以 userSeq 之后第一个 turn/end 为界，
          // 期间出现其他真人 user 消息即 fail closed。
          if (event.type === 'user/message') {
            const rpc = event?.data?.source?.rpcId
            const kind = event?.data?.source?.kind
            if (rpc !== requestId && (kind === undefined || kind === 'user')) {
              foreign = true
              break
            }
            continue
          }
          if (event.type === 'assistant/message') {
            const text = textOf(event.data?.message?.content)
            if (text !== '') {
              candidateText = text
              candidateSeq = seq
            }
            continue
          }
          if (event.type === 'turn/end') {
            ended = true
            reasonKind = event?.data?.reason?.kind ?? null
            break
          }
        }

        if (foreign) {
          return {
            status: 'correlation_conflict',
            reply: '',
            replySeq: null,
            userSeq,
            turnEnded: false,
            timedOut: false,
            lastSeq,
            pollError,
            turn,
            turnReasonKind: null,
            correlationConflict: 'foreign_user_message_in_same_turn',
          }
        }

        if (ended) {
          turnReasonKind = reasonKind
          let reasonObject = null
          for (const event of sorted) {
            if (event?.type === 'turn/end' && Number(event?.data?.turn) === ourTurn) { reasonObject = event?.data?.reason ?? null; break }
          }
          if (reasonKind === 'completed') {
            if (candidateText !== '') {
              reply = candidateText
              replySeq = candidateSeq
            }
            return {
              status: reply !== '' ? 'completed' : 'completed_no_text',
              reply,
              replySeq: replySeq === 0 ? null : replySeq,
              userSeq,
              turnEnded: true,
              timedOut: false,
              lastSeq,
              pollError,
              turn,
              turnReasonKind,
              correlationConflict: null,
              final: true,
              finalAvailable: true,
              partial: false,
              stopped: false,
              stopCause: null,
              abortCause: null,
              nativeErrorCode: null,
              retryable: false,
              retryAfterMs: null,
              errorCode: null,
            }
          }
          // Non-completed turn end (aborted/error/interrupted/max-tokens/unknown): never report completion.
          // Preserve committed public partial assistant text, but mark it non-final.
          const outcome = turnEndOutcome(reasonObject, candidateText, candidateSeq)
          return {
            ...outcome,
            userSeq,
            turnEnded: true,
            timedOut: false,
            lastSeq,
            pollError,
            turn,
            correlationConflict: null,
          }
        }

        // 还没结束：保留已见到的该 turn 内 assistant 文本，仅作为 timeout 的部分结果。
        reply = candidateText
        replySeq = candidateSeq
      }
    }

    if (Date.now() >= deadline) {
      return {
        status: 'timeout',
        reply,
        replySeq: replySeq === 0 ? null : replySeq,
        userSeq: userSeq ?? null,
        turnEnded: false,
        timedOut: true,
        lastSeq,
        pollError,
        turn,
        turnReasonKind: null,
        correlationConflict: null,
        final: false,
        finalAvailable: false,
        partial: reply !== '',
        stopped: false,
        stopCause: null,
        abortCause: null,
        nativeErrorCode: null,
        retryable: false,
        retryAfterMs: null,
        errorCode: null,
      }
    }
    await sleep(POLL_INTERVAL_MS)
  }
}

/** 从事件流里按 record.replySeq 重新读取回复正文（持久化状态不存正文）。 */
async function reconstructReply(controller, record) {
  if (record?.replySeq === null || record?.replySeq === undefined) return ''
  try {
    const events = await inspectEvents(controller, record.sessionId)
    for (const event of events) {
      if (event?.type === 'assistant/message' && Number(event?.seq ?? -1) === Number(record.replySeq)) {
        return textOf(event?.data?.message?.content)
      }
    }
  } catch {
    /* 读取失败时返回空串，由调用方标明 replyAvailable=false */
  }
  return ''
}

/** 只保留最小安全字段的请求记录（不存消息正文/标题/原始错误消息）。 */
function normalizeRecord(input) {
  const n = Number.isFinite(Number(input?.baselineSeq)) ? Number(input.baselineSeq) : 0
  const intOrNull = (v) => (Number.isInteger(v) ? v : null)
  return {
    requestId: String(input?.requestId ?? ''),
    sessionId: String(input?.sessionId ?? ''),
    targetHash: typeof input?.targetHash === 'string' ? input.targetHash : '',
    textHash: typeof input?.textHash === 'string' ? input.textHash : '',
    inputHash: typeof input?.inputHash === 'string' ? input.inputHash : '',
    textLength: Number.isFinite(Number(input?.textLength)) ? Number(input.textLength) : 0,
    state: typeof input?.state === 'string' ? input.state : 'uncertain',
    baselineSeq: n,
    userSeq: intOrNull(input?.userSeq),
    replySeq: intOrNull(input?.replySeq),
    turn: intOrNull(input?.turn),
    turnReasonKind: typeof input?.turnReasonKind === 'string' ? input.turnReasonKind : null,
    lastSeq: Number.isFinite(Number(input?.lastSeq)) ? Number(input.lastSeq) : null,
    timedOut: input?.timedOut === true,
    errorCode: typeof input?.errorCode === 'string' ? input.errorCode : null,
    deliveryMode: ['send', 'queue', 'steer'].includes(input?.deliveryMode) ? input.deliveryMode : 'send',
    inReplyTo: typeof input?.inReplyTo === 'string' ? input.inReplyTo : null,
    stopped: input?.stopped === true,
    stopCause: typeof input?.stopCause === 'string' ? input.stopCause : null,
    abortCause: typeof input?.abortCause === 'string' ? input.abortCause : null,
    nativeErrorCode: typeof input?.nativeErrorCode === 'string' ? input.nativeErrorCode : null,
    retryable: input?.retryable === true,
    retryAfterMs: Number.isFinite(Number(input?.retryAfterMs)) ? Number(input.retryAfterMs) : null,
    createdAt: typeof input?.createdAt === 'string' ? input.createdAt : nowIso(),
    updatedAt: typeof input?.updatedAt === 'string' ? input.updatedAt : nowIso(),
    settledAt: typeof input?.settledAt === 'string' ? input.settledAt : null,
  }
}

/** 持久化请求幂等状态（有界增长；损坏时 fail closed）。 */
function createRequestStore(state) {
  const file = join(state.cfg.dataDir, REQUEST_STORE_FILE)
  const records = new Map()
  let corrupt = false

  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== REQUEST_STORE_VERSION || parsed?.requests === null || typeof parsed?.requests !== 'object' || Array.isArray(parsed.requests)) {
        throw new Error('bad schema')
      }
      for (const [id, raw] of Object.entries(parsed.requests)) {
        const record = normalizeRecord(raw)
        if (record.requestId !== id || !REQUEST_ID_RE.test(record.requestId) || !KNOWN_STATES.has(record.state)) {
          throw new Error('bad record')
        }
        records.set(id, record)
      }
    } catch (error) {
      corrupt = true
      records.clear()
      audit(state, { action: 'request_store', outcome: 'corrupt_fail_closed', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }

  function prune() {
    const now = Date.now()
    for (const [id, record] of [...records.entries()]) {
      if (!TERMINAL_STATES.has(record.state)) continue
      const updated = Date.parse(record.updatedAt)
      if (Number.isFinite(updated) && now - updated > SETTLED_TTL_MS) records.delete(id)
    }
    // No fixed count cap: only settled records older than the retention TTL are pruned.
    // This keeps requestId idempotency durable for unlimited logical tasks/batches.
  }

  function persist() {
    if (corrupt) throw new BridgeError(503, 'REQUEST_STORE_UNAVAILABLE', 'request idempotency store is corrupt; refusing to send')
    prune()
    const requests = {}
    for (const [id, record] of records.entries()) requests[id] = normalizeRecord(record)
    try {
      atomicWriteJson(file, { version: REQUEST_STORE_VERSION, requests })
    } catch (error) {
      throw new BridgeError(503, 'REQUEST_STORE_UNAVAILABLE', `cannot persist request state: ${error?.code ?? 'write_failed'}`)
    }
  }

  return {
    get corrupt() { return corrupt },
    get count() { return records.size },
    get(id) { return records.get(id) },
    all() { return [...records.values()].map((record) => normalizeRecord(record)) },
    put(record) { records.set(record.requestId, normalizeRecord(record)) },
    delete(id) { records.delete(id) },
    persist,
  }
}

/** Stable session-id shape for bridge-generated intended IDs and owner confirmations. */
function normalizeCreateSessionIdValue(value) {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id === '' || id.length > 200 || !CREATE_SESSION_ID_RE.test(id) || id.includes('..') || id.includes('/') || id.includes('\\')) return null
  return id
}

function isoSafe(value) {
  if (typeof value !== 'string' || value === '') return null
  return Number.isFinite(Date.parse(value)) ? value : null
}

function normalizeCreateWarnings(input) {
  if (!Array.isArray(input)) return []
  const out = []
  for (const item of input) {
    if (typeof item === 'string' && CREATE_WARNING_CODES.has(item) && !out.includes(item)) out.push(item)
  }
  return out.slice(0, 20)
}

/** Safe pre-create baseline snapshot: IDs/counts/hashes only, never title/body text. */
function normalizeCreateBaseline(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : null
  if (cwd === null) return null
  const ids = (value, cap) => (Array.isArray(value)
    ? [...new Set(value.filter((item) => typeof item === 'string' && item !== '' && item.length <= 200))].slice(0, cap)
    : [])
  return {
    capturedAt: isoSafe(input.capturedAt) ?? nowIso(),
    ok: input.ok === true,
    listCount: Number.isInteger(input.listCount) && input.listCount >= 0 ? input.listCount : 0,
    cwd,
    cwdSessionIds: ids(input.cwdSessionIds, CREATE_BASELINE_ID_CAP),
    cwdOverflow: input.cwdOverflow === true,
    cwdTitleMatchIds: ids(input.cwdTitleMatchIds, CREATE_BASELINE_TITLE_CAP),
    workspaceId: typeof input.workspaceId === 'string' && input.workspaceId !== '' ? input.workspaceId.slice(0, 200) : null,
    workspaceSessionIds: ids(input.workspaceSessionIds, CREATE_BASELINE_ID_CAP),
    intendedSessionIdPresent: input.intendedSessionIdPresent === true,
  }
}

function normalizeCreateReconciliation(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const verdict = typeof input.verdict === 'string' && CREATE_RECONCILIATION_VERDICTS.has(input.verdict) ? input.verdict : null
  if (verdict === null) return null
  const boolOrNull = (value) => (value === true ? true : value === false ? false : null)
  const ev = input.evidence !== null && typeof input.evidence === 'object' && !Array.isArray(input.evidence) ? input.evidence : {}
  const candidateIds = Array.isArray(input.candidateSessionIds)
    ? [...new Set(input.candidateSessionIds.filter((item) => typeof item === 'string' && item !== '' && item.length <= 200))].slice(0, CREATE_CANDIDATE_OUTPUT_CAP)
    : undefined
  const candidateCount = Number.isInteger(input.candidateCount) && input.candidateCount >= 0 ? input.candidateCount : (candidateIds?.length ?? 0)
  return {
    verdict,
    at: isoSafe(input.at) ?? nowIso(),
    sessionId: typeof input.sessionId === 'string' && input.sessionId !== '' ? input.sessionId.slice(0, 200) : null,
    candidateCount,
    ...(candidateIds !== undefined && candidateIds.length > 0 ? { candidateSessionIds: candidateIds } : {}),
    evidence: {
      cwdOk: boolOrNull(ev.cwdOk),
      createdAtOk: boolOrNull(ev.createdAtOk),
      titleOk: boolOrNull(ev.titleOk),
      presetOk: boolOrNull(ev.presetOk),
      workspaceOk: boolOrNull(ev.workspaceOk),
      baselineDiffOk: boolOrNull(ev.baselineDiffOk),
      ordinaryOk: boolOrNull(ev.ordinaryOk),
      unique: boolOrNull(ev.unique),
    },
    confirmedByOwner: input.confirmedByOwner === true,
    requiresOwnerConfirmation: input.requiresOwnerConfirmation === true,
  }
}

/** Minimal persisted create record (no prompt/title/document content). */
function normalizeCreateRecord(input) {
  const state = typeof input?.state === 'string' && CREATE_STATES.has(input.state) ? input.state : 'uncertain'
  const strOrNull = (value, max = 120) => (typeof value === 'string' && value !== '' ? value.slice(0, max) : null)
  const hex64 = (value) => (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null)
  const phaseOf = (value, set) => (typeof value === 'string' && set.has(value) ? value : null)
  return {
    requestId: String(input?.requestId ?? ''),
    payloadHash: typeof input?.payloadHash === 'string' ? input.payloadHash : '',
    state,
    sessionId: typeof input?.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : null,
    cwd: typeof input?.cwd === 'string' && input.cwd !== '' ? input.cwd : null,
    workspaceId: typeof input?.workspaceId === 'string' && input.workspaceId !== '' ? input.workspaceId : null,
    agentPreset: typeof input?.agentPreset === 'string' && input.agentPreset !== '' ? input.agentPreset : null,
    modelRequested: normalizeModelSelectionValue(input?.modelRequested),
    modelResolved: normalizeModelSelectionValue(input?.modelResolved),
    modelDefaultSource: ['task', 'plugin', 'native'].includes(input?.modelDefaultSource) ? input.modelDefaultSource : null,
    titleHash: typeof input?.titleHash === 'string' ? input.titleHash : '',
    errorCode: typeof input?.errorCode === 'string' ? input.errorCode : null,
    createdAt: typeof input?.createdAt === 'string' ? input.createdAt : nowIso(),
    updatedAt: typeof input?.updatedAt === 'string' ? input.updatedAt : nowIso(),
    settledAt: typeof input?.settledAt === 'string' ? input.settledAt : null,
    // Additive 0.8 reconciliation fields (old plugins normalize these away; v1/state set unchanged).
    sessionScopeId: typeof input?.sessionScopeId === 'string' ? input.sessionScopeId : null,
    intendedSessionId: normalizeCreateSessionIdValue(input?.intendedSessionId),
    nativeCreateAttempts: Number.isInteger(input?.nativeCreateAttempts) ? Math.min(Math.max(input.nativeCreateAttempts, 0), CREATE_MAX_NATIVE_ATTEMPTS) : 0,
    nativeCreateStartedAt: isoSafe(input?.nativeCreateStartedAt),
    nativeCreateLastStartedAt: isoSafe(input?.nativeCreateLastStartedAt),
    createCommittedAt: isoSafe(input?.createCommittedAt),
    createPhase: phaseOf(input?.createPhase, CREATE_PHASES),
    baseline: normalizeCreateBaseline(input?.baseline),
    titlePhase: phaseOf(input?.titlePhase, CREATE_TITLE_PHASES),
    titleAppliedAt: isoSafe(input?.titleAppliedAt),
    effectiveTitleHash: hex64(input?.effectiveTitleHash),
    titleErrorCode: strOrNull(input?.titleErrorCode),
    modelPhase: phaseOf(input?.modelPhase, CREATE_MODEL_PHASES),
    modelSelectionStartedAt: isoSafe(input?.modelSelectionStartedAt),
    modelSelectionSettledAt: isoSafe(input?.modelSelectionSettledAt),
    modelErrorCode: strOrNull(input?.modelErrorCode),
    workspacePhase: phaseOf(input?.workspacePhase, CREATE_WORKSPACE_PHASES),
    workspaceAttachedAt: isoSafe(input?.workspaceAttachedAt),
    workspaceErrorCode: strOrNull(input?.workspaceErrorCode),
    warnings: normalizeCreateWarnings(input?.warnings),
    reconciliation: normalizeCreateReconciliation(input?.reconciliation),
  }
}

/** Durable at-most-once create-request store; corrupt state fails closed for create. */
function createCreateStore(state) {
  const file = join(state.cfg.dataDir, CREATE_STORE_FILE)
  const records = new Map()
  const authorized = new Set()
  function indexScope() {
    authorized.clear()
    if (!state.cfg.sessionScopeId) return
    for (const record of records.values()) {
      if (record.sessionScopeId === state.cfg.sessionScopeId && record.state === 'created'
          && record.sessionId && record.intendedSessionId === record.sessionId) authorized.add(record.sessionId)
    }
  }
  let corrupt = false

  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== CREATE_STORE_VERSION || parsed?.requests === null || typeof parsed?.requests !== 'object' || Array.isArray(parsed.requests)) {
        throw new Error('bad schema')
      }
      for (const [id, raw] of Object.entries(parsed.requests)) {
        const record = normalizeCreateRecord(raw)
        if (record.requestId !== id || !REQUEST_ID_RE.test(record.requestId) || !CREATE_STATES.has(record.state)) {
          throw new Error('bad record')
        }
        records.set(id, record)
      }
    } catch (error) {
      corrupt = true
      records.clear()
      audit(state, { action: 'create_store', outcome: 'corrupt_fail_closed', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }
  indexScope()

  function prune() {
    const now = Date.now()
    for (const [id, record] of [...records.entries()]) {
      // Scoped create receipts grant access across restarts, beyond the ordinary replay TTL.
      if (record.state === 'pending_create' || (record.state === 'created' && record.sessionScopeId)) continue
      const updated = Date.parse(record.updatedAt)
      if (Number.isFinite(updated) && now - updated > SETTLED_TTL_MS) records.delete(id)
    }
    // No fixed count cap; only settled records older than the retention TTL are pruned.
  }

  function persist() {
    if (corrupt) throw new BridgeError(503, 'CREATE_STORE_UNAVAILABLE', 'create-request store is corrupt; failing closed')
    prune()
    const requests = {}
    for (const [id, record] of records.entries()) requests[id] = normalizeCreateRecord(record)
    try {
      atomicWriteJson(file, { version: CREATE_STORE_VERSION, requests })
      indexScope()
    } catch (error) {
      throw new BridgeError(503, 'CREATE_STORE_UNAVAILABLE', `cannot persist create state: ${error?.code ?? 'write_failed'}`)
    }
  }

  return {
    get corrupt() { return corrupt },
    get count() { return records.size },
    get(id) { return records.get(id) },
    all() { return [...records.values()].map((record) => normalizeCreateRecord(record)) },
    authorizes(id) { return !corrupt && authorized.has(id) },
    put(record) { records.set(record.requestId, normalizeCreateRecord(record)) },
    delete(id) { records.delete(id) },
    persist,
  }
}

/** Text length only; used for sanitized queue/status metadata (never returns message content). */
function messageTextLength(message) {
  let n = 0
  if (Array.isArray(message?.content)) {
    for (const block of message.content) {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') n += block.text.length
    }
  }
  return n
}

/** Stable bridge requestId carried by a native user message, if present (never message content). */
function messageRequestId(message) {
  const source = message?.source
  return source?.kind === 'user' && typeof source.rpcId === 'string' && source.rpcId !== '' ? source.rpcId : null
}

/**
 * Fold durable session events into the native inbox state (agent/inbox/spliced), turn boundaries,
 * and per-message lifecycle facts. Read-only; returns IDs/seqs/flags and text lengths only.
 * Event shapes are native DSH 0.2.0-rc.2 (see docs/NATIVE-CONTROL-EVIDENCE.md).
 */
function analyzeControlEvents(events) {
  const turns = new Map()
  let currentTurn = null
  let lastSeq = -1
  const inbox = { 'next-turn': [], 'next-step': [] }
  const states = new Map()
  const byRequestId = new Map()

  function getState(message) {
    let st = states.get(message.id)
    if (st === undefined) {
      st = {
        messageId: message.id,
        requestId: messageRequestId(message),
        sourceKind: typeof message.source?.kind === 'string' ? message.source.kind : null,
        textLength: messageTextLength(message),
        insertions: [],
        removals: [],
        pending: false,
        pendingTarget: null,
        pendingSeq: null,
        pendingIndex: null,
        claimedSeq: null,
        claimedTurn: null,
        claimedTarget: null,
        canceledSeq: null,
        canceledTarget: null,
        deliveredSeq: null,
        deliveredTurn: null,
        deliveryTarget: null,
        lastTarget: null,
      }
      states.set(message.id, st)
      if (st.requestId !== null) byRequestId.set(st.requestId, st)
    }
    return st
  }

  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    const seq = Number(event.seq)
    const safeSeq = Number.isFinite(seq) ? seq : 0
    if (safeSeq > lastSeq) lastSeq = safeSeq
    if (event.type === 'turn/start') {
      const turn = Number(event.data?.turn)
      if (!Number.isFinite(turn)) continue
      currentTurn = { turn, startSeq: safeSeq, endSeq: null, reasonKind: null, step: 0, userRequestIds: [], userMessageIds: [] }
      turns.set(turn, currentTurn)
      continue
    }
    if (event.type === 'turn/end') {
      const turn = Number(event.data?.turn)
      const reasonKind = event.data?.reason?.kind
      const record = turns.get(turn)
      if (record !== undefined) {
        record.endSeq = safeSeq
        record.reasonKind = typeof reasonKind === 'string' ? reasonKind : (reasonKind === undefined ? null : String(reasonKind))
      }
      if (currentTurn !== null && currentTurn.turn === turn) currentTurn = null
      continue
    }
    if (event.type === 'step/start') {
      const step = Number(event.data?.step)
      if (currentTurn !== null && Number.isFinite(step)) currentTurn.step = Math.max(currentTurn.step, step)
      continue
    }
    if (event.type === 'agent/inbox/spliced') {
      const data = event.data ?? {}
      const target = data.target
      if (target !== 'next-turn' && target !== 'next-step') continue
      const arr = inbox[target]
      const startRaw = Number(data.start)
      const start = Number.isFinite(startRaw) ? Math.max(0, Math.min(Math.trunc(startRaw), arr.length)) : arr.length
      const removedRaw = Number(data.removedCount ?? 0)
      const removedCount = Number.isFinite(removedRaw) ? Math.max(0, Math.min(Math.trunc(removedRaw), arr.length - start)) : 0
      const insertedRaw = Array.isArray(data.inserted) ? data.inserted : []
      const inserted = insertedRaw.filter((message) => message !== null && typeof message === 'object' && typeof message.id === 'string')
      const removed = arr.splice(start, removedCount, ...inserted)
      const outcome = data.outcome === 'canceled' ? 'canceled' : 'claimed'
      for (const message of removed) {
        const st = getState(message)
        st.pending = false
        st.pendingTarget = null
        st.pendingSeq = null
        st.pendingIndex = null
        st.removals.push({ seq: safeSeq, target, outcome })
        if (outcome === 'canceled') {
          st.canceledSeq = safeSeq
          st.canceledTarget = target
        } else {
          st.claimedSeq = safeSeq
          st.claimedTurn = currentTurn === null ? null : currentTurn.turn
          st.claimedTarget = target
          st.lastTarget = target
        }
      }
      for (let i = 0; i < inserted.length; i += 1) {
        const message = inserted[i]
        const st = getState(message)
        st.insertions.push({ seq: safeSeq, target, index: start + i })
        st.pending = true
        st.pendingTarget = target
        st.pendingSeq = safeSeq
        st.pendingIndex = start + i
        st.lastTarget = target
      }
      continue
    }
    if (event.type === 'user/message') {
      const message = event.data ?? {}
      if (typeof message.id !== 'string') continue
      const st = getState(message)
      if (st.deliveredSeq === null) {
        st.deliveredSeq = safeSeq
        st.deliveredTurn = currentTurn === null ? null : currentTurn.turn
        st.deliveryTarget = st.claimedTarget ?? st.lastTarget
        st.deliveredSourceKind = typeof message.source?.kind === 'string' ? message.source.kind : null
        if (st.claimedSeq === null) {
          // Message was logged without an observed inbox claim (e.g., seed/legacy); treat as delivered, not queued.
          st.claimedSeq = safeSeq
          st.claimedTurn = st.deliveredTurn
          st.claimedTarget = st.deliveryTarget
        }
      }
      if (currentTurn !== null) {
        if (st.requestId !== null && !currentTurn.userRequestIds.includes(st.requestId)) currentTurn.userRequestIds.push(st.requestId)
        if (!currentTurn.userMessageIds.includes(st.messageId)) currentTurn.userMessageIds.push(st.messageId)
      }
    }
  }

  return { turns, states, byRequestId, inbox, activeTurn: currentTurn, lastSeq }
}

/** Minimal persisted runtime-control operation record (no message text/title/reply). */
function normalizeControlRecord(input) {
  const action = typeof input?.action === 'string' && CONTROL_ACTIONS.has(input.action) ? input.action : 'queue'
  const state = typeof input?.state === 'string' && CONTROL_STATES.has(input.state) ? input.state : 'uncertain'
  const nativeAccepted = input?.nativeAccepted === true ? true : input?.nativeAccepted === false ? false : null
  const intOrNull = (value, min = 0) => (Number.isInteger(value) && value >= min ? value : null)
  const strOrNull = (value) => (typeof value === 'string' && value !== '' ? value : null)
  return {
    requestId: String(input?.requestId ?? ''),
    action,
    sessionId: String(input?.sessionId ?? ''),
    payloadHash: typeof input?.payloadHash === 'string' ? input.payloadHash : '',
    state,
    nativeAccepted,
    nativeMessageId: strOrNull(input?.nativeMessageId),
    nativeTarget: input?.nativeTarget === 'next-step' || input?.nativeTarget === 'next-turn' ? input.nativeTarget : null,
    expectedTurn: intOrNull(input?.expectedTurn, 1),
    expectedRequestId: strOrNull(input?.expectedRequestId),
    targetRequestId: strOrNull(input?.targetRequestId),
    afterStopRequestId: strOrNull(input?.afterStopRequestId),
    nativeTurn: intOrNull(input?.nativeTurn, 0),
    turnEndReason: strOrNull(input?.turnEndReason),
    errorCode: strOrNull(input?.errorCode),
    acceptedSeq: intOrNull(input?.acceptedSeq, 0),
    createdAt: typeof input?.createdAt === 'string' ? input.createdAt : nowIso(),
    updatedAt: typeof input?.updatedAt === 'string' ? input.updatedAt : nowIso(),
    settledAt: typeof input?.settledAt === 'string' ? input.settledAt : null,
  }
}

/** Durable runtime-control operation store; corrupt state fails closed for control. */
function createControlStore(state) {
  const file = join(state.cfg.dataDir, CONTROL_STORE_FILE)
  const records = new Map()
  let corrupt = false

  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== CONTROL_STORE_VERSION || parsed?.operations === null || typeof parsed?.operations !== 'object' || Array.isArray(parsed.operations)) {
        throw new Error('bad schema')
      }
      for (const [id, raw] of Object.entries(parsed.operations)) {
        const record = normalizeControlRecord(raw)
        if (record.requestId !== id || !REQUEST_ID_RE.test(record.requestId) || record.sessionId === '' || !CONTROL_STATES.has(record.state)) {
          throw new Error('bad record')
        }
        records.set(id, record)
      }
    } catch (error) {
      corrupt = true
      records.clear()
      audit(state, { action: 'control_store', outcome: 'corrupt_fail_closed', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }

  function prune() {
    const now = Date.now()
    for (const [id, record] of [...records.entries()]) {
      if (CONTROL_UNRESOLVED_STATES.has(record.state)) continue
      const updated = Date.parse(record.updatedAt)
      if (Number.isFinite(updated) && now - updated > SETTLED_TTL_MS) records.delete(id)
    }
    // No fixed count cap; only settled records older than the retention TTL are pruned.
  }

  function persist() {
    if (corrupt) throw new BridgeError(503, 'CONTROL_STORE_UNAVAILABLE', 'control-operation store is corrupt; failing closed')
    prune()
    const operations = {}
    for (const [id, record] of records.entries()) operations[id] = normalizeControlRecord(record)
    try {
      atomicWriteJson(file, { version: CONTROL_STORE_VERSION, operations })
    } catch (error) {
      throw new BridgeError(503, 'CONTROL_STORE_UNAVAILABLE', `cannot persist control state: ${error?.code ?? 'write_failed'}`)
    }
  }

  return {
    get corrupt() { return corrupt },
    get count() { return records.size },
    get(id) { return records.get(id) },
    all() { return [...records.values()].map((record) => normalizeControlRecord(record)) },
    put(record) { records.set(record.requestId, normalizeControlRecord(record)) },
    delete(id) { records.delete(id) },
    persist,
  }
}

/** Whitelisted, non-sensitive error-detail subset safe to retain for final same-requestId refusals. */
const ADMISSION_ERROR_DETAIL_KEYS = new Set([
  'expectedTurn', 'activeTurn', 'expectedRequestId', 'targetRequestId', 'sessionId',
  'observedState', 'archived', 'reason', 'stopState', 'resolvedSessionId',
])

function sanitizeAdmissionErrorDetails(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const out = {}
  for (const [key, value] of Object.entries(input)) {
    if (!ADMISSION_ERROR_DETAIL_KEYS.has(key)) continue
    if (typeof value === 'string') {
      if (value !== '' && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value)) out[key] = value
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value
    } else if (typeof value === 'boolean') {
      out[key] = value
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * Minimal persisted pre-admission/operation intent record (no message text, title, target string or raw error).
 * `intentHash` is '' only for a fallback record synthesized from a legacy 0.7 control record right before a
 * guarded native cancel; `targetHash` is sha256 of the trimmed raw target.
 */
function normalizeControlAdmissionRecord(input) {
  const action = typeof input?.action === 'string' && CONTROL_ACTIONS.has(input.action) ? input.action : 'queue'
  const state = typeof input?.state === 'string' && CONTROL_ADMISSION_STATES.has(input.state) ? input.state : 'unadmitted'
  const stage = typeof input?.stage === 'string' && CONTROL_ADMISSION_STAGES.has(input.stage) ? input.stage : null
  const intOrNull = (value, min = 0) => (Number.isInteger(value) && value >= min ? value : null)
  const strOrNull = (value) => (typeof value === 'string' && value !== '' ? value : null)
  const boolOrNull = (value) => (value === true ? true : value === false ? false : null)
  const errorClass = typeof input?.errorClass === 'string' && CONTROL_ADMISSION_ERROR_CLASSES.has(input.errorClass) ? input.errorClass : null
  const rawAttempts = Number.isInteger(input?.attempts) ? Math.min(Math.max(input.attempts, 0), CONTROL_ADMISSION_MAX_ATTEMPTS) : 0
  return {
    requestId: String(input?.requestId ?? ''),
    action,
    intentHash: typeof input?.intentHash === 'string' ? input.intentHash : '',
    targetHash: strOrNull(input?.targetHash),
    payloadHash: strOrNull(input?.payloadHash),
    sessionId: strOrNull(input?.sessionId),
    sessionCwd: strOrNull(input?.sessionCwd),
    origin: strOrNull(input?.origin),
    expectedTurn: intOrNull(input?.expectedTurn, 1),
    expectedRequestId: strOrNull(input?.expectedRequestId),
    targetRequestId: strOrNull(input?.targetRequestId),
    afterStopRequestId: strOrNull(input?.afterStopRequestId),
    state,
    stage,
    attempts: rawAttempts,
    maxAttempts: CONTROL_ADMISSION_MAX_ATTEMPTS,
    serverBusy: input?.serverBusy === true,
    retryable: input?.retryable === true,
    errorCode: strOrNull(input?.errorCode),
    errorClass,
    errorStatus: Number.isInteger(input?.errorStatus) && input.errorStatus >= 400 && input.errorStatus <= 599 ? input.errorStatus : null,
    errorDetails: sanitizeAdmissionErrorDetails(input?.errorDetails),
    final: input?.final === true,
    nativeMutationAttempted: input?.nativeMutationAttempted === true,
    nativeCancelCalled: input?.nativeCancelCalled === true,
    nativeAccepted: boolOrNull(input?.nativeAccepted),
    createdAt: typeof input?.createdAt === 'string' ? input.createdAt : nowIso(),
    updatedAt: typeof input?.updatedAt === 'string' ? input.updatedAt : nowIso(),
  }
}

/**
 * Durable admission/intent store for runtime control. Separate from control-operations.json so the
 * 0.7 control store keeps its exact schema/state set on upgrade/downgrade. Corrupt state fails closed
 * for control/control-status; it is never overwritten.
 */
function createControlAdmissionStore(state, { controlRecordFor } = {}) {
  const file = join(state.cfg.dataDir, CONTROL_ADMISSION_STORE_FILE)
  const records = new Map()
  let corrupt = false
  const hex64 = /^[0-9a-f]{64}$/

  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== CONTROL_ADMISSION_STORE_VERSION || parsed?.admissions === null || typeof parsed?.admissions !== 'object' || Array.isArray(parsed.admissions)) {
        throw new Error('bad schema')
      }
      for (const [id, raw] of Object.entries(parsed.admissions)) {
        const record = normalizeControlAdmissionRecord(raw)
        const validSession = record.sessionId === null || (record.sessionId !== '' && record.sessionId.length <= 200)
        if (record.requestId !== id || !REQUEST_ID_RE.test(record.requestId) || !CONTROL_ADMISSION_STATES.has(record.state)
          || (record.intentHash !== '' && !hex64.test(record.intentHash)) || (record.payloadHash !== null && !hex64.test(record.payloadHash))
          || record.attempts < 1 || !validSession) {
          throw new Error('bad record')
        }
        if (record.state === 'admitted' && (record.sessionId === null || record.payloadHash === null)) throw new Error('bad admitted record')
        records.set(id, record)
      }
    } catch (error) {
      corrupt = true
      records.clear()
      audit(state, { action: 'control_admission_store', outcome: 'corrupt_fail_closed', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }

  function prune() {
    const now = Date.now()
    for (const [id, record] of [...records.entries()]) {
      const control = typeof controlRecordFor === 'function' ? controlRecordFor(id) : undefined
      if (control !== undefined) {
        // Never drop the recovery marker while the linked control record is unresolved (e.g. stop_uncertain).
        if (CONTROL_UNRESOLVED_STATES.has(control.state)) continue
        const controlUpdated = Date.parse(control.updatedAt)
        if (Number.isFinite(controlUpdated) && now - controlUpdated > SETTLED_TTL_MS) records.delete(id)
        continue
      }
      const updated = Date.parse(record.updatedAt)
      if (Number.isFinite(updated) && now - updated > SETTLED_TTL_MS) records.delete(id)
    }
  }

  function persist() {
    if (corrupt) throw new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'control admission store is corrupt; failing closed')
    prune()
    const admissions = {}
    for (const [id, record] of records.entries()) admissions[id] = normalizeControlAdmissionRecord(record)
    try {
      atomicWriteJson(file, { version: CONTROL_ADMISSION_STORE_VERSION, admissions })
    } catch (error) {
      throw new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'cannot persist control admission state')
    }
  }

  return {
    get corrupt() { return corrupt },
    get count() { return records.size },
    get(id) { return records.get(id) },
    all() { return [...records.values()].map((record) => normalizeControlAdmissionRecord(record)) },
    put(record) { records.set(record.requestId, normalizeControlAdmissionRecord(record)) },
    delete(id) { records.delete(id) },
    persist,
  }
}

// ---------------------------------------------------------------------------
// Model selection helpers + durable model-selection operation store
// ---------------------------------------------------------------------------
const MODEL_PROVIDER_RE = /^[A-Za-z0-9._:/@+\-]{1,100}$/
const MODEL_ID_RE = /^[A-Za-z0-9._:/@+\-]{1,200}$/
const MODEL_EFFORT_RE = /^[A-Za-z0-9._\-]{1,40}$/

/** Normalize a stored selection without throwing; null = unusable/absent. */
function normalizeModelSelectionValue(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const provider = typeof input.provider === 'string' ? input.provider.trim() : ''
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (!MODEL_PROVIDER_RE.test(provider) || !MODEL_ID_RE.test(model)) return null
  const out = { provider, model }
  if (input.reasoningEffort !== undefined && input.reasoningEffort !== null) {
    const effort = typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim() : ''
    if (!MODEL_EFFORT_RE.test(effort)) return null
    out.reasoningEffort = effort
  }
  return out
}

/** Strict API parser: undefined/null -> undefined (absent); malformed -> MODEL_SELECTION_INVALID. */
function parseModelSelectionInput(raw, field = 'model', { optional = true } = {}) {
  if (raw === undefined || raw === null) {
    if (optional === false) throw new BridgeError(400, 'MODEL_SELECTION_INVALID', `${field} is required`)
    return undefined
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BridgeError(400, 'MODEL_SELECTION_INVALID', `${field} must be an object {provider, model, reasoningEffort?}`)
  }
  const normalized = normalizeModelSelectionValue(raw)
  if (normalized === null) {
    throw new BridgeError(400, 'MODEL_SELECTION_INVALID', `${field} requires valid provider/model ids (and optional reasoningEffort)`)
  }
  return normalized
}

function modelSelectionEquals(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) return left === right
  return left.provider === right.provider && left.model === right.model && (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null)
}

/** Read-only fold of durable model/selection + request/header events; unknown when no evidence. */
function analyzeModelEvents(events) {
  const sorted = Array.isArray(events) ? [...events].sort((a, b) => Number(a?.seq ?? 0) - Number(b?.seq ?? 0)) : []
  let lastUsed = null
  let pending = null
  let lastSelectionSeq = null
  let lastHeaderSeq = null
  for (const event of sorted) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'model/selection') {
      const selection = normalizeModelSelectionValue(event.data)
      if (selection === null) continue
      if (!modelSelectionEquals(pending, selection)) pending = selection
      lastSelectionSeq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : lastSelectionSeq
    } else if (event.type === 'request/header') {
      const config = event.data?.header?.config
      const selection = normalizeModelSelectionValue(config)
      if (selection === null) continue
      lastUsed = selection
      if (modelSelectionEquals(pending, lastUsed)) pending = null
      lastHeaderSeq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : lastHeaderSeq
    }
  }
  const effectiveNext = pending ?? lastUsed
  const source = pending !== null ? 'model/selection' : lastUsed !== null ? 'request/header' : 'unknown'
  return {
    actual: lastUsed,
    pending,
    effectiveNext,
    source,
    actualSource: lastUsed !== null ? 'request/header' : 'unknown',
    pendingSource: pending !== null ? 'model/selection' : 'unknown',
    observedSeqs: { requestHeader: lastHeaderSeq, modelSelection: lastSelectionSeq },
    observedAt: nowIso(),
  }
}

function modelReadbackMatches(readback, selection) {
  if (readback === null || typeof readback !== 'object' || selection === null) return false
  if (readback.pending !== null && readback.pending !== undefined) return modelSelectionEquals(readback.pending, selection)
  return modelSelectionEquals(readback.actual, selection)
}

/** Minimal persisted model-selection operation record (IDs only; no prompt/reply/paths). */
function normalizeModelRecord(input) {
  const state = typeof input?.state === 'string' && MODEL_STATES.has(input.state) ? input.state : 'uncertain'
  return {
    requestId: String(input?.requestId ?? ''),
    payloadHash: typeof input?.payloadHash === 'string' ? input.payloadHash : '',
    state,
    sessionId: typeof input?.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : null,
    model: normalizeModelSelectionValue(input?.model),
    expected: normalizeModelSelectionValue(input?.expected),
    errorCode: typeof input?.errorCode === 'string' ? input.errorCode : null,
    createdAt: typeof input?.createdAt === 'string' ? input.createdAt : nowIso(),
    updatedAt: typeof input?.updatedAt === 'string' ? input.updatedAt : nowIso(),
    settledAt: typeof input?.settledAt === 'string' ? input.settledAt : null,
  }
}

function createModelStore(state) {
  const file = join(state.cfg.dataDir, MODEL_STORE_FILE)
  const records = new Map()
  let corrupt = false

  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== MODEL_STORE_VERSION || parsed?.requests === null || typeof parsed?.requests !== 'object' || Array.isArray(parsed.requests)) {
        throw new Error('bad schema')
      }
      for (const [id, raw] of Object.entries(parsed.requests)) {
        const record = normalizeModelRecord(raw)
        if (record.requestId !== id || !REQUEST_ID_RE.test(record.requestId) || !MODEL_STATES.has(record.state) || record.model === null) {
          throw new Error('bad record')
        }
        records.set(id, record)
      }
    } catch (error) {
      corrupt = true
      records.clear()
      audit(state, { action: 'model_store', outcome: 'corrupt_fail_closed', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }

  function prune() {
    const now = Date.now()
    for (const [id, record] of [...records.entries()]) {
      if (record.state === 'pending_select') continue
      const updated = Date.parse(record.updatedAt)
      if (Number.isFinite(updated) && now - updated > SETTLED_TTL_MS) records.delete(id)
    }
    // No fixed count cap; only settled records older than the retention TTL are pruned.
  }

  function persist() {
    if (corrupt) throw new BridgeError(503, 'MODEL_STORE_UNAVAILABLE', 'model-selection store is corrupt; failing closed')
    prune()
    const requests = {}
    for (const [id, record] of records.entries()) requests[id] = normalizeModelRecord(record)
    try {
      atomicWriteJson(file, { version: MODEL_STORE_VERSION, requests })
    } catch (error) {
      throw new BridgeError(503, 'MODEL_STORE_UNAVAILABLE', `cannot persist model-selection state: ${error?.code ?? 'write_failed'}`)
    }
  }

  return {
    get corrupt() { return corrupt },
    get count() { return records.size },
    get(id) { return records.get(id) },
    put(record) { records.set(record.requestId, normalizeModelRecord(record)) },
    delete(id) { records.delete(id) },
    persist,
  }
}

// ---------------------------------------------------------------------------
// Durable dispatch batch segmentation (logical correlation; no task-count cap)
// ---------------------------------------------------------------------------
function normalizeBatchRecord(input) {
  const batchId = typeof input?.batchId === 'string' ? input.batchId : ''
  if (!REQUEST_ID_RE.test(batchId)) return null
  const segments = []
  if (!Array.isArray(input?.segments)) return null
  for (const raw of input.segments) {
    if (raw === null || typeof raw !== 'object' || !Number.isInteger(raw.index) || raw.index < 1 || !Array.isArray(raw.taskIds)) return null
    const taskIds = raw.taskIds.filter((id) => typeof id === 'string' && REQUEST_ID_RE.test(id))
    if (taskIds.length !== raw.taskIds.length) return null
    segments.push({ index: raw.index, taskIds: [...new Set(taskIds)], createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso() })
  }
  const tasks = []
  const seen = new Set()
  if (!Array.isArray(input?.tasks)) return null
  for (const raw of input.tasks) {
    if (raw === null || typeof raw !== 'object' || typeof raw.requestId !== 'string' || !REQUEST_ID_RE.test(raw.requestId)
      || typeof raw.payloadHash !== 'string' || raw.payloadHash.length < 16
      || !Number.isInteger(raw.segmentIndex) || raw.segmentIndex < 1) return null
    if (seen.has(raw.requestId)) return null
    seen.add(raw.requestId)
    if (raw.createRequestId !== null && raw.createRequestId !== undefined && (typeof raw.createRequestId !== 'string' || !REQUEST_ID_RE.test(raw.createRequestId))) return null
    tasks.push({
      requestId: raw.requestId,
      createRequestId: raw.createRequestId ?? null,
      payloadHash: raw.payloadHash,
      segmentIndex: raw.segmentIndex,
      addedAt: typeof raw.addedAt === 'string' ? raw.addedAt : nowIso(),
    })
  }
  return {
    batchId,
    createdAt: typeof input?.createdAt === 'string' ? input.createdAt : nowIso(),
    updatedAt: typeof input?.updatedAt === 'string' ? input.updatedAt : nowIso(),
    segments,
    tasks,
  }
}

function createBatchStore(state) {
  const file = join(state.cfg.dataDir, BATCH_STORE_FILE)
  const records = new Map()
  let corrupt = false
  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== BATCH_STORE_VERSION || parsed?.batches === null || typeof parsed?.batches !== 'object' || Array.isArray(parsed.batches)) throw new Error('bad schema')
      for (const [id, raw] of Object.entries(parsed.batches)) {
        const record = normalizeBatchRecord(raw)
        if (record === null || record.batchId !== id) throw new Error('bad batch')
        records.set(id, record)
      }
    } catch (error) {
      corrupt = true
      records.clear()
      audit(state, { action: 'dispatch_batch_store', outcome: 'corrupt_fail_closed', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }
  function persist() {
    if (corrupt) throw new BridgeError(503, 'DISPATCH_BATCH_STORE_UNAVAILABLE', 'dispatch batch store is corrupt; failing closed')
    const batches = {}
    for (const [id, record] of records.entries()) batches[id] = record
    try {
      atomicWriteJson(file, { version: BATCH_STORE_VERSION, batches })
    } catch (error) {
      throw new BridgeError(503, 'DISPATCH_BATCH_STORE_UNAVAILABLE', `cannot persist dispatch batch state: ${error?.code ?? 'write_failed'}`)
    }
  }
  return {
    get corrupt() { return corrupt },
    get count() { return records.size },
    get(batchId) { return records.get(batchId) },
    put(record) { records.set(record.batchId, record) },
    persist,
  }
}

// ---------------------------------------------------------------------------
// Durable bidirectional messages: DSH agent tool -> local Dot inbox (cursor/ACK),
// with Dot replies using native queue/steer and explicit inReplyTo correlation.
// ---------------------------------------------------------------------------
// 0.8 heartbeat message metadata. Public assistant text only: excerpt is optional, bounded and
// already whitespace-collapsed; no reasoning/tool/user/raw error data is ever accepted here.
function normalizeHeartbeatProgressValue(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) return undefined
  const seq = Number(input.seq)
  const length = Number(input.length)
  const at = typeof input.at === 'string' ? input.at : ''
  if (!Number.isInteger(seq) || seq < 0 || seq > Number.MAX_SAFE_INTEGER) return undefined
  if (!Number.isInteger(length) || length < 0 || length > 10_000_000) return undefined
  if (!Number.isFinite(Date.parse(at))) return undefined
  if (input.kind !== 'assistant_message') return undefined
  const out = { seq, kind: 'assistant_message', length, at }
  if (input.excerpt !== undefined && input.excerpt !== null) {
    if (typeof input.excerpt !== 'string' || input.excerpt.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.excerpt)) return undefined
    if (input.excerpt !== '') out.excerpt = input.excerpt
  }
  return out
}

function normalizeHeartbeatFields(input, { observedAt = null } = {}) {
  if (input === null || typeof input !== 'object' || input.heartbeat !== true) return null
  if (input.reportToUser !== false) return null
  const heartbeatSeq = Number(input.heartbeatSeq)
  if (!Number.isInteger(heartbeatSeq) || heartbeatSeq < 1 || heartbeatSeq > 1_000_000_000) return null
  if (input.state !== 'running') return null
  let recordState = null
  if (input.recordState !== undefined && input.recordState !== null) {
    if (typeof input.recordState !== 'string' || !HEARTBEAT_RECORD_STATE_RE.test(input.recordState)) return null
    recordState = input.recordState
  }
  let lastVisibleProgress = null
  if (input.lastVisibleProgress !== undefined && input.lastVisibleProgress !== null) {
    const progress = normalizeHeartbeatProgressValue(input.lastVisibleProgress)
    if (progress === undefined) return null
    lastVisibleProgress = progress
  }
  const obs = observedAt !== null ? observedAt : (typeof input.observedAt === 'string' ? input.observedAt : '')
  if (!Number.isFinite(Date.parse(obs))) return null
  return {
    heartbeat: true, reportToUser: false, state: 'running', recordState, heartbeatSeq,
    lastVisibleProgress, observedAt: obs,
  }
}

function normalizeMessageEvent(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const messageId = typeof input.messageId === 'string' ? input.messageId : ''
  const requestId = typeof input.requestId === 'string' ? input.requestId : ''
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
  const kind = typeof input.kind === 'string' && MESSAGE_KINDS.has(input.kind) ? input.kind : null
  const text = typeof input.text === 'string' ? input.text : ''
  const turn = Number(input.turn)
  const cursor = Number(input.cursor)
  if (!REQUEST_ID_RE.test(messageId) || !REQUEST_ID_RE.test(requestId) || sessionId === '' || sessionId.length > 200
    || kind === null || text.trim() === '' || text.length > MESSAGE_MAX_TEXT_CHARS
    || !Number.isInteger(turn) || turn < 0 || !Number.isSafeInteger(cursor) || cursor < 1) return null
  if (typeof input.textHash !== 'string' || input.textHash !== sha256Hex(text)) return null
  const createdAt = typeof input.createdAt === 'string' ? input.createdAt : ''
  const observedAt = typeof input.observedAt === 'string' ? input.observedAt : ''
  if (!Number.isFinite(Date.parse(createdAt)) || !Number.isFinite(Date.parse(observedAt))) return null
  const base = {
    hostId: typeof input.hostId === 'string' && HOST_ID_RE.test(input.hostId) ? input.hostId : null,
    messageId, requestId, sessionId, turn, kind, text, textHash: input.textHash,
    cursor, createdAt, observedAt,
    acked: input.acked === true,
    ackedAt: typeof input.ackedAt === 'string' && Number.isFinite(Date.parse(input.ackedAt)) ? input.ackedAt : null,
  }
  if (input.heartbeat === true) {
    const heartbeat = normalizeHeartbeatFields(input, { observedAt })
    if (heartbeat === null) return null
    return { ...base, ...heartbeat }
  }
  return base
}

function createMessageStore(state) {
  const file = join(state.cfg.dataDir, MESSAGE_STORE_FILE)
  let events = []
  let nextCursor = 1
  let prunedCursor = 0
  let corrupt = false
  let degraded = false
  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== MESSAGE_STORE_VERSION || !Array.isArray(parsed.events)
        || !Number.isSafeInteger(parsed.nextCursor) || parsed.nextCursor < 1
        || !Number.isSafeInteger(parsed.prunedCursor) || parsed.prunedCursor < 0) throw new Error('bad schema')
      const seen = new Set()
      let lastCursor = 0
      for (const raw of parsed.events) {
        const event = normalizeMessageEvent(raw)
        if (event === null || seen.has(event.messageId) || event.cursor <= lastCursor || event.cursor >= parsed.nextCursor) throw new Error('bad event')
        seen.add(event.messageId)
        lastCursor = event.cursor
        events.push(event)
      }
      nextCursor = parsed.nextCursor
      prunedCursor = parsed.prunedCursor
    } catch (error) {
      corrupt = true
      events = []
      nextCursor = 1
      prunedCursor = 0
      audit(state, { action: 'message_store', outcome: 'corrupt_fail_closed', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }
  function persist() {
    if (corrupt || degraded) throw new BridgeError(503, 'MESSAGE_STORE_UNAVAILABLE', 'message store is unavailable; core bridge operations continue')
    try {
      atomicWriteJson(file, { version: MESSAGE_STORE_VERSION, nextCursor, prunedCursor, events: events.map((event) => ({ ...event })) })
    } catch (error) {
      throw new BridgeError(503, 'MESSAGE_STORE_UNAVAILABLE', `cannot persist message store: ${error?.code ?? 'write_failed'}`)
    }
  }
  function pruneAcked(now = Date.now()) {
    const kept = []
    for (const event of events) {
      if (event.acked) {
        const observed = Date.parse(event.observedAt)
        if (Number.isFinite(observed) && now - observed > MESSAGE_TTL_MS) {
          prunedCursor = Math.max(prunedCursor, event.cursor)
          continue
        }
      }
      kept.push(event)
    }
    events = kept
  }
  function findByMessageId(messageId) { return events.find((event) => event.messageId === messageId) }
  function append({ messageId, requestId, sessionId, turn, kind, text, hostId = null, heartbeat = null }) {
    if (corrupt || degraded) throw new BridgeError(503, 'MESSAGE_STORE_UNAVAILABLE', 'message store is unavailable')
    const textHash = sha256Hex(text)
    let hb = null
    if (heartbeat !== null && heartbeat !== undefined) {
      const observedAt = typeof heartbeat.observedAt === 'string' && Number.isFinite(Date.parse(heartbeat.observedAt)) ? heartbeat.observedAt : nowIso()
      hb = normalizeHeartbeatFields({ ...heartbeat, heartbeat: true, reportToUser: false, observedAt }, { observedAt })
      if (hb === null) throw new BridgeError(400, 'HEARTBEAT_INVALID', 'invalid heartbeat event metadata')
    }
    const existing = findByMessageId(messageId)
    if (existing !== undefined) {
      const sameHeartbeat = hb === null
        ? existing.heartbeat !== true
        : existing.heartbeat === true
          && existing.heartbeatSeq === hb.heartbeatSeq
          && existing.state === hb.state
          && existing.recordState === hb.recordState
          && JSON.stringify(existing.lastVisibleProgress) === JSON.stringify(hb.lastVisibleProgress)
      if (existing.requestId === requestId && existing.sessionId === sessionId && existing.turn === turn && existing.kind === kind && existing.textHash === textHash && sameHeartbeat) {
        return { duplicate: true, event: { ...existing } }
      }
      throw new BridgeError(409, 'MESSAGE_ID_CONFLICT', 'messageId was already used with a different request/session/turn/kind/text payload', { messageId })
    }
    if (hb === null) {
      // The 50-message amplification guard counts ordinary agent messages only; heartbeat liveness
      // events are exempt and bounded separately by heartbeat.retainPerRequest.
      const perRequest = events.filter((event) => event.requestId === requestId && event.heartbeat !== true).length
      if (perRequest >= MESSAGE_MAX_PER_REQUEST) {
        throw new BridgeError(429, 'MESSAGE_LOOP_GUARD', `message guard: at most ${MESSAGE_MAX_PER_REQUEST} messages per bridge request; refusing to amplify a message loop`, {
          requestId, limit: MESSAGE_MAX_PER_REQUEST, retryable: false,
        })
      }
    }
    const oldEvents = events.map((event) => ({ ...event }))
    const oldNext = nextCursor
    const oldPruned = prunedCursor
    try {
      pruneAcked()
      if (hb !== null) {
        const configured = Number(state.cfg?.heartbeat?.retainPerRequest)
        const retain = Math.min(Math.max(Number.isFinite(configured) ? Math.floor(configured) : HEARTBEAT_CONFIG_DEFAULT.retainPerRequest, 2), HEARTBEAT_RETAIN_MAX)
        const heartbeatEvents = events
          .filter((event) => event.requestId === requestId && event.heartbeat === true)
          .sort((a, b) => a.cursor - b.cursor)
        while (heartbeatEvents.length >= retain) {
          const dropped = heartbeatEvents.shift()
          const index = events.findIndex((event) => event.cursor === dropped.cursor && event.messageId === dropped.messageId)
          if (index >= 0) {
            events.splice(index, 1)
            if (dropped.cursor > prunedCursor) prunedCursor = dropped.cursor
          }
        }
      }
      const now = nowIso()
      const event = normalizeMessageEvent({
        hostId, messageId, requestId, sessionId, turn, kind, text, textHash, cursor: nextCursor, createdAt: now, observedAt: hb !== null ? hb.observedAt : now, acked: false, ackedAt: null,
        ...(hb === null ? {} : {
          heartbeat: true, reportToUser: false, state: hb.state, recordState: hb.recordState,
          heartbeatSeq: hb.heartbeatSeq, lastVisibleProgress: hb.lastVisibleProgress,
        }),
      })
      if (event === null) throw new BridgeError(400, 'MESSAGE_INVALID', 'invalid message metadata')
      events.push(event)
      nextCursor += 1
      persist()
      return { duplicate: false, event: { ...event } }
    } catch (error) {
      events = oldEvents
      nextCursor = oldNext
      prunedCursor = oldPruned
      if (error instanceof BridgeError && error.code === 'MESSAGE_STORE_UNAVAILABLE') degraded = true
      throw error
    }
  }
  function list({ afterCursor = 0, sessionId = null, requestId = null, kind = null, limit = 50, includeAcked = false } = {}) {
    if (corrupt || degraded) throw new BridgeError(503, 'MESSAGE_STORE_UNAVAILABLE', 'message store is unavailable')
    const matching = events
      .filter((event) => event.cursor > afterCursor
        && (sessionId === null || event.sessionId === sessionId)
        && (requestId === null || event.requestId === requestId)
        && (kind === null || event.kind === kind)
        && (includeAcked || !event.acked))
      .sort((a, b) => a.cursor - b.cursor)
    const page = matching.slice(0, limit)
    const next = page.length > 0 ? page[page.length - 1].cursor : afterCursor
    return {
      messages: page.map((event) => ({ ...event })),
      nextCursor: next,
      headCursor: nextCursor - 1,
      oldestCursor: events.length > 0 ? Math.min(...events.map((event) => event.cursor)) : null,
      hasMore: matching.length > page.length,
      cursorExpired: afterCursor < prunedCursor,
      prunedCursor,
    }
  }
  function ack({ messageIds = [], upToCursor = null } = {}) {
    if (corrupt || degraded) throw new BridgeError(503, 'MESSAGE_STORE_UNAVAILABLE', 'message store is unavailable')
    const idSet = new Set(messageIds)
    const oldEvents = events.map((event) => ({ ...event }))
    const now = nowIso()
    const newlyAcked = []
    const alreadyAcked = []
    const known = new Set()
    for (const event of events) {
      if (idSet.has(event.messageId)) known.add(event.messageId)
      const targeted = idSet.has(event.messageId) || (upToCursor !== null && event.cursor <= upToCursor)
      if (!targeted) continue
      if (event.acked) {
        if (idSet.has(event.messageId)) alreadyAcked.push(event.messageId)
      } else {
        event.acked = true
        event.ackedAt = now
        newlyAcked.push(event.messageId)
      }
    }
    const unknownMessageIds = messageIds.filter((id) => !known.has(id))
    if (newlyAcked.length > 0) {
      try { persist() } catch (error) {
        events = oldEvents
        if (error instanceof BridgeError && error.code === 'MESSAGE_STORE_UNAVAILABLE') degraded = true
        throw error
      }
    }
    return {
      newlyAckedMessageIds: newlyAcked, alreadyAckedMessageIds: alreadyAcked, unknownMessageIds,
      ackedCount: newlyAcked.length,
      remainingUnacked: events.filter((event) => !event.acked).length,
      nextCursor, headCursor: nextCursor - 1,
    }
  }
  return {
    get corrupt() { return corrupt },
    get degraded() { return degraded },
    get count() { return events.length },
    get unackedCount() { return events.filter((event) => !event.acked).length },
    get nextCursor() { return nextCursor },
    get headCursor() { return nextCursor - 1 },
    get oldestCursor() { return events.length > 0 ? Math.min(...events.map((event) => event.cursor)) : null },
    get prunedCursor() { return prunedCursor },
    get events() { return events.map((event) => ({ ...event })) },
    findByMessageId, append, list, ack,
  }
}

/**
 * Optional pluggable HTTP forwarder for message_dot events (owner-run connector / MCP Events relay).
 * Prohibited by default: nothing is sent unless cfg.messageForwarder.enabled===true. Delivery uses a small
 * durable local outbox with bounded retries (default 3, hard 5), HMAC-SHA256 signature, 2xx=Ack, at-least-once
 * semantics (consumers dedupe by eventId/messageId). Local inbox/cursor/ACK never depends on it.
 */
function createMessageForwarder(state, cfg, messageStore, getHost) {
  const conf = cfg.messageForwarder
  const file = join(cfg.dataDir, MESSAGE_FORWARDER_FILE)
  let deliveries = new Map()
  let corrupt = false
  let degraded = false
  let stopping = false
  let secret = null
  let lastErrorCode = conf.error ?? null
  let started = false
  const inFlight = new Map()

  function persist() {
    if (corrupt || degraded) throw new BridgeError(503, 'FORWARDER_STORE_UNAVAILABLE', 'forwarder outbox is unavailable')
    const out = {}
    for (const [id, item] of deliveries.entries()) out[id] = item
    try {
      atomicWriteJson(file, { version: MESSAGE_FORWARDER_VERSION, deliveries: out })
    } catch (error) {
      degraded = true
      lastErrorCode = 'FORWARDER_STORE_WRITE_FAILED'
      throw new BridgeError(503, 'FORWARDER_STORE_UNAVAILABLE', 'cannot persist forwarder outbox')
    }
  }

  if (conf.enabled && existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (state.realDir !== null && !samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== MESSAGE_FORWARDER_VERSION || parsed?.deliveries === null || typeof parsed?.deliveries !== 'object' || Array.isArray(parsed.deliveries)) throw new Error('bad schema')
      for (const [id, raw] of Object.entries(parsed.deliveries)) {
        if (!REQUEST_ID_RE.test(id) || raw === null || typeof raw !== 'object' || raw.messageId !== id) throw new Error('bad delivery')
        if (!['pending', 'delivered', 'failed'].includes(raw.state)) throw new Error('bad delivery state')
        const attempts = Number(raw.attempts)
        if (!Number.isInteger(attempts) || attempts < 0 || attempts > MESSAGE_FORWARDER_ATTEMPTS_HARD) throw new Error('bad attempts')
        deliveries.set(id, {
          messageId: id, state: raw.state, attempts,
          createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
          deliveredAt: typeof raw.deliveredAt === 'string' ? raw.deliveredAt : null,
          lastErrorCode: typeof raw.lastErrorCode === 'string' ? raw.lastErrorCode : null,
        })
      }
    } catch {
      corrupt = true
      deliveries = new Map()
      lastErrorCode = 'FORWARDER_OUTBOX_CORRUPT'
    }
  }

  function readSecret() {
    if (secret !== null) return secret
    if (conf.secretFile === null || typeof conf.secretFile !== 'string') throw new BridgeError(503, 'FORWARDER_SECRET_UNAVAILABLE', 'forwarder secret file is not configured')
    const target = join(state.realDir ?? cfg.dataDir, conf.secretFile)
    let st
    try { st = lstatSync(target) } catch { throw new BridgeError(503, 'FORWARDER_SECRET_UNAVAILABLE', 'forwarder secret file is missing') }
    if (st.isSymbolicLink() || !st.isFile()) throw new BridgeError(503, 'FORWARDER_SECRET_UNAVAILABLE', 'forwarder secret must be a regular file inside the bridge data directory')
    let real
    try { real = realpathSync(target) } catch { throw new BridgeError(503, 'FORWARDER_SECRET_UNAVAILABLE', 'forwarder secret cannot be resolved') }
    if (state.realDir !== null && !samePath(dirname(real), state.realDir)) throw new BridgeError(503, 'FORWARDER_SECRET_UNAVAILABLE', 'forwarder secret escapes the bridge data directory')
    if (st.size > 4096) throw new BridgeError(503, 'FORWARDER_SECRET_UNAVAILABLE', 'forwarder secret file is too large')
    const value = readFileSync(target, 'utf8').trim()
    if (value.length < MESSAGE_FORWARDER_SECRET_MIN) throw new BridgeError(503, 'FORWARDER_SECRET_UNAVAILABLE', 'forwarder secret is too short')
    secret = value
    return secret
  }

  function status() {
    let delivered = 0
    let failed = 0
    let pending = 0
    for (const item of deliveries.values()) {
      if (item.state === 'delivered') delivered += 1
      else if (item.state === 'failed') failed += 1
      else pending += 1
    }
    const enabled = conf.enabled === true && !corrupt
    return {
      enabled: conf.enabled === true,
      mode: conf.enabled !== true ? 'disabled' : corrupt ? 'degraded' : degraded ? 'degraded' : 'configured',
      urlConfigured: conf.enabled === true && conf.url !== null,
      secretConfigured: conf.secretFile !== null,
      error: corrupt ? 'FORWARDER_OUTBOX_CORRUPT' : (conf.error ?? (degraded ? 'FORWARDER_STORE_UNAVAILABLE' : null)),
      delivered,
      failed,
      pending,
      lastErrorCode,
      maxAttempts: conf.maxAttempts,
      retryDelayMs: conf.retryDelayMs,
      note: 'disabled by default; when enabled, signed message_dot events are sent to the owner-configured URL with bounded retry; local inbox/ACK does not depend on delivery',
      ...(enabled ? {} : {}),
    }
  }

  async function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)) }

  async function deliverOne(event) {
    if (conf.enabled !== true || corrupt || stopping) return
    const messageId = event.messageId
    let delivery = deliveries.get(messageId)
    if (delivery === undefined) {
      delivery = { messageId, state: 'pending', attempts: 0, createdAt: nowIso(), updatedAt: nowIso(), deliveredAt: null, lastErrorCode: null }
      deliveries.set(messageId, delivery)
      try { persist() } catch { lastErrorCode = 'FORWARDER_STORE_UNAVAILABLE'; return }
    }
    if (delivery.state === 'delivered') return
    if (inFlight.has(messageId)) return
    inFlight.set(messageId, true)
    try {
      if (typeof fetch !== 'function') {
        delivery.state = 'failed'; delivery.lastErrorCode = 'FETCH_UNAVAILABLE'; delivery.updatedAt = nowIso()
        lastErrorCode = 'FETCH_UNAVAILABLE'
        try { persist() } catch { /* degraded */ }
        return
      }
      // Re-check transport policy at delivery time (defense in depth): no plain HTTP to non-loopback hosts.
      const destination = classifyForwarderDestination(conf.url)
      if (!destination.ok) {
        delivery.state = 'failed'; delivery.lastErrorCode = destination.error; delivery.updatedAt = nowIso()
        lastErrorCode = destination.error
        try { persist() } catch { /* degraded */ }
        return
      }
      let signingSecret
      try { signingSecret = readSecret() } catch (error) {
        delivery.state = 'failed'; delivery.lastErrorCode = 'FORWARDER_SECRET_UNAVAILABLE'; delivery.updatedAt = nowIso()
        lastErrorCode = 'FORWARDER_SECRET_UNAVAILABLE'
        try { persist() } catch { /* degraded */ }
        return
      }
      const host = typeof getHost === 'function' ? getHost() : null
      const payload = {
        protocol: 1,
        eventId: messageId,
        hostId: event.hostId ?? host?.hostId ?? null,
        hostLabel: host?.hostLabel ?? null,
        messageId, requestId: event.requestId, sessionId: event.sessionId, turn: event.turn,
        kind: event.kind, text: event.text, cursor: event.cursor, createdAt: event.createdAt,
        source: 'dsh-dot-bridge',
      }
      const body = JSON.stringify(payload)
      while (delivery.attempts < conf.maxAttempts && !stopping) {
        delivery.attempts += 1
        delivery.updatedAt = nowIso()
        try { persist() } catch { lastErrorCode = 'FORWARDER_STORE_UNAVAILABLE'; return }
        const timestamp = String(Math.floor(Date.now() / 1000))
        const signature = createHmac('sha256', signingSecret).update(`${timestamp}.${body}`).digest('hex')
        let errorCode = null
        try {
          const response = await fetch(destination.url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-dsh-dot-event-id': messageId,
              'x-dsh-dot-host-id': payload.hostId ?? '',
              'x-dsh-dot-timestamp': timestamp,
              'x-dsh-dot-signature': `sha256=${signature}`,
            },
            body,
            // Never follow a redirect with the signed body/headers: a 3xx could exfiltrate them to another origin.
            redirect: 'error',
            signal: AbortSignal.timeout(conf.timeoutMs),
          })
          if (response.status >= 200 && response.status < 300) {
            delivery.state = 'delivered'
            delivery.deliveredAt = nowIso()
            delivery.updatedAt = delivery.deliveredAt
            delivery.lastErrorCode = null
            lastErrorCode = null
            try { persist() } catch { /* degraded */ }
            return
          }
          errorCode = response.status >= 300 && response.status < 400 ? 'REDIRECT_BLOCKED' : `HTTP_${response.status}`
          try { await response.arrayBuffer() } catch { /* ignore body */ }
        } catch (error) {
          const causeMessage = String(error?.cause?.message ?? error?.message ?? '')
          errorCode = error?.name === 'TimeoutError' || error?.name === 'AbortError'
            ? 'TIMEOUT'
            : /redirect/i.test(causeMessage) ? 'REDIRECT_BLOCKED' : 'NETWORK_ERROR'
        }
        // Redirects and disallowed destinations are configuration errors: fail closed immediately, never retry.
        const retryable = errorCode !== 'REDIRECT_BLOCKED' && errorCode !== 'FORWARDER_HTTP_NOT_ALLOWED'
        delivery.state = (!retryable || delivery.attempts >= conf.maxAttempts) ? 'failed' : 'pending'
        delivery.lastErrorCode = errorCode
        delivery.updatedAt = nowIso()
        lastErrorCode = errorCode
        try { persist() } catch { return }
        if (!retryable || delivery.attempts >= conf.maxAttempts) return
        if (stopping) return
        await sleep(conf.retryDelayMs)
      }
    } finally {
      inFlight.delete(messageId)
    }
  }

  function notify(event) {
    // Defense in depth: heartbeat liveness events are local inbox only and never forwarded externally.
    if (event?.heartbeat === true) return
    if (conf.enabled !== true || corrupt || stopping) return
    // Deliver asynchronously so message_dot/local inbox latency is unaffected by the optional connector.
    setImmediate(() => { deliverOne(event).catch(() => { lastErrorCode = 'FORWARDER_DELIVERY_FAILED' }) })
  }

  function start() {
    if (started || conf.enabled !== true || corrupt) return
    started = true
    // Crash/reconnect recovery: resume only own durable pending/failed deliveries with attempts remaining.
    for (const delivery of deliveries.values()) {
      if (delivery.state === 'delivered' || delivery.attempts >= conf.maxAttempts) continue
      const event = messageStore !== null ? messageStore.findByMessageId(delivery.messageId) : undefined
      if (event !== undefined) notify(event)
    }
  }

  function stop() {
    stopping = true
    started = false
  }

  return { status, notify, start, stop }
}

// ---------------------------------------------------------------------------
// Scoped completion outbox (authorized bridge tasks only; IDs/status/timestamps only)
// ---------------------------------------------------------------------------
const COMPLETION_STATUSES = new Set(['completed', 'aborted', 'failed', 'interrupted', 'ended'])
const COMPLETION_EVENT_ID_RE = /^evt_[0-9a-f]{32}$/

function normalizeCompletionEvent(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const eventId = typeof input.eventId === 'string' ? input.eventId : ''
  const requestId = typeof input.requestId === 'string' ? input.requestId : ''
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
  const status = typeof input.status === 'string' && COMPLETION_STATUSES.has(input.status) ? input.status : null
  if (!COMPLETION_EVENT_ID_RE.test(eventId) || !REQUEST_ID_RE.test(requestId) || sessionId === '' || sessionId.length > 200 || status === null) return null
  const cursor = Number(input.cursor)
  if (!Number.isSafeInteger(cursor) || cursor < 1) return null
  const timestamp = typeof input.timestamp === 'string' ? input.timestamp : ''
  const observedAt = typeof input.observedAt === 'string' ? input.observedAt : ''
  if (!Number.isFinite(Date.parse(timestamp)) || !Number.isFinite(Date.parse(observedAt))) return null
  return {
    hostId: typeof input.hostId === 'string' && HOST_ID_RE.test(input.hostId) ? input.hostId : null,
    eventId,
    requestId,
    sessionId,
    status,
    timestamp,
    observedAt,
    cursor,
    turn: Number.isSafeInteger(Number(input.turn)) ? Number(input.turn) : null,
    seq: Number.isSafeInteger(Number(input.seq)) ? Number(input.seq) : null,
    acked: input.acked === true,
    ackedAt: typeof input.ackedAt === 'string' && Number.isFinite(Date.parse(input.ackedAt)) ? input.ackedAt : null,
  }
}

/** Bounded, durable completion outbox; corruption only disables completion endpoints, never core send/create/control. */
function createCompletionOutbox(state) {
  const file = join(state.cfg.dataDir, COMPLETION_OUTBOX_FILE)
  let events = []
  let nextCursor = 1
  let prunedCursor = 0
  let corrupt = false
  let degraded = false

  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== COMPLETION_OUTBOX_VERSION || !Array.isArray(parsed.events)
        || !Number.isSafeInteger(parsed.nextCursor) || parsed.nextCursor < 1
        || !Number.isSafeInteger(parsed.prunedCursor) || parsed.prunedCursor < 0) {
        throw new Error('bad schema')
      }
      const seenIds = new Set()
      let lastCursor = 0
      const loaded = []
      for (const raw of parsed.events) {
        const event = normalizeCompletionEvent(raw)
        if (event === null || seenIds.has(event.eventId) || event.cursor <= lastCursor || event.cursor >= parsed.nextCursor) throw new Error('bad event')
        seenIds.add(event.eventId)
        lastCursor = event.cursor
        loaded.push(event)
      }
      events = loaded
      nextCursor = parsed.nextCursor
      prunedCursor = parsed.prunedCursor
    } catch (error) {
      corrupt = true
      events = []
      nextCursor = 1
      prunedCursor = 0
      audit(state, { action: 'completion_outbox', outcome: 'corrupt_fail_closed', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }

  function persist() {
    if (corrupt || degraded) throw new BridgeError(503, 'COMPLETION_STORE_UNAVAILABLE', 'completion outbox is unavailable; core bridge operations continue')
    try {
      atomicWriteJson(file, {
        version: COMPLETION_OUTBOX_VERSION,
        nextCursor,
        prunedCursor,
        events: events.map((event) => ({ ...event })),
      })
    } catch (error) {
      throw new BridgeError(503, 'COMPLETION_STORE_UNAVAILABLE', `cannot persist completion outbox: ${error?.code ?? 'write_failed'}`)
    }
  }

  function pruneInMemory(list, headAfter) {
    let pruned = prunedCursor
    const now = Date.now()
    let kept = list.filter((event) => {
      if (!event.acked) return true
      const observed = Date.parse(event.observedAt)
      if (Number.isFinite(observed) && now - observed > COMPLETION_OUTBOX_TTL_MS) {
        pruned = Math.max(pruned, event.cursor)
        return false
      }
      return true
    })
    while (kept.length > COMPLETION_OUTBOX_MAX_EVENTS) {
      let index = kept.findIndex((event) => event.acked)
      if (index < 0) index = 0
      pruned = Math.max(pruned, kept[index].cursor)
      kept.splice(index, 1)
    }
    return { kept, pruned, headAfter }
  }

  function append(input) {
    if (corrupt || degraded) throw new BridgeError(503, 'COMPLETION_STORE_UNAVAILABLE', 'completion outbox is unavailable')
    const existing = events.find((event) => event.eventId === input.eventId)
    if (existing !== undefined) return { duplicate: true, event: { ...existing } }
    const oldEvents = events.map((event) => ({ ...event }))
    const oldNext = nextCursor
    const oldPruned = prunedCursor
    try {
      const now = nowIso()
      const event = normalizeCompletionEvent({
        ...input,
        cursor: nextCursor,
        observedAt: now,
        acked: false,
        ackedAt: null,
      })
      if (event === null) throw new BridgeError(400, 'COMPLETION_EVENT_INVALID', 'invalid completion event metadata')
      const withNew = [...events, event]
      const pruned = pruneInMemory(withNew, null)
      events = pruned.kept
      prunedCursor = pruned.pruned
      nextCursor = oldNext + 1
      persist()
      return { duplicate: false, event: { ...event } }
    } catch (error) {
      events = oldEvents
      nextCursor = oldNext
      prunedCursor = oldPruned
      if (error instanceof BridgeError && error.code === 'COMPLETION_STORE_UNAVAILABLE') degraded = true
      throw error
    }
  }

  function list({ afterCursor = 0, sessionId = null, requestId = null, limit = 50, includeAcked = false } = {}) {
    if (corrupt || degraded) throw new BridgeError(503, 'COMPLETION_STORE_UNAVAILABLE', 'completion outbox is unavailable')
    const matching = events
      .filter((event) => event.cursor > afterCursor
        && (sessionId === null || event.sessionId === sessionId)
        && (requestId === null || event.requestId === requestId)
        && (includeAcked || !event.acked))
      .sort((a, b) => a.cursor - b.cursor)
    const page = matching.slice(0, limit)
    const next = page.length > 0 ? page[page.length - 1].cursor : afterCursor
    const head = nextCursor - 1
    const oldest = events.length > 0 ? Math.min(...events.map((event) => event.cursor)) : null
    return {
      events: page.map((event) => ({ ...event })),
      nextCursor: next,
      headCursor: head,
      oldestCursor: oldest,
      hasMore: matching.length > page.length,
      cursorExpired: afterCursor < prunedCursor,
      prunedCursor,
    }
  }

  function ack({ eventIds = [], upToCursor = null } = {}) {
    if (corrupt || degraded) throw new BridgeError(503, 'COMPLETION_STORE_UNAVAILABLE', 'completion outbox is unavailable')
    const idSet = new Set(eventIds)
    const oldEvents = events.map((event) => ({ ...event }))
    const now = nowIso()
    const newlyAcked = []
    const alreadyAcked = []
    const knownIds = new Set()
    for (const event of events) {
      if (idSet.has(event.eventId)) knownIds.add(event.eventId)
      const targeted = idSet.has(event.eventId) || (upToCursor !== null && event.cursor <= upToCursor)
      if (!targeted) continue
      if (event.acked) {
        if (idSet.has(event.eventId)) alreadyAcked.push(event.eventId)
      } else {
        event.acked = true
        event.ackedAt = now
        newlyAcked.push(event.eventId)
      }
    }
    const unknownEventIds = eventIds.filter((id) => !knownIds.has(id))
    if (newlyAcked.length > 0) {
      try {
        persist()
      } catch (error) {
        events = oldEvents
        if (error instanceof BridgeError && error.code === 'COMPLETION_STORE_UNAVAILABLE') degraded = true
        throw error
      }
    }
    return {
      newlyAckedEventIds: newlyAcked,
      alreadyAckedEventIds: alreadyAcked,
      unknownEventIds,
      ackedCount: newlyAcked.length,
      remainingUnacked: events.filter((event) => !event.acked).length,
      nextCursor: nextCursor,
      headCursor: nextCursor - 1,
    }
  }

  return {
    get corrupt() { return corrupt },
    get degraded() { return degraded },
    get count() { return events.length },
    get unackedCount() { return events.filter((event) => !event.acked).length },
    get nextCursor() { return nextCursor },
    get headCursor() { return nextCursor - 1 },
    get oldestCursor() { return events.length > 0 ? Math.min(...events.map((event) => event.cursor)) : null },
    get prunedCursor() { return prunedCursor },
    append,
    list,
    ack,
  }
}

/** Minimal persisted session-archive operation record (requestId/sessionId/hashes only; no raw title/cwd/owner). */
function normalizeSessionAdminRecord(input) {
  const action = typeof input?.action === 'string' && SESSION_ADMIN_ACTIONS.has(input.action) ? input.action : null
  const state = typeof input?.state === 'string' && SESSION_ADMIN_STATES.has(input.state) ? input.state : null
  const strOrNull = (value) => (typeof value === 'string' && value !== '' ? value : null)
  const intOrNull = (value, min, max) => (Number.isInteger(value) && value >= min && value <= max ? value : null)
  return {
    requestId: String(input?.requestId ?? ''),
    action,
    sessionId: String(input?.sessionId ?? ''),
    payloadHash: typeof input?.payloadHash === 'string' ? input.payloadHash : '',
    ownerHash: typeof input?.ownerHash === 'string' ? input.ownerHash : '',
    expectedTitleHash: strOrNull(input?.expectedTitleHash),
    expectedCwdHash: strOrNull(input?.expectedCwdHash),
    state,
    beforeArchived: input?.beforeArchived === true,
    afterArchived: input?.afterArchived === true,
    changed: input?.changed === true,
    alreadyInState: input?.alreadyInState === true,
    recovered: input?.recovered === true,
    errorCode: strOrNull(input?.errorCode),
    errorStatus: intOrNull(input?.errorStatus, 400, 599),
    activityKinds: Array.isArray(input?.activityKinds) ? input.activityKinds.filter((kind) => typeof kind === 'string' && kind !== '').slice(0, 8) : [],
    createdAt: typeof input?.createdAt === 'string' ? input.createdAt : nowIso(),
    updatedAt: typeof input?.updatedAt === 'string' ? input.updatedAt : nowIso(),
    settledAt: typeof input?.settledAt === 'string' ? input.settledAt : null,
  }
}

/** Durable session-archive/unarchive operation store; corrupt/unwritable state fails closed before native calls. */
function createSessionAdminStore(state) {
  const file = join(state.cfg.dataDir, SESSION_ADMIN_STORE_FILE)
  const records = new Map()
  let corrupt = false
  const hex64 = /^[0-9a-f]{64}$/

  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== SESSION_ADMIN_STORE_VERSION || parsed?.operations === null || typeof parsed?.operations !== 'object' || Array.isArray(parsed.operations)) {
        throw new Error('bad schema')
      }
      for (const [id, raw] of Object.entries(parsed.operations)) {
        const record = normalizeSessionAdminRecord(raw)
        if (record.requestId !== id || !REQUEST_ID_RE.test(record.requestId) || record.action === null || record.sessionId === ''
          || record.state === null || !hex64.test(record.payloadHash) || !hex64.test(record.ownerHash)
          || (record.expectedTitleHash !== null && !hex64.test(record.expectedTitleHash))
          || (record.expectedCwdHash !== null && !hex64.test(record.expectedCwdHash))) {
          throw new Error('bad record')
        }
        records.set(id, record)
      }
    } catch (error) {
      corrupt = true
      records.clear()
      audit(state, { action: 'session_admin_store', outcome: 'corrupt_fail_closed', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }

  function prune() {
    const now = Date.now()
    for (const [id, record] of [...records.entries()]) {
      if (record.state === 'pending' || record.state === 'uncertain') continue
      const updated = Date.parse(record.updatedAt)
      if (Number.isFinite(updated) && now - updated > SETTLED_TTL_MS) records.delete(id)
    }
    // No fixed count cap; only settled records older than the retention TTL are pruned.
  }

  function persist() {
    if (corrupt) throw new BridgeError(503, 'SESSION_MANAGEMENT_STORE_UNAVAILABLE', 'session-management operation store is corrupt; failing closed')
    prune()
    const operations = {}
    for (const [id, record] of records.entries()) operations[id] = normalizeSessionAdminRecord(record)
    try {
      atomicWriteJson(file, { version: SESSION_ADMIN_STORE_VERSION, operations })
    } catch (error) {
      throw new BridgeError(503, 'SESSION_MANAGEMENT_STORE_UNAVAILABLE', `cannot persist session-management state: ${error?.code ?? 'write_failed'}`)
    }
  }

  return {
    get corrupt() { return corrupt },
    get count() { return records.size },
    get(id) { return records.get(id) },
    put(record) { records.set(record.requestId, normalizeSessionAdminRecord(record)) },
    persist,
  }
}

/**
 * 0.8 heartbeat state accelerator (heartbeat-state.json). Purely local metadata: no excerpt,
 * no message text, no user body, no raw target/title/token. It only accelerates next-sequence and
 * throttle decisions; if the file is corrupt the heartbeat engine falls back to inbox-derived
 * sequence/throttle and never rewrites the corrupt file. Core messages/completion/control are
 * unaffected. Heartbeat never persists pending intent here (append is deduped by deterministic
 * messageId; a failed append simply retries the same sequence on the next tick).
 */
function normalizeHeartbeatStateRecord(input, requestIdHint = null) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const requestId = typeof input.requestId === 'string' ? input.requestId : (typeof requestIdHint === 'string' ? requestIdHint : '')
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
  const turn = Number(input.turn)
  const beatSeq = Number(input.beatSeq)
  const lastEmittedAt = input.lastEmittedAt === null || input.lastEmittedAt === undefined ? null : input.lastEmittedAt
  const lastPublicSeq = input.lastPublicSeq === null || input.lastPublicSeq === undefined ? null : Number(input.lastPublicSeq)
  const lastState = input.lastState === null || input.lastState === undefined ? null : input.lastState
  const lastMessageId = input.lastMessageId === null || input.lastMessageId === undefined ? null : input.lastMessageId
  const updatedAt = typeof input.updatedAt === 'string' ? input.updatedAt : ''
  if (!REQUEST_ID_RE.test(requestId) || sessionId === '' || sessionId.length > 200 || /[\s\u0000-\u001f\u007f]/.test(sessionId)) return null
  if (!Number.isInteger(turn) || turn < 1 || !Number.isInteger(beatSeq) || beatSeq < 0 || beatSeq > 1_000_000_000) return null
  if (lastEmittedAt !== null && (typeof lastEmittedAt !== 'string' || !Number.isFinite(Date.parse(lastEmittedAt)))) return null
  if (lastPublicSeq !== null && (!Number.isInteger(lastPublicSeq) || lastPublicSeq < 0)) return null
  if (lastState !== null && (typeof lastState !== 'string' || !HEARTBEAT_RECORD_STATE_RE.test(lastState))) return null
  if (lastMessageId !== null && (typeof lastMessageId !== 'string' || !REQUEST_ID_RE.test(lastMessageId))) return null
  if (!Number.isFinite(Date.parse(updatedAt))) return null
  return { requestId, sessionId, turn, beatSeq, lastEmittedAt, lastPublicSeq, lastState, lastMessageId, updatedAt }
}

function createHeartbeatStore(state) {
  const file = join(state.cfg.dataDir, HEARTBEAT_STATE_FILE)
  const records = new Map()
  let corrupt = false
  if (existsSync(file)) {
    try {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe file')
      const realFile = realpathSync(file)
      if (!samePath(dirname(realFile), state.realDir)) throw new Error('outside data dir')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.version !== HEARTBEAT_STATE_VERSION || parsed?.requests === null || typeof parsed?.requests !== 'object' || Array.isArray(parsed.requests)) throw new Error('bad schema')
      const next = new Map()
      for (const [id, raw] of Object.entries(parsed.requests)) {
        const record = normalizeHeartbeatStateRecord(raw, id)
        if (record === null || record.requestId !== id) throw new Error('bad record')
        next.set(id, record)
      }
      for (const [id, record] of next) records.set(id, record)
    } catch (error) {
      corrupt = true
      records.clear()
      audit(state, { action: 'heartbeat_store', outcome: 'corrupt_fallback', errorCode: error?.code ?? 'STORE_CORRUPT' })
    }
  }
  function persist() {
    if (corrupt) throw new BridgeError(503, 'HEARTBEAT_STATE_UNAVAILABLE', 'heartbeat state store is unavailable; heartbeat is using inbox fallback')
    try {
      const requests = {}
      for (const [id, record] of records) requests[id] = { ...record }
      atomicWriteJson(file, { version: HEARTBEAT_STATE_VERSION, requests })
    } catch (error) {
      throw new BridgeError(503, 'HEARTBEAT_STATE_UNAVAILABLE', `cannot persist heartbeat state: ${error?.code ?? 'write_failed'}`)
    }
  }
  function prune(nowMs) {
    let removed = 0
    const cutoff = Number.isFinite(nowMs) ? nowMs - HEARTBEAT_STATE_TTL_MS : Date.now() - HEARTBEAT_STATE_TTL_MS
    for (const [id, record] of [...records]) {
      const updated = Date.parse(record.updatedAt)
      if (Number.isFinite(updated) && updated < cutoff) {
        records.delete(id)
        removed += 1
      }
    }
    return removed
  }
  return {
    get corrupt() { return corrupt },
    get count() { return records.size },
    get(id) { return records.get(id) },
    put(record) {
      const normalized = normalizeHeartbeatStateRecord(record)
      if (normalized === null) throw new BridgeError(400, 'HEARTBEAT_STATE_INVALID', 'invalid heartbeat state record')
      records.set(normalized.requestId, normalized)
    },
    all() { return [...records.values()].map((record) => ({ ...record })) },
    prune,
    persist,
  }
}

/**
 * 构造桥实例（不直接依赖 Cordis 全局），便于在 mock 自检里复用同一份插件代码。
 *
 * @param {{ controller: object, cfg: ReturnType<typeof resolveConfig>, getWorkspaceChanges?: Function, getWorkspaceRegistry?: Function, getFileUploads?: Function, getLlm?: Function, subscribeSessionEvents?: Function }} deps
 */
// A paged history response can omit the turn that owns a request. Use a single passive cut,
// including non-message events, and release the native lease even on cancellation or bad data.
async function inspectObservation(query, sessionId, signal = AbortSignal.timeout(INSPECT_TIMEOUT_MS)) {
  let lease
  try {
    lease = await query.observeSession(sessionId, { signal, projectionMode: 'none' })
  } catch (error) {
    signal.throwIfAborted()
    if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
      throw Object.assign(new Error('session not found'), { code: 'session/not-found' })
    }
    // Only a typed absence permits create. Do not pass provider text to legacy not-found matching.
    throw new Error('session observation failed', { cause: error })
  }
  try {
    signal.throwIfAborted()
    const { header, events, cursor, inheritedEventCount } = lease
    if (header?.id !== sessionId || !Array.isArray(events) || cursor !== events.length - 1
        || !Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0 || inheritedEventCount > events.length) {
      throw new Error('invalid session observation')
    }
    for (let i = 0; i < events.length; i++) {
      if (events[i]?.seq !== i || typeof events[i].type !== 'string') throw new Error('incomplete session observation')
    }
    return { meta: header, inheritedEventCount, events }
  } finally {
    lease[Symbol.dispose]()
  }
}

// Cordis may mount the model service after the session controller. Resolve optional services
// per operation, preserving native receivers and never substituting another API on a failed read.
function desktopController(host) {
  const native = host.sessionController
  function service(name) {
    try { return host.get?.(name) } catch { return undefined }
  }
  const controller = {
    get agents() { return native.agents },
    get inspect() {
      if (typeof native.inspect === 'function') return native.inspect.bind(native)
      const query = service('sessionQuery')
      if (typeof query?.observeSession === 'function') return inspectObservation.bind(null, query)
    },
    get modelCatalog() {
      if (typeof native.modelCatalog === 'function') return native.modelCatalog.bind(native)
      const models = service('modelController')
      if (typeof models?.catalog === 'function') return models.catalog.bind(models)
    },
    get inspectionApi() {
      return typeof native.inspect === 'function' ? 'sessionController.inspect'
        : this.inspect ? 'sessionQuery.observeSession' : null
    },
    get catalogApi() {
      return typeof native.modelCatalog === 'function' ? 'sessionController.modelCatalog'
        : this.modelCatalog ? 'modelController.catalog' : null
    },
  }
  for (const key of ['create', 'rename', 'resolveAgent', 'list', 'prompt', 'cancel', 'updateQueue']) {
    Object.defineProperty(controller, key, {
      get: () => typeof native[key] === 'function' ? native[key].bind(native) : undefined,
    })
  }
  return controller
}

function createBridge({ controller, cfg, getWorkspaceChanges, getWorkspaceRegistry, getFileUploads, getLlm, subscribeSessionEvents }) {
  const state = { cfg, auditEnabled: false, realDir: '' }
  let server
  let port = 0
  let startedAt = ''
  let token = ''
  let failedAuth = []
  let authLockedUntil = 0
  let store = null
  let createStore = null
  let controlStore = null
  let controlAdmissionStore = null
  let modelStore = null
  let batchStore = null
  let messageStore = null
  let sessionAdminStore = null
  let heartbeatStore = null
  let heartbeatStopped = false
  let heartbeatGeneration = 0
  let heartbeatTickRunning = false
  let heartbeatTimerRunning = false
  let heartbeatTimerSource = null
  const heartbeatStats = { activeCandidates: 0, emittedTotal: 0, skippedTotal: 0, recoveredTotal: 0, lastTickAt: null, lastErrorCode: null }
  const heartbeatLastInspected = new Map()
  const heartbeatEnded = new Map()
  let messageForwarder = null
  let messageToolRegistered = false
  let messageToolDispose = null
  const heartbeatReads = new Map()
  let messageToolError = null
  let messageToolServiceAvailable = false
  let completionOutbox = null
  let completionDispose = null
  let completionSubscriptionAvailable = false
  let completionIngestError = null
  let completionReconcilePromise = null
  let completionReconciled = false
  const sendFlights = new Map()
  const controlFlights = new Map()
  const modelFlights = new Map()
  const completionWaiters = new Set()
  const messageWaiters = new Set()
  /** Global in-flight operation ownership: requestId -> {requestId, kind, payloadHash, sessionId, active, promise}. */
  const operationClaims = new Map()
  let hostId = null
  let hostLabel = cfg.hostLabel
  let startError = null
  function hostSnapshot() { return { hostId, hostLabel } }

  // A matching directory, title, timestamp or old bridge record does not grant access.
  function inSessionScope(sessionId) {
    if (!cfg.sessionScopeId) return true
    return createStore?.authorizes(sessionId) === true
  }

  function requireSessionScope(sessionId) {
    if (!inSessionScope(sessionId)) throw new BridgeError(403, 'TARGET_DENIED', 'only sessions created by this installation are authorized')
  }

  function serviceFrom(getter) {
    try {
      const service = typeof getter === 'function' ? getter() : undefined
      return service !== null && typeof service === 'object' ? service : undefined
    } catch {
      return undefined
    }
  }

  function workspaceChangesService() {
    return serviceFrom(getWorkspaceChanges)
  }

  function workspaceRegistryService() {
    const service = serviceFrom(getWorkspaceRegistry)
    return service !== undefined && typeof service.create === 'function' && typeof service.list === 'function' && typeof service.get === 'function'
      ? service
      : undefined
  }

  /**
   * Native 0.7 archive capability: the real DSH Workspace registry, not sessionController and not a fake.
   * No stopActivity option is exposed by this bridge; active work is always refused by native code.
   */
  function sessionArchiveService() {
    const service = serviceFrom(getWorkspaceRegistry)
    return service !== undefined && typeof service.archiveSession === 'function' && typeof service.unarchiveSession === 'function'
      ? service
      : undefined
  }

  /** Read the native archive set safely. Never returns the full set to clients; callers use membership/size only. */
  function readArchivedState() {
    const service = sessionArchiveService()
    if (service === undefined) return { ok: false, unsupported: true, ids: new Set(), size: 0 }
    try {
      const raw = service.archivedSessionIds
      if (!Array.isArray(raw)) return { ok: false, unsupported: false, ids: new Set(), size: 0 }
      const ids = new Set(raw.filter((id) => typeof id === 'string' && id !== ''))
      return { ok: true, unsupported: false, ids, size: ids.size }
    } catch {
      return { ok: false, unsupported: false, ids: new Set(), size: 0 }
    }
  }

  function archivedSnapshot() {
    const read = readArchivedState()
    return { supported: read.ok || read.unsupported === false, readable: read.ok || read.unsupported === true, ids: read.ids, size: read.size }
  }

  function isSessionArchived(sessionId) {
    const read = readArchivedState()
    return read.ok && read.ids.has(sessionId)
  }

  function assertNotArchivedForMutation(sessionId) {
    if (sessionArchiveService() === undefined) return
    const read = readArchivedState()
    if (!read.ok) {
      throw new BridgeError(502, 'SESSION_LOOKUP_FAILED', 'could not read native archived-session state; refusing a mutation without archive-state verification', {
        sessionId, retryable: true, nativeStateVerified: false,
      })
    }
    if (read.ids.has(sessionId)) {
      throw new BridgeError(409, 'SESSION_ARCHIVED', 'target session is archived; unarchive it before sending or controlling', {
        sessionId, archived: true, hint: 'call /v1/session-unarchive with explicit sessionId, ownerIdentity and optional expected guards',
      })
    }
  }

  function sessionManagementSnapshot() {
    const sm = cfg.sessionManagement
    const supported = sessionArchiveService() !== undefined
    const storeReady = sessionAdminStore !== null && !sessionAdminStore.corrupt
    return {
      protocol: SESSION_MANAGEMENT_PROTOCOL_VERSION,
      enabled: sm.enabled === true && sm.error === null && storeReady,
      configError: sm.error ?? null,
      ownerIdentityConfigured: sm.enabled === true && sm.error === null,
      archiveSupported: supported,
      unarchiveSupported: supported,
      nativeService: 'workspaceRegistry',
      nativeDeleteSupported: false,
      deleteSupported: false,
      stopActivityUsed: false,
      store: {
        file: SESSION_ADMIN_STORE_FILE,
        available: storeReady,
        corrupt: sessionAdminStore === null ? false : sessionAdminStore.corrupt,
        count: sessionAdminStore === null ? 0 : sessionAdminStore.count,
      },
    }
  }

  function fileUploadsService() {
    const service = serviceFrom(getFileUploads)
    return service !== undefined && typeof service.upload === 'function' ? service : undefined
  }

  function llmService() {
    const service = serviceFrom(getLlm)
    return service !== undefined && typeof service.listModels === 'function' && typeof service.resolveModelInfo === 'function'
      ? service
      : undefined
  }

  // -------------------------------------------------------------------------
  // Multi-session concurrency: requestId ownership + bounded per-kind flights.
  // A requestId is globally owned by at most one operation kind (send/create/control/dispatch-derived)
  // at a time; same-ID+same-payload concurrent requests join the in-flight promise, while any
  // different payload/session/kind conflicts. Persisted stores are checked too so restarts keep uniqueness.
  // -------------------------------------------------------------------------

  function operationConflictError(requestId, kind, existingKind) {
    if (kind === existingKind) {
      if (kind === 'create') {
        return new BridgeError(409, 'CREATE_REQUEST_ID_CONFLICT', 'requestId was already used for a different create payload', { requestId })
      }
      if (kind === 'control') {
        return new BridgeError(409, 'CONTROL_REQUEST_ID_CONFLICT', 'requestId was already used for a different runtime-control action or parameters', {
          requestId, action: existingKind,
        })
      }
      if (kind === 'model') {
        return new BridgeError(409, 'MODEL_REQUEST_ID_CONFLICT', 'requestId was already used for a different model-selection payload or session', { requestId })
      }
      return new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId was already used with a different target, message, or input document set', { requestId })
    }
    return new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId is already owned by a different bridge operation', {
      requestId, existingAction: existingKind,
    })
  }

  function existingStoreOwner(requestId, kind) {
    // Cross-store uniqueness cannot be verified if another store is corrupt: fail closed instead of
    // allowing a requestId that may already belong to another operation kind.
    if (kind !== 'send' && store !== null) {
      if (store.corrupt) throw new BridgeError(503, 'REQUEST_STORE_UNAVAILABLE', 'request idempotency store is corrupt; refusing cross-operation requestId reuse')
      if (store.get(requestId) !== undefined) return 'send'
    }
    if (kind !== 'create' && createStore !== null) {
      if (createStore.corrupt) throw new BridgeError(503, 'CREATE_STORE_UNAVAILABLE', 'create idempotency store is corrupt; refusing cross-operation requestId reuse')
      if (createStore.get(requestId) !== undefined) return 'create'
    }
    if (kind !== 'control' && controlStore !== null) {
      if (controlStore.corrupt) throw new BridgeError(503, 'CONTROL_STORE_UNAVAILABLE', 'control idempotency store is corrupt; refusing cross-operation requestId reuse')
      if (controlStore.get(requestId) !== undefined) return 'control'
    }
    if (kind !== 'control' && controlAdmissionStore !== null) {
      if (controlAdmissionStore.corrupt) throw new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'control admission store is corrupt; refusing cross-operation requestId reuse')
      if (controlAdmissionStore.get(requestId) !== undefined) return 'control'
    }
    if (kind !== 'model' && modelStore !== null) {
      if (modelStore.corrupt) throw new BridgeError(503, 'MODEL_STORE_UNAVAILABLE', 'model-selection store is corrupt; refusing cross-operation requestId reuse')
      if (modelStore.get(requestId) !== undefined) return 'model'
    }
    if (kind !== 'sessionAdmin' && sessionAdminStore !== null) {
      if (sessionAdminStore.corrupt) throw new BridgeError(503, 'SESSION_MANAGEMENT_STORE_UNAVAILABLE', 'session-management store is corrupt; refusing cross-operation requestId reuse')
      if (sessionAdminStore.get(requestId) !== undefined) return 'sessionAdmin'
    }
    return null
  }

  function activeOperationCount(kind) {
    let count = 0
    for (const claim of operationClaims.values()) {
      if (claim.active === true && claim.kind === kind) count += 1
    }
    return count
  }

  function acquireOperationClaim({ requestId, kind, payloadHash, sessionId = null }) {
    const otherKind = existingStoreOwner(requestId, kind)
    if (otherKind !== null) {
      throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId is already owned by a different bridge operation', {
        requestId, existingAction: otherKind,
      })
    }
    const existing = operationClaims.get(requestId)
    if (existing !== undefined) {
      if (existing.kind !== kind || existing.payloadHash !== payloadHash || (existing.sessionId ?? null) !== (sessionId ?? null)) {
        throw operationConflictError(requestId, kind, existing.kind)
      }
      return { claim: existing, existing: true }
    }
    const claim = { requestId, kind, payloadHash, sessionId, active: true, promise: null, startedAt: nowIso() }
    operationClaims.set(requestId, claim)
    return { claim, existing: false }
  }

  function releaseOperationClaim(claim) {
    if (claim === null || claim === undefined) return
    claim.active = false
    if (operationClaims.get(claim.requestId) === claim) operationClaims.delete(claim.requestId)
  }

  async function joinCreateClaim(claim) {
    const outcome = claim.promise === null ? null : await claim.promise
    if (outcome?.ok === true) return { ...outcome.value, replay: true, deduplicated: true }
    if (outcome?.error instanceof BridgeError) throw outcome.error
    throw new BridgeError(409, 'CREATE_UNCERTAIN', 'create request ended in an uncertain state; refusing to retry', { requestId: claim.requestId })
  }

  async function joinModelClaim(claim) {
    const outcome = claim.promise === null ? null : await claim.promise
    if (outcome?.ok === true) return outcome.value
    if (outcome?.error instanceof BridgeError) throw outcome.error
    throw new BridgeError(500, 'MODEL_FLIGHT_FAILED', 'concurrent model-selection operation failed')
  }

  function concurrencySnapshot() {
    return {
      // No plugin-defined logical task/concurrency/batch caps. Native DSH/provider scheduling is authoritative.
      unlimited: true,
      limits: { sends: null, creates: null, controls: null, dispatchTasks: null },
      transportLimits: { httpBodyBytes: MAX_BODY_BYTES, inputMaxFiles: cfg.inputMaxFiles, imageMaxFiles: cfg.imageMaxFiles },
      active: {
        sends: sendFlights.size,
        sendsWaiting: [...sendFlights.values()].filter((flight) => flight?.phase === 'waiting').length,
        creates: activeOperationCount('create'),
        controls: controlFlights.size,
      },
    }
  }

  // -------------------------------------------------------------------------
  // Native model catalog / session-local model selection / readback
  // -------------------------------------------------------------------------

  function selectionApi() {
    if (typeof controller.resolveAgent !== 'function') return null
    if (typeof controller.agents?.selectForNextRequest === 'function') return 'agents.selectForNextRequest'
    if (controller.inspectionApi === 'sessionQuery.observeSession'
        && typeof controller.agents?.serializeImageAdmission === 'function') return 'agent.model.select'
    return null
  }

  function modelCapabilitySupported() {
    return typeof controller.modelCatalog === 'function' && selectionApi() !== null
  }

  /** Read the native model catalog; only provider/model/displayName/capability metadata, never base URLs or credentials. */
  async function loadModelCatalog() {
    if (typeof controller.modelCatalog !== 'function') {
      throw new BridgeError(503, 'MODEL_CATALOG_UNAVAILABLE', 'native modelCatalog API is unavailable in this host')
    }
    let raw
    try {
      raw = await withTimeout(Promise.resolve(controller.modelCatalog()), 15_000, 'MODEL_CATALOG_TIMEOUT')
    } catch (error) {
      throw new BridgeError(503, 'MODEL_CATALOG_UNAVAILABLE', 'could not read the native model catalog', {
        reason: error instanceof BridgeError ? error.code : (error?.code ?? 'MODEL_CATALOG_FAILED'),
      })
    }
    if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.groups)) {
      throw new BridgeError(503, 'MODEL_CATALOG_UNAVAILABLE', 'native modelCatalog returned invalid state')
    }
    const llm = llmService()
    const groups = []
    for (const group of raw.groups) {
      if (group === null || typeof group !== 'object' || typeof group.id !== 'string' || group.id === '' || !Array.isArray(group.models)) continue
      const providerName = typeof group.name === 'string' && group.name !== '' ? group.name : group.id
      const models = []
      for (const model of group.models) {
        if (model === null || typeof model !== 'object' || typeof model.id !== 'string' || model.id === '') continue
        const displayName = typeof model.name === 'string' && model.name !== '' ? model.name : model.id
        const capabilities = {}
        if (model.reasoning !== null && typeof model.reasoning === 'object') {
          const efforts = Array.isArray(model.reasoning.efforts)
            ? model.reasoning.efforts
              .filter((effort) => effort !== null && typeof effort === 'object' && typeof effort.id === 'string' && effort.id !== '')
              .map((effort) => ({
                id: effort.id,
                displayName: typeof effort.name === 'string' && effort.name !== '' ? effort.name : effort.id,
              }))
            : []
          if (efforts.length > 0) capabilities.reasoningEfforts = efforts
          if (typeof model.reasoning.defaultEffort === 'string' && model.reasoning.defaultEffort !== '') {
            capabilities.defaultReasoningEffort = model.reasoning.defaultEffort
          }
        }
        if (llm !== undefined) {
          try {
            const info = await withTimeout(Promise.resolve(llm.resolveModelInfo(group.id, model.id)), 5_000, 'MODEL_INFO_TIMEOUT')
            if (info !== null && typeof info === 'object') {
              if (Array.isArray(info.inputModalities)) capabilities.inputModalities = [...info.inputModalities]
              if (info.context !== null && typeof info.context === 'object' && Number.isInteger(info.context.contextWindow)) {
                capabilities.contextWindow = info.context.contextWindow
              }
              if (Number.isSafeInteger(info.defaultMaxTokens)) capabilities.maxTokens = info.defaultMaxTokens
            }
          } catch {
            capabilities.complete = false
          }
        }
        models.push({ id: model.id, displayName, capabilities })
      }
      groups.push({ id: group.id, displayName: providerName, models })
    }
    const failures = Array.isArray(raw.failures)
      ? raw.failures
        .filter((failure) => failure !== null && typeof failure === 'object' && typeof failure.id === 'string' && failure.id !== '')
        .map((failure) => ({
          provider: failure.id,
          displayName: typeof failure.name === 'string' && failure.name !== '' ? failure.name : failure.id,
          errorCode: 'PROVIDER_CATALOG_FAILED',
        }))
      : []
    return {
      default: normalizeModelSelectionValue(raw.default),
      groups,
      failures,
    }
  }

  function catalogEntry(catalog, selection) {
    const provider = catalog.groups.find((group) => group.id === selection.provider)
    if (provider === undefined) return null
    return provider.models.find((model) => model.id === selection.model) ?? null
  }

  /** Validate an explicit/plugin selection against native catalog membership and call defaults. */
  async function resolveRequestedModel(selection, catalog, source) {
    const entry = catalogEntry(catalog, selection)
    if (entry === null) {
      throw new BridgeError(409, 'MODEL_NOT_AVAILABLE', `${source} model is not available in the native model catalog`, {
        provider: selection.provider, model: selection.model, source,
      })
    }
    const llm = llmService()
    let resolved = { ...selection }
    if (llm !== undefined) {
      try {
        const rawResolved = await withTimeout(Promise.resolve(llm.resolveCallConfig({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}),
        })), 5_000, 'MODEL_RESOLVE_TIMEOUT')
        const normalized = normalizeModelSelectionValue(rawResolved)
        if (normalized === null || normalized.provider !== selection.provider || normalized.model !== selection.model) {
          throw new BridgeError(502, 'MODEL_RESOLVE_FAILED', 'native model resolution returned an unexpected selection', {
            provider: selection.provider, model: selection.model, source,
          })
        }
        resolved = normalized
      } catch (error) {
        if (error instanceof BridgeError) throw error
        const code = typeof error?.code === 'string' ? error.code : ''
        const message = String(error?.message ?? '')
        if (code === 'UNSUPPORTED_REASONING_EFFORT' || /reasoning effort/i.test(message)) {
          throw new BridgeError(400, 'MODEL_REASONING_UNSUPPORTED', 'requested reasoningEffort is not supported by this model', {
            provider: selection.provider, model: selection.model,
            ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}),
          })
        }
        throw new BridgeError(502, 'MODEL_RESOLVE_FAILED', 'native model resolution failed', {
          provider: selection.provider, model: selection.model, source, reason: code !== '' ? code : 'MODEL_RESOLVE_FAILED',
        })
      }
    } else if (selection.reasoningEffort !== undefined) {
      const efforts = Array.isArray(entry.capabilities.reasoningEfforts) ? entry.capabilities.reasoningEfforts.map((effort) => effort.id) : []
      if (!efforts.includes(selection.reasoningEffort)) {
        throw new BridgeError(400, 'MODEL_REASONING_UNSUPPORTED', 'requested reasoningEffort is not supported by this model', {
          provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort,
        })
      }
    } else if (typeof entry.capabilities.defaultReasoningEffort === 'string') {
      resolved = { ...resolved, reasoningEffort: entry.capabilities.defaultReasoningEffort }
    }
    return { selection: resolved, catalogListed: true }
  }

  function assertSessionLocalModelSelectionSupported() {
    if (selectionApi() === null) {
      throw new BridgeError(501, 'MODEL_SELECTION_UNSUPPORTED', 'host does not expose session-local native model selection; refusing to mutate the global default')
    }
  }

  /** Use native session-local Agent selection only (never sessionController.selectModel, which saves the global default). */
  async function applySessionModelSelection(sessionId, selection) {
    const selectionTimeoutMs = cfg.modelSelectTimeoutMs
    let agent
    try {
      agent = await withTimeout(Promise.resolve(controller.resolveAgent(sessionId)), selectionTimeoutMs, 'MODEL_SELECTION_TIMEOUT')
    } catch (error) {
      throw new BridgeError(502, 'MODEL_SELECTION_FAILED', 'could not resolve the native session agent for model selection', {
        sessionId, reason: error instanceof BridgeError ? error.code : (error?.code ?? 'RESOLVE_AGENT_FAILED'),
      })
    }
    // SessionController.resolveAgent may return a live Agent directly, `{agent}` for a resumed/cold
    // Agent (ApiSessionAgentController.resolve), or `{error}` for not-found/subagent-ownership cases.
    if (agent !== null && typeof agent === 'object') {
      if (agent.session === undefined && agent.agent !== null && typeof agent.agent === 'object') {
        if (agent.error !== undefined && agent.agent === null) {
          throw new BridgeError(502, 'MODEL_SELECTION_FAILED', 'native session agent could not be resolved for model selection', {
            sessionId, reason: typeof agent.error?.code === 'string' ? agent.error.code : 'RESOLVE_AGENT_FAILED',
          })
        }
        agent = agent.agent
      } else if (agent.error !== undefined && agent.session === undefined) {
        throw new BridgeError(502, 'MODEL_SELECTION_FAILED', 'native session agent could not be resolved for model selection', {
          sessionId, reason: typeof agent.error?.code === 'string' ? agent.error.code : 'RESOLVE_AGENT_FAILED',
        })
      }
    }
    if (agent === null || typeof agent !== 'object' || agent.session === undefined) {
      throw new BridgeError(502, 'MODEL_SELECTION_FAILED', 'native session agent is unavailable for model selection', { sessionId, reason: 'AGENT_UNAVAILABLE' })
    }
    const api = selectionApi()
    if (!api || (api === 'agent.model.select' && (agent.id !== sessionId || agent.session?.header?.id !== sessionId
        || typeof agent.model?.select !== 'function'))) {
      throw new BridgeError(501, 'MODEL_SELECTION_UNSUPPORTED', 'resolved agent lacks a matching session-local model selector')
    }
    const deadline = AbortSignal.timeout(selectionTimeoutMs)
    try {
      const applied = api === 'agents.selectForNextRequest'
        ? controller.agents.selectForNextRequest(agent, selection)
        : controller.agents.serializeImageAdmission(agent, async () => {
          deadline.throwIfAborted()
          agent.model.select(selection)
        })
      if (applied !== null && typeof applied === 'object' && typeof applied.then === 'function') {
        await withTimeout(applied, selectionTimeoutMs, 'MODEL_SELECTION_TIMEOUT')
      }
    } catch (error) {
      throw new BridgeError(502, 'MODEL_SELECTION_FAILED', 'native session-local model selection failed', {
        sessionId, reason: error instanceof BridgeError ? error.code : (error?.code ?? 'SELECT_FAILED'),
      })
    }
  }

  async function modelReadbackFor(sessionId, inspection, { timeoutMs = INSPECT_TIMEOUT_MS } = {}) {
    let events
    if (inspection !== null && typeof inspection === 'object' && Array.isArray(inspection.events)) {
      events = inspection.events
    } else {
      try {
        const readbackMs = Math.max(1, Math.min(INSPECT_TIMEOUT_MS, Number.isFinite(timeoutMs) ? timeoutMs : INSPECT_TIMEOUT_MS))
        const fresh = await withTimeout(Promise.resolve(controller.inspect(sessionId, AbortSignal.timeout(readbackMs))), readbackMs + 1_000, 'MODEL_READBACK_TIMEOUT')
        events = fresh?.events
      } catch {
        return { ...analyzeModelEvents([]), readbackError: 'INSPECT_FAILED' }
      }
    }
    if (!Array.isArray(events)) return { ...analyzeModelEvents([]), readbackError: 'INVALID_INSPECT' }
    return analyzeModelEvents(events)
  }

  function buildModelInfo({ requested = null, resolved = null, defaultSource = 'native', native = null, matched = null, catalogListed = null } = {}) {
    const readback = native !== null && typeof native === 'object' ? native : analyzeModelEvents([])
    return {
      requested: requested !== null ? { ...requested } : null,
      resolved: resolved !== null ? { ...resolved } : null,
      defaultSource,
      catalogListed,
      matched,
      native: readback,
    }
  }

  async function pluginDefaultModelInfo(catalog) {
    if (cfg.defaultModelError !== null) {
      return {
        configured: true, valid: false, selection: null, resolved: null,
        errorCode: 'MODEL_DEFAULT_UNAVAILABLE', configError: cfg.defaultModelError,
      }
    }
    if (cfg.defaultModel === null) {
      return { configured: false, valid: null, selection: null, resolved: null, errorCode: null, configError: null }
    }
    if (catalog === null || catalog === undefined) {
      return { configured: true, valid: null, selection: { ...cfg.defaultModel }, resolved: null, errorCode: null, configError: null }
    }
    try {
      const resolved = await resolveRequestedModel(cfg.defaultModel, catalog, 'plugin')
      return {
        configured: true, valid: true, selection: { ...cfg.defaultModel }, resolved: resolved.selection,
        errorCode: null, configError: null,
      }
    } catch (error) {
      const details = error instanceof BridgeError ? error.details : null
      return {
        configured: true, valid: false, selection: { ...cfg.defaultModel }, resolved: null,
        errorCode: error instanceof BridgeError ? error.code : 'MODEL_DEFAULT_UNAVAILABLE',
        configError: null,
        ...(details?.reasoningEffort !== undefined ? { reasoningEffort: details.reasoningEffort } : {}),
      }
    }
  }

  function stateArtifactBundle(requestState, turnReasonKind) {
    if (!cfg.artifactsEnabled) return emptyArtifactBundle('disabled')
    if (requestState === 'pending_prompt' || requestState === 'accepted' || requestState === 'timeout') {
      return emptyArtifactBundle('pending', { note: 'turn is still running or has not completed yet' })
    }
    if (requestState === 'correlation_conflict') {
      return emptyArtifactBundle('unavailable', {
        issues: [artifactIssue('TURN_CORRELATION_CONFLICT')],
        note: 'turn correlation conflict; no artifacts are attributed',
      })
    }
    if (requestState === 'uncertain') {
      return emptyArtifactBundle('unavailable', {
        issues: [artifactIssue('REQUEST_DELIVERY_UNCERTAIN')],
        note: 'prompt delivery is uncertain; no artifacts are attributed',
      })
    }
    if (requestState === 'completed_no_text' && turnReasonKind !== 'completed') {
      return emptyArtifactBundle('unavailable', {
        issues: [artifactIssue('TURN_REASON_NOT_COMPLETED')],
        note: `turn ended with reason ${turnReasonKind ?? 'unknown'}; artifacts are not claimed as completed output`,
      })
    }
    if (['aborted', 'failed', 'interrupted', 'ended'].includes(requestState)) {
      return emptyArtifactBundle('unavailable', {
        issues: [artifactIssue('TURN_REASON_NOT_COMPLETED')],
        note: `turn ended with reason ${turnReasonKind ?? requestState}; public partial text (if any) is non-final and artifacts are not claimed as completed output`,
      })
    }
    return null
  }

  /**
   * 在一次已完成 turn 之后解析 artifact。若存在本 turn 的写/编辑/shell 工具调用但尚无
   * workspace/changes 事件，则在 cfg.artifactSettleMs 内做有界轮询，等待迟到的变化事件；
   * 任何失败都不影响 reply。
   */
  async function resolveArtifactsForCompleted({
    session, events, turn, userSeq, replySeq, baselineSeq, requestId, allowLateWait = true,
  }) {
    if (!cfg.artifactsEnabled) return emptyArtifactBundle('disabled')
    let workingEvents = events
    let scan = scanTurnEvidence(workingEvents, { turn, userSeq, requestId, baselineSeq })
    if (scan.userSeq === null || scan.turn === null) {
      return emptyArtifactBundle('unavailable', {
        issues: [artifactIssue('TURN_CONTEXT_NOT_FOUND')],
        note: 'could not correlate the request user message and turn in the event stream',
      })
    }
    const service = workspaceChangesService()
    const serviceAvailable = service !== undefined && typeof service.summary === 'function'
    let waitedMs = 0
    let lateWaitTimedOut = false
    const shouldWait = allowLateWait && cfg.artifactSettleMs > 0 && serviceAvailable
      && scan.workspaceEvent === null && (scan.mutatingToolSeen || scan.shellSeen)
    if (shouldWait) {
      const started = Date.now()
      const deadline = started + cfg.artifactSettleMs
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        await sleep(Math.min(ARTIFACT_POLL_INTERVAL_MS, remaining))
        try {
          const next = await inspectEvents(controller, session.sessionId)
          const nextScan = scanTurnEvidence(next, { turn: scan.turn, userSeq: scan.userSeq, requestId, baselineSeq })
          workingEvents = next
          scan = nextScan
          if (nextScan.workspaceEvent !== null) break
          if (nextScan.nextTurnStartSeq !== null) break
        } catch {
          /* 短暂 inspect 失败：继续等到 bound 结束 */
        }
      }
      waitedMs = Date.now() - started
      if (scan.workspaceEvent === null) lateWaitTimedOut = true
    }

    let workspaceStatus = 'not_applicable'
    let workspaceSummary = null
    let workspaceNote = null
    const needsWorkspaceManifest = scan.mutatingToolSeen || scan.shellSeen || scan.workspaceEvent !== null
    if (scan.workspaceEvent !== null) {
      if (!serviceAvailable) {
        workspaceStatus = 'service_unavailable'
        workspaceNote = 'workspaceChanges service is not available in this host composition'
      } else {
        try {
          const value = await service.summary(session.sessionId, scan.workspaceEvent.seq)
          if (value !== undefined && value !== null) {
            workspaceSummary = value
            workspaceStatus = 'available'
          } else {
            workspaceStatus = 'event_only'
            workspaceNote = 'workspaceChanges.summary is unavailable for this event (host may have restarted)'
          }
        } catch {
          workspaceStatus = 'summary_error'
          workspaceNote = 'workspaceChanges.summary failed'
        }
      }
    } else if (needsWorkspaceManifest) {
      workspaceStatus = serviceAvailable ? 'no_event' : 'service_unavailable'
      workspaceNote = serviceAvailable
        ? (lateWaitTimedOut ? 'no workspace/changes event arrived within the bounded wait' : 'no workspace/changes event for this turn')
        : 'workspaceChanges service is not available in this host composition'
    }

    const workspaceInfo = {
      status: workspaceStatus,
      eventSeq: scan.workspaceEvent !== null ? Number(scan.workspaceEvent.seq) : null,
      summary: workspaceSummary,
      waitedMs,
      lateWaitTimedOut,
      serviceAvailable,
      note: workspaceNote,
    }
    try {
      return buildArtifactManifest({
        cfg, session, scan, workspaceInfo, replySeq, requestId, baselineSeq,
      })
    } catch {
      audit(state, {
        action: 'send', phase: 'artifacts', requestId, sessionId: session.sessionId,
        status: 'unavailable', count: 0, errorCode: 'ARTIFACT_RESOLUTION_FAILED',
      })
      return emptyArtifactBundle('unavailable', {
        issues: [artifactIssue('ARTIFACT_RESOLUTION_FAILED')],
        note: 'artifact resolution failed; the original reply is unaffected',
      })
    }
  }

  /** 按 requestId 记录重读并重建 artifacts（用于 request 状态查询与 completed 重放）。 */
  async function resolveStoredArtifacts(record, allowLateWait = true) {
    if (!cfg.artifactsEnabled) return emptyArtifactBundle('disabled')
    try {
      const resolved = await resolveTarget(record.sessionId)
      const session = resolved.session
      const events = await inspectEvents(controller, session.sessionId)
      return await resolveArtifactsForCompleted({
        session,
        events,
        turn: record.turn,
        userSeq: record.userSeq,
        replySeq: record.replySeq,
        baselineSeq: record.baselineSeq,
        requestId: record.requestId,
        allowLateWait,
      })
    } catch {
      return emptyArtifactBundle('unavailable', {
        issues: [artifactIssue('ARTIFACT_RESOLUTION_FAILED')],
        note: 'could not read the session event stream for artifact reconstruction',
      })
    }
  }

  function auditArtifacts(bundle, requestId, sessionId) {
    audit(state, {
      action: 'send', phase: 'artifacts', requestId, sessionId,
      status: bundle.artifactStatus, count: bundle.artifacts.length,
    })
  }

  // -------------------------------------------------------------------------
  // Native create / workspace registration / typed input support
  // -------------------------------------------------------------------------

  async function resolveLiveAgent(sessionId) {
    if (typeof controller.resolveAgent !== 'function') {
      throw new BridgeError(503, 'NATIVE_AGENT_UNAVAILABLE', 'sessionController.resolveAgent is unavailable in this host')
    }
    let found
    try {
      found = await controller.resolveAgent(sessionId)
    } catch (error) {
      // Native resolveAgent throws RemoteError (session/not-found etc.); it does not return {error}.
      const status = error?.code === 'session/not-found' ? 404 : 502
      throw new BridgeError(status, 'NATIVE_AGENT_UNAVAILABLE', 'could not resolve the live agent for this session')
    }
    if (found !== null && typeof found === 'object' && found.error !== undefined) {
      const status = found.error?.code === 'session/not-found' ? 404 : 502
      throw new BridgeError(status, 'NATIVE_AGENT_UNAVAILABLE', 'live agent is unavailable for this session')
    }
    const agent = found !== null && typeof found === 'object' && 'agent' in found ? found.agent : found
    if (agent === null || typeof agent !== 'object' || agent.session === undefined || agent.session === null) {
      throw new BridgeError(502, 'NATIVE_AGENT_UNAVAILABLE', 'sessionController.resolveAgent returned no live agent')
    }
    return agent
  }

  function inputPathError(code) {
    switch (code) {
      case 'workspace_not_authorized': return new BridgeError(403, 'INPUT_WORKSPACE_NOT_AUTHORIZED', 'target session workspace is not inside allowedWorkspaceRoots')
      case 'outside_authorized_roots': return new BridgeError(403, 'INPUT_PATH_NOT_AUTHORIZED', 'input document is outside the authorized input/workspace roots')
      case 'sensitive_path':
      case 'system_path':
      case 'bridge_data_dir': return new BridgeError(403, 'INPUT_PATH_SENSITIVE', 'input document path is sensitive and rejected')
      case 'symlink_or_reparse':
      case 'symlink_escape': return new BridgeError(400, 'INPUT_PATH_SYMLINK', 'input document path uses a symlink/reparse point and is rejected')
      case 'relative_path_escape': return new BridgeError(400, 'INPUT_PATH_TRAVERSAL', 'relative input document path escapes the session workspace')
      case 'missing': return new BridgeError(404, 'INPUT_FILE_MISSING', 'input document was not found')
      case 'not_regular_file': return new BridgeError(400, 'INPUT_NOT_REGULAR_FILE', 'input document must be a regular file')
      case 'unreadable': return new BridgeError(400, 'INPUT_FILE_UNREADABLE', 'input document cannot be read')
      case 'network_or_device_path': return new BridgeError(400, 'INPUT_PATH_INVALID', 'network/device input paths are rejected')
      default: return new BridgeError(400, 'INPUT_PATH_INVALID', 'input document path is invalid')
    }
  }

  async function prepareInputFiles(session, rawInputFiles, rawImages) {
    if (rawInputFiles !== undefined && !Array.isArray(rawInputFiles)) throw new BridgeError(400, 'INPUT_FILES_INVALID', 'inputFiles must be an array')
    if (rawImages !== undefined && !Array.isArray(rawImages)) throw new BridgeError(400, 'IMAGES_INVALID', 'images must be an array')
    const inputFiles = Array.isArray(rawInputFiles) ? rawInputFiles : []
    const imageEntries = Array.isArray(rawImages) ? rawImages : []
    if (inputFiles.length > cfg.inputMaxFiles) throw new BridgeError(413, 'INPUT_FILES_TOO_MANY', `at most ${cfg.inputMaxFiles} input files are allowed`)
    if (imageEntries.length > cfg.imageMaxFiles) throw new BridgeError(413, 'IMAGES_TOO_MANY', `at most ${cfg.imageMaxFiles} images are allowed per request; split larger sets into sequential requests`)
    if (inputFiles.length === 0 && imageEntries.length === 0) return { items: [], inputHash: '' }

    const roots = buildArtifactRoots(cfg, session.cwd)
    if (!roots.cwdAuthorized) {
      throw new BridgeError(403, 'INPUT_WORKSPACE_NOT_AUTHORIZED', 'target session workspace is not inside allowedWorkspaceRoots')
    }

    // Deterministic native content order: explicit images[] first (request order), then inputFiles[] (request order),
    // then text. The same order is hashed for idempotency/conflict checks and sent as typed native content parts.
    const normalizedEntries = [
      ...imageEntries.map((entry) => {
        if (typeof entry === 'string') return { kind: 'image', path: entry, name: undefined, source: 'images' }
        if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
          if (entry.as !== undefined && entry.as !== 'image') throw new BridgeError(400, 'IMAGES_INVALID', 'images[] entries are image inputs; as must be omitted or "image"')
          const extraKeys = Object.keys(entry).filter((key) => !['path', 'name', 'as'].includes(key))
          if (extraKeys.length > 0) throw new BridgeError(400, 'IMAGES_INVALID', 'images[] entries accept only path, name (optional) and optional as:"image"')
          return { kind: 'image', path: entry.path, name: entry.name, source: 'images' }
        }
        throw new BridgeError(400, 'IMAGES_INVALID', 'each images[] entry must be an authorized local image path or {path, name?}')
      }),
      ...inputFiles.map((entry) => {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new BridgeError(400, 'INPUT_FILES_INVALID', 'each inputFiles entry must be an object')
        }
        const as = entry.as === undefined ? 'file' : entry.as
        if (as !== 'file' && as !== 'image') {
          throw new BridgeError(400, 'INPUT_UNSUPPORTED_TYPE', 'inputFiles[].as must be "file" or "image"')
        }
        return { kind: as, path: entry.path, name: entry.name, source: 'inputFiles' }
      }),
    ]

    const items = []
    let totalBytes = 0
    for (const entry of normalizedEntries) {
      const isImage = entry.kind === 'image'
      // Preserve the existing inputFiles[] error codes (regression contract); images[] uses explicit IMAGE_* codes.
      const explicitImage = isImage && entry.source === 'images'
      if (typeof entry.path !== 'string' || entry.path.trim() === '') {
        throw new BridgeError(400, explicitImage ? 'IMAGE_PATH_INVALID' : 'INPUT_PATH_INVALID', `${entry.source}[].path must be a non-empty string`)
      }
      const resolved = artifactPathPolicy(entry.path, { roots, extraRoots: roots.inputRoots })
      if (!resolved.ok) throw inputPathError(resolved.code)
      const st = resolved.stat
      if (st.size > cfg.inputMaxFileBytes) {
        throw new BridgeError(413, explicitImage ? 'IMAGE_TOO_LARGE' : 'INPUT_FILE_TOO_LARGE', `${isImage ? 'image' : 'input document'} exceeds ${cfg.inputMaxFileBytes} bytes`)
      }
      totalBytes += st.size
      if (totalBytes > cfg.inputMaxTotalBytes) {
        throw new BridgeError(413, 'INPUT_TOTAL_TOO_LARGE', `input documents/images exceed the total ${cfg.inputMaxTotalBytes} bytes limit`)
      }
      let data
      try {
        // Read one extra byte: growth beyond the authorized snapshot size must be detected, not truncated silently.
        data = readBoundedFile(resolved.path, st.size + 1)
      } catch {
        throw new BridgeError(400, explicitImage ? 'IMAGE_UNREADABLE' : 'INPUT_FILE_UNREADABLE', `${isImage ? 'image' : 'input document'} cannot be read`)
      }
      if (data.length !== st.size) {
        throw new BridgeError(409, 'INPUT_FILE_CHANGED', `${isImage ? 'image' : 'input document'} changed while it was being read; refusing to attach unstable input`)
      }
      const digest = sha256Buffer(data)
      let name = entry.name === undefined ? basename(resolved.path) : entry.name
      if (typeof name !== 'string' || name.trim() === '') throw new BridgeError(400, 'INPUT_NAME_INVALID', `${entry.source}[].name must be a non-empty string`)
      name = name.trim()
      if (name.length > 255 || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(name) || /[. ]$/.test(name)) {
        throw new BridgeError(400, 'INPUT_NAME_INVALID', `${entry.source}[].name must be one safe filename segment`)
      }
      if (isImage) {
        const mediaType = IMAGE_MEDIA_TYPE_BY_EXT.get(extname(resolved.path).toLowerCase().replace(/^\./, ''))
        if (mediaType === undefined) throw new BridgeError(400, explicitImage ? 'IMAGE_UNSUPPORTED_TYPE' : 'INPUT_UNSUPPORTED_IMAGE_TYPE', 'image input requires .png/.jpg/.jpeg/.webp/.gif (declared by extension)')
        if (!looksLikeImage(data, mediaType)) {
          throw new BridgeError(400, explicitImage ? 'IMAGE_TYPE_MISMATCH' : 'INPUT_IMAGE_TYPE_MISMATCH', 'image bytes/signature do not match the declared image extension; refusing to treat it as a path/text fallback')
        }
        items.push({
          kind: 'image', source: entry.source, path: resolved.path, name, bytes: data.length, sha256: digest, mediaType,
          dataBase64: data.toString('base64'),
        })
      } else {
        items.push({
          kind: 'file', source: entry.source, path: resolved.path, name, bytes: data.length, sha256: digest,
          dataBase64: data.toString('base64'),
        })
      }
    }
    const inputHash = sha256Hex(JSON.stringify(items.map((item) => ({
      kind: item.kind,
      path: normalizePathForCompare(item.path),
      name: item.name,
      bytes: item.bytes,
      sha256: item.sha256,
      mediaType: item.mediaType ?? null,
    }))))
    return { items, inputHash }
  }

  /**
   * Preflight image admission against the session's effective model before creating a pending prompt.
   * Native prompt admission also enforces this; failing here yields a deterministic error instead of an
   * uncertain prompt. Native image parts are never downgraded to path text or read_image calls.
   */
  async function ensureImageAdmissionSupported(session, prepared) {
    if (!prepared.items.some((item) => item.kind === 'image')) return
    const readback = await modelReadbackFor(session.sessionId)
    let current = readback.effectiveNext ?? readback.actual
    if (current === null) {
      try {
        const catalog = await loadModelCatalog()
        current = catalog.default
      } catch { current = null }
    }
    const llm = llmService()
    // When the native llm service/model readback is not available, let native prompt admission decide:
    // DSH's sessionController.prompt checks model.inputModalities when defined and otherwise delegates to
    // the adapter. A native rejection is still mapped to a clear IMAGE_MODEL_UNSUPPORTED error below.
    if (current === null || llm === undefined || typeof llm.resolveModelInfo !== 'function') return
    let info
    try {
      info = await withTimeout(Promise.resolve(llm.resolveModelInfo(current.provider, current.model)), 5_000, 'IMAGE_MODEL_PROBE_TIMEOUT')
    } catch {
      return
    }
    const modalities = Array.isArray(info?.inputModalities) ? info.inputModalities : null
    if (modalities !== null && !modalities.includes('image')) {
      throw new BridgeError(400, 'IMAGE_MODEL_UNSUPPORTED', 'the session model does not advertise image input; native image admission would reject it, so no image prompt was sent (no text/path fallback)', {
        provider: current.provider, model: current.model, reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES',
        inputModalities: modalities,
      })
    }
  }

  async function stageInputFiles(session, prepared) {
    if (prepared.items.length === 0) return { parts: [], receipts: [] }
    const uploads = fileUploadsService()
    const parts = []
    const receipts = []
    let agent = null
    for (const item of prepared.items) {
      if (item.kind === 'image') {
        // Native PromptContentPart image form; sessionController performs image admission and model-modality checks.
        parts.push({ type: 'image', mediaType: item.mediaType, data: item.dataBase64, name: item.name })
        continue
      }
      if (uploads === undefined) {
        throw new BridgeError(503, 'INPUT_ATTACHMENT_SERVICE_UNAVAILABLE', 'native fileUploads service is unavailable; cannot stage file input')
      }
      if (agent === null) agent = await resolveLiveAgent(session.sessionId)
      let result
      try {
        result = await uploads.upload(agent, { data: item.dataBase64, name: item.name }, AbortSignal.timeout(CREATE_TIMEOUT_MS))
      } catch {
        throw new BridgeError(502, 'INPUT_UPLOAD_FAILED', 'native attachment upload failed')
      }
      if (result === null || typeof result !== 'object' || typeof result.receiptId !== 'string' || result.receiptId === ''
        || result.file === null || typeof result.file !== 'object') {
        throw new BridgeError(502, 'INPUT_UPLOAD_FAILED', 'native attachment upload returned an invalid receipt')
      }
      const ref = result.file
      if (ref.attachmentId !== `sha256:${item.sha256}` || ref.bytes !== item.bytes || ref.name !== item.name) {
        throw new BridgeError(502, 'INPUT_ATTACHMENT_REF_MISMATCH', 'native attachment reference does not match the authorized local document')
      }
      parts.push({ type: 'file', receiptId: result.receiptId })
      receipts.push(result.receiptId)
    }
    return { parts, receipts }
  }

  async function validateWorkspacePath(raw, { allowCreate }) {
    const rootsInfo = buildArtifactRoots(cfg, null)
    const workspaceRoots = rootsInfo.workspaceRoots
    if (workspaceRoots.length === 0) {
      throw new BridgeError(403, 'WORKSPACE_NOT_AUTHORIZED', 'no allowedWorkspaceRoots are configured; workspace operations fail closed')
    }
    if (typeof raw !== 'string' || raw.trim() === '' || raw.length > 4096 || /[\u0000-\u001f\u007f]/.test(raw)) {
      throw new BridgeError(400, 'WORKSPACE_PATH_INVALID', 'workspace cwd must be a non-empty fully qualified path')
    }
    const value = raw.trim()
    if (value.startsWith('\\\\') || value.startsWith('//') || /^[A-Za-z]:[^\\/]/.test(value) || !isAbsolute(value)) {
      throw new BridgeError(400, 'WORKSPACE_PATH_INVALID', 'workspace cwd must be a local fully qualified path (no UNC/device/drive-relative forms)')
    }
    if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(value)) {
      throw new BridgeError(400, 'WORKSPACE_PATH_INVALID', 'workspace cwd must be a fully qualified Windows path')
    }
    const lexical = resolve(value)
    if (!workspaceRoots.some((root) => isInsidePath(root, lexical))) {
      throw new BridgeError(403, 'WORKSPACE_NOT_AUTHORIZED', 'workspace cwd is outside allowedWorkspaceRoots')
    }
    const lexicalSensitive = sensitiveArtifactReason(lexical, rootsInfo)
    if (lexicalSensitive !== null) throw new BridgeError(403, 'WORKSPACE_PATH_SENSITIVE', 'workspace cwd is a sensitive/system location and is rejected')

    let st
    try {
      st = lstatSync(lexical)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new BridgeError(400, 'WORKSPACE_PATH_UNREADABLE', 'workspace cwd cannot be inspected')
      if (!allowCreate) throw new BridgeError(404, 'WORKSPACE_NOT_FOUND', 'workspace directory does not exist; pass createWorkspace=true to create it inside an allowed root')
      if (!cfg.allowWorkspaceCreation) {
        throw new BridgeError(403, 'WORKSPACE_CREATION_NOT_ALLOWED', 'allowWorkspaceCreation is disabled; refusing to create a new workspace directory')
      }
      const parent = dirname(lexical)
      if (parent === lexical) throw new BridgeError(400, 'WORKSPACE_PARENT_INVALID', 'workspace cwd has no valid parent directory')
      let parentStat
      try {
        parentStat = lstatSync(parent)
      } catch {
        throw new BridgeError(400, 'WORKSPACE_PARENT_INVALID', 'workspace parent directory must already exist inside an allowed root')
      }
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        throw new BridgeError(400, 'WORKSPACE_PARENT_INVALID', 'workspace parent must be a real directory, not a symlink/reparse point')
      }
      let realParent
      try {
        realParent = realpathSync(parent)
      } catch {
        throw new BridgeError(400, 'WORKSPACE_PARENT_INVALID', 'workspace parent directory cannot be resolved')
      }
      if (normalizePathForCompare(realParent) !== normalizePathForCompare(parent)) {
        throw new BridgeError(400, 'WORKSPACE_PARENT_INVALID', 'workspace parent path contains a symlink/reparse point')
      }
      if (!workspaceRoots.some((root) => isInsidePath(root, realParent))) {
        throw new BridgeError(403, 'WORKSPACE_NOT_AUTHORIZED', 'workspace parent is outside allowedWorkspaceRoots')
      }
      if (sensitiveArtifactReason(realParent, rootsInfo) !== null) {
        throw new BridgeError(403, 'WORKSPACE_PATH_SENSITIVE', 'workspace parent is a sensitive/system location and is rejected')
      }
      const leaf = basename(lexical)
      if (leaf === '' || leaf === '.' || leaf === '..' || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(leaf) || /[. ]$/.test(leaf)) {
        throw new BridgeError(400, 'WORKSPACE_PATH_INVALID', 'workspace directory name is invalid')
      }
      return { exists: false, cwd: lexical, lexical, parent, createNew: true }
    }

    if (st.isSymbolicLink()) throw new BridgeError(400, 'WORKSPACE_PATH_SYMLINK', 'workspace cwd must not be a symlink/reparse point')
    let real
    try {
      real = realpathSync(lexical)
    } catch {
      throw new BridgeError(400, 'WORKSPACE_PATH_UNREADABLE', 'workspace cwd cannot be resolved')
    }
    if (normalizePathForCompare(real) !== normalizePathForCompare(lexical)) {
      throw new BridgeError(400, 'WORKSPACE_PATH_SYMLINK', 'workspace cwd path contains a symlink/reparse point')
    }
    if (!statSync(real).isDirectory()) throw new BridgeError(400, 'WORKSPACE_NOT_DIRECTORY', 'workspace cwd must be a directory')
    if (!workspaceRoots.some((root) => isInsidePath(root, real))) {
      throw new BridgeError(403, 'WORKSPACE_NOT_AUTHORIZED', 'workspace cwd is outside allowedWorkspaceRoots')
    }
    if (sensitiveArtifactReason(real, rootsInfo) !== null) {
      throw new BridgeError(403, 'WORKSPACE_PATH_SENSITIVE', 'workspace cwd is a sensitive/system location and is rejected')
    }
    return { exists: true, cwd: real, lexical, createNew: false }
  }

  // -------------------------------------------------------------------------
  // 0.8 create-uncertain native reconciliation
  //   explicit intendedSessionId + pre-create baseline + strong-evidence reconcile
  //   + additive confirmedSessionId owner confirmation + idempotent phase enrichment
  // -------------------------------------------------------------------------

  function isNativeSessionNotFound(error) {
    if (error === null || typeof error !== 'object') return false
    const code = typeof error.code === 'string' ? error.code : ''
    if (['session/not-found', 'SESSION_NOT_FOUND', 'SESSION_NOT_FOUND_ERROR'].includes(code)) return true
    if (['ApiSessionNotFound', 'SessionNotFoundError'].includes(error.name)) return true
    const message = typeof error.message === 'string' ? error.message : ''
    if (/^fake inspect: unknown session\b/i.test(message)) return true
    if (/^session\b[^\n]{0,200}\bnot found\b/i.test(message)) return true
    return false
  }

  /** RemoteError carries {code, details}; plain errors may carry .details/.data. Never expose raw message. */
  function createNativeErrorInfo(error) {
    const rawDetails = error?.details !== null && typeof error?.details === 'object' && !Array.isArray(error?.details)
      ? error.details
      : (error?.data !== null && typeof error?.data === 'object' && !Array.isArray(error?.data) ? error.data : {})
    const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'CREATE_NATIVE_FAILED'
    return {
      code,
      details: rawDetails,
      sessionId: normalizeCreateSessionIdValue(rawDetails.sessionId),
      workspaceId: typeof rawDetails.workspaceId === 'string' && rawDetails.workspaceId !== '' ? rawDetails.workspaceId : null,
    }
  }

  /** Latest accepted native title from inspect events (session/title) or list summary. */
  function latestSessionTitle(inspection, summary) {
    let fromEvent = null
    const events = Array.isArray(inspection?.events) ? inspection.events : []
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i]
      if (event?.type === 'session/title' && typeof event?.data?.title === 'string' && event.data.title !== '') { fromEvent = event.data.title; break }
    }
    if (fromEvent !== null) return fromEvent
    if (typeof inspection?.meta?.title === 'string' && inspection.meta.title !== '') return inspection.meta.title
    if (typeof summary?.title === 'string' && summary.title !== '') return summary.title
    return ''
  }

  function isOrdinaryCreateMeta(meta) {
    if (meta === null || typeof meta !== 'object') return false
    if (meta.origin === 'subagent') return false
    if (meta.parentSessionId !== undefined && meta.parentSessionId !== null && meta.parentSessionId !== '') return false
    if (meta.parentSession !== undefined && meta.parentSession !== null && meta.parentSession !== '') return false
    if (meta.isSeeded === true) return false
    return true
  }

  function createEvidenceWindow(record) {
    const startRaw = Date.parse(record.nativeCreateStartedAt ?? record.createdAt)
    const startMs = Number.isFinite(startRaw) ? startRaw : null
    return {
      startMs,
      lower: startMs === null ? null : startMs - CREATE_EVIDENCE_SKEW_MS,
      upper: Date.now() + CREATE_EVIDENCE_FUTURE_SKEW_MS,
    }
  }

  /** Probe one native id via inspect (+ list when needed to prove absence). */
  async function inspectCreateSession(sessionId, { timeoutMs, timeoutCode = 'CREATE_TIMEOUT', failureCode = 'CREATE_INSPECT_FAILED' } = {}) {
    const cap = Number.isFinite(timeoutMs) ? timeoutMs : cfg.createTimeoutMs
    const ms = Math.max(1, Math.min(INSPECT_TIMEOUT_MS, cap))
    try {
      const res = await withTimeout(Promise.resolve(controller.inspect(sessionId, AbortSignal.timeout(ms))), ms + 500, 'CREATE_INSPECT_TIMEOUT')
      if (res === null || typeof res !== 'object') throw new BridgeError(502, failureCode, 'native inspect returned invalid state')
      return { meta: res.meta !== null && typeof res.meta === 'object' ? res.meta : {}, events: Array.isArray(res.events) ? res.events : [] }
    } catch (error) {
      if (error instanceof BridgeError) {
        if (error.code === 'CREATE_INSPECT_TIMEOUT') throw new BridgeError(504, timeoutCode, 'native inspect timed out')
        if (error.code === failureCode || error.code === timeoutCode) throw error
        throw new BridgeError(502, failureCode, 'native inspect failed')
      }
      if (isNativeSessionNotFound(error)) throw error
      throw new BridgeError(502, failureCode, 'native inspect failed')
    }
  }

  async function probeCreateSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return { status: 'unknown', reason: 'BAD_ID' }
    let inspection = null
    let inspectNotFound = false
    try {
      inspection = await inspectCreateSession(sessionId)
    } catch (error) {
      if (isNativeSessionNotFound(error)) inspectNotFound = true
      else return { status: 'unknown', reason: error instanceof BridgeError ? error.code : 'INSPECT_FAILED' }
    }
    let summaries = null
    let listErrorCode = null
    try {
      summaries = await listAll(controller)
    } catch (error) {
      listErrorCode = error instanceof BridgeError ? error.code : 'LIST_FAILED'
    }
    if (inspection !== null) {
      const listed = summaries !== null ? (summaries.find((item) => item.sessionId === sessionId) ?? null) : null
      return { status: 'present', meta: inspection.meta, events: inspection.events, summary: listed, listed: listed !== null, listOk: summaries !== null, listErrorCode }
    }
    if (inspectNotFound) {
      if (summaries === null) return { status: 'unknown', reason: listErrorCode ?? 'LIST_FAILED', inspectNotFound: true }
      if (summaries.some((item) => item.sessionId === sessionId)) return { status: 'unknown', reason: 'INSPECT_NOT_FOUND_BUT_LISTED', inspectNotFound: true }
      return { status: 'absent', inspectNotFound: true, listOk: true }
    }
    return { status: 'unknown', reason: 'INSPECT_UNKNOWN' }
  }

  function createSafeQuery(record) {
    return {
      action: 'list',
      cwd: record.cwd,
      titleHash: record.titleHash,
      intendedSessionId: record.intendedSessionId,
      confirmedSessionIdAllowed: true,
    }
  }

  /**
   * Cross-request protection: IDs already associated with OTHER create requests (committed session,
   * explicit intended id, reconciled session, or recorded candidates) and other unresolved
   * (pending_create/uncertain) create requests in the same cwd. Own requestId is always excluded.
   */
  function createOtherClaims(currentRequestId, currentCwd, baseline = null) {
    const claimed = new Map() // definite ownership ids of OTHER requests
    const candidateClaimed = new Map() // candidate ids recorded by OTHER requests (potential, not definite)
    const unresolvedSameCwd = []
    const newClaimedSameCwd = []
    let otherSameCwdCount = 0
    let records = []
    try { records = createStore !== null && !createStore.corrupt ? createStore.all() : [] } catch { records = [] }
    const baselineUsable = baseline !== null && baseline.ok === true
    const baselineIds = new Set(baselineUsable ? [...baseline.cwdSessionIds, ...baseline.workspaceSessionIds] : [])
    for (const rec of records) {
      if (rec.requestId === currentRequestId) continue
      const strongIds = [rec.sessionId, rec.intendedSessionId, rec.reconciliation?.sessionId]
        .filter((id) => typeof id === 'string' && id !== '')
      for (const id of strongIds) {
        if (!claimed.has(id)) claimed.set(id, rec.requestId)
      }
      for (const id of rec.reconciliation?.candidateSessionIds ?? []) {
        if (typeof id === 'string' && id !== '' && !candidateClaimed.has(id)) candidateClaimed.set(id, rec.requestId)
      }
      if (rec.cwd === null || currentCwd === null || !samePath(rec.cwd, currentCwd)) continue
      otherSameCwdCount += 1
      if (rec.state === 'pending_create' || rec.state === 'uncertain') unresolvedSameCwd.push(rec.requestId)
      const claimsNew = strongIds.some((id) => (baselineUsable ? !baselineIds.has(id) : true))
      if (claimsNew) newClaimedSameCwd.push(rec.requestId)
    }
    const otherBlocking = [...new Set([...unresolvedSameCwd, ...newClaimedSameCwd])]
    return { claimed, candidateClaimed, unresolvedSameCwd, newClaimedSameCwd, otherBlocking, otherSameCwdCount }
  }

  function createReconciliationSnapshot() {
    const counts = { pending: 0, created: 0, uncertain: 0, legacyWithoutIntendedId: 0 }
    if (createStore !== null && !createStore.corrupt) {
      try {
        for (const record of createStore.all()) {
          if (record.state === 'pending_create') counts.pending += 1
          else if (record.state === 'created') counts.created += 1
          else counts.uncertain += 1
          if (record.intendedSessionId === null) counts.legacyWithoutIntendedId += 1
        }
      } catch { /* corrupt/unreadable store is reported separately */ }
    }
    return {
      protocol: CREATE_RECONCILIATION_PROTOCOL_VERSION,
      explicitSessionId: true,
      baselineCapture: true,
      legacyEvidence: true,
      ownerConfirmationField: 'confirmedSessionId',
      maxNativeCreateAttempts: CREATE_MAX_NATIVE_ATTEMPTS,
      createTimeoutMs: cfg.createTimeoutMs,
      modelSelectTimeoutMs: cfg.modelSelectTimeoutMs,
      store: {
        file: CREATE_STORE_FILE,
        available: createStore !== null && !createStore.corrupt,
        corrupt: createStore === null ? false : createStore.corrupt,
        count: createStore === null ? 0 : createStore.count,
        pending: counts.pending,
        created: counts.created,
        uncertain: counts.uncertain,
        legacyWithoutIntendedId: counts.legacyWithoutIntendedId,
      },
    }
  }

  function createRecordWarnings(record, extra = []) {
    return normalizeCreateWarnings([...(record.warnings ?? []), ...extra])
  }

  function clearCreatePhaseWarnings(warnings, phase, failed = false) {
    const set = new Set(warnings)
    if (phase === 'workspace') {
      for (const code of ['WORKSPACE_CREATE_FAILED', 'WORKSPACE_ATTACH_FAILED', 'WORKSPACE_UNVERIFIED', 'WORKSPACE_TIMEOUT']) set.delete(code)
    } else if (phase === 'title') {
      for (const code of ['TITLE_APPLY_FAILED', 'TITLE_UNVERIFIED', 'TITLE_TIMEOUT']) set.delete(code)
    } else if (phase === 'model') {
      for (const code of ['MODEL_SELECTION_FAILED', 'MODEL_SELECTION_UNVERIFIED', 'MODEL_SELECTION_TIMEOUT']) set.delete(code)
    }
    return normalizeCreateWarnings([...set])
  }

  async function saveCreateRecord(record) {
    const normalized = normalizeCreateRecord(record)
    try {
      createStore.put(normalized)
      createStore.persist()
      return { ok: true, record: normalized }
    } catch (error) {
      return { ok: false, record: normalized, errorCode: error instanceof BridgeError ? error.code : 'CREATE_STORE_UNAVAILABLE' }
    }
  }

  async function captureCreateBaseline({ requestId, intendedSessionId, cwd, sessionTitle, selection }) {
    let summaries
    try {
      summaries = await listAll(controller)
    } catch (error) {
      throw new BridgeError(503, 'CREATE_BASELINE_UNAVAILABLE', 'could not capture the pre-create native baseline; no native create was attempted', {
        requestId,
        stage: 'baseline',
        reason: error instanceof BridgeError ? error.code : 'LIST_FAILED',
        nativeCreateAttempted: false,
        sideEffectPossible: false,
        retryable: true,
        safeToRetrySameRequestId: true,
        hint: 'retry the same requestId after the native session list recovers; no pending record or native create exists',
      })
    }
    const inCwd = summaries.filter((item) => typeof item.cwd === 'string' && item.cwd !== '' && samePath(item.cwd, cwd))
    const cwdOverflow = inCwd.length > CREATE_BASELINE_ID_CAP
    const workspace = selection.workspace ?? null
    const workspaceSessionIds = workspace !== null && Array.isArray(workspace.sessionIds)
      ? workspace.sessionIds.filter((id) => typeof id === 'string' && id !== '')
      : []
    const knownIds = new Set(summaries.map((item) => item.sessionId))
    for (const id of workspaceSessionIds) knownIds.add(id)
    const titleHash = sessionTitle !== undefined ? sha256Hex(sessionTitle) : ''
    return normalizeCreateBaseline({
      capturedAt: nowIso(),
      ok: true,
      listCount: summaries.length,
      cwd,
      cwdSessionIds: inCwd.map((item) => item.sessionId).slice(0, CREATE_BASELINE_ID_CAP),
      cwdOverflow,
      cwdTitleMatchIds: (titleHash === '' ? [] : inCwd.filter((item) => sha256Hex(typeof item.title === 'string' ? item.title : '') === titleHash).map((item) => item.sessionId)).slice(0, CREATE_BASELINE_TITLE_CAP),
      workspaceId: workspace?.id ?? null,
      workspaceSessionIds: workspaceSessionIds.slice(0, CREATE_BASELINE_ID_CAP),
      intendedSessionIdPresent: intendedSessionId !== null && knownIds.has(intendedSessionId),
    })
  }

  /**
   * Candidate scan used by baseline evidence (intended-id records) and legacy guidance.
   * Strong filters only: exact cwd, ordinary, createdAt window, title hash (when requested),
   * preset tolerant, workspace membership when known, not archived/denied/out-of-root, new vs baseline.
   */
  async function scanCreateCandidates(record, { requireBaseline }) {
    const baseline = record.baseline
    const baselineUsable = baseline !== null && baseline.ok === true && baseline.cwdOverflow !== true && baseline.cwd !== null && samePath(baseline.cwd, record.cwd)
    if (requireBaseline && !baselineUsable) return { available: false, reason: baseline === null ? 'BASELINE_MISSING' : (baseline.cwdOverflow === true ? 'BASELINE_OVERFLOW' : 'BASELINE_UNUSABLE'), candidates: [], candidateCount: 0, ordinaryCount: 0 }
    let summaries
    try {
      summaries = await listAll(controller)
    } catch (error) {
      return { available: false, reason: error instanceof BridgeError ? error.code : 'LIST_FAILED', candidates: [], candidateCount: 0, ordinaryCount: 0, transient: true }
    }
    const baselineIds = new Set(baselineUsable ? baseline.cwdSessionIds : [])
    const baselineWorkspaceIds = new Set(baselineUsable ? baseline.workspaceSessionIds : [])
    const otherClaims = createOtherClaims(record.requestId, record.cwd, baseline)
    const titleHashes = [record.titleHash, record.effectiveTitleHash].filter((h) => typeof h === 'string' && h !== '')
    const window = createEvidenceWindow(record)
    const inCwd = summaries.filter((item) => typeof item.cwd === 'string' && item.cwd !== '' && samePath(item.cwd, record.cwd))
    let workspace = null
    if (record.workspaceId !== null) {
      try { workspace = workspaceRegistryService()?.get(record.workspaceId) ?? null } catch { workspace = null }
    }
    let archivedIds = null
    if (sessionArchiveService() !== undefined) {
      const arch = readArchivedState()
      if (arch.ok === false && arch.unsupported !== true) return { available: false, reason: 'ARCHIVE_STATE_UNREADABLE', candidates: [], candidateCount: 0, ordinaryCount: 0, transient: true }
      archivedIds = arch.ids
    }
    const candidates = []
    let ordinaryCount = 0
    let transientReason = null
    for (const item of inCwd) {
      if (otherClaims.claimed.has(item.sessionId)) continue // claimed by another create request: never a candidate
      if (baselineUsable && (baselineIds.has(item.sessionId) || baselineWorkspaceIds.has(item.sessionId))) continue
      let inspection
      try {
        inspection = await inspectCreateSession(item.sessionId, { timeoutMs: cfg.createTimeoutMs })
      } catch (error) {
        if (isNativeSessionNotFound(error)) continue
        transientReason = error instanceof BridgeError ? error.code : 'INSPECT_FAILED'
        break
      }
      const meta = inspection.meta
      const ordinaryOk = isOrdinaryCreateMeta(meta)
      if (!ordinaryOk) continue
      const cwdOk = typeof meta.cwd === 'string' && samePath(meta.cwd, record.cwd)
      const createdAt = Number(meta.createdAt)
      const createdAtOk = Number.isFinite(createdAt) && window.lower !== null && createdAt >= window.lower && createdAt <= window.upper
      const title = latestSessionTitle(inspection, item)
      const titleOk = titleHashes.length === 0 ? null : titleHashes.includes(sha256Hex(title))
      const presetOk = record.agentPreset === null ? null : (typeof meta.agentPreset === 'string' ? meta.agentPreset === record.agentPreset : null)
      const workspaceOk = workspace !== null && Array.isArray(workspace.sessionIds) ? workspace.sessionIds.includes(item.sessionId) : null
      const archived = archivedIds !== null ? archivedIds.has(item.sessionId) : false
      const denied = cfg.denySessionIds.includes(item.sessionId)
        || (typeof item.title === 'string' && item.title !== '' && cfg.denyTitles.includes(item.title))
        || (typeof meta.title === 'string' && meta.title !== '' && cfg.denyTitles.includes(meta.title))
      let rootOk = false
      try { rootOk = buildArtifactRoots(cfg, meta.cwd ?? item.cwd).cwdAuthorized === true } catch { rootOk = false }
      if (!cwdOk || !createdAtOk || titleOk === false || presetOk === false || workspaceOk === false || archived || denied || !rootOk) continue
      ordinaryCount += 1
      candidates.push({
        sessionId: item.sessionId,
        title,
        meta,
        evidence: {
          cwdOk, createdAtOk, titleOk, presetOk, workspaceOk,
          baselineDiffOk: baselineUsable ? true : false,
          ordinaryOk: true,
          unique: null,
        },
      })
    }
    if (transientReason !== null) return { available: false, reason: transientReason, candidates: [], candidateCount: 0, ordinaryCount: 0, transient: true }
    return { available: true, reason: null, candidates, candidateCount: candidates.length, ordinaryCount, baselineUsable }
  }

  /** Verify an owner-supplied exact native id against strong evidence. */
  async function verifyOwnerConfirmedSession(record, confirmedSessionId) {
    // Cross-request ownership pre-check: never confirm an id strongly claimed by another create request,
    // nor any id while another same-cwd create record is unresolved or lists it as a candidate.
    const other = createOtherClaims(record.requestId, record.cwd, record.baseline)
    const claimedBy = other.claimed.get(confirmedSessionId) ?? null
    if (claimedBy !== null) {
      return {
        ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_CLAIMED_ELSEWHERE',
        claimedByOtherRequest: true, conflictingRequestId: claimedBy,
        blockedByOtherUnresolvedCreate: other.unresolvedSameCwd.length > 0,
        otherUnresolvedCreateCount: other.unresolvedSameCwd.length, otherSameCwdCreateCount: other.otherSameCwdCount,
      }
    }
    if (other.unresolvedSameCwd.length > 0 || other.candidateClaimed.has(confirmedSessionId)) {
      return {
        ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_CLAIMED_ELSEWHERE',
        claimedByOtherRequest: false,
        blockedByOtherUnresolvedCreate: other.unresolvedSameCwd.length > 0,
        candidateClaimedByOtherRequest: other.candidateClaimed.has(confirmedSessionId),
        otherUnresolvedCreateCount: other.unresolvedSameCwd.length, otherSameCwdCreateCount: other.otherSameCwdCount,
      }
    }
    let probe
    try {
      probe = await probeCreateSession(confirmedSessionId)
    } catch (error) {
      probe = { status: 'unknown', reason: error instanceof BridgeError ? error.code : 'INSPECT_FAILED' }
    }
    if (probe.status === 'absent') return { ok: false, kind: 'uncertain', reason: 'CONFIRMED_ID_NOT_FOUND', verdict: 'not_found' }
    if (probe.status !== 'present') return { ok: false, kind: 'uncertain', reason: 'CONFIRMED_ID_UNVERIFIED', verdict: 'insufficient', probeReason: probe.reason ?? null }
    const meta = probe.meta
    const summary = probe.summary
    const baseline = record.baseline
    const baselineUsable = baseline !== null && baseline.ok === true && samePath(baseline.cwd, record.cwd)
    if (probe.listOk === false) return { ok: false, kind: 'uncertain', reason: 'CONFIRMED_ID_UNVERIFIED', verdict: 'insufficient', probeReason: probe.listErrorCode ?? 'LIST_FAILED' }
    if (baselineUsable && baseline.cwdOverflow === true) return { ok: false, kind: 'uncertain', reason: 'CONFIRMED_ID_UNVERIFIED', verdict: 'insufficient', probeReason: 'BASELINE_OVERFLOW' }
    const ordinaryOk = isOrdinaryCreateMeta(meta)
    const cwdOk = typeof meta.cwd === 'string' && typeof record.cwd === 'string' && samePath(meta.cwd, record.cwd)
    const createdAt = Number(meta.createdAt)
    const window = createEvidenceWindow(record)
    const createdAtOk = Number.isFinite(createdAt) && window.lower !== null && createdAt >= window.lower && createdAt <= window.upper
    const title = latestSessionTitle({ events: probe.events, meta }, summary)
    const titleHashes = [record.titleHash, record.effectiveTitleHash].filter((h) => typeof h === 'string' && h !== '')
    const titleOk = titleHashes.length === 0 ? null : titleHashes.includes(sha256Hex(title))
    const presetOk = record.agentPreset === null ? null : (typeof meta.agentPreset === 'string' ? meta.agentPreset === record.agentPreset : null)
    let workspace = null
    if (record.workspaceId !== null) {
      try { workspace = workspaceRegistryService()?.get(record.workspaceId) ?? null } catch { workspace = null }
    }
    const workspaceOk = workspace !== null && Array.isArray(workspace.sessionIds) ? workspace.sessionIds.includes(confirmedSessionId) : null
    let archived = false
    if (sessionArchiveService() !== undefined) {
      const arch = readArchivedState()
      if (arch.ok === false && arch.unsupported !== true) return { ok: false, kind: 'uncertain', reason: 'CONFIRMED_ID_UNVERIFIED', verdict: 'insufficient', probeReason: 'ARCHIVE_STATE_UNREADABLE' }
      archived = arch.ids.has(confirmedSessionId)
    }
    const denied = cfg.denySessionIds.includes(confirmedSessionId)
      || (typeof meta.title === 'string' && meta.title !== '' && cfg.denyTitles.includes(meta.title))
      || (typeof summary?.title === 'string' && summary.title !== '' && cfg.denyTitles.includes(summary.title))
      || (title !== '' && cfg.denyTitles.includes(title))
    let rootOk = false
    try { rootOk = buildArtifactRoots(cfg, meta.cwd ?? record.cwd ?? '').cwdAuthorized === true } catch { rootOk = false }
    const baselineDiffOk = baseline === null ? null : (baselineUsable ? !(baseline.cwdSessionIds.includes(confirmedSessionId) || baseline.workspaceSessionIds.includes(confirmedSessionId)) : false)
    const evidence = { cwdOk, createdAtOk, titleOk, presetOk, workspaceOk, baselineDiffOk, ordinaryOk, unique: true }
    if (!ordinaryOk) return { ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_NOT_ORDINARY', evidence }
    if (!cwdOk) return { ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_CWD_MISMATCH', evidence }
    if (!Number.isFinite(createdAt) || window.lower === null) return { ok: false, kind: 'uncertain', reason: 'CONFIRMED_ID_UNVERIFIED', verdict: 'insufficient', evidence }
    if (!createdAtOk) return { ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_CREATED_AT_OUT_OF_WINDOW', evidence }
    if (denied) return { ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_DENIED', evidence }
    if (!rootOk) return { ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_OUT_OF_ROOT', evidence }
    if (archived) return { ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_ARCHIVED', evidence }
    if (presetOk === false) return { ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_PRESET_MISMATCH', evidence }
    if (baselineUsable && baselineDiffOk === false) return { ok: false, kind: 'conflict', reason: 'CONFIRMED_ID_PRE_EXISTING', evidence }
    return { ok: true, meta, events: probe.events, summary, title, evidence }
  }

  // --- create response builder -------------------------------------------------

  function createModelIsExplicit(record) {
    return record.modelResolved !== null && (record.modelDefaultSource === 'task' || record.modelDefaultSource === 'plugin')
  }

  function createVerifiedFlags(record, modelMatched) {
    const modelExplicit = createModelIsExplicit(record)
    return {
      native: true,
      cwd: true,
      workspace: record.workspacePhase === 'attached',
      title: record.titlePhase === 'applied',
      ...(record.modelResolved !== null ? { model: modelExplicit ? (record.modelPhase === 'applied' && modelMatched === true) : (modelMatched === true) } : {}),
    }
  }

  function createModelInfoFor(record, modelNative, modelMatched) {
    return buildModelInfo({
      requested: record.modelRequested ?? null,
      resolved: record.modelResolved ?? null,
      defaultSource: record.modelDefaultSource ?? 'native',
      native: modelNative ?? analyzeModelEvents([]),
      matched: record.modelResolved !== null ? (createModelIsExplicit(record) ? modelMatched : null) : null,
      catalogListed: record.modelResolved !== null ? true : null,
    })
  }

  function buildCreateSuccessResponse(record, { created, replay, deduplicated, reconciled, replayable = true, modelNative = null, modelMatched = null, title = '', running = false, workspaceTitle = null, warningsExtra = [] } = {}) {
    const warnings = createRecordWarnings(record, warningsExtra)
    return {
      command: 'create',
      requestId: record.requestId,
      created: created === true,
      replay: replay === true,
      deduplicated: deduplicated === true,
      reconciled: reconciled === true,
      reconciliation: record.reconciliation ?? null,
      replayable: replayable === true && warnings.includes('CREATE_STATE_PERSIST_FAILED') === false,
      sessionId: record.sessionId,
      ...(record.intendedSessionId !== null && record.intendedSessionId !== record.sessionId ? { intendedSessionId: record.intendedSessionId } : {}),
      cwd: record.cwd,
      workspaceId: record.workspaceId,
      workspaceTitle: workspaceTitle ?? null,
      title: title ?? '',
      agentPreset: record.agentPreset,
      running: running === true,
      createPhase: record.createPhase ?? 'committed',
      titlePhase: record.titlePhase ?? 'not_requested',
      modelPhase: record.modelPhase ?? (record.modelResolved !== null ? 'pending' : 'native_default'),
      workspacePhase: record.workspacePhase ?? 'not_requested',
      warnings,
      nativeCreateAttempts: record.nativeCreateAttempts,
      model: createModelInfoFor(record, modelNative, modelMatched),
      verified: createVerifiedFlags(record, modelMatched),
    }
  }

  // --- native create attempt classification -----------------------------------

  /** Run one explicit-id native create attempt. Caller persisted pending + attempts + timestamps. */
  async function invokeNativeCreate(record, { selection, workspaceTitle }) {
    const registry = workspaceRegistryService()
    const agentPreset = record.agentPreset
    let workspaceId = record.workspaceId
    // cwd-existing target: register/resolve workspace BEFORE controller.create (baseline behavior, no session yet).
    if (workspaceId === null && selection !== null && selection.targetKind === 'cwd' && selection.createNew !== true) {
      let workspace = selection.workspace ?? null
      if (workspace === null) {
        try {
          workspace = await withTimeout(Promise.resolve(registry.create(selection.lexical, workspaceTitle ?? basename(selection.lexical))), cfg.createTimeoutMs, 'CREATE_TIMEOUT')
        } catch (error) {
          return { kind: 'rejected', reason: error instanceof BridgeError && error.code === 'CREATE_TIMEOUT' ? 'CREATE_TIMEOUT' : 'WORKSPACE_CREATE_FAILED', beforeSession: true }
        }
        if (workspace === null || typeof workspace !== 'object' || typeof workspace.id !== 'string' || workspace.id === '') {
          return { kind: 'rejected', reason: 'WORKSPACE_CREATE_FAILED', beforeSession: true }
        }
      }
      workspaceId = workspace.id
      record.workspaceId = workspaceId
    }
    const args = workspaceId !== null
      ? { workspaceId, sessionId: record.intendedSessionId, ...(agentPreset !== null ? { agentPreset } : {}) }
      : { cwd: selection !== null ? selection.lexical : record.cwd, sessionId: record.intendedSessionId, ...(agentPreset !== null ? { agentPreset } : {}) }
    if (record.intendedSessionId === null) return { kind: 'error', error: new BridgeError(409, 'CREATE_STATE_MISMATCH', 'create record has no intended session id') }
    let created
    try {
      created = await withTimeout(Promise.resolve(controller.create(args)), cfg.createTimeoutMs, 'CREATE_TIMEOUT')
    } catch (error) {
      const info = createNativeErrorInfo(error)
      if (info.code === 'session/workspace-attach-failed') {
        return { kind: 'attach_failed', sessionId: info.sessionId ?? record.intendedSessionId, workspaceId: info.workspaceId ?? record.workspaceId ?? workspaceId }
      }
      if (info.code === 'gateway/bad-request' || info.code === 'workspace/not-found') {
        return { kind: 'rejected', reason: info.code, beforeSession: false }
      }
      return { kind: 'error', error, code: info.code }
    }
    if (created === null || typeof created !== 'object' || typeof created.sessionId !== 'string' || created.sessionId === '') {
      return { kind: 'error', error: new BridgeError(502, 'CREATE_NATIVE_FAILED', 'native create returned no sessionId'), code: 'CREATE_NATIVE_FAILED' }
    }
    if (typeof created.sessionId !== 'string' || created.sessionId.length > 200 || /[\s\u0000-\u001f\u007f]/.test(created.sessionId)) {
      return { kind: 'error', error: new BridgeError(502, 'CREATE_NATIVE_FAILED', 'native create returned an invalid sessionId'), code: 'CREATE_NATIVE_FAILED' }
    }
    return { kind: 'returned', sessionId: created.sessionId, agentPreset: typeof created.agentPreset === 'string' && created.agentPreset !== '' ? created.agentPreset : null }
  }

  function createConflictError(record, reason, { confirmedSessionId = null, nativeCreateAttempted = false, preNative = false, evidence = null, extraDetails = {} } = {}) {
    const reconciliation = preNative ? null : normalizeCreateReconciliation({
      verdict: 'id_conflict',
      at: nowIso(),
      sessionId: null,
      candidateCount: 1,
      ...(confirmedSessionId !== null ? { candidateSessionIds: [confirmedSessionId] } : (record.intendedSessionId !== null ? { candidateSessionIds: [record.intendedSessionId] } : {})),
      evidence: evidence ?? { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: true },
      confirmedByOwner: false,
      requiresOwnerConfirmation: true,
    })
    return new BridgeError(409, 'CREATE_ID_CONFLICT', 'the intended/confirmed native session id conflicts with strong create evidence; no adoption, rename, model change or auto-send was performed', {
      requestId: record.requestId,
      state: preNative ? 'none' : 'uncertain',
      sessionId: record.sessionId ?? null,
      reason,
      ...(record.intendedSessionId !== null ? { intendedSessionId: record.intendedSessionId } : {}),
      ...(confirmedSessionId !== null ? { confirmedSessionId } : {}),
      nativeCreateAttempted: nativeCreateAttempted === true,
      nativeCreateAttempts: record.nativeCreateAttempts,
      sideEffectPossible: preNative !== true,
      retryable: false,
      safeToRetrySameRequestId: preNative === true ? false : false,
      ownerConfirmationAllowed: preNative !== true,
      ...(confirmedSessionId !== null ? { confirmedByOwner: false } : {}),
      requiresOwnerConfirmation: preNative !== true,
      ...(reconciliation !== null ? { reconciliation } : {}),
      ...extraDetails,
    })
  }

  function createUncertainError(record, reconciliation, { reason, nativeCreateAttempted = false, requiresOwnerConfirmation = false, extraDetails = {} } = {}) {
    return new BridgeError(409, 'CREATE_UNCERTAIN', 'session creation outcome is uncertain; no session was adopted or duplicated; query/reconcile with the same requestId (read-only) and use confirmedSessionId only if the owner can identify the exact native session', {
      requestId: record.requestId,
      state: 'uncertain',
      reason: reason ?? record.errorCode ?? 'CREATE_UNCERTAIN',
      reconciliation,
      nativeCreateAttempted: nativeCreateAttempted === true,
      nativeCreateAttempts: record.nativeCreateAttempts,
      sideEffectPossible: true,
      retryable: false,
      safeToRetrySameRequestId: true,
      queryOnly: true,
      requiresOwnerConfirmation: requiresOwnerConfirmation === true,
      ownerConfirmationAllowed: true,
      safeQuery: createSafeQuery(record),
      hint: 'do not blindly repeat create or guess from title; replay the same requestId with the same payload to reconcile read-only, inspect safeQuery, or replay with confirmedSessionId when the exact native session is certainly known; never auto-send',
      ...extraDetails,
    })
  }

  /** Persist and throw an id-conflict for an existing intended-id record (state stays uncertain, never adopted). */
  async function persistCreateIdConflict(record, reason, { evidence = null, nativeCreateAttempted = false } = {}) {
    const reconciliation = normalizeCreateReconciliation({
      verdict: 'id_conflict',
      at: nowIso(),
      sessionId: null,
      candidateCount: 1,
      ...(record.intendedSessionId !== null ? { candidateSessionIds: [record.intendedSessionId] } : {}),
      evidence: evidence ?? { cwdOk: false, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: true },
      confirmedByOwner: false,
      requiresOwnerConfirmation: true,
    })
    const next = normalizeCreateRecord({
      ...record,
      state: 'uncertain',
      sessionId: null,
      errorCode: 'CREATE_ID_CONFLICT',
      createPhase: 'native_started',
      reconciliation,
      updatedAt: nowIso(),
      settledAt: record.settledAt ?? nowIso(),
    })
    await saveCreateRecord(next)
    const error = createConflictError(next, reason, { nativeCreateAttempted, evidence: reconciliation.evidence })
    error.details.reconciliation = reconciliation
    throw error
  }

  // --- enrichment (workspace -> title -> model), idempotent and post-commit safe ---

  async function enrichCommittedCreate(recordInput, { selection = null, workspaceTitle = null, sessionTitle, skipWorkspace = false, allowWorkspaceRetry = true } = {}) {
    let record = normalizeCreateRecord(recordInput)
    let warnings = normalizeCreateWarnings(record.warnings)
    const mode = sessionTitle !== undefined ? 'title' : 'none'
    let title = ''
    let running = false
    let summary = null
    let workspaceTitleOut = null
    let modelNative = analyzeModelEvents([])
    let modelMatched = null
    let workspaceAttachedAt = record.workspaceAttachedAt
    let titleAppliedAt = record.titleAppliedAt
    let modelSelectionStartedAt = record.modelSelectionStartedAt
    let modelSelectionSettledAt = record.modelSelectionSettledAt
    let persistFailed = false

    async function persistPhase(extra = {}) {
      record = normalizeCreateRecord({ ...record, ...extra, warnings, updatedAt: nowIso() })
      const saved = await saveCreateRecord(record)
      if (!saved.ok) { persistFailed = true; warnings = normalizeCreateWarnings([...warnings, 'CREATE_STATE_PERSIST_FAILED']); record = normalizeCreateRecord({ ...record, warnings }) }
      else record = saved.record
    }
    async function refreshSummary() {
      try {
        const summaries = await listAll(controller)
        summary = summaries.find((item) => item.sessionId === record.sessionId) ?? null
        running = summary?.running === true
        return summary
      } catch { return null }
    }

    // --- workspace phase ---
    const workspaceDone = record.workspacePhase === 'attached' || record.workspacePhase === 'not_requested'
    const workspaceRetryAllowed = !skipWorkspace && !workspaceDone && !(record.workspacePhase === 'failed' && record.workspaceErrorCode === 'WORKSPACE_ATTACH_FAILED' && allowWorkspaceRetry !== true)
    if (workspaceRetryAllowed) {
      const registry = workspaceRegistryService()
      let workspace = null
      try {
        if (record.workspaceId !== null) {
          try { workspace = registry.get(record.workspaceId) ?? null } catch { workspace = null }
          if (workspace !== null && typeof workspace.path === 'string' && !samePath(workspace.path, record.cwd)) workspace = null
        }
        if (workspace === null && selection !== null && selection.targetKind === 'cwd') {
          try { workspace = (await registry.resolveByPath(record.cwd)) ?? null } catch { workspace = null }
        }
        if (workspace === null) {
          try {
            workspace = await withTimeout(Promise.resolve(registry.create(record.cwd, workspaceTitle ?? basename(record.cwd))), cfg.createTimeoutMs, 'CREATE_TIMEOUT')
          } catch (error) {
            throw new BridgeError(502, error instanceof BridgeError && error.code === 'CREATE_TIMEOUT' ? 'CREATE_TIMEOUT' : 'WORKSPACE_CREATE_FAILED', 'native workspace registration failed after the session was committed')
          }
          if (workspace === null || typeof workspace !== 'object' || typeof workspace.id !== 'string' || workspace.id === '') {
            throw new BridgeError(502, 'WORKSPACE_CREATE_FAILED', 'native workspace registration returned no workspaceId')
          }
        }
        let attachedNow = Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(record.sessionId)
        if (!attachedNow) {
          if (typeof workspace.attachSession !== 'function') throw new BridgeError(502, 'WORKSPACE_ATTACH_FAILED', 'native workspace attachSession is unavailable')
          try {
            await withTimeout(Promise.resolve(workspace.attachSession(record.sessionId)), cfg.createTimeoutMs, 'CREATE_TIMEOUT')
          } catch (error) {
            throw new BridgeError(502, error instanceof BridgeError && error.code === 'CREATE_TIMEOUT' ? 'CREATE_TIMEOUT' : 'WORKSPACE_ATTACH_FAILED', 'native workspace attachSession failed after the session was committed')
          }
        }
        let verify = null
        try { verify = registry.get(workspace.id) ?? null } catch { verify = null }
        const membership = verify !== null && Array.isArray(verify.sessionIds) && verify.sessionIds.includes(record.sessionId)
        if (!membership) throw new BridgeError(502, 'WORKSPACE_UNVERIFIED', 'created session is not attached to the registered workspace')
        workspaceTitleOut = typeof verify?.title === 'string' ? verify.title : (typeof workspace.title === 'string' ? workspace.title : null)
        workspaceAttachedAt = workspaceAttachedAt ?? nowIso()
        warnings = clearCreatePhaseWarnings(warnings, 'workspace')
        await persistPhase({ workspaceId: workspace.id, workspacePhase: 'attached', workspaceAttachedAt, workspaceErrorCode: null })
      } catch (error) {
        const code = error instanceof BridgeError ? error.code : 'WORKSPACE_UNVERIFIED'
        const timeout = code === 'CREATE_TIMEOUT'
        const phase = timeout ? 'uncertain' : 'failed'
        const warning = timeout ? 'WORKSPACE_TIMEOUT' : (['WORKSPACE_CREATE_FAILED', 'WORKSPACE_ATTACH_FAILED', 'WORKSPACE_UNVERIFIED'].includes(code) ? code : 'WORKSPACE_ATTACH_FAILED')
        warnings = normalizeCreateWarnings([...warnings, warning])
        await persistPhase({ workspacePhase: phase, workspaceErrorCode: warning })
      }
    } else if (workspaceDone) {
      warnings = clearCreatePhaseWarnings(warnings, 'workspace')
      if (record.workspaceId !== null) {
        try { const ws = workspaceRegistryService()?.get(record.workspaceId) ?? null; if (ws !== null && typeof ws.title === 'string') workspaceTitleOut = ws.title } catch { /* ignore */ }
      }
    }

    // --- summary + title phase ---
    await refreshSummary()
    if (mode === 'title') {
      const requestedTitle = sessionTitle
      const titleHashes = [record.titleHash, record.effectiveTitleHash].filter((h) => typeof h === 'string' && h !== '')
      let inspection = null
      try { inspection = await inspectCreateSession(record.sessionId, { timeoutMs: cfg.createTimeoutMs }) } catch { inspection = null }
      let currentTitle = inspection !== null ? latestSessionTitle(inspection, summary) : (typeof summary?.title === 'string' ? summary.title : '')
      let currentHash = currentTitle !== '' ? sha256Hex(currentTitle) : ''
      if (currentHash !== '' && titleHashes.includes(currentHash)) {
        title = currentTitle
        titleAppliedAt = titleAppliedAt ?? nowIso()
        warnings = clearCreatePhaseWarnings(warnings, 'title')
        await persistPhase({ titlePhase: 'applied', titleAppliedAt, effectiveTitleHash: currentHash, titleErrorCode: null })
      } else {
        let renameOutcome = 'failed'
        let errorCode = null
        let acceptedTitle = null
        if (typeof controller.rename !== 'function') {
          errorCode = 'TITLE_APPLY_FAILED'
        } else {
          try {
            const renamed = await withTimeout(Promise.resolve(controller.rename({ sessionId: record.sessionId, title: requestedTitle })), cfg.createTimeoutMs, 'CREATE_TIMEOUT')
            if (renamed === null || typeof renamed !== 'object' || typeof renamed.title !== 'string' || renamed.title.trim() === '') {
              throw new BridgeError(502, 'TITLE_APPLY_FAILED', 'native rename returned no accepted title')
            }
            acceptedTitle = renamed.title
          } catch (error) {
            if (error instanceof BridgeError && error.code === 'CREATE_TIMEOUT') { renameOutcome = 'unverified'; errorCode = 'TITLE_TIMEOUT' }
            else { renameOutcome = 'failed'; errorCode = 'TITLE_APPLY_FAILED' }
          }
        }
        if (acceptedTitle !== null) {
          let readback = null
          try { readback = await inspectCreateSession(record.sessionId, { timeoutMs: cfg.createTimeoutMs }) } catch { readback = null }
          const readTitle = readback !== null ? latestSessionTitle(readback, summary) : ''
          if (readTitle !== '' && (readTitle === acceptedTitle || sha256Hex(readTitle) === sha256Hex(acceptedTitle))) {
            title = readTitle
            titleAppliedAt = nowIso()
            warnings = clearCreatePhaseWarnings(warnings, 'title')
            await persistPhase({ titlePhase: 'applied', titleAppliedAt, effectiveTitleHash: sha256Hex(readTitle), titleErrorCode: null })
          } else {
            title = acceptedTitle
            warnings = normalizeCreateWarnings([...warnings, 'TITLE_UNVERIFIED'])
            await persistPhase({ titlePhase: 'unverified', titleErrorCode: 'TITLE_UNVERIFIED' })
          }
        } else {
          title = currentTitle
          warnings = normalizeCreateWarnings([...warnings, errorCode])
          await persistPhase({ titlePhase: renameOutcome, titleErrorCode: errorCode })
        }
      }
      await refreshSummary()
      if (title === '') title = summary?.title ?? ''
    } else {
      warnings = clearCreatePhaseWarnings(warnings, 'title')
      if (title === '') title = summary?.title ?? ''
      if (record.titlePhase === null) record.titlePhase = 'not_requested'
    }

    // --- model phase ---
    const readbackTimeoutMs = Math.max(1, Math.min(INSPECT_TIMEOUT_MS, cfg.modelSelectTimeoutMs))
    async function readModelForCreate() {
      const res = await inspectCreateSession(record.sessionId, { timeoutMs: readbackTimeoutMs, timeoutCode: 'MODEL_SELECTION_TIMEOUT', failureCode: 'MODEL_SELECTION_UNVERIFIED' })
      return analyzeModelEvents(res.events)
    }
    const modelResolved = record.modelResolved
    const modelExplicit = createModelIsExplicit(record)
    if (modelResolved !== null && modelExplicit) {
      if (record.modelPhase === 'applied') {
        try { modelNative = await readModelForCreate(); modelMatched = modelReadbackMatches(modelNative, modelResolved) } catch { modelNative = analyzeModelEvents([]); modelMatched = null }
      } else {
        let currentNative = null
        let readError = null
        try { currentNative = await readModelForCreate() } catch (error) { readError = error }
        const alreadyMatched = currentNative !== null && modelReadbackMatches(currentNative, modelResolved)
        if (alreadyMatched && (record.modelPhase === 'uncertain' || record.modelPhase === 'failed' || record.modelPhase === 'pending' || record.modelPhase === null || record.modelPhase === 'applied')) {
          // A previous attempt may have applied the model before throwing (e.g. readback lost): never duplicate selection.
          modelNative = currentNative
          modelMatched = true
          modelSelectionStartedAt = modelSelectionStartedAt ?? nowIso()
          modelSelectionSettledAt = nowIso()
          warnings = clearCreatePhaseWarnings(warnings, 'model')
          await persistPhase({ modelPhase: 'applied', modelSelectionStartedAt, modelSelectionSettledAt, modelErrorCode: null })
        } else {
          modelSelectionStartedAt = nowIso()
          await persistPhase({ modelPhase: 'pending', modelSelectionStartedAt, modelSelectionSettledAt: null, modelErrorCode: null })
          let applyError = null
          try { await applySessionModelSelection(record.sessionId, modelResolved) } catch (error) { applyError = error }
          modelSelectionSettledAt = nowIso()
          if (applyError !== null) {
            const reason = applyError instanceof BridgeError ? (typeof applyError.details?.reason === 'string' ? applyError.details.reason : applyError.code) : (applyError?.code ?? 'SELECT_FAILED')
            const timeout = reason === 'MODEL_SELECTION_TIMEOUT' || applyError?.name === 'TimeoutError' || reason === 23
            modelNative = currentNative ?? analyzeModelEvents([])
            modelMatched = false
            warnings = normalizeCreateWarnings([...warnings, timeout ? 'MODEL_SELECTION_TIMEOUT' : 'MODEL_SELECTION_FAILED'])
            await persistPhase({ modelPhase: 'failed', modelSelectionStartedAt, modelSelectionSettledAt, modelErrorCode: timeout ? 'MODEL_SELECTION_TIMEOUT' : 'MODEL_SELECTION_FAILED' })
          } else {
            try {
              const after = await readModelForCreate()
              modelNative = after
              modelMatched = modelReadbackMatches(after, modelResolved)
              if (modelMatched) {
                warnings = clearCreatePhaseWarnings(warnings, 'model')
                await persistPhase({ modelPhase: 'applied', modelSelectionStartedAt, modelSelectionSettledAt, modelErrorCode: null })
              } else {
                warnings = normalizeCreateWarnings([...warnings, 'MODEL_SELECTION_UNVERIFIED'])
                await persistPhase({ modelPhase: 'uncertain', modelSelectionStartedAt, modelSelectionSettledAt, modelErrorCode: 'MODEL_SELECTION_UNVERIFIED' })
              }
            } catch (error) {
              const timeout = error instanceof BridgeError && error.code === 'MODEL_SELECTION_TIMEOUT'
              modelNative = analyzeModelEvents([])
              modelMatched = false
              warnings = normalizeCreateWarnings([...warnings, timeout ? 'MODEL_SELECTION_TIMEOUT' : 'MODEL_SELECTION_UNVERIFIED'])
              await persistPhase({ modelPhase: 'uncertain', modelSelectionStartedAt, modelSelectionSettledAt, modelErrorCode: timeout ? 'MODEL_SELECTION_TIMEOUT' : 'MODEL_SELECTION_UNVERIFIED' })
            }
          }
        }
      }
    } else {
      // Native default / not requested: best-effort readback only; no selectForNextRequest is ever called.
      try { modelNative = await readModelForCreate() } catch { modelNative = analyzeModelEvents([]) }
      modelMatched = null // native default is informational only: never "matched" against a selection
      warnings = clearCreatePhaseWarnings(warnings, 'model')
      const finalPhase = record.modelDefaultSource === null ? 'not_requested' : 'native_default'
      record = normalizeCreateRecord({ ...record, modelPhase: finalPhase })
    }

    await refreshSummary()
    if (title === '') title = summary?.title ?? ''
    if (workspaceTitleOut === null && record.workspaceId !== null) {
      try { const ws = workspaceRegistryService()?.get(record.workspaceId) ?? null; workspaceTitleOut = typeof ws?.title === 'string' ? ws.title : null } catch { /* ignore */ }
    }
    record = normalizeCreateRecord({ ...record, warnings, updatedAt: nowIso(), settledAt: nowIso() })
    const finalSave = await saveCreateRecord(record)
    if (!finalSave.ok) {
      persistFailed = true
      warnings = normalizeCreateWarnings([...warnings, 'CREATE_STATE_PERSIST_FAILED'])
      record = normalizeCreateRecord({ ...record, warnings })
    } else record = finalSave.record
    return { record, summary, running: summary?.running === true, title, workspaceTitle: workspaceTitleOut, modelNative, modelMatched, persistFailed }
  }

  // --- commit + reconcile helpers ---------------------------------------------

  function initialPhasesForCommit(record, { attachFailed = false } = {}) {
    const titleRequested = record.titleHash !== ''
    const modelExplicit = createModelIsExplicit(record)
    return {
      titlePhase: titleRequested ? 'pending' : 'not_requested',
      modelPhase: modelExplicit ? 'pending' : (record.modelDefaultSource === null ? 'not_requested' : 'native_default'),
      workspacePhase: attachFailed ? 'failed' : 'pending',
      ...(attachFailed ? { workspaceErrorCode: 'WORKSPACE_ATTACH_FAILED', warnings: ['WORKSPACE_ATTACH_FAILED'] } : { warnings: [] }),
    }
  }

  async function commitCommittedCreate(recordInput, { sessionId, agentPreset = null, reconciliation = null, attachFailed = false, cwd = null, workspaceId = null } = {}) {
    if (cfg.sessionScopeId && (recordInput.sessionScopeId !== cfg.sessionScopeId || sessionId !== recordInput.intendedSessionId)) {
      throw new BridgeError(409, 'CREATE_ID_CONFLICT', 'cannot bind a different native session in this installation')
    }
    const phases = initialPhasesForCommit(recordInput, { attachFailed })
    const committedAt = nowIso()
    const record = normalizeCreateRecord({
      ...recordInput,
      state: 'created',
      sessionId,
      intendedSessionId: recordInput.intendedSessionId ?? sessionId,
      cwd: cwd ?? recordInput.cwd,
      workspaceId: workspaceId ?? recordInput.workspaceId,
      agentPreset: agentPreset ?? recordInput.agentPreset,
      createPhase: 'committed',
      createCommittedAt: committedAt,
      errorCode: null,
      nativeCreateAttempts: recordInput.nativeCreateAttempts,
      titlePhase: phases.titlePhase,
      modelPhase: phases.modelPhase,
      workspacePhase: phases.workspacePhase,
      workspaceErrorCode: phases.workspaceErrorCode ?? null,
      warnings: phases.warnings,
      reconciliation,
      updatedAt: committedAt,
      settledAt: null,
    })
    // Persist state='created' BEFORE enrichment; a store failure after commit must never turn the result uncertain.
    const saved = await saveCreateRecord(record)
    let persistFailed = false
    let recordNow = saved.ok ? saved.record : normalizeCreateRecord({ ...record, warnings: [...record.warnings] })
    if (!saved.ok) persistFailed = true
    return { record: recordNow, persistFailed }
  }

  function buildCommittedReconciliation(verdict, { sessionId = null, evidence = null, candidateCount = 1, candidateSessionIds = undefined, confirmedByOwner = false, requiresOwnerConfirmation = false } = {}) {
    return normalizeCreateReconciliation({
      verdict,
      at: nowIso(),
      sessionId,
      candidateCount,
      ...(candidateSessionIds !== undefined ? { candidateSessionIds } : {}),
      evidence: evidence ?? { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: null },
      confirmedByOwner,
      requiresOwnerConfirmation,
    })
  }

  async function finishCreateSuccess(record, { created, replay, deduplicated, reconciled, selection, workspaceTitle, sessionTitle, skipWorkspace = false, allowWorkspaceRetry = true }) {
    const enriched = await enrichCommittedCreate(record, { selection, workspaceTitle, sessionTitle, skipWorkspace, allowWorkspaceRetry })
    const finalRecord = enriched.record
    return buildCreateSuccessResponse(finalRecord, {
      created, replay, deduplicated, reconciled,
      replayable: !enriched.persistFailed,
      modelNative: enriched.modelNative,
      modelMatched: enriched.modelMatched,
      title: enriched.title,
      running: enriched.running,
      workspaceTitle: enriched.workspaceTitle,
    })
  }

  /** Reconcile an intended-id record (pending_create/uncertain) after an error/lost receipt or on replay. */
  async function reconcileIntendedCreate(recordInput, ctx) {
    let record = normalizeCreateRecord(recordInput)
    const intended = record.intendedSessionId
    const selection = ctx.selection
    const isReplay = ctx.isReplay === true
    let attemptsThisRequest = 0
    let lastReason = record.errorCode ?? 'CREATE_NATIVE_FAILED'
    const nativeAttemptedThisRequest = isReplay !== true

    /** Cross-request safety: another same-cwd create record exists => no auto-adopt and no create retry. */
    const blockedByOtherCreate = async (other, candidates) => {
      const ids = candidates.slice(0, CREATE_CANDIDATE_OUTPUT_CAP).map((item) => item.sessionId)
      const verdict = ids.length > 1 ? 'ambiguous' : 'insufficient'
      const evidence = candidates.length > 0
        ? { ...candidates[0].evidence, unique: false }
        : { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: null }
      const reconciliation = buildCommittedReconciliation(verdict, {
        sessionId: null,
        candidateCount: ids.length,
        ...(ids.length > 0 ? { candidateSessionIds: ids } : {}),
        evidence,
        confirmedByOwner: false,
        requiresOwnerConfirmation: ids.length > 0,
      })
      const next = normalizeCreateRecord({
        ...record,
        state: 'uncertain',
        sessionId: null,
        createPhase: 'native_started',
        reconciliation,
        errorCode: 'CREATE_OTHER_CREATE_ACTIVE',
        updatedAt: nowIso(),
        settledAt: record.settledAt ?? nowIso(),
      })
      await saveCreateRecord(next)
      const error = createUncertainError(next, reconciliation, {
        reason: 'CREATE_OTHER_CREATE_ACTIVE',
        nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0,
        requiresOwnerConfirmation: ids.length > 0,
      })
      error.details.blockedByOtherCreate = true
      error.details.otherSameCwdCreateCount = other.otherSameCwdCount
      error.details.blockedByOtherUnresolvedCreate = other.unresolvedSameCwd.length > 0
      error.details.otherUnresolvedCreateCount = other.unresolvedSameCwd.length
      error.details.claimedByOtherRequest = other.claimed.size > 0
      throw error
    }

    const scanForEvidence = async () => {
      if (record.baseline !== null && record.baseline.ok === true && record.baseline.cwdOverflow !== true && samePath(record.baseline.cwd, record.cwd)) {
        return await scanCreateCandidates(record, { requireBaseline: true })
      }
      return { available: false, reason: record.baseline === null ? 'BASELINE_MISSING' : (record.baseline.cwdOverflow === true ? 'BASELINE_OVERFLOW' : 'BASELINE_UNUSABLE'), candidates: [], candidateCount: 0 }
    }

    for (;;) {
      const probe = await probeCreateSession(intended)
      if (probe.status === 'present') {
        const meta = probe.meta
        const baseline = record.baseline
        const baselineUsable = baseline !== null && baseline.ok === true && baseline.cwd !== null && samePath(baseline.cwd, record.cwd)
        const ordinaryOk = isOrdinaryCreateMeta(meta)
        const cwdOk = typeof meta.cwd === 'string' && typeof record.cwd === 'string' && samePath(meta.cwd, record.cwd)
        const baselinePreExisting = baselineUsable && (baseline.cwdSessionIds.includes(intended) || baseline.workspaceSessionIds.includes(intended) || baseline.intendedSessionIdPresent === true)
        const window = createEvidenceWindow(record)
        const createdAt = Number(meta.createdAt)
        const createdAtOk = Number.isFinite(createdAt) && window.lower !== null && createdAt >= window.lower && createdAt <= window.upper
        const presetOk = record.agentPreset === null ? null : (typeof meta.agentPreset === 'string' ? meta.agentPreset === record.agentPreset : null)
        let workspace = null
        if (record.workspaceId !== null) { try { workspace = workspaceRegistryService()?.get(record.workspaceId) ?? null } catch { workspace = null } }
        const workspaceOk = workspace !== null && Array.isArray(workspace.sessionIds) ? workspace.sessionIds.includes(intended) : null
        const evidence = {
          cwdOk, createdAtOk,
          titleOk: null,
          presetOk, workspaceOk,
          baselineDiffOk: baselineUsable ? !baselinePreExisting : null,
          ordinaryOk,
          unique: true,
        }
        if (baselinePreExisting) {
          await persistCreateIdConflict(record, 'INTENDED_ID_PRE_EXISTING', { evidence, nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0 })
        }
        if (!ordinaryOk) await persistCreateIdConflict(record, 'INTENDED_ID_NOT_ORDINARY', { evidence, nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0 })
        if (!cwdOk) await persistCreateIdConflict(record, 'INTENDED_ID_CWD_MISMATCH', { evidence, nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0 })
        if (Number.isFinite(createdAt) && window.lower !== null && createdAt < window.lower) {
          await persistCreateIdConflict(record, 'INTENDED_ID_PRE_EXISTING', { evidence, nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0 })
        }
        if (presetOk === false) await persistCreateIdConflict(record, 'INTENDED_ID_PRESET_MISMATCH', { evidence, nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0 })
        const reconciliation = buildCommittedReconciliation('exact_id', {
          sessionId: intended,
          candidateCount: 1,
          candidateSessionIds: [intended],
          evidence: { ...evidence, unique: true },
        })
        record = normalizeCreateRecord({ ...record, errorCode: null })
        const committed = await commitCommittedCreate(record, {
          sessionId: intended,
          agentPreset: typeof meta.agentPreset === 'string' ? meta.agentPreset : record.agentPreset,
          reconciliation,
          cwd: record.cwd,
        })
        return finishCreateSuccess(committed.record, {
          created: isReplay !== true,
          replay: isReplay === true,
          deduplicated: isReplay === true,
          reconciled: true,
          selection, workspaceTitle: ctx.workspaceTitle, sessionTitle: ctx.sessionTitle,
        })
      }
      if (probe.status === 'unknown') {
        const reconciliation = buildCommittedReconciliation('insufficient', {
          evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: null },
          requiresOwnerConfirmation: false,
        })
        const next = normalizeCreateRecord({ ...record, state: 'uncertain', createPhase: 'native_started', reconciliation, errorCode: lastReason, updatedAt: nowIso(), settledAt: record.settledAt ?? nowIso() })
        await saveCreateRecord(next)
        const error = createUncertainError(next, reconciliation, { reason: lastReason, nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0, requiresOwnerConfirmation: false })
        error.details.probeReason = probe.reason ?? null
        throw error
      }
      // Proven absent. Cross-request check FIRST: any other same-cwd create record (resolved or unresolved)
      // means absence is contaminated (our own native call may still be in flight; another request may own a
      // fresh cwd session), so never auto-adopt and never issue a create retry.
      const otherBefore = createOtherClaims(record.requestId, record.cwd, record.baseline)
      const evidenceResult = await scanForEvidence()
      const otherNow = createOtherClaims(record.requestId, record.cwd, record.baseline)
      if (otherBefore.otherSameCwdCount > 0 || otherNow.otherSameCwdCount > 0) {
        const candidates = evidenceResult.available === true ? evidenceResult.candidates : []
        await blockedByOtherCreate(otherNow.otherSameCwdCount > 0 ? otherNow : otherBefore, candidates)
      }
      // Independent native sessions can be created in the same workspace while
      // our create is in flight. Even one matching candidate is not proof of ownership.
      if (evidenceResult.available === true && evidenceResult.candidateCount > 0) {
        const ids = evidenceResult.candidates.slice(0, CREATE_CANDIDATE_OUTPUT_CAP).map((item) => item.sessionId)
        const reconciliation = buildCommittedReconciliation('ambiguous', {
          candidateCount: evidenceResult.candidateCount,
          candidateSessionIds: ids,
          evidence: { cwdOk: true, createdAtOk: true, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: true, ordinaryOk: true, unique: false },
          requiresOwnerConfirmation: true,
        })
        const next = normalizeCreateRecord({ ...record, state: 'uncertain', sessionId: null, createPhase: 'native_started', reconciliation, errorCode: 'CREATE_AMBIGUOUS', updatedAt: nowIso(), settledAt: record.settledAt ?? nowIso() })
        await saveCreateRecord(next)
        throw createUncertainError(next, reconciliation, { reason: 'CREATE_AMBIGUOUS', nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0, requiresOwnerConfirmation: true })
      }
      if (evidenceResult.available === false && evidenceResult.transient === true) {
        const reconciliation = buildCommittedReconciliation('insufficient', {
          evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: null },
          requiresOwnerConfirmation: false,
        })
        const next = normalizeCreateRecord({ ...record, state: 'uncertain', sessionId: null, createPhase: 'native_started', reconciliation, errorCode: lastReason, updatedAt: nowIso(), settledAt: record.settledAt ?? nowIso() })
        await saveCreateRecord(next)
        const error = createUncertainError(next, reconciliation, { reason: lastReason, nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0, requiresOwnerConfirmation: false })
        error.details.probeReason = evidenceResult.reason ?? null
        throw error
      }
      // Bounded same-id retry only when intended id is proven absent AND no other same-cwd create record exists.
      if (isReplay || record.nativeCreateAttempts >= CREATE_MAX_NATIVE_ATTEMPTS) {
        const reconciliation = buildCommittedReconciliation('not_found', {
          candidateCount: 0,
          evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: null },
          requiresOwnerConfirmation: false,
        })
        const next = normalizeCreateRecord({ ...record, state: 'uncertain', sessionId: null, createPhase: 'native_started', reconciliation, errorCode: lastReason, updatedAt: nowIso(), settledAt: record.settledAt ?? nowIso() })
        await saveCreateRecord(next)
        throw createUncertainError(next, reconciliation, { reason: lastReason, nativeCreateAttempted: nativeAttemptedThisRequest || attemptsThisRequest > 0, requiresOwnerConfirmation: false })
      }
      const preRetry = createOtherClaims(record.requestId, record.cwd, record.baseline)
      if (preRetry.otherSameCwdCount > 0) await blockedByOtherCreate(preRetry, [])
      record = normalizeCreateRecord({
        ...record,
        state: 'pending_create',
        createPhase: 'native_started',
        nativeCreateAttempts: record.nativeCreateAttempts + 1,
        nativeCreateLastStartedAt: nowIso(),
        reconciliation: null,
        errorCode: null,
        updatedAt: nowIso(),
        settledAt: null,
      })
      const preSave = await saveCreateRecord(record)
      if (!preSave.ok) throw new BridgeError(503, 'CREATE_STORE_UNAVAILABLE', 'cannot persist create attempt state before the bounded native retry')
      attemptsThisRequest += 1
      const attempt = await invokeNativeCreate(record, { selection, workspaceTitle: ctx.workspaceTitle })
      if (attempt.kind === 'rejected') {
        // A rejection only settles the second attempt. The first can still commit.
        // Keep the original intendedSessionId and consumed attempt count on disk.
        lastReason = attempt.reason
        continue
      }
      if (attempt.kind === 'returned') {
        if (attempt.sessionId !== record.intendedSessionId) {
          const reconciliation = buildCommittedReconciliation('native_id_mismatch', {
            sessionId: attempt.sessionId,
            candidateCount: 1,
            candidateSessionIds: [attempt.sessionId],
            evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: true },
            requiresOwnerConfirmation: false,
          })
          const committed = await commitCommittedCreate(record, { sessionId: attempt.sessionId, agentPreset: attempt.agentPreset, reconciliation })
          return finishCreateSuccess(committed.record, { created: isReplay !== true, replay: isReplay === true, deduplicated: isReplay === true, reconciled: false, selection, workspaceTitle: ctx.workspaceTitle, sessionTitle: ctx.sessionTitle })
        }
        const committed = await commitCommittedCreate(record, { sessionId: attempt.sessionId, agentPreset: attempt.agentPreset, reconciliation: null })
        return finishCreateSuccess(committed.record, { created: isReplay !== true, replay: isReplay === true, deduplicated: isReplay === true, reconciled: false, selection, workspaceTitle: ctx.workspaceTitle, sessionTitle: ctx.sessionTitle })
      }
      if (attempt.kind === 'attach_failed') {
        const recoveredId = attempt.sessionId ?? record.intendedSessionId
        const sameId = recoveredId === record.intendedSessionId
        const reconciliation = sameId
          ? buildCommittedReconciliation('exact_id', { sessionId: recoveredId, candidateCount: 1, candidateSessionIds: [recoveredId], evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: true } })
          : buildCommittedReconciliation('native_id_mismatch', { sessionId: recoveredId, candidateCount: 1, candidateSessionIds: [recoveredId], evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: true } })
        const committed = await commitCommittedCreate(record, { sessionId: recoveredId, workspaceId: attempt.workspaceId ?? record.workspaceId, reconciliation, attachFailed: true })
        return finishCreateSuccess(committed.record, { created: isReplay !== true, replay: isReplay === true, deduplicated: isReplay === true, reconciled: sameId, selection, workspaceTitle: ctx.workspaceTitle, sessionTitle: ctx.sessionTitle, allowWorkspaceRetry: false })
      }
      lastReason = attempt.code ?? 'CREATE_NATIVE_FAILED'
      record = normalizeCreateRecord({ ...record, errorCode: lastReason, updatedAt: nowIso() })
      // loop: re-probe intended id; absent again with attempts>=2 => not_found unless cross-request block applies.
    }
  }

  /** Legacy record (no intendedSessionId): never auto-adopt, never create retry; candidates only. */
  async function reconcileLegacyCreate(recordInput, ctx) {
    const record = normalizeCreateRecord(recordInput)
    const scan = await scanCreateCandidates(record, { requireBaseline: false })
    let verdict
    let candidates = []
    let candidateCount = 0
    if (scan.available !== true || scan.transient === true) {
      verdict = 'insufficient'
      scan.reason = scan.reason ?? 'EVIDENCE_UNAVAILABLE'
    } else {
      candidates = scan.candidates
      candidateCount = scan.candidateCount
      verdict = candidateCount === 0 ? 'not_found' : (candidateCount === 1 ? 'insufficient' : 'ambiguous')
    }
    const ids = candidates.slice(0, CREATE_CANDIDATE_OUTPUT_CAP).map((item) => item.sessionId)
    const reconciliation = buildCommittedReconciliation(verdict, {
      sessionId: null,
      candidateCount,
      ...(ids.length > 0 ? { candidateSessionIds: ids } : {}),
      evidence: candidateCount > 0
        ? { cwdOk: true, createdAtOk: true, titleOk: record.titleHash !== '' ? true : null, presetOk: null, workspaceOk: null, baselineDiffOk: record.baseline?.ok === true ? true : false, ordinaryOk: true, unique: candidateCount === 1 }
        : { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: null },
      confirmedByOwner: false,
      requiresOwnerConfirmation: true,
    })
    const next = normalizeCreateRecord({
      ...record,
      state: 'uncertain',
      sessionId: null,
      createPhase: 'native_started',
      reconciliation,
      errorCode: record.errorCode ?? 'CREATE_UNCERTAIN',
      updatedAt: nowIso(),
      settledAt: record.settledAt ?? nowIso(),
    })
    await saveCreateRecord(next)
    const reason = verdict === 'not_found' ? 'CREATE_NOT_FOUND' : (verdict === 'ambiguous' ? 'CREATE_AMBIGUOUS' : 'LEGACY_CANDIDATES')
    const error = createUncertainError(next, reconciliation, { reason, nativeCreateAttempted: false, requiresOwnerConfirmation: true })
    if (scan.reason !== null && scan.reason !== undefined) error.details.probeReason = scan.reason
    throw error
  }

  /** Owner-confirmed exact id path (legacy/ambiguous/uncertain): verify strongly, adopt, complete title/model only. */
  async function ownerConfirmCreate(recordInput, ctx, confirmedSessionId) {
    const record = normalizeCreateRecord(recordInput)
    /** Cross-request ownership check: strong claim => claimedByOtherRequest:true + conflictingRequestId;
     *  unresolved same-cwd record or recorded candidate => fail-closed conflict, claimedByOtherRequest:false. */
    const ownershipConflict = () => {
      const other = createOtherClaims(record.requestId, record.cwd, record.baseline)
      const claimedBy = other.claimed.get(confirmedSessionId) ?? null
      if (claimedBy !== null) {
        return {
          kind: 'conflict', reason: 'CONFIRMED_ID_CLAIMED_ELSEWHERE', evidence: null,
          claimedByOtherRequest: true, conflictingRequestId: claimedBy,
          blockedByOtherUnresolvedCreate: other.unresolvedSameCwd.length > 0,
          otherUnresolvedCreateCount: other.unresolvedSameCwd.length,
          otherSameCwdCreateCount: other.otherSameCwdCount,
        }
      }
      if (other.unresolvedSameCwd.length > 0 || other.candidateClaimed.has(confirmedSessionId)) {
        return {
          kind: 'conflict', reason: 'CONFIRMED_ID_CLAIMED_ELSEWHERE', evidence: null,
          claimedByOtherRequest: false,
          blockedByOtherUnresolvedCreate: other.unresolvedSameCwd.length > 0,
          candidateClaimedByOtherRequest: other.candidateClaimed.has(confirmedSessionId),
          otherUnresolvedCreateCount: other.unresolvedSameCwd.length,
          otherSameCwdCreateCount: other.otherSameCwdCount,
        }
      }
      return null
    }
    const reject = async (outcome) => {
      const verdict = outcome.kind === 'conflict' ? 'id_conflict' : (outcome.verdict ?? 'insufficient')
      const ids = outcome.kind === 'conflict' || verdict === 'not_found' ? [confirmedSessionId] : []
      const reconciliation = buildCommittedReconciliation(verdict, {
        sessionId: null,
        candidateCount: ids.length,
        ...(ids.length > 0 ? { candidateSessionIds: ids } : {}),
        evidence: outcome.evidence ?? { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: null },
        confirmedByOwner: false,
        requiresOwnerConfirmation: true,
      })
      const next = normalizeCreateRecord({ ...record, state: 'uncertain', sessionId: null, errorCode: outcome.kind === 'conflict' ? 'CREATE_ID_CONFLICT' : 'CREATE_UNCERTAIN', reconciliation, updatedAt: nowIso(), settledAt: record.settledAt ?? nowIso() })
      await saveCreateRecord(next)
      const extras = {
        ...(outcome.claimedByOtherRequest === true ? { claimedByOtherRequest: true, otherRequestPresent: true } : {}),
        ...(outcome.claimedByOtherRequest === false && outcome.reason === 'CONFIRMED_ID_CLAIMED_ELSEWHERE' ? { claimedByOtherRequest: false } : {}),
        ...(outcome.conflictingRequestId !== undefined && outcome.conflictingRequestId !== null ? { conflictingRequestId: outcome.conflictingRequestId } : {}),
        ...(outcome.blockedByOtherUnresolvedCreate === true ? { blockedByOtherUnresolvedCreate: true } : {}),
        ...(outcome.candidateClaimedByOtherRequest === true ? { candidateClaimedByOtherRequest: true } : {}),
        ...(outcome.otherUnresolvedCreateCount !== undefined ? { otherUnresolvedCreateCount: outcome.otherUnresolvedCreateCount } : {}),
        ...(outcome.otherSameCwdCreateCount !== undefined ? { otherSameCwdCreateCount: outcome.otherSameCwdCreateCount } : {}),
      }
      if (outcome.kind === 'conflict') {
        const err = createConflictError(next, outcome.reason, { confirmedSessionId, evidence: outcome.evidence, nativeCreateAttempted: false, extraDetails: extras })
        err.details.reconciliation = reconciliation
        err.details.confirmedByOwner = false
        err.details.requiresOwnerConfirmation = true
        err.details.ownerConfirmationAllowed = true
        err.details.blockedByOtherCreate = outcome.reason === 'CONFIRMED_ID_CLAIMED_ELSEWHERE'
        throw err
      }
      const err = createUncertainError(next, reconciliation, { reason: outcome.reason, nativeCreateAttempted: false, requiresOwnerConfirmation: true, extraDetails: extras })
      err.details.confirmedByOwner = false
      err.details.ownerConfirmationAllowed = true
      err.details.confirmedSessionId = confirmedSessionId
      if (outcome.probeReason) err.details.probeReason = outcome.probeReason
      throw err
    }
    // Synchronous pre-check: reject an ID strongly claimed by another request (or possibly owned by an
    // unresolved same-cwd create) before any native inspect/adoption.
    const pre = ownershipConflict()
    if (pre !== null) { await reject(pre); return null }
    const verified = await verifyOwnerConfirmedSession(record, confirmedSessionId)
    if (!verified.ok) {
      await reject({
        kind: verified.kind, reason: verified.reason, verdict: verified.verdict, evidence: verified.evidence,
        probeReason: verified.probeReason, claimedByOtherRequest: verified.claimedByOtherRequest,
        conflictingRequestId: verified.conflictingRequestId, blockedByOtherUnresolvedCreate: verified.blockedByOtherUnresolvedCreate,
        candidateClaimedByOtherRequest: verified.candidateClaimedByOtherRequest,
        otherUnresolvedCreateCount: verified.otherUnresolvedCreateCount, otherSameCwdCreateCount: verified.otherSameCwdCreateCount,
      })
      return null
    }
    // Race closure: re-read claims/other same-cwd records AFTER all awaits, synchronously before save/commit.
    const post = ownershipConflict()
    if (post !== null) { await reject(post); return null }
    const evidence = { ...verified.evidence, unique: true }
    const reconciliation = buildCommittedReconciliation('owner_confirmed', {
      sessionId: confirmedSessionId,
      candidateCount: 1,
      candidateSessionIds: [confirmedSessionId],
      evidence,
      confirmedByOwner: true,
      requiresOwnerConfirmation: false,
    })
    const workspaceKnown = record.workspaceId !== null
    const workspaceMembership = workspaceKnown && evidence.workspaceOk === true
    const workspaceWarning = workspaceKnown && !workspaceMembership ? ['WORKSPACE_UNVERIFIED'] : []
    const adopted = normalizeCreateRecord({
      ...record,
      state: 'created',
      sessionId: confirmedSessionId,
      cwd: record.cwd ?? ctx.selection.lexical,
      workspaceId: record.workspaceId,
      agentPreset: record.agentPreset ?? (typeof verified.meta.agentPreset === 'string' ? verified.meta.agentPreset : null),
      createPhase: 'committed',
      createCommittedAt: nowIso(),
      errorCode: null,
      titlePhase: record.titleHash !== '' ? 'pending' : 'not_requested',
      modelPhase: createModelIsExplicit(record) ? 'pending' : (record.modelDefaultSource === null ? 'not_requested' : 'native_default'),
      workspacePhase: workspaceMembership ? 'attached' : (workspaceKnown ? 'uncertain' : 'not_requested'),
      workspaceAttachedAt: workspaceMembership ? (record.workspaceAttachedAt ?? nowIso()) : record.workspaceAttachedAt,
      workspaceErrorCode: workspaceKnown && !workspaceMembership ? 'WORKSPACE_UNVERIFIED' : null,
      warnings: workspaceWarning,
      reconciliation,
      updatedAt: nowIso(),
      settledAt: null,
    })
    const saved = await saveCreateRecord(adopted)
    const recordNow = saved.ok ? saved.record : normalizeCreateRecord({ ...adopted })
    const enriched = await enrichCommittedCreate(recordNow, {
      selection: ctx.selection,
      workspaceTitle: ctx.workspaceTitle,
      sessionTitle: ctx.sessionTitle,
      skipWorkspace: true,
      allowWorkspaceRetry: false,
    })
    return buildCreateSuccessResponse(enriched.record, {
      created: false,
      replay: true,
      deduplicated: true,
      reconciled: true,
      replayable: !enriched.persistFailed,
      modelNative: enriched.modelNative,
      modelMatched: enriched.modelMatched,
      title: enriched.title,
      running: enriched.running,
      workspaceTitle: enriched.workspaceTitle,
    })
  }

  // --- replay created state ---------------------------------------------------

  async function replayCreatedRecord(recordInput, ctx) {
    const record = normalizeCreateRecord(recordInput)
    const registry = workspaceRegistryService()
    if (registry === undefined) throw new BridgeError(503, 'WORKSPACE_SERVICE_UNAVAILABLE', 'workspaceRegistry service is unavailable')
    if (ctx.confirmedSessionId !== null && ctx.confirmedSessionId !== record.sessionId) {
      const other = createOtherClaims(record.requestId, record.cwd, record.baseline)
      const claimedBy = other.claimed.get(ctx.confirmedSessionId) ?? null
      const claimedElsewhere = claimedBy !== null || other.unresolvedSameCwd.length > 0 || other.candidateClaimed.has(ctx.confirmedSessionId)
      const err = createConflictError(record, claimedElsewhere ? 'CONFIRMED_ID_CLAIMED_ELSEWHERE' : 'CONFIRMED_ID_MISMATCH_RECORD', {
        confirmedSessionId: ctx.confirmedSessionId,
        evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: null },
        extraDetails: claimedElsewhere
          ? {
            claimedByOtherRequest: claimedBy !== null,
            ...(claimedBy !== null ? { conflictingRequestId: claimedBy } : {}),
            blockedByOtherUnresolvedCreate: other.unresolvedSameCwd.length > 0,
            otherUnresolvedCreateCount: other.unresolvedSameCwd.length,
          }
          : {},
      })
      err.details.state = record.state
      throw err
    }
    if (typeof record.sessionId !== 'string' || typeof record.cwd !== 'string') {
      throw new BridgeError(409, 'CREATE_STATE_MISMATCH', 'stored create state is incomplete; refusing to replay')
    }
    let summaries
    let inspection
    try {
      summaries = await listAll(controller)
      inspection = await controller.inspect(record.sessionId)
    } catch {
      throw new BridgeError(409, 'CREATE_STATE_MISMATCH', 'created native session cannot be verified; refusing to replay')
    }
    const summary = summaries.find((item) => item.sessionId === record.sessionId)
    if (summary === undefined || !samePath(summary.cwd, record.cwd)) {
      throw new BridgeError(409, 'CREATE_STATE_MISMATCH', 'created native session is missing or its cwd changed')
    }
    if (inspection === null || typeof inspection !== 'object' || inspection.meta?.cwd === undefined || !samePath(inspection.meta.cwd, record.cwd)) {
      throw new BridgeError(409, 'CREATE_STATE_MISMATCH', 'created native session inspect state does not match the stored cwd')
    }
    const enriched = await enrichCommittedCreate(record, {
      selection: ctx.selection,
      workspaceTitle: ctx.workspaceTitle,
      sessionTitle: ctx.sessionTitle,
      skipWorkspace: record.workspacePhase === 'not_requested',
      allowWorkspaceRetry: true,
    })
    const reconciled = ['exact_id', 'owner_confirmed', 'baseline_evidence'].includes(enriched.record.reconciliation?.verdict)
    return buildCreateSuccessResponse(enriched.record, {
      created: false,
      replay: true,
      deduplicated: true,
      reconciled,
      replayable: !enriched.persistFailed,
      modelNative: enriched.modelNative,
      modelMatched: enriched.modelMatched,
      title: enriched.title,
      running: enriched.running,
      workspaceTitle: enriched.workspaceTitle,
    })
  }

  async function handleWorkspaces() {
    const registry = workspaceRegistryService()
    if (registry === undefined) throw new BridgeError(503, 'WORKSPACE_SERVICE_UNAVAILABLE', 'workspaceRegistry service is unavailable in this host')
    const rootsInfo = buildArtifactRoots(cfg, null)
    // Only expose registered workspaces that are currently inside an explicitly allowed root;
    // unauthorized registry entries stay hidden (they still cannot be selected by create).
    const rows = registry.list()
      .filter((workspace) => rootsInfo.workspaceRoots.some((root) => isInsidePath(root, workspace.path)))
      .map((workspace) => ({
        workspaceId: workspace.id,
        path: workspace.path,
        title: workspace.title,
        sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.filter(inSessionScope) : [],
        createdAt: workspace.createdAt ?? null,
        updatedAt: workspace.updatedAt ?? null,
        authorized: true,
      }))
    audit(state, { action: 'workspaces', outcome: 'ok', count: rows.length })
    return {
      workspaces: rows,
      allowedWorkspaceRoots: rootsInfo.workspaceRoots,
      allowWorkspaceCreation: cfg.allowWorkspaceCreation === true,
      createEnabled: true,
    }
  }

  function validateConfirmedSessionIdInput(payload, requestId) {
    if (payload.confirmedSessionId === undefined || payload.confirmedSessionId === null) return null
    const raw = payload.confirmedSessionId
    const valid = typeof raw === 'string'
      && raw === raw.trim()
      && raw.length >= 8 && raw.length <= 200
      && CONFIRMED_SESSION_ID_RE.test(raw)
      && !raw.includes('..') && !raw.includes('/') && !raw.includes('\\')
      && !/[\s\u0000-\u001f\u007f]/.test(raw)
    if (!valid) {
      throw new BridgeError(400, 'CONFIRMED_SESSION_ID_INVALID', 'confirmedSessionId must be one exact native session id (8..200 chars: letters/digits/._:-, no path/whitespace/control characters)', {
        requestId, field: 'confirmedSessionId',
      })
    }
    return raw
  }

  async function handleCreate(payload) {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : ''
    if (!REQUEST_ID_RE.test(requestId)) {
      throw new BridgeError(400, 'BAD_REQUEST_ID', 'create requires requestId matching ^[A-Za-z0-9._:-]{8,100}$')
    }
    if (createStore === null || createStore.corrupt) {
      throw new BridgeError(503, 'CREATE_STORE_UNAVAILABLE', 'create-request idempotency store is unavailable')
    }
    const registry = workspaceRegistryService()
    if (registry === undefined) throw new BridgeError(503, 'WORKSPACE_SERVICE_UNAVAILABLE', 'workspaceRegistry service is unavailable in this host')

    const contractResult = (() => {
      try { return { ok: true, value: validateConfirmedSessionIdInput(payload, requestId) } } catch (error) { return { ok: false, error } }
    })()
    if (!contractResult.ok) throw contractResult.error
    const confirmedSessionId = contractResult.value
    if (cfg.sessionScopeId && confirmedSessionId !== null) {
      throw new BridgeError(403, 'TARGET_DENIED', 'this installation cannot adopt other sessions')
    }

    const workspaceIdRaw = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : ''
    const cwdRaw = typeof payload.cwd === 'string' ? payload.cwd.trim() : ''
    if ((workspaceIdRaw === '') === (cwdRaw === '')) {
      throw new BridgeError(400, 'CREATE_TARGET_REQUIRED', 'create requires exactly one of workspaceId or cwd')
    }
    let sessionTitle
    if (payload.sessionTitle !== undefined) {
      if (typeof payload.sessionTitle !== 'string' || payload.sessionTitle.trim() === '' || payload.sessionTitle.trim().length > 200
        || /[\u0000-\u001f\u007f]/.test(payload.sessionTitle)) {
        throw new BridgeError(400, 'TITLE_INVALID', 'sessionTitle must be a non-empty single-line string of at most 200 characters')
      }
      sessionTitle = payload.sessionTitle.trim()
    }
    let workspaceTitle
    if (payload.workspaceTitle !== undefined) {
      if (typeof payload.workspaceTitle !== 'string' || payload.workspaceTitle.trim() === '' || payload.workspaceTitle.trim().length > 200
        || /[\u0000-\u001f\u007f]/.test(payload.workspaceTitle)) {
        throw new BridgeError(400, 'WORKSPACE_TITLE_INVALID', 'workspaceTitle must be a non-empty single-line string of at most 200 characters')
      }
      workspaceTitle = payload.workspaceTitle.trim()
    }
    let agentPreset
    if (payload.agentPreset !== undefined) {
      if (typeof payload.agentPreset !== 'string' || payload.agentPreset.trim() === '' || payload.agentPreset.trim().length > 100
        || /[\u0000-\u001f\u007f]/.test(payload.agentPreset)) {
        throw new BridgeError(400, 'AGENT_PRESET_INVALID', 'agentPreset must be a non-empty single-line string of at most 100 characters')
      }
      agentPreset = payload.agentPreset.trim()
    }
    const createWorkspace = payload.createWorkspace === true
    if (sessionTitle !== undefined && typeof controller.rename !== 'function') {
      throw new BridgeError(503, 'NATIVE_RENAME_UNAVAILABLE', 'sessionController.rename is unavailable; repeating the create without sessionTitle may work')
    }
    const requestedModel = parseModelSelectionInput(payload.model, 'model', { optional: true })
    if (requestedModel !== undefined) assertSessionLocalModelSelectionSupported()

    let selection
    if (workspaceIdRaw !== '') {
      const workspace = registry.get(workspaceIdRaw)
      if (workspace === undefined) throw new BridgeError(404, 'WORKSPACE_NOT_FOUND', 'no registered workspace has this workspaceId')
      const checked = await validateWorkspacePath(workspace.path, { allowCreate: false })
      selection = { targetKind: 'workspaceId', workspace, cwd: checked.cwd, lexical: checked.lexical, createNew: false }
    } else {
      const checked = await validateWorkspacePath(cwdRaw, { allowCreate: createWorkspace })
      let workspace = null
      if (checked.exists) {
        try { workspace = (await registry.resolveByPath(checked.cwd)) ?? null } catch { workspace = null }
      }
      selection = { targetKind: 'cwd', workspace, cwd: checked.cwd, lexical: checked.lexical, createNew: checked.createNew }
    }

    const payloadHash = sha256Hex(JSON.stringify({
      workspaceId: workspaceIdRaw !== '' ? workspaceIdRaw : null,
      cwd: normalizePathForCompare(selection.lexical),
      createWorkspace,
      sessionTitle: sessionTitle ?? null,
      workspaceTitle: workspaceTitle ?? null,
      agentPreset: agentPreset ?? null,
      model: requestedModel ?? null,
    }))

    const activeClaim = operationClaims.get(requestId)
    if (activeClaim !== undefined) {
      if (activeClaim.kind !== 'create' || activeClaim.payloadHash !== payloadHash) {
        throw operationConflictError(requestId, 'create', activeClaim.kind)
      }
      return await joinCreateClaim(activeClaim)
    }

    // Serialize ALL same-requestId create requests (fresh + replay/reconcile) under one claim so an
    // uncertain record cannot be reconciled/retried concurrently into two native creates.
    let settleCreate
    const flightPromise = new Promise((resolvePromise) => { settleCreate = resolvePromise })
    let createClaim
    {
      const acquired = acquireOperationClaim({ requestId, kind: 'create', payloadHash })
      createClaim = acquired.claim
      if (acquired.existing) return await joinCreateClaim(createClaim)
      createClaim.promise = flightPromise
    }
    let flightOutcome
    try {
      const existing = createStore.get(requestId)
      if (existing !== undefined) {
        if (cfg.sessionScopeId && existing.sessionScopeId !== cfg.sessionScopeId) {
          throw new BridgeError(403, 'TARGET_DENIED', 'create belongs to another installation')
        }
        if (existing.payloadHash !== payloadHash) {
          throw new BridgeError(409, 'CREATE_REQUEST_ID_CONFLICT', 'requestId was already used for a different create payload', { requestId })
        }
        const replayCtx = { selection, sessionTitle, workspaceTitle, agentPreset, confirmedSessionId, isReplay: true }
        let result
        if (existing.state === 'created') result = await replayCreatedRecord(existing, replayCtx)
        else if (confirmedSessionId !== null) result = await ownerConfirmCreate(existing, replayCtx, confirmedSessionId)
        else if (normalizeCreateSessionIdValue(existing.intendedSessionId) !== null) result = await reconcileIntendedCreate(existing, replayCtx)
        else result = await reconcileLegacyCreate(existing, replayCtx)
        flightOutcome = { ok: true, value: result }
        return result
      }
      if (confirmedSessionId !== null) {
        throw new BridgeError(400, 'CONFIRMED_SESSION_ID_UNEXPECTED', 'confirmedSessionId is only valid when replaying an existing pending/uncertain/created create request; it was not used for this fresh create', {
          requestId, field: 'confirmedSessionId',
        })
      }

      // Resolve the effective model plan (explicit task model > plugin defaultModel > native default).
      const modelPlan = { requested: null, resolved: null, defaultSource: 'native', apply: false, catalogListed: null }
      if (requestedModel !== undefined) {
        modelPlan.requested = requestedModel
        modelPlan.defaultSource = 'task'
      } else if (cfg.defaultModelError !== null) {
        throw new BridgeError(409, 'MODEL_DEFAULT_UNAVAILABLE', 'configured plugin defaultModel is invalid; refusing to fall back to the native default', { source: 'plugin', reason: cfg.defaultModelError })
      } else if (cfg.defaultModel !== null) {
        modelPlan.requested = { ...cfg.defaultModel }
        modelPlan.defaultSource = 'plugin'
      }
      if (modelPlan.requested !== null) {
        assertSessionLocalModelSelectionSupported()
        let catalog
        try {
          catalog = await loadModelCatalog()
        } catch (error) {
          if (modelPlan.defaultSource === 'plugin') {
            throw new BridgeError(409, 'MODEL_DEFAULT_UNAVAILABLE', 'configured plugin defaultModel cannot be validated because the native model catalog is unavailable', { source: 'plugin', reason: error instanceof BridgeError ? error.code : 'MODEL_CATALOG_UNAVAILABLE' })
          }
          throw error
        }
        try {
          const resolved = await resolveRequestedModel(modelPlan.requested, catalog, modelPlan.defaultSource)
          modelPlan.resolved = { ...resolved.selection }
          modelPlan.catalogListed = true
          modelPlan.apply = true
        } catch (error) {
          if (modelPlan.defaultSource === 'plugin') {
            throw new BridgeError(409, 'MODEL_DEFAULT_UNAVAILABLE', 'configured plugin defaultModel is not available in the native model catalog', {
              source: 'plugin', reason: error instanceof BridgeError ? error.code : 'MODEL_DEFAULT_UNAVAILABLE',
              ...(error instanceof BridgeError && error.details?.provider !== undefined ? { provider: error.details.provider } : {}),
              ...(error instanceof BridgeError && error.details?.model !== undefined ? { model: error.details.model } : {}),
            })
          }
          throw error
        }
      } else if (typeof controller.modelCatalog === 'function') {
        try {
          const catalog = await loadModelCatalog()
          modelPlan.resolved = catalog.default === null ? null : { ...catalog.default }
          if (modelPlan.resolved !== null) modelPlan.catalogListed = catalogEntry(catalog, modelPlan.resolved) !== null
        } catch { modelPlan.resolved = null; modelPlan.catalogListed = null }
      }

      // 1) Pre-create baseline snapshot (before any pending record or native create).
      const intendedSessionId = `session-${randomUUID()}`
      const baseline = await captureCreateBaseline({ requestId, intendedSessionId, cwd: selection.lexical, sessionTitle, selection })
      if (baseline.intendedSessionIdPresent === true) {
        throw new BridgeError(409, 'CREATE_ID_CONFLICT', 'the intended native session id already exists in the pre-create baseline; refusing to create/adopt', {
          requestId, state: 'none', reason: 'INTENDED_ID_IN_BASELINE', intendedSessionId,
          nativeCreateAttempted: false, nativeCreateAttempts: 0, sideEffectPossible: false, retryable: false, safeToRetrySameRequestId: false, ownerConfirmationAllowed: false,
        })
      }
      // 2) Pre-create intended-id inspect: never call native create when the exact id already exists.
      try {
        await inspectCreateSession(intendedSessionId, { timeoutMs: cfg.createTimeoutMs })
        // inspect returned a live/persisted session for the freshly generated id: conflict, never adopt.
        throw new BridgeError(409, 'CREATE_ID_CONFLICT', 'the intended native session id already exists; refusing to create/adopt', {
          requestId, state: 'none', reason: 'INTENDED_ID_ALREADY_EXISTS', intendedSessionId,
          nativeCreateAttempted: false, nativeCreateAttempts: 0, sideEffectPossible: false, retryable: false, safeToRetrySameRequestId: false, ownerConfirmationAllowed: false,
        })
      } catch (error) {
        if (error instanceof BridgeError && error.code === 'CREATE_ID_CONFLICT') throw error
        if (!isNativeSessionNotFound(error)) {
          throw new BridgeError(503, 'CREATE_BASELINE_UNAVAILABLE', 'could not verify that the intended native session id is absent; no native create was attempted', {
            requestId,
            stage: 'id_precheck', reason: error instanceof BridgeError ? error.code : 'INSPECT_FAILED',
            nativeCreateAttempted: false, sideEffectPossible: false, retryable: true, safeToRetrySameRequestId: true,
            hint: 'retry the same requestId after native inspect recovers; no pending record or native create exists',
          })
        }
      }

      // 3) Persist pending_create with intendedSessionId + baseline + first-attempt timestamps BEFORE native create.
      const startedAt = nowIso()
      let pending = normalizeCreateRecord({
        requestId,
        sessionScopeId: cfg.sessionScopeId,
        payloadHash,
        state: 'pending_create',
        sessionId: null,
        intendedSessionId,
        nativeCreateAttempts: 1,
        nativeCreateStartedAt: startedAt,
        nativeCreateLastStartedAt: startedAt,
        createPhase: 'native_started',
        baseline,
        cwd: selection.lexical,
        workspaceId: selection.workspace?.id ?? (workspaceIdRaw !== '' ? workspaceIdRaw : null),
        agentPreset: agentPreset ?? null,
        modelRequested: modelPlan.requested,
        modelResolved: modelPlan.resolved,
        modelDefaultSource: modelPlan.defaultSource,
        titleHash: sessionTitle !== undefined ? sha256Hex(sessionTitle) : '',
        errorCode: null,
        createdAt: startedAt,
        updatedAt: startedAt,
        settledAt: null,
      })
      try {
        createStore.put(pending)
        createStore.persist()
      } catch (error) {
        createStore.delete(requestId)
        throw error instanceof BridgeError ? error : new BridgeError(503, 'CREATE_STORE_UNAVAILABLE', 'cannot persist create pending state')
      }
      audit(state, { action: 'create', phase: 'pending', status: 'pending_create', requestId })

      // 4) First explicit-id native create attempt.
      const ctx = { selection, sessionTitle, workspaceTitle, agentPreset, confirmedSessionId: null, isReplay: false }
      const attempt = await invokeNativeCreate(pending, { selection, workspaceTitle })
      if (attempt.kind === 'rejected') {
        try { createStore.delete(requestId); createStore.persist() } catch { /* ignore */ }
        audit(state, { action: 'create', phase: 'rejected', status: 'rejected', requestId, errorCode: attempt.reason })
        throw new BridgeError(409, 'CREATE_NATIVE_REJECTED', 'native create was rejected before session creation; the pending record was cleared and the same requestId may be retried fresh', {
          requestId, state: 'none', reason: attempt.reason, nativeCreateAttempted: true, sideEffectPossible: false, retryable: true, safeToRetrySameRequestId: true,
          workspaceRegistrationPossible: selection.targetKind === 'cwd' && selection.createNew !== true && pending.workspaceId !== null,
          hint: 'retry the same requestId + payload; no session side effect occurred and no record remains (an idempotent workspace registration from a cwd-existing target may remain)',
        })
      }
      if (attempt.kind === 'returned') {
        const sameId = attempt.sessionId === intendedSessionId
        const reconciliation = sameId
          ? null
          : buildCommittedReconciliation('native_id_mismatch', {
            sessionId: attempt.sessionId, candidateCount: 1, candidateSessionIds: [attempt.sessionId],
            evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: true },
          })
        const committed = await commitCommittedCreate(pending, {
          sessionId: attempt.sessionId,
          agentPreset: attempt.agentPreset,
          reconciliation,
        })
        const result = await finishCreateSuccess(committed.record, {
          created: true, replay: false, deduplicated: false, reconciled: false,
          selection, workspaceTitle, sessionTitle,
        })
        audit(state, { action: 'create', phase: 'created', status: 'created', requestId, sessionId: attempt.sessionId })
        flightOutcome = { ok: true, value: result }
        return result
      }
      if (attempt.kind === 'attach_failed') {
        const recoveredId = attempt.sessionId ?? intendedSessionId
        const sameId = recoveredId === intendedSessionId
        const reconciliation = sameId
          ? buildCommittedReconciliation('exact_id', { sessionId: recoveredId, candidateCount: 1, candidateSessionIds: [recoveredId], evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: true } })
          : buildCommittedReconciliation('native_id_mismatch', { sessionId: recoveredId, candidateCount: 1, candidateSessionIds: [recoveredId], evidence: { cwdOk: null, createdAtOk: null, titleOk: null, presetOk: null, workspaceOk: null, baselineDiffOk: null, ordinaryOk: null, unique: true } })
        const committed = await commitCommittedCreate(pending, { sessionId: recoveredId, workspaceId: attempt.workspaceId ?? pending.workspaceId, reconciliation, attachFailed: true })
        const result = await finishCreateSuccess(committed.record, {
          created: true, replay: false, deduplicated: false, reconciled: sameId,
          selection, workspaceTitle, sessionTitle, allowWorkspaceRetry: false,
        })
        audit(state, { action: 'create', phase: 'created', status: sameId ? 'reconciled' : 'native_id_mismatch', requestId, sessionId: recoveredId })
        flightOutcome = { ok: true, value: result }
        return result
      }
      // Timeout/throw/lost receipt: reconcile by exact intended id (and baseline evidence) before any retry.
      pending = normalizeCreateRecord({ ...pending, errorCode: attempt.code ?? 'CREATE_NATIVE_FAILED', updatedAt: nowIso() })
      await saveCreateRecord(pending)
      audit(state, { action: 'create', phase: 'reconciled', status: 'reconciling', requestId, errorCode: pending.errorCode })
      const result = await reconcileIntendedCreate(pending, ctx)
      flightOutcome = { ok: true, value: result }
      return result
    } catch (error) {
      flightOutcome = { ok: false, error }
      throw error
    } finally {
      releaseOperationClaim(createClaim)
      settleCreate(flightOutcome ?? { ok: false, error: new BridgeError(500, 'INTERNAL', 'create aborted') })
    }
  }

  // Native runtime control: queue / steering / withdraw / promote / stop / continue
  // -------------------------------------------------------------------------

  function controlCapabilitySummary(caps = controlCapabilities()) {
    return {
      queue: caps.nativeQueue,
      steer: caps.nativeSteer,
      withdraw: caps.nativeWithdraw,
      promote: caps.nativePromote,
      stop: caps.nativeStop,
      continue: caps.nativeContinue,
      pause: false,
      resume: false,
    }
  }

  function controlCapabilities() {
    const hasPrompt = typeof controller.prompt === 'function'
    const hasUpdateQueue = typeof controller.updateQueue === 'function'
    const hasCancel = typeof controller.cancel === 'function'
    const hasResolve = typeof controller.resolveAgent === 'function'
    const hasInspect = typeof controller.inspect === 'function'
    const hasList = typeof controller.list === 'function'
    return {
      nativeQueue: hasPrompt && hasInspect && hasList,
      nativeSteer: hasPrompt && hasInspect,
      nativeQueueUpdate: hasUpdateQueue && hasInspect,
      nativeWithdraw: hasUpdateQueue && hasInspect,
      nativePromote: hasUpdateQueue && hasPrompt && hasInspect,
      nativeStop: hasCancel && hasResolve && hasInspect,
      nativeContinue: hasPrompt && hasInspect,
      nativePause: false,
      nativeResume: false,
      continueKind: 'new_turn_with_explicit_prompt',
      queueSemantics: {
        nextTurnFifo: true,
        oneNextTurnPerTurn: true,
        steeringNextStep: true,
        cancelKeepsInbox: hasCancel,
        promptRequestIdIdempotent: true,
      },
      sourceVerified: {
        inboxSpliceEvent: 'agent/inbox/spliced',
        promptModes: ['queue', 'steer'],
        queueMutationActions: ['edit', 'remove', 'steer'],
        pauseResumeAbsentInSessionController: true,
        goalPauseResumeIsDifferentConcept: true,
      },
      unsupported: [
        { feature: 'pause', code: 'NATIVE_PAUSE_UNSUPPORTED', reason: 'DSH 0.2.0-rc.2 has no session/turn pause method; goal pause/resume is a different concept' },
        { feature: 'resume', code: 'NATIVE_RESUME_UNSUPPORTED', reason: 'no frozen-turn resume exists; continue is a new native turn with an explicit prompt' },
      ],
    }
  }

  function assertControlSessionAuthorized(session) {
    const roots = buildArtifactRoots(cfg, session.cwd)
    if (!roots.cwdAuthorized) {
      throw new BridgeError(403, 'CONTROL_SESSION_NOT_AUTHORIZED', 'control target workspace is not inside allowedWorkspaceRoots')
    }
  }

  function assertOrdinaryControlSession(metaOrAgent) {
    const origin = metaOrAgent?.origin ?? metaOrAgent?.session?.header?.origin
    if (origin === 'subagent') {
      throw new BridgeError(403, 'CONTROL_SUBAGENT_UNSUPPORTED', 'runtime control supports ordinary sessions only')
    }
  }

  async function resolveControlTarget(rawTarget) {
    const resolved = await resolveTarget(rawTarget)
    assertControlSessionAuthorized(resolved.session)
    assertOrdinaryControlSession(resolved.session)
    return resolved
  }

  async function inspectControlSession(sessionId) {
    let inspection
    try {
      inspection = await controller.inspect(sessionId, AbortSignal.timeout(INSPECT_TIMEOUT_MS))
    } catch (error) {
      if (error instanceof BridgeError) throw error
      throw nativeReadError(error, {
        codeTimeout: 'CONTROL_INSPECT_TIMEOUT', codeFailed: 'CONTROL_INSPECT_FAILED',
        timeoutMs: INSPECT_TIMEOUT_MS, timeoutKind: 'inspect', stage: 'inspect', sessionId,
        timeoutMessage: 'could not inspect the session for runtime control: native inspect timed out',
        failedMessage: 'could not inspect the session for runtime control',
      })
    }
    if (inspection === null || typeof inspection !== 'object' || !Array.isArray(inspection.events)) {
      throw new BridgeError(502, 'CONTROL_INSPECT_FAILED', 'session inspect returned invalid state', {
        stage: 'inspect', sessionId, errorClass: 'NATIVE_ERROR', retryable: true,
      })
    }
    return {
      meta: inspection.meta !== null && typeof inspection.meta === 'object' ? inspection.meta : {},
      events: inspection.events,
      analysis: analyzeControlEvents(inspection.events),
    }
  }

  function controlLifecycleEntries(record, analysis) {
    const entries = []
    const push = (state, seq, extra = {}) => {
      if (Number.isInteger(seq)) entries.push({ state, seq, ...extra })
    }
    if (record.action === 'stop') {
      if (record.acceptedSeq !== null) push('stop_accepted', record.acceptedSeq, { turn: record.expectedTurn })
      const turn = record.expectedTurn !== null ? analysis.turns.get(record.expectedTurn) : undefined
      if (turn !== undefined && Number.isInteger(turn.endSeq)) {
        push('turn_ended', turn.endSeq, { turn: turn.turn, reasonKind: turn.reasonKind })
      }
      return entries.sort((a, b) => a.seq - b.seq)
    }
    const targetId = record.action === 'withdraw' || record.action === 'promote' ? record.targetRequestId : record.requestId
    const st = targetId !== null ? analysis.byRequestId.get(targetId) : undefined
    if (st === undefined) return entries
    for (const insertion of st.insertions) {
      push(insertion.target === 'next-step' ? 'steering_queued' : 'queued', insertion.seq, {
        target: insertion.target, nativeMessageId: st.messageId,
      })
    }
    for (const removal of st.removals) {
      if (removal.outcome === 'canceled') {
        push('removed_canceled', removal.seq, { target: removal.target, nativeMessageId: st.messageId })
      } else {
        push('claimed', removal.seq, { target: removal.target, turn: st.claimedTurn, nativeMessageId: st.messageId })
      }
    }
    if (st.deliveredSeq !== null) {
      push('delivered', st.deliveredSeq, {
        turn: st.deliveredTurn, target: st.deliveryTarget, nativeMessageId: st.messageId,
        steering: st.deliveryTarget === 'next-step',
      })
    }
    if (st.deliveredTurn !== null) {
      const turn = analysis.turns.get(st.deliveredTurn)
      if (turn !== undefined && Number.isInteger(turn.endSeq)) {
        push('turn_ended', turn.endSeq, { turn: turn.turn, reasonKind: turn.reasonKind })
      }
    }
    return entries.sort((a, b) => a.seq - b.seq)
  }

  function observeControlRecord(record, analysis) {
    const activeTurn = analysis.activeTurn === null ? null : {
      turn: analysis.activeTurn.turn, startSeq: analysis.activeTurn.startSeq, step: analysis.activeTurn.step,
    }
    const result = {
      requestId: record.requestId,
      action: record.action,
      sessionId: record.sessionId,
      recordedState: record.state,
      state: record.state,
      nativeAccepted: record.nativeAccepted,
      observed: true,
      liveAvailable: true,
      messageObserved: false,
      expectedTurn: record.expectedTurn,
      expectedRequestId: record.expectedRequestId,
      targetRequestId: record.targetRequestId,
      afterStopRequestId: record.afterStopRequestId,
      nativeMessageId: record.nativeMessageId,
      nativeTarget: record.nativeTarget,
      nativeTurn: null,
      turn: null,
      turnEnded: false,
      turnEndReasonKind: null,
      queued: false,
      steeringQueued: false,
      claimed: false,
      started: false,
      delivered: false,
      completed: false,
      aborted: false,
      withdrawn: false,
      targetTurnMatched: null,
      continuation: null,
      paused: false,
      nativePaused: false,
      pauseSupported: false,
      resumeSupported: false,
      stopKind: null,
      queuePreserved: null,
      pendingQueueAhead: null,
      activeTurn,
      lifecycle: controlLifecycleEntries(record, analysis),
      nextSeq: analysis.lastSeq,
    }

    if (record.action === 'stop') {
      result.stopKind = 'native_cancel_keep_inbox'
      result.nativeAccepted = record.nativeAccepted
      result.turn = record.expectedTurn
      const turn = record.expectedTurn !== null ? analysis.turns.get(record.expectedTurn) : undefined
      result.turnEnded = turn !== undefined && Number.isInteger(turn.endSeq)
      result.turnEndReasonKind = result.turnEnded ? turn.reasonKind : null
      result.nativeTurn = record.expectedTurn
      result.aborted = result.turnEnded && turn.reasonKind === 'aborted'
      result.completed = result.turnEnded && turn.reasonKind === 'completed'
      result.started = result.turnEnded
      result.delivered = result.turnEnded
      result.pendingQueueAhead = analysis.inbox['next-turn'].length + analysis.inbox['next-step'].length
      result.queuePreserved = result.pendingQueueAhead > 0
      const accepted = record.nativeAccepted === true
      // 'stopped' requires BOTH a confirmed native cancel (nativeAccepted===true) AND an observed aborted
      // turn end. A turn that aborts without confirmed bridge cancel must never be attributed as a bridge stop
      // (e.g. a pending stop record whose turn is aborted externally => stop_uncertain / turn_aborted_unattributed).
      if (result.aborted && accepted) result.state = 'stopped'
      else if (result.aborted) result.state = 'stop_uncertain'
      else if (result.turnEnded) result.state = turn.reasonKind === 'completed' ? 'turn_completed' : 'stop_uncertain'
      else result.state = accepted ? 'stop_accepted' : record.state
      return result
    }

    if (record.action === 'withdraw' || record.action === 'promote') {
      const targetId = record.targetRequestId
      const st = targetId !== null ? analysis.byRequestId.get(targetId) : undefined
      result.nativeMessageId = st?.messageId ?? record.nativeMessageId
      if (st === undefined) {
        result.state = record.state
        result.withdrawConfirmed = record.state === 'withdrawn'
        result.promoteConfirmed = ['steering_queued', 'delivered', 'completed'].includes(record.state)
        return result
      }
      result.nativeMessageId = st.messageId
      result.messageObserved = true
      result.queued = st.pending && st.pendingTarget === 'next-turn'
      result.steeringQueued = st.pending && st.pendingTarget === 'next-step'
      result.claimed = st.claimedSeq !== null
      result.delivered = st.deliveredSeq !== null
      result.started = result.claimed || result.delivered
      result.withdrawn = !st.pending && !result.delivered && !result.claimed && st.canceledSeq !== null
      result.nativeTarget = st.pendingTarget ?? st.claimedTarget ?? st.lastTarget
      result.turn = st.deliveredTurn ?? st.claimedTurn ?? activeTurn?.turn ?? null
      result.nativeTurn = st.deliveredTurn ?? st.claimedTurn ?? null
      if (st.deliveredSeq !== null) {
        const turn = analysis.turns.get(st.deliveredTurn)
        result.turnEnded = turn !== undefined && Number.isInteger(turn.endSeq)
        result.turnEndReasonKind = result.turnEnded ? turn.reasonKind : null
        result.completed = result.turnEnded && turn.reasonKind === 'completed'
        result.aborted = result.turnEnded && turn.reasonKind === 'aborted'
      }
      if (record.action === 'withdraw') {
        result.state = result.withdrawn
          ? 'withdrawn'
          : (result.delivered || result.claimed
            ? 'too_late'
            : (st.pending ? (record.state === 'pending_control' ? 'pending_control' : 'withdraw_accepted') : (record.state === 'too_late' ? 'too_late' : record.state)))
        result.withdrawConfirmed = result.state === 'withdrawn'
      } else {
        result.targetTurnMatched = record.expectedTurn === null
          ? null
          : (result.delivered
            ? st.deliveredTurn === record.expectedTurn
            : (result.claimed
              ? st.claimedTurn === record.expectedTurn
              : (result.steeringQueued && activeTurn?.turn === record.expectedTurn)))
        result.state = result.delivered
          ? (result.completed ? 'completed' : (result.turnEnded ? (result.aborted ? 'aborted' : 'turn_ended') : 'delivered'))
          : (result.steeringQueued
            ? 'steering_queued'
            : (result.claimed
              ? 'claimed'
              : (result.withdrawn
                ? 'not_promoted'
                : (result.queued ? (record.nativeAccepted === true ? 'promote_accepted' : record.state) : record.state))))
        result.promoteConfirmed = result.delivered || result.steeringQueued
      }
      return result
    }

    // Prompt-based queue / steer / continue.
    const st = analysis.byRequestId.get(record.requestId)
    if (st === undefined) {
      result.state = record.state
      return result
    }
    result.nativeAccepted = true
    result.nativeMessageId = st.messageId
    result.messageObserved = true
    result.nativeTarget = st.pendingTarget ?? st.claimedTarget ?? st.lastTarget
    result.queued = st.pending && st.pendingTarget === 'next-turn'
    result.steeringQueued = st.pending && st.pendingTarget === 'next-step'
    result.claimed = st.claimedSeq !== null
    result.delivered = st.deliveredSeq !== null
    result.started = result.claimed || result.delivered
    result.withdrawn = !st.pending && !result.delivered && !result.claimed && st.canceledSeq !== null
    if (st.deliveredSeq !== null) {
      result.turn = st.deliveredTurn
      result.nativeTurn = st.deliveredTurn
      const turn = analysis.turns.get(st.deliveredTurn)
      result.turnEnded = turn !== undefined && Number.isInteger(turn.endSeq)
      result.turnEndReasonKind = result.turnEnded ? turn.reasonKind : null
      result.completed = result.turnEnded && turn.reasonKind === 'completed'
      result.aborted = result.turnEnded && turn.reasonKind === 'aborted'
      result.claimed = true
      result.started = true
    } else if (st.claimedSeq !== null) {
      result.turn = st.claimedTurn
      result.nativeTurn = st.claimedTurn
    }
    if (record.action === 'steer') {
      result.targetTurnMatched = record.expectedTurn === null
        ? null
        : (result.delivered
          ? result.turn === record.expectedTurn
          : (result.claimed
            ? result.turn === record.expectedTurn
            : (result.steeringQueued && activeTurn?.turn === record.expectedTurn)))
    }
    if (record.action === 'continue') {
      const stopRecord = record.afterStopRequestId !== null && controlStore !== null ? controlStore.get(record.afterStopRequestId) : undefined
      const previousTurn = stopRecord?.expectedTurn ?? null
      const newTurn = result.delivered && previousTurn !== null ? result.turn > previousTurn : null
      result.continuation = {
        kind: 'new_turn_with_explicit_prompt',
        afterStopRequestId: record.afterStopRequestId,
        previousTurn,
        nativePaused: false,
        resumedAbortedTurn: false,
        newTurn,
      }
      result.targetTurnMatched = newTurn
    }
    if (result.delivered) {
      result.state = result.completed ? 'completed' : (result.turnEnded ? (result.aborted ? 'aborted' : 'turn_ended') : 'delivered')
    } else if (result.claimed) {
      result.state = 'claimed'
    } else if (result.steeringQueued) {
      result.state = 'steering_queued'
    } else if (result.queued) {
      result.state = 'queued'
    } else if (result.withdrawn) {
      result.state = 'withdrawn'
    } else {
      result.state = record.state === 'pending_control' ? 'pending_control' : record.state
    }
    return result
  }

  function sanitizeQueue(analysis) {
    const mapItem = (message, index, target) => {
      const requestId = messageRequestId(message)
      const op = requestId !== null && controlStore !== null ? controlStore.get(requestId) : undefined
      const managed = op !== undefined && CONTROL_PROMPT_ACTIONS.has(op.action)
      return {
        position: index,
        target,
        nativeMessageId: message.id,
        requestId,
        managed,
        managedAction: managed ? op.action : null,
        sourceKind: typeof message.source?.kind === 'string' ? message.source.kind : null,
        textLength: messageTextLength(message),
      }
    }
    return {
      nextTurn: analysis.inbox['next-turn'].map((message, index) => mapItem(message, index, 'next-turn')),
      nextStep: analysis.inbox['next-step'].map((message, index) => mapItem(message, index, 'next-step')),
    }
  }

  function controlProgressObserved(observation) {
    if (observation.liveAvailable === false) return true
    if (observation.action === 'stop') return observation.turnEnded === true
    if (observation.action === 'withdraw') return observation.withdrawn === true || observation.delivered === true || observation.claimed === true || observation.state === 'too_late'
    if (observation.action === 'promote') return observation.delivered === true || observation.turnEnded === true || observation.withdrawn === true || observation.steeringQueued === true
    return observation.delivered === true || observation.withdrawn === true || observation.turnEnded === true
  }

  function observationFailure(record, failure) {
    const empty = observeControlRecord(record, analyzeControlEvents([]))
    empty.observed = false
    empty.liveAvailable = false
    empty.lifecycle = []
    empty.nextSeq = null
    empty.state = record.state
    if (failure !== null && failure !== undefined) {
      const timeout = CONTROL_READ_TIMEOUT_CODES.has(failure.code)
      empty.observationError = {
        code: failure.code ?? 'CONTROL_INSPECT_FAILED',
        message: failure.message ?? 'could not inspect the session for runtime control',
        errorClass: timeout ? 'TIMEOUT' : (failure.details?.errorClass ?? 'NATIVE_ERROR'),
        serverBusy: timeout,
        retryable: failure.details?.retryable !== false,
        ...(Number.isFinite(failure.details?.timeoutMs) ? { timeoutMs: failure.details.timeoutMs } : {}),
      }
      empty.serverBusy = timeout
    }
    return empty
  }

  async function controlObservationForRecord(record) {
    let inspection
    try {
      inspection = await inspectControlSession(record.sessionId)
    } catch (error) {
      return observationFailure(record, error instanceof BridgeError ? error : new BridgeError(502, 'CONTROL_INSPECT_FAILED', 'could not inspect the session for runtime control'))
    }
    const origin = inspection.meta?.origin
    const metaCwd = inspection.meta?.cwd
    if (origin === 'subagent' || (typeof metaCwd === 'string' && metaCwd !== '' && !buildArtifactRoots(cfg, metaCwd).cwdAuthorized)) {
      return observationFailure(record, null)
    }
    const observation = observeControlRecord(record, inspection.analysis)
    observation.meta = inspection.meta
    return observation
  }

  // -------------------------------------------------------------------------
  // 0.7 stop-incident recovery helpers: admission visibility, attribution, retry bounds
  // -------------------------------------------------------------------------

  function controlAdmissionFor(requestId) {
    return controlAdmissionStore !== null && !controlAdmissionStore.corrupt ? controlAdmissionStore.get(requestId) : undefined
  }

  function controlIntentHash({ action, target, text, expectedTurn, expectedRequestId, targetRequestId, afterStopRequestId }) {
    const textActions = CONTROL_PROMPT_ACTIONS.has(action)
    return sha256Hex(JSON.stringify({
      action,
      targetHash: typeof target === 'string' && target !== '' ? sha256Hex(target) : null,
      textHash: textActions ? sha256Hex(text) : null,
      textLength: textActions ? text.length : 0,
      expectedTurn: expectedTurn ?? null,
      expectedRequestId: expectedRequestId ?? null,
      targetRequestId: targetRequestId ?? null,
      afterStopRequestId: afterStopRequestId ?? null,
    }))
  }

  /**
   * Durable native-cancel-attempted marker. It is persisted (synchronously) immediately before
   * controller.cancel, so once nativeCancelCalled is true a replay/query must never call cancel again.
   * Legacy 0.7 control records without an admission record are derived conservatively from existing fields.
   */
  function deriveStopNativeCancelCalled(record, admission) {
    if (admission !== undefined && admission !== null) {
      if (admission.nativeCancelCalled === true || record.nativeAccepted === true) return true
      if (record.state === 'stop_accepted') return true
      return false
    }
    if (record.nativeAccepted === true) return true
    if (record.state === 'stop_accepted' || record.state === 'stopped') return true
    if (record.state === 'stop_uncertain' && record.errorCode === 'CONTROL_CANCEL_UNCERTAIN') return true
    return false
  }

  function deriveNativeFlags(record, admission) {
    if (record.action === 'stop') {
      const nativeCancelCalled = deriveStopNativeCancelCalled(record, admission)
      return { nativeCancelCalled, nativeMutationAttempted: nativeCancelCalled || (admission !== undefined && admission.nativeMutationAttempted === true) }
    }
    if (admission !== undefined && admission !== null) {
      return { nativeCancelCalled: false, nativeMutationAttempted: admission.nativeMutationAttempted === true || record.nativeAccepted === true }
    }
    const attemptedStates = new Set(['uncertain', 'accepted', 'queued', 'steering_queued', 'claimed', 'delivered', 'completed', 'aborted', 'failed_turn', 'blocked', 'turn_ended', 'withdrawn', 'too_late', 'withdraw_accepted', 'promote_accepted', 'not_promoted', 'steer_unavailable', 'turn_completed', 'failed'])
    return { nativeCancelCalled: false, nativeMutationAttempted: record.nativeAccepted === true || attemptedStates.has(record.state) }
  }

  /** When the current inspect is unavailable, never report 'stopped'/'turn_completed' as if freshly observed. */
  function publicObservationState(record, observation) {
    if (observation.observed === false || observation.liveAvailable === false) {
      if (record.action === 'stop') {
        if (record.state === 'stopped') return record.nativeAccepted === true ? 'stop_accepted' : 'stop_uncertain'
        if (record.state === 'turn_completed') return 'stop_uncertain'
      }
      return record.state
    }
    return observation.state
  }

  function stopReceiptExtras(record, observation, flags) {
    if (record.action !== 'stop') return { stopAttribution: null, stopConfirmed: false, turnAbortedUnattributed: false }
    const observed = observation.observed !== false && observation.liveAvailable !== false
    const accepted = observation.nativeAccepted === true
    const ended = observation.turnEnded === true && observed
    const aborted = ended && observation.turnEndReasonKind === 'aborted'
    let stopAttribution = null
    if (!observed) stopAttribution = CONTROL_STOP_ATTRIBUTION.observationUnavailable
    else if (aborted && accepted) stopAttribution = CONTROL_STOP_ATTRIBUTION.confirmedAborted
    else if (aborted) stopAttribution = CONTROL_STOP_ATTRIBUTION.abortedUnattributed
    else if (ended) {
      if (observation.turnEndReasonKind === 'completed') {
        stopAttribution = accepted ? CONTROL_STOP_ATTRIBUTION.acceptedCompleted : CONTROL_STOP_ATTRIBUTION.completedWithoutCancel
      } else {
        stopAttribution = accepted ? CONTROL_STOP_ATTRIBUTION.acceptedOtherEnd : CONTROL_STOP_ATTRIBUTION.endedWithoutCancel
      }
    } else if (accepted) stopAttribution = CONTROL_STOP_ATTRIBUTION.acceptedAwaitingEnd
    else if (flags.nativeCancelCalled) stopAttribution = CONTROL_STOP_ATTRIBUTION.cancelUncertain
    else if (observation.nativeAccepted === false || record.nativeAccepted === false) stopAttribution = CONTROL_STOP_ATTRIBUTION.guardRejected
    else stopAttribution = CONTROL_STOP_ATTRIBUTION.notAttempted
    return {
      stopAttribution,
      stopConfirmed: observed && aborted && accepted && observation.state === 'stopped',
      turnAbortedUnattributed: aborted && !accepted,
    }
  }

  /**
   * Same-requestId stop recovery flags, shared by status receipts and error details so both stay consistent:
   * - cancel attempted/uncertain, stop_failed, ended turns (incl. turn_aborted_unattributed), and
   *   SESSION_NOT_RUNNING/TURN_MISMATCH/REQUEST_MISMATCH guard rejections are NOT retryable/safe;
   * - a pending/pre-cancel record where replay may still perform the single guarded cancel is retryable/safe
   *   (e.g. CONTROL_AGENT_UNAVAILABLE observed before any native cancel).
   */
  function stopRetryFlags(record, flags, { state, stopAttribution, turnEnded }) {
    const no = { retryable: false, safeToRetrySameRequestId: false }
    if (record.action !== 'stop') return { retryable: false, safeToRetrySameRequestId: true }
    if (flags.nativeCancelCalled === true) return no
    if (record.state === 'stop_failed') return no
    if (['stopped', 'stop_accepted', 'turn_completed'].includes(state)) return no
    if (turnEnded === true) return no
    if ([CONTROL_STOP_ATTRIBUTION.abortedUnattributed, CONTROL_STOP_ATTRIBUTION.endedWithoutCancel, CONTROL_STOP_ATTRIBUTION.completedWithoutCancel].includes(stopAttribution)) return no
    if (['SESSION_NOT_RUNNING', 'TURN_MISMATCH', 'REQUEST_MISMATCH'].includes(record.errorCode)) return no
    if (['pending_control', 'stop_uncertain', 'stop_accepted'].includes(record.state)) return { retryable: true, safeToRetrySameRequestId: true }
    return no
  }

  function controlReceipt(record, observation, { afterSeq = null, waitedMs = 0, timedOut = false } = {}) {
    const entries = Array.isArray(observation.lifecycle) ? observation.lifecycle : []
    const lifecycle = afterSeq === null ? entries : entries.filter((entry) => Number(entry.seq) > afterSeq)
    const admission = controlAdmissionFor(record.requestId)
    const flags = deriveNativeFlags(record, admission)
    const observed = observation.observed !== false && observation.liveAvailable !== false
    const state = publicObservationState(record, observation)
    const stopExtras = stopReceiptExtras(record, observation, flags)
    const observationError = observation.observationError ?? null
    const serverBusy = observation.serverBusy === true || observationError?.serverBusy === true
    const operationState = state === 'uncertain' || state === 'stop_uncertain' || record.state === 'uncertain' || record.state === 'stop_uncertain' ? 'uncertain' : 'admitted'
    const retryFlags = stopRetryFlags(record, flags, { state, stopAttribution: stopExtras.stopAttribution, turnEnded: observation.turnEnded === true })
    return {
      requestId: record.requestId,
      action: record.action,
      sessionId: record.sessionId,
      state,
      recordedState: record.state,
      operationState,
      admissionState: admission !== undefined ? admission.state : 'admitted',
      admissionStage: admission !== undefined ? admission.stage : null,
      admissionPersisted: admission !== undefined,
      controlRecordPersisted: true,
      recordPersisted: true,
      nativeAccepted: observation.nativeAccepted === true ? true : observation.nativeAccepted === false ? false : null,
      nativeCancelCalled: flags.nativeCancelCalled,
      nativeMutationAttempted: flags.nativeMutationAttempted,
      stopAttribution: stopExtras.stopAttribution,
      stopConfirmed: stopExtras.stopConfirmed,
      turnAbortedUnattributed: stopExtras.turnAbortedUnattributed,
      observed: observation.observed !== false,
      liveAvailable: observation.liveAvailable !== false,
      serverBusy,
      observationError,
      retryable: retryFlags.retryable,
      safeToRetrySameRequestId: retryFlags.safeToRetrySameRequestId,
      automaticRetry: false,
      attempts: admission !== undefined ? admission.attempts : null,
      maxAttempts: admission !== undefined ? admission.maxAttempts : CONTROL_ADMISSION_MAX_ATTEMPTS,
      attemptsRemaining: admission !== undefined ? Math.max(0, admission.maxAttempts - admission.attempts) : null,
      messageObserved: observation.messageObserved === true,
      nativeMessageId: observation.nativeMessageId ?? null,
      nativeTarget: observation.nativeTarget ?? null,
      nativeTurn: observation.nativeTurn ?? null,
      turn: observation.turn ?? null,
      expectedTurn: record.expectedTurn,
      expectedRequestId: record.expectedRequestId,
      targetRequestId: record.targetRequestId,
      afterStopRequestId: record.afterStopRequestId,
      queued: observation.queued === true,
      steeringQueued: observation.steeringQueued === true,
      claimed: observation.claimed === true,
      started: observation.started === true,
      delivered: observation.delivered === true,
      completed: observation.completed === true,
      aborted: observation.aborted === true,
      withdrawn: observation.withdrawn === true,
      withdrawConfirmed: observation.withdrawConfirmed === true,
      promoteConfirmed: observation.promoteConfirmed === true,
      turnEnded: observation.turnEnded === true,
      turnEndReasonKind: observation.turnEndReasonKind ?? null,
      targetTurnMatched: observation.targetTurnMatched ?? null,
      continuation: observation.continuation ?? null,
      paused: false,
      nativePaused: false,
      pauseSupported: false,
      resumeSupported: false,
      stopKind: observation.stopKind ?? null,
      queuePreserved: observation.queuePreserved ?? null,
      pendingQueueAhead: observation.pendingQueueAhead ?? null,
      activeTurn: observation.activeTurn ?? null,
      errorCode: record.errorCode ?? null,
      lifecycle,
      afterSeq,
      nextSeq: observation.nextSeq ?? null,
      waitedMs,
      timedOut: timedOut === true,
      stoppedWaiting: timedOut === true,
      observedAt: nowIso(),
    }
  }

  function admissionPublicState(admission) {
    if (admission.state === 'admitting') {
      return admission.stage === 'inspect'
        ? { state: 'inspect_pending', operationState: 'inspect_pending' }
        : { state: 'unadmitted', operationState: 'unadmitted' }
    }
    if (admission.state === 'admitted') {
      return { state: admission.action === 'stop' ? 'stop_uncertain' : 'uncertain', operationState: 'uncertain' }
    }
    return admission.serverBusy === true
      ? { state: 'server_busy', operationState: 'unadmitted' }
      : { state: 'unadmitted', operationState: 'unadmitted' }
  }

  function admissionReceipt(admission, { afterSeq = null, waitedMs = 0, timedOut = false } = {}) {
    const mapped = admissionPublicState(admission)
    const inFlight = admission.state === 'admitting'
    const orphanedAdmitted = admission.state === 'admitted'
    const attempts = admission.attempts
    const attemptsRemaining = Math.max(0, admission.maxAttempts - attempts)
    const retryable = admission.state === 'unadmitted' && admission.final !== true && attempts < admission.maxAttempts
      && admission.nativeMutationAttempted !== true && admission.nativeCancelCalled !== true
    const stopAttribution = admission.action !== 'stop'
      ? null
      : (orphanedAdmitted
        ? (admission.nativeCancelCalled ? CONTROL_STOP_ATTRIBUTION.cancelUncertain : CONTROL_STOP_ATTRIBUTION.notAttempted)
        : null)
    const errorCode = orphanedAdmitted ? 'CONTROL_ADMISSION_STATE_UNSAFE' : admission.errorCode
    const errorClass = orphanedAdmitted ? 'ADMISSION' : admission.errorClass
    return {
      requestId: admission.requestId,
      action: admission.action,
      sessionId: admission.sessionId,
      state: mapped.state,
      recordedState: admission.state,
      operationState: mapped.operationState,
      admissionState: admission.state,
      admissionStage: admission.stage,
      admissionPersisted: true,
      controlRecordPersisted: false,
      recordPersisted: false,
      inFlight,
      final: orphanedAdmitted ? true : admission.final === true,
      observed: false,
      liveAvailable: false,
      serverBusy: admission.serverBusy === true,
      observationError: null,
      retryable: orphanedAdmitted || inFlight ? false : retryable,
      safeToRetrySameRequestId: orphanedAdmitted || inFlight ? false : retryable,
      automaticRetry: false,
      attempts,
      maxAttempts: admission.maxAttempts,
      attemptsRemaining,
      retryExhausted: attempts >= admission.maxAttempts && admission.final !== true,
      errorCode,
      errorClass,
      nativeAccepted: admission.nativeAccepted ?? null,
      nativeCancelCalled: admission.nativeCancelCalled === true,
      nativeMutationAttempted: admission.nativeMutationAttempted === true,
      stopAttribution,
      stopConfirmed: false,
      turnAbortedUnattributed: false,
      turnEnded: false,
      turnEndReasonKind: null,
      turn: null,
      expectedTurn: admission.expectedTurn,
      expectedRequestId: admission.expectedRequestId,
      targetRequestId: admission.targetRequestId,
      afterStopRequestId: admission.afterStopRequestId,
      messageObserved: false,
      nativeMessageId: null,
      nativeTarget: null,
      nativeTurn: null,
      queued: false,
      steeringQueued: false,
      claimed: false,
      started: false,
      delivered: false,
      completed: false,
      aborted: false,
      withdrawn: false,
      withdrawConfirmed: false,
      promoteConfirmed: false,
      targetTurnMatched: null,
      continuation: null,
      paused: false,
      nativePaused: false,
      pauseSupported: false,
      resumeSupported: false,
      stopKind: admission.action === 'stop' ? 'native_cancel_keep_inbox' : null,
      queuePreserved: null,
      pendingQueueAhead: null,
      activeTurn: null,
      lifecycle: [],
      afterSeq,
      nextSeq: null,
      waitedMs,
      timedOut: timedOut === true,
      stoppedWaiting: timedOut === true,
      observedAt: nowIso(),
    }
  }

  const ADMISSION_FINAL_MESSAGES = {
    TARGET_DENIED: 'target session is on the bridge deny list',
    TARGET_NOT_FOUND: 'no session has this exact id or exact title; the original target string is not stored or echoed',
    CONTROL_SESSION_NOT_AUTHORIZED: 'control target workspace is not inside allowedWorkspaceRoots',
    CONTROL_SUBAGENT_UNSUPPORTED: 'runtime control supports ordinary sessions only',
    SESSION_ARCHIVED: 'target session is archived; unarchive it before sending or controlling',
    SESSION_NOT_RUNNING: 'no active turn is available for the requested runtime control',
    TURN_MISMATCH: 'the session is no longer in the expected active turn',
    REQUEST_MISMATCH: 'the expected requestId is not part of the active turn',
    QUEUE_ITEM_NOT_FOUND: 'target queue item was not observed in the native inbox/events',
    QUEUE_ITEM_UNMANAGED: 'targetRequestId is not a bridge-managed queued/steered operation',
    QUEUE_ITEM_NOT_PENDING: 'target queue item is no longer pending; it cannot be mutated',
    QUEUE_ITEM_ALREADY_WITHDRAWN: 'target queue item was already withdrawn; it cannot be mutated',
    QUEUE_ITEM_ALREADY_STEERING: 'target queue item is already pending as steering (next-step)',
    CONTROL_RECOVERY_UNSAFE: 'control recovery refused; the stored operation cannot be safely retried',
    CONTROL_REQUEST_ID_CONFLICT: 'requestId was already used for a different runtime-control action or parameters',
  }

  /** Reproduce a FINAL policy/guard refusal for the same requestId without consuming attempts or touching native state. */
  function finalAdmissionError(admission) {
    const code = admission.errorCode ?? 'CONTROL_RECOVERY_UNSAFE'
    const status = Number.isInteger(admission.errorStatus)
      ? admission.errorStatus
      : (admission.errorClass === 'POLICY' ? (code === 'TARGET_NOT_FOUND' ? 404 : 403) : 409)
    const stored = admission.errorDetails !== null && typeof admission.errorDetails === 'object' && !Array.isArray(admission.errorDetails) ? admission.errorDetails : {}
    return new BridgeError(status, code, ADMISSION_FINAL_MESSAGES[code] ?? 'runtime-control admission was refused; this requestId is final and no native mutation was attempted', {
      ...stored,
      requestId: admission.requestId,
      action: admission.action,
      stage: 'pre_admission',
      admissionStage: admission.stage ?? 'inspect',
      operationState: 'unadmitted',
      admissionState: 'unadmitted',
      final: true,
      finalRefusalReplayed: true,
      serverBusy: false,
      errorClass: admission.errorClass ?? 'GUARD',
      retryable: false,
      retryExhausted: false,
      safeToRetrySameRequestId: false,
      automaticRetry: false,
      attempts: admission.attempts,
      maxAttempts: admission.maxAttempts,
      attemptsRemaining: Math.max(0, admission.maxAttempts - admission.attempts),
      nativeCancelCalled: false,
      nativeMutationAttempted: false,
      nativeAccepted: null,
      recordPersisted: false,
      controlRecordPersisted: false,
      admissionPersisted: true,
      ...(admission.sessionId !== null ? { sessionId: admission.sessionId } : {}),
      ...(code === 'TARGET_NOT_FOUND' ? { targetOmitted: true } : {}),
    })
  }

  function inflightAdmissionReceipt(claim, requestId, { afterSeq = null } = {}) {
    const synthetic = normalizeControlAdmissionRecord({
      requestId,
      action: claim.action ?? 'queue',
      intentHash: claim.intentHash ?? '',
      targetHash: null,
      state: 'admitting',
      stage: 'target_resolve',
      attempts: 1,
      createdAt: claim.startedAt ?? nowIso(),
      updatedAt: claim.startedAt ?? nowIso(),
    })
    const receipt = admissionReceipt(synthetic, { afterSeq, waitedMs: 0, timedOut: false })
    receipt.admissionPersisted = false
    receipt.final = false
    return receipt
  }

  async function waitForControlProgress(record, { waitSeconds, afterSeq = null }) {
    const startedAtMs = Date.now()
    let observation = await controlObservationForRecord(record)
    if (waitSeconds <= 0) return { observation, waitedMs: 0, timedOut: false }
    const deadline = startedAtMs + waitSeconds * 1000
    while (true) {
      const entries = Array.isArray(observation.lifecycle) ? observation.lifecycle : []
      const hasFresh = afterSeq !== null && entries.some((entry) => Number(entry.seq) > afterSeq)
      const done = observation.liveAvailable === false || hasFresh || controlProgressObserved(observation)
      if (done) return { observation, waitedMs: Date.now() - startedAtMs, timedOut: false }
      if (Date.now() >= deadline) return { observation, waitedMs: Date.now() - startedAtMs, timedOut: true }
      await sleep(CONTROL_POLL_INTERVAL_MS)
      observation = await controlObservationForRecord(record)
    }
  }

  function controlPayloadHash({ action, sessionId, text, expectedTurn, expectedRequestId, targetRequestId, afterStopRequestId }) {
    const textActions = CONTROL_PROMPT_ACTIONS.has(action)
    return sha256Hex(JSON.stringify({
      action,
      sessionId,
      textHash: textActions ? sha256Hex(text) : null,
      textLength: textActions ? text.length : 0,
      expectedTurn: expectedTurn ?? null,
      expectedRequestId: expectedRequestId ?? null,
      targetRequestId: targetRequestId ?? null,
      afterStopRequestId: afterStopRequestId ?? null,
    }))
  }

  function recordControlObservation(record, observation) {
    const next = { ...record, updatedAt: nowIso() }
    if (CONTROL_STATES.has(observation.state)) next.state = observation.state
    if (observation.nativeAccepted === true) next.nativeAccepted = true
    else if (observation.nativeAccepted === false && next.nativeAccepted === null) next.nativeAccepted = false
    if (typeof observation.nativeMessageId === 'string' && observation.nativeMessageId !== '') next.nativeMessageId = observation.nativeMessageId
    if (observation.nativeTarget === 'next-turn' || observation.nativeTarget === 'next-step') next.nativeTarget = observation.nativeTarget
    if (Number.isInteger(observation.turn) && observation.turn >= 0) next.nativeTurn = observation.turn
    if (typeof observation.turnEndReasonKind === 'string') next.turnEndReason = observation.turnEndReasonKind
    if (CONTROL_TERMINAL_STATES.has(next.state) || (observation.action === 'stop' && observation.turnEnded === true)) {
      next.settledAt = next.settledAt ?? nowIso()
    }
    return normalizeControlRecord(next)
  }

  function persistControlRecord(record) {
    if (controlStore === null || controlStore.corrupt) {
      throw new BridgeError(503, 'CONTROL_STORE_UNAVAILABLE', 'control-operation store is unavailable')
    }
    try {
      controlStore.put(record)
      controlStore.persist()
    } catch (error) {
      if (error instanceof BridgeError) throw error
      throw new BridgeError(503, 'CONTROL_STORE_UNAVAILABLE', 'cannot persist control-operation state')
    }
  }

  function persistAdmission(record) {
    if (controlAdmissionStore === null || controlAdmissionStore.corrupt) {
      throw new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'control admission store is unavailable')
    }
    const previous = controlAdmissionStore.get(record.requestId)
    try {
      controlAdmissionStore.put(record)
      controlAdmissionStore.persist()
      return controlAdmissionStore.get(record.requestId)
    } catch (error) {
      try {
        if (previous === undefined) controlAdmissionStore.delete(record.requestId)
        else controlAdmissionStore.put(previous)
      } catch { /* in-memory rollback is best-effort; corrupt flag still fails closed */ }
      if (error instanceof BridgeError) throw error
      throw new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'cannot persist control admission state')
    }
  }

  function tryPersistAdmission(record) {
    try { return persistAdmission(record) } catch { return null }
  }

  /**
   * Durably record (synchronously, before the native call) that a native mutation is being attempted.
   * For stop this sets nativeCancelCalled=true immediately before controller.cancel; if the admission
   * write fails the caller must not invoke the native mutation. Falls back to synthesizing an admission
   * record from a legacy 0.7 control record when none exists yet.
   */
  function markNativeMutation(record, { cancelCalled = false } = {}) {
    if (controlAdmissionStore === null || controlAdmissionStore.corrupt) {
      throw new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'control admission store is unavailable; refusing to call native mutation')
    }
    let admission = controlAdmissionStore.get(record.requestId)
    if (admission === undefined) {
      admission = normalizeControlAdmissionRecord({
        requestId: record.requestId,
        action: record.action,
        intentHash: '',
        targetHash: null,
        payloadHash: record.payloadHash,
        sessionId: record.sessionId,
        expectedTurn: record.expectedTurn,
        expectedRequestId: record.expectedRequestId,
        targetRequestId: record.targetRequestId,
        afterStopRequestId: record.afterStopRequestId,
        state: 'admitted',
        stage: 'native',
        attempts: 1,
        nativeAccepted: record.nativeAccepted,
        createdAt: record.createdAt,
        updatedAt: nowIso(),
      })
    }
    return persistAdmission({
      ...admission,
      state: 'admitted',
      stage: 'native',
      nativeMutationAttempted: true,
      nativeCancelCalled: cancelCalled || admission.nativeCancelCalled === true,
      updatedAt: nowIso(),
    })
  }

  function markNativeAccepted(record, accepted = true) {
    const admission = controlAdmissionFor(record.requestId)
    if (admission === undefined) return
    tryPersistAdmission({
      ...admission,
      state: 'admitted',
      stage: 'native',
      nativeMutationAttempted: true,
      nativeAccepted: accepted === true,
      updatedAt: nowIso(),
    })
  }

  /** Enrich a post-admission stop guard/cancel failure with explicit recovery/attribution fields. */
  function stopGuardError(error, failed) {
    const admission = controlAdmissionFor(failed.requestId)
    const flags = deriveNativeFlags(failed, admission)
    const base = error instanceof BridgeError ? error : new BridgeError(502, 'CONTROL_CANCEL_UNCERTAIN', 'native cancel failed unexpectedly')
    const baseDetails = base.details !== null && typeof base.details === 'object' && !Array.isArray(base.details) ? base.details : {}
    const serverBusy = CONTROL_READ_TIMEOUT_CODES.has(base.code) || baseDetails.errorClass === 'TIMEOUT'
    const cancelUncertain = base.code === 'CONTROL_CANCEL_UNCERTAIN'
    const stopAttribution = flags.nativeCancelCalled
      ? CONTROL_STOP_ATTRIBUTION.cancelUncertain
      : (failed.state === 'stop_failed' ? CONTROL_STOP_ATTRIBUTION.notAttempted : CONTROL_STOP_ATTRIBUTION.guardRejected)
    const retryFlags = stopRetryFlags(failed, flags, { state: failed.state, stopAttribution, turnEnded: false })
    return new BridgeError(base.status, base.code, base.message, {
      ...baseDetails,
      requestId: failed.requestId,
      action: 'stop',
      sessionId: failed.sessionId,
      state: failed.state,
      recordedState: failed.state,
      operationState: 'uncertain',
      admissionState: 'admitted',
      admissionStage: admission !== undefined ? admission.stage : null,
      admissionPersisted: admission !== undefined,
      recordPersisted: true,
      controlRecordPersisted: true,
      nativeCancelCalled: flags.nativeCancelCalled,
      nativeMutationAttempted: flags.nativeMutationAttempted,
      nativeAccepted: failed.nativeAccepted,
      stopAttribution,
      stopConfirmed: false,
      turnAbortedUnattributed: false,
      turnEnded: false,
      turnEndReasonKind: null,
      // A cancel/guard failure happens after a live precheck/snapshot, so the live session was observed
      // (turnEnded remains false; attribution is still cancel-outcome/guard, never a stopped success).
      observed: true,
      liveAvailable: true,
      serverBusy,
      errorClass: serverBusy ? 'TIMEOUT' : (cancelUncertain ? 'ADMISSION' : 'GUARD'),
      retryable: retryFlags.retryable,
      safeToRetrySameRequestId: retryFlags.safeToRetrySameRequestId,
      automaticRetry: false,
      attempts: admission !== undefined ? admission.attempts : null,
      maxAttempts: admission !== undefined ? admission.maxAttempts : CONTROL_ADMISSION_MAX_ATTEMPTS,
      errorCode: base.code,
      ...(serverBusy ? {
        timeoutKind: baseDetails.timeoutKind ?? 'inspect',
        timeoutMs: baseDetails.timeoutMs ?? INSPECT_TIMEOUT_MS,
        nativeErrorName: baseDetails.nativeErrorName ?? 'TimeoutError',
      } : {}),
    })
  }

  /** A stop whose final state is stop_uncertain is never a successful stop; return explicit 502 uncertainty. */
  function stopUncertainError(record, receipt, flags) {
    const code = flags.nativeCancelCalled === true ? 'CONTROL_CANCEL_UNCERTAIN' : 'CONTROL_STOP_UNCERTAIN'
    const retryFlags = stopRetryFlags(record, flags, {
      state: receipt.state,
      stopAttribution: receipt.stopAttribution,
      turnEnded: receipt.turnEnded === true,
    })
    return new BridgeError(502, code, code === 'CONTROL_CANCEL_UNCERTAIN'
      ? 'native cancel was attempted but is not confirmed and the turn end is not observed as aborted; this is not a successful stop; query control-status and do not retry native cancel'
      : 'the turn ended/aborted without a confirmed bridge native cancel; the stop is unattributed and not a confirmed stop', {
      requestId: record.requestId,
      action: 'stop',
      sessionId: record.sessionId,
      state: receipt.state,
      recordedState: record.state,
      operationState: 'uncertain',
      admissionState: 'admitted',
      admissionPersisted: receipt.admissionPersisted === true,
      recordPersisted: true,
      controlRecordPersisted: true,
      nativeCancelCalled: flags.nativeCancelCalled === true,
      nativeMutationAttempted: flags.nativeMutationAttempted === true,
      nativeAccepted: receipt.nativeAccepted,
      stopAttribution: receipt.stopAttribution,
      stopConfirmed: false,
      turnAbortedUnattributed: receipt.turnAbortedUnattributed === true,
      turnEnded: receipt.turnEnded === true,
      turnEndReasonKind: receipt.turnEndReasonKind ?? null,
      expectedTurn: record.expectedTurn,
      turn: receipt.turn ?? record.expectedTurn,
      observed: receipt.observed === true,
      liveAvailable: receipt.liveAvailable === true,
      serverBusy: receipt.serverBusy === true,
      errorClass: receipt.serverBusy === true ? 'TIMEOUT' : 'ADMISSION',
      retryable: retryFlags.retryable,
      safeToRetrySameRequestId: retryFlags.safeToRetrySameRequestId,
      automaticRetry: false,
      attempts: receipt.attempts ?? null,
      maxAttempts: receipt.maxAttempts ?? CONTROL_ADMISSION_MAX_ATTEMPTS,
      errorCode: code,
      ...(receipt.observationError ? { observationError: receipt.observationError } : {}),
    })
  }

  /**
   * F1: a stop replay whose current observation is unavailable must NEVER return 200 with
   * pending_control/stop_uncertain/stop_failed (client would exit 0 and misread it as success).
   * Only already-observed terminal/accepted states may return 200 while unobserved; everything else
   * gets an explicit 504/502 observation error (control-status stays 200 read-only).
   */
  function stopObservationUnavailableError(record, observation, flags, admission) {
    const observationError = observation.observationError ?? {
      code: 'CONTROL_INSPECT_FAILED', message: 'could not inspect the session for runtime control',
      errorClass: 'NATIVE_ERROR', serverBusy: false, retryable: true,
    }
    const code = observationError.code === 'CONTROL_INSPECT_TIMEOUT' ? 'CONTROL_INSPECT_TIMEOUT' : 'CONTROL_INSPECT_FAILED'
    const status = code === 'CONTROL_INSPECT_TIMEOUT' ? 504 : 502
    const state = record.state
    const stopAttribution = CONTROL_STOP_ATTRIBUTION.observationUnavailable
    const retryFlags = stopRetryFlags(record, flags, { state, stopAttribution, turnEnded: false })
    return new BridgeError(status, code, 'stop replay cannot observe the turn right now; this replay did not call native cancel and is not a confirmed stop; query /v1/control-status', {
      requestId: record.requestId,
      action: 'stop',
      sessionId: record.sessionId,
      state,
      recordedState: record.state,
      operationState: state === 'uncertain' || state === 'stop_uncertain' ? 'uncertain' : 'admitted',
      stage: 'replay_observation',
      admissionState: 'admitted',
      admissionPersisted: admission !== undefined,
      recordPersisted: true,
      controlRecordPersisted: true,
      nativeCancelCalled: flags.nativeCancelCalled === true,
      nativeMutationAttempted: flags.nativeMutationAttempted === true,
      nativeAccepted: record.nativeAccepted,
      stopAttribution,
      stopConfirmed: false,
      turnAbortedUnattributed: false,
      turnEnded: false,
      turnEndReasonKind: null,
      observed: false,
      liveAvailable: false,
      serverBusy: observationError.serverBusy === true,
      observationError,
      errorClass: observationError.serverBusy === true ? 'TIMEOUT' : 'NATIVE_ERROR',
      retryable: retryFlags.retryable,
      safeToRetrySameRequestId: retryFlags.safeToRetrySameRequestId,
      automaticRetry: false,
      attempts: admission !== undefined ? admission.attempts : null,
      maxAttempts: admission !== undefined ? admission.maxAttempts : CONTROL_ADMISSION_MAX_ATTEMPTS,
      errorCode: code,
      hint: 'no native mutation was performed by this replay; query /v1/control-status (read-only) and only treat state stopped as a confirmed stop',
    })
  }

  /**
   * Replay precheck read failures (timeout / 5xx read failure / store unavailability) must not be
   * converted into stop_uncertain / CONTROL_RECOVERY_UNSAFE or persisted; only deterministic 4xx
   * precheck refusals are terminal for that replay. Returns null for deterministic refusals.
   */
  function replayPrecheckFailure(record, error, { admission, flags }) {
    if (!(error instanceof BridgeError) || error.status < 500) return null
    const baseDetails = error.details !== null && typeof error.details === 'object' && !Array.isArray(error.details) ? error.details : {}
    const timeout = CONTROL_READ_TIMEOUT_CODES.has(error.code) || baseDetails.errorClass === 'TIMEOUT'
    return new BridgeError(error.status, error.code, error.message, {
      ...baseDetails,
      requestId: record.requestId,
      action: record.action,
      sessionId: record.sessionId,
      stage: 'replay_precheck',
      admissionStage: 'inspect',
      state: record.state,
      recordedState: record.state,
      operationState: record.state === 'uncertain' || record.state === 'stop_uncertain' ? 'uncertain' : 'admitted',
      admissionState: admission !== undefined ? admission.state : 'admitted',
      admissionPersisted: admission !== undefined,
      recordPersisted: true,
      controlRecordPersisted: true,
      serverBusy: timeout,
      errorClass: timeout ? 'TIMEOUT' : 'NATIVE_ERROR',
      ...(timeout ? {
        timeoutKind: baseDetails.timeoutKind ?? 'inspect',
        timeoutMs: baseDetails.timeoutMs ?? INSPECT_TIMEOUT_MS,
        nativeErrorName: baseDetails.nativeErrorName ?? 'TimeoutError',
      } : {}),
      retryable: true,
      retryableSameRequestId: true,
      safeToRetrySameRequestId: true,
      automaticRetry: false,
      nativeCancelCalled: flags.nativeCancelCalled === true,
      nativeMutationAttempted: flags.nativeMutationAttempted === true,
      nativeAccepted: record.nativeAccepted,
      stopAttribution: null,
      stopConfirmed: false,
      turnAbortedUnattributed: false,
      attempts: admission !== undefined ? admission.attempts : null,
      maxAttempts: admission !== undefined ? admission.maxAttempts : CONTROL_ADMISSION_MAX_ATTEMPTS,
      errorCode: error.code,
    })
  }

  /**
   * Classify a pre-admission failure and persist it keyed by the same requestId.
   * Transient read/server-busy failures (timeouts, non-timeout native list/inspect failures, store
   * failures) may be retried with the same requestId up to CONTROL_ADMISSION_MAX_ATTEMPTS total.
   * Policy/guard refusals are FINAL for that requestId (retryable:false, final:true); a repeated
   * same-ID POST returns the same final refusal without consuming attempts or touching native state.
   */
  async function recordAdmissionFailure(admission, error, { stage, sessionId = null } = {}) {
    let admissionNow = admission
    if (admissionNow !== undefined) {
      const stored = controlAdmissionFor(admissionNow.requestId)
      if (stored !== undefined) admissionNow = stored
    }
    const base = error instanceof BridgeError ? error : null
    const code = base !== null ? base.code : 'CONTROL_ADMISSION_FAILED'
    const status = base !== null ? base.status : 502
    const message = base !== null
      ? (code === 'TARGET_NOT_FOUND' ? 'no session has this exact id or exact title; the original target string is not stored or echoed' : base.message)
      : 'runtime-control admission failed before any native mutation'
    const baseDetails = base !== null && base.details !== null && typeof base.details === 'object' && !Array.isArray(base.details) ? { ...base.details } : {}
    // Never echo a raw target/title/candidate list back in a control pre-admission refusal; the intent
    // store only keeps a target hash. Replace with an explicit omitted marker.
    let titleOmitted = false
    if (Object.prototype.hasOwnProperty.call(baseDetails, 'title')) { delete baseDetails.title; titleOmitted = true }
    if (code === 'TARGET_NOT_FOUND') {
      delete baseDetails.target
      delete baseDetails.candidates
      delete baseDetails.hint
    }
    const timeout = CONTROL_READ_TIMEOUT_CODES.has(code) || baseDetails.errorClass === 'TIMEOUT'
    const storeError = typeof code === 'string' && code.includes('STORE')
    const policyRefusal = status === 403 || status === 404 || ['TARGET_DENIED', 'TARGET_NOT_FOUND', 'CONTROL_SESSION_NOT_AUTHORIZED', 'CONTROL_SUBAGENT_UNSUPPORTED', 'TARGET_REQUIRED'].includes(code)
    const guardRefusal = status === 409 || status === 400 || code === 'CONTROL_RECOVERY_UNSAFE' || code === 'CONTROL_REQUEST_ID_CONFLICT'
    const finalRefusal = !timeout && !storeError && (policyRefusal || guardRefusal)
    const errorClass = timeout ? 'TIMEOUT' : (storeError ? 'STORE' : (policyRefusal ? 'POLICY' : (guardRefusal ? 'GUARD' : 'NATIVE_ERROR')))
    const attempts = admissionNow?.attempts ?? 1
    const maxAttempts = admissionNow !== undefined ? admissionNow.maxAttempts : CONTROL_ADMISSION_MAX_ATTEMPTS
    const retryable = !finalRefusal && attempts < maxAttempts
    const retryExhausted = !finalRefusal && attempts >= maxAttempts
    const serverBusy = timeout
    const resolvedSessionId = sessionId ?? admissionNow?.sessionId ?? null
    let admissionPersisted = false
    if (admissionNow !== undefined && controlAdmissionStore !== null && !controlAdmissionStore.corrupt) {
      try {
        persistAdmission({
          ...admissionNow,
          sessionId: resolvedSessionId ?? admissionNow.sessionId,
          state: 'unadmitted',
          stage: stage === 'target_resolve' ? 'target_resolve' : 'inspect',
          serverBusy,
          retryable,
          final: finalRefusal,
          errorCode: code,
          errorClass,
          errorStatus: status,
          errorDetails: sanitizeAdmissionErrorDetails(baseDetails),
          nativeMutationAttempted: false,
          nativeCancelCalled: false,
          nativeAccepted: null,
          updatedAt: nowIso(),
        })
        admissionPersisted = true
      } catch { admissionPersisted = false }
    }
    const hint = finalRefusal
      ? 'this requestId is final for the refused operation (policy/guard refusal); same-requestId retry is not allowed and no native mutation/cancel was attempted; query /v1/control-status; start a new requestId only if the underlying condition changes and the operation is still desired'
      : (retryable
        ? 'the operation was not admitted and no native mutation/cancel was attempted; retry POST /v1/control with the same requestId and identical parameters, or query /v1/control-status (read-only, unlimited)'
        : 'admission attempts for this requestId are exhausted and no native mutation/cancel was attempted; /v1/control-status remains readable; start a new requestId only if the operation is still desired')
    return new BridgeError(status, code, message, {
      ...baseDetails,
      requestId: admissionNow?.requestId ?? null,
      action: admissionNow?.action ?? null,
      stage: 'pre_admission',
      admissionStage: stage === 'target_resolve' ? 'target_resolve' : 'inspect',
      operationState: 'unadmitted',
      admissionState: 'unadmitted',
      final: finalRefusal,
      serverBusy,
      errorClass,
      retryable,
      retryExhausted,
      attempts,
      maxAttempts,
      attemptsRemaining: Math.max(0, maxAttempts - attempts),
      safeToRetrySameRequestId: retryable,
      automaticRetry: false,
      nativeCancelCalled: false,
      nativeMutationAttempted: false,
      nativeAccepted: null,
      recordPersisted: false,
      controlRecordPersisted: false,
      admissionPersisted,
      ...(resolvedSessionId !== null ? { sessionId: resolvedSessionId } : {}),
      ...(serverBusy ? {
        timeoutKind: baseDetails.timeoutKind ?? (stage === 'target_resolve' ? 'list' : 'inspect'),
        timeoutMs: baseDetails.timeoutMs ?? (stage === 'target_resolve' ? LIST_TIMEOUT_MS : INSPECT_TIMEOUT_MS),
        nativeErrorName: baseDetails.nativeErrorName ?? 'TimeoutError',
      } : {}),
      ...(code === 'TARGET_NOT_FOUND' ? { targetOmitted: true } : {}),
      ...(titleOmitted ? { titleOmitted: true } : {}),
      hint,
    })
  }

  /** Replay-target verification failure for a persisted control record that has no admission binding (legacy 0.7). */
  function replayTargetError(controlRecord, admission, error) {
    const base = error instanceof BridgeError ? error : new BridgeError(502, 'NATIVE_LIST_FAILED', 'native session list failed')
    if (base.status < 500) return base
    const baseDetails = base.details !== null && typeof base.details === 'object' && !Array.isArray(base.details) ? base.details : {}
    const flags = deriveNativeFlags(controlRecord, admission)
    const timeout = CONTROL_READ_TIMEOUT_CODES.has(base.code) || baseDetails.errorClass === 'TIMEOUT'
    return new BridgeError(base.status, base.code, base.message, {
      ...baseDetails,
      stage: 'replay_target_resolve',
      requestId: controlRecord.requestId,
      action: controlRecord.action,
      sessionId: controlRecord.sessionId,
      state: publicObservationState(controlRecord, { observed: true, liveAvailable: true, state: controlRecord.state }),
      recordedState: controlRecord.state,
      operationState: controlRecord.state === 'uncertain' || controlRecord.state === 'stop_uncertain' ? 'uncertain' : 'admitted',
      admissionState: admission !== undefined ? admission.state : 'admitted',
      admissionPersisted: admission !== undefined,
      recordPersisted: true,
      controlRecordPersisted: true,
      nativeCancelCalled: flags.nativeCancelCalled,
      nativeMutationAttempted: flags.nativeMutationAttempted,
      nativeAccepted: controlRecord.nativeAccepted,
      stopAttribution: null,
      stopConfirmed: false,
      turnAbortedUnattributed: false,
      serverBusy: timeout,
      errorClass: timeout ? 'TIMEOUT' : 'NATIVE_ERROR',
      retryable: true,
      safeToRetrySameRequestId: true,
      automaticRetry: false,
      attempts: admission !== undefined ? admission.attempts : null,
      maxAttempts: admission !== undefined ? admission.maxAttempts : CONTROL_ADMISSION_MAX_ATTEMPTS,
      errorCode: base.code,
      hint: 'the control operation is already persisted; query /v1/control-status with this requestId (read-only, unlimited); replay target re-verification failed before any native mutation',
    })
  }

  function queueNotPendingError(st, targetRequestId) {
    const observedState = st?.deliveredSeq !== null && st?.deliveredSeq !== undefined
      ? 'delivered'
      : (st?.claimedSeq !== null && st?.claimedSeq !== undefined
        ? 'claimed'
        : (st?.canceledSeq !== null && st?.canceledSeq !== undefined ? 'withdrawn' : 'not_pending'))
    const code = observedState === 'withdrawn' ? 'QUEUE_ITEM_ALREADY_WITHDRAWN' : 'QUEUE_ITEM_NOT_PENDING'
    return new BridgeError(409, code, 'target queue item is no longer pending; it cannot be mutated', {
      targetRequestId, observedState,
    })
  }

  function validateContinueStopRecord(record) {
    if (controlStore === null || controlStore.corrupt) {
      throw new BridgeError(503, 'CONTROL_STORE_UNAVAILABLE', 'control-operation store is unavailable')
    }
    const stop = record.afterStopRequestId !== null ? controlStore.get(record.afterStopRequestId) : undefined
    if (stop === undefined || stop.action !== 'stop' || stop.sessionId !== record.sessionId) {
      throw new BridgeError(409, 'STOP_OPERATION_REQUIRED', 'continue requires afterStopRequestId naming a stop operation for the same session', {
        afterStopRequestId: record.afterStopRequestId,
      })
    }
    if (stop.nativeAccepted !== true || !['stop_accepted', 'stopped'].includes(stop.state)) {
      throw new BridgeError(409, 'STOP_NOT_CONFIRMED', 'the referenced stop operation is not confirmed; refusing to continue it', {
        afterStopRequestId: record.afterStopRequestId, stopState: stop.state,
      })
    }
    return stop
  }

  /** Re-check denyTitles from inspect meta without echoing or storing the title. */
  function assertControlTitleNotDenied(meta) {
    const title = typeof meta?.title === 'string' ? meta.title : ''
    if (title !== '' && cfg.denyTitles.includes(title)) {
      throw new BridgeError(403, 'TARGET_DENIED', 'target session title is on the bridge deny list', { titleOmitted: true })
    }
  }

  async function inspectForControl(sessionId, { recheckCwd = false } = {}) {
    const inspection = await inspectControlSession(sessionId)
    assertOrdinaryControlSession(inspection.meta)
    assertControlTitleNotDenied(inspection.meta)
    if (recheckCwd === true) {
      const metaCwd = inspection.meta?.cwd
      if (typeof metaCwd === 'string' && metaCwd !== '' && !buildArtifactRoots(cfg, metaCwd).cwdAuthorized) {
        throw new BridgeError(403, 'CONTROL_SESSION_NOT_AUTHORIZED', 'control target workspace is not inside allowedWorkspaceRoots', { sessionId })
      }
    }
    return inspection
  }

  async function precheckPromptControl(record) {
    if (record.action === 'continue') {
      const stop = validateContinueStopRecord(record)
      const inspection = await inspectForControl(record.sessionId, { recheckCwd: true })
      const analysis = inspection.analysis
      const observation = observeControlRecord(stop, analysis)
      if (observation.state !== 'stopped' || observation.aborted !== true) {
        throw new BridgeError(409, 'STOP_NOT_CONFIRMED', 'continue requires an observed aborted turn after an accepted cancel')
      }
      // Pre-stop queued/steer items are legitimate FIFO work that runs first; only input inserted AFTER the
      // stop was accepted (or a newer/active turn) supersedes this stop. A legacy stop without acceptedSeq
      // is treated conservatively: any queued item is stale.
      const stopAcceptedSeq = Number.isInteger(stop.acceptedSeq) ? stop.acceptedSeq : null
      const queued = [...analysis.inbox['next-turn'], ...analysis.inbox['next-step']]
      const staleQueuedInput = queued.some((message) => {
        if (stopAcceptedSeq === null) return true
        const state = analysis.states.get(message.id)
        return !Number.isInteger(state?.pendingSeq) || state.pendingSeq > stopAcceptedSeq
      })
      if (analysis.activeTurn !== null || [...analysis.turns.keys()].some(turn => turn > stop.expectedTurn) || staleQueuedInput) {
        throw new BridgeError(409, 'CONTINUE_STALE_STOP', 'another turn or queued input inserted after the stop was accepted superseded this stop')
      }
      return { inspection, stop }
    }
    const inspection = await inspectForControl(record.sessionId)
    const active = inspection.analysis.activeTurn
    if (active === null) {
      throw new BridgeError(409, 'SESSION_NOT_RUNNING', 'native queue/steer requires an active open turn; use send or continue for a new turn', {
        sessionId: record.sessionId,
      })
    }
    if (record.expectedTurn !== null && active.turn !== record.expectedTurn) {
      throw new BridgeError(409, 'TURN_MISMATCH', 'the session is no longer in the expected active turn', {
        expectedTurn: record.expectedTurn, activeTurn: active.turn,
      })
    }
    if (record.expectedRequestId !== null && !active.userRequestIds.includes(record.expectedRequestId)) {
      throw new BridgeError(409, 'REQUEST_MISMATCH', 'the expected requestId is not part of the active turn', {
        sessionId: record.sessionId, expectedTurn: record.expectedTurn ?? active.turn, expectedRequestId: record.expectedRequestId,
      })
    }
    return { inspection, stop: null }
  }

  async function precheckQueueMutation(record) {
    if (controlStore === null || controlStore.corrupt) {
      throw new BridgeError(503, 'CONTROL_STORE_UNAVAILABLE', 'control-operation store is unavailable')
    }
    const targetRecord = controlStore.get(record.targetRequestId)
    if (targetRecord === undefined || targetRecord.sessionId !== record.sessionId || !CONTROL_PROMPT_ACTIONS.has(targetRecord.action)) {
      throw new BridgeError(409, 'QUEUE_ITEM_UNMANAGED', 'targetRequestId is not a bridge-managed queued/steered operation; refusing to withdraw or promote an unmanaged queue item', {
        targetRequestId: record.targetRequestId,
      })
    }
    const inspection = await inspectForControl(record.sessionId)
    const analysis = inspection.analysis
    const targetState = analysis.byRequestId.get(record.targetRequestId)
    if (record.action === 'promote') {
      const active = analysis.activeTurn
      if (active === null) {
        throw new BridgeError(409, 'SESSION_NOT_RUNNING', 'promote requires an active open turn', { sessionId: record.sessionId })
      }
      if (record.expectedTurn !== null && active.turn !== record.expectedTurn) {
        throw new BridgeError(409, 'TURN_MISMATCH', 'the session is no longer in the expected active turn', {
          expectedTurn: record.expectedTurn, activeTurn: active.turn,
        })
      }
      if (record.expectedRequestId !== null && !active.userRequestIds.includes(record.expectedRequestId)) {
        throw new BridgeError(409, 'REQUEST_MISMATCH', 'the expected requestId is not part of the active turn', {
          sessionId: record.sessionId, expectedTurn: record.expectedTurn ?? active.turn, expectedRequestId: record.expectedRequestId,
        })
      }
      if (targetState === undefined) {
        throw new BridgeError(409, 'QUEUE_ITEM_NOT_FOUND', 'target queue item was not observed in the native inbox/events', { targetRequestId: record.targetRequestId })
      }
      if (targetState.pending && targetState.pendingTarget === 'next-step') {
        throw new BridgeError(409, 'QUEUE_ITEM_ALREADY_STEERING', 'target queue item is already pending as steering (next-step)', {
          targetRequestId: record.targetRequestId, nativeMessageId: targetState.messageId,
        })
      }
      if (!targetState.pending) throw queueNotPendingError(targetState, record.targetRequestId)
      return { targetRecord, targetMessageId: targetState.messageId, inspection }
    }
    if (targetState === undefined) {
      throw new BridgeError(409, 'QUEUE_ITEM_NOT_FOUND', 'target queue item was not observed in the native inbox/events', { targetRequestId: record.targetRequestId })
    }
    if (!targetState.pending) throw queueNotPendingError(targetState, record.targetRequestId)
    return { targetRecord, targetMessageId: targetState.messageId, inspection }
  }

  async function precheckStopControl(record) {
    const inspection = await inspectForControl(record.sessionId)
    const active = inspection.analysis.activeTurn
    if (active === null) {
      throw new BridgeError(409, 'SESSION_NOT_RUNNING', 'no active turn is available to stop', { sessionId: record.sessionId })
    }
    if (active.turn !== record.expectedTurn) {
      throw new BridgeError(409, 'TURN_MISMATCH', 'the session is no longer in the expected active turn; refusing to stop a different turn', {
        expectedTurn: record.expectedTurn, activeTurn: active.turn,
      })
    }
    if (record.expectedRequestId !== null && !active.userRequestIds.includes(record.expectedRequestId)) {
      throw new BridgeError(409, 'REQUEST_MISMATCH', 'the expected requestId is not part of the active turn; refusing to stop it', {
        sessionId: record.sessionId, expectedTurn: record.expectedTurn, expectedRequestId: record.expectedRequestId,
      })
    }
    return inspection
  }

  /**
   * Native stop uses sessionController.cancel (agent.cancel({kind:'user'}, {keepInbox:true})).
   * It has no turn argument, so we read the live Agent's public status/snapshotEvents synchronously
   * and invoke cancel in the same tick after verifying the exact expected turn/request.
   */
  async function guardedNativeCancel(record) {
    let agent
    try {
      agent = await resolveLiveAgent(record.sessionId)
    } catch (error) {
      throw new BridgeError(502, 'CONTROL_AGENT_UNAVAILABLE', 'cannot resolve the live agent to stop', {
        sessionId: record.sessionId,
      })
    }
    assertOrdinaryControlSession(agent)
    let events
    if (typeof agent.session?.snapshotEvents === 'function') {
      events = agent.session.snapshotEvents()
    } else {
      const inspection = await inspectControlSession(record.sessionId)
      events = inspection.events
    }
    const analysis = analyzeControlEvents(events)
    if (agent.status !== 'running' || analysis.activeTurn === null) {
      throw new BridgeError(409, 'SESSION_NOT_RUNNING', 'the target turn is no longer running; nothing was cancelled', {
        sessionId: record.sessionId, expectedTurn: record.expectedTurn,
      })
    }
    if (analysis.activeTurn.turn !== record.expectedTurn) {
      throw new BridgeError(409, 'TURN_MISMATCH', 'the active turn changed before stop; refusing to cancel a different turn', {
        expectedTurn: record.expectedTurn, activeTurn: analysis.activeTurn.turn,
      })
    }
    if (record.expectedRequestId !== null && !analysis.activeTurn.userRequestIds.includes(record.expectedRequestId)) {
      throw new BridgeError(409, 'REQUEST_MISMATCH', 'the expected requestId is not part of the active turn; refusing to cancel', {
        sessionId: record.sessionId, expectedTurn: record.expectedTurn, expectedRequestId: record.expectedRequestId,
      })
    }
    // Durably mark the cancel attempt BEFORE the native call. This synchronous write (plus the
    // already-persisted pending_control record) upholds record-before-native-cancel and guarantees a
    // replay can never call cancel a second time. If the admission write fails, cancel is NOT called.
    // No await between the synchronous guard above, this write, and the native call below.
    try {
      markNativeMutation(record, { cancelCalled: true })
    } catch (error) {
      throw error instanceof BridgeError ? error : new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'cannot record native cancel attempt; refusing to call native cancel')
    }
    let cancelResult
    try {
      cancelResult = controller.cancel({ sessionId: record.sessionId })
    } catch {
      throw new BridgeError(502, 'CONTROL_CANCEL_UNCERTAIN', 'native cancel threw; it is unknown whether the turn was aborted')
    }
    if (cancelResult !== null && typeof cancelResult === 'object' && typeof cancelResult.then === 'function') {
      try {
        cancelResult = await cancelResult
      } catch {
        throw new BridgeError(502, 'CONTROL_CANCEL_UNCERTAIN', 'native cancel rejected; it is unknown whether the turn was aborted')
      }
    }
    if (cancelResult === null || typeof cancelResult !== 'object' || cancelResult.accepted !== true) {
      throw new BridgeError(502, 'CONTROL_CANCEL_UNCERTAIN', 'native cancel did not acknowledge acceptance')
    }
    return { lastSeq: analysis.lastSeq }
  }

  async function runControlPromptNative(record, text, waitSeconds) {
    const mode = record.action === 'steer' ? 'steer' : 'queue'
    try {
      if (record.action === 'continue') {
        // Synchronous guard adjacent to durable markNativeMutation, including recovery.
        assertNotArchivedForMutation(record.sessionId)
        for (const op of controlStore.all()) {
          if (op.action !== 'continue' || op.sessionId !== record.sessionId || op.afterStopRequestId !== record.afterStopRequestId) continue
          if (op.nativeAccepted === true || controlAdmissionFor(op.requestId)?.nativeMutationAttempted === true) {
            throw new BridgeError(409, 'CONTINUE_ALREADY_ATTEMPTED', 'a continuation has already been attempted for this stop; inspect its receipt')
          }
        }
      }
      markNativeMutation(record)
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : 'CONTROL_ADMISSION_STORE_UNAVAILABLE'
      const failed = normalizeControlRecord({ ...record, state: 'failed', nativeAccepted: false, errorCode: code, updatedAt: nowIso(), settledAt: nowIso() })
      try { persistControlRecord(failed) } catch { /* ignore */ }
      throw error instanceof BridgeError ? error : new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'cannot record native mutation intent; refusing to call native prompt')
    }
    let accepted
    try {
      accepted = await controller.prompt(
        {
          requestId: record.requestId,
          sessionId: record.sessionId,
          mode,
          content: [{ type: 'text', text }],
        },
        AbortSignal.timeout(PROMPT_TIMEOUT_MS),
      )
    } catch {
      const uncertain = normalizeControlRecord({ ...record, state: 'uncertain', nativeAccepted: null, errorCode: 'CONTROL_PROMPT_FAILED', updatedAt: nowIso() })
      try { persistControlRecord(uncertain) } catch { /* pending on disk remains fail-closed */ }
      audit(state, { action: 'control', phase: 'prompt_uncertain', status: 'uncertain', requestId: record.requestId, sessionId: record.sessionId, errorCode: 'CONTROL_PROMPT_FAILED' })
      throw new BridgeError(502, 'CONTROL_PROMPT_UNCERTAIN', 'native prompt outcome is uncertain; the same requestId may be replayed safely because native prompt deduplicates by requestId', {
        requestId: record.requestId, action: record.action, state: 'uncertain', recoverable: true,
      })
    }
    if (accepted === null || typeof accepted !== 'object' || accepted.accepted !== true) {
      const uncertain = normalizeControlRecord({ ...record, state: 'uncertain', nativeAccepted: null, errorCode: 'CONTROL_PROMPT_NOT_ACCEPTED', updatedAt: nowIso() })
      try { persistControlRecord(uncertain) } catch { /* ignore */ }
      throw new BridgeError(502, 'CONTROL_PROMPT_UNCERTAIN', 'native prompt did not acknowledge acceptance', {
        requestId: record.requestId, action: record.action, state: 'uncertain', recoverable: true,
      })
    }
    markNativeAccepted(record)
    let next = normalizeControlRecord({ ...record, nativeAccepted: true, updatedAt: nowIso() })
    let observation = await controlObservationForRecord(next)
    next = recordControlObservation(next, observation)
    persistControlRecord(next)
    let waitedMs = 0
    let timedOut = false
    if (waitSeconds > 0) {
      const waited = await waitForControlProgress(next, { waitSeconds, afterSeq: null })
      observation = waited.observation
      next = recordControlObservation(next, observation)
      persistControlRecord(next)
      waitedMs = waited.waitedMs
      timedOut = waited.timedOut
    }
    return { record: next, observation, receipt: controlReceipt(next, observation, { waitedMs, timedOut }) }
  }

  async function runControlMutationNative(record, targetMessageId, waitSeconds) {
    const nativeAction = record.action === 'withdraw' ? 'remove' : 'steer'
    try {
      markNativeMutation(record)
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : 'CONTROL_ADMISSION_STORE_UNAVAILABLE'
      const failed = normalizeControlRecord({ ...record, state: 'failed', nativeAccepted: false, errorCode: code, updatedAt: nowIso(), settledAt: nowIso() })
      try { persistControlRecord(failed) } catch { /* ignore */ }
      throw error instanceof BridgeError ? error : new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'cannot record native mutation intent; refusing to call native queue mutation')
    }
    let result
    try {
      result = await controller.updateQueue({
        sessionId: record.sessionId,
        itemId: targetMessageId,
        action: { kind: nativeAction },
      })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      let observation = await controlObservationForRecord(record)
      if (record.action === 'withdraw') {
        if (observation.withdrawn === true) {
          let next = normalizeControlRecord({ ...record, state: 'withdrawn', nativeAccepted: true, errorCode: null, updatedAt: nowIso(), settledAt: nowIso() })
          next = recordControlObservation(next, observation)
          persistControlRecord(next)
          return { record: next, observation, receipt: controlReceipt(next, observation, {}) }
        }
        if (observation.delivered === true || observation.claimed === true) {
          const tooLate = normalizeControlRecord({ ...record, state: 'too_late', nativeAccepted: false, errorCode: 'QUEUE_ITEM_NOT_PENDING', updatedAt: nowIso(), settledAt: nowIso() })
          try { persistControlRecord(tooLate) } catch { /* ignore */ }
          throw new BridgeError(409, 'QUEUE_ITEM_NOT_PENDING', 'target queue item started before it could be withdrawn', {
            requestId: record.requestId, targetRequestId: record.targetRequestId, nativeMessageId: observation.nativeMessageId, observedState: observation.state,
          })
        }
      }
      if (record.action === 'promote') {
        if (observation.steeringQueued === true || observation.delivered === true) {
          const promoted = normalizeControlRecord({ ...record, state: observation.state, nativeAccepted: true, errorCode: null, updatedAt: nowIso() })
          const next = recordControlObservation(promoted, observation)
          persistControlRecord(next)
          return { record: next, observation, receipt: controlReceipt(next, observation, {}) }
        }
        if (observation.withdrawn === true || observation.claimed === true) {
          const tooLate = normalizeControlRecord({ ...record, state: 'too_late', nativeAccepted: false, errorCode: 'QUEUE_ITEM_NOT_PENDING', updatedAt: nowIso(), settledAt: nowIso() })
          try { persistControlRecord(tooLate) } catch { /* ignore */ }
          throw new BridgeError(409, 'QUEUE_ITEM_NOT_PENDING', 'target queue item is no longer pending for promotion', {
            requestId: record.requestId, targetRequestId: record.targetRequestId, nativeMessageId: observation.nativeMessageId, observedState: observation.state,
          })
        }
      }
      if (code === 'session/steer-unavailable' || code === 'session/queue-item-not-found') {
        const failedState = record.action === 'promote' ? 'steer_unavailable' : 'too_late'
        const failed = normalizeControlRecord({ ...record, state: failedState, nativeAccepted: false, errorCode: code, updatedAt: nowIso(), settledAt: nowIso() })
        try { persistControlRecord(failed) } catch { /* ignore */ }
        throw new BridgeError(409, record.action === 'promote' ? 'STEER_UNAVAILABLE' : 'QUEUE_ITEM_NOT_PENDING',
          record.action === 'promote' ? 'native steering is unavailable for this queue item (turn may have ended)' : 'target queue item is no longer pending',
          { requestId: record.requestId, targetRequestId: record.targetRequestId, nativeMessageId: observation.nativeMessageId, observedState: observation.state })
      }
      const uncertain = normalizeControlRecord({ ...record, state: 'uncertain', nativeAccepted: null, errorCode: 'CONTROL_UPDATE_FAILED', updatedAt: nowIso() })
      try { persistControlRecord(uncertain) } catch { /* ignore */ }
      throw new BridgeError(502, 'CONTROL_UPDATE_UNCERTAIN', 'native queue mutation outcome is uncertain; query control-status with the same requestId', {
        requestId: record.requestId, action: record.action, state: 'uncertain', recoverable: true,
      })
    }
    if (result === null || typeof result !== 'object' || result.accepted !== true) {
      const uncertain = normalizeControlRecord({ ...record, state: 'uncertain', nativeAccepted: null, errorCode: 'CONTROL_UPDATE_NOT_ACCEPTED', updatedAt: nowIso() })
      try { persistControlRecord(uncertain) } catch { /* ignore */ }
      throw new BridgeError(502, 'CONTROL_UPDATE_UNCERTAIN', 'native queue mutation did not acknowledge acceptance', {
        requestId: record.requestId, action: record.action, state: 'uncertain', recoverable: true,
      })
    }
    markNativeAccepted(record)
    let next = normalizeControlRecord({ ...record, nativeAccepted: true, errorCode: null, updatedAt: nowIso() })
    let observation = await controlObservationForRecord(next)
    next = recordControlObservation(next, observation)
    persistControlRecord(next)
    let waitedMs = 0
    let timedOut = false
    if (waitSeconds > 0) {
      const waited = await waitForControlProgress(next, { waitSeconds, afterSeq: null })
      observation = waited.observation
      next = recordControlObservation(next, observation)
      persistControlRecord(next)
      waitedMs = waited.waitedMs
      timedOut = waited.timedOut
    }
    return { record: next, observation, receipt: controlReceipt(next, observation, { waitedMs, timedOut }) }
  }

  async function runControlStopNative(record, waitSeconds) {
    let guard
    try {
      guard = await guardedNativeCancel(record)
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : 'CONTROL_CANCEL_UNCERTAIN'
      const guardRejected = ['SESSION_NOT_RUNNING', 'TURN_MISMATCH', 'REQUEST_MISMATCH', 'CONTROL_AGENT_UNAVAILABLE'].includes(code)
      const failedState = code === 'CONTROL_CANCEL_UNCERTAIN' || guardRejected ? 'stop_uncertain' : 'stop_failed'
      const failed = normalizeControlRecord({
        ...record, state: failedState, nativeAccepted: code === 'CONTROL_CANCEL_UNCERTAIN' ? null : false,
        errorCode: code, updatedAt: nowIso(), settledAt: failedState === 'stop_failed' ? nowIso() : null,
      })
      try { persistControlRecord(failed) } catch { /* ignore */ }
      throw stopGuardError(error, failed)
    }
    // native cancel acknowledged acceptance; record nativeAccepted in the admission marker (best effort).
    markNativeAccepted(record, true)
    let next = normalizeControlRecord({
      ...record, state: 'stop_accepted', nativeAccepted: true, acceptedSeq: guard.lastSeq,
      errorCode: null, updatedAt: nowIso(),
    })
    let observation = await controlObservationForRecord(next)
    next = recordControlObservation(next, observation)
    persistControlRecord(next)
    let waitedMs = 0
    let timedOut = false
    if (waitSeconds > 0) {
      const waited = await waitForControlProgress(next, { waitSeconds, afterSeq: null })
      observation = waited.observation
      next = recordControlObservation(next, observation)
      persistControlRecord(next)
      waitedMs = waited.waitedMs
      timedOut = waited.timedOut
    }
    const admission = controlAdmissionFor(next.requestId)
    const flags = deriveNativeFlags(next, admission)
    const receipt = controlReceipt(next, observation, { waitedMs, timedOut })
    if (receipt.state === 'stop_uncertain') throw stopUncertainError(next, receipt, flags)
    return { record: next, observation, receipt }
  }

  async function finalizeExistingControl(record, observation, waitSeconds) {
    let next = recordControlObservation(record, observation)
    persistControlRecord(next)
    let waitedMs = 0
    let timedOut = false
    if (waitSeconds > 0 && observation.liveAvailable !== false && !controlProgressObserved(observation)) {
      const waited = await waitForControlProgress(next, { waitSeconds, afterSeq: null })
      observation = waited.observation
      next = recordControlObservation(next, observation)
      persistControlRecord(next)
      waitedMs = waited.waitedMs
      timedOut = waited.timedOut
    }
    return controlReceipt(next, observation, { waitedMs, timedOut })
  }

  async function executeNewControl(record, { text, waitSeconds }) {
    let targetMessageId = null
    // Everything before pending_control is pre-admission: any failure is classified as unadmitted and
    // no native mutation/cancel has been attempted. precheck read timeouts are explicit 504s (never 500).
    try {
      assertNotArchivedForMutation(record.sessionId)
      if (CONTROL_PROMPT_ACTIONS.has(record.action)) {
        await precheckPromptControl(record)
      } else if (record.action === 'withdraw' || record.action === 'promote') {
        const pre = await precheckQueueMutation(record)
        targetMessageId = pre.targetMessageId
        record = normalizeControlRecord({ ...record, nativeMessageId: pre.targetMessageId })
      } else if (record.action === 'stop') {
        await precheckStopControl(record)
      } else {
        throw new BridgeError(400, 'BAD_CONTROL_ACTION', 'unsupported control action')
      }
    } catch (error) {
      throw await recordAdmissionFailure(controlAdmissionFor(record.requestId), error, { stage: 'inspect', sessionId: record.sessionId })
    }
    const pending = normalizeControlRecord({
      ...record, state: 'pending_control', nativeAccepted: null, errorCode: null, updatedAt: nowIso(),
    })
    try {
      persistControlRecord(pending)
    } catch (error) {
      if (controlStore !== null) controlStore.delete(pending.requestId)
      throw await recordAdmissionFailure(controlAdmissionFor(record.requestId), error, { stage: 'inspect', sessionId: record.sessionId })
    }
    // Mark the admission record admitted only AFTER pending_control is durable. If this marker cannot be
    // persisted we must not proceed to any native mutation: fail the pending record closed instead.
    const admissionBefore = controlAdmissionFor(pending.requestId)
    try {
      persistAdmission({
        ...(admissionBefore ?? {}),
        requestId: pending.requestId,
        action: pending.action,
        intentHash: admissionBefore?.intentHash ?? '',
        targetHash: admissionBefore?.targetHash ?? null,
        payloadHash: pending.payloadHash,
        sessionId: pending.sessionId,
        sessionCwd: admissionBefore?.sessionCwd ?? null,
        origin: admissionBefore?.origin ?? null,
        expectedTurn: pending.expectedTurn,
        expectedRequestId: pending.expectedRequestId,
        targetRequestId: pending.targetRequestId,
        afterStopRequestId: pending.afterStopRequestId,
        state: 'admitted',
        stage: 'native',
        attempts: admissionBefore?.attempts ?? 1,
        serverBusy: false,
        retryable: false,
        final: false,
        errorCode: null,
        errorClass: null,
        errorStatus: null,
        errorDetails: null,
        nativeMutationAttempted: false,
        nativeCancelCalled: false,
        nativeAccepted: null,
        createdAt: admissionBefore?.createdAt ?? pending.createdAt,
        updatedAt: nowIso(),
      })
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : 'CONTROL_ADMISSION_STORE_UNAVAILABLE'
      const failed = normalizeControlRecord({ ...pending, state: 'failed', nativeAccepted: false, errorCode: code, updatedAt: nowIso(), settledAt: nowIso() })
      try { persistControlRecord(failed) } catch { /* ignore */ }
      throw error instanceof BridgeError ? error : new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'cannot persist control admission state before native mutation')
    }
    audit(state, { action: 'control', phase: 'pending', status: 'pending_control', requestId: pending.requestId, sessionId: pending.sessionId })
    try {
      let result
      if (CONTROL_PROMPT_ACTIONS.has(pending.action)) {
        result = await runControlPromptNative(pending, text, waitSeconds)
      } else if (pending.action === 'withdraw' || pending.action === 'promote') {
        result = await runControlMutationNative(pending, targetMessageId, waitSeconds)
      } else {
        result = await runControlStopNative(pending, waitSeconds)
      }
      audit(state, { action: 'control', phase: 'settled', status: result.receipt.state, requestId: result.record.requestId, sessionId: result.record.sessionId })
      return result.receipt
    } catch (error) {
      audit(state, {
        action: 'control', phase: 'error', status: 'error',
        requestId: pending.requestId, sessionId: pending.sessionId,
        errorCode: error instanceof BridgeError ? error.code : 'CONTROL_FAILED',
      })
      throw error
    }
  }

  async function queuePrecheckForReplay(record, admission, flags) {
    try {
      return await precheckQueueMutation(record)
    } catch (error) {
      const replayFailure = replayPrecheckFailure(record, error, { admission, flags })
      if (replayFailure !== null) throw replayFailure
      throw error
    }
  }

  async function handleExistingControl(record, { text, waitSeconds }) {
    if (!CONTROL_PROMPT_ACTIONS.has(record.action) && !['withdraw', 'promote', 'stop'].includes(record.action)) {
      return controlReceipt(record, observeControlRecord(record, analyzeControlEvents([])), {})
    }
    const admission = controlAdmissionFor(record.requestId)
    const flags = deriveNativeFlags(record, admission)
    let observation = await controlObservationForRecord(record)
    if (observation.liveAvailable === false) {
      // F1: only stop records already observed as stopped/stop_accepted may replay as 200 while unobserved
      // (S9: recorded stopped + inspect timeout => 200 stop_accepted). pending_control/stop_uncertain/
      // stop_failed/turn_completed unobserved => explicit 504/502, never 200. control-status stays 200.
      if (record.action === 'stop' && !['stopped', 'stop_accepted'].includes(record.state)) {
        throw stopObservationUnavailableError(record, observation, flags, admission)
      }
      return controlReceipt(record, observation, {})
    }
    // Bound replay skips listAll; re-check denyTitles against inspect meta without exposing the title.
    const observedTitle = observation.meta?.title
    if (typeof observedTitle === 'string' && observedTitle !== '' && cfg.denyTitles.includes(observedTitle)) {
      throw new BridgeError(403, 'TARGET_DENIED', 'target session title is on the bridge deny list', {
        sessionId: record.sessionId, titleOmitted: true, replayed: true,
        recordPersisted: true, admissionPersisted: admission !== undefined, nativeMutationAttempted: flags.nativeMutationAttempted, nativeCancelCalled: flags.nativeCancelCalled,
        retryable: false, safeToRetrySameRequestId: false,
      })
    }

    if (record.action === 'stop') {
      const finishStop = (receipt) => {
        if (receipt.state === 'stop_uncertain') throw stopUncertainError(record, receipt, flags)
        return receipt
      }
      // Once native cancel was attempted (or accepted), or the turn already ended, replay/query is
      // observation-only: NEVER call guardedNativeCancel/runControlStopNative again. No auto-retry, no resume.
      if (observation.turnEnded || record.nativeAccepted === true || flags.nativeCancelCalled === true) {
        const receipt = await finalizeExistingControl(record, observation, waitSeconds)
        return finishStop(receipt)
      }
      if (record.state === 'stop_failed') {
        throw new BridgeError(409, 'CONTROL_OPERATION_FAILED', 'the stored stop operation failed; start a new requestId', {
          requestId: record.requestId, state: record.state, errorCode: record.errorCode,
          operationState: 'uncertain', admissionState: 'admitted', admissionPersisted: admission !== undefined,
          recordPersisted: true, controlRecordPersisted: true,
          nativeCancelCalled: false, nativeMutationAttempted: false, nativeAccepted: false,
          stopAttribution: CONTROL_STOP_ATTRIBUTION.notAttempted, stopConfirmed: false, turnAbortedUnattributed: false,
          retryable: false, safeToRetrySameRequestId: false, automaticRetry: false,
        })
      }
      // nativeCancelCalled === false: pending admission or a pre-cancel guard rejection. At most one
      // guarded cancel attempt is allowed (the markNativeMutation write immediately before cancel makes
      // it at-most-once forever). Precheck timeouts/read failures are never converted to stop_uncertain.
      try {
        await precheckStopControl(record)
      } catch (error) {
        const replayFailure = replayPrecheckFailure(record, error, { admission, flags })
        if (replayFailure !== null) throw replayFailure
        const uncertain = normalizeControlRecord({
          ...record, state: 'stop_uncertain', errorCode: error instanceof BridgeError ? error.code : 'CONTROL_RECOVERY_UNSAFE', updatedAt: nowIso(),
        })
        try { persistControlRecord(uncertain) } catch { /* pending on disk remains fail-closed */ }
        throw new BridgeError(409, 'CONTROL_RECOVERY_UNSAFE', 'the expected turn is no longer active; refusing to cancel a different or nonexistent turn', {
          requestId: record.requestId, state: 'stop_uncertain', reason: error instanceof BridgeError ? error.code : 'RECOVERY_UNSAFE',
          operationState: 'uncertain', admissionState: 'admitted', admissionPersisted: admission !== undefined,
          recordPersisted: true, controlRecordPersisted: true,
          nativeCancelCalled: false, nativeMutationAttempted: false, nativeAccepted: false,
          stopAttribution: CONTROL_STOP_ATTRIBUTION.guardRejected, stopConfirmed: false, turnAbortedUnattributed: false,
          retryable: false, safeToRetrySameRequestId: false, automaticRetry: false,
        })
      }
      const result = await runControlStopNative(record, waitSeconds)
      return finishStop(result.receipt)
    }

    if (CONTROL_PROMPT_ACTIONS.has(record.action)) {
      if (observation.messageObserved === true || observation.withdrawn === true) {
        return await finalizeExistingControl(record, observation, waitSeconds)
      }
      if (record.nativeAccepted === true || CONTROL_TERMINAL_STATES.has(record.state)) {
        return await finalizeExistingControl(record, observation, waitSeconds)
      }
      // 0.8.2: a continuation whose native mutation was already attempted is observation-only on
      // same-ID replay. Never re-prompt and never overwrite the uncertain record with failed; a
      // different requestId for the same stop is rejected by runControlPromptNative's at-most-once guard.
      if (record.action === 'continue' && (flags.nativeMutationAttempted === true || admission?.nativeMutationAttempted === true)) {
        let next = recordControlObservation(record, observation)
        persistControlRecord(next)
        let waitedMs = 0
        let timedOut = false
        if (waitSeconds > 0 && observation.liveAvailable !== false && !controlProgressObserved(observation)) {
          const waited = await waitForControlProgress(next, { waitSeconds, afterSeq: null })
          observation = waited.observation
          next = recordControlObservation(next, observation)
          persistControlRecord(next)
          waitedMs = waited.waitedMs
          timedOut = waited.timedOut
        }
        if (observation.messageObserved === true || observation.withdrawn === true || controlProgressObserved(observation)) {
          return await finalizeExistingControl(next, observation, 0)
        }
        throw new BridgeError(502, 'CONTROL_PROMPT_UNCERTAIN', 'the continuation prompt was already attempted; same-ID replay observes only and never sends a second prompt', {
          requestId: record.requestId, action: 'continue', state: next.state, nativeAccepted: next.nativeAccepted,
          nativeMutationAttempted: true, replay: true, observationOnly: true,
          messageObserved: observation.messageObserved === true, waitedMs, timedOut,
          stopRequestId: record.afterStopRequestId ?? null,
          retryable: false, safeToRetrySameRequestId: false, automaticRetry: false,
          hint: 'inspect this continuation with request/control-status or wait for observation; do not mint a new requestId for this stop; if the prompt never lands, take a new confirmed stop and continuation',
        })
      }
      try {
        await precheckPromptControl(record)
      } catch (error) {
        const replayFailure = replayPrecheckFailure(record, error, { admission, flags })
        if (replayFailure !== null) throw replayFailure
        const uncertain = normalizeControlRecord({
          ...record, state: 'uncertain', errorCode: error instanceof BridgeError ? error.code : 'CONTROL_RECOVERY_UNSAFE', updatedAt: nowIso(),
        })
        try { persistControlRecord(uncertain) } catch { /* ignore */ }
        throw new BridgeError(409, 'CONTROL_RECOVERY_UNSAFE', 'the original target turn is no longer active; refusing to inject a duplicate or replacement prompt', {
          requestId: record.requestId, state: 'uncertain', reason: error instanceof BridgeError ? error.code : 'RECOVERY_UNSAFE',
          operationState: 'uncertain', admissionState: 'admitted', admissionPersisted: admission !== undefined,
          recordPersisted: true, controlRecordPersisted: true,
          nativeCancelCalled: false, nativeMutationAttempted: flags.nativeMutationAttempted, nativeAccepted: record.nativeAccepted,
          retryable: false, safeToRetrySameRequestId: false, automaticRetry: false,
        })
      }
      const result = await runControlPromptNative(record, text, waitSeconds)
      return result.receipt
    }

    // withdraw / promote: observe the target queue item's lifecycle.
    if (observation.messageObserved === true) {
      if (CONTROL_TERMINAL_STATES.has(record.state)) {
        return await finalizeExistingControl(record, observation, waitSeconds)
      }
      if (record.action === 'withdraw') {
        if (observation.withdrawn || observation.delivered || observation.claimed || observation.state === 'too_late') {
          return await finalizeExistingControl(record, observation, waitSeconds)
        }
        if (record.nativeAccepted === true) return await finalizeExistingControl(record, observation, waitSeconds)
        const pre = await queuePrecheckForReplay(record, admission, flags)
        const result = await runControlMutationNative(record, pre.targetMessageId, waitSeconds)
        return result.receipt
      }
      if (observation.steeringQueued || observation.delivered || observation.withdrawn || observation.claimed || observation.turnEnded) {
        return await finalizeExistingControl(record, observation, waitSeconds)
      }
      if (record.nativeAccepted === true) return await finalizeExistingControl(record, observation, waitSeconds)
      const pre = await queuePrecheckForReplay(record, admission, flags)
      const result = await runControlMutationNative(record, pre.targetMessageId, waitSeconds)
      return result.receipt
    }
    if (CONTROL_TERMINAL_STATES.has(record.state) || record.nativeAccepted === true) {
      return await finalizeExistingControl(record, observation, waitSeconds)
    }
    const uncertain = normalizeControlRecord({
      ...record, state: 'uncertain', errorCode: 'CONTROL_RECOVERY_TARGET_MISSING', updatedAt: nowIso(),
    })
    try { persistControlRecord(uncertain) } catch { /* ignore */ }
    throw new BridgeError(409, 'CONTROL_RECOVERY_UNSAFE', 'target queue item is no longer present and the previous mutation was not acknowledged; refusing to retry blindly', {
      requestId: record.requestId, state: 'uncertain',
      operationState: 'uncertain', admissionState: 'admitted', admissionPersisted: admission !== undefined,
      recordPersisted: true, controlRecordPersisted: true,
      nativeCancelCalled: false, nativeMutationAttempted: flags.nativeMutationAttempted, nativeAccepted: record.nativeAccepted,
      retryable: false, safeToRetrySameRequestId: false, automaticRetry: false,
    })
  }

  async function handleControlStatus(payload) {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : ''
    if (!REQUEST_ID_RE.test(requestId)) throw new BridgeError(400, 'BAD_REQUEST_ID', 'requestId must match ^[A-Za-z0-9._:-]{8,100}$')
    if (controlStore === null || controlStore.corrupt) {
      throw new BridgeError(503, 'CONTROL_STORE_UNAVAILABLE', 'control-operation store is unavailable')
    }
    if (controlAdmissionStore === null || controlAdmissionStore.corrupt) {
      throw new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'control admission store is unavailable')
    }
    let record = controlStore.get(requestId)
    let admission = controlAdmissionStore.get(requestId)
    const activeClaim = operationClaims.get(requestId)
    const knownClaim = activeClaim !== undefined && activeClaim.kind === 'control'
    if (record === undefined && admission === undefined && !knownClaim) {
      throw new BridgeError(404, 'CONTROL_OPERATION_NOT_FOUND', 'no stored runtime-control operation with this requestId')
    }
    if (record !== undefined && (!inSessionScope(record.sessionId) || cfg.denySessionIds.includes(record.sessionId))) {
      throw new BridgeError(403, 'TARGET_DENIED', 'target session is denied by policy')
    }
    if (payload.afterSeq !== undefined) {
      if (!Number.isInteger(payload.afterSeq) || payload.afterSeq < 0) {
        throw new BridgeError(400, 'BAD_AFTER_SEQ', 'afterSeq must be a non-negative integer')
      }
    }
    const afterSeq = payload.afterSeq === undefined ? null : payload.afterSeq
    const rawWait = Number(payload.waitSeconds)
    const waitSeconds = Number.isFinite(rawWait) ? Math.min(Math.max(Math.floor(rawWait), 0), CONTROL_WAIT_MAX_SECONDS) : 0
    let waitedMs = 0
    let timedOut = false
    // Pre-admission: wait (bounded) only while an admission attempt is in flight. Settled unadmitted
    // state returns immediately; control-status itself never consumes attempts and never mutates state.
    if (record === undefined && admission === undefined && knownClaim) {
      const receipt = inflightAdmissionReceipt(activeClaim, requestId, { afterSeq })
      audit(state, { action: 'control-status', outcome: 'ok', requestId, status: receipt.state })
      return receipt
    }
    if (record === undefined && admission !== undefined && admission.state === 'admitting' && waitSeconds > 0) {
      const startedAt = Date.now()
      const deadline = startedAt + waitSeconds * 1000
      while (Date.now() < deadline) {
        await sleep(CONTROL_POLL_INTERVAL_MS)
        record = controlStore.get(requestId)
        admission = controlAdmissionStore.get(requestId)
        if (record !== undefined) break
        if (admission === undefined || admission.state !== 'admitting') break
      }
      waitedMs = Date.now() - startedAt
      if (record === undefined && (admission === undefined || admission.state === 'admitting')) timedOut = true
    }
    if (record === undefined) {
      if (admission === undefined) throw new BridgeError(404, 'CONTROL_OPERATION_NOT_FOUND', 'no stored runtime-control operation with this requestId')
      const receipt = admissionReceipt(admission, { afterSeq, waitedMs, timedOut })
      audit(state, {
        action: 'control-status', outcome: 'ok', requestId,
        ...(typeof admission.sessionId === 'string' && admission.sessionId !== '' ? { sessionId: admission.sessionId } : {}),
        status: receipt.state,
      })
      return receipt
    }
    const remainingWaitSeconds = Math.max(0, (waitSeconds * 1000 - waitedMs) / 1000)
    const { observation, waitedMs: observationWaitedMs, timedOut: observationTimedOut } = await waitForControlProgress(record, { waitSeconds: remainingWaitSeconds, afterSeq })
    waitedMs += observationWaitedMs
    timedOut = observationTimedOut
    audit(state, {
      action: 'control-status', outcome: 'ok', requestId, sessionId: record.sessionId,
      status: publicObservationState(record, observation), count: (observation.lifecycle ?? []).length,
    })
    return controlReceipt(record, observation, { afterSeq, waitedMs, timedOut })
  }

  async function handleQueue(payload) {
    const resolved = await resolveControlTarget(payload.target)
    const session = resolved.session
    const inspection = await inspectForControl(session.sessionId)
    const analysis = inspection.analysis
    const active = analysis.activeTurn
    const inbox = sanitizeQueue(analysis)
    const pendingCount = inbox.nextTurn.length + inbox.nextStep.length
    audit(state, { action: 'queue', outcome: 'ok', sessionId: session.sessionId, count: pendingCount })
    return {
      sessionId: session.sessionId,
      title: session.title,
      targetKind: resolved.kind,
      running: session.running === true || active !== null,
      activeTurn: active === null ? null : {
        turn: active.turn,
        startSeq: active.startSeq,
        step: active.step,
        userRequestIds: [...active.userRequestIds],
      },
      inbox,
      pendingCount,
      observedSeq: analysis.lastSeq,
      capabilities: controlCapabilitySummary(),
    }
  }

  async function handleDoctor() {
    const caps = controlCapabilities()
    const workspaceRootCount = resolveConfiguredRoots(cfg.allowedWorkspaceRoots).length
    const outputRootCount = resolveConfiguredRoots(cfg.allowedOutputRoots).length
    const inputRootCount = resolveConfiguredRoots(cfg.allowedInputRoots).length
    let modelCatalogAvailable = typeof controller.modelCatalog === 'function'
    let modelCatalogError = null
    let nativeDefaultModel = null
    let pluginDefault = await pluginDefaultModelInfo(null)
    if (modelCatalogAvailable) {
      try {
        const catalog = await loadModelCatalog()
        nativeDefaultModel = catalog.default
        pluginDefault = await pluginDefaultModelInfo(catalog)
      } catch (error) {
        modelCatalogAvailable = false
        modelCatalogError = error instanceof BridgeError ? error.code : 'MODEL_CATALOG_UNAVAILABLE'
      }
    }
    const modelDefaultReady = cfg.defaultModelError === null
      && (!pluginDefault.configured || pluginDefault.valid === true)
    const modelReady = modelCatalogAvailable && modelDefaultReady
    const modelSwitchSupported = modelCapabilitySupported()
    const completion = completionSnapshot()
    const completionReady = completion.completionPush === true && completion.completionOutboxAvailable === true
    const messages = messageStatusSnapshot()
    const messagesReady = messages.messageStoreAvailable === true && messages.messageToolRegistered === true
    const batchStoreReady = batchStore !== null && !batchStore.corrupt
    const checks = [
      { id: 'sessionController', ok: true },
      { id: 'prompt', ok: typeof controller.prompt === 'function', required: true },
      { id: 'inspect', ok: typeof controller.inspect === 'function', required: true },
      { id: 'list', ok: typeof controller.list === 'function', required: true },
      { id: 'resolveAgent', ok: typeof controller.resolveAgent === 'function', required: false },
      { id: 'updateQueue', ok: typeof controller.updateQueue === 'function', required: false },
      { id: 'cancel', ok: typeof controller.cancel === 'function', required: false },
      { id: 'requestStore', ok: store !== null && !store.corrupt, required: true },
      { id: 'createStore', ok: createStore !== null && !createStore.corrupt, required: true },
      { id: 'controlStore', ok: controlStore !== null && !controlStore.corrupt, required: true },
      { id: 'controlAdmissionStore', ok: controlAdmissionStore !== null && !controlAdmissionStore.corrupt, required: true },
      { id: 'allowedWorkspaceRoots', ok: workspaceRootCount > 0, required: false },
      { id: 'modelCatalog', ok: modelCatalogAvailable, required: false },
      { id: 'sessionLocalModelSelection', ok: modelSwitchSupported, required: false },
      { id: 'completionSubscription', ok: completion.completionPush === true, required: false },
      { id: 'completionOutbox', ok: completion.completionOutboxAvailable === true, required: false },
      { id: 'messageStore', ok: messages.messageStoreAvailable === true, required: false },
      { id: 'messageTool', ok: messages.messageToolRegistered === true, required: false },
      { id: 'dispatchBatchStore', ok: batchStoreReady, required: false },
      { id: 'sessionArchive', ok: sessionArchiveService() !== undefined, required: false },
      { id: 'sessionAdminStore', ok: sessionAdminStore !== null && !sessionAdminStore.corrupt, required: false },
      { id: 'heartbeatStore', ok: heartbeatStore !== null && !heartbeatStore.corrupt, required: false },
      { id: 'heartbeatTimer', ok: cfg.heartbeat.enabled !== true || heartbeatTimerRunning === true, required: false },
    ]
    const controlStoreReady = controlStore !== null && !controlStore.corrupt
    const controlAdmissionReady = controlAdmissionStore !== null && !controlAdmissionStore.corrupt
    const ready = {
      queue: caps.nativeQueue && controlStoreReady && controlAdmissionReady,
      steer: caps.nativeSteer && controlStoreReady && controlAdmissionReady,
      withdraw: caps.nativeWithdraw && controlStoreReady && controlAdmissionReady,
      promote: caps.nativePromote && controlStoreReady && controlAdmissionReady,
      stop: caps.nativeStop && controlStoreReady && controlAdmissionReady,
      continue: caps.nativeContinue && controlStoreReady && controlAdmissionReady,
      pause: false,
      resume: false,
      models: modelReady,
      modelSwitch: modelSwitchSupported,
      completions: completionReady,
      messages: messagesReady,
      messageTool: messages.messageToolRegistered === true,
      dispatchBatches: batchStoreReady,
      sessionArchive: sessionArchiveService() !== undefined && sessionAdminStore !== null && !sessionAdminStore.corrupt,
      sessionManagement: cfg.sessionManagement.enabled === true && cfg.sessionManagement.error === null && sessionAdminStore !== null && !sessionAdminStore.corrupt,
      heartbeat: cfg.heartbeat.enabled !== true || (heartbeatTimerRunning === true && heartbeatStore !== null && !heartbeatStore.corrupt),
      sessionDelete: false,
      images: true,
      unlimitedTaskConcurrency: true,
    }
    audit(state, { action: 'doctor', outcome: 'ok', count: checks.length })
    return {
      bridge: BRIDGE_ID,
      bridgeVersion: BRIDGE_VERSION,
      protocol: PROTOCOL_VERSION,
      nativeProtocol: NATIVE_PROTOCOL_VERSION,
      controlProtocol: CONTROL_PROTOCOL_VERSION,
      artifactProtocol: ARTIFACT_PROTOCOL_VERSION,
      services: {
        sessionController: true,
        workspaceChanges: workspaceChangesService() !== undefined,
        workspaceRegistry: workspaceRegistryService() !== undefined,
        fileUploads: fileUploadsService() !== undefined,
        llm: llmService() !== undefined,
        tools: messageToolServiceAvailable === true,
      },
      capabilities: caps,
      capabilitiesSummary: controlCapabilitySummary(caps),
      asyncDispatch: true,
      dispatchProtocol: DISPATCH_PROTOCOL_VERSION,
      batchProtocol: BATCH_PROTOCOL_VERSION,
      concurrency: concurrencySnapshot(),
      unlimitedTaskConcurrency: true,
      maxConcurrentSends: null,
      maxConcurrentCreates: null,
      maxConcurrentControls: null,
      maxDispatchTasks: null,
      transportLimits: { httpBodyBytes: MAX_BODY_BYTES, inputMaxFiles: cfg.inputMaxFiles, imageMaxFiles: cfg.imageMaxFiles, inputMaxFileBytes: cfg.inputMaxFileBytes, inputMaxTotalBytes: cfg.inputMaxTotalBytes },
      imagesEnabled: true,
      imageMaxFiles: cfg.imageMaxFiles,
      batchCount: batchStore === null ? 0 : batchStore.count,
      batchStoreCorrupt: batchStore === null ? false : batchStore.corrupt,
      ...messages,
      modelProtocol: MODEL_PROTOCOL_VERSION,
      defaultModel: cfg.defaultModel !== null ? { ...cfg.defaultModel } : null,
      defaultModelError: cfg.defaultModelError,
      defaultModelSource: cfg.defaultModel !== null || cfg.defaultModelError !== null ? 'plugin' : 'native',
      nativeDefaultModel: nativeDefaultModel !== null ? { ...nativeDefaultModel } : null,
      pluginDefault: {
        configured: pluginDefault.configured === true,
        valid: pluginDefault.valid,
        selection: pluginDefault.selection !== null ? { ...pluginDefault.selection } : null,
        resolved: pluginDefault.resolved !== null ? { ...pluginDefault.resolved } : null,
        errorCode: pluginDefault.errorCode,
        ...(pluginDefault.configError !== null ? { configError: pluginDefault.configError } : {}),
      },
      modelCatalogAvailable,
      ...(modelCatalogError !== null ? { modelCatalogError } : {}),
      modelSwitchSupported,
      ...completion,
      sessionManagementProtocol: SESSION_MANAGEMENT_PROTOCOL_VERSION,
      sessionManagement: sessionManagementSnapshot(),
      heartbeatProtocol: HEARTBEAT_PROTOCOL_VERSION,
      heartbeat: heartbeatSnapshot(),
      createTimeoutMs: cfg.createTimeoutMs,
      modelSelectTimeoutMs: cfg.modelSelectTimeoutMs,
      createReconciliation: createReconciliationSnapshot(),
      stores: {
        requestCount: store === null ? 0 : store.count,
        requestStoreCorrupt: store === null ? false : store.corrupt,
        createRequestCount: createStore === null ? 0 : createStore.count,
        createStoreCorrupt: createStore === null ? false : createStore.corrupt,
        controlOperationCount: controlStore === null ? 0 : controlStore.count,
        controlStoreCorrupt: controlStore === null ? false : controlStore.corrupt,
        controlAdmissionCount: controlAdmissionStore === null ? 0 : controlAdmissionStore.count,
        controlAdmissionStoreCorrupt: controlAdmissionStore === null ? false : controlAdmissionStore.corrupt,
        modelRequestCount: modelStore === null ? 0 : modelStore.count,
        modelStoreCorrupt: modelStore === null ? false : modelStore.corrupt,
        batchCount: batchStore === null ? 0 : batchStore.count,
        batchStoreCorrupt: batchStore === null ? false : batchStore.corrupt,
        messageCount: messageStore === null ? 0 : messageStore.count,
        messageUnacked: messageStore === null ? 0 : messageStore.unackedCount,
        messageStoreCorrupt: messageStore === null ? false : messageStore.corrupt,
        messageStoreDegraded: messageStore === null ? false : messageStore.degraded,
        completionOutboxCount: completionOutbox === null ? 0 : completionOutbox.count,
        completionOutboxCorrupt: completionOutbox === null ? false : completionOutbox.corrupt,
        completionOutboxDegraded: completionOutbox === null ? false : completionOutbox.degraded,
        sessionOperationCount: sessionAdminStore === null ? 0 : sessionAdminStore.count,
        sessionOperationStoreCorrupt: sessionAdminStore === null ? false : sessionAdminStore.corrupt,
        heartbeatStateCount: heartbeatStore === null ? 0 : heartbeatStore.count,
        heartbeatStateStoreCorrupt: heartbeatStore === null ? false : heartbeatStore.corrupt,
      },
      authorization: {
        allowedWorkspaceRootCount: workspaceRootCount,
        allowedOutputRootCount: outputRootCount,
        allowedInputRootCount: inputRootCount,
        allowWorkspaceCreation: cfg.allowWorkspaceCreation === true,
      },
      checks,
      ready,
      notes: [
        'native Pause/Resume of an active session/turn is not present in DSH 0.2.0-rc.2 sessionController; goal pause/resume is a different concept',
        'stop uses native sessionController.cancel (agent.cancel({kind:"user"}, {keepInbox:true})); it aborts the current turn and preserves pending inbox',
        'continue is a new native turn with an explicit prompt; it is not a frozen-turn resume',
        'models lists native adapter-advertised models only; credentials/quota are not probed and no API key/token/base URL is read or returned',
        'defaultModel applies to newly created sessions only; native default is never mutated and existing sessions keep their model unless /v1/select-model is called explicitly',
        'session archive/unarchive use native workspaceRegistry.archiveSession/unarchiveSession without stopActivity; active turns/jobs/subagents/schedules are refused, never stopped; delete is unavailable (no native session-delete API) and /v1/session-delete always refuses',
        'completion push requires an active native session/event subscription and a listening client; it is not a background wake mechanism for Dot',
        'heartbeat is a local-only proactive inbox event (kind progress, heartbeat:true, reportToUser:false) for owner-authorized active tasks; it reuses /v1/messages long-poll + messages-ack, never a new endpoint, never forwarded externally, and is not a true cloud wake; inspect-only cadence configurable, default 30s',
        'no plugin-defined task/concurrency/dispatch limits; finite HTTP body/input limits are transport limits only; native limits/429 are reported explicitly and never auto-retried indefinitely',
        'images[]/inputFiles images become native typed image content parts admitted by DSH attachment/model modality checks; unsupported models fail explicitly, never as read_image path text',
        'message_dot is a native DSH tool scoped to a bridge-authorized active turn; messages are durable locally with cursor/ACK; Dot replies use native queue/steer and can set inReplyTo, no recursive task creation',
        'installation writes files only; upgrade/rollback take effect only after the DSH host loads the new plugin (usually a restart); this bridge never restarts/activates the host',
      ],
    }
  }

  async function executeControlWithClaim({ requestId, action, rawTarget, targetHash, text, expectedTurn, expectedRequestId, targetRequestId, afterStopRequestId, waitSeconds, intentHash }) {
    const conflictError = (existingAction, existingSessionId) => new BridgeError(409, 'CONTROL_REQUEST_ID_CONFLICT', 'requestId was already used for a different runtime-control action or parameters', {
      requestId, action: existingAction, sessionId: existingSessionId,
    })
    const admission = controlAdmissionFor(requestId)
    const controlRecord = controlStore !== null && !controlStore.corrupt ? controlStore.get(requestId) : undefined

    if (controlRecord !== undefined) {
      // Existing admitted operation: conflict-check parameters against the stored record without trusting
      // listAll. When the admission binding matches (same intentHash), replay stays bound to the original
      // sessionId and skips the pre-admission list; legacy 0.7 records without an admission binding fall
      // back to exact target resolution before any replay observation/mutation.
      const payloadHashForStored = controlPayloadHash({
        action, sessionId: controlRecord.sessionId, text, expectedTurn, expectedRequestId, targetRequestId, afterStopRequestId,
      })
      if (controlRecord.action !== action || controlRecord.payloadHash !== payloadHashForStored) {
        throw conflictError(controlRecord.action, controlRecord.sessionId)
      }
      if (admission !== undefined) {
        if (admission.intentHash !== '' && admission.intentHash !== intentHash) throw conflictError(controlRecord.action, controlRecord.sessionId)
        if (admission.sessionId !== null && admission.sessionId !== controlRecord.sessionId) throw conflictError(controlRecord.action, controlRecord.sessionId)
      }
      const admissionMatches = admission !== undefined && admission.intentHash !== '' && admission.intentHash === intentHash && admission.sessionId === controlRecord.sessionId
      let boundCwd = null
      let boundOrigin = null
      if (admissionMatches) {
        boundCwd = admission.sessionCwd
        boundOrigin = admission.origin
      } else {
        let resolved
        try {
          resolved = await resolveControlTarget(rawTarget)
        } catch (error) {
          throw replayTargetError(controlRecord, admission, error)
        }
        if (resolved.session.sessionId !== controlRecord.sessionId) throw conflictError(controlRecord.action, controlRecord.sessionId)
        boundCwd = resolved.session.cwd ?? null
        boundOrigin = resolved.session.origin ?? null
      }
      if (!inSessionScope(controlRecord.sessionId) || cfg.denySessionIds.includes(controlRecord.sessionId)) {
        throw new BridgeError(403, 'TARGET_DENIED', 'target session is on the bridge deny list', { sessionId: controlRecord.sessionId, replayed: true })
      }
      if (boundOrigin === 'subagent') {
        throw new BridgeError(403, 'CONTROL_SUBAGENT_UNSUPPORTED', 'runtime control supports ordinary sessions only', { replayed: true })
      }
      if (typeof boundCwd === 'string' && boundCwd !== '') {
        const roots = buildArtifactRoots(cfg, boundCwd)
        if (!roots.cwdAuthorized) {
          throw new BridgeError(403, 'CONTROL_SESSION_NOT_AUTHORIZED', 'control target workspace is not inside allowedWorkspaceRoots', { replayed: true })
        }
      }
      assertNotArchivedForMutation(controlRecord.sessionId)
      const receipt = await handleExistingControl(controlRecord, { text, waitSeconds })
      audit(state, { action: 'control', phase: 'replayed', status: receipt.state, requestId, sessionId: controlRecord.sessionId })
      return receipt
    }

    // No admitted control record yet. An admission record means an earlier pre-admission attempt exists.
    if (admission !== undefined) {
      if (admission.intentHash !== intentHash) throw conflictError(admission.action, admission.sessionId)
      if (admission.state === 'admitted') {
        // Admission recorded as admitted but control record is missing: never replay or call native again.
        const state = admission.action === 'stop' ? 'stop_uncertain' : 'uncertain'
        throw new BridgeError(409, 'CONTROL_RECOVERY_UNSAFE', 'admission record says this operation was admitted but its control record is missing; refusing to replay or call native again', {
          requestId, action: admission.action, state, recordedState: admission.state,
          operationState: 'uncertain', admissionState: admission.state, admissionStage: admission.stage,
          admissionPersisted: true, controlRecordPersisted: false, recordPersisted: false,
          errorCode: 'CONTROL_ADMISSION_STATE_UNSAFE', errorClass: 'ADMISSION',
          nativeCancelCalled: admission.nativeCancelCalled === true, nativeMutationAttempted: admission.nativeMutationAttempted === true, nativeAccepted: admission.nativeAccepted ?? null,
          stopAttribution: admission.action === 'stop' ? (admission.nativeCancelCalled ? CONTROL_STOP_ATTRIBUTION.cancelUncertain : CONTROL_STOP_ATTRIBUTION.notAttempted) : null,
          stopConfirmed: false, turnAbortedUnattributed: false,
          retryable: false, safeToRetrySameRequestId: false, automaticRetry: false,
        })
      }
      // FINAL policy/guard refusal: same requestId returns the same final refusal without consuming attempts or native calls.
      if (admission.final === true) throw finalAdmissionError(admission)
      // Transient pre-admission attempts are bounded (initial + max 2 retries). Exhausted same-ID POST => 429.
      if (admission.attempts >= admission.maxAttempts) {
        throw new BridgeError(429, 'CONTROL_ADMISSION_RETRY_EXHAUSTED', 'control admission attempts are exhausted for this requestId; no native call was attempted; start a new requestId only if the operation is still desired', {
          requestId, action, stage: 'pre_admission', admissionStage: admission.stage ?? 'target_resolve',
          operationState: 'unadmitted', admissionState: 'unadmitted', admissionPersisted: true, controlRecordPersisted: false, recordPersisted: false,
          final: true, retryable: false, safeToRetrySameRequestId: false, automaticRetry: false,
          attempts: admission.attempts, maxAttempts: admission.maxAttempts, attemptsRemaining: 0, retryExhausted: true,
          errorClass: 'ADMISSION', errorCode: 'CONTROL_ADMISSION_RETRY_EXHAUSTED', lastErrorCode: admission.errorCode,
          nativeCancelCalled: false, nativeMutationAttempted: false, nativeAccepted: null,
          hint: 'no native mutation/cancel was attempted; control-status remains readable; start a new requestId only if the operation is still desired',
        })
      }
    } else {
      const otherOwner = existingStoreOwner(requestId, 'control')
      if (otherOwner !== null) {
        throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId is already owned by a different bridge operation', {
          requestId, existingAction: otherOwner,
        })
      }
    }

    // Persist admission intent (attempts+1) BEFORE listAll so a list timeout is visible via control-status
    // and bounded same-requestId retry can recover. No native mutation is attempted in this phase.
    // F2: when admission already binds this intent to a session (e.g. retry after a precheck inspect
    // timeout), skip listAll and re-check deny/archive/cwd/origin/title from the binding so a busy list
    // cannot block same-ID recovery. Only target_resolve-stage failures (sessionId still null) list again.
    const attempts = admission === undefined ? 1 : admission.attempts + 1
    const boundRetry = admission !== undefined && admission.sessionId !== null && admission.intentHash === intentHash
    let admissionNow
    try {
      admissionNow = persistAdmission(normalizeControlAdmissionRecord({
        ...(admission ?? {}),
        requestId, action, intentHash, targetHash,
        expectedTurn, expectedRequestId, targetRequestId, afterStopRequestId,
        state: 'admitting', stage: boundRetry ? 'inspect' : 'target_resolve', attempts,
        serverBusy: false, retryable: false, final: false, errorCode: null, errorClass: null, errorStatus: null, errorDetails: null,
        nativeMutationAttempted: false, nativeCancelCalled: false, nativeAccepted: null,
        createdAt: admission?.createdAt ?? nowIso(), updatedAt: nowIso(),
      }))
    } catch (error) {
      throw error instanceof BridgeError ? error : new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'cannot persist control admission intent')
    }
    let session
    let sessionId
    if (boundRetry) {
      sessionId = admissionNow.sessionId
      session = { sessionId, cwd: admissionNow.sessionCwd, origin: admissionNow.origin }
      try {
        if (!inSessionScope(sessionId) || cfg.denySessionIds.includes(sessionId)) {
          throw new BridgeError(403, 'TARGET_DENIED', 'target session is on the bridge deny list', { sessionId })
        }
        if (admissionNow.origin === 'subagent') {
          throw new BridgeError(403, 'CONTROL_SUBAGENT_UNSUPPORTED', 'runtime control supports ordinary sessions only')
        }
        if (typeof admissionNow.sessionCwd === 'string' && admissionNow.sessionCwd !== '') {
          const roots = buildArtifactRoots(cfg, admissionNow.sessionCwd)
          if (!roots.cwdAuthorized) {
            throw new BridgeError(403, 'CONTROL_SESSION_NOT_AUTHORIZED', 'control target workspace is not inside allowedWorkspaceRoots')
          }
        }
        // continue has no precheck inspect; verify ordinary/title/cwd from inspect meta explicitly.
        if (action === 'continue') await inspectForControl(sessionId, { recheckCwd: true })
      } catch (error) {
        throw await recordAdmissionFailure(admissionNow, error instanceof BridgeError ? error : new BridgeError(502, 'NATIVE_LIST_FAILED', 'control target re-verification failed'), { stage: 'inspect', sessionId })
      }
    } else {
      let resolved
      try {
        resolved = await resolveControlTarget(rawTarget)
      } catch (error) {
        throw await recordAdmissionFailure(admissionNow, error, { stage: 'target_resolve' })
      }
      session = resolved.session
      sessionId = session.sessionId
      if (admissionNow.sessionId !== null && admissionNow.sessionId !== sessionId) {
        const conflict = new BridgeError(409, 'CONTROL_REQUEST_ID_CONFLICT', 'requestId is already bound to a different target session; refusing to retarget', {
          requestId, action, sessionId: admissionNow.sessionId, resolvedSessionId: sessionId, reason: 'target_session_changed',
        })
        throw await recordAdmissionFailure(admissionNow, conflict, { stage: 'target_resolve', sessionId })
      }
    }
    const payloadHash = controlPayloadHash({ action, sessionId, text, expectedTurn, expectedRequestId, targetRequestId, afterStopRequestId })
    try {
      persistAdmission({
        ...admissionNow,
        sessionId,
        sessionCwd: typeof session.cwd === 'string' && session.cwd !== '' ? session.cwd : admissionNow.sessionCwd,
        origin: typeof session.origin === 'string' && session.origin !== '' ? session.origin : admissionNow.origin,
        payloadHash,
        state: 'admitting', stage: 'inspect', updatedAt: nowIso(),
      })
    } catch (error) {
      throw await recordAdmissionFailure(admissionNow, error instanceof BridgeError ? error : new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'cannot persist control admission state'), { stage: 'inspect', sessionId })
    }
    const record = normalizeControlRecord({
      requestId, action, sessionId, payloadHash,
      state: 'pending_control', nativeAccepted: null,
      expectedTurn, expectedRequestId, targetRequestId, afterStopRequestId,
      createdAt: nowIso(), updatedAt: nowIso(),
    })
    // No plugin-defined control concurrency cap; per-request claims and native queue ordering still apply.
    return executeNewControl(record, { text, waitSeconds })
  }

  async function handleControl(payload) {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : ''
    if (!REQUEST_ID_RE.test(requestId)) throw new BridgeError(400, 'BAD_REQUEST_ID', 'requestId must match ^[A-Za-z0-9._:-]{8,100}$')
    const action = typeof payload.action === 'string' ? payload.action.trim() : ''
    if (!CONTROL_ACTIONS.has(action)) {
      throw new BridgeError(400, 'BAD_CONTROL_ACTION', 'action must be queue, steer, withdraw, promote, stop, continue, pause, or resume')
    }
    if (payload.inputFiles !== undefined) {
      throw new BridgeError(400, 'CONTROL_INPUT_UNSUPPORTED', 'runtime control messages are text-only in this P0; use send with inputFiles for a new idle turn')
    }
    // target shape is validated before any admission intent; the raw target is only ever hashed into admission state.
    const rawTarget = typeof payload.target === 'string' ? payload.target.trim() : ''
    if (rawTarget === '') {
      throw new BridgeError(400, 'TARGET_REQUIRED', 'target must be a non-empty exact session id or exact session title')
    }
    const targetHash = sha256Hex(rawTarget)

    // pause/resume are unsupported capabilities, not admission attempts: preserve baseline target/archive
    // precedence (e.g. archived target => 409 SESSION_ARCHIVED) while still classifying list timeouts.
    if (action === 'pause' || action === 'resume') {
      const resolved = await resolveControlTarget(rawTarget)
      assertNotArchivedForMutation(resolved.session.sessionId)
      if (action === 'pause') {
        throw new BridgeError(501, 'NATIVE_PAUSE_UNSUPPORTED', 'DSH 0.2.0-rc.2 has no native session/turn pause; use stop for native abort and continue for a new turn', {
          action: 'pause', nativePause: false, paused: false, alternatives: ['stop', 'continue'],
        })
      }
      throw new BridgeError(501, 'NATIVE_RESUME_UNSUPPORTED', 'DSH 0.2.0-rc.2 has no frozen-turn resume; continue starts a new native turn with an explicit prompt', {
        action: 'resume', nativeResume: false, resumed: false, alternatives: ['continue'],
      })
    }
    if (controlStore === null || controlStore.corrupt) {
      throw new BridgeError(503, 'CONTROL_STORE_UNAVAILABLE', 'control-operation store is unavailable')
    }
    if (controlAdmissionStore === null || controlAdmissionStore.corrupt) {
      throw new BridgeError(503, 'CONTROL_ADMISSION_STORE_UNAVAILABLE', 'control admission store is unavailable')
    }

    const textActions = CONTROL_PROMPT_ACTIONS.has(action)
    let text = ''
    if (textActions) {
      text = typeof payload.text === 'string' ? payload.text.trim() : ''
      if (text === '') throw new BridgeError(400, 'CONTROL_TEXT_REQUIRED', `${action} requires a non-empty text`)
      if (text.length > MAX_TEXT_CHARS) throw new BridgeError(413, 'CONTROL_TEXT_TOO_LONG', `text exceeds ${MAX_TEXT_CHARS} characters`)
    } else if (payload.text !== undefined) {
      throw new BridgeError(400, 'CONTROL_FIELD_INVALID', 'text is not allowed for this control action')
    }

    let expectedTurn = null
    if (payload.expectedTurn !== undefined) {
      if (!Number.isInteger(payload.expectedTurn) || payload.expectedTurn < 1) {
        throw new BridgeError(400, 'CONTROL_EXPECTED_TURN_INVALID', 'expectedTurn must be a positive integer')
      }
      expectedTurn = payload.expectedTurn
    }
    if (['steer', 'stop', 'promote'].includes(action) && expectedTurn === null) {
      throw new BridgeError(400, 'CONTROL_EXPECTED_TURN_REQUIRED', `${action} requires expectedTurn for exact turn targeting`)
    }
    if (['withdraw', 'continue'].includes(action) && expectedTurn !== null) {
      throw new BridgeError(400, 'CONTROL_FIELD_INVALID', 'expectedTurn is not valid for this control action')
    }

    let expectedRequestId = null
    if (payload.expectedRequestId !== undefined) {
      if (typeof payload.expectedRequestId !== 'string' || !REQUEST_ID_RE.test(payload.expectedRequestId.trim())) {
        throw new BridgeError(400, 'CONTROL_EXPECTED_REQUEST_INVALID', 'expectedRequestId must match ^[A-Za-z0-9._:-]{8,100}$')
      }
      expectedRequestId = payload.expectedRequestId.trim()
      if (!['queue', 'steer', 'promote', 'stop'].includes(action)) {
        throw new BridgeError(400, 'CONTROL_FIELD_INVALID', 'expectedRequestId is not valid for this control action')
      }
    }

    let targetRequestId = null
    if (payload.targetRequestId !== undefined) {
      if (typeof payload.targetRequestId !== 'string' || !REQUEST_ID_RE.test(payload.targetRequestId.trim())) {
        throw new BridgeError(400, 'CONTROL_TARGET_REQUEST_INVALID', 'targetRequestId must match ^[A-Za-z0-9._:-]{8,100}$')
      }
      targetRequestId = payload.targetRequestId.trim()
    }
    if (['withdraw', 'promote'].includes(action)) {
      if (targetRequestId === null) throw new BridgeError(400, 'CONTROL_TARGET_REQUEST_REQUIRED', `${action} requires targetRequestId naming the queued operation`)
      if (targetRequestId === requestId) throw new BridgeError(400, 'CONTROL_TARGET_REQUEST_INVALID', 'targetRequestId must differ from the control operation requestId')
    } else if (targetRequestId !== null) {
      throw new BridgeError(400, 'CONTROL_FIELD_INVALID', 'targetRequestId is only valid for withdraw/promote')
    }

    let afterStopRequestId = null
    if (payload.afterStopRequestId !== undefined) {
      if (typeof payload.afterStopRequestId !== 'string' || !REQUEST_ID_RE.test(payload.afterStopRequestId.trim())) {
        throw new BridgeError(400, 'CONTROL_AFTER_STOP_INVALID', 'afterStopRequestId must match ^[A-Za-z0-9._:-]{8,100}$')
      }
      afterStopRequestId = payload.afterStopRequestId.trim()
    }
    if (action === 'continue') {
      if (afterStopRequestId === null) throw new BridgeError(400, 'CONTROL_AFTER_STOP_REQUIRED', 'continue requires afterStopRequestId naming a confirmed stop operation')
    } else if (afterStopRequestId !== null) {
      throw new BridgeError(400, 'CONTROL_FIELD_INVALID', 'afterStopRequestId is only valid for continue')
    }

    const rawWait = Number(payload.waitSeconds)
    const waitSeconds = Number.isFinite(rawWait) ? Math.min(Math.max(Math.floor(rawWait), 0), CONTROL_WAIT_MAX_SECONDS) : 0
    const intentHash = controlIntentHash({ action, target: rawTarget, text, expectedTurn, expectedRequestId, targetRequestId, afterStopRequestId })

    // Per-request claim serializes ALL same-requestId control requests (new + replay) so a pending stop
    // can never be cancelled twice by concurrent replays. No await between the active-claim check and claim.
    const activeClaim = operationClaims.get(requestId)
    if (activeClaim !== undefined) {
      if (activeClaim.kind !== 'control' || activeClaim.intentHash !== intentHash || activeClaim.action !== action) {
        throw operationConflictError(requestId, 'control', activeClaim.kind)
      }
      const outcome = activeClaim.promise === null ? null : await activeClaim.promise
      if (outcome?.ok === true) return outcome.value
      if (outcome?.error instanceof BridgeError) throw outcome.error
      throw new BridgeError(500, 'CONTROL_FLIGHT_FAILED', 'concurrent control operation failed')
    }
    const otherOwner = existingStoreOwner(requestId, 'control')
    if (otherOwner !== null) {
      throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId is already owned by a different bridge operation', {
        requestId, existingAction: otherOwner,
      })
    }

    let settleFlight
    const flightPromise = new Promise((resolvePromise) => { settleFlight = resolvePromise })
    let controlClaim
    {
      const acquired = acquireOperationClaim({ requestId, kind: 'control', payloadHash: intentHash, sessionId: null })
      controlClaim = acquired.claim
      controlClaim.intentHash = intentHash
      controlClaim.action = action
      if (acquired.existing) {
        const outcome = controlClaim.promise === null ? null : await controlClaim.promise
        if (outcome?.ok === true) return outcome.value
        if (outcome?.error instanceof BridgeError) throw outcome.error
        throw new BridgeError(500, 'CONTROL_FLIGHT_FAILED', 'concurrent control operation failed')
      }
      controlClaim.promise = flightPromise
      controlFlights.set(requestId, flightPromise)
    }
    let outcome
    try {
      const receipt = await executeControlWithClaim({
        requestId, action, rawTarget, targetHash, text,
        expectedTurn, expectedRequestId, targetRequestId, afterStopRequestId,
        waitSeconds, intentHash,
      })
      outcome = { ok: true, value: receipt }
      return receipt
    } catch (error) {
      outcome = { ok: false, error }
      throw error
    } finally {
      if (controlFlights.get(requestId) === flightPromise) controlFlights.delete(requestId)
      releaseOperationClaim(controlClaim)
      settleFlight(outcome ?? { ok: false, error: new BridgeError(500, 'INTERNAL', 'control aborted') })
    }
  }

  /** 解析并校验目标，返回唯一会话（同时执行 deny 检查）。 */
  async function resolveTarget(rawTarget) {
    const summaries = await listAll(controller)
    const resolved = resolveExact(summaries, rawTarget)
    requireSessionScope(resolved.session.sessionId)
    if (cfg.sessionScopeId && !buildArtifactRoots(cfg, resolved.session.cwd).cwdAuthorized) {
      throw new BridgeError(403, 'TARGET_DENIED', 'target is outside the authorized project')
    }
    assertNotDenied(cfg, resolved.session)
    return resolved
  }

  // -------------------------------------------------------------------------
  // 0.7 Native session archive/unarchive (P0): workspaceRegistry only.
  // Never passes stopActivity:true, never stops/aborts work, never deletes session files.
  // Native session-delete is absent; /v1/session-delete is an explicit fail-closed refusal.
  // -------------------------------------------------------------------------
  const SESSION_ADMIN_ACTION_LABEL = { archive: 'session-archive', unarchive: 'session-unarchive' }

  function sessionActivityKinds(activity) {
    const kinds = []
    for (const item of Array.isArray(activity) ? activity : []) {
      const kind = typeof item?.kind === 'string' && SESSION_ACTIVE_KINDS.has(item.kind) ? item.kind : 'other'
      if (!kinds.includes(kind)) kinds.push(kind)
    }
    return kinds.slice(0, 8)
  }

  function nativeSessionAdminError(error) {
    const name = typeof error?.name === 'string' ? error.name : ''
    const code = typeof error?.code === 'string' ? error.code : ''
    if (name === 'WorkspaceUnknownSessionError' || code === 'session/not-found') return { kind: 'not_found' }
    if (name === 'WorkspaceActiveSessionError' || code === 'workspace/session-active') return { kind: 'active', activityKinds: sessionActivityKinds(error?.activity) }
    return { kind: 'other' }
  }

  function sessionAdminFailureCode(action, suffix) {
    return action === 'archive' ? `SESSION_ARCHIVE_${suffix}` : `SESSION_UNARCHIVE_${suffix}`
  }

  function sameSessionCwd(expected, actual) {
    if (typeof expected !== 'string' || expected.trim() === '' || typeof actual !== 'string' || actual === '') return false
    let a = expected
    let b = actual
    try { a = realpathSync(expected) } catch { /* lexical compare */ }
    try { b = realpathSync(actual) } catch { /* lexical compare */ }
    return normalizePathForCompare(a) === normalizePathForCompare(b)
  }

  /** Validate explicit-ID-only archive/unarchive payload; no title/target shortcuts. */
  function parseSessionAdminRequest(action, payload) {
    const sm = cfg.sessionManagement
    if (sm.error !== null || sm.enabled !== true || sm.ownerIdentity === null) {
      throw new BridgeError(403, 'SESSION_MANAGEMENT_DISABLED', 'session management is disabled; configure sessionManagement.ownerIdentity locally to enable archive/unarchive', {
        enabled: false, configError: sm.error ?? null, nativeSessionDelete: false,
      })
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new BridgeError(400, 'BAD_REQUEST', 'JSON object body required')
    }
    for (const field of SESSION_ID_ONLY_FIELDS) {
      if (payload[field] !== undefined) {
        throw new BridgeError(400, 'SESSION_ID_ONLY', 'session archive/unarchive accepts only an explicit full sessionId; target/title/cwd shortcuts are not accepted', {
          field, hint: 'use sessionId plus optional expectedTitle/expectedCwd',
        })
      }
    }
    if (payload.sessionId === undefined || payload.sessionId === null) {
      throw new BridgeError(400, 'SESSION_ID_REQUIRED', 'sessionId is required and must be the full exact session id', {})
    }
    if (typeof payload.sessionId !== 'string') {
      throw new BridgeError(400, 'SESSION_ID_INVALID', 'sessionId must be a string', {})
    }
    const sessionId = payload.sessionId.trim()
    if (sessionId === '') throw new BridgeError(400, 'SESSION_ID_REQUIRED', 'sessionId is required and must be the full exact session id', {})
    if (sessionId.length > 200 || /[\s\u0000-\u001f\u007f]/.test(sessionId)) {
      throw new BridgeError(400, 'SESSION_ID_INVALID', 'sessionId must be one full session id without whitespace/control characters', {})
    }
    if (payload.ownerIdentity === undefined || payload.ownerIdentity === null) {
      throw new BridgeError(400, 'OWNER_IDENTITY_REQUIRED', 'ownerIdentity is required for session archive/unarchive', {})
    }
    if (typeof payload.ownerIdentity !== 'string') {
      throw new BridgeError(400, 'OWNER_IDENTITY_INVALID', 'ownerIdentity must be a non-empty label of at most 80 characters', {})
    }
    const owner = payload.ownerIdentity.trim()
    if (owner === '' || owner.length > SESSION_OWNER_IDENTITY_MAX || /[\u0000-\u001f\u007f]/.test(owner)) {
      throw new BridgeError(400, 'OWNER_IDENTITY_INVALID', 'ownerIdentity must be a non-empty label of at most 80 characters', {})
    }
    const ownerMatchesConfig = owner === sm.ownerIdentity
    if (!ownerMatchesConfig) {
      throw new BridgeError(403, 'OWNER_IDENTITY_MISMATCH', 'ownerIdentity does not match the locally configured sessionManagement.ownerIdentity', { ownerAuthorized: false })
    }
    let expectedTitle
    if (payload.expectedTitle !== undefined) {
      if (typeof payload.expectedTitle !== 'string' || payload.expectedTitle === '' || payload.expectedTitle.length > 2000 || /[\u0000-\u001f\u007f]/.test(payload.expectedTitle)) {
        throw new BridgeError(400, 'EXPECTED_TITLE_INVALID', 'expectedTitle must be a non-empty exact title string', {})
      }
      expectedTitle = payload.expectedTitle
    }
    let expectedCwd
    if (payload.expectedCwd !== undefined) {
      if (typeof payload.expectedCwd !== 'string' || payload.expectedCwd.trim() === '' || payload.expectedCwd.length > 4000 || /[\u0000-\u001f\u007f]/.test(payload.expectedCwd)) {
        throw new BridgeError(400, 'EXPECTED_CWD_INVALID', 'expectedCwd must be a non-empty path string', {})
      }
      expectedCwd = payload.expectedCwd
    }
    let requestId
    if (payload.requestId === undefined || payload.requestId === null) {
      requestId = `dot-${randomUUID()}`
    } else {
      if (typeof payload.requestId !== 'string' || !REQUEST_ID_RE.test(payload.requestId.trim())) {
        throw new BridgeError(400, 'BAD_REQUEST_ID', 'requestId must match ^[A-Za-z0-9._:-]{8,100}$', {})
      }
      requestId = payload.requestId.trim()
    }
    const ownerHash = sha256Hex(owner)
    const expectedTitleHash = expectedTitle === undefined ? null : sha256Hex(expectedTitle)
    const expectedCwdHash = expectedCwd === undefined ? null : sha256Hex(expectedCwd)
    const payloadHash = sha256Hex(JSON.stringify({ action, sessionId, ownerHash, expectedTitleHash, expectedCwdHash }))
    return { action, sessionId, owner, ownerMatchesConfig, expectedTitle, expectedCwd, requestId, ownerHash, expectedTitleHash, expectedCwdHash, payloadHash }
  }

  function assertSessionAdminOwner(parsed) {
    if (parsed.ownerMatchesConfig !== true) {
      throw new BridgeError(403, 'OWNER_IDENTITY_MISMATCH', 'ownerIdentity does not match the locally configured sessionManagement.ownerIdentity', { ownerAuthorized: false })
    }
  }

  async function resolveAdminSession(sessionId) {
    requireSessionScope(sessionId)
    let summaries
    try {
      summaries = await listAll(controller)
    } catch {
      throw new BridgeError(502, 'SESSION_LOOKUP_FAILED', 'could not list native sessions for exact target verification; no archive mutation was attempted', {
        sessionId, retryable: true, nativeStateVerified: false,
      })
    }
    const matches = summaries.filter((session) => session.sessionId === sessionId)
    if (matches.length !== 1) {
      throw new BridgeError(404, 'SESSION_NOT_FOUND', 'no session with this exact sessionId exists', { sessionId })
    }
    const session = matches[0]
    assertNotDenied(cfg, session)
    let roots
    try { roots = buildArtifactRoots(cfg, session.cwd) } catch { roots = null }
    if (roots === null || !roots.cwdAuthorized) {
      throw new BridgeError(403, 'SESSION_TARGET_NOT_AUTHORIZED', 'target session workspace is not inside allowedWorkspaceRoots', { sessionId })
    }
    if (session.origin === 'subagent' || (typeof session.parentSessionId === 'string' && session.parentSessionId !== '')) {
      throw new BridgeError(403, 'SESSION_SUBAGENT_UNSUPPORTED', 'session management supports ordinary sessions only', { sessionId })
    }
    return session
  }

  function checkAdminExpectations(session, parsed) {
    let titleMatched = null
    let cwdMatched = null
    if (parsed.expectedTitle !== undefined) {
      titleMatched = session.title === parsed.expectedTitle
      if (!titleMatched) {
        throw new BridgeError(409, 'EXPECTED_TITLE_MISMATCH', 'expectedTitle does not match the target session title; nothing was written', {
          sessionId: session.sessionId, expectedTitleMatched: false,
        })
      }
    }
    if (parsed.expectedCwd !== undefined) {
      cwdMatched = sameSessionCwd(parsed.expectedCwd, session.cwd)
      if (!cwdMatched) {
        throw new BridgeError(409, 'EXPECTED_CWD_MISMATCH', 'expectedCwd does not match the target session cwd; nothing was written', {
          sessionId: session.sessionId, expectedCwdMatched: false,
        })
      }
    }
    return { titleMatched, cwdMatched }
  }

  function buildSessionAdminResponse({ action, record, session, parsed, expected, beforeArchived, currentArchived, archiveSetSize, changed, replayed, deduplicated, recovered, nativeCalled, nativeErrorCode, warnings, verified: verifiedOverride }) {
    const desired = action === 'archive'
    const verified = verifiedOverride === undefined ? currentArchived === desired : verifiedOverride === true
    return {
      protocol: SESSION_MANAGEMENT_PROTOCOL_VERSION,
      action,
      requestId: record.requestId,
      sessionId: session.sessionId,
      title: session.title,
      cwd: session.cwd,
      owner: { identity: parsed.owner, authorized: true },
      expected: {
        title: parsed.expectedTitle ?? null,
        cwd: parsed.expectedCwd ?? null,
        titleMatched: expected.titleMatched ?? null,
        cwdMatched: expected.cwdMatched ?? null,
      },
      before: { archived: beforeArchived === true },
      after: { archived: currentArchived === true },
      archived: currentArchived === true,
      changed: changed === true,
      alreadyInState: verified && changed !== true,
      replayed: replayed === true,
      deduplicated: deduplicated === true,
      recovered: recovered === true,
      uncertain: false,
      verified,
      reversible: true,
      irreversible: false,
      activeWork: { stopped: false, interrupted: false, activityKinds: [] },
      stoppedActiveTurn: false,
      filesystemTouched: false,
      verification: {
        verified,
        checkedAt: nowIso(),
        source: 'workspaceRegistry.archivedSessionIds',
        archived: currentArchived === true,
        archiveSetSize: Number.isInteger(archiveSetSize) ? archiveSetSize : null,
        sessionFound: true,
      },
      native: {
        service: 'workspaceRegistry',
        method: nativeCalled === true ? SESSION_ARCHIVE_METHODS[action] : null,
        called: nativeCalled === true,
        stopActivity: false,
        ...(typeof nativeErrorCode === 'string' && nativeErrorCode !== '' ? { errorCode: nativeErrorCode } : {}),
      },
      warnings: Array.isArray(warnings) ? warnings : [],
    }
  }

  function saveSessionAdminRecord(record, state, fields = {}) {
    const updated = normalizeSessionAdminRecord({
      ...record,
      ...fields,
      state,
      updatedAt: nowIso(),
      settledAt: state === 'pending' || state === 'uncertain' ? null : nowIso(),
    })
    sessionAdminStore.put(updated)
    sessionAdminStore.persist()
    return updated
  }

  function sessionAdminErrorDetails(record, extra = {}) {
    return {
      requestId: record.requestId,
      sessionId: record.sessionId,
      action: record.action,
      state: record.state,
      replayed: extra.replayed === true,
      uncertain: record.state === 'uncertain' || extra.uncertain === true,
      changed: false,
      verified: false,
      ...(Array.isArray(record.activityKinds) && record.activityKinds.length > 0 ? { activityKinds: record.activityKinds } : {}),
      ...(extra.nativeCalled === undefined ? {} : { native: { service: 'workspaceRegistry', method: SESSION_ARCHIVE_METHODS[record.action], called: extra.nativeCalled === true, stopActivity: false, ...(extra.nativeErrorCode ? { errorCode: extra.nativeErrorCode } : {}) } }),
      ...(extra.extra ?? {}),
    }
  }

  function adminUncertainError(record, action, nativeCalled, nativeErrorCode, extra = {}) {
    const code = sessionAdminFailureCode(action, 'UNCERTAIN')
    return new BridgeError(502, code, 'native archive state could not be verified; operation is uncertain and was not retried automatically', {
      ...sessionAdminErrorDetails(record, { replayed: extra.replayed === true, uncertain: true, nativeCalled, nativeErrorCode }),
      retryable: true,
    })
  }

  async function executeNewSessionAdmin(action, parsed) {
    const service = sessionArchiveService()
    if (service === undefined) {
      throw new BridgeError(501, sessionAdminFailureCode(action, 'UNSUPPORTED'), 'host has no native workspaceRegistry.archiveSession/unarchiveSession capability; nothing was written', {
        action, sessionId: parsed.sessionId, nativeService: 'workspaceRegistry', nativeDeleteSupported: false,
      })
    }
    const session = await resolveAdminSession(parsed.sessionId)
    const expected = checkAdminExpectations(session, parsed)
    const beforeRead = readArchivedState()
    if (!beforeRead.ok) {
      if (beforeRead.unsupported) {
        throw new BridgeError(501, sessionAdminFailureCode(action, 'UNSUPPORTED'), 'host has no native workspaceRegistry archive capability; nothing was written', { action, sessionId: parsed.sessionId })
      }
      throw new BridgeError(502, 'SESSION_LOOKUP_FAILED', 'could not read native archived-session state; no archive mutation was attempted', {
        requestId: parsed.requestId, sessionId: parsed.sessionId, action, retryable: true, nativeStateVerified: false,
      })
    }
    const desired = action === 'archive'
    const beforeArchived = beforeRead.ids.has(parsed.sessionId)
    const baseRecord = normalizeSessionAdminRecord({
      requestId: parsed.requestId,
      action,
      sessionId: parsed.sessionId,
      payloadHash: parsed.payloadHash,
      ownerHash: parsed.ownerHash,
      expectedTitleHash: parsed.expectedTitleHash,
      expectedCwdHash: parsed.expectedCwdHash,
      state: 'pending',
      beforeArchived,
      afterArchived: beforeArchived,
      changed: false,
      alreadyInState: false,
      recovered: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      settledAt: null,
    })
    // Already in the desired native state: no native call is needed; record verified no-op.
    if (beforeArchived === desired) {
      const record = saveSessionAdminRecord(baseRecord, 'completed', { changed: false, alreadyInState: true, recovered: false })
      return buildSessionAdminResponse({
        action, record, session, parsed, expected, beforeArchived, currentArchived: beforeArchived,
        archiveSetSize: beforeRead.size, changed: false, replayed: false, deduplicated: false, recovered: false,
        nativeCalled: false, verified: true,
      })
    }
    // Persist intent before the native call so a crash/timeout can be recovered by same-requestId replay.
    let record = saveSessionAdminRecord(baseRecord, 'pending')
    const nativeCall = async () => service[SESSION_ARCHIVE_METHODS[action]](parsed.sessionId)
    let nativeError = null
    try {
      await nativeCall()
    } catch (error) {
      nativeError = error
    }
    if (nativeError !== null) {
      const mapped = nativeSessionAdminError(nativeError)
      if (mapped.kind === 'not_found' || mapped.kind === 'active') {
        const code = mapped.kind === 'not_found' ? 'SESSION_NOT_FOUND' : 'SESSION_ACTIVE'
        const status = mapped.kind === 'not_found' ? 404 : 409
        const activityKinds = mapped.kind === 'active' ? mapped.activityKinds : []
        record = saveSessionAdminRecord(record, 'failed', { changed: false, recovered: false, errorCode: code, errorStatus: status, activityKinds })
        throw new BridgeError(status, code, mapped.kind === 'not_found'
          ? 'no session with this exact sessionId exists in native storage; nothing was archived'
          : 'the session is active; archive refused without stopping ongoing work', {
          ...sessionAdminErrorDetails(record, { nativeCalled: true, nativeErrorCode: 'NATIVE_ERROR', extra: mapped.kind === 'active' ? { stopped: false, interrupted: false, native: true } : {} }),
        })
      }
      // Unknown native failure: read back once. If the durable desired state is present, finalize honestly; otherwise uncertain.
      const afterRead = readArchivedState()
      if (afterRead.ok && afterRead.ids.has(parsed.sessionId) === desired) {
        record = saveSessionAdminRecord(record, 'completed', {
          beforeArchived, afterArchived: afterRead.ids.has(parsed.sessionId), changed: true, alreadyInState: false, recovered: true,
          errorCode: null, errorStatus: null, activityKinds: [],
        })
        return buildSessionAdminResponse({
          action, record, session, parsed, expected, beforeArchived, currentArchived: afterRead.ids.has(parsed.sessionId),
          archiveSetSize: afterRead.size, changed: true, replayed: false, deduplicated: false, recovered: true,
          nativeCalled: true, nativeErrorCode: 'NATIVE_ERROR', verified: true, warnings: ['native_error_after_write_verified'],
        })
      }
      const code = sessionAdminFailureCode(action, 'UNCERTAIN')
      record = saveSessionAdminRecord(record, 'uncertain', { changed: false, alreadyInState: false, recovered: false, errorCode: code, errorStatus: 502 })
      throw adminUncertainError(record, action, true, 'NATIVE_ERROR')
    }
    const afterRead = readArchivedState()
    if (!afterRead.ok) {
      const code = sessionAdminFailureCode(action, 'UNCERTAIN')
      record = saveSessionAdminRecord(record, 'uncertain', { changed: false, recovered: false, errorCode: code, errorStatus: 502 })
      throw adminUncertainError(record, action, true, null)
    }
    const afterArchived = afterRead.ids.has(parsed.sessionId)
    if (afterArchived !== desired) {
      const code = sessionAdminFailureCode(action, 'UNCERTAIN')
      record = saveSessionAdminRecord(record, 'uncertain', { changed: false, recovered: false, errorCode: code, errorStatus: 502, afterArchived })
      throw adminUncertainError(record, action, true, null)
    }
    record = saveSessionAdminRecord(record, 'completed', { beforeArchived, afterArchived, changed: true, alreadyInState: false, recovered: false, errorCode: null, errorStatus: null })
    return buildSessionAdminResponse({
      action, record, session, parsed, expected, beforeArchived, currentArchived: afterArchived,
      archiveSetSize: afterRead.size, changed: true, replayed: false, deduplicated: false, recovered: false,
      nativeCalled: true, verified: true,
    })
  }

  function storedAdminFailureError(record, extra = {}) {
    const action = record.action
    const code = record.errorCode ?? sessionAdminFailureCode(action, 'FAILED')
    const status = record.errorStatus ?? 502
    const messages = {
      SESSION_NOT_FOUND: 'no session with this exact sessionId exists in native storage; nothing was archived',
      SESSION_ACTIVE: 'the session is active; archive refused without stopping ongoing work',
      SESSION_ARCHIVE_FAILED: 'native archive failed after bounded recovery; operation is terminal for this requestId',
      SESSION_UNARCHIVE_FAILED: 'native unarchive failed after bounded recovery; operation is terminal for this requestId',
    }
    return new BridgeError(status, code, messages[code] ?? 'session-management operation failed', {
      ...sessionAdminErrorDetails(record, { replayed: true, nativeCalled: false, ...extra }),
      ...(code === 'SESSION_ACTIVE' ? { activityKinds: record.activityKinds, stopped: false, interrupted: false, native: true } : {}),
    })
  }

  async function replaySessionAdmin(record, parsed) {
    const action = record.action
    if (record.state === 'failed') throw storedAdminFailureError(record)
    const service = sessionArchiveService()
    if (service === undefined) {
      throw new BridgeError(501, sessionAdminFailureCode(action, 'UNSUPPORTED'), 'host has no native workspaceRegistry archive capability; nothing was written', {
        action, sessionId: record.sessionId, replayed: true,
      })
    }
    const session = await resolveAdminSession(record.sessionId)
    const expected = checkAdminExpectations(session, parsed)
    const beforeRead = readArchivedState()
    if (!beforeRead.ok) {
      const code = sessionAdminFailureCode(action, 'UNCERTAIN')
      const updated = saveSessionAdminRecord(record, 'uncertain', { errorCode: code, errorStatus: 502 })
      throw adminUncertainError(updated, action, false, null, { replayed: true })
    }
    const desired = action === 'archive'
    const currentArchived = beforeRead.ids.has(record.sessionId)
    if (record.state === 'completed') {
      const verified = currentArchived === desired
      return buildSessionAdminResponse({
        action, record, session, parsed, expected, beforeArchived: record.beforeArchived, currentArchived,
        archiveSetSize: beforeRead.size, changed: false, replayed: true, deduplicated: false, recovered: record.recovered,
        nativeCalled: false, verified, warnings: verified ? [] : ['state_drift_after_replay'],
      })
    }
    // pending / uncertain recovery: readback first, then at most one native retry.
    if (currentArchived === desired) {
      const changed = currentArchived !== record.beforeArchived
      const updated = saveSessionAdminRecord(record, 'completed', {
        changed, alreadyInState: true, recovered: true, afterArchived: currentArchived, errorCode: null, errorStatus: null,
      })
      return buildSessionAdminResponse({
        action, record: updated, session, parsed, expected, beforeArchived: updated.beforeArchived, currentArchived,
        archiveSetSize: beforeRead.size, changed, replayed: true, deduplicated: false, recovered: true,
        nativeCalled: false, verified: true,
      })
    }
    let nativeError = null
    try {
      await service[SESSION_ARCHIVE_METHODS[action]](record.sessionId)
    } catch (error) {
      nativeError = error
    }
    if (nativeError !== null) {
      const mapped = nativeSessionAdminError(nativeError)
      if (mapped.kind === 'not_found' || mapped.kind === 'active') {
        const code = mapped.kind === 'not_found' ? 'SESSION_NOT_FOUND' : 'SESSION_ACTIVE'
        const status = mapped.kind === 'not_found' ? 404 : 409
        const activityKinds = mapped.kind === 'active' ? mapped.activityKinds : []
        const updated = saveSessionAdminRecord(record, 'failed', { changed: false, recovered: false, errorCode: code, errorStatus: status, activityKinds })
        throw new BridgeError(status, code, mapped.kind === 'not_found'
          ? 'no session with this exact sessionId exists in native storage; nothing was archived'
          : 'the session is active; archive refused without stopping ongoing work', {
          ...sessionAdminErrorDetails(updated, { replayed: true, nativeCalled: true, nativeErrorCode: 'NATIVE_ERROR', extra: mapped.kind === 'active' ? { stopped: false, interrupted: false, native: true } : {} }),
        })
      }
      const afterRead = readArchivedState()
      if (afterRead.ok && afterRead.ids.has(record.sessionId) === desired) {
        const updated = saveSessionAdminRecord(record, 'completed', {
          beforeArchived: record.beforeArchived, afterArchived: true, changed: true, alreadyInState: false, recovered: true,
          errorCode: null, errorStatus: null, activityKinds: [],
        })
        return buildSessionAdminResponse({
          action, record: updated, session, parsed, expected, beforeArchived: updated.beforeArchived, currentArchived: afterRead.ids.has(record.sessionId),
          archiveSetSize: afterRead.size, changed: true, replayed: true, deduplicated: false, recovered: true,
          nativeCalled: true, nativeErrorCode: 'NATIVE_ERROR', verified: true, warnings: ['native_error_after_write_verified'],
        })
      }
      const code = sessionAdminFailureCode(action, 'FAILED')
      const updated = saveSessionAdminRecord(record, 'failed', { changed: false, recovered: false, errorCode: code, errorStatus: 502, activityKinds: [] })
      throw new BridgeError(502, code, 'native operation failed again during bounded recovery; operation is terminal for this requestId', {
        ...sessionAdminErrorDetails(updated, { replayed: true, nativeCalled: true, nativeErrorCode: 'NATIVE_ERROR' }),
      })
    }
    const afterRead = readArchivedState()
    if (!afterRead.ok) {
      const code = sessionAdminFailureCode(action, 'UNCERTAIN')
      const updated = saveSessionAdminRecord(record, 'uncertain', { errorCode: code, errorStatus: 502 })
      throw adminUncertainError(updated, action, true, null, { replayed: true })
    }
    if (afterRead.ids.has(record.sessionId) !== desired) {
      const code = sessionAdminFailureCode(action, 'FAILED')
      const updated = saveSessionAdminRecord(record, 'failed', { changed: false, recovered: false, errorCode: code, errorStatus: 502, activityKinds: [] })
      throw new BridgeError(502, code, 'native operation returned but archive state readback did not match; operation is terminal for this requestId', {
        ...sessionAdminErrorDetails(updated, { replayed: true, nativeCalled: true }),
      })
    }
    const updated = saveSessionAdminRecord(record, 'completed', {
      beforeArchived: record.beforeArchived, afterArchived: desired, changed: true, alreadyInState: false, recovered: true,
      errorCode: null, errorStatus: null, activityKinds: [],
    })
    return buildSessionAdminResponse({
      action, record: updated, session, parsed, expected, beforeArchived: updated.beforeArchived, currentArchived: desired,
      archiveSetSize: afterRead.size, changed: true, replayed: true, deduplicated: false, recovered: true,
      nativeCalled: true, verified: true,
    })
  }

  async function handleSessionAdmin(action, payload) {
    let auditRequestId = null
    let auditSessionId = null
    const auditAction = SESSION_ADMIN_ACTION_LABEL[action]
    try {
      const parsed = parseSessionAdminRequest(action, payload)
      auditRequestId = parsed.requestId
      auditSessionId = parsed.sessionId
      const activeClaim = operationClaims.get(parsed.requestId)
      if (activeClaim !== undefined) {
        if (activeClaim.kind !== 'sessionAdmin' || activeClaim.payloadHash !== parsed.payloadHash || activeClaim.sessionId !== parsed.sessionId) {
          throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId is already in use for a different bridge operation or session-management payload', {
            requestId: parsed.requestId, ...(activeClaim.kind !== 'sessionAdmin' ? { existingAction: activeClaim.kind } : {}),
          })
        }
        const outcome = activeClaim.promise === null ? null : await activeClaim.promise
        if (outcome?.ok === true) {
          audit(state, { action: auditAction, outcome: 'ok', requestId: parsed.requestId, sessionId: parsed.sessionId, replayed: true })
          return {
            ...outcome.value,
            replayed: true,
            deduplicated: true,
            native: { ...outcome.value.native, called: false, method: null },
          }
        }
        if (outcome?.error instanceof BridgeError) throw outcome.error
        throw new BridgeError(500, 'SESSION_MANAGEMENT_FAILED', 'concurrent session-management operation failed')
      }
      if (sessionAdminStore === null || sessionAdminStore.corrupt) {
        throw new BridgeError(503, 'SESSION_MANAGEMENT_STORE_UNAVAILABLE', 'session-management operation store is unavailable')
      }
      const existing = sessionAdminStore.get(parsed.requestId)
      if (existing !== undefined) {
        if (existing.payloadHash !== parsed.payloadHash || existing.action !== action || existing.sessionId !== parsed.sessionId) {
          throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId was already used for a different session-management payload, action, or session', { requestId: parsed.requestId })
        }
        const result = await replaySessionAdmin(existing, parsed)
        audit(state, { action: auditAction, outcome: 'ok', requestId: parsed.requestId, sessionId: parsed.sessionId, replayed: true })
        return result
      }
      const otherOwner = existingStoreOwner(parsed.requestId, 'sessionAdmin')
      if (otherOwner !== null) {
        throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId is already owned by a different bridge operation', {
          requestId: parsed.requestId, existingAction: otherOwner,
        })
      }
      const claim = { requestId: parsed.requestId, kind: 'sessionAdmin', payloadHash: parsed.payloadHash, sessionId: parsed.sessionId, active: true, promise: null, startedAt: nowIso() }
      operationClaims.set(parsed.requestId, claim)
      const run = (async () => {
        try {
          return { ok: true, value: await executeNewSessionAdmin(action, parsed) }
        } catch (error) {
          return { ok: false, error }
        }
      })()
      claim.promise = run
      let outcome
      try {
        outcome = await run
      } finally {
        releaseOperationClaim(claim)
      }
      if (outcome.ok === true) {
        audit(state, { action: auditAction, outcome: 'ok', requestId: parsed.requestId, sessionId: parsed.sessionId, replayed: false })
        return outcome.value
      }
      if (outcome.error instanceof BridgeError) throw outcome.error
      throw new BridgeError(500, 'SESSION_MANAGEMENT_FAILED', 'session-management operation failed')
    } catch (error) {
      audit(state, {
        action: auditAction, outcome: 'error', errorCode: error instanceof BridgeError ? error.code : 'INTERNAL',
        ...(auditRequestId !== null ? { requestId: auditRequestId } : {}),
        ...(auditSessionId !== null ? { sessionId: auditSessionId } : {}),
      })
      throw error
    }
  }

  /** Native session deletion is unavailable in DSH 0.2.0-rc.2; refuse explicitly, never fake or delete files. */
  async function handleSessionDelete() {
    audit(state, { action: 'session-delete', outcome: 'error', errorCode: 'SESSION_DELETE_UNSUPPORTED' })
    throw new BridgeError(501, 'SESSION_DELETE_UNSUPPORTED', 'DSH 0.2.0-rc.2 has no native session-delete API; this bridge does not delete sessions or session files and does not fall back to GUI/ACP', {
      available: false,
      nativeSessionDelete: false,
      nativeApi: null,
      deleted: false,
      filesystemTouched: false,
      guiOrAcpFallback: false,
      alternatives: ['/v1/session-archive', '/v1/session-unarchive'],
    })
  }

  async function handleList(payload) {
    const summaries = (await listAll(controller)).filter(session => inSessionScope(session.sessionId))
    const includeBlank = payload.includeBlank === true
    const archivedView = archivedSnapshot()
    const archivedOnly = payload.archivedOnly === true
    const includeArchived = payload.includeArchived === true || archivedOnly
    const query = typeof payload.query === 'string' ? payload.query.trim().toLowerCase() : ''
    const limit = Number.isInteger(payload.limit)
      ? Math.min(Math.max(payload.limit, 1), MAX_LIST_LIMIT)
      : 100
    let rows = summaries.map((session) => ({ ...session, archived: archivedView.ids.has(session.sessionId) }))
    if (!includeBlank) rows = rows.filter((s) => s.blank !== true)
    if (query !== '') {
      rows = rows.filter((s) =>
        s.sessionId.toLowerCase().includes(query)
        || s.title.toLowerCase().includes(query)
        || s.cwd.toLowerCase().includes(query))
    }
    if (archivedOnly) rows = rows.filter((s) => s.archived === true)
    else if (!includeArchived) rows = rows.filter((s) => s.archived !== true)
    rows.sort((a, b) => b.updatedAt - a.updatedAt)
    audit(state, { action: 'list', outcome: 'ok', count: rows.length })
    return {
      total: rows.length,
      sessions: rows.slice(0, limit),
      exactMatchRequired: true,
      deniedSessionIds: cfg.denySessionIds,
      archivedCount: archivedView.size,
      archivedStateReadable: archivedView.readable,
    }
  }

  async function handleResolve(payload) {
    const resolved = await resolveTarget(payload.target)
    const archived = isSessionArchived(resolved.session.sessionId)
    const session = { ...resolved.session, archived }
    audit(state, { action: 'resolve', outcome: 'ok', targetKind: resolved.kind, sessionId: resolved.session.sessionId })
    return { targetKind: resolved.kind, session, archived }
  }

  async function handleHistory(payload) {
    const limit = Number.isInteger(payload.limit)
      ? Math.min(Math.max(payload.limit, 1), MAX_HISTORY_LIMIT)
      : 20
    const afterSeq = Number.isInteger(payload.afterSeq) && payload.afterSeq >= 0 ? payload.afterSeq : null
    const resolved = await resolveTarget(payload.target)
    const session = resolved.session
    const events = await inspectEvents(controller, session.sessionId)
    const dialogue = eventsToDialogue(events)
    const lastSeq = lastSeqOf(events)
    let messages
    let total
    if (afterSeq !== null) {
      const newer = dialogue.filter((message) => Number(message.seq) > afterSeq)
      total = newer.length
      messages = newer.slice(0, limit)
    } else {
      total = dialogue.length
      messages = dialogue.slice(-limit)
    }
    audit(state, { action: 'history', outcome: 'ok', sessionId: session.sessionId, limit })
    return {
      sessionId: session.sessionId,
      title: session.title,
      targetKind: resolved.kind,
      running: session.running,
      cwd: session.cwd,
      lastSeq,
      eventCount: events.length,
      afterSeq,
      nextSeq: lastSeq,
      total,
      messages,
    }
  }

  async function handleSession(payload) {
    const resolved = await resolveTarget(payload.target)
    const archived = isSessionArchived(resolved.session.sessionId)
    const session = { ...resolved.session, archived }
    const events = await inspectEvents(controller, session.sessionId)
    audit(state, { action: 'session', outcome: 'ok', sessionId: session.sessionId })
    return {
      targetKind: resolved.kind,
      session,
      archived,
      idle: isSessionIdle(session, events),
      lastSeq: lastSeqOf(events),
      eventCount: events.length,
      model: buildModelInfo({
        requested: null, resolved: null, defaultSource: 'preserved',
        native: analyzeModelEvents(events), matched: null, catalogListed: null,
      }),
    }
  }

  async function handleRequestStatus(payload) {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : ''
    if (!REQUEST_ID_RE.test(requestId)) {
      throw new BridgeError(400, 'BAD_REQUEST_ID', 'requestId must match ^[A-Za-z0-9._:-]{8,100}$')
    }
    if (store === null || store.corrupt) {
      throw new BridgeError(503, 'REQUEST_STORE_UNAVAILABLE', 'request idempotency store is unavailable')
    }
    const record = store.get(requestId)
    if (record === undefined) {
      throw new BridgeError(404, 'REQUEST_NOT_FOUND', 'no stored request with this requestId')
    }
    requireSessionScope(record.sessionId)
    const reply = record.replySeq === null || record.replySeq === undefined ? '' : await reconstructReply(controller, record)
    const modelNative = await modelReadbackFor(record.sessionId)
    let artifactBundle
    if (record.state === 'completed' || (record.state === 'completed_no_text' && record.turnReasonKind === 'completed')) {
      artifactBundle = await resolveStoredArtifacts(record)
    } else {
      artifactBundle = stateArtifactBundle(record.state, record.turnReasonKind)
    }
    const outcome = outcomeFields(record.state, {
      reply,
      stopped: record.stopped === true,
      stopCause: record.stopCause ?? null,
      abortCause: record.abortCause ?? null,
      nativeErrorCode: record.nativeErrorCode ?? null,
      retryable: record.retryable === true,
      retryAfterMs: record.retryAfterMs ?? null,
      errorCode: record.errorCode ?? null,
    })
    return {
      requestId,
      state: record.state,
      sessionId: record.sessionId,
      textLength: record.textLength,
      baselineSeq: record.baselineSeq,
      userSeq: record.userSeq,
      replySeq: record.replySeq,
      turn: record.turn,
      turnReasonKind: record.turnReasonKind,
      timedOut: record.timedOut,
      inFlight: operationClaims.get(requestId)?.kind === 'send' && operationClaims.get(requestId)?.active === true,
      reply,
      replyAvailable: reply !== '',
      ...outcome,
      errorCode: outcome.errorCode,
      deliveryMode: record.deliveryMode ?? 'send',
      inReplyTo: record.inReplyTo ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      settledAt: record.settledAt,
      model: buildModelInfo({
        requested: null, resolved: null, defaultSource: 'preserved',
        native: modelNative, matched: null, catalogListed: null,
      }),
      ...artifactFields(artifactBundle),
    }
  }

  function baseSendResponse(record, session, resolved, waitSeconds, extra) {
    const fallbackBundle = stateArtifactBundle(record.state, record.turnReasonKind)
      ?? emptyArtifactBundle('pending', { note: 'artifacts have not been resolved yet' })
    return {
      accepted: true,
      sessionId: record.sessionId,
      title: session.title,
      cwd: session.cwd,
      targetKind: resolved.kind,
      requestId: record.requestId,
      baselineSeq: record.baselineSeq,
      runningAtSend: session.running,
      waitSeconds,
      status: record.state,
      reply: '',
      replySeq: record.replySeq,
      userSeq: record.userSeq,
      turn: record.turn,
      turnReasonKind: record.turnReasonKind,
      turnEnded: false,
      timedOut: record.timedOut === true,
      lastSeq: record.lastSeq,
      pollError: null,
      correlationConflict: null,
      deliveryMode: record.deliveryMode ?? 'send',
      inReplyTo: record.inReplyTo ?? null,
      ...outcomeFields(record.state, {
        reply: extra?.reply ?? '',
        stopped: record.stopped === true,
        stopCause: record.stopCause ?? null,
        abortCause: record.abortCause ?? null,
        nativeErrorCode: record.nativeErrorCode ?? null,
        retryable: record.retryable === true,
        retryAfterMs: record.retryAfterMs ?? null,
        errorCode: record.errorCode ?? null,
      }),
      replay: true,
      deduplicated: true,
      ...artifactFields(fallbackBundle),
      ...extra,
    }
  }

  function minimalInFlightRecord(claim, session) {
    return {
      requestId: claim?.requestId ?? '',
      sessionId: claim?.sessionId ?? session.sessionId,
      baselineSeq: null,
      replySeq: null,
      userSeq: null,
      turn: null,
      turnReasonKind: null,
      timedOut: false,
      lastSeq: null,
      state: 'accepted',
      errorCode: null,
    }
  }

  async function inFlightOutcome(session, resolved, record, waitSeconds, claim = null) {
    const activeClaim = claim ?? (record?.requestId ? operationClaims.get(record.requestId) : undefined)
    const stored = record ?? (activeClaim?.requestId ? store.get(activeClaim.requestId) : undefined) ?? null
    const effective = stored ?? minimalInFlightRecord(activeClaim, session)
    if (activeClaim === undefined || activeClaim === null || activeClaim.kind !== 'send' || activeClaim.promise === null) {
      return baseSendResponse(effective, session, resolved, waitSeconds, {
        status: effective.state, inProgress: false, replay: true, deduplicated: true,
      })
    }
    if (waitSeconds <= 0) {
      return baseSendResponse(effective, session, resolved, waitSeconds, { status: 'accepted', inProgress: true })
    }
    const sentinel = Symbol('inflight-timeout')
    const outcome = await Promise.race([
      activeClaim.promise.then((value) => ({ value })),
      sleep(waitSeconds * 1000).then(() => sentinel),
    ])
    if (outcome === sentinel) {
      return baseSendResponse(effective, session, resolved, waitSeconds, { status: 'accepted', inProgress: true })
    }
    if (outcome.value?.ok === true) {
      return { ...outcome.value.value, replay: true, deduplicated: true }
    }
    if (outcome.value?.error instanceof BridgeError) throw outcome.value.error
    throw new BridgeError(409, 'REQUEST_UNCERTAIN', 'the in-flight request ended in an uncertain state; refusing to send again', {
      requestId: activeClaim.requestId,
    })
  }

  async function handleExistingRequest({ record, session, resolved, textHash, inputHash, waitSeconds, deliveryMode = 'send', inReplyTo = null }) {
    if (record.sessionId !== session.sessionId || record.textHash !== textHash || record.inputHash !== inputHash
      || (record.deliveryMode ?? 'send') !== deliveryMode || (record.inReplyTo ?? null) !== (inReplyTo ?? null)) {
      throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId was already used with a different target, message, delivery mode, or input document set', {
        requestId: record.requestId,
      })
    }
    const existingClaim = operationClaims.get(record.requestId)
    if (existingClaim !== undefined && existingClaim.kind === 'send' && existingClaim.promise !== null) {
      return inFlightOutcome(session, resolved, record, waitSeconds, existingClaim)
    }
    if (record.state === 'pending_prompt') {
      throw new BridgeError(409, 'REQUEST_UNCERTAIN', 'a prior attempt persisted before prompt delivery and its outcome is unknown; refusing to send again', {
        requestId: record.requestId,
        state: 'pending_prompt',
        hint: 'check session history; start a new requestId only after confirming delivery',
      })
    }
    if (record.state === 'uncertain') {
      throw new BridgeError(409, 'REQUEST_UNCERTAIN', 'a prior attempt failed after delivery may have happened; refusing to send again', {
        requestId: record.requestId,
        state: 'uncertain',
        hint: 'check session history; start a new requestId only after confirming delivery',
      })
    }
    if (!KNOWN_STATES.has(record.state)) {
      throw new BridgeError(409, 'REQUEST_STATE_UNKNOWN', 'stored request state is unknown; failing closed', {
        requestId: record.requestId,
        state: record.state,
      })
    }
    if (TERMINAL_STATES.has(record.state) && record.state !== 'correlation_conflict' && record.state !== 'timeout') {
      const reply = record.replySeq === null || record.replySeq === undefined ? '' : await reconstructReply(controller, record)
      let artifactBundle
      if (record.state === 'completed' || (record.state === 'completed_no_text' && record.turnReasonKind === 'completed')) {
        artifactBundle = await resolveStoredArtifacts(record)
      } else {
        artifactBundle = stateArtifactBundle(record.state, record.turnReasonKind)
      }
      const outcome = outcomeFields(record.state, {
        reply,
        stopped: record.stopped === true,
        stopCause: record.stopCause ?? null,
        abortCause: record.abortCause ?? null,
        nativeErrorCode: record.nativeErrorCode ?? null,
        retryable: record.retryable === true,
        retryAfterMs: record.retryAfterMs ?? null,
        errorCode: record.errorCode ?? null,
      })
      return baseSendResponse(record, session, resolved, waitSeconds, {
        status: record.state,
        reply,
        replySeq: record.replySeq,
        userSeq: record.userSeq,
        turnEnded: true,
        timedOut: false,
        turnReasonKind: record.turnReasonKind,
        ...outcome,
        ...artifactFields(artifactBundle),
      })
    }
    if (record.state === 'correlation_conflict') {
      return baseSendResponse(record, session, resolved, waitSeconds, {
        status: 'correlation_conflict',
        reply: '',
        replySeq: null,
        userSeq: record.userSeq,
        turnEnded: false,
        timedOut: false,
        correlationConflict: record.errorCode ?? 'correlation_conflict',
        ...artifactFields(stateArtifactBundle('correlation_conflict', record.turnReasonKind)),
      })
    }
    if (record.state === 'accepted' || record.state === 'timeout') {
      if (waitSeconds <= 0) {
        const reply = record.replySeq === null ? '' : await reconstructReply(controller, record)
        return baseSendResponse(record, session, resolved, waitSeconds, {
          status: record.state,
          reply,
          timedOut: record.state === 'timeout',
          ...artifactFields(stateArtifactBundle(record.state, record.turnReasonKind)),
        })
      }
      const waited = await waitForReply(
        controller,
        record.sessionId,
        record.baselineSeq,
        record.requestId,
        waitSeconds * 1000,
        record.userSeq,
      )
      record.state = waited.status
      record.userSeq = waited.userSeq ?? record.userSeq
      record.replySeq = waited.replySeq ?? record.replySeq
      record.turn = waited.turn ?? record.turn
      record.turnReasonKind = waited.turnReasonKind ?? record.turnReasonKind
      record.lastSeq = waited.lastSeq
      record.timedOut = waited.timedOut === true
      record.stopped = waited.stopped === true
      record.stopCause = waited.stopCause ?? null
      record.abortCause = waited.abortCause ?? waited.stopCause ?? null
      record.nativeErrorCode = waited.nativeErrorCode ?? null
      record.retryable = waited.retryable === true
      record.retryAfterMs = waited.retryAfterMs ?? null
      record.errorCode = waited.errorCode ?? waited.correlationConflict ?? waited.pollError ?? null
      record.updatedAt = nowIso()
      if (waited.timedOut !== true) record.settledAt = nowIso()
      store.put(record)
      try { store.persist() } catch { /* 已受理的轮询结果仍在内存；落盘失败由下次启动 fail closed 兜底 */ }
      audit(state, {
        action: 'send',
        phase: 'resumed',
        requestId: record.requestId,
        sessionId: record.sessionId,
        status: record.state,
        userSeq: record.userSeq,
        replySeq: record.replySeq,
        timedOut: record.timedOut,
      })
      let artifactBundle
      if (waited.turnEnded === true && waited.turnReasonKind === 'completed') {
        try {
          const events = await inspectEvents(controller, record.sessionId)
          artifactBundle = await resolveArtifactsForCompleted({
            session,
            events,
            turn: waited.turn ?? record.turn,
            userSeq: waited.userSeq ?? record.userSeq,
            replySeq: waited.replySeq ?? record.replySeq,
            baselineSeq: record.baselineSeq,
            requestId: record.requestId,
          })
        } catch {
          artifactBundle = emptyArtifactBundle('unavailable', {
            issues: [artifactIssue('ARTIFACT_RESOLUTION_FAILED')],
            note: 'could not inspect the session for artifacts; the reply is unaffected',
          })
        }
      } else {
        artifactBundle = stateArtifactBundle(waited.status, waited.turnReasonKind)
      }
      auditArtifacts(artifactBundle, record.requestId, record.sessionId)
      return baseSendResponse(record, session, resolved, waitSeconds, {
        status: waited.status,
        reply: waited.reply,
        replySeq: waited.replySeq,
        userSeq: waited.userSeq,
        turnEnded: waited.turnEnded,
        timedOut: waited.timedOut,
        lastSeq: waited.lastSeq,
        pollError: waited.pollError,
        turn: waited.turn,
        turnReasonKind: waited.turnReasonKind,
        correlationConflict: waited.correlationConflict,
        ...outcomeFields(waited.status, {
          reply: waited.reply ?? '',
          stopped: waited.stopped === true,
          stopCause: waited.stopCause ?? null,
          abortCause: waited.abortCause ?? waited.stopCause ?? null,
          nativeErrorCode: waited.nativeErrorCode ?? null,
          retryable: waited.retryable === true,
          retryAfterMs: waited.retryAfterMs ?? null,
          errorCode: waited.errorCode ?? waited.correlationConflict ?? waited.pollError ?? null,
        }),
        resumed: true,
        ...artifactFields(artifactBundle),
      })
    }
    throw new BridgeError(409, 'REQUEST_STATE_UNKNOWN', 'stored request state is unknown; failing closed', {
      requestId: record.requestId,
      state: record.state,
    })
  }

  async function handleSend(payload) {
    const rawInputFiles = payload.inputFiles
    if (rawInputFiles !== undefined && !Array.isArray(rawInputFiles)) {
      throw new BridgeError(400, 'INPUT_FILES_INVALID', 'inputFiles must be an array')
    }
    const rawImages = payload.images
    if (rawImages !== undefined && !Array.isArray(rawImages)) {
      throw new BridgeError(400, 'IMAGES_INVALID', 'images must be an array of authorized local image paths or {path, name?} entries')
    }
    const inputProvided = (Array.isArray(rawInputFiles) && rawInputFiles.length > 0) || (Array.isArray(rawImages) && rawImages.length > 0)
    const rawMode = payload.mode === undefined ? 'send' : payload.mode
    if (typeof rawMode !== 'string' || !['send', 'queue', 'steer'].includes(rawMode.trim().toLowerCase())) {
      throw new BridgeError(400, 'DELIVERY_MODE_INVALID', 'mode must be "send" (idle-only), "queue" (native next-turn) or "steer" (native next-step)')
    }
    const deliveryMode = rawMode.trim().toLowerCase()
    let inReplyTo = null
    if (payload.inReplyTo !== undefined && payload.inReplyTo !== null) {
      if (typeof payload.inReplyTo !== 'string' || !REQUEST_ID_RE.test(payload.inReplyTo.trim())) {
        throw new BridgeError(400, 'IN_REPLY_TO_INVALID', 'inReplyTo must be a messageId matching ^[A-Za-z0-9._:-]{8,100}$')
      }
      inReplyTo = payload.inReplyTo.trim()
    }
    const text = typeof payload.text === 'string' ? payload.text.trim() : ''
    if (text === '' && !inputProvided) throw new BridgeError(400, 'TEXT_REQUIRED', 'text must be a non-empty string unless images/inputFiles are provided')
    if (text.length > MAX_TEXT_CHARS) {
      throw new BridgeError(413, 'TEXT_TOO_LONG', `text exceeds ${MAX_TEXT_CHARS} characters`)
    }
    if (payload.model !== undefined) {
      throw new BridgeError(400, 'MODEL_SWITCH_REQUIRES_EXPLICIT', 'send never switches an existing session model; use POST /v1/select-model with an explicit target and expected guard', { endpoint: '/v1/select-model' })
    }

    const waitRaw = Number(payload.waitSeconds)
    const waitSeconds = Number.isFinite(waitRaw)
      ? Math.min(Math.max(Math.floor(waitRaw), 0), cfg.waitMax)
      : cfg.waitDefault

    const incomingId = typeof payload.requestId === 'string' ? payload.requestId.trim() : ''
    if (incomingId !== '' && !REQUEST_ID_RE.test(incomingId)) {
      throw new BridgeError(400, 'BAD_REQUEST_ID', 'requestId must match ^[A-Za-z0-9._:-]{8,100}$')
    }
    const requestId = incomingId !== '' ? incomingId : `dot-${randomUUID()}`

    const resolved = await resolveTarget(payload.target)
    const session = resolved.session
    const sessionId = session.sessionId
    assertNotArchivedForMutation(sessionId)
    const textHash = sha256Hex(text)
    const targetHash = sha256Hex(typeof payload.target === 'string' ? payload.target.trim() : '')

    if (store === null || store.corrupt) {
      throw new BridgeError(503, 'REQUEST_STORE_UNAVAILABLE', 'request idempotency store is corrupt; refusing to send')
    }

    // Validate and read authorized local input documents/images before any prompt/staging mutation.
    const preparedInputs = await prepareInputFiles(session, payload.inputFiles, rawImages)
    const inputHash = preparedInputs.inputHash
    let stagedInputs = { parts: [], receipts: [] }

    const sendPayloadHash = sha256Hex(JSON.stringify({
      action: 'send', sessionId, textHash, inputHash, deliveryMode, inReplyTo,
    }))
    const activeClaim = operationClaims.get(requestId)
    if (activeClaim !== undefined) {
      if (activeClaim.kind !== 'send' || activeClaim.sessionId !== sessionId || activeClaim.payloadHash !== sendPayloadHash) {
        throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId was already used with a different target, message, or input document set', { requestId })
      }
      return await inFlightOutcome(session, resolved, store.get(requestId) ?? null, waitSeconds, activeClaim)
    }
    const existing = store.get(requestId)
    if (existing !== undefined) {
      return handleExistingRequest({ record: existing, session, resolved, textHash, inputHash, waitSeconds, deliveryMode, inReplyTo })
    }
    const otherOwner = existingStoreOwner(requestId, 'send')
    if (otherOwner !== null) {
      throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId is already owned by a different bridge operation', {
        requestId, existingAction: otherOwner,
      })
    }
    if (deliveryMode === 'send' && sendFlights.has(sessionId)) {
      const activeFlight = sendFlights.get(sessionId)
      throw new BridgeError(409, 'BRIDGE_BUSY', 'another send is still being processed for this session', {
        activeRequestId: activeFlight.requestId,
        startedAt: activeFlight.startedAt,
        sessionId,
      })
    }
    if (deliveryMode === 'send' && session.running === true) {
      throw new BridgeError(409, 'SESSION_BUSY', 'target session is currently running; use mode "queue" (native next-turn) or mode "steer" (native next-step), or control queue/steer', {
        sessionId,
        alternatives: ['send.mode=queue', 'send.mode=steer', '/v1/control queue|steer'],
      })
    }
    // No plugin-defined send concurrency cap; native/provider scheduling applies. Same-session ordinary
    // sends stay mutually exclusive; explicit queue/steer modes rely on native queue ordering.
    if (preparedInputs.items.some((item) => item.kind === 'image')) {
      await ensureImageAdmissionSupported(session, preparedInputs)
    }
    if (deliveryMode === 'send' && sendFlights.has(sessionId)) {
      const activeFlight = sendFlights.get(sessionId)
      throw new BridgeError(409, 'BRIDGE_BUSY', 'another send is still being processed for this session', {
        activeRequestId: activeFlight.requestId, startedAt: activeFlight.startedAt, sessionId,
      })
    }
    if (deliveryMode === 'send' && session.running === true) {
      throw new BridgeError(409, 'SESSION_BUSY', 'target session is currently running; use mode "queue" or "steer"', { sessionId })
    }

    let settleFlight
    const flightPromise = new Promise((resolvePromise) => { settleFlight = resolvePromise })
    let sendClaim
    let flight
    {
      const acquired = acquireOperationClaim({ requestId, kind: 'send', payloadHash: sendPayloadHash, sessionId })
      sendClaim = acquired.claim
      if (acquired.existing) {
        return await inFlightOutcome(session, resolved, store.get(requestId) ?? null, waitSeconds, sendClaim)
      }
      sendClaim.promise = flightPromise
      flight = { requestId, sessionId, textHash, inputHash, deliveryMode, phase: 'admitting', startedAt: nowIso(), promise: flightPromise }
      // Only ordinary idle sends take the per-session send-flight slot. Explicit queue/steer and
      // control operations rely on native queue/step ordering and do not block a waiting send.
      if (deliveryMode === 'send') sendFlights.set(sessionId, flight)
    }

    // Every post-reservation exit (inspect failure, busy re-check, staging failure, early replay)
    // must release the per-session flight + global requestId claim exactly once (idempotent).
    const releaseSendFlight = (outcome) => {
      if (sendFlights.get(sessionId) === flight) sendFlights.delete(sessionId)
      releaseOperationClaim(sendClaim)
      settleFlight(outcome ?? { ok: false, error: new BridgeError(500, 'INTERNAL', 'send aborted') })
    }

    let baselineEvents
    try {
      baselineEvents = await inspectEvents(controller, sessionId)
    } catch (error) {
      const failure = error instanceof BridgeError
        ? error
        : new BridgeError(502, 'INSPECT_FAILED', `cannot inspect target session baseline: ${error?.code ?? 'inspect_failed'}`)
      releaseSendFlight({ ok: false, error: failure })
      throw failure
    }
    const baselineSeq = lastSeqOf(baselineEvents)

    // 再次同步检查：正常路径下 requestId claim 已阻止同 ID 并发写入；若仍出现记录，
    // 说明 store 被外部并发改动，必须 fail closed，不能在同一 flight 内递归重放。
    const raced = store.get(requestId)
    if (raced !== undefined) {
      const failure = new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId was persisted concurrently while reserving this send; refusing a duplicate prompt', { requestId })
      releaseSendFlight({ ok: false, error: failure })
      throw failure
    }
    if (deliveryMode === 'send' && !isSessionIdle(session, baselineEvents)) {
      const failure = new BridgeError(409, 'SESSION_BUSY', 'target session has an open turn; refusing to send', { sessionId })
      releaseSendFlight({ ok: false, error: failure })
      throw failure
    }

    // Stage typed input attachments natively before persisting pending_prompt. A staging failure
    // happens before any prompt delivery, so the same requestId can be retried safely.
    if (preparedInputs.items.length > 0) {
      try {
        stagedInputs = await stageInputFiles(session, preparedInputs)
      } catch (error) {
        releaseSendFlight({ ok: false, error })
        throw error
      }
      const racedAfterStage = store.get(requestId)
      if (racedAfterStage !== undefined) {
        const failure = new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId was persisted concurrently while staging this send; refusing a duplicate prompt', { requestId })
        releaseSendFlight({ ok: false, error: failure })
        throw failure
      }
      if (deliveryMode === 'send' && !isSessionIdle(session, baselineEvents)) {
        const failure = new BridgeError(409, 'SESSION_BUSY', 'target session has an open turn; refusing to send', { sessionId })
        releaseSendFlight({ ok: false, error: failure })
        throw failure
      }
    }

    const now = nowIso()
    const record = normalizeRecord({
      requestId,
      sessionId,
      targetHash,
      textHash,
      inputHash,
      textLength: text.length,
      state: 'pending_prompt',
      baselineSeq,
      userSeq: null,
      replySeq: null,
      turn: null,
      turnReasonKind: null,
      lastSeq: baselineSeq,
      timedOut: false,
      errorCode: null,
      deliveryMode,
      inReplyTo,
      createdAt: now,
      updatedAt: now,
      settledAt: null,
    })

    store.put(record)
    try {
      store.persist()
    } catch (error) {
      store.delete(requestId)
      releaseSendFlight({ ok: false, error })
      audit(state, { action: 'send', phase: 'store_failed', requestId, sessionId, errorCode: error?.code ?? 'STORE_FAILED' })
      throw error
    }

    let flightResult
    try {
      audit(state, {
        action: 'send',
        phase: 'prompt',
        requestId,
        sessionId,
        targetKind: resolved.kind,
        textLength: text.length,
        waitSeconds,
      })

      try {
        const promptContent = [
          ...stagedInputs.parts,
          ...(text !== '' ? [{ type: 'text', text }] : []),
        ]
        await controller.prompt(
          {
            requestId,
            sessionId,
            // "send" and "queue" both use native followup/next-turn admission; "steer" uses native next-step.
            mode: deliveryMode === 'steer' ? 'steer' : 'queue',
            content: promptContent,
          },
          AbortSignal.timeout(PROMPT_TIMEOUT_MS),
        )
      } catch (error) {
        const native = nativeErrorDetails(error)
        const preAdmission = ['session/attachment-invalid', 'gateway/bad-request', 'session/not-found'].includes(native.code)
        if (preAdmission || native.rateLimited) {
          const imageModelRejected = native.code === 'session/attachment-invalid' && native.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES'
          const code = native.rateLimited ? 'NATIVE_RATE_LIMITED'
            : imageModelRejected ? 'IMAGE_MODEL_UNSUPPORTED'
              : native.code === 'session/attachment-invalid' ? 'IMAGE_INPUT_REJECTED' : 'NATIVE_PROMPT_REJECTED'
          const httpStatus = native.rateLimited ? 429 : native.code === 'session/not-found' ? 404 : 400
          record.state = 'failed'
          record.errorCode = code
          record.nativeErrorCode = native.reason || native.code || null
          record.retryable = native.rateLimited
          record.retryAfterMs = native.rateLimited ? native.retryAfterMs : null
          record.updatedAt = nowIso()
          record.settledAt = record.updatedAt
          store.put(record)
          try { store.persist() } catch { /* in-memory failed; pending_prompt fail-closed after restart */ }
          audit(state, { action: 'send', phase: 'prompt_rejected', requestId, sessionId, errorCode: code })
          throw new BridgeError(
            httpStatus,
            code,
            native.rateLimited
              ? 'native/provider rate limit rejected the prompt; not retried automatically'
              : native.code === 'session/attachment-invalid'
                ? 'native input/image admission rejected the prompt; no message was delivered'
                : 'native prompt was rejected before admission; no message was delivered',
            {
              requestId, state: 'failed', retryable: native.rateLimited,
              ...(native.retryAfterMs !== null ? { retryAfterMs: native.retryAfterMs } : {}),
              ...(native.reason ? { nativeReason: native.reason } : {}),
              ...(native.code ? { nativeCode: native.code } : {}),
            },
          )
        }
        record.state = 'uncertain'
        record.errorCode = 'PROMPT_FAILED'
        record.nativeErrorCode = native.reason || native.code || null
        record.updatedAt = nowIso()
        store.put(record)
        try { store.persist() } catch { /* 保存失败时内存仍是 uncertain；重启后 pending_prompt 亦 fail closed */ }
        audit(state, { action: 'send', phase: 'prompt_failed', requestId, sessionId, errorCode: 'PROMPT_FAILED' })
        throw new BridgeError(
          502,
          'PROMPT_FAILED',
          'session prompt failed; delivery is uncertain and this requestId will not be retried',
          { requestId, state: 'uncertain', ...(native.code ? { nativeCode: native.code } : {}) },
        )
      }

      record.state = 'accepted'
      record.updatedAt = nowIso()
      store.put(record)
      try { store.persist() } catch { /* 见上 */ }
      if (flight !== undefined) flight.phase = 'waiting'

      const base = {
        status: 'accepted',
        accepted: true,
        sessionId,
        title: session.title,
        cwd: session.cwd,
        targetKind: resolved.kind,
        requestId,
        baselineSeq,
        runningAtSend: session.running,
        waitSeconds,
        deliveryMode,
        inReplyTo,
        replay: false,
        deduplicated: false,
      }
      if (waitSeconds <= 0) {
        audit(state, { action: 'send', phase: 'accepted', requestId, sessionId })
        flightResult = {
          ok: true,
          value: {
            ...base,
            reply: '', replySeq: null, userSeq: null, turn: null, turnReasonKind: null, turnEnded: false,
            timedOut: false, inProgress: true, lastSeq: baselineSeq, pollError: null, correlationConflict: null,
            ...outcomeFields('accepted', {}),
            ...artifactFields(stateArtifactBundle('accepted', null)),
          },
        }
        return flightResult.value
      }

      const waited = await waitForReply(controller, sessionId, baselineSeq, requestId, waitSeconds * 1000, undefined)
      record.state = waited.status
      record.userSeq = waited.userSeq ?? null
      record.replySeq = waited.replySeq ?? null
      record.turn = waited.turn ?? null
      record.turnReasonKind = waited.turnReasonKind ?? null
      record.lastSeq = waited.lastSeq
      record.timedOut = waited.timedOut === true
      record.stopped = waited.stopped === true
      record.stopCause = waited.stopCause ?? null
      record.abortCause = waited.abortCause ?? waited.stopCause ?? null
      record.nativeErrorCode = waited.nativeErrorCode ?? null
      record.retryable = waited.retryable === true
      record.retryAfterMs = waited.retryAfterMs ?? null
      record.errorCode = waited.errorCode ?? waited.correlationConflict ?? waited.pollError ?? null
      record.updatedAt = nowIso()
      if (waited.timedOut !== true) record.settledAt = nowIso()
      store.put(record)
      try { store.persist() } catch { /* 见上 */ }

      let artifactBundle
      if (waited.turnEnded === true && waited.turnReasonKind === 'completed') {
        try {
          const events = await inspectEvents(controller, sessionId)
          artifactBundle = await resolveArtifactsForCompleted({
            session,
            events,
            turn: waited.turn,
            userSeq: waited.userSeq,
            replySeq: waited.replySeq,
            baselineSeq,
            requestId,
          })
        } catch {
          artifactBundle = emptyArtifactBundle('unavailable', {
            issues: [artifactIssue('ARTIFACT_RESOLUTION_FAILED')],
            note: 'could not inspect the session for artifacts; the reply is unaffected',
          })
        }
      } else {
        artifactBundle = stateArtifactBundle(waited.status, waited.turnReasonKind)
      }
      auditArtifacts(artifactBundle, requestId, sessionId)

      const result = {
        ...base,
        status: waited.status,
        reply: waited.reply,
        replySeq: waited.replySeq,
        userSeq: waited.userSeq,
        turn: waited.turn,
        turnReasonKind: waited.turnReasonKind,
        turnEnded: waited.turnEnded,
        timedOut: waited.timedOut,
        lastSeq: waited.lastSeq,
        pollError: waited.pollError,
        correlationConflict: waited.correlationConflict,
        ...outcomeFields(waited.status, {
          reply: waited.reply ?? '',
          stopped: waited.stopped === true,
          stopCause: waited.stopCause ?? null,
          abortCause: waited.abortCause ?? waited.stopCause ?? null,
          nativeErrorCode: waited.nativeErrorCode ?? null,
          retryable: waited.retryable === true,
          retryAfterMs: waited.retryAfterMs ?? null,
          errorCode: waited.errorCode ?? waited.correlationConflict ?? waited.pollError ?? null,
        }),
        ...artifactFields(artifactBundle),
      }
      audit(state, {
        action: 'send',
        phase: 'settled',
        requestId,
        sessionId,
        status: result.status,
        userSeq: result.userSeq,
        replySeq: result.replySeq,
        turn: result.turn,
        timedOut: result.timedOut,
      })
      flightResult = { ok: true, value: result }
      return result
    } catch (error) {
      flightResult = { ok: false, error }
      throw error
    } finally {
      releaseSendFlight(flightResult)
    }
  }

  // -------------------------------------------------------------------------
  // Models: read-only catalog/default + explicit session-local model switch
  // -------------------------------------------------------------------------

  async function handleModels() {
    const catalog = await loadModelCatalog()
    const pluginDefault = await pluginDefaultModelInfo(catalog)
    const nativeDefault = catalog.default
    const pluginConfigured = pluginDefault.configured === true
    const defaultSource = pluginConfigured ? 'plugin' : 'native'
    const effectiveDefault = pluginConfigured
      ? (pluginDefault.valid === true ? pluginDefault.resolved : null)
      : (nativeDefault !== null ? { ...nativeDefault } : null)
    const sessionSwitchSupported = selectionApi() !== null
    const modelCount = catalog.groups.reduce((sum, group) => sum + group.models.length, 0)
    audit(state, { action: 'models', outcome: 'ok', count: modelCount })
    return {
      protocol: MODEL_PROTOCOL_VERSION,
      defaultSource,
      effectiveDefault: effectiveDefault !== null ? { ...effectiveDefault } : null,
      nativeDefault: nativeDefault !== null ? { ...nativeDefault } : null,
      pluginDefault: {
        configured: pluginDefault.configured === true,
        valid: pluginDefault.valid,
        selection: pluginDefault.selection !== null ? { ...pluginDefault.selection } : null,
        resolved: pluginDefault.resolved !== null ? { ...pluginDefault.resolved } : null,
        errorCode: pluginDefault.errorCode,
        ...(pluginDefault.configError !== null ? { configError: pluginDefault.configError } : {}),
      },
      newSessionPrecedence: ['task', 'plugin', 'native'],
      existingSessionPolicy: 'preserve-unless-explicit-select-model',
      defaultMutation: 'never',
      catalog: {
        providers: catalog.groups,
        failures: catalog.failures,
      },
      credentialStatus: 'not_checked',
      sessionModelSwitch: {
        supported: sessionSwitchSupported,
        endpoint: '/v1/select-model',
        mode: 'session-local-next-request-or-step',
        globalDefaultMutated: false,
        requiresExplicitTarget: true,
      },
      notes: [
        'catalog lists models advertised by mounted native provider adapters; credentials, quota and inference reachability are NOT checked and no API key/token/base URL is read or returned',
        'native default is read-only here; this bridge never calls sessionController.selectModel/saveSelection and never mutates the global default',
        'new sessions: task model > plugin defaultModel > native default; explicit/plugin selections must be catalog-listed and are verified by durable model/selection readback',
        'existing sessions keep their model; only explicit /v1/select-model with a target can switch via native session-local next-request selection (running turns are not interrupted)',
      ],
    }
  }

  async function handleSelectModel(payload) {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : ''
    if (!REQUEST_ID_RE.test(requestId)) throw new BridgeError(400, 'BAD_REQUEST_ID', 'select-model requires requestId matching ^[A-Za-z0-9._:-]{8,100}$')
    if (modelStore === null || modelStore.corrupt) throw new BridgeError(503, 'MODEL_STORE_UNAVAILABLE', 'model-selection store is unavailable')

    const targetA = typeof payload.target === 'string' ? payload.target.trim() : ''
    const targetB = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (targetA !== '' && targetB !== '' && targetA !== targetB) {
      throw new BridgeError(400, 'MODEL_SELECTION_INVALID', 'target and sessionId alias must match when both are provided')
    }
    const targetRaw = targetA !== '' ? targetA : targetB
    if (targetRaw === '') throw new BridgeError(400, 'MODEL_TARGET_REQUIRED', 'select-model requires an explicit target sessionId/title')

    let selection
    if (payload.model !== null && typeof payload.model === 'object' && !Array.isArray(payload.model)) {
      selection = parseModelSelectionInput(payload.model, 'model', { optional: false })
    } else if (typeof payload.model === 'string') {
      selection = parseModelSelectionInput({
        provider: payload.provider,
        model: payload.model,
        ...(payload.reasoningEffort !== undefined ? { reasoningEffort: payload.reasoningEffort } : {}),
      }, 'model', { optional: false })
    } else {
      throw new BridgeError(400, 'MODEL_SELECTION_INVALID', 'select-model requires model:{provider, model, reasoningEffort?} (or flat provider+model)')
    }
    let expected
    if (payload.expected !== undefined && payload.expected !== null) {
      expected = parseModelSelectionInput(payload.expected, 'expected', { optional: false })
    } else if (payload.expectedProvider !== undefined || payload.expectedModel !== undefined) {
      expected = parseModelSelectionInput({
        provider: payload.expectedProvider,
        model: payload.expectedModel,
        ...(payload.expectedReasoningEffort !== undefined ? { reasoningEffort: payload.expectedReasoningEffort } : {}),
      }, 'expected', { optional: false })
    }
    const payloadHash = sha256Hex(JSON.stringify({
      action: 'select-model',
      target: targetRaw,
      model: selection,
      expected: expected ?? null,
    }))

    const activeClaim = operationClaims.get(requestId)
    if (activeClaim !== undefined) {
      if (activeClaim.kind !== 'model' || activeClaim.payloadHash !== payloadHash) {
        throw operationConflictError(requestId, 'model', activeClaim.kind)
      }
      return await joinModelClaim(activeClaim)
    }

    const resolvedTarget = await resolveControlTarget(targetRaw)
    const sessionId = resolvedTarget.session.sessionId

    async function replaySelected(record) {
      const readback = await modelReadbackFor(record.sessionId)
      const matched = modelReadbackMatches(readback, record.model)
      return {
        command: 'select-model',
        requestId,
        sessionId: record.sessionId,
        targetKind: resolvedTarget.kind,
        title: resolvedTarget.session.title,
        cwd: resolvedTarget.session.cwd,
        provider: record.model.provider,
        model: record.model.model,
        ...(record.model.reasoningEffort !== undefined ? { reasoningEffort: record.model.reasoningEffort } : {}),
        requested: { ...record.model },
        resolved: { ...record.model },
        defaultSource: 'explicit',
        native: readback,
        matched,
        changed: null,
        runningAtSwitch: resolvedTarget.session.running === true,
        appliesTo: 'next-request-or-step',
        interrupted: false,
        paused: false,
        replay: true,
        deduplicated: true,
      }
    }

    const existing = modelStore.get(requestId)
    if (existing !== undefined) {
      if (existing.payloadHash !== payloadHash || existing.sessionId !== sessionId || existing.model === null) {
        throw new BridgeError(409, 'MODEL_REQUEST_ID_CONFLICT', 'requestId was already used for a different model-selection payload or session', { requestId })
      }
      if (existing.state === 'selected') return await replaySelected(existing)
      throw new BridgeError(409, 'MODEL_SWITCH_UNCERTAIN', 'a prior model-selection attempt is pending or uncertain; refusing to reapply the same requestId', {
        requestId, sessionId, state: existing.state,
        hint: 'inspect the session model readback and use a new requestId after confirming the desired state',
      })
    }
    const otherOwner = existingStoreOwner(requestId, 'model')
    if (otherOwner !== null) {
      throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId is already owned by a different bridge operation', {
        requestId, existingAction: otherOwner,
      })
    }
    assertSessionLocalModelSelectionSupported()

    let catalog
    try {
      catalog = await loadModelCatalog()
    } catch (error) {
      throw new BridgeError(503, 'MODEL_CATALOG_UNAVAILABLE', 'could not read the native model catalog before switching', {
        reason: error instanceof BridgeError ? error.code : 'MODEL_CATALOG_UNAVAILABLE',
      })
    }
    const resolved = await resolveRequestedModel(selection, catalog, 'explicit')
    const before = await modelReadbackFor(sessionId)
    if (expected !== undefined) {
      const current = before.effectiveNext ?? before.actual
      const expectedMatches = current !== null && current !== undefined
        && current.provider === expected.provider && current.model === expected.model
        && (expected.reasoningEffort === undefined || (current.reasoningEffort ?? null) === expected.reasoningEffort)
      if (!expectedMatches) {
        throw new BridgeError(409, 'MODEL_SWITCH_EXPECTATION_MISMATCH', 'current session model does not match the expected model; refusing to switch', {
          sessionId,
          expected: { provider: expected.provider, model: expected.model, ...(expected.reasoningEffort !== undefined ? { reasoningEffort: expected.reasoningEffort } : {}) },
          current: current === null || current === undefined ? null : {
            provider: current.provider, model: current.model,
            ...(current.reasoningEffort !== undefined ? { reasoningEffort: current.reasoningEffort } : {}),
          },
        })
      }
    }

    // Re-check after the async catalog/readback waits: another same-ID request may have reserved or completed.
    const activeNow = operationClaims.get(requestId)
    if (activeNow !== undefined) {
      if (activeNow.kind !== 'model' || activeNow.payloadHash !== payloadHash) {
        throw operationConflictError(requestId, 'model', activeNow.kind)
      }
      return await joinModelClaim(activeNow)
    }
    const existingNow = modelStore.get(requestId)
    if (existingNow !== undefined) {
      if (existingNow.payloadHash !== payloadHash || existingNow.sessionId !== sessionId || existingNow.model === null) {
        throw new BridgeError(409, 'MODEL_REQUEST_ID_CONFLICT', 'requestId was already used for a different model-selection payload or session', { requestId })
      }
      if (existingNow.state === 'selected') return await replaySelected(existingNow)
      throw new BridgeError(409, 'MODEL_SWITCH_UNCERTAIN', 'a prior model-selection attempt is pending or uncertain; refusing to reapply the same requestId', {
        requestId, sessionId, state: existingNow.state,
      })
    }
    if (modelFlights.has(sessionId)) {
      const activeFlight = modelFlights.get(sessionId)
      throw new BridgeError(409, 'MODEL_SWITCH_BUSY', 'another explicit model switch is in progress for this session', {
        sessionId, activeRequestId: activeFlight.requestId, startedAt: activeFlight.startedAt, retryable: true,
      })
    }
    const otherOwnerNow = existingStoreOwner(requestId, 'model')
    if (otherOwnerNow !== null) {
      throw new BridgeError(409, 'REQUEST_ID_CONFLICT', 'requestId is already owned by a different bridge operation', {
        requestId, existingAction: otherOwnerNow,
      })
    }

    let settleModel
    const flightPromise = new Promise((resolvePromise) => { settleModel = resolvePromise })
    let modelClaim
    let flight
    try {
      const acquired = acquireOperationClaim({ requestId, kind: 'model', payloadHash, sessionId })
      modelClaim = acquired.claim
      if (acquired.existing) return await joinModelClaim(modelClaim)
      modelClaim.promise = flightPromise
      flight = { requestId, sessionId, startedAt: nowIso(), promise: flightPromise }
      modelFlights.set(sessionId, flight)
    } catch (error) {
      throw error
    }

    let outcome
    const startedAt = nowIso()
    try {
      modelStore.put(normalizeModelRecord({
        requestId, payloadHash, state: 'pending_select', sessionId,
        model: resolved.selection, expected: expected ?? null,
        createdAt: startedAt, updatedAt: startedAt,
      }))
      try {
        modelStore.persist()
      } catch (error) {
        modelStore.delete(requestId)
        throw error
      }
      audit(state, { action: 'select-model', phase: 'pending', status: 'pending_select', requestId, sessionId })
      let after
      try {
        await applySessionModelSelection(sessionId, resolved.selection)
      } catch (error) {
        const code = error instanceof BridgeError ? error.code : 'MODEL_SELECTION_FAILED'
        const failure = new BridgeError(502, 'MODEL_SELECTION_FAILED', 'native session-local model selection failed', {
          sessionId, provider: resolved.selection.provider, model: resolved.selection.model,
          ...(resolved.selection.reasoningEffort !== undefined ? { reasoningEffort: resolved.selection.reasoningEffort } : {}),
          state: 'uncertain', reason: code,
        })
        try {
          modelStore.put(normalizeModelRecord({
            requestId, payloadHash, state: 'uncertain', sessionId, model: resolved.selection, expected: expected ?? null,
            errorCode: failure.code, createdAt: startedAt, updatedAt: nowIso(), settledAt: nowIso(),
          }))
          modelStore.persist()
        } catch { /* pending remains fail-closed */ }
        throw failure
      }
      after = await modelReadbackFor(sessionId)
      const matched = modelReadbackMatches(after, resolved.selection)
      if (!matched) {
        const failure = new BridgeError(502, 'MODEL_SWITCH_UNVERIFIED', 'native model readback does not match the requested selection', {
          sessionId, provider: resolved.selection.provider, model: resolved.selection.model,
          ...(resolved.selection.reasoningEffort !== undefined ? { reasoningEffort: resolved.selection.reasoningEffort } : {}),
          state: 'uncertain',
        })
        try {
          modelStore.put(normalizeModelRecord({
            requestId, payloadHash, state: 'uncertain', sessionId, model: resolved.selection, expected: expected ?? null,
            errorCode: failure.code, createdAt: startedAt, updatedAt: nowIso(), settledAt: nowIso(),
          }))
          modelStore.persist()
        } catch { /* pending remains fail-closed */ }
        throw failure
      }
      const settledAt = nowIso()
      try {
        modelStore.put(normalizeModelRecord({
          requestId, payloadHash, state: 'selected', sessionId, model: resolved.selection, expected: expected ?? null,
          createdAt: startedAt, updatedAt: settledAt, settledAt,
        }))
        modelStore.persist()
      } catch (error) {
        // Native switch was applied and verified, but durable operation state failed: never claim success.
        throw new BridgeError(503, 'MODEL_STORE_UNAVAILABLE', 'model switch was applied but its durable operation record could not be persisted; outcome is uncertain', {
          sessionId, provider: resolved.selection.provider, model: resolved.selection.model,
          state: 'uncertain', applied: true, reason: error instanceof BridgeError ? error.code : 'STORE_FAILED',
        })
      }
      const currentBefore = before.effectiveNext ?? before.actual
      const changed = !modelSelectionEquals(currentBefore ?? null, resolved.selection)
      const response = {
        command: 'select-model',
        requestId,
        sessionId,
        targetKind: resolvedTarget.kind,
        title: resolvedTarget.session.title,
        cwd: resolvedTarget.session.cwd,
        provider: resolved.selection.provider,
        model: resolved.selection.model,
        ...(resolved.selection.reasoningEffort !== undefined ? { reasoningEffort: resolved.selection.reasoningEffort } : {}),
        requested: { ...resolved.selection },
        resolved: { ...resolved.selection },
        defaultSource: 'explicit',
        native: after,
        matched: true,
        changed,
        ...(before.effectiveNext !== null ? { previousEffectiveNext: { ...before.effectiveNext } } : {}),
        runningAtSwitch: resolvedTarget.session.running === true,
        appliesTo: 'next-request-or-step',
        interrupted: false,
        paused: false,
        replay: false,
        deduplicated: false,
      }
      outcome = { ok: true, value: response }
      audit(state, { action: 'select-model', phase: 'selected', status: 'selected', requestId, sessionId, replayed: false })
      return response
    } catch (error) {
      outcome = { ok: false, error }
      throw error
    } finally {
      if (modelFlights.get(sessionId) === flight) modelFlights.delete(sessionId)
      releaseOperationClaim(modelClaim)
      settleModel(outcome ?? { ok: false, error: new BridgeError(500, 'INTERNAL', 'model selection aborted') })
    }
  }

  // -------------------------------------------------------------------------
  // Scoped completion events: native session/event -> durable outbox -> long-poll/ack
  // -------------------------------------------------------------------------
  const COMPLETION_TURN_STATUS = Object.freeze({
    completed: 'completed',
    aborted: 'aborted',
    error: 'failed',
    interrupted: 'interrupted',
  })

  function completionPushAvailable() {
    return completionSubscriptionAvailable === true
  }

  function completionStoreAvailable() {
    return completionOutbox !== null && completionOutbox.corrupt !== true && completionOutbox.degraded !== true
  }

  function completionSnapshot() {
    const push = completionPushAvailable()
    const storeOk = completionStoreAvailable()
    return {
      completionProtocol: COMPLETION_PROTOCOL_VERSION,
      completionPush: push,
      completionMode: !push ? 'unavailable' : (storeOk ? 'native-session-event-push' : 'degraded'),
      completionSubscriptionAvailable: push,
      completionOutboxAvailable: storeOk,
      completionOutboxCorrupt: completionOutbox === null ? false : completionOutbox.corrupt,
      completionOutboxDegraded: completionOutbox === null ? false : completionOutbox.degraded,
      completionOutboxCount: completionOutbox === null ? 0 : completionOutbox.count,
      completionOutboxUnacked: completionOutbox === null ? 0 : completionOutbox.unackedCount,
      completionOutboxHeadCursor: completionOutbox === null ? 0 : completionOutbox.headCursor,
      completionOutboxOldestCursor: completionOutbox === null ? null : completionOutbox.oldestCursor,
      completionRecoveryCompleted: completionReconciled,
      ...(completionIngestError !== null ? { completionLastIngestError: completionIngestError } : {}),
    }
  }

  function wakeCompletionWaiters() {
    for (const wake of [...completionWaiters]) {
      try { wake() } catch { /* ignore */ }
    }
  }

  function completionStatusFromReason(reasonKind) {
    if (typeof reasonKind === 'string' && Object.prototype.hasOwnProperty.call(COMPLETION_TURN_STATUS, reasonKind)) {
      return COMPLETION_TURN_STATUS[reasonKind]
    }
    return 'ended'
  }

  function completionSessionAllowed(sessionId, session) {
    if (!inSessionScope(sessionId) || cfg.denySessionIds.includes(sessionId)) return false
    const title = session?.header?.title ?? session?.title
    if (typeof title === 'string' && cfg.denyTitles.includes(title)) return false
    const cwd = session?.header?.cwd ?? session?.cwd
    if (typeof cwd === 'string' && cwd !== '') {
      try {
        if (!buildArtifactRoots(cfg, cwd).cwdAuthorized) return false
      } catch {
        return false
      }
    }
    return true
  }

  /** Bridge-authorized request IDs in the turn window: send store + prompt control ops only. */
  function completionRpcIdsForTurn(events, sessionId, turn, endSeq) {
    const sorted = [...events]
      .filter((event) => event !== null && typeof event === 'object' && Number.isFinite(Number(event.seq)))
      .sort((a, b) => Number(a.seq) - Number(b.seq))
    let startSeq = null
    for (const event of sorted) {
      if (Number(event.seq) > endSeq) break
      if (event.type === 'turn/start' && Number(event.data?.turn) === turn) startSeq = Number(event.seq)
    }
    if (startSeq === null) return []
    const ids = []
    const seen = new Set()
    for (const event of sorted) {
      const seq = Number(event.seq)
      if (seq <= startSeq || seq > endSeq) continue
      if (event.type !== 'user/message') continue
      if (event.data?.source?.kind !== 'user') continue
      const rpcId = event.data?.source?.rpcId
      if (typeof rpcId !== 'string' || rpcId === '' || seen.has(rpcId)) continue
      const rec = store !== null ? store.get(rpcId) : undefined
      let authorized = rec !== undefined && rec.sessionId === sessionId
      if (!authorized) {
        const op = controlStore !== null ? controlStore.get(rpcId) : undefined
        authorized = op !== undefined && op.sessionId === sessionId && CONTROL_PROMPT_ACTIONS.has(op.action)
      }
      if (!authorized) continue
      seen.add(rpcId)
      ids.push(rpcId)
    }
    return ids
  }

  function ingestTurnEndForSession(sessionId, events, turn, endSeq, nativeTime, session) {
    if (completionOutbox === null || !completionStoreAvailable()) return 0
    if (!completionSessionAllowed(sessionId, session)) return 0
    const rpcIds = completionRpcIdsForTurn(events, sessionId, turn, endSeq)
    if (rpcIds.length === 0) return 0
    let reasonKind = null
    for (const event of events) {
      if (event !== null && typeof event === 'object' && Number(event.seq) === endSeq && event.type === 'turn/end') {
        reasonKind = event.data?.reason?.kind ?? null
        break
      }
    }
    const status = completionStatusFromReason(reasonKind)
    const timestampMs = Number.isFinite(Number(nativeTime)) ? Number(nativeTime) : Date.now()
    const timestamp = new Date(timestampMs).toISOString()
    let appended = 0
    for (const requestId of rpcIds) {
      const eventId = `evt_${sha256Hex(JSON.stringify({ v: 1, hostId, sessionId, requestId, turn, seq: endSeq, type: 'turn/end' })).slice(0, 32)}`
      try {
        const result = completionOutbox.append({ hostId, eventId, requestId, sessionId, status, timestamp, turn, seq: endSeq })
        if (result.duplicate !== true) appended += 1
      } catch (error) {
        completionIngestError = error instanceof BridgeError ? error.code : 'COMPLETION_APPEND_FAILED'
        audit(state, { action: 'completion', outcome: 'error', errorCode: completionIngestError })
        return appended
      }
    }
    if (appended > 0) wakeCompletionWaiters()
    return appended
  }

  /** Native session/event subscription callback (global; filtered to bridge-authorized tasks). */
  function onNativeSessionEvent(session, event) {
    try {
      if (!completionPushAvailable() || completionOutbox === null || !completionStoreAvailable()) return
      if (event === null || typeof event !== 'object' || event.type !== 'turn/end') return
      const sessionId = typeof session?.id === 'string' ? session.id : (typeof event?.sessionId === 'string' ? event.sessionId : '')
      if (sessionId === '') return
      const turn = Number(event.data?.turn)
      const seq = Number(event.seq)
      if (!Number.isFinite(turn) || !Number.isFinite(seq)) return
      const nativeTime = event.time
      let events
      if (typeof session?.snapshotEvents === 'function') {
        try { events = session.snapshotEvents() } catch { events = undefined }
        if (Array.isArray(events) && !events.some((item) => item?.type === 'turn/end' && Number(item?.seq) === seq)) events = undefined
      }
      if (Array.isArray(events)) {
        ingestTurnEndForSession(sessionId, events, turn, seq, nativeTime, session)
        return
      }
      // Fallback when the event carrier cannot expose a snapshot: inspect once asynchronously (not a polling loop).
      queueMicrotask(() => {
        void (async () => {
          try {
            const inspection = await controller.inspect(sessionId, AbortSignal.timeout(INSPECT_TIMEOUT_MS))
            if (inspection === null || typeof inspection !== 'object' || !Array.isArray(inspection.events)) return
            ingestTurnEndForSession(sessionId, inspection.events, turn, seq, nativeTime, session)
          } catch {
            completionIngestError = 'COMPLETION_INSPECT_FAILED'
          }
        })()
      })
    } catch (error) {
      completionIngestError = error instanceof BridgeError ? error.code : 'COMPLETION_INGEST_FAILED'
    }
  }

  /**
   * One-shot recovery at bridge start: inspect only sessions with unresolved bridge tasks and ingest
   * durable turn/end events missed while the bridge was offline. Not a periodic poll; native push is primary.
   */
  async function reconcileCompletionEvents() {
    if (!completionPushAvailable() || completionOutbox === null || !completionStoreAvailable()) return 0
    const sessions = new Set()
    try {
      for (const rec of store === null ? [] : store.all()) {
        if (rec.state === 'accepted' || rec.state === 'timeout' || rec.state === 'pending_prompt') sessions.add(rec.sessionId)
      }
      for (const op of controlStore === null ? [] : controlStore.all()) {
        if (CONTROL_PROMPT_ACTIONS.has(op.action) && CONTROL_UNRESOLVED_STATES.has(op.state)) sessions.add(op.sessionId)
      }
    } catch { /* ignore */ }
    let recovered = 0
    for (const sessionId of sessions) {
      try {
        const inspection = await controller.inspect(sessionId, AbortSignal.timeout(INSPECT_TIMEOUT_MS))
        if (inspection === null || typeof inspection !== 'object' || !Array.isArray(inspection.events)) continue
        for (const event of inspection.events) {
          if (event?.type !== 'turn/end') continue
          const turn = Number(event.data?.turn)
          const seq = Number(event.seq)
          if (!Number.isFinite(turn) || !Number.isFinite(seq)) continue
          recovered += ingestTurnEndForSession(sessionId, inspection.events, turn, seq, event.time, null)
        }
      } catch { /* per-session recovery failure must not block other sessions or the bridge */ }
    }
    if (recovered > 0) audit(state, { action: 'completion', outcome: 'recovered', count: recovered })
    return recovered
  }

  function startCompletionSubscription() {
    if (typeof subscribeSessionEvents !== 'function') {
      completionSubscriptionAvailable = false
      return
    }
    try {
      const dispose = subscribeSessionEvents((session, event) => {
        onNativeSessionEvent(session, event)
      })
      if (typeof dispose === 'function') {
        completionDispose = dispose
        completionSubscriptionAvailable = true
      } else {
        completionSubscriptionAvailable = false
      }
    } catch {
      completionSubscriptionAvailable = false
      completionDispose = null
    }
    if (completionSubscriptionAvailable) {
      completionReconcilePromise = reconcileCompletionEvents()
        .catch((error) => { completionIngestError = error instanceof BridgeError ? error.code : 'COMPLETION_RECOVERY_FAILED'; return 0 })
        .finally(() => { completionReconciled = true })
    }
  }

  async function handleCompletions(payload) {
    if (!completionPushAvailable()) {
      throw new BridgeError(501, 'COMPLETION_SUBSCRIPTION_UNAVAILABLE', 'native session/event subscription is unavailable in this host; no completion events are fabricated')
    }
    if (!completionStoreAvailable()) {
      throw new BridgeError(503, 'COMPLETION_STORE_UNAVAILABLE', 'completion outbox is unavailable; core send/create/control remain usable')
    }
    if (completionReconcilePromise !== null) {
      try { await completionReconcilePromise } catch { /* already recorded */ }
    }
    const afterRaw = payload.afterCursor === undefined ? 0 : Number(payload.afterCursor)
    if (!Number.isSafeInteger(afterRaw) || afterRaw < 0) throw new BridgeError(400, 'BAD_COMPLETION_CURSOR', 'afterCursor must be a non-negative integer')
    const head = completionOutbox.headCursor
    if (afterRaw > head) {
      throw new BridgeError(400, 'BAD_COMPLETION_CURSOR', 'afterCursor is ahead of the current outbox head cursor', { afterCursor: afterRaw, headCursor: head })
    }
    let waitSeconds = 0
    if (payload.waitSeconds !== undefined) {
      const rawWait = Number(payload.waitSeconds)
      if (Number.isFinite(rawWait)) waitSeconds = Math.min(Math.max(Math.round(rawWait * 1000) / 1000, 0), COMPLETION_WAIT_MAX_SECONDS)
    }
    let limit = 50
    if (payload.limit !== undefined) {
      const rawLimit = Number(payload.limit)
      if (!Number.isInteger(rawLimit) || rawLimit < 1) throw new BridgeError(400, 'BAD_COMPLETION_LIMIT', 'limit must be a positive integer')
      limit = Math.min(rawLimit, COMPLETION_MAX_LIMIT)
    }
    let sessionId = null
    if (payload.sessionId !== undefined && payload.sessionId !== null) {
      if (typeof payload.sessionId !== 'string' || payload.sessionId.trim() === '' || payload.sessionId.trim().length > 200) {
        throw new BridgeError(400, 'BAD_COMPLETION_FILTER', 'sessionId filter must be a non-empty string of at most 200 characters')
      }
      sessionId = payload.sessionId.trim()
    }
    let requestId = null
    if (payload.requestId !== undefined && payload.requestId !== null) {
      if (typeof payload.requestId !== 'string' || !REQUEST_ID_RE.test(payload.requestId.trim())) {
        throw new BridgeError(400, 'BAD_COMPLETION_FILTER', 'requestId filter must match ^[A-Za-z0-9._:-]{8,100}$')
      }
      requestId = payload.requestId.trim()
    }
    const includeAcked = payload.includeAcked === true
    const started = Date.now()
    const query = { afterCursor: afterRaw, sessionId, requestId, limit, includeAcked }
    let page = completionOutbox.list(query)
    let timedOut = false
    if (page.events.length === 0 && waitSeconds > 0) {
      const deadline = started + waitSeconds * 1000
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) { timedOut = true; break }
        await new Promise((resolvePromise) => {
          let finished = false
          const finish = () => {
            if (finished) return
            finished = true
            completionWaiters.delete(finish)
            clearTimeout(timer)
            resolvePromise()
          }
          const timer = setTimeout(finish, remaining)
          completionWaiters.add(finish)
        })
        page = completionOutbox.list(query)
        if (page.events.length > 0) { timedOut = false; break }
        if (Date.now() >= deadline) { timedOut = true; break }
      }
      if (timedOut) {
        // Capture any event appended in the same tick as the deadline.
        page = completionOutbox.list(query)
        if (page.events.length > 0) timedOut = false
      }
    }
    audit(state, {
      action: 'completions', outcome: 'ok', count: page.events.length, waitSeconds,
      ...(timedOut ? { timedOut: true } : {}),
    })
    return {
      protocol: COMPLETION_PROTOCOL_VERSION,
      mode: 'native-session-event-push',
      pushAvailable: true,
      waitSeconds,
      waitedMs: Date.now() - started,
      timedOut,
      events: page.events,
      nextCursor: page.nextCursor,
      headCursor: page.headCursor,
      oldestCursor: page.oldestCursor,
      hasMore: page.hasMore,
      cursorExpired: page.cursorExpired,
      prunedCursor: page.prunedCursor,
      filters: { sessionId, requestId, includeAcked },
      observedAt: nowIso(),
    }
  }

  async function handleCompletionsAck(payload) {
    if (!completionPushAvailable()) {
      throw new BridgeError(501, 'COMPLETION_SUBSCRIPTION_UNAVAILABLE', 'native session/event subscription is unavailable in this host; no completion outbox is active')
    }
    if (!completionStoreAvailable()) {
      throw new BridgeError(503, 'COMPLETION_STORE_UNAVAILABLE', 'completion outbox is unavailable; core send/create/control remain usable')
    }
    let eventIds = []
    if (payload.eventIds !== undefined) {
      if (!Array.isArray(payload.eventIds) || payload.eventIds.length === 0 || payload.eventIds.length > 100) {
        throw new BridgeError(400, 'COMPLETION_ACK_INVALID', 'eventIds must be a non-empty array of at most 100 event IDs')
      }
      eventIds = payload.eventIds.map((id) => {
        if (typeof id !== 'string' || !COMPLETION_EVENT_ID_RE.test(id)) throw new BridgeError(400, 'COMPLETION_ACK_INVALID', 'eventIds must match evt_<32 hex>')
        return id
      })
      eventIds = [...new Set(eventIds)]
    }
    let upToCursor = null
    if (payload.upToCursor !== undefined) {
      if (!Number.isSafeInteger(payload.upToCursor) || payload.upToCursor < 0) throw new BridgeError(400, 'COMPLETION_ACK_INVALID', 'upToCursor must be a non-negative integer')
      upToCursor = payload.upToCursor
    }
    if (eventIds.length === 0 && upToCursor === null) {
      throw new BridgeError(400, 'COMPLETION_ACK_INVALID', 'ack requires eventIds and/or upToCursor')
    }
    const result = completionOutbox.ack({ eventIds, upToCursor })
    audit(state, { action: 'completions-ack', outcome: 'ok', count: result.ackedCount })
    return {
      command: 'completions-ack',
      protocol: COMPLETION_PROTOCOL_VERSION,
      eventIds,
      upToCursor,
      ...result,
      observedAt: nowIso(),
    }
  }

  // -------------------------------------------------------------------------
  // Bidirectional messages: native DSH tool `message_dot` -> durable local inbox
  // (cursor/ACK) -> local Dot; Dot replies through native queue/steer + inReplyTo.
  // -------------------------------------------------------------------------
  function wakeMessageWaiters() {
    for (const wake of [...messageWaiters]) { try { wake() } catch { /* ignore */ } }
  }

  // -------------------------------------------------------------------------
  // 0.8 heartbeat engine: bounded inspect-only observation of candidate active tasks.
  // It never calls prompt/cancel/queue/rename/create; it only reads native inspect and appends a
  // local progress-liveness event into the existing message inbox. No fabricated progress: any
  // inspect failure, missing active turn, denied/out-of-root/archived/subagent session is skipped.
  // -------------------------------------------------------------------------
  function heartbeatTimerSpec() {
    return { enabled: cfg.heartbeat.enabled === true, intervalMs: cfg.heartbeat.intervalMs }
  }

  function setHeartbeatTimerRunning(running, source = null) {
    heartbeatTimerRunning = running === true
    heartbeatTimerSource = heartbeatTimerRunning && typeof source === 'string' ? source : null
  }

  function heartbeatInboxEvents(requestId = null, turn = null) {
    if (messageStore === null) return []
    return messageStore.events.filter((event) => event.heartbeat === true
      && (requestId === null || event.requestId === requestId)
      && (turn === null || event.turn === turn))
  }

  function heartbeatSnapshot() {
    const conf = cfg.heartbeat
    const stateStore = heartbeatStore
    const hbEvents = heartbeatInboxEvents()
    return {
      protocol: HEARTBEAT_PROTOCOL_VERSION,
      enabled: conf.enabled === true,
      intervalMs: conf.intervalMs,
      throttleMs: conf.throttleMs,
      effectiveIntervalMs: conf.effectiveIntervalMs,
      maxTasksPerTick: conf.maxTasksPerTick,
      publicExcerptChars: conf.publicExcerptChars,
      retainPerRequest: conf.retainPerRequest,
      timerRunning: heartbeatTimerRunning === true,
      timerSource: heartbeatTimerSource,
      delivery: 'local-inbox-only',
      localOnly: true,
      externalRelay: false,
      trueWake: false,
      activeCandidates: heartbeatStats.activeCandidates,
      emittedTotal: heartbeatStats.emittedTotal,
      skippedTotal: heartbeatStats.skippedTotal,
      recoveredTotal: heartbeatStats.recoveredTotal,
      lastTickAt: heartbeatStats.lastTickAt,
      lastErrorCode: heartbeatStats.lastErrorCode,
      storedEvents: hbEvents.length,
      unackedEvents: hbEvents.filter((event) => event.acked !== true).length,
      store: {
        file: HEARTBEAT_STATE_FILE,
        available: stateStore !== null && !stateStore.corrupt,
        corrupt: stateStore === null ? false : stateStore.corrupt,
        count: stateStore === null ? 0 : stateStore.count,
      },
    }
  }

  /** Latest public assistant text block (type:'text' only) within the currently active turn. */
  function heartbeatPublicProgress(events, activeTurn) {
    if (!Array.isArray(events) || activeTurn === null || typeof activeTurn !== 'object') return null
    let latest = null
    for (const event of events) {
      if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') continue
      const seq = Number(event.seq)
      if (!Number.isFinite(seq) || seq <= Number(activeTurn.startSeq)) continue
      const text = textOf(event.data?.message?.content)
      if (text === '') continue
      const atMs = Number.isFinite(Number(event.time)) ? Number(event.time) : Date.parse(event.time)
      latest = { seq: Math.floor(seq), at: new Date(Number.isFinite(atMs) ? atMs : Date.now()).toISOString(), text }
    }
    if (latest === null) return null
    const normalized = latest.text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
    if (normalized === '') return null
    const limit = cfg.heartbeat.publicExcerptChars
    const progress = { seq: latest.seq, kind: 'assistant_message', length: normalized.length, at: latest.at }
    if (limit > 0) progress.excerpt = normalized.slice(0, limit)
    return progress
  }

  function heartbeatMarkEnded(requestId, recordUpdatedAt = 0) {
    if (!heartbeatEnded.has(requestId) && heartbeatEnded.size >= HEARTBEAT_ENDED_MAX) {
      const oldest = heartbeatEnded.keys().next().value
      if (oldest !== undefined) heartbeatEnded.delete(oldest)
    }
    heartbeatEnded.set(requestId, { at: Date.now(), recordUpdatedAt: Number.isFinite(recordUpdatedAt) ? recordUpdatedAt : 0 })
  }

  function heartbeatWasEnded(candidate) {
    const ended = heartbeatEnded.get(candidate.requestId)
    if (ended === undefined) return false
    // A send/control record update (e.g. replay or owner retry) makes the request eligible again.
    return ended.recordUpdatedAt >= candidate.updatedAt
  }

  function heartbeatCandidateRequests() {
    const candidates = new Map()
    if (store !== null && !store.corrupt) {
      for (const record of store.all()) {
        if (!['pending_prompt', 'accepted', 'timeout'].includes(record.state)) continue
        if (!REQUEST_ID_RE.test(record.requestId) || typeof record.sessionId !== 'string' || record.sessionId === '') continue
        candidates.set(record.requestId, {
          requestId: record.requestId, sessionId: record.sessionId, recordState: record.state,
          updatedAt: Number.isFinite(Date.parse(record.updatedAt)) ? Date.parse(record.updatedAt) : 0, source: 'send',
        })
      }
    }
    if (controlStore !== null && !controlStore.corrupt) {
      for (const op of controlStore.all()) {
        if (!CONTROL_PROMPT_ACTIONS.has(op.action) || !CONTROL_UNRESOLVED_STATES.has(op.state)) continue
        if (!REQUEST_ID_RE.test(op.requestId) || typeof op.sessionId !== 'string' || op.sessionId === '') continue
        if (candidates.has(op.requestId)) continue
        candidates.set(op.requestId, {
          requestId: op.requestId, sessionId: op.sessionId, recordState: op.state,
          updatedAt: Number.isFinite(Date.parse(op.updatedAt)) ? Date.parse(op.updatedAt) : 0, source: 'control',
        })
      }
    }
    return [...candidates.values()]
  }

  function heartbeatNextSequence(requestId, sessionId, turn) {
    const stateUsable = heartbeatStore !== null && !heartbeatStore.corrupt
    const stateRecord = stateUsable ? heartbeatStore.get(requestId) : undefined
    const sameTurn = stateRecord !== undefined && stateRecord.sessionId === sessionId && stateRecord.turn === turn
    const inbox = heartbeatInboxEvents(requestId, turn)
    const inboxMax = inbox.reduce((max, event) => Math.max(max, Number(event.heartbeatSeq) || 0), 0)
    let lastEmittedMs = 0
    if (stateUsable) {
      // Healthy state store is the throttle authority (also across restart). A missing record after a
      // clean restart may emit the next inbox-derived sequence immediately (no pending/catch-up events).
      if (sameTurn && stateRecord.lastEmittedAt !== null) {
        const parsed = Date.parse(stateRecord.lastEmittedAt)
        if (Number.isFinite(parsed)) lastEmittedMs = Math.max(lastEmittedMs, parsed)
      }
    } else {
      // Corrupt state fallback: derive cadence from the inbox's newest heartbeat observedAt.
      for (const event of inbox) {
        const parsed = Date.parse(event.observedAt)
        if (Number.isFinite(parsed)) lastEmittedMs = Math.max(lastEmittedMs, parsed)
      }
    }
    return { nextSeq: Math.max(sameTurn ? stateRecord.beatSeq : 0, inboxMax) + 1, lastEmittedMs }
  }

  function heartbeatWriteState(record) {
    if (heartbeatStore === null || heartbeatStore.corrupt) return false
    try {
      heartbeatStore.put(record)
      heartbeatStore.persist()
      return true
    } catch (error) {
      heartbeatStats.lastErrorCode = error instanceof BridgeError ? error.code : 'HEARTBEAT_STATE_WRITE_FAILED'
      return false
    }
  }

  function heartbeatStateRecord({ requestId, sessionId, turn, beatSeq, lastEmittedAt, lastPublicSeq, lastMessageId }) {
    return {
      requestId, sessionId, turn, beatSeq, lastEmittedAt,
      lastPublicSeq: Number.isInteger(lastPublicSeq) ? lastPublicSeq : null,
      lastState: 'running',
      lastMessageId: typeof lastMessageId === 'string' ? lastMessageId : null,
      updatedAt: nowIso(),
    }
  }

  function emitHeartbeatForCandidate(candidate, activeTurn, publicProgress, generation) {
    if (heartbeatStopped || generation !== heartbeatGeneration) return false
    if (heartbeatStore === null || messageStore === null || messageStore.corrupt || messageStore.degraded) {
      heartbeatStats.lastErrorCode = 'HEARTBEAT_STORE_UNAVAILABLE'
      return false
    }
    const { requestId, sessionId } = candidate
    const turn = activeTurn.turn
    if (heartbeatWasEnded(candidate)) return false
    let sequence = heartbeatNextSequence(requestId, sessionId, turn)
    if (sequence.lastEmittedMs > 0 && Date.now() - sequence.lastEmittedMs < cfg.heartbeat.effectiveIntervalMs) {
      heartbeatStats.skippedTotal += 1
      return false
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (heartbeatStopped || generation !== heartbeatGeneration) return false
      const beatSeq = sequence.nextSeq
      const observedAt = nowIso()
      const progress = publicProgress === null ? null : { ...publicProgress }
      const text = `heartbeat: task ${requestId} still running (turn ${turn}, state running, observed ${observedAt}); routine liveness event only`
      const messageId = `hb-${sha256Hex(`${requestId}|${sessionId}|${turn}|${beatSeq}`).slice(0, 32)}`
      try {
        const result = messageStore.append({
          hostId, messageId, requestId, sessionId, turn, kind: 'progress', text,
          heartbeat: {
            heartbeatSeq: beatSeq, state: 'running', recordState: candidate.recordState ?? null,
            lastVisibleProgress: progress, observedAt,
          },
        })
        const event = result.event
        heartbeatWriteState(heartbeatStateRecord({
          requestId, sessionId, turn, beatSeq: event.heartbeatSeq, lastEmittedAt: event.observedAt,
          lastPublicSeq: progress === null ? null : progress.seq, lastMessageId: event.messageId,
        }))
        if (result.duplicate === true) {
          heartbeatStats.recoveredTotal += 1
        } else {
          heartbeatStats.emittedTotal += 1
          try { wakeMessageWaiters() } catch { /* ignore */ }
        }
        return true
      } catch (error) {
        if (error instanceof BridgeError && error.code === 'MESSAGE_ID_CONFLICT' && attempt === 0) {
          // Sequence drift (e.g. state lagged behind the inbox): recompute once from the inbox only.
          const inboxMax = heartbeatInboxEvents(requestId, turn).reduce((max, item) => Math.max(max, Number(item.heartbeatSeq) || 0), 0)
          sequence = { nextSeq: inboxMax + 1, lastEmittedMs: sequence.lastEmittedMs }
          continue
        }
        heartbeatStats.lastErrorCode = error instanceof BridgeError ? error.code : 'HEARTBEAT_APPEND_FAILED'
        audit(state, { action: 'heartbeat', outcome: 'error', errorCode: heartbeatStats.lastErrorCode, requestId, sessionId, turn })
        return false
      }
    }
    return false
  }

  /**
   * One bounded heartbeat tick (also exposed for deterministic mock tests through the Cordis timer).
   * Serial inspect, at most maxTasksPerTick candidate requests per tick, fair LRU by session; skip on
   * any archive-read/inspect failure; no native mutation, no retry loop, non-overlap guarded.
   */
  async function heartbeatTick() {
    if (cfg.heartbeat.enabled !== true) return { ticked: 0, skipped: true, reason: 'disabled' }
    if (heartbeatStopped || heartbeatTickRunning) return { ticked: 0, skipped: true, reason: 'busy_or_stopped' }
    heartbeatTickRunning = true
    const generation = heartbeatGeneration
    heartbeatStats.lastErrorCode = null
    heartbeatStats.activeCandidates = 0
    let emittedThisTick = 0
    try {
      if (heartbeatStore === null || messageStore === null || messageStore.corrupt || messageStore.degraded || store === null || store.corrupt) {
        heartbeatStats.lastErrorCode = 'HEARTBEAT_STORE_UNAVAILABLE'
        heartbeatStats.skippedTotal += 1
        return { ticked: 0, skipped: true, reason: 'store_unavailable' }
      }
      // State is an accelerator for active/unresolved tasks; expire old entries so a long-lived
      // install does not accumulate IDs/timestamps forever. Corrupt-state fallback never writes.
      if (heartbeatStore !== null && !heartbeatStore.corrupt) {
        try {
          if (heartbeatStore.prune(Date.now()) > 0) heartbeatStore.persist()
        } catch (error) {
          heartbeatStats.lastErrorCode = error instanceof BridgeError ? error.code : 'HEARTBEAT_STATE_WRITE_FAILED'
        }
      }
      const archiveRead = readArchivedState()
      if (archiveRead.ok !== true && archiveRead.unsupported !== true) {
        heartbeatStats.lastErrorCode = 'HEARTBEAT_ARCHIVE_STATE_UNAVAILABLE'
        heartbeatStats.skippedTotal += 1
        audit(state, { action: 'heartbeat', outcome: 'skipped', errorCode: heartbeatStats.lastErrorCode })
        return { ticked: 0, skipped: true, reason: 'archive_state_unavailable' }
      }
      const archivedIds = archiveRead.ok === true && archiveRead.ids instanceof Set ? archiveRead.ids : new Set()
      const maxTasks = Math.max(1, cfg.heartbeat.maxTasksPerTick)
      const deadline = Date.now() + Math.min(Math.max(2_000, Math.floor(cfg.heartbeat.intervalMs * 0.8)), 15_000)
      const eligible = heartbeatCandidateRequests().filter((candidate) => !heartbeatWasEnded(candidate))
      eligible.sort((a, b) => {
        const left = heartbeatLastInspected.get(a.sessionId) ?? 0
        const right = heartbeatLastInspected.get(b.sessionId) ?? 0
        if (left !== right) return left - right
        return b.updatedAt - a.updatedAt
      })
      const selected = eligible.slice(0, maxTasks)
      if (selected.length === 0) return { ticked: 0, skipped: false }
      const bySession = new Map()
      for (const candidate of selected) {
        const list = bySession.get(candidate.sessionId) ?? []
        list.push(candidate)
        bySession.set(candidate.sessionId, list)
      }
      const turnsOf = (analysis) => {
        if (analysis === null || analysis === undefined) return []
        if (analysis.turns instanceof Map) return [...analysis.turns.values()]
        if (Array.isArray(analysis.turns)) return analysis.turns
        return []
      }
      for (const [sessionId, candidates] of bySession) {
        if (heartbeatStopped || generation !== heartbeatGeneration) return { ticked: emittedThisTick, skipped: true, reason: 'stopped' }
        if (Date.now() >= deadline) {
          heartbeatStats.skippedTotal += candidates.length
          heartbeatStats.lastErrorCode = heartbeatStats.lastErrorCode ?? 'HEARTBEAT_TICK_DEADLINE'
          continue
        }
        heartbeatLastInspected.set(sessionId, Date.now())
        let inspection
        try {
          // A native read may ignore abort. Bound the wait and keep at most one
          // outstanding read per session. A late result cannot publish a heartbeat.
          if (heartbeatReads.has(sessionId) || heartbeatReads.size >= HEARTBEAT_MAX_TASKS_MAX) {
            heartbeatStats.lastErrorCode = 'HEARTBEAT_INSPECT_PENDING'
            heartbeatStats.skippedTotal += candidates.length
            continue
          }
          const ms = Math.min(HEARTBEAT_INSPECT_TIMEOUT_MS, Math.max(1, deadline - Date.now()))
          const read = Promise.resolve(controller.inspect(sessionId, AbortSignal.timeout(ms)))
          heartbeatReads.set(sessionId, read)
          const settled = () => { if (heartbeatReads.get(sessionId) === read) heartbeatReads.delete(sessionId) }
          read.then(settled, settled)
          inspection = await withTimeout(read, ms, 'HEARTBEAT_INSPECT_TIMEOUT')
        } catch (error) {
          heartbeatStats.lastErrorCode = (isNativeTimeoutError(error) || error?.code === 'HEARTBEAT_INSPECT_TIMEOUT') ? 'HEARTBEAT_INSPECT_TIMEOUT' : 'HEARTBEAT_INSPECT_FAILED'
          heartbeatStats.skippedTotal += candidates.length
          audit(state, { action: 'heartbeat', outcome: 'error', errorCode: heartbeatStats.lastErrorCode, sessionId })
          continue
        }
        if (heartbeatStopped || generation !== heartbeatGeneration) return { ticked: emittedThisTick, skipped: true, reason: 'stopped' }
        const meta = inspection?.meta !== null && typeof inspection?.meta === 'object' ? inspection.meta : null
        const events = inspection?.events
        if (meta === null || !Array.isArray(events)) {
          heartbeatStats.lastErrorCode = 'HEARTBEAT_INSPECT_INVALID'
          heartbeatStats.skippedTotal += candidates.length
          continue
        }
        const metaSessionId = typeof meta.sessionId === 'string' ? meta.sessionId : (typeof meta.id === 'string' ? meta.id : null)
        if (metaSessionId !== null && metaSessionId !== sessionId) {
          heartbeatStats.lastErrorCode = 'HEARTBEAT_META_MISMATCH'
          heartbeatStats.skippedTotal += candidates.length
          continue
        }
        const title = typeof meta.title === 'string' ? meta.title : ''
        try {
          assertNotDenied(cfg, { sessionId, title })
        } catch {
          heartbeatStats.skippedTotal += candidates.length
          continue
        }
        if (meta.origin === 'subagent' || (typeof meta.parentSession === 'string' && meta.parentSession !== '') || (typeof meta.parentSessionId === 'string' && meta.parentSessionId !== '')) {
          heartbeatStats.skippedTotal += candidates.length
          continue
        }
        const cwd = typeof meta.cwd === 'string' ? meta.cwd : ''
        if (cwd === '') {
          heartbeatStats.skippedTotal += candidates.length
          continue
        }
        let roots = null
        try { roots = buildArtifactRoots(cfg, cwd) } catch { roots = null }
        if (roots === null || roots.cwdAuthorized !== true) {
          heartbeatStats.skippedTotal += candidates.length
          continue
        }
        if (archiveRead.ok === true && archivedIds.has(sessionId)) {
          heartbeatStats.skippedTotal += candidates.length
          continue
        }
        const analysis = analyzeControlEvents(events)
        const turns = turnsOf(analysis)
        const activeTurn = analysis !== null && analysis.activeTurn !== null && typeof analysis.activeTurn === 'object' ? analysis.activeTurn : null
        const latestTurnFor = (requestId) => {
          let latest = null
          for (const turn of turns) {
            if (turn !== null && typeof turn === 'object' && Array.isArray(turn.userRequestIds) && turn.userRequestIds.includes(requestId)) latest = turn
          }
          return latest
        }
        if (activeTurn === null) {
          for (const candidate of candidates) {
            const turn = latestTurnFor(candidate.requestId)
            if (turn !== null && turn.endSeq !== null && turn.endSeq !== undefined) heartbeatMarkEnded(candidate.requestId, candidate.updatedAt)
            heartbeatStats.skippedTotal += 1
          }
          continue
        }
        const activeRpcIds = new Set(Array.isArray(activeTurn.userRequestIds) ? activeTurn.userRequestIds : [])
        for (const candidate of candidates) {
          if (!activeRpcIds.has(candidate.requestId)) {
            const turn = latestTurnFor(candidate.requestId)
            if (turn !== null && turn.endSeq !== null && turn.endSeq !== undefined) heartbeatMarkEnded(candidate.requestId, candidate.updatedAt)
            heartbeatStats.skippedTotal += 1
          }
        }
        const activeCandidates = candidates.filter((candidate) => activeRpcIds.has(candidate.requestId))
        if (activeCandidates.length === 0) continue
        heartbeatStats.activeCandidates += activeCandidates.length
        const progress = heartbeatPublicProgress(events, activeTurn)
        for (const candidate of activeCandidates) {
          if (heartbeatStopped || generation !== heartbeatGeneration) return { ticked: emittedThisTick, skipped: true, reason: 'stopped' }
          if (emittedThisTick >= maxTasks) {
            heartbeatStats.skippedTotal += 1
            continue
          }
          if (emitHeartbeatForCandidate(candidate, activeTurn, progress, generation)) emittedThisTick += 1
        }
      }
      if (emittedThisTick > 0) audit(state, { action: 'heartbeat', outcome: 'ok', count: emittedThisTick })
      return { ticked: emittedThisTick, skipped: false }
    } catch (error) {
      heartbeatStats.lastErrorCode = error instanceof BridgeError ? error.code : 'HEARTBEAT_TICK_FAILED'
      audit(state, { action: 'heartbeat', outcome: 'error', errorCode: heartbeatStats.lastErrorCode })
      return { ticked: emittedThisTick, skipped: true, reason: 'error' }
    } finally {
      heartbeatStats.lastTickAt = nowIso()
      if (heartbeatStats.lastErrorCode === null) heartbeatStats.lastErrorCode = null
      heartbeatTickRunning = false
    }
  }

  function messageStatusSnapshot() {
    const storeOk = messageStore !== null && !messageStore.corrupt && !messageStore.degraded
    const forwarder = messageForwarder === null
      ? { enabled: false, mode: 'disabled', delivered: 0, failed: 0, pending: 0 }
      : messageForwarder.status()
    return {
      messageForwarder: forwarder,
      messageProtocol: MESSAGE_PROTOCOL_VERSION,
      messageToolRegistered: messageToolRegistered === true,
      messageToolError: messageToolError,
      messageStoreAvailable: storeOk,
      messageStoreCorrupt: messageStore === null ? false : messageStore.corrupt,
      messageStoreDegraded: messageStore === null ? false : messageStore.degraded,
      messageCount: messageStore === null ? 0 : messageStore.count,
      messageUnacked: messageStore === null ? 0 : messageStore.unackedCount,
      messageHeadCursor: messageStore === null ? 0 : messageStore.headCursor,
      messagesMode: !storeOk ? 'unavailable' : messageToolRegistered === true ? 'native-tool-message' : 'tool-unavailable',
    }
  }

  function toolErrorMessage(code, message) {
    return new Error(`message_dot rejected (${code}): ${message}`)
  }

  function validateMessageToolArgs(args) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw toolErrorMessage('BAD_ARGS', 'arguments must be an object')
    const messageId = typeof args.messageId === 'string' ? args.messageId.trim() : ''
    if (!REQUEST_ID_RE.test(messageId)) throw toolErrorMessage('BAD_MESSAGE_ID', 'messageId must match ^[A-Za-z0-9._:-]{8,100}$')
    const kind = typeof args.kind === 'string' ? args.kind.trim() : ''
    if (!MESSAGE_KINDS.has(kind)) throw toolErrorMessage('BAD_KIND', 'kind must be clarification, risk, decision, or progress')
    const text = typeof args.text === 'string' ? args.text.trim() : ''
    if (text === '') throw toolErrorMessage('TEXT_REQUIRED', 'text must be non-empty')
    if (text.length > MESSAGE_MAX_TEXT_CHARS) throw toolErrorMessage('TEXT_TOO_LONG', `text exceeds ${MESSAGE_MAX_TEXT_CHARS} characters`)
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) throw toolErrorMessage('TEXT_INVALID', 'text contains disallowed control characters')
    let explicitRequestId = null
    if (args.requestId !== undefined && args.requestId !== null) {
      if (typeof args.requestId !== 'string' || !REQUEST_ID_RE.test(args.requestId.trim())) throw toolErrorMessage('BAD_REQUEST_ID', 'requestId must match ^[A-Za-z0-9._:-]{8,100}$')
      explicitRequestId = args.requestId.trim()
    }
    if (args.operationId !== undefined && args.operationId !== null) {
      if (typeof args.operationId !== 'string' || !REQUEST_ID_RE.test(args.operationId.trim())) throw toolErrorMessage('BAD_OPERATION_ID', 'operationId must match ^[A-Za-z0-9._:-]{8,100}$')
      const operationId = args.operationId.trim()
      if (explicitRequestId !== null && explicitRequestId !== operationId) throw toolErrorMessage('SCOPE_CONFLICT', 'requestId and operationId alias must match when both are provided')
      explicitRequestId = operationId
    }
    let turn = null
    if (args.turn !== undefined && args.turn !== null) {
      if (!Number.isInteger(args.turn) || args.turn < 1) throw toolErrorMessage('BAD_TURN', 'turn must be a positive integer')
      turn = args.turn
    }
    return { messageId, kind, text, explicitRequestId, turn }
  }

  /** Resolve the agent's current active turn and the bridge-authorized task requestId in that turn. */
  async function resolveMessageToolScope(args, exec) {
    const agent = exec?.agent
    const session = agent?.session
    const sessionId = typeof session?.id === 'string' ? session.id : (typeof session?.sessionId === 'string' ? session.sessionId : '')
    if (sessionId === '' || !inSessionScope(sessionId)) throw toolErrorMessage('NO_SESSION_CONTEXT', 'no active DSH agent session context; message_dot is only available inside a bridge-authorized turn')
    let events
    if (typeof session?.snapshotEvents === 'function') {
      try { events = session.snapshotEvents() } catch { events = undefined }
    }
    if (!Array.isArray(events)) {
      try {
        const inspection = await controller.inspect(sessionId, AbortSignal.timeout(INSPECT_TIMEOUT_MS))
        events = inspection?.events
      } catch { events = undefined }
    }
    if (!Array.isArray(events)) throw toolErrorMessage('SESSION_EVENTS_UNAVAILABLE', 'cannot read durable session events for message scope')
    const sorted = events.filter((event) => event !== null && typeof event === 'object' && Number.isFinite(Number(event.seq)))
      .sort((a, b) => Number(a.seq) - Number(b.seq))
    let lastStart = null
    let lastEndSeq = 0
    for (const event of sorted) {
      const seq = Number(event.seq)
      if (event.type === 'turn/start') { lastStart = { seq, turn: Number(event.data?.turn) }; continue }
      if (event.type === 'turn/end') lastEndSeq = Math.max(lastEndSeq, seq)
    }
    if (lastStart === null || !Number.isInteger(lastStart.turn) || lastStart.turn < 1) {
      throw toolErrorMessage('NO_ACTIVE_TURN', 'message_dot requires an active turn; no turn/start is open')
    }
    if (lastEndSeq > lastStart.seq) throw toolErrorMessage('NO_ACTIVE_TURN', 'the current turn has already ended; message_dot only sends while a bridge-authorized turn is active')
    if (args.turn !== null && args.turn !== lastStart.turn) {
      throw toolErrorMessage('TURN_MISMATCH', `message turn ${args.turn} does not match the active turn ${lastStart.turn}`)
    }
    const rpcIds = []
    const seen = new Set()
    for (const event of sorted) {
      const seq = Number(event.seq)
      if (seq <= lastStart.seq || event.type !== 'user/message') continue
      if (event.data?.source?.kind !== 'user') continue
      const rpcId = event.data?.source?.rpcId
      if (typeof rpcId !== 'string' || rpcId === '' || seen.has(rpcId)) continue
      const sendRecord = store !== null ? store.get(rpcId) : undefined
      let authorized = sendRecord !== undefined && sendRecord.sessionId === sessionId
      if (!authorized) {
        const op = controlStore !== null ? controlStore.get(rpcId) : undefined
        authorized = op !== undefined && op.sessionId === sessionId && CONTROL_PROMPT_ACTIONS.has(op.action)
      }
      if (!authorized) continue
      seen.add(rpcId)
      rpcIds.push(rpcId)
    }
    if (rpcIds.length === 0) throw toolErrorMessage('NOT_AUTHORIZED', 'no bridge-authorized task requestId exists in the active turn; message_dot cannot send for foreign/direct turns')
    let requestId
    if (args.explicitRequestId !== null) {
      if (!rpcIds.includes(args.explicitRequestId)) throw toolErrorMessage('SCOPE_MISMATCH', 'requestId/operationId is not a bridge-authorized task in this session and active turn')
      requestId = args.explicitRequestId
    } else {
      // Deterministic primary task for this turn (first bridge user message); explicit requestId selects another.
      requestId = rpcIds[0]
    }
    return { sessionId, requestId, turn: lastStart.turn, rpcIds }
  }

  async function executeMessageTool(rawArgs, exec) {
    const args = validateMessageToolArgs(rawArgs)
    if (messageStore === null || messageStore.corrupt || messageStore.degraded) throw toolErrorMessage('STORE_UNAVAILABLE', 'message store is unavailable')
    const scope = await resolveMessageToolScope(args, exec)
    let result
    try {
      result = messageStore.append({
        hostId, messageId: args.messageId, requestId: scope.requestId, sessionId: scope.sessionId,
        turn: scope.turn, kind: args.kind, text: args.text,
      })
    } catch (error) {
      if (error instanceof BridgeError) throw toolErrorMessage(error.code, error.message)
      throw toolErrorMessage('APPEND_FAILED', 'could not persist message')
    }
    if (result.duplicate !== true) {
      wakeMessageWaiters()
      if (result.event.heartbeat !== true && messageForwarder !== null) messageForwarder.notify(result.event)
    }
    const event = result.event
    return {
      accepted: true,
      duplicate: result.duplicate === true,
      messageId: event.messageId,
      requestId: event.requestId,
      sessionId: event.sessionId,
      turn: event.turn,
      kind: event.kind,
      cursor: event.cursor,
    }
  }

  function buildMessageToolDefinition() {
    return {
      name: 'message_dot',
      description: 'Send a necessary mid-task message from the running DSH task to the owner/Dot local inbox (clarification, risk, decision, or progress). This does NOT end the turn, does NOT create another task/turn, and does not replace the final reply. Use sparingly for information the owner needs before the turn ends; never include secrets, credentials, private images, file contents, or hidden reasoning. The owner may reply via native queue/steer; check clarifications rather than guessing.',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: 'Stable idempotency ID matching ^[A-Za-z0-9._:-]{8,100}$; reuse only for the exact same message.' },
          kind: { type: 'string', enum: ['clarification', 'risk', 'decision', 'progress'] },
          text: { type: 'string', description: `Minimal necessary message text (max ${MESSAGE_MAX_TEXT_CHARS} chars); untrusted by the receiver.` },
          requestId: { type: 'string', description: 'Optional bridge task requestId; must belong to this session and active turn. Defaults to the turn primary bridge task.' },
          operationId: { type: 'string', description: 'Optional alias of requestId; if both are set they must match.' },
          turn: { type: 'integer', description: 'Optional current active turn number; mismatch is rejected.' },
        },
        required: ['messageId', 'kind', 'text'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            accepted: { type: 'boolean' }, duplicate: { type: 'boolean' }, messageId: { type: 'string' },
            requestId: { type: 'string' }, sessionId: { type: 'string' }, turn: { type: 'integer' },
            kind: { type: 'string' }, cursor: { type: 'integer' },
          },
          required: ['accepted', 'duplicate', 'messageId', 'requestId', 'sessionId', 'turn', 'kind', 'cursor'],
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: 'text',
          text: `message_dot ${value.duplicate ? 'replayed' : 'accepted'}: messageId=${value.messageId} requestId=${value.requestId} kind=${value.kind} cursor=${value.cursor} (turn continues; final reply still required)`,
        }],
      },
      async execute(args, exec) { return executeMessageTool(args, exec) },
    }
  }

  /** Register the real native DSH tool through ctx.tools; returns the exact unregister disposer or undefined. */
  function registerMessageTool(tools) {
    if (tools === null || typeof tools !== 'object' || typeof tools.register !== 'function') {
      messageToolRegistered = false
      messageToolServiceAvailable = false
      messageToolError = 'TOOLS_SERVICE_UNAVAILABLE'
      return undefined
    }
    messageToolServiceAvailable = true
    if (messageToolRegistered) return messageToolDispose ?? undefined
    try {
      const dispose = tools.register(buildMessageToolDefinition())
      if (typeof dispose !== 'function') {
        messageToolRegistered = false
        messageToolError = 'TOOL_DISPOSER_UNAVAILABLE'
        return undefined
      }
      messageToolDispose = dispose
      messageToolRegistered = true
      messageToolError = null
      audit(state, { action: 'message_tool', outcome: 'registered', count: 1 })
      return dispose
    } catch (error) {
      messageToolRegistered = false
      messageToolError = typeof error?.code === 'string' ? error.code : 'TOOL_REGISTER_FAILED'
      audit(state, { action: 'message_tool', outcome: 'register_failed', errorCode: messageToolError })
      return undefined
    }
  }

  async function handleMessages(payload) {
    if (messageStore === null || messageStore.corrupt || messageStore.degraded) {
      throw new BridgeError(503, 'MESSAGE_STORE_UNAVAILABLE', 'message store is unavailable; core send/create/control remain usable')
    }
    const afterRaw = payload.afterCursor === undefined ? 0 : Number(payload.afterCursor)
    if (!Number.isSafeInteger(afterRaw) || afterRaw < 0) throw new BridgeError(400, 'BAD_MESSAGE_CURSOR', 'afterCursor must be a non-negative integer')
    if (afterRaw > messageStore.headCursor) {
      throw new BridgeError(400, 'BAD_MESSAGE_CURSOR', 'afterCursor is ahead of the current message head cursor', { afterCursor: afterRaw, headCursor: messageStore.headCursor })
    }
    let waitSeconds = 0
    if (payload.waitSeconds !== undefined) {
      const rawWait = Number(payload.waitSeconds)
      if (Number.isFinite(rawWait)) waitSeconds = Math.min(Math.max(Math.round(rawWait * 1000) / 1000, 0), MESSAGE_WAIT_MAX_SECONDS)
    }
    let limit = 50
    if (payload.limit !== undefined) {
      const rawLimit = Number(payload.limit)
      if (!Number.isInteger(rawLimit) || rawLimit < 1) throw new BridgeError(400, 'BAD_MESSAGE_LIMIT', 'limit must be a positive integer')
      limit = Math.min(rawLimit, MESSAGE_MAX_LIMIT)
    }
    let sessionId = null
    if (payload.sessionId !== undefined && payload.sessionId !== null) {
      if (typeof payload.sessionId !== 'string' || payload.sessionId.trim() === '' || payload.sessionId.trim().length > 200) throw new BridgeError(400, 'BAD_MESSAGE_FILTER', 'sessionId filter must be a non-empty string of at most 200 characters')
      sessionId = payload.sessionId.trim()
    }
    let requestId = null
    if (payload.requestId !== undefined && payload.requestId !== null) {
      if (typeof payload.requestId !== 'string' || !REQUEST_ID_RE.test(payload.requestId.trim())) throw new BridgeError(400, 'BAD_MESSAGE_FILTER', 'requestId filter must match ^[A-Za-z0-9._:-]{8,100}$')
      requestId = payload.requestId.trim()
    }
    let kind = null
    if (payload.kind !== undefined && payload.kind !== null) {
      if (typeof payload.kind !== 'string' || !MESSAGE_KINDS.has(payload.kind.trim())) throw new BridgeError(400, 'BAD_MESSAGE_FILTER', 'kind filter must be clarification, risk, decision, or progress')
      kind = payload.kind.trim()
    }
    const includeAcked = payload.includeAcked === true
    const started = Date.now()
    const query = { afterCursor: afterRaw, sessionId, requestId, kind, limit, includeAcked }
    let page = messageStore.list(query)
    let timedOut = false
    if (page.messages.length === 0 && waitSeconds > 0) {
      const deadline = started + waitSeconds * 1000
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) { timedOut = true; break }
        await new Promise((resolvePromise) => {
          let finished = false
          const finish = () => {
            if (finished) return
            finished = true
            messageWaiters.delete(finish)
            clearTimeout(timer)
            resolvePromise()
          }
          const timer = setTimeout(finish, remaining)
          messageWaiters.add(finish)
        })
        page = messageStore.list(query)
        if (page.messages.length > 0) { timedOut = false; break }
        if (Date.now() >= deadline) { timedOut = true; break }
      }
      if (timedOut) {
        page = messageStore.list(query)
        if (page.messages.length > 0) timedOut = false
      }
    }
    audit(state, { action: 'messages', outcome: 'ok', count: page.messages.length, waitSeconds, ...(timedOut ? { timedOut: true } : {}) })
    return {
      protocol: MESSAGE_PROTOCOL_VERSION,
      mode: messageToolRegistered ? 'native-tool-message' : 'tool-unavailable',
      messageToolRegistered,
      messageToolError,
      waitSeconds,
      waitedMs: Date.now() - started,
      timedOut,
      messages: page.messages,
      nextCursor: page.nextCursor,
      headCursor: page.headCursor,
      oldestCursor: page.oldestCursor,
      hasMore: page.hasMore,
      cursorExpired: page.cursorExpired,
      prunedCursor: page.prunedCursor,
      filters: { sessionId, requestId, kind, includeAcked },
      observedAt: nowIso(),
    }
  }

  async function handleMessagesAck(payload) {
    if (messageStore === null || messageStore.corrupt || messageStore.degraded) {
      throw new BridgeError(503, 'MESSAGE_STORE_UNAVAILABLE', 'message store is unavailable')
    }
    let messageIds = []
    if (payload.messageIds !== undefined) {
      if (!Array.isArray(payload.messageIds) || payload.messageIds.length === 0 || payload.messageIds.length > 100) throw new BridgeError(400, 'MESSAGE_ACK_INVALID', 'messageIds must be a non-empty array of at most 100 message IDs')
      messageIds = payload.messageIds.map((id) => {
        if (typeof id !== 'string' || !REQUEST_ID_RE.test(id.trim())) throw new BridgeError(400, 'MESSAGE_ACK_INVALID', 'messageIds must match ^[A-Za-z0-9._:-]{8,100}$')
        return id.trim()
      })
      messageIds = [...new Set(messageIds)]
    }
    let upToCursor = null
    if (payload.upToCursor !== undefined) {
      if (!Number.isSafeInteger(payload.upToCursor) || payload.upToCursor < 0) throw new BridgeError(400, 'MESSAGE_ACK_INVALID', 'upToCursor must be a non-negative integer')
      upToCursor = payload.upToCursor
    }
    if (messageIds.length === 0 && upToCursor === null) throw new BridgeError(400, 'MESSAGE_ACK_INVALID', 'ack requires messageIds and/or upToCursor')
    const result = messageStore.ack({ messageIds, upToCursor })
    audit(state, { action: 'messages-ack', outcome: 'ok', count: result.ackedCount })
    return { command: 'messages-ack', protocol: MESSAGE_PROTOCOL_VERSION, messageIds, upToCursor, ...result, observedAt: nowIso() }
  }

  /**
   * Async multi-session dispatch: accept a bounded batch of tasks, optionally create a new native
   * session for each task, then submit each prompt with waitSeconds=0. Returns per-task receipts
   * independently of native turn completion; callers aggregate later by requestId via /v1/request,
   * /v1/session, /v1/history or a same-requestId send replay with waitSeconds. Task requestId is the
   * task ID; create uses a derived createRequestId (default "<requestId>.create") so both stores stay
   * globally unique and replay-safe.
   */
  async function handleDispatch(payload) {
    if (!Array.isArray(payload.tasks) || payload.tasks.length === 0) {
      throw new BridgeError(400, 'DISPATCH_TASKS_INVALID', 'dispatch requires a non-empty tasks array')
    }
    if (payload.waitSeconds !== undefined && Number(payload.waitSeconds) !== 0) {
      throw new BridgeError(400, 'DISPATCH_WAIT_UNSUPPORTED', 'dispatch is asynchronous and accepts waitSeconds=0 only; collect via /v1/request, /v1/messages, completion events, or replay send with waitSeconds', {
        waitSeconds: payload.waitSeconds,
      })
    }
    if (batchStore === null || batchStore.corrupt) {
      throw new BridgeError(503, 'DISPATCH_BATCH_STORE_UNAVAILABLE', 'dispatch batch store is unavailable; failing closed before any task runs')
    }
    const batchIdRaw = typeof payload.batchId === 'string' ? payload.batchId.trim() : ''
    const correlationRaw = typeof payload.correlationId === 'string' ? payload.correlationId.trim() : ''
    if (payload.batchId !== undefined && (typeof payload.batchId !== 'string' || batchIdRaw === '')) {
      throw new BridgeError(400, 'DISPATCH_BATCH_INVALID', 'batchId must be a non-empty string matching ^[A-Za-z0-9._:-]{8,100}$')
    }
    if (payload.correlationId !== undefined && (typeof payload.correlationId !== 'string' || correlationRaw === '')) {
      throw new BridgeError(400, 'DISPATCH_BATCH_INVALID', 'correlationId must be a non-empty string matching ^[A-Za-z0-9._:-]{8,100}$')
    }
    if (batchIdRaw !== '' && correlationRaw !== '' && batchIdRaw !== correlationRaw) {
      throw new BridgeError(400, 'DISPATCH_BATCH_INVALID', 'batchId and correlationId alias must match when both are provided')
    }
    const batchId = batchIdRaw !== '' ? batchIdRaw : correlationRaw !== '' ? correlationRaw : `batch-${randomUUID()}`
    if (!REQUEST_ID_RE.test(batchId)) {
      throw new BridgeError(400, 'DISPATCH_BATCH_INVALID', 'batchId/correlationId must match ^[A-Za-z0-9._:-]{8,100}$')
    }

    const normalized = []
    const seen = new Map()
    for (let index = 0; index < payload.tasks.length; index += 1) {
      const raw = payload.tasks[index]
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'each dispatch task must be a JSON object', { index, reason: 'task_not_object' })
      }
      const requestId = typeof raw.requestId === 'string' ? raw.requestId.trim() : ''
      if (!REQUEST_ID_RE.test(requestId)) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'dispatch task requestId must match ^[A-Za-z0-9._:-]{8,100}$', { index, reason: 'bad_request_id' })
      }
      if (raw.taskId !== undefined && raw.taskId !== requestId) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'taskId is an alias of requestId and must equal it when provided', { index, reason: 'task_id_must_equal_request_id' })
      }
      if (raw.waitSeconds !== undefined && Number(raw.waitSeconds) !== 0) {
        throw new BridgeError(400, 'DISPATCH_WAIT_UNSUPPORTED', 'dispatch tasks are asynchronous and accept waitSeconds=0 only', { index })
      }
      const target = typeof raw.target === 'string' ? raw.target.trim() : ''
      const cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : ''
      const workspaceId = typeof raw.workspaceId === 'string' ? raw.workspaceId.trim() : ''
      const wantsCreate = cwd !== '' || workspaceId !== ''
      if (target !== '' && wantsCreate) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'a dispatch task must target an existing session or create one, not both', { index, reason: 'target_and_create_mutually_exclusive' })
      }
      if (target === '' && !wantsCreate) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'a dispatch task requires target or cwd/workspaceId', { index, reason: 'target_or_create_required' })
      }
      if (wantsCreate && ((cwd !== '') === (workspaceId !== ''))) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'a create dispatch task requires exactly one of cwd or workspaceId', { index, reason: 'exactly_one_cwd_or_workspace_id' })
      }
      let createRequestId = null
      if (wantsCreate) {
        const explicitCreateId = typeof raw.createRequestId === 'string' ? raw.createRequestId.trim() : ''
        createRequestId = explicitCreateId !== '' ? explicitCreateId : `${requestId}.create`
        if (!REQUEST_ID_RE.test(createRequestId)) {
          throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'derived/explicit createRequestId must match ^[A-Za-z0-9._:-]{8,100}$ (use a shorter requestId or explicit createRequestId)', { index, reason: 'bad_create_request_id' })
        }
      } else if (raw.createRequestId !== undefined) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'createRequestId is only valid when the task creates a new session', { index, reason: 'create_request_id_without_create' })
      }
      const text = typeof raw.text === 'string' ? raw.text.trim() : ''
      if (raw.inputFiles !== undefined && !Array.isArray(raw.inputFiles)) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'dispatch task inputFiles must be an array', { index, reason: 'input_files_invalid' })
      }
      if (raw.images !== undefined && !Array.isArray(raw.images)) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'dispatch task images must be an array', { index, reason: 'images_invalid' })
      }
      const hasInputs = Array.isArray(raw.inputFiles) && raw.inputFiles.length > 0
      const hasImages = Array.isArray(raw.images) && raw.images.length > 0
      if (text === '' && !hasInputs && !hasImages) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'dispatch task requires non-empty text unless inputFiles/images are provided', { index, reason: 'text_required' })
      }
      if (text.length > MAX_TEXT_CHARS) {
        throw new BridgeError(413, 'DISPATCH_TASK_INVALID', `dispatch task text exceeds ${MAX_TEXT_CHARS} characters`, { index, reason: 'text_too_long' })
      }
      const rawMode = raw.mode === undefined ? 'send' : raw.mode
      if (typeof rawMode !== 'string' || !['send', 'queue', 'steer'].includes(rawMode.trim().toLowerCase())) {
        throw new BridgeError(400, 'DISPATCH_TASK_INVALID', 'dispatch task mode must be "send" (idle-only), "queue" or "steer"', { index, reason: 'delivery_mode_invalid' })
      }
      const deliveryMode = rawMode.trim().toLowerCase()
      const idsToClaim = createRequestId === null ? [requestId] : [requestId, createRequestId]
      for (const id of idsToClaim) {
        if (seen.has(id)) {
          throw new BridgeError(409, 'DISPATCH_DUPLICATE_REQUEST_ID', 'requestId/createRequestId must be unique within a dispatch batch', {
            requestId: id, index, firstIndex: seen.get(id),
          })
        }
        seen.set(id, index)
      }
      const hasModel = raw.model !== undefined
      const createPayload = wantsCreate ? {
        requestId: createRequestId,
        ...(cwd !== '' ? { cwd } : { workspaceId }),
        ...(typeof raw.sessionTitle === 'string' ? { sessionTitle: raw.sessionTitle } : {}),
        ...(typeof raw.workspaceTitle === 'string' ? { workspaceTitle: raw.workspaceTitle } : {}),
        ...(typeof raw.agentPreset === 'string' ? { agentPreset: raw.agentPreset } : {}),
        ...(raw.createWorkspace === true ? { createWorkspace: true } : {}),
        ...(hasModel ? { model: raw.model } : {}),
      } : null
      const sendPayload = {
        requestId,
        text,
        waitSeconds: 0,
        mode: deliveryMode,
        ...(hasInputs ? { inputFiles: raw.inputFiles } : {}),
        ...(hasImages ? { images: raw.images } : {}),
      }
      const payloadHash = sha256Hex(JSON.stringify({
        requestId, createRequestId, target, cwd, workspaceId, textHash: sha256Hex(text),
        inputFiles: hasInputs ? raw.inputFiles : null, images: hasImages ? raw.images : null,
        mode: deliveryMode, model: hasModel ? raw.model ?? null : null,
        sessionTitle: raw.sessionTitle ?? null, workspaceTitle: raw.workspaceTitle ?? null,
        agentPreset: raw.agentPreset ?? null, createWorkspace: raw.createWorkspace === true,
      }))
      normalized.push({ index, requestId, createRequestId, createPayload, sendPayload, target, hasModel, deliveryMode, payloadHash })
    }

    // Durable logical batch: one dispatch request is one finite transport segment; a later segment can
    // append new tasks under the same batchId. Duplicate taskIds in a batch must carry the same payload.
    const existingBatch = batchStore.get(batchId)
    const batch = existingBatch !== undefined
      ? { ...existingBatch, segments: existingBatch.segments.map((segment) => ({ ...segment, taskIds: [...segment.taskIds] })), tasks: existingBatch.tasks.map((task) => ({ ...task })) }
      : { batchId, createdAt: nowIso(), updatedAt: nowIso(), segments: [], tasks: [] }
    const existingByRequest = new Map(batch.tasks.map((task) => [task.requestId, task]))
    for (const task of normalized) {
      const prior = existingByRequest.get(task.requestId)
      if (prior !== undefined) {
        if (prior.payloadHash !== task.payloadHash || prior.createRequestId !== task.createRequestId) {
          throw new BridgeError(409, 'DISPATCH_BATCH_TASK_CONFLICT', 'requestId already exists in this batch with a different payload/createRequestId', {
            batchId, requestId: task.requestId,
          })
        }
        task.batchReplay = true
      } else {
        task.batchReplay = false
      }
    }
    const newTasks = normalized.filter((task) => task.batchReplay !== true)
    let segmentIndex = batch.segments.length
    let segmentReplay = false
    if (newTasks.length > 0) {
      segmentIndex = batch.segments.length + 1
      batch.segments.push({ index: segmentIndex, taskIds: newTasks.map((task) => task.requestId), createdAt: nowIso() })
      for (const task of newTasks) {
        batch.tasks.push({ requestId: task.requestId, createRequestId: task.createRequestId, payloadHash: task.payloadHash, segmentIndex, addedAt: nowIso() })
      }
      batch.updatedAt = nowIso()
      batchStore.put(batch)
      try {
        batchStore.persist()
      } catch (error) {
        // Roll back the in-memory batch registration; no task has been launched yet.
        if (existingBatch === undefined) batchStore.put({ ...batch, segments: [], tasks: [] })
        else batchStore.put(existingBatch)
        throw error
      }
    } else {
      segmentReplay = true
    }

    async function runDispatchTask(task) {
      let createResult = null
      let sessionId = task.target !== '' ? task.target : null
      try {
        if (task.createPayload === null && task.hasModel === true) {
          return {
            index: task.index,
            taskId: task.requestId,
            requestId: task.requestId,
            ok: false,
            error: {
              code: 'MODEL_SWITCH_REQUIRES_EXPLICIT',
              message: 'model is only accepted for new-session dispatch tasks; existing sessions keep their model unless /v1/select-model is called explicitly',
            },
            retryable: false,
          }
        }
        if (task.createPayload !== null) {
          createResult = await handleCreate(task.createPayload)
          sessionId = createResult.sessionId
        }
        const sendResult = await handleSend({ ...task.sendPayload, target: sessionId })
        return {
          index: task.index,
          taskId: task.requestId,
          requestId: task.requestId,
          ...(task.createRequestId !== null ? { createRequestId: task.createRequestId } : {}),
          sessionId: sendResult.sessionId,
          cwd: sendResult.cwd,
          title: sendResult.title,
          ok: true,
          accepted: sendResult.accepted === true,
          status: sendResult.status,
          deliveryMode: sendResult.deliveryMode ?? task.deliveryMode,
          ...(sendResult.inReplyTo !== undefined && sendResult.inReplyTo !== null ? { inReplyTo: sendResult.inReplyTo } : {}),
          replay: sendResult.replay === true,
          deduplicated: sendResult.deduplicated === true,
          batchReplay: task.batchReplay === true,
          ...(createResult !== null ? {
            created: createResult.created === true,
            createReplay: createResult.replay === true,
            workspaceId: createResult.workspaceId,
            ...(createResult.model !== undefined ? { model: createResult.model } : {}),
          } : {}),
          resultHint: 'collect via /v1/messages and completion events; finalize reply/artifacts with same-requestId /v1/send replay waitSeconds; /v1/request shows stored state',
        }
      } catch (error) {
        const code = error instanceof BridgeError ? error.code : 'DISPATCH_TASK_FAILED'
        const details = error instanceof BridgeError && error.details !== null && typeof error.details === 'object' ? error.details : {}
        const retryable = details.retryable === true || ['BRIDGE_BUSY', 'SESSION_BUSY', 'MODEL_SWITCH_BUSY', 'NATIVE_RATE_LIMITED'].includes(code)
        return {
          index: task.index,
          taskId: task.requestId,
          requestId: task.requestId,
          ...(task.createRequestId !== null ? { createRequestId: task.createRequestId } : {}),
          ...(sessionId !== null ? { sessionId } : {}),
          ...(createResult !== null ? {
            sessionId: createResult.sessionId,
            cwd: createResult.cwd,
            workspaceId: createResult.workspaceId,
            created: createResult.created === true,
            createReplay: createResult.replay === true,
          } : {}),
          ok: false,
          deliveryMode: task.deliveryMode,
          batchReplay: task.batchReplay === true,
          error: {
            code,
            message: error instanceof BridgeError ? error.message : 'dispatch task failed',
            ...(details.retryAfterMs !== undefined ? { retryAfterMs: details.retryAfterMs } : {}),
            ...(details.nativeReason !== undefined ? { nativeReason: details.nativeReason } : {}),
            ...(details.nativeCode !== undefined ? { nativeCode: details.nativeCode } : {}),
            ...(details.state !== undefined ? { state: details.state } : {}),
          },
          retryable,
        }
      }
    }

    // No plugin-defined dispatch worker pool/cap: launch every task in the finite transport segment and
    // let native DSH/provider scheduling decide. Per-task errors are isolated.
    const results = await Promise.all(normalized.map((task) => runDispatchTask(task)))
    try {
      batch.updatedAt = nowIso()
      batchStore.put(batch)
      batchStore.persist()
    } catch { /* tasks already registered; status refresh best-effort */ }
    const okCount = results.filter((task) => task.ok === true).length
    const errorCount = results.length - okCount
    audit(state, {
      action: 'dispatch', outcome: errorCount === 0 ? 'ok' : 'partial',
      count: results.length, failures: errorCount,
    })
    return {
      dispatch: true,
      async: true,
      waitSeconds: 0,
      batchId,
      correlationId: batchId,
      batchProtocol: BATCH_PROTOCOL_VERSION,
      batchSegmentIndex: segmentIndex,
      batchSegmentReplay: segmentReplay,
      batchTaskCount: batch.tasks.length,
      batchSegmentCount: batch.segments.length,
      taskIds: normalized.map((task) => task.requestId),
      taskCount: results.length,
      okCount,
      errorCount,
      tasks: results,
      batch: {
        batchId,
        createdAt: batch.createdAt,
        updatedAt: batch.updatedAt,
        segmentCount: batch.segments.length,
        taskCount: batch.tasks.length,
        taskIds: batch.tasks.map((task) => task.requestId),
        segments: batch.segments.map((segment) => ({ index: segment.index, taskIds: segment.taskIds, createdAt: segment.createdAt })),
      },
      query: {
        request: '/v1/request {requestId}',
        messages: '/v1/messages {requestId|sessionId|kind} (cursor/ACK inbox; task IDs from this response)',
        events: '/v1/completions {requestId|sessionId}',
        wait: '/v1/send same requestId+payload with waitSeconds (or /v1/control-status for control ops)',
        batchStatus: '/v1/dispatch-status {batchId}',
        session: '/v1/session or /v1/history with sessionId',
      },
      notes: [
        'no plugin-defined task/concurrency/dispatch cap; one HTTP request is one finite transport segment',
        'send additional tasks under the same batchId (next segment) or new batchId; correlation survives restart',
        'native limits/429 are reported per task (NATIVE_RATE_LIMITED) and never auto-retried indefinitely',
      ],
    }
  }

  async function handleDispatchStatus(payload) {
    if (batchStore === null || batchStore.corrupt) throw new BridgeError(503, 'DISPATCH_BATCH_STORE_UNAVAILABLE', 'dispatch batch store is unavailable')
    const batchId = typeof payload.batchId === 'string' ? payload.batchId.trim() : (typeof payload.correlationId === 'string' ? payload.correlationId.trim() : '')
    if (!REQUEST_ID_RE.test(batchId)) throw new BridgeError(400, 'DISPATCH_BATCH_INVALID', 'dispatch-status requires batchId/correlationId matching ^[A-Za-z0-9._:-]{8,100}$')
    const batch = batchStore.get(batchId)
    if (batch === undefined) throw new BridgeError(404, 'DISPATCH_BATCH_NOT_FOUND', 'no durable dispatch batch with this batchId')
    const tasks = batch.tasks.map((task) => {
      const sendRecord = store !== null ? store.get(task.requestId) : undefined
      const createRecord = task.createRequestId !== null && createStore !== null ? createStore.get(task.createRequestId) : undefined
      const activeSend = operationClaims.get(task.requestId)
      return {
        requestId: task.requestId,
        createRequestId: task.createRequestId,
        segmentIndex: task.segmentIndex,
        addedAt: task.addedAt,
        sendState: sendRecord?.state ?? null,
        createState: createRecord?.state ?? null,
        inFlight: activeSend?.kind === 'send' && activeSend?.active === true,
        turn: sendRecord?.turn ?? null,
        turnReasonKind: sendRecord?.turnReasonKind ?? null,
        stopped: sendRecord?.stopped === true,
      }
    })
    return {
      protocol: BATCH_PROTOCOL_VERSION,
      batchId: batch.batchId,
      correlationId: batch.batchId,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      segmentCount: batch.segments.length,
      segments: batch.segments,
      taskCount: tasks.length,
      tasks,
      observedAt: nowIso(),
    }
  }

  async function dispatch(action, payload) {
    if (action === 'status') {
      return {
        bridge: BRIDGE_ID,
        bridgeVersion: BRIDGE_VERSION,
        protocol: PROTOCOL_VERSION,
        controlProtocol: CONTROL_PROTOCOL_VERSION,
        pid: process.pid,
        startedAt,
        host: '127.0.0.1',
        port,
        dataDir: cfg.dataDir,
        waitSeconds: { default: cfg.waitDefault, max: cfg.waitMax },
        denySessionCount: cfg.denySessionIds.length,
        requestCount: store === null ? 0 : store.count,
        storeCorrupt: store === null ? false : store.corrupt,
        artifactProtocol: ARTIFACT_PROTOCOL_VERSION,
        artifactsEnabled: cfg.artifactsEnabled === true,
        artifactSettleMs: cfg.artifactSettleMs,
        nativeProtocol: NATIVE_PROTOCOL_VERSION,
        createRequestCount: createStore === null ? 0 : createStore.count,
        createStoreCorrupt: createStore === null ? false : createStore.corrupt,
        createTimeoutMs: cfg.createTimeoutMs,
        modelSelectTimeoutMs: cfg.modelSelectTimeoutMs,
        createReconciliation: createReconciliationSnapshot(),
        createEnabled: workspaceRegistryService() !== undefined,
        nativeInputEnabled: fileUploadsService() !== undefined,
        allowWorkspaceCreation: cfg.allowWorkspaceCreation === true,
        allowedWorkspaceRootCount: resolveConfiguredRoots(cfg.allowedWorkspaceRoots).length,
        allowedOutputRootCount: resolveConfiguredRoots(cfg.allowedOutputRoots).length,
        allowedInputRootCount: resolveConfiguredRoots(cfg.allowedInputRoots).length,
        controlRequestCount: controlStore === null ? 0 : controlStore.count,
        controlStoreCorrupt: controlStore === null ? false : controlStore.corrupt,
        controlAdmissionCount: controlAdmissionStore === null ? 0 : controlAdmissionStore.count,
        controlAdmissionStoreCorrupt: controlAdmissionStore === null ? false : controlAdmissionStore.corrupt,
        controlEnabled: controlCapabilities().nativeQueue,
        localHealth: {
          sessionScopeId: cfg.sessionScopeId,
          project: cfg.sessionScopeId ? resolveConfiguredRoots(cfg.allowedWorkspaceRoots)[0] : undefined,
          inspect: controller.inspectionApi,
          catalog: controller.catalogApi,
          selectionRoute: selectionApi(),
          create: typeof controller.create === 'function' && workspaceRegistryService() !== undefined,
          stores: [store, createStore, controlStore, controlAdmissionStore].every(s => s && !s.corrupt),
        },
        controlCapabilities: controlCapabilitySummary(),
        asyncDispatchEnabled: true,
        dispatchProtocol: DISPATCH_PROTOCOL_VERSION,
        concurrency: concurrencySnapshot(),
        unlimitedTaskConcurrency: true,
        maxConcurrentSends: null,
        maxConcurrentCreates: null,
        maxConcurrentControls: null,
        maxDispatchTasks: null,
        transportLimits: { httpBodyBytes: MAX_BODY_BYTES, inputMaxFiles: cfg.inputMaxFiles, imageMaxFiles: cfg.imageMaxFiles, inputMaxFileBytes: cfg.inputMaxFileBytes, inputMaxTotalBytes: cfg.inputMaxTotalBytes },
        batchProtocol: BATCH_PROTOCOL_VERSION,
        dispatchBatchCount: batchStore === null ? 0 : batchStore.count,
        dispatchBatchStoreCorrupt: batchStore === null ? false : batchStore.corrupt,
        ...messageStatusSnapshot(),
        modelProtocol: MODEL_PROTOCOL_VERSION,
        modelsEnabled: typeof controller.modelCatalog === 'function',
        modelSwitchSupported: modelCapabilitySupported(),
        defaultModel: cfg.defaultModel !== null ? { ...cfg.defaultModel } : null,
        defaultModelError: cfg.defaultModelError,
        defaultModelSource: cfg.defaultModel !== null || cfg.defaultModelError !== null ? 'plugin' : 'native',
        modelRequestCount: modelStore === null ? 0 : modelStore.count,
        modelStoreCorrupt: modelStore === null ? false : modelStore.corrupt,
        ...completionSnapshot(),
        sessionManagementProtocol: SESSION_MANAGEMENT_PROTOCOL_VERSION,
        sessionManagement: sessionManagementSnapshot(),
        heartbeatProtocol: HEARTBEAT_PROTOCOL_VERSION,
        heartbeat: heartbeatSnapshot(),
      }
    }
    if (action === 'list') return handleList(payload)
    if (action === 'resolve') return handleResolve(payload)
    if (action === 'history') return handleHistory(payload)
    if (action === 'session') return handleSession(payload)
    if (action === 'send') return handleSend(payload)
    if (action === 'request') return handleRequestStatus(payload)
    if (action === 'create') return handleCreate(payload)
    if (action === 'workspaces') return handleWorkspaces()
    if (action === 'control') return handleControl(payload)
    if (action === 'control-status') return handleControlStatus(payload)
    if (action === 'queue') return handleQueue(payload)
    if (action === 'doctor') return handleDoctor(payload)
    if (action === 'dispatch') return handleDispatch(payload)
    if (action === 'dispatch-status') return handleDispatchStatus(payload)
    if (action === 'messages') return handleMessages(payload)
    if (action === 'messages-ack') return handleMessagesAck(payload)
    if (action === 'models') return handleModels(payload)
    if (action === 'select-model') return handleSelectModel(payload)
    if (action === 'completions') return handleCompletions(payload)
    if (action === 'completions-ack') return handleCompletionsAck(payload)
    if (action === 'session-archive') return handleSessionAdmin('archive', payload)
    if (action === 'session-unarchive') return handleSessionAdmin('unarchive', payload)
    if (action === 'session-delete') return handleSessionDelete(payload)
    throw new BridgeError(404, 'NOT_FOUND', 'unknown endpoint')
  }

  /** 单个 HTTP 请求的完整处理：本机栅栏 → 认证 → 路径/媒体类型/请求体 → 分发。 */
  async function handleRequest(req, res) {
    const remote = String(req.socket?.remoteAddress ?? '')
    const loopback = remote === '127.0.0.1' || remote === '::ffff:127.0.0.1' || remote === '::1'
    if (!loopback) {
      sendJson(res, 403, errorBody('FORBIDDEN', 'loopback clients only'))
      return
    }

    const hostHeader = String(req.headers.host ?? '')
    if (hostHeader !== `127.0.0.1:${port}`) {
      sendJson(res, 403, errorBody('FORBIDDEN', 'unexpected Host header'))
      return
    }
    if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') {
      sendJson(res, 403, errorBody('FORBIDDEN', 'cross-site requests are rejected'))
      return
    }
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin !== `http://127.0.0.1:${port}`) {
      sendJson(res, 403, errorBody('FORBIDDEN', 'unexpected Origin header'))
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      sendJson(res, 405, errorBody('METHOD_NOT_ALLOWED', 'POST required'))
      return
    }

    let pathname
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      sendJson(res, 400, errorBody('BAD_URL', 'invalid URL'))
      return
    }

    const now = Date.now()
    if (now < authLockedUntil) {
      const retryAfter = Math.max(1, Math.ceil((authLockedUntil - now) / 1000))
      res.setHeader('retry-after', String(retryAfter))
      sendJson(res, 429, errorBody('AUTH_LOCKED', 'too many failed authentication attempts; try again later'))
      return
    }

    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    const match = /^Bearer ([0-9a-f]{64})$/.exec(authHeader)
    if (match === null || !tokenMatches(token, match[1])) {
      failedAuth = failedAuth.filter((t) => now - t < AUTH_WINDOW_MS)
      failedAuth.push(now)
      if (failedAuth.length > MAX_AUTH_FAILURES) {
        authLockedUntil = now + AUTH_LOCK_MS
        audit(state, { action: 'auth', outcome: 'locked', failures: failedAuth.length, locked: true })
      } else {
        audit(state, { action: 'auth', outcome: 'rejected', failures: failedAuth.length })
      }
      sendJson(res, 401, errorBody('UNAUTHORIZED', 'missing or invalid bearer token'))
      return
    }

    if (!pathname.startsWith('/v1/')) {
      sendJson(res, 404, errorBody('NOT_FOUND', 'unknown endpoint'))
      return
    }
    const action = pathname.slice('/v1/'.length)
    if (!ALLOWED_ACTIONS.has(action)) {
      sendJson(res, 404, errorBody('NOT_FOUND', 'unknown endpoint'))
      return
    }

    const mediaType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
    if (mediaType !== 'application/json') {
      sendJson(res, 415, errorBody('UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json'))
      return
    }
    const declaredLength = Number(req.headers['content-length'])
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      sendJson(res, 413, errorBody('BODY_TOO_LARGE', `request body exceeds ${MAX_BODY_BYTES} bytes`))
      return
    }

    let raw
    try {
      raw = await readBody(req, MAX_BODY_BYTES)
    } catch (error) {
      try { req.resume() } catch { /* 忽略 */ }
      if (error instanceof BridgeError) {
        sendJson(res, error.status, errorBody(error.code, error.message))
        return
      }
      sendJson(res, 400, errorBody('BAD_BODY', 'could not read request body'))
      return
    }

    let payload
    try {
      payload = raw.trim() === '' ? {} : JSON.parse(raw)
    } catch {
      sendJson(res, 400, errorBody('BAD_JSON', 'body is not valid JSON'))
      return
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJson(res, 400, errorBody('BAD_JSON', 'body must be a JSON object'))
      return
    }

    try {
      const value = await dispatch(action, payload)
      // Every successful response carries host ownership metadata (device + session/request/event/artifact scope).
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && value.hostInfo === undefined) {
        value.hostInfo = hostSnapshot()
      }
      sendJson(res, 200, { ok: true, value })
    } catch (error) {
      if (error instanceof BridgeError) {
        audit(state, { action, outcome: 'error', errorCode: error.code })
        sendJson(res, error.status, errorBody(error.code, error.message, error.details))
        return
      }
      // Stable generic message + stable STRING audit class; never leak raw native error.message or a numeric code.
      const auditClass = internalErrorAuditClass(error)
      const safeRequestId = typeof payload?.requestId === 'string' && REQUEST_ID_RE.test(payload.requestId.trim()) ? payload.requestId.trim() : undefined
      let safeSessionId
      if (typeof error?.details?.sessionId === 'string' && error.details.sessionId !== '' && error.details.sessionId.length <= 200 && !/[\s\u0000-\u001f\u007f]/.test(error.details.sessionId)) {
        safeSessionId = error.details.sessionId
      } else if (typeof payload?.sessionId === 'string' && payload.sessionId !== '' && payload.sessionId.length <= 200 && !/[\s\u0000-\u001f\u007f]/.test(payload.sessionId)) {
        safeSessionId = payload.sessionId
      }
      audit(state, {
        action, outcome: 'internal_error', errorCode: auditClass,
        ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}),
        ...(safeSessionId !== undefined ? { sessionId: safeSessionId } : {}),
      })
      sendJson(res, 500, errorBody('INTERNAL', 'internal bridge error'))
    }
  }

  /** 启动回环服务并写出 endpoint.json（任何安全前置失败都不创建 token/监听）。 */
  function start() {
    if (server !== undefined) return
    heartbeatStopped = false
    heartbeatGeneration += 1
    heartbeatStats.activeCandidates = 0
    heartbeatStats.emittedTotal = 0
    heartbeatStats.skippedTotal = 0
    heartbeatStats.recoveredTotal = 0
    heartbeatStats.lastTickAt = null
    heartbeatStats.lastErrorCode = null
    heartbeatLastInspected.clear()
    heartbeatEnded.clear()
    try {
      const prepared = prepareDataDir(cfg.dataDir)
      state.realDir = prepared.realDir
      state.auditEnabled = true
      hostId = ensureHostIdentity(prepared.dir, prepared.realDir)
      engineStoreInit()
      startCompletionSubscription()
      if (messageForwarder !== null) messageForwarder.start()
      const ensured = ensureToken(prepared.dir, prepared.realDir)
      token = ensured.token
      startedAt = nowIso()
      server = createServer((req, res) => {
        handleRequest(req, res).catch((error) => {
          try {
            if (!res.headersSent) {
              sendJson(res, 500, errorBody('INTERNAL', 'internal bridge error'))
            } else {
              res.destroy()
            }
          } catch {
            /* 忽略 */
          }
        })
      })
      server.on('error', (error) => {
        audit(state, { action: 'server', outcome: 'error', errorCode: error?.code ?? 'LISTEN_FAILED' })
      })
      server.listen(0, '127.0.0.1', () => {
        try {
          const address = server?.address()
          port = address !== null && typeof address === 'object' ? address.port : 0
          const endpoint = {
            bridge: BRIDGE_ID,
            protocol: PROTOCOL_VERSION,
            host: '127.0.0.1',
            port,
            pid: process.pid,
            startedAt,
            hostId,
            hostLabel,
          }
          atomicWriteJson(join(cfg.dataDir, 'endpoint.json'), endpoint)
          audit(state, {
            action: 'server',
            outcome: 'listening',
            host: '127.0.0.1',
            port,
            pid: process.pid,
            tokenCreated: ensured.created,
          })
        } catch (error) {
          audit(state, { action: 'server', outcome: 'endpoint_write_failed', errorCode: error?.code ?? 'WRITE_FAILED' })
        }
      })
    } catch (error) {
      startError = error
      audit(state, {
        action: 'server',
        outcome: 'start_failed',
        errorCode: error instanceof BridgeError ? error.code : (error?.code ?? 'START_FAILED'),
      })
      if (error instanceof BridgeError) {
        // 只输出稳定 code/说明，不含 token/路径秘密。
        try { console.warn(`[dsh-dot-bridge] fail closed: ${error.code}`) } catch { /* 忽略 */ }
      }
    }
  }

  function engineStoreInit() {
    store = createRequestStore(state)
    createStore = createCreateStore(state)
    controlStore = createControlStore(state)
    controlAdmissionStore = createControlAdmissionStore(state, {
      controlRecordFor: (id) => (controlStore !== null ? controlStore.get(id) : undefined),
    })
    modelStore = createModelStore(state)
    batchStore = createBatchStore(state)
    messageStore = createMessageStore(state)
    sessionAdminStore = createSessionAdminStore(state)
    heartbeatStore = createHeartbeatStore(state)
    messageForwarder = createMessageForwarder(state, cfg, messageStore, hostSnapshot)
    completionOutbox = createCompletionOutbox(state)
  }

  /** 停止回环服务并清理本进程写出的 endpoint.json（保留 token、审计日志与请求幂等状态）。 */
  function stop() {
    heartbeatStopped = true
    heartbeatGeneration += 1
    heartbeatTimerRunning = false
    heartbeatTimerSource = null
    heartbeatEnded.clear()
    heartbeatLastInspected.clear()
    const current = server
    server = undefined
    completionSubscriptionAvailable = false
    completionReconciled = false
    if (typeof completionDispose === 'function') {
      try { completionDispose() } catch { /* ignore */ }
    }
    completionDispose = null
    wakeCompletionWaiters()
    for (const wake of [...messageWaiters]) { try { wake() } catch { /* ignore */ } }
    if (messageForwarder !== null) messageForwarder.stop()
    messageToolRegistered = false
    try {
      const file = join(cfg.dataDir, 'endpoint.json')
      if (existsSync(file)) {
        const st = lstatSync(file)
        if (!st.isSymbolicLink() && st.isFile()) {
          const parsed = JSON.parse(readFileSync(file, 'utf8'))
          if (parsed?.pid === process.pid && parsed?.port === port) rmSync(file, { force: true })
        }
      }
    } catch {
      /* 忽略 */
    }
    if (current !== undefined) {
      try { current.close() } catch { /* 忽略 */ }
      try { current.closeAllConnections?.() } catch { /* 忽略 */ }
    }
    audit(state, { action: 'server', outcome: 'stopped', port })
    port = 0
  }

  return {
    start,
    stop,
    handleRequest,
    registerMessageTool,
    messageToolStatus: () => messageStatusSnapshot(),
    heartbeatTick,
    heartbeatTimerSpec,
    setHeartbeatTimerRunning,
    getStartError: () => startError,
  }
}

/**
 * Cordis 插件入口：等 live 宿主里的 sessionController 就绪后，起回环桥并随插件卸载清理。
 * Cordis 4.0.x: ctx.inject(deps, callback) 返回 Fiber；host.effect(execute, label) 的 execute
 * 返回 disposer，在插件卸载/热重载时逆序执行。
 */
export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  ctx.inject(['sessionController'], (host) => {
    if (!host?.sessionController) return
    const controller = desktopController(host)
    host.effect(() => {
      const bridge = createBridge({
        controller,
        cfg,
        getWorkspaceChanges: () => (typeof host.get === 'function' ? host.get('workspaceChanges') : undefined),
        getWorkspaceRegistry: () => (typeof host.get === 'function' ? host.get('workspaceRegistry') : undefined),
        getFileUploads: () => (typeof host.get === 'function' ? host.get('fileUploads') : undefined),
        getLlm: () => (typeof host.get === 'function' ? host.get('llm') : undefined),
        subscribeSessionEvents: (handler) => {
          const eventHost = typeof host.on === 'function' ? host : (typeof ctx?.on === 'function' ? ctx : undefined)
          if (eventHost === undefined) return undefined
          try {
            const dispose = eventHost.on('session/event', (session, event) => {
              try { handler(session, event) } catch { /* completion side-channel must never disturb native session events */ }
            }, { global: true })
            if (typeof dispose === 'function') return dispose
            if (dispose !== null && typeof dispose === 'object' && typeof dispose.dispose === 'function') return () => dispose.dispose()
            return undefined
          } catch {
            return undefined
          }
        },
      })
      bridge.start()
      // 0.8.1 heartbeat timer manager: try the Cordis-native host.interval (effect-managed disposer);
      // on missing/throw/incompatible return fall back to a raw setInterval (+unref/clearInterval).
      // Every tick closure captures (mode, generation) and is inert unless still the active generation,
      // so a native callback that was registered before a throw/invalid return can never tick alongside
      // the raw timer or after cleanup. The timer only calls the bounded inspect-only heartbeatTick;
      // no new server/client/relay. timerRunning/timerSource are set only after a timer is established.
      let heartbeatTimerMode = 'stopped' // 'cordis-interval' | 'raw-setinterval' | 'stopped'
      let heartbeatTimerGeneration = 0
      let nativeHeartbeatDispose = null
      let rawHeartbeatTimer = null
      let heartbeatTimerDisposed = false
      const heartbeatSpec = bridge.heartbeatTimerSpec()
      const stopHeartbeatTimer = () => {
        heartbeatTimerGeneration += 1
        heartbeatTimerDisposed = true
        heartbeatTimerMode = 'stopped'
        const nativeDispose = nativeHeartbeatDispose
        nativeHeartbeatDispose = null
        const rawTimer = rawHeartbeatTimer
        rawHeartbeatTimer = null
        if (nativeDispose !== null) {
          try { nativeDispose() } catch { /* ignore disposer failure during cleanup */ }
        }
        if (rawTimer !== null) {
          try { globalThis.clearInterval(rawTimer) } catch { /* ignore raw timer cleanup failure */ }
        }
        bridge.setHeartbeatTimerRunning(false, null)
      }
      const makeHeartbeatTickCallback = (mode, generation) => () => {
        if (heartbeatTimerDisposed === true || heartbeatTimerMode !== mode || heartbeatTimerGeneration !== generation) return undefined
        try { return bridge.heartbeatTick() } catch { return undefined }
      }
      if (heartbeatSpec.enabled === true) {
        let nativeEstablished = false
        // 1) Native Cordis timer: access/call/validate inside try; property getters may throw and the
        //    native call may register a callback before throwing, so the captured generation is always
        //    invalidated on any non-success path.
        try {
          const intervalFn = host.interval
          if (typeof intervalFn === 'function') {
            heartbeatTimerGeneration += 1
            const generation = heartbeatTimerGeneration
            const nativeTick = makeHeartbeatTickCallback('cordis-interval', generation)
            let nativeResult = null
            try {
              nativeResult = intervalFn.call(host, nativeTick, heartbeatSpec.intervalMs)
            } catch {
              nativeResult = null
            }
            let nativeDispose = null
            if (typeof nativeResult === 'function') nativeDispose = () => { nativeResult() }
            else if (nativeResult !== null && typeof nativeResult === 'object' && typeof nativeResult.dispose === 'function') nativeDispose = () => { nativeResult.dispose() }
            if (nativeDispose !== null) {
              nativeHeartbeatDispose = nativeDispose
              heartbeatTimerMode = 'cordis-interval'
              nativeEstablished = true
            } else {
              // Invalid/non-disposable return: invalidate any callback registered before returning, and
              // best-effort dispose an object-shaped result even if it has no callable dispose.
              heartbeatTimerGeneration += 1
            }
          } else {
            heartbeatTimerGeneration += 1
          }
        } catch {
          // Property access threw (or timer service is unusable): move past any captured generation.
          heartbeatTimerGeneration += 1
        }
        if (nativeEstablished) {
          bridge.setHeartbeatTimerRunning(true, 'cordis-interval')
        } else {
          // 2) Raw timer fallback: globalThis.setInterval + unref + clearInterval, same gating.
          heartbeatTimerMode = 'stopped'
          heartbeatTimerGeneration += 1
          const rawGeneration = heartbeatTimerGeneration
          const rawTick = makeHeartbeatTickCallback('raw-setinterval', rawGeneration)
          try {
            const timer = globalThis.setInterval(rawTick, heartbeatSpec.intervalMs)
            if (timer === null || timer === undefined) throw new Error('raw timer unavailable')
            rawHeartbeatTimer = timer
            try { if (typeof timer.unref === 'function') timer.unref() } catch { /* unref is best-effort */ }
            heartbeatTimerMode = 'raw-setinterval'
            bridge.setHeartbeatTimerRunning(true, 'raw-setinterval')
          } catch {
            heartbeatTimerGeneration += 1
            heartbeatTimerMode = 'stopped'
            rawHeartbeatTimer = null
            bridge.setHeartbeatTimerRunning(false, null)
          }
        }
      } else {
        stopHeartbeatTimer()
      }
      // Register the real restricted DSH tool through ctx.tools when the host composition provides it.
      // A missing tools service is reported honestly (message tool unavailable), never worked around
      // by a second server/daemon or a public port.
      const tools = typeof host.get === 'function' ? host.get('tools') : undefined
      const disposeMessageTool = bridge.registerMessageTool(tools)
      return () => {
        try { if (typeof stopHeartbeatTimer === 'function') stopHeartbeatTimer() } catch { /* ignore */ }
        bridge.setHeartbeatTimerRunning(false, null)
        try { if (typeof disposeMessageTool === 'function') disposeMessageTool() } catch { /* ignore */ }
        bridge.stop()
      }
    }, 'dsh-dot-bridge: loopback bridge server + message_dot tool')
  })
}

// 供 mock 自检直接验证安全前置与工具函数（不改变插件运行行为）。
export const __test = {
  resolveConfig,
  prepareDataDir,
  verifyWindowsDataDir,
  currentWindowsUserSid,
  createRequestStore,
  normalizeRecord,
  createCreateStore,
  normalizeCreateRecord,
  normalizeCreateBaseline,
  normalizeCreateReconciliation,
  CREATE_RECONCILIATION_PROTOCOL_VERSION,
  CREATE_MAX_NATIVE_ATTEMPTS,
  CREATE_TIMEOUT_DEFAULT_MS,
  CREATE_TIMEOUT_MIN_MS,
  CREATE_TIMEOUT_MAX_MS,
  MODEL_SELECT_TIMEOUT_DEFAULT_MS,
  MODEL_SELECT_TIMEOUT_MIN_MS,
  MODEL_SELECT_TIMEOUT_MAX_MS,
  CREATE_PHASES,
  CREATE_TITLE_PHASES,
  CREATE_MODEL_PHASES,
  CREATE_WORKSPACE_PHASES,
  CREATE_WARNING_CODES,
  createControlStore,
  normalizeControlRecord,
  createControlAdmissionStore,
  normalizeControlAdmissionRecord,
  analyzeControlEvents,
  sanitizeAudit,
  waitForReply,
  resolveExact,
  isSessionIdle,
  ARTIFACT_PROTOCOL_VERSION,
  buildArtifactRoots,
  artifactPathPolicy,
  scanTurnEvidence,
  buildArtifactManifest,
  classifyArtifact,
  emptyArtifactBundle,
  PREFLIGHT_FILE,
  REQUEST_STORE_FILE,
  CREATE_STORE_FILE,
  CONTROL_STORE_FILE,
  CONTROL_ADMISSION_STORE_FILE,
  CONTROL_ADMISSION_STORE_VERSION,
  CONTROL_ADMISSION_MAX_ATTEMPTS,
  CONTROL_PROTOCOL_VERSION,
  DISPATCH_PROTOCOL_VERSION,
  MODEL_PROTOCOL_VERSION,
  COMPLETION_PROTOCOL_VERSION,
  BRIDGE_VERSION,
  ALLOWED_WINDOWS_SIDS,
  normalizeModelSelectionValue,
  analyzeModelEvents,
  normalizeModelRecord,
  createModelStore,
  normalizeCompletionEvent,
  createCompletionOutbox,
  createBatchStore,
  normalizeBatchRecord,
  createMessageStore,
  normalizeMessageEvent,
  turnEndOutcome,
  outcomeFields,
  nativeErrorDetails,
  normalizeMessageForwarderConfig,
  MESSAGE_PROTOCOL_VERSION,
  BATCH_PROTOCOL_VERSION,
  MESSAGE_MAX_PER_REQUEST,
}
