#!/usr/bin/env node
/**
 * Minimal Skill-bundled direct HTTP caller for dsh-dot-bridge.
 *
 * One short-lived process per call; no daemon, no window, no persistent service, no installation step
 * beyond the companion Skill itself. It only talks to 127.0.0.1, reads the canonical local endpoint file
 * and token internally, and never prints/argv/logs the token or adds it to model context.
 *
 * Usage:
 *   node scripts/dot-http.mjs <action> [--request-file <json>] [--body <json-object>] [--timeout-ms <n>]
 *   node scripts/dot-http.mjs status
 *   node scripts/dot-http.mjs doctor
 *   node scripts/dot-http.mjs messages --body '{"afterCursor":0,"waitSeconds":20}'
 *   node scripts/dot-http.mjs messages-ack --body '{"messageIds":["msg-..."]}'
 *   node scripts/dot-http.mjs send --request-file payload.json
 *
 * Data dir discovery: DSH_DOT_BRIDGE_DIR, else DSH_HOME/data/dot-dsh-bridge, else ~/.dsh/data/dot-dsh-bridge.
 * For multi-host aliases (DSH_DOT_HOSTS_FILE), --wait convenience, or the full command surface, use the
 * bundled full client: node client/dot-bridge.mjs <command> --host <alias> ...
 *
 * This script does not discover remote computers, phones, cloud Dot, or cloud relays. Cloud Dot must run
 * through an already-connected local executor/agent on the selected computer; 127.0.0.1 is not reachable
 * from a phone or the cloud directly.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const BRIDGE_ID = 'dsh-dot-bridge'
const DATA_DIR = 'dot-dsh-bridge'
const ACTIONS = new Set([
  'status', 'list', 'resolve', 'send', 'history', 'session', 'request', 'create', 'workspaces',
  'control', 'control-status', 'queue', 'doctor', 'dispatch', 'dispatch-status', 'models', 'select-model',
  'completions', 'completions-ack', 'messages', 'messages-ack',
])
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

function fail(code, message, exitCode = 1) {
  console.log(JSON.stringify({ ok: false, command: 'dot-http', error: { code, message } }))
  process.exit(exitCode)
}

function dataDir() {
  const envDir = process.env.DSH_DOT_BRIDGE_DIR
  if (typeof envDir === 'string' && envDir.trim() !== '') return resolve(envDir.trim())
  const envHome = process.env.DSH_HOME
  const dshHome = typeof envHome === 'string' && envHome.trim() !== '' ? envHome.trim() : join(homedir(), '.dsh')
  return join(dshHome, 'data', DATA_DIR)
}

function normalizeForCompare(p) {
  const normalized = resolve(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function assertRealDir(dir) {
  if (!existsSync(dir)) fail('BRIDGE_NOT_ACTIVE', 'local bridge data directory not found; plugin may not be active or DSH_HOME differs')
  let st
  try { st = lstatSync(dir) } catch { fail('BRIDGE_DIR_UNSAFE', 'cannot inspect local bridge data directory') }
  if (st.isSymbolicLink() || !st.isDirectory()) fail('BRIDGE_DIR_UNSAFE', 'bridge data directory must be a real directory')
  let real
  try { real = realpathSync(dir) } catch { fail('BRIDGE_DIR_UNSAFE', 'cannot resolve bridge data directory') }
  if (!samePath(real, dir)) fail('BRIDGE_DIR_UNSAFE', 'bridge data directory resolves through a symlink/reparse point')
  return { dir, real }
}

function samePath(a, b) { return normalizeForCompare(a) === normalizeForCompare(b) }

function safeFile(file, realDir, label) {
  const target = resolve(file)
  if (!existsSync(target)) fail(label === 'token' ? 'TOKEN_MISSING' : 'BRIDGE_NOT_ACTIVE', `local bridge ${label} file not found`)
  let st
  try { st = lstatSync(target) } catch { fail('UNSAFE_BRIDGE_FILE', `cannot inspect local bridge ${label} file`) }
  if (st.isSymbolicLink() || !st.isFile()) fail('UNSAFE_BRIDGE_FILE', `bridge ${label} must be a regular file`)
  let real
  try { real = realpathSync(target) } catch { fail('UNSAFE_BRIDGE_FILE', `cannot resolve bridge ${label} file`) }
  if (!samePath(dirname(real), realDir)) fail('UNSAFE_BRIDGE_FILE', `bridge ${label} resolves outside the canonical data directory`)
  return target
}

function parseArgs(argv) {
  const action = argv[0]
  if (typeof action !== 'string' || action === '' || action === '--help' || action === '-h') {
    console.log('usage: node scripts/dot-http.mjs <action> [--request-file <json>] [--body <json-object>] [--timeout-ms <n>]')
    process.exit(action === '--help' || action === '-h' || action === undefined ? 0 : 1)
  }
  if (!ACTIONS.has(action)) fail('BAD_USAGE', `unsupported action; allowed: ${[...ACTIONS].join(', ')}`)
  let requestFile = null
  let bodyText = null
  let timeoutMs = 30_000
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--request-file') { requestFile = argv[++i]; if (typeof requestFile !== 'string' || requestFile === '') fail('BAD_USAGE', '--request-file requires a path') }
    else if (arg === '--body') { bodyText = argv[++i]; if (typeof bodyText !== 'string' || bodyText === '') fail('BAD_USAGE', '--body requires a JSON object string') }
    else if (arg === '--timeout-ms') { timeoutMs = Number(argv[++i]); if (!Number.isFinite(timeoutMs) || timeoutMs < 500 || timeoutMs > 900_000) fail('BAD_USAGE', '--timeout-ms must be 500..900000') }
    else fail('BAD_USAGE', `unexpected argument: ${arg}`)
  }
  let body = {}
  try {
    if (requestFile !== null) {
      const parsed = JSON.parse(readFileSync(resolve(requestFile), 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) fail('BAD_USAGE', 'request file must contain a JSON object')
      body = parsed
    }
    if (bodyText !== null) {
      const parsed = JSON.parse(bodyText)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) fail('BAD_USAGE', '--body must be a JSON object')
      body = parsed
    }
  } catch (error) {
    fail('BAD_USAGE', `cannot parse JSON request: ${error?.name ?? 'parse_error'}`)
  }
  // Long-poll/wait calls need a transport timeout above their server-side wait; bounded, never infinite.
  const waitSeconds = Number(body.waitSeconds)
  if (Number.isFinite(waitSeconds) && waitSeconds > 0) timeoutMs = Math.max(timeoutMs, Math.min(waitSeconds * 1000 + 40_000, 900_000))
  if (action === 'dispatch') timeoutMs = Math.max(timeoutMs, 600_000)
  return { action, body, timeoutMs }
}

function main() {
  const { action, body, timeoutMs } = parseArgs(process.argv.slice(2))
  const canonical = assertRealDir(dataDir())
  const endpointFile = safeFile(join(canonical.dir, 'endpoint.json'), canonical.real, 'endpoint')
  let endpoint
  try { endpoint = JSON.parse(readFileSync(endpointFile, 'utf8')) } catch { fail('ENDPOINT_INVALID', 'cannot parse local endpoint file') }
  if (endpoint === null || typeof endpoint !== 'object' || endpoint.bridge !== BRIDGE_ID || endpoint.host !== '127.0.0.1'
    || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
    fail('ENDPOINT_INVALID', 'local endpoint file is not a valid loopback dsh-dot-bridge endpoint')
  }
  const tokenFile = safeFile(join(canonical.dir, 'token'), canonical.real, 'token')
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!/^[0-9a-f]{64}$/.test(token)) fail('TOKEN_INVALID', 'local bridge token file does not contain a 64-hex token')

  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  const req = httpRequest({
    agent: false,
    host: '127.0.0.1', port: endpoint.port, path: `/v1/${action}`, method: 'POST',
    headers: {
      'content-type': 'application/json', 'content-length': payload.length,
      authorization: `Bearer ${token}`, host: `127.0.0.1:${endpoint.port}`, connection: 'close',
    },
  }, (res) => {
    const chunks = []
    let total = 0
    res.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_RESPONSE_BYTES) { req.destroy(); fail('RESPONSE_TOO_LARGE', 'bridge response exceeded local client bound') }
      chunks.push(chunk)
    })
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let parsed
      try { parsed = JSON.parse(text) } catch { fail('BAD_RESPONSE', `bridge returned non-JSON response (HTTP ${res.statusCode})`, res.statusCode >= 400 ? 2 : 1) }
      // Never print headers/token; only the bridge JSON response.
      if (parsed?.ok === true && res.statusCode === 200) {
        console.log(JSON.stringify({ ok: true, command: action, ...parsed.value }, null, 2))
        process.exitCode = 0
      } else {
        console.log(JSON.stringify({ ok: false, command: action, error: parsed?.error ?? { code: 'BRIDGE_ERROR', message: 'bridge returned an error' }, httpStatus: res.statusCode }, null, 2))
        process.exitCode = 2
      }
    })
  })
  req.setTimeout(timeoutMs, () => { req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })) })
  req.on('error', (error) => {
    fail(error?.code === 'TIMEOUT' ? 'TIMEOUT' : 'TRANSPORT_ERROR', `local bridge transport failed (${error?.code ?? 'network_error'})`, 1)
  })
  req.end(payload)
}

main()
