import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { fileURLToPath } from 'node:url';
import { createShipyardClient } from '../src/client.js';
import { createShipyardMcpServer } from '../src/server.js';

function mockFetch(routes) {
  return async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}`;
    const handler = routes[key];
    if (!handler) {
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: `No mock for ${key}` } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const body = init.body ? JSON.parse(init.body) : undefined;
    const result = await handler({ body, headers: init.headers });
    return new Response(JSON.stringify(result.body), {
      status: result.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

test('createShipyardClient sends Bearer token and maps Control API errors', async () => {
  let seenAuth = null;
  const client = createShipyardClient({
    baseUrl: 'http://localhost:3001',
    token: 'test-jwt-token',
    fetchImpl: mockFetch({
      'GET /api/v1/projects': ({ headers }) => {
        seenAuth = headers.Authorization;
        return { body: { projects: [{ id: 'p1', name: 'demo' }] } };
      },
      'POST /api/v1/projects/p1/services/s1/deployments': () => ({
        status: 409,
        body: { error: { code: 'AZURE_NOT_CONNECTED', message: 'azure is not connected' } },
      }),
    }),
  });

  const res = await client.listProjects();
  assert.equal(seenAuth, 'Bearer test-jwt-token');
  assert.equal(res.projects[0].name, 'demo');

  await assert.rejects(
    () => client.deployService('p1', 's1'),
    (err) => err.code === 'AZURE_NOT_CONNECTED' && err.status === 409
  );
});

test('MCP server exposes unified tools, resources, prompts, and executes tool calls over InMemoryTransport', async () => {
  const clientApi = createShipyardClient({
    baseUrl: 'http://localhost:3001',
    token: 'test-jwt-token',
    fetchImpl: mockFetch({
      'GET /api/v1/connections': () => ({
        body: {
          supported: ['vercel', 'azure', 'cloudflare', 'render', 'railway'],
          targets: {
            frontend: [{ providerType: 'vercel' }, { providerType: 'azure' }, { providerType: 'cloudflare' }],
            backend: [{ providerType: 'container' }, { providerType: 'azure' }, { providerType: 'render' }, { providerType: 'railway' }],
          },
          connections: [{ id: 'c1', providerType: 'azure', status: 'active' }],
        },
      }),
      'GET /api/v1/connections/database-providers': () => ({
        body: { providers: [{ providerType: 'neon' }, { providerType: 'atlas' }] },
      }),
      'GET /api/v1/connections/container': () => ({
        body: { target: { type: 'container', reachable: true } },
      }),
      'POST /api/v1/projects/p1/services/s1/deployments': ({ body }) => ({
        status: 201,
        body: { deployment: { id: 'd1', status: 'building', provider: { type: 'azure' }, branch: body.branch ?? 'main' } },
      }),
      'POST /api/v1/projects/p1/services/s1/env': ({ body }) => ({
        status: 201,
        body: { var: { id: 'v1', key: body.key, sensitive: body.sensitive, scope: body.scope } },
      }),
    }),
  });

  const mcpServer = createShipyardMcpServer(clientApi);
  const mcpClient = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([
    mcpServer.connect(serverTransport),
    mcpClient.connect(clientTransport),
  ]);

  const { tools } = await mcpClient.listTools();
  const toolNames = tools.map((t) => t.name);
  assert.ok(toolNames.includes('list_providers'));
  assert.ok(toolNames.includes('deploy_service'));
  assert.ok(toolNames.includes('get_deployment_status'));
  assert.ok(toolNames.includes('get_deployment_logs'));
  assert.ok(toolNames.includes('set_env_var'));

  const providersResult = await mcpClient.callTool({ name: 'list_providers', arguments: {} });
  const providersJson = JSON.parse(providersResult.content[0].text);
  assert.equal(providersJson.connections[0].providerType, 'azure');
  assert.equal(providersJson.deploymentProviders.backend.length, 4);

  const deployResult = await mcpClient.callTool({
    name: 'deploy_service',
    arguments: { projectId: 'p1', serviceId: 's1', branch: 'main' },
  });
  const deployJson = JSON.parse(deployResult.content[0].text);
  assert.equal(deployJson.deployment.id, 'd1');

  const envResult = await mcpClient.callTool({
    name: 'set_env_var',
    arguments: { projectId: 'p1', serviceId: 's1', key: 'SECRET_KEY', value: 'super-secret-value' },
  });
  assert.ok(!envResult.content[0].text.includes('super-secret-value'));

  const { resources } = await mcpClient.listResources();
  assert.ok(resources.some((r) => r.uri === 'shipyard://providers'));

  const { prompts } = await mcpClient.listPrompts();
  assert.ok(prompts.some((p) => p.name === 'deploy-service'));

  await mcpClient.close();
  await mcpServer.close();
});

test('Cloudflare catalog tool starts and returns the control-plane response', async () => {
  const catalog = { services: [{ kind: 'r2' }] };
  const server = createShipyardMcpServer(createShipyardClient({
    baseUrl: 'http://localhost:3001',
    token: 'test-token',
    fetchImpl: mockFetch({
      'GET /api/v1/cloudflare/catalog': () => ({ body: catalog }),
    }),
  }));
  const client = new Client({ name: 'cloudflare-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: 'list_cloudflare_catalog', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text), catalog);
  } finally {
    await client.close();
    await server.close();
  }
});

test('the stdio entry point starts and exposes Cloudflare tools', async () => {
  const client = new Client({ name: 'stdio-test-client', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.js', import.meta.url))],
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(tools.some(({ name }) => name === 'list_cloudflare_catalog'));
  } finally {
    await client.close();
  }
});
