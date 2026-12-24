#!/usr/bin/env node
/**
 * MIT release hygiene gate (offline; no publish, no network). Scans the explicit release file list for
 * owner-specific paths/IDs, real tokens/secrets, evidence/logs, upstream source, broken Skill references,
 * and placeholder/version drift. Run before publishing; fix every finding.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

// Authoritative MIT release list. Mirrors release/RELEASE-MANIFEST.md. Evidence, release/, stage docs,
// live scripts, and installed runtime files are intentionally excluded. All mock suites (baseline 116 tests,
// 0.7 session-management 16 tests, and 0.8 heartbeat/stop + create-reconciliation tests) plus the isolated installer selftest are
// included so the complete mock regression is reproducible from this list.
export const RELEASE_FILES = [
  'README.md',
  'README.en.md',
  'LICENSE',
  'plugin/dsh-dot-bridge.mjs',
  'client/dot-bridge.mjs',
  'skill/dsh-dot-bridge/SKILL.md',
  'skill/dsh-dot-bridge/references/CLI-PROTOCOL.md',
  'skill/dsh-dot-bridge/references/CONFIG.md',
  'skill/dsh-dot-bridge/references/INSTALL-ENABLE.md',
  'skill/dsh-dot-bridge/references/EXAMPLE-TASKS.md',
  'skill/dsh-dot-bridge/references/RELAY-WAKE.md',
  'skill/dsh-dot-bridge/references/SECURITY.md',
  'skill/dsh-dot-bridge/scripts/dot-http.mjs',
  'scripts/skill-install.mjs',
  'scripts/check-release.mjs',
  'scripts/relay-config-check.mjs',
  'scripts/install.ps1',
  'scripts/rollback.ps1',
  'test/install-selftest.ps1',
  'test/mock-status-server.mjs',
  'test/selftest.mjs',
  'test/artifact-selftest.mjs',
  'test/control-selftest.mjs',
  'test/concurrency-selftest.mjs',
  'test/model-selftest.mjs',
  'test/completion-selftest.mjs',
  'test/skill-selftest.mjs',
  'test/field-regression-selftest.mjs',
  'test/session-management-selftest.mjs',
  'test/heartbeat-recovery-selftest.mjs',
  'test/create-reconciliation-selftest.mjs',
  'test/independent-edges.mjs',
  'test/verify-history-regression.mjs',
  'test/helpers/native-fake.mjs',
  'test/helpers/session-mgmt-fake.mjs',
  'test/helpers/heartbeat-fake.mjs',
  'test/helpers/create-reconcile-fake.mjs',
  'adapters/dot-mcp-relay.example.json',
  'docs/DOT-WAKE-ADAPTER.md',
  'docs/MULTI-HOST-PAIRING.md',
  'docs/FIELD-ACCEPTANCE.md',
  'docs/SESSION-MANAGEMENT.md',
  'docs/HEARTBEAT-AND-RECOVERY.md',
]

const SKILL_REFERENCES = [
  'CLI-PROTOCOL.md', 'CONFIG.md', 'INSTALL-ENABLE.md', 'EXAMPLE-TASKS.md', 'RELAY-WAKE.md', 'SECURITY.md',
]

function sha256(buffer) { return createHash('sha256').update(buffer).digest('hex') }

/**
 * Generic private-identifier scanner. It intentionally uses no real owner ID, session prefix, host name,
 * or private fixture label. Synthetic self-tests below prove it catches constructed instances and does
 * not flag common safe constants. Numeric heuristic: standalone 5-12 digit tokens that are not round
 * configuration numbers (ending in 00), not 65535 (port max), not 00000 (mock message id), and not a
 * YYYYMMDD date are treated as possible personal/account identifiers.
 */
