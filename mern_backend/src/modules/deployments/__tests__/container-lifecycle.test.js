import assert from 'node:assert/strict';
import test from 'node:test';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@localhost/shipyard_test',
  FRONTEND_URL: 'http://localhost:5173',
  GITHUB_CLIENT_ID: 'test-client',
  GITHUB_CLIENT_SECRET: 'test-secret',
  GITHUB_CALLBACK_URL: 'http://localhost:3001/api/v1/auth/github/callback',
  JWT_SECRET: 'test-secret-long-enough-for-schema',
  TOKEN_ENCRYPTION_KEY: 'test-key',
  CMS_BASE_URL: 'http://localhost:8001',
  CMS_INTERNAL_KEY: 'test-cms-internal-key',
});

const { pool } = await import('../../../db/pool.js');
const { deleteProject } = await import('../../projects/repository.js');
const { deleteService } = await import('../../services/repository.js');
const { cancelDeployment, recordWorkerStatus } = await import('../service.js');

const row = {
  deployment_id: 'dep_1',
  service_id: 'svc_1',
  project_id: 'prj_1',
  status: 'deploying',
  container_id: 'candidate_id',
  config_snapshot: { provider: { type: 'container' } },
};

function mockDelete(t, status = 'healthy', failQueue = false) {
  const calls = [];
  const client = {
    async query(sql, args) {
      if (sql.includes('SELECT project_id')) return { rows: [{ project_id: 'prj_1' }] };
      if (sql.includes('SELECT service_id FROM services')) {
        return { rows: [{ service_id: 'svc_1' }, { service_id: 'svc_2' }] };
      }
      if (sql.includes('SELECT s.service_id')) return { rows: [{ service_id: 'svc_1' }] };
      if (sql.includes('FROM deployments')) {
        assert.match(sql, /FOR UPDATE/);
        return {
          rows: args[0].map((service_id) => ({
            service_id,
            deployment_id: `dep_${service_id}`,
            container_id: `ctr_${service_id}`,
            status,
          })),
        };
      }
      calls.push(sql.split(/\s+/)[0]);
      return { rows: [] };
    },
    release() { calls.push('release'); },
  };
  t.mock.method(pool, 'connect', async () => client);
  const jobs = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(new URL(url).pathname, '/api/v1/deletions');
    jobs.push(JSON.parse(request.body));
    calls.push('enqueue');
    return failQueue ? new Response('{}', { status: 503 }) : new Response('{}', { status: 202 });
  });
  return { calls, jobs };
}

test('project deletion queues containers for every owned service before the cascade', async (t) => {
  const { calls, jobs } = mockDelete(t);
  await deleteProject('owner', 'prj_1');
  assert.deepEqual(calls, ['BEGIN', 'enqueue', 'enqueue', 'DELETE', 'COMMIT', 'release']);
  assert.deepEqual(jobs.map(({ container_id, after_delete, project_id }) =>
    [container_id, after_delete, project_id]
  ), [['ctr_svc_1', 'project', 'prj_1'], ['ctr_svc_2', 'project', 'prj_1']]);
});

test('service deletion queues only its own containers and waits for commit', async (t) => {
  const { calls, jobs } = mockDelete(t);
  const result = await deleteService('owner', 'prj_1', 'svc_1');
  assert.deepEqual(calls, ['BEGIN', 'enqueue', 'DELETE', 'COMMIT', 'release']);
  assert.equal(result.queued, 1);
  assert.equal(jobs[0].after_delete, 'service');
  assert.equal(jobs[0].service_id, 'svc_1');
});

test('active deployments and unavailable queues leave the owning rows in place', async (t) => {
  await t.test('active deployment prevents even queuing teardown', async (t) => {
    const { calls, jobs } = mockDelete(t, 'deploying');
    await assert.rejects(deleteProject('owner', 'prj_1'), { code: 'ACTIVE_DEPLOYMENTS' });
    assert.deepEqual(calls, ['BEGIN', 'ROLLBACK', 'release']);
    assert.equal(jobs.length, 0);
  });
  await t.test('failed enqueue rolls back service deletion', async (t) => {
    const { calls } = mockDelete(t, 'healthy', true);
    await assert.rejects(deleteService('owner', 'prj_1', 'svc_1'), { code: 'QUEUE_UNAVAILABLE' });
    assert.deepEqual(calls, ['BEGIN', 'enqueue', 'ROLLBACK', 'release']);
  });
});

test('cancellation wins before teardown is enqueued and uses the latest candidate ID', async (t) => {
  const calls = [];
  const cancelled = { ...row, status: 'cancelled', container_id: 'new-candidate-id' };
  t.mock.method(pool, 'query', async (sql, args) => {
    if (sql.startsWith('SELECT')) return { rows: [row] };
    if (args[1] === 'cancelled') {
      assert.match(sql, /AND \(\$9::text\[\] IS NULL OR status = ANY\(\$9\)\)/);
      assert.ok(args[8].includes('deploying'));
      assert.ok(!args[8].includes('healthy'));
      calls.push('cancelled');
    }
    return { rows: [cancelled] };
  });
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    assert.equal(JSON.parse(request.body).container_id, 'new-candidate-id');
    calls.push('enqueue');
    return new Response('{}', { status: 202 });
  });
  assert.equal((await cancelDeployment('owner', 'dep_1')).status, 'cancelled');
  assert.deepEqual(calls, ['cancelled', 'enqueue']);
});

test('cancellation that loses to promotion returns a conflict without teardown', async (t) => {
  t.mock.method(pool, 'query', async (sql) => ({ rows: sql.startsWith('SELECT') ? [row] : [] }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 202 }));
  await assert.rejects(cancelDeployment('owner', 'dep_1'), { status: 409 });
  assert.equal(fetch.mock.callCount(), 0);
});

test('a worker callback that loses to cancellation leaves cancellation in place', async (t) => {
  t.mock.method(pool, 'query', async (sql, args) => {
    if (sql.startsWith('SELECT')) return { rows: [row] };
    assert.ok(!args[8].includes('cancelled'));
    return { rows: [] };
  });
  assert.equal((await recordWorkerStatus('dep_1', { status: 'healthy' })).applied, false);
});
