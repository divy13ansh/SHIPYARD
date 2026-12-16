// Tools for the harness: the read half of your MCP server, plus one proposal tool.
//
// The split is the whole safety model, so it is enforced here rather than asked
// for in a prompt:
//
//   READ     — proxied straight from `mcp_server`, so the agent and an external
//              MCP client see exactly the same tool definitions and results.
//   PROPOSE  — a single local tool the model uses instead of mutating anything.
//              It returns validated ops; a later node turns them into a
//              proposal the user approves.
//
// Every mutating tool the MCP server exposes (create_*, deploy_service,
// provision_cloudflare_resource, set_env_var, link_service, …) is deliberately
// dropped from the model's toolset. If it were present and the approval step
// were ever skipped, the agent could ship without consent.
import { tool } from '@langchain/core/tools';
import { MultiServerMCPClient } from '@langchain/mcp-adapters';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { env } from '../../config/env.js';
import { detectRepository } from '../detect/service.js';
import { listProjects } from '../projects/repository.js';
import { listServices } from '../services/repository.js';
import { findCanvasProject } from './planning.js';
import {
  OP_KINDS, projectIdOf, projectNameOf, resolveServiceRef, serviceIdOf, serviceNameOf,
} from './ops.js';
import { agentLog } from './log.js';
import { since } from './log.js';

/**
 * The read-only surface. Listed positively rather than by regex on purpose: a
 * tool added to `mcp_server` next month is not silently handed to the model just
 * because its name happens to start with "list".
 */
export const READ_TOOLS = new Set([
  'list_projects',
  'get_project',
  'list_services',
  'get_service',
  'list_deployments',
  'get_deployment_status',
  'get_deployment_logs',
  'get_latest_commit',
  'list_env_vars',
  'list_service_links',
  'list_providers',
  'list_azure_subscriptions',
  'list_cloudflare_catalog',
  'check_cloudflare_capabilities',
  'discover_cloudflare_resources',
]);

/**
 * The MCP client prefixes every tool with the server key (`shipyard_list_projects`)
 * because a client may be connected to several servers. The allowlist is written in
 * the server's own vocabulary, so compare on the bare name — otherwise every tool
 * silently fails the check and the agent gets no read access at all.
 */
export function bareToolName(name) {
  return String(name).replace(/^shipyard_/, '');
}

/**
 * Pick the read-only tools out of a discovered tool list.
 *
 * Pure and exported so the allowlist can be tested without an MCP server: a
 * silent zero-match here looks exactly like "the agent misbehaved".
 */
export function selectReadTools(discovered) {
  const kept = [];
  const dropped = [];
  for (const t of discovered) {
    if (READ_TOOLS.has(bareToolName(t.name))) kept.push(t);
    else dropped.push(t.name);
  }
  return { kept, dropped };
}

const MCP_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../mcp_server/src/index.js');

export function makeCanvasReadTools({ userId, projectId }, {
  projectsFor = listProjects, servicesFor = listServices,
} = {}) {
  return [
    tool(async () => {
      const projects = await projectsFor(userId);
      return JSON.stringify({ projects });
    }, {
      name: 'list_projects',
      description: 'List the projects owned by the current user.',
      schema: z.object({}),
    }),
    tool(async ({ projectId: ref }) => {
      let scope = projectId;
      if (ref && ref !== projectId) {
        const projects = await projectsFor(userId);
        scope = projectIdOf(findCanvasProject(projects, ref));
      }
      if (!scope) return JSON.stringify({ error: 'Select a project by its exact name or id. Use list_projects to find it.' });
      const services = await servicesFor(userId, scope);
      return JSON.stringify({ services });
    }, {
      name: 'list_services',
      description: 'List services in the current project or an owned project by name or ID, including their configured branches.',
      schema: z.object({ projectId: z.string().optional() }),
    }),
  ];
}

/** A bearer the spawned MCP server uses to call back into this API as the user. */
function mintMcpToken(userId) {
  return jwt.sign({ uid: String(userId), scope: 'agent' }, env.JWT_SECRET, { expiresIn: '15m' });
}

/**
 * Build the model's toolset for one turn.
 *
 * Transport choice: `MCP_URL` (streamable HTTP) when configured, otherwise the
 * local stdio server is spawned with a short-lived token in its environment.
 * The stdio path exists so the harness works in development without deploying a
 * second transport; production should set MCP_URL, because spawning a node
 * process per turn does not belong on a request path.
 *
 * The client is stateless per tool call, so nothing here needs closing between
 * turns — `dispose` exists for the process handle to be released.
 */