const SCAN_CHECKS = [
  ['OWNER_WINDOWS_PATH', /C:\\Users\\[^\\\s]+/i, 'owner Windows user path must not appear'],
  ['OWNER_UNIX_PATH', /\/Users\/[A-Za-z0-9._-]+\//, 'owner macOS user path must not appear'],
  ['OWNER_HOME_PATH', /\/home\/[A-Za-z0-9._-]+\//, 'user home path must not appear'],
  ['TEMP_RUNTIME_PATH', /AppData\\Local\\Temp\\/i, 'runtime temp path must not appear'],
  ['PRIVATE_SESSION_LITERAL', /\bsession-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, 'literal session UUID must not appear; use synthetic fixtures or runtime IDs'],
  ['TOKEN_LIKE_64HEX', /\b[0-9a-f]{64}\b/i, '64-hex token/hash-like literal must not appear; use placeholders'],
  ['PRIVATE_KEY', /-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key material must not appear'],
  ['CLOUD_ACCESS_KEY', /\bAKIA[0-9A-Z]{16}\b/, 'cloud access key must not appear'],
  ['GITHUB_TOKEN', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, 'GitHub token must not appear'],
  ['API_SECRET', /\bsk-[A-Za-z0-9_-]{20,}\b/, 'API secret-like value must not appear'],
  ['LIVE_TEST_SCRIPT', /scripts[\\/]live-test\.ps1/, 'live test script must not be part of the release'],
  ['EVIDENCE_LOG_REF', /evidence\/[A-Za-z0-9._-]+\.log\b/, 'real evidence log must not be referenced/included'],
]

function scanText(text) {
  const found = []
  for (const [code, pattern, message] of SCAN_CHECKS) {
    if (pattern.test(text)) found.push({ code, message })
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_.-])[0-9]{5,12}(?![A-Za-z0-9_.-])/g)) {
    const value = match[0]
    if (value === '65535' || value === '00000' || /^20\d{6}$/.test(value) || /00$/.test(value)) continue
    const at = found.findIndex((item) => item.code === 'OWNER_NUMERIC_ID')
    if (at < 0) found.push({ code: 'OWNER_NUMERIC_ID', message: 'standalone non-round 5-12 digit numeric identifier must not appear; use synthetic placeholders' })
  }
  return found
}

function scanContent(rel, text, findings) {
  for (const item of scanText(text)) findings.push({ code: item.code, path: rel, message: item.message })
}

/** Synthetic self-tests: constructed private-like values are detected; safe constants are not. */
function scannerSelfTests(findings) {
  const mustDetect = [
    ['OWNER_NUMERIC_ID', `synthetic-owner ${[5, 7, 2, 4, 1].join('')}`],
    ['PRIVATE_SESSION_LITERAL', ['session', 'aaaaaaaa', 'bbbb', 'cccc', 'dddd', 'eeeeeeeeeeee'].join('-')],
    ['OWNER_WINDOWS_PATH', 'C:' + '\\Users\\' + 'example\\project'],
  ]
  for (const [code, text] of mustDetect) {
    if (!scanText(text).some((item) => item.code === code)) {
      findings.push({ code: 'SCANNER_SELF_TEST_MISSED', path: '(scanner-self-test)', message: `generic scanner failed to detect synthetic ${code}` })
    }
  }
  const safe = 'port 65535 mock 00000 date 20261224 timeout 60000 context 200000 path C:\\tmp\\x system C:\\Windows\\System32'
  if (scanText(safe).length > 0) {
    findings.push({ code: 'SCANNER_SELF_TEST_FALSE_POSITIVE', path: '(scanner-self-test)', message: 'generic scanner flagged safe synthetic constants' })
  }
}

