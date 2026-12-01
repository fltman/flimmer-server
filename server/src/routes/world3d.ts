import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import sharp from 'sharp';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { world3dModels } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { broadcastToWorkspace } from '../services/ws-broadcast.js';
import { parsePly } from '../services/ply-parser.js';
import { afterUpload } from '../policy.js';
import { sendError, fail, errorCodeOf } from '../lib/http-errors.js';
import { mediaCaller, ownMediaFile, readOwnMedia } from '../lib/own-media.js';
import { modelFileProblem } from '../lib/model-check.js';
import { workspaceRole } from '../services/access.js';
import { seesProjectRow } from '../services/project-visibility.js';
import { createJob, getJob, saveJob } from '../services/jobs.js';
import { trackGeneration, GenerationCanceledError, type GenerationControl } from '../lib/generation-cancel.js';
import { recordAsyncJobCanceled } from '../services/generation-canceled.js';
import { utf8Names } from '../lib/upload-name.js';
import { uploadsDir } from '../lib/paths.js';

import { clientMessage } from '../lib/client-errors.js';
import { declareBody, declareForm, NO_BODY } from '../lib/strict-body.js';
import { answerRefusal, uploadRefusal } from '../lib/form-upload.js';
const router = Router();
router.use(requireAuth);

// ============================================
// 3D Model Upload Setup
// ============================================

const MODEL_UPLOAD_DIR = uploadsDir('3d-models');

if (!fs.existsSync(MODEL_UPLOAD_DIR)) {
  fs.mkdirSync(MODEL_UPLOAD_DIR, { recursive: true });
}

const ALLOWED_3D_EXTENSIONS = ['.usdz', '.obj', '.ply', '.glb', '.gltf', '.splat'];

const modelStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, MODEL_UPLOAD_DIR),
  filename: (_req, _file, cb) => {
    const id = randomUUID();
    const ext = path.extname(_file.originalname).toLowerCase() || '.glb';
    cb(null, `${id}${ext}`);
  },
});

/** The largest model file, in bytes: `WORLD3D_MAX_UPLOAD_MB`, default 500 MB (large scans). */
const MODEL_MAX_BYTES = Math.max(1, Number(process.env.WORLD3D_MAX_UPLOAD_MB) || 500) * 1024 * 1024;

const modelUpload = multer(utf8Names({
  storage: modelStorage,
  limits: { fileSize: MODEL_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_3D_EXTENSIONS.includes(ext)) {
      cb(null, true);
    } else {
      cb(new UnsupportedModelFormat(ext));
    }
  },
}));

class UnsupportedModelFormat extends Error {
  constructor(ext: string) {
    super(`Unsupported 3D format: ${ext || '(no extension)'}. Allowed: ${ALLOWED_3D_EXTENSIONS.join(', ')}`);
  }
}

/** Multer for the one model file, with its refusals as 4xx answers instead of a 500. */
const receiveModel: RequestHandler = (req, res, next) => {
  modelUpload.single('file')(req, res, (err?: unknown) => {
    if (!err) return next();
    const code = (err as { code?: string }).code;
    if (err instanceof UnsupportedModelFormat) {
      fail(res, 400, 'model_format', err.message);
    } else if (code === 'LIMIT_FILE_SIZE') {
      fail(res, 413, 'model_too_large', `The file is larger than ${Math.round(MODEL_MAX_BYTES / (1024 * 1024))} MB.`);
    } else {
      // A misspelt file field (400 `unknown_field`, by name) and multer's other refusals,
      // as on every form route (lib/form-upload.ts).
      const refusal = uploadRefusal(err, { fileFields: ['file'], maxBytes: MODEL_MAX_BYTES });
      if (refusal) answerRefusal(req, res, refusal); else next(err);
    }
  });
};

// ============================================
// In-memory stores
// ============================================

interface World3dJob {
  id: string;
  status: 'processing' | 'completed' | 'failed' | 'canceled';
  progress: number;
  workspaceId: string;
  projectId?: string;
  userId: string;
  imageUrls: string[];
  sceneData?: World3dSceneData;
  error?: string;
  createdAt: Date;
}

interface World3dSceneData {
  type: 'pointcloud';
  pointCount: number;
  positions: number[]; // flat xyz array
  colors: number[];    // flat rgb array (0-1)
  bounds: { min: [number, number, number]; max: [number, number, number] };
}

interface UploadedModel {
  id: string;
  workspaceId: string;
  filename: string;
  originalName: string;
  url: string;
  format: string;
  fileSize: number;
  sceneData?: World3dSceneData; // populated for PLY files
  createdAt: string;
}

