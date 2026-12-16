import { createContainerAdapter } from '../providers/container.js';
import { ACTIVE_STATUSES } from './repository.js';

export async function queueContainerTeardowns(client, serviceIds, projectId, afterDelete) {
  const { rows } = await client.query(
    `SELECT deployment_id, service_id, container_id, status FROM deployments
     WHERE service_id = ANY($1) ORDER BY deployment_id FOR UPDATE`,
    [serviceIds]
  );
  if (rows.some((row) => ACTIVE_STATUSES.includes(row.status))) {
    const e = new Error('Non-terminal deployments are in progress. Cancel them before deleting.');
    e.status = 409; e.code = 'ACTIVE_DEPLOYMENTS'; throw e;
  }

  const adapter = createContainerAdapter();
  const containers = new Map();
  for (const row of rows) {
    if (!row.container_id || containers.has(row.container_id)) continue;
    await adapter.destroy({
      containerId: row.container_id,
      deploymentId: row.deployment_id,
      serviceId: row.service_id,
      projectId,
      reason: 'service_deleted',
      afterDelete,
    });
    containers.set(row.container_id, { containerId: row.container_id, queued: true });
  }
  return { queued: containers.size, containers: [...containers.values()] };
}
