import {reviewMaterial, reviewText, MaterialError} from './evidence.js'

// One state machine per collaboration, never per expert session. Commit only
// after the awaited operation has returned and its cancellation check passed.
export const LIMITS = Object.freeze({revisions:2, updates:3, redrafts:1})
export class SupersededDirection extends Error {}
export class RevisionLimit extends Error {}
const text=(value,label)=>{
  if(typeof value!=='string'||!value.trim())throw Error(`缺少${label}`)
  return value.trim()
}
const lines=(value,label)=>{
  if(!Array.isArray(value)||!value.length)throw Error(`缺少${label}`)
  return value.map(x=>text(x,label))
}
// Review depth is independent of the authority to implement. Only an
// engineering plan may be used by the session to issue a write grant.
export const approvedRoute=s=>!!s.direction&&(!!s.plan||s.mode==='research'&&!s.full)&&
  ['investigating','working','revise','passed'].includes(s.phase)

const unique=items=>[...new Set(items)]
function checklist(checks,direction){
  return unique([...checks,...(direction.checks??[])]).map((text,i)=>({id:`C${i+1}`,text}))
}

// No free-form deletion. Untouched criteria survive; a duplicate may only
// point to a surviving item. The task and original messages are separate.
function amendChecks(list,result){
  const byId=new Map(list.map(c=>[c.id,c.text])), touched=new Set(), merged=new Set()
  for(const edit of result.checkEdits??[]){
    if(!byId.has(edit.id)||touched.has(edit.id))throw Error('未知或重复的验收点编号')
    touched.add(edit.id)
    if(edit.sameAs){
      if(edit.id===edit.sameAs||!byId.has(edit.sameAs))throw Error('合并目标无效')
      merged.add(edit.id)
    }else byId.set(edit.id,text(edit.text,'修正后的验收点'))
  }
  for(const edit of result.checkEdits??[]){
    if(merged.has(edit.sameAs))throw Error('验收点不能循环或链式合并')
  }
  const final=new Map()
  for(const [id,text] of byId)if(!merged.has(id)&&!final.has(text))final.set(text,id)
  let n=list.length
  for(const text of result.checks??[])if(!final.has(text))final.set(text,`C${++n}`)
  return {checks:[...final.keys()],checkIds:[...final.values()]}
}

