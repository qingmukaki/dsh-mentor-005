import {randomUUID} from 'node:crypto'
import {MaterialError} from './evidence.js'

export const CONTEXT_LIMIT=192*1024
const bytes=value=>Buffer.byteLength(JSON.stringify(value))
export const inputBytes=({system,messages,tools,toolHistory})=>bytes({system,messages,tools,toolHistory})
const limitMessage='专家上下文超过 192 KiB，本步未发送，请精简本次材料后重新提交'
export class ContextLimit extends MaterialError {
  constructor(){super(limitMessage)}
}

function replace(session,seqs,type,data){
  return session.append(type,data,{surfaceOp:{op:'replace',startSeq:seqs[0],endSeq:seqs.at(-1)},sourceEventSeqs:seqs})
}
const textOf=m=>m?.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')??''
const excerpt=(s,n)=>s.length<=2*n?s:`${s.slice(0,n)}\n[…省略…]\n${s.slice(-n)}`
const historyNote=text=>({role:'user',id:randomUUID(),source:{kind:'mentor5',form:'notice',summary:'专家历史摘录'},content:[{type:'text',text}]})
const isNote=m=>m?.role==='user'&&m.source.kind==='mentor5'&&m.source.summary==='专家历史摘录'

// Never feed a rejected draft back as evidence on a later submission. Keep a
// trace of the interruption instead; leave any host-owned messages untouched.
function retirePacket(session,packetId){
  const seqs=[]
  for(const seq of session.surface.nodes){
    const e=session.eventAt(seq)
    if(!seqs.length){
      if(e.type!=='user/message'||e.data.id!==packetId)continue
    }else if(e.type!=='assistant/message'&&e.type!=='tool/result')break
    seqs.push(seq)
  }
  if(seqs.length)replace(session,seqs,'user/message',historyNote('前次材料超限，未形成裁定。'))
}

// Only change the expert's derived history. Original events and replacement
// provenance stay in the session log. Traverse surface order, not seq order.
export function compactHistory(session,packetId,request){
  let size=inputBytes(request)
  if(size<=CONTEXT_LIMIT)return false
  const target=CONTEXT_LIMIT-32*1024
  const rows=Array.from(session.surface.nodes,seq=>{
    const event=session.eventAt(seq)
    return {seq,event,message:session.deriveEventMessage(event)}
  })
  const current=rows.findIndex(r=>r.message?.role==='user'&&r.message.id===packetId)
  if(current<0)return false
  // Keep the call, result identity and error metadata. Only shorten a current
  // read when shrinking older reads and exchanges did not free enough room.
  function shortenReads(from,to){
    for(let i=from;i<to&&size>target;i++){
      const row=rows[i],{seq,event,message}=row
      if(event.type!=='tool/result'||message?.content.some(b=>b.type!=='text'))continue
      const raw=textOf(message)
      if(raw.length<=1600)continue
      const text=`${raw.slice(0,700)}\n[读取结果中段已省略，可按位置复查]\n${raw.slice(-700)}`
      const smaller={...message,content:[{type:'text',text}]}
      const saved=bytes(message)-bytes(smaller)
      if(saved<=0)continue
      row.seq=replace(session,[seq],'tool/result',{...event.data,message:smaller}).seq
      row.message=smaller
      size-=saved
    }
  }
  shortenReads(0,current)
  // Fold old Mentor exchanges as units, never dropping half of a tool pair
  // or folding the active prompt. Leave host system/developer updates alone.
  if(size>CONTEXT_LIMIT){
    for(let i=0;i<current&&size>target;){
      const start=i++,first=rows[start].message
      let note
      if(isNote(first)){
        // Bound the excerpts themselves over repeated compactions.
        while(i<current&&isNote(rows[i].message))i++
        if(i===start+1)continue
        note=historyNote(`更早交流已省略。\n${textOf(rows[i-1].message)}`)
      }else{
        if(first?.role!=='user'||first.source.kind!=='user'||!textOf(first).startsWith('Mentor 005.'))continue
        while(i<current&&rows[i].message?.role!=='user')i++
        const reply=rows[i-1].message
        if(reply?.role!=='assistant'||reply.content.some(b=>b.type==='tool-call')||
          rows.slice(start+1,i).some(r=>!['assistant/message','tool/result'].includes(r.event.type)))continue
        const input=textOf(first).split('\n').at(-1)
        note=historyNote(`先前交流摘录（仅作背景）：\n${excerpt(input,440)}\n答复：${excerpt(textOf(reply),440)}`)
      }
      const group=rows.slice(start,i)
      const saved=bytes(group.map(r=>r.message))-bytes([note])
      if(saved<=0)continue
      replace(session,group.map(r=>r.seq),'user/message',note)
      size-=saved
    }
  }
  if(size>CONTEXT_LIMIT)shortenReads(current+1,rows.length)
  return inputBytes({...request,messages:session.deriveMessages()})<=CONTEXT_LIMIT
}

// A loop request is already frozen at llm/stream. Short-circuit it *before*
// the adapter, then let the host reconstruct that exact step from the log.
// No second followup, replay of tools, or retry of a provider failure.
export function guardInputs(ctx){
  const experts=new Map()
  ctx.on('llm/stream',(request,next)=>{
    const op=experts.get(request.sessionId)
    if(!op||inputBytes(request)<=CONTEXT_LIMIT)return next()
    const {session}=op.agent
    const actual=session.deriveMessages()
    if(!op.packetId||!Object.isFrozen(request)||request.messages.length!==actual.length||
      !actual.every((m,i)=>m===request.messages[i]))throw new ContextLimit()
    const failure={code:`MENTOR5_LOCAL_SIZE_${randomUUID()}`,message:limitMessage}
    op.blocked={code:failure.code,request}
    return (async function*(){yield {type:'finish',reason:{kind:'error',failure}}})()
  })
  ctx.on('agent/request-error',async({agent,signal,failure,step},next)=>{
    const op=experts.get(agent.id)
    if(!op?.blocked||op.agent!==agent||op.blocked.code!==failure.code)return next()
    const {request}=op.blocked
    delete op.blocked
    signal.throwIfAborted();op.signal.throwIfAborted();op.verify()
    // At most one rebuild of an unsent step. Further tool steps may also
    // generate a large result and will each get their own size check.
    if(op.rebuilt!==step&&compactHistory(agent.session,op.packetId,request)){
      op.rebuilt=step
      return {kind:'retry'}
    }
    retirePacket(agent.session,op.packetId)
    op.overflow=failure.code
  })
  return experts
}
