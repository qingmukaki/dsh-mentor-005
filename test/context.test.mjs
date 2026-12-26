import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {compactHistory,CONTEXT_LIMIT,ContextLimit,guardInputs,inputBytes} from '../context.js'
import {proposalExcerpt,taskContext} from '../complexity.js'
import {createTask} from '../task.js'

test('a follow-up carries a separate suggestion, not a condition on an unrelated goal',()=>{
  const suggestion=proposalExcerpt('建议先用三个样本\n'+'补充'.repeat(800)+'\n```opaque```\n对照一轮。')
  assert.match(suggestion,/建议先用三个样本[\s\S]*中间省略[\s\S]*对照一轮。$/)
  assert.doesNotMatch(suggestion,/opaque/)
  for(const user of ['做吧','继续吧','做，不需要额外启动同级专家','就按这个方向，保留旧设置'])
    assert.deepEqual(taskContext(user,suggestion),{user,previousProposal:suggestion})
  for(const user of ['做一份新表格','重新设计另一款产品','不用继续之前的工作'])
    assert.deepEqual(taskContext(user,suggestion),{user})
})

test('192 KiB covers UTF-8 and the full envelope; the parent and provider errors pass through',async()=>{
  const hooks={}
  const experts=guardInputs({on:(key,fn)=>{hooks[key]=fn}})
  const agent={id:'expert',session:{deriveMessages:()=>[]}}
  experts.set(agent.id,{agent})
  const request={sessionId:agent.id,messages:[],tools:[{name:'read'}],toolHistory:['旧工具'],system:''}
  request.system='x'.repeat(CONTEXT_LIMIT-inputBytes(request))
  assert.equal(inputBytes(request),CONTEXT_LIMIT)
  const next=()=>42
  assert.equal(hooks['llm/stream'](request,next),42)
  request.system+='甲'
  assert.equal(inputBytes(request),CONTEXT_LIMIT+3)
  assert.throws(()=>hooks['llm/stream'](request,next),ContextLimit)
  assert.equal(hooks['llm/stream']({...request,sessionId:'parent'},next),42)
  assert.equal(await hooks['agent/request-error']({agent,failure:{code:'UPSTREAM'}},next),42)
})

test('an oversize replacement cannot reuse a stale PASS or erase a required revision',async()=>{
  const t=createTask(async(kind,p)=>{
    if(kind!=='review')return {kind,verdict:'APPROVE',summary:'ok'}
    if(p.summary==='blocked')throw new ContextLimit()
    if(p.summary==='draft')return {kind,verdict:'REVISE',summary:'gap',feedback:'rerun'}
    if(p.summary==='corrected')assert.equal(p.previousFeedback,'rerun')
    return {kind,verdict:'PASS',summary:'ok'}
  })
  await t.run('start',{task:'verify'})
  await t.run('plan',{steps:['do'],facts:'test',checks:['verify']})
  await t.run('review',{summary:'initial'})
  assert.equal(t.snapshot().phase,'passed')
  await assert.rejects(t.run('review',{summary:'blocked'}),ContextLimit)
  assert.equal(t.snapshot().phase,'working');assert.equal(t.snapshot().evidence,undefined)
  await t.run('review',{summary:'draft'})
  await assert.rejects(t.run('review',{summary:'blocked'}),ContextLimit)
  assert.equal(t.snapshot().phase,'revise');assert.equal(t.snapshot().revisions,1)
  assert.equal(t.snapshot().plan.version,1);assert.equal(t.snapshot().task,'verify')
  await t.run('review',{summary:'corrected'})
  assert.equal(t.snapshot().phase,'passed')
})

// Small in-memory surface, with replacement seqs occurring out of order.
function history(){
  const events=new Map(),nodes=[]
  const session={surface:{nodes},eventAt:seq=>events.get(seq),deriveEventMessage:e=>e.data.message??e.data,
    deriveMessages:()=>nodes.map(seq=>session.deriveEventMessage(events.get(seq))),
    append(type,data,opts){
      const seq=events.size+1,event={type,seq,data,...opts}
      events.set(seq,event)
      if(!opts)nodes.push(seq)
      else{
        const {startSeq,endSeq}=opts.surfaceOp
        const from=nodes.indexOf(startSeq),to=nodes.indexOf(endSeq)
        assert.ok(from>=0&&to>=from)
        assert.deepEqual(nodes.slice(from,to+1),opts.sourceEventSeqs)
        nodes.splice(from,to-from+1,seq)
      }
      return event
    },
  }
  function add(role,text){
    const message={role,id:randomUUID(),source:{kind:role},content:[{type:'text',text}]}
    session.append(role==='tool'?'tool/result':`${role}/message`,role==='user'?message:{message})
    return message
  }
  return {session,add}
}

test('repeated compaction retains host messages, the active packet and a fresh tool result',()=>{
  const {session,add}=history()
  const system=add('system','system prompt')
  const developer=add('developer','policy update')
  const large='大'.repeat(16000)
  for(let n=0;n<4;n++){
    for(let i=0;i<5;i++){
      add('user',`Mentor 005.\n${large}`);add('assistant','recorded')
    }
    const current=add('user','Mentor 005.\ncurrent task')
    add('assistant','reading')
    const tool=add('tool','current evidence '+large)
    const request={messages:session.deriveMessages()}
    assert.ok(inputBytes(request)>CONTEXT_LIMIT)
    assert.equal(compactHistory(session,current.id,request),true)
    const messages=session.deriveMessages()
    assert.ok(inputBytes({messages})<=CONTEXT_LIMIT)
    assert.equal(messages[0],system);assert.equal(messages[1],developer)
    assert.equal(messages.at(-3),current);assert.equal(messages.at(-1),tool)
    assert.ok(messages.some(m=>m.source.kind==='mentor5'))
    add('assistant','done')
  }
})
