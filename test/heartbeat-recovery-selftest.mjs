#!/usr/bin/env node
/**
 * heartbeat-recovery-selftest.mjs — 0.8 mock regression suite: heartbeat + stop pre-admission/uncertain recovery.
 *
 * Mock-only, synthetic evidence. NOT live acceptance. No real DSH host, real sessions, network,
 * credentials, install, restart of a real host, or second resident client. The bridge plugin runs
 * through its real `apply(ctx, config)` + real loopback HTTP surface against an in-memory fake native
 * controller (test/helpers/heartbeat-fake.mjs); heartbeat ticks are driven by invoking the fake
 * Cordis `host.interval` callback, with short config-valid intervals (>= 1000 ms) and real waits only
 * where a spacing/offline assertion needs one.
 *
 * Contract map: see HB and STOP below. Names are frozen from Lead's heartbeat contract and B's
 * stop-recovery contract; if the plugin changes a name, update ONLY these maps/helpers.
 *
 * Run: node test/heartbeat-recovery-selftest.mjs
 * Optional evidence: HEARTBEAT_EVIDENCE_OUT=<path> node test/heartbeat-recovery-selftest.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  callMessageTool,
  cloneJson,
  createNativeFake,
  makeId,
  removeTempRoot,
  sleep,
  startBridge,
  startLoopbackReceiver,
  waitFor,
} from './helpers/heartbeat-fake.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_PATH = resolve(HERE, '..', 'plugin', 'dsh-dot-bridge.mjs')
const HELPER_PATH = resolve(HERE, 'helpers', 'heartbeat-fake.mjs')
const REPORT_PATH = process.env.HEARTBEAT_EVIDENCE_OUT
const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { __test } = plugin

// ---------------------------------------------------------------------------
// Frozen contract map (single place to update names).
// ---------------------------------------------------------------------------
const HB = {
  protocol: 1,
  defaults: {
    enabled: true, intervalMs: 30000, throttleMs: 30000, maxTasksPerTick: 20,
    publicExcerptChars: 160, retainPerRequest: 120,
  },
  stateFile: 'heartbeat-state.json',
  delivery: 'local-inbox-only',
  // heartbeat-safe text template (no excerpt / no private body); observed == observedAt.
  text(requestId, turn, observedAt) {
    return `heartbeat: task ${requestId} still running (turn ${turn}, state running, observed ${observedAt}); routine liveness event only`
  },
  // deterministic messageId: hb-<sha256(requestId|sessionId|turn|beatSeq).slice(0,32)>
  messageId(requestId, sessionId, turn, beatSeq) {
    return `hb-${createHash('sha256').update(`${requestId}|${sessionId}|${turn}|${beatSeq}`, 'utf8').digest('hex').slice(0, 32)}`
  },
  // config-valid fast presets (interval floor is 1000 ms; ticks are driven manually).
  fast: { enabled: true, intervalMs: 1000, throttleMs: 0 },
  paced: { enabled: true, intervalMs: 1000, throttleMs: 1000 },
}

const STOP = {
  admissionFile: 'control-admissions.json',
  maxAttempts: 3,
  codes: {
    listTimeout: 'NATIVE_LIST_TIMEOUT',
    inspectTimeout: 'CONTROL_INSPECT_TIMEOUT',
    listFailed: 'NATIVE_LIST_FAILED',
    inspectFailed: 'CONTROL_INSPECT_FAILED',
    retryExhausted: 'CONTROL_ADMISSION_RETRY_EXHAUSTED',
    cancelUncertain: 'CONTROL_CANCEL_UNCERTAIN',
    stopUncertain: 'CONTROL_STOP_UNCERTAIN',
    recoveryUnsafe: 'CONTROL_RECOVERY_UNSAFE',
    notFound: 'CONTROL_OPERATION_NOT_FOUND',
    storeUnavailable: 'CONTROL_STORE_UNAVAILABLE',
    admissionStoreUnavailable: 'CONTROL_ADMISSION_STORE_UNAVAILABLE',
    recoveryTarget: 'CONTROL_RECOVERY_TARGET_MISSING',
  },
  attributions: {
    confirmedAborted: 'native_cancel_confirmed_turn_aborted',
    acceptedAwaitingEnd: 'native_cancel_accepted_awaiting_turn_end',
    acceptedCompleted: 'native_cancel_accepted_turn_completed',
    acceptedOtherEnd: 'native_cancel_accepted_turn_ended_other_reason',
    cancelUncertain: 'cancel_outcome_uncertain',
    abortedUnattributed: 'turn_aborted_unattributed',
    completedWithoutCancel: 'turn_completed_without_confirmed_cancel',
    endedWithoutCancel: 'turn_ended_without_confirmed_cancel',
    guardRejected: 'guard_rejected_no_cancel',
    notAttempted: 'not_attempted',
    observationUnavailable: 'observation_unavailable',
  },
}

const LABEL = 'test/heartbeat-recovery-selftest.mjs (mock preflight)'
const TMP_ROOT = mkdtempSync(join(tmpdir(), 'dsh-hb-recovery-selftest-'))
const outsideRoots = []
const results = []
let currentTest = null

// ---------------------------------------------------------------------------
// Small test/assert helpers
// ---------------------------------------------------------------------------
const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex')

function bridgeDataDir(slug) {
  return join(TMP_ROOT, slug, 'data', 'dot-dsh-bridge')
}

function sessionCwd(slug, name) {
  return join(TMP_ROOT, slug, 'sessions', name)
}

function heldSession(controller, slug, name, options = {}) {
  return controller.addSession({
    id: options.id ?? `session-${slug}-${name}`,
    title: options.title ?? `hb-${slug}-${name}`,
    cwd: options.cwd ?? sessionCwd(slug, name),
    origin: options.origin ?? null,
    autoHold: true,
  })
}

async function boot({ slug, controller, heartbeat = null, config = {}, dataDir = null, preflight = true, intervalMode = undefined, rawTimers = undefined }) {
  return await startBridge({
    plugin,
    dataDir: dataDir ?? bridgeDataDir(slug),
    controller,
    root: TMP_ROOT,
    config: { ...(heartbeat === null ? {} : { heartbeat }), ...config },
    preflight,
    label: LABEL,
    ...(intervalMode !== undefined ? { intervalMode } : {}),
    ...(rawTimers !== undefined ? { rawTimers } : {}),
  })
}

async function statusOf(bridge) {
  const res = await bridge.call('status', {})
  assert.equal(res.status, 200, `status failed: ${res.text}`)
  return res.json
}

async function doctorOf(bridge) {
  const res = await bridge.call('doctor', {})
  assert.equal(res.status, 200, `doctor failed: ${res.text}`)
  return res.json
}

async function hbOf(bridge) {
  const status = await statusOf(bridge)
  return { status, hb: status.heartbeat, protocol: status.heartbeatProtocol }
}

async function messagesOf(bridge, payload = {}) {
  const waitSeconds = Number(payload.waitSeconds ?? 0)
  const res = await bridge.call('messages', { limit: 100, ...payload }, { timeoutMs: waitSeconds > 0 ? waitSeconds * 1000 + 8000 : 15_000 })
  assert.equal(res.status, 200, `messages failed: ${res.text}`)
  return res.json
}

function beatsOf(value, requestId = null) {
  return value.messages
    .filter((message) => message.heartbeat === true && (requestId === null || message.requestId === requestId))
    .sort((a, b) => (a.heartbeatSeq ?? 0) - (b.heartbeatSeq ?? 0))
}

async function allBeats(bridge, requestId = null) {
  return beatsOf(await messagesOf(bridge, { afterCursor: 0, includeAcked: true }), requestId)
}

async function sendHeld(bridge, session, { requestId, text = 'held bridge task', mode = 'send', waitSeconds = 0 } = {}) {
  const rid = requestId ?? makeId('task')
  const res = await bridge.call('send', { target: session.sessionId, requestId: rid, text, waitSeconds, mode }, { timeoutMs: waitSeconds > 0 ? waitSeconds * 1000 + 9000 : 15_000 })
  assert.equal(res.status, 200, `send ${rid} failed: ${res.text}`)
  const value = res.json
  if (waitSeconds > 0) {
    assert.equal(value.status, 'timeout', `expected held send to report timeout, got ${res.text}`)
    assert.equal(value.timedOut, true)
  } else {
    assert.equal(value.status, 'accepted', `expected accepted send, got ${res.text}`)
  }
  await waitFor(() => session.running && session.activeTurn !== null, { timeoutMs: 4000, label: `held turn for ${rid}` })
  return { requestId: rid, res, value }
}

function tickSignature(hb) {
  return `${hb?.lastTickAt ?? ''}|${hb?.emittedTotal ?? ''}|${hb?.skippedTotal ?? ''}|${hb?.lastErrorCode ?? ''}`
}

/**
 * Invoke the recorded Cordis timer callback once and wait for the tick to settle.
 * `waitFor` is used when the callback is not awaited by the plugin's timer wrapper.
 */
async function tickBridge(bridge, { requireTimer = true, settleMs = 70, waitFor: waitPredicate = null, timeoutMs = 5000 } = {}) {
  const before = (await hbOf(bridge)).hb ?? {}
  const result = await bridge.tick()
  if (requireTimer) assert.ok(result.ticked >= 1, 'plugin did not register a controllable heartbeat timer through host.interval()')
  let changed = false
  if (result.ticked >= 1) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const now = (await hbOf(bridge)).hb ?? {}
      if (tickSignature(now) !== tickSignature(before)) { changed = true; break }
      await sleep(5)
    }
  }
  if (waitPredicate !== null) await waitPredicate()
  await sleep(settleMs)
  const after = (await hbOf(bridge)).hb ?? {}
  return { result, before, after, changed }
}

async function waitForBeats(bridge, { requestId = null, count = 1, includeAcked = true, label = null } = {}) {
  return await waitFor(async () => {
    const value = await messagesOf(bridge, { afterCursor: 0, includeAcked })
    const beats = beatsOf(value, requestId)
    return beats.length >= count ? beats : null
  }, { timeoutMs: 6000, intervalMs: 20, label: label ?? `>=${count} heartbeat(s)${requestId ? ` for ${requestId}` : ''}` })
}

/** Wait for a specific heartbeatSeq (needed when retainPerRequest pruning keeps the message count below N). */
async function waitForBeatSeq(bridge, requestId, heartbeatSeq, { label = null } = {}) {
  return await waitFor(async () => {
    const beats = await allBeats(bridge, requestId)
    return beats.find((beat) => beat.heartbeatSeq === heartbeatSeq) ?? null
  }, { timeoutMs: 6000, intervalMs: 20, label: label ?? `heartbeatSeq ${heartbeatSeq} for ${requestId}` })
}

function readJsonFile(dataDir, name) {
  return JSON.parse(readFileSync(join(dataDir, name), 'utf8'))
}

function requestRecord(dataDir, requestId) {
  const store = readJsonFile(dataDir, 'requests.json')
  return store.requests?.[requestId] ?? store.records?.[requestId] ?? null
}

function assertIso(value, label) {
  assert.equal(typeof value, 'string', `${label} must be an ISO string`)
  assert.ok(Number.isFinite(Date.parse(value)), `${label} must be parseable ISO: ${value}`)
}

function assertNoLeak(value, markers, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  for (const marker of markers) {
    assert.ok(!text.includes(marker), `${label} must not contain ${JSON.stringify(marker)}`)
  }
}

function countOccurrences(text, needle) {
  let count = 0
  let index = 0
  for (;;) {
    index = text.indexOf(needle, index)
    if (index < 0) return count
    count += 1
    index += needle.length
  }
}

// Optional dev filter: HEARTBEAT_SELFTEST_ONLY=S3b runs only tests whose name starts with the prefix.
const ONLY = (process.env.HEARTBEAT_SELFTEST_ONLY ?? '').trim()

async function runTest(name, fn) {
  if (ONLY !== '' && !name.startsWith(ONLY)) return
  currentTest = name
  const started = Date.now()
  try {
    const detail = await fn()
    results.push({ name, ok: true, ms: Date.now() - started, detail: detail ?? null })
    console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, error: String(error?.stack ?? error) })
    const stackLine = String(error?.stack ?? '').split('\n').find((line) => line.includes('heartbeat-recovery-selftest.mjs'))
    console.log(`[FAIL] ${name}: ${error?.message ?? error}${stackLine ? ` @ ${stackLine.trim()}` : ''}`)
  } finally {
    currentTest = null
  }
}

// ===========================================================================
// PART A — HEARTBEAT
// ===========================================================================

