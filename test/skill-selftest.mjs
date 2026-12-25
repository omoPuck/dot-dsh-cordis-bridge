#!/usr/bin/env node
/**
 * skill-selftest.mjs — clean synthetic profile Skill lifecycle + installed-client demo + release hygiene.
 * Mock native host only. Installs the Skill into a temporary DSH_HOME and drives the INSTALLED client copy:
 * no live DSH, profile, plugin, real session, credentials, network, relay, or Dot wake is touched.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createNativeFake, makeHost, sleep } from './helpers/native-fake.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')
const PLUGIN_PATH = resolve(ROOT, 'plugin', 'dsh-dot-bridge.mjs')
const CLIENT_PATH = resolve(ROOT, 'client', 'dot-bridge.mjs')
const INSTALLER = resolve(ROOT, 'scripts', 'skill-install.mjs')
const RELEASE_CHECK = resolve(ROOT, 'scripts', 'check-release.mjs')
const RELAY_CHECK = resolve(ROOT, 'test', 'helpers', 'relay-config-check.mjs')
const SKILL_SOURCE = resolve(ROOT, 'skill', 'dsh-dot-bridge')
const REPORT_PATH = process.env.SKILL_EVIDENCE_OUT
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
    verifiedAt: new Date().toISOString(), installer: 'test/skill-selftest.mjs (mock preflight)',
  }
  writeFileSync(join(dataDir, __test.PREFLIGHT_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function runNode(script, args, { env = {}, timeoutMs = 30_000 } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const out = []
    const err = []
    let done = false
    let timer
    const finish = (code, timedOut = false) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')
      let parsed
      try { parsed = JSON.parse(stdout) } catch { parsed = undefined }
      resolvePromise({ code: code ?? 1, stdout, stderr, parsed, timedOut })
    }
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', () => finish(125))
    child.on('exit', (code) => finish(code ?? 1))
    timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } finish(124, true) }, timeoutMs)
  })
}

function runInstaller(args, env) { return runNode(INSTALLER, args, { env }) }
function runClient(clientPath, args, env, timeoutMs = 30_000) { return runNode(clientPath, args, { env, timeoutMs }) }

function walkFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(abs))
    else out.push(abs)
  }
  return out
}

async function run() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-skill-selftest-'))
  const results = []
  const lifecycleHome = join(tmpRoot, 'lifecycle-home')
  mkdirSync(lifecycleHome, { recursive: true })
  const installedClientHashExpected = createHash('sha256').update(readFileSync(CLIENT_PATH)).digest('hex')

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

  try {
    console.log('== companion Skill selftest (clean synthetic profile; mock only) ==')
    console.log('workspace:', tmpRoot)
    console.log('')

    let installedSkillDir
    let skillClient

    await test('Skill lifecycle in clean profile: install -> status/refuse duplicate -> upgrade(new source) -> rollback -> uninstall/backup -> rollback/purge; only skills root touched', async () => {
      const env = { DSH_HOME: lifecycleHome }
      delete env.DSH_DOT_BRIDGE_DIR
      // Clean profile has no .dsh/skills or bridge data.
      assert.deepEqual(readdirSync(lifecycleHome), [], 'clean synthetic profile should start empty')
      const installed = await runInstaller(['install'], env)
      assert.equal(installed.code, 0, installed.stderr || installed.stdout)
      assert.equal(installed.parsed.ok, true)
      assert.equal(installed.parsed.skillName, 'dsh-dot-bridge')
      assert.equal(installed.parsed.version, '0.8.3-staged')
      assert.equal(installed.parsed.clientVersion, 5)
      assert.equal(installed.parsed.replaced, false)
      installedSkillDir = installed.parsed.installedPath
      skillClient = join(installedSkillDir, 'client', 'dot-bridge.mjs')
      assert.equal(resolve(installedSkillDir), resolve(lifecycleHome, 'skills', 'dsh-dot-bridge'))
      assert.ok(existsSync(join(installedSkillDir, 'SKILL.md')))
      assert.ok(existsSync(join(installedSkillDir, 'scripts', 'dot-http.mjs')), 'scripts/dot-http.mjs must be bundled with the Skill')
      for (const ref of ['CLI-PROTOCOL.md', 'CONFIG.md', 'INSTALL-ENABLE.md', 'EXAMPLE-TASKS.md', 'RELAY-WAKE.md', 'SECURITY.md']) {
        assert.ok(existsSync(join(installedSkillDir, 'references', ref)), `references/${ref}`)
      }
      const bundledHash = createHash('sha256').update(readFileSync(skillClient)).digest('hex')
      assert.equal(bundledHash, installedClientHashExpected, 'installed client copy must equal canonical client')
      const manifest = JSON.parse(readFileSync(join(installedSkillDir, '.dsh-dot-bridge-manifest.json'), 'utf8'))
      assert.equal(manifest.skillName, 'dsh-dot-bridge')
      assert.equal(manifest.version, '0.8.3-staged')
      assert.equal(manifest.files.length, 9, 'manifest lists SKILL.md + 6 references + scripts/dot-http.mjs + client = 9 files (manifest itself is not listed)')
      // Second install without replace refuses and leaves install untouched.
      const dup = await runInstaller(['install'], env)
      assert.equal(dup.code, 1, dup.stdout)
      assert.equal(dup.parsed.error.code, 'TARGET_EXISTS')
      const status1 = await runInstaller(['status'], env)
      assert.equal(status1.parsed.installed.version, '0.8.3-staged')
      assert.equal(status1.parsed.availableForRollback, false)
      // Simulated newer release source: copy Skill, bump metadata version; upgrade keeps previous as backup.
      const sourceV2 = join(tmpRoot, 'skill-source-v2')
      cpSync(SKILL_SOURCE, sourceV2, { recursive: true })
      const skillMdPath = join(sourceV2, 'SKILL.md')
      const skillMd = readFileSync(skillMdPath, 'utf8').replace('version: 0.8.3-staged', 'version: 0.8.4-staged')
      writeFileSync(skillMdPath, skillMd, 'utf8')
      const upgraded = await runInstaller(['upgrade', '--source', sourceV2], env)
      assert.equal(upgraded.code, 0, upgraded.stderr || upgraded.stdout)
      assert.equal(upgraded.parsed.version, '0.8.4-staged')
      assert.equal(upgraded.parsed.replaced, true)
      assert.ok(existsSync(upgraded.parsed.backupPath), 'previous install backup should exist')
      assert.equal(JSON.parse(readFileSync(join(installedSkillDir, '.dsh-dot-bridge-manifest.json'), 'utf8')).version, '0.8.4-staged')
      const status2 = await runInstaller(['status'], env)
      assert.equal(status2.parsed.installed.version, '0.8.4-staged')
      assert.equal(status2.parsed.backup.version, '0.8.3-staged')
      assert.equal(status2.parsed.availableForRollback, true)
      // Rollback restores previous install; second rollback has no backup.
      const rolled = await runInstaller(['rollback'], env)
      assert.equal(rolled.code, 0, rolled.stderr || rolled.stdout)
      assert.equal(rolled.parsed.version, '0.8.3-staged')
      assert.equal(JSON.parse(readFileSync(join(installedSkillDir, '.dsh-dot-bridge-manifest.json'), 'utf8')).version, '0.8.3-staged')
      assert.equal(existsSync(join(lifecycleHome, 'skills', '.dsh-dot-bridge.backup')), false)
      const rollbackAgain = await runInstaller(['rollback'], env)
      assert.equal(rollbackAgain.code, 1, rollbackAgain.stdout)
      assert.equal(rollbackAgain.parsed.error.code, 'NO_BACKUP')
      // Upgrade again; default uninstall keeps backup; rollback restores it; purge removes both.
      const upgraded2 = await runInstaller(['upgrade', '--source', sourceV2], env)
      assert.equal(upgraded2.code, 0, upgraded2.stdout)
      assert.equal(JSON.parse(readFileSync(join(installedSkillDir, '.dsh-dot-bridge-manifest.json'), 'utf8')).version, '0.8.4-staged')
      const uninstalled = await runInstaller(['uninstall'], env)
      assert.equal(uninstalled.code, 0, uninstalled.stdout)
      assert.equal(uninstalled.parsed.removed, true)
      assert.equal(uninstalled.parsed.backupKept, true)
      assert.equal(existsSync(installedSkillDir), false)
      const rolled2 = await runInstaller(['rollback'], env)
      assert.equal(rolled2.code, 0, rolled2.stdout)
      assert.equal(rolled2.parsed.version, '0.8.3-staged')
      assert.ok(existsSync(join(installedSkillDir, 'SKILL.md')))
      assert.ok(existsSync(join(installedSkillDir, 'scripts', 'dot-http.mjs')), 'scripts/dot-http.mjs must be bundled with the Skill')
      const uninstalled2 = await runInstaller(['uninstall', '--purge-backup'], env)
      assert.equal(uninstalled2.code, 0, uninstalled2.stdout)
      assert.equal(uninstalled2.parsed.removed, true)
      assert.equal(existsSync(installedSkillDir), false)
      const status3 = await runInstaller(['status'], env)
      assert.equal(status3.parsed.installed, null)
      assert.equal(status3.parsed.backup, null)
      // Uninstall is idempotent when nothing remains.
      const uninstalled3 = await runInstaller(['uninstall'], env)
      assert.equal(uninstalled3.code, 0, uninstalled3.stdout)
      assert.equal(uninstalled3.parsed.removed, false)
      // The clean profile contains only the skills root; no DSH profile/bridge data/plugin was created.
      const topLevel = readdirSync(lifecycleHome).sort()
      assert.deepEqual(topLevel, ['skills'], 'Skill installer must only create the skills root in a clean profile')
      return 'duplicate refused, upgrade and rollback verified, only the skills root created'
    })

    await test('Skill docs integrity and command accuracy: frontmatter, references, real CLI commands, no auto-tool/wake claims, placeholders only', async () => {
      // Reinstall cleanly for the remaining tests/demo.
      const env = { DSH_HOME: lifecycleHome }
      delete env.DSH_DOT_BRIDGE_DIR
      const installed = await runInstaller(['install'], env)
      assert.equal(installed.code, 0, installed.stderr || installed.stdout)
      const skillDir = installed.parsed.installedPath
      skillClient = join(skillDir, 'client', 'dot-bridge.mjs')
      const skillText = readFileSync(join(skillDir, 'SKILL.md'), 'utf8')
      assert.match(skillText, /^---\r?\n/)
      assert.match(skillText, /^name:\s*dsh-dot-bridge\s*$/m)
      assert.match(skillText, /^description:\s*.+/m)
      assert.match(skillText, /^\s+version:\s*0\.8\.3-staged\s*$/m)
      for (const ref of ['CLI-PROTOCOL.md', 'CONFIG.md', 'INSTALL-ENABLE.md', 'EXAMPLE-TASKS.md', 'RELAY-WAKE.md', 'SECURITY.md']) {
        assert.ok(skillText.includes(`references/${ref}`), `SKILL.md must link references/${ref}`)
        assert.ok(existsSync(join(skillDir, 'references', ref)))
      }
      assert.match(skillText, /Dot may need the installed Skill path/i)
      assert.match(skillText, /connected client can read local messages/i)
      assert.match(skillText, /None of these starts an offline client or wakes a phone/i)
      assert.match(skillText, /never.*install|never install/i)
      const help = await runClient(skillClient, ['--help'], env)
      assert.equal(help.code, 0, help.stderr || help.stdout)
      for (const cmd of ['discover', 'models', 'select-model', 'subscribe', 'ack', 'dispatch', 'dispatch-status', 'create', 'send', 'request', 'session', 'control', 'control-status', 'workspaces', 'doctor', 'queue', 'hosts', 'messages', 'messages-ack', 'archive', 'unarchive']) {
        assert.ok(new RegExp(`\\b${cmd.replace('-', '\\-')}\\b`).test(help.stdout), `client --help should list ${cmd}`)
      }
      // No real owner paths/IDs/tokens in the installed Skill bundle.
      // Generic private-data checks only; no real owner numeric ID, machine path, or session prefix is embedded here.
      const forbidden = [/C:\\Users\\[^\\\s]+/i, /\/Users\/[A-Za-z0-9._-]+\//, /\/home\/[A-Za-z0-9._-]+\//, /\bsession-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, /\b[0-9a-f]{64}\b/i]
      for (const file of walkFiles(skillDir)) {
        if (file.endsWith('.dsh-dot-bridge-manifest.json')) continue
        const raw = readFileSync(file, 'utf8')
        for (const pattern of forbidden) assert.equal(pattern.test(raw), false, `${file} must not contain owner-specific/secret-like data (${pattern})`)
      }
      assert.equal(readFileSync(skillClient, 'utf8').includes('CLIENT_VERSION = 5'), true)
      return 'Skill frontmatter/6 references/CLI commands match real client; explicit not-automatic + not-wake claims present; bundle contains placeholders only'
    })

    await test('release hygiene: Skill version==plugin, adapter disabled/placeholder, no owner paths/IDs/logs/evidence in release list; check-release passes', async () => {
      const relay = await runNode(RELAY_CHECK, [], { timeoutMs: 15_000 })
      assert.equal(relay.code, 0, relay.stderr || relay.stdout)
      assert.equal(relay.parsed.ok, true)
      assert.equal(relay.parsed.networkUsed, false)
      assert.equal(relay.parsed.relayClientImplemented, false)
      assert.equal(relay.parsed.deployed, false)
      assert.equal(relay.parsed.enabled, false)
      const adapter = JSON.parse(readFileSync(resolve(ROOT, 'test', 'helpers', 'disabled-relay.json'), 'utf8'))
      assert.equal(adapter.enabled, false)
      assert.ok(adapter.relayBaseUrl.includes('.invalid/'))
      assert.equal(JSON.stringify(adapter).includes('DSH_DOT_RELAY_ADMIN_TOKEN'), true)
      assert.equal(/Authorization:\s*Bearer\s+[0-9a-f]{16,}/i.test(JSON.stringify(adapter)), false)
      const check = await runNode(RELEASE_CHECK, [], { timeoutMs: 20_000 })
      assert.equal(check.code, 0, `${check.stderr || ''}\n${check.stdout}`)
      assert.equal(check.parsed.ok, true, JSON.stringify(check.parsed.findings))
      assert.equal(check.parsed.findings.length, 0)
      assert.ok(check.parsed.filesCount >= 43, `release list has ${check.parsed.filesCount} files; expected all mock suites + independent edges + verify-history regression + installer`)
      assert.equal(check.parsed.releaseVersion, '0.8.3-staged')
      assert.equal(check.parsed.skillVersion, '0.8.3-staged')
      assert.equal(check.parsed.clientVersion, 5)
      const listed = new Set(check.parsed.files.map((f) => f.path))
      const runtime = await runNode(RELEASE_CHECK, ['--runtime'], { timeoutMs: 15_000 })
      assert.equal(runtime.code, 0)
      assert.deepEqual(runtime.parsed.files.map(f => f.path), [...listed].filter(path => !path.startsWith('test/') && path !== 'docs/DEVELOPMENT.md'))
      assert.ok(listed.has('scripts/quick-install.ps1') && listed.has('test/quick-install-selftest.mjs'))
      for (const stem of ['README', 'docs/INSTALL']) {
        const [zh, en] = ['.md','.en.md'].map(suffix => {
          const file = stem + suffix
          assert.ok(listed.has(file))
          const text = readFileSync(resolve(ROOT, file), 'utf8').replaceAll('\r\n','\n')
          if (stem === 'README') {
            assert.match(text.split('\n').slice(0, 12).join('\n'), /Codex[^]*?> .*https:\/\/github\.com\/omoPuck\/dot-dsh-cordis-bridge .*README/)
            assert.ok(text.includes('/releases/download/v0.8.3/dot-dsh-bridge-0.8.3.zip'))
            assert.match(text, /quick-install\.ps1 -Project/)
            assert.match(text, /LOCAL_READY/)
          }
          assert.doesNotMatch(text, /dot-dsh-demo|Bridge check|BRIDGE_OK|FIELD-ACCEPTANCE|DOT-WAKE-ADAPTER/)
          return text
        })
        assert.equal(zh.split('\n').length,en.split('\n').length)
        assert.deepEqual(zh.match(/\x60\x60\x60powershell[^]*?\x60\x60\x60/g),en.match(/\x60\x60\x60powershell[^]*?\x60\x60\x60/g))
      }
      for (const must of ['README.md', 'README.en.md', 'LICENSE', 'plugin/dsh-dot-bridge.mjs', 'client/dot-bridge.mjs', 'skill/dsh-dot-bridge/SKILL.md', 'skill/dsh-dot-bridge/scripts/dot-http.mjs', 'scripts/skill-install.mjs', 'scripts/check-release.mjs', 'test/helpers/disabled-relay.json', 'test/helpers/relay-config-check.mjs', 'docs/MULTI-HOST-PAIRING.md', 'docs/DEVELOPMENT.md', 'docs/SESSION-MANAGEMENT.md', 'docs/HEARTBEAT-AND-RECOVERY.md', 'test/selftest.mjs', 'test/artifact-selftest.mjs', 'test/control-selftest.mjs', 'test/concurrency-selftest.mjs', 'test/model-selftest.mjs', 'test/completion-selftest.mjs', 'test/skill-selftest.mjs', 'test/field-regression-selftest.mjs', 'test/session-management-selftest.mjs', 'test/heartbeat-recovery-selftest.mjs', 'test/create-reconciliation-selftest.mjs', 'test/install-selftest.ps1', 'test/helpers/native-fake.mjs', 'test/helpers/session-mgmt-fake.mjs', 'test/helpers/heartbeat-fake.mjs', 'test/helpers/create-reconcile-fake.mjs', 'test/independent-edges.mjs', 'test/verify-history-regression.mjs']) {
        assert.equal(listed.has(must), true, `release list must include ${must}`)
      }
      for (const rel of listed) {
        assert.equal(rel.startsWith('evidence/'), false)
        assert.equal(rel.startsWith('release/'), false)
        assert.equal(rel === 'PROGRESS.md' || rel === 'HANDOFF.md', false)
        assert.equal(/\.log$/i.test(rel), false)
      }
      return 'Release files, versions and offline fixture verified'
    })

    await test('clean-profile synthetic demo: installed Skill client discover/doctor/models/create(model)/send/request/select-model/subscribe/ack/dispatch on loopback mock; no token printed; no Dot wake claim', async () => {
      const demoHome = join(tmpRoot, 'demo-home')
      const allowedRoot = join(demoHome, 'workspaces')
      mkdirSync(allowedRoot, { recursive: true })
      const dataDir = join(demoHome, 'data', 'dot-dsh-bridge')
      const env = { DSH_HOME: demoHome }
      delete env.DSH_DOT_BRIDGE_DIR
      const installed = await runInstaller(['install'], env)
      assert.equal(installed.code, 0, installed.stderr || installed.stdout)
      const client = join(installed.parsed.installedPath, 'client', 'dot-bridge.mjs')
      const controller = createNativeFake()
      writePreflight(dataDir)
      const hostState = makeHost(controller, { subscription: true })
      const disposers = []
      const originalEffect = hostState.host.effect.bind(hostState.host)
      hostState.host.effect = (fn) => { const d = originalEffect(fn); if (typeof d === 'function') disposers.push(d); return d }
      apply(hostState.ctx, {
        dataDir,
        denySessionIds: [],
        artifactsEnabled: false,
        allowedWorkspaceRoots: [allowedRoot],
        allowedOutputRoots: [],
        allowedInputRoots: [],
        allowWorkspaceCreation: true,
      })
      const endpointFile = join(dataDir, 'endpoint.json')
      const deadline = Date.now() + 5000
      while (!existsSync(endpointFile) && Date.now() < deadline) await sleep(20)
      assert.ok(existsSync(endpointFile), 'mock bridge endpoint should exist')
      const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
      assert.match(token, /^[0-9a-f]{64}$/)
      try {
        // discover (local only) / doctor / models
        const discover = await runClient(client, ['discover'], env)
        assert.equal(discover.code, 0, discover.stderr || discover.stdout)
        assert.equal(discover.parsed.found, true)
        assert.equal(discover.parsed.tokenPresent, true)
        assert.equal(discover.stdout.includes(token), false, 'discover must not print token')
        const doctor = await runClient(client, ['doctor'], env)
        assert.equal(doctor.code, 0, doctor.stderr || doctor.stdout)
        assert.equal(doctor.parsed.completionMode, 'native-session-event-push')
        assert.equal(doctor.parsed.ready.completions, true)
        assert.equal(doctor.parsed.ready.models, true)
        assert.equal(doctor.stdout.includes(token), false)
        const dotHttp = join(installed.parsed.installedPath, 'scripts', 'dot-http.mjs')
        const httpStatus = await runNode(dotHttp, ['status'], { env })
        assert.equal(httpStatus.code, 0, httpStatus.stderr || httpStatus.stdout)
        assert.equal(httpStatus.parsed.ok, true)
        assert.equal(httpStatus.parsed.bridgeVersion, '0.8.3-staged')
        assert.equal(httpStatus.parsed.hostInfo.hostId.startsWith('host-'), true)
        assert.equal(httpStatus.stdout.includes(token), false, 'dot-http must never print token')
        const httpMsgs = await runNode(dotHttp, ['messages', '--body', '{"waitSeconds":0}'], { env })
        assert.equal(httpMsgs.code, 0, httpMsgs.stderr || httpMsgs.stdout)
        assert.equal(httpMsgs.parsed.protocol, 1)
        assert.equal(httpMsgs.stdout.includes(token), false, 'dot-http messages must never print token')
        const models = await runClient(client, ['models'], env)
        assert.equal(models.code, 0, models.stderr || models.stdout)
        assert.equal(models.parsed.catalog.providers.length, 2)
        assert.equal(models.parsed.defaultSource, 'native')
        assert.deepEqual(models.parsed.nativeDefault, { provider: 'mock-alpha', model: 'alpha-default', reasoningEffort: 'high' })
        assert.equal(models.stdout.includes(token), false)
        // create a session with an explicit model, send async, request readback, completion subscribe + ack.
        const cwdA = join(allowedRoot, 'demo-a')
        mkdirSync(cwdA, { recursive: true })
        const create = await runClient(client, ['create', '--request-id', 'skill-demo-create-0001', '--cwd', realpathSync(cwdA), '--session-title', 'Skill Demo A', '--model-provider', 'mock-beta', '--model', 'beta-pro', '--model-reasoning-effort', 'max'], env)
        assert.equal(create.code, 0, create.stderr || create.stdout)
        assert.equal(create.parsed.model.defaultSource, 'task')
        assert.equal(create.parsed.model.resolved.model, 'beta-pro')
        assert.equal(create.parsed.model.resolved.reasoningEffort, 'max')
        assert.equal(create.parsed.model.matched, true)
        assert.equal(create.stdout.includes(token), false)
        const sidA = create.parsed.sessionId
        const send = await runClient(client, ['send', '--request-id', 'skill-demo-send-0001', '--id', sidA, '--text', 'Synthetic demo task for Skill A', '--wait', '0'], env)
        assert.equal(send.code, 0, send.stderr || send.stdout)
        assert.equal(send.parsed.status, 'accepted')
        assert.equal(send.stdout.includes(token), false)
        // Completion event is pushed at native turn/end. A wait=0 task's stored reply/state is finalized by
        // replaying the same send with wait>0 (same requestId, same payload) — request alone does not advance it.
        let sub
        const subDeadline = Date.now() + 5000
        while (Date.now() < subDeadline) {
          sub = await runClient(client, ['subscribe', '--request-id', 'skill-demo-send-0001', '--wait', '0'], env)
          if (sub.code === 0 && sub.parsed.events.length === 1) break
          await sleep(25)
        }
        assert.equal(sub.parsed.events.length, 1)
        assert.equal(sub.parsed.events[0].status, 'completed')
        assert.equal(sub.parsed.events[0].requestId, 'skill-demo-send-0001')
        assert.equal(sub.stdout.includes(token), false)
        const finalize = await runClient(client, ['send', '--request-id', 'skill-demo-send-0001', '--id', sidA, '--text', 'Synthetic demo task for Skill A', '--wait', '10'], env)
        assert.equal(finalize.code, 0, finalize.stderr || finalize.stdout)
        assert.equal(finalize.parsed.status, 'completed')
        assert.equal(finalize.parsed.replay, true)
        const req = await runClient(client, ['request', '--request-id', 'skill-demo-send-0001'], env)
        assert.equal(req.code, 0, req.stderr || req.stdout)
        assert.equal(req.parsed.state, 'completed')
        assert.equal(req.parsed.model.native.actual.model, 'beta-pro')
        assert.equal(req.parsed.model.native.actual.reasoningEffort, 'max')
        const ack = await runClient(client, ['ack', '--event-id', sub.parsed.events[0].eventId], env)
        assert.equal(ack.code, 0, ack.stderr || ack.stdout)
        assert.equal(ack.parsed.ackedCount, 1)
        const subAcked = await runClient(client, ['subscribe', '--request-id', 'skill-demo-send-0001', '--wait', '0'], env)
        assert.equal(subAcked.parsed.events.length, 0, 'acked completion must be hidden from default replay')
        // dispatch two new sessions (different models) and one existing target; async receipts, then completion events.
        const cwdB = join(allowedRoot, 'demo-b')
        const cwdC = join(allowedRoot, 'demo-c')
        mkdirSync(cwdB, { recursive: true })
        mkdirSync(cwdC, { recursive: true })
        const dispatchFile = join(demoHome, 'skill-demo-dispatch.json')
        writeFileSync(dispatchFile, JSON.stringify({
          tasks: [
            { requestId: 'skill-demo-task-b-0001', cwd: realpathSync(cwdB), sessionTitle: 'Skill Demo B', text: 'Synthetic demo task B', model: { provider: 'mock-alpha', model: 'alpha-fast' } },
            { requestId: 'skill-demo-task-c-0001', cwd: realpathSync(cwdC), sessionTitle: 'Skill Demo C', text: 'Synthetic demo task C', model: { provider: 'mock-beta', model: 'beta-pro' } },
            { requestId: 'skill-demo-task-a2-0001', target: sidA, text: 'Synthetic follow-up on existing Skill Demo A' },
          ],
        }), 'utf8')
        const dispatch = await runClient(client, ['dispatch', '--request-file', dispatchFile], env)
        assert.equal(dispatch.code, 0, dispatch.stderr || dispatch.stdout)
        assert.equal(dispatch.parsed.okCount, 3)
        assert.equal(dispatch.parsed.errorCount, 0)
        const taskB = dispatch.parsed.tasks.find((t) => t.requestId === 'skill-demo-task-b-0001')
        const taskC = dispatch.parsed.tasks.find((t) => t.requestId === 'skill-demo-task-c-0001')
        const taskA2 = dispatch.parsed.tasks.find((t) => t.requestId === 'skill-demo-task-a2-0001')
        assert.equal(taskB.model.resolved.model, 'alpha-fast')
        assert.equal(taskC.model.resolved.model, 'beta-pro')
        assert.equal(taskA2.sessionId, sidA)
        assert.equal(dispatch.stdout.includes(token), false)
        // Finalize each async dispatch task with a same-ID, same-payload send replay wait>0, which joins
        // the existing request and materializes reply/artifacts/request state (existing A2 keeps beta-pro/max).
        for (const [task, text] of [[taskB, 'Synthetic demo task B'], [taskC, 'Synthetic demo task C'], [taskA2, 'Synthetic follow-up on existing Skill Demo A']]) {
          const finalized = await runClient(client, ['send', '--request-id', task.requestId, '--id', task.sessionId, '--text', text, '--wait', '10'], env)
          assert.equal(finalized.code, 0, finalized.stderr || finalized.stdout)
          assert.equal(finalized.parsed.status, 'completed')
        }
        const reqB = await runClient(client, ['request', '--request-id', 'skill-demo-task-b-0001'], env)
        const reqC = await runClient(client, ['request', '--request-id', 'skill-demo-task-c-0001'], env)
        const reqA2 = await runClient(client, ['request', '--request-id', 'skill-demo-task-a2-0001'], env)
        assert.equal(reqB.parsed.model.native.actual.model, 'alpha-fast')
        assert.equal(reqC.parsed.model.native.actual.model, 'beta-pro')
        assert.equal(reqA2.parsed.model.native.actual.model, 'beta-pro', 'existing session keeps its model on dispatch')
        // Subscribe for dispatch completions (all unacked), then select-model on existing A with expected guard.
        const dispatchEvents = await runClient(client, ['subscribe', '--session-id', sidA, '--wait', '0'], env)
        assert.equal(dispatchEvents.code, 0, dispatchEvents.stderr || dispatchEvents.stdout)
        assert.ok(dispatchEvents.parsed.events.some((e) => e.requestId === 'skill-demo-task-a2-0001'))
        const select = await runClient(client, ['select-model', '--request-id', 'skill-demo-switch-0001', '--id', sidA, '--model-provider', 'mock-alpha', '--model', 'alpha-default', '--model-reasoning-effort', 'high', '--expected-provider', 'mock-beta', '--expected-model', 'beta-pro', '--expected-reasoning-effort', 'max'], env)
        assert.equal(select.code, 0, select.stderr || select.stdout)
        assert.equal(select.parsed.matched, true)
        assert.equal(select.parsed.defaultSource, 'explicit')
        assert.equal(select.parsed.native.effectiveNext.model, 'alpha-default')
        assert.equal(select.stdout.includes(token), false)
        // Native default unchanged despite session switches.
        assert.equal(controller.catalog.default.model, 'alpha-default')
        assert.equal(controller.catalog.default.provider, 'mock-alpha')
        assert.equal(controller.catalog.default.reasoningEffort, 'high')
        const finalDoctor = await runClient(client, ['doctor'], env)
        assert.equal(finalDoctor.parsed.stores.modelRequestCount >= 1, true, 'explicit select-model operation should be recorded in model-requests.json')
        assert.equal(finalDoctor.parsed.completionOutboxUnacked >= 1, true)
        assert.equal(finalDoctor.stdout.includes(token), false)
        return 'clean demo: discover/doctor/models -> create(beta-pro/max) -> send/request/readback -> subscribe+ack -> dispatch(2 models + existing target) -> events -> select-model guarded; native default unchanged; token never printed'
      } finally {
        for (const d of disposers.splice(0).reverse()) { try { d() } catch { /* ignore */ } }
        for (const d of hostState.dispatchers.splice(0)) { try { d() } catch { /* ignore */ } }
      }
    })

    if (REPORT_PATH) {
      try {
        mkdirSync(resolve(REPORT_PATH, '..'), { recursive: true })
        writeFileSync(REPORT_PATH, `${JSON.stringify({
          schema: 1, generatedAt: new Date().toISOString(),
          evidence: 'mock-only clean synthetic-profile Skill lifecycle + installed-client protocol demo + offline release hygiene; NOT live acceptance or Dot wake',
          mockOnly: true, liveHostTouched: false, liveDotWakeExecuted: false, skillAutoToolClaimed: false,
          plugin: { path: 'plugin/dsh-dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(PLUGIN_PATH)).digest('hex') },
          client: { path: 'client/dot-bridge.mjs', sha256: createHash('sha256').update(readFileSync(CLIENT_PATH)).digest('hex') },
          testFile: { path: 'test/skill-selftest.mjs', sha256: createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex') },
          testsPassed: results.length, results,
        }, null, 2)}\n`, 'utf8')
      } catch (error) { console.error(`warning: could not write SKILL_EVIDENCE_OUT: ${error?.message ?? error}`) }
    }

    return `${results.length} Skill/clean-profile/release-hygiene tests passed; no live DSH/Dot/relay touched`
  } finally {
    const resolvedRoot = resolve(tmpRoot)
    const resolvedTmp = resolve(tmpdir())
    const parent = resolve(resolvedRoot, '..')
    if (parent === resolvedTmp && resolvedRoot.split(/[\\/]/).at(-1).startsWith('dsh-skill-selftest-')) {
      try { rmSync(resolvedRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

run().then((summary) => {
  console.log('')
  console.log(`SKILL SELFTEST PASSED (clean synthetic profile; mock only): ${summary}`)
  process.exit(0)
}).catch((error) => {
  console.error('')
  console.error(`SKILL SELFTEST FAILED${error?.testName ? ` [${error.testName}]` : ''}: ${error?.stack ?? error}`)
  process.exit(1)
})
