import { Router } from 'express';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { eq, and } from 'drizzle-orm';
import { desc } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { scripts, scriptVersions, scriptComments, scriptStash, scriptBranches } from '../../db/schema.js';
import { asyncHandler, param } from '../../middleware/asyncHandler.js';
import { screenplayJsonToYjs } from '../../yjs/hocuspocus.js';
import { refreshLiveScript } from '../../yjs/restore-live.js';
import { contentOf } from '../../yjs/screenplay-text.js';
import { declareBody, NO_BODY } from '../../lib/strict-body.js';

import { fail } from '../../lib/http-errors.js';
const router = Router();

// ============================================
// Script Branches
// ============================================

router.get('/scripts/:scriptId/branches', asyncHandler(async (req, res) => {
  const rows = await db.query.scriptBranches.findMany({
    where: eq(scriptBranches.scriptId, param(req.params.scriptId)),
    orderBy: [desc(scriptBranches.createdAt)],
    columns: { id: true, name: true, parentBranchId: true, createdAt: true, updatedAt: true },
  });
  res.json({ data: rows });
}));

const postScriptsBranchesBody = z.object({ name: z.string().min(1) });
declareBody('POST', '/scripts/:scriptId/branches', postScriptsBranchesBody);
router.post('/scripts/:scriptId/branches', asyncHandler(async (req, res) => {
  const { name } = postScriptsBranchesBody.parse(req.body);
  const script = await db.query.scripts.findFirst({ where: eq(scripts.id, param(req.params.scriptId)) });
  if (!script) { fail(res, 404, 'not_found', 'Script not found', { what: 'script' }); return; }

  const [branch] = await db.insert(scriptBranches).values({
    scriptId: script.id,
    name,
    content: script.content,
    screenplayJson: script.screenplayJson,
  }).returning();

  res.json({ data: branch });
}));

router.get('/scripts/:scriptId/branches/:branchId', asyncHandler(async (req, res) => {
  const branch = await db.query.scriptBranches.findFirst({
    where: and(eq(scriptBranches.id, param(req.params.branchId)), eq(scriptBranches.scriptId, param(req.params.scriptId))),
  });
  if (!branch) { fail(res, 404, 'not_found', 'Branch not found', { what: 'branch' }); return; }
  res.json({ data: branch });
}));

const patchScriptsBranchesBody = z.object({
  content: z.string().optional(),
  screenplayJson: z.any().optional(),
});
declareBody('PATCH', '/scripts/:scriptId/branches/:branchId', patchScriptsBranchesBody);
router.patch('/scripts/:scriptId/branches/:branchId', asyncHandler(async (req, res) => {
  const { content, screenplayJson } = patchScriptsBranchesBody.parse(req.body);

  const [updated] = await db.update(scriptBranches).set({
    ...(content !== undefined ? { content } : {}),
    ...(screenplayJson !== undefined ? { screenplayJson } : {}),
    updatedAt: new Date(),
  }).where(and(eq(scriptBranches.id, param(req.params.branchId)), eq(scriptBranches.scriptId, param(req.params.scriptId)))).returning();

  res.json({ data: updated });
}));

declareBody('POST', '/scripts/:scriptId/branches/:branchId/merge', NO_BODY);
router.post('/scripts/:scriptId/branches/:branchId/merge', asyncHandler(async (req, res) => {
  const branch = await db.query.scriptBranches.findFirst({
    where: and(eq(scriptBranches.id, param(req.params.branchId)), eq(scriptBranches.scriptId, param(req.params.scriptId))),
  });
  if (!branch) { fail(res, 404, 'not_found', 'Branch not found', { what: 'branch' }); return; }

  const script = await db.query.scripts.findFirst({ where: eq(scripts.id, param(req.params.scriptId)) });
  if (script) {
    await db.insert(scriptVersions).values({
      scriptId: script.id,
      content: script.content,
      screenplayJson: script.screenplayJson,
      wordCount: script.content.split(/\s+/).filter(Boolean).length,
      label: `Before merge: ${branch.name}`,
    });
  }

  // Hocuspocus loads `yjsBinary` first, so the merge must replace it too (and the open doc).
  const yjsBinary = branch.screenplayJson
    ? Buffer.from(screenplayJsonToYjs(branch.screenplayJson)).toString('base64')
    : undefined;
  await db.update(scripts).set({
    // `content` is the text of the document merged in (yjs/screenplay-text.ts), not the branch's
    // own text, which is the client's or the screenplay's when the branch was made.
    content: branch.screenplayJson ? contentOf(branch.screenplayJson) : branch.content,
    screenplayJson: branch.screenplayJson,
    ...(yjsBinary ? { yjsBinary } : {}),
    updatedAt: new Date(),
  }).where(eq(scripts.id, param(req.params.scriptId)));
  if (yjsBinary) await refreshLiveScript(param(req.params.scriptId));

  res.json({ data: { success: true, merged: branch.name } });
}));

