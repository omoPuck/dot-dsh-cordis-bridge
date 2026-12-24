#!/usr/bin/env node
/**
 * field-regression-selftest.mjs — mock-only acceptance for the new field-regression requirements:
 *  - no plugin task/concurrency/dispatch caps; durable segmented batches + recovery
 *  - native typed multi-image / docs / text input, model admission, idempotency/conflict
 *  - aborted/failed partial public text, distinct terminal semantics, explicit continue as a new turn
 *  - proactive message_dot tool, durable local cursor/ACK, scope/loop guards, mid-turn long poll,
 *    Dot reply via native queue/steer with inReplyTo, optional disabled-by-default signed forwarder
 *  - two-host explicit routing/isolation (hostId ownership; no migration/duplication)
 * Uses the fake native controller only; NOT live DSH/Dot acceptance and no external network.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createNativeFake, makeHost } from './helpers/native-fake.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')
const PLUGIN_PATH = resolve(ROOT, 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(ROOT, 'client', 'dot-bridge.mjs')
const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { apply, __test } = plugin

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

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
    verifiedAt: new Date().toISOString(), installer: 'test/field-regression-selftest.mjs (mock preflight)',
  }
  writeFileSync(join(dataDir, __test.PREFLIGHT_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function rawPost(bridge, action, payload, timeoutMs = 30_000) {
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
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('request timeout')) })
    req.on('error', rejectPromise)
    req.end(body)
  })
}

async function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)) }
async function waitFor(fn, { timeoutMs = 8_000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`waitFor timeout: ${label}`)
    await sleep(intervalMs)
  }
}

async function run() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-field-selftest-'))
  const results = []
  let seq = 0
  const id = (prefix) => `${prefix}-${String(++seq).padStart(4, '0')}-${randomUUID().slice(0, 8)}`
  const dataDir = join(tmpRoot, 'dsh-home', 'data', 'dot-dsh-bridge')
  const allowedRoot = join(tmpRoot, 'workspaces')
  mkdirSync(allowedRoot, { recursive: true })
  const controller = createNativeFake()
  let bridge
  const bridgesToDispose = []
  let clientSeq = 0

  async function startBridgeInstance(ctrl, dir, config = {}) {
    writePreflight(dir)
    const { ctx, host } = makeHost(ctrl, { subscription: true, tools: true })
    const disposers = []
    const originalEffect = host.effect.bind(host)
    host.effect = (fn) => {
      const d = originalEffect(fn)
      if (typeof d === 'function') disposers.push(d)
      return d
    }
    apply(ctx, {
      dataDir: dir,
      denySessionIds: [],
      artifactsEnabled: true,
      artifactSettleMs: 40,
      allowedWorkspaceRoots: [allowedRoot],
      allowedOutputRoots: [allowedRoot],
      allowedInputRoots: [allowedRoot],
      allowWorkspaceCreation: true,
      ...config,
    })
    const endpointFile = join(dir, 'endpoint.json')
    const deadline = Date.now() + 5000
    while (!existsSync(endpointFile) && Date.now() < deadline) await sleep(20)
    assert.ok(existsSync(endpointFile), 'endpoint.json should exist')
    const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'))
    const token = readFileSync(join(dir, 'token'), 'utf8').trim()
    const instance = {
      endpoint, token, dir, controller: ctrl,
      call: async (action, payload, timeoutMs) => {
        const response = await rawPost(instance, action, payload, timeoutMs)
        return { ...response, json: response.json?.ok === true ? response.json.value : response.json }
      },
      dispose() {
        for (const d of disposers.splice(0).reverse()) { try { d() } catch { /* ignore */ } }
        const file = join(dir, 'endpoint.json')
        try {
          if (existsSync(file)) {
            const parsed = JSON.parse(readFileSync(file, 'utf8'))
            if (parsed.pid === process.pid) rmSync(file, { force: true })
          }
        } catch { /* ignore */ }
      },
    }
    bridgesToDispose.push(instance)
    return instance
  }

  function runClient(args, env = {}, { timeoutMs = 45_000 } = {}) {
    const outFile = join(tmpRoot, `client-${++clientSeq}.out`)
    const errFile = join(tmpRoot, `client-${clientSeq}.err`)
    const fdOut = openSync(outFile, 'w')
    const fdErr = openSync(errFile, 'w')
    return new Promise((resolvePromise) => {
      const child = spawn(process.execPath, [CLIENT_PATH, ...args], {
        cwd: ROOT, windowsHide: true, stdio: ['ignore', fdOut, fdErr],
        env: { ...process.env, ...env },
      })
      const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, timeoutMs)
      child.on('error', (error) => {
        clearTimeout(timer); closeSync(fdOut); closeSync(fdErr)
        resolvePromise({ code: -1, stdout: '', stderr: String(error), parsed: undefined })
      })
      child.on('exit', (code) => {
        clearTimeout(timer); closeSync(fdOut); closeSync(fdErr)
        const stdout = readFileSync(outFile, 'utf8')
        const stderr = readFileSync(errFile, 'utf8')
        let parsed
        try { parsed = JSON.parse(stdout) } catch { parsed = undefined }
        resolvePromise({ code, stdout, stderr, parsed })
      })
    })
  }

  async function test(name, fn) {
    const startedAt = Date.now()
    try {
      const note = await fn()
      results.push({ name, ok: true, note: note ?? '' })
      console.log(`[PASS] ${name}${note ? ` — ${note}` : ''} (${Date.now() - startedAt}ms)`)
    } catch (error) {
      results.push({ name, ok: false, error: error?.stack ?? String(error) })
      console.error(`[FAIL] ${name}`)
      console.error(error?.stack ?? error)
      throw error
    }
  }

  const call = (...args) => bridge.call(...args)
  async function createSession(cwd, title, model) {
    const res = await call('create', { requestId: id('create'), cwd, sessionTitle: title, createWorkspace: true, ...(model !== undefined ? { model } : {}) })
    assert.equal(res.status, 200, res.text)
    assert.equal(res.json.created, true)
    return res.json
  }
  async function runToIdle(sessionId, timeoutMs = 8000, ctrl = controller) {
    await waitFor(() => {
      const session = ctrl.sessions.get(sessionId)
      return session !== undefined && session.running === false && session.inbox['next-turn'].length === 0 && session.inbox['next-step'].length === 0
    }, { timeoutMs, label: `session ${sessionId} idle` })
  }

  try {
    console.log('== field regression selftest (mock only; not live acceptance) ==')
    console.log('workspace:', tmpRoot)
    console.log('plugin   :', PLUGIN_PATH)
    console.log('')

    bridge = await startBridgeInstance(controller, dataDir, { hostLabel: 'field-test-main' })
    const status0 = await call('status', {})
    assert.equal(status0.status, 200, status0.text)
    assert.ok(/^host-[0-9a-f-]{36}$/.test(status0.json.hostInfo.hostId))
    assert.equal(status0.json.hostInfo.hostLabel, 'field-test-main')
    assert.equal(status0.json.messageForwarder.enabled, false)
    assert.equal(status0.json.messageForwarder.mode, 'disabled')
    assert.equal(status0.json.messageToolRegistered, true, 'message_dot must be registered via ctx.tools')
    assert.equal(status0.json.messageProtocol, 1)

    // ---------------------------------------------------------------------
    // 1. Unlimited logical dispatch: 12+2 tasks, two segments, replay/conflict, restart recovery
    // ---------------------------------------------------------------------
    await test('unlimited logical dispatch: 12-task segment + second segment under one batchId; no DISPATCH_LIMIT; replay/conflict; dispatch-status survives restart', async () => {
      const cwdA = join(allowedRoot, 'dispatch-field-a')
      mkdirSync(cwdA, { recursive: true })
      const cwds = Array.from({ length: 12 }, (_, i) => join(cwdA, `task-${i}`))
      const batchId = id('batch-field')
      const tasks = cwds.map((cwd, i) => ({ requestId: id(`d-task-${i}`), cwd, sessionTitle: `field-dispatch-${i}`, text: `field dispatch work ${i}`, createWorkspace: true }))
      const createsBefore = controller.creates.length
      const promptsBefore = controller.prompts.filter((p) => p.duplicate !== true).length
      const first = await call('dispatch', { batchId, tasks })
      assert.equal(first.status, 200, first.text)
      assert.equal(first.json.dispatch, true)
      assert.equal(first.json.batchId, batchId)
      assert.equal(first.json.correlationId, batchId)
      assert.equal(first.json.batchSegmentIndex, 1)
      assert.equal(first.json.batchSegmentReplay, false)
      assert.equal(first.json.taskCount, 12)
      assert.equal(first.json.okCount, 12, first.text)
      assert.equal(first.json.errorCount, 0)
      assert.equal(first.json.batchTaskCount, 12)
      assert.equal(first.json.hostInfo.hostId, status0.json.hostInfo.hostId)
      assert.equal(controller.creates.length, createsBefore + 12)
      assert.equal(controller.prompts.filter((p) => p.duplicate !== true).length, promptsBefore + 12)
      for (const t of first.json.tasks) {
        assert.equal(t.ok, true, JSON.stringify(t))
        assert.equal(t.batchReplay, false)
        assert.ok(t.sessionId)
      }
      for (const t of first.json.tasks) await runToIdle(t.sessionId)

      const batchStatus1 = await call('dispatch-status', { batchId })
      assert.equal(batchStatus1.status, 200, batchStatus1.text)
      assert.equal(batchStatus1.json.taskCount, 12)
      assert.equal(batchStatus1.json.segmentCount, 1)
      assert.equal(batchStatus1.json.tasks.every((t) => t.sendState !== null && t.createState === 'created'), true)
      assert.equal(batchStatus1.json.hostInfo.hostId, status0.json.hostInfo.hostId)

      // Second finite transport segment under the same logical batch: 2 addenda to existing sessions.
      const target = first.json.tasks[0].sessionId
      const segment2 = [
        { requestId: id('d-seg2-a'), target, text: 'segment two addendum A' },
        { requestId: id('d-seg2-b'), target: first.json.tasks[1].sessionId, text: 'segment two addendum B' },
      ]
      const promptsBeforeSeg2 = controller.prompts.filter((p) => p.duplicate !== true).length
      const second = await call('dispatch', { batchId, tasks: segment2 })
      assert.equal(second.status, 200, second.text)
      assert.equal(second.json.batchSegmentIndex, 2)
      assert.equal(second.json.batchSegmentReplay, false)
      assert.equal(second.json.batchTaskCount, 14)
      assert.equal(second.json.batchSegmentCount, 2)
      assert.equal(second.json.okCount, 2, second.text)
      assert.equal(controller.prompts.filter((p) => p.duplicate !== true).length, promptsBeforeSeg2 + 2)
      for (const t of second.json.tasks) await runToIdle(t.sessionId)

      // Replay the first segment: all 12 tasks are batch replays; no new creates/prompts; no new segment.
      const createsBeforeReplay = controller.creates.length
      const promptsBeforeReplay = controller.prompts.filter((p) => p.duplicate !== true).length
      const replay = await call('dispatch', { batchId, tasks })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.batchSegmentReplay, true)
      assert.equal(replay.json.batchSegmentIndex, 2)
      assert.equal(replay.json.batchTaskCount, 14)
      assert.equal(replay.json.okCount, 12, replay.text)
      assert.equal(replay.json.tasks.every((t) => t.batchReplay === true), true)
      assert.equal(controller.creates.length, createsBeforeReplay, 'batch replay must not native-create again')
      assert.equal(controller.prompts.filter((p) => p.duplicate !== true).length, promptsBeforeReplay, 'batch replay must not prompt again')

      // Same requestId in the same batch with changed payload is a batch conflict before any task runs.
      const conflictTask = { ...tasks[0], text: 'changed payload for batch conflict' }
      const conflict = await call('dispatch', { batchId, tasks: [conflictTask] })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'DISPATCH_BATCH_TASK_CONFLICT')
      assert.equal(controller.creates.length, createsBeforeReplay)
      assert.equal(controller.prompts.filter((p) => p.duplicate !== true).length, promptsBeforeReplay)

      // Durable batch survives restart; replay still does not duplicate.
      bridge.dispose()
      bridge = await startBridgeInstance(controller, dataDir, { hostLabel: 'field-test-main' })
      const afterRestart = await call('dispatch-status', { batchId })
      assert.equal(afterRestart.status, 200, afterRestart.text)
      assert.equal(afterRestart.json.taskCount, 14)
      assert.equal(afterRestart.json.segmentCount, 2)
      assert.deepEqual(afterRestart.json.segments.map((s) => s.taskIds.length), [12, 2])
      const replayAfterRestart = await call('dispatch', { batchId, tasks: segment2 })
      assert.equal(replayAfterRestart.status, 200, replayAfterRestart.text)
      assert.equal(replayAfterRestart.json.batchSegmentReplay, true)
      assert.equal(replayAfterRestart.json.okCount, 2, replayAfterRestart.text)
      assert.equal(controller.prompts.filter((p) => p.duplicate !== true).length, promptsBeforeReplay, 'restart replay must not prompt again')
      const unknownBatch = await call('dispatch-status', { batchId: id('batch-missing') })
      assert.equal(unknownBatch.status, 404, unknownBatch.text)
      assert.equal(unknownBatch.json.error.code, 'DISPATCH_BATCH_NOT_FOUND')
      return `12+2 tasks in 2 segments, replay/conflict/no-dup, persistent dispatch-status; no plugin task cap`
    })

    // ---------------------------------------------------------------------
    // 2. Native typed multi-image + docs + text; admission; idempotency/conflict
    // ---------------------------------------------------------------------
    const imageDir = join(allowedRoot, 'image-inputs')
    mkdirSync(imageDir, { recursive: true })
    const imgA = join(imageDir, 'a-native.png')
    const imgB = join(imageDir, 'b-native.png')
    const imgC = join(imageDir, 'c-other.png')
    const docFile = join(imageDir, 'notes.txt')
    writeFileSync(imgA, PNG_1X1)
    writeFileSync(imgB, Buffer.concat([PNG_1X1, Buffer.from([1, 2, 3])]))
    writeFileSync(imgC, Buffer.concat([PNG_1X1, Buffer.from([9, 9, 9])]))
    writeFileSync(docFile, 'synthetic document for image+document native input\n', 'utf8')

    await test('native multi-image + document + text: typed image parts admitted into real user/message content; order; replay/conflict; unsupported model & native admission errors; no path-text/read_image fallback', async () => {
      const imgSession = await createSession(join(allowedRoot, 'session-images'), 'field-images')
      const sessionId = imgSession.sessionId
      assert.equal(imgSession.model?.model ?? imgSession.model?.id ?? 'alpha-default', 'alpha-default', 'default mock model supports images')
      const beforeCalls = controller.promptCalls.length
      const beforeAdmissions = controller.imageAdmissions.length
      const requestId = id('img-send')
      const sent = await call('send', {
        target: sessionId, requestId, waitSeconds: 10,
        text: 'Describe the two images and use the document.',
        images: [{ path: imgA, name: 'first.png' }, imgB],
        inputFiles: [{ path: docFile, name: 'notes.txt', as: 'file' }],
      })
      assert.equal(sent.status, 200, sent.text)
      assert.equal(sent.json.status, 'completed', sent.text)
      assert.equal(sent.json.final, true)
      assert.equal(sent.json.partial, false)
      assert.equal(sent.json.deliveryMode, 'send')
      assert.equal(sent.json.inReplyTo, null)
      assert.equal(sent.json.reply, `reply ${controller.sessions.get(sessionId).short} turn 1`)
      assert.ok(sent.json.hostInfo?.hostId)

      const promptCall = controller.promptCalls.slice(beforeCalls).find((c) => c.requestId === requestId)
      assert.ok(promptCall, 'native prompt recorded')
      assert.equal(promptCall.accepted, true)
      assert.equal(promptCall.mode, 'queue')
      const content = promptCall.content
      assert.equal(content.filter((p) => p.type === 'image').length, 2)
      assert.equal(content.filter((p) => p.type === 'file').length, 1)
      assert.equal(content.filter((p) => p.type === 'text').length, 1)
      assert.deepEqual(content.slice(0, 2).map((p) => p.name), ['first.png', 'b-native.png'])
      const serialized = JSON.stringify(content)
      assert.equal(serialized.includes(imgA), false, 'bridge must not send local image path as text/content')
      assert.equal(serialized.includes(imgB), false)
      assert.equal(serialized.includes('read_image'), false)
      assert.equal(content[0].mediaType, 'image/png')
      assert.equal(content[0].data, PNG_1X1.toString('base64'))
      assert.equal(content.filter((p) => p.type === 'image').every((p) => p.data !== undefined && p.mediaType === 'image/png'), true)
      assert.equal(content.find((p) => p.type === 'file').receiptId !== undefined, true)

      assert.equal(controller.imageAdmissions.length, beforeAdmissions + 2)
      const admissions = controller.imageAdmissions.slice(beforeAdmissions)
      assert.deepEqual(admissions.map((a) => a.name), ['first.png', 'b-native.png'])
      const userEvents = controller.sessions.get(sessionId).events.filter((e) => e.type === 'user/message' && e.data?.source?.rpcId === requestId)
      assert.equal(userEvents.length, 1)
      const nativeContent = userEvents[0].data.content
      assert.equal(nativeContent.filter((p) => p.type === 'image').length, 2, 'native user/message carries typed image attachments')
      assert.equal(nativeContent.filter((p) => p.type === 'file').length, 1)
      assert.equal(nativeContent.filter((p) => p.type === 'image').every((p) => p.attachment?.id?.startsWith('sha256:')), true)
      assert.equal(JSON.stringify(nativeContent).includes(imgA), false)
      assert.equal(controller.readImageCalls.length, 0, 'no read_image tool fallback')

      // Same requestId + same payload: terminal replay, no extra prompt/admission/upload.
      const promptsBefore = controller.prompts.length
      const admissionsBefore = controller.imageAdmissions.length
      const replay = await call('send', {
        target: sessionId, requestId, waitSeconds: 10,
        text: 'Describe the two images and use the document.',
        images: [{ path: imgA, name: 'first.png' }, imgB],
        inputFiles: [{ path: docFile, name: 'notes.txt', as: 'file' }],
      })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.replay, true)
      assert.equal(replay.json.status, 'completed')
      assert.equal(replay.json.reply, sent.json.reply)
      assert.equal(controller.prompts.length, promptsBefore, 'replay must not prompt again')
      assert.equal(controller.imageAdmissions.length, admissionsBefore, 'replay must not re-admit images')

      // Same requestId with reordered images or changed bytes is a conflict (order is part of payload hash).
      const conflictOrder = await call('send', {
        target: sessionId, requestId, waitSeconds: 0,
        text: 'Describe the two images and use the document.',
        images: [imgB, { path: imgA, name: 'first.png' }],
        inputFiles: [{ path: docFile, name: 'notes.txt', as: 'file' }],
      })
      assert.equal(conflictOrder.status, 409, conflictOrder.text)
      assert.equal(conflictOrder.json.error.code, 'REQUEST_ID_CONFLICT')
      const conflictContent = await call('send', {
        target: sessionId, requestId, waitSeconds: 0,
        text: 'Describe the two images and use the document.',
        images: [imgA, imgC],
        inputFiles: [{ path: docFile, name: 'notes.txt', as: 'file' }],
      })
      assert.equal(conflictContent.status, 409, conflictContent.text)
      assert.equal(conflictContent.json.error.code, 'REQUEST_ID_CONFLICT')

      // New requestId with reversed order is accepted and preserves the requested order as native content.
      const reversed = await call('send', {
        target: sessionId, requestId: id('img-reversed'), waitSeconds: 10,
        text: 'Reverse order check.',
        images: [imgB, imgA],
      })
      assert.equal(reversed.status, 200, reversed.text)
      assert.equal(reversed.json.status, 'completed')
      const reversedCall = controller.promptCalls.filter((c) => c.requestId === reversed.json.requestId).at(-1)
      assert.deepEqual(reversedCall.content.filter((p) => p.type === 'image').map((p) => p.name), ['b-native.png', 'a-native.png'])

      // Local input validation failures happen before prompt/staging/store mutation.
      const badCases = [
        { images: [{ path: join(imageDir, 'fake.png') }], status: 400, code: 'IMAGE_TYPE_MISMATCH' },
        { images: [{ path: docFile }], status: 400, code: 'IMAGE_UNSUPPORTED_TYPE' },
        { images: [{ path: join(tmpRoot, 'outside.png') }], status: 403, code: 'INPUT_PATH_NOT_AUTHORIZED' },
        { images: [{ path: imgA, extra: 1 }], status: 400, code: 'IMAGES_INVALID' },
      ]
      writeFileSync(join(imageDir, 'fake.png'), 'not a png')
      writeFileSync(join(tmpRoot, 'outside.png'), PNG_1X1)
      const promptsBeforeBad = controller.prompts.length
      for (const bad of badCases) {
        const res = await call('send', { target: sessionId, requestId: id('img-bad'), waitSeconds: 0, text: 'bad image', ...bad })
        assert.equal(res.status, bad.status, `${bad.code}: ${res.text}`)
        assert.equal(res.json.error.code, bad.code, res.text)
      }
      assert.equal(controller.prompts.length, promptsBeforeBad, 'rejected image requests must not prompt')

      // Unsupported model (text-only alpha-fast): explicit IMAGE_MODEL_UNSUPPORTED, no native prompt, no fallback.
      const fastSession = await createSession(join(allowedRoot, 'session-fast'), 'field-fast-image', { provider: 'mock-alpha', model: 'alpha-fast', reasoningEffort: 'low' })
      const callsBeforeFast = controller.promptCalls.length
      const fastRes = await call('send', { target: fastSession.sessionId, requestId: id('img-fast'), waitSeconds: 0, text: 'image on text-only model', images: [imgA] })
      assert.equal(fastRes.status, 400, fastRes.text)
      assert.equal(fastRes.json.error.code, 'IMAGE_MODEL_UNSUPPORTED')
      assert.equal(fastRes.json.error.details.reason, 'MODEL_DOES_NOT_SUPPORT_IMAGES')
      assert.equal(controller.promptCalls.length, callsBeforeFast, 'unsupported model must not reach native prompt')

      // Native admission rejection (e.g. adapter rejects): mapped to clear IMAGE_MODEL_UNSUPPORTED, failed record, no user message.
      const nativeRejectSession = await createSession(join(allowedRoot, 'session-native-reject'), 'field-native-reject')
      const rejectReq = id('img-native-reject')
      controller.setNextPromptError(Object.assign(new Error('Model does not support image input.'), { code: 'session/attachment-invalid', data: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } }))
      const rejectRes = await call('send', { target: nativeRejectSession.sessionId, requestId: rejectReq, waitSeconds: 0, text: 'native reject', images: [imgA] })
      assert.equal(rejectRes.status, 400, rejectRes.text)
      assert.equal(rejectRes.json.error.code, 'IMAGE_MODEL_UNSUPPORTED')
      assert.equal(rejectRes.json.error.details.state, 'failed')
      assert.equal(controller.sessions.get(nativeRejectSession.sessionId).events.some((e) => e.type === 'user/message'), false)
      const rejectStatus = await call('request', { requestId: rejectReq })
      assert.equal(rejectStatus.status, 200, rejectStatus.text)
      assert.equal(rejectStatus.json.state, 'failed')
      assert.equal(rejectStatus.json.errorCode, 'IMAGE_MODEL_UNSUPPORTED')
      return '2 images + doc + text typed natively; attachments in user/message; order/replay/conflict; unsupported model/native admission explicit; no path text'
    })

    // ---------------------------------------------------------------------
    // 3. Aborted partial + failed partial + continue as a new turn
    // ---------------------------------------------------------------------
    await test('aborted turn is distinct (not completed_no_text): committed public partial preserved non-final; stop; continue is a new turn; request/history/event consistent; no hidden reasoning', async () => {
      const cwd = join(allowedRoot, 'session-abort')
      const created = await createSession(cwd, 'field-abort')
      const session = controller.sessions.get(created.sessionId)
      const gate = controller.hold(session, 1, 1)
      session.partialBeforeGate = 'partial public checkpoint: analysis so far'
      const requestId = id('abort-send')
      const p = call('send', { target: created.sessionId, requestId, waitSeconds: 15, text: 'long task with partial output' })
      await waitFor(() => session.events.some((e) => e.type === 'assistant/message' && e.data?.message?.content?.some?.((c) => c.type === 'text' && c.text.includes('partial public checkpoint'))), { label: 'partial assistant commit' })
      assert.equal(session.running, true)
      const stopReq = id('abort-stop')
      const stop = await call('control', { requestId: stopReq, target: created.sessionId, action: 'stop', expectedTurn: 1, waitSeconds: 5 })
      assert.equal(stop.status, 200, stop.text)
      gate.release()
      const res = await p
      assert.equal(res.status, 200, res.text)
      assert.equal(res.json.status, 'aborted', res.text)
      assert.equal(res.json.turnReasonKind, 'aborted')
      assert.equal(res.json.final, false)
      assert.equal(res.json.finalAvailable, false)
      assert.equal(res.json.partial, true)
      assert.equal(res.json.stopped, true)
      assert.equal(res.json.stopCause, 'user')
      assert.equal(res.json.reply, 'partial public checkpoint: analysis so far', 'committed public partial text must be preserved')
      assert.equal(res.json.artifactStatus, 'unavailable')
      assert.equal(res.json.artifactIssues.some((i) => i.code === 'TURN_REASON_NOT_COMPLETED'), true)
      assert.notEqual(res.json.status, 'completed_no_text')

      const stored = await call('request', { requestId })
      assert.equal(stored.status, 200, stored.text)
      assert.equal(stored.json.state, 'aborted')
      assert.equal(stored.json.reply, res.json.reply)
      assert.equal(stored.json.replyAvailable, true)
      assert.equal(stored.json.partial, true)
      assert.equal(stored.json.final, false)
      assert.equal(stored.json.stopped, true)
      assert.equal(stored.json.stopCause, 'user')
      assert.equal(stored.json.errorCode, 'TURN_ABORTED')

      const history = await call('history', { target: created.sessionId, limit: 50 })
      assert.equal(history.status, 200, history.text)
      const assistantTexts = history.json.messages.filter((m) => m.role === 'assistant').map((m) => m.text)
      assert.equal(assistantTexts.includes('partial public checkpoint: analysis so far'), true, 'native history keeps committed public partial text')
      assert.equal(JSON.stringify(history.json).includes('reasoning'), false, 'history must not expose hidden reasoning')
      assert.equal(JSON.stringify(history.json).includes('chain-of-thought'), false)

      const events = await call('completions', { requestId, afterCursor: 0, waitSeconds: 0 })
      assert.equal(events.status, 200, events.text)
      const abortEvents = events.json.events.filter((e) => e.requestId === requestId)
      assert.equal(abortEvents.length, 1)
      assert.equal(abortEvents[0].status, 'aborted')
      assert.equal(abortEvents[0].hostId, status0.json.hostInfo.hostId)
      assert.equal(JSON.stringify(abortEvents[0]).includes('partial public checkpoint'), false, 'completion event stays minimal metadata-only')

      // Continue is an explicit NEW turn/request; it never rewrites the aborted request or resumes the same turn.
      const continueReq = id('abort-continue')
      const cont = await call('send', { target: created.sessionId, requestId: continueReq, waitSeconds: 10, text: 'continue from the checkpoint as a new turn' })
      assert.equal(cont.status, 200, cont.text)
      assert.equal(cont.json.status, 'completed', cont.text)
      assert.equal(cont.json.turn, 2, 'continue must be a new native turn')
      assert.notEqual(cont.json.requestId, requestId)
      assert.notEqual(cont.json.userSeq, res.json.userSeq)
      assert.equal(cont.json.reply, `reply ${session.short} turn 2`)
      assert.equal(cont.json.final, true)
      const oldAgain = await call('request', { requestId })
      assert.equal(oldAgain.json.state, 'aborted')
      assert.equal(oldAgain.json.reply, 'partial public checkpoint: analysis so far')
      return 'aborted/partial kept in send/request/history/event; stop user cause; continue => turn 2 new request; no fake resume'
    })

    await test('failed turn preserves committed partial text (partial=true, final=false), maps retryable rate-limit metadata without raw error text; prompt rejection yields explicit failed state before admission', async () => {
      const cwd = join(allowedRoot, 'session-failed')
      const created = await createSession(cwd, 'field-failed')
      const session = controller.sessions.get(created.sessionId)
      session.partialBeforeGate = 'partial before provider failure'
      session.turnFailure = { reason: { kind: 'error', error: { code: 'RATE_LIMITED', retryable: true, retryAfterMs: 500, message: 'raw secret provider detail DO_NOT_EXPOSE' } } }
      const requestId = id('failed-send')
      const res = await call('send', { target: created.sessionId, requestId, waitSeconds: 10, text: 'task hitting provider rate limit' })
      assert.equal(res.status, 200, res.text)
      assert.equal(res.json.status, 'failed', res.text)
      assert.equal(res.json.turnReasonKind, 'error')
      assert.equal(res.json.final, false)
      assert.equal(res.json.partial, true)
      assert.equal(res.json.reply, 'partial before provider failure')
      assert.equal(res.json.errorCode, 'NATIVE_RATE_LIMITED')
      assert.equal(res.json.retryable, true)
      assert.equal(res.json.retryAfterMs, 500)
      assert.equal(res.json.finalAvailable, false)
      assert.equal(JSON.stringify(res.json).includes('DO_NOT_EXPOSE'), false, 'raw native/provider error text must not leak')
      const stored = await call('request', { requestId })
      assert.equal(stored.json.state, 'failed')
      assert.equal(stored.json.reply, 'partial before provider failure')
      assert.equal(stored.json.errorCode, 'NATIVE_RATE_LIMITED')
      assert.equal(stored.json.retryable, true)
      assert.equal(stored.json.retryAfterMs, 500)
      const events = await call('completions', { requestId, afterCursor: 0, waitSeconds: 0 })
      const failedEvent = events.json.events.find((e) => e.requestId === requestId)
      assert.equal(failedEvent?.status, 'failed')

      // Explicit prompt rejection before admission: failed record, 429 with bounded retry hint, no automatic resend.
      const rejectCreated = await createSession(join(allowedRoot, 'session-prompt-reject'), 'field-prompt-reject')
      const rejectId = id('prompt-reject')
      controller.setNextPromptError(Object.assign(new Error('rate limited raw provider text DO_NOT_EXPOSE'), { code: 'rate-limit', status: 429, retryAfterMs: 250 }))
      const callsBefore = controller.promptCalls.length
      const rejected = await call('send', { target: rejectCreated.sessionId, requestId: rejectId, waitSeconds: 0, text: 'prompt rejected before admission' })
      assert.equal(rejected.status, 429, rejected.text)
      assert.equal(rejected.json.error.code, 'NATIVE_RATE_LIMITED')
      assert.equal(rejected.json.error.details.retryable, true)
      assert.equal(rejected.json.error.details.retryAfterMs, 250)
      assert.equal(rejected.json.error.details.state, 'failed')
      assert.equal(JSON.stringify(rejected.json).includes('DO_NOT_EXPOSE'), false)
      assert.equal(controller.promptCalls.length, callsBefore + 1)
      assert.equal(controller.promptCalls.at(-1).accepted, false)
      assert.equal(controller.prompts.filter((p) => p.requestId === rejectId).length, 0, 'rejected prompt is never accepted or auto-retried')
      const rejectStored = await call('request', { requestId: rejectId })
      assert.equal(rejectStored.json.state, 'failed')
      assert.equal(rejectStored.json.errorCode, 'NATIVE_RATE_LIMITED')
      assert.equal(rejectStored.json.retryable, true)
      assert.equal(rejectStored.json.retryAfterMs, 250)
      return 'failed partial preserved; NATIVE_RATE_LIMITED retryable/backoff; raw error text hidden; prompt rejection explicit failed, no resend'
    })

    // ---------------------------------------------------------------------
    // 4. Proactive message_dot: tool, scope, replay, loop guard, mid-turn inbox/ACK, queue/steer reply
    // ---------------------------------------------------------------------
    const tool = controller.tools.registered.get('message_dot')
    assert.ok(tool, 'message_dot registered through fake ctx.tools')

    await test('message_dot native tool: mid-turn message reaches local inbox before turn end; replay/conflict/scope/turn/kind/text guards; no recursive tasks', async () => {
      const cwd = join(allowedRoot, 'session-message-tool')
      const created = await createSession(cwd, 'field-message-tool')
      const session = controller.sessions.get(created.sessionId)
      const gate = controller.hold(session, 1, 1)
      const workRequest = id('msg-work')
      const work = await call('send', { target: created.sessionId, requestId: workRequest, waitSeconds: 0, text: 'work needing a clarification' })
      assert.equal(work.status, 200, work.text)
      await waitFor(() => session.running && session.events.some((e) => e.type === 'user/message' && e.data?.source?.rpcId === workRequest), { label: 'turn 1 active with bridge user message' })
      const agent = await controller.resolveAgent(created.sessionId)
      const exec = { agent, callId: 'tool-call-1', signal: new AbortController().signal }
      const messageId = id('msg-clarify')

      // Long poll starts while the turn is still held; tool message must arrive before turn end.
      const waitStarted = Date.now()
      const waiter = call('messages', { requestId: workRequest, afterCursor: 0, waitSeconds: 4 }, 8000)
      await sleep(80)
      const toolResult = await tool.execute({ messageId, kind: 'clarification', text: 'Need the owner decision on option A vs B before finalizing.' }, exec)
      assert.equal(toolResult.accepted, true)
      assert.equal(toolResult.duplicate, false)
      assert.equal(toolResult.requestId, workRequest)
      assert.equal(toolResult.turn, 1)
      assert.equal(toolResult.kind, 'clarification')
      assert.equal(toolResult.cursor, 1)
      const polled = await waiter
      const waitedMs = Date.now() - waitStarted
      assert.equal(polled.status, 200, polled.text)
      assert.equal(polled.json.messages.length, 1)
      assert.equal(polled.json.messages[0].messageId, messageId)
      assert.equal(polled.json.messages[0].requestId, workRequest)
      assert.equal(polled.json.messages[0].sessionId, created.sessionId)
      assert.equal(polled.json.messages[0].hostId, status0.json.hostInfo.hostId)
      assert.equal(polled.json.messages[0].kind, 'clarification')
      assert.equal(polled.json.mode, 'native-tool-message')
      assert.equal(polled.json.messageToolRegistered, true)
      assert.equal(waitedMs < 1500, true, `mid-turn message long poll resolved in ${waitedMs}ms while turn was held`)
      assert.equal(session.running, true, 'message arrived while the turn was still running (not at turn/end)')
      assert.equal(session.events.some((e) => e.type === 'turn/end'), false, 'no turn/end yet')
      assert.equal(toolResult.turn, 1, 'no new turn created by messaging')
      assert.equal(controller.creates.length > 0, true)
      const createsBefore = controller.creates.length

      // Exact replay is idempotent; same messageId with different payload conflicts; no new turn/task/prompt.
      const promptsBefore = controller.prompts.filter((p) => p.duplicate !== true).length
      const replay = await tool.execute({ messageId, kind: 'clarification', text: 'Need the owner decision on option A vs B before finalizing.' }, exec)
      assert.equal(replay.duplicate, true)
      assert.equal(replay.cursor, 1)
      await assert.rejects(() => tool.execute({ messageId, kind: 'clarification', text: 'different text with same messageId' }, exec), /MESSAGE_ID_CONFLICT/)
      const list1 = await call('messages', { requestId: workRequest, afterCursor: 0, waitSeconds: 0 })
      assert.equal(list1.json.messages.length, 1)
      assert.equal(list1.json.headCursor, 1)
      assert.equal(controller.creates.length, createsBefore)
      assert.equal(controller.prompts.filter((p) => p.duplicate !== true).length, promptsBefore)

      // Scope/turn/kind/text validation: foreign requestId, wrong turn, bad kind, oversized/control text.
      await assert.rejects(() => tool.execute({ messageId: id('msg-foreign'), kind: 'risk', text: 'x', requestId: id('foreign-request') }, exec), /SCOPE_MISMATCH/)
      await assert.rejects(() => tool.execute({ messageId: id('msg-turn'), kind: 'risk', text: 'x', turn: 9 }, exec), /TURN_MISMATCH/)
      await assert.rejects(() => tool.execute({ messageId: id('msg-kind'), kind: 'secret', text: 'x' }, exec), /BAD_KIND/)
      await assert.rejects(() => tool.execute({ messageId: id('msg-long'), kind: 'risk', text: 'x'.repeat(4001) }, exec), /TEXT_TOO_LONG/)
      await assert.rejects(() => tool.execute({ messageId: id('msg-ctrl'), kind: 'risk', text: 'bad\u0007text' }, exec), /TEXT_INVALID/)
      await assert.rejects(() => tool.execute({ messageId: 'short', kind: 'risk', text: 'x' }, exec), /BAD_MESSAGE_ID/)

      // A turn not created/authorized by the bridge cannot use message_dot (foreign direct native turn).
      const direct = await controller.create({ cwd: join(allowedRoot, 'session-direct-turn') })
      const directSession = controller.sessions.get(direct.sessionId)
      const directGate = controller.hold(directSession, 1, 1)
      await controller.prompt({ sessionId: direct.sessionId, requestId: id('direct-native-rpc'), mode: 'queue', content: [{ type: 'text', text: 'direct native task, not via bridge' }] })
      await waitFor(() => directSession.running && directSession.events.some((e) => e.type === 'turn/start'), { label: 'direct turn active' })
      const directAgent = await controller.resolveAgent(direct.sessionId)
      await assert.rejects(() => tool.execute({ messageId: id('msg-direct'), kind: 'progress', text: 'should be denied' }, { agent: directAgent }), /NOT_AUTHORIZED/)
      directGate.release()
      await waitFor(() => directSession.running === false, { label: 'direct turn done' })

      // Dot reply through native steer while turn 1 is still running, correlated with inReplyTo.
      const createsBeforeReply = controller.creates.length
      const replyReq = id('msg-reply-steer')
      const reply = await call('send', { target: created.sessionId, requestId: replyReq, mode: 'steer', inReplyTo: messageId, text: 'Owner answer: choose option A.', waitSeconds: 0 })
      assert.equal(reply.status, 200, reply.text)
      assert.equal(reply.json.accepted, true)
      assert.equal(reply.json.deliveryMode, 'steer')
      assert.equal(reply.json.inReplyTo, messageId)
      assert.equal(controller.promptCalls.filter((c) => c.requestId === replyReq).at(-1).mode, 'steer')
      assert.equal(controller.creates.length, createsBeforeReply, 'Dot reply must not create a new session/task')
      const replyStored = await call('request', { requestId: replyReq })
      assert.equal(replyStored.status, 200, replyStored.text)
      assert.equal(replyStored.json.deliveryMode, 'steer')
      assert.equal(replyStored.json.inReplyTo, messageId)

      // Release turn 1; the steer reply is delivered as a native message and eventually completes.
      gate.release()
      await waitFor(() => controller.sessions.get(created.sessionId).inbox['next-step'].length === 0 && controller.sessions.get(created.sessionId).events.some((e) => e.type === 'user/message' && e.data?.source?.rpcId === replyReq), { label: 'steer reply delivered' })
      const replyDone = await call('send', { target: created.sessionId, requestId: replyReq, mode: 'steer', inReplyTo: messageId, text: 'Owner answer: choose option A.', waitSeconds: 10 })
      assert.equal(replyDone.status, 200, replyDone.text)
      assert.equal(replyDone.json.status, 'completed', replyDone.text)
      assert.equal(replyDone.json.inReplyTo, messageId)
      assert.equal(replyDone.json.deliveryMode, 'steer')
      // Message store is host-local and cursor still valid after reply; no message store pollution by Dot reply.
      const afterReply = await call('messages', { requestId: workRequest, afterCursor: 0, waitSeconds: 0 })
      assert.equal(afterReply.json.messages.length, 1)
      return `message_dot delivered mid-turn in ${waitedMs}ms (turn held); replay/conflict/scope/turn/kind/text guards; direct turn NOT_AUTHORIZED; steer+inReplyTo reply completed; no new task`
    })

    await test('messages inbox cursor/ACK idempotency and loop guard (50 per request): replay still allowed at guard; ack by id/cursor; unknown IDs reported; no unbounded amplification', async () => {
      const cwd = join(allowedRoot, 'session-message-loop')
      const created = await createSession(cwd, 'field-message-loop')
      const session = controller.sessions.get(created.sessionId)
      const gate = controller.hold(session, 1, 1)
      const workRequest = id('msg-loop-work')
      const work = await call('send', { target: created.sessionId, requestId: workRequest, waitSeconds: 0, text: 'loop guard work' })
      assert.equal(work.status, 200, work.text)
      await waitFor(() => session.running && session.events.some((e) => e.type === 'user/message' && e.data?.source?.rpcId === workRequest), { label: 'loop work turn active' })
      const agent = await controller.resolveAgent(created.sessionId)
      const exec = { agent, callId: 'loop-call', signal: new AbortController().signal }
      const ids = []
      for (let i = 0; i < __test.MESSAGE_MAX_PER_REQUEST; i += 1) {
        const mid = id(`loop-msg-${i}`)
        ids.push(mid)
        const out = await tool.execute({ messageId: mid, kind: i % 2 === 0 ? 'progress' : 'risk', text: `progress ${i}` }, exec)
        // Cursor is global to the host-local inbox (an earlier test already added message cursor 1).
        assert.equal(out.cursor, i + 2)
      }
      const overId = id('loop-msg-over')
      await assert.rejects(() => tool.execute({ messageId: overId, kind: 'progress', text: 'one too many' }, exec), /MESSAGE_LOOP_GUARD/)
      // Exact replay of an existing message remains idempotent even when the guard is reached.
      const replay = await tool.execute({ messageId: ids[0], kind: 'progress', text: 'progress 0' }, exec)
      assert.equal(replay.duplicate, true)
      const page = await call('messages', { requestId: workRequest, afterCursor: 0, waitSeconds: 0, limit: 100 })
      assert.equal(page.status, 200, page.text)
      assert.equal(page.json.messages.length, 50)
      assert.equal(page.json.headCursor, 51)
      assert.equal(page.json.hasMore, false)
      const ackFirst = await call('messages-ack', { messageIds: [ids[0], ids[1], ids[2]] })
      assert.equal(ackFirst.status, 200, ackFirst.text)
      assert.deepEqual(ackFirst.json.newlyAckedMessageIds, [ids[0], ids[1], ids[2]])
      // 50 loop messages - 3 newly acked + the earlier test's still-unacked message = 48 global unacked.
      assert.equal(ackFirst.json.remainingUnacked, 48)
      const ackAgain = await call('messages-ack', { messageIds: [ids[0], ids[1]] })
      assert.deepEqual(ackAgain.json.newlyAckedMessageIds, [])
      assert.deepEqual(ackAgain.json.alreadyAckedMessageIds, [ids[0], ids[1]])
      const ackUnknown = await call('messages-ack', { messageIds: [id('msg-unknown')] })
      assert.equal(ackUnknown.json.unknownMessageIds.length, 1)
      // Up-to-cursor 11 covers this request's cursors 2..11 (10 loop messages; cursor 1 was the prior test's message).
      const ackCursor = await call('messages-ack', { upToCursor: 11 })
      assert.equal(ackCursor.json.remainingUnacked, 40)
      const unacked = await call('messages', { requestId: workRequest, afterCursor: 0, waitSeconds: 0, limit: 100 })
      assert.equal(unacked.json.messages.length, 40)
      assert.equal(unacked.json.messages[0].cursor, 12)
      const allAcked = await call('messages', { requestId: workRequest, afterCursor: 0, waitSeconds: 0, limit: 100, includeAcked: true })
      assert.equal(allAcked.json.messages.length, 50)
      assert.equal(allAcked.json.messages.filter((m) => m.acked === true).length, 10)
      const longOver = await call('messages-ack', { messageIds: Array.from({ length: 101 }, (_, i) => id(`ack-${i}`)) })
      assert.equal(longOver.status, 400, longOver.text)
      assert.equal(longOver.json.error.code, 'MESSAGE_ACK_INVALID')
      const promptsBefore = controller.prompts.filter((p) => p.duplicate !== true).length
      gate.release()
      await runToIdle(created.sessionId)
      assert.equal(controller.prompts.filter((p) => p.duplicate !== true).length, promptsBefore, 'messages/ACK must not prompt or create turns')
      return '50 messages accepted then 51st loop-guarded; duplicate replay allowed; cursor/ACK idempotent; unknown IDs; 40 unacked then 10 acked; no prompts/turns'
    })

    // ---------------------------------------------------------------------
    // 5. Optional forwarder: disabled default, signed bounded retry/ACK, durable crash recovery
    // ---------------------------------------------------------------------
    await test('optional HTTP forwarder: disabled by default (no network); signed event + bounded retry + 2xx Ack; failed delivery bounded; pending outbox resumes after restart', async () => {
      // Default bridge: disabled, a message is created without any forward attempt.
      assert.equal((await call('status', {})).json.messageForwarder.mode, 'disabled')
      const received = []
      const mockServer = createServer((req, res) => {
        const chunks = []
        req.on('data', (chunk) => chunks.push(chunk))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed
          try { parsed = JSON.parse(raw) } catch { parsed = undefined }
          received.push({ headers: req.headers, raw, parsed, at: Date.now() })
          const mode = mockServer.mode
          if (mode === 'fail') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"ok":false}'); return }
          if (mode === 'fail-once' && received.filter((r) => r.parsed?.eventId === parsed?.eventId).length === 1) { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('retry'); return }
          res.writeHead(202, { 'content-type': 'application/json' }); res.end('{"ack":true}')
        })
      })
      mockServer.mode = 'ok'
      await new Promise((r) => mockServer.listen(0, '127.0.0.1', r))
      const port = mockServer.address().port
      const forwardDir = join(tmpRoot, 'forwarder-home', 'data', 'dot-dsh-bridge')
      const forwardAllowed = join(tmpRoot, 'forwarder-workspaces')
      mkdirSync(forwardAllowed, { recursive: true })
      writePreflight(forwardDir)
      mkdirSync(forwardDir, { recursive: true })
      const secret = 'field-forwarder-synthetic-secret-0123456789'
      writeFileSync(join(forwardDir, 'forwarder-secret'), `${secret}\n`, 'utf8')
      const fwdController = createNativeFake()
      const fwdBridge = await startBridgeInstance(fwdController, forwardDir, {
        hostLabel: 'forwarder-host',
        allowedWorkspaceRoots: [forwardAllowed],
        allowedOutputRoots: [forwardAllowed],
        allowedInputRoots: [forwardAllowed],
        messageForwarder: { enabled: true, url: `http://127.0.0.1:${port}/events`, secretFile: 'forwarder-secret', timeoutMs: 800, maxAttempts: 3, retryDelayMs: 120 },
      })
      try {
        const fwdStatus = await fwdBridge.call('status', {})
        assert.equal(fwdStatus.status, 200, fwdStatus.text)
        assert.equal(fwdStatus.json.messageForwarder.enabled, true)
        assert.equal(fwdStatus.json.messageForwarder.mode, 'configured')
        const created = await fwdBridge.call('create', { requestId: id('fwd-create'), cwd: join(forwardAllowed, 'fwd-session'), sessionTitle: 'fwd-session', createWorkspace: true })
        assert.equal(created.status, 200, created.text)
        const fwdSession = fwdController.sessions.get(created.json.sessionId)
        const gate = fwdController.hold(fwdSession, 1, 1)
        const workReq = id('fwd-work')
        const work = await fwdBridge.call('send', { target: created.json.sessionId, requestId: workReq, waitSeconds: 0, text: 'forwarder work' })
        assert.equal(work.status, 200, work.text)
        await waitFor(() => fwdSession.running && fwdSession.events.some((e) => e.type === 'user/message' && e.data?.source?.rpcId === workReq), { label: 'forwarder turn active' })
        const fwdAgent = await fwdController.resolveAgent(created.json.sessionId)
        const fwdTool = fwdController.tools.registered.get('message_dot')
        const firstMessage = id('fwd-msg-1')
        const firstOut = await fwdTool.execute({ messageId: firstMessage, kind: 'progress', text: 'forwarded progress message' }, { agent: fwdAgent })
        assert.equal(firstOut.accepted, true)
        await waitFor(() => fwdBridge.call('status', {}).then((s) => s.json.messageForwarder.delivered >= 1), { timeoutMs: 5000, label: 'forwarder delivered' })
        const delivered = received.filter((r) => r.parsed?.eventId === firstMessage)
        assert.equal(delivered.length, 1)
        const item = delivered[0]
        const ts = item.headers['x-dsh-dot-timestamp']
        const expectedSig = createHmac('sha256', secret).update(`${ts}.${item.raw}`).digest('hex')
        assert.equal(item.headers['x-dsh-dot-signature'], `sha256=${expectedSig}`, 'HMAC-SHA256 signature over timestamp.body')
        assert.equal(item.headers['x-dsh-dot-event-id'], firstMessage)
        assert.equal(item.parsed.protocol, 1)
        assert.equal(item.parsed.hostId, fwdStatus.json.hostInfo.hostId)
        assert.equal(item.parsed.requestId, workReq)
        assert.equal(item.parsed.sessionId, created.json.sessionId)
        assert.equal(item.parsed.turn, 1)
        assert.equal(item.parsed.kind, 'progress')
        assert.equal(item.parsed.text, 'forwarded progress message')
        assert.equal(item.parsed.source, 'dsh-dot-bridge')
        // No token/secret in payload or status.
        assert.equal(JSON.stringify(item.parsed).includes('field-forwarder-synthetic-secret'), false)
        assert.equal(JSON.stringify(fwdStatus.json).includes(secret), false)
        assert.equal(JSON.stringify(fwdStatus.json).includes(String(port)), false, 'forwarder URL is not exposed in status')

        // Fail-once: bounded retry then 2xx Ack (two HTTP attempts for same eventId).
        mockServer.mode = 'fail-once'
        const retryMessage = id('fwd-msg-retry')
        await fwdTool.execute({ messageId: retryMessage, kind: 'decision', text: 'retry me once' }, { agent: fwdAgent })
        await waitFor(() => fwdBridge.call('status', {}).then((s) => s.json.messageForwarder.delivered >= 2), { timeoutMs: 5000, label: 'forwarder retry delivered' })
        const retryAttempts = received.filter((r) => r.parsed?.eventId === retryMessage)
        assert.equal(retryAttempts.length, 2, 'one 503 then one 202 for the same eventId')
        assert.equal((await fwdBridge.call('status', {})).json.messageForwarder.pending, 0)

        // Always-fail: exactly maxAttempts(3) attempts, then durable failed state; no unbounded resend.
        mockServer.mode = 'fail'
        const failMessage = id('fwd-msg-fail')
        const failOut = await fwdTool.execute({ messageId: failMessage, kind: 'risk', text: 'delivery will fail' }, { agent: fwdAgent })
        assert.equal(failOut.accepted, true, 'local inbox acceptance is independent of forwarding')
        await waitFor(() => fwdBridge.call('status', {}).then((s) => s.json.messageForwarder.failed >= 1), { timeoutMs: 5000, label: 'forwarder failed after bounded retries' })
        const failAttempts = received.filter((r) => r.parsed?.eventId === failMessage)
        assert.equal(failAttempts.length, 3, 'bounded to maxAttempts=3')
        assert.equal((await fwdBridge.call('status', {})).json.messageForwarder.failed, 1)
        await sleep(250)
        assert.equal(received.filter((r) => r.parsed?.eventId === failMessage).length, 3, 'no unbounded resend after failed state')
        const localInbox = await fwdBridge.call('messages', { requestId: workReq, afterCursor: 0, waitSeconds: 0 })
        assert.equal(localInbox.json.messages.length, 3, 'local durable inbox still has all 3 messages regardless of forward result')

        // Durable pending outbox recovery: first attempt fails, dispose before the retry timer, restart on
        // the same data dir with the server healthy; startup resumes the pending delivery with the same eventId.
        gate.release()
        await runToIdle(created.json.sessionId, 8000, fwdController)
        const recCreated = await fwdBridge.call('create', { requestId: id('fwd-recover-create'), cwd: join(forwardAllowed, 'fwd-recover-session'), sessionTitle: 'fwd-recover', createWorkspace: true })
        assert.equal(recCreated.status, 200, recCreated.text)
        const recSession = fwdController.sessions.get(recCreated.json.sessionId)
        const recGate = fwdController.hold(recSession, 1, 1)
        const recWork = id('fwd-recover-work')
        const recSend = await fwdBridge.call('send', { target: recCreated.json.sessionId, requestId: recWork, waitSeconds: 0, text: 'recover forward work' })
        assert.equal(recSend.status, 200, recSend.text)
        await waitFor(() => recSession.running && recSession.events.some((e) => e.type === 'user/message' && e.data?.source?.rpcId === recWork), { label: 'recover turn active' })
        mockServer.mode = 'fail'
        const recMessage = id('fwd-msg-recover')
        const recAgent = await fwdController.resolveAgent(recCreated.json.sessionId)
        const recTool = fwdController.tools.registered.get('message_dot')
        await recTool.execute({ messageId: recMessage, kind: 'progress', text: 'should recover after restart' }, { agent: recAgent })
        await waitFor(() => received.filter((r) => r.parsed?.eventId === recMessage).length === 1, { timeoutMs: 3000, label: 'first failing forward attempt' })
        fwdBridge.dispose() // stop while pending/attempts=1 before the retry timer fires
        await sleep(80)
        mockServer.mode = 'ok'
        const recBridge2 = await startBridgeInstance(fwdController, forwardDir, {
          hostLabel: 'forwarder-host',
          allowedWorkspaceRoots: [forwardAllowed], allowedOutputRoots: [forwardAllowed], allowedInputRoots: [forwardAllowed],
          messageForwarder: { enabled: true, url: `http://127.0.0.1:${port}/events`, secretFile: 'forwarder-secret', timeoutMs: 800, maxAttempts: 3, retryDelayMs: 100 },
        })
        await waitFor(() => recBridge2.call('status', {}).then((s) => s.json.messageForwarder.delivered >= 3), { timeoutMs: 5000, label: 'pending outbox recovered after restart' })
        assert.equal(received.filter((r) => r.parsed?.eventId === recMessage).length >= 2, true, 'pending delivery was retried after restart using the same eventId')
        assert.equal((await recBridge2.call('status', {})).json.messageForwarder.delivered, 3)
        assert.equal((await recBridge2.call('status', {})).json.messageForwarder.pending, 0)
        recGate.release()
        await runToIdle(recCreated.json.sessionId, 8000, fwdController)
      } finally {
        try { await new Promise((r) => mockServer.close(r)) } catch { /* ignore */ }
      }
      return 'disabled default; signed event; fail-once retry+2xx ack; 3-attempt bound then failed; local inbox independent; pending outbox resumed after restart'
    })

    await test('forwarder transport security: non-loopback plain HTTP rejected; HTTPS/loopback HTTP only; 302 redirect blocked without sending signed body to another origin', async () => {
      // Config-level policy: external destinations must be HTTPS; plain HTTP is allowed only for explicit loopback mocks.
      const loopbackHttp = __test.normalizeMessageForwarderConfig({ enabled: true, url: 'http://127.0.0.1:40000/events', secretFile: 'forwarder-secret' })
      assert.equal(loopbackHttp.enabled, true, 'explicit 127.0.0.1 HTTP mock is allowed')
      assert.equal(__test.normalizeMessageForwarderConfig({ enabled: true, url: 'http://localhost:40000/events', secretFile: 'forwarder-secret' }).enabled, true)
      assert.equal(__test.normalizeMessageForwarderConfig({ enabled: true, url: 'http://[::1]:40000/events', secretFile: 'forwarder-secret' }).enabled, true)
      const externalHttps = __test.normalizeMessageForwarderConfig({ enabled: true, url: 'https://example.invalid/events', secretFile: 'forwarder-secret' })
      assert.equal(externalHttps.enabled, true, 'HTTPS external destination is allowed by policy (not called in this mock test)')
      const externalHttp = __test.normalizeMessageForwarderConfig({ enabled: true, url: 'http://example.invalid/events', secretFile: 'forwarder-secret' })
      assert.equal(externalHttp.enabled, false, 'plain HTTP to a non-loopback host must be rejected')
      assert.equal(externalHttp.error, 'FORWARDER_HTTP_NOT_ALLOWED')
      assert.equal(__test.normalizeMessageForwarderConfig({ enabled: true, url: 'http://192.0.2.10/events', secretFile: 'forwarder-secret' }).enabled, false)
      assert.equal(__test.normalizeMessageForwarderConfig({ enabled: true, url: 'https://user:pass@example.invalid/events', secretFile: 'forwarder-secret' }).error, 'FORWARDER_URL_INVALID')
      // Default remains disabled; merely constructing a config never enables outbound traffic.
      assert.equal(__test.normalizeMessageForwarderConfig(undefined).enabled, false)

      // Actual bridge with a rejected HTTP destination: forwarder stays disabled with an explicit error; no outbound attempt.
      const blockedDir = join(tmpRoot, 'forwarder-http-blocked', 'data', 'dot-dsh-bridge')
      mkdirSync(blockedDir, { recursive: true })
      writePreflight(blockedDir)
      writeFileSync(join(blockedDir, 'forwarder-secret'), 'field-forwarder-synthetic-secret-0123456789\n', 'utf8')
      const blockedController = createNativeFake()
      const blockedBridge = await startBridgeInstance(blockedController, blockedDir, {
        hostLabel: 'blocked-http-host',
        messageForwarder: { enabled: true, url: 'http://example.invalid/events', secretFile: 'forwarder-secret' },
      })
      try {
        const blockedStatus = await blockedBridge.call('status', {})
        assert.equal(blockedStatus.status, 200, blockedStatus.text)
        assert.equal(blockedStatus.json.messageForwarder.enabled, false)
        assert.equal(blockedStatus.json.messageForwarder.mode, 'disabled')
        assert.equal(blockedStatus.json.messageForwarder.error, 'FORWARDER_HTTP_NOT_ALLOWED')
        assert.equal(blockedStatus.json.messageForwarder.pending, 0)
      } finally {
        blockedBridge.dispose()
      }

      // Redirect test: loopback endpoint answers 302 to a different local origin; fetch redirect:"error" must not follow.
      let redirectHits = 0
      let stealHits = 0
      const stealServer = createServer((req, res) => {
        stealHits += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ack":true}')
      })
      await new Promise((resolvePromise) => stealServer.listen(0, '127.0.0.1', resolvePromise))
      const stealPort = stealServer.address().port
      const redirectServer = createServer((req, res) => {
        redirectHits += 1
        res.writeHead(302, { location: `http://127.0.0.1:${stealPort}/steal` })
        res.end()
      })
      await new Promise((resolvePromise) => redirectServer.listen(0, '127.0.0.1', resolvePromise))
      const redirectPort = redirectServer.address().port
      const redirectDir = join(tmpRoot, 'forwarder-redirect-home', 'data', 'dot-dsh-bridge')
      mkdirSync(redirectDir, { recursive: true })
      writePreflight(redirectDir)
      writeFileSync(join(redirectDir, 'forwarder-secret'), 'field-forwarder-synthetic-secret-0123456789\n', 'utf8')
      const redirectController = createNativeFake()
      const redirectBridge = await startBridgeInstance(redirectController, redirectDir, {
        hostLabel: 'redirect-host',
        messageForwarder: { enabled: true, url: `http://127.0.0.1:${redirectPort}/events`, secretFile: 'forwarder-secret', timeoutMs: 800, maxAttempts: 3, retryDelayMs: 40 },
      })
      try {
        const redirCreated = await redirectBridge.call('create', { requestId: id('redir-create'), cwd: join(allowedRoot, 'redirect-session'), sessionTitle: 'redirect-session', createWorkspace: true })
        assert.equal(redirCreated.status, 200, redirCreated.text)
        const redirSession = redirectController.sessions.get(redirCreated.json.sessionId)
        const redirGate = redirectController.hold(redirSession, 1, 1)
        const redirWork = id('redir-work')
        const redirSend = await redirectBridge.call('send', { target: redirCreated.json.sessionId, requestId: redirWork, waitSeconds: 0, text: 'redirect forward work' })
        assert.equal(redirSend.status, 200, redirSend.text)
        await waitFor(() => redirSession.running && redirSession.events.some((e) => e.type === 'user/message' && e.data?.source?.rpcId === redirWork), { label: 'redirect turn active' })
        const redirAgent = await redirectController.resolveAgent(redirCreated.json.sessionId)
        const redirTool = redirectController.tools.registered.get('message_dot')
        const redirectMessage = id('redir-msg')
        const redirOut = await redirTool.execute({ messageId: redirectMessage, kind: 'progress', text: 'must not follow redirect' }, { agent: redirAgent })
        assert.equal(redirOut.accepted, true)
        await waitFor(() => redirectBridge.call('status', {}).then((s) => s.json.messageForwarder.failed >= 1), { timeoutMs: 5000, label: 'redirect delivery failed closed' })
        const failedStatus = await redirectBridge.call('status', {})
        assert.equal(failedStatus.json.messageForwarder.lastErrorCode, 'REDIRECT_BLOCKED')
        assert.equal(failedStatus.json.messageForwarder.failed, 1)
        assert.equal(redirectHits, 1, 'redirect is a configuration error: no retry attempt')
        assert.equal(stealHits, 0, 'redirect target must never receive the signed body or headers')
        const inbox = await redirectBridge.call('messages', { requestId: redirWork, afterCursor: 0, waitSeconds: 0 })
        assert.equal(inbox.json.messages.length, 1, 'local inbox remains durable/independent after blocked redirect')
        redirGate.release()
        await runToIdle(redirCreated.json.sessionId, 8000, redirectController)
      } finally {
        redirectBridge.dispose()
        try { await new Promise((resolvePromise) => redirectServer.close(resolvePromise)) } catch { /* ignore */ }
        try { await new Promise((resolvePromise) => stealServer.close(resolvePromise)) } catch { /* ignore */ }
      }
      return 'policy: HTTPS external or explicit loopback HTTP only; non-loopback HTTP -> disabled FORWARDER_HTTP_NOT_ALLOWED; 302 -> 1 attempt, REDIRECT_BLOCKED failed, 0 requests to redirect target, inbox intact'
    })

    // ---------------------------------------------------------------------
    // 6. Two-host explicit routing/isolation: hosts registry, --host, hostId ownership, no migration/duplication
    // ---------------------------------------------------------------------
    await test('two-host explicit routing: discover hosts, pinned hostId verification, host-owned session/request/event IDs, no cross-host resolution/migration/duplication, no token leak', async () => {
      const rootA = join(tmpRoot, 'multi', 'host-a')
      const rootB = join(tmpRoot, 'multi', 'host-b')
      const allowedA = join(rootA, 'workspaces')
      const allowedB = join(rootB, 'workspaces')
      mkdirSync(allowedA, { recursive: true })
      mkdirSync(allowedB, { recursive: true })
      const controllerA = createNativeFake()
      const controllerB = createNativeFake()
      // Build two bridges with per-host allowed roots by temporarily reusing startBridgeInstance config roots
      // (global allowedRoot is accepted; host-specific cwd roots are supplied through the controller sessions).
      const dirA = join(rootA, 'data', 'dot-dsh-bridge')
      const dirB = join(rootB, 'data', 'dot-dsh-bridge')
      const bridgeA = await startBridgeInstance(controllerA, dirA, { hostLabel: 'office-pc', allowedWorkspaceRoots: [allowedA], allowedOutputRoots: [allowedA], allowedInputRoots: [allowedA] })
      const bridgeB = await startBridgeInstance(controllerB, dirB, { hostLabel: 'laptop-pc', allowedWorkspaceRoots: [allowedB], allowedOutputRoots: [allowedB], allowedInputRoots: [allowedB] })
      const statusA = await bridgeA.call('status', {})
      const statusB = await bridgeB.call('status', {})
      assert.equal(statusA.status, 200, statusA.text)
      assert.equal(statusB.status, 200, statusB.text)
      const hostIdA = statusA.json.hostInfo.hostId
      const hostIdB = statusB.json.hostInfo.hostId
      assert.notEqual(hostIdA, hostIdB, 'independent hosts have distinct persisted hostIds')
      assert.equal(statusA.json.hostInfo.hostLabel, 'office-pc')
      assert.equal(statusB.json.hostInfo.hostLabel, 'laptop-pc')

      const emptyHome = join(tmpRoot, 'multi', 'empty-dsh-home')
      mkdirSync(emptyHome, { recursive: true })
      const registryFile = join(tmpRoot, 'multi', 'hosts.json')
      const writeRegistry = (pins = {}) => writeFileSync(registryFile, JSON.stringify({
        hosts: [
          { alias: 'office', dataDir: dirA, ...(pins.office !== undefined ? { hostId: pins.office } : {}) },
          { alias: 'laptop', dataDir: dirB, ...(pins.laptop !== undefined ? { hostId: pins.laptop } : {}) },
        ],
      }, null, 2), 'utf8')
      writeRegistry()
      const env = { DSH_HOME: emptyHome, DSH_DOT_HOSTS_FILE: registryFile }
      const hosts = await runClient(['hosts'], env)
      assert.equal(hosts.code, 0, hosts.stderr || hosts.stdout)
      assert.equal(hosts.parsed.ok, true)
      assert.equal(hosts.parsed.hosts.length, 3, 'local + 2 explicit registry aliases')
      const officeRow = hosts.parsed.hosts.find((h) => h.alias === 'office')
      const laptopRow = hosts.parsed.hosts.find((h) => h.alias === 'laptop')
      assert.equal(officeRow.online, true)
      assert.equal(laptopRow.online, true)
      assert.equal(officeRow.hostId, hostIdA)
      assert.equal(laptopRow.hostId, hostIdB)
      assert.equal(officeRow.hostLabel, 'office-pc')
      assert.equal(officeRow.source, 'registry')
      assert.equal(hosts.stdout.includes(bridgeA.token), false, 'token never printed by hosts')
      assert.equal(hosts.stdout.includes(bridgeB.token), false)
      assert.equal(hosts.parsed.mobileNote.includes('cannot directly reach 127.0.0.1'), true)

      const disc = await runClient(['discover', '--host', 'office'], env)
      assert.equal(disc.code, 0, disc.stderr || disc.stdout)
      assert.equal(disc.parsed.hostAlias, 'office')
      assert.equal(disc.parsed.found, true)
      assert.equal(disc.parsed.endpoint.hostId, hostIdA)
      assert.equal(disc.stdout.includes(bridgeA.token), false)

      const unknownHost = await runClient(['status', '--host', 'not-a-host'], env)
      assert.equal(unknownHost.code, 1, unknownHost.stdout)
      assert.equal(unknownHost.parsed.error.code, 'HOST_NOT_FOUND')

      // Create a session/request only on host A via CLI --host; host ownership appears in output.
      const cwdA = join(allowedA, 'path-a')
      const reqA = id('host-a-send')
      const createA = await runClient(['create', '--host', 'office', '--request-id', id('host-a-create'), '--cwd', cwdA, '--session-title', 'host-a-session', '--create-workspace'], env)
      assert.equal(createA.code, 0, createA.stderr || createA.stdout)
      assert.equal(createA.parsed.hostInfo.hostId, hostIdA)
      const sessionA = createA.parsed.sessionId
      const sendA = await runClient(['send', '--host', 'office', '--id', sessionA, '--request-id', reqA, '--text', 'host A work', '--wait', '10'], env)
      assert.equal(sendA.code, 0, sendA.stderr || sendA.stdout)
      assert.equal(sendA.parsed.status, 'completed', sendA.stdout)
      assert.equal(sendA.parsed.hostInfo.hostId, hostIdA)
      const eventA = await waitFor(async () => {
        const ev = await bridgeA.call('completions', { requestId: reqA, afterCursor: 0, waitSeconds: 2 })
        return ev.json.events?.find((e) => e.requestId === reqA)
      }, { timeoutMs: 5000, label: 'host A completion event' })
      assert.equal(eventA.hostId, hostIdA)
      const requestA = await runClient(['request', '--host', 'office', '--request-id', reqA], env)
      assert.equal(requestA.code, 0, requestA.stderr || requestA.stdout)
      assert.equal(requestA.parsed.state, 'completed')
      assert.equal(requestA.parsed.hostInfo.hostId, hostIdA)

      // Host B has no such session/request: no implicit fallback, no migration, no duplicate work on A.
      const promptsA = controllerA.prompts.filter((p) => p.duplicate !== true).length
      const promptsB = controllerB.prompts.filter((p) => p.duplicate !== true).length
      const crossSend = await runClient(['send', '--host', 'laptop', '--id', sessionA, '--request-id', id('host-b-cross'), '--text', 'cross-host probe', '--wait', '1'], env)
      assert.equal(crossSend.code, 2, crossSend.stdout)
      assert.equal(crossSend.parsed.error.code, 'TARGET_NOT_FOUND')
      const crossRequest = await runClient(['request', '--host', 'laptop', '--request-id', reqA], env)
      assert.equal(crossRequest.code, 2, crossRequest.stdout)
      assert.equal(['REQUEST_NOT_FOUND', 'REQUEST_ID_CONFLICT', 'REQUEST_STATE_UNKNOWN'].includes(crossRequest.parsed.error.code), true, crossRequest.stdout)
      const listB = await runClient(['list', '--host', 'laptop'], env)
      assert.equal(listB.code, 0, listB.stderr || listB.stdout)
      assert.equal(Array.isArray(listB.parsed.sessions) ? listB.parsed.sessions.some((s) => s.sessionId === sessionA) : false, false, 'host B list must not contain host A session')
      assert.equal(controllerA.prompts.filter((p) => p.duplicate !== true).length, promptsA, 'cross-host probe must not reach host A')
      assert.equal(controllerB.prompts.filter((p) => p.duplicate !== true).length, promptsB, 'cross-host probe must not create/prompt on host B')
      assert.equal(controllerA.sessions.has(sessionA), true)

      // Same requestId is host-scoped: an independent task on host B may use the same ID without deduping
      // against A, and is clearly owned by host B.
      const reqSame = id('same-id-both-hosts')
      const bCreate = await runClient(['create', '--host', 'laptop', '--request-id', id('host-b-create'), '--cwd', join(allowedB, 'path-b'), '--session-title', 'host-b-session', '--create-workspace'], env)
      assert.equal(bCreate.code, 0, bCreate.stderr || bCreate.stdout)
      const bSend = await runClient(['send', '--host', 'laptop', '--id', bCreate.parsed.sessionId, '--request-id', reqSame, '--text', 'host B work', '--wait', '10'], env)
      assert.equal(bSend.code, 0, bSend.stderr || bSend.stdout)
      assert.equal(bSend.parsed.status, 'completed')
      assert.equal(bSend.parsed.hostInfo.hostId, hostIdB)
      const aSendSame = await runClient(['send', '--host', 'office', '--id', sessionA, '--request-id', reqSame, '--text', 'host A work same id', '--wait', '10'], env)
      assert.equal(aSendSame.code, 0, aSendSame.stderr || aSendSame.stdout)
      assert.equal(aSendSame.parsed.hostInfo.hostId, hostIdA)
      assert.notEqual(aSendSame.parsed.sessionId, bSend.parsed.sessionId)
      assert.equal((await bridgeA.call('request', { requestId: reqSame })).json.sessionId, sessionA)
      assert.equal((await bridgeB.call('request', { requestId: reqSame })).json.sessionId, bCreate.parsed.sessionId)

      // Pinned hostId verification: a registry alias pinned to the wrong host refuses to route before any call.
      writeRegistry({ office: hostIdB, laptop: hostIdA })
      const mismatched = await runClient(['status', '--host', 'office'], env)
      assert.equal(mismatched.code, 1, mismatched.stdout)
      assert.equal(mismatched.parsed.error.code, 'HOST_IDENTITY_MISMATCH')
      const hostsPinned = await runClient(['hosts'], env)
      assert.equal(hostsPinned.code, 0, hostsPinned.stderr || hostsPinned.stdout)
      assert.equal(hostsPinned.parsed.hosts.find((h) => h.alias === 'office').hostIdMatchesPin, false)
      const promptsAAfterPin = controllerA.prompts.filter((p) => p.duplicate !== true).length
      const pinnedSend = await runClient(['send', '--host', 'office', '--id', sessionA, '--request-id', id('pin-refused'), '--text', 'must not route', '--wait', '0'], env)
      assert.equal(pinnedSend.code, 1, pinnedSend.stdout)
      assert.equal(pinnedSend.parsed.error.code, 'HOST_IDENTITY_MISMATCH')
      assert.equal(controllerA.prompts.filter((p) => p.duplicate !== true).length, promptsAAfterPin, 'pinned mismatch must not send')
      writeRegistry()
      return `2 hosts ${hostIdA.slice(0, 12)}…/${hostIdB.slice(0, 12)}… isolated; --host/pins fail closed; hostId in requests/events; no cross-host target/migration/duplication; hosts/discover no token`
    })

    // ---------------------------------------------------------------------
    // 7. Client CLI: --image, --mode/--in-reply-to, messages/messages-ack, dispatch --batch-id/dispatch-status
    // ---------------------------------------------------------------------
    await test('client CLI new surface: --image repeatable native send, --mode/--in-reply-to, messages + messages-ack, dispatch --batch-id + dispatch-status; token never printed', async () => {
      const s = await createSession(join(allowedRoot, 'session-cli-image'), 'field-cli-image')
      const req = id('cli-img-send')
      const sent = await runClient(['send', '--id', s.sessionId, '--request-id', req, '--image', imgA, '--image', imgB, '--text', 'CLI image pair', '--wait', '10'], { DSH_HOME: join(tmpRoot, 'dsh-home') })
      assert.equal(sent.code, 0, sent.stderr || sent.stdout)
      assert.equal(sent.parsed.status, 'completed', sent.stdout)
      assert.equal(sent.parsed.command, 'send')
      assert.equal(sent.stdout.includes(bridge.token), false, 'CLI must never print token')
      const callRec = controller.promptCalls.filter((c) => c.requestId === req).at(-1)
      assert.deepEqual(callRec.content.filter((p) => p.type === 'image').map((p) => p.name), ['a-native.png', 'b-native.png'])

      // Create a held turn and send a steer reply with --mode steer --in-reply-to while running.
      const s2 = await createSession(join(allowedRoot, 'session-cli-steer'), 'field-cli-steer')
      const sess2 = controller.sessions.get(s2.sessionId)
      const gate = controller.hold(sess2, 1, 1)
      const workReq = id('cli-steer-work')
      const work = await call('send', { target: s2.sessionId, requestId: workReq, waitSeconds: 0, text: 'CLI steer work' })
      assert.equal(work.status, 200, work.text)
      await waitFor(() => sess2.running && sess2.events.some((e) => e.type === 'user/message' && e.data?.source?.rpcId === workReq), { label: 'cli steer turn active' })
      const messageId = id('cli-msg-clarify')
      const agent = await controller.resolveAgent(s2.sessionId)
      const toolResult = await tool.execute({ messageId, kind: 'clarification', text: 'CLI clarification message' }, { agent })
      assert.equal(toolResult.accepted, true)
      const msgs = await runClient(['messages', '--request-id', workReq, '--after-cursor', '0', '--wait', '0'], { DSH_HOME: join(tmpRoot, 'dsh-home') })
      assert.equal(msgs.code, 0, msgs.stderr || msgs.stdout)
      assert.equal(msgs.parsed.messages.length, 1)
      assert.equal(msgs.parsed.messages[0].messageId, messageId)
      assert.equal(msgs.stdout.includes(bridge.token), false)
      const ack = await runClient(['messages-ack', '--message-id', messageId], { DSH_HOME: join(tmpRoot, 'dsh-home') })
      assert.equal(ack.code, 0, ack.stderr || ack.stdout)
      assert.deepEqual(ack.parsed.newlyAckedMessageIds, [messageId])
      const steerReq = id('cli-steer-reply')
      const steer = await runClient(['send', '--id', s2.sessionId, '--request-id', steerReq, '--mode', 'steer', '--in-reply-to', messageId, '--text', 'CLI steer answer', '--wait', '0'], { DSH_HOME: join(tmpRoot, 'dsh-home') })
      assert.equal(steer.code, 0, steer.stderr || steer.stdout)
      assert.equal(steer.parsed.status, 'accepted')
      assert.equal(steer.parsed.deliveryMode, 'steer')
      assert.equal(steer.parsed.inReplyTo, messageId)
      gate.release()
      await waitFor(() => sess2.inbox['next-step'].length === 0 && sess2.events.some((e) => e.type === 'user/message' && e.data?.source?.rpcId === steerReq), { label: 'CLI steer delivered' })
      const steerDone = await runClient(['send', '--id', s2.sessionId, '--request-id', steerReq, '--mode', 'steer', '--in-reply-to', messageId, '--text', 'CLI steer answer', '--wait', '10'], { DSH_HOME: join(tmpRoot, 'dsh-home') })
      assert.equal(steerDone.code, 0, steerDone.stderr || steerDone.stdout)
      assert.equal(steerDone.parsed.status, 'completed')
      assert.equal(steerDone.parsed.inReplyTo, messageId)

      // Dispatch via CLI with explicit batchId/segments + dispatch-status.
      const batchId = id('cli-batch')
      const task = { requestId: id('cli-batch-task-1'), cwd: join(allowedRoot, 'cli-batch-cwd'), sessionTitle: 'cli-batch-session', text: 'CLI batch task', createWorkspace: true }
      const file = join(tmpRoot, 'cli-batch.json')
      writeFileSync(file, JSON.stringify({ tasks: [task] }), 'utf8')
      const disp = await runClient(['dispatch', '--request-file', file, '--batch-id', batchId], { DSH_HOME: join(tmpRoot, 'dsh-home') })
      assert.equal(disp.code, 0, disp.stderr || disp.stdout)
      assert.equal(disp.parsed.batchId, batchId)
      assert.equal(disp.parsed.batchSegmentIndex, 1)
      assert.equal(disp.parsed.okCount, 1, disp.stdout)
      const ds = await runClient(['dispatch-status', '--batch-id', batchId], { DSH_HOME: join(tmpRoot, 'dsh-home') })
      assert.equal(ds.code, 0, ds.stderr || ds.stdout)
      assert.equal(ds.parsed.taskCount, 1)
      assert.equal(ds.parsed.tasks[0].requestId, task.requestId)
      assert.equal(ds.parsed.hostInfo.hostId, status0.json.hostInfo.hostId)
      return 'CLI --image (2 native images), --mode steer + --in-reply-to, messages/ack, dispatch --batch-id + dispatch-status; no token in output'
    })

    console.log('')
    console.log(`FIELD REGRESSION SELFTEST PASSED (mock only — NOT live DSH/Dot acceptance): ${results.length} tests passed`)
    if (process.env.FIELD_EVIDENCE_OUT) {
      writeFileSync(process.env.FIELD_EVIDENCE_OUT, JSON.stringify({
        ok: true, mode: 'mock-only', tests: results.length, results,
        notVerified: ['real DSH host plugin loading/restart', 'real native multi-image visual admission/model catalog', 'real Dot cloud wake/phone discovery', 'real MCP Events relay/external forwarder', 'real multi-machine routing'],
        generatedAt: new Date().toISOString(),
      }, null, 2) + '\n', 'utf8')
    }
  } finally {
    for (const item of bridgesToDispose.reverse()) { try { item.dispose() } catch { /* ignore */ } }
    try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

run().catch((error) => { console.error('FIELD REGRESSION SELFTEST FAILED'); console.error(error); process.exitCode = 1 })
