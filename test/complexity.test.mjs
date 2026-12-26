import assert from 'node:assert/strict'
import test from 'node:test'
import { createTracker, describeCall } from '../complexity.js'

// 合成脱敏样本：仅场景和总调用数来自漏调反馈，工具、参数、波次及结果均为虚构，
// 不是历史精确重放。这里只投递事件，不读取会话、不执行工具、不访问网络或模型。
const read = file_path => ['read', { file_path }]
const fetch = (host, path) => ['web_fetch', { url: `https://${host}.example/${path}` }]
const call = (callId, step, name, args, turn = 1) => ({
  type: 'tool/call', data: { callId, turn, step, name, arguments: JSON.stringify(args) },
})
const result = (callId, isError = false) => ({
  type: 'tool/result', data: {
    message: { source: { kind: 'tool', callId }, isError },
    ...(isError && { error: { code: 'SYNTHETIC_FAILURE' } }),
  },
})

// 先提交全部调用，再倒序返回。只在波次完成后检查，模拟下一步 pre-step 可见的状态。
function wave(tracker, step, batch, turn = 1) {
  const ids = batch.map(([name, args], index) => {
    const id = `${turn}-${step}-${index}`
    tracker.observe(call(id, step, name, args, turn))
    return id
  })
  for (let i = ids.length - 1; i >= 0; i--) tracker.observe(result(ids[i], batch[i][2]))
  return tracker.metrics()
}

function replay(batches) {
  const tracker = createTracker()
  const history = batches.map((batch, i) => wave(tracker, i + 1, batch))
  return { first: history.find(state => state.trigger), last: history.at(-1) }
}

test('合成：战双闪退持续调查，72 次全成功，首次在第 4 波命中调查深度', () => {
  const batches = Array.from({ length: 18 }, (_, i) => [
    ['glob', { pattern: `capture-${i}/*.log` }],
    read(`capture-${i}/crash.log`), read(`capture-${i}/device.txt`),
    ['bash', { command: `logcat -d -t ${100 + i}` }],
  ])
  const { first, last } = replay(batches)
  assert.deepEqual(first?.reasons, ['depth'])
  assert.equal(first.metrics.waves, 4)
  assert.equal(first.metrics.calls, 16)
  assert.equal(last.metrics.calls, 72)
  assert.equal(last.metrics.waves, 18)
  assert.equal(last.metrics.failures, 0)
  assert.equal(last.metrics.mutationWaves, 0)
})

test('合成：指纹网站插件多来源对比，32 次全成功，首次在第 2 波命中多来源', () => {
  const batches = Array.from({ length: 8 }, (_, i) => [
    read(`plugin/check-${i}.js`), read(`plugin/report-${i}.json`),
    fetch('docs', `criteria/${i}`), fetch(i === 0 ? 'catalog' : 'reference', `plugin/${i}`),
  ])
  const { first, last } = replay(batches)
  assert.deepEqual(first?.reasons, ['multiSource'])
  assert.equal(first.metrics.waves, 2)
  assert.equal(first.metrics.calls, 8)
  assert.equal(first.metrics.externalSources, 3)
  assert.equal(last.metrics.calls, 32)
  assert.equal(last.metrics.webCalls, 16)
  assert.equal(last.metrics.failures, 0)
  assert.equal(last.metrics.mutationWaves, 0)
})

test('普通问答与两波简单读改不触发；用户文本不参与判定', () => {
  const tracker = createTracker()
  tracker.reset('解释一下闪退和指纹网站插件分别是什么意思？', 'q1')
  assert.equal(tracker.metrics().trigger, false)
  assert.equal(wave(tracker, 1, [read('note.txt')]).trigger, false)
  assert.equal(wave(tracker, 2, [['edit', { file_path: 'note.txt' }]]).trigger, false)
})

test('单波并发即使含重复、多个失败和多个来源也不触发', () => {
  const batch = Array.from({ length: 72 }, (_, i) => read(`log-${i % 12}`))
  batch.push(fetch('a', 'a'), fetch('b', 'b'), fetch('c', 'c'),
    [...read('missing-1'), true], [...read('missing-2'), true])
  const { trigger, metrics } = wave(createTracker(), 1, batch)
  assert.equal(trigger, false)
  assert.equal(metrics.calls, 77)
  assert.equal(metrics.waves, 1)
  assert.equal(metrics.failureWaves, 1)
  assert.equal(metrics.revisited, 0)
  assert.equal(metrics.repeatedCall, 0)
})

test('单次失败后恢复不触发，第二个失败波才触发，失败写入不算成果', () => {
  const tracker = createTracker()
  const edit = ['edit', { file_path: 'config.js' }]
  assert.equal(wave(tracker, 1, [[...edit, true]]).trigger, false)
  assert.deepEqual(tracker.changedFiles(), [])
  assert.equal(wave(tracker, 2, [edit]).trigger, false)
  assert.deepEqual(tracker.changedFiles(), ['config.js'])
  const state = wave(tracker, 3, [[...read('missing'), true]])
  assert.deepEqual(state.reasons, ['failure'])
  assert.equal(state.metrics.failureWaves, 2)
  assert.equal(state.metrics.mutationWaves, 1)
})

