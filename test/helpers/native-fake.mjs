/**
 * Shared mock-only native controller for model-selection + completion-event tests.
 * Models DSH 0.2.0-rc.2 source semantics: create -> default model; session-local Agent selection
 * (model/selection event + next request/header); per-session turn/end + session/event subscription.
 * NOT a live controller; no desktop host, network, credentials, or real sessions.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

function digest(value) { return createHash('sha256').update(value).digest('hex') }

export function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)) }

export function createGate() {
  let resolveGate
  let rejectGate
  const promise = new Promise((resolvePromise, rejectPromise) => { resolveGate = resolvePromise; rejectGate = rejectPromise })
  return { promise, release(value) { resolveGate(value) }, abort(error = new Error('aborted')) { rejectGate(error) } }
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

function sameSelection(a, b) {
  return a !== null && b !== null && a.provider === b.provider && a.model === b.model && (a.reasoningEffort ?? null) === (b.reasoningEffort ?? null)
}

export function createNativeFake() {
  const modelDefs = [
    { provider: 'mock-alpha', id: 'alpha-default', name: 'Alpha Default', efforts: ['off', 'high', 'max'], defaultEffort: 'high', input: ['text', 'image'], contextWindow: 100000, defaultMaxTokens: 8000 },
    { provider: 'mock-alpha', id: 'alpha-fast', name: 'Alpha Fast', efforts: ['off', 'low'], defaultEffort: 'low', input: ['text'], contextWindow: 32000, defaultMaxTokens: 4000 },
    { provider: 'mock-beta', id: 'beta-pro', name: 'Beta Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high', input: ['text', 'image'], contextWindow: 200000, defaultMaxTokens: 16000 },
  ]
  const providerNames = { 'mock-alpha': 'Mock Alpha', 'mock-beta': 'Mock Beta' }
  const catalog = {
    default: { provider: 'mock-alpha', model: 'alpha-default', reasoningEffort: 'high' },
    groups: [],
    failures: [],
  }
  function rebuildCatalog() {
    const groups = new Map()
    for (const def of modelDefs) {
      if (!groups.has(def.provider)) groups.set(def.provider, { id: def.provider, name: providerNames[def.provider] ?? def.provider, models: [] })
      groups.get(def.provider).models.push({
        id: def.id,
        name: def.name,
        reasoning: { efforts: def.efforts.map((id) => ({ id, name: id })), ...(def.defaultEffort ? { defaultEffort: def.defaultEffort } : {}) },
      })
    }
    catalog.groups = [...groups.values()]
  }
  rebuildCatalog()

  const sessions = new Map()
  const workspaces = new Map()
  const workspacesByPath = new Map()
  let workspaceSeq = 0
  let messageSeq = 0
  const prompts = []
  const promptCalls = []
  const imageAdmissions = []
  const cancels = []
  const creates = []
  const selectCalls = []
  const listeners = new Set()
  const pendingGates = new Map()
  const failInspectFor = new Set()
  const uploadReceipts = new Map()
  let uploadSeq = 0
  const readImageCalls = []

  function modelDef(provider, id) { return modelDefs.find((def) => def.provider === provider && def.id === id) ?? null }
  function defaultSelection() {
    const base = { provider: catalog.default.provider, model: catalog.default.model }
    const def = modelDef(base.provider, base.model)
    return { ...base, ...(catalog.default.reasoningEffort ?? def?.defaultEffort ? { reasoningEffort: catalog.default.reasoningEffort ?? def.defaultEffort } : {}) }
  }
  function normalizeSelection(sel) {
    if (sel === null || sel === undefined) return null
    const out = { provider: String(sel.provider ?? ''), model: String(sel.model ?? '') }
    if (sel.reasoningEffort !== undefined && sel.reasoningEffort !== null) out.reasoningEffort = String(sel.reasoningEffort)
    return out
  }

  function push(session, type, data, time) {
    session.evSeq += 1
    const event = { seq: session.evSeq, type, data, time: Number.isFinite(time) ? time : Date.now() }
    session.events.push(event)
    session.updatedAt = Date.now()
    const view = {
      id: session.sessionId,
      header: { id: session.sessionId, title: session.title, cwd: session.cwd, origin: session.origin ?? 'user' },
      snapshotEvents: () => session.events.map((item) => ({ ...item, data: item.data })),
    }
    for (const listener of [...listeners]) {
      try { listener(view, { ...event, data: event.data }) } catch { /* listener must not break the fake */ }
    }
    return event
  }

  function applyPendingGates(session) {
    const prefix = `${session.cwd.toLowerCase()}|`
    for (const [key, gate] of [...pendingGates.entries()]) {
      if (!key.startsWith(prefix)) continue
      pendingGates.delete(key)
      session.gates.set(key.slice(prefix.length), gate)
    }
  }

  function addSessionInternal({ id, title, cwd, origin = null }) {
    const sessionId = id ?? `session-${randomUUID()}`
    mkdirSync(cwd, { recursive: true })
    const realCwd = realpathSync(cwd)
    const session = {
      sessionId, short: sessionId.slice(-6), title: title ?? `session-${sessionId.slice(-8)}`, cwd: realCwd, origin,
      running: false, events: [], evSeq: 0, turnSeq: 0, activeTurn: null, abortController: null, abortRequested: false,
      wakeAfterAbort: false, endTurnWithoutSteer: false, failNextPrompt: false,
      partialBeforeGate: null, turnFailure: null,
      inbox: { 'next-turn': [], 'next-step': [] }, byRpcId: new Map(), gates: new Map(),
      pendingModel: null, lastModel: null,
    }
    applyPendingGates(session)
    sessions.set(sessionId, session)
    return session
  }

  function requireSession(sessionId) {
    const session = sessions.get(sessionId)
    if (session === undefined) { const error = new Error(`session ${sessionId} not found`); error.code = 'session/not-found'; throw error }
    return session
  }

  function newMessage(content, requestId) {
    messageSeq += 1
    return {
      id: `msg-${String(messageSeq).padStart(5, '0')}`, role: 'user',
      content: Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }],
      source: { kind: 'user', rpcId: requestId },
    }
  }

  function sendEvent(pushSession, type, data, time) { return push(pushSession, type, data, time) }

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
        let step = 1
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
        push(session, 'step/start', { turn, step })
        for (const message of claimed) push(session, 'user/message', message)
        // Emit the durable request/header with the session-local effective selection (pending ?? last ?? native default).
        const effective = normalizeSelection(session.pendingModel) ?? normalizeSelection(session.lastModel) ?? defaultSelection()
        push(session, 'request/header', { turn, step, header: { config: { ...effective } } })
        session.lastModel = { ...effective }
        if (sameSelection(session.pendingModel, effective)) session.pendingModel = null
        let emittedPartial = false
        if (typeof session.partialBeforeGate === 'string' && session.partialBeforeGate !== '') {
          // Committed public partial assistant text before the gate (used to test aborted/failed partial preservation).
          push(session, 'assistant/message', {
            turn, step,
            message: { id: `ast-partial-${session.short}-${turn}`, role: 'assistant', content: [{ type: 'text', text: session.partialBeforeGate }], source: { kind: 'model', provider: effective.provider, model: effective.model } },
          })
          session.partialBeforeGate = null
          emittedPartial = true
        }
        const gate = session.gates.get(`${turn}:${step}`)
        if (gate !== undefined) {
          session.gates.delete(`${turn}:${step}`)
          await waitAbortable(abortController.signal, gate.promise)
        }
        if (abortController.signal.aborted) throw abortError()
        if (emittedPartial && session.turnFailure !== null && typeof session.turnFailure === 'object') {
          // Failure after committed public partial text: no final assistant reply is produced.
          const failure = session.turnFailure
          session.turnFailure = null
          push(session, 'step/end', { turn, step })
          push(session, 'turn/end', { turn, reason: failure.reason ?? { kind: 'error', error: { code: 'UNKNOWN' } } })
          continue
        }
        push(session, 'assistant/message', {
          turn, step,
          message: { id: `ast-${session.short}-${turn}`, role: 'assistant', content: [{ type: 'text', text: `reply ${session.short} turn ${turn}` }], source: { kind: 'model', provider: effective.provider, model: effective.model } },
        })
        push(session, 'step/end', { turn, step })
        if (abortController.signal.aborted) throw abortError()
        if (session.turnFailure !== null && typeof session.turnFailure === 'object') {
          const failure = session.turnFailure
          session.turnFailure = null
          push(session, 'turn/end', { turn, reason: failure.reason ?? { kind: 'error', error: { code: 'UNKNOWN' } } })
        } else {
          push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
        }
      }
    } catch {
      if (session.activeTurn !== null) {
        push(session, 'turn/end', { turn: session.activeTurn, reason: { kind: 'aborted', reason: { kind: 'user' } } })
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

  function workspaceEntityFor(id) {
    const entity = workspaces.get(id)
    if (entity === undefined) throw new Error(`unknown workspace ${id}`)
    return entity
  }

  function createWorkspaceEntity(path, title) {
    const real = realpathSync(path)
    const key = real.toLowerCase()
    const existing = workspacesByPath.get(key)
    if (existing !== undefined) return existing
    workspaceSeq += 1
    const now = new Date().toISOString()
    const entity = {
      id: `workspace-${String(workspaceSeq).padStart(4, '0')}`, path: real, title: title ?? `ws-${workspaceSeq}`,
      sessionIds: [], createdAt: now, updatedAt: now,
      async attachSession(sessionId) {
        const session = requireSession(sessionId)
        if (session.cwd.toLowerCase() !== real.toLowerCase()) throw new Error('workspace attach cwd mismatch')
        if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId)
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
      try { return workspacesByPath.get(realpathSync(path).toLowerCase()) } catch { return undefined }
    },
    async create(path, title) { return createWorkspaceEntity(path, title) },
  }

  const llm = {
    listProviders() { return Object.entries(providerNames).map(([id, name]) => ({ id, name })) },
    async listModels(provider) {
      return modelDefs.filter((def) => def.provider === provider).map((def) => ({ provider: def.provider, id: def.id, name: def.name, description: `mock ${def.name}`, inputModalities: [...def.input] }))
    },
    async resolveModelInfo(provider, id) {
      const def = modelDef(provider, id)
      if (def === null) { const error = new Error('model not found'); error.code = 'MODEL_NOT_FOUND'; throw error }
      return {
        provider, id, name: def.name, inputModalities: [...def.input], context: { contextWindow: def.contextWindow }, defaultMaxTokens: def.defaultMaxTokens,
        reasoning: { efforts: def.efforts.map((effort) => ({ id: effort, name: effort })), defaultEffort: def.defaultEffort },
      }
    },
    async resolveCallConfig(config) {
      const def = modelDef(config.provider, config.model)
      if (def === null) { const error = new Error('model not found'); error.code = 'MODEL_NOT_FOUND'; throw error }
      const requested = config.reasoningEffort
      if (requested !== undefined && !def.efforts.includes(requested)) {
        const error = new Error(`model does not support reasoning effort ${requested}`); error.code = 'UNSUPPORTED_REASONING_EFFORT'; throw error
      }
      const effective = requested ?? def.defaultEffort
      return { provider: config.provider, model: config.model, ...(effective !== undefined ? { reasoningEffort: effective } : {}) }
    },
  }

  const tools = {
    registered: new Map(),
    register(definition) {
      if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') throw new Error('bad tool definition')
      if (tools.registered.has(definition.name)) { const error = new Error(`duplicate tool ${definition.name}`); error.code = 'TOOL_DUPLICATE'; throw error }
      tools.registered.set(definition.name, definition)
      return () => { tools.registered.delete(definition.name) }
    },
  }
  const fileUploads = {
    async upload(_agent, input) {
      uploadSeq += 1
      const bytes = Buffer.from(String(input?.data ?? ''), 'base64')
      const hash = digest(bytes)
      const receiptId = `receipt-${uploadSeq}`
      const file = { attachmentId: `sha256:${hash}`, bytes: bytes.length, name: String(input?.name ?? 'file') }
      uploadReceipts.set(receiptId, { receiptId, file })
      return { receiptId, file }
    },
    resolve(_agent, receiptId) { return uploadReceipts.get(receiptId)?.file ?? null },
  }
  const controller = {
    sessions, prompts, promptCalls, imageAdmissions, readImageCalls, cancels, creates, selectCalls, llm, catalog, modelDefs, listeners,
    workspaceRegistry, fileUploads, tools,
    nextPromptError: null,
    setNextPromptError(error) { controller.nextPromptError = error },
    workspaceChanges: { summary() { return undefined } },
    eventsFor(sessionId) { return requireSession(sessionId).events.map((event) => ({ ...event })) },
    addSession({ id, title, cwd, origin = null }) { return addSessionInternal({ id, title, cwd, origin }) },
    hold(session, turn = 1, step = 1) { const gate = createGate(); session.gates.set(`${turn}:${step}`, gate); return gate },
    armGate(cwd, turn = 1, step = 1) { const gate = createGate(); pendingGates.set(`${realpathSync(cwd).toLowerCase()}|${turn}:${step}`, gate); return gate },
    failNextInspect(sessionId) { failInspectFor.add(sessionId) },
    failNextCatalog() { controller.catalogFault = true },
    failNextResolve() { controller.resolveFault = true },
    failNextSelect() { controller.selectFault = true },
    setResolveAgentDelay(ms) { controller.resolveAgentDelayMs = ms },
    setDefault(selection) {
      catalog.default = { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}) }
    },
    emitRaw(sessionId, type, data) { return push(requireSession(sessionId), type, data) },
    reemit(session, event) {
      const view = { id: session.sessionId, header: { id: session.sessionId, title: session.title, cwd: session.cwd }, snapshotEvents: () => session.events.map((item) => ({ ...item, data: item.data })) }
      for (const listener of [...listeners]) { try { listener(view, event) } catch { /* ignore */ } }
    },
    async list() {
      return { items: [...sessions.values()].map((session) => ({ sessionId: session.sessionId, title: session.title, running: session.running, updatedAt: session.updatedAt, cwd: session.cwd, blank: session.events.length === 0 })) }
    },
    async inspect(sessionId) {
      const session = requireSession(sessionId)
      if (controller.inspectDelayMs > 0) await sleep(controller.inspectDelayMs)
      if (failInspectFor.delete(sessionId)) throw new Error('mock inspect failure')
      return { meta: { sessionId: session.sessionId, title: session.title, cwd: session.cwd, origin: session.origin ?? 'user' }, events: session.events.map((event) => ({ ...event })) }
    },
    async resolveAgent(sessionId) {
      if (controller.resolveAgentDelayMs > 0) await sleep(controller.resolveAgentDelayMs)
      const session = requireSession(sessionId)
      const agent = {
        id: session.sessionId,
        session: { id: session.sessionId, header: { id: session.sessionId, title: session.title, cwd: session.cwd, origin: session.origin ?? 'user' }, snapshotEvents: () => session.events.map((event) => ({ ...event, data: event.data })) },
        status: session.running ? 'running' : 'idle',
        inbox: session.inbox,
      }
      // DSH ApiSessionAgentController.resolveAgent returns a live Agent, or {agent} for a resumed/cold
      // Agent, or {error} for not-found/subagent ownership; tests can model the wrapper shapes.
      if (controller.resolveAgentReturn === 'wrapped') return { agent }
      if (controller.resolveAgentReturn === 'error') return { error: { code: 'session/not-found', message: 'mock not found' } }
      return agent
    },
    agents: {
      selectForNextRequest(agent, selection) {
        if (controller.selectFault === true) { controller.selectFault = false; const error = new Error('mock select failure'); error.code = 'SELECT_FAILED'; throw error }
        const session = requireSession(agent.id)
        const normalized = normalizeSelection(selection)
        session.pendingModel = { ...normalized }
        selectCalls.push({ sessionId: session.sessionId, selection: { ...normalized } })
        push(session, 'model/selection', { ...normalized })
      },
    },
    async modelCatalog() {
      if (controller.catalogFault === true) { controller.catalogFault = false; throw new Error('mock model catalog failure') }
      return { default: { ...catalog.default }, groups: catalog.groups.map((group) => ({ id: group.id, name: group.name, models: group.models.map((model) => ({ ...model, reasoning: { efforts: model.reasoning.efforts.map((effort) => ({ ...effort })), ...(model.reasoning.defaultEffort ? { defaultEffort: model.reasoning.defaultEffort } : {}) } })) })), failures: [] }
    },
    async create(args) {
      creates.push({ args, at: Date.now() })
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
      throw new Error('create requires cwd or workspaceId')
    },
    async rename(request) {
      const session = requireSession(request.sessionId)
      const title = String(request.title ?? '').trim()
      if (title === '') throw new Error('empty title')
      session.title = title
      return { accepted: true, title }
    },
    async prompt(request) {
      const session = requireSession(request.sessionId)
      const requestId = request.requestId
      const rawContent = Array.isArray(request.content) ? request.content.map((part) => ({ ...part })) : []
      const effective = normalizeSelection(session.pendingModel) ?? normalizeSelection(session.lastModel) ?? defaultSelection()
      if (session.byRpcId.has(requestId)) { prompts.push({ sessionId: session.sessionId, requestId, mode: request.mode, duplicate: true }); promptCalls.push({ sessionId: session.sessionId, requestId, mode: request.mode, content: rawContent, duplicate: true, accepted: true }); return { accepted: true } }
      if (controller.nextPromptError !== null) {
        const error = controller.nextPromptError
        controller.nextPromptError = null
        promptCalls.push({ sessionId: session.sessionId, requestId, mode: request.mode, content: rawContent, accepted: false, errorCode: error.code ?? null })
        throw error
      }
      if (session.failNextPrompt === true) { session.failNextPrompt = false; throw new Error('mock prompt failure before admission') }
      // Native prompt admission (source: sessionController.prompt): image modality check + typed content admission.
      if (rawContent.some((part) => part?.type === 'image')) {
        const def = modelDef(effective.provider, effective.model)
        if (def !== null && !def.input.includes('image')) {
          const error = new Error(`Model "${effective.model}" does not support image input.`)
          error.code = 'session/attachment-invalid'
          error.data = { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' }
          promptCalls.push({ sessionId: session.sessionId, requestId, mode: request.mode, content: rawContent, accepted: false, errorCode: error.code, reason: error.data.reason })
          throw error
        }
      }
      const admitted = []
      for (const part of rawContent) {
        if (part?.type === 'text') { admitted.push({ type: 'text', text: part.text }); continue }
        if (part?.type === 'image') {
          const bytes = Buffer.from(String(part.data ?? ''), 'base64')
          const hash = digest(bytes)
          const ref = { id: `sha256:${hash}`, attachmentId: `sha256:${hash}`, mediaType: part.mediaType, name: part.name, bytes: bytes.length }
          imageAdmissions.push({ sessionId: session.sessionId, requestId, mediaType: part.mediaType, name: part.name, bytes: bytes.length, sha256: hash, order: imageAdmissions.length })
          admitted.push({ type: 'image', attachment: ref })
          continue
        }
        if (part?.type === 'file') {
          const receipt = uploadReceipts.get(part.receiptId)
          if (receipt === undefined) {
            const error = new Error('file receipt not found')
            error.code = 'session/attachment-invalid'
            error.data = { reason: 'FILE_RECEIPT_NOT_FOUND' }
            throw error
          }
          admitted.push({ type: 'file', attachment: receipt.file })
          continue
        }
        admitted.push(part)
      }
      const message = newMessage(admitted, requestId)
      const target = request.mode === 'steer' ? 'next-step' : 'next-turn'
      push(session, 'agent/inbox/spliced', { target, start: session.inbox[target].length, removedCount: 0, inserted: [message] })
      session.inbox[target].push(message)
      session.byRpcId.set(requestId, message)
      prompts.push({ sessionId: session.sessionId, requestId, mode: request.mode, duplicate: false })
      promptCalls.push({ sessionId: session.sessionId, requestId, mode: request.mode, content: rawContent, admitted, accepted: true })
      if (session.running) { if (session.abortRequested || session.abortController?.signal.aborted) session.wakeAfterAbort = true } else { void startDriver(session) }
      return { accepted: true }
    },
    async cancel(request) {
      cancels.push({ sessionId: request.sessionId })
      const session = requireSession(request.sessionId)
      if (session.running) { session.abortRequested = true; session.abortController?.abort() }
      return { accepted: true }
    },
    async updateQueue(request) {
      const session = requireSession(request.sessionId)
      const target = request.action?.kind === 'remove' || request.action?.kind === 'steer' ? 'next-turn' : null
      const index = target === null ? -1 : session.inbox[target].findIndex((message) => message.id === request.itemId)
      if (index < 0) { const error = new Error('queue item not found'); error.code = 'session/queue-item-not-found'; throw error }
      if (request.action?.kind === 'remove') {
        session.inbox[target].splice(index, 1)
        push(session, 'agent/inbox/spliced', { target, start: index, removedCount: 1, inserted: [], outcome: 'canceled' })
        return { accepted: true }
      }
      if (request.action?.kind === 'steer') {
        if (!session.running) { const error = new Error('steer unavailable'); error.code = 'session/steer-unavailable'; throw error }
        const [message] = session.inbox[target].splice(index, 1)
        push(session, 'agent/inbox/spliced', { target, start: index, removedCount: 1, inserted: [], outcome: 'canceled' })
        const start = session.inbox['next-step'].length
        session.inbox['next-step'].push(message)
        push(session, 'agent/inbox/spliced', { target: 'next-step', start, removedCount: 0, inserted: [message] })
        return { accepted: true }
      }
      const error = new Error('unsupported mock queue action'); error.code = 'session/queue-action-unsupported'; throw error
    },
  }
  controller.resolveAgentDelayMs = 0
  controller.resolveAgentReturn = 'agent'
  controller.inspectDelayMs = 0
  controller.catalogFault = false
  controller.resolveFault = false
  controller.selectFault = false
  return controller
}

export function writePreflight(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  if (process.platform !== 'win32') return
  // Imported lazily to keep this helper usable without plugin import side effects.
  throw new Error('writePreflight requires plugin __test in the calling test')
}

export function makeHost(controller, { subscription = true, llm = controller.llm, tools = true } = {}) {
  const disposers = []
  const listeners = new Set()
  const host = {
    sessionController: controller,
    get(name) {
      if (name === 'workspaceChanges') return controller.workspaceChanges
      if (name === 'workspaceRegistry') return controller.workspaceRegistry
      if (name === 'fileUploads') return controller.fileUploads
      if (name === 'llm') return llm
      if (name === 'tools') return tools === false ? undefined : controller.tools
      return undefined
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on(event, callback, options) {
      if (event !== 'session/event') return () => {}
      if (subscription !== true) return undefined
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
  }
  // Wire fake subscription callbacks to controller listeners for native session/event push.
  if (subscription === true) {
    const bridgeListener = (view, event) => { for (const callback of [...listeners]) callback(view, event) }
    controller.listeners.add(bridgeListener)
    disposers.push(() => controller.listeners.delete(bridgeListener))
  }
  const ctx = { inject(_services, callback) { callback(host) } }
  return { ctx, host, dispatchers: disposers }
}
