import {DEFAULT_EXPERT_NAME, sameSelection} from './models.js'

export const PICKER_PAGE = 12
export const clip = (value, limit) => String(value ?? '').replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, limit)
export const expertActions = ['expertOpen', 'expertReload', 'expertBack', 'expertPage', 'expertPick', 'expertEffortPick', 'expertDefault']

export function buildPickerView(picker, catalog, current) {
  if (!picker || !catalog) return undefined
  const failures = catalog.failures.slice(0, 4).map(f => clip(`渠道 ${f.name} 加载失败：${f.message}`, 140))
  const paging = count => {
    const pages = Math.max(1, Math.ceil(count / PICKER_PAGE))
    const page = Math.min(Math.max(0, Number.isInteger(picker.page) ? picker.page : 0), pages - 1)
    return { page, pages }
  }
  if (picker.level === 'providers') {
    const { page, pages } = paging(catalog.groups.length)
    const groups = catalog.groups.slice(page * PICKER_PAGE, (page + 1) * PICKER_PAGE)
    return {
      level: 'providers', title: '选择专家渠道', page, pages, backPage: 0,
      items: groups.map(g => ({
        provider: g.provider.id,
        title: clip(g.provider.name, 60),
        subtitle: `${g.models.length} 个模型`,
        trailing: current && current.provider === g.provider.id ? '当前渠道' : undefined,
      })),
      failures, empty: groups.length === 0,
    }
  }
  const group = catalog.groups.find(g => g.provider.id === picker.provider)
  if (picker.level === 'efforts') {
    const model = group?.models.find(m => m.id === picker.model)
    const meta = picker.reasoning ?? { efforts: [] }
    if (!group || !model) {
      return { level: 'efforts', title: '模型已变化，请返回重选', provider: picker.provider, model: picker.model, page: 0, pages: 1, backPage: picker.backPage ?? 0, items: [], failures, empty: false }
    }
    const currentModel = current && current.provider === group.provider.id && current.model === model.id
    const nameOf = id => meta.efforts.find(e => e.id === id)?.name || id
    const items = [{
      provider: group.provider.id,
      model: model.id,
      effort: '',
      title: '模型默认',
      subtitle: meta.defaultEffort ? `默认：${clip(nameOf(meta.defaultEffort), 40)}（不指定强度）` : '不指定强度，由模型/渠道决定',
      ...(currentModel && !current.reasoningEffort ? { trailing: '当前强度' } : {}),
    }, ...meta.efforts.map(e => ({
      provider: group.provider.id,
      model: model.id,
      effort: e.id,
      title: clip(e.name, 80),
      subtitle: clip(e.description ? `${e.id} · ${e.description}` : e.id, 100),
      ...(currentModel && current.reasoningEffort === e.id ? { trailing: '当前强度' } : {}),
    }))]
    return {
      level: 'efforts', title: `选择思考强度 · ${clip(model.name, 40)}`,
      provider: group.provider.id, model: model.id, page: 0, pages: 1, backPage: picker.backPage ?? 0,
      items, failures, empty: false,
    }
  }
  if (!group) {
    return { level: 'models', title: '渠道已变化，请返回重选', provider: picker.provider, page: 0, pages: 1, backPage: picker.backPage ?? 0, items: [], failures, empty: false }
  }
  const { page, pages } = paging(group.models.length)
  const models = group.models.slice(page * PICKER_PAGE, (page + 1) * PICKER_PAGE)
  return {
    level: 'models', title: `选择模型 · ${clip(group.provider.name, 40)}`, provider: group.provider.id, page, pages, backPage: picker.backPage ?? 0,
    items: models.map(m => ({
      provider: group.provider.id,
      model: m.id,
      title: clip(m.name, 80),
      subtitle: clip(m.name === m.id ? group.provider.name : `${group.provider.name} · ${m.id}`, 100),
      trailing: current && current.provider === group.provider.id && current.model === m.id ? '当前专家' : undefined,
    })),
    failures, empty: models.length === 0,
  }
}

