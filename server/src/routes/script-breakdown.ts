import { Router } from 'express';
import { desc, eq, sql, and, inArray, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { activeScene } from '../db/active.js';
import {
  scripts,
  scriptBreakdowns,
  characters,
  locations,
  props,
  stories,
  scenes,
  shots,
  sceneCharacters,
  sceneLocations,
  sceneProps,
  scriptVersions,
  users,
} from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { callLLM } from '../services/llm.js';
import multer from 'multer';
import { sendError, fail } from '../lib/http-errors.js';
import { extractPdfText, isPdf } from '../services/pdf-text.js';
import { utf8Names } from '../lib/upload-name.js';
import { declareBody, declareForm, NO_BODY } from '../lib/strict-body.js';
import { receiveFile } from '../lib/form-upload.js';
import { parseFountain } from '../lib/fountain-parser.js';
import { contentOf } from '../yjs/screenplay-text.js';
import { flushLiveScript, prepareLiveScriptReplacement, LIVE_SCRIPT_OPEN_REFUSAL } from '../yjs/restore-live.js';
import { scriptDeleted } from '../yjs/native-screenplay.js';

const router = Router();
router.use(requireAuth);

const IMPORT_MAX_BYTES = 10 * 1024 * 1024;
const upload = multer(utf8Names({ storage: multer.memoryStorage(), limits: { fileSize: IMPORT_MAX_BYTES } }));

// ============================================
// Scripts CRUD
// ============================================

/**
 * A screenplay STAYS when its story goes to the trash (the story's row is kept, and so is the
 * link; a purge of the story later clears the link). So that a client can say so and offer the
 * way back, each screenplay in the list carries `storyInTrash`: true when its story is in the
 * project's trash (`POST /api/stories/:id/restore` restores it), false otherwise, and with true
 * also `storyName`, the name of the story as the trash lists it.
 */
async function withStoryState<T extends { storyId: string | null }>(rows: T[]): Promise<(T & { storyInTrash: boolean; storyName?: string })[]> {
  const storyIds = [...new Set(rows.map((r) => r.storyId).filter((id): id is string => !!id))];
  // stories-scope: admin (the list says which of the screenplays' stories are in the trash)
  const trashed = storyIds.length === 0 ? [] : await db.select({ id: stories.id, name: stories.name }).from(stories)
    .where(and(inArray(stories.id, storyIds), isNotNull(stories.deletedAt)));
  const names = new Map(trashed.map((s) => [s.id, s.name]));
  return rows.map((r) => (r.storyId && names.has(r.storyId)
    ? { ...r, storyInTrash: true, storyName: names.get(r.storyId)! }
    : { ...r, storyInTrash: false }));
}

router.get('/projects/:projectId/scripts', async (req, res) => {
  try {
    // `?fields=summary`: list rows without the text (clients that only show names; the
    // editor loads the content over its live session). Sizes are in bytes as stored.
    if (req.query.fields === 'summary') {
      const rows = await db.select({
        id: scripts.id,
        projectId: scripts.projectId,
        storyId: scripts.storyId,
        name: scripts.name,
        format: scripts.format,
        contentSize: sql<number>`octet_length(${scripts.content})`.mapWith(Number),
        screenplayJsonSize: sql<number>`coalesce(pg_column_size(${scripts.screenplayJson}), 0)`.mapWith(Number),
        createdAt: scripts.createdAt,
        updatedAt: scripts.updatedAt,
      }).from(scripts)
        .where(eq(scripts.projectId, req.params.projectId))
        .orderBy(desc(scripts.createdAt));
      res.json({ data: await withStoryState(rows) });
      return;
    }
    // The Yjs state is only for the collaborative editor (loaded over Hocuspocus) and can be
    // large; the web client reads content/screenplayJson from this list, so those stay.
    const rows = await db.query.scripts.findMany({
      where: eq(scripts.projectId, req.params.projectId),
      columns: { yjsBinary: false },
      orderBy: (s, { desc }) => [desc(s.createdAt)],
    });
    res.json({ data: await withStoryState(rows) });
  } catch (err) {
    console.error('List scripts error:', err);
    sendError(res, err);
  }
});

const createScriptSchema = z.object({
  name: z.string().min(1).max(200),
  content: z.string().default(''),
  format: z.enum(['plain', 'fdx', 'fountain']).default('plain'),
});

declareBody('POST', '/projects/:projectId/scripts', createScriptSchema);
router.post('/projects/:projectId/scripts', async (req, res) => {
  try {
    const params = createScriptSchema.parse(req.body);
    // With a text, the screenplay gets its document from it (as Fountain), and `content` is the
    // document's text (yjs/screenplay-text.ts, `contentOf`): it opens in the editor with the text.
    // It used to store the text alone, and the editor opened it empty (test round D, R1).
    const screenplayJson = params.content.trim() ? documentOf(params.content) : null;
    const [script] = await db.insert(scripts).values({
      projectId: req.params.projectId,
      ...params,
      ...(screenplayJson ? { screenplayJson, content: contentOf(screenplayJson) } : {}),
    }).returning();
    res.json({ data: script });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create script error:', err);
    sendError(res, err);
  }
});

const updateScriptSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  content: z.string().optional(),
  screenplayJson: z.any().optional(),
  storyId: z.string().uuid().nullable().optional(),
});