async function heartbeatTests() {
  console.log('\n== heartbeat: config/defaults/off/clamp ==')

  await runTest('H1 heartbeat defaults: enabled local-only, 30s cadence, status+doctor fields, no new endpoint, timer cleanup', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h1', controller, heartbeat: null })
    try {
      const { status, hb, protocol } = await hbOf(bridge)
      assert.equal(protocol, HB.protocol)
      assert.equal(status.heartbeatProtocol, HB.protocol)
      assert.equal(status.bridgeVersion, '0.8.2-staged')
      assert.ok(hb !== null && typeof hb === 'object', 'status.heartbeat snapshot must exist')
      assert.equal(hb.protocol, HB.protocol)
      for (const [key, value] of Object.entries(HB.defaults)) assert.equal(hb[key], value, `heartbeat.${key} default`)
      assert.equal(hb.effectiveIntervalMs, HB.defaults.intervalMs)
      assert.equal(hb.timerRunning, true)
      assert.equal(hb.timerSource, 'cordis-interval', 'native host.interval path reports its truthful source')
      assert.equal(hb.delivery, HB.delivery)
      assert.equal(hb.externalRelay, false)
      assert.equal(hb.trueWake, false)
      assert.equal(hb.store.file, HB.stateFile)
      assert.equal(hb.store.available, true)
      assert.equal(hb.store.corrupt, false)
      assert.equal(hb.store.count, 0)
      assert.equal(hb.emittedTotal, 0)
      assert.equal(hb.skippedTotal, 0)
      assert.equal(hb.lastTickAt, null)
      assert.equal(hb.lastErrorCode, null)
      assert.equal(typeof hb.activeCandidates, 'number')
      assertNoLeak(status, [bridge.token, bridgeDataDir('h1')], 'status')

      const doctor = await doctorOf(bridge)
      assert.equal(doctor.heartbeatProtocol, HB.protocol)
      assert.equal(doctor.heartbeat.enabled, true)
      assert.equal(doctor.heartbeat.intervalMs, HB.defaults.intervalMs)
      assert.equal(doctor.heartbeat.timerRunning, true, 'doctor heartbeat timer truthfully running (native)')
      assert.equal(doctor.heartbeat.timerSource, 'cordis-interval', 'doctor heartbeat timer source truthfully native')
      assert.equal(doctor.checks.find((check) => check.id === 'heartbeatTimer').ok, true)
      assert.equal(doctor.ready.heartbeat, true)
      assert.equal(doctor.heartbeat.delivery, HB.delivery)
      assert.equal(doctor.heartbeat.externalRelay, false)
      assert.equal(doctor.heartbeat.trueWake, false)
      assert.equal(doctor.heartbeat.store.file, HB.stateFile)
      assertNoLeak(doctor, [bridge.token, bridgeDataDir('h1')], 'doctor')

      // No new emission endpoint/command: heartbeat rides the existing message inbox + /v1/messages.
      for (const action of ['heartbeat', 'heartbeat-ack', 'heartbeat-tick', 'heartbeat-config']) {
        const res = await bridge.call(action, {})
        assert.equal(res.status, 404, `/${action} must not exist: ${res.text}`)
        assert.equal(res.error.code, 'NOT_FOUND')
      }

      // Cordis timer registered with the configured interval; no auto-run in the fake.
      const timers = bridge.timerSnapshot()
      assert.equal(timers.length, 1, 'exactly one heartbeat timer registered')
      assert.equal(timers[0].ms, HB.defaults.intervalMs)
      assert.equal(timers[0].source, 'host.interval')
      assert.equal(timers[0].fired, 0, 'manual timer must not auto-fire before tests tick')

      // A tick with no candidates emits nothing and creates no heartbeat-state entries.
      const t1 = await tickBridge(bridge)
      assert.equal(t1.changed, true, 'tick must update lastTickAt/emittedTotal/skippedTotal or lastErrorCode')
      const afterTick = await hbOf(bridge)
      assert.equal(afterTick.hb.emittedTotal, 0)
      assert.equal((await allBeats(bridge)).length, 0)
      assertNoLeak(afterTick.status, [bridge.token, bridgeDataDir('h1')], 'status after tick')

      // Dispose clears the timer and unregisters the callback.
      await bridge.dispose()
      assert.equal(bridge.timerSnapshot().length, 0, 'dispose must invoke the host.interval disposer')
      const afterDispose = await bridge.tick()
      assert.equal(afterDispose.ticked, 0, 'disposed timer callback must not be invocable')
      return 'defaults 30000/30000/maxTasks=20/excerpt=160/retain=120; local-only; no /v1/heartbeat*; timer disposed'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('H1b heartbeat disabled: no timer, no ticks, no beats (status enabled:false/timerRunning:false)', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h1b', controller, heartbeat: { enabled: false, intervalMs: 1000, throttleMs: 0 } })
    try {
      const session = heldSession(controller, 'h1b', 'off')
      await sendHeld(bridge, session, { requestId: 'task-h1b-off-0001', text: 'disabled heartbeat task' })
      const { hb } = await hbOf(bridge)
      assert.equal(hb.enabled, false)
      assert.equal(hb.timerRunning, false)
      assert.equal(bridge.timerSnapshot().length, 0, 'disabled heartbeat must not register a timer')
      const tick = await bridge.tick()
      assert.equal(tick.ticked, 0)
      await sleep(120)
      assert.equal((await allBeats(bridge)).length, 0)
      assert.equal(session.running, true)
      return 'enabled:false => timerRunning:false, zero timers, zero beats'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('H1c heartbeat config clamps: interval 1000..3600000, throttle 0..3600000, maxTasks 1..100, excerpt 0..400, retain 2..500, invalid -> defaults', async () => {
    const controller = createNativeFake()
    const low = await boot({ slug: 'h1c-low', controller, heartbeat: { enabled: true, intervalMs: 1, throttleMs: -100, maxTasksPerTick: 999, publicExcerptChars: 9999, retainPerRequest: 1 } })
    let lowHb
    try {
      lowHb = (await hbOf(low)).hb
      assert.equal(lowHb.intervalMs, 1000)
      assert.equal(lowHb.throttleMs, 0)
      assert.equal(lowHb.effectiveIntervalMs, 1000)
      assert.equal(lowHb.maxTasksPerTick, 100)
      assert.equal(lowHb.publicExcerptChars, 400)
      assert.equal(lowHb.retainPerRequest, 2)
    } finally {
      await low.dispose()
    }

    const high = await boot({ slug: 'h1c-high', controller, heartbeat: { enabled: true, intervalMs: 9_999_999, throttleMs: 9_999_999, maxTasksPerTick: 0, publicExcerptChars: -5, retainPerRequest: 9999 } })
    let highHb
    try {
      highHb = (await hbOf(high)).hb
      assert.equal(highHb.intervalMs, 3_600_000)
      assert.equal(highHb.throttleMs, 3_600_000)
      assert.equal(highHb.effectiveIntervalMs, 3_600_000)
      assert.equal(highHb.maxTasksPerTick, 1)
      assert.equal(highHb.publicExcerptChars, 0)
      assert.equal(highHb.retainPerRequest, 500)
    } finally {
      await high.dispose()
    }

    const invalid = await boot({ slug: 'h1c-invalid', controller, heartbeat: { intervalMs: 'abc', throttleMs: 'abc', maxTasksPerTick: 0, publicExcerptChars: 'x', retainPerRequest: 1 } })
    let invalidHb
    try {
      invalidHb = (await hbOf(invalid)).hb
      assert.equal(invalidHb.enabled, true, 'enabled defaults true when omitted')
      assert.equal(invalidHb.intervalMs, 30000)
      assert.equal(invalidHb.throttleMs, 30000)
      assert.equal(invalidHb.effectiveIntervalMs, 30000)
      assert.equal(invalidHb.maxTasksPerTick, 1)
      assert.equal(invalidHb.publicExcerptChars, 160)
      assert.equal(invalidHb.retainPerRequest, 2)
    } finally {
      await invalid.dispose()
    }
    return `clamps low(interval=${lowHb.intervalMs},throttle=${lowHb.throttleMs},tasks=${lowHb.maxTasksPerTick},excerpt=${lowHb.publicExcerptChars},retain=${lowHb.retainPerRequest}) high(interval=${highHb.intervalMs},tasks=${highHb.maxTasksPerTick},excerpt=${highHb.publicExcerptChars},retain=${highHb.retainPerRequest}) invalid->defaults`
  })

  // =========================================================================
  // 0.8.1 timer hotfix: host.interval getter/call throw, partial registration
  // leak, missing/incompatible return, raw setInterval fallback, both-fail,
  // cleanup/generation gating, duplicate callbacks, truthful status/doctor.
  // =========================================================================
  const TIMER_SOURCES = { native: 'cordis-interval', raw: 'raw-setinterval' }

  async function assertTimerTruth(bridge, { enabled, running, source, label }) {
    const status = await statusOf(bridge)
    const doctor = await doctorOf(bridge)
    assert.equal(status.bridgeVersion, '0.8.2-staged', `${label}: bridgeVersion`)
    assert.equal(status.heartbeat.enabled, enabled, `${label}: status.heartbeat.enabled`)
    assert.equal(status.heartbeat.timerRunning, running, `${label}: status.heartbeat.timerRunning`)
    assert.equal(status.heartbeat.timerSource, source, `${label}: status.heartbeat.timerSource`)
    assert.equal(doctor.heartbeat.enabled, enabled, `${label}: doctor.heartbeat.enabled`)
    assert.equal(doctor.heartbeat.timerRunning, running, `${label}: doctor.heartbeat.timerRunning`)
    assert.equal(doctor.heartbeat.timerSource, source, `${label}: doctor.heartbeat.timerSource`)
    const timerCheck = doctor.checks.find((check) => check.id === 'heartbeatTimer')
    assert.ok(timerCheck !== undefined, `${label}: doctor heartbeatTimer check present`)
    const expectedOk = enabled !== true || running === true
    assert.equal(timerCheck.ok, expectedOk, `${label}: doctor heartbeatTimer check truthfulness`)
    assert.equal(doctor.ready.heartbeat, expectedOk, `${label}: doctor ready.heartbeat truthfulness`)
    return { status, doctor, hb: status.heartbeat }
  }

  async function rawTickBridge(bridge, { settleMs = 80, timeoutMs = 5000 } = {}) {
    assert.ok(bridge.rawTimerSpy !== null, 'raw timer spy must be installed for this test')
    const before = (await hbOf(bridge)).hb ?? {}
    const result = await bridge.rawTimerSpy.tick()
    let changed = false
    if (result.ticked >= 1) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const now = (await hbOf(bridge)).hb ?? {}
        if (tickSignature(now) !== tickSignature(before)) { changed = true; break }
        await sleep(5)
      }
    }
    await sleep(settleMs)
    const after = (await hbOf(bridge)).hb ?? {}
    return { result, before, after, changed }
  }

  await runTest('T1 timer fallback (throw-before-register): host.interval call throws => raw setInterval+unref active, timerSource raw-setinterval, one beat per raw callback, cleanup clears raw/no post-dispose events', async () => {
    const realSetInterval = globalThis.setInterval
    const controller = createNativeFake()
    const bridge = await boot({ slug: 't1', controller, heartbeat: HB.fast, intervalMode: 'throw-before', rawTimers: true })
    try {
      const truth = await assertTimerTruth(bridge, { enabled: true, running: true, source: TIMER_SOURCES.raw, label: 'T1 throw-before' })
      assert.equal(bridge.timerSnapshot().filter((timer) => timer.source === 'host.interval').length, 0, 'no native host.interval timer registered')
      assert.equal(bridge.rawTimerSpy.stats.setIntervalCalls, 1, 'raw setInterval used exactly once')
      assert.equal(bridge.rawTimerSpy.stats.unrefCalls, 1, 'raw timer unref() called')
      assert.equal(bridge.rawTimerSpy.live().length, 1)
      assert.equal(bridge.rawTimerSpy.snapshot()[0].ms, HB.fast.intervalMs, 'raw timer uses the configured interval')
      assert.equal(truth.hb.lastTickAt, null, 'no tick before the first callback')
      const session = heldSession(controller, 't1', 'main')
      const rid = 'task-t1-raw-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'raw fallback task' })

      // One raw callback => exactly one beat.
      const firstTick = await rawTickBridge(bridge)
      assert.equal(firstTick.result.ticked, 1)
      assert.equal(firstTick.changed, true, 'raw heartbeat callback ticked heartbeat')
      const beat1 = await waitForBeatSeq(bridge, rid, 1)
      assert.equal(beat1.heartbeat, true)
      assert.equal(beat1.state, 'running')
      assert.equal((await allBeats(bridge, rid)).length, 1, 'one raw callback emits exactly one beat')
      assert.equal((await hbOf(bridge)).hb.emittedTotal, 1)
      // A rapid duplicate raw callback within the cadence must not emit a second/duplicate beat.
      await bridge.rawTimerSpy.tick()
      await sleep(150)
      assert.equal((await allBeats(bridge, rid)).length, 1, 'rapid duplicate raw callback must not emit a duplicate beat')
      assert.equal((await hbOf(bridge)).hb.emittedTotal, 1)
      // After the configured cadence (intervalMs=1000, throttle=0), the next raw callback emits seq 2.
      await sleep(1050)
      const secondTick = await rawTickBridge(bridge)
      assert.equal(secondTick.result.ticked, 1)
      await waitForBeatSeq(bridge, rid, 2)
      const beats = await allBeats(bridge, rid)
      assert.deepEqual(beats.map((beat) => beat.heartbeatSeq), [1, 2])
      assert.equal(new Set(beats.map((beat) => beat.messageId)).size, 2, 'each emitted beat has a distinct messageId')
      assert.equal((await hbOf(bridge)).hb.emittedTotal, 2)

      // Cleanup: raw timer cleared, raw spy restored, no further heartbeat state/messages.
      await bridge.dispose()
      assert.equal(bridge.rawTimerSpy.live().length, 0, 'dispose must clear the raw interval')
      assert.ok(bridge.rawTimerSpy.stats.clearIntervalCalls >= 1, 'dispose called clearInterval on the raw timer')
      assert.equal(globalThis.setInterval, realSetInterval, 'raw spy restored on dispose')
      const stateAfterDispose = readFileSync(join(bridgeDataDir('t1'), HB.stateFile), 'utf8')
      const messagesAfterDispose = readFileSync(join(bridgeDataDir('t1'), 'dot-messages.json'), 'utf8')
      assert.equal((await bridge.rawTimerSpy.tick()).ticked, 0, 'cleared raw callback is not invocable')
      assert.equal((await bridge.tick()).ticked, 0)
      await sleep(150)
      assert.equal(readFileSync(join(bridgeDataDir('t1'), HB.stateFile), 'utf8'), stateAfterDispose, 'no heartbeat state write after dispose')
      assert.equal(readFileSync(join(bridgeDataDir('t1'), 'dot-messages.json'), 'utf8'), messagesAfterDispose, 'no heartbeat message after dispose')
      return 'throw-before => raw-setinterval (1 setInterval+unref); 2 raw ticks => beats [1,2] unique ids; dispose clears raw/restores spy; no post-dispose events'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('T2 timer fallback (register-then-throw leak): raw active; leaked native callback is inert before and after cleanup (no duplicate tick/beat), cleanup clears raw/gates leaked callback, no post-dispose events', async () => {
    const realSetInterval = globalThis.setInterval
    const controller = createNativeFake()
    const bridge = await boot({ slug: 't2', controller, heartbeat: HB.fast, intervalMode: 'throw-after-register', rawTimers: true })
    try {
      await assertTimerTruth(bridge, { enabled: true, running: true, source: TIMER_SOURCES.raw, label: 'T2 throw-after-register' })
      const hostTimers = bridge.timerSnapshot()
      assert.equal(hostTimers.length, 1, 'leaked native callback remains registered in the fake host (no disposer was returned)')
      assert.equal(hostTimers[0].source, 'host.interval')
      assert.equal(hostTimers[0].cleared, false)
      assert.equal(bridge.rawTimerSpy.stats.setIntervalCalls, 1)
      assert.equal(bridge.rawTimerSpy.live().length, 1)
      const session = heldSession(controller, 't2', 'main')
      const rid = 'task-t2-leak-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'leaked native callback task' })

      // Fire ONLY the leaked native callback: it must be inert (no tick, no beat, no state change).
      const beforeLeak = await hbOf(bridge)
      const leakFired = await bridge.tick()
      assert.equal(leakFired.ticked, 1, 'leaked native callback is invocable through the fake host')
      await sleep(150)
      const afterLeak = await hbOf(bridge)
      assert.equal(tickSignature(afterLeak.hb), tickSignature(beforeLeak.hb), 'leaked native callback must not tick heartbeat')
      assert.equal((await allBeats(bridge, rid)).length, 0, 'leaked native callback emitted no beat')

      // Raw tick emits exactly one beat.
      const raw1 = await rawTickBridge(bridge)
      assert.equal(raw1.result.ticked, 1)
      assert.equal(raw1.changed, true)
      const beats1 = await waitForBeats(bridge, { requestId: rid, count: 1 })
      assert.equal(beats1.length, 1)
      assert.equal(beats1[0].heartbeatSeq, 1)

      // Leaked native + raw fired together within the cadence: raw is throttled, leaked is inert =>
      // no duplicate beat.
      const [leakTogether, rawTogether] = await Promise.all([bridge.tick(), bridge.rawTimerSpy.tick()])
      assert.equal(leakTogether.ticked, 1)
      assert.equal(rawTogether.ticked, 1)
      await sleep(150)
      assert.equal((await allBeats(bridge, rid)).length, 1, 'leaked+raw within cadence must not duplicate the beat')
      assert.equal((await hbOf(bridge)).hb.emittedTotal, 1)
      // After the cadence, leaked native + raw fired together emit exactly one new beat (seq 2, never 2 beats).
      await sleep(1050)
      const [leakTogether2, rawTogether2] = await Promise.all([bridge.tick(), bridge.rawTimerSpy.tick()])
      assert.equal(leakTogether2.ticked, 1)
      assert.equal(rawTogether2.ticked, 1)
      const beats2 = await waitForBeats(bridge, { requestId: rid, count: 2 })
      assert.equal(beats2.length, 2, 'leaked native callback must not create a duplicate beat alongside the raw timer')
      assert.deepEqual(beats2.map((beat) => beat.heartbeatSeq), [1, 2])
      assert.equal(new Set(beats2.map((beat) => beat.messageId)).size, 2)
      assert.equal((await hbOf(bridge)).hb.emittedTotal, 2, 'exactly one beat per emitted tick; leaked callback not counted')

      // Cleanup: raw cleared + spy restored; leaked callback (still invocable) inert; no new files.
      await bridge.dispose()
      assert.equal(bridge.rawTimerSpy.live().length, 0, 'raw timer cleared on dispose')
      assert.ok(bridge.rawTimerSpy.stats.clearIntervalCalls >= 1)
      assert.equal(globalThis.setInterval, realSetInterval, 'raw spy restored on dispose')
      const stateAfterDispose = readFileSync(join(bridgeDataDir('t2'), HB.stateFile), 'utf8')
      const messagesAfterDispose = readFileSync(join(bridgeDataDir('t2'), 'dot-messages.json'), 'utf8')
      assert.equal((await bridge.rawTimerSpy.tick()).ticked, 0, 'cleared raw callback is not invocable')
      const leakAfter = await bridge.tick()
      assert.equal(leakAfter.ticked, 1, 'leaked native callback still invocable after dispose')
      await sleep(150)
      assert.equal(readFileSync(join(bridgeDataDir('t2'), HB.stateFile), 'utf8'), stateAfterDispose, 'leaked callback after dispose wrote no heartbeat state')
      assert.equal(readFileSync(join(bridgeDataDir('t2'), 'dot-messages.json'), 'utf8'), messagesAfterDispose, 'leaked callback after dispose emitted no heartbeat message')
      return 'throw-after-register => raw active; leaked native callback inert before/after cleanup; leaked+raw together => 1 beat (seq [1,2]); dispose clears raw, gates leaked, no post-dispose events'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('T3 timer fallback (missing/undefined/getter-throw): absent host.interval, undefined value, and throwing getter all => raw-setinterval active; no uncaught apply error; raw ticks emit; cleanup restores', async () => {
    const realSetInterval = globalThis.setInterval
    const modes = ['missing', 'undefined-value', 'getter-throw']
    const observed = []
    for (const [index, intervalMode] of modes.entries()) {
      const slug = `t3-${index + 1}`
      const controller = createNativeFake()
      const bridge = await boot({ slug, controller, heartbeat: HB.fast, intervalMode, rawTimers: true })
      try {
        const truth = await assertTimerTruth(bridge, { enabled: true, running: true, source: TIMER_SOURCES.raw, label: `T3 ${intervalMode}` })
        assert.equal(truth.hb.lastTickAt, null)
        assert.equal(bridge.timerSnapshot().length, 0, `${intervalMode}: no native timer entry`)
        assert.equal(bridge.rawTimerSpy.stats.setIntervalCalls, 1, `${intervalMode}: raw fallback attempted once`)
        assert.equal(bridge.rawTimerSpy.stats.unrefCalls, 1, `${intervalMode}: raw unref`)
        assert.equal(bridge.rawTimerSpy.live().length, 1)
        const session = heldSession(controller, slug, 'main')
        const rid = `task-${slug}-raw-0001`
        await sendHeld(bridge, session, { requestId: rid, text: `fallback task ${intervalMode}` })
        const tick = await rawTickBridge(bridge)
        assert.equal(tick.result.ticked, 1, `${intervalMode}: raw callback invocable`)
        assert.equal(tick.changed, true, `${intervalMode}: raw tick updated heartbeat state`)
        const beat = await waitForBeatSeq(bridge, rid, 1)
        assert.equal(beat.heartbeat, true)
        assert.equal((await allBeats(bridge, rid)).length, 1)
        observed.push(intervalMode)
      } finally {
        await bridge.dispose()
      }
      assert.equal(bridge.rawTimerSpy.live().length, 0, `${intervalMode}: raw timer cleared on dispose`)
      assert.equal(globalThis.setInterval, realSetInterval, `${intervalMode}: raw spy restored`)
    }
    assert.deepEqual(observed, modes)
    return 'missing + undefined-value + getter-throw (Cordis "cannot get property timer without inject") => raw-setinterval, raw tick beats, cleanup clears/restores'
  })

  await runTest('T4 timer fallback (incompatible return) + native disposer shapes: undefined/null/number/string/object-without-callable-dispose/object-no-dispose => raw fallback + leaked native callback inert; function disposer and {dispose()} accepted as cordis-interval', async () => {
    const realSetInterval = globalThis.setInterval
    const incompatible = ['undefined-return', 'null-return', 'number-return', 'string-return', 'object-without-callable-dispose', 'object-no-dispose']
    for (const [index, intervalMode] of incompatible.entries()) {
      const slug = `t4-${index + 1}`
      const controller = createNativeFake()
      const bridge = await boot({ slug, controller, heartbeat: HB.fast, intervalMode, rawTimers: true })
      try {
        await assertTimerTruth(bridge, { enabled: true, running: true, source: TIMER_SOURCES.raw, label: `T4 ${intervalMode}` })
        assert.equal(bridge.timerSnapshot().length, 1, `${intervalMode}: native callback was registered before the incompatible return (leaked)`)
        assert.equal(bridge.rawTimerSpy.stats.setIntervalCalls, 1, `${intervalMode}: raw fallback used once`)
        assert.equal(bridge.rawTimerSpy.live().length, 1)
        const session = heldSession(controller, slug, 'main')
        const rid = `task-${slug}-raw-0001`
        await sendHeld(bridge, session, { requestId: rid, text: `incompatible ${intervalMode}` })
        // Leaked native callback invoked later: inert.
        const beforeLeak = await hbOf(bridge)
        const leak = await bridge.tick()
        assert.equal(leak.ticked, 1, `${intervalMode}: leaked callback invocable`)
        await sleep(100)
        assert.equal(tickSignature((await hbOf(bridge)).hb), tickSignature(beforeLeak.hb), `${intervalMode}: leaked callback must not tick heartbeat`)
        assert.equal((await allBeats(bridge, rid)).length, 0)
        // Raw active.
        const rawTick = await rawTickBridge(bridge)
        assert.equal(rawTick.result.ticked, 1)
        assert.equal(rawTick.changed, true)
        await waitForBeatSeq(bridge, rid, 1)
        assert.equal((await allBeats(bridge, rid)).length, 1, `${intervalMode}: raw callback emits one beat`)
        // Dispose: raw cleared; leaked callback inert; no further state writes.
        await bridge.dispose()
        assert.equal(bridge.rawTimerSpy.live().length, 0, `${intervalMode}: raw cleared`)
        assert.equal(globalThis.setInterval, realSetInterval, `${intervalMode}: raw spy restored`)
        const stateAfterDispose = readFileSync(join(bridgeDataDir(slug), HB.stateFile), 'utf8')
        assert.equal((await bridge.tick()).ticked, 1, `${intervalMode}: leaked callback still invocable after dispose`)
        await sleep(100)
        assert.equal(readFileSync(join(bridgeDataDir(slug), HB.stateFile), 'utf8'), stateAfterDispose, `${intervalMode}: leaked callback after dispose wrote no heartbeat state`)
      } finally {
        await bridge.dispose()
      }
    }
    // Valid native disposer shapes: function (normal) and object with callable dispose().
    for (const [index, intervalMode] of ['normal', 'object-with-dispose'].entries()) {
      const slug = `t4-ok-${index + 1}`
      const controller = createNativeFake()
      const bridge = await boot({ slug, controller, heartbeat: HB.fast, intervalMode, rawTimers: true })
      try {
        await assertTimerTruth(bridge, { enabled: true, running: true, source: TIMER_SOURCES.native, label: `T4 native ${intervalMode}` })
        assert.equal(bridge.rawTimerSpy.stats.setIntervalCalls, 0, `${intervalMode}: native accepted => no raw fallback attempted`)
        assert.equal(bridge.rawTimerSpy.live().length, 0)
        const timers = bridge.timerSnapshot()
        assert.equal(timers.length, 1, `${intervalMode}: native timer registered`)
        assert.equal(timers[0].source, 'host.interval')
        const session = heldSession(controller, slug, 'main')
        const rid = `task-${slug}-native-0001`
        await sendHeld(bridge, session, { requestId: rid, text: `native timer ${intervalMode}` })
        const tick = await tickBridge(bridge)
        assert.equal(tick.changed, true, `${intervalMode}: native callback ticked heartbeat`)
        const beat = await waitForBeatSeq(bridge, rid, 1)
        assert.equal(beat.heartbeat, true)
        assert.equal((await allBeats(bridge, rid)).length, 1)
      } finally {
        await bridge.dispose()
      }
      assert.equal(bridge.timerSnapshot().length, 0, `${intervalMode}: native disposer/object.dispose cleared the timer on cleanup`)
      assert.equal((await bridge.tick()).ticked, 0, `${intervalMode}: cleared native callback not invocable`)
      assert.equal(globalThis.setInterval, realSetInterval, `${intervalMode}: raw spy restored`)
    }
    return '6 incompatible returns => raw + leaked inert + no false native source; function/object.dispose disposers accepted => cordis-interval, no raw, disposed on cleanup'
  })

  await runTest('T5 both native and raw timer fail: host.interval throw-before/getter-throw + raw setInterval throws => timerRunning=false/timerSource=null, apply still starts, bridge usable, doctor no false ok, no retry loop, spy restored', async () => {
    const realSetInterval = globalThis.setInterval
    for (const [index, intervalMode] of ['throw-before', 'getter-throw'].entries()) {
      const slug = `t5-${index + 1}`
      const controller = createNativeFake()
      const bridge = await boot({ slug, controller, heartbeat: HB.fast, intervalMode, rawTimers: { setIntervalThrows: true } })
      try {
        const truth = await assertTimerTruth(bridge, { enabled: true, running: false, source: null, label: `T5 ${intervalMode} both-fail` })
        assert.equal(truth.hb.lastTickAt, null, `${intervalMode}: no tick when no timer exists`)
        assert.equal(truth.hb.emittedTotal, 0)
        assert.equal(bridge.rawTimerSpy.stats.setIntervalCalls, 1, `${intervalMode}: raw fallback attempted exactly once`)
        assert.equal(bridge.rawTimerSpy.live().length, 0, `${intervalMode}: no raw timer live`)
        assert.equal(bridge.timerSnapshot().length, 0, `${intervalMode}: no native timer live`)
        const timerCheck = truth.doctor.checks.find((check) => check.id === 'heartbeatTimer')
        assert.equal(timerCheck.ok, false, `${intervalMode}: doctor must not report a running timer`)
        assert.equal(truth.doctor.ready.heartbeat, false, `${intervalMode}: doctor ready.heartbeat must be false`)
        assert.equal(truth.doctor.checks.find((check) => check.id === 'heartbeatStore').ok, true, `${intervalMode}: heartbeat store still healthy`)
        // Bridge is still usable: HTTP reads work and an active task simply never gets beats.
        const msgs = await messagesOf(bridge, { afterCursor: 0, includeAcked: true })
        assert.equal(Array.isArray(msgs.messages), true)
        const session = heldSession(controller, slug, 'main')
        const rid = `task-${slug}-bothfail-0001`
        await sendHeld(bridge, session, { requestId: rid, text: 'both timer paths failed task' })
        const tick = await bridge.tick()
        assert.equal(tick.ticked, 0, `${intervalMode}: no native callback registered`)
        assert.equal((await bridge.rawTimerSpy.tick()).ticked, 0, `${intervalMode}: no raw callback registered`)
        await sleep(120)
        assert.equal((await allBeats(bridge, rid)).length, 0, `${intervalMode}: no heartbeat without a timer`)
        assert.equal(bridge.rawTimerSpy.stats.setIntervalCalls, 1, `${intervalMode}: no retry loop for the failing raw timer`)
      } finally {
        await bridge.dispose()
      }
      assert.equal(globalThis.setInterval, realSetInterval, `${intervalMode}: raw spy restored after both-fail dispose`)
      assert.equal(bridge.rawTimerSpy.live().length, 0)
    }
    return 'throw-before/getter-throw + raw throw => false/null (status+doctor), apply starts, HTTP usable, 0 beats, heartbeatTimer ok=false, raw attempted once, spy restored'
  })

  await runTest('T6 disabled no timer + rapid/duplicate callbacks + cleanup: disabled registers neither native nor raw; leaked+raw and concurrent raw callbacks never duplicate seqs/messageIds; dispose blocks raw+leaked with no further heartbeat events', async () => {
    const realSetInterval = globalThis.setInterval
    // (a) Disabled heartbeat: no timer registered at all, even with a host that would leak a callback.
    const disabledController = createNativeFake()
    const disabled = await boot({
      slug: 't6a', controller: disabledController,
      heartbeat: { enabled: false, intervalMs: 1000, throttleMs: 0 },
      intervalMode: 'throw-after-register', rawTimers: true,
    })
    try {
      const truth = await assertTimerTruth(disabled, { enabled: false, running: false, source: null, label: 'T6 disabled' })
      assert.equal(truth.hb.enabled, false)
      assert.equal(disabled.timerSnapshot().length, 0, 'disabled: host.interval must not be called (no leaked native entry)')
      assert.equal(disabled.rawTimerSpy.stats.setIntervalCalls, 0, 'disabled: raw setInterval must not be called')
      assert.equal(disabled.rawTimerSpy.live().length, 0)
      assert.equal(truth.doctor.checks.find((check) => check.id === 'heartbeatTimer').ok, true, 'disabled: heartbeatTimer check passes without a timer')
      assert.equal(truth.doctor.ready.heartbeat, true)
      const session = heldSession(disabledController, 't6a', 'off')
      await sendHeld(disabled, session, { requestId: 'task-t6a-off-0001', text: 'disabled heartbeat task' })
      assert.equal((await disabled.rawTimerSpy.tick()).ticked, 0)
      assert.equal((await disabled.tick()).ticked, 0)
      await sleep(120)
      assert.equal((await allBeats(disabled, 'task-t6a-off-0001')).length, 0, 'disabled: no heartbeat beats')
    } finally {
      await disabled.dispose()
    }
    assert.equal(globalThis.setInterval, realSetInterval, 'disabled bridge restored raw spy')

    // (b) Rapid/duplicate callbacks on a raw-fallback bridge with a leaked native callback.
    const controller = createNativeFake()
    const bridge = await boot({ slug: 't6b', controller, heartbeat: HB.fast, intervalMode: 'throw-after-register', rawTimers: true })
    try {
      await assertTimerTruth(bridge, { enabled: true, running: true, source: TIMER_SOURCES.raw, label: 'T6 rapid' })
      const session = heldSession(controller, 't6b', 'main')
      const rid = 'task-t6b-rapid-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'rapid callback task' })
      // 1) Leaked native + raw fired together => exactly one beat.
      const [leak1, raw1] = await Promise.all([bridge.tick(), bridge.rawTimerSpy.tick()])
      assert.equal(leak1.ticked, 1)
      assert.equal(raw1.ticked, 1)
      const beats1 = await waitForBeats(bridge, { requestId: rid, count: 1 })
      assert.equal(beats1.length, 1, 'leaked+raw together emits exactly one beat')
      assert.equal(beats1[0].heartbeatSeq, 1)
      // 2) Fast duplicate raw callbacks within the cadence: no duplicate beat, id or emitted count.
      const beforeRapid = await hbOf(bridge)
      const [rapidA, rapidB] = await Promise.all([bridge.rawTimerSpy.tick(), bridge.rawTimerSpy.tick()])
      assert.equal(rapidA.ticked, 1)
      assert.equal(rapidB.ticked, 1)
      await waitFor(async () => {
        const now = await hbOf(bridge)
        return tickSignature(now.hb) !== tickSignature(beforeRapid.hb) ? now : null
      }, { timeoutMs: 5000, label: 'rapid raw callbacks settle' })
      await sleep(180)
      const beatsAfterRapid = await allBeats(bridge, rid)
      assert.equal(beatsAfterRapid.length, 1, 'concurrent duplicate raw callbacks within cadence must not duplicate the beat')
      assert.equal(beatsAfterRapid[0].heartbeatSeq, 1)
      assert.equal((await hbOf(bridge)).hb.emittedTotal, 1, 'emittedTotal unchanged by throttled duplicate callbacks')
      // 3) After the cadence, leaked native + raw fired together => exactly one new beat (seq 2, not two).
      await sleep(1050)
      const [leak2, raw2] = await Promise.all([bridge.tick(), bridge.rawTimerSpy.tick()])
      assert.equal(leak2.ticked, 1)
      assert.equal(raw2.ticked, 1)
      const beats2 = await waitForBeats(bridge, { requestId: rid, count: 2 })
      const seqs = beats2.map((beat) => beat.heartbeatSeq)
      const ids = beats2.map((beat) => beat.messageId)
      assert.equal(beats2.length, 2, 'leaked+raw emits exactly one beat for the new tick; no duplicate')
      assert.equal(new Set(seqs).size, seqs.length, `heartbeatSeq values must be unique: ${seqs.join(',')}`)
      assert.equal(new Set(ids).size, ids.length, 'messageIds must be unique')
      assert.deepEqual(seqs, [1, 2])
      const finalHb = (await hbOf(bridge)).hb
      assert.equal(finalHb.emittedTotal, beats2.length, 'emittedTotal matches emitted beats (no duplicate accounting)')
      // 4) Dispose blocks raw + leaked callbacks; no heartbeat state/messages written afterwards.
      await bridge.dispose()
      assert.equal(bridge.rawTimerSpy.live().length, 0, 'raw cleared on dispose')
      assert.equal(globalThis.setInterval, realSetInterval, 'raw spy restored on dispose')
      const stateAfterDispose = readFileSync(join(bridgeDataDir('t6b'), HB.stateFile), 'utf8')
      const messagesAfterDispose = readFileSync(join(bridgeDataDir('t6b'), 'dot-messages.json'), 'utf8')
      assert.equal((await bridge.rawTimerSpy.tick()).ticked, 0, 'cleared raw callback not invocable after dispose')
      assert.equal((await bridge.tick()).ticked, 1, 'leaked callback still invocable after dispose')
      await sleep(180)
      assert.equal(readFileSync(join(bridgeDataDir('t6b'), HB.stateFile), 'utf8'), stateAfterDispose, 'no heartbeat state written after dispose')
      assert.equal(readFileSync(join(bridgeDataDir('t6b'), 'dot-messages.json'), 'utf8'), messagesAfterDispose, 'no heartbeat message written after dispose')
      return 'disabled => no native/raw timer, 0 beats; leaked+raw => 1 beat; concurrent raw => 1 beat unique ids (no duplicates); spaced tick => seq 2; dispose clears raw+gates leaked, no post-dispose events'
    } finally {
      await bridge.dispose()
    }
  })

  console.log('\n== heartbeat: authorized active task, delivery, cursor/ACK ==')

  await runTest('H2 authorized active task: real beat fields, safe text, deterministic id, long-poll wake, cursor/ACK replay, no native mutation', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h2', controller, heartbeat: HB.fast })
    try {
      const session = heldSession(controller, 'h2', 'main')
      const rid = 'task-h2-active-0001'
      const bodySecret = 'SECRET_USER_BODY_H2_9c1'
      await sendHeld(bridge, session, { requestId: rid, text: bodySecret })
      const eventsBefore = cloneJson(controller.eventsFor(session.sessionId))
      const promptCountBefore = controller.promptCalls.length
      const cancelCountBefore = controller.cancelCalls.length

      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 1 }) } })
      const first = await allBeats(bridge, rid)
      assert.equal(first.length, 1, 'one heartbeat per active task per tick')
      const beat = first[0]
      assert.equal(beat.kind, 'progress')
      assert.equal(beat.heartbeat, true)
      assert.equal(beat.reportToUser, false)
      assert.equal(beat.requestId, rid)
      assert.equal(beat.sessionId, session.sessionId)
      assert.equal(beat.turn, 1)
      assert.equal(beat.state, 'running')
      assert.equal(beat.recordState, 'accepted')
      assert.equal(beat.heartbeatSeq, 1)
      assert.equal(beat.messageId, HB.messageId(rid, session.sessionId, 1, 1))
      assert.match(beat.messageId, /^hb-[0-9a-f]{32}$/)
      assertIso(beat.observedAt, 'observedAt')
      assertIso(beat.createdAt, 'createdAt')
      assert.equal(beat.text, HB.text(rid, 1, beat.observedAt))
      assert.equal(beat.textHash, sha256(beat.text))
      assert.equal(beat.lastVisibleProgress, null, 'no assistant public text yet => null progress (real running state)')
      assert.equal(beat.acked, false)
      assert.ok(Number.isInteger(beat.cursor) && beat.cursor >= 1)
      assertNoLeak(beat, [bodySecret, 'SECRET_', bridge.token, bridgeDataDir('h2')], 'heartbeat event')

      // Tick only inspects/observes: no prompt, no cancel, no new turn, events unchanged.
      assert.equal(controller.promptCalls.length, promptCountBefore)
      assert.equal(controller.cancelCalls.length, cancelCountBefore)
      assert.deepEqual(controller.eventsFor(session.sessionId), eventsBefore)
      assert.equal(session.running, true)
      assert.equal(session.activeTurn, 1)

      const { hb } = await hbOf(bridge)
      assert.equal(hb.emittedTotal, 1)
      assert.equal(hb.timerRunning, true)
      assert.equal(hb.lastErrorCode, null)
      assert.equal(hb.store.count, 1, 'heartbeat-state has one request entry')
      assert.equal(hb.store.available, true)
      assert.equal(hb.store.corrupt, false)
      assertIso(hb.lastTickAt, 'lastTickAt')
      assert.ok(hb.activeCandidates >= 1)

      // /v1/messages long-poll wakes when a heartbeat is appended for another active task.
      const headBefore = (await messagesOf(bridge, { afterCursor: 0, includeAcked: true })).headCursor
      const session2 = heldSession(controller, 'h2', 'second')
      const rid2 = 'task-h2-second-0002'
      await sendHeld(bridge, session2, { requestId: rid2, text: 'second active task' })
      const pending = bridge.call('messages', { afterCursor: headBefore, waitSeconds: 3 }, { timeoutMs: 9000 })
      await sleep(60)
      await tickBridge(bridge, {
        settleMs: 20,
        waitFor: async () => { await waitForBeats(bridge, { requestId: rid2, count: 1 }) },
      })
      const polled = await pending
      assert.equal(polled.status, 200, polled.text)
      assert.equal(polled.json.timedOut, false, 'long-poll must wake on heartbeat append, not time out')
      assert.ok(polled.json.waitedMs < 2500, `long-poll should wake promptly (waitedMs=${polled.json.waitedMs})`)
      const rid2Beats = beatsOf(polled.json, rid2)
      assert.equal(rid2Beats.length, 1)
      assert.equal(rid2Beats[0].heartbeatSeq, 1)
      assert.equal(rid2Beats[0].messageId, HB.messageId(rid2, session2.sessionId, 1, 1))
      assert.equal(rid2Beats[0].turn, 1)
      // The first task was throttled/kept at seq 1; no duplicate from the second tick.
      assert.deepEqual((await allBeats(bridge, rid)).map((b) => b.heartbeatSeq), [1])

      // ACK by messageId: acked heartbeat is excluded by default and replayed only with includeAcked.
      const ack1 = await bridge.call('messages-ack', { messageIds: [beat.messageId] })
      assert.equal(ack1.status, 200, ack1.text)
      assert.deepEqual(ack1.json.newlyAckedMessageIds, [beat.messageId])
      assert.deepEqual(ack1.json.alreadyAckedMessageIds, [])
      assert.deepEqual(ack1.json.unknownMessageIds, [])
      const afterAck1 = await messagesOf(bridge, { afterCursor: 0, includeAcked: false })
      assert.deepEqual(beatsOf(afterAck1, rid), [], 'acked heartbeat must not replay by default')
      assert.equal(beatsOf(afterAck1, rid2).length, 1)
      const withAcked = await messagesOf(bridge, { afterCursor: 0, includeAcked: true })
      assert.deepEqual(withAcked.messages.map((m) => m.messageId), [beat.messageId, rid2Beats[0].messageId])

      // ACK by upToCursor; replay after ACK is empty; repeated ACK is idempotent; unknown IDs reported.
      const ack2 = await bridge.call('messages-ack', { upToCursor: rid2Beats[0].cursor })
      assert.equal(ack2.status, 200, ack2.text)
      assert.deepEqual(ack2.json.newlyAckedMessageIds, [rid2Beats[0].messageId])
      assert.equal(ack2.json.remainingUnacked, 0)
      assert.deepEqual((await messagesOf(bridge, { afterCursor: 0, includeAcked: false })).messages, [])
      const ackAgain = await bridge.call('messages-ack', { messageIds: [beat.messageId] })
      assert.equal(ackAgain.status, 200, ackAgain.text)
      assert.deepEqual(ackAgain.json.alreadyAckedMessageIds, [beat.messageId])
      assert.deepEqual(ackAgain.json.newlyAckedMessageIds, [])
      const ackUnknown = await bridge.call('messages-ack', { messageIds: ['agent-msg-unknown-01'] })
      assert.deepEqual(ackUnknown.json.unknownMessageIds, ['agent-msg-unknown-01'])
      // afterCursor cursor replay: after beat.cursor only the second beat is returned.
      const cursorReplay = await messagesOf(bridge, { afterCursor: beat.cursor, includeAcked: true })
      assert.deepEqual(cursorReplay.messages.map((m) => m.messageId), [rid2Beats[0].messageId])
      return 'beat fields/deterministic id/safe text ok; long-poll woke; ACK by id+cursor idempotent; tick made zero native mutations'
    } finally {
      await bridge.dispose()
    }
  })

  console.log('\n== heartbeat: public-only progress + excerpt ==')

  await runTest('H3 public-only progress: assistant text excerpt only, bounded, no reasoning/tool/user/raw-error, zero-chars omits excerpt, tool-only step => null', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h3', controller, heartbeat: { enabled: true, intervalMs: 1000, throttleMs: 0, publicExcerptChars: 40 } })
    try {
      const longPublic = `progress-visible-A-${'x'.repeat(120)}` // 139 chars
      const a = heldSession(controller, 'h3', 'a')
      const b = heldSession(controller, 'h3', 'b')
      const d = heldSession(controller, 'h3', 'd')
      const ridA = 'task-h3-a-0001'
      const ridB = 'task-h3-b-0002'
      const ridD = 'task-h3-d-0003'
      await sendHeld(bridge, a, { requestId: ridA, text: 'SECRET_USER_TEXT_A_9f3' })
      await sendHeld(bridge, b, { requestId: ridB, text: 'SECRET_USER_TEXT_B_9f3' })
      await sendHeld(bridge, d, { requestId: ridD, text: 'SECRET_USER_TEXT_D_9f3' })
      controller.emitAssistant(a, {
        turn: 1, text: longPublic, reasoning: 'SECRET_REASONING_A_9f3',
        toolArgs: { query: 'SECRET_TOOL_ARGS_A_9f3' }, toolResult: 'SECRET_TOOL_RESULT_A_9f3',
      })
      controller.emitAssistant(b, {
        turn: 1, text: 'short public B', reasoning: 'SECRET_REASONING_B_9f3',
        toolArgs: { query: 'SECRET_TOOL_ARGS_B_9f3' }, toolResult: 'SECRET_TOOL_RESULT_B_9f3',
      })
      controller.emitAssistant(d, { turn: 1, text: 'older-public-D' })
      controller.emitAssistant(d, { turn: 1, text: 'newer-public-D' })

      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { count: 3 }) } })
      const value = await messagesOf(bridge, { afterCursor: 0, includeAcked: true })
      const [beatA] = beatsOf(value, ridA)
      const [beatB] = beatsOf(value, ridB)
      const [beatD] = beatsOf(value, ridD)
      assert.ok(beatA && beatB && beatD)

      const eventsA = controller.eventsFor(a.sessionId)
      const assistA = eventsA.find((event) => event.type === 'assistant/message' && JSON.stringify(event.data).includes('progress-visible-A-'))
      assert.ok(assistA, 'fixture assistant/message A event')
      assert.equal(beatA.lastVisibleProgress.kind, 'assistant_message')
      assert.equal(beatA.lastVisibleProgress.seq, assistA.seq)
      assert.equal(beatA.lastVisibleProgress.length, longPublic.length)
      assert.equal(beatA.lastVisibleProgress.excerpt, longPublic.slice(0, 40))
      assert.ok(beatA.lastVisibleProgress.excerpt.length <= 40)
      assert.ok(beatA.lastVisibleProgress.at !== undefined, 'lastVisibleProgress.at present')

      const eventsB = controller.eventsFor(b.sessionId)
      const assistB = eventsB.find((event) => event.type === 'assistant/message' && JSON.stringify(event.data).includes('short public B'))
      assert.equal(beatB.lastVisibleProgress.kind, 'assistant_message')
      assert.equal(beatB.lastVisibleProgress.seq, assistB.seq)
      assert.equal(beatB.lastVisibleProgress.excerpt, 'short public B')
      assert.equal(beatB.lastVisibleProgress.length, 'short public B'.length)

      const assistsD = controller.eventsFor(d.sessionId).filter((event) => event.type === 'assistant/message')
      assert.equal(beatD.lastVisibleProgress.seq, assistsD.at(-1).seq, 'latest public assistant text in the active turn')
      assert.equal(beatD.lastVisibleProgress.excerpt, 'newer-public-D')
      assert.equal(beatD.lastVisibleProgress.length, 'newer-public-D'.length)

      // Privacy: hidden reasoning, tool args/results, user bodies and raw error text never enter any heartbeat field.
      const responseText = JSON.stringify(value)
      assertNoLeak(responseText, [
        'SECRET_USER_TEXT_A_9f3', 'SECRET_USER_TEXT_B_9f3', 'SECRET_USER_TEXT_D_9f3',
        'SECRET_REASONING_A_9f3', 'SECRET_REASONING_B_9f3',
        'SECRET_TOOL_ARGS_A_9f3', 'SECRET_TOOL_ARGS_B_9f3', 'SECRET_TOOL_RESULT_A_9f3', 'SECRET_TOOL_RESULT_B_9f3',
        bridge.token, bridgeDataDir('h3'),
      ], 'heartbeat messages response')
      assert.ok(!beatA.text.includes('progress-visible-A-'), 'heartbeat text must not include the public excerpt/private body')
      assert.ok(!beatB.text.includes('short public B'))
      assert.equal(beatA.text, HB.text(ridA, 1, beatA.observedAt))
      assert.equal(beatB.text, HB.text(ridB, 1, beatB.observedAt))
      for (const beat of [beatA, beatB, beatD]) assert.equal(beat.reportToUser, false)
      return 'excerpt=40-char prefix; length=full public text; latest public text; reasoning/tool/user bodies absent; text template excerpt-free'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('H3b publicExcerptChars=0: excerpt omitted; tool-call-only/non-text steps => lastVisibleProgress null; public text never in heartbeat text', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h3b', controller, heartbeat: { enabled: true, intervalMs: 1000, throttleMs: 0, publicExcerptChars: 0 } })
    try {
      const c1 = heldSession(controller, 'h3b', 'toolonly')
      const c2 = heldSession(controller, 'h3b', 'textonly')
      const c3 = heldSession(controller, 'h3b', 'nontext')
      const rid1 = 'task-h3b-c1-0001'
      const rid2 = 'task-h3b-c2-0002'
      const rid3 = 'task-h3b-c3-0003'
      await sendHeld(bridge, c1, { requestId: rid1, text: 'tool-only task' })
      await sendHeld(bridge, c2, { requestId: rid2, text: 'text-only task' })
      await sendHeld(bridge, c3, { requestId: rid3, text: 'non-text task' })
      // C1: tool call/result and an assistant message with no public text block.
      controller.emitAssistant(c1, { turn: 1, text: '', reasoning: 'SECRET_REASONING_C1_7a2', toolArgs: { q: 'SECRET_TOOL_ARGS_C1_7a2' }, toolResult: 'SECRET_TOOL_RESULT_C1_7a2' })
      // C2: public assistant text + hidden reasoning.
      controller.emitAssistant(c2, { turn: 1, text: 'visible C2 text', reasoning: 'SECRET_REASONING_C2_7a2' })
      // C3: raw assistant/message whose content only has reasoning/tool-call blocks (no text block).
      controller.emitEvent(c3, 'assistant/message', {
        turn: 1, step: 1,
        message: {
          id: 'ast-raw-c3-7a2', role: 'assistant',
          content: [
            { type: 'reasoning', text: 'SECRET_REASONING_C3_7a2' },
            { type: 'tool-call', callId: 'call-a', arguments: JSON.stringify({ path: 'SECRET_TOOL_ARGS_C3_7a2' }) },
          ],
          stream: 'SECRET_STREAM_C3_7a2',
          source: { kind: 'model', provider: 'mock-alpha', model: 'alpha-default' },
        },
      })

      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { count: 3 }) } })
      const value = await messagesOf(bridge, { afterCursor: 0, includeAcked: true })
      const [beat1] = beatsOf(value, rid1)
      const [beat2] = beatsOf(value, rid2)
      const [beat3] = beatsOf(value, rid3)
      const { hb } = await hbOf(bridge)
      assert.equal(hb.publicExcerptChars, 0)

      assert.equal(beat1.lastVisibleProgress, null, 'tool-call-only step with no assistant text => null')
      assert.equal(beat3.lastVisibleProgress, null, 'reasoning/tool-call content without a text block => null')
      assert.ok(beat2.lastVisibleProgress !== null && typeof beat2.lastVisibleProgress === 'object')
      assert.equal(beat2.lastVisibleProgress.kind, 'assistant_message')
      assert.equal(beat2.lastVisibleProgress.length, 'visible C2 text'.length)
      assert.ok(beat2.lastVisibleProgress.excerpt === undefined || beat2.lastVisibleProgress.excerpt === null, 'publicExcerptChars=0 => excerpt omitted/null')
      assert.equal(beat2.lastVisibleProgress.seq, controller.eventsFor(c2.sessionId).find((event) => event.type === 'assistant/message' && JSON.stringify(event.data).includes('visible C2 text')).seq)
      assert.ok(!beat2.text.includes('visible C2 text'), 'heartbeat text must not include public text')
      assert.equal(beat2.text, HB.text(rid2, 1, beat2.observedAt))
      assertNoLeak(value, ['SECRET_REASONING_C1_7a2', 'SECRET_TOOL_ARGS_C1_7a2', 'SECRET_TOOL_RESULT_C1_7a2', 'SECRET_REASONING_C2_7a2', 'SECRET_REASONING_C3_7a2', 'SECRET_TOOL_ARGS_C3_7a2', 'SECRET_STREAM_C3_7a2'], 'zero-excerpt messages')
      return 'excerpt omitted at 0; tool-only/non-text => null; public text kept out of heartbeat text; no hidden leaks'
    } finally {
      await bridge.dispose()
    }
  })

  console.log('\n== heartbeat: candidate gating (only authorized active real tasks) ==')

  await runTest('H4a gating: foreign/idle/out-of-root/subagent/archived/queued-not-active/control-on-foreign get no beat; archived resumes after unarchive; queued send beats only once its turn is active', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h4a', controller, heartbeat: HB.fast })
    const outside = mkdtempSync(join(tmpdir(), 'dsh-hb-outside-'))
    outsideRoots.push(outside)
    try {
      const good = heldSession(controller, 'h4a', 'good')
      const foreign = controller.addSession({ id: 'session-h4a-foreign', title: 'hb-foreign', cwd: sessionCwd('h4a', 'foreign') })
      controller.startForeignTurn(foreign, { rpcId: 'foreign-direct-rpc-0001', text: 'foreign direct task' })
      const idle = controller.addSession({ id: 'session-h4a-idle', title: 'hb-idle', cwd: sessionCwd('h4a', 'idle') })
      const outRoot = controller.addSession({ id: 'session-h4a-outroot', title: 'hb-outroot', cwd: outside, autoHold: true })
      const subagent = heldSession(controller, 'h4a', 'subagent', { origin: 'subagent' })
      const archived = heldSession(controller, 'h4a', 'archived')
      const queued = heldSession(controller, 'h4a', 'queued')
      const ctrlSession = controller.addSession({ id: 'session-h4a-ctrl', title: 'hb-ctrl', cwd: sessionCwd('h4a', 'ctrl') })
      controller.startForeignTurn(ctrlSession, { rpcId: 'foreign-ctrl-rpc-0001', text: 'foreign turn for control' })

      const ridGood = 'task-h4a-good-0001'
      const ridOut = 'task-h4a-outroot-0002'
      const ridSub = 'task-h4a-sub-0003'
      const ridArch = 'task-h4a-arch-0004'
      const ridQ1 = 'task-h4a-q1-0005'
      const ridQ2 = 'task-h4a-q2-0006'
      const ridCtrl = 'task-h4a-ctrl-0007'
      const ridCtrlSteer = 'task-h4a-ctrl-0008'
      await sendHeld(bridge, good, { requestId: ridGood, text: 'good active task' })
      await sendHeld(bridge, outRoot, { requestId: ridOut, text: 'out of root task' })
      await sendHeld(bridge, subagent, { requestId: ridSub, text: 'subagent task' })
      await sendHeld(bridge, archived, { requestId: ridArch, text: 'archived task' })
      controller.forceArchive(archived.sessionId)
      await sendHeld(bridge, queued, { requestId: ridQ1, text: 'queued turn 1' })
      const q2 = await sendHeld(bridge, queued, { requestId: ridQ2, text: 'queued turn 2', mode: 'queue' })
      assert.equal(q2.value.status, 'accepted')
      const ctrl1 = await bridge.call('control', { requestId: ridCtrl, action: 'queue', target: ctrlSession.sessionId, text: 'control queued on foreign turn', expectedTurn: 1 })
      assert.equal(ctrl1.status, 200, ctrl1.text)
      const ctrl2 = await bridge.call('control', { requestId: ridCtrlSteer, action: 'steer', target: ctrlSession.sessionId, text: 'control steer on foreign turn', expectedTurn: 1 })
      assert.equal(ctrl2.status, 200, ctrl2.text)
      const foregroundBefore = cloneJson(controller.eventsFor(foreign.sessionId))

      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: ridGood, count: 1 }) } })
      await sleep(90)
      let beats = await allBeats(bridge)
      const byReq = (rid) => beats.filter((beat) => beat.requestId === rid)
      assert.equal(byReq(ridGood).length, 1, 'authorized active send gets a beat')
      assert.equal(byReq(ridQ1).length, 1, 'active turn 1 request gets a beat')
      for (const rid of [ridOut, ridSub, ridArch, ridQ2, ridCtrl, ridCtrlSteer]) {
        assert.equal(byReq(rid).length, 0, `${rid} must not get a heartbeat (not an authorized active turn)`)
      }
      assert.equal(beats.filter((beat) => beat.sessionId === foreign.sessionId).length, 0, 'foreign direct turn gets no beat')
      assert.equal(beats.filter((beat) => beat.sessionId === idle.sessionId).length, 0, 'idle session gets no beat')
      assert.equal(beats.filter((beat) => beat.sessionId === ctrlSession.sessionId).length, 0, 'control ops on a foreign turn get no beat')
      assert.equal(beats.length, 2, 'only good + q1 beats in this tick')

      // Archived session: unarchive => the still-active real task resumes with a real beat.
      controller.unarchiveForce(archived.sessionId)
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: ridArch, count: 1 }) } })
      beats = await allBeats(bridge)
      assert.equal(beats.filter((beat) => beat.requestId === ridArch).length, 1, 'unarchived active task resumes')
      assert.equal(beats.filter((beat) => beat.requestId === ridArch)[0].heartbeatSeq, 1)

      // Queued-not-active send2 becomes heartbeat-eligible only when it is claimed into the active turn 2.
      controller.releaseTurn(queued, 1)
      await waitFor(() => queued.running && queued.activeTurn === 2, { timeoutMs: 3000, label: 'queued turn 2 active' })
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: ridQ2, count: 1 }) } })
      beats = await allBeats(bridge)
      assert.equal(beats.filter((beat) => beat.requestId === ridQ2).length, 1, 'queued send gets a beat once its turn is active')
      assert.equal(beats.filter((beat) => beat.requestId === ridQ2)[0].turn, 2)
      assert.equal(beats.filter((beat) => beat.requestId === ridQ1).length, 1, 'ended turn 1 gets no additional beat')
      assert.equal(beats.filter((beat) => beat.requestId === ridGood).length, 1, 'prompt throttle prevents a duplicate beat from immediate ticks')
      assert.equal(beats.filter((beat) => beat.requestId === ridArch).length, 1)
      // Control-only records on the foreign turn never became candidates.
      assert.equal(beats.filter((beat) => beat.requestId === ridCtrl || beat.requestId === ridCtrlSteer).length, 0)
      // No arbitrary wake / native mutation: foreign turn unchanged; no extra prompts/cancels.
      assert.deepEqual(controller.eventsFor(foreign.sessionId), foregroundBefore)
      assert.equal(foreign.running, true)
      assert.equal(controller.cancelCalls.length, 0)
      const { hb } = await hbOf(bridge)
      assert.equal(hb.emittedTotal, beats.length)
      return `beats only for good/q1/archived(after unarchive)/q2(after active turn): ${beats.map((beat) => beat.requestId).join(',')}; no foreign/idle/out-of-root/subagent/control beats`
    } finally {
      await bridge.dispose()
      try { rmSync(outside, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  await runTest('H4b fail-closed archive read: unreadable archivedSessionIds => skip cycle, no heartbeat, no fabrication; recovers with real seq 1', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h4b', controller, heartbeat: HB.fast })
    try {
      const session = heldSession(controller, 'h4b', 'main')
      const rid = 'task-h4b-main-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'archive read failure task' })
      controller.failArchivedRead({ times: 1 })
      await tickBridge(bridge, {
        settleMs: 80,
        waitFor: async () => {
          await waitFor(async () => {
            const { hb } = await hbOf(bridge)
            return hb.lastErrorCode !== null || hb.skippedTotal >= 1
          }, { timeoutMs: 3000, label: 'heartbeat to record the archive read failure skip' })
        },
      })
      assert.equal((await allBeats(bridge, rid)).length, 0, 'archive-state read failure => fail closed, no heartbeat')
      const skipped = await hbOf(bridge)
      assert.ok(skipped.hb.lastErrorCode !== null || skipped.hb.skippedTotal >= 1, 'failure must be visible in status (lastErrorCode/skippedTotal)')
      assert.equal(session.running, true)

      // Fault consumed: next tick observes the real active task and emits a real first beat.
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 1 }) } })
      const beats = await allBeats(bridge, rid)
      assert.equal(beats.length, 1)
      assert.equal(beats[0].heartbeatSeq, 1)
      assert.equal(beats[0].messageId, HB.messageId(rid, session.sessionId, 1, 1))
      assert.equal(beats[0].lastVisibleProgress, null, 'no fabricated progress')
      return 'archive read error => lastErrorCode/skipped, zero beats; recovery beat is seq 1 with null progress'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('H4c deny id/title on restart: accepted record + live turn for denied session gets no heartbeat; allowed task continues seq 2', async () => {
    const controller = createNativeFake()
    const dataDir = bridgeDataDir('h4c')
    const idDenied = heldSession(controller, 'h4c', 'iddenied')
    const titleDenied = heldSession(controller, 'h4c', 'titledenied', { title: 'TITLE_DENIED_MARKER_H4C' })
    const good = heldSession(controller, 'h4c', 'good')
    const ridIdDenied = 'task-h4c-iddenied-0001'
    const ridTitleDenied = 'task-h4c-titledenied-0002'
    const ridGood = 'task-h4c-good-0003'
    let bridge = await boot({ slug: 'h4c', controller, heartbeat: HB.fast, dataDir })
    try {
      await sendHeld(bridge, idDenied, { requestId: ridIdDenied, text: 'id denied task' })
      await sendHeld(bridge, titleDenied, { requestId: ridTitleDenied, text: 'title denied task' })
      await sendHeld(bridge, good, { requestId: ridGood, text: 'allowed task' })
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { count: 3 }) } })
      const first = await allBeats(bridge)
      assert.equal(first.length, 3, 'pre-deny baseline: all three active tasks beat once')
      const firstTickAt = Date.now()
      await bridge.dispose()

      // Restart with the two sessions denied by id / title; same request records + live turns remain.
      bridge = await boot({
        slug: 'h4c', controller, dataDir, heartbeat: HB.fast,
        config: { denySessionIds: [idDenied.sessionId], denyTitles: ['TITLE_DENIED_MARKER_H4C'] },
      })
      // Wait for the per-task 1000 ms cadence so a beat is possible for the allowed task.
      const waitMs = Math.max(0, 1080 - (Date.now() - firstTickAt))
      if (waitMs > 0) await sleep(waitMs)
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: ridGood, count: 2 }) } })
      await sleep(90)
      const beats = await allBeats(bridge)
      const goodBeats = beats.filter((beat) => beat.requestId === ridGood)
      assert.deepEqual(goodBeats.map((beat) => beat.heartbeatSeq), [1, 2], 'allowed task continues seq 2 after restart')
      assert.equal(goodBeats[1].messageId, HB.messageId(ridGood, good.sessionId, 1, 2))
      assert.equal(beats.filter((beat) => beat.requestId === ridIdDenied).length, 1, 'denySessionIds must suppress heartbeat even though send record is accepted and turn is live')
      assert.equal(beats.filter((beat) => beat.requestId === ridTitleDenied).length, 1, 'denyTitles must suppress heartbeat even though send record is accepted and turn is live')
      assert.equal(idDenied.running, true, 'deny must not stop or mutate the native turn')
      assert.equal(titleDenied.running, true)
      assert.equal(controller.cancelCalls.length, 0)
      return 'restart: id/title denied tasks kept at seq 1; allowed task emitted deterministic seq 2; native turns untouched'
    } finally {
      await bridge.dispose()
    }
  })

  console.log('\n== heartbeat: terminal stop matrix ==')

  await runTest('H5 terminal states: no heartbeat after completed/aborted/failed/interrupted/ended even though async send records stay accepted; no terminal beat', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h5', controller, heartbeat: HB.fast })
    try {
      const cases = [
        { key: 'completed', reason: 'completed' },
        { key: 'aborted', reason: 'aborted' },
        { key: 'failed', reason: 'error' },
        { key: 'interrupted', reason: 'interrupted' },
        { key: 'ended', reason: 'ended' },
      ]
      const fixtures = []
      for (const item of cases) {
        const session = heldSession(controller, 'h5', item.key)
        const rid = `task-h5-${item.key}-0001`
        await sendHeld(bridge, session, { requestId: rid, text: `${item.key} task` })
        fixtures.push({ ...item, session, rid })
      }
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { count: 5 }) } })
      const first = await allBeats(bridge)
      assert.equal(first.length, 5)
      for (const item of fixtures) {
        assert.equal(first.filter((beat) => beat.requestId === item.rid).length, 1)
        assert.equal(first.find((beat) => beat.requestId === item.rid).heartbeatSeq, 1)
      }
      const dataDir = bridgeDataDir('h5')
      const recordsBefore = readJsonFile(dataDir, 'requests.json')
      const recordMap = recordsBefore.requests ?? recordsBefore.records ?? {}
      for (const item of fixtures) assert.equal(recordMap[item.rid].state, 'accepted', `${item.rid} async send record stays accepted`)

      const promptCountBefore = controller.promptCalls.length
      const cancelCountBefore = controller.cancelCalls.length
      // End each turn with a distinct terminal reason.
      controller.releaseTurn(fixtures[0].session, 1)
      await controller.cancel({ sessionId: fixtures[1].session.sessionId })
      controller.failTurn(fixtures[1 + 1].session, 1, 'MOCK_TURN_FAILED')
      controller.interruptTurn(fixtures[3].session, 1)
      controller.endedTurn(fixtures[4].session, 1)
      await waitFor(() => fixtures.every((item) => !item.session.running), { timeoutMs: 4000, label: 'all fixture turns ended' })
      assert.equal(controller.cancelCalls.length, cancelCountBefore + 1)
      for (const item of fixtures) {
        const ends = controller.eventsFor(item.session.sessionId).filter((event) => event.type === 'turn/end')
        assert.equal(ends.at(-1).data.reason.kind, item.reason, `${item.key} turn/end reason`)
        assert.equal(item.session.activeTurn, null)
      }

      // Wait past the per-task cadence, then tick: store records still say accepted, native events say ended.
      await sleep(1100)
      await tickBridge(bridge, { settleMs: 90 })
      const after = await allBeats(bridge)
      assert.equal(after.length, 5, 'no heartbeat after any terminal turn end (store state alone must not drive beats)')
      for (const item of fixtures) {
        const beats = after.filter((beat) => beat.requestId === item.rid)
        assert.deepEqual(beats.map((beat) => beat.heartbeatSeq), [1], `${item.key}: no terminal heartbeat`)
      }
      assert.equal(controller.promptCalls.length, promptCountBefore, 'no auto-continue/prompt from heartbeat')
      assert.equal(controller.cancelCalls.length, cancelCountBefore + 1, 'no extra cancel from heartbeat')
      for (const item of fixtures) assert.equal(item.session.running, false, `${item.key}: no auto-resumed turn`)
      const recordsAfter = readJsonFile(dataDir, 'requests.json')
      const recordMapAfter = recordsAfter.requests ?? recordsAfter.records ?? {}
      for (const item of fixtures) assert.equal(recordMapAfter[item.rid].state, 'accepted', 'heartbeat must not rewrite send records')
      return 'completed/aborted/error/interrupted/ended: 5 first beats, zero terminal/seq-2 beats while records stay accepted; no auto prompt/cancel/resume'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('H5b timeout record candidate: held send reports timeout, heartbeat shows recordState timeout, then stops after aborted turn end', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h5b', controller, heartbeat: HB.fast })
    try {
      const session = heldSession(controller, 'h5b', 'main')
      const rid = 'task-h5b-timeout-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'timeout-state task', waitSeconds: 1 })
      const dataDir = bridgeDataDir('h5b')
      assert.equal(requestRecord(dataDir, rid).state, 'timeout')
      assert.equal(session.running, true, 'native turn may still be running after client wait timed out')

      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 1 }) } })
      const [beat] = await allBeats(bridge, rid)
      assert.equal(beat.recordState, 'timeout')
      assert.equal(beat.turn, 1)
      assert.equal(beat.heartbeatSeq, 1)
      assert.equal(beat.state, 'running')
      assert.equal(beat.lastVisibleProgress, null)

      // Native turn aborts; timeout record is not updated by a non-waiting client, but heartbeat must stop.
      await controller.cancel({ sessionId: session.sessionId })
      await waitFor(() => !session.running, { timeoutMs: 3000, label: 'aborted turn end' })
      assert.equal(controller.eventsFor(session.sessionId).filter((event) => event.type === 'turn/end').at(-1).data.reason.kind, 'aborted')
      await sleep(1100)
      await tickBridge(bridge, { settleMs: 90 })
      const after = await allBeats(bridge, rid)
      assert.deepEqual(after.map((item) => item.heartbeatSeq), [1], 'no heartbeat after aborted timeout turn')
      assert.equal(requestRecord(dataDir, rid).state, 'timeout', 'store record remains timeout')
      return 'timeout record => beat recordState=timeout; after aborted turn end no further beat despite store timeout'
    } finally {
      await bridge.dispose()
    }
  })

  console.log('\n== heartbeat: cadence, dedupe, retention, loop guard ==')

  await runTest('H6 cadence/throttle/dedupe: rapid ticks do not emit, effectiveInterval=max(interval,throttle), spacing >= ~1s, deterministic next messageId', async () => {
    const controller = createNativeFake()
    // Part 1: throttle dominates effective interval; rapid ticks produce exactly one beat.
    const bridgeA = await boot({ slug: 'h6a', controller, heartbeat: { enabled: true, intervalMs: 1000, throttleMs: 2500 } })
    try {
      const sessionA = heldSession(controller, 'h6a', 'main')
      const ridA = 'task-h6a-main-0001'
      await sendHeld(bridgeA, sessionA, { requestId: ridA, text: 'throttled task' })
      const hbA = (await hbOf(bridgeA)).hb
      assert.equal(hbA.intervalMs, 1000)
      assert.equal(hbA.throttleMs, 2500)
      assert.equal(hbA.effectiveIntervalMs, 2500)
      await tickBridge(bridgeA, { waitFor: async () => { await waitForBeats(bridgeA, { requestId: ridA, count: 1 }) } })
      for (let i = 0; i < 3; i += 1) await tickBridge(bridgeA, { settleMs: 50 })
      const beatsA = await allBeats(bridgeA, ridA)
      assert.deepEqual(beatsA.map((beat) => beat.heartbeatSeq), [1], 'throttle (max of interval/throttle) blocks rapid repeat beats')
    } finally {
      await bridgeA.dispose()
    }

    // Part 2: interval sets the per-task minimum; a second tick before 1s is a no-op, after it emits seq 2.
    const bridgeB = await boot({ slug: 'h6b', controller, heartbeat: HB.fast })
    try {
      const sessionB = heldSession(controller, 'h6b', 'main')
      const ridB = 'task-h6b-main-0001'
      await sendHeld(bridgeB, sessionB, { requestId: ridB, text: 'cadence task' })
      const tickAt = Date.now()
      await tickBridge(bridgeB, { waitFor: async () => { await waitForBeats(bridgeB, { requestId: ridB, count: 1 }) } })
      const [first] = await allBeats(bridgeB, ridB)
      assert.equal(first.heartbeatSeq, 1)
      // Immediate duplicate tick must not emit (same tick/no overlap in time).
      await tickBridge(bridgeB, { settleMs: 80 })
      assert.deepEqual((await allBeats(bridgeB, ridB)).map((beat) => beat.heartbeatSeq), [1], 'immediate second tick is throttled')
      const remaining = Math.max(0, 1080 - (Date.now() - tickAt))
      if (remaining > 0) await sleep(remaining)
      await tickBridge(bridgeB, { waitFor: async () => { await waitForBeats(bridgeB, { requestId: ridB, count: 2 }) } })
      const beatsB = await allBeats(bridgeB, ridB)
      assert.deepEqual(beatsB.map((beat) => beat.heartbeatSeq), [1, 2])
      assert.equal(beatsB[1].messageId, HB.messageId(ridB, sessionB.sessionId, 1, 2), 'deterministic next messageId')
      assert.notEqual(beatsB[0].messageId, beatsB[1].messageId)
      const spacing = Date.parse(beatsB[1].observedAt) - Date.parse(beatsB[0].observedAt)
      assert.ok(spacing >= 900, `per-task beat spacing must respect the 1000 ms effective interval (got ${spacing} ms)`)
      assert.equal(new Set(beatsB.map((beat) => beat.messageId)).size, 2, 'no duplicate messageIds')
      return `effective=max(1000,2500)=2500 blocks rapid ticks; interval 1000 spacing=${spacing}ms; seq 1,2 deterministic ids; no same-tick duplicate`
    } finally {
      await bridgeB.dispose()
    }
  })

  await runTest('H7 retainPerRequest=2: oldest heartbeat pruned, prunedCursor advanced/cursorExpired, seq keeps growing, per-request cap, acked prune', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h7', controller, heartbeat: { enabled: true, intervalMs: 1000, throttleMs: 0, retainPerRequest: 2, publicExcerptChars: 0 } })
    try {
      const session = heldSession(controller, 'h7', 'main')
      const rid = 'task-h7-main-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'retention task' })
      const beatOne = await (async () => {
        await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 1 }) } })
        return (await allBeats(bridge, rid))[0]
      })()
      await sleep(1060)
      await tickBridge(bridge, { waitFor: async () => { await waitForBeatSeq(bridge, rid, 2) } })
      await sleep(1060)
      // retainPerRequest=2 prunes the oldest beat, so wait on the sequence number rather than the inbox count.
      await tickBridge(bridge, { waitFor: async () => { await waitForBeatSeq(bridge, rid, 3) } })
      const value = await messagesOf(bridge, { afterCursor: 0, includeAcked: true, requestId: rid })
      const beats = beatsOf(value, rid)
      assert.deepEqual(beats.map((beat) => beat.heartbeatSeq), [2, 3], 'only the newest retainPerRequest=2 heartbeats remain')
      assert.equal(value.messages.length, 2)
      assert.equal(value.cursorExpired, true, 'afterCursor 0 < prunedCursor => cursorExpired')
      assert.ok(value.prunedCursor >= beatOne.cursor, `prunedCursor (${value.prunedCursor}) must advance past dropped beat cursor (${beatOne.cursor})`)
      assert.ok(beats[0].cursor > value.prunedCursor, 'retained beat cursors are above the pruned cursor')
      assert.equal(value.oldestCursor, beats[0].cursor)
      assert.equal(value.headCursor, beats[1].cursor)
      assert.equal(value.nextCursor, beats[1].cursor)
      for (const beat of beats) assert.equal(beat.messageId, HB.messageId(rid, session.sessionId, 1, beat.heartbeatSeq))
      // Counters: 3 beats emitted total, inbox/state only retains 2.
      const { hb } = await hbOf(bridge)
      assert.equal(hb.retainPerRequest, 2)
      assert.equal(hb.emittedTotal, 3)
      assert.equal(hb.store.count, 1)
      // afterCursor at prunedCursor is not expired and still returns retained beats.
      const atPruned = await messagesOf(bridge, { afterCursor: value.prunedCursor, includeAcked: true, requestId: rid })
      assert.equal(atPruned.cursorExpired, false)
      assert.deepEqual(beatsOf(atPruned, rid).map((beat) => beat.heartbeatSeq), [2, 3])
      // ACK the retained heartbeats: default inbox empty; includeAcked still returns both.
      const ack = await bridge.call('messages-ack', { upToCursor: beats[1].cursor })
      assert.equal(ack.status, 200, ack.text)
      assert.equal(ack.json.remainingUnacked, 0)
      assert.deepEqual((await messagesOf(bridge, { afterCursor: 0, requestId: rid })).messages, [])
      assert.equal(beatsOf(await messagesOf(bridge, { afterCursor: 0, includeAcked: true, requestId: rid }), rid).length, 2)
      return '3 beats emitted, inbox retains seq 2,3; prunedCursor advanced; cursorExpired; ACK/replay consistent'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('H8 loop guard exemption: 50 agent message_dot events fill the normal guard; 1 heartbeat still appends; 51st agent message still blocked; 51st heartbeat not blocked', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h8', controller, heartbeat: { enabled: true, intervalMs: 1000, throttleMs: 0, retainPerRequest: 120 } })
    try {
      const session = heldSession(controller, 'h8', 'main')
      const rid = 'task-h8-loop-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'SECRET_LOOP_TASK_TEXT_5e4' })
      let previousCursor = 0
      for (let i = 1; i <= 50; i += 1) {
        const result = await callMessageTool(controller, session.sessionId, {
          messageId: `agent-msg-${String(i).padStart(4, '0')}`,
          kind: 'progress',
          text: `agent progress ${i}`,
        })
        assert.equal(result.accepted, true)
        assert.equal(result.duplicate, false)
        assert.equal(result.requestId, rid)
        assert.ok(result.cursor > previousCursor, 'agent message cursors increase')
        previousCursor = result.cursor
      }
      // The normal per-request agent-message guard is now exactly full at 50.
      let guardError = null
      try {
        await callMessageTool(controller, session.sessionId, { messageId: 'agent-msg-0051', kind: 'progress', text: 'must be blocked' })
      } catch (error) {
        guardError = error
      }
      assert.ok(guardError !== null, '51st agent message must be rejected')
      assert.match(String(guardError.message), /MESSAGE_LOOP_GUARD/)

      // Heartbeat is exempt from the 50-agent-message guard and appends to the same request inbox.
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 1 }) } })
      const value = await messagesOf(bridge, { afterCursor: 0, includeAcked: true, requestId: rid })
      const beats = beatsOf(value, rid)
      const agentMessages = value.messages.filter((message) => message.heartbeat !== true)
      assert.equal(beats.length, 1, 'heartbeat appended even though 50 agent messages already exist')
      assert.equal(agentMessages.length, 50)
      assert.equal(beats[0].heartbeatSeq, 1)
      assert.equal(beats[0].messageId, HB.messageId(rid, session.sessionId, 1, 1))
      assert.equal(beats[0].text, HB.text(rid, 1, beats[0].observedAt))
      for (const message of agentMessages) assert.notEqual(message.heartbeat, true, 'normal messages never carry heartbeat:true')
      assert.equal(value.messages.length, 51)

      // The agent-message guard still counts only non-heartbeat messages: 51st agent message remains blocked.
      let guardAgain = null
      try {
        await callMessageTool(controller, session.sessionId, { messageId: 'agent-msg-0052', kind: 'progress', text: 'still blocked' })
      } catch (error) {
        guardAgain = error
      }
      assert.ok(guardAgain !== null, 'agent-message guard must remain full after a heartbeat')
      assert.match(String(guardAgain.message), /MESSAGE_LOOP_GUARD/)

      // A second heartbeat (after cadence) is also allowed and does not trip the agent guard.
      await sleep(1060)
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 2 }) } })
      const after = await allBeats(bridge, rid)
      assert.deepEqual(after.map((beat) => beat.heartbeatSeq), [1, 2])
      const stillGated = await messagesOf(bridge, { afterCursor: 0, includeAcked: true, requestId: rid })
      assert.equal(stillGated.messages.filter((message) => message.heartbeat !== true).length, 50)
      assertNoLeak(value, ['SECRET_LOOP_TASK_TEXT_5e4', bridge.token], 'loop-guard inbox')
      return '50 agent messages + 2 heartbeats coexist; 51st/52nd agent messages blocked; heartbeats exempt from 50/request loop guard'
    } finally {
      await bridge.dispose()
    }
  })

  console.log('\n== heartbeat: durability, cursor/ACK, offline replay, restart dedupe ==')

  await runTest('H9 offline replay + restart: ACKed excluded/unacked replayed, no catch-up burst, seq continues from inbox/state, minimal state file, old timer dead', async () => {
    const controller = createNativeFake()
    const dataDir = bridgeDataDir('h9')
    let bridge = await boot({ slug: 'h9', controller, heartbeat: HB.fast, dataDir })
    try {
      const session = heldSession(controller, 'h9', 'main')
      const rid = 'task-h9-offline-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'SECRET_OFFLINE_TASK_2d8' })
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 1 }) } })
      const [beat1] = await allBeats(bridge, rid)
      await sleep(1080)
      await tickBridge(bridge, { waitFor: async () => { await waitForBeatSeq(bridge, rid, 2) } })
      const beatsAfterSecond = await allBeats(bridge, rid)
      const beat2 = beatsAfterSecond.at(-1)
      assert.deepEqual(beatsAfterSecond.map((beat) => beat.heartbeatSeq), [1, 2])
      assert.deepEqual([beat1.heartbeatSeq, beat2.heartbeatSeq], [1, 2])
      const ack1 = await bridge.call('messages-ack', { messageIds: [beat1.messageId] })
      assert.equal(ack1.status, 200, ack1.text)
      assert.deepEqual(ack1.json.newlyAckedMessageIds, [beat1.messageId])
      const beforeStop = await messagesOf(bridge, { afterCursor: 0, includeAcked: true })
      assert.equal(beatsOf(beforeStop, rid).length, 2)
      const headBeforeStop = beforeStop.headCursor
      const lastBeatAt = Date.parse(beat2.observedAt)

      // Dispose: the old timer is cleared; wait past one cadence offline (no bridge ticking).
      const oldBridge = bridge
      await oldBridge.dispose()
      assert.equal(oldBridge.timerSnapshot().length, 0, 'dispose clears the old timer')
      assert.equal((await oldBridge.tick()).ticked, 0, 'old timer callback is gone')
      const offlineWait = Math.max(0, (lastBeatAt + 1120) - Date.now())
      if (offlineWait > 0) await sleep(offlineWait)

      // Restart with the same dataDir/controller: no offline catch-up; seq continues at 3.
      bridge = await boot({ slug: 'h9', controller, heartbeat: HB.fast, dataDir })
      const immediately = await messagesOf(bridge, { afterCursor: 0, includeAcked: true })
      assert.deepEqual(beatsOf(immediately, rid).map((beat) => beat.heartbeatSeq), [1, 2], 'no fabricated catch-up heartbeat while offline')
      assert.equal(immediately.headCursor, headBeforeStop, 'offline period added no inbox events')
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 3 }) } })
      const afterRestart = await allBeats(bridge, rid)
      assert.deepEqual(afterRestart.map((beat) => beat.heartbeatSeq), [1, 2, 3], 'beatSeq continues from persisted/inbox state')
      const beat3 = afterRestart[2]
      assert.equal(beat3.messageId, HB.messageId(rid, session.sessionId, 1, 3))
      assert.equal(beat3.text, HB.text(rid, 1, beat3.observedAt))
      assert.equal(new Set(afterRestart.map((beat) => beat.messageId)).size, 3, 'no duplicate messageId across restart')
      const uniqueCursors = new Set(afterRestart.map((beat) => beat.cursor))
      assert.equal(uniqueCursors.size, 3)

      // No burst: an immediate extra tick is throttled; wait a moment and confirm exactly 3.
      await tickBridge(bridge, { settleMs: 90 })
      await sleep(120)
      assert.deepEqual((await allBeats(bridge, rid)).map((beat) => beat.heartbeatSeq), [1, 2, 3], 'no catch-up burst after restart')
      assert.equal((await allBeats(bridge)).length, 3, 'no cross-request/duplicate events')

      // Cursor replay: beat1 ACKed -> default replay returns beat2+beat3; includeAcked returns all; afterCursor works.
      const unacked = await messagesOf(bridge, { afterCursor: 0, includeAcked: false })
      assert.deepEqual(beatsOf(unacked, rid).map((beat) => beat.heartbeatSeq), [2, 3], 'ACKed beat stays excluded; unacked replay after reconnect')
      const afterCursor = await messagesOf(bridge, { afterCursor: beat1.cursor, includeAcked: false })
      assert.deepEqual(beatsOf(afterCursor, rid).map((beat) => beat.heartbeatSeq), [2, 3])
      const withAcked = await messagesOf(bridge, { afterCursor: 0, includeAcked: true })
      assert.deepEqual(beatsOf(withAcked, rid).map((beat) => beat.heartbeatSeq), [1, 2, 3], 'acked heartbeat recoverable via includeAcked/cursor')
      const ackAll = await bridge.call('messages-ack', { upToCursor: beat3.cursor })
      assert.equal(ackAll.status, 200, ackAll.text)
      assert.equal(ackAll.json.remainingUnacked, 0)
      assert.deepEqual((await messagesOf(bridge, { afterCursor: 0, includeAcked: false })).messages, [])

      // heartbeat-state.json is a minimal accelerator only (no excerpt/text/pending, no secrets).
      const statePath = join(dataDir, HB.stateFile)
      assert.ok(existsSync(statePath), 'heartbeat-state.json exists')
      const stateText = readFileSync(statePath, 'utf8')
      const state = JSON.parse(stateText)
      assert.equal(state.version, 1)
      assert.ok(state.requests !== null && typeof state.requests === 'object')
      const entry = state.requests[rid]
      assert.ok(entry !== undefined, 'state entry for the active request')
      assert.equal(entry.sessionId, session.sessionId)
      assert.equal(entry.turn, 1)
      assert.equal(entry.beatSeq, 3)
      assert.equal(entry.lastMessageId, beat3.messageId)
      assert.ok(Number.isFinite(Date.parse(entry.lastEmittedAt)), 'lastEmittedAt persisted')
      assert.ok(!('excerpt' in entry), 'state must not persist excerpt/text')
      assert.ok(!('text' in entry), 'state must not persist message text')
      assert.ok(!('pending' in entry), 'state must not persist pending intent')
      assertNoLeak(stateText, ['SECRET_OFFLINE_TASK_2d8', bridge.token, 'SECRET_'], 'heartbeat-state.json')
      return 'offline 1.1s => 0 new events; restart seq 3 (no burst); ACKed excluded/unacked replay; minimal state {beatSeq:3,lastMessageId}; old timer cleared'
    } finally {
      await bridge.dispose()
    }
  })

  console.log('\n== heartbeat: isolation, forwarder, corrupt state, control prompt, load ==')

  await runTest('H10 multi-session isolation: beats scoped to own request/session/turn; no cross-session public text/user body; foreign session silent; no native mutation', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h10', controller, heartbeat: { enabled: true, intervalMs: 1000, throttleMs: 0, publicExcerptChars: 160 } })
    try {
      const a = heldSession(controller, 'h10', 'a')
      const b = heldSession(controller, 'h10', 'b')
      const c = controller.addSession({ id: 'session-h10-foreign', title: 'hb-foreign', cwd: sessionCwd('h10', 'foreign') })
      controller.startForeignTurn(c, { rpcId: 'foreign-h10-rpc-0001', text: 'foreign direct turn' })
      const ridA = 'task-h10-a-0001'
      const ridB = 'task-h10-b-0002'
      await sendHeld(bridge, a, { requestId: ridA, text: 'SECRET_A_USER_BODY_4c7' })
      await sendHeld(bridge, b, { requestId: ridB, text: 'SECRET_B_USER_BODY_4c7' })
      controller.emitAssistant(a, { turn: 1, text: 'PUBLIC_A_MARKER', reasoning: 'SECRET_A_REASONING_4c7' })
      controller.emitAssistant(b, { turn: 1, text: 'PUBLIC_B_MARKER', reasoning: 'SECRET_B_REASONING_4c7' })
      controller.emitAssistant(c, { turn: 1, text: 'FOREIGN_PUBLIC_MARKER_4c7' })
      const snapA = cloneJson(controller.eventsFor(a.sessionId))
      const snapB = cloneJson(controller.eventsFor(b.sessionId))
      const snapC = cloneJson(controller.eventsFor(c.sessionId))
      const promptCount = controller.promptCalls.length

      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { count: 2 }) } })
      const value = await messagesOf(bridge, { afterCursor: 0, includeAcked: true })
      const beats = beatsOf(value)
      assert.equal(beats.length, 2, 'only the two authorized active tasks beat')
      const beatA = beats.find((beat) => beat.requestId === ridA)
      const beatB = beats.find((beat) => beat.requestId === ridB)
      assert.ok(beatA && beatB)
      assert.equal(beatA.sessionId, a.sessionId)
      assert.equal(beatB.sessionId, b.sessionId)
      assert.equal(beatA.turn, 1)
      assert.equal(beatB.turn, 1)
      assert.equal(beatA.messageId, HB.messageId(ridA, a.sessionId, 1, 1))
      assert.equal(beatB.messageId, HB.messageId(ridB, b.sessionId, 1, 1))
      assert.ok(beatA.lastVisibleProgress.excerpt.includes('PUBLIC_A_MARKER'))
      assert.ok(beatB.lastVisibleProgress.excerpt.includes('PUBLIC_B_MARKER'))
      assert.ok(!JSON.stringify(beatA).includes('PUBLIC_B_MARKER'), 'no cross-session public progress')
      assert.ok(!JSON.stringify(beatB).includes('PUBLIC_A_MARKER'), 'no cross-session public progress')
      assertNoLeak(value, ['SECRET_A_USER_BODY_4c7', 'SECRET_B_USER_BODY_4c7', 'SECRET_A_REASONING_4c7', 'SECRET_B_REASONING_4c7', 'FOREIGN_PUBLIC_MARKER_4c7', 'foreign-h10-rpc-0001'], 'multi-session messages')
      assert.equal(beats.filter((beat) => beat.sessionId === c.sessionId).length, 0, 'foreign direct turn never beats')

      // Filters stay scoped.
      const onlyA = await messagesOf(bridge, { afterCursor: 0, includeAcked: true, sessionId: a.sessionId })
      assert.deepEqual(beatsOf(onlyA).map((beat) => beat.requestId), [ridA])
      const onlyB = await messagesOf(bridge, { afterCursor: 0, includeAcked: true, requestId: ridB })
      assert.deepEqual(beatsOf(onlyB).map((beat) => beat.requestId), [ridB])
      const progressOnly = await messagesOf(bridge, { afterCursor: 0, includeAcked: true, kind: 'progress' })
      assert.equal(beatsOf(progressOnly).length, 2)
      assert.equal((await messagesOf(bridge, { afterCursor: 0, includeAcked: true, kind: 'clarification' })).messages.length, 0)

      // Ticks only inspected: no prompts/cancels/new turns; events unchanged; foreign turn still running.
      assert.equal(controller.promptCalls.length, promptCount)
      assert.equal(controller.cancelCalls.length, 0)
      assert.deepEqual(controller.eventsFor(a.sessionId), snapA)
      assert.deepEqual(controller.eventsFor(b.sessionId), snapB)
      assert.deepEqual(controller.eventsFor(c.sessionId), snapC)
      assert.equal(c.running, true)
      assert.equal(a.running, true)
      assert.equal(b.running, true)
      return 'two scoped beats; no cross text/user body/foreign marker; filters scoped; foreign turn untouched; zero native mutation'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('H12 forwarder local-only: enabled loopback forwarder receives ordinary message_dot but never any heartbeat', async () => {
    const receiver = await startLoopbackReceiver()
    const controller = createNativeFake()
    const dataDir = bridgeDataDir('h12')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'forwarder-secret.txt'), 'synthetic-forwarder-secret-0123456789abcdef\n', 'utf8')
    const bridge = await boot({
      slug: 'h12', controller, dataDir, heartbeat: HB.fast,
      config: { messageForwarder: { enabled: true, url: receiver.url, secretFile: 'forwarder-secret.txt', timeoutMs: 1000, maxAttempts: 1, retryDelayMs: 20 } },
    })
    try {
      const session = heldSession(controller, 'h12', 'main')
      const rid = 'task-h12-fwd-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'forwarder local-only task' })
      const status = await statusOf(bridge)
      assert.equal(status.messageForwarder.enabled, true, 'forwarder must be active for this test to be meaningful')
      assert.equal(status.heartbeat.delivery, HB.delivery)
      assert.equal(status.heartbeat.externalRelay, false)
      assert.equal(status.heartbeat.trueWake, false)

      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 1 }) } })
      const [beat] = await allBeats(bridge, rid)
      await sleep(220)
      assert.equal(receiver.requests.length, 0, 'heartbeat must never be sent to the message forwarder')
      assert.ok(receiver.requests.every((request) => !request.text.includes(beat.messageId)), 'no heartbeat event reached the receiver')

      // A normal message_dot event IS forwarded (proves the forwarder is live and the gate is heartbeat-specific).
      const toolResult = await callMessageTool(controller, session.sessionId, { messageId: 'agent-fwd-0001', kind: 'progress', text: 'forward this agent event' })
      assert.equal(toolResult.accepted, true)
      await waitFor(() => receiver.requests.length >= 1, { timeoutMs: 5000, label: 'forwarded message_dot event' })
      assert.ok(receiver.requests.some((request) => request.text.includes('agent-fwd-0001')), 'ordinary message_dot event is delivered to the forwarder')
      assert.ok(receiver.requests.every((request) => !request.text.includes(beat.messageId)), 'no heartbeat event reached the receiver')
      assert.ok(receiver.requests.every((request) => !request.text.includes(rid) || !request.text.includes('heartbeatSeq')), 'heartbeat payload never forwarded')
      return 'forwarder enabled: ordinary message_dot delivered; 0 heartbeat requests; local-only flags confirmed'
    } finally {
      await bridge.dispose()
      await receiver.close()
    }
  })

  await runTest('H13 corrupt heartbeat-state fallback: inbox-derived seq still beats, no state writes, corrupt file untouched, core/messages work, recovery after clean restart', async () => {
    const controller = createNativeFake()
    const dataDir = bridgeDataDir('h13')
    mkdirSync(dataDir, { recursive: true })
    const corruptText = '{"version":1,"requests":{"task-h13":"BROKEN_TAIL'
    writeFileSync(join(dataDir, HB.stateFile), corruptText, 'utf8')
    let bridge = await boot({ slug: 'h13', controller, heartbeat: HB.fast, dataDir })
    try {
      const status = await statusOf(bridge)
      assert.equal(status.heartbeat.store.file, HB.stateFile)
      assert.equal(status.heartbeat.store.corrupt, true, 'corrupt heartbeat-state must be reported')
      assert.equal(status.heartbeat.store.available, false)
      assert.equal(status.heartbeat.timerRunning, true, 'heartbeat stays enabled in fallback mode')
      const session = heldSession(controller, 'h13', 'main')
      const rid = 'task-h13-main-0001'
      await sendHeld(bridge, session, { requestId: rid, text: 'corrupt state fallback task' })
      // Core still works: messages + doctor are readable, send already succeeded.
      assert.equal((await doctorOf(bridge)).ready.messages, true)

      // Fallback: seq derived from inbox; tick still emits a real beat; corrupt file is not rewritten.
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 1 }) } })
      const beats = await allBeats(bridge, rid)
      assert.equal(beats.length, 1, 'corrupt state must not disable heartbeats (inbox fallback)')
      assert.equal(beats[0].heartbeatSeq, 1)
      assert.equal(beats[0].messageId, HB.messageId(rid, session.sessionId, 1, 1))
      assert.equal(beats[0].text, HB.text(rid, 1, beats[0].observedAt))
      assert.equal(readFileSync(join(dataDir, HB.stateFile), 'utf8'), corruptText, 'corrupt heartbeat-state must not be overwritten while degraded')
      const degraded = await statusOf(bridge)
      assert.equal(degraded.heartbeat.store.corrupt, true)
      assert.equal(degraded.heartbeat.emittedTotal, 1)
      // Fallback throttle: immediate second tick does not emit (inbox-derived observedAt is < 1000 ms old).
      await tickBridge(bridge, { settleMs: 90 })
      assert.deepEqual((await allBeats(bridge, rid)).map((beat) => beat.heartbeatSeq), [1], 'inbox-derived throttle blocks immediate repeat in fallback')
      await bridge.dispose()

      // Clean restart after removing the corrupt file: state store recovers, seq continues from inbox (2).
      rmSync(join(dataDir, HB.stateFile), { force: true })
      bridge = await boot({ slug: 'h13', controller, heartbeat: HB.fast, dataDir })
      const recovered = await statusOf(bridge)
      assert.equal(recovered.heartbeat.store.corrupt, false)
      assert.equal(recovered.heartbeat.store.available, true)
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: rid, count: 2 }) } })
      const after = await allBeats(bridge, rid)
      assert.deepEqual(after.map((beat) => beat.heartbeatSeq), [1, 2], 'seq continues from inbox max after recovery')
      assert.equal(after[1].messageId, HB.messageId(rid, session.sessionId, 1, 2))
      const state = readJsonFile(dataDir, HB.stateFile)
      assert.equal(state.version, 1)
      assert.equal(state.requests[rid].beatSeq, 2)
      return 'corrupt state: fallback beat seq 1, inbox-derived throttle, file untouched; clean restart recovers state and seq 2'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('H14 control prompt action candidate: continue-after-stop turn gets a real heartbeat for the control requestId; ended send turn gets none', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h14', controller, heartbeat: HB.fast })
    try {
      const session = heldSession(controller, 'h14', 'main')
      const ridTask = 'task-h14-stop-0001'
      const ridStop = 'stop-h14-0002'
      const ridContinue = 'cont-h14-0003'
      await sendHeld(bridge, session, { requestId: ridTask, text: 'original task to stop' })
      // Stop the held turn (native cancel accepted + aborted observed).
      const stop = await bridge.call('control', { requestId: ridStop, action: 'stop', target: session.sessionId, expectedTurn: 1, expectedRequestId: ridTask })
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.state, 'stopped', stop.text)
      assert.equal(stop.json.stopConfirmed, true)
      assert.equal(stop.json.nativeAccepted, true)
      assert.equal(controller.cancelCalls.length, 1)
      assert.equal(session.running, false)

      // Continue starts a new native turn with an explicit prompt owned by the control record.
      const cont = await bridge.call('control', { requestId: ridContinue, action: 'continue', target: session.sessionId, text: 'continue with explicit prompt', afterStopRequestId: ridStop })
      assert.equal(cont.status, 200, cont.text)
      await waitFor(() => session.running && session.activeTurn === 2, { timeoutMs: 3000, label: 'continue turn 2 active' })
      assert.equal(controller.promptCalls.filter((call) => call.requestId === ridContinue).length, 1, 'continue used one explicit native prompt')

      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { requestId: ridContinue, count: 1 }) } })
      const beats = await allBeats(bridge)
      const contBeats = beats.filter((beat) => beat.requestId === ridContinue)
      assert.equal(contBeats.length, 1, 'active turn created by control continue is a heartbeat-eligible authorized task')
      assert.equal(contBeats[0].sessionId, session.sessionId)
      assert.equal(contBeats[0].turn, 2)
      assert.equal(contBeats[0].state, 'running')
      assert.equal(contBeats[0].heartbeatSeq, 1)
      assert.equal(contBeats[0].heartbeat, true)
      assert.equal(contBeats[0].reportToUser, false)
      assert.equal(contBeats[0].messageId, HB.messageId(ridContinue, session.sessionId, 2, 1))
      assert.equal(contBeats[0].text, HB.text(ridContinue, 2, contBeats[0].observedAt))
      assert.ok(contBeats[0].recordState === 'delivered' || contBeats[0].recordState === 'claimed' || contBeats[0].recordState === null, `control recordState should be real state or null (got ${contBeats[0].recordState})`)
      assert.equal(beats.filter((beat) => beat.requestId === ridTask).length, 0, 'ended send turn gets no heartbeat even after continue')
      return 'continue turn 2 => heartbeat requestId=continue requestId, turn 2, seq 1; old ended send requestId silent'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('H11 load/backpressure: maxTasksPerTick bounds inspect+beats, ticks never overlap, all-inspect timeout => zero fabricated beats then real seq 1', async () => {
    // H11a: tick cap on 10 active tasks with maxTasksPerTick=3.
    const controller = createNativeFake()
    const bridge = await boot({ slug: 'h11', controller, heartbeat: { enabled: true, intervalMs: 1000, throttleMs: 0, maxTasksPerTick: 3 } })
    try {
      const sessions = []
      for (let i = 0; i < 10; i += 1) {
        const session = heldSession(controller, 'h11', `task${i}`)
        const rid = `task-h11-cap-${String(i).padStart(4, '0')}`
        await sendHeld(bridge, session, { requestId: rid, text: `load task ${i}` })
        sessions.push({ session, rid })
      }
      controller.resetCounters()
      await tickBridge(bridge, { waitFor: async () => { await waitForBeats(bridge, { count: 3 }) }, settleMs: 90 })
      const capBeats = await allBeats(bridge)
      assert.equal(capBeats.length, 3, 'maxTasksPerTick=3 caps beats for one tick even with 10 active tasks')
      assert.equal(controller.counters.inspect, 3, 'inspect calls bounded by maxTasksPerTick')
      assert.equal(controller.maxConcurrentInspect, 1, 'candidate inspect is sequential within a tick')
      assert.equal(controller.counters.prompt, 0, 'tick made no prompt calls')
      assert.equal(controller.counters.cancel, 0)
      for (const beat of capBeats) {
        assert.equal(beat.heartbeatSeq, 1)
        assert.equal(beat.lastVisibleProgress, null)
        assert.equal(beat.heartbeat, true)
      }
      assert.equal(new Set(capBeats.map((beat) => beat.messageId)).size, 3)
      const statusCap = (await hbOf(bridge)).hb
      assert.equal(statusCap.emittedTotal, 3)
      assert.equal(statusCap.maxTasksPerTick, 3)
      assert.equal(statusCap.lastErrorCode, null)
    } finally {
      await bridge.dispose()
    }

    // H11b: overlapping ticks with slow inspect must be guarded: at most one inspect in flight, no duplicate beats.
    const controllerB = createNativeFake()
    const bridgeB = await boot({ slug: 'h11b', controller: controllerB, heartbeat: { enabled: true, intervalMs: 1000, throttleMs: 0, maxTasksPerTick: 20 } })
    try {
      for (let i = 0; i < 3; i += 1) {
        const session = heldSession(controllerB, 'h11b', `task${i}`)
        await sendHeld(bridgeB, session, { requestId: `task-h11b-nonoverlap-000${i}`, text: `non-overlap task ${i}` })
      }
      controllerB.resetCounters()
      controllerB.inspectDelayMs = 70
      const ticks = await Promise.all([bridgeB.tick(), bridgeB.tick(), bridgeB.tick(), bridgeB.tick()])
      assert.ok(ticks.every((tick) => tick.ticked >= 1), 'all four manual tick invocations reached the timer callback')
      await waitForBeats(bridgeB, { count: 3 })
      await sleep(180)
      const nonOverlapBeats = await allBeats(bridgeB)
      assert.equal(nonOverlapBeats.length, 3, 'each active task got exactly one beat; overlapping ticks were skipped/serialized')
      assert.equal(controllerB.maxConcurrentInspect, 1, 'heartbeat ticks must never inspect concurrently (guarded non-overlap)')
      assert.ok(controllerB.counters.inspect >= 3 && controllerB.counters.inspect <= 12, `inspect calls bounded by ticks x cap (got ${controllerB.counters.inspect})`)
      assert.equal(controllerB.counters.prompt, 0)
      assert.equal(controllerB.counters.cancel, 0)
      for (const beat of nonOverlapBeats) assert.equal(beat.heartbeatSeq, 1)
      controllerB.inspectDelayMs = 0
    } finally {
      await bridgeB.dispose()
    }

    // H11c: inspect timeout under load => skip cycle, zero beats, bounded inspect calls, no retry storm; recovery emits real seq 1.
    const controllerC = createNativeFake()
    const bridgeC = await boot({ slug: 'h11c', controller: controllerC, heartbeat: { enabled: true, intervalMs: 1000, throttleMs: 0, maxTasksPerTick: 3 } })
    try {
      for (let i = 0; i < 6; i += 1) {
        const session = heldSession(controllerC, 'h11c', `task${i}`)
        await sendHeld(bridgeC, session, { requestId: `task-h11c-timeout-000${i}`, text: `inspect timeout task ${i}` })
      }
      controllerC.resetCounters()
      controllerC.failAllInspects('timeout')
      const beforeTimeout = (await hbOf(bridgeC)).hb
      await tickBridge(bridgeC, {
        settleMs: 100,
        waitFor: async () => { await waitFor(async () => controllerC.counters.inspect >= 3, { timeoutMs: 3000, label: '3 inspect attempts in fault tick' }) },
      })
      assert.equal((await allBeats(bridgeC)).length, 0, 'inspect timeout must never fabricate a heartbeat')
      assert.equal(controllerC.counters.inspect, 3, 'one faulted tick inspects at most maxTasksPerTick candidates (no per-failure retry storm)')
      const afterTimeout = (await hbOf(bridgeC)).hb
      assert.ok(afterTimeout.lastErrorCode !== null || afterTimeout.skippedTotal > beforeTimeout.skippedTotal, 'inspect timeout must be visible in status (lastErrorCode/skippedTotal)')
      assert.ok(afterTimeout.emittedTotal === 0, 'no emitted count on faulted ticks')
      assert.equal(controllerC.counters.prompt, 0)
      assert.equal(controllerC.counters.cancel, 0)

      // Second faulted tick: bounded again (<= 3 more inspects), still no beats, no unbounded retries.
      await tickBridge(bridgeC, {
        settleMs: 100,
        waitFor: async () => { await waitFor(async () => controllerC.counters.inspect >= 6, { timeoutMs: 3000, label: '6 inspect attempts after second fault tick' }) },
      })
      assert.equal((await allBeats(bridgeC)).length, 0)
      assert.equal(controllerC.counters.inspect, 6, 'faulted ticks stay bounded: 3 inspects per tick, no automatic retry loop')
      assert.ok(controllerC.counters.prompt === 0 && controllerC.counters.cancel === 0)

      // Native inspect recovers: next tick emits only real first beats (seq 1) for up to 3 tasks.
      controllerC.clearFaults()
      await tickBridge(bridgeC, { waitFor: async () => { await waitForBeats(bridgeC, { count: 3 }) }, settleMs: 90 })
      const recovered = await allBeats(bridgeC)
      assert.equal(recovered.length, 3, 'recovered tick emits maxTasksPerTick real beats')
      for (const beat of recovered) {
        assert.equal(beat.heartbeatSeq, 1, 'first real beat after timeout is seq 1 (no fabricated skipped sequence)')
        assert.equal(beat.lastVisibleProgress, null)
        assert.equal(beat.heartbeat, true)
      }
      assert.equal(controllerC.counters.inspect, 9, '3 inspects per tick across 3 ticks total; no retry storm')
      const statusRecovered = (await hbOf(bridgeC)).hb
      assert.equal(statusRecovered.emittedTotal, 3)
      assert.equal(statusRecovered.maxTasksPerTick, 3)
      return '10 tasks/cap3 => 3 beats+3 inspects; 4 rapid ticks with 70ms inspect => 3 beats max concurrency 1; inspect timeout => 0 beats, 3 inspects/tick, recovery seq 1'
    } finally {
      await bridgeC.dispose()
    }
  })
}

