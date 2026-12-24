/**
 * Shared in-memory fake native controller + loopback bridge harness for the 0.8
 * heartbeat / stop-recovery mock regression suite (test/heartbeat-recovery-selftest.mjs).
 *
 * WHAT THIS IS
 *   - A synthetic sessionController / workspaceRegistry / tools fake that models only the native
 *     surface the bridge touches: list, inspect, prompt, cancel, resolveAgent, updateQueue, session
 *     events (turn/start, user/message, agent/inbox/spliced, request/header, assistant/message,
 *     tool/call, tool/result, turn/end), and workspaceRegistry.archivedSessionIds.
 *   - Fault injection used by the regression tests: list/inspect timeout (DOMException TimeoutError),
 *     abort, generic throw, invalid shape; cancel that throws / rejects / is not accepted / is
 *     accepted without aborting / aborts later; prompt throw before/after admission; archiving.
 *   - Load instrumentation: list/inspect call counts, in-flight and max-concurrency counters, prompt/
 *     cancel/updateQueue call logs, event-stream snapshots.
 *   - A loopback bridge boot helper (real plugin `apply` + real HTTP server on 127.0.0.1:0) with
 *     Windows ACL preflight written by the test, plus HTTP POST helpers and message_dot tool exec.
 *
 * WHAT THIS IS NOT
 *   - Not a live DSH host, not real sessions/files, no network, no credentials, no install, no
 *     second resident client. Fixtures live in a fresh temp directory created by the test.
 *   - Not a test-only production backdoor: it only supplies native inputs/faults through the same
 *     public controller surface and the bridge's real config/HTTP surface.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

export async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  const suffix = lastError === null ? '' : ` (last error: ${lastError?.message ?? lastError})`
  throw new Error(`timed out waiting for ${label}${suffix}`)
}

/** Synthetic native timeout error (same shape as AbortSignal.timeout(): DOMException TimeoutError, code 23). */
export function domTimeoutError(message = 'The operation was aborted due to timeout') {
  if (typeof DOMException === 'function') {
    try { return new DOMException(message, 'TimeoutError') } catch { /* fall through */ }
  }
  const error = new Error(message)
  error.name = 'TimeoutError'
  error.code = 23
  return error
}

/** Synthetic native abort error. */
export function abortError() {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  error.code = 20
  return error
}

export function makeId(prefix = 'id') {
  return `${prefix}-${randomUUID()}`
}

export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

// ---------------------------------------------------------------------------
// Temp fixture helpers
// ---------------------------------------------------------------------------
export function makeTempRoot(prefix = 'dsh-hb-selftest-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function removeTempRoot(root) {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
}

/**
 * Write the Windows ACL preflight proof the bridge requires before creating a token/listening.
 * Mirrors scripts/install.ps1 and the other mock suites. No-op on non-win32.
 */
