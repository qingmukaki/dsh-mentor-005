// Run with `node verify/check.mjs`. Only the local DSH installation is needed.
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isolatedHost, yaml } from './offline-host.mjs'
import { cited, packet } from './review-fixture.mjs'
import * as plugin from '../index.js'
import { DEFAULT_EXPERT as expert } from '../models.js'

const worker = { provider: 'custom-ocg', model: 'deepseek-v4.1-flash' }
const preset = yaml.parse(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'))[0].insert[0].config
const base = { id: 'mentor5-test-parent', plugins: [
  { id: 'fs', name: '@deepseek-ai/dsh-tool-fs', config: { readImage: false, write: true, edit: true, applyPatch: false } },
  { id: 'search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
] }
const user = text => ({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const tool = (name, args) => ({ name, args })
const web = ['alpha', 'beta', 'gamma'].map(host => tool('web_fetch', { url: `https://${host}.invalid/info?q=QUERY_PRIVATE` }))
const missing = n => tool('read', { file_path: `absent-${n}.txt` })
const start = tool('mentor5_start', { task: 'explicit-goal' })
const ask = tool('mentor5_ask', { question: 'format-choice' })
const review = tool('mentor5_review', { summary: 'manual-candidate' })
const submitEvidence = tool('mentor5_review',{...review.args,evidence:packet()})
const direction = goal => ({ kind: 'direction', verdict:'APPROVE', summary: `DIRECTION_${goal}` })
const submit = tool('mentor5_plan',{facts:'fixture',steps:['implement'],checks:['test']})
const plan = goal => ({ kind: 'plan', verdict:'APPROVE', summary: `PLAN_${goal}` })
const pass = { kind: 'review', verdict: 'PASS', summary: 'verified' }
const revise = { kind: 'review', verdict: 'REVISE', summary: 'missing', feedback: 'FIX_MARKER' }
const workerStep = (reply, ...markers) => ({ op: 'worker', reply, markers })
const candidate = (summary,...markers)=>workerStep(cited(summary),...markers)
const adviserStep = (reply, marker, revision) => ({ op: reply.kind, reply, marker, revision })
const survey = web.map(call => workerStep(call))
const script = [], children = [], probes = [], subagents = [], published = []
let stage = 'setup', requests = 0, fault

// Never log request messages, tool results, status text, or thrown adapter errors.
class CheckFailure extends Error {}
function check(ok, label) { if (!ok) throw new CheckFailure(label) }
function healthy() {
  if (fault) throw fault
  check(!script.length, `missing request: ${script[0]?.op}`)
}
function answer(req) {
  requests++
  try {
    const next = script.shift()
    check(next, 'unexpected extra request')
    const route = next.op === 'worker' ? worker : expert
    check(req.provider === route.provider && req.model === route.model, `wrong route; expected ${next.op}`)
    const messages = JSON.stringify(req.messages)
    if (next.op === 'worker') {
      check(next.markers.every(marker => messages.includes(marker)), 'missing injected advice or history')
      check(!messages.includes('专用标注')&&!messages.includes('Consultation ID:'),'report metadata leaked to worker')
      return next.reply
    }
    check(req.tools.map(t => t.name).sort().join(',') === 'glob,grep,read', 'expert tools not read-only')
    check(req.sessionId===children.at(-1)?.id,'expert session changed')
    check(!/PARENT_PRIVATE|QUERY_PRIVATE|BODY_PRIVATE/.test(messages), 'parent context, query or tool body leaked')
    // Match this request, never a plan/review from earlier expert history.
    const prompt = req.messages.flatMap(m => m.content).findLast(b => b.type === 'text' && b.text.startsWith('Mentor 005.'))?.text
    check(prompt?.includes(`"kind":"${next.op}"`), `wrong expert operation; expected ${next.op}`)
    const raw = prompt.split('\n').at(-1)
    check(raw.length <= 12000, 'unbounded expert payload')
    const payload = JSON.parse(raw)
    next.inspect?.(payload)
    const field = { direction:'task',plan: 'task', review: 'summary', answer: 'question' }[next.op]
    check(payload[field]?.includes(next.marker), `wrong ${next.op} input`)
    if(next.op==='answer'){
      check(/Consultation ID: \d+\./.test(prompt),'missing consultation number')
      if(next.number)check(prompt.includes(`Consultation ID: ${next.number}.`),'wrong consultation number')
    }
    if(next.op==='answer'&&next.marker==='连续 3 个工作步骤全部失败'){
      check(['absent-3.txt','absent-4.txt','absent-5.txt'].every(x=>payload.question.includes(x)),'missing attempts')
      check(!payload.question.includes('absent-1.txt'),'pre-plan failure counted')
    }
    if (next.op === 'review') check(payload.revision === next.revision, 'wrong revision number')
    return JSON.stringify(next.reply)
  } catch (err) {
    // The loop may turn an adapter failure into a settled tool error. Preserve it.
    fault ??= err instanceof CheckFailure ? err : new CheckFailure('malformed model request')
    throw fault
  }
}

async function main() {
  const host = await isolatedHost(answer)
  const { ctx } = host
  let handle
  try {
    await host.installPreset(base)
    await host.installPreset(preset)
    await host.mount(plugin)
    ctx.on('agent/created', ({ agent }) => { if (agent.session.header.parentSession) children.push(agent) })
    handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd(), agentPreset: base.id },
      agentOptions: { ...worker }, setup: async scope => {
        await scope.get('agentPresets').mount(scope, base.id)
        // A parent-only synthetic source. Do not register an HTTP client.
        scope.get('tools').register({
          name: 'web_fetch', description: 'Return a fixed local fixture.', host: 'independent',
          parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false },
          output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
          isConcurrencySafe: () => true,
          async execute() { return 'BODY_PRIVATE' },
        })
        scope.get('tools').register({
          name:'present',description:'Report a finished fixture, without disk I/O.',host:'independent',
          parameters:{type:'object',properties:{},additionalProperties:false},
          output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
          isConcurrencySafe:()=>false,async execute(){published.push(true);return 'fixture published'},
        })
        scope.get('tools').register({
          name:'subagent',description:'Record a probe only, never spawn.',host:'independent',
          parameters:{type:'object',properties:{prompt:{type:'string'}},required:['prompt'],additionalProperties:false},
          output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
          isConcurrencySafe:()=>false,async execute({prompt}){subagents.push(prompt);return 'fixture subagent'},
        })
        // Observe dispatch without starting a process or contacting the network.
        scope.get('tools').register({
          name:'bash',description:'Record a probe only, never execute it.',host:'independent',
          parameters:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:false},
          output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
          isConcurrencySafe:()=>false,async execute({command}){probes.push(command);return 'fixture probe'},
        })
      } })
    const parent = handle.agent
    const tools = ctx.tools.getAll(parent).map(t => t.name).filter(name => name.startsWith('mentor5_')).sort()
    check(tools.join(',') === 'mentor5_ask,mentor5_history,mentor5_plan,mentor5_review,mentor5_start', 'missing mentor tools')
    const executorTools = ctx.tools.getAll(parent).map(t => t.name)
    check(['read','write','edit','bash','subagent','present'].every(name => executorTools.includes(name)), 'executor tool hidden')
    async function command(arg) {
      const count = requests
      const { result } = await ctx.commands.execute(parent, '/mentor5 ' + arg, [], AbortSignal.timeout(8000))
      healthy()
      check(result.kind === 'success' && requests === count, 'command failed or woke a model')
      return result.text
    }
    async function run(label, text, steps, { failures = 0, passed = false } = {}) {
      stage = label
      healthy()
      const seq = parent.session.seq, before = children.length
      const planned = steps.some(s => s.op !== 'worker')
      const expected = steps.filter(s => s.op === 'worker').flatMap(s => s.reply)
        .filter(reply => typeof reply !== 'string').map(call => call.name)
      script.push(...steps)
      const signal = AbortSignal.timeout(15000)
      const stop = () => parent.cancel({ kind: 'user' }, { keepInbox: false })
      signal.addEventListener('abort', stop, { once: true })
      try {
        parent.followup(user(text))
        await parent.whenIdle()
        check(!signal.aborted, 'turn timeout')
      } finally { signal.removeEventListener('abort', stop) }
      healthy()
      const events = await parent.session.readEvents(seq)
      const ends = events.filter(e => e.type === 'turn/end')
      check(ends.length === 1 && ends[0].data.reason.kind === 'completed', 'parent turn incomplete or duplicated')
      const calls = events.filter(e => e.type === 'tool/call').map(e => e.data.name)
      const results = events.filter(e => e.type === 'tool/result')
      check(calls.join(',') === expected.join(',') && results.length === calls.length, 'wrong committed tool sequence')
      check(results.filter(e => e.data.message.isError).length === failures, 'wrong tool failure count')
      check(children.length === before + Number(planned), 'unexpected expert count')
      if (planned) check(children.at(-1).session.header.parentSession === parent.id, 'wrong expert parent')
      check(ctx.agents.get(parent.id) === parent, 'original parent replaced')
      const status = await command('status')
      if (passed) {
        check(/^Mentor 005 · PASS · 已通过/m.test(status), 'no PASS recorded')
        check(!ctx.agents.get(children.at(-1).id), 'expert still active after PASS')
      }
      check(!/PARENT_PRIVATE|QUERY_PRIVATE|BODY_PRIVATE/.test(status), 'status leaked context')
      console.log('PASS:', label)
    }

    await command('status')
    await run('ordinary text', 'PARENT_PRIVATE', [workerStep('ordinary-answer')])
    await run('parallel sources in one wave', 'batch', [workerStep(web), workerStep('batch-answer')])
    const initial=[workerStep(start),adviserStep(direction('start'),'explicit-goal'),workerStep(submit),adviserStep(plan('start'),'explicit-goal')]
    await run('three successful waves only remind, no unsolicited plan','research',[...survey,workerStep('research done','调查提示')])
    await run('direction → investigation → proposal → automatic final audit', 'survey-goal', [
      workerStep(start),adviserStep(direction('survey'),'explicit-goal'),...survey,workerStep(submit),adviserStep(plan('survey'),'explicit-goal'), candidate('survey-candidate', 'PLAN_survey','checkIds'),
      adviserStep(pass, 'survey-candidate', 0),
    ], { passed: true })
    const surveyReport=await command('status')
    check(/执行者主动启动 · 第 1 步/.test(surveyReport),'wrong intervention step')
    check(surveyReport.includes('执行 · DeepSeek V4.1 Flash：入 50 / 出 10 · 缓存读 20')&&surveyReport.includes('专家 · Astra：入 30 / 出 6 · 缓存读 12'),'wrong post-intervention usage')
    await run('same parent after PASS', 'follow-up', [workerStep('continued', 'PARENT_PRIVATE', 'survey-candidate')])
    check(await command('status')===surveyReport,'an unrelated turn changed the last report')
    const files=tool('read',{file_path:'fixture.txt'})
    const source=n=>tool('web_fetch',{url:`https://single.invalid/entry-${n}`})
    await run('four investigation waves → reminder, no forced expert', 'diagnosis', [
      workerStep([files,source(1)]),workerStep([source(2),source(3)]),workerStep(source(4)),workerStep(source(5)),
      workerStep('diagnosis-result','调查提示'),
    ])
    await run('auto REVISE → one correction → auto PASS', 'fix-goal', [
      ...initial,...survey,candidate('candidate-v1', 'PLAN_start'), adviserStep(revise, 'candidate-v1', 0),
      candidate('candidate-v2', 'FIX_MARKER'), adviserStep(pass, 'candidate-v2', 1),
    ], { passed: true })
    check(/验收 2 次 · 返工 1 次[\s\S]*返工原因\n1. FIX_MARKER/.test(await command('status')),'lost revision feedback after PASS')
    await run('explicit start before threshold → no duplicate plan', 'explicit-goal', [
      ...initial, ...survey,
      candidate('explicit-candidate'), adviserStep(pass, 'explicit-candidate', 0),
    ], { passed: true })
    check((await command('status')).includes('执行者主动启动 · 第 1 步'),'wrong explicit start position')
    await run('two failed waves → no costly replan', 'failure-goal', [
      workerStep(missing(1)), workerStep(missing(2)),workerStep('failure-candidate','调查提示'),
    ], { failures: 2 })
    await run('explicit start → ask → review → no duplicate review', 'manual-goal', [
      ...initial,workerStep(ask),
      adviserStep({ kind: 'answer', answer: 'FORMAT_MARKER' }, 'format-choice'),
      workerStep(submitEvidence, 'FORMAT_MARKER'), adviserStep(pass, 'manual-candidate', 0), workerStep('manual-delivery'),
    ], { passed: true })
    stage = 'arm next'
    await command('next')
    await run('next → worker proposes before investigation', 'next-goal', [
      workerStep(start,'用户指定 · 下一条启用'),...initial.slice(1), candidate('next-candidate', 'PLAN_start'), adviserStep(pass, 'next-candidate', 0),
    ], { passed: true })
    check((await command('status')).includes('用户指定 · 下一条启用 · 第 1 步'),'wrong armed start position')
    await run('next consumed once; original history retained', 'continue', [
      workerStep('final', 'ordinary-answer', 'candidate-v2', 'next-candidate'),
    ])
    const updateNew=tool('mentor5_start',{task:'normalized update round',mode:'research',direction:'inspect',continueFrom:'new',update:true})
    await run('no-active update:true with continueFrom:new starts once; replay reuses the result','update new',[
      workerStep(updateNew),adviserStep(direction('normalized update round'),'normalized update round'),
      workerStep(updateNew),workerStep('done'),adviserStep(pass,'done',0),
    ],{passed:true})
    const updateStatus=await command('status')
    check(updateStatus.includes('调研协作（只读）')&&!updateStatus.includes('实施权：工程方案'),'normalized update inherited authority')
    await run('no-active update without a source gives an executable hint','update hint',[
      workerStep(tool('mentor5_start',{task:'no source update',update:true})),
      workerStep('retry with source','update:true','continueFrom'),
    ],{failures:1})
    const failSteps=(...ids)=>ids.map(n=>workerStep(missing(n)))
    const answerStep=(answer,marker)=>adviserStep({kind:'answer',answer},marker)
    const done=[candidate('delivered'),adviserStep(pass,'delivered',0)]
    const probe=command=>workerStep(tool('bash',{command}))
    const compound=probe('pwd; ls -la; ls -la ~ 2>/dev/null | head -50')
    const save=probe('curl -o /tmp/probe https://example.invalid')
    const forbidden=workerStep(tool('write',{file_path:'forbidden.txt',content:'unexpected'}))
    const unapprovedBatch=workerStep([
      tool('bash',{command:'mkdir -p tmp/work && printf x > tmp/work/a.txt'}),
      tool('bash',{command:"python3 - <<'PY'\nprint('fixture')\nPY"}),
      tool('write',{file_path:'forbidden.txt',content:'unexpected'}),
      tool('edit',{file_path:'forbidden.txt',old_string:'unexpected',new_string:'changed'}),
      tool('subagent',{prompt:'inspect only'}),
      tool('present',{}),
    ])
    const research=(extra={})=>workerStep(tool('mentor5_start',{task:'version probe',mode:'research',reason:'对象不明确',...extra}))
    const route=adviserStep(direction('research'),'version probe')
    const method=adviserStep(plan('research'),'version probe')
    const earlyBefore={probes:probes.length,writes:host.io.writeTargets,subagents:subagents.length,published:published.length}
    await run('unapproved executor tools are dispatched, not intercepted, while the prompt says no implementation','just look',[
      compound,save,compound,probe('echo test'),probe('ls -la ~/项目'),unapprovedBatch,
      workerStep('resolved','只有工程方案批准后下一步才有范围内实施权'),
    ],{failures:2})
    check(probes.length-earlyBefore.probes===7&&probes.includes(save.reply.args.command),'unexpected shell dispatch')
    check(host.io.writeTargets-earlyBefore.writes===2,'unapproved writes were not observed')
    check(subagents.length-earlyBefore.subagents===1&&published.length-earlyBefore.published===1,'unapproved delegate or publish tool was intercepted')
    await run('mixed local/remote investigation prompts once without forcing an expert','read only',[
      workerStep(files),workerStep(web[0]),workerStep('no need for an expert','对比本地文件与外部来源'),
    ])
    const independentBefore={probes:probes.length,writes:host.io.writeTargets}
    await run('an unapproved shell is observed, not intercepted, and independent review sees it','independent',[
      save,workerStep(files),workerStep(review),{...adviserStep(pass,'manual-candidate',0),inspect:p=>{
        check(p.plan===null&&p.process.includes('工具 2 次，失败 0 次'),'unapproved call missing from observations')
      }},workerStep('delivered'),
    ],{passed:true})
    check(probes.length-independentBefore.probes===1&&host.io.writeTargets===independentBefore.writes,'unapproved shell was not observed')
    await run('two-stage research → automatic candidate review → correction → PASS','diagnose',[
      research(),route,workerStep(files,'只读调查后'),workerStep('first diagnosis'),adviserStep(revise,'first diagnosis',0),
      workerStep('second diagnosis','FIX_MARKER'),{...adviserStep(pass,'second diagnosis',1),inspect:p=>{
        check(p.mode==='research'&&!p.full&&!p.plan&&p.process.includes('fixture.txt'),'wrong research evidence')
      }},
    ],{passed:true})
    check(/调研协作（只读）[\s\S]*对象不明确[\s\S]*方案审议 0 次[\s\S]*验收 2 次 · 返工 1 次/.test(await command('status')),'bad two-stage report')
    const fullBefore={probes:probes.length,writes:host.io.writeTargets}
    await run('full research is prompted as read-only; executor writes still reach the host','one version',[
      research({full:true}),route,workerStep(review),workerStep(submit),method,forbidden,compound,compound,save,
      workerStep(review),adviserStep(pass,'manual-candidate',0),forbidden,workerStep('delivered'),adviserStep(pass,'delivered',0),
    ],{failures:3,passed:true})
    check(host.io.writeTargets-fullBefore.writes===2&&probes.length-fullBefore.probes===3&&probes.includes(save.reply.args.command),'unexpected full-route dispatch')
    const fullStatus=await command('status')
    check(fullStatus.includes('方向 → 调查方案 → 验收')&&fullStatus.includes('调研协作（三审，只读）')&&fullStatus.includes('协作结束，无有效实施权'),'read-only full route or authority not shown')
    const localScript=`python3 - <<'PY'\nprint([n for n in range(3) if n > 1])\nPY`
    const remoteScript=`python3 - <<'PY'\nimport urllib.request\nprint(urllib.request.urlopen('https://public.invalid/data').status)\nPY`
    const analysisBefore={probes:probes.length,writes:host.io.writeTargets,subagents:subagents.length,published:published.length}
    await run('multiline probes, delegation, publishing and an unapproved write reach the host during investigation','analysis',[
      research(),route,workerStep(tool('subagent',{prompt:'inspect only'})),workerStep(tool('present',{})),
      probe(localScript),probe(remoteScript),probe(localScript+'\ntouch a'),forbidden,
      workerStep('no edits','未获实施权'),adviserStep(pass,'no edits',0),
    ],{passed:true,failures:1})
    check(probes.length-analysisBefore.probes===3&&probes.at(-1)===localScript+'\ntouch a'&&probes.at(-2)===remoteScript&&probes.at(-3)===localScript&&
      host.io.writeTargets-analysisBefore.writes===1&&subagents.length-analysisBefore.subagents===1&&
      published.length-analysisBefore.published===1,'wrong investigation dispatch')
    const denyProbe=parent.ctx.get('tools').guard(e=>e.name==='bash'?'host refused':undefined)
    const denyBefore=probes.length
    await run('host denial of a general script is never overridden or automatically retried','host permissions',[
      research(),route,probe(remoteScript),workerStep('denied by host'),adviserStep(pass,'denied by host',0),
    ],{passed:true,failures:1})
    denyProbe();check(probes.length===denyBefore,'host denial was bypassed')
    const voluntaryBefore=host.io.writeTargets
    await run('consultation → two-stage research → voluntary plan → REPLAN cannot be skipped','voluntary deepening',[
      workerStep(ask),answerStep('clarify','format-choice'),research(),route,workerStep(submit),
      adviserStep({kind:'plan',verdict:'REPLAN',summary:'new method',steps:['read again']},'version probe'),
      workerStep(review),workerStep(tool('mentor5_plan',{...submit.args,steps:['new method']})),method,forbidden,workerStep('delivered'),adviserStep(pass,'delivered',0),
    ],{failures:2,passed:true})
    check(host.io.writeTargets-voluntaryBefore===1&&(await command('status')).includes('主动加审调查方案'),'voluntary depth not recorded')
    await run('independent REVISE may voluntarily deepen on the same expert','escalate review',[
      workerStep(review),adviserStep(revise,'manual-candidate',0),research({full:true}),route,
      workerStep(submit),method,workerStep('repaired'),adviserStep(pass,'repaired',1),
    ],{passed:true})
    const noUpgradeBefore=host.io.writeTargets
    await run('research cannot become engineering by self-issued update; its write still reaches the host','no new instructions',[
      research(),route,workerStep(tool('mentor5_start',{task:'try to edit',mode:'engineering',update:true})),
      forbidden,workerStep('still read only','调研不能自行'),adviserStep(pass,'still read only',0),
    ],{passed:true,failures:2})
    const noUpgrade=await command('status')
    check(host.io.writeTargets-noUpgradeBefore===1&&noUpgrade.includes('调研协作（只读）')&&noUpgrade.includes('协作结束，无有效实施权'),'self-issued transition changed mode or authority')
    await run('standalone consultation → follow-up, no direction, plan or review','questions',[
      workerStep(ask),answerStep('first?','format-choice'),workerStep(tool('mentor5_ask',{question:'further detail'})),
      answerStep('answer only','further detail'),workerStep('report','answer only'),
    ])
    check((await command('status')).includes('咨询结束 · 未验收')&&!ctx.agents.get(children.at(-1).id),'question opened a review or leaked child')
    await run('ask then plan work with the same expert','use answer',[
      workerStep(ask),answerStep('how','format-choice'),...initial,...done,
    ],{passed:true})
    await run('direct review of existing work skips planning','review only',[
      workerStep(review),adviserStep(pass,'manual-candidate',0),workerStep('delivered'),
    ],{passed:true})
    const standaloneBefore=host.io.writeTargets
    await run('standalone REVISE grants no implementation; its write is observed, not intercepted','review only',[
      workerStep(review),adviserStep(revise,'manual-candidate',0),workerStep(tool('write',{file_path:'forbidden.txt',content:'test'})),workerStep('report issues'),
    ],{failures:1})
    const standaloneStatus=await command('status')
    check(standaloneStatus.includes('独立复核需返修')&&standaloneStatus.includes('协作结束，无有效实施权')&&
      !ctx.agents.get(children.at(-1).id)&&host.io.writeTargets-standaloneBefore===1,'direct review side effect or authority leak')
    await run('pending user checks remain visible in delivery and report','offline checks',[
      ...initial,candidate('candidate'),adviserStep({...pass,pendingUserChecks:['DEVICE_PENDING']},'candidate',0),workerStep('partial','DEVICE_PENDING'),
    ])
    check((await command('status')).includes('待用户确认：DEVICE_PENDING'),'pending user checks missing')
    await run('same batch cannot commit direction, proposal and acceptance','separate decisions',[
      workerStep([start,submit,review]),adviserStep(direction('separate'),'explicit-goal'),...initial.slice(2),...done,
    ],{passed:true,failures:2})
    const present=tool('present',{})
    const publishBefore=published.length
    await run('publishing before and after PASS is not intercepted and does not invalidate PASS','publish',[
      ...initial,workerStep(present),workerStep(submitEvidence),adviserStep(pass,'manual-candidate',0),workerStep(present),workerStep('report','fixture published'),
    ],{passed:true})
    check(published.length-publishBefore===2,'publish tool was intercepted')
    const writeBefore=host.io.writes
    await run('writing and editing after PASS need a fresh review','write again',[
      ...initial,workerStep(submitEvidence),adviserStep(pass,'manual-candidate',0),
      workerStep(tool('write',{file_path:'artifact.txt',content:'change'})),
      workerStep(tool('edit',{file_path:'artifact.txt',old_string:'change',new_string:'changed'})),...done,
    ],{passed:true})
    check(host.io.artifact==='changed'&&host.io.writes-writeBefore===2,'write and edit did not both execute')
    check((await command('status')).includes('验收 2 次'),'stale PASS survived a write')
    const minor={kind:'review',verdict:'AMEND',summary:'local wording fix',correction:'CORRECTED_FINAL_TEXT',pendingUserChecks:['AMEND_PENDING']}
    const plainAmend={kind:'review',verdict:'AMEND',summary:'local wording fix',correction:'CORRECTED_FINAL_TEXT'}
    await run('explicit review AMEND is a corrected PASS; tool response and report carry correction','amend manual',[
      ...initial,workerStep(review),adviserStep(plainAmend,'manual-candidate',0),
      workerStep('final answer','AMEND 修正通过','CORRECTED_FINAL_TEXT'),
    ])
    const amendReport=await command('status')
    check(amendReport.includes('AMEND · 修正通过')&&amendReport.includes('AMEND 修正通过')&&
      amendReport.includes('CORRECTED_FINAL_TEXT')&&!amendReport.includes('待用户确认：AMEND_PENDING')&&
      amendReport.includes('验收 1 次'),'manual AMEND report mismatch')
    await run('automatic final AMEND injects one correction and does not re-review','amend auto',[
      ...initial,workerStep('initial candidate'),adviserStep(minor,'initial candidate',0),
      workerStep('corrected answer','AMEND 修正通过','CORRECTED_FINAL_TEXT','AMEND_PENDING'),
    ])
    const autoAmend=await command('status')
    check(autoAmend.includes('AMEND · 已核部分通过，仍待用户确认')&&autoAmend.includes('CORRECTED_FINAL_TEXT')&&
      autoAmend.includes('专家修订 1 次')&&autoAmend.includes('验收 1 次 · 返工 0 次')&&
      !autoAmend.includes('验收 2 次'),'automatic AMEND did not finish once')
    const manual=evidence=>workerStep(tool('mentor5_review',{summary:'same summary',evidence}))
    const oversize={...submitEvidence,args:{...submitEvidence.args,process:'x'.repeat(12000)}}
    await run('oversized material spends no review; summary alone carries the current engineering plan','one summary',[
      ...initial,workerStep(oversize),workerStep(review,'12000','下一步生效','工程方案 v1','越界先重审'),
      {...adviserStep(pass,'manual-candidate',0),inspect:p=>{
        check(p.plan.version===1&&p.plan.checkIds.join(',')==='C1'&&p.plan.checks.join(',')==='test'&&!p.evidence,'wrong plan or fabricated material')
      }},workerStep(review,'保留关键出处'),workerStep('done'),
    ],{passed:true,failures:1})
    const local=await command('status')
    check(local.includes('验收 1 次 · 返工 0 次')&&local.endsWith('manual-candidate'),'local error charged or material lost')
    await run('uncited automatic prose and a single targeted supplement use the same collaboration','automatic recovery',[
      ...initial,workerStep('initial outcome'),adviserStep(revise,'initial outcome',0),
      workerStep('only one test rerun','可只补变化','仅限原范围返修'),{...adviserStep(pass,'only one test rerun',1),inspect:p=>{
        check(p.previousFeedback==='FIX_MARKER'&&!JSON.stringify(p).includes('initial outcome'),'feedback missing or entire report repeated')
      }},
    ],{passed:true})
    const long='普通内容'.repeat(1200)+' [9]\nhttps://example.org/data?token=QUERY_PRIVATE\n[4] tail.js:8-20'
    await run('free-form automatic candidate keeps its tail and public links; no mandatory footnotes','no invention',[
      ...initial,workerStep(long),{...adviserStep(pass,'[4] tail.js:8-20',0),inspect:p=>{
        check(p.summary.includes('[9]')&&p.summary.includes('https://example.org/data')&&!p.summary.includes('QUERY_PRIVATE'),'candidate clipped or unfiltered')
      }},
    ],{passed:true})
    check((await command('status')).endsWith('[4] tail.js:8-20'),'automatic location was lost')
    await run('empty verdict cannot become a local rejection or PASS','invalid result',[
      ...initial,workerStep('natural candidate'),adviserStep({kind:'review',summary:'no verdict'},'natural candidate',0),
    ])
    check(/^Mentor 005 · 未完成 · 未验收/.test(await command('status')),'invalid protocol presented as a decision')
    await run('AMEND without correction is an invalid receipt, never a corrected PASS','invalid amend',[
      ...initial,workerStep('amend candidate'),adviserStep({kind:'review',verdict:'AMEND',summary:'missing correction'},'amend candidate',0),
    ])
    const invalidAmend=await command('status')
    check(/^Mentor 005 · 未完成 · 未验收/.test(invalidAmend)&&!invalidAmend.includes('AMEND · 修正通过')&&
      !invalidAmend.includes('PASS · 已通过'),'AMEND without correction passed')
    const compat=(extra={})=>workerStep(tool('mentor5_review',{summary:'plain report',evidence:{items:packet().items},...extra}))
    await run('old misplaced fields and absent version reach expert without inventing v0','legacy research',[
      research(),route,compat({version:0,issues:'recovered',risks:'limited'}),{...adviserStep(revise,'plain report',0),inspect:p=>{
        check(!p.plan&&p.evidence.includes('recovered')&&p.evidence.includes('limited'),'misplaced notes lost')
      }},compat({version:0}),adviserStep(revise,'plain report',1),compat(),compat({summary:'one new observation'}),
      adviserStep(pass,'one new observation',2),workerStep('done'),
    ],{passed:true})
    check((await command('status')).includes('验收 3 次 · 返工 2 次'),'a hand-copied version spent a review')
    await run('optional investigation plan needs neither hand-copied version nor item IDs','voluntary plan',[
      research(),route,workerStep(submit),method,compat({version:97}),{...adviserStep(pass,'plain report',0),inspect:p=>{
        check(p.mode==='research'&&p.plan.version===1&&p.plan.checks[0]==='test','worker version replaced approved plan')
      }},workerStep('report'),
    ],{passed:true})
    const fix=packet();fix.items[0].sources=['verify/offline-host.mjs:51-53']
    await run('changing only the evidence after REVISE triggers a new review and replaces old locations','repair the reference',[
      ...initial,manual(packet()),adviserStep(revise,'same summary',0),manual(fix),adviserStep(pass,'same summary',1),workerStep('final'),
    ],{passed:true})
    const fresh=await command('status')
    check(!fresh.includes('[1] fixture.txt')&&fresh.endsWith('[1] verify/offline-host.mjs:51-53'),'rejected evidence leaked')
    await run('file mutation removes a previous PASS; only a fresh decision can restore it','invalidate and stop',[
      ...initial,manual(fix),adviserStep(pass,'same summary',0),workerStep(tool('write',{file_path:'artifact.txt',content:'again'})),
      workerStep('no fresh evidence'),adviserStep(revise,'no fresh evidence',0),workerStep('no fresh evidence'),
    ])
    check(!/\[1\] verify|PASS · 已通过/.test(await command('status')),'mutation left old citations visible')
    await run('a general script after PASS also requires a fresh review','script freshness',[
      ...initial,workerStep(review),adviserStep(pass,'manual-candidate',0),probe(localScript),workerStep('confirmed again'),adviserStep(pass,'confirmed again',0),
    ],{passed:true})
    check((await command('status')).includes('验收 2 次'),'old PASS survived a script')
    const failed=packet();failed.items[0].status='failed'
    await run('only expert judges legacy claims; a worker status cannot veto a valid decision','conflict',[
      ...initial,manual(failed),adviserStep(pass,'same summary',0),workerStep('accepted'),
    ],{passed:true})
    check(/PASS · 已通过[\s\S]*C1 未通过/.test(await command('status')),'worker claim or verdict was rewritten')
    const independent={version:0,items:[{id:'C1',status:'verified',result:'状态只读',sources:['fixture.txt:1']}]}
    await run('optional source references for direct review do not require an implementation plan','standalone sources',[
      manual(independent),{...adviserStep(pass,'same summary',0),inspect:p=>{
        check(!p.plan&&p.evidence.includes('fixture.txt:1'),'independent sources disappeared')
      }},workerStep('report'),
    ],{passed:true})
    const redraft={kind:'plan',verdict:'REPLAN',summary:'change route',steps:['new proposal']}
    const redraftBefore=host.io.writeTargets
    await run('REPLAN grants no execution authority; unchanged replay costs nothing, an executor write still reaches the host','redraft',[
      ...initial.slice(0,3),adviserStep(redraft,'explicit-goal'),workerStep(submit),
      workerStep(tool('write',{file_path:'forbidden.txt',content:'test'})),
      workerStep(tool('mentor5_plan',{...submit.args,steps:['new implementation']})),adviserStep(plan('after'),'explicit-goal'),...done,
    ],{passed:true,failures:1})
    check(host.io.writeTargets-redraftBefore===1&&(await command('status')).includes('要求重拟 1 次'),'redraft grant or report incorrect')
    await run('post-plan failures → original expert → new attempts → same expert → PASS','failure-run',[
      ...failSteps(1,2),...initial,...failSteps(3,4,5),
      answerStep('STALL_HINT_A','连续 3 个工作步骤全部失败'),workerStep(missing(6),'STALL_HINT_A'),...failSteps(7,8),
      answerStep('SECOND_HINT','absent-8.txt'),candidate('delivered','SECOND_HINT'),adviserStep(pass,'delivered',0),
    ],{passed:true,failures:8})
    const same=workerStep(web[0])
    await run('unchanged read loop → private data excluded → advice before delivery','repeat-run',[
      ...initial,same,same,same,answerStep('STALL_HINT_B','重复相同只读检查'),candidate('changed-path','STALL_HINT_B'),adviserStep(pass,'changed-path',0),
    ],{passed:true})
    await run('parallel failures, progress and new sources never count as a stall','making-progress',[
      ...initial,workerStep([missing(1),missing(2),missing(3)]),workerStep(missing(4)),workerStep(files),...failSteps(5,6),...survey,...done,
    ],{passed:true,failures:6})
    await run('voluntary answer → A/B replay suppressed across automatic and manual paths','voluntary',[
      ...initial,...failSteps(1,2),workerStep(ask),answerStep('voluntary-answer','format-choice'),...failSteps(1,2,1,2),
      workerStep(ask),candidate('delivered','本次未调用专家'),adviserStep(pass,'delivered',0),
    ],{passed:true,failures:6})
    check((await command('status')).includes('求助 1 次（主动 1 / 自动 0）'),'duplicate counted as consultation')
    await run('four voluntary questions with new results → auto-ask → review','limit',[
      ...initial,...[1,2,3,4].flatMap(i=>[workerStep(source(i)),workerStep(ask),answerStep(`reply-${i}`,'format-choice')]),
      ...failSteps(3,4,5),answerStep('fifth','absent-5.txt'),candidate('delivered','fifth'),adviserStep(pass,'delivered',0),
    ],{passed:true,failures:3})
    await run('follow-ups need no tool event; exact repeat is suppressed','repeat',[
      ...initial,same,same,same,answerStep('STOP_REPEAT','重复相同只读检查'),workerStep(ask),
      answerStep('new reply','format-choice'),workerStep(ask),workerStep(tool('mentor5_ask',{question:'clarification'}),'本次未调用专家'),
      answerStep('ok','clarification'),same,same,same,...done,
    ],{passed:true})
    await run('four automatic consultations on new attempts → one expert and PASS','many',[
      ...initial,...[10,20,30,40].flatMap(i=>[...failSteps(i,i+1,i+2),answerStep(`hint${i}`,`absent-${i+2}.txt`)]),
      candidate('delivered','hint40'),adviserStep(pass,'delivered',0),
    ],{passed:true,failures:12})
    const tagged=(number,issue,marker='format-choice')=>({...adviserStep({kind:'answer',answer:`hint-${number}`,issue},marker),number})
    await run('report: mixed requests, numeric references, one-off tag hidden, no extra turns','tags',[
      ...initial,workerStep(ask),tagged(1,'专用标注：加载失败'),workerStep(source(1)),workerStep(ask),tagged(2,'单次问题'),
      ...failSteps(3,4,5),tagged(3,1,'absent-5.txt'),workerStep(source(2)),workerStep(ask),tagged(4,3),...done,
    ],{passed:true,failures:3})
    const taggedReport=await command('status')
    check(taggedReport.includes('求助 4 次（主动 3 / 自动 1）')&&taggedReport.includes('专用标注：加载失败 ×3'),'wrong grouping or split')
    check(!/单次问题|返工原因|format-choice|absent-5/.test(taggedReport),'one-off or raw activity leaked')
    await run('report: malformed and forward tags ignored without losing the answer','bad-tags',[
      ...initial,workerStep(ask),tagged(1,2),workerStep(source(1)),workerStep(ask),tagged(2,{bad:'bad'}),
      candidate('delivered','hint-1','hint-2'),adviserStep(pass,'delivered',0),
    ],{passed:true})
    const invalidReport=await command('status')
    check(invalidReport.includes('求助 2 次（主动 2 / 自动 0）')&&!invalidReport.includes('重复受阻点'),'invalid tags affected report')
    await command('off')
    await run('auto off preserves explicit planning and review without auto-ask','disabled',[
      ...initial,workerStep(ask),answerStep('first','format-choice'),workerStep(ask),...failSteps(3,4,5),
      workerStep(ask),answerStep('second','format-choice'),...done,
    ],{passed:true,failures:3})
    await command('on')
    let denied=0
    const remove=parent.ctx.get('tools').guard(e=>{if(e.name==='mentor5_ask'){denied++;return 'denied'}})
    await run('denied auto-ask does not retry or prevent review','guard',[
      ...initial,...failSteps(1,2,3,4,5,6),...done,
    ],{passed:true,failures:6})
    remove();check(denied===1,'denied auto-ask not single-shot')
    check((await command('status')).includes('求助 0 次'),'denied request counted as consultation')
  } finally { await handle?.dispose(); await host.close() }
  healthy()
}

// Backstop for a stalled hook, command, or teardown that ignores cancellation.
const watchdog = setTimeout(() => { console.error('FAIL:', stage, 'suite timeout'); process.exit(1) }, 60000)
try { await main() } catch (error) {
  const reason = fault ?? error
  console.error('FAIL:', stage, `request #${requests}`, reason instanceof CheckFailure ? reason.message : 'host error')
  process.exitCode = 1
} finally { clearTimeout(watchdog) }
