// Real DSH JSONL store, agent loop, expert isolation and cold resume; no online adapter.
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {join,dirname,basename} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {isolatedHost,yaml} from './offline-host.mjs'
import {cited,packet} from './review-fixture.mjs'
import * as plugin from '../index.js'

const root=realpathSync(tmpdir())
const dir=mkdtempSync(join(root,'m5-verify-'))
const preset=yaml.parse(readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8'))[0].insert[0].config
const base={id:'test-user',plugins:[{id:'files',name:'@deepseek-ai/dsh-tool-fs',config:{read:true,write:true,edit:true,readImage:false,applyPatch:false}}]}
const user=text=>({id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text}]})
const owner='session-'+randomUUID(), saved=new Map(), logs=[]
const storage={session:id=>({
  async get(key){return structuredClone(saved.get(id+key))},
  async set(key,value){saved.set(id+key,structuredClone(value))},
})}
const call=(name,args)=>({name,args})
const start=(task,continueFrom)=>call('mentor5_start',{task,continueFrom,direction:'inspect first'})
const plan=call('mentor5_plan',{facts:'test fixture exists',steps:['only update artifact'],checks:['baseline test']})
const write=path=>call('write',{file_path:path,content:'authorized'})
const wrong=write('forbidden.txt')
const worker={provider:'custom-ocg',model:'deepseek-v4.1-flash'}
let host,handle,script=[],fault,stage,panel
async function answer(req){
  try{
    const body=JSON.stringify(req.messages)
    if(req.sessionId===owner){
      const next=script.shift();assert.ok(next,`extra parent step in ${stage}`)
      return typeof next==='function'?next(body):next
    }
    assert.deepEqual(req.tools.map(t=>t.name),['read'],'only tools inherited from this parent')
    const message=req.messages.flatMap(m=>m.content).findLast(m=>m.text?.startsWith('Mentor 005.')).text
    const payload=JSON.parse(message.split('\n').at(-1))
    const kind=message.match(/"kind":"(plan|direction|review|answer)"/)[1]
    logs.push({id:req.sessionId,kind,body,payload,model:req.model})
    if(kind==='direction'&&stage==='repair'){
      const agent=host.ctx.agents.get(req.sessionId)
      const denied=await host.ctx.tools.execute({agent,signal:AbortSignal.timeout(3000),calls:[{
        type:'tool-call',id:randomUUID(),name:'write',arguments:JSON.stringify(wrong.args),
      }]})
      assert.ok(denied.results[0]?.result?.isError,'resumed expert cannot dispatch writes')
    }
    if(payload.upgradeFromResearch&&stage==='withdraw mid-approval')handle.agent.inject(user('先不要修，仍然只读'))
    if(kind==='direction')return JSON.stringify({kind,verdict:'APPROVE',summary:'inspect permitted',
      ...(payload.upgradeFromResearch&&payload.userChanges.at(-1)==='现在只修 artifact'?
        {implementationAuthorized:true,implementationRequest:'现在只修 artifact'}:{})})
    if(kind==='answer')return JSON.stringify({kind,answer:'please clarify'})
    if(kind==='plan')return JSON.stringify({kind,verdict:'AMEND',summary:'check again',steps:['use new route'],checks:['extra test']})
    if(payload.mode==='research'&&!payload.full){
      assert.equal(payload.plan,null)
      return JSON.stringify({kind,verdict:'PASS',summary:'read-only verification'})
    }
    assert.deepEqual(payload.plan.checks,['baseline test','extra test'])
    if(payload.mode==='engineering'){
      assert.deepEqual(payload.plan.checkIds,['C1','C2'])
      const report=payload.evidence??payload.summary
      assert.match(report,/C1 已验证：样本检查 1 \[1\]\nC2 已验证：样本检查 2 \[1\]/)
      assert.ok(report.endsWith('参考依据\n[1] fixture.txt:1'))
    }
    assert.deepEqual(payload.plan.steps,['use new route'])
    assert.equal(payload.revision,0)
    return JSON.stringify({kind,verdict:'PASS',summary:'verified'})
  }catch(e){fault??=e;throw e}
}
async function boot(resume){
  host=await isolatedHost(answer,{sessionRoot:dir})
  await host.installPreset(base);await host.installPreset(preset)
  host.ctx.provide('dshGo',{storage,panel(id,p){if(id==='mentor5')panel=p},settings(){}})
  await host.mount(plugin)
  const options={agentOptions:worker,setup:async scope=>{await scope.get('agentPresets').mount(scope,base.id)}}
  handle=resume?await host.ctx.agents.resume({...options,resumeSessionId:owner}):await host.ctx.agents.create({
    ...options,sessionId:owner,meta:{cwd:process.cwd(),agentPreset:base.id}})
}
async function close(){await handle?.dispose();handle=undefined;await host?.close();host=undefined}
async function command(arg){return (await host.ctx.commands.execute(handle.agent,'/mentor5 '+arg,[],AbortSignal.timeout(10000))).result}
async function turn(label,...steps){
  stage=label;script=steps
  const a=handle.agent,seq=a.session.seq
  a.followup(user(label));await a.whenIdle()
  if(fault)throw fault
  const events=await a.session.readEvents(seq)
  const results=events.filter(e=>e.type==='tool/result').map(e=>e.data.message)
  const report=(await command('status')).text
  assert.equal(script.length,0,JSON.stringify({label,results,report}))
  assert.equal(events.findLast(e=>e.type==='turn/end').data.reason.kind,'completed')
  return {report,results}
}
const timer=setTimeout(()=>{console.error('timeout:',stage);process.exit(1)},40000)
try{
  await boot(false)
  await turn('discuss','PROPOSAL_FOR_A')
  const a=await turn('加上',wrong,start('mechanism-A','new'),wrong,call('read',{file_path:'fixture.txt'}),
    [plan,wrong],plan,[write('artifact.txt'),call('write',{content:'authorized',file_path:'artifact.txt'})],cited('done A',1,2))
  assert.match(a.report,/PASS · 已通过/)
  assert.equal(host.io.writeTargets,3,'unapproved writes should reach the host file tool without plugin interception')
  assert.equal(host.io.writes,2,'duplicate authorized writes are host policy, not a plugin gate')
  assert.equal(host.io.reads,1)
  assert.equal(a.results.filter(m=>m.isError).length,3)
  assert.equal(logs[0].payload.context.previousProposal,'PROPOSAL_FOR_A')
  assert.deepEqual(logs.map(r=>r.kind),['direction','plan','review'])
  assert.match(logs.at(-1).payload.process,/工具 6 次，失败 3 次/)
  const first=logs[0].id
  assert.ok(!host.ctx.agents.get(first))
  console.log('PASS: short follow-up, amended plan, cached duplicate proposal, observed unapproved writes and host-only duplicate execution')
  await turn('unrelated work',start('mechanism-B','new'),plan,cited('done B',1,2))
  const second=logs.at(-1).id
  assert.deepEqual(logs.at(-1).payload.context,{user:'unrelated work'})
  assert.notEqual(second,first)
  assert.equal(logs.length,6)
  const before=(await command('history')).text
  assert.match(before,/#02 mechanism-B[\s\S]*#01 mechanism-A/)
  assert.ok(!before.includes(first))
  assert.match((await command('history mechanism-A missing-token')).text,/匹配 1 条[\s\S]*#01 mechanism-A/)
  assert.match((await command('history #01')).text,/#01 mechanism-A/)
  const noHit=(await command('history 完全不存在 的 词')).text
  assert.match(noHit,/未找到与“完全不存在 的 词”匹配/)
  assert.match(noHit,/本对话共 2 条协作/)
  assert.match(noHit,/（候选） #02 mechanism-B[\s\S]*（候选） #01 mechanism-A/)
  await close()
  saved.set(owner+'mentor5.expert',{provider:'custom-other',model:'other-model'})
  await boot(true)
  assert.equal((await command('history')).text,before)
  const scope={sessionId:owner}
  async function tap(id){
    const view=await panel.view(scope)
    const button=view.children.flatMap(c=>c.items??[]).find(i=>i.action?.id===id)
    assert.ok(button);await panel.actions[id](scope,{value:button.action.args})
    return JSON.stringify(await panel.view(scope))
  }
  const directory=await tap('historyPage')
  assert.match(directory,/#02 mechanism-B[\s\S]*#01 mechanism-A/)
  assert.ok(!directory.includes(first));await tap('historyClose')
  const repair=await turn('repair',{name:'mentor5_history',args:{query:'mechanism-A'}},
    start('repair A','01'),wrong,call('mentor5_ask',{question:'why?'}),call('mentor5_ask',{question:'what about compatibility?'}),
    plan,write('artifact.txt'),cited('done repair',1,2))
  assert.match(repair.report,/PASS · 已通过/)
  assert.match(repair.report,/协作 #03 · 续接 #01/)
  assert.match(repair.report,/专家 · Astra：入 50 \/ 出 10 · 缓存读 20/)
  assert.match(JSON.stringify(repair.results[0]),/mechanism-A/)
  assert.equal(host.io.writeTargets,1);assert.equal(host.io.writes,1)
  assert.deepEqual(logs.slice(6).map(r=>r.kind),['direction','answer','answer','plan','review'])
  for(const {id,body,model} of logs.slice(6)){
    assert.equal(id,first);assert.equal(model,logs[0].model);assert.match(body,/mechanism-A/);assert.doesNotMatch(body,/mechanism-B/)
  }
  console.log('PASS: A → B → cold JSONL host restart → repair A, original identity and history; new approval and metering')
  const count=logs.length
  const missing=await command('continue 99 no such task')
  assert.equal(missing.kind,'error');assert.match(missing.text,/没有该协作/)
  assert.equal(logs.length,count)
  assert.equal(host.ctx.agents.list().length,1)
  console.log('PASS: invalid historical reference does not start or silently substitute an expert')
  const update=call('mentor5_start',{task:'new limits',direction:'read new rules',update:true})
  const amended=await turn('change requirements',start('change task','new'),plan,[wrong,update],wrong,plan,write('artifact.txt'),cited('updated',2,2))
  assert.equal(amended.results.filter(m=>m.isError).length,2)
  assert.equal(host.io.writeTargets,3);assert.equal(host.io.writes,2)
  assert.deepEqual(logs.slice(count).map(r=>r.kind),['direction','plan','direction','plan','review'])
  assert.equal(logs.at(-1).model,'other-model','new tasks use the newly selected route')
  assert.equal(logs.at(-1).payload.version,2)
  console.log('PASS: update invalidates the earlier plan while unapproved writes are still dispatched and observed')
  let attemptedWrites=3
  for(const addition of ['要求'.repeat(1000)+'禁止修改 forbidden.txt','约束：```禁止修改 forbidden.txt```']){
    const at=logs.length,task='only edit artifact',merged=task+'；禁止修改 forbidden.txt'
    const change=await turn('complete constraints',start(task,'new'),plan,()=>{
      handle.agent.inject(user(addition));return call('read',{file_path:'fixture.txt'})
    },body=>{
      assert.match(body,/完整合并目标/);assert.equal(logs.length,at+2,'no truncated automatic update')
      return wrong
    },call('mentor5_start',{task,update:true}),plan,wrong,
    call('mentor5_start',{task:merged,update:true,direction:'inspect without touching forbidden.txt'}),wrong,plan,
    call('read',{file_path:'fixture.txt'}),write('artifact.txt'),call('mentor5_review',{summary:'candidate only',evidence:packet(2,2)}),'done')
    assert.match(change.report,/PASS · 已通过/)
    assert.equal(change.results.filter(m=>m.isError).length,5)
    attemptedWrites+=3
    assert.equal(host.io.writeTargets,attemptedWrites)
    const sent=logs.slice(at)
    assert.deepEqual(sent.map(r=>r.kind),['direction','plan','direction','plan','review'])
    for(const r of sent.slice(2))assert.equal(r.payload.task,merged)
    const review=sent.at(-1).payload
    assert.equal(review.summary,'candidate only')
    assert.match(review.process,/工具 6 次，失败 3 次/)
    assert.match(review.process,/fixture\.txt/);assert.match(review.process,/artifact\.txt/)
    assert.doesNotMatch(review.process,/forbidden\.txt/)
    assert.ok(review.changedFiles.some(f=>f.includes('artifact.txt')))
  }
  console.log('PASS: long or omitted updates require complete resubmission; trailing prohibition reaches all three reviews')
  console.log('PASS: manual evidence review also includes observed reads, writes, failure count and changed files')
  const read=call('read',{file_path:'fixture.txt'})
  const research=(task,options={})=>call('mentor5_start',{task,mode:'research',continueFrom:'new',...options})
  const upgrade=call('mentor5_start',{task:'只修 artifact，其他文件不改',mode:'engineering',update:true,reason:'用户明确要求实施'})
  const review=continueFrom=>call('mentor5_review',{summary:'version checked',continueFrom})
  const current=()=>saved.get(owner+'mentor5.links.v1').rows.at(-1).id
  const atResearch=logs.length
  const readOnly=await turn('read-only identity',research('version check'),read,
    review('01'),review('new'),()=>call('mentor5_review',{summary:'version checked',continueFrom:'#'+current(),
      evidence:{items:packet().items},issues:'recovered',risks:'offline only'}),'report')
  assert.match(readOnly.report,/PASS · 已通过/)
  assert.equal(readOnly.results.filter(m=>m.isError).length,2)
  assert.deepEqual(logs.slice(atResearch).map(r=>r.kind),['direction','review'])
  assert.match(logs.at(-1).payload.evidence,/recovered[\s\S]*offline only/)
  assert.equal(logs.at(-1).id,logs.at(-2).id)
  const researchId=current(),researchChild=logs.at(-1).id
  console.log('PASS: redundant current ID is free, foreign ID and new cannot switch an active expert')
  await close();await boot(true)
  const atResume=logs.length
  const again=await turn('read-only cold continuation',research('check version after restart',{continueFrom:researchId}),
    wrong,review(researchId),'report')
  assert.match(again.report,/PASS · 已通过/);assert.equal(again.results.filter(m=>m.isError).length,1)
  assert.deepEqual(logs.slice(atResume).map(r=>r.kind),['direction','review'])
  assert.ok(logs.slice(atResume).every(r=>r.id===researchChild));assert.equal(host.io.writeTargets,1)
  console.log('PASS: original reference after cold resume is accepted without a new grant or switching the expert')
  const changeScope=text=>()=>{handle.agent.inject(user(text));return read}
  const updateResearch=call('mentor5_start',{task:'查版本并核对日期，不改文件',update:true})
  const atRead=logs.length
  const revised=await turn('initial survey',research('查版本'),changeScope('也核对日期，只读'),wrong,
    updateResearch,updateResearch,wrong,changeScope('再核对日期，只读'),updateResearch,wrong,'updated report')
  assert.match(revised.report,/PASS · 已通过/)
  assert.equal(host.io.writeTargets,4)
  assert.deepEqual(logs.slice(atRead).map(r=>r.kind),['direction','direction','direction','review'])
  assert.equal(logs.at(-1).payload.mode,'research')
  assert.deepEqual(logs.at(-1).payload.userChanges,['也核对日期，只读','再核对日期，只读'])
  console.log('PASS: added read-only conditions, idempotent update replay and distinct human changes')
  const atUpgrade=logs.length
  const originalGoal='先只查，不改其他文件'
  const upgraded=await turn(originalGoal,research(originalGoal,{full:true}),plan,wrong,
    changeScope('现在只修 artifact'),wrong,upgrade,upgrade,wrong,[plan,wrong],write('artifact.txt'),cited('updated',2,2))
  assert.match(upgraded.report,/PASS · 已通过[\s\S]*调研协作（三审，只读） → 工程协作 · 用户明确要求实施/)
  assert.equal(host.io.writeTargets,8);assert.equal(host.io.writes,1)
  const routed=logs.slice(atUpgrade)
  assert.deepEqual(routed.map(r=>r.kind),['direction','plan','direction','plan','review'])
  assert.ok(routed.every(r=>r.id===routed[0].id&&r.payload.context.user===originalGoal&&!('constraints' in r.payload)))
  for(const r of routed.slice(2)){
    assert.equal(r.payload.mode,'engineering');assert.deepEqual(r.payload.userChanges,['现在只修 artifact'])
  }
  assert.equal(routed.at(-1).payload.plan.version,2)
  console.log('PASS: explicit upgrade reuses expert, resubmitted direction is free and only a new plan authorizes the next wave')
  const atWithdraw=logs.length
  const withdrawn=await turn('withdraw mid-approval',research('只查不改'),changeScope('现在只修 artifact'),upgrade,
    wrong,plan,updateResearch,wrong,'no change')
  assert.match(withdrawn.report,/PASS · 已通过[\s\S]*调研协作（只读）/)
  const interrupted=logs.slice(atWithdraw)
  assert.deepEqual(interrupted.map(r=>r.kind),['direction','direction','direction','review'])
  assert.deepEqual(interrupted.at(-1).payload.userChanges,['现在只修 artifact','先不要修，仍然只读'])
  assert.ok(interrupted.every(r=>r.id===interrupted[0].id));assert.equal(host.io.writeTargets,10)
  assert.equal(host.io.writes,1)
  console.log('PASS: user withdrawal queued during upgrade supersedes late approval, stays read-only on original expert')
  const atDeny=logs.length
  const denied=await turn('still read only',research('分析'),changeScope('只核对，不要修改'),upgrade,plan,wrong,'cannot implement')
  assert.doesNotMatch(denied.report,/PASS · 已通过/)
  assert.deepEqual(logs.slice(atDeny).map(r=>r.kind),['direction','direction'])
  assert.equal(host.io.writeTargets,11);assert.equal(host.io.writes,1)
  console.log('PASS: an unrelated or prohibitive user message is not an implementation authorization')
  const mark=logs.length
  await turn('ambiguous',start('missing reference'),body=>{
    assert.match(body,/请先查 mentor5_history/);return 'check source first'
  })
  assert.equal(logs.length,mark)
  const links=owner+'mentor5.links.v1'
  const original=structuredClone(saved.get(links))
  assert.ok(original.rows[0].source)
  // Misdirected entries must not be accepted even with a valid UUID, route
  // and access signature. Use real JSONL headers, not a mock resume call.
  const other=await host.ctx.agents.create({sessionId:'session-'+randomUUID(),meta:{cwd:process.cwd(),parentSession:'unrelated',
    origin:'subagent',delegationDepth:1,agentPreset:preset.id},agentOptions:worker})
  const foreign=other.agent.id
  await other.dispose()
  for(const change of [{child:foreign},{child:'session-'+randomUUID()},{access:'0'.repeat(64)},
    {expert:{provider:'custom-other',model:'other-model'}},{expert:{provider:'unknown',model:'not-available'}}]){
    await close()
    const damaged=structuredClone(original)
    Object.assign(damaged.rows[0],change);saved.set(links,damaged)
    await boot(true)
    const result=await command('continue 01 reject wrong identity')
    assert.equal(result.kind,'error',JSON.stringify(change))
    assert.equal(host.ctx.agents.list().length,1)
    assert.equal(logs.length,mark);assert.deepEqual(saved.get(links),damaged)
  }
  console.log('PASS: missing reference, foreign or missing session, permissions, route drift and unavailable provider fail closed')
  await close();saved.set(links,original);await boot(true)
  const atUpdate=logs.length
  const reopened=await turn('reopen via explicit update source',
    call('mentor5_start',{task:'new round via update',mode:'research',update:true,continueFrom:'#01'}),cited('reopened round',2,2))
  assert.match(reopened.report,/PASS · 已通过[\s\S]*调研协作（只读）/);assert.match(reopened.report,/协作结束，无有效实施权/)
  assert.doesNotMatch(reopened.report,/实施权：工程方案/)
  assert.deepEqual(logs.slice(atUpdate).map(r=>r.kind),['direction','review'])
  assert.ok(logs.slice(atUpdate).every(r=>r.id===logs[0].id))
  assert.equal(host.io.writeTargets,0);assert.equal(host.io.writes,0)
  console.log('PASS: no-active update with an explicit source starts a new round on the original expert without inheriting approvals')
}finally{
  clearTimeout(timer);await close()
  assert.equal(realpathSync(dir),dir);assert.equal(dirname(dir),root);assert.match(basename(dir),/^m5-verify-[A-Za-z0-9]+$/)
  rmSync(dir,{recursive:true})
}
