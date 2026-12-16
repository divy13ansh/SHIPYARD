// The four things the agent is allowed to change, and the code that changes them.
//
// This file is the security boundary of the harness. The model never calls a
// mutating API directly: it proposes an op list, the user approves it, and only
// then does `applyOps` replay the list through the same HTTP endpoints the
// canvas uses. Consequences that fall out of that shape:
//
//   * a prompt injection cannot reach a route that is not in OPS
//   * the approval card can describe the change before it exists
//   * the executor is ordinary code, testable without a model
//
// Every op is idempotent-ish: `add_node` is keyed by name (a duplicate name is a
// 409 from the services route, which is reported rather than retried) and
// `add_edge` overwrites the variable it writes, exactly as dragging an edge does.
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { setTimeout as wait } from 'node:timers/promises';
import { env } from '../../config/env.js';
import { agentLog } from './log.js';
import { since } from './log.js';
import { RUNTIMES } from '../render/config.js';

const serviceType = z.enum(['frontend', 'backend', 'database', 'resource']);

/**
 * Which project an op acts on, when the thread is not already inside one.
 *
 * Only the global agent needs it: a canvas thread carries its project, and the
 * executor falls back to that. Accepting a name as well as an id is deliberate
 * -- the model has just read `list_projects` and copying the human name back is
 * what it does naturally.
 */
const projectRef = z.string().min(1).max(64).optional();

export const OP_SCHEMAS = {
  // The global agent's entry point: with no project there is nothing to add a
  // node to, so this has to be an op rather than a precondition. Every op after
  // it in the same plan targets the project it creates.
  create_project: z.object({
    op: z.literal('create_project'),
    name: z.string().min(2).max(64),
    // projects.github_url is NOT NULL. A bare owner/repo is accepted and
    // expanded by the executor, because that is how a user types a repository
    // into a chat box.
    githubUrl: z.string().min(1).max(400),
  }).strict(),

  add_node: z.object({
    op: z.literal('add_node'),
    project: projectRef,
    name: z.string().min(2).max(64),
    serviceType,
    // The target is a provider id from the registry (vercel, render, cloudflare,
    // azure, container). Left unset, the backend's default for the type applies.
    target: z.string().max(32).optional(),
    preset: z.string().max(64).optional(),
    repository: z.string().min(1).optional(),
    branch: z.string().max(255).optional(),
    rootDirectory: z.string().max(255).optional(),
    canvas: z.object({ x: z.number(), y: z.number() }).optional(),
  }).strict(),

  add_edge: z.object({
    op: z.literal('add_edge'),
    project: projectRef,
    // Explicit role names, because `from`/`to` reads like data flow and a model
    // asked to "wire web-2 to api" made the frontend the provider of the
    // backend's URL, which is backwards and unusable.
    //
    //   providerService — supplies the value (a deployed backend, a database,
    //                     a Cloudflare resource) and must already be live.
    //   consumerService — receives that value as an environment variable.
    providerService: z.string().min(1).max(64).optional(),
    consumerService: z.string().min(1).max(64).optional(),
    // Older spellings, still accepted so a pending plan written before the rename
    // can be approved and applied.
    from: z.string().min(1).max(64).optional(),
    to: z.string().min(1).max(64).optional(),
    service: z.string().min(1).max(64).optional(),
    varName: z.string().min(1).max(255).optional(),
  }).strict()
    .transform((o) => {
      const provider = o.providerService ?? o.from;
      const consumer = o.consumerService ?? o.to ?? o.service;
      return { ...o, from: provider, to: consumer };
    })
    .superRefine((o, ctx) => {
      if (!o.from) {
        ctx.addIssue({ code: 'custom', message: 'add_edge needs providerService (the service supplying the url/secret)' });
      }
      if (!o.to) {
        ctx.addIssue({ code: 'custom', message: 'add_edge needs consumerService (the service that receives the environment variable)' });
      }
      if (o.from && o.to && o.from === o.to) {
        ctx.addIssue({ code: 'custom', message: 'add_edge providerService and consumerService must differ' });
      }
    }),

  update_service: z.object({
    op: z.literal('update_service'),
    project: projectRef,
    service: z.string().min(1).max(64),
    patch: z.object({
      branch: z.string().max(255).optional(),
      rootDirectory: z.string().max(255).optional(),
      buildCommand: z.string().max(2000).nullable().optional(),
      preDeployCommand: z.string().max(512).nullable().optional(),
      startCommand: z.string().max(2000).nullable().optional(),
      // Expressed as intent rather than as a raw config object: PATCH replaces
      // service_config wholesale, so sending one would erase the node's canvas
      // position and every other setting already stored in it.
      deployTarget: z.string().max(32).optional(),
      renderRuntime: z.enum(RUNTIMES).optional(),
      // Provider build settings, stored under serviceConfig[provider]. The install
      // command is the difference between a green and a red deploy whenever a
      // repository has peer-dependency conflicts that npm refuses to resolve.
      installCommand: z.string().max(2000).nullable().optional(),
      outputDirectory: z.string().max(255).nullable().optional(),
      framework: z.string().max(64).nullable().optional(),
    }).strict(),
  }).strict(),

  set_env_var: z.object({
    op: z.literal('set_env_var'),
    project: projectRef,
    service: z.string().min(1).max(64),
    key: z.string().min(1).max(255),
    value: z.string().max(65_536),
    sensitive: z.boolean().optional(),
  }).strict(),

  deploy: z.object({
    op: z.literal('deploy'),
    project: projectRef,
    service: z.string().min(1).max(64),
    branch: z.string().max(255).optional(),
  }).strict(),
};

