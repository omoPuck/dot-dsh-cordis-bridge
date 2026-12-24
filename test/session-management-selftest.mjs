#!/usr/bin/env node
/**
 * session-management-selftest.mjs — mock-only acceptance for 0.7 session management:
 *   - reversible archive/unarchive through the REAL native workspaceRegistry surface
 *     (archiveSession / unarchiveSession / archivedSessionIds), never stopActivity, never stop/abort;
 *   - explicit full sessionId only + expected title/cwd guards + owner authorization identity;
 *   - active/running (turn, job, schedule) protection, deny list, authorized workspace roots, subagent reject;
 *   - native readback verification, archived filtering in list/resolve/session, send/control refusal;
 *   - durable session operation store: idempotent replay, conflict, uncertain recovery state machine, restart;
 *   - delete is unavailable natively: POST /v1/session-delete is an explicit 501 refusal that performs
 *     zero native calls, zero list calls, zero filesystem/session-dir deletion, no GUI/ACP fallback;
 *   - audit/store contain no raw title/cwd/owner/token and never expose the full archived-session ID set.
 *
 * Only synthetic fixtures in a fresh temp root; a purely in-memory fake native controller + loopback HTTP.
 * NOT a live DSH/Dot acceptance and no external network. The fake never touches real sessions.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createSessionMgmtFake, makeHost, writeAclPreflight, sleep } from './helpers/session-mgmt-fake.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')
const PLUGIN_PATH = resolve(ROOT, 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(ROOT, 'client', 'dot-bridge.mjs')
const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { apply, __test } = plugin

const OWNER = 'synthetic-owner-label'
const OTHER_OWNER = 'synthetic-other-owner'
const SESSION_STORE_FILE = 'session-operations.json'
const EXPECTED_BRIDGE_VERSION = '0.8.2-staged'

const IDS = {
  alpha: 'session-sm-archive-alpha',
  beta: 'session-sm-archive-beta',
  noguard: 'session-sm-noguard',
  running: 'session-sm-running',
  job: 'session-sm-job',
  denyId: 'session-sm-deny-id',
  denyTitle: 'session-sm-deny-title',
  outside: 'session-sm-outside',
  subagent: 'session-sm-subagent',
  subagentParent: 'session-sm-subagent-parent',
  subagentOutside: 'session-sm-subagent-outside',
  dupA: 'session-sm-dup-a',
  dupB: 'session-sm-dup-b',
  preA: 'session-sm-pre-archived-a',
  preB: 'session-sm-pre-archived-b',
  replay: 'session-sm-replay-target',
  inflight: 'session-sm-inflight',
  drift: 'session-sm-drift',
  uncertainRetry: 'session-sm-uncertain-retry',
  uncertainAfter: 'session-sm-uncertain-after',
  uncertainTerminal: 'session-sm-uncertain-terminal',
  uncertainUnarchive: 'session-sm-uncertain-unarchive',
  readbackFail: 'session-sm-readback-fail',
  lookupFail: 'session-sm-lookup-fail',
  runningArchived: 'session-sm-running-archived',
  sendArchived: 'session-sm-send-archived',
  deleteGuard: 'session-sm-delete-guard',
  cliTarget: 'session-sm-cli-target',
}

const TITLES = {
  alpha: 'sm-alpha-title',
  beta: 'sm-beta-title',
  noguard: 'sm-noguard-title',
  running: 'sm-running-title',
  job: 'sm-job-title',
  denyId: 'sm-deny-id-title',
  // Distinct from the deny session ID (`session-sm-deny-title`) so the title marker cannot collide with
  // an allowed `sessionId` audit field when proving raw titles are absent from audit/store.
  denyTitle: 'sm-deny-title-case',
  outside: 'sm-outside-title',
  subagent: 'sm-subagent-title',
  subagentParent: 'sm-subagent-parent-title',
  subagentOutside: 'sm-subagent-outside-title',
  dup: 'sm-dup-title',
  preA: 'sm-pre-a-title',
  preB: 'sm-pre-b-title',
  replay: 'sm-replay-title',
  inflight: 'sm-inflight-title',
  drift: 'sm-drift-title',
  uncertainRetry: 'sm-uncertain-retry-title',
  uncertainAfter: 'sm-uncertain-after-title',
  uncertainTerminal: 'sm-uncertain-terminal-title',
  uncertainUnarchive: 'sm-uncertain-unarchive-title',
  readbackFail: 'sm-readback-fail-title',
  lookupFail: 'sm-lookup-fail-title',
  runningArchived: 'sm-running-archived-title',
  sendArchived: 'sm-send-archived-title',
  deleteGuard: 'sm-delete-guard-title',
  cliTarget: 'sm-cli-target-title',
}

// Raw-title leak markers. The shared ambiguous title (`TITLES.dup`) is excluded because the test
// deliberately supplies it as a malformed `sessionId` once; audit may therefore record that caller
// input in its whitelisted `sessionId` field. Every other title exists only in native metadata.
const TITLE_MARKERS = Object.values(TITLES).filter((title) => title !== TITLES.dup)
const CWD_MARKERS = ['sm-cwd-alpha', 'sm-cwd-beta', 'sm-cwd-other', 'sm-cwd-outside']
const CONTENT_MARKERS = ['synthetic archived send', 'synthetic archived control', 'synthetic post-unarchive send']
/** Every archive/unarchive response body, kept so final checks can prove no full archive set or token leaked. */
const sessionActionResponses = []

function sha256(value) { return createHash('sha256').update(value).digest('hex') }

function snapshotTree(dir) {
  const out = {}
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (entry.isFile()) out[relative(dir, full).replaceAll('\\', '/')] = sha256(readFileSync(full))
    }
  }
  walk(dir)
  return out
}