function main() {
  const findings = []
  scannerSelfTests(findings)
  const files = []
  for (const rel of RELEASE_FILES) {
    const abs = resolve(ROOT, rel)
    if (!existsSync(abs)) { findings.push({ code: 'MISSING_FILE', path: rel, message: 'listed release file does not exist' }); continue }
    const st = lstatSync(abs)
    if (st.isSymbolicLink() || !st.isFile()) { findings.push({ code: 'UNSAFE_FILE', path: rel, message: 'release files must be regular files (not symlinks/reparse)' }); continue }
    const buffer = readFileSync(abs)
    files.push({ path: rel, bytes: buffer.length, sha256: sha256(buffer) })
    // The scanner's own source necessarily contains the detection patterns; it carries no real values.
    if (rel !== 'scripts/check-release.mjs') scanContent(rel, buffer.toString('utf8'), findings)
    if (rel.startsWith('evidence/') || rel.startsWith('test/') && rel.endsWith('.log')) findings.push({ code: 'EXCLUDED_DIR', path: rel, message: 'evidence/logs must not be in the release list' })
    if (rel === 'PROGRESS.md' || rel === 'HANDOFF.md') findings.push({ code: 'STAGE_DOC_IN_RELEASE', path: rel, message: 'stage handoff/progress docs are intentionally excluded from MIT release' })
  }
  // No release entry may be an evidence/log/handoff/live artifact.
  for (const rel of RELEASE_FILES) {
    if (rel.startsWith('evidence/') || rel.startsWith('release/') || rel === 'PROGRESS.md' || rel === 'HANDOFF.md' || /\.log$/i.test(rel) || /live-test/i.test(rel)) {
      findings.push({ code: 'EXCLUDED_ENTRY', path: rel, message: 'excluded artifact must not be listed in RELEASE_FILES' })
    }
  }
  // Skill integrity: version, references, frontmatter, installer defaults, client command coverage.
  const skillFile = resolve(ROOT, 'skill/dsh-dot-bridge/SKILL.md')
  const skillText = readFileSync(skillFile, 'utf8')
  const nameMatch = skillText.match(/^name:\s*(\S+)/m)
  if (nameMatch === null || nameMatch[1] !== 'dsh-dot-bridge') findings.push({ code: 'SKILL_FRONTMATTER', path: 'skill/dsh-dot-bridge/SKILL.md', message: 'frontmatter name must be dsh-dot-bridge' })
  const versionMatch = skillText.match(/^\s+version:\s*([0-9A-Za-z._+-]+)\s*$/m)
  const skillVersion = versionMatch?.[1] ?? null
  const pluginText = readFileSync(resolve(ROOT, 'plugin/dsh-dot-bridge.mjs'), 'utf8')
  const bridgeVersion = pluginText.match(/const BRIDGE_VERSION = '([^']+)'/)?.[1] ?? null
  if (skillVersion === null || skillVersion !== bridgeVersion) findings.push({ code: 'VERSION_DRIFT', path: 'skill/dsh-dot-bridge/SKILL.md', message: `Skill version ${skillVersion} must match plugin BRIDGE_VERSION ${bridgeVersion}` })
  for (const ref of SKILL_REFERENCES) {
    if (!existsSync(resolve(ROOT, 'skill/dsh-dot-bridge/references', ref))) findings.push({ code: 'SKILL_REF_MISSING', path: 'skill/dsh-dot-bridge/SKILL.md', message: `missing reference ${ref}` })
    if (!RELEASE_FILES.includes(`skill/dsh-dot-bridge/references/${ref}`)) findings.push({ code: 'SKILL_REF_NOT_RELEASED', path: `skill/dsh-dot-bridge/references/${ref}`, message: 'Skill reference is not in RELEASE_FILES' })
  }
  for (const ref of SKILL_REFERENCES) {
    const link = new RegExp(`references/${ref.replace('.', '\\.')}`)
    if (!link.test(skillText)) findings.push({ code: 'SKILL_REF_UNLINKED', path: 'skill/dsh-dot-bridge/SKILL.md', message: `SKILL.md does not link references/${ref}` })
  }
  const clientText = readFileSync(resolve(ROOT, 'client/dot-bridge.mjs'), 'utf8')
  const clientVersion = Number(clientText.match(/const CLIENT_VERSION = (\d+)/)?.[1] ?? NaN)
  const skillCommands = ['discover', 'doctor', 'models', 'create', 'send', 'request', 'session', 'history', 'control', 'control-status', 'queue', 'workspaces', 'dispatch', 'dispatch-status', 'select-model', 'subscribe', 'ack', 'messages', 'messages-ack', 'hosts', 'archive', 'unarchive']
  const protocolText = readFileSync(resolve(ROOT, 'skill/dsh-dot-bridge/references/CLI-PROTOCOL.md'), 'utf8')
  for (const cmd of skillCommands) {
    if (!new RegExp(`(?:^|[\\s\`|])${cmd.replace('-', '\\-')}(?:[\\s\`|]|$)`).test(protocolText)) findings.push({ code: 'CLI_CMD_UNDOCUMENTED', path: 'skill/dsh-dot-bridge/references/CLI-PROTOCOL.md', message: `command ${cmd} is not documented` })
  }
  // Adapter placeholder must stay disabled/placeholder-only.
  const adapter = JSON.parse(readFileSync(resolve(ROOT, 'adapters/dot-mcp-relay.example.json'), 'utf8'))
  if (adapter.enabled !== false) findings.push({ code: 'ADAPTER_ENABLED', path: 'adapters/dot-mcp-relay.example.json', message: 'adapter placeholder must stay enabled:false; no relay forwarder is implemented/deployed' })
  if (!String(adapter.relayBaseUrl).includes('.invalid/')) findings.push({ code: 'ADAPTER_REAL_URL', path: 'adapters/dot-mcp-relay.example.json', message: 'adapter relayBaseUrl must be a .invalid placeholder' })
  for (const key of ['adminToken', 'webhookSecret', 'apiKey', 'password', 'token']) {
    if (Object.prototype.hasOwnProperty.call(adapter, key)) findings.push({ code: 'ADAPTER_SECRET_FIELD', path: 'adapters/dot-mcp-relay.example.json', message: `secret field ${key} must not appear` })
  }
  const manifestVersion = skillVersion
  const summary = {
    ok: findings.length === 0, generatedAt: new Date().toISOString(),
    releaseVersion: bridgeVersion, skillVersion: manifestVersion, clientVersion, filesCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    excluded: ['evidence/', 'release/', 'PROGRESS.md', 'HANDOFF.md', 'scripts/live-test.ps1', 'local profiles/tokens/logs/host registries', 'original user photos', 'relay/upstream source'],
    findings,
    files,
    note: 'Offline hygiene gate only. It does not publish, install, activate, or prove live acceptance. Owner must review remaining placeholders and LICENSE copyright before MIT publication.',
  }
  console.log(JSON.stringify(summary, null, 2))
  process.exitCode = findings.length === 0 ? 0 : 1
}

main()
