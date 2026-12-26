import test from 'node:test'
import assert from 'node:assert/strict'
import {createPicker, PICKER_PAGE} from '../picker.js'
import {createModelBook, DEFAULT_EXPERT} from '../models.js'

function fixture() {
  const entries=Array.from({length:PICKER_PAGE+1},(_,i)=>({id:`id-${i}`,name:`Name ${i}`}))
  const llm={
    listProviders:()=>entries,
    listModels:async()=>entries,
    resolveModelInfo:async(_,id)=>({name:id,reasoning:{efforts:[{id:'high',name:'High'}]}}),
  }
  const book=createModelBook({getLlm:()=>llm})
  return {llm,book,route:{provider:entries.at(-1).id,model:entries.at(-1).id}}
}

test('picker navigation is separate across scopes and returns to the correct pages',async()=>{
  const {book,route}=fixture()
  const global=createPicker(book), local=createPicker(book,'s')
  await Promise.all([global.prepare(),local.prepare()])
  await global.action('expertOpen');await local.action('expertOpen')
  assert.match(await local.action('expertPage',{page:2}),/页码无效/)
  await local.action('expertPage',{page:1})
  assert.equal(global.view().page,0);assert.equal(local.view().items.length,1)
  await local.action('expertPick',{provider:route.provider})
  await local.action('expertPage',{page:1})
  await local.action('expertPick',route)
  assert.equal(local.view().level,'efforts')
  assert.match(await local.action('expertEffortPick',{...route,effort:'unknown'}),/不可用/)
  for(const level of ['models','providers']){
    await local.action('expertBack')
    assert.equal(local.view().level,level);assert.equal(local.view().page,1)
  }
  await local.action('expertBack')
  assert.equal(local.view(),undefined);assert.equal(global.view().level,'providers')
  assert.deepEqual(book.current('s'),DEFAULT_EXPERT)
})

test('a closed picker cannot save a slow model lookup over a new selection',async()=>{
  const {llm,book,route}=fixture()
  const ui=createPicker(book,'s'),slow=Promise.withResolvers()
  await ui.prepare();await ui.action('expertOpen');await ui.action('expertPick',{provider:route.provider})
  llm.resolveModelInfo=()=>slow.promise
  const pending=ui.action('expertPick',route)
  ui.close()
  const newRoute={provider:'other',model:'chosen'}
  await book.saveSelection('s',newRoute)
  slow.resolve({name:'stale'})
  assert.match(await pending,/过期/)
  assert.deepEqual(book.current('s'),newRoute);assert.equal(ui.view(),undefined)
})

test('display metadata does not substitute for live route validation',async()=>{
  const {llm,book,route}=fixture()
  const lists=[]
  llm.listModels=async provider=>{lists.push(provider);return [{id:route.model,name:'Display'}]}
  await book.requireRoute(route)
  assert.equal(book.label(route.provider,route.model),'Display')
  await book.loadLabel(route)
  assert.deepEqual(lists,[route.provider])
  llm.listModels=async()=>[]
  await assert.rejects(book.requireRoute(route),/模型不可用/)
})
