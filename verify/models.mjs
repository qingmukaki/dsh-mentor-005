import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isolatedHost, yaml } from './offline-host.mjs'
import { cited } from './review-fixture.mjs'
import * as plugin from '../index.js'

const rows = yaml.parse(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'))[0].insert
const base = { id: 'local-test', plugins: [{ id: 'files', name: '@deepseek-ai/dsh-tool-fs', config: { read: true, readImage: false, write: true, edit: true, applyPatch: false } }] }
const astra = { provider: 'custom-0-178go', model: 'gpt-6.3-astra' }
const deepseek = { provider: 'custom-ocg', model: 'deepseek-v4.1-flash' }
const other = { provider: 'custom-other', model: 'other-model' }
const think = { provider: 'custom-think', model: 'think-model' }
const plan = JSON.stringify({ kind: 'direction',verdict:'APPROVE',summary:'inspect' })
const approved=JSON.stringify({kind:'plan',verdict:'APPROVE',summary:'go'})
const submit={name:'mentor5_plan',args:{facts:'fixture',steps:['one'],checks:['regression']}}
const pass = JSON.stringify({ kind: 'review', verdict: 'PASS', summary: 'approved' })
const script = []
let fault, currentParent, count = 0

const expertStep = (route, answer, extra = {}) => ({ expert: true, ...route, ...extra, answer })
// All final worker replies in this suite finish an engineering command.
const workerStep = (route, reply, extra = {}) => ({ expert: false, ...route, ...extra, reply:typeof reply==='string'?cited(reply):reply })

const host = await isolatedHost(async req => {
  count++
  try {
    const next = script.shift()
    assert.ok(next, `unexpected request #${count}`)
    assert.equal(req.provider, next.provider, `wrong provider at #${count}`)
    assert.equal(req.model, next.model, `wrong model at #${count}`)
    if (next.reasoningEffort !== undefined) assert.equal(req.reasoningEffort, next.reasoningEffort, `wrong reasoning at #${count}`)
    if (next.expert) {
      assert.ok(currentParent && req.sessionId !== currentParent.id, 'expert reused parent session')
      const names = req.tools.map(t => t.name)
      assert.ok(names.includes('read'), 'expert has no read tool')
      assert.ok(names.every(name => ['glob', 'grep', 'read'].includes(name)), 'expert tools are not read-only')
      if(next.answer===plan){
        // Every command goes through an actual worker proposal and second
        // expert decision on the locked route before the scenario continues.
        script.unshift(workerStep(currentParent.model.current(),submit),{...next,answer:approved})
      }
      return typeof next.answer === 'function' ? await next.answer(req) : next.answer
    }
    assert.equal(req.sessionId, currentParent.id, 'executor session changed')
    return typeof next.reply === 'function' ? await next.reply(req) : next.reply
  } catch (error) {
    if (!req.signal.aborted) fault ??= error
    throw error
  }
})

const { ctx } = host
const watchdog = setTimeout(() => { console.error('FAIL: model suite timeout'); process.exit(1) }, 50000)
try {
  await host.installPreset(base)
  await host.installPreset(rows[0].config)
  const saved = new Map()
  const globalSaved = new Map()
  const failRead = new Set()
  const storage = {
    async get(key) { return globalSaved.get(key) },
    async set(key, data) { globalSaved.set(key, structuredClone(data)) },
    async delete(key) { return globalSaved.delete(key) },
    session: id => ({
      async set(key, data) { saved.set(id + key, structuredClone(data)) },
      async get(key) { if (failRead.has(id)) throw Error('storage offline'); return saved.get(id + key) },
      async delete(key) { return saved.delete(id + key) },
    }),
  }
  let panel
  const panels = {}
  let settingsFn
  ctx.provide('dshGo', { storage, settings: fn => { settingsFn = fn }, panel: (id, value) => { panels[id] = value; if (id === 'mentor5') panel = value } })
  await host.mount(plugin)
  assert.ok(panel, 'panel was not mounted')
  assert.ok(panels['mentor5-expert'], 'expert settings panel was not mounted')

  const open = (route, sessionId = randomUUID()) => ctx.agents.create({
    sessionId, meta: { cwd: process.cwd(), agentPreset: base.id }, agentOptions: { ...route },
    setup: async c => { await c.get('agentPresets').mount(c, base.id) },
  })
  const command = async (agent, input) => {
    const { result } = await ctx.commands.execute(agent, '/mentor5 ' + input, [], AbortSignal.timeout(8000))
    return result
  }
  const status = async agent => {
    const result = await command(agent, 'status')
    assert.equal(result.kind, 'success', result.text)
    return result.text
  }
  const view = agent => panel.view({ sessionId: agent.id })
  const tap = async (agent, id, pick) => {
    const v = await view(agent)
    const items = (v.children ?? []).flatMap(c => c.items ?? [])
    const item = items.find(i => i.action?.id === id && (!pick || pick(i.action.args)))
    assert.ok(item, `missing action ${id}`)
    return panel.actions[id]({ sessionId: agent.id }, { value: item.action.args })
  }
  const chooseExpert = async (agent, route) => {
    const opened = await tap(agent, 'expertOpen')
    assert.ok(opened.refresh, 'expert picker did not open')
    await tap(agent, 'expertPick', args => args.provider === route.provider && !args.model)
    return tap(agent, 'expertPick', args => args.provider === route.provider && args.model === route.model)
  }
  const healthy = () => {
    if (fault) throw fault
    assert.equal(script.length, 0, 'missing requests')
  }
  const settled = async agent => {
    await agent.whenIdle()
    healthy()
    const end = agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')
    assert.equal(end?.data.reason.kind, 'completed', 'parent turn incomplete')
    return status(agent)
  }
  const toolCount = agent => ctx.tools.getAll(agent).filter(t => t.name.startsWith('mentor5_')).length

  // Any local top-level model can open the expert workflow; the expert model is
  // chosen independently from the conversation's selectable model catalog.
  const parentA = await open(astra)
  currentParent = parentA.agent
  assert.equal(toolCount(parentA.agent), 5, 'astra conversation cannot use mentor')
  assert.deepEqual(host.io.modelLists, [], 'opening a conversation fetched the catalog')
  for (const mode of ['off','on']) {
    assert.equal((await command(currentParent, mode)).kind, 'success')
    script.push(workerStep(astra, req=>{
      const schema = req.tools.filter(t=>t.name.startsWith('mentor5_'))
      assert.equal(schema.length,5)
      assert.ok(Buffer.byteLength(JSON.stringify(schema))<3000)
      const messages=JSON.stringify(req.messages)
      assert.match(messages,/自动关闭仅按用户指定启动/)
      assert.match(JSON.stringify(req.messages.at(-1)),mode==='off'?/自动协作已关闭/:/自动协作已开/)
      return '普通答复'
    }))
    currentParent.followup({id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text:'简单问题'}]})
    await settled(currentParent)
  }
  assert.equal(count,2,'ordinary turns added a model call')
  assert.deepEqual(host.io.modelLists, [], 'ordinary turns enumerated models')
  const initial = JSON.stringify(await view(parentA.agent))
  assert.match(initial, /执行 Astra · 专家 Astra/)
  assert.doesNotMatch(initial, /当前会话不可用|模型不适用/)
  assert.deepEqual(host.io.modelLists, [], 'opening the status panel fetched all models')
  await tap(parentA.agent, 'expertOpen')
  assert.ok(host.io.modelLists.includes('custom-broken'))
  assert.ok(host.io.modelLists.includes(deepseek.provider))
  console.log('PASS: idle, ordinary on/off turns and status do not list models; the first picker does')
  const picker = JSON.stringify(await view(parentA.agent))
  assert.match(picker, /选择专家渠道/)
  assert.match(picker, /OpenCode Go/)
  assert.match(picker, /未配置渠道/)
  assert.match(picker, /加载失败/)
  await tap(parentA.agent, 'expertPick', args => args.provider === deepseek.provider && !args.model)
  assert.match(JSON.stringify(await view(parentA.agent)), /DeepSeek V4\.1 Flash/)
  const selected = await tap(parentA.agent, 'expertPick', args => args.provider === deepseek.provider && args.model === deepseek.model)
  assert.match(selected.toast, /已选 DeepSeek V4\.1 Flash/)
  assert.deepEqual(saved.get(parentA.agent.id + 'mentor5.expert'), deepseek)
  script.push(expertStep(deepseek, plan), workerStep(astra, 'done'), expertStep(deepseek, pass))
  const started = await command(parentA.agent, 'start astra talks to deepseek')
  assert.equal(started.kind, 'success', started.text)
  const report = await settled(parentA.agent)
  assert.match(report, /Mentor 005 · PASS · 已通过/)
  assert.match(report, /执行 · Astra：入 20 \/ 出 4 · 缓存读 8/)
  assert.match(report, /专家 · DeepSeek V4\.1 Flash：入 30 \/ 出 6 · 缓存读 12/)
  assert.match(JSON.stringify(await view(parentA.agent)), /执行 Astra · 专家 DeepSeek V4\.1 Flash/)
  console.log('PASS: any conversation model; Astra executor with DeepSeek expert; default Astra')

  // Switching the executor mid-collaboration continues the task and attributes
  // the new model's usage separately.
  const parentB = await open(astra)
  currentParent = parentB.agent
  await chooseExpert(parentB.agent, deepseek)
  const switchExecutor = workerStep(astra, async () => {
    if (typeof parentB.agent.model?.select === 'function') parentB.agent.model.select(other)
    else parentB.agent.session.append('model/selection', { ...other })
    return { name: 'read', args: { file_path: 'fixture.txt' } }
  })
  script.push(expertStep(deepseek, plan), switchExecutor, workerStep(other, 'switched'), expertStep(deepseek, pass))
  const switchedStart = await command(parentB.agent, 'start switch executor')
  assert.equal(switchedStart.kind, 'success', switchedStart.text)
  const switchedReport = await settled(parentB.agent)
  assert.match(switchedReport, /Mentor 005 · PASS · 已通过/)
  assert.match(switchedReport, /执行 · Astra：入 20 \/ 出 4 · 缓存读 8/)
  assert.match(switchedReport, /执行 · Other Model：入 10 \/ 出 2 · 缓存读 4/)
  assert.match(switchedReport, /专家 · DeepSeek V4\.1 Flash：入 30 \/ 出 6 · 缓存读 12/)
  console.log('PASS: executor switch mid-collaboration keeps task and splits usage')

  // A new expert choice is saved during an active collaboration, but the
  // current expert is locked and only the next collaboration uses the new one.
  const parentC = await open(astra)
  currentParent = parentC.agent
  await chooseExpert(parentC.agent, deepseek)
  let lockedToast
  script.push(expertStep(deepseek, plan), workerStep(astra, async () => {
    const changed = await chooseExpert(parentC.agent, other)
    lockedToast = changed.toast
    return cited('first done')
  }), expertStep(deepseek, pass))
  const firstStart = await command(parentC.agent, 'start lock expert')
  assert.equal(firstStart.kind, 'success', firstStart.text)
  const firstReport = await settled(parentC.agent)
  assert.match(firstReport, /Mentor 005 · PASS · 已通过/)
  assert.match(lockedToast ?? '', /下次协作生效/)
  assert.deepEqual(saved.get(parentC.agent.id + 'mentor5.expert'), other)
  script.push(expertStep(other, plan), workerStep(astra, 'second done'), expertStep(other, pass))
  const secondStart = await command(parentC.agent, 'start second task')
  assert.equal(secondStart.kind, 'success', secondStart.text)
  const secondReport = await settled(parentC.agent)
  assert.match(secondReport, /Mentor 005 · PASS · 已通过/)
  assert.match(secondReport, /专家 · Other Model：入 30 \/ 出 6 · 缓存读 12/)
  console.log('PASS: expert choice locks the active task and applies next time')

  // A cold conversation without an agent can already choose its expert; the
  // choice is stored for that session id and inherited when the agent appears.
  const coldId = randomUUID()
  const coldAgent = { id: coldId }
  const coldView = JSON.stringify(await view(coldAgent))
  assert.match(coldView, /等待任务/)
  assert.match(coldView, /选择专家模型/)
  const coldOpened = await tap(coldAgent, 'expertOpen')
  assert.ok(coldOpened.refresh, 'cold expert picker did not open')
  await tap(coldAgent, 'expertPick', args => args.provider === other.provider && !args.model)
  const coldPick = await tap(coldAgent, 'expertPick', args => args.provider === other.provider && args.model === other.model)
  assert.match(coldPick.toast, /已选 Other Model/)
  assert.deepEqual(saved.get(coldId + 'mentor5.expert'), other)
  const parentG = await open(astra, coldId)
  currentParent = parentG.agent
  script.push(expertStep(other, plan), workerStep(astra, 'cold choice'), expertStep(other, pass))
  const coldStart = await command(parentG.agent, 'start cold choice')
  assert.equal(coldStart.kind, 'success', coldStart.text)
  const coldReport = await settled(parentG.agent)
  assert.match(coldReport, /Mentor 005 · PASS · 已通过/)
  assert.match(coldReport, /专家 · Other Model：入 30 \/ 出 6 · 缓存读 12/)
  console.log('PASS: cold conversation selects an expert before its agent exists')

  // A stored model that disappeared from the current catalog fails clearly,
  // never silently falls back to the default Astra, and makes no model call.
  const badId = randomUUID()
  saved.set(badId + 'mentor5.expert', { provider: deepseek.provider, model: 'not-a-model' })
  const parentD = await open(astra, badId)
  currentParent = parentD.agent
  const before = count
  const failed = await command(parentD.agent, 'start bad expert')
  assert.equal(failed.kind, 'error', failed.text)
  assert.match(failed.text, /专家模型不可用/)
  assert.equal(count, before, 'unavailable expert must not call a model')
  const failedStatus = await status(parentD.agent)
  assert.match(failedStatus, /未启动 · 专家模型不可用/)
  healthy()
  console.log('PASS: unavailable expert errors explicitly without fallback')

  // A corrupt stored choice is shown as a problem and blocks launch until the
  // user explicitly picks an expert, after which the conversation can proceed.
  const corruptId = randomUUID()
  saved.set(corruptId + 'mentor5.expert', { provider: deepseek.provider })
  const parentE = await open(astra, corruptId)
  currentParent = parentE.agent
  const beforeCorrupt = count
  const corruptStart = await command(parentE.agent, 'start corrupt')
  assert.equal(corruptStart.kind, 'error', corruptStart.text)
  assert.match(corruptStart.text, /配置无效/)
  assert.equal(count, beforeCorrupt, 'corrupt expert must not call a model')
  const corruptView = JSON.stringify(await view(parentE.agent))
  assert.match(corruptView, /专家模型未就绪/)
  assert.match(corruptView, /配置无效/)
  assert.match(corruptView, /选择专家模型/)
  const recoveredPick = await chooseExpert(parentE.agent, deepseek)
  assert.match(recoveredPick.toast, /已选 DeepSeek V4\.1 Flash/)
  script.push(expertStep(deepseek, plan), workerStep(astra, 'recovered'), expertStep(deepseek, pass))
  const recoveredStart = await command(parentE.agent, 'start recovered')
  assert.equal(recoveredStart.kind, 'success', recoveredStart.text)
  assert.match(await settled(parentE.agent), /Mentor 005 · PASS · 已通过/)
  console.log('PASS: corrupt expert choice blocks launch until explicitly replaced')

  // Reading persisted state can fail too; that must not silently become Astra.
  const offlineId = randomUUID()
  failRead.add(offlineId)
  const parentF = await open(astra, offlineId)
  currentParent = parentF.agent
  const beforeOffline = count
  const offlineStart = await command(parentF.agent, 'start offline')
  assert.equal(offlineStart.kind, 'error', offlineStart.text)
  assert.match(offlineStart.text, /无法读取已保存的专家模型/)
  assert.equal(count, beforeOffline, 'unreadable expert must not call a model')
  assert.match(JSON.stringify(await view(parentF.agent)), /专家模型未就绪/)
  healthy()
  console.log('PASS: unreadable expert choice blocks launch with an explicit warning')

  // Settings → Plugins selects a global default. Unconfigured conversations
  // follow it; an explicit per-conversation choice keeps its own model.
  const globalPanel = panels['mentor5-expert']
  const globalTap = async (id, pick) => {
    const v = await globalPanel.view({})
    const items = (v.children ?? []).flatMap(c => c.items ?? [])
    const item = items.find(i => i.action?.id === id && (!pick || pick(i.action.args)))
    assert.ok(item, `missing global action ${id}`)
    return globalPanel.actions[id]({}, { value: item.action.args })
  }
  const readSettings = () => new Promise(resolve => settingsFn({}, resolve))
  const globalView = JSON.stringify(await globalPanel.view({}))
  assert.match(globalView, /默认专家模型/)
  assert.match(globalView, /选择专家模型/)
  assert.match(globalView, /Astra/)
  assert.match((await readSettings()).expertModel.subtitle, /当前：Astra/)
  await globalTap('expertOpen')
  await globalTap('expertPick', args => args.provider === other.provider && !args.model)
  const globalPick = await globalTap('expertPick', args => args.provider === other.provider && args.model === other.model)
  assert.match(globalPick.toast, /已设为全局默认：Other Model/)
  assert.deepEqual(globalSaved.get('mentor5.expert.global'), other)
  assert.match((await readSettings()).expertModel.subtitle, /当前：Other Model/)

  const parentH = await open(astra)
  currentParent = parentH.agent
  script.push(expertStep(other, plan), workerStep(astra, 'global default'), expertStep(other, pass))
  const globalStart = await command(parentH.agent, 'start global default')
  assert.equal(globalStart.kind, 'success', globalStart.text)
  const globalReport = await settled(parentH.agent)
  assert.match(globalReport, /Mentor 005 · PASS · 已通过/)
  assert.match(globalReport, /专家 · Other Model：入 30 \/ 出 6 · 缓存读 12/)

  currentParent = parentA.agent
  script.push(expertStep(deepseek, plan), workerStep(astra, 'kept override'), expertStep(deepseek, pass))
  const overrideStart = await command(parentA.agent, 'start keep override')
  assert.equal(overrideStart.kind, 'success', overrideStart.text)
  const overrideReport = await settled(parentA.agent)
  assert.match(overrideReport, /Mentor 005 · PASS · 已通过/)
  assert.match(overrideReport, /专家 · DeepSeek V4\.1 Flash：入 30 \/ 出 6 · 缓存读 12/)

  await globalTap('expertOpen')
  const resetGlobal = await globalTap('expertDefault')
  assert.match(resetGlobal.toast, /已恢复默认 Astra/)
  assert.equal(globalSaved.has('mentor5.expert.global'), false)
  assert.match((await readSettings()).expertModel.subtitle, /当前：Astra/)
  healthy()
  console.log('PASS: settings panel global expert, session override precedence and reset')

  // Reasoning effort is stored with the expert selection and sent on the
  // actual expert requests, for both the global default and a session override.
  const chooseThinkGlobal = async effort => {
    await globalTap('expertOpen')
    await globalTap('expertPick', args => args.provider === think.provider && !args.model)
    await globalTap('expertPick', args => args.provider === think.provider && args.model === think.model)
    const effortView = JSON.stringify(await globalPanel.view({}))
    assert.match(effortView, /选择思考强度 · Think Model/)
    assert.match(effortView, /模型默认/)
    assert.match(effortView, /默认：Medium/)
    assert.match(effortView, /High/)
    return globalTap('expertEffortPick', args => args.provider === think.provider && args.model === think.model && args.effort === effort)
  }
  const chooseThinkSession = async (agent, effort) => {
    await tap(agent, 'expertOpen')
    await tap(agent, 'expertPick', args => args.provider === think.provider && !args.model)
    await tap(agent, 'expertPick', args => args.provider === think.provider && args.model === think.model)
    const effortView = JSON.stringify(await view(agent))
    assert.match(effortView, /选择思考强度 · Think Model/)
    assert.match(effortView, /模型默认/)
    assert.match(effortView, /默认：Medium/)
    assert.match(effortView, /High/)
    return tap(agent, 'expertEffortPick', args => args.provider === think.provider && args.model === think.model && args.effort === effort)
  }

  const highGlobal = await chooseThinkGlobal('high')
  assert.match(highGlobal.toast, /已设为全局默认：Think Model（思考：High）/)
  assert.deepEqual(globalSaved.get('mentor5.expert.global'), { ...think, reasoningEffort: 'high' })
  assert.match(JSON.stringify(await globalPanel.view({})), /思考强度：High/)

  const parentI = await open(astra)
  currentParent = parentI.agent
  script.push(
    expertStep(think, plan, { reasoningEffort: 'high' }),
    workerStep(astra, 'global high'),
    expertStep(think, pass, { reasoningEffort: 'high' }),
  )
  const highStart = await command(parentI.agent, 'start global high effort')
  assert.equal(highStart.kind, 'success', highStart.text)
  const highReport = await settled(parentI.agent)
  assert.match(highReport, /Mentor 005 · PASS · 已通过/)
  assert.match(highReport, /专家 · Think Model：入 30 \/ 出 6 · 缓存读 12/)
  assert.match(JSON.stringify(await view(parentI.agent)), /思考强度：High/)

  const parentJ = await open(astra)
  currentParent = parentJ.agent
  const lowPick = await chooseThinkSession(parentJ.agent, 'low')
  assert.match(lowPick.toast, /已选 Think Model（思考：Low）/)
  assert.deepEqual(saved.get(parentJ.agent.id + 'mentor5.expert'), { ...think, reasoningEffort: 'low' })
  script.push(
    expertStep(think, plan, { reasoningEffort: 'low' }),
    workerStep(astra, 'session low'),
    expertStep(think, pass, { reasoningEffort: 'low' }),
  )
  const lowStart = await command(parentJ.agent, 'start session low effort')
  assert.equal(lowStart.kind, 'success', lowStart.text)
  assert.match(await settled(parentJ.agent), /Mentor 005 · PASS · 已通过/)

  await tap(parentJ.agent, 'expertOpen')
  const resetSession = await tap(parentJ.agent, 'expertDefault')
  assert.match(resetSession.toast, /已使用默认 Think Model（思考：High）/)
  assert.equal(saved.has(parentJ.agent.id + 'mentor5.expert'), false)
  assert.match(JSON.stringify(await view(parentJ.agent)), /专家模型：Think Model（全局默认） · 思考强度：High/)
  currentParent = parentJ.agent
  script.push(
    expertStep(think, plan, { reasoningEffort: 'high' }),
    workerStep(astra, 'back to global'),
    expertStep(think, pass, { reasoningEffort: 'high' }),
  )
  const backStart = await command(parentJ.agent, 'start back to global effort')
  assert.equal(backStart.kind, 'success', backStart.text)
  assert.match(await settled(parentJ.agent), /Mentor 005 · PASS · 已通过/)

  const defaultPick = await chooseThinkGlobal('')
  assert.match(defaultPick.toast, /已设为全局默认：Think Model/)
  assert.deepEqual(globalSaved.get('mentor5.expert.global'), { ...think })
  assert.match(JSON.stringify(await globalPanel.view({})), /思考强度：模型默认（Medium）/)
  const parentK = await open(astra)
  currentParent = parentK.agent
  script.push(
    expertStep(think, plan, { reasoningEffort: 'medium' }),
    workerStep(astra, 'model default effort'),
    expertStep(think, pass, { reasoningEffort: 'medium' }),
  )
  const defaultStart = await command(parentK.agent, 'start model default effort')
  assert.equal(defaultStart.kind, 'success', defaultStart.text)
  assert.match(await settled(parentK.agent), /Mentor 005 · PASS · 已通过/)
  assert.match(JSON.stringify(await view(parentK.agent)), /思考强度：模型默认（Medium）/)

  await globalTap('expertOpen')
  const resetEffortGlobal = await globalTap('expertDefault')
  assert.match(resetEffortGlobal.toast, /已恢复默认 Astra/)
  assert.equal(globalSaved.has('mentor5.expert.global'), false)
  healthy()
  console.log('PASS: reasoning effort global/session persistence, validation and reset')
} catch (error) {
  console.error('FAIL:', fault ?? error)
  process.exitCode = 1
} finally {
  clearTimeout(watchdog)
  await host.close()
}