export function createTask(askExpert,{goal='',context}={}){
  let s={phase:'idle',task:goal,direction:null,plan:null,consultations:0,revisions:0,
    mode:null,full:false,userChanges:[],
    updates:0,redrafts:0,version:0,planVersion:0,feedback:null,canceled:false}
  let busy=false
  function snapshot(){return structuredClone(s)}
  function invalidate(){delete s.evidence;if(s.phase==='passed')s.phase=s.plan?'working':s.direction?'investigating':'consulting'}
  function cancel(){s.canceled=true;s.phase='canceled'}
  function markFailed(){if(!s.canceled)s.phase='failed'}
  function assert(ok,message){if(!ok)throw Error(message)}
  async function run(op,input,signal,preparedReport){
    assert(!busy,'操作尚未结束')
    assert(!s.canceled&&s.phase!=='failed','协作已结束')
    signal?.throwIfAborted()
    const direction=op==='start'||op==='update'
    const base={task:s.task,version:s.version,mode:s.mode,full:s.full,userChanges:s.userChanges,...(context?{context}:{})}
    let kind,payload,material
    if(direction){
      assert(op==='update'||!s.mode||s.phase==='direction-replan','方向已提交；目标有变请用 update')
      const mode=input.mode??s.mode??'engineering'
      assert(['engineering','research'].includes(mode),'未知审议模式')
      assert(s.mode!=='engineering'||mode==='engineering','工程协作不能降级跳过方案')
      if(op==='update'&&s.updates>=LIMITS.updates){markFailed();throw Error('已达需求变更上限')}
      kind='direction'
      const upgradeFromResearch=s.mode==='research'&&mode==='engineering'
      if(upgradeFromResearch)assert(op==='update'&&input.additions?.length,'缺少用户新增的实施要求')
      payload={...base,task:text(input.task,'任务目标'),mode,full:mode==='engineering'||s.full||input.full===true,
        ...(upgradeFromResearch?{upgradeFromResearch:true}:{}),
        userChanges:input.additions?[...s.userChanges,...input.additions]:s.userChanges,
        direction:input.direction||'方向未明，请先提出调查路线',version:s.version+1}
    }else if(op==='plan'){
      assert(s.direction&&s.phase!=='direction-replan','先调用 mentor5_start 审方向')
      kind='plan'
      const checks=lines(input.checks,'验收点')
      payload={...base,full:true,direction:{...s.direction,checks:undefined},proposal:{facts:text(input.facts,'调查事实'),steps:lines(input.steps,'目标'),
        checklist:checklist(checks,s.direction)}}
    }else if(op==='ask'){
      kind='answer';payload={...base,question:text(input.question,'问题')}
    }else if(op==='review'){
      assert(approvedRoute(s)||!s.mode&&['idle','consulting','revise'].includes(s.phase),'尚未批准方案，不能验收')
      text(input.summary,'成果')
      material=preparedReport??reviewMaterial(input)
      const route=s.plan?{...s.direction,checks:undefined}:s.direction
      kind='review';payload={...material.fields,...base,direction:route,plan:s.plan,
        revision:s.revisions,...(s.phase==='revise'&&s.feedback?{previousFeedback:reviewText(s.feedback).slice(0,600)}:{})}
    }else throw Error('未知操作')
    if(JSON.stringify(payload).length>12000)throw new MaterialError(kind==='review'?
      '送审材料含方案超过 12000 字符，请精简汇报或仅补变化':'材料超过 12000 字符，请精简后重新提交')
    if(material){invalidate();s.evidence=material.display}
    busy=true
    try{
      const result=await askExpert(kind,payload,signal)
      signal?.throwIfAborted()
      assert(!s.canceled,'协作已取消')
      assert(result?.kind===kind,'专家返回阶段不符')
      if(kind==='answer'){
        text(result.answer,'专家答复');s.consultations++
        if(s.phase==='idle')s.phase='consulting'
        return result
      }
      if(kind==='review'){
        text(result.summary,'验收结论')
        if(result.verdict==='PASS'){
          s.phase='passed';s.feedback=null
        }
        else{
          assert(result.verdict==='REVISE','无效成果裁定')
          if(s.revisions>=LIMITS.revisions)throw new RevisionLimit('已达返工上限')
          s.feedback=text(result.feedback,'返修要求');s.revisions++;s.phase='revise'
        }
        return result
      }
      assert(['APPROVE','AMEND','REPLAN'].includes(result.verdict),'未收到审议结论')
      if(payload.upgradeFromResearch){
        const quote=result.implementationRequest
        assert(result.implementationAuthorized===true&&typeof quote==='string'&&quote.trim()&&input.additions.at(-1)===quote,
          '未核实用户最新实施要求，未转工程；请先向用户确认。')
      }
      if(op==='update')s.updates++
      if(direction){
        s.task=payload.task;s.version++;s.direction=null;s.mode=payload.mode
        s.userChanges=payload.userChanges
      }
      s.full=payload.full
      s.plan=null;s.feedback=null;delete s.evidence
      if(result.verdict==='REPLAN'){
        if(s.redrafts>=LIMITS.redrafts)throw Error('重拟后仍有分歧，请用户决定')
        s.redrafts++;s.phase=direction?'direction-replan':'plan-replan';s.feedback=result.summary
        return result
      }
      if(direction){
        const {implementationRequest,implementationAuthorized,...decision}=result
        s.direction=result.verdict==='AMEND'?decision:{...decision,proposal:input.direction}
        s.phase='investigating'
      }else{
        const {steps,checklist}=payload.proposal
        s.plan={version:++s.planVersion,summary:result.summary,verdict:result.verdict,
          steps:result.verdict==='AMEND'&&result.steps?lines(result.steps,'修订步骤'):steps,
          ...amendChecks(checklist,result)}
        s.phase='working'
        return {kind:'plan',mode:s.mode,...s.plan}
      }
      return {...result,mode:s.mode,full:s.full}
    }catch(error){
      // A local size refusal is not an expert decision. Do not publish a
      // blocked review draft as evidence or revive an earlier PASS.
      if(error instanceof MaterialError){if(material)delete s.evidence}
      else if(!signal?.aborted&&!(error instanceof SupersededDirection)&&(kind!=='answer'||s.phase==='idle'))markFailed()
      throw error
    }finally{busy=false}
  }
  return {run,snapshot,invalidate,cancel,markFailed,get busy(){return busy},get canceled(){return s.canceled}}
}
