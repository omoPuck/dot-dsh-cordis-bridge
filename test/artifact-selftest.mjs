#!/usr/bin/env node
/**
 * artifact-selftest.mjs — artifact-aware reply fixtures (mock only; NOT live acceptance).
 *
 * Exercises the staged plugin end-to-end through its real loopback HTTP surface with:
 *   - a fake sessionController that appends realistic DSH 0.2.0-rc.2 event sequences;
 *   - a fake live workspaceChanges service (summary(sessionId, seq));
 *   - real temporary files/junctions under a private mkdtemp root.
 *
 * No live host, no installed plugin, no desktop profile, no translation session, no credentials.
 *
 * Run: node test/artifact-selftest.mjs
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { deflateSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_PATH = resolve(HERE, '..', 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(HERE, '..', 'client', 'dot-bridge.mjs')
const REPORT_PATH = process.env.ARTIFACT_EVIDENCE_OUT

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

// Minimal, independently parseable fixture builders for natural-task outputs (no external deps).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32Buffer(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32Buffer(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([length, typeBuf, data, crc])
}

function buildMinimalPng() {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const idat = deflateSync(Buffer.from([0, 0xff, 0x40, 0x20]))
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

function buildMinimalZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  const now = new Date(2026, 11, 24, 10, 0, 0)
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xffff
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const crc = crc32Buffer(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + data.length
  }
  const centralBuffer = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBuffer, end])
}

function xmlEscape(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function buildMinimalDocx(text) {
  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>'
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>'
  const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + `<w:p><w:r><w:t>${xmlEscape(text)}</w:t></w:r></w:p>`
    + '</w:body></w:document>'
  return buildMinimalZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/_rels/document.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>' },
  ])
}

function buildMinimalPdf(text) {
  const escaped = String(text).replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'))
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xrefOffset = Buffer.byteLength(pdf, 'ascii')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i += 1) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'ascii')
}

function buildMinimalSvg(text) {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">`
    + `<rect width="320" height="180" fill="#f4f6f8"/><text x="16" y="96" font-size="16">${xmlEscape(text)}</text></svg>\n`,
    'utf8',
  )
}

function normalizeForCompare(p) {
  const normalized = resolve(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function writePreflight(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  if (process.platform !== 'win32') return
  const currentUserSid = plugin.__test.currentWindowsUserSid()
  const payload = {
    schema: 1,
    bridge: 'dsh-dot-bridge',
    dataDir: realpathSync(dataDir),
    currentUserSid,
    inheritanceDisabled: true,
    entries: [
      { sid: currentUserSid, access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-18', access: 'Allow', inherited: false, rights: 'FullControl' },
      { sid: 'S-1-5-32-544', access: 'Allow', inherited: false, rights: 'FullControl' },
    ],
    verifiedAt: new Date().toISOString(),
    installer: 'test/artifact-selftest.mjs (mock preflight)',
  }
  writeFileSync(join(dataDir, plugin.__test.PREFLIGHT_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { apply, __test } = plugin

// ---------------------------------------------------------------------------
// Fake workspaceChanges service + fake sessionController
// ---------------------------------------------------------------------------
function createArtifactController({ registerSummary }) {
  const sessions = new Map()
  const prompts = []
  const timers = new Set()
  const clock = 1_700_000_000_000
  const uploadReceipts = new Map()
  let uploadSeq = 0
  const createCalls = []
  const renameCalls = []

  const defaultFixture = {
    async run({ turn, push }) {
      finishTurn(push, turn, 1, 'NATIVE_MOCK_REPLY')
    },
  }

  const workspaceEntities = new Map()
  const workspaceByPath = new Map()
  let workspaceSeq = 0
  const workspaceRegistry = {
    list() { return [...workspaceEntities.values()] },
    get(id) { return workspaceEntities.get(id) },
    async resolveByPath(path) {
      let real
      try { real = realpathSync(path) } catch { return undefined }
      return workspaceByPath.get(normalizeForCompare(real))
    },
    async create(path, title) {
      const real = realpathSync(path)
      if (!statSync(real).isDirectory()) throw new Error('workspace path is not a directory')
      const existing = workspaceByPath.get(normalizeForCompare(real))
      if (existing !== undefined) return existing
      const id = `workspace-${String(++workspaceSeq).padStart(4, '0')}`
      const now = new Date().toISOString()
      const entity = {
        id,
        path: real,
        title: title ?? basename(real),
        sessionIds: [],
        createdAt: now,
        updatedAt: now,
        async attachSession(sessionId) {
          const session = sessions.get(sessionId)
          if (session === undefined) throw new Error(`workspace attach: unknown session ${sessionId}`)
          if (normalizeForCompare(session.cwd) !== normalizeForCompare(this.path)) throw new Error('workspace attach: cwd mismatch')
          if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId)
          return sessionId
        },
      }
      workspaceEntities.set(id, entity)
      workspaceByPath.set(normalizeForCompare(real), entity)
      return entity
    },
  }

  const fileUploads = {
    uploadCalls: [],
    failNext: false,
    async upload(agent, request, signal) {
      this.uploadCalls.push({ sessionId: agent?.session?.id, name: request?.name })
      if (this.failNext) {
        this.failNext = false
        throw new Error('mock upload failure')
      }
      const data = Buffer.from(String(request?.data ?? ''), 'base64')
      if (data.toString('base64') !== request.data) throw new Error('non-canonical base64')
      const ref = { attachmentId: `sha256:${sha256Hex(data)}`, name: String(request?.name ?? 'file'), bytes: data.length }
      const receiptId = `receipt-${++uploadSeq}`
      uploadReceipts.set(receiptId, { ref, sessionId: agent?.session?.id })
      return { receiptId, file: ref }
    },
    resolve(agent, receiptId) {
      const entry = uploadReceipts.get(receiptId)
      if (entry === undefined || entry.sessionId !== agent?.session?.id) return undefined
      return entry.ref
    },
  }

  function makeSession({ sessionId, title, cwd, fixture, seedTurn }) {
    const events = []
    let seq = 0
    const push = (type, data) => {
      const event = { type, seq: seq++, time: clock, data }
      events.push(event)
      return event
    }
    const session = {
      sessionId, title: title ?? '', cwd, running: false, blank: false, updatedAt: clock,
      // Real wall-clock session creation time (native header createdAt is a real ms timestamp; 0.8
      // create reconciliation checks it against the create-attempt evidence window).
      createdAt: Date.now(),
      events, turnCount: 0, fixture: fixture ?? defaultFixture, push,
    }
    sessions.set(sessionId, session)
    if (seedTurn === true) {
      push('turn/start', { turn: 1 })
      push('step/start', { turn: 1, step: 1 })
      push('user/message', {
        id: 'seed-user', role: 'user', content: [{ type: 'text', text: 'seed prompt' }], source: { kind: 'user' },
      })
      push('assistant/message', {
        turn: 1, step: 1,
        message: {
          id: 'seed-assistant', role: 'assistant', content: [{ type: 'text', text: 'seed reply' }],
          source: { kind: 'model', provider: 'mock', model: 'mock' },
        },
      })
      push('step/end', { turn: 1, step: 1 })
      push('turn/end', { turn: 1, reason: { kind: 'completed' } })
      session.turnCount = 1
      if (typeof session.fixture.seed === 'function') session.fixture.seed({ session, push, turn: 1 })
    }
    return session
  }

  function addSession({ sessionId, title, cwd, fixture }) {
    return makeSession({ sessionId, title, cwd, fixture, seedTurn: true })
  }

  function schedule(fn, ms) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      try { fn() } catch { /* fixture timers are best effort */ }
    }, ms)
    timers.add(timer)
    timer.unref?.()
    return timer
  }

  function resolveNativeContent(sessionId, rawContent) {
    return rawContent.map((part) => {
      if (part === null || typeof part !== 'object') return part
      if (part.type === 'file') {
        const ref = fileUploads.resolve({ session: { id: sessionId } }, part.receiptId)
        if (ref === undefined) throw new Error('FILE_NOT_STAGED')
        return { type: 'file', attachment: { ...ref } }
      }
      if (part.type === 'image') {
        const data = Buffer.from(String(part.data ?? ''), 'base64')
        if (data.toString('base64') !== part.data) throw new Error('INVALID_IMAGE_BASE64')
        return {
          type: 'image',
          attachment: {
            attachmentId: `sha256:${sha256Hex(data)}`,
            mediaType: part.mediaType,
            bytes: data.length,
            width: 1,
            height: 1,
            ...(typeof part.name === 'string' && part.name !== '' ? { name: part.name } : {}),
          },
        }
      }
      return { type: 'text', text: String(part.text ?? '') }
    })
  }

  return {
    sessions,
    prompts,
    addSession,
    workspaceRegistry,
    fileUploads,
    createCalls,
    renameCalls,
    createFailMode: null,
    renameFailNext: false,
    onCreate: null,
    schedule,
    setFixture(sessionId, fixture) {
      const session = sessions.get(sessionId)
      if (session !== undefined) session.fixture = fixture
    },
    clearTimers() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    },
    async resolveAgent(sessionId) {
      const session = sessions.get(sessionId)
      if (session === undefined) return { error: { code: 'session/not-found' } }
      return { id: sessionId, session: { id: sessionId, header: { id: sessionId, cwd: session.cwd } }, ctx: {} }
    },
    async create(request) {
      createCalls.push({ ...request })
      if (typeof this.onCreate === 'function') this.onCreate(request)
      if (this.createFailMode === 'before') {
        this.createFailMode = null
        throw new Error('mock native create failed before creating a session')
      }
      if (request.workspaceId !== undefined && request.cwd !== undefined) throw new Error('workspaceId or cwd, not both')
      let workspace
      let cwd
      if (request.workspaceId !== undefined) {
        workspace = workspaceRegistry.get(request.workspaceId)
        if (workspace === undefined) throw new Error('workspace not found')
        cwd = workspace.path
      } else {
        if (typeof request.cwd !== 'string' || request.cwd === '') throw new Error('cwd required')
        mkdirSync(request.cwd, { recursive: true })
        cwd = realpathSync(request.cwd)
      }
      const sessionId = request.sessionId ?? `session-${randomUUID()}`
      const session = makeSession({ sessionId, title: '', cwd, fixture: defaultFixture, seedTurn: false })
      session.blank = true
      if (workspace !== undefined) await workspace.attachSession(sessionId)
      if (this.createFailMode === 'after-session') {
        this.createFailMode = null
        throw new Error('mock native create failed after creating the session')
      }
      return { sessionId, ...(request.agentPreset !== undefined ? { agentPreset: request.agentPreset } : {}) }
    },
    async rename(request) {
      renameCalls.push({ ...request })
      if (this.renameFailNext) {
        this.renameFailNext = false
        throw new Error('mock rename failure')
      }
      const session = sessions.get(request.sessionId)
      if (session === undefined) throw new Error('session not found')
      session.title = request.title
      const event = session.push('session/title', { title: request.title })
      return { title: request.title, seq: event.seq }
    },
    async list() {
      return {
        items: [...sessions.values()].map((session) => ({
          sessionId: session.sessionId,
          updatedAt: session.updatedAt,
          running: session.running,
          blank: session.blank,
          cwd: session.cwd,
          projections: { asOfSeq: 0, values: { title: session.title } },
        })),
      }
    },
    async inspect(sessionId) {
      const session = sessions.get(sessionId)
      if (session === undefined) {
        // Native shape (A task-9): inspect unknown throws plain ApiSessionNotFound, message
        // `session "<id>" not found`, with NO .code; 0.8 create reconciliation distinguishes this
        // from a transient inspect failure.
        const notFound = new Error(`session "${sessionId}" not found`)
        notFound.name = 'ApiSessionNotFound'
        throw notFound
      }
      // 0.8 create reconciliation reads the native header shape: id, cwd, title, createdAt, isSeeded
      // (ordinary sessions have no origin). `sessionId` is kept as a compatibility alias.
      return {
        meta: { id: sessionId, sessionId, cwd: session.cwd, title: session.title, createdAt: session.createdAt, isSeeded: false },
        inheritedEventCount: 0,
        events: session.events.slice(),
      }
    },
    async prompt(request) {
      const session = sessions.get(request.sessionId)
      if (session === undefined) throw new Error(`fake prompt: unknown session ${request.sessionId}`)
      const rawContent = Array.isArray(request.content) ? request.content : []
      const text = rawContent
        .filter((part) => part !== null && typeof part === 'object' && part.type === 'text')
        .map((part) => String(part.text ?? ''))
        .join('')
      const nativeContent = typeof session.fixture.userContent === 'function'
        ? session.fixture.userContent(text)
        : (session.fixture.userContent ?? resolveNativeContent(session.sessionId, rawContent))
      prompts.push({
        sessionId: session.sessionId, requestId: request.requestId, mode: request.mode, text,
        content: rawContent, resolvedContent: nativeContent,
      })
      const turn = session.turnCount + 1
      session.turnCount = turn
      session.blank = false
      session.push('turn/start', { turn })
      session.push('step/start', { turn, step: 1 })
      session.push('user/message', {
        id: `user-${turn}`, role: 'user', content: nativeContent, source: { kind: 'user', rpcId: request.requestId },
      })
      session.running = true
      try {
        await session.fixture.run({
          session,
          turn,
          requestId: request.requestId,
          text,
          push: session.push,
          schedule,
          registerSummary: (seq, summary) => registerSummary(session.sessionId, seq, summary),
        })
      } finally {
        session.running = false
        session.updatedAt = clock + 1000
      }
      return { accepted: true }
    },
  }
}

// ---------------------------------------------------------------------------
// Event helpers (shapes match observed live DSH 0.2.0-rc.2 events)
// ---------------------------------------------------------------------------
const MOCK_MODEL_SOURCE = { kind: 'model', provider: 'mock', model: 'mock' }

function pushAssistant(push, turn, step, content) {
  return push('assistant/message', {
    turn,
    step,
    message: {
      id: `assistant-${turn}-${step}-${content.length}`,
      role: 'assistant',
      content,
      source: { ...MOCK_MODEL_SOURCE },
    },
  })
}

function toolCallBlock(callId, name, args) {
  return { type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }
}

function pushToolCall(push, turn, step, callId, name, args) {
  return push('tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
}

function pushToolResult(push, turn, step, callId, text, { isError = false, meta } = {}) {
  const data = {
    turn,
    step,
    message: {
      id: `tool-${callId}`,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text }],
      isError,
    },
  }
  if (meta !== undefined) data.meta = meta
  return push('tool/result', data)
}

function pushPresentEvent(push, turn, callId, files) {
  return push('deliverables/presented', { turn, callId, files })
}

function writeResultText(path) {
  return `<path>${path}</path>\n<type>file</type>\n<content>\nCreated file\n</content>`
}

function pushWorkspaceChanges(push, registerSummary, turn, cwd, files, totals = {}) {
  const event = push('workspace/changes', { turn })
  const added = totals.added ?? files.reduce((sum, file) => sum + (file.added ?? 0), 0)
  const deleted = totals.deleted ?? files.reduce((sum, file) => sum + (file.deleted ?? 0), 0)
  registerSummary(event.seq, {
    turn,
    cwd,
    files: files.map((file) => ({
      display: file.display ?? file.path,
      ...file,
    })),
    total: totals.total ?? files.length,
    added,
    deleted,
  })
  return event
}

