// Translating a LangGraph chunk into an SSE event.
//
// Extracted from the router so it can be tested without an HTTP response. The two
// Azure APIs put model text in different places — a string under
// /chat/completions, an array of text blocks under /responses — and getting that
// wrong produces a stream that connects, completes, and shows the user nothing.
//
// The vocabulary is fixed and small:
//   token      {text}                     model output delta
//   node       {name}                     a graph node ran
//   tool       {name, status}             a tool was called
//   interrupt  {summary, lines, ops, …}   a plan awaiting approval

/** Text from a message chunk, whether `content` is a string or content blocks. */
export function textOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const joined = content.map((block) => (block?.type === 'text' ? block.text ?? '' : '')).join('');
    // An empty block list (reasoning-only or a placeholder chunk) must fall
    // through: the flattened getter below may still carry the text.
    if (joined) return joined;
  }
  // LangChain 1.x also exposes a getter that flattens both shapes.
  return typeof message?.text === 'string' ? message.text : '';
}

/**
 * Turn one `[mode, payload]` chunk into zero or more SSE events.
 *
 * `messages` carries token deltas; `updates` carries node transitions and the
 * `__interrupt__` chunk. Anything unrecognised is ignored rather than forwarded —
 * an SSE stream is a contract with the client, not a firehose of internals.
 *
 * Two filters matter, and both were missing at first:
 *
 *   1. only `ai` messages are forwarded. `streamMode: 'messages'` also emits the
 *      system and tool messages the graph produces, which meant the operator's
 *      own instructions ("Summarise this for the user in one short paragraph")
 *      were rendered in the user's chat as if the model had said them.
 *   2. each tool is announced once per turn. The model streams a tool call as
 *      several chunks (name first, arguments after), so announcing per chunk
 *      printed "· propose_plan" twice.
 *
 * `state` is per stream: `{ announced: Set<string> }`.
 */
export function forwardChunk(send, chunk, state = { announced: new Set() }) {
  if (!Array.isArray(chunk)) return;
  const [mode, payload] = chunk;

  if (mode === 'custom' && payload?.type === 'deployment_status') {
    send('deployment', payload);
    return;
  }

  if (mode === 'messages') {
    const message = payload?.[0];
    if (!message) return;

    const type = message.getType?.() ?? message._getType?.();
    if (type !== 'ai' || message.additional_kwargs?.shipyardOutcome || message.additional_kwargs?.shipyardHistory) return;

    const text = textOf(message);
    if (text) send('token', { text });

    for (const call of message.tool_call_chunks ?? []) {
      if (!call?.name) continue;
      // A repeated name in the same turn is the same call, announced again.
      if (state.announced.has(call.name)) continue;
      state.announced.add(call.name);
      send('tool', { name: call.name, status: 'called' });
    }
    return;
  }

  if (mode === 'updates' && payload && typeof payload === 'object') {
    const sendInterrupt = (interrupt) => {
      if (!interrupt) return;
      if (state.interrupted) return;
      state.interrupted = true;
      send('interrupt', interrupt.value ? { ...interrupt.value, id: interrupt.id } : interrupt);
    };
    for (const [node, update] of Object.entries(payload)) {
      if (node === '__interrupt__') {
        sendInterrupt(Array.isArray(update) ? update[0] : update);
        continue;
      }
      send('node', { name: node });
      for (const message of update?.messages ?? []) {
        if (message.additional_kwargs?.shipyardHistory) {
          send('history', {
            role: (message.getType?.() ?? message._getType?.()) === 'human' ? 'you' : 'agent',
            text: textOf(message),
          });
        }
        if (message.additional_kwargs?.shipyardOutcome) send('outcome', { text: textOf(message) });
      }
      if (update && typeof update === 'object' && Array.isArray(update.__interrupt__)) {
        sendInterrupt(update.__interrupt__[0]);
      }
    }
  }
}
