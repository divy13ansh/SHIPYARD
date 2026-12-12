# 07 — Agent Harness LLD

`modules/agent/` — ~1100 lines plus tests. A LangGraph agent that can **read** your
canvas through MCP and **propose** changes, but cannot apply them without your approval.

Framework choice is deliberate: a hand-rolled tool loop would re-implement retries,
state, streaming and resumption badly. LangGraph gives a durable graph, and its Postgres
checkpointer means a pending approval survives a restart.

## 1. The graph

```
                        ┌──────────── no tool calls ──────────────┐
                        ▼                                        │
   START ──▶ agent ──tool_calls──▶ tools ──▶ extractPlan ──plan?──▶ review ══╗
              ▲                                │                            ║ interrupt
              │                                └── no plan ──▶ agent         ║
              │                                                             ▼
              └──────────── apply (approved) ────────────▶ result      rejected (declined)
```

| Node | Job | Must be side-effect free? |
|---|---|---|
| `agent` | build the message list (system prompt + history), call the model | yes |
| `tools` | LangGraph `ToolNode`: execute the model's tool calls | reads only |
| `extractPlan` | lift a `propose_plan` result out of the tool message into `state.plan`, validate, order | yes |
| `review` | `interrupt({ type: 'plan_approval', … })` and read the decision back | **yes, strictly** |
| `apply` | run `applyOps`, the only mutating node | no — it *is* the mutation |
| `rejected` | acknowledge a decline, ask what to change | yes |

**Why `review` must be pure:** LangGraph re-runs a node **from its first line** when the
graph resumes after an interrupt. Any side effect there would execute twice — once before
approval, once after.

State (`AgentState`):

```js
{
  messages:  Annotation({ reducer: messagesStateReducer }),  // appends
  projectId: Annotation(),
  plan:      Annotation(),   // proposed ops awaiting a decision
  decision:  Annotation(),   // set by the resume payload
  results:   Annotation(),   // what actually happened after apply
}
```

`recursionLimit: 40` bounds a turn; `streamMode: ['updates', 'messages']` gives both node
transitions and token deltas.

## 2. Propose-then-apply, enforced structurally

The safety model is not a prompt instruction. It is three structural facts:

1. **The mutating MCP tools are dropped from the model's toolset.** `READ_TOOLS` is a
   positive allowlist of 15 names; all 10 mutating MCP tools are withheld. A prompt
   injection cannot reach a route that is not in the toolset.
2. **The model's only mutating verb is `propose_plan`,** which returns validated ops as
   a tool result and writes nothing.
3. **`apply` is downstream of the interrupt.** There is no code path from the model to
   `applyOps` that does not pass through a human decision.

```js
// ops.js
export const OP_SCHEMAS = { add_node, add_edge, update_service, set_env_var, deploy };
export const OP_KINDS = Object.keys(OP_SCHEMAS);
```

Six op kinds, nothing else. `validateOps` returns `{ ops, errors }` and reports per-index
errors instead of throwing on the first bad entry — the model usually gets four of five
right.

## 3. Op semantics

| Op | Fields | Notes |
|---|---|---|
| `add_node` | `name, serviceType, target?, preset?, repository?, branch?, rootDirectory?, canvas?` | creates a canvas node |
| `add_edge` | `providerService, consumerService, varName?` | aliases `from`/`to` still accepted |
| `update_service` | `service, patch{ branch, rootDirectory, buildCommand, startCommand, deployTarget, installCommand, outputDirectory, framework }` | merged into `service_config` |
| `set_env_var` | `service, key, value, sensitive?` | writes an encrypted variable |
| `deploy` | `service, branch?` | triggers a build |

Two naming decisions were forced by real failures:

- **`providerService` / `consumerService`** rather than `from`/`to`. "from/to" reads like
  data flow; a model asked to "wire web-2 to api" wired the *frontend* as the provider of
  the backend's URL. The old spelling still validates so a pending plan survives.
- **`deployTarget`** rather than raw `serviceConfig`. `PATCH /services` replaces
  `service_config` wholesale, so a raw blob would erase the node's canvas position. The
  op expresses intent and the executor merges.

## 4. Execution order is derived, not trusted

`orderOps(ops)` sorts into dependency order before the diff is shown, so the order you
approve is the order it runs:

```
add_node(0) → update_service(1) → set_env_var(2)
            → deploy of a PROVIDER(3) → add_edge(4) → deploy of a CONSUMER(5)
```

The split rank for deploys is the interesting part. Both orders are wrong for some
service:

- a **provider** must be live *before* the edge, which reads its URL;
- a **consumer** usually needs the variable *before* it builds — a Vite frontend bakes
  `VITE_API_URL` into the bundle, so deploying it first gives you a site with no API.

So ranks are assigned per side, using the edges in the same plan. A stable sort keeps the
model's order within a rank.

A failure stops the plan (a half-wired graph that looks finished is worse than a stop),
but the remaining ops are reported as `skipped: "not attempted: an earlier operation
failed"` rather than silently dropped — a plan whose last op was a deploy must not read
as "mostly applied".

## 5. Tools

```
buildTools({ userId, projectId }) →
  15 MCP read tools (HTTP or stdio)   shipyard_* → bare names matched against READ_TOOLS
  1  local detect tool                detect_commands
  1  local proposal tool              propose_plan
```

`@langchain/mcp-adapters` prefixes every tool with the server key (`shipyard_list_projects`),
so the allowlist is compared on the bare name. Without that, the allowlist matched **0 of
15** and the agent silently had no read access.

Degradation is explicit: if MCP is unreachable, `tools.ready degraded=true`, the model
keeps `propose_plan` and `detect_commands`, and the prompt switches to **blind mode**:

