# 02 — Control Plane LLD

`mern_backend` — Node 25, Express 4, ESM (`"type": "module"`), no transpiler, no
framework beyond Express. ~110 source files. Stateless: every fact is in Postgres.

## 1. Boot sequence

```
src/server.js
  └─ createApp()                     app.js
       ├─ env validation             config/env.js (zod, fail fast)
       ├─ helmet, cors, json, cookie
       ├─ route mounts               (§3)
       └─ error handler + 404        middleware/error.js
  └─ ensure*() self-healing DDL      modules/agent/repository.js, others
  └─ listen(PORT)
```

`config/env.js` is the single contract with the environment. It parses `process.env`
with zod and throws at boot rather than at request time. Two deliberate details:

- **Blank means unset.** `withoutBlanks()` strips empty strings before parsing, because
  `KEY=` in a `.env` is an empty string, not an absent variable, and a blanked optional
  field should disable a feature rather than crash the boot.
- **Optional features are genuinely optional.** The agent exposes nothing and returns
  `501 AGENT_NOT_CONFIGURED` unless `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`
  and a key/token are all present.

```js
agentConfigured = endpoint && deployment && (apiKey || adToken)
```

## 2. Middleware order (and why it is this order)

| # | Middleware | Reasoning |
|---|---|---|
| 1 | `trust proxy` | before rate limiting, or every client shares the proxy's IP and one bucket |
| 2 | `helmet()` | headers on every response, including errors |
| 3 | `cors({ origin: FRONTEND_URL, credentials: true })` | cookie auth requires an exact origin and `credentials` |
| 4 | `express.json({ limit: '100kb' })` | caps body size; a canvas snapshot does not need more |
| 5 | `cookieParser()` | JWT rides in an httpOnly cookie |
| 6 | rate limit on `/api/v1/auth` only | login is the brute-forceable surface; 120 requests / 15 min |
| 7 | routes (`requireAuth` per router) | auth is explicit per mount, not global — `/auth/*` must stay open |
| 8 | error handler | last, and the only place that decides what a client may see |
| 9 | `notFound` | uniform `{error:{code,message}}` for unknown paths |

## 3. Route surface

All under `/api/v1`. Source of truth: `src/app.js`.

| Mount | Module | Purpose |
|---|---|---|
| `/auth` | `modules/auth` | GitHub OAuth start/callback, logout, `me` |
| `/connections/{render,railway,cloudflare}` | provider connection routes | connect one provider account |
| `/cloudflare` | `modules/cloudflare/catalog` | catalog of 18 resource kinds, capability checks |
| `/connections` (`/integrations` alias) | `modules/connections` | list/delete provider connections |
| `/deploy-targets` | `modules/targets` | which providers a service type may deploy to |
| `/projects` | `modules/projects` | CRUD, ownership-scoped |
| `/projects/:projectId/services` | `modules/services` | CRUD, canvas position, config |
| `/projects/:pid/services/:sid/deployments` | `modules/deployments` | trigger, list, status, logs, cancel |
| `.../env` | `modules/envvars` | env var CRUD (values encrypted) |
| `.../database` | `modules/database` | provision/inspect a database resource |
| `.../detect` | `modules/detect` | infer commands from the repo |
| `/projects/:pid/cloudflare/resources` | `modules/cloudflare/resources` | provision/import Cloudflare resources |
| `.../links` | `modules/links` | wire two services, list/delete links |
| `/deployments` | `modules/deployments` | cross-project deployment list |
| `/agent` | `modules/agent` | threads, message (SSE), resume (SSE) |
| `/internal` | `modules/internal` | worker → control plane status reporting |

Two naming traps worth remembering:

- `service_config.provider` is the **environment** name (production/preview), while
  `service_config.deployTarget` selects the **provider**. The code comments call this
  out because the two read alike and mean nothing alike.
- `provider_connections.provider_type` is the vendor; a *service* has no
  `provider_connections` row of its own — it inherits through the deployment.

## 4. Module anatomy

Every feature module repeats the same five files. This is the pattern to follow when
adding one:

```
modules/<name>/
  routes.js       HTTP shell: parse → validate → call service → respond
  service.js      business logic + provider calls (only some modules)
  repository.js   SQL, and nothing else
  __tests__/      node:test files, no framework
```

Rules the code actually follows:

- **Routers never run SQL.** `routes.js` calls `repository.js` or `service.js`.
- **Repositories never throw HTTP concepts.** They return rows or throw with
  `err.status`/`err.code`; the error handler maps that.
- **Validation is declarative.** `middleware/validate.js` applies a zod schema to
  body/query/params and produces a `400 VALIDATION_ERROR` with a field path.
