// Agent routes: threads, their stored history, and the two SSE streams (a turn,
// and a resume).
//
// Streaming shape is a small, fixed vocabulary so the frontend parser stays
// dumb — one `event:` name per meaning, JSON on the `data:` line:
//
//   meta       {threadId, projectId}            once, at the top of every stream
//   token      {text}                           model output delta
//   node       {name}                            a graph node started/finished
//   tool       {name, status}                    a read tool ran
//   interrupt  {summary, lines, ops, needsAttention}   awaiting approval
//   done       {ok}                              turn finished
//   error      {code, message}                   turn failed
//
// The interrupt is the important one: it is what turns the model's proposal into
// a reviewable diff instead of an action.
//
// TWO AGENTS, ONE ROUTER. The canvas dock opens a thread with a `projectId` and
// every op lands in that project. The global agent at `/agent` omits it, which
// is what lets a conversation start with "ship this repo" and create the project
// as part of the plan. The only structural difference is that `projectId` is
// nullable; everything downstream (`applyOps`, the prompt) already handles both.
import express from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { agentConfigured } from '../../config/env.js';
import {
  bindThreadProject, createThread, deleteThread, getThread, listThreads, titleThread, touchThread,
} from './repository.js';
import { query } from '../../db/pool.js';
import { getThreadState, runTurn, resumeTurn } from './graph.js';
import { agentLog } from './log.js';
import { forwardChunk } from './stream.js';
import { describeAgentError } from './errors.js';
import { HumanMessage } from '@langchain/core/messages';

const router = express.Router();
const runningThreads = new Set();

// `projectId` optional: absent means a global thread, not a bad request.
const createSchema = z.object({
  projectId: z.string().min(1).max(64).optional(),
  title: z.string().max(120).optional(),
}).strict();
const messageSchema = z.object({ text: z.string().min(1).max(8000) }).strict();
const resumeSchema = z.object({
  planId: z.string().min(1).max(255),
  approved: z.boolean(),
  note: z.string().max(2000).optional(),
}).strict();

function requireAgent(_req, res, next) {
  if (!agentConfigured) {
    return res.status(501).json({
      error: {
        code: 'AGENT_NOT_CONFIGURED',
        message: 'The agent harness is not configured. Set AZURE_OPENAI_ENDPOINT, '
          + 'AZURE_OPENAI_DEPLOYMENT and AZURE_OPENAI_API_KEY (or AZURE_OPENAI_AD_TOKEN).',
      },
    });
  }
  next();
}

/** Open an SSE response with keep-alive comments so proxies do not time it out. */
function openStream(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Nginx must not buffer this or token streaming collapses into one blob.
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
  const close = () => { clearInterval(heartbeat); };
  return { send, close };
}

async function pipe(res, iterator, meta) {
  const { send, close } = openStream(res);
  // Per-stream state, so tool announcements are not repeated across chunks but
  // are fresh for the next turn.
  const state = { announced: new Set() };
  send('meta', { ...meta, startedAt: new Date().toISOString() });
  const connected = () => !res.destroyed && !res.writableEnded;
  res.once('close', close);

  try {
    for await (const chunk of iterator) {
      // An approved turn still needs to finish and checkpoint if the tab closes.
      if (connected()) forwardChunk(send, chunk, state);
    }
    if (connected()) send('done', { ok: true });
  } catch (err) {
    // Mid-stream failures cannot change the status code — the 200 is long gone —
    // so the error travels as an event and the client decides what to show.
    // `err.described` is set by runTurn, which already logged it with the model
    // config in scope; decoding again here would print the same failure twice.
    const described = err?.described ?? describeAgentError(err);
    if (connected()) send('error', { code: described.code, message: described.message, hint: described.hint ?? null });
  } finally {
    close();
    res.end();
  }
}

async function withThreadTurn(threadId, res, run) {
  if (runningThreads.has(threadId)) {
    res.status(409).json({ error: { code: 'THREAD_BUSY', message: 'This thread already has a turn in progress.' } });
    return;
  }
  runningThreads.add(threadId);
  try {
    await run(await getThreadState(threadId));
  } finally {
    runningThreads.delete(threadId);
  }
}

/**
 * Create a thread. Ownership lives in agent_threads, not in the checkpointer.
 *
 * With no `projectId` this is a global thread: there is nothing to check
 * ownership of yet, and the project is bound later by the create_project op.
 */
router.post('/threads', requireAuth, requireAgent, asyncHandler(async (req, res) => {
  const body = createSchema.parse(req.body ?? {});

  if (body.projectId) {
    // Cheapest ownership proof, and the same one every other module uses: scope
    // the lookup by user_id rather than trusting a projectId from the body.
    const owned = await query(
      'SELECT project_id FROM projects WHERE project_id = $1 AND user_id = $2',
      [body.projectId, req.userId],
    );
    if (owned.rows.length === 0) {
      return res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'No such project' } });
    }
  }

  const thread = await createThread(req.userId, body.projectId ?? null, body.title ?? null);
  agentLog.info('thread.created', { thread: thread.thread_id, project: body.projectId ?? '(global)' });
  res.status(201).json({ threadId: thread.thread_id, projectId: thread.project_id });
}));

