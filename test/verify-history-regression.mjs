#!/usr/bin/env node
/**
 * verify-history-regression.mjs — 0.8.2 synthetic regression suite for client `verify-history`.
 *
 * Mock-only, synthetic evidence. NOT live acceptance. No real DSH host, real sessions, network,
 * credentials, install or restart. The real bridge plugin runs in-process through its real
 * `apply(ctx, config)` + loopback HTTP surface against the in-memory native fake; the real client
 * (`client/dot-bridge.mjs`) is spawned as a child process against the loopback endpoint (real CLI
 * argument parsing, read-only `history` + `session` calls, exit codes and JSON output).
 *
 * Regression contract (Lead 0.8.2):
 *   - The latest user message whose text includes the exact marker is the anchor only; it is NOT
 *     proof of completion.
 *   - Assistant FINAL = the LAST non-empty assistant text after the anchor and before the next user
 *     message. A start/partial reply is never trusted on its own.
 *   - assistantFinalOk = !interveningUser && final exists && finalSeq > userSeq &&
 *     final.text.includes(exact marker) && (--assistant-contains if supplied).
 *   - Terminal state is checked separately via a read-only session read:
 *     terminalOk = idle===true && running!==true && lastSeq >= finalSeq && lastSeq >= historyLastSeq.
 *   - verified = assistantFinalOk && terminalOk; exit 0 only when verified; exit 2 otherwise.
 *   - Old bug: user marker + first/start assistant reply (even without marker) + running session
 *     returned verified:true. Every case below that the old client got wrong is marked "(old: true)".
 *   - Only read-only calls: history + session (+ target list/inspect); never prompt/cancel/queue/
 *     rename/archive/send.
 *
 * Run: node test/verify-history-regression.mjs
 * Optional evidence: VERIFY_HISTORY_EVIDENCE_OUT=<path> node test/verify-history-regression.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { cloneJson, createNativeFake, startBridge } from './helpers/heartbeat-fake.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_PATH = resolve(HERE, '..', 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(HERE, '..', 'client', 'dot-bridge.mjs')
const HELPER_PATH = resolve(HERE, 'helpers', 'heartbeat-fake.mjs')
const REPORT_PATH = process.env.VERIFY_HISTORY_EVIDENCE_OUT
const ONLY = (process.env.VERIFY_HISTORY_ONLY ?? '').trim()
const plugin = await import(pathToFileURL(PLUGIN_PATH).href)

const LABEL = 'test/verify-history-regression.mjs (mock preflight)'
const TMP_ROOT = mkdtempSync(join(tmpdir(), 'dsh-verify-history-'))
const DSH_HOME = join(TMP_ROOT, 'dsh-home')
const DATA_DIR = join(DSH_HOME, 'data', 'dot-dsh-bridge')
const WORK_DIR = join(TMP_ROOT, 'work')
mkdirSync(WORK_DIR, { recursive: true })

// Synthetic marker/code constants (no private/real IDs, tokens or paths).
const MARKER = 'VERIFY-OK-7f3a'
const NEEDLE = 'NEEDLE-42'
const SPECIAL_MARKER = 'TAG[7f3a]/#(ok)+'

const results = []
let currentTest = null
const sha256 = (value) => createHash('sha256').update(value).digest('hex')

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
    const frame = String(error?.stack ?? '').split('\n').find((line) => line.includes('verify-history-regression.mjs'))
    console.log(`[FAIL] ${name}: ${error?.message ?? error}${frame ? ` @ ${frame.trim()}` : ''}`)
  } finally {
    currentTest = null
  }
}

let clientCallSeq = 0
/** Spawn the real client CLI against the loopback bridge (no shell; env points at the temp data dir). */
function runClient(args, { timeoutMs = 30_000 } = {}) {
  const outFile = join(TMP_ROOT, `client-${++clientCallSeq}.out.json`)
  const errFile = join(TMP_ROOT, `client-${clientCallSeq}.err.txt`)
  const env = { ...process.env, DSH_HOME }
  delete env.DSH_DOT_BRIDGE_DIR
  delete env.DSH_DOT_HOSTS_FILE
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
      let stdout = ''
      let stderr = ''
      try { stdout = readFileSync(outFile, 'utf8') } catch { /* ignore */ }
      try { stderr = readFileSync(errFile, 'utf8') } catch { /* ignore */ }
      let parsed
      try { parsed = JSON.parse(stdout) } catch { parsed = undefined }
      resolvePromise({ code, stdout, stderr, parsed })
    }
    try {
      fdOut = openSync(outFile, 'w')
      fdErr = openSync(errFile, 'w')
      child = spawn(process.execPath, [CLIENT_PATH, ...args], {
        env, windowsHide: true, stdio: ['ignore', fdOut, fdErr],
      })
      closeSync(fdOut)
      closeSync(fdErr)
    } catch {
      try { if (fdOut !== undefined) closeSync(fdOut) } catch { /* ignore */ }
      try { if (fdErr !== undefined) closeSync(fdErr) } catch { /* ignore */ }
      finish(null)
      return
    }
    timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish(null)
    }, timeoutMs)
    timer.unref?.()
    child.on('close', (code) => finish(code))
    child.on('error', () => finish(null))
  })
}

function callCounts(controller) {
  return {
    prompts: controller.promptCalls.length,
    cancels: controller.cancelCalls.length,
    updates: controller.updateQueueCalls.length,
    lists: controller.listCalls.length,
    inspects: controller.inspectCalls.length,
  }
}

/**
 * Assert the client made only read-only history/session reads (+ target list/inspect resolution) and
 * mutated nothing: no prompt/cancel/queue call, exact inspect/list deltas, policy events unchanged.
 */
function assertReadOnly(controller, before, eventSnapshot, { inspects, lists }) {
  const after = callCounts(controller)
  assert.equal(after.prompts, before.prompts, 'verify-history must never prompt/send')
  assert.equal(after.cancels, before.cancels, 'verify-history must never cancel')
  assert.equal(after.updates, before.updates, 'verify-history must never mutate the update queue')
  assert.equal(after.inspects - before.inspects, inspects, `inspect calls must be exactly the read-only history/session reads (expected ${inspects})`)
  assert.equal(after.lists - before.lists, lists, `list calls must be exactly target resolution for the read-only calls (expected ${lists})`)
  for (const [sessionId, events] of Object.entries(eventSnapshot)) {
    assert.deepEqual(controller.eventsFor(sessionId), events, `session ${sessionId} events must be untouched (read-only)`)
  }
}

