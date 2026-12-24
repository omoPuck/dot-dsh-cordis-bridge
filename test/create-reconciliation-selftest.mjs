#!/usr/bin/env node
/**
 * create-reconciliation-selftest.mjs — 0.8 mock regression suite for create-uncertain reconciliation.
 *
 * Mock-only, synthetic evidence. NOT live acceptance. No real DSH host/sessions/network/credentials,
 * no install, no real incident IDs. The bridge runs through its real apply()+loopback HTTP surface
 * against the in-memory create fake (test/helpers/create-reconcile-fake.mjs), which models the
 * read-only native evidence (A task-9): explicit sessionId create, header createdAt in inspect.meta
 * (not list.updatedAt), plain ApiSessionNotFound, rename/session/title, workspace attach, model/selection.
 *
 * Contract map: see CREATE below (frozen by Lead/B; aligned to A task-9 report).
 * Run: node test/create-reconciliation-selftest.mjs
 * Optional evidence: CREATE_EVIDENCE_OUT=<path> node test/create-reconciliation-selftest.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  cloneJson,
  createCreateFake,
  httpPost,
  makeId,
  sleep,
  startBridge,
  waitFor,
} from './helpers/create-reconcile-fake.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_PATH = resolve(HERE, '..', 'plugin', 'dsh-dot-bridge.mjs')
const HELPER_PATH = resolve(HERE, 'helpers', 'create-reconcile-fake.mjs')
const REPORT_PATH = process.env.CREATE_EVIDENCE_OUT
const plugin = await import(pathToFileURL(PLUGIN_PATH).href)

// ---------------------------------------------------------------------------
// Frozen 0.8 create-reconciliation contract map (single place for names).
// ---------------------------------------------------------------------------
const CREATE = {
  storeFile: 'create-requests.json',
  storeVersion: 1,
  maxAttempts: 2,
  defaults: { createTimeoutMs: 30000, modelSelectTimeoutMs: 15000 },
  limits: { min: 250, max: 30000 },
  codes: {
    uncertain: 'CREATE_UNCERTAIN',
    idConflict: 'CREATE_ID_CONFLICT',
    nativeRejected: 'CREATE_NATIVE_REJECTED',
    baselineUnavailable: 'CREATE_BASELINE_UNAVAILABLE',
    requestConflict: 'CREATE_REQUEST_ID_CONFLICT',
    storeUnavailable: 'CREATE_STORE_UNAVAILABLE',
    stateMismatch: 'CREATE_STATE_MISMATCH',
    confirmedInvalid: 'CONFIRMED_SESSION_ID_INVALID',
    confirmedUnexpected: 'CONFIRMED_SESSION_ID_UNEXPECTED',
    requestIdConflict: 'REQUEST_ID_CONFLICT',
  },
  warnings: {
    titleFailed: 'TITLE_APPLY_FAILED',
    titleUnverified: 'TITLE_UNVERIFIED',
    titleTimeout: 'TITLE_TIMEOUT',
    modelFailed: 'MODEL_SELECTION_FAILED',
    modelUnverified: 'MODEL_SELECTION_UNVERIFIED',
    modelTimeout: 'MODEL_SELECTION_TIMEOUT',
    workspaceCreateFailed: 'WORKSPACE_CREATE_FAILED',
    workspaceAttachFailed: 'WORKSPACE_ATTACH_FAILED',
    workspaceUnverified: 'WORKSPACE_UNVERIFIED',
    workspaceTimeout: 'WORKSPACE_TIMEOUT',
  },
  reasons: {
    intendedInBaseline: 'INTENDED_ID_IN_BASELINE',
    intendedExists: 'INTENDED_ID_ALREADY_EXISTS',
    intendedCwdMismatch: 'INTENDED_ID_CWD_MISMATCH',
    intendedPresetMismatch: 'INTENDED_ID_PRESET_MISMATCH',
    intendedNotOrdinary: 'INTENDED_ID_NOT_ORDINARY',
    intendedPreExisting: 'INTENDED_ID_PRE_EXISTING',
    confirmedNotFound: 'CONFIRMED_ID_NOT_FOUND',
    confirmedUnverified: 'CONFIRMED_ID_UNVERIFIED',
    confirmedCwdMismatch: 'CONFIRMED_ID_CWD_MISMATCH',
    confirmedCreatedAtOut: 'CONFIRMED_ID_CREATED_AT_OUT_OF_WINDOW',
    confirmedPreExisting: 'CONFIRMED_ID_PRE_EXISTING',
    confirmedNotOrdinary: 'CONFIRMED_ID_NOT_ORDINARY',
    confirmedPresetMismatch: 'CONFIRMED_ID_PRESET_MISMATCH',
    confirmedDenied: 'CONFIRMED_ID_DENIED',
    confirmedOutOfRoot: 'CONFIRMED_ID_OUT_OF_ROOT',
    confirmedArchived: 'CONFIRMED_ID_ARCHIVED',
    confirmedMismatchRecord: 'CONFIRMED_ID_MISMATCH_RECORD',
    confirmedClaimedElsewhere: 'CONFIRMED_ID_CLAIMED_ELSEWHERE',
  },
  verdicts: {
    exactId: 'exact_id', baselineEvidence: 'baseline_evidence', ownerConfirmed: 'owner_confirmed',
    ambiguous: 'ambiguous', notFound: 'not_found', insufficient: 'insufficient',
    idConflict: 'id_conflict', nativeIdMismatch: 'native_id_mismatch', none: 'none',
  },
}

const SESSION_ID_RE = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const LABEL = 'test/create-reconciliation-selftest.mjs (mock preflight)'
const TMP_ROOT = mkdtempSync(join(tmpdir(), 'dsh-create-reconcile-selftest-'))
const outsideRoots = []
const results = []
let currentTest = null
const ONLY = (process.env.CREATE_SELFTEST_ONLY ?? '').trim()

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex')
const iso = (ms = Date.now()) => new Date(ms).toISOString()

function normalizeForCompare(path) {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Reproduce the bridge's create payloadHash (existing 0.7 formula; payload shape unchanged). */
function createPayloadHash({ workspaceId = null, cwd = null, workspacePath = null, createWorkspace = false, sessionTitle = null, workspaceTitle = null, agentPreset = null, model = null }) {
  const cwdForHash = workspaceId !== null ? normalizeForCompare(workspacePath ?? cwd) : normalizeForCompare(cwd)
  return sha256(JSON.stringify({ workspaceId, cwd: cwdForHash, createWorkspace, sessionTitle, workspaceTitle, agentPreset, model }))
}

function bridgeDataDir(slug) {
  return join(TMP_ROOT, slug, 'data', 'dot-dsh-bridge')
}

function workDir(slug, name) {
  const dir = join(TMP_ROOT, slug, 'work', name)
  mkdirSync(dir, { recursive: true })
  return realpathSync(dir)
}

function otherDir(slug, name) {
  const dir = join(TMP_ROOT, slug, 'other', name)
  mkdirSync(dir, { recursive: true })
  return realpathSync(dir)
}

function makeOutsideDir(prefix = 'dsh-create-outside-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  outsideRoots.push(dir)
  return dir
}

async function boot({ slug, controller, config = {}, dataDir = null, preflight = true }) {
  return await startBridge({
    plugin,
    dataDir: dataDir ?? bridgeDataDir(slug),
    controller,
    root: TMP_ROOT,
    config: { heartbeat: { enabled: false }, ...config },
    preflight,
    label: LABEL,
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

function readCreateStore(dataDir) {
  const file = join(dataDir, CREATE.storeFile)
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8'))
}

function createRecord(dataDir, requestId) {
  return readCreateStore(dataDir)?.requests?.[requestId] ?? null
}

function writeCreateStore(dataDir, requests) {
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, CREATE.storeFile), `${JSON.stringify({ version: CREATE.storeVersion, requests }, null, 2)}\n`, 'utf8')
}

function assertNoAutoSend(controller, label = 'create/reconcile flow') {
  assert.equal(controller.counters.prompt, 0, `${label} must never send/prompt the created or any real session`)
  assert.equal(controller.counters.cancel, 0, `${label} must never cancel a session`)
}

async function createCall(bridge, payload) {
  return await bridge.call('create', payload)
}

function assertStatusLike(value, label) {
  assert.equal(typeof value, 'string', `${label} must be an ISO timestamp`)
  assert.ok(Number.isFinite(Date.parse(value)), `${label} must be parseable ISO: ${value}`)
}

function assertNoRawTitle(dataDir, title, label) {
  const file = join(dataDir, CREATE.storeFile)
  if (!existsSync(file)) return
  const text = readFileSync(file, 'utf8')
  assert.ok(!text.includes(title), `${label}: create store must not persist the raw title (hash only)`)
}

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
    const stackLine = String(error?.stack ?? '').split('\n').find((line) => line.includes('create-reconciliation-selftest.mjs'))
    console.log(`[FAIL] ${name}: ${error?.message ?? error}${stackLine ? ` @ ${stackLine.trim()}` : ''}`)
  } finally {
    currentTest = null
  }
}