router.delete('/scripts/:scriptId/branches/:branchId', asyncHandler(async (req, res) => {
  await db.delete(scriptBranches).where(and(eq(scriptBranches.id, param(req.params.branchId)), eq(scriptBranches.scriptId, param(req.params.scriptId))));
  res.json({ data: { success: true } });
}));

// ============================================
// Script Stash
// ============================================

router.get('/scripts/:scriptId/stash', asyncHandler(async (req, res) => {
  const rows = await db.query.scriptStash.findMany({
    where: eq(scriptStash.scriptId, param(req.params.scriptId)),
    orderBy: [desc(scriptStash.createdAt)],
  });
  res.json({ data: rows });
}));

const postScriptsStashBody = z.object({
  // Optional client id (the web client keeps its own `stash-<ms>` id); generated if absent.
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  text: z.string(),
  type: z.string(),
  sceneContext: z.string(),
});
declareBody('POST', '/scripts/:scriptId/stash', postScriptsStashBody);
router.post('/scripts/:scriptId/stash', asyncHandler(async (req, res) => {
  const params = postScriptsStashBody.parse(req.body);

  // Ids are a global primary key: a taken id is a 409, never a 500.
  const [item] = await db.insert(scriptStash).values({
    ...params,
    id: params.id ?? `stash-${randomUUID()}`,
    scriptId: param(req.params.scriptId),
  }).onConflictDoNothing({ target: scriptStash.id }).returning();

  if (!item) {
    fail(res, 409, 'already_exists', 'A stash item with this id already exists', { what: 'stash_item' });
    return;
  }
  res.json({ data: item });
}));

router.delete('/scripts/:scriptId/stash/:itemId', asyncHandler(async (req, res) => {
  await db.delete(scriptStash).where(and(eq(scriptStash.id, param(req.params.itemId)), eq(scriptStash.scriptId, param(req.params.scriptId))));
  res.json({ data: { success: true } });
}));

// ============================================
// Script Comments
// ============================================

router.get('/scripts/:scriptId/comments', asyncHandler(async (req, res) => {
  const rows = await db.query.scriptComments.findMany({
    where: eq(scriptComments.scriptId, param(req.params.scriptId)),
    orderBy: (c, { asc }) => [asc(c.createdAt)],
  });
  res.json({ data: rows });
}));

const postScriptsCommentsBody = z.object({
  id: z.string(),
  text: z.string(),
  quotedText: z.string(),
  author: z.string(),
  parentId: z.string().nullable().optional(),
});
declareBody('POST', '/scripts/:scriptId/comments', postScriptsCommentsBody);
router.post('/scripts/:scriptId/comments', asyncHandler(async (req, res) => {
  const params = postScriptsCommentsBody.parse(req.body);

  const [comment] = await db.insert(scriptComments).values({
    ...params,
    scriptId: param(req.params.scriptId),
    parentId: params.parentId || null,
  }).onConflictDoUpdate({
    target: scriptComments.id,
    set: { text: params.text, quotedText: params.quotedText },
    // Ids are client-chosen: only update a comment of this script by the same author.
    setWhere: and(eq(scriptComments.scriptId, param(req.params.scriptId)), eq(scriptComments.author, params.author)),
  }).returning();

  if (!comment) {
    fail(res, 409, 'already_exists', 'Comment id already in use', { what: 'comment' });
    return;
  }
  res.json({ data: comment });
}));

router.delete('/scripts/:scriptId/comments/:commentId', asyncHandler(async (req, res) => {
  await db.delete(scriptComments).where(and(eq(scriptComments.parentId, param(req.params.commentId)), eq(scriptComments.scriptId, param(req.params.scriptId))));
  await db.delete(scriptComments).where(and(eq(scriptComments.id, param(req.params.commentId)), eq(scriptComments.scriptId, param(req.params.scriptId))));
  res.json({ data: { success: true } });
}));

// ============================================
// Script Version History (Time Travel)
// ============================================

router.get('/scripts/:scriptId/versions', asyncHandler(async (req, res) => {
  const rows = await db.query.scriptVersions.findMany({
    where: eq(scriptVersions.scriptId, param(req.params.scriptId)),
    orderBy: [desc(scriptVersions.createdAt)],
    columns: { id: true, wordCount: true, label: true, revisionColor: true, isRevision: true, createdAt: true },
  });
  res.json({ data: rows });
}));