// ===========================================================================
// PART B — STOP PRE-ADMISSION / UNCERTAIN RECOVERY
// ===========================================================================

function assertPreAdmissionFlags(details, expected) {
  assert.ok(details !== null && typeof details === 'object', 'error.details present')
  assert.equal(details.stage, 'pre_admission')
  assert.equal(details.operationState, 'unadmitted')
  assert.equal(details.admissionState, 'unadmitted')
  assert.equal(details.nativeCancelCalled, false)
  assert.equal(details.nativeMutationAttempted, false)
  assert.equal(details.nativeAccepted, null)
  assert.equal(details.recordPersisted, false)
  assert.equal(details.controlRecordPersisted, false)
  assert.equal(details.admissionPersisted, true)
  assert.equal(details.maxAttempts, STOP.maxAttempts)
  for (const [key, value] of Object.entries(expected)) assert.equal(details[key], value, `error.details.${key}`)
}

async function controlCall(bridge, payload) {
  return await bridge.call('control', payload)
}

async function controlStatusCall(bridge, requestId, extra = {}) {
  return await bridge.call('control-status', { requestId, ...extra })
}

function stopPayload({ requestId, sessionId, expectedTurn = 1, expectedRequestId = null }) {
  return {
    requestId, action: 'stop', target: sessionId, expectedTurn,
    ...(expectedRequestId === null ? {} : { expectedRequestId }),
  }
}