function finishTurn(push, turn, step, text, { reason = 'completed', beforeEnd } = {}) {
  push('step/start', { turn, step })
  pushAssistant(push, turn, step, [{ type: 'text', text }])
  push('step/end', { turn, step })
  if (typeof beforeEnd === 'function') beforeEnd()
  push('turn/end', { turn, reason: { kind: reason } })
}

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------
function createCaseContext(tmpRoot, dataDir, name) {
  const caseRoot = join(tmpRoot, 'fixtures', name)
  const workspace = join(caseRoot, 'workspace')
  const external = join(tmpRoot, 'authorized-output', name)
  const authorizedInput = join(tmpRoot, 'authorized-input', name)
  const unauthorized = join(tmpRoot, 'unauthorized-output', name)
  for (const path of [workspace, external, authorizedInput, unauthorized]) mkdirSync(path, { recursive: true })
  return {
    name,
    caseRoot,
    workspace,
    external,
    authorizedInput,
    unauthorized,
    tmpRoot,
    dataDir,
    abs(rel) { return join(workspace, rel) },
    writeWorkspace(rel, content = '') {
      const path = join(workspace, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf8')
      return path
    },
    writeExternal(rel, content = '') {
      const path = join(external, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf8')
      return path
    },
    writeAuthorizedInput(rel, content = '') {
      const path = join(authorizedInput, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf8')
      return path
    },
    writeUnauthorized(rel, content = '') {
      const path = join(unauthorized, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf8')
      return path
    },
    makeJunction(linkRel, target) {
      const path = join(workspace, linkRel)
      mkdirSync(dirname(path), { recursive: true })
      symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
      return path
    },
  }
}

function artifactByName(value, name) {
  return value.artifacts.find((artifact) => artifact.name === name)
}

function assertVerifiedFile(artifact, path) {
  assert.equal(artifact.path, realpathSync(path))
  assert.equal(artifact.size, readFileSync(path).length)
  assert.equal(artifact.sha256, sha256File(path))
  assert.equal(artifact.verification.sha256Verified, true)
}

const fixtures = [
  {
    id: 'text-only',
    build() {
      return {
        title: 'artifact text-only',
        requestText: '请只回复文本，不要生成文件。',
        replyText: '这是纯文本回复，没有文件。',
        async run({ turn, push }) {
          finishTurn(push, turn, 1, '这是纯文本回复，没有文件。')
        },
      }
    },
    assert(value, ctx) {
      assert.equal(value.reply, ctx.replyText)
      assert.equal(value.artifactStatus, 'none')
      assert.deepEqual(value.artifacts, [])
      assert.deepEqual(value.artifactIssues, [])
      assert.deepEqual(value.unsupportedContent, [])
      assert.equal(value.artifactSummary.status, 'none')
      assert.equal(value.artifactSummary.workspaceChanges.status, 'not_applicable')
      assert.equal(value.artifactSummary.inference.textLinks, false)
    },
  },
  {
    id: 'generated-text',
    build(ctx) {
      return {
        title: 'artifact generated text',
        requestText: '帮我生成一份总结文本。',
        replyText: '已完成：draft.txt 与 summary.txt。',
        async run({ turn, push, registerSummary }) {
          const draft = ctx.abs('draft.txt')
          const summary = ctx.abs('summary.txt')
          ctx.writeWorkspace('draft.txt', 'draft content line 1\n')
          ctx.writeWorkspace('summary.txt', 'summary content\n')

          push('step/start', { turn, step: 1 })
          const writeArgs1 = { file_path: draft, content: 'draft content line 1\n' }
          pushAssistant(push, turn, 1, [toolCallBlock('call-write-1', 'write', writeArgs1)])
          pushToolCall(push, turn, 1, 'call-write-1', 'write', writeArgs1)
          pushToolResult(push, turn, 1, 'call-write-1', writeResultText(draft), { meta: { operation: 'create', diffs: [] } })
          push('step/end', { turn, step: 1 })

          push('step/start', { turn, step: 2 })
          const writeArgs2 = { file_path: summary, content: 'summary content\n' }
          pushAssistant(push, turn, 2, [toolCallBlock('call-write-2', 'write', writeArgs2)])
          pushToolCall(push, turn, 2, 'call-write-2', 'write', writeArgs2)
          pushToolResult(push, turn, 2, 'call-write-2', writeResultText(summary), { meta: { operation: 'create', diffs: [] } })
          push('step/end', { turn, step: 2 })

          push('step/start', { turn, step: 3 })
          const presentArgs = { files: [{ path: summary, description: 'Summary text' }] }
          pushAssistant(push, turn, 3, [toolCallBlock('call-present-1', 'present', presentArgs)])
          pushToolCall(push, turn, 3, 'call-present-1', 'present', presentArgs)
          pushToolResult(push, turn, 3, 'call-present-1', `Presented ${summary}`)
          pushPresentEvent(push, turn, 'call-present-1', [{ path: summary, description: 'Summary text' }])
          push('step/end', { turn, step: 3 })

          pushWorkspaceChanges(push, registerSummary, turn, ctx.workspace, [
            { path: 'draft.txt', added: 1, deleted: 0 },
            { path: 'summary.txt', added: 1, deleted: 0 },
          ])
          finishTurn(push, turn, 4, '已完成：draft.txt 与 summary.txt。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'available')
          assert.equal(value.artifacts.length, 2)
          const draft = artifactByName(value, 'draft.txt')
          const summary = artifactByName(value, 'summary.txt')
          assert.ok(draft && summary)
          assertVerifiedFile(draft, ctx.abs('draft.txt'))
          assertVerifiedFile(summary, ctx.abs('summary.txt'))
          assert.equal(draft.declaration, 'tool-output')
          assert.equal(draft.explicit, false)
          assert.equal(draft.kind, 'text')
          assert.equal(draft.source.type, 'tool/result')
          assert.equal(draft.source.tool, 'write')
          assert.ok(draft.evidence.some((evidence) => evidence.type === 'workspace/changes'))
          assert.equal(summary.declaration, 'presented')
          assert.equal(summary.explicit, true)
          assert.equal(summary.description, 'Summary text')
          assert.equal(summary.source.type, 'deliverables/presented')
          assert.equal(summary.source.tool, 'present')
          assert.equal(summary.source.callVerified, true)
          assert.ok(summary.evidence.some((evidence) => evidence.type === 'tool/result'))
          assert.ok(summary.evidence.some((evidence) => evidence.type === 'workspace/changes'))
          assert.equal(value.artifactSummary.declared, 1)
          assert.equal(value.artifactSummary.toolOutput, 1)
          assert.equal(value.artifactSummary.workspaceChanges.status, 'available')
          assert.equal(value.artifactSummary.workspaceChanges.total, 2)
          assert.deepEqual(value.artifactIssues, [])
          assert.equal(summary.correlation.requestId, value.requestId)
          assert.equal(summary.correlation.turn, value.turn)
          assert.equal(summary.correlation.userSeq, value.userSeq)
          assert.equal(summary.correlation.replySeq, value.replySeq)
          assert.equal(draft.correlation.requestId, value.requestId)
        },
      }
    },
  },
  {
    id: 'generated-pdf',
    build(ctx) {
      const pdfPath = ctx.abs('report.pdf')
      const pdfContent = '%PDF-1.4\nmock pdf bytes for artifact fixture\n'
      return {
        title: 'artifact generated pdf',
        requestText: '帮我生成一份 PDF 报告。',
        replyText: 'PDF 已生成：report.pdf。',
        pdfPath,
        async run({ turn, push, registerSummary }) {
          ctx.writeWorkspace('report.pdf', pdfContent)
          push('step/start', { turn, step: 1 })
          const shellArgs = { command: 'python make_report.py' }
          pushAssistant(push, turn, 1, [toolCallBlock('call-shell-1', 'pwsh', shellArgs)])
          pushToolCall(push, turn, 1, 'call-shell-1', 'pwsh', shellArgs)
          pushToolResult(push, turn, 1, 'call-shell-1', 'report.pdf written')
          push('step/end', { turn, step: 1 })

          push('step/start', { turn, step: 2 })
          const presentArgs = { files: [{ path: pdfPath, description: 'PDF report' }] }
          pushAssistant(push, turn, 2, [toolCallBlock('call-present-1', 'present', presentArgs)])
          pushToolCall(push, turn, 2, 'call-present-1', 'present', presentArgs)
          // Live ordering (observed 10:30): deliverables/presented is appended before the durable tool/result.
          pushPresentEvent(push, turn, 'call-present-1', [{ path: pdfPath, description: 'PDF report' }])
          pushToolResult(push, turn, 2, 'call-present-1', `Presented ${pdfPath}`)
          push('step/end', { turn, step: 2 })

          pushWorkspaceChanges(push, registerSummary, turn, ctx.workspace, [
            { path: 'report.pdf', added: 2, deleted: 0 },
          ])
          finishTurn(push, turn, 3, 'PDF 已生成：report.pdf。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'available')
          assert.equal(value.artifacts.length, 1)
          const pdf = value.artifacts[0]
          assert.equal(pdf.name, 'report.pdf')
          assert.equal(pdf.kind, 'pdf')
          assert.equal(pdf.mediaType, 'application/pdf')
          assert.equal(pdf.declaration, 'presented')
          assert.equal(pdf.source.type, 'deliverables/presented')
          assertVerifiedFile(pdf, ctx.abs('report.pdf'))
          assert.equal(pdf.workspaceRelativePath, 'report.pdf')
          assert.ok(pdf.evidence.some((evidence) => evidence.type === 'workspace/changes'))
          assert.equal(value.artifactSummary.changedOnly, 0)
          assert.equal(value.artifactSummary.workspaceChanges.status, 'available')
        },
      }
    },
  },
  {
    id: 'attached-file',
    build() {
      const fileId = `sha256:${'a'.repeat(64)}`
      const imageId = `sha256:${'b'.repeat(64)}`
      return {
        title: 'artifact attached file blocks',
        requestText: '把附件展示给我。',
        replyText: '附件如下。',
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          pushAssistant(push, turn, 1, [
            { type: 'text', text: '附件如下。' },
            { type: 'file', attachment: { attachmentId: fileId, name: 'attached.pdf', bytes: 1234 } },
            {
              type: 'image',
              attachment: {
                attachmentId: imageId, mediaType: 'image/png', bytes: 4321, width: 800, height: 600, name: 'figure.png',
              },
            },
          ])
          push('step/end', { turn, step: 1 })
          push('turn/end', { turn, reason: { kind: 'completed' } })
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'available')
          assert.equal(value.artifacts.length, 2)
          const file = artifactByName(value, 'attached.pdf')
          const image = artifactByName(value, 'figure.png')
          assert.ok(file && image)
          assert.equal(file.type, 'attachment-reference')
          assert.equal(file.path, null)
          assert.equal(file.kind, 'pdf')
          assert.equal(file.availability, 'reference')
          assert.equal(file.size, null)
          assert.equal(file.sha256, null)
          assert.equal(file.verification.reference, true)
          assert.equal(file.verification.sha256Verified, false)
          assert.equal(file.reference.attachmentId, fileId)
          assert.equal(file.reference.bytes, 1234)
          assert.equal(file.declaration, 'attachment')
          assert.equal(file.explicit, true)
          assert.equal(file.source.type, 'assistant/message')
          assert.equal(file.source.blockType, 'file')
          assert.equal(file.evidence.length, 1)
          assert.equal(file.correlation.requestId, value.requestId)
          assert.equal(image.kind, 'image')
          assert.equal(image.mediaType, 'image/png')
          assert.equal(image.reference.mediaType, 'image/png')
          assert.equal(image.reference.width, 800)
          assert.equal(image.reference.height, 600)
          assert.equal(value.artifactSummary.attachmentReferences, 2)
          assert.deepEqual(value.unsupportedContent, [])
          assert.equal(value.artifactSummary.workspaceChanges.status, 'not_applicable')
        },
      }
    },
  },
  {
    id: 'unsupported-content',
    build() {
      return {
        title: 'artifact unsupported content',
        requestText: '请把附件作为结构化内容返回。',
        replyText: '这是回复。',
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          pushAssistant(push, turn, 1, [
            { type: 'text', text: '这是回复。' },
            { type: 'tool-addition', toolName: 'mystery' },
          ])
          push('step/end', { turn, step: 1 })
          push('turn/end', { turn, reason: { kind: 'completed' } })
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'unavailable')
          assert.equal(value.artifacts.length, 0)
          assert.equal(value.unsupportedContent.length, 1)
          assert.equal(value.unsupportedContent[0].blockType, 'tool-addition')
          assert.equal(value.unsupportedContent[0].reason, 'unsupported_assistant_content_block')
          assert.equal(value.artifactSummary.unsupportedCount, 1)
        },
      }
    },
  },
  {
    id: 'present-event-missing',
    build(ctx) {
      const pdf = ctx.writeWorkspace('declared.pdf', '%PDF-1.4\nmock\n')
      return {
        title: 'artifact present event missing',
        requestText: '帮我展示 PDF。',
        replyText: '已展示文件。',
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          const args = { files: [{ path: pdf, description: 'PDF' }] }
          pushAssistant(push, turn, 1, [toolCallBlock('call-present-1', 'present', args)])
          pushToolCall(push, turn, 1, 'call-present-1', 'present', args)
          pushToolResult(push, turn, 1, 'call-present-1', `Presented ${pdf}`)
          push('step/end', { turn, step: 1 })
          finishTurn(push, turn, 2, '已展示文件。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'unavailable')
          assert.equal(value.artifacts.length, 0)
          assert.ok(value.artifactIssues.some((issue) => issue.code === 'PRESENT_EVENT_MISSING'))
          assert.equal(value.artifactSummary.workspaceChanges.status, 'not_applicable')
        },
      }
    },
  },
  {
    id: 'failure',
    build(ctx) {
      const target = ctx.abs('failed.txt')
      return {
        title: 'artifact failed write',
        requestText: '帮我写一个文件。',
        replyText: '写入失败，没有生成文件。',
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          const args = { file_path: target, content: 'never written' }
          pushAssistant(push, turn, 1, [toolCallBlock('call-write-fail', 'write', args)])
          pushToolCall(push, turn, 1, 'call-write-fail', 'write', args)
          pushToolResult(push, turn, 1, 'call-write-fail', 'Error: disk full', { isError: true })
          push('step/end', { turn, step: 1 })
          finishTurn(push, turn, 2, '写入失败，没有生成文件。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'unavailable')
          assert.equal(value.artifacts.length, 0)
          assert.ok(value.artifactIssues.some((issue) => issue.code === 'TOOL_RESULT_FAILED'))
          assert.equal(value.artifactSummary.workspaceChanges.status, 'not_applicable')
        },
      }
    },
  },
  {
    id: 'failure-turn',
    build() {
      return {
        title: 'artifact failed turn',
        requestText: '帮我生成报告。',
        replyText: 'partial assistant text before failure',
        // FIELD-REGRESSIONS semantics: a failed turn is NOT completed_no_text; committed public partial text is
        // preserved but marked non-final, and artifacts are not claimed as completed output.
        expectedStatus: 'failed',
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          pushAssistant(push, turn, 1, [{ type: 'text', text: 'partial assistant text before failure' }])
          push('step/end', { turn, step: 1 })
          push('turn/end', { turn, reason: { kind: 'error', error: { code: 'RATE_LIMITED', retryable: true } } })
        },
        assert(value) {
          assert.equal(value.reply, 'partial assistant text before failure')
          assert.equal(value.status, 'failed')
          assert.equal(value.turnReasonKind, 'error')
          assert.equal(value.final, false)
          assert.equal(value.finalAvailable, false)
          assert.equal(value.partial, true)
          assert.equal(value.errorCode, 'NATIVE_RATE_LIMITED')
          assert.equal(value.retryable, true)
          assert.equal(value.artifactStatus, 'unavailable')
          assert.equal(value.artifacts.length, 0)
          assert.ok(value.artifactIssues.some((issue) => issue.code === 'TURN_REASON_NOT_COMPLETED'))
        },
      }
    },
  },
  {
    id: 'text-link-not-inferred',
    build(ctx) {
      ctx.writeWorkspace('report.pdf', '%PDF-1.4\nmock\n')
      ctx.writeWorkspace('figure.png', 'not a real png')
      return {
        title: 'artifact text links are not inferred',
        requestText: '给我报告和图片。',
        replyText: '结果见 [report](report.pdf) 与 ![图](figure.png)。',
        async run({ turn, push }) {
          finishTurn(push, turn, 1, '结果见 [report](report.pdf) 与 ![图](figure.png)。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'none')
          assert.equal(value.artifacts.length, 0)
          assert.equal(value.artifactSummary.inference.textLinks, false)
        },
      }
    },
  },
  {
    id: 'sensitive-paths',
    build(ctx) {
      ctx.writeWorkspace('public.txt', 'public content\n')
      ctx.writeWorkspace('.ssh/id_rsa', 'FAKE PRIVATE KEY\n')
      ctx.writeWorkspace('.dsh/.credentials.yaml', 'fake: credential\n')
      ctx.writeWorkspace('.env', 'SECRET=fixture\n')
      const tokenPath = join(ctx.dataDir, 'token')
      return {
        title: 'artifact sensitive paths',
        requestText: '返回所有文件。',
        replyText: '已返回可公开文件。',
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          const files = [
            { path: 'public.txt', description: 'Public file' },
            { path: '.ssh/id_rsa' },
            { path: '.dsh/.credentials.yaml' },
            { path: '.env' },
            { path: tokenPath },
          ]
          const args = { files }
          pushAssistant(push, turn, 1, [toolCallBlock('call-present-1', 'present', args)])
          pushToolCall(push, turn, 1, 'call-present-1', 'present', args)
          pushToolResult(push, turn, 1, 'call-present-1', 'Presented files')
          pushPresentEvent(push, turn, 'call-present-1', files)
          push('step/end', { turn, step: 1 })
          finishTurn(push, turn, 2, '已返回可公开文件。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'partial')
          assert.equal(value.artifacts.length, 1)
          assert.equal(value.artifacts[0].name, 'public.txt')
          const codes = value.artifactIssues.map((issue) => issue.code)
          assert.ok(codes.includes('ARTIFACT_PATH_SENSITIVE'))
          assert.ok(codes.includes('ARTIFACT_PATH_BRIDGE_DATA'))
          assert.ok(value.artifactIssues.some((issue) => issue.code === 'ARTIFACT_PATH_SENSITIVE'))
          const serialized = JSON.stringify(value)
          for (const forbidden of ['id_rsa', '.credentials.yaml', '.env', 'FAKE PRIVATE KEY', readFileSync(join(ctx.dataDir, 'token'), 'utf8').trim()]) {
            assert.ok(!serialized.includes(forbidden), `sensitive value leaked into response: ${forbidden}`)
          }
        },
      }
    },
  },
  {
    id: 'malicious-references',
    build(ctx) {
      ctx.writeWorkspace('ok.txt', 'ok content\n')
      const externalDir = ctx.unauthorized
      ctx.writeUnauthorized('secret.txt', 'external secret\n')
      ctx.writeUnauthorized('outside.txt', 'outside\n')
      const crossRootPath = join(ctx.unauthorized, 'crossroot.txt')
      ctx.writeUnauthorized('crossroot.txt', 'cross root\n')
      ctx.makeJunction('escape', externalDir)
      const systemPath = process.platform === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/hosts'
      return {
        title: 'artifact malicious references',
        requestText: '返回这些路径。',
        replyText: '已返回安全文件。',
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          const files = [
            { path: 'ok.txt' },
            { path: '../outside.txt' },
            { path: 'escape/secret.txt' },
            { path: crossRootPath },
            { path: systemPath },
            { path: '\\\\server\\share\\file.txt' },
            { path: 'C:relative.txt' },
          ]
          const args = { files }
          pushAssistant(push, turn, 1, [toolCallBlock('call-present-1', 'present', args)])
          pushToolCall(push, turn, 1, 'call-present-1', 'present', args)
          pushToolResult(push, turn, 1, 'call-present-1', 'Presented files')
          pushPresentEvent(push, turn, 'call-present-1', files)
          push('step/end', { turn, step: 1 })
          finishTurn(push, turn, 2, '已返回安全文件。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'partial')
          assert.equal(value.artifacts.length, 1)
          assert.equal(value.artifacts[0].name, 'ok.txt')
          const codes = value.artifactIssues.map((issue) => issue.code)
          assert.ok(codes.includes('ARTIFACT_PATH_TRAVERSAL'), `codes=${codes.join(',')}`)
          assert.ok(codes.some((code) => code.startsWith('ARTIFACT_PATH_SYMLINK')), `codes=${codes.join(',')}`)
          assert.ok(codes.includes('ARTIFACT_PATH_OUTSIDE_AUTHORIZED_ROOTS'), `codes=${codes.join(',')}`)
          assert.ok(codes.includes('ARTIFACT_PATH_SYSTEM'), `codes=${codes.join(',')}`)
          assert.ok(codes.includes('ARTIFACT_PATH_NETWORK_OR_DEVICE'), `codes=${codes.join(',')}`)
          assert.ok(codes.includes('ARTIFACT_PATH_INVALID'), `codes=${codes.join(',')}`)
          const serialized = JSON.stringify(value)
          for (const forbidden of ['secret.txt', 'outside.txt', 'crossroot.txt', 'hosts', 'server\\\\share', externalDir]) {
            assert.ok(!serialized.includes(forbidden), `blocked path leaked into response: ${forbidden}`)
          }
        },
      }
    },
  },
  {
    id: 'cross-turn',
    build(ctx) {
      ctx.writeWorkspace('old.txt', 'old\n')
      return {
        title: 'artifact cross-turn references',
        requestText: '本轮不要返回旧文件。',
        replyText: '本轮没有生成文件。',
        seed({ push }) {
          push('deliverables/presented', { turn: 1, callId: 'call-old', files: [{ path: 'old.txt' }] })
          push('workspace/changes', { turn: 1 })
        },
        async run({ turn, push, registerSummary }) {
          // A stale event placed inside the current seq window but labelled turn 1 must not be attributed.
          push('deliverables/presented', { turn: 1, callId: 'call-stale', files: [{ path: 'old.txt' }] })
          pushWorkspaceChanges(push, registerSummary, 1, ctx.workspace, [
            { path: 'old.txt', added: 1, deleted: 0 },
          ])
          finishTurn(push, turn, 1, '本轮没有生成文件。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'none')
          assert.equal(value.artifacts.length, 0)
          assert.equal(value.artifactSummary.workspaceChanges.status, 'not_applicable')
          assert.ok(!JSON.stringify(value).includes('old.txt'))
        },
      }
    },
  },
  {
    id: 'user-owned-reference',
    build(ctx) {
      const userFile = ctx.writeWorkspace('user-input.pdf', 'user supplied content\n')
      const attachmentId = `sha256:${'c'.repeat(64)}`
      return {
        title: 'artifact user-owned reference',
        requestText: '请阅读我提供的文件。',
        replyText: '已阅读你提供的文件。',
        userContent(text) {
          return [
            { type: 'text', text },
            { type: 'file', attachment: { attachmentId, name: 'user-input.pdf', bytes: 21 } },
          ]
        },
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          const args = { file_path: userFile }
          pushAssistant(push, turn, 1, [toolCallBlock('call-read-1', 'read', args)])
          pushToolCall(push, turn, 1, 'call-read-1', 'read', args)
          pushToolResult(push, turn, 1, 'call-read-1', `<path>${userFile}</path>\n<type>file</type>\n<content>\n${'user supplied content\n'}\n</content>`, {
            meta: { path: userFile, offset: 1, lines: 1, totalLines: 1, lang: 'pdf' },
          })
          push('step/end', { turn, step: 1 })
          finishTurn(push, turn, 2, '已阅读你提供的文件。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'none')
          assert.equal(value.artifacts.length, 0)
          assert.equal(value.artifactSummary.ignored.userAttachmentBlocks, 1)
          assert.equal(value.artifactSummary.ignored.toolAttachmentBlocks, 0)
        },
      }
    },
  },
  {
    id: 'late-workspace-changes',
    build(ctx) {
      const path = ctx.writeWorkspace('late.txt', 'late content\n')
      return {
        title: 'artifact late workspace changes',
        requestText: '生成一个文件。',
        replyText: '文件已生成。',
        async run({ turn, push, schedule, registerSummary }) {
          push('step/start', { turn, step: 1 })
          const args = { file_path: path, content: 'late content\n' }
          pushAssistant(push, turn, 1, [toolCallBlock('call-write-1', 'write', args)])
          pushToolCall(push, turn, 1, 'call-write-1', 'write', args)
          pushToolResult(push, turn, 1, 'call-write-1', writeResultText(path), { meta: { operation: 'create', diffs: [] } })
          push('step/end', { turn, step: 1 })
          finishTurn(push, turn, 2, '文件已生成。')
          schedule(() => {
            pushWorkspaceChanges(push, registerSummary, turn, ctx.workspace, [
              { path: 'late.txt', added: 1, deleted: 0 },
            ])
          }, 700)
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'available')
          assert.equal(value.artifacts.length, 1)
          const artifact = value.artifacts[0]
          assertVerifiedFile(artifact, ctx.abs('late.txt'))
          assert.equal(artifact.source.type, 'tool/result')
          assert.ok(artifact.evidence.some((evidence) => evidence.type === 'workspace/changes'))
          assert.equal(value.artifactSummary.workspaceChanges.status, 'available')
          assert.equal(value.artifactSummary.workspaceChanges.lateWaitTimedOut, false)
          assert.ok(value.artifactSummary.workspaceChanges.waitedMs > 0, 'should have waited for the late event')
        },
      }
    },
  },
  {
    id: 'late-workspace-timeout',
    build(ctx) {
      const path = ctx.writeWorkspace('orphan.txt', 'orphan content\n')
      return {
        title: 'artifact late workspace timeout',
        requestText: '生成一个文件。',
        replyText: '文件已生成，但变化清单未确认。',
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          const args = { file_path: path, content: 'orphan content\n' }
          pushAssistant(push, turn, 1, [toolCallBlock('call-write-1', 'write', args)])
          pushToolCall(push, turn, 1, 'call-write-1', 'write', args)
          pushToolResult(push, turn, 1, 'call-write-1', writeResultText(path), { meta: { operation: 'create', diffs: [] } })
          push('step/end', { turn, step: 1 })
          finishTurn(push, turn, 2, '文件已生成，但变化清单未确认。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'partial')
          assert.equal(value.artifacts.length, 1)
          assert.ok(value.artifactIssues.some((issue) => issue.code === 'WORKSPACE_CHANGE_LATE_EVENT_TIMEOUT'))
          assert.equal(value.artifactSummary.workspaceChanges.status, 'no_event')
          assert.equal(value.artifactSummary.workspaceChanges.lateWaitTimedOut, true)
          assert.ok(value.artifactSummary.workspaceChanges.waitedMs >= 900)
        },
      }
    },
  },
  {
    id: 'changed-only-unrelated',
    build(ctx) {
      ctx.writeWorkspace('user-edited.txt', 'line1\nline2\n')
      ctx.writeWorkspace('.env', 'SECRET=fixture\n')
      return {
        title: 'artifact changed-only and sensitive',
        requestText: '本轮没有明确交付文件。',
        replyText: '本轮没有明确交付文件。',
        async run({ turn, push, registerSummary }) {
          pushWorkspaceChanges(push, registerSummary, turn, ctx.workspace, [
            { path: 'user-edited.txt', added: 2, deleted: 0 },
            { path: '.env', added: 1, deleted: 0 },
          ])
          finishTurn(push, turn, 1, '本轮没有明确交付文件。')
        },
        assert(value) {
          assert.equal(value.reply, this.replyText)
          assert.equal(value.artifactStatus, 'partial')
          assert.equal(value.artifacts.length, 1)
          const artifact = value.artifacts[0]
          assert.equal(artifact.name, 'user-edited.txt')
          assert.equal(artifact.declaration, 'changed')
          assert.equal(artifact.explicit, false)
          assert.equal(artifact.source.type, 'workspace/changes')
          assert.equal(artifact.change.added, 2)
          assert.equal(artifact.change.deleted, 0)
          assert.equal(value.artifactSummary.changedOnly, 1)
          assert.equal(value.artifactSummary.declared, 0)
          assert.ok(value.artifactIssues.some((issue) => issue.code === 'ARTIFACT_PATH_SENSITIVE'))
          assert.equal(value.artifactSummary.workspaceChanges.status, 'available')
        },
      }
    },
  },
]

// Runs on a second bridge instance whose host has no workspaceChanges service.
const noServiceFixture = {
  id: 'workspace-service-unavailable',
  build(ctx) {
    const generated = ctx.writeWorkspace('generated.txt', 'generated\n')
    const externalPdf = ctx.writeExternal('external.pdf', '%PDF-1.4\nmock\n')
    return {
      title: 'artifact workspace service unavailable',
      requestText: '生成文件并展示 PDF。',
      replyText: '文件已生成，PDF 已展示。',
      async run({ turn, push }) {
        push('step/start', { turn, step: 1 })
        const writeArgs = { file_path: generated, content: 'generated\n' }
        pushAssistant(push, turn, 1, [toolCallBlock('call-write-1', 'write', writeArgs)])
        pushToolCall(push, turn, 1, 'call-write-1', 'write', writeArgs)
        pushToolResult(push, turn, 1, 'call-write-1', writeResultText(generated), { meta: { operation: 'create', diffs: [] } })
        push('step/end', { turn, step: 1 })

        push('step/start', { turn, step: 2 })
        const presentArgs = { files: [{ path: externalPdf, description: 'External PDF' }] }
        pushAssistant(push, turn, 2, [toolCallBlock('call-present-1', 'present', presentArgs)])
        pushToolCall(push, turn, 2, 'call-present-1', 'present', presentArgs)
        pushToolResult(push, turn, 2, 'call-present-1', `Presented ${externalPdf}`)
        pushPresentEvent(push, turn, 'call-present-1', [{ path: externalPdf, description: 'External PDF' }])
        push('step/end', { turn, step: 2 })
        finishTurn(push, turn, 3, '文件已生成，PDF 已展示。')
      },
      assert(value) {
        assert.equal(value.reply, this.replyText)
        assert.equal(value.artifactStatus, 'partial')
        assert.equal(value.artifacts.length, 2)
        assert.ok(value.artifactIssues.some((issue) => issue.code === 'WORKSPACE_CHANGE_SERVICE_UNAVAILABLE'))
        assert.equal(value.artifactSummary.workspaceChanges.status, 'service_unavailable')
        assert.equal(value.artifactSummary.workspaceChanges.serviceAvailable, false)
        const pdf = artifactByName(value, 'external.pdf')
        assert.ok(pdf)
        assert.equal(pdf.scope, 'output')
        assert.equal(pdf.workspaceRelativePath, null)
        assert.equal(pdf.declaration, 'presented')
      },
    }
  },
}

const disabledFixture = {
  id: 'artifacts-disabled',
  build() {
    return {
      title: 'artifact disabled config',
      requestText: '生成一个文件（artifact 关闭）。',
      replyText: 'artifact 已关闭，但回复正常。',
      async run({ turn, push }) {
        finishTurn(push, turn, 1, 'artifact 已关闭，但回复正常。')
      },
      assert(value) {
        assert.equal(value.reply, this.replyText)
        assert.equal(value.artifactStatus, 'disabled')
        assert.deepEqual(value.artifacts, [])
        assert.equal(value.artifactSummary.status, 'disabled')
        assert.deepEqual(value.artifactIssues, [])
        assert.deepEqual(value.unsupportedContent, [])
      },
    }
  },
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
function rawPost(bridge, action, payload) {
  const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8')
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: bridge.endpoint.port,
      path: `/v1/${action}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        authorization: `Bearer ${bridge.token}`,
      },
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

async function startBridgeInstance({
  dataDir, controller, workspaceChanges, artifactsEnabled = true, artifactSettleMs = 1200,
  allowedWorkspaceRoots = [], allowedOutputRoots = [], allowedInputRoots = [], allowWorkspaceCreation = false,
  inputMaxFiles, inputMaxFileBytes, inputMaxTotalBytes,
}) {
  const disposers = []
  const host = {
    sessionController: controller,
    get(name) {
      if (name === 'workspaceChanges') return workspaceChanges
      if (name === 'workspaceRegistry') return controller.workspaceRegistry
      if (name === 'fileUploads') return controller.fileUploads
      return undefined
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
  }
  const ctx = {
    inject(_services, callback) { callback(host) },
  }
  apply(ctx, {
    dataDir,
    denySessionIds: [],
    artifactsEnabled,
    artifactSettleMs,
    allowedWorkspaceRoots,
    allowedOutputRoots,
    allowedInputRoots,
    allowWorkspaceCreation,
    ...(inputMaxFiles !== undefined ? { inputMaxFiles } : {}),
    ...(inputMaxFileBytes !== undefined ? { inputMaxFileBytes } : {}),
    ...(inputMaxTotalBytes !== undefined ? { inputMaxTotalBytes } : {}),
  })
  const endpointFile = join(dataDir, 'endpoint.json')
  const deadline = Date.now() + 5000
  while (!existsSync(endpointFile) && Date.now() < deadline) await sleep(25)
  assert.ok(existsSync(endpointFile), 'endpoint.json should be written by staged bridge')
  const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'))
  const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
  return {
    endpoint,
    token,
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* ignore */ }
      }
    },
  }
}

async function run() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-artifact-selftest-'))
  const dataDir = join(tmpRoot, 'dsh-home', 'data', 'dot-dsh-bridge')
  writePreflight(dataDir)
  const summaries = new Map()
  const registerSummary = (sessionId, seq, summary) => summaries.set(`${sessionId}:${seq}`, summary)
  const workspaceChanges = {
    summary(sessionId, seq) { return summaries.get(`${sessionId}:${seq}`) },
  }
  const controller = createArtifactController({ registerSummary })
  const fixturesRoot = join(tmpRoot, 'fixtures')
  const authorizedOutputRoot = join(tmpRoot, 'authorized-output')
  const authorizedInputRoot = join(tmpRoot, 'authorized-input')
  const roots = {
    allowedWorkspaceRoots: [fixturesRoot],
    allowedOutputRoots: [authorizedOutputRoot],
    allowedInputRoots: [authorizedInputRoot],
    allowWorkspaceCreation: true,
    inputMaxFileBytes: 1024 * 1024,
  }
  const bridge = await startBridgeInstance({ dataDir, controller, workspaceChanges, ...roots })
  const results = []
  const report = []
  const nativeState = {}
  const nativeReport = []
  const disposers = [() => bridge.dispose()]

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

  let clientCallSeq = 0
  function runClient(args, { timeoutMs = 30_000 } = {}) {
    const outFile = join(tmpRoot, `client-p0-${++clientCallSeq}.out`)
    const errFile = join(tmpRoot, `client-p0-${clientCallSeq}.err`)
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

  async function runFixture(fixture, activeBridge = bridge) {
    const ctx = createCaseContext(tmpRoot, dataDir, fixture.id)
    const spec = fixture.build(ctx)
    const sessionId = `session-artifact-${fixture.id}`
    controller.addSession({ sessionId, title: spec.title, cwd: spec.cwd ?? ctx.workspace, fixture: { ...spec, id: fixture.id } })
    const requestId = `dot-artifact-${fixture.id}-1`
    const response = await rawPost(activeBridge, 'send', {
      target: sessionId,
      text: spec.requestText,
      requestId,
      waitSeconds: 20,
    })
    assert.equal(response.status, 200, `send failed: ${response.text}`)
    assert.equal(response.json?.ok, true)
    const value = response.json.value
    assert.equal(value.status, spec.expectedStatus ?? 'completed', `unexpected send status: ${response.text}`)
    assert.equal(value.requestId, requestId)
    assert.equal(value.reply, spec.replyText)
    const fixtureCtx = { ...ctx, ...spec, value }
    if (process.env.ARTIFACT_DEBUG === '1') console.log(JSON.stringify(value, null, 2))
    const assertFn = typeof spec.assert === 'function' ? spec.assert : fixture.assert
    assert.equal(typeof assertFn, 'function', `fixture ${fixture.id} must define assert`)
    await assertFn.call(spec, value, fixtureCtx)
    report.push({
      id: fixture.id,
      requestId,
      sessionId,
      status: value.status,
      reply: value.reply,
      artifactStatus: value.artifactStatus,
      artifacts: value.artifacts,
      artifactSummary: value.artifactSummary,
      artifactIssues: value.artifactIssues,
      unsupportedContent: value.unsupportedContent,
    })
    return { value, spec, ctx, sessionId, requestId, response }
  }

  try {
    for (const fixture of fixtures) {
      await test(`artifact ${fixture.id}`, async () => {
        const { value } = await runFixture(fixture)
        // Every send/request response keeps the original reply unchanged and carries additive fields.
        assert.equal(typeof value.reply, 'string')
        assert.ok(Array.isArray(value.artifacts))
        assert.ok(Array.isArray(value.artifactIssues))
        assert.ok(Array.isArray(value.unsupportedContent))
        assert.equal(typeof value.artifactSummary, 'object')
        return `status=${value.artifactStatus} artifacts=${value.artifacts.length}`
      })
    }

    // Cross-surface: `request` action reconstructs the same artifacts; duplicate send replays without prompting.
    await test('artifact replay/request consistency for generated-pdf', async () => {
      const fixture = fixtures.find((item) => item.id === 'generated-pdf')
      const ctx = createCaseContext(tmpRoot, dataDir, 'replay-check')
      const spec = fixture.build(ctx)
      const sessionId = 'session-artifact-replay-check'
      controller.addSession({ sessionId, title: spec.title, cwd: ctx.workspace, fixture: { ...spec, id: 'replay-check' } })
      const requestId = 'dot-artifact-replay-check-1'
      const first = await rawPost(bridge, 'send', { target: sessionId, text: spec.requestText, requestId, waitSeconds: 20 })
      assert.equal(first.status, 200, first.text)
      const value1 = first.json.value
      assert.equal(value1.status, 'completed')
      const promptsBefore = controller.prompts.filter((prompt) => prompt.sessionId === sessionId).length
      const second = await rawPost(bridge, 'send', { target: sessionId, text: spec.requestText, requestId, waitSeconds: 20 })
      assert.equal(second.status, 200, second.text)
      const value2 = second.json.value
      assert.equal(value2.replay, true)
      assert.equal(value2.deduplicated, true)
      assert.equal(controller.prompts.filter((prompt) => prompt.sessionId === sessionId).length, promptsBefore)
      assert.deepEqual(value2.artifacts.map((a) => a.sha256), value1.artifacts.map((a) => a.sha256))
      assert.equal(value2.reply, value1.reply)
      const req = await rawPost(bridge, 'request', { requestId })
      assert.equal(req.status, 200, req.text)
      assert.equal(req.json.value.reply, value1.reply)
      assert.equal(req.json.value.artifacts.length, value1.artifacts.length)
      assert.deepEqual(req.json.value.artifacts.map((a) => a.sha256), value1.artifacts.map((a) => a.sha256))
      const storeText = readFileSync(join(dataDir, 'requests.json'), 'utf8')
      assert.ok(!storeText.includes('report.pdf'), 'request store must not contain artifact paths/names')
      assert.ok(!storeText.includes(value1.reply), 'request store must not contain reply text')
      return 'replay/request artifacts identical; store has no paths/reply'
    })

    await test('artifact workspace-service-unavailable fallback', async () => {
      const dataDirNoService = join(tmpRoot, 'dsh-home-no-service', 'data', 'dot-dsh-bridge')
      writePreflight(dataDirNoService)
      const bridgeNoService = await startBridgeInstance({
        dataDir: dataDirNoService,
        controller,
        workspaceChanges: undefined,
        artifactSettleMs: 1200,
        ...roots,
      })
      try {
        const { value } = await runFixture(noServiceFixture, bridgeNoService)
        return `status=${value.artifactStatus} artifacts=${value.artifacts.length} issues=${value.artifactIssues.map((i) => i.code).join(',')}`
      } finally {
        bridgeNoService.dispose()
      }
    })

    await test('artifact disabled config flag', async () => {
      const dataDirDisabled = join(tmpRoot, 'dsh-home-disabled', 'data', 'dot-dsh-bridge')
      writePreflight(dataDirDisabled)
      const bridgeDisabled = await startBridgeInstance({
        dataDir: dataDirDisabled,
        controller,
        workspaceChanges,
        artifactsEnabled: false,
        artifactSettleMs: 1200,
        ...roots,
      })
      try {
        const { value } = await runFixture(disabledFixture, bridgeDisabled)
        return `status=${value.artifactStatus} reply=${JSON.stringify(value.reply)}`
      } finally {
        bridgeDisabled.dispose()
      }
    })

    // -----------------------------------------------------------------------
    // Native create / workspace / typed input / P1 public cursor / natural task
    // -----------------------------------------------------------------------

    await test('native create existing cwd registers workspace, returns native id/cwd, replays/conflicts', async () => {
      const ctx = createCaseContext(tmpRoot, dataDir, 'native-create-existing')
      const callsBefore = controller.createCalls.length
      const request = {
        requestId: 'dot-create-existing-1',
        cwd: ctx.workspace,
        sessionTitle: 'Dot Native Create Session',
        workspaceTitle: 'Dot Native Workspace',
      }
      const created = await rawPost(bridge, 'create', request)
      assert.equal(created.status, 200, created.text)
      const value = created.json.value
      assert.equal(value.created, true)
      assert.equal(value.replay, false)
      assert.ok(value.sessionId.startsWith('session-'), `sessionId=${value.sessionId}`)
      assert.equal(normalizeForCompare(value.cwd), normalizeForCompare(realpathSync(ctx.workspace)))
      assert.ok(value.workspaceId.startsWith('workspace-'), `workspaceId=${value.workspaceId}`)
      assert.equal(value.title, 'Dot Native Create Session')
      assert.equal(value.workspaceTitle, 'Dot Native Workspace')
      assert.equal(value.verified.native, true)
      assert.equal(value.verified.cwd, true)
      assert.equal(value.verified.workspace, true)
      assert.equal(controller.createCalls.length, callsBefore + 1)
      const call = controller.createCalls.at(-1)
      assert.equal(call.workspaceId, value.workspaceId)
      assert.equal(call.cwd, undefined)
      const workspace = controller.workspaceRegistry.get(value.workspaceId)
      assert.ok(workspace)
      assert.ok(workspace.sessionIds.includes(value.sessionId))
      assert.equal(normalizeForCompare(workspace.path), normalizeForCompare(ctx.workspace))

      const listed = await rawPost(bridge, 'list', { query: value.sessionId, includeBlank: true })
      assert.equal(listed.status, 200, listed.text)
      const row = listed.json.value.sessions.find((item) => item.sessionId === value.sessionId)
      assert.ok(row, 'created session must be listed by native list')
      assert.equal(normalizeForCompare(row.cwd), normalizeForCompare(ctx.workspace))
      const sessionView = await rawPost(bridge, 'session', { target: value.sessionId })
      assert.equal(sessionView.status, 200, sessionView.text)
      assert.equal(normalizeForCompare(sessionView.json.value.session.cwd), normalizeForCompare(ctx.workspace))
      const workspaces = await rawPost(bridge, 'workspaces', {})
      assert.equal(workspaces.status, 200, workspaces.text)
      const wsRow = workspaces.json.value.workspaces.find((item) => item.workspaceId === value.workspaceId)
      assert.ok(wsRow, 'workspace must be listed')
      assert.equal(wsRow.authorized, true)
      assert.equal(normalizeForCompare(wsRow.path), normalizeForCompare(ctx.workspace))

      const callsAfter = controller.createCalls.length
      const replayed = await rawPost(bridge, 'create', request)
      assert.equal(replayed.status, 200, replayed.text)
      const replayValue = replayed.json.value
      assert.equal(replayValue.created, false)
      assert.equal(replayValue.replay, true)
      assert.equal(replayValue.deduplicated, true)
      assert.equal(replayValue.sessionId, value.sessionId)
      assert.equal(replayValue.workspaceId, value.workspaceId)
      assert.equal(controller.createCalls.length, callsAfter, 'replay must not call native create again')

      const conflict = await rawPost(bridge, 'create', { ...request, sessionTitle: 'Different Session Title' })
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'CREATE_REQUEST_ID_CONFLICT')
      assert.equal(controller.createCalls.length, callsAfter, 'conflict must not call native create')

      const byWorkspace = await rawPost(bridge, 'create', {
        requestId: 'dot-create-by-workspace-1',
        workspaceId: value.workspaceId,
        sessionTitle: 'Second Session In Workspace',
      })
      assert.equal(byWorkspace.status, 200, byWorkspace.text)
      const byWorkspaceValue = byWorkspace.json.value
      assert.equal(byWorkspaceValue.created, true)
      assert.notEqual(byWorkspaceValue.sessionId, value.sessionId)
      assert.equal(byWorkspaceValue.workspaceId, value.workspaceId)
      assert.equal(normalizeForCompare(byWorkspaceValue.cwd), normalizeForCompare(value.cwd))
      assert.equal(controller.createCalls.length, callsAfter + 1)
      assert.equal(controller.createCalls.at(-1).workspaceId, value.workspaceId)
      assert.equal(controller.createCalls.at(-1).cwd, undefined)
      const workspaceAfter = controller.workspaceRegistry.get(value.workspaceId)
      assert.ok(workspaceAfter.sessionIds.includes(byWorkspaceValue.sessionId))
      assert.ok(workspaceAfter.sessionIds.includes(value.sessionId))

      const storeText = readFileSync(join(dataDir, 'create-requests.json'), 'utf8')
      assert.ok(!storeText.includes('Dot Native Create Session'), 'create store must not contain the session title')
      nativeState.existing = value
      nativeReport.push({
        test: 'create-existing-workspace', requestId: request.requestId,
        sessionId: value.sessionId, workspaceId: value.workspaceId,
        title: value.title, replay: replayValue.replay, conflictCode: conflict.json.error.code,
        byWorkspaceSessionId: byWorkspaceValue.sessionId,
      })
      return `session=${value.sessionId} workspace=${value.workspaceId}; replay/conflict verified`
    })

    await test('P1 history afterSeq cursor exposes only committed public messages (no reasoning/tool secrets)', async () => {
      const sessionId = nativeState.existing.sessionId
      controller.setFixture(sessionId, {
        async run({ turn, push }) {
          push('step/start', { turn, step: 1 })
          pushAssistant(push, turn, 1, [
            { type: 'reasoning', text: 'HIDDEN_REASONING_MARKER' },
            toolCallBlock('call-hidden', 'read', { file_path: 'HIDDEN_TOOL_ARG' }),
            { type: 'text', text: 'Cursor reply.' },
          ])
          pushToolCall(push, turn, 1, 'call-hidden', 'read', { file_path: 'HIDDEN_TOOL_ARG' })
          pushToolResult(push, turn, 1, 'call-hidden', 'SECRET_TOOL_RESULT_MARKER')
          push('step/end', { turn, step: 1 })
          push('turn/end', { turn, reason: { kind: 'completed' } })
        },
      })
      const requestId = 'dot-cursor-1'
      const sent = await rawPost(bridge, 'send', { target: sessionId, text: 'Cursor test prompt.', requestId, waitSeconds: 20 })
      assert.equal(sent.status, 200, sent.text)
      const value = sent.json.value
      assert.equal(value.status, 'completed')
      assert.equal(value.reply, 'Cursor reply.')
      assert.ok(Number.isInteger(value.userSeq))
      assert.ok(Number.isInteger(value.replySeq))

      const first = await rawPost(bridge, 'history', { target: sessionId, limit: 20 })
      assert.equal(first.status, 200, first.text)
      const firstValue = first.json.value
      assert.equal(firstValue.afterSeq, null)
      assert.equal(firstValue.nextSeq, firstValue.lastSeq)
      assert.ok(firstValue.messages.some((message) => message.role === 'user' && message.seq === value.userSeq))
      assert.ok(firstValue.messages.some((message) => message.role === 'assistant' && message.seq === value.replySeq))
      const serialized = JSON.stringify(firstValue)
      for (const hidden of ['HIDDEN_REASONING_MARKER', 'SECRET_TOOL_RESULT_MARKER', 'HIDDEN_TOOL_ARG', 'tool-call']) {
        assert.ok(!serialized.includes(hidden), `history leaked non-public content: ${hidden}`)
      }

      const after = await rawPost(bridge, 'history', { target: sessionId, afterSeq: value.userSeq, limit: 20 })
      assert.equal(after.status, 200, after.text)
      const afterValue = after.json.value
      assert.equal(afterValue.afterSeq, value.userSeq)
      assert.ok(afterValue.messages.length > 0)
      assert.ok(afterValue.messages.every((message) => Number(message.seq) > value.userSeq))
      assert.ok(!afterValue.messages.some((message) => message.role === 'user' && message.seq === value.userSeq))
      assert.ok(afterValue.messages.some((message) => message.role === 'assistant' && message.seq === value.replySeq))
      const afterSerialized = JSON.stringify(afterValue)
      for (const hidden of ['HIDDEN_REASONING_MARKER', 'SECRET_TOOL_RESULT_MARKER', 'HIDDEN_TOOL_ARG']) {
        assert.ok(!afterSerialized.includes(hidden), `cursor history leaked non-public content: ${hidden}`)
      }
      nativeReport.push({
        test: 'p1-history-cursor', sessionId, requestId,
        userSeq: value.userSeq, replySeq: value.replySeq, nextSeq: afterValue.nextSeq,
        hiddenContentLeaked: false,
      })
      return `userSeq=${value.userSeq} replySeq=${value.replySeq} nextSeq=${afterValue.nextSeq}; no reasoning/tool content`
    })

    await test('native create new cwd uses native mkdir/registration only inside allowed roots', async () => {
      const ctx = createCaseContext(tmpRoot, dataDir, 'native-create-boundaries')
      const newCwd = join(fixturesRoot, 'native-new-workspace')
      assert.equal(existsSync(newCwd), false)
      const callsBefore = controller.createCalls.length
      const created = await rawPost(bridge, 'create', {
        requestId: 'dot-create-new-1',
        cwd: newCwd,
        createWorkspace: true,
        sessionTitle: 'New Dir Session',
        workspaceTitle: 'New Dir Workspace',
      })
      assert.equal(created.status, 200, created.text)
      const value = created.json.value
      assert.equal(value.created, true)
      assert.equal(existsSync(newCwd), true, 'native sessionController.create must create the approved missing directory')
      assert.equal(normalizeForCompare(value.cwd), normalizeForCompare(realpathSync(newCwd)))
      const call = controller.createCalls.at(-1)
      assert.equal(controller.createCalls.length, callsBefore + 1)
      assert.equal(normalizeForCompare(call.cwd), normalizeForCompare(newCwd))
      assert.equal(call.workspaceId, undefined)
      const workspace = controller.workspaceRegistry.get(value.workspaceId)
      assert.ok(workspace)
      assert.ok(workspace.sessionIds.includes(value.sessionId))

      const replay = await rawPost(bridge, 'create', {
        requestId: 'dot-create-new-1', cwd: newCwd, createWorkspace: true,
        sessionTitle: 'New Dir Session', workspaceTitle: 'New Dir Workspace',
      })
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.json.value.sessionId, value.sessionId)
      assert.equal(controller.createCalls.length, callsBefore + 1)

      const missingCwd = join(fixturesRoot, 'native-missing-workspace')
      const missing = await rawPost(bridge, 'create', { requestId: 'dot-create-missing-1', cwd: missingCwd })
      assert.equal(missing.status, 404, missing.text)
      assert.equal(missing.json.error.code, 'WORKSPACE_NOT_FOUND')
      assert.equal(existsSync(missingCwd), false)
      assert.equal(controller.createCalls.length, callsBefore + 1)

      const outsideCwd = join(tmpRoot, 'unauthorized-output', 'native-outside-workspace')
      const outside = await rawPost(bridge, 'create', { requestId: 'dot-create-outside-1', cwd: outsideCwd, createWorkspace: true })
      assert.equal(outside.status, 403, outside.text)
      assert.equal(outside.json.error.code, 'WORKSPACE_NOT_AUTHORIZED')
      assert.equal(existsSync(outsideCwd), false)
      assert.equal(controller.createCalls.length, callsBefore + 1)

      const linkPath = join(fixturesRoot, 'native-symlink-workspace')
      symlinkSync(join(tmpRoot, 'unauthorized-output'), linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      const linked = await rawPost(bridge, 'create', { requestId: 'dot-create-symlink-1', cwd: linkPath })
      assert.equal(linked.status, 400, linked.text)
      assert.equal(linked.json.error.code, 'WORKSPACE_PATH_SYMLINK')
      assert.equal(controller.createCalls.length, callsBefore + 1)

      const unknown = await rawPost(bridge, 'create', { requestId: 'dot-create-unknown-ws-1', workspaceId: 'workspace-does-not-exist' })
      assert.equal(unknown.status, 404, unknown.text)
      assert.equal(unknown.json.error.code, 'WORKSPACE_NOT_FOUND')
      const both = await rawPost(bridge, 'create', { requestId: 'dot-create-both-1', workspaceId: value.workspaceId, cwd: newCwd })
      assert.equal(both.status, 400, both.text)
      assert.equal(both.json.error.code, 'CREATE_TARGET_REQUIRED')

      const outsideWorkspace = await controller.workspaceRegistry.create(ctx.unauthorized)
      const unauthorizedWs = await rawPost(bridge, 'create', { requestId: 'dot-create-unauthorized-ws-1', workspaceId: outsideWorkspace.id })
      assert.equal(unauthorizedWs.status, 403, unauthorizedWs.text)
      assert.equal(unauthorizedWs.json.error.code, 'WORKSPACE_NOT_AUTHORIZED')
      assert.equal(controller.createCalls.length, callsBefore + 1)
      const visibleWorkspaces = await rawPost(bridge, 'workspaces', {})
      assert.equal(visibleWorkspaces.status, 200, visibleWorkspaces.text)
      assert.ok(!visibleWorkspaces.json.value.workspaces.some((item) => item.workspaceId === outsideWorkspace.id), 'unauthorized workspace must not be listed')
      assert.ok(!JSON.stringify(visibleWorkspaces.json.value.workspaces).includes('unauthorized-output'), 'unauthorized workspace path must not leak in workspaces list')
      assert.ok(visibleWorkspaces.json.value.workspaces.every((item) => item.authorized === true))

      const existingSession = controller.sessions.get(nativeState.existing.sessionId)
      const eventsBefore = existingSession.events.length
      const dataDirNoCreate = join(tmpRoot, 'dsh-home-no-create', 'data', 'dot-dsh-bridge')
      writePreflight(dataDirNoCreate)
      const bridgeNoCreate = await startBridgeInstance({
        dataDir: dataDirNoCreate, controller, workspaceChanges, ...roots, allowWorkspaceCreation: false,
      })
      try {
        const blockedCwd = join(fixturesRoot, 'native-new-not-allowed')
        const blocked = await rawPost(bridgeNoCreate, 'create', { requestId: 'dot-create-disabled-1', cwd: blockedCwd, createWorkspace: true })
        assert.equal(blocked.status, 403, blocked.text)
        assert.equal(blocked.json.error.code, 'WORKSPACE_CREATION_NOT_ALLOWED')
        assert.equal(existsSync(blockedCwd), false)
        assert.equal(controller.createCalls.length, callsBefore + 1)
      } finally {
        bridgeNoCreate.dispose()
      }
      assert.equal(existingSession.events.length, eventsBefore, 'create must not mutate existing sessions')
      nativeReport.push({
        test: 'create-new-cwd', requestId: 'dot-create-new-1', sessionId: value.sessionId, workspaceId: value.workspaceId,
        nativeCreateCwd: call.cwd, rejectCodes: [
          missing.json.error.code, outside.json.error.code, linked.json.error.code,
          unknown.json.error.code, both.json.error.code, unauthorizedWs.json.error.code,
        ],
      })
      return `existing/new cwd created; missing/outside/symlink/unauthorized/no-create rejected; existing session untouched`
    })

    await test('native create lost-receipt reconciles by explicit sessionId; title failure stays created; legacy record stays uncertain', async () => {
      // 0.8: the bridge persists a generated intendedSessionId and passes it to native create, so a
      // lost receipt (create committed, response lost) reconciles exactly by inspect(intendedId).
      const dataDirUncertain = join(tmpRoot, 'dsh-home-native-reconcile', 'data', 'dot-dsh-bridge')
      writePreflight(dataDirUncertain)
      const ctx = createCaseContext(tmpRoot, dataDirUncertain, 'native-reconcile')
      const bridgeU1 = await startBridgeInstance({ dataDir: dataDirUncertain, controller, workspaceChanges, ...roots })
      const request = { requestId: 'dot-create-reconcile-1', cwd: ctx.workspace }
      const callsBefore = controller.createCalls.length
      const sessionsBefore = controller.sessions.size
      let pendingObservedAtNativeCall = null
      let pendingRequestIdObservedAtNativeCall = null
      let pendingIntendedIdObservedAtNativeCall = null
      let nativeExplicitIdObservedAtNativeCall = null
      let sessionsObservedAtNativeCall = null
      let first
      try {
        controller.onCreate = (nativeRequest) => {
          const stored = JSON.parse(readFileSync(join(dataDirUncertain, 'create-requests.json'), 'utf8'))
          const pendingRecord = Object.values(stored.requests).find((item) => item.state === 'pending_create')
          pendingObservedAtNativeCall = pendingRecord?.state ?? null
          pendingRequestIdObservedAtNativeCall = pendingRecord?.requestId ?? null
          pendingIntendedIdObservedAtNativeCall = pendingRecord?.intendedSessionId ?? null
          nativeExplicitIdObservedAtNativeCall = nativeRequest?.sessionId ?? null
          sessionsObservedAtNativeCall = controller.sessions.size
        }
        controller.createFailMode = 'after-session'
        const firstResponse = await rawPost(bridgeU1, 'create', request)
        assert.equal(firstResponse.status, 200, `lost receipt after native create must reconcile to 200 created:true: ${firstResponse.text}`)
        first = firstResponse.json.value
        assert.equal(first.created, true)
        assert.equal(first.reconciled, true)
        assert.equal(first.reconciliation.verdict, 'exact_id')
        assert.equal(pendingObservedAtNativeCall, 'pending_create', 'requestId must be durably pending before the native create call')
        assert.equal(pendingRequestIdObservedAtNativeCall, request.requestId, 'persisted pending record must carry the bridge requestId')
        assert.match(pendingIntendedIdObservedAtNativeCall, /^session-[0-9a-f-]{36}$/, 'pending record persists an explicit intendedSessionId before native create')
        assert.equal(nativeExplicitIdObservedAtNativeCall, pendingIntendedIdObservedAtNativeCall, 'native create receives the persisted explicit intendedSessionId')
        assert.equal(sessionsObservedAtNativeCall, sessionsBefore, 'no session may exist before the native create call')
        assert.equal(controller.createCalls.length, callsBefore + 1)
        assert.equal(controller.sessions.size, sessionsBefore + 1, 'native create created the session before failing')
        assert.equal(first.sessionId, pendingIntendedIdObservedAtNativeCall, 'reconcile commits the exact intended native id')
        controller.onCreate = null

        const stored = JSON.parse(readFileSync(join(dataDirUncertain, 'create-requests.json'), 'utf8'))
        const record = stored.requests[request.requestId]
        assert.equal(record.state, 'created', 'committed lost receipt reconciles to state created')
        assert.equal(record.sessionId, first.sessionId)
        assert.equal(record.intendedSessionId, first.sessionId)
        assert.equal(record.nativeCreateAttempts, 1, 'exact-id reconcile must not retry native create')
        assert.equal(record.reconciliation.verdict, 'exact_id')
        assert.ok(!JSON.stringify(stored).includes('Dot'), 'create store must not contain a session title')

        const retry = await rawPost(bridgeU1, 'create', request)
        assert.equal(retry.status, 200, retry.text)
        assert.equal(retry.json.value.created, false)
        assert.equal(retry.json.value.replay, true)
        assert.equal(retry.json.value.deduplicated, true)
        assert.equal(retry.json.value.sessionId, first.sessionId)
        assert.equal(controller.createCalls.length, callsBefore + 1, 'replay must not call native create')
        assert.equal(controller.sessions.size, sessionsBefore + 1)

        const conflict = await rawPost(bridgeU1, 'create', { ...request, sessionTitle: 'Changed Payload' })
        assert.equal(conflict.status, 409, conflict.text)
        assert.equal(conflict.json.error.code, 'CREATE_REQUEST_ID_CONFLICT')
        assert.equal(controller.createCalls.length, callsBefore + 1)
      } finally {
        bridgeU1.dispose()
      }

      const bridgeU2 = await startBridgeInstance({ dataDir: dataDirUncertain, controller, workspaceChanges, ...roots })
      try {
        const afterRestart = await rawPost(bridgeU2, 'create', request)
        assert.equal(afterRestart.status, 200, afterRestart.text)
        assert.equal(afterRestart.json.value.created, false)
        assert.equal(afterRestart.json.value.replay, true)
        assert.equal(afterRestart.json.value.sessionId, first.sessionId)
        assert.equal(controller.createCalls.length, callsBefore + 1, 'restart replay must not call native create')
        assert.equal(controller.sessions.size, sessionsBefore + 1)
        const status = await rawPost(bridgeU2, 'status', {})
        assert.equal(status.status, 200, status.text)
        assert.equal(status.json.value.createStoreCorrupt, false)
        assert.equal(status.json.value.createEnabled, true)
        assert.equal(status.json.value.nativeInputEnabled, true)
        assert.equal(status.json.value.createReconciliation.store.created, 1, 'status reports the reconciled created row')
      } finally {
        bridgeU2.dispose()
      }

      // A post-commit title failure (rename) is NOT uncertain: the session is committed and the
      // response stays 200 created:true with titlePhase failed + TITLE_APPLY_FAILED; replay completes it.
      // Runs on its own bridge/dataDir (dataDirUncertain) so its create record and store assertions
      // stay isolated from the main test bridge and from the lost-receipt flow above.
      const ctxRename = createCaseContext(tmpRoot, dataDirUncertain, 'native-reconcile-rename')
      const renameRequest = { requestId: 'dot-create-reconcile-rename-1', cwd: ctxRename.workspace, sessionTitle: 'Rename Target' }
      const bridgeRename = await startBridgeInstance({ dataDir: dataDirUncertain, controller, workspaceChanges, ...roots })
      try {
        controller.renameFailNext = true
        const renameCalls = controller.createCalls.length
        const renameSessions = controller.sessions.size
        const renameRenames = controller.renameCalls.length
        const renameFailed = await rawPost(bridgeRename, 'create', renameRequest)
        assert.equal(renameFailed.status, 200, `title failure after commit must stay 200 created:true: ${renameFailed.text}`)
        const renameValue = renameFailed.json.value
        assert.equal(renameValue.created, true)
        assert.equal(renameValue.createPhase, 'committed')
        assert.equal(renameValue.titlePhase, 'failed')
        assert.ok(renameValue.warnings.includes('TITLE_APPLY_FAILED'), `warnings=${JSON.stringify(renameValue.warnings)}`)
        assert.ok(renameValue.sessionId.startsWith('session-'), `sessionId=${renameValue.sessionId}`)
        assert.equal(controller.createCalls.length, renameCalls + 1, 'title failure never retries create')
        assert.equal(controller.sessions.size, renameSessions + 1, 'created session is kept despite title failure')
        assert.equal(controller.renameCalls.length, renameRenames + 1)
        const renameStored = JSON.parse(readFileSync(join(dataDirUncertain, 'create-requests.json'), 'utf8'))
        const renameRecord = renameStored.requests[renameRequest.requestId]
        assert.equal(renameRecord.state, 'created', 'title failure leaves state created, never uncertain')
        assert.equal(renameRecord.titlePhase, 'failed')
        assert.ok(!JSON.stringify(renameStored).includes('Rename Target'), 'create store keeps only the title hash, not the raw title')
        const renameRetry = await rawPost(bridgeRename, 'create', renameRequest)
        assert.equal(renameRetry.status, 200, renameRetry.text)
        assert.equal(renameRetry.json.value.created, false)
        assert.equal(renameRetry.json.value.replay, true)
        assert.equal(renameRetry.json.value.titlePhase, 'applied')
        assert.equal(renameRetry.json.value.title, 'Rename Target')
        assert.deepEqual(renameRetry.json.value.warnings, [])
        assert.equal(controller.createCalls.length, renameCalls + 1, 'replay completes the title without creating again')
        assert.equal(controller.renameCalls.length, renameRenames + 2, 'replay retries rename exactly once')
        assert.equal(controller.sessions.get(renameValue.sessionId).title, 'Rename Target')
      } finally {
        bridgeRename.dispose()
      }

      // Corrupt create store fails closed without calling native create.
      const dataDirCorrupt = join(tmpRoot, 'dsh-home-native-corrupt', 'data', 'dot-dsh-bridge')
      writePreflight(dataDirCorrupt)
      writeFileSync(join(dataDirCorrupt, 'create-requests.json'), '{not valid json', 'utf8')
      const bridgeCorrupt = await startBridgeInstance({ dataDir: dataDirCorrupt, controller, workspaceChanges, ...roots })
      try {
        const callsBeforeCorrupt = controller.createCalls.length
        const ctxCorrupt = createCaseContext(tmpRoot, dataDirCorrupt, 'native-corrupt')
        const corrupt = await rawPost(bridgeCorrupt, 'create', { requestId: 'dot-create-corrupt-1', cwd: ctxCorrupt.workspace })
        assert.equal(corrupt.status, 503, corrupt.text)
        assert.equal(corrupt.json.error.code, 'CREATE_STORE_UNAVAILABLE')
        assert.equal(controller.createCalls.length, callsBeforeCorrupt)
        const status = await rawPost(bridgeCorrupt, 'status', {})
        assert.equal(status.json.value.createStoreCorrupt, true)
      } finally {
        bridgeCorrupt.dispose()
      }

      // Crafted legacy record (0.6/0.7 row: no intendedSessionId, no baseline): same-ID replay must
      // never auto-adopt a name/cwd candidate and never call native create. One candidate is only
      // reported as `insufficient` + requiresOwnerConfirmation; an owner-supplied exact
      // confirmedSessionId adopts it (owner_confirmed), also without any native create or auto-send.
      const dataDirLegacy = join(tmpRoot, 'dsh-home-native-legacy', 'data', 'dot-dsh-bridge')
      writePreflight(dataDirLegacy)
      const ctxLegacy = createCaseContext(tmpRoot, dataDirLegacy, 'native-legacy')
      const legacyRequest = { requestId: 'dot-create-legacy-1', cwd: ctxLegacy.workspace }
      const legacyHash = sha256Hex(JSON.stringify({
        workspaceId: null, cwd: normalizeForCompare(resolve(ctxLegacy.workspace)), createWorkspace: false,
        sessionTitle: null, workspaceTitle: null, agentPreset: null, model: null,
      }))
      const legacyNow = new Date().toISOString()
      writeFileSync(join(dataDirLegacy, 'create-requests.json'), `${JSON.stringify({
        version: 1,
        requests: {
          [legacyRequest.requestId]: {
            requestId: legacyRequest.requestId, payloadHash: legacyHash, state: 'uncertain', sessionId: null,
            cwd: ctxLegacy.workspace, workspaceId: null, agentPreset: null, modelRequested: null, modelResolved: null,
            modelDefaultSource: null, titleHash: '', errorCode: 'CREATE_NATIVE_FAILED',
            createdAt: legacyNow, updatedAt: legacyNow, settledAt: legacyNow,
          },
        },
      }, null, 2)}\n`, 'utf8')
      const legacyCandidate = controller.addSession({ sessionId: 'session-legacy-candidate-0001', title: 'Legacy Candidate', cwd: ctxLegacy.workspace })
      const legacyPromptsBefore = controller.prompts.length
      const bridgeLegacy = await startBridgeInstance({ dataDir: dataDirLegacy, controller, workspaceChanges, ...roots })
      try {
        const legacyCallsBefore = controller.createCalls.length
        const legacySessionsBefore = controller.sessions.size
        const legacyUncertain = await rawPost(bridgeLegacy, 'create', legacyRequest)
        assert.equal(legacyUncertain.status, 409, `legacy record without intended id must stay uncertain: ${legacyUncertain.text}`)
        assert.equal(legacyUncertain.json.error.code, 'CREATE_UNCERTAIN')
        const legacyDetails = legacyUncertain.json.error.details
        assert.equal(legacyDetails.reconciliation.verdict, 'insufficient', 'a single name/cwd candidate is never auto-adopted for a legacy record')
        assert.equal(legacyDetails.reconciliation.candidateCount, 1)
        assert.deepEqual(legacyDetails.reconciliation.candidateSessionIds, [legacyCandidate.sessionId])
        assert.equal(legacyDetails.reconciliation.requiresOwnerConfirmation, true)
        assert.equal(controller.createCalls.length, legacyCallsBefore, 'legacy replay never calls native create')
        assert.equal(controller.sessions.size, legacySessionsBefore)
        assert.equal(controller.prompts.length, legacyPromptsBefore, 'legacy replay never auto-sends')
        const legacyStored = JSON.parse(readFileSync(join(dataDirLegacy, 'create-requests.json'), 'utf8'))
        assert.equal(legacyStored.requests[legacyRequest.requestId].state, 'uncertain')
        assert.equal(legacyStored.requests[legacyRequest.requestId].sessionId, null)

        const legacyConfirmed = await rawPost(bridgeLegacy, 'create', { ...legacyRequest, confirmedSessionId: legacyCandidate.sessionId })
        assert.equal(legacyConfirmed.status, 200, `owner-confirmed exact id must adopt the legacy candidate: ${legacyConfirmed.text}`)
        assert.equal(legacyConfirmed.json.value.created, false)
        assert.equal(legacyConfirmed.json.value.replay, true)
        assert.equal(legacyConfirmed.json.value.reconciled, true)
        assert.equal(legacyConfirmed.json.value.reconciliation.verdict, 'owner_confirmed')
        assert.equal(legacyConfirmed.json.value.sessionId, legacyCandidate.sessionId)
        assert.equal(controller.createCalls.length, legacyCallsBefore, 'owner confirmation never calls native create')
        assert.equal(controller.prompts.length, legacyPromptsBefore, 'owner confirmation never auto-sends')
        const legacyAfter = JSON.parse(readFileSync(join(dataDirLegacy, 'create-requests.json'), 'utf8'))
        assert.equal(legacyAfter.requests[legacyRequest.requestId].state, 'created')
        assert.equal(legacyAfter.requests[legacyRequest.requestId].sessionId, legacyCandidate.sessionId)
      } finally {
        bridgeLegacy.dispose()
      }

      nativeReport.push({
        test: 'create-lost-receipt-reconcile', requestId: request.requestId,
        firstAttemptCreated: first.created, firstReconciliation: first.reconciliation.verdict,
        replayCreated: false, replayStatus: 200,
        conflictCode: 'CREATE_REQUEST_ID_CONFLICT', postRestartReplay: true,
        titleFailureStatus: 200, titleFailurePhase: 'failed', titleRetryPhase: 'applied',
        legacyVerdict: 'insufficient', legacyConfirmedVerdict: 'owner_confirmed',
        corruptStoreCode: 'CREATE_STORE_UNAVAILABLE',
        nativeCreateCallsForReconcileFlow: 1,
        pendingStateObservedAtNativeCall: pendingObservedAtNativeCall,
        pendingRequestIdObservedAtNativeCall,
        pendingIntendedIdObservedAtNativeCall,
        nativeExplicitIdObservedAtNativeCall,
        sessionsObservedAtNativeCall,
      })
      return 'lost receipt reconciles exact_id (1 create; retry/restart replay dedup); title failure stays 200 created+titlePhase failed and replay applies it; legacy record stays uncertain until confirmedSessionId; corrupt store rejects create'
    })

    await test('native create replay survives bridge restart without creating a second session', async () => {
      const dataDirRestart = join(tmpRoot, 'dsh-home-native-create-restart', 'data', 'dot-dsh-bridge')
      writePreflight(dataDirRestart)
      const ctx = createCaseContext(tmpRoot, dataDirRestart, 'native-create-restart')
      const request = {
        requestId: 'dot-create-restart-1',
        cwd: ctx.workspace,
        sessionTitle: 'Restart Replay Session',
        workspaceTitle: 'Restart Replay Workspace',
      }
      const bridgeR1 = await startBridgeInstance({ dataDir: dataDirRestart, controller, workspaceChanges, ...roots })
      let first
      try {
        const response = await rawPost(bridgeR1, 'create', request)
        assert.equal(response.status, 200, response.text)
        first = response.json.value
        assert.equal(first.created, true)
      } finally {
        bridgeR1.dispose()
      }
      const callsAfterFirst = controller.createCalls.length
      const sessionsAfterFirst = controller.sessions.size
      const bridgeR2 = await startBridgeInstance({ dataDir: dataDirRestart, controller, workspaceChanges, ...roots })
      try {
        const replay = await rawPost(bridgeR2, 'create', request)
        assert.equal(replay.status, 200, replay.text)
        const replayValue = replay.json.value
        assert.equal(replayValue.created, false)
        assert.equal(replayValue.replay, true)
        assert.equal(replayValue.deduplicated, true)
        assert.equal(replayValue.sessionId, first.sessionId)
        assert.equal(replayValue.workspaceId, first.workspaceId)
        assert.equal(replayValue.title, 'Restart Replay Session')
        assert.equal(normalizeForCompare(replayValue.cwd), normalizeForCompare(first.cwd))
        assert.equal(controller.createCalls.length, callsAfterFirst, 'restart replay must not call native create')
        assert.equal(controller.sessions.size, sessionsAfterFirst)
        const conflict = await rawPost(bridgeR2, 'create', { ...request, workspaceTitle: 'Changed Workspace Title' })
        assert.equal(conflict.status, 409, conflict.text)
        assert.equal(conflict.json.error.code, 'CREATE_REQUEST_ID_CONFLICT')
        assert.equal(controller.createCalls.length, callsAfterFirst)
      } finally {
        bridgeR2.dispose()
      }
      nativeReport.push({
        test: 'create-replay-after-restart', requestId: request.requestId, sessionId: first.sessionId,
        workspaceId: first.workspaceId, replaySessionId: first.sessionId, duplicateNativeCreate: false,
      })
      return `same session ${first.sessionId} returned after restart; no duplicate native create`
    })

    await test('native typed input attaches exact authorized documents/images and replays/conflicts', async () => {
      const ctx = createCaseContext(tmpRoot, dataDir, 'native-input')
      const created = await rawPost(bridge, 'create', {
        requestId: 'dot-input-create-1', cwd: ctx.workspace, sessionTitle: 'Native Input Session',
      })
      assert.equal(created.status, 200, created.text)
      const sessionId = created.json.value.sessionId
      const insideDoc = ctx.writeWorkspace('inputs/brief.md', '# Brief\nAttached document body.\n')
      const outsideDoc = ctx.writeAuthorizedInput('source.txt', 'Authorized outside input.\n')
      const pngPath = join(ctx.workspace, 'inputs', 'pixel.png')
      mkdirSync(dirname(pngPath), { recursive: true })
      writeFileSync(pngPath, buildMinimalPng())
      controller.setFixture(sessionId, {
        async run({ turn, push }) { finishTurn(push, turn, 1, 'INPUT_OK') },
      })

      const promptsBefore = controller.prompts.length
      const uploadsBefore = controller.fileUploads.uploadCalls.length
      const sendBody = {
        target: sessionId,
        text: 'Please read the attached documents.',
        requestId: 'dot-input-docs-1',
        waitSeconds: 20,
        inputFiles: [{ path: insideDoc }, { path: outsideDoc }],
      }
      const sent = await rawPost(bridge, 'send', sendBody)
      assert.equal(sent.status, 200, sent.text)
      const value = sent.json.value
      assert.equal(value.status, 'completed')
      assert.equal(value.reply, 'INPUT_OK')
      assert.equal(controller.prompts.length, promptsBefore + 1)
      assert.equal(controller.fileUploads.uploadCalls.length, uploadsBefore + 2)
      const prompt = controller.prompts.at(-1)
      assert.equal(prompt.sessionId, sessionId)
      assert.deepEqual(prompt.content.map((part) => part.type), ['file', 'file', 'text'])
      assert.equal(prompt.content[0].receiptId.startsWith('receipt-'), true)
      assert.equal(prompt.content[1].receiptId.startsWith('receipt-'), true)
      assert.equal(prompt.content[2].text, 'Please read the attached documents.')
      assert.deepEqual(prompt.resolvedContent.map((part) => part.type), ['file', 'file', 'text'])
      const ref0 = prompt.resolvedContent[0].attachment
      const ref1 = prompt.resolvedContent[1].attachment
      assert.equal(ref0.attachmentId, `sha256:${sha256File(insideDoc)}`)
      assert.equal(ref0.name, 'brief.md')
      assert.equal(ref0.bytes, readFileSync(insideDoc).length)
      assert.equal(ref1.attachmentId, `sha256:${sha256File(outsideDoc)}`)
      assert.equal(ref1.name, 'source.txt')
      assert.equal(ref1.bytes, readFileSync(outsideDoc).length)
      assert.equal(controller.fileUploads.uploadCalls[0].sessionId, sessionId)
      assert.equal(controller.fileUploads.uploadCalls[1].sessionId, sessionId)

      const history = await rawPost(bridge, 'history', { target: sessionId, afterSeq: 0, limit: 50 })
      assert.equal(history.status, 200, history.text)
      const userMessage = history.json.value.messages.find((message) => message.role === 'user')
      assert.ok(userMessage)
      assert.equal(userMessage.attachments.length, 2)
      assert.equal(userMessage.attachments[0].attachmentId, ref0.attachmentId)
      assert.equal(userMessage.attachments[0].name, 'brief.md')
      assert.equal(userMessage.attachments[1].attachmentId, ref1.attachmentId)
      assert.equal(userMessage.attachments[1].name, 'source.txt')

      const storeText = readFileSync(join(dataDir, 'requests.json'), 'utf8')
      assert.ok(storeText.includes('"inputHash"'), 'request store must persist the input digest')
      for (const forbidden of ['brief.md', 'source.txt', 'Attached document body', 'Authorized outside input', 'INPUT_OK']) {
        assert.ok(!storeText.includes(forbidden), `request store leaked content: ${forbidden}`)
      }

      const replay = await rawPost(bridge, 'send', sendBody)
      assert.equal(replay.status, 200, replay.text)
      const replayValue = replay.json.value
      assert.equal(replayValue.replay, true)
      assert.equal(replayValue.deduplicated, true)
      assert.equal(replayValue.reply, 'INPUT_OK')
      assert.equal(controller.prompts.length, promptsBefore + 1, 'replay must not prompt again')
      assert.equal(controller.fileUploads.uploadCalls.length, uploadsBefore + 2, 'replay must not upload again')

      ctx.writeWorkspace('inputs/brief.md', '# Brief\nChanged content.\n')
      const conflict = await rawPost(bridge, 'send', sendBody)
      assert.equal(conflict.status, 409, conflict.text)
      assert.equal(conflict.json.error.code, 'REQUEST_ID_CONFLICT')
      assert.equal(controller.prompts.length, promptsBefore + 1)
      assert.equal(controller.fileUploads.uploadCalls.length, uploadsBefore + 2)
      ctx.writeWorkspace('inputs/brief.md', '# Brief\nAttached document body.\n')

      const imageRequest = {
        target: sessionId,
        text: 'Inspect the attached image.',
        requestId: 'dot-input-image-1',
        waitSeconds: 20,
        inputFiles: [{ path: pngPath, as: 'image', name: 'pixel.png' }],
      }
      const imageSent = await rawPost(bridge, 'send', imageRequest)
      assert.equal(imageSent.status, 200, imageSent.text)
      assert.equal(imageSent.json.value.reply, 'INPUT_OK')
      assert.equal(controller.prompts.length, promptsBefore + 2)
      assert.equal(controller.fileUploads.uploadCalls.length, uploadsBefore + 2, 'image input must not use fileUploads')
      const imagePrompt = controller.prompts.at(-1)
      assert.deepEqual(imagePrompt.content.map((part) => part.type), ['image', 'text'])
      assert.equal(imagePrompt.content[0].mediaType, 'image/png')
      assert.equal(imagePrompt.content[0].name, 'pixel.png')
      assert.equal(typeof imagePrompt.content[0].data, 'string')
      assert.deepEqual(imagePrompt.resolvedContent.map((part) => part.type), ['image', 'text'])
      const imageRef = imagePrompt.resolvedContent[0].attachment
      assert.equal(imageRef.mediaType, 'image/png')
      assert.equal(imageRef.name, 'pixel.png')
      assert.equal(imageRef.bytes, readFileSync(pngPath).length)
      assert.equal(imageRef.attachmentId, `sha256:${sha256File(pngPath)}`)

      const onlyRequest = {
        target: sessionId,
        requestId: 'dot-input-only-1',
        waitSeconds: 20,
        inputFiles: [{ path: insideDoc }],
      }
      const only = await rawPost(bridge, 'send', onlyRequest)
      assert.equal(only.status, 200, only.text)
      assert.equal(only.json.value.reply, 'INPUT_OK')
      assert.equal(controller.prompts.length, promptsBefore + 3)
      const onlyPrompt = controller.prompts.at(-1)
      assert.deepEqual(onlyPrompt.content.map((part) => part.type), ['file'])
      const onlyHistory = await rawPost(bridge, 'history', { target: sessionId, afterSeq: 0, limit: 50 })
      assert.equal(onlyHistory.status, 200, onlyHistory.text)
      const onlyUser = onlyHistory.json.value.messages.filter((message) => message.role === 'user').at(-1)
      assert.ok(onlyUser)
      assert.equal(onlyUser.text, '')
      assert.equal(onlyUser.attachments.length, 1)
      assert.equal(onlyUser.attachments[0].attachmentId, ref0.attachmentId)
      nativeReport.push({
        test: 'typed-input-attach', sessionId,
        files: [
          { name: ref0.name, bytes: ref0.bytes, attachmentId: ref0.attachmentId },
          { name: ref1.name, bytes: ref1.bytes, attachmentId: ref1.attachmentId },
        ],
        image: { name: imageRef.name, bytes: imageRef.bytes, mediaType: imageRef.mediaType, attachmentId: imageRef.attachmentId },
        inputOnlyPrompt: true, replayPromptsAdded: 0, conflictCode: 'REQUEST_ID_CONFLICT',
      })
      return '2 file inputs + 1 image input + input-only prompt natively attached; replay/conflict verified'
    })

    await test('native typed input rejects unauthorized/symlink/sensitive/oversized/cross-root documents before staging', async () => {
      const ctx = createCaseContext(tmpRoot, dataDir, 'native-input-boundaries')
      const created = await rawPost(bridge, 'create', {
        requestId: 'dot-input-boundary-create-1', cwd: ctx.workspace, sessionTitle: 'Native Input Boundary Session',
      })
      assert.equal(created.status, 200, created.text)
      const sessionId = created.json.value.sessionId
      controller.setFixture(sessionId, {
        async run({ turn, push }) { finishTurn(push, turn, 1, 'SHOULD_NOT_RUN') },
      })
      const allowed = ctx.writeWorkspace('allowed.txt', 'allowed\n')
      const outside = ctx.writeUnauthorized('outside.txt', 'outside\n')
      ctx.makeJunction('link', ctx.unauthorized)
      const symlinkDoc = join(ctx.workspace, 'link', 'outside.txt')
      const sensitive = ctx.writeWorkspace('.env', 'SECRET_TOKEN=do-not-read\n')
      const missing = join(ctx.workspace, 'missing.txt')
      const crossRootDir = join(fixturesRoot, 'native-input-other')
      mkdirSync(crossRootDir, { recursive: true })
      const crossRoot = join(crossRootDir, 'doc.txt')
      writeFileSync(crossRoot, 'not authorized for this session\n', 'utf8')
      const big = ctx.writeWorkspace('big.txt', 'x'.repeat(2 * 1024 * 1024))
      const fakePng = ctx.writeWorkspace('fake.png', 'not a png')
      const unsupportedImage = ctx.writeWorkspace('image.bmp', 'BM')

      const promptsBefore = controller.prompts.length
      const uploadsBefore = controller.fileUploads.uploadCalls.length
      const storeBefore = existsSync(join(dataDir, 'requests.json'))
        ? readFileSync(join(dataDir, 'requests.json'), 'utf8')
        : ''
      const cases = [
        { requestId: 'dot-input-b-outside-1', inputFiles: [{ path: outside }], status: 403, code: 'INPUT_PATH_NOT_AUTHORIZED' },
        { requestId: 'dot-input-b-symlink-1', inputFiles: [{ path: symlinkDoc }], status: 400, code: 'INPUT_PATH_SYMLINK' },
        { requestId: 'dot-input-b-sensitive-1', inputFiles: [{ path: sensitive }], status: 403, code: 'INPUT_PATH_SENSITIVE' },
        { requestId: 'dot-input-b-missing-1', inputFiles: [{ path: missing }], status: 404, code: 'INPUT_FILE_MISSING' },
        { requestId: 'dot-input-b-crossroot-1', inputFiles: [{ path: crossRoot }], status: 403, code: 'INPUT_PATH_NOT_AUTHORIZED' },
        { requestId: 'dot-input-b-big-1', inputFiles: [{ path: big }], status: 413, code: 'INPUT_FILE_TOO_LARGE' },
        { requestId: 'dot-input-b-fakepng-1', inputFiles: [{ path: fakePng, as: 'image' }], status: 400, code: 'INPUT_IMAGE_TYPE_MISMATCH' },
        { requestId: 'dot-input-b-bmp-1', inputFiles: [{ path: unsupportedImage, as: 'image' }], status: 400, code: 'INPUT_UNSUPPORTED_IMAGE_TYPE' },
        { requestId: 'dot-input-b-name-1', inputFiles: [{ path: allowed, name: '../bad.txt' }], status: 400, code: 'INPUT_NAME_INVALID' },
        { requestId: 'dot-input-b-array-1', inputFiles: 'not-an-array', status: 400, code: 'INPUT_FILES_INVALID' },
      ]
      for (const item of cases) {
        const response = await rawPost(bridge, 'send', {
          target: sessionId, text: 'Read the attachment.', requestId: item.requestId, waitSeconds: 5,
          inputFiles: item.inputFiles,
        })
        assert.equal(response.status, item.status, `${item.code}: ${response.text}`)
        assert.equal(response.json.error.code, item.code)
        assert.equal(controller.prompts.length, promptsBefore, `${item.code} must not prompt`)
        assert.equal(controller.fileUploads.uploadCalls.length, uploadsBefore, `${item.code} must not stage uploads`)
      }
      const storeAfter = readFileSync(join(dataDir, 'requests.json'), 'utf8')
      assert.equal(storeAfter, storeBefore, 'rejected input requests must not create request records')

      const badSessionId = 'session-input-unauthorized-workspace'
      controller.addSession({
        sessionId: badSessionId,
        title: 'Unauthorized input workspace',
        cwd: ctx.unauthorized,
        fixture: { async run({ turn, push }) { finishTurn(push, turn, 1, 'SHOULD_NOT_RUN') } },
      })
      const unauthorizedWorkspace = await rawPost(bridge, 'send', {
        target: badSessionId, text: 'Read.', requestId: 'dot-input-b-workspace-1', waitSeconds: 5,
        inputFiles: [{ path: outside }],
      })
      assert.equal(unauthorizedWorkspace.status, 403, unauthorizedWorkspace.text)
      assert.equal(unauthorizedWorkspace.json.error.code, 'INPUT_WORKSPACE_NOT_AUTHORIZED')
      assert.equal(controller.prompts.length, promptsBefore)
      assert.equal(controller.fileUploads.uploadCalls.length, uploadsBefore)
      nativeReport.push({
        test: 'typed-input-boundaries', rejectedCodes: cases.map((item) => item.code),
        unauthorizedWorkspaceCode: unauthorizedWorkspace.json.error.code,
        promptsDelta: 0, uploadsDelta: 0, recordsDelta: 0,
      })
      return `${cases.length} rejected input boundaries + unauthorized workspace; no prompt/staging/records`
    })

    await test('client CLI create/workspaces and request-file input are additive against the staged bridge', async () => {
      const ctx = createCaseContext(tmpRoot, dataDir, 'client-cli')
      const workspaces = await runClient(['workspaces'])
      assert.equal(workspaces.code, 0, `workspaces failed: ${workspaces.stderr}`)
      assert.ok(Array.isArray(workspaces.parsed?.workspaces))
      const createArgs = [
        'create', '--request-id', 'dot-client-create-1', '--cwd', ctx.workspace,
        '--session-title', 'Client Native Session', '--workspace-title', 'Client Native Workspace',
      ]
      const created = await runClient(createArgs)
      assert.equal(created.code, 0, `client create failed: ${created.stderr}`)
      assert.equal(created.parsed?.ok, true)
      assert.equal(created.parsed?.created, true)
      assert.ok(created.parsed.sessionId.startsWith('session-'))
      const sessionId = created.parsed.sessionId
      const replay = await runClient(createArgs)
      assert.equal(replay.code, 0, `client create replay failed: ${replay.stderr}`)
      assert.equal(replay.parsed?.replay, true)
      assert.equal(replay.parsed?.sessionId, sessionId)

      const doc = ctx.writeWorkspace('inputs/client-doc.md', '# Client document\n')
      controller.setFixture(sessionId, {
        async run({ turn, push }) { finishTurn(push, turn, 1, 'CLIENT_INPUT_OK') },
      })
      const requestFile = join(ctx.caseRoot, 'client-input-request.json')
      writeFileSync(requestFile, JSON.stringify({
        target: sessionId, requestId: 'dot-client-input-1', waitSeconds: 20, inputFiles: [{ path: doc }],
      }), 'utf8')
      const sent = await runClient(['send', '--request-file', requestFile])
      assert.equal(sent.code, 0, `client input send failed: ${sent.stderr}`)
      assert.equal(sent.parsed?.status, 'completed')
      assert.equal(sent.parsed?.reply, 'CLIENT_INPUT_OK')
      const prompt = controller.prompts.at(-1)
      assert.deepEqual(prompt.content.map((part) => part.type), ['file'])
      assert.equal(prompt.resolvedContent[0].attachment.attachmentId, `sha256:${sha256File(doc)}`)

      const history = await runClient(['history', '--id', sessionId, '--after-seq', '0', '--limit', '10'])
      assert.equal(history.code, 0, `client history failed: ${history.stderr}`)
      assert.equal(history.parsed?.afterSeq, 0)
      const userMessage = history.parsed.messages.find((message) => message.role === 'user')
      assert.ok(userMessage)
      assert.equal(userMessage.attachments.length, 1)
      assert.equal(userMessage.attachments[0].name, 'client-doc.md')
      nativeReport.push({
        test: 'client-cli-create-workspaces-input', clientVersion: created.parsed?.clientVersion,
        sessionId, workspaceId: created.parsed?.workspaceId, replaySessionId: replay.parsed?.sessionId,
        inputFileName: 'client-doc.md', sendStatus: sent.parsed?.status, historyAfterSeq: history.parsed?.afterSeq,
      })
      return `client create/replay/workspaces + request-file input-only send + history cursor verified`
    })

    await test('artifact policy rejects temp path outside authorized roots while accepting explicit output root', async () => {
      const ctx = createCaseContext(tmpRoot, dataDir, 'artifact-explicit-roots')
      const unownedDir = join(tmpRoot, 'unowned-tmp')
      mkdirSync(unownedDir, { recursive: true })
      const leakPath = join(unownedDir, 'leak.txt')
      writeFileSync(leakPath, 'outside authorized roots\n', 'utf8')
      const otherWorkspaceDir = join(fixturesRoot, 'artifact-cross-root')
      mkdirSync(otherWorkspaceDir, { recursive: true })
      const crossRootPath = join(otherWorkspaceDir, 'cross-root.txt')
      writeFileSync(crossRootPath, 'another workspace root, not this cwd/output root\n', 'utf8')
      const allowedPdf = ctx.writeExternal('allowed.pdf', '%PDF-1.4\nmock\n')
      const sessionId = 'session-artifact-explicit-roots'
      const replyText = 'Explicit artifact boundary reply.'
      controller.addSession({
        sessionId,
        title: 'artifact explicit roots',
        cwd: ctx.workspace,
        fixture: {
          async run({ turn, push }) {
            push('step/start', { turn, step: 1 })
            const files = [{ path: leakPath }, { path: crossRootPath }, { path: allowedPdf }]
            pushAssistant(push, turn, 1, [toolCallBlock('call-present-boundary', 'present', { files })])
            pushToolCall(push, turn, 1, 'call-present-boundary', 'present', { files })
            pushToolResult(push, turn, 1, 'call-present-boundary', 'Presented files')
            pushPresentEvent(push, turn, 'call-present-boundary', files)
            push('step/end', { turn, step: 1 })
            finishTurn(push, turn, 2, replyText)
          },
        },
      })
      const sent = await rawPost(bridge, 'send', { target: sessionId, text: 'Present both files.', requestId: 'dot-artifact-explicit-roots-1', waitSeconds: 20 })
      assert.equal(sent.status, 200, sent.text)
      const value = sent.json.value
      assert.equal(value.reply, replyText)
      assert.equal(value.artifactStatus, 'partial')
      assert.equal(value.artifacts.length, 1)
      assert.equal(value.artifacts[0].name, 'allowed.pdf')
      assert.equal(value.artifacts[0].scope, 'output')
      assertVerifiedFile(value.artifacts[0], allowedPdf)
      const codes = value.artifactIssues.map((issue) => issue.code)
      assert.ok(codes.includes('ARTIFACT_PATH_OUTSIDE_AUTHORIZED_ROOTS'), `codes=${codes.join(',')}`)
      const serialized = JSON.stringify(value)
      assert.ok(!serialized.includes('leak.txt'), 'outside temp path leaked into response')
      assert.ok(!serialized.includes('unowned-tmp'), 'outside temp dir leaked into response')
      assert.ok(!serialized.includes('cross-root.txt'), 'cross-root workspace path leaked into response')
      assert.equal(value.artifactSummary.scope.workspaceAuthorized, true)
      assert.ok(value.artifactSummary.scope.outputRootsConfigured >= 1)
      nativeReport.push({
        test: 'artifact-explicit-roots', issueCodes: codes, keptArtifacts: value.artifacts.map((item) => item.name),
        outsideTempPathLeaked: false,
      })
      return 'explicit output accepted; temp-outside-root rejected with no path leak'
    })

    await test('artifact lookup fails closed when session workspace is not in allowedWorkspaceRoots', async () => {
      const ctx = createCaseContext(tmpRoot, dataDir, 'artifact-unauthorized-workspace')
      const report = ctx.writeUnauthorized('report.txt', 'workspace secret\n')
      const sessionId = 'session-artifact-unauthorized-workspace'
      const replyText = 'Unauthorized workspace artifact reply.'
      controller.addSession({
        sessionId,
        title: 'artifact unauthorized workspace',
        cwd: ctx.unauthorized,
        fixture: {
          async run({ turn, push }) {
            push('step/start', { turn, step: 1 })
            const files = [{ path: report }]
            pushAssistant(push, turn, 1, [toolCallBlock('call-present-unauth', 'present', { files })])
            pushToolCall(push, turn, 1, 'call-present-unauth', 'present', { files })
            pushToolResult(push, turn, 1, 'call-present-unauth', 'Presented files')
            pushPresentEvent(push, turn, 'call-present-unauth', files)
            push('step/end', { turn, step: 1 })
            finishTurn(push, turn, 2, replyText)
          },
        },
      })
      const sent = await rawPost(bridge, 'send', { target: sessionId, text: 'Present the file.', requestId: 'dot-artifact-unauthorized-workspace-1', waitSeconds: 20 })
      assert.equal(sent.status, 200, sent.text)
      const value = sent.json.value
      assert.equal(value.reply, replyText)
      assert.equal(value.artifactStatus, 'unavailable')
      assert.equal(value.artifacts.length, 0)
      assert.ok(value.artifactIssues.some((issue) => issue.code === 'ARTIFACT_WORKSPACE_NOT_AUTHORIZED'))
      assert.equal(value.artifactSummary.scope.workspaceAuthorized, false)
      const serialized = JSON.stringify(value)
      assert.ok(!serialized.includes('report.txt'), 'unauthorized artifact name leaked into response')
      assert.ok(!JSON.stringify(value.artifactIssues).includes('unauthorized-output'), 'artifact issue leaked the workspace path')
      nativeReport.push({
        test: 'artifact-workspace-not-authorized', issueCodes: value.artifactIssues.map((issue) => issue.code),
        artifacts: value.artifacts.length, workspaceAuthorized: value.artifactSummary.scope.workspaceAuthorized,
      })
      return 'unauthorized session cwd rejected before any artifact lookup; reply unchanged'
    })

    await test('downstream natural task timeout then same requestId resume with attachments deduplicates', async () => {
      const ctx = createCaseContext(tmpRoot, dataDir, 'natural-timeout')
      const workCwd = join(fixturesRoot, 'natural-timeout-workspace')
      const created = await rawPost(bridge, 'create', {
        requestId: 'dot-natural-timeout-create-1',
        cwd: workCwd,
        createWorkspace: true,
        sessionTitle: 'Natural Timeout Session',
        workspaceTitle: 'Dot Bridge Natural Timeout',
      })
      assert.equal(created.status, 200, created.text)
      const sessionId = created.json.value.sessionId
      const sourceNotes = join(workCwd, 'inputs', 'source-notes.md')
      mkdirSync(dirname(sourceNotes), { recursive: true })
      writeFileSync(sourceNotes, '# Timeout natural task notes\nSynthetic figures: 3, 7, 11.\n', 'utf8')
      const inputDir = join(authorizedInputRoot, 'natural-timeout')
      mkdirSync(inputDir, { recursive: true })
      const sourceBrief = join(inputDir, 'source-brief.docx')
      writeFileSync(sourceBrief, buildMinimalDocx('Synthetic timeout source brief.'))

      const reportText = 'Synthetic timeout report for Dot Bridge.\n'
      const reportPng = buildMinimalPng()
      const replyText = 'Generated the timeout-test deliverables:\n\n- [TXT](report.txt)\n- [PNG](chart.png)'
      controller.setFixture(sessionId, {
        async run({ turn, push, schedule, registerSummary }) {
          mkdirSync(workCwd, { recursive: true })
          writeFileSync(join(workCwd, 'report.txt'), reportText, 'utf8')
          writeFileSync(join(workCwd, 'chart.png'), reportPng)
          push('step/start', { turn, step: 1 })
          const writeArgs = { file_path: join(workCwd, 'report.txt'), content: reportText }
          pushAssistant(push, turn, 1, [toolCallBlock('call-write-timeout', 'write', writeArgs)])
          pushToolCall(push, turn, 1, 'call-write-timeout', 'write', writeArgs)
          pushToolResult(push, turn, 1, 'call-write-timeout', writeResultText(join(workCwd, 'report.txt')), { meta: { operation: 'create', diffs: [] } })
          pushWorkspaceChanges(push, registerSummary, turn, workCwd, [
            { path: 'report.txt', added: Buffer.byteLength(reportText), deleted: 0 },
            { path: 'chart.png', added: reportPng.length, deleted: 0 },
          ])
          const presentFiles = [
            { path: join(workCwd, 'report.txt'), description: 'TXT report' },
            { path: join(workCwd, 'chart.png'), description: 'PNG chart' },
          ]
          pushAssistant(push, turn, 1, [toolCallBlock('call-present-timeout', 'present', { files: presentFiles })])
          pushToolCall(push, turn, 1, 'call-present-timeout', 'present', { files: presentFiles })
          pushToolResult(push, turn, 1, 'call-present-timeout', 'Presented 2 files')
          pushPresentEvent(push, turn, 'call-present-timeout', presentFiles)
          push('step/end', { turn, step: 1 })
          push('step/start', { turn, step: 2 })
          pushAssistant(push, turn, 2, [{ type: 'text', text: replyText }])
          push('step/end', { turn, step: 2 })
          // Keep the turn open past the first 1s wait so the first send returns timeout;
          // a resume with the same requestId must wait for this turn/end without re-prompting.
          schedule(() => push('turn/end', { turn, reason: { kind: 'completed' } }), 1800)
        },
      })

      const requestText = 'Use the attached notes and brief to produce a TXT report and a PNG chart.'
      const sendRequest = {
        target: sessionId,
        text: requestText,
        requestId: 'dot-natural-timeout-send-1',
        inputFiles: [{ path: sourceNotes }, { path: sourceBrief }],
      }
      const promptsBefore = controller.prompts.length
      const uploadsBefore = controller.fileUploads.uploadCalls.length
      const first = await rawPost(bridge, 'send', { ...sendRequest, waitSeconds: 1 })
      assert.equal(first.status, 200, first.text)
      const firstValue = first.json.value
      assert.equal(firstValue.status, 'timeout')
      assert.equal(firstValue.timedOut, true)
      assert.equal(firstValue.artifactStatus, 'pending')
      assert.equal(firstValue.artifacts.length, 0)
      assert.equal(controller.prompts.length, promptsBefore + 1)
      assert.equal(controller.fileUploads.uploadCalls.length, uploadsBefore + 2)

      const resumed = await rawPost(bridge, 'send', { ...sendRequest, waitSeconds: 20 })
      assert.equal(resumed.status, 200, resumed.text)
      const value = resumed.json.value
      assert.equal(value.status, 'completed')
      assert.equal(value.replay, true)
      assert.equal(value.resumed, true)
      assert.equal(value.reply, replyText)
      assert.equal(value.artifactStatus, 'available')
      assert.equal(value.artifacts.length, 2)
      assert.equal(controller.prompts.length, promptsBefore + 1, 'timeout resume must not prompt again')
      assert.equal(controller.fileUploads.uploadCalls.length, uploadsBefore + 2, 'timeout resume must not upload again')
      const reportArtifact = artifactByName(value, 'report.txt')
      const chartArtifact = artifactByName(value, 'chart.png')
      assert.ok(reportArtifact)
      assert.ok(chartArtifact)
      assertVerifiedFile(reportArtifact, join(workCwd, 'report.txt'))
      assertVerifiedFile(chartArtifact, join(workCwd, 'chart.png'))
      assert.equal(reportArtifact.kind, 'text')
      assert.equal(chartArtifact.kind, 'image')
      assert.equal(reportArtifact.correlation.requestId, 'dot-natural-timeout-send-1')
      const prompt = controller.prompts.at(-1)
      assert.deepEqual(prompt.resolvedContent.map((part) => part.type), ['file', 'file', 'text'])
      assert.equal(prompt.resolvedContent[0].attachment.attachmentId, `sha256:${sha256File(sourceNotes)}`)
      assert.equal(prompt.resolvedContent[1].attachment.attachmentId, `sha256:${sha256File(sourceBrief)}`)
      const history = await rawPost(bridge, 'history', { target: sessionId, afterSeq: 0, limit: 50 })
      const userMessage = history.json.value.messages.find((message) => message.role === 'user')
      assert.equal(userMessage.attachments.length, 2)
      nativeReport.push({
        test: 'downstream-natural-timeout-resume', sessionId, requestId: 'dot-natural-timeout-send-1',
        firstStatus: firstValue.status, resumedStatus: value.status, resumed: value.resumed,
        artifactNames: value.artifacts.map((item) => item.name), promptsTotal: controller.prompts.length - promptsBefore,
        uploadsTotal: controller.fileUploads.uploadCalls.length - uploadsBefore,
        inputFileNames: ['source-notes.md', 'source-brief.docx'],
      })
      return 'timeout -> same requestId resume completed; 2 attachments, 2 artifacts, one prompt/upload pass'
    })

    await test('downstream natural task: native create + attached docs -> 5 reports + 2 charts; reply links unchanged', async () => {
      const ctx = createCaseContext(tmpRoot, dataDir, 'natural-task')
      const workCwd = join(fixturesRoot, 'natural-task-workspace')
      assert.equal(existsSync(workCwd), false)
      const created = await rawPost(bridge, 'create', {
        requestId: 'dot-natural-create-1',
        cwd: workCwd,
        createWorkspace: true,
        sessionTitle: 'Dot Test Session 20261224',
        workspaceTitle: 'Dot Bridge Natural Task',
      })
      assert.equal(created.status, 200, created.text)
      const createdValue = created.json.value
      assert.equal(createdValue.created, true)
      const sessionId = createdValue.sessionId
      assert.equal(normalizeForCompare(createdValue.cwd), normalizeForCompare(realpathSync(workCwd)))

      const sourceNotes = join(workCwd, 'inputs', 'source-notes.md')
      mkdirSync(dirname(sourceNotes), { recursive: true })
      writeFileSync(sourceNotes, '# Source notes\nSynthetic monthly figures: 12, 18, 25.\n', 'utf8')
      const sourceBriefDir = join(authorizedInputRoot, 'natural-task')
      mkdirSync(sourceBriefDir, { recursive: true })
      const sourceBrief = join(sourceBriefDir, 'source-brief.docx')
      writeFileSync(sourceBrief, buildMinimalDocx('Synthetic source brief for Dot Bridge natural task.'))

      const reportText = 'Synthetic analysis report for Dot Bridge natural task.\n'
      const reportMd = '# Analysis report\n\nSynthetic analysis report for Dot Bridge natural task.\n'
      const reportHtml = '<!doctype html><html><body><h1>Analysis report</h1><p>Synthetic report body.</p></body></html>\n'
      const reportSvg = buildMinimalSvg('Synthetic chart for Dot Bridge natural task')
      const outputs = [
        {
          rel: 'reports/analysis.txt', kind: 'text', data: Buffer.from(reportText, 'utf8'), writeTool: true,
          description: 'TXT report', check: (buf) => buf.toString('utf8').includes('Synthetic analysis report'),
        },
        {
          rel: 'reports/analysis.md', kind: 'text', data: Buffer.from(reportMd, 'utf8'), writeTool: true,
          description: 'Markdown report', check: (buf) => buf.toString('utf8').startsWith('# Analysis report'),
        },
        {
          rel: 'reports/analysis.html', kind: 'text', data: Buffer.from(reportHtml, 'utf8'), writeTool: true,
          description: 'HTML report', check: (buf) => buf.toString('utf8').startsWith('<!doctype html>'),
        },
        {
          rel: 'reports/analysis.docx', kind: 'document', data: buildMinimalDocx('Synthetic DOCX report for Dot Bridge natural task.'), writeTool: false,
          description: 'DOCX report', check: (buf) => buf.subarray(0, 4).toString('hex') === '504b0304' && buf.includes(Buffer.from('word/document.xml')),
        },
        {
          rel: 'reports/analysis.pdf', kind: 'pdf', data: buildMinimalPdf('Synthetic PDF report for Dot Bridge natural task.'), writeTool: false,
          description: 'PDF report', check: (buf) => buf.subarray(0, 8).toString('ascii') === '%PDF-1.4' && buf.toString('ascii').includes('%%EOF'),
        },
        {
          rel: 'reports/chart.svg', kind: 'image', data: reportSvg, writeTool: true,
          description: 'SVG chart', check: (buf) => buf.toString('utf8').startsWith('<svg'),
        },
        {
          rel: 'reports/chart.png', kind: 'image', data: buildMinimalPng(), writeTool: false,
          description: 'PNG chart', check: (buf) => buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && buf.includes(Buffer.from('IEND')),
        },
      ]
      const replyText = 'Generated the requested reports and charts:\n\n'
        + '- [TXT](reports/analysis.txt)\n'
        + '- [MD](reports/analysis.md)\n'
        + '- [HTML](reports/analysis.html)\n'
        + '- [DOCX](reports/analysis.docx)\n'
        + '- [PDF](reports/analysis.pdf)\n'
        + '- [SVG](reports/chart.svg)\n'
        + '- [PNG](reports/chart.png)'
      const requestText = 'Please use the attached notes and brief to produce five reports (TXT, MD, HTML, DOCX, PDF) and two charts (SVG, PNG). Deliver the files in the workspace.'
      assert.ok(!requestText.includes('reports/'), 'natural request must not instruct artifact paths')

      controller.setFixture(sessionId, {
        async run({ turn, push, registerSummary }) {
          for (const def of outputs) {
            const abs = join(workCwd, def.rel)
            mkdirSync(dirname(abs), { recursive: true })
            writeFileSync(abs, def.data)
          }
          push('step/start', { turn, step: 1 })
          const textOutputs = outputs.filter((def) => def.writeTool)
          const callBlocks = textOutputs.map((def, index) => toolCallBlock(`call-write-natural-${index}`, 'write', {
            file_path: join(workCwd, def.rel), content: def.data.toString('utf8'),
          }))
          pushAssistant(push, turn, 1, callBlocks)
          for (let index = 0; index < textOutputs.length; index += 1) {
            const def = textOutputs[index]
            const abs = join(workCwd, def.rel)
            const args = { file_path: abs, content: def.data.toString('utf8') }
            pushToolCall(push, turn, 1, `call-write-natural-${index}`, 'write', args)
            pushToolResult(push, turn, 1, `call-write-natural-${index}`, writeResultText(abs), { meta: { operation: 'create', diffs: [] } })
          }
          push('step/end', { turn, step: 1 })

          push('step/start', { turn, step: 2 })
          pushWorkspaceChanges(push, registerSummary, turn, workCwd, outputs.map((def) => ({
            path: def.rel, added: def.data.length, deleted: 0,
          })))
          const presentFiles = outputs.map((def) => ({ path: join(workCwd, def.rel), description: def.description }))
          pushAssistant(push, turn, 2, [toolCallBlock('call-present-natural', 'present', { files: presentFiles })])
          pushToolCall(push, turn, 2, 'call-present-natural', 'present', { files: presentFiles })
          pushToolResult(push, turn, 2, 'call-present-natural', 'Presented 7 files')
          pushPresentEvent(push, turn, 'call-present-natural', presentFiles)
          push('step/end', { turn, step: 2 })
          finishTurn(push, turn, 3, replyText)
        },
      })

      const sendRequest = {
        target: sessionId,
        text: requestText,
        requestId: 'dot-natural-send-1',
        waitSeconds: 30,
        inputFiles: [{ path: sourceNotes }, { path: sourceBrief }],
      }
      const sent = await rawPost(bridge, 'send', sendRequest)
      assert.equal(sent.status, 200, sent.text)
      const value = sent.json.value
      assert.equal(value.status, 'completed')
      assert.equal(value.reply, replyText, 'natural reply text must be preserved exactly')
      assert.equal(value.artifactStatus, 'available', `artifact issues: ${JSON.stringify(value.artifactIssues)}`)
      assert.equal(value.artifacts.length, 7)
      assert.equal(value.artifactIssues.length, 0)
      assert.equal(value.artifactSummary.count, 7)
      assert.equal(value.artifactSummary.declared, 7)
      assert.equal(value.artifactSummary.workspaceChanges.status, 'available')
      assert.equal(value.artifactSummary.workspaceChanges.total, 7)
      assert.equal(value.artifactSummary.scope.workspaceAuthorized, true)

      const prompt = controller.prompts.at(-1)
      assert.equal(prompt.sessionId, sessionId)
      assert.deepEqual(prompt.resolvedContent.map((part) => part.type), ['file', 'file', 'text'])
      assert.equal(prompt.resolvedContent[0].attachment.attachmentId, `sha256:${sha256File(sourceNotes)}`)
      assert.equal(prompt.resolvedContent[0].attachment.name, 'source-notes.md')
      assert.equal(prompt.resolvedContent[1].attachment.attachmentId, `sha256:${sha256File(sourceBrief)}`)
      assert.equal(prompt.resolvedContent[1].attachment.name, 'source-brief.docx')

      for (const def of outputs) {
        const artifact = artifactByName(value, basename(def.rel))
        assert.ok(artifact, `missing artifact ${def.rel}`)
        assertVerifiedFile(artifact, join(workCwd, def.rel))
        assert.equal(artifact.kind, def.kind)
        assert.equal(artifact.scope, 'workspace')
        assert.equal(artifact.workspaceRelativePath, def.rel)
        assert.equal(artifact.declaration, 'presented')
        assert.equal(artifact.correlation.sessionId, sessionId)
        assert.equal(artifact.correlation.requestId, 'dot-natural-send-1')
        assert.equal(artifact.correlation.turn, 1)
        const buffer = readFileSync(join(workCwd, def.rel))
        assert.equal(buffer.length, def.data.length)
        assert.ok(def.check(buffer), `independent format check failed for ${def.rel}`)
      }
      const txtArtifact = artifactByName(value, 'analysis.txt')
      assert.ok(txtArtifact.evidence.some((item) => item.type === 'tool/result'), 'text report should carry tool-output evidence')

      const history = await rawPost(bridge, 'history', { target: sessionId, afterSeq: 0, limit: 50 })
      assert.equal(history.status, 200, history.text)
      const userMessage = history.json.value.messages.find((message) => message.role === 'user')
      assert.ok(userMessage)
      assert.equal(userMessage.attachments.length, 2)
      assert.equal(userMessage.attachments[0].name, 'source-notes.md')
      assert.equal(userMessage.attachments[1].name, 'source-brief.docx')
      const assistantMessage = history.json.value.messages.filter((message) => message.role === 'assistant').at(-1)
      assert.equal(assistantMessage.text, replyText)

      const promptsBeforeReplay = controller.prompts.length
      const replay = await rawPost(bridge, 'send', sendRequest)
      assert.equal(replay.status, 200, replay.text)
      const replayValue = replay.json.value
      assert.equal(replayValue.replay, true)
      assert.equal(replayValue.reply, replyText)
      assert.deepEqual(replayValue.artifacts.map((artifact) => artifact.sha256), value.artifacts.map((artifact) => artifact.sha256))
      assert.equal(controller.prompts.length, promptsBeforeReplay, 'natural replay must not prompt again')

      const workspaces = await rawPost(bridge, 'workspaces', {})
      assert.equal(workspaces.status, 200, workspaces.text)
      const wsRow = workspaces.json.value.workspaces.find((item) => item.workspaceId === createdValue.workspaceId)
      assert.ok(wsRow)
      assert.equal(wsRow.authorized, true)
      assert.ok(wsRow.sessionIds.includes(sessionId))

      const requestStore = readFileSync(join(dataDir, 'requests.json'), 'utf8')
      const createStore = readFileSync(join(dataDir, 'create-requests.json'), 'utf8')
      for (const leaked of ['analysis.txt', 'analysis.pdf', 'chart.png', replyText]) {
        assert.ok(!requestStore.includes(leaked), `request store leaked artifact content: ${leaked}`)
      }
      assert.ok(!createStore.includes('Dot Test Session 20261224'), 'create store leaked session title')

      report.push({
        id: 'natural-task',
        requestId: 'dot-natural-send-1',
        sessionId,
        workspaceId: createdValue.workspaceId,
        cwd: createdValue.cwd,
        status: value.status,
        reply: value.reply,
        artifactStatus: value.artifactStatus,
        artifacts: value.artifacts,
        artifactSummary: value.artifactSummary,
        artifactIssues: value.artifactIssues,
        inputFiles: [
          { name: 'source-notes.md', sha256: sha256File(sourceNotes) },
          { name: 'source-brief.docx', sha256: sha256File(sourceBrief) },
        ],
      })
      nativeReport.push({
        test: 'downstream-natural-task', sessionId, workspaceId: createdValue.workspaceId,
        requestId: 'dot-natural-send-1', inputFileNames: ['source-notes.md', 'source-brief.docx'],
        artifactCount: value.artifacts.length, artifactKinds: value.artifacts.map((item) => item.kind),
        artifactNames: value.artifacts.map((item) => item.name), artifactStatus: value.artifactStatus,
        replyPreserved: value.reply === replyText, replayPromptsAdded: 0,
      })
      return 'native-created workspace + 2 attached docs -> 7 artifacts (TXT/MD/HTML/DOCX/PDF/SVG/PNG) verified; reply links exact'
    })

    console.log('')
    console.log('ARTIFACT SELFTEST PASSED (mock only — NOT live acceptance)')
    console.log(`  tests passed : ${results.length}/${results.length}`)
    console.log(`  plugin       : ${PLUGIN_PATH}`)
    console.log(`  temp root    : ${tmpRoot}`)
    for (const result of results) console.log(`  - ${result.name}${result.detail ? `: ${result.detail}` : ''}`)

    if (REPORT_PATH !== undefined && REPORT_PATH !== '') {
      mkdirSync(dirname(REPORT_PATH), { recursive: true })
      writeFileSync(REPORT_PATH, `${JSON.stringify({ timestamp: new Date().toISOString(), mockOnly: true, results: report, nativeP0: nativeReport }, null, 2)}\n`, 'utf8')
      console.log(`  report       : ${REPORT_PATH}`)
    }
    return 0
  } catch (error) {
    console.error('')
    console.error(`ARTIFACT SELFTEST FAILED${error?.testName ? ` at: ${error.testName}` : ''}`)
    console.error(error?.stack ?? error)
    return 1
  } finally {
    for (const dispose of disposers) {
      try { dispose() } catch { /* ignore */ }
    }
    controller.clearTimers()
    await sleep(100)
    const resolvedRoot = resolve(tmpRoot)
    const resolvedTmp = resolve(tmpdir())
    if (normalizeForCompare(dirname(resolvedRoot)) !== normalizeForCompare(resolvedTmp)
      || !basename(resolvedRoot).startsWith('dsh-artifact-selftest-')) {
      console.error(`REFUSING cleanup: ${resolvedRoot} is not a dsh-artifact-selftest temp dir under ${resolvedTmp}`)
    } else {
      try { rmSync(resolvedRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

const code = await run()
process.exitCode = code
