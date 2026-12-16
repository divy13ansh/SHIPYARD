// The global agent: a thread that starts outside any project.
//
// The canvas dock always had a project, so every op path could hardcode
// `/api/v1/projects/${projectId}/...`. The global agent at /agent does not, and
// the two failures that matters are both silent ones:
//
//   * with no project, a URL becomes `/api/v1/projects/null/services` and the
//     op fails with a 404 the model cannot interpret;
//   * a plan that creates a project and then adds nodes must apply the nodes to
//     the project it just made, not to whatever the thread started with.
//
// Run: node --test src/modules/agent/__tests__/global.test.js
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyOps, describeOps, normalizeGithubUrl, orderOps, validateOps,
} from '../ops.js'

const { systemPrompt } = await import('../prompt.js')

/**
 * Replace fetch for one test, recording every request.
 * `routes` maps "METHOD /path" to a reply; anything unstubbed 404s so a missing
 * stub reads as a failure rather than as an empty success.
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
    const reply = typeof handler === 'function' ? handler(calls) : handler
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  return Promise.resolve(run(calls)).finally(() => { globalThis.fetch = real })
}

const NEW_PROJECT = 'prj_new0000000000000000000000000'
const OLD_PROJECT = 'prj_old0000000000000000000000000'

/* ------------------------------------------------------------- url handling */

test('normalizeGithubUrl expands what a user actually types', () => {
  // projects.github_url is NOT NULL and the route validates .url(), so a bare
  // owner/repo has to be expanded rather than rejected.
  assert.equal(normalizeGithubUrl('divy13ansh/BALD'), 'https://github.com/divy13ansh/BALD')
  assert.equal(normalizeGithubUrl('https://github.com/a/b'), 'https://github.com/a/b')
  assert.equal(normalizeGithubUrl('https://github.com/a/b.git'), 'https://github.com/a/b')
  assert.equal(normalizeGithubUrl('git@github.com:a/b.git'), 'https://github.com/a/b')
  assert.equal(normalizeGithubUrl('  a/b  '), 'https://github.com/a/b')
})

/* ----------------------------------------------------------------- ordering */

test('create_project is ordered before everything that needs the project', () => {
  const ordered = orderOps([
    { op: 'deploy', service: 'api' },
    { op: 'add_node', name: 'api', serviceType: 'backend' },
    { op: 'create_project', name: 'shop', githubUrl: 'me/shop' },
  ])
  assert.deepEqual(ordered.map((o) => o.op), ['create_project', 'add_node', 'deploy'])
})

test('create_project validates and describes itself', () => {
  const { ops, errors } = validateOps([{ op: 'create_project', name: 'shop', githubUrl: 'me/shop' }])
  assert.deepEqual(errors, [])
  assert.equal(ops.length, 1)
  assert.match(describeOps(ops)[0], /Create project .shop. from me\/shop/)
})

test('a project named on an op shows up in the approval line', () => {
  const { ops } = validateOps([{ op: 'deploy', service: 'api', project: 'shop' }])
  assert.match(describeOps(ops)[0], /Deploy api in shop/)
})

/* ---------------------------------------------------------------- pre-flight */

test('a global plan with no project and no create_project applies nothing', async () => {
  await withApi({
    'GET /api/v1/projects': { projects: [] },
  }, async (calls) => {
    const results = await applyOps({
      projectId: null,
      userId: 'usr_test',
      ops: [{ op: 'add_node', name: 'api', serviceType: 'backend' }],
    })
    assert.equal(results[0].ok, false)
    assert.equal(results[0].code, 'PROJECT_NOT_RESOLVED')
    assert.match(results[0].detail, /no project in scope/)
    // The whole point: nothing was written.
    assert.equal(calls.filter((c) => c.key.startsWith('POST')).length, 0)
  })
})

test('an op naming a project that does not exist is caught before any write', async () => {
  await withApi({
    'GET /api/v1/projects': { projects: [{ id: OLD_PROJECT, name: 'shop' }] },
  }, async (calls) => {
    const results = await applyOps({
      projectId: null,
      userId: 'usr_test',
      ops: [{ op: 'deploy', service: 'api', project: 'nope' }],
    })
    assert.equal(results[0].ok, false)
    assert.match(results[0].detail, /nope/)
    // And it says what does exist, so the model can correct itself.
    assert.match(results[0].detail, /shop/)
    assert.equal(calls.filter((c) => c.key.startsWith('POST')).length, 0)
  })
})

/* -------------------------------------------------------------- create flow */