function admissionFileRecord(dataDir, requestId) {
  const file = join(dataDir, STOP.admissionFile)
  if (!existsSync(file)) return null
  try {
    const store = readJsonFile(dataDir, STOP.admissionFile)
    return store.admissions?.[requestId] ?? null
  } catch {
    return null
  }
}

function controlFileRecord(dataDir, requestId) {
  const file = join(dataDir, 'control-operations.json')
  if (!existsSync(file)) return null
  try {
    const store = readJsonFile(dataDir, 'control-operations.json')
    return store.operations?.[requestId] ?? store.records?.[requestId] ?? null
  } catch {
    return null
  }
}

async function stopTests() {
  console.log('\n== stop recovery: pre-admission timeout / unadmitted / retry ==')

  await runTest('S1 pre-admission list timeout: 504 NATIVE_LIST_TIMEOUT (no raw 500/timeout text), admission target_resolve, control-status server_busy, reads do not consume attempts, retry attempt 2 => one cancel + stopped, replay safe', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's1', controller, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s1')
      const session = heldSession(controller, 's1', 'main')
      const taskId = 'task-s1-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: SECRET_TEXT('s1') })
      const stopId = 'stop-s1-list-timeout-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })
      const eventsBefore = cloneJson(controller.eventsFor(session.sessionId))
      const promptsBefore = controller.promptCalls.length
      assert.equal(controller.cancelCalls.length, 0)

      // Attempt 1: native list throws a synthetic DOMException TimeoutError.
      controller.failList('timeout', { times: 1 })
      const failed = await controlCall(bridge, payload)
      assert.equal(failed.status, 504, `pre-admission list timeout must be explicit 504, not 500: ${failed.text}`)
      assert.equal(failed.json.error.code, STOP.codes.listTimeout)
      assert.match(failed.json.error.message, /timed out/i)
      assert.ok(!failed.text.includes('The operation was aborted due to timeout'), 'raw native timeout message must not leak')
      assert.ok(!failed.text.includes('due to timeout'), 'no raw DOMException wording in the error body')
      assert.ok(!failed.text.includes('INTERNAL'), 'no raw 500/INTERNAL')
      const details = failed.json.error.details
      assertPreAdmissionFlags(details, {
        errorClass: 'TIMEOUT', serverBusy: true, timeoutKind: 'list', timeoutMs: 10000,
        nativeErrorName: 'TimeoutError', retryable: true, retryExhausted: false,
        attempts: 1, attemptsRemaining: 2, safeToRetrySameRequestId: true,
      })
      assert.equal(details.requestId, stopId)
      assert.equal(details.action, 'stop')
      assert.equal(details.admissionStage, 'target_resolve')
      assert.equal(typeof details.hint, 'string')
      assert.equal(controller.cancelCalls.length, 0, 'no native cancel on failed admission')
      assert.equal(controller.promptCalls.length, promptsBefore)
      assert.deepEqual(controller.eventsFor(session.sessionId), eventsBefore, 'failed admission mutated no native state')
      assert.equal(session.running, true)

      // Admission record persisted; target is only a sha256, no raw target/sessionId/text.
      const admission = admissionFileRecord(dataDir, stopId)
      assert.ok(admission !== null, 'control-admissions.json has the same-requestId admission record')
      assert.equal(admission.state, 'unadmitted')
      assert.equal(admission.stage, 'target_resolve')
      assert.equal(admission.attempts, 1)
      assert.equal(admission.maxAttempts, STOP.maxAttempts)
      assert.equal(admission.serverBusy, true)
      assert.equal(admission.errorCode, STOP.codes.listTimeout)
      assert.equal(admission.errorClass, 'TIMEOUT')
      assert.equal(admission.sessionId, null, 'session not bound at target-resolve stage')
      assert.equal(admission.nativeCancelCalled, false)
      assert.equal(admission.nativeMutationAttempted, false)
      assert.ok(typeof admission.targetHash === 'string' && admission.targetHash.length === 64, 'raw target stored only as sha256')
      const admissionText = readFileSync(join(dataDir, STOP.admissionFile), 'utf8')
      assert.ok(!admissionText.includes(session.sessionId), 'raw target/sessionId must not be stored in the admission store')
      assert.ok(!admissionText.includes(SECRET_TEXT('s1')), 'message text must not be stored in the admission store')
      assert.ok(!('text' in admission) || admission.text === undefined, 'no raw text field')
      assert.equal(controlFileRecord(dataDir, stopId), null, 'no control record for an unadmitted operation')

      // control-status with the same requestId: 200 admission-only receipt, state server_busy, read-only.
      const read1 = await controlStatusCall(bridge, stopId)
      assert.equal(read1.status, 200, `control-status for unadmitted must be 200, never 404: ${read1.text}`)
      const st = read1.json
      assert.equal(st.requestId, stopId)
      assert.equal(st.action, 'stop')
      assert.equal(st.state, 'server_busy')
      assert.equal(st.recordedState, 'unadmitted')
      assert.equal(st.operationState, 'unadmitted')
      assert.equal(st.admissionState, 'unadmitted')
      assert.equal(st.admissionStage, 'target_resolve')
      assert.equal(st.admissionPersisted, true)
      assert.equal(st.controlRecordPersisted, false)
      assert.equal(st.recordPersisted, false)
      assert.equal(st.inFlight, false)
      assert.equal(st.observed, false)
      assert.equal(st.liveAvailable, false)
      assert.equal(st.nativeAccepted, null)
      assert.equal(st.nativeCancelCalled, false)
      assert.equal(st.nativeMutationAttempted, false)
      assert.equal(st.stopAttribution, null)
      assert.equal(st.stopConfirmed, false)
      assert.equal(st.turnAbortedUnattributed, false)
      assert.equal(st.turnEnded, false)
      assert.equal(st.turnEndReasonKind, null)
      assert.equal(st.turn, null)
      assert.equal(st.serverBusy, true)
      assert.equal(st.retryable, true)
      assert.equal(st.safeToRetrySameRequestId, true)
      assert.equal(st.automaticRetry, false)
      assert.equal(st.attempts, 1)
      assert.equal(st.maxAttempts, STOP.maxAttempts)
      assert.equal(st.attemptsRemaining, 2)
      assert.equal(st.retryExhausted, false)
      assert.equal(st.errorCode, STOP.codes.listTimeout)
      assert.equal(st.errorClass, 'TIMEOUT')
      assert.equal(st.expectedTurn, 1)
      assert.equal(st.expectedRequestId, taskId)
      assert.deepEqual(st.lifecycle, [])
      assert.equal(st.nextSeq, null)
      assert.equal(st.sessionId, null)

      // Repeated read-only queries never consume attempts, never persist, never call native.
      const inspectBeforeReads = controller.counters.inspect
      const listBeforeReads = controller.counters.list
      for (let i = 0; i < 5; i += 1) {
        const again = await controlStatusCall(bridge, stopId)
        assert.equal(again.status, 200, again.text)
        assert.equal(again.json.state, 'server_busy')
        assert.equal(again.json.attempts, 1, 'control-status reads must not consume admission attempts')
      }
      assert.equal(controller.counters.list, listBeforeReads, 'control-status never lists native sessions')
      assert.equal(controller.counters.inspect, inspectBeforeReads, 'control-status never inspects native sessions')
      assert.equal(controller.cancelCalls.length, 0)

      // Attempt 2 (same requestId + same payload): native list recovers => admitted, one guarded cancel, stopped.
      const retried = await controlCall(bridge, payload)
      assert.equal(retried.status, 200, `same-ID retry after list recovery should succeed: ${retried.text}`)
      const r = retried.json
      assert.equal(r.state, 'stopped')
      assert.equal(r.stopConfirmed, true)
      assert.equal(r.turnAbortedUnattributed, false)
      assert.equal(r.stopAttribution, STOP.attributions.confirmedAborted)
      assert.equal(r.nativeAccepted, true)
      assert.equal(r.nativeCancelCalled, true)
      assert.equal(r.nativeMutationAttempted, true)
      assert.equal(r.turnEnded, true)
      assert.equal(r.turnEndReasonKind, 'aborted')
      assert.equal(r.aborted, true)
      assert.equal(r.observed, true)
      assert.equal(r.liveAvailable, true)
      assert.equal(r.recordPersisted, true)
      assert.equal(r.controlRecordPersisted, true)
      assert.equal(r.admissionPersisted, true)
      assert.equal(r.operationState, 'admitted')
      assert.equal(r.admissionState, 'admitted')
      assert.equal(r.attempts, 2)
      assert.equal(r.attemptsRemaining, 1)
      assert.equal(r.retryable, false)
      assert.equal(r.safeToRetrySameRequestId, false)
      assert.equal(r.automaticRetry, false)
      assert.equal(r.expectedTurn, 1)
      assert.equal(r.expectedRequestId, taskId)
      assert.equal(r.turn, 1)
      assert.equal(controller.cancelCalls.length, 1, 'exactly one native cancel on the successful retry')
      assert.equal(controller.cancelCalls[0].sessionId, session.sessionId)
      assert.equal(controller.promptCalls.length, promptsBefore, 'stop never prompts')
      await waitFor(() => !session.running, { timeoutMs: 3000, label: 'turn ended after successful stop' })
      assert.equal(controller.eventsFor(session.sessionId).filter((event) => event.type === 'turn/end').at(-1).data.reason.kind, 'aborted')
      assert.equal(admissionFileRecord(dataDir, stopId).state, 'admitted')
      assert.equal(admissionFileRecord(dataDir, stopId).attempts, 2)
      assert.equal(admissionFileRecord(dataDir, stopId).nativeCancelCalled, true)
      assert.equal(admissionFileRecord(dataDir, stopId).nativeAccepted, true)
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stopped')
      const controlText = readFileSync(join(dataDir, 'control-operations.json'), 'utf8')
      assert.ok(!controlText.includes(SECRET_TEXT('s1')), 'control store never stores message text')

      // Replay same requestId + payload: 200 stopped, no second cancel, no attempt consumption.
      const replay = await controlCall(bridge, payload)
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.state, 'stopped')
      assert.equal(replay.json.stopConfirmed, true)
      assert.equal(controller.cancelCalls.length, 1, 'replay must never duplicate native cancel')
      assert.equal(admissionFileRecord(dataDir, stopId).attempts, 2, 'admitted replay does not consume attempts')
      const statusStopped = await controlStatusCall(bridge, stopId)
      assert.equal(statusStopped.status, 200, statusStopped.text)
      assert.equal(statusStopped.json.state, 'stopped')
      assert.equal(statusStopped.json.stopConfirmed, true)
      assert.equal(statusStopped.json.observed, true)
      assert.equal(statusStopped.json.liveAvailable, true)
      assert.equal(statusStopped.json.nativeAccepted, true)
      assert.equal(statusStopped.json.turnEnded, true)
      assert.equal(statusStopped.json.turnEndReasonKind, 'aborted')
      assert.equal(statusStopped.json.stopAttribution, STOP.attributions.confirmedAborted)
      assert.equal(statusStopped.json.turnAbortedUnattributed, false)
      assert.equal(statusStopped.json.attempts, 2)
      assert.equal(statusStopped.json.retryable, false)
      assert.equal(statusStopped.json.safeToRetrySameRequestId, false)
      assert.ok(Array.isArray(statusStopped.json.lifecycle) && statusStopped.json.lifecycle.length >= 1)
      assert.ok(Number.isInteger(statusStopped.json.nextSeq))

      // No auto-resume / auto-continue: waiting does not start a new turn or prompt.
      await sleep(180)
      assert.equal(controller.promptCalls.length, promptsBefore)
      assert.equal(controller.cancelCalls.length, 1)
      assert.equal(session.running, false)
      assert.equal(session.turnSeq, 1)
      return 'list timeout => 504 NATIVE_LIST_TIMEOUT, unadmitted/target_resolve, status server_busy 200; 5 reads no attempt cost; retry#2 => 1 cancel/stopped; replay no extra cancel; no auto-resume'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('S2 pre-admission inspect timeout: 504 CONTROL_INSPECT_TIMEOUT, session bound at inspect stage, control-status server_busy, retry => single cancel/stopped', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's2', controller, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s2')
      const session = heldSession(controller, 's2', 'main')
      const taskId = 'task-s2-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: SECRET_TEXT('s2') })
      const stopId = 'stop-s2-inspect-timeout-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })
      const promptsBefore = controller.promptCalls.length

      controller.failInspect('timeout', { times: 1 })
      const failed = await controlCall(bridge, payload)
      assert.equal(failed.status, 504, `precheck inspect timeout must be explicit 504: ${failed.text}`)
      assert.equal(failed.json.error.code, STOP.codes.inspectTimeout)
      assert.ok(!failed.text.includes('The operation was aborted due to timeout'), 'raw timeout message must not leak')
      assert.ok(!failed.text.includes('INTERNAL'))
      const details = failed.json.error.details
      assertPreAdmissionFlags(details, {
        errorClass: 'TIMEOUT', serverBusy: true, timeoutKind: 'inspect', timeoutMs: 15000,
        nativeErrorName: 'TimeoutError', retryable: true, retryExhausted: false,
        attempts: 1, attemptsRemaining: 2, safeToRetrySameRequestId: true,
      })
      assert.equal(details.admissionStage, 'inspect')
      assert.equal(details.sessionId, session.sessionId, 'session bound before precheck inspect')
      assert.equal(controller.cancelCalls.length, 0, 'no native cancel on precheck inspect timeout')
      assert.equal(controller.promptCalls.length, promptsBefore)
      assert.equal(session.running, true)
      assert.equal(controller.eventsFor(session.sessionId).filter((event) => event.type === 'turn/end').length, 0)

      const admission = admissionFileRecord(dataDir, stopId)
      assert.ok(admission !== null)
      assert.equal(admission.state, 'unadmitted')
      assert.equal(admission.stage, 'inspect')
      assert.equal(admission.sessionId, session.sessionId)
      assert.equal(admission.sessionCwd, session.cwd)
      assert.equal(admission.origin, 'user')
      assert.equal(admission.attempts, 1)
      assert.equal(admission.errorCode, STOP.codes.inspectTimeout)
      assert.equal(admission.errorClass, 'TIMEOUT')
      assert.equal(admission.serverBusy, true)
      assert.ok(typeof admission.payloadHash === 'string' && admission.payloadHash.length === 64)
      assert.equal(admission.nativeCancelCalled, false)
      assert.equal(admission.nativeMutationAttempted, false)
      assert.equal(controlFileRecord(dataDir, stopId), null, 'no control record before admission')

      const read = await controlStatusCall(bridge, stopId)
      assert.equal(read.status, 200, read.text)
      const st = read.json
      assert.equal(st.state, 'server_busy')
      assert.equal(st.operationState, 'unadmitted')
      assert.equal(st.admissionState, 'unadmitted')
      assert.equal(st.admissionStage, 'inspect')
      assert.equal(st.sessionId, session.sessionId)
      assert.equal(st.recordedState, 'unadmitted')
      assert.equal(st.admissionPersisted, true)
      assert.equal(st.recordPersisted, false)
      assert.equal(st.controlRecordPersisted, false)
      assert.equal(st.inFlight, false)
      assert.equal(st.observed, false)
      assert.equal(st.liveAvailable, false)
      assert.equal(st.serverBusy, true)
      assert.equal(st.retryable, true)
      assert.equal(st.safeToRetrySameRequestId, true)
      assert.equal(st.automaticRetry, false)
      assert.equal(st.attempts, 1)
      assert.equal(st.attemptsRemaining, 2)
      assert.equal(st.errorCode, STOP.codes.inspectTimeout)
      assert.equal(st.errorClass, 'TIMEOUT')
      assert.equal(st.stopConfirmed, false)
      assert.equal(st.turnAbortedUnattributed, false)
      assert.equal(st.turnEnded, false)
      assert.equal(st.nativeCancelCalled, false)
      assert.deepEqual(st.lifecycle, [])
      for (let i = 0; i < 4; i += 1) {
        const again = await controlStatusCall(bridge, stopId)
        assert.equal(again.json.attempts, 1, 'control-status reads never consume attempts')
      }
      assert.equal(controller.cancelCalls.length, 0)
      const listBeforeRetry = controller.counters.list

      // Retry (attempt 2): the admission binding (sessionId/cwd/origin bound at the inspect stage) lets the
      // replay skip listAll (F2); admission succeeds; exactly one native cancel; stopped only when observed aborted.
      const retried = await controlCall(bridge, payload)
      assert.equal(controller.counters.list, listBeforeRetry, 'admission-bound same-ID retry must skip listAll (session already bound at inspect stage)')
      assert.equal(retried.status, 200, retried.text)
      assert.equal(retried.json.state, 'stopped')
      assert.equal(retried.json.stopConfirmed, true)
      assert.equal(retried.json.stopAttribution, STOP.attributions.confirmedAborted)
      assert.equal(retried.json.nativeAccepted, true)
      assert.equal(retried.json.turnEnded, true)
      assert.equal(retried.json.turnEndReasonKind, 'aborted')
      assert.equal(retried.json.attempts, 2)
      assert.equal(retried.json.retryable, false)
      assert.equal(controller.cancelCalls.length, 1)
      assert.equal(controller.promptCalls.length, promptsBefore)
      await waitFor(() => !session.running, { timeoutMs: 3000, label: 'turn ended after stop retry' })
      const replay = await controlCall(bridge, payload)
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.state, 'stopped')
      assert.equal(controller.cancelCalls.length, 1, 'replay never duplicates native cancel')
      const finalStatus = await controlStatusCall(bridge, stopId)
      assert.equal(finalStatus.status, 200, finalStatus.text)
      assert.equal(finalStatus.json.state, 'stopped')
      assert.equal(finalStatus.json.stopConfirmed, true)
      assert.equal(finalStatus.json.admissionStage, 'native')
      assert.equal(finalStatus.json.attempts, 2)
      assert.equal(finalStatus.json.safeToRetrySameRequestId, false)
      assert.equal(finalStatus.json.automaticRetry, false)
      return 'inspect timeout => 504 CONTROL_INSPECT_TIMEOUT, session/cwd/origin bound, status server_busy; retry#2 => 1 cancel + stopped; replay no duplicate cancel'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('S2b transient non-timeout failures: 502 NATIVE_LIST_FAILED / 502 CONTROL_INSPECT_FAILED (no timeout fields, serverBusy false), 3rd attempt succeeds, retry exhaustion on 4th => 429 no native', async () => {
    // Part 1: non-timeout list/inspect failures -> explicit 502, state unadmitted, then attempt 3 succeeds.
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's2b', controller, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s2b')
      const session = heldSession(controller, 's2b', 'main')
      const taskId = 'task-s2b-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: 'non-timeout pre-admission task' })
      const stopId = 'stop-s2b-nontimeout-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })

      controller.failList('throw', { times: 1 })
      const listFailed = await controlCall(bridge, payload)
      assert.equal(listFailed.status, 502, `non-timeout list failure must be 502: ${listFailed.text}`)
      assert.equal(listFailed.json.error.code, STOP.codes.listFailed)
      const dl = listFailed.json.error.details
      assertPreAdmissionFlags(dl, {
        errorClass: 'NATIVE_ERROR', serverBusy: false, retryable: true, retryExhausted: false,
        attempts: 1, attemptsRemaining: 2, safeToRetrySameRequestId: true,
      })
      assert.equal(dl.admissionStage, 'target_resolve')
      assert.ok(!('timeoutKind' in dl), 'non-timeout failure must not claim timeoutKind')
      assert.ok(!('timeoutMs' in dl), 'non-timeout failure must not claim timeoutMs')
      assert.equal(controller.cancelCalls.length, 0)
      const status1 = await controlStatusCall(bridge, stopId)
      assert.equal(status1.status, 200, status1.text)
      assert.equal(status1.json.state, 'unadmitted')
      assert.equal(status1.json.serverBusy, false)
      assert.equal(status1.json.errorCode, STOP.codes.listFailed)
      assert.equal(status1.json.errorClass, 'NATIVE_ERROR')
      assert.equal(status1.json.attempts, 1)

      controller.failInspect('throw', { times: 1 })
      const inspectFailed = await controlCall(bridge, payload)
      assert.equal(inspectFailed.status, 502, `non-timeout inspect failure must be 502: ${inspectFailed.text}`)
      assert.equal(inspectFailed.json.error.code, STOP.codes.inspectFailed)
      const di = inspectFailed.json.error.details
      assertPreAdmissionFlags(di, {
        errorClass: 'NATIVE_ERROR', serverBusy: false, retryable: true, retryExhausted: false,
        attempts: 2, attemptsRemaining: 1, safeToRetrySameRequestId: true,
      })
      assert.equal(di.admissionStage, 'inspect')
      assert.equal(di.sessionId, session.sessionId)
      assert.ok(!('timeoutKind' in di))
      assert.equal(controller.cancelCalls.length, 0)
      const status2 = await controlStatusCall(bridge, stopId)
      assert.equal(status2.json.state, 'unadmitted')
      assert.equal(status2.json.serverBusy, false)
      assert.equal(status2.json.errorCode, STOP.codes.inspectFailed)
      assert.equal(status2.json.attempts, 2)

      // Attempt 3 of 3 succeeds; exactly one cancel.
      const third = await controlCall(bridge, payload)
      assert.equal(third.status, 200, third.text)
      assert.equal(third.json.state, 'stopped')
      assert.equal(third.json.stopConfirmed, true)
      assert.equal(third.json.attempts, 3)
      assert.equal(third.json.attemptsRemaining, 0)
      assert.equal(third.json.retryable, false)
      assert.equal(third.json.safeToRetrySameRequestId, false)
      assert.equal(controller.cancelCalls.length, 1)
      assert.equal(admissionFileRecord(dataDir, stopId).attempts, 3)
      assert.equal(admissionFileRecord(dataDir, stopId).state, 'admitted')
    } finally {
      await bridge.dispose()
    }

    // Part 2: 3 transient list timeouts exhaust the same-ID budget; 4th POST => 429, no native calls; same ID stays dead.
    const controller2 = createNativeFake()
    const bridge2 = await boot({ slug: 's2b-exhaust', controller: controller2, heartbeat: { enabled: false } })
    try {
      const dataDir2 = bridgeDataDir('s2b-exhaust')
      const session = heldSession(controller2, 's2b-exhaust', 'main')
      const taskId = 'task-s2b-exhaust-0001'
      await sendHeld(bridge2, session, { requestId: taskId, text: 'exhaustion task' })
      const stopId = 'stop-s2b-exhaust-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })
      controller2.failAllLists('timeout')
      const listCallsBefore = controller2.counters.list
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const failed = await controlCall(bridge2, payload)
        assert.equal(failed.status, 504, `attempt ${attempt}: ${failed.text}`)
        assert.equal(failed.json.error.code, STOP.codes.listTimeout)
        const d = failed.json.error.details
        assert.equal(d.attempts, attempt)
        assert.equal(d.attemptsRemaining, 3 - attempt)
        assert.equal(d.retryable, attempt < 3, `attempt ${attempt} retryable flag`)
        assert.equal(d.retryExhausted, attempt >= 3, `attempt ${attempt} retryExhausted flag`)
        assert.equal(d.safeToRetrySameRequestId, attempt < 3, `attempt ${attempt} safeToRetrySameRequestId flag`)
        assert.equal(d.nativeCancelCalled, false)
      }
      const listCallsAfterThree = controller2.counters.list
      assert.equal(listCallsAfterThree - listCallsBefore, 3, 'exactly one native list attempt per admission attempt')
      const st3 = await controlStatusCall(bridge2, stopId)
      assert.equal(st3.status, 200, st3.text)
      assert.equal(st3.json.state, 'server_busy')
      assert.equal(st3.json.attempts, 3)
      assert.equal(st3.json.attemptsRemaining, 0)
      assert.equal(st3.json.retryExhausted, true)
      assert.equal(st3.json.retryable, false)
      assert.equal(st3.json.safeToRetrySameRequestId, false)

      // 4th POST: 429 CONTROL_ADMISSION_RETRY_EXHAUSTED, no native call, no cancel, attempts unchanged.
      const fourth = await controlCall(bridge2, payload)
      assert.equal(fourth.status, 429, `4th same-ID POST after exhaustion must be 429: ${fourth.text}`)
      assert.equal(fourth.json.error.code, STOP.codes.retryExhausted)
      const d4 = fourth.json.error.details
      assert.equal(d4.requestId, stopId)
      assert.equal(d4.action, 'stop')
      assert.equal(d4.operationState, 'unadmitted')
      assert.equal(d4.admissionState, 'unadmitted')
      assert.equal(d4.attempts, 3)
      assert.equal(d4.maxAttempts, 3)
      assert.equal(d4.retryable, false)
      assert.equal(d4.safeToRetrySameRequestId, false)
      assert.equal(d4.lastErrorCode, STOP.codes.listTimeout)
      assert.equal(d4.nativeCancelCalled, false)
      assert.equal(d4.nativeMutationAttempted, false)
      assert.equal(d4.recordPersisted, false)
      assert.equal(d4.admissionPersisted, true)
      assert.equal(controller2.counters.list, listCallsAfterThree, 'exhausted same-ID POST makes zero native list calls')
      assert.equal(controller2.cancelCalls.length, 0)
      assert.equal(session.running, true)
      // Still exhausted even after the native fault clears; same ID cannot succeed after 429.
      controller2.clearFaults()
      const fifth = await controlCall(bridge2, payload)
      assert.equal(fifth.status, 429, `exhausted same ID must remain 429 without a new requestId: ${fifth.text}`)
      assert.equal(fifth.json.error.code, STOP.codes.retryExhausted)
      assert.equal(controller2.cancelCalls.length, 0, 'no cancel after exhausted same-ID POSTs')
      assert.equal(controller2.counters.list, listCallsAfterThree)
      const stAfter = await controlStatusCall(bridge2, stopId)
      assert.equal(stAfter.status, 200, stAfter.text)
      assert.equal(stAfter.json.state, 'server_busy')
      assert.equal(stAfter.json.attempts, 3)
      assert.equal(stAfter.json.retryExhausted, true)
      assert.equal(stAfter.json.errorCode, STOP.codes.listTimeout)
      assert.equal(controller2.eventsFor(session.sessionId).filter((event) => event.type === 'turn/end').length, 0, 'turn untouched')
      // A fresh requestId can still stop the same live turn once.
      const freshId = 'stop-s2b-exhaust-fresh-0002'
      const fresh = await controlCall(bridge2, stopPayload({ requestId: freshId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId }))
      assert.equal(fresh.status, 200, fresh.text)
      assert.equal(fresh.json.state, 'stopped')
      assert.equal(controller2.cancelCalls.length, 1)
      return '502 list/inspect explicit (no timeout fields); attempts 1..3; retry#3 stopped; 3 timeouts => 4th/5th same-ID 429 no native; fresh ID stops once'
    } finally {
      await bridge2.dispose()
    }
  })

  console.log('\n== stop recovery: uncertain / attribution / success proof ==')

  await runTest('S3 cancel uncertain (throw): 502 CONTROL_CANCEL_UNCERTAIN/stop_uncertain, replay+status never re-cancel, external abort => turnAbortedUnattributed never stopped, no auto raise/resume', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's3', controller, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s3')
      const session = heldSession(controller, 's3', 'main')
      const taskId = 'task-s3-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: 'uncertain cancel task' })
      const stopId = 'stop-s3-cancel-throw-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })
      const promptsBefore = controller.promptCalls.length

      controller.setCancelMode('throw')
      const failed = await controlCall(bridge, payload)
      assert.equal(failed.status, 502, `uncertain cancel must be explicit 502, not stopped/500: ${failed.text}`)
      assert.equal(failed.json.error.code, STOP.codes.cancelUncertain)
      assert.ok(!failed.text.includes('mock native cancel'), 'raw native cancel error text must not leak')
      const d = failed.json.error.details
      assert.equal(d.requestId, stopId)
      assert.equal(d.action, 'stop')
      assert.equal(d.state, 'stop_uncertain')
      assert.equal(d.operationState, 'uncertain')
      assert.equal(d.admissionState, 'admitted')
      assert.equal(d.nativeCancelCalled, true)
      assert.equal(d.nativeMutationAttempted, true)
      assert.equal(d.nativeAccepted, null)
      assert.equal(d.stopAttribution, STOP.attributions.cancelUncertain)
      assert.equal(d.stopConfirmed, false)
      assert.equal(d.turnAbortedUnattributed, false)
      assert.equal(d.turnEnded, false)
      assert.equal(d.turnEndReasonKind, null)
      assert.equal(d.observed, true, 'initial uncertain 502 carries the fresh observation (turn still running)')
      assert.equal(d.liveAvailable, true)
      assert.equal(d.recordPersisted, true)
      assert.equal(d.controlRecordPersisted, true)
      assert.equal(d.admissionPersisted, true)
      assert.equal(d.retryable, false)
      assert.equal(d.safeToRetrySameRequestId, false)
      assert.equal(d.automaticRetry, false)
      assert.equal(d.attempts, 1)
      assert.equal(d.errorCode, STOP.codes.cancelUncertain)
      assert.equal(controller.cancelCalls.length, 1, 'cancel was attempted exactly once')
      assert.equal(session.running, true, 'throwing cancel before abort leaves the turn running')
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stop_uncertain')
      assert.equal(admissionFileRecord(dataDir, stopId).nativeCancelCalled, true)
      assert.equal(admissionFileRecord(dataDir, stopId).nativeAccepted, null)

      // control-status: 200 stop_uncertain, read-only; never re-cancels.
      for (let i = 0; i < 3; i += 1) {
        const st = await controlStatusCall(bridge, stopId)
        assert.equal(st.status, 200, st.text)
        assert.equal(st.json.state, 'stop_uncertain')
        assert.equal(st.json.operationState, 'uncertain')
        assert.equal(st.json.admissionState, 'admitted')
        assert.equal(st.json.nativeCancelCalled, true)
        assert.equal(st.json.nativeAccepted, null)
        assert.equal(st.json.stopAttribution, STOP.attributions.cancelUncertain)
        assert.equal(st.json.stopConfirmed, false)
        assert.equal(st.json.turnAbortedUnattributed, false)
        assert.equal(st.json.turnEnded, false)
        assert.equal(st.json.turnEndReasonKind, null)
        assert.equal(st.json.recordPersisted, true)
        assert.equal(st.json.controlRecordPersisted, true)
        assert.equal(st.json.retryable, false)
        assert.equal(st.json.safeToRetrySameRequestId, false)
        assert.equal(st.json.automaticRetry, false)
        assert.equal(st.json.errorCode, STOP.codes.cancelUncertain)
        assert.equal(st.json.attempts, 1)
      }
      assert.equal(controller.cancelCalls.length, 1, 'control-status never calls cancel')

      // Replay same requestId + same payload: 502 uncertainty, still no second cancel, no auto retry.
      const replay = await controlCall(bridge, payload)
      assert.equal(replay.status, 502, `replaying an uncertain cancel must not report success: ${replay.text}`)
      assert.equal(replay.json.error.code, STOP.codes.cancelUncertain)
      assert.equal(replay.json.error.details.state, 'stop_uncertain')
      assert.equal(replay.json.error.details.stopConfirmed, false)
      assert.equal(replay.json.error.details.nativeCancelCalled, true)
      assert.equal(replay.json.error.details.nativeAccepted, null)
      assert.equal(replay.json.error.details.automaticRetry, false)
      assert.equal(controller.cancelCalls.length, 1, 'replay never duplicates native cancel')
      assert.equal(admissionFileRecord(dataDir, stopId).attempts, 1)
      await sleep(180)
      assert.equal(controller.cancelCalls.length, 1, 'no automatic retry of native cancel')
      assert.equal(controller.promptCalls.length, promptsBefore, 'no auto continue/resume')

      // Attribution edge: the turn now aborts by ANOTHER actor; native cancel was never confirmed.
      controller.abortByOther(session, 1)
      await waitFor(() => !session.running, { timeoutMs: 3000, label: 'external abort of uncertain turn' })
      assert.equal(controller.eventsFor(session.sessionId).filter((event) => event.type === 'turn/end').at(-1).data.reason.kind, 'aborted')
      assert.equal(controller.cancelCalls.length, 1, 'external abort is not a bridge cancel call')
      const attributed = await controlStatusCall(bridge, stopId)
      assert.equal(attributed.status, 200, attributed.text)
      const at = attributed.json
      assert.equal(at.state, 'stop_uncertain', 'aborted without confirmed native cancel must never become stopped')
      assert.equal(at.stopConfirmed, false)
      assert.equal(at.turnAbortedUnattributed, true)
      assert.equal(at.stopAttribution, STOP.attributions.abortedUnattributed)
      assert.equal(at.turnEnded, true)
      assert.equal(at.turnEndReasonKind, 'aborted')
      assert.equal(at.nativeAccepted, null)
      assert.equal(at.nativeCancelCalled, true)
      assert.equal(at.recordedState, 'stop_uncertain')
      // F3: unattributed aborted stop_uncertain is terminal-uncertain, never retryable.
      assert.equal(at.retryable, false)
      assert.equal(at.safeToRetrySameRequestId, false)
      assert.equal(at.automaticRetry, false)
      assert.equal(controller.cancelCalls.length, 1, 'status never calls cancel')
      assert.ok(!JSON.stringify(attributed.json).includes('"state":"stopped"'), 'never reports stopped')

      // Replay after external abort: still 502 (nativeCancelCalled=true => CONTROL_CANCEL_UNCERTAIN), no cancel.
      const replayAborted = await controlCall(bridge, payload)
      assert.equal(replayAborted.status, 502, replayAborted.text)
      assert.equal(replayAborted.json.error.code, STOP.codes.cancelUncertain)
      assert.equal(replayAborted.json.error.details.state, 'stop_uncertain')
      assert.equal(replayAborted.json.error.details.stopConfirmed, false)
      assert.equal(replayAborted.json.error.details.turnAbortedUnattributed, true)
      assert.equal(replayAborted.json.error.details.stopAttribution, STOP.attributions.abortedUnattributed)
      assert.equal(replayAborted.json.error.details.turnEnded, true)
      assert.equal(replayAborted.json.error.details.turnEndReasonKind, 'aborted')
      assert.equal(replayAborted.json.error.details.retryable, false)
      assert.equal(replayAborted.json.error.details.safeToRetrySameRequestId, false)
      assert.equal(replayAborted.json.error.details.automaticRetry, false)
      assert.equal(controller.cancelCalls.length, 1, 'replay after abort never re-cancels')
      assert.equal(controller.promptCalls.length, promptsBefore)
      return 'throw cancel => 502/stop_uncertain/cancel_outcome_uncertain, 1 cancel; replay+3 status no re-cancel; external abort => stop_uncertain/turn_aborted_unattributed/stopConfirmed:false, never stopped'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('S3b accepted-but-not-ended: stop_accepted (no duplicate cancel on replay); external abort => stopped only when nativeAccepted && observed aborted; completed => turn_completed; failed => stop_uncertain/502', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's3b', controller, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s3b')
      const mk = async (name) => {
        const session = heldSession(controller, 's3b', name)
        const taskId = `task-s3b-${name}-0001`
        await sendHeld(bridge, session, { requestId: taskId, text: `${name} accepted-no-abort task` })
        return { session, taskId }
      }
      const abortCase = await mk('abortcase')
      const completedCase = await mk('completedcase')
      const failedCase = await mk('failedcase')
      controller.setCancelMode('acceptedNoAbort')
      const promptsBefore = controller.promptCalls.length

      // --- case A: cancel accepted, turn still running => stop_accepted; replay 200, one cancel; external abort => stopped.
      const stopA = 'stop-s3b-abortcase-0001'
      const payloadA = stopPayload({ requestId: stopA, sessionId: abortCase.session.sessionId, expectedTurn: 1, expectedRequestId: abortCase.taskId })
      const firstA = await controlCall(bridge, payloadA)
      assert.equal(firstA.status, 200, firstA.text)
      const a1 = firstA.json
      assert.equal(a1.state, 'stop_accepted', 'cancel accepted but turn not ended yet => stop_accepted, NOT stopped')
      assert.equal(a1.stopConfirmed, false)
      assert.equal(a1.stopAttribution, STOP.attributions.acceptedAwaitingEnd)
      assert.equal(a1.nativeAccepted, true)
      assert.equal(a1.nativeCancelCalled, true)
      assert.equal(a1.turnEnded, false)
      assert.equal(a1.turnAbortedUnattributed, false)
      assert.equal(a1.recordedState, 'stop_accepted')
      assert.equal(a1.retryable, false)
      assert.equal(a1.safeToRetrySameRequestId, false)
      assert.equal(controller.cancelCalls.length, 1)
      assert.equal(abortCase.session.running, true)
      const statusA1 = await controlStatusCall(bridge, stopA)
      assert.equal(statusA1.status, 200, statusA1.text)
      assert.equal(statusA1.json.state, 'stop_accepted')
      assert.equal(statusA1.json.stopConfirmed, false)
      assert.equal(statusA1.json.nativeAccepted, true)
      assert.equal(statusA1.json.stopAttribution, STOP.attributions.acceptedAwaitingEnd)
      assert.equal(controller.cancelCalls.length, 1)
      const replayA = await controlCall(bridge, payloadA)
      assert.equal(replayA.status, 200, replayA.text)
      assert.equal(replayA.json.state, 'stop_accepted')
      assert.equal(controller.cancelCalls.length, 1, 'replay with nativeCancelCalled=true never calls cancel again')
      // External abort now ends the turn; native cancel was accepted, so observed aborted + accepted => stopped.
      controller.abortByOther(abortCase.session, 1)
      await waitFor(() => !abortCase.session.running, { timeoutMs: 3000, label: 'abortcase external abort' })
      const statusA2 = await controlStatusCall(bridge, stopA)
      assert.equal(statusA2.status, 200, statusA2.text)
      assert.equal(statusA2.json.state, 'stopped', 'observed aborted + nativeAccepted true => stopped')
      assert.equal(statusA2.json.stopConfirmed, true)
      assert.equal(statusA2.json.turnEnded, true)
      assert.equal(statusA2.json.turnEndReasonKind, 'aborted')
      assert.equal(statusA2.json.turnAbortedUnattributed, false)
      assert.equal(statusA2.json.stopAttribution, STOP.attributions.confirmedAborted)
      assert.equal(controller.cancelCalls.length, 1)

      // --- case B: cancel accepted, turn ends completed => turn_completed (not stopped), replay 200, one cancel.
      const stopB = 'stop-s3b-completedcase-0001'
      const payloadB = stopPayload({ requestId: stopB, sessionId: completedCase.session.sessionId, expectedTurn: 1, expectedRequestId: completedCase.taskId })
      const firstB = await controlCall(bridge, payloadB)
      assert.equal(firstB.status, 200, firstB.text)
      assert.equal(firstB.json.state, 'stop_accepted')
      assert.equal(controller.cancelCalls.length, 2)
      controller.releaseTurn(completedCase.session, 1)
      await waitFor(() => !completedCase.session.running, { timeoutMs: 3000, label: 'completedcase turn completed' })
      const statusB = await controlStatusCall(bridge, stopB)
      assert.equal(statusB.status, 200, statusB.text)
      assert.equal(statusB.json.state, 'turn_completed', 'completed turn is not a successful stop')
      assert.equal(statusB.json.stopConfirmed, false)
      assert.equal(statusB.json.stopAttribution, STOP.attributions.acceptedCompleted)
      assert.equal(statusB.json.turnEnded, true)
      assert.equal(statusB.json.turnEndReasonKind, 'completed')
      assert.equal(statusB.json.aborted, false)
      assert.equal(statusB.json.nativeAccepted, true)
      const replayB = await controlCall(bridge, payloadB)
      assert.equal(replayB.status, 200, replayB.text)
      assert.equal(replayB.json.state, 'turn_completed')
      assert.equal(controller.cancelCalls.length, 2, 'replay never calls cancel again')
      assert.equal(completedCase.session.running, false)

      // --- case C: cancel accepted, turn ends failed => stop_uncertain, replay 502 CONTROL_CANCEL_UNCERTAIN, one cancel.
      const stopC = 'stop-s3b-failedcase-0001'
      const payloadC = stopPayload({ requestId: stopC, sessionId: failedCase.session.sessionId, expectedTurn: 1, expectedRequestId: failedCase.taskId })
      const firstC = await controlCall(bridge, payloadC)
      assert.equal(firstC.status, 200, firstC.text)
      assert.equal(firstC.json.state, 'stop_accepted')
      assert.equal(controller.cancelCalls.length, 3)
      controller.failTurn(failedCase.session, 1, 'MOCK_TURN_FAILED')
      await waitFor(() => !failedCase.session.running, { timeoutMs: 3000, label: 'failedcase turn failed' })
      const statusC = await controlStatusCall(bridge, stopC)
      assert.equal(statusC.status, 200, statusC.text)
      assert.equal(statusC.json.state, 'stop_uncertain', 'turn ended with non-aborted reason => not stopped')
      assert.equal(statusC.json.stopConfirmed, false)
      assert.equal(statusC.json.stopAttribution, STOP.attributions.acceptedOtherEnd)
      assert.equal(statusC.json.turnEnded, true)
      assert.equal(statusC.json.turnEndReasonKind, 'error')
      assert.equal(statusC.json.turnAbortedUnattributed, false)
      assert.equal(statusC.json.nativeAccepted, true)
      const replayC = await controlCall(bridge, payloadC)
      assert.equal(replayC.status, 502, `stop replay with ended-other-reason must be 502 uncertainty, not 200/replay success: ${replayC.text}`)
      assert.equal(replayC.json.error.code, STOP.codes.cancelUncertain)
      assert.equal(replayC.json.error.details.state, 'stop_uncertain')
      assert.equal(replayC.json.error.details.stopAttribution, STOP.attributions.acceptedOtherEnd)
      assert.equal(replayC.json.error.details.stopConfirmed, false)
      assert.equal(controller.cancelCalls.length, 3, 'replay never calls cancel again')
      assert.equal(controller.promptCalls.length, promptsBefore, 'no auto continue/resume')
      for (const session of [abortCase.session, completedCase.session, failedCase.session]) {
        assert.equal(session.running, false)
        assert.equal(session.turnSeq, 1, 'no auto-started continuation turn')
      }
      // control-status is read-only: the externally-aborted case reports public state stopped from the
      // observed record.nativeAccepted + aborted turn, while the persisted recorded state stays stop_accepted.
      assert.equal(controlFileRecord(dataDir, stopA).state, 'stop_accepted', 'read-only status must not rewrite the recorded state')
      assert.equal(controlFileRecord(dataDir, stopA).nativeAccepted, true)
      return 'stop_accepted + external abort => stopped (recorded stop_accepted preserved); completed => turn_completed/not stopped; other reason => stop_uncertain+502; each case exactly 1 cancel across replay'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('S3c cancel throws AFTER abort: turn aborted but native cancel unconfirmed => stop_uncertain/turnAbortedUnattributed, never stopped, replay 502 no duplicate cancel', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's3c', controller, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s3c')
      const session = heldSession(controller, 's3c', 'main')
      const taskId = 'task-s3c-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: 'throw-after-abort task' })
      const stopId = 'stop-s3c-throw-after-abort-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })
      controller.setCancelMode('throwAfterAbort')
      const failed = await controlCall(bridge, payload)
      assert.equal(failed.status, 502, `cancel throw-after-abort must be 502 uncertain: ${failed.text}`)
      assert.equal(failed.json.error.code, STOP.codes.cancelUncertain)
      const d = failed.json.error.details
      // The initial 502 is a guard/cancel error body (not yet a fresh observation receipt); the
      // authoritative attribution is verified through control-status below.
      assert.equal(d.state, 'stop_uncertain')
      assert.equal(d.nativeCancelCalled, true)
      assert.equal(d.nativeAccepted, null)
      assert.equal(d.stopAttribution, STOP.attributions.cancelUncertain)
      assert.equal(d.stopConfirmed, false)
      assert.equal(d.turnAbortedUnattributed, false)
      assert.equal(d.recordPersisted, true)
      assert.equal(d.retryable, false)
      assert.equal(d.safeToRetrySameRequestId, false)
      assert.equal(controller.cancelCalls.length, 1)
      await waitFor(() => !session.running, { timeoutMs: 3000, label: 'turn aborted by thrown cancel' })
      assert.equal(controller.eventsFor(session.sessionId).filter((event) => event.type === 'turn/end').at(-1).data.reason.kind, 'aborted')
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stop_uncertain')
      assert.equal(controlFileRecord(dataDir, stopId).nativeAccepted, null)
      assert.equal(admissionFileRecord(dataDir, stopId).nativeCancelCalled, true)

      const st = await controlStatusCall(bridge, stopId)
      assert.equal(st.status, 200, st.text)
      assert.equal(st.json.state, 'stop_uncertain', 'aborted turn with unconfirmed native cancel must never be reported as stopped')
      assert.equal(st.json.stopConfirmed, false)
      assert.equal(st.json.turnAbortedUnattributed, true)
      assert.equal(st.json.stopAttribution, STOP.attributions.abortedUnattributed)
      assert.equal(st.json.turnEnded, true)
      assert.equal(st.json.turnEndReasonKind, 'aborted')
      assert.equal(st.json.nativeAccepted, null)
      assert.equal(st.json.nativeCancelCalled, true)
      assert.equal(st.json.retryable, false)
      assert.equal(st.json.safeToRetrySameRequestId, false)
      assert.equal(st.json.automaticRetry, false)
      assert.ok(!JSON.stringify(st.json).includes('"state":"stopped"'))
      assert.equal(controller.cancelCalls.length, 1)

      const replay = await controlCall(bridge, payload)
      assert.equal(replay.status, 502, replay.text)
      assert.equal(replay.json.error.code, STOP.codes.cancelUncertain)
      assert.equal(replay.json.error.details.state, 'stop_uncertain')
      assert.equal(replay.json.error.details.turnAbortedUnattributed, true)
      assert.equal(replay.json.error.details.stopConfirmed, false)
      assert.equal(replay.json.error.details.retryable, false)
      assert.equal(replay.json.error.details.safeToRetrySameRequestId, false)
      assert.equal(replay.json.error.details.automaticRetry, false)
      assert.equal(controller.cancelCalls.length, 1, 'replay never re-cancels after unconfirmed attempt')
      return 'throw-after-abort: turn aborted but cancel unconfirmed => stop_uncertain + turnAbortedUnattributed; status/replay never stopped; 1 cancel total'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('S3d cancel not accepted: 502 CONTROL_CANCEL_UNCERTAIN/stop_uncertain, nativeAccepted null, no duplicate cancel on replay/status', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's3d', controller, heartbeat: { enabled: false } })
    try {
      const session = heldSession(controller, 's3d', 'main')
      const taskId = 'task-s3d-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: 'cancel-not-accepted task' })
      const stopId = 'stop-s3d-not-accepted-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })
      controller.setCancelMode('notAccepted')
      const failed = await controlCall(bridge, payload)
      assert.equal(failed.status, 502, failed.text)
      assert.equal(failed.json.error.code, STOP.codes.cancelUncertain)
      const d = failed.json.error.details
      assert.equal(d.state, 'stop_uncertain')
      assert.equal(d.nativeCancelCalled, true)
      assert.equal(d.nativeAccepted, null)
      assert.equal(d.stopAttribution, STOP.attributions.cancelUncertain)
      assert.equal(d.stopConfirmed, false)
      assert.equal(d.turnAbortedUnattributed, false)
      assert.equal(controller.cancelCalls.length, 1)
      assert.equal(session.running, true)
      const st = await controlStatusCall(bridge, stopId)
      assert.equal(st.status, 200, st.text)
      assert.equal(st.json.state, 'stop_uncertain')
      assert.equal(st.json.stopConfirmed, false)
      assert.equal(st.json.nativeCancelCalled, true)
      assert.equal(st.json.nativeAccepted, null)
      const replay = await controlCall(bridge, payload)
      assert.equal(replay.status, 502, replay.text)
      assert.equal(replay.json.error.code, STOP.codes.cancelUncertain)
      assert.equal(controller.cancelCalls.length, 1, 'not-accepted cancel is still never retried')
      return 'notAccepted => 502/CONTROL_CANCEL_UNCERTAIN, nativeAccepted null, 1 cancel; status+replay read-only'
    } finally {
      await bridge.dispose()
    }
  })

  console.log('\n== stop recovery: replay precheck, guards, policy-final, isolation ==')

  await runTest('S6 replay: guard-rejected/no-cancel record is observed then one guarded cancel; replay precheck timeout => 504 replay_precheck, record unchanged, no cancel; deterministic 409 baseline', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's6', controller, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s6')
      const session = heldSession(controller, 's6', 'main')
      const taskId = 'task-s6-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: 'replay precheck task' })
      const stopId = 'stop-s6-guard-replay-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })

      // Simulate a stop record persisted pending_control/native phase whose live-agent guard failed
      // before any native cancel: accepted admission + stop_uncertain record, nativeCancelCalled=false.
      controller.setResolveAgent('throw', { times: 1, code: 'MOCK_RESOLVE_FAILED' })
      const guarded = await controlCall(bridge, payload)
      assert.equal(guarded.status, 502, `resolveAgent guard failure should be explicit 502: ${guarded.text}`)
      assert.equal(guarded.json.error.code, 'CONTROL_AGENT_UNAVAILABLE')
      // CONTROL_AGENT_UNAVAILABLE is a post-admission guard rejection with NO native cancel attempted:
      // recoverable on same-ID replay (F3 consistent retryable/safe flags in error and status).
      assert.equal(guarded.json.error.details.state, 'stop_uncertain')
      assert.equal(guarded.json.error.details.nativeCancelCalled, false)
      assert.equal(guarded.json.error.details.retryable, true)
      assert.equal(guarded.json.error.details.safeToRetrySameRequestId, true)
      assert.equal(guarded.json.error.details.automaticRetry, false)
      assert.equal(controller.cancelCalls.length, 0, 'guard failure before cancel must not call native cancel')
      assert.equal(session.running, true)
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stop_uncertain')
      assert.equal(controlFileRecord(dataDir, stopId).nativeAccepted, false)
      assert.equal(admissionFileRecord(dataDir, stopId).nativeCancelCalled, false)
      assert.equal(admissionFileRecord(dataDir, stopId).nativeMutationAttempted, false)

      const status1 = await controlStatusCall(bridge, stopId)
      assert.equal(status1.status, 200, status1.text)
      assert.equal(status1.json.state, 'stop_uncertain')
      assert.equal(status1.json.nativeCancelCalled, false)
      assert.equal(status1.json.nativeAccepted, false)
      assert.equal(status1.json.stopConfirmed, false)
      assert.equal(status1.json.stopAttribution, STOP.attributions.guardRejected)
      assert.equal(status1.json.retryable, true, 'no native cancel attempted yet => same-ID recovery may be possible')
      assert.equal(status1.json.safeToRetrySameRequestId, true)
      assert.equal(status1.json.automaticRetry, false)

      // Replay: observation inspect succeeds; precheck inspect times out => 504 CONTROL_INSPECT_TIMEOUT
      // with stage replay_precheck; record is NOT changed or persisted to a new failure; no cancel.
      controller.failInspect('timeout', { skip: 1, times: 1 })
      const replayTimeout = await controlCall(bridge, payload)
      assert.equal(replayTimeout.status, 504, `replay precheck timeout must be explicit 504: ${replayTimeout.text}`)
      assert.equal(replayTimeout.json.error.code, STOP.codes.inspectTimeout)
      const rtd = replayTimeout.json.error.details
      assert.equal(rtd.stage, 'replay_precheck')
      assert.equal(rtd.admissionStage, 'inspect')
      assert.equal(rtd.recordPersisted, true)
      assert.equal(rtd.controlRecordPersisted, true)
      assert.equal(rtd.nativeCancelCalled, false)
      assert.equal(rtd.nativeMutationAttempted, false)
      assert.equal(rtd.retryable, true)
      assert.equal(rtd.safeToRetrySameRequestId, true)
      assert.equal(rtd.automaticRetry, false)
      assert.equal(rtd.serverBusy, true)
      assert.equal(rtd.timeoutKind, 'inspect')
      assert.equal(rtd.timeoutMs, 15000)
      assert.equal(rtd.state, 'stop_uncertain')
      assert.equal(rtd.stopConfirmed, false)
      assert.equal(rtd.turnAbortedUnattributed, false)
      assert.equal(controller.cancelCalls.length, 0, 'replay precheck timeout must not call native cancel')
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stop_uncertain')
      assert.equal(controlFileRecord(dataDir, stopId).errorCode, 'CONTROL_AGENT_UNAVAILABLE', 'replay precheck timeout must not overwrite the recorded guard error')
      assert.equal(admissionFileRecord(dataDir, stopId).nativeCancelCalled, false)
      assert.equal(controller.inspectCalls.filter((call) => call.sessionId === session.sessionId).length >= 2, true)

      // Replay again (precheck succeeds): observation + exactly one guarded native cancel => stopped.
      const replayOk = await controlCall(bridge, payload)
      assert.equal(replayOk.status, 200, `replay after guard failure should recover with one guarded cancel: ${replayOk.text}`)
      assert.equal(replayOk.json.state, 'stopped')
      assert.equal(replayOk.json.stopConfirmed, true)
      assert.equal(replayOk.json.stopAttribution, STOP.attributions.confirmedAborted)
      assert.equal(replayOk.json.nativeAccepted, true)
      assert.equal(replayOk.json.nativeCancelCalled, true)
      assert.equal(replayOk.json.retryable, false)
      assert.equal(replayOk.json.safeToRetrySameRequestId, false)
      assert.equal(controller.cancelCalls.length, 1, 'exactly one guarded cancel across initial guard failure + replays')
      await waitFor(() => !session.running, { timeoutMs: 3000, label: 'turn ended after replay guarded cancel' })

      // Replay again after stopped: 200 stopped, still one cancel; 409 is reserved for deterministic precheck refusal.
      const replayDone = await controlCall(bridge, payload)
      assert.equal(replayDone.status, 200, replayDone.text)
      assert.equal(replayDone.json.state, 'stopped')
      assert.equal(controller.cancelCalls.length, 1)
      const finalStatus = await controlStatusCall(bridge, stopId)
      assert.equal(finalStatus.status, 200, finalStatus.text)
      assert.equal(finalStatus.json.state, 'stopped')
      assert.equal(finalStatus.json.stopConfirmed, true)
      assert.equal(finalStatus.json.nativeCancelCalled, true)
      assert.equal(finalStatus.json.nativeMutationAttempted, true)
      assert.equal(finalStatus.json.attempts, 1)
      return 'guard-rejected/no-cancel record: replay precheck timeout => 504 replay_precheck, record untouched, 0 cancel; next replay => 1 guarded cancel/stopped; final replay 200/1 cancel'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('S10 F1 replay while unobserved: stop replay for stop_uncertain/pending/no-cancel record during inspect timeout is non-200 (504/502, never 200 false success), control-status stays 200, no cancel; recovery replay cancels once', async () => {
    // Case A: guard-rejected record (stop_uncertain, nativeCancelCalled=false, turn still live), replay observation times out.
    const controllerA = createNativeFake()
    const bridgeA = await boot({ slug: 's10a', controller: controllerA, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s10a')
      const session = heldSession(controllerA, 's10a', 'main')
      const taskId = 'task-s10a-active-0001'
      await sendHeld(bridgeA, session, { requestId: taskId, text: 'F1 no-cancel replay task' })
      const stopId = 'stop-s10a-no-cancel-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })
      controllerA.setResolveAgent('throw', { times: 1, code: 'MOCK_RESOLVE_FAILED' })
      const guardFail = await controlCall(bridgeA, payload)
      assert.equal(guardFail.status, 502, guardFail.text)
      assert.equal(guardFail.json.error.code, 'CONTROL_AGENT_UNAVAILABLE')
      assert.equal(controllerA.cancelCalls.length, 0)
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stop_uncertain')

      // Replay while inspect times out: must NOT be a 200 receipt (that would look like a successful replay).
      // Two faults: (1) the replay's observation inspect, (2) the following control-status observation inspect.
      controllerA.failInspect('timeout', { times: 2 })
      const unobserved = await controlCall(bridgeA, payload)
      assert.ok(unobserved.status === 504 || unobserved.status === 502, `unobserved replay must be non-200/504/502, got ${unobserved.status}: ${unobserved.text}`)
      assert.ok([STOP.codes.inspectTimeout, STOP.codes.inspectFailed].includes(unobserved.json.error.code), `unexpected code ${unobserved.json.error.code}`)
      assert.ok(!unobserved.text.includes('The operation was aborted due to timeout'))
      assert.ok(!unobserved.text.includes('INTERNAL'))
      assert.equal(controllerA.cancelCalls.length, 0, 'unobserved replay must not call native cancel')
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stop_uncertain', 'unobserved replay must not overwrite the recorded state')
      assert.equal(controlFileRecord(dataDir, stopId).errorCode, 'CONTROL_AGENT_UNAVAILABLE')
      assert.equal(admissionFileRecord(dataDir, stopId).nativeCancelCalled, false)
      // control-status remains 200 with explicit unobserved/serverBusy observationError and no false stopped.
      const st = await controlStatusCall(bridgeA, stopId)
      assert.equal(st.status, 200, `control-status must stay 200 while inspect is unavailable: ${st.text}`)
      assert.equal(st.json.state, 'stop_uncertain')
      assert.equal(st.json.observed, false)
      assert.equal(st.json.liveAvailable, false)
      assert.equal(st.json.serverBusy, true)
      assert.equal(st.json.stopConfirmed, false)
      assert.equal(st.json.nativeCancelCalled, false)
      assert.equal(st.json.turnAbortedUnattributed, false)
      assert.equal(st.json.retryable, true, 'no native cancel attempted yet, record still recoverable')
      assert.equal(st.json.safeToRetrySameRequestId, true)
      assert.equal(st.json.observationError.code, STOP.codes.inspectTimeout)
      assert.equal(st.json.observationError.timeoutMs, 15000)
      assert.ok(!JSON.stringify(st.json).includes('"state":"stopped"'))
      assert.equal(controllerA.cancelCalls.length, 0)

      // Inspect recovers: replay performs one guarded cancel => 200 stopped.
      const replayOk = await controlCall(bridgeA, payload)
      assert.equal(replayOk.status, 200, `replay after observation recovery should perform one guarded cancel: ${replayOk.text}`)
      assert.equal(replayOk.json.state, 'stopped')
      assert.equal(replayOk.json.stopConfirmed, true)
      assert.equal(replayOk.json.nativeAccepted, true)
      assert.equal(controllerA.cancelCalls.length, 1)
      await waitFor(() => !session.running, { timeoutMs: 3000, label: 's10a turn ended' })
    } finally {
      await bridgeA.dispose()
    }

    // Case B: cancel-uncertain record (stop_uncertain, nativeCancelCalled=true), replay observation times out.
    const controllerB = createNativeFake()
    const bridgeB = await boot({ slug: 's10b', controller: controllerB, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s10b')
      const session = heldSession(controllerB, 's10b', 'main')
      const taskId = 'task-s10b-active-0001'
      await sendHeld(bridgeB, session, { requestId: taskId, text: 'F1 uncertain replay task' })
      const stopId = 'stop-s10b-uncertain-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })
      controllerB.setCancelMode('throw')
      const failed = await controlCall(bridgeB, payload)
      assert.equal(failed.status, 502, failed.text)
      assert.equal(failed.json.error.code, STOP.codes.cancelUncertain)
      assert.equal(controllerB.cancelCalls.length, 1)

      // Two faults: (1) the replay's observation inspect, (2) the following control-status observation inspect.
      controllerB.failInspect('timeout', { times: 2 })
      const unobserved = await controlCall(bridgeB, payload)
      assert.ok(unobserved.status === 504 || unobserved.status === 502, `unobserved uncertain replay must be non-200/504/502, got ${unobserved.status}: ${unobserved.text}`)
      assert.ok([STOP.codes.inspectTimeout, STOP.codes.inspectFailed].includes(unobserved.json.error.code))
      assert.equal(controllerB.cancelCalls.length, 1, 'unobserved replay never re-cancels')
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stop_uncertain')
      const st = await controlStatusCall(bridgeB, stopId)
      assert.equal(st.status, 200, st.text)
      assert.equal(st.json.state, 'stop_uncertain')
      assert.equal(st.json.observed, false)
      assert.equal(st.json.liveAvailable, false)
      assert.equal(st.json.stopConfirmed, false)
      assert.equal(st.json.nativeCancelCalled, true)
      assert.equal(st.json.retryable, false)
      assert.equal(st.json.safeToRetrySameRequestId, false)
      assert.equal(st.json.observationError.code, STOP.codes.inspectTimeout)
      assert.ok(!JSON.stringify(st.json).includes('"state":"stopped"'))
      assert.equal(controllerB.cancelCalls.length, 1)
      // Inspect recovers: replay is still 502 uncertainty, never 200/stopped, and never re-cancels.
      const replay = await controlCall(bridgeB, payload)
      assert.equal(replay.status, 502, replay.text)
      assert.equal(replay.json.error.code, STOP.codes.cancelUncertain)
      assert.equal(replay.json.error.details.state, 'stop_uncertain')
      assert.equal(replay.json.error.details.stopConfirmed, false)
      assert.equal(controllerB.cancelCalls.length, 1)
    } finally {
      await bridgeB.dispose()
    }
    return 'F1: unobserved no-cancel/uncertain stop replay is 504/502 (never 200), no cancel, record unchanged; control-status 200 with observationError; recovery => one guarded cancel/stopped or 502 uncertain'
  })

  await runTest('S5 guards/policy final + conflicts + isolation: TURN/REQUEST mismatch and unknown/denied/out-of-root/subagent/archived are final (no retry, no 429, no cancel); other sessions untouched; cross-store & same-ID conflicts 409', async () => {
    // Part 1: guard/policy on sessions A/B, isolation, conflicts.
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's5', controller, heartbeat: { enabled: false } })
    const outside = mkdtempSync(join(tmpdir(), 'dsh-hb-s5-outside-'))
    outsideRoots.push(outside)
    try {
      const dataDir = bridgeDataDir('s5')
      const a = heldSession(controller, 's5', 'a')
      const b = heldSession(controller, 's5', 'b')
      const taskA = 'task-s5-a-0001'
      const taskB = 'task-s5-b-0002'
      await sendHeld(bridge, a, { requestId: taskA, text: 'session A active task' })
      await sendHeld(bridge, b, { requestId: taskB, text: 'session B active task' })
      const eventsA = cloneJson(controller.eventsFor(a.sessionId))
      const eventsB = cloneJson(controller.eventsFor(b.sessionId))
      const promptsBefore = controller.promptCalls.length
      const cancelsBefore = controller.cancelCalls.length

      // TURN_MISMATCH (expectedTurn 2 while turn 1 is active) => 409 guard, final flags, no cancel.
      const stopTurn = 'stop-s5-turn-mismatch-0001'
      const turnMismatch = await controlCall(bridge, stopPayload({ requestId: stopTurn, sessionId: a.sessionId, expectedTurn: 2, expectedRequestId: taskA }))
      assert.equal(turnMismatch.status, 409, turnMismatch.text)
      assert.equal(turnMismatch.json.error.code, 'TURN_MISMATCH')
      const dt = turnMismatch.json.error.details
      assertPreAdmissionFlags(dt, {
        errorClass: 'GUARD', serverBusy: false, retryable: false, retryExhausted: false,
        attempts: 1, attemptsRemaining: 2, safeToRetrySameRequestId: false,
      })
      assert.equal(dt.admissionStage, 'inspect')
      assert.equal(dt.sessionId, a.sessionId)
      assert.equal(dt.final, true)
      assert.equal(dt.automaticRetry, false)
      assert.equal(controller.cancelCalls.length, cancelsBefore)
      assert.deepEqual(controller.eventsFor(a.sessionId), eventsA, 'guard refusal mutates no native state')
      const stTurn = await controlStatusCall(bridge, stopTurn)
      assert.equal(stTurn.status, 200, stTurn.text)
      assert.equal(stTurn.json.state, 'unadmitted')
      assert.equal(stTurn.json.errorCode, 'TURN_MISMATCH')
      assert.equal(stTurn.json.errorClass, 'GUARD')
      assert.equal(stTurn.json.retryable, false)
      assert.equal(stTurn.json.safeToRetrySameRequestId, false)
      assert.equal(stTurn.json.attempts, 1)
      assert.equal(stTurn.json.final, true)
      assert.equal(stTurn.json.recordPersisted, false)
      // Policy/guard refusals are final: a repeated same-ID POST replays the refusal without consuming attempts or touching native state.
      const listBeforeReplay = controller.counters.list
      const turnReplay = await controlCall(bridge, stopPayload({ requestId: stopTurn, sessionId: a.sessionId, expectedTurn: 2, expectedRequestId: taskA }))
      assert.equal(turnReplay.status, 409, turnReplay.text)
      assert.equal(turnReplay.json.error.code, 'TURN_MISMATCH')
      assert.equal(turnReplay.json.error.details.final, true)
      assert.equal(turnReplay.json.error.details.finalRefusalReplayed, true)
      assert.equal(turnReplay.json.error.details.retryable, false)
      assert.equal(turnReplay.json.error.details.safeToRetrySameRequestId, false)
      assert.equal(controller.counters.list, listBeforeReplay, 'final refusal replay makes zero native list calls')
      assert.equal(admissionFileRecord(dataDir, stopTurn).attempts, 1, 'final refusal replay does not consume attempts')
      assert.equal(admissionFileRecord(dataDir, stopTurn).final, true)

      // REQUEST_MISMATCH (expectedRequestId not part of active turn) => 409 guard final, no cancel.
      const stopReq = 'stop-s5-request-mismatch-0001'
      const reqMismatch = await controlCall(bridge, stopPayload({ requestId: stopReq, sessionId: a.sessionId, expectedTurn: 1, expectedRequestId: 'task-wrong-request-0001' }))
      assert.equal(reqMismatch.status, 409, reqMismatch.text)
      assert.equal(reqMismatch.json.error.code, 'REQUEST_MISMATCH')
      const dr = reqMismatch.json.error.details
      assertPreAdmissionFlags(dr, {
        errorClass: 'GUARD', serverBusy: false, retryable: false, retryExhausted: false,
        attempts: 1, attemptsRemaining: 2, safeToRetrySameRequestId: false,
      })
      assert.equal(dr.final, true)
      assert.equal(controller.cancelCalls.length, cancelsBefore)

      // Unknown target: intent persisted before listAll but never 404 control-status; policy final; target omitted.
      const stopUnknown = 'stop-s5-unknown-target-0001'
      const unknown = await controlCall(bridge, stopPayload({ requestId: stopUnknown, sessionId: 'session-s5-does-not-exist', expectedTurn: 1, expectedRequestId: taskA }))
      assert.equal(unknown.status, 404, unknown.text)
      assert.equal(unknown.json.error.code, 'TARGET_NOT_FOUND')
      const du = unknown.json.error.details
      assertPreAdmissionFlags(du, {
        errorClass: 'POLICY', serverBusy: false, retryable: false, retryExhausted: false,
        attempts: 1, attemptsRemaining: 2, safeToRetrySameRequestId: false,
      })
      assert.equal(du.admissionStage, 'target_resolve')
      assert.equal(du.final, true)
      assert.equal(du.targetOmitted, true)
      assert.equal(du.sessionId, undefined, 'unknown target must not echo/resolve a sessionId')
      assert.ok(!unknown.text.includes('session-s5-does-not-exist'), 'original target string must not be echoed/stored')
      assert.equal(admissionFileRecord(dataDir, stopUnknown).state, 'unadmitted')
      assert.equal(admissionFileRecord(dataDir, stopUnknown).final, true)
      assert.equal(admissionFileRecord(dataDir, stopUnknown).sessionId, null)
      const stUnknown = await controlStatusCall(bridge, stopUnknown)
      assert.equal(stUnknown.status, 200, `admission-only unknown target must still be 200 control-status: ${stUnknown.text}`)
      assert.equal(stUnknown.json.state, 'unadmitted')
      assert.equal(stUnknown.json.errorCode, 'TARGET_NOT_FOUND')
      assert.equal(stUnknown.json.final, true)
      assert.equal(stUnknown.json.retryable, false)
      assert.equal(stUnknown.json.stopConfirmed, false)
      assert.equal(controller.cancelCalls.length, cancelsBefore)

      // Out-of-root control target: policy final, no cancel.
      const outSession = controller.addSession({ id: 'session-s5-outroot', title: 'hb-s5-outroot', cwd: outside })
      controller.startForeignTurn(outSession, { rpcId: 'foreign-s5-outroot-rpc-0001', text: 'out of root turn' })
      const stopOut = 'stop-s5-outroot-0001'
      const outRes = await controlCall(bridge, stopPayload({ requestId: stopOut, sessionId: outSession.sessionId, expectedTurn: 1 }))
      assert.equal(outRes.status, 403, outRes.text)
      assert.equal(outRes.json.error.code, 'CONTROL_SESSION_NOT_AUTHORIZED')
      const dOut = outRes.json.error.details
      assertPreAdmissionFlags(dOut, {
        errorClass: 'POLICY', serverBusy: false, retryable: false, retryExhausted: false,
        attempts: 1, attemptsRemaining: 2, safeToRetrySameRequestId: false,
      })
      assert.equal(dOut.final, true)
      assert.equal(outSession.running, true)
      assert.equal(controller.cancelCalls.length, cancelsBefore)

      // Subagent control target: policy final, no cancel.
      const subSession = controller.addSession({ id: 'session-s5-subagent', title: 'hb-s5-subagent', cwd: sessionCwd('s5', 'subagent'), origin: 'subagent' })
      controller.startForeignTurn(subSession, { rpcId: 'foreign-s5-subagent-rpc-0001', text: 'subagent turn' })
      const stopSub = 'stop-s5-subagent-0001'
      const subRes = await controlCall(bridge, stopPayload({ requestId: stopSub, sessionId: subSession.sessionId, expectedTurn: 1 }))
      assert.equal(subRes.status, 403, subRes.text)
      assert.equal(subRes.json.error.code, 'CONTROL_SUBAGENT_UNSUPPORTED')
      const dSub = subRes.json.error.details
      assertPreAdmissionFlags(dSub, {
        errorClass: 'POLICY', serverBusy: false, retryable: false, retryExhausted: false,
        attempts: 1, attemptsRemaining: 2, safeToRetrySameRequestId: false,
      })
      assert.equal(dSub.final, true)
      assert.equal(subSession.running, true)
      assert.equal(controller.cancelCalls.length, cancelsBefore)

      // Archived active session: 409 SESSION_ARCHIVED policy final, no cancel, turn untouched.
      const arch = heldSession(controller, 's5', 'archived')
      const taskArch = 'task-s5-arch-0003'
      await sendHeld(bridge, arch, { requestId: taskArch, text: 'archived active task' })
      controller.forceArchive(arch.sessionId)
      const promptsAfterSetup = controller.promptCalls.length
      const stopArch = 'stop-s5-archived-0001'
      const archRes = await controlCall(bridge, stopPayload({ requestId: stopArch, sessionId: arch.sessionId, expectedTurn: 1, expectedRequestId: taskArch }))
      assert.equal(archRes.status, 409, archRes.text)
      assert.equal(archRes.json.error.code, 'SESSION_ARCHIVED')
      const dArch = archRes.json.error.details
      // 409 session-state refusals are classified GUARD (policy refusals are 403/404 classes).
      assertPreAdmissionFlags(dArch, {
        errorClass: 'GUARD', serverBusy: false, retryable: false, retryExhausted: false,
        attempts: 1, attemptsRemaining: 2, safeToRetrySameRequestId: false,
      })
      assert.equal(dArch.final, true)
      assert.equal(arch.running, true, 'archived guard must not stop the native turn')
      assert.equal(controller.cancelCalls.length, cancelsBefore)
      controller.unarchiveForce(arch.sessionId)

      // A and B are untouched by every refused/policy request above.
      assert.deepEqual(controller.eventsFor(a.sessionId), eventsA)
      assert.deepEqual(controller.eventsFor(b.sessionId), eventsB)
      assert.equal(a.running, true)
      assert.equal(b.running, true)
      assert.equal(controller.promptCalls.length, promptsAfterSetup)
      assert.equal(controller.cancelCalls.length, cancelsBefore)

      // Successful stop of A only: exactly one cancel (A), B untouched, no auto-resume.
      const stopA = 'stop-s5-a-success-0001'
      const stopOk = await controlCall(bridge, stopPayload({ requestId: stopA, sessionId: a.sessionId, expectedTurn: 1, expectedRequestId: taskA }))
      assert.equal(stopOk.status, 200, stopOk.text)
      assert.equal(stopOk.json.state, 'stopped')
      assert.equal(stopOk.json.stopConfirmed, true)
      assert.equal(stopOk.json.stopAttribution, STOP.attributions.confirmedAborted)
      await waitFor(() => !a.running, { timeoutMs: 3000, label: 'session A stopped' })
      assert.equal(controller.cancelCalls.length, cancelsBefore + 1)
      assert.equal(controller.cancelCalls.at(-1).sessionId, a.sessionId)
      assert.equal(b.running, true, 'other session keeps running')
      assert.deepEqual(controller.eventsFor(b.sessionId), eventsB, 'other session events untouched')
      assert.equal(a.sessionId === b.sessionId, false)
      await sleep(160)
      assert.equal(b.running, true)
      assert.equal(b.activeTurn, 1)
      assert.equal(controller.promptCalls.length, promptsAfterSetup, 'no auto continue/resume on either session')

      // Same requestId with different parameters: 409 conflict; no extra cancel, no native call.
      const listBeforeConflict = controller.counters.list
      const stopConflictId = 'stop-s5-conflict-0001'
      const stopOther = await controlCall(bridge, stopPayload({ requestId: stopConflictId, sessionId: b.sessionId, expectedTurn: 1, expectedRequestId: taskB }))
      assert.equal(stopOther.status, 200, stopOther.text)
      assert.equal(stopOther.json.state, 'stopped')
      assert.equal(controller.cancelCalls.length, cancelsBefore + 2)
      await waitFor(() => !b.running, { timeoutMs: 3000, label: 'session B stopped' })
      const conflicting = await controlCall(bridge, { requestId: stopConflictId, action: 'stop', target: a.sessionId, expectedTurn: 1, expectedRequestId: taskA })
      assert.equal(conflicting.status, 409, conflicting.text)
      assert.equal(conflicting.json.error.code, 'CONTROL_REQUEST_ID_CONFLICT')
      assert.equal(controller.cancelCalls.length, cancelsBefore + 2, 'conflict must not call native cancel')
      assert.ok(controller.counters.list - listBeforeConflict <= 1, 'conflict resolution performs at most the target-resolve list, never a mutation')
      assert.equal((await controlFileRecord(dataDir, stopConflictId)).state, 'stopped', 'conflicting request must not rewrite the stored record')
      assert.equal(admissionFileRecord(dataDir, stopConflictId).attempts, 1, 'conflicting request must not consume admission attempts')
      // Cross-store owner conflict: reusing a send requestId as control requestId => 409 REQUEST_ID_CONFLICT.
      const crossOwner = await controlCall(bridge, stopPayload({ requestId: taskA, sessionId: b.sessionId, expectedTurn: 1, expectedRequestId: taskB }))
      assert.equal(crossOwner.status, 409, crossOwner.text)
      assert.equal(crossOwner.json.error.code, 'REQUEST_ID_CONFLICT')
      assert.equal(controller.cancelCalls.length, cancelsBefore + 2, 'cross-store conflict must not call native cancel')
      return 'TURN/REQUEST mismatch, unknown, out-of-root, subagent, archived => final policy/guard (retryable/safeToRetry false, no 429, 0 cancel); A stop cancels only A; B untouched; conflict+cross-owner 409 no native'
    } finally {
      await bridge.dispose()
      try { rmSync(outside, { recursive: true, force: true }) } catch { /* ignore */ }
    }

    // Part 2: deny by id and title on a live turn => 403 TARGET_DENIED policy final, no cancel, control-status unadmitted.
    const controller2 = createNativeFake()
    const denyId = 'session-s5-denied-id'
    const denyTitle = 'DENIED_TITLE_S5'
    const bridge2 = await boot({ slug: 's5-deny', controller: controller2, heartbeat: { enabled: false }, config: { denySessionIds: [denyId], denyTitles: [denyTitle] } })
    try {
      const d1 = controller2.addSession({ id: denyId, title: 'hb-s5-denied-id', cwd: sessionCwd('s5-deny', 'id') })
      controller2.startForeignTurn(d1, { rpcId: 'foreign-deny-id-rpc-0001', text: 'denied id turn' })
      const d2 = controller2.addSession({ id: 'session-s5-denied-title', title: denyTitle, cwd: sessionCwd('s5-deny', 'title') })
      controller2.startForeignTurn(d2, { rpcId: 'foreign-deny-title-rpc-0001', text: 'denied title turn' })
      const stopDenyId = 'stop-s5-deny-id-0001'
      const denyRes = await controlCall(bridge2, stopPayload({ requestId: stopDenyId, sessionId: denyId, expectedTurn: 1 }))
      assert.equal(denyRes.status, 403, denyRes.text)
      assert.equal(denyRes.json.error.code, 'TARGET_DENIED')
      const dd = denyRes.json.error.details
      assert.equal(dd.stage, 'pre_admission')
      assert.equal(dd.errorClass, 'POLICY')
      assert.equal(dd.final, true)
      assert.equal(dd.retryable, false)
      assert.equal(dd.safeToRetrySameRequestId, false)
      assert.equal(dd.nativeCancelCalled, false)
      assert.equal(dd.nativeMutationAttempted, false)
      assert.equal(dd.admissionPersisted, true)
      assert.equal(dd.recordPersisted, false)
      assert.equal(dd.serverBusy, false)
      assert.equal(dd.admissionStage, 'target_resolve')
      assert.equal(controller2.cancelCalls.length, 0)
      assert.equal(d1.running, true)
      const denyStatus = await controlStatusCall(bridge2, stopDenyId)
      assert.equal(denyStatus.status, 200, denyStatus.text)
      assert.equal(denyStatus.json.state, 'unadmitted')
      assert.equal(denyStatus.json.errorCode, 'TARGET_DENIED')
      assert.equal(denyStatus.json.final, true)
      assert.equal(denyStatus.json.retryable, false)
      assert.equal(denyStatus.json.safeToRetrySameRequestId, false)
      assert.equal(denyStatus.json.stopConfirmed, false)
      const stopDenyTitle = 'stop-s5-deny-title-0002'
      const denyTitleRes = await controlCall(bridge2, stopPayload({ requestId: stopDenyTitle, sessionId: d2.sessionId, expectedTurn: 1 }))
      assert.equal(denyTitleRes.status, 403, denyTitleRes.text)
      assert.equal(denyTitleRes.json.error.code, 'TARGET_DENIED')
      assert.equal(denyTitleRes.json.error.details.final, true)
      assert.equal(controller2.cancelCalls.length, 0)
      assert.equal(d2.running, true)
      return 'deny by id/title => 403 TARGET_DENIED policy final, no cancel, status unadmitted'
    } finally {
      await bridge2.dispose()
    }
  })

  console.log('\n== stop recovery: read paths, store corruption, 404 semantics, read-only status ==')

  await runTest('S7 read paths: list timeout => 504 NATIVE_LIST_TIMEOUT; list failure => 502 NATIVE_LIST_FAILED; inspect timeout => 504 INSPECT_TIMEOUT; inspect failure => 502 INSPECT_FAILED (no raw 500); /v1/messages unaffected; send baseline timeout => explicit 504 no record/prompt', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's7', controller, heartbeat: { enabled: false } })
    try {
      const session = heldSession(controller, 's7', 'main')
      const taskId = 'task-s7-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: 'read paths task' })
      const promptsBefore = controller.promptCalls.length

      // list timeout: /v1/list, /v1/resolve, /v1/send, /v1/control, /v1/queue => 504 NATIVE_LIST_TIMEOUT with stage=list details.
      for (const [action, payload] of [
        ['list', {}],
        ['resolve', { target: session.sessionId }],
        ['send', { target: session.sessionId, requestId: 'task-s7-list-send-0002', text: 'must not be admitted', waitSeconds: 0 }],
        ['control', stopPayload({ requestId: 'stop-s7-list-0003', sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })],
        ['queue', { target: session.sessionId }],
      ]) {
        controller.failList('timeout', { times: 1 })
        const res = await bridge.call(action, payload)
        assert.equal(res.status, 504, `/${action} list timeout must be explicit 504: ${res.text}`)
        assert.equal(res.error.code, STOP.codes.listTimeout, `/${action} code`)
        assert.ok(!res.text.includes('The operation was aborted due to timeout'), `/${action} must not leak raw timeout message`)
        assert.ok(!res.text.includes('INTERNAL'), `/${action} must not be raw 500/INTERNAL`)
        if (action === 'list' || action === 'resolve') {
          assert.equal(res.error.details.stage, 'list')
          assert.equal(res.error.details.timeoutKind, 'list')
          assert.equal(res.error.details.timeoutMs, 10000)
          assert.equal(res.error.details.errorClass, 'TIMEOUT')
          assert.equal(res.error.details.nativeErrorName, 'TimeoutError')
          assert.equal(res.error.details.retryable, true)
        }
      }
      assert.equal(controller.cancelCalls.length, 0)
      assert.equal(controller.promptCalls.length, promptsBefore, 'failed list read never prompts')
      assert.equal(session.running, true)
      // No request record/prompt leaked by the list-timeout send attempt.
      assert.equal(requestRecord(bridgeDataDir('s7'), 'task-s7-list-send-0002'), null)
      // /v1/messages is unaffected by list/inspect faults.
      controller.failList('timeout', { times: 1 })
      controller.failInspect('timeout', { times: 1 })
      const messages = await messagesOf(bridge, { afterCursor: 0 })
      assert.equal(messages.headCursor, 0)
      controller.clearFaults()

      // list failure (non-timeout) => 502 NATIVE_LIST_FAILED.
      controller.failList('throw', { times: 1 })
      const listFailed = await bridge.call('list', {})
      assert.equal(listFailed.status, 502, listFailed.text)
      assert.equal(listFailed.error.code, STOP.codes.listFailed)
      assert.equal(listFailed.error.details.stage, 'list')
      assert.equal(listFailed.error.details.errorClass, 'NATIVE_ERROR')
      assert.equal(listFailed.error.details.retryable, true)
      assert.ok(!('timeoutKind' in listFailed.error.details))

      // inspectEvents timeout => 504 INSPECT_TIMEOUT on /v1/history and /v1/session; failure => 502 INSPECT_FAILED.
      for (const [action, payload] of [
        ['history', { target: session.sessionId }],
        ['session', { target: session.sessionId }],
      ]) {
        controller.failInspect('timeout', { times: 1 })
        const res = await bridge.call(action, payload)
        assert.equal(res.status, 504, `/${action} inspect timeout must be explicit 504: ${res.text}`)
        assert.equal(res.error.code, 'INSPECT_TIMEOUT', `/${action} code`)
        const d = res.error.details
        assert.equal(d.stage, 'inspect')
        assert.equal(d.timeoutKind, 'inspect')
        assert.equal(d.timeoutMs, 15000)
        assert.equal(d.sessionId, session.sessionId)
        assert.equal(d.errorClass, 'TIMEOUT')
        assert.equal(d.nativeErrorName, 'TimeoutError')
        assert.equal(d.retryable, true)
        assert.ok(!res.text.includes('The operation was aborted due to timeout'))
        assert.ok(!res.text.includes('INTERNAL'))
        controller.failInspect('throw', { times: 1 })
        const failed = await bridge.call(action, payload)
        assert.equal(failed.status, 502, `/${action} inspect failure must be 502: ${failed.text}`)
        assert.equal(failed.error.code, 'INSPECT_FAILED')
        assert.equal(failed.error.details.stage, 'inspect')
        assert.equal(failed.error.details.errorClass, 'NATIVE_ERROR')
        assert.equal(failed.error.details.retryable, true)
        assert.ok(!('timeoutKind' in failed.error.details))
      }

      // Send baseline inspect timeout (on an idle target) => explicit 504 INSPECT_TIMEOUT, no record, no prompt, no uncertain state.
      const idleSession = controller.addSession({ id: 'session-s7-idle-send', title: 'hb-s7-idle', cwd: sessionCwd('s7', 'idle-send') })
      const sendId = 'task-s7-send-inspect-timeout-0004'
      controller.failInspect('timeout', { times: 1 })
      const sendRes = await bridge.call('send', { target: idleSession.sessionId, requestId: sendId, text: 'baseline inspect timeout send', waitSeconds: 0 })
      assert.equal(sendRes.status, 504, `send baseline inspect timeout must be explicit 504: ${sendRes.text}`)
      assert.equal(sendRes.error.code, 'INSPECT_TIMEOUT')
      assert.equal(sendRes.error.details.stage, 'inspect')
      assert.equal(sendRes.error.details.timeoutMs, 15000)
      assert.equal(sendRes.error.details.sessionId, idleSession.sessionId)
      assert.equal(requestRecord(bridgeDataDir('s7'), sendId), null, 'send with timed-out baseline inspect persists no record')
      assert.equal(controller.promptCalls.length, promptsBefore, 'no native prompt on baseline inspect timeout')
      assert.equal(idleSession.running, false, 'no native turn started on baseline inspect timeout')
      assert.equal(session.running, true)

      // Control precheck inspect timeout (via /v1/control) is covered in S2; control-status observation timeout is covered in S9.
      assert.equal(controller.cancelCalls.length, 0)
      return 'list timeout 504/502 explicit across list/resolve/send/control/queue; inspect timeout 504 on history/session; send baseline timeout => 504 no record/prompt; messages unaffected'
    } finally {
      await bridge.dispose()
    }
  })

  await runTest('S8 control-status read-only/unlimited + 404 pre-intent + malformed 400 + corrupt stores (operations/admissions) fail closed without native mutation', async () => {
    // Part 1: read-only/unlimited queries on a stopped record; 404 for never-persisted; malformed 400 pre-intent.
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's8', controller, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s8')
      const session = heldSession(controller, 's8', 'main')
      const taskId = 'task-s8-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: 'readonly status task' })
      const stopId = 'stop-s8-success-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })

      // 404 for a requestId never persisted and never in flight.
      const never = await controlStatusCall(bridge, 'stop-s8-never-existed-0001')
      assert.equal(never.status, 404, never.text)
      assert.equal(never.json.error.code, STOP.codes.notFound)
      assert.equal(controller.cancelCalls.length, 0)

      // Malformed payload / TARGET_REQUIRED stays pre-intent: no admission record, control-status 404.
      const malformedId = 'stop-s8-malformed-0001'
      const malformed = await bridge.call('control', { requestId: malformedId, action: 'stop', expectedTurn: 1 })
      assert.equal(malformed.status, 400, malformed.text)
      assert.equal(malformed.json.error.code, 'TARGET_REQUIRED')
      const malformedStatus = await controlStatusCall(bridge, malformedId)
      assert.equal(malformedStatus.status, 404, malformedStatus.text)
      assert.equal(malformedStatus.json.error.code, STOP.codes.notFound)
      assert.equal(admissionFileRecord(dataDir, malformedId), null, 'malformed request never persisted an admission record')
      const badActionId = 'stop-s8-badaction-0001'
      const badAction = await bridge.call('control', { requestId: badActionId, action: 'not-a-control-action', target: session.sessionId, expectedTurn: 1 })
      assert.equal(badAction.status, 400, badAction.text)
      assert.equal(badAction.json.error.code, 'BAD_CONTROL_ACTION')
      assert.equal((await controlStatusCall(bridge, badActionId)).status, 404)

      // Successful stop, then 25 read-only status queries change no native state and no store.
      const stop = await controlCall(bridge, payload)
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.state, 'stopped')
      await waitFor(() => !session.running, { timeoutMs: 3000, label: 's8 turn stopped' })
      const eventsAfterStop = cloneJson(controller.eventsFor(session.sessionId))
      const controlFileBefore = readFileSync(join(dataDir, 'control-operations.json'), 'utf8')
      const admissionFileBefore = readFileSync(join(dataDir, STOP.admissionFile), 'utf8')
      const promptsBefore = controller.promptCalls.length
      const cancelsBefore = controller.cancelCalls.length
      const inspectBefore = controller.counters.inspect
      let lastStatus = null
      for (let i = 0; i < 25; i += 1) {
        const st = await controlStatusCall(bridge, stopId, i % 2 === 0 ? {} : { afterSeq: 0 })
        assert.equal(st.status, 200, st.text)
        assert.equal(st.json.state, 'stopped')
        assert.equal(st.json.stopConfirmed, true)
        assert.equal(st.json.attempts, 1)
        lastStatus = st.json
      }
      assert.equal(controller.cancelCalls.length, cancelsBefore, '25 control-status reads never call cancel')
      assert.equal(controller.promptCalls.length, promptsBefore, '25 control-status reads never prompt/auto-resume')
      assert.deepEqual(controller.eventsFor(session.sessionId), eventsAfterStop, 'reads never mutate native events')
      assert.equal(readFileSync(join(dataDir, 'control-operations.json'), 'utf8'), controlFileBefore, 'reads never rewrite the control store')
      assert.equal(readFileSync(join(dataDir, STOP.admissionFile), 'utf8'), admissionFileBefore, 'reads never rewrite the admission store')
      assert.ok(controller.counters.inspect > inspectBefore, 'reads do observe the live session')
      // afterSeq cursor: lifecycle entries at or before afterSeq are filtered out.
      assert.ok(Array.isArray(lastStatus.lifecycle))
      const fullStatus = await controlStatusCall(bridge, stopId)
      const maxSeq = Math.max(...fullStatus.json.lifecycle.map((entry) => entry.seq))
      assert.ok(Number.isInteger(maxSeq))
      const filtered = await controlStatusCall(bridge, stopId, { afterSeq: maxSeq })
      assert.deepEqual(filtered.json.lifecycle, [], 'afterSeq filters already-seen lifecycle entries')
      assert.equal(filtered.json.nextSeq, fullStatus.json.nextSeq)
      // Bounded waitSeconds on a terminal record returns immediately (not a failure state).
      const waited = await controlStatusCall(bridge, stopId, { waitSeconds: 2 })
      assert.equal(waited.status, 200, waited.text)
      assert.equal(waited.json.state, 'stopped')
      assert.equal(waited.json.timedOut, false)
      assert.ok(waited.json.waitedMs < 1500, `terminal status wait must not sleep the full wait (waitedMs=${waited.json.waitedMs})`)
      return '25 reads: no cancel/prompt/event/store writes; afterSeq filter; terminal wait immediate; 404 unknown; malformed 400 pre-intent no admission'
    } finally {
      await bridge.dispose()
    }

    // Part 2: corrupt control-operations.json => 503 CONTROL_STORE_UNAVAILABLE; no native mutation; untouched; status/doctor readable.
    const controller2 = createNativeFake()
    const dataDir2 = bridgeDataDir('s8-corrupt-control')
    mkdirSync(dataDir2, { recursive: true })
    const corruptControlText = '{"version":1,"operations":{BROKEN'
    writeFileSync(join(dataDir2, 'control-operations.json'), corruptControlText, 'utf8')
    const bridge2 = await boot({ slug: 's8-corrupt-control', controller: controller2, heartbeat: { enabled: false }, dataDir: dataDir2 })
    try {
      const status = await statusOf(bridge2)
      assert.equal(status.controlStoreCorrupt, true)
      assert.equal(status.controlAdmissionCount, 0)
      const doctor = await doctorOf(bridge2)
      assert.equal(doctor.stores.controlStoreCorrupt, true)
      assert.equal(doctor.ready.stop, false)
      assert.ok(doctor.controlAdmissionStore !== undefined, 'doctor exposes controlAdmissionStore')
      const session = heldSession(controller2, 's8-corrupt-control', 'main')
      await sendHeld(bridge2, session, { requestId: 'task-s8-cc-0001', text: 'corrupt control store task' })
      const listBefore = controller2.counters.list
      const stopRes = await controlCall(bridge2, stopPayload({ requestId: 'stop-s8-cc-0001', sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: 'task-s8-cc-0001' }))
      assert.equal(stopRes.status, 503, stopRes.text)
      assert.equal(stopRes.json.error.code, STOP.codes.storeUnavailable)
      assert.equal(controller2.cancelCalls.length, 0, 'corrupt control store must not call native cancel')
      assert.equal(session.running, true)
      const stRes = await controlStatusCall(bridge2, 'stop-s8-cc-0001')
      assert.equal(stRes.status, 503, stRes.text)
      assert.equal(stRes.json.error.code, STOP.codes.storeUnavailable)
      assert.equal(readFileSync(join(dataDir2, 'control-operations.json'), 'utf8'), corruptControlText, 'corrupt control store must not be overwritten')
      assert.equal(controller2.cancelCalls.length, 0)
      assert.equal(controller2.promptCalls.length, 1, 'only the initial send prompt')
      const readable = await statusOf(bridge2)
      assert.equal(readable.controlStoreCorrupt, true)
      assert.ok(Array.isArray(readable.heartbeat === undefined ? [] : [readable.heartbeat]))
    } finally {
      await bridge2.dispose()
    }

    // Part 3: corrupt control-admissions.json => 503 CONTROL_ADMISSION_STORE_UNAVAILABLE for control/control-status; no native calls; untouched; core works.
    const controller3 = createNativeFake()
    const dataDir3 = bridgeDataDir('s8-corrupt-admission')
    mkdirSync(dataDir3, { recursive: true })
    const corruptAdmissionText = '{"version":1,"admissions":{"x":BROKEN'
    writeFileSync(join(dataDir3, STOP.admissionFile), corruptAdmissionText, 'utf8')
    const bridge3 = await boot({ slug: 's8-corrupt-admission', controller: controller3, heartbeat: { enabled: false }, dataDir: dataDir3 })
    try {
      const status = await statusOf(bridge3)
      assert.equal(status.controlAdmissionStoreCorrupt, true)
      assert.equal(status.controlStoreCorrupt, false)
      const doctor = await doctorOf(bridge3)
      assert.equal(doctor.controlAdmissionStore.corrupt, true)
      const session = heldSession(controller3, 's8-corrupt-admission', 'main')
      await sendHeld(bridge3, session, { requestId: 'task-s8-ca-0001', text: 'corrupt admission store task' })
      const cancelsBefore = controller3.cancelCalls.length
      const stopRes = await controlCall(bridge3, stopPayload({ requestId: 'stop-s8-ca-0001', sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: 'task-s8-ca-0001' }))
      assert.equal(stopRes.status, 503, stopRes.text)
      assert.equal(stopRes.json.error.code, STOP.codes.admissionStoreUnavailable)
      assert.equal(controller3.cancelCalls.length, cancelsBefore, 'corrupt admission store must not call native cancel')
      assert.equal(session.running, true)
      const stRes = await controlStatusCall(bridge3, 'stop-s8-ca-0001')
      assert.equal(stRes.status, 503, stRes.text)
      assert.equal(stRes.json.error.code, STOP.codes.admissionStoreUnavailable)
      assert.equal(readFileSync(join(dataDir3, STOP.admissionFile), 'utf8'), corruptAdmissionText, 'corrupt admission store must not be overwritten')
      assert.equal(controller3.cancelCalls.length, cancelsBefore)
      // Core unaffected: status/doctor/messages still 200.
      assert.equal((await statusOf(bridge3)).controlStoreCorrupt, false)
      assert.equal((await messagesOf(bridge3, { afterCursor: 0 })).headCursor, 0)
      return 'corrupt control-operations => 503 CONTROL_STORE_UNAVAILABLE; corrupt control-admissions => 503 CONTROL_ADMISSION_STORE_UNAVAILABLE; no native cancel; files untouched; status/doctor/messages work'
    } finally {
      await bridge3.dispose()
    }
  })

  await runTest('S9 stop observation timeout: recorded stopped + inspect timeout => public stop_accepted/observed:false/stopConfirmed:false/observationError (never stopped); replay 200 stop_accepted no cancel; recovery query => stopped', async () => {
    const controller = createNativeFake()
    const bridge = await boot({ slug: 's9', controller, heartbeat: { enabled: false } })
    try {
      const dataDir = bridgeDataDir('s9')
      const session = heldSession(controller, 's9', 'main')
      const taskId = 'task-s9-active-0001'
      await sendHeld(bridge, session, { requestId: taskId, text: 'observation timeout task' })
      const stopId = 'stop-s9-observation-timeout-0001'
      const payload = stopPayload({ requestId: stopId, sessionId: session.sessionId, expectedTurn: 1, expectedRequestId: taskId })

      // Normal confirmed stop: recorded state stopped, observed aborted, one cancel.
      const stop = await controlCall(bridge, payload)
      assert.equal(stop.status, 200, stop.text)
      assert.equal(stop.json.state, 'stopped')
      assert.equal(stop.json.stopConfirmed, true)
      assert.equal(controller.cancelCalls.length, 1)
      await waitFor(() => !session.running, { timeoutMs: 3000, label: 's9 turn stopped' })
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stopped')

      // Current inspect times out: public state must degrade to stop_accepted, never claim fresh stopped.
      controller.failInspect('timeout', { times: 1 })
      const degraded = await controlStatusCall(bridge, stopId)
      assert.equal(degraded.status, 200, `observation timeout on control-status must be 200 with explicit observationError: ${degraded.text}`)
      const dg = degraded.json
      assert.equal(dg.state, 'stop_accepted', 'recorded stopped + unobserved => public stop_accepted, never stopped')
      assert.equal(dg.recordedState, 'stopped')
      assert.equal(dg.observed, false)
      assert.equal(dg.liveAvailable, false)
      assert.equal(dg.serverBusy, true)
      assert.equal(dg.stopConfirmed, false, 'stopConfirmed requires fresh observed aborted')
      assert.equal(dg.turnAbortedUnattributed, false)
      assert.ok(dg.observationError !== null && typeof dg.observationError === 'object')
      assert.equal(dg.observationError.code, STOP.codes.inspectTimeout)
      assert.equal(dg.observationError.errorClass, 'TIMEOUT')
      assert.equal(dg.observationError.serverBusy, true)
      assert.equal(dg.observationError.retryable, true)
      assert.equal(dg.observationError.timeoutMs, 15000)
      assert.equal(dg.retryable, false)
      assert.equal(dg.nativeCancelCalled, true)
      assert.equal(dg.nativeAccepted, true)
      assert.equal(dg.automaticRetry, false)
      assert.equal(controller.cancelCalls.length, 1, 'observation timeout must not call cancel')
      assert.ok(!JSON.stringify(dg).includes('"state":"stopped"'), 'never report stopped while unobserved')
      assert.ok(!degraded.text.includes('The operation was aborted due to timeout'), 'observationError must not leak raw timeout text')

      // Replay during observation timeout: 200 stop_accepted (recorded stopped), no cancel, explicit observationError.
      controller.failInspect('timeout', { times: 1 })
      const replayUnobserved = await controlCall(bridge, payload)
      assert.equal(replayUnobserved.status, 200, `stop replay with recorded stopped + unobserved must be 200 stop_accepted, not 502/500: ${replayUnobserved.text}`)
      assert.equal(replayUnobserved.json.state, 'stop_accepted')
      assert.equal(replayUnobserved.json.recordedState, 'stopped')
      assert.equal(replayUnobserved.json.observed, false)
      assert.equal(replayUnobserved.json.liveAvailable, false)
      assert.equal(replayUnobserved.json.stopConfirmed, false)
      assert.equal(replayUnobserved.json.observationError.code, STOP.codes.inspectTimeout)
      assert.equal(replayUnobserved.json.observationError.timeoutMs, 15000)
      assert.equal(controller.cancelCalls.length, 1, 'replay during observation timeout never re-cancels')
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stopped', 'observation timeout must not downgrade the recorded state')

      // Observation recovers: status is stopped/confirmed again, still one cancel total.
      const recovered = await controlStatusCall(bridge, stopId)
      assert.equal(recovered.status, 200, recovered.text)
      assert.equal(recovered.json.state, 'stopped')
      assert.equal(recovered.json.stopConfirmed, true)
      assert.equal(recovered.json.observed, true)
      assert.equal(recovered.json.liveAvailable, true)
      assert.equal(recovered.json.turnEnded, true)
      assert.equal(recovered.json.turnEndReasonKind, 'aborted')
      assert.equal(recovered.json.observationError, null)
      assert.equal(controller.cancelCalls.length, 1)
      assert.equal(controlFileRecord(dataDir, stopId).state, 'stopped')
      // No auto-resume while degraded/recovered.
      await sleep(160)
      assert.equal(session.running, false)
      assert.equal(session.turnSeq, 1)
      return 'recorded stopped + inspect timeout => state stop_accepted/observed false/stopConfirmed false/observationError CONTROL_INSPECT_TIMEOUT (15000); replay 200 stop_accepted; recovery => stopped; 1 cancel total'
    } finally {
      await bridge.dispose()
    }
  })
}

