import { forgetUploadOwners } from '../lib/upload-owners.js';
import { Router } from 'express';
import { eq, and, or, ilike, sql, lt, desc, asc, inArray, isNotNull } from 'drizzle-orm';
import multer from 'multer';
import { mkdirSync, existsSync, unlinkSync, renameSync } from 'fs';
import { dirname, join } from 'path';
import { randomUUID } from 'crypto';
import sharp from 'sharp';
import { db } from '../db/index.js';
import { assets, assetVersions } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { workspaceRole, allows, refusal } from '../services/access.js';
import { logActivity } from '../services/activity.js';
import { analyzeAndUpdateAsset, autoAnalyzeAsset } from '../services/vision-analyze.js';
import { generateImageThumbnail, generateVideoThumbnail } from '../services/thumbnails.js';
import { mediaCaller, StoredMediaGate } from '../lib/own-media.js';
import { afterUpload } from '../policy.js';
import { containsPattern, escapeLike } from '../lib/sql-like.js';
import { activeAsset } from '../db/active.js';
import { trashAsset, restoreAsset } from '../services/asset-trash.js';
import { projectScopeOf, inVisibleProject, seesProjectRow } from '../services/project-visibility.js';
import { utf8Names } from '../lib/upload-name.js';
import { uploadsDir } from '../lib/paths.js';
import { ownUploadsAddress } from '../lib/own-address.js';
import { autoAnalyzeDeclined } from '../lib/auto-analyze.js';
import { checkUploadedFilm, FilmNotReadableError, MediaFormatRefusedError } from '../services/ffmpeg-exec.js';
import { isAnimatedPicture } from '../services/still-frame.js';
import type { HdrKind } from '../lib/hdr.js';
import { errorBody, fail, failWith } from '../lib/http-errors.js';
import { flagMissing } from '../services/missing-media.js';
import { assetOfLiveProject } from '../services/project-trash.js';
import { declareBody, declareForm, NO_BODY } from '../lib/strict-body.js';
import { onlyTypes, receiveFile } from '../lib/form-upload.js';

const router = Router();
router.use(requireAuth);

// Ensure upload directory exists
const UPLOADS_DIR = uploadsDir('user');
mkdirSync(UPLOADS_DIR, { recursive: true });

/** What `/assets/upload` takes, and the extension each is stored under. */
const UPLOAD_EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm',
  // QuickTime: what an iPhone and a screen recording on a Mac make (H.264, HEVC, ProRes).
  // `video/quicktime` is the registered type and what macOS and the browsers send for `.mov`.
  'video/quicktime': 'mov',
};

// Multer storage: save to uploads/user/ with unique filenames. The extension follows the
// accepted type, never the client's file name: `/uploads` picks the content type from it, and
// "page.html" sent as image/png must not come back as a web page.
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    cb(null, `${randomUUID()}.${UPLOAD_EXTENSIONS[file.mimetype] ?? 'bin'}`);
  },
});

const ASSET_MAX_BYTES = 500 * 1024 * 1024; // 500MB — video files can be large
const upload = multer(utf8Names({
  storage,
  limits: { fileSize: ASSET_MAX_BYTES },
  // A file of a type that is not taken is refused by name (415) with the whole request: it
  // used to be dropped without a word, and the answer for it alone was "No files provided".
  fileFilter: onlyTypes((file) => Object.hasOwn(UPLOAD_EXTENSIONS, file.mimetype), `pictures and films (${Object.keys(UPLOAD_EXTENSIONS).join(', ')})`),
}));

