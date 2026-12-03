import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import * as recovery from './index.js'

// Real installed Cordis event dispatch and real DSH prepared-call boundary.
// The terminal adapter is synthetic: no credentials, network or live sessions.
if (!process.env.DSH_INSTALL_DIR) throw new Error('DSH_INSTALL_DIR is required for runtime integration tests')
const require = createRequire(pathToFileURL(process.env.DSH_INSTALL_DIR + '/package.json'))
const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
const { LlmRuntime, LlmAdapter, markAgentLoopRequest } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href)
const { deepFreeze } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-util-values')).href)

const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = text => ({ role: 'assistant', source: { kind: 'model', provider: 'minis', model: 'test-model' }, content: [{ type: 'text', text }] })
const history = count => [user('original goal'), ...Array.from({ length: count }, (_, i) => [assistant(`answer ${i}`), user(`next ${i}`)]).flat()]
const collect = async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks }

class RecordingAdapter extends LlmAdapter {
  generations = 0
  requests = []
  async prepareCall(provider, model) {
    const generation = ++this.generations
    return {
      model: { provider, id: model, name: model, inputModalities: ['text'] },
      stream: options => this.record(options, generation),
    }
  }
  async *record(options, generation) {
    this.requests.push({ options, generation })
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function setup(plugin = recovery) {
  const ctx = new Context()
  ctx.provide('agents', {})
  ctx.provide('compaction', { async compactIfNeeded() { return null } })
  const llmFiber = await ctx.plugin(LlmRuntime)
  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter(['minis', 'other'], adapter)
  const pluginFiber = await ctx.plugin(plugin)
  return { ctx, adapter, close: async () => { await pluginFiber.dispose(); await llmFiber.dispose(); await ctx.fiber.dispose() } }
}

function ordinary(prepared, messages = history(1)) {
  return deepFreeze(markAgentLoopRequest({ ...prepared.config, sessionId: 'f41b9f5c-a480-49d5-8359-b1c43c481000', messages, signal: new AbortController().signal }))
}

test('real prepared dispatch: ordinary request keeps original object, ID, messages and bound adapter generation', async () => {
  const f = await setup()
  try {
    const prepared = await f.ctx.llm.prepareCall({ provider: 'minis', model: 'test-model' })
    const options = ordinary(prepared)
    assert.equal(Object.isFrozen(options), true)
    const chunks = await collect(prepared.stream(options))
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.equal(f.adapter.generations, 1, 'the original prepared call must not be replaced with another prepareCall')
    assert.equal(f.adapter.requests.length, 1)
    assert.equal(f.adapter.requests[0].generation, 1)
    assert.equal(f.adapter.requests[0].options, options)
    assert.equal(f.adapter.requests[0].options.messages, options.messages)
    assert.equal(f.adapter.requests[0].options.sessionId, options.sessionId)
  } finally { await f.close() }
})

test('real waterfall: over-limit normal request also passes through unchanged', async () => {
  const f = await setup()
  try {
    const prepared = await f.ctx.llm.prepareCall({ provider: 'minis', model: 'test-model' })
    const options = ordinary(prepared, history(100))
    await collect(prepared.stream(options))
    assert.equal(f.adapter.generations, 1)
    assert.equal(f.adapter.requests[0].options, options)
    assert.equal(recovery.assistantTurns(f.adapter.requests[0].options.messages), 100)
  } finally { await f.close() }
})

test('real waterfall: only a long auxiliary summary is projected and dispatched once', async () => {
  const f = await setup()
  try {
    const input = { provider: 'minis', model: 'test-model', purpose: 'compaction', sessionId: 'original-session', messages: [...history(100), user('SUMMARIZE')] }
    const before = JSON.stringify(input)
    const chunks = await collect(f.ctx.llm.stream(input))
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.equal(f.adapter.generations, 1)
    assert.equal(f.adapter.requests.length, 1)
    const actual = f.adapter.requests[0].options
    assert.equal(actual.sessionId, input.sessionId)
    assert.equal(actual.purpose, 'compaction')
    assert.equal(recovery.assistantTurns(actual.messages), 0)
    assert.match(actual.messages[0].content[0].text, /answer 99/)
    assert.equal(JSON.stringify(input), before)
  } finally { await f.close() }
})

test('control reproduces old wrapper defect on real runtime: it discards prepared dispatch and changes session ID', async () => {
  const legacyControl = {
    name: 'legacy-stream-control', inject: ['llm'],
    apply(ctx) {
      const forwarded = new WeakSet()
      ctx.on('llm/stream', (options, next) => {
        if (options.provider !== 'minis' || forwarded.has(options)) return next()
        const request = { ...options, sessionId: 'dsh-mtr-legacy-control' }
        forwarded.add(request)
        return ctx.llm.stream(request)
      }, { prepend: true })
    },
  }
  const f = await setup(legacyControl)
  try {
    const prepared = await f.ctx.llm.prepareCall({ provider: 'minis', model: 'test-model' })
    const input = ordinary(prepared)
    await collect(prepared.stream(input))
    assert.equal(f.adapter.generations, 2)
    assert.equal(f.adapter.requests[0].generation, 2)
    assert.notEqual(f.adapter.requests[0].options, input)
    assert.notEqual(f.adapter.requests[0].options.sessionId, input.sessionId)
  } finally { await f.close() }
})
