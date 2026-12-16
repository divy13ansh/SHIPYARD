// Tests for the two pieces of the harness that failed silently in dev and are
// invisible at runtime unless you know what to look for:
//
//   1. the read-tool allowlist, which matched 0 tools because the MCP client
//      prefixes every name with the server key
//   2. Azure endpoint-shape detection, where a v1 base URL fed to the classic
//      client builds a path that cannot exist and answers 404
//
// Run: node --test src/modules/agent/__tests__/tools.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ??= 'postgres://user:pass@localhost:5432/test';
process.env.FRONTEND_URL ??= 'http://localhost:5173';
process.env.GITHUB_CLIENT_ID ??= 'test';
process.env.GITHUB_CLIENT_SECRET ??= 'test';
process.env.GITHUB_CALLBACK_URL ??= 'http://localhost:3001/api/v1/auth/github/callback';
process.env.JWT_SECRET ??= '0123456789012345678901234567890123456789';
process.env.TOKEN_ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const { selectReadTools, bareToolName, READ_TOOLS } = await import('../tools.js');
const { endpointShape } = await import('../graph.js');

const tool = (name) => ({ name });

test('the allowlist matches prefixed MCP tool names', () => {
  // This is the shape @langchain/mcp-adapters actually returns.
  const discovered = [
    tool('shipyard_list_projects'),
    tool('shipyard_get_service'),
    tool('shipyard_deploy_service'),
    tool('shipyard_create_service'),
  ];

  const { kept, dropped } = selectReadTools(discovered);

  assert.deepEqual(kept.map((t) => t.name), ['shipyard_list_projects', 'shipyard_get_service']);
  assert.deepEqual(dropped, ['shipyard_deploy_service', 'shipyard_create_service']);
});

test('the allowlist still matches bare names', () => {
  // If the client is ever configured not to prefix, this must not break.
  const { kept, dropped } = selectReadTools([tool('list_projects'), tool('deploy_service')]);
  assert.deepEqual(kept.map((t) => t.name), ['list_projects']);
  assert.deepEqual(dropped, ['deploy_service']);
});

test('no mutating tool is ever selectable', () => {
  const mutating = [
    'create_project', 'create_service', 'update_service', 'deploy_service',
    'cancel_deployment', 'set_env_var', 'link_service', 'provision_cloudflare_resource',
    'import_cloudflare_resource', 'select_azure_subscription',
  ];
  for (const name of mutating) {
    assert.equal(selectReadTools([tool(name)]).kept.length, 0, `${name} must not be handed to the model`);
  }
});

test('every allowlisted name resolves to something the server exposes', () => {
  // Guards against a typo in READ_TOOLS: an entry that matches nothing is dead
  // weight the agent silently loses access to.
  const { kept } = selectReadTools([...READ_TOOLS].map((n) => tool(`shipyard_${n}`)));
  assert.equal(kept.length, READ_TOOLS.size);
  assert.equal(bareToolName('shipyard_list_projects'), 'list_projects');
  assert.equal(bareToolName('list_projects'), 'list_projects');
});

test('Azure endpoint shape decides the request style', () => {
  // Classic: deployment is a path segment, api-version required.
  assert.equal(endpointShape('https://r.openai.azure.com'), 'classic');
  assert.equal(endpointShape('https://r.openai.azure.com/'), 'classic');
  assert.equal(endpointShape('https://r.services.ai.azure.com'), 'classic');
  // v1: OpenAI-compatible base URL — the deployment goes in the body instead.
  assert.equal(endpointShape('https://r.openai.azure.com/openai/v1'), 'v1');
  assert.equal(endpointShape('https://r.openai.azure.com/openai/v1/'), 'v1');
  assert.equal(endpointShape('https://gateway.example.com/openai/v1'), 'v1');
  assert.equal(endpointShape(undefined), 'classic');
});

// ---------------------------------------------------------------------------
// detect_commands — the canvas's Detect button, given to the agent.
//
// A live turn guessed `npm install` for a repository that ships bun.lock, and the
// build died with ERESOLVE. Detection answers that question from the lockfile.
// ---------------------------------------------------------------------------

const { makeDetectCommandsTool } = await import('../tools.js');

const SERVICES = [
  { id: 'svc_6775', name: 'web-3', serviceType: 'frontend', repository: 'divy13ansh/BALD' },
  { id: 'svc_5b3f', name: 'api', serviceType: 'backend', repository: 'divy13ansh/BALD' },
];