// Live jobs. Their state is also persisted (services/jobs.ts) and the finished point cloud is
// written to JOB_SCENE_DIR, so a job outlives a restart: finished ones keep their scene, and
// ones that were running are marked failed on boot (the build is local and can't be resumed).
const jobs = new Map<string, World3dJob>();
const JOB_SCENE_DIR = path.join(MODEL_UPLOAD_DIR, 'jobs');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sceneFile = (jobId: string) => path.join(JOB_SCENE_DIR, `${jobId}.json`);

/** A job from memory or, after a restart, from the database (scene read from disk). */
async function findJob(jobId: string): Promise<World3dJob | null> {
  if (!UUID_RE.test(jobId)) return null;
  const live = jobs.get(jobId);
  if (live) return live;
  const row = await getJob(jobId);
  if (!row || row.kind !== 'world3d') return null;
  let sceneData: World3dSceneData | undefined;
  if (row.status === 'completed') {
    try {
      sceneData = JSON.parse(await fs.promises.readFile(sceneFile(jobId), 'utf8')) as World3dSceneData;
    } catch {
      sceneData = undefined;
    }
  }
  const lost = row.status === 'completed' && !sceneData;
  return {
    id: row.id,
    status: lost ? 'failed' : row.status === 'pending' ? 'processing' : row.status,
    progress: row.status === 'completed' ? 100 : row.progress ?? 0,
    workspaceId: row.workspaceId,
    projectId: row.projectId ?? undefined,
    userId: row.userId,
    imageUrls: ((row.metadata ?? {}).imageUrls as string[] | undefined) ?? [],
    sceneData,
    error: lost ? 'The 3D scene is no longer stored on the server. Please build it again.' : row.error ?? undefined,
    createdAt: row.createdAt,
  };
}

/** Jobs are only visible to their owner and members of their workspace. */
async function canSeeJob(job: World3dJob, userId: string): Promise<boolean> {
  // Its starter, or a member of its workspace who sees its project (or, for a job of no project,
  // the owner and admins: services/project-visibility.ts).
  return job.userId === userId || seesProjectRow(job.workspaceId, userId, job.projectId ?? null, job.userId);
}

/** Map a DB row to the API UploadedModel shape. */
function toModel(row: typeof world3dModels.$inferSelect): UploadedModel {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    filename: row.filename,
    originalName: row.originalName,
    url: row.url,
    format: row.format,
    fileSize: row.fileSize,
    sceneData: (row.sceneData as World3dSceneData | null) ?? undefined,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

/** Safely extract a single string param (Express v5 params can be string | string[]) */
function param(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

// ============================================
// POST /api/world3d/upload — Upload 3D model file
// ============================================

const modelForm = declareForm('POST', '/world3d/upload', ['workspaceId']);
router.post('/world3d/upload', receiveModel, afterUpload, modelForm, async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      fail(res, 400, 'no_file', 'No 3D model file provided');
      return;
    }

    const workspaceId = req.body?.workspaceId as string;
    if (!workspaceId) {
      // Clean up uploaded file on validation failure
      fs.unlinkSync(file.path);
      fail(res, 400, 'invalid_request', 'workspaceId is required');
      return;
    }

    const id = path.basename(file.filename, path.extname(file.filename));
    const ext = path.extname(file.originalname).toLowerCase();

    // The name says what the file should be; the content has to agree (lib/model-check.ts).
    const problem = await modelFileProblem(file.path, ext, file.size);
    if (problem) {
      await fs.promises.unlink(file.path).catch(() => {});
      fail(res, 400, problem.code, problem.message);
      return;
    }

    const model: UploadedModel = {
      id,
      workspaceId,
      filename: file.filename,
      originalName: file.originalname,
      url: `/uploads/3d-models/${file.filename}`,
      format: ext.replace('.', ''),
      fileSize: file.size,
      createdAt: new Date().toISOString(),
    };

    // For PLY files, parse point cloud data so it can be viewed directly
    if (ext === '.ply') {
      try {
        const buffer = fs.readFileSync(file.path);
        const sceneData = parsePly(buffer);
        model.sceneData = sceneData;
      } catch (parseErr) {
        console.error('PLY parse error (file still saved):', parseErr);
        // File is still saved; scene data just won't be available inline
      }
    }

    await db.insert(world3dModels).values({
      id: model.id,
      workspaceId,
      filename: model.filename,
      originalName: model.originalName,
      url: model.url,
      format: model.format,
      fileSize: model.fileSize,
      sceneData: model.sceneData ?? null,
    });

    res.json({ data: model });
  } catch (err) {
    console.error('3D model upload error:', err);
    sendError(res, err);
  }
});

