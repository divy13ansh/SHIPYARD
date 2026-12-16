// Tests for the SSE mapping.
//
// The failure this guards against is invisible in a browser: a stream that opens,
// runs to completion, and renders no text because the model's output arrived as
// content blocks (Responses API) rather than a string (chat completions).
//
// Run: node --test src/modules/agent/__tests__/stream.test.js
import test from 'node:test'
import assert from 'node:assert/strict'

const { forwardChunk, textOf } = await import('../stream.js')

/** A message stub shaped like a real LangChain message: getType() decides who it is. */
const ai = (content, extra = {}) => ({ getType: () => 'ai', content, ...extra })

/** Collect what would have been written to the SSE stream. */
function collect(chunk) {
  const events = []
  forwardChunk((event, data) => events.push({ event, data }), chunk)
  return events
}

test('chat completions: string content becomes one token event', () => {
  const events = collect(['messages', [ai('hello world')]])
  assert.deepEqual(events, [{ event: 'token', data: { text: 'hello world' } }])
})

test('responses api: content blocks become token events', () => {
  // Shape observed from Azure /openai/v1/responses via LangChain 1.x.
  const events = collect(['messages', [ai([
    { type: 'text', text: 'hello', index: 0 },
    { type: 'text', text: ' world', index: 0 },
  ])]])
  assert.deepEqual(events, [{ event: 'token', data: { text: 'hello world' } }])
})

test('empty and non-text blocks produce no event', () => {
  assert.deepEqual(collect(['messages', [ai([])]]), [])
  assert.deepEqual(collect(['messages', [ai([{ type: 'text', text: '' }])]]), [])
  assert.deepEqual(collect(['messages', [ai([{ type: 'reasoning', summary: 'x' }])]]), [])
  assert.deepEqual(collect(['messages', [undefined]]), [])
})

test('textOf prefers the string, then blocks, then the flattened getter', () => {
  assert.equal(textOf({ content: 'a' }), 'a')
  assert.equal(textOf({ content: [{ type: 'text', text: 'b' }] }), 'b')
  assert.equal(textOf({ content: [], text: 'c' }), 'c')
  assert.equal(textOf({}), '')
  assert.equal(textOf(null), '')
})

test('tool calls surface as tool events, before any text', () => {
  const events = collect(['messages', [ai('calling', {
    tool_call_chunks: [{ name: 'shipyard_list_projects' }, { name: undefined }],
  })]])
  assert.deepEqual(events, [
    { event: 'token', data: { text: 'calling' } },
    { event: 'tool', data: { name: 'shipyard_list_projects', status: 'called' } },
  ])
})

test('an interrupt becomes an interrupt event carrying the plan', () => {
  const plan = { type: 'plan_approval', summary: 's', lines: ['Create node'], ops: [], needsAttention: false }
  const events = collect(['updates', { __interrupt__: [{ id: 'i1', value: plan }] }])
  assert.deepEqual(events, [{ event: 'interrupt', data: { ...plan, id: 'i1' } }])
})

test('node updates become node events', () => {
  const events = collect(['updates', { agent: { messages: [] } }])
  assert.deepEqual(events, [{ event: 'node', data: { name: 'agent' } }])
})

/** A message stub that answers getType() like the real LangChain classes. */
const msg = (type, content) => ({ getType: () => type, content, text: typeof content === 'string' ? content : '' })

test('system and tool messages never reach the browser', () => {
  // These were leaking: the operator's own instructions appeared in the chat as
  // if the model had written them.
  assert.deepEqual(collect(['messages', [msg('system', 'Summarise this for the user in one short paragraph.')]]), [])
  assert.deepEqual(collect(['messages', [msg('tool', '{"results":[]}')]]), [])
  assert.deepEqual(collect(['messages', [msg('human', 'hi')]]), [])
  // ...while the assistant's own text still does.
  assert.deepEqual(collect(['messages', [msg('ai', 'hello')]]), [{ event: 'token', data: { text: 'hello' } }])
})

test('a tool is announced once per turn, not once per streamed chunk', () => {
  const state = { announced: new Set() }
  const events = []
  const send = (event, data) => events.push({ event, data })
  // The model streams a tool call as: name, then arguments, then more arguments.
  forwardChunk(send, ['messages', [{ getType: () => 'ai', content: '', tool_call_chunks: [{ name: 'propose_plan' }] }]], state)
  forwardChunk(send, ['messages', [{ getType: () => 'ai', content: '', tool_call_chunks: [{ name: 'propose_plan', args: '{"ops"' }] }]], state)
  forwardChunk(send, ['messages', [{ getType: () => 'ai', content: '', tool_call_chunks: [{ name: 'propose_plan', args: '[]}' }] }]], state)

  assert.deepEqual(events, [{ event: 'tool', data: { name: 'propose_plan', status: 'called' } }])
})

test('malformed chunks are ignored rather than thrown', () => {
  assert.deepEqual(collect('not-an-array'), [])
  assert.deepEqual(collect(null), [])
  assert.deepEqual(collect(['unknown', { x: 1 }]), [])
})