export async function buildTools({ userId, projectId }) {
  const token = mintMcpToken(userId);
  const client = env.MCP_URL
    // The HTTP transport sees the caller's token, not a process-wide one, so a
    // shared MCP process cannot act as whoever started it.
    ? new MultiServerMCPClient({
      shipyard: {
        transport: 'http',
        url: env.MCP_URL,
        headers: { Authorization: `Bearer ${token}` },
      },
    })
    : new MultiServerMCPClient({
      shipyard: {
        transport: 'stdio',
        command: process.execPath,
        args: [MCP_ENTRY],
        env: {
          ...process.env,
          SHIPYARD_API_URL: `http://127.0.0.1:${env.PORT}`,
          SHIPYARD_API_TOKEN: token,
        },
        // A misbehaving server should be visible in this process's output, not
        // silently swallowed.
        stderr: 'pipe',
      },
    });

  let discovered = [];
  const started = Date.now();
  try {
    discovered = await client.listTools();
    agentLog.debug('mcp.discovered', { count: discovered.length, ms: since(started) });
  } catch (err) {
    // Local canvas reads remain available if MCP discovery fails.
    agentLog.warn('mcp.unavailable', {
      transport: env.MCP_URL ? 'http' : 'stdio',
      target: env.MCP_URL ?? MCP_ENTRY,
      ms: since(started),
      error: String(err?.message ?? err).split('\n')[0].slice(0, 160),
    });
    if (env.MCP_URL) {
      console.error(
        '[agent] MCP_URL is set, so the harness expects a streamable-HTTP MCP server at that address.\n'
        + '        Start one with `npm run start:http` in mcp_server/, or unset MCP_URL to spawn it over stdio instead.',
      );
    } else {
      console.error(
        '[agent] the harness spawns mcp_server over stdio; check that mcp_server dependencies are installed (npm install).',
      );
    }
  }

  const canvasTools = makeCanvasReadTools({ userId, projectId });
  const localNames = new Set(canvasTools.map((t) => t.name));
  const readTools = [
    ...canvasTools,
    ...selectReadTools(discovered).kept.filter((t) => !localNames.has(bareToolName(t.name))),
  ];
  const proposePlan = makeProposePlanTool();
  const detectCommands = makeDetectCommandsTool({ userId, projectId });
  const dropped = discovered.filter((t) => !READ_TOOLS.has(bareToolName(t.name))).map((t) => t.name);

  agentLog.info('tools.ready', {
    total: readTools.length + 2,
    read: readTools.length,
    withheld: dropped.length,
    degraded: discovered.length === 0,
  });
  agentLog.debug('tools.detail', { read: readTools.map((t) => t.name), withheld: dropped });

  return {
    // detect_commands is local rather than MCP: it is the canvas's own Detect
    // button, reached by HTTP so the agent and the UI share one implementation.
    tools: [...readTools, detectCommands, proposePlan],
    readToolNames: readTools.map((t) => t.name),
    droppedToolNames: dropped,
    dispose: async () => { await client.close?.(); },
    projectId,
  };
}

/**
 * Work out a service's install / build / start commands from its repository.
 *
 * The canvas already answers this question behind a Detect button. Without the
 * same tool the agent guesses `npm install`, and a repository that builds with
 * bun then fails in ERESOLVE long after everyone stopped looking.
 *
 * `projectId` is the thread's project and may be null (the global agent). In
 * that case the `project` argument is required, and is resolved by name or id
 * against the user's own projects — the same precedence `applyOps` uses, so a
 * detection and the update_service op that follows it cannot disagree about
 * which project they meant.
 */
