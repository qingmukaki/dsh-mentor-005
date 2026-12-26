import test from 'node:test'
import assert from 'node:assert/strict'
import {createTask} from '../task.js'
import {validateDecision,validateReviewOutput} from '../protocol.js'
import {packet} from '../verify/review-fixture.mjs'

const task={task:'add feature',direction:'trace reader'}
const proposal={facts:'cache',steps:['modify'],checks:['regression']}
const approve=kind=>({kind,verdict:'APPROVE',summary:'ok'})
const answer={kind:'answer',answer:'which part?'}
const amend=kind=>({kind,verdict:'AMEND',summary:'correction',steps:['new'],checks:[kind]})
const pass={kind:'review',verdict:'PASS',summary:'ok'}

test('direction and questions do not authorize implementation; amendments survive final audit',async()=>{
  const replies=[answer,amend('direction'),answer,answer,amend('plan'),pass]
  const calls=[]
  const t=createTask(async(kind,input)=>{calls.push(input);return replies.shift()})
  await t.run('ask',{question:'help'})
  await assert.rejects(t.run('plan',proposal),/方向/)
  await t.run('start',task)
  for(const question of ['why','and then?'])await t.run('ask',{question})
  assert.equal(t.snapshot().phase,'investigating')
  await assert.rejects(t.run('review',{summary:'early'}),/方案/)
  const result=await t.run('plan',proposal)
  assert.deepEqual(result.steps,['new'])
  assert.deepEqual(result.checks,['regression','direction','plan'])
  await t.run('review',{process:'log',summary:'ok',evidence:packet(1,3)})
  assert.deepEqual(calls.at(-1).plan,t.snapshot().plan)
  assert.equal(calls.at(-1).process,'log')
  assert.equal(t.snapshot().phase,'passed')
})

test('only one redraft; no approval on REPLAN or new requirement',async()=>{
  const replan={...amend('plan'),verdict:'REPLAN'}
  const replies=[approve('direction'),approve('plan'),approve('direction'),replan,replan]
  const t=createTask(async()=>replies.shift())
  await t.run('start',task);await t.run('plan',proposal)
  await t.run('update',task)
  assert.equal(t.snapshot().plan,null)
  await t.run('plan',proposal)
  assert.equal(t.snapshot().phase,'plan-replan')
  await assert.rejects(t.run('plan',proposal),/重拟/)
  assert.equal(t.snapshot().phase,'failed')
})

test('invalid decisions fail closed; user-only checks not treated as rework',()=>{
  for(const invalid of [{kind:'plan',summary:'old',steps:['ok']},{...amend('plan'),steps:[]},{...amend('plan'),checks:[]}])
    assert.throws(()=>validateDecision(invalid,'plan'))
  assert.deepEqual(validateReviewOutput({...pass,pendingUserChecks:['device']}).pendingUserChecks,['device'])
})

test('a replacement plan advances its own version; consultations cannot change it',async()=>{
  const replies=[approve('direction'),approve('plan'),answer,amend('plan'),pass]
  const t=createTask(async()=>replies.shift())
  await t.run('start',task)
  assert.equal((await t.run('plan',proposal)).version,1)
  await t.run('ask',{question:'why?'})
  assert.equal(t.snapshot().plan.version,1)
  assert.equal((await t.run('plan',{...proposal,facts:'different'})).version,2)
  assert.equal(t.snapshot().version,1)
  await t.run('review',{summary:'ok',evidence:packet(2,2)})
  assert.equal(t.snapshot().phase,'passed')
})

test('review AMEND requires a correction and completes as a corrected PASS',async()=>{
  const amended=validateReviewOutput({
    kind:'review',verdict:'AMEND',summary:'minor wording',correction:' corrected final text ',
    pendingUserChecks:['device check'],
  })
  assert.equal(amended.verdict,'PASS')
  assert.equal(amended.correction,'corrected final text')
  assert.equal(amended.amended,true)
  assert.deepEqual(amended.pendingUserChecks,['device check'])
  for(const bad of [
    {kind:'review',verdict:'AMEND',summary:'missing correction'},
    {kind:'review',verdict:'AMEND',summary:'blank',correction:'   '},
    {kind:'review',verdict:'MAYBE',summary:'illegal'},
    {kind:'review',verdict:'AMEND',summary:'bad checks',correction:'fix',pendingUserChecks:'device'},
  ])assert.throws(()=>validateReviewOutput(bad))
  const t=createTask(async(kind)=>kind==='review'?amended:approve(kind))
  await t.run('start',task)
  await t.run('plan',proposal)
  const result=await t.run('review',{summary:'corrected result'})
  assert.equal(result.verdict,'PASS')
  assert.equal(result.correction,'corrected final text')
  assert.equal(t.snapshot().phase,'passed')
})
