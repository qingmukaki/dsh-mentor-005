// Real DSH event validation, agent loop, native tool registry and presets.
// No profile, user sessions, credentials, network adapter or disk-backed tools.
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'

const root = process.env.MENTOR_DSH_ROOT || '/opt/dsh'
const entry = join(root, 'node_modules/@deepseek-ai/dsh/package.json')
const req = createRequire(entry)
export const load = name => import(pathToFileURL(req.resolve('@deepseek-ai/' + name)).href)
export const yaml = req('yaml')

export async function isolatedHost(answer, {sessionRoot}={}) {
  const { Context } = await load('cordis')
  const ctx = new Context().extend({ baseUrl: pathToFileURL(entry).href })
  const { ArraySessionData, SessionDataService } = await load('dsh-session-data')
  const { checkSessionLog } = await load('dsh-session')
  const { LlmAdapter } = await load('dsh-llm')
  class Memory extends SessionDataService {
    async createData(header) {
      return new ArraySessionData(checkSessionLog(header.id, header, undefined, undefined, 'snapshot'), this)
    }
  }
  const fibers = []
  async function mount(plugin, options = {}) {
    const fiber = ctx.plugin(plugin, options)
    fibers.push(fiber)
    await fiber
    if (fiber.state !== 2) throw Error(`inactive plugin: ${plugin.name}`)
    return fiber
  }
  if(sessionRoot){
    await mount(await load('dsh-session-persistence-jsonl'),{root:sessionRoot,compression:'none',listConcurrency:2})
    await mount((await load('dsh-session-data-persisted')).default)
  }else await mount(Memory)
  for (const p of ['session-store', 'session-projection', 'agent', 'system-prompt',
    'llm', 'tools', 'tool-registry-native', 'agent-loop', 'commands']) {
    const plugin = await load('dsh-' + p)
    await mount(plugin.default || plugin)
  }
  // Real file tool schemas backed only by these in-memory fixtures.
  const io = { reads: 0, writes: 0, writeTargets: 0, artifact: null, fixture:'sample', modelLists:[] }
  ctx.provide('fs', {
    sandboxMode: 'workspace-write',
    resolve: async path => {
      if (path.endsWith('forbidden.txt')) io.writeTargets++
      return { displayPath: path }
    },
    stat: async target => target.displayPath === process.cwd() ? { type: 'directory' } :
      target.displayPath === 'fixture.txt' ? { type: 'file', size: Buffer.byteLength(io.fixture), version: 'offline' } : undefined,
    processPath: target => target.displayPath,
    readText: async () => { io.reads++; return io.fixture },
    writeText: async (target, after) => {
      if (target.displayPath !== 'artifact.txt') throw Error('not a fixture target')
      const before = io.artifact
      io.artifact = after
      io.writes++
      return { before, after, operation: before === null ? 'create' : 'update', version: 'mem' + io.writes }
    },
    editText: async (target, edit) => {
      if (target.displayPath !== 'artifact.txt') throw Error('not a fixture target')
      const before = io.artifact ?? ''
      if (!edit.oldString || !before.includes(edit.oldString)) throw Error('old_string not found')
      if (!edit.replaceAll && before.split(edit.oldString).length !== 2) throw Error('old_string not unique')
      const after = edit.replaceAll
        ? before.split(edit.oldString).join(edit.newString)
        : before.replace(edit.oldString, edit.newString)
      io.artifact = after
      io.writes++
      return { before, after, version: 'mem' + io.writes }
    },
  })
  ctx.provide('subprocess', {})
  ctx.provide('shell', { sandboxMode: 'workspace-write' })
  await mount((await load('dsh-sandbox-policy')).default, { mode: 'workspace-write' })
  for (const p of ['dsh-user-approval', 'dsh-permission-presets', 'dsh-working-directory',
    'cordis-plugin-loader', 'dsh-agent-preset-registry']) await mount((await load(p)).default)
  const preset = (await load('dsh-agent-preset')).default
  const catalog = {
    'custom-ocg': [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
    'custom-0-178go': [{ id: 'gpt-6.3-astra', name: 'Astra' }],
    'custom-other': [{ id: 'other-model', name: 'Other Model' }],
    'custom-think': [{ id: 'think-model', name: 'Think Model' }],
  }
  const providerNames = {
    'custom-ocg': 'OpenCode Go',
    'custom-0-178go': 'Astra 渠道',
    'custom-other': '其他渠道',
    'custom-think': '思考渠道',
    'custom-broken': '未配置渠道',
  }
  class Scripted extends LlmAdapter {
    providerInfo(provider) {
      return { id: provider, name: providerNames[provider] ?? provider }
    }
    async listModels(provider) {
      io.modelLists.push(provider)
      if (provider === 'custom-broken') throw Error('missing credentials')
      return (catalog[provider] ?? []).map(model => ({ provider, ...model }))
    }
    async resolveModel(provider, model) {
      const entry = (catalog[provider] ?? []).find(m => m.id === model)
      if (!entry) throw Error(`unknown model ${provider}/${model}`)
      if (provider === 'custom-think' && model === 'think-model') {
        return {
          provider, id: model, name: entry.name,
          reasoning: {
            efforts: [
              { id: 'off', name: 'Off' },
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'medium',
          },
        }
      }
      return { provider, id: model, name: entry.name }
    }
    async *stream(request) {
      const reply = await answer(request)
      if (reply?.failure) {
        yield { type: 'finish', reason: { kind: 'error', failure: reply.failure } }
        return
      }
      const tool = typeof reply !== 'string'
      if (tool) {
        const calls = Array.isArray(reply) ? reply : [reply]
        for (const [index, call] of calls.entries()) {
          const id = randomUUID(), name = call.name, args = JSON.stringify(call.args)
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args }
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } }
        }
      } else {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      }
      yield { type: 'usage', usage: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 2, totalTokens: 16 } }
      yield { type: 'finish', reason: { kind: tool ? 'tool-calls' : 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['custom-ocg', 'custom-0-178go', 'custom-other', 'custom-think', 'custom-broken'], new Scripted())
  return {
    ctx, io, mount,
    installPreset: definition => mount(preset, definition),
    async close() { for (const fiber of fibers.reverse()) await fiber.dispose() },
  }
}
