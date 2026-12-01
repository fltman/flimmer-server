/**
 * The project package (`.flimmerproject`, docs/PROJECT-PACKAGE.md): one project, Flimmer to
 * Flimmer, between two servers or between a server and Flimmer on a Mac alone.
 *
 *   POST   /api/projects/:projectId/package        export, as a job (202): owner and editor only
 *   POST   /api/projects/import-package?workspaceId=…
 *                                                  import: the body IS the package
 *                                                  (application/zip), checked before the job
 *                                                  starts (400 `package_invalid`), then a job (202)
 *   GET    /api/project-packages/:jobId            the job: queued, running, done, failed, canceled
 *   GET    /api/project-packages/:jobId/file       a done export's package
 *   DELETE /api/project-packages/:jobId            cancel a job (or discard a finished one)
 *
 * A job is its starter's alone. The import creates a NEW project with new ids and never writes
 * over anything. The free space is checked before either writes (507 `not_enough_space`).
 *
 * An import may name its own job id in the header `X-Flimmer-Package-Job` (`pkg_` and 32 hex
 * digits, new: 400 `validation_failed` otherwise). The app can then stop the import
 * with `DELETE /api/project-packages/<that id>` before it has read the 202 that says the id: a
 * stop that came after the server answered and before the app had the answer used to send
 * nothing, and the project was made anyway. An older server ignores the header.
 */
import fs from 'fs';
import { Router, type Request, type Response } from 'express';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { projects } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { NO_BODY, declareBody, unknownFieldAnswer } from '../lib/strict-body.js';
import { fail, failWith, HttpError, sendError } from '../lib/http-errors.js';
import { mediaCaller } from '../lib/own-media.js';
import { projectRole } from '../services/access.js';
import { requireOwnCanvasMedia } from '../lib/canvas-media.js';
import { ZipTooLarge } from '../lib/zip.js';
import { packageLimits, PACKAGE_CONTENT_TYPE } from '../services/project-package/format.js';
import { writeProjectPackage } from '../services/project-package/export.js';
import { importPackage, inspectPackage, PackageInvalid, PackageMediaMismatch, PackageNewerFormat } from '../services/project-package/import.js';
import {
  NotEnoughSpace, PACKAGE_JOB_ID, cancelPackageJob, createPackageJob, discardPackageJob, finish, isCanceled, isFinished, packageJob,
  packageJobIdInUse, publicPackageJob, requireSpace, stagingDir, stagingPath, type PackageJob,
} from '../services/project-package/jobs.js';

const router = Router();
router.use(requireAuth);

const IMPORT_QUERY = ['workspaceId'] as const;
/** The import's own job id, chosen by the app (see the file comment). */
export const PACKAGE_JOB_HEADER = 'x-flimmer-package-job';
const IMPORT_TYPES = new Set(['application/zip', 'application/octet-stream', PACKAGE_CONTENT_TYPE, 'application/x-zip-compressed']);

/** What a job's failure says (`job.error`): a code from error-codes.json and the English words. */
class ProjectGone extends Error { constructor() { super('The project is gone (in the trash, or removed)'); } }

function jobError(err: unknown): { code: string; message: string; [k: string]: unknown } {
  if (err instanceof ProjectGone) return { code: 'not_found', message: err.message, what: 'project' };
  if (err instanceof NotEnoughSpace) return { code: 'not_enough_space', message: err.message, needed: err.needed, available: err.available };
  if (err instanceof ZipTooLarge) return { code: 'package_too_large', message: err.message };
  if (err instanceof PackageMediaMismatch) return { code: 'package_media_mismatch', message: err.message, file: err.file, reason: err.reason };
  if (err instanceof PackageInvalid) return { code: 'package_invalid', message: err.message, reason: err.reason };
  // The failure's own words are for the log; the answer says what kind it was (a database error
  // can quote values, and a path the server's folders).
  console.error('[project package] job failed:', err);
  return { code: 'internal_error', message: 'The package job failed inside the server' };
}

/** Runs a job's work and records how it ended. */
function run(job: PackageJob, work: () => Promise<{ result: Record<string, unknown>; keep?: string[] }>): void {
  void (async () => {
    try {
      const { result, keep } = await work();
      finish(job, { status: 'done', result, keep });
    } catch (err) {
      if (isCanceled(err) || job.controller.signal.aborted) finish(job, { status: 'canceled' });
      else finish(job, { status: 'failed', error: jobError(err) });
    }
  })();
}