/**
 * PATCH /scripts/:id. `content` FOLLOWS THE DOCUMENT (yjs/screenplay-text.ts):
 *   - `screenplayJson` replaces the document the way the AI writer's update does: it goes through
 *     the open document when the screenplay is open (so no open editor stores its old text over
 *     it), the stored Yjs state is cleared, and `content` is the new document's text (a `content`
 *     sent with it is not used);
 *   - `content` alone, for a screenplay that has a document, is refused with 409
 *     `content_follows_document` and nothing is written (it used to be stored beside a document
 *     that said something else); for a screenplay without one it is the text the document is
 *     made from, as for POST;
 *   - `name` and `storyId` are written as they are.
 */
declareBody('PATCH', '/scripts/:scriptId', updateScriptSchema);
router.patch('/scripts/:scriptId', async (req, res) => {
  try {
    const params = updateScriptSchema.parse(req.body);
    const scriptId = req.params.scriptId;
    const { content, screenplayJson, ...rest } = params;
    const patch: Record<string, unknown> = { ...rest, updatedAt: new Date() };
    let live: Awaited<ReturnType<typeof prepareLiveScriptReplacement>>;
    if (screenplayJson !== undefined || content !== undefined) {
      const [row] = await db.select({ yjsBinary: scripts.yjsBinary, screenplayJson: scripts.screenplayJson }).from(scripts).where(eq(scripts.id, scriptId)).limit(1);
      if (!row) {
        fail(res, 404, 'not_found', 'Script not found', { what: 'script' });
        return;
      }
      let document: unknown;
      if (screenplayJson !== undefined) {
        document = screenplayJson;
      } else {
        if (row.yjsBinary || row.screenplayJson != null) {
          fail(res, 409, 'content_follows_document', 'This screenplay has a document, and its content is the document\'s text: send screenplayJson (the document) instead of content. Nothing was changed.');
          return;
        }
        document = (content ?? '').trim() ? documentOf(content!) : null;
      }
      if (document) {
        try {
          live = await prepareLiveScriptReplacement(scriptId, document);
        } catch (err) {
          console.error('Update script: the document could not be prepared for the open editor:', err);
          fail(res, 500, 'internal_error', LIVE_SCRIPT_OPEN_REFUSAL);
          return;
        }
        Object.assign(patch, { screenplayJson: document, content: contentOf(document), yjsBinary: null });
      } else if (content !== undefined) {
        patch.content = content; // an empty text for a screenplay without a document: still none
      }
    }
    const [row] = await db.update(scripts)
      .set(patch)
      .where(eq(scripts.id, scriptId))
      .returning();
    if (!row) {
      fail(res, 404, 'not_found', 'Script not found', { what: 'script' });
      return;
    }
    if (live) await live.apply().catch((err) => { console.error('Update script: the open document could not be replaced:', err); });
    const { yjsBinary: _yjs, ...updated } = row;
    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update script error:', err);
    sendError(res, err);
  }
});