- **Async is wrapped.** `asyncHandler` forwards rejections to Express, since Express 4
  does not await handlers.

```js
router.get('/', validate(querySchema, 'query'), asyncHandler(async (req, res) => {
  res.json({ services: await listServices(req.userId, req.params.projectId) });
}));
```

## 5. Error contract

One shape everywhere:

```json
{ "error": { "code": "SERVICE_NOT_DEPLOYED", "message": "\"web-3\" has no live URL yet — …" } }
```

`middleware/error.js` decides what is safe to return:

- **Authored errors** carry a numeric `status` set at throw time. Their message is
  written for the client and is returned verbatim — including 502s that forward a
  provider's own explanation, because a provider's words are more useful than ours.
- **Unexpected errors** (pg errors, `TypeError`) return `INTERNAL_ERROR` and nothing
  else. The stack and SQLSTATE are logged server-side only.

Codes that carry a specific meaning to a caller:

| Code | Status | When |
|---|---|---|
| `UNAUTHORIZED` / `FORBIDDEN` | 401/403 | no or invalid session; not the owner |
| `VALIDATION_ERROR` | 400 | zod rejection, with `path` |
| `NOT_FOUND` | 404 | row absent *or* owned by someone else |
| `CONFLICT` / `IMMUTABLE_FIELD` | 409/400 | duplicate name; `serviceType` change |
| `SERVICE_NOT_DEPLOYED` | 409 | linking to a service that never deployed |
| `PROVIDER_ERROR` | 502 | provider rejected the call |
| `GITHUB_UNAUTHORIZED` | 401 | stored GitHub token revoked → reconnect |
| `AGENT_NOT_CONFIGURED` | 501 | model credentials absent |
| `INTERNAL_ERROR` | 500 | anything unhandled |

## 6. Authentication

```
GET /auth/github            → 302 to GitHub with state (CSRF nonce)
GET /auth/github/callback   → exchange code → fetch user → upsert users
                               encrypt token → users.user_github.access_token_ref
                               sign JWT {uid, scope:'session'} → httpOnly cookie
request with cookie         → requireAuth → req.userId
```

Three token kinds, all signed with `JWT_SECRET`, differing by `scope` and lifetime:

| Scope | TTL | Who uses it |
|---|---|---|
| `session` | cookie lifetime | browser |
| `agent` | 10–15 min | agent executor and the detect tool (loopback HTTP) |
| `mcp` | 15 min | MCP server when it calls the API |

A scoped token can only do what its scope allows, so a leaked agent token expires in
minutes and cannot mint another.

## 7. Configuration surface

`config/env.js` groups what the system needs:

```
core        PORT, NODE_ENV, DATABASE_URL, FRONTEND_URL, JWT_SECRET, TOKEN_ENCRYPTION_KEY, TRUST_PROXY
github      GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_REDIRECT_URI
providers   VERCEL_*, RENDER_*, RAILWAY_*, CLOUDFLARE_*, AZURE_*
agent       AZURE_OPENAI_* (endpoint, deployment, key/ad-token, api-version,
            reasoning effort, responses-api switch), MCP_URL, AGENT_LOG_LEVEL
containers  CMS_URL, CMS_TOKEN / queue URLs
```

Everything non-core is optional and feature-gated. `.env.example` is written so that a
straight copy boots: optional blocks are commented out, because `KEY=` (blank) is a
string that fails `.url()` validation unless `withoutBlanks` removes it.

## 8. Concurrency and idempotency

- **Deployments are not idempotent by design** — each POST creates a row, because a
  deploy is an event, not a desired state. `cancel_deployment` and status polling make
  repeated clicks safe rather than deduped.
- **Agent approvals are idempotent** where it matters: LangGraph's checkpointer resumes
  with the same `thread_id`, and `apply` is reachable only after the interrupt.
- **Canvas writes are last-write-wins** on `service_config`; the canvas position is
  low-value data and conflict resolution would cost more than it is worth.
- **Env var writes are upserts** keyed on `(service_id, key)`, so setting the same
  variable twice updates rather than duplicating.

## 9. Where the agent lives in the process

The harness runs **inside** the API process, not as a separate service. It reuses the
JWT secret, the pool and the module code, and it calls back into itself over
`127.0.0.1:PORT` for mutations. Consequences:

- one deploy unit, one env file, one log stream;
- a long model turn occupies an Express request — acceptable because it is SSE and the
  client expects a slow response;
- scaling the API scales the agent identically, but a thread is pinned to one instance
  only for the duration of a turn (state is in Postgres, so any instance can resume).