// ---- Export ------------------------------------------------------------------------------------

declareBody('POST', '/projects/:projectId/package', NO_BODY, { why: 'the project is in the path; the package has no options' });
router.post('/projects/:projectId/package', async (req, res) => {
  const projectId = String(req.params.projectId);
  const [project] = await db.select({ workspaceId: projects.workspaceId }).from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletedAt)));
  if (!project) { fail(res, 404, 'not_found', 'Project not found', { what: 'project' }); return; }
  const workspaceId = project.workspaceId;
  const job = createPackageJob({ kind: 'package_export', userId: req.user!.userId, workspaceId, projectId, phase: 'collecting' });
  // Only the user's own files go into the package: the caller of this request.
  const caller = mediaCaller(req);
  run(job, async () => {
    const written = await writeProjectPackage(projectId, job, caller);
    if (!written) throw new ProjectGone();
    return {
      result: {
        fileName: written.fileName, size: written.size, mediaFiles: written.media,
        counts: written.manifest.counts, omitted: written.manifest.omitted, formatVersion: written.manifest.formatVersion,
        // Files the project's rows name that are not the user's: left out, never read.
        ...(written.skippedMedia ? { skippedMedia: written.skippedMedia } : {}),
        download: `/api/project-packages/${job.id}/file`,
      },
      keep: [written.file],
    };
  });
  res.status(202).json({ data: { job: publicPackageJob(job) } });
});

// ---- Import ------------------------------------------------------------------------------------

/** Streams the request's body to `file`, at most `max` bytes (false when it was more). */
async function receive(req: Request, file: string, max: number): Promise<boolean> {
  let seen = 0;
  let over = false;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      if (seen > max) { over = true; done(new Error('too large')); return; }
      done(null, chunk);
    },
  });
  try {
    await pipeline(req, limit, fs.createWriteStream(file, { mode: 0o600, flags: 'wx' }));
    return true;
  } catch (err) {
    if (over) return false;
    throw err;
  }
}

declareBody('POST', '/projects/import-package', NO_BODY, {
  why: 'the body is the package itself (application/zip), streamed to a file; the query takes workspaceId and nothing else',
});
router.post('/projects/import-package', async (req: Request, res: Response) => {
  // `token` is the sign-in where a header cannot be set (middleware/auth.ts), not a parameter.
  const unknown = Object.keys(req.query).filter((k) => k !== 'token' && !(IMPORT_QUERY as readonly string[]).includes(k)).sort();
  if (unknown.length) { failWith(res, 400, unknownFieldAnswer(unknown, [...IMPORT_QUERY])); return; }
  const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!IMPORT_TYPES.has(type)) {
    fail(res, 415, 'unsupported_file_type', 'Send the package itself as the body, with Content-Type application/zip');
    return;
  }
  const limits = packageLimits();
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limits.maxPackageBytes) {
    fail(res, 413, 'file_too_large', 'The package is over the size limit', { maxBytes: limits.maxPackageBytes });
    return;
  }
  const ownId = req.headers[PACKAGE_JOB_HEADER];
  if (ownId !== undefined && (typeof ownId !== 'string' || !PACKAGE_JOB_ID.test(ownId) || packageJobIdInUse(ownId))) {
    fail(res, 400, 'validation_failed', `${PACKAGE_JOB_HEADER} is a new job id: pkg_ and 32 hex digits`);
    return;
  }
  const job = createPackageJob({ kind: 'package_import', userId: req.user!.userId, workspaceId, projectId: null, phase: 'uploading', ...(ownId ? { id: ownId } : {}) });
  try {
    // The upload, and then its files read out of it: room for both.
    requireSpace(stagingDir(), Number.isFinite(declared) && declared > 0 ? declared * 2 : 0);
    const file = stagingPath(job, 'upload.zip');
    if (!(await receive(req, file, limits.maxPackageBytes))) {
      discardPackageJob(job);
      fail(res, 413, 'file_too_large', 'The package is over the size limit', { maxBytes: limits.maxPackageBytes });
      return;
    }
    // Stopped by its own id while it was being received: nothing more is done, and it says so.
    if (isFinished(job.status)) { res.status(202).json({ data: { job: publicPackageJob(job) } }); return; }
    const inspected = await inspectPackage(file);
    // A node's data keeps its strings; one that names a file of this server's uploads must be
    // the importer's (lib/canvas-media.ts). A package this server wrote has none.
    await requireOwnCanvasMedia(inspected.document.canvas.nodes, mediaCaller(req), null);
    if (isFinished(job.status)) { res.status(202).json({ data: { job: publicPackageJob(job) } }); return; }
    // What of the package's library is restored, and what is skipped and why.
    const lib = inspected.document.library;
    const library = {
      characters: lib?.characters.length ?? 0, locations: lib?.locations.length ?? 0, props: lib?.props.length ?? 0,
      states: lib ? [...lib.characters, ...lib.locations, ...lib.props].reduce((n, e) => n + e.states.length, 0) : 0,
      skipped: inspected.library.skipped, droppedReferences: inspected.library.droppedReferences,
    };
    if (library.skipped.length || library.droppedReferences) {
      console.warn(`[project package] import: ${library.skipped.length} library entries or looks skipped, ${library.droppedReferences} references left out`);
    }
    run(job, async () => {
      const done = await importPackage(inspected, job, { workspaceId, userId: req.user!.userId });
      job.projectId = done.projectId;
      return { result: { projectId: done.projectId, name: done.name, mediaFiles: done.media, counts: inspected.manifest.counts, ignoredFields: inspected.ignoredFields, library } };
    });
    res.status(202).json({ data: { job: publicPackageJob(job), package: {
      name: inspected.manifest.project.name, formatVersion: inspected.manifest.formatVersion, counts: inspected.manifest.counts,
      omitted: inspected.manifest.omitted, ignoredFields: inspected.ignoredFields, library,
    } } });
  } catch (err) {
    // Refused before the job ran: nothing is kept, and the job is gone.
    discardPackageJob(job);
    if (res.headersSent) return;
    if (err instanceof PackageNewerFormat) { fail(res, 400, 'package_newer_format', err.message, { formatVersion: err.formatVersion, supported: 1 }); return; }
    if (err instanceof PackageInvalid) { fail(res, 400, 'package_invalid', err.message, { reason: err.reason, ...err.extra }); return; }
    if (err instanceof NotEnoughSpace) { fail(res, 507, 'not_enough_space', err.message, { needed: err.needed, available: err.available }); return; }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('[project package] import refused:', err);
    fail(res, 500, 'internal_error', 'The package could not be received');
  }
});

