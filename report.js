import {taskExcerpt} from './complexity.js'
import {createUsageMeter} from './protocol.js'

const brief=(text,n)=>taskExcerpt(text,n).replace(/[\s\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/gu,' ').trim()
function duration(ms){
  const s=Math.max(0,Math.floor(ms/1000))
  return s<1?'不足 1 秒':s<60?`${s} 秒`:`${Math.floor(s/60)} 分 ${s%60} 秒`
}

// One operation may contain several model requests. Only the latter contribute
// to the usage meter. Never store prompts, tool results or the event stream.
// A role may switch models within one collaboration, so each route gets its
// own line with the model label supplied by the caller.
export function usageLines(role,agent,from=0,label){
  if(!agent)return [`${role}：暂无记录`]
  try{
    const meter=createUsageMeter()
    meter.record({role,sessionId:agent.id,...agent.model.current(),events:agent.session.snapshotEvents(from)})
    const entries=meter.snapshot()
    if(!entries.length)return [`${role}：暂无记录`]
    const groups=new Map()
    for(const entry of entries){
      const provider=typeof entry.provider==='string'?entry.provider:''
      const model=typeof entry.model==='string'?entry.model:''
      const key=provider+'\u0000'+model
      let group=groups.get(key)
      if(!group){
        group={provider,model,knownUsageCalls:0,unknownUsageCalls:0,inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}
        groups.set(key,group)
      }
      for(const field of ['knownUsageCalls','unknownUsageCalls','inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens']){
        group[field]+=Number.isFinite(entry[field])?entry[field]:0
      }
    }
    return [...groups.values()].map(group=>{
      const fields=[]
      if(group.knownUsageCalls){
        fields.push(`入 ${group.inputTokens} / 出 ${group.outputTokens}`,`缓存读 ${group.cacheReadTokens}`)
        if(group.cacheWriteTokens)fields.push(`缓存写 ${group.cacheWriteTokens}`)
      }
      if(group.unknownUsageCalls)fields.push(`${group.unknownUsageCalls} 笔未上报`)
      let name=typeof label==='function'?label(group.provider,group.model):group.model
      if(typeof name!=='string'||!name)name=group.model||group.provider||'未知模型'
      return `${role} · ${name}：${fields.join(' · ')||'暂无记录'}`
    })
  }catch{return [`${role}：用量不可用`]}
}

export function createStats(step,now=Date.now){
  const start=now(), issues=new Map(), reasons=[]
  let waiting=0, since=null, manual=0, auto=0, answers=0, reviews=0, plans=0, updates=0, proposals=0, redrafts=0, amendments=0
  const times={direction:0,plan:0,answer:0,review:0}
  let active
  function begin(kind,automatic){
    active=kind
    since=now()
    if(kind==='review')reviews++
    if(kind==='answer'){
      if(automatic)auto++;else manual++
      return manual+auto
    }
  }
  function end(){
    if(since!==null){const ms=Math.max(0,now()-since);waiting+=ms; times[active]+=ms}
    since=null
  }
  function unsubmitted(){if(active==='review'&&since!==null)reviews--}
  // An ordinal reference is the only merge signal. Equal labels, paths or
  // error codes alone don't prove two obstacles are the same.
  function accepted(op,result){
    if(op==='start')plans++
    if(op==='update')updates++
    if(op==='plan')proposals++
    if(result?.verdict==='REPLAN')redrafts++
    if(result?.verdict==='AMEND'||(op==='review'&&result?.amended))amendments++
    if(op!=='ask')return
    answers++
    const id=manual+auto, tag=result.issue
    if(Number.isSafeInteger(tag)&&tag>0&&tag<id){
      const group=issues.get(tag)
      if(group){group.count++;issues.set(id,group)}
    }else if(typeof tag==='string'&&tag.length<=64){
      const label=brief(tag,32)
      if(label)issues.set(id,{label,count:1})
    }
  }
  function rejected(feedback){reasons.push(brief(feedback,130))}
  function lines(reason,revisions,final){
    const at=now(), elapsed=at-start, wait=waiting+(since===null?0:Math.max(0,at-since))
    const n=manual+auto
    const rows=[`${reason}${step?` · 第 ${step} 步`:''}`,
      `历时 ${duration(elapsed)} · 等待专家 ${duration(wait)}`,
      `方向审议 ${plans} 次${updates?` · 需求更新 ${updates} 次`:''} · 方案审议 ${proposals} 次`,
      `专家修订 ${amendments} 次 · 要求重拟 ${redrafts} 次`,
      `求助 ${n} 次（主动 ${manual} / 自动 ${auto}）`,
      `验收 ${reviews} 次 · 返工 ${revisions} 次`]
    if(final)rows.push(`等待：方向 ${duration(times.direction)} / 方案 ${duration(times.plan)} / 咨询 ${duration(times.answer)} / 验收 ${duration(times.review)}`)
    if(final&&answers<n)rows.push(`其中 ${n-answers} 次求助未收到有效答复`)
    const repeats=[...new Set(issues.values())].filter(g=>g.count>1).sort((a,b)=>b.count-a.count)
    if(repeats.length){
      rows.push('\n重复受阻点（专家标注）',...repeats.slice(0,6).map(g=>`· ${g.label} ×${g.count}`))
      if(repeats.length>6)rows.push(`另有 ${repeats.length-6} 个重复受阻点`)
    }
    if(revisions&&reasons.length)rows.push('\n返工原因',...reasons.slice(0,revisions).map((s,i)=>`${i+1}. ${s}`))
    if(reasons.length>revisions)rows.push(`末次退回：${reasons.at(-1)}`)
    return rows
  }
  return {begin,end,unsubmitted,accepted,rejected,lines}
}

// Persist only the last finished text report per conversation. Writes are
// ordered but never awaited by the agent or its teardown.
export function reportArchive(storage){
  const pending=new Map(), key='mentor5.lastReport'
  function save(id,{phase,details}){
    const write=Promise.resolve(pending.get(id)).then(()=>storage()?.session(id).set(key,{phase,details:[...details]}))
      .catch(()=>{}).finally(()=>{if(pending.get(id)===write)pending.delete(id)})
    pending.set(id,write)
  }
  async function restore(id,view){
    if(!id||view.details.length||view.mode==='active'||view.mode==='wrong')return view
    try{
      await pending.get(id)
      const saved=await storage()?.session(id).get(key)
      if(typeof saved?.phase!=='string'||!Array.isArray(saved.details)||!saved.details.every(x=>typeof x==='string'))return view
      const keep=view.mode==='pending'||view.phase.startsWith('未启动')
      return {...view,phase:keep?view.phase:saved.phase,details:keep?[`上次：${saved.phase}`,...saved.details]:saved.details}
    }catch{return view}
  }
  return {save,restore}
}
