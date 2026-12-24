/**
 * In-memory mock of the native DSH session/workspace layer used by the 0.7 session-management
 * mock suite. It models ONLY the source-verified native archive surface (DSH 0.2.0-rc.2):
 *
 *   - `workspaceRegistry.archiveSession(sessionId, { stopActivity?: boolean })`  (Promise<void>)
 *   - `workspaceRegistry.unarchiveSession(sessionId)`                            (Promise<void>)
 *   - `workspaceRegistry.archivedSessionIds`  (getter, archive order)
 *   - `sessionController.list()` STILL returns archived sessions (native list does not filter;
 *     archived visibility is layered on top from `archivedSessionIds`).
 *   - `sessionController.inspect()` returns the durable header (origin/parentSession included).
 *
 * There is NO native session-delete API. This fake deliberately exposes no delete/remove/destroy
 * method for sessions or session files, and the registry's only delete-shaped method is the
 * workspace-registration `deleteWorkspaceRegistration` (named so no test/bridge can mistake it for
 * session deletion, and never called by the bridge).
 *
 * Nothing here is a live host: no real DSH process, no real sessions, no network, no credentials.
 * Fixtures are synthetic and created by the test in a fresh temp root. The fake fails closed and
 * records every native call so tests can prove exactly which native methods were touched, that
 * `stopActivity` is never requested, that active work is never stopped, and that a delete refusal
 * performs zero native/filesystem work.
 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)) }

function nativeError(name, message, fields = {}) {
  const error = new Error(message)
  error.name = name
  Object.assign(error, fields)
  return error
}

/** Synthetic native session header (title/cwd/origin), mirroring the durable header fields. */
function headerFor(session) {
  const header = { id: session.sessionId, sessionId: session.sessionId, title: session.title, cwd: session.cwd }
  if (session.origin === 'subagent') {
    header.origin = 'subagent'
    if (session.parentSessionId !== null) header.parentSession = session.parentSessionId
  }
  return header
}

function listItemFor(session) {
  return {
    sessionId: session.sessionId,
    title: session.title,
    running: session.running,
    updatedAt: session.updatedAt,
    cwd: session.cwd,
    blank: session.blank,
    // Native sessionController.list() surfaces origin/parentSessionId for subagent-created sessions.
    ...(session.origin === 'subagent' ? { origin: 'subagent' } : {}),
    ...(session.parentSessionId === null ? {} : { parentSessionId: session.parentSessionId }),
  }
}

