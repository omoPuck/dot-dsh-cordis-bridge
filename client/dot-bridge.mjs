#!/usr/bin/env node
/**
 * dot-bridge — Dot 的本地执行器 → 正在运行的桌面 DSH 宿主的窄桥客户端。
 *
 * 只做一件事：通过 127.0.0.1 + Bearer token 调用桌面 DSH 宿主内 dsh-dot-bridge 插件暴露的
 * /v1/{status,list,resolve,send,history,session,request,create,workspaces,control,control-status,queue,doctor,dispatch,models,select-model,completions,completions-ack,session-archive,session-unarchive}，
 * 解析端点文件与同用户 token 文件。
 *
 * 0.7 会话管理：archive/unarchive 是「可逆优先」的会话归档操作（必须显式完整 sessionId + owner 授权身份 +
 * 可选 expected title/cwd 校验；运行中的会话由桥拒绝，绝不为了归档 stop/abort 活动 turn）。
 * `delete` 在本版本不可用：DSH 没有原生 session-delete API，桥绝不删除会话文件；客户端对 delete 直接
 * 明确拒绝（SESSION_DELETE_UNSUPPORTED），不会调用桥或文件系统，也不提供「看起来可用」的删除。
 * 桥 API 契约/错误码见 skill/dsh-dot-bridge/references/CLI-PROTOCOL.md 与 docs/SESSION-MANAGEMENT.md。
 *
 * 安全约束：
 *   - 只连 127.0.0.1；不读取 DSH 的 /api cookie、不读 .credentials.yaml、不导出任何凭据。
 *   - token 只从桥自己的规范路径读取：<bridge data dir>/token（由本客户端的 DSH_HOME /
 *     DSH_DOT_BRIDGE_DIR 计算，绝不采用 endpoint.json 里给出的任意 tokenFile 路径）。
 *   - 端点文件与 token 文件都必须是数据目录内的常规文件，且不能是 symlink/reparse 逃逸。
 *   - token 只进内存与 Authorization 头，绝不打印/写日志/放命令行。
 *   - 目标只允许精确标题或完整 sessionId（由服务端强制，客户端不做模糊匹配）。
 *   - 零第三方依赖，只用 Node 内置模块。
 *
 * 退出码：0 成功；1 用法/本地配置/传输错误；2 桥返回语义错误（含 TARGET_NOT_FOUND / AMBIGUOUS_TARGET /
 * TARGET_DENIED / UNAUTHORIZED / REQUEST_ID_CONFLICT / REQUEST_UNCERTAIN 等）；3 send 已受理
 * 但未得到可验证的 completed（timeout / correlation_conflict）。
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const BRIDGE_ID = 'dsh-dot-bridge'
/** 数据目录名（注意：是 dot-dsh-bridge，不是插件名 dsh-dot-bridge；必须与插件/脚本一致）。 */
const DATA_DIR = 'dot-dsh-bridge'
const DEFAULT_WAIT_SECONDS = 120
const CLIENT_VERSION = 5
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

class CliError extends Error {
  constructor(code, message, details, options = {}) {
    super(message)
    this.name = 'CliError'
    this.code = code
    this.details = details
    this.exitCode = options.exitCode ?? 1
    this.httpStatus = options.httpStatus
  }
}

function emit(command, value) {
  console.log(JSON.stringify({ ok: true, command, clientVersion: CLIENT_VERSION, ...value }, null, 2))
}

function emitError(command, error) {
  const out = {
    ok: false,
    command,
    clientVersion: CLIENT_VERSION,
    error: { code: error.code ?? 'UNKNOWN', message: error.message ?? String(error) },
  }
  if (error.details !== undefined) out.error.details = error.details
  if (error.httpStatus !== undefined) out.error.httpStatus = error.httpStatus
  console.log(JSON.stringify(out, null, 2))
}

/** 默认桥数据目录：与插件一致（DSH_DOT_BRIDGE_DIR > DSH_HOME/data/dot-dsh-bridge）。 */
function defaultBridgeDir() {
  const envDir = process.env.DSH_DOT_BRIDGE_DIR
  if (typeof envDir === 'string' && envDir.trim() !== '') return envDir.trim()
  const envHome = process.env.DSH_HOME
  const dshHome = typeof envHome === 'string' && envHome.trim() !== '' ? envHome.trim() : join(homedir(), '.dsh')
  return join(dshHome, 'data', DATA_DIR)
}

function hostsRegistryFile() {
  const envFile = process.env.DSH_DOT_HOSTS_FILE
  if (typeof envFile === 'string' && envFile.trim() !== '') return resolve(envFile.trim())
  const envHome = process.env.DSH_HOME
  const dshHome = typeof envHome === 'string' && envHome.trim() !== '' ? envHome.trim() : join(homedir(), '.dsh')
  return join(dshHome, 'data', 'dot-dsh-bridge-hosts.json')
}

/**
 * Local multi-host routing registry (owner-authored, local-only; no network discovery, no device IDs):
 *   { "hosts": [ { "alias": "office-pc", "dataDir": "<bridge data dir on this computer>", "hostId": "optional pin" } ] }
 * "device" selection means selecting WHICH connected computer/executor runs this client; cloud Dot cannot
 * directly reach another machine's 127.0.0.1. No session/files are copied or migrated between hosts.
 */
function loadHostRegistry() {
  const file = hostsRegistryFile()
  const empty = { file: null, entries: [], configuredFile: file }
  if (!existsSync(file)) return empty
  let st
  try { st = lstatSync(file) } catch { throw new CliError('HOSTS_INVALID', 'cannot inspect local hosts registry file') }
  if (st.isSymbolicLink() || !st.isFile()) throw new CliError('HOSTS_INVALID', 'local hosts registry must be a regular file (not a symlink/reparse point)')
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { throw new CliError('HOSTS_INVALID', 'local hosts registry is not valid JSON') }
  const rawHosts = Array.isArray(parsed) ? parsed : parsed?.hosts
  if (!Array.isArray(rawHosts)) throw new CliError('HOSTS_INVALID', 'local hosts registry must contain a "hosts" array')
  const entries = []
  const seen = new Set()
  for (const raw of rawHosts) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new CliError('HOSTS_INVALID', 'each local host entry must be an object')
    const alias = typeof raw.alias === 'string' ? raw.alias.trim().toLowerCase() : ''
    if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(alias)) throw new CliError('HOSTS_INVALID', 'host alias must match ^[a-z0-9][a-z0-9._-]{0,39}$')
    if (alias === 'local') throw new CliError('HOSTS_INVALID', '"local" is reserved for the default bridge data dir; choose another alias')
    if (seen.has(alias)) throw new CliError('HOSTS_INVALID', `duplicate host alias: ${alias}`)
    if (typeof raw.dataDir !== 'string' || raw.dataDir.trim() === '') throw new CliError('HOSTS_INVALID', `host ${alias} requires dataDir`)
    const pinnedHostId = typeof raw.hostId === 'string' && raw.hostId.trim() !== '' ? raw.hostId.trim() : null
    if (pinnedHostId !== null && !/^host-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(pinnedHostId)) throw new CliError('HOSTS_INVALID', `host ${alias} has an invalid pinned hostId`)
    seen.add(alias)
    entries.push({ alias, dataDir: resolve(raw.dataDir.trim()), pinnedHostId, source: 'registry' })
  }
  return { file, entries, configuredFile: file }
}

function hostEntries() {
  const registry = loadHostRegistry()
  return {
    ...registry,
    entries: [{ alias: 'local', dataDir: defaultBridgeDir(), pinnedHostId: null, source: 'default' }, ...registry.entries],
  }
}

function resolveHostSelection(flags) {
  if (flags.host === undefined) return { alias: 'local', dataDir: defaultBridgeDir(), pinnedHostId: null, source: 'default' }
  if (typeof flags.host !== 'string' || flags.host.trim() === '') throw new CliError('BAD_USAGE', '--host requires a local host alias (list aliases with: hosts)')
  const alias = flags.host.trim().toLowerCase()
  const { entries } = hostEntries()
  const entry = entries.find((item) => item.alias === alias)
  if (entry === undefined) {
    throw new CliError('HOST_NOT_FOUND', 'no local bridge host alias with this name; run "hosts" to list local aliases (this is explicit local routing, not network discovery)', {
      hostAlias: alias, availableAliases: entries.map((item) => item.alias),
    })
  }
  return entry
}

