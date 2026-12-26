import test from 'node:test'
import assert from 'node:assert/strict'
import { createModelBook, DEFAULT_EXPERT, EXPERT_STORAGE_KEY, GLOBAL_EXPERT_STORAGE_KEY, sameSelection } from '../models.js'

const catalog = {
  p: [{ id: 'm', name: 'Model M' }],
  q: [{ id: 'x', name: 'Model X' }],
  [DEFAULT_EXPERT.provider]: [{ id: DEFAULT_EXPERT.model, name: 'Astra' }],
}
const llm = {
  listProviders: () => [
    { id: 'p', name: 'Provider P' },
    { id: 'q', name: 'Provider Q' },
    { id: DEFAULT_EXPERT.provider, name: 'Astra 渠道' },
  ],
  listModels: async id => catalog[id] ?? [],
}

function storage({ initial = {}, global = {}, failGet = false, failSet = false, failGlobalGet = false } = {}) {
  const data = new Map(Object.entries(initial))
  const globalData = new Map(Object.entries(global))
  return {
    data,
    globalData,
    async get(key) {
      if (failGlobalGet) throw Error('settings offline')
      return globalData.get(key)
    },
    async set(key, value) {
      globalData.set(key, structuredClone(value))
    },
    async delete(key) {
      return globalData.delete(key)
    },
    session(id) {
      return {
        async get(key) {
          if (failGet) throw Error('storage offline')
          return data.get(id + key)
        },
        async set(key, value) {
          if (failSet) throw Error('quota')
          data.set(id + key, structuredClone(value))
        },
        async delete(key) {
          return data.delete(id + key)
        },
      }
    },
  }
}

const bookOf = disk => createModelBook({ getLlm: () => llm, getStorage: () => disk })

