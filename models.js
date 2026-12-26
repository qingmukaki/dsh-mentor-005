import { taskExcerpt } from './complexity.js'

export const DEFAULT_EXPERT = Object.freeze({ provider: 'custom-0-178go', model: 'gpt-6.3-astra' })
export const DEFAULT_EXPERT_NAME = 'Astra'
export const EXPERT_STORAGE_KEY = 'mentor5.expert'
export const GLOBAL_EXPERT_STORAGE_KEY = 'mentor5.expert.global'

const CACHE_MS = 60_000
const MAX_ID = 200
const clean = (value, limit) => typeof value === 'string'
  ? value.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, limit)
  : ''
const messageOf = error => taskExcerpt(error instanceof Error ? error.message : String(error), 120)

export function validSelection(value) {
  return value !== null && typeof value === 'object'
    && typeof value.provider === 'string' && value.provider.length > 0 && value.provider.length <= MAX_ID
    && typeof value.model === 'string' && value.model.length > 0 && value.model.length <= MAX_ID
    && (value.reasoningEffort === undefined || value.reasoningEffort === null
      || (typeof value.reasoningEffort === 'string' && value.reasoningEffort.length > 0 && value.reasoningEffort.length <= MAX_ID))
}

function copySelection(value) {
  const copy = { provider: value.provider, model: value.model }
  if (typeof value.reasoningEffort === 'string' && value.reasoningEffort) copy.reasoningEffort = value.reasoningEffort
  return copy
}

export function sameSelection(left, right) {
  return !!left && !!right && left.provider === right.provider && left.model === right.model
    && (left.reasoningEffort || undefined) === (right.reasoningEffort || undefined)
}

/**
 * Read configured channels and their selectable models from the Host's LLM
 * registry, and keep one expert selection per conversation. The catalog is a
 * bounded snapshot with provider failures kept separately; selection writes are
 * best-effort and fall back to process memory when dsh-go storage is absent.
 */
