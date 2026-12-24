#!/usr/bin/env node
/**
 * model-selftest.mjs — mock-only native model catalog / create+dispatch model / session-local switch tests.
 * Verifies source-derived DSH 0.2.0-rc.2 semantics against a fake controller; NOT live acceptance.
 * No live host, installed bridge, real session, credentials, network, or external relay is touched.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createNativeFake, makeHost } from './helpers/native-fake.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_PATH = resolve(HERE, '..', 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(HERE, '..', 'client', 'dot-bridge.mjs')
const REPORT_PATH = process.env.MODEL_EVIDENCE_OUT
const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { apply, __test } = plugin

function writePreflight(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  if (process.platform !== 'win32') return
  const payload = {
    schema: 1, bridge: 'dsh-dot-bridge', dataDir: realpathSync(dataDir), currentUserSid: __test.currentWindowsUserSid(),
    inheritanceDisabled: true,
    entries: [
      { sid: __test.currentWindowsUserSid(), access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-18', access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-32-544', access: 'Allow', inherited: false, rights: 'FullControl' },
    ],
    verifiedAt: new Date().toISOString(), installer: 'test/model-selftest.mjs (mock preflight)',
  }
  writeFileSync(join(dataDir, __test.PREFLIGHT_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function rawPost(bridge, action, payload) {
  const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8')
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({
      host: '127.0.0.1', port: bridge.endpoint.port, path: `/v1/${action}`, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length, authorization: `Bearer ${bridge.token}` },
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

async function run() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-model-selftest-'))
  const allowedRoot = join(tmpRoot, 'workspaces')
  mkdirSync(allowedRoot, { recursive: true })
  const controller = createNativeFake()
  const results = []
  let bridge
  let clientSeq = 0
  let cwdSeq = 0
  const dataDir = join(tmpRoot, 'dsh-home', 'data', 'dot-dsh-bridge')

  async function startBridgeInstance({ dir = dataDir, config = {} } = {}) {
    writePreflight(dir)
    const { ctx } = makeHost(controller, { subscription: false })
    apply(ctx, {
      dataDir: dir,
      denySessionIds: [],
      artifactsEnabled: false,
      allowedWorkspaceRoots: [allowedRoot],
      allowedOutputRoots: [],
      allowedInputRoots: [],
      allowWorkspaceCreation: true,
      ...config,
    })
    const endpointFile = join(dir, 'endpoint.json')
    const deadline = Date.now() + 5000
    while (!existsSync(endpointFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    assert.ok(existsSync(endpointFile), 'endpoint.json should exist')
    const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'))
    const token = readFileSync(join(dir, 'token'), 'utf8').trim()
    return {
      endpoint, token, dir,
      dispose() {
        // Host effect disposers run bridge.stop(); find event endpoint removal is enough for restart tests.
        const file = join(dir, 'endpoint.json')
        try {
          if (existsSync(file)) {
            const parsed = JSON.parse(readFileSync(file, 'utf8'))
            if (parsed.pid === process.pid) rmSync(file, { force: true })
          }
        } catch { /* ignore */ }
      },
    }
  }

  // We need real bridge.stop() disposal; use a custom host that records effect disposers.
  async function startBridgeWithDispose({ dir = dataDir, config = {} } = {}) {
    writePreflight(dir)
    const hostState = makeHost(controller, { subscription: false })
    // Capture effect disposers on ctx-like host: makeHost exposes effect through host; collect via wrapper.
    const disposers = []
    const { host } = hostState
    const originalEffect = host.effect.bind(host)
    host.effect = (fn) => {
      const d = originalEffect(fn)
      if (typeof d === 'function') disposers.push(d)
      return d
    }
    apply(hostState.ctx, {
      dataDir: dir,
      denySessionIds: [],
      artifactsEnabled: false,
      allowedWorkspaceRoots: [allowedRoot],
      allowedOutputRoots: [],
      allowedInputRoots: [],
      allowWorkspaceCreation: true,
      ...config,
    })
    const endpointFile = join(dir, 'endpoint.json')
    const deadline = Date.now() + 5000
    while (!existsSync(endpointFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    assert.ok(existsSync(endpointFile), 'endpoint.json should exist')
    const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'))
    const token = readFileSync(join(dir, 'token'), 'utf8').trim()
    return {
      endpoint, token, dir,
      dispose() { for (const d of disposers.splice(0).reverse()) { try { d() } catch { /* ignore */ } } },
    }
  }

  bridge = await startBridgeWithDispose({ config: { defaultModel: { provider: 'mock-alpha', model: 'alpha-fast' } } })

  const call = async (action, payload) => {
    const response = await rawPost(bridge, action, payload)
    return { ...response, json: response.json?.ok === true ? response.json.value : response.json }
  }

  function runClient(args, { timeoutMs = 40_000 } = {}) {
    const outFile = join(tmpRoot, `client-model-${++clientSeq}.out`)
    const errFile = join(tmpRoot, `client-model-${clientSeq}.err`)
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
        let stdout = ''; let stderr = ''
        try { stdout = readFileSync(outFile, 'utf8') } catch { /* ignore */ }
        try { stderr = readFileSync(errFile, 'utf8') } catch { /* ignore */ }
        let parsed
        try { parsed = JSON.parse(stdout) } catch { parsed = undefined }
        resolvePromise({ code, stdout, stderr, parsed })
      }
      try {
        fdOut = openSync(outFile, 'w'); fdErr = openSync(errFile, 'w')
        child = spawn(process.execPath, [CLIENT_PATH, ...args], { env, windowsHide: true, stdio: ['ignore', fdOut, fdErr] })
        closeSync(fdOut); closeSync(fdErr)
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

  function newCwd(name) {
    cwdSeq += 1
    const cwd = join(allowedRoot, `${String(cwdSeq).padStart(2, '0')}-${name}`)
    mkdirSync(cwd, { recursive: true })
    return realpathSync(cwd)
  }

  async function createViaBridge(cwd, title, extra = {}) {
    const res = await call('create', { requestId: `model-create-${cwdSeq}-${Math.random().toString(16).slice(2, 8)}`, cwd, ...extra })
    assert.equal(res.status, 200, res.text)
    return res.json
  }

  async function sendWait(sessionId, text, requestId, waitSeconds = 10) {
    return call('send', { target: sessionId, text, requestId, waitSeconds })
  }

  function modelSelection(provider, model, reasoningEffort) {
    return { provider, model, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) }
  }

  try {
    console.log('== native model selection selftest (mock only) ==')
    console.log('workspace:', tmpRoot)
    console.log('')

    await test('models catalog/defaults: native catalog + plugin default, minimal capabilities, no secrets/URLs, native default untouched', async () => {
      const nativeBefore = JSON.stringify(controller.catalog.default)
      const res = await call('models', {})
      assert.equal(res.status, 200, res.text)
      const m = res.json
      assert.equal(m.protocol, __test.MODEL_PROTOCOL_VERSION)
      assert.equal(m.defaultSource, 'plugin')
      assert.deepEqual(m.nativeDefault, { provider: 'mock-alpha', model: 'alpha-default', reasoningEffort: 'high' })
      assert.deepEqual(m.effectiveDefault, { provider: 'mock-alpha', model: 'alpha-fast', reasoningEffort: 'low' })
      assert.equal(m.pluginDefault.configured, true)
      assert.equal(m.pluginDefault.valid, true)
      assert.deepEqual(m.pluginDefault.selection, { provider: 'mock-alpha', model: 'alpha-fast' })
      assert.equal(m.credentialStatus, 'not_checked')
      assert.equal(m.defaultMutation, 'never')
      assert.equal(m.sessionModelSwitch.supported, true)
      assert.equal(m.sessionModelSwitch.globalDefaultMutated, false)
      const providers = m.catalog.providers.map((p) => ({ id: p.id, displayName: p.displayName, models: p.models.map((x) => x.id) }))
      assert.deepEqual(providers, [
        { id: 'mock-alpha', displayName: 'Mock Alpha', models: ['alpha-default', 'alpha-fast'] },
        { id: 'mock-beta', displayName: 'Mock Beta', models: ['beta-pro'] },
      ])
      const beta = m.catalog.providers[1].models[0]
      assert.equal(beta.displayName, 'Beta Pro')
      assert.deepEqual(beta.capabilities.inputModalities, ['text', 'image'])
      assert.equal(beta.capabilities.contextWindow, 200000)
      assert.equal(beta.capabilities.maxTokens, 16000)
      assert.equal(beta.capabilities.defaultReasoningEffort, 'high')
      assert.deepEqual(beta.capabilities.reasoningEfforts.map((e) => e.id), ['low', 'high', 'max'])
      const raw = res.text
      assert.equal(/apiKey|baseURL|Bearer\s|authorization|mock-alpha-secret|[0-9a-f]{64}/i.test(raw), false, 'models response must not contain credentials/URLs/tokens')
      assert.equal(raw.includes(bridge.token), false)
      assert.equal(JSON.stringify(controller.catalog.default), nativeBefore, 'models query must not mutate native default')
      const doctor = await call('doctor', {})
      assert.equal(doctor.status, 200, doctor.text)
      assert.equal(doctor.json.defaultModelSource, 'plugin')
      assert.deepEqual(doctor.json.defaultModel, { provider: 'mock-alpha', model: 'alpha-fast' })
      assert.deepEqual(doctor.json.nativeDefaultModel, { provider: 'mock-alpha', model: 'alpha-default', reasoningEffort: 'high' })
      assert.equal(doctor.json.modelCatalogAvailable, true)
      assert.equal(doctor.json.modelSwitchSupported, true)
      assert.equal(doctor.json.ready.models, true)
      const status = await call('status', {})
      assert.equal(status.json.defaultModelSource, 'plugin')
      assert.deepEqual(status.json.defaultModel, { provider: 'mock-alpha', model: 'alpha-fast' })
      assert.equal(status.json.modelProtocol, 1)
      assert.equal(status.json.modelSwitchSupported, true)
      assert.equal(JSON.stringify(controller.catalog.default), nativeBefore)
      return 'catalog 2 providers/3 models with minimal capabilities; effective plugin default alpha-fast; native default read-only'
    })

    await test('create model precedence: task > plugin > native; requested/resolved/defaultSource separated from native readback; first request uses selected model', async () => {
      const nativeBefore = JSON.stringify(controller.catalog.default)
      // 1) task explicit beats plugin default
      const taskCwd = newCwd('model-task')
      const task = await createViaBridge(taskCwd, 'Model Task', { model: modelSelection('mock-beta', 'beta-pro', 'max') })
      assert.equal(task.model.requested.provider, 'mock-beta')
      assert.equal(task.model.requested.model, 'beta-pro')
      assert.equal(task.model.requested.reasoningEffort, 'max')
      assert.deepEqual(task.model.resolved, { provider: 'mock-beta', model: 'beta-pro', reasoningEffort: 'max' })
      assert.equal(task.model.defaultSource, 'task')
      assert.equal(task.model.matched, true)
      assert.equal(task.model.native.actual, null, 'no request yet: actual must be unknown')
      assert.deepEqual(task.model.native.pending, { provider: 'mock-beta', model: 'beta-pro', reasoningEffort: 'max' })
      assert.deepEqual(task.model.native.effectiveNext, { provider: 'mock-beta', model: 'beta-pro', reasoningEffort: 'max' })
      assert.equal(task.model.native.source, 'model/selection')
      assert.equal(task.verified.model, true)
      // First prompt uses beta-pro/max (fake driver emits request/header from session-local pending selection).
      const taskSend = await sendWait(task.sessionId, 'model task prompt', `model-send-${task.requestId}`, 10)
      assert.equal(taskSend.status, 200, taskSend.text)
      assert.equal(taskSend.json.status, 'completed')
      const taskReq = await call('request', { requestId: `model-send-${task.requestId}` })
      assert.equal(taskReq.json.state, 'completed')
      assert.equal(taskReq.json.model.native.actual.provider, 'mock-beta')
      assert.equal(taskReq.json.model.native.actual.model, 'beta-pro')
      assert.equal(taskReq.json.model.native.actual.reasoningEffort, 'max')
      const taskSession = await call('session', { target: task.sessionId })
      assert.equal(taskSession.json.model.native.actual.model, 'beta-pro')
      // 2) plugin default applies when task omits model
      const pluginCwd = newCwd('model-plugin')
      const pluginCreated = await createViaBridge(pluginCwd, 'Model Plugin')
      assert.equal(pluginCreated.model.requested.provider, 'mock-alpha')
      assert.equal(pluginCreated.model.requested.model, 'alpha-fast')
      assert.equal(pluginCreated.model.defaultSource, 'plugin')
      assert.deepEqual(pluginCreated.model.resolved, { provider: 'mock-alpha', model: 'alpha-fast', reasoningEffort: 'low' })
      assert.deepEqual(pluginCreated.model.native.pending, { provider: 'mock-alpha', model: 'alpha-fast', reasoningEffort: 'low' })
      assert.equal(pluginCreated.model.matched, true)
      await sendWait(pluginCreated.sessionId, 'plugin default prompt', `model-send-${pluginCreated.requestId}`, 10)
      const pluginReq = await call('request', { requestId: `model-send-${pluginCreated.requestId}` })
      assert.equal(pluginReq.json.model.native.actual.model, 'alpha-fast')
      assert.equal(pluginReq.json.model.native.actual.reasoningEffort, 'low')
      assert.equal(JSON.stringify(controller.catalog.default), nativeBefore)
      // 3) native default in a bridge without plugin defaultModel
      const nativeDir = join(tmpRoot, 'native-default-data')
      const nativeBridge = await startBridgeWithDispose({ dir: nativeDir })
      const previous = bridge
      bridge = nativeBridge
      try {
        const cwd = newCwd('model-native')
        const created = await createViaBridge(cwd, 'Model Native')
        assert.equal(created.model.requested, null)
        assert.equal(created.model.defaultSource, 'native')
        assert.deepEqual(created.model.resolved, { provider: 'mock-alpha', model: 'alpha-default', reasoningEffort: 'high' })
        assert.equal(created.model.matched, null)
        assert.equal(created.model.native.actual, null)
        assert.equal(created.model.native.pending, null)
        assert.equal(created.model.native.source, 'unknown')
        await sendWait(created.sessionId, 'native default prompt', `model-send-${created.requestId}`, 10)
        const req = await call('request', { requestId: `model-send-${created.requestId}` })
        assert.equal(req.json.model.native.actual.model, 'alpha-default')
        assert.equal(req.json.model.native.actual.reasoningEffort, 'high')
        assert.equal(JSON.stringify(controller.catalog.default), nativeBefore)
      } finally {
        bridge.dispose()
        bridge = previous
      }
      return 'task beta-pro/max; plugin alpha-fast/low; native alpha-default/high; requested/resolved/defaultSource vs readback separated'
    })

    await test('invalid/unavailable model rejects before native: MODEL_NOT_AVAILABLE / MODEL_REASONING_UNSUPPORTED / MODEL_SELECTION_INVALID / catalog failure; no silent fallback', async () => {
      const createsBefore = controller.creates.length
      const cwd = newCwd('model-invalid')
      const missing = await call('create', { requestId: `model-missing-${Date.now()}`, cwd, model: modelSelection('mock-beta', 'no-such-model') })
      assert.equal(missing.status, 409, missing.text)
      assert.equal(missing.json.error.code, 'MODEL_NOT_AVAILABLE')
      assert.equal(missing.json.error.details.provider, 'mock-beta')
      assert.equal(controller.creates.length, createsBefore, 'unavailable model must not create native session')
      const badEffort = await call('create', { requestId: `model-bad-effort-${Date.now()}`, cwd, model: modelSelection('mock-alpha', 'alpha-fast', 'max') })
      assert.equal(badEffort.status, 400, badEffort.text)
      assert.equal(badEffort.json.error.code, 'MODEL_REASONING_UNSUPPORTED')
      assert.equal(controller.creates.length, createsBefore)
      const badShape = await call('create', { requestId: `model-bad-shape-${Date.now()}`, cwd, model: 'mock-alpha/alpha-fast' })
      assert.equal(badShape.status, 400, badShape.text)
      assert.equal(badShape.json.error.code, 'MODEL_SELECTION_INVALID')
      assert.equal(controller.creates.length, createsBefore)
      controller.failNextCatalog()
      const catalogFail = await call('create', { requestId: `model-catalog-fail-${Date.now()}`, cwd, model: modelSelection('mock-alpha', 'alpha-fast') })
      assert.equal(catalogFail.status, 503, catalogFail.text)
      assert.equal(catalogFail.json.error.code, 'MODEL_CATALOG_UNAVAILABLE')
      assert.equal(controller.creates.length, createsBefore, 'catalog failure must not fall back or create')
      // No store records were created for rejected model requests.
      const createStore = JSON.parse(readFileSync(join(dataDir, 'create-requests.json'), 'utf8').replace(/^\uFEFF/, ''))
      assert.equal(Object.values(createStore.requests).some((record) => record.requestId.startsWith('model-missing-') || record.requestId.startsWith('model-bad-effort-') || record.requestId.startsWith('model-bad-shape-')), false)
      // Plugin defaultModel configured but unavailable: fail closed, no native fallback.
      const badDefaultDir = join(tmpRoot, 'bad-default-data')
      const badBridge = await startBridgeWithDispose({ dir: badDefaultDir, config: { defaultModel: { provider: 'mock-beta', model: 'beta-missing' } } })
      const previous = bridge
      bridge = badBridge
      try {
        const models = await call('models', {})
        assert.equal(models.status, 200, models.text)
        assert.equal(models.json.defaultSource, 'plugin')
        assert.equal(models.json.effectiveDefault, null)
        assert.equal(models.json.pluginDefault.valid, false)
        assert.equal(models.json.pluginDefault.errorCode, 'MODEL_NOT_AVAILABLE')
        const doctor = await call('doctor', {})
        assert.equal(doctor.json.ready.models, false)
        const rejected = await call('create', { requestId: `bad-default-create-${Date.now()}`, cwd: newCwd('bad-default-cwd') })
        assert.equal(rejected.status, 409, rejected.text)
        assert.equal(rejected.json.error.code, 'MODEL_DEFAULT_UNAVAILABLE')
        assert.equal(controller.creates.length, createsBefore, 'invalid plugin default must not fall back to native create')
      } finally {
        bridge.dispose()
        bridge = previous
      }
      // Malformed plugin defaultModel config also fails closed.
      const invalidCfgDir = join(tmpRoot, 'invalid-default-config-data')
      const invalidBridge = await startBridgeWithDispose({ dir: invalidCfgDir, config: { defaultModel: { provider: 'mock-alpha' } } })
      bridge = invalidBridge
      try {
        const models = await call('models', {})
        assert.equal(models.json.pluginDefault.valid, false)
        assert.equal(models.json.pluginDefault.configError, 'invalid_shape')
        const rejected = await call('create', { requestId: `invalid-default-create-${Date.now()}`, cwd: newCwd('invalid-default-cwd') })
        assert.equal(rejected.status, 409, rejected.text)
        assert.equal(rejected.json.error.code, 'MODEL_DEFAULT_UNAVAILABLE')
        assert.equal(controller.creates.length, createsBefore)
      } finally {
        bridge.dispose()
        bridge = previous
      }
      return 'unavailable/malformed/catalog-failed/plugin-default-invalid all rejected before native; no silent fallback'
    })

    await test('per-session model isolation: concurrent sessions on different models stay independent; native actual readback matches each; default unchanged', async () => {
      const nativeBefore = JSON.stringify(controller.catalog.default)
      const cwds = [newCwd('iso-alpha'), newCwd('iso-beta'), newCwd('iso-plugin')]
      const models = [
        modelSelection('mock-alpha', 'alpha-fast', 'low'),
        modelSelection('mock-beta', 'beta-pro', 'max'),
        null, // plugin default alpha-fast/low
      ]
      const creates = await Promise.all(cwds.map((cwd, i) => call('create', {
        requestId: `model-iso-create-${i}-${Date.now()}`, cwd, sessionTitle: `iso-${i}`,
        ...(models[i] !== null ? { model: models[i] } : {}),
      })))
      for (const res of creates) assert.equal(res.status, 200, res.text)
      const sessions = creates.map((res) => res.json)
      assert.equal(new Set(sessions.map((s) => s.sessionId)).size, 3)
      assert.equal(sessions[0].model.resolved.model, 'alpha-fast')
      assert.equal(sessions[1].model.resolved.model, 'beta-pro')
      assert.equal(sessions[2].model.resolved.model, 'alpha-fast')
      assert.equal(sessions[2].model.defaultSource, 'plugin')
      const sends = await Promise.all(sessions.map((s, i) => sendWait(s.sessionId, `iso prompt ${i}`, `model-iso-send-${i}-${Date.now()}`, 10)))
      for (const res of sends) { assert.equal(res.status, 200, res.text); assert.equal(res.json.status, 'completed') }
      const requests = await Promise.all(sessions.map((s, i) => call('request', { requestId: sends[i].json.requestId })))
      assert.equal(requests[0].json.model.native.actual.model, 'alpha-fast')
      assert.equal(requests[0].json.model.native.actual.reasoningEffort, 'low')
      assert.equal(requests[1].json.model.native.actual.model, 'beta-pro')
      assert.equal(requests[1].json.model.native.actual.reasoningEffort, 'max')
      assert.equal(requests[2].json.model.native.actual.model, 'alpha-fast')
      for (const req of requests) assert.equal(req.json.model.defaultSource, 'preserved')
      assert.equal(JSON.stringify(controller.catalog.default), nativeBefore)
      // Each session received exactly its own selection call; no cross-session selection leakage.
      for (const [i, s] of sessions.entries()) {
        const calls = controller.selectCalls.filter((c) => c.sessionId === s.sessionId)
        assert.equal(calls.length, 1)
        assert.equal(calls[0].selection.model, i === 1 ? 'beta-pro' : 'alpha-fast')
      }
      return '3 concurrent sessions alpha-fast/beta-pro/plugin-alpha-fast; actual headers isolated; native default untouched'
    })

    await test('existing sessions preserve model: send never switches; send with model rejected; explicit select-model is required', async () => {
      const created = await createViaBridge(newCwd('preserve'), 'Preserve Model', { model: modelSelection('mock-beta', 'beta-pro') })
      const first = await sendWait(created.sessionId, 'preserve turn 1', `model-preserve-${Date.now()}`, 10)
      assert.equal(first.json.status, 'completed')
      const before = await call('request', { requestId: first.json.requestId })
      assert.equal(before.json.model.native.actual.model, 'beta-pro')
      const secondReqId = `model-preserve-2-${Date.now()}`
      const second = await sendWait(created.sessionId, 'preserve turn 2', secondReqId, 10)
      assert.equal(second.json.status, 'completed')
      const after = await call('request', { requestId: secondReqId })
      assert.equal(after.json.model.native.actual.model, 'beta-pro', 'existing session must keep its model across turns')
      assert.equal(controller.selectCalls.filter((c) => c.sessionId === created.sessionId).length, 1, 'no implicit reselection')
      const promptsBefore = controller.prompts.length
      const sendWithModel = await call('send', { target: created.sessionId, requestId: `model-preserve-bad-${Date.now()}`, text: 'should not send', waitSeconds: 0, model: modelSelection('mock-alpha', 'alpha-fast') })
      assert.equal(sendWithModel.status, 400, sendWithModel.text)
      assert.equal(sendWithModel.json.error.code, 'MODEL_SWITCH_REQUIRES_EXPLICIT')
      assert.equal(controller.prompts.length, promptsBefore, 'send with model must not prompt or switch')
      return 'two turns on beta-pro with one selection; send+model rejected with explicit-switch guidance'
    })

    await test('select-model: explicit target + expected guard, idempotent replay/conflict, readback; next turn uses new model; default untouched', async () => {
      const nativeBefore = JSON.stringify(controller.catalog.default)
      const created = await createViaBridge(newCwd('switch'), 'Switch Model')
      const firstReq = `model-switch-base-${Date.now()}`
      const first = await sendWait(created.sessionId, 'base turn', firstReq, 10)
      assert.equal(first.json.status, 'completed')
      const baseReq = await call('request', { requestId: firstReq })
      assert.equal(baseReq.json.model.native.actual.model, 'alpha-fast', 'main bridge plugin default is alpha-fast/low')
      assert.equal(baseReq.json.model.native.actual.reasoningEffort, 'low')
      const switchId = `model-switch-${Date.now()}`
      const switchPayload = {
        requestId: switchId, target: created.sessionId,
        model: modelSelection('mock-beta', 'beta-pro', 'max'),
        expected: modelSelection('mock-alpha', 'alpha-fast', 'low'),
      }
      const selected = await call('select-model', switchPayload)
      assert.equal(selected.status, 200, selected.text)
      assert.equal(selected.json.replay, false)
      assert.equal(selected.json.matched, true)
      assert.equal(selected.json.changed, true)
      assert.equal(selected.json.defaultSource, 'explicit')
      assert.equal(selected.json.runningAtSwitch, false)
      assert.equal(selected.json.interrupted, false)
      assert.equal(selected.json.paused, false)
      assert.equal(selected.json.appliesTo, 'next-request-or-step')
      assert.deepEqual(selected.json.resolved, { provider: 'mock-beta', model: 'beta-pro', reasoningEffort: 'max' })
      assert.deepEqual(selected.json.native.pending, { provider: 'mock-beta', model: 'beta-pro', reasoningEffort: 'max' })
      const callsAfter = controller.selectCalls.filter((c) => c.sessionId === created.sessionId).length
      // Exact replay: no second native selection.
      const replay = await call('select-model', switchPayload)
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.replay, true)
      assert.equal(replay.json.deduplicated, true)
      assert.equal(replay.json.matched, true)
      assert.equal(controller.selectCalls.filter((c) => c.sessionId === created.sessionId).length, callsAfter, 'replay must not reapply native selection')
      // Same ID, different payload -> conflict.
      const conflict = await call('select-model', { ...switchPayload, model: modelSelection('mock-alpha', 'alpha-fast', 'low') })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'MODEL_REQUEST_ID_CONFLICT')
      assert.equal(controller.selectCalls.filter((c) => c.sessionId === created.sessionId).length, callsAfter)
      // Expected guard mismatch -> no native selection.
      const guardFail = await call('select-model', {
        requestId: `model-switch-guard-${Date.now()}`, target: created.sessionId,
        model: modelSelection('mock-alpha', 'alpha-fast', 'low'),
        expected: modelSelection('mock-beta', 'wrong-model'),
      })
      assert.equal(guardFail.status, 409, guardFail.text)
      assert.equal(guardFail.json.error.code, 'MODEL_SWITCH_EXPECTATION_MISMATCH')
      assert.equal(controller.selectCalls.filter((c) => c.sessionId === created.sessionId).length, callsAfter)
      // Unknown model -> MODEL_NOT_AVAILABLE, no store/native switch.
      const unknown = await call('select-model', {
        requestId: `model-switch-unknown-${Date.now()}`, target: created.sessionId,
        model: modelSelection('mock-beta', 'no-such-model'),
      })
      assert.equal(unknown.status, 409, unknown.text)
      assert.equal(unknown.json.error.code, 'MODEL_NOT_AVAILABLE')
      assert.equal(controller.selectCalls.filter((c) => c.sessionId === created.sessionId).length, callsAfter)
      // The NEXT turn uses beta-pro/max; before that turn actual stays alpha-fast, pending stays beta-pro.
      const pendingReq = await call('request', { requestId: firstReq })
      assert.equal(pendingReq.json.model.native.actual.model, 'alpha-fast')
      assert.equal(pendingReq.json.model.native.effectiveNext.model, 'beta-pro')
      const nextReq = `model-switch-next-${Date.now()}`
      const next = await sendWait(created.sessionId, 'next turn with switched model', nextReq, 10)
      assert.equal(next.json.status, 'completed')
      const nextStatus = await call('request', { requestId: nextReq })
      assert.equal(nextStatus.json.model.native.actual.model, 'beta-pro')
      assert.equal(nextStatus.json.model.native.actual.reasoningEffort, 'max')
      assert.equal(nextStatus.json.model.native.pending, null)
      // DSH resolveAgent may return {agent} for a resumed/cold Agent (ApiSessionAgentController.resolve).
      controller.resolveAgentReturn = 'wrapped'
      try {
        const wrappedCreate = await createViaBridge(newCwd('wrapped-resolve-create'), 'Wrapped Resolve Create', { model: modelSelection('mock-alpha', 'alpha-fast') })
        assert.equal(wrappedCreate.model.matched, true, 'create with model must unwrap {agent} from resolveAgent')
        const wrappedSwitchId = `model-wrapped-switch-${Date.now()}`
        const wrappedSwitch = await call('select-model', { requestId: wrappedSwitchId, target: created.sessionId, model: modelSelection('mock-alpha', 'alpha-fast', 'low') })
        assert.equal(wrappedSwitch.status, 200, wrappedSwitch.text)
        assert.equal(wrappedSwitch.json.matched, true, 'select-model must unwrap {agent} from resolveAgent')
        assert.equal(wrappedSwitch.json.native.pending.model, 'alpha-fast')
      } finally {
        controller.resolveAgentReturn = 'agent'
      }
      // A resolveAgent error wrapper must fail closed (uncertain), never be passed to selectForNextRequest.
      controller.resolveAgentReturn = 'error'
      const selectCallsBeforeErr = controller.selectCalls.length
      try {
        const resolveErr = await call('select-model', { requestId: `model-resolve-err-${Date.now()}`, target: created.sessionId, model: modelSelection('mock-beta', 'beta-pro', 'max') })
        assert.equal(resolveErr.status, 502, resolveErr.text)
        assert.equal(resolveErr.json.error.code, 'MODEL_SELECTION_FAILED')
        assert.equal(resolveErr.json.error.details.state, 'uncertain')
        assert.equal(controller.selectCalls.length, selectCallsBeforeErr, 'error wrapper must not call native selection')
      } finally {
        controller.resolveAgentReturn = 'agent'
      }
      assert.equal(JSON.stringify(controller.catalog.default), nativeBefore, 'explicit session switch must not mutate native default')
      return 'guarded switch + replay (1 apply) + conflicts + next-turn readback beta-pro/max + {agent} unwrap/{error} fail-closed; native default unchanged'
    })

    await test('running-session switch applies to a later turn without interrupting the current turn or cancelling', async () => {
      const nativeBefore = JSON.stringify(controller.catalog.default)
      const created = await createViaBridge(newCwd('running-switch'), 'Running Switch', { model: modelSelection('mock-alpha', 'alpha-default', 'high') })
      const session = controller.sessions.get(created.sessionId)
      const gate = controller.hold(session, 1, 1)
      const reqId = `model-run-${Date.now()}`
      const sent = await call('send', { target: created.sessionId, text: 'running first turn', requestId: reqId, waitSeconds: 0 })
      assert.equal(sent.status, 200, sent.text)
      assert.equal(sent.json.status, 'accepted')
      while (!session.running || session.activeTurn !== 1) await new Promise((r) => setTimeout(r, 10))
      // The first request header has already been emitted with alpha-default.
      const beforeSwitch = await call('request', { requestId: reqId })
      assert.equal(beforeSwitch.json.model.native.actual.model, 'alpha-default')
      const cancelsBefore = controller.cancels.length
      const switchRes = await call('select-model', {
        requestId: `model-run-switch-${Date.now()}`, target: created.sessionId,
        model: modelSelection('mock-beta', 'beta-pro', 'max'),
        expected: modelSelection('mock-alpha', 'alpha-default', 'high'),
      })
      assert.equal(switchRes.status, 200, switchRes.text)
      assert.equal(switchRes.json.runningAtSwitch, true)
      assert.equal(switchRes.json.interrupted, false)
      assert.equal(switchRes.json.paused, false)
      assert.equal(switchRes.json.matched, true)
      assert.equal(session.running, true, 'switch must not abort the running turn')
      assert.equal(controller.cancels.length, cancelsBefore, 'switch must not call native cancel')
      // While still running: actual remains first-turn alpha-default; pending/effectiveNext shows beta-pro.
      const during = await call('request', { requestId: reqId })
      assert.equal(during.json.model.native.actual.model, 'alpha-default')
      assert.equal(during.json.model.native.pending.model, 'beta-pro')
      gate.release()
      await sendWait(created.sessionId, 'running first turn', reqId, 10)
      const afterTurn = await call('request', { requestId: reqId })
      assert.equal(afterTurn.json.state, 'completed')
      assert.equal(afterTurn.json.model.native.actual.model, 'alpha-default', 'current turn keeps alpha-default')
      const nextReq = `model-run-next-${Date.now()}`
      const next = await sendWait(created.sessionId, 'next turn after running switch', nextReq, 10)
      assert.equal(next.json.status, 'completed')
      const nextStatus = await call('request', { requestId: nextReq })
      assert.equal(nextStatus.json.model.native.actual.model, 'beta-pro')
      assert.equal(nextStatus.json.model.native.actual.reasoningEffort, 'max')
      assert.equal(controller.cancels.length, cancelsBefore)
      assert.equal(JSON.stringify(controller.catalog.default), nativeBefore)
      return 'switch during held turn: no cancel/interrupt, first turn actual alpha-default, next turn beta-pro/max'
    })

    await test('concurrent model selection isolation + same-session/same-ID serialization: different sessions parallel; same session busy; same ID joins once', async () => {
      const a = await createViaBridge(newCwd('conc-a'), 'Conc A')
      const b = await createViaBridge(newCwd('conc-b'), 'Conc B')
      const nativeBefore = JSON.stringify(controller.catalog.default)
      // Different sessions: both switches succeed concurrently.
      controller.inspectDelayMs = 60
      try {
        const t0 = Date.now()
        const [ra, rb] = await Promise.all([
          call('select-model', { requestId: `model-conc-a-${Date.now()}`, target: a.sessionId, model: modelSelection('mock-beta', 'beta-pro', 'max') }),
          call('select-model', { requestId: `model-conc-b-${Date.now()}`, target: b.sessionId, model: modelSelection('mock-alpha', 'alpha-fast', 'low') }),
        ])
        assert.equal(ra.status, 200, ra.text)
        assert.equal(rb.status, 200, rb.text)
        assert.equal(ra.json.sessionId, a.sessionId)
        assert.equal(rb.json.sessionId, b.sessionId)
        assert.equal(ra.json.native.effectiveNext.model, 'beta-pro')
        assert.equal(rb.json.native.effectiveNext.model, 'alpha-fast')
        assert.ok(Date.now() - t0 < 2000)
        // Same session, different IDs, overlapping: one wins, the other sees MODEL_SWITCH_BUSY.
        const [s1, s2] = await Promise.all([
          call('select-model', { requestId: `model-conc-same-1-${Date.now()}`, target: a.sessionId, model: modelSelection('mock-alpha', 'alpha-fast', 'low') }),
          call('select-model', { requestId: `model-conc-same-2-${Date.now()}`, target: a.sessionId, model: modelSelection('mock-beta', 'beta-pro', 'max') }),
        ])
        assert.deepEqual([s1.status, s2.status].sort((x, y) => x - y), [200, 409])
        const busy = s1.status === 409 ? s1 : s2
        assert.equal(busy.json.error.code, 'MODEL_SWITCH_BUSY')
        // Same ID + same payload concurrently: only one native selection, both get same result.
        const sameId = `model-conc-same-id-${Date.now()}`
        const samePayload = { requestId: sameId, target: b.sessionId, model: modelSelection('mock-beta', 'beta-pro', 'max') }
        const beforeCallsB = controller.selectCalls.filter((c) => c.sessionId === b.sessionId).length
        const [j1, j2] = await Promise.all([call('select-model', samePayload), call('select-model', samePayload)])
        assert.equal(j1.status, 200, j1.text)
        assert.equal(j2.status, 200, j2.text)
        assert.equal(j1.json.requestId, sameId)
        assert.equal(j2.json.requestId, sameId)
        assert.equal(controller.selectCalls.filter((c) => c.sessionId === b.sessionId).length, beforeCallsB + 1, 'same-ID concurrent switch must apply once')
      } finally {
        controller.inspectDelayMs = 0
      }
      assert.equal(JSON.stringify(controller.catalog.default), nativeBefore)
      return 'parallel switches on A/B; same-session overlap -> MODEL_SWITCH_BUSY; same-ID concurrent -> one native apply'
    })

    await test('dispatch per-task model: new-session tasks apply models; existing target preserves; target+model rejected per-task; replay safe; default untouched', async () => {
      const nativeBefore = JSON.stringify(controller.catalog.default)
      const existing = await createViaBridge(newCwd('dispatch-existing'), 'Dispatch Existing', { model: modelSelection('mock-alpha', 'alpha-default', 'high') })
      const existingReq = `model-dispatch-existing-${Date.now()}`
      await sendWait(existing.sessionId, 'existing base', existingReq, 10)
      const cwds = [newCwd('dispatch-m1'), newCwd('dispatch-m2')]
      const tasks = [
        { requestId: `model-dispatch-1-${Date.now()}`, cwd: cwds[0], sessionTitle: 'Dispatch M1', text: 'dispatch model 1', model: modelSelection('mock-alpha', 'alpha-fast', 'low') },
        { requestId: `model-dispatch-2-${Date.now()}`, cwd: cwds[1], sessionTitle: 'Dispatch M2', text: 'dispatch model 2', model: modelSelection('mock-beta', 'beta-pro', 'max') },
        { requestId: `model-dispatch-target-${Date.now()}`, target: existing.sessionId, text: 'existing target no model' },
        { requestId: `model-dispatch-bad-${Date.now()}`, target: existing.sessionId, text: 'existing target with model', model: modelSelection('mock-alpha', 'alpha-fast') },
      ]
      const createsBefore = controller.creates.length
      const dispatch = await call('dispatch', { tasks })
      assert.equal(dispatch.status, 200, dispatch.text)
      assert.equal(dispatch.json.okCount, 3)
      assert.equal(dispatch.json.errorCount, 1)
      const bad = dispatch.json.tasks.find((t) => t.requestId === tasks[3].requestId)
      assert.equal(bad.ok, false)
      assert.equal(bad.error.code, 'MODEL_SWITCH_REQUIRES_EXPLICIT')
      const targetTask = dispatch.json.tasks.find((t) => t.requestId === tasks[2].requestId)
      assert.equal(targetTask.ok, true)
      assert.equal(targetTask.sessionId, existing.sessionId)
      const newTasks = dispatch.json.tasks.filter((t) => t.ok && t.createRequestId !== undefined && (t.requestId === tasks[0].requestId || t.requestId === tasks[1].requestId))
      assert.equal(newTasks.length, 2)
      assert.equal(newTasks[0].model.defaultSource, 'task')
      assert.equal(newTasks[0].model.resolved.model, 'alpha-fast')
      assert.equal(newTasks[1].model.resolved.model, 'beta-pro')
      assert.equal(newTasks[1].model.resolved.reasoningEffort, 'max')
      assert.equal(newTasks[0].model.matched, true)
      assert.equal(controller.creates.length, createsBefore + 2)
      // Replay: no new creates/selections; same tasks ok; bad task still rejected.
      const selectCallsBeforeReplay = controller.selectCalls.length
      const createsBeforeReplay = controller.creates.length
      const replay = await call('dispatch', { tasks })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.okCount, 3)
      assert.equal(replay.json.errorCount, 1)
      assert.equal(controller.creates.length, createsBeforeReplay, 'dispatch replay must not create again')
      assert.equal(controller.selectCalls.length, selectCallsBeforeReplay, 'dispatch replay must not reapply model selection')
      // Wait/collect new tasks and verify actual headers; existing target kept beta? existing target had default alpha-default (no model).
      const [d1, d2] = await Promise.all([
        sendWait(newTasks[0].sessionId, 'dispatch model 1', tasks[0].requestId, 10),
        sendWait(newTasks[1].sessionId, 'dispatch model 2', tasks[1].requestId, 10),
      ])
      assert.equal(d1.json.status, 'completed')
      assert.equal(d2.json.status, 'completed')
      const st1 = await call('request', { requestId: tasks[0].requestId })
      const st2 = await call('request', { requestId: tasks[1].requestId })
      assert.equal(st1.json.model.native.actual.model, 'alpha-fast')
      assert.equal(st1.json.model.native.actual.reasoningEffort, 'low')
      assert.equal(st2.json.model.native.actual.model, 'beta-pro')
      assert.equal(st2.json.model.native.actual.reasoningEffort, 'max')
      // Existing target's model was not changed by the target task (actual remains alpha-default) or by the rejected target+model task.
      const targetDone = await sendWait(existing.sessionId, 'existing target no model', tasks[2].requestId, 10)
      assert.equal(targetDone.json.status, 'completed')
      const targetStatus = await call('request', { requestId: tasks[2].requestId })
      assert.equal(targetStatus.json.model.native.actual.model, 'alpha-default')
      assert.equal(JSON.stringify(controller.catalog.default), nativeBefore)
      return 'dispatch new tasks alpha-fast/low + beta-pro/max; target task preserved; target+model rejected; replay no dup apply; actual readback verified'
    })

    await test('persistence/replay + corrupt model store fail closed: selected model replay after restart without reapply; corrupt store rejects new selects', async () => {
      const created = await createViaBridge(newCwd('persist-model'), 'Persist Model')
      const switchId = `model-persist-${Date.now()}`
      const payload = { requestId: switchId, target: created.sessionId, model: modelSelection('mock-beta', 'beta-pro', 'max') }
      const selected = await call('select-model', payload)
      assert.equal(selected.status, 200, selected.text)
      const callsBefore = controller.selectCalls.length
      // Restart bridge on the same data dir; model-selection record + session events persist.
      bridge.dispose()
      bridge = await startBridgeWithDispose({ config: { defaultModel: { provider: 'mock-alpha', model: 'alpha-fast' } } })
      const replay = await call('select-model', payload)
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.replay, true)
      assert.equal(replay.json.matched, true)
      assert.equal(controller.selectCalls.length, callsBefore, 'restart replay must not reapply native selection')
      const createReplay = await call('create', { requestId: `model-replay-create-${Date.now()}`, cwd: newCwd('replay-placeholder') })
      assert.equal(createReplay.status, 200)
      // Corrupt model store in a separate data dir: select-model fails closed; models/doctor remain readable.
      const corruptDir = join(tmpRoot, 'corrupt-model-data')
      writePreflight(corruptDir)
      writeFileSync(join(corruptDir, 'model-requests.json'), '{not valid json', 'utf8')
      const corruptBridge = await startBridgeWithDispose({ dir: corruptDir })
      const previous = bridge
      bridge = corruptBridge
      try {
        const rejected = await call('select-model', { requestId: `model-corrupt-${Date.now()}`, target: created.sessionId, model: modelSelection('mock-alpha', 'alpha-fast', 'low') })
        assert.equal(rejected.status, 503, rejected.text)
        assert.equal(rejected.json.error.code, 'MODEL_STORE_UNAVAILABLE')
        const models = await call('models', {})
        assert.equal(models.status, 200, models.text)
        assert.equal(models.json.nativeDefault.model, 'alpha-default')
        const doctor = await call('doctor', {})
        assert.equal(doctor.status, 200, doctor.text)
        assert.equal(doctor.json.stores.modelStoreCorrupt, true)
        assert.equal(doctor.json.ready.models, true, 'models catalog still readable; store corruption is scoped')
      } finally {
        bridge.dispose()
        bridge = previous
      }
      return 'selected record replay after restart (0 extra native selections); corrupt model store rejects selects with MODEL_STORE_UNAVAILABLE while models/doctor remain readable'
    })

    await test('client CLI: discover, models, create/select-model flags, dispatch model, token never printed', async () => {
      const help = await runClient(['--help'])
      assert.equal(help.code, 0, help.stderr || help.stdout)
      assert.ok(help.stdout.includes('select-model'))
      assert.ok(help.stdout.includes('subscribe'))
      const discover = await runClient(['discover'])
      assert.equal(discover.code, 0, discover.stderr || discover.stdout)
      assert.equal(discover.parsed.found, true)
      assert.equal(discover.parsed.tokenPresent, true)
      assert.equal(discover.stdout.includes(bridge.token), false, 'token must never be printed')
      const models = await runClient(['models'])
      assert.equal(models.code, 0, models.stderr || models.stdout)
      assert.equal(models.parsed.defaultSource, 'plugin')
      assert.equal(models.parsed.effectiveDefault.model, 'alpha-fast')
      assert.equal(models.stdout.includes(bridge.token), false)
      const cwd = newCwd('cli-model')
      const create = await runClient(['create', '--request-id', `model-cli-create-${Date.now()}`, '--cwd', cwd, '--session-title', 'CLI Model', '--model-provider', 'mock-beta', '--model', 'beta-pro', '--model-reasoning-effort', 'max'])
      assert.equal(create.code, 0, create.stderr || create.stdout)
      assert.equal(create.parsed.model.resolved.model, 'beta-pro')
      assert.equal(create.parsed.model.resolved.reasoningEffort, 'max')
      assert.equal(create.stdout.includes(bridge.token), false)
      const switchRes = await runClient(['select-model', '--request-id', `model-cli-switch-${Date.now()}`, '--id', create.parsed.sessionId, '--model-provider', 'mock-alpha', '--model', 'alpha-fast', '--model-reasoning-effort', 'low', '--expected-provider', 'mock-beta', '--expected-model', 'beta-pro', '--expected-reasoning-effort', 'max'])
      assert.equal(switchRes.code, 0, switchRes.stderr || switchRes.stdout)
      assert.equal(switchRes.parsed.matched, true)
      assert.equal(switchRes.parsed.native.effectiveNext.model, 'alpha-fast')
      // Dispatch with model via request file.
      const dispatchCwd = newCwd('cli-dispatch-model')
      const taskReq = `model-cli-dispatch-${Date.now()}`
      const file = join(tmpRoot, 'cli-model-dispatch.json')
      writeFileSync(file, JSON.stringify({ tasks: [{ requestId: taskReq, cwd: dispatchCwd, text: 'cli dispatch model', model: { provider: 'mock-beta', model: 'beta-pro' } }] }), 'utf8')
      const dispatched = await runClient(['dispatch', '--request-file', file])
      assert.equal(dispatched.code, 0, dispatched.stderr || dispatched.stdout)
      assert.equal(dispatched.parsed.okCount, 1)
      assert.equal(dispatched.parsed.tasks[0].model.resolved.model, 'beta-pro')
      assert.equal(dispatched.parsed.tasks[0].model.resolved.reasoningEffort, 'high')
      return 'CLI discover/models/create/select-model/dispatch with model; token absent from output; discover finds canonical local endpoint/token'
    })

    if (REPORT_PATH) {
      try {
        mkdirSync(resolve(REPORT_PATH, '..'), { recursive: true })
        writeFileSync(REPORT_PATH, `${JSON.stringify({
          schema: 1, generatedAt: new Date().toISOString(),
          evidence: 'mock-only native model catalog/create/dispatch/select-model tests; NOT live acceptance',
          mockOnly: true, liveModelExecuted: false, liveHostTouched: false,
          plugin: { path: 'plugin/dsh-dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(PLUGIN_PATH)).digest('hex') },
          client: { path: 'client/dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(CLIENT_PATH)).digest('hex') },
          testFile: { path: 'test/model-selftest.mjs', sha256: createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex') },
          testsPassed: results.length, results,
        }, null, 2)}\n`, 'utf8')
      } catch (error) { console.error(`warning: could not write MODEL_EVIDENCE_OUT: ${error?.message ?? error}`) }
    }

    return `${results.length} native model selection mock tests passed; no live sessions/models touched`
  } finally {
    bridge.dispose()
    const resolvedRoot = resolve(tmpRoot)
    const resolvedTmp = resolve(tmpdir())
    const parent = resolve(resolvedRoot, '..')
    if (parent === resolvedTmp && resolvedRoot.split(/[\\/]/).at(-1).startsWith('dsh-model-selftest-')) {
      try { rmSync(resolvedRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

run().then((summary) => {
  console.log('')
  console.log(`MODEL SELFTEST PASSED (mock only — NOT live acceptance): ${summary}`)
  process.exit(0)
}).catch((error) => {
  console.error('')
  console.error(`MODEL SELFTEST FAILED${error?.testName ? ` [${error.testName}]` : ''}: ${error?.stack ?? error}`)
  process.exit(1)
})