const reasoningLlm = {
  listProviders: () => [...llm.listProviders(), { id: 'broken-reasoning', name: 'Broken Reasoning' }],
  listModels: async id => id === 'broken-reasoning' ? [{ id: 'r', name: 'R' }] : llm.listModels(id),
  async resolveModelInfo(provider, model) {
    if (provider === 'broken-reasoning') throw Error('metadata offline')
    if (provider === 'q' && model === 'x') {
      return {
        provider, id: model, name: 'Model X',
        reasoning: {
          efforts: [
            { id: 'off', name: 'Off' },
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'low',
        },
      }
    }
    return { provider, id: model, name: model }
  },
}

test('missing choice defaults to Astra and a saved choice survives a new book instance', async () => {
  const disk = storage()
  const first = bookOf(disk)
  assert.deepEqual(await first.loadSelection('s1'), DEFAULT_EXPERT)
  assert.equal(first.selectionError('s1'), '')
  assert.equal(await first.saveSelection('s1', { provider: 'q', model: 'x' }), true)
  const second = bookOf(disk)
  assert.deepEqual(await second.loadSelection('s1'), { provider: 'q', model: 'x' })
  assert.equal(second.selectionError('s1'), '')
  assert.deepEqual(await second.requireSelection('s1'), { provider: 'q', model: 'x' })

  const empty = bookOf(storage({ initial: { ['s-null' + EXPERT_STORAGE_KEY]: null } }))
  assert.deepEqual(await empty.loadSelection('s-null'), DEFAULT_EXPERT)
  assert.equal(empty.selectionError('s-null'), '')
})

test('without bridge storage the default is used only when nothing was saved', async () => {
  const book = createModelBook({ getLlm: () => llm })
  assert.deepEqual(await book.loadSelection('s2'), DEFAULT_EXPERT)
  assert.equal(book.selectionError('s2'), '')
  assert.deepEqual(await book.requireSelection('s2'), { provider: DEFAULT_EXPERT.provider, model: DEFAULT_EXPERT.model })
})

test('a read failure is reported and blocks launch until an explicit choice', async () => {
  const disk = storage({ failGet: true, failSet: true })
  const book = bookOf(disk)
  await book.loadSelection('s3')
  assert.match(book.selectionError('s3'), /无法读取已保存的专家模型/)
  await assert.rejects(() => book.requireSelection('s3'), /无法读取已保存的专家模型/)
  assert.equal(await book.saveSelection('s3', { provider: 'q', model: 'x' }), false)
  assert.equal(book.selectionError('s3'), '')
  assert.deepEqual(await book.requireSelection('s3'), { provider: 'q', model: 'x' })
})

test('a malformed stored choice is reported instead of silently defaulting', async () => {
  const disk = storage({ initial: { ['s4' + EXPERT_STORAGE_KEY]: { provider: 'q' } } })
  const book = bookOf(disk)
  await book.loadSelection('s4')
  assert.match(book.selectionError('s4'), /配置无效/)
  await assert.rejects(() => book.requireSelection('s4'), /配置无效/)
  assert.equal(await book.saveSelection('s4', { ...DEFAULT_EXPERT }), true)
  assert.equal(book.selectionError('s4'), '')
  assert.deepEqual(await book.requireSelection('s4'), { provider: DEFAULT_EXPERT.provider, model: DEFAULT_EXPERT.model })
})

test('a saved model no longer in the catalog fails validation rather than falling back', async () => {
  const disk = storage({ initial: { ['s5' + EXPERT_STORAGE_KEY]: { provider: 'q', model: 'gone' } } })
  const book = bookOf(disk)
  await assert.rejects(() => book.requireSelection('s5'), /专家模型不可用/)
})

test('storage acquisition failures block launch while absent storage keeps the default', async () => {
  const noAccess = createModelBook({ getLlm: () => llm, getStorage: () => { throw Error('bridge offline') } })
  await noAccess.loadSelection('s6')
  assert.match(noAccess.selectionError('s6'), /无法读取已保存的专家模型/)
  await assert.rejects(() => noAccess.requireSelection('s6'), /无法读取已保存的专家模型/)

  const noSession = createModelBook({ getLlm: () => llm, getStorage: () => ({ session() { throw Error('vault locked') } }) })
  await noSession.loadSelection('s7')
  assert.match(noSession.selectionError('s7'), /无法读取已保存的专家模型/)
  await assert.rejects(() => noSession.requireSelection('s7'), /无法读取已保存的专家模型/)

  const noStore = createModelBook({ getLlm: () => llm, getStorage: () => undefined })
  assert.deepEqual(await noStore.loadSelection('s8'), DEFAULT_EXPERT)
  assert.equal(noStore.selectionError('s8'), '')
  assert.deepEqual(await noStore.requireSelection('s8'), { provider: DEFAULT_EXPERT.provider, model: DEFAULT_EXPERT.model })

  assert.equal(await noAccess.saveSelection('s6', { provider: 'q', model: 'x' }), false)
  assert.equal(noAccess.selectionError('s6'), '')
  assert.deepEqual(await noAccess.requireSelection('s6'), { provider: 'q', model: 'x' })
})

test('global default applies without an override and explicit session choices win', async () => {
  const disk = storage()
  const first = bookOf(disk)
  assert.deepEqual(await first.loadSelection('new'), DEFAULT_EXPERT)
  assert.equal(first.source('new'), 'default')
  assert.equal(await first.saveGlobalSelection({ provider: 'q', model: 'x' }), true)
  const second = bookOf(disk)
  assert.deepEqual(await second.loadSelection('new'), { provider: 'q', model: 'x' })
  assert.equal(second.source('new'), 'global')
  assert.equal(await second.saveSelection('session', { provider: 'p', model: 'm' }), true)
  assert.equal(second.source('session'), 'session')
  await second.saveGlobalSelection({ provider: 'p', model: 'm' })
  assert.deepEqual(await second.loadSelection('session'), { provider: 'p', model: 'm' })
  assert.deepEqual(await second.loadSelection('new'), { provider: 'p', model: 'm' })
  await second.clearSelection('session')
  assert.equal(second.source('session'), 'global')
  assert.deepEqual(await second.loadSelection('session'), { provider: 'p', model: 'm' })
  assert.equal(await second.clearGlobalSelection(), true)
  assert.deepEqual(await second.loadSelection('new'), DEFAULT_EXPERT)
  assert.equal(second.source('new'), 'default')
})

test('global setting failures block default resolution but not explicit session choices', async () => {
  const failing = bookOf(storage({ failGlobalGet: true }))
  await assert.rejects(() => failing.requireSelection('g1'), /无法读取专家模型设置/)
  assert.match(failing.globalError(), /无法读取专家模型设置/)
  await failing.loadGlobal()

  const corrupt = bookOf(storage({ global: { [GLOBAL_EXPERT_STORAGE_KEY]: { provider: 'q' } } }))
  await assert.rejects(() => corrupt.requireSelection('g2'), /设置无效/)
  assert.equal(corrupt.globalCurrent().provider, DEFAULT_EXPERT.provider)

  const override = bookOf(storage({
    failGlobalGet: true,
    initial: { ['g3' + EXPERT_STORAGE_KEY]: { provider: 'q', model: 'x' } },
  }))
  assert.deepEqual(await override.requireSelection('g3'), { provider: 'q', model: 'x' })
  assert.equal(override.source('g3'), 'session')
})

test('reasoning effort persists with the selection and is validated at launch', async () => {
  const disk = storage()
  const first = createModelBook({ getLlm: () => reasoningLlm, getStorage: () => disk })
  assert.equal(await first.saveSelection('r1', { provider: 'q', model: 'x', reasoningEffort: 'high' }), true)
  assert.deepEqual(disk.data.get('r1' + EXPERT_STORAGE_KEY), { provider: 'q', model: 'x', reasoningEffort: 'high' })
  const second = createModelBook({ getLlm: () => reasoningLlm, getStorage: () => disk })
  assert.deepEqual(await second.requireSelection('r1'), { provider: 'q', model: 'x', reasoningEffort: 'high' })
  assert.deepEqual(await second.loadSelection('r1'), { provider: 'q', model: 'x', reasoningEffort: 'high' })
  await second.reasoning('q', 'x')
  assert.equal(second.describe({ provider: 'q', model: 'x', reasoningEffort: 'high' }).reasoningLabel, 'High')
  assert.equal(second.describe({ provider: 'q', model: 'x' }).reasoningLabel, '模型默认（Low）')
  assert.equal(sameSelection({ provider: 'q', model: 'x', reasoningEffort: 'high' }, { provider: 'q', model: 'x' }), false)
  assert.equal(sameSelection({ provider: 'q', model: 'x', reasoningEffort: 'high' }, { provider: 'q', model: 'x', reasoningEffort: 'high' }), true)

  await second.saveSelection('plain', { provider: 'q', model: 'x' })
  assert.deepEqual(await second.requireSelection('plain'), { provider: 'q', model: 'x' })
  assert.equal(await second.saveGlobalSelection({ provider: 'q', model: 'x', reasoningEffort: 'high' }), true)
  assert.deepEqual(disk.globalData.get(GLOBAL_EXPERT_STORAGE_KEY), { provider: 'q', model: 'x', reasoningEffort: 'high' })
  const third = createModelBook({ getLlm: () => reasoningLlm, getStorage: () => disk })
  assert.deepEqual(await third.requireSelection('fresh'), { provider: 'q', model: 'x', reasoningEffort: 'high' })
  assert.equal(third.source('fresh'), 'global')
  assert.equal(third.describe(third.globalCurrent()).reasoningLabel, 'High')

  await third.saveSelection('bad', { provider: 'q', model: 'x', reasoningEffort: 'max' })
  await assert.rejects(() => third.requireSelection('bad'), /专家思考强度不可用/)
  await third.saveSelection('plainbad', { provider: 'p', model: 'm', reasoningEffort: 'high' })
  await assert.rejects(() => third.requireSelection('plainbad'), /专家思考强度不可用/)
})

test('invalid reasoning metadata and corrupt effort values block explicitly', async () => {
  const corrupt = storage({ initial: { ['bad-effort' + EXPERT_STORAGE_KEY]: { provider: 'q', model: 'x', reasoningEffort: 42 } } })
  const book = createModelBook({ getLlm: () => reasoningLlm, getStorage: () => corrupt })
  await book.loadSelection('bad-effort')
  assert.match(book.selectionError('bad-effort'), /配置无效/)

  const disk = storage()
  const broken = createModelBook({ getLlm: () => reasoningLlm, getStorage: () => disk })
  await broken.saveSelection('broken', { provider: 'broken-reasoning', model: 'r', reasoningEffort: 'high' })
  await assert.rejects(() => broken.requireSelection('broken'), /无法读取模型思考强度/)
})

test('launch re-reads reasoning metadata instead of trusting a cached effort', async () => {
  let efforts = ['low', 'high']
  let failing = false
  const dynamicLlm = {
    ...reasoningLlm,
    async resolveModelInfo(provider, model) {
      if (failing) throw Error('metadata offline')
      if (provider === 'q' && model === 'x') {
        return {
          provider, id: model, name: 'Model X',
          reasoning: {
            efforts: efforts.map(id => ({ id, name: id[0].toUpperCase() + id.slice(1) })),
            defaultEffort: 'low',
          },
        }
      }
      return reasoningLlm.resolveModelInfo(provider, model)
    },
  }
  const disk = storage()
  const book = createModelBook({ getLlm: () => dynamicLlm, getStorage: () => disk })
  await book.saveSelection('stale', { provider: 'q', model: 'x', reasoningEffort: 'high' })
  assert.deepEqual(await book.requireSelection('stale'), { provider: 'q', model: 'x', reasoningEffort: 'high' })
  efforts = ['low']
  await assert.rejects(() => book.requireSelection('stale'), /专家思考强度不可用/)
  efforts = ['low', 'high']
  assert.deepEqual(await book.requireSelection('stale'), { provider: 'q', model: 'x', reasoningEffort: 'high' })
  failing = true
  await assert.rejects(() => book.requireSelection('stale'), /无法读取模型思考强度/)
})
