// Windows integration test. Only the child process sees the isolated desktop profile.
// --official <directory> uses already installed 0.3.0-rc.2 packages. There is no network setup.
// --real-discovery reads the running Desktop executable's metadata, never its configuration.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createNativeFake, makeHost, sleep } from './helpers/native-fake.mjs'

const run = promisify(execFile)
const root = mkdtempSync(join(tmpdir(), 'bridge-quick-'))
const arg = flag => process.argv.includes(flag) ? resolve(process.argv[process.argv.indexOf(flag) + 1]) : null
const repo = arg('--package') ?? fileURLToPath(new URL('../', import.meta.url))
const project = join(root, "project's files")
const home = join(root, 'isolated')
const profile = join(home, 'profiles', 'desktop')
const patch = join(profile, 'cordis.patch.yml')
const plugin = join(profile, 'plugins', 'dsh-dot-bridge', 'index.mjs')
const skill = join(home, 'skills', 'dsh-dot-bridge')
const client = join(skill, 'client', 'dot-bridge.mjs')
const data = join(home, 'data', 'dot-dsh-bridge')
const endpoint = join(data, 'endpoint.json')
const initial = '# unrelated profile entry\r\n- id: other\r\n'
const env = { ...process.env, DSH_HOME: home, USERPROFILE: root, DSH_DOT_BRIDGE_DIR: '', DSH_DOT_HOSTS_FILE: '',
  NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.invalid', HTTPS_PROXY: 'http://proxy.invalid', NO_PROXY: '' }
const text = path => readFileSync(path, 'utf8')
const times = {}
const official = arg('--official')
const real = process.argv.includes('--real-discovery')
const fixture = join(root, 'DeepSeek Harness.exe')
// Only the desktop file and process discovery are substituted. The filesystem, ACL, Node,
// bundled Skill, HTTP client and script entry run unmodified under the temporary home.
const bootstrap = String.raw`
function Get-Process { [pscustomobject]@{ SessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId; Path = $env:TEST_EXE } }
function Get-Item {
  if ($args[0] -eq '-LiteralPath' -and $args[1] -eq $env:TEST_EXE) {
    return [pscustomobject]@{ FullName=$env:TEST_EXE; DirectoryName=$env:USERPROFILE
      VersionInfo=[pscustomobject]@{ ProductName='DeepSeek Harness'; FileVersion=$env:TEST_VERSION } }
  }
  Microsoft.PowerShell.Management\Get-Item @args
}
& .\scripts\quick-install.ps1 -Project $env:TEST_PROJECT
exit $LASTEXITCODE
`
async function install(label, expected, { version = '0.3.0-rc.2', cwd = project, mock = !real } = {}) {
  const started = performance.now()
  const options = mock ? ['-Command',bootstrap] : ['-File','scripts/quick-install.ps1','-Project',cwd]
  const result = await run('pwsh.exe',['-NoProfile','-NonInteractive',...options],{
    cwd: repo, windowsHide: true, timeout: 18000,
    env: { ...env, HTTP_PROXY: 'invalid proxy.invalid', TEST_EXE: fixture, TEST_VERSION: version, TEST_PROJECT: cwd },
  }).catch(e => e)
  times[label] = Math.round(performance.now() - started)
  const out = result.stdout + result.stderr
  assert.equal(result.code ?? 0, expected, label + ' ' + out)
  assert.ok(!out.includes('proxy.invalid'))
  if (expected === 0) assert.match(out, /LOCAL_READY/)
  return out
}

async function cli(args, code = 0) {
  const file = existsSync(client) ? client : join(repo, 'client','dot-bridge.mjs')
  const r = await run(process.execPath, [file, ...args], { env, windowsHide: true, timeout: 10000 }).catch(e => e)
  assert.equal(r.code ?? 0, code, r.stdout + r.stderr)
  return JSON.parse(r.stdout)
}

const fake = createNativeFake()
let observed = 0, disposed = 0, catalogs = 0, lists = 0
let fault = ''
let stop
const previous = 'old-session'
const services = {}
const original = { ...fake }
const live = new Map()
let AgentModel, context, SessionController
async function nativeServices() {
  if (!official) return
  const require = createRequire(join(official, 'package.json'))
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)))
  const { Context } = await load('cordis')
  const { SessionQueryEngine } = await load('dsh-session-query')
  const { ModelController } = await load('dsh-api-settings-controller')
  ;({ AgentModel } = await load('dsh-agent'))
  ;({ SessionController } = await load('dsh-api-session-controller'))
  assert.equal(SessionController.prototype.inspect, undefined)
  assert.equal(SessionController.prototype.modelCatalog, undefined)
  context = new Context()
  context.provide('sessions', live)
  context.provide('sessionProjections', { register: () => ({}) })
  context.provide('llm', fake.llm)
  context.provide('agentDefaultModel', { currentSelection: () => fake.catalog.default })
  await context.plugin(SessionQueryEngine)
  services.sessionQuery = context.sessionQuery
  services.modelController = { catalog: () => ModelController.prototype.catalog.call({ ctx: context }) }
}
function attach(id, title, cwd) {
  const s = fake.addSession({ id, title, cwd })
  s.evSeq = -1
  live.set(id, {
    id, header: { id, cwd, origin: 'user' }, inheritedEventCount: 0,
    get seq() { return s.events.length },
    snapshotEvents(start, end) { return s.events.slice(start, end) },
    readonlyView() { return {} },
    append(type, selection) {
      assert.equal(type, 'model/selection')
      original.agents.selectForNextRequest({ id }, selection)
    },
  })
}
function configure() {
  delete fake.inspect
  delete fake.modelCatalog
  const commands = {
    async create(args) {
      const workspace = fake.workspaceRegistry.get(args.workspaceId)
      const id = fault === 'mismatch' ? previous : args.sessionId
      if (id !== previous) {
        attach(id, 'new', workspace.path)
        await workspace.attachSession(id)
      }
      fake.creates.push(id)
      return { sessionId: id }
    },
    prompt: original.prompt,
  }
  const host = {
    ctx: { remoteAccess: { allows: () => true } }, commands,
    listState: { async list() { lists++; return (await original.list()).items } },
  }
  fake.create = SessionController ? SessionController.prototype.create.bind(host) : commands.create
  fake.list = SessionController ? SessionController.prototype.list.bind(host) : async () => ({ items: await host.listState.list() })
  fake.prompt = SessionController ? SessionController.prototype.prompt.bind(host) : commands.prompt
  fake.agents = { serializeImageAdmission: async (_agent, f) => f() }
  fake.selectModel = () => assert.fail('must not mutate the global default')
  fake.resolveAgent = async id => {
    const agent = await original.resolveAgent(id)
    const session = live.get(id)
    agent.model = AgentModel ? new AgentModel(() => ({ pending: null, lastUsed: null }),session,{})
      : { select: selection => session.append('model/selection', selection) }
    return { agent }
  }
  const model = services.modelController
  const query = services.sessionQuery
  services.modelController = { catalog() { catalogs++; return model ? model.catalog() : original.modelCatalog() } }
  services.sessionQuery = {
    async observeSession(id, opts) {
      assert.equal(opts.projectionMode, 'none')
      if (fault === 'ambiguous') throw new Error('session read not found')
      const s = live.get(id)
      const lease = query ? await query.observeSession(id, opts) : null
      if (!s) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      observed++
      return {
        header: lease?.header ?? s.header, events: lease?.events ?? s.snapshotEvents(),
        cursor: fault === 'truncated' ? s.seq : lease?.cursor ?? s.seq - 1,
        inheritedEventCount: lease?.inheritedEventCount ?? 0,
        [Symbol.dispose]() { disposed++; lease?.[Symbol.dispose]() },
      }
    },
  }
}

