import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import * as gate from '../gate.js'
import {currentGrant,grantBinding,mayChangeState} from '../gate.js'
import {collaborationIndex} from '../history.js'
import {DEFAULT_EXPERT} from '../models.js'

test('executor hard-gate API and command parsing are removed',()=>{
  for(const name of ['refusal','operation','needsPlan'])assert.equal(name in gate,false,name)
})

test('observed tools count as possible state changes by tool, never by command semantics',()=>{
  for(const name of ['bash','shell','exec','write','edit','apply_patch','subagent','workflow','plugin_manager','unknown'])
    assert.equal(mayChangeState(name),true,name)
  for(const name of ['read','read_image','glob','grep','web_fetch','web_search','todo_write','ask_user_question',
    'present','job_list','session_search','schedule_view','mentor5_plan','mentor5_review','mentor__legacy'])
    assert.equal(mayChangeState(name),false,name)
})

test('the grant is tied to the engineering plan version, next step, phase and unpaused state',()=>{
  const state={phase:'working',mode:'engineering',version:2,plan:{version:3}}
  const job={grant:{wave:1,version:2,plan:3},task:{snapshot:()=>state},adviser:{verify(){}}}
  assert.equal(grantBinding(job,state),true)
  assert.equal(currentGrant(job,state,0),false)
  assert.equal(currentGrant(job,state,1),false,'same step only starts next-step authority')
  assert.equal(currentGrant(job,state,2),true)
  for(const phase of ['working','revise','passed']){state.phase=phase;assert.equal(currentGrant(job,state,2),true,phase)}
  for(const phase of ['idle','consulting','investigating','plan-replan','direction-replan','failed']){
    state.phase=phase;assert.equal(currentGrant(job,state,2),false,phase)
  }
  state.phase='working'
  assert.equal(currentGrant({...job,paused:true},state,2),false)
  assert.equal(currentGrant({...job,paused:false},state,2),true)
  for(const change of [{grant:null},{grant:{wave:1,version:1,plan:3}},{grant:{wave:1,version:2,plan:2}}])
    assert.equal(currentGrant({...job,...change},state,2),false)
  state.mode='research';assert.equal(currentGrant(job,state,2),false)
  state.mode=null;assert.equal(currentGrant(job,state,2),false)
  state.mode='engineering';state.plan=null;assert.equal(currentGrant(job,state,2),false)
})

const input=goal=>({goal,source:randomUUID(),child:'session-'+randomUUID(),expert:DEFAULT_EXPERT,access:'a'.repeat(64)})
test('only owner-local short ids and titles are searchable; adding and reading never dispatch',async()=>{
  const data=new Map(),newIndex=()=>collaborationIndex(()=>({session:owner=>({
    async get(){return structuredClone(data.get(owner))},async set(_,v){data.set(owner,structuredClone(v))},
  })}))
  const history=newIndex(),first=input('change-A token=PRIVATE')
  await history.add('P',first)
  await Promise.all(Array.from({length:12},(_,i)=>history.add('P',input('other '+i))))
  assert.equal((await history.list('P',{page:2})).items.length,3)
  const cold=newIndex(),result=await cold.list('P',{query:'change-A'})
  assert.equal(result.total,1);assert.equal(result.items[0].id,'01')
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|session-|access|source/)
  assert.equal((await cold.resolve('P','#01')).child,first.child)
  assert.equal((await cold.resolve('P','1')).source,first.source)
  assert.equal((await cold.list('Q')).total,0)
  await assert.rejects(cold.resolve('P',first.child),/编号/)
  await assert.rejects(cold.resolve('Q','01'),/没有/)
  data.set('Q',data.get('P'))
  await assert.rejects(newIndex().resolve('Q','01'),/不属于/)
})

test('multiword search ranks title hits, prioritizes exact ids, and labels unmatched candidates',async()=>{
  const data=new Map(),index=()=>collaborationIndex(()=>({session:owner=>({
    async get(){return structuredClone(data.get(owner))},async set(_,v){data.set(owner,structuredClone(v))},
  })}))
  const history=index()
  for(const goal of ['Dubias 数值指纹','Dubias 数值指纹 插件','插件 可行性'])await history.add('P',input(goal))
  const hit=await history.list('P',{query:'Dubias 数值指纹 插件 可行性'})
  assert.equal(hit.candidates,false);assert.equal(hit.total,3)
  assert.deepEqual(hit.items.map(item=>item.id),['02','03','01'])
  const exact=await history.list('P',{query:'#01'})
  assert.equal(exact.items[0].id,'01');assert.equal(exact.candidates,false)
  const miss=await history.list('P',{query:'完全不存在'})
  assert.equal(miss.total,0);assert.equal(miss.totalAll,3);assert.equal(miss.candidates,true)
  assert.deepEqual(miss.items.map(item=>item.id),['03','02','01'])
  assert.doesNotMatch(JSON.stringify({hit,exact,miss}),/session-|access|source/)
})

test('never overwrite a damaged, unreadable or conflicting directory',async()=>{
  for(const get of [()=>({owner:'p',rows:[null]}),()=>{throw Error('storage error')},()=>({owner:'other',rows:[]})]){
    let writes=0
    const h=collaborationIndex(()=>({session:()=>({get,set:()=>writes++})}))
    await assert.rejects(h.add('p',input('new')))
    assert.equal(writes,0)
  }
})