function normalizeForCompare(p) {
  const normalized = resolve(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function samePath(a, b) {
  return normalizeForCompare(a) === normalizeForCompare(b)
}

function parseArgs(argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2)
      let value
      if (eq > 2) {
        value = arg.slice(eq + 1)
      } else {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          value = next
          i += 1
        } else {
          value = true
        }
      }
      // --image is repeatable and preserves request order (multi-image native content).
      if (key === 'image') {
        if (!Array.isArray(flags.image)) flags.image = []
        flags.image.push(value)
      } else {
        flags[key] = value
      }
    } else {
      positional.push(arg)
    }
  }
  return { flags, positional }
}

/** 校验数据目录本身不是 symlink/reparse，并返回其真实路径。 */
function assertSafeBridgeDir(bridgeDir) {
  const dir = resolve(bridgeDir)
  if (!existsSync(dir)) {
    throw new CliError('BRIDGE_NOT_ACTIVE', `bridge data directory not found: ${dir}`)
  }
  let st
  try {
    st = lstatSync(dir)
  } catch {
    throw new CliError('BRIDGE_NOT_ACTIVE', `cannot inspect bridge data directory: ${dir}`)
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError('BRIDGE_DIR_UNSAFE', 'bridge data directory must be a real directory (not a symlink/reparse point)', { bridgeDir: dir })
  }
  let realDir
  try {
    realDir = realpathSync(dir)
  } catch {
    throw new CliError('BRIDGE_DIR_UNSAFE', 'cannot resolve bridge data directory real path', { bridgeDir: dir })
  }
  if (!samePath(realDir, dir)) {
    throw new CliError('BRIDGE_DIR_UNSAFE', 'bridge data directory resolves through a symlink/reparse point', { bridgeDir: dir })
  }
  return { dir, realDir }
}

/** 只允许读取规范数据目录内的常规文件，拒绝 symlink/reparse 逃逸。 */
function assertSafeBridgeFile(file, realDir, label) {
  const target = resolve(file)
  if (!existsSync(target)) {
    throw new CliError(
      label === 'token' ? 'TOKEN_MISSING' : 'BRIDGE_NOT_ACTIVE',
      `bridge ${label} file not found: ${target}`,
    )
  }
  let st
  try {
    st = lstatSync(target)
  } catch {
    throw new CliError('ENDPOINT_INVALID', `cannot inspect bridge ${label} file: ${target}`)
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new CliError('UNSAFE_BRIDGE_FILE', `bridge ${label} file must be a regular file (not a symlink/reparse point)`, { file: target })
  }
  let realFile
  try {
    realFile = realpathSync(target)
  } catch {
    throw new CliError('UNSAFE_BRIDGE_FILE', `cannot resolve bridge ${label} file real path`, { file: target })
  }
  if (!samePath(dirname(realFile), realDir)) {
    throw new CliError('UNSAFE_BRIDGE_FILE', `bridge ${label} file resolves outside the canonical bridge data directory`, { file: target })
  }
  return realFile
}

function loadEndpoint(flags) {
  const selected = resolveHostSelection(flags)
  const canonical = assertSafeBridgeDir(selected.dataDir)
  const endpointFile = typeof flags['endpoint-file'] === 'string'
    ? resolve(flags['endpoint-file'])
    : join(canonical.dir, 'endpoint.json')

  if (!samePath(dirname(endpointFile), canonical.dir)) {
    throw new CliError(
      'ENDPOINT_INVALID',
      'endpoint file must stay inside the canonical bridge data directory',
      { endpointFile, canonicalDir: canonical.dir },
    )
  }
  assertSafeBridgeFile(endpointFile, canonical.realDir, 'endpoint')

  let parsed
  try {
    parsed = JSON.parse(readFileSync(endpointFile, 'utf8'))
  } catch (error) {
    throw new CliError('ENDPOINT_INVALID', `cannot parse endpoint file ${endpointFile}: ${error?.message ?? error}`, { endpointFile })
  }

  if (parsed === null || typeof parsed !== 'object' || parsed.bridge !== BRIDGE_ID) {
    throw new CliError('ENDPOINT_INVALID', `endpoint file is not a ${BRIDGE_ID} endpoint: ${endpointFile}`, { endpointFile })
  }
  if (parsed.host !== '127.0.0.1') {
    throw new CliError('ENDPOINT_INVALID', 'refusing to connect: endpoint host must be 127.0.0.1', { host: parsed.host })
  }
  if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) {
    throw new CliError('ENDPOINT_INVALID', 'endpoint port is invalid', { port: parsed.port })
  }

  // 关键安全点：绝不采用 endpoint.json 里的任意 tokenFile 路径，只读规范路径。
  const tokenFile = join(canonical.dir, 'token')
  return {
    endpointFile,
    host: '127.0.0.1',
    port: parsed.port,
    tokenFile,
    realDir: canonical.realDir,
    pid: parsed.pid,
    startedAt: parsed.startedAt,
    hostAlias: selected.alias,
    pinnedHostId: selected.pinnedHostId,
    endpointHostId: typeof parsed.hostId === 'string' ? parsed.hostId : null,
    endpointHostLabel: typeof parsed.hostLabel === 'string' ? parsed.hostLabel : null,
  }
}

function loadToken(connection) {
  assertSafeBridgeFile(connection.tokenFile, connection.realDir, 'token')
  const token = readFileSync(connection.tokenFile, 'utf8').trim()
  if (!/^[0-9a-f]{64}$/.test(token)) {
    throw new CliError('TOKEN_INVALID', 'bridge token file does not contain a 64-hex token')
  }
  return token
}

