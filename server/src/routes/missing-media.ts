/**
 * Missing media in server mode (services/missing-media.ts): which assets' own files are not
 * on the server's disk. Both routes only read; nothing is ever deleted or changed.
 *
 *   GET /api/admin/media/missing                  everything, for a server administrator
 *                                                 (`SERVER_ADMIN_EMAILS`; 403 otherwise)
 *   GET /api/projects/:projectId/media/missing    one project, for its members
 *
 * `?fresh=1` checks the disk now instead of using the answer of the last 30 s.
 */
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { serverAdminRefusal } from '../services/server-admin.js';
import { missingMediaReport, projectMissingMedia } from '../services/missing-media.js';

import { fail } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

const REFUSAL_TEXT = {
  not_server_admin: 'Only a server administrator (SERVER_ADMIN_EMAILS) may read the whole server\'s missing-media report. A project member reads their project\'s: GET /api/projects/:projectId/media/missing.',
  no_server_admins: 'SERVER_ADMIN_EMAILS is not set, so nobody may read the whole server\'s missing-media report through the API. Run `npm run media:check` on the server, or set the variable in the server\'s environment.',
} as const;

router.get('/admin/media/missing', async (req, res) => {
  try {
    const refusal = await serverAdminRefusal(req.user!.userId);
    if (refusal) {
      fail(res, 403, 'server_admin_required', REFUSAL_TEXT[refusal], { reason: refusal });
      return;
    }
    res.json({ data: await missingMediaReport({ force: req.query.fresh === '1' }) });
  } catch (err) {
    console.error('Missing media report error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.get('/projects/:projectId/media/missing', async (req, res) => {
  try {
    res.json({ data: await projectMissingMedia(req.params.projectId, { force: req.query.fresh === '1' }) });
  } catch (err) {
    console.error('Project missing media error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
