# 01 — High-Level Design

## 1. What SHIPYARD is

A self-hosted deployment platform. You draw your system on a canvas — a frontend, an
API, a database, a bucket — and SHIPYARD deploys each node into a cloud account *you*
already own, then wires the nodes together by delivering URLs and connection strings
into environment variables.

The problem it solves: "I have five accounts on five dashboards and I copy URLs between
them by hand." SHIPYARD keeps the graph, the credentials and the deployments in one
place, and makes the wiring a first-class object instead of a habit.

Three claims define the product:

1. **You own the infrastructure.** No SHIPYARD-hosted runtime holds your app. Credentials
   are per-user, encrypted, and used on request.
2. **The graph is the source of truth.** Deploying follows what the canvas says.
3. **An agent operates it.** You can ask for a change in words; it proposes a diff, you
   approve, it applies. Nothing mutating happens without approval.

## 2. System in context

```
                    ┌──────────────────────────────────────────────┐
    Browser ───────▶│  frontend (React 19 + Vite, :5173)           │
                    │  canvas · projects · settings · agent dock   │
                    └───────────────┬──────────────────────────────┘
                                    │ HTTPS, JSON + SSE, httpOnly cookie
                                    ▼
                    ┌──────────────────────────────────────────────┐
                    │  control plane (Express 4, :3001)            │
                    │  auth · projects · services · deployments    │
                    │  links · envvars · detect · agent · internal │
                    └──┬──────────┬───────────┬────────────────────┘
                       │          │           │
              ┌────────▼───┐ ┌────▼─────┐ ┌───▼──────────────┐
              │ PostgreSQL │ │  Redis   │ │  MCP server      │
              │ 12 tables  │ │ job queue│ │  (:3002 / stdio) │
              └────────────┘ └────┬─────┘ │  25 tools        │
                                  │       └───┬──────────────┘
                    ┌─────────────▼──────┐    │ JSON-RPC over HTTP
                    │ deployer (Python,  │    │ or stdio, per-request
                    │ FastAPI worker)    │    │ bearer token
                    └─────────┬──────────┘    │
                              │ docker/k8s  │
                    ┌─────────▼──────────┐    │
                    │ CMS (Python,       │◀───┘
                    │ FastAPI + queue)   │
                    └─────────┬──────────┘
                              │
      ┌───────────────────────┼────────────────────────────┐
      ▼            ▼          ▼          ▼                 ▼
   Vercel       Render     Railway   Cloudflare         Azure
 (frontends)  (backends)  (backends) (Pages/Workers/   (Container
                                       R2/KV/D1)        Apps, ACR)
```

The control plane is the only component that holds credentials and the only one the
browser talks to. Everything else is either a data store or an outbound integration.

## 3. Containers (deployable units)

| Container | Language / stack | Responsibility | State |
|---|---|---|---|
| `frontend` | React 19, Vite 8, TS, @xyflow/react, three | UI: canvas, panels, agent dock, landing page | none (static) |
| `mern_backend` | Node 25, Express 4, ESM, pg, zod | API, auth, orchestration, agent harness, detection | none (all in Postgres) |
| `mcp_server` | Node, `@modelcontextprotocol/sdk` | 25 tools over MCP, stdio + streamable HTTP | none |
| `container_management` (CMS) | Python 3.11, FastAPI | homelab/Azure container operations, job queue producer | Redis |
| `container_deploy` (deployer) | Python 3.11, FastAPI | claims jobs, builds/deploys containers, reports status | Redis + Docker/K8s |
| `redis` | Redis 7 | job queue, dedupe keys, supersede keys | yes |
| `postgres` | Postgres 16 | 12 tables: users, projects, services, deployments, … | yes |

`mern_backend` is stateless: any instance can serve any request because every fact
lives in Postgres. That is what makes the API horizontally scalable and the agent
resumable.

## 4. The four flows

### 4.1 Authorised read (canvas load)

```
Browser GET /api/v1/projects/:id/services  (cookie)
  → requireAuth: verify JWT → req.userId
  → services/repository.listServices(userId, projectId)
      SELECT ... FROM services s JOIN projects p ON p.project_id=s.project_id
      WHERE s.project_id=$1 AND p.user_id=$2      ← tenancy in the WHERE clause
  → serializeService: redact secret-looking keys in service_config
  → 200 { services: [...] }
```

Tenancy is not a middleware afterthought: every query joins ownership, so a wrong
project id returns 404 rather than someone else's data.

### 4.2 Deploy

```
POST /projects/:pid/services/:sid/deployments
  → resolveTarget(userId, service)         pick provider from service_config
  → adapterForDeployment(userId, provider) decrypt that user's provider connection
  → INSERT deployments (status='queued')   row exists before any provider call
  → re-resolve linked URLs into env vars   because VITE_* are inlined at build time
  → provider.createDeployment(...)         Vercel/Render/Railway/Cloudflare/Azure
     or enqueue a job (container path → Redis → deployer worker)
  → UPDATE status='building'
  → later: syncDeployment polls the provider, updates status + url + logs
```

