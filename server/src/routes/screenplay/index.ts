import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import analysisRoutes from './analysis.js';
import crudRoutes from './crud.js';
import versioningRoutes from './versioning.js';

const router = Router();
router.use(requireAuth);
router.use(analysisRoutes);
router.use(crudRoutes);
router.use(versioningRoutes);

export default router;
