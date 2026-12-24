/**
 * Shared in-memory fake native controller + loopback bridge harness for the 0.8
 * create-uncertain reconciliation suite (test/create-reconciliation-selftest.mjs).
 *
 * Models only the native surface the create flow touches, following the read-only native evidence
 * (A task-9 report) and the frozen 0.8 create contract:
 *   - sessionController.create({workspaceId?|cwd?, sessionId?, agentPreset?}) honoring an explicit
 *     sessionId (dedupes same-ID calls in memory, like native ensureSession);
 *   - sessionController.list() -> items with updatedAt (NO createdAt), cwd, title projection, origin;
 *   - sessionController.inspect(id) -> {meta: header, events}; unknown id throws plain
 *     ApiSessionNotFound `session "<id>" not found` (no .code);
 *   - sessionController.rename({sessionId,title}) -> {title: normalized, seq} + session/title event;
 *   - resolveAgent + agents.selectForNextRequest -> model/selection event (pending selection);
 *   - workspaceRegistry: create/get/list/resolveByPath + entity.attachSession/sessionIds;
 *   - archivedSessionIds getter, archive/unarchive.
 *
 * Fault injection: create delayed beyond timeout / throw-after-create (plain, with RemoteError
 * details.sessionId, or random-id ignore) / throw-before-create (gateway/bad-request,
 * workspace/not-found) / different returned id / no sessionId / two-new-candidate ambiguity;
 * rename throw/normalize; workspace.create throw; attachSession throw; list/inspect timeout/throw/
 * not-found; select throw/timeout/noop (readback mismatch); resolveAgent error.
 *
 * No live host, real sessions, network, credentials, or install; fixtures live in a temp dir
 * created by the test. Ticks/limits are deterministic: no real 30s/15s waits are used (tests pass
 * short createTimeoutMs/modelSelectTimeoutMs from the frozen 250..30000 clamp).
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import {
  sleep, waitFor, writeAclPreflight, startBridge, makeId, cloneJson, httpPost, domTimeoutError, abortError,
} from './heartbeat-fake.mjs'

export { sleep, waitFor, writeAclPreflight, startBridge, makeId, cloneJson, httpPost }

const STUB_TITLE_MAX_BYTES = 80

function nativeNotFound(sessionId) {
  const error = new Error(`session "${sessionId}" not found`)
  error.name = 'ApiSessionNotFound'
  return error
}

function remoteError(code, message, details) {
  const error = new Error(message ?? `native remote error ${code}`)
  error.name = 'RemoteError'
  error.code = code
  error.isDSHRemoteError = true
  error.details = details ?? {}
  return error
}

function truncateTitle(title) {
  const text = String(title ?? '').trim()
  if (Buffer.byteLength(text, 'utf8') <= STUB_TITLE_MAX_BYTES) return text
  let out = ''
  for (const char of text) {
    if (Buffer.byteLength(out + char, 'utf8') > STUB_TITLE_MAX_BYTES) break
    out += char
  }
  return out
}

export function createCreateFake() {
  const sessions = new Map()
  const workspaces = new Map()
  const archived = []
  const archiveCalls = []
  const unarchiveCalls = []

  const counters = {
    create: 0, list: 0, inspect: 0, rename: 0, prompt: 0, cancel: 0, resolveAgent: 0,
    select: 0, workspaceCreate: 0, attach: 0, archivedRead: 0, modelCatalog: 0,
    // Concurrent-create test hooks: how many native create calls are currently suspended inside the fake.
    createInFlight: 0, createInFlightMax: 0,
  }
  const calls = { create: [], list: [], inspect: [], rename: [], prompt: [], cancel: [], resolveAgent: [], select: [], workspaceCreate: [], attach: [] }
  const faults = {
    create: null,
    createQueue: [],
    rename: null,
    workspaceCreate: null,
    attach: null,
    list: null,
    inspect: null,
    select: null,
    resolveAgent: null,
    archivedRead: null,
    modelCatalog: null,
  }
  let wsSeq = 0

  function consumeFault(kind, sessionId = null) {
    // Per-call FIFO queue (used by concurrent-create tests): the Nth native create call gets the
    // Nth queued fault. Entries may carry `times` like single faults.
    if (kind === 'create' && Array.isArray(faults.createQueue) && faults.createQueue.length > 0) {
      const entry = faults.createQueue.shift()
      const remaining = Number.isFinite(entry.options?.times) ? entry.options.times : 1
      if (remaining > 1) faults.createQueue.unshift({ mode: entry.mode, options: { ...entry.options, times: remaining - 1 } })
      return { mode: entry.mode, ...(entry.options ?? {}), remaining }
    }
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
    if (fault.mode === 'timeout') return domTimeoutError()
    if (fault.mode === 'abort') return abortError()
    if (fault.mode === 'throw') {
      const error = new Error(fault.message ?? 'synthetic native failure')
      error.name = fault.name ?? 'Error'
      if (fault.code !== undefined) error.code = fault.code
      if (fault.details !== undefined) error.details = fault.details
      return error
    }
    return null
  }

  function requireSession(sessionId) {
    const session = sessions.get(sessionId)
    if (session === undefined) throw nativeNotFound(sessionId)
    return session
  }

  function headerFor(session) {
    return {
      version: 4,
      id: session.sessionId,
      // `sessionId` alias kept for baseline fake compatibility; native header carries `id`.
      sessionId: session.sessionId,
      createdAt: session.createdAt,
      cwd: session.cwd,
      isSeeded: session.isSeeded === true,
      ...(session.origin === 'subagent' ? { origin: 'subagent' } : {}),
      ...(session.parentSessionId !== null ? { parentSession: session.parentSessionId } : {}),
      ...(session.agentPreset !== null ? { agentPreset: session.agentPreset } : {}),
    }
  }

  function listItemFor(session) {
    return {
      sessionId: session.sessionId,
      updatedAt: session.updatedAt,
      agentAvailable: true,
      running: session.running === true,
      blank: session.events.length === 0,
      cwd: session.cwd,
      ...(session.origin === 'subagent' ? { origin: 'subagent' } : {}),
      ...(session.parentSessionId !== null ? { parentSessionId: session.parentSessionId } : {}),
      projections: { values: { title: session.title } },
    }
  }

  function makeSession({ sessionId, cwd, title, createdAt, origin = null, parentSessionId = null, isSeeded = false, agentPreset = null }) {
    const id = sessionId ?? `session-${randomUUID()}`
    if (sessions.has(id)) return { session: sessions.get(id), existing: true }
    mkdirSync(cwd, { recursive: true })
    const realCwd = realpathSync(cwd)
    const session = {
      sessionId: id,
      title: title ?? `session-${id.slice(-8)}`,
      cwd: realCwd,
      createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
      updatedAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
      running: false,
      origin,
      parentSessionId,
      isSeeded: isSeeded === true,
      agentPreset,
      events: [],
      evSeq: 0,
      pendingModel: null,
      lastModel: null,
    }
    sessions.set(id, session)
    return { session, existing: false }
  }

  function push(session, type, data) {
    session.evSeq += 1
    const event = { seq: session.evSeq, type, data, time: Date.now() }
    session.events.push(event)
    session.updatedAt = Date.now()
    return event
  }

  function attachToWorkspace(workspace, sessionId) {
    if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.unshift(sessionId)
  }

  function addWorkspaceEntity({ id, path, title }) {
    const real = realpathSync(path)
    const workspace = {
      id: id ?? `workspace-create-${String(++wsSeq).padStart(4, '0')}`,
      path: real,
      title: title ?? `ws-${wsSeq}`,
      sessionIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    workspaces.set(workspace.id, workspace)
    return workspace
  }

  const workspaceRegistry = {
    list() { return [...workspaces.values()] },
    get(id) { return workspaces.get(id) },
    async resolveByPath(path) {
      let real
      try { real = realpathSync(path).toLowerCase() } catch { return undefined }
      for (const workspace of workspaces.values()) {
        if (workspace.path.toLowerCase() === real) return workspace
      }
      return undefined
    },
    async create(path, title) {
      counters.workspaceCreate += 1
      calls.workspaceCreate.push({ path, title: title ?? null, at: Date.now() })
      const fault = consumeFault('workspaceCreate')
      if (fault !== null) {
        if (fault.mode === 'timeout') throw domTimeoutError()
        if (fault.mode === 'throw') throw Object.assign(new Error(fault.message ?? 'mock workspace create failed'), { code: fault.code ?? 'MOCK_WORKSPACE_CREATE_FAILED' })
      }
      let real
      try { real = realpathSync(path) } catch { real = path }
      for (const workspace of workspaces.values()) {
        if (workspace.path.toLowerCase() === real.toLowerCase()) return workspace
      }
      const workspace = addWorkspaceEntity({ path: real, title: title ?? `ws-${wsSeq + 1}` })
      workspace.attachSession = (sessionId) => registryAttach(workspace, sessionId)
      return workspace
    },
    async archiveSession(sessionId, options = {}) {
      archiveCalls.push({ sessionId, stopActivity: options?.stopActivity === true, at: Date.now() })
      const session = sessions.get(sessionId)
      if (session === undefined) throw Object.assign(new Error('unknown session'), { name: 'WorkspaceUnknownSessionError', sessionId })
      if (session.running && options?.stopActivity !== true) throw Object.assign(new Error('session is active'), { name: 'WorkspaceActiveSessionError', sessionId, activity: [{ kind: 'turn' }] })
      if (!archived.includes(sessionId)) archived.push(sessionId)
    },
    async unarchiveSession(sessionId) {
      unarchiveCalls.push({ sessionId, at: Date.now() })
      const index = archived.indexOf(sessionId)
      if (index >= 0) archived.splice(index, 1)
    },
    get archivedSessionIds() {
      counters.archivedRead += 1
      const fault = faults.archivedRead
      if (fault !== null) {
        if (Number.isFinite(fault.remaining)) {
          fault.remaining -= 1
          if (fault.remaining <= 0) faults.archivedRead = null
        }
        throw Object.assign(new Error(fault.message ?? 'mock archivedSessionIds read failure'), { code: fault.code ?? 'MOCK_ARCHIVED_READ_FAILED' })
      }
      return [...archived]
    },
  }

  function registryAttach(workspace, sessionId) {
    counters.attach += 1
    calls.attach.push({ workspaceId: workspace.id, sessionId, at: Date.now() })
    const fault = consumeFault('attach')
    if (fault !== null) {
      if (fault.mode === 'timeout') throw domTimeoutError()
      if (fault.mode === 'throw') throw Object.assign(new Error(fault.message ?? 'mock attachSession failed'), { code: fault.code ?? 'MOCK_ATTACH_FAILED' })
    }
    const session = sessions.get(sessionId)
    if (session === undefined) throw nativeNotFound(sessionId)
    if (session.cwd.toLowerCase() !== workspace.path.toLowerCase()) throw Object.assign(new Error('attach cwd mismatch'), { code: 'session/conflict', isDSHRemoteError: true })
    attachToWorkspace(workspace, sessionId)
    return sessionId
  }

  // Ensure registry-created workspaces always expose attachSession (also works for seeded ones).
  function ensureAttach(workspace) {
    if (typeof workspace.attachSession !== 'function') workspace.attachSession = (sessionId) => registryAttach(workspace, sessionId)
    return workspace
  }

  const modelDefs = [
    { provider: 'mock-alpha', id: 'alpha-default', name: 'Alpha Default', efforts: ['off', 'high'], defaultEffort: 'high' },
    { provider: 'mock-alpha', id: 'alpha-fast', name: 'Alpha Fast', efforts: ['off', 'low'], defaultEffort: 'low' },
  ]
  const catalog = {
    default: { provider: 'mock-alpha', model: 'alpha-default', reasoningEffort: 'high' },
    groups: [{
      id: 'mock-alpha', name: 'Mock Alpha',
      models: modelDefs.map((def) => ({ id: def.id, name: def.name, reasoning: { efforts: def.efforts.map((id) => ({ id, name: id })), defaultEffort: def.defaultEffort } })),
    }],
    failures: [],
  }

  const controller = {
    sessions,
    workspaces,
    archived,
    archiveCalls,
    unarchiveCalls,
    counters,
    calls,
    faultState: faults,
    workspaceRegistry,
    workspaceChanges: { summary() { return undefined } },
    agents: {
      selectForNextRequest(agent, selection) {
        counters.select += 1
        const sessionId = agent?.id ?? agent?.session?.id ?? null
        calls.select.push({ sessionId, selection: { ...selection }, at: Date.now() })
        const fault = consumeFault('select')
        const session = sessionId !== null ? sessions.get(sessionId) : undefined
        if (fault !== null) {
          if (fault.mode === 'throw') throw Object.assign(new Error(fault.message ?? 'mock selectForNextRequest failure'), { code: fault.code ?? 'SELECT_FAILED' })
          if (fault.mode === 'timeout') throw domTimeoutError()
          if (fault.mode === 'noop') return // accepted but no model/selection event -> readback mismatch
          if (fault.mode === 'wrong') {
            if (session !== undefined) push(session, 'model/selection', { provider: selection.provider, model: selection.model === 'alpha-fast' ? 'alpha-default' : 'alpha-fast', reasoningEffort: 'off' })
            return
          }
        }
        if (session !== undefined) {
          const data = { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}) }
          session.pendingModel = { ...data }
          push(session, 'model/selection', data)
        }
      },
    },
    async modelCatalog() {
      counters.modelCatalog += 1
      const fault = consumeFault('modelCatalog')
      if (fault !== null) {
        const error = faultError(fault)
        if (error !== null) throw error
      }
      return cloneJson(catalog)
    },
    async resolveAgent(sessionId) {
      counters.resolveAgent += 1
      calls.resolveAgent.push({ sessionId, at: Date.now() })
      const fault = consumeFault('resolveAgent')
      if (fault !== null) {
        if (fault.mode === 'error') return { error: { code: fault.code ?? 'session/not-found', message: 'mock not found' } }
        const error = faultError(fault)
        if (error !== null) throw error
      }
      const session = requireSession(sessionId)
      return {
        id: session.sessionId,
        session: { id: session.sessionId, sessionId: session.sessionId, header: headerFor(session), snapshotEvents: () => cloneJson(session.events) },
        status: session.running ? 'running' : 'idle',
        inbox: { 'next-turn': [], 'next-step': [] },
      }
    },

    // --- fixture setup -----------------------------------------------------------------------
    addWorkspace({ id, path, title, attach = true } = {}) {
      mkdirSync(path, { recursive: true })
      const workspace = ensureAttach(addWorkspaceEntity({ id, path, title }))
      return workspace
    },
    addSession({ id, cwd, title, createdAt, origin = null, parentSessionId = null, isSeeded = false, agentPreset = null, workspaceId = null } = {}) {
      mkdirSync(cwd, { recursive: true })
      const { session } = makeSession({ sessionId: id, cwd, title, createdAt, origin, parentSessionId, isSeeded, agentPreset })
      if (workspaceId !== null) {
        const workspace = workspaces.get(workspaceId)
        if (workspace !== undefined) attachToWorkspace(workspace, session.sessionId)
      }
      return session
    },
    setTitle(sessionId, title) {
      const session = requireSession(sessionId)
      session.title = title
      session.updatedAt = Date.now()
      push(session, 'session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      return session
    },
    forceArchive(sessionId) { if (!archived.includes(sessionId)) archived.push(sessionId) },
    unarchiveForce(sessionId) { const i = archived.indexOf(sessionId); if (i >= 0) archived.splice(i, 1) },
    removeSession(sessionId) {
      sessions.delete(sessionId)
      for (const workspace of workspaces.values()) {
        const index = workspace.sessionIds.indexOf(sessionId)
        if (index >= 0) workspace.sessionIds.splice(index, 1)
      }
    },
    setSessionCwd(sessionId, cwd) {
      const session = requireSession(sessionId)
      mkdirSync(cwd, { recursive: true })
      session.cwd = realpathSync(cwd)
      session.updatedAt = Date.now()
    },
    eventsFor(sessionId) { return cloneJson(requireSession(sessionId).events) },
    session(sessionId) { return requireSession(sessionId) },

    // --- fault injection ---------------------------------------------------------------------
    setCreateFault(mode, options = {}) { faults.create = { mode, remaining: options.times ?? 1, ...options } },
    /** FIFO per-call create faults, e.g. [{mode:'delay',delayMs:550},{mode:'delay',delayMs:120}]. */
    setCreateFaultQueue(queue = []) {
      faults.create = null
      faults.createQueue = queue.map((item) => ({ mode: item.mode, options: { ...item } }))
    },
    failList(mode = 'timeout', { times = 1, skip = 0 } = {}) { faults.list = { mode, remaining: times, skip } },
    failInspect(mode = 'timeout', { sessions: only = null, times = 1, skip = 0 } = {}) { faults.inspect = { mode, sessions: Array.isArray(only) ? [...only] : null, remaining: times, skip } },
    setRenameFault(mode, options = {}) { faults.rename = { mode, remaining: options.times ?? 1, ...options } },
    failWorkspaceCreate(mode = 'throw', { times = 1 } = {}) { faults.workspaceCreate = { mode, remaining: times } },
    failAttach(mode = 'throw', { times = 1 } = {}) { faults.attach = { mode, remaining: times } },
    setSelectFault(mode, { times = 1 } = {}) { faults.select = { mode, remaining: times } },
    setResolveAgentFault(mode, { times = 1, code } = {}) { faults.resolveAgent = { mode, remaining: times, ...(code !== undefined ? { code } : {}) } },
    failArchivedRead({ times = 1 } = {}) { faults.archivedRead = { remaining: times } },
    clearFaults() { for (const key of Object.keys(faults)) faults[key] = key === 'createQueue' ? [] : null },
    resetCounters() {
      for (const key of Object.keys(counters)) counters[key] = 0
      for (const key of Object.keys(calls)) calls[key].length = 0
    },
    resetCreateCalls() { counters.create = 0; calls.create.length = 0 },

    // --- native controller surface ------------------------------------------------------------
    async list() {
      counters.list += 1
      calls.list.push({ at: Date.now() })
      const fault = consumeFault('list')
      if (fault !== null) {
        const error = faultError(fault)
        if (error !== null) throw error
      }
      return { items: [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(listItemFor) }
    },

    async inspect(sessionId, _signal) {
      counters.inspect += 1
      calls.inspect.push({ sessionId, at: Date.now() })
      const fault = consumeFault('inspect', sessionId)
      if (fault !== null) {
        if (fault.mode === 'not_found') throw nativeNotFound(sessionId)
        if (fault.mode === 'invalid') return { meta: null, events: null }
        const error = faultError(fault)
        if (error !== null) throw error
      }
      const session = sessions.get(sessionId)
      if (session === undefined) throw nativeNotFound(sessionId)
      return { meta: headerFor(session), inheritedEventCount: 0, events: cloneJson(session.events) }
    },

    async create(args = {}) {
      counters.create += 1
      counters.createInFlight += 1
      if (counters.createInFlight > counters.createInFlightMax) counters.createInFlightMax = counters.createInFlight
      try {
      const call = {
        at: Date.now(),
        sessionId: typeof args.sessionId === 'string' ? args.sessionId : null,
        cwd: typeof args.cwd === 'string' ? args.cwd : null,
        workspaceId: typeof args.workspaceId === 'string' ? args.workspaceId : null,
        agentPreset: typeof args.agentPreset === 'string' ? args.agentPreset : null,
        outcome: 'pending',
      }
      calls.create.push(call)
      const fault = consumeFault('create')
      const mode = fault?.mode ?? 'normal'
      const explicit = typeof args.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : null
      const workspace = typeof args.workspaceId === 'string' ? workspaces.get(args.workspaceId) : undefined
      const baseCwd = typeof args.cwd === 'string' ? args.cwd : (workspace?.path ?? null)
      const preset = typeof args.agentPreset === 'string' ? args.agentPreset : null

      const createNormalSession = (sessionId, { attach = true } = {}) => {
        if (baseCwd === null) throw Object.assign(new Error('create requires cwd or workspaceId'), { code: 'gateway/bad-request', isDSHRemoteError: true })
        const title = workspace !== undefined ? workspace.title : undefined
        const { session, existing } = makeSession({ sessionId, cwd: baseCwd, title, agentPreset: preset })
        if (attach && workspace !== undefined) attachToWorkspace(workspace, session.sessionId)
        return { session, existing }
      }

      if (mode === 'throw_before') {
        call.outcome = 'threw_before_create'
        const error = new Error(fault.message ?? `mock native pre-create rejection ${fault.code ?? 'gateway/bad-request'}`)
        error.name = 'RemoteError'
        error.code = fault.code ?? 'gateway/bad-request'
        error.isDSHRemoteError = true
        error.details = fault.details ?? {}
        throw error
      }
      if (mode === 'delay') {
        await sleep(Math.max(0, Number(fault.delayMs ?? 400)))
      }
      if (mode === 'delay_throw') {
        // Stays in flight past the bridge's create timeout, then fails WITHOUT creating a session
        // (models a native create that never materializes its explicit intended id).
        await sleep(Math.max(0, Number(fault.delayMs ?? 400)))
        call.outcome = 'threw_after_delay'
        const error = new Error(fault.message ?? 'mock native create failed after delay without creating a session')
        error.name = fault.errorName ?? 'Error'
        throw error
      }
      if (mode === 'throw_no_create') {
        call.outcome = 'threw_without_session'
        const error = new Error(fault.message ?? 'mock native create failed before session creation')
        error.name = fault.errorName ?? 'Error'
        if (fault.errorCode !== undefined) error.code = fault.errorCode
        if (fault.details !== undefined) error.details = fault.details
        throw error
      }
      if (mode === 'different_id') {
        const actual = typeof fault.actualSessionId === 'string' && fault.actualSessionId !== '' ? fault.actualSessionId : `session-other-${randomUUID()}`
        const { session } = createNormalSession(actual)
        call.outcome = 'returned_different_id'
        call.returnedSessionId = session.sessionId
        return { sessionId: session.sessionId, ...(preset !== null ? { agentPreset: preset } : {}) }
      }
      if (mode === 'ignore_explicit_id' || mode === 'ignore_id_then_throw' || mode === 'create_many_then_throw') {
        const count = mode === 'create_many_then_throw' ? Math.max(2, Number(fault.count ?? 2)) : 1
        const created = []
        for (let i = 0; i < count; i += 1) created.push(createNormalSession(null).session)
        call.outcome = mode
        call.createdSessionIds = created.map((session) => session.sessionId)
        if (mode === 'ignore_explicit_id') return { sessionId: created[0].sessionId, ...(preset !== null ? { agentPreset: preset } : {}) }
        const error = new Error(fault.message ?? 'mock native create failed after creating session(s)')
        error.name = fault.errorName ?? 'Error'
        if (fault.errorCode !== undefined) error.code = fault.errorCode
        throw error
      }
      if (mode === 'throw_after_details') {
        // Native creates the session, then workspace attach fails: RemoteError session/workspace-attach-failed
        // with details {sessionId, workspaceId}; the session is NOT attached.
        const { session } = createNormalSession(explicit, { attach: false })
        call.outcome = 'threw_after_create_details'
        call.returnedSessionId = session.sessionId
        throw remoteError('session/workspace-attach-failed', 'mock workspace attach failed after session creation', {
          sessionId: session.sessionId, workspaceId: workspace?.id ?? args.workspaceId ?? null,
        })
      }
      if (mode === 'throw_after' || mode === 'delay_throw_after') {
        if (mode === 'delay_throw_after') await sleep(Math.max(0, Number(fault.delayMs ?? 100)))
        const { session } = createNormalSession(explicit)
        call.outcome = 'threw_after_create'
        call.returnedSessionId = session.sessionId
        const error = new Error(fault.message ?? 'mock native create failed after creating the session')
        error.name = fault.errorName ?? 'Error'
        if (fault.errorCode !== undefined) error.code = fault.errorCode
        if (fault.details !== undefined) error.details = fault.details
        throw error
      }
      if (mode === 'no_session_id') {
        const { session } = createNormalSession(explicit ?? null)
        call.outcome = 'returned_no_session_id'
        call.returnedSessionId = session.sessionId
        return {}
      }
      // normal (and delayed-normal): explicit sessionId is honored; same-ID calls are idempotent.
      const { session, existing } = createNormalSession(explicit)
      call.outcome = existing ? 'existing_idempotent' : 'created'
      call.returnedSessionId = session.sessionId
      return { sessionId: session.sessionId, ...(preset !== null ? { agentPreset: preset } : {}) }
      } finally {
        counters.createInFlight -= 1
      }
    },

    async rename(request = {}) {
      counters.rename += 1
      const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
      const requestedTitle = typeof request.title === 'string' ? request.title : ''
      calls.rename.push({ sessionId, requestedTitle, at: Date.now() })
      const session = requireSession(sessionId)
      const fault = consumeFault('rename')
      if (fault !== null) {
        if (fault.mode === 'timeout') throw domTimeoutError()
        if (fault.mode === 'throw') throw Object.assign(new Error(fault.message ?? 'mock native rename failed'), { code: fault.code ?? 'MOCK_RENAME_FAILED' })
        if (fault.mode === 'throw_after_apply') {
          session.title = truncateTitle(requestedTitle)
          session.updatedAt = Date.now()
          push(session, 'session/title', { title: session.title, messageSeqs: [], source: { kind: 'user' } })
          throw Object.assign(new Error('mock native rename failed after applying title'), { code: 'MOCK_RENAME_FAILED_AFTER' })
        }
      }
      const normalized = fault !== null && fault.mode === 'normalize' && typeof fault.effectiveTitle === 'string'
        ? truncateTitle(fault.effectiveTitle)
        : truncateTitle(requestedTitle)
      session.title = normalized
      session.updatedAt = Date.now()
      const seq = push(session, 'session/title', { title: normalized, messageSeqs: [], source: { kind: 'user' } }).seq
      return { title: normalized, seq }
    },

    async prompt(request = {}) {
      counters.prompt += 1
      calls.prompt.push({ sessionId: request.sessionId ?? null, requestId: request.requestId ?? null, mode: request.mode ?? null, at: Date.now() })
      // Create/reconcile flows must never auto-send; if this is ever called unexpectedly the counter
      // assertion in the test fails. Accept minimally so the bridge does not hang.
      return { accepted: true }
    },

    async cancel(request = {}) {
      counters.cancel += 1
      calls.cancel.push({ sessionId: request.sessionId ?? null, at: Date.now() })
      const session = sessions.get(request.sessionId)
      if (session !== undefined) session.running = false
      return { accepted: true }
    },
  }

  return controller
}
