#!/usr/bin/env node
/**
 * completion-selftest.mjs — mock-only native session/event -> durable scoped outbox -> long-poll/ack tests.
 * Verifies event-time push, latency, dedupe, offline recovery, isolation, non-blocking wait, no content leakage,
 * missing-subscription honesty, and corrupt-outbox containment. NOT live Dot wake acceptance.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createNativeFake, makeHost, sleep } from './helpers/native-fake.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_PATH = resolve(HERE, '..', 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(HERE, '..', 'client', 'dot-bridge.mjs')
const REPORT_PATH = process.env.COMPLETION_EVIDENCE_OUT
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
    verifiedAt: new Date().toISOString(), installer: 'test/completion-selftest.mjs (mock preflight)',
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
        resolvePromise({ status: res.statusCode, text, json: json?.ok === true ? json.value : json, endedAt: Date.now() })
      })
    })
    req.on('error', rejectPromise)
    req.end(body)
  })
}

const EVENT_KEYS = new Set(['hostId', 'eventId', 'requestId', 'sessionId', 'status', 'timestamp', 'observedAt', 'cursor', 'turn', 'seq', 'acked', 'ackedAt'])

async function run() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-completion-selftest-'))
  const allowedRoot = join(tmpRoot, 'workspaces')
  mkdirSync(allowedRoot, { recursive: true })
  const controller = createNativeFake()
  const results = []
  let bridge
  let clientSeq = 0
  let cwdSeq = 0
  const dataDir = join(tmpRoot, 'dsh-home', 'data', 'dot-dsh-bridge')

  async function startBridge({ dir = dataDir, subscription = true, config = {} } = {}) {
    writePreflight(dir)
    const hostState = makeHost(controller, { subscription })
    const disposers = []
    const originalEffect = hostState.host.effect.bind(hostState.host)
    hostState.host.effect = (fn) => {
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
    while (!existsSync(endpointFile) && Date.now() < deadline) await sleep(20)
    assert.ok(existsSync(endpointFile), 'endpoint.json should exist')
    const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'))
    const token = readFileSync(join(dir, 'token'), 'utf8').trim()
    let disposed = false
    return {
      endpoint, token, dir,
      dispose() {
        if (disposed) return
        disposed = true
        for (const d of disposers.splice(0).reverse()) { try { d() } catch { /* ignore */ } }
        for (const d of hostState.dispatchers.splice(0)) { try { d() } catch { /* ignore */ } }
      },
    }
  }

  const call = async (action, payload) => rawPost(bridge, action, payload)

  function callAsync(action, payload) {
    let settled = false
    const promise = call(action, payload).then((value) => { settled = true; return value })
    return { promise, isSettled: () => settled }
  }

  function runClient(args, { timeoutMs = 30_000 } = {}) {
    const outFile = join(tmpRoot, `client-completion-${++clientSeq}.out`)
    const errFile = join(tmpRoot, `client-completion-${clientSeq}.err`)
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

  async function createSession(cwd, title) {
    const res = await call('create', { requestId: `comp-create-${cwdSeq}-${Math.random().toString(16).slice(2, 8)}`, cwd, sessionTitle: title })
    assert.equal(res.status, 200, res.text)
    return res.json
  }

  bridge = await startBridge()
  let doctor0

  try {
    console.log('== completion event selftest (mock push only; no Dot wake claim) ==')
    console.log('workspace:', tmpRoot)
    console.log('')

    await test('preflight: native session/event subscription reported available; no events fabricated before a turn ends', async () => {
      const doctor = await call('doctor', {})
      assert.equal(doctor.status, 200, doctor.text)
      assert.equal(doctor.json.completionPush, true)
      assert.equal(doctor.json.completionMode, 'native-session-event-push')
      assert.equal(doctor.json.completionOutboxAvailable, true)
      assert.equal(doctor.json.ready.completions, true)
      assert.equal(doctor.json.completionOutboxCount, 0)
      const status = await call('status', {})
      assert.equal(status.json.completionMode, 'native-session-event-push')
      const empty = await call('completions', { afterCursor: 0, waitSeconds: 0 })
      assert.equal(empty.status, 200, empty.text)
      assert.deepEqual(empty.json.events, [])
      assert.equal(empty.json.headCursor, 0)
      assert.equal(empty.json.timedOut, false)
      return 'doctor/status advertise subscription-backed completion mode; empty outbox returns no fabricated event'
    })

    await test('event-time push: held turn -> long-poll wakes on native turn/end with minimal metadata; latency measured; no content/path/reply/reasoning leaked', async () => {
      const created = await createSession(newCwd('push'), 'Push Session')
      const session = controller.sessions.get(created.sessionId)
      const gate = controller.hold(session, 1, 1)
      const reqId = `comp-push-${Date.now()}`
      const promptText = 'CONFIDENTIAL_PROMPT_COMPLETION_ONE'
      const sent = await call('send', { target: created.sessionId, text: promptText, requestId: reqId, waitSeconds: 0 })
      assert.equal(sent.status, 200, sent.text)
      assert.equal(sent.json.status, 'accepted')
      while (!session.running || session.activeTurn !== 1) await sleep(10)
      const longPollStarted = Date.now()
      const pending = callAsync('completions', { afterCursor: 0, requestId: reqId, waitSeconds: 5 })
      await sleep(120)
      assert.equal(pending.isSettled(), false, 'long-poll must wait while the turn runs')
      const releaseAt = Date.now()
      gate.release()
      const response = await pending.promise
      const latencyMs = response.endedAt - releaseAt
      assert.equal(response.status, 200, response.text)
      assert.equal(response.json.timedOut, false)
      assert.equal(response.json.events.length, 1)
      const event = response.json.events[0]
      assert.deepEqual(Object.keys(event).sort(), [...EVENT_KEYS].sort(), 'event must contain only minimal metadata fields')
      assert.equal(event.requestId, reqId)
      assert.equal(event.sessionId, created.sessionId)
      assert.equal(event.status, 'completed')
      assert.match(event.eventId, /^evt_[0-9a-f]{32}$/)
      assert.ok(Number.isFinite(Date.parse(event.timestamp)))
      assert.ok(Date.parse(event.timestamp) >= longPollStarted - 1000)
      assert.ok(latencyMs < 1500, `event push should wake long-poll promptly, got ${latencyMs}ms`)
      assert.equal(event.acked, false)
      assert.equal(response.json.nextCursor, event.cursor)
      // No content, reply, prompt, path, session title, reasoning, or secrets in event or JSON response.
      const raw = JSON.stringify(event)
      for (const forbidden of [promptText, 'reply ', 'Push Session', allowedRoot, 'reasoning', 'content', 'text', 'path', 'cwd', 'title']) {
        assert.equal(raw.includes(forbidden), false, `event must not leak ${JSON.stringify(forbidden)}`)
      }
      const outboxRaw = readFileSync(join(dataDir, 'completion-outbox.json'), 'utf8')
      assert.equal(outboxRaw.includes(promptText), false, 'outbox must not persist prompt text')
      assert.equal(outboxRaw.includes('reply '), false, 'outbox must not persist reply text')
      assert.equal(outboxRaw.includes(allowedRoot), false, 'outbox must not persist filesystem paths')
      return `push latency ${latencyMs}ms after release; event keys ${Object.keys(event).join(',')}; no prompt/reply/path/content in event or outbox`
    })

    await test('replay/ack: duplicate native delivery dedupes; ack hides unacked replay; includeAcked shows acked; ack is idempotent; unknown IDs reported', async () => {
      const outbox = await call('completions', { afterCursor: 0, waitSeconds: 0 })
      const event = outbox.json.events[0]
      assert.ok(event, 'previous event should be in outbox')
      // Simulate duplicate transport delivery of the exact turn/end event.
      const session = controller.sessions.get(event.sessionId)
      const turnEnd = session.events.find((item) => item.type === 'turn/end' && item.seq === event.seq)
      assert.ok(turnEnd, 'native turn/end should exist for dedupe')
      const before = await call('completions', { afterCursor: 0, waitSeconds: 0 })
      const countBefore = before.json.events.length
      controller.reemit(session, { ...turnEnd })
      const afterDup = await call('completions', { afterCursor: 0, waitSeconds: 0 })
      assert.equal(afterDup.json.events.length, countBefore, 'duplicate native delivery must not create a second outbox event')
      assert.equal(afterDup.json.events[0].eventId, event.eventId)
      // Ack by eventId; unacked replay is empty; includeAcked returns it marked acked.
      const ack1 = await call('completions-ack', { eventIds: [event.eventId] })
      assert.equal(ack1.status, 200, ack1.text)
      assert.deepEqual(ack1.json.newlyAckedEventIds, [event.eventId])
      assert.equal(ack1.json.ackedCount, 1)
      const replay = await call('completions', { afterCursor: 0, waitSeconds: 0 })
      assert.deepEqual(replay.json.events, [], 'acked event must not be replayed as unacked')
      const withAcked = await call('completions', { afterCursor: 0, includeAcked: true, waitSeconds: 0 })
      assert.equal(withAcked.json.events.length, 1)
      assert.equal(withAcked.json.events[0].acked, true)
      assert.ok(Number.isFinite(Date.parse(withAcked.json.events[0].ackedAt)))
      const ack2 = await call('completions-ack', { eventIds: [event.eventId] })
      assert.deepEqual(ack2.json.newlyAckedEventIds, [])
      assert.deepEqual(ack2.json.alreadyAckedEventIds, [event.eventId])
      const unknownId = `evt_${'0'.repeat(32)}`
      const ackUnknown = await call('completions-ack', { eventIds: [unknownId] })
      assert.equal(ackUnknown.status, 200, ackUnknown.text)
      assert.deepEqual(ackUnknown.json.unknownEventIds, [unknownId])
      const badAck = await call('completions-ack', { eventIds: ['not-an-event'] })
      assert.equal(badAck.status, 400, badAck.text)
      assert.equal(badAck.json.error.code, 'COMPLETION_ACK_INVALID')
      const emptyAck = await call('completions-ack', {})
      assert.equal(emptyAck.status, 400, emptyAck.text)
      return 'duplicate reemit kept 1 event; ack replay hidden, includeAcked true, second ack alreadyAcked, unknown ID reported'
    })

    await test('offline client + durable ack across restart: event emitted while no subscriber is stored; ack survives restart; cursor advances', async () => {
      // Ack the previous event, then emit a new event with no waiting subscriber.
      const all0 = await call('completions', { afterCursor: 0, includeAcked: true, waitSeconds: 0 })
      for (const event of all0.json.events.filter((e) => !e.acked)) await call('completions-ack', { eventIds: [event.eventId] })
      const created = await createSession(newCwd('offline-client'), 'Offline Client')
      const reqId = `comp-offline-${Date.now()}`
      const sent = await call('send', { target: created.sessionId, text: 'offline client prompt', requestId: reqId, waitSeconds: 0 })
      assert.equal(sent.status, 200, sent.text)
      // Wait for native turn completion with no subscriber waiting on long-poll.
      const deadline = Date.now() + 5000
      let delivered
      while (Date.now() < deadline) {
        delivered = await call('completions', { requestId: reqId, waitSeconds: 0 })
        if (delivered.json.events.length > 0) break
        await sleep(15)
      }
      assert.equal(delivered.json.events.length, 1)
      const event = delivered.json.events[0]
      const acked = await call('completions-ack', { upToCursor: event.cursor })
      assert.equal(acked.status, 200, acked.text)
      assert.ok(acked.json.newlyAckedEventIds.includes(event.eventId))
      // Restart bridge; outbox + acked set + cursor persist.
      bridge.dispose()
      bridge = await startBridge()
      const afterRestart = await call('completions', { afterCursor: 0, waitSeconds: 0 })
      assert.equal(afterRestart.json.events.some((e) => e.eventId === event.eventId), false, 'acked event must stay acked after restart')
      const withAcked = await call('completions', { afterCursor: 0, includeAcked: true, waitSeconds: 0 })
      const persisted = withAcked.json.events.find((e) => e.eventId === event.eventId)
      assert.ok(persisted, 'acked event should persist for includeAcked/recovery window')
      assert.equal(persisted.acked, true)
      assert.ok(afterRestart.json.headCursor >= event.cursor)
      const replay = await call('completions', { afterCursor: persisted.cursor, waitSeconds: 0 })
      assert.equal(replay.json.events.some((e) => e.eventId === event.eventId), false)
      return 'event stored with client offline; ack upToCursor persisted across restart; cursor-based replay excludes acked event'
    })

    await test('offline recovery while bridge down: native turn ends without listener; restart reconciles unresolved task via inspect and emits once', async () => {
      const created = await createSession(newCwd('offline-bridge'), 'Offline Bridge')
      const session = controller.sessions.get(created.sessionId)
      const gate = controller.hold(session, 1, 1)
      const reqId = `comp-recover-${Date.now()}`
      const sent = await call('send', { target: created.sessionId, text: 'recover after bridge restart', requestId: reqId, waitSeconds: 0 })
      assert.equal(sent.status, 200, sent.text)
      assert.equal(sent.json.status, 'accepted')
      while (!session.running || session.activeTurn !== 1) await sleep(10)
      bridge.dispose()
      // No bridge listener now; release the turn. Native turn/end lands only in the fake's event log/state.
      gate.release()
      const deadline = Date.now() + 5000
      while (session.running && Date.now() < deadline) await sleep(10)
      assert.equal(session.running, false)
      assert.ok(session.events.some((e) => e.type === 'turn/end' && e.data.turn === 1))
      bridge = await startBridge()
      // Startup reconcile is one-shot; completions awaits it.
      const recovered = await call('completions', { afterCursor: 0, requestId: reqId, waitSeconds: 0 })
      assert.equal(recovered.status, 200, recovered.text)
      assert.equal(recovered.json.events.length, 1, 'missed turn/end should be recovered from durable session events')
      const event = recovered.json.events[0]
      assert.equal(event.requestId, reqId)
      assert.equal(event.sessionId, created.sessionId)
      assert.equal(event.status, 'completed')
      assert.equal(event.turn, 1)
      // Recovery is idempotent: calling again / restarting again must not duplicate.
      const again = await call('completions', { afterCursor: 0, requestId: reqId, waitSeconds: 0 })
      assert.equal(again.json.events.length, 1)
      assert.equal(again.json.events[0].eventId, event.eventId)
      const doctor = await call('doctor', {})
      assert.equal(doctor.json.completionRecoveryCompleted, true)
      return `recovered ${reqId} from native turn/end after restart; one event, same eventId on repeat; doctor recovery completed`
    })

    await test('scoping/isolation: only bridge-authorized request IDs in turn windows emit; foreign same-session turns and out-of-scope sessions do not; filters isolate', async () => {
      const beforeAll = await call('completions', { afterCursor: 0, includeAcked: true, waitSeconds: 0 })
      const maxBefore = beforeAll.json.headCursor
      // Authorized session A: bridge send (turn 1), then a foreign direct native prompt (turn 2).
      const a = await createSession(newCwd('scope-a'), 'Scope A')
      const ownReq = `comp-scope-own-${Date.now()}`
      const own = await call('send', { target: a.sessionId, text: 'authorized bridge prompt', requestId: ownReq, waitSeconds: 0 })
      assert.equal(own.status, 200, own.text)
      const foreignReq = `foreign-direct-${Date.now()}`
      await controller.prompt({ sessionId: a.sessionId, requestId: foreignReq, mode: 'queue', content: [{ type: 'text', text: 'FOREIGN_DIRECT_PROMPT' }] })
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const status = await call('request', { requestId: ownReq })
        if (status.json.state === 'completed' && controller.sessions.get(a.sessionId).events.filter((e) => e.type === 'turn/end').length >= 2) break
        await sleep(20)
      }
      // Out-of-scope session not created by bridge, cwd outside allowed roots; direct native prompt.
      const foreignCwd = join(tmpRoot, 'outside-root')
      mkdirSync(foreignCwd, { recursive: true })
      const foreignSession = controller.addSession({ cwd: foreignCwd, title: 'Foreign Outside' })
      const outsideReq = `foreign-outside-${Date.now()}`
      await controller.prompt({ sessionId: foreignSession.sessionId, requestId: outsideReq, mode: 'queue', content: [{ type: 'text', text: 'FOREIGN_OUTSIDE_PROMPT' }] })
      const deadline2 = Date.now() + 5000
      while (foreignSession.running && Date.now() < deadline2) await sleep(20)
      const events = await call('completions', { afterCursor: maxBefore, includeAcked: true, waitSeconds: 0 })
      const ids = events.json.events.map((e) => e.requestId)
      assert.ok(ids.includes(ownReq), 'authorized bridge request must emit')
      assert.equal(ids.includes(foreignReq), false, 'foreign rpcId in same session must not emit')
      assert.equal(ids.includes(outsideReq), false, 'out-of-scope session must not emit')
      for (const event of events.json.events) {
        assert.equal(event.requestId === ownReq || event.requestId === undefined, true)
        assert.notEqual(event.requestId, foreignReq)
        assert.notEqual(event.sessionId, foreignSession.sessionId)
      }
      const filteredOwn = await call('completions', { requestId: ownReq, includeAcked: true, waitSeconds: 0 })
      assert.equal(filteredOwn.json.events.length, 1)
      assert.equal(filteredOwn.json.events[0].requestId, ownReq)
      const filteredForeign = await call('completions', { requestId: foreignReq, includeAcked: true, waitSeconds: 0 })
      assert.equal(filteredForeign.json.events.length, 0)
      const badFilter = await call('completions', { requestId: 'bad id!', waitSeconds: 0 })
      assert.equal(badFilter.status, 400, badFilter.text)
      // No foreign prompt text anywhere in the outbox.
      const outboxRaw = readFileSync(join(dataDir, 'completion-outbox.json'), 'utf8')
      assert.equal(outboxRaw.includes('FOREIGN_DIRECT_PROMPT') || outboxRaw.includes('FOREIGN_OUTSIDE_PROMPT'), false)
      return 'authorized bridge event emitted; foreign same-session + outside-root sessions excluded; requestId filter isolates; invalid filter rejected'
    })

    await test('long-poll isolation/non-blocking: session-B wait does not block status/models/send on A and times out cleanly; A event does not wake B', async () => {
      const b = await createSession(newCwd('wait-b'), 'Wait B')
      const a = await createSession(newCwd('wait-a'), 'Wait A')
      const bPoll = callAsync('completions', { sessionId: b.sessionId, afterCursor: 0, waitSeconds: 1.4 })
      await sleep(80)
      assert.equal(bPoll.isSettled(), false)
      const statusStart = Date.now()
      const status = await call('status', {})
      const models = await call('models', {})
      assert.equal(status.status, 200)
      assert.equal(models.status, 200)
      assert.ok(Date.now() - statusStart < 800, 'status/models must not wait for another session long-poll')
      const aReq = `comp-wait-a-${Date.now()}`
      const aStart = Date.now()
      const aSend = await call('send', { target: a.sessionId, text: 'prompt on A while B waits', requestId: aReq, waitSeconds: 10 })
      assert.equal(aSend.status, 200, aSend.text)
      assert.equal(aSend.json.status, 'completed')
      assert.ok(Date.now() - aStart < 3000, 'send on A must complete while B long-poll is pending')
      const bResult = await bPoll.promise
      assert.equal(bResult.status, 200, bResult.text)
      assert.equal(bResult.json.timedOut, true, 'A event must not satisfy B filter; bounded wait stops waiting')
      assert.deepEqual(bResult.json.events, [])
      assert.ok(bResult.json.waitedMs >= 1200 && bResult.json.waitedMs < 3000, `bounded wait ~1.4s, got ${bResult.json.waitedMs}ms`)
      // B event now arrives and wakes a new long-poll.
      const bReq = `comp-wait-b-${Date.now()}`
      const bGate = controller.hold(controller.sessions.get(b.sessionId), 1, 1)
      const bSend = await call('send', { target: b.sessionId, text: 'prompt on B', requestId: bReq, waitSeconds: 0 })
      assert.equal(bSend.status, 200, bSend.text)
      while (!controller.sessions.get(b.sessionId).running) await sleep(10)
      const bPoll2 = callAsync('completions', { sessionId: b.sessionId, requestId: bReq, afterCursor: 0, waitSeconds: 5 })
      await sleep(100)
      assert.equal(bPoll2.isSettled(), false)
      bGate.release()
      const bEvent = await bPoll2.promise
      assert.equal(bEvent.status, 200, bEvent.text)
      assert.equal(bEvent.json.timedOut, false)
      assert.equal(bEvent.json.events.length, 1)
      assert.equal(bEvent.json.events[0].requestId, bReq)
      // A's event is not in B's filtered response.
      const aEvents = await call('completions', { requestId: aReq, waitSeconds: 0 })
      assert.equal(aEvents.json.events.length, 1)
      return 'B long-poll timed out ~1.4s while status/models/send(A) stayed responsive; A event did not wake B; B event woke B poll'
    })

    await test('control task association + terminal statuses: queue/steer control prompts emit under control requestId; stop emits aborted for the active bridge task', async () => {
      const created = await createSession(newCwd('control-completion'), 'Control Completion')
      const session = controller.sessions.get(created.sessionId)
      const gate = controller.hold(session, 1, 1)
      const sendId = `comp-ctrl-send-${Date.now()}`
      const queueId = `comp-ctrl-queue-${Date.now()}`
      const steerId = `comp-ctrl-steer-${Date.now()}`
      const sent = await call('send', { target: created.sessionId, text: 'control base turn', requestId: sendId, waitSeconds: 0 })
      assert.equal(sent.status, 200, sent.text)
      while (!session.running || session.activeTurn !== 1) await sleep(10)
      const queued = await call('control', { requestId: queueId, action: 'queue', target: created.sessionId, text: 'queued control prompt' })
      assert.equal(queued.status, 200, queued.text)
      const steered = await call('control', { requestId: steerId, action: 'steer', target: created.sessionId, text: 'steer control prompt', expectedTurn: 1 })
      assert.equal(steered.status, 200, steered.text)
      gate.release()
      const deadline = Date.now() + 6000
      let events
      while (Date.now() < deadline) {
        events = await call('completions', { sessionId: created.sessionId, includeAcked: true, waitSeconds: 0 })
        if (events.json.events.some((e) => e.requestId === queueId) && events.json.events.some((e) => e.requestId === sendId && e.turn === 1)) break
        await sleep(25)
      }
      const byReq = new Map(events.json.events.map((e) => [e.requestId, e]))
      assert.equal(byReq.get(sendId).status, 'completed')
      assert.equal(byReq.get(steerId).status, 'completed', 'steer control prompt should complete in the active turn')
      assert.equal(byReq.get(queueId).status, 'completed', 'queued control prompt should complete in the next turn')
      assert.notEqual(byReq.get(steerId).eventId, byReq.get(sendId).eventId)
      assert.ok(byReq.get(queueId).turn > byReq.get(sendId).turn || byReq.get(queueId).turn === 2)
      // Stop: hold a new turn, call control stop, expect aborted completion for the send task (not for the stop op itself).
      const secondSendId = `comp-ctrl-stop-send-${Date.now()}`
      const stopId = `comp-ctrl-stop-${Date.now()}`
      const gate2 = controller.hold(session, 3, 1)
      const secondSend = await call('send', { target: created.sessionId, text: 'turn to stop', requestId: secondSendId, waitSeconds: 0 })
      assert.equal(secondSend.status, 200, secondSend.text)
      while (!session.running || session.activeTurn !== 3) await sleep(10)
      const stopped = await call('control', { requestId: stopId, action: 'stop', target: created.sessionId, expectedTurn: 3, expectedRequestId: secondSendId })
      assert.equal(stopped.status, 200, stopped.text)
      gate2.release()
      const stopDeadline = Date.now() + 5000
      let abortedEvent
      while (Date.now() < stopDeadline) {
        const stopEvents = await call('completions', { requestId: secondSendId, waitSeconds: 0 })
        if (stopEvents.json.events.length > 0) { abortedEvent = stopEvents.json.events[0]; break }
        await sleep(25)
      }
      assert.ok(abortedEvent, 'stopped active task should emit terminal event')
      assert.equal(abortedEvent.status, 'aborted')
      const stopSelf = await call('completions', { requestId: stopId, waitSeconds: 0 })
      assert.equal(stopSelf.json.events.length, 0, 'stop control operation itself has no user turn and must not fabricate an event')
      return 'queue/steer control prompts emitted under their control requestIds; stop emitted aborted for active send task and none for the stop operation'
    })

    await test('missing upstream subscription is honest: no push mode, subscribe/ack return 501, core send/create still work', async () => {
      const noSubDir = join(tmpRoot, 'no-subscription-data')
      const previous = bridge
      bridge = await startBridge({ dir: noSubDir, subscription: false })
      try {
        const doctor = await call('doctor', {})
        assert.equal(doctor.json.completionPush, false)
        assert.equal(doctor.json.completionMode, 'unavailable')
        assert.equal(doctor.json.ready.completions, false)
        assert.equal(doctor.json.completionOutboxAvailable, true)
        const status = await call('status', {})
        assert.equal(status.json.completionPush, false)
        assert.equal(status.json.completionMode, 'unavailable')
        const sub = await call('completions', { waitSeconds: 0 })
        assert.equal(sub.status, 501, sub.text)
        assert.equal(sub.json.error.code, 'COMPLETION_SUBSCRIPTION_UNAVAILABLE')
        const ack = await call('completions-ack', { eventIds: [`evt_${'1'.repeat(32)}`] })
        assert.equal(ack.status, 501, ack.text)
        const cwd = newCwd('no-sub')
        const created = await call('create', { requestId: `comp-nosub-create-${Date.now()}`, cwd, sessionTitle: 'No Sub' })
        assert.equal(created.status, 200, created.text)
        const sent = await call('send', { target: created.json.sessionId, text: 'core works without subscription', requestId: `comp-nosub-send-${Date.now()}`, waitSeconds: 10 })
        assert.equal(sent.status, 200, sent.text)
        assert.equal(sent.json.status, 'completed')
        const empty = await call('completions', { waitSeconds: 0 })
        assert.equal(empty.status, 501, 'no events fabricated when upstream subscription is absent')
      } finally {
        bridge.dispose()
        bridge = previous
      }
      return 'doctor/status report completionMode unavailable; subscribe/ack 501; create/send still complete with no fabricated events'
    })

    await test('corrupt outbox is contained: completion endpoints 503, core create/send/status still work, doctor marks corrupt/degraded', async () => {
      const corruptDir = join(tmpRoot, 'corrupt-outbox-data')
      writePreflight(corruptDir)
      writeFileSync(join(corruptDir, 'completion-outbox.json'), '{ definitely not json', 'utf8')
      const previous = bridge
      bridge = await startBridge({ dir: corruptDir, subscription: true })
      try {
        const doctor = await call('doctor', {})
        assert.equal(doctor.status, 200, doctor.text)
        assert.equal(doctor.json.completionOutboxCorrupt, true)
        assert.equal(doctor.json.completionOutboxAvailable, false)
        assert.equal(doctor.json.completionMode, 'degraded')
        assert.equal(doctor.json.ready.completions, false)
        const sub = await call('completions', { waitSeconds: 0 })
        assert.equal(sub.status, 503, sub.text)
        assert.equal(sub.json.error.code, 'COMPLETION_STORE_UNAVAILABLE')
        const cwd = newCwd('corrupt-outbox')
        const created = await call('create', { requestId: `comp-corrupt-create-${Date.now()}`, cwd, sessionTitle: 'Corrupt Outbox' })
        assert.equal(created.status, 200, created.text)
        const sent = await call('send', { target: created.json.sessionId, text: 'core survives corrupt outbox', requestId: `comp-corrupt-send-${Date.now()}`, waitSeconds: 10 })
        assert.equal(sent.status, 200, sent.text)
        assert.equal(sent.json.status, 'completed')
        const status = await call('status', {})
        assert.equal(status.status, 200)
        assert.equal(status.json.completionOutboxCorrupt, true)
      } finally {
        bridge.dispose()
        bridge = previous
      }
      return 'corrupt outbox -> subscribe 503, mode degraded; create/send/status/doctor still work'
    })

    await test('bounded outbox + cursor expiry (direct unit): 505 events retained 500, dedupe, prune cursor/expiry, ack; no input mutation', async () => {
      const unitDir = join(tmpRoot, 'unit-outbox')
      mkdirSync(unitDir, { recursive: true })
      const state = { cfg: { dataDir: realpathSync(unitDir) }, realDir: realpathSync(unitDir), auditEnabled: false }
      const outbox = __test.createCompletionOutbox(state)
      const base = Date.now()
      const mk = (i) => ({
        eventId: `evt_${createHash('sha256').update(`unit-${i}`).digest('hex').slice(0, 32)}`,
        requestId: `unit-req-${String(i).padStart(4, '0')}`, sessionId: 'session-unit', status: 'completed',
        timestamp: new Date(base + i).toISOString(),
      })
      const first = outbox.append(mk(0))
      assert.equal(first.duplicate, false)
      const dup = outbox.append(mk(0))
      assert.equal(dup.duplicate, true)
      assert.equal(outbox.count, 1)
      for (let i = 1; i < 505; i += 1) outbox.append(mk(i))
      assert.equal(outbox.count, 500, 'outbox hard cap 500 events')
      assert.equal(outbox.headCursor, 505)
      assert.equal(outbox.oldestCursor, 6, 'oldest 5 events pruned when cap exceeded')
      assert.equal(outbox.prunedCursor, 5)
      const afterZero = outbox.list({ afterCursor: 0, limit: 1000 })
      assert.equal(afterZero.events.length, 500)
      assert.equal(afterZero.cursorExpired, true)
      assert.equal(afterZero.hasMore, false)
      assert.equal(afterZero.nextCursor, 505)
      const page = outbox.list({ afterCursor: 0, limit: 10 })
      assert.equal(page.events.length, 10)
      assert.equal(page.hasMore, true)
      assert.equal(page.nextCursor, 15)
      const page2 = outbox.list({ afterCursor: page.nextCursor, limit: 10 })
      assert.equal(page2.events[0].cursor, 16)
      assert.equal(outbox.list({ afterCursor: 5 }).cursorExpired, false, 'cursor at prunedCursor is not expired; only older cursors are')
      const ack = outbox.ack({ upToCursor: 10 })
      assert.equal(ack.ackedCount, 5, 'only retained events 6..10 can be acked')
      assert.equal(outbox.unackedCount, 495)
      const unacked = outbox.list({ afterCursor: 0, limit: 1000 })
      assert.equal(unacked.events.length, 495)
      assert.equal(unacked.events[0].cursor, 11)
      const ackedPage = outbox.list({ afterCursor: 0, limit: 100, includeAcked: true })
      assert.equal(ackedPage.events.length, 100)
      assert.equal(ackedPage.events[0].acked, true)
      // Persisted file is valid, bounded, and carries no content fields beyond metadata.
      const persisted = JSON.parse(readFileSync(join(unitDir, 'completion-outbox.json'), 'utf8'))
      assert.equal(persisted.version, 1)
      assert.equal(persisted.events.length, 500)
      assert.equal(persisted.nextCursor, 506)
      return '505 appends -> 500 retained (5 pruned), head 505, cursorExpired on 0, paging + upToCursor ack correct; persisted bounded file'
    })

    await test('client CLI: subscribe timeout exit 3, subscribe event exit 0, ack, malformed args; token never printed', async () => {
      // Ack everything so new events are clean.
      const all = await call('completions', { afterCursor: 0, includeAcked: true, waitSeconds: 0 })
      for (const event of all.json.events.filter((e) => !e.acked)) await call('completions-ack', { eventIds: [event.eventId] })
      const timeout = await runClient(['subscribe', '--wait', '1'])
      assert.equal(timeout.code, 3, timeout.stderr || timeout.stdout)
      assert.equal(timeout.parsed.command, 'subscribe')
      assert.equal(timeout.parsed.timedOut, true)
      const created = await createSession(newCwd('cli-subscribe'), 'CLI Subscribe')
      const reqId = `comp-cli-${Date.now()}`
      const sent = await call('send', { target: created.sessionId, text: 'cli subscribe prompt', requestId: reqId, waitSeconds: 0 })
      assert.equal(sent.status, 200, sent.text)
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const status = await call('request', { requestId: reqId })
        if (status.json.state === 'completed' && (await call('completions', { requestId: reqId, waitSeconds: 0 })).json.events.length > 0) break
        await sleep(20)
      }
      const sub = await runClient(['subscribe', '--request-id', reqId, '--wait', '0'])
      assert.equal(sub.code, 0, sub.stderr || sub.stdout)
      assert.equal(sub.parsed.timedOut, false)
      assert.equal(sub.parsed.events.length, 1)
      assert.equal(sub.parsed.events[0].requestId, reqId)
      assert.equal(sub.stdout.includes(bridge.token), false, 'token must never be printed')
      const eventId = sub.parsed.events[0].eventId
      const ack = await runClient(['ack', '--event-id', eventId])
      assert.equal(ack.code, 0, ack.stderr || ack.stdout)
      assert.deepEqual(ack.parsed.newlyAckedEventIds, [eventId])
      assert.equal(ack.stdout.includes(bridge.token), false)
      const badAck = await runClient(['ack'])
      assert.equal(badAck.code, 1)
      assert.equal(badAck.parsed.ok, false)
      const replay = await runClient(['subscribe', '--request-id', reqId, '--wait', '0'])
      assert.equal(replay.code, 0, replay.stderr || replay.stdout)
      assert.equal(replay.parsed.events.length, 0, 'acked event hidden by default')
      return 'CLI subscribe timeout exit 3; event exit 0; ack newlyAcked; missing args exit 1; token absent from output'
    })

    if (REPORT_PATH) {
      try {
        mkdirSync(resolve(REPORT_PATH, '..'), { recursive: true })
        writeFileSync(REPORT_PATH, `${JSON.stringify({
          schema: 1, generatedAt: new Date().toISOString(),
          evidence: 'mock-only native session/event push -> durable outbox -> long-poll/ack tests; NOT live Dot wake acceptance',
          mockOnly: true, liveDotWakeExecuted: false, liveHostTouched: false, dotAutoWakeClaimed: false,
          plugin: { path: 'plugin/dsh-dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(PLUGIN_PATH)).digest('hex') },
          client: { path: 'client/dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(CLIENT_PATH)).digest('hex') },
          testFile: { path: 'test/completion-selftest.mjs', sha256: createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex') },
          testsPassed: results.length, results,
        }, null, 2)}\n`, 'utf8')
      } catch (error) { console.error(`warning: could not write COMPLETION_EVIDENCE_OUT: ${error?.message ?? error}`) }
    }

    return `${results.length} completion-event mock tests passed; real Dot wake was NOT tested and is not claimed`
  } finally {
    bridge.dispose()
    const resolvedRoot = resolve(tmpRoot)
    const resolvedTmp = resolve(tmpdir())
    const parent = resolve(resolvedRoot, '..')
    if (parent === resolvedTmp && resolvedRoot.split(/[\\/]/).at(-1).startsWith('dsh-completion-selftest-')) {
      try { rmSync(resolvedRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

run().then((summary) => {
  console.log('')
  console.log(`COMPLETION SELFTEST PASSED (mock push only — NOT live Dot wake acceptance): ${summary}`)
  process.exit(0)
}).catch((error) => {
  console.error('')
  console.error(`COMPLETION SELFTEST FAILED${error?.testName ? ` [${error.testName}]` : ''}: ${error?.stack ?? error}`)
  process.exit(1)
})
