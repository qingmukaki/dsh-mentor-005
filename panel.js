import {expertActions} from './picker.js'

const controls = {
  arm: ['下一条启用', 'sparkle'], withdraw: ['撤回请求', 'remove'],
  join: ['加入当前任务', 'team'], audit: ['复核上次结果', 'check'],
  review: ['现在送审', 'check'], sync: ['同步新要求', 'refresh'],
  pause: ['暂停', 'pause'], resume: ['恢复', 'play'],
  cancel: ['结束协作', 'stop'], confirm: ['确认结束', 'stop'], back: ['保留协作', 'team'],
  autoOn: ['开启自动', 'automation'], autoOff: ['关闭自动', 'automation'],
}
const row = items => ({type: 'actions', items})
const refresh = row([{label: '刷新状态', action: 'refresh', icon: 'refresh'}])

function appendPicker(children, {picker, key, expert, resetLabel}) {
  children.push({type: 'text', text: picker.title, tone: 'muted'})
  if ((picker.level === 'models' || picker.level === 'efforts') && expert?.selection) {
    const effort = expert.selection.reasoningLabel ? ` · 思考：${expert.selection.reasoningLabel}` : ''
    children.push({type: 'text', text: `当前专家：${expert.selection.name}（${expert.selection.provider}/${expert.selection.model}）${effort}`, tone: 'muted'})
  }
  if (picker.items?.length) {
    children.push({type: 'list', items: picker.items.map(item => ({
      title: item.title,
      subtitle: item.subtitle,
      ...(item.trailing ? {trailing: item.trailing} : {}),
      action: picker.level === 'efforts'
        ? {id: 'expertEffortPick', args: {key, provider: item.provider, model: item.model, effort: item.effort}}
        : {id: 'expertPick', args: {key, provider: item.provider, ...(item.model ? {model: item.model} : {})}},
    }))})
  } else if (!picker.failures?.length) {
    children.push({type: 'text', text: '没有可用模型。请先在宿主的模型设置里配置渠道。'})
  }
  for (const failure of picker.failures || []) children.push({type: 'text', text: failure, tone: 'warn'})
  const nav = []
  if (picker.level === 'models') {
    nav.push({label: '返回渠道', action: {id: 'expertBack', args: {key}}, icon: 'reply'})
  } else if (picker.level === 'efforts') {
    nav.push({label: '返回模型', action: {id: 'expertBack', args: {key}}, icon: 'reply'})
  }
  if (picker.page > 0) nav.push({label: '上一页', action: {id: 'expertPage', args: {key, page: picker.page - 1}}})
  if (picker.page + 1 < picker.pages) nav.push({label: '下一页', action: {id: 'expertPage', args: {key, page: picker.page + 1}}})
  if (nav.length) children.push(row(nav.slice(0, 4)))
  const manage = [
    {label: '刷新模型列表', action: {id: 'expertReload', args: {key}}, icon: 'refresh'},
    {label: resetLabel, action: {id: 'expertDefault', args: {key}}, icon: 'star'},
  ]
  if (picker.level === 'providers') manage.unshift({label: '关闭', action: {id: 'expertBack', args: {key}}, icon: 'remove'})
  children.push(row(manage.slice(0, 4)))
}