// ---- The jobs ----------------------------------------------------------------------------------

/**
 * The caller's own job, else 404. An EXPORT's job (its status and its file) also needs the
 * caller's role in the project NOW, not only when the job was started: a member
 * taken out of the project while the package was being made, or within the 30 minutes it is
 * kept, gets the same 404 as for a job that is not there. `stillMember: false` (the cancel):
 * stopping one's own work says nothing and costs nothing, so it needs no role.
 */
async function ownJob(req: Request, res: Response, opts: { stillMember?: boolean } = { stillMember: true }): Promise<PackageJob | null> {
  let job = packageJob(String(req.params.jobId), req.user!.userId);
  if (job && opts.stillMember && job.kind === 'package_export' && job.projectId
    && !(await projectRole(job.projectId, req.user!.userId))) job = null;
  if (!job) fail(res, 404, 'not_found', 'No package job with that id (finished jobs are kept for 30 minutes)', { what: 'job' });
  return job;
}

router.get('/project-packages/:jobId', async (req, res) => {
  const job = await ownJob(req, res);
  if (job) res.json({ data: { job: publicPackageJob(job) } });
});

router.get('/project-packages/:jobId/file', async (req, res) => {
  const job = await ownJob(req, res);
  if (!job) return;
  const file = job.kind === 'package_export' && job.status === 'done' ? job.files[0] : undefined;
  if (!file || !fs.existsSync(file)) {
    fail(res, 409, 'not_ready', job.kind === 'package_export' ? `The package is not ready (the job is ${job.status})` : 'An import has no file');
    return;
  }
  const name = String(job.result?.fileName ?? 'Project.flimmerproject');
  res.setHeader('Content-Type', PACKAGE_CONTENT_TYPE);
  res.setHeader('Content-Length', String(fs.statSync(file).size));
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
});

router.delete('/project-packages/:jobId', async (req, res) => {
  const job = await ownJob(req, res, { stillMember: false });
  if (!job) return;
  const was = isFinished(job.status);
  cancelPackageJob(job);
  res.json({ data: { job: publicPackageJob(job), discarded: was } });
});

export default router;
