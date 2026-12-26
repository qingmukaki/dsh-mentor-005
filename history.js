import {taskExcerpt} from './complexity.js'
import {validSelection} from './models.js'

// Keep routing metadata, not a second copy of the expert conversation. Never
// accept a child id from the model, or resolve an ordinal outside its owner.
const key='mentor5.links.v1'
const number=n=>String(n).padStart(2,'0')
const clean=text=>taskExcerpt(text,80).replace(/[\s\u202a-\u202e\u2066-\u2069]+/gu,' ')
export function collaborationIndex(storage){
  const cache=new Map(),pending=new Map()
  async function load(owner){
    const store=storage()?.session?.(owner)
    const known=cache.get(owner)
    if(known?.store || known&&!store)return known
    let saved
    if(store) saved=await store.get(key)
    if(saved!=null && (saved.owner!==owner||!Array.isArray(saved.rows)||saved.rows.some((r,i)=>
      !r||r.id!==number(i+1)||!validSelection(r.expert)||typeof r.title!=='string'||
      typeof r.access!=='string'||typeof r.child!=='string'||!/^session-[\da-f-]{36}$/.test(r.child)))){
      throw Error('协作索引损坏或不属于当前对话，未覆盖')
    }
    if(known?.rows.length&&saved?.rows.length)throw Error('协作索引冲突，请重新加载')
    const state={store,rows:saved?.rows.slice()??known?.rows??[]}
    cache.set(owner,state);return state
  }
  function serial(owner,fn){
    const result=(pending.get(owner)??Promise.resolve()).catch(()=>{}).then(()=>load(owner)).then(fn)
    pending.set(owner,result)
    const done=()=>{if(pending.get(owner)===result)pending.delete(owner)}
    result.then(done,done);return result
  }
  function add(owner,{goal,expert,child,access,source,from}){
    return serial(owner,async state=>{
      const id=number(state.rows.length+1)
      const row={id,child,access,title:clean(goal),expert,...(source?{source}:{}),...(from?{from}:{})}
      const rows=[...state.rows,row]
      if(state.store)await state.store.set(key,{owner,rows})
      state.rows=rows
      return {id,durable:!!state.store}
    })
  }
  function resolve(owner,ref){
    return serial(owner,({rows})=>{
      if(!/^#?\d{1,12}$/.test(ref))throw Error('只能使用本对话协作编号')
      const row=rows.find(r=>r.id===number(Number(ref.replace(/^#/,''))))
      if(!row)throw Error('本对话没有该协作，未新建专家')
      return {...row,expert:{...row.expert}}
    })
  }
  function list(owner,{query='',page=1}={}){
    return serial(owner,({rows})=>{
      const q=query.trim().toLowerCase()
      const pick=({id,title,expert,from})=>{
        const row={id,title,model:expert.model,...(expert.reasoningEffort?{effort:expert.reasoningEffort}:{}),...(from?{from}:{})}
        return row
      }
      if(!q)return {page,total:rows.length,totalAll:rows.length,candidates:false,
        items:rows.slice().reverse().slice((page-1)*10,page*10).map(pick)}
      const tokens=[...new Set(q.split(/\s+/).filter(Boolean))]
      const exactId=/^#?\d{1,12}$/.test(q)?number(Number(q.replace(/^#/,''))):undefined
      const scored=rows.map(row=>{
        const exact=row.id===exactId
        const title=row.title.toLowerCase()
        return {row,exact,score:exact?tokens.length:tokens.filter(token=>title.includes(token)).length}
      }).filter(entry=>entry.exact||entry.score>0)
      scored.sort((a,b)=>Number(b.exact)-Number(a.exact)||b.score-a.score||Number(b.row.id)-Number(a.row.id))
      if(scored.length)return {page,total:scored.length,totalAll:rows.length,candidates:false,
        items:scored.slice((page-1)*10,page*10).map(entry=>pick(entry.row))}
      const recent=rows.slice().reverse().slice(0,5)
      return {page,total:0,totalAll:rows.length,candidates:true,
        items:recent.slice((page-1)*5,page*5).map(pick)}
    })
  }
  return {add,resolve,list,forget(owner){if(cache.get(owner)?.store)cache.delete(owner)}}
}
