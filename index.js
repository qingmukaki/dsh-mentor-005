import { randomUUID } from 'node:crypto'
import { eligible } from './adviser.js'
import { guardInputs } from './context.js'
import { createModelBook } from './models.js'
import { clip, createPicker, expertActions } from './picker.js'
import { mountPanel } from './panel.js'
import { attach } from './session.js'
import { reportArchive } from './report.js'
import { collaborationIndex } from './history.js'

export const name = 'local-mentor-005'
export const inject = ['commands','agents','tools','workingDirectory','agentPresets']

export function apply(ctx) {
  const owners = new Map(), cold = new Map()
  const experts = guardInputs(ctx)
  let bridge
  const storage = () => bridge?.storage
  const book = createModelBook({ getLlm: () => ctx.get('llm'), getStorage: storage, ctx })
  const archive = reportArchive(storage)
  const history = collaborationIndex(storage)

  // Unopened conversations have a picker but no task controller. Their old
  // panel actions must stop working as soon as the real agent is bound.
  const standalone = id => ({key:randomUUID(), picker:createPicker(book, id)})
  const defaults = standalone()
  async function coldInspect(id) {
    const state = cold.get(id) ?? standalone(id)
    cold.set(id, state)
    await state.picker.prepare()
    return {
      mode:'cold', key:state.key, auto:false, confirm:false, actions:[], details:[], phase:'等待任务',
      expert:state.picker.status(), picker:state.picker.view(),
    }
  }
  function select(state, op, key, args) {
    if (!state || state.key !== key) return '状态已变化，请刷新'
    return state.picker.action(op, args)
  }

  function bind(a) {
    const h = a.session.header
    if (owners.has(a) || h.parentSession || h.delegationDepth || h.origin === 'subagent') return
    cold.get(a.id)?.picker.close()
    cold.delete(a.id)
    const owner = attach(ctx,a,()=>owners.delete(a),experts,archive,book,history)
    owners.set(a,owner)
  }
  ctx.effect(()=>async()=>{await Promise.all([...owners.values()].map(o=>o.dispose()))},'mentor5.cleanup')
  ctx.on('agent/created',({agent})=>bind(agent))
  for(const a of ctx.agents?.list()??[]) bind(a)
  ctx.commands?.register({name:'mentor5',description:'Mentor 005 · 本对话专家协作',
    input:{hint:'status · history · next · start 任务 · research 任务 · research-full 任务 · continue 编号 任务 · join · audit · review · pause · resume · cancel · on · off'},
    recordInput:true,async handler({agent,rawInput,signal}) {
      const o=owners.get(agent)
      if(!o || !eligible(agent,ctx))return {kind:'error',text:'请在本地顶层对话使用。'}
      try {return {kind:'success',text:await o.command((rawInput??'').trim(),signal)}}
      catch(e){return {kind:'error',text:`Mentor 005：${e.message}`}}
    }})
  ctx.inject(['dshGo'],scope=>{
    bridge=scope.dshGo
    scope.effect(()=>()=>{bridge=undefined},'mentor5.bridge')
    scope.dshGo.settings?.((_, emit) => {
      void (async () => {
        await defaults.picker.prepare().catch(()=>{})
        const {selection, error} = defaults.picker.status()
        const suffix = selection.reasoningEffort ? ` · ${clip(selection.reasoningLabel, 12)}` : ''
        emit({expertModel:{subtitle:error ? '设置异常，请点开检查' : `当前：${clip(selection.name, 20)}${suffix}`}})
      })()
    })
    mountPanel(scope,{
      async inspect(id){
        const a=id && ctx.agents?.get(id),o=owners.get(a)
        if(o && eligible(a,ctx)){
          await o.prepare()
          return archive.restore(id,o.inspect())
        }
        if(!a && id)return archive.restore(id,await coldInspect(id))
        const view={mode:a?'wrong':'cold',key:'',actions:[],details:[],phase:a?'当前会话不可用':'等待任务',auto:false,confirm:false}
        return archive.restore(id,view)
      },
      async action(id,op,key,args){
        const a=id && ctx.agents.get(id),o=owners.get(a)
        if(o && eligible(a,ctx))return o.action(op,key,args)
        if(!a && id && expertActions.includes(op))return select(cold.get(id),op,key,args)
        return '请刷新当前对话'
      },
      async inspectGlobal(){
        await defaults.picker.prepare()
        const {selection,error}=defaults.picker.status()
        return {key:defaults.key,selection,error,picker:defaults.picker.view()}
      },
      actionGlobal:(op,key,args)=>select(defaults,op,key,args),
    })
  })
}