function readAuditLines(dataDir) {
  const file = join(dataDir, 'audit.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

async function run() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-session-mgmt-selftest-'))
  const results = []
  let seq = 0
  const id = (prefix) => `${prefix}-${String(++seq).padStart(4, '0')}`
  const cwdA = join(tmpRoot, 'workspaces', 'sm-cwd-alpha')
  const cwdB = join(tmpRoot, 'workspaces', 'sm-cwd-beta')
  const cwdOther = join(tmpRoot, 'workspaces', 'sm-cwd-other')
  const allowedRoot = join(tmpRoot, 'workspaces')
  const cwdOutside = join(tmpRoot, 'outside-root', 'sm-cwd-outside')
  const nativeStoreDir = join(tmpRoot, 'native-session-store')
  mkdirSync(nativeStoreDir, { recursive: true })
  const mainDataDir = join(tmpRoot, 'dsh-home', 'data', 'dot-dsh-bridge')
  const controller = createSessionMgmtFake()
  const bridges = []
  let bridge = null
  let clientSeq = 0

  function seedSession(sessionId, title, extra = {}) {
    return controller.seed({ sessionId, title, cwd: cwdA, ...extra })
  }

  // Synthetic native sessions. No real session IDs, titles, paths or content are used anywhere.
  seedSession(IDS.alpha, TITLES.alpha)
  seedSession(IDS.beta, TITLES.beta)
  seedSession(IDS.noguard, TITLES.noguard)
  seedSession(IDS.running, TITLES.running, { running: true })
  seedSession(IDS.job, TITLES.job, {
    activity: [
      { kind: 'job', items: [{ id: 'synthetic-job-1', label: 'synthetic internal job label' }] },
      { kind: 'schedule', items: [{ id: 'synthetic-schedule-1', label: 'synthetic internal schedule label' }] },
    ],
  })
  seedSession(IDS.denyId, TITLES.denyId)
  seedSession(IDS.denyTitle, TITLES.denyTitle)
  seedSession(IDS.outside, TITLES.outside, { cwd: cwdOutside })
  seedSession(IDS.subagent, TITLES.subagent, { origin: 'subagent', parentSessionId: IDS.alpha })
  seedSession(IDS.subagentParent, TITLES.subagentParent, { parentSessionId: IDS.alpha })
  seedSession(IDS.subagentOutside, TITLES.subagentOutside, { cwd: cwdOutside, origin: 'subagent', parentSessionId: IDS.alpha })
  seedSession(IDS.dupA, TITLES.dup)
  seedSession(IDS.dupB, TITLES.dup)
  seedSession(IDS.preA, TITLES.preA)
  seedSession(IDS.preB, TITLES.preB, { cwd: cwdB })
  seedSession(IDS.replay, TITLES.replay)
  seedSession(IDS.inflight, TITLES.inflight)
  seedSession(IDS.drift, TITLES.drift)
  seedSession(IDS.uncertainRetry, TITLES.uncertainRetry)
  seedSession(IDS.uncertainAfter, TITLES.uncertainAfter, { cwd: cwdB })
  seedSession(IDS.uncertainTerminal, TITLES.uncertainTerminal)
  seedSession(IDS.uncertainUnarchive, TITLES.uncertainUnarchive)
  seedSession(IDS.readbackFail, TITLES.readbackFail)
  seedSession(IDS.lookupFail, TITLES.lookupFail)
  seedSession(IDS.runningArchived, TITLES.runningArchived, { running: true })
  seedSession(IDS.sendArchived, TITLES.sendArchived)
  seedSession(IDS.deleteGuard, TITLES.deleteGuard)
  seedSession(IDS.cliTarget, TITLES.cliTarget)

  // Archived-before-start sessions (native workspace archive state survives bridge restarts).
  const initiallyArchived = [IDS.preA, IDS.preB, IDS.runningArchived, IDS.uncertainUnarchive]
  controller.seedArchived(initiallyArchived)

  // Synthetic "native session store" and workspace files that must never be modified or deleted.
  for (const session of controller.sessions.values()) {
    const dir = join(nativeStoreDir, session.sessionId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ synthetic: true, sessionId: session.sessionId, type: 'turn/start' })}\n`, 'utf8')
  }
  writeFileSync(join(allowedRoot, 'sm-workspace-marker.txt'), 'synthetic workspace marker\n', 'utf8')
  writeFileSync(join(nativeStoreDir, 'sm-native-store-marker.txt'), 'synthetic native session store marker\n', 'utf8')
  const initialNativeTree = snapshotTree(nativeStoreDir)
  const initialWorkspaceTree = snapshotTree(allowedRoot)

  function rawPostText(instance, action, bodyText, { token = instance.token, timeoutMs = 30_000 } = {}) {
    const body = Buffer.from(bodyText, 'utf8')
    const headers = { 'content-type': 'application/json', 'content-length': body.length }
    if (token !== null && token !== undefined) headers.authorization = `Bearer ${token}`
    return new Promise((resolvePromise, rejectPromise) => {
      const request = httpRequest({
        host: '127.0.0.1', port: instance.endpoint.port, path: `/v1/${action}`, method: 'POST', headers,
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
      request.setTimeout(timeoutMs, () => { request.destroy(new Error('request timeout')) })
      request.on('error', rejectPromise)
      request.end(body)
    })
  }

  const rawPost = (instance, action, payload, options) => rawPostText(instance, action, JSON.stringify(payload ?? {}), options)

  async function startBridge(ctrl, { dataDir, config = {}, label = 'bridge' }) {
    if (process.platform === 'win32') writeAclPreflight(dataDir, __test.currentWindowsUserSid(), __test.PREFLIGHT_FILE)
    else mkdirSync(dataDir, { recursive: true })
    const { ctx, host, disposers } = makeHost(ctrl)
    apply(ctx, { dataDir, ...config })
    const endpointFile = join(dataDir, 'endpoint.json')
    const deadline = Date.now() + 5_000
    while (!existsSync(endpointFile) && Date.now() < deadline) await sleep(20)
    assert.ok(existsSync(endpointFile), `${label}: endpoint.json was not written (bridge did not start)`)
    const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'))
    const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
    let disposed = false
    const instance = {
      endpoint, token, dir: dataDir, controller: ctrl, label,
      call: (action, payload, options) => rawPost(instance, action, payload, options),
      dispose() {
        if (disposed) return
        disposed = true
        for (const dispose of [...disposers].reverse()) { try { dispose() } catch { /* ignore */ } }
        try {
          const parsed = JSON.parse(readFileSync(endpointFile, 'utf8'))
          if (parsed.pid === process.pid) rmSync(endpointFile, { force: true })
        } catch { /* ignore */ }
      },
    }
    bridges.push(instance)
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

  const call = (action, payload, options) => bridge.call(action, payload, options)
  const sessionCall = async (action, payload, options) => {
    assert.ok(action === 'session-archive' || action === 'session-unarchive', `unexpected session action ${action}`)
    const response = await call(action, payload, options)
    sessionActionResponses.push(response.text)
    return response
  }

  function assertError(res, status, code) {
    assert.equal(res.status, status, `expected HTTP ${status} ${code}, got ${res.status}: ${res.text}`)
    assert.equal(res.json?.ok, false, `expected ok:false: ${res.text}`)
    assert.equal(res.json?.error?.code, code, `expected error ${code}: ${res.text}`)
    return res.json.error
  }

  function nativeCounts() {
    return {
      archive: controller.archiveCalls.length,
      unarchive: controller.unarchiveCalls.length,
      stopActivity: controller.stopActivityCalls.length,
      cancel: controller.cancelCalls.length,
      prompt: controller.promptCalls.length,
      create: controller.createCalls.length,
      rename: controller.renameCalls.length,
      deleted: controller.deletedAnything,
    }
  }

  function assertNoNativeMutation(before, label) {
    const now = nativeCounts()
    assert.deepEqual(now, before, `${label}: native calls/state must not change`)
  }

  const ARCHIVE_SET_INITIAL = [...initiallyArchived]

  // `verification.source` is the documented literal 'workspaceRegistry.archivedSessionIds'; the leak
  // check is for an `archivedSessionIds` DATA FIELD / ID list, not that provenance string.
  const hasArchiveSetField = (text) => /"archivedSessionIds"\s*:/.test(text)

  /** The bridge must never expose the full native archive set, only the target state and archiveSetSize. */
  function assertNoArchiveSetLeak(res, allowedIds = []) {
    assert.equal(hasArchiveSetField(res.text), false, `response must not expose an archivedSessionIds field: ${res.text.slice(0, 300)}`)
    for (const archivedId of ARCHIVE_SET_INITIAL) {
      if (allowedIds.includes(archivedId)) continue
      assert.equal(res.text.includes(archivedId), false, `response must not leak archive-set member ${archivedId}`)
    }
  }

  /** Contract v1 success envelope. */
  function assertSessionResult(value, {
    action, requestId, sessionId, title, cwd, archived, beforeArchived, changed,
    alreadyInState, replayed, deduplicated = false, recovered = false, verified = true,
    nativeCalled, nativeMethod, expectedTitle, expectedCwd,
  }) {
    assert.equal(value.action, action, 'action')
    assert.equal(typeof value.requestId, 'string')
    if (requestId !== undefined) assert.equal(value.requestId, requestId, 'requestId echo')
    assert.equal(value.sessionId, sessionId, 'sessionId')
    assert.equal(value.title, title, 'title readback')
    assert.equal(value.cwd, cwd, 'cwd readback')
    assert.deepEqual(value.owner, { identity: OWNER, authorized: true }, 'owner')
    if (expectedTitle !== undefined) {
      assert.equal(value.expected.title, expectedTitle, 'expected.title')
      assert.equal(value.expected.titleMatched, true, 'expected.titleMatched')
    }
    if (expectedCwd !== undefined) {
      assert.equal(value.expected.cwd, expectedCwd, 'expected.cwd')
      assert.equal(value.expected.cwdMatched, true, 'expected.cwdMatched')
    }
    assert.deepEqual(value.before, { archived: beforeArchived }, 'before')
    assert.deepEqual(value.after, { archived }, 'after')
    assert.equal(value.archived, archived, 'archived')
    assert.equal(value.changed, changed, 'changed')
    assert.equal(value.alreadyInState, alreadyInState, 'alreadyInState')
    assert.equal(value.replayed, replayed, 'replayed')
    assert.equal(value.deduplicated, deduplicated, 'deduplicated')
    assert.equal(value.recovered, recovered, 'recovered')
    assert.equal(value.uncertain, false, 'uncertain on 200')
    assert.equal(value.verified, verified, 'verified')
    assert.equal(value.reversible, true, 'reversible')
    assert.equal(value.irreversible, false, 'irreversible')
    assert.deepEqual(value.activeWork, { stopped: false, interrupted: false, activityKinds: [] }, 'activeWork')
    assert.equal(value.stoppedActiveTurn, false, 'stoppedActiveTurn')
    assert.equal(value.filesystemTouched, false, 'filesystemTouched')
    assert.equal(value.verification.verified, verified, 'verification.verified')
    assert.equal(value.verification.source, 'workspaceRegistry.archivedSessionIds', 'verification.source')
    assert.equal(value.verification.archived, archived, 'verification.archived')
    assert.equal(value.verification.sessionFound, true, 'verification.sessionFound')
    assert.equal(typeof value.verification.checkedAt, 'string')
    assert.equal(Number.isFinite(Date.parse(value.verification.checkedAt)), true, 'verification.checkedAt ISO')
    assert.equal(value.native.service, 'workspaceRegistry', 'native.service')
    assert.equal(value.native.called, nativeCalled, 'native.called')
    assert.equal(value.native.method, nativeMethod, 'native.method')
    assert.equal(value.native.stopActivity, false, 'native.stopActivity must always be false')
    assert.equal(Array.isArray(value.warnings), true, 'warnings array')
    return value
  }

  try {
    console.log('== session management selftest (mock only; not live acceptance) ==')
    console.log('workspace:', tmpRoot)
    console.log('plugin   :', PLUGIN_PATH)
    console.log('')

    bridge = await startBridge(controller, {
      dataDir: mainDataDir,
      label: 'main',
      config: {
        sessionManagement: { ownerIdentity: OWNER },
        allowedWorkspaceRoots: [allowedRoot],
        denySessionIds: [IDS.denyId],
        denyTitles: [TITLES.denyTitle],
        hostLabel: 'session-mgmt-main',
        artifactSettleMs: 0,
      },
    })

    // =====================================================================
    // 1. status + native readback/list filtering (default hides archived; archivedOnly; resolve/session)
    // =====================================================================
    await test('0.7 status exposes session-management capabilities (archive supported, delete unsupported, owner configured) and list/resolve/session read back archived state without leaking the archive set', async () => {
      const status = await call('status', {})
      assert.equal(status.status, 200, status.text)
      const value = status.json.value
      assert.equal(value.bridgeVersion, EXPECTED_BRIDGE_VERSION)
      assert.equal(value.sessionManagementProtocol, 1)
      assert.equal(status.text.includes(bridge.token), false, 'status must never print the token')
      const sm = value.sessionManagement
      assert.equal(sm.protocol, 1)
      assert.equal(sm.enabled, true)
      assert.equal(sm.ownerIdentityConfigured, true)
      assert.equal(sm.archiveSupported, true)
      assert.equal(sm.unarchiveSupported, true)
      assert.equal(sm.deleteSupported, false)
      assert.equal(sm.nativeService, 'workspaceRegistry')
      assert.equal(sm.stopActivityUsed, false)
      assert.deepEqual(
        { file: sm.store.file, available: sm.store.available, corrupt: sm.store.corrupt, count: sm.store.count },
        { file: SESSION_STORE_FILE, available: true, corrupt: false, count: 0 },
      )
      assert.equal(/"archivedSessionIds"\s*:/.test(status.text), false, 'status must not expose the archive set')
      for (const archivedId of ARCHIVE_SET_INITIAL) assert.equal(status.text.includes(archivedId), false)
      for (const title of TITLE_MARKERS) assert.equal(status.text.includes(title), false)

      const expectedRows = [...controller.sessions.values()].filter((s) => !s.blank)
      const archivedSet = new Set(controller.archivedSessionIds)

      const listDefault = await call('list', {})
      assert.equal(listDefault.status, 200, listDefault.text)
      const d = listDefault.json.value
      assert.equal(d.exactMatchRequired, true)
      assert.equal(d.archivedCount, archivedSet.size)
      assert.equal(d.total, expectedRows.length - archivedSet.size)
      assert.equal(d.sessions.length, d.total)
      assert.deepEqual(d.sessions.map((s) => s.sessionId).sort(), expectedRows.filter((s) => !archivedSet.has(s.sessionId)).map((s) => s.sessionId).sort())
      assert.equal(d.sessions.every((s) => s.archived === false), true, 'default list rows are not archived')
      for (const archivedId of archivedSet) assert.equal(listDefault.text.includes(archivedId), false, 'default list hides archived rows')
      assert.equal(/"archivedSessionIds"\s*:/.test(listDefault.text), false)

      const listAll = await call('list', { includeArchived: true })
      assert.equal(listAll.status, 200, listAll.text)
      const a = listAll.json.value
      assert.equal(a.archivedCount, archivedSet.size)
      assert.equal(a.total, expectedRows.length)
      assert.equal(a.sessions.length, expectedRows.length)
      for (const row of a.sessions) assert.equal(row.archived, archivedSet.has(row.sessionId), `archived flag for ${row.sessionId}`)
      assert.equal(a.sessions.filter((row) => row.archived === true).length, archivedSet.size)
      for (const archivedId of archivedSet) assert.equal(a.sessions.some((row) => row.sessionId === archivedId), true)
      assert.equal(/"archivedSessionIds"\s*:/.test(listAll.text), false)

      const listArchivedOnly = await call('list', { archivedOnly: true })
      assert.equal(listArchivedOnly.status, 200, listArchivedOnly.text)
      const o = listArchivedOnly.json.value
      assert.equal(o.total, archivedSet.size)
      assert.equal(o.archivedCount, archivedSet.size)
      assert.deepEqual(o.sessions.map((row) => row.sessionId).sort(), [...archivedSet].sort())
      assert.equal(o.sessions.every((row) => row.archived === true), true)
      assert.equal(/"archivedSessionIds"\s*:/.test(listArchivedOnly.text), false)

      // archivedOnly wins when both flags are supplied (documented).
      const both = await call('list', { includeArchived: true, archivedOnly: true })
      assert.equal(both.status, 200, both.text)
      assert.deepEqual(both.json.value.sessions.map((row) => row.sessionId).sort(), [...archivedSet].sort())

      // resolve/session still resolve archived sessions and include archived:boolean.
      const resolveArchived = await call('resolve', { target: IDS.preA })
      assert.equal(resolveArchived.status, 200, resolveArchived.text)
      assert.equal(resolveArchived.json.value.session.archived, true)
      assert.equal(resolveArchived.json.value.session.sessionId, IDS.preA)
      assert.equal(/"archivedSessionIds"\s*:/.test(resolveArchived.text), false)
      const resolveActive = await call('resolve', { target: IDS.alpha })
      assert.equal(resolveActive.status, 200, resolveActive.text)
      assert.equal(resolveActive.json.value.session.archived, false)
      const sessionArchived = await call('session', { target: IDS.preA })
      assert.equal(sessionArchived.status, 200, sessionArchived.text)
      assert.equal(sessionArchived.json.value.session.archived, true)
      assert.equal(/"archivedSessionIds"\s*:/.test(sessionArchived.text), false)
      const sessionActive = await call('session', { target: IDS.alpha })
      assert.equal(sessionActive.status, 200, sessionActive.text)
      assert.equal(sessionActive.json.value.session.archived, false)

      // Query+includeArchived still reports archived rows and total host archive-set size.
      const queryArchived = await call('list', { query: 'sm-pre-a-title', includeArchived: true })
      assert.equal(queryArchived.status, 200, queryArchived.text)
      assert.equal(queryArchived.json.value.archivedCount, archivedSet.size)
      assert.equal(queryArchived.json.value.sessions.length, 1)
      assert.equal(queryArchived.json.value.sessions[0].sessionId, IDS.preA)
      assert.equal(queryArchived.json.value.sessions[0].archived, true)

      return `archiveSupported/unarchiveSupported true, deleteSupported false, store clean; list default=${d.total}, includeArchived=${a.total}, archivedOnly=${o.total}, archivedCount=${archivedSet.size}`
    })

    // =====================================================================
    // 2. Successful archive: explicit ID + guards + owner; native call without stopActivity; readback
    // =====================================================================
    await test('archive calls native workspaceRegistry.archiveSession without stopActivity, verifies via archivedSessionIds, returns contract v1 envelope, and hides the session from default list/resolve state', async () => {
      const archiveCallsBefore = controller.archiveCalls.length
      const setSizeBefore = controller.archivedSessionIds.length
      const requestId = id('sm-req-archive-alpha')
      const res = await sessionCall('session-archive', {
        sessionId: IDS.alpha,
        ownerIdentity: OWNER,
        expectedTitle: TITLES.alpha,
        expectedCwd: cwdA,
        requestId,
      })
      assert.equal(res.status, 200, res.text)
      const value = res.json.value
      assertSessionResult(value, {
        action: 'archive', requestId, sessionId: IDS.alpha, title: TITLES.alpha, cwd: cwdA,
        archived: true, beforeArchived: false, changed: true, alreadyInState: false, replayed: false,
        deduplicated: false, recovered: false, verified: true,
        nativeCalled: true, nativeMethod: 'archiveSession',
        expectedTitle: TITLES.alpha, expectedCwd: cwdA,
      })
      assert.equal(value.verification.archiveSetSize, setSizeBefore + 1)
      assert.equal(value.verification.archiveSetSize, controller.archivedSessionIds.length)
      assert.equal(value.warnings.length, 0)
      assertNoArchiveSetLeak(res)
      assert.equal(res.text.includes(bridge.token), false, 'token must never appear in a response')

      // Native observation: exactly one archiveSession call, stopActivity absent/false, no stop/cancel/prompt.
      assert.equal(controller.archiveCalls.length, archiveCallsBefore + 1)
      const callRecord = controller.archiveCalls.at(-1)
      assert.equal(callRecord.sessionId, IDS.alpha)
      assert.equal(callRecord.stopActivity, false)
      assert.equal(callRecord.outcome, 'archived')
      assert.equal(controller.stopActivityCalls.length, 0, 'stopActivity was never requested')
      assert.equal(controller.cancelCalls.length, 0, 'no native cancel/stop was issued')
      assert.equal(controller.promptCalls.length, 0)
      assert.equal(controller.sessions.get(IDS.alpha).running, false)

      // Native state + readback (resolve/session/list are read-only native reads).
      assert.equal(controller.archivedSessionIds.includes(IDS.alpha), true)
      assert.equal(controller.archivedSessionIds.length, setSizeBefore + 1)
      const resolved = await call('resolve', { target: IDS.alpha })
      assert.equal(resolved.status, 200, resolved.text)
      assert.equal(resolved.json.value.session.archived, true)
      const inspected = await call('session', { target: IDS.alpha })
      assert.equal(inspected.status, 200, inspected.text)
      assert.equal(inspected.json.value.session.archived, true)
      const listDefault = await call('list', {})
      assert.equal(listDefault.json.value.sessions.some((row) => row.sessionId === IDS.alpha), false)
      assert.equal(listDefault.json.value.archivedCount, setSizeBefore + 1)
      const listArchived = await call('list', { archivedOnly: true })
      const row = listArchived.json.value.sessions.find((item) => item.sessionId === IDS.alpha)
      assert.ok(row, 'archived session appears in archivedOnly listing')
      assert.equal(row.archived, true)
      assert.equal(row.title, TITLES.alpha)
      assert.equal(row.cwd, cwdA)
      return `archived ${IDS.alpha}; archiveSetSize=${value.verification.archiveSetSize}; native archiveSession called once, stopActivity=false, 0 stop/cancel/prompt`
    })

    // =====================================================================
    // 3. Guards + strict ID-only validation + unknown/ambiguous rejection
    // =====================================================================
    await test('archive enforces expectedTitle/expectedCwd guards, flat explicit-ID-only payload (SESSION_ID_ONLY), and exact-ID lookup; mismatches/unknown/ambiguous targets never reach native', async () => {
      const before = nativeCounts()
      const base = { sessionId: IDS.beta, ownerIdentity: OWNER, expectedTitle: TITLES.beta, expectedCwd: cwdB }

      assertError(await sessionCall('session-archive', { ...base, expectedTitle: 'sm-wrong-title' }), 409, 'EXPECTED_TITLE_MISMATCH')
      assertError(await sessionCall('session-archive', { ...base, expectedCwd: cwdOther }), 409, 'EXPECTED_CWD_MISMATCH')
      assertError(await sessionCall('session-archive', { ...base, expectedTitle: 7 }), 400, 'EXPECTED_TITLE_INVALID')
      assertError(await sessionCall('session-archive', { ...base, expectedTitle: '' }), 400, 'EXPECTED_TITLE_INVALID')
      assertError(await sessionCall('session-archive', { ...base, expectedCwd: ['sm-cwd-beta'] }), 400, 'EXPECTED_CWD_INVALID')
      assertError(await sessionCall('session-archive', { ...base, expectedCwd: '' }), 400, 'EXPECTED_CWD_INVALID')

      // Any target/title shortcut field is refused: state changes accept a full sessionId only.
      for (const shortcut of ['target', 'title', 'sessionTitle', 'cwd', 'id', 'query', 'session']) {
        const res = await sessionCall('session-archive', { ...base, [shortcut]: shortcut === 'cwd' ? cwdB : 'synthetic-shortcut-value' })
        assertError(res, 400, 'SESSION_ID_ONLY')
        assert.equal(hasArchiveSetField(res.text), false)
      }
      // Shortcut fields are rejected even when they equal the real title/cwd (no implicit resolution).
      assertError(await sessionCall('session-archive', { ...base, title: TITLES.beta }), 400, 'SESSION_ID_ONLY')
      assertError(await sessionCall('session-archive', { ...base, target: IDS.beta }), 400, 'SESSION_ID_ONLY')

      // sessionId shape: missing/empty/whitespace-only -> REQUIRED; non-string/whitespace/control/too long -> INVALID.
      const ownerOnly = { ownerIdentity: OWNER }
      assertError(await sessionCall('session-archive', ownerOnly), 400, 'SESSION_ID_REQUIRED')
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: '' }), 400, 'SESSION_ID_REQUIRED')
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: '   ' }), 400, 'SESSION_ID_REQUIRED')
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: 42 }), 400, 'SESSION_ID_INVALID')
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: [IDS.beta] }), 400, 'SESSION_ID_INVALID')
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: 'session sm beta' }), 400, 'SESSION_ID_INVALID')
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: `session-sm-${'x'.repeat(220)}` }), 400, 'SESSION_ID_INVALID')
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: 'session-sm-bad\u0001id' }), 400, 'SESSION_ID_INVALID')

      // A valid-looking string that is not an exact native session ID is NOT a lookup by title/substring.
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: TITLES.dup }), 404, 'SESSION_NOT_FOUND') // ambiguous shared title, never guessed
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: 'session-sm-archive' }), 404, 'SESSION_NOT_FOUND') // partial ID
      assertError(await sessionCall('session-archive', { ...ownerOnly, sessionId: 'session-sm-does-not-exist' }), 404, 'SESSION_NOT_FOUND')
      assertError(await sessionCall('session-unarchive', { ...ownerOnly, sessionId: TITLES.dup }), 404, 'SESSION_NOT_FOUND')

      // None of the rejected requests reached any native mutation or stop path.
      assertNoNativeMutation(before, 'rejected archive/unarchive targets')
      assert.equal(controller.archivedSessionIds.includes(IDS.beta), false)

      // Guards are optional: archive without expectedTitle/expectedCwd; requestId is auto-generated and echoed.
      const auto = await sessionCall('session-archive', { sessionId: IDS.noguard, ownerIdentity: OWNER })
      assert.equal(auto.status, 200, auto.text)
      const autoValue = auto.json.value
      assert.equal(autoValue.action, 'archive')
      assert.equal(autoValue.sessionId, IDS.noguard)
      assert.equal(autoValue.archived, true)
      assert.equal(autoValue.changed, true)
      assert.equal(autoValue.alreadyInState, false)
      assert.equal(autoValue.replayed, false)
      assert.equal(autoValue.verified, true)
      assert.equal(autoValue.native.called, true)
      assert.equal(autoValue.native.method, 'archiveSession')
      assert.equal(autoValue.native.stopActivity, false)
      assert.equal(/^[A-Za-z0-9._:-]{8,100}$/.test(autoValue.requestId), true, `auto requestId shape: ${autoValue.requestId}`)
      assert.equal(autoValue.verification.archiveSetSize, controller.archivedSessionIds.length)
      assertNoArchiveSetLeak(auto, [IDS.noguard])
      // Replaying the auto-generated requestId with the same payload does not re-apply.
      const autoReplay = await sessionCall('session-archive', { sessionId: IDS.noguard, ownerIdentity: OWNER, requestId: autoValue.requestId })
      assert.equal(autoReplay.status, 200, autoReplay.text)
      assert.equal(autoReplay.json.value.replayed, true)
      assert.equal(autoReplay.json.value.changed, false)
      assert.equal(autoReplay.json.value.alreadyInState, true)
      assert.equal(autoReplay.json.value.verified, true)
      assert.equal(autoReplay.json.value.native.called, false)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.noguard).length, 1, 'auto-request replay must not re-apply native archive')
      return 'mismatch/invalid/shortcut/unknown/ambiguous rejected with 0 native mutations; optional guards + auto requestId replay verified'
    })

    // =====================================================================
    // 4. Owner authorization identity, bearer auth, failure order, disabled config
    // =====================================================================
    await test('owner identity + bearer token gate: missing/invalid/mismatch owner and bad token rejected before any native call; disabled config fails closed; failure order is stable', async () => {
      const before = nativeCounts()
      const valid = { sessionId: IDS.beta, ownerIdentity: OWNER, expectedTitle: TITLES.beta, expectedCwd: cwdB }

      // Bearer token remains real authentication: missing or wrong token -> 401 before anything else.
      const noToken = await rawPost(bridge, 'session-archive', valid, { token: null })
      assertError(noToken, 401, 'UNAUTHORIZED')
      const badToken = await rawPost(bridge, 'session-archive', valid, { token: 'f'.repeat(64) })
      assertError(badToken, 401, 'UNAUTHORIZED')

      // Missing / malformed owner label: absent/null => REQUIRED; empty/blank/non-string => INVALID.
      assertError(await sessionCall('session-archive', { sessionId: IDS.beta, expectedTitle: TITLES.beta }), 400, 'OWNER_IDENTITY_REQUIRED')
      assertError(await sessionCall('session-archive', { sessionId: IDS.beta, ownerIdentity: null }), 400, 'OWNER_IDENTITY_REQUIRED')
      assertError(await sessionCall('session-archive', { sessionId: IDS.beta, ownerIdentity: '' }), 400, 'OWNER_IDENTITY_INVALID')
      assertError(await sessionCall('session-archive', { sessionId: IDS.beta, ownerIdentity: '   ' }), 400, 'OWNER_IDENTITY_INVALID')
      assertError(await sessionCall('session-archive', { sessionId: IDS.beta, ownerIdentity: 42 }), 400, 'OWNER_IDENTITY_INVALID')
      assertError(await sessionCall('session-archive', { sessionId: IDS.beta, ownerIdentity: 'sm-bad\u0001owner' }), 400, 'OWNER_IDENTITY_INVALID')
      assertError(await sessionCall('session-unarchive', { sessionId: IDS.beta, ownerIdentity: 'synthetic-wrong-owner' }), 403, 'OWNER_IDENTITY_MISMATCH')

      // Failure order: payload shape/owner/requestId -> existing op/replay -> owner match -> lookup -> deny -> ...
      assertError(await sessionCall('session-archive', { ownerIdentity: 'synthetic-wrong-owner' }), 400, 'SESSION_ID_REQUIRED')
      // Owner match precedes expected-guard validation and target lookup.
      assertError(await sessionCall('session-archive', { sessionId: IDS.beta, ownerIdentity: 'synthetic-wrong-owner', expectedTitle: 7 }), 403, 'OWNER_IDENTITY_MISMATCH')
      assertError(await sessionCall('session-archive', { sessionId: 'session-sm-no-such', ownerIdentity: 'synthetic-wrong-owner' }), 403, 'OWNER_IDENTITY_MISMATCH')
      assertError(await sessionCall('session-archive', { sessionId: IDS.denyId, ownerIdentity: 'synthetic-wrong-owner' }), 403, 'OWNER_IDENTITY_MISMATCH')

      // requestId regex.
      for (const badId of ['short', 'has space id', 'r'.repeat(101), 'bad/slash-id']) {
        assertError(await sessionCall('session-archive', { ...valid, requestId: badId }), 400, 'BAD_REQUEST_ID')
      }

      assertNoNativeMutation(before, 'auth/owner/requestId rejections')

      // Disabled config: absent sessionManagement OR blank owner label => SESSION_MANAGEMENT_DISABLED before payload checks.
      for (const [label, smConfig] of [['absent', undefined], ['blank-owner', { ownerIdentity: '   ' }]]) {
        const dir = join(tmpRoot, `disabled-${label}`, 'data', 'dot-dsh-bridge')
        const disabledBridge = await startBridge(controller, {
          dataDir: dir,
          label: `disabled-${label}`,
          config: {
            ...(smConfig === undefined ? {} : { sessionManagement: smConfig }),
            allowedWorkspaceRoots: [allowedRoot],
          },
        })
        try {
          const status = await disabledBridge.call('status', {})
          assert.equal(status.status, 200, status.text)
          const sm = status.json.value.sessionManagement
          assert.equal(sm.enabled, false, `${label}: enabled`)
          assert.equal(sm.ownerIdentityConfigured, false, `${label}: ownerIdentityConfigured`)
          assert.equal(sm.archiveSupported, true, `${label}: archiveSupported should still report native capability`)
          assert.equal(sm.deleteSupported, false)
          assertError(await disabledBridge.call('session-archive', {}), 403, 'SESSION_MANAGEMENT_DISABLED')
          assertError(await disabledBridge.call('session-archive', valid), 403, 'SESSION_MANAGEMENT_DISABLED')
          assertError(await disabledBridge.call('session-unarchive', valid), 403, 'SESSION_MANAGEMENT_DISABLED')
          // Delete is refused even when management is disabled (no native/FS path exists at all).
          assertError(await disabledBridge.call('session-delete', {}), 501, 'SESSION_DELETE_UNSUPPORTED')
        } finally {
          disabledBridge.dispose()
        }
      }
      assertNoNativeMutation(before, 'disabled-config rejections')
      return 'missing/wrong bearer 401; owner required/invalid/mismatch; bad requestId; failure order verified; absent/blank config 403 SESSION_MANAGEMENT_DISABLED; 0 native mutations'
    })

    // =====================================================================
    // 5. Deny list, authorized workspace root, subagent rejection; apply to both archive and unarchive
    // =====================================================================
    await test('denySessionIds/denyTitles, unauthorized workspace cwd, and subagent targets are rejected with no native call; deny precedes expected guards and workspace auth precedes subagent', async () => {
      const before = nativeCounts()
      const owner = OWNER

      assertError(await sessionCall('session-archive', { sessionId: IDS.denyId, ownerIdentity: owner, expectedTitle: TITLES.denyId }), 403, 'TARGET_DENIED')
      assertError(await sessionCall('session-archive', { sessionId: IDS.denyId, ownerIdentity: owner, expectedTitle: 'sm-mismatch-title' }), 403, 'TARGET_DENIED') // deny before expected guards
      assertError(await sessionCall('session-archive', { sessionId: IDS.denyTitle, ownerIdentity: owner, expectedTitle: TITLES.denyTitle }), 403, 'TARGET_DENIED')
      assertError(await sessionCall('session-unarchive', { sessionId: IDS.denyId, ownerIdentity: owner }), 403, 'TARGET_DENIED')

      assertError(await sessionCall('session-archive', { sessionId: IDS.outside, ownerIdentity: owner, expectedCwd: cwdOutside }), 403, 'SESSION_TARGET_NOT_AUTHORIZED')
      assertError(await sessionCall('session-unarchive', { sessionId: IDS.outside, ownerIdentity: owner }), 403, 'SESSION_TARGET_NOT_AUTHORIZED')

      assertError(await sessionCall('session-archive', { sessionId: IDS.subagent, ownerIdentity: owner, expectedTitle: TITLES.subagent }), 403, 'SESSION_SUBAGENT_UNSUPPORTED')
      assertError(await sessionCall('session-archive', { sessionId: IDS.subagentParent, ownerIdentity: owner, expectedTitle: TITLES.subagentParent }), 403, 'SESSION_SUBAGENT_UNSUPPORTED')
      assertError(await sessionCall('session-unarchive', { sessionId: IDS.subagent, ownerIdentity: owner }), 403, 'SESSION_SUBAGENT_UNSUPPORTED')
      // Workspace authorization is checked before subagent rejection: outside cwd + subagent => not authorized.
      assertError(await sessionCall('session-archive', { sessionId: IDS.subagentOutside, ownerIdentity: owner }), 403, 'SESSION_TARGET_NOT_AUTHORIZED')

      assertNoNativeMutation(before, 'deny/scope/subagent rejections')
      assert.equal(controller.archivedSessionIds.includes(IDS.outside), false)
      assert.equal(controller.archivedSessionIds.includes(IDS.subagent), false)
      return 'deny by id/title, out-of-root cwd, subagent (origin+parent, parent-only) rejected; deny/workspace order verified; 0 native mutations'
    })

    // =====================================================================
    // 6. Active work protection: active/running rejection, nothing stopped; unarchive never stops
    // =====================================================================
    await test('archive refuses active work (turn, job+schedule) with SESSION_ACTIVE and never stops/cancels it; unarchive of a running session is allowed and leaves it running', async () => {
      const archivedBefore = controller.archivedSessionIds.slice()
      const cancelBefore = controller.cancelCalls.length
      const stopBefore = controller.stopActivityCalls.length

      // Running turn.
      const running = await sessionCall('session-archive', {
        sessionId: IDS.running, ownerIdentity: OWNER, expectedTitle: TITLES.running, expectedCwd: cwdA, requestId: id('sm-req-active-running'),
      })
      const runningError = assertError(running, 409, 'SESSION_ACTIVE')
      assert.deepEqual(runningError.details.activityKinds, ['turn'])
      assert.equal(runningError.details.sessionId, IDS.running)
      assert.equal(runningError.details.stopped, false)
      assert.equal(runningError.details.interrupted, false)
      assert.equal(runningError.details.native, true)
      assert.equal(JSON.stringify(runningError.details).includes('synthetic'), false, 'activity details expose kinds only, never job labels/items')
      const runningCall = controller.archiveCalls.at(-1)
      assert.equal(runningCall.sessionId, IDS.running)
      assert.equal(runningCall.stopActivity, false)
      assert.equal(runningCall.outcome, 'active-refused')
      assert.equal(controller.sessions.get(IDS.running).running, true, 'active turn was not stopped')
      assert.equal(controller.cancelCalls.length, cancelBefore, 'no cancel/stop was issued')
      assert.equal(controller.stopActivityCalls.length, stopBefore, 'stopActivity was never requested')
      assert.deepEqual(controller.archivedSessionIds, archivedBefore)

      // Non-running session with job + schedule activity (activity kinds only; no internal labels).
      const job = await sessionCall('session-archive', {
        sessionId: IDS.job, ownerIdentity: OWNER, expectedTitle: TITLES.job, expectedCwd: cwdA, requestId: id('sm-req-active-job'),
      })
      const jobError = assertError(job, 409, 'SESSION_ACTIVE')
      assert.deepEqual(jobError.details.activityKinds, ['job', 'schedule'])
      assert.equal(jobError.details.stopped, false)
      assert.equal(jobError.details.interrupted, false)
      assert.equal(job.text.includes('synthetic internal job label'), false, 'internal job labels must not leak')
      assert.equal(job.text.includes('synthetic-job-1'), false)
      assert.equal(job.text.includes('synthetic internal schedule label'), false)
      assert.equal(controller.sessions.get(IDS.job).activity.length, 2, 'job/schedule activity was not stopped')
      assert.equal(controller.sessions.get(IDS.job).running, false)
      assert.deepEqual(controller.archivedSessionIds, archivedBefore)
      assert.equal(controller.cancelCalls.length, cancelBefore)
      assert.equal(controller.stopActivityCalls.length, stopBefore)

      // Unarchive accepts a known non-archived running session as an idempotent no-op; it keeps running.
      const unarchiveRunning = await sessionCall('session-unarchive', {
        sessionId: IDS.running, ownerIdentity: OWNER, expectedTitle: TITLES.running, requestId: id('sm-req-unarchive-running'),
      })
      assert.equal(unarchiveRunning.status, 200, unarchiveRunning.text)
      assertSessionResult(unarchiveRunning.json.value, {
        action: 'unarchive', sessionId: IDS.running, title: TITLES.running, cwd: cwdA,
        archived: false, beforeArchived: false, changed: false, alreadyInState: true, replayed: false,
        verified: true, nativeCalled: false, nativeMethod: null, expectedTitle: TITLES.running,
      })
      assert.equal(controller.sessions.get(IDS.running).running, true, 'unarchive no-op must not stop the active turn')
      assert.equal(controller.cancelCalls.length, cancelBefore)
      assert.equal(controller.stopActivityCalls.length, stopBefore)

      // Unarchive a running session that IS archived: native unarchive is called; work is never stopped.
      const unarchiveArchived = await sessionCall('session-unarchive', {
        sessionId: IDS.runningArchived, ownerIdentity: OWNER, expectedTitle: TITLES.runningArchived, requestId: id('sm-req-unarchive-running-archived'),
      })
      assert.equal(unarchiveArchived.status, 200, unarchiveArchived.text)
      assertSessionResult(unarchiveArchived.json.value, {
        action: 'unarchive', sessionId: IDS.runningArchived, title: TITLES.runningArchived, cwd: cwdA,
        archived: false, beforeArchived: true, changed: true, alreadyInState: false, replayed: false,
        verified: true, nativeCalled: true, nativeMethod: 'unarchiveSession', expectedTitle: TITLES.runningArchived,
      })
      assert.equal(controller.sessions.get(IDS.runningArchived).running, true, 'unarchive must not stop the running turn')
      assert.equal(controller.cancelCalls.length, cancelBefore)
      assert.equal(controller.stopActivityCalls.length, stopBefore)
      assert.equal(controller.archivedSessionIds.includes(IDS.runningArchived), false)
      assert.equal(unarchiveArchived.json.value.verification.archiveSetSize, controller.archivedSessionIds.length)

      assert.equal(controller.archiveCalls.every((item) => item.stopActivity !== true), true)
      assert.equal(controller.stopActivityCalls.length, 0)
      assert.equal(controller.cancelCalls.length, 0)
      return 'turn + job/schedule active rejected with kinds only; running/activity unchanged; unarchive running archived allowed without stop; 0 stopActivity/cancel'
    })

    // =====================================================================
    // 7. Idempotency: already-in-state no native call, replay, in-flight dedupe, conflicts, drift
    // =====================================================================
    await test('idempotent same-state requests skip native; same requestId+payload replays without re-applying; concurrent same-ID joins; same-owner conflicting payload/action/session -> 409 REQUEST_ID_CONFLICT, different owner identity -> 403 OWNER_IDENTITY_MISMATCH; state drift is reported verified:false', async () => {
      const before = nativeCounts()

      // Already archived + NEW requestId: no native call at all; changed:false, alreadyInState:true.
      const alreadyArchived = await sessionCall('session-archive', {
        sessionId: IDS.preA, ownerIdentity: OWNER, expectedTitle: TITLES.preA, expectedCwd: cwdA, requestId: id('sm-req-already-archived'),
      })
      assert.equal(alreadyArchived.status, 200, alreadyArchived.text)
      assertSessionResult(alreadyArchived.json.value, {
        action: 'archive', sessionId: IDS.preA, title: TITLES.preA, cwd: cwdA,
        archived: true, beforeArchived: true, changed: false, alreadyInState: true, replayed: false,
        verified: true, nativeCalled: false, nativeMethod: null, expectedTitle: TITLES.preA, expectedCwd: cwdA,
      })
      assertNoArchiveSetLeak(alreadyArchived, [IDS.preA])
      assertNoNativeMutation(before, 'archive already-archived (new requestId)')

      // Known non-archived unarchive + NEW requestId: no native call.
      const alreadyUnarchived = await sessionCall('session-unarchive', {
        sessionId: IDS.beta, ownerIdentity: OWNER, expectedTitle: TITLES.beta, requestId: id('sm-req-already-unarchived'),
      })
      assert.equal(alreadyUnarchived.status, 200, alreadyUnarchived.text)
      assertSessionResult(alreadyUnarchived.json.value, {
        action: 'unarchive', sessionId: IDS.beta, title: TITLES.beta, cwd: cwdA,
        archived: false, beforeArchived: false, changed: false, alreadyInState: true, replayed: false,
        verified: true, nativeCalled: false, nativeMethod: null, expectedTitle: TITLES.beta,
      })
      assertNoNativeMutation(before, 'unarchive non-archived (new requestId)')

      // Archive with explicit requestId; replay must not re-apply native.
      const requestId = id('sm-req-replay')
      const payload = { sessionId: IDS.replay, ownerIdentity: OWNER, expectedTitle: TITLES.replay, expectedCwd: cwdA, requestId }
      const first = await sessionCall('session-archive', payload)
      assert.equal(first.status, 200, first.text)
      assertSessionResult(first.json.value, {
        action: 'archive', requestId, sessionId: IDS.replay, title: TITLES.replay, cwd: cwdA,
        archived: true, beforeArchived: false, changed: true, alreadyInState: false, replayed: false,
        verified: true, nativeCalled: true, nativeMethod: 'archiveSession', expectedTitle: TITLES.replay, expectedCwd: cwdA,
      })
      const callsAfterFirst = controller.archiveCalls.filter((item) => item.sessionId === IDS.replay).length
      assert.equal(callsAfterFirst, 1)
      assert.equal(controller.archivedSessionIds.includes(IDS.replay), true)

      const replay = await sessionCall('session-archive', payload)
      assert.equal(replay.status, 200, replay.text)
      // Replay returns the stored original before-state and the current after-state; changed:false marks no re-apply.
      assertSessionResult(replay.json.value, {
        action: 'archive', requestId, sessionId: IDS.replay, title: TITLES.replay, cwd: cwdA,
        archived: true, beforeArchived: false, changed: false, alreadyInState: true, replayed: true,
        verified: true, nativeCalled: false, nativeMethod: null, expectedTitle: TITLES.replay, expectedCwd: cwdA,
      })
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.replay).length, callsAfterFirst, 'completed replay must not call native again')
      assert.equal(controller.archivedSessionIds.filter((sid) => sid === IDS.replay).length, 1)

      // Conflicts: same requestId, same owner, different payload/action/session -> 409 REQUEST_ID_CONFLICT.
      const conflictsBefore = nativeCounts()
      assertError(await sessionCall('session-archive', { ...payload, expectedTitle: TITLES.beta }), 409, 'REQUEST_ID_CONFLICT')
      assertError(await sessionCall('session-archive', { ...payload, expectedCwd: cwdB }), 409, 'REQUEST_ID_CONFLICT')
      assertError(await sessionCall('session-archive', { ...payload, sessionId: IDS.beta, expectedTitle: TITLES.beta }), 409, 'REQUEST_ID_CONFLICT')
      assertError(await sessionCall('session-unarchive', { sessionId: IDS.replay, ownerIdentity: OWNER, expectedTitle: TITLES.replay, requestId }), 409, 'REQUEST_ID_CONFLICT')
      // Identity conflict: reusing a requestId with a DIFFERENT owner identity is still rejected — the owner
      // authorization gate runs before any record/state is disclosed, so this is 403 OWNER_IDENTITY_MISMATCH
      // (a conflicting identity is never accepted and never mutates native state).
      assertError(await sessionCall('session-archive', { ...payload, ownerIdentity: OTHER_OWNER }), 403, 'OWNER_IDENTITY_MISMATCH')
      assertNoNativeMutation(conflictsBefore, 'requestId conflicts')

      // In-flight same-ID join: one native call, one leader + one deduplicated joiner.
      const inflightCallsBefore = controller.archiveCalls.filter((item) => item.sessionId === IDS.inflight).length
      const gate = controller.holdNextArchive()
      const inflightRequestId = id('sm-req-inflight')
      const inflightPayload = { sessionId: IDS.inflight, ownerIdentity: OWNER, expectedTitle: TITLES.inflight, expectedCwd: cwdA, requestId: inflightRequestId }
      const leaderPromise = sessionCall('session-archive', inflightPayload)
      await gate.entered
      const joinerPromise = sessionCall('session-archive', inflightPayload)
      await sleep(250)
      gate.release()
      const [leader, joiner] = await Promise.all([leaderPromise, joinerPromise])
      assert.equal(leader.status, 200, leader.text)
      assert.equal(joiner.status, 200, joiner.text)
      const leaderValue = leader.json.value
      const joinerValue = joiner.json.value
      assert.equal(leaderValue.archived, true)
      assert.equal(joinerValue.archived, true)
      assert.equal(leaderValue.verified, true)
      assert.equal(joinerValue.verified, true)
      assert.equal(leaderValue.replayed, false)
      assert.equal(leaderValue.deduplicated, false)
      assert.equal(leaderValue.changed, true)
      assert.equal(joinerValue.replayed, true, 'in-flight joiner reports replayed:true')
      assert.equal(joinerValue.deduplicated, true, 'in-flight joiner reports deduplicated:true')
      assert.equal(leaderValue.native.called, true, 'leader invoked the native archive method')
      assert.equal(leaderValue.native.method, 'archiveSession')
      assert.equal(joinerValue.native.called, false, 'joiner did not itself invoke the native method')
      assert.equal(joinerValue.native.method, null, 'joiner reports no native method of its own')
      assert.equal(joinerValue.native.stopActivity, false)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.inflight).length, inflightCallsBefore + 1, 'in-flight join must produce exactly one native archive call')
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.inflight).length, 1)
      assert.equal(controller.archivedSessionIds.filter((sid) => sid === IDS.inflight).length, 1)

      // State drift: archive is completed, then native state is changed outside the bridge; replay must not
      // re-apply and must report verified:false with a state_drift_after_replay warning.
      const driftRequestId = id('sm-req-drift')
      const driftPayload = { sessionId: IDS.drift, ownerIdentity: OWNER, expectedTitle: TITLES.drift, expectedCwd: cwdA, requestId: driftRequestId }
      const driftFirst = await sessionCall('session-archive', driftPayload)
      assert.equal(driftFirst.status, 200, driftFirst.text)
      assert.equal(driftFirst.json.value.archived, true)
      const driftCalls = controller.archiveCalls.filter((item) => item.sessionId === IDS.drift).length
      await controller.workspaceRegistry.unarchiveSession(IDS.drift) // synthetic external drift, direct native call
      assert.equal(controller.archivedSessionIds.includes(IDS.drift), false)
      const driftReplay = await sessionCall('session-archive', driftPayload)
      assert.equal(driftReplay.status, 200, driftReplay.text)
      const drifted = driftReplay.json.value
      assert.equal(drifted.replayed, true)
      assert.equal(drifted.changed, false)
      assert.equal(drifted.verified, false, 'drifted replay must not claim verification')
      assert.equal(drifted.verification.verified, false)
      assert.equal(drifted.verification.archived, false)
      assert.equal(drifted.archived, false)
      assert.equal(drifted.native.called, false)
      assert.equal(drifted.warnings.some((item) => JSON.stringify(item).includes('state_drift_after_replay')), true, `drift warning expected: ${JSON.stringify(drifted.warnings)}`)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.drift).length, driftCalls, 'drift replay must not re-apply native archive')
      assert.equal(controller.archivedSessionIds.includes(IDS.drift), false, 'drift replay must not re-apply the archived state')
      return 'already-in-state skipped native; completed replay no re-apply; in-flight join = 1 native call/replayed+deduplicated; 4 same-owner conflict variants 409 + different-owner 403; drift replay verified:false + state_drift_after_replay'
    })

    // =====================================================================
    // 8. Uncertain/recovery state machine (native throw before/after write, retry, terminal, readback failure)
    // =====================================================================
    await test('uncertain recovery: native throw -> 502 UNCERTAIN; replay does readback + at most one bounded retry (recovered:true); post-write throw verified with warning; retry failure terminal; readback failure never retries native', async () => {
      // (a)+(b) Throw before write + readback NOT desired -> uncertain; replay performs exactly one retry and recovers.
      const retryRequestId = id('sm-req-uncertain-retry')
      const retryPayload = { sessionId: IDS.uncertainRetry, ownerIdentity: OWNER, expectedTitle: TITLES.uncertainRetry, expectedCwd: cwdA, requestId: retryRequestId }
      controller.faults.archive = { mode: 'before' }
      const first = await sessionCall('session-archive', retryPayload)
      const firstError = assertError(first, 502, 'SESSION_ARCHIVE_UNCERTAIN')
      assert.equal(firstError.details.requestId, retryRequestId)
      assert.equal(firstError.details.sessionId, IDS.uncertainRetry)
      assert.equal(firstError.details.state, 'uncertain')
      assert.equal(firstError.details.uncertain, true)
      assert.equal(firstError.details.replayed, false)
      assert.equal(firstError.details.changed, false)
      assert.equal(firstError.details.verified, false)
      assert.equal(firstError.details.native.called, true)
      assert.equal(firstError.details.native.service, 'workspaceRegistry')
      assert.equal(firstError.details.native.stopActivity, false)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.uncertainRetry).length, 1)
      assert.equal(controller.archivedSessionIds.includes(IDS.uncertainRetry), false)

      const retried = await sessionCall('session-archive', retryPayload)
      assert.equal(retried.status, 200, retried.text)
      assertSessionResult(retried.json.value, {
        action: 'archive', requestId: retryRequestId, sessionId: IDS.uncertainRetry, title: TITLES.uncertainRetry, cwd: cwdA,
        archived: true, beforeArchived: false, changed: true, alreadyInState: false, replayed: true,
        recovered: true, verified: true, nativeCalled: true, nativeMethod: 'archiveSession',
        expectedTitle: TITLES.uncertainRetry, expectedCwd: cwdA,
      })
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.uncertainRetry).length, 2, 'exactly one bounded native retry')

      const retriedAgain = await sessionCall('session-archive', retryPayload)
      assert.equal(retriedAgain.status, 200, retriedAgain.text)
      assert.equal(retriedAgain.json.value.replayed, true)
      assert.equal(retriedAgain.json.value.changed, false)
      assert.equal(retriedAgain.json.value.alreadyInState, true)
      assert.equal(retriedAgain.json.value.verified, true)
      assert.equal(retriedAgain.json.value.native.called, false)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.uncertainRetry).length, 2, 'no further native calls after recovery')

      // (c) Throw AFTER the native write: first call verifies via readback and succeeds with a warning; replay is a no-op.
      const afterRequestId = id('sm-req-uncertain-after')
      const afterPayload = { sessionId: IDS.uncertainAfter, ownerIdentity: OWNER, expectedTitle: TITLES.uncertainAfter, expectedCwd: cwdB, requestId: afterRequestId }
      controller.faults.archive = { mode: 'after' }
      const afterFirst = await sessionCall('session-archive', afterPayload)
      assert.equal(afterFirst.status, 200, afterFirst.text)
      assertSessionResult(afterFirst.json.value, {
        action: 'archive', requestId: afterRequestId, sessionId: IDS.uncertainAfter, title: TITLES.uncertainAfter, cwd: cwdB,
        archived: true, beforeArchived: false, changed: true, alreadyInState: false, replayed: false,
        recovered: true, verified: true, nativeCalled: true, nativeMethod: 'archiveSession',
        expectedTitle: TITLES.uncertainAfter, expectedCwd: cwdB,
      })
      assert.equal(afterFirst.json.value.warnings.some((item) => JSON.stringify(item).includes('native_error_after_write_verified')), true, `post-write warning expected: ${JSON.stringify(afterFirst.json.value.warnings)}`)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.uncertainAfter).length, 1)
      assert.equal(controller.archivedSessionIds.includes(IDS.uncertainAfter), true)

      const afterReplay = await sessionCall('session-archive', afterPayload)
      assert.equal(afterReplay.status, 200, afterReplay.text)
      assertSessionResult(afterReplay.json.value, {
        action: 'archive', requestId: afterRequestId, sessionId: IDS.uncertainAfter, title: TITLES.uncertainAfter, cwd: cwdB,
        archived: true, beforeArchived: false, changed: false, alreadyInState: true, replayed: true,
        recovered: true, verified: true, nativeCalled: false, nativeMethod: null,
        expectedTitle: TITLES.uncertainAfter, expectedCwd: cwdB,
      })
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.uncertainAfter).length, 1, 'after-write recovery replay must not call native again')

      // (d) Retry also throws + readback NOT desired -> terminal FAILED; later replays return the same error with no more native calls.
      const terminalRequestId = id('sm-req-uncertain-terminal')
      const terminalPayload = { sessionId: IDS.uncertainTerminal, ownerIdentity: OWNER, expectedTitle: TITLES.uncertainTerminal, requestId: terminalRequestId }
      controller.faults.archive = { mode: 'before' }
      const terminalFirst = await sessionCall('session-archive', terminalPayload)
      assertError(terminalFirst, 502, 'SESSION_ARCHIVE_UNCERTAIN')
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.uncertainTerminal).length, 1)
      controller.faults.archive = { mode: 'before' }
      const terminalRetry = await sessionCall('session-archive', terminalPayload)
      const terminalError = assertError(terminalRetry, 502, 'SESSION_ARCHIVE_FAILED')
      assert.equal(terminalError.details.state, 'failed')
      assert.equal(terminalError.details.changed, false)
      assert.equal(terminalError.details.verified, false)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.uncertainTerminal).length, 2)
      assert.equal(controller.archivedSessionIds.includes(IDS.uncertainTerminal), false)
      const terminalReplay = await sessionCall('session-archive', terminalPayload)
      const terminalReplayError = assertError(terminalReplay, 502, 'SESSION_ARCHIVE_FAILED')
      assert.equal(terminalReplayError.details.state, 'failed')
      assert.equal(terminalReplayError.details.replayed, true)
      assert.equal(terminalReplayError.details.changed, false)
      assert.equal(terminalReplayError.details.verified, false)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.uncertainTerminal).length, 2, 'terminal failed replay must not retry native')
      assert.equal(controller.archivedSessionIds.includes(IDS.uncertainTerminal), false)

      // (e) Post-native readback throws -> UNCERTAIN; while readback still throws, replay does NOT retry native;
      //     once readback works and shows the desired state, replay finalizes recovered:true with no extra native call.
      const readbackRequestId = id('sm-req-readback-fail')
      const readbackPayload = { sessionId: IDS.readbackFail, ownerIdentity: OWNER, expectedTitle: TITLES.readbackFail, requestId: readbackRequestId }
      controller.faults.archivedReadAfterArchive = { error: { code: 'EIO', message: 'synthetic readback failure' } }
      const readbackFirst = await sessionCall('session-archive', readbackPayload)
      const readbackError = assertError(readbackFirst, 502, 'SESSION_ARCHIVE_UNCERTAIN')
      assert.equal(readbackError.details.state, 'uncertain')
      assert.equal(readbackError.details.uncertain, true)
      assert.equal(readbackError.details.changed, false)
      assert.equal(readbackError.details.verified, false)
      assert.equal(readbackError.details.native.called, true)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.readbackFail).length, 1)
      assert.equal(controller.archivedSessionIds.includes(IDS.readbackFail), true, 'native write happened before the readback failure')

      controller.faults.archivedRead = { error: { code: 'EIO', message: 'synthetic readback failure' } }
      const readbackReplay = await sessionCall('session-archive', readbackPayload)
      const readbackReplayError = assertError(readbackReplay, 502, 'SESSION_ARCHIVE_UNCERTAIN')
      assert.equal(readbackReplayError.details.state, 'uncertain')
      assert.equal(readbackReplayError.details.replayed, true)
      assert.equal(readbackReplayError.details.changed, false)
      assert.equal(readbackReplayError.details.verified, false)
      assert.equal(readbackReplayError.details.native.called, false, 'no native retry while readback throws')
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.readbackFail).length, 1, 'no native retry while readback throws')

      const readbackRecovered = await sessionCall('session-archive', readbackPayload)
      assert.equal(readbackRecovered.status, 200, readbackRecovered.text)
      const readbackValue = readbackRecovered.json.value
      assert.equal(readbackValue.replayed, true)
      assert.equal(readbackValue.recovered, true)
      assert.equal(readbackValue.verified, true)
      assert.equal(readbackValue.archived, true)
      // The prior native write changed the state (stored before=false -> current true), so recovery reports changed:true.
      assert.equal(readbackValue.changed, true)
      assert.equal(readbackValue.before.archived, false)
      assert.equal(readbackValue.after.archived, true)
      assert.equal(readbackValue.native.called, false)
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.readbackFail).length, 1, 'readback-only recovery must not retry native')

      // (f) Unarchive follows the same state machine: throw before write -> UNCERTAIN, replay retries once and recovers.
      const unarchiveRequestId = id('sm-req-uncertain-unarchive')
      const unarchivePayload = { sessionId: IDS.uncertainUnarchive, ownerIdentity: OWNER, expectedTitle: TITLES.uncertainUnarchive, requestId: unarchiveRequestId }
      controller.faults.unarchive = { mode: 'before' }
      const unarchiveFirst = await sessionCall('session-unarchive', unarchivePayload)
      const unarchiveError = assertError(unarchiveFirst, 502, 'SESSION_UNARCHIVE_UNCERTAIN')
      assert.equal(unarchiveError.details.state, 'uncertain')
      assert.equal(unarchiveError.details.uncertain, true)
      assert.equal(unarchiveError.details.changed, false)
      assert.equal(unarchiveError.details.verified, false)
      assert.equal(unarchiveError.details.native.called, true)
      assert.equal(controller.unarchiveCalls.filter((item) => item.sessionId === IDS.uncertainUnarchive).length, 1)
      assert.equal(controller.archivedSessionIds.includes(IDS.uncertainUnarchive), true)
      const unarchiveRetry = await sessionCall('session-unarchive', unarchivePayload)
      assert.equal(unarchiveRetry.status, 200, unarchiveRetry.text)
      assertSessionResult(unarchiveRetry.json.value, {
        action: 'unarchive', requestId: unarchiveRequestId, sessionId: IDS.uncertainUnarchive, title: TITLES.uncertainUnarchive, cwd: cwdA,
        archived: false, beforeArchived: true, changed: true, alreadyInState: false, replayed: true,
        recovered: true, verified: true, nativeCalled: true, nativeMethod: 'unarchiveSession', expectedTitle: TITLES.uncertainUnarchive,
      })
      assert.equal(controller.unarchiveCalls.filter((item) => item.sessionId === IDS.uncertainUnarchive).length, 2)
      assert.equal(controller.archivedSessionIds.includes(IDS.uncertainUnarchive), false)

      // (g) Initial lookup / before-state read failures: 502 SESSION_LOOKUP_FAILED, no native mutation.
      const lookupRequestId = id('sm-req-lookup-fail')
      const lookupPayload = { sessionId: IDS.lookupFail, ownerIdentity: OWNER, expectedTitle: TITLES.lookupFail, requestId: lookupRequestId }
      controller.faults.list = { error: { code: 'EIO', message: 'synthetic list failure' } }
      const listFail = await sessionCall('session-archive', lookupPayload)
      assertError(listFail, 502, 'SESSION_LOOKUP_FAILED')
      const archiveCallsAfterListFail = controller.archiveCalls.filter((item) => item.sessionId === IDS.lookupFail).length
      assert.equal(archiveCallsAfterListFail, 0)
      controller.faults.archivedRead = { error: { code: 'EIO', message: 'synthetic archived-set failure' } }
      const readFail = await sessionCall('session-archive', lookupPayload)
      assertError(readFail, 502, 'SESSION_LOOKUP_FAILED')
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.lookupFail).length, 0, 'before-state read failure must not reach native archive')
      assert.equal(controller.archivedSessionIds.includes(IDS.lookupFail), false)

      return 'before-write throw -> UNCERTAIN then one retry recovered; after-write throw -> verified+warning then replay no-op; retry failure terminal (no extra calls); readback throw -> no retry while failing, readback-only recovery; unarchive uncertain recovered; lookup failures 0 native'
    })

    // =====================================================================
    // 9. Archived sessions: send/control mutations refused; reads allowed; unarchive restores send
    // =====================================================================
    await test('send and all control mutations on an archived session return 409 SESSION_ARCHIVED before prompt/native; read-only session/history/queue still work; unarchive restores send', async () => {
      const archiveRequestId = id('sm-req-archive-send-target')
      const archived = await sessionCall('session-archive', {
        sessionId: IDS.sendArchived, ownerIdentity: OWNER, expectedTitle: TITLES.sendArchived, expectedCwd: cwdA, requestId: archiveRequestId,
      })
      assert.equal(archived.status, 200, archived.text)
      assert.equal(archived.json.value.archived, true)

      const before = nativeCounts()
      const send = await call('send', {
        target: IDS.sendArchived, requestId: id('sm-req-send-archived'), text: 'synthetic archived send', waitSeconds: 0,
      })
      const sendError = assertError(send, 409, 'SESSION_ARCHIVED')
      assert.equal(sendError.details.sessionId, IDS.sendArchived)
      assert.equal(send.text.includes('synthetic archived send'), false, 'refusal must not echo message text')

      for (const [action, extra] of [
        ['queue', { text: 'synthetic archived control' }],
        ['steer', { text: 'synthetic archived control', expectedTurn: 1 }],
        ['stop', { expectedTurn: 1 }],
        ['pause', {}],
      ]) {
        const control = await call('control', {
          requestId: id(`sm-req-control-${action}-archived`), action, target: IDS.sendArchived, waitSeconds: 0, ...extra,
        })
        const controlError = assertError(control, 409, 'SESSION_ARCHIVED')
        assert.equal(controlError.details.sessionId, IDS.sendArchived)
      }
      assertNoNativeMutation(before, 'send/control on archived session')

      // Read-only operations remain available and report archived:true.
      const sessionRead = await call('session', { target: IDS.sendArchived })
      assert.equal(sessionRead.status, 200, sessionRead.text)
      assert.equal(sessionRead.json.value.session.archived, true)
      const historyRead = await call('history', { target: IDS.sendArchived })
      assert.equal(historyRead.status, 200, historyRead.text)
      const queueRead = await call('queue', { target: IDS.sendArchived })
      assert.equal(queueRead.status, 200, queueRead.text)
      const resolveRead = await call('resolve', { target: IDS.sendArchived })
      assert.equal(resolveRead.status, 200, resolveRead.text)
      assert.equal(resolveRead.json.value.session.archived, true)
      assertNoNativeMutation(before, 'read-only calls on archived session')

      // Unarchive restores normal send.
      const unarchived = await sessionCall('session-unarchive', {
        sessionId: IDS.sendArchived, ownerIdentity: OWNER, expectedTitle: TITLES.sendArchived, expectedCwd: cwdA, requestId: id('sm-req-unarchive-send-target'),
      })
      assert.equal(unarchived.status, 200, unarchived.text)
      assertSessionResult(unarchived.json.value, {
        action: 'unarchive', sessionId: IDS.sendArchived, title: TITLES.sendArchived, cwd: cwdA,
        archived: false, beforeArchived: true, changed: true, alreadyInState: false, replayed: false,
        verified: true, nativeCalled: true, nativeMethod: 'unarchiveSession', expectedTitle: TITLES.sendArchived, expectedCwd: cwdA,
      })
      const sendAfter = await call('send', {
        target: IDS.sendArchived, requestId: id('sm-req-send-after-unarchive'), text: 'synthetic post-unarchive send', waitSeconds: 0,
      })
      assert.equal(sendAfter.status, 200, sendAfter.text)
      assert.equal(sendAfter.json.value.status, 'accepted')
      assert.equal(controller.promptCalls.length, 1, 'only the post-unarchive send reached native prompt')
      assert.equal(controller.promptCalls[0].sessionId, IDS.sendArchived)
      assert.equal(controller.sessions.get(IDS.sendArchived).running, false)
      return 'archived send + queue/steer/stop/pause refused 409 SESSION_ARCHIVED with zero prompt; session/history/queue/resolve readable; unarchive restores send (1 prompt)'
    })

    // =====================================================================
    // 10. Delete refusal: 501 always, zero native/list/FS, audit, session store untouched
    // =====================================================================
    await test('session-delete is an explicit 501 SESSION_DELETE_UNSUPPORTED refusal for every valid JSON body: zero native/list calls, zero filesystem/session-store changes, no GUI/ACP fallback, audit line only', async () => {
      const before = nativeCounts()
      const listBefore = controller.listCalls.length
      const inspectBefore = controller.inspectCalls.length
      const auditBefore = readAuditLines(mainDataDir).length
      const archivedBeforeDelete = controller.archivedSessionIds.slice()
      const titleBeforeDelete = controller.sessions.get(IDS.deleteGuard).title
      const cwdBeforeDelete = controller.sessions.get(IDS.deleteGuard).cwd
      const bodies = [
        {},
        { sessionId: IDS.deleteGuard, ownerIdentity: OWNER, expectedTitle: TITLES.deleteGuard, expectedCwd: cwdA },
        { sessionId: IDS.deleteGuard, ownerIdentity: 'synthetic-wrong-owner', confirm: 'DELETE', acknowledgeIrreversible: true },
        { target: IDS.deleteGuard, ownerIdentity: OWNER, secondVerification: true },
      ]
      for (const body of bodies) {
        const res = await call('session-delete', body)
        const error = assertError(res, 501, 'SESSION_DELETE_UNSUPPORTED')
        // Refusal details must unambiguously state no native/FS/GUI/ACP deletion happened and point to archive.
        assert.equal(error.details.available, false)
        assert.equal(error.details.nativeApi, null)
        assert.equal(error.details.deleted, false)
        assert.equal(error.details.filesystemTouched, false)
        assert.equal(error.details.guiOrAcpFallback, false)
        assert.equal(Array.isArray(error.details.alternatives), true)
        assert.equal(error.details.alternatives.includes('/v1/session-archive'), true)
        assert.equal(error.details.alternatives.some((alt) => /delete/i.test(String(alt))), false, 'no delete alternative may be offered')
        if (error.details.nativeSessionDelete !== undefined) assert.equal(error.details.nativeSessionDelete, false)
        assert.equal(res.text.includes(bridge.token), false)
        assert.equal(hasArchiveSetField(res.text), false)
      }
      // A JSON array is not a valid object body -> generic 400 BAD_JSON before the handler; still nothing happens.
      assertError(await call('session-delete', []), 400, 'BAD_JSON')

      // No native method was invoked (not even list/inspect), and the fake exposes no session-delete API at all.
      assertNoNativeMutation(before, 'delete refusal')
      assert.equal(controller.listCalls.length, listBefore, 'delete refusal must not even list native sessions')
      assert.equal(controller.inspectCalls.length, inspectBefore, 'delete refusal must not inspect native sessions')
      assert.equal(controller.deletedAnything, 0)
      assert.equal(typeof controller.deleteSession, 'undefined')
      assert.equal(typeof controller.removeSession, 'undefined')
      assert.equal(typeof controller.destroySession, 'undefined')
      assert.equal(typeof controller.workspaceRegistry.deleteSession, 'undefined')
      assert.equal(typeof controller.workspaceRegistry.removeSession, 'undefined')
      assert.equal(typeof controller.workspaceRegistry.delete, 'undefined')
      // The only delete-shaped fake method is workspace-registration deletion and it was never called.
      assert.equal(typeof controller.workspaceRegistry.deleteWorkspaceRegistration, 'function')

      // Session ids, session dirs, native session-store files, workspace files and archived state are untouched.
      assert.equal(controller.sessions.has(IDS.deleteGuard), true)
      assert.equal(controller.sessions.get(IDS.deleteGuard).title, titleBeforeDelete)
      assert.equal(controller.sessions.get(IDS.deleteGuard).cwd, cwdBeforeDelete)
      assert.deepEqual(controller.archivedSessionIds, archivedBeforeDelete, 'delete refusal must not change archived state')
      assert.deepEqual(snapshotTree(nativeStoreDir), initialNativeTree, 'native session store files must be untouched')
      assert.deepEqual(snapshotTree(allowedRoot), initialWorkspaceTree, 'workspace files must be untouched')

      const audit = readAuditLines(mainDataDir)
      assert.ok(audit.length > auditBefore, 'delete refusal should be audited')
      const deleteLines = audit.slice(auditBefore).filter((line) => line.action === 'session-delete')
      // Each refused body is audited by the handler and again by the generic HTTP error audit; all lines are
      // metadata-only refusal records (no deletion action, no raw payload), so count >= one per body.
      assert.ok(deleteLines.length >= 4, `each refused delete body should be audited: ${deleteLines.length}`)
      for (const line of deleteLines) {
        assert.equal(line.outcome, 'error')
        assert.equal(line.errorCode, 'SESSION_DELETE_UNSUPPORTED')
        assert.equal(line.title, undefined)
        assert.equal(line.cwd, undefined)
        assert.equal(line.ownerIdentity, undefined)
        assert.equal(line.confirm, undefined)
      }
      assert.equal(audit.slice(auditBefore).some((line) => line.action === 'session-delete' && line.outcome === 'ok'), false, 'no delete success may ever be audited')
      return '4 delete bodies + JSON array refused (501/400), details assert no native/FS/GUI/ACP deletion + archive alternative, 0 native/list/inspect calls, 0 FS changes, audit error lines only'
    })

    // =====================================================================
    // 11. CLI smoke (real client): archive/unarchive/list filters/delete local refusal; token never printed
    // =====================================================================
    await test('client CLI smoke: archive/unarchive send flat contract fields and exit 0 only on verified:true; list --include-archived/--archived-only; delete refuses locally with SESSION_DELETE_UNSUPPORTED without touching bridge/native/FS; token never printed', async () => {
      const env = { DSH_HOME: join(tmpRoot, 'dsh-home'), DSH_DOT_BRIDGE_DIR: mainDataDir }
      const before = nativeCounts()
      const archiveCallsBefore = controller.archiveCalls.filter((item) => item.sessionId === IDS.cliTarget).length

      const cliArchive = await runClient([
        'archive', '--id', IDS.cliTarget, '--owner', OWNER,
        '--expect-title', TITLES.cliTarget, '--expect-cwd', cwdA,
        '--request-id', id('sm-req-cli-archive'),
      ], env)
      assert.equal(cliArchive.code, 0, `cli archive failed: ${cliArchive.stdout}\n${cliArchive.stderr}`)
      assert.ok(cliArchive.parsed, `cli archive stdout must be JSON: ${cliArchive.stdout}`)
      assert.equal(cliArchive.parsed.ok, true)
      assert.equal(cliArchive.parsed.command, 'archive')
      assert.equal(cliArchive.parsed.clientVersion, 5)
      assert.equal(cliArchive.parsed.action, 'archive')
      assert.equal(cliArchive.parsed.sessionId, IDS.cliTarget)
      assert.equal(cliArchive.parsed.archived, true)
      assert.equal(cliArchive.parsed.changed, true)
      assert.equal(cliArchive.parsed.verified, true)
      assert.equal(cliArchive.parsed.verification.verified, true)
      assert.equal(cliArchive.parsed.native.called, true)
      assert.equal(cliArchive.parsed.native.stopActivity, false)
      assert.equal(cliArchive.stdout.includes(bridge.token) || cliArchive.stderr.includes(bridge.token), false, 'CLI must never print the token')
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.cliTarget).length, archiveCallsBefore + 1)
      assert.equal(controller.archivedSessionIds.includes(IDS.cliTarget), true)

      const cliDefaultList = await runClient(['list'], env)
      assert.equal(cliDefaultList.code, 0, cliDefaultList.stderr || cliDefaultList.stdout)
      assert.equal(cliDefaultList.parsed.sessions.some((row) => row.sessionId === IDS.cliTarget), false, 'default CLI list hides archived')
      assert.equal(cliDefaultList.parsed.archivedCount, controller.archivedSessionIds.length)

      const cliInclude = await runClient(['list', '--include-archived'], env)
      assert.equal(cliInclude.code, 0, cliInclude.stderr || cliInclude.stdout)
      const includedRow = cliInclude.parsed.sessions.find((row) => row.sessionId === IDS.cliTarget)
      assert.ok(includedRow, '--include-archived must include the archived target')
      assert.equal(includedRow.archived, true)

      const cliArchivedOnly = await runClient(['list', '--archived-only'], env)
      assert.equal(cliArchivedOnly.code, 0, cliArchivedOnly.stderr || cliArchivedOnly.stdout)
      assert.equal(cliArchivedOnly.parsed.sessions.every((row) => row.archived === true), true)
      assert.equal(cliArchivedOnly.parsed.sessions.some((row) => row.sessionId === IDS.cliTarget), true)
      assert.equal(cliArchivedOnly.parsed.sessions.length, controller.archivedSessionIds.length)

      // Client-side delete refusal: no bridge call, no native call, no FS change.
      const beforeDelete = nativeCounts()
      const cliDelete = await runClient(['delete', '--id', IDS.cliTarget, '--owner', OWNER], env)
      assert.equal(cliDelete.code, 2, `cli delete should exit 2: ${cliDelete.stdout}`)
      assert.equal(cliDelete.parsed.ok, false)
      assert.equal(cliDelete.parsed.command, 'delete')
      assert.equal(cliDelete.parsed.error.code, 'SESSION_DELETE_UNSUPPORTED')
      assert.equal(cliDelete.parsed.error.details.available, false)
      assert.equal(cliDelete.parsed.error.details.nativeSessionDelete, false)
      assert.equal(cliDelete.parsed.error.details.filesystemDeletion, 'never')
      assert.equal(cliDelete.parsed.error.details.guiOrAcpFallback, 'never')
      assert.equal(cliDelete.parsed.error.details.noSideEffects, true)
      assert.equal(cliDelete.stdout.includes(bridge.token) || cliDelete.stderr.includes(bridge.token), false)
      assertNoNativeMutation(beforeDelete, 'CLI local delete refusal')
      assert.equal(controller.archiveCalls.filter((item) => item.sessionId === IDS.cliTarget).length, archiveCallsBefore + 1, 'delete must not archive either')

      const cliUnarchive = await runClient([
        'unarchive', '--id', IDS.cliTarget, '--owner', OWNER,
        '--expect-title', TITLES.cliTarget, '--expect-cwd', cwdA,
        '--request-id', id('sm-req-cli-unarchive'),
      ], env)
      assert.equal(cliUnarchive.code, 0, `cli unarchive failed: ${cliUnarchive.stdout}\n${cliUnarchive.stderr}`)
      assert.equal(cliUnarchive.parsed.ok, true)
      assert.equal(cliUnarchive.parsed.command, 'unarchive')
      assert.equal(cliUnarchive.parsed.clientVersion, 5)
      assert.equal(cliUnarchive.parsed.action, 'unarchive')
      assert.equal(cliUnarchive.parsed.archived, false)
      assert.equal(cliUnarchive.parsed.changed, true)
      assert.equal(cliUnarchive.parsed.verified, true)
      assert.equal(cliUnarchive.parsed.native.called, true)
      assert.equal(cliUnarchive.parsed.native.method, 'unarchiveSession')
      assert.equal(cliUnarchive.stdout.includes(bridge.token) || cliUnarchive.stderr.includes(bridge.token), false)
      assert.equal(controller.archivedSessionIds.includes(IDS.cliTarget), false)

      // CLI archive without --owner fails locally (no bridge call).
      const beforeLocal = nativeCounts()
      const cliNoOwner = await runClient(['archive', '--id', IDS.deleteGuard], env)
      assert.equal(cliNoOwner.code, 1, cliNoOwner.stdout)
      assert.equal(cliNoOwner.parsed.error.code, 'OWNER_IDENTITY_REQUIRED')
      assertNoNativeMutation(beforeLocal, 'CLI local owner validation')

      // CLI list body actually carried flat includeArchived/archivedOnly flags (visible behaviour above).
      assert.equal(nativeCounts().archive, before.archive + 1)
      return 'CLI archive → exit 0 verified:true; list default hides / --include-archived / --archived-only; delete exit 2 local refusal with 0 bridge/native; unarchive exits 0; token never printed'
    })

    // =====================================================================
    // 12. Audit/store hygiene: no raw title/cwd/owner/token; no full archive set; expected audit records
    // =====================================================================
    await test('audit.jsonl and session-operations.json contain only whitelisted metadata (no raw title/cwd/owner/token/content, no full archive set) and record successes/replays/errors/delete refusals', async () => {
      const storeFile = join(mainDataDir, SESSION_STORE_FILE)
      assert.ok(existsSync(storeFile), 'session-operations.json must exist after operations')
      const storeText = readFileSync(storeFile, 'utf8')
      const store = JSON.parse(storeText)
      assert.equal(store === null || typeof store !== 'object' || Array.isArray(store), false, 'store must be a JSON object')
      const auditText = readFileSync(join(mainDataDir, 'audit.jsonl'), 'utf8')
      const audit = readAuditLines(mainDataDir)

      // No raw secret/content markers in either persisted artifact.
      for (const [label, text] of [['store', storeText], ['audit', auditText]]) {
        assert.equal(text.includes(bridge.token), false, `${label} must never contain the bearer token`)
        assert.equal(text.includes(OWNER), false, `${label} must not contain the raw owner identity`)
        assert.equal(text.includes('archivedSessionIds'), false, `${label} must not contain the full archive set`)
        for (const marker of TITLE_MARKERS) assert.equal(text.includes(marker), false, `${label} must not contain raw title ${marker}`)
        for (const marker of CWD_MARKERS) assert.equal(text.includes(marker), false, `${label} must not contain raw cwd marker ${marker}`)
        for (const marker of CONTENT_MARKERS) assert.equal(text.includes(marker), false, `${label} must not contain raw message text`)
      }
      assert.equal(storeText.includes('session-sm-archive-alpha') || JSON.stringify(store).includes('session-sm-archive-alpha'), true, 'store keeps only opaque session identity metadata')

      // Store has hashed owner/expected values, not raw ones; record count is reported consistently.
      const status = await call('status', {})
      assert.equal(status.json.value.sessionManagement.store.available, true)
      assert.equal(status.json.value.sessionManagement.store.corrupt, false)
      assert.ok(status.json.value.sessionManagement.store.count >= 5, `store count should cover recorded operations: ${status.json.value.sessionManagement.store.count}`)
      assert.equal(storeText.includes(sha256(OWNER)), true, 'store should contain the owner hash, not the raw owner identity')

      // Audit recorded the expected success/error actions with metadata only.
      const actions = new Set(audit.map((line) => line.action))
      for (const action of ['session-archive', 'session-unarchive', 'session-delete']) assert.equal(actions.has(action), true, `audit should contain ${action}: ${[...actions].join(',')}`)
      const archiveOk = audit.filter((line) => line.action === 'session-archive' && line.outcome === 'ok')
      assert.ok(archiveOk.length >= 5, `audit should contain archive successes: ${archiveOk.length}`)
      const sample = archiveOk.find((line) => line.sessionId === IDS.alpha)
      assert.ok(sample, 'alpha archive audit line')
      assert.equal(typeof sample.requestId, 'string')
      assert.equal(typeof sample.replayed, 'boolean')
      assert.equal(sample.title, undefined, 'audit must not contain title')
      assert.equal(sample.cwd, undefined, 'audit must not contain cwd')
      assert.equal(sample.ownerIdentity, undefined, 'audit must not contain owner identity')
      const codes = new Set(audit.filter((line) => line.outcome === 'error').map((line) => line.errorCode))
      for (const code of ['EXPECTED_TITLE_MISMATCH', 'TARGET_DENIED', 'SESSION_ACTIVE', 'REQUEST_ID_CONFLICT', 'SESSION_DELETE_UNSUPPORTED']) {
        assert.equal(codes.has(code), true, `audit should contain error code ${code}: ${[...codes].join(',')}`)
      }
      assert.equal(audit.some((line) => line.outcome === 'error' && line.errorCode === 'SESSION_ARCHIVE_UNCERTAIN'), true)
      assert.equal(audit.some((line) => line.outcome === 'error' && line.errorCode === 'SESSION_ARCHIVE_FAILED'), true)

      // Every archive/unarchive response (success or error) avoided the full archive set and token.
      for (const text of sessionActionResponses) {
        assert.equal(hasArchiveSetField(text), false, 'no session action response may expose an archivedSessionIds field')
        assert.equal(text.includes(bridge.token), false, 'no session action response may contain the token')
      }
      return `store has ${status.json.value.sessionManagement.store.count} records with hashed owner/expected fields; ${audit.length} audit lines; raw title/cwd/owner/token/content absent; errors + delete refusals audited`
    })

    // =====================================================================
    // 13. Restart recovery: durable store replay/conflict after bridge restart; native state readback
    // =====================================================================
    await test('session operation store survives a bridge restart: same requestId+payload replays without native calls, conflicts still 409, and unarchive works after restart', async () => {
      const restartRoot = join(tmpRoot, 'restart-home')
      const restartDataDir = join(restartRoot, 'data', 'dot-dsh-bridge')
      const restartCwd = join(tmpRoot, 'restart-workspaces', 'sm-cwd-restart')
      const restartController = createSessionMgmtFake()
      restartController.seed({ sessionId: 'session-sm-restart-target', title: 'sm-restart-target-title', cwd: restartCwd })
      restartController.seed({ sessionId: 'session-sm-restart-other', title: 'sm-restart-other-title', cwd: restartCwd })
      const restartConfig = {
        sessionManagement: { ownerIdentity: OWNER },
        allowedWorkspaceRoots: [join(tmpRoot, 'restart-workspaces')],
        artifactSettleMs: 0,
      }
      const requestId = id('sm-req-restart')
      const payload = {
        sessionId: 'session-sm-restart-target', ownerIdentity: OWNER,
        expectedTitle: 'sm-restart-target-title', expectedCwd: restartCwd, requestId,
      }
      let firstBridge = await startBridge(restartController, { dataDir: restartDataDir, config: restartConfig, label: 'restart-1' })
      let secondBridge = null
      try {
        const first = await firstBridge.call('session-archive', payload)
        assert.equal(first.status, 200, first.text)
        assert.equal(first.json.value.changed, true)
        assert.equal(first.json.value.verified, true)
        assert.equal(first.json.value.native.called, true)
        assert.equal(restartController.archiveCalls.length, 1)
        firstBridge.dispose()

        secondBridge = await startBridge(restartController, { dataDir: restartDataDir, config: restartConfig, label: 'restart-2' })
        const status = await secondBridge.call('status', {})
        assert.equal(status.status, 200, status.text)
        assert.ok(status.json.value.sessionManagement.store.count >= 1, 'store count survives restart')
        assert.equal(status.json.value.sessionManagement.store.corrupt, false)

        const replay = await secondBridge.call('session-archive', payload)
        assert.equal(replay.status, 200, replay.text)
        assertSessionResult(replay.json.value, {
          action: 'archive', requestId, sessionId: 'session-sm-restart-target', title: 'sm-restart-target-title', cwd: restartCwd,
          archived: true, beforeArchived: false, changed: false, alreadyInState: true, replayed: true,
          verified: true, nativeCalled: false, nativeMethod: null,
          expectedTitle: 'sm-restart-target-title', expectedCwd: restartCwd,
        })
        assert.equal(restartController.archiveCalls.length, 1, 'restart replay must not call native archive again')
        assert.equal(restartController.archivedSessionIds.includes('session-sm-restart-target'), true)

        const conflictPayload = { ...payload, sessionId: 'session-sm-restart-other', expectedTitle: 'sm-restart-other-title' }
        assertError(await secondBridge.call('session-archive', conflictPayload), 409, 'REQUEST_ID_CONFLICT')
        const crossAction = { sessionId: 'session-sm-restart-target', ownerIdentity: OWNER, expectedTitle: 'sm-restart-target-title', requestId }
        assertError(await secondBridge.call('session-unarchive', crossAction), 409, 'REQUEST_ID_CONFLICT')
        assert.equal(restartController.archiveCalls.length, 1)
        assert.equal(restartController.unarchiveCalls.length, 0)

        // Post-restart unarchive with a new requestId works and is verified.
        const unarchive = await secondBridge.call('session-unarchive', {
          sessionId: 'session-sm-restart-target', ownerIdentity: OWNER, expectedTitle: 'sm-restart-target-title', requestId: id('sm-req-restart-unarchive'),
        })
        assert.equal(unarchive.status, 200, unarchive.text)
        assert.equal(unarchive.json.value.action, 'unarchive')
        assert.equal(unarchive.json.value.archived, false)
        assert.equal(unarchive.json.value.changed, true)
        assert.equal(unarchive.json.value.verified, true)
        assert.equal(unarchive.json.value.native.called, true)
        assert.equal(unarchive.json.value.native.method, 'unarchiveSession')
        assert.equal(restartController.archivedSessionIds.includes('session-sm-restart-target'), false)

        const restartStoreText = readFileSync(join(restartDataDir, SESSION_STORE_FILE), 'utf8')
        const restartAuditText = readFileSync(join(restartDataDir, 'audit.jsonl'), 'utf8')
        assert.equal(restartStoreText.includes(firstBridge.token) || restartAuditText.includes(firstBridge.token), false, 'restarted data dir must not store the token in store/audit')
        assert.equal(restartStoreText.includes('sm-restart-target-title'), false)
        assert.equal(restartAuditText.includes('sm-restart-target-title'), false)
        assert.equal(restartStoreText.includes('sm-cwd-restart'), false)
        assert.equal(restartAuditText.includes('sm-cwd-restart'), false)
        assert.equal(restartStoreText.includes(OWNER), false)
        assert.equal(restartAuditText.includes(OWNER), false)
        return 'archive persisted; restart replay replayed:true changed:false 0 native; conflicts 409; restart unarchive verified; store/audit clean'
      } finally {
        if (firstBridge !== null) firstBridge.dispose()
        if (secondBridge !== null) secondBridge.dispose()
      }
    })

    // =====================================================================
    // 14. Corrupt store fails closed before native; delete still refuses
    // =====================================================================
    await test('corrupt session-operations.json: status reports corrupt, archive/unarchive fail closed with 503 SESSION_MANAGEMENT_STORE_UNAVAILABLE before any native call, and delete still refuses 501 with zero native work', async () => {
      const corruptDataDir = join(tmpRoot, 'corrupt-home', 'data', 'dot-dsh-bridge')
      const corruptController = createSessionMgmtFake()
      const corruptCwd = join(tmpRoot, 'corrupt-workspaces', 'sm-cwd-corrupt')
      corruptController.seed({ sessionId: 'session-sm-corrupt-target', title: 'sm-corrupt-target-title', cwd: corruptCwd })
      if (process.platform === 'win32') writeAclPreflight(corruptDataDir, __test.currentWindowsUserSid(), __test.PREFLIGHT_FILE)
      else mkdirSync(corruptDataDir, { recursive: true })
      writeFileSync(join(corruptDataDir, SESSION_STORE_FILE), '{"corrupt": ', 'utf8')
      const corruptBridge = await startBridge(corruptController, {
        dataDir: corruptDataDir,
        label: 'corrupt-store',
        config: { sessionManagement: { ownerIdentity: OWNER }, allowedWorkspaceRoots: [join(tmpRoot, 'corrupt-workspaces')], artifactSettleMs: 0 },
      })
      try {
        const status = await corruptBridge.call('status', {})
        assert.equal(status.status, 200, status.text)
        const sm = status.json.value.sessionManagement
        // The owner config is valid, but session management is not effectively enabled while its store is corrupt.
        assert.equal(sm.ownerIdentityConfigured, true)
        assert.equal(sm.enabled, false, 'a corrupt store makes session management fail closed (enabled:false)')
        assert.equal(sm.store.file, SESSION_STORE_FILE)
        assert.equal(sm.store.corrupt, true)
        assert.equal(sm.store.available, false)
        assert.equal(sm.store.count, 0)

        const listBefore = corruptController.listCalls.length
        const archiveBefore = corruptController.archiveCalls.length
        const unarchiveBefore = corruptController.unarchiveCalls.length
        const payload = {
          sessionId: 'session-sm-corrupt-target', ownerIdentity: OWNER,
          expectedTitle: 'sm-corrupt-target-title', expectedCwd: corruptCwd, requestId: id('sm-req-corrupt'),
        }
        assertError(await corruptBridge.call('session-archive', payload), 503, 'SESSION_MANAGEMENT_STORE_UNAVAILABLE')
        assertError(await corruptBridge.call('session-unarchive', payload), 503, 'SESSION_MANAGEMENT_STORE_UNAVAILABLE')
        assert.equal(corruptController.listCalls.length, listBefore, 'corrupt store must fail closed before native list/lookup')
        assert.equal(corruptController.archiveCalls.length, archiveBefore)
        assert.equal(corruptController.unarchiveCalls.length, unarchiveBefore)
        assert.equal(corruptController.archivedSessionIds.length, 0)

        assertError(await corruptBridge.call('session-delete', { sessionId: 'session-sm-corrupt-target', ownerIdentity: OWNER }), 501, 'SESSION_DELETE_UNSUPPORTED')
        assert.equal(corruptController.listCalls.length, listBefore)
        assert.equal(corruptController.archiveCalls.length, archiveBefore)
        assert.equal(corruptController.deletedAnything, 0)
        assert.equal(corruptController.sessions.has('session-sm-corrupt-target'), true)
        assert.equal(existsSync(join(corruptDataDir, SESSION_STORE_FILE)), true, 'corrupt store file must not be silently deleted/replaced')
        const audit = readAuditLines(corruptDataDir)
        assert.equal(audit.some((line) => line.action === 'session-archive' && line.errorCode === 'SESSION_MANAGEMENT_STORE_UNAVAILABLE'), true)
        return 'corrupt store: status corrupt=true/available=false/count=0; archive/unarchive 503 before native list; delete 501 zero native; store file preserved'
      } finally {
        corruptBridge.dispose()
      }
    })

    // =====================================================================
    // 15. Native archive capability absent: honest 501 unsupported; delete still 501; no fake fallback
    // =====================================================================
    await test('host without native archiveSession/unarchiveSession reports archiveSupported:false and refuses archive/unarchive with 501 SESSION_ARCHIVE_UNSUPPORTED/SESSION_UNARCHIVE_UNSUPPORTED; no GUI/ACP/FS fallback', async () => {
      const noArchiveRoot = join(tmpRoot, 'noarchive-workspaces')
      const noArchiveCwd = join(noArchiveRoot, 'sm-cwd-noarchive')
      const noArchiveController = createSessionMgmtFake({ withArchive: false })
      noArchiveController.seed({ sessionId: 'session-sm-noarchive', title: 'sm-noarchive-title', cwd: noArchiveCwd })
      assert.equal(typeof noArchiveController.workspaceRegistry.archiveSession, 'undefined')
      assert.equal(typeof noArchiveController.workspaceRegistry.unarchiveSession, 'undefined')
      const dataDir = join(tmpRoot, 'noarchive-home', 'data', 'dot-dsh-bridge')
      const noArchiveBridge = await startBridge(noArchiveController, {
        dataDir,
        label: 'no-archive',
        config: { sessionManagement: { ownerIdentity: OWNER }, allowedWorkspaceRoots: [noArchiveRoot], artifactSettleMs: 0 },
      })
      try {
        const status = await noArchiveBridge.call('status', {})
        assert.equal(status.status, 200, status.text)
        const sm = status.json.value.sessionManagement
        assert.equal(sm.enabled, true)
        assert.equal(sm.archiveSupported, false)
        assert.equal(sm.unarchiveSupported, false)
        assert.equal(sm.deleteSupported, false)
        assert.equal(sm.nativeService, 'workspaceRegistry')
        assert.equal(sm.stopActivityUsed, false)

        const payload = {
          sessionId: 'session-sm-noarchive', ownerIdentity: OWNER,
          expectedTitle: 'sm-noarchive-title', expectedCwd: noArchiveCwd, requestId: id('sm-req-noarchive'),
        }
        assertError(await noArchiveBridge.call('session-archive', payload), 501, 'SESSION_ARCHIVE_UNSUPPORTED')
        assertError(await noArchiveBridge.call('session-unarchive', payload), 501, 'SESSION_UNARCHIVE_UNSUPPORTED')
        assertError(await noArchiveBridge.call('session-delete', payload), 501, 'SESSION_DELETE_UNSUPPORTED')

        // Capability is checked before target lookup: with no native archive methods the bridge does not
        // list/inspect or otherwise touch the native session layer, and never falls back to GUI/ACP/FS.
        assert.equal(noArchiveController.listCalls.length, 0, 'unsupported capability check must precede native list/lookup')
        assert.equal(noArchiveController.inspectCalls.length, 0)
        assert.equal(noArchiveController.archiveCalls.length, 0)
        assert.equal(noArchiveController.unarchiveCalls.length, 0)
        assert.equal(noArchiveController.promptCalls.length, 0)
        assert.equal(noArchiveController.cancelCalls.length, 0)
        assert.equal(noArchiveController.stopActivityCalls.length, 0)
        assert.equal(noArchiveController.deletedAnything, 0)
        assert.equal(noArchiveController.sessions.has('session-sm-noarchive'), true)
        assert.equal(noArchiveController.sessions.get('session-sm-noarchive').title, 'sm-noarchive-title')
        assert.equal(noArchiveController.sessions.get('session-sm-noarchive').cwd, realpathSync(noArchiveCwd))
        const audit = readAuditLines(dataDir)
        assert.equal(audit.some((line) => line.errorCode === 'SESSION_ARCHIVE_UNSUPPORTED'), true)
        assert.equal(audit.some((line) => line.errorCode === 'SESSION_UNARCHIVE_UNSUPPORTED'), true)
        return 'archiveSupported/unarchiveSupported false; 501 SESSION_ARCHIVE_UNSUPPORTED / SESSION_UNARCHIVE_UNSUPPORTED / SESSION_DELETE_UNSUPPORTED; zero native/list/inspect calls'
      } finally {
        noArchiveBridge.dispose()
      }
    })

    // =====================================================================
    // 16. Final invariants: never stopActivity / cancel / delete; only permitted native calls; files untouched
    // =====================================================================
    await test('final invariants: no stopActivity true, no cancel/stop/prompt except the one post-unarchive send, no session delete, session-store and workspace files byte-identical, no token/archive-set leak in session responses', async () => {
      assert.equal(controller.stopActivityCalls.length, 0, 'stopActivity was never requested across the whole run')
      assert.equal(controller.cancelCalls.length, 0, 'no native cancel/stop was ever issued')
      assert.equal(controller.archiveCalls.every((item) => item.stopActivity !== true), true, 'every archiveSession call used stopActivity:false/none')
      assert.ok(controller.archiveCalls.length > 0, 'archive native API was exercised')
      assert.ok(controller.unarchiveCalls.length > 0, 'unarchive native API was exercised')
      assert.equal(controller.promptCalls.length, 1, 'only the explicit post-unarchive send reached native prompt')
      assert.equal(controller.createCalls.length, 0, 'session management never creates sessions')
      assert.equal(controller.renameCalls.length, 0, 'session management never renames sessions')
      assert.equal(controller.deletedAnything, 0, 'no delete-shaped native call was made')
      assert.equal(controller.sessions.get(IDS.running).running, true, 'active session was never stopped')
      assert.equal(controller.sessions.get(IDS.job).activity.length, 2, 'job/schedule activity was never stopped')
      assert.equal(controller.sessions.get(IDS.runningArchived).running, true)
      // Only list/inspect/archive/unarchive/prompt (post-unarchive) were observed; no GUI/ACP/FS fallback exists.
      assert.equal(controller.faults.archive, null)
      assert.equal(controller.faults.unarchive, null)
      assert.equal(controller.faults.archivedRead, null)
      assert.equal(controller.faults.list, null)

      assert.deepEqual(snapshotTree(nativeStoreDir), initialNativeTree, 'native session-store files must remain byte-identical')
      assert.deepEqual(snapshotTree(allowedRoot), initialWorkspaceTree, 'workspace files must remain byte-identical')
      for (const session of controller.sessions.values()) assert.equal(existsSync(join(nativeStoreDir, session.sessionId, 'events.jsonl')), true, `session dir for ${session.sessionId} still exists`)

      // No full archive set or token in any archive/unarchive response (success or error).
      for (const text of sessionActionResponses) {
        assert.equal(hasArchiveSetField(text), false)
        assert.equal(text.includes(bridge.token), false)
      }

      const finalStatus = await call('status', {})
      assert.equal(finalStatus.status, 200, finalStatus.text)
      const sm = finalStatus.json.value.sessionManagement
      assert.equal(sm.deleteSupported, false)
      assert.equal(sm.stopActivityUsed, false)
      assert.equal(sm.enabled, true)
      assert.equal(sm.store.corrupt, false)
      assert.equal(sm.store.available, true)
      assert.equal(finalStatus.text.includes(bridge.token), false)
      assert.equal(/"archivedSessionIds"\s*:/.test(finalStatus.text), false)
      for (const archivedId of controller.archivedSessionIds) assert.equal(finalStatus.text.includes(archivedId), false, 'status never lists archive-set IDs')

      // The fake/native layer has no session-delete API to call: only archive/unarchive/list/inspect exist.
      for (const name of ['deleteSession', 'removeSession', 'destroySession', 'delete', 'remove']) {
        assert.equal(typeof controller[name], 'undefined', `fake controller must not expose ${name}`)
        assert.equal(typeof controller.workspaceRegistry[name], 'undefined', `fake workspaceRegistry must not expose ${name}`)
      }
      return `stopActivity=0 cancel=0 delete=0 prompt=1; ${controller.archiveCalls.length} archive + ${controller.unarchiveCalls.length} unarchive native calls; session-store/workspace trees byte-identical; status clean`
    })

    console.log('')
    console.log(`SESSION MANAGEMENT SELFTEST PASSED (mock only — NOT live DSH/Dot acceptance): ${results.length} tests passed`)
    if (process.env.SESSION_MGMT_EVIDENCE_OUT) {
      writeFileSync(process.env.SESSION_MGMT_EVIDENCE_OUT, JSON.stringify({
        ok: true, mode: 'mock-only', tests: results.length, results,
        counts: {
          archiveCalls: controller.archiveCalls.length,
          unarchiveCalls: controller.unarchiveCalls.length,
          stopActivityCalls: controller.stopActivityCalls.length,
          cancelCalls: controller.cancelCalls.length,
          promptCalls: controller.promptCalls.length,
        },
        notVerified: [
          'real DSH host plugin load/restart and real native workspaceRegistry archive/unarchive',
          'real native workspace/session-activity providers (turn/job/subagent/schedule) and real archived gate',
          'real session persistence surviving a live DSH restart',
          'real sender/UI behaviour for archived sessions',
        ],
        generatedAt: new Date().toISOString(),
      }, null, 2) + '\n', 'utf8')
    }
  } finally {
    for (const item of bridges.reverse()) { try { item.dispose() } catch { /* ignore */ } }
    try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

run().catch((error) => { console.error('SESSION MANAGEMENT SELFTEST FAILED'); console.error(error); process.exitCode = 1 })
