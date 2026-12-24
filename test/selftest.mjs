#!/usr/bin/env node
/**
 * selftest.mjs — 离线 mock 自检（不是 live 验收！）
 *
 * 用假的 sessionController + 真实的 plugin/dsh-dot-bridge.mjs + 真实的 client/dot-bridge.mjs 子进程，
 * 在临时目录里起真实的 127.0.0.1 回环服务，验证：
 *   - 未认证请求 401、错误 Host 403、错误方法 405、未知端点 404、认证失败限速 429；
 *   - 精确标题/完整 ID 解析；标题子串被拒绝（TARGET_NOT_FOUND）；重复标题被拒绝（AMBIGUOUS_TARGET）；
 *   - deny 名单（受保护合成会话）被拒绝（TARGET_DENIED），忙碌会话被拒绝（SESSION_BUSY），且都不会触发 prompt；
 *   - send 用唯一 requestId 走 queue 模式，只按 rpcId 归属回复，并等到同一 turn 的 turn/end(completed)；
 *   - 幂等：同 requestId 重复发送不会再次 prompt（重放已完成/超时），冲突 payload 返回 REQUEST_ID_CONFLICT；
 *     超时后重试只继续轮询；并发同 requestId 去重；并发不同 requestId 返回 BRIDGE_BUSY；
 *     落盘状态不含正文（只含 hash）；pending_prompt/uncertain/store 损坏一律 fail closed；
 *   - 归属：缺少 rpcId 时绝不用同正文兜底；同 turn 内出现其他真人 user 消息时返回 correlation_conflict；
 *   - 客户端只读规范 token 路径（忽略 endpoint.json 的 tokenFile），拒绝目录外 endpoint 文件；
 *   - Windows 数据目录 ACL 预检缺失/含非白名单主体时插件 fail closed（不写 token、不起监听）；
 *   - 审计日志只含白名单脱敏元数据（不含正文/标题/token）。
 *
 * 关键：客户端子进程必须用【异步 spawn】并给每个调用设置 deadline；否则同进程里的 mock HTTP
 * 服务事件循环被 spawnSync 阻塞，客户端请求必然超时死锁。
 * 另外在受限 shell 沙箱里子进程管道（pipe）会 EPERM，因此子进程 stdout/stderr 重定向到临时文件
 * 再读取（仍是异步 spawn + deadline，且能拿到退出码与完整输出）。
 *
 * 运行：node test/selftest.mjs   （退出码 0 = mock 自检通过；1 = 失败）
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_PATH = resolve(HERE, '..', 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(HERE, '..', 'client', 'dot-bridge.mjs')

const TEST_ID = 'session-synthetic-primary'
const TEST_TITLE = '合成测试对话'
const PROTECTED_ID = 'session-synthetic-protected'
const PROTECTED_TITLE = '受保护合成会话'
const DUP_TITLE = '重复标题'
const SLOW_ID = 'session-slow-reply'
const CONCURRENT_ID = 'session-concurrent-reply'
const BUSY2_ID = 'session-busy-concurrent'
const OMIT_ID = 'session-omit-rpcid'
const FOREIGN_ID = 'session-foreign-same-turn'
const FOREIGN_BEFORE_ID = 'session-foreign-before-user'
const BUSY_ID = 'session-busy-running'

const TEST_ID_LIST = [
  TEST_ID, 'session-dup-a', 'session-dup-b', PROTECTED_ID, SLOW_ID, CONCURRENT_ID,
  BUSY2_ID, OMIT_ID, FOREIGN_ID, FOREIGN_BEFORE_ID, BUSY_ID,
]

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function normalizeForCompare(p) {
  const normalized = resolve(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

// ---------------------------------------------------------------------------
// 假的 sessionController（只实现桥用到的 list / inspect / prompt）
// 事件顺序与真实 DSH 0.1.2/0.2.0 agent loop 一致：
//   turn/start -> step/start -> user/message -> assistant/message -> step/end -> turn/end
// ---------------------------------------------------------------------------
function createFakeController() {
  const sessions = new Map()
  const events = new Map()
  const prompts = []
  const timers = new Set()
  let clock = 1_700_000_000_000

  function nextSeq(list) {
    let max = 0
    for (const event of list) {
      const seq = Number(event?.seq ?? 0)
      if (Number.isFinite(seq) && seq > max) max = seq
    }
    return max + 1
  }

  function addSession(sessionId, title, cwd, options = {}) {
    const session = {
      sessionId,
      title,
      running: options.running === true,
      blank: false,
      cwd,
      updatedAt: clock,
      replyFactory: options.replyFactory ?? ((text) => `MOCK_REPLY for: ${text}`),
      replyDelayMs: options.replyDelayMs ?? 120,
      rpcIdMode: options.rpcIdMode ?? 'normal',
      foreignSameTurn: options.foreignSameTurn === true,
      foreignBeforeOurUser: options.foreignBeforeOurUser === true,
      promptThrow: options.promptThrow === true,
      turnCount: 1,
    }
    sessions.set(sessionId, session)
    const list = []
    let seq = 0
    list.push({ type: 'turn/start', seq: seq++, time: clock, data: { turn: 1 } })
    list.push({ type: 'step/start', seq: seq++, time: clock, data: { turn: 1, step: 1 } })
    list.push({
      type: 'user/message',
      seq: seq++,
      time: clock,
      data: {
        id: 'seed-user',
        role: 'user',
        content: [{ type: 'text', text: `seed prompt for ${title}` }],
        source: { kind: 'user' },
      },
    })
    list.push({
      type: 'assistant/message',
      seq: seq++,
      time: clock,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'seed-assistant',
          role: 'assistant',
          content: [{ type: 'text', text: `seed reply for ${title}` }],
          source: { kind: 'model', provider: 'mock', model: 'mock' },
        },
      },
    })
    list.push({ type: 'step/end', seq: seq++, time: clock, data: { turn: 1, step: 1 } })
    list.push({ type: 'turn/end', seq: seq++, time: clock, data: { turn: 1, reason: { kind: 'completed' } } })
    events.set(sessionId, list)
    return sessionId
  }

  function clearTimers() {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }

  return {
    prompts,
    addSession,
    clearTimers,
    async list(_request, _signal) {
      return {
        items: [...sessions.values()].map((s) => ({
          sessionId: s.sessionId,
          updatedAt: s.updatedAt,
          running: s.running,
          blank: s.blank,
          cwd: s.cwd,
          projections: { asOfSeq: 0, values: { title: s.title } },
        })),
      }
    },
    async inspect(sessionId, _signal) {
      const list = events.get(sessionId)
      if (list === undefined) throw new Error(`fake inspect: unknown session ${sessionId}`)
      return { meta: { id: sessionId }, inheritedEventCount: 0, events: list.slice() }
    },
    async prompt(request, _signal) {
      const id = request.sessionId
      const session = sessions.get(id)
      const list = events.get(id)
      if (session === undefined || list === undefined) throw new Error(`fake prompt: unknown session ${id}`)
      const text = (Array.isArray(request.content) ? request.content : [])
        .filter((part) => part !== null && typeof part === 'object' && part.type === 'text')
        .map((part) => String(part.text ?? ''))
        .join('')
      prompts.push({ sessionId: id, requestId: request.requestId, mode: request.mode, text, at: Date.now() })
      if (session.promptThrow) throw new Error('mock prompt failure')

      const turn = session.turnCount + 1
      session.turnCount = turn
      let seq = nextSeq(list)
      list.push({ type: 'turn/start', seq: seq++, time: clock + 1, data: { turn } })
      list.push({ type: 'step/start', seq: seq++, time: clock + 1, data: { turn, step: 1 } })
      if (session.foreignBeforeOurUser) {
        list.push({
          type: 'user/message',
          seq: seq++,
          time: clock + 1,
          data: {
            id: `foreign-before-${seq}`,
            role: 'user',
            content: [{ type: 'text', text: 'unrelated queued user message before ours' }],
            source: { kind: 'user', rpcId: `other-user-${turn}` },
          },
        })
      }
      const source = session.rpcIdMode === 'omit'
        ? { kind: 'user' }
        : session.rpcIdMode === 'wrong'
          ? { kind: 'user', rpcId: `wrong-${request.requestId}` }
          : { kind: 'user', rpcId: request.requestId }
      list.push({
        type: 'user/message',
        seq: seq++,
        time: clock + 2,
        data: {
          id: `m-${seq}`,
          role: 'user',
          content: [{ type: 'text', text }],
          source,
        },
      })
      if (session.foreignSameTurn) {
        list.push({
          type: 'user/message',
          seq: seq++,
          time: clock + 2,
          data: {
            id: `foreign-after-${seq}`,
            role: 'user',
            content: [{ type: 'text', text: 'unrelated queued user message in same turn' }],
            source: { kind: 'user', rpcId: `other-user-after-${turn}` },
          },
        })
      }

      session.running = true
      session.lastPromptText = text
      const replyText = session.replyFactory(text, request.requestId)
      const timer = setTimeout(() => {
        const s = sessions.get(id)
        const l = events.get(id)
        if (s === undefined || l === undefined) return
        let assistantSeq = nextSeq(l)
        l.push({
          type: 'assistant/message',
          seq: assistantSeq++,
          time: clock + 20,
          data: {
            turn,
            step: 1,
            message: {
              id: `a-${assistantSeq}`,
              role: 'assistant',
              content: [{ type: 'text', text: replyText }],
              source: { kind: 'model', provider: 'mock', model: 'mock' },
            },
          },
        })
        l.push({ type: 'step/end', seq: assistantSeq++, time: clock + 20, data: { turn, step: 1 } })
        l.push({ type: 'turn/end', seq: assistantSeq++, time: clock + 30, data: { turn, reason: { kind: 'completed' } } })
        s.running = false
        s.updatedAt = clock + 1000
      }, session.replyDelayMs)
      timers.add(timer)
      timer.unref?.()
      return { accepted: true }
    },
  }
}

// ---------------------------------------------------------------------------
// 原始 HTTP（绕过客户端，直接验证服务端安全栅栏）
// ---------------------------------------------------------------------------
function rawRequest(port, { method = 'POST', path = '/v1/status', headers = {}, body = '{}' } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const data = Buffer.from(body, 'utf8')
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        'content-type': 'application/json',
        'content-length': data.length,
        ...headers,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed
        try { parsed = JSON.parse(text) } catch { parsed = undefined }
        resolvePromise({ status: res.statusCode, text, json: parsed })
      })
    })
    req.on('error', rejectPromise)
    req.end(data)
  })
}

// ---------------------------------------------------------------------------
// 测试主流程
// ---------------------------------------------------------------------------
async function run() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-dot-bridge-selftest-'))
  const results = []
  const clientCallRecords = []
  let clientCallCounter = 0
  const disposers = []

  const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
  const { apply, __test } = plugin

  function writeTestPreflight(dataDir, overrides = {}) {
    mkdirSync(dataDir, { recursive: true })
    if (process.platform !== 'win32') return
    const currentUserSid = __test.currentWindowsUserSid()
    const entries = [
      { sid: currentUserSid, access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-18', access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-32-544', access: 'Allow', inherited: false, rights: 'FullControl' },
    ]
    const payload = {
      schema: 1,
      bridge: 'dsh-dot-bridge',
      dataDir: realpathSync(dataDir),
      currentUserSid,
      inheritanceDisabled: true,
      entries,
      verifiedAt: new Date().toISOString(),
      installer: 'test/selftest.mjs (mock preflight)',
      ...overrides,
    }
    writeFileSync(join(dataDir, __test.PREFLIGHT_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  }

  function startBridgeInstance(dataDir, controller, extraConfig = {}) {
    const localDisposers = []
    const host = {
      sessionController: controller,
      effect(fn, _label) {
        const disposer = fn()
        if (typeof disposer === 'function') {
          localDisposers.push(disposer)
          disposers.push(disposer)
        }
        return disposer
      },
    }
    const ctx = {
      inject(_services, callback) {
        callback(host)
      },
    }
    apply(ctx, { dataDir, denySessionIds: [PROTECTED_ID], ...extraConfig })
    return {
      dispose() {
        for (const dispose of localDisposers.splice(0)) {
          try { dispose() } catch { /* 忽略 */ }
        }
      },
    }
  }

  async function waitForEndpoint(endpointFile, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (existsSync(endpointFile)) return true
      await sleep(25)
    }
    return existsSync(endpointFile)
  }

  // 异步 spawn + 文件重定向 + 有界 deadline；绝不阻塞同进程的 mock HTTP server。
  function runClient(args, options = {}) {
    const dshHome = options.dshHome ?? mainFakeDshHome
    const commandTimeoutMs = options.timeoutMs ?? 20_000
    const callId = ++clientCallCounter
    const outFile = join(tmpRoot, `client-${callId}.out`)
    const errFile = join(tmpRoot, `client-${callId}.err`)
    const env = { ...process.env, DSH_HOME: dshHome }
    delete env.DSH_DOT_BRIDGE_DIR
    return new Promise((resolvePromise) => {
      let finished = false
      let timedOut = false
      let spawnError
      let fdOut
      let fdErr
      let child
      let deadlineTimer
      const finish = (code, signal) => {
        if (finished) return
        finished = true
        clearTimeout(deadlineTimer)
        let stdout = ''
        let stderr = ''
        try { stdout = readFileSync(outFile, 'utf8') } catch { /* 忽略 */ }
        try { stderr = readFileSync(errFile, 'utf8') } catch { /* 忽略 */ }
        let parsed
        try { parsed = JSON.parse(stdout) } catch { parsed = undefined }
        const record = {
          callId, args, code, signal, timedOut, spawnError: spawnError?.message, stdout, stderr, parsed,
          timeoutMs: commandTimeoutMs,
        }
        clientCallRecords.push(record)
        resolvePromise(record)
      }
      try {
        fdOut = openSync(outFile, 'w')
        fdErr = openSync(errFile, 'w')
        child = spawn(process.execPath, [CLIENT_PATH, ...args], {
          env,
          windowsHide: true,
          stdio: ['ignore', fdOut, fdErr],
        })
      } catch (error) {
        spawnError = error
        try { if (fdOut !== undefined) closeSync(fdOut) } catch { /* 忽略 */ }
        try { if (fdErr !== undefined) closeSync(fdErr) } catch { /* 忽略 */ }
        finish(null, null)
        return
      }
      try { closeSync(fdOut) } catch { /* 忽略 */ }
      try { closeSync(fdErr) } catch { /* 忽略 */ }

      deadlineTimer = setTimeout(() => {
        timedOut = true
        try { child.kill() } catch { /* 忽略 */ }
        // 给被杀进程一点时间 settle；仍不 settle 就强制结束本调用记录。
        setTimeout(() => finish('timeout', null), 1500).unref?.()
      }, commandTimeoutMs)

      child.on('error', (error) => {
        spawnError = error
        finish(null, null)
      })
      child.on('close', (code, signal) => finish(code, signal))
    })
  }

  function clientArgsForSend(args) {
    const idx = args.indexOf('--wait')
    let wait = 120
    if (idx !== -1 && args[idx + 1] !== undefined) wait = Number(args[idx + 1])
    if (!Number.isFinite(wait)) wait = 120
    return { timeoutMs: Math.max(20_000, wait * 1000 + 70_000) }
  }

  async function sendClient(args, options = {}) {
    const timeoutOptions = { ...options, ...clientArgsForSend(args) }
    return runClient(['send', ...args], timeoutOptions)
  }

  async function test(name, fn) {
    clientCallRecords.length = 0
    try {
      const detail = await fn()
      results.push({ name, ok: true, detail })
      console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ''}`)
    } catch (error) {
      results.push({ name, ok: false, error })
      const calls = clientCallRecords.map((c) => ({
        args: c.args,
        code: c.code,
        timedOut: c.timedOut,
        spawnError: c.spawnError,
        stdout: c.stdout.slice(0, 4000),
        stderr: c.stderr.slice(0, 2000),
      }))
      throw Object.assign(error, { testName: name, clientCalls: calls })
    }
  }

  // ---- setup main fake environment -----------------------------------------
  const mainFakeDshHome = join(tmpRoot, 'dsh-home')
  const dataDir = join(mainFakeDshHome, 'data', 'dot-dsh-bridge')
  writeTestPreflight(dataDir)
  const fake = createFakeController()
  const replyTextFor = (text) => `已收到并回复：${text}`
  fake.addSession(TEST_ID, TEST_TITLE, join(tmpRoot, 'workspaces', 'synthetic-primary'), { replyFactory: replyTextFor })
  fake.addSession('session-dup-a', DUP_TITLE, 'C:\\tmp\\a', { replyFactory: () => 'dup-a reply' })
  fake.addSession('session-dup-b', DUP_TITLE, 'C:\\tmp\\b', { replyFactory: () => 'dup-b reply' })
  fake.addSession(PROTECTED_ID, PROTECTED_TITLE, join(tmpRoot, 'workspaces', 'synthetic-protected'), { replyFactory: () => 'should never be sent' })
  fake.addSession(SLOW_ID, '慢回复会话', 'C:\\tmp\\slow', {
    replyFactory: (text) => `慢回复：${text}`,
    replyDelayMs: 1500,
  })
  fake.addSession(CONCURRENT_ID, '并发同请求会话', 'C:\\tmp\\concurrent', {
    replyFactory: (text) => `并发回复：${text}`,
    replyDelayMs: 600,
    rpcIdMode: 'normal',
  })
  fake.addSession(BUSY2_ID, '并发占用会话', 'C:\\tmp\\busy2', {
    replyFactory: (text) => `占用回复：${text}`,
    replyDelayMs: 3000,
  })
  fake.addSession(OMIT_ID, '无rpcId会话', 'C:\\tmp\\omit', {
    replyFactory: (text) => `no-rpc-reply:${text}`,
    replyDelayMs: 120,
    rpcIdMode: 'omit',
  })
  fake.addSession(FOREIGN_ID, '同回合干扰会话', 'C:\\tmp\\foreign', {
    replyFactory: (text) => `foreign-reply:${text}`,
    replyDelayMs: 120,
    foreignSameTurn: true,
  })
  fake.addSession(FOREIGN_BEFORE_ID, '前序排队干扰会话', 'C:\\tmp\\foreign-before', {
    replyFactory: (text) => `foreign-before-reply:${text}`,
    replyDelayMs: 120,
    foreignBeforeOurUser: true,
  })
  fake.addSession(BUSY_ID, '忙碌会话', 'C:\\tmp\\busy', {
    running: true,
    replyFactory: () => 'should never be sent while busy',
  })

  const mainBridge = startBridgeInstance(dataDir, fake)
  const endpointFile = join(dataDir, 'endpoint.json')
  assert.ok(await waitForEndpoint(endpointFile), 'endpoint.json should be written after plugin start')
  const endpointText = readFileSync(endpointFile, 'utf8')
  const endpoint = JSON.parse(endpointText)
  assert.equal(endpoint.host, '127.0.0.1')
  assert.ok(Number.isInteger(endpoint.port) && endpoint.port > 0)
  assert.equal(endpoint.token, undefined, 'token must not be embedded in endpoint.json')
  assert.equal(endpoint.tokenFile, undefined, 'endpoint.json should not advertise a token path')
  const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.ok(!endpointText.includes(token), 'endpoint.json must not contain the token value')

  const promptsFor = (sessionId) => fake.prompts.filter((p) => p.sessionId === sessionId)

  try {
    await test('01 server security fences (401/403/405/404)', async () => {
      const noAuth = await rawRequest(endpoint.port, { headers: { host: `127.0.0.1:${endpoint.port}` } })
      assert.equal(noAuth.status, 401, 'missing bearer token must be 401')
      assert.equal(noAuth.json?.error?.code, 'UNAUTHORIZED')
      const wrongHost = await rawRequest(endpoint.port, {
        headers: { host: 'evil.example:80', authorization: `Bearer ${token}` },
      })
      assert.equal(wrongHost.status, 403, 'unexpected Host must be 403')
      const crossOrigin = await rawRequest(endpoint.port, {
        headers: { host: `127.0.0.1:${endpoint.port}`, authorization: `Bearer ${token}`, origin: 'http://evil.example' },
      })
      assert.equal(crossOrigin.status, 403, 'unexpected Origin must be 403')
      const getMethod = await rawRequest(endpoint.port, {
        method: 'GET',
        headers: { host: `127.0.0.1:${endpoint.port}`, authorization: `Bearer ${token}` },
        body: '',
      })
      assert.equal(getMethod.status, 405, 'GET must be 405')
      const unknownPath = await rawRequest(endpoint.port, {
        path: '/v1/exec',
        headers: { host: `127.0.0.1:${endpoint.port}`, authorization: `Bearer ${token}` },
      })
      assert.equal(unknownPath.status, 404, 'unknown endpoint must be 404')
      return 'raw HTTP fences ok'
    })

    await test('02 status + list + exact target resolution (one-session matching)', async () => {
      const status = await runClient(['status'])
      assert.equal(status.code, 0, `status failed: ${status.stdout}${status.stderr}`)
      assert.equal(status.parsed?.ok, true)
      assert.equal(status.parsed?.bridge, 'dsh-dot-bridge')
      assert.equal(status.parsed?.host, '127.0.0.1')

      const list = await runClient(['list', '--query', '测试'])
      assert.equal(list.code, 0, `list failed: ${list.stdout}${list.stderr}`)
      assert.ok(list.parsed.sessions.some((s) => s.sessionId === TEST_ID && s.title === TEST_TITLE))

      const resolvedByTitle = await runClient(['resolve', '--title', TEST_TITLE])
      assert.equal(resolvedByTitle.code, 0, resolvedByTitle.stdout)
      assert.equal(resolvedByTitle.parsed.targetKind, 'title')
      assert.equal(resolvedByTitle.parsed.session.sessionId, TEST_ID)

      const resolvedById = await runClient(['resolve', '--id', TEST_ID])
      assert.equal(resolvedById.code, 0, resolvedById.stdout)
      assert.equal(resolvedById.parsed.targetKind, 'id')
      assert.equal(resolvedById.parsed.session.sessionId, TEST_ID)

      const substring = await runClient(['resolve', '--title', '测试'])
      assert.equal(substring.code, 2, substring.stdout)
      assert.equal(substring.parsed.error.code, 'TARGET_NOT_FOUND')
      return 'title/id exact match; substring rejected'
    })

    await test('03 ambiguous title and protected synthetic target never prompt', async () => {
      const before = fake.prompts.length
      const ambiguous = await sendClient(['--title', DUP_TITLE, '--text', '歧义测试', '--wait', '5'])
      assert.equal(ambiguous.code, 2, ambiguous.stdout)
      assert.equal(ambiguous.parsed.error.code, 'AMBIGUOUS_TARGET')
      assert.equal(fake.prompts.length, before, 'ambiguous target must not prompt any session')

      const denied = await sendClient(['--id', PROTECTED_ID, '--text', '绝不该发送', '--wait', '5'])
      assert.equal(denied.code, 2, denied.stdout)
      assert.equal(denied.parsed.error.code, 'TARGET_DENIED')
      assert.equal(fake.prompts.length, before, 'denied target must not prompt any session')

      const deniedByTitle = await runClient(['resolve', '--title', PROTECTED_TITLE])
      assert.equal(deniedByTitle.code, 2, deniedByTitle.stdout)
      assert.equal(deniedByTitle.parsed.error.code, 'TARGET_DENIED')
      assert.equal(fake.prompts.length, before)
      return 'no prompts for ambiguous/denied targets'
    })

    await test('04 running session is rejected before prompt (SESSION_BUSY)', async () => {
      const before = promptsFor(BUSY_ID).length
      const busy = await sendClient(['--id', BUSY_ID, '--text', '忙碌测试', '--wait', '1'])
      assert.equal(busy.code, 2, busy.stdout)
      assert.equal(busy.parsed.error.code, 'SESSION_BUSY')
      assert.equal(promptsFor(BUSY_ID).length, before, 'busy target must not prompt')
      return 'running target refused'
    })

    let sentText
    let sentRequestId
    await test('05 send completes via exact rpcId/turn correlation; history/verify/session read back', async () => {
      const marker = 'DSH_DOT_BRIDGE_OK_1224'
      sentText = `桥接自检消息 ${marker}`
      const before = promptsFor(TEST_ID).length
      const send = await sendClient(['--title', TEST_TITLE, '--text', sentText, '--wait', '20'])
      assert.equal(send.code, 0, `send failed: ${send.stdout}${send.stderr}`)
      assert.equal(send.parsed.ok, true)
      assert.equal(send.parsed.status, 'completed')
      assert.equal(send.parsed.sessionId, TEST_ID)
      assert.equal(send.parsed.title, TEST_TITLE)
      assert.match(send.parsed.requestId, /^dot-[0-9a-f-]{36}$/)
      assert.equal(send.parsed.reply, replyTextFor(sentText))
      assert.equal(send.parsed.timedOut, false)
      assert.equal(send.parsed.turnEnded, true)
      assert.equal(send.parsed.turnReasonKind, 'completed')
      assert.equal(promptsFor(TEST_ID).length, before + 1, 'exactly one prompt should have been sent')
      const prompt = promptsFor(TEST_ID).at(-1)
      assert.equal(prompt.mode, 'queue')
      assert.equal(prompt.text, sentText)
      assert.equal(prompt.requestId, send.parsed.requestId)
      sentRequestId = send.parsed.requestId

      const history = await runClient(['history', '--id', TEST_ID, '--limit', '20'])
      assert.equal(history.code, 0, history.stdout)
      const userRows = history.parsed.messages.filter((m) => m.role === 'user' && m.text.includes(marker))
      const assistantRows = history.parsed.messages.filter((m) => m.role === 'assistant' && m.text === replyTextFor(sentText))
      assert.equal(userRows.length, 1, 'new user message should be in history')
      assert.equal(assistantRows.length, 1, 'new assistant reply should be in history')
      assert.ok(assistantRows[0].seq > userRows[0].seq, 'assistant reply seq should be after user message')
      assert.equal(userRows[0].rpcId, sentRequestId, 'history should expose exact rpcId')

      const verified = await runClient(['verify-history', '--id', TEST_ID, '--marker', marker])
      assert.equal(verified.code, 0, verified.stdout)
      assert.equal(verified.parsed.verified, true)
      assert.equal(verified.parsed.sessionId, TEST_ID)
      assert.equal(verified.parsed.userMessage.text, sentText)
      assert.equal(verified.parsed.assistantReply.text, replyTextFor(sentText))

      const session = await runClient(['session', '--id', TEST_ID])
      assert.equal(session.code, 0, session.stdout)
      assert.equal(session.parsed.session.sessionId, TEST_ID)
      assert.equal(session.parsed.idle, true)
      assert.ok(session.parsed.lastSeq >= 0)
      return `requestId=${sentRequestId}`
    })

    await test('06 duplicate replay: same requestId+target+text never re-prompts; reply re-read; store has no content', async () => {
      const dupText = '幂等重放消息 DUP_REPLAY'
      const requestId = 'dot-dup-replay-1'
      const before = promptsFor(TEST_ID).length
      const first = await sendClient(['--id', TEST_ID, '--text', dupText, '--request-id', requestId, '--wait', '20'])
      assert.equal(first.code, 0, first.stdout)
      assert.equal(first.parsed.status, 'completed')
      assert.equal(first.parsed.requestId, requestId)
      assert.equal(promptsFor(TEST_ID).length, before + 1)

      const second = await sendClient(['--id', TEST_ID, '--text', dupText, '--request-id', requestId, '--wait', '20'])
      assert.equal(second.code, 0, second.stdout)
      assert.equal(second.parsed.status, 'completed')
      assert.equal(second.parsed.replay, true)
      assert.equal(second.parsed.deduplicated, true)
      assert.equal(second.parsed.reply, replyTextFor(dupText))
      assert.equal(promptsFor(TEST_ID).length, before + 1, 'duplicate must not call prompt again')

      const storeRaw = readFileSync(join(dataDir, __test.REQUEST_STORE_FILE), 'utf8')
      assert.ok(storeRaw.includes(sha256Hex(dupText)), 'store should contain text hash')
      assert.ok(!storeRaw.includes(dupText), 'store must not contain message text')
      assert.ok(!storeRaw.includes(replyTextFor(dupText)), 'store must not contain reply text')
      assert.ok(!storeRaw.includes(TEST_TITLE), 'store must not contain session title')

      const req = await runClient(['request', '--request-id', requestId])
      assert.equal(req.code, 0, req.stdout)
      assert.equal(req.parsed.state, 'completed')
      assert.equal(req.parsed.reply, replyTextFor(dupText))
      assert.equal(req.parsed.replyAvailable, true)
      return 'replayed without second prompt; persisted state has only hashes/metadata'
    })

    await test('07 same requestId with different payload is rejected (no prompt)', async () => {
      const requestId = 'dot-conflict-1'
      const before = promptsFor(TEST_ID).length
      const first = await sendClient(['--id', TEST_ID, '--text', '冲突基准消息', '--request-id', requestId, '--wait', '10'])
      assert.equal(first.code, 0, first.stdout)
      assert.equal(promptsFor(TEST_ID).length, before + 1)

      const conflictText = await sendClient(['--id', TEST_ID, '--text', '不同正文', '--request-id', requestId, '--wait', '0'])
      assert.equal(conflictText.code, 2, conflictText.stdout)
      assert.equal(conflictText.parsed.error.code, 'REQUEST_ID_CONFLICT')
      assert.equal(promptsFor(TEST_ID).length, before + 1, 'conflicting payload must not prompt')

      const conflictTarget = await sendClient(['--id', 'session-dup-a', '--text', '冲突基准消息', '--request-id', requestId, '--wait', '0'])
      assert.equal(conflictTarget.code, 2, conflictTarget.stdout)
      assert.equal(conflictTarget.parsed.error.code, 'REQUEST_ID_CONFLICT')
      assert.equal(promptsFor('session-dup-a').length, 0, 'conflicting target must not prompt')
      return 'conflict rejected with no extra prompt'
    })

    await test('08 timeout then retry same requestId resumes polling without re-prompt', async () => {
      const requestId = 'dot-timeout-retry-1'
      const text = '超时后重试 TIMEOUT_RETRY'
      const before = promptsFor(SLOW_ID).length
      const first = await sendClient(['--id', SLOW_ID, '--text', text, '--request-id', requestId, '--wait', '1'])
      assert.equal(first.code, 3, first.stdout)
      assert.equal(first.parsed.status, 'timeout')
      assert.equal(first.parsed.timedOut, true)
      assert.equal(promptsFor(SLOW_ID).length, before + 1)

      const retry = await sendClient(['--id', SLOW_ID, '--text', text, '--request-id', requestId, '--wait', '8'])
      assert.equal(retry.code, 0, retry.stdout)
      assert.equal(retry.parsed.status, 'completed')
      assert.equal(retry.parsed.reply, `慢回复：${text}`)
      assert.equal(retry.parsed.replay, true)
      assert.equal(retry.parsed.resumed, true)
      assert.equal(promptsFor(SLOW_ID).length, before + 1, 'retry must not prompt again')
      return 'timeout -> resumed completion with one prompt'
    })

    await test('09 concurrent same requestId deduplicates to one prompt', async () => {
      const requestId = 'dot-concurrent-same-1'
      const text = '并发同请求 CONCURRENT_SAME'
      const before = promptsFor(CONCURRENT_ID).length
      const [a, b] = await Promise.all([
        sendClient(['--id', CONCURRENT_ID, '--text', text, '--request-id', requestId, '--wait', '10']),
        sendClient(['--id', CONCURRENT_ID, '--text', text, '--request-id', requestId, '--wait', '10']),
      ])
      assert.equal(a.code, 0, `first: ${a.stdout}${a.stderr}`)
      assert.equal(b.code, 0, `second: ${b.stdout}${b.stderr}`)
      assert.equal(a.parsed.status, 'completed')
      assert.equal(b.parsed.status, 'completed')
      assert.equal(a.parsed.reply, `并发回复：${text}`)
      assert.equal(b.parsed.reply, `并发回复：${text}`)
      assert.equal(promptsFor(CONCURRENT_ID).length, before + 1, 'concurrent duplicates must prompt once')
      return 'two concurrent same-id clients -> one prompt, same reply'
    })

    await test('10 concurrent different requestId gets BRIDGE_BUSY with no extra prompt', async () => {
      const before = promptsFor(BUSY2_ID).length
      const firstPromise = sendClient(['--id', BUSY2_ID, '--text', '占用中 A', '--request-id', 'dot-concurrent-a-1', '--wait', '10'])
      const deadline = Date.now() + 3000
      while (promptsFor(BUSY2_ID).length === before && Date.now() < deadline) await sleep(20)
      assert.equal(promptsFor(BUSY2_ID).length, before + 1, 'first send should have prompted')
      const second = await sendClient(['--id', BUSY2_ID, '--text', '占用中 B', '--request-id', 'dot-concurrent-b-1', '--wait', '0'])
      const first = await firstPromise
      assert.equal(first.code, 0, `first: ${first.stdout}${first.stderr}`)
      assert.equal(first.parsed.status, 'completed')
      assert.equal(second.code, 2, second.stdout)
      assert.equal(second.parsed.error.code, 'BRIDGE_BUSY')
      assert.equal(promptsFor(BUSY2_ID).length, before + 1, 'second concurrent send must not prompt')
      return 'BRIDGE_BUSY returned; single prompt'
    })

    await test('11 missing rpcId never falls back to same-text correlation', async () => {
      const text = '没有RPCID但正文相同'
      const before = promptsFor(OMIT_ID).length
      const res = await sendClient(['--id', OMIT_ID, '--text', text, '--request-id', 'dot-no-rpcid-1', '--wait', '1'])
      assert.equal(res.code, 3, res.stdout)
      assert.equal(res.parsed.status, 'timeout')
      assert.equal(res.parsed.reply, '', 'same-text user/assistant must not be claimed without exact rpcId')
      assert.equal(res.parsed.timedOut, true)
      assert.equal(promptsFor(OMIT_ID).length, before + 1)
      return 'timed out instead of claiming same-text message'
    })

    await test('12 foreign human user message in same turn yields correlation_conflict', async () => {
      const dead = await sendClient(['--id', FOREIGN_ID, '--text', '同回合干扰', '--request-id', 'dot-foreign-1', '--wait', '5'])
      assert.equal(dead.code, 3, dead.stdout)
      assert.equal(dead.parsed.status, 'correlation_conflict')
      assert.equal(dead.parsed.reply, '')
      assert.equal(dead.parsed.correlationConflict, 'foreign_user_message_in_same_turn')

      const before = await sendClient(['--id', FOREIGN_BEFORE_ID, '--text', '前序干扰', '--request-id', 'dot-foreign-before-1', '--wait', '5'])
      assert.equal(before.code, 3, before.stdout)
      assert.equal(before.parsed.status, 'correlation_conflict')
      assert.equal(before.parsed.reply, '')
      assert.equal(before.parsed.correlationConflict, 'foreign_user_message_in_same_turn')
      return 'foreign queued user message not claimed as our reply'
    })

    await test('13 client ignores endpoint-provided tokenFile and rejects endpoint outside canonical dir', async () => {
      const originalEndpoint = readFileSync(endpointFile, 'utf8')
      const tampered = { ...JSON.parse(originalEndpoint), tokenFile: 'C:\\tmp\\definitely-not-the-token\\token' }
      writeFileSync(endpointFile, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8')
      const status = await runClient(['status'])
      writeFileSync(endpointFile, originalEndpoint, 'utf8')
      assert.equal(status.code, 0, `status should still use canonical token: ${status.stdout}${status.stderr}`)

      const outside = join(tmpRoot, 'evil-endpoint.json')
      writeFileSync(outside, originalEndpoint, 'utf8')
      const rejected = await runClient(['status', '--endpoint-file', outside])
      assert.equal(rejected.code, 1, rejected.stdout)
      assert.equal(rejected.parsed.error.code, 'ENDPOINT_INVALID')
      return 'canonical token path enforced; outside endpoint rejected'
    })

    await test('14 audit log contains only redacted metadata (no text/title/token)', async () => {
      const auditPath = join(dataDir, 'audit.jsonl')
      assert.ok(existsSync(auditPath), 'audit.jsonl should exist')
      const auditText = readFileSync(auditPath, 'utf8')
      assert.ok(!auditText.includes(token), 'audit must not contain token')
      assert.ok(!auditText.includes(sentText), 'audit must not contain user message text')
      assert.ok(!auditText.includes('幂等重放消息'), 'audit must not contain later message text')
      assert.ok(!auditText.includes(replyTextFor(sentText)), 'audit must not contain reply text')
      assert.ok(!auditText.includes(TEST_TITLE), 'audit must not contain raw session title')
      const lines = auditText.trim().split(/\r?\n/).filter((line) => line !== '')
      assert.ok(lines.length > 0)
      for (const line of lines) {
        const entry = JSON.parse(line)
        const allowed = new Set([
          'time', 'action', 'outcome', 'phase', 'requestId', 'sessionId', 'targetKind', 'status', 'userSeq',
          'replySeq', 'turn', 'timedOut', 'count', 'limit', 'textLength', 'waitSeconds', 'failures', 'locked',
          'port', 'pid', 'tokenCreated', 'errorCode', 'replayed', 'resumed', 'requestCount',
        ])
        for (const key of Object.keys(entry)) assert.ok(allowed.has(key), `unexpected audit key: ${key}`)
      }
      return `${lines.length} redacted audit entries`
    })

    await test('15 pending_prompt from a previous run fails closed (REQUEST_UNCERTAIN), no prompt', async () => {
      const homeReload = join(tmpRoot, 'home-reload')
      const reloadDir = join(homeReload, 'data', 'dot-dsh-bridge')
      writeTestPreflight(reloadDir)
      const pendingId = 'dot-reload-pending-1'
      const pendingText = 'pending text'
      const store = {
        version: 1,
        requests: {
          [pendingId]: {
            requestId: pendingId,
            sessionId: TEST_ID,
            targetHash: sha256Hex(TEST_ID),
            textHash: sha256Hex(pendingText),
            textLength: pendingText.length,
            state: 'pending_prompt',
            baselineSeq: 5,
            userSeq: null,
            replySeq: null,
            turn: null,
            turnReasonKind: null,
            lastSeq: 5,
            timedOut: false,
            errorCode: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            settledAt: null,
          },
        },
      }
      writeFileSync(join(reloadDir, __test.REQUEST_STORE_FILE), `${JSON.stringify(store)}\n`, 'utf8')
      const instance = startBridgeInstance(reloadDir, fake)
      try {
        assert.ok(await waitForEndpoint(join(reloadDir, 'endpoint.json')), 'reload bridge endpoint should appear')
        const before = promptsFor(TEST_ID).length
        const res = await sendClient([
          '--id', TEST_ID, '--text', pendingText, '--request-id', pendingId, '--wait', '0',
        ], { dshHome: homeReload })
        assert.equal(res.code, 2, res.stdout)
        assert.equal(res.parsed.error.code, 'REQUEST_UNCERTAIN')
        assert.equal(promptsFor(TEST_ID).length, before, 'uncertain pending request must not prompt')
        const status = await runClient(['request', '--request-id', pendingId], { dshHome: homeReload })
        assert.equal(status.code, 0, status.stdout)
        assert.equal(status.parsed.state, 'pending_prompt')
      } finally {
        instance.dispose()
      }
      return 'pending_prompt fail-closed across reload'
    })

    await test('16 corrupt request store fails closed for send (no prompt)', async () => {
      const homeCorrupt = join(tmpRoot, 'home-corrupt')
      const corruptDir = join(homeCorrupt, 'data', 'dot-dsh-bridge')
      writeTestPreflight(corruptDir)
      writeFileSync(join(corruptDir, __test.REQUEST_STORE_FILE), '{not-json', 'utf8')
      const instance = startBridgeInstance(corruptDir, fake)
      try {
        assert.ok(await waitForEndpoint(join(corruptDir, 'endpoint.json')), 'corrupt-store bridge endpoint should appear')
        const st = await runClient(['status'], { dshHome: homeCorrupt })
        assert.equal(st.code, 0, st.stdout)
        assert.equal(st.parsed.storeCorrupt, true)
        const before = promptsFor(TEST_ID).length
        const res = await sendClient(['--id', TEST_ID, '--text', '损坏存储', '--request-id', 'dot-corrupt-store-1', '--wait', '0'], { dshHome: homeCorrupt })
        assert.equal(res.code, 2, res.stdout)
        assert.equal(res.parsed.error.code, 'REQUEST_STORE_UNAVAILABLE')
        assert.equal(promptsFor(TEST_ID).length, before)
      } finally {
        instance.dispose()
      }
      return 'corrupt store refuses send'
    })

    await test('17 Windows data dir ACL preflight fail-closed (missing / unintended principal)', async () => {
      if (process.platform !== 'win32') {
        return 'skipped (not windows)'
      }
      const homeUnsafe = join(tmpRoot, 'home-unsafe')
      const unsafeDir = join(homeUnsafe, 'data', 'dot-dsh-bridge')
      mkdirSync(unsafeDir, { recursive: true })
      const noPreflight = startBridgeInstance(unsafeDir, fake)
      await sleep(400)
      assert.equal(existsSync(join(unsafeDir, 'endpoint.json')), false, 'no endpoint without ACL preflight')
      assert.equal(existsSync(join(unsafeDir, 'token')), false, 'no token without ACL preflight')
      noPreflight.dispose()

      const homeBadAcl = join(tmpRoot, 'home-bad-acl')
      const badDir = join(homeBadAcl, 'data', 'dot-dsh-bridge')
      writeTestPreflight(badDir, {
        entries: [
          { sid: 'S-1-5-11', access: 'Allow', inherited: false, rights: 'FullControl' },
          { sid: 'S-1-5-18', access: 'Allow', inherited: false, rights: 'FullControl' },
          { sid: 'S-1-5-32-544', access: 'Allow', inherited: false, rights: 'FullControl' },
        ],
        currentUserSid: 'S-1-5-21-0-0-0-0',
      })
      const badAcl = startBridgeInstance(badDir, fake)
      await sleep(400)
      assert.equal(existsSync(join(badDir, 'endpoint.json')), false, 'no endpoint with unintended ACL principal')
      assert.equal(existsSync(join(badDir, 'token')), false, 'no token with unintended ACL principal')
      badAcl.dispose()
      return 'plugin refuses to start without valid ACL preflight'
    })

    await test('18 repeated bad tokens eventually lock out (429 AUTH_LOCKED)', async () => {
      let locked = false
      for (let i = 0; i < 15; i += 1) {
        const attempt = await rawRequest(endpoint.port, {
          headers: { host: `127.0.0.1:${endpoint.port}`, authorization: `Bearer ${'0'.repeat(64)}` },
        })
        if (attempt.status === 429) { locked = true; assert.equal(attempt.json?.error?.code, 'AUTH_LOCKED'); break }
      }
      assert.ok(locked, 'repeated bad tokens should eventually return 429 AUTH_LOCKED')
      return 'auth lockout verified'
    })

    console.log('')
    console.log(`SELFTEST PASSED (mock only — NOT live acceptance)`)
    console.log(`  tests passed        : ${results.length}/${results.length}`)
    console.log(`  plugin              : ${PLUGIN_PATH}`)
    console.log(`  client              : ${CLIENT_PATH}`)
    console.log(`  workspace temp root : ${tmpRoot}`)
    console.log(`  endpoint port used  : ${endpoint.port}`)
    console.log(`  client subprocesses : ${clientCallCounter} (async spawn, bounded deadline, file-backed stdio)`)
    console.log(`  mock prompts sent   : ${fake.prompts.length} -> ${[...new Set(fake.prompts.map((p) => p.sessionId))].join(',')}`)
    console.log(`  sessions touched    : ${[...new Set(fake.prompts.map((p) => p.sessionId))].length} mock session(s), none live`)
    for (const result of results) console.log(`  - ${result.name}${result.detail ? `: ${result.detail}` : ''}`)
    return 0
  } catch (error) {
    console.error('')
    console.error(`SELFTEST FAILED${error?.testName ? ` at: ${error.testName}` : ''}`)
    if (Array.isArray(error?.clientCalls) && error.clientCalls.length > 0) {
      console.error('Client calls recorded for the failing test:')
      for (const call of error.clientCalls) {
        console.error(`  args=${JSON.stringify(call.args)} code=${call.code} timedOut=${call.timedOut} spawnError=${call.spawnError ?? ''}`)
        if (call.stdout) console.error(`  stdout=${call.stdout}`)
        if (call.stderr) console.error(`  stderr=${call.stderr}`)
      }
    }
    console.error(error?.stack ?? error)
    return 1
  } finally {
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* 忽略 */ }
    }
    fake.clearTimers()
    await sleep(100)
    // 严格清理：只删除本次 mkdtemp 创建的真实临时根目录，且必须位于系统 tmpdir 之下。
    const resolvedRoot = resolve(tmpRoot)
    const resolvedTmp = resolve(tmpdir())
    const rootName = basename(resolvedRoot)
    if (normalizeForCompare(dirname(resolvedRoot)) !== normalizeForCompare(resolvedTmp)
      || !rootName.startsWith('dsh-dot-bridge-selftest-')) {
      console.error(`REFUSING cleanup: ${resolvedRoot} is not a dsh-dot-bridge-selftest temp dir under ${resolvedTmp}`)
    } else {
      try { rmSync(resolvedRoot, { recursive: true, force: true }) } catch { /* 忽略 */ }
    }
  }
}

run().then((code) => {
  process.exitCode = code
}).catch((error) => {
  console.error('SELFTEST FAILED (unhandled)')
  console.error(error?.stack ?? error)
  process.exitCode = 1
})