const postScriptsVersionsBody = z.object({ label: z.string().optional() });
declareBody('POST', '/scripts/:scriptId/versions', postScriptsVersionsBody);
router.post('/scripts/:scriptId/versions', asyncHandler(async (req, res) => {
  const { label } = postScriptsVersionsBody.parse(req.body);

  const script = await db.query.scripts.findFirst({
    where: eq(scripts.id, param(req.params.scriptId)),
  });
  if (!script) { fail(res, 404, 'not_found', 'Script not found', { what: 'script' }); return; }

  const wordCount = script.content.split(/\s+/).filter(Boolean).length;

  const [version] = await db.insert(scriptVersions).values({
    scriptId: script.id,
    content: script.content,
    screenplayJson: script.screenplayJson,
    wordCount,
    label: label || null,
  }).returning();

  const allVersions = await db.query.scriptVersions.findMany({
    where: eq(scriptVersions.scriptId, script.id),
    orderBy: [desc(scriptVersions.createdAt)],
    columns: { id: true },
  });
  if (allVersions.length > 100) {
    const toDelete = allVersions.slice(100).map((v) => v.id);
    for (const id of toDelete) {
      await db.delete(scriptVersions).where(eq(scriptVersions.id, id));
    }
  }

  res.json({ data: { id: version.id, wordCount, label: version.label, createdAt: version.createdAt } });
}));

declareBody('POST', '/scripts/:scriptId/versions/:versionId/restore', NO_BODY);
router.post('/scripts/:scriptId/versions/:versionId/restore', asyncHandler(async (req, res) => {
  const version = await db.query.scriptVersions.findFirst({
    where: and(eq(scriptVersions.id, param(req.params.versionId)), eq(scriptVersions.scriptId, param(req.params.scriptId))),
  });
  if (!version) { fail(res, 404, 'not_found', 'Version not found', { what: 'version' }); return; }

  res.json({ data: { content: version.content, screenplayJson: version.screenplayJson } });
}));

// ============================================
// Production Revisions
// ============================================

const REVISION_COLORS = [
  'blue', 'pink', 'yellow', 'green', 'goldenrod', 'salmon', 'lavender', 'buff',
] as const;

const postScriptsRevisionsBody = z.object({ label: z.string().min(1) });
declareBody('POST', '/scripts/:scriptId/revisions', postScriptsRevisionsBody);
router.post('/scripts/:scriptId/revisions', asyncHandler(async (req, res) => {
  const { label } = postScriptsRevisionsBody.parse(req.body);

  const script = await db.query.scripts.findFirst({
    where: eq(scripts.id, param(req.params.scriptId)),
  });
  if (!script) { fail(res, 404, 'not_found', 'Script not found', { what: 'script' }); return; }

  const existingRevisions = await db.query.scriptVersions.findMany({
    where: and(
      eq(scriptVersions.scriptId, script.id),
      eq(scriptVersions.isRevision, true),
    ),
    columns: { id: true },
  });
  const colorIndex = existingRevisions.length % REVISION_COLORS.length;
  const color = REVISION_COLORS[colorIndex];

  const wordCount = script.content.split(/\s+/).filter(Boolean).length;

  const [revision] = await db.insert(scriptVersions).values({
    scriptId: script.id,
    content: script.content,
    screenplayJson: script.screenplayJson,
    wordCount,
    label,
    revisionColor: color,
    isRevision: true,
  }).returning();

  res.json({ data: { id: revision.id, label, revisionColor: color, wordCount, createdAt: revision.createdAt } });
}));

// Compare two versions — returns line-level diff
router.get('/scripts/:scriptId/versions/:versionA/diff/:versionB', asyncHandler(async (req, res) => {
  const [vA, vB] = await Promise.all([
    db.query.scriptVersions.findFirst({ where: and(eq(scriptVersions.id, param(req.params.versionA)), eq(scriptVersions.scriptId, param(req.params.scriptId))) }),
    db.query.scriptVersions.findFirst({ where: and(eq(scriptVersions.id, param(req.params.versionB)), eq(scriptVersions.scriptId, param(req.params.scriptId))) }),
  ]);
  if (!vA || !vB) { fail(res, 404, 'not_found', 'Version not found', { what: 'version' }); return; }

  const linesA = vA.content.split('\n');
  const linesB = vB.content.split('\n');

  const diff: { type: 'added' | 'removed' | 'unchanged'; text: string; line: number }[] = [];
  const maxLen = Math.max(linesA.length, linesB.length);

  for (let i = 0; i < maxLen; i++) {
    const lineA = linesA[i] ?? '';
    const lineB = linesB[i] ?? '';

    if (i >= linesA.length) {
      diff.push({ type: 'added', text: lineB, line: i + 1 });
    } else if (i >= linesB.length) {
      diff.push({ type: 'removed', text: lineA, line: i + 1 });
    } else if (lineA !== lineB) {
      diff.push({ type: 'removed', text: lineA, line: i + 1 });
      diff.push({ type: 'added', text: lineB, line: i + 1 });
    } else {
      diff.push({ type: 'unchanged', text: lineA, line: i + 1 });
    }
  }

  res.json({
    data: {
      versionA: { id: vA.id, label: vA.label, revisionColor: vA.revisionColor, createdAt: vA.createdAt },
      versionB: { id: vB.id, label: vB.label, revisionColor: vB.revisionColor, createdAt: vB.createdAt },
      diff,
      stats: {
        added: diff.filter(d => d.type === 'added').length,
        removed: diff.filter(d => d.type === 'removed').length,
        unchanged: diff.filter(d => d.type === 'unchanged').length,
      },
    },
  });
}));

export default router;
