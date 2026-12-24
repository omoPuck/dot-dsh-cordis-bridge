#!/usr/bin/env node
/**
 * control-selftest.mjs — native runtime-control fixtures (mock only; NOT live acceptance).
 *
 * Exercises staged /v1/control, /v1/control-status, /v1/queue, /v1/doctor through the
 * bridge's real loopback HTTP surface against a fake sessionController that models DSH
 * 0.2.0-rc.2 semantics from the read-only source evidence:
 *   - prompt mode queue -> next-turn inbox FIFO (one per turn), mode steer -> next-step
 *   - agent/inbox/spliced (insert/claim/canceled), user/message, turn/start, turn/end
 *   - updateQueue remove/steer, cancel keepInbox, resolveAgent/snapshotEvents
 *   - continuation after abort only as a new native turn with an explicit prompt
 *
 * No live host, installed plugin, desktop profile, translation session, or credentials.
 * Run: node test/control-selftest.mjs
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_PATH = resolve(HERE, '..', 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(HERE, '..', 'client', 'dot-bridge.mjs')
const REPORT_PATH = process.env.CONTROL_EVIDENCE_OUT

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { apply, __test } = plugin

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function waitAbortable(signal, promise) {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      cleanup()
      rejectPromise(abortError())
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => { cleanup(); resolvePromise(value) },
      (error) => { cleanup(); rejectPromise(error) },
    )
  })
}

function controlId(prefix) {
  return `${prefix}-${randomUUID()}`
}

// ---------------------------------------------------------------------------
// Fake sessionController with native queue/steer/cancel semantics
// ---------------------------------------------------------------------------
function createControlController() {
  const sessions = new Map()
  const prompts = []
  const cancels = []
  const updateQueues = []
  let messageSeq = 0

  function push(session, type, data) {
    session.evSeq += 1
    session.events.push({ seq: session.evSeq, type, data })
    session.updatedAt = Date.now()
    return session.evSeq
  }

  function hold(session, turn, step) {
    const key = `${turn}:${step}`
    let resolveGate
    let rejectGate
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolveGate = resolvePromise
      rejectGate = rejectPromise
    })
    const gate = {
      key,
      promise,
      release(value) { resolveGate(value) },
      abort(error = abortError()) { rejectGate(error) },
    }
    session.gates.set(key, gate)
    return gate
  }

  async function defaultFixture({ session, turn, step, messages, push: pushEvent, signal }) {
    const gate = session.gates.get(`${turn}:${step}`)
    if (gate !== undefined) {
      session.gates.delete(`${turn}:${step}`)
      await waitAbortable(signal, gate.promise)
    }
    pushEvent('assistant/message', {
      turn,
      step,
      message: {
        id: `ast-${turn}-${step}-${++messageSeq}`,
        role: 'assistant',
        reasoning: { text: 'SECRET_REASONING_control_marker_5c1' },
        content: [{ type: 'text', text: `mock assistant turn ${turn} step ${step}` }],
        source: { kind: 'assistant' },
      },
    })
  }

  function newMessage(text, requestId) {
    messageSeq += 1
    return {
      id: `msg-${String(messageSeq).padStart(4, '0')}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: requestId },
    }
  }

  async function startDriver(session) {
    if (session.running) return
    session.running = true
    session.abortRequested = false
    const abortController = new AbortController()
    session.abortController = abortController
    let stoppedByAbort = false
    try {
      while (session.inbox['next-step'].length > 0 || session.inbox['next-turn'].length > 0) {
        const turn = ++session.turnSeq
        session.activeTurn = turn
        push(session, 'turn/start', { turn })
        const claimed = []
        if (session.inbox['next-step'].length > 0) {
          const items = session.inbox['next-step'].splice(0)
          push(session, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: items.length, inserted: [] })
          claimed.push(...items)
        }
        if (session.inbox['next-turn'].length > 0) {
          const [item] = session.inbox['next-turn'].splice(0, 1)
          push(session, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
          claimed.push(item)
        }
        let step = 1
        push(session, 'step/start', { turn, step })
        for (const message of claimed) push(session, 'user/message', message)
        let stepOpen = true
        try {
          await defaultFixture({ session, turn, step, messages: claimed, push: (type, data) => push(session, type, data), signal: abortController.signal })
          if (stepOpen) { push(session, 'step/end', { turn, step }); stepOpen = false }

          while (!session.endTurnWithoutSteer && session.inbox['next-step'].length > 0) {
            step += 1
            const items = session.inbox['next-step'].splice(0)
            push(session, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: items.length, inserted: [] })
            push(session, 'step/start', { turn, step })
            for (const message of items) push(session, 'user/message', message)
            stepOpen = true
            await defaultFixture({ session, turn, step, messages: items, push: (type, data) => push(session, type, data), signal: abortController.signal })
            if (stepOpen) { push(session, 'step/end', { turn, step }); stepOpen = false }
          }
          session.endTurnWithoutSteer = false
          if (abortController.signal.aborted) {
            push(session, 'turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } })
            stoppedByAbort = true
          } else {
            push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
          }
        } catch {
          if (stepOpen) {
            push(session, 'step/end', { turn, step, reason: { kind: abortController.signal.aborted ? 'aborted' : 'error' } })
            stepOpen = false
          }
          if (abortController.signal.aborted) {
            push(session, 'turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } })
            stoppedByAbort = true
          } else {
            push(session, 'turn/end', { turn, reason: { kind: 'error', error: { kind: 'mock' } } })
            stoppedByAbort = true
          }
        }
        if (stoppedByAbort) break
      }
    } finally {
      session.running = false
      session.activeTurn = null
      session.abortController = null
      const wake = session.wakeAfterAbort === true
      session.wakeAfterAbort = false
      if (wake && (session.inbox['next-step'].length > 0 || session.inbox['next-turn'].length > 0)) {
        session.abortRequested = false
        void startDriver(session)
      }
    }
  }

  function requireSession(sessionId) {
    const session = sessions.get(sessionId)
    if (session === undefined) {
      const error = new Error(`session "${sessionId}" not found`)
      error.code = 'session/not-found'
      throw error
    }
    return session
  }

  function findInboxItem(session, itemId) {
    for (const target of ['next-turn', 'next-step']) {
      const index = session.inbox[target].findIndex((message) => message.id === itemId)
      if (index >= 0) return { target, index, message: session.inbox[target][index] }
    }
    return null
  }

  const controller = {
    sessions,
    posts: { prompts, cancels, updateQueues },
    faults: { failNextPrompt: false, throwAfterAccept: false },
    completeAbort(session) {
      if (session.pendingAbort === true) {
        session.pendingAbort = false
        session.abortController?.abort()
      }
    },
    eventsFor(sessionId) {
      return requireSession(sessionId).events.slice()
    },
    addSession({ id, title, cwd, origin = null }) {
      const sessionId = id ?? `session-${randomUUID()}`
      assert.ok(!sessions.has(sessionId), `duplicate mock session ${sessionId}`)
      mkdirSync(cwd, { recursive: true })
      const session = {
        sessionId,
        title: title ?? `control-${sessionId.slice(-8)}`,
        cwd,
        origin,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        running: false,
        events: [],
        evSeq: 0,
        nextMessageSeq: 0,
        turnSeq: 0,
        activeTurn: null,
        abortController: null,
        abortRequested: false,
        wakeAfterAbort: false,
        endTurnWithoutSteer: false,
        delayAbort: false,
        pendingAbort: false,
        inbox: { 'next-turn': [], 'next-step': [] },
        byRpcId: new Map(),
        gates: new Map(),
      }
      sessions.set(sessionId, session)
      return session
    },
    hold,
    injectForeignQueued(session, { rpcId, text = 'foreign queued message' }) {
      const message = newMessage(text, rpcId)
      const start = session.inbox['next-turn'].length
      push(session, 'agent/inbox/spliced', { target: 'next-turn', start, removedCount: 0, inserted: [message] })
      session.inbox['next-turn'].push(message)
      session.byRpcId.set(rpcId, message)
      return message
    },
    async list() {
      return {
        items: [...sessions.values()].map((session) => ({
          sessionId: session.sessionId,
          title: session.title,
          running: session.running,
          updatedAt: session.updatedAt,
          cwd: session.cwd,
          blank: session.events.length === 0,
          projections: { values: { title: session.title } },
        })),
      }
    },
    async inspect(sessionId) {
      const session = requireSession(sessionId)
      return {
        meta: {
          sessionId: session.sessionId,
          title: session.title,
          cwd: session.cwd,
          origin: session.origin ?? 'user',
        },
        events: session.events.map((event) => ({ ...event })),
      }
    },
    async resolveAgent(sessionId) {
      const session = requireSession(sessionId)
      return {
        id: session.sessionId,
        status: session.running ? 'running' : 'idle',
        session: {
          header: {
            id: session.sessionId,
            title: session.title,
            cwd: session.cwd,
            origin: session.origin ?? 'user',
          },
          snapshotEvents: () => session.events.map((event) => ({ ...event })),
        },
        inbox: session.inbox,
      }
    },
    async prompt(request, signal) {
      if (signal?.aborted) throw abortError()
      const session = requireSession(request.sessionId)
      const requestId = request.requestId
      assert.equal(typeof requestId, 'string')
      assert.ok(request.mode === 'queue' || request.mode === 'steer', 'native mode must be queue or steer')
      const existing = session.byRpcId.get(requestId)
      if (existing !== undefined) {
        prompts.push({ sessionId: session.sessionId, requestId, mode: request.mode, duplicate: true, turn: session.activeTurn })
        return { accepted: true }
      }
      if (controller.faults.failNextPrompt === true) {
        controller.faults.failNextPrompt = false
        throw new Error('mock prompt failure before admission')
      }
      const text = (Array.isArray(request.content) ? request.content : [])
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('')
      const message = newMessage(text, requestId)
      const target = request.mode === 'steer' ? 'next-step' : 'next-turn'
      push(session, 'agent/inbox/spliced', {
        target, start: session.inbox[target].length, removedCount: 0, inserted: [message],
      })
      session.inbox[target].push(message)
      session.byRpcId.set(requestId, message)
      prompts.push({ sessionId: session.sessionId, requestId, mode: request.mode, duplicate: false, turn: session.activeTurn, messageId: message.id })
      if (session.running) {
        if (session.abortRequested || session.abortController?.signal.aborted) session.wakeAfterAbort = true
      } else {
        void startDriver(session)
      }
      if (controller.faults.throwAfterAccept === true) {
        controller.faults.throwAfterAccept = false
        throw new Error('mock prompt failure after native admission')
      }
      return { accepted: true }
    },
    async updateQueue(request) {
      const session = requireSession(request.sessionId)
      updateQueues.push({
        sessionId: session.sessionId, itemId: request.itemId, kind: request.action?.kind,
      })
      const item = findInboxItem(session, request.itemId)
      if (item === null) {
        const error = new Error(`queue item "${request.itemId}" not found`)
        error.code = 'session/queue-item-not-found'
        throw error
      }
      if (request.action?.kind === 'steer') {
        if (item.target !== 'next-turn' || !session.running) {
          const error = new Error('current turn no longer accepts steering')
          error.code = 'session/steer-unavailable'
          throw error
        }
        session.inbox['next-turn'].splice(item.index, 1)
        push(session, 'agent/inbox/spliced', {
          target: 'next-turn', start: item.index, removedCount: 1, inserted: [], outcome: 'canceled',
        })
        const start = session.inbox['next-step'].length
        session.inbox['next-step'].push(item.message)
        push(session, 'agent/inbox/spliced', {
          target: 'next-step', start, removedCount: 0, inserted: [item.message],
        })
        return { accepted: true }
      }
      if (request.action?.kind === 'remove') {
        session.inbox[item.target].splice(item.index, 1)
        push(session, 'agent/inbox/spliced', {
          target: item.target, start: item.index, removedCount: 1, inserted: [], outcome: 'canceled',
        })
        return { accepted: true }
      }
      const error = new Error('unsupported mock queue action')
      error.code = 'session/queue-action-unsupported'
      throw error
    },
    async cancel(request) {
      cancels.push({ sessionId: request.sessionId })
      const session = requireSession(request.sessionId)
      if (session.running) {
        session.abortRequested = true
        if (session.delayAbort === true) session.pendingAbort = true
        else session.abortController?.abort()
      }
      return { accepted: true }
    },
  }
  return controller
}

function writePreflight(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  if (process.platform !== 'win32') return
  const currentUserSid = __test.currentWindowsUserSid()
  const payload = {
    schema: 1,
    bridge: 'dsh-dot-bridge',
    dataDir: realpathSync(dataDir),
    currentUserSid,
    inheritanceDisabled: true,
    entries: [
      { sid: currentUserSid, access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-18', access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-32-544', access: 'Allow', inherited: false, rights: 'FullControl' },
    ],
    verifiedAt: new Date().toISOString(),
    installer: 'test/control-selftest.mjs (mock preflight)',
  }
  writeFileSync(join(dataDir, __test.PREFLIGHT_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function rawPost(bridge, action, payload) {
  const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8')
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: bridge.endpoint.port,
      path: `/v1/${action}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        authorization: `Bearer ${bridge.token}`,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = JSON.parse(text) } catch { json = undefined }
        resolvePromise({ status: res.statusCode, text, json })
      })
    })
    req.on('error', rejectPromise)
    req.end(body)
  })
}

async function startBridge({ dataDir, controller, denySessionIds, allowedWorkspaceRoots }) {
  const disposers = []
  const host = {
    sessionController: controller,
    get() { return undefined },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
  }
  const ctx = { inject(_services, callback) { callback(host) } }
  apply(ctx, {
    dataDir,
    denySessionIds,
    artifactsEnabled: false,
    allowedWorkspaceRoots,
    allowedOutputRoots: [],
    allowedInputRoots: [],
    allowWorkspaceCreation: false,
  })
  const endpointFile = join(dataDir, 'endpoint.json')
  const deadline = Date.now() + 5000
  while (!existsSync(endpointFile) && Date.now() < deadline) await sleep(25)
  assert.ok(existsSync(endpointFile), 'endpoint.json should be written by staged bridge')
  const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'))
  const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
  return {
    endpoint,
    token,
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* ignore */ }
      }
    },
  }
}

