import test from 'node:test'
import assert from 'node:assert/strict'
import {reviewMaterial,reviewText,reviewHint,MaterialError} from '../evidence.js'
import {definitions} from '../tools.js'
import {createTask} from '../task.js'
import {packet,cited} from '../verify/review-fixture.mjs'

const decide=kind=>({kind,verdict:kind==='review'?'PASS':'APPROVE',summary:'ok'})
const propose={steps:['act'],facts:'check',checks:['first','second']}
const initial={task:'test engineering, only one file'}
const summary='没有改动其他文件，重跑确认正常。'
const fake=run=>createTask(async(kind,input)=>run?.(kind,input)??decide(kind))
const engineering=async t=>{await t.run('start',initial);return t.run('plan',propose)}

test('one plain summary is the only required review field; old worker templates are not advertised',async()=>{
  const defs=definitions((action,args)=>args),review=defs.find(x=>x.name==='mentor5_review')
  assert.deepEqual(review.parameters.required,['summary'])
  assert.doesNotMatch(JSON.stringify(defs)+reviewHint(),/evidence|version|deviations|checkIds|必引|逐项提交/)
  assert.deepEqual(await review.execute({summary}),{summary})
  for(const bad of [null,[],{},{summary:1},{summary:' '},{summary,plan:{}},{summary,automatic:true},{summary,changedFiles:['']},{summary,changedFiles:Array(81).fill('x')}])await assert.rejects(review.execute(bad))
})

test('top-level notes/version, missing nested version and matching continuation remain compatible',async()=>{
  const review=definitions((a,args)=>reviewMaterial(args).fields).find(x=>x.name==='mentor5_review')
  for(const extra of [{issues:'已重试',risks:'未上机',version:0},{version:0},{},{continueFrom:'01'}]){
    const fields=await review.execute({summary,evidence:{items:packet().items},...extra})
    assert.equal(fields.summary,summary);assert.match(fields.evidence,/样本检查 1 \[1\][\s\S]*fixture.txt:1/)
    assert.ok(!('version' in fields));if(extra.issues)assert.match(fields.evidence,/异常：已重试\n剩余风险：未上机/)
  }
})

test('standalone, research and engineering accept any prose without invented references or approvals',async()=>{
  for(const route of ['standalone','research','full','engineering']){
    const calls=[],t=fake((kind,input)=>{calls.push(input)})
    if(route==='engineering')await engineering(t)
    else if(route!=='standalone')await t.run('start',{...initial,mode:'research',full:route==='full'})
    if(route==='full')await t.run('plan',propose)
    const prose='done [92] — 没有对应脚注\n长段落'+ 'a'.repeat(4700)+' tail'
    assert.equal((await t.run('review',{summary:prose})).verdict,'PASS')
    const p=calls.at(-1)
    assert.equal(p.summary,prose);assert.equal(p.evidence,undefined)
    assert.equal(!!p.plan,['full','engineering'].includes(route));assert.equal(p.mode==='engineering',route==='engineering')
    assert.equal(t.snapshot().evidence,prose)
  }
})

test('current approved plan, surviving IDs and task are authoritative even for stale legacy claims',async()=>{
  const calls=[]
  const t=fake((kind,input)=>{
    calls.push(input)
    if(kind==='plan')return {kind,verdict:'AMEND',summary:'merge',checkEdits:[{id:'C1',sameAs:'C2'}],checks:['added']}
  })
  const result=await engineering(t)
  assert.deepEqual(result.checkIds,['C2','C3']);assert.deepEqual(result.checks,['second','added'])
  await t.run('review',{summary,version:99,evidence:{version:0,items:packet().items,plan:'wrong'}})
  assert.deepEqual(calls.at(-1).plan,t.snapshot().plan);assert.equal(calls.at(-1).task,initial.task)
  assert.equal(calls.at(-1).version,1);assert.doesNotMatch(JSON.stringify(calls.at(-1)),/wrong/)
  await t.run('plan',propose);assert.equal(t.snapshot().evidence,undefined)
  await t.run('review',{summary,evidence:packet(1)})
  assert.equal(calls.at(-1).plan.version,2)
})

