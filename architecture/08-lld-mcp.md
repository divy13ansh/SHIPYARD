# 08 — MCP Server LLD

`mcp_server/` — Node, `@modelcontextprotocol/sdk`, zod. It exposes the control plane's
capabilities over the **Model Context Protocol** so that both an external MCP client
(Claude Desktop, Cursor) and ShipYard's own agent can operate the platform with the same
tool definitions.

```
src/
  server.js     createShipyardMcpServer() — registers all tools on an McpServer
  client.js     ShipyardClient — an HTTP client for /api/v1 with a bearer token
  index.js      stdio transport (default)
  http.js       streamable-HTTP transport (:3002)
  tools/        projects · deployments · envvars · cloudflare · providers + helpers
  prompts.js    MCP prompts
  resources.js  MCP resources
```

## 1. Two transports, one tool set

| Transport | Entry | Used by |
|---|---|---|
| stdio | `npm start` → `src/index.js` | local MCP clients; and the harness when `MCP_URL` is unset (spawned as a child process) |
| streamable HTTP | `npm run start:http` → `src/http.js` on `:3002` | the control plane in production, where spawning a process per request is not viable |

Both call `createShipyardMcpServer()`, so a tool cannot behave differently by transport.

HTTP transport specifics:

- `POST /mcp` for JSON-RPC; `GET /health` for readiness.
- **A fresh server + transport per request**, so no request can inherit another's
  session state.
- **Auth is per request**: the incoming `Authorization: Bearer <shipyard jwt>` is what the
  tool handlers use to call the control API. A process-wide token would let one caller act
  as whoever started the server.
- Body cap 4 MB; `MCP_HOST` defaults to `127.0.0.1` (not `0.0.0.0`).

## 2. Tool catalog (25)

Registered in `tools/*.js`, each with a zod schema and a one-line description the model
reads.

**Projects & services**

| Tool | Mutating |
|---|---|
| `list_projects`, `get_project` | no |
| `create_project` | yes |
| `list_services`, `get_service` | no |
| `create_service`, `update_service` | yes |

**Deployments**

| Tool | Mutating |
|---|---|
| `list_deployments`, `get_deployment_status`, `get_deployment_logs`, `get_latest_commit` | no |
| `deploy_service`, `cancel_deployment` | yes |

**Environment & wiring**

| Tool | Mutating |
|---|---|
| `list_env_vars`, `list_service_links` | no |
| `set_env_var`, `link_service` | yes |

**Providers & Cloudflare**

| Tool | Mutating |
|---|---|
| `list_providers`, `list_azure_subscriptions`, `list_cloudflare_catalog`, `check_cloudflare_capabilities`, `discover_cloudflare_resources` | no |
| `select_azure_subscription`, `provision_cloudflare_resource`, `import_cloudflare_resource` | yes |

Ten are mutating. The harness withholds **all ten** — the agent's only write path is
`propose_plan`, applied after approval (`07` §2).

## 3. The client beneath the tools

Every handler is a thin wrapper:

```js
server.tool('list_services', 'List all services …', { projectId: z.string() },
  wrapTool(async ({ projectId }) => okJson(await client.listServices(projectId))));
```

- `client.js` speaks HTTP to `SHIPYARD_API_URL` (default `http://127.0.0.1:3001`) with the
  caller's bearer token, so **authorisation is the API's job**, not the MCP server's. The
  MCP server holds no credentials and no database connection.
- `helpers.js` provides `okJson` (serialise to MCP content) and `wrapTool` (turn a thrown
  error into an MCP error result with the code and message intact, instead of a
  protocol-level crash).
- `cloudflare.js` covers 18 resource kinds; the catalog and capability checks come from
  `modules/cloudflare/catalog` on the API side, so the two cannot disagree.

Consequence: **the MCP server is stateless and has no privilege of its own.** Compromising
it yields exactly the caller's own permissions, no more.

## 4. What the agent actually sees

`@langchain/mcp-adapters` prefixes tool names with the server key:

```
mcp_server  →  shipyard_list_projects, shipyard_deploy_service, …
```

The harness compares against bare names (`bareToolName()`), because the allowlist is
written in the server's own vocabulary. This mattered: matching on the prefixed name kept
**0 of 15** tools and the agent silently had no read access.

```
discovered 25 → allowlist keeps 15 read → withholds 10 mutating → model sees 16 (15 + propose_plan) + detect_commands
```

## 5. Why MCP at all

| Alternative | Problem |
|---|---|
| Give the agent a bespoke tool list | two implementations of every capability, drifting |
| Let the agent call REST directly | no schema discipline; nothing tells the model what exists |
| Embed MCP in the API process | cannot be reused by Claude Desktop/Cursor; no isolation |

MCP is the seam that makes "the same platform, operable by a human, an agent, or another
agent" true with one set of definitions.

## 6. Failure modes

| Situation | Symptom | Handling |
|---|---|---|
| Server not running, `MCP_URL` set | `Version negotiation probe failed: fetch failed` | harness logs `mcp.unavailable` and degrades to blind mode |
| `node_modules` missing | module-not-found at start | `npm install` in `mcp_server/` |
| Bad import path in a tool | server will not boot on **any** transport | this happened once: `cloudflare.js` imported `./_util.js`, the file is `helpers.js` |
| Caller's token expired | tool returns `UNAUTHORIZED` | the API's error is passed through, not rewritten |
