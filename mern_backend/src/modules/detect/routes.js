// GET /api/v1/projects/:projectId/services/:serviceId/detect
//
// Reads one directory of the service's repository with the user's own GitHub
// token and answers with the install / build / start commands that directory
// implies. Nothing is written: the browser shows the result and the user
// decides whether to keep it, so this is a read-only lookup and not a PATCH.
//
// Scoped under a service for two reasons. It is where the ownership check
// already lives (`getService` joins `projects` on `user_id`), and the stored
// row supplies the repository and branch — the query only has to carry what
// the user has edited but not yet saved.
//
// The reading and the detection are in `reader.js` and `engine.js`; this file
// is only the HTTP shell.

import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { getService } from '../services/repository.js';
import { detectRepository } from './service.js';

/**
 * Every field is optional and falls back to the saved row.
 *
 * The overrides exist because the button sits next to the root-directory input:
 * the user types `apps/web`, clicks detect, and expects the commands for
 * `apps/web` — not for the `.` that is still in the database.
 */
const querySchema = z.object({
  repository: z.string().min(1).max(255).optional(),
  branch: z.string().min(1).max(255).optional(),
  rootDirectory: z.string().max(255).optional(),
}).strict();

const router = Router({ mergeParams: true });
router.use(requireAuth);

router.get('/', validate(querySchema, 'query'), asyncHandler(async (req, res) => {
  const { projectId, serviceId } = req.params;
  const service = await getService(req.userId, projectId, serviceId);

  if (service.serviceType === 'database' || service.serviceType === 'resource') {
    const e = new Error(`A ${service.serviceType} node has no repository to inspect`);
    e.status = 400; e.code = 'UNSUPPORTED_SERVICE_TYPE'; throw e;
  }

  res.json({
    detection: await detectRepository({
      userId: req.userId,
      repository: req.query.repository ?? service.repository,
      branch: req.query.branch ?? service.branch,
      rootDirectory: req.query.rootDirectory ?? service.rootDirectory,
    }),
  });
}));

export default router;