function render({mode, phase, details = [], actions = [], key, auto, confirm, executor, expert, picker, directory}) {
  const title = mode === 'active' ? '本次协作进度' : '最近协作报告'
  const executorName = executor?.name || '当前模型'
  const expertName = expert?.selection?.name || (expert?.error ? '需重选' : '专家')
  const label = executor || expert ? `执行 ${executorName} · 专家 ${expertName}` : 'Mentor 005'
  const children = [{type: 'metric', label, value: phase,
    tone: mode === 'wrong' || confirm ? 'warn' : 'info'}]
  if(directory){
    const {page,total,items}=directory
    children.push({type:'text',text:`本对话 · ${total} 次协作。修旧功能时可直接说“续接 #01”，也可由主对话按来源判断。`})
    if(items.length)children.push({type:'list',items:items.map(r=>({title:`#${r.id} ${r.title}`,
      subtitle:[r.model,r.effort,r.from&&`续接 #${r.from}`].filter(Boolean).join(' · ')}))})
    const buttons=[{label:'返回',action:{id:'historyClose',args:{key}},icon:'reply'}]
    if(page>1)buttons.push({label:'上一页',action:{id:'historyPage',args:{key,page:page-1}}})
    if(page*10<total)buttons.push({label:'下一页',action:{id:'historyPage',args:{key,page:page+1}}})
    children.push(row(buttons));return {type:'stack',children}
  }
  if (mode === 'cold') {
    if (!picker) children.push({type: 'text', text: '在空白输入框中填入前缀，写好任务后再发送。'},
      row([{label: '填入启动前缀', action: 'draft', icon: 'edit', style: 'primary'}]))
  } else if (mode === 'wrong') {
    children.push({type: 'text', text: '请在本地顶层对话使用；子代理、专家子会话和远程工作目录不支持。'})
  } else {
    children.push({type: 'text', text: `自动协作：${auto ? '开 · 调研按需，工程三审' : '关'}。专家只读，按用量计费。`, tone: 'muted'})
  }
  if (mode !== 'wrong') {
    if (expert?.error) {
      children.push({type: 'text', text: `专家模型未就绪：${expert.error}。请重新选择或恢复默认。`, tone: 'warn'})
    } else if (expert?.selection) {
      const suffix = expert.default ? '（默认）' : expert.source === 'global' ? '（全局默认）' : ''
      const effort = expert.selection.reasoningLabel ? ` · 思考强度：${expert.selection.reasoningLabel}` : ''
      let line = `执行模型：${executor?.name || '当前对话模型'}；专家模型：${expert.selection.name}${suffix}${effort}`
      const locked = expert.locked
      if (locked && (locked.provider !== expert.selection.provider || locked.model !== expert.selection.model
        || (locked.reasoningEffort || '') !== (expert.selection.reasoningEffort || ''))) {
        line += `。当前协作锁定 ${locked.name}${locked.reasoningLabel ? `（${locked.reasoningLabel}）` : ''}，新选择下次协作生效`
      }
      children.push({type: 'text', text: line, tone: 'muted'})
    }
  }
  if (confirm) children.push({type: 'callout', text: '只结束专家协作，不撤销已有操作，也不会停止当前对话。', tone: 'warn'})

  if (picker) {
    appendPicker(children, {picker, key, expert, resetLabel: '使用默认'})
    return {type: 'stack', children}
  }

  const buttons = actions.filter(id => Object.hasOwn(controls, id)).map((id, i) => {
    const [text, icon] = controls[id]
    const primary = i === 0 && id !== 'cancel' && id !== 'confirm'
    return {label: text, icon, action: {id, args: {key}}, style: primary ? 'primary' : 'plain'}
  })
  for (let i = 0; i < buttons.length; i += 3) children.push(row(buttons.slice(i, i + 3)))
  if (expert) {
    const choices=[{label: '选择专家模型', icon: 'model', style: 'plain', action: {id: 'expertOpen', args: {key}}}]
    if(mode!=='cold'&&!confirm)choices.push({label:'协作记录',icon:'history',action:{id:'historyPage',args:{key,page:1}}})
    children.push(row(choices))
  }
  children.push(refresh)
  if (details.length) {
    children.push({type: 'text', text: title, tone: 'muted'})
    // Arbitrary paragraphs must not allocate one native node per blank line.
    // Preserve the tail (often a bibliography) if the sheet would exceed 32 KiB.
    let text=details.join('\n').trim()
    const budget=32768-Buffer.byteLength(JSON.stringify({type:'stack',children}))-1024
    if(Buffer.byteLength(JSON.stringify(text))>budget){
      const note='\n… 面板仅展示首尾，完整报告见 /mentor5 status …\n'
      let keep=Math.min(4000,Math.floor(text.length/3))
      while(keep&&Buffer.byteLength(JSON.stringify(text.slice(0,keep)+note+text.slice(-keep)))>budget)keep=Math.floor(keep*0.9)
      text=keep?text.slice(0,keep)+note+text.slice(-keep):note
    }
    while(text.length>2000){
      let at=text.lastIndexOf('\n',2000)
      if(at<1000)at=/[\ud800-\udbff]/.test(text[1999])?1999:2000
      children.push({type:'text',text:text.slice(0,at)})
      text=text.slice(text[at]==='\n'?at+1:at)
    }
    if(text)children.push({type:'text',text})
  }
  return {type: 'stack', children}
}

function renderGlobal({key, selection, error, picker}) {
  const children = [{type: 'metric', label: '默认专家模型', value: error ? '需重选' : selection.name, tone: error ? 'warn' : 'info'}]
  if (error) {
    children.push({type: 'text', text: `专家模型设置未就绪：${error}。请重新选择或恢复默认。`, tone: 'warn'})
  } else {
    children.push({type: 'text', text: '未单独设置专家模型的对话使用此模型；已在对话面板单独选过专家的对话保持各自选择。', tone: 'muted'})
    children.push({type: 'text', text: `思考强度：${selection.reasoningLabel || '模型默认'}`, tone: 'muted'})
  }
  if (picker) {
    appendPicker(children, {picker, key, expert: {selection: error ? null : selection, error}, resetLabel: '恢复默认 Astra'})
    return {type: 'stack', children}
  }
  children.push(row([{label: '选择专家模型', icon: 'model', style: 'primary', action: {id: 'expertOpen', args: {key}}}]))
  children.push(refresh)
  return {type: 'stack', children}
}

export function mountPanel(ctx, api) {
  const actions = {
    refresh: () => ({refresh: true}),
    draft: () => ({insert: '/mentor5 start ', toast: '在前缀后写任务，再点发送'}),
  }
  for (const id of [...Object.keys(controls), ...expertActions,'historyPage','historyClose']) {
    actions[id] = async (scope, event) => {
      try {
        const text = await api.action(scope.sessionId, id, event?.value?.key, event?.value)
        return text ? {toast: String(text).slice(0, 40), refresh: true} : {refresh: true}
      } catch {
        return {toast: '暂时无法确认结果，请刷新检查', refresh: true}
      }
    }
  }
  ctx.dshGo.panel('mentor5', {
    async view(scope) {
      try { return render(await api.inspect(scope.sessionId)) }
      catch { return {type: 'stack', children: [{type: 'text', text: '暂时无法读取协作状态。'}, refresh]} }
    },
    actions,
  })
  const globalActions = {refresh: () => ({refresh: true})}
  for (const id of expertActions) {
    globalActions[id] = async (scope, event) => {
      try {
        const text = await api.actionGlobal(id, event?.value?.key, event?.value)
        return text ? {toast: String(text).slice(0, 40), refresh: true} : {refresh: true}
      } catch {
        return {toast: '暂时无法确认结果，请刷新检查', refresh: true}
      }
    }
  }
  ctx.dshGo.panel('mentor5-expert', {
    async view() {
      try { return renderGlobal(await api.inspectGlobal()) }
      catch { return {type: 'stack', children: [{type: 'text', text: '暂时无法读取默认专家设置。'}, refresh]} }
    },
    actions: globalActions,
  })
}
