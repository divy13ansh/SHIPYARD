# SHIPYARD — Architecture & Interview Handbook

Everything about how this project works, written from the source in this repository,
plus the interview questions a project of this shape attracts.

Two halves:

- **Architecture** (`01`–`10`): high-level design, then a low-level design for each
  part, accurate to the code as it exists today.
- **Interview** (`interview/`): question banks by area — backend, data, security,
  deployments, frontend, AI agents, product, engineering, system design, plus rapid
  fire. Each question carries the answer a strong candidate gives, and where
  relevant the answer that is *specific to this codebase*.

---

## Read in this order

| # | Document | Answers |
|---|---|---|
| 01 | [High-Level Design](./01-hld.md) | What is this system, what are its containers, how does a request travel, what are the trade-offs |
| 02 | [Control Plane LLD](./02-lld-control-plane.md) | Express app structure, middleware order, module map, errors, auth, config |
| 03 | [Data Model LLD](./03-lld-data-model.md) | All 12 tables, relationships, state machines, at-rest secrecy, invariants |
| 04 | [Deployment Pipeline LLD](./04-lld-deployment-pipeline.md) | `triggerDeployment` end to end, provider adapters, status sync, logs, cancel, containers |
| 05 | [Links & Environment LLD](./05-lld-links-and-envvars.md) | How services get wired, the three value kinds, build-time injection, routes |
| 06 | [Command Detection LLD](./06-lld-detect.md) | How build/install/start commands are inferred from a repository |
| 07 | [Agent Harness LLD](./07-lld-agent-harness.md) | LangGraph graph, propose-then-apply, interrupts, SSE, tool allowlist |
| 08 | [MCP Server LLD](./08-lld-mcp.md) | The 25 tools, two transports, per-request auth |
| 09 | [Frontend LLD](./09-lld-frontend.md) | Pages, canvas, state, streaming client, theming, audio |
| 10 | [Runtime & Infrastructure LLD](./10-lld-infra.md) | docker-compose, Redis queue, Python CMS, Python deployer, Azure Container Apps |

Interview material:

| Section | Contents |
|---|---|
| [Backend & API](./interview/01-backend-and-api.md) | HTTP, Express, validation, errors, idempotency, streaming |
| [Database & Data](./interview/02-database-and-data.md) | Postgres, schema design, transactions, concurrency, migrations |
| [Auth & Security](./interview/03-auth-and-security.md) | OAuth, JWT, encryption at rest, SSRF, tenancy, prompt injection |
| [Deployments & Infrastructure](./interview/04-deployments-and-infra.md) | Build pipelines, containers, queues, provider APIs, rollbacks |
| [Frontend](./interview/05-frontend.md) | React, canvas state, streaming, performance, a11y, animation |
| [AI Agents & LLMs](./interview/06-ai-agents-and-llm.md) | Tool use, graphs, approvals, context, failure diagnosis |
| [Product](./interview/07-product.md) | Positioning, roadmap, metrics, pricing, competitive landscape |
| [Engineering Practice](./interview/08-engineering-and-scaling.md) | Testing, observability, incidents, scaling, on-call |
| [System Design Rounds](./interview/09-system-design.md) | Six full design prompts with model answers |
| [Rapid Fire](./interview/10-rapid-fire.md) | 60 short questions, one-line answers |

---

## Glossary

| Term | Meaning in this codebase |
|---|---|
| **Project** | A GitHub repository plus the services deployed from it. Owned by one user. |
| **Service** | One deployable node on the canvas: `frontend`, `backend`, `database`, `resource`. |
| **Node / Edge** | Canvas vocabulary. A node is a service, an edge is a link that delivers an env var. |
| **Provider** | Where a service runs: `vercel`, `render`, `railway`, `cloudflare`, `azure`, `container`. |
| **Connection** | An encrypted credential for one provider account, owned by a user (`provider_connections`). |
| **Target** | The provider a service deploys to — `service_config.deployTarget`, not to be confused with `provider`, the *environment* name (production/preview). |
| **Deployment** | One attempt to build and release a service; a row with a status machine. |
| **Link (edge)** | A record that service A supplies a value (URL or connection string) to service B. |
| **Environment variable** | A key/value delivered to a service; values are encrypted at rest. |
| **Route** | A path prefix forwarded to a service by the container/CMS layer. |
| **Resource** | An external provisioned thing (Postgres, Redis, bucket) recorded in `project_resources`. |
| **Harness** | The LangGraph agent in `mern_backend/src/modules/agent`. |
| **Op** | One atomic canvas mutation the agent may propose (`add_node`, `add_edge`, `deploy`, …). |
| **Turn** | One user message and everything the agent does until it answers or stops at an approval. |
| **Thread** | A persisted agent conversation, resumable across restarts. |
| **Detect** | Inferring install/build/start commands from repository contents. |
| **CMS** | Container Management Service — the Python service that talks to the homelab/Azure layer. |
| **Deployer** | The Python worker service that executes container jobs claimed from the queue. |

---

## Where the truth lives

Documentation drifts; code does not. When they disagree, these files win:

| Question | File |
|---|---|
| What columns exist, what is encrypted, which statuses are legal | `schema.sql` |
| What HTTP surface exists | `mern_backend/src/app.js` (mounts) + each module's `routes.js` |
| What the agent may do | `mern_backend/src/modules/agent/ops.js` (`OP_SCHEMAS`) and `tools.js` (`READ_TOOLS`) |
| What the agent's graph is | `mern_backend/src/modules/agent/graph.js` |
| What MCP exposes | `mcp_server/src/tools/*.js` |
| Which providers exist | `mern_backend/src/integrations/providers/` + `src/integrations/index.js` |
| How a deploy proceeds | `mern_backend/src/modules/deployments/service.js` |
| How wiring works | `mern_backend/src/modules/links/service.js` |
| How commands are detected | `mern_backend/src/modules/detect/{engine,rules,reader}.js` |
| What runs in production | `docker-compose.yml`, `docs/06-command-detection.md`, `DOCKER.md` |

Diagrams in these documents are ASCII on purpose: they render in a terminal, in a
diff, and in a code review, and they cannot go stale as an image.
