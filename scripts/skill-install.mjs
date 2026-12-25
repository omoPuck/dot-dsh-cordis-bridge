#!/usr/bin/env node
/**
 * Portable companion Skill installer (zero dependencies, no network, no live DSH/plugin changes).
 * Subcommands: ensure | install | upgrade | rollback | uninstall | status
 * Target: <skill-root>/dsh-dot-bridge (default skill-root: $DSH_HOME/skills or ~/.dsh/skills).
 * Copies SKILL.md + references/ + client/dot-bridge.mjs, writes a manifest, and keeps one previous
 * install at <skill-root>/.dsh-dot-bridge.backup for rollback.
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SKILL_NAME = 'dsh-dot-bridge'
const MANIFEST_FILE = '.dsh-dot-bridge-manifest.json'
const DEFAULT_SOURCE = resolve(HERE, '..', 'skill', SKILL_NAME)
const DEFAULT_CLIENT = resolve(HERE, '..', 'client', 'dot-bridge.mjs')
const COMMANDS = new Set(['install', 'ensure', 'upgrade', 'rollback', 'uninstall', 'status'])
const FLAG_VALUES = new Set(['skill-root', 'source', 'client'])
const FLAG_BOOLEANS = new Set(['replace', 'purge-backup', 'help'])

class InstallerError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details }
}

function parseArgs(argv) {
  const command = argv[0]
  const flags = {}
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new InstallerError('BAD_USAGE', `unexpected argument: ${arg}`)
    const eq = arg.indexOf('=')
    const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2)
    if (FLAG_BOOLEANS.has(key)) {
      if (eq > 2) throw new InstallerError('BAD_USAGE', `--${key} does not take a value`)
      flags[key] = true
      continue
    }
    if (!FLAG_VALUES.has(key)) throw new InstallerError('BAD_USAGE', `unknown option: --${key}`)
    const value = eq > 2 ? arg.slice(eq + 1) : argv[++i]
    if (typeof value !== 'string' || value === '') throw new InstallerError('BAD_USAGE', `--${key} requires a value`)
    flags[key] = value
  }
  return { command, flags }
}

function sha256File(file) { return createHash('sha256').update(readFileSync(file)).digest('hex') }
function sha256Text(text) { return createHash('sha256').update(text, 'utf8').digest('hex') }
function normalizeForCompare(p) {
  const normalized = resolve(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function parseSkillMeta(skillFile) {
  const raw = readFileSync(skillFile, 'utf8')
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (match === null) throw new InstallerError('SKILL_INVALID', 'SKILL.md is missing YAML frontmatter')
  const lines = match[1].split(/\r?\n/)
  let name = null
  let description = null
  let version = null
  let inMetadata = false
  for (const line of lines) {
    if (/^name:\s*/.test(line)) name = line.replace(/^name:\s*/, '').trim().replace(/^["']|["']$/g, '')
    else if (/^description:\s*/.test(line)) description = line.replace(/^description:\s*/, '').trim()
    else if (/^metadata:\s*$/.test(line)) inMetadata = true
    else if (/^\S/.test(line)) inMetadata = false
    else if (inMetadata) {
      const versionMatch = line.match(/^\s+version:\s*(.+?)\s*$/)
      if (versionMatch !== null) version = versionMatch[1].replace(/^["']|["']$/g, '')
    }
  }
  if (name !== SKILL_NAME) throw new InstallerError('SKILL_INVALID', `SKILL.md name must be ${SKILL_NAME}`, { name })
  if (typeof description !== 'string' || description === '') throw new InstallerError('SKILL_INVALID', 'SKILL.md description is required')
  if (typeof version !== 'string' || !/^[0-9A-Za-z._+-]{1,40}$/.test(version)) throw new InstallerError('SKILL_INVALID', 'SKILL.md metadata.version is missing or invalid')
  return { name, version, description }
}

function readClientVersion(clientFile) {
  const raw = readFileSync(clientFile, 'utf8')
  if (!/^#!\/usr\/bin\/env node/.test(raw)) throw new InstallerError('CLIENT_INVALID', 'client file does not look like the dot-bridge Node CLI')
  if (!raw.includes('dsh-dot-bridge')) throw new InstallerError('CLIENT_INVALID', 'client file does not reference dsh-dot-bridge')
  const match = raw.match(/const CLIENT_VERSION = (\d+)/)
  if (match === null) throw new InstallerError('CLIENT_INVALID', 'client CLIENT_VERSION not found')
  return Number(match[1])
}

function assertRealDirectory(path, { allowMissing = false, label = 'directory' } = {}) {
  if (!existsSync(path)) {
    if (allowMissing) return false
    throw new InstallerError('NOT_FOUND', `${label} not found: ${path}`)
  }
  const st = lstatSync(path)
  if (st.isSymbolicLink() || !st.isDirectory()) throw new InstallerError('UNSAFE_PATH', `${label} must be a real directory (not a symlink/reparse point)`, { path })
  const real = realpathSync(path)
  if (!samePath(real, path)) throw new InstallerError('UNSAFE_PATH', `${label} resolves through a symlink/reparse point`, { path })
  return true
}

function samePath(a, b) { return normalizeForCompare(a) === normalizeForCompare(b) }
function isInside(parent, child) {
  const p = normalizeForCompare(parent)
  const c = normalizeForCompare(child)
  return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`)
}

function defaultSkillRoot() {
  const envHome = process.env.DSH_HOME
  const dshHome = typeof envHome === 'string' && envHome.trim() !== '' ? envHome.trim() : join(homedir(), '.dsh')
  return join(resolve(dshHome), 'skills')
}

function resolvePaths(flags) {
  const skillRoot = resolve(typeof flags['skill-root'] === 'string' ? flags['skill-root'] : defaultSkillRoot())
  const target = join(skillRoot, SKILL_NAME)
  const backup = join(skillRoot, `.${SKILL_NAME}.backup`)
  return { skillRoot, target, backup }
}

function ensureSkillRoot(skillRoot) {
  if (existsSync(skillRoot)) {
    assertRealDirectory(skillRoot, { label: 'skill root' })
  } else {
    mkdirSync(skillRoot, { recursive: true })
    const st = lstatSync(skillRoot)
    if (st.isSymbolicLink() || !st.isDirectory()) throw new InstallerError('UNSAFE_PATH', 'skill root must be a real directory')
  }
  const real = realpathSync(skillRoot)
  if (!isInside(real, resolve(skillRoot))) throw new InstallerError('UNSAFE_PATH', 'skill root escapes its parent through a link')
  return real
}

function listRegularFiles(root) {
  const files = []
  function walk(dir, rel) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) throw new InstallerError('UNSAFE_PATH', `source contains a symlink/reparse entry: ${relPath}`)
      if (st.isDirectory()) walk(abs, relPath)
      else if (st.isFile()) files.push(relPath)
      else throw new InstallerError('UNSAFE_PATH', `source contains a non-regular entry: ${relPath}`)
    }
  }
  walk(root, '')
  return files.sort()
}

function manifestPath(dir) { return join(dir, MANIFEST_FILE) }

function readManifest(dir, { required = true } = {}) {
  const file = manifestPath(dir)
  if (!existsSync(file)) {
    if (required) throw new InstallerError('NOT_MANAGED', `no ${MANIFEST_FILE} in ${dir}; refusing to treat it as an installed Skill`, { dir })
    return null
  }
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch (error) { throw new InstallerError('MANIFEST_INVALID', `invalid manifest: ${error?.message ?? error}`) }
  if (parsed === null || typeof parsed !== 'object' || parsed.schema !== 1 || parsed.skillName !== SKILL_NAME
    || typeof parsed.version !== 'string' || !Array.isArray(parsed.files)) {
    throw new InstallerError('MANIFEST_INVALID', 'manifest schema/name/version is invalid')
  }
  for (const entry of parsed.files) {
    if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string') {
      throw new InstallerError('MANIFEST_INVALID', 'manifest file entry is invalid')
    }
    if (entry.path.includes('..') || entry.path.startsWith('/') || /^[A-Za-z]:/.test(entry.path) || entry.path.includes('\\')) {
      throw new InstallerError('MANIFEST_INVALID', 'manifest file path is unsafe')
    }
    const abs = resolve(dir, entry.path)
    if (!isInside(dir, abs)) throw new InstallerError('MANIFEST_INVALID', 'manifest file path escapes the install directory')
  }
  return parsed
}

function verifyInstall(dir) {
  assertRealDirectory(dir, { label: 'installed Skill' })
  const manifest = readManifest(dir, { required: true })
  if (manifest.files.length === 0) throw new InstallerError('MANIFEST_INVALID', 'manifest has no files')
  for (const entry of manifest.files) {
    const abs = resolve(dir, entry.path)
    const st = lstatSync(abs)
    if (st.isSymbolicLink() || !st.isFile()) throw new InstallerError('MANIFEST_INVALID', `installed file is not a regular file: ${entry.path}`)
    if (sha256File(abs) !== entry.sha256) throw new InstallerError('MANIFEST_MISMATCH', `installed file hash mismatch: ${entry.path}`)
  }
  const meta = parseSkillMeta(join(dir, 'SKILL.md'))
  if (meta.name !== manifest.skillName || meta.version !== manifest.version) throw new InstallerError('MANIFEST_MISMATCH', 'manifest version does not match SKILL.md')
  return { manifest, meta }
}

function removeManagedDir(root, dir, { mustBeManaged = true } = {}) {
  if (!existsSync(dir)) return false
  assertRealDirectory(dir, { label: 'managed directory' })
  if (!isInside(root, dir)) throw new InstallerError('UNSAFE_PATH', 'refusing to remove a directory outside the skill root')
  if (basename(dir) === '' || basename(dir) === '.' || basename(dir) === '..') throw new InstallerError('UNSAFE_PATH', 'refusing to remove an unsafe path')
  if (mustBeManaged) readManifest(dir, { required: true })
  rmSync(dir, { recursive: true, force: true })
  return true
}

function stageInstall({ flags, paths, versionOverride = null }) {
  const source = resolve(typeof flags.source === 'string' ? flags.source : DEFAULT_SOURCE)
  const client = resolve(typeof flags.client === 'string' ? flags.client : DEFAULT_CLIENT)
  assertRealDirectory(source, { label: 'Skill source' })
  if (!existsSync(join(source, 'SKILL.md'))) throw new InstallerError('SKILL_INVALID', 'Skill source is missing SKILL.md')
  const clientStat = lstatSync(client)
  if (clientStat.isSymbolicLink() || !clientStat.isFile()) throw new InstallerError('UNSAFE_PATH', 'client must be a regular file (not a symlink/reparse point)')
  const meta = parseSkillMeta(join(source, 'SKILL.md'))
  const clientVersion = readClientVersion(client)
  if (versionOverride !== null && meta.version !== versionOverride) throw new InstallerError('SOURCE_CHANGED', 'source version changed during operation')
  const root = ensureSkillRoot(paths.skillRoot)
  const stage = join(root, `.${SKILL_NAME}.stage-${process.pid}-${Date.now().toString(36)}`)
  try {
    mkdirSync(stage, { recursive: false })
    const files = []
    for (const rel of listRegularFiles(source)) {
      if (rel === MANIFEST_FILE) continue
      const dest = join(stage, rel)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(join(source, rel), dest)
      files.push({ path: rel, sha256: sha256File(dest), bytes: lstatSync(dest).size })
    }
    const clientDest = join(stage, 'client', 'dot-bridge.mjs')
    mkdirSync(dirname(clientDest), { recursive: true })
    copyFileSync(client, clientDest)
    files.push({ path: 'client/dot-bridge.mjs', sha256: sha256File(clientDest), bytes: lstatSync(clientDest).size })
    files.sort((a, b) => a.path.localeCompare(b.path))
    if (!files.some((f) => f.path === 'SKILL.md')) throw new InstallerError('SKILL_INVALID', 'SKILL.md was not copied')
    const manifest = {
      schema: 1, skillName: SKILL_NAME, version: meta.version, clientVersion,
      installedAt: new Date().toISOString(), generator: 'scripts/skill-install.mjs',
      files,
      notes: 'Local Skill bundle only; installing this does not install/activate the bridge plugin or prove Dot auto-discovery.',
    }
    writeFileSync(manifestPath(stage), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    verifyInstall(stage)
    return { stage, manifest, meta, clientVersion, source, client }
  } catch (error) {
    try { rmSync(stage, { recursive: true, force: true }) } catch { /* ignore */ }
    throw error
  }
}

function commandInstallOrUpgrade(command, flags, paths) {
  const isUpgrade = command === 'upgrade'
  const targetExists = existsSync(paths.target)
  if (targetExists) {
    assertRealDirectory(paths.target, { label: 'existing Skill install' })
    if (command === 'ensure') {
      const { manifest } = verifyInstall(paths.target)
      const files = listRegularFiles(DEFAULT_SOURCE).filter(rel => rel !== MANIFEST_FILE)
      const expected = [...files, 'client/dot-bridge.mjs'].sort()
      const installed = listRegularFiles(paths.target).filter(rel => rel !== MANIFEST_FILE)
      const hashes = new Map(manifest.files.map(f => [f.path, f.sha256]))
      if (JSON.stringify(installed) !== JSON.stringify(expected) || expected.length !== manifest.files.length
          || expected.some(rel => hashes.get(rel) !== sha256File(rel === 'client/dot-bridge.mjs' ? DEFAULT_CLIENT : join(DEFAULT_SOURCE, rel)))) {
        throw new InstallerError('TARGET_DIFFERS', 'existing Skill differs from this package. Review the upgrade separately.')
      }
      return { ok: true, command, changed: false, version: manifest.version }
    }
    if (!isUpgrade && flags.replace !== true) {
      throw new InstallerError('TARGET_EXISTS', 'a Skill install already exists; use "upgrade" (or install --replace) to replace it', { target: paths.target })
    }
    readManifest(paths.target, { required: true })
  }
  const built = stageInstall({ flags, paths })
  let replaced = false
  let backupMade = false
  try {
    if (targetExists) {
      if (existsSync(paths.backup)) removeManagedDir(paths.skillRoot, paths.backup, { mustBeManaged: true })
      renameSync(paths.target, paths.backup)
      backupMade = true
    }
    renameSync(built.stage, paths.target)
    replaced = targetExists
  } catch (error) {
    // A failed rename may mean a concurrent install now owns the target.
    try {
      if (backupMade && !existsSync(paths.target) && existsSync(paths.backup)) renameSync(paths.backup, paths.target)
    } catch { /* ignore restore failure; report original error */ }
    try { if (existsSync(built.stage)) rmSync(built.stage, { recursive: true, force: true }) } catch { /* ignore */ }
    throw error
  }
  if (command === 'ensure') return { ok: true, command, changed: true, version: built.manifest.version }
  const verified = verifyInstall(paths.target)
  return {
    ok: true, command, skillName: SKILL_NAME, version: verified.manifest.version, clientVersion: verified.manifest.clientVersion,
    skillRoot: paths.skillRoot, installedPath: paths.target, replaced,
    backupPath: backupMade ? paths.backup : (isUpgrade && existsSync(paths.backup) ? paths.backup : null),
    files: verified.manifest.files.map((f) => f.path),
    nextSteps: ['read references/INSTALL-ENABLE.md for manual discovery and optional diagnostics'],
  }
}

function commandRollback(flags, paths) {
  ensureSkillRoot(paths.skillRoot)
  if (!existsSync(paths.backup)) throw new InstallerError('NO_BACKUP', 'no previous Skill install is available for rollback', { backup: paths.backup })
  verifyInstall(paths.backup)
  if (existsSync(paths.target)) {
    verifyInstall(paths.target)
    removeManagedDir(paths.skillRoot, paths.target, { mustBeManaged: true })
  }
  renameSync(paths.backup, paths.target)
  const verified = verifyInstall(paths.target)
  return {
    ok: true, command: 'rollback', skillName: SKILL_NAME, version: verified.manifest.version,
    restoredPath: paths.target, backupRemaining: false, files: verified.manifest.files.map((f) => f.path),
  }
}

function commandUninstall(flags, paths) {
  ensureSkillRoot(paths.skillRoot)
  let removed = false
  if (existsSync(paths.target)) {
    assertRealDirectory(paths.target, { label: 'installed Skill' })
    readManifest(paths.target, { required: true })
    removeManagedDir(paths.skillRoot, paths.target, { mustBeManaged: true })
    removed = true
  }
  let backupRemoved = false
  let backupKept = false
  if (existsSync(paths.backup)) {
    if (flags['purge-backup'] === true) {
      removeManagedDir(paths.skillRoot, paths.backup, { mustBeManaged: true })
      backupRemoved = true
    } else {
      backupKept = true
    }
  }
  return { ok: true, command: 'uninstall', removed, backupRemoved, backupKept, skillRoot: paths.skillRoot, installedPath: paths.target, backupPath: backupKept ? paths.backup : null }
}

function commandStatus(flags, paths) {
  let installed = null
  let backup = null
  if (existsSync(paths.target)) {
    try {
      const verified = verifyInstall(paths.target)
      installed = { path: paths.target, version: verified.manifest.version, clientVersion: verified.manifest.clientVersion, installedAt: verified.manifest.installedAt, files: verified.manifest.files.map((f) => f.path) }
    } catch (error) {
      installed = { path: paths.target, errorCode: error?.code ?? 'INVALID_INSTALL', errorMessage: error?.message ?? String(error) }
    }
  }
  if (existsSync(paths.backup)) {
    try {
      const verified = verifyInstall(paths.backup)
      backup = { path: paths.backup, version: verified.manifest.version, installedAt: verified.manifest.installedAt }
    } catch (error) {
      backup = { path: paths.backup, errorCode: error?.code ?? 'INVALID_BACKUP', errorMessage: error?.message ?? String(error) }
    }
  }
  return { ok: true, command: 'status', skillName: SKILL_NAME, skillRoot: paths.skillRoot, installed, backup, availableForRollback: backup !== null && backup.errorCode === undefined }
}

function help() {
  return [
    'Portable Skill installer (no network, no DSH/plugin config changes)',
    '',
    'Usage: node scripts/skill-install.mjs <install|ensure|upgrade|rollback|uninstall|status> [options]',
    '',
    'Options:',
    '  --skill-root <dir>   Skill root (default: $DSH_HOME/skills, fallback ~/.dsh/skills)',
    '  --source <dir>       Skill source dir (default: <release>/skill/dsh-dot-bridge)',
    '  --client <file>      client/dot-bridge.mjs to bundle (default: <release>/client/dot-bridge.mjs)',
    '  --replace            install: allow replacing an existing managed install (backup kept)',
    '  --purge-backup       uninstall: also remove the rollback backup',
    '  --help',
    '',
    'Output is one JSON object. Exit 0 ok; 1 usage/path/validation error.',
  ].join('\n')
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2))
  if (flags.help === true || command === '--help' || command === 'help' || command === undefined) {
    console.log(help())
    return 0
  }
  if (!COMMANDS.has(command)) throw new InstallerError('BAD_USAGE', `unknown command: ${command} (try --help)`)
  const paths = resolvePaths(flags)
  let value
  if (command === 'install' || command === 'upgrade' || command === 'ensure') value = commandInstallOrUpgrade(command, flags, paths)
  else if (command === 'rollback') value = commandRollback(flags, paths)
  else if (command === 'uninstall') value = commandUninstall(flags, paths)
  else value = commandStatus(flags, paths)
  console.log(JSON.stringify(value, null, 2))
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  const command = process.argv[2] ?? '(none)'
  const out = {
    ok: false,
    command,
    error: {
      code: error instanceof InstallerError ? error.code : 'UNEXPECTED',
      message: error?.message ?? String(error),
      ...(error instanceof InstallerError && error.details !== undefined ? { details: error.details } : {}),
    },
  }
  console.log(JSON.stringify(out, null, 2))
  process.exitCode = 1
}
