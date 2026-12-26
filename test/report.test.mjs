import test from 'node:test'
import assert from 'node:assert/strict'
import {createStats,reportArchive,usageLines} from '../report.js'

test('elapsed time includes pauses; waiting includes running expert operations only',()=>{
  let now=0
  const stats=createStats(4,()=>now)
  stats.begin('plan');now=2200;stats.end();stats.accepted('start')
  now=65000;assert.equal(stats.begin('answer',true),1)
  now=68000
  const view=stats.lines('自动介入',0,false).join('\n')
  assert.match(view,/第 4 步\n历时 1 分 8 秒 · 等待专家 5 秒/)
  assert.doesNotMatch(view,/未收到有效答复|重新规划|返工原因/)
  stats.end();now=70000
  const final=stats.lines('自动介入',0,true).join('\n')
  assert.match(final,/历时 1 分 10 秒 · 等待专家 5 秒/)
  assert.match(final,/1 次求助未收到有效答复/)
})

test('only explicit references merge issues; malformed labels and private details stay out',()=>{
  const stats=createStats(1)
  function answer(issue){stats.begin('answer',false);stats.end();stats.accepted('ask',{issue})}
  for(const tag of ['相同名','相同名',null,3,'x'.repeat(100),5])answer(tag)
  assert.doesNotMatch(stats.lines('主动',0,true).join('\n'),/重复受阻点|相同名|xxxxx/)
  answer('加载异常 api_key=HIDDEN');answer(7);answer(8)
  stats.rejected('重测 https://example.invalid/?secret=HIDDEN')
  const view=stats.lines('主动',1,true).join('\n')
  assert.match(view,/加载异常 .* ×3/)
  assert.doesNotMatch(view,/HIDDEN|example\.invalid|相同名/)
})

test('token display distinguishes replacements, paid retries and missing samples',()=>{
  const sample=(step,usage)=>({type:'assistant/message',data:{turn:1,step,usage}})
  const known=sample(1,{inputTokens:7,outputTokens:2,cacheReadTokens:3,cacheWriteTokens:1})
  const agent={id:'id',model:{current:()=>({provider:'local',model:'test'})},session:{
    snapshotEvents:from=>[sample(0,{inputTokens:999,outputTokens:999}),known,known,
      {type:'llm/retry-started',data:{turn:1,step:1}},known,sample(2)].slice(from),
  }}
  assert.deepEqual(usageLines('执行',agent,1),['执行 · test：入 14 / 出 4 · 缓存读 6 · 缓存写 2 · 1 笔未上报'])
  assert.deepEqual(usageLines('执行',agent,5),['执行 · test：1 笔未上报'])
  assert.deepEqual(usageLines('执行',agent,6),['执行：暂无记录'])
  assert.deepEqual(usageLines('执行',{}),['执行：用量不可用'])
})

test('usage lines split models that an executor switched between',()=>{
  const sample=(step,provider,model,input,output,cache)=>({type:'assistant/message',data:{turn:1,step,message:{source:{provider,model}},usage:{inputTokens:input,outputTokens:output,cacheReadTokens:cache}}})
  const agent={id:'id',model:{current:()=>({provider:'p1',model:'m1'})},session:{snapshotEvents:()=>[
    sample(1,'p1','m1',10,2,4),sample(2,'p2','m2',20,3,5),
  ]}}
  const name=(provider)=>provider==='p1'?'模型一':'模型二'
  assert.deepEqual(usageLines('执行',agent,0,name),[
    '执行 · 模型一：入 10 / 出 2 · 缓存读 4',
    '执行 · 模型二：入 20 / 出 3 · 缓存读 5',
  ])
})

test('archive orders writes per conversation and ignores unavailable or corrupt data',async()=>{
  const messages=new Map(),first=Promise.withResolvers()
  const archive=reportArchive(()=>({session:id=>({
    async set(_,report){if(report.phase==='older')await first.promise;messages.set(id,report)},
    async get(){if(id==='blocked')throw Error('unavailable');return messages.get(id)},
  })}))
  const blank={mode:'cold',phase:'等待任务',details:[]}
  archive.save('one',{phase:'older',details:['old']})
  archive.save('one',{phase:'newer',details:['new']})
  archive.save('two',{phase:'independent',details:['other']})
  assert.equal((await archive.restore('two',blank)).phase,'independent')
  first.resolve()
  assert.deepEqual((await archive.restore('one',blank)).details,['new'])
  messages.set('bad',{phase:'bad',details:[{}]})
  for(const id of ['bad','blocked','absent'])assert.deepEqual(await archive.restore(id,blank),blank)
})