router.get('/threads', requireAuth, asyncHandler(async (req, res) => {
  const threads = await listThreads(
    req.userId,
    typeof req.query.projectId === 'string' ? req.query.projectId : null,
  );
  res.json({
    threads: threads.map((t) => ({
      threadId: t.thread_id,
      projectId: t.project_id,
      // Null for a global thread, which the sidebar renders as "No project".
      projectName: t.project_name ?? null,
      title: t.title,
      updatedAt: t.updated_at,
    })),
  });
}));

/**
 * The stored conversation, so reopening a thread shows its history.
 *
 * Not gated on `requireAgent`: reading back what was already said needs the
 * checkpointer and nothing else, so history stays readable even if the Azure
 * credentials are later removed.
 */
router.get('/threads/:threadId/messages', requireAuth, asyncHandler(async (req, res) => {
  const thread = await getThread(req.params.threadId, req.userId);
  if (!thread) {
    return res.status(404).json({ error: { code: 'THREAD_NOT_FOUND', message: 'No such thread' } });
  }
  const state = await getThreadState(thread.thread_id);
  res.json({
    threadId: thread.thread_id,
    // The row is the authority once bound; graph state is the fallback for a
    // thread whose binding UPDATE failed after the project was created.
    projectId: thread.project_id ?? state.projectId ?? null,
    title: thread.title,
    messages: state.messages,
    pendingDeployments: state.pendingDeployments,
    // Non-null when the thread is paused at an approval.
    pending: state.pending,
  });
}));

router.delete('/threads/:threadId', requireAuth, asyncHandler(async (req, res) => {
  const deleted = await deleteThread(req.params.threadId, req.userId);
  if (!deleted) {
    return res.status(404).json({ error: { code: 'THREAD_NOT_FOUND', message: 'No such thread' } });
  }
  // The LangGraph checkpoint rows are deliberately left alone: they are keyed by
  // thread_id and unreachable once this row is gone, and deleting them would
  // mean reaching into another library's tables.
  agentLog.info('thread.deleted', { thread: req.params.threadId });
  res.json({ deleted: { threadId: req.params.threadId } });
}));

/** One user message in, one streamed turn out. */
router.post('/threads/:threadId/message', requireAuth, requireAgent, asyncHandler(async (req, res) => {
  const body = messageSchema.parse(req.body ?? {});
  const thread = await getThread(req.params.threadId, req.userId);
  if (!thread) {
    agentLog.warn('thread.missing', { thread: req.params.threadId });
    return res.status(404).json({ error: { code: 'THREAD_NOT_FOUND', message: 'No such thread' } });
  }

  await withThreadTurn(thread.thread_id, res, async (state) => {
    if (state.pending) {
      res.status(409).json({ error: { code: 'PLAN_PENDING', message: 'Approve or decline the pending plan before sending another message.' } });
      return;
    }
    await titleThread(thread.thread_id, body.text);
    await touchThread(thread.thread_id);
    const projectId = thread.project_id ?? state.projectId ?? null;
    await pipe(res, runTurn({
      threadId: thread.thread_id,
      userId: req.userId,
      projectId,
      input: { messages: [new HumanMessage(body.text)] },
      onProjectCreated: (id) => bindThreadProject(thread.thread_id, id),
    }), { threadId: thread.thread_id, projectId });
  });
}));

/** Approve or decline the pending plan, and continue the same thread. */
router.post('/threads/:threadId/resume', requireAuth, requireAgent, asyncHandler(async (req, res) => {
  const body = resumeSchema.parse(req.body ?? {});
  const thread = await getThread(req.params.threadId, req.userId);
  if (!thread) {
    agentLog.warn('thread.missing', { thread: req.params.threadId, on: 'resume' });
    return res.status(404).json({ error: { code: 'THREAD_NOT_FOUND', message: 'No such thread' } });
  }

  await withThreadTurn(thread.thread_id, res, async (state) => {
    if (state.pending?.id !== body.planId) {
      res.status(409).json({ error: { code: 'PLAN_CHANGED', message: 'This plan is no longer pending. Reopen the thread to see its current state.' } });
      return;
    }
    agentLog.info('plan.resume', { thread: thread.thread_id, approved: body.approved });
    await touchThread(thread.thread_id);
    const projectId = thread.project_id ?? state.projectId ?? null;
    await pipe(res, resumeTurn({
      threadId: thread.thread_id,
      userId: req.userId,
      projectId,
      planId: body.planId,
      decision: { approved: body.approved, note: body.note ?? null },
      onProjectCreated: (id) => bindThreadProject(thread.thread_id, id),
    }), { threadId: thread.thread_id, projectId });
  });
}));

export default router;
