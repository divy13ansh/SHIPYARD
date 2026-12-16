// Applying a plan against a stubbed control API.
//
// This file exists because of a real failure: the agent proposed a correct edge
// between two services that existed, the user approved it, and apply failed with
// SERVICE_NOT_FOUND — the resolver was reading `serviceId`/`serviceName` while
// the services endpoint serializes `{ id, name }`. Every comparison was
// `undefined === ref`. The fixtures below are the shapes the API actually
// returns, so a field-name drift fails here instead of after an approval.
//
// Run: node --test src/modules/agent/__tests__/ops.test.js
import test from 'node:test'
import assert from 'node:assert/strict'

import { applyOps } from '../ops.js'

/** Two services, serialized exactly as GET /projects/:id/services returns them. */
const SERVICES = [
  {
    id: 'svc_294fab7f064f4b059b5efdd729f24969',
    projectId: 'prj_eb8f1f289a9e4be79b8dd61da903e351',
    name: 'site',
    serviceType: 'frontend',
    repository: 'divy13ansh/BALD',
    serviceConfig: { deployTarget: 'cloudflare' },
  },
  {
    id: 'svc_47bf2e43f0eb4e138f851528525f6f0b',
    projectId: 'prj_eb8f1f289a9e4be79b8dd61da903e351',
    name: 'api',
    serviceType: 'backend',
    repository: 'divy13ansh/BALD',
    serviceConfig: { deployTarget: 'render' },
  },
]

/**
 * Replace fetch for the duration of one test, recording every request.
 * `routes` maps "METHOD /path" to a reply.
 */
function withApi(routes, run) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname
    const key = `${init.method ?? 'GET'} ${path}`
    calls.push({ key, body: init.body ? JSON.parse(init.body) : undefined })
    const handler = routes[key]
    if (!handler) {
      return new Response(JSON.stringify({ error: { code: 'NOT_STUBBED', message: key } }), { status: 404 })
    }
    const reply = typeof handler === 'function' ? handler() : handler
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  return Promise.resolve(run(calls)).finally(() => { globalThis.fetch = real })
}

const project = 'prj_eb8f1f289a9e4be79b8dd61da903e351'
const base = `/api/v1/projects/${project}`

test('add_edge resolves services by name and by id', async () => {
  await withApi({
    [`GET ${base}`]: { project: { githubUrl: 'https://github.com/divy13ansh/BALD' } },
    [`GET ${base}/services`]: { services: SERVICES },
    [`POST ${base}/services/svc_294fab7f064f4b059b5efdd729f24969/links`]: {
      varName: 'API_URL',
    },
  }, async (calls) => {
    const results = await applyOps({
      projectId: project,
      userId: 'usr_test',
      ops: [{
        op: 'add_edge',
        // The consumer by id, the provider by name: both spellings must resolve.
        to: 'svc_294fab7f064f4b059b5efdd729f24969',
        from: 'api',
        varName: 'API_URL',
      }],
    })

    assert.equal(results.length, 1)
    assert.equal(results[0].ok, true, `apply failed: ${results[0]?.detail}`)
    assert.match(results[0].detail, /API_URL/)

    const link = calls.find((c) => c.key.startsWith('POST') && c.key.endsWith('/links'))
    assert.ok(link, 'no links request was made')
    assert.equal(link.body.providerServiceId, 'svc_47bf2e43f0eb4e138f851528525f6f0b')
  })
})

