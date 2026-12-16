// The harness graph.
//
//   agent → tools → extractPlan → review (interrupt) → apply or reject
//                  ↳ read result → agent
//
// Two properties matter more than the shape:
//
//   1. Nothing mutates before `apply`. `review` interrupts, and LangGraph re-runs
//      a node from its first line when it resumes — so `review` must stay free of
//      side effects. It only describes the plan and reads the decision back.
//   2. The Postgres checkpointer preserves pending approvals and the conversation.
import { AIMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { AzureChatOpenAI, ChatOpenAI } from '@langchain/openai';
import {
  Annotation, Command, END, START, StateGraph, interrupt, messagesStateReducer,
} from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { env } from '../../config/env.js';
import { buildTools } from './tools.js';
import { applyOps, describeOps, OP_KINDS, opsNeedAttention, orderOps, validateOps } from './ops.js';
import { systemPrompt } from './prompt.js';
import { verifyDeploymentPlan } from './planning.js';
import { agentLog, logFailure, since } from './log.js';
import { textOf } from './stream.js';
import { describeAgentError, describeKeyShape, fingerprint, looksLikeResourceKey } from './errors.js';

const AgentState = Annotation.Root({
  // Standard LangGraph chat state; the reducer appends rather than replaces.
  messages: Annotation({ reducer: messagesStateReducer, default: () => [] }),
  projectId: Annotation(),
  // Proposed ops, waiting for a decision.
  plan: Annotation(),
  // Set by the resume payload.
  decision: Annotation(),
  // What actually happened, after approval.
  results: Annotation(),
  deploymentContinuation: Annotation(),
  setupNodes: Annotation(),
});

function isUserRequest(message) {
  return message.getType?.() === 'human' && !message.additional_kwargs?.shipyardHistory;
}

function requestedDeployment(messages) {
  const request = messages.findLast(isUserRequest);
  const text = textOf(request).replace(/https?:\/\/\S+/g, ' ');
  return /\b(?:re)?deploy\b|\b(?:ship|host|publish)\b|\b(?:go|get(?: it| this)?|make (?:it|this)|take (?:it|this)) live\b/i.test(text)
    && !/\b(?:do not|don['’]t|never)\s+(?:\w+\s+)?(?:re)?deploy\b/i.test(text);
}

/* -------------------------------------------------------------- checkpointer */

let saverPromise = null;

/**
 * One PostgresSaver for the process.
 *
 * `setup()` is idempotent and creates its own tables (checkpoints,
 * checkpoint_writes, checkpoint_blobs) — it is not part of schema.sql on
 * purpose, since those tables belong to LangGraph's versioning, not ours.
 */
function getSaver() {
  saverPromise ??= (async () => {
    const saver = PostgresSaver.fromConnString(env.DATABASE_URL);
    await saver.setup();
    return saver;
  })();
  return saverPromise;
}

/* --------------------------------------------------------------------- nodes */

/**
 * Which of Azure's two request shapes the configured endpoint implies.
 *
 * `https://<res>.openai.azure.com`            → classic: the deployment is a path
 *                                               segment and api-version is required.
 * `https://<res>.openai.azure.com/openai/v1`  → the OpenAI-compatible v1 surface:
 *                                               the deployment goes in the body as
 *                                               `model`, and there is no api-version.
 *
 * Getting this wrong is silent and confusing: feeding a v1 URL to the classic
 * client produces `/openai/v1/openai/deployments/...`, which Azure answers with
 * `404 Resource not found`.
 */
export function endpointShape(endpoint) {
  return /\/openai\/v1\/?$/.test(String(endpoint ?? '').trim()) ? 'v1' : 'classic';
}

function modelFor(tools) {
  const endpoint = String(env.AZURE_OPENAI_ENDPOINT ?? '').replace(/\/+$/, '');
  const key = env.AZURE_OPENAI_API_KEY;

  // `reasoning_effort` must go through modelKwargs: as a constructor field this
  // client accepts it and silently drops it (verified by intercepting the
  // request), which would leave the gateway's own value in place and reproduce
  // the very 400 we are trying to fix.
  const effortValue = env.AZURE_OPENAI_REASONING_EFFORT;
  // Same setting, two spellings: chat completions take `reasoning_effort`, the
  // Responses API takes `reasoning.effort` and returns
  // "Unsupported parameter: 'reasoning_effort' … moved to 'reasoning.effort'".
  const chatEffort = effortValue ? { modelKwargs: { reasoning_effort: effortValue } } : {};
  const responsesEffort = effortValue ? { modelKwargs: { reasoning: { effort: effortValue } } } : {};

  // `temperature` is NOT sent unless asked for.
  //
  // Reasoning deployments reject it outright:
  //   400 Unsupported parameter: 'temperature' is not supported with this model.
  //
  // It used to be hardcoded to 0 here for determinism, which is right for a
  // gpt-4o-style deployment and fatal for a reasoning one. Leaving the field off
  // the constructor is what suppresses it: both client paths pass
  // `temperature: this.temperature` straight through, the class field has no
  // default, and `JSON.stringify` drops an undefined value — so the key never
  // reaches the wire. (Verified by intercepting the request on both the
  // /chat/completions and /responses paths.)
  //
  // Set AZURE_OPENAI_TEMPERATURE to put it back on a deployment that supports it.
  const temperature = env.AZURE_OPENAI_TEMPERATURE === undefined
    ? {}
    : { temperature: env.AZURE_OPENAI_TEMPERATURE };

  // The Responses API lives on the v1 surface, so it is reachable even when the
  // configured endpoint is the classic resource URL — derive the base URL rather
  // than requiring the operator to change AZURE_OPENAI_ENDPOINT.
  const wantsResponses = env.AZURE_OPENAI_USE_RESPONSES_API === 'true';
  const v1Base = endpoint.endsWith('/openai/v1') ? endpoint : `${endpoint}/openai/v1`;

  // One client shape for Responses mode, whichever endpoint was configured:
  // ChatOpenAI is the client that speaks /responses, and AzureChatOpenAI does not
  // expose that switch at all.
  if (wantsResponses) {
    agentLog.info('model.ready', {
      mode: 'responses',
      endpoint,
      baseURL: v1Base,
      model: env.AZURE_OPENAI_DEPLOYMENT,
      keyFingerprint: fingerprint(key),
      keyShape: describeKeyShape(key),
      reasoningEffort: env.AZURE_OPENAI_REASONING_EFFORT ?? '(unset)',
      temperature: env.AZURE_OPENAI_TEMPERATURE ?? '(not sent)',
    });
    return new ChatOpenAI({
      model: env.AZURE_OPENAI_DEPLOYMENT,
      apiKey: key,
      configuration: {
        baseURL: v1Base,
        ...(key ? { defaultHeaders: { 'api-key': key } } : {}),
      },
      ...temperature,
      useResponsesApi: true,
      ...responsesEffort,
    }).bindTools(tools);
  }

  if (endpointShape(endpoint) === 'v1') {
    // Azure's v1 surface is OpenAI-shaped: `model` is the deployment name and the
    // key travels as a bearer token. `api-key` is sent as well because some
    // gateway front-ends (APIM-style) only accept that header.
    agentLog.info('model.ready', {
      mode: 'v1',
      endpoint,
      model: env.AZURE_OPENAI_DEPLOYMENT,
      keyFingerprint: fingerprint(key),
      keyShape: describeKeyShape(key),
      reasoningEffort: env.AZURE_OPENAI_REASONING_EFFORT ?? '(unset)',
      temperature: env.AZURE_OPENAI_TEMPERATURE ?? '(not sent)',
      api: env.AZURE_OPENAI_USE_RESPONSES_API === 'true' ? 'responses' : 'chat',
    });
    return new ChatOpenAI({
      model: env.AZURE_OPENAI_DEPLOYMENT,
      apiKey: key,
      configuration: {
        baseURL: endpoint,
        ...(key ? { defaultHeaders: { 'api-key': key } } : {}),
      },
      ...temperature,
      ...chatEffort,
    }).bindTools(tools);
  }

  agentLog.info('model.ready', {
    mode: 'classic',
    endpoint,
    deployment: env.AZURE_OPENAI_DEPLOYMENT,
    apiVersion: env.AZURE_OPENAI_API_VERSION,
    keyFingerprint: fingerprint(key),
    keyShape: describeKeyShape(key),
    reasoningEffort: env.AZURE_OPENAI_REASONING_EFFORT ?? '(unset)',
    temperature: env.AZURE_OPENAI_TEMPERATURE ?? '(not sent)',
    api: 'chat',
  });
  return new AzureChatOpenAI({
    azureOpenAIEndpoint: endpoint,
    // Azure has no `model` field: the deployment name decides which model
    // answers, and it is per-resource. Renaming the deployment in Azure is a
    // config change here, not a code change.
    azureOpenAIApiDeploymentName: env.AZURE_OPENAI_DEPLOYMENT,
    azureOpenAIApiVersion: env.AZURE_OPENAI_API_VERSION,
    // Key auth when a key is present; otherwise a token provider, so a bearer
    // token (Entra ID / managed identity) works without a stored secret.
    ...(key
      ? { azureOpenAIApiKey: key }
      : { azureADTokenProvider: async () => env.AZURE_OPENAI_AD_TOKEN ?? '' }),
    ...temperature,
  }).bindTools(tools);
}

/**
 * Build the graph. Injectable only for tests: `llm` and `executor` default to the
 * real model and the real op executor, and nothing else in the codebase passes
 * them. That seam is what lets the approval path be tested without a model key,
 * an MCP server or a database.
 */
export function makeGraphWith({
  tools = [], toolsForProject = async () => tools,
  llm: injectedLlm = null, executor = applyOps, onProjectCreated = null,
  verifyPlan = async ({ ops }) => ({ ops, errors: [] }),
}) {
  const models = new Map();

  /** Reason, and either answer or ask for tools. */
  const agent = async (state) => {
    const scope = state.projectId ?? null;
    const activeTools = await toolsForProject(scope);
    // Only propose_plan and detect_commands avoid the MCP dependency: with no MCP
    // read tool the model has no view of the canvas, and the prompt has to say so
    // or it invents service names.
    const readTools = activeTools.filter((t) => t.name !== 'propose_plan' && t.name !== 'detect_commands');
    const requestIndex = state.messages.findLastIndex(isUserRequest);
    const messages = [
      new SystemMessage(systemPrompt(scope, {
        blind: readTools.length === 0,
        continuingDeployment: Boolean(state.deploymentContinuation),
      })),
      ...state.messages.filter((message, index) => index >= requestIndex || !message.additional_kwargs?.shipyardPlanFeedback),
    ];
    if (!models.has(scope)) models.set(scope, injectedLlm ?? modelFor(activeTools));
    const response = await models.get(scope).invoke(messages);
    return { messages: [response] };
  };

  /**
   * Lift a proposal out of the tool result.
   *
   * `propose_plan` is a pure function that echoes validated ops, so the plan is
   * recovered from the message rather than written by the tool — which keeps
   * this node the only place state.plan is set.
   */
  const extractPlan = async (state, config) => {
    let last;
    for (const message of [...state.messages].reverse()) {
      if (message.getType?.() !== 'tool') break;
      if (message.name === 'propose_plan') {
        last = message;
        break;
      }
    }
    if (!last) return { plan: null };

    let parsed;
    try { parsed = JSON.parse(typeof last.content === 'string' ? last.content : JSON.stringify(last.content)); } catch { return { plan: null }; }
    let { ops, errors } = validateOps(parsed?.ops);
    if (state.deploymentContinuation && ops.length) {
      if (ops.some((op) => op.op === 'create_project' || (
        op.op === 'add_node' && state.setupNodes?.includes(op.name.toLowerCase())
      ))) {
        errors.push('Setup already ran. Reuse the project and services created in this request.');
      }
      if (!ops.some((op) => op.op === 'deploy') && (
        state.deploymentContinuation >= 2 || !ops.some((op) => op.op === 'add_node')
      )) {
        errors.push('Propose the remaining deployment, or ask for the specific missing input.');
      }
    }

    if (errors.length === 0 && ops.some((op) => op.op === 'deploy')) {
      ({ ops, errors } = await verifyPlan({ ops, projectId: state.projectId ?? null, userId: config.configurable?.userId }));
    }

    if (errors.length > 0) {
      // Hand the validation errors back to the model instead of the user: it can
      // fix its own plan, and a malformed op is not something to approve.
      return {
        messages: [new SystemMessage({
          content: `Your plan was rejected before approval for these reasons:\n- ${errors.join('\n- ')}\n`
            + `Correct the plan or ask for the missing information. Allowed ops: ${OP_KINDS.join(', ')}.`,
          additional_kwargs: { shipyardPlanFeedback: true },
        })],
        plan: null,
      };
    }
    if (ops.length === 0) return { plan: null };
    // Reorder before showing the diff, so the order the user approves is the
    // order it will run in.
    const ordered = orderOps(ops);
    const deployments = ordered.filter((op) => op.op === 'deploy');
    const summary = deployments.length
      ? `${deployments.length === ordered.length ? 'Deploy' : 'Apply the changes and deploy'} ${[...new Set(deployments.map((op) => op.service))].join(', ')}`
      : parsed.summary ?? 'Plan';
    const plan = { summary, ops: ordered, lines: describeOps(ordered), needsAttention: opsNeedAttention(ordered) };
    agentLog.info('plan.proposed', { ops: ops.length, attention: plan.needsAttention, kinds: ops.map((o) => o.op) });
    return { plan };
  };

  /**
   * Ask the human. Side-effect free by contract: on resume this runs again from
   * the top, and `interrupt()` returns the approval the second time through.
   */
  const review = async (state) => {
    agentLog.info('plan.review', { ops: state.plan?.ops?.length ?? 0 });
    const decision = interrupt({
      type: 'plan_approval',
      summary: state.plan?.summary ?? 'Plan',
      lines: state.plan?.lines ?? [],
      ops: state.plan?.ops ?? [],
      needsAttention: state.plan?.needsAttention ?? false,
    });
    const approved = decision?.approved === true;
    agentLog.info('plan.decided', { approved, note: decision?.note ?? undefined });
    const planText = [`Proposed plan · ${state.plan.summary}`, ...state.plan.lines.map((line) => `• ${line}`)].join('\n');
    const choiceText = (approved ? 'Accepted the plan.' : 'Declined the plan.')
      + (decision?.note ? `\n${decision.note}` : '');
    return {
      decision: { approved, note: decision?.note ?? null },
      messages: [
        new AIMessage({ content: planText, additional_kwargs: { shipyardHistory: true } }),
        new HumanMessage({ content: choiceText, additional_kwargs: { shipyardHistory: true } }),
      ],
    };
  };

  /** The only node that changes anything. Runs once, after approval. */
  const apply = async (state, config) => {
    const startedApply = Date.now();
    const userId = config.configurable?.userId;
    let ops = state.plan.ops;
    if (ops.some((op) => op.op === 'deploy')) {
      const verified = await verifyPlan({ ops, projectId: state.projectId ?? null, userId });
      if (verified.errors.length) {
        const detail = verified.errors.join('\n');
        return {
          results: [{ op: 'preflight', ok: false, detail }],
          plan: null,
          deploymentContinuation: 0,
          setupNodes: [],
          messages: [outcomeMessage(`Deployment verification failed. The plan made no changes.\n${detail}`)],
        };
      }
      ops = verified.ops;
    }
    // A global thread has no project until a plan creates one. Capturing it here
    // does two things: the thread row gets bound (via the callback, so the next
    // turn is scoped without the user repeating themselves), and graph state is
    // updated so the ops *after* create_project in this same plan — and every
    // later turn — target it.
    let createdProjectId = null;
    const results = await executor({
      ops,
      projectId: state.projectId ?? null,
      userId,
      onDeploymentStatus: (status) => config.writer?.(status),
      onProjectCreated: async (id) => {
        createdProjectId = id;
        // Best-effort: the project exists either way, and failing the apply over
        // a bookkeeping UPDATE would be worse than an unbound thread.
        try { await onProjectCreated?.(id); } catch (err) {
          agentLog.warn('thread.bind-failed', { project: id, error: String(err?.message ?? err).slice(0, 120) });
        }
      },
    });
    const ok = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    const setupOnly = state.plan.ops.some((op) => ['create_project', 'add_node', 'update_service'].includes(op.op))
      && !state.plan.ops.some((op) => op.op === 'deploy');
    const continueDeployment = results.length > 0 && failed.length === 0 && setupOnly
      && Boolean(createdProjectId ?? state.projectId)
      && (state.deploymentContinuation ?? 0) < 2
      && requestedDeployment(state.messages);
    agentLog.info('plan.applied', { ok, failed: failed.length, ms: since(startedApply) });
    for (const r of failed) agentLog.error('op.failed', { op: r.op, code: r.code, detail: r.detail });
    return {
      results,
      plan: null,
      deploymentContinuation: continueDeployment ? (state.deploymentContinuation ?? 0) + 1 : 0,
      setupNodes: continueDeployment ? [
        ...(state.setupNodes ?? []),
        ...state.plan.ops.filter((op) => op.op === 'add_node').map((op) => op.name.toLowerCase()),
      ] : [],
      ...(createdProjectId ? { projectId: createdProjectId } : {}),
      messages: [outcomeMessage(results.length
        ? results.map((r) => `${r.skipped ? 'Skipped' : r.pending ? 'Pending' : r.ok ? 'Done' : 'Failed'} — ${r.detail}`).join('\n')
        : 'There were no operations to apply.', results.flatMap((r) => r.deployment ? [r.deployment] : []))],
    };
  };

  const rejected = async () => ({
    plan: null,
    messages: [outcomeMessage('Tell me what you’d like to change.')],
  });

  return new StateGraph(AgentState)
    .addNode('startRequest', async () => ({ deploymentContinuation: 0, setupNodes: [] }))
    .addNode('agent', agent)
    .addNode('tools', async (state, config) => {
      const toolNode = new ToolNode(await toolsForProject(state.projectId ?? null));
      return toolNode.invoke(state, config);
    })
    .addNode('extractPlan', extractPlan)
    .addNode('review', review)
    .addNode('apply', apply)
    .addNode('rejected', rejected)
    .addEdge(START, 'startRequest')
    .addEdge('startRequest', 'agent')
    // Answer directly, or go run tools.
    .addConditionalEdges('agent', (state) => {
      const last = state.messages.at(-1);
      const calls = last instanceof AIMessage ? last.tool_calls ?? [] : [];
      return calls.length > 0 ? 'tools' : END;
    }, { tools: 'tools', [END]: END })
    .addEdge('tools', 'extractPlan')
    // A plan goes to approval; a plain read result goes back to the model.
    .addConditionalEdges('extractPlan', (state) => (state.plan ? 'review' : 'agent'), {
      review: 'review', agent: 'agent',
    })
    .addConditionalEdges('review', (state) => (state.decision?.approved ? 'apply' : 'rejected'), {
      apply: 'apply', rejected: 'rejected',
    })
    .addConditionalEdges('apply', (state) => (state.deploymentContinuation ? 'agent' : END), { agent: 'agent', [END]: END })
    .addEdge('rejected', END);
}

function outcomeMessage(content, pendingDeployments = []) {
  return new AIMessage({ content, additional_kwargs: { shipyardOutcome: true, pendingDeployments } });
}

/* ------------------------------------------------------------------ runs */

/**
 * Stream one turn.
 *
 * `streamMode: ['updates', 'messages']` is deliberate: `updates` carries node
 * transitions and the `__interrupt__` chunk the UI needs, `messages` carries
 * token deltas so the answer types out instead of appearing at once.
 *
 * The MCP toolset is built per turn, because it is scoped to one user's token —
 * sharing it across users would be a privilege bug, not an optimisation.
 */
export async function* runTurn({ threadId, userId, projectId, input, onProjectCreated = null }) {
  // Declared outside the try so a failure during tool discovery is still described
  // in one place rather than escaping as a bare stack trace.
  const started = Date.now();
  const stats = { nodes: 0, toolCalls: 0, tokensIn: 0, tokensOut: 0, paused: false };
  const toolsets = new Map();

  try {
    const resuming = input instanceof Command;
    // Discover read tools only when planning. A follow-up after project setup
    // uses the newly bound scope, including for detect_commands.
    const toolsForProject = async (scope) => {
      if (!toolsets.has(scope)) toolsets.set(scope, await buildTools({ userId, projectId: scope }));
      return toolsets.get(scope).tools;
    };
    // `onProjectCreated` is closed over by the graph rather than passed through
    // `configurable`: everything in configurable ends up alongside the
    // checkpoint, and a function has no business being serialized with it.
    const graph = makeGraphWith({ toolsForProject, onProjectCreated, verifyPlan: verifyDeploymentPlan })
      .compile({ checkpointer: await getSaver() });
    // A fresh turn must carry projectId INTO state, or `apply` would execute the
    // approved ops against an undefined project. A resume replays from the
    // checkpoint, where projectId is already stored, and must not be merged into
    // the Command.
    //
    // `projectId` may be null — that is the global agent before it has created
    // or been told a project. `applyOps` pre-flights for that case rather than
    // letting it reach a URL.
    const startInput = resuming ? input : { ...input, projectId: projectId ?? null };
    agentLog.info('turn.start', {
      thread: threadId,
      project: projectId,
      resumed: resuming,
      messageChars: input?.messages?.[0]?.content?.length ?? null,
    });

    // This await is inside the try on purpose: the model is called while the
    // stream is being established, so an auth failure surfaces here rather than
    // during iteration — which is exactly where this used to escape undiagnosed.
    const stream = await graph.stream(startInput, {
      configurable: { thread_id: threadId, userId },
      // The agent needs room for read → propose → approve → apply → summarise,
      // but not unlimited room: a loop should fail loudly, not bill quietly.
      recursionLimit: 40,
      streamMode: ['updates', 'messages', 'custom'],
    });

    for await (const chunk of stream) {
      if (Array.isArray(chunk)) {
        const [mode, payload] = chunk;
        if (mode === 'updates' && payload && typeof payload === 'object') {
          if (payload.__interrupt__) stats.paused = true;
          stats.nodes += Object.keys(payload).length;
        }
        if (mode === 'messages') {
          const message = payload?.[0];
          if (message?.tool_call_chunks?.length) stats.toolCalls += message.tool_call_chunks.filter((c) => c?.name).length;
          const usage = message?.usage_metadata;
          if (usage) {
            stats.tokensIn += usage.input_tokens ?? 0;
            stats.tokensOut += usage.output_tokens ?? 0;
          }
        }
      }
      yield chunk;
    }
    agentLog.info(stats.paused ? 'turn.paused' : 'turn.done', { ...stats, ms: since(started) });
  } catch (err) {
    // Describe once, here, where the model config is in scope; the route reuses
    // the result for the SSE payload instead of decoding it a second time.
    const described = describeAgentError(err, {
      endpoint: String(env.AZURE_OPENAI_ENDPOINT ?? '').replace(/\/+$/, ''),
      deployment: env.AZURE_OPENAI_DEPLOYMENT,
      keyLooksValid: looksLikeResourceKey(env.AZURE_OPENAI_API_KEY),
    });
    err.described = described;
    logFailure('turn.failed', described, { thread: threadId, ...stats, ms: since(started) });
    throw err;
  } finally {
    await Promise.all([...toolsets.values()].map((built) => built.dispose()));
  }
}

/** Resume a paused thread with the user's decision. */
export async function* resumeTurn({ threadId, userId, projectId, planId, decision, onProjectCreated = null }) {
  // `onProjectCreated` matters more here than in runTurn: the `apply` node only
  // runs on a resume, so this is the turn in which create_project actually
  // executes. Dropping the callback here would leave a global thread unbound
  // from the project it just made.
  yield* runTurn({
    threadId, userId, projectId, onProjectCreated, input: new Command({ resume: { [planId]: decision } }),
  });
}

/**
 * The stored conversation for one thread, for rendering history.
 *
 * Read from the checkpointer rather than from a messages table on purpose:
 * LangGraph already owns conversation state (see the note in `schema.sql` §13),
 * and a second copy would be a second source of truth for what the agent said.
 *
 * System messages are dropped. The graph writes operator instructions as system
 * messages ("Summarise this for the user in one short paragraph"), and showing
 * them would read as if the model had said them — the same filter `stream.js`
 * applies to the live stream.
 *
 * A thread paused at an approval returns `pending`, so reopening it shows the
 * approval card again instead of a conversation that stops mid-sentence.
 */
export async function getThreadState(threadId) {
  const saver = await getSaver();
  const graph = makeGraphWith({ tools: [], llm: { invoke: async () => new AIMessage('') } })
    .compile({ checkpointer: saver });
  const snapshot = await graph.getState({ configurable: { thread_id: threadId } });

  const history = snapshot?.values?.messages ?? [];
  const messages = history
    .map((m) => {
      const type = m.getType?.() ?? m._getType?.();
      if (type !== 'human' && type !== 'ai') return null;
      if (m.tool_calls?.length) return null;
      // An AI message that only carries tool calls has no text to show.
      const text = typeof m.content === 'string'
        ? m.content
        : (Array.isArray(m.content)
          ? m.content.map((b) => (b?.type === 'text' ? b.text ?? '' : '')).join('')
          : '');
      if (!text.trim()) return null;
      return { role: type === 'human' ? 'you' : 'agent', text };
    })
    .filter(Boolean);

  // An interrupt lives on the pending task, not in values.
  const interrupt = snapshot?.tasks?.flatMap((t) => t.interrupts ?? [])?.[0] ?? null;

  return {
    messages,
    pendingDeployments: history.flatMap((message) => message.additional_kwargs?.pendingDeployments ?? []),
    projectId: snapshot?.values?.projectId ?? null,
    pending: interrupt?.value ? { ...interrupt.value, id: interrupt.id } : null,
  };
}
