const text = description => ({ type: 'string', minLength: 1, ...(description ? {description} : {}) })
const flag = description => ({ type: 'boolean', description })
const source = {continueFrom:text('首次填本对话编号或 new')}
const reason = text('面板显示的简短原因')
const items = { type:'array', minItems:1, maxItems:24, items:text() }
// Old model calls may still be in the conversation. Don't advertise a second
// submission format. These optional fields are worker claims, not control data.
const legacyReview=new Set(['evidence','version','items','deviations','issues','risks'])
const fields = {
  history: ['查本对话协作，不唤醒专家。未命中仅列候选。', {
    query:text('编号或标题关键词'),page:{type:'integer',minimum:1},
  }],
  start: ['审方向，获批后调查。无活动协作时 update 须指定来源，按新轮开始。', {
    task: text('完整用户目标及变化'),
    mode:{type:'string',enum:['research','engineering'],description:'默认工程，更新沿用'},
    full:flag('只读调研加审方案'),
    reason,
    direction:text('假设与调查路径'),
    ...source,
    update: flag('变更重审；用户改要实施须转 engineering'),
  }, 'task'],
  plan: ['提交调查事实、分步范围和验收方法。仅工程方案 APPROVE/AMEND 后下一步授权。', {
    facts:text(),steps:items,checks:items,
  }, 'facts','steps','checks'],
  ask: ['只读答疑、追问，不改变审批。', {
    ...source,
    question: text('问题与尝试或暂挂原因'),
    waitForUser: flag('缺用户决定或材料，暂停不发问'),
  }, 'question'],
  review: ['自然语言送审，自动附方案和清单。返修可只补变化或依据。', {
    ...source,reason,
    summary: text('成果、实测与未验原因，建议附出处'),
    process:text('过程、偏差与风险'),
    changedFiles: { type: 'array', items: text(), maxItems: 80 },
  }, 'summary'],
}

export function definitions(call) {
  return Object.entries(fields).map(([action, [description, properties, ...required]]) => ({
    name: 'mentor5_' + action,
    description,
    host: 'independent',
    parameters: { type: 'object', properties, required, additionalProperties: action==='review' },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    isConcurrencySafe: () => false,
    ...(action === 'start' ? {
      guidance: {
        order: 'TOOL_WORKFLOW',
        text: '自动关闭仅按用户指定启动；开启时普通问答自主，比较归因或风险可只复核。疑难调研用 research 审方向后只读调查、验收。工程含小改和安装配置：定位→审方向→调查验证→审方案→按批准范围实施→验收。工具可用不等于授权，遵守宿主审批；目标变更重审，暂停停权，结束失效。旧任务先查历史按来源续接，跨对话仅查背景。勿传秘密或完整日志。AMEND 直接采用，REPLAN 重拟一次，REVISE 限原范围返修；终审 PASS 或 AMEND 后交付，采用 correction，待确认另列。失败不自动重开。',
      },
    } : {}),
    async execute(args, exec) {
      if (!args || typeof args !== 'object'||Array.isArray(args)) throw Error('需要参数对象')
      for (const key of required) if(!Object.hasOwn(args,key))throw Error(`缺少 ${key}`)
      for (const key of Object.keys(args)) {
        if(action==='review'&&legacyReview.has(key))continue
        if (!Object.hasOwn(properties, key)) throw Error('参数不支持：' + key)
        if(properties[key].type==='string'&&(typeof args[key]!=='string'||!args[key].trim()))throw Error(`${key} 不能为空`)
        if(properties[key].enum&&!properties[key].enum.includes(args[key]))throw Error(`${key} 取值无效`)
        if(properties[key].type==='array'&&(!Array.isArray(args[key])||args[key].length<(properties[key].minItems??0)||args[key].length>properties[key].maxItems||args[key].some(x=>typeof x!=='string'||!x.trim())))throw Error(`${key} 应为文本列表`)
        if(properties[key].type==='integer'&&(!Number.isSafeInteger(args[key])||args[key]<1))throw Error('页码无效')
        if (properties[key].type === 'boolean' && typeof args[key] !== 'boolean') throw Error(`${key} 应为布尔值`)
      }
      return call(action, args, exec)
    },
  }))
}