export function createSessionMgmtFake(options = {}) {
  const withArchive = options.withArchive !== false
  const sessions = new Map()
  const archives = []
  const pinned = []
  const archiveCalls = []
  const unarchiveCalls = []
  const stopActivityCalls = []
  const cancelCalls = []
  const promptCalls = []
  const createCalls = []
  const renameCalls = []
  const inspectCalls = []
  const listCalls = []
  const archivedReads = []
  const faults = {
    archive: null, // null | { mode: 'before' | 'after', error? }
    unarchive: null, // null | { mode: 'before' | 'after', error? }
    archivedRead: null, // null | { error? } — throws on the next archivedSessionIds read
    archivedReadAfterArchive: null, // null | { error? } — arms archivedRead when the next native archive/unarchive write succeeds
    list: null,
  }
  let seq = 0
  let archiveGate = null
  let archiveEntered = null
  let deletedAnything = 0

  function requireSession(sessionId) {
    const session = sessions.get(sessionId)
    if (session === undefined) {
      throw nativeError('SessionNotFoundError', `no live session has id '${sessionId}'`, {
        sessionId,
        code: 'session/not-found',
      })
    }
    return session
  }

  function activityOf(session) {
    const activity = []
    if (session.running) activity.push({ kind: 'turn' })
    for (const item of session.activity) activity.push(item)
    return activity
  }

  function consumeFault(kind) {
    const fault = faults[kind]
    if (fault === null || fault === undefined) return null
    faults[kind] = null
    return fault
  }

  function throwNativeFault(fault) {
    const error = new Error(fault?.error?.message ?? 'synthetic native failure')
    error.name = fault?.error?.name ?? 'Error'
    error.code = fault?.error?.code ?? 'EIO'
    throw error
  }

  function seed(spec) {
    const sessionId = String(spec.sessionId ?? `session-sm-${String(++seq).padStart(4, '0')}`)
    if (sessions.has(sessionId)) throw new Error(`duplicate synthetic session ${sessionId}`)
    const cwdRaw = typeof spec.cwd === 'string' && spec.cwd !== '' ? spec.cwd : process.cwd()
    mkdirSync(cwdRaw, { recursive: true })
    const session = {
      sessionId,
      title: String(spec.title ?? `sm-title-${sessionId}`),
      cwd: realpathSync(cwdRaw),
      running: spec.running === true,
      blank: spec.blank === true,
      activity: Array.isArray(spec.activity) ? spec.activity.map((item) => ({ ...item })) : [],
      origin: spec.origin === 'subagent' ? 'subagent' : null,
      parentSessionId: typeof spec.parentSessionId === 'string' ? spec.parentSessionId : null,
      updatedAt: Number.isFinite(spec.updatedAt) ? spec.updatedAt : Date.UTC(2026, 0, 1) + (sessions.size + 1) * 1000,
      events: Array.isArray(spec.events) ? spec.events.map((event) => ({ ...event })) : [],
    }
    sessions.set(sessionId, session)
    return session
  }

  /** Seed the native archive set directly (simulates sessions archived before the bridge started). */
  function seedArchived(ids) {
    for (const id of ids) {
      if (!archives.includes(id)) archives.push(id)
    }
  }

  function setRunning(sessionId, running) {
    requireSession(sessionId).running = running === true
  }

  function setActivity(sessionId, kinds) {
    const session = requireSession(sessionId)
    session.activity = kinds.map((kind) => {
      if (typeof kind === 'string') {
        if (kind === 'job' || kind === 'schedule') return { kind, items: [{ id: `synthetic-${kind}-1`, label: 'synthetic internal label' }] }
        return { kind }
      }
      return { ...kind }
    })
  }

  /** Hold the next native archiveSession call until the returned gate is released (for in-flight dedupe). */
  function holdNextArchive() {
    let release
    let enteredResolve
    const entered = new Promise((resolvePromise) => { enteredResolve = resolvePromise })
    const promise = new Promise((resolvePromise) => { release = resolvePromise })
    archiveGate = { promise, release, enteredResolve }
    archiveEntered = entered
    return {
      entered,
      release() {
        archiveGate = null
        release()
      },
    }
  }

  function registryArchiveSession(sessionId, archiveOptions = {}) {
    return (async () => {
      const call = {
        sessionId,
        stopActivity: archiveOptions.stopActivity === true,
        at: Date.now(),
        outcome: 'pending',
      }
      archiveCalls.push(call)
      if (archiveGate !== null) {
        const gate = archiveGate
        gate.enteredResolve()
        await gate.promise
      }
      const session = sessions.get(sessionId)
      if (archives.includes(sessionId)) {
        call.outcome = 'already-archived'
        return
      }
      if (session === undefined) {
        call.outcome = 'unknown'
        throw nativeError('WorkspaceUnknownSessionError', `cannot archive session '${sessionId}': live sessions and session persistence hold no such session`, {
          sessionId,
        })
      }
      if (archiveOptions.stopActivity !== true) {
        const activity = activityOf(session)
        if (activity.length > 0) {
          call.outcome = 'active-refused'
          call.activity = activity
          throw nativeError('WorkspaceActiveSessionError', `cannot archive session '${sessionId}': the session is active (${activity.map((entry) => entry.kind).join(', ')})`, {
            sessionId,
            activity,
          })
        }
      }
      const fault = consumeFault('archive')
      if (fault !== null && fault.mode === 'before') {
        call.outcome = 'native-error-before-write'
        throwNativeFault(fault)
      }
      archives.push(sessionId)
      const pinnedAt = pinned.indexOf(sessionId)
      if (pinnedAt >= 0) pinned.splice(pinnedAt, 1)
      call.outcome = 'archived'
      if (faults.archivedReadAfterArchive !== null) {
        faults.archivedRead = faults.archivedReadAfterArchive
        faults.archivedReadAfterArchive = null
      }
      if (archiveOptions.stopActivity === true) {
        stopActivityCalls.push({ sessionId, at: Date.now() })
        if (session.running) {
          session.running = false
          session.activity = []
        }
      }
      if (fault !== null) {
        call.outcome = 'native-error-after-write'
        throwNativeFault(fault)
      }
    })()
  }

  function registryUnarchiveSession(sessionId) {
    return (async () => {
      const call = { sessionId, at: Date.now(), outcome: 'pending' }
      unarchiveCalls.push(call)
      const at = archives.indexOf(sessionId)
      if (at < 0) {
        call.outcome = 'no-op'
        return
      }
      const fault = consumeFault('unarchive')
      if (fault !== null && fault.mode === 'before') {
        call.outcome = 'native-error-before-write'
        throwNativeFault(fault)
      }
      archives.splice(at, 1)
      call.outcome = 'unarchived'
      if (faults.archivedReadAfterArchive !== null) {
        faults.archivedRead = faults.archivedReadAfterArchive
        faults.archivedReadAfterArchive = null
      }
      if (fault !== null) {
        call.outcome = 'native-error-after-write'
        throwNativeFault(fault)
      }
    })()
  }

  function makeRegistry() {
    const registry = {
      list() { return [] },
      get() { return undefined },
      async create(path, title) { return { id: `workspace-sm-${randomUUID().slice(0, 8)}`, path, title: title ?? 'synthetic workspace' } },
      async resolveByPath() { return undefined },
      // Workspace registration deletion only; never session deletion and never called by the bridge.
      async deleteWorkspaceRegistration() { deletedAnything += 1; return false },
    }
    if (withArchive) {
      Object.defineProperty(registry, 'archivedSessionIds', {
        enumerable: true,
        configurable: true,
        get() {
          const fault = consumeFault('archivedRead')
          if (fault !== null) throwNativeFault(fault)
          archivedReads.push({ at: Date.now(), size: archives.length })
          return [...archives]
        },
      })
      registry.archiveSession = registryArchiveSession
      registry.unarchiveSession = registryUnarchiveSession
    }
    return registry
  }

  const workspaceRegistry = makeRegistry()
  const workspaceChanges = { summary() { return undefined } }

  function archiveSnapshot() {
    return {
      archivedSessionIds: [...archives],
      pinnedSessionIds: [...pinned],
      archiveCalls: archiveCalls.map((call) => ({ ...call })),
      unarchiveCalls: unarchiveCalls.map((call) => ({ ...call })),
      stopActivityCalls: stopActivityCalls.map((call) => ({ ...call })),
      cancelCalls: cancelCalls.map((call) => ({ ...call })),
      promptCalls: promptCalls.length,
      createCalls: createCalls.length,
      renameCalls: renameCalls.length,
      deletedAnything,
    }
  }

  /** Call counts / state used by assertions; never exposes anything outside this in-memory fake. */
  const controller = {
    sessions,
    archiveCalls,
    unarchiveCalls,
    stopActivityCalls,
    cancelCalls,
    promptCalls,
    createCalls,
    renameCalls,
    inspectCalls,
    listCalls,
    archivedReads,
    faults,
    workspaceRegistry,
    workspaceChanges,
    seed,
    seedArchived,
    setRunning,
    setActivity,
    holdNextArchive,
    archiveSnapshot,
    get archivedSessionIds() { return [...archives] },
    get deletedAnything() { return deletedAnything },
    get stopActivityCount() { return stopActivityCalls.length },
    async list() {
      listCalls.push({ at: Date.now() })
      if (faults.list !== null) {
        const fault = faults.list
        faults.list = null
        throwNativeFault(fault)
      }
      return { items: [...sessions.values()].map(listItemFor) }
    },
    async inspect(sessionId, _signal) {
      inspectCalls.push({ sessionId, at: Date.now() })
      const session = requireSession(sessionId)
      return {
        meta: headerFor(session),
        inheritedEventCount: 0,
        events: session.events.map((event) => ({ ...event })),
      }
    },
    async prompt(request) {
      promptCalls.push({ sessionId: request?.sessionId, requestId: request?.requestId, at: Date.now() })
      return { accepted: true }
    },
    async cancel(request) {
      cancelCalls.push({ sessionId: request?.sessionId, at: Date.now() })
      const session = sessions.get(request?.sessionId)
      if (session !== undefined && session.running) {
        session.running = false
        session.activity = []
      }
      return { accepted: true }
    },
    async resolveAgent(sessionId) {
      const session = requireSession(sessionId)
      return {
        id: session.sessionId,
        session: { id: session.sessionId, header: headerFor(session), snapshotEvents: () => session.events.map((event) => ({ ...event })) },
        status: session.running ? 'running' : 'idle',
        inbox: { 'next-turn': [], 'next-step': [] },
      }
    },
    async rename(request) {
      renameCalls.push({ sessionId: request?.sessionId, at: Date.now() })
      const session = requireSession(request?.sessionId)
      const title = String(request?.title ?? '').trim()
      if (title === '') throw new Error('empty title')
      session.title = title
      return { accepted: true, title }
    },
    async create(args) {
      createCalls.push({ args, at: Date.now() })
      const created = seed({ sessionId: `session-sm-created-${String(++seq).padStart(4, '0')}`, cwd: args?.cwd, title: 'synthetic created session' })
      return { sessionId: created.sessionId, agentPreset: args?.agentPreset ?? null }
    },
    // The message tool / typed-input / model services are intentionally absent: this suite only
    // exercises session management, so the bridge starts without them (no extra capability paths).
    get(name) {
      if (name === 'workspaceRegistry') return workspaceRegistry
      if (name === 'workspaceChanges') return workspaceChanges
      return undefined
    },
  }

  return controller
}