Two properties matter: **the row is written before the side effect** (so a crash leaves
a visible `failed` deployment, not a silent one), and **the environment is snapshotted
into `config_snapshot`** (so a later edit cannot rewrite history).

### 4.3 Wiring

```
POST /projects/:pid/services/:sid/links { providerServiceId }
  → valueFor(userId, providerService, kind)
      database → connection string from project_resources
      resource → Cloudflare env map from the resource's metadata
      url      → the provider's live deployment URL (409 if never deployed)
  → INSERT/UPDATE environment_vars on the consumer (value encrypted, sensitive per kind)
  → record the link in consumer.service_config.links
```

A link is not a foreign key. It is a *rendered value* plus a record of where it came
from, because the artifact needs the literal string, and the UI needs the provenance.

### 4.4 Agent turn

```
POST /api/v1/agent/threads/:id/message  (SSE)
  → runTurn(): LangGraph StateGraph
       agent ──tool_calls──▶ tools ──▶ extractPlan ──plan──▶ review ══interrupt══▶ apply
         ▲                    │                              │
         └──── no plan ───────┘                              └── declined ──▶ rejected
  → events: meta · token · node · tool · interrupt · done · error
  → on approval: applyOps() replays the ops over HTTP to 127.0.0.1:3001
```

The agent has **no write access**. Its only mutating verb is `propose_plan`, which
writes nothing; `apply` runs downstream of the interrupt, so approval is structural
rather than promised in a prompt.

## 5. Why these boundaries

| Decision | Alternative rejected | Reason |
|---|---|---|
| Postgres for everything durable | separate config store / Redis state | one transaction can cover service + env var + link; no two-store consistency problem |
| Loopback HTTP for agent writes | importing service modules into the harness | an op behaves identically whether it came from canvas, MCP or agent — one code path, one set of checks |
| Provider adapters behind one interface | if/else on provider inside the service | adding Railway was a new directory, not an edit to five files |
| Links render values eagerly | resolve at read time | builds inline `VITE_*`; the artifact must contain the literal URL |
| AES-256-GCM at rest for every secret | rely on DB access control | a stolen backup or a `SELECT *` should not yield usable tokens |
| Agent proposes, human approves | agent applies directly | irreversible actions (deploy, teardown) deserve a human gate; also makes the transcript auditable |
| SSE from the API, not WebSocket | WebSocket | one-way stream, survives proxies, no separate server, and `fetch` + POST + abort works |

## 6. Non-functional characteristics

| Aspect | Today | Ceiling / next step |
|---|---|---|
| Auth | GitHub OAuth → JWT cookie; agent/MCP use short-lived scoped JWTs | OIDC/SAML for teams |
| Secrets | AES-256-GCM, `enc:v1:<iv>:<tag>:<ciphertext>` | KMS-backed envelope encryption |
| Tenancy | ownership in every WHERE clause | row-level security |
| Deploy latency | provider-bound (seconds to minutes) | unchanged; it is someone else's build |
| Agent latency | one model turn per step; reads are loopback | caching project state per thread |
| Failure visibility | deployment rows + events + logs; agent error codes | provider log persistence (currently fetched live) |
| Scaling | stateless API, Postgres bottleneck | read replicas, queue for deploy fan-out |
| Migrations | `schema.sql`, idempotent DDL, applied by hand | a real migration runner (`02` §7) |

## 7. Failure modes and what they look like

| Failure | Visible as | Recovery |
|---|---|---|
| Provider token revoked | `GITHUB_UNAUTHORIZED` / provider 401 with a reconnect hint | user reconnects; retry |
| Provider build fails | deployment `failed` + provider logs | fix config; `detect_commands` suggests it |
| Link to undeployed service | `409 SERVICE_NOT_DEPLOYED` naming the service | deploy first; ordering now prevents it |
| Agent model unreachable | SSE `error` with code (`AZURE_UNAUTHORIZED`, `RATE_LIMITED`, …) and a hint | fix credentials; UI shows the hint |
| MCP unreachable | `tools.ready degraded=true`, prompt switches to blind mode | start MCP or unset `MCP_URL` (stdio fallback) |
| Redis down | container jobs cannot be enqueued | non-container providers unaffected |
| Postgres down | everything 500s | nothing works; it is the system of record |

## 8. Reading the rest of this handbook

- `02`–`06` are the control plane, data, pipeline, wiring and detection details.
- `07`–`08` are the agent and MCP layers.
- `09`–`10` are the client and the runtime.
- `interview/` turns each of these into questions with answers.