test('an unknown service fails with the real names in the message', async () => {
  await withApi({
    [`GET ${base}`]: { project: {} },
    [`GET ${base}/services`]: { services: SERVICES },
  }, async () => {
    const results = await applyOps({
      projectId: project,
      userId: 'usr_test',
      ops: [{ op: 'add_edge', to: 'site', from: 'nope' }],
    })

    assert.equal(results[0].ok, false)
    const detail = results[0].detail
    assert.match(detail, /nope/)
    // The names must be real, not "undefined (undefined)".
    assert.match(detail, /site \(svc_294/)
    assert.match(detail, /api \(svc_47b/)
    assert.doesNotMatch(detail, /undefined/)
  })
})

test('add_node reports the created service, not "undefined"', async () => {
  const created = {
    id: 'svc_new',
    projectId: project,
    name: 'worker',
    serviceType: 'worker',
    repository: 'divy13ansh/BALD',
  }
  await withApi({
    [`GET ${base}`]: { project: { githubUrl: 'https://github.com/divy13ansh/BALD' } },
    [`POST ${base}/services`]: { service: created },
    [`GET ${base}/services`]: { services: SERVICES },
  }, async () => {
    const results = await applyOps({
      projectId: project,
      userId: 'usr_test',
      ops: [{ op: 'add_node', name: 'worker', serviceType: 'worker' }],
    })

    assert.equal(results[0].ok, true, `apply failed: ${results[0]?.detail}`)
    assert.equal(results[0].serviceId, 'svc_new')
    assert.match(results[0].detail, /worker created \(svc_new\)/)
  })
})

// ---------------------------------------------------------------------------
// Ordering.
//
// A real request — "deploy this web2 on vercel and wire it to api" — produced the
// plan [update_service, add_edge, deploy]. The edge was refused because the
// provider had no live URL yet, and because a failure stops the plan, the deploy
// the user actually asked for never ran.
// ---------------------------------------------------------------------------

test('ops run in dependency order regardless of the order proposed', async () => {
  const { orderOps } = await import('../ops.js')

  const proposed = [
    { op: 'add_edge', to: 'site', from: 'api' },
    { op: 'deploy', service: 'api' },
    { op: 'update_service', service: 'site', patch: { buildCommand: 'bun run build' } },
    { op: 'set_env_var', service: 'api', key: 'K', value: 'v' },
    { op: 'add_node', name: 'worker', serviceType: 'worker' },
  ]

  assert.deepEqual(
    orderOps(proposed).map((o) => o.op),
    ['add_node', 'update_service', 'set_env_var', 'deploy', 'add_edge'],
  )
})

test('ordering is stable within a rank', async () => {
  const { orderOps } = await import('../ops.js')
  const ops = [
    { op: 'deploy', service: 'c' },
    { op: 'deploy', service: 'd' },
    { op: 'set_env_var', service: 'c', key: 'K1', value: 'v' },
    { op: 'set_env_var', service: 'd', key: 'K2', value: 'v' },
  ]
  assert.deepEqual(orderOps(ops).map((o) => o.key ?? o.service), ['K1', 'K2', 'c', 'd'])
})

test('a consumer is deployed after the edge that feeds it', async () => {
  const { orderOps } = await import('../ops.js')
  // "deploy web-2 on vercel and wire it to api": web-2 is the consumer, and a
  // Vite frontend bakes VITE_API_URL at build time, so its build must come after
  // the edge or the site ships without an API URL at all.
  const consumer = [
    { op: 'add_edge', providerService: 'api', consumerService: 'web-2' },
    { op: 'deploy', service: 'web-2' },
  ]
  assert.deepEqual(orderOps(consumer).map((o) => o.op), ['add_edge', 'deploy'])

  // The provider still deploys before the edge that reads its URL.
  const both = [
    { op: 'deploy', service: 'web-2' },
    { op: 'add_edge', providerService: 'api', consumerService: 'web-2' },
    { op: 'deploy', service: 'api' },
  ]
  assert.deepEqual(
    orderOps(both).map((o) => `${o.op}:${o.service ?? o.providerService}`),
    ['deploy:api', 'add_edge:api', 'deploy:web-2'],
  )
})

test('deploy is requested before the link that needs its URL', async () => {
  await withApi({
    [`GET ${base}`]: { project: { githubUrl: 'https://github.com/divy13ansh/BALD' } },
    [`GET ${base}/services`]: { services: SERVICES },
    [`POST ${base}/services/svc_47bf2e43f0eb4e138f851528525f6f0b/deployments`]: {
      deployment: { deploymentId: 'dep_1', status: 'queued' },
    },
    'GET /api/v1/deployments/dep_1': { deployment: { id: 'dep_1', status: 'healthy' } },
    [`POST ${base}/services/svc_294fab7f064f4b059b5efdd729f24969/links`]: { varName: 'API_URL' },
  }, async (calls) => {
    // The shape the model proposed: the link before the deploy.
    const results = await applyOps({
      projectId: project,
      userId: 'usr_test',
      deploymentPollMs: 0,
      ops: [
        { op: 'add_edge', to: 'site', from: 'api', varName: 'API_URL' },
        { op: 'deploy', service: 'api' },
      ],
    })

    assert.deepEqual(results.map((r) => r.ok), [true, true], JSON.stringify(results))
    const posts = calls.filter((c) => c.key.startsWith('POST')).map((c) => c.key)
    assert.match(posts[0], /deployments$/)
    assert.match(posts[1], /links$/)
  })
})

test('ops after a failure are reported as not attempted, not dropped', async () => {
  await withApi({
    [`GET ${base}`]: { project: {} },
    [`GET ${base}/services`]: { services: SERVICES },
  }, async () => {
    const results = await applyOps({
      projectId: project,
      userId: 'usr_test',
      ops: [
        { op: 'add_edge', to: 'site', from: 'ghost' },
        { op: 'deploy', service: 'api' },
      ],
    })

    assert.equal(results.length, 2)
    assert.equal(results[0].ok, false)
    assert.equal(results[1].skipped, true)
    assert.match(results[1].detail, /not attempted/)
  })
})

const apiDeploy = `POST ${base}/services/${SERVICES[1].id}/deployments`

test('a queued deployment is polled by real ID and reports an asynchronous build failure', async () => {
  const states = [
    { id: 'dep_django', status: 'building' },
    { id: 'dep_django', status: 'failed', errorMessage: "No module named 'django'" },
  ]
  await withApi({
    [`GET ${base}/services`]: { services: SERVICES },
    [apiDeploy]: { deployment: { id: 'dep_django', status: 'queued' } },
    'GET /api/v1/deployments/dep_django': () => ({ deployment: states.shift() }),
  }, async (calls) => {
    const statuses = []
    const result = await applyOps({
      projectId: project, userId: 'usr_test', deploymentPollMs: 0,
      onDeploymentStatus: ({ status }) => statuses.push(status),
      ops: [{ op: 'deploy', service: 'api' }, { op: 'add_edge', from: 'api', to: 'site' }],
    })
    assert.deepEqual(statuses, ['queued', 'building', 'failed'])
    assert.equal(result[0].ok, false)
    assert.match(result[0].detail, /No module named 'django'/)
    assert.equal(result[1].skipped, true)
    assert.equal(calls.filter((call) => call.key.startsWith('POST')).length, 1)
  })
})

test('a slow deployment stays pending and its dependent link waits', async () => {
  await withApi({
    [`GET ${base}/services`]: { services: SERVICES },
    [apiDeploy]: { deployment: { id: 'dep_slow', status: 'queued' } },
  }, async (calls) => {
    const updates = []
    const result = await applyOps({
      projectId: project, userId: 'usr_test', deploymentWaitMs: 0,
      onDeploymentStatus: (update) => updates.push(update),
      ops: [{ op: 'deploy', service: 'api' }, { op: 'add_edge', from: 'api', to: 'site' }],
    })
    assert.equal(result[0].pending, true)
    assert.deepEqual(result[0].deployment, { deploymentId: 'dep_slow', name: 'api', status: 'queued' })
    assert.equal(updates.at(-1).followup, true)
    assert.equal(result[1].skipped, true)
    assert.equal(calls.filter((call) => call.key.startsWith('POST')).length, 1)
  })
})

test('a partial plan can reuse the matching Render service and configure Django in place', async () => {
  const patch = {
    renderRuntime: 'python',
    installCommand: 'pip install -r requirements.txt',
    buildCommand: 'python manage.py collectstatic --noinput',
    preDeployCommand: 'python manage.py migrate --noinput',
    startCommand: 'gunicorn oaktrek.wsgi:application',
  }
  await withApi({
    [`GET ${base}`]: { project: { githubUrl: 'https://github.com/divy13ansh/BALD' } },
    [`GET ${base}/services`]: { services: SERVICES },
    [`PATCH ${base}/services/${SERVICES[1].id}`]: {},
  }, async (calls) => {
    const result = await applyOps({
      projectId: project, userId: 'usr_test',
      ops: [
        { op: 'add_node', name: 'api', serviceType: 'backend', target: 'render' },
        { op: 'update_service', service: 'api', patch },
      ],
    })
    assert.ok(result.every((r) => r.ok), JSON.stringify(result))
    assert.match(result[0].detail, /Reused existing service/)
    assert.ok(!calls.some((call) => call.key.startsWith('POST')))
    const body = calls.find((call) => call.key.startsWith('PATCH')).body
    assert.deepEqual(body.serviceConfig.render, { runtime: 'python', installCommand: patch.installCommand })
    assert.equal(body.preDeployCommand, patch.preDeployCommand)
  })
})

// ---------------------------------------------------------------------------
// Edge direction.
//
// "from/to" reads like data flow, so a live turn wired web-2 (frontend) as the
// *provider* of api's URL. The roles are now named after what they do.
// ---------------------------------------------------------------------------

test('add_edge accepts providerService/consumerService and normalizes them', async () => {
  const { validateOps } = await import('../ops.js')
  const { ops, errors } = validateOps([
    { op: 'add_edge', providerService: 'api', consumerService: 'web-2', varName: 'VITE_API_URL' },
  ])

  assert.deepEqual(errors, [])
  assert.equal(ops[0].from, 'api')
  assert.equal(ops[0].to, 'web-2')
})

test('the old from/to spelling still validates, so a pending plan survives', async () => {
  const { validateOps } = await import('../ops.js')
  const { ops, errors } = validateOps([{ op: 'add_edge', from: 'api', to: 'web-2' }])

  assert.deepEqual(errors, [])
  assert.equal(ops[0].from, 'api')
})

test('a missing side names the field that is missing', async () => {
  const { validateOps } = await import('../ops.js')
  const one = validateOps([{ op: 'add_edge', consumerService: 'web-2' }])
  assert.match(one.errors.join(' '), /providerService/)

  const two = validateOps([{ op: 'add_edge', providerService: 'api' }])
  assert.match(two.errors.join(' '), /consumerService/)
})

test('an edge from a service to itself is refused', async () => {
  const { validateOps } = await import('../ops.js')
  const { errors } = validateOps([{ op: 'add_edge', providerService: 'api', consumerService: 'api' }])
  assert.match(errors.join(' '), /must differ/)
})

test('setting a deploy target merges config instead of erasing it', async () => {
  // web-2 had no provider at all, so "deploy on vercel" needs a target first.
  // PATCH replaces service_config wholesale, so a naive patch would delete the
  // node's canvas position.
  const web2 = {
    id: 'svc_7669ee2a', projectId: project, name: 'web-2', serviceType: 'frontend',
    serviceConfig: { canvas: { x: 413.7, y: 386.0 }, vercel: { framework: 'remix' } },
  }
  await withApi({
    [`GET ${base}`]: { project: {} },
    [`GET ${base}/services`]: { services: [...SERVICES, web2] },
    [`PATCH ${base}/services/svc_7669ee2a`]: { service: web2 },
  }, async (calls) => {
    const results = await applyOps({
      projectId: project,
      userId: 'usr_test',
      ops: [{ op: 'update_service', service: 'web-2', patch: { buildCommand: 'bun run build', deployTarget: 'vercel' } }],
    })

    assert.equal(results[0].ok, true, results[0].detail)
    const patch = calls.find((c) => c.key.startsWith('PATCH')).body
    assert.equal(patch.buildCommand, 'bun run build')
    assert.equal(patch.deployTarget, undefined, 'deployTarget is intent, not a column')
    assert.deepEqual(patch.serviceConfig.canvas, { x: 413.7, y: 386.0 }, 'canvas position was erased')
    assert.equal(patch.serviceConfig.provider, 'vercel')
    assert.equal(patch.serviceConfig.deployTarget, 'vercel')
    assert.deepEqual(patch.serviceConfig.vercel, { framework: 'remix' }, 'provider settings were erased')
  })
})

test('installCommand is written under the provider key and keeps existing config', async () => {
  // web-3 failed with "npm install exited with 1" (ERESOLVE on esbuild). The fix
  // is a provider install command, which must not wipe the canvas or the links.
  const web3 = {
    id: 'svc_6775115e', projectId: project, name: 'web-3', serviceType: 'frontend',
    serviceConfig: {
      canvas: { x: 700.2, y: 592.3 },
      provider: 'vercel',
      deployTarget: 'vercel',
      preset: 'vite',
      links: { svc_5b3fb914: { url: 'https://api.example.com' } },
    },
  }
  await withApi({
    [`GET ${base}`]: { project: {} },
    [`GET ${base}/services`]: { services: [web3] },
    [`PATCH ${base}/services/svc_6775115e`]: { service: web3 },
  }, async (calls) => {
    const results = await applyOps({
      projectId: project,
      userId: 'usr_test',
      ops: [{
        op: 'update_service',
        service: 'web-3',
        patch: { installCommand: 'bun install', outputDirectory: 'dist', framework: 'vite' },
      }],
    })

    assert.equal(results[0].ok, true, results[0].detail)
    const patch = calls.find((c) => c.key.startsWith('PATCH')).body
    assert.equal(patch.installCommand, undefined, 'provider settings are not service columns')
    assert.deepEqual(patch.serviceConfig.vercel, {
      installCommand: 'bun install',
      outputDirectory: 'dist',
      framework: 'vite',
    })
    assert.deepEqual(patch.serviceConfig.canvas, { x: 700.2, y: 592.3 }, 'canvas was erased')
    assert.deepEqual(patch.serviceConfig.links, { svc_5b3fb914: { url: 'https://api.example.com' } }, 'links were erased')
    assert.equal(patch.serviceConfig.deployTarget, 'vercel')
  })
})