export function makeDetectCommandsTool({ userId, projectId, detectRepo = detectRepository }) {
  const token = mintMcpToken(userId);
  const base = `http://127.0.0.1:${env.PORT}`;
  const headers = { Authorization: `Bearer ${token}` };

  const describeDetection = (detection) => {
    const patch = {};
    for (const key of ['installCommand', 'buildCommand', 'startCommand', 'preDeployCommand']) {
      const value = detection.commands?.[key];
      if (value) patch[key] = value;
    }
    for (const key of ['outputDirectory', 'framework']) {
      if (detection[key]) patch[key] = detection[key];
    }
    return JSON.stringify({ ...detection, suggestedPatch: patch });
  };

  return tool(async ({ service, repository, rootDirectory, project, branch }) => {
    if (Boolean(service) === Boolean(repository)) {
      return JSON.stringify({ error: 'Pass either a service name or a GitHub repository.' });
    }
    if (repository) {
      try {
        return describeDetection(await detectRepo({ userId, repository, branch, rootDirectory }));
      } catch (error) {
        return JSON.stringify({ error: error.message ?? 'Could not inspect the GitHub repository.' });
      }
    }
    let pid = projectId ?? null;

    if (project) {
      const listRes = await fetch(`${base}/api/v1/projects`, { headers });
      if (!listRes.ok) return JSON.stringify({ error: `could not list projects (HTTP ${listRes.status})` });
      const projects = (await listRes.json()).projects ?? [];
      const hit = projects.find((p) => projectIdOf(p) === project)
        ?? projects.find((p) => projectNameOf(p) === project);
      if (!hit) {
        return JSON.stringify({
          error: `no project named or id’d “${project}”`,
          available: projects.map((p) => `${projectNameOf(p)} (${projectIdOf(p)})`).join(', ') || 'none',
        });
      }
      pid = projectIdOf(hit);
    }

    if (!pid) {
      // Reported as data rather than thrown: the model can fix this by passing
      // `project`, and a thrown error would end the turn instead.
      return JSON.stringify({
        error: 'this conversation is not inside a project — pass "project" (a project name or id) '
          + 'so I know which one to read. Call list_projects if you do not know it.',
      });
    }

    const listRes = await fetch(`${base}/api/v1/projects/${pid}/services`, { headers });
    if (!listRes.ok) return JSON.stringify({ error: `could not list services (HTTP ${listRes.status})` });

    const services = (await listRes.json()).services ?? [];
    const target = resolveServiceRef(services, service);
    if (!target) {
      return JSON.stringify({
        error: `no service named or id’d “${service}”`,
        available: services.map((s) => `${serviceNameOf(s)} (${serviceIdOf(s)})`).join(', ') || 'none',
      });
    }

    const params = new URLSearchParams();
    if (rootDirectory) params.set('rootDirectory', rootDirectory);
    if (branch) params.set('branch', branch);
    const query = params.size ? `?${params}` : '';
    const res = await fetch(
      `${base}/api/v1/projects/${pid}/services/${serviceIdOf(target)}/detect${query}`,
      { headers },
    );
    const text = await res.text();
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try { message = JSON.parse(text)?.error?.message ?? message; } catch { /* keep the status */ }
      agentLog.warn('detect.failed', { service: serviceNameOf(target), status: res.status });
      return JSON.stringify({ error: message });
    }

    let detection = null;
    try { detection = JSON.parse(text).detection ?? null; } catch { /* fall through */ }
    if (!detection) return JSON.stringify({ error: 'detection returned no result' });

    agentLog.debug('detect.commands', {
      service: serviceNameOf(target),
      ecosystem: detection.ecosystem ?? null,
      confidence: detection.confidence ?? null,
    });

    return describeDetection(detection);
  }, {
    name: 'detect_commands',
    description:
      'Work out the install, build and start commands for a GitHub repository or an existing service. '
      + 'Read-only: it writes nothing. Use it instead of guessing, because it reads the lockfile and '
      + 'framework config and so knows whether this repository wants bun, pnpm, yarn or npm. '
      + 'Pass rootDirectory to inspect a subdirectory of a monorepo. '
      + 'Pass project when this conversation is not already inside one.',
    schema: z.object({
      service: z.string().min(1).max(64).optional().describe('Service name or id, from list_services.'),
      repository: z.string().min(1).max(255).optional().describe('GitHub URL or owner/repo to inspect before creating a service.'),
      branch: z.string().min(1).max(255).optional().describe('Defaults to the service branch or the repository default.'),
      rootDirectory: z.string().max(255).optional()
        .describe('Subdirectory to inspect, e.g. apps/web. Defaults to the service\'s stored root directory.'),
      project: z.string().max(64).optional()
        .describe('Project name or id. Required when the conversation is not scoped to a project.'),
    }),
  });
}

/**
 * The one mutating-looking tool the model gets.
 *
 * It writes nothing. It validates and echoes the ops back, and the graph lifts
 * them out of the tool result into state so the approval node can show them.
 */
export function makeProposePlanTool() {
  return tool(
    async ({ summary, ops }) => JSON.stringify({ summary, ops }),
    {
      name: 'propose_plan',
      description:
        'Propose a change to the canvas. This is the ONLY way to create nodes, wire edges, '
        + 'set environment variables or deploy. It does not apply anything: the user reviews the '
        + 'plan and approves it, and only then does it run. Call it once per turn with the complete plan.',
      schema: z.object({
        summary: z.string().min(1).max(600)
          .describe('One or two sentences, in the user\'s terms, describing what this plan does.'),
        ops: z.array(z.object({
          op: z.enum(OP_KINDS),
          // Described per-op rather than nested, so the model sees a small schema
          // while the executor still validates each op strictly.
        }).passthrough()).min(1).max(24)
          .describe(
            'The operations. Give the exact field names for each op:\n'
            + '- create_project {op, name, githubUrl} — only when the repository has no project '
            + 'yet. Put it FIRST; every later op in the plan then applies to the project it makes.\n'
            + '- add_node {op, name, serviceType: "frontend"|"backend"|"database"|"resource", '
            + 'repository?, branch?, rootDirectory?, target? (provider id, e.g. vercel/render/cloudflare/azure), preset?}\n'
            + '- update_service {op, service: <name or id>, patch: {buildCommand?, startCommand?, rootDirectory?, branch?, deployTarget?, installCommand?, outputDirectory?, framework?}}\n'
            + '- set_env_var {op, service: <name or id>, key, value, sensitive?}\n'
            + '- deploy {op, service: <name or id>, branch?}\n'
            + '- add_edge {op, providerService: <the service that SUPPLIES the url or secret>, '
            + 'consumerService: <the service that RECEIVES it as an environment variable>, varName?} '
            + '— for "wire the frontend to the api", the api is the provider and the frontend is the consumer.\n'
            + 'Applied in dependency order (create project, create nodes, configure, deploy, then '
            + 'link), so a plan may deploy a provider before linking to it.\n'
            + 'Every op except create_project also accepts an optional {project: <name or id>}. It is '
            + 'REQUIRED when this conversation is not inside a project and the plan does not create '
            + 'one — such a plan is rejected before anything is applied.',
          ),
      }),
    },
  );
}
