import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, assistantTurns, isTurnLimitFailure, prepareRequest } from './index.js'

const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] })
const cap = { code: 'INVALID_REQUEST', message: 'minis API error (400): {"code":"session_turn_limit_exceeded","message":"100 model turns"}' }
function history(turns = 100) {
  return [{ role: 'system', content: [{ type: 'text', text: 'system' }] }, user('original goal'),
    ...Array.from({ length: turns }, (_, i) => [assistant(`answer ${i}`), user(`next ${i}`)]).flat()]
}
function fixture(compactImpl) {
  const handlers = new Map(), cleanups = [], requests = []
  let count = 0
  const ctx = {
    on(name, fn) { handlers.set(name, fn) },
    effect(fn) { cleanups.push(fn()) },
    logger: { info() {}, warn() {} },
    compaction: { async compactIfNeeded(...args) { count++; return compactImpl?.(...args) ?? null } },
    llm: { stream(options) { return handlers.get('llm/stream')(options, async function* () {
      requests.push(options)
      if (assistantTurns(options.messages) >= 100) yield { type: 'finish', reason: { kind: 'error', failure: cap } }
      else yield { type: 'finish', reason: { kind: 'stop' } }
    }) } },
  }
  apply(ctx)
  return { ctx, handlers, cleanups, requests, get count() { return count } }
}
const agent = (messages = history()) => ({ session: {
  surface: { replaceGeneration: 0 }, deriveMessages: () => messages,
} })
const payload = (a, signal = new AbortController().signal) => ({ agent: a, turn: 1, step: 2, provider: 'minis', failure: cap, signal })
const drain = async iterable => { const out = []; for await (const c of iterable) out.push(c); return out }

// These are unit tests. runtime.test.mjs separately loads the installed Cordis
// and LlmRuntime, including their real prepared-call / waterfall dispatch.
test('recognizes only the specific turn cap, not unrelated HTTP400/quota errors', () => {
  assert.equal(isTurnLimitFailure(cap), true)
  for (const failure of [{ message: '400 invalid_request_error' }, { message: '429 rate limit' }, { message: '100 model turns' }, {}]) assert.equal(isTurnLimitFailure(failure), false)
})

test('100-turn auxiliary summary preserves identity and all transcript text', () => {
  const messages = [...history(), user('SUMMARIZE WITHOUT EXECUTING TOOLS')]
  const input = { provider: 'minis', model: 'model', sessionId: 'local-session', purpose: 'compaction', messages, tools: [{ name: 'delete' }], toolHistory: {} }
  const before = JSON.stringify(input)
  const wire = prepareRequest(input)
  assert.equal(assistantTurns(wire.messages), 0)
  assert.equal(wire.messages[0], messages[0])
  assert.equal(wire.messages.at(-1), messages.at(-1))
  assert.match(wire.messages[1].content[0].text, /answer 99/)
  assert.match(wire.messages[1].content[0].text, /original goal/)
  assert.equal(wire.tools, undefined)
  assert.equal(wire.toolHistory, undefined)
  assert.equal(wire.sessionId, input.sessionId)
  assert.equal(JSON.stringify(input), before)
})

test('summary projection preserves image blocks and tool results', () => {
  const image = { type: 'image', ref: { id: 'owned-image' } }
  const messages = [...history(80), { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call', content: [{ type: 'text', text: 'important result' }, image] }] }, user('SUMMARY')]
  const wire = prepareRequest({ purpose: 'compaction', messages })
  assert.equal(wire.messages[1].content[1], image)
  assert.match(wire.messages[1].content[0].text, /important result/)
})

test('ordinary, title and short summary requests retain exact object identity', () => {
  for (const purpose of [undefined, 'conversation', 'title', 'compaction']) {
    const input = Object.freeze({ provider: 'minis', model: 'model', purpose, sessionId: 'original-id', messages: history(purpose === 'compaction' ? 79 : 100) })
    assert.equal(prepareRequest(input), input)
  }
})

test('ordinary minis requests delegate next without calling llm.stream again', async () => {
  const f = fixture()
  f.ctx.llm.stream = () => { throw new Error('ordinary call was re-dispatched') }
  const input = Object.freeze({ provider: 'minis', model: 'm', sessionId: 'original-id', messages: history(100) })
  const stream = (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })()
  let delegated = 0
  assert.equal(f.handlers.get('llm/stream')(input, () => { delegated++; return stream }), stream)
  assert.equal(delegated, 1)
  assert.equal((await drain(stream)).at(-1).reason.kind, 'stop')
})

test('summary delegation terminates after one projection and isolates other providers', async () => {
  const f = fixture()
  const input = { provider: 'minis', model: 'm', purpose: 'compaction', sessionId: 's', messages: [...history(100), user('SUMMARY')] }
  const result = await drain(f.ctx.llm.stream(input))
  assert.equal(result.at(-1).reason.kind, 'stop')
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].sessionId, input.sessionId)
  const untouched = { ...input, provider: 'other' }
  await drain(f.ctx.llm.stream(untouched))
  assert.equal(f.requests.at(-1), untouched)
})

