import {createHash} from 'node:crypto'
import {describeCall, failedResult, isMentorTool, taskExcerpt} from './complexity.js'

// Consume committed tool pairs at the next pre-step. Parallel siblings form a
// single observation; only a digest of read results survives the event hook.
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const skip=new Set(['todo_write','ask_user_question','job_output','job_list','job_kill','wait_agent','peers_wait'])
export function createStallWatch(){
  const pending=new Map(), seen=new Set()
  let batch=[], recent=[], fresh=true
  // Only a new requirement replaces the watch. Pause, review and toggles
  // clear the current streak but must not make old observations new again.
  function reset(){pending.clear();batch=[];recent=[]}
  function observe({type,data:d},auto=true,observedCall){
    if(type==='tool/call'){
      if(isMentorTool(d.name)||skip.has(d.name))return
      const info=observedCall??describeCall(d.name,d.arguments)
      const ref=info.resources.find(r=>/^(file |url |exe )/.test(r.label))?.label
      pending.set(d.callId,{step:d.step,turn:d.turn,id:info.fingerprint,
        read:info.category==='inspect'||info.category==='web',shell:d.name==='bash',
        label:taskExcerpt(`${d.name} ${ref??''}`,90)})
      return
    }
    if(type!=='tool/result')return
    const id=d.message?.source?.callId??d.message?.toolCallId, op=pending.get(id)
    if(!op)return
    pending.delete(id)
    const failed=failedResult(d.message,op.shell)
    const code=String(d.error?.code??'')
    const reason=/^[A-Z][A-Z0-9_]{1,39}$/.test(code)?code:'失败'
    const output=digest(d.message.content??[])
    const observation=digest([op.id,failed,reason,output])
    if(!seen.has(observation)){seen.add(observation);fresh=true}
    if(auto)batch.push({...op,failed,reason,output})
  }
  function checkpoint(){
    if(pending.size){reset();return}
    if(!batch.length)return
    const calls=batch;batch=[]
    const {turn,step}=calls[0]
    if(calls.some(c=>c.turn!==turn||c.step!==step)){reset();return}
    const failed=calls.every(c=>c.failed)
    if(!failed&&!calls.every(c=>c.read&&!c.failed)){reset();return}
    const key=failed?'failed':digest(calls.map(c=>c.id+c.output).sort())
    if(recent.length&&recent.at(-1).key!==key)reset()
    const details=calls.slice(0,3).map(c=>c.label+(failed?` (${c.reason})`:'')).join('、')
    recent.push({key,summary:`步骤 ${step}：${details}`})
    if(recent.length>3)recent.shift()
    if(recent.length<3||!fresh)return
    const problem=failed?'连续 3 个工作步骤全部失败':'连续 3 个工作步骤重复相同只读检查，结果未变'
    return `${problem}。尝试记录：\n${recent.map(r=>r.summary).join('\n')}\n针对当前情况，你有什么建议？`
  }
  function consulted(){reset();fresh=false}
  return {observe,checkpoint,reset,consulted,get canAsk(){return fresh}}
}
