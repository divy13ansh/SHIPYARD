import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DATABASE_URL ??= 'postgres://user:pass@localhost:5432/test';
process.env.FRONTEND_URL ??= 'http://localhost:5173';
process.env.GITHUB_CLIENT_ID ??= 'test';
process.env.GITHUB_CLIENT_SECRET ??= 'test';
process.env.GITHUB_CALLBACK_URL ??= 'http://localhost:3001/api/v1/auth/github/callback';
process.env.JWT_SECRET ??= '0123456789012345678901234567890123456789';
process.env.TOKEN_ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const { verifyDeploymentPlan } = await import('../planning.js');
const { makeCanvasReadTools } = await import('../tools.js');

const project = { id: 'prj_mime', name: 'Mime_ai', githubUrl: 'https://github.com/example/Mime_ai' };
const service = { id: 'svc_drf', name: 'Django API', repository: 'example/Mime_ai', serviceType: 'backend', branch: 'main' };
const account = { userId: 'usr_owner', projectId: project.id };
const readers = {
  projectsFor: async (userId) => {
    assert.equal(userId, account.userId);
    return [project];
  },
  servicesFor: async (userId, projectId) => {
    assert.equal(userId, account.userId);
    assert.equal(projectId, project.id);
    return [service];
  },
  githubToken: async (userId) => {
    assert.equal(userId, account.userId);
    return 'test-github-token';
  },
};

test('deployment preflight rejects an invented DRF service and lists the actual name', async () => {
  const result = await verifyDeploymentPlan({ ...account, ops: [{ op: 'deploy', service: 'DRF', branch: 'master' }] }, {
    ...readers, getBranch: async () => assert.fail('unknown service must fail before branch lookup'),
  });
  assert.deepEqual(result.ops, []);
  assert.match(result.errors[0], /No service named.*DRF.*Available services are Django API/);
});

test('deployment preflight rejects a branch GitHub cannot verify', async () => {
  const result = await verifyDeploymentPlan({ ...account, ops: [{ op: 'deploy', service: service.name, branch: 'master' }] }, {
    ...readers,
    getBranch: async (_token, _owner, _repo, branch) => {
      assert.equal(branch, 'master');
      throw Object.assign(new Error('not found'), { status: 404 });
    },
  });
  assert.deepEqual(result.ops, []);
  assert.match(result.errors[0], /Could not verify branch “master” in example\/Mime_ai/);
});

test('deployment preflight confirms and records the configured branch of the owned service', async () => {
  const result = await verifyDeploymentPlan({
    ...account, projectId: null,
    ops: [{ op: 'deploy', service: service.name, project: project.name }],
  }, {
    ...readers,
    getBranch: async (...args) => assert.deepEqual(args, ['test-github-token', 'example', 'Mime_ai', 'main']),
  });
  assert.deepEqual(result, {
    ops: [{ op: 'deploy', service: service.name, project: project.name, branch: 'main' }],
    errors: [],
  });
});

test('deployment preflight accepts a service created and configured by the same plan', async () => {
  const ops = [
    { op: 'create_project', name: project.name, githubUrl: project.githubUrl },
    { op: 'add_node', name: 'api', serviceType: 'backend' },
    { op: 'update_service', service: 'api', patch: { branch: 'develop' } },
    { op: 'deploy', service: 'api' },
  ];
  const result = await verifyDeploymentPlan({ ...account, projectId: null, ops }, {
    ...readers,
    servicesFor: async () => assert.fail('project does not exist yet'),
    getBranch: async (_token, owner, repo, branch) => assert.deepEqual([owner, repo, branch], ['example', 'Mime_ai', 'develop']),
  });
  assert.deepEqual(result.ops.at(-1), { ...ops.at(-1), branch: 'develop' });
  assert.deepEqual(result.errors, []);
});

test('local canvas reads can identify the service and branch without MCP', async () => {
  const [projects, services] = makeCanvasReadTools(account, readers);
  assert.deepEqual(JSON.parse(await projects.invoke({})).projects, [project]);
  assert.deepEqual(JSON.parse(await services.invoke({})).services, [service]);
});