// Same navigation for settings, an unopened conversation and a live task.
// Only the storage target and the live collaboration's locked route differ.
export function createPicker(book, sessionId, locked = () => null) {
  const global = sessionId === undefined
  const selection = () => global ? book.globalCurrent() : book.current(sessionId)
  const problem = () => global ? book.globalError() : book.selectionError(sessionId)
  let picker, catalog, revision = 0

  function close() { revision++; picker = catalog = undefined }
  async function prepare() {
    if (global) await book.loadGlobal()
    else await book.loadSelection(sessionId)
    if (problem()) return
    const {provider, model} = selection()
    await book.reasoning(provider, model).catch(() => {})
  }
  function view() {
    return picker && buildPickerView(picker, catalog, problem() ? null : selection())
  }
  function status() {
    const error = problem(), active = locked()
    const source = error ? 'error' : global ? 'global' : book.source(sessionId)
    return {selection: error && !global ? null : book.describe(selection()), source,
      default: source === 'default', locked: active ? book.describe(active) : null, error: error || ''}
  }

  async function commit(value) {
    close()
    const saved = global
      ? await (value ? book.saveGlobalSelection(value) : book.clearGlobalSelection())
      : await (value ? book.saveSelection(sessionId, value) : book.clearSelection(sessionId))
    const suffix = saved ? '' : '（未保存）'
    if (global && !value) return `已恢复默认 ${DEFAULT_EXPERT_NAME}${suffix}`
    const effective = value ?? selection(), active = locked()
    const display = book.describe(effective)
    const name = clip(display.name, 24) || effective.model
    const effort = effective.reasoningEffort ? `（思考：${clip(display.reasoningLabel, 20)}）` : ''
    const prefix = global ? '已设为全局默认：' : value ? '已选 ' : '已使用默认 '
    const later = active && !sameSelection(active, effective) ? '，下次协作生效' : ''
    return `${prefix}${name}${effort}${later}${suffix}`
  }

  async function action(op, args = {}) {
    const ticket = ++revision
    const stale = '选项已过期，请刷新'
    if (op === 'expertDefault') return commit()
    if (op === 'expertOpen' || op === 'expertReload') {
      try {
        const next = await book.catalog({refresh:op === 'expertReload'})
        if (ticket !== revision) return stale
        catalog = next
        picker = {level:'providers', page:0, backPage:0}
      } catch (e) { return `模型目录不可用：${clip(e?.message ?? e, 30)}` }
      return ''
    }
    if (!picker) return '请刷新面板'
    if (op === 'expertBack') {
      if (picker.level === 'efforts') picker = {level:'models', provider:picker.provider, page:picker.modelPage, backPage:picker.backPage}
      else if (picker.level === 'models') picker = {level:'providers', page:picker.backPage, backPage:0}
      else close()
      return ''
    }
    if (op === 'expertPage') {
      if (!Number.isSafeInteger(args.page) || args.page < 0 || args.page >= view().pages) return '页码无效'
      picker.page = args.page
      return ''
    }
    const {provider, model, effort} = args
    if (op === 'expertEffortPick') {
      if (picker.level !== 'efforts' || picker.provider !== provider || picker.model !== model) return stale
      if (typeof effort !== 'string') return '选项无效，请刷新'
      if (effort && !picker.reasoning.efforts.some(e => e.id === effort)) return '思考强度不可用，请刷新'
      return commit({provider, model, ...(effort ? {reasoningEffort:effort} : {})})
    }
    if (op !== 'expertPick' || typeof provider !== 'string') return '选项无效，请刷新'
    const group = catalog.groups.find(g => g.provider.id === provider)
    if (!group) return '渠道已不可用，请刷新'
    if (typeof model !== 'string') {
      picker = {level:'models', provider, page:0, backPage:picker.level === 'providers' ? picker.page : 0}
      return ''
    }
    if (picker.level !== 'models' || picker.provider !== provider) return stale
    if (!group.models.some(m => m.id === model)) return '模型已不可用，请刷新'
    let reasoning
    try { reasoning = await book.reasoning(provider, model) }
    catch (e) { return `无法读取思考强度：${clip(e?.message ?? e, 30)}` }
    if (ticket !== revision) return stale
    if (!reasoning.efforts.length) return commit({provider, model})
    picker = {level:'efforts', provider, model, page:0, backPage:picker.backPage, modelPage:picker.page, reasoning}
    return ''
  }
  return {prepare, status, view, action, close}
}
