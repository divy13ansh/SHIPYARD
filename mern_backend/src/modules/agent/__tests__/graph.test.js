// Tests for the harness graph's control flow: propose → interrupt → resume → apply.
//
// No model key, no MCP server, no database. A scripted model stands in for the
// LLM and a recording function stands in for the op executor, which is exactly
// enough to prove the three things that are easy to get wrong:
//
//   1. a proposal pauses the run instead of executing it
//   2. approving executes the ops exactly once
//   3. declining executes nothing
//
// Run: node --test src/modules/agent/__tests__/graph.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

// env.js validates at import, so satisfy it before anything reads it.
process.env.DATABASE_URL ??= 'postgres://user:pass@localhost:5432/test';
process.env.FRONTEND_URL ??= 'http://localhost:5173';
process.env.GITHUB_CLIENT_ID ??= 'test';
process.env.GITHUB_CLIENT_SECRET ??= 'test';
process.env.GITHUB_CALLBACK_URL ??= 'http://localhost:3001/api/v1/auth/github/callback';
process.env.JWT_SECRET ??= '0123456789012345678901234567890123456789';
process.env.TOKEN_ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const { AIMessage, HumanMessage } = await import('@langchain/core/messages');
const { Command, MemorySaver } = await import('@langchain/langgraph');
const { makeGraphWith } = await import('../graph.js');
const { makeProposePlanTool } = await import('../tools.js');
const { forwardChunk } = await import('../stream.js');
const { tool } = await import('@langchain/core/tools');
const { z } = await import('zod');

const OPS = [
  { op: 'add_node', name: 'db', serviceType: 'database', target: 'neon' },
  { op: 'add_node', name: 'web', serviceType: 'frontend', target: 'vercel' },
  { op: 'add_edge', from: 'db', to: 'web', varName: 'DATABASE_URL' },
];

/** A model that proposes once, then answers in prose. */
function scriptedModel() {
  let turn = 0;
  return {
    async invoke() {
      turn += 1;
      if (turn === 1) {
        return new AIMessage({
          content: '',
          tool_calls: [{ name: 'propose_plan', args: { summary: 'Add a database and wire it', ops: OPS }, id: 'call_1' }],
        });
      }
      return new AIMessage('Applied. Your frontend now reads DATABASE_URL.');
    },
  };
}

// Same modes the production run uses: [mode, payload] tuples from 'updates'
// (node transitions, __interrupt__) and 'messages' (token deltas).
const CONFIG = {
  configurable: { thread_id: 'thr_test', userId: 'usr_test' },
  recursionLimit: 30,
  streamMode: ['updates', 'messages'],
};