export const OP_KINDS = Object.keys(OP_SCHEMAS);

/** Ops that create something where nothing existed, worth showing first. */
const DESTRUCTIVE = new Set(['deploy']);

/**
 * Validate a proposed op list.
 *
 * Returns normalised ops plus per-index errors instead of throwing on the first
 * bad entry: the model usually gets four of five right, and dropping the bad one
 * with a message it can read beats failing the whole plan.
 */
export function validateOps(raw) {
  if (!Array.isArray(raw)) return { ops: [], errors: ['ops must be an array'] };
  if (raw.length > 24) return { ops: [], errors: ['a plan may contain at most 24 ops'] };

  const ops = [];
  const errors = [];
  raw.forEach((entry, i) => {
    const schema = OP_SCHEMAS[entry?.op];
    if (!schema) {
      errors.push(`op ${i + 1}: unknown op ${JSON.stringify(entry?.op)} — allowed: ${OP_KINDS.join(', ')}`);
      return;
    }
    const parsed = schema.safeParse(entry);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      errors.push(`op ${i + 1} (${entry.op}): ${first.path.join('.') || 'value'} — ${first.message}`);
      return;
    }
    ops.push(parsed.data);
  });
  return { ops, errors };
}

/** One line per op, for the approval card. Precise enough to refuse. */
export function describeOps(ops) {
  return ops.map((o) => {
    // The project is only worth a suffix when the op names one explicitly: in a
    // canvas thread every op is in the same project and repeating it on every
    // line makes the diff harder to read, not easier.
    const where = o.project ? ` in ${o.project}` : '';
    switch (o.op) {
      case 'create_project': return `Create project “${o.name}” from ${repositoryFrom(o.githubUrl)}`;
      case 'add_node': return `Create ${o.serviceType} node “${o.name}”${o.target ? ` on ${o.target}` : ''}${where}`;
      case 'add_edge': return `Wire ${o.from} → ${o.to}${o.varName ? ` as ${o.varName}` : ''}${where}`;
      case 'update_service': return `Update ${o.service} (${Object.keys(o.patch).join(', ')})`
        + (o.patch.deployTarget ? `, deploy on ${o.patch.deployTarget}` : '')
        + (o.patch.renderRuntime ? `, Render runtime ${o.patch.renderRuntime}` : '')
        + (o.patch.installCommand ? `, install with “${o.patch.installCommand}”` : '')
        + (o.patch.buildCommand ? `, build with “${o.patch.buildCommand}”` : '')
        + (o.patch.preDeployCommand ? `, run “${o.patch.preDeployCommand}” before deploy` : '')
        + (o.patch.startCommand ? `, start with “${o.patch.startCommand}”` : '')
        + where;
      case 'set_env_var': return `Set ${o.key} on ${o.service}${where}`;
      case 'deploy': return `Deploy ${o.service}${o.branch ? ` from ${o.branch}` : ''}${where}`;
      default: return o.op;
    }
  });
}

