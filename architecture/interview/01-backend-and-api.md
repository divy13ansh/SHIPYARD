# Interview — Backend & API

Questions an interviewer can ask about the Node/Express control plane. Each answer is what
a strong candidate says, and the final line is the answer that is *specific to this
codebase* — the one that proves they read it.

---

## Fundamentals

**1. Why Express rather than Fastify or Nest here?**
Express is unopinionated and stable; the domain logic lives in `service.js`/`repository.js`
modules, so a framework with more structure would mostly add indirection. The trade-off is
that Express 4 does not await async handlers, so every route is wrapped in `asyncHandler` —
a small tax that a newer framework removes.

> *Here:* no transpiler, ESM, `"type": "module"`. Adding Nest would mean a build step and a
> decorator layer for a codebase whose modules are already conventional.

**2. Walk me through a request from socket to response.**
helmet → CORS (exact origin, credentials) → JSON body parse (100 kB cap) → cookie parse →
route-specific rate limit (auth only) → `requireAuth` → route handler → repository call →
`res.json` — or an error, which lands in the single error handler.

**3. Why is the error handler last, and what makes it special?**
It is the only place that decides what a client may see. It treats "authored" errors
(carrying a numeric `status`) as safe to return verbatim, and everything else as
`INTERNAL_ERROR` with the stack logged server-side only.

> *Here:* a pg error's text and SQLSTATE must never reach a browser; a provider's 502
> message *should*, because it is more actionable than ours.

**4. How do you validate input?**
Declaratively with zod at the edge (`middleware/validate.js`), producing
`400 VALIDATION_ERROR` with a field path. Schemas are `.strict()`, so an unexpected field is
a rejection rather than a silently stored blob.

**5. What's wrong with returning `{ error: "..." }` sometimes and `{ errors: [...] }` other
times?**
Clients end up string-matching. This API has exactly one shape:
`{ error: { code, message } }`, where `code` is machine-readable and `message` is for
humans.

**6. How do you keep handlers thin?**
Routers do HTTP only: parse → validate → call a repository/service → respond. SQL lives in
`repository.js`, business rules in `service.js`. A router that imports the pool is a review
blocker.

**7. How do you handle partial failure across an external call and a DB write?**
Write the row first, then call the provider, then update. Never the reverse.

> *Here:* `triggerDeployment` creates a `queued` deployment before calling Vercel, so a
> crash leaves a visible `failed` row instead of a build nobody can find.

**8. Why SSE instead of WebSocket for the agent?**
The stream is one-way, must survive proxies, should not require a second server, and the
client needs to POST a body and abort. `EventSource` can do none of the last three, so the
client reads the body with `fetch` and parses frames by hand.

**9. What does the server do to keep a long SSE turn alive?**
`socket.setNoDelay`, `X-Accel-Buffering: no` so nginx does not buffer, and a 15-second
heartbeat comment frame.

**10. How many requests per second is the auth limiter allowing, and why there only?**
120 per 15 minutes per IP. Login is the only brute-forceable surface; rate limiting the
canvas would punish a legitimate burst of panel loads.

**11. Why does `TRUST_PROXY` matter here?**
Behind a proxy, `req.ip` is the proxy's address. Every user then shares one rate-limit
bucket, and `express-rate-limit` logs `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR`. It is opt-in
because trusting a header you did not set is how you get a spoofable client IP.

**12. How do you make an API idempotent without adding a dedupe store?**
Make the resource keyed by something natural, and write an upsert.
`environment_vars (service_id, key)` is unique, so setting a variable twice updates it. The
container queue uses a dedupe key so enqueuing the same deployment twice returns the
existing job.

**13. What is *not* idempotent, and is that right?**
Deployments. A deploy is an event, not a desired state — two clicks are two builds. Guarding
against that is `assertNoActiveDeployment`, not deduplication.

**14. How do you version an API like this?**
`/api/v1` in the path. Boring, visible in logs, trivial to route by prefix. Header
versioning is nicer in theory and worse in practice for a single consumer.

## Design and trade-offs

**15. Where does tenancy get enforced?**
In the SQL `WHERE` clause: `JOIN projects p ON p.project_id = s.project_id AND p.user_id = $n`.
A wrong id returns 404, not a 403 that confirms the row exists.

**16. Why not middleware that loads the resource and checks `owner_id`?**
That works too, but it is one forgotten call away from a leak. Putting ownership in the
query makes forgetting impossible — the row simply is not returned.