test('同一步号跨 turn 是不同波；参数键序不影响同调用第 3 次触发', () => {
  const tracker = createTracker()
  const a = ['read', { file_path: 'log', limit: 5 }]
  const b = ['read', { limit: 5, file_path: 'log' }]
  assert.equal(wave(tracker, 1, [a, b]).trigger, false)
  const state = wave(tracker, 1, [a], 2)
  assert.deepEqual(state.reasons, ['loop'])
  assert.equal(state.metrics.repeatedCall, 3)
  assert.equal(state.metrics.waves, 2)
})

test('路径规范化后跨波回访两个资源，第 3 波命中回访', () => {
  const tracker = createTracker()
  assert.equal(wave(tracker, 1, [read('a'), read('b')]).trigger, false)
  assert.equal(wave(tracker, 2, [read('./a'), read('c')]).trigger, false)
  const state = wave(tracker, 3, [read('dir/../b'), read('d')])
  assert.deepEqual(state.reasons, ['revisit'])
  assert.equal(state.metrics.resources, 4)
  assert.equal(state.metrics.revisited, 2)
})

test('广度闸门需要成功修改；第 3 波恰好 8 个资源、3 类工具', () => {
  for (const modified of [false, true]) {
    const tracker = createTracker()
    assert.equal(wave(tracker, 1, ['a', 'b', 'c'].map(read)).trigger, false)
    assert.equal(wave(tracker, 2, [read('d'), read('e'), ['bash', { command: 'node -v' }]]).trigger, false)
    const lastCall = modified ? ['write', { file_path: 'g' }] : fetch('docs', 'g')
    const state = wave(tracker, 3, [read('f'), lastCall])
    assert.deepEqual(state.reasons, modified ? ['breadth'] : [])
    assert.equal(state.trigger, modified)
    assert.equal(state.metrics.resources, 8)
    assert.equal(state.metrics.categories, 3)
  }
})

test('只计配对结果一次；忽略孤立结果、未完成调用和重置前的迟到结果', () => {
  const tracker = createTracker()
  tracker.observe(result('unknown', true))
  tracker.observe(call('pending', 1, ...read('old')))
  assert.equal(tracker.metrics().metrics.calls, 0)
  tracker.observe(call('done', 2, ...read('done')))
  tracker.observe(result('done'))
  tracker.observe(result('done', true))
  assert.equal(tracker.metrics().metrics.calls, 1)
  assert.equal(tracker.metrics().metrics.failures, 0)
  tracker.reset('新问题', 'q2')
  tracker.observe(result('pending', true))
  assert.deepEqual(tracker.metrics(), createTracker().metrics())
  assert.deepEqual(tracker.evidence(), [])
})

test('排除新旧 Mentor 工具，跨波重复调用和失败均不能递归触发', () => {
  const tracker = createTracker()
  const batch = ['mentor_start', 'mentor5_start', 'mentor5_ask', 'mentor5_review']
    .map(name => [name, { file_path: 'private' }, true])
  for (let i = 1; i <= 4; i++) wave(tracker, i, batch)
  assert.deepEqual(tracker.metrics(), createTracker().metrics())
  assert.deepEqual(tracker.evidence(), [])
})

test('URL 去重忽略主机大小写、查询串及片段，不保留凭据', () => {
  const tracker = createTracker()
  wave(tracker, 1, [fetch('DOCS', 'page?token=hidden#fragment')])
  const state = wave(tracker, 2, [['web_fetch', { url: 'https://user:pass@docs.example/page?q=x' }]])
  assert.equal(state.metrics.externalSources, 1)
  assert.equal(state.metrics.resources, 1)
  assert.equal(state.metrics.revisited, 1)
  assert.deepEqual(tracker.evidence(), ['url docs.example/page'])
})

test('正文里的链接不是已访问的来源，不应泄露进证据或制造多来源误报', () => {
  const tracker = createTracker()
  wave(tracker, 1, [fetch('docs', 'a'), fetch('docs', 'b')])
  const write = ['write', { file_path: 'note', content: 'https://a.example/private https://b.example/private' }]
  const bookmarks = ['save_bookmarks', { urls: ['https://d.example/', 'https://e.example/'] }]
  const state = wave(tracker, 2, [fetch('docs', 'c'), write, bookmarks])
  assert.equal(state.trigger, false)
  assert.equal(state.metrics.externalSources, 1)
  assert.doesNotMatch(JSON.stringify(tracker.evidence()), /private/)
  assert.doesNotMatch(JSON.stringify(describeCall(...write)), /private/)
})
