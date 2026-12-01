import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import modelRoutes from './models.js';
import imageRoutes from './image.js';
import videoRoutes from './video.js';
import lipsyncRoutes from './lipsync.js';
import portraitRoutes from './portrait.js';
import historyRoutes from './history.js';

const router = Router();
router.use(requireAuth);
router.use(modelRoutes);
router.use(imageRoutes);
router.use(videoRoutes);
router.use(lipsyncRoutes);
router.use(portraitRoutes);
router.use(historyRoutes);

export default router;