function assertOutputHygiene(res, bridge) {
  assert.ok(!res.stdout.includes(bridge.token), 'client output must never contain the bridge token')
  assert.ok(!res.stdout.includes(DATA_DIR), 'client output must never contain the bridge data directory path')
  assert.ok(!res.stdout.includes(TMP_ROOT), 'client output must never contain the temp fixture root path')
}

/** Run verify-history and return the structured CLI result, asserting the envelope basics. */
async function verify(bridge, sessionId, marker, { contains = undefined, expectedExit } = {}) {
  const args = ['verify-history', '--id', sessionId, '--marker', marker]
  if (contains !== undefined) args.push('--assistant-contains', contains)
  const res = await runClient(args)
  assert.ok(res.parsed !== undefined, `client must emit structured JSON (code=${res.code}) stdout=${res.stdout} stderr=${res.stderr}`)
  assert.equal(res.parsed.ok, true, `verify-history must emit ok:true JSON, got ${res.stdout}`)
  assert.equal(res.parsed.command, 'verify-history')
  assert.equal(res.parsed.sessionId, sessionId)
  assert.equal(res.parsed.marker, marker)
  if (expectedExit !== undefined) assert.equal(res.code, expectedExit, `exit code (expected ${expectedExit}); stdout=${res.stdout}`)
  assertOutputHygiene(res, bridge)
  return res
}

function assertTerminal(parsed, expected) {
  const t = parsed.terminal
  assert.ok(t !== null && typeof t === 'object', 'terminal object must be present')
  for (const key of ['checked', 'ok', 'idle', 'running', 'lastSeq', 'historyLastSeq', 'seqAligned', 'errorCode']) {
    if (Object.prototype.hasOwnProperty.call(expected, key)) assert.equal(t[key], expected[key], `terminal.${key}`)
  }
  if (Object.prototype.hasOwnProperty.call(expected, 'detailCode')) assert.equal(t.detailCode, expected.detailCode, 'terminal.detailCode')
  return t
}

function addSession(controller, slug) {
  return controller.addSession({
    id: `session-verify-${slug}`,
    title: `Verify History ${slug}`,
    cwd: WORK_DIR,
  })
}

function userText(controller, session, text) {
  return controller.emitUser(session, text).seq
}

function assistantText(controller, session, text) {
  return controller.emitAssistant(session, { text }).seq
}

