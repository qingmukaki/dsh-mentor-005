import test from 'node:test'
import assert from 'node:assert/strict'
import {createTask,approvedRoute} from '../task.js'
import {currentGrant} from '../gate.js'
import {validateDecision} from '../protocol.js'
import {definitions} from '../tools.js'

const research={mode:'research',task:'查一个版本',direction:'读元数据'}
const proposal={facts:'有本地元数据',steps:['核对'],checks:['版本一致']}
const draft={summary:'版本核对完毕'}
const approve=kind=>({kind,verdict:'APPROVE',summary:'ok'})
const replan=kind=>({kind,verdict:'REPLAN',summary:'wrong route',steps:['choose a different route']})
const pass={kind:'review',verdict:'PASS',summary:'ok'}
const reject={kind:'review',verdict:'REVISE',summary:'incomplete',feedback:'need evidence'}
function fixture(...results){
  const calls=[]
  const task=createTask(async(kind,data)=>{
    calls.push({kind,...structuredClone(data)})
    const r=results.shift()
    return ['plan','direction'].includes(kind)?validateDecision(r,kind):r
  })
  return {calls,task}
}

test('two-stage research can correct and re-review without acquiring a plan',async()=>{
  const {task:t,calls}=fixture(approve('direction'),reject,pass)
  await t.run('start',research)
  assert.ok(approvedRoute(t.snapshot()))
  await t.run('review',draft);assert.equal(t.snapshot().phase,'revise')
  await t.run('review',{summary:'with evidence'})
  assert.equal(calls[2].revision,1);assert.equal(calls[2].plan,null)
  t.invalidate();assert.equal(t.snapshot().phase,'investigating');assert.ok(approvedRoute(t.snapshot()))
})

test('a simple task can explicitly require all three reviews; no downgrade by update',async()=>{
  const {task:t,calls}=fixture(approve('direction'),approve('direction'),approve('plan'),pass)
  await t.run('start',{...research,full:true})
  await assert.rejects(t.run('review',draft),/方案/)
  await t.run('update',{task:'换版本',full:false})
  assert.equal(t.snapshot().mode,'research');assert.ok(t.snapshot().full)
  await assert.rejects(t.run('review',draft),/方案/)
  const plan=await t.run('plan',proposal)
  assert.equal(plan.mode,'research');await t.run('review',draft)
  assert.deepEqual(calls.map(c=>c.kind),['direction','direction','plan','review'])
  assert.ok(calls.every(c=>c.mode==='research'&&c.full===true))
})

test('a voluntary investigation plan sticks across REPLAN and cannot be skipped',async()=>{
  const {task:t,calls}=fixture(approve('direction'),replan('plan'),approve('plan'),pass)
  await t.run('start',research);await t.run('plan',proposal)
  assert.equal(t.snapshot().phase,'plan-replan');assert.ok(!approvedRoute(t.snapshot()))
  await assert.rejects(t.run('review',draft),/方案/)
  await t.run('plan',{...proposal,steps:['cross check']});await t.run('review',draft)
  assert.deepEqual(calls.map(c=>c.full),[false,true,true,true])
})

test('direction REPLAN is never approval for an independent review',async()=>{
  const {task:t}=fixture(replan('direction'),approve('direction'),pass)
  await t.run('start',research);assert.ok(!approvedRoute(t.snapshot()))
  await assert.rejects(t.run('review',draft));await assert.rejects(t.run('plan',proposal))
  await t.run('start',{task:'retry'});assert.equal(t.snapshot().mode,'research')
  await t.run('review',draft)
})

test('independent REVISE may invite deeper research and does not erase the revision',async()=>{
  const {task:t,calls}=fixture(reject,approve('direction'),approve('plan'),pass)
  await t.run('review',draft);await t.run('start',{...research,full:true})
  await t.run('plan',proposal);await t.run('review',draft)
  assert.equal(calls.at(-1).revision,1);assert.equal(calls.at(-1).mode,'research')
})

test('engineering is the legacy default, always full, cannot become research',async()=>{
  const {task:t,calls}=fixture(approve('direction'))
  await t.run('start',{task:'modify',full:false})
  assert.equal(calls[0].mode,'engineering');assert.ok(calls[0].full)
  await assert.rejects(t.run('update',research),/降级/);await assert.rejects(t.run('review',draft),/方案/)
  assert.equal(calls.length,1)
})