export function createModelBook({ getLlm, getStorage, ctx }) {
  let cache, cachedAt = 0, pending, generation = 0
  const reasoningCache = new Map(), routeNames = new Map()

  function invalidate() {
    generation++
    cache = undefined
    cachedAt = 0
    pending = undefined
    reasoningCache.clear()
    routeNames.clear()
  }

  async function build() {
    const llm = getLlm()
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      throw Error('宿主未提供模型目录服务')
    }
    let providers
    try { providers = llm.listProviders() } catch (error) { throw Error(`无法读取模型渠道：${messageOf(error)}`) }
    if (!Array.isArray(providers)) throw Error('模型渠道列表不可用')
    const results = await Promise.all(providers.map(async provider => {
      const id = typeof provider?.id === 'string' ? provider.id.slice(0, MAX_ID) : ''
      const name = clean(provider?.name, 80) || id
      if (!id) return { failure: { provider: '', name: name || '未命名渠道', message: '渠道标识为空' } }
      try {
        const raw = await llm.listModels(id)
        const seen = new Set(), models = []
        for (const model of Array.isArray(raw) ? raw : []) {
          const modelId = typeof model?.id === 'string' ? model.id.slice(0, MAX_ID) : ''
          if (!modelId || seen.has(modelId)) continue
          seen.add(modelId)
          models.push({ provider: id, id: modelId, name: clean(model?.name, 120) || modelId })
        }
        return models.length ? { group: { provider: { id, name }, models } } : null
      } catch (error) {
        return { failure: { provider: id, name, message: messageOf(error) || '模型列表不可用' } }
      }
    }))
    const groups = [], failures = []
    for (const result of results) {
      if (result?.group) groups.push(result.group)
      else if (result?.failure) failures.push(result.failure)
    }
    return { groups, failures }
  }

  function catalog({ refresh = false } = {}) {
    if (refresh) invalidate()
    if (cache && Date.now() - cachedAt < CACHE_MS) return Promise.resolve(cache)
    if (!pending) {
      const gen = generation
      pending = build().then(result => {
        if (gen === generation) {
          cache = result
          cachedAt = Date.now()
        }
        return result
      }).finally(() => {
        if (gen === generation) pending = undefined
      })
    }
    return pending
  }

  const reasoningKey = (provider, model) => `${provider}\u0000${model}`

  function reasoningInfo(provider, model) {
    return reasoningCache.get(reasoningKey(provider, model))
  }

  async function reasoning(provider, model, { refresh = false } = {}) {
    const key = reasoningKey(provider, model), gen = generation
    if (!refresh && reasoningCache.has(key)) return reasoningCache.get(key)
    let info
    try {
      const llm = getLlm()
      if (!llm || typeof llm.resolveModelInfo !== 'function') {
        const value = { efforts: [], defaultEffort: undefined }
        reasoningCache.set(key, value)
        return value
      }
      info = await llm.resolveModelInfo(provider, model)
    } catch (error) {
      if (gen === generation) reasoningCache.delete(key)
      throw Error(`无法读取模型思考强度：${messageOf(error)}`)
    }
    if (info?.name && gen === generation) routeNames.set(key, clean(info.name, 120))
    const raw = info?.reasoning
    const efforts = [], seen = new Set()
    for (const effort of Array.isArray(raw?.efforts) ? raw.efforts : []) {
      const id = typeof effort?.id === 'string' ? effort.id.slice(0, MAX_ID) : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      const description = clean(effort?.description, 120)
      efforts.push({ id, name: clean(effort?.name, 60) || id, ...(description ? { description } : {}) })
    }
    const defaultEffort = typeof raw?.defaultEffort === 'string' && seen.has(raw.defaultEffort) ? raw.defaultEffort : undefined
    const value = { efforts, defaultEffort }
    if (gen === generation) reasoningCache.set(key, value)
    return value
  }

  function describe(selection) {
    const explicit = typeof selection?.reasoningEffort === 'string' && selection.reasoningEffort
      ? selection.reasoningEffort : undefined
    const meta = reasoningInfo(selection.provider, selection.model)
    let reasoningLabel = '模型默认'
    if (explicit) {
      reasoningLabel = meta?.efforts.find(entry => entry.id === explicit)?.name || explicit
    } else if (meta?.defaultEffort) {
      reasoningLabel = `模型默认（${meta.efforts.find(entry => entry.id === meta.defaultEffort)?.name || meta.defaultEffort}）`
    }
    return {
      provider: selection.provider,
      model: selection.model,
      name: label(selection.provider, selection.model),
      ...(explicit ? { reasoningEffort: explicit } : {}),
      reasoningLabel,
    }
  }

  function label(provider, model) {
    const group = cache?.groups.find(entry => entry.provider.id === provider)
    const entry = group?.models.find(item => item.id === model)
    if (entry) return entry.name
    const known = routeNames.get(reasoningKey(provider, model))
    if (known) return known
    if (provider === DEFAULT_EXPERT.provider && model === DEFAULT_EXPERT.model) return DEFAULT_EXPERT_NAME
    return clean(model, 120) || clean(provider, 120)
  }

  // Display metadata is optional. Never enumerate unrelated providers to name
  // an executor, and never use a display cache to approve an expert route.
  async function loadLabel(route) {
    if (!route?.model || !route.provider || label(route.provider, route.model) !== route.model) return
    await reasoning(route.provider, route.model).catch(() => {})
  }

  const selections = new Map(), loading = new Map(), errors = new Map()
  let globalOverride = null, globalLoaded = false, globalProblem = '', globalLoading = null

  function store(sessionId) {
    let storage
    try {
      storage = getStorage?.()
    } catch (error) {
      return { error: `无法读取已保存的专家模型：${messageOf(error)}` }
    }
    if (storage === undefined || storage === null) return {}
    if (typeof storage.session !== 'function') return {}
    try {
      return { target: storage.session(sessionId) }
    } catch (error) {
      return { error: `无法读取已保存的专家模型：${messageOf(error)}` }
    }
  }

  function globalStore() {
    let storage
    try {
      storage = getStorage?.()
    } catch (error) {
      return { error: `无法读取专家模型设置：${messageOf(error)}` }
    }
    if (storage === undefined || storage === null) return {}
    if (typeof storage.get !== 'function' || typeof storage.set !== 'function') return {}
    return { target: storage }
  }

  function loadGlobal() {
    if (globalLoaded) return Promise.resolve()
    if (globalLoading) return globalLoading
    const work = (async () => {
      const access = globalStore()
      // Missing bridge storage is not a failure; do not cache it so a later
      // dshGo injection can still read the persisted default.
      if (!access.error && access.target === undefined) return
      let stored, failure = ''
      if (access.error) failure = access.error
      else {
        try { stored = await access.target.get(GLOBAL_EXPERT_STORAGE_KEY) } catch (error) {
          failure = `无法读取专家模型设置：${messageOf(error)}`
        }
      }
      if (failure) {
        globalOverride = { ...DEFAULT_EXPERT }
        globalProblem = failure
      } else if (stored === undefined || stored === null) {
        globalOverride = null
        globalProblem = ''
      } else if (!validSelection(stored)) {
        globalOverride = { ...DEFAULT_EXPERT }
        globalProblem = '已保存的专家模型设置无效，请重新选择'
      } else {
        globalOverride = copySelection(stored)
        globalProblem = ''
      }
      globalLoaded = true
    })()
    globalLoading = work
    return work.finally(() => { if (globalLoading === work) globalLoading = null })
  }

  function current(sessionId) {
    const override = selections.get(sessionId)
    if (override) return override
    if (globalOverride) return globalOverride
    return { ...DEFAULT_EXPERT }
  }

  function source(sessionId) {
    if (selections.get(sessionId)) return 'session'
    return globalOverride ? 'global' : 'default'
  }

  function selectionError(sessionId) {
    const problem = errors.get(sessionId)
    if (problem) return problem
    if (selections.get(sessionId)) return ''
    return globalProblem
  }

  function globalCurrent() {
    return globalOverride ?? { ...DEFAULT_EXPERT }
  }

  function globalError() {
    return globalProblem
  }

  function loadSession(sessionId) {
    if (selections.has(sessionId)) return Promise.resolve(selections.get(sessionId))
    if (loading.has(sessionId)) return loading.get(sessionId)
    const work = (async () => {
      const access = store(sessionId)
      if (!access.error && access.target === undefined) return null
      let stored, failure = ''
      if (access.error) failure = access.error
      else if (typeof access.target.get === 'function') {
        try { stored = await access.target.get(EXPERT_STORAGE_KEY) } catch (error) {
          failure = `无法读取已保存的专家模型：${messageOf(error)}`
        }
      } else {
        failure = '无法读取已保存的专家模型：存储接口不可用'
      }
      let selection = null
      if (failure) errors.set(sessionId, failure)
      else if (stored === undefined || stored === null) errors.delete(sessionId)
      else if (!validSelection(stored)) errors.set(sessionId, '已保存的专家模型配置无效，请重新选择')
      else selection = copySelection(stored)
      if (selection) errors.delete(sessionId)
      selections.set(sessionId, selection)
      return selection
    })()
    loading.set(sessionId, work)
    work.finally(() => { if (loading.get(sessionId) === work) loading.delete(sessionId) })
    return work
  }

  async function loadSelection(sessionId) {
    await Promise.all([loadSession(sessionId), loadGlobal()])
    return current(sessionId)
  }

  async function saveSelection(sessionId, selection) {
    const value = copySelection(selection)
    selections.set(sessionId, value)
    errors.delete(sessionId)
    try {
      const access = store(sessionId)
      if (access.error || !access.target || typeof access.target.set !== 'function') return false
      await access.target.set(EXPERT_STORAGE_KEY, value)
      return true
    } catch { return false }
  }

  async function clearSelection(sessionId) {
    selections.set(sessionId, null)
    errors.delete(sessionId)
    try {
      const access = store(sessionId)
      if (access.error || !access.target || typeof access.target.delete !== 'function') return false
      await access.target.delete(EXPERT_STORAGE_KEY)
      return true
    } catch { return false }
  }

  async function saveGlobalSelection(selection) {
    const value = copySelection(selection)
    globalOverride = value
    globalProblem = ''
    globalLoaded = true
    try {
      const access = globalStore()
      if (access.error || !access.target || typeof access.target.set !== 'function') return false
      await access.target.set(GLOBAL_EXPERT_STORAGE_KEY, value)
      return true
    } catch { return false }
  }

  async function clearGlobalSelection() {
    globalOverride = null
    globalProblem = ''
    globalLoaded = true
    try {
      const access = globalStore()
      if (access.error || !access.target || typeof access.target.delete !== 'function') return false
      await access.target.delete(GLOBAL_EXPERT_STORAGE_KEY)
      return true
    } catch { return false }
  }

  function forget(sessionId) {
    selections.delete(sessionId)
    loading.delete(sessionId)
    errors.delete(sessionId)
  }

  async function requireSelection(sessionId) {
    const selection = await loadSelection(sessionId)
    const problem = selectionError(sessionId)
    if (problem) throw Error(problem)
    return requireRoute(selection)
  }

  async function requireRoute(selection) {
    if (!validSelection(selection)) throw Error('历史专家配置无效')
    const llm = getLlm()
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      throw Error('宿主未提供模型目录，无法校验专家模型')
    }
    let providers
    try { providers = llm.listProviders() } catch (error) { throw Error(`无法读取模型渠道：${messageOf(error)}`) }
    if (!Array.isArray(providers)) throw Error('模型渠道列表不可用')
    const provider = providers.find(entry => entry?.id === selection.provider)
    if (!provider) throw Error(`专家渠道未配置或不可用：${selection.provider}`)
    const gen = generation
    let models
    try { models = await llm.listModels(provider.id) } catch (error) {
      throw Error(`专家渠道 ${clean(provider.name, 40) || provider.id} 的模型列表不可用：${messageOf(error)}`)
    }
    const model = Array.isArray(models) && models.find(model => model?.id === selection.model)
    if (!model) {
      throw Error(`专家模型不可用：${clean(provider.name, 40) || provider.id} / ${selection.model}`)
    }
    if (model.name && gen === generation) routeNames.set(reasoningKey(provider.id, selection.model), clean(model.name, 120))
    if (selection.reasoningEffort !== undefined) {
      const meta = await reasoning(provider.id, selection.model, { refresh: true })
      if (!meta.efforts.some(effort => effort.id === selection.reasoningEffort)) {
        throw Error(`专家思考强度不可用：${clean(provider.name, 40) || provider.id} / ${selection.model} / ${selection.reasoningEffort}`)
      }
    }
    return copySelection(selection)
  }

  try {
    ctx?.on?.('llm/adapters-updated', invalidate)
    ctx?.on?.('llm/models-updated', invalidate)
  } catch { /* A host without the optional events still refreshes on demand. */ }

  return { invalidate, catalog, label, loadLabel, reasoning, describe, current, source, selectionError,
    loadSelection, saveSelection, clearSelection, requireSelection, requireRoute, loadGlobal, globalCurrent, globalError,
    saveGlobalSelection, clearGlobalSelection, forget }
}
