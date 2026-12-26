// Shared 003 protocol readers, settlement accounting and permission capture.
export class MentorError extends Error {
  /**
   * @param {string} code stable failure category.
   * @param {string} message model/user-facing failure description.
   */
  constructor(code, message) {
    super(message)
    this.name = 'MentorError'
    this.code = code
  }
}

function fail(code, message) {
  throw new MentorError(code, message)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requiredText(value, label) {
  if (typeof value !== 'string') fail('invalid-output', `${label} must be a non-empty string`)
  const text = value.trim()
  if (text.length === 0) fail('invalid-output', `${label} must be a non-empty string`)
  return text
}

function refusal(value) {
  if (!isRecord(value) || value.kind !== 'refused') return undefined
  const reason = typeof value.reason === 'string' && value.reason.trim().length > 0
    ? value.reason.trim()
    : 'no reason given'
  return new MentorError('refused', `角色拒绝了任务：${reason}`)
}

/**
 * Parse model text as one JSON object. A single fully-wrapped Markdown code
 * fence is accepted; prose around the object is not.
 * @param {string} text final assistant text of the current turn.
 * @returns {Record<string, unknown>} parsed protocol object.
 */
export function parseMentorJson(text) {
  if (typeof text !== 'string') fail('invalid-output', '模型没有返回文本')
  let source = text.trim()
  const fenced = /^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/u.exec(source)
  if (fenced !== null) source = fenced[1].trim()
  if (source.length === 0) fail('invalid-output', '模型返回了空内容')
  let value
  try {
    value = JSON.parse(source)
  } catch {
    fail('invalid-output', '模型输出不是合法 JSON')
  }
  if (!isRecord(value)) fail('invalid-output', '模型输出必须是单个 JSON 对象')
  return value
}

/** No implicit approval for old, truncated or malformed responses. */
export function validateDecision(value, kind) {
  const denial = refusal(value)
  if (denial) throw denial
  if (!isRecord(value) || value.kind !== kind || !['APPROVE','AMEND','REPLAN'].includes(value.verdict)) {
    fail('invalid-output', `需要 ${kind} 的 APPROVE、AMEND 或 REPLAN 裁定`)
  }
  const summary = requiredText(value.summary, `${kind}.summary`)
  const result = {kind, verdict:value.verdict, summary}
  if(kind==='direction'&&value.implementationAuthorized===true&&typeof value.implementationRequest==='string'){
    result.implementationRequest=value.implementationRequest.trim();result.implementationAuthorized=true
  }
  if (value.checkEdits !== undefined) {
    if (kind!=='plan'||value.verdict!=='AMEND'||!Array.isArray(value.checkEdits)||!value.checkEdits.length||value.checkEdits.length>48)
      fail('invalid-output','仅允许在修订方案时按编号调整验收点')
    const id=x=>typeof x==='string'&&/^C[1-9]\d?$/.test(x)
    result.checkEdits=value.checkEdits.map(edit=>{
      if(!isRecord(edit)||!id(edit.id)||Object.keys(edit).length!==2)fail('invalid-output','每条修订需含编号与修正内容或合并目标')
      if(id(edit.sameAs))return {id:edit.id,sameAs:edit.sameAs}
      return {id:edit.id,text:requiredText(edit.text,'checkEdits.text')}
    })
  }
  const checklistOnly=kind==='plan'&&value.verdict==='AMEND'&&value.steps===undefined&&
    (result.checkEdits||Array.isArray(value.checks)&&value.checks.length)
  if (value.verdict !== 'APPROVE' && !checklistOnly) {
    if (!Array.isArray(value.steps) || !value.steps.length || value.steps.length>24) fail('invalid-output','修订或重拟必须给出具体步骤')
    result.steps = value.steps.map(step => requiredText(step,'steps'))
  }
  if (value.verdict === 'AMEND' && kind === 'plan' && !result.checkEdits && value.checks!==undefined&&!value.checks.length) fail('invalid-output','空的验收条件列表')
  if (value.checks !== undefined) {
    if (!Array.isArray(value.checks)||value.checks.length>24) fail('invalid-output','验收点必须为不超过 24 项的数组')
    result.checks = value.checks.map(item => requiredText(item,'checks'))
  }
  return result
}

/** Validate the expert plan object. An empty plan is never accepted. */
export function validatePlanOutput(value) {
  return validateDecision(value,'plan')
}

/** Validate an expert consultation answer. */
export function validateAnswerOutput(value) {
  const refused = refusal(value)
  if (refused !== undefined) throw refused
  if (!isRecord(value) || value.kind !== 'answer') fail('invalid-output', '专家的答疑输出必须使用 kind="answer"')
  return { kind: 'answer', answer: requiredText(value.answer, 'answer') }
}

/** Validate an expert review verdict. AMEND is normalized to a corrected PASS. */
export function validateReviewOutput(value) {
  const refused = refusal(value)
  if (refused !== undefined) throw refused
  if (!isRecord(value) || value.kind !== 'review') fail('invalid-output', '专家的验收输出必须使用 kind="review"')
  if (!['PASS','REVISE','AMEND'].includes(value.verdict)) {
    fail('invalid-output', '验收结论只能是 PASS、REVISE 或 AMEND')
  }
  const summary = requiredText(value.summary, 'review.summary')
  if (value.verdict === 'REVISE') {
    const feedback = requiredText(value.feedback, 'review.feedback')
    return { kind: 'review', verdict: 'REVISE', summary, feedback }
  }
  const checks = value.pendingUserChecks ?? []
  if (!Array.isArray(checks)) fail('invalid-output','待用户确认项必须为数组')
  const result = { kind: 'review', verdict: 'PASS', summary, feedback: '',
    ...(checks.length ? {pendingUserChecks:checks.map(item => requiredText(item,'pendingUserChecks'))} : {}) }
  if (value.verdict === 'AMEND') {
    result.correction = requiredText(value.correction, 'review.correction')
    result.amended = true
  }
  return result
}
/** Text of an assistant message, keeping only text blocks. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function validUsage(usage) {
  return isRecord(usage)
    && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0
    && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0
}

const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens']
const CORE_USAGE_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

/** The usage one durable Assistant settlement reports, following dsh-token-meter. */
function sampleUsageOf(event) {
  if (event?.type === 'assistant/message' && event.data?.usage !== undefined) return event.data.usage
  if (event?.type !== 'assistant/message' && event?.type !== 'assistant/attempt') return undefined
  const stream = event.data?.stream
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

function usageValues(usage) {
  if (!validUsage(usage)) return undefined
  if (usage.reported && !Object.keys(usage.reported).length && !usage.totalTokens && !usage.inputTokens && !usage.outputTokens) return undefined
  const values = {}
  for (const field of USAGE_FIELDS) {
    const value = usage[field]
    values[field] = Number.isFinite(value) && value >= 0 ? value : 0
  }
  return values
}

function sameCoreUsage(left, right) {
  return CORE_USAGE_FIELDS.every(field => left[field] === right[field])
}

function createUsageMeter() {
  const entries = new Map()
  return {
    record({ role, sessionId, provider, model, events }) {
      // Same fold as dsh-token-meter's tokenUsage projection: each
      // assistant/message or assistant/attempt settlement contributes the
      // sample in its stream (last usage chunk). An `llm/retry-started` for
      // the current (turn, step) closes the replacement slot, so the retried
      // attempt counts as an independent call. Without it, a second
      // settlement for the same slot replaces the previous buckets, and an
      // identical settlement adds nothing. Missing samples stay unknown.
      const entryFor = (usedProvider, usedModel) => {
        const key = [role, sessionId, usedProvider, usedModel].join('\u0000')
        let entry = entries.get(key)
        if (entry === undefined) {
          entry = {
            role,
            sessionId,
            provider: usedProvider,
            model: usedModel,
            knownUsageCalls: 0,
            unknownUsageCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
          }
          entries.set(key, entry)
        }
        return entry
      }
      const add = (entry, values, sign) => {
        for (const field of USAGE_FIELDS) entry[field] += sign * values[field]
      }
      let last = null
      const removeLast = () => {
        if (last.kind === 'known') {
          add(last.entry, last.values, -1)
          last.entry.knownUsageCalls -= 1
        } else {
          last.entry.unknownUsageCalls -= 1
        }
      }
      for (const event of events) {
        if (event?.type === 'llm/retry-started') {
          if (last !== null
            && last.turn === event.data?.turn
            && last.step === event.data?.step) {
            last = null
          }
          continue
        }
        if (event?.type === 'compaction/summary') {
          const entry = entryFor(event.data.provider ?? provider, event.data.model ?? model)
          const values = usageValues(event.data.usage)
          if (values) { add(entry, values, 1); entry.knownUsageCalls++ }
          else entry.unknownUsageCalls++
          continue
        }
        if (event?.type !== 'assistant/message' && event?.type !== 'assistant/attempt') continue
        if (!isRecord(event.data)) continue
        // This synthetic terminal chunk never reached an adapter. Actual calls
        // before/after it still count, even if the review could not finish.
        if(event.type==='assistant/attempt'&&event.data.stream?.length===1&&
          /^MENTOR5_LOCAL_SIZE_[a-f0-9-]{36}$/.test(event.data.stream[0]?.chunk?.reason?.failure?.code))continue
        const source = isRecord(event.data.message?.source) ? event.data.message.source : {}
        const usedProvider = typeof source.provider === 'string' ? source.provider : provider
        const usedModel = typeof source.model === 'string' ? source.model : model
        const entry = entryFor(usedProvider, usedModel)
        const values = usageValues(sampleUsageOf(event))
        const sameSlot = last !== null && last.turn === event.data.turn && last.step === event.data.step
        if (values !== undefined) {
          if (sameSlot && last.kind === 'known' && sameCoreUsage(last.values, values)) continue
          if (sameSlot) removeLast()
          add(entry, values, 1)
          entry.knownUsageCalls += 1
          last = { turn: event.data.turn, step: event.data.step, entry, kind: 'known', values }
        } else {
          // A no-sample settlement never replaces a known contribution for the
          // same slot; an otherwise new settlement is an unknown call.
          if (sameSlot) continue
          entry.unknownUsageCalls += 1
          last = { turn: event.data.turn, step: event.data.step, entry, kind: 'unknown' }
        }
      }
    },
    snapshot() {
      return [...entries.values()].map(entry => ({
        ...entry,
        calls: entry.knownUsageCalls + entry.unknownUsageCalls,
      }))
    },
  }
}

function abortError() {
  return new MentorError('cancelled', 'Mentor 任务已取消，未交付')
}

function waitForIdle(agent, signal) {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback(value)
    }
    const onAbort = () => {
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: false })
      } catch {
        // Disposal below still tears the agent down.
      }
      finish(reject, abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    let waiting
    try {
      waiting = agent.whenIdle()
    } catch (error) {
      finish(reject, error)
      return
    }
    Promise.resolve(waiting).then(
      () => finish(resolve),
      error => finish(reject, error),
    )
  })
}