test('checklist edits leave the task intact and do not forward superseded proposals',async()=>{
  const {task:t,calls}=fixture({...approve('direction'),verdict:'AMEND',steps:['评估相似性'],checks:['辨识真实身份','再核成本']},
    {...approve('plan'),verdict:'AMEND',checkEdits:[{id:'C2',text:'参考库相似候选'},{id:'C4',sameAs:'C3'}],checks:['数据边界','成本']},pass)
  const task='比较参考库，不公开数据、不改项目'
  await t.run('start',{...research,task,direction:'旧方向'})
  const result=await t.run('plan',{...proposal,checks:['原理','辨识真实身份','成本']})
  assert.deepEqual(calls[1].proposal.checklist.map(c=>c.id),['C1','C2','C3','C4'])
  assert.deepEqual(result.checks,['原理','参考库相似候选','成本','数据边界'])
  assert.deepEqual(result.checkIds,['C1','C2','C3','C5'])
  assert.deepEqual(result.steps,proposal.steps)
  await t.run('review',draft)
  assert.ok(calls.every(c=>c.task===task&&!('constraints' in c)))
  assert.ok(!('constraints' in result)&&!('constraints' in t.snapshot()))
  assert.doesNotMatch(JSON.stringify(calls.at(-1)),/旧方向|辨识真实身份|再核成本/)
})

test('an addition-only AMEND preserves every step without turning worker notes into user requirements',async()=>{
  const {task:t,calls}=fixture(approve('direction'),{...approve('plan'),verdict:'AMEND',checks:['extra','版本一致']},pass)
  await t.run('start',{...research,constraints:['only one attempt']})
  const result=await t.run('plan',proposal)
  assert.deepEqual(result.steps,proposal.steps);assert.deepEqual(result.checks,['版本一致','extra'])
  await t.run('review',draft);assert.doesNotMatch(JSON.stringify(calls),/constraints|only one attempt/)
  assert.equal(calls.length,3)
})

test('neither an ungrounded approval nor an old quote can upgrade a research task',async()=>{
  for(const quote of [undefined,'','请修一下','mismatched','改']){
    const {task:t}=fixture(approve('direction'),{...approve('direction'),implementationAuthorized:true,implementationRequest:quote})
    await t.run('start',research)
    await assert.rejects(t.run('update',{task:'modify',mode:'engineering',additions:['请修一下','等等，先不要改']}),/未核实/)
    assert.equal(t.snapshot().mode,'research');assert.equal(t.snapshot().phase,'failed')
  }
})

test('unknown, duplicate, cyclic and malformed edits cannot approve a plan',async()=>{
  for(const checkEdits of [[{id:'C3',text:'unknown'}],[{id:'C1',text:'a'},{id:'C1',text:'b'}],
    [{id:'C1',sameAs:'C1'}],[{id:'C1',sameAs:'C2'},{id:'C2',sameAs:'C1'}],
    [{id:'C1',sameAs:'C9'}],[{id:'C1',text:' '}],[{id:'C1',delete:true}],[{id:'C2',text:'x',sameAs:'C1'}]]){
    const {task:t}=fixture(approve('direction'),{...approve('plan'),verdict:'AMEND',checkEdits})
    await t.run('start',research)
    await assert.rejects(t.run('plan',{...proposal,checks:['a','b']}))
    assert.equal(t.snapshot().plan,null);assert.ok(!approvedRoute(t.snapshot()))
  }
})

test('schema keeps five entries and rejects bad modes before dispatch',async()=>{
  let count=0
  const defs=definitions(()=>count++),start=defs.find(d=>d.name==='mentor5_start')
  assert.equal(defs.length,5)
  assert.doesNotMatch(JSON.stringify(defs),/constraints|硬约束/)
  for(const invalid of [{mode:'other'},{full:'yes'},{constraints:['one try']},{required:false}]){
    await assert.rejects(start.execute({...research,...invalid},{}))
  }
  assert.equal(count,0)
  await start.execute({...research,full:true},{});assert.equal(count,1)
})

test('only engineering plans grant bounded implementation; research or full research never does',()=>{
  const state={phase:'working',mode:'research',full:true,version:2,plan:{version:3}}
  const job={grant:{wave:1,version:2,plan:3},paused:false}
  assert.equal(currentGrant(job,state,2),false)
  state.mode='engineering';state.full=false;assert.equal(currentGrant(job,state,2),true)
  state.mode=null;assert.equal(currentGrant(job,state,2),false)
})
