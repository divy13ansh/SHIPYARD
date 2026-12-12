# Interview — Engineering Practice & Scaling

How the code is built, tested, debugged and grown. This is where senior candidates separate:
they talk about failure evidence, not intentions.

---

## Testing

**1. What is your testing strategy?**
`node:test`, no framework, run with `node --test "src/**/__tests__/*.test.js"` — 108 tests across
agent, auth, integrations and detect. Tests target the places where a silent failure is
possible: tool allowlists, DDL drift, SSE mapping, op ordering, error mapping.

**2. What do you deliberately not test?**
Individual route handlers that only pass arguments through, and the frontend (no component
suite). Both are named gaps rather than accidents.

**3. Give an example of a test that caught a real class of bug.**
`ops.test.js` asserts `add_edge` resolves services from the *actual* API payload shape
`{ id, name }`. The resolver read `serviceId`/`serviceName`, so every comparison was
`undefined === ref` and a correct plan failed with `SERVICE_NOT_FOUND`. Reverting the fix makes
3 tests fail.

**4. How do you ensure a test would have caught a past bug?**
Break the fix on purpose and watch the test fail. That was done for the resolver, the ordering
rules and the DDL guard (change one word in a type and the guard fails).

**5. What is an "invisible" bug, and how did you handle one?**
The SSE stream forwarded every message LangGraph emitted, so the operator's system prompt
rendered in the user's chat. Invisible in a terminal, obvious in the UI. Now only `ai` messages
are forwarded, with a unit test per message type.

**6. How do you test something that needs a provider API?**
Stub `fetch` at the module boundary and assert on the request body that would have been sent
(`applyOps` tests do exactly this, including that `deployTarget` never becomes a column).

**7. What's the drift risk in a repo with generated artefacts?**
Two of them, both guarded: `agent_threads` DDL embedded in code vs `schema.sql`
(`check-agent-ddl.mjs`), and `docs/02-database-schema.md` generated from `schema.sql`
(`gen_schema_doc.py`).

**8. How would you add CI?**
On PR: `node --test`, `oxlint`, `tsc -b`, `vite build`, `check-agent-ddl.mjs`, plus a Postgres
service container to run `schema.sql` twice (proving idempotency).

## Debugging

**9. Describe your diagnostic loop on a failing integration.**
Reproduce with the smallest possible probe (a script that does one HTTP call), print the raw
body rather than a formatted message, then vary one dimension at a time. That loop found the
Azure `reasoning.effort` rename after 45 blind combinations had failed.

**10. What was the single most misleading error message you saw?**
`GitHub API error (401)` during a deploy. It could be a revoked token, a missing scope or a
typo'd repo. Now 401 maps to `GITHUB_UNAUTHORIZED` with "reconnect GitHub in settings", and 403
names scope vs rate limit.

**11. How do you make a failure explain itself?**
Put the cause where the user (or the model) will read it: `SERVICE_NOT_DEPLOYED` names the
service, `no service "api" — available: site (svc_294…), api (svc_47b…)` lists what exists, and
the agent's error events carry a `hint`.

**12. What's your rule about logging?**
Log structured `key=value` lines at a level you can turn up, never log secrets (only
`fingerprint()` hashes), and log the *transition* not the state — `op.failed op=add_edge
code=SERVICE_NOT_FOUND` beats "something went wrong".

**13. A bug only happens in production. First three things?**
(1) Which difference is environmental — proxy, env var, provider account; (2) read the row, not
the logs, for the state machine; (3) check whether the code path is even reachable (the
dead-code `try/catch` around `graph.stream` was exactly this).

**14. How do you debug a model that "does nothing"?**
Print `tokensIn`/`tokensOut`, the tool calls, and the finish reason. Here, a turn that finished
in 5.5 s with 0 tool calls and a `REASONING_EFFORT_CONFLICT` code told the whole story.

**15. What's the difference between a bug and a design limit you should document?**
A bug is fixable in the code. A limit (one deploy per service at a time, no migration runner,
no metrics endpoint) belongs in the README as a limit — documenting it is cheaper than a
half-fix that hides it.

