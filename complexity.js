import { createHash } from 'node:crypto'
import { normalize, basename } from 'node:path'

const MAX_RESOURCES = 512
const URL_RE = /https?:\/\/[^\s"'<>]+/gi
const PATH_KEY_RE = /^(file_?path|path|paths|files?|target|directory|dir|cwd|workdir)$/i
const PATTERN_KEY_RE = /^(pattern|glob|include|exclude)$/i
const QUERY_KEY_RE = /^(query|queries|q)$/i
const COMMAND_KEY_RE = /^(command|cmd)$/i

const hash = (value, size = 16) => createHash('sha256').update(value).digest('hex').slice(0, size)

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
}

function argsObject(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function stringsOf(value, key, out, depth = 0) {
  if (depth > 4 || out.length >= 40) return
  if (typeof value === 'string') {
    out.push([key, value])
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) stringsOf(item, key, out, depth + 1)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) stringsOf(child, childKey, out, depth + 1)
  }
}

function cleanLabel(value) {
  return String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180)
}

function safeUrl(raw) {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return { host: parsed.hostname.toLowerCase(), path: cleanLabel(parsed.pathname).slice(0, 120) }
  } catch {
    return undefined
  }
}

export function classifyTool(name) {
  const n = String(name).toLowerCase()
  if (['read', 'read_image', 'glob', 'grep', 'list', 'view', 'ls'].includes(n)) return 'inspect'
  if (['web_search', 'web_fetch', 'fetch', 'search'].includes(n)) return 'web'
  if (['bash', 'shell', 'terminal', 'exec', 'run', 'test', 'command'].includes(n)) return 'exec'
  if (['write', 'edit', 'apply_patch', 'create', 'delete', 'remove', 'move', 'rename'].includes(n)) return 'mutate'
  if (n === 'todo_write') return 'plan'
  return 'other'
}

export function isMentorTool(name) {
  return /^mentor(?:5)?_/i.test(String(name))
}

// Bash may return transport success even when the subprocess failed.
export function failedResult(message,shell){
  if(message?.isError===true)return true
  const last=shell&&message?.content?.at(-1)?.text
  const exit=typeof last==='string'&&last.match(/(?:^|\n)\[exit code: (-?\d+)\]\s*$/)
  return !!(exit&&Number(exit[1])!==0)
}

/**
 * Extract only bounded structural identifiers from tool arguments.
 * Never keeps file contents, command arguments, query text or tool results.
 */
export function extractResources(rawArgs) {
  const args = argsObject(rawArgs)
  if (args === undefined) return { resources: [], hosts: [], urls: 0 }
  const strings = []
  stringsOf(args, '', strings)
  const resources = new Map()
  const hosts = new Set()
  let urls = 0
  const add = (id, label) => {
    if (!resources.has(id) && resources.size < 24) resources.set(id, cleanLabel(label))
  }
  for (const [key, value] of strings) {
    if (value.length > 2000 || value.includes('\n')) continue
    if (/^(url|urls|uri|link|href|source_url|target_url)$/i.test(key) && /^https?:\/\//i.test(value)) {
      for (const match of value.match(URL_RE) ?? []) {
        const parsed = safeUrl(match)
        URL_RE.lastIndex = 0
        if (parsed === undefined) continue
        urls += 1
        hosts.add(parsed.host)
        add(`url:${parsed.host}${parsed.path}`, `url ${parsed.host}${parsed.path}`)
      }
      URL_RE.lastIndex = 0
      continue
    }
    if (QUERY_KEY_RE.test(key)) {
      const h = hash(value, 12)
      add(`query:${h}`, `query#${h}`)
      continue
    }
    if (COMMAND_KEY_RE.test(key)) {
      const token = value.trim().split(/\s+/)[0] ?? ''
      const bin = cleanLabel(basename(token))
      if (/^[\w.-]{1,60}$/.test(bin)) add(`exec:${bin}`, `exe ${bin}`)
      continue
    }
    if (PATTERN_KEY_RE.test(key)) {
      const p = cleanLabel(value)
      if (p) add(`pattern:${hash(p)}`, `pattern#${hash(p,12)}`)
      continue
    }
    if (PATH_KEY_RE.test(key)) {
      if (value.length === 0 || value.length > 500 || value.includes('://')) continue
      const normalized = normalize(value)
      const label = cleanLabel(normalized)
      if (label) add(`file:${normalized}`, `file ${label}`)
    }
  }
  return { resources: [...resources.entries()].map(([id, label]) => ({ id, label })), hosts: [...hosts], urls }
}

