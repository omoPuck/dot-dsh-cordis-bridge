#!/usr/bin/env node
/**
 * concurrency-selftest.mjs — async multi-session dispatch/control fixtures (mock only; NOT live acceptance).
 *
 * Exercises the staged bridge end-to-end through loopback HTTP against a fake sessionController that models:
 *   - native sessionController.create/rename/list/inspect/resolveAgent + workspaceRegistry
 *   - async prompt returns {accepted:true} while a per-session driver runs turns independently
 *   - concurrent send/create/control operations, per-session turns, queue/steer/stop/continue semantics
 *   - durable agent/inbox/spliced, user/message, tool/present events and live workspaceChanges summaries
 *   - per-session files/artifacts, barriers/gates for deterministic overlap and timeout tests
 *
 * No live host, installed plugin, desktop profile, translation session, credentials, or external network.
 * Run: node test/concurrency-selftest.mjs
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_PATH = resolve(HERE, '..', 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(HERE, '..', 'client', 'dot-bridge.mjs')
const REPORT_PATH = process.env.CONCURRENCY_EVIDENCE_OUT
const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { apply, __test } = plugin

function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)) }

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function abortError() { const error = new Error('aborted'); error.name = 'AbortError'; return error }

function waitAbortable(signal, promise) {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => { cleanup(); rejectPromise(abortError()) }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => { cleanup(); resolvePromise(value) },
      (error) => { cleanup(); rejectPromise(error) },
    )
  })
}

function controlId(prefix) { return `${prefix}-${randomUUID()}` }

function normalizePathForCompare(p) {
  const normalized = resolve(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function makeGate() {
  let resolveGate
  let rejectGate
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolveGate = resolvePromise
    rejectGate = rejectPromise
  })
  return { promise, release(value) { resolveGate(value) }, abort(error = abortError()) { rejectGate(error) } }
}

// ---------------------------------------------------------------------------
// Fake native controller: concurrent sessions, workspaceRegistry, create/rename,
// async prompt, queue/steer/stop, present artifacts + workspaceChanges summaries.
// ---------------------------------------------------------------------------
function createConcurrencyController() {
  const sessions = new Map()
  const workspaces = new Map()
  const workspacesByPath = new Map()
  const prompts = []
  const cancels = []
  const updateQueues = []
  const creates = []
  const summaries = new Map()
  const pendingGates = new Map()
  const failInspectFor = new Set()
  const activeTurns = new Set()
  let workspaceSeq = 0
  let messageSeq = 0
  let maxConcurrentTurns = 0
  let createInFlight = 0
  let maxConcurrentCreate = 0
  let createDelayMs = 0
  let createBarrier = null

  function push(session, type, data) {
    session.evSeq += 1
    session.events.push({ seq: session.evSeq, type, data })
    session.updatedAt = Date.now()
    return { seq: session.evSeq, type, data }
  }

  function hold(session, turn = 1, step = 1) {
    const key = `${turn}:${step}`
    const gate = makeGate()
    session.gates.set(key, gate)
    return gate
  }

  function armGate(cwd, turn = 1, step = 1) {
    const gate = makeGate()
    pendingGates.set(`${normalizePathForCompare(cwd)}|${turn}:${step}`, gate)
    return gate
  }

  function applyPendingGates(session) {
    const prefix = `${normalizePathForCompare(session.cwd)}|`
    for (const [key, gate] of [...pendingGates.entries()]) {
      if (!key.startsWith(prefix)) continue
      pendingGates.delete(key)
      session.gates.set(key.slice(prefix.length), gate)
    }
  }

  function addSessionInternal({ id, title, cwd, origin = null }) {
    const sessionId = id ?? `session-${randomUUID()}`
    assert.ok(!sessions.has(sessionId), `duplicate session ${sessionId}`)
    mkdirSync(cwd, { recursive: true })
    const realCwd = realpathSync(cwd)
    const session = {
      sessionId,
      short: sessionId.slice(-6),
      title: title ?? `session-${sessionId.slice(-8)}`,
      cwd: realCwd,
      origin,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      running: false,
      events: [],
      evSeq: 0,
      turnSeq: 0,
      activeTurn: null,
      abortController: null,
      abortRequested: false,
      wakeAfterAbort: false,
      endTurnWithoutSteer: false,
      failNextPrompt: false,
      inbox: { 'next-turn': [], 'next-step': [] },
      byRpcId: new Map(),
      gates: new Map(),
      summaries: new Map(),
    }
    applyPendingGates(session)
    sessions.set(sessionId, session)
    return session
  }

  function newMessage(text, requestId, extra = {}) {
    messageSeq += 1
    return {
      id: `msg-${String(messageSeq).padStart(5, '0')}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: requestId },
      ...extra,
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

  async function runStep({ session, turn, step, messages, signal }) {
    const gate = session.gates.get(`${turn}:${step}`)
    if (gate !== undefined) {
      session.gates.delete(`${turn}:${step}`)
      await waitAbortable(signal, gate.promise)
    }
    const rel = `result-${session.short}-t${turn}-s${step}.md`
    const file = join(session.cwd, rel)
    const requestIds = messages.map((message) => message.source?.rpcId ?? '').join(',')
    writeFileSync(file, `result session=${session.sessionId} turn=${turn} step=${step} requests=${requestIds}\n`, 'utf8')
    const callId = `present-${session.short}-${turn}-${step}`
    const files = [{ path: file, description: `Result turn ${turn} step ${step}` }]
    const args = { files }
    push(session, 'assistant/message', {
      turn,
      step,
      message: {
        id: `ast-tool-${session.short}-${turn}-${step}`, role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: 'present', arguments: JSON.stringify(args) }],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      },
    })
    push(session, 'tool/call', { turn, step, callId, name: 'present', arguments: JSON.stringify(args) })
    push(session, 'tool/result', {
      turn,
      step,
      message: {
        id: `tool-${callId}`, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
        content: [{ type: 'text', text: `Presented ${file}` }], isError: false,
      },
    })
    push(session, 'deliverables/presented', { turn, callId, files })
    const wsEvent = push(session, 'workspace/changes', { turn })
    session.summaries.set(wsEvent.seq, {
      turn,
      cwd: session.cwd,
      files: [{ display: rel, path: rel, added: 1, deleted: 0 }],
      total: 1, added: 1, deleted: 0,
    })
    push(session, 'assistant/message', {
      turn,
      step,
      message: {
        id: `ast-text-${session.short}-${turn}-${step}`, role: 'assistant',
        content: [{ type: 'text', text: `reply ${session.short} turn ${turn} step ${step}` }],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      },
    })
  }

  async function startDriver(session) {
    if (session.running) return
    session.running = true
    session.abortRequested = false
    const abortController = new AbortController()
    session.abortController = abortController
    activeTurns.add(session.sessionId)
    maxConcurrentTurns = Math.max(maxConcurrentTurns, activeTurns.size)
    try {
      while (session.inbox['next-step'].length > 0 || session.inbox['next-turn'].length > 0) {
        const turn = ++session.turnSeq
        session.activeTurn = turn
        push(session, 'turn/start', { turn })
        let step = 0
        while (true) {
          step += 1
          const claimed = []
          if (session.inbox['next-step'].length > 0) {
            const items = session.inbox['next-step'].splice(0)
            push(session, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: items.length, inserted: [] })
            claimed.push(...items)
          }
          if (step === 1 && session.inbox['next-turn'].length > 0) {
            const [item] = session.inbox['next-turn'].splice(0, 1)
            push(session, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
            claimed.push(item)
          }
          if (claimed.length === 0) break
          push(session, 'step/start', { turn, step })
          for (const message of claimed) push(session, 'user/message', message)
          await runStep({ session, turn, step, messages: claimed, signal: abortController.signal })
          push(session, 'step/end', { turn, step })
          if (abortController.signal.aborted) break
          if (session.endTurnWithoutSteer) { session.endTurnWithoutSteer = false; break }
          if (session.inbox['next-step'].length === 0) break
        }
        if (abortController.signal.aborted) {
          push(session, 'turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } })
          break
        }
        push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      }
    } catch {
      const currentTurn = session.activeTurn
      if (currentTurn !== null) {
        push(session, 'turn/end', {
          turn: currentTurn,
          reason: abortController.signal.aborted
            ? { kind: 'aborted', reason: { kind: 'user' } }
            : { kind: 'error', error: { kind: 'mock' } },
        })
      }
    } finally {
      session.running = false
      session.activeTurn = null
      session.abortController = null
      activeTurns.delete(session.sessionId)
      const wake = session.wakeAfterAbort === true
      session.wakeAfterAbort = false
      if (wake && (session.inbox['next-step'].length > 0 || session.inbox['next-turn'].length > 0)) {
        session.abortRequested = false
        void startDriver(session)
      }
    }
  }

  function workspaceEntityFor(id) {
    const entity = workspaces.get(id)
    if (entity === undefined) throw new Error(`unknown workspace ${id}`)
    return entity
  }

  function createWorkspace(path, title) {
    const real = realpathSync(path)
    if (!real) throw new Error('workspace path invalid')
    const key = normalizePathForCompare(real)
    const existing = workspacesByPath.get(key)
    if (existing !== undefined) return existing
    workspaceSeq += 1
    const now = new Date().toISOString()
    const entity = {
      id: `workspace-${String(workspaceSeq).padStart(4, '0')}`,
      path: real,
      title: title ?? basename(real),
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
      async attachSession(sessionId) {
        const session = requireSession(sessionId)
        if (normalizePathForCompare(session.cwd) !== normalizePathForCompare(this.path)) throw new Error('workspace attach: cwd mismatch')
        if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId)
        this.updatedAt = new Date().toISOString()
        return sessionId
      },
    }
    workspaces.set(entity.id, entity)
    workspacesByPath.set(key, entity)
    return entity
  }

  const workspaceRegistry = {
    list() { return [...workspaces.values()] },
    get(id) { return workspaces.get(id) },
    async resolveByPath(path) {
      let real
      try { real = realpathSync(path) } catch { return undefined }
      return workspacesByPath.get(normalizePathForCompare(real))
    },
    async create(path, title) {
      if (!existsSync(path)) throw new Error('workspace path does not exist')
      return createWorkspace(path, title)
    },
  }

  const controller = {
    sessions,
    prompts,
    cancels,
    updateQueues,
    creates,
    activeTurns,
    get maxConcurrentTurns() { return maxConcurrentTurns },
    get maxConcurrentCreate() { return maxConcurrentCreate },
    get createDelayMs() { return createDelayMs },
    set createDelayMs(value) { createDelayMs = value },
    get createBarrier() { return createBarrier },
    set createBarrier(value) { createBarrier = value },
    workspaceRegistry,
    workspaceChanges: {
      summary(sessionId, seq) { return summaries.get(`${sessionId}:${seq}`) },
    },
    eventsFor(sessionId) { return requireSession(sessionId).events.slice() },
    addSession({ id, title, cwd, origin = null }) { return addSessionInternal({ id, title, cwd, origin }) },
    hold,
    armGate,
    failNextInspect(sessionId) { failInspectFor.add(sessionId) },
    setCreateBarrier(target) {
      const barrier = { target, arrived: 0, promise: null, release: null }
      barrier.promise = new Promise((resolvePromise) => { barrier.release = resolvePromise })
      createBarrier = barrier
      return barrier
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
      if (failInspectFor.delete(sessionId)) throw new Error('mock inspect failure')
      return {
        meta: { sessionId: session.sessionId, title: session.title, cwd: session.cwd, origin: session.origin ?? 'user' },
        events: session.events.map((event) => ({ ...event })),
      }
    },
    async resolveAgent(sessionId) {
      const session = requireSession(sessionId)
      return {
        id: session.sessionId,
        status: session.running ? 'running' : 'idle',
        session: {
          header: { id: session.sessionId, title: session.title, cwd: session.cwd, origin: session.origin ?? 'user' },
          snapshotEvents: () => session.events.map((event) => ({ ...event })),
        },
        inbox: session.inbox,
      }
    },
    async create(args) {
      creates.push({ args, at: Date.now() })
      createInFlight += 1
      maxConcurrentCreate = Math.max(maxConcurrentCreate, createInFlight)
      const barrier = createBarrier
      try {
        if (barrier !== null) {
          barrier.arrived += 1
          // Test explicitly releases after asserting the backpressure response while native creates are still in flight.
          await barrier.promise
        }
        if (createDelayMs > 0) await sleep(createDelayMs)
        if (typeof args.workspaceId === 'string') {
          const workspace = workspaceEntityFor(args.workspaceId)
          const session = addSessionInternal({ cwd: workspace.path, title: workspace.title })
          if (!workspace.sessionIds.includes(session.sessionId)) workspace.sessionIds.push(session.sessionId)
          return { sessionId: session.sessionId, agentPreset: args.agentPreset ?? null }
        }
        if (typeof args.cwd === 'string') {
          mkdirSync(args.cwd, { recursive: true })
          const session = addSessionInternal({ cwd: args.cwd })
          return { sessionId: session.sessionId, agentPreset: args.agentPreset ?? null }
        }
        const error = new Error('create requires cwd or workspaceId')
        error.code = 'session/bad-request'
        throw error
      } finally {
        createInFlight -= 1
      }
    },
    async rename(request) {
      const session = requireSession(request.sessionId)
      const title = String(request.title ?? '').trim()
      if (title === '') throw new Error('empty title')
      session.title = title
      return { accepted: true, title }
    },
    async prompt(request, signal) {
      if (signal?.aborted) throw abortError()
      const session = requireSession(request.sessionId)
      const requestId = request.requestId
      const existing = session.byRpcId.get(requestId)
      if (existing !== undefined) {
        prompts.push({ sessionId: session.sessionId, requestId, mode: request.mode, duplicate: true, turn: session.activeTurn })
        return { accepted: true }
      }
      if (session.failNextPrompt === true) {
        session.failNextPrompt = false
        throw new Error('mock prompt failure before admission')
      }
      const text = (Array.isArray(request.content) ? request.content : [])
        .filter((block) => block?.type === 'text').map((block) => block.text).join('')
      const message = newMessage(text, requestId)
      const target = request.mode === 'steer' ? 'next-step' : 'next-turn'
      push(session, 'agent/inbox/spliced', { target, start: session.inbox[target].length, removedCount: 0, inserted: [message] })
      session.inbox[target].push(message)
      session.byRpcId.set(requestId, message)
      prompts.push({ sessionId: session.sessionId, requestId, mode: request.mode, duplicate: false, turn: session.activeTurn, messageId: message.id })
      if (session.running) {
        if (session.abortRequested || session.abortController?.signal.aborted) session.wakeAfterAbort = true
      } else {
        void startDriver(session)
      }
      return { accepted: true }
    },
    async updateQueue(request) {
      const session = requireSession(request.sessionId)
      updateQueues.push({ sessionId: session.sessionId, itemId: request.itemId, kind: request.action?.kind })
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
        push(session, 'agent/inbox/spliced', { target: 'next-turn', start: item.index, removedCount: 1, inserted: [], outcome: 'canceled' })
        const start = session.inbox['next-step'].length
        session.inbox['next-step'].push(item.message)
        push(session, 'agent/inbox/spliced', { target: 'next-step', start, removedCount: 0, inserted: [item.message] })
        return { accepted: true }
      }
      if (request.action?.kind === 'remove') {
        session.inbox[item.target].splice(item.index, 1)
        push(session, 'agent/inbox/spliced', { target: item.target, start: item.index, removedCount: 1, inserted: [], outcome: 'canceled' })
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
        session.abortController?.abort()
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
    schema: 1, bridge: 'dsh-dot-bridge', dataDir: realpathSync(dataDir), currentUserSid, inheritanceDisabled: true,
    entries: [
      { sid: currentUserSid, access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-18', access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-32-544', access: 'Allow', inherited: false, rights: 'FullControl' },
    ],
    verifiedAt: new Date().toISOString(),
    installer: 'test/concurrency-selftest.mjs (mock preflight)',
  }
  writeFileSync(join(dataDir, __test.PREFLIGHT_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function rawPost(bridge, action, payload) {
  const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8')
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({
      host: '127.0.0.1', port: bridge.endpoint.port, path: `/v1/${action}`, method: 'POST',
      headers: {
        'content-type': 'application/json', 'content-length': body.length,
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

function artifactByPath(value, path) {
  return (Array.isArray(value.artifacts) ? value.artifacts : []).find((artifact) => artifact.path === path)
}

async function run() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-concurrency-selftest-'))
  const dataDir = join(tmpRoot, 'dsh-home', 'data', 'dot-dsh-bridge')
  writePreflight(dataDir)
  const controller = createConcurrencyController()
  const allowedRoot = join(tmpRoot, 'workspaces')
  mkdirSync(allowedRoot, { recursive: true })
  const results = []
  let bridge
  let clientCallSeq = 0

  async function startBridgeInstance() {
    const disposers = []
    const host = {
      sessionController: controller,
      get(name) {
        if (name === 'workspaceChanges') return controller.workspaceChanges
        if (name === 'workspaceRegistry') return controller.workspaceRegistry
        return undefined
      },
      effect(fn) {
        const disposer = fn()
        if (typeof disposer === 'function') disposers.push(disposer)
        return disposer
      },
    }
    const ctx = { inject(_services, callback) { callback(host) } }
    apply(ctx, {
      dataDir,
      denySessionIds: [],
      artifactsEnabled: true,
      artifactSettleMs: 80,
      allowedWorkspaceRoots: [allowedRoot],
      allowedOutputRoots: [],
      allowedInputRoots: [],
      allowWorkspaceCreation: true,
      // Defaults: sends=3, creates=3, controls=4, dispatchTasks=8.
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
        for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* ignore */ } }
      },
    }
  }

  bridge = await startBridgeInstance()

  const call = async (action, payload) => {
    const response = await rawPost(bridge, action, payload)
    const envelope = response.json
    const value = envelope?.ok === true ? envelope.value : envelope
    return { ...response, envelope, json: value }
  }

  function runClient(args, { timeoutMs = 30_000 } = {}) {
    const outFile = join(tmpRoot, `client-concurrency-${++clientCallSeq}.out`)
    const errFile = join(tmpRoot, `client-concurrency-${clientCallSeq}.err`)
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
        child = spawn(process.execPath, [CLIENT_PATH, ...args], { env, windowsHide: true, stdio: ['ignore', fdOut, fdErr] })
        closeSync(fdOut)
        closeSync(fdErr)
        timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } finish(124) }, timeoutMs)
        child.on('error', () => finish(125))
        child.on('exit', (code) => finish(code ?? 1))
      } catch { finish(126) }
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

  let cwdSeq = 0
  function newCwd(name) {
    cwdSeq += 1
    const cwd = join(allowedRoot, `${String(cwdSeq).padStart(2, '0')}-${name}`)
    mkdirSync(cwd, { recursive: true })
    return realpathSync(cwd)
  }

  async function createSessionViaBridge(cwd, title, requestId = controlId('create')) {
    const res = await call('create', { requestId, cwd, sessionTitle: title })
    assert.equal(res.status, 200, `create failed: ${res.text}`)
    return { ...res.json, createRequestId: requestId, cwd: res.json.cwd ?? cwd }
  }

  async function sendRaw(sessionId, text, requestId, waitSeconds = 0) {
    return call('send', { target: sessionId, text, requestId, waitSeconds })
  }

  function chatRequests(sessionId) {
    return controller.prompts.filter((prompt) => prompt.sessionId === sessionId && prompt.duplicate !== true)
  }

  try {
    console.log('== async multi-session dispatch selftest (mock) ==')
    console.log('workspace    :', tmpRoot)
    console.log('plugin       :', PLUGIN_PATH)
    console.log('')

    await test('unlimited config: no plugin task/concurrency/dispatch caps; legacy cap config ignored; doctor/status report unlimited + transport limits only', async () => {
      const defaults = __test.resolveConfig({})
      assert.equal(defaults.maxConcurrentSends, null)
      assert.equal(defaults.maxConcurrentCreates, null)
      assert.equal(defaults.maxConcurrentControls, null)
      assert.equal(defaults.maxDispatchTasks, null)
      assert.equal(defaults.unlimitedTaskConcurrency, true)
      // Legacy cap keys are ignored: no plugin-owned numeric task caps are configurable.
      const ignored = __test.resolveConfig({ maxConcurrentSends: 999, maxConcurrentCreates: 0, maxConcurrentControls: 100, maxDispatchTasks: 1000 })
      assert.equal(ignored.maxConcurrentSends, null)
      assert.equal(ignored.maxConcurrentCreates, null)
      assert.equal(ignored.maxConcurrentControls, null)
      assert.equal(ignored.maxDispatchTasks, null)
      const doctor = await call('doctor', {})
      assert.equal(doctor.status, 200, doctor.text)
      assert.equal(doctor.json.asyncDispatch, true)
      assert.equal(doctor.json.dispatchProtocol, __test.DISPATCH_PROTOCOL_VERSION)
      assert.equal(doctor.json.bridgeVersion, __test.BRIDGE_VERSION)
      assert.deepEqual(doctor.json.concurrency.limits, { sends: null, creates: null, controls: null, dispatchTasks: null })
      assert.equal(doctor.json.concurrency.unlimited, true)
      assert.deepEqual(doctor.json.concurrency.active, { sends: 0, sendsWaiting: 0, creates: 0, controls: 0 })
      assert.equal(doctor.json.unlimitedTaskConcurrency, true)
      assert.ok(doctor.json.transportLimits.httpBodyBytes > 0)
      assert.ok(doctor.json.transportLimits.imageMaxFiles > 0)
      const status = await call('status', {})
      assert.equal(status.status, 200, status.text)
      assert.equal(status.json.asyncDispatchEnabled, true)
      assert.equal(status.json.dispatchProtocol, __test.DISPATCH_PROTOCOL_VERSION)
      assert.equal(status.json.unlimitedTaskConcurrency, true)
      assert.equal(status.json.maxConcurrentSends, null)
      assert.equal(status.json.maxConcurrentCreates, null)
      assert.equal(status.json.maxConcurrentControls, null)
      assert.equal(status.json.maxDispatchTasks, null)
      assert.deepEqual(status.json.concurrency.limits, { sends: null, creates: null, controls: null, dispatchTasks: null })
      assert.ok(status.json.hostInfo?.hostId, 'responses carry host ownership metadata')
      return 'no plugin caps: limits null/unlimited, legacy config ignored, transport limits only, host metadata present'
    })

    await test('parallel create: 4 native creates overlap without a plugin concurrency cap; distinct IDs/cwds, scoped stores, replay/conflict', async () => {
      const barrier = controller.setCreateBarrier(4)
      const cwds = [newCwd('parallel-a'), newCwd('parallel-b'), newCwd('parallel-c'), newCwd('parallel-d')]
      const requestIds = [controlId('pcreate-a'), controlId('pcreate-b'), controlId('pcreate-c'), controlId('pcreate-d')]
      const createCallsBefore = controller.creates.length
      const pending = cwds.map((cwd, i) => call('create', {
        requestId: requestIds[i], cwd, sessionTitle: `parallel-${i}`,
      }))
      await waitFor(() => barrier.arrived === 4, { label: '4 overlapping native creates' })
      assert.equal(controller.creates.length, createCallsBefore + 4, 'all overlapping creates reach native without a plugin cap')
      assert.equal(controller.maxConcurrentCreate >= 4, true, `maxConcurrentCreate=${controller.maxConcurrentCreate}`)
      barrier.release()
      controller.createBarrier = null
      const responses = await Promise.all(pending)
      for (const res of responses) assert.equal(res.status, 200, res.text)
      const created = responses.map((res) => res.json)
      const sessionIds = created.map((item) => item.sessionId)
      assert.equal(new Set(sessionIds).size, 4, 'four distinct native session IDs')
      assert.equal(new Set(created.map((item) => item.cwd)).size, 4, 'four distinct cwds')
      assert.deepEqual(created.map((item) => item.cwd).sort(), cwds.map((cwd) => realpathSync(cwd)).sort())
      assert.deepEqual(created.map((item) => item.title).sort(), ['parallel-0', 'parallel-1', 'parallel-2', 'parallel-3'])
      for (const item of created) {
        assert.equal(item.created, true)
        assert.ok(item.workspaceId)
        assert.ok(item.hostInfo?.hostId, 'created resources are host-bound')
        assert.equal(item.hostInfo.hostId, created[0].hostInfo.hostId, 'all created resources belong to the same host')
        assert.equal(controller.sessions.get(item.sessionId).cwd, item.cwd)
      }
      const createStore = JSON.parse(readFileSync(join(dataDir, 'create-requests.json'), 'utf8'))
      for (const rid of requestIds) {
        assert.equal(createStore.operations?.[rid]?.state ?? createStore.requests?.[rid]?.state, 'created')
      }
      assert.equal(Object.keys(createStore.requests ?? createStore.operations ?? {}).length >= 4, true)
      const callsAfter = controller.creates.length
      const replay = await call('create', { requestId: requestIds[0], cwd: cwds[0], sessionTitle: 'parallel-0' })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.sessionId, created[0].sessionId)
      assert.equal(replay.json.replay, true)
      assert.equal(controller.creates.length, callsAfter, 'replay must not create a second native session')
      const conflict = await call('create', { requestId: requestIds[0], cwd: cwds[1], sessionTitle: 'parallel-0' })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'CREATE_REQUEST_ID_CONFLICT')
      return `4 overlapping creates in ${created.length} distinct native sessions/cwds with no plugin cap; replay/conflict verified`
    })

    await test('concurrent sends: 3 sessions run overlapping turns; long-wait A does not block B/C receipts; results/artifacts are per-session', async () => {
      const sessions = []
      for (const name of ['send-a', 'send-b', 'send-c']) {
        const cwd = newCwd(name)
        const created = await createSessionViaBridge(cwd, `title-${name}`)
        const session = controller.sessions.get(created.sessionId)
        const gate = controller.hold(session, 1, 1)
        sessions.push({ session, gate, cwd })
      }
      const [a, b, c] = sessions
      const reqA = controlId('send-a')
      const reqB = controlId('send-b')
      const reqC = controlId('send-c')
      // Start A with a long wait (held turn). Do not await it yet.
      const pA = sendRaw(a.session.sessionId, 'task A long wait', reqA, 10)
      await waitFor(() => a.session.running && a.session.activeTurn === 1, { label: 'A turn 1 running' })
      // B and C submit with wait=0 while A is still waiting/held.
      const bStart = Date.now()
      const pB = sendRaw(b.session.sessionId, 'task B quick receipt', reqB, 0)
      const pC = sendRaw(c.session.sessionId, 'task C quick receipt', reqC, 0)
      const resB = await pB
      const resC = await pC
      const quickElapsed = Date.now() - bStart
      assert.equal(resB.status, 200, resB.text)
      assert.equal(resC.status, 200, resC.text)
      assert.equal(resB.json.status, 'accepted')
      assert.equal(resC.json.status, 'accepted')
      assert.equal(resB.json.accepted, true)
      assert.equal(resC.json.accepted, true)
      assert.ok(quickElapsed < 1500, `B/C wait=0 receipts took ${quickElapsed}ms while A was held`)
      await waitFor(() => b.session.running && c.session.running && controller.activeTurns.size >= 3, { label: '3 overlapping active turns' })
      assert.equal(controller.maxConcurrentTurns >= 3, true, `maxConcurrentTurns=${controller.maxConcurrentTurns}`)
      assert.equal(controller.activeTurns.has(a.session.sessionId), true)
      // Release all held turns; A's long wait resolves; B/C replay same-ID wait resolves their completed turns.
      a.gate.release(); b.gate.release(); c.gate.release()
      const resA = await pA
      assert.equal(resA.status, 200, resA.text)
      assert.equal(resA.json.status, 'completed')
      assert.equal(resA.json.timedOut, false)
      const resultA = resA.json
      const waitB = await sendRaw(b.session.sessionId, 'task B quick receipt', reqB, 10)
      const waitC = await sendRaw(c.session.sessionId, 'task C quick receipt', reqC, 10)
      assert.equal(waitB.status, 200, waitB.text)
      assert.equal(waitC.status, 200, waitC.text)
      assert.equal(waitB.json.status, 'completed')
      assert.equal(waitC.json.status, 'completed')
      for (const [label, session, result, req] of [['A', a, resultA, reqA], ['B', b, waitB.json, reqB], ['C', c, waitC.json, reqC]]) {
        assert.equal(result.requestId, req)
        assert.equal(result.turn, 1)
        assert.ok(result.reply.includes(session.session.short), `${label} reply should be its own: ${result.reply}`)
        assert.equal(artifactByPath(result, join(session.cwd, `result-${session.session.short}-t1-s1.md`)) !== undefined, true, `${label} should have its own artifact`)
        assert.equal(result.artifacts.every((artifact) => artifact.path.startsWith(session.cwd)), true, `${label} artifacts must stay in its cwd`)
        const status = await call('request', { requestId: req })
        assert.equal(status.status, 200, status.text)
        assert.equal(status.json.state, 'completed')
        assert.equal(status.json.sessionId, session.session.sessionId)
        assert.equal(artifactByPath(status.json, join(session.cwd, `result-${session.session.short}-t1-s1.md`)) !== undefined, true)
      }
      const allArtifactPaths = [resultA, waitB.json, waitC.json].flatMap((result) => result.artifacts.map((artifact) => artifact.path))
      assert.equal(allArtifactPaths.length, 3)
      assert.equal(new Set(allArtifactPaths).size, 3, 'each session must produce only its own artifact path')
      assert.equal(chatRequests(a.session.sessionId).length, 1)
      assert.equal(chatRequests(b.session.sessionId).length, 1)
      assert.equal(chatRequests(c.session.sessionId).length, 1)
      return `A wait=10 held; B/C wait=0 accepted in ${quickElapsed}ms; maxConcurrentTurns=${controller.maxConcurrentTurns}; 3 independent replies/artifacts`
    })

    await test('single-session contention + control isolation: same-session send BRIDGE_BUSY; queue/steer/stop only target A, B/C unaffected', async () => {
      const mk = async (name) => {
        const cwd = newCwd(name)
        const created = await createSessionViaBridge(cwd, `title-${name}`)
        const session = controller.sessions.get(created.sessionId)
        const gate = controller.hold(session, 1, 1)
        return { session, gate, cwd }
      }
      const a = await mk('iso-a')
      const b = await mk('iso-b')
      const c = await mk('iso-c')
      // A starts with a long wait so its send flight stays occupied; B/C use wait=0 async receipts.
      const aReq = controlId('iso-hold-a')
      const pHold = sendRaw(a.session.sessionId, 'held on A', aReq, 10)
      await waitFor(() => controller.prompts.some((prompt) => prompt.requestId === aReq), { label: 'A hold prompt' })
      const bReq = controlId('iso-b')
      const cReq = controlId('iso-c')
      const bSent = await sendRaw(b.session.sessionId, 'task iso-b', bReq, 0)
      const cSent = await sendRaw(c.session.sessionId, 'task iso-c', cReq, 0)
      assert.equal(bSent.status, 200, bSent.text)
      assert.equal(cSent.status, 200, cSent.text)
      await waitFor(() => [a, b, c].every((item) => item.session.running), { label: 'A/B/C turns running' })

      // Same-session contention while A's send flight is active; another session can still submit.
      const promptsBefore = controller.prompts.length
      const busy = await sendRaw(a.session.sessionId, 'second message on A', controlId('iso-busy-send'), 0)
      assert.equal(busy.status, 409, busy.text)
      assert.equal(busy.json.error.code, 'BRIDGE_BUSY')
      assert.equal(controller.prompts.length, promptsBefore)
      const d = await mk('iso-d')
      const dReq = controlId('iso-d')
      const dSent = await sendRaw(d.session.sessionId, 'task iso-d', dReq, 0)
      assert.equal(dSent.status, 200, dSent.text)
      d.gate.release()
      await sendRaw(d.session.sessionId, 'task iso-d', dReq, 10)
      await waitFor(() => !d.session.running, { label: 'D done' })

      // Control only A: queue + steer + stop; B/C/D turns and inboxes stay untouched.
      const queueId = controlId('iso-queue')
      const steerId = controlId('iso-steer')
      const stopId = controlId('iso-stop')
      const queue = await call('control', { requestId: queueId, action: 'queue', target: a.session.sessionId, text: 'queued only for A' })
      assert.equal(queue.status, 200, queue.text)
      assert.equal(queue.json.state, 'queued')
      const steer = await call('control', {
        requestId: steerId, action: 'steer', target: a.session.sessionId,
        expectedTurn: 1, expectedRequestId: aReq, text: 'steer only for A',
      })
      assert.equal(steer.status, 200, steer.text)
      assert.equal(steer.json.state, 'steering_queued')
      const bEventsBefore = b.session.events.length
      const cEventsBefore = c.session.events.length
      const stop = await call('control', {
        requestId: stopId, action: 'stop', target: a.session.sessionId,
        expectedTurn: 1, expectedRequestId: aReq, waitSeconds: 3,
      })
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.state, 'stopped')
      assert.equal(stop.json.paused, false)
      assert.equal(stop.json.nativePaused, false)
      assert.equal(b.session.running, true)
      assert.equal(c.session.running, true)
      assert.equal(b.session.events.length, bEventsBefore)
      assert.equal(c.session.events.length, cEventsBefore)
      assert.equal(controller.cancels.filter((entry) => entry.sessionId === a.session.sessionId).length, 1)
      assert.equal(controller.cancels.filter((entry) => entry.sessionId === b.session.sessionId || entry.sessionId === c.session.sessionId).length, 0)
      // A's long-wait send sees the aborted turn and must not claim completion; release its gate to settle the driver.
      a.gate.release()
      const stoppedHold = await pHold
      assert.equal(stoppedHold.status, 200, stoppedHold.text)
      assert.notEqual(stoppedHold.json.status, 'completed')
      assert.equal(stoppedHold.json.reply, '')
      assert.equal(a.session.running, false)
      // B/C complete normally with their own replies/artifacts.
      b.gate.release(); c.gate.release()
      await waitFor(() => !b.session.running && !c.session.running, { label: 'B/C complete' })
      const bWait = await sendRaw(b.session.sessionId, 'task iso-b', bReq, 10)
      const cWait = await sendRaw(c.session.sessionId, 'task iso-c', cReq, 10)
      assert.equal(bWait.json.status, 'completed')
      assert.equal(cWait.json.status, 'completed')
      assert.ok(bWait.json.reply.includes(b.session.short))
      assert.ok(cWait.json.reply.includes(c.session.short))
      assert.equal(bWait.json.artifacts.every((artifact) => artifact.path.startsWith(b.cwd)), true)
      assert.equal(cWait.json.artifacts.every((artifact) => artifact.path.startsWith(c.cwd)), true)
      // Continue A only, explicit new turn after stop; pending queue/steer from before stop remain A-only.
      const contId = controlId('iso-continue')
      const cont = await call('control', {
        requestId: contId, action: 'continue', target: a.session.sessionId,
        afterStopRequestId: stopId, text: 'continue only A', waitSeconds: 5,
      })
      assert.equal(cont.status, 200, cont.text)
      assert.equal(cont.json.delivered, true)
      assert.equal(cont.json.continuation.previousTurn, 1)
      assert.equal(cont.json.continuation.nativePaused, false)
      assert.equal(cont.json.continuation.newTurn, true)
      assert.equal(cont.json.turn > 1, true)
      assert.equal(controller.cancels.filter((entry) => entry.sessionId === b.session.sessionId || entry.sessionId === c.session.sessionId).length, 0)
      return 'same-session busy preserved; queue/steer/stop/continue only altered A; B/C replies/artifacts untouched'
    })

    await test('duplicate/conflict: concurrent same-ID dedupe; different payload and cross-session conflicts; global requestId unique across send/create/control', async () => {
      const cwd = newCwd('dup-a')
      const created = await createSessionViaBridge(cwd, 'dup-a')
      const session = controller.sessions.get(created.sessionId)
      const gate = controller.hold(session, 1, 1)
      const reqId = controlId('dup-same')
      const text = 'same requestId same payload'
      const p1 = sendRaw(session.sessionId, text, reqId, 10)
      const p2 = sendRaw(session.sessionId, text, reqId, 10)
      await waitFor(() => chatRequests(session.sessionId).some((prompt) => prompt.requestId === reqId), { label: 'same-ID prompt' })
      gate.release()
      const [r1, r2] = await Promise.all([p1, p2])
      assert.equal(r1.status, 200, r1.text)
      assert.equal(r2.status, 200, r2.text)
      assert.equal(r1.json.reply, r2.json.reply)
      assert.equal(chatRequests(session.sessionId).filter((prompt) => prompt.requestId === reqId).length, 1)
      // Sequential cross-session conflict for the completed requestId.
      const otherCwd = newCwd('dup-b')
      const otherCreated = await createSessionViaBridge(otherCwd, 'dup-b')
      const crossSeq = await sendRaw(otherCreated.sessionId, text, reqId, 0)
      assert.equal(crossSeq.status, 409, crossSeq.text)
      assert.equal(crossSeq.json.error.code, 'REQUEST_ID_CONFLICT')
      // Concurrent different payload same requestId: exactly one winner, one conflict, one prompt.
      const c2 = controller.sessions.get(otherCreated.sessionId)
      const c2Gate = controller.hold(c2, 1, 1)
      const raceId = controlId('dup-race')
      const [ra, rb] = await Promise.all([
        sendRaw(c2.sessionId, 'race payload A', raceId, 0),
        sendRaw(c2.sessionId, 'race payload B', raceId, 0),
      ])
      const raceStatuses = [ra.status, rb.status].sort((x, y) => x - y)
      assert.deepEqual(raceStatuses, [200, 409])
      const loser = ra.status === 409 ? ra : rb
      assert.equal(loser.json.error.code, 'REQUEST_ID_CONFLICT')
      assert.equal(controller.prompts.filter((prompt) => prompt.requestId === raceId && prompt.duplicate !== true).length, 1)
      c2Gate.release()
      // Concurrent cross-session same requestId/payload: one winner, one conflict, only one native prompt total.
      const c3 = await createSessionViaBridge(newCwd('dup-c'), 'dup-c')
      const c3Session = controller.sessions.get(c3.sessionId)
      const c3Gate = controller.hold(c3Session, 1, 1)
      const crossConcurrentId = controlId('dup-cross')
      const crossText = 'cross session payload'
      const [x1, x2] = await Promise.all([
        sendRaw(session.sessionId, crossText, crossConcurrentId, 0),
        sendRaw(c3.sessionId, crossText, crossConcurrentId, 0),
      ])
      assert.deepEqual([x1.status, x2.status].sort((x, y) => x - y), [200, 409])
      assert.equal((x1.status === 409 ? x1 : x2).json.error.code, 'REQUEST_ID_CONFLICT')
      assert.equal(controller.prompts.filter((prompt) => prompt.requestId === crossConcurrentId && prompt.duplicate !== true).length, 1)
      c3Gate.release()
      // Global cross-kind uniqueness: an active held send owns an ID -> create and control with that ID conflict.
      const globalOwner = await createSessionViaBridge(newCwd('dup-global-owner'), 'global-owner')
      const globalSession = controller.sessions.get(globalOwner.sessionId)
      const globalGate = controller.hold(globalSession, 1, 1)
      const globalId = controlId('global-send')
      const holdGlobal = sendRaw(globalOwner.sessionId, 'global owner', globalId, 10)
      await waitFor(() => controller.prompts.some((prompt) => prompt.requestId === globalId), { label: 'global owner prompt' })
      const createConflict = await call('create', { requestId: globalId, cwd: newCwd('dup-global'), sessionTitle: 'should-conflict' })
      assert.equal(createConflict.status, 409, createConflict.text)
      assert.equal(createConflict.json.error.code, 'REQUEST_ID_CONFLICT')
      assert.equal(createConflict.json.error.details.existingAction, 'send')
      const controlConflict = await call('control', { requestId: globalId, action: 'queue', target: globalOwner.sessionId, text: 'should-conflict' })
      assert.equal(controlConflict.status, 409, controlConflict.text)
      assert.equal(controlConflict.json.error.code, 'REQUEST_ID_CONFLICT')
      globalGate.release()
      await holdGlobal
      // Create owns an ID -> send/control conflict (persisted, no active flight needed).
      const createId = controlId('global-create')
      const createdGlobal = await createSessionViaBridge(newCwd('dup-create-owner'), 'create-owner', createId)
      const sendConflict = await sendRaw(createdGlobal.sessionId, 'should-conflict', createId, 0)
      assert.equal(sendConflict.status, 409, sendConflict.text)
      assert.equal(sendConflict.json.error.code, 'REQUEST_ID_CONFLICT')
      assert.equal(sendConflict.json.error.details.existingAction, 'create')
      const controlConflict2 = await call('control', { requestId: createId, action: 'queue', target: createdGlobal.sessionId, text: 'should-conflict' })
      assert.equal(controlConflict2.status, 409, controlConflict2.text)
      assert.equal(controlConflict2.json.error.code, 'REQUEST_ID_CONFLICT')
      return 'same-ID concurrent dedupe; payload/cross-session/global cross-kind conflicts all rejected with one prompt'
    })

    await test('concurrent same-ID create: same payload dedupes to one native create; different payload conflicts; no store loss', async () => {
      controller.createDelayMs = 120
      try {
        const cwd = newCwd('same-create')
        const reqId = controlId('same-create')
        const before = controller.creates.length
        const [a, b] = await Promise.all([
          call('create', { requestId: reqId, cwd, sessionTitle: 'same-create-title' }),
          call('create', { requestId: reqId, cwd, sessionTitle: 'same-create-title' }),
        ])
        assert.equal(a.status, 200, a.text)
        assert.equal(b.status, 200, b.text)
        assert.equal(a.json.sessionId, b.json.sessionId)
        assert.equal(controller.creates.length, before + 1, 'same-ID concurrent create must call native once')
        assert.equal((a.json.replay === true ? 1 : 0) + (b.json.replay === true ? 1 : 0) >= 1, true)
        // Different payload with same requestId (the concurrent winner/loser path).
        const cwd2 = newCwd('same-create-conflict')
        const req2 = controlId('same-create-conflict')
        const before2 = controller.creates.length
        const [c1, c2] = await Promise.all([
          call('create', { requestId: req2, cwd: cwd2, sessionTitle: 'conflict-title-A' }),
          call('create', { requestId: req2, cwd: cwd2, sessionTitle: 'conflict-title-B' }),
        ])
        assert.deepEqual([c1.status, c2.status].sort((x, y) => x - y), [200, 409])
        const failed = c1.status === 409 ? c1 : c2
        assert.equal(failed.json.error.code, 'CREATE_REQUEST_ID_CONFLICT')
        assert.equal(controller.creates.length, before2 + 1, 'conflicting same-ID create must not create twice')
        const store = JSON.parse(readFileSync(join(dataDir, 'create-requests.json'), 'utf8'))
        assert.equal(store.requests[reqId].state, 'created')
        assert.equal(store.requests[req2].state, 'created')
        assert.equal(Object.values(store.requests).filter((record) => record.requestId === req2).length, 1)
      } finally {
        controller.createDelayMs = 0
      }
      return 'concurrent same-ID create called native once; different payload got CREATE_REQUEST_ID_CONFLICT; store valid'
    })

    await test('timeout/resume + prompt failure isolation: one session times out then resumes without duplicate; another failure does not block others', async () => {
      const mk = async (name) => {
        const created = await createSessionViaBridge(newCwd(name), `title-${name}`)
        const session = controller.sessions.get(created.sessionId)
        return { session, gate: controller.hold(session, 1, 1) }
      }
      const a = await mk('timeout-a')
      const b = await mk('timeout-b')
      const aReq = controlId('timeout-a')
      const bReq = controlId('timeout-b')
      const aFirst = await sendRaw(a.session.sessionId, 'timeout then resume on A', aReq, 1)
      assert.equal(aFirst.status, 200, aFirst.text)
      assert.equal(aFirst.json.status, 'timeout')
      assert.equal(aFirst.json.timedOut, true)
      assert.equal(aFirst.json.artifacts.length, 0)
      const bQuick = await sendRaw(b.session.sessionId, 'B runs while A timed out', bReq, 0)
      assert.equal(bQuick.status, 200, bQuick.text)
      assert.equal(bQuick.json.status, 'accepted')
      // Resume A with the same requestId while its turn is still held; then release both.
      const aResume = sendRaw(a.session.sessionId, 'timeout then resume on A', aReq, 10)
      await sleep(50)
      a.gate.release(); b.gate.release()
      const aDone = await aResume
      assert.equal(aDone.status, 200, aDone.text)
      assert.equal(aDone.json.status, 'completed')
      assert.equal(aDone.json.requestId, aReq)
      assert.equal(aDone.json.resumed, true)
      assert.equal(chatRequests(a.session.sessionId).filter((prompt) => prompt.requestId === aReq).length, 1)
      assert.equal(aDone.json.artifacts.length >= 1, true)
      const bDone = await sendRaw(b.session.sessionId, 'B runs while A timed out', bReq, 10)
      assert.equal(bDone.json.status, 'completed')
      assert.ok(bDone.json.reply.includes(b.session.short))
      // Prompt failure on C is isolated and fails closed; no duplicate on replay.
      const c = await mk('fail-c')
      c.session.failNextPrompt = true
      const cReq = controlId('fail-c')
      const cFail = await sendRaw(c.session.sessionId, 'fail before admission', cReq, 0)
      assert.equal(cFail.status, 502, cFail.text)
      assert.equal(cFail.json.error.code, 'PROMPT_FAILED')
      assert.equal(cFail.json.error.details.state, 'uncertain')
      assert.equal(controller.prompts.filter((prompt) => prompt.requestId === cReq && prompt.duplicate !== true).length, 0)
      const cReplay = await sendRaw(c.session.sessionId, 'fail before admission', cReq, 0)
      assert.equal(cReplay.status, 409, cReplay.text)
      assert.equal(cReplay.json.error.code, 'REQUEST_UNCERTAIN')
      assert.equal(controller.prompts.filter((prompt) => prompt.requestId === cReq && prompt.duplicate !== true).length, 0)
      assert.equal(c.session.running, false)
      // A normal session remains usable after C's failure.
      const d = await mk('after-fail-d')
      const dReq = controlId('after-fail-d')
      const dSent = await sendRaw(d.session.sessionId, 'D after failure', dReq, 0)
      d.gate.release()
      const dDone = await sendRaw(d.session.sessionId, 'D after failure', dReq, 10)
      assert.equal(dSent.status, 200)
      assert.equal(dDone.json.status, 'completed')
      assert.ok(dDone.json.reply.includes(d.session.short))
      // Error during baseline inspect (after flight/claim reservation) must release both: same-ID retry succeeds.
      const e = await mk('inspect-fail-e')
      controller.failNextInspect(e.session.sessionId)
      const eReq = controlId('inspect-fail-e')
      const eFail = await sendRaw(e.session.sessionId, 'inspect fails once', eReq, 0)
      assert.equal(eFail.status, 502, eFail.text)
      assert.equal(eFail.json.error.code, 'INSPECT_FAILED')
      const doctorAfterFail = await call('doctor', {})
      assert.equal(doctorAfterFail.status, 200, doctorAfterFail.text)
      assert.equal(doctorAfterFail.json.concurrency.active.sends, 0, 'failed pre-prompt inspect must release the send flight')
      const eRetry = await sendRaw(e.session.sessionId, 'inspect fails once', eReq, 0)
      assert.equal(eRetry.status, 200, eRetry.text)
      assert.equal(eRetry.json.status, 'accepted')
      e.gate.release()
      const eDone = await sendRaw(e.session.sessionId, 'inspect fails once', eReq, 10)
      assert.equal(eDone.json.status, 'completed')
      assert.equal(chatRequests(e.session.sessionId).filter((prompt) => prompt.requestId === eReq).length, 1)
      return 'A timeout->same-ID resume completed with one prompt and artifacts; C PROMPT_FAILED/REQUEST_UNCERTAIN isolated; inspect failure released flight/claim and same-ID retry succeeded; D unaffected'
    })

    await test('store persistence/restart recovery under concurrency: all create/send records survive; replays do not create or prompt twice', async () => {
      const cwds = [newCwd('restart-a'), newCwd('restart-b')]
      const created = []
      for (let i = 0; i < cwds.length; i += 1) {
        const item = await createSessionViaBridge(cwds[i], `restart-${i}`, controlId(`restart-create-${i}`))
        const session = controller.sessions.get(item.sessionId)
        created.push({ item, session, gate: controller.hold(session, 1, 1), req: controlId(`restart-send-${i}`), text: `restart task ${i}` })
      }
      const accepted = []
      for (const entry of created) {
        const sent = await sendRaw(entry.session.sessionId, entry.text, entry.req, 0)
        assert.equal(sent.status, 200, sent.text)
        accepted.push(sent.json)
      }
      await waitFor(() => created.every((entry) => entry.session.running), { label: 'both restart turns running' })
      // Read stores before restart: all writes must be present and valid JSON (atomic rename).
      const sendsBefore = JSON.parse(readFileSync(join(dataDir, 'requests.json'), 'utf8'))
      const createsBefore = JSON.parse(readFileSync(join(dataDir, 'create-requests.json'), 'utf8'))
      for (const entry of created) {
        assert.equal(sendsBefore.requests[entry.req]?.state, 'accepted')
        assert.equal(createsBefore.requests[entry.item.createRequestId]?.state, 'created')
      }
      const nativeCreateCount = controller.creates.length
      const promptCountBefore = controller.prompts.filter((prompt) => prompt.duplicate !== true).length
      // Restart the bridge (same data dir + native sessions; no new native create/prompt).
      bridge.dispose()
      bridge = await startBridgeInstance()
      for (const entry of created) {
        const createReplay = await call('create', {
          requestId: entry.item.createRequestId, cwd: entry.item.cwd, sessionTitle: entry.item.title,
        })
        assert.equal(createReplay.status, 200, createReplay.text)
        assert.equal(createReplay.json.sessionId, entry.item.sessionId)
        assert.equal(createReplay.json.replay, true)
      }
      assert.equal(controller.creates.length, nativeCreateCount, 'restart replay must not create native sessions')
      const waits = created.map((entry) => sendRaw(entry.session.sessionId, entry.text, entry.req, 10))
      for (const entry of created) entry.gate.release()
      const done = await Promise.all(waits)
      for (let i = 0; i < created.length; i += 1) {
        assert.equal(done[i].status, 200, done[i].text)
        assert.equal(done[i].json.status, 'completed')
        assert.equal(done[i].json.replay, true)
        assert.equal(done[i].json.requestId, created[i].req)
        assert.equal(done[i].json.artifacts.length >= 1, true)
        assert.equal(done[i].json.artifacts.every((artifact) => artifact.path.startsWith(created[i].item.cwd)), true)
      }
      assert.equal(controller.prompts.filter((prompt) => prompt.duplicate !== true).length, promptCountBefore, 'replay after restart must not re-prompt')
      const sendsAfter = JSON.parse(readFileSync(join(dataDir, 'requests.json'), 'utf8'))
      const createsAfter = JSON.parse(readFileSync(join(dataDir, 'create-requests.json'), 'utf8'))
      for (const entry of created) {
        assert.equal(sendsAfter.requests[entry.req].state, 'completed')
        assert.equal(createsAfter.requests[entry.item.createRequestId].state, 'created')
      }
      assert.equal(Object.keys(sendsBefore.requests).length >= created.length, true)
      assert.equal(Object.keys(createsBefore.requests).length >= created.length, true)
      return 'both concurrent creates/sends persisted before restart; replay returned same sessions/results/artifacts without native create/prompt duplication'
    })

    await test('unlimited in-flight work: 4 long sends and 5 controls overlap without plugin caps; same-ID join still works; native turns finish independently', async () => {
      const mk = async (name) => {
        const created = await createSessionViaBridge(newCwd(name), `title-${name}`)
        const session = controller.sessions.get(created.sessionId)
        return { session, gate: controller.hold(session, 1, 1), cwd: created.cwd }
      }
      // ---- no send cap: 4 long sends across 4 sessions are accepted concurrently ----
      const s = []
      for (const name of ['cap-s1', 'cap-s2', 'cap-s3', 'cap-s4']) s.push(await mk(name))
      const held = []
      for (let i = 0; i < 4; i += 1) {
        const req = controlId(`cap-send-${i}`)
        held.push({ req, promise: sendRaw(s[i].session.sessionId, `cap send ${i}`, req, 10) })
        await waitFor(() => controller.prompts.some((prompt) => prompt.requestId === req), { label: `cap send ${i} prompt` })
      }
      assert.equal(controller.prompts.filter((prompt) => prompt.duplicate !== true).length >= 4, true)
      // Same-ID replay of an in-flight request still joins instead of rejecting or duplicating.
      const dupJoin = await sendRaw(s[0].session.sessionId, 'cap send 0', held[0].req, 0)
      assert.equal(dupJoin.status, 200, dupJoin.text)
      assert.equal(dupJoin.json.status, 'accepted')
      assert.equal(dupJoin.json.inProgress, true)
      for (const entry of s) entry.gate.release()
      const sendsDone = await Promise.all(held.map((item) => item.promise))
      for (const res of sendsDone) assert.equal(res.status, 200, res.text)
      await waitFor(() => s.every((entry) => !entry.session.running), { label: '4 sends done' })

      // ---- no control cap: 5 queued controls across 5 held sessions all reach native ----
      const c = []
      for (const name of ['cap-c1', 'cap-c2', 'cap-c3', 'cap-c4', 'cap-c5']) c.push(await mk(name))
      for (const entry of c) {
        const sent = await sendRaw(entry.session.sessionId, 'cap control base', controlId('cap-control-base'), 0)
        assert.equal(sent.status, 200, sent.text)
      }
      await waitFor(() => c.every((entry) => entry.session.running), { label: 'control base turns' })
      const controlReqs = c.map((entry, i) => ({
        requestId: controlId(`cap-control-${i}`), target: entry.session.sessionId, text: `cap queue ${i}`,
      }))
      const controlPromises = controlReqs.map((item) => call('control', {
        requestId: item.requestId, action: 'queue', target: item.target, text: item.text, waitSeconds: 2,
      }))
      await waitFor(() => controller.prompts.filter((prompt) => controlReqs.some((item) => item.requestId === prompt.requestId)).length >= 5, { label: '5 controls in flight without cap' })
      const controlsDone = await Promise.all(controlPromises)
      for (const res of controlsDone) assert.equal(res.status, 200, res.text)
      const controlStoreJson = JSON.parse(readFileSync(join(dataDir, 'control-operations.json'), 'utf8'))
      for (const item of controlReqs) {
        const stored = controlStoreJson.requests?.[item.requestId] ?? controlStoreJson.operations?.[item.requestId]
        assert.ok(stored !== undefined, `control record ${item.requestId} should persist`)
        assert.equal(stored.state, 'queued')
      }
      for (const entry of c) entry.gate.release()
      await waitFor(() => c.every((entry) => !entry.session.running), { label: 'control sessions done' })
      return '4 long sends + 5 queued controls overlapped with no plugin caps; same-ID join preserved; native turns finished independently'
    })

    await test('async dispatch batch: creates+sends 3 new sessions in parallel, returns accepted while turns are held; replay safe; per-task error isolation; query/control per session', async () => {
      const cwds = [newCwd('dispatch-a'), newCwd('dispatch-b'), newCwd('dispatch-c')]
      const gates = cwds.map((cwd) => controller.armGate(cwd, 1, 1))
      const tasks = cwds.map((cwd, i) => ({
        requestId: controlId(`dispatch-task-${i}`),
        cwd,
        sessionTitle: `dispatch-title-${i}`,
        text: `dispatch work ${i}`,
      }))
      const badTask = { requestId: controlId('dispatch-bad-target'), target: 'no-such-session-dispatch', text: 'bad target task' }
      const createsBefore = controller.creates.length
      const promptsBefore = controller.prompts.filter((prompt) => prompt.duplicate !== true).length
      const startedAt = Date.now()
      const dispatch = await call('dispatch', { tasks: [...tasks, badTask] })
      const elapsed = Date.now() - startedAt
      assert.equal(dispatch.status, 200, dispatch.text)
      assert.equal(dispatch.json.dispatch, true)
      assert.equal(dispatch.json.async, true)
      assert.equal(dispatch.json.taskCount, 4)
      assert.equal(dispatch.json.okCount, 3)
      assert.equal(dispatch.json.errorCount, 1)
      assert.ok(elapsed < 2000, `dispatch should return accepted while turns are held; took ${elapsed}ms`)
      const okTasks = dispatch.json.tasks.filter((task) => task.ok === true)
      const failedTask = dispatch.json.tasks.find((task) => task.ok !== true)
      assert.equal(okTasks.length, 3)
      assert.equal(failedTask.requestId, badTask.requestId)
      assert.equal(failedTask.error.code, 'TARGET_NOT_FOUND')
      const sessionIds = okTasks.map((task) => task.sessionId)
      assert.equal(new Set(sessionIds).size, 3)
      assert.equal(okTasks.every((task) => task.accepted === true && task.status === 'accepted'), true)
      assert.deepEqual(okTasks.map((task) => task.createRequestId).sort(), tasks.map((task) => `${task.requestId}.create`).sort())
      assert.equal(controller.creates.length, createsBefore + 3)
      assert.equal(controller.prompts.filter((prompt) => prompt.duplicate !== true).length, promptsBefore + 3)
      await waitFor(() => controller.activeTurns.size >= 3, { label: '3 dispatch turns overlap' })
      // Replay the same batch while turns are still held: create/send replays, no extra native create/prompt.
      const replay = await call('dispatch', { tasks: [...tasks, badTask] })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.okCount, 3)
      assert.equal(replay.json.errorCount, 1)
      assert.deepEqual(replay.json.tasks.filter((task) => task.ok).map((task) => task.sessionId), sessionIds)
      assert.equal(replay.json.tasks.filter((task) => task.ok).every((task) => task.replay === true || task.createReplay === true), true)
      assert.equal(controller.creates.length, createsBefore + 3, 'dispatch replay must not native-create again')
      assert.equal(controller.prompts.filter((prompt) => prompt.duplicate !== true).length, promptsBefore + 3, 'dispatch replay must not prompt again')
      // Stop only task A; B/C remain running; then release B/C and query results/artifacts by task requestId.
      const stopId = controlId('dispatch-stop-a')
      const stop = await call('control', {
        requestId: stopId, action: 'stop', target: okTasks[0].sessionId, expectedTurn: 1, expectedRequestId: okTasks[0].requestId, waitSeconds: 3,
      })
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.state, 'stopped')
      const bSession = controller.sessions.get(okTasks[1].sessionId)
      const cSession = controller.sessions.get(okTasks[2].sessionId)
      assert.equal(bSession.running, true)
      assert.equal(cSession.running, true)
      gates[1].release(); gates[2].release()
      // A's turn was aborted; release its gate to let the driver settle.
      gates[0].release()
      await waitFor(() => !bSession.running && !cSession.running && !controller.sessions.get(okTasks[0].sessionId).running, { label: 'dispatch B/C done' })
      // B/C were submitted wait=0 by dispatch. Replay same-ID send with waitSeconds to wait/collect their results.
      for (const i of [1, 2]) {
        const waited = await sendRaw(okTasks[i].sessionId, tasks[i].text, okTasks[i].requestId, 10)
        assert.equal(waited.status, 200, waited.text)
        assert.equal(waited.json.status, 'completed')
      }
      for (const [i, task] of okTasks.entries()) {
        const status = await call('request', { requestId: task.requestId })
        assert.equal(status.status, 200, status.text)
        assert.equal(status.json.sessionId, task.sessionId)
        if (i === 0) {
          assert.notEqual(status.json.state, 'completed')
        } else {
          assert.equal(status.json.state, 'completed')
          assert.ok(status.json.reply.includes(controller.sessions.get(task.sessionId).short))
          assert.equal(status.json.artifacts.length >= 1, true)
          assert.equal(status.json.artifacts.every((artifact) => artifact.path.startsWith(task.cwd)), true)
        }
      }
      // Validation: waitSeconds>0 and duplicate requestId. No plugin task-count cap exists; unlimited logical
      // batches/segments are covered in field-regression-selftest (same batchId, durable recovery, no DISPATCH_LIMIT).
      const waitRejected = await call('dispatch', { tasks: [{ ...tasks[0], waitSeconds: 10 }] })
      assert.equal(waitRejected.status, 400, waitRejected.text)
      assert.equal(waitRejected.json.error.code, 'DISPATCH_WAIT_UNSUPPORTED')
      const dupBatch = await call('dispatch', { tasks: [{ ...tasks[0] }, { ...tasks[0] }] })
      assert.equal(dupBatch.status, 409, dupBatch.text)
      assert.equal(dupBatch.json.error.code, 'DISPATCH_DUPLICATE_REQUEST_ID')
      return `dispatch returned 3 accepted receipts + 1 isolated target error in ${elapsed}ms while turns held; replay no dup; A stopped only; B/C completed with per-session artifacts`
    })

    await test('client CLI: dispatch --request-file, per-ID request/wait replay, partial-error exit 3, help includes async dispatch', async () => {
      const help = await runClient(['--help'])
      assert.equal(help.code, 0, help.stderr || help.stdout)
      assert.ok(help.stdout.includes('dispatch --request-file'))
      const cwds = [newCwd('cli-dispatch-a'), newCwd('cli-dispatch-b')]
      const gates = cwds.map((cwd) => controller.armGate(cwd, 1, 1))
      const tasks = cwds.map((cwd, i) => ({
        requestId: controlId(`cli-dispatch-${i}`), cwd, sessionTitle: `cli-dispatch-${i}`, text: `cli dispatch task ${i}`,
      }))
      const file = join(tmpRoot, 'dispatch-cli.json')
      writeFileSync(file, JSON.stringify({ tasks }, null, 2), 'utf8')
      const dispatch = await runClient(['dispatch', '--request-file', file])
      assert.equal(dispatch.code, 0, dispatch.stderr || dispatch.stdout)
      assert.equal(dispatch.parsed.command, 'dispatch')
      assert.equal(dispatch.parsed.okCount, 2)
      assert.equal(dispatch.parsed.errorCount, 0)
      const cliSessionIds = dispatch.parsed.tasks.map((task) => task.sessionId)
      assert.equal(new Set(cliSessionIds).size, 2)
      await waitFor(() => controller.activeTurns.size >= 2, { label: 'cli dispatch turns' })
      gates.forEach((gate) => gate.release())
      for (let i = 0; i < 2; i += 1) {
        const task = tasks[i]
        const status = await runClient(['request', '--request-id', task.requestId])
        assert.equal(status.code, 0, status.stderr || status.stdout)
        assert.equal(status.parsed.command, 'request')
        // Wait for completion via same-ID send replay with CLI --wait.
        const waited = await runClient(['send', '--id', dispatch.parsed.tasks[i].sessionId, '--request-id', task.requestId, '--text', task.text, '--wait', '10'])
        assert.equal(waited.code, 0, waited.stderr || waited.stdout)
        assert.equal(waited.parsed.status, 'completed')
        assert.equal(waited.parsed.requestId, task.requestId)
        assert.ok(waited.parsed.reply.includes(controller.sessions.get(dispatch.parsed.tasks[i].sessionId).short))
        assert.equal(waited.parsed.artifacts.length >= 1, true)
      }
      // Partial failure: one good task + one bad target -> exit 3 with per-task error.
      const goodCwd = newCwd('cli-dispatch-good')
      const gateGood = controller.armGate(goodCwd, 1, 1)
      const partialFile = join(tmpRoot, 'dispatch-cli-partial.json')
      const goodTask = { requestId: controlId('cli-partial-good'), cwd: goodCwd, sessionTitle: 'cli-partial-good', text: 'partial good' }
      const badTask = { requestId: controlId('cli-partial-bad'), target: 'no-such-cli-target', text: 'partial bad' }
      writeFileSync(partialFile, JSON.stringify({ tasks: [goodTask, badTask] }, null, 2), 'utf8')
      const partial = await runClient(['dispatch', '--request-file', partialFile])
      assert.equal(partial.code, 3, partial.stderr || partial.stdout)
      assert.equal(partial.parsed.okCount, 1)
      assert.equal(partial.parsed.errorCount, 1)
      assert.equal(partial.parsed.tasks.find((task) => !task.ok).error.code, 'TARGET_NOT_FOUND')
      await waitFor(() => controller.sessions.get(partial.parsed.tasks.find((task) => task.ok).sessionId)?.running === true, { label: 'cli partial good running' })
      gateGood.release()
      await waitFor(() => controller.sessions.get(partial.parsed.tasks.find((task) => task.ok).sessionId)?.running === false, { label: 'cli partial good done' })
      return `CLI dispatch accepted 2 new sessions; per-ID send replay waited to completion with artifacts; partial batch exited 3`
    })

    if (REPORT_PATH) {
      try {
        mkdirSync(resolve(REPORT_PATH, '..'), { recursive: true })
        writeFileSync(REPORT_PATH, `${JSON.stringify({
          schema: 1,
          generatedAt: new Date().toISOString(),
          evidence: 'mock-only async multi-session dispatch/concurrency fixtures; NOT live acceptance',
          mockOnly: true,
          liveMultiSessionExecuted: false,
          plugin: { path: 'plugin/dsh-dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(PLUGIN_PATH)).digest('hex') },
          client: { path: 'client/dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(CLIENT_PATH)).digest('hex') },
          testFile: { path: 'test/concurrency-selftest.mjs', sha256: createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex') },
          testsPassed: results.length,
          results,
        }, null, 2)}\n`, 'utf8')
      } catch (error) {
        console.error(`warning: could not write CONCURRENCY_EVIDENCE_OUT: ${error?.message ?? error}`)
      }
    }

    return `${results.length} async multi-session dispatch/concurrency mock tests passed; no live sessions`
  } finally {
    bridge.dispose()
    const resolvedRoot = resolve(tmpRoot)
    const resolvedTmp = resolve(tmpdir())
    const parent = resolve(resolvedRoot, '..')
    if (parent === resolvedTmp && resolvedRoot.split(/[\\/]/).at(-1).startsWith('dsh-concurrency-selftest-')) {
      try { rmSync(resolvedRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

run().then((summary) => {
  console.log('')
  console.log(`CONCURRENCY SELFTEST PASSED (mock only — NOT live acceptance): ${summary}`)
  process.exit(0)
}).catch((error) => {
  console.error('')
  console.error(`CONCURRENCY SELFTEST FAILED${error?.testName ? ` [${error.testName}]` : ''}: ${error?.stack ?? error}`)
  process.exit(1)
})