export function writeAclPreflight(dataDir, plugin, label = 'test/heartbeat-recovery-selftest.mjs (mock preflight)') {
  mkdirSync(dataDir, { recursive: true })
  if (process.platform !== 'win32') return
  const testHooks = plugin?.__test ?? {}
  if (typeof testHooks.currentWindowsUserSid !== 'function') throw new Error('plugin.__test.currentWindowsUserSid is required on win32')
  const currentUserSid = testHooks.currentWindowsUserSid()
  const preflightFile = typeof testHooks.PREFLIGHT_FILE === 'string' ? testHooks.PREFLIGHT_FILE : 'acl-preflight.json'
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
    installer: label,
  }
  writeFileSync(join(dataDir, preflightFile), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

// ---------------------------------------------------------------------------
// In-memory fake native controller
// ---------------------------------------------------------------------------
const ABORTED = Symbol('aborted')

function delayWithSignal(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) { rejectPromise(abortError()); return }
    const timer = setTimeout(() => { cleanup(); resolvePromise() }, ms)
    const onAbort = () => { cleanup(); rejectPromise(abortError()) }
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function delayValue(setting, key) {
  if (typeof setting === 'function') return Math.max(0, Number(setting(key)) || 0)
  if (setting !== null && typeof setting === 'object') {
    const value = (key !== null && key !== undefined && setting.bySession ? setting.bySession[key] : undefined) ?? setting.default ?? 0
    return Math.max(0, Number(value) || 0)
  }
  return Math.max(0, Number(setting) || 0)
}

function nativeError(name, message, fields = {}) {
  const error = new Error(message)
  error.name = name
  Object.assign(error, fields)
  return error
}

/**
 * Create a synthetic native controller.
 *
 * Sessions start idle. `autoHold:true` (or a pre-created `controller.hold(session, turn)`) keeps each
 * turn open at its first step until the test calls `releaseTurn` / `completeTurn` / `endTurn` /
 * `abortByOther` / `failTurn` / `interruptTurn` / `endedTurn`, so heartbeat ticks can be observed on
 * a genuinely active turn, and terminal reasons can be injected deterministically.
 */
export function createNativeFake() {
  const sessions = new Map()
  const archived = []
  const archiveCalls = []
  const unarchiveCalls = []
  const archivedReads = []
  let messageSeq = 0

  const promptCalls = []
  const cancelCalls = []
  const updateQueueCalls = []
  const listCalls = []
  const inspectCalls = []
  const resolveAgentCalls = []

  const counters = { list: 0, inspect: 0, cancel: 0, prompt: 0, resolveAgent: 0, updateQueue: 0, archivedRead: 0 }
  let listInFlight = 0
  let maxConcurrentList = 0
  let inspectInFlight = 0
  let maxConcurrentInspect = 0

  // Faults are one-shot unless `remaining: Infinity` (the persistent helpers set that).
  const faults = {
    list: null, // { mode:'timeout'|'abort'|'throw'|'invalid', message?, code?, remaining? }
    inspect: null, // same, plus sessions?: string[]|null
    cancel: null, // { mode:'throw'|'reject'|'throwAfterAbort'|'notAccepted'|'acceptedNoAbort'|'acceptedDelayedAbort', delayMs?, remaining? }
    prompt: null, // { mode:'throw'|'throwAfterAccept', message?, code?, remaining? }
    resolveAgent: null, // { mode:'error'|'throw'|'timeout', code?, remaining? }
  }

  function consumeFault(kind, sessionId = null) {
    const fault = faults[kind]
    if (fault === null || fault === undefined) return null
    if (kind === 'inspect' && Array.isArray(fault.sessions) && !fault.sessions.includes(sessionId)) return null
    if (Number.isFinite(fault.skip) && fault.skip > 0) {
      fault.skip -= 1
      return null
    }
    if (Number.isFinite(fault.remaining)) {
      fault.remaining -= 1
      if (fault.remaining <= 0) faults[kind] = null
    }
    return fault
  }

  function faultError(fault) {
    if (fault === null || fault === undefined) return null
    if (fault.mode === 'timeout') return domTimeoutError(fault.message)
    if (fault.mode === 'abort') return abortError()
    if (fault.mode === 'throw') return nativeError(fault.name ?? 'Error', fault.message ?? 'synthetic native failure', { code: fault.code ?? 'EIO' })
    return null
  }

  function requireSession(sessionId) {
    const session = sessions.get(sessionId)
    if (session === undefined) throw nativeError('SessionNotFoundError', `no live session has id '${sessionId}'`, { code: 'session/not-found', sessionId })
    return session
  }

  function push(session, type, data, time) {
    session.evSeq += 1
    const event = { seq: session.evSeq, type, data, time: Number.isFinite(time) ? time : Date.now() }
    session.events.push(event)
    session.updatedAt = Date.now()
    return event
  }

  function createTurnGate(session, turn, step) {
    let settle
    const promise = new Promise((resolvePromise) => { settle = resolvePromise })
    const gate = {
      key: `${turn}:${step}`, turn, step, promise, settled: false,
      release() { if (gate.settled) return; gate.settled = true; settle({ kind: 'release' }) },
      end(reason) { if (gate.settled) return; gate.settled = true; settle({ kind: 'turnEnd', reason }) },
      fail(error) { if (gate.settled) return; gate.settled = true; settle({ kind: 'error', error }) },
    }
    session.gates.set(gate.key, gate)
    return gate
  }

  function awaitGate(signal, gate) {
    if (signal.aborted) return Promise.resolve(ABORTED)
    return new Promise((resolvePromise) => {
      let done = false
      const finish = (value) => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        resolvePromise(value)
      }
      const onAbort = () => finish(ABORTED)
      signal.addEventListener('abort', onAbort, { once: true })
      gate.promise.then((value) => finish(value))
    })
  }

  async function startDriver(session) {
    if (session.running) return
    session.running = true
    session.abortRequested = false
    const abortController = new AbortController()
    session.abortController = abortController
    try {
      while (session.inbox['next-step'].length > 0 || session.inbox['next-turn'].length > 0) {
        const turn = ++session.turnSeq
        session.activeTurn = turn
        push(session, 'turn/start', { turn })
        const claimed = []
        if (session.inbox['next-step'].length > 0) {
          const items = session.inbox['next-step'].splice(0)
          push(session, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: items.length, inserted: [], outcome: 'claimed' })
          claimed.push(...items)
        }
        if (session.inbox['next-turn'].length > 0) {
          const [item] = session.inbox['next-turn'].splice(0, 1)
          push(session, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' })
          claimed.push(item)
        }
        const step = 1
        push(session, 'step/start', { turn, step })
        for (const message of claimed) push(session, 'user/message', message)
        push(session, 'request/header', { turn, step, header: { config: { provider: 'mock-alpha', model: 'alpha-default', reasoningEffort: 'high' } } })
        let gate = session.gates.get(`${turn}:${step}`)
        if (gate === undefined && session.autoHold === true) gate = createTurnGate(session, turn, step)
        let terminal = null
        if (gate !== undefined) {
          const outcome = await awaitGate(abortController.signal, gate)
          if (outcome === ABORTED) throw abortError()
          if (outcome.kind === 'turnEnd') terminal = outcome.reason
          else if (outcome.kind === 'error') throw outcome.error
        }
        if (abortController.signal.aborted) throw abortError()
        if (terminal !== null) {
          const reasonKind = terminal?.kind === 'aborted' ? 'aborted' : terminal?.kind === 'completed' ? 'completed' : terminal?.kind === 'interrupted' ? 'interrupted' : terminal?.kind === 'ended' ? 'ended' : 'error'
          push(session, 'step/end', { turn, step, reason: { kind: reasonKind } })
          push(session, 'turn/end', { turn, reason: terminal })
          break
        }
        const reply = typeof session.replyText === 'string' ? session.replyText : `mock assistant turn ${turn} step ${step}`
        push(session, 'assistant/message', {
          turn, step,
          message: {
            id: `ast-${session.sessionId.slice(-6)}-${turn}-${step}`, role: 'assistant',
            content: [{ type: 'text', text: reply }],
            source: { kind: 'model', provider: 'mock-alpha', model: 'alpha-default' },
          },
        })
        push(session, 'step/end', { turn, step })
        push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      }
    } catch (error) {
      const turn = session.activeTurn
      if (turn !== null && !session.events.some((event) => event.type === 'turn/end' && event.data?.turn === turn)) {
        push(session, 'step/end', { turn, step: 1, reason: { kind: 'aborted' } })
        push(session, 'turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } })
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

  function newMessage(text, requestId) {
    messageSeq += 1
    return {
      id: `msg-${String(messageSeq).padStart(5, '0')}`,
      role: 'user',
      content: [{ type: 'text', text: String(text ?? '') }],
      source: { kind: 'user', rpcId: requestId },
    }
  }

  function abortSession(session) {
    if (!session.running) return false
    session.abortRequested = true
    if (session.abortController !== null && !session.abortController.signal.aborted) session.abortController.abort()
    return true
  }

  function headerFor(session) {
    return {
      id: session.sessionId,
      sessionId: session.sessionId,
      title: session.title,
      cwd: session.cwd,
      ...(session.origin === 'subagent' ? { origin: 'subagent', ...(session.parentSessionId ? { parentSession: session.parentSessionId } : {}) } : { origin: 'user' }),
    }
  }

  function listItemFor(session) {
    return {
      sessionId: session.sessionId,
      title: session.title,
      running: session.running,
      updatedAt: session.updatedAt,
      cwd: session.cwd,
      blank: session.events.length === 0,
      origin: session.origin ?? 'user',
      ...(session.origin === 'subagent' && session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      projections: { values: { title: session.title } },
    }
  }

  // --- tools service (captures the real native message_dot tool registration) -----------------
  const tools = {
    definitions: new Map(),
    register(definition) {
      if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') throw new Error('bad tool definition')
      if (tools.definitions.has(definition.name)) throw nativeError('ToolDuplicateError', `duplicate tool ${definition.name}`, { code: 'TOOL_DUPLICATE' })
      tools.definitions.set(definition.name, definition)
      return () => { tools.definitions.delete(definition.name) }
    },
    get(name) { return tools.definitions.get(name) },
  }

  // --- workspaceRegistry: archive state is the ONLY archive surface (no native session delete) -
  let archivedReadFault = null
  const workspaceRegistry = {
    list() { return [] },
    get() { return undefined },
    async resolveByPath() { return undefined },
    async create(path, title) { return { id: `workspace-fake-${randomUUID().slice(0, 8)}`, path, title: title ?? 'synthetic workspace' } },
    get archivedSessionIds() {
      counters.archivedRead += 1
      archivedReads.push({ at: Date.now(), size: archived.length })
      if (archivedReadFault !== null) {
        const fault = archivedReadFault
        if (Number.isFinite(fault.remaining)) {
          fault.remaining -= 1
          if (fault.remaining <= 0) archivedReadFault = null
        }
        throw nativeError(fault.name ?? 'Error', fault.message ?? 'synthetic archivedSessionIds read failure', { code: fault.code ?? 'MOCK_ARCHIVED_READ_FAILED' })
      }
      return [...archived]
    },
    async archiveSession(sessionId, options = {}) {
      const call = { sessionId, stopActivity: options?.stopActivity === true, at: Date.now(), outcome: 'pending' }
      archiveCalls.push(call)
      const session = sessions.get(sessionId)
      if (session === undefined) {
        call.outcome = 'unknown'
        throw nativeError('WorkspaceUnknownSessionError', `cannot archive session '${sessionId}': no such session`, { sessionId })
      }
      if (session.running && options?.stopActivity !== true) {
        call.outcome = 'active-refused'
        throw nativeError('WorkspaceActiveSessionError', `cannot archive session '${sessionId}': the session is active (turn)`, { sessionId, activity: [{ kind: 'turn' }] })
      }
      if (!archived.includes(sessionId)) archived.push(sessionId)
      call.outcome = 'archived'
      if (options?.stopActivity === true) {
        call.outcome = 'archived-stop-activity'
        abortSession(session)
      }
    },
    async unarchiveSession(sessionId) {
      unarchiveCalls.push({ sessionId, at: Date.now() })
      const index = archived.indexOf(sessionId)
      if (index >= 0) archived.splice(index, 1)
    },
  }

  const controller = {
    sessions,
    faultState: faults,
    archives: archived,
    archiveCalls,
    unarchiveCalls,
    archivedReads,
    promptCalls,
    cancelCalls,
    updateQueueCalls,
    listCalls,
    inspectCalls,
    resolveAgentCalls,
    counters,
    tools,
    workspaceRegistry,
    workspaceChanges: { summary() { return undefined } },
    get maxConcurrentInspect() { return maxConcurrentInspect },
    get maxConcurrentList() { return maxConcurrentList },
    get inspectInFlight() { return inspectInFlight },
    get listInFlight() { return listInFlight },
    listDelayMs: 0,
    inspectDelayMs: 0,
    resolveAgentDelayMs: 0,
    resolveAgentReturn: 'agent',

    // --- fixture setup -------------------------------------------------------------------------
    addSession({ id, title, cwd, origin = null, autoHold = false, replyText = undefined, parentSessionId = null } = {}) {
      const sessionId = id ?? `session-hb-${randomUUID().slice(0, 8)}`
      if (sessions.has(sessionId)) throw new Error(`duplicate synthetic session ${sessionId}`)
      const cwdRaw = typeof cwd === 'string' && cwd !== '' ? cwd : join(process.cwd(), `.fake-session-${sessionId}`)
      mkdirSync(cwdRaw, { recursive: true })
      const session = {
        sessionId,
        title: title ?? `hb-${sessionId.slice(-8)}`,
        cwd: realpathSync(cwdRaw),
        origin: origin === 'subagent' ? 'subagent' : null,
        parentSessionId: typeof parentSessionId === 'string' ? parentSessionId : null,
        running: false,
        events: [],
        evSeq: 0,
        turnSeq: 0,
        activeTurn: null,
        abortController: null,
        abortRequested: false,
        wakeAfterAbort: false,
        autoHold: autoHold === true,
        gates: new Map(),
        inbox: { 'next-turn': [], 'next-step': [] },
        byRpcId: new Map(),
        updatedAt: Date.UTC(2026, 0, 1) + (sessions.size + 1) * 1000,
        replyText,
      }
      sessions.set(sessionId, session)
      return session
    },
    autoHold(session, enabled = true) { session.autoHold = enabled === true; return session },
    hold(session, turn = 1, step = 1) { return createTurnGate(session, turn, step) },
    gateFor(session, turn = 1) {
      const gate = session.gates.get(`${turn}:1`)
      if (gate === undefined) throw new Error(`no held gate for session ${session.sessionId} turn ${turn}`)
      return gate
    },
    releaseTurn(session, turn = 1) { controller.gateFor(session, turn).release() },
    completeTurn(session, turn = 1) { controller.gateFor(session, turn).release() },
    endTurn(session, turn, reason) { controller.gateFor(session, turn).end(reason ?? { kind: 'error', error: { code: 'MOCK_TURN_FAILED' } }) },
    abortByOther(session, turn = 1) { controller.gateFor(session, turn).end({ kind: 'aborted', reason: { kind: 'external' } }) },
    failTurn(session, turn = 1, code = 'MOCK_TURN_FAILED') { controller.gateFor(session, turn).end({ kind: 'error', error: { code, retryable: false } }) },
    interruptTurn(session, turn = 1) { controller.gateFor(session, turn).end({ kind: 'interrupted' }) },
    endedTurn(session, turn = 1) { controller.gateFor(session, turn).end({ kind: 'ended' }) },

    // --- event injection (public progress / hidden content markers) -----------------------------
    emitEvent(session, type, data, time) { return push(session, type, data, time) },
    emitAssistant(session, { turn = session.activeTurn, text = '', reasoning = null, toolArgs = null, toolResult = null, callId = null } = {}) {
      if (toolArgs !== null || toolResult !== null) {
        const cid = callId ?? `call-${session.evSeq + 1}`
        push(session, 'tool/call', {
          turn, step: 1, callId: cid, name: 'mock_tool',
          arguments: typeof toolArgs === 'string' ? toolArgs : JSON.stringify(toolArgs ?? {}),
        })
        push(session, 'tool/result', {
          turn, step: 1,
          message: {
            id: `toolres-${cid}`, role: 'tool', toolCallId: cid,
            content: [{ type: 'text', text: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult ?? {}) }],
            isError: false,
          },
        })
      }
      const content = []
      if (reasoning !== null) content.push({ type: 'reasoning', text: String(reasoning) })
      if (text !== '') content.push({ type: 'text', text: String(text) })
      return push(session, 'assistant/message', {
        turn, step: 1,
        message: {
          id: `ast-manual-${session.evSeq + 1}`,
          role: 'assistant',
          content,
          ...(reasoning !== null ? { reasoning: { text: String(reasoning) } } : {}),
          source: { kind: 'model', provider: 'mock-alpha', model: 'alpha-default' },
        },
      })
    },
    emitUser(session, text, rpcId = null) {
      const message = newMessage(text, rpcId ?? `foreign-${randomUUID().slice(0, 8)}`)
      return push(session, 'user/message', message)
    },
    /** Start a foreign/direct turn with no bridge send record (tests arbitrary-wake gating). */
    startForeignTurn(session, { rpcId = `foreign-${randomUUID().slice(0, 8)}`, text = 'foreign direct turn' } = {}) {
      if (session.running) throw new Error('foreign turn requires an idle session')
      const message = newMessage(text, rpcId)
      session.running = true
      session.turnSeq += 1
      const turn = session.turnSeq
      session.activeTurn = turn
      push(session, 'turn/start', { turn })
      push(session, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [message] })
      push(session, 'step/start', { turn, step: 1 })
      push(session, 'user/message', message)
      push(session, 'request/header', { turn, step: 1, header: { config: { provider: 'mock-alpha', model: 'alpha-default', reasoningEffort: 'high' } } })
      session.byRpcId.set(rpcId, message)
      return { turn, rpcId }
    },
    /** End a foreign turn started with startForeignTurn (emits turn/end and marks the session idle). */
    endForeignTurn(session, turn = session.activeTurn, reason = { kind: 'completed' }) {
      if (session.activeTurn !== turn) throw new Error(`session ${session.sessionId} is not in foreign turn ${turn}`)
      push(session, 'step/end', { turn, step: 1, reason: { kind: reason?.kind ?? 'completed' } })
      push(session, 'turn/end', { turn, reason })
      session.running = false
      session.activeTurn = null
    },

    // --- archive control ------------------------------------------------------------------------
    forceArchive(sessionId) { if (!archived.includes(sessionId)) archived.push(sessionId) },
    seedArchived(ids) { for (const id of ids) if (!archived.includes(id)) archived.push(id) },
    unarchiveForce(sessionId) { const index = archived.indexOf(sessionId); if (index >= 0) archived.splice(index, 1) },

    // --- fault injection -------------------------------------------------------------------------
    failList(mode = 'timeout', { times = 1, skip = 0, message, code } = {}) {
      faults.list = { mode, remaining: times, skip, ...(message !== undefined ? { message } : {}), ...(code !== undefined ? { code } : {}) }
    },
    failAllLists(mode = 'timeout') { faults.list = { mode, remaining: Infinity } },
    failInspect(mode = 'timeout', { sessions = null, times = 1, skip = 0, message, code } = {}) {
      faults.inspect = { mode, sessions: Array.isArray(sessions) ? [...sessions] : null, remaining: times, skip, ...(message !== undefined ? { message } : {}), ...(code !== undefined ? { code } : {}) }
    },
    failAllInspects(mode = 'timeout', { sessions = null } = {}) {
      faults.inspect = { mode, sessions: Array.isArray(sessions) ? [...sessions] : null, remaining: Infinity }
    },
    setCancelMode(mode, { delayMs = null } = {}) {
      faults.cancel = { mode, remaining: Infinity, ...(delayMs !== null ? { delayMs } : {}) }
    },
    failNextCancel(mode, { delayMs = null } = {}) {
      faults.cancel = { mode, remaining: 1, ...(delayMs !== null ? { delayMs } : {}) }
    },
    clearCancelMode() { faults.cancel = null },
    failArchivedRead({ times = 1, message, code } = {}) {
      archivedReadFault = { remaining: times, ...(message !== undefined ? { message } : {}), ...(code !== undefined ? { code } : {}) }
    },
    clearArchivedReadFault() { archivedReadFault = null },
    failNextPrompt(mode = 'throw', { message, code } = {}) {
      faults.prompt = { mode, remaining: 1, ...(message !== undefined ? { message } : {}), ...(code !== undefined ? { code } : {}) }
    },
    setResolveAgent(mode = 'agent', { times = Infinity, code } = {}) {
      if (mode === 'agent') { faults.resolveAgent = null; controller.resolveAgentReturn = 'agent'; return }
      if (mode === 'wrapped') { faults.resolveAgent = null; controller.resolveAgentReturn = 'wrapped'; return }
      faults.resolveAgent = { mode, remaining: times, ...(code !== undefined ? { code } : {}) }
    },
    clearFaults() {
      faults.list = null
      faults.inspect = null
      faults.cancel = null
      faults.prompt = null
      faults.resolveAgent = null
      archivedReadFault = null
      controller.resolveAgentReturn = 'agent'
    },
    resetCounters() {
      for (const key of Object.keys(counters)) counters[key] = 0
      promptCalls.length = 0
      cancelCalls.length = 0
      updateQueueCalls.length = 0
      listCalls.length = 0
      inspectCalls.length = 0
      resolveAgentCalls.length = 0
      maxConcurrentInspect = 0
      maxConcurrentList = 0
    },

    // --- native controller surface -------------------------------------------------------------
    eventsFor(sessionId) { return cloneJson(requireSession(sessionId).events) },
    session(sessionId) { return requireSession(sessionId) },

    async list(_request, signal) {
      counters.list += 1
      listCalls.push({ at: Date.now() })
      listInFlight += 1
      if (listInFlight > maxConcurrentList) maxConcurrentList = listInFlight
      try {
        if (signal?.aborted) throw abortError()
        const delay = delayValue(controller.listDelayMs, null)
        if (delay > 0) await delayWithSignal(delay, signal)
        if (signal?.aborted) throw abortError()
        const fault = consumeFault('list')
        if (fault !== null) {
          if (fault.mode === 'invalid') return { items: 'not-an-array' }
          const error = faultError(fault)
          if (error !== null) throw error
        }
        return { items: [...sessions.values()].map(listItemFor) }
      } finally {
        listInFlight -= 1
      }
    },

    async inspect(sessionId, signal) {
      counters.inspect += 1
      inspectCalls.push({ sessionId, at: Date.now() })
      inspectInFlight += 1
      if (inspectInFlight > maxConcurrentInspect) maxConcurrentInspect = inspectInFlight
      try {
        if (signal?.aborted) throw abortError()
        const delay = delayValue(controller.inspectDelayMs, sessionId)
        if (delay > 0) await delayWithSignal(delay, signal)
        if (signal?.aborted) throw abortError()
        const fault = consumeFault('inspect', sessionId)
        if (fault !== null) {
          if (fault.mode === 'invalid') return { meta: { sessionId, title: 'invalid', cwd: '', origin: 'user' }, events: null }
          if (fault.mode === 'hang') return await delayWithSignal(60_000, signal) // only useful when the caller owns a short AbortSignal timeout
          const error = faultError(fault)
          if (error !== null) throw error
        }
        const session = requireSession(sessionId)
        return { meta: headerFor(session), events: cloneJson(session.events) }
      } finally {
        inspectInFlight -= 1
      }
    },

    async resolveAgent(sessionId) {
      counters.resolveAgent += 1
      resolveAgentCalls.push({ sessionId, at: Date.now() })
      const delay = delayValue(controller.resolveAgentDelayMs, sessionId)
      if (delay > 0) await sleep(delay)
      const fault = consumeFault('resolveAgent')
      if (fault !== null) {
        if (fault.mode === 'error') return { error: { code: fault.code ?? 'session/not-found', message: 'mock not found' } }
        if (fault.mode === 'timeout') throw domTimeoutError()
        throw nativeError('Error', 'mock resolveAgent failure', { code: fault.code ?? 'MOCK_RESOLVE_FAILED' })
      }
      const session = requireSession(sessionId)
      const agent = {
        id: session.sessionId,
        session: { id: session.sessionId, sessionId: session.sessionId, header: headerFor(session), snapshotEvents: () => cloneJson(session.events) },
        status: session.running ? 'running' : 'idle',
        inbox: session.inbox,
      }
      if (controller.resolveAgentReturn === 'wrapped') return { agent }
      if (controller.resolveAgentReturn === 'error') return { error: { code: 'session/not-found', message: 'mock not found' } }
      return agent
    },

    async prompt(request, signal) {
      counters.prompt += 1
      const record = { sessionId: request.sessionId, requestId: request.requestId, mode: request.mode, at: Date.now(), outcome: 'pending' }
      promptCalls.push(record)
      if (signal?.aborted) throw abortError()
      const session = requireSession(request.sessionId)
      const requestId = request.requestId
      if (session.byRpcId.has(requestId)) { record.outcome = 'duplicate'; record.duplicate = true; return { accepted: true } }
      const fault = consumeFault('prompt')
      if (fault !== null && fault.mode === 'throw') {
        record.outcome = 'threw_before_admission'
        const error = new Error(fault.message ?? 'mock prompt failure before admission')
        error.code = fault.code ?? 'MOCK_PROMPT_FAILED'
        throw error
      }
      const content = Array.isArray(request.content) ? request.content.map((part) => ({ ...part })) : []
      const text = content.filter((part) => part?.type === 'text').map((part) => part.text).join('')
      const message = newMessage(text, requestId)
      const target = request.mode === 'steer' ? 'next-step' : 'next-turn'
      push(session, 'agent/inbox/spliced', { target, start: session.inbox[target].length, removedCount: 0, inserted: [message] })
      session.inbox[target].push(message)
      session.byRpcId.set(requestId, message)
      record.outcome = 'admitted'
      record.messageId = message.id
      if (session.running) {
        if (session.abortRequested || session.abortController?.signal.aborted) session.wakeAfterAbort = true
      } else {
        void startDriver(session)
      }
      if (fault !== null && fault.mode === 'throwAfterAccept') {
        record.outcome = 'threw_after_admission'
        const error = new Error(fault.message ?? 'mock prompt failure after native admission')
        error.code = fault.code ?? 'MOCK_PROMPT_FAILED_AFTER'
        throw error
      }
      return { accepted: true }
    },

    async cancel(request) {
      const session = requireSession(request.sessionId)
      const fault = consumeFault('cancel')
      const mode = fault?.mode ?? 'normal'
      const call = { sessionId: request.sessionId, at: Date.now(), mode, outcome: 'pending' }
      cancelCalls.push(call)
      counters.cancel += 1
      if (mode === 'throw' || mode === 'reject') {
        call.outcome = 'threw_before_abort'
        const error = new Error(mode === 'reject' ? 'mock native cancel rejected' : 'mock native cancel threw before abort')
        error.code = 'MOCK_CANCEL_THROW'
        throw error
      }
      if (mode === 'notAccepted') { call.outcome = 'not_accepted'; return { accepted: false } }
      if (mode === 'acceptedNoAbort') { call.outcome = 'accepted_no_abort'; return { accepted: true } }
      if (mode === 'throwAfterAbort') {
        call.outcome = 'threw_after_abort'
        abortSession(session)
        const error = new Error('mock native cancel threw after abort')
        error.code = 'MOCK_CANCEL_THROW_AFTER'
        throw error
      }
      if (mode === 'acceptedDelayedAbort') {
        call.outcome = 'accepted_delayed_abort'
        const delay = Number(fault?.delayMs ?? 120)
        const timer = setTimeout(() => { abortSession(session) }, Math.max(0, delay))
        if (typeof timer.unref === 'function') timer.unref()
        return { accepted: true }
      }
      call.outcome = 'aborted'
      abortSession(session)
      return { accepted: true }
    },

    async updateQueue(request) {
      counters.updateQueue += 1
      updateQueueCalls.push({ sessionId: request.sessionId, itemId: request.itemId, kind: request.action?.kind, at: Date.now() })
      const session = requireSession(request.sessionId)
      let found = null
      for (const target of ['next-turn', 'next-step']) {
        const index = session.inbox[target].findIndex((message) => message.id === request.itemId)
        if (index >= 0) { found = { target, index, message: session.inbox[target][index] }; break }
      }
      if (found === null) throw nativeError('QueueItemNotFoundError', `queue item "${request.itemId}" not found`, { code: 'session/queue-item-not-found' })
      if (request.action?.kind === 'remove') {
        session.inbox[found.target].splice(found.index, 1)
        push(session, 'agent/inbox/spliced', { target: found.target, start: found.index, removedCount: 1, inserted: [], outcome: 'canceled' })
        return { accepted: true }
      }
      if (request.action?.kind === 'steer') {
        if (!session.running || found.target !== 'next-turn') throw nativeError('SteerUnavailableError', 'steering is unavailable', { code: 'session/steer-unavailable' })
        session.inbox[found.target].splice(found.index, 1)
        push(session, 'agent/inbox/spliced', { target: found.target, start: found.index, removedCount: 1, inserted: [], outcome: 'canceled' })
        const start = session.inbox['next-step'].length
        session.inbox['next-step'].push(found.message)
        push(session, 'agent/inbox/spliced', { target: 'next-step', start, removedCount: 0, inserted: [found.message] })
        return { accepted: true }
      }
      throw nativeError('QueueActionUnsupportedError', 'unsupported mock queue action', { code: 'session/queue-action-unsupported' })
    },
  }

  return controller
}

// ---------------------------------------------------------------------------
// Bridge host / loopback harness
// ---------------------------------------------------------------------------
export function makeBridgeHost(controller, { tools = true, timers = 'manual', intervalMode = 'normal' } = {}) {
  const disposers = []
  const timerEntries = new Set()

  function registerInterval(callback, ms, source) {
    if (typeof callback !== 'function') throw new Error('interval callback must be a function')
    const delay = Math.max(1, Math.floor(Number(ms) || 1))
    const entry = { callback, ms: delay, source, cleared: false, timer: null, fired: 0, lastFiredAt: null, lastPromise: null }
    entry.run = () => {
      if (entry.cleared) return undefined
      entry.fired += 1
      entry.lastFiredAt = Date.now()
      try {
        const result = entry.callback()
        entry.lastPromise = result
        return result
      } catch {
        return undefined
      }
    }
    if (timers === 'auto') {
      // Emulate Cordis/setInterval scheduling: periodic firing is independent of whether the
      // previous async tick finished, so the plugin's own non-overlap guard is what prevents overlap.
      entry.timer = setInterval(() => { void entry.run() }, delay)
      if (typeof entry.timer.unref === 'function') entry.timer.unref()
    }
    timerEntries.add(entry)
    return entry
  }

  function disposerFor(entry) {
    const dispose = () => {
      if (entry.cleared) return
      entry.cleared = true
      if (entry.timer !== null) { clearInterval(entry.timer); entry.timer = null }
      timerEntries.delete(entry)
    }
    dispose.dispose = dispose
    return dispose
  }

  const host = {
    sessionController: controller,
    get(name) {
      if (name === 'workspaceChanges') return controller.workspaceChanges
      if (name === 'workspaceRegistry') return controller.workspaceRegistry
      if (name === 'tools') return tools === false ? undefined : controller.tools
      if (name === 'fileUploads') return undefined
      if (name === 'llm') return undefined
      return undefined
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on() { return () => {} },
    // Cordis timer service shape (host.interval / host.setInterval return a disposer and are
    // auto-cleared on unload). Raw setInterval fallbacks still work under real timing.
    setInterval(callback, ms) { return disposerFor(registerInterval(callback, ms, 'host.setInterval')) },
  }
  // host.interval fault-injection modes for the 0.8.1 timer fallback hotfix. The plugin must probe
  // host.interval defensively (getter may throw, call may throw before/after partially registering,
  // or the return value may be an incompatible "disposer"). "Leaked" entries stay in timerEntries so
  // tests can invoke the callback later and prove it is inert (no duplicate tick/event).
  const intervalImpls = {
    normal: (callback, ms) => disposerFor(registerInterval(callback, ms, 'host.interval')),
    'throw-before': () => { throw new Error('mock host.interval threw before registering a callback') },
    'throw-after-register': (callback, ms) => {
      registerInterval(callback, ms, 'host.interval') // partial registration leak: no disposer returned
      throw new Error('mock host.interval threw after registering a callback')
    },
    'undefined-return': (callback, ms) => { registerInterval(callback, ms, 'host.interval'); return undefined },
    'null-return': (callback, ms) => { registerInterval(callback, ms, 'host.interval'); return null },
    'number-return': (callback, ms) => { registerInterval(callback, ms, 'host.interval'); return 42 },
    'string-return': (callback, ms) => { registerInterval(callback, ms, 'host.interval'); return 'not-a-disposer' },
    'object-without-callable-dispose': (callback, ms) => { registerInterval(callback, ms, 'host.interval'); return { dispose: 'not-callable' } },
    'object-no-dispose': (callback, ms) => { registerInterval(callback, ms, 'host.interval'); return { id: 'mock-disposer-object' } },
    'object-with-dispose': (callback, ms) => {
      const entry = registerInterval(callback, ms, 'host.interval')
      const dispose = disposerFor(entry)
      return { dispose: () => dispose() }
    },
  }
  if (intervalMode === 'missing') {
    delete host.interval
  } else if (intervalMode === 'undefined-value') {
    Object.defineProperty(host, 'interval', { configurable: true, enumerable: true, get() { return undefined } })
  } else if (intervalMode === 'getter-throw') {
    // Mirrors the real Cordis 4 mixin accessor: reading host.interval without `timer` in the fiber
    // inject set throws before any native registration/call happens.
    Object.defineProperty(host, 'interval', {
      configurable: true,
      enumerable: true,
      get() { throw new Error('cannot get property "timer" without inject') },
    })
  } else {
    const impl = intervalImpls[intervalMode]
    if (typeof impl !== 'function') throw new Error(`unknown intervalMode: ${intervalMode}`)
    host.interval = impl
  }
  const ctx = {
    inject(_services, callback) { callback(host) },
    on() { return () => {} },
    interval(callback, ms) { return host.interval(callback, ms) },
    setInterval(callback, ms) { return host.setInterval(callback, ms) },
  }

  /** Manually fire every live timer callback once (deterministic tick hook; test-side only). */
  async function tick() {
    const results = []
    for (const entry of [...timerEntries]) {
      if (entry.cleared) continue
      results.push(entry.run())
    }
    await Promise.allSettled(results)
    return { ticked: results.length, pending: timerEntries.size }
  }

  function timerSnapshot() {
    return [...timerEntries].map((entry) => ({
      ms: entry.ms, source: entry.source, cleared: entry.cleared, fired: entry.fired, lastFiredAt: entry.lastFiredAt,
    }))
  }

  return { ctx, host, disposers, timers: timerEntries, tick, timerSnapshot }
}

export function baseBridgeConfig({ root, dataDir = null, heartbeat = undefined, ...rest } = {}) {
  return {
    ...(dataDir !== null ? { dataDir } : {}),
    artifactsEnabled: false,
    allowWorkspaceCreation: false,
    allowedWorkspaceRoots: root ? [root] : [],
    allowedOutputRoots: [],
    allowedInputRoots: [],
    ...(heartbeat !== undefined ? { heartbeat } : {}),
    ...rest,
  }
}

/**
 * Boot the real bridge plugin through its real `apply(ctx, config)` + loopback HTTP listener.
 * `root` defaults to the temp fixture root used for allowedWorkspaceRoots.
 */
/**
 * Test-side global setInterval/clearInterval spy for the 0.8.1 raw-setinterval heartbeat fallback.
 * The production plugin looks up globalThis.setInterval/clearInterval dynamically (no test-only
 * backdoor); the test installs this spy around the bridge's lifetime and restores the real globals
 * on dispose. `setIntervalThrows:true` simulates both native host.interval and raw setInterval failing.
 */
export function createRawTimerSpy({ setIntervalThrows = false } = {}) {
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  const entries = []
  const stats = { setIntervalCalls: 0, clearIntervalCalls: 0, unrefCalls: 0 }
  let nextId = 1
  let throwNext = setIntervalThrows === true
  let installed = false

  function makeHandle(entry) {
    return {
      __rawTimerSpy: true,
      id: entry.id,
      entry,
      unref() { stats.unrefCalls += 1; entry.unref = true; return this },
      ref() { return this },
      hasRef() { return false },
    }
  }
  const fakeSetInterval = (callback, ms) => {
    stats.setIntervalCalls += 1
    if (throwNext) {
      throwNext = false
      throw new Error('mock raw setInterval failure')
    }
    if (typeof callback !== 'function') throw new Error('raw interval callback must be a function')
    const entry = {
      id: nextId++,
      callback,
      ms: Math.max(1, Math.floor(Number(ms) || 1)),
      cleared: false, unref: false, fired: 0, lastPromise: undefined, handle: null,
    }
    entry.handle = makeHandle(entry)
    entry.run = () => {
      if (entry.cleared) return undefined
      entry.fired += 1
      try {
        const result = callback()
        entry.lastPromise = result
        return result
      } catch {
        return undefined
      }
    }
    entries.push(entry)
    return entry.handle
  }
  const fakeClearInterval = (handle) => {
    stats.clearIntervalCalls += 1
    const entry = handle !== null && typeof handle === 'object' && handle.__rawTimerSpy === true
      ? handle.entry
      : entries.find((item) => item.handle === handle)
    if (entry !== undefined && entry !== null) entry.cleared = true
  }

  return {
    entries,
    stats,
    get installed() { return installed },
    get pendingThrows() { return throwNext },
    set throwNext(value) { throwNext = value === true },
    install() {
      if (installed) return
      globalThis.setInterval = fakeSetInterval
      globalThis.clearInterval = fakeClearInterval
      installed = true
    },
    restore() {
      if (!installed) return
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
      installed = false
    },
    snapshot() {
      return entries.map((entry) => ({ id: entry.id, ms: entry.ms, cleared: entry.cleared, unref: entry.unref, fired: entry.fired }))
    },
    live() { return entries.filter((entry) => !entry.cleared) },
    /** Fire every live raw callback once; awaits returned promises by default (tickBridge-style). */
    async tick({ awaitResult = true } = {}) {
      const targets = entries.filter((entry) => !entry.cleared)
      const results = targets.map((entry) => entry.run())
      if (awaitResult) await Promise.allSettled(results)
      return { ticked: targets.length, pending: entries.filter((entry) => !entry.cleared).length }
    },
  }
}

export async function startBridge({ plugin, dataDir, controller, config = {}, root = null, preflight = true, label = undefined, timers = 'manual', intervalMode = 'normal', rawTimers = false }) {
  if (preflight !== false) writeAclPreflight(dataDir, plugin, label)
  const { ctx, disposers, tick, timerSnapshot, timers: timerEntries } = makeBridgeHost(controller, { timers, intervalMode })
  const cfg = baseBridgeConfig({ root, dataDir, ...config })
  const rawTimerSpy = rawTimers === false || rawTimers === null || rawTimers === undefined
    ? null
    : createRawTimerSpy(typeof rawTimers === 'object' ? rawTimers : {})
  if (rawTimerSpy !== null) rawTimerSpy.install()
  try {
    plugin.apply(ctx, cfg)
    const endpointFile = join(dataDir, 'endpoint.json')
    const deadline = Date.now() + 8000
    while (!existsSync(endpointFile) && Date.now() < deadline) await sleep(20)
    if (!existsSync(endpointFile)) throw new Error('bridge did not write endpoint.json (start failed; check preflight/config)')
    const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'))
    const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
    const bridge = {
      endpoint,
      token,
      controller,
      tick,
      timers: timerEntries,
      timerSnapshot,
      rawTimerSpy,
      raw(action, payload = {}, { timeoutMs = 15_000 } = {}) {
        return httpPost({ port: endpoint.port, token, action, payload, timeoutMs })
      },
      async call(action, payload = {}, { timeoutMs = 15_000 } = {}) {
        const response = await httpPost({ port: endpoint.port, token, action, payload, timeoutMs })
        return { ...response, json: response.envelope?.ok === true ? response.envelope.value : response.envelope }
      },
      async dispose() {
        try {
          for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* ignore */ } }
          const removalDeadline = Date.now() + 3000
          while (existsSync(endpointFile) && Date.now() < removalDeadline) await sleep(10)
        } finally {
          if (rawTimerSpy !== null) rawTimerSpy.restore()
        }
      },
    }
    return bridge
  } catch (error) {
    if (rawTimerSpy !== null) rawTimerSpy.restore()
    throw error
  }
}

/** POST /v1/<action> on the loopback bridge. Never resolves without a bounded timeout. */
export function httpPost({ port, token, action, payload = {}, timeoutMs = 15_000 }) {
  const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8')
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      fn(value)
    }
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: `/v1/${action}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        authorization: `Bearer ${token}`,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let envelope
        try { envelope = JSON.parse(text) } catch { envelope = undefined }
        finish(resolvePromise, {
          action,
          status: res.statusCode,
          text,
          envelope,
          value: envelope?.ok === true ? envelope.value : undefined,
          error: envelope?.ok === false ? envelope.error : undefined,
        })
      })
    })
    timer = setTimeout(() => {
      try { req.destroy() } catch { /* ignore */ }
      const error = new Error(`POST /v1/${action} timed out after ${timeoutMs}ms`)
      error.name = 'TimeoutError'
      finish(rejectPromise, error)
    }, timeoutMs)
    req.on('error', (error) => finish(rejectPromise, error))
    req.end(body)
  })
}

/** Build the `exec` object the native message_dot tool receives inside a bridge-authorized turn. */
export function toolExecFor(controller, sessionId) {
  return {
    agent: {
      id: sessionId,
      session: {
        id: sessionId,
        sessionId,
        snapshotEvents: () => controller.eventsFor(sessionId),
      },
    },
  }
}

/** Invoke the real registered `message_dot` tool against the fake session's durable events. */
export async function callMessageTool(controller, sessionId, args) {
  const tool = controller.tools.get('message_dot')
  if (tool === undefined) throw new Error('message_dot tool is not registered on the fake tools service')
  return await tool.execute(args, toolExecFor(controller, sessionId))
}

/**
 * Loopback HTTP receiver used to prove the optional message forwarder is active for ordinary
 * message_dot events and never receives heartbeat events (local-only contract).
 */
export async function startLoopbackReceiver() {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let json
      try { json = JSON.parse(text) } catch { json = undefined }
      requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, text, json, at: Date.now() })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(0, '127.0.0.1', () => resolvePromise())
  })
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}/events`,
    requests,
    async close() {
      try { server.closeAllConnections?.() } catch { /* ignore */ }
      await new Promise((resolvePromise) => server.close(() => resolvePromise()))
    },
  }
}
