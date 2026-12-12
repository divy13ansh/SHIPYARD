# Interview — AI Agents & LLM Harnesses

This is the differentiated part of the system: an agent that operates a real deployment
platform without being trusted to.

---

## Architecture

**1. Why LangGraph rather than a hand-rolled tool loop?**
Durable state, interrupts and resumption are the hard parts, and the Postgres checkpointer
gives them for free: a pending approval survives a restart, and any API instance can resume a
thread. A hand-rolled loop re-implements retries, streaming and resumption, badly.

**2. Draw the graph.**
`agent → (tool calls) → tools → extractPlan → review ══interrupt══▶ apply | rejected`, with
`apply`/`rejected` returning to `agent`. `recursionLimit: 40` bounds a turn.

**3. Why is `review` required to be side-effect free?**
LangGraph re-runs a node **from its first line** when the graph resumes after `interrupt()`.
Any side effect there fires twice — once before approval, once after.

**4. What is `extractPlan` for, given the model already called `propose_plan`?**
It lifts the plan out of the *tool result* into graph state, validates it, and orders it — so
the approval node describes a validated plan instead of re-parsing model output.

**5. Why keep `projectId` in state rather than a config parameter?**
It is part of the conversation's identity: every tool call and every op is scoped to it, and a
resumed thread must not be able to change it.

## Safety

**6. How does the agent avoid making an unauthorised change?**
Structurally: the mutating MCP tools are withheld (`READ_TOOLS` allowlist of 15; 10 withheld),
its only mutating verb is `propose_plan` which writes nothing, and `applyOps` is reachable only
after a human interrupt.

**7. Why not just instruct the model not to mutate?**
Because instructions are suggestions. A prompt injection or a model regression defeats them.
An allowlist is a fact about what the process *can* do.

**8. What can a prompt injection achieve here?**
At worst a proposed plan that a human must approve. Destructive ops are flagged
(`needsAttention`) so the approval card stands out — but the decision stays human.

**9. What would you add to harden further?**
Provenance marking of tool output (treat MCP results as data, never instructions), a
classifier/guard over tool output before it enters context, and per-thread token budgets.

**10. How do you keep the agent from inventing service names?**
Read first, then propose — and when it *cannot* read (MCP down), the prompt switches to a
"blind mode" paragraph that says so explicitly and forbids inventing names. A blind agent that
does not know it is blind invents "api" and produces a doomed plan.

## Ops, plans and ordering

**11. Why ops rather than letting the model call `create_service` directly?**
Ops are a small, validated, reviewable vocabulary (`add_node`, `add_edge`, `update_service`,
`set_env_var`, `deploy`). They can be shown as a diff, reordered, applied in one run, and
audited. Raw API calls cannot be any of those things.

**12. Why is `add_edge` expressed as provider/consumer and not from/to?**
"from/to" reads like data flow. A model asked to "wire web-2 to api" made the *frontend* the
provider of the backend's URL. Explicit role names removed the ambiguity; old spelling still
validates so pending plans survive.

**13. Why not let the model set `serviceConfig` directly?**
Because `PATCH /services` replaces the object wholesale — a model-sent blob would erase the
node's canvas position. The op expresses intent (`deployTarget`, `installCommand`) and the
executor merges into the existing config.

**14. Explain the ordering rule.**
`add_node → update_service → set_env_var → deploy(provider) → add_edge → deploy(consumer)`.
The deploy split exists because both orders are wrong for someone: a provider must be live
before the edge reads its URL, and a consumer usually needs the variable before it builds
(Vite inlines `VITE_*`).

**15. Why does a failed op stop the plan?**
A half-applied plan that looks finished is worse than a stop. But the remaining ops are
reported as `skipped: not attempted`, not silently dropped — otherwise "we deployed and wired
it" is a lie.

**16. The model proposed `[update, add_edge, deploy]` and the deploy never ran. What was the
bug?**
Ordering plus stop-on-failure. The edge failed for want of a live URL, and the deploy after it
was dropped. Fixed by deriving order from dependencies instead of trusting the model's list.

## Tools and integration

**17. How are MCP tools exposed to the model?**
`@langchain/mcp-adapters` over streamable HTTP (`MCP_URL`) or stdio (spawned). Every tool name
is prefixed with the server key (`shipyard_list_projects`), so the allowlist compares bare
names — matching on the prefixed name kept 0 of 15 tools, i.e. no read access at all.

**18. Why is `detect_commands` a local tool and not an MCP tool?**
It reuses the canvas's own Detect route over loopback, so the button and the agent share one
implementation. It is also the tool that stops the agent guessing `npm install`.

**19. Why return `suggestedPatch` from detection?**
The detector nests `commands.*` while `update_service` takes them flat. Flattening
server-side means the model copies one object instead of remapping three keys — the step where
a good answer becomes a wrong PATCH.

**20. How does the agent execute an approved plan?**
`applyOps` replays each op as an HTTP call to `127.0.0.1:PORT` with a 10-minute `scope:'agent'`
JWT. Same code path as the canvas, so an op cannot behave differently by caller.

## Context and reliability

**21. How is context managed across turns?**
LangGraph's message reducer appends; the system prompt is rebuilt per turn (so the blind-mode
switch is current), and the checkpointer persists the history. There is no summarisation —
context growth is the ceiling, and `CONTEXT_EXCEEDED` is a mapped error.

**22. What's the failure mode when the context overflows?**
The model call 400s; `errors.js` maps it to `CONTEXT_EXCEEDED` with the hint "start a new
thread", rather than a generic 500.

**23. Describe a bug where error handling never ran.**
`await graph.stream(...)` sat outside the `try`, and LangGraph calls the model while
establishing the stream — so every auth failure escaped before the handler and the diagnose
path was dead code. Moving one line made failures structured.

**24. How do you diagnose an Azure 401 that behaves oddly?**
Probe the endpoint directly, isolate features (tools on/off, effort on/off), and print the raw
error body. That is how "reasoning_effort moved to reasoning.effort in the Responses API" was
found — the endpoint said so, but only in a body we had not been reading.

**25. What did `reasoning_effort` teach you about SDK option passing?**
That a constructor field, a call option and a `bindTools` argument can all be silently
dropped, and only `modelKwargs` reaches the body. A test now asserts it — including a test that
documents the no-op, so nobody "simplifies" it back.

**26. How would you add streaming tool-call visibility to the UI?**
Emit `tool` events with the call id (already once per turn), then pair them with a `result`
event carrying a one-line summary; the transcript shows "read services → 3 found".

**27. How would you evaluate this agent?**
A small suite of scripted requests against a fixture project, asserting: correct op kinds, no
mutating tool in the toolset, ordering, and that a failure produces an explanation rather than a
retry. Deterministic parts first; model quality second.

**28. What's the biggest product risk of an agent in a deploy tool?**
Silent partial success. A user reads "deployed and wired" and ships. Every summary must be
derived from op results, not from what the model hoped happened.

**29. How would you support multiple models?**
The registry already resolves a provider per target; the equivalent here is a `modelFor`
strategy keyed on capability (tool calling, context length) with a health check at boot and a
fallback on `TOOL_CALLING_UNSUPPORTED`.

**30. When is an agent the wrong answer?**
When the operation is one deterministic click. The agent earns its place for "wire this to that
and deploy it", where the user would otherwise make six calls — not for a single toggle.