**17. How would you add team/organisation support with minimal disruption?**
Add `org_id` alongside `user_id`, make repositories take an `actor` (user + org context)
instead of a `userId`, then have the ownership clause check membership. The route layer does
not change because it already passes an opaque actor id.

**18. What's the difference between `provider` and `deployTarget` in `service_config`, and
why does that distinction exist?**
`provider` is the *environment* name (production/preview, also used as Azure's slot). 
`deployTarget` selects the *provider* (vercel/render/…). They read alike and mean nothing
alike, which the code comments call out because conflating them was a real bug.

**19. How do you avoid the "one huge JSONB column" smell?**
`service_config` holds only provider-specific settings and view state (canvas position,
links). Anything queried, joined or constrained gets its own column. The pressure valve is
named and documented; it is not the default place to put data.

**20. What happens if two requests PATCH the same service simultaneously?**
Last write wins at column level. For `service_config` that is dangerous, because the API
replaces the whole object: a partial write erases other keys. The mitigation is that
read-modify-write happens in one place (the agent's `update_service` op, and the canvas
settings tab), and the canvas position is the only frequently-racing key.

**21. Where would you add optimistic concurrency, and how?**
On `services` and `service_config`: an `updated_at` precondition (`If-Unmodified-Since`
semantics) or a monotonic `version` column, returning `409 STALE_WRITE`. The canvas drag is
the case that actually needs it.

**22. How do you handle a provider that returns a 200 with an error body?**
Adapters normalise: `status()` returns `{ status, url, errorMessage }` regardless of the
provider's shape. The rest of the system only sees our vocabulary.

**23. What's your policy on forwarding third-party error messages?**
Forward when the provider's words are more actionable than ours and contain no secrets; the
error handler's `authored` rule implements exactly that.

**24. How does the server know a deployment finished?**
Pull or push, per provider. External providers: `syncDeployment` polls `adapter.status()`.
Container target: the worker POSTs to `/api/v1/internal/deployments/:id/status`, because
polling Docker on someone else's host is not possible.

**25. Why call back to `127.0.0.1` for mutations instead of importing the modules?**
One code path serves the canvas, MCP and the agent, so an op cannot behave differently based
on who asked. The cost is an HTTP hop and a minted token; the benefit is that every
authorisation and validation check runs.

**26. What would you change if the API had to run 20 instances?**
Nothing structural: it is stateless. Two things would need attention — in-flight SSE turns
(they pin a connection, so the load balancer needs generous timeouts, but state is in
Postgres so any instance can resume), and the container queue depth reporting.

**27. How do you stop a single client from exhausting the model budget?**
Today: only `recursionLimit: 40` per turn. Proper answer: per-user token budget in the
thread record, checked in `agent` before each model call.

**28. What is the difference between a 409 and a 422 in this API, and do you use both?**
409 for a state conflict (`SERVICE_NOT_DEPLOYED`, duplicate name); 422 is not used — a
validation failure is 400 with a field path. Consistency beats REST purity here.

## Harder / probing

**29. There's no build step on the backend. What do you give up?**
No TypeScript on the server, no macro/transform layer. In exchange: no compile step in dev
(`node --watch`), stack traces that match the source, and no source maps to ship wrong.

**30. How do you keep `AGENT_LOG_LEVEL` from leaking secrets?**
`log.js` has an allow-list for loggable values and a `fingerprint()` (sha256 prefix) for
keys, so two tokens can be compared without either appearing.

**31. A user reports "deploy does nothing". What are your first three checks?**
(1) deployment rows for the service — is there a `queued` row that never advanced?
(2) provider connection status — `revoked`/`error` returns a distinct code;
(3) `config_snapshot.provider.deploymentId` — absent means the provider call never
succeeded.

**32. How would you add pagination without breaking existing clients?**
Cursor pagination on `(created_at, id)`, returning `nextCursor`; treat an absent cursor as
page one, so old clients keep working by ignoring the extra field.

**33. What is your retry policy for provider calls?**
Only for idempotent reads (status/logs). Writes are not retried blindly — a duplicate Vercel
deployment is a real deployment. Container deploys get their retry through the queue's
dedupe key plus `retry_count`.

**34. How do you test a route without a database?**
Stub `fetch`/the repository at the module boundary and assert on the emitted events. The
agent suite does this for the executor; the ops tests drive `applyOps` against a stubbed
control API, asserting the exact request bodies.