function userMessages(controller, sessionId, requestId) {
  return controller.eventsFor(sessionId)
    .filter((event) => event.type === 'user/message' && event.data?.source?.rpcId === requestId)
    .map((event) => event.data)
}

function turnOfRequest(controller, sessionId, requestId) {
  const events = controller.eventsFor(sessionId)
  let turn = null
  for (const event of events) {
    if (event.type === 'turn/start') turn = event.data?.turn ?? null
    if (event.type === 'user/message' && event.data?.source?.rpcId === requestId) return turn
  }
  return null
}

function assertNoSecret(value, secret, label) {
  assert.ok(!JSON.stringify(value).includes(secret), `${label} must not include message text/reasoning`)
}

async function run() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-control-selftest-'))
  const dataDir = join(tmpRoot, 'dsh-home', 'data', 'dot-dsh-bridge')
  writePreflight(dataDir)
  const controller = createControlController()
  const deniedSessionId = `session-denied-${randomUUID().slice(0, 8)}`
  const bridge = await startBridge({
    dataDir,
    controller,
    denySessionIds: [deniedSessionId],
    allowedWorkspaceRoots: [tmpRoot],
  })
  const outsideCwd = mkdtempSync(join(tmpdir(), 'dsh-control-outside-'))
  const results = []
  const report = []
  let clientCallSeq = 0

  const call = async (action, payload) => {
    const response = await rawPost(bridge, action, payload)
    const envelope = response.json
    const value = envelope?.ok === true ? envelope.value : envelope
    return { ...response, envelope, json: value }
  }

  function runClient(args, { timeoutMs = 30_000 } = {}) {
    const outFile = join(tmpRoot, `client-control-${++clientCallSeq}.out`)
    const errFile = join(tmpRoot, `client-control-${clientCallSeq}.err`)
    const env = { ...process.env, DSH_HOME: join(tmpRoot, 'dsh-home') }
    delete env.DSH_DOT_BRIDGE_DIR
    return new Promise((resolvePromise) => {
      let settled = false
      let child
      let timer
      let fdOut
      let fdErr
      const finish = (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        let stdout = ''
        let stderr = ''
        try { stdout = readFileSync(outFile, 'utf8') } catch { /* ignore */ }
        try { stderr = readFileSync(errFile, 'utf8') } catch { /* ignore */ }
        let parsed
        try { parsed = JSON.parse(stdout) } catch { parsed = undefined }
        resolvePromise({ code, stdout, stderr, parsed })
      }
      try {
        fdOut = openSync(outFile, 'w')
        fdErr = openSync(errFile, 'w')
        child = spawn(process.execPath, [CLIENT_PATH, ...args], {
          env, windowsHide: true, stdio: ['ignore', fdOut, fdErr],
        })
        closeSync(fdOut)
        closeSync(fdErr)
        timer = setTimeout(() => {
          try { child.kill() } catch { /* ignore */ }
          finish(124)
        }, timeoutMs)
        child.on('error', () => finish(125))
        child.on('exit', (code) => finish(code ?? 1))
      } catch {
        finish(126)
      }
    })
  }

  async function test(name, fn) {
    try {
      const detail = await fn()
      results.push({ name, ok: true, detail })
      console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ''}`)
    } catch (error) {
      results.push({ name, ok: false, error: String(error?.message ?? error) })
      throw Object.assign(error, { testName: name })
    }
  }

  function addSession(prefix, { id: explicitId, cwd, origin = null } = {}) {
    const id = explicitId ?? `session-${prefix}-${randomUUID().slice(0, 8)}`
    const sessionCwd = cwd ?? join(tmpRoot, 'sessions', id)
    const session = controller.addSession({ id, title: `${prefix}-${id.slice(-8)}`, cwd: sessionCwd, origin })
    return session
  }

  async function startHeldTurn(session, { text = 'held turn', requestId } = {}) {
    const gate = controller.hold(session, 1, 1)
    const rid = requestId ?? controlId('start')
    const res = await call('send', { target: session.sessionId, requestId: rid, text, waitSeconds: 0 })
    assert.equal(res.status, 200, `send baseline failed: ${res.text}`)
    assert.equal(res.json.status, 'accepted')
    await waitFor(() => session.running && session.activeTurn === 1, { label: 'held turn 1 running' })
    return { gate, startRequestId: rid, sendResponse: res.json }
  }

  try {
    console.log('== native runtime-control selftest (mock) ==')
    console.log('workspace    :', tmpRoot)
    console.log('plugin       :', PLUGIN_PATH)
    console.log('')

    await test('doctor/capabilities: queue/steer/stop/continue reported; native pause/resume honestly unsupported', async () => {
      const res = await call('doctor', {})
      assert.equal(res.status, 200, res.text)
      const d = res.json
      assert.equal(d.bridge, 'dsh-dot-bridge')
      assert.equal(d.bridgeVersion, __test.BRIDGE_VERSION)
      assert.equal(d.controlProtocol, 1)
      assert.equal(d.capabilities.nativeQueue, true)
      assert.equal(d.capabilities.nativeSteer, true)
      assert.equal(d.capabilities.nativeWithdraw, true)
      assert.equal(d.capabilities.nativePromote, true)
      assert.equal(d.capabilities.nativeStop, true)
      assert.equal(d.capabilities.nativeContinue, true)
      assert.equal(d.capabilities.nativePause, false)
      assert.equal(d.capabilities.nativeResume, false)
      assert.equal(d.capabilitiesSummary.pause, false)
      assert.equal(d.capabilitiesSummary.resume, false)
      assert.equal(d.ready.queue, true)
      assert.equal(d.ready.stop, true)
      assert.equal(d.ready.pause, false)
      assert.equal(d.ready.resume, false)
      assert.ok(d.checks.some((check) => check.id === 'cancel' && check.ok === true))
      assert.ok(d.checks.some((check) => check.id === 'updateQueue' && check.ok === true))
      assert.ok(!JSON.stringify(d).includes(dataDir), 'doctor must not leak dataDir')
      assertNoSecret(d, 'held turn', 'doctor')
      const status = await call('status', {})
      assert.equal(status.status, 200)
      assert.equal(status.json.controlProtocol, 1)
      assert.equal(status.json.controlEnabled, true)
      assert.equal(status.json.controlCapabilities.stop, true)
      assert.equal(status.json.controlCapabilities.pause, false)
      return 'controlProtocol=1, pause/resume unsupported explicitly, version/doctor read-only'
    })

    await test('pause/resume return distinct 501 unsupported errors without mutating any session', async () => {
      const session = addSession('pause')
      const beforePrompts = controller.posts.prompts.length
      const beforeCancels = controller.posts.cancels.length
      const pause = await call('control', {
        requestId: controlId('pause'), action: 'pause', target: session.sessionId, expectedTurn: 1,
      })
      assert.equal(pause.status, 501, pause.text)
      assert.equal(pause.json.error.code, 'NATIVE_PAUSE_UNSUPPORTED')
      assert.equal(pause.json.error.details.nativePause, false)
      assert.equal(pause.json.error.details.paused, false)
      const resume = await call('control', {
        requestId: controlId('resume'), action: 'resume', target: session.sessionId,
      })
      assert.equal(resume.status, 501, resume.text)
      assert.equal(resume.json.error.code, 'NATIVE_RESUME_UNSUPPORTED')
      assert.equal(resume.json.error.details.nativeResume, false)
      assert.equal(controller.posts.prompts.length, beforePrompts)
      assert.equal(controller.posts.cancels.length, beforeCancels)
      assert.equal(session.events.length, 0)
      return 'pause/resume fail closed; no prompt/cancel/turn events'
    })

    await test('old idle-only send still rejects a running session (baseline behavior preserved)', async () => {
      const session = addSession('oldSend')
      const { startRequestId } = await startHeldTurn(session)
      const before = controller.posts.prompts.length
      const res = await call('send', {
        target: session.sessionId, requestId: controlId('old-send'), text: 'must be busy', waitSeconds: 0,
      })
      assert.equal(res.status, 409, res.text)
      assert.equal(res.json.error.code, 'SESSION_BUSY')
      assert.equal(controller.posts.prompts.length, before)
      assert.equal(userMessages(controller, session.sessionId, startRequestId).length, 1)
      return 'running session still SESSION_BUSY for old send; no extra prompt'
    })

    await test('native queue FIFO: running-turn queue items stay pending, preserve order/IDs, and execute one per later turn', async () => {
      const session = addSession('fifo')
      const { startRequestId, gate } = await startHeldTurn(session)
      const q1 = controlId('q1')
      const q2 = controlId('q2')
      const q3 = controlId('q3')
      const secret = 'SECRET_QUEUE_TEXT_fifo_91a'
      const promptsBeforeQ = controller.posts.prompts.length
      const wrongQueueTurn = await call('control', {
        requestId: controlId('q-wrong-turn'), action: 'queue', target: session.sessionId, expectedTurn: 2, text: 'wrong active turn guard',
      })
      assert.equal(wrongQueueTurn.status, 409, wrongQueueTurn.text)
      assert.equal(wrongQueueTurn.json.error.code, 'TURN_MISMATCH')
      assert.equal(controller.posts.prompts.length, promptsBeforeQ)
      const r1 = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, expectedTurn: 1, text: `${secret} one` })
      assert.equal(r1.status, 200, r1.text)
      assert.equal(r1.json.action, 'queue')
      assert.equal(r1.json.nativeAccepted, true)
      assert.equal(r1.json.queued, true)
      assert.equal(r1.json.steeringQueued, false)
      assert.equal(r1.json.delivered, false)
      assert.equal(r1.json.nativeTarget, 'next-turn')
      assert.match(r1.json.nativeMessageId, /^msg-/)
      assert.ok(Number.isInteger(r1.json.nextSeq))
      assertNoSecret(r1.json, secret, 'queue receipt')
      const r2 = await call('control', { requestId: q2, action: 'queue', target: session.sessionId, text: 'queued two' })
      const r3 = await call('control', { requestId: q3, action: 'queue', target: session.sessionId, text: 'queued three' })
      assert.equal(r2.status, 200, r2.text)
      assert.equal(r3.status, 200, r3.text)

      // Same-ID replay is idempotent; different params conflict; native prompt is not called twice.
      const promptCountBefore = controller.posts.prompts.filter((p) => p.requestId === q1).length
      const replay = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, expectedTurn: 1, text: `${secret} one` })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.requestId, q1)
      assert.equal(replay.json.queued, true)
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === q1).length, promptCountBefore)
      const conflict = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, expectedTurn: 1, text: 'different text' })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'CONTROL_REQUEST_ID_CONFLICT')
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === q1).length, promptCountBefore)

      const queue = await call('queue', { target: session.sessionId })
      assert.equal(queue.status, 200, queue.text)
      assert.equal(queue.json.activeTurn.turn, 1)
      assert.deepEqual(queue.json.inbox.nextTurn.map((item) => item.requestId), [q1, q2, q3])
      assert.deepEqual(queue.json.inbox.nextTurn.map((item) => item.position), [0, 1, 2])
      assert.ok(queue.json.inbox.nextTurn.every((item) => item.managed === true && item.managedAction === 'queue'))
      assert.equal(queue.json.inbox.nextStep.length, 0)
      assert.equal(queue.json.pendingCount, 3)
      assertNoSecret(queue.json, secret, 'queue inspection')

      // A bounded local wait times out without mutating the operation or cancelling the turn.
      const cancelsBefore = controller.posts.cancels.length
      const timed = await call('control-status', { requestId: q1, waitSeconds: 1 })
      assert.equal(timed.status, 200, timed.text)
      assert.equal(timed.json.timedOut, true)
      assert.equal(timed.json.stoppedWaiting, true)
      assert.equal(timed.json.state, 'queued')
      assert.equal(timed.json.queued, true)
      assert.ok(timed.json.waitedMs >= 900, `waitedMs=${timed.json.waitedMs}`)
      assert.equal(controller.posts.cancels.length, cancelsBefore)
      assert.deepEqual(session.inbox['next-turn'].map((m) => m.source.rpcId), [q1, q2, q3])

      // Release the held turn; queued items execute FIFO in later turns (one next-turn per turn).
      gate.release()
      await waitFor(() => !session.running && session.inbox['next-turn'].length === 0 && session.inbox['next-step'].length === 0, {
        timeoutMs: 5000, label: 'FIFO drain',
      })
      const t1 = turnOfRequest(controller, session.sessionId, q1)
      const t2 = turnOfRequest(controller, session.sessionId, q2)
      const t3 = turnOfRequest(controller, session.sessionId, q3)
      assert.equal(turnOfRequest(controller, session.sessionId, startRequestId), 1)
      assert.deepEqual([t1, t2, t3], [2, 3, 4])
      assert.equal(userMessages(controller, session.sessionId, q1).length, 1)
      assert.equal(userMessages(controller, session.sessionId, q2).length, 1)
      assert.equal(userMessages(controller, session.sessionId, q3).length, 1)

      const q1Status = await call('control-status', { requestId: q1 })
      assert.equal(q1Status.status, 200, q1Status.text)
      assert.equal(q1Status.json.state, 'completed')
      assert.equal(q1Status.json.started, true)
      assert.equal(q1Status.json.delivered, true)
      assert.equal(q1Status.json.completed, true)
      assert.equal(q1Status.json.turn, 2)
      assert.equal(q1Status.json.nativeMessageId, r1.json.nativeMessageId)
      assert.ok(q1Status.json.lifecycle.some((event) => event.state === 'queued' && event.seq === r1.json.lifecycle[0].seq))
      assert.ok(q1Status.json.lifecycle.some((event) => event.state === 'claimed' && event.turn === 2))
      assert.ok(q1Status.json.lifecycle.some((event) => event.state === 'delivered' && event.turn === 2 && event.steering === false))
      assert.ok(q1Status.json.lifecycle.some((event) => event.state === 'turn_ended' && event.turn === 2 && event.reasonKind === 'completed'))
      assertNoSecret(q1Status.json, secret, 'control-status lifecycle')

      // Cursor polling: afterSeq ahead of all entries returns empty and no false completion.
      const cursor = await call('control-status', { requestId: q1, afterSeq: q1Status.json.nextSeq })
      assert.equal(cursor.status, 200, cursor.text)
      assert.deepEqual(cursor.json.lifecycle, [])
      assert.equal(cursor.json.nextSeq, q1Status.json.nextSeq)
      const afterEarly = await call('control-status', { requestId: q1, afterSeq: r1.json.lifecycle[0].seq })
      assert.ok(afterEarly.json.lifecycle.length >= 1)
      assert.ok(afterEarly.json.lifecycle.every((event) => event.seq > r1.json.lifecycle[0].seq))
      return '3 queued items delivered in turns 2/3/4; replay/conflict/timeout/cursor verified'
    })

    await test('withdraw unsent queue item: native updateQueue remove, replay, conflict, too-late and unmanaged fail closed', async () => {
      const session = addSession('withdraw')
      const { startRequestId, gate } = await startHeldTurn(session)
      const q1 = controlId('wq1')
      const q2 = controlId('wq2')
      const r1 = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, text: 'keep queued one' })
      const r2 = await call('control', { requestId: q2, action: 'queue', target: session.sessionId, text: 'withdraw queued two' })
      assert.equal(r1.status, 200, r1.text)
      assert.equal(r2.status, 200, r2.text)
      const withdrawId = controlId('wd')
      const before = controller.posts.updateQueues.length
      const wd = await call('control', {
        requestId: withdrawId, action: 'withdraw', target: session.sessionId, targetRequestId: q2,
      })
      assert.equal(wd.status, 200, wd.text)
      assert.equal(wd.json.action, 'withdraw')
      assert.equal(wd.json.state, 'withdrawn')
      assert.equal(wd.json.nativeAccepted, true)
      assert.equal(wd.json.withdrawn, true)
      assert.equal(wd.json.withdrawConfirmed, true)
      assert.equal(wd.json.nativeMessageId, r2.json.nativeMessageId)
      assert.equal(wd.json.nativeTarget, 'next-turn')
      assert.ok(wd.json.lifecycle.some((event) => event.state === 'removed_canceled'))
      assert.equal(controller.posts.updateQueues.length, before + 1)
      assert.equal(controller.posts.updateQueues.at(-1).kind, 'remove')
      assert.equal(controller.posts.updateQueues.at(-1).itemId, r2.json.nativeMessageId)
      assert.deepEqual(session.inbox['next-turn'].map((m) => m.source.rpcId), [q1])

      const queue = await call('queue', { target: session.sessionId })
      assert.deepEqual(queue.json.inbox.nextTurn.map((item) => [item.requestId, item.position]), [[q1, 0]])
      const q2Status = await call('control-status', { requestId: q2 })
      assert.equal(q2Status.json.state, 'withdrawn')
      assert.equal(q2Status.json.withdrawn, true)
      assert.equal(q2Status.json.delivered, false)
      assert.equal(q2Status.json.started, false)

      // Replay same withdraw ID is idempotent; different target conflicts; no second updateQueue.
      const updatesBefore = controller.posts.updateQueues.length
      const replay = await call('control', {
        requestId: withdrawId, action: 'withdraw', target: session.sessionId, targetRequestId: q2,
      })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.state, 'withdrawn')
      assert.equal(controller.posts.updateQueues.length, updatesBefore)
      const conflict = await call('control', {
        requestId: withdrawId, action: 'withdraw', target: session.sessionId, targetRequestId: q1,
      })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'CONTROL_REQUEST_ID_CONFLICT')
      assert.equal(controller.posts.updateQueues.length, updatesBefore)

      // New withdraw of an already-withdrawn item fails closed without a native call.
      const again = await call('control', {
        requestId: controlId('wd-again'), action: 'withdraw', target: session.sessionId, targetRequestId: q2,
      })
      assert.equal(again.status, 409, again.text)
      assert.equal(again.json.error.code, 'QUEUE_ITEM_ALREADY_WITHDRAWN')
      assert.equal(controller.posts.updateQueues.length, updatesBefore)

      // Unmanaged native inbox item cannot be withdrawn (no bridge-managed operation ID).
      const foreignId = controlId('foreign')
      controller.injectForeignQueued(session, { rpcId: foreignId, text: 'foreign unmanaged queue message' })
      const queueMixed = await call('queue', { target: session.sessionId })
      const foreignItem = queueMixed.json.inbox.nextTurn.find((item) => item.requestId === foreignId)
      assert.ok(foreignItem, 'foreign queued item should be visible in sanitized queue')
      assert.equal(foreignItem.managed, false)
      assert.equal(foreignItem.managedAction, null)
      const updatesBeforeForeign = controller.posts.updateQueues.length
      const foreignWithdraw = await call('control', {
        requestId: controlId('foreign-wd'), action: 'withdraw', target: session.sessionId, targetRequestId: foreignId,
      })
      assert.equal(foreignWithdraw.status, 409, foreignWithdraw.text)
      assert.equal(foreignWithdraw.json.error.code, 'QUEUE_ITEM_UNMANAGED')
      assert.equal(controller.posts.updateQueues.length, updatesBeforeForeign)
      assert.equal(session.inbox['next-turn'].some((m) => m.source.rpcId === foreignId), true)
      return 'withdraw removes next-turn item; replay/conflict/already-withdrawn/unmanaged guarded'
    })

    await test('withdraw too-late: a started/delivered queue item is never removed or claimed as withdrawn', async () => {
      const session = addSession('toolate')
      const { gate } = await startHeldTurn(session)
      const q1 = controlId('late-q')
      const r1 = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, text: 'will start first' })
      assert.equal(r1.status, 200, r1.text)
      const q2 = controlId('late-q2')
      const r2 = await call('control', { requestId: q2, action: 'queue', target: session.sessionId, text: 'second' })
      assert.equal(r2.status, 200, r2.text)
      // Hold turn 2 so q1 is delivered/started while q2 is still pending.
      const gate2 = controller.hold(session, 2, 1)
      gate.release()
      await waitFor(() => session.activeTurn === 2 && turnOfRequest(controller, session.sessionId, q1) === 2, { label: 'q1 started in turn 2' })
      await waitFor(() => session.inbox['next-turn'].some((m) => m.source.rpcId === q2), { label: 'q2 pending' })
      const updatesBefore = controller.posts.updateQueues.length
      const wd = await call('control', {
        requestId: controlId('late-wd'), action: 'withdraw', target: session.sessionId, targetRequestId: q1,
      })
      assert.equal(wd.status, 409, wd.text)
      assert.equal(wd.json.error.code, 'QUEUE_ITEM_NOT_PENDING')
      assert.equal(wd.json.error.details.observedState, 'delivered')
      assert.equal(controller.posts.updateQueues.length, updatesBefore)
      assert.equal(userMessages(controller, session.sessionId, q1).length, 1)
      assert.equal((await call('control-status', { requestId: q1 })).json.state, 'delivered')
      gate2.release()
      // q2 delivered later; no stale withdrawal record
      await waitFor(() => turnOfRequest(controller, session.sessionId, q2) === 3, { label: 'q2 delivered in turn 3' })
      await waitFor(() => !session.running, { label: 'too-late session idle' })
      assert.equal((await call('control-status', { requestId: q1 })).json.state, 'completed')
      return 'started/delivered item withdrawal rejected as QUEUE_ITEM_NOT_PENDING; no native remove'
    })

    await test('native steering: next-step guidance delivered in the expected turn, distinct from queue, replay/conflict and turn/request guards', async () => {
      const session = addSession('steer')
      const { gate, startRequestId } = await startHeldTurn(session)
      const s1 = controlId('steer')
      const secret = 'SECRET_STEER_TEXT_7b2'
      const res = await call('control', {
        requestId: s1, action: 'steer', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, text: `${secret} immediate guidance`,
      })
      assert.equal(res.status, 200, res.text)
      assert.equal(res.json.action, 'steer')
      assert.equal(res.json.nativeAccepted, true)
      assert.equal(res.json.state, 'steering_queued')
      assert.equal(res.json.steeringQueued, true)
      assert.equal(res.json.queued, false)
      assert.equal(res.json.delivered, false)
      assert.equal(res.json.nativeTarget, 'next-step')
      assert.equal(res.json.targetTurnMatched, true)
      assert.equal(res.json.paused, false)
      assert.ok(res.json.nativeMessageId)
      assertNoSecret(res.json, secret, 'steer receipt')

      const queue = await call('queue', { target: session.sessionId })
      assert.deepEqual(queue.json.inbox.nextStep.map((item) => [item.requestId, item.position, item.managedAction]), [[s1, 0, 'steer']])
      assert.equal(queue.json.inbox.nextTurn.length, 0)

      // Queue is a different native target and is not conflated with steering.
      const q1 = controlId('steer-q')
      const q = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, text: 'ordinary queued follow-up' })
      assert.equal(q.status, 200, q.text)
      assert.equal(q.json.nativeTarget, 'next-turn')
      assert.equal(q.json.queued, true)

      const promptsBeforeGuards = controller.posts.prompts.length
      const wrongTurn = await call('control', {
        requestId: controlId('steer-wrong-turn'), action: 'steer', target: session.sessionId,
        expectedTurn: 2, text: 'wrong turn', waitSeconds: 0,
      })
      assert.equal(wrongTurn.status, 409, wrongTurn.text)
      assert.equal(wrongTurn.json.error.code, 'TURN_MISMATCH')
      const wrongRequest = await call('control', {
        requestId: controlId('steer-wrong-req'), action: 'steer', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: q1, text: 'wrong request',
      })
      assert.equal(wrongRequest.status, 409, wrongRequest.text)
      assert.equal(wrongRequest.json.error.code, 'REQUEST_MISMATCH')
      assert.equal(controller.posts.prompts.length, promptsBeforeGuards)

      // Replay same ID+params: no duplicate prompt; different text conflicts.
      const promptsForS1 = controller.posts.prompts.filter((p) => p.requestId === s1).length
      const replay = await call('control', {
        requestId: s1, action: 'steer', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, text: `${secret} immediate guidance`,
      })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.state, 'steering_queued')
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === s1).length, promptsForS1)
      const conflict = await call('control', {
        requestId: s1, action: 'steer', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, text: 'different guidance',
      })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'CONTROL_REQUEST_ID_CONFLICT')
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === s1).length, promptsForS1)

      gate.release()
      await waitFor(() => !session.running && turnOfRequest(controller, session.sessionId, q1) === 2, { label: 'steer + queue drain', timeoutMs: 5000 })
      const status = await call('control-status', { requestId: s1 })
      assert.equal(status.status, 200, status.text)
      assert.equal(status.json.state, 'completed')
      assert.equal(status.json.turn, 1)
      assert.equal(status.json.targetTurnMatched, true)
      assert.equal(status.json.started, true)
      assert.equal(status.json.delivered, true)
      assert.equal(status.json.completed, true)
      assert.equal(status.json.steeringQueued, false)
      assert.equal(turnOfRequest(controller, session.sessionId, s1), 1)
      assert.equal(turnOfRequest(controller, session.sessionId, q1), 2)
      assert.equal(userMessages(controller, session.sessionId, s1).length, 1)
      assert.equal(userMessages(controller, session.sessionId, q1).length, 1)
      assert.ok(status.json.lifecycle.some((event) => event.state === 'delivered' && event.steering === true && event.turn === 1))
      assert.ok(status.json.lifecycle.some((event) => event.state === 'claimed' && event.target === 'next-step' && event.turn === 1))
      return 'steer next-step delivered in turn 1; queue next-turn in turn 2; guards/replay/conflict verified'
    })

    await test('steering target-turn race: late steer is delivered in a later turn, flagged targetTurnMatched=false, never re-injected', async () => {
      const session = addSession('steer-race')
      const { gate } = await startHeldTurn(session)
      session.endTurnWithoutSteer = true
      const s2 = controlId('race-steer')
      const res = await call('control', {
        requestId: s2, action: 'steer', target: session.sessionId, expectedTurn: 1, text: 'race guidance',
      })
      assert.equal(res.status, 200, res.text)
      assert.equal(res.json.steeringQueued, true)
      assert.equal(res.json.targetTurnMatched, true)
      gate.release()
      await waitFor(() => !session.running && turnOfRequest(controller, session.sessionId, s2) === 2, { label: 'late steer delivered in turn 2', timeoutMs: 5000 })
      const status = await call('control-status', { requestId: s2 })
      assert.equal(status.status, 200, status.text)
      assert.equal(status.json.delivered, true)
      assert.equal(status.json.started, true)
      assert.equal(status.json.turn, 2)
      assert.equal(status.json.targetTurnMatched, false)
      assert.equal(status.json.state, 'completed')
      assert.equal(turnOfRequest(controller, session.sessionId, s2), 2)
      assert.equal(userMessages(controller, session.sessionId, s2).length, 1)
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === s2).length, 1)
      // A replay after the race must not promise the original turn and must not inject a second message.
      const replay = await call('control', {
        requestId: s2, action: 'steer', target: session.sessionId, expectedTurn: 1, text: 'race guidance',
      })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.targetTurnMatched, false)
      assert.equal(replay.json.turn, 2)
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === s2).length, 1)
      assert.equal(userMessages(controller, session.sessionId, s2).length, 1)
      return 'late steer delivered in turn 2; targetTurnMatched=false reported; no duplicate/native retry'
    })

    await test('promote queued item to steering: native updateQueue steer moves next-turn to next-step, target guards and replay', async () => {
      const session = addSession('promote')
      const { gate, startRequestId } = await startHeldTurn(session)
      const q1 = controlId('promote-q1')
      const q2 = controlId('promote-q2')
      const r1 = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, text: 'promote me' })
      const r2 = await call('control', { requestId: q2, action: 'queue', target: session.sessionId, text: 'stay queued' })
      assert.equal(r1.status, 200, r1.text)
      assert.equal(r2.status, 200, r2.text)

      const updatesBefore = controller.posts.updateQueues.length
      const wrongTurn = await call('control', {
        requestId: controlId('promote-wrong-turn'), action: 'promote', target: session.sessionId,
        expectedTurn: 2, targetRequestId: q1,
      })
      assert.equal(wrongTurn.status, 409, wrongTurn.text)
      assert.equal(wrongTurn.json.error.code, 'TURN_MISMATCH')
      assert.equal(controller.posts.updateQueues.length, updatesBefore)
      const wrongRequest = await call('control', {
        requestId: controlId('promote-wrong-req'), action: 'promote', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: q1, targetRequestId: q1,
      })
      assert.equal(wrongRequest.status, 409, wrongRequest.text)
      assert.equal(wrongRequest.json.error.code, 'REQUEST_MISMATCH')
      assert.equal(controller.posts.updateQueues.length, updatesBefore)

      const promoteId = controlId('promote')
      const promote = await call('control', {
        requestId: promoteId, action: 'promote', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, targetRequestId: q1,
      })
      assert.equal(promote.status, 200, promote.text)
      assert.equal(promote.json.action, 'promote')
      assert.equal(promote.json.nativeAccepted, true)
      assert.equal(promote.json.state, 'steering_queued')
      assert.equal(promote.json.steeringQueued, true)
      assert.equal(promote.json.targetTurnMatched, true)
      assert.equal(promote.json.nativeMessageId, r1.json.nativeMessageId)
      assert.equal(controller.posts.updateQueues.length, updatesBefore + 1)
      assert.equal(controller.posts.updateQueues.at(-1).kind, 'steer')
      assert.equal(controller.posts.updateQueues.at(-1).itemId, r1.json.nativeMessageId)
      assert.ok(promote.json.lifecycle.some((event) => event.state === 'queued'))
      assert.ok(promote.json.lifecycle.some((event) => event.state === 'removed_canceled' && event.target === 'next-turn'))
      assert.ok(promote.json.lifecycle.some((event) => event.state === 'steering_queued' && event.target === 'next-step'))

      const queue = await call('queue', { target: session.sessionId })
      assert.deepEqual(queue.json.inbox.nextStep.map((item) => item.requestId), [q1])
      assert.deepEqual(queue.json.inbox.nextTurn.map((item) => item.requestId), [q2])

      // Replay has no second updateQueue; conflict rejected; already-steering rejects a fresh promote.
      const replay = await call('control', {
        requestId: promoteId, action: 'promote', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, targetRequestId: q1,
      })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.steeringQueued, true)
      assert.equal(controller.posts.updateQueues.length, updatesBefore + 1)
      const conflict = await call('control', {
        requestId: promoteId, action: 'promote', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, targetRequestId: q2,
      })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'CONTROL_REQUEST_ID_CONFLICT')
      const again = await call('control', {
        requestId: controlId('promote-again'), action: 'promote', target: session.sessionId,
        expectedTurn: 1, targetRequestId: q1,
      })
      assert.equal(again.status, 409, again.text)
      assert.equal(again.json.error.code, 'QUEUE_ITEM_ALREADY_STEERING')
      assert.equal(controller.posts.updateQueues.length, updatesBefore + 1)

      gate.release()
      await waitFor(() => !session.running && turnOfRequest(controller, session.sessionId, q2) === 2, { label: 'promote drain', timeoutMs: 5000 })
      assert.equal(turnOfRequest(controller, session.sessionId, q1), 1)
      assert.equal(turnOfRequest(controller, session.sessionId, q2), 2)
      const q1Status = await call('control-status', { requestId: q1 })
      assert.equal(q1Status.json.state, 'completed')
      assert.equal(q1Status.json.turn, 1)
      assert.equal(q1Status.json.targetTurnMatched, null)
      const promoteStatus = await call('control-status', { requestId: promoteId })
      assert.equal(promoteStatus.status, 200, promoteStatus.text)
      assert.equal(promoteStatus.json.action, 'promote')
      assert.equal(promoteStatus.json.state, 'completed')
      assert.equal(promoteStatus.json.turn, 1)
      assert.equal(promoteStatus.json.targetTurnMatched, true)
      assert.equal(promoteStatus.json.targetRequestId, q1)
      const q2Status = await call('control-status', { requestId: q2 })
      assert.equal(q2Status.json.state, 'completed')
      assert.equal(q2Status.json.turn, 2)
      return 'promoted q1 delivered in turn 1, q2 queued turn 2; updateQueue steer once; guards/replay verified'
    })

    await test('native stop aborts the exact turn, preserves queued inbox, never claims pause, and replay does not cancel twice', async () => {
      const session = addSession('stop')
      const { gate, startRequestId } = await startHeldTurn(session)
      const q1 = controlId('stop-q')
      const q = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, text: 'preserve me across stop' })
      assert.equal(q.status, 200, q.text)

      const cancelsBefore = controller.posts.cancels.length
      const wrongTurn = await call('control', {
        requestId: controlId('stop-wrong-turn'), action: 'stop', target: session.sessionId, expectedTurn: 2,
      })
      assert.equal(wrongTurn.status, 409, wrongTurn.text)
      assert.equal(wrongTurn.json.error.code, 'TURN_MISMATCH')
      const wrongRequest = await call('control', {
        requestId: controlId('stop-wrong-req'), action: 'stop', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: q1,
      })
      assert.equal(wrongRequest.status, 409, wrongRequest.text)
      assert.equal(wrongRequest.json.error.code, 'REQUEST_MISMATCH')
      assert.equal(controller.posts.cancels.length, cancelsBefore)

      const stopId = controlId('stop')
      const stop = await call('control', {
        requestId: stopId, action: 'stop', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, waitSeconds: 3,
      })
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.action, 'stop')
      assert.equal(stop.json.nativeAccepted, true)
      assert.equal(stop.json.state, 'stopped')
      assert.equal(stop.json.aborted, true)
      assert.equal(stop.json.turnEnded, true)
      assert.equal(stop.json.turnEndReasonKind, 'aborted')
      assert.equal(stop.json.paused, false)
      assert.equal(stop.json.nativePaused, false)
      assert.equal(stop.json.pauseSupported, false)
      assert.equal(stop.json.stopKind, 'native_cancel_keep_inbox')
      assert.equal(stop.json.queuePreserved, true)
      assert.equal(stop.json.pendingQueueAhead, 1)
      assert.equal(controller.posts.cancels.length, cancelsBefore + 1)
      assert.equal(controller.posts.cancels.at(-1).sessionId, session.sessionId)
      assert.equal(session.running, false)
      assert.deepEqual(session.inbox['next-turn'].map((m) => m.source.rpcId), [q1])
      const qStatusAfterStop = await call('control-status', { requestId: q1 })
      assert.equal(qStatusAfterStop.json.state, 'queued')
      assert.equal(qStatusAfterStop.json.aborted, false)
      assert.equal(qStatusAfterStop.json.delivered, false)

      // Replay same stop ID: observed state only, no second native cancel.
      const replay = await call('control', {
        requestId: stopId, action: 'stop', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, waitSeconds: 0,
      })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.state, 'stopped')
      assert.equal(replay.json.aborted, true)
      assert.equal(controller.posts.cancels.length, cancelsBefore + 1)
      const conflict = await call('control', {
        requestId: stopId, action: 'stop', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: q1,
      })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'CONTROL_REQUEST_ID_CONFLICT')
      assert.equal(controller.posts.cancels.length, cancelsBefore + 1)

      // Idle stop is rejected before any cancel.
      const idleStop = await call('control', {
        requestId: controlId('stop-idle'), action: 'stop', target: session.sessionId, expectedTurn: 2,
      })
      assert.equal(idleStop.status, 409, idleStop.text)
      assert.equal(idleStop.json.error.code, 'SESSION_NOT_RUNNING')
      assert.equal(controller.posts.cancels.length, cancelsBefore + 1)
      return 'cancel kept inbox; stopped vs stop_accepted distinct; replay/conflict/idle guards verified'
    })

    await test('continue is an explicit new native turn after stop: queued item runs first FIFO, prior turn stays aborted, replay safe', async () => {
      const session = addSession('continue')
      const { startRequestId } = await startHeldTurn(session)
      const q1 = controlId('cont-q')
      const q = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, text: 'pre-existing queued before stop' })
      assert.equal(q.status, 200, q.text)
      const stopId = controlId('stop-for-continue')
      const stop = await call('control', {
        requestId: stopId, action: 'stop', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, waitSeconds: 3,
      })
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.state, 'stopped')

      const promptsBefore = controller.posts.prompts.length
      const missing = await call('control', {
        requestId: controlId('continue-missing'), action: 'continue', target: session.sessionId, text: 'no stop ref',
      })
      assert.equal(missing.status, 400, missing.text)
      assert.equal(missing.json.error.code, 'CONTROL_AFTER_STOP_REQUIRED')
      const wrongStop = await call('control', {
        requestId: controlId('continue-wrong-stop'), action: 'continue', target: session.sessionId,
        afterStopRequestId: q1, text: 'not a stop',
      })
      assert.equal(wrongStop.status, 409, wrongStop.text)
      assert.equal(wrongStop.json.error.code, 'STOP_OPERATION_REQUIRED')
      assert.equal(controller.posts.prompts.length, promptsBefore)

      const contId = controlId('continue')
      const cont = await call('control', {
        requestId: contId, action: 'continue', target: session.sessionId,
        afterStopRequestId: stopId, text: 'explicit continuation prompt for a new turn', waitSeconds: 3,
      })
      assert.equal(cont.status, 200, cont.text)
      assert.equal(cont.json.action, 'continue')
      assert.equal(cont.json.nativeAccepted, true)
      assert.ok(['delivered', 'completed'].includes(cont.json.state), cont.json.state)
      assert.equal(cont.json.delivered, true)
      assert.equal(cont.json.paused, false)
      assert.equal(cont.json.nativePaused, false)
      assert.equal(cont.json.continuation.kind, 'new_turn_with_explicit_prompt')
      assert.equal(cont.json.continuation.afterStopRequestId, stopId)
      assert.equal(cont.json.continuation.previousTurn, 1)
      assert.equal(cont.json.continuation.nativePaused, false)
      assert.equal(cont.json.continuation.resumedAbortedTurn, false)
      assert.equal(cont.json.continuation.newTurn, true)
      assert.equal(cont.json.targetTurnMatched, true)
      assert.equal(cont.json.turn, 3)
      assert.equal(turnOfRequest(controller, session.sessionId, q1), 2)
      assert.equal(turnOfRequest(controller, session.sessionId, contId), 3)
      assert.equal(turnOfRequest(controller, session.sessionId, startRequestId), 1)
      assert.equal(userMessages(controller, session.sessionId, q1).length, 1)
      assert.equal(userMessages(controller, session.sessionId, contId).length, 1)
      const events = controller.eventsFor(session.sessionId)
      const turn1End = events.find((event) => event.type === 'turn/end' && event.data?.turn === 1)
      assert.equal(turn1End?.data?.reason?.kind, 'aborted')
      // No assistant reply was invented for the aborted turn 1.
      assert.equal(events.some((event) => event.type === 'assistant/message' && event.data?.turn === 1), false)

      const replay = await call('control', {
        requestId: contId, action: 'continue', target: session.sessionId,
        afterStopRequestId: stopId, text: 'explicit continuation prompt for a new turn',
      })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.delivered, true)
      assert.equal(replay.json.turn, 3)
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === contId).length, 1)
      const conflict = await call('control', {
        requestId: contId, action: 'continue', target: session.sessionId,
        afterStopRequestId: stopId, text: 'a different continuation prompt',
      })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'CONTROL_REQUEST_ID_CONFLICT')
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === contId).length, 1)
      return 'aborted turn 1 untouched; queued item turn 2; explicit continuation new turn 3; replay/conflict verified'
    })

    await test('stop wait timeout: accepted stop remains stop_accepted; remote abort state later becomes stopped with no second cancel', async () => {
      const session = addSession('stop-wait')
      const { gate, startRequestId } = await startHeldTurn(session)
      session.delayAbort = true
      const cancelsBefore = controller.posts.cancels.length
      const stopId = controlId('stop-delayed')
      const res = await call('control', {
        requestId: stopId, action: 'stop', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, waitSeconds: 1,
      })
      assert.equal(res.status, 200, res.text)
      assert.equal(res.json.nativeAccepted, true)
      assert.equal(res.json.state, 'stop_accepted')
      assert.equal(res.json.timedOut, true)
      assert.equal(res.json.stoppedWaiting, true)
      assert.equal(res.json.turnEnded, false)
      assert.equal(res.json.aborted, false)
      assert.equal(res.json.paused, false)
      assert.ok(res.json.waitedMs >= 900, `waitedMs=${res.json.waitedMs}`)
      assert.equal(controller.posts.cancels.length, cancelsBefore + 1)
      assert.equal(session.running, true)

      controller.completeAbort(session)
      gate.release()
      await waitFor(() => !session.running, { label: 'delayed abort settled', timeoutMs: 5000 })
      const status = await call('control-status', { requestId: stopId, waitSeconds: 2 })
      assert.equal(status.status, 200, status.text)
      assert.equal(status.json.state, 'stopped')
      assert.equal(status.json.aborted, true)
      assert.equal(status.json.turnEnded, true)
      assert.equal(status.json.turnEndReasonKind, 'aborted')
      assert.equal(status.json.timedOut, false)
      assert.equal(status.json.nativeAccepted, true)
      assert.equal(controller.posts.cancels.length, cancelsBefore + 1)
      return 'wait timed out only locally; accepted stop later reconciled to stopped; one native cancel'
    })

    await test('uncertain submission recovery: prompt failure before/after native admission replays same ID without duplicate injection', async () => {
      // (a) native prompt throws before admission -> 502 uncertain; replay safely prompts once.
      const sessionA = addSession('uncertain-before')
      const { gate: gateA } = await startHeldTurn(sessionA)
      const qA = controlId('uncertain-a')
      controller.faults.failNextPrompt = true
      const failedA = await call('control', { requestId: qA, action: 'queue', target: sessionA.sessionId, text: 'retry me after uncertain' })
      assert.equal(failedA.status, 502, failedA.text)
      assert.equal(failedA.json.error.code, 'CONTROL_PROMPT_UNCERTAIN')
      assert.equal(failedA.json.error.details.state, 'uncertain')
      const statusA = await call('control-status', { requestId: qA })
      assert.equal(statusA.status, 200, statusA.text)
      assert.equal(statusA.json.state, 'uncertain')
      assert.equal(statusA.json.nativeAccepted, null)
      assert.equal(sessionA.inbox['next-turn'].some((m) => m.source.rpcId === qA), false)
      const replayA = await call('control', { requestId: qA, action: 'queue', target: sessionA.sessionId, text: 'retry me after uncertain' })
      assert.equal(replayA.status, 200, replayA.text)
      assert.equal(replayA.json.state, 'queued')
      assert.equal(replayA.json.nativeAccepted, true)
      assert.equal(sessionA.inbox['next-turn'].filter((m) => m.source.rpcId === qA).length, 1)
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === qA && !p.duplicate).length, 1)
      gateA.release()
      await waitFor(() => !sessionA.running && turnOfRequest(controller, sessionA.sessionId, qA) === 2, { label: 'uncertain-before drain', timeoutMs: 5000 })
      assert.equal(userMessages(controller, sessionA.sessionId, qA).length, 1)

      // (b) native admitted the prompt but the call threw -> 502 uncertain; replay observes the admitted message, no re-prompt.
      const sessionB = addSession('uncertain-after')
      const { gate: gateB } = await startHeldTurn(sessionB)
      const qB = controlId('uncertain-b')
      controller.faults.throwAfterAccept = true
      const failedB = await call('control', { requestId: qB, action: 'queue', target: sessionB.sessionId, text: 'admitted then uncertain' })
      assert.equal(failedB.status, 502, failedB.text)
      assert.equal(failedB.json.error.code, 'CONTROL_PROMPT_UNCERTAIN')
      assert.equal(sessionB.inbox['next-turn'].some((m) => m.source.rpcId === qB), true)
      const promptsB = controller.posts.prompts.filter((p) => p.requestId === qB).length
      assert.equal(promptsB, 1)
      const statusB = await call('control-status', { requestId: qB })
      assert.equal(statusB.json.state, 'queued')
      assert.equal(statusB.json.nativeAccepted, true)
      assert.equal(statusB.json.nativeMessageId !== null, true)
      const replayB = await call('control', { requestId: qB, action: 'queue', target: sessionB.sessionId, text: 'admitted then uncertain' })
      assert.equal(replayB.status, 200, replayB.text)
      assert.equal(replayB.json.state, 'queued')
      assert.equal(controller.posts.prompts.filter((p) => p.requestId === qB).length, promptsB)
      assert.equal(sessionB.inbox['next-turn'].filter((m) => m.source.rpcId === qB).length, 1)
      gateB.release()
      await waitFor(() => !sessionB.running && turnOfRequest(controller, sessionB.sessionId, qB) === 2, { label: 'uncertain-after drain', timeoutMs: 5000 })
      assert.equal(userMessages(controller, sessionB.sessionId, qB).length, 1)
      return 'pre-admission failure recovered by one prompt; post-admission uncertainty recovered by observation; no duplicates'
    })

    await test('continue recovery: prompt failure is uncertain; same-ID replay observes only (no second prompt, record stays uncertain, never failed); a different requestId for the same stop is rejected', async () => {
      const session = addSession('continue-prompt-uncertain')
      const { gate, startRequestId } = await startHeldTurn(session)
      const stopId = controlId('cont-uncertain-stop')
      const stop = await call('control', {
        requestId: stopId, action: 'stop', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, waitSeconds: 3,
      })
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.state, 'stopped')
      const promptsFor = (id) => controller.posts.prompts.filter((p) => p.requestId === id && !p.duplicate).length
      const contId = controlId('cont-uncertain')
      controller.faults.failNextPrompt = true
      const failed = await call('control', {
        requestId: contId, action: 'continue', target: session.sessionId,
        afterStopRequestId: stopId, text: 'continue whose prompt throws', waitSeconds: 0,
      })
      assert.equal(failed.status, 502, failed.text)
      assert.equal(failed.json.error.code, 'CONTROL_PROMPT_UNCERTAIN')
      assert.equal(failed.json.error.details.state, 'uncertain')
      assert.equal(promptsFor(contId), 0)
      const status1 = await call('control-status', { requestId: contId })
      assert.equal(status1.status, 200, status1.text)
      assert.equal(status1.json.state, 'uncertain')
      assert.equal(status1.json.nativeAccepted, null)
      assert.equal(session.inbox['next-turn'].some((m) => m.source.rpcId === contId), false)

      // Same-ID replay is observation-only: no second prompt, record stays uncertain (not failed/409).
      const replay = await call('control', {
        requestId: contId, action: 'continue', target: session.sessionId,
        afterStopRequestId: stopId, text: 'continue whose prompt throws', waitSeconds: 0,
      })
      assert.equal(replay.status, 502, replay.text)
      assert.equal(replay.json.error.code, 'CONTROL_PROMPT_UNCERTAIN')
      assert.equal(replay.json.error.details.observationOnly, true)
      assert.equal(replay.json.error.details.state, 'uncertain')
      assert.equal(promptsFor(contId), 0, 'same-ID replay must never re-prompt')
      const status2 = await call('control-status', { requestId: contId })
      assert.equal(status2.json.state, 'uncertain')
      assert.equal(status2.json.nativeAccepted, null)

      // A different requestId for the same stop must not attempt a second continuation.
      const otherId = controlId('cont-uncertain-other')
      const other = await call('control', {
        requestId: otherId, action: 'continue', target: session.sessionId,
        afterStopRequestId: stopId, text: 'second continuation attempt', waitSeconds: 0,
      })
      assert.equal(other.status, 409, other.text)
      assert.equal(other.json.error.code, 'CONTINUE_ALREADY_ATTEMPTED')
      assert.equal(promptsFor(otherId), 0)
      assert.equal(session.inbox['next-turn'].some((m) => m.source.rpcId === otherId), false)
      gate.release()
      await waitFor(() => !session.running, { label: 'continue-uncertain session idle', timeoutMs: 5000 })
      return 'prompt throw => uncertain; same-ID replay observation-only/0 prompts/record uncertain; new-ID continue => 409; no duplicate prompt'
    })

    await test('authorization/cross-session isolation: unauthorized, denied, subagent targets rejected; stopping A never affects B or its queue', async () => {
      const outside = addSession('outside', { cwd: outsideCwd })
      const denied = addSession('denied', { id: deniedSessionId })
      const subagent = addSession('subagent', { origin: 'subagent' })
      const promptsBefore = controller.posts.prompts.length
      const cancelsBefore = controller.posts.cancels.length
      for (const [session, code] of [
        [outside, 'CONTROL_SESSION_NOT_AUTHORIZED'],
        [denied, 'TARGET_DENIED'],
        [subagent, 'CONTROL_SUBAGENT_UNSUPPORTED'],
      ]) {
        const control = await call('control', {
          requestId: controlId('denied-ctrl'), action: 'queue', target: session.sessionId, text: 'must be rejected',
        })
        assert.equal(control.status, 403, `${code}: ${control.text}`)
        assert.equal(control.json.error.code, code)
        const queue = await call('queue', { target: session.sessionId })
        assert.equal(queue.status, 403, `${code} queue: ${queue.text}`)
        assert.equal(queue.json.error.code, code)
      }
      assert.equal(controller.posts.prompts.length, promptsBefore)
      assert.equal(controller.posts.cancels.length, cancelsBefore)

      const a = addSession('iso-a')
      const b = addSession('iso-b')
      const heldA = await startHeldTurn(a)
      const heldB = await startHeldTurn(b, { text: 'B held turn', requestId: controlId('start-b') })
      const qa = controlId('iso-qa')
      const qb = controlId('iso-qb')
      const rqa = await call('control', { requestId: qa, action: 'queue', target: a.sessionId, text: 'A queued' })
      const rqb = await call('control', { requestId: qb, action: 'queue', target: b.sessionId, text: 'B queued' })
      assert.equal(rqa.status, 200, rqa.text)
      assert.equal(rqb.status, 200, rqb.text)

      const stopId = controlId('iso-stop-a')
      const stop = await call('control', {
        requestId: stopId, action: 'stop', target: a.sessionId,
        expectedTurn: 1, expectedRequestId: heldA.startRequestId, waitSeconds: 3,
      })
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.state, 'stopped')
      assert.equal(controller.posts.cancels.length, cancelsBefore + 1)
      assert.equal(controller.posts.cancels.at(-1).sessionId, a.sessionId)
      assert.equal(b.running, true, 'stopping A must not stop B')
      assert.deepEqual(b.inbox['next-turn'].map((m) => m.source.rpcId), [qb])
      assert.deepEqual(a.inbox['next-turn'].map((m) => m.source.rpcId), [qa])
      const queueB = await call('queue', { target: b.sessionId })
      assert.equal(queueB.json.activeTurn.turn, 1)
      assert.deepEqual(queueB.json.inbox.nextTurn.map((item) => item.requestId), [qb])

      heldB.gate.release()
      await waitFor(() => !b.running && turnOfRequest(controller, b.sessionId, qb) === 2, { label: 'B drain', timeoutMs: 5000 })
      assert.equal(turnOfRequest(controller, b.sessionId, heldB.startRequestId), 1)
      assert.equal(turnOfRequest(controller, b.sessionId, qb), 2)
      assert.equal(controller.posts.cancels.filter((c) => c.sessionId === b.sessionId).length, 0)
      assert.equal(turnOfRequest(controller, a.sessionId, qa), null)
      return 'outside/denied/subagent rejected before native calls; only A cancelled, B ran through its queued item'
    })

    await test('read-only sanitization: queue/control-status/doctor/audit/control store contain no message text, assistant text or reasoning', async () => {
      const session = addSession('sanitize')
      const { gate } = await startHeldTurn(session)
      const secret = 'SECRET_QUEUE_TEXT_sanitize_4d8'
      const q1 = controlId('sanitize-q')
      const res = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, text: `${secret} body` })
      assert.equal(res.status, 200, res.text)
      assertNoSecret(res, secret, 'queue receipt')
      const queue = await call('queue', { target: session.sessionId })
      assert.equal(queue.status, 200, queue.text)
      assertNoSecret(queue.json, secret, 'queue view')
      assertNoSecret(queue.json, 'mock assistant turn', 'queue view')
      assertNoSecret(queue.json, 'SECRET_REASONING_control_marker_5c1', 'queue view')
      const status = await call('control-status', { requestId: q1 })
      assert.equal(status.status, 200, status.text)
      assertNoSecret(status.json, secret, 'control-status')
      assertNoSecret(status.json, 'SECRET_REASONING_control_marker_5c1', 'control-status')
      const doctor = await call('doctor', {})
      assertNoSecret(doctor.json, secret, 'doctor')
      // Session inspect/public APIs are not returned by queue/control-status; only IDs/seqs/flags.
      assert.equal('events' in status.json, false)
      assert.equal('messages' in status.json, false)

      gate.release()
      await waitFor(() => !session.running && turnOfRequest(controller, session.sessionId, q1) === 2, { label: 'sanitize drain', timeoutMs: 5000 })
      assert.equal(session.events.some((event) => event.type === 'assistant/message'), true)
      assert.equal(session.events.some((event) => JSON.stringify(event).includes('SECRET_REASONING_control_marker_5c1')), true)
      const completed = await call('control-status', { requestId: q1 })
      assert.equal(completed.json.state, 'completed')
      assertNoSecret(completed.json, 'SECRET_REASONING_control_marker_5c1', 'completed control-status')

      const auditText = readFileSync(join(dataDir, 'audit.jsonl'), 'utf8')
      assert.ok(auditText.includes('"action":"control"'))
      assert.ok(!auditText.includes(secret), 'audit must not contain queue text')
      assert.ok(!auditText.includes('mock assistant turn'), 'audit must not contain assistant text')
      assert.ok(!auditText.includes('SECRET_REASONING_control_marker_5c1'), 'audit must not contain reasoning')
      const storeText = readFileSync(join(dataDir, 'control-operations.json'), 'utf8')
      const stored = JSON.parse(storeText)
      assert.equal(stored.version, 1)
      assert.ok(stored.operations[q1])
      assert.ok(!storeText.includes(secret), 'control store must not contain text')
      assert.ok(!storeText.includes('SECRET_REASONING_control_marker_5c1'), 'control store must not contain reasoning')
      assert.equal(stored.operations[q1].payloadHash.length, 64)
      assert.ok(!JSON.stringify(stored).includes('text"'), 'control store must not contain text fields')
      return 'no text/assistant/reasoning in queue, control-status, audit or control store; only IDs/seqs/flags'
    })

    await test('validation and precise unsupported inputs: text-only control, required fields, bad IDs/action/turn/cursor fail cleanly', async () => {
      const session = addSession('validate')
      const promptsBefore = controller.posts.prompts.length
      const cases = [
        ['control', { requestId: 'short', action: 'queue', target: session.sessionId, text: 'x' }, 400, 'BAD_REQUEST_ID'],
        ['control', { requestId: controlId('bad-action'), action: 'teleport', target: session.sessionId }, 400, 'BAD_CONTROL_ACTION'],
        ['control', { requestId: controlId('missing-text'), action: 'queue', target: session.sessionId }, 400, 'CONTROL_TEXT_REQUIRED'],
        ['control', { requestId: controlId('blank-text'), action: 'queue', target: session.sessionId, text: '   ' }, 400, 'CONTROL_TEXT_REQUIRED'],
        ['control', { requestId: controlId('input-files'), action: 'queue', target: session.sessionId, text: 'x', inputFiles: [{ path: 'x', as: 'file' }] }, 400, 'CONTROL_INPUT_UNSUPPORTED'],
        ['control', { requestId: controlId('steer-no-turn'), action: 'steer', target: session.sessionId, text: 'x' }, 400, 'CONTROL_EXPECTED_TURN_REQUIRED'],
        ['control', { requestId: controlId('stop-bad-turn'), action: 'stop', target: session.sessionId, expectedTurn: 0 }, 400, 'CONTROL_EXPECTED_TURN_INVALID'],
        ['control', { requestId: controlId('continue-turn'), action: 'continue', target: session.sessionId, expectedTurn: 1, text: 'x' }, 400, 'CONTROL_FIELD_INVALID'],
        ['control', { requestId: controlId('queue-no-turn-session'), action: 'queue', target: session.sessionId, text: 'x' }, 409, 'SESSION_NOT_RUNNING'],
        ['control', { requestId: controlId('withdraw-no-target'), action: 'withdraw', target: session.sessionId }, 400, 'CONTROL_TARGET_REQUEST_REQUIRED'],
        ['control', { requestId: controlId('continue-no-stop'), action: 'continue', target: session.sessionId, text: 'x' }, 400, 'CONTROL_AFTER_STOP_REQUIRED'],
        ['control', { requestId: controlId('unknown-target'), action: 'queue', target: 'no-such-session', text: 'x' }, 404, 'TARGET_NOT_FOUND'],
      ]
      for (const [action, payload, status, code] of cases) {
        const res = await call(action, payload)
        assert.equal(res.status, status, `${code}: ${res.text}`)
        assert.equal(res.json.error.code, code, `${code}: ${res.text}`)
      }
      assert.equal(controller.posts.prompts.length, promptsBefore)
      const notFound = await call('control-status', { requestId: controlId('missing-op') })
      assert.equal(notFound.status, 404, notFound.text)
      assert.equal(notFound.json.error.code, 'CONTROL_OPERATION_NOT_FOUND')
      const badCursor = await call('control-status', { requestId: 'nonexistent-but-valid', afterSeq: -1 })
      assert.equal(badCursor.status, 404, badCursor.text)
      // A known operation rejects bad cursor syntax.
      const session2 = addSession('validate-cursor')
      const { gate } = await startHeldTurn(session2)
      const q = controlId('cursor-q')
      await call('control', { requestId: q, action: 'queue', target: session2.sessionId, text: 'one' })
      const badAfter = await call('control-status', { requestId: q, afterSeq: -1 })
      assert.equal(badAfter.status, 400, badAfter.text)
      assert.equal(badAfter.json.error.code, 'BAD_AFTER_SEQ')
      gate.release()
      await waitFor(() => !session2.running, { label: 'validate drain', timeoutMs: 5000 })
      return '12 validation/unsupported cases rejected before native mutations; cursor validation verified'
    })

    await test('client CLI v4: doctor, queue, control queue/steer/stop, control-status and bounded wait exit codes', async () => {
      const session = addSession('cli')
      const { gate, startRequestId } = await startHeldTurn(session)
      const doctor = await runClient(['doctor'])
      assert.equal(doctor.code, 0, doctor.stderr || doctor.stdout)
      assert.equal(doctor.parsed.command, 'doctor')
      assert.equal(doctor.parsed.clientVersion, 5)
      assert.equal(doctor.parsed.capabilitiesSummary.stop, true)
      assert.equal(doctor.parsed.capabilitiesSummary.pause, false)

      const q1 = controlId('cli-q')
      const queued = await runClient(['control', '--id', session.sessionId, '--action', 'queue', '--request-id', q1, '--text', 'queued via cli'])
      assert.equal(queued.code, 0, queued.stderr || queued.stdout)
      assert.equal(queued.parsed.command, 'control')
      assert.equal(queued.parsed.state, 'queued')
      assert.equal(queued.parsed.nativeTarget, 'next-turn')

      const queue = await runClient(['queue', '--id', session.sessionId])
      assert.equal(queue.code, 0, queue.stderr || queue.stdout)
      assert.equal(queue.parsed.command, 'queue')
      assert.deepEqual(queue.parsed.inbox.nextTurn.map((item) => item.requestId), [q1])

      const timed = await runClient(['control-status', '--request-id', q1, '--wait', '1'])
      assert.equal(timed.code, 3, timed.stderr || timed.stdout)
      assert.equal(timed.parsed.command, 'control-status')
      assert.equal(timed.parsed.timedOut, true)
      assert.equal(timed.parsed.stoppedWaiting, true)

      const s1 = controlId('cli-steer')
      const steer = await runClient([
        'control', '--id', session.sessionId, '--action', 'steer', '--request-id', s1,
        '--expected-turn', '1', '--expected-request-id', startRequestId, '--text', 'steer via cli',
      ])
      assert.equal(steer.code, 0, steer.stderr || steer.stdout)
      assert.equal(steer.parsed.state, 'steering_queued')
      assert.equal(steer.parsed.nativeTarget, 'next-step')

      const stopId = controlId('cli-stop')
      const stop = await runClient([
        'control', '--id', session.sessionId, '--action', 'stop', '--request-id', stopId,
        '--expected-turn', '1', '--expected-request-id', startRequestId, '--wait', '3',
      ])
      assert.equal(stop.code, 0, stop.stderr || stop.stdout)
      assert.equal(stop.parsed.state, 'stopped')
      assert.equal(stop.parsed.paused, false)
      assert.equal(stop.parsed.nativePaused, false)

      const status = await runClient(['control-status', '--request-id', stopId])
      assert.equal(status.code, 0, status.stderr || status.stdout)
      assert.equal(status.parsed.state, 'stopped')
      assert.equal(status.parsed.aborted, true)

      const conflict = await runClient(['control', '--id', session.sessionId, '--action', 'queue', '--request-id', q1, '--text', 'different'])
      assert.equal(conflict.code, 2, conflict.stderr || conflict.stdout)
      assert.equal(conflict.parsed.error.code, 'CONTROL_REQUEST_ID_CONFLICT')

      const pause = await runClient(['control', '--id', session.sessionId, '--action', 'pause', '--request-id', controlId('cli-pause')])
      assert.equal(pause.code, 2, pause.stderr || pause.stdout)
      assert.equal(pause.parsed.error.code, 'NATIVE_PAUSE_UNSUPPORTED')

      gate.release()
      await waitFor(() => !session.running, { label: 'cli session idle', timeoutMs: 5000 })
      const qStatus = await runClient(['control-status', '--request-id', q1])
      assert.equal(qStatus.code, 0, qStatus.stderr || qStatus.stdout)
      assert.equal(qStatus.parsed.state, 'queued')
      return 'CLI v4: doctor/queue/control/steer/stop/control-status; timeout exit 3; semantic errors exit 2'
    })

    await test('continue while an accepted stop is not yet observed: 409 STOP_NOT_CONFIRMED with no queued prompt; after abort, a new continue runs as a new turn (no pause/resume fabrication)', async () => {
      const session = addSession('continue-aborting')
      const cancelsBefore = controller.posts.cancels.length
      const { gate, startRequestId } = await startHeldTurn(session)
      session.delayAbort = true
      const q1 = controlId('abort-q')
      const q = await call('control', { requestId: q1, action: 'queue', target: session.sessionId, text: 'queued before delayed stop' })
      assert.equal(q.status, 200, q.text)
      const stopId = controlId('abort-stop')
      const stop = await call('control', {
        requestId: stopId, action: 'stop', target: session.sessionId,
        expectedTurn: 1, expectedRequestId: startRequestId, waitSeconds: 0,
      })
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.nativeAccepted, true)
      assert.equal(stop.json.state, 'stop_accepted')
      assert.equal(stop.json.turnEnded, false)
      assert.equal(session.running, true)
      assert.equal(controller.posts.cancels.length, cancelsBefore + 1)

      const promptsBefore = controller.posts.prompts.length
      const contId = controlId('abort-continue')
      const cont = await call('control', {
        requestId: contId, action: 'continue', target: session.sessionId,
        afterStopRequestId: stopId, text: 'continue while abort is still in flight', waitSeconds: 1,
      })
      assert.equal(cont.status, 409, cont.text)
      assert.equal(cont.json.error.code, 'STOP_NOT_CONFIRMED')
      assert.equal(controller.posts.prompts.length, promptsBefore, 'unconfirmed stop must not queue/continue a prompt')
      assert.equal(session.inbox['next-turn'].some((m) => m.source.rpcId === contId), false, 'rejected continue must not enter native inbox')
      assert.equal(session.running, true, 'stop is still aborting; no forced mutation by continue')

      controller.completeAbort(session)
      gate.release()
      await waitFor(() => !session.running, { label: 'abort observed', timeoutMs: 5000 })
      const stopStatus = await call('control-status', { requestId: stopId, waitSeconds: 1 })
      assert.equal(stopStatus.json.state, 'stopped')
      assert.equal(stopStatus.json.aborted, true)

      // A fresh continue after the aborted stop is observed runs after the pre-stop queued item (FIFO turns 2/3).
      const cont2Id = controlId('abort-continue-after')
      const cont2 = await call('control', {
        requestId: cont2Id, action: 'continue', target: session.sessionId,
        afterStopRequestId: stopId, text: 'continue after observed abort', waitSeconds: 3,
      })
      assert.equal(cont2.status, 200, cont2.text)
      assert.equal(cont2.json.nativeAccepted, true)
      assert.equal(cont2.json.delivered, true)
      assert.equal(cont2.json.paused, false)
      assert.equal(cont2.json.nativePaused, false)
      assert.equal(cont2.json.continuation.previousTurn, 1)
      assert.equal(cont2.json.continuation.nativePaused, false)
      assert.equal(cont2.json.continuation.resumedAbortedTurn, false)
      assert.equal(cont2.json.continuation.newTurn, true)
      assert.equal(cont2.json.turn, 3)
      assert.equal(turnOfRequest(controller, session.sessionId, q1), 2)
      assert.equal(turnOfRequest(controller, session.sessionId, cont2Id), 3)
      const events = controller.eventsFor(session.sessionId)
      assert.equal(events.find((event) => event.type === 'turn/end' && event.data?.turn === 1)?.data?.reason?.kind, 'aborted')
      assert.equal(controller.posts.cancels.length, cancelsBefore + 1)
      return 'continue during unobserved stop => 409 STOP_NOT_CONFIRMED, 0 prompts queued; after observed abort, new continue runs FIFO turn 3; no pause/resume fabrication'
    })

    await test('corrupt control store fails closed for control/control-status but leaves status/doctor readable', async () => {
      const corruptDataDir = join(tmpRoot, 'corrupt-home', 'data', 'dot-dsh-bridge')
      writePreflight(corruptDataDir)
      const corruptText = '{"version":1,"operations":{BROKEN'
      writeFileSync(join(corruptDataDir, 'control-operations.json'), corruptText, 'utf8')
      const corruptBridge = await startBridge({
        dataDir: corruptDataDir,
        controller,
        denySessionIds: [],
        allowedWorkspaceRoots: [tmpRoot],
      })
      try {
        const corruptCall = async (action, payload) => {
          const response = await rawPost(corruptBridge, action, payload)
          return { ...response, json: response.json?.ok === true ? response.json.value : response.json }
        }
        const doctor = await corruptCall('doctor', {})
        assert.equal(doctor.status, 200, doctor.text)
        assert.equal(doctor.json.stores.controlStoreCorrupt, true)
        assert.equal(doctor.json.ready.queue, false)
        assert.equal(doctor.json.ready.stop, false)
        const session = addSession('corrupt')
        const control = await corruptCall('control', {
          requestId: controlId('corrupt-ctrl'), action: 'queue', target: session.sessionId, text: 'must fail closed',
        })
        assert.equal(control.status, 503, control.text)
        assert.equal(control.json.error.code, 'CONTROL_STORE_UNAVAILABLE')
        const status = await corruptCall('control-status', { requestId: controlId('corrupt-status') })
        assert.equal(status.status, 503, status.text)
        assert.equal(status.json.error.code, 'CONTROL_STORE_UNAVAILABLE')
        assert.equal(controller.posts.prompts.filter((p) => p.requestId.startsWith('corrupt-')).length, 0)
        assert.equal(readFileSync(join(corruptDataDir, 'control-operations.json'), 'utf8'), corruptText, 'corrupt store must not be overwritten')
        const readOnlyStatus = await corruptCall('status', {})
        assert.equal(readOnlyStatus.status, 200, readOnlyStatus.text)
        assert.equal(readOnlyStatus.json.controlStoreCorrupt, true)
      } finally {
        corruptBridge.dispose()
      }
      return 'corrupt control store rejects control/control-status with 503 and is not overwritten; doctor/status report it'
    })

    if (REPORT_PATH) {
      try {
        mkdirSync(dirname(REPORT_PATH), { recursive: true })
        writeFileSync(REPORT_PATH, `${JSON.stringify({
          schema: 1,
          generatedAt: new Date().toISOString(),
          evidence: 'mock-only native runtime-control fixtures; NOT live acceptance',
          mockOnly: true,
          liveControlExecuted: false,
          plugin: { path: 'plugin/dsh-dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(PLUGIN_PATH)).digest('hex') },
          client: { path: 'client/dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(CLIENT_PATH)).digest('hex') },
          testFile: { path: 'test/control-selftest.mjs', sha256: createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex') },
          testsPassed: results.length,
          results,
        }, null, 2)}\n`, 'utf8')
      } catch (error) {
        console.error(`warning: could not write CONTROL_EVIDENCE_OUT: ${error?.message ?? error}`)
      }
    }
    return `${results.length} native runtime-control mock tests passed; pause/resume unsupported; no live calls`
  } finally {
    bridge.dispose()
    try { rmSync(outsideCwd, { recursive: true, force: true }) } catch { /* ignore */ }
    const resolvedRoot = resolve(tmpRoot)
    const resolvedTmp = resolve(tmpdir())
    const parent = resolve(resolvedRoot, '..')
    if (parent === resolvedTmp && resolvedRoot.split(/[\\/]/).at(-1).startsWith('dsh-control-selftest-')) {
      try { rmSync(resolvedRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

run().then((summary) => {
  console.log('')
  console.log(`CONTROL SELFTEST PASSED (mock only — NOT live acceptance): ${summary}`)
  process.exit(0)
}).catch((error) => {
  console.error('')
  console.error(`CONTROL SELFTEST FAILED${error?.testName ? ` [${error.testName}]` : ''}: ${error?.stack ?? error}`)
  process.exit(1)
})