function callBridge(connection, action, body, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    let data
    try {
      data = Buffer.from(JSON.stringify(body ?? {}), 'utf8')
    } catch (error) {
      rejectPromise(new CliError('BAD_USAGE', `request body is not JSON-serializable: ${error?.message ?? error}`))
      return
    }

    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: connection.port,
      path: `/v1/${action}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': data.length,
        authorization: `Bearer ${connection.token}`,
        host: `127.0.0.1:${connection.port}`,
        connection: 'close',
      },
    }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('bridge response too large'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed
        try {
          parsed = text === '' ? {} : JSON.parse(text)
        } catch {
          rejectPromise(new CliError('BAD_RESPONSE', `bridge returned non-JSON (HTTP ${res.statusCode})`, undefined, {
            exitCode: 1,
            httpStatus: res.statusCode,
          }))
          return
        }
        if (res.statusCode === 200 && parsed !== null && typeof parsed === 'object' && parsed.ok === true) {
          resolvePromise(parsed.value)
          return
        }
        const err = parsed !== null && typeof parsed === 'object' && parsed.error !== null && typeof parsed.error === 'object'
          ? parsed.error
          : { code: `HTTP_${res.statusCode}`, message: 'bridge request failed' }
        rejectPromise(new CliError(
          typeof err.code === 'string' ? err.code : `HTTP_${res.statusCode}`,
          typeof err.message === 'string' ? err.message : 'bridge request failed',
          err.details,
          { exitCode: 2, httpStatus: res.statusCode },
        ))
      })
    })

    req.setTimeout(Math.max(1, Math.floor(timeoutMs)), () => {
      req.destroy(new Error(`request timed out after ${Math.max(1, Math.floor(timeoutMs))}ms`))
    })
    req.on('error', (error) => {
      rejectPromise(new CliError(
        'BRIDGE_UNREACHABLE',
        `cannot reach bridge at 127.0.0.1:${connection.port} (${error?.message ?? error}). Is the plugin still loaded and the desktop DSH host running?`,
      ))
    })
    req.end(data)
  })
}

function targetFromFlags(flags) {
  const title = typeof flags.title === 'string' ? flags.title : undefined
  const id = typeof flags.id === 'string' ? flags.id : undefined
  const target = typeof flags.target === 'string' ? flags.target : undefined
  const chosen = [title, id, target].filter((x) => x !== undefined)
  if (chosen.length !== 1) {
    throw new CliError('BAD_USAGE', 'provide exactly one of --title <exact title>, --id <full session id>, or --target <exact id or exact title>')
  }
  return title ?? id ?? target
}

function requireTarget(flags) {
  const target = targetFromFlags(flags)
  if (target.trim() === '') throw new CliError('BAD_USAGE', 'target must not be empty')
  return target
}

/**
 * 会话状态变更（archive/unarchive）只接受显式完整 sessionId；不接受 --title/--target 别名，
 * 避免「按标题猜会话」误归档/误恢复。客户端的拒绝不产生任何桥调用。
 */
function sessionMutationTarget(flags, command) {
  if (flags.title !== undefined || flags.target !== undefined) {
    throw new CliError('SESSION_ID_ONLY', `${command} accepts only --id <full session id>; --title/--target aliases are not allowed for session archive state changes`)
  }
  if (flags.id === true) throw new CliError('SESSION_ID_INVALID', `--id requires a full session id for ${command}`)
  const id = typeof flags.id === 'string' ? flags.id.trim() : ''
  if (id === '') throw new CliError('SESSION_ID_REQUIRED', `${command} requires --id <full session id>`)
  if (id.length > 200 || /[\s\u0000-\u001f\u007f]/.test(id)) {
    throw new CliError('SESSION_ID_INVALID', '--id must be one full session id (no whitespace/control characters)')
  }
  return id
}

/** 每次 archive/unarchive 都必须显式给出 owner 授权身份；它是本地桥配置校验的授权标签，不是 token/密码。 */
function sessionOwnerIdentity(flags, command) {
  if (flags.owner === true) throw new CliError('OWNER_IDENTITY_INVALID', `--owner requires a value for ${command}`)
  if (flags.owner === undefined) {
    throw new CliError('OWNER_IDENTITY_REQUIRED', `${command} requires --owner <owner identity>: an explicit owner authorization identity configured on the local bridge (not the bridge token)`)
  }
  const owner = typeof flags.owner === 'string' ? flags.owner.trim() : ''
  if (owner === '') {
    throw new CliError('OWNER_IDENTITY_REQUIRED', `${command} requires --owner <owner identity>: an explicit owner authorization identity configured on the local bridge (not the bridge token)`)
  }
  if (owner.length > 80 || /[\u0000-\u001f\u007f]/.test(owner)) {
    throw new CliError('OWNER_IDENTITY_INVALID', '--owner must be a single-line owner identity (max 80 chars, matching the bridge config limit)')
  }
  return owner
}

/** 可选的陈旧目标校验：--expect-title / --expect-cwd 以扁平字段交给桥做严格比较，不匹配则不做任何写入。 */
function sessionExpectedGuards(flags) {
  const expected = {}
  if (flags['expect-title'] !== undefined) {
    const value = flags['expect-title']
    if (typeof value !== 'string' || value === '' || value.length > 2000 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new CliError('EXPECTED_TITLE_INVALID', '--expect-title requires a non-empty single-line exact session title (max 2000 chars)')
    }
    expected.expectedTitle = value
  }
  if (flags['expect-cwd'] !== undefined) {
    const value = flags['expect-cwd']
    if (typeof value !== 'string' || value.trim() === '' || value.length > 4000 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new CliError('EXPECTED_CWD_INVALID', '--expect-cwd requires a non-empty directory path (max 4000 chars; prefer the absolute native session cwd)')
    }
    expected.expectedCwd = value
  }
  return expected
}

function sessionMutationRequestId(flags) {
  if (flags['request-id'] === undefined) return undefined
  if (flags['request-id'] === true || typeof flags['request-id'] !== 'string') {
    throw new CliError('BAD_REQUEST_ID', '--request-id requires a value matching ^[A-Za-z0-9._:-]{8,100}$')
  }
  const requestId = flags['request-id'].trim()
  if (!/^[A-Za-z0-9._:-]{8,100}$/.test(requestId)) {
    throw new CliError('BAD_REQUEST_ID', '--request-id must match ^[A-Za-z0-9._:-]{8,100}$')
  }
  return requestId
}

function numberFlag(flags, key, fallback, min, max) {
  if (flags[key] === undefined) return fallback
  const value = Number(flags[key])
  if (!Number.isFinite(value)) throw new CliError('BAD_USAGE', `--${key} must be a number`)
  return Math.min(Math.max(Math.floor(value), min), max)
}

function printHelp() {
  const help = [
    'dot-bridge — local-only client for the dsh-dot-bridge plugin inside the running desktop DSH host',
    '',
    'Usage: node dot-bridge.mjs <command> [options]',
    '',
    'Commands:',
    '  status',
    '  list [--query <text>] [--include-blank] [--limit <n>] [--include-archived] [--archived-only]',
    '          archived sessions are hidden by default; rows carry archived:boolean, top-level archivedCount',
    '  resolve (--title <exact title> | --id <full session id> | --target <exact id or exact title>)',
    '  send (--title <exact title> | --id <full session id> | --target <exact id or exact title>)',
    '       --text <text> | --text-file <path> | --image <authorized-local-image> (repeatable)',
    '       [--mode <send|queue|steer>]  send=idle-only default; queue=native next-turn (running addendum); steer=native next-step',
    '       [--in-reply-to <messageId>]  correlate a Dot reply with a message_dot message',
    '       [--wait <seconds>]  default 120, max 300; 0 = do not wait',
    '       [--request-id <id>]  default server-generated "dot-<uuid>"; reuse to poll/dedupe',
    '  request --request-id <id>        read stored idempotency state/reply for a requestId',
    '  history (--title | --id | --target) [--limit <n>] [--after-seq <n>]',
    '  session (--title | --id | --target)',
    '  archive --id <full session id> --owner <owner identity> [--expect-title <exact title>] [--expect-cwd <path>] [--request-id <id>]',
    '          reversible session archive via native workspace archive (never stops/aborts an active turn;',
    '          active work is refused with SESSION_ACTIVE, deny-listed/out-of-scope sessions are refused;',
    '          --expect-title/--expect-cwd are optional stale-target guards; same-state replay is safe;',
    '          exit 0 only when the bridge readback verifies the archived state, exit 3 if unverified/uncertain)',
    '  unarchive --id <full session id> --owner <owner identity> [--expect-title <exact title>] [--expect-cwd <path>] [--request-id <id>]',
    '          reversible restore of an archived session; idempotent when the session is already active;',
    '          archived state is read back from the native workspace archive set (never from filesystem)',
    '          resolve/session show archived; send/control/dispatch to an archived session returns SESSION_ARCHIVED (409)',
    '  verify-history --id <full session id> --marker <exact text> [--assistant-contains <text>] [--limit <n>]',
    '  workspaces                       list registered native workspaces and allowed roots',
    '  create --request-id <id> (--cwd <path> | --workspace-id <id>)',
    '         [--session-title <text>] [--workspace-title <text>] [--agent-preset <id>]',
    '         [--model-provider <p> --model <id> [--model-reasoning-effort <e>]]',
    '         [--create-workspace]   (or --request-file <json>); at-most-once native create with optional model',
    '  send request-file may include "images": [{"path": "...", "name": "..."}] and "inputFiles": [{"path": "...", "name": "...", "as": "file"|"image"}]',
    '  images are sent as native typed image content (never read_image path text); unsupported model image admission returns IMAGE_MODEL_UNSUPPORTED',
    '  doctor                           read-only native capabilities/version/store preflight',
    '  queue (--title | --id | --target)  read-only sanitized native inbox (next-turn/next-step) and active turn',
    '  control --request-id <id> --action <queue|steer|withdraw|promote|stop|continue|pause|resume>',
    '          (--title | --id | --target) [--text <text> | --text-file <path>]',
    '          [--expected-turn <n>] [--expected-request-id <id>]',
    '          [--target-request-id <id>] [--after-stop-request-id <id>] [--wait <seconds>]',
    '          (or --request-file <json>); stable operation ID, same ID+params replays, different params conflict',
    '  control-status --request-id <id> [--after-seq <n>] [--wait <seconds>]',
    '          read-only operation lifecycle; --wait is bounded local polling only (timeout = stopped waiting)',
    '  dispatch --request-file <json> [--batch-id <id>]  async multi-session batch (no plugin task-count cap);',
    '          tasks=[{requestId, cwd|workspaceId|target, sessionTitle?, text, images?, inputFiles?, createRequestId?, model?, mode?}]',
    '          model is for new-session tasks only; existing targets keep their model; target tasks may set mode=queue|steer',
    '          one HTTP request is one finite transport segment; repeat/extend with the same --batch-id for more tasks;',
    '          returns per-task accepted receipts immediately (waitSeconds=0 only); correlate by batchId/requestId',
    '  dispatch-status --batch-id <id>   durable logical batch + per-task send/create states (no content)',
    '  messages [--after-cursor <n>] [--wait <seconds>] [--session-id <id>] [--request-id <id>] [--kind <kind>] [--limit <n>] [--include-acked]',
    '          durable DSH->Dot messages (message_dot tool: clarification/risk/decision/progress) with bounded long-poll',
    '  messages-ack (--message-id <id> | --message-ids <id,id,...> | --up-to-cursor <n>)   idempotent local message ACK',
    '  hosts                            list explicit local bridge host aliases + online/hostId/label/version (no token printed)',
    '  discover                         local-only endpoint/token discovery summary for the selected host (no token printed, no bridge call)',
    '  models                           read-only native model catalog + plugin/native defaults (no keys/URLs)',
    '  select-model --request-id <id> (--title | --id | --target)',
    '          (--model-provider <provider> --model <id> [--model-reasoning-effort <effort>] | --request-file <json>)',
    '          [--expected-provider <p> --expected-model <m> [--expected-reasoning-effort <e>]]',
    '          explicit session-local model switch (next request/step; does not interrupt a running turn, never mutates native default)',
    '  subscribe [--after-cursor <n>] [--wait <seconds>] [--session-id <id>] [--request-id <id>]',
    '          [--limit <n>] [--include-acked]   bounded long-poll of scoped completion events (push while connected)',
    '  ack (--event-id <id> | --event-ids <id,id,...> | --up-to-cursor <n>)   idempotent completion ack',
    '',
    'Options:',
    '  --host <alias>           explicit local host alias from "hosts" (default: local=<DSH_DOT_BRIDGE_DIR or DSH_HOME/data/dot-dsh-bridge>);',
    '                           never network/mobile discovery; hostId/session/request/event/artifact ownership is reported in every response',
    '  --endpoint-file <path>   must stay inside the selected host bridge data dir',
    '  --help',
    '',
    'Security: token is read only from the canonical <bridge data dir>/token (never from endpoint.json);',
    'symlink/reparse escapes are rejected; the token is never printed. --owner is an owner-chosen non-secret',
    'authorization identity checked by the local bridge config (it is not the bridge token and is never a password).',
    '',
    'Not available in this version: delete. DSH has no native session-delete API and the bridge never deletes',
    'session files/directories; the `delete` command is a refusal diagnostic only: it exits 2 with',
    'SESSION_DELETE_UNSUPPORTED and makes no bridge/native/filesystem call. Use archive (reversible) and',
    'unarchive instead. This bridge never fakes a delete through the GUI, ACP, or filesystem removal, and no',
    'flag (including any irreversible-acknowledgment flag) can enable delete in this version.',
    '',
    'Exit codes: 0 ok (archive/unarchive require verified readback); 1 usage/transport/config/local validation (including SESSION_ID_REQUIRED/INVALID/ONLY, OWNER_IDENTITY_REQUIRED/INVALID, EXPECTED_TITLE_INVALID, EXPECTED_CWD_INVALID, BAD_REQUEST_ID); 2 bridge semantic error or an explicit refusal (including SESSION_DELETE_UNSUPPORTED); 3 send/control accepted but not verified, aborted/failed/interrupted/ended non-final turn, bounded --wait timed out (stopped waiting only), subscribe/messages long-poll timed out, archive/unarchive returned unverified/uncertain, or dispatch returned per-task errors.',
    'Output is always a single JSON object on stdout.',
  ].join('\n')
  console.log(help)
}

async function connect(flags) {
  const endpoint = loadEndpoint(flags)
  const token = loadToken(endpoint)
  const connection = {
    port: endpoint.port, host: endpoint.host, token, endpointFile: endpoint.endpointFile,
    hostAlias: endpoint.hostAlias, pinnedHostId: endpoint.pinnedHostId,
  }
  // Optional owner-pinned hostId: verify the selected endpoint really is the intended device/host before
  // any session/request is touched. Never silently fall back to another host.
  if (endpoint.pinnedHostId !== null) {
    const statusValue = await callBridge(connection, 'status', {}, 5_000)
    const actual = statusValue?.hostInfo?.hostId ?? null
    if (actual !== endpoint.pinnedHostId) {
      throw new CliError('HOST_IDENTITY_MISMATCH', 'selected host alias is pinned to a different hostId; refusing to route to an unexpected host', {
        hostAlias: endpoint.hostAlias, expectedHostId: endpoint.pinnedHostId, actualHostId: actual,
      })
    }
  }
  return connection
}

async function main() {
  const argv = process.argv.slice(2)
  const command = argv[0]
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    printHelp()
    return 0
  }

  const { flags } = parseArgs(argv.slice(1))

  if (command === 'hosts') {
    const { entries, file, configuredFile } = hostEntries()
    const selected = resolveHostSelection(flags)
    const hosts = []
    for (const entry of entries) {
      const item = {
        alias: entry.alias, source: entry.source, selected: entry.alias === selected.alias,
        pinnedHostId: entry.pinnedHostId, online: false,
      }
      try {
        const endpoint = loadEndpoint({ host: entry.alias })
        const token = loadToken(endpoint)
        const connection = { port: endpoint.port, host: endpoint.host, token, endpointFile: endpoint.endpointFile, hostAlias: entry.alias, pinnedHostId: entry.pinnedHostId }
        const statusValue = await callBridge(connection, 'status', {}, 4_000)
        item.online = true
        item.hostId = statusValue?.hostInfo?.hostId ?? null
        item.hostLabel = statusValue?.hostInfo?.hostLabel ?? null
        item.bridgeVersion = statusValue?.bridgeVersion ?? null
        item.controlEnabled = statusValue?.controlEnabled === true
        item.messagesMode = statusValue?.messagesMode ?? null
        item.hostIdMatchesPin = entry.pinnedHostId === null ? true : item.hostId === entry.pinnedHostId
        item.roleHint = 'session/request/event/artifact IDs belong to this host only; never assume they exist on another host'
      } catch (error) {
        item.reasonCode = error?.code ?? 'HOST_OFFLINE'
        if (error?.details?.hostAlias !== undefined) item.reasonCode = error.code
      }
      hosts.push(item)
    }
    emit('hosts', {
      hosts,
      selectedAlias: selected.alias,
      registryFile: file,
      registryConfiguredFile: configuredFile,
      routingNote: 'explicit local aliases only; choose the connected computer/executor first, then optionally --host for multiple local bridge data dirs; no network/mobile discovery, no cross-host session migration',
      mobileNote: 'a phone/cloud Dot cannot directly reach 127.0.0.1 on this computer; it must run through an already-connected local executor/agent on each selected computer',
    })
    return 0
  }

  if (command === 'discover') {
    const selected = resolveHostSelection(flags)
    const canonicalDir = selected.dataDir
    const value = {
      found: false,
      hostAlias: selected.alias,
      canonicalDataDir: canonicalDir,
      clientVersion: CLIENT_VERSION,
      endpointPresent: false,
      tokenPresent: false,
      nextStep: 'ensure the dsh-dot-bridge plugin is active on this local DSH host, then run doctor',
    }
    try {
      const endpoint = loadEndpoint(flags)
      value.endpointFile = endpoint.endpointFile
      value.endpointPresent = true
      value.endpoint = {
        bridge: BRIDGE_ID,
        host: endpoint.host,
        port: endpoint.port,
        pid: endpoint.pid ?? null,
        startedAt: endpoint.startedAt ?? null,
        hostId: endpoint.endpointHostId,
        hostLabel: endpoint.endpointHostLabel,
      }
      try {
        assertSafeBridgeFile(endpoint.tokenFile, endpoint.realDir, 'token')
        value.tokenPresent = true
      } catch (error) {
        value.reasonCode = error?.code ?? 'TOKEN_MISSING'
        value.nextStep = 'endpoint exists but the canonical token file is missing/unsafe; check data-dir ACL/token provisioning and run doctor'
      }
      value.found = value.endpointPresent === true && value.tokenPresent === true
      if (value.found) value.nextStep = 'run doctor, then models; use this client (or the Skill-bundled copy) for all bridge calls'
    } catch (error) {
      value.reasonCode = error?.code ?? 'BRIDGE_NOT_ACTIVE'
    }
    emit('discover', value)
    return value.found ? 0 : 1
  }

  if (command === 'status') {
    const connection = await connect(flags)
    const value = await callBridge(connection, 'status', {}, 15_000)
    emit('status', { ...value, endpointFile: connection.endpointFile })
    return 0
  }

  if (command === 'workspaces') {
    const connection = await connect(flags)
    const value = await callBridge(connection, 'workspaces', {}, 20_000)
    emit('workspaces', value)
    return 0
  }

  if (command === 'list') {
    const connection = await connect(flags)
    const body = {
      query: typeof flags.query === 'string' ? flags.query : undefined,
      includeBlank: flags['include-blank'] === true,
      limit: numberFlag(flags, 'limit', 100, 1, 200),
      // 0.7: archived sessions are hidden by default; explicit flags opt in (rows carry archived:boolean).
      includeArchived: flags['include-archived'] === true,
      archivedOnly: flags['archived-only'] === true,
    }
    const value = await callBridge(connection, 'list', body, 20_000)
    emit('list', value)
    return 0
  }

  if (command === 'resolve') {
    const connection = await connect(flags)
    const body = { target: requireTarget(flags) }
    const value = await callBridge(connection, 'resolve', body, 20_000)
    emit('resolve', value)
    return 0
  }

  if (command === 'history') {
    const connection = await connect(flags)
    const body = {
      target: requireTarget(flags),
      limit: numberFlag(flags, 'limit', 20, 1, 200),
    }
    if (flags['after-seq'] !== undefined) body.afterSeq = numberFlag(flags, 'after-seq', 0, 0, Number.MAX_SAFE_INTEGER)
    const value = await callBridge(connection, 'history', body, 30_000)
    emit('history', value)
    return 0
  }

  if (command === 'session') {
    const connection = await connect(flags)
    const value = await callBridge(connection, 'session', { target: requireTarget(flags) }, 30_000)
    emit('session', value)
    return 0
  }

  if (command === 'archive' || command === 'unarchive') {
    // Reversible-first session state change. Exact full sessionId + explicit owner identity only; optional
    // expected title/cwd guards; the bridge refuses active/running, deny-listed, and out-of-scope sessions
    // and never stops a turn to archive. Readback/verification comes from the bridge response.
    const sessionId = sessionMutationTarget(flags, command)
    const ownerIdentity = sessionOwnerIdentity(flags, command)
    const expected = sessionExpectedGuards(flags)
    const requestId = sessionMutationRequestId(flags)
    // Flat payload per bridge contract v1: {sessionId, ownerIdentity, expectedTitle?, expectedCwd?, requestId?}.
    const body = { sessionId, ownerIdentity, ...expected }
    if (requestId !== undefined) body.requestId = requestId
    const connection = await connect(flags)
    const action = command === 'archive' ? 'session-archive' : 'session-unarchive'
    const value = await callBridge(connection, action, body, 45_000)
    emit(command, value)
    const verified = value?.verified === true || value?.verification?.verified === true
    if (value?.uncertain === true || verified !== true) {
      // Accepted by the bridge but not readback-verified: never exit 0. Inspect state before retrying.
      return 3
    }
    return 0
  }

  if (command === 'delete') {
    // Hard refusal, by design (diagnostic only). DSH exposes no native session-delete API; deleting session
    // files/dirs or faking deletion through the GUI/ACP/filesystem is forbidden. No bridge call, no native
    // call, no filesystem touch happens here. Archive/unarchive are the supported reversible alternatives.
    throw new CliError(
      'SESSION_DELETE_UNSUPPORTED',
      'delete is not available: native session-delete API is unavailable in DSH, and this bridge never deletes session files or directories. Use archive (reversible) / unarchive instead; never use filesystem deletion, GUI automation, or ACP as a workaround. No bridge call, native call, or filesystem change was made.',
      {
        available: false,
        nativeSessionDelete: false,
        filesystemDeletion: 'never',
        guiOrAcpFallback: 'never',
        alternative: 'archive',
        noSideEffects: true,
      },
      { exitCode: 2 },
    )
  }

  if (command === 'request') {
    const requestId = typeof flags['request-id'] === 'string' ? flags['request-id'] : undefined
    if (requestId === undefined || requestId.trim() === '') {
      throw new CliError('BAD_USAGE', 'request requires --request-id <id>')
    }
    const connection = await connect(flags)
    const value = await callBridge(connection, 'request', { requestId }, 30_000)
    emit('request', value)
    return 0
  }

  if (command === 'create') {
    const body = {}
    if (typeof flags['request-file'] === 'string') {
      let raw
      try {
        raw = readFileSync(resolve(flags['request-file']), 'utf8')
      } catch (error) {
        throw new CliError('BAD_USAGE', `cannot read request file: ${error?.message ?? error}`)
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new CliError('BAD_USAGE', `request file is not valid JSON: ${flags['request-file']}`)
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CliError('BAD_USAGE', 'request file must contain a JSON object')
      }
      Object.assign(body, parsed)
    }
    if (typeof flags.cwd === 'string') body.cwd = flags.cwd
    if (typeof flags['workspace-id'] === 'string') body.workspaceId = flags['workspace-id']
    if (typeof flags['request-id'] === 'string') body.requestId = flags['request-id']
    if (typeof flags['session-title'] === 'string') body.sessionTitle = flags['session-title']
    if (typeof flags['workspace-title'] === 'string') body.workspaceTitle = flags['workspace-title']
    if (typeof flags['agent-preset'] === 'string') body.agentPreset = flags['agent-preset']
    if (flags['model-provider'] !== undefined || flags.model !== undefined || flags['model-reasoning-effort'] !== undefined) {
      body.model = {
        ...(typeof flags['model-provider'] === 'string' ? { provider: flags['model-provider'] } : {}),
        ...(typeof flags.model === 'string' ? { model: flags.model } : {}),
        ...(typeof flags['model-reasoning-effort'] === 'string' ? { reasoningEffort: flags['model-reasoning-effort'] } : {}),
      }
    }
    if (flags['create-workspace'] === true) body.createWorkspace = true
    if (typeof body.requestId !== 'string' || body.requestId.trim() === '') {
      throw new CliError('BAD_USAGE', 'create requires --request-id <id> (or "requestId" in the request file)')
    }
    const hasCwd = typeof body.cwd === 'string' && body.cwd.trim() !== ''
    const hasWorkspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim() !== ''
    if ((hasCwd ? 1 : 0) + (hasWorkspaceId ? 1 : 0) !== 1) {
      throw new CliError('BAD_USAGE', 'create requires exactly one of --cwd <path> or --workspace-id <id>')
    }
    const connection = await connect(flags)
    const value = await callBridge(connection, 'create', body, 60_000)
    emit('create', value)
    return 0
  }

  if (command === 'send') {
    const body = {}
    if (typeof flags['request-file'] === 'string') {
      let raw
      try {
        raw = readFileSync(resolve(flags['request-file']), 'utf8')
      } catch (error) {
        throw new CliError('BAD_USAGE', `cannot read request file: ${error?.message ?? error}`)
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new CliError('BAD_USAGE', `request file is not valid JSON: ${flags['request-file']}`)
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CliError('BAD_USAGE', 'request file must contain a JSON object')
      }
      Object.assign(body, parsed)
    }

    if (flags.title !== undefined || flags.id !== undefined || flags.target !== undefined) {
      body.target = targetFromFlags(flags)
    }
    if (typeof body.target !== 'string' || body.target.trim() === '') {
      throw new CliError('BAD_USAGE', 'send requires a target: --title, --id, --target, or "target" in the request file')
    }

    if (Array.isArray(flags.image)) {
      for (const imagePath of flags.image) {
        if (typeof imagePath !== 'string' || imagePath.trim() === '') throw new CliError('BAD_USAGE', '--image requires an authorized local image path')
      }
      body.images = [...(Array.isArray(body.images) ? body.images : []), ...flags.image.map((item) => item.trim())]
    }
    if (typeof flags.images === 'string') {
      const extra = flags.images.split(',').map((item) => item.trim()).filter(Boolean)
      body.images = [...(Array.isArray(body.images) ? body.images : []), ...extra]
    }
    if (flags.mode !== undefined) {
      if (typeof flags.mode !== 'string' || !['send', 'queue', 'steer'].includes(flags.mode.trim().toLowerCase())) {
        throw new CliError('BAD_USAGE', '--mode must be send, queue, or steer')
      }
      body.mode = flags.mode.trim().toLowerCase()
    }
    if (typeof flags['in-reply-to'] === 'string') body.inReplyTo = flags['in-reply-to']
    let text = typeof body.text === 'string' ? body.text : undefined
    if (typeof flags['text-file'] === 'string') {
      try {
        text = readFileSync(resolve(flags['text-file']), 'utf8')
      } catch (error) {
        throw new CliError('BAD_USAGE', `cannot read text file: ${error?.message ?? error}`)
      }
    } else if (typeof flags.text === 'string') text = flags.text
    const hasInputFiles = Array.isArray(body.inputFiles) && body.inputFiles.length > 0
    const hasImages = Array.isArray(body.images) && body.images.length > 0
    if (typeof text !== 'string') {
      if (!hasInputFiles && !hasImages) {
        throw new CliError('BAD_USAGE', 'send requires --text <text>, --text-file <path>, --image <path>, or a request file with "text", "images" or "inputFiles"')
      }
      text = ''
    }
    if (text.trim() === '' && !hasInputFiles && !hasImages) {
      throw new CliError('BAD_USAGE', 'send requires non-empty text unless "images" or "inputFiles" are provided')
    }
    body.text = text

    if (flags.wait !== undefined) body.waitSeconds = numberFlag(flags, 'wait', DEFAULT_WAIT_SECONDS, 0, 300)
    else if (body.waitSeconds === undefined) body.waitSeconds = DEFAULT_WAIT_SECONDS
    if (typeof flags['request-id'] === 'string') body.requestId = flags['request-id']

    const waitSeconds = Number.isFinite(Number(body.waitSeconds))
      ? Math.max(0, Math.min(Math.floor(Number(body.waitSeconds)), 300))
      : DEFAULT_WAIT_SECONDS

    const connection = await connect(flags)
    // 服务端最坏耗时：prompt 30s + waitSeconds + 最后一次 inspect 15s + 轮询间隔；客户端留 60s 余量。
    const value = await callBridge(connection, 'send', body, waitSeconds * 1000 + 60_000)
    emit('send', value)
    if (value.status === 'accepted') return 0
    if (value.final === true || value.status === 'completed' || value.status === 'completed_no_text') return 0
    // aborted/failed/interrupted/ended/timeout/correlation_conflict are non-final: never exit as success.
    return 3
  }

  if (command === 'models') {
    const connection = await connect(flags)
    const value = await callBridge(connection, 'models', {}, 45_000)
    emit('models', value)
    return 0
  }

  if (command === 'select-model') {
    const body = {}
    if (typeof flags['request-file'] === 'string') {
      let raw
      try {
        raw = readFileSync(resolve(flags['request-file']), 'utf8')
      } catch (error) {
        throw new CliError('BAD_USAGE', `cannot read request file: ${error?.message ?? error}`)
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new CliError('BAD_USAGE', `request file is not valid JSON: ${flags['request-file']}`)
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CliError('BAD_USAGE', 'request file must contain a JSON object')
      }
      Object.assign(body, parsed)
    }
    if (flags.title !== undefined || flags.id !== undefined || flags.target !== undefined) {
      body.target = targetFromFlags(flags)
    }
    if (typeof flags['request-id'] === 'string') body.requestId = flags['request-id']
    if (flags['model-provider'] !== undefined || flags.model !== undefined || flags['model-reasoning-effort'] !== undefined) {
      body.model = {
        ...(typeof flags['model-provider'] === 'string' ? { provider: flags['model-provider'] } : {}),
        ...(typeof flags.model === 'string' ? { model: flags.model } : {}),
        ...(typeof flags['model-reasoning-effort'] === 'string' ? { reasoningEffort: flags['model-reasoning-effort'] } : {}),
      }
    }
    if (flags['expected-provider'] !== undefined || flags['expected-model'] !== undefined || flags['expected-reasoning-effort'] !== undefined) {
      body.expected = {
        ...(typeof flags['expected-provider'] === 'string' ? { provider: flags['expected-provider'] } : {}),
        ...(typeof flags['expected-model'] === 'string' ? { model: flags['expected-model'] } : {}),
        ...(typeof flags['expected-reasoning-effort'] === 'string' ? { reasoningEffort: flags['expected-reasoning-effort'] } : {}),
      }
    }
    if (typeof body.requestId !== 'string' || body.requestId.trim() === '') {
      throw new CliError('BAD_USAGE', 'select-model requires --request-id <id> (or "requestId" in the request file)')
    }
    if (typeof body.target !== 'string' || body.target.trim() === '') {
      throw new CliError('BAD_USAGE', 'select-model requires an explicit target: --title, --id, --target, or "target" in the request file')
    }
    if (body.model === undefined || body.model === null) {
      throw new CliError('BAD_USAGE', 'select-model requires --model-provider + --model (or "model" in the request file)')
    }
    const connection = await connect(flags)
    const value = await callBridge(connection, 'select-model', body, 60_000)
    emit('select-model', value)
    return 0
  }

  if (command === 'doctor') {
    const connection = await connect(flags)
    const value = await callBridge(connection, 'doctor', {}, 60_000)
    emit('doctor', value)
    return 0
  }

  if (command === 'queue') {
    const connection = await connect(flags)
    const value = await callBridge(connection, 'queue', { target: requireTarget(flags) }, 30_000)
    emit('queue', value)
    return 0
  }

  if (command === 'control-status') {
    const requestId = typeof flags['request-id'] === 'string' ? flags['request-id'] : undefined
    if (requestId === undefined || requestId.trim() === '') {
      throw new CliError('BAD_USAGE', 'control-status requires --request-id <id>')
    }
    const body = { requestId }
    if (flags['after-seq'] !== undefined) body.afterSeq = numberFlag(flags, 'after-seq', 0, 0, Number.MAX_SAFE_INTEGER)
    if (flags.wait !== undefined) body.waitSeconds = numberFlag(flags, 'wait', 0, 0, 30)
    const waitSeconds = Number.isFinite(Number(body.waitSeconds)) ? Math.max(0, Math.min(Math.floor(Number(body.waitSeconds)), 30)) : 0
    const connection = await connect(flags)
    const value = await callBridge(connection, 'control-status', body, waitSeconds * 1000 + 30_000)
    emit('control-status', value)
    return value.timedOut === true ? 3 : 0
  }

  if (command === 'control') {
    const body = {}
    if (typeof flags['request-file'] === 'string') {
      let raw
      try {
        raw = readFileSync(resolve(flags['request-file']), 'utf8')
      } catch (error) {
        throw new CliError('BAD_USAGE', `cannot read request file: ${error?.message ?? error}`)
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new CliError('BAD_USAGE', `request file is not valid JSON: ${flags['request-file']}`)
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CliError('BAD_USAGE', 'request file must contain a JSON object')
      }
      Object.assign(body, parsed)
    }
    if (flags.title !== undefined || flags.id !== undefined || flags.target !== undefined) {
      body.target = targetFromFlags(flags)
    }
    if (typeof flags.action === 'string') body.action = flags.action
    if (typeof flags['request-id'] === 'string') body.requestId = flags['request-id']
    if (typeof flags['expected-request-id'] === 'string') body.expectedRequestId = flags['expected-request-id']
    if (typeof flags['target-request-id'] === 'string') body.targetRequestId = flags['target-request-id']
    if (typeof flags['after-stop-request-id'] === 'string') body.afterStopRequestId = flags['after-stop-request-id']
    if (flags['expected-turn'] !== undefined) body.expectedTurn = numberFlag(flags, 'expected-turn', 0, 1, Number.MAX_SAFE_INTEGER)
    if (flags.wait !== undefined) body.waitSeconds = numberFlag(flags, 'wait', 0, 0, 30)
    if (typeof flags['text-file'] === 'string') {
      try {
        body.text = readFileSync(resolve(flags['text-file']), 'utf8')
      } catch (error) {
        throw new CliError('BAD_USAGE', `cannot read text file: ${error?.message ?? error}`)
      }
    } else if (typeof flags.text === 'string') {
      body.text = flags.text
    }
    if (typeof body.requestId !== 'string' || body.requestId.trim() === '') {
      throw new CliError('BAD_USAGE', 'control requires --request-id <id> (or "requestId" in the request file)')
    }
    if (typeof body.target !== 'string' || body.target.trim() === '') {
      throw new CliError('BAD_USAGE', 'control requires a target: --title, --id, --target, or "target" in the request file')
    }
    if (typeof body.action !== 'string' || body.action.trim() === '') {
      throw new CliError('BAD_USAGE', 'control requires --action <queue|steer|withdraw|promote|stop|continue|pause|resume>')
    }
    const waitSeconds = Number.isFinite(Number(body.waitSeconds))
      ? Math.max(0, Math.min(Math.floor(Number(body.waitSeconds)), 30))
      : 0
    const connection = await connect(flags)
    const value = await callBridge(connection, 'control', body, waitSeconds * 1000 + 60_000)
    emit('control', value)
    return value.timedOut === true ? 3 : 0
  }

  if (command === 'dispatch') {
    if (typeof flags['request-file'] !== 'string' || flags['request-file'].trim() === '') {
      throw new CliError('BAD_USAGE', 'dispatch requires --request-file <json> (object with "tasks" array, or a raw tasks array)')
    }
    let raw
    try {
      raw = readFileSync(resolve(flags['request-file']), 'utf8')
    } catch (error) {
      throw new CliError('BAD_USAGE', `cannot read dispatch file: ${error?.message ?? error}`)
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new CliError('BAD_USAGE', `dispatch file is not valid JSON: ${flags['request-file']}`)
    }
    let body
    if (Array.isArray(parsed)) body = { tasks: parsed }
    else if (parsed !== null && typeof parsed === 'object') body = parsed
    else throw new CliError('BAD_USAGE', 'dispatch file must contain a JSON object or tasks array')
    if (!Array.isArray(body.tasks)) {
      throw new CliError('BAD_USAGE', 'dispatch file must contain a "tasks" array')
    }
    if (body.waitSeconds !== undefined && Number(body.waitSeconds) !== 0) {
      throw new CliError('BAD_USAGE', 'dispatch is asynchronous: waitSeconds must be 0 or omitted; aggregate later by requestId')
    }
    if (typeof flags['batch-id'] === 'string' && flags['batch-id'].trim() !== '') body.batchId = flags['batch-id'].trim()
    if (typeof flags['correlation-id'] === 'string' && flags['correlation-id'].trim() !== '') body.correlationId = flags['correlation-id'].trim()
    const connection = await connect(flags)
    // No plugin task/concurrency cap; one HTTP request is one finite transport segment (large batches can be
    // split across calls sharing batchId). Native scheduling may take longer than a small fixed batch.
    const value = await callBridge(connection, 'dispatch', body, 600_000)
    emit('dispatch', value)
    return value.errorCount > 0 ? 3 : 0
  }

  if (command === 'dispatch-status') {
    const batchId = typeof flags['batch-id'] === 'string' ? flags['batch-id'].trim() : (typeof flags['correlation-id'] === 'string' ? flags['correlation-id'].trim() : '')
    if (batchId === '') throw new CliError('BAD_USAGE', 'dispatch-status requires --batch-id <id> (or --correlation-id)')
    const connection = await connect(flags)
    const value = await callBridge(connection, 'dispatch-status', { batchId }, 30_000)
    emit('dispatch-status', value)
    return 0
  }

  if (command === 'messages') {
    let waitSeconds = 0
    if (flags.wait !== undefined) {
      const rawWait = Number(flags.wait)
      if (!Number.isFinite(rawWait)) throw new CliError('BAD_USAGE', '--wait must be a number of seconds (0..30, fractions allowed)')
      waitSeconds = Math.min(Math.max(Math.round(rawWait * 1000) / 1000, 0), 30)
    }
    const body = {
      afterCursor: numberFlag(flags, 'after-cursor', 0, 0, Number.MAX_SAFE_INTEGER),
      waitSeconds,
      limit: numberFlag(flags, 'limit', 50, 1, 100),
    }
    if (typeof flags['session-id'] === 'string') body.sessionId = flags['session-id']
    if (typeof flags['request-id'] === 'string') body.requestId = flags['request-id']
    if (typeof flags.kind === 'string') body.kind = flags.kind
    if (flags['include-acked'] === true) body.includeAcked = true
    const connection = await connect(flags)
    const value = await callBridge(connection, 'messages', body, waitSeconds * 1000 + 35_000)
    emit('messages', value)
    return value.timedOut === true ? 3 : 0
  }

  if (command === 'messages-ack') {
    const messageIds = []
    if (typeof flags['message-id'] === 'string' && flags['message-id'].trim() !== '') messageIds.push(flags['message-id'].trim())
    if (typeof flags['message-ids'] === 'string') {
      for (const item of flags['message-ids'].split(',')) if (item.trim() !== '') messageIds.push(item.trim())
    }
    const body = {}
    if (messageIds.length > 0) body.messageIds = [...new Set(messageIds)]
    if (flags['up-to-cursor'] !== undefined) body.upToCursor = numberFlag(flags, 'up-to-cursor', 0, 0, Number.MAX_SAFE_INTEGER)
    if (body.messageIds === undefined && body.upToCursor === undefined) {
      throw new CliError('BAD_USAGE', 'messages-ack requires --message-id <id>, --message-ids <id,id,...>, or --up-to-cursor <n>')
    }
    const connection = await connect(flags)
    const value = await callBridge(connection, 'messages-ack', body, 30_000)
    emit('messages-ack', value)
    return 0
  }

  if (command === 'subscribe') {
    let waitSeconds = 0
    if (flags.wait !== undefined) {
      const rawWait = Number(flags.wait)
      if (!Number.isFinite(rawWait)) throw new CliError('BAD_USAGE', '--wait must be a number of seconds (0..30, fractions allowed)')
      waitSeconds = Math.min(Math.max(Math.round(rawWait * 1000) / 1000, 0), 30)
    }
    const body = {
      afterCursor: numberFlag(flags, 'after-cursor', 0, 0, Number.MAX_SAFE_INTEGER),
      waitSeconds,
      limit: numberFlag(flags, 'limit', 50, 1, 100),
    }
    if (typeof flags['session-id'] === 'string') body.sessionId = flags['session-id']
    if (typeof flags['request-id'] === 'string') body.requestId = flags['request-id']
    if (flags['include-acked'] === true) body.includeAcked = true
    const connection = await connect(flags)
    const value = await callBridge(connection, 'completions', body, waitSeconds * 1000 + 35_000)
    emit('subscribe', value)
    return value.timedOut === true ? 3 : 0
  }

  if (command === 'ack') {
    const eventIds = []
    if (typeof flags['event-id'] === 'string' && flags['event-id'].trim() !== '') eventIds.push(flags['event-id'].trim())
    if (typeof flags['event-ids'] === 'string') {
      for (const item of flags['event-ids'].split(',')) {
        if (item.trim() !== '') eventIds.push(item.trim())
      }
    }
    const body = {}
    if (eventIds.length > 0) body.eventIds = [...new Set(eventIds)]
    if (flags['up-to-cursor'] !== undefined) body.upToCursor = numberFlag(flags, 'up-to-cursor', 0, 0, Number.MAX_SAFE_INTEGER)
    if (body.eventIds === undefined && body.upToCursor === undefined) {
      throw new CliError('BAD_USAGE', 'ack requires --event-id <id>, --event-ids <id,id,...>, or --up-to-cursor <n>')
    }
    const connection = await connect(flags)
    const value = await callBridge(connection, 'completions-ack', body, 30_000)
    emit('ack', value)
    return 0
  }

  if (command === 'verify-history') {
    const id = typeof flags.id === 'string' ? flags.id : undefined
    if (id === undefined || id.trim() === '') {
      throw new CliError('BAD_USAGE', 'verify-history requires --id <full session id>')
    }
    const marker = typeof flags.marker === 'string' ? flags.marker : ''
    if (marker === '') throw new CliError('BAD_USAGE', 'verify-history requires --marker <exact text>')
    const limit = numberFlag(flags, 'limit', 100, 1, 200)
    const mustContain = typeof flags['assistant-contains'] === 'string' ? flags['assistant-contains'] : undefined

    const connection = await connect(flags)
    const value = await callBridge(connection, 'history', { target: id, limit }, 30_000)
    const messages = Array.isArray(value.messages) ? value.messages : []
    const historyLastSeq = Number.isFinite(Number(value.lastSeq)) ? Number(value.lastSeq) : null

    let userIndex = -1
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]
      if (message?.role === 'user' && typeof message.text === 'string' && message.text.includes(marker)) {
        userIndex = i
        break
      }
    }

    if (userIndex === -1) {
      emit('verify-history', {
        verified: false,
        sessionId: value.sessionId,
        title: value.title,
        marker,
        userMarkerOk: false,
        assistantFinalOk: false,
        assistantOk: false,
        terminalOk: false,
        assistantReply: null,
        assistantReplies: 0,
        terminal: { checked: false, ok: false, idle: null, running: null, lastSeq: null, historyLastSeq, seqAligned: false, errorCode: 'MARKER_NOT_FOUND' },
        errorCode: 'MARKER_NOT_FOUND',
        errorCodes: ['MARKER_NOT_FOUND'],
        total: value.total,
        messagesTail: messages.slice(-6),
      })
      return 2
    }

    // The marked user message is only the anchor. A "start"/partial assistant reply is not proof of
    // completion: collect assistant text after the anchor and before the next user message, then treat
    // the LAST assistant text as the final reply. The exact marker must appear in that final reply.
    let assistantFirst = null
    let assistantFinal = null
    let assistantReplies = 0
    let interveningUser = false
    for (let i = userIndex + 1; i < messages.length; i += 1) {
      const message = messages[i]
      if (message?.role === 'user') {
        interveningUser = true
        break
      }
      if (message?.role === 'assistant' && typeof message.text === 'string' && message.text.trim() !== '') {
        assistantReplies += 1
        if (assistantFirst === null) assistantFirst = message
        assistantFinal = message
      }
    }

    const userSeq = Number(messages[userIndex].seq ?? 0)
    const finalSeq = assistantFinal === null ? undefined : Number(assistantFinal.seq ?? 0)
    const seqAfterUser = assistantFinal !== null && Number.isFinite(finalSeq) && finalSeq > userSeq
    const markerInFinal = assistantFinal !== null && assistantFinal.text.includes(marker)
    const containsOk = mustContain === undefined || (assistantFinal !== null && assistantFinal.text.includes(mustContain))
    const assistantFinalOk = !interveningUser && assistantFinal !== null && seqAfterUser && markerInFinal && containsOk

    const errors = []
    if (interveningUser) errors.push('INTERVENING_USER_MESSAGE')
    if (assistantFinal === null) errors.push('ASSISTANT_FINAL_NOT_FOUND')
    else if (!seqAfterUser) errors.push('ASSISTANT_FINAL_BEFORE_USER')
    else {
      if (!markerInFinal) errors.push('ASSISTANT_FINAL_MARKER_NOT_FOUND')
      if (!containsOk) errors.push('ASSISTANT_FINAL_CONTAINS_MISSING')
    }

    // Terminal state is a separate, read-only check: the session must be idle (not running), and its
    // lastSeq must be at/after the final assistant reply and the history snapshot. This verifies an idle
    // terminal state, not a native turn/end reason; request/send receipts carry that stronger proof.
    let terminal = {
      checked: false, ok: false, idle: null, running: null, lastSeq: null, historyLastSeq, seqAligned: false,
      errorCode: null, detailCode: null,
    }
    try {
      const sessionValue = await callBridge(connection, 'session', { target: id }, 30_000)
      const info = sessionValue?.session ?? {}
      const idle = sessionValue?.idle === true
      const running = typeof info.running === 'boolean' ? info.running : (typeof sessionValue?.running === 'boolean' ? sessionValue.running : null)
      const lastSeq = Number.isFinite(Number(sessionValue?.lastSeq)) ? Number(sessionValue.lastSeq) : null
      // Sequence alignment is checked independently of the assistant-final verdict: when there is no
      // final reply (e.g. an intervening user), an otherwise consistent idle terminal snapshot is still
      // terminal-consistent; the assistant failure is reported separately.
      const seqAligned = lastSeq !== null
        && (finalSeq === undefined || (Number.isFinite(finalSeq) && lastSeq >= finalSeq))
        && (historyLastSeq === null || lastSeq >= historyLastSeq)
      const terminalOk = idle === true && running !== true && seqAligned
      terminal = { checked: true, ok: terminalOk, idle, running, lastSeq, historyLastSeq, seqAligned, errorCode: null, detailCode: null }
      if (!terminalOk) {
        if (idle !== true || running === true) {
          terminal.errorCode = 'TERMINAL_STATE_NOT_IDLE'
          errors.push('TERMINAL_STATE_NOT_IDLE')
        } else {
          terminal.errorCode = 'TERMINAL_STATE_SEQ_MISMATCH'
          errors.push('TERMINAL_STATE_SEQ_MISMATCH')
        }
      }
    } catch (error) {
      const detailCode = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,60}$/.test(error.code) ? error.code : 'TERMINAL_STATE_UNAVAILABLE'
      terminal.errorCode = 'TERMINAL_STATE_UNAVAILABLE'
      terminal.detailCode = detailCode === 'TERMINAL_STATE_UNAVAILABLE' ? 'READ_FAILED' : detailCode
      errors.push('TERMINAL_STATE_UNAVAILABLE')
    }

    const terminalOk = terminal.ok === true
    const verified = assistantFinalOk && terminalOk
    const result = {
      verified,
      sessionId: value.sessionId,
      title: value.title,
      marker,
      userMarkerOk: true,
      userMessage: { seq: messages[userIndex].seq, text: messages[userIndex].text },
      assistantReply: assistantFinal === null ? null : { seq: assistantFinal.seq, text: assistantFinal.text },
      assistantReplies,
      assistantStartReply: assistantFirst === null ? null : { seq: assistantFirst.seq, text: assistantFirst.text },
      assistantFinalOk,
      assistantOk: assistantFinalOk,
      terminalOk,
      terminal,
      interveningUser,
      errorCode: verified ? null : (errors[0] ?? 'VERIFICATION_FAILED'),
      errorCodes: verified ? [] : errors,
      total: value.total,
    }
    emit('verify-history', result)
    return verified ? 0 : 2
  }

  throw new CliError('BAD_USAGE', `unknown command: ${command} (try --help)`)
}

main().then((code) => {
  process.exitCode = code
}).catch((error) => {
  const command = process.argv[2] ?? '(none)'
  if (error instanceof CliError) {
    emitError(command, error)
    process.exitCode = error.exitCode
    return
  }
  emitError(command, new CliError('UNEXPECTED', error?.message ?? String(error)))
  process.exitCode = 1
})
