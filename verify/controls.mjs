import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {isolatedHost,yaml} from './offline-host.mjs'
import {cited,packet} from './review-fixture.mjs'
import * as plugin from '../index.js'
import {DEFAULT_EXPERT as expert} from '../models.js'
import {inputBytes,CONTEXT_LIMIT,ContextLimit} from '../context.js'
const worker={provider:'custom-ocg',model:'deepseek-v4.1-flash'}
const rows=yaml.parse(readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8'))[0].insert
const base={id:'local-test',plugins:[{id:'files',name:'@deepseek-ai/dsh-tool-fs',config:{read:true,readImage:false,write:true,edit:true,applyPatch:false}}]}
const user=text=>({id:crypto.randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text}]})
const script=[]
const exp=answer=>({expert:true,answer})
const start={name:'mentor5_start',args:{task:'fixture goal',direction:'inspect',continueFrom:'new'}}
const direction=exp(JSON.stringify({kind:'direction',verdict:'APPROVE',summary:'inspect'}))
const submit={name:'mentor5_plan',args:{facts:'fixture',steps:['one'],checks:['test']}}
const approved=exp(JSON.stringify({kind:'plan',verdict:'APPROVE',summary:'go'}))
const plan=[start,direction,submit,approved]
const pass=exp(JSON.stringify({kind:'review',verdict:'PASS',summary:'approved'}))
const revise=exp(JSON.stringify({kind:'review',verdict:'REVISE',summary:'no',feedback:'change'}))
const read=n=>({name:'read',args:{file_path:`absent-${n}.txt`}})
let panel,fault,count=0,one,other
const host=await isolatedHost(async req=>{
  count++
  try{
    const next=script.shift();assert.ok(next,`unexpected request #${count}`)
    const route=next.expert?expert:worker
    if(next.expert)assert.ok(inputBytes(req)<=CONTEXT_LIMIT,'oversized input reached adapter')
    assert.equal(req.provider,next.provider??route.provider,`wrong provider at #${count}`)
    assert.equal(req.model,next.model??route.model,`wrong model at #${count}`)
    const p=next.expert?next.answer:next
    return typeof p==='function'?await p(req):p
  }catch(e){if(!req.signal.aborted)fault??=e;throw e}
})
const {ctx}=host
const timer=setTimeout(()=>{console.error('control timeout, requests',count);process.exit(1)},35000)
try{
  await host.installPreset(base);await host.installPreset(rows[0].config)
  const saved=new Map()
  const globalSaved=new Map()
  let denyStorage=false
  const storage={
    async get(key){return globalSaved.get(key)},
    async set(key,data){globalSaved.set(key,structuredClone(data))},
    async delete(key){return globalSaved.delete(key)},
    session:id=>({
      async set(key,data){if(denyStorage)throw Error('quota');saved.set(id+key,structuredClone(data))},
      async get(key){if(denyStorage)throw Error('not available');return saved.get(id+key)},
      async delete(key){return saved.delete(id+key)},
    }),
  }
  const panels={}
  ctx.provide('dshGo',{storage,settings:()=>{},panel:(id,value)=>{panels[id]=value;if(id==='mentor5')panel=value}})
  await host.mount(plugin)
  assert.ok(panels['mentor5-expert'],'expert settings panel missing')
  const open=agentOptions=>ctx.agents.create({sessionId:crypto.randomUUID(),meta:{cwd:process.cwd(),agentPreset:base.id},agentOptions:{...agentOptions},setup:async c=>{await c.get('agentPresets').mount(c,base.id)}})
  one=await open(worker);other=await open(expert)
  const a=one.agent,scope={sessionId:a.id}
  const command=async input=>{
    const {result:r}=await ctx.commands.execute(a,'/mentor5 '+input,[],AbortSignal.timeout(8000))
    assert.equal(r.kind,'success',input+': '+r.text);return r.text
  }
  const status=()=>command('status')
  const viewText=async(sessionId=a.id)=>JSON.stringify(await panel.view({sessionId}))
  const action=async id=>{
    const v=await panel.view(scope),button=v.children.flatMap(c=>c.items??[]).find(i=>i.action?.id===id)
    assert.ok(button,`missing ${id} in ${v.children[0].value}`)
    return ()=>panel.actions[id](scope,{value:button.action.args})
  }
  const tap=async id=>(await action(id))()
  const settled=async(reason='completed')=>{
    await a.whenIdle();if(fault)throw fault
    assert.equal(script.length,0,'missing requests')
    assert.equal(a.session.snapshotEvents().findLast(e=>e.type==='turn/end').data.reason.kind,reason)
    return status()
  }
  const send=async(text,...replies)=>{script.push(...replies);a.followup(user(text));return settled()}
  assert.match(await viewText(other.agent.id),/执行 Astra · 专家 Astra/)
  assert.equal(ctx.tools.getAll(other.agent).filter(t=>t.name.startsWith('mentor5_')).length,5)
  const arm=await action('arm');await arm();assert.match((await arm()).toast,/变化/);await tap('withdraw')
  assert.equal(count,0)
  await tap('autoOff');await send('normal',read(1),read(2),'ordinary')
  assert.equal(count,3);await tap('autoOn')
  console.log('PASS: controls, stale token, any model route, auto off')
  const guard=a.ctx.get('tools').guard(e=>e.name==='mentor5_start'?{reason:'blocked'}:undefined)
  await send('guard',start,read(1),read(2),read(3),'end');guard()
  assert.equal(count,8)
  console.log('PASS: denied direction, no expert retry')
  assert.match(await send('join',async()=>{
    const join=await action('join');const results=await Promise.all([join(),join()]);assert.equal(results.filter(x=>x.toast.includes('下一步')).length,1)
    return 'draft'
  },...plan,cited('changed'),pass),/PASS/)
  assert.match(await status(),/用户指定 · 中途加入 · 第 2 步/)
  assert.match((await tap('audit')).toast,/复用/)
  console.log('PASS: double join, one expert, automatic review')
  await send('audit this','candidate');script.push(pass)
  const before=count;assert.match(await command('audit'),/PASS/);assert.match(await command('audit'),/PASS/)
  assert.equal(count,before+1);assert.equal(ctx.agents.list().length,2)
  console.log('PASS: retrospective audit is read-only and deduplicated')
  await send('amend audit','candidate for amend audit')
  script.push(exp(JSON.stringify({kind:'review',verdict:'AMEND',summary:'audit wording',correction:'AUDIT_CORRECTION',pendingUserChecks:['AUDIT_PENDING']})))
  const audited=await command('audit')
  assert.match(audited,/AMEND 修正通过/)
  assert.ok(audited.includes('AUDIT_CORRECTION')&&audited.includes('AUDIT_PENDING'))
  assert.match(await status(),/AMEND · 已核部分通过，仍待用户确认/)
  console.log('PASS: retrospective AMEND reports a correction without rewriting history')
  await tap('arm')
  const multi=await send('one question, two model steps',...plan,
    {name:'mentor5_ask',args:{question:'check the fixture'}},
    exp({name:'read',args:{file_path:'fixture.txt'}}),exp(JSON.stringify({kind:'answer',answer:'checked'})),
    cited('finished'),pass)
  assert.match(multi,/求助 1 次（主动 1 \/ 自动 0）/)
  assert.match(multi,/执行 · DeepSeek V4\.1 Flash：入 30 \/ 出 6 · 缓存读 12/)
  assert.match(multi,/专家 · Astra：入 50 \/ 出 10 · 缓存读 20/)
  assert.equal(host.io.reads,1)
  console.log('PASS: one consultation with a real read counts both model steps, not two questions')
  await tap('arm');assert.match(await send('bad plan',start,exp('invalid JSON'),'not verified'),/未完成|未启动/)
  assert.equal(ctx.agents.list().length,2)
  console.log('PASS: invalid plan cannot become PASS')
  await tap('arm');assert.match(await send('unchanged',...plan,cited('same'),revise,cited('same')),/REVISE · 返修未改变/)
  await tap('arm');assert.match(await send('limit',...plan,cited('first'),revise,cited('second'),revise,cited('third'),revise),/REVISE · 已达返工上限/)
  assert.match(await status(),/验收 3 次 · 返工 2 次[\s\S]*返工原因\n1. change\n2. change\n末次退回：change/)
  console.log('PASS: unchanged and repeatedly rejected candidates stop')
  await tap('arm');assert.match(await send('pause',...plan,async()=>{await tap('pause');return 'pausing'},'paused'),/已暂停/)
  assert.match(await viewText(),/本次协作进度.*方向审议 1 次/)
  assert.match(await viewText(),/实施权：暂停/)
  assert.doesNotMatch(await viewText(),/最近协作报告|末次退回/)
  script.push(async()=>{
    assert.match(await viewText(),/实施权：工程方案 v1.*按本版步骤实施/)
    return cited('done')
  },pass);await tap('resume');assert.match(await settled(),/PASS/)
  await tap('arm');assert.match(await send('cancel',...plan,async()=>{await tap('cancel');await tap('back');await tap('cancel');await tap('confirm');return 'cancelled'}),/已取消/)
  assert.equal(ctx.agents.list().length,2);await tap('autoOn')
  console.log('PASS: pause, resume, cancellation and cleanup')
  const withReviewTimeout=async(run)=>{
    const original=AbortSignal.timeout
    let trigger
    AbortSignal.timeout=ms=>{
      if(ms!==180000)return original.call(AbortSignal,ms)
      const controller=new AbortController()
      trigger=()=>controller.abort(new DOMException('The operation was aborted due to timeout','TimeoutError'))
      return controller.signal
    }
    const hang=exp(req=>new Promise((_,reject)=>{
      if(!trigger)return reject(new Error('review used no 180s timeout'))
      if(req.signal.aborted)return reject(req.signal.reason)
      req.signal.addEventListener('abort',()=>reject(req.signal.reason),{once:true})
      queueMicrotask(()=>trigger())
    }))
    try{return await run(hang)}finally{AbortSignal.timeout=original}
  }
  await tap('arm')
  const manualTimed=await withReviewTimeout(hang=>send('manual timeout',...plan,
    {name:'mentor5_review',args:{summary:'timeout review'}},hang,
    req=>{
      assert.match(JSON.stringify(req.messages),/终审超时/)
      return 'timeout observed'
    }))
  assert.match(manualTimed,/未完成 · 未验收 · 终审超时/)
  assert.doesNotMatch(manualTimed,/PASS · 已通过|REVISE/)
  console.log('PASS: manual review timeout preserves its reason and is not a verdict')
  await tap('arm')
  const autoTimed=await withReviewTimeout(hang=>send('auto timeout',...plan,cited('timeout candidate'),hang))
  assert.match(autoTimed,/未完成 · 未验收 · 终审超时/)
  assert.doesNotMatch(autoTimed,/PASS · 已通过|REVISE/)
  console.log('PASS: automatic final review timeout preserves its reason without retry')
  const gate=Promise.withResolvers()
  await tap('arm');script.push(start,exp(req=>new Promise((ok,no)=>{
    req.signal.addEventListener('abort',()=>no(req.signal.reason),{once:true});gate.resolve()
  })))
  a.followup(user('pause first plan'));await gate.promise
  await command('pause');a.cancel({kind:'user'});assert.match(await settled('aborted'),/暂停/)
  script.push(direction,submit,approved,cited('result'),pass);await command('resume');assert.match(await settled(),/PASS/)
  assert.equal(ctx.agents.list().length,2)
  console.log('PASS: interrupted first plan → resume same task')
  const huge='x'.repeat(200*1024)
  await tap('arm');await send('check limit',start,exp(async req=>{
    assert.ok(req.sessionId && req.sessionId!==a.id)
    await assert.rejects(async()=>{
      for await(const chunk of ctx.llm.stream({...req,messages:[user(huge)]}))void chunk
    },/192 KiB/)
    return direction.answer
  }),submit,approved,cited('small answer'),pass)
  await send(huge,'unrestricted parent')
  console.log('PASS: oversized expert request blocked before adapter, no parent cap')
  const prompt=req=>req.messages.flatMap(m=>m.content).findLast(b=>b.text?.startsWith('Mentor 005.')).text
  const packetOf=req=>JSON.parse(prompt(req).split('\n').at(-1))
  const readFixture={name:'read',args:{file_path:'fixture.txt'}}
  const manualReview=summary=>({name:'mentor5_review',args:{summary}})
  const readsBefore=host.io.reads
  let reviewAgent,originalStep
  host.io.fixture=Array.from({length:150},(_,i)=>`ROW_${i}:`+'实测'.repeat(55)).join('\n')
  const recoveredReads=await send('大文件实测',...plan,manualReview('测量记录'),exp(req=>{
    reviewAgent=ctx.agents.get(req.sessionId)
    originalStep=reviewAgent.session.snapshotEvents().findLast(e=>e.type==='step/start').data
    return Array(5).fill(readFixture)
  }),exp(req=>{
    const s=reviewAgent.session
    assert.equal(ctx.agents.get(req.sessionId),reviewAgent)
    const entries=s.snapshotEvents(),step=entries.findLast(e=>e.type==='step/start').data
    assert.equal(step.turn,originalStep.turn);assert.equal(step.step,originalStep.step+1)
    const attempts=entries.filter(e=>e.type==='assistant/attempt')
    assert.equal(attempts.length,1);assert.equal(attempts[0].data.step,step.step)
    const replaced=entries.find(e=>e.type==='tool/result'&&e.surfaceOp?.op==='replace')
    assert.ok(replaced);assert.equal(replaced.sourceEventSeqs.length,1)
    assert.match(JSON.stringify(s.eventAt(replaced.sourceEventSeqs[0]).data.message),/ROW_60/)
    assert.match(JSON.stringify(replaced.data.message),/ROW_0.*中段已省略.*ROW_14/)
    const tools=req.messages.filter(m=>m.role==='tool')
    assert.equal(tools.length,5)
    assert.deepEqual(tools.map(m=>m.source.callId),req.messages.flatMap(m=>m.content.filter(b=>b.type==='tool-call').map(b=>b.id)))
    const p=packetOf(req)
    assert.equal(p.summary,'测量记录');assert.equal(p.context.user,'大文件实测')
    assert.deepEqual(p.plan.checkIds,['C1']);assert.equal(p.plan.version,1)
    return pass.answer
  }),'done')
  host.io.fixture='sample'
  assert.equal(host.io.reads-readsBefore,5)
  assert.match(recoveredReads,/PASS · 已通过[\s\S]*验收 1 次 · 返工 0 次[\s\S]*专家 · Astra：入 40 \/ 出 8 · 缓存读 16/)
  assert.doesNotMatch(recoveredReads,/未上报/)
  console.log('PASS: large expert reads shrink before send, same step and session, 5 paired tools, no extra call or review')
  const ask=question=>({name:'mentor5_ask',args:{question}})
  const conversation=[]
  let chatAgent
  for(let i=0;i<8;i++)conversation.push(ask('长问题'+i+'词'.repeat(9300)),exp(req=>{
    chatAgent??=ctx.agents.get(req.sessionId)
    assert.equal(chatAgent.id,req.sessionId);assert.equal(packetOf(req).question,'长问题'+i+'词'.repeat(9300))
    assert.ok(prompt(req).includes(`Consultation ID: ${i+1}.`))
    return JSON.stringify({kind:'answer',answer:`答复${i}`})
  }))
  const longChat=await send('history only',...plan,...conversation,'final short result',exp(req=>{
    assert.equal(req.sessionId,chatAgent.id)
    assert.ok(req.messages.some(m=>m.source.kind==='mentor5'&&m.source.form==='notice'))
    assert.ok(JSON.stringify(req.messages).includes('答复7'))
    assert.equal(packetOf(req).plan.version,1)
    return pass.answer
  }))
  assert.match(longChat,/PASS · 已通过[\s\S]*求助 8 次[\s\S]*验收 1 次/)
  console.log('PASS: accumulated exchanges compact without tools, preserving the latest advice, question and plan')
  // Reserve space with a host-owned developer node that must not be compacted.
  // A long candidate cannot fit, but a shorter replacement can.
  const largeDraft='UNSENT_DRAFT_'+'长'.repeat(10030)
  const reserve=()=>{
    const child=ctx.agents.list().find(x=>x.session.header.parentSession===a.id)
    const s=child.session
    const {turn,step}=s.snapshotEvents().findLast(e=>e.type==='step/start').data
    const message={role:'developer',id:crypto.randomUUID(),source:{kind:'fixture'},content:[{type:'text',text:'HOST_HEADER_'+'X'.repeat(171*1024)}]}
    s.append('developer/message',{turn,step,message},{surfaceOp:'append'})
    return child
  }
  for(const manual of [true,false]){
    let original
    const recoveredContext=await send(`protected input ${manual}`,...plan,()=>{
      original=reserve();return manual?manualReview(largeDraft):largeDraft
    },async req=>{
      assert.match(JSON.stringify(req.messages.at(-1)),/192 KiB/)
      const state=await status()
      assert.match(state,/实施权：工程方案 v1[\s\S]*验收 0 次 · 返工 0 次/)
      assert.doesNotMatch(state,/已结束|UNSENT_DRAFT|未上报|已通过/)
      return manual?manualReview('short replacement'):'short replacement'
    },exp(req=>{
      assert.equal(ctx.agents.get(req.sessionId),original)
      assert.match(packetOf(req).summary,/short replacement/)
      assert.equal(packetOf(req).plan.version,1);assert.equal(packetOf(req).revision,0)
      assert.ok(original.session.deriveMessages().some(m=>m.role==='developer'&&m.content[0].text.startsWith('HOST_HEADER_')))
      assert.doesNotMatch(JSON.stringify(req.messages),/UNSENT_DRAFT/)
      return pass.answer
    }),...(manual?['result']:[]))
    assert.match(recoveredContext,/PASS · 已通过[\s\S]*方案审议 1 次[\s\S]*验收 1 次 · 返工 0 次[\s\S]*专家 · Astra：入 30 \/ 出 6/)
    assert.doesNotMatch(recoveredContext,/未上报/)
    console.log(`PASS: ${manual?'manual':'automatic'} unsent review accepts a shorter replacement without losing the approved plan`)
  }
  let held
  const paused=await send('long revisions',...plan,'first review',revise,()=>{
    held=reserve();return largeDraft
  },largeDraft)
  assert.match(paused,/已暂停[\s\S]*验收 1 次 · 返工 1 次[\s\S]*上下文超限/)
  assert.doesNotMatch(paused,/PASS ·|协作结束|UNSENT_DRAFT/)
  script.push('short correction',exp(req=>{
    assert.equal(ctx.agents.get(req.sessionId),held)
    const p=packetOf(req)
    assert.equal(p.previousFeedback,'change');assert.equal(p.revision,1);assert.equal(p.plan.version,1)
    assert.doesNotMatch(JSON.stringify(req.messages),/UNSENT_DRAFT/)
    return pass.answer
  }))
  await tap('resume')
  assert.match(await settled(),/PASS · 已通过[\s\S]*验收 2 次 · 返工 1 次[\s\S]*专家 · Astra：入 40 \/ 出 8/)
  console.log('PASS: repeated local overflow pauses and resumes the same revision without losing feedback or approval')
  const upstream=await send('same error text',...plan,manualReview('sent'),
    exp({failure:{code:'PROVIDER_LIMIT',message:new ContextLimit().message}}),'not accepted')
  assert.match(upstream,/未完成 · 未验收 · 子代理当轮出错[\s\S]*192 KiB[\s\S]*验收 1 次/)
  assert.equal(ctx.agents.list().length,2)
  console.log('PASS: identical provider error text does not trigger local compression or any retry')
  const bigPlan={...submit,args:{...submit.args,facts:'y'.repeat(12000)}}
  const bigStart={...start,args:{...start.args,task:'y'.repeat(12000)}}
  const corrected=await send('shrink proposals',bigStart,start,direction,bigPlan,submit,approved,
    ask('x'.repeat(12000)),manualReview('fresh result'),pass,'finished')
  assert.match(corrected,/PASS · 已通过[\s\S]*方向审议 1 次 · 方案审议 1 次[\s\S]*求助 0 次[\s\S]*验收 1 次/)
  console.log('PASS: long direction, proposal and question are local corrections, not decisions or extra expert calls')
  await send('建议怎么做','开头建议\n'+'材料'.repeat(7100)+'\n```token=SENSITIVE```\n建议三题对照一轮。')
  const inspectIntent=reply=>exp(req=>{
    const p=packetOf(req)
    assert.equal(p.context.user,'做吧');assert.equal(p.task,'验证三题')
    assert.match(p.context.previousProposal,/^开头建议[\s\S]+中间省略[\s\S]*建议三题对照一轮。$/)
    assert.doesNotMatch(prompt(req),/SENSITIVE|constraints|不可重试|仅一轮/)
    return reply.answer
  })
  await send('做吧',{...start,args:{...start.args,task:'验证三题'}},inspectIntent(direction),submit,inspectIntent(approved),
    ask('如何核实？'),inspectIntent(exp(JSON.stringify({kind:'answer',answer:'核对样本'}))),'done',inspectIntent(pass))
  console.log('PASS: 做吧 preserves proposal tail past 12000 characters, distinguishes worker text at all four stages')
  await tap('arm');assert.match(await send('old task',...plan,cited('first candidate').replace('fixture.txt','old.txt'),exp(()=>{
    a.followup(user('revised constraints'));return pass.answer
  }),exp(req=>{
    assert.deepEqual(packetOf(req).userChanges,['revised constraints'])
    return direction.answer
  }),submit,approved,cited('new candidate',2),pass),/PASS/)
  assert.doesNotMatch(await status(),/old\.txt/)
  assert.match(await status(),/方向审议 1 次 · 需求更新 1 次 · 方案审议 2 次[\s\S]*验收 2 次 · 返工 0 次/)
  console.log('PASS: late user input invalidates in-flight PASS, then replan and review')
  denyStorage=true
  await tap('arm');assert.match(await send('no storage',...plan,cited('draft'),revise,cited('done'),pass),/返工原因/)
  assert.match(await viewText(),/最近协作报告.*返工原因/)
  await tap('arm');assert.match(await viewText(),/等待接入.*上次：PASS.*返工原因/);await tap('withdraw')
  denyStorage=false
  console.log('PASS: storage failure leaves work, review and in-memory report available')
  await tap('autoOff')
  script.push(direction,async()=>{
    const view=await viewText()
    assert.match(view,/调研协作（只读）.*无需方案.*下一步：提交成果验收/)
    assert.ok((await action('review')) instanceof Function)
    return 'read-only from command'
  },pass)
  await command('research current version');assert.match(await settled(),/PASS[\s\S]*方案审议 0 次/)
  script.push(direction,async()=>{
    assert.match(await viewText(),/调研协作（三审，只读）.*下一步：提交方案/)
    await assert.rejects(action('review'),/missing review/)
    return submit
  },approved,async()=>{
    assert.match(await viewText(),/只读调查.*调查方案.*提交成果验收/)
    await tap('pause');return 'pausing'
  },'paused')
  await command('research-full current version');assert.match(await settled(),/已暂停/)
  script.push({name:'write',args:{file_path:'forbidden.txt',content:'x'}},'fresh summary',pass)
  await tap('resume');const resumed=await settled()
  assert.match(resumed,/PASS[\s\S]*调研协作（三审，只读）/)
  assert.doesNotMatch(resumed,/最近拦截|本轮拦截/)
  assert.equal(host.io.writeTargets,1);assert.equal(host.io.writes,0);await tap('autoOn')
  console.log('PASS: manual research commands, dynamic panel, review action, read-only pause/resume while auto is off, unblocked host write')
  const sendReview=evidence=>({name:'mentor5_review',args:{summary:'sample result',evidence}})
  const double={...submit,args:{...submit.args,checks:['test','phone']}}
  const partial=packet(1,2);partial.items[1]={id:'C2',status:'pending',result:'需实机触屏'}
  const pending=exp(JSON.stringify({kind:'review',verdict:'PASS',summary:'结果已核实',pendingUserChecks:['请在设备上点按']}))
  const partialReport=await send('device not here',start,direction,double,approved,sendReview(partial),pending,'受限')
  assert.match(partialReport,/PASS · 已核部分通过/)
  assert.match(partialReport,/待用户确认：请在设备上点按[\s\S]*C2 待用户确认：需实机触屏\n方案偏差/)
  assert.doesNotMatch(partialReport,/PASS · 已通过/)
  console.log('PASS: expert pending checks remain distinct from a worker observation')
  const long=packet(1,24)
  const many={...submit,args:{...submit.args,checks:long.items.map((_,i)=>`test ${i+1}`)}}
  for(const [i,row] of long.items.entries()){
    row.result=`${i+1}：`+'测试'.repeat(108)
    row.sources=[`case-${i+1}.txt:1`]
  }
  const bigReport=await send('long report',start,direction,many,approved,sendReview(long),pass,'result')
  const bigView=await panel.view(scope)
  const nodes=bigView.children.filter(n=>n.type==='text').map(n=>n.text)
  assert.ok(nodes.every(n=>n.length<=2000))
  assert.ok(bigView.children.length<=32&&Buffer.byteLength(JSON.stringify(bigView))<=32768)
  assert.ok(nodes.join('\n').endsWith('[24] case-24.txt:1'))
  assert.ok(nodes.join('\n').includes(bigReport.slice(bigReport.indexOf('sample result'))))
  assert.match(bigReport,/C24 test 24[\s\S]*C24 已验证：24：.*\[24\]/)
  console.log('PASS: native panel and status retain all 24 locations, with no clipped text or excessive payload')
  const paragraphs='开头材料\n'+'段落\n\n'.repeat(70)+'字'.repeat(10400)+'\n[3] entry.js:42'
  const full=await send('large prose',...plan,{name:'mentor5_review',args:{summary:paragraphs}},pass,'result')
  assert.ok(full.endsWith(paragraphs))
  const sheet=await panel.view(scope)
  assert.ok(sheet.children.length<=32&&Buffer.byteLength(JSON.stringify(sheet))<=32768)
  assert.ok(sheet.children.every(n=>n.type!=='text'||n.text.length<=2000))
  assert.match(JSON.stringify(sheet),/开头材料.*完整报告见 \/mentor5 status.*entry.js:42/)
  console.log('PASS: long free-form Chinese paragraphs fit a native sheet; full status retains both ends')
  const oversize='x'.repeat(12010)
  const recovered=await send('oversize recovery',...plan,oversize,req=>{
    assert.match(JSON.stringify(req.messages),/未请求专家/);return 'shortened outcome'
  },pass)
  assert.match(recovered,/PASS · 已通过[\s\S]*验收 1 次/)
  assert.match(await send('oversize twice',...plan,oversize,oversize),/未验收 · 送审材料超限[\s\S]*验收 0 次/)
  console.log('PASS: oversize prose prompts once; no clipped review, phantom verdict or extra charge')
  let liveRef
  await send('event evidence',...plan,{name:'read',args:{file_path:'fixture.txt'}},()=>{
    const event=a.session.snapshotEvents().findLast(e=>e.type==='tool/result')
    liveRef=`event:${event.seq}`
    const evidence=packet();evidence.items[0].sources=[liveRef];return sendReview(evidence)
  },pass,'result')
  assert.ok((await status()).endsWith(`[1] ${liveRef}`))
  const stale=packet();stale.items[0].sources=[liveRef]
  await send('stale event',...plan,sendReview(stale),exp(req=>{
    const prompt=req.messages.flatMap(m=>m.content).findLast(b=>b.text?.startsWith('Mentor 005.')).text
    const payload=JSON.parse(prompt.split('\n').at(-1))
    assert.ok(payload.evidence.includes(liveRef));assert.deepEqual(payload.observedResultIds,[])
    return pass.answer
  }),'final')
  assert.ok((await status()).includes(liveRef))
  console.log('PASS: event existence is scoped to the current turn; a stale reference is not a local verdict')
  await send('stages',start,direction,async()=>{
    assert.match(await viewText(),/调查中.*实施权：未授予/);return submit
  },approved,async()=>{
    assert.match(await viewText(),/实施权：工程方案 v1.*按本版步骤实施/)
    return '执行结果'
  },pass)
  assert.match(await status(),/协作结束，无有效实施权/)
  console.log('PASS: panel distinguishes investigation, authorized implementation and expiry')
  await tap('arm')
  const routeDrift=async()=>{
    const child=ctx.agents.list().find(agent=>agent.session.header.parentSession===a.id)
    assert.ok(child,'active expert missing')
    const changed={provider:'custom-other',model:'other-model'}
    if(typeof child.model?.select==='function')child.model.select({...changed})
    else child.session.append('model/selection',{...changed})
    assert.equal(child.model.current().provider,changed.provider)
    assert.equal(child.model.current().model,changed.model)
    return {name:'read',args:{file_path:'fixture.txt'}}
  }
  const afterDrift=async req=>{
    assert.match(JSON.stringify(req.messages),/原方案审批已失效/)
    return 'report after route drift'
  }
  const drifted=await send('route drift',...plan,
    {name:'mentor5_review',args:{summary:'first route candidate'}},pass,
    routeDrift,{name:'mentor5_review',args:{summary:'after route drift'}},afterDrift,'still blocked')
  assert.match(drifted,/未验收 · 缺少获批方案/)
  assert.doesNotMatch(drifted,/PASS · 已通过|PASS · 已核部分通过/)
  console.log('PASS: expert route drift invalidates the grant and stale PASS without opening the panel')
  script.push(direction,submit,approved,cited('from command'),pass);await command('start manual task');assert.match(await settled(),/PASS/)
  console.log('PASS: manual prefix starts planning and delivery in original conversation')
  const finalCount=count
  const text=await viewText()
  assert.match(text,/最近协作报告.*手动启动.*验收 1 次 · 返工 0 次.*Token 用量/)
  assert.doesNotMatch(text,/返工原因|重复受阻点|manual task|from command/)
  await tap('arm');assert.match(await viewText(),/等待接入.*最近协作报告.*上次：PASS/);await tap('withdraw')
  await one.dispose();one=undefined
  assert.match(await viewText(),/最近协作报告.*手动启动/)
  assert.match(await viewText(),/候选正文见本对话。.*\[1\] fixture\.txt:1/)
  assert.doesNotMatch(await viewText(crypto.randomUUID()),/最近协作报告|手动启动/)
  assert.equal(count,finalCount);assert.equal(saved.size,1)
  console.log('PASS: latest report survives agent disposal, scoped by session, no extra requests')
}finally{clearTimeout(timer);await other?.dispose();await one?.dispose();await host.close()}
