# 04 — Deployment Pipeline LLD

`modules/deployments/service.js` (744 lines) is the heart of the product: it takes a
service row and turns it into a running build somewhere else. Everything else in the
codebase exists to configure this.

## 1. The provider registry

Every provider is a directory under `integrations/providers/`, registered once at boot
in `integrations/index.js`:

```js
registerProvider({
  providerType: 'vercel',
  requiresConnection: true,                 // needs a per-user credential?
  supportedServiceTypes: ['frontend'],
  createAdapter: createVercelAdapter,
  isConfigured: (…) => boolean,             // for keyless targets (container)
  label, description, summaryLine,
});
```

| Provider | Service types | Connection | Build runs |
|---|---|---|---|
| `vercel` | frontend | per-user token | on Vercel |
| `render` | backend | per-user API key | on Render |
| `railway` | backend | per-user token | on Railway |
| `cloudflare` | frontend (+ resources) | per-user token | on Cloudflare Pages |
| `azure` | backend | subscription + ACR | Azure Container Apps |
| `container` | backend | none (self-hosted) | on this host, via the queue |

The registry answers three questions the rest of the code asks constantly:

```js
targetForService(service)              // which provider will this deploy to?
allowedTargetsForServiceType(type)     // what may the UI/agent offer?
isAllowedTarget(type, target)          // is this combination legal?
providerChoiceOf(service)              // deployTarget / provider / default
```

Two registration details that matter:

- **`requiresConnection: false`** exists so the self-hosted container target can appear
  in the UI without a credential. `isConfigured()` gates it at runtime.
- **`supportedServiceTypes` is enforced at the registry, not the route.** A `database`
  node can never reach `triggerDeployment`, because nothing can target it.

## 2. `triggerDeployment` — step by step

```
POST /projects/:pid/services/:sid/deployments
```

| # | Step | Why it is here |
|---|---|---|
| 1 | `getOwnedService` | joins `projects.user_id` — a wrong id is a 404, not someone else's service |
| 2 | `resolveTarget(userId, service)` | picks the adapter and the user's connection for it |
| 3 | `assertNoActiveDeployment(serviceId)` | one in-flight deploy per service; two would race on the same provider project |
| 4 | Load GitHub token, `github.repo`, `github.commits(branch, 1)` | the commit is resolved **before** anything is written, so `commit_sha` is never null and a dead branch fails early |
| 5 | Build `config_snapshot` | freeze env keys, git source, service settings, provider — history must not move when the service is edited |
| 6 | `createDeployment(status='queued')` | the row exists **before** the side effect: a crash leaves a visible `failed` row, not a phantom build |
| 7 | `refreshUrlLinks(userId, projectId, serviceId)` | re-read every linked provider URL and rewrite the consumer's env var — before the env is read, because the build is about to freeze it |
| 8 | `loadEnvForDeploy(serviceId)` | decrypt env vars into memory for this call only |
| 9 | `adapter.ensureProject(...)` | create-or-find the provider-side project/service; returns `{ id, name, createdNow, settings }` |
| 10 | `linkServiceConnection(...)` | remember which account owns this target for future deploys |
| 11a | container: `deployToContainer(...)` | enqueue a job and return — the worker takes over |
| 11b | external: `adapter.syncEnv(...)` | push env vars **before** the build starts |
| 12 | `adapter.deploy(...)` | kick off the build; store the provider-side id in the snapshot |
| 13 | `patchDeployment(status, url, providerRef)` | record what the provider said |

Two steps deserve a longer note.

**Step 7 is not an optimisation.** `VITE_*`, `NEXT_PUBLIC_*` and `REACT_APP_*` are
inlined by the bundler at build time. Whatever is in `environment_vars` at that instant
is baked into the artifact for its whole life. Re-resolving links here means a backend
that was deployed (or moved domain) after the edge was drawn is picked up, instead of
quietly shipping a dead API URL that only fails in the browser.

**Step 11b fails the deploy on purpose.** Pushing env vars is not best-effort: shipping
without the variables the user configured produces an app that starts and then
malfunctions, which is worse than a red build. The one exception is `createdNow`:
Render and Railway accept variables in their create call, so the adapter skips a second
push it already made.

## 3. The adapter interface

Every adapter implements the same shape, so `triggerDeployment` never branches on
provider name:

```js
adapter = {
  ensureProject(input) -> { id, name, createdNow, settings, railway? },
  syncEnv({ projectId, vars, context, createdNow }) -> void,
  deploy({ projectId, ref, … }) -> { deploymentId, url?, status },
  status(deploymentId, providerRef) -> { status, url, errorMessage?, logs? },
  logs(deploymentId, providerRef) -> string,
  cancel(deploymentId, providerRef) -> void,
}
```

