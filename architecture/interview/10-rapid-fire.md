# Interview — Rapid Fire

Sixty short questions with answers short enough to say out loud. Useful for warm-ups, or for
testing whether the previous sections actually stuck.

---

## Stack and shape

1. **Backend runtime?** Node 25, Express 4, native ESM, no transpiler.
2. **Database?** PostgreSQL, 12 tables, no ORM, no migration tool.
3. **Frontend stack?** React 19, Vite 8, TypeScript, `@xyflow/react`, `three`.
4. **How many MCP tools?** 25 — 15 read, 10 mutating.
5. **How many agent tools does the model see?** 17 — 15 MCP reads, `detect_commands`, `propose_plan`.
6. **Agent framework?** LangGraph, with a Postgres checkpointer.
7. **Queue?** Redis, used only for container deploys.
8. **Providers supported?** Vercel, Render, Railway, Cloudflare, Azure, container.
9. **Python services?** CMS (queue producer) and deployer (worker).
10. **Where does the agent run?** Inside the API process, calling itself over loopback HTTP.

## Data

11. **Primary key format?** `varchar(64)` with a prefix (`usr_`, `prj_`, `svc_`, `dep_`).
12. **Deployment statuses?** queued, validating, building, deploying, healthy, failed, cancelled, rolling_back, rolled_back.
13. **What is `config_snapshot`?** Frozen deploy inputs — env var **keys**, git source, settings, provider ids.
14. **What is never in a snapshot?** Secret values.
15. **Which columns hold ciphertext?** The `*_ref` columns: GitHub token, provider credentials, env values, connection strings.
16. **Encryption format?** `enc:v1:<iv_hex>:<tag_hex>:<ciphertext_b64>`, AES-256-GCM.
17. **Why GCM?** It authenticates — tampering fails instead of decrypting to garbage.
18. **Unique constraint on services?** `(project_id, service_name)`.
19. **Unique constraint on env vars?** `(service_id, key)` — setting twice is an update.
20. **What does `agent_threads` store?** Ownership only — no messages; LangGraph owns the conversation.
21. **Why no messages there?** Two sources of truth for "what did the agent say" is a bug waiting.
22. **What breaks if `IF NOT EXISTS` meets a changed CHECK?** Nothing applies — the table exists, so the new constraint is never created. It needs an explicit swap.

## Security

23. **Session transport?** httpOnly cookie with a JWT.
24. **Why not localStorage?** XSS can read it.
25. **Token scopes?** `session`, `agent` (10–15 min), `mcp` (15 min).
26. **Where is tenancy enforced?** In SQL `WHERE` clauses — joins to `projects.user_id`.
27. **Why 404 and not 403?** A 403 confirms the row exists and belongs to someone else.
28. **Can the agent deploy without approval?** No. `apply` is downstream of the interrupt.
29. **Can a prompt injection delete a service?** No — deletion is not in the op vocabulary at all.
30. **What stops the MCP server acting as the wrong user?** Per-request bearer token; no process-wide identity.

## Deployments

31. **What is written first in a deploy?** The deployment row — before any provider call.
32. **Why resolve the commit, not just the branch?** Reproducibility, and `commit_sha` is NOT NULL.
33. **Why push env vars before the build?** Providers snapshot the environment then; afterwards is too late.
34. **What is `createdNow` for?** Render/Railway accept vars at create time and start building immediately.
35. **What is `supersedes`?** The running deployment to retire *after* the new one is healthy.
36. **Why is container status push, not pull?** The API cannot poll Docker on another host.
37. **What prevents two simultaneous deploys?** `assertNoActiveDeployment`.
38. **What does the registry enforce?** Which service types may target which provider.
39. **Where are provider ids remembered?** In `service_config` (`render.serviceId`, `railway.environmentId`, …).
40. **Why not match by name?** The user may rename it in the provider's dashboard.

## Links and env vars

41. **What three things is a link?** Edge, env var row, provenance record.
42. **Which kinds of link exist?** `database` (secret), `resource` (map), `url` (public).
43. **Why is a URL link not masked?** It is public by construction; masking it hurts debugging and protects nothing.
44. **What happens linking to an undeployed service?** `409 SERVICE_NOT_DEPLOYED`, naming it.
45. **Why not inject an empty string instead?** A build against `VITE_API_URL=""` fails later, looking like a code bug.
46. **When are link values refreshed?** At consumer deploy start, and on provider redeploy.
47. **Why then?** Bundlers inline `VITE_*`/`NEXT_PUBLIC_*` at build time.

## Agent

48. **Graph nodes?** agent, tools, extractPlan, review, apply, rejected.
49. **Why must `review` be pure?** LangGraph re-runs the node from its first line on resume.
50. **What does `propose_plan` do?** Validates and echoes ops. It writes nothing.
51. **Why is `add_edge` provider/consumer?** "from/to" reads like data flow; a model got the direction backwards.
52. **Why not let the model send `serviceConfig`?** PATCH replaces the whole object and would erase the canvas position.
53. **Ordering rule?** create → configure → deploy(provider) → edge → deploy(consumer).
54. **Why split deploys by side?** A provider must be live before the edge; a consumer needs the var before it builds.
55. **What happens to ops after a failure?** Reported as `skipped: not attempted`, never dropped silently.
56. **Which failure made `try/catch` dead code?** `graph.stream()` outside the `try` — LangGraph calls the model while establishing it.
57. **Where is `reasoning_effort` actually applied?** Only through `modelKwargs`, and spelled `reasoning.effort` on the Responses API.
58. **What is blind mode?** The prompt paragraph that says "you have no read tools, do not invent names".
59. **What is `detect_commands` for?** Reading the repo's lockfile/config to get commands instead of guessing.
60. **What is the product's north star?** Successful deploys per active project per week, with at least one link.

---

## The three sentences to have ready

1. **What it is:** a self-hosted deployment platform where you draw your services on a canvas,
   deploy them into your own cloud accounts, and the graph wires their URLs together.
2. **The hard part:** a value must be correct *inside the built artifact*, so links are rendered
   eagerly and re-resolved immediately before every build.
3. **The safety model:** the agent can only read and propose; the mutating tools are physically
   absent from its toolset, and application happens after a human interrupt.