const DETECTION = {
  ecosystem: 'node',
  ecosystemLabel: 'Node.js',
  packageManager: 'bun',
  framework: 'vite',
  serves: 'frontend',
  commands: {
    installCommand: 'bun install',
    buildCommand: 'bun run build',
    startCommand: 'bun run start',
    preDeployCommand: null,
  },
  outputDirectory: 'dist',
  confidence: 'high',
  warnings: [],
  signals: ['package.json', 'bun.lock'],
};

/** Stub the control API and collect what the tool asked for. */
async function withApi(routes, run) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const key = `${init.method ?? 'GET'} ${parsed.pathname}${parsed.search}`;
    calls.push(key);
    const handler = routes[key] ?? routes[key.split('?')[0]];
    if (!handler) return new Response(JSON.stringify({ error: { message: key } }), { status: 404 });
    return new Response(JSON.stringify(handler), { status: 200 });
  };
  try { return await run(calls); } finally { globalThis.fetch = real; }
}

const project = 'prj_test';
const listKey = `GET /api/v1/projects/${project}/services`;

test('detect_commands can inspect a repo before any project or service exists', async () => {
  await withApi({}, async (calls) => {
    const repository = 'https://github.com/example/Mime_ai.git';
    const tool = makeDetectCommandsTool({
      userId: 'usr_test',
      projectId: null,
      detectRepo: async (args) => {
        assert.deepEqual(args, { userId: 'usr_test', repository, branch: undefined, rootDirectory: undefined });
        return {
          branch: 'develop', rootDirectory: '.',
          commands: { installCommand: 'pip install -r requirements.txt', preDeployCommand: 'python manage.py migrate' },
        };
      },
    });
    const result = JSON.parse(await tool.invoke({ repository }));
    assert.equal(result.branch, 'develop');
    assert.deepEqual(result.suggestedPatch, {
      installCommand: 'pip install -r requirements.txt',
      preDeployCommand: 'python manage.py migrate',
    });
    assert.deepEqual(calls, []);
  });
});

test('detect_commands resolves a service by name and returns the detection', async () => {
  await withApi({
    [listKey]: { services: SERVICES },
    [`GET /api/v1/projects/${project}/services/svc_6775/detect`]: { detection: DETECTION },
  }, async (calls) => {
    const tool = makeDetectCommandsTool({ userId: 'usr_test', projectId: project });
    const out = JSON.parse(await tool.invoke({ service: 'web-3' }));

    assert.equal(out.packageManager, 'bun');
    // Flattened so it can be handed straight to update_service.
    assert.deepEqual(out.suggestedPatch, {
      installCommand: 'bun install',
      buildCommand: 'bun run build',
      startCommand: 'bun run start',
      outputDirectory: 'dist',
      framework: 'vite',
    });
    assert.ok(calls.some((c) => c.includes('/svc_6775/detect')), 'detection was not requested');
  });
});

test('detect_commands accepts an id and forwards a subdirectory', async () => {
  await withApi({
    [listKey]: { services: SERVICES },
    [`GET /api/v1/projects/${project}/services/svc_5b3f/detect?rootDirectory=apps%2Fapi`]: { detection: DETECTION },
  }, async () => {
    const tool = makeDetectCommandsTool({ userId: 'usr_test', projectId: project });
    const out = JSON.parse(await tool.invoke({ service: 'svc_5b3f', rootDirectory: 'apps/api' }));
    assert.equal(out.ecosystem, 'node');
  });
});

test('detect_commands names the services that do exist when the name is wrong', async () => {
  await withApi({ [listKey]: { services: SERVICES } }, async () => {
    const tool = makeDetectCommandsTool({ userId: 'usr_test', projectId: project });
    const out = JSON.parse(await tool.invoke({ service: 'web-9' }));

    assert.match(out.error, /web-9/);
    assert.match(out.available, /web-3 \(svc_6775\)/);
    assert.match(out.available, /api \(svc_5b3f\)/);
  });
});

test('detect_commands reports a refused detection instead of throwing', async () => {
  await withApi({
    [listKey]: { services: SERVICES },
    [`GET /api/v1/projects/${project}/services/svc_6775/detect`]: null,
  }, async () => {
    const tool = makeDetectCommandsTool({ userId: 'usr_test', projectId: project });
    const out = JSON.parse(await tool.invoke({ service: 'web-3' }));
    assert.ok(out.error, 'a failure must come back as data the model can read');
  });
});