router.delete('/scripts/:scriptId', async (req, res) => {
  try {
    const [deleted] = await db.delete(scripts)
      .where(eq(scripts.id, req.params.scriptId))
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Script not found', { what: 'script' });
      return;
    }
    // An app with the screenplay open is told at once, with who did it, and closed (block script
    // journal): its text that has not been stored waits on its Mac instead of going into nothing.
    const by = await db.query.users.findFirst({ where: eq(users.id, req.user!.userId), columns: { name: true, email: true } }).catch(() => undefined);
    await scriptDeleted(deleted.id, { userId: req.user!.userId, name: by?.name || by?.email || '' })
      .catch((err) => console.error('Delete script: the open screenplay could not be told:', err));
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete script error:', err);
    sendError(res, err);
  }
});

// ============================================
// File Import
// ============================================

/** A file's text and format as the import reads it, or why it cannot be read. */
type ImportedFile = { content: string; format: 'plain' | 'fdx' | 'fountain' } | { code: 'pdf_unreadable' | 'pdf_no_text'; message: string };

async function readImportFile(file: { buffer: Buffer; originalname: string }): Promise<ImportedFile> {
  const buffer = file.buffer;
  const filename = file.originalname.toLowerCase();
  if (filename.endsWith('.fdx')) {
    // Final Draft XML - extract text content
    const xml = buffer.toString('utf-8');
    // Simple extraction: get text from <Text> elements
    const textMatches = xml.match(/<Text[^>]*>([^<]*)<\/Text>/g);
    const content = textMatches
      ? textMatches.map((m: string) => m.replace(/<[^>]+>/g, '')).join('\n')
      : xml.replace(/<[^>]+>/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { content, format: 'fdx' };
  }
  if (filename.endsWith('.fountain')) return { content: buffer.toString('utf-8'), format: 'fountain' };
  if (filename.endsWith('.pdf') || isPdf(buffer)) {
    // PDF: use its text layer (pdf-parse); a scanned PDF has none.
    let content: string;
    try {
      content = await extractPdfText(buffer, { pageMarkers: false });
    } catch {
      return { code: 'pdf_unreadable', message: 'Could not read the PDF file' };
    }
    if (!content) return { code: 'pdf_no_text', message: 'The PDF has no text layer (scanned PDFs are not supported)' };
    return { content, format: 'plain' };
  }
  // Plain text
  return { content: buffer.toString('utf-8'), format: 'plain' };
}

/** The editor's document for an imported text (what Hocuspocus builds the live document from). */
function documentOf(content: string): unknown {
  try { return parseFountain(content); } catch { return null; }
}

/** The name of the version saved before an import replaces a screenplay's text. */
export const BEFORE_IMPORT = 'Före import av';

/** `Före import av manus.fountain 2026-11-19 18:05` (the server's local time). */
export function beforeImportLabel(filename: string, at = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${BEFORE_IMPORT} ${filename} ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/**
 * NOTHING IS WRITTEN BEFORE THE USER HAS SAID YES. An import is two requests:
 *
 *   POST /scripts/:id/import/preview   the file read as the import reads it, and the editor's
 *                                      document made from it; the screenplay is not touched
 *                                      (the app shows this in its question before the import,
 *                                      and Cancel then has nothing to undo)
 *   POST /scripts/:id/import           the yes: the text the editor shows now is saved as the
 *                                      version "Före import av <file> <time>" (restorable), and
 *                                      the file's text replaces the screenplay in every field:
 *                                      `content`, `screenplayJson` and the open document
 *
 * The import used to write only `content`, at once, before the question: Cancel left the stored
 * text replaced, and the editor (which reads the Yjs document, else `screenplayJson`) never
 * showed the file (test round D, R2.1).
 */
const importPreviewForm = declareForm('POST', '/scripts/:scriptId/import/preview', [], { why: 'the file only: the form has no text fields' });
router.post('/scripts/:scriptId/import/preview', receiveFile(upload.single('file'), { fileFields: ['file'], maxBytes: IMPORT_MAX_BYTES }), importPreviewForm, async (req: any, res: any) => {
  try {
    if (!req.file) {
      fail(res, 400, 'no_file', 'No file uploaded');
      return;
    }
    const [script] = await db.select({ id: scripts.id }).from(scripts).where(eq(scripts.id, req.params.scriptId as string)).limit(1);
    if (!script) {
      fail(res, 404, 'not_found', 'Script not found', { what: 'script' });
      return;
    }
    const read = await readImportFile(req.file);
    if ('code' in read) {
      fail(res, 400, read.code, read.message);
      return;
    }
    res.json({ data: { scriptId: script.id, filename: req.file.originalname, content: read.content, format: read.format, screenplayJson: documentOf(read.content) } });
  } catch (err) {
    console.error('Preview script import error:', err);
    sendError(res, err);
  }
});

const importForm = declareForm('POST', '/scripts/:scriptId/import', [], { why: 'the file only: the form has no text fields' });
router.post('/scripts/:scriptId/import', receiveFile(upload.single('file'), { fileFields: ['file'], maxBytes: IMPORT_MAX_BYTES }), importForm, async (req: any, res: any) => {
  try {
    if (!req.file) {
      fail(res, 400, 'no_file', 'No file uploaded');
      return;
    }

    const scriptId = req.params.scriptId as string;
    const read = await readImportFile(req.file);
    if ('code' in read) {
      fail(res, 400, read.code, read.message);
      return;
    }
    const { format } = read;

    // What was typed in an open editor up to now is stored first, so that the version saved
    // below has it (yjs/restore-live.ts).
    await flushLiveScript(scriptId).catch((err) => { console.error('Import script: the open document could not be stored first:', err); });
    const [before] = await db.select({ content: scripts.content, screenplayJson: scripts.screenplayJson }).from(scripts).where(eq(scripts.id, scriptId)).limit(1);
    if (!before) {
      fail(res, 404, 'not_found', 'Script not found', { what: 'script' });
      return;
    }

    const screenplayJson = documentOf(read.content);
    // `content` is the text of the document the import stores (yjs/screenplay-text.ts).
    const content = screenplayJson ? contentOf(screenplayJson) : read.content;
    // Someone has the screenplay open: the text goes through the open document, so that no open
    // editor stores its old text over it. Prepared before anything is written.
    let live: Awaited<ReturnType<typeof prepareLiveScriptReplacement>>;
    try {
      live = await prepareLiveScriptReplacement(scriptId, screenplayJson);
    } catch (err) {
      console.error('Import script: the text could not be prepared for the open document:', err);
      fail(res, 500, 'internal_error', LIVE_SCRIPT_OPEN_REFUSAL);
      return;
    }

    // The version and the overwrite in one transaction: the text is never replaced without it.
    const keep = before.content.trim() !== '' || before.screenplayJson != null;
    const label = beforeImportLabel(req.file.originalname);
    const { updated, versionId } = await db.transaction(async (tx) => {
      let versionId: string | undefined;
      if (keep) {
        const [version] = await tx.insert(scriptVersions).values({
          scriptId,
          content: before.content,
          screenplayJson: before.screenplayJson,
          wordCount: before.content.split(/\s+/).filter(Boolean).length,
          label,
        }).returning({ id: scriptVersions.id });
        versionId = version.id;
      }
      // The Yjs state is cleared: the collaboration server builds the document from the new
      // `screenplayJson` when the screenplay is opened next (or `live.apply` writes the open one's).
      const [row] = await tx.update(scripts)
        .set({ content, format, screenplayJson, yjsBinary: null, updatedAt: new Date() })
        .where(eq(scripts.id, scriptId))
        .returning();
      return { updated: row, versionId };
    });
    if (live) await live.apply().catch((err) => { console.error('Import script: the open document could not be replaced:', err); });

    const { yjsBinary: _yjs, ...data } = updated;
    res.json({ data: { ...data, ...(versionId ? { previous: { versionId, label } } : {}) } });
  } catch (err) {
    console.error('Import script error:', err);
    sendError(res, err);
  }
});

// ============================================
// AI Breakdown
// ============================================

declareBody('POST', '/scripts/:scriptId/breakdown', NO_BODY);
router.post('/scripts/:scriptId/breakdown', async (req, res) => {
  try {
    const script = await db.query.scripts.findFirst({
      where: eq(scripts.id, req.params.scriptId),
    });
    if (!script) {
      fail(res, 404, 'not_found', 'Script not found', { what: 'script' });
      return;
    }
    if (!script.content.trim()) {
      fail(res, 400, 'empty_script', 'Script has no content');
      return;
    }

    const systemPrompt = `You are a professional script breakdown analyst. Extract all production elements from the screenplay text.

Return a JSON object with this exact structure:
{
  "characters": [
    { "name": "CHARACTER NAME", "description": "Brief description based on script context", "sceneAppearances": [0, 1, 3] }
  ],
  "locations": [
    { "name": "LOCATION NAME", "description": "Description from script", "timeOfDay": "DAY/NIGHT/etc", "sceneAppearances": [0, 2] }
  ],
  "props": [
    { "name": "PROP NAME", "description": "Description", "sceneAppearances": [1] }
  ],
  "scenes": [
    {
      "heading": "INT. LOCATION - TIME",
      "description": "Scene summary",
      "locationName": "LOCATION",
      "timeOfDay": "DAY",
      "charactersPresent": ["CHARACTER1", "CHARACTER2"],
      "dialogue": [
        { "character": "CHARACTER1", "line": "The dialogue text", "direction": "optional parenthetical" }
      ],
      "actionNotes": "Key action descriptions"
    }
  ]
}

Rules:
- Scene indices in sceneAppearances are 0-based
- Extract ALL dialogue accurately
- Include parenthetical directions when present
- Identify props mentioned in action lines or directions
- Be thorough — don't miss any characters, locations, or scenes`;

    // For long scripts, we might need chunking, but try single call first
    const result = await callLLM(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Break down this screenplay:\n\n${script.content}` },
      ],
      { temperature: 0.3, maxTokens: 32000, jsonMode: true, timeout: 300_000, scope: { projectId: script.projectId } },
    );

    const cleaned = result.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    let breakdown;
    try {
      breakdown = JSON.parse(cleaned);
    } catch (parseErr) {
      console.error('[Breakdown] JSON parse failed, trying to repair truncated JSON...');
      // Try to repair truncated JSON by closing open structures
      let repaired = cleaned;
      // Count open brackets/braces and close them
      const openBraces = (repaired.match(/\{/g) || []).length - (repaired.match(/\}/g) || []).length;
      const openBrackets = (repaired.match(/\[/g) || []).length - (repaired.match(/\]/g) || []).length;
      // Remove trailing incomplete string/value
      repaired = repaired.replace(/,\s*"[^"]*$/, '');
      repaired = repaired.replace(/,\s*$/, '');
      for (let i = 0; i < openBrackets; i++) repaired += ']';
      for (let i = 0; i < openBraces; i++) repaired += '}';
      try {
        breakdown = JSON.parse(repaired);
        console.log('[Breakdown] JSON repair succeeded');
      } catch {
        throw new Error('AI response was truncated. Try with a shorter script or break it into parts.');
      }
    }

    // Validate structure
    if (!breakdown.characters || !breakdown.locations || !breakdown.scenes) {
      throw new Error('Invalid breakdown structure returned from AI');
    }

    // Save breakdown
    const [saved] = await db.insert(scriptBreakdowns).values({
      scriptId: script.id,
      projectId: script.projectId,
      breakdown,
      status: 'draft',
    }).returning();

    res.json({ data: saved });
  } catch (err) {
    console.error('Script breakdown error:', err);
    sendError(res, err);
  }
});

// ============================================
// Breakdown CRUD
// ============================================

router.get('/breakdowns/:breakdownId', async (req, res) => {
  try {
    const bd = await db.query.scriptBreakdowns.findFirst({
      where: eq(scriptBreakdowns.id, req.params.breakdownId),
    });
    if (!bd) {
      fail(res, 404, 'not_found', 'Breakdown not found', { what: 'breakdown' });
      return;
    }
    res.json({ data: bd });
  } catch (err) {
    console.error('Get breakdown error:', err);
    sendError(res, err);
  }
});

const updateBreakdownSchema = z.object({
  breakdown: z.any().optional(),
});

declareBody('PATCH', '/breakdowns/:breakdownId', updateBreakdownSchema);
router.patch('/breakdowns/:breakdownId', async (req, res) => {
  try {
    const params = updateBreakdownSchema.parse(req.body);
    const [updated] = await db.update(scriptBreakdowns)
      .set({ ...params, updatedAt: new Date() })
      .where(eq(scriptBreakdowns.id, req.params.breakdownId))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Breakdown not found', { what: 'breakdown' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    console.error('Update breakdown error:', err);
    sendError(res, err);
  }
});

// ============================================
// Apply Breakdown to Project
// ============================================

const applySchema = z.object({
  selectedCharacters: z.array(z.string()).optional(),
  selectedLocations: z.array(z.string()).optional(),
  selectedProps: z.array(z.string()).optional(),
  selectedSceneIndices: z.array(z.number()).optional(),
  storyId: z.string().uuid().optional(),
});

declareBody('POST', '/breakdowns/:breakdownId/apply', applySchema);
router.post('/breakdowns/:breakdownId/apply', async (req, res) => {
  try {
    const params = applySchema.parse(req.body);
    const bd = await db.query.scriptBreakdowns.findFirst({
      where: eq(scriptBreakdowns.id, req.params.breakdownId),
    });
    if (!bd || !bd.breakdown) {
      fail(res, 404, 'not_found', 'Breakdown not found', { what: 'breakdown' });
      return;
    }

    const breakdown = bd.breakdown as {
      characters: { name: string; description: string; sceneAppearances: number[] }[];
      locations: { name: string; description: string; timeOfDay?: string; sceneAppearances: number[] }[];
      props: { name: string; description: string; sceneAppearances: number[] }[];
      scenes: {
        heading: string;
        description: string;
        locationName: string;
        timeOfDay?: string;
        charactersPresent: string[];
        dialogue: { character: string; line: string; direction?: string }[];
        actionNotes?: string;
      }[];
    };

    const projectId = bd.projectId;
    const created = { characters: 0, locations: 0, props: 0, scenes: 0, shots: 0 };

    // Load existing library items for deduplication
    const existingCharacters = await db.query.characters.findMany({
      where: eq(characters.projectId, projectId),
      columns: { name: true },
    });
    const existingLocations = await db.query.locations.findMany({
      where: eq(locations.projectId, projectId),
      columns: { name: true },
    });
    const existingProps = await db.query.props.findMany({
      where: eq(props.projectId, projectId),
      columns: { name: true },
    });

    const charNames = new Set(existingCharacters.map((c) => c.name.toLowerCase()));
    const locNames = new Set(existingLocations.map((l) => l.name.toLowerCase()));
    const propNames = new Set(existingProps.map((p) => p.name.toLowerCase()));

    // Create characters (deduped)
    const charsToCreate = breakdown.characters.filter((c) => {
      if (params.selectedCharacters && !params.selectedCharacters.includes(c.name)) return false;
      return !charNames.has(c.name.toLowerCase());
    });
    for (const c of charsToCreate) {
      await db.insert(characters).values({
        projectId,
        name: c.name,
        description: c.description,
      });
      created.characters++;
    }

    // Create locations (deduped)
    const locsToCreate = breakdown.locations.filter((l) => {
      if (params.selectedLocations && !params.selectedLocations.includes(l.name)) return false;
      return !locNames.has(l.name.toLowerCase());
    });
    for (const l of locsToCreate) {
      await db.insert(locations).values({
        projectId,
        name: l.name,
        description: l.description,
      });
      created.locations++;
    }

    // Create props (deduped)
    const propsToCreate = breakdown.props.filter((p) => {
      if (params.selectedProps && !params.selectedProps.includes(p.name)) return false;
      return !propNames.has(p.name.toLowerCase());
    });
    for (const p of propsToCreate) {
      await db.insert(props).values({
        projectId,
        name: p.name,
        description: p.description,
      });
      created.props++;
    }

    // Reload library items (including newly created ones) for scene-entity linking
    const allCharacters = await db.query.characters.findMany({
      where: eq(characters.projectId, projectId),
    });
    const allLocations = await db.query.locations.findMany({
      where: eq(locations.projectId, projectId),
    });
    const allPropsInDb = await db.query.props.findMany({
      where: eq(props.projectId, projectId),
    });

    const charByName = new Map(allCharacters.map((c) => [c.name.toLowerCase(), c]));
    const locByName = new Map(allLocations.map((l) => [l.name.toLowerCase(), l]));
    const propByName = new Map(allPropsInDb.map((p) => [p.name.toLowerCase(), p]));

    // Create scenes and shots if storyId provided
    if (params.storyId) {
      const scenesToCreate = params.selectedSceneIndices
        ? breakdown.scenes.filter((_, i) => params.selectedSceneIndices!.includes(i))
        : breakdown.scenes;

      // Get max sort order for existing scenes
      const existingScenes = await db.query.scenes.findMany({
        where: and(eq(scenes.storyId, params.storyId), activeScene),
        columns: { sortOrder: true },
      });
      let sortOrder = existingScenes.length > 0
        ? Math.max(...existingScenes.map((s) => s.sortOrder)) + 1
        : 0;

      // Parse INT/EXT and time of day from scene heading
      const parseHeading = (heading: string) => {
        const match = heading.match(/^(INT|EXT|INT\/EXT|EXT\/INT)[\.\s]+/i);
        const intExt = match ? match[1].toUpperCase() : undefined;
        const timeMatch = heading.match(/[-–]\s*(DAY|NIGHT|DAWN|DUSK|MORNING|EVENING|SUNSET|SUNRISE|CONTINUOUS|LATER)\s*$/i);
        const timeOfDay = timeMatch ? timeMatch[1].toUpperCase() : undefined;
        return { intExt, timeOfDay };
      };

      for (const sceneData of scenesToCreate) {
        const { intExt, timeOfDay } = parseHeading(sceneData.heading || '');

        const [scene] = await db.insert(scenes).values({
          storyId: params.storyId,
          name: sceneData.heading || `Scene ${sortOrder + 1}`,
          description: sceneData.description,
          sortOrder: sortOrder++,
          intExt,
          timeOfDay: sceneData.timeOfDay || timeOfDay,
        }).returning();
        created.scenes++;

        // Auto-populate scene-character links
        if (sceneData.charactersPresent) {
          let charOrder = 0;
          for (const charName of sceneData.charactersPresent) {
            const char = charByName.get(charName.toLowerCase());
            if (char) {
              await db.insert(sceneCharacters).values({
                sceneId: scene.id,
                characterId: char.id,
                sortOrder: charOrder++,
              });
            }
          }
        }

        // Auto-populate scene-location link
        if (sceneData.locationName) {
          const loc = locByName.get(sceneData.locationName.toLowerCase());
          if (loc) {
            await db.insert(sceneLocations).values({
              sceneId: scene.id,
              locationId: loc.id,
            });
          }
        }

        // Auto-populate scene-prop links from breakdown prop appearances
        const sceneIdx = breakdown.scenes.indexOf(sceneData);
        for (const propData of breakdown.props) {
          if (propData.sceneAppearances.includes(sceneIdx)) {
            const prop = propByName.get(propData.name.toLowerCase());
            if (prop) {
              await db.insert(sceneProps).values({
                sceneId: scene.id,
                propId: prop.id,
              });
            }
          }
        }

        // Create shots from dialogue
        let shotOrder = 0;
        if (sceneData.dialogue && sceneData.dialogue.length > 0) {
          for (const d of sceneData.dialogue) {
            await db.insert(shots).values({
              sceneId: scene.id,
              name: `${d.character} - Line ${shotOrder + 1}`,
              description: d.direction || sceneData.actionNotes || '',
              dialogue: `${d.character}: ${d.line}`,
              sortOrder: shotOrder++,
            });
            created.shots++;
          }
        }

        // Add a master shot for action if no dialogue
        if (shotOrder === 0 && sceneData.actionNotes) {
          await db.insert(shots).values({
            sceneId: scene.id,
            name: 'Master Shot',
            description: sceneData.actionNotes,
            sortOrder: 0,
          });
          created.shots++;
        }
      }
    }

    // Mark breakdown as applied
    await db.update(scriptBreakdowns)
      .set({ status: 'applied', appliedAt: new Date(), updatedAt: new Date() })
      .where(eq(scriptBreakdowns.id, req.params.breakdownId));

    res.json({ data: { success: true, created } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Apply breakdown error:', err);
    sendError(res, err);
  }
});

export default router;