// ============================================
// GET /api/world3d/models?workspaceId=... — List uploaded 3D models
// ============================================

router.get('/world3d/models', async (req, res) => {
  try {
    const workspaceId = req.query.workspaceId as string;
    if (!workspaceId) {
      fail(res, 400, 'invalid_request', 'workspaceId query parameter is required');
      return;
    }

    const rows = await db.select().from(world3dModels)
      .where(eq(world3dModels.workspaceId, workspaceId));

    // Return models without the large sceneData arrays in the list view
    const summary = rows.map((m) => {
      const sceneData = m.sceneData as World3dSceneData | null;
      return {
        id: m.id,
        workspaceId: m.workspaceId,
        filename: m.filename,
        originalName: m.originalName,
        url: m.url,
        format: m.format,
        fileSize: m.fileSize,
        hasSceneData: !!sceneData,
        pointCount: sceneData?.pointCount ?? null,
        createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
      };
    });

    res.json({ data: summary });
  } catch (err) {
    console.error('List 3D models error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /api/world3d/models/:modelId — Get a single model with full scene data
// ============================================

router.get('/world3d/models/:modelId', async (req, res) => {
  try {
    const modelId = param(req.params.modelId);

    const row = await db.query.world3dModels.findFirst({ where: eq(world3dModels.id, modelId) });
    if (row) {
      res.json({ data: toModel(row) });
      return;
    }

    fail(res, 404, 'not_found', 'Model not found', { what: 'model' });
  } catch (err) {
    console.error('Get 3D model error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /api/world3d/models/:modelId/parse — Parse a previously uploaded model
// ============================================

declareBody('POST', '/world3d/models/:modelId/parse', NO_BODY);
router.post('/world3d/models/:modelId/parse', async (req, res) => {
  try {
    const modelId = param(req.params.modelId);

    const model = await db.query.world3dModels.findFirst({ where: eq(world3dModels.id, modelId) });
    if (!model) {
      fail(res, 404, 'not_found', 'Model not found', { what: 'model' });
      return;
    }

    if (model.format !== 'ply') {
      fail(res, 400, 'invalid_request', 'Only PLY files can be parsed into point clouds server-side');
      return;
    }

    const filePath = path.join(MODEL_UPLOAD_DIR, model.filename);
    if (!fs.existsSync(filePath)) {
      fail(res, 404, 'not_found', 'Model file not found on disk', { what: 'model_file' });
      return;
    }

    const buffer = fs.readFileSync(filePath);
    const sceneData = parsePly(buffer);
    const [updated] = await db.update(world3dModels)
      .set({ sceneData })
      .where(eq(world3dModels.id, modelId))
      .returning();

    res.json({ data: toModel(updated) });
  } catch (err) {
    console.error('Parse 3D model error:', err);
    sendError(res, err);
  }
});

// ============================================
// Existing endpoints below
// ============================================

// --- Generate 3D scene from image(s) ---

const generateSchema = z.object({
  // One of this server's own uploads: the bare `/uploads/…` path, or that path on this server's
  // own address as a client has it. Nothing else (lib/own-media.ts).
  imageUrls: z.array(z.string().min(1)).min(1).max(10),
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
});

declareBody('POST', '/world3d/generate', generateSchema);
router.post('/world3d/generate', async (req, res) => {
  try {
    const params = generateSchema.parse(req.body);
    // The picture's bytes, before a job is made: one of this server's own uploads is read from
    // disk (never fetched from the server itself over HTTP: a local helper answers nobody
    // without its secret, and the request would be refused). Anything that is not one of the
    // caller's own files: 404 `not_found` (lib/own-media.ts); nothing is fetched from an address
    // a client gives. Every reference is checked, so that none of them is stored unchecked with
    // the job.
    const caller = mediaCaller(req);
    for (const [i, ref] of params.imageUrls.entries()) await ownMediaFile(ref, `imageUrls[${i}]`, caller);
    const picture = await readOwnMedia(params.imageUrls[0], 'imageUrls[0]', caller);
    const jobId = randomUUID();

    const job: World3dJob = {
      id: jobId,
      status: 'processing',
      progress: 0,
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      userId: req.user!.userId,
      imageUrls: params.imageUrls,
      createdAt: new Date(),
    };

    await createJob({
      id: jobId, kind: 'world3d', workspaceId: job.workspaceId, projectId: job.projectId, userId: job.userId,
      status: 'processing', provider: 'local', metadata: { imageUrls: job.imageUrls },
    });
    jobs.set(jobId, job);
    // Cancellable (DELETE /api/jobs/:id). Made on this server: nothing is sent anywhere, so
    // nothing can have been charged.
    const control = trackGeneration(jobId, {
      kind: 'world3d', userId: job.userId, workspaceId: job.workspaceId, projectId: job.projectId,
      record: async (summary) => {
        job.status = 'canceled';
        await recordAsyncJobCanceled(jobId, summary);
      },
    });

    // Notify that generation started
    broadcastToWorkspace(params.workspaceId, {
      type: 'world3d:started',
      payload: { jobId },
      timestamp: new Date().toISOString(),
    });

    res.json({
      data: { jobId, status: 'processing' },
    });

    // Run generation in background (simulated for now)
    runWorld3dGeneration(job, picture.data, control).catch((err) => {
      console.error('World3D generation error:', err);
    }).finally(() => control.end());
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('World3D generate error:', err);
    sendError(res, err);
  }
});

// --- Check generation status ---

router.get('/world3d/status/:jobId', async (req, res) => {
  try {
    const job = await findJob(req.params.jobId);
    if (!job || !(await canSeeJob(job, req.user!.userId))) {
      fail(res, 404, 'not_found', 'Job not found', { what: 'job' });
      return;
    }

    res.json({
      data: {
        jobId: job.id,
        status: job.status,
        progress: job.progress,
        sceneData: job.sceneData || null,
        error: job.error || null,
      },
    });
  } catch (err) {
    console.error('World3D status error:', err);
    sendError(res, err);
  }
});

// --- Capture a camera view as a new image asset ---

const captureSchema = z.object({
  jobId: z.string().uuid(),
  cameraPosition: z.object({ x: z.number(), y: z.number(), z: z.number() }),
  cameraRotation: z.object({ x: z.number(), y: z.number(), z: z.number() }),
  focalLength: z.number().min(10).max(200),
  width: z.number().int().min(256).max(4096).default(1920),
  height: z.number().int().min(256).max(4096).default(1080),
  workspaceId: z.string().uuid(),
});

declareBody('POST', '/world3d/capture', captureSchema);
router.post('/world3d/capture', async (req, res) => {
  try {
    const params = captureSchema.parse(req.body);
    const job = await findJob(params.jobId);

    if (!job || job.workspaceId !== params.workspaceId) {
      fail(res, 404, 'not_found', 'Job not found', { what: 'job' });
      return;
    }

    if (job.status !== 'completed') {
      fail(res, 400, 'not_ready', 'Scene generation not yet completed');
      return;
    }

    // In a real implementation, we would render the scene server-side
    // or store the capture metadata for the client to use.
    // For now, return capture metadata that the client can use.
    const captureId = randomUUID();

    broadcastToWorkspace(params.workspaceId, {
      type: 'world3d:captured',
      payload: {
        captureId,
        jobId: params.jobId,
        cameraPosition: params.cameraPosition,
        cameraRotation: params.cameraRotation,
        focalLength: params.focalLength,
        width: params.width,
        height: params.height,
      },
      timestamp: new Date().toISOString(),
    });

    res.json({
      data: {
        captureId,
        status: 'captured',
        message: 'Camera view captured. Use the client-side renderer to save the frame.',
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('World3D capture error:', err);
    sendError(res, err);
  }
});

// --- Simulated 3D generation pipeline ---

async function runWorld3dGeneration(job: World3dJob, imgBuf: Buffer, control?: GenerationControl) {
  try {
    // Step 1: Download the source image
    const updateProgress = (progress: number, msg: string) => {
      // A cancel stops it at the next step (lib/generation-cancel.ts).
      control?.throwIfCanceled();
      job.progress = progress;
      broadcastToWorkspace(job.workspaceId, {
        type: 'world3d:progress',
        payload: { jobId: job.id, progress, message: msg },
        timestamp: new Date().toISOString(),
      });
    };

    updateProgress(10, 'Reading image...');

    // Step 2: Resize to manageable size and extract pixel data
    updateProgress(20, 'Analyzing image pixels...');
    const targetSize = 200; // 200x200 = 40,000 points max
    const { data: pixels, info } = await sharp(imgBuf)
      .resize(targetSize, targetSize, { fit: 'inside' })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const { width, height, channels } = info;

    // Step 3: Compute luminance-based depth map
    updateProgress(40, 'Estimating depth from image...');
    await delay(300);

    // Simple edge-aware depth estimation using luminance + gradient
    const luminance: number[] = [];
    for (let i = 0; i < width * height; i++) {
      const r = pixels[i * channels];
      const g = pixels[i * channels + 1];
      const b = pixels[i * channels + 2];
      luminance.push(0.299 * r + 0.587 * g + 0.114 * b);
    }

    // Compute gradient magnitude for edge detection
    const gradient: number[] = new Array(width * height).fill(0);
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;
        const gx = luminance[idx + 1] - luminance[idx - 1];
        const gy = luminance[idx + width] - luminance[idx - width];
        gradient[idx] = Math.sqrt(gx * gx + gy * gy);
      }
    }

    // Normalize gradient
    const maxGrad = Math.max(...gradient, 1);

    updateProgress(60, 'Building 3D point cloud...');
    await delay(300);

    // Step 4: Create point cloud from image pixels
    const positions: number[] = [];
    const colors: number[] = [];
    const aspect = width / height;
    const scaleX = 5 * aspect;
    const scaleY = 5;
    const depthScale = 2.5;

    for (let py = 0; py < height; py++) {
      for (let px = 0; px < width; px++) {
        const idx = py * width + px;
        const r = pixels[idx * channels] / 255;
        const g = pixels[idx * channels + 1] / 255;
        const b = pixels[idx * channels + 2] / 255;
        const lum = luminance[idx] / 255;
        const edge = gradient[idx] / maxGrad;

        // Position: x,y from pixel coords, z from depth estimation
        // Darker areas = further away, edges get pushed back slightly
        const x3d = (px / width - 0.5) * scaleX * 2;
        const y3d = -(py / height - 0.5) * scaleY * 2; // flip Y
        const z3d = (lum - 0.5) * depthScale + edge * 0.3;

        positions.push(x3d, y3d, z3d);
        colors.push(r, g, b);
      }
    }

    // Add some extra points along edges for definition
    updateProgress(80, 'Enhancing edges...');
    for (let py = 1; py < height - 1; py++) {
      for (let px = 1; px < width - 1; px++) {
        const idx = py * width + px;
        const edge = gradient[idx] / maxGrad;
        if (edge > 0.3) {
          // Add extra points near edges with slight noise
          const r = pixels[idx * channels] / 255;
          const g = pixels[idx * channels + 1] / 255;
          const b = pixels[idx * channels + 2] / 255;
          const lum = luminance[idx] / 255;
          const x3d = (px / width - 0.5) * scaleX * 2 + (Math.random() - 0.5) * 0.05;
          const y3d = -(py / height - 0.5) * scaleY * 2 + (Math.random() - 0.5) * 0.05;
          const z3d = (lum - 0.5) * depthScale + edge * 0.5;
          positions.push(x3d, y3d, z3d);
          colors.push(r, g, b);
        }
      }
    }

    updateProgress(90, 'Finalizing scene...');
    const pointCount = positions.length / 3;

    job.sceneData = {
      type: 'pointcloud',
      pointCount,
      positions,
      colors,
      bounds: {
        min: [-scaleX, -scaleY, -depthScale],
        max: [scaleX, scaleY, depthScale],
      },
    };

    // Keep the scene on disk so the finished job survives a restart. Not after a cancel.
    if (control && !control.commit()) throw new GenerationCanceledError(job.id);
    await fs.promises.mkdir(JOB_SCENE_DIR, { recursive: true });
    await fs.promises.writeFile(sceneFile(job.id), JSON.stringify(job.sceneData));
    await saveJob(job.id, {
      status: 'completed', progress: 100,
      resultUrl: `/uploads/3d-models/jobs/${job.id}.json`,
      metadata: { imageUrls: job.imageUrls, pointCount },
    });

    job.status = 'completed';
    job.progress = 100;

    broadcastToWorkspace(job.workspaceId, {
      type: 'world3d:completed',
      payload: {
        jobId: job.id,
        pointCount: job.sceneData.pointCount,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    // Cancelled: the cancel wrote the job and told the clients.
    if (control?.canceled) return;
    job.status = 'failed';
    job.error = clientMessage(err);
    await saveJob(job.id, { status: 'failed', error: job.error }).catch(() => undefined);

    broadcastToWorkspace(job.workspaceId, {
      type: 'world3d:failed',
      payload: { jobId: job.id, error: job.error, ...errorCodeOf(err) },
      timestamp: new Date().toISOString(),
    });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default router;
