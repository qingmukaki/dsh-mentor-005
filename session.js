import { randomUUID, createHash } from 'node:crypto'
import { adviser, eligible } from './adviser.js'
import { definitions } from './tools.js'
import { createTask, approvedRoute, SupersededDirection, RevisionLimit } from './task.js'
import { createStallWatch } from './stall.js'
import { createStats, usageLines } from './report.js'
import { createTracker, GATE_LABELS, humanText, taskExcerpt, taskContext, proposalExcerpt, isMentorTool } from './complexity.js'
import { describeError } from './protocol.js'
import { createPicker, expertActions } from './picker.js'
import {mayChangeState,currentGrant,grantBinding} from './gate.js'
import {MaterialError, reviewMaterial, reviewText, reviewHint} from './evidence.js'
import {ContextLimit} from './context.js'

const human=m=>m?.source?.kind==='user'
const notice=text=>({id:randomUUID(),role:'user',source:{kind:'mentor5',form:'notice',summary:'专家协作'},content:[{type:'text',text}]})
const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const reasonOf=value=>taskExcerpt(value,90).replace(/[\s\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/gu,' ')
const plain=m=>(m?.content??[]).filter(c=>c.type==='text').map(c=>c.text).join('\n')
// The extra character is an overflow marker, never part of a submitted excerpt.
const candidateText=raw=>reviewText(raw).slice(0,12001)
const wake=(a,text)=>a.status==='running'?a.inject(notice(text)):a.followup(notice(text))
const goalOf=m=>taskExcerpt(humanText(m)) || '任务含非文字材料，请执行者补充目标，证据不全不得通过。'
// A display excerpt is never a substitute for a new requirement. Keep a
// sentinel, not raw sensitive text, if we cannot forward every text block.
function syncAddition(message){
  if(message.content?.some(b=>b.type!=='text'||typeof b.text!=='string'))return null
  const text=humanText(message).trim()
  return text&&text.length<=1600&&taskExcerpt(text,1600)===text?text:null
}
const needsMerge='新要求尚未完整同步，旧批准已失效。请核对完整原文和附件，用 mentor5_start(update=true) 提交完整合并目标及方向；无法确定时先问用户。'
const amended=result=>result?.verdict==='PASS'&&typeof result.correction==='string'&&result.correction.length>0
const pendingSuffix=result=>result?.pendingUserChecks?.length?' · 待用户确认：'+result.pendingUserChecks.join('；'):''
const verdictLine=result=>`${amended(result)?'AMEND 修正通过':result.verdict} · ${result.summary}${amended(result)?' · 更正：'+reviewText(result.correction):''}${pendingSuffix(result)}`
const finishReviewLabel=(result,audit=false)=>{
  if(amended(result))return result.pendingUserChecks?.length?'AMEND · 已核部分通过，仍待用户确认':'AMEND · 修正通过'
  if(result.pendingUserChecks?.length)return 'PASS · 已核部分通过，仍待用户确认'
  return audit?'PASS · 复核通过':'PASS · 已通过'
}
const workflow=s=>s.mode==='engineering'?'工程协作':s.mode==='research'?s.full?'调研协作（三审，只读）':'调研协作（只读）':null
const afterDirection=result=>result.verdict==='REPLAN'?'方向待重拟，未获实施权。按意见重拟方向。':
  '调查阶段，未获实施权。可正常取材、跑查询和临时验证脚本，遵守宿主权限；工具可调用不等于获准正式实施。'+
  (result.mode==='research'&&!result.full?'只读调查后用 mentor5_review 送审，可主动加审调查方案。':'调查后用 mentor5_plan 送审方案。')
function operationStage(op,mode){
  if(op==='review')return mode==='audit'?'事后复核':'终审'
  if(op==='plan')return '方案审议'
  if(op==='start'||op==='update')return '方向审议'
  if(op==='ask')return '专家咨询'
  return '专家操作'
}
function isTimeoutAbort(signal,error){
  const timed=value=>!!value&&(value.name==='TimeoutError'||value.code==='ETIMEDOUT')
  return [signal?.reason,error,error?.cause].some(timed)
}
function matchesActive(j,ref){
  if(!/^#?\d{1,12}$/.test(ref))return false
  const id=Number(ref.replace(/^#/,''))
  return [j.link?.id,j.prior?.id].some(n=>n&&Number(n)===id)
}
const stages={consulting:'自由答疑',investigating:'方向已审 · 调查中',working:'方案已审 · 执行中',revise:'待返修',passed:'待交付',idle:'准备中',failed:'未完成',canceled:'已取消',
  'direction-replan':'方向待重拟','plan-replan':'方案待重拟'}

// Reporting must never change a tool result, hold up a turn or prevent cleanup.
function record(fn){try{return fn()}catch{}}

export function attach(ctx,parent,onDispose,experts,archive,book,history){
  const scope=parent.ctx, tools=scope.get('tools'), tracker=createTracker(), regs=[]
  const selected=eligible(parent,ctx)
  let disposed=false, auto=true, blocked=false, startSeq=parent.session.seq
  let job, latest, pending, key=randomUUID(), confirmUntil=0, candidate='', lastUser, lastCompleted=false
  let mutations=0, previousAudit='', previousResult='', legacy=false, launching=false, currentStep=0
  const picker=createPicker(book,parent.id,()=>job&&!job.closing?job.expert:null)
  let directory, previousAnswer='', proposal='', wave=0, required='', reminded=false, opening=false
  const calls=new Map(), results=new Set()
  const queued=()=>parent.inbox.nextTurn.some(human)||parent.inbox.nextStep.some(human)
  const auditKey=()=>fingerprint([lastUser?.id,candidate,mutations])
  const past=parent.session.snapshotEvents()
  const previous=past.findLast(e=>e.type==='user/message'&&human(e.data))
  const end=past.findLast(e=>e.type==='turn/end')
  if(previous && end?.seq>previous.seq && end.data.reason.kind==='completed'){
    lastUser=previous.data
    const raw=plain(past.findLast(e=>e.type==='assistant/message' && e.seq>previous.seq && e.seq<end.seq)?.data.message)
    candidate=candidateText(raw)
    proposal=proposalExcerpt(raw)
    lastCompleted=!!candidate
  }
  function touch(){key=randomUUID();confirmUntil=0;picker.close();directory=undefined}
  function check(){if(disposed || !selected || !eligible(parent,ctx))throw Error('仅供本地顶层对话使用')}
  function clearPending(){if(pending)clearTimeout(pending.timer);pending=undefined;touch()}
  function report(j,label){
    const s=j.task.snapshot()
    const busy={start:'方向审议中',plan:'方案审议中',ask:'专家答疑中',update:'更新方向中',review:'成果验收中'}
    const phase=label || (j.paused?'已暂停':busy[j.busy]|| (j.dirty?'需求待同步':s.mode==='research'&&s.phase==='working'?'方案已审 · 只读调查':stages[s.phase]))
    const details=record(()=>j.stats.lines(j.reason,j.standalone?0:s.revisions,!!label))??['协作统计暂不可用']
    const path=(!label&&j.proposed)||s
    const mode=workflow(path)??(j.standalone?'独立复核':'自由答疑')
    const route=path.mode==='engineering'?'方向 → 实施方案 → 验收':path.mode==='research'?
      path.full?'方向 → 调查方案 → 验收':'方向 → 验收 · 无需方案':j.standalone?'仅复核成果':'不改变审批'
    const next=j.dirty?'合并最新要求':s.phase==='direction-replan'?'重拟方向':s.phase==='plan-replan'?'重拟方案':
      s.phase==='revise'?'按意见修正后复审':s.phase==='passed'?'交付':!s.direction?'按需追问':s.full&&!s.plan?'提交方案':'提交成果验收'
    details.unshift(`协作模式：${mode} · ${route}`,`介入原因：${j.proposed?.reason||j.why||(j.standalone?'需要核对结论':'主动咨询')}`,
      ...j.transitions.map(t=>'模式变化：'+t),...(!label&&!j.paused&&!j.busy?[`下一步：${next}`]:[]),
      label?'协作结束，无有效实施权。':j.busy||queued()?'审议或同步期间不得实施。':authority(j,s))
    if(j.link)details.push(`协作 #${j.link.id}${j.prior?` · 续接 #${j.prior.id}`:' · 新专家'}${j.link.durable?'':' · 临时索引'}`)
    if(j.linkWarning)details.push(j.linkWarning)
    if(j.paused&&j.reminded==='context')details.push('专家上下文超限，尚未验收。恢复后可精简材料重交。')
    if(s.direction&&!j.dirty)details.push(`方向 ${s.direction.verdict} · ${taskExcerpt(s.direction.summary,130)}`)
    if(s.plan&&(s.mode==='research'||j.grant)&&!j.dirty){
      details.push(`\n方案 v${s.plan.version} ${s.plan.verdict} · ${taskExcerpt(s.plan.summary,130)}`)
      details.push((s.plan.verdict==='AMEND'?'修订：':'范围：')+taskExcerpt(s.plan.steps.join('；'),240))
      const perCheck=Math.min(120,Math.floor(1200/s.plan.checks.length))
      details.push('必验：',...s.plan.checks.map((c,i)=>`${s.plan.checkIds[i]} ${taskExcerpt(c,perCheck).replace(/\s+/g,' ')}`))
    }
    if(j.assist==='blocked'&&j.busy!=='ask')details.push('最近自动咨询未收到有效建议')
    if(j.result?.verdict==='PASS'&&s.phase==='passed'&&!j.dirty&&(!label||label.startsWith('PASS')||label.startsWith('AMEND'))){
      details.push(`\n验收结论：${amended(j.result)?'AMEND 修正通过 · ':''}${taskExcerpt(j.result.summary,150).replace(/\s+/g,' ')}`)
      if(amended(j.result))details.push('更正：'+reviewText(j.result.correction))
      if(j.result.pendingUserChecks?.length)details.push('待用户确认：'+reviewText(j.result.pendingUserChecks.join('；')))
    }
    details.push('\nToken 用量（介入后）',...usageLines('执行',parent,j.from,book.label),...usageLines('专家',j.adviser.agent,j.adviser.usageFrom,book.label))
    if(s.evidence&&!j.dirty)details.push('\n本次送审材料（以专家裁定为准）',s.evidence)
    return {phase,details}
  }
  function finish(j,label){
    if(j.closing)return j.closing
    j.epoch++;j.stop.abort();blocked=true;touch()
    latest=report(j,label);j.grant=null;j.lastDecision=null
    j.closing=Promise.resolve().then(async()=>{
      await j.pending?.catch(()=>{})
      try{await j.adviser.dispose()}catch{latest.details.push('专家释放异常')}
      finally{record(()=>archive.save(parent.id,latest));if(job===j)job=undefined;touch()}
    })
    return j.closing
  }
  function begin(reason,goal,mode,expert,prior,context){
    const advisor=adviser(ctx,parent,experts,expert,prior)
    void book.loadLabel(parent.model.current())
    const j={adviser:advisor,expert:{provider:expert.provider,model:expert.model,
      ...(expert.reasoningEffort?{reasoningEffort:expert.reasoningEffort}:{})},reason,goal,mode,from:parent.session.seq,
      stats:createStats(parent.status==='running'?currentStep:0),
      paused:false,epoch:0,dirty:false,busy:'',reviews:0,stop:new AbortController(),accepted:new Set(),extra:[],reminded:false,
      watch:createStallWatch(),assist:'',prior,asked:new Set(),source:context?lastUser?.id:undefined,transitions:[]}
    j.task=createTask(async(kind,payload,signal)=>{
      // Local validation failures must not spend a review or a repair round.
      if(kind==='review'){
        if(j.reviews>=3)throw Error('已达验收上限')
        j.hash='';j.result=null;j.reviews++
      }
      const epoch=j.epoch, number=record(()=>j.stats.begin(kind,j.automatic))
      try{
        const value=await advisor.request(kind,payload,signal,number)
        signal.throwIfAborted()
        // A follow-up can arrive while this request is in flight, before the
        // host commits user/message. Do not promote a stale research task.
        if(payload.upgradeFromResearch&&(queued()||epoch!==j.epoch)){
          j.grant=null;j.dirty=true
          throw new SupersededDirection('升级期间用户要求已变化，保留只读，请合并最新要求后再审方向。')
        }
        // The last REVISE can end the task before task.run returns a value.
        if(epoch===j.epoch&&value.verdict==='REVISE')record(()=>j.stats.rejected(value.feedback))
        return value
      }catch(error){
        if(kind==='review'&&error instanceof MaterialError){j.reviews--;record(()=>j.stats.unsubmitted())}
        throw error
      }finally{record(()=>j.stats.end())}
    },{goal,context})
    job=j;touch();return j
  }
  async function link(j){
    if(j.link||j.linkWarning||!j.adviser.agent)return
    if(!ctx.get('sessionPersistence')){j.linkWarning='宿主未启用持久化，无法续接';return}
    try{
      j.link=await history.add(parent.id,{goal:j.goal,expert:j.expert,source:j.source,from:j.prior?.id,
        child:j.adviser.agent.id,access:j.adviser.access})
    }catch{j.linkWarning='无法保存协作索引，未覆盖原记录'}
  }
  function evidence(){
    const {metrics:m}=tracker.metrics()
    const refs=tracker.evidence(10).filter(v=>v.startsWith('file ')||v.startsWith('url ')).map(v=>v.slice(0,110))
    return taskExcerpt(`工具 ${m.calls} 次，失败 ${m.failures} 次。线索（不等同验证结果）：${refs.join('；')}`,1200)
  }
  const observedFiles=()=>tracker.changedFiles(12).map(x=>x.slice(0,140))
  function invalidate(j){j.epoch++;j.task.invalidate();j.hash='';touch()}
  function grantDescription(state){
    const action=state.phase==='revise'?'仅限原范围返修':state.phase==='passed'?'待交付，再改须复审':'按本版步骤实施'
    return `实施权：工程方案 v${state.plan.version}，${action}。不得超出用户授权和批准步骤；越界先重审，宿主权限不变。`
  }
  function revokeGrant(j){
    j.grant=null;j.lastDecision=null;j.hash='';j.result=null
    invalidate(j)
  }
  function verifyGrant(j,state){
    if(!grantBinding(j,state))return false
    try{j.adviser.verify();return true}catch{revokeGrant(j);return false}
  }
  function grantApproved(j,state){return grantBinding(j,state)&&verifyGrant(j,state)}
  function grantCurrent(j,state){return currentGrant(j,state,wave)&&verifyGrant(j,state)}
  function checkRoute(j){
    if(!j||j.paused)return
    const state=j.task.snapshot()
    if(grantBinding(j,state))verifyGrant(j,state)
  }
  function authority(j,state){
    if(j.dirty)return '实施权：已失效，须同步并重新审议。'
    if(j.paused)return '实施权：暂停。'
    if(!grantBinding(j,state))return '实施权：未授予。'
    if(!verifyGrant(j,state))return '实施权：未授予。'
    if(!currentGrant(j,state,wave))return `实施权：工程方案 v${state.plan.version}，下一步生效。`
    return grantDescription(state)
  }

  // Automatic and panel operations use the same policy / approval pipeline as
  // model tools. A private one-shot id binds the validated call to its origin.
  const invocations=new Map()
  async function dispatch(op,args,signal,reason,mode,sourceId,changes){
    const first=op==='start'&&mode!=='restart'||mode==='audit'
    if(first&&launching)throw Error('已经提交启动请求')
    if(first){launching=true;touch()}
    const id=randomUUID(), request={reason,mode,sourceId,changes,turn:startSeq}
    invocations.set(id,request)
    try{
      const name='mentor5_'+(op==='update'?'start':op)
      const input=op==='update'?{...args,update:true}:args
      const batch=await ctx.tools.execute({agent:parent,signal,calls:[{id,name,type:'tool-call',arguments:JSON.stringify(input)}]})
      if(!request.value||batch.results[0]?.result?.isError){
        if(request.materialError)throw request.materialError
        const why=typeof request.error==='string'?request.error:''
        if(!job&&!blocked&&first){blocked=true;latest={phase:`未启动 · ${why?taskExcerpt(why,80):'权限、请求或模型不可用'}`,details:[]};touch()}
        throw Error(why||'专家调用未完成')
      }
      return request.value
    }finally{invocations.delete(id);if(first){launching=false;touch()}}
  }

  async function run(op,args,signal,reason='执行者主动启动',mode='normal',sourceId,changes){
    check();signal.throwIfAborted()
    if(job?.closing||job?.busy)throw Error('上次操作尚未结束')
    if(op==='start'&&args.update)op='update'
    if(queued())throw Error('新要求待接收，暂缓送审或同步')
    if(!job&&(blocked||legacy))throw Error('本轮协作已结束，禁止重复启动')
    if(!job&&op==='update'){
      if(typeof args.continueFrom!=='string'||!args.continueFrom.trim())
        throw Error('当前没有进行中的协作，update 不能合并旧任务。请去掉 update:true 后重新调用本工具，并用 continueFrom 指定要续接的编号（如 #01）或填 new；需要先查编号可用 mentor5_history。')
      op='start'
      args={...args};delete args.update
    }
    if(!job&&!['start','ask','review'].includes(op))throw Error('请先用 mentor5_start 审议方向')
    const newReplay=op==='update'&&args.continueFrom==='new'&&!job?.prior&&!job?.dirty&&args.task===job?.goal
    if(job&&args.continueFrom&&!matchesActive(job,args.continueFrom)&&!newReplay)throw Error('当前已有专家，不能切换来源；请省略 continueFrom 或使用当前编号')
    if(job?.paused)throw Error('已暂停，请先恢复')
    if(job?.dirty && op!=='update')throw Error('要求已变化，请同步后再送审')
    if(JSON.stringify(args).length>16000)throw new MaterialError('参数超过 16000 字符，请精简')
    if(mode==='stall'&&!auto)throw Error('自动咨询已撤回')
    if(op==='ask'&&args.waitForUser){
      if(!job)throw Error('没有进行中的协作，请直接向用户提问')
      job.paused=job.awaiting=true;invalidate(job);return {kind:'waiting',summary:'请向用户提问，未验收。'}
    }
    let j=job
    if(!j){
      if(opening)throw Error('已有专家启动中')
      opening=true
      const turn=startSeq,user=lastUser
      try{
        const source=args.continueFrom
        if(!source&&mode!=='audit'&&(await history.list(parent.id)).total)throw Error('请先查 mentor5_history，按任务来源指定 continueFrom 编号；独立新任务填 new')
        const prior=source&&source!=='new'?await history.resolve(parent.id,source):undefined
        const selection=prior?await book.requireRoute(prior.expert):await book.requireSelection(parent.id)
        check();signal.throwIfAborted()
        if(job||blocked||legacy||queued()||turn!==startSeq||user!==lastUser)throw Error('回合或任务已经变化，请刷新')
        const original=user&&(parent.status==='running'||mode==='audit')?goalOf(user):''
        const goal=args.task??(original||args.question||reviewText(args.summary))
        const context=taskContext(original,previousAnswer)
        j=begin(required||reason,goal,mode,selection,prior,context)
        if(sourceId)j.source=sourceId
        j.initial={op,args:{...args,continueFrom:undefined}}
        j.why=reasonOf(args.reason)
        required=''
      }finally{opening=false}
    }
    const payload={...args};delete payload.update;delete payload.waitForUser;delete payload.continueFrom;delete payload.reason
    const state=j.task.snapshot()
    let additions=changes
    if(op==='start'||op==='update'){
      payload.mode??=state.mode??'engineering'
      if(state.mode==='engineering'&&payload.mode!=='engineering')throw Error('工程协作不能降级，原范围仍须三审')
      if(op==='update'&&j.dirty&&mode!=='sync'&&j.extra.length&&!j.extra.includes(null)){
        if(j.extra.join('\n').length<=1600)additions=j.extra.slice()
      }
      if(j.dirty&&mode!=='sync'&&!additions&&args.task.trim()===j.goal.trim())throw Error(needsMerge)
      if(state.mode==='research'&&payload.mode==='engineering'&&(op!=='update'||!additions))throw Error('调研不能自行转为实施。先完整同步只读条件，收到用户明确的简短实施要求后再用 update=true 重审工程方向。')
    }
    const questionKey=op==='ask'?fingerprint(args.question.trim().replace(/\s+/g,' ')):null
    if(op==='ask'&&!j.watch.canAsk&&(mode==='stall'||j.asked.has(questionKey)))return {kind:'skipped',summary:'同一问题没有新依据，本次未调用专家。可以提出具体追问。'}
    // The raw user evidence is supplied by the host on the first submission
    // only. Replays hash the same worker input; a new human turn sets dirty.
    const submission=fingerprint([op,payload])
    if(additions)payload.additions=additions
    if(['start','plan','update'].includes(op)){
      if(!j.dirty&&j.lastDecision?.key===submission)return j.lastDecision.result
      if(op==='update'&&!j.dirty&&j.lastDecision?.key===fingerprint(['start',payload]))return j.lastDecision.result
      if(op==='update'&&args.continueFrom&&!matchesActive(j,args.continueFrom))throw Error('当前已有专家，不能切换来源；请省略 continueFrom 或使用当前编号')
      if(op==='start'&&state.mode&&state.phase!=='direction-replan')throw Error('方向已审；加审方案直接调用 mentor5_plan，变更目标用 update')
      if(op==='plan'&&!state.direction)throw Error('先审议方向')
      if(j.decidedAt===wave&&mode!=='sync')throw Error('先阅读当前审议结果，下一步再提交')
      const target=payload.mode??state.mode
      j.proposed={mode:target,full:op==='plan'||target==='engineering'||state.full||payload.full===true,
        reason:reasonOf(args.reason)||(op==='plan'&&!state.full?'主动加审调查方案':state.mode===target?j.why:target==='engineering'?'任务要求实施':'调查方向需要核对')}
      j.task.invalidate();j.grant=null;j.hash='';j.result=null;j.reminded=false;j.lastDecision=null;j.standalone=false
    }
    if(op==='review'){
      if(j.decidedAt===wave)throw Error('先按批准方案执行，下一步再验收')
      if(state.mode==='engineering'&&state.plan&&!grantCurrent(j,state))throw Error('原方案审批已失效，请重新提交方案')
      if(state.mode&&!approvedRoute(state))throw Error(state.direction?'请先完成 mentor5_plan 审议':'请先完成方向审议')
      payload.automatic=mode==='final'||mode==='audit'
      j.standalone=!state.mode
      if(j.standalone&&args.reason)j.why=reasonOf(args.reason)
      if(state.mode||tracker.metrics().metrics.calls){
        // Use the same host observations for explicit and automatic reviews.
        // Preserve the worker's account, including deviations and limitations.
        payload.observations=evidence()
        payload.changedFiles??=observedFiles()
      }
    }
    const epoch=j.epoch, local=new AbortController()
    const sig=AbortSignal.any([signal,local.signal,j.stop.signal,AbortSignal.timeout(op==='review'?180000:120000)])
    j.local=local;j.busy=op;j.automatic=mode==='stall';touch()
    try{
      // Cache by what the expert actually receives, not optional/misplaced
      // version fields. Replaying unchanged material must not spend a repair.
      const report=op==='review'?reviewMaterial(payload,results):undefined
      const hash=report&&fingerprint([j.goal,state.version,state.planVersion,mutations,report.fields])
      if(report&&j.hash===hash&&j.result)return j.result
      j.pending=j.task.run(op,payload,sig,report)
      const result=await j.pending
      sig.throwIfAborted()
      if(j!==job||epoch!==j.epoch){j.task.invalidate();throw Error('当前结果已经过时')}
      await link(j)
      sig.throwIfAborted()
      if(j!==job||epoch!==j.epoch){j.task.invalidate();throw Error('本次审批已过期')}
      record(()=>j.stats.accepted(op,result))
      if(op==='ask'){
        if(j.watch.canAsk)j.asked.clear()
        j.asked.add(questionKey)
        j.watch.consulted()
        return {kind:'answer',answer:result.answer}
      }
      j.watch.reset()
      if(op==='update'||op==='start'){j.watch=createStallWatch();j.asked.clear();j.sync=false;j.dirty=false;j.extra=[];j.goal=args.task;j.hash='';j.result=null}
      if(['start','plan','update'].includes(op)){
        j.decidedAt=wave
        j.lastDecision={key:submission,result}
        const next=j.task.snapshot()
        if(op==='plan'&&['APPROVE','AMEND'].includes(result.verdict)&&next.mode==='engineering'&&!queued())j.grant={wave,version:next.version,plan:next.plan.version}
        if(workflow(next)!==workflow(state)){
          const from=workflow(state)??(state.phase==='consulting'?'自由答疑':['passed','revise'].includes(state.phase)?'独立复核':null)
          const reason=j.proposed.reason
          if(from)j.transitions.push(`${from} → ${workflow(next)} · ${reason}`)
          if(!j.why)j.why=reason
        }
      }
      if(op==='review'){j.result=result;j.hash=hash;j.decidedAt=wave;j.reminded=false}
      return result
    }catch(e){
      const snapshot=j.task.snapshot()
      const stage=operationStage(op,mode)
      const timedOut=isTimeoutAbort(sig,e)
      const paused=j.paused
      const canceled=!!snapshot.canceled
      const userCanceled=!timedOut&&!paused&&signal.aborted
      const aborted=timedOut||sig.aborted
      const reason=timedOut?`${stage}超时`:userCanceled?'用户取消':canceled?'已取消':sig.aborted?'专家操作中断':taskExcerpt(describeError(e),100)
      if(e instanceof MaterialError&&!aborted&&!paused&&!j.closing){
        // An unapproved initial request has nothing to resume automatically.
        // Release it without blocking a corrected submission in this turn.
        if(snapshot.phase==='idle'&&j===job){
          await j.adviser.dispose()
          if(j===job)job=undefined
        }
        throw e
      }else if(!paused&&!j.closing&&(aborted||['failed','idle'].includes(snapshot.phase))){
        const label=e instanceof RevisionLimit&&!aborted?'REVISE · 已达返工上限':`未完成 · 未验收 · ${reason}`
        await finish(j,label)
      }
      if(paused||canceled||aborted){
        if(paused)throw Error('专家协作已暂停，未完成，未验收')
        if(canceled)throw Error('专家协作已取消，未验收')
        if(timedOut)throw Error(`${stage}超时，未验收`)
        if(userCanceled)throw Error('用户取消，未验收')
        throw Error('专家操作中断，未验收')
      }
      throw e
    }finally{j.busy='';j.pending=undefined;j.local=undefined;j.proposed=undefined;touch()}
  }

  function registerTools(){
    for(const def of definitions(async(op,args,exec)=>{
      if(exec.agent!==parent)throw Error('会话不匹配')
      if(op==='history')return JSON.stringify(await history.list(parent.id,args))
      if(op==='start'&&!args.update && pending)clearPending()
      const request=invocations.get(exec.callId)
      if(request&&request.turn!==startSeq)throw Error('回合已变更')
      if(!request&&launching&&op==='start')throw Error('已经提交启动请求')
      try{
        const result=await run(op,args,exec.signal,request?.reason,request?.mode,request?.sourceId,request?.changes)
        if(request)request.value=result
        let out=result
        if(result.kind==='direction')out={...result,next:afterDirection(result)}
        if(result.kind==='plan'){
          const state=job.task.snapshot()
          const next=result.verdict==='REPLAN'?'方案待重拟，未获实施权。按意见重拟。':
            state.mode==='research'?`只读调查方案 v${result.version}，未获实施权。${reviewHint()}`:
            grantApproved(job,state)&&!queued()?`下一步生效。${grantDescription(state)}${reviewHint()}`:'未获实施权，请先核对最新要求并重审。'
          out={...result,next}
        }
        if(!request&&result.kind==='review'){
          const state=job.task.snapshot()
          out={...result,next:result.verdict==='REVISE'?
            `${authority(job,state)}请针对反馈修正，可只补变化和依据，无需重写整份报告。`:
            amended(result)?'AMEND 修正通过：交付时采用 correction 内容并写入最终答复，无需再次送审；保留关键出处，待用户确认项单列。':
            '可交付，建议保留关键出处，待用户确认项单列。'}
        }
        return `Mentor 005${job?.link?` #${job.link.id}`:''} · ${JSON.stringify(out)}`
      }catch(error){
        if(request)request.error=describeError(error)
        if(request&&error instanceof MaterialError)request.materialError=error
        throw error
      }
    }))regs.push(tools.register(def))
  }
  function onEvent(session,e){
    if(disposed || session!==parent.session)return
    const {type,data:d}=e
    if(!selected)return
    if(type==='turn/start'){
      previousAnswer=lastCompleted?proposal:'';proposal=''
      startSeq=e.seq;currentStep=0;blocked=legacy=false;tracker.reset();lastCompleted=false;candidate='';touch()
      required='';reminded=false;calls.clear();results.clear()
      job?.watch.reset()
      if(job?.mode==='audit')void finish(job,'新任务到达 · 已停止复核')
    }
    if(type==='step/start'){currentStep=d.step;wave++}
    const j=job?.closing?null:job
    if(type==='step/start'&&j)checkRoute(j)
    if(type==='model/selection'&&j)void book.loadLabel(d)
    if(type==='user/message'&&human(d)){
      lastUser=d;touch()
      if(!tracker.lastUserId)tracker.reset(goalOf(d),d.id)
      if(j&&!j.accepted.delete(d.id)){
        j.extra.push(syncAddition(d));j.dirty=true;j.grant=null;invalidate(j)
        if(j.awaiting)j.awaiting=j.paused=false
      }
    }
    if(type==='assistant/message'){
      const raw=d.interrupted?'':plain(d.message)
      candidate=candidateText(raw)
      proposal=proposalExcerpt(raw)
    }
    if(type==='tool/call'){
      if(/^mentor_/.test(d.name))legacy=true
      if(!isMentorTool(d.name))calls.set(d.callId,e)
    }
    if(type==='tool/result'){
      const id=d.message?.source?.callId??d.message?.toolCallId, call=calls.get(id)
      calls.delete(id)
      if(!call)return
      results.add(e.seq)
      if(j)checkRoute(j)
      // Observation only: no command semantics, no interception. Any tool that
      // may change state invalidates a stale acceptance or pending review.
      if(mayChangeState(call.data.name)){
        mutations++
        const state=j?.task.snapshot()
        if(j&&(j.busy==='review'||state.phase==='passed'||state.evidence))invalidate(j)
      }
      const info=tracker.observe(call);tracker.observe(e)
      if(j&&!j.paused&&!j.busy&&!j.dirty&&j.mode!=='audit'){
        j.watch.observe(call,auto,info);j.watch.observe(e,auto)
      }
    }
    if(type==='turn/end'){
      if(j)checkRoute(j)
      lastCompleted=d.reason.kind==='completed'&&!!candidate&&!!lastUser
      if(pending?.mode==='join')clearPending()
      if(required&&!j&&!blocked){
        latest={phase:'未启动 · 用户指定未执行',details:['用户已指定专家加入或下一条启用，本轮未启动协作。']}
        required=''
      }
      touch()
      if(!j || (j.paused&&['completed','aborted'].includes(d.reason.kind)))return
      if(d.reason.kind!=='completed')void finish(j,'回合中断 · 未完成')
      else if(parent.inbox.nextTurn.some(human)||parent.inbox.nextStep.some(human))invalidate(j)
      else if(!j.dirty && j.task.snapshot().phase==='passed'){
        if(lastCompleted){previousAudit=auditKey();previousResult=verdictLine(j.result)}
        void finish(j,finishReviewLabel(j.result))
      }else if(!j.dirty&&j.task.snapshot().phase==='consulting'){
        void finish(j,'咨询结束 · 未验收')
      }else if(!j.dirty&&j.standalone&&j.result?.verdict==='REVISE'){
        void finish(j,'REVISE · 独立复核需返修')
      }
    }
  }

  async function preStep({agent,signal},next){
    const d=await next()
    if(agent!==parent||d.kind!=='enter'||!selected||!eligible(parent,ctx)||signal.aborted)return d
    if(job?.closing)await job.closing
    const incoming=d.messages.filter(human)
    const note=text=>({...d,messages:[...d.messages,notice(text)]})
    if(job?.paused && !(job.awaiting&&incoming.length))return note('专家协作暂停，等待用户恢复，不得宣称已通过；暂停期间实施权不可用。')
    if(blocked||legacy||disposed)return d
    try{
      if(job){
        const j=job
        if(j.awaiting&&incoming.length)j.paused=j.awaiting=false
        if(j.task.snapshot().phase==='idle'&&!j.busy&&!incoming.length&&!j.dirty){
          const result=await restart(j,signal)
          return note(`已恢复专家操作：${JSON.stringify(result)}。${result.kind==='direction'?afterDirection(result):''}`)
        }
        if(incoming.length||j.dirty){
          if(j.standalone||j.task.snapshot().phase==='consulting'){
            for(const m of incoming)j.accepted.add(m.id)
            j.dirty=false;j.asked.clear();j.hash='';j.task.invalidate()
            return note('请把新增要求补给同一专家：仅咨询用 mentor5_ask，仅复核用 mentor5_review；如要实施，先用 mentor5_start 审议方向。')
          }
          // pre-step runs before step/start: this inbound change belongs to
          // the next step, not to the preceding assistant's tool batch.
          j.dirty=true;j.grant=null;invalidate(j)
          const requested=j.sync;j.sync=false
          if(j.task.snapshot().mode==='research')return note(`${needsMerge} 原调研仍只读。仅当用户要求实施时选择 engineering，重审方向和方案，不重复已核实的调查。`)
          if(!requested&&(!auto||!incoming.length))return note(needsMerge)
          const changes=[...j.extra,...incoming.map(syncAddition)]
          const additions=changes.join('\n')
          if(!changes.length||changes.includes(null)||additions.length>1600||j.goal.length>1900||
            taskExcerpt(j.goal,1900)!==j.goal||taskExcerpt(additions,1600)!==additions)return note(needsMerge)
          const task=`${j.goal}\n最新补充（优先）：${additions}`
          const plan=await dispatch('update',{task},signal,'用户追加要求','sync',undefined,changes)
          for(const m of incoming)j.accepted.add(m.id)
          return note(`新要求已同步，旧方案失效：${JSON.stringify(plan)}。${afterDirection(plan)}`)
        }
        if(auto&&j.assist!=='blocked'&&!j.busy&&!j.closing&&j.mode!=='audit'){
          const question=j.watch.checkpoint()
          if(!question||queued())return d
          if(!['investigating','working','revise'].includes(j.task.snapshot().phase))return d
          // A denied or interrupted dispatch must not retry on its own.
          j.assist='blocked';j.watch.reset()
          const epoch=j.epoch
          const reply=await dispatch('ask',{question},signal,'卡住自动咨询','stall')
          if(signal.aborted||j!==job||j.closing||j.paused||j.epoch!==epoch||queued()||!auto)return d
          j.assist='answered'
          return note(`已向原专家咨询本次阻碍，不要原样重试或重复提问。以下仅为建议，按用户要求和现有权限核验后执行：${reply.answer}`)
        }
        return d
      }
      const manual=pending?.mode==='join'||(pending?.mode==='arm'&&incoming.length)
      if(manual){
        required=pending.mode==='join'?'用户指定 · 中途加入':'用户指定 · 下一条启用'
        clearPending()
        return note(`${required}：按来源选原专家或明确 new，按需咨询、独立复核或用 mentor5_start 提交方向；调研选 research，实际改动选 engineering。只审剩余工作。`)
      }
      if(!auto)return incoming.length?note('本对话自动协作已关闭，除非用户指定，不启动专家。'):d
      if(incoming.length)return note('自动协作已开。只有工程方案批准后下一步才有范围内实施权。')
      if(reminded||!tracker.lastUserId)return d
      const stats=tracker.metrics()
      const mixed=stats.metrics.externalSources&&stats.metrics.localFiles&&stats.metrics.waves>=2
      if(stats.trigger||mixed){
        reminded=true
        const reasons=stats.reasons.map(r=>GATE_LABELS[r])
        if(mixed)reasons.push('对比本地文件与外部来源')
        return note(`调查提示：${reasons.join('、')}。有路线分歧可用 research；方向明确无需补审，可按需只复核结论。仅实际改动需工程方案。`)
      }
      return d
    }catch(e){return note(e instanceof MaterialError?e.message:'专家操作未完成或已暂停，不要自动重启或声称已验收。')}
  }

  async function restart(j,signal){
    // Resume the interrupted operation, never turn an interrupted question
    // or a retrospective review into an implicit planning request.
    if(j.adviser.agent)await j.adviser.agent.whenIdle()
    if(j!==job||j.closing||j.paused)throw Error('恢复已中断')
    return dispatch(j.initial.op,j.initial.args,signal,j.reason,'restart')
  }
  function material(){
    if(candidate.length>12000)throw new MaterialError('候选答复超过 12000 字符，请精简后主动送审')
    return {summary:`候选答复：${candidate}`}
  }
  async function stopping({agent,signal}){
    const j=job
    if(agent!==parent||signal.aborted||!selected)return
    if(!j){
      if(required&&!blocked&&!reminded){reminded=true;parent.inject(notice('用户指定专家加入，按任务需要咨询、复核或提交方向，无法启动请如实说明。'))}
      return
    }
    if(j.closing||j.paused||j.busy||j.mode==='audit')return
    if(parent.inbox.nextTurn.some(human)||parent.inbox.nextStep.some(human))return
    if(j.dirty||!candidate){
      if(!j.reminded){j.reminded=true;parent.inject(notice('尚无可验收成果或最新目标未同步，请补充后再送审。'))}
      else await finish(j,'未验收 · 无有效候选结果')
      return
    }
    const state=j.task.snapshot()
    if(state.phase==='passed'||state.phase==='consulting'||j.standalone)return
    if(!approvedRoute(state)||(state.mode==='engineering'&&!grantCurrent(j,state))){
      if(!j.reminded){j.reminded=true;parent.inject(notice(state.direction?'尚未批准方案，用 mentor5_plan 提交调查事实、分步目标与验收点。':'需要先用 mentor5_start 审议方向。'))}
      else await finish(j,'未验收 · 缺少获批方案')
      return
    }
    try{
      const count=j.reviews
      const result=await dispatch('review',material(),signal,undefined,'final')
      if(j!==job||j.closing||j.paused||signal.aborted)return
      if(parent.inbox.nextTurn.some(human)||parent.inbox.nextStep.some(human)){invalidate(j);return}
      if(result.verdict==='PASS'){
        const notes=[]
        if(result.pendingUserChecks?.length)notes.push(`仅已核部分通过，交付时须写明仍待用户确认：${result.pendingUserChecks.join('；')}`)
        if(amended(result))notes.push(`专家 AMEND 修正通过：请在最终答复中采用以下更正，按原要求收尾一次，不要再次送审：${result.correction}`)
        if(notes.length)parent.inject(notice(notes.join('\n')))
        return
      }
      if(j.reviews===count){await finish(j,'REVISE · 返修未改变结果');return}
      parent.inject(notice(`专家 REVISE：${result.feedback}。${authority(j,j.task.snapshot())}可只补变化和依据，不必重写或重复已完成操作。`))
    }catch(error){
      if(j!==job||j.closing||j.paused)return
      if(error instanceof MaterialError){
        if(!j.reminded){j.reminded=error instanceof ContextLimit?'context':true;parent.inject(notice(`${error.message}。${error instanceof ContextLimit?'未获裁定':'未请求专家'}。${reviewHint()}`))}
        else if(error instanceof ContextLimit||j.reminded==='context'){j.reminded='context';j.paused=true;invalidate(j)}
        else await finish(j,'未验收 · 送审材料超限或为空')
      }else await finish(j,'未验收 · 验收未完成')
    }
  }

  const prepare=()=>Promise.all([picker.prepare(),book.loadLabel(parent.model.current())])
  function executorState(){
    const route=parent.model.current()
    return route
      ?{provider:route.provider,model:route.model,name:book.label(route.provider,route.model)}
      :{provider:'',model:'',name:'未选择'}
  }
  function inspect(){
    const active=job&&!job.closing, running=parent.status==='running'
    const mode=active?'active':pending?'pending':running?'running':'idle'
    const confirm=!!active && confirmUntil>Date.now()
    const actions=[]
    if(confirm)actions.push('back','confirm')
    else if(active){
      if(job.paused){if(!job.busy&&!running)actions.push('resume')}
      else{
        if(!job.busy && job.mode!=='audit'&&(job.dirty||approvedRoute(job.task.snapshot())))actions.push(job.dirty?'sync':'review')
        if(job.mode!=='audit')actions.push('pause')
      }
      actions.push('cancel')
    }else if(pending)actions.push('withdraw')
    else if(!job&&!launching){
      if(running){if(tracker.lastUserId&&!blocked&&!legacy)actions.push('join')}
      else{actions.push('arm');if(lastCompleted)actions.push('audit')}
    }
    if(!confirm)actions.push(auto?'autoOff':'autoOn')
    const status=active?report(job):pending?{phase:'等待接入',details:latest?.details.length?[`上次：${latest.phase}`,...latest.details]:[]}:latest??{phase:'暂无任务',details:[]}
    return {mode,key,auto,confirm,actions,...status,directory,executor:executorState(),expert:picker.status(),picker:picker.view()}
  }
  async function audit(signal){
    const hash=auditKey()
    if(hash===previousAudit)return previousResult
    blocked=legacy=false
    const summary=material()
    let j
    try{
      const result=await dispatch('review',summary,signal,'事后复核','audit')
      j=job
      if(!j||j.mode!=='audit'||j.closing)throw Error('复核已结束')
      previousResult=verdictLine(result);previousAudit=hash
      await finish(j,result.verdict==='PASS'?finishReviewLabel(result,true):'REVISE · 需返修')
      return previousResult
    }catch(e){if(j?.mode==='audit'&&j===job&&!j.closing)await finish(j,'复核未完成');throw e}
  }
  async function command(arg,signal=AbortSignal.timeout(250000)){
    check()
    if(/^history(?:\s|$)/.test(arg)){
      const query=arg.slice(7).trim()
      const {items,total,totalAll,candidates}=await history.list(parent.id,{query})
      const head=!query?`协作记录 ${total} 条（最多显示 10 条）`:
        candidates?(totalAll?`协作记录：未找到与“${taskExcerpt(query,60)}”匹配的项。本对话共 ${totalAll} 条协作，以下为最近记录（候选，非匹配）：`:
          `协作记录：未找到与“${taskExcerpt(query,60)}”匹配的项。本对话暂无协作记录。`):
        `协作记录：匹配 ${total} 条（共 ${totalAll} 条，最多显示 10 条）`
      return [head,...items.map(r=>`${candidates?'（候选） ':''}#${r.id} ${r.title} · ${r.model}${r.effort?' / '+r.effort:''}${r.from?' ← #'+r.from:''}`)].join('\n')
    }
    if(arg==='status'){
      if(job?.closing)await job.closing
      const v=await archive.restore(parent.id,inspect())
      return [`Mentor 005 · ${v.phase}`,`自动介入：${auto?'开':'关'}`,...v.details].join('\n')
    }
    const continuation=arg.match(/^continue\s+(#?\d+)\s+([\s\S]+)$/)
    const direct=arg.match(/^(start|research|research-full)\s+([\s\S]+)$/)
    const task=continuation?.[2]??direct?.[2]
    if(task){
      if(parent.status!=='idle'||job||pending)throw Error('仅可在空闲时启动')
      blocked=legacy=false
      const message=notice(`请完成：${task}`)
      const mode=direct?.[1].startsWith('research')?'research':'engineering'
      const plan=await dispatch('start',{task,mode,full:direct?.[1]==='research-full',continueFrom:continuation?.[1]??'new'},signal,'手动启动 · 方向审议','manual',message.id)
      message.content[0].text+=`\n方向审议：${JSON.stringify(plan)}。${afterDirection(plan)}`
      parent.followup(message)
      return '已启动专家协作'
    }
    const op=({next:'arm',on:'autoOn',off:'autoOff'})[arg]??arg
    if(!inspect().actions.includes(op) && !(op==='cancel'&&job))throw Error('当前状态无法进行该操作')
    touch()
    if(op==='autoOn'||op==='autoOff'){auto=op==='autoOn';job?.watch.reset();return auto?'自动介入已开启':'自动介入已关闭，已启动的协作仍会验收'}
    if(op==='withdraw'){clearPending();return '已撤回'}
    if(op==='arm'||op==='join'){
      pending={mode:op,timer:setTimeout(clearPending,900000)};pending.timer.unref?.()
      if(op==='join')parent.inject(notice('已申请专家加入，以本步实际状态为准。'))
      return op==='join'?'下一步加入':'下一条启用，15 分钟内有效'
    }
    if(op==='audit')return audit(signal)
    const j=job
    if(op==='cancel'||op==='confirm'){
      auto=false;j.task.cancel();await finish(j,'已取消 · 未验收')
      return '已结束协作，自动介入已关闭'
    }
    if(op==='pause'){
      j.watch.reset()
      j.paused=true;j.awaiting=false;invalidate(j);j.local?.abort()
      if(parent.status==='running')parent.inject(notice('专家协作已暂停，停止后续操作，等待恢复。'))
      return '已暂停，未验收'
    }
    if(op==='resume'){
      j.paused=j.awaiting=j.reminded=false
      const state=j.task.snapshot()
      wake(parent,`继续原任务，尚未验收。${authority(j,state)}${JSON.stringify(state)}`)
      return '已请求恢复'
    }
    if(op==='sync'){j.sync=true;wake(parent,'请按最新要求接续任务。');return '已请求同步'}
    if(op==='review'){
      const state=j.task.snapshot()
      if(state.phase==='passed')return '已通过'
      wake(parent,'用户要求现在验收。'+reviewHint())
      return '已请求验收'
    }
    throw Error('操作无效')
  }
  async function action(id,token,args){
    if(token!==key)return '状态已变化，请刷新'
    if(id==='historyClose'){touch();return ''}
    if(id==='historyPage'){
      const page=args.page
      if(!Number.isSafeInteger(page)||page<1)return '页码无效'
      try{
        const result=await history.list(parent.id,{page})
        if(token!==key)return '状态已变化，请刷新'
        touch();directory=result;return ''
      }catch{return '协作记录暂时无法读取，未更改历史'}
    }
    if(expertActions.includes(id))return picker.action(id,args)
    const v=inspect()
    if(!v.actions.includes(id))return '状态已变化，请刷新'
    if(id==='cancel'){touch();confirmUntil=Date.now()+20000;return '确认结束本次协作？'}
    if(id==='back'){touch();return '继续保留协作'}
    if(id==='audit'&&previousAudit===auditKey())return '结果未变，已复用上次结论：'+previousResult
    if(id==='audit'||id==='confirm'){
      void command(id).catch(()=>{})
      return id==='audit'?'复核已提交，请刷新查看':'已请求结束协作'
    }
    return command(id)
  }
  const offs=[scope.on('session/event',onEvent),scope.on('agent/pre-step',preStep),scope.on('agent/turn-stopping',stopping)]
  const dispose=scope.effect(()=>async()=>{
    disposed=true;picker.close();clearPending();onDispose()
    for(const off of [...offs,...regs])off()
    if(job)await finish(job,'会话释放 · 未验收')
    history.forget(parent.id)
    book.forget(parent.id)
  },'mentor5.parent')
  if(selected)registerTools()
  return {command,prepare,inspect,action,dispose}
}