async function start(file, scope, missing = false) {
  const mod = await import(pathToFileURL(file))
  const config = { dataDir: data, sessionScopeId: scope, allowedWorkspaceRoots: [project] }
  const state = makeHost(fake)
  const get = state.host.get.bind(state.host)
  state.host.get = key => missing && key === 'sessionQuery' ? undefined : services[key] ?? get(key)
  if (context && !missing) {
    const ctx = new context.constructor()
    for (const k of ['sessionQuery','modelController','workspaceRegistry','llm']) ctx.provide(k,state.host.get(k))
    ctx.provide('sessionController',fake)
    const fiber = await ctx.plugin({ name: mod.name, apply: mod.apply }, config)
    stop = async () => { await fiber.dispose(); state.dispatchers.splice(0).forEach(f => f()) }
  } else {
    mod.apply(state.ctx, config)
    stop = async () => { state.dispatchers.splice(0).reverse().forEach(f => f()) }
  }
  for (let i = 0; i < 200 && !existsSync(endpoint); i++) await sleep(20)
  assert.ok(existsSync(endpoint), 'installed bridge did not start')
}

async function main() {
  mkdirSync(project)
  mkdirSync(profile, { recursive: true })
  writeFileSync(patch, initial)
  assert.match(await install('unsupported',1,{version:'9.0.0', mock:true}), /DSH_DESKTOP_UNSUPPORTED/)
  assert.match(await install('driveRoot',1,{cwd:parse(project).root, mock:true}), /filesystem\/drive root/)
  assert.equal(existsSync(data), false)
  assert.equal(text(patch), initial)
  await nativeServices()
  configure()
  attach(previous, 'private title', project)
  const baseline = arg('--baseline')
  const rollback = !!baseline || process.argv.includes('--rollback')
  const started = install('first',rollback ? 11 : 0)
  started.catch(() => {})
  let scope
  for (let i = 0; i < 500 && !scope; i++) {
    await sleep(15)
    try { scope = text(patch).match(/sessionScopeId: '([a-f0-9]+)'/)?.[1] }
    catch (e) { if (!['ENOENT','EBUSY','EPERM'].includes(e.code)) throw e }
  }
  if (!scope) await started
  assert.ok(scope)
  assert.ok(text(patch).includes(project.replaceAll("'", "''")))
  await start(baseline ?? plugin,scope,rollback && !baseline)
  const output = await started
  assert.match(output, /proxy invalid/)
  assert.match(output, /Node v(22|24)\./)
  if (rollback) {
    assert.match(output,/control_disabled/)
    assert.match(output,/ROLLED BACK/)
    assert.equal(text(patch),initial)
    assert.equal(existsSync(plugin),false)
    assert.equal(existsSync(client),false)
    assert.equal(existsSync(endpoint),false)
    assert.equal(fake.prompts.length,0)
    // Remount in the isolated host to diagnose the rejected module after rollback hid its endpoint.
    await stop()
    await start(baseline ?? join(repo,'plugin','dsh-dot-bridge.mjs'),scope,!baseline)
    const doctor = await cli(['doctor'])
    assert.equal(doctor.checks.find(c => c.id === 'inspect').ok,false)
    if (baseline) {
      assert.equal(doctor.checks.find(c => c.id === 'modelCatalog').ok,false)
      assert.equal((await cli(['models'],2)).error.code,'MODEL_CATALOG_UNAVAILABLE')
    }
    console.log(JSON.stringify({ ok:true, rollback:true, baseline:!!baseline, times, controlEnabled:false, inspect:false }))
    return
  }
  assert.deepEqual([lists,observed,catalogs,fake.creates.length,fake.prompts.length],[0,0,0,0,0])
  assert.ok(!existsSync(join(root,'dot-dsh-demo')))
  const files = [patch,plugin,client,join(data,'acl-preflight.json'),join(skill,'.dsh-dot-bridge-manifest.json')]
  const snapshot = () => files.map(path => statSync(path).mtimeMs)
  const before = snapshot()
  const backups = () => readdirSync(profile).filter(name => name.startsWith('cordis.patch.yml.bak-'))
  assert.equal(backups().length,1)
  assert.equal(text(join(profile,backups()[0])),initial)
  await install('repeat',0)
  await install('differentProject',1,{cwd:repo})
  assert.deepEqual(snapshot(),before)
  assert.equal(backups().length,1)
  assert.equal(catalogs,0)
  const status = await cli(['status'])
  assert.equal(status.controlEnabled,true)
  assert.equal(status.localHealth.inspect,'sessionQuery.observeSession')
  assert.equal(status.localHealth.catalog,'modelController.catalog')
  assert.equal(status.localHealth.selectionRoute,'agent.model.select')
  const doctor = await cli(['doctor'])
  assert.ok(doctor.checks.filter(c => c.required).every(c => c.ok))
  assert.equal(doctor.checks.find(c => c.id === 'inspect').ok,true)
  assert.ok((await cli(['models'])).catalog.providers.length)
  assert.deepEqual((await cli(['list','--include-blank'])).sessions,[])
  for (const args of [['history','--id',previous],['send','--title','private title','--text','blocked']]) {
    assert.equal((await cli(args,2)).error.code,'TARGET_DENIED')
  }
  assert.equal(fake.prompts.length,0)
  for (const kind of ['ambiguous','mismatch']) {
    fault = kind
    const failure = await cli(['create','--request-id','fault-'+kind,'--cwd',project,'--session-title','must not apply'],2)
    assert.equal(failure.error.code,kind === 'ambiguous' ? 'CREATE_BASELINE_UNAVAILABLE' : 'CREATE_ID_CONFLICT')
  }
  fault = ''
  assert.equal(fake.sessions.get(previous).title,'private title')
  assert.equal(fake.creates.length,1)
  const task = ['create','--request-id','create-one','--cwd',project,'--model-provider','mock-alpha','--model','alpha-fast']
  const created = await cli(task)
  assert.equal(created.model.matched,true)
  assert.equal((await cli(task)).sessionId,created.sessionId)
  assert.equal(fake.catalog.default.model,'alpha-default')
  const send = ['send','--id',created.sessionId,'--request-id','send-new-one','--text','synthetic','--wait','2']
  fault = 'truncated'
  await cli(send,2)
  assert.equal(fake.prompts.length,0)
  fault = ''
  const sent = await cli(send)
  assert.equal(sent.status,'completed')
  assert.equal(sent.final,true)
  assert.equal(fake.sessions.get(previous).events.length,0)
  assert.equal(disposed,observed)
  await stop()
  await start(plugin,scope)
  assert.equal((await cli(['list','--include-blank'])).total,1)
  await stop()
  await start(plugin,scope,true)
  assert.match(await install('missingInspector',11),/control_disabled/)
  assert.deepEqual(snapshot(),before)
  await stop()
  stop = null
  console.log(JSON.stringify({ok:true, official:!!official, realDiscovery:real, times, observed, disposed,
    syntheticFinal:sent.final, installPrompts:0, installCatalogCalls:0, node:output.match(/Node (v[\d.]+)/)[1]}))
}
try {
  await main()
} finally {
  if (stop) await stop()
  rmSync(root,{recursive:true,force:true})
}