function summarizeTurn(events) {
  let end
  for (const event of events) {
    if (event?.type === 'turn/end') end = event
  }
  if (end === undefined) {
    return { ok: false, code: 'incomplete-turn', message: '子代理没有正常结束当轮（缺少 turn/end）' }
  }
  const reason = end.data?.reason
  if (reason?.kind !== 'completed') {
    if (reason?.kind === 'blocked') return { ok: false, code: 'refused', message: '子代理拒绝了任务或被策略拦截' }
    if (reason?.kind === 'max-tokens') return { ok: false, code: 'max-tokens', message: '子代理达到输出上限，当轮不完整' }
    if (reason?.kind === 'aborted') return { ok: false, code: 'aborted', message: '子代理当轮被中止' }
    if (reason?.kind === 'error') {
      const detail = typeof reason.error?.message === 'string' ? reason.error.message : '模型调用失败'
      return { ok: false, code: 'turn-error', message: `子代理当轮出错：${detail}` }
    }
    return { ok: false, code: 'incomplete-turn', message: `子代理当轮结束原因不受支持：${String(reason?.kind)}` }
  }
  const turn = end.data.turn
  const messages = events.filter(event => event?.type === 'assistant/message'
    && event.data?.turn === turn)
  // Only the turn's final assistant message is a protocol answer. Never fall
  // back to a text from an earlier step: a completed turn whose final message
  // is empty (or interrupted) must be rejected, not mistaken for a plan/PASS.
  const last = messages[messages.length - 1]
  if (last === undefined || last.data?.interrupted === true) {
    return { ok: false, code: 'no-output', message: '子代理没有返回本轮最终文本' }
  }
  const output = textOf(last.data.message?.content)
  if (output.trim().length === 0) {
    return { ok: false, code: 'no-output', message: '子代理没有返回最终文本' }
  }
  return { ok: true, text: output }
}