```
CANVAS ACCESS — READ THIS FIRST
- You have no read tools right now: the canvas cannot be inspected…
- Do not invent service names, ids or repositories. Ask the user…
```

That paragraph exists because a blind agent that does not know it is blind invents names.

`detect_commands` is excluded from the blind check on purpose: it reads a *repository*,
not your nodes, so it does not make the agent sighted.

## 6. HTTP + streaming protocol

```
POST /api/v1/agent/threads                        create { projectId, title? }
GET  /api/v1/agent/threads                        list (ownership-scoped)
POST /api/v1/agent/threads/:id/message  (SSE)     run a turn
POST /api/v1/agent/threads/:id/resume   (SSE)     { approved: boolean }
```

SSE vocabulary — a contract with the client, not a firehose of internals:

| Event | Payload |
|---|---|
| `meta` | `{ threadId, startedAt }` |
| `token` | `{ text }` — model output delta |
| `node` | `{ name }` — a graph node ran |
| `tool` | `{ name, status }` — announced **once per turn** per tool |
| `interrupt` | `{ summary, lines, ops, needsAttention }` |
| `done` | `{ ok }` |
| `error` | `{ code, message, hint }` |

Two filters that were added after observed bugs, both in `stream.js`:

1. **Only `ai` messages are forwarded.** `streamMode: 'messages'` also emits the graph's
   system and tool messages, which meant the operator's own instructions ("Summarise this
   in one short paragraph") appeared in the user's chat as if the model had written them.
2. **A tool is announced once per turn.** The model streams a tool call as several chunks
   (name, then arguments), so per-chunk announcements printed `· propose_plan` twice.

Output is un-buffered (`X-Accel-Buffering: no`) with a 15-second heartbeat, so proxies do
not hold a long turn open.

## 7. Model wiring (Azure OpenAI)

`modelFor(tools)` supports three endpoint shapes, chosen at runtime:

| Shape | Client | Notes |
|---|---|---|
| Responses API (`AZURE_OPENAI_USE_RESPONSES_API=true`) | `ChatOpenAI` with `useResponsesApi` | derives `<endpoint>/openai/v1` from any endpoint |
| `/openai/v1` endpoint | `ChatOpenAI` | deployment goes in the body |
| classic Azure resource | `AzureChatOpenAI` | deployment goes in the path |

Two lessons encoded here, both from real failures:

- **`reasoning_effort` is spelled differently per API.** Chat completions take
  `reasoning_effort`; the Responses API takes `reasoning.effort` and rejects the former
  with *"Unsupported parameter: 'reasoning_effort'… has moved to 'reasoning.effort'"*.
  Sending the wrong one is a hard 400, which is why both spellings exist in the code.
- **`reasoning_effort` only reaches the request body via `modelKwargs`.** As a constructor
  field, a call option, or a `bindTools` argument it is silently dropped — so a bug looks
  like "the knob does nothing". `model-wiring.test.js` asserts this, including a test that
  documents the no-op.

## 8. Error diagnosis

`errors.js` maps an upstream failure to `{ code, message, hint }`, and the hint is
forwarded in the SSE `error` event so the UI can tell the user what to do:

| Upstream | Code | Hint |
|---|---|---|
| 401 | `AZURE_UNAUTHORIZED` | check key/endpoint pair |
| 404 | `MODEL_NOT_FOUND` | deployment name, not model id |
| 429 | `RATE_LIMITED` | back off / raise quota |
| context overflow | `CONTEXT_EXCEEDED` | start a new thread |
| tools + reasoning | `REASONING_EFFORT_CONFLICT` | set `USE_RESPONSES_API=true` |
| no tool support | `TOOL_CALLING_UNSUPPORTED` | use a tool-capable deployment |
| DNS/timeout | `NETWORK` | reachability |

**A dead-code bug made all of this useless once.** `await graph.stream(...)` sat *outside*
the `try`, and LangGraph calls the model while establishing the stream — so every auth
failure escaped before the handler and the diagnose path never ran. The fix is a one-line
move with a large behavioural difference: failures now arrive as structured events.

## 9. Logging

```
[agent] info  turn.start  thread=thr_… project=prj_… resumed=false messageChars=21
[agent] error op.failed   op=add_edge code=SERVICE_NOT_FOUND detail="no service …"
```

`log.js` writes `level event key=value` at `AGENT_LOG_LEVEL` (default `info`), with:

- `fingerprint()` — a sha256 prefix, so two keys can be compared without printing either;
- an allow-list for values that may be logged (`keyFingerprint`, `keyShape`, `tokensIn`,
  `tokensOut`) — anything else is summarised, never echoed.

Instrumented events: `mcp.discovered`, `tools.ready`, `model.ready`, `turn.start/paused/done`,
`plan.proposed/review/decided/applied`, `op.failed`, `thread.created`, `detect.commands`.

## 10. Persistence

| Concern | Owner |
|---|---|
| Conversation state | LangGraph `PostgresSaver` (`checkpoints*` tables) |
| Who may resume a thread | `agent_threads(thread_id, user_id, project_id)` |

`GET/POST` on a thread resolves through `agent_threads` **before** touching the
checkpointer, so a guessed thread id cannot continue someone else's conversation.
`ensureTable()` self-heals the table on first use, because a database that predates the
feature would otherwise 500 with `42P01`; `scripts/check-agent-ddl.mjs` fails the build if
the embedded DDL drifts from `schema.sql`.

## 11. What is not solved

| Gap | Consequence |
|---|---|
| No token-level cost cap per thread | a runaway loop is bounded by `recursionLimit`, not by spend |
| `deployment_logs` empty for Vercel | "read the logs" can return nothing; the log fetch is provider-live |
| No evaluation suite | prompt changes are validated by behaviour, not by scored cases |
| Single model deployment | no fallback model if the primary refuses tool calls |