What each adapter actually does with that:

| Adapter | `ensureProject` | `deploy` | `status` |
|---|---|---|---|
| Vercel | create/patch the Vercel project (framework, install/output commands, root) | create a deployment for the commit | GET deployment, map `BUILDING/ERROR/READY` |
| Render | create a service from the repo (needs env vars at creation — the first build starts immediately) | trigger deploy | GET deploy status |
| Railway | create service + environment; ids written back into `service_config` | trigger deploy | filter deployments by project + environment + service |
| Azure | resource group + ACR + Container App under the subscription | build/push image, update app revision | revision status |
| Cloudflare | Pages project; resources are provisioned separately | create pages deployment | deployment stages |
| Container | no project at all | enqueue job on Redis | **push, not pull** (§5) |

Provider-side ids are remembered in `service_config` (`render.serviceId`,
`railway.environmentId`, …) so a later deploy addresses the same object rather than
matching by name — the user may rename it in the provider's dashboard, and a name
lookup would create a duplicate service.

## 4. Status synchronisation

Two directions, chosen per provider:

```
external providers (pull)        container target (push)
────────────────────────         ────────────────────────
GET status → syncDeployment      worker POSTs /api/v1/internal/deployments/:id/status
```

`syncDeployment(userId, row)`:

- returns immediately if the status is terminal or there is no provider deployment id;
- **skips the container provider entirely** — polling a container id at Vercel would
  404 and wrongly mark the deployment failed;
- degrades silently if the connection was disconnected mid-flight, leaving the row
  untouched rather than rewriting history;
- writes only when something changed (`status`, `url` or `errorMessage`), so a poll
  loop does not generate write traffic.

Statuses are the provider's words mapped onto ours:

```
queued → validating → building → deploying → healthy
                                        ↘ failed
healthy → rolling_back → rolled_back          queued → cancelled
```

`isTerminal()` is what protects clients from polling forever.

## 5. The container path

```
deployToContainer()
  findRunningContainerDeployment(serviceId)   → what is currently serving?
  buildDeploymentJob({ deploymentId, service, parsed, commitSha, branch, envVars, supersedes })
  adapter.deploy(job)                          → Redis queue
  patchDeployment(status, { jobId, queueDepth, duplicate, supersedes })
```

Design points:

- **`supersedes`** names the running deployment so the worker can stop it only after the
  new one is healthy. A failed build therefore leaves the old version serving.
- **The job id is our own `deployment_id`**, so there is no separate provider-side id to
  reconcile.
- **`duplicate`** comes from the queue's dedupe key: enqueuing the same deployment twice
  returns the existing job instead of building twice.
- **`queueDepth`** is surfaced in the snapshot so the UI can say "3 jobs ahead of you".
- **Progress is reported back** over `POST /api/v1/internal/deployments/:id/status`, an
  internal-only route (`/api/v1/internal`), with `recordWorkerStatus()` translating the
  worker's report into a `patchDeployment`.

## 6. Logs, cancel, teardown

| Function | Behaviour |
|---|---|
| `getDeploymentLogs` | returns stored rows if present, otherwise asks the provider live; container logs come from the worker |
| `cancelDeployment` | asks the adapter to cancel, then sets `cancelled`; a container job is cancelled through the queue |
| `teardownServiceContainers` | called when a service is deleted, so a deleted node does not keep running on the host |
| `getLatestCommit` | used by the UI and by the agent's `get_latest_commit` tool |

## 7. Failure handling philosophy

| Situation | Behaviour |
|---|---|
| Branch has no commits | `400 BRANCH_EMPTY` before any row is written |
| GitHub token revoked | `401 GITHUB_UNAUTHORIZED` with a reconnect hint |
| Provider rejects the build | deployment `failed`, provider message forwarded verbatim |
| Env sync fails | deploy fails — no silent partial config |
| Worker never reports | row stays `queued`; the queue depth makes a stuck job visible |
| Concurrent deploy attempt | rejected by `assertNoActiveDeployment` |

The rule behind all of these: **a failure must leave a row that explains itself.**
Nothing here swallows an error into a 500 with no record.

## 8. What an interviewer should notice

1. The pipeline is a **saga with compensation points**, not a transaction: it spans an
   external system that cannot join a Postgres transaction. Hence the row-first ordering,
   the frozen snapshot and the explicit `supersedes`.
2. Provider variability is isolated in the adapter, but not hidden: the container path is
   genuinely different (push vs pull), and the code names that difference instead of
   pretending one interface covers it.
3. Build-time inlining is the single most consequential detail in the whole design. Every
   ordering decision in `triggerDeployment` traces back to it.