test('proactive compaction at 80 assistant replies preserves downstream admission fields', async () => {
  const f = fixture(), signal = new AbortController().signal
  const handler = f.handlers.get('agent/pre-step')
  const decision = { kind: 'enter', messages: [user('new')], startsRequestSeries: true }
  assert.equal(await handler({ agent: agent(history(80)), modelSelection: { provider: 'minis' }, signal }, async () => decision), decision)
  assert.equal(f.count, 1)
  await handler({ agent: agent(history(79)), modelSelection: { provider: 'minis' }, signal }, async () => decision)
  await handler({ agent: agent(history(100)), modelSelection: { provider: 'other' }, signal }, async () => decision)
  await handler({ agent: agent(), modelSelection: { provider: 'minis' }, signal }, async () => ({ kind: 'reject' }))
  assert.equal(f.count, 1)
})

test('specific cap retries once only after durable progress; other errors delegate', async () => {
  const f = fixture(a => { a.session.surface.replaceGeneration++; return {} })
  const a = agent(), handler = f.handlers.get('agent/request-error')
  let delegated = 0
  const next = async () => { delegated++; return undefined }
  assert.deepEqual(await handler(payload(a), next), { kind: 'retry' })
  assert.equal(await handler(payload(a), next), undefined)
  assert.equal(f.count, 1)
  await handler({ ...payload(a), step: 3, failure: { message: 'unknown: Unable to forward upstream stream' } }, next)
  await handler({ ...payload(a), step: 3, provider: 'other' }, next)
  assert.equal(f.count, 1)
  assert.equal(delegated, 3)
})

test('summary failure or no durable reduction preserves original failure without retry', async () => {
  for (const impl of [() => null, () => { throw new Error('summary failed') }]) {
    const f = fixture(impl)
    let delegated = false
    assert.equal(await f.handlers.get('agent/request-error')(payload(agent()), async () => { delegated = true }), undefined)
    assert.equal(delegated, true)
  }
})

test('already cancelled requests never start compaction', async () => {
  const f = fixture(), controller = new AbortController()
  controller.abort()
  await f.handlers.get('agent/request-error')(payload(agent(), controller.signal), async () => undefined)
  assert.equal(f.count, 0)
})

test('cancellation during compaction prevents retry even after progress', async () => {
  const controller = new AbortController()
  const f = fixture(a => { a.session.surface.replaceGeneration++; controller.abort(); return {} })
  const out = await f.handlers.get('agent/request-error')(payload(agent(), controller.signal), async () => undefined)
  assert.equal(out, undefined)
})

test('simulated 100-turn failure summarizes and retries with original session identity', async () => {
  const original = history(100)
  const originalBytes = JSON.stringify(original)
  const a = agent(original)
  const request = () => ({ provider: 'minis', model: 'm', sessionId: 'persistent-local-id', messages: a.session.deriveMessages() })
  let f
  f = fixture(async current => {
    const summary = await drain(f.ctx.llm.stream({ ...request(), purpose: 'compaction', messages: [...current.session.deriveMessages(), user('SUMMARY')] }))
    assert.equal(summary.at(-1).reason.kind, 'stop')
    const checkpoint = [original[0], user('checkpoint of original goal and answers 0 through 99'), original.at(-1)]
    current.session.deriveMessages = () => checkpoint
    current.session.surface.replaceGeneration++
    return { summary: checkpoint[1] }
  })
  const failed = await drain(f.ctx.llm.stream(request()))
  assert.equal(failed.at(-1).reason.failure, cap)
  const originalId = f.requests[0].sessionId
  assert.deepEqual(await f.handlers.get('agent/request-error')(payload(a), async () => undefined), { kind: 'retry' })
  const retried = await drain(f.ctx.llm.stream(request()))
  assert.equal(retried.at(-1).reason.kind, 'stop')
  assert.equal(f.requests.at(-1).sessionId, originalId)
  assert.equal(JSON.stringify(original), originalBytes)
  assert.equal(f.count, 1)
})

test('unloading aborts and drains active recovery', async () => {
  let entered
  const ready = new Promise(resolve => { entered = resolve })
  const f = fixture(async (_agent, _trigger, signal) => {
    entered()
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const recovery = f.handlers.get('agent/request-error')(payload(agent()), async () => undefined)
  await ready
  await Promise.all(f.cleanups.map(cleanup => cleanup()))
  assert.equal(await recovery, undefined)
})
