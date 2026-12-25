import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {randomUUID,createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
const here=path.dirname(fileURLToPath(import.meta.url))
const source=path.resolve(here,'..')
const expectPatched=true
const sha=b=>createHash('sha256').update(b).digest('hex')
const fixtures=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-forward-082-'))
const output={target:expectPatched?'independent 0.8.3 candidate':'unchanged 0.8.1',tests:{}}
const evidence=output.tests
function snapshot(rel,pin){
 // Pins cover Git blob bytes independent of Windows checkout line endings.
 const txt=fs.readFileSync(path.join(source,rel),'utf8').replaceAll('\r\n','\n')
 assert.equal(sha(txt),pin)
 const p=path.join(fixtures,path.basename(rel));fs.writeFileSync(p,txt,{flag:'wx'})
 return pathToFileURL(p)
}
let plugin,h,makeCreate
const id=()=>randomUUID()
const check=(label,v)=>{evidence[label]=v;console.log(label,JSON.stringify(v))}
const err=r=>r.json?.error?.code??null
async function run(label,create,cb,config={},opt={}){
 const root=path.join(fixtures,label),dataDir=path.join(root,'data'),cwd=path.join(root,'case')
 fs.mkdirSync(cwd,{recursive:true})
 const c=create?makeCreate():h.createNativeFake()
 const b=await h.startBridge({plugin,root,dataDir,controller:c,config:{createTimeoutMs:300,heartbeat:{enabled:false},...config},...opt})
 try{await cb(b,c,cwd,root,dataDir)}finally{await b.dispose()}
}
async function held(b,c,cwd){
 const s=c.addSession({id:'session-'+id(),cwd,autoHold:true}), req={target:s.sessionId,requestId:id(),text:'synthetic',waitSeconds:0}
 const r=await b.call('send',req)
 assert.equal(r.status,200,err(r));await h.waitFor(()=>s.running&&s.activeTurn===1)
 return {s,req}
}
async function main(){
 const url=snapshot('plugin/dsh-dot-bridge.mjs','b3836ac899e6b78386cabd508f275d07'+'af7fb936e837cd8cb6ac4b394e1e011a')
 plugin=await import(url)
 h=await import(snapshot('test/helpers/heartbeat-fake.mjs','367bc7c22ce8ea08890ee1f80e14c596'+'1fc4558948bb1c5f80c9894db57a5eb3'))
 makeCreate=(await import(snapshot('test/helpers/create-reconcile-fake.mjs','647f6bac100fb03765369842893373c0'+'4c30b9e10c3cea42120ffd9a3e6a0e87'))).createCreateFake
 await run('retry-rejection',true,async(b,c,cwd)=>{
   const req={cwd,requestId:id()}
   c.setCreateFaultQueue([{mode:'delay',delayMs:680},{mode:'throw_before',code:'workspace/not-found'}])
   const first=await b.call('create',req)
   await h.waitFor(()=>c.sessions.size===1)
   const original=c.calls.create[0].sessionId
   const again=await b.call('create',req)
   check('rejectedRetry',{first:err(first),reportsPossible:first.json.error?.details?.sideEffectPossible,replayStatus:again.status,sameId:again.json.sessionId===original,attempts:c.counters.create,sessions:c.sessions.size,prompts:c.counters.prompt})
   assert.equal(c.counters.prompt,0)
   if(expectPatched){assert.equal(err(first),'CREATE_UNCERTAIN');assert.equal(c.sessions.size,1);assert.equal(again.json.sessionId,original);assert.equal(c.counters.create,2)}
 })
 await run('foreign',true,async(b,c,cwd)=>{
   const req={cwd,requestId:id()},ws=c.addWorkspace({path:cwd}),foreign='session-'+id()
   c.setCreateFault('delay',{delayMs:670})
   const response=b.call('create',req)
   await h.waitFor(()=>c.counters.create===1)
   c.addSession({id:foreign,cwd,workspaceId:ws.id,createdAt:Date.now()})
   const first=await response
   await h.waitFor(()=>c.counters.createInFlight===0)
   const again=await b.call('create',req)
   check('unrelatedNativeSession',{first:first.status,code:err(first),adoptedForeign:first.json.sessionId===foreign,replayForeign:again.json.sessionId===foreign,exactOnReplay:again.json.sessionId===c.calls.create[0].sessionId,sessions:c.sessions.size,attempts:c.counters.create,prompts:c.counters.prompt})
   if(expectPatched){assert.equal(err(first),'CREATE_UNCERTAIN');assert.equal(again.json.sessionId,c.calls.create[0].sessionId);assert.equal(c.counters.create,1)}
 })
 await run('query',true,async(b,c,cwd)=>{
   const req={cwd,requestId:id()}
   c.setCreateFault('delay',{delayMs:1100})
   const pending=b.call('create',req)
   await h.waitFor(()=>c.counters.create===1)
   c.failInspect('timeout')
   const first=await pending
   assert.equal(err(first),'CREATE_UNCERTAIN')
   const second=await b.call('create',req)
   const earlyAttempts=c.counters.create
   await h.waitFor(()=>c.counters.createInFlight===0)
   const last=await b.call('create',req)
   check('queryOnly',{queryOnly:first.json.error.details.queryOnly,earlyStatus:second.status,earlyAttempts,lateStatus:last.status,exact:last.json.sessionId===c.calls.create[0].sessionId,sessions:c.sessions.size})
   assert.equal(last.json.sessionId,c.calls.create[0].sessionId);assert.equal(c.sessions.size,1)
   if(expectPatched){assert.equal(earlyAttempts,1);assert.equal(err(second),'CREATE_UNCERTAIN')}
 })
 await run('duplicate-send',false,async(b,c,cwd)=>{
   const {req,s}=await held(b,c,cwd)
   const again=await Promise.all(Array.from({length:4},()=>b.call('send',req)))
   const conflict=await b.call('send',{...req,text:'different'})
   c.releaseTurn(s)
   await h.waitFor(()=>!s.running)
   const joined=await b.call('send',{...req,waitSeconds:1})
   check('replaySend',{samePayload:again.map(r=>r.status),conflict:conflict.status,joined:joined.json.status,prompts:c.promptCalls.length})
   assert(again.every(r=>r.status===200));assert.equal(conflict.status,409)
   assert.equal(c.promptCalls.length,1);assert.equal(joined.json.status,'completed')
 })
 await run('stop',false,async(b,c,cwd)=>{
   const {s,req}=await held(b,c,cwd)
   c.setCancelMode('acceptedNoAbort')
   const stop={action:'stop',requestId:id(),target:s.sessionId,expectedTurn:1,expectedRequestId:req.requestId}
   const first=await b.call('control',stop)
   assert.equal(first.json.stopConfirmed,false);assert.equal(first.json.state,'stop_accepted')
   const cont={action:'continue',requestId:id(),target:s.sessionId,text:'synthetic continuation',afterStopRequestId:stop.requestId}
   const pending=await b.call('control',cont)
   await b.call('control',stop)
   check('unconfirmedStop',{stop:first.json.state,confirmed:first.json.stopConfirmed,continue:pending.status,code:err(pending),newPrompts:c.promptCalls.length-1,cancels:c.cancelCalls.length})
   if(expectPatched){assert.equal(err(pending),'STOP_NOT_CONFIRMED');assert.equal(c.promptCalls.length,1)}
   assert.equal(c.cancelCalls.length,1)
   c.autoHold(s,false);c.abortByOther(s)
 })
 await run('confirmed',false,async(b,c,cwd)=>{
   const {s,req}=await held(b,c,cwd)
   const stop={action:'stop',requestId:id(),target:s.sessionId,expectedTurn:1,expectedRequestId:req.requestId,waitSeconds:2}
   await b.call('control',stop)
   await h.waitFor(()=>!s.running)
   const status=await b.call('control-status',{requestId:stop.requestId})
   assert.equal(status.json.stopConfirmed,true)
   c.autoHold(s,false)
   const cont={action:'continue',requestId:id(),target:s.sessionId,text:'new turn',afterStopRequestId:stop.requestId,waitSeconds:1}
   const first=await b.call('control',cont)
   const replay=await b.call('control',cont)
   await h.waitFor(()=>!s.running)
   const second=await b.call('control',{...cont,requestId:id(),text:'stale invocation'})
   check('confirmedStop',{verified:status.json.stopConfirmed,first:first.status,replay:replay.status,stale:second.status,staleCode:err(second),prompts:c.promptCalls.length,cancels:c.cancelCalls.length})
   assert.equal(first.status,200);assert.equal(replay.status,200)
   if(expectPatched){assert.equal(second.status,409);assert.equal(c.promptCalls.length,2)}
 })
 await run('racing',false,async(b,c,cwd)=>{
   const {s,req}=await held(b,c,cwd)
   const stop={action:'stop',requestId:id(),target:s.sessionId,expectedTurn:1,expectedRequestId:req.requestId,waitSeconds:2}
   await b.call('control',stop)
   await h.waitFor(()=>!s.running)
   const status=await b.call('control-status',{requestId:stop.requestId})
   assert.equal(status.json.stopConfirmed,true)
   c.autoHold(s,false)
   const orig=c.prompt.bind(c)
   c.prompt=async(...args)=>{await h.sleep(300);return orig(...args)}
   const act=()=>b.call('control',{action:'continue',requestId:id(),target:s.sessionId,text:'synthetic continuation',afterStopRequestId:stop.requestId})
   const pair=await Promise.all([act(),act()])
   await h.waitFor(()=>!s.running)
   check('racingContinues',{status:pair.map(r=>r.status).sort(),newPrompts:c.promptCalls.length-1,cancels:c.cancelCalls.length})
   if(expectPatched){assert.equal(c.promptCalls.length,2);assert.deepEqual(pair.map(r=>r.status).sort(),[200,409])}
 })
 const owner='test-owner'
 for(const mode of ['absent','explicitOff','on']){
   await run('admin-'+mode,false,async(b,c,cwd)=>{
    const s=c.addSession({id:'session-'+id(),cwd})
    const req={sessionId:s.sessionId,ownerIdentity:owner,requestId:id()}
    const archive=await b.call('session-archive',req)
    const wrong=await b.call('session-unarchive',{...req,requestId:id(),ownerIdentity:'other'})
    if(mode==='on'){
     assert.equal(archive.json.verified,true)
     const gate=await b.call('send',{target:s.sessionId,requestId:id(),text:'gated',waitSeconds:0})
     const restore=await b.call('session-unarchive',{...req,requestId:id()})
     const stale=await b.call('session-archive',req)
     check(mode,{archive:archive.status,wrong:err(wrong),gate:err(gate),restore:restore.json.verified,oldReplay:stale.status,oldVerified:stale.json.verified,archiveCalls:c.archiveCalls.length,restoreCalls:c.unarchiveCalls.length,prompts:c.promptCalls.length})
     assert.equal(err(gate),'SESSION_ARCHIVED');assert.equal(restore.json.verified,true);assert.equal(c.promptCalls.length,0);assert.equal(c.archiveCalls.length,1);assert.equal(c.unarchiveCalls.length,1)
    }else{
     check(mode,{archive:archive.status,code:err(archive),calls:c.archiveCalls.length})
     if(expectPatched||mode==='absent'){assert.equal(archive.status,403);assert.equal(c.archiveCalls.length,0)}
    }
   },mode==='absent'?{}:{sessionManagement:{ownerIdentity:owner,...mode==='explicitOff'?{enabled:false}:{}}})
 }
 await run('heartbeat',false,async(b,c,cwd)=>{
   const {s}=await held(b,c,cwd)
   const orig=c.inspect.bind(c)
   let release,aborted=false,started=false
   const gate=new Promise(r=>release=r)
   c.inspect=async(sid,signal)=>{if(!started){started=true;signal.addEventListener('abort',()=>{aborted=true});await gate}return orig(sid)}
   const heartbeat=async()=> (await b.call('status')).json.heartbeat
   const before=await heartbeat()
   assert.equal(before.timerSource,'raw-setinterval')
   const tick=b.rawTimerSpy.tick();let settled=false;tick.then(()=>settled=true)
   await h.waitFor(()=>started)
   const second=await held(b,c,path.join(cwd,'two'))
   await h.sleep(5500)
   const bounded=settled
   await b.rawTimerSpy.tick()
   const after=await heartbeat()
   release();await tick
   const late=await heartbeat()
   check('ignoredAbort',{source:after.timerSource,timerRunning:after.timerRunning,signalAborted:aborted,settledBy5500:bounded,beatsBeforeRelease:after.emittedTotal,beatsAfterRelease:late.emittedTotal})
   c.releaseTurn(s);c.releaseTurn(second.s)
   assert(aborted)
   if(expectPatched){assert(bounded);assert(after.emittedTotal>=1);assert.equal(late.emittedTotal,after.emittedTotal)}
 },{heartbeat:{enabled:true,intervalMs:1000,throttleMs:0,maxTasksPerTick:2}},{intervalMode:'throw-after-register',rawTimers:true})
}
try{await main();output.complete=true}
catch(e){console.error(e.name,e.code??'',e.stack?.split('\n').filter(l=>l.includes('edges.mjs')).slice(0,3),String(e.message).slice(0,90));process.exitCode=1}
finally{

 if(path.basename(fixtures).startsWith('dsh-forward-082-')&&path.dirname(fixtures)===os.tmpdir())fs.rmSync(fixtures,{recursive:true,force:true})
}
