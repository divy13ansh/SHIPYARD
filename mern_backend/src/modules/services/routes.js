import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { SERVICE_TYPES } from './serviceTypes.js';
import { listServices, createService, getService, updateService, deleteService, updateServiceCanvas } from './repository.js';
import { consumersOfProvider, kindForProviderType } from '../links/service.js';
import {
  isAllowedTarget, allowedTargetsForServiceType, providerChoiceOf,
} from '../providers/index.js';

/**
 * Rejects a per-service provider choice the service type does not allow.
 *
 * Both spellings are checked, because two branches wrote different keys:
 * `provider` is canonical (Azure's UI) and `deployTarget` is the legacy one
 * the backend target picker wrote. `providerChoiceOf` reads whichever is set.
 *
 * Resolution falls back to the type's default for an unknown value, which is
 * safe but silent — a typo would deploy somewhere the user did not choose and
 * look like a bug in the picker. Failing loudly here is cheaper to diagnose.
 *
 * Absent is always fine: that is a legacy service, and the default covers it.
 */
function assertDeployTarget(serviceType, serviceConfig) {
  const chosen = providerChoiceOf(serviceConfig);
  if (chosen === null) return;
  if (!isAllowedTarget(serviceType, chosen)) {
    const allowed = allowedTargetsForServiceType(serviceType).map((t) => t.provider);
    const e = new Error(
      `Provider "${chosen}" is not available for a ${serviceType} service. `
      + (allowed.length > 0
        ? `Allowed: ${allowed.join(', ')}.`
        : `A ${serviceType} service does not deploy anywhere.`)
    );
    e.status = 400;
    e.code = 'INVALID_DEPLOY_TARGET';
    throw e;
  }
}

// NOT NULL in the schema: service_name, service_type, repository, branch,
// root_directory, service_config. Those can never be patched to null.
// Nullable: provider_connection_id, build_command, pre_deploy_command, start_command.
const CAMEL_TO_SNAKE = {
  name: 'service_name',
  serviceType: 'service_type',
  rootDirectory: 'root_directory',
  buildCommand: 'build_command',
  preDeployCommand: 'pre_deploy_command',
  startCommand: 'start_command',
  serviceConfig: 'service_config',
  providerConnectionId: 'provider_connection_id',
};

// Accept snake_case aliases too (DB is snake_case, API prefers camelCase).
function withAliases(shape) {
  const full = { ...shape };
  for (const [camel, snake] of Object.entries(CAMEL_TO_SNAKE)) {
    if (camel in shape) full[snake] = shape[camel];
  }
  return z.object(full).strict().transform((v) => {
    const out = {};
    for (const camel of Object.keys(shape)) {
      const snake = CAMEL_TO_SNAKE[camel];
      out[camel] = v[camel] !== undefined ? v[camel] : (snake ? v[snake] : undefined);
    }
    return out;
  });
}

const createShape = {
  name: z.string().min(2).max(64).optional(),
  serviceType: z.enum(SERVICE_TYPES).optional(),
  repository: z.string().min(1).max(255).optional(),
  branch: z.string().min(1).max(255).optional(),
  rootDirectory: z.string().min(1).max(255).optional(),
  buildCommand: z.string().max(512).optional(),
  preDeployCommand: z.string().max(512).optional(),
  startCommand: z.string().max(512).optional(),
  serviceConfig: z.record(z.unknown()).optional(),
  providerConnectionId: z.union([z.string(), z.number()]).optional(),
};

const createSchema = withAliases(createShape)
  .refine((v) => !!v.name, { message: 'Required', path: ['name'] })
  .refine((v) => !!v.serviceType, {
    message: `Required — one of ${SERVICE_TYPES.join(', ')}`,
    path: ['serviceType'],
  })
  .refine((v) => v.serviceType === 'resource' || !!v.repository, {
    message: 'Required (repository is NOT NULL)',
    path: ['repository'],
  });

const patchSchema = withAliases({
  name: z.string().min(2).max(64).optional(),
  serviceType: z.enum(SERVICE_TYPES).optional(),
  repository: z.string().min(1).max(255).optional(),
  branch: z.string().min(1).max(255).optional(),
  rootDirectory: z.string().min(1).max(255).optional(),
  buildCommand: z.string().max(512).nullable().optional(),
  preDeployCommand: z.string().max(512).nullable().optional(),
  startCommand: z.string().max(512).nullable().optional(),
  serviceConfig: z.record(z.unknown()).optional(),
  providerConnectionId: z.union([z.string(), z.number()]).nullable().optional(),
});

const router = Router({ mergeParams: true });
router.use(requireAuth);

router.get('/', asyncHandler(async (req, res) => {
  res.json({ services: await listServices(req.userId, req.params.projectId) });
}));

router.post('/', validate(createSchema), asyncHandler(async (req, res) => {
  assertDeployTarget(req.body.serviceType, req.body.serviceConfig);
  const payload = req.body.serviceType === 'resource' && !req.body.repository
    ? { ...req.body, repository: 'cloudflare://resource' }
    : req.body;
  const service = await createService(req.userId, req.params.projectId, payload);
  res.status(201).json({ service });
}));

router.get('/:serviceId', asyncHandler(async (req, res) => {
  res.json({ service: await getService(req.userId, req.params.projectId, req.params.serviceId) });
}));

router.patch('/:serviceId', validate(patchSchema), asyncHandler(async (req, res) => {
  const { projectId, serviceId } = req.params;
  if (providerChoiceOf(req.body.serviceConfig) !== null) {
    // `service_type` cannot be patched, so the stored row is the authority on
    // which targets are allowed.
    const current = await getService(req.userId, projectId, serviceId);
    assertDeployTarget(req.body.serviceType ?? current.serviceType, req.body.serviceConfig);
  }
  res.json({ service: await updateService(req.userId, projectId, serviceId, req.body) });
}));

// Canvas layout is its own endpoint rather than a serviceConfig PATCH: the
// graph editor saves on every drag, and a merge keeps it from touching
// provider settings that live in the same JSONB column.
const canvasSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  dependsOn: z.array(z.string().max(64)).max(32).optional(),
}).strict();

router.patch('/:serviceId/canvas', validate(canvasSchema), asyncHandler(async (req, res) => {
  const service = await updateServiceCanvas(
    req.userId, req.params.projectId, req.params.serviceId, req.body
  );
  res.json({ service });
}));

router.delete('/:serviceId', asyncHandler(async (req, res) => {
  const { projectId, serviceId } = req.params;
  const service = await getService(req.userId, projectId, serviceId);

  // Deleting a node leaves whatever it injected — a connection string, or its
  // own URL — sitting on the services that read it. That is the safe direction
  // (a running container keeps working) but the user must be told, so report
  // who still holds a value. Read before the delete, while the links are still
  // resolvable: ON DELETE CASCADE takes the records with it.
  const orphanedLinks = kindForProviderType(service.serviceType)
    ? await consumersOfProvider(req.userId, projectId, serviceId).catch(() => [])
    : [];

  const teardown = await deleteService(req.userId, projectId, serviceId);
  res.json({ deleted: { id: serviceId }, teardown, orphanedLinks });
}));

export default router;