export const opsNeedAttention = (ops) => ops.some((o) => DESTRUCTIVE.has(o.op));

// Dependency order, not preference order. Left to itself a model wrote
// [update, add_edge, deploy]: the edge was refused for want of a live URL, and
// because a failure stops the plan, the deploy the user asked for never ran.
//
// Deploys get a side-dependent rank, because both orders are wrong for some
// service. A provider must be live *before* the link reads its URL, while a
// consumer usually needs the variable *before* it builds — a Vite frontend bakes
// VITE_API_URL into the bundle, so deploying it first and linking afterwards
// produces a site with no API. Provider deploys therefore run before the link and
// consumer deploys after it.
// `create_project` is -1 rather than 0: everything else in the plan needs the
// project to exist, including the add_node ops that used to lead.
const FIXED_RANK = { create_project: -1, add_node: 0, update_service: 1, set_env_var: 2, add_edge: 4 };

/** Sort ops into dependency order, keeping the model's order within a rank. */
export function orderOps(ops) {
  const list = ops ?? [];
  const providers = new Set();
  const consumers = new Set();
  for (const op of list) {
    if (op?.op !== 'add_edge') continue;
    const provider = op.from ?? op.providerService;
    const consumer = op.to ?? op.consumerService;
    if (provider) providers.add(String(provider));
    if (consumer) consumers.add(String(consumer));
  }

  const rank = (op) => {
    if (op?.op === 'deploy') {
      // A service that supplies a URL has to exist first; anything else is a
      // consumer and benefits from being deployed with the variable in place.
      return providers.has(String(op.service)) ? 3 : 5;
    }
    return FIXED_RANK[op?.op] ?? 6;
  };

  return list
    .map((op, i) => ({ op, i }))
    .sort((a, b) => rank(a.op) - rank(b.op) || a.i - b.i)
    .map((entry) => entry.op);
}

/** A short-lived bearer for the control API, scoped to the thread's owner. */
function mintAgentToken(userId) {
  return jwt.sign({ uid: String(userId), scope: 'agent' }, env.JWT_SECRET, { expiresIn: '10m' });
}

/**
 * Replay approved ops against the control API.
 *
 * Goes over HTTP to 127.0.0.1 rather than importing the service modules: one
 * code path serves the canvas, the MCP server and this executor, so an op cannot
 * behave differently depending on who asked for it.
 */
// The services API serializes { id, name } (see serializeService), while some
// call sites here and elsewhere say serviceId/serviceName. Reading only one
// spelling made every comparison "undefined === ref", so a plan carrying a
// perfectly correct service id still failed with SERVICE_NOT_FOUND.
export const serviceIdOf = (s) => String(s?.serviceId ?? s?.id ?? '');
export const serviceNameOf = (s) => String(s?.serviceName ?? s?.name ?? '');

/** Find a service by id or by name, in that order. */
export function resolveServiceRef(services, ref) {
  if (!ref) return null;
  const list = services ?? [];
  return list.find((s) => serviceIdOf(s) === ref) ?? list.find((s) => serviceNameOf(s) === ref) ?? null;
}

/** `owner/repo` is what a user types; `projects.github_url` must be a URL. */
export function normalizeGithubUrl(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') return raw;
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\.git$/, '');
  if (/^git@github\.com:/.test(raw)) {
    return `https://github.com/${raw.replace(/^git@github\.com:/, '').replace(/\.git$/, '')}`;
  }
  // Bare owner/repo, which is how a repository gets typed into a chat box.
  return `https://github.com/${raw.replace(/^\/+/, '').replace(/\.git$/, '')}`;
}