/** Convert one tool call into non-reversible identifiers for the watcher. */
export function describeCall(name, rawArgs) {
  const args = argsObject(rawArgs)
  const canonical = args === undefined ? String(rawArgs ?? '') : stable(args)
  const { resources, hosts, urls } = extractResources(args ?? rawArgs)
  return {
    name: String(name),
    category: classifyTool(name),
    resources,
    hosts,
    urls,
    fingerprint: hash(String(name) + '\u0000' + canonical, 24),
  }
}

export const GATE_LABELS = Object.freeze({
  failure: '多个步骤出现工具失败',
  loop: '同一调用反复执行',
  revisit: '多个目标被跨步骤回访',
  multiSource: '跨步骤访问多个独立来源',
  depth: '调查持续多个步骤',
  breadth: '多类工具跨步骤调查并已修改',
})

/**
 * Deterministic complexity watcher over one top-level conversation.
 * It consumes only committed session events; all counters are in memory.
 */
export function createTracker() {
  let lastUserText, lastUserId, pending, calls, waves, categories, resources, visited
  let failureWaves, failures, errors, callInfo, mutationWaves, changed, hosts, webCalls, order, repeatedCall
  reset()

  function reset(userText = '', userId = '') {
    lastUserText = userText
    lastUserId = userId
    pending = new Map()
    calls = 0
    waves = new Set()
    categories = new Set()
    resources = new Map()
    visited = new Set()
    failureWaves = new Set()
    failures = 0
    errors = new Set()
    callInfo = new Map()
    repeatedCall = 0
    mutationWaves = new Set()
    changed = new Set()
    hosts = new Set()
    webCalls = 0
    order = 0
  }

  function observeCall(event) {
    const data = event?.data ?? {}
    if (typeof data.name !== 'string' || isMentorTool(data.name)) return
    const info = describeCall(data.name, data.arguments)
    pending.set(data.callId, {
      ...info,
      wave: `${data.turn}:${data.step}`,
    })
    return info
  }

  function observeResult(event) {
    const data = event?.data ?? {}
    const callId = data.message?.source?.callId ?? data.message?.toolCallId
    const info = pending.get(callId)
    if (info === undefined) return
    pending.delete(callId)
    calls += 1
    waves.add(info.wave)
    categories.add(info.category)
    if (info.category === 'web') {
      webCalls += 1
      for (const host of info.hosts) hosts.add(host)
    }

    // Distinguish parallel siblings from a repeat on a later step, without
    // keeping one growing step set per call or rescanning all fingerprints.
    const entry = callInfo.get(info.fingerprint)
    if (!entry) callInfo.set(info.fingerprint, {count:1, first:info.wave})
    else {
      entry.count++
      if (entry.first !== info.wave) entry.repeated = true
      if (entry.repeated) repeatedCall = Math.max(repeatedCall, entry.count)
    }

    if (failedResult(data.message,info.name==='bash')) {
      failures += 1
      failureWaves.add(info.wave)
      errors.add(`${info.name}:${data.error?.code ?? 'ERROR'}`)
      return
    }

    if (info.category === 'mutate') {
      mutationWaves.add(info.wave)
      for (const resource of info.resources) {
        if (resource.id.startsWith('file:')) changed.add(resource.label.replace(/^file\s+/, ''))
      }
    }
    for (const resource of info.resources) {
      const existing = resources.get(resource.id)
      if (existing !== undefined) {
        if (existing.lastWave !== info.wave) {
          visited.add(resource.id)
          existing.lastWave = info.wave
        }
        existing.order = ++order
      } else if (resources.size < MAX_RESOURCES) {
        resources.set(resource.id, {
          firstWave: info.wave,
          lastWave: info.wave,
          label: resource.label,
          order: ++order,
        })
      }
    }
  }

  function observe(event) {
    if (event?.type === 'tool/call') return observeCall(event)
    else if (event?.type === 'tool/result') observeResult(event)
  }

  function metrics() {
    const values = {
      calls,
      waves: waves.size,
      resources: resources.size,
      categories: categories.size,
      failures,
      failureWaves: failureWaves.size,
      revisited: visited.size,
      externalSources: hosts.size,
      localFiles: [...resources.keys()].some(id=>id.startsWith('file:')),
      webCalls,
      repeatedCall,
      mutationWaves: mutationWaves.size,
      distinctErrors: errors.size,
    }
    const reasons = []
    if (values.failures >= 2 && values.failureWaves >= 2) reasons.push('failure')
    if (values.repeatedCall >= 3) reasons.push('loop')
    if (values.revisited >= 2 && values.resources >= 4 && values.waves >= 3) reasons.push('revisit')
    if (values.externalSources >= 3 && values.waves >= 2 && values.webCalls >= 3) reasons.push('multiSource')
    if (values.waves >= 4 && values.resources >= 6 && values.categories >= 2) reasons.push('depth')
    if (values.waves >= 3 && values.resources >= 8 && values.categories >= 3 && values.mutationWaves >= 1) reasons.push('breadth')
    return { trigger: reasons.length > 0, reasons, metrics: values }
  }

  function evidence(limit = 16) {
    return [...resources.values()]
      .sort((a, b) => b.order - a.order)
      .slice(0, limit)
      .map(item => item.label)
  }

  function changedFiles(limit = 40) {
    return [...changed].slice(-limit)
  }

  return {
    reset,
    observeCall,
    observeResult,
    observe,
    metrics,
    evidence,
    changedFiles,
    get lastUserText() { return lastUserText },
    get lastUserId() { return lastUserId },
  }
}