/**
 * Minimal Cordis-shaped host/ctx for `apply(ctx, config)`. Only sessionController and the
 * workspace services exist; there is no tools/llm/fileUploads service and no event subscription.
 */
export function makeHost(controller, { tools = null } = {}) {
  const disposers = []
  const host = {
    sessionController: controller,
    get(name) {
      if (name === 'workspaceRegistry') return controller.workspaceRegistry
      if (name === 'workspaceChanges') return controller.workspaceChanges
      if (name === 'tools' && tools !== null) return tools
      return undefined
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on() { return () => {} },
  }
  const ctx = { inject(_services, callback) { callback(host) } }
  return { ctx, host, disposers }
}

/**
 * Write the Windows ACL preflight proof the bridge requires before it creates a token or listens.
 * Mirrors the shape written by scripts/install.ps1 (and by the other mock suites). No-op elsewhere.
 */
export function writeAclPreflight(dataDir, ownerSid, preflightFile = 'acl-preflight.json') {
  mkdirSync(dataDir, { recursive: true })
  if (process.platform !== 'win32') return
  if (typeof ownerSid !== 'string' || ownerSid === '') throw new Error('ownerSid is required on win32')
  const payload = {
    schema: 1,
    bridge: 'dsh-dot-bridge',
    dataDir: realpathSync(dataDir),
    currentUserSid: ownerSid,
    inheritanceDisabled: true,
    entries: [
      { sid: ownerSid, access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-18', access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-32-544', access: 'Allow', inherited: false, rights: 'FullControl' },
    ],
    verifiedAt: new Date().toISOString(),
    installer: 'test/session-management-selftest.mjs (mock preflight)',
  }
  writeFileSync(join(dataDir, preflightFile), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

export { sleep }
