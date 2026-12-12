# 10 — Runtime & Infrastructure LLD

Two halves: the Node/React stack that is the product, and the Python services that drive
containers on a host you own.

## 1. Local stack (`docker-compose.yml`)

```
docker compose up -d --build                    frontend + control API
docker compose --profile containers up -d       + redis + CMS (queue producer)
container_deploy/docker-compose.yml             the worker, on a Linux host
```

| Service | Image / build | Port | Profile | Role |
|---|---|---|---|---|
| `backend` | `./mern_backend` | 3001 | default | control plane |
| `frontend` | `./frontend` (nginx) | 5173 | default | static SPA + `/api` proxy |
| `redis` | `redis:7-alpine` | 6379 | `containers` | the job queue |
| `cms` | `./container_management` | 8000 | `containers` | enqueues build/run jobs |
| worker | `container_deploy/` | — | separate compose | drains the queue, drives Docker |

Design choices worth defending:

- **Secrets are not duplicated into compose.** Each service reads the `.env` it already
  had (`mern_backend/.env`, `container_management/.env`); compose overrides only values
  that must change inside the container network (a `localhost` in a `.env` means "this
  container", not "my laptop").
- **`NODE_ENV` drives `secure` on the session cookie.** Over plain `http://localhost` a
  `Secure` cookie is dropped by the browser, which looks exactly like "login does nothing".
- **The worker is deliberately not in this compose file.** It drives the host's Docker
  daemon and needs host networking, which Docker Desktop on macOS/Windows does not
  provide. It lives in `container_deploy/docker-compose.yml` for a Linux host.
- **Logging is bounded** (`max-size: 20m`, `max-file: 5`) so a chatty container cannot fill
  a disk.

## 2. CMS — Container Management Service

Python 3.11, FastAPI, pydantic settings. It is the **producer** side of the container
queue: it turns a deployment request into a job and reports queue depth.

```
main.py       FastAPI app: /health, /ready, /queues, enqueue deployment, enqueue deletion,
              worker callback
jobqueue.py   JobQueue: enqueue + dedupe + supersede bookkeeping
backends.py   QueueBackend protocol → TcpBackend (redis://) | RestBackend (Upstash REST)
models.py     pydantic request/response models
security.py   bearer auth between control plane and CMS
config.py     settings
```

### 2.1 Queue backend abstraction

```python
class QueueBackend(Protocol):   # TcpBackend | RestBackend
```

Two implementations exist because the deployment target may reach Redis over TCP
(`redis://`) or only over HTTPS (Upstash REST). The rest of the code depends on the
protocol, not on which one is configured.

### 2.2 Three keys per job

```python
_job_id(deployment_id)      # the job's identity
_dedupe_key(deployment_id)  # enqueue twice  → the same job
_supersede_key(deployment_id) # which running container this job replaces
```

- **Dedupe** makes a double-click or an agent retry harmless.
- **Supersede** is the zero-downtime rule: the worker stops the *old* container only
  after the new one is healthy. A failed build therefore leaves the previous version
  serving.
- `take_supersede` / `drop_supersede` are explicit because the supersede record must be
  consumed exactly once.

### 2.3 Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health`, `/ready` | liveness vs readiness (readiness pings the queue) |
| `GET` | `/queues` | depths for both queues, surfaced in the UI as "N jobs ahead" |
| `POST` | enqueue deployment | build + run, optionally replacing a running one |
| `POST` | enqueue deletion | teardown |
| `POST` | worker callback | the worker reporting an outcome |

Every unexpected exception is caught by an app-level handler that returns a structured
error, so the control plane never has to parse an HTML traceback.

## 3. Deployer — the worker

Python, FastAPI, `app/worker.py` (`DeploymentWorker`), routers `deployments` and `workers`,
`middleware/auth.py` for bearer auth, `logging_config.py` for structured logs.

```
POST /execute                      → 202, claim a job
GET  /{deployment_id}              → job status
POST /{deployment_id}/cancel       → cancel
POST /{deployment_id}/retry        → retry (increments retry_count)
GET  /{deployment_id}/logs         → worker logs
POST /{deployment_id}/events       → append a lifecycle event
```

Responsibilities:

1. claim a job from the queue (dedupe already applied upstream);
2. clone the commit, build the image, run the container with the env vars and ports from
   the job payload;
3. health-check, then retire the superseded container;
4. report status back to the control plane (`/api/v1/internal/deployments/:id/status`).

The control plane never polls a container deployment (`syncDeployment` returns early for
`providerRef.type === 'container'`): container status is **push**, because polling Docker
on someone else's host is not a thing this process can do.

## 4. Azure Container Apps path

The `azure` provider adapter is the other container route, and it is a cloud provider
rather than a local one:

```
resource group  →  Azure Container Registry (image push)  →  Container App (revision)
```

It uses `service_config.azure` (`port`, `serviceKind: container_apps`) and the
subscription selected per user (`list_azure_subscriptions`, `select_azure_subscription`).
Credentials live in `provider_connections.credentials_ref`, encrypted like every other
secret.

## 5. Networking and trust boundaries

```
browser ──(cookie, CORS exact-origin)──▶ frontend/API
API ──(scoped JWT, loopback)──▶ MCP server (optional HTTP transport)
API ──(user bearer)──▶ provider APIs
API ──(service token)──▶ CMS
CMS ──▶ Redis ──▶ worker ──▶ Docker daemon (host root equivalent)
worker ──(scoped token)──▶ API /internal
```

Trust notes:

- `MCP_HOST` defaults to `127.0.0.1`; the MCP server is not meant to be public.
- `/api/v1/internal` is the worker's channel and is authenticated separately from user
  sessions.
- Anything that can talk to the Docker daemon is root-equivalent on that host — which is
  exactly why the worker is deployed separately from the public API.

## 6. Operational posture

| Concern | Today |
|---|---|
| Config | one `.env` per service, zod/pydantic validated at boot, fail fast |
| Health | `/health` (API), `/health` + `/ready` (CMS), `/health` (MCP) |
| Logs | JSON-ish structured lines; compose-bounded rotation |
| Backups | Postgres is the only system of record (Neon in deployment) |
| Migrations | `schema.sql`, idempotent, applied by hand |
| Secrets at rest | AES-256-GCM in Postgres; env for the encryption key itself |
| Scaling | API/frontend stateless → horizontal; worker is the concurrency limit for containers |

## 7. Known gaps to name honestly

1. **No migration runner.** `IF NOT EXISTS` covers creation, not alteration; widening a
   CHECK is a manual procedure.
2. **No queue for provider deploys.** A burst of deploys is N concurrent provider calls;
   only container deploys are queued.
3. **No metrics endpoint.** Observability is logs plus deployment rows, no Prometheus/OTel.
4. **Worker is single-host.** Container capacity is one machine; the queue makes that
   visible (queue depth) rather than fixing it.