export function taskExcerpt(raw, limit = 1800) {
  let text = String(raw ?? '')
    .replace(/```[\s\S]*?(?:```|$)/g, '[省略代码]')
    .replace(/https?:\/\/\S+/gi, '[链接]')
    .replace(/(?:bearer\s+|sk-|ghp_)[\w.+/=_-]+/gi, '[已省略]')
    .replace(/(?:密码|口令|密钥|验证码|api[_-]?key|token|password|authorization|cookie)\s*[:=：]?\s*\S+/gi, '[已省略]')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (text.length > limit) text = text.slice(0, limit) + '…'
  return text
}

// The suggestion often comes at the end. Filter before taking either edge.
export function proposalExcerpt(raw) {
  const text = taskExcerpt(raw, Infinity)
  return text.length <= 900 ? text : `${text.slice(0, 340)}\n[…中间省略…]\n${text.slice(-540)}`
}

export function taskContext(user, previousProposal) {
  if (!user) return undefined
  const refersBack = /(?:^|[，,。!！\s])(?:加上|继续吧?|就这个|(?:就)?按这个(?:方向|方案|来)|开始改吧|开始吧|做吧?|改吧|照做|好的?|可以|同意|go ahead|do it)[。！!，,.\s]*$/iu
  const followsProposal = /^(?:就)?(?:按这个(?:方向|方案)|这么做|照做|做吧?)[。！!，,；;：:\s]/u
  return previousProposal && ((user.length <= 48 && refersBack.test(user)) || followsProposal.test(user))
    ? { user, previousProposal } : { user }
}

export function humanText(message) {
  if (message?.source?.kind !== 'user') return ''
  const blocks = Array.isArray(message.content) ? message.content : []
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}