test('create_project then add_node applies the node to the NEW project', async () => {
  let created = false
  await withApi({
    'GET /api/v1/projects': () => ({ projects: created ? [{ id: NEW_PROJECT, name: 'shop' }] : [] }),
    'POST /api/v1/projects': () => {
      created = true
      return { project: { id: NEW_PROJECT, name: 'shop', githubUrl: 'https://github.com/me/shop' } }
    },
    [`GET /api/v1/projects/${NEW_PROJECT}`]: { project: { githubUrl: 'https://github.com/me/shop' } },
    [`GET /api/v1/projects/${NEW_PROJECT}/services`]: { services: [] },
    [`POST /api/v1/projects/${NEW_PROJECT}/services`]: { service: { id: 'svc_a', name: 'api' } },
  }, async (calls) => {
    const bound = []
    const results = await applyOps({
      projectId: null,
      userId: 'usr_test',
      onProjectCreated: (id) => { bound.push(id) },
      ops: [
        { op: 'add_node', name: 'api', serviceType: 'backend' },
        { op: 'create_project', name: 'shop', githubUrl: 'me/shop' },
      ],
    })

    assert.ok(results.every((r) => r.ok), JSON.stringify(results))
    assert.equal(results[0].projectId, NEW_PROJECT)
    // The thread binding callback fired with the new id.
    assert.deepEqual(bound, [NEW_PROJECT])
    // The node was created under the new project, and the URL contains no
    // literal "null" — the failure mode this whole test exists for.
    const post = calls.find((c) => c.key === `POST /api/v1/projects/${NEW_PROJECT}/services`)
    assert.ok(post, `services POST missing; calls: ${calls.map((c) => c.key).join(', ')}`)
    assert.ok(!calls.some((c) => c.key.includes('/projects/null')), 'an op targeted a null project')
  })
})

test('the repository is expanded to a URL before the project is created', async () => {
  await withApi({
    'GET /api/v1/projects': { projects: [] },
    'POST /api/v1/projects': { project: { id: NEW_PROJECT, name: 'shop' } },
  }, async (calls) => {
    await applyOps({
      projectId: null,
      userId: 'usr_test',
      ops: [{ op: 'create_project', name: 'shop', githubUrl: 'me/shop' }],
    })
    const post = calls.find((c) => c.key === 'POST /api/v1/projects')
    assert.equal(post.body.githubUrl, 'https://github.com/me/shop')
    assert.equal(post.body.name, 'shop')
  })
})

/* ------------------------------------------------- acting on a named project */

test('an op can name an existing project by name instead of id', async () => {
  await withApi({
    'GET /api/v1/projects': { projects: [{ id: OLD_PROJECT, name: 'shop' }] },
    [`GET /api/v1/projects/${OLD_PROJECT}/services`]: {
      services: [{ id: 'svc_api', name: 'api', serviceType: 'backend' }],
    },
    [`POST /api/v1/projects/${OLD_PROJECT}/services/svc_api/deployments`]: {
      deployment: { id: 'dep_1', status: 'healthy' },
    },
  }, async () => {
    const results = await applyOps({
      projectId: null,
      userId: 'usr_test',
      ops: [{ op: 'deploy', service: 'api', project: 'shop' }],
    })
    assert.equal(results[0].ok, true, JSON.stringify(results))
    assert.match(results[0].detail, /api is healthy/)
  })
})

test('a canvas thread still works with no project named on any op', async () => {
  // The scoped agent must not regress: this is the path the canvas dock uses.
  await withApi({
    [`GET /api/v1/projects/${OLD_PROJECT}/services`]: {
      services: [{ id: 'svc_api', name: 'api', serviceType: 'backend' }],
    },
    [`POST /api/v1/projects/${OLD_PROJECT}/services/svc_api/deployments`]: {
      deployment: { id: 'dep_1', status: 'healthy' },
    },
  }, async (calls) => {
    const results = await applyOps({
      projectId: OLD_PROJECT,
      userId: 'usr_test',
      ops: [{ op: 'deploy', service: 'api' }],
    })
    assert.equal(results[0].ok, true, JSON.stringify(results))
    // The project list is never fetched when no op needs a name resolved.
    assert.ok(!calls.some((c) => c.key === 'GET /api/v1/projects'), 'the project list was fetched needlessly')
  })
})

/* -------------------------------------------------------------------- prompt */

test('the global prompt teaches create_project and naming a project', () => {
  const p = systemPrompt(null)
  assert.match(p, /not inside a project/)
  assert.match(p, /list_projects/)
  assert.match(p, /create_project/)
  assert.doesNotMatch(p, /You are working on project/)
})

test('the scoped prompt still names its project and says nothing about scope', () => {
  const p = systemPrompt('prj_123')
  assert.match(p, /You are working on project prj_123/)
  assert.doesNotMatch(p, /WHICH PROJECT/)
})

test('both prompts keep the approval rule, which is the safety claim', () => {
  for (const pid of [null, 'prj_123']) {
    const p = systemPrompt(pid)
    assert.match(p, /propose_plan does not apply anything/)
    assert.match(p, /Never claim something was created/)
  }
})
