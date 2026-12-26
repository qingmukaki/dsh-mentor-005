import test from 'node:test'
import assert from 'node:assert/strict'
import {createStallWatch} from '../stall.js'

function steps(){
  const w=createStallWatch();let step=0
  function wave(...ops){
    step++
    const replies=ops.map(([name,isError,text],i)=>{
      const callId=`${step}-${i}`
      w.observe({type:'tool/call',data:{name,arguments:{command:'node PRIVATE_ARG',file_path:'fixture.txt'},turn:1,step,callId}})
      return {type:'tool/result',data:{message:{toolCallId:callId,isError,content:[{type:'text',text}]},error:{code:'E_IO'}}}
    })
    replies.reverse().forEach(x=>w.observe(x));return w.checkpoint()
  }
  return {wave,w}
}
const fail=['bash',true,'PRIVATE_RESULT'],read=text=>['read',false,text]
test('only a terminal shell exit marker is a command failure',()=>{
  const {wave}=steps()
  for(const op of [['bash',false,'[exit code: 1]\ncontinued'],['bash',false,'[exit code: 0]']]){
    for(let i=0;i<3;i++)assert.equal(wave(op),undefined)
  }
  const failure=['bash',false,'private\n[exit code: 1]\n']
  wave(failure);wave(failure);assert.match(wave(failure),/全部失败/)
})
test('repeated command failure keeps error category but not command or output',()=>{
  const {wave}=steps()
  assert.equal(wave(fail,fail,fail),undefined);assert.equal(wave(fail),undefined)
  const question=wave(fail);assert.match(question,/E_IO/);assert.doesNotMatch(question,/PRIVATE/)
})
test('changed read output, mixed success, writes and reset interrupt a failure streak',()=>{
  const {wave,w}=steps()
  for(const x of ['a','a','b','b','c'])assert.equal(wave(read(x)),undefined)
  for(const ops of [[fail],[fail],[fail,read('d')],[fail],[fail],[['write',false,'ok']],[fail],[fail]])assert.equal(wave(...ops),undefined)
  w.reset();assert.equal(wave(fail),undefined)
})
test('only repeated read-only checks, not successful commands or polling',()=>{
  const {wave}=steps()
  for(const name of ['bash','job_output','todo_write','mentor5_ask'])for(let i=0;i<4;i++)assert.equal(wave([name,false,'same']),undefined)
  wave(read('PRIVATE'));wave(read('PRIVATE'));const question=wave(read('PRIVATE'))
  assert.match(question,/结果未变/);assert.doesNotMatch(question,/PRIVATE/)
})
test('same attempts in a different order stay blocked; new output unlocks consultation',()=>{
  const {w,wave}=steps()
  wave(read('a'));wave(read('b'));w.consulted();w.reset()
  for(const x of ['b','a','b','a','a','a'])assert.equal(wave(read(x)),undefined)
  assert.equal(w.canAsk,false)
  wave(read('c'));assert.equal(w.canAsk,true)
  wave(read('c'));assert.match(wave(read('c')),/结果未变/)
})
test('replayed failures, polling and mentor calls do not rearm; changed error does',()=>{
  const {w,wave}=steps()
  wave(fail);w.consulted()
  for(const op of [fail,['mentor5_ask',true,'err'],['job_output',false,'wait'],fail,fail])assert.equal(wave(op),undefined)
  assert.equal(w.canAsk,false)
  wave(['bash',true,'NEW_ERROR']);assert.equal(w.canAsk,true)
})