// The projects API serializes { id, name }; other call sites say
// projectId/projectName. Same trap as serviceIdOf below, same fix.
export const projectIdOf = (p) => String(p?.projectId ?? p?.id ?? '');
export const projectNameOf = (p) => String(p?.projectName ?? p?.name ?? '');

/**
 * Replay approved ops against the control API.
 *
 * Goes over HTTP to 127.0.0.1 rather than importing the service modules: one
 * code path serves the canvas, the MCP server and this executor, so an op cannot
 * behave differently depending on who asked for it.
 *
 * `projectId` is the thread's project and may be **null** — that is the global
 * agent, which starts outside any project. Each op therefore resolves its own
 * target, in this order:
 *
 *   1. `op.project` (an id or a name), for acting on a named project
 *   2. the project a `create_project` op earlier in this same plan just made
 *   3. the thread's project
 *
 * Nothing is written until every op has resolved one. Discovering on op 4 that
 * there is no project would leave three applied and a plan the user cannot
 * re-approve, so the walk below is a pre-flight: it fails the whole plan with a
 * message the model can act on, having changed nothing.
 */
export async function applyOps({
  ops, projectId, userId, onProjectCreated = null, onDeploymentStatus = null,
  deploymentWaitMs = 180_000, deploymentPollMs = 4_000,
}) {
  const base = `http://127.0.0.1:${env.PORT}`;

  async function call(method, path, body, timeoutMs = 30_000) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${mintAgentToken(userId)}`, 'Content-Type': 'application/json' },
      ...(method === 'GET' ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = { _raw: text }; }
    if (!res.ok) {
      const err = new Error(payload?.error?.message || `HTTP ${res.status}`);
      err.code = payload?.error?.code || 'OP_FAILED';
      err.status = res.status;
      throw err;
    }
    return payload;
  }

  /* ----------------------------------------------------- project resolution */

  // Fetched lazily: a canvas thread whose ops all omit `project` never needs the
  // list at all. Reset after create_project so a later op can name it.
  let projectList = null;
  const loadProjects = async () => {
    projectList ??= (await call('GET', '/api/v1/projects')).projects ?? [];
    return projectList;
  };
  const resolveProjectRef = async (ref) => {
    const list = await loadProjects();
    const hit = list.find((x) => projectIdOf(x) === ref)
      ?? list.find((x) => projectNameOf(x) === ref);
    return hit ? projectIdOf(hit) : null;
  };
  const availableProjects = async () => {
    const list = await loadProjects();
    return list.length
      ? `available: ${list.map((x) => `${projectNameOf(x)} (${projectIdOf(x)})`).join(', ')}`
      : 'you have no projects yet';
  };

  // The project ops target when they do not name one. Moves to whatever
  // create_project makes, so "create a project and deploy this repo into it" is
  // one plan rather than two turns.
  let current = projectId ?? null;
  const ordered = orderOps(ops);

  /* ------------------------------------------------------------- pre-flight */

  const problems = [];
  let scoped = current !== null;
  for (const [i, op] of ordered.entries()) {
    if (op.op === 'create_project') { scoped = true; continue; }
    if (op.project) {
      const resolved = await resolveProjectRef(op.project);
      if (!resolved) {
        problems.push(
          `op ${i + 1} (${op.op}): no project named or id’d “${op.project}” — ${await availableProjects()}`,
        );
      }
      continue;
    }
    if (!scoped) {
      problems.push(
        `op ${i + 1} (${op.op}): no project in scope — either put a create_project op first, `
        + 'or set "project" on this op to the project it belongs to',
      );
    }
  }
  if (problems.length > 0) {
    agentLog.warn('plan.preflight-failed', { problems: problems.length });
    return [
      { op: 'preflight', ok: false, code: 'PROJECT_NOT_RESOLVED', detail: problems.join('; ') },
      ...ordered.map((op) => ({
        op: op.op,
        ok: false,
        skipped: true,
        detail: 'not attempted: the plan does not say which project to act on',
      })),
    ];
  }

  /* --------------------------------------------------------- per-project reads */

  const projectCache = new Map();
  const loadProject = async (pid) => {
    if (!projectCache.has(pid)) {
      projectCache.set(pid, (await call('GET', `/api/v1/projects/${pid}`)).project ?? null);
    }
    return projectCache.get(pid);
  };

  const servicesCache = new Map();
  const loadServices = async (pid) => {
    if (!servicesCache.has(pid)) {
      servicesCache.set(pid, (await call('GET', `/api/v1/projects/${pid}/services`)).services ?? []);
    }
    return servicesCache.get(pid);
  };

  const svcId = serviceIdOf;
  const svcName = serviceNameOf;
  // A name the model invented is the commonest way a plan fails, and "no service
  // named 'api'" gives it nothing to correct with — so it retries the same guess.
  // Listing what actually exists turns the dead end into a next step.
  const availableNames = (services) => {
    const names = services.map((x) => `${svcName(x)} (${svcId(x)})`);
    return names.length ? `available: ${names.join(', ')}` : 'this project has no services yet';
  };

  const results = [];
  const pendingDeploys = new Set();
  const deferredConsumers = new Set();
  let monitorDeadline;

  async function trackDeployment(initial, name) {
    const id = initial.id ?? initial.deploymentId;
    if (!id) throw Object.assign(new Error(`${name}: the deploy request returned no deployment ID.`), { code: 'DEPLOYMENT_ID_MISSING' });
    const path = `/api/v1/deployments/${encodeURIComponent(id)}`;
    monitorDeadline ??= Date.now() + deploymentWaitMs;
    let state = initial;
    let lastStatus;
    let checkError;
    const terminal = () => ['healthy', 'failed', 'cancelled', 'rolled_back'].includes(state.status);
    for (;;) {
      if (state.status !== lastStatus) {
        onDeploymentStatus?.({ type: 'deployment_status', deploymentId: id, name, status: state.status ?? 'queued' });
        lastStatus = state.status;
      }
      if (terminal() || Date.now() >= monitorDeadline) break;
      await wait(Math.min(deploymentPollMs, Math.max(0, monitorDeadline - Date.now())));
      const remaining = monitorDeadline - Date.now();
      if (remaining <= 0) break;
      try {
        const result = await call('GET', path, undefined, Math.min(30_000, remaining));
        if (!result?.deployment?.status) throw new Error('Missing deployment status');
        state = result.deployment;
        checkError = null;
      } catch (err) {
        checkError = err.message;
      }
    }
    if (state.status === 'healthy') {
      const url = /^https?:\/\//i.test(state.url ?? '') ? ` at ${state.url}` : '';
      return { ok: true, detail: `${name} is healthy${url} (${id}).` };
    }
    if (terminal()) {
      const error = state.errorMessage ? ` ${String(state.errorMessage).slice(0, 700)}` : '';
      return { ok: false, code: 'DEPLOYMENT_UNSUCCESSFUL', detail: `${name} deployment ${id} ${state.status}.${error} See deployment logs in the service panel.` };
    }
    const deployment = { deploymentId: id, name, status: state.status ?? 'queued' };
    onDeploymentStatus?.({ type: 'deployment_status', ...deployment, followup: true });
    return {
      ok: true,
      pending: true,
      deployment,
      detail: checkError
        ? `${name} deployment ${id} was submitted, but its current status could not be verified. Last status: ${state.status ?? 'queued'}.`
        : `${name} deployment ${id} is still ${state.status ?? 'queued'}. Check its deployment status for the final result.`,
    };
  }

  for (const [i, op] of ordered.entries()) {
    const startedOp = Date.now();
    try {
      if (op.op === 'create_project') {
        const created = await call('POST', '/api/v1/projects', {
          name: op.name,
          githubUrl: normalizeGithubUrl(op.githubUrl),
        });
        const proj = created.project ?? created;
        const id = projectIdOf(proj);
        current = id;
        // The cached list predates this project, so a later op naming it by name
        // would not find it.
        projectList = null;
        // Lets the caller bind the thread, so the rest of the conversation is
        // scoped to the project that was just made.
        await onProjectCreated?.(id);
        agentLog.info('op.project-created', { project: id });
        results.push({
          op: op.op,
          ok: true,
          detail: `project ${projectNameOf(proj)} created (${id})`,
          projectId: id,
        });
        continue;
      }

      const pid = op.project ? await resolveProjectRef(op.project) : current;
      if (!pid) {
        // Unreachable after the pre-flight above, kept so that a future op kind
        // which forgets to declare `project` fails loudly instead of PATCHing
        // `/api/v1/projects/null/...`.
        throw Object.assign(new Error('no project in scope for this op'), { code: 'PROJECT_NOT_RESOLVED' });
      }
      if (op.op === 'add_node') {
        const project = await loadProject(pid);
        const repository = op.repository ?? repositoryFrom(project?.githubUrl);
        const existing = (await loadServices(pid)).find((service) => svcName(service).toLowerCase() === op.name.toLowerCase());
        if (existing) {
          const stored = existing.serviceConfig ?? {};
          const settingsMatch = [
            [op.target, stored.provider ?? stored.deployTarget],
            [op.branch, existing.branch ?? 'main'],
            [op.rootDirectory, existing.rootDirectory ?? '.'],
            [op.preset, stored.preset],
            [op.canvas?.x, stored.canvas?.x],
            [op.canvas?.y, stored.canvas?.y],
          ].every(([requested, current]) => requested === undefined || requested === current);
          if (existing.serviceType !== op.serviceType
            || normalizeGithubUrl(existing.repository).toLowerCase() !== normalizeGithubUrl(repository).toLowerCase()
            || !settingsMatch) {
            throw Object.assign(new Error(`${svcName(existing)} already exists with different settings. Update the existing service instead.`), { code: 'SERVICE_NAME_CONFLICT' });
          }
          results.push({ op: op.op, ok: true, detail: `Reused existing service ${svcName(existing)} (${svcId(existing)}).`, serviceId: svcId(existing) });
          continue;
        }
        const created = await call('POST', `/api/v1/projects/${pid}/services`, {
          name: op.name,
          serviceType: op.serviceType,
          repository,
          branch: op.branch ?? 'main',
          rootDirectory: op.rootDirectory ?? '.',
          serviceConfig: {
            ...(op.target ? { provider: op.target, deployTarget: op.target } : {}),
            ...(op.preset ? { preset: op.preset } : {}),
            ...(op.canvas ? { canvas: op.canvas } : {}),
          },
        });
        // Refresh so a later op in the same plan can reference what this made.
        servicesCache.delete(pid);
        const svc = created.service ?? created;
        results.push({ op: op.op, ok: true, detail: `${svcName(svc)} created (${svcId(svc)})`, serviceId: svcId(svc) });
        continue;
      }

      const services = await loadServices(pid);
      const findService = (ref) => resolveServiceRef(services, ref);

      const consumer = op.service || op.to;
      const target = findService(consumer);
      if (!target) {
        throw Object.assign(
          new Error(`no service named or id’d “${consumer}” — ${availableNames(services)}`),
          { code: 'SERVICE_NOT_FOUND' },
        );
      }

      if (op.op === 'add_edge') {
        const provider = findService(op.from);
        if (!provider) {
          throw Object.assign(
            new Error(`no service “${op.from}” — ${availableNames(services)}`),
            { code: 'SERVICE_NOT_FOUND' },
          );
        }
        if (pendingDeploys.has(svcId(provider))) {
          deferredConsumers.add(svcId(target));
          results.push({ op: op.op, ok: false, skipped: true, detail: `Link to ${svcName(target)} deferred while ${svcName(provider)} deploys.` });
          continue;
        }
        const link = await call('POST', `/api/v1/projects/${pid}/services/${svcId(target)}/links`, {
          providerServiceId: svcId(provider),
          ...(op.varName ? { varName: op.varName } : {}),
        });
        results.push({ op: op.op, ok: true, detail: `${link.varName ?? op.varName ?? 'variable'} written from ${op.from}`, serviceId: svcId(target) });
        continue;
      }

      if (op.op === 'update_service') {
        // Merge into the existing config instead of replacing it: PATCH replaces
        // service_config wholesale, so the canvas position and any provider keys
        // already stored would be lost.
        const patch = { ...op.patch };
        const stored = target.serviceConfig ?? {};
        let serviceConfig = null;

        if (patch.deployTarget) {
          serviceConfig = { ...stored, provider: patch.deployTarget, deployTarget: patch.deployTarget };
          delete patch.deployTarget;
        }

        const providerCfg = {};
        for (const key of ['installCommand', 'outputDirectory', 'framework']) {
          if (patch[key] !== undefined) { providerCfg[key] = patch[key]; delete patch[key]; }
        }
        const provider = serviceConfig?.provider ?? stored.provider ?? stored.deployTarget ?? 'vercel';
        if (patch.renderRuntime) {
          if (provider !== 'render') throw new Error('renderRuntime requires the Render deploy target.');
          providerCfg.runtime = patch.renderRuntime;
          delete patch.renderRuntime;
        }
        if (Object.keys(providerCfg).length > 0) {
          const baseCfg = serviceConfig ?? stored;
          // A native provider key (e.g. `vercel`) unless the target names none.
          serviceConfig = { ...baseCfg, [provider]: { ...baseCfg[provider], ...providerCfg } };
        }

        if (serviceConfig) patch.serviceConfig = serviceConfig;
        await call('PATCH', `/api/v1/projects/${pid}/services/${svcId(target)}`, patch);
        servicesCache.delete(pid);
        results.push({
          op: op.op,
          ok: true,
          detail: `${svcName(target)} updated (${Object.keys(op.patch).join(', ')})`,
          serviceId: svcId(target),
        });
        continue;
      }

      if (op.op === 'set_env_var') {
        await call('POST', `/api/v1/projects/${pid}/services/${svcId(target)}/env`, {
          key: op.key,
          value: op.value,
          sensitive: op.sensitive ?? true,
        });
        results.push({ op: op.op, ok: true, detail: `${op.key} set on ${svcName(target)}`, serviceId: svcId(target) });
        continue;
      }

      if (op.op === 'deploy') {
        if (deferredConsumers.has(svcId(target))) {
          results.push({ op: op.op, ok: false, skipped: true, detail: `${svcName(target)} deployment deferred while its link is pending.` });
          continue;
        }
        const dep = await call('POST', `/api/v1/projects/${pid}/services/${svcId(target)}/deployments`, op.branch ? { branch: op.branch } : {});
        const result = await trackDeployment(dep.deployment ?? dep, svcName(target));
        if (!result.ok) throw Object.assign(new Error(result.detail), { code: result.code });
        if (result.pending) pendingDeploys.add(svcId(target));
        results.push({ op: op.op, ...result, serviceId: svcId(target) });
        continue;
      }

      results.push({ op: op.op, ok: false, detail: 'unsupported op' });
      agentLog.debug('op.applied', { n: i + 1, op: op.op, ms: since(startedOp) });
    } catch (err) {
      // A failed op stops the plan: continuing would apply a half-wired graph
      // that looks finished, which is worse than stopping with a reason. What is
      // left over is reported explicitly, not silently dropped — a plan whose
      // last op was a deploy must not read as "mostly applied".
      agentLog.debug('op.failed', { op: op.op, code: err.code ?? null });
      results.push({ op: op.op, ok: false, detail: err.message, code: err.code });
      for (const rest of ordered.slice(i + 1)) {
        results.push({ op: rest.op, ok: false, skipped: true, detail: 'not attempted: an earlier operation failed' });
      }
      break;
    }
  }
  return results;
}

function repositoryFrom(githubUrl) {
  if (!githubUrl) return 'owner/repo';
  return String(githubUrl)
    .replace(/^https?:\/\/(www\.)?github\.com\//, '')
    .replace(/\.git$/, '');
}