test('legacy failed, unknown or pending rows cannot overrule or add to a real expert verdict',async()=>{
  for(const status of ['failed','pending','unverified','other']){
    const t=fake();await engineering(t)
    const result=await t.run('review',{summary,evidence:{items:[{id:'C9',status,result:'old observation'}]}})
    assert.equal(result.verdict,'PASS');assert.equal(result.pendingUserChecks,undefined)
    assert.equal(t.snapshot().phase,'passed');assert.match(t.snapshot().evidence,/old observation/)
  }
})

test('revision may contain just one observation; feedback is attached once without replaying the report',async()=>{
  const calls=[]
  const t=fake((kind,input)=>{
    calls.push(input)
    if(kind==='review')return !input.revision?{kind,verdict:'REVISE',feedback:'need actual run',summary:'missing'}:
      {...decide(kind),pendingUserChecks:['请在设备上点按']}
  })
  await engineering(t);await t.run('review',{summary:'initial observation [1]',process:'original method'})
  assert.equal(t.snapshot().phase,'revise');t.invalidate()
  const single='补测通过：suite::回归'
  const result=await t.run('review',{summary:single})
  assert.deepEqual(result.pendingUserChecks,['请在设备上点按'])
  const follow=calls.at(-1)
  assert.equal(follow.previousFeedback,'need actual run');assert.equal(follow.summary,single);assert.equal(follow.revision,1)
  assert.doesNotMatch(JSON.stringify(follow),/initial observation|original method/)
  assert.equal(t.snapshot().evidence,single);t.invalidate();assert.equal(t.snapshot().evidence,undefined)
})

test('automatic report retains locators, not chat or tool bodies, and never blocks on citation syntax',()=>{
  const prose='CHAT_PRIVATE [9]\n[4] src/入口.js#L2-L9\n[6] spec/run.mjs::拒绝写入\nevent:12 event:13 https://example.org/docs#limits'
  const {fields,display}=reviewMaterial({summary:prose,automatic:true,observations:'files: a.txt'},new Set([12]))
  assert.equal(fields.summary,prose);assert.deepEqual(fields.observedResultIds,[12]);assert.doesNotMatch(display,/CHAT_PRIVATE|files:/)
  for(const part of ['[4] src/入口.js#L2-L9','[6] spec/run.mjs::拒绝写入','event:12','event:13','https://example.org/docs#limits'])assert.ok(display.includes(part))
  assert.equal(reviewMaterial({summary:cited('done')}).fields.summary,cited('done'))
})

test('credentials, query strings, code blocks and bidi controls stay out of review material',()=>{
  const data=packet();data.items[0].sources=['https://user:PRIVATE@host.com/path','event:12','src/入口.js:2-9']
  const material=reviewMaterial({summary:'token=PRIVATE\n```log\nPRIVATE\n```\nhttps://example.org/docs?secret=PRIVATE\n\u202eok',
    process:'authorization: Bearer PRIVATE',changedFiles:['password:PRIVATE'],evidence:data})
  assert.doesNotMatch(JSON.stringify(material),/PRIVATE|\u202e/);assert.match(material.fields.summary,/https:\/\/example.org\/docs/)
  assert.match(material.fields.evidence,/src\/入口.js:2-9/)
  assert.equal(reviewText('check [3] test.js:41'), 'check [3] test.js:41')
})

test('length and basic input checks do not spend a review or displace the last valid outcome',async()=>{
  const calls=[],t=fake((kind,input)=>{calls.push(input)})
  await engineering(t);await t.run('review',{summary})
  await assert.rejects(t.run('review',{summary,process:'x'.repeat(12000)}),MaterialError)
  await assert.rejects(t.run('review',{summary:'  '}))
  assert.equal(calls.length,3);assert.equal(t.snapshot().phase,'passed');assert.equal(t.snapshot().evidence,summary)
})

test('no, invalid or wrong-stage decisions never yield an implicit PASS',async()=>{
  for(const bad of [{},{kind:'review',verdict:'PASS'},{kind:'review',verdict:'OK',summary:'ok'},decide('direction')]){
    const t=fake(kind=>kind==='review'?bad:undefined);await engineering(t)
    await assert.rejects(t.run('review',{summary:'PASS',evidence:{verdict:'PASS'}}))
    assert.equal(t.snapshot().phase,'failed')
  }
})