## Architecture and evolution

**16. How do you add a provider end to end?**
Adapter directory (`ensureProject`, `syncEnv`, `deploy`, `status`, `logs`, `cancel`), one
`registerProvider` call with `supportedServiceTypes`, a credential flow in `connections`, and
the detection rules learn its framework presets. Routing, links and the agent need no changes.

**17. How do you add an op to the agent?**
A schema in `OP_SCHEMAS`, a branch in `applyOps`, a line in `describeOps`, a rank in `orderOps`,
a mention in the tool description, and tests for ordering and failure. Six places, which is the
cost of keeping the vocabulary small.

**18. Where is the codebase weakest?**
`deployments/service.js` at 744 lines with mixed concerns (target resolution, env sync,
provider calls, container dispatch). The honest refactor is extracting `triggerDeployment`'s
saga steps into named functions with a shared context object.

**19. What would you refactor first?**
That file, for structure only — the behaviour is load-bearing and well commented. A refactor
without behaviour change needs tests first, which is why the ops suite was written before the
pipeline was touched.

**20. How do you keep a 12-table schema honest without migrations?**
One file, idempotent, generated docs, a drift guard for the one table embedded in code, and a
documented procedure for the one operation `IF NOT EXISTS` cannot do (widening a CHECK).

**21. How would you introduce TypeScript on the backend?**
Start at the boundary: types for `schema.sql` rows and for the provider adapter interface, with
`// @ts-check` + JSDoc in the meantime. A full migration would cost more than it returns for a
single-maintainer codebase, which is worth saying out loud.

## Scaling

**22. What breaks first at 100 users?**
The deploy fan-out: every deploy is a synchronous provider call chain inside a request. A burst
creates N concurrent provider calls with no queue and no backpressure.

**23. What breaks first at 1,000 projects?**
Queries are already indexed by owner; the real pressure is the agent (tokens and latency) and
the deployment log tables (unbounded growth, no retention policy).

**24. How would you add a queue for provider deploys?**
Reuse the container pattern: enqueue a job, let a worker own the provider call, report back over
`/internal`. That also gives retries and depth visibility for free.

**25. Where would you cache, and what must not be cached?**
Cacheable: detection results (per repo+commit), provider catalogs, project summaries.
Not cacheable: deployment status, env var values, anything authorisation-relevant.

**26. How do you scale the agent?**
It is stateless per turn (state in Postgres), so horizontal scaling works. The costs are token
budget and the fact that a long SSE turn holds a connection — needs generous LB timeouts.

**27. What's your plan for log growth?**
Retention policy per deployment (keep N days for successful, longer for failed), plus
offloading to object storage when volume justifies it. Today there is no policy, which is a
known gap.

**28. What monitors would you install first?**
Deploy success rate and p95 duration by provider, stuck-deployment count (`queued` older than N
minutes), MCP availability, model error rate by code, and DB connection saturation.

## Process and collaboration

**29. How do you decide when a compromise is acceptable?**
If the failure is visible, recoverable and explainable, ship it and document it. If it is
silent (a lost canvas position, a wrong env var), it is not acceptable regardless of effort.

**30. How do you keep documentation from becoming fiction?**
Generate what can be generated (schema doc), guard what is duplicated (embedded DDL), and mark
design-target docs with a banner when the implementation differs.

**31. What do you do when a fix requires a product decision?**
Write it down as a decision with the alternative rejected and why — the README and module
headers do this inline, so a future reader sees the reasoning at the point of use.

**32. How do you handle a bug you cannot reproduce?**
Add the instrumentation first, and make the failure leave a record. The "agent turn fails in
5.5 s" report became debuggable only after every turn logged `model.ready` with its mode and
effort.

**33. What would you do differently if you started over?**
Two things: migrations from day one (retrofitting is worse than paying early), and provider
build logs persisted at deploy time rather than fetched live.