async function main() {
  console.log('== 0.8.2 verify-history regression (mock only — NOT live acceptance) ==')
  console.log('plugin :', PLUGIN_PATH)
  console.log('client :', CLIENT_PATH)
  console.log('helper :', HELPER_PATH)
  console.log('tmp    :', TMP_ROOT)

  const controller = createNativeFake()
  const bridge = await startBridge({
    plugin,
    dataDir: DATA_DIR,
    controller,
    root: TMP_ROOT,
    config: { heartbeat: { enabled: false } },
    preflight: true,
    label: LABEL,
  })

  try {
    // -----------------------------------------------------------------------
    // V1 — start/partial reply WITHOUT marker + idle session.
    // Old client: user marker + first assistant text (no marker needed) => verified:true.
    // New: assistant FINAL lacks the marker => false; terminal is separately OK.
    // -----------------------------------------------------------------------
    await runTest('V1 start reply without marker + idle => verified:false ASSISTANT_FINAL_MARKER_NOT_FOUND (old: true), assistantFinalOk:false, terminalOk:true, exit 2, read-only', async () => {
      const session = addSession(controller, 'v1')
      const startText = 'Started working on the request; still in progress.'
      const userSeq = userText(controller, session, `Please run the check. Marker: ${MARKER}`)
      const startSeq = assistantText(controller, session, startText)
      const eventsBefore = { [session.sessionId]: cloneJson(controller.eventsFor(session.sessionId)) }
      const before = callCounts(controller)
      const res = await verify(bridge, session.sessionId, MARKER, { expectedExit: 2 })
      const v = res.parsed
      assert.equal(v.verified, false, 'a start reply without the marker must never verify')
      assert.equal(v.userMarkerOk, true)
      assert.equal(v.assistantFinalOk, false)
      assert.equal(v.assistantOk, false, 'assistantOk aliases assistantFinalOk')
      assert.equal(v.terminalOk, true, 'idle session with aligned lastSeq is terminal even though the reply is not final-verified')
      assert.equal(v.assistantReplies, 1)
      assert.deepEqual(v.assistantReply, { seq: startSeq, text: startText })
      assert.deepEqual(v.assistantStartReply, { seq: startSeq, text: startText })
      assert.equal(v.userMessage.seq, userSeq)
      assert.equal(v.interveningUser, false)
      assert.equal(v.errorCode, 'ASSISTANT_FINAL_MARKER_NOT_FOUND')
      assert.deepEqual(v.errorCodes, ['ASSISTANT_FINAL_MARKER_NOT_FOUND'])
      assert.equal(v.total, 2)
      assertTerminal(v, {
        checked: true, ok: true, idle: true, running: false,
        lastSeq: startSeq, historyLastSeq: startSeq, seqAligned: true, errorCode: null,
      })
      assertReadOnly(controller, before, eventsBefore, { inspects: 2, lists: 2 })
      return 'idle + no-marker start reply => verified:false/ASSISTANT_FINAL_MARKER_NOT_FOUND; terminalOk:true; 1 history + 1 session read; no mutation'
    })

    // -----------------------------------------------------------------------
    // V2 — start reply without marker followed by a FINAL reply containing the marker, idle.
    // -----------------------------------------------------------------------
    await runTest('V2 start reply without marker + final reply with exact marker + idle => verified:true exit 0, final is LAST assistant reply (assistantReplies:2), only history+session reads', async () => {
      const session = addSession(controller, 'v2')
      const startText = 'Started; preparing the result.'
      const finalText = `Completed the check. Result code: ${MARKER}. No further action.`
      userText(controller, session, `Run verification for ${MARKER}`)
      const startSeq = assistantText(controller, session, startText)
      const finalSeq = assistantText(controller, session, finalText)
      const eventsBefore = { [session.sessionId]: cloneJson(controller.eventsFor(session.sessionId)) }
      const before = callCounts(controller)
      const res = await verify(bridge, session.sessionId, MARKER, { expectedExit: 0 })
      const v = res.parsed
      assert.equal(v.verified, true)
      assert.equal(v.userMarkerOk, true)
      assert.equal(v.assistantFinalOk, true)
      assert.equal(v.assistantOk, true)
      assert.equal(v.terminalOk, true)
      assert.equal(v.assistantReplies, 2, 'both assistant text messages in the turn are counted')
      assert.deepEqual(v.assistantReply, { seq: finalSeq, text: finalText }, 'assistantReply is the FINAL assistant text, never the start reply')
      assert.deepEqual(v.assistantStartReply, { seq: startSeq, text: startText })
      assert.equal(v.interveningUser, false)
      assert.equal(v.errorCode, null)
      assert.deepEqual(v.errorCodes, [])
      assert.equal(v.total, 3)
      assertTerminal(v, {
        checked: true, ok: true, idle: true, running: false,
        lastSeq: finalSeq, historyLastSeq: finalSeq, seqAligned: true, errorCode: null,
      })
      assertReadOnly(controller, before, eventsBefore, { inspects: 2, lists: 2 })
      return 'start(no marker) + final(marker) + idle => verified:true exit 0; assistantReply=final; 2 replies counted; read-only'
    })

    // -----------------------------------------------------------------------
    // V3 — start reply contains the marker, later FINAL reply does not.
    // Old client: first assistant reply containing marker / no final check => verified:true.
    // New: the FINAL reply is authoritative => false.
    // -----------------------------------------------------------------------
    await runTest('V3 start reply carrying marker + later final reply without marker => verified:false ASSISTANT_FINAL_MARKER_NOT_FOUND (old: true), final is LAST reply, terminalOk:true, exit 2', async () => {
      const session = addSession(controller, 'v3')
      const startText = `Starting now; marker acknowledged: ${MARKER}`
      const finalText = 'All done. Wrapping up without repeating the code.'
      userText(controller, session, `Please execute marker ${MARKER}`)
      const startSeq = assistantText(controller, session, startText)
      const finalSeq = assistantText(controller, session, finalText)
      const eventsBefore = { [session.sessionId]: cloneJson(controller.eventsFor(session.sessionId)) }
      const before = callCounts(controller)
      const res = await verify(bridge, session.sessionId, MARKER, { expectedExit: 2 })
      const v = res.parsed
      assert.equal(v.verified, false)
      assert.equal(v.assistantFinalOk, false, 'marker in a non-final start reply is not proof of completion')
      assert.equal(v.assistantOk, false)
      assert.equal(v.terminalOk, true)
      assert.equal(v.assistantReplies, 2)
      assert.deepEqual(v.assistantReply, { seq: finalSeq, text: finalText }, 'final reply is selected, not the earlier marker-carrying start reply')
      assert.deepEqual(v.assistantStartReply, { seq: startSeq, text: startText })
      assert.equal(v.errorCode, 'ASSISTANT_FINAL_MARKER_NOT_FOUND')
      assert.deepEqual(v.errorCodes, ['ASSISTANT_FINAL_MARKER_NOT_FOUND'])
      assertTerminal(v, { checked: true, ok: true, idle: true, running: false, lastSeq: finalSeq, historyLastSeq: finalSeq, seqAligned: true, errorCode: null })
      assertReadOnly(controller, before, eventsBefore, { inspects: 2, lists: 2 })
      return 'marker in start reply only + final without marker => verified:false/ASSISTANT_FINAL_MARKER_NOT_FOUND; assistantReply=final; read-only'
    })

    // -----------------------------------------------------------------------
    // V4 — final reply carries the marker, but the session is still running.
    // Old client: never checked terminal state => verified:true while running.
    // -----------------------------------------------------------------------
    await runTest('V4 final reply has marker but session still running => verified:false, assistantFinalOk:true, terminalOk:false, TERMINAL_STATE_NOT_IDLE (old: true), exit 2, no cancel/prompt', async () => {
      const session = addSession(controller, 'v4')
      const { turn } = controller.startForeignTurn(session, { text: `Long-running task. Verification marker: ${MARKER}` })
      const startText = 'Working on it...'
      const finalText = `Intermediate result: ${MARKER} (turn not finished yet)`
      assistantText(controller, session, startText)
      const finalSeq = assistantText(controller, session, finalText)
      const runningBefore = session.running
      const eventsBefore = { [session.sessionId]: cloneJson(controller.eventsFor(session.sessionId)) }
      const before = callCounts(controller)
      const res = await verify(bridge, session.sessionId, MARKER, { expectedExit: 2 })
      const v = res.parsed
      assert.equal(v.verified, false, 'a running/non-idle session must never verify')
      assert.equal(v.assistantFinalOk, true, 'the marker IS in the last assistant text so far')
      assert.equal(v.terminalOk, false, 'terminal state must be checked separately and fail while running')
      assert.equal(v.assistantReplies, 2)
      assert.deepEqual(v.assistantReply, { seq: finalSeq, text: finalText })
      assert.equal(v.interveningUser, false)
      assert.equal(v.errorCode, 'TERMINAL_STATE_NOT_IDLE')
      assert.deepEqual(v.errorCodes, ['TERMINAL_STATE_NOT_IDLE'])
      assertTerminal(v, {
        checked: true, ok: false, idle: false, running: true,
        lastSeq: finalSeq, historyLastSeq: finalSeq, seqAligned: true, errorCode: 'TERMINAL_STATE_NOT_IDLE',
      })
      assert.equal(session.running, runningBefore, 'session running state untouched')
      assert.equal(session.activeTurn, turn, 'session turn untouched')
      assertReadOnly(controller, before, eventsBefore, { inspects: 2, lists: 2 })
      controller.endForeignTurn(session)
      return 'final marker + running => verified:false/TERMINAL_STATE_NOT_IDLE (assistantFinalOk:true, terminalOk:false); no cancel/prompt; running untouched'
    })

    // -----------------------------------------------------------------------
    // V5 — only a start reply exists while the session is running.
    // 5a: start reply has no marker => both assistant and terminal fail.
    // 5b: start reply carries the marker but is the only/last reply so far and the session is
    //     still running => assistantFinalOk true, terminalOk false, verified false.
    // -----------------------------------------------------------------------
    await runTest('V5 only start reply + running: no-marker start => ASSISTANT_FINAL_MARKER_NOT_FOUND + TERMINAL_STATE_NOT_IDLE; marker-in-start-only + running => assistantFinalOk:true but terminalOk:false, verified:false (old: true), exit 2', async () => {
      // 5a
      const sA = addSession(controller, 'v5a')
      controller.startForeignTurn(sA, { text: `Task with marker ${MARKER}` })
      const startA = 'Just started; nothing final yet.'
      const startSeqA = assistantText(controller, sA, startA)
      const beforeA = callCounts(controller)
      const eventsA = { [sA.sessionId]: cloneJson(controller.eventsFor(sA.sessionId)) }
      const resA = await verify(bridge, sA.sessionId, MARKER, { expectedExit: 2 })
      const a = resA.parsed
      assert.equal(a.verified, false)
      assert.equal(a.assistantFinalOk, false)
      assert.equal(a.terminalOk, false)
      assert.equal(a.assistantReplies, 1)
      assert.deepEqual(a.assistantReply, { seq: startSeqA, text: startA })
      assert.equal(a.errorCode, 'ASSISTANT_FINAL_MARKER_NOT_FOUND', 'first failure is the assistant-final check')
      assert.deepEqual(a.errorCodes, ['ASSISTANT_FINAL_MARKER_NOT_FOUND', 'TERMINAL_STATE_NOT_IDLE'])
      assertTerminal(a, {
        checked: true, ok: false, idle: false, running: true,
        lastSeq: startSeqA, historyLastSeq: startSeqA, seqAligned: true, errorCode: 'TERMINAL_STATE_NOT_IDLE',
      })
      assertReadOnly(controller, beforeA, eventsA, { inspects: 2, lists: 2 })
      controller.endForeignTurn(sA)

      // 5b: marker only in the start reply while the session is running.
      const sB = addSession(controller, 'v5b')
      controller.startForeignTurn(sB, { text: `Task with marker ${MARKER}` })
      const startB = `Started; acknowledged ${MARKER}.`
      const startSeqB = assistantText(controller, sB, startB)
      const beforeB = callCounts(controller)
      const eventsB = { [sB.sessionId]: cloneJson(controller.eventsFor(sB.sessionId)) }
      const resB = await verify(bridge, sB.sessionId, MARKER, { expectedExit: 2 })
      const b = resB.parsed
      assert.equal(b.verified, false, 'marker in the only reply is not enough while the session is running')
      assert.equal(b.assistantFinalOk, true, 'the last assistant text so far does contain the exact marker')
      assert.equal(b.terminalOk, false)
      assert.equal(b.assistantReplies, 1)
      assert.deepEqual(b.assistantReply, { seq: startSeqB, text: startB })
      assert.equal(b.errorCode, 'TERMINAL_STATE_NOT_IDLE')
      assert.deepEqual(b.errorCodes, ['TERMINAL_STATE_NOT_IDLE'])
      assertTerminal(b, {
        checked: true, ok: false, idle: false, running: true,
        lastSeq: startSeqB, historyLastSeq: startSeqB, seqAligned: true, errorCode: 'TERMINAL_STATE_NOT_IDLE',
      })
      assertReadOnly(controller, beforeB, eventsB, { inspects: 2, lists: 2 })
      controller.endForeignTurn(sB)
      return '5a no-marker start+running => [ASSISTANT_FINAL_MARKER_NOT_FOUND, TERMINAL_STATE_NOT_IDLE]; 5b marker-only start+running => assistantFinalOk:true/terminalOk:false/TERMINAL_STATE_NOT_IDLE; both exit 2'
    })

    // -----------------------------------------------------------------------
    // V6 — intervening user message after the marked user anchor.
    // 6a: assistant reply before the next user lacks marker; a later turn reply has it.
    // 6b: no assistant reply at all before the next user.
    // -----------------------------------------------------------------------
    await runTest('V6 intervening user after marker => verified:false INTERVENING_USER_MESSAGE; final before next user selected, later turn ignored; no-assistant-before-next-user => ASSISTANT_FINAL_NOT_FOUND; exit 2', async () => {
      // 6a
      const sA = addSession(controller, 'v6a')
      const userASeq = userText(controller, sA, `First request with ${MARKER}`)
      const startA = 'Partial answer before the user interrupted.'
      const startSeqA = assistantText(controller, sA, startA)
      userText(controller, sA, 'Follow-up user message without the marker')
      const late = `Later turn answer that does contain ${MARKER}`
      assistantText(controller, sA, late)
      const beforeA = callCounts(controller)
      const eventsA = { [sA.sessionId]: cloneJson(controller.eventsFor(sA.sessionId)) }
      const resA = await verify(bridge, sA.sessionId, MARKER, { expectedExit: 2 })
      const a = resA.parsed
      assert.equal(a.verified, false, 'a later turn reply after an intervening user must never verify the earlier user request')
      assert.equal(a.interveningUser, true)
      assert.equal(a.assistantFinalOk, false)
      assert.equal(a.assistantReplies, 1, 'only assistant replies before the next user are counted')
      assert.deepEqual(a.assistantReply, { seq: startSeqA, text: startA }, 'final is the last assistant reply before the intervening user')
      assert.equal(a.userMessage.seq, userASeq)
      assert.equal(a.errorCode, 'INTERVENING_USER_MESSAGE')
      assert.deepEqual(a.errorCodes, ['INTERVENING_USER_MESSAGE', 'ASSISTANT_FINAL_MARKER_NOT_FOUND'])
      assert.equal(a.terminalOk, true, 'idle session is terminal; the failure is the intervening user')
      assertTerminal(a, { checked: true, ok: true, idle: true, running: false, seqAligned: true, errorCode: null })
      assertReadOnly(controller, beforeA, eventsA, { inspects: 2, lists: 2 })

      // 6b: no assistant reply before the next user.
      const sB = addSession(controller, 'v6b')
      userText(controller, sB, `First request with ${MARKER}`)
      userText(controller, sB, 'Immediate correction from the user')
      const lateB = `Answer to the correction with ${MARKER}`
      assistantText(controller, sB, lateB)
      const beforeB = callCounts(controller)
      const eventsB = { [sB.sessionId]: cloneJson(controller.eventsFor(sB.sessionId)) }
      const resB = await verify(bridge, sB.sessionId, MARKER, { expectedExit: 2 })
      const b = resB.parsed
      assert.equal(b.verified, false)
      assert.equal(b.interveningUser, true)
      assert.equal(b.assistantFinalOk, false)
      assert.equal(b.assistantFinalOk, false)
      assert.equal(b.assistantReplies, 0)
      assert.equal(b.assistantReply, null)
      assert.equal(b.assistantStartReply, null)
      assert.equal(b.errorCode, 'INTERVENING_USER_MESSAGE')
      assert.deepEqual(b.errorCodes, ['INTERVENING_USER_MESSAGE', 'ASSISTANT_FINAL_NOT_FOUND'])
      assert.equal(b.terminalOk, true)
      assertReadOnly(controller, beforeB, eventsB, { inspects: 2, lists: 2 })

      // 6c: marker user with NO assistant reply at all (idle session) => ASSISTANT_FINAL_NOT_FOUND
      // (must not crash on a null/undefined final-reply sentinel).
      const sC = addSession(controller, 'v6c')
      const userCSeq = userText(controller, sC, `Unanswered marked request ${MARKER}`)
      const beforeC = callCounts(controller)
      const eventsC = { [sC.sessionId]: cloneJson(controller.eventsFor(sC.sessionId)) }
      const resC = await verify(bridge, sC.sessionId, MARKER, { expectedExit: 2 })
      const c = resC.parsed
      assert.equal(c.verified, false)
      assert.equal(c.userMarkerOk, true)
      assert.equal(c.userMessage.seq, userCSeq)
      assert.equal(c.assistantFinalOk, false)
      assert.equal(c.assistantOk, false)
      assert.equal(c.terminalOk, true, 'idle session with no assistant reply is terminal; only the reply is missing')
      assert.equal(c.assistantReplies, 0)
      assert.equal(c.assistantReply, null)
      assert.equal(c.assistantStartReply, null)
      assert.equal(c.interveningUser, false)
      assert.equal(c.errorCode, 'ASSISTANT_FINAL_NOT_FOUND')
      assert.deepEqual(c.errorCodes, ['ASSISTANT_FINAL_NOT_FOUND'])
      assertTerminal(c, {
        checked: true, ok: true, idle: true, running: false,
        lastSeq: userCSeq, historyLastSeq: userCSeq, seqAligned: true, errorCode: null,
      })
      assertReadOnly(controller, beforeC, eventsC, { inspects: 2, lists: 2 })
      return '6a intervening user => INTERVENING_USER_MESSAGE + marker-not-found, later turn ignored; 6b no reply before next user => INTERVENING_USER_MESSAGE + ASSISTANT_FINAL_NOT_FOUND; 6c no assistant at all => ASSISTANT_FINAL_NOT_FOUND; exit 2'
    })

    // -----------------------------------------------------------------------
    // V7 — marker present in no user message => early MARKER_NOT_FOUND (history read only).
    // -----------------------------------------------------------------------
    await runTest('V7 marker missing => verified:false MARKER_NOT_FOUND, no session call (1 inspect/1 list), terminal.checked:false, assistantReply:null, messagesTail present, exit 2, read-only', async () => {
      const session = addSession(controller, 'v7')
      userText(controller, session, 'Ordinary user request that contains no verification code.')
      const replyText = 'Ordinary assistant reply with no code either.'
      const replySeq = assistantText(controller, session, replyText)
      const before = callCounts(controller)
      const eventsBefore = { [session.sessionId]: cloneJson(controller.eventsFor(session.sessionId)) }
      const res = await verify(bridge, session.sessionId, MARKER, { expectedExit: 2 })
      const v = res.parsed
      assert.equal(v.verified, false)
      assert.equal(v.userMarkerOk, false)
      assert.equal(v.assistantFinalOk, false)
      assert.equal(v.assistantOk, false)
      assert.equal(v.terminalOk, false)
      assert.equal(v.assistantReply, null)
      assert.equal(v.assistantReplies, 0)
      assert.equal(v.errorCode, 'MARKER_NOT_FOUND')
      assert.deepEqual(v.errorCodes, ['MARKER_NOT_FOUND'])
      assert.equal(v.total, 2)
      assert.ok(Array.isArray(v.messagesTail) && v.messagesTail.length === 2, 'messagesTail carries the bounded history tail for diagnosis')
      assertTerminal(v, {
        checked: false, ok: false, idle: null, running: null,
        lastSeq: null, historyLastSeq: replySeq, seqAligned: false, errorCode: 'MARKER_NOT_FOUND',
      })
      assertReadOnly(controller, before, eventsBefore, { inspects: 1, lists: 1 })
      return 'no user marker => verified:false/MARKER_NOT_FOUND; only the history read (1 inspect, 1 list); terminal not checked; exit 2'
    })

    // -----------------------------------------------------------------------
    // V8 — terminal/session check unavailable: history read succeeds, session read times out.
    // assistantFinalOk must stay true; terminalOk false; verified false; no mutation.
    // -----------------------------------------------------------------------
    await runTest('V8 session/terminal unavailable (inspect timeout on the session read) => assistantFinalOk:true, terminalOk:false, TERMINAL_STATE_UNAVAILABLE detailCode INSPECT_TIMEOUT, no mutation, exit 2', async () => {
      const session = addSession(controller, 'v8')
      userText(controller, session, `Run check ${MARKER}`)
      assistantText(controller, session, 'Started...')
      const finalText = `Final answer: ${MARKER}`
      assistantText(controller, session, finalText)
      const eventsBefore = { [session.sessionId]: cloneJson(controller.eventsFor(session.sessionId)) }
      const before = callCounts(controller)
      controller.failInspect('timeout', { times: 1, skip: 1 })
      try {
        const res = await verify(bridge, session.sessionId, MARKER, { expectedExit: 2 })
        const v = res.parsed
        assert.equal(v.verified, false, 'cannot verify without a terminal-state read')
        assert.equal(v.assistantFinalOk, true, 'assistant final check is independent and still passes')
        assert.equal(v.terminalOk, false)
        assert.equal(v.assistantReplies, 2)
        assert.deepEqual(v.assistantReply, { seq: v.assistantReply.seq, text: finalText })
        assert.equal(v.errorCode, 'TERMINAL_STATE_UNAVAILABLE')
        assert.deepEqual(v.errorCodes, ['TERMINAL_STATE_UNAVAILABLE'])
        assertTerminal(v, {
          checked: false, ok: false, idle: null, running: null,
          lastSeq: null, historyLastSeq: v.assistantReply.seq, seqAligned: false,
          errorCode: 'TERMINAL_STATE_UNAVAILABLE', detailCode: 'INSPECT_TIMEOUT',
        })
        assertReadOnly(controller, before, eventsBefore, { inspects: 2, lists: 2 })
        assert.equal(controller.session(session.sessionId).running, false)
        return 'session read timeout => assistantFinalOk:true/terminalOk:false/TERMINAL_STATE_UNAVAILABLE detailCode INSPECT_TIMEOUT; events untouched; exit 2'
      } finally {
        controller.clearFaults()
      }
    })

    // -----------------------------------------------------------------------
    // V9 — session reports a stale lastSeq behind the final assistant reply.
    // Terminal must fail as TERMINAL_STATE_SEQ_MISMATCH even though the session is idle.
    // -----------------------------------------------------------------------
    await runTest('V9 idle session with lastSeq behind the final reply => assistantFinalOk:true, terminalOk:false, TERMINAL_STATE_SEQ_MISMATCH (terminal.seqAligned:false), exit 2, no mutation', async () => {
      const session = addSession(controller, 'v9')
      userText(controller, session, `Run check ${MARKER}`)
      const startSeq = assistantText(controller, session, 'Started...')
      const finalText = `Final answer: ${MARKER}`
      const finalSeq = assistantText(controller, session, finalText)
      const realInspect = controller.inspect
      let inspectCount = 0
      // First inspect = history (fresh); every later inspect = session read (stale snapshot that does
      // not include the final assistant event yet).
      controller.inspect = async (sessionId, signal) => {
        inspectCount += 1
        const inspection = await realInspect.call(controller, sessionId, signal)
        if (inspectCount >= 2 && sessionId === session.sessionId) {
          return { ...inspection, events: inspection.events.filter((event) => event.seq < finalSeq) }
        }
        return inspection
      }
      const before = callCounts(controller)
      try {
        const res = await verify(bridge, session.sessionId, MARKER, { expectedExit: 2 })
        const v = res.parsed
        assert.equal(v.verified, false)
        assert.equal(v.assistantFinalOk, true)
        assert.equal(v.terminalOk, false)
        assert.equal(v.errorCode, 'TERMINAL_STATE_SEQ_MISMATCH')
        assert.deepEqual(v.errorCodes, ['TERMINAL_STATE_SEQ_MISMATCH'])
        assertTerminal(v, {
          checked: true, ok: false, idle: true, running: false,
          lastSeq: startSeq, historyLastSeq: finalSeq, seqAligned: false,
          errorCode: 'TERMINAL_STATE_SEQ_MISMATCH',
        })
        assert.ok(v.terminal.lastSeq < finalSeq, 'stale session lastSeq must be behind the final reply seq')
        assert.ok(v.terminal.lastSeq < v.terminal.historyLastSeq, 'stale session lastSeq must be behind the history snapshot seq')
        assert.equal(inspectCount, 2, 'exactly history + session inspect reads')
        // Prompt/cancel/list bookkeeping is still read-only even with the stale wrapper.
        assert.equal(controller.promptCalls.length, before.prompts)
        assert.equal(controller.cancelCalls.length, before.cancels)
        assert.equal(controller.listCalls.length - before.lists, 2)
        assert.equal(controller.eventsFor(session.sessionId).length, 3, 'real event log untouched')
        return `stale session lastSeq=${startSeq} < finalSeq=${finalSeq} => assistantFinalOk:true/terminalOk:false/TERMINAL_STATE_SEQ_MISMATCH; exit 2`
      } finally {
        controller.inspect = realInspect
      }
    })

    // -----------------------------------------------------------------------
    // V10 — exact marker matching + --assistant-contains semantics.
    // -----------------------------------------------------------------------
    await runTest('V10 marker exactness + --assistant-contains: literal regex-special marker; contains must be in FINAL; missing contains => ASSISTANT_FINAL_CONTAINS_MISSING; marker+contains missing => both codes; exit 0 only verified', async () => {
      // 10a: regex-special marker is matched literally and the final reply still verifies.
      const sA = addSession(controller, 'v10a')
      userText(controller, sA, `Literal marker check: ${SPECIAL_MARKER}`)
      assistantText(controller, sA, 'Started the literal marker check.')
      const finalA = `Finished. Literal marker present: ${SPECIAL_MARKER} — end.`
      assistantText(controller, sA, finalA)
      const beforeA = callCounts(controller)
      const eventsA = { [sA.sessionId]: cloneJson(controller.eventsFor(sA.sessionId)) }
      const resA = await verify(bridge, sA.sessionId, SPECIAL_MARKER, { expectedExit: 0 })
      assert.equal(resA.parsed.verified, true, 'regex-special marker must be matched literally, not as a RegExp')
      assert.equal(resA.parsed.assistantFinalOk, true)
      assert.equal(resA.parsed.terminalOk, true)
      assert.equal(resA.parsed.assistantReply.text, finalA)
      assertReadOnly(controller, beforeA, eventsA, { inspects: 2, lists: 2 })

      // 10b: --assistant-contains present only in an earlier start reply, not in the final => false.
      const sB = addSession(controller, 'v10b')
      userText(controller, sB, `Run with marker ${MARKER} and required text ${NEEDLE}`)
      assistantText(controller, sB, `Start note: ${NEEDLE} (not final) and ${MARKER}`)
      const finalB = `Final result carries the marker ${MARKER} but not the other required text.`
      assistantText(controller, sB, finalB)
      const beforeB = callCounts(controller)
      const eventsB = { [sB.sessionId]: cloneJson(controller.eventsFor(sB.sessionId)) }
      const resB = await verify(bridge, sB.sessionId, MARKER, { contains: NEEDLE, expectedExit: 2 })
      const b = resB.parsed
      assert.equal(b.verified, false)
      assert.equal(b.assistantFinalOk, false, '--assistant-contains must be checked against the FINAL reply only')
      assert.equal(b.terminalOk, true)
      assert.equal(b.errorCode, 'ASSISTANT_FINAL_CONTAINS_MISSING')
      assert.deepEqual(b.errorCodes, ['ASSISTANT_FINAL_CONTAINS_MISSING'])
      assert.equal(b.assistantReply.text, finalB)
      assertReadOnly(controller, beforeB, eventsB, { inspects: 2, lists: 2 })

      // 10c: both exact marker and --assistant-contains in the final => verified:true.
      const sC = addSession(controller, 'v10c')
      userText(controller, sC, `Run with marker ${MARKER} and required text ${NEEDLE}`)
      assistantText(controller, sC, `Start note: ${NEEDLE} appears here first.`)
      const finalC = `Final result: ${MARKER} and ${NEEDLE} both present.`
      assistantText(controller, sC, finalC)
      const beforeC = callCounts(controller)
      const eventsC = { [sC.sessionId]: cloneJson(controller.eventsFor(sC.sessionId)) }
      const resC = await verify(bridge, sC.sessionId, MARKER, { contains: NEEDLE, expectedExit: 0 })
      assert.equal(resC.parsed.verified, true)
      assert.equal(resC.parsed.assistantFinalOk, true)
      assert.equal(resC.parsed.terminalOk, true)
      assert.deepEqual(resC.parsed.errorCodes, [])
      assert.equal(resC.parsed.assistantReply.text, finalC)
      assertReadOnly(controller, beforeC, eventsC, { inspects: 2, lists: 2 })

      // 10d: final has --assistant-contains but lacks the exact marker => marker code only.
      const sD = addSession(controller, 'v10d')
      userText(controller, sD, `Run with marker ${MARKER} and required text ${NEEDLE}`)
      assistantText(controller, sD, `Start note: ${MARKER}`)
      const finalD = `Final result has ${NEEDLE} but omits the verification code.`
      assistantText(controller, sD, finalD)
      const beforeD = callCounts(controller)
      const eventsD = { [sD.sessionId]: cloneJson(controller.eventsFor(sD.sessionId)) }
      const resD = await verify(bridge, sD.sessionId, MARKER, { contains: NEEDLE, expectedExit: 2 })
      const d = resD.parsed
      assert.equal(d.verified, false)
      assert.equal(d.assistantFinalOk, false)
      assert.equal(d.terminalOk, true)
      assert.equal(d.errorCode, 'ASSISTANT_FINAL_MARKER_NOT_FOUND')
      assert.deepEqual(d.errorCodes, ['ASSISTANT_FINAL_MARKER_NOT_FOUND'], 'contains matched the final; only the missing exact marker fails')
      assert.equal(d.assistantReply.text, finalD)
      assertReadOnly(controller, beforeD, eventsD, { inspects: 2, lists: 2 })

      // 10d2: final lacks BOTH the exact marker and --assistant-contains => both codes in order.
      const sD2 = addSession(controller, 'v10d2')
      userText(controller, sD2, `Run with marker ${MARKER} and required text ${NEEDLE}`)
      assistantText(controller, sD2, `Start note: ${MARKER} and ${NEEDLE}`)
      const finalD2 = 'Final result omits both the verification code and the required phrase.'
      assistantText(controller, sD2, finalD2)
      const beforeD2 = callCounts(controller)
      const eventsD2 = { [sD2.sessionId]: cloneJson(controller.eventsFor(sD2.sessionId)) }
      const resD2 = await verify(bridge, sD2.sessionId, MARKER, { contains: NEEDLE, expectedExit: 2 })
      const d2 = resD2.parsed
      assert.equal(d2.verified, false)
      assert.equal(d2.assistantFinalOk, false)
      assert.equal(d2.terminalOk, true)
      assert.equal(d2.errorCode, 'ASSISTANT_FINAL_MARKER_NOT_FOUND')
      assert.deepEqual(d2.errorCodes, ['ASSISTANT_FINAL_MARKER_NOT_FOUND', 'ASSISTANT_FINAL_CONTAINS_MISSING'])
      assert.equal(d2.assistantReply.text, finalD2)
      assertReadOnly(controller, beforeD2, eventsD2, { inspects: 2, lists: 2 })

      // 10e: marker exactness — modified marker (brackets dropped) in the final is not a match.
      const sE = addSession(controller, 'v10e')
      userText(controller, sE, `Run literal marker ${SPECIAL_MARKER}`)
      assistantText(controller, sE, 'Started...')
      const finalE = 'Final says TAG7f3a/ok without the exact bracketed marker.'
      assistantText(controller, sE, finalE)
      const resE = await verify(bridge, sE.sessionId, SPECIAL_MARKER, { expectedExit: 2 })
      assert.equal(resE.parsed.verified, false)
      assert.equal(resE.parsed.assistantFinalOk, false)
      assert.equal(resE.parsed.errorCode, 'ASSISTANT_FINAL_MARKER_NOT_FOUND')
      assert.deepEqual(resE.parsed.errorCodes, ['ASSISTANT_FINAL_MARKER_NOT_FOUND'])
      return 'literal regex-special marker verified; --assistant-contains enforced on FINAL only (missing => ASSISTANT_FINAL_CONTAINS_MISSING); marker+contains missing => both codes; near-miss marker not matched'
    })

    // -----------------------------------------------------------------------
    // V11 — latest user marker anchors the check; earlier marked turns are ignored.
    // -----------------------------------------------------------------------
    await runTest('V11 latest user marker is the anchor: earlier marked turn + marker reply ignored; latest marker user decides; intervening non-marker user after anchor still blocks even when the pre-user final carried the marker', async () => {
      // 11a: two marked user turns; the latest marked user's final lacks the marker.
      const sA = addSession(controller, 'v11a')
      userText(controller, sA, `First marked request ${MARKER}`)
      const oldReply = `First marked reply ${MARKER}`
      assistantText(controller, sA, oldReply)
      const user2Seq = userText(controller, sA, `Second marked request ${MARKER}`)
      const newReply = 'Second turn finished without repeating the verification code.'
      const newReplySeq = assistantText(controller, sA, newReply)
      const beforeA = callCounts(controller)
      const eventsA = { [sA.sessionId]: cloneJson(controller.eventsFor(sA.sessionId)) }
      const resA = await verify(bridge, sA.sessionId, MARKER, { expectedExit: 2 })
      const a = resA.parsed
      assert.equal(a.verified, false, 'the latest marked user is the anchor; an earlier marked reply must not verify it')
      assert.equal(a.userMessage.seq, user2Seq, 'anchor is the LATEST user message containing the marker')
      assert.equal(a.assistantFinalOk, false)
      assert.equal(a.assistantReplies, 1)
      assert.deepEqual(a.assistantReply, { seq: newReplySeq, text: newReply })
      assert.equal(a.errorCode, 'ASSISTANT_FINAL_MARKER_NOT_FOUND')
      assert.deepEqual(a.errorCodes, ['ASSISTANT_FINAL_MARKER_NOT_FOUND'])
      assert.equal(a.terminalOk, true)
      assertReadOnly(controller, beforeA, eventsA, { inspects: 2, lists: 2 })

      // 11b: after the anchor, the assistant reply BEFORE an intervening user carries the marker, and
      // the later turn's reply does not: intervening user alone must still fail the verification.
      const sB = addSession(controller, 'v11b')
      const anchorSeq = userText(controller, sB, `Anchored request ${MARKER}`)
      const beforeIntervening = `Reply before the interruption carries ${MARKER}`
      const beforeSeq = assistantText(controller, sB, beforeIntervening)
      userText(controller, sB, 'Follow-up message that does not contain the verification code')
      assistantText(controller, sB, 'Reply to the follow-up, no code here.')
      const beforeB = callCounts(controller)
      const eventsB = { [sB.sessionId]: cloneJson(controller.eventsFor(sB.sessionId)) }
      const resB = await verify(bridge, sB.sessionId, MARKER, { expectedExit: 2 })
      const b = resB.parsed
      assert.equal(b.verified, false, 'an intervening user message invalidates the marked turn even when the pre-interruption reply carried the marker')
      assert.equal(b.interveningUser, true)
      assert.equal(b.userMessage.seq, anchorSeq)
      assert.equal(b.assistantFinalOk, false)
      assert.equal(b.assistantReplies, 1)
      assert.deepEqual(b.assistantReply, { seq: beforeSeq, text: beforeIntervening })
      assert.equal(b.errorCode, 'INTERVENING_USER_MESSAGE')
      assert.deepEqual(b.errorCodes, ['INTERVENING_USER_MESSAGE'], 'marker was present in the pre-user final, so only the intervening-user code applies')
      assert.equal(b.terminalOk, true)
      assertReadOnly(controller, beforeB, eventsB, { inspects: 2, lists: 2 })
      return 'latest marked user anchors; earlier marked turn ignored; intervening user still blocks even with a marker-carrying pre-user final; exit 2'
    })

    // -----------------------------------------------------------------------
    // V12 — usage guards + unknown target + output hygiene (no token/paths).
    // -----------------------------------------------------------------------
    await runTest('V12 usage/CLI guards: missing --marker and missing --id => BAD_USAGE exit 1; unknown session => TARGET_NOT_FOUND exit 2; no bridge-only read for usage errors; no token/path leakage', async () => {
      const session = addSession(controller, 'v12')
      userText(controller, session, `Guard session ${MARKER}`)
      assistantText(controller, session, `Guard reply ${MARKER}`)

      // Missing --marker: usage error before any bridge call.
      const beforeA = callCounts(controller)
      const noMarker = await runClient(['verify-history', '--id', session.sessionId])
      assert.equal(noMarker.code, 1, `missing --marker exit code; stdout=${noMarker.stdout} stderr=${noMarker.stderr}`)
      assert.equal(noMarker.parsed?.ok, false)
      assert.equal(noMarker.parsed?.error?.code, 'BAD_USAGE')
      assert.equal(callCounts(controller).inspects, beforeA.inspects, 'usage error must not call the bridge')
      assert.equal(callCounts(controller).lists, beforeA.lists, 'usage error must not call the bridge')
      assertOutputHygiene(noMarker, bridge)

      // Missing --id: usage error before any bridge call.
      const beforeB = callCounts(controller)
      const noId = await runClient(['verify-history', '--marker', MARKER])
      assert.equal(noId.code, 1, `missing --id exit code; stdout=${noId.stdout} stderr=${noId.stderr}`)
      assert.equal(noId.parsed?.ok, false)
      assert.equal(noId.parsed?.error?.code, 'BAD_USAGE')
      assert.equal(callCounts(controller).inspects, beforeB.inspects)
      assert.equal(callCounts(controller).lists, beforeB.lists)
      assertOutputHygiene(noId, bridge)

      // Unknown session: the bridge returns a structured 404; the client surfaces TARGET_NOT_FOUND.
      const beforeC = callCounts(controller)
      const unknown = await runClient(['verify-history', '--id', 'session-verify-missing-instance', '--marker', MARKER])
      assert.equal(unknown.code, 2, `unknown session exit code; stdout=${unknown.stdout} stderr=${unknown.stderr}`)
      assert.equal(unknown.parsed?.ok, false)
      assert.equal(unknown.parsed?.error?.code, 'TARGET_NOT_FOUND')
      assert.ok(!unknown.stdout.includes(bridge.token), 'error output must not leak the bridge token')
      assert.ok(!unknown.stdout.includes(DATA_DIR), 'error output must not leak the bridge data dir')
      assert.equal(callCounts(controller).inspects, beforeC.inspects, 'unknown target must fail at list/target resolution before inspect')
      assert.equal(callCounts(controller).lists - beforeC.lists, 1, 'unknown target resolved by exactly one list read')
      assert.equal(controller.promptCalls.length, 0)
      assert.equal(controller.cancelCalls.length, 0)
      return 'missing --marker/--id => BAD_USAGE exit 1 without bridge calls; unknown id => TARGET_NOT_FOUND exit 2 (1 list, 0 inspect); no token/path leakage'
    })
  } finally {
    await bridge.dispose()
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
      const dir = dirname(REPORT_PATH)
      mkdirSync(dir, { recursive: true })
      writeFileSync(REPORT_PATH, `${JSON.stringify({
        schema: 1,
        generatedAt: new Date().toISOString(),
        evidence: 'mock-only synthetic verify-history CLI regression fixtures; NOT live acceptance',
        mockOnly: true,
        liveCalls: false,
        network: 'loopback only (127.0.0.1)',
        plugin: { path: 'plugin/dsh-dot-bridge.mjs', sha256: sha256(readFileSync(PLUGIN_PATH)) },
        client: { path: 'client/dot-bridge.mjs', sha256: sha256(readFileSync(CLIENT_PATH)) },
        helper: { path: 'test/helpers/heartbeat-fake.mjs', sha256: sha256(readFileSync(HELPER_PATH)) },
        testFile: { path: 'test/verify-history-regression.mjs', sha256: sha256(readFileSync(fileURLToPath(import.meta.url))) },
        testsPassed: passed,
        testsFailed: failed.length,
        results,
      }, null, 2)}\n`, 'utf8')
    } catch (error) {
      console.error(`warning: could not write VERIFY_HISTORY_EVIDENCE_OUT: ${error?.message ?? error}`)
    }
  }
  return { passed, total: results.length, failed: failed.length }
}

let summary
try {
  summary = await main()
} catch (error) {
  console.error(`VERIFY-HISTORY SELFTEST CRASHED${currentTest ? ` [${currentTest}]` : ''}: ${error?.stack ?? error}`)
  process.exit(1)
} finally {
  try { rmSync(TMP_ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
}
process.exit(summary.failed === 0 ? 0 : 1)