async function run() {
  console.log('== 0.8 create-reconciliation selftest (mock only — NOT live acceptance) ==')
  console.log('plugin :', PLUGIN_PATH)
  console.log('helper :', HELPER_PATH)
  console.log('tmp    :', TMP_ROOT)

  // -------------------------------------------------------------------------
  // C1 — normal create: baseline snapshot, explicit intended sessionId, phase
  // timestamps, hash-only store, replay idempotency, status/doctor snapshot.
  // -------------------------------------------------------------------------
  await runTest('C1 normal create: baseline captured before native, explicit sessionId passed/returned, phases+timestamps+hash-only store, replay dedup, status/doctor snapshot, no auto-send', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c1', controller })
    try {
      const dataDir = bridgeDataDir('c1')
      const work = workDir('c1', 'project')
      const pre = controller.addSession({ id: 'session-c1-preexisting-0001', cwd: work, title: 'pre-existing', createdAt: Date.now() - 5000 })
      const requestId = 'create-c1-normal-0001'
      const title = 'Create C1 Requested Title'
      const payload = { requestId, cwd: work, sessionTitle: title }
      const res = await createCall(bridge, payload)
      assert.equal(res.status, 200, res.text)
      const body = res.json
      assert.equal(body.created, true)
      assert.equal(body.replay, false)
      assert.equal(body.deduplicated, false)
      assert.equal(body.reconciled, false)
      assert.equal(body.reconciliation, null)
      assert.equal(body.replayable, true)
      assert.match(body.sessionId, SESSION_ID_RE, 'explicit intended session id returned')
      assert.equal(body.cwd.toLowerCase(), work.toLowerCase())
      assert.equal(body.title, title)
      assert.equal(body.running, false)
      assert.equal(body.createPhase, 'committed')
      assert.equal(body.titlePhase, 'applied')
      assert.ok(['native_default', 'not_requested'].includes(body.modelPhase), `modelPhase=${body.modelPhase}`)
      assert.equal(body.workspacePhase, 'attached')
      assert.deepEqual(body.warnings, [])
      assert.equal(typeof body.workspaceId, 'string')
      assert.equal(body.nativeCreateAttempts, 1)

      // Native side: exactly one create with the explicit intended id; no duplicate; no prompt.
      assert.equal(controller.counters.create, 1)
      assert.equal(controller.calls.create.length, 1)
      assert.equal(controller.calls.create[0].sessionId, body.sessionId, 'bridge passes intendedSessionId to native create')
      assert.equal(controller.calls.create[0].workspaceId, body.workspaceId)
      const created = controller.session(body.sessionId)
      assert.equal(created.cwd.toLowerCase(), work.toLowerCase())
      assert.equal(created.title, title)
      assert.equal(controller.workspaceRegistry.get(body.workspaceId).sessionIds.includes(body.sessionId), true, 'created session attached to workspace')
      assertNoAutoSend(controller)
      assert.equal(created.running, false, 'created session is idle; never auto-sent')

      // Persisted record: baseline before native, explicit intended id, phase timestamps, hash-only title.
      const record = createRecord(dataDir, requestId)
      assert.ok(record !== null)
      assert.equal(record.state, 'created')
      assert.equal(record.sessionId, body.sessionId)
      assert.equal(record.intendedSessionId, body.sessionId)
      assert.equal(record.nativeCreateAttempts, 1)
      assert.equal(record.createPhase, 'committed')
      assert.equal(record.titlePhase, 'applied')
      assert.equal(record.workspacePhase, 'attached')
      assert.equal(record.titleHash, sha256(title))
      assert.equal(record.effectiveTitleHash, sha256(title))
      assert.equal(record.agentPreset, null)
      assert.ok(record.baseline !== null && typeof record.baseline === 'object', 'pre-create baseline snapshot persisted')
      assert.equal(record.baseline.ok, true)
      assert.equal(record.baseline.cwd.toLowerCase(), work.toLowerCase())
      assert.deepEqual(record.baseline.cwdSessionIds, [pre.sessionId], 'baseline snapshots sessions already present in cwd')
      assert.equal(record.baseline.cwdOverflow, false)
      assert.equal(record.baseline.intendedSessionIdPresent, false, 'intended id absent from baseline before native call (nothing pre-existing)')
      assert.equal(record.baseline.listCount, 1)
      assertStatusLike(record.baseline.capturedAt, 'baseline.capturedAt')
      assertStatusLike(record.nativeCreateStartedAt, 'nativeCreateStartedAt')
      assertStatusLike(record.createCommittedAt, 'createCommittedAt')
      assertStatusLike(record.titleAppliedAt, 'titleAppliedAt')
      assertStatusLike(record.workspaceAttachedAt, 'workspaceAttachedAt')
      const tBaseline = Date.parse(record.baseline.capturedAt)
      const tStarted = Date.parse(record.nativeCreateStartedAt)
      const tCommitted = Date.parse(record.createCommittedAt)
      const tTitle = Date.parse(record.titleAppliedAt)
      assert.ok(tBaseline <= tStarted, 'baseline captured before nativeCreateStartedAt')
      assert.ok(tStarted <= tCommitted, 'nativeCreateStartedAt <= createCommittedAt')
      assert.ok(tCommitted <= tTitle, 'createCommittedAt <= titleAppliedAt')
      assert.equal(record.reconciliation, null, 'normal create has no reconciliation verdict')
      assertNoRawTitle(dataDir, title, 'C1')

      // Replay same requestId+payload: replay/dedup, no native create/rename, same session.
      for (let i = 0; i < 3; i += 1) {
        const replay = await createCall(bridge, payload)
        assert.equal(replay.status, 200, replay.text)
        assert.equal(replay.json.created, false)
        assert.equal(replay.json.replay, true)
        assert.equal(replay.json.deduplicated, true)
        assert.equal(replay.json.sessionId, body.sessionId)
        assert.equal(replay.json.title, title)
      }
      assert.equal(controller.counters.create, 1, 'same-ID replay never creates a second session')
      assert.equal(controller.counters.rename, 1, 'already-applied title is not renamed again on replay')
      assert.equal(controller.sessions.size, 2, 'only pre-existing + created session exist')
      assertNoAutoSend(controller)

      // Status + doctor snapshots.
      const status = await statusOf(bridge)
      const doctor = await doctorOf(bridge)
      for (const [label, snapshot] of [['status', status], ['doctor', doctor]]) {
        assert.equal(snapshot.createTimeoutMs, CREATE.defaults.createTimeoutMs, `${label}.createTimeoutMs`)
        assert.equal(snapshot.modelSelectTimeoutMs, CREATE.defaults.modelSelectTimeoutMs, `${label}.modelSelectTimeoutMs`)
        assert.ok(snapshot.createReconciliation !== null && typeof snapshot.createReconciliation === 'object', `${label}.createReconciliation`)
        assert.equal(snapshot.createReconciliation.protocol, 1)
        assert.equal(snapshot.createReconciliation.explicitSessionId, true)
        assert.equal(snapshot.createReconciliation.baselineCapture, true)
        assert.equal(snapshot.createReconciliation.legacyEvidence, true)
        assert.equal(snapshot.createReconciliation.ownerConfirmationField, 'confirmedSessionId')
        assert.equal(snapshot.createReconciliation.maxNativeCreateAttempts, CREATE.maxAttempts)
        assert.equal(snapshot.createReconciliation.createTimeoutMs, CREATE.defaults.createTimeoutMs)
        assert.equal(snapshot.createReconciliation.modelSelectTimeoutMs, CREATE.defaults.modelSelectTimeoutMs)
        assert.equal(snapshot.createReconciliation.store.file, CREATE.storeFile)
        assert.equal(snapshot.createReconciliation.store.available, true)
        assert.equal(snapshot.createReconciliation.store.corrupt, false)
        assert.equal(snapshot.createReconciliation.store.count, 1)
        assert.equal(snapshot.createReconciliation.store.pending, 0)
        assert.equal(snapshot.createReconciliation.store.created, 1)
        assert.equal(snapshot.createReconciliation.store.uncertain, 0)
      }
      const statusText = JSON.stringify(status)
      assert.ok(!statusText.includes(bridge.token), 'status must not leak token')
      assertNoRawTitle(dataDir, title, 'C1 after replay')
      return 'baseline→pending(intendedId)→native create→commit→attach/title; 1 create; replay x3 dedup; phases/timestamps ordered; store hash-only; status/doctor snapshot ok; 0 prompts'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C2 — created but receipt lost: plain throw-after-create, missing sessionId
  // return, and RemoteError session/workspace-attach-failed with details.
  // -------------------------------------------------------------------------
  await runTest('C2 lost receipt after native create: plain throw-after-create + missing-sessionId return reconcile exact_id (1 create); workspace-attach-failed => 200 created + workspacePhase/warning, replay completes attach without second create', async () => {
    // Part A: plain throw-after-create and no-sessionId return on the same bridge.
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c2a', controller, config: { createTimeoutMs: 1500, modelSelectTimeoutMs: 800 } })
    try {
      const dataDir = bridgeDataDir('c2a')
      const work = workDir('c2a', 'project')
      const rid1 = 'create-c2a-throwafter-0001'
      controller.setCreateFault('throw_after')
      const res1 = await createCall(bridge, { requestId: rid1, cwd: work, sessionTitle: 'C2A Throw After Title' })
      assert.equal(res1.status, 200, `throw-after-create must reconcile to 200 created, not fail: ${res1.text}`)
      const b1 = res1.json
      assert.equal(b1.created, true)
      assert.equal(b1.reconciled, true)
      assert.equal(b1.reconciliation.verdict, CREATE.verdicts.exactId)
      assert.match(b1.sessionId, SESSION_ID_RE)
      assert.equal(b1.createPhase, 'committed')
      assert.equal(b1.titlePhase, 'applied')
      assert.equal(b1.workspacePhase, 'attached')
      assert.equal(controller.counters.create, 1, 'exact-id reconcile must not retry create')
      assert.equal(controller.calls.create[0].sessionId, b1.sessionId)
      assert.equal(controller.session(b1.sessionId).title, 'C2A Throw After Title')
      assertNoAutoSend(controller)
      const rec1 = createRecord(dataDir, rid1)
      assert.equal(rec1.state, 'created')
      assert.equal(rec1.reconciliation.verdict, CREATE.verdicts.exactId)
      assert.equal(rec1.intendedSessionId, b1.sessionId)
      // Replay is a plain dedup; no second create.
      const replay1 = await createCall(bridge, { requestId: rid1, cwd: work, sessionTitle: 'C2A Throw After Title' })
      assert.equal(replay1.status, 200, replay1.text)
      assert.equal(replay1.json.created, false)
      assert.equal(replay1.json.replay, true)
      assert.equal(replay1.json.sessionId, b1.sessionId)
      assert.equal(controller.counters.create, 1)

      // No-sessionId return after the session was actually created: inspect intended id => exact_id.
      const rid2 = 'create-c2a-nosid-0002'
      controller.setCreateFault('no_session_id')
      const res2 = await createCall(bridge, { requestId: rid2, cwd: work, sessionTitle: 'C2A No SessionId Title' })
      assert.equal(res2.status, 200, res2.text)
      const b2 = res2.json
      assert.equal(b2.created, true)
      assert.equal(b2.reconciled, true)
      assert.equal(b2.reconciliation.verdict, CREATE.verdicts.exactId)
      assert.equal(controller.counters.create, 2, 'one create per request, no retry')
      assert.equal(controller.session(b2.sessionId).title, 'C2A No SessionId Title')
      assert.equal(controller.calls.create[1].sessionId, b2.sessionId)
      assertNoAutoSend(controller)
      return 'throw-after-create & missing-sessionId => 200 created exact_id, 1 create each, title applied, 0 prompts'
    } finally {
      await bridge.dispose()
    }

    // Part B: RemoteError session/workspace-attach-failed with details {sessionId,workspaceId}.
    const controllerB = createCreateFake()
    const bridgeB = await boot({ slug: 'c2b', controller: controllerB, config: { createTimeoutMs: 1500, modelSelectTimeoutMs: 800 } })
    try {
      const dataDir = bridgeDataDir('c2b')
      const work = workDir('c2b', 'project')
      const workspace = controllerB.addWorkspace({ path: work, title: 'C2B Workspace' })
      const rid = 'create-c2b-attachfailed-0001'
      controllerB.setCreateFault('throw_after_details')
      const res = await createCall(bridgeB, { requestId: rid, workspaceId: workspace.id, sessionTitle: 'C2B Attach Title' })
      assert.equal(res.status, 200, `workspace-attach-failed after create must stay 200 created:true: ${res.text}`)
      const body = res.json
      assert.equal(body.created, true)
      assert.match(body.sessionId, SESSION_ID_RE)
      assert.equal(body.createPhase, 'committed')
      assert.ok(['failed', 'uncertain'].includes(body.workspacePhase), `workspacePhase=${body.workspacePhase}`)
      assert.ok(body.warnings.includes(CREATE.warnings.workspaceAttachFailed), `warnings=${JSON.stringify(body.warnings)}`)
      assert.equal(body.titlePhase, 'applied', 'title enrichment still runs after workspace attach failure')
      assert.equal(body.title, 'C2B Attach Title')
      assert.equal(controllerB.counters.create, 1, 'workspace-attach-failed is committed: never retried')
      assert.equal(controllerB.workspaceRegistry.get(workspace.id).sessionIds.includes(body.sessionId), false, 'native attach failed: not attached yet')
      const rec = createRecord(dataDir, rid)
      assert.equal(rec.state, 'created', 'state must be created, never uncertain, after a committed session')
      assert.equal(rec.sessionId, body.sessionId)
      assert.ok(['failed', 'uncertain'].includes(rec.workspacePhase))
      assert.equal(rec.workspaceErrorCode !== null && rec.workspaceErrorCode !== undefined, true, 'workspaceErrorCode recorded')
      assert.equal(rec.reconciliation.verdict, CREATE.verdicts.exactId)
      assertNoAutoSend(controllerB)

      // Replay completes the missing workspace phase idempotently, without create.
      const replay = await createCall(bridgeB, { requestId: rid, workspaceId: workspace.id, sessionTitle: 'C2B Attach Title' })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.created, false)
      assert.equal(replay.json.replay, true)
      assert.equal(replay.json.sessionId, body.sessionId)
      assert.equal(replay.json.workspacePhase, 'attached')
      assert.deepEqual(replay.json.warnings, [])
      assert.equal(controllerB.workspaceRegistry.get(workspace.id).sessionIds.includes(body.sessionId), true, 'replay attached the created session to the workspace')
      assert.equal(controllerB.counters.create, 1, 'replay never creates a second session')
      assert.ok(controllerB.counters.attach >= 1, 'replay used idempotent attachSession')
      assertNoAutoSend(controllerB)
      return 'workspace-attach-failed => 200 created + workspacePhase failed + WORKSPACE_ATTACH_FAILED; replay attaches once, 1 create, 0 prompts'
    } finally {
      await bridgeB.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C3 — delayed create beyond createTimeoutMs: reconcile, bounded same-ID
  // retry, explicit-id dedupe => one session, two native attempts max.
  // -------------------------------------------------------------------------
  await runTest('C3 delayed create beyond timeout: timeout reconcile -> one bounded retry with SAME explicit sessionId -> committed, delayed first call dedupes to existing id (1 session, 2 creates, 2 attempts)', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c3', controller, config: { createTimeoutMs: 300, modelSelectTimeoutMs: 600 } })
    try {
      const dataDir = bridgeDataDir('c3')
      const work = workDir('c3', 'project')
      const requestId = 'create-c3-delayed-0001'
      const title = 'C3 Delayed Title'
      controller.setCreateFault('delay', { delayMs: 520 })
      const startedAt = Date.now()
      const res = await createCall(bridge, { requestId, cwd: work, sessionTitle: title })
      const elapsed = Date.now() - startedAt
      assert.equal(res.status, 200, `delayed create must reconcile via bounded retry, got ${res.status}: ${res.text}`)
      const body = res.json
      assert.equal(body.created, true)
      assert.match(body.sessionId, SESSION_ID_RE)
      assert.equal(body.title, title)
      assert.equal(body.createPhase, 'committed')
      assert.equal(body.titlePhase, 'applied')
      assert.equal(controller.counters.create, 2, 'initial attempt + exactly one bounded same-ID retry')
      assert.equal(controller.calls.create[0].sessionId, controller.calls.create[1].sessionId, 'both attempts use the SAME explicit intended sessionId')
      assert.equal(controller.calls.create[0].sessionId, body.sessionId)
      assert.ok(elapsed < 1500, `reconcile+retry must not wait for the delayed first call to finish (elapsed=${elapsed}ms)`)

      // Let the delayed first native call finish: it must observe the existing explicit id and dedupe.
      await sleep(420)
      assert.equal(controller.counters.create, 2, 'no third create call')
      assert.equal(controller.sessions.size, 1, 'delayed native create dedupes on the explicit sessionId: exactly one session')
      assert.equal(controller.session(body.sessionId).title, title)
      const rec = createRecord(dataDir, requestId)
      assert.equal(rec.state, 'created')
      assert.equal(rec.sessionId, body.sessionId)
      assert.equal(rec.intendedSessionId, body.sessionId)
      assert.equal(rec.nativeCreateAttempts, 2, 'attempt counter records the bounded retry')
      assert.equal(controller.calls.create.filter((call) => call.outcome === 'existing_idempotent').length, 1, 'late first call returned the existing id idempotently')
      assertNoAutoSend(controller)

      // Replay after everything settled: plain dedup, no create/mutation.
      const replay = await createCall(bridge, { requestId, cwd: work, sessionTitle: title })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.created, false)
      assert.equal(replay.json.sessionId, body.sessionId)
      assert.equal(controller.counters.create, 2)
      assertNoAutoSend(controller)
      return `timeout 300ms; retry same id committed in ${elapsed}ms; late first call deduped; sessions=1, creates=2, attempts=2; 0 prompts`
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C4 — absent twice: CREATE_UNCERTAIN not_found, attempts exhausted, no 3rd
  // native create on replay; safe-query/queryOnly guidance.
  // -------------------------------------------------------------------------
  await runTest('C4 absent after two bounded attempts: 409 CREATE_UNCERTAIN not_found (sideEffectPossible:true, retryable:false, queryOnly, safeQuery, attempts 2), replay makes no 3rd create, no session, no auto-send', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c4', controller, config: { createTimeoutMs: 800, modelSelectTimeoutMs: 500 } })
    try {
      const dataDir = bridgeDataDir('c4')
      const work = workDir('c4', 'project')
      const requestId = 'create-c4-absent-0001'
      const title = 'C4 Absent Title'
      controller.setCreateFault('throw_no_create', { times: 2 })
      const res = await createCall(bridge, { requestId, cwd: work, sessionTitle: title })
      assert.equal(res.status, 409, `absent after bounded attempts must be explicit 409 CREATE_UNCERTAIN: ${res.text}`)
      assert.equal(res.json.error.code, CREATE.codes.uncertain)
      const d = res.json.error.details
      assert.equal(d.requestId, requestId)
      assert.equal(d.state, 'uncertain')
      assert.ok(typeof d.reason === 'string' && d.reason.length > 0, 'reason present')
      assert.equal(d.reconciliation.verdict, CREATE.verdicts.notFound)
      assert.equal(d.reconciliation.candidateCount, 0)
      assert.equal(d.reconciliation.requiresOwnerConfirmation, false)
      assert.equal(d.sideEffectPossible, true, 'a lost native timeout/throw may still have created a session')
      assert.equal(d.retryable, false)
      assert.equal(d.safeToRetrySameRequestId, true)
      assert.equal(d.queryOnly, true)
      assert.equal(d.nativeCreateAttempts, 2)
      assert.ok(d.safeQuery !== null && typeof d.safeQuery === 'object')
      assert.equal(d.safeQuery.action, 'list')
      assert.equal(d.safeQuery.cwd.toLowerCase(), work.toLowerCase())
      assert.equal(d.safeQuery.titleHash, sha256(title))
      assert.match(d.safeQuery.intendedSessionId, SESSION_ID_RE)
      assert.equal(d.safeQuery.confirmedSessionIdAllowed, true)
      assert.equal(typeof d.hint, 'string')
      assert.ok(!res.text.includes('INTERNAL'), 'no raw 500')
      assert.equal(controller.counters.create, 2, 'initial + one bounded retry, then stop')
      assert.equal(controller.sessions.size, 0, 'no session was created in this scenario')
      const rec = createRecord(dataDir, requestId)
      assert.equal(rec.state, 'uncertain')
      assert.equal(rec.nativeCreateAttempts, 2)
      assert.equal(rec.reconciliation.verdict, CREATE.verdicts.notFound)
      assert.equal(rec.sessionId, null)
      assertNoAutoSend(controller)

      // Replay same requestId: reconciliation query only; attempts unchanged, no 3rd create.
      for (let i = 0; i < 2; i += 1) {
        const replay = await createCall(bridge, { requestId, cwd: work, sessionTitle: title })
        assert.equal(replay.status, 409, replay.text)
        assert.equal(replay.json.error.code, CREATE.codes.uncertain)
        assert.equal(replay.json.error.details.reconciliation.verdict, CREATE.verdicts.notFound)
        assert.equal(replay.json.error.details.nativeCreateAttempts, 2)
        assert.equal(replay.json.error.details.queryOnly, true)
      }
      assert.equal(controller.counters.create, 2, 'replay after not_found never issues a 3rd native create')
      assert.equal(controller.sessions.size, 0)
      assert.equal(createRecord(dataDir, requestId).nativeCreateAttempts, 2)
      assertNoAutoSend(controller)
      return 'absent twice => CREATE_UNCERTAIN/not_found attempts=2, sideEffectPossible, queryOnly/safeQuery; replay keeps creates=2; 0 prompts'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C5 — baseline / id-precheck read failures: 503 CREATE_BASELINE_UNAVAILABLE
  // before native, no record, no create; same-ID retry is a fresh safe attempt.
  // -------------------------------------------------------------------------
  await runTest('C5 pre-native read failures: baseline list timeout => 503 CREATE_BASELINE_UNAVAILABLE stage baseline (no record/create); intended-id precheck transient => 503 stage id_precheck; same-ID retry succeeds with attempts=1', async () => {
    // Part A: baseline list failure.
    const controllerA = createCreateFake()
    const bridgeA = await boot({ slug: 'c5a', controller: controllerA, config: { createTimeoutMs: 800, modelSelectTimeoutMs: 500 } })
    try {
      const dataDir = bridgeDataDir('c5a')
      const work = workDir('c5a', 'project')
      const rid = 'create-c5a-baseline-0001'
      const payload = { requestId: rid, cwd: work, sessionTitle: 'C5A Baseline Title' }
      controllerA.failList('timeout', { times: 1 })
      const failed = await createCall(bridgeA, payload)
      assert.equal(failed.status, 503, `baseline list timeout must be explicit 503, not 500/uncertain: ${failed.text}`)
      assert.equal(failed.json.error.code, CREATE.codes.baselineUnavailable)
      const d = failed.json.error.details
      assert.equal(d.requestId, rid)
      assert.equal(d.stage, 'baseline')
      assert.equal(d.nativeCreateAttempted, false)
      assert.equal(d.sideEffectPossible, false)
      assert.equal(d.retryable, true)
      assert.equal(d.safeToRetrySameRequestId, true)
      assert.equal(typeof d.hint, 'string')
      assert.ok(!failed.text.includes('The operation was aborted due to timeout'), 'no raw timeout text')
      assert.ok(!failed.text.includes('INTERNAL'))
      assert.equal(controllerA.counters.create, 0, 'baseline failure happens before any native create')
      assert.equal(controllerA.sessions.size, 0)
      assert.equal(createRecord(dataDir, rid), null, 'no pending/uncertain record when baseline capture failed')
      assertNoAutoSend(controllerA)

      const retried = await createCall(bridgeA, payload)
      assert.equal(retried.status, 200, `same-ID retry after baseline recovery should succeed: ${retried.text}`)
      assert.equal(retried.json.created, true)
      assert.equal(retried.json.nativeCreateAttempts, 1, 'baseline failure consumed no native attempt')
      assert.equal(controllerA.counters.create, 1)
      assert.equal(createRecord(dataDir, rid).nativeCreateAttempts, 1)
      assert.equal(createRecord(dataDir, rid).state, 'created')
      assertNoAutoSend(controllerA)
    } finally {
      await bridgeA.dispose()
    }

    // Part B: intended-id precheck inspect transient failure.
    const controllerB = createCreateFake()
    const bridgeB = await boot({ slug: 'c5b', controller: controllerB, config: { createTimeoutMs: 800, modelSelectTimeoutMs: 500 } })
    try {
      const dataDir = bridgeDataDir('c5b')
      const work = workDir('c5b', 'project')
      const rid = 'create-c5b-idprecheck-0001'
      const payload = { requestId: rid, cwd: work, sessionTitle: 'C5B Precheck Title' }
      controllerB.failInspect('throw', { times: 1 })
      const failed = await createCall(bridgeB, payload)
      assert.equal(failed.status, 503, `id precheck transient failure must be explicit 503: ${failed.text}`)
      assert.equal(failed.json.error.code, CREATE.codes.baselineUnavailable)
      const d = failed.json.error.details
      assert.equal(d.stage, 'id_precheck')
      assert.equal(d.nativeCreateAttempted, false)
      assert.equal(d.sideEffectPossible, false)
      assert.equal(d.retryable, true)
      assert.equal(d.safeToRetrySameRequestId, true)
      assert.equal(controllerB.counters.create, 0, 'no native create when intended-id precheck is unreadable')
      assert.equal(controllerB.sessions.size, 0)
      assert.equal(createRecord(dataDir, rid), null, 'no record persisted before the precheck read succeeds')
      const retried = await createCall(bridgeB, payload)
      assert.equal(retried.status, 200, retried.text)
      assert.equal(retried.json.created, true)
      assert.equal(controllerB.counters.create, 1)
      assert.equal(createRecord(dataDir, rid).nativeCreateAttempts, 1)
      assertNoAutoSend(controllerB)
      return 'baseline timeout => 503 stage baseline; id-precheck transient => 503 stage id_precheck; no record/create; retry => attempts 1; 0 prompts'
    } finally {
      await bridgeB.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C6 — proven pre-mutation native rejection: gateway/bad-request & workspace/not-found.
  // -------------------------------------------------------------------------
  await runTest('C6 proven no-side-effect rejections: gateway/bad-request + workspace/not-found => 409 CREATE_NATIVE_REJECTED (sideEffectPossible:false, no record left, retryable/safe), same-ID retry is a fresh create', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c6', controller, config: { createTimeoutMs: 800, modelSelectTimeoutMs: 500 } })
    try {
      const dataDir = bridgeDataDir('c6')
      const work = workDir('c6', 'project')
      for (const [index, code] of ['gateway/bad-request', 'workspace/not-found'].entries()) {
        const rid = `create-c6-reject-000${index + 1}`
        const payload = { requestId: rid, cwd: work, sessionTitle: `C6 Reject Title ${index + 1}` }
        controller.setCreateFault('throw_before', { code })
        const failed = await createCall(bridge, payload)
        assert.equal(failed.status, 409, `${code} must be 409 CREATE_NATIVE_REJECTED: ${failed.text}`)
        assert.equal(failed.json.error.code, CREATE.codes.nativeRejected)
        const d = failed.json.error.details
        assert.equal(d.requestId, rid)
        assert.equal(d.state, 'none')
        assert.equal(d.reason, code)
        assert.equal(d.nativeCreateAttempted, true)
        assert.equal(d.sideEffectPossible, false, `${code} is proven to happen before session creation`)
        assert.equal(d.retryable, true)
        assert.equal(d.safeToRetrySameRequestId, true)
        assert.equal(typeof d.hint, 'string')
        assert.equal(createRecord(dataDir, rid), null, 'pending record cleared; no uncertain row left for a proven no-side-effect rejection')
        assert.equal(controller.sessions.size, index, 'no session created by the rejected call')
        // Same-ID retry: fresh attempt, one create, succeeds.
        const retried = await createCall(bridge, payload)
        assert.equal(retried.status, 200, retried.text)
        assert.equal(retried.json.created, true)
        assert.equal(retried.json.nativeCreateAttempts, 1, 'retry after no-side-effect rejection starts fresh at attempts=1')
        assert.equal(controller.sessions.size, index + 1)
        assert.equal(createRecord(dataDir, rid).state, 'created')
      }
      assert.equal(controller.counters.create, 4, '2 rejected + 2 successful fresh creates')
      assertNoAutoSend(controller)
      return 'gateway/bad-request & workspace/not-found => 409 CREATE_NATIVE_REJECTED state none; record cleared; same-ID retry fresh => created; 0 prompts'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C7 — baseline evidence: single candidate needs confirmation; two candidates
  // ambiguous, owner confirmation required; never a second create/mis-send.
  // -------------------------------------------------------------------------
  await runTest('C7 baseline evidence: native ignored explicit id + threw => single unbound candidate requires confirmation; two new candidates => ambiguous/uncertain + candidates<=5 + requiresOwnerConfirmation, replay no retry, confirmedSessionId adopts one (owner_confirmed)', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c7', controller, config: { createTimeoutMs: 1200, modelSelectTimeoutMs: 800 } })
    try {
      const dataDir = bridgeDataDir('c7')
      const work = workDir('c7', 'unique')
      // --- unique candidate: native ignores explicit id, creates a random-id session, then throws.
      const ridUnique = 'create-c7-evidence-0001'
      controller.setCreateFault('ignore_id_then_throw')
      const resUnique = await createCall(bridge, { requestId: ridUnique, cwd: work })
      assert.equal(resUnique.status, 409)
      assert.equal(resUnique.json.error.code, CREATE.codes.uncertain)
      assert.equal(resUnique.json.error.details.reconciliation.candidateCount, 1)
      const recUnique = createRecord(dataDir, ridUnique)
      assert.equal(recUnique.state, 'uncertain')
      assert.equal(recUnique.sessionId, null)
      const replayUnique = await createCall(bridge, { requestId: ridUnique, cwd: work })
      assert.equal(replayUnique.status, 409)
      assert.equal(controller.counters.create, 1)
      assertNoAutoSend(controller)

      // --- ambiguous: two new candidates appear after baseline, then native throws.
      const work2 = workDir('c7', 'ambiguous')
      const ridAmb = 'create-c7-ambiguous-0002'
      controller.setCreateFault('create_many_then_throw', { count: 2 })
      const resAmb = await createCall(bridge, { requestId: ridAmb, cwd: work2 })
      assert.equal(resAmb.status, 409, `two matching new sessions must stay uncertain (ambiguous), not guess: ${resAmb.text}`)
      assert.equal(resAmb.json.error.code, CREATE.codes.uncertain)
      const d = resAmb.json.error.details
      assert.equal(d.reconciliation.verdict, CREATE.verdicts.ambiguous)
      assert.equal(d.reconciliation.candidateCount, 2)
      assert.ok(Array.isArray(d.reconciliation.candidateSessionIds))
      assert.equal(d.reconciliation.candidateSessionIds.length, 2, 'candidate ids listed (cap 5)')
      assert.equal(d.reconciliation.requiresOwnerConfirmation, true)
      assert.equal(d.sideEffectPossible, true)
      assert.equal(d.retryable, false)
      assert.equal(d.safeToRetrySameRequestId, true)
      assert.equal(d.queryOnly, true)
      assert.equal(controller.counters.create, 2, 'ambiguous result never triggers a create retry')
      const candidateIds = d.reconciliation.candidateSessionIds
      assert.equal(controller.sessions.size, 3, 'unique session + two ambiguous candidates; no extra session')
      const recAmb = createRecord(dataDir, ridAmb)
      assert.equal(recAmb.state, 'uncertain')
      assert.equal(recAmb.sessionId, null, 'ambiguous candidates are never auto-adopted')
      assert.equal(recAmb.reconciliation.verdict, CREATE.verdicts.ambiguous)
      assertNoAutoSend(controller)

      // Replay without confirmation: same ambiguous answer, no create/retry.
      const replayAmb = await createCall(bridge, { requestId: ridAmb, cwd: work2 })
      assert.equal(replayAmb.status, 409, replayAmb.text)
      assert.equal(replayAmb.json.error.details.reconciliation.verdict, CREATE.verdicts.ambiguous)
      assert.equal(replayAmb.json.error.details.reconciliation.candidateCount, 2)
      assert.equal(controller.counters.create, 2)

      // Owner confirms one exact native id: adopt owner_confirmed; never auto-send; never second create.
      const confirm = await createCall(bridge, { requestId: ridAmb, cwd: work2, confirmedSessionId: candidateIds[0] })
      assert.equal(confirm.status, 200, `owner-confirmed exact id must reconcile: ${confirm.text}`)
      const c = confirm.json
      assert.equal(c.created, false)
      assert.equal(c.replay, true)
      assert.equal(c.deduplicated, true)
      assert.equal(c.reconciled, true)
      assert.equal(c.reconciliation.verdict, CREATE.verdicts.ownerConfirmed)
      assert.equal(c.reconciliation.confirmedByOwner, true)
      assert.equal(c.sessionId, candidateIds[0])
      assert.equal(controller.counters.create, 2, 'owner confirmation never creates')
      assert.equal(controller.sessions.size, 3)
      const recAfter = createRecord(dataDir, ridAmb)
      assert.equal(recAfter.state, 'created')
      assert.equal(recAfter.sessionId, candidateIds[0])
      assert.equal(recAfter.reconciliation.verdict, CREATE.verdicts.ownerConfirmed)
      assertNoAutoSend(controller)
      // The other candidate is untouched and never adopted/sent.
      assert.equal(controller.calls.prompt.length, 0)
      for (const id of candidateIds) assert.equal(controller.session(id).running, false)
      // Replay after adoption: dedup, no create.
      const replayAfter = await createCall(bridge, { requestId: ridAmb, cwd: work2 })
      assert.equal(replayAfter.status, 200, replayAfter.text)
      assert.equal(replayAfter.json.created, false)
      assert.equal(replayAfter.json.sessionId, candidateIds[0])
      assert.equal(controller.counters.create, 2)
      return 'unique unbound candidate => uncertain; 2 candidates => ambiguous/uncertain no retry; confirmedSessionId => owner_confirmed, no create/send'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C8 — legacy record (no intendedSessionId): no auto-adopt, no create retry,
  // candidates bounded; owner confirmation verifies strong checks; wrong
  // confirmations rejected without adoption; no auto-send.
  // -------------------------------------------------------------------------
  await runTest('C8 legacy crafted record: replay => CREATE_UNCERTAIN insufficient with candidate list (no adopt/create); wrong confirmedSessionId rejected (not ordinary/archived/denied/cwd/createdAt/missing); correct confirm => owner_confirmed, 0 creates, 0 sends', async () => {
    const controller = createCreateFake()
    const dataDir = bridgeDataDir('c8')
    const work = workDir('c8', 'project')
    const other = otherDir('c8', 'elsewhere')
    const outside = makeOutsideDir('dsh-create-c8-outside-')
    const now = Date.now()
    const requestedTitle = 'Legacy Title C8'
    const candidate = controller.addSession({ id: 'session-c8-candidate-0001', cwd: work, title: requestedTitle, createdAt: now - 4000 })
    const oldSession = controller.addSession({ id: 'session-c8-old-0001', cwd: work, title: 'Legacy Title C8', createdAt: now - 120000 })
    const subagent = controller.addSession({ id: 'session-c8-subagent-0001', cwd: work, title: 'Legacy Title C8', createdAt: now - 4000, origin: 'subagent', parentSessionId: 'session-c8-parent-0001' })
    const archivedSession = controller.addSession({ id: 'session-c8-archived-0001', cwd: work, title: 'Legacy Title C8', createdAt: now - 4000 })
    controller.forceArchive(archivedSession.sessionId)
    const deniedId = 'session-c8-denied-0001'
    const deniedSession = controller.addSession({ id: deniedId, cwd: work, title: 'Legacy Title C8', createdAt: now - 4000 })
    const wrongCwdSession = controller.addSession({ id: 'session-c8-wrongcwd-0001', cwd: other, title: 'Legacy Title C8', createdAt: now - 4000 })
    const outOfRootSession = controller.addSession({ id: 'session-c8-outroot-0001', cwd: outside, title: 'Legacy Title C8', createdAt: now - 4000 })

    const rid = 'create-c8-legacy-0001'
    const payload = { requestId: rid, cwd: work, sessionTitle: requestedTitle }
    const legacyRecord = {
      requestId: rid,
      payloadHash: createPayloadHash({ cwd: work, sessionTitle: requestedTitle }),
      state: 'uncertain',
      sessionId: null,
      cwd: work,
      workspaceId: null,
      agentPreset: null,
      modelRequested: null,
      modelResolved: null,
      modelDefaultSource: null,
      titleHash: sha256(requestedTitle),
      errorCode: 'CREATE_NATIVE_FAILED',
      createdAt: iso(now - 5000),
      updatedAt: iso(now - 5000),
      settledAt: iso(now - 5000),
    }
    writeCreateStore(dataDir, { [rid]: legacyRecord })
    const bridge = await boot({ slug: 'c8', controller, config: { createTimeoutMs: 800, modelSelectTimeoutMs: 500, denySessionIds: [deniedId] } })
    try {
      // 1) Legacy replay without confirmation: no create, no auto-adopt, one candidate => insufficient.
      const uncertain = await createCall(bridge, payload)
      assert.equal(uncertain.status, 409, `legacy record must stay uncertain without owner confirmation: ${uncertain.text}`)
      assert.equal(uncertain.json.error.code, CREATE.codes.uncertain)
      const d = uncertain.json.error.details
      assert.equal(d.state, 'uncertain')
      assert.equal(d.reconciliation.verdict, CREATE.verdicts.insufficient, 'single legacy candidate is NOT auto-adopted')
      assert.equal(d.reconciliation.candidateCount, 1)
      assert.deepEqual(d.reconciliation.candidateSessionIds, [candidate.sessionId])
      assert.equal(d.reconciliation.requiresOwnerConfirmation, true)
      assert.equal(d.sideEffectPossible, true)
      assert.equal(d.retryable, false)
      assert.equal(d.safeToRetrySameRequestId, true)
      assert.equal(d.queryOnly, true)
      assert.equal(d.nativeCreateAttempted, false)
      assert.equal(controller.counters.create, 0, 'legacy replay NEVER calls native create')
      assert.equal(controller.sessions.size, 7, 'no new session created')
      assert.equal(createRecord(dataDir, rid).state, 'uncertain')
      assert.equal(createRecord(dataDir, rid).sessionId, null)
      assertNoAutoSend(controller)
      assert.equal(controller.session(candidate.sessionId).title, requestedTitle, 'candidate title untouched')
      assert.equal(controller.session(candidate.sessionId).running, false)

      // 2) Legacy replay again: same uncertainty, still no create.
      const again = await createCall(bridge, payload)
      assert.equal(again.status, 409, again.text)
      assert.equal(controller.counters.create, 0)
      assert.equal(createRecord(dataDir, rid).state, 'uncertain')

      // 3) Wrong confirmations must be rejected without adoption/create/send.
      const wrongCases = [
        { id: subagent.sessionId, reasons: [CREATE.reasons.confirmedNotOrdinary] },
        { id: archivedSession.sessionId, reasons: [CREATE.reasons.confirmedArchived] },
        { id: deniedId, reasons: [CREATE.reasons.confirmedDenied] },
        { id: oldSession.sessionId, reasons: [CREATE.reasons.confirmedCreatedAtOut, CREATE.reasons.confirmedPreExisting] },
        { id: wrongCwdSession.sessionId, reasons: [CREATE.reasons.confirmedCwdMismatch] },
      ]
      for (const item of wrongCases) {
        const reject = await createCall(bridge, { ...payload, confirmedSessionId: item.id })
        assert.equal(reject.status, 409, `wrong confirmedSessionId ${item.id} must be rejected: ${reject.text}`)
        assert.equal(reject.json.error.code, CREATE.codes.idConflict, `wrong confirmation ${item.id} code`)
        const rd = reject.json.error.details
        assert.ok(item.reasons.includes(rd.reason), `confirmed ${item.id} reason=${rd.reason} expected one of ${item.reasons.join('|')}`)
        assert.equal(rd.state, 'uncertain')
        assert.equal(rd.reconciliation.verdict, CREATE.verdicts.idConflict)
        assert.equal(rd.nativeCreateAttempted, false)
        assert.equal(rd.sideEffectPossible, true)
        assert.equal(rd.retryable, false)
        assert.equal(rd.safeToRetrySameRequestId, false)
        assert.equal(rd.ownerConfirmationAllowed, true)
        assert.equal(controller.counters.create, 0, 'wrong confirmation never creates')
        assert.equal(createRecord(dataDir, rid).state, 'uncertain', `wrong confirmation ${item.id} must not mutate the record to created`)
        assert.equal(createRecord(dataDir, rid).sessionId, null)
        assertNoAutoSend(controller)
      }
      // Unknown confirmed id: CREATE_UNCERTAIN not_found (nothing to adopt), no create.
      const missingConfirm = await createCall(bridge, { ...payload, confirmedSessionId: 'session-c8-missing-9999' })
      assert.equal(missingConfirm.status, 409, missingConfirm.text)
      assert.equal(missingConfirm.json.error.code, CREATE.codes.uncertain)
      assert.equal(missingConfirm.json.error.details.reconciliation.verdict, CREATE.verdicts.notFound)
      assert.ok([CREATE.reasons.confirmedNotFound, CREATE.reasons.confirmedUnverified].includes(missingConfirm.json.error.details.reason))
      assert.equal(controller.counters.create, 0)
      assert.equal(createRecord(dataDir, rid).state, 'uncertain')
      // Out-of-root confirmation: cwd differs from record cwd, so it is rejected (cwd mismatch) and never adopted.
      const outConfirm = await createCall(bridge, { ...payload, confirmedSessionId: outOfRootSession.sessionId })
      assert.equal(outConfirm.status, 409, outConfirm.text)
      assert.ok([CREATE.codes.idConflict, CREATE.codes.uncertain].includes(outConfirm.json.error.code))
      assert.equal(controller.counters.create, 0)
      assert.equal(createRecord(dataDir, rid).state, 'uncertain')

      // 4) Correct owner confirmation: exact native id verified strongly => owner_confirmed, no create/send.
      const confirm = await createCall(bridge, { ...payload, confirmedSessionId: candidate.sessionId })
      assert.equal(confirm.status, 200, `valid owner confirmation must adopt: ${confirm.text}`)
      const c = confirm.json
      assert.equal(c.created, false)
      assert.equal(c.replay, true)
      assert.equal(c.deduplicated, true)
      assert.equal(c.reconciled, true)
      assert.equal(c.reconciliation.verdict, CREATE.verdicts.ownerConfirmed)
      assert.equal(c.reconciliation.confirmedByOwner, true)
      assert.equal(c.reconciliation.requiresOwnerConfirmation, false)
      assert.equal(c.sessionId, candidate.sessionId)
      assert.equal(c.title, requestedTitle)
      assert.equal(controller.counters.create, 0, 'owner confirmation never creates')
      const recAfter = createRecord(dataDir, rid)
      assert.equal(recAfter.state, 'created')
      assert.equal(recAfter.sessionId, candidate.sessionId)
      assert.equal(recAfter.reconciliation.verdict, CREATE.verdicts.ownerConfirmed)
      assert.equal(recAfter.reconciliation.confirmedByOwner, true)
      assert.equal(controller.session(candidate.sessionId).running, false, 'owner-confirmed session is never auto-sent')
      assertNoAutoSend(controller)
      for (const untouched of [oldSession, subagent, archivedSession, deniedSession, wrongCwdSession, outOfRootSession]) {
        assert.equal(controller.session(untouched.sessionId).running, false)
        assert.equal(controller.session(untouched.sessionId).title, untouched.title)
      }
      assert.equal(controller.archived.includes(archivedSession.sessionId), true, 'archive set unchanged')
      // Replay after adoption: dedup, no create, no further rename.
      const renameBefore = controller.counters.rename
      const replay = await createCall(bridge, payload)
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.created, false)
      assert.equal(replay.json.sessionId, candidate.sessionId)
      assert.equal(controller.counters.create, 0)
      assert.equal(controller.counters.rename, renameBefore, 'title already matches: replay does not rename')
      assertNoAutoSend(controller)
      return 'legacy => insufficient + 1 candidate (no adopt/create); 5 wrong confirms rejected (not ordinary/archived/denied/createdAt/cwd), missing => uncertain; valid confirm => owner_confirmed, 0 creates/0 sends'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C9 — model selection is a separate phase: failure/timeout/readback mismatch
  // => 200 created + modelPhase/warnings + distinct timestamps; replay retries
  // model at most once; one model/selection event; never a second create.
  // -------------------------------------------------------------------------
  await runTest('C9 model phase after commit: select throw/timeout/readback-mismatch => 200 created:true + modelPhase/warnings, modelSelectionStartedAt>=createCommittedAt; replay retries model once then applied, one model/selection event, 1 create, 0 sends', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c9', controller, config: { createTimeoutMs: 1500, modelSelectTimeoutMs: 350 } })
    try {
      const dataDir = bridgeDataDir('c9')
      const work = workDir('c9', 'project')
      const cases = [
        { key: 'throw', fault: 'throw', rid: 'create-c9-modelfail-0001', warning: CREATE.warnings.modelFailed, phase: 'failed' },
        { key: 'timeout', fault: 'timeout', rid: 'create-c9-modeltimeout-0002', warning: CREATE.warnings.modelTimeout, phase: 'failed' },
        { key: 'noop', fault: 'noop', rid: 'create-c9-modelunverified-0003', warning: CREATE.warnings.modelUnverified, phase: 'uncertain' },
      ]
      const model = { provider: 'mock-alpha', model: 'alpha-fast' }
      let expectedCreates = 0
      for (const item of cases) {
        expectedCreates += 1
        const title = `C9 ${item.key} title`
        const selectBefore = controller.counters.select
        controller.setSelectFault(item.fault, { times: 1 })
        const res = await createCall(bridge, { requestId: item.rid, cwd: work, sessionTitle: title, model })
        assert.equal(res.status, 200, `model ${item.key} after commit must still be 200 created:true: ${res.text}`)
        const body = res.json
        assert.equal(body.created, true, `model ${item.key} must not lose the created session`)
        assert.equal(body.replay, false)
        assert.match(body.sessionId, SESSION_ID_RE)
        assert.equal(body.title, title, 'title enrichment succeeds independent of model phase')
        assert.equal(body.titlePhase, 'applied')
        assert.equal(body.createPhase, 'committed')
        assert.equal(controller.counters.create, expectedCreates, `model ${item.key} never retries create`)
        assert.ok(['failed', 'uncertain'].includes(body.modelPhase), `${item.key} modelPhase=${body.modelPhase}`)
        if (item.fault === 'timeout') assert.ok([CREATE.warnings.modelTimeout, CREATE.warnings.modelFailed].includes(body.warnings[0]), `timeout warnings=${JSON.stringify(body.warnings)}`)
        else assert.ok(body.warnings.includes(item.warning), `${item.key} warnings=${JSON.stringify(body.warnings)}`)
        assert.equal(controller.counters.select - selectBefore, 1, `${item.key}: exactly one selection attempt before replay`)

        const rec = createRecord(dataDir, item.rid)
        assert.equal(rec.state, 'created', `${item.key}: state stays created despite model failure`)
        assert.equal(rec.sessionId, body.sessionId)
        assert.equal(rec.intendedSessionId, body.sessionId)
        assert.equal(rec.createPhase, 'committed')
        assert.ok(['failed', 'uncertain'].includes(rec.modelPhase), `${item.key}: record modelPhase=${rec.modelPhase}`)
        assert.equal(rec.modelErrorCode !== null && rec.modelErrorCode !== undefined, true, `${item.key}: modelErrorCode recorded`)
        assertStatusLike(rec.nativeCreateStartedAt, 'nativeCreateStartedAt')
        assertStatusLike(rec.createCommittedAt, 'createCommittedAt')
        assertStatusLike(rec.modelSelectionStartedAt, 'modelSelectionStartedAt')
        assertStatusLike(rec.modelSelectionSettledAt, 'modelSelectionSettledAt')
        const tCreate = Date.parse(rec.createCommittedAt)
        const tModelStart = Date.parse(rec.modelSelectionStartedAt)
        const tModelSettled = Date.parse(rec.modelSelectionSettledAt)
        assert.ok(tModelStart >= tCreate, `${item.key}: modelSelectionStartedAt must be after createCommittedAt (separate phase)`)
        assert.ok(tModelSettled >= tModelStart, `${item.key}: modelSelectionSettledAt >= modelSelectionStartedAt`)
        assert.ok(Date.parse(rec.nativeCreateStartedAt) <= tCreate)
        assertNoAutoSend(controller)

        // Replay: completes model phase idempotently; at most one retry; one model/selection event; no create.
        const replay = await createCall(bridge, { requestId: item.rid, cwd: work, sessionTitle: title, model })
        assert.equal(replay.status, 200, replay.text)
        assert.equal(replay.json.created, false)
        assert.equal(replay.json.replay, true)
        assert.equal(replay.json.sessionId, body.sessionId)
        assert.equal(replay.json.modelPhase, 'applied')
        assert.deepEqual(replay.json.warnings, [])
        assert.equal(controller.counters.create, expectedCreates, `${item.key}: replay never creates`)
        assert.equal(controller.counters.select - selectBefore, item.fault === 'noop' ? 2 : 2, `${item.key}: exactly one model retry on replay`)
        const selectionEvents = controller.eventsFor(body.sessionId).filter((event) => event.type === 'model/selection')
        assert.equal(selectionEvents.length, 1, `${item.key}: exactly one model/selection event`)
        assert.equal(selectionEvents[0].data.provider, 'mock-alpha')
        assert.equal(selectionEvents[0].data.model, 'alpha-fast')
        const recAfter = createRecord(dataDir, item.rid)
        assert.equal(recAfter.modelPhase, 'applied')
        assert.equal(recAfter.modelErrorCode, null)
        // Replay again: readback matches => no further select, no create.
        const replay2 = await createCall(bridge, { requestId: item.rid, cwd: work, sessionTitle: title, model })
        assert.equal(replay2.status, 200, replay2.text)
        assert.equal(replay2.json.created, false)
        assert.equal(controller.counters.select - selectBefore, 2, `${item.key}: no further model retry once applied`)
        assert.equal(controller.counters.create, expectedCreates)
        assertNoAutoSend(controller)
      }
      assert.equal(controller.counters.create, 3, 'exactly one create per request across throw/timeout/readback cases')
      return 'throw/timeout/readback-mismatch => 200 created:true + modelPhase/warnings; model timestamps after commit; replay retried model once => applied, 1 event; 1 create each; 0 prompts'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C10 — title phase failure + normalized title; replay completes/skips.
  // -------------------------------------------------------------------------
  await runTest('C10 title phase: rename failure => 200 created + titlePhase failed/TITLE_APPLY_FAILED (session kept); replay renames once => applied; normalized native title hash distinguishes requested vs effective; replay skips when applied', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c10', controller, config: { createTimeoutMs: 1000, modelSelectTimeoutMs: 500 } })
    try {
      const dataDir = bridgeDataDir('c10')
      const work = workDir('c10', 'project')
      const rid = 'create-c10-titlefail-0001'
      const title = 'C10 Requested Title'
      controller.setRenameFault('throw', { times: 1 })
      const res = await createCall(bridge, { requestId: rid, cwd: work, sessionTitle: title })
      assert.equal(res.status, 200, `title failure after commit must stay 200 created:true: ${res.text}`)
      const body = res.json
      assert.equal(body.created, true)
      assert.match(body.sessionId, SESSION_ID_RE)
      assert.equal(body.createPhase, 'committed')
      assert.equal(body.titlePhase, 'failed')
      assert.ok(body.warnings.includes(CREATE.warnings.titleFailed), `warnings=${JSON.stringify(body.warnings)}`)
      assert.notEqual(body.title, title, 'failed rename leaves the native default title')
      assert.equal(controller.counters.create, 1, 'title failure never retries create')
      assert.equal(controller.counters.rename, 1)
      const rec = createRecord(dataDir, rid)
      assert.equal(rec.state, 'created')
      assert.equal(rec.titlePhase, 'failed')
      assert.equal(rec.titleHash, sha256(title), 'requested title hash retained')
      assert.notEqual(rec.effectiveTitleHash, sha256(title), 'effective title hash is not the requested one after failed rename')
      assert.equal(typeof rec.titleErrorCode === 'string' && rec.titleErrorCode.length > 0, true, 'titleErrorCode recorded')
      assertNoRawTitle(dataDir, title, 'C10 failed title')
      assertNoAutoSend(controller)

      // Replay: completes the title phase without creating again.
      const replay = await createCall(bridge, { requestId: rid, cwd: work, sessionTitle: title })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.created, false)
      assert.equal(replay.json.replay, true)
      assert.equal(replay.json.titlePhase, 'applied')
      assert.deepEqual(replay.json.warnings, [])
      assert.equal(replay.json.title, title)
      assert.equal(controller.counters.rename, 2, 'exactly one title retry on replay')
      assert.equal(controller.counters.create, 1)
      const recAfter = createRecord(dataDir, rid)
      assert.equal(recAfter.titlePhase, 'applied')
      assert.equal(recAfter.effectiveTitleHash, sha256(title))
      assertStatusLike(recAfter.titleAppliedAt, 'titleAppliedAt')
      assert.ok(Date.parse(recAfter.titleAppliedAt) >= Date.parse(recAfter.createCommittedAt))
      // Replay again: title hash matches => skip.
      const replay2 = await createCall(bridge, { requestId: rid, cwd: work, sessionTitle: title })
      assert.equal(replay2.status, 200, replay2.text)
      assert.equal(replay2.json.titlePhase, 'applied')
      assert.equal(controller.counters.rename, 2, 'already-applied title is not renamed again')
      assertNoAutoSend(controller)

      // Normalized native title: requested vs effective hash are distinct; response title is the accepted one.
      const rid2 = 'create-c10-normalize-0002'
      const requested = 'Original C10 Title'
      const effective = 'Normalized C10 Title'
      controller.setRenameFault('normalize', { effectiveTitle: effective, times: 1 })
      const norm = await createCall(bridge, { requestId: rid2, cwd: work, sessionTitle: requested })
      assert.equal(norm.status, 200, norm.text)
      assert.equal(norm.json.created, true)
      assert.equal(norm.json.titlePhase, 'applied')
      assert.equal(norm.json.title, effective, 'native accepted/normalized title is authoritative')
      assert.equal(norm.json.warnings.includes(CREATE.warnings.titleFailed), false)
      const recNorm = createRecord(dataDir, rid2)
      assert.equal(recNorm.titleHash, sha256(requested), 'titleHash is the requested trimmed title')
      assert.equal(recNorm.effectiveTitleHash, sha256(effective), 'effectiveTitleHash is the native accepted title')
      assert.equal(controller.session(norm.json.sessionId).title, effective)
      assertNoRawTitle(dataDir, requested, 'C10 normalized requested title')
      assertNoRawTitle(dataDir, effective, 'C10 normalized effective title')
      assertNoAutoSend(controller)
      return 'rename fail => 200 created + titlePhase failed/TITLE_APPLY_FAILED; replay renames once => applied; replay skips; normalized title distinct hashes; 0 prompts'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C11 — workspace registration failure after cwd create: 200 created +
  // workspacePhase/warning; replay completes workspace create/attach.
  // -------------------------------------------------------------------------
  await runTest('C11 workspace phase after cwd create: registry.create failure => 200 created + workspacePhase failed/WORKSPACE_CREATE_FAILED; replay creates+attaches workspace once, no second session; title kept; no auto-send', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c11', controller, config: { createTimeoutMs: 1000, modelSelectTimeoutMs: 500, allowWorkspaceCreation: true } })
    try {
      const dataDir = bridgeDataDir('c11')
      // createWorkspace=true requires the parent directory to already exist inside the allowed root.
      mkdirSync(join(TMP_ROOT, 'c11', 'work'), { recursive: true })
      const newDir = join(TMP_ROOT, 'c11', 'work', 'brand-new-project')
      rmSync(newDir, { recursive: true, force: true })
      const rid = 'create-c11-wsfail-0001'
      const title = 'C11 Workspace Title'
      controller.failWorkspaceCreate('throw', { times: 1 })
      const res = await createCall(bridge, { requestId: rid, cwd: newDir, sessionTitle: title, createWorkspace: true })
      assert.equal(res.status, 200, `workspace failure after commit must stay 200 created:true: ${res.text}`)
      const body = res.json
      assert.equal(body.created, true)
      assert.match(body.sessionId, SESSION_ID_RE)
      assert.equal(body.createPhase, 'committed')
      assert.equal(body.titlePhase, 'applied', 'title enrichment still runs when workspace registration failed')
      assert.equal(body.title, title)
      assert.ok(['failed', 'uncertain'].includes(body.workspacePhase), `workspacePhase=${body.workspacePhase}`)
      assert.ok(body.warnings.includes(CREATE.warnings.workspaceCreateFailed), `warnings=${JSON.stringify(body.warnings)}`)
      assert.equal(controller.counters.create, 1, 'workspace failure never retries create')
      assert.equal(controller.counters.workspaceCreate, 1)
      assert.equal(controller.calls.workspaceCreate.filter((call) => call.path.toLowerCase() === newDir.toLowerCase()).length, 1)
      const rec = createRecord(dataDir, rid)
      assert.equal(rec.state, 'created')
      assert.equal(rec.sessionId, body.sessionId)
      assert.ok(['failed', 'uncertain'].includes(rec.workspacePhase))
      assert.equal(typeof rec.workspaceErrorCode === 'string' && rec.workspaceErrorCode.length > 0, true)
      assertNoAutoSend(controller)

      // Replay: idempotent workspace create + attach; no second session; title not renamed again.
      const replay = await createCall(bridge, { requestId: rid, cwd: newDir, sessionTitle: title, createWorkspace: true })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.created, false)
      assert.equal(replay.json.replay, true)
      assert.equal(replay.json.sessionId, body.sessionId)
      assert.equal(replay.json.workspacePhase, 'attached')
      assert.deepEqual(replay.json.warnings, [])
      assert.equal(typeof replay.json.workspaceId, 'string')
      const workspace = controller.workspaceRegistry.get(replay.json.workspaceId)
      assert.ok(workspace !== undefined, 'workspace registered on replay')
      assert.equal(workspace.sessionIds.includes(body.sessionId), true, 'created session attached on replay')
      assert.equal(controller.counters.create, 1, 'replay never creates a second session')
      assert.equal(controller.counters.rename, 1, 'title already applied; replay skips rename')
      assertNoAutoSend(controller)
      return 'workspace create fail => 200 created + title applied + WORKSPACE_CREATE_FAILED; replay registers+attaches, 1 create/1 rename, 0 prompts'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C12 — native returns a different sessionId than the intended one:
  // actual returned id committed (native_id_mismatch), no retry, no intended
  // session, enrichment on the actual id.
  // -------------------------------------------------------------------------
  await runTest('C12 native returns different sessionId: actual returned id is committed (native_id_mismatch, reconciled:false), no create retry, intended id never created, title applied to actual; replay dedups, 1 create', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c12', controller, config: { createTimeoutMs: 1000, modelSelectTimeoutMs: 500 } })
    try {
      const dataDir = bridgeDataDir('c12')
      const work = workDir('c12', 'project')
      const rid = 'create-c12-differentid-0001'
      const title = 'C12 Different Id Title'
      const actualId = 'session-c12-actual-returned-0001'
      controller.setCreateFault('different_id', { actualSessionId: actualId })
      const res = await createCall(bridge, { requestId: rid, cwd: work, sessionTitle: title })
      assert.equal(res.status, 200, `native returning a different id is still a committed create: ${res.text}`)
      const body = res.json
      assert.equal(body.created, true)
      assert.equal(body.reconciled, false, 'native_id_mismatch is not a reconciled/attested exact-id recovery')
      assert.equal(body.sessionId, actualId, 'actual returned native id is committed')
      assert.equal(body.createPhase, 'committed')
      assert.equal(body.titlePhase, 'applied')
      assert.equal(body.title, title)
      assert.equal(controller.session(actualId).title, title, 'enrichment targets the actual returned session')
      assert.equal(controller.counters.create, 1, 'native_id_mismatch is never retried')
      assert.equal(controller.sessions.has(actualId), true)
      assert.equal(controller.sessions.size, 1, 'intended id session was never created')
      const rec = createRecord(dataDir, rid)
      assert.equal(rec.state, 'created')
      assert.equal(rec.sessionId, actualId)
      assert.match(rec.intendedSessionId, SESSION_ID_RE)
      assert.notEqual(rec.intendedSessionId, actualId, 'intended id kept for audit/evidence, actual id committed')
      assert.equal(rec.reconciliation.verdict, CREATE.verdicts.nativeIdMismatch)
      assertNoAutoSend(controller)

      // Replay: dedup on the actual id; no create; no intended-id session appears.
      const replay = await createCall(bridge, { requestId: rid, cwd: work, sessionTitle: title })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.created, false)
      assert.equal(replay.json.replay, true)
      assert.equal(replay.json.sessionId, actualId)
      assert.equal(controller.counters.create, 1)
      assert.equal(controller.sessions.size, 1)
      assertNoAutoSend(controller)
      return 'different returned id => actual id committed, verdict native_id_mismatch, reconciled:false, 1 create, intended id never created; replay dedups'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C13 — malicious/invalid inputs, auth boundary, title-injection: rejected
  // before native create/store; title never treated as an id.
  // -------------------------------------------------------------------------
  await runTest('C13 malicious/invalid inputs + auth: outside-root/traversal/sensitive cwd, control-char/oversize title, bad requestId, bad targets, invalid/unexpected confirmedSessionId => 4xx before create; bad token => 401; title injection never becomes sessionId; only the valid request creates', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c13', controller, config: { createTimeoutMs: 800, modelSelectTimeoutMs: 500 } })
    try {
      const dataDir = bridgeDataDir('c13')
      const work = workDir('c13', 'project')
      const outside = makeOutsideDir('dsh-create-c13-outside-')
      let createCallsBefore = 0
      const expectRejected = async (payload, label, { statuses = [400, 403], codes = null, token = null } = {}) => {
        const res = token === null
          ? await createCall(bridge, payload)
          : await httpPost({ port: bridge.endpoint.port, token, action: 'create', payload, timeoutMs: 8000 })
        assert.ok(statuses.includes(res.status), `${label}: expected status ${statuses.join('/')} got ${res.status}: ${res.text}`)
        assert.ok(res.error !== undefined, `${label}: error body expected`)
        assert.ok(!res.text.includes('INTERNAL'), `${label}: no raw 500`)
        if (codes !== null) assert.ok(codes.includes(res.error.code), `${label}: code=${res.error.code} expected ${codes.join('|')}`)
        assert.equal(controller.counters.create, createCallsBefore, `${label}: must not reach native create`)
        return res
      }
      // cwd outside allowed roots / traversal / invalid forms.
      await expectRejected({ requestId: 'create-c13-outside-0001', cwd: outside }, 'outside-root cwd', { statuses: [403], codes: ['WORKSPACE_NOT_AUTHORIZED'] })
      await expectRejected({ requestId: 'create-c13-traversal-0002', cwd: join(TMP_ROOT, '..', '..', 'Windows') }, 'traversal cwd', { statuses: [400, 403] })
      await expectRejected({ requestId: 'create-c13-relative-0003', cwd: 'relative/work' }, 'relative cwd', { statuses: [400] })
      await expectRejected({ requestId: 'create-c13-badcwd-0004', cwd: `${work}\u0001bad` }, 'control-char cwd', { statuses: [400] })
      // title / requestId / target shape.
      await expectRejected({ requestId: 'create-c13-badtitle-0005', cwd: work, sessionTitle: 'line1\nline2' }, 'control-char title', { statuses: [400], codes: ['TITLE_INVALID'] })
      await expectRejected({ requestId: 'create-c13-bigtitle-0006', cwd: work, sessionTitle: 'x'.repeat(201) }, 'oversize title', { statuses: [400], codes: ['TITLE_INVALID'] })
      await expectRejected({ requestId: 'short', cwd: work }, 'bad requestId', { statuses: [400], codes: ['BAD_REQUEST_ID'] })
      await expectRejected({ requestId: 'create-c13-notarget-0007' }, 'missing target', { statuses: [400], codes: ['CREATE_TARGET_REQUIRED'] })
      await expectRejected({ requestId: 'create-c13-bothtargets-0008', cwd: work, workspaceId: 'workspace-x' }, 'both targets', { statuses: [400], codes: ['CREATE_TARGET_REQUIRED'] })
      // confirmedSessionId shape validation on a fresh request (no record): 400 invalid, then 400 unexpected for a well-formed id.
      for (const bad of ['../evil', 'a/b', '..', 'has space', 'session/../x', 'x'.repeat(201), '\u0001bad']) {
        const res = await expectRejected({ requestId: 'create-c13-confirm-bad-0009', cwd: work, confirmedSessionId: bad }, `confirmedSessionId ${JSON.stringify(bad)}`, { statuses: [400], codes: [CREATE.codes.confirmedInvalid] })
        assert.equal(res.error.details.requestId, 'create-c13-confirm-bad-0009')
        assert.equal(res.error.details.field, 'confirmedSessionId')
      }
      // Valid-shaped synthetic id (not a literal session UUID) on a fresh create => unexpected.
      const unexpected = await expectRejected({ requestId: 'create-c13-confirm-new-0010', cwd: work, confirmedSessionId: 'session-synthetic-confirm-0001' }, 'confirmedSessionId on fresh create', { statuses: [400], codes: [CREATE.codes.confirmedUnexpected] })
      assert.equal(unexpected.error.details.requestId, 'create-c13-confirm-new-0010')
      // Auth boundary: invalid bearer token => 401, before any native work.
      await expectRejected({ requestId: 'create-c13-badtoken-0011', cwd: work }, 'bad token', { statuses: [401], token: '0'.repeat(64) })
      assert.equal(createRecord(dataDir, 'create-c13-outside-0001'), null)
      assert.equal(createRecord(dataDir, 'create-c13-traversal-0002'), null)
      assertNoAutoSend(controller)

      // Title that mimics a session id (synthetic, non-UUID pattern): accepted as a title only (hashed), never used as an id.
      const injectionTitle = 'session-synthetic-title-0001'
      createCallsBefore = 0
      const injected = await createCall(bridge, { requestId: 'create-c13-inject-0012', cwd: work, sessionTitle: injectionTitle })
      assert.equal(injected.status, 200, injected.text)
      assert.equal(injected.json.created, true)
      assert.match(injected.json.sessionId, SESSION_ID_RE)
      assert.notEqual(injected.json.sessionId, injectionTitle, 'title string must never become the session id')
      assert.equal(injected.json.title, injectionTitle)
      assert.equal(controller.counters.create, 1, 'only the single valid create reached native')
      assert.equal(controller.calls.create[0].sessionId, injected.json.sessionId)
      assertNoRawTitle(dataDir, injectionTitle, 'C13 injection title')
      assert.equal(createRecord(dataDir, 'create-c13-inject-0012').titleHash, sha256(injectionTitle))
      assertNoAutoSend(controller)
      return 'outside/traversal/relative/control-char cwd, bad title/requestId/targets, 7 invalid + 1 unexpected confirmedSessionId, bad token => 4xx before create; title injection hashed only; 1 valid create; 0 prompts'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C14 — same-ID payload conflict, cross-store owner conflict, replay storm.
  // -------------------------------------------------------------------------
  await runTest('C14 conflicts/idempotency: same requestId different payload => 409 CREATE_REQUEST_ID_CONFLICT; cross-store owner (send requestId) => 409 REQUEST_ID_CONFLICT; 6x replay => 1 create/1 rename; no auto-send', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c14', controller, config: { createTimeoutMs: 1000, modelSelectTimeoutMs: 500 } })
    try {
      const work = workDir('c14', 'project')
      const rid = 'create-c14-idem-0001'
      const payload = { requestId: rid, cwd: work, sessionTitle: 'C14 Idempotent Title' }
      const first = await createCall(bridge, payload)
      assert.equal(first.status, 200, first.text)
      assert.equal(first.json.created, true)
      const sessionId = first.json.sessionId

      // Same ID, different payload => conflict, no create/rename.
      const conflict = await createCall(bridge, { requestId: rid, cwd: work, sessionTitle: 'C14 Different Title' })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, CREATE.codes.requestConflict)
      assert.equal(controller.counters.create, 1)
      assert.equal(controller.counters.rename, 1)
      assert.equal(controller.session(sessionId).title, 'C14 Idempotent Title')

      // Replay storm: same payload six times => created:false/replay:true; one create/one rename; one session.
      for (let i = 0; i < 6; i += 1) {
        const replay = await createCall(bridge, payload)
        assert.equal(replay.status, 200, replay.text)
        assert.equal(replay.json.created, false)
        assert.equal(replay.json.replay, true)
        assert.equal(replay.json.deduplicated, true)
        assert.equal(replay.json.sessionId, sessionId)
        assert.equal(replay.json.title, 'C14 Idempotent Title')
      }
      assert.equal(controller.counters.create, 1)
      assert.equal(controller.counters.rename, 1)
      assert.equal(controller.sessions.size, 1)
      assert.equal(controller.calls.prompt.length, 0)
      assert.equal(createRecord(bridgeDataDir('c14'), rid).state, 'created')
      assertNoAutoSend(controller)
    } finally {
      await bridge.dispose()
    }

    // Cross-store owner conflict: a requestId already owned by a send record cannot be reused for create.
    const controllerB = createCreateFake()
    const bridgeB = await boot({ slug: 'c14b', controller: controllerB, config: { createTimeoutMs: 800, modelSelectTimeoutMs: 500 } })
    try {
      const work = workDir('c14b', 'project')
      const session = controllerB.addSession({ id: 'session-c14b-existing-0001', cwd: work, title: 'C14B Existing' })
      const sendId = 'task-c14b-send-0001'
      const sendRes = await bridgeB.call('send', { target: session.sessionId, requestId: sendId, text: 'existing send owner', waitSeconds: 0 })
      assert.equal(sendRes.status, 200, `baseline send for cross-store owner test: ${sendRes.text}`)
      assert.equal(controllerB.counters.prompt, 1, 'explicit send prompt (test setup only)')
      const cross = await createCall(bridgeB, { requestId: sendId, cwd: work, sessionTitle: 'C14B Cross Owner' })
      assert.equal(cross.status, 409, cross.text)
      assert.equal(cross.json.error.code, CREATE.codes.requestIdConflict)
      assert.equal(controllerB.counters.create, 0, 'cross-store owner conflict never calls native create')
      assert.equal(controllerB.sessions.size, 1)
      assert.equal(createRecord(bridgeDataDir('c14b'), sendId), null, 'create store untouched for a requestId owned by send')
      // A fresh requestId still works and never auto-sends either.
      const fresh = await createCall(bridgeB, { requestId: 'create-c14b-fresh-0002', cwd: work, sessionTitle: 'C14B Fresh' })
      assert.equal(fresh.status, 200, fresh.text)
      assert.equal(fresh.json.created, true)
      assert.equal(controllerB.counters.prompt, 1, 'create never prompts (only the explicit setup send did)')
      return 'same-ID different payload => CREATE_REQUEST_ID_CONFLICT; 6 replays => 1 create/1 rename; cross-store send owner => REQUEST_ID_CONFLICT, 0 creates; create never prompts'
    } finally {
      await bridgeB.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C15 — crafted pending record + pre-existing / mismatched intended id:
  // CREATE_ID_CONFLICT (id_conflict), no adopt/rename/attach/model/send.
  // -------------------------------------------------------------------------
  await runTest('C15 intended-id conflicts (crafted pending records): intended id already in baseline => 409 CREATE_ID_CONFLICT INTENDED_ID_PRE_EXISTING; intended id exists with different cwd => INTENDED_ID_CWD_MISMATCH; no adopt/rename/create/send', async () => {
    const controller = createCreateFake()
    const dataDir = bridgeDataDir('c15')
    const work = workDir('c15', 'project')
    const other = otherDir('c15', 'other')
    const now = Date.now()
    const existing = controller.addSession({ id: 'session-c15-existing-0001', cwd: work, title: 'Existing C15', createdAt: now - 5000 })
    const otherCwd = controller.addSession({ id: 'session-c15-othercwd-0001', cwd: other, title: 'Other Cwd C15', createdAt: now - 5000 })
    const payload1 = { requestId: 'create-c15-pending-0001', cwd: work, sessionTitle: 'C15 Title One' }
    const payload2 = { requestId: 'create-c15-pending-0002', cwd: work, sessionTitle: 'C15 Title Two' }
    const pending = (requestId, payload, intendedSessionId, baseline) => ({
      requestId,
      payloadHash: createPayloadHash({ cwd: payload.cwd, sessionTitle: payload.sessionTitle }),
      state: 'pending_create',
      sessionId: null,
      intendedSessionId,
      nativeCreateAttempts: 1,
      nativeCreateStartedAt: iso(now - 1000),
      nativeCreateLastStartedAt: iso(now - 1000),
      createPhase: 'native_started',
      baseline,
      cwd: work,
      workspaceId: null,
      agentPreset: null,
      modelRequested: null,
      modelResolved: null,
      modelDefaultSource: null,
      titleHash: sha256(payload.sessionTitle),
      errorCode: null,
      createdAt: iso(now - 1500),
      updatedAt: iso(now - 1000),
      settledAt: null,
    })
    writeCreateStore(dataDir, {
      [payload1.requestId]: pending(payload1.requestId, payload1, existing.sessionId, {
        capturedAt: iso(now - 1500), ok: true, listCount: 1, cwd: work,
        cwdSessionIds: [existing.sessionId], cwdOverflow: false, cwdTitleMatchIds: [],
        workspaceId: null, workspaceSessionIds: [], intendedSessionIdPresent: true,
      }),
      [payload2.requestId]: pending(payload2.requestId, payload2, otherCwd.sessionId, {
        capturedAt: iso(now - 1500), ok: true, listCount: 1, cwd: work,
        cwdSessionIds: [existing.sessionId], cwdOverflow: false, cwdTitleMatchIds: [],
        workspaceId: null, workspaceSessionIds: [], intendedSessionIdPresent: false,
      }),
    })
    const bridge = await boot({ slug: 'c15', controller, config: { createTimeoutMs: 800, modelSelectTimeoutMs: 500 } })
    try {
      // Case 1: intended id pre-existed the baseline => pre-existing conflict, never adopt.
      const res1 = await createCall(bridge, payload1)
      assert.equal(res1.status, 409, `intended id already in baseline must be a conflict: ${res1.text}`)
      assert.equal(res1.json.error.code, CREATE.codes.idConflict)
      const d1 = res1.json.error.details
      assert.ok([CREATE.reasons.intendedPreExisting, CREATE.reasons.intendedExists].includes(d1.reason), `reason=${d1.reason}`)
      assert.equal(d1.state, 'uncertain')
      assert.equal(d1.reconciliation.verdict, CREATE.verdicts.idConflict)
      assert.equal(d1.intendedSessionId, existing.sessionId)
      assert.equal(d1.sideEffectPossible, true)
      assert.equal(d1.retryable, false)
      assert.equal(d1.safeToRetrySameRequestId, false)
      assert.equal(d1.nativeCreateAttempted, false)
      assert.equal(controller.counters.create, 0, 'never calls create for an existing intended id')
      assert.equal(controller.counters.rename, 0, 'no rename/adopt on id conflict')
      assert.equal(controller.session(existing.sessionId).title, 'Existing C15', 'pre-existing session untouched (no adopt/rename)')
      assert.equal(controller.session(existing.sessionId).events.length, 0)
      const rec1 = createRecord(dataDir, payload1.requestId)
      assert.equal(rec1.state, 'uncertain', 'conflict record must not become created')
      assert.equal(rec1.sessionId, null)
      assert.equal(rec1.reconciliation.verdict, CREATE.verdicts.idConflict)
      assertNoAutoSend(controller)

      // Case 2: intended id exists but its cwd differs from the recorded cwd => cwd mismatch conflict.
      const res2 = await createCall(bridge, payload2)
      assert.equal(res2.status, 409, `intended id with different cwd must be a conflict: ${res2.text}`)
      assert.equal(res2.json.error.code, CREATE.codes.idConflict)
      const d2 = res2.json.error.details
      assert.equal(d2.reason, CREATE.reasons.intendedCwdMismatch)
      assert.equal(d2.state, 'uncertain')
      assert.equal(d2.reconciliation.verdict, CREATE.verdicts.idConflict)
      assert.equal(d2.intendedSessionId, otherCwd.sessionId)
      assert.equal(controller.counters.create, 0)
      assert.equal(controller.counters.rename, 0)
      assert.equal(controller.counters.attach, 0)
      assert.equal(controller.counters.select, 0)
      assert.equal(controller.session(otherCwd.sessionId).title, 'Other Cwd C15', 'other-cwd session untouched')
      assert.equal(controller.session(otherCwd.sessionId).events.length, 0)
      assert.equal(controller.session(otherCwd.sessionId).cwd.toLowerCase(), other.toLowerCase())
      const rec2 = createRecord(dataDir, payload2.requestId)
      assert.equal(rec2.state, 'uncertain')
      assert.equal(rec2.sessionId, null)
      assert.equal(rec2.reconciliation.verdict, CREATE.verdicts.idConflict)
      assertNoAutoSend(controller)
      return 'intended-in-baseline => INTENDED_ID_PRE_EXISTING; intended-with-different-cwd => INTENDED_ID_CWD_MISMATCH; 0 create/rename/attach/select; records stay uncertain; no send'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C16 — status/doctor createReconciliation snapshot, config clamps,
  // corrupt create store fails closed without native create.
  // -------------------------------------------------------------------------
  await runTest('C16 config/status/doctor + corrupt store: createTimeoutMs/modelSelectTimeoutMs defaults+clamps; createReconciliation snapshot in status+doctor; corrupt create-requests.json => 503 CREATE_STORE_UNAVAILABLE, untouched, 0 creates', async () => {
    // Defaults + one created row visible in store counts.
    const controllerA = createCreateFake()
    const bridgeA = await boot({ slug: 'c16a', controller: controllerA })
    try {
      const work = workDir('c16a', 'project')
      const created = await createCall(bridgeA, { requestId: 'create-c16a-normal-0001', cwd: work, sessionTitle: 'C16A Title' })
      assert.equal(created.status, 200, created.text)
      const status = await statusOf(bridgeA)
      const doctor = await doctorOf(bridgeA)
      for (const [label, snapshot] of [['status', status], ['doctor', doctor]]) {
        assert.equal(snapshot.createTimeoutMs, CREATE.defaults.createTimeoutMs, `${label}.createTimeoutMs default`)
        assert.equal(snapshot.modelSelectTimeoutMs, CREATE.defaults.modelSelectTimeoutMs, `${label}.modelSelectTimeoutMs default`)
        const cr = snapshot.createReconciliation
        assert.ok(cr !== null && typeof cr === 'object', `${label}.createReconciliation present`)
        assert.equal(cr.protocol, 1)
        assert.equal(cr.explicitSessionId, true)
        assert.equal(cr.baselineCapture, true)
        assert.equal(cr.legacyEvidence, true)
        assert.equal(cr.ownerConfirmationField, 'confirmedSessionId')
        assert.equal(cr.maxNativeCreateAttempts, 2)
        assert.equal(cr.createTimeoutMs, CREATE.defaults.createTimeoutMs)
        assert.equal(cr.modelSelectTimeoutMs, CREATE.defaults.modelSelectTimeoutMs)
        assert.equal(cr.store.file, CREATE.storeFile)
        assert.equal(cr.store.available, true)
        assert.equal(cr.store.corrupt, false)
        assert.equal(cr.store.count, 1)
        assert.equal(cr.store.created, 1)
        assert.equal(cr.store.pending, 0)
        assert.equal(cr.store.uncertain, 0)
      }
      assert.equal(status.createStoreCorrupt, false)
      assert.ok(!JSON.stringify(status).includes(bridgeA.token), 'status must not leak token')
      assertNoAutoSend(controllerA)
    } finally {
      await bridgeA.dispose()
    }

    // Clamps: low -> 250; high -> 30000.
    for (const [slug, input, expected] of [
      ['c16b', { createTimeoutMs: 1, modelSelectTimeoutMs: 1 }, { createTimeoutMs: 250, modelSelectTimeoutMs: 250 }],
      ['c16c', { createTimeoutMs: 1_000_000, modelSelectTimeoutMs: 1_000_000 }, { createTimeoutMs: 30000, modelSelectTimeoutMs: 30000 }],
    ]) {
      const controller = createCreateFake()
      const bridge = await boot({ slug, controller, config: input })
      try {
        const status = await statusOf(bridge)
        const cr = status.createReconciliation
        assert.equal(status.createTimeoutMs, expected.createTimeoutMs, `${slug} createTimeoutMs clamp`)
        assert.equal(status.modelSelectTimeoutMs, expected.modelSelectTimeoutMs, `${slug} modelSelectTimeoutMs clamp`)
        assert.equal(cr.createTimeoutMs, expected.createTimeoutMs)
        assert.equal(cr.modelSelectTimeoutMs, expected.modelSelectTimeoutMs)
      } finally {
        await bridge.dispose()
      }
    }

    // Corrupt create store: fail closed, no native create, corrupt file untouched, status/doctor readable.
    const controllerD = createCreateFake()
    const dataDirD = bridgeDataDir('c16d')
    mkdirSync(dataDirD, { recursive: true })
    const corruptText = '{"version":1,"requests":{"broken":'
    writeFileSync(join(dataDirD, CREATE.storeFile), corruptText, 'utf8')
    const bridgeD = await boot({ slug: 'c16d', controller: controllerD, dataDir: dataDirD })
    try {
      const status = await statusOf(bridgeD)
      assert.equal(status.createStoreCorrupt, true)
      assert.equal(status.createReconciliation.store.corrupt, true)
      assert.equal(status.createReconciliation.store.available, false)
      const doctor = await doctorOf(bridgeD)
      assert.equal(doctor.stores.createStoreCorrupt, true)
      assert.equal(doctor.createReconciliation.store.corrupt, true)
      const work = workDir('c16d', 'project')
      const failed = await createCall(bridgeD, { requestId: 'create-c16d-corrupt-0001', cwd: work, sessionTitle: 'C16D Title' })
      assert.equal(failed.status, 503, `corrupt create store must fail closed with 503: ${failed.text}`)
      assert.equal(failed.json.error.code, CREATE.codes.storeUnavailable)
      assert.equal(controllerD.counters.create, 0, 'corrupt create store must not call native create')
      assert.equal(controllerD.sessions.size, 0)
      assert.equal(readFileSync(join(dataDirD, CREATE.storeFile), 'utf8'), corruptText, 'corrupt create store must not be overwritten')
      assert.equal((await statusOf(bridgeD)).createStoreCorrupt, true)
      assertNoAutoSend(controllerD)
      return `defaults/clamps ${CREATE.limits.min}..${CREATE.limits.max}; createReconciliation snapshot status+doctor; corrupt store => 503 CREATE_STORE_UNAVAILABLE, 0 creates, file untouched`
    } finally {
      await bridgeD.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C17 — created session disappears/changes cwd before replay: safe
  // CREATE_STATE_MISMATCH, never a second create.
  // -------------------------------------------------------------------------
  await runTest('C17 replay verification: created session removed or cwd changed => 409 CREATE_STATE_MISMATCH (no new create, no adopt, no auto-send)', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c17', controller, config: { createTimeoutMs: 1000, modelSelectTimeoutMs: 500 } })
    try {
      const work = workDir('c17', 'project')
      // Case A: session disappears after commit.
      const ridA = 'create-c17-removed-0001'
      const payloadA = { requestId: ridA, cwd: work, sessionTitle: 'C17 Removed Title' }
      const createdA = await createCall(bridge, payloadA)
      assert.equal(createdA.status, 200, createdA.text)
      const sidA = createdA.json.sessionId
      controller.removeSession(sidA)
      const replayA = await createCall(bridge, payloadA)
      assert.equal(replayA.status, 409, `missing created session must be an explicit state mismatch: ${replayA.text}`)
      assert.equal(replayA.json.error.code, CREATE.codes.stateMismatch)
      assert.equal(controller.counters.create, 1, 'never creates a replacement session on state mismatch')
      assert.equal(controller.sessions.size, 0)

      // Case B: session cwd changed after commit.
      const ridB = 'create-c17-cwdchanged-0001'
      const payloadB = { requestId: ridB, cwd: work, sessionTitle: 'C17 Cwd Changed Title' }
      const createdB = await createCall(bridge, payloadB)
      assert.equal(createdB.status, 200, createdB.text)
      const sidB = createdB.json.sessionId
      const moved = otherDir('c17', 'moved')
      controller.setSessionCwd(sidB, moved)
      const replayB = await createCall(bridge, payloadB)
      assert.equal(replayB.status, 409, `changed cwd must be an explicit state mismatch: ${replayB.text}`)
      assert.equal(replayB.json.error.code, CREATE.codes.stateMismatch)
      assert.equal(controller.counters.create, 2, 'one create per original request; none on mismatch replay')
      assert.equal(controller.sessions.size, 1)
      assert.equal(controller.session(sidB).cwd.toLowerCase(), moved.toLowerCase(), 'moved session is not silently moved back/adopted')
      assertNoAutoSend(controller)
      return 'removed/cwd-changed session => 409 CREATE_STATE_MISMATCH; no replacement create; moved session untouched; 0 prompts'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C18 — no auto-send + unrelated/archived/denied sessions untouched across
  // create, reconcile, replay and owner-confirm flows.
  // -------------------------------------------------------------------------
  await runTest('C18 isolation/no auto-send: bystander, archived and denied sessions keep events/title/cwd/state; created+reconciled sessions get no user/message|turn|request events; prompt/cancel counters stay 0', async () => {
    const controller = createCreateFake()
    const work = workDir('c18', 'project')
    const bystander = controller.addSession({ id: 'session-c18-bystander-0001', cwd: work, title: 'C18 Bystander', createdAt: Date.now() - 8000 })
    const archived = controller.addSession({ id: 'session-c18-archived-0001', cwd: work, title: 'C18 Archived', createdAt: Date.now() - 8000 })
    controller.forceArchive(archived.sessionId)
    const deniedId = 'session-c18-denied-0001'
    const denied = controller.addSession({ id: deniedId, cwd: work, title: 'C18 Denied', createdAt: Date.now() - 8000 })
    const snapshots = new Map([bystander, archived, denied].map((session) => [session.sessionId, {
      events: cloneJson(controller.eventsFor(session.sessionId)),
      title: session.title,
      cwd: session.cwd,
      running: session.running,
      archived: controller.archived.includes(session.sessionId),
    }]))
    const bridge = await boot({ slug: 'c18', controller, config: { createTimeoutMs: 1000, modelSelectTimeoutMs: 500, denySessionIds: [deniedId] } })
    try {
      // Normal create + replay, and a throw-after-create reconcile with a title.
      const normal = await createCall(bridge, { requestId: 'create-c18-normal-0001', cwd: work, sessionTitle: 'C18 New Normal' })
      assert.equal(normal.status, 200, normal.text)
      controller.setCreateFault('throw_after')
      const reconciled = await createCall(bridge, { requestId: 'create-c18-reconciled-0002', cwd: work, sessionTitle: 'C18 New Reconciled' })
      assert.equal(reconciled.status, 200, reconciled.text)
      assert.equal(reconciled.json.reconciled, true)
      const replay = await createCall(bridge, { requestId: 'create-c18-normal-0001', cwd: work, sessionTitle: 'C18 New Normal' })
      assert.equal(replay.status, 200, replay.text)

      // No auto-send/cancel anywhere.
      assertNoAutoSend(controller)

      // New sessions are idle and contain no conversation/turn/request events (only title events, if any).
      for (const id of [normal.json.sessionId, reconciled.json.sessionId]) {
        const session = controller.session(id)
        assert.equal(session.running, false, 'new session is never auto-run')
        const types = controller.eventsFor(id).map((event) => event.type)
        assert.ok(types.every((type) => type === 'session/title'), `created session events must not include conversation/turn events: ${types.join(',')}`)
        assert.equal(types.filter((type) => type === 'user/message').length, 0)
        assert.equal(types.filter((type) => type === 'turn/start').length, 0)
        assert.equal(types.filter((type) => type === 'request/header').length, 0)
      }

      // Existing bystander/archived/denied sessions are untouched.
      for (const session of [bystander, archived, denied]) {
        const before = snapshots.get(session.sessionId)
        assert.deepEqual(controller.eventsFor(session.sessionId), before.events, `${session.sessionId} events untouched`)
        assert.equal(controller.session(session.sessionId).title, before.title, `${session.sessionId} title untouched`)
        assert.equal(controller.session(session.sessionId).cwd, before.cwd, `${session.sessionId} cwd untouched`)
        assert.equal(controller.session(session.sessionId).running, before.running)
        assert.equal(controller.archived.includes(session.sessionId), before.archived, `${session.sessionId} archived state untouched`)
      }
      assert.equal(controller.archived.includes(archived.sessionId), true)
      assert.deepEqual(controller.archived, [archived.sessionId], 'archive set unchanged (only the pre-existing archived session)')
      assert.equal(controller.calls.select.length, 0, 'no model selection for sessions without a requested model')
      assert.equal(controller.calls.rename.length, 2, 'only the two new sessions were renamed')
      assert.equal(controller.calls.prompt.length, 0)
      assert.equal(controller.calls.cancel.length, 0)
      return 'create/reconcile/replay: 0 prompts/cancels; new sessions idle with only session/title events; bystander/archived/denied events/titles/cwd/archive untouched'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C19 — cross-request claim safety (A's claim blocker): A's native create is
  // in flight while B, on the same cwd, commits first at B's explicit id.
  // A must never auto-adopt B's session via baseline_evidence, must not retry
  // create, and must not be able to claim B's session via confirmedSessionId.
  // -------------------------------------------------------------------------
  await runTest('C19 cross-request claim safety: A in flight + B same-cwd commits first => B owns B\'s session; A stays CREATE_UNCERTAIN insufficient (claimed B excluded from candidates, no baseline_evidence adopt, no create retry); A confirm(B) => 409 CONFIRMED_ID_CLAIMED_ELSEWHERE; unresolved-B overlap also blocks confirm; no mis-send/double claim', async () => {
    // ---- C19a: B commits its own session while A's native create is still in flight.
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c19a', controller, config: { createTimeoutMs: 300, modelSelectTimeoutMs: 600 } })
    try {
      const dataDir = bridgeDataDir('c19a')
      const work = workDir('c19a', 'shared')
      const title = 'C19 Shared Concurrent Title'
      const ridA = 'create-c19a-a-0001'
      const ridB = 'create-c19a-b-0002'
      const payloadA = { requestId: ridA, cwd: work, sessionTitle: title }
      const payloadB = { requestId: ridB, cwd: work, sessionTitle: title }
      // A's native create saves: delayed past createTimeoutMs, then fails WITHOUT creating A's intended session.
      controller.setCreateFaultQueue([{ mode: 'delay_throw', delayMs: 550 }])
      const aPromise = createCall(bridge, payloadA)
      await waitFor(() => controller.counters.createInFlight === 1 && controller.calls.create.length === 1, 4000, 'A native create in flight')
      assert.equal(controller.calls.create[0].sessionId !== null, true, 'A native create passes an explicit intended id')

      // B (same cwd, same title) commits first at B's explicit id while A is still in flight.
      const bRes = await createCall(bridge, payloadB)
      assert.equal(bRes.status, 200, `B commits first at B's explicit id: ${bRes.text}`)
      const bBody = bRes.json
      assert.equal(bBody.created, true)
      assert.equal(bBody.reconciled, false)
      assert.equal(bBody.reconciliation, null)
      assert.match(bBody.sessionId, SESSION_ID_RE)
      const bSessionId = bBody.sessionId
      const recB = createRecord(dataDir, ridB)
      assert.equal(recB.state, 'created')
      assert.equal(recB.sessionId, bSessionId)
      assert.equal(recB.intendedSessionId, bSessionId, 'B claims B\'s own intended session id')
      assert.equal(controller.calls.create[1].sessionId, bSessionId, 'second native create is B\'s explicit intended id')
      assert.equal(controller.session(bSessionId).title, title)
      const bEventsBefore = controller.eventsFor(bSessionId).length

      // A times out: A's intended id is absent, B's session exists and is claimed by B's record.
      const aRes = await aPromise
      assert.equal(aRes.status, 409, `A must stay uncertain and never adopt B's session: ${aRes.text}`)
      assert.equal(aRes.json.error.code, CREATE.codes.uncertain)
      const aDetails = aRes.json.error.details
      const aRec = createRecord(dataDir, ridA)
      assert.equal(aRec.state, 'uncertain')
      assert.equal(aRec.sessionId, null, 'A must never be committed to B\'s (or any) session id')
      assert.match(aRec.intendedSessionId, SESSION_ID_RE)
      const aIntended = aRec.intendedSessionId
      assert.notEqual(aIntended, bSessionId, 'A and B have distinct explicit intended ids')
      assert.equal(controller.sessions.has(aIntended), false, 'A\'s intended session does not exist (yet)')
      assert.equal(controller.calls.create[0].sessionId, aIntended, 'first native create is A\'s intended id')

      // A's verdict must NOT be baseline_evidence/exact_id: B's claimed session is excluded from A's candidates.
      const aVerdict = aDetails.reconciliation.verdict
      assert.ok(['insufficient', 'ambiguous'].includes(aVerdict), `A verdict must stay uncertain, got ${aVerdict}`)
      assert.notEqual(aVerdict, CREATE.verdicts.baselineEvidence, 'A must never auto-adopt a session claimed by another create request')
      assert.notEqual(aVerdict, CREATE.verdicts.exactId, 'A\'s own intended id is absent: no exact_id')
      if (aVerdict === CREATE.verdicts.insufficient) {
        assert.equal(aDetails.reconciliation.candidateCount, 0, 'B\'s claimed session must be excluded from A\'s candidates')
        assert.equal(aDetails.reconciliation.requiresOwnerConfirmation, false)
      }
      assert.ok(
        aDetails.reconciliation.candidateSessionIds === undefined || !aDetails.reconciliation.candidateSessionIds.includes(bSessionId),
        'A\'s error must never present B\'s claimed session as an adoptable candidate',
      )
      assert.equal(aDetails.state, 'uncertain')
      assert.equal(aDetails.sessionId, undefined)
      assert.equal(aDetails.nativeCreateAttempts, 1, 'A made only the initial native create attempt')
      assert.equal(aDetails.sideEffectPossible, true)
      assert.equal(aDetails.retryable, false)
      assert.equal(aDetails.queryOnly, true)
      // Cross-request block evidence (another same-cwd create record exists => no absent-proof retry).
      assert.ok(
        aDetails.blockedByOtherCreate === true || aDetails.blockedByOtherUnresolvedCreate === true
        || Number(aDetails.otherSameCwdCreateCount ?? aDetails.otherUnresolvedCreateCount ?? 0) >= 1,
        `A details must report the other same-cwd create block: ${JSON.stringify({ blockedByOtherCreate: aDetails.blockedByOtherCreate, blockedByOtherUnresolvedCreate: aDetails.blockedByOtherUnresolvedCreate, otherSameCwdCreateCount: aDetails.otherSameCwdCreateCount, otherUnresolvedCreateCount: aDetails.otherUnresolvedCreateCount })}`,
      )
      assert.notEqual(aDetails.blockedByOtherUnresolvedCreate, true, 'B is already created: the block is a resolved same-cwd create record, not an unresolved overlap')
      assert.equal(aRec.reconciliation.verdict, aVerdict)
      assert.equal(aRec.reconciliation.candidateCount, aDetails.reconciliation.candidateCount)

      // No adoption, no create retry, no cross-claim, no auto-send.
      assert.equal(controller.counters.create, 2, 'exactly A initial + B initial; A must not retry create while A may still be in flight')
      assert.equal(controller.sessions.size, 1, 'only B\'s session exists; A did not create/adopt a session')
      assert.equal(controller.session(bSessionId).title, title, 'B session title untouched')
      assert.equal(controller.session(bSessionId).running, false)
      assert.equal(controller.eventsFor(bSessionId).length, bEventsBefore, 'B session events untouched')
      assertNoAutoSend(controller)

      // A replay (no confirmation): still uncertain, no retry, no adoption.
      const aReplay = await createCall(bridge, payloadA)
      assert.equal(aReplay.status, 409, aReplay.text)
      assert.equal(aReplay.json.error.code, CREATE.codes.uncertain)
      assert.ok(['insufficient', 'ambiguous'].includes(aReplay.json.error.details.reconciliation.verdict))
      assert.equal(controller.counters.create, 2, 'A replay must not retry native create while blocked by another same-cwd create')
      assert.equal(controller.sessions.size, 1)
      assert.equal(createRecord(dataDir, ridA).state, 'uncertain')
      assert.equal(createRecord(dataDir, ridA).sessionId, null)

      // A replay + confirmedSessionId=B's session: B owns it => conflict, never adoption/mis-send.
      const aConfirm = await createCall(bridge, { ...payloadA, confirmedSessionId: bSessionId })
      assert.equal(aConfirm.status, 409, `A confirming B's session must be rejected: ${aConfirm.text}`)
      assert.equal(aConfirm.json.error.code, CREATE.codes.idConflict)
      const cDetails = aConfirm.json.error.details
      assert.equal(cDetails.reason, CREATE.reasons.confirmedClaimedElsewhere)
      assert.equal(cDetails.state, 'uncertain')
      assert.ok(cDetails.sessionId === null || cDetails.sessionId === undefined, 'confirm rejection must never carry an adopted session id')
      assert.equal(cDetails.intendedSessionId, aIntended, 'A\'s intended id stays uncommitted')
      assert.equal(cDetails.confirmedSessionId, bSessionId)
      assert.equal(cDetails.claimedByOtherRequest, true, 'B\'s created session is claimed by B\'s record')
      assert.equal(cDetails.conflictingRequestId, ridB, 'conflict names the owning create request')
      assert.equal(cDetails.blockedByOtherCreate, true)
      assert.ok(Number(cDetails.otherSameCwdCreateCount ?? 0) >= 1)
      assert.equal(cDetails.reconciliation.verdict, CREATE.verdicts.idConflict)
      assert.equal(cDetails.requiresOwnerConfirmation, true)
      assert.equal(cDetails.sideEffectPossible, true)
      assert.equal(cDetails.retryable, false)
      assert.equal(cDetails.safeToRetrySameRequestId, false)
      assert.equal(cDetails.nativeCreateAttempted, false)
      assert.equal(controller.counters.create, 2, 'confirm rejection never creates')
      const aRecAfter = createRecord(dataDir, ridA)
      assert.equal(aRecAfter.state, 'uncertain', 'A record stays uncertain after the rejected confirmation')
      assert.equal(aRecAfter.sessionId, null)
      assert.equal(aRecAfter.reconciliation.verdict, CREATE.verdicts.idConflict)
      assert.equal(controller.session(bSessionId).title, title, 'B session was not adopted or renamed by A')
      assert.equal(controller.eventsFor(bSessionId).length, bEventsBefore, 'B session events still untouched after rejected confirmation')
      assert.equal(controller.session(bSessionId).running, false)
      const recBAfter = createRecord(dataDir, ridB)
      assert.equal(recBAfter.state, 'created', 'B record untouched by A\'s rejected confirmation')
      assert.equal(recBAfter.sessionId, bSessionId)
      assertNoAutoSend(controller)

      // B replay dedups on B's own id; A never appears as owner.
      const bReplay = await createCall(bridge, payloadB)
      assert.equal(bReplay.status, 200, bReplay.text)
      assert.equal(bReplay.json.created, false)
      assert.equal(bReplay.json.replay, true)
      assert.equal(bReplay.json.sessionId, bSessionId)
      assert.equal(controller.counters.create, 2)
      assert.equal(controller.sessions.size, 1)

      // Let A's delayed native create finish failing: nothing new materializes, counts stay.
      await waitFor(() => controller.calls.create[0].outcome === 'threw_after_delay', 3000, 'A delayed native create rejected without creating')
      assert.equal(controller.sessions.has(aIntended), false, 'A\'s delayed native create never materialized A\'s intended id')
      assert.equal(controller.sessions.size, 1, 'only B\'s session exists after A\'s delayed failure')
      assert.equal(controller.counters.create, 2, 'still no create retry after the delayed failure settles')
      assert.equal(controller.calls.create.filter((call) => call.sessionId === aIntended).length, 1, 'A made exactly one native create call')
      assert.equal(controller.calls.create.filter((call) => call.sessionId === bSessionId).length, 1, 'B made exactly one native create call')
      assert.equal(createRecord(dataDir, ridA).state, 'uncertain')
      assertNoAutoSend(controller)
    } finally {
      await bridge.dispose()
    }

    // ---- C19b: B is unresolved with an unknown actual id (2 candidates); A's confirmation of a
    // B candidate is blocked by the unresolved same-cwd overlap (no id claim yet).
    const controllerB = createCreateFake()
    const bridgeB = await boot({ slug: 'c19b', controller: controllerB, config: { createTimeoutMs: 300, modelSelectTimeoutMs: 600 } })
    try {
      const dataDirB = bridgeDataDir('c19b')
      const workB = workDir('c19b', 'shared')
      const ridA = 'create-c19b-a-0001'
      const ridB = 'create-c19b-b-0002'
      const payloadA = { requestId: ridA, cwd: workB }
      const payloadB = { requestId: ridB, cwd: workB }
      controllerB.setCreateFaultQueue([{ mode: 'delay_throw', delayMs: 550 }, { mode: 'create_many_then_throw', count: 2 }])
      // A starts first and holds a native create in flight; A's baseline is captured before B's sessions exist.
      const aPromise = createCall(bridgeB, payloadA)
      await waitFor(() => controllerB.counters.createInFlight === 1 && controllerB.calls.create.length === 1, 4000, 'A native create in flight (unresolved-B case)')
      // B (same cwd, no title) creates two random sessions and throws => B stays ambiguous/unresolved.
      const bRes = await createCall(bridgeB, payloadB)
      assert.equal(bRes.status, 409, `B with two new same-cwd candidates must stay ambiguous: ${bRes.text}`)
      assert.equal(bRes.json.error.code, CREATE.codes.uncertain)
      assert.equal(bRes.json.error.details.reconciliation.verdict, CREATE.verdicts.ambiguous)
      const bCandidates = bRes.json.error.details.reconciliation.candidateSessionIds
      assert.equal(bCandidates.length, 2, 'B reports 2 candidate sessions')
      const recB = createRecord(dataDirB, ridB)
      assert.equal(recB.state, 'uncertain')
      assert.equal(recB.sessionId, null, 'B\'s actual id is unknown/unresolved')
      assert.match(recB.intendedSessionId, SESSION_ID_RE)
      assert.equal(controllerB.calls.create[1].sessionId, recB.intendedSessionId, 'B native create used B\'s explicit intended id')
      assert.equal(controllerB.counters.create, 2, 'A initial + B initial')
      assert.equal(controllerB.sessions.size, 2, 'only B\'s two ambiguous candidates exist')

      // A times out: B's two sessions are new (not in A's baseline) but belong to unresolved same-cwd B => no auto-adopt, no retry.
      const aRes = await aPromise
      assert.equal(aRes.status, 409, `A must stay uncertain when B is unresolved: ${aRes.text}`)
      assert.equal(aRes.json.error.code, CREATE.codes.uncertain)
      const aDetails = aRes.json.error.details
      const aVerdict = aDetails.reconciliation.verdict
      assert.ok(['insufficient', 'ambiguous'].includes(aVerdict), `A verdict=${aVerdict} must not adopt B's unresolved sessions`)
      assert.notEqual(aVerdict, CREATE.verdicts.baselineEvidence)
      assert.notEqual(aVerdict, CREATE.verdicts.exactId)
      assert.equal(aDetails.blockedByOtherCreate, true, 'A blocked by B\'s same-cwd create record')
      assert.equal(aDetails.blockedByOtherUnresolvedCreate, true, 'B is still pending/uncertain: unresolved overlap block')
      assert.ok(Number(aDetails.otherSameCwdCreateCount ?? aDetails.otherUnresolvedCreateCount ?? 0) >= 1)
      if (aVerdict === CREATE.verdicts.ambiguous) {
        assert.equal(aDetails.reconciliation.candidateCount, 2, 'both unclaimed B candidates are reported; none adopted')
        assert.equal(aDetails.reconciliation.requiresOwnerConfirmation, true)
        assert.equal(aDetails.reconciliation.candidateSessionIds.length, 2)
      }
      assert.equal(aDetails.sideEffectPossible, true)
      assert.equal(aDetails.retryable, false)
      assert.equal(aDetails.queryOnly, true)
      assert.equal(controllerB.counters.create, 2, 'A must not retry while B is unresolved in the same cwd')
      assert.equal(controllerB.sessions.size, 2, 'A created/adopted nothing')
      const recA = createRecord(dataDirB, ridA)
      assert.equal(recA.state, 'uncertain')
      assert.equal(recA.sessionId, null)
      assert.match(recA.intendedSessionId, SESSION_ID_RE)
      assert.notEqual(recA.intendedSessionId, recB.intendedSessionId)
      assert.equal(controllerB.sessions.has(recA.intendedSessionId), false)
      assertNoAutoSend(controllerB)

      // A replay + confirmedSessionId = one of B's unresolved candidates: rejected, never adopted.
      const targetId = bCandidates[0]
      const bSessionTitleBefore = controllerB.session(targetId).title
      const bEventsBefore = controllerB.eventsFor(targetId).length
      const aConfirm = await createCall(bridgeB, { ...payloadA, confirmedSessionId: targetId })
      assert.equal(aConfirm.status, 409, `A confirming B's unresolved candidate must be rejected: ${aConfirm.text}`)
      assert.equal(aConfirm.json.error.code, CREATE.codes.idConflict)
      const cD = aConfirm.json.error.details
      assert.equal(cD.reason, CREATE.reasons.confirmedClaimedElsewhere)
      assert.equal(cD.state, 'uncertain')
      assert.ok(cD.sessionId === null || cD.sessionId === undefined, 'confirm rejection must never carry an adopted session id')
      assert.equal(cD.intendedSessionId, recA.intendedSessionId, 'A\'s intended id stays uncommitted')
      assert.equal(cD.confirmedSessionId, targetId)
      assert.equal(cD.claimedByOtherRequest, false, 'B\'s actual id is not claimed by id yet; only unresolved same-cwd overlap blocks it')
      assert.equal(cD.candidateClaimedByOtherRequest, true, 'confirmed id is one of B\'s recorded ambiguous candidates')
      assert.equal(cD.blockedByOtherUnresolvedCreate, true)
      assert.equal(cD.blockedByOtherCreate, true)
      assert.equal(cD.conflictingRequestId, undefined, 'no strong id claimant: B\'s actual id is unknown')
      assert.ok(Number(cD.otherUnresolvedCreateCount ?? 0) >= 1)
      assert.ok(Number(cD.otherSameCwdCreateCount ?? 0) >= 1)
      assert.equal(cD.reconciliation.verdict, CREATE.verdicts.idConflict)
      assert.equal(cD.requiresOwnerConfirmation, true)
      assert.equal(cD.sideEffectPossible, true)
      assert.equal(cD.retryable, false)
      assert.equal(cD.safeToRetrySameRequestId, false)
      assert.equal(controllerB.counters.create, 2, 'rejected confirmation never creates')
      const recAAfter = createRecord(dataDirB, ridA)
      assert.equal(recAAfter.state, 'uncertain', 'A record stays uncertain after rejected confirmation')
      assert.equal(recAAfter.sessionId, null)
      assert.equal(recAAfter.reconciliation.verdict, CREATE.verdicts.idConflict)
      const recBAfter = createRecord(dataDirB, ridB)
      assert.equal(recBAfter.state, 'uncertain', 'B record stays unresolved/ambiguous; A confirmation did not mutate it')
      assert.equal(recBAfter.sessionId, null)
      assert.equal(controllerB.session(targetId).title, bSessionTitleBefore, 'B candidate session untouched')
      assert.equal(controllerB.eventsFor(targetId).length, bEventsBefore, 'B candidate events untouched')
      assert.equal(controllerB.session(targetId).running, false)
      assert.equal(controllerB.sessions.size, 2)
      assertNoAutoSend(controllerB)

      // B replay (no confirmation): still ambiguous/uncertain, no retry/adoption; counts unchanged.
      const bReplay = await createCall(bridgeB, payloadB)
      assert.equal(bReplay.status, 409, bReplay.text)
      assert.equal(bReplay.json.error.code, CREATE.codes.uncertain)
      assert.ok(['ambiguous', 'insufficient'].includes(bReplay.json.error.details.reconciliation.verdict), `B replay verdict=${bReplay.json.error.details.reconciliation.verdict}`)
      assert.equal(controllerB.counters.create, 2, 'B replay must not create/retry')
      assert.equal(controllerB.sessions.size, 2)
      await waitFor(() => controllerB.calls.create[0].outcome === 'threw_after_delay', 3000, 'A delayed create rejected (unresolved-B case)')
      assert.equal(controllerB.sessions.size, 2, 'A\'s delayed failure created nothing')
      assert.equal(controllerB.counters.create, 2)
      assertNoAutoSend(controllerB)
      return 'A insufficient/blocked (no retry/adopt), B owns B id; A confirm(B) => CONFIRMED_ID_CLAIMED_ELSEWHERE (claimedByOtherRequest:true, conflictingRequestId:B); unresolved-B: A ambiguous/blocked, confirm(candidate) => CLAIMED_ELSEWHERE (claimedByOtherRequest:false, blockedByOtherUnresolvedCreate:true); 0 sends'
    } finally {
      await bridgeB.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // C20 — A and B both in flight on the same cwd; B resolves first, A's own
  // native create lands later at A's explicit id. No double claim: B keeps B's
  // session, A reconciles exact_id only to A's own id on replay, never B's.
  // -------------------------------------------------------------------------
  await runTest('C20 both in flight same cwd (B resolves first, A later lands own id): A timeout => CREATE_UNCERTAIN insufficient blocked (no retry/adopt of B); A\'s delayed native create lands A\'s intended id => replay => 200 created:false replay:true exact_id sessionId=A; sessions distinct {A,B}; B replay dedup; no double claim/send', async () => {
    const controller = createCreateFake()
    const bridge = await boot({ slug: 'c20', controller, config: { createTimeoutMs: 300, modelSelectTimeoutMs: 600 } })
    try {
      const dataDir = bridgeDataDir('c20')
      const work = workDir('c20', 'shared')
      const title = 'C20 Shared Both In Flight'
      const ridA = 'create-c20-a-0001'
      const ridB = 'create-c20-b-0002'
      const payloadA = { requestId: ridA, cwd: work, sessionTitle: title }
      const payloadB = { requestId: ridB, cwd: work, sessionTitle: title }
      // Per-call FIFO faults: A's native create saves 1200ms (well past the 300ms timeout and reconcile overhead, so A cannot land before the timeout response), B's saves 120ms (within timeout).
      controller.setCreateFaultQueue([{ mode: 'delay', delayMs: 1200 }, { mode: 'delay', delayMs: 120 }])
      const aPromise = createCall(bridge, payloadA)
      await waitFor(() => controller.counters.createInFlight === 1 && controller.calls.create.length === 1, 4000, 'A native create in flight')
      const bRes = await createCall(bridge, payloadB)
      assert.equal(bRes.status, 200, `B resolves within timeout at B's explicit id: ${bRes.text}`)
      const bBody = bRes.json
      assert.equal(bBody.created, true)
      assert.equal(bBody.reconciled, false)
      assert.equal(bBody.reconciliation, null)
      assert.match(bBody.sessionId, SESSION_ID_RE)
      const bSessionId = bBody.sessionId
      const recB = createRecord(dataDir, ridB)
      assert.equal(recB.state, 'created')
      assert.equal(recB.sessionId, bSessionId)
      assert.equal(recB.intendedSessionId, bSessionId)
      assert.equal(controller.calls.create[1].sessionId, bSessionId, 'B native create used B\'s explicit id')
      assert.equal(controller.session(bSessionId).title, title)
      const bEventsBefore = controller.eventsFor(bSessionId).length
      assert.equal(controller.session(bSessionId).running, false)

      // A times out while A's own native create is still in flight and B's session+record exist.
      const aRes = await aPromise
      assert.equal(aRes.status, 409, `A must time out to CREATE_UNCERTAIN, not adopt B: ${aRes.text}`)
      assert.equal(aRes.json.error.code, CREATE.codes.uncertain)
      const aDetails = aRes.json.error.details
      const recA = createRecord(dataDir, ridA)
      assert.equal(recA.state, 'uncertain')
      assert.equal(recA.sessionId, null, 'A is not committed to any session at timeout')
      assert.match(recA.intendedSessionId, SESSION_ID_RE)
      const aIntended = recA.intendedSessionId
      assert.notEqual(aIntended, bSessionId, 'A and B explicit intended ids are distinct')
      assert.equal(controller.sessions.has(aIntended), false, 'A\'s intended session has not landed yet at timeout')
      assert.equal(controller.calls.create[0].sessionId, aIntended, 'A\'s in-flight native create carries A\'s explicit id')
      const aVerdict = aDetails.reconciliation.verdict
      assert.ok(['insufficient', 'ambiguous'].includes(aVerdict), `A verdict at timeout=${aVerdict}`)
      assert.notEqual(aVerdict, CREATE.verdicts.baselineEvidence)
      assert.notEqual(aVerdict, CREATE.verdicts.exactId)
      assert.equal(aDetails.blockedByOtherCreate, true)
      assert.notEqual(aDetails.blockedByOtherUnresolvedCreate, true, 'B is already created: resolved same-cwd record block')
      assert.equal(aDetails.retryable, false)
      assert.equal(aDetails.sideEffectPossible, true)
      assert.equal(aDetails.queryOnly, true)
      assert.equal(aDetails.nativeCreateAttempts, 1)
      assert.equal(controller.counters.create, 2, 'A initial + B initial; A must NOT retry its create while in flight/blocked')
      assert.equal(controller.calls.create.length, 2, 'still exactly two native create calls (one per request)')
      assert.equal(controller.sessions.size, 1, 'at A timeout only B\'s session exists (A\'s is still in flight)')
      assert.equal(controller.session(bSessionId).title, title, 'B session untouched')
      assert.equal(controller.eventsFor(bSessionId).length, bEventsBefore, 'B session events untouched')
      assert.equal(createRecord(dataDir, ridA).sessionId, null)
      assertNoAutoSend(controller)

      // A's delayed native create lands A's OWN intended id later; A's record stays uncertain until replay.
      await waitFor(() => controller.sessions.has(aIntended) && controller.calls.create[0].outcome === 'created', 4000, 'A delayed native create lands A intended id')
      assert.equal(controller.sessions.size, 2, 'exactly A\'s own session + B\'s session exist')
      assert.notEqual(aIntended, bSessionId)
      assert.equal(controller.session(aIntended).running, false)
      assert.equal(controller.session(bSessionId).title, title, 'B session untouched while A\'s session lands')
      assert.equal(controller.eventsFor(bSessionId).length, bEventsBefore, 'B session events untouched while A\'s session lands')
      assert.equal(controller.counters.create, 2, 'A\'s landing is the same in-flight call, not a new create')
      assert.equal(createRecord(dataDir, ridA).state, 'uncertain', 'A record still uncertain before replay; B\'s session was never adopted')
      assert.equal(createRecord(dataDir, ridA).sessionId, null)
      assertNoAutoSend(controller)

      // A replay: A's own intended id is now present => exact_id committed to A's own session (not B's).
      const aReplay = await createCall(bridge, payloadA)
      assert.equal(aReplay.status, 200, `A replay must reconcile A's own intended id: ${aReplay.text}`)
      const aBody = aReplay.json
      assert.equal(aBody.created, false)
      assert.equal(aBody.replay, true)
      assert.equal(aBody.deduplicated, true)
      assert.equal(aBody.reconciled, true)
      assert.equal(aBody.reconciliation.verdict, CREATE.verdicts.exactId)
      assert.equal(aBody.sessionId, aIntended, 'A claims A\'s own intended session, never B\'s')
      assert.notEqual(aBody.sessionId, bSessionId)
      assert.equal(aBody.title, title)
      assert.equal(aBody.titlePhase, 'applied')
      assert.equal(aBody.createPhase, 'committed')
      assert.equal(controller.counters.create, 2, 'A replay must not create')
      assert.equal(controller.calls.create.filter((call) => call.sessionId === aIntended).length, 1, 'A made exactly one native create call (the delayed one)')
      assert.equal(controller.calls.create.filter((call) => call.sessionId === bSessionId).length, 1, 'B made exactly one native create call')
      const recAAfter = createRecord(dataDir, ridA)
      assert.equal(recAAfter.state, 'created')
      assert.equal(recAAfter.sessionId, aIntended)
      assert.equal(recAAfter.intendedSessionId, aIntended)
      assert.equal(recAAfter.reconciliation.verdict, CREATE.verdicts.exactId)
      assert.equal(recAAfter.nativeCreateAttempts, 1, 'A never retried native create')
      assert.equal(controller.session(aIntended).title, title, 'A title enrichment applied to A\'s own session only')
      assert.equal(controller.session(bSessionId).title, title, 'B session title untouched')
      assert.equal(controller.eventsFor(bSessionId).length, bEventsBefore, 'B session events untouched by A replay')
      assert.equal(controller.session(bSessionId).running, false)

      // B replay dedups on B's own id; A and B records claim distinct sessions; no double claim.
      const bReplay = await createCall(bridge, payloadB)
      assert.equal(bReplay.status, 200, bReplay.text)
      assert.equal(bReplay.json.created, false)
      assert.equal(bReplay.json.replay, true)
      assert.equal(bReplay.json.sessionId, bSessionId)
      const finalA = createRecord(dataDir, ridA)
      const finalB = createRecord(dataDir, ridB)
      assert.equal(finalA.state, 'created')
      assert.equal(finalB.state, 'created')
      assert.equal(finalA.sessionId, aIntended)
      assert.equal(finalB.sessionId, bSessionId)
      assert.notEqual(finalA.sessionId, finalB.sessionId, 'no double claim: each request owns its own distinct session')
      assert.equal(controller.counters.create, 2)
      assert.equal(controller.sessions.size, 2)
      const sessionIds = [...controller.sessions.keys()].sort()
      assert.deepEqual(sessionIds, [aIntended, bSessionId].sort(), 'only A\'s and B\'s sessions exist')
      assertNoAutoSend(controller)
      return 'B committed B id first; A timeout insufficient/blocked (no retry, no B adoption); A delayed create lands A id; A replay exact_id => A id; B replay dedup B id; sessions distinct; 2 creates total; 0 prompts'
    } finally {
      await bridge.dispose()
    }
  })

  // -------------------------------------------------------------------------
  // Summary + evidence
  // -------------------------------------------------------------------------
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
        evidence: 'mock-only synthetic create-reconciliation fixtures; NOT live acceptance',
        mockOnly: true,
        liveCalls: false,
        liveHostRestart: false,
        network: 'loopback only (127.0.0.1)',
        plugin: { path: 'plugin/dsh-dot-bridge.mjs', sha256: pluginSha },
        helper: { path: 'test/helpers/create-reconcile-fake.mjs', sha256: helperSha },
        testFile: { path: 'test/create-reconciliation-selftest.mjs', sha256: testSha },
        testsPassed: passed,
        testsFailed: failed.length,
        results,
      }, null, 2)}\n`, 'utf8')
    } catch (error) {
      console.error(`warning: could not write CREATE_EVIDENCE_OUT: ${error?.message ?? error}`)
    }
  }
  return { passed, total: results.length, failed: failed.length }
}

let summary
try {
  summary = await run()
} catch (error) {
  console.error(`CREATE SELFTEST CRASHED${currentTest ? ` [${currentTest}]` : ''}: ${error?.stack ?? error}`)
  process.exit(1)
} finally {
  for (const root of outsideRoots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  try { rmSync(TMP_ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
}
process.exit(summary.failed === 0 ? 0 : 1)