function SECRET_TEXT(tag) {
  return `SECRET_STOP_TASK_TEXT_${tag}_8d2`
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log('== 0.8 heartbeat + stop-recovery selftest (mock only — NOT live acceptance) ==')
  console.log('plugin :', PLUGIN_PATH)
  console.log('helper :', HELPER_PATH)
  console.log('tmp    :', TMP_ROOT)
  try {
    await heartbeatTests()
    await stopTests()
  } finally {
    for (const root of outsideRoots.splice(0)) {
      try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  const passed = results.filter((item) => item.ok).length
  const failed = results.filter((item) => !item.ok)
  console.log('')
  console.log(`SUMMARY: ${passed}/${results.length} passed, ${failed.length} failed`)
  if (failed.length > 0) {
    console.log('FAILED:')
    for (const item of failed) console.log(` - ${item.name}`)
  }
  if (REPORT_PATH) {
    try {
      mkdirSync(dirname(REPORT_PATH), { recursive: true })
      const pluginSha = sha256(readFileSync(PLUGIN_PATH))
      const helperSha = sha256(readFileSync(HELPER_PATH))
      const testSha = sha256(readFileSync(fileURLToPath(import.meta.url)))
      writeFileSync(REPORT_PATH, `${JSON.stringify({
        schema: 1,
        generatedAt: new Date().toISOString(),
        evidence: 'mock-only synthetic heartbeat + stop-recovery fixtures; NOT live acceptance',
        mockOnly: true,
        liveCalls: false,
        liveHostRestart: false,
        network: 'loopback only (127.0.0.1); optional forwarder test uses a local loopback receiver',
        plugin: { path: 'plugin/dsh-dot-bridge.mjs', sha256: pluginSha },
        helper: { path: 'test/helpers/heartbeat-fake.mjs', sha256: helperSha },
        testFile: { path: 'test/heartbeat-recovery-selftest.mjs', sha256: testSha },
        testsPassed: passed,
        testsFailed: failed.length,
        results,
      }, null, 2)}\n`, 'utf8')
    } catch (error) {
      console.error(`warning: could not write HEARTBEAT_EVIDENCE_OUT: ${error?.message ?? error}`)
    }
  }
  try { removeTempRoot(TMP_ROOT) } catch { /* ignore */ }
  return { passed, total: results.length, failed: failed.length }
}

const summary = await main().catch((error) => {
  console.error('')
  console.error(`HEARTBEAT/RECOVERY SELFTEST CRASHED${currentTest ? ` [${currentTest}]` : ''}: ${error?.stack ?? error}`)
  process.exit(1)
})
process.exit(summary.failed === 0 ? 0 : 1)