router.get('/workspaces/:workspaceId/assets', async (req, res) => {
  try {
    const { projectId, type, cursor, limit: limitParam, q } = req.query;
    const pageSize = Math.min(parseInt(limitParam as string) || 60, 200);

    // The assets of a project in the trash are hidden with it (services/project-trash.ts), and an
    // editor or viewer of the workspace sees only the projects they are a member of
    // (services/project-visibility.ts).
    const scope = await projectScopeOf(req.params.workspaceId, req.user!.userId);
    const conditions = [eq(assets.workspaceId, req.params.workspaceId), assetOfLiveProject, inVisibleProject(assets.projectId, scope, assets.createdById)];
    if (projectId && projectId !== 'all') {
      conditions.push(eq(assets.projectId, projectId as string));
    }
    if (type && type !== 'all') {
      conditions.push(eq(assets.type, type as 'image' | 'video' | 'reference'));
    }
    if (cursor) {
      conditions.push(lt(assets.createdAt, new Date(cursor as string)));
    }
    if (q && typeof q === 'string' && q.trim()) {
      const searchTerm = containsPattern(q.trim().toLowerCase());
      conditions.push(
        or(
          ilike(assets.filename, searchTerm),
          sql`${assets.metadata}->>'aiDescription' ILIKE ${searchTerm}`,
          sql`${assets.metadata}->>'prompt' ILIKE ${searchTerm}`,
          sql`${assets.metadata}::text ILIKE ${searchTerm}`,
        )!,
      );
    }

    // Join projects and users for names
    const { projects, users } = await import('../db/schema.js');

    const rows = await db
      .select({
        id: assets.id,
        type: assets.type,
        url: assets.url,
        thumbnailUrl: assets.thumbnailUrl,
        filename: assets.filename,
        width: assets.width,
        height: assets.height,
        mimeType: assets.mimeType,
        createdAt: assets.createdAt,
        metadata: assets.metadata,
        projectId: assets.projectId,
        projectName: projects.name,
        createdByName: users.name,
      })
      .from(assets)
      .leftJoin(projects, eq(assets.projectId, projects.id))
      .leftJoin(users, eq(assets.createdById, users.id))
      .where(and(activeAsset, ...conditions))
      .orderBy(desc(assets.createdAt))
      .limit(pageSize + 1);

    const hasMore = rows.length > pageSize;
    const items = hasMore ? rows.slice(0, pageSize) : rows;

    // Deduplicate by URL within page
    const urlMap = new Map<string, typeof items[0]>();
    for (const asset of items) {
      const key = asset.url;
      const existing = urlMap.get(key);
      if (!existing) {
        urlMap.set(key, asset);
      } else {
        const existingArea = (existing.width || 0) * (existing.height || 0);
        const assetArea = (asset.width || 0) * (asset.height || 0);
        if (assetArea > existingArea) {
          urlMap.set(key, asset);
        }
      }
    }

    const nextCursor = hasMore && items.length > 0
      ? items[items.length - 1].createdAt?.toISOString()
      : null;

    // `fileMissing: true` on an asset whose original is not on disk (services/missing-media.ts).
    res.json({ data: await flagMissing(Array.from(urlMap.values())), nextCursor, hasMore });
  } catch (err) {
    console.error('Get assets error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Assign asset to a project
declareBody('PATCH', '/assets/:assetId/project', ['projectId']);
router.patch('/assets/:assetId/project', async (req, res) => {
  try {
    const { projectId } = req.body;
    const [updated] = await db.update(assets)
      .set({ projectId: projectId || null, updatedAt: new Date() })
      .where(and(eq(assets.id, req.params.assetId), activeAsset))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' });
      return;
    }
    // Whose its files are changed with it: `/uploads` asks again (lib/upload-owners.ts' cache).
    forgetUploadOwners();
    res.json({ data: updated });
  } catch (err) {
    console.error('Assign asset error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// The forms a media URL is stored in: exact, path-only, relative path, with the server's origin.
function urlCandidates(url: string): string[] {
  const candidates = [url];
  try {
    const parsed = new URL(url);
    candidates.push(parsed.pathname); // /uploads/generated/xxx.png
  } catch { /* not a full URL */ }
  if (url.startsWith('/')) {
    candidates.push(url.replace(/^\//, '')); // uploads/generated/xxx.png
  } else if (!url.startsWith('http')) {
    candidates.push(`/${url}`); // uploads/… → /uploads/…
  }
  return [...new Set(candidates)];
}

/** The path of an own file's address without query or fragment (`/uploads/x.png`), else null. */
function ownFilePath(url: string): string | null {
  const own = ownUploadsAddress(url.startsWith('uploads/') ? `/${url}` : url);
  return own ? own.replace(/[?#].*$/s, '') : null;
}

/**
 * Whether a stored address and a given one name the same media: equal in one of the stored
 * forms, or the same own file whatever origin either was written with (an asset stored as
 * `http://localhost:3001/uploads/x.png` is the one a client asks for as `/uploads/x.png`, and
 * the other way round: lib/own-address.ts). Exported for tests.
 */
export function sameMediaUrl(stored: string, url: string): boolean {
  if (urlCandidates(url).includes(stored)) return true;
  const path = ownFilePath(url);
  return !!path && ownFilePath(stored) === path;
}

/**
 * The rows whose `column` may name the same media as `url`: the stored forms, and for an own
 * file any absolute address that ends in its path. The LIKE is a prefilter (another host with
 * the same path matches it too): the caller keeps the rows `sameMediaUrl` agrees with.
 */
export function urlMatches(column: typeof assets.url | typeof assetVersions.url, url: string) {
  const path = ownFilePath(url);
  const exact = inArray(column, urlCandidates(url));
  return path ? or(exact, sql`${column} like ${`http%://%${escapeLike(path)}`}`)! : exact;
}

/**
 * The active assets whose URL names the same media as `url`, the exactly equal one first, then
 * the stored forms in the order `urlCandidates` gives them, then any other origin's.
 */
export async function assetsWithUrl(url: string): Promise<(typeof assets.$inferSelect)[]> {
  const rows = (await db.select().from(assets).where(and(urlMatches(assets.url, url), activeAsset)).orderBy(asc(assets.createdAt)))
    .filter((a) => sameMediaUrl(a.url, url));
  const candidates = urlCandidates(url);
  const rank = (a: typeof assets.$inferSelect) => { const i = candidates.indexOf(a.url); return i < 0 ? candidates.length : i; };
  return rows.sort((a, b) => rank(a) - rank(b));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The asset an image's edits belong to. A save from a linked editor (Glimmer, Photoshop) is
 * uploaded, which makes an asset of its own, and is then recorded as a version of the image's
 * original asset. So a URL that is a version of some asset belongs to that asset, not to the
 * asset its upload made; and when that asset's own URL is in turn a version of another one (a
 * history already split by an older client), the chain is followed back to the first.
 * Without any version, it is the asset with that URL (as /assets/lookup). Only assets in the
 * caller's workspaces are considered. Exported for tests.
 */
export async function assetOfUrl(url: string, userId: string): Promise<{ asset: typeof assets.$inferSelect; via: 'version' | 'url' } | null> {
  const roles = new Map<string, boolean>();
  // A member of the asset's workspace who also sees its project (services/project-visibility.ts).
  const visible = async (a: typeof assets.$inferSelect | undefined) => {
    if (!a) return false;
    if (!roles.has(a.workspaceId)) roles.set(a.workspaceId, !!(await workspaceRole(a.workspaceId, userId)));
    return roles.get(a.workspaceId)! && seesProjectRow(a.workspaceId, userId, a.projectId, a.createdById);
  };
  let found: typeof assets.$inferSelect | undefined;
  const seen = new Set<string>();
  let current = url;
  for (let hop = 0; hop < 25; hop++) {
    const rows = (await db.select({ assetId: assetVersions.assetId, url: assetVersions.url }).from(assetVersions)
      .where(urlMatches(assetVersions.url, current)).orderBy(asc(assetVersions.createdAt)))
      .filter((row) => sameMediaUrl(row.url, current));
    let owner: typeof assets.$inferSelect | undefined;
    for (const { assetId } of rows) {
      if (seen.has(assetId) || !UUID_RE.test(assetId)) continue;
      const a = await db.query.assets.findFirst({ where: and(eq(assets.id, assetId), activeAsset) });
      // An asset that keeps its own URL as its first ("original") version isn't where it came from.
      if (!a || sameMediaUrl(a.url, current) || !(await visible(a))) continue;
      owner = a;
      break;
    }
    if (!owner) break;
    seen.add(owner.id);
    found = owner;
    current = owner.url;
  }
  if (found) return { asset: found, via: 'version' };
  for (const a of await assetsWithUrl(url)) {
    if (await visible(a)) return { asset: a, via: 'url' };
  }
  return null;
}

// Look up an asset by its URL (tries multiple URL formats)
router.get('/assets/lookup', async (req, res) => {
  try {
    const url = req.query.url as string;
    const analyze = req.query.analyze === '1';
    if (!url) {
      fail(res, 400, 'invalid_request', 'url query param required');
      return;
    }

    let asset: typeof assets.$inferSelect | null = (await assetsWithUrl(url))[0] ?? null;

    // Only reveal assets in workspaces the caller belongs to, of a project they see (or of no
    // project, made by them; services/project-visibility.ts).
    if (asset && !(await seesProjectRow(asset.workspaceId, req.user!.userId, asset.projectId, asset.createdById))) asset = null;
    if (!asset) {
      fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' });
      return;
    }

    // If requested ("Analysera"), trigger analysis for assets missing AI description. It is a
    // paid call that writes the asset, so it needs edit rights in the asset's workspace.
    const meta = (asset.metadata as Record<string, unknown>) || {};
    if (analyze && !meta.aiDescription && asset.workspaceId) {
      const role = await workspaceRole(asset.workspaceId, req.user!.userId);
      if (!allows('workspace', role, 'write')) {
        failWith(res, 403, refusal('workspace', role ?? 'none', 'write'));
        return;
      }
      // Only the user's own file goes to the vision model: a stored path is not trusted.
      const gate = await StoredMediaGate.of(mediaCaller(req), asset.url);
      if (gate.reaches(asset.url)) analyzeAndUpdateAsset(asset.id, asset.url, asset.workspaceId).catch(() => {});
    }

    res.json({ data: await flagMissing(asset) });
  } catch (err) {
    console.error('Asset lookup error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.get('/assets/of-url', async (req, res) => {
  try {
    const url = req.query.url;
    if (typeof url !== 'string' || !url) {
      fail(res, 400, 'invalid_request', 'url query param required');
      return;
    }
    const found = await assetOfUrl(url, req.user!.userId);
    if (!found) {
      fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' });
      return;
    }
    res.json({ data: await flagMissing(found.asset), via: found.via });
  } catch (err) {
    console.error('Asset of URL error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.get('/assets/:assetId', async (req, res) => {
  try {
    const asset = await db.query.assets.findFirst({
      where: and(eq(assets.id, req.params.assetId), activeAsset),
    });
    if (!asset) {
      fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' });
      return;
    }
    res.json({ data: await flagMissing(asset) });
  } catch (err) {
    console.error('Get asset error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Upload file(s) — saves to uploads/user/, creates DB asset records. Vision analysis only with
// AUTO_ANALYZE_UPLOADS=true, and never for an upload that says `autoAnalyze=0` (or `false`).
const uploadForm = declareForm('POST', '/assets/upload', ['workspaceId', 'projectId', 'autoAnalyze']);
router.post('/assets/upload', receiveFile(upload.array('files', 20), { fileFields: ['files'], maxBytes: ASSET_MAX_BYTES }), afterUpload, uploadForm, async (req, res) => {
  try {
    const files = req.files as Express.Multer.File[];
    if (!files || files.length === 0) {
      fail(res, 400, 'no_file', 'No files provided');
      return;
    }

    const workspaceId = req.body?.workspaceId || req.query.workspaceId as string | undefined;
    const projectId = req.body?.projectId || req.query.projectId as string | undefined;
    const userId = req.user!.userId;
    // A new version of something that exists, or an upload nobody agreed to pay for: the
    // client can turn the automatic analysis off for this upload, never on.
    const noAnalysis = autoAnalyzeDeclined(req.body?.autoAnalyze, req.query.autoAnalyze);

    const results: { url: string; filename: string; mimeType: string; size: number; hdr?: HdrKind }[] = [];

    // A film is checked by its CONTENT before anything is kept, with one guarded ffprobe run
    // (services/ffmpeg-exec.ts, `checkUploadedFilm`): a format the server's ffmpeg is not let
    // to open (`media_format_refused`, by name), and a file that is no film at all: empty,
    // cut short, text under a film's name, sound without a picture, or another container
    // than its type says (`film_not_readable`; MP4, MOV and WebM are each held to their
    // container). Either would get no thumbnail and fail every render it is in. It is refused
    // here, saying what to do, and nothing of the request is kept.
    const hdrOf = new Map<Express.Multer.File, HdrKind>();
    for (const f of files) {
      if (!f.mimetype.startsWith('video/')) continue;
      try {
        const checked = checkUploadedFilm(f.path, f.mimetype, f.originalname);
        if (checked?.hdr) hdrOf.set(f, checked.hdr);
        // A QuickTime file sent as `video/mp4` is kept as what it is: `<uuid>.mov`,
        // `video/quicktime` (the same name with the other extension; a UUID, so nothing is there).
        if (checked?.storeAs) {
          const filename = f.filename.replace(/\.[^.]*$/, `.${checked.storeAs.extension}`);
          const moved = join(dirname(f.path), filename);
          renameSync(f.path, moved);
          Object.assign(f, { path: moved, filename, mimetype: checked.storeAs.mimeType });
        }
      } catch (err) {
        for (const each of files) { try { unlinkSync(each.path); } catch { /* already gone */ } }
        throw err;
      }
    }

    for (const f of files) {
      const url = `/uploads/user/${f.filename}`;
      let width = 0;
      let height = 0;

      // Read dimensions for images
      if (f.mimetype.startsWith('image/')) {
        try {
          const meta = await sharp(f.path).metadata();
          width = meta.width || 0;
          height = meta.height || 0;
        } catch { /* ignore */ }
      }

      // Save to DB if workspace is known
      if (workspaceId) {
        const isVideo = f.mimetype.startsWith('video/');
        const [asset] = await db.insert(assets).values({
          workspaceId,
          projectId: projectId || null,
          type: isVideo ? 'video' : 'image',
          url,
          filename: f.originalname,
          mimeType: f.mimetype,
          fileSize: f.size,
          width,
          height,
          // An animated GIF or PNG as a shot's picture: the film shows its first frame, and
          // the app says so (services/still-frame.ts).
          metadata: { source: 'upload', ...(!isVideo && isAnimatedPicture(f.path) ? { animated: true } : {}),
            // An HLG or PQ film: shown and rendered in SDR, and the app says so (lib/hdr.ts).
            ...(hdrOf.has(f) ? { hdr: hdrOf.get(f) } : {}) },
          createdById: userId,
        }).returning();

        // Background vision analysis for uploaded images: paid with the server's own key, so
        // only when the operator opted in with AUTO_ANALYZE_UPLOADS=true, and not when the
        // upload declined it.
        if (!isVideo && !noAnalysis) autoAnalyzeAsset(asset.id, url, workspaceId);

        // Fire-and-forget thumbnail generation
        const thumbGen = isVideo
          ? generateVideoThumbnail(f.path, asset.id)
          : generateImageThumbnail(f.path, asset.id);
        thumbGen.then((thumbUrl) => {
          if (thumbUrl) db.update(assets).set({ thumbnailUrl: thumbUrl }).where(eq(assets.id, asset.id)).catch(() => {});
        }).catch(() => {});
      }

      results.push({ url, filename: f.originalname, mimeType: f.mimetype, size: f.size, ...(hdrOf.has(f) ? { hdr: hdrOf.get(f) } : {}) });
    }

    if (workspaceId) {
      logActivity(workspaceId, req.user!.userId, 'uploaded_assets', 'asset', undefined, { count: results.length, filenames: results.map(r => r.filename) });
    }

    res.json({ data: results });
  } catch (err) {
    if (err instanceof MediaFormatRefusedError) { failWith(res, err.status, { ...errorBody(err), format: err.format }); return; }
    if (err instanceof FilmNotReadableError) { failWith(res, err.status, { ...errorBody(err), reason: err.reason }); return; }
    console.error('Upload error:', err);
    fail(res, 500, 'internal_error', 'Upload failed');
  }
});

// On-demand thumbnail: generate if missing, then redirect
router.get('/assets/:assetId/thumbnail', async (req, res) => {
  try {
    const asset = await db.query.assets.findFirst({
      where: and(eq(assets.id, req.params.assetId), activeAsset),
    });
    if (!asset) {
      fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' });
      return;
    }

    // The asset's stored files, for the user who asks: one not theirs is not there.
    const gate = await StoredMediaGate.of(mediaCaller(req), asset.url, asset.thumbnailUrl);
    // If thumbnail already exists on disk, redirect immediately
    if (asset.thumbnailUrl) {
      const thumbPath = gate.file(asset.thumbnailUrl);
      if (thumbPath && existsSync(thumbPath)) {
        res.redirect(302, asset.thumbnailUrl);
        return;
      }
    }

    // Generate thumbnail on demand
    const sourcePath = gate.file(asset.url);
    if (!sourcePath || !existsSync(sourcePath)) {
      fail(res, 404, 'not_found', 'Source file not found', { what: 'source_file' });
      return;
    }

    const thumbUrl = asset.type === 'video'
      ? await generateVideoThumbnail(sourcePath, asset.id)
      : await generateImageThumbnail(sourcePath, asset.id);

    if (!thumbUrl) {
      fail(res, 500, 'internal_error', 'Thumbnail generation failed');
      return;
    }

    await db.update(assets).set({ thumbnailUrl: thumbUrl }).where(eq(assets.id, asset.id));
    res.redirect(302, thumbUrl);
  } catch (err) {
    console.error('Thumbnail error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Search assets by description/keywords
router.get('/workspaces/:workspaceId/assets/search', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const q = (req.query.q as string || '').trim();
    if (!q) {
      res.json({ data: [] });
      return;
    }

    // Search in filename, metadata->aiDescription, and metadata->aiKeywords; an editor or viewer
    // of the workspace only in the projects they are a member of (services/project-visibility.ts).
    const scope = await projectScopeOf(workspaceId, req.user!.userId);
    const result = await db.query.assets.findMany({
      where: and(
        eq(assets.workspaceId, workspaceId),
        activeAsset,
        inVisibleProject(assets.projectId, scope, assets.createdById),
        or(
          ilike(assets.filename, containsPattern(q)),
          sql`${assets.metadata}->>'aiDescription' ILIKE ${containsPattern(q)}`,
          sql`${assets.metadata}::text ILIKE ${containsPattern(q)}`,
        ),
      ),
      orderBy: (a, { desc }) => [desc(a.createdAt)],
      limit: 50,
    });

    res.json({ data: await flagMissing(result) });
  } catch (err) {
    console.error('Asset search error:', err);
    fail(res, 500, 'internal_error', 'Search failed');
  }
});

// ============================================
// The trash: DELETE puts an asset in it (refused while anything uses it), restore takes it
// out. Purged only by `npm run purge:assets` (never automatically). See services/asset-trash.ts.
// ============================================

router.delete('/assets/:assetId', async (req, res) => {
  try {
    const result = await trashAsset(req.params.assetId);
    if (!result) {
      fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' });
      return;
    }
    if ('inUse' in result) {
      fail(res, 409, 'asset_in_use', 'asset_in_use', { message: `The asset is in use (${result.inUse.length}); remove those uses first.`, usedBy: result.inUse });
      return;
    }
    logActivity(result.asset.workspaceId, req.user!.userId, 'trashed_asset', 'asset', result.asset.id, { filename: result.asset.filename });
    res.json({ data: {
      id: result.asset.id,
      deletedAt: result.asset.deletedAt?.toISOString(),
      restore: { method: 'POST', path: `/api/assets/${result.asset.id}/restore` },
    } });
  } catch (err) {
    console.error('Trash asset error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

declareBody('POST', '/assets/:assetId/restore', NO_BODY);
router.post('/assets/:assetId/restore', async (req, res) => {
  try {
    const asset = await restoreAsset(req.params.assetId);
    if (!asset) {
      fail(res, 404, 'not_in_trash', 'Asset not in the trash', { what: 'asset' });
      return;
    }
    logActivity(asset.workspaceId, req.user!.userId, 'restored_asset', 'asset', asset.id, { filename: asset.filename });
    res.json({ data: asset });
  } catch (err) {
    console.error('Restore asset error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// The workspace's trash, most recently trashed first.
router.get('/workspaces/:workspaceId/assets/trash', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 100, 500);
    const scope = await projectScopeOf(req.params.workspaceId, req.user!.userId);
    // assets-scope: trash (lists the trash on purpose)
    const rows = await db.select({
      id: assets.id, type: assets.type, url: assets.url, thumbnailUrl: assets.thumbnailUrl, filename: assets.filename,
      width: assets.width, height: assets.height, mimeType: assets.mimeType, createdAt: assets.createdAt,
      metadata: assets.metadata, projectId: assets.projectId, deletedAt: assets.deletedAt,
    }).from(assets)
      .where(and(eq(assets.workspaceId, req.params.workspaceId), isNotNull(assets.deletedAt), inVisibleProject(assets.projectId, scope, assets.createdById)))
      .orderBy(desc(assets.deletedAt))
      .limit(limit);
    res.json({ data: rows });
  } catch (err) {
    console.error('Asset trash error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