/** Collect a whole run so the assertions can look at the transcript. */
async function drain(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

const interrupts = (chunks) =>
  chunks.filter(([mode, p]) => mode === 'updates' && p?.__interrupt__).map(([, p]) => p.__interrupt__[0].value);

test('a proposal pauses for approval and does not apply anything', async () => {
  const calls = [];
  const graph = makeGraphWith({
    tools: [makeProposePlanTool()],
    llm: scriptedModel(),
    executor: async (args) => { calls.push(args); return []; },
  }).compile({ checkpointer: new MemorySaver() });

  const chunks = await drain(await graph.stream({ messages: [new HumanMessage('add a postgres and wire my frontend')], projectId: 'prj_test' }, CONFIG));

  assert.equal(calls.length, 0, 'executor must not run before approval');
  const pending = interrupts(chunks);
  assert.equal(pending.length, 1, 'exactly one interrupt');
  assert.equal(pending[0].type, 'plan_approval');
  assert.equal(pending[0].ops.length, 3);
  assert.match(pending[0].lines.join('\n'), /Create database node “db”/);
  assert.match(pending[0].lines.join('\n'), /Wire db → web as DATABASE_URL/);
});

test('approving applies the approved ops exactly once', async () => {
  const calls = [];
  const graph = makeGraphWith({
    tools: [makeProposePlanTool()],
    llm: scriptedModel(),
    executor: async (args) => {
      calls.push(args);
      return args.ops.map((o) => ({ op: o.op, ok: true, detail: 'ok' }));
    },
  }).compile({ checkpointer: new MemorySaver() });

  const config = { ...CONFIG, configurable: { ...CONFIG.configurable, thread_id: 'thr_approve' } };
  await drain(await graph.stream({ messages: [new HumanMessage('wire it up')], projectId: 'prj_test' }, config));

  await drain(await graph.stream(new Command({ resume: { approved: true } }), config));

  assert.equal(calls.length, 1, 'apply must run once, not once per resume');
  assert.deepEqual(calls[0].ops.map((o) => o.op), ['add_node', 'add_node', 'add_edge']);
  assert.equal(calls[0].projectId, 'prj_test', 'projectId must reach apply from graph state');
});

test('declining applies nothing', async () => {
  const calls = [];
  const graph = makeGraphWith({
    tools: [makeProposePlanTool()],
    llm: scriptedModel(),
    executor: async (args) => { calls.push(args); return []; },
  }).compile({ checkpointer: new MemorySaver() });

  const config = { ...CONFIG, configurable: { ...CONFIG.configurable, thread_id: 'thr_decline' } };
  await drain(await graph.stream({ messages: [new HumanMessage('wire it up')], projectId: 'prj_test' }, config));
  const chunks = await drain(await graph.stream(new Command({ resume: { approved: false, note: 'not yet' } }), config));

  assert.equal(calls.length, 0, 'nothing may be applied after a decline');
  assert.equal(interrupts(chunks).length, 0, 'the run continues rather than pausing again');
});

test('approval produces one factual outcome and later reads do not revive the plan', async () => {
  let calls = 0;
  const saver = new MemorySaver();
  const graph = makeGraphWith({
    tools: [
      makeProposePlanTool(),
      tool(async () => 'current services', { name: 'list_services', schema: z.object({}) }),
    ],
    llm: {
      async invoke() {
        calls++;
        if (calls === 1) return new AIMessage({
          content: '',
          tool_calls: [{ name: 'propose_plan', args: { summary: 'Deploy API', ops: [{ op: 'deploy', service: 'api' }] }, id: 'plan_1' }],
        });
        if (calls === 2) return new AIMessage({
          content: '',
          tool_calls: [{ name: 'list_services', args: {}, id: 'read_1' }],
        });
        return new AIMessage('I checked your services.');
      },
    },
  }).compile({ checkpointer: saver });
  const executorGraph = makeGraphWith({
    tools: [],
    llm: { invoke: async () => assert.fail('approval has no active model') },
    executor: async ({ onDeploymentStatus }) => {
      onDeploymentStatus({ type: 'deployment_status', name: 'api', deploymentId: 'dep_1', status: 'building' });
      return [{ op: 'deploy', ok: false, detail: 'API build failed: Django was missing.' }];
    },
  }).compile({ checkpointer: saver });
  const config = { ...CONFIG, streamMode: ['updates', 'messages', 'custom'] };
  const proposal = await drain(await graph.stream({ messages: [new HumanMessage('deploy api')], projectId: 'prj_test' }, config));
  const interrupt = proposal.find(([mode, p]) => mode === 'updates' && p?.__interrupt__)?.[1].__interrupt__[0];
  assert.ok(interrupt.id);

  const outcome = await drain(await executorGraph.stream(new Command({ resume: { [interrupt.id]: { approved: true } } }), config));
  assert.equal(calls, 1, 'the approval never re-enters model planning');
  const events = [];
  for (const chunk of outcome) forwardChunk((event, data) => events.push({ event, data }), chunk);
  assert.deepEqual(events.filter((event) => event.event === 'outcome').map((event) => event.data.text),
    ['Failed — API build failed: Django was missing.']);
  assert.ok(events.some((event) => event.event === 'deployment' && event.data.status === 'building'));

  const followup = await drain(await graph.stream({ messages: [new HumanMessage('list services')], projectId: 'prj_test' }, config));
  assert.equal(calls, 3);
  assert.deepEqual(interrupts(followup), []);
});

test('project-only setup from a deployment request leads to a separate scoped approval', async () => {
  const applied = [];
  const scopes = [];
  const setup = { op: 'create_project', name: 'Mime_ai', githubUrl: 'https://github.com/example/Mime_ai' };
  const service = { op: 'add_node', name: 'web', serviceType: 'backend', target: 'render' };
  const deploy = { op: 'deploy', service: 'web' };
  const proposal = (id, ops) => new AIMessage({
    content: '', tool_calls: [{ name: 'propose_plan', args: { summary: id, ops }, id }],
  });
  let reasoned = 0;
  const graph = makeGraphWith({
    toolsForProject: async (scope) => {
      scopes.push(scope);
      return [makeProposePlanTool()];
    },
    llm: {
      async invoke(messages) {
        reasoned++;
        if (reasoned === 1) return proposal('setup', [setup]);
        assert.match(messages[0].content, /CONTINUE THE DEPLOYMENT/);
        assert.match(messages[0].content, /prj_mime/);
        if (reasoned === 2) return proposal('repeat', [setup]);
        assert.match(messages.at(-1).content, /Setup already ran/);
        return proposal('deploy', [service, deploy]);
      },
    },
    executor: async ({ ops, projectId, onProjectCreated }) => {
      applied.push({ ops, projectId });
      if (ops[0].op === 'create_project') await onProjectCreated('prj_mime');
      return ops.map(({ op }) => ({ op, ok: true, detail: `${op} applied` }));
    },
  }).compile({ checkpointer: new MemorySaver() });
  const config = { ...CONFIG, configurable: { ...CONFIG.configurable, thread_id: 'thr_continue' } };
  const first = await drain(await graph.stream({
    messages: [new HumanMessage('https://github.com/example/Mime_ai I want you to deploy this')],
    projectId: null,
  }, config));
  assert.deepEqual(interrupts(first).map(({ ops }) => ops), [[setup]]);
  assert.deepEqual(applied, []);

  const second = await drain(await graph.stream(new Command({ resume: { approved: true } }), config));
  assert.deepEqual(applied, [{ ops: [setup], projectId: null }]);
  assert.deepEqual(interrupts(second).map(({ ops }) => ops), [[service, deploy]]);
  assert.ok(scopes.includes('prj_mime'));

  const events = [];
  const state = { announced: new Set() };
  for (const chunk of second) forwardChunk((event) => events.push(event), chunk, state);
  assert.ok(events.indexOf('outcome') >= 0);
  assert.ok(events.indexOf('outcome') < events.indexOf('interrupt'));

  const done = await drain(await graph.stream(new Command({ resume: { approved: true } }), config));
  assert.deepEqual(applied[1], { ops: [service, deploy], projectId: 'prj_mime' });
  assert.deepEqual(interrupts(done), []);
  assert.equal(reasoned, 3);
});

test('a project-only request stops after setup', async () => {
  let calls = 0;
  const graph = makeGraphWith({
    tools: [makeProposePlanTool()],
    llm: {
      async invoke() {
        calls++;
        return new AIMessage({
          content: '',
          tool_calls: [{
            name: 'propose_plan', id: 'setup_only',
            args: { summary: 'Create only', ops: [{ op: 'create_project', name: 'shop', githubUrl: 'example/shop' }] },
          }],
        });
      },
    },
    executor: async ({ onProjectCreated }) => {
      await onProjectCreated('prj_shop');
      return [{ op: 'create_project', ok: true, detail: 'Project created' }];
    },
  }).compile({ checkpointer: new MemorySaver() });
  await drain(await graph.stream({
    messages: [new HumanMessage('Create a project for https://github.com/example/shop_deployment')],
    projectId: null,
  }, CONFIG));
  const outcome = await drain(await graph.stream(new Command({ resume: { approved: true } }), CONFIG));
  assert.equal(calls, 1);
  assert.deepEqual(interrupts(outcome), []);
});

test('an unverified deployment returns to chat without an approval card', async () => {
  let calls = 0;
  const graph = makeGraphWith({
    tools: [makeProposePlanTool()],
    llm: {
      async invoke(messages) {
        if (++calls === 1) return new AIMessage({
          content: '',
          tool_calls: [{
            name: 'propose_plan', id: 'unknown_drf',
            args: { summary: 'I cannot inspect the canvas', ops: [{ op: 'deploy', service: 'DRF', branch: 'master' }] },
          }],
        });
        assert.match(messages.at(-1).content, /No service named DRF/);
        return new AIMessage('I found Django API. Which service did you mean?');
      },
    },
    verifyPlan: async () => ({ ops: [], errors: ['No service named DRF. Available services are Django API.'] }),
    executor: async () => assert.fail('an unverified plan must never execute'),
  }).compile({ checkpointer: new MemorySaver() });
  const chunks = await drain(await graph.stream({
    messages: [new HumanMessage('I believe there was a DRF service as well')], projectId: 'prj_mime',
  }, CONFIG));
  assert.deepEqual(interrupts(chunks), []);
  assert.equal(calls, 2);
});

test('approval records the decision but makes no changes if a verified branch disappears', async () => {
  let branchExists = true;
  const graph = makeGraphWith({
    tools: [makeProposePlanTool()],
    llm: {
      async invoke() {
        return new AIMessage({
          content: '',
          tool_calls: [{
            name: 'propose_plan', id: 'gone_branch',
            args: { summary: 'Deploy Django API', ops: [{ op: 'deploy', service: 'Django API', branch: 'main' }] },
          }],
        });
      },
    },
    verifyPlan: async ({ ops }) => branchExists
      ? { ops, errors: [] }
      : { ops: [], errors: ['Could not verify branch “main”.'] },
    executor: async () => assert.fail('a stale plan must not execute'),
  }).compile({ checkpointer: new MemorySaver() });
  await drain(await graph.stream({
    messages: [new HumanMessage('Deploy Django API')], projectId: 'prj_mime',
  }, CONFIG));
  branchExists = false;
  const chunks = await drain(await graph.stream(new Command({ resume: { approved: true } }), CONFIG));
  const events = [];
  for (const chunk of chunks) forwardChunk((event, data) => events.push({ event, data }), chunk);
  assert.ok(events.some(({ event, data }) => event === 'history' && data.text === 'Accepted the plan.'));
  assert.ok(events.some(({ event, data }) => event === 'outcome' && data.text.includes('Could not verify branch “main”')));
});

for (const approved of [true, false]) {
  test(`the reviewed plan and ${approved ? 'acceptance' : 'decline'} survive reopening the thread`, async () => {
    const saver = new MemorySaver();
    const graph = makeGraphWith({
      tools: [makeProposePlanTool()],
      llm: {
        async invoke() {
          return new AIMessage({
            content: '',
            tool_calls: [{
              name: 'propose_plan', id: 'review_drf',
              args: { summary: 'Deploy Django API', ops: [{ op: 'deploy', service: 'Django API', branch: 'main' }] },
            }],
          });
        },
      },
      executor: async () => [{ op: 'deploy', ok: true, detail: 'Deployment started.' }],
    }).compile({ checkpointer: saver });
    await drain(await graph.stream({
      messages: [new HumanMessage('Deploy Django API')], projectId: 'prj_mime',
    }, CONFIG));
    const chunks = await drain(await graph.stream(new Command({ resume: { approved, note: 'Use this branch' } }), CONFIG));
    const history = [];
    for (const chunk of chunks) {
      forwardChunk((event, data) => { if (event === 'history') history.push(data); }, chunk);
    }
    assert.deepEqual(history, [
      { role: 'agent', text: 'Proposed plan · Deploy Django API\n• Deploy Django API from main' },
      { role: 'you', text: `${approved ? 'Accepted' : 'Declined'} the plan.\nUse this branch` },
    ]);
    const reopened = await makeGraphWith({}).compile({ checkpointer: saver }).getState(CONFIG);
    assert.deepEqual(reopened.values.messages
      .filter((message) => message.additional_kwargs?.shipyardHistory)
      .map((message) => message.content), history.map(({ text }) => text));
  });
}

test('an invalid op is rejected before it can reach the approval gate', async () => {
  let turn = 0;
  const badModel = {
    async invoke() {
      turn += 1;
      if (turn === 1) {
        return new AIMessage({
          content: '',
          tool_calls: [{ name: 'propose_plan', args: { summary: 'oops', ops: [{ op: 'drop_everything' }] }, id: 'call_bad' }],
        });
      }
      return new AIMessage('Sorry — here is a corrected plan.');
    },
  };

  const graph = makeGraphWith({
    tools: [makeProposePlanTool()],
    llm: badModel,
    executor: async () => [],
  }).compile({ checkpointer: new MemorySaver() });

  const config = { ...CONFIG, configurable: { ...CONFIG.configurable, thread_id: 'thr_bad' } };
  const chunks = await drain(await graph.stream({ messages: [new HumanMessage('do something odd')], projectId: 'prj_test' }, config));

  assert.equal(interrupts(chunks).length, 0, 'a malformed plan never reaches the approval gate');

  // Two layers reject it: the tool's op enum refuses the call at the boundary and
  // hands the model a specific error, and validateOps() would catch anything that
  // slipped past. Either way the model is told what was wrong, in words it can act on.
  const toolMessages = chunks
    .filter(([mode]) => mode === 'updates')
    .flatMap(([, p]) => Object.values(p ?? {}))
    .flatMap((u) => (Array.isArray(u?.messages) ? u.messages : []))
    .filter((m) => m?.getType?.() === 'tool')
    .map((m) => String(m.content));
  assert.ok(
    toolMessages.some((c) => /Invalid enum value/.test(c) && /drop_everything/.test(c)),
    'the model receives the reason its plan was rejected',
  );
});