function appendDelegatedPolicy(session, policy) {
  // Same durable shape as dsh-subagent's appendDelegatedPolicyOverrides.
  if (policy.sandboxMode !== undefined) {
    session.append('sandbox/mode', { mode: policy.sandboxMode, source: 'delegation' })
  }
  if (policy.approvalPolicy !== undefined) {
    session.append('approval/policy', { policy: policy.approvalPolicy, source: 'delegation' })
  }
  if (policy.permissionPreset !== undefined) {
    session.append('permission/preset', { preset: policy.permissionPreset })
  }
}

function parentService(parent, name) {
  const value = parent?.ctx?.get?.(name)
  if (value === undefined || value === null) {
    fail('permissions', `父会话缺少必要权限能力 ${name}，未启动任何子代理`)
  }
  return value
}

function captureParentPolicy(parent) {
  // Captured synchronously before the first await from the PARENT's scoped
  // context, not from this plugin's context: a later parent switch is the
  // parent's future, not this task's permission. Missing critical permission
  // services fail closed before any child is created.
  const permissionPresets = parentService(parent, 'permissionPresets')
  const sandboxPolicy = parentService(parent, 'sandboxPolicy')
  parentService(parent, 'approval')
  if (typeof permissionPresets.current !== 'function') {
    fail('permissions', '父会话 permissionPresets 不支持 current，无法捕获权限状态')
  }
  if (typeof sandboxPolicy.overrideOf !== 'function' || typeof sandboxPolicy.resolve !== 'function') {
    fail('permissions', '父会话 sandboxPolicy 不支持 overrideOf/resolve，无法固定沙箱权限')
  }
  const permissionPreset = permissionPresets.current(parent.session)
  const sandboxMode = sandboxPolicy.overrideOf(parent.session)
  const effectiveMode = sandboxPolicy.resolve({ session: parent.session })?.mode
  if (effectiveMode !== 'read-only' && effectiveMode !== 'workspace-write' && effectiveMode !== 'danger-full-access') {
    fail('permissions', `父会话沙箱模式不可识别：${String(effectiveMode)}`)
  }
  return {
    // Only identities that can replace a stale same-bundle fork value are
    // inherited; all other state follows the delegated sandbox/approval knobs.
    permissionPreset: permissionPreset === 'auto' || permissionPreset === 'danger-full-access'
      ? permissionPreset
      : undefined,
    sandboxMode,
    approvalPolicy: 'never',
    effectiveMode,
  }
}

function selectAllowed(base, parentTools) {
  const available = new Set(parentTools)
  return base.filter(tool => available.has(tool))
}

function describeError(error) {
  if (error instanceof MentorError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

export { createUsageMeter, waitForIdle, summarizeTurn, captureParentPolicy, appendDelegatedPolicy, selectAllowed, parentService, describeError }
