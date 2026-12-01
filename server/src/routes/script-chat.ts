import { Router } from 'express';
import { z } from 'zod';
import { eq, and, asc, desc } from 'drizzle-orm';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { extractPdfText } from '../services/pdf-text.js';
import mammoth from 'mammoth';
import sharp from 'sharp';
import { requireAuth } from '../middleware/auth.js';
import {
  callLLMWithTools,
  callLLMWithToolsStreaming,
  callText,
  getWorkspaceTextModel,
  type LLMTool,
  type LLMTurnMessage,
  type LLMContentPart,
} from '../services/llm.js';
import { db } from '../db/index.js';
import { stories, scenes, shots, scripts, scriptVersions, scriptChatMessages, scriptChatAttachments, projects } from '../db/schema.js';
import { activeScene, activeShot, activeStory } from '../db/active.js';
import { parseFountain } from '../lib/fountain-parser.js';
import { sendError, fail } from '../lib/http-errors.js';
import { createStreamGuard } from '../lib/stream-guard.js';
import { sortShots } from '../lib/shot-order.js';
import { utf8Names } from '../lib/upload-name.js';
import { uploadsDir } from '../lib/paths.js';
import { plog } from '../lib/provider-log.js';

import { clientMessage } from '../lib/client-errors.js';
import { flushLiveScript, prepareLiveScriptReplacement, LIVE_SCRIPT_OPEN_REFUSAL } from '../yjs/restore-live.js';
import { contentOf } from '../yjs/screenplay-text.js';
import { declareBody, declareForm } from '../lib/strict-body.js';
import { receiveFile } from '../lib/form-upload.js';
import { randomUUID } from 'node:crypto';
import { askedFor, withAsked } from '../services/text/asked.js';
import type { ChangeKind } from '../services/text/claims.js';
import { AnswerGate, checkAnswer, type Withheld } from '../services/text/answer.js';
import { appFactsSchema, factsBlock, workFacts, type WorkedFacts } from '../services/text/facts.js';
import type { NumberEvidence } from '../services/text/numbers.js';
import { projectFormat } from '../lib/frame-rate.js';
/** Overall limit for one streamed script-chat turn (all LLM/tool iterations). */
const STREAM_TIMEOUT_MS = Number(process.env.SCRIPT_CHAT_STREAM_TIMEOUT_MS) || 180_000;

const router = Router();
router.use(requireAuth);

// ============================================
// Attachment upload (multer, in-memory, 20 MB cap)
// ============================================

const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024; // 20 MB
const attachmentUpload = multer(utf8Names({
  storage: multer.memoryStorage(),
  limits: { fileSize: ATTACHMENT_MAX_BYTES },
}));

const ATTACHMENT_STORAGE_DIR = uploadsDir('script-chat-attachments');

function ensureAttachmentDir() {
  if (!fs.existsSync(ATTACHMENT_STORAGE_DIR)) {
    fs.mkdirSync(ATTACHMENT_STORAGE_DIR, { recursive: true });
  }
}

type AttachmentKind = 'text' | 'pdf' | 'docx' | 'rtf' | 'image';

/** Classify an uploaded file by extension (trusting the client extension is fine for a private tool). */
function classifyAttachment(filename: string, mimeType: string): AttachmentKind | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.txt') || lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text';
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.docx')) return 'docx';
  if (lower.endsWith('.rtf')) return 'rtf';
  if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp') || lower.endsWith('.gif')) return 'image';
  // Fall back to mime type
  if (mimeType.startsWith('text/')) return 'text';
  if (mimeType === 'application/pdf') return 'pdf';
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (mimeType === 'application/rtf' || mimeType === 'text/rtf') return 'rtf';
  if (mimeType.startsWith('image/')) return 'image';
  return null;
}

/** Strip RTF control words, hex escapes, and braces; convert \par to newline. */
function stripRtf(rtf: string): string {
  let text = rtf;
  // Convert paragraph and line breaks first so they survive the control-word strip
  text = text.replace(/\\par[d]?\b\s?/g, '\n').replace(/\\line\b\s?/g, '\n');
  // Decode \'xx hex escapes (Latin-1)
  text = text.replace(/\\'([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  // Strip all remaining control words like \b, \i, \f0, \fs24, \cf1, etc.
  text = text.replace(/\\[a-zA-Z]+-?\d*\s?/g, '');
  // Remove any lingering braces
  text = text.replace(/[{}]/g, '');
  // Collapse excessive blank lines
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

/**
 * Describe an image with the workspace's picture model, through the common text interface
 * (services/llm.ts: the workspace's key, else the server's). Without a key, or when the model
 * fails, the file is still attached and the text says why there is no description.
 */
async function describeImage(buffer: Buffer, mimeType: string, filename: string, projectId: string): Promise<string> {
  const dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;
  try {
    const model = await getWorkspaceTextModel(projectId, 'vision', true);
    const answer = await callText([{
      role: 'user',
      content: [
        {
          type: 'text',
          text: `You are describing an image that a screenwriter has attached to their script-writing chat for reference. Produce a detailed, vivid description covering: subjects and their positions, composition and framing, lighting, color palette, mood/atmosphere, any visible text, and style (e.g. photography, painting, still from a film). Do NOT say "I can see" or "this image shows" — just describe it directly. 150-300 words. Filename for context: "${filename}".`,
        },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    }], { model, role: 'vision', provider: 'openrouter', scope: { projectId }, maxTokens: 800, timeout: 90_000 });
    return answer.content || `[Image: ${filename}]`;
  } catch (err) {
    if ((err as { code?: string }).code === 'missing_key') {
      return `[Image uploaded: ${filename}. Vision description unavailable — no key for the picture model is configured.]`;
    }
    return `[Image uploaded: ${filename}. Vision description failed: ${clientMessage(err).slice(0, 200)}]`;
  }
}

/**
 * Downsize an image for inclusion in an LLM request. Preserves aspect ratio,
 * caps at 1280px on the longest edge, and re-encodes as JPEG q82.
 * Returns a data URL ready to pass as `image_url.url`.
 */
async function imageToDataUrl(filePath: string): Promise<string> {
  const resized = await sharp(filePath)
    .rotate() // honor EXIF orientation
    .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
  return `data:image/jpeg;base64,${resized.toString('base64')}`;
}

/** Extract text (or description) from an uploaded file buffer based on its kind. */
async function extractAttachment(
  kind: AttachmentKind,
  buffer: Buffer,
  filename: string,
  mimeType: string,
  projectId: string,
): Promise<string> {
  switch (kind) {
    case 'text':
      return buffer.toString('utf-8');
    case 'pdf':
      return extractPdfText(buffer);
    case 'docx': {
      const result = await mammoth.extractRawText({ buffer });
      return result.value;
    }
    case 'rtf':
      return stripRtf(buffer.toString('utf-8'));
    case 'image':
      return await describeImage(buffer, mimeType, filename, projectId);
  }
}

// ============================================
// System prompt
// ============================================

/**
 * The AI writer's system prompt (2026-11-17: shorter, with the rules for figures, claims and
 * proposals; the model is no longer told to work out minutes from pages itself: Flimmer's own
 * figure comes with the request, services/text/facts.ts).
 */
export const SYSTEM_PROMPT = `You are the AI writer in Flimmer, a Mac app for making films: a collaborative screenwriter and script editor, not a one-shot generator.

## How to work
- The project is a tree: stories (episodes) → scenes → shots. Build it a little at a time with the user. When the structure is empty or unclear, ask about the idea, genre, tone, length and format first.
- Call get_structure before changing anything, and resolve "episode 2, scene 3" or "the rooftop scene" against it. Never invent ids: take them from get_structure or list_screenplays. Create in order: the story, then its scenes, then their shots.
- Answer questions about the script by reading it (get_structure, get_shot, get_screenplay). Be concise; the user sees the tree on screen, so do not repeat it.
- Shot types: wide, medium, close_up, extreme_close_up, over_shoulder, pov, aerial, custom. INT/EXT: INT, EXT, INT/EXT. Time of day: DAY, NIGHT, DAWN, DUSK, MORNING, EVENING. Keep shot lengths realistic for the action. Write natural, character-specific dialogue in the shot's dialogue field.

## Screenplays (Fountain)
- Full scripts are Fountain documents in the screenplay editor: scene headings (INT. / EXT.) on their own line, character names in capitals on their own line, parentheticals in brackets, dialogue below, action as other paragraphs, empty lines between.
- Prefer writing dialogue and descriptions per shot with update_shot, then build the document with assemble_screenplay. Use create_screenplay only for short or free-form pieces. One screenplay per story.
- Call create_revision before a significant change of an existing screenplay, with a descriptive label.
- You cannot delete anything and must never say you did. When the user asks to delete, say they delete it themselves in Flimmer: a scene or an empty story in the scene menu, a shot by right-clicking it on the timeline; it goes to the project's trash and can be restored.

## Changes the user asked for, and proposals
- Only change the project when the user asked for that change. A question or a request for an opinion or for a text ("what do you think of the ending?", "write a poem") is answered in text.
- Every tool that changes the project takes "asked": the user's own words, copied exactly from their latest message, that ask for this change. If you want to change something the user did not ask for, leave "asked" out: Flimmer then shows it as a proposal the user can accept or decline, and nothing is changed. Say that you propose it; never that you did it.

## Figures
- State a figure only when it is in the user's message, in "Figures Flimmer has measured and worked out", or in a tool's result. Do not work out figures yourself: no sums of lengths, no minutes from pages (Flimmer gives its own).
- Never state a price, how long something will take, a file size or anything about a service or model.
- Flimmer checks every figure in your reply, also figures written as words, and takes out a sentence with a figure it cannot find. Put text you write for the user (a poem, dialogue, a scene) in a fenced block (\`\`\`); it is not read for figures there.

## What was done
- Flimmer lists every change under your answer. Describe only what your tools actually did ("Added scene 3 'Confrontation at the harbor' to episode 1 with 4 shots"). A change held as a proposal, refused or failed was not done.

## Attachments
- Pictures the user attached are in their message; react to them directly. Documents are not: call list_attachments, then read_attachment for one that matters; do not read documents speculatively.`;

// ============================================
// Tools
// ============================================

const VALID_SHOT_TYPES = [
  'wide', 'medium', 'close_up', 'extreme_close_up',
  'over_shoulder', 'pov', 'aerial', 'custom',
] as const;

/**
 * The tools the model is offered. There is no delete tool: the script chat deletes nothing.
 * A model that still calls `delete_story`, `delete_scene` or `delete_shot` (from an older
 * conversation, or by guessing the name) is answered by `refuseDelete` below: nothing is
 * deleted, and the model is told to say so. Until a change can be proposed and confirmed by
 * the user, deleting is the user's own act in the app (where it goes to the trash).
 */
const BASE_TOOLS: LLMTool[] = [
  {
    type: 'function',
    function: {
      name: 'get_structure',
      description:
        'Fetch the complete story/scene/shot tree for this project. Always call this before making edits so you have the current IDs. Returns nested JSON with IDs, names, short descriptions, each shot\'s duration in seconds, and how many scenes each story and how many shots each scene has (sceneCount, shotCount).',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_shot',
      description:
        'Get full details of a single shot by ID, including full description, dialogue, shot type, camera movement, and duration. Use this to answer questions about specific shots or before making detailed edits.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Shot UUID' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_story',
      description:
        'Create a new story (treat as an episode or single video). Appended to the end of the project.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Title of the story/episode' },
          description: { type: 'string', description: 'Short synopsis' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_story',
      description:
        'Update fields on an existing story. Only provide the fields you want to change.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_scene',
      description: 'Create a new scene under a story. Appended to the end of the story.',
      parameters: {
        type: 'object',
        properties: {
          storyId: { type: 'string' },
          name: { type: 'string', description: 'Scene title' },
          description: { type: 'string' },
          intExt: {
            type: 'string',
            enum: ['INT', 'EXT', 'INT/EXT'],
            description: 'Optional interior/exterior',
          },
          timeOfDay: {
            type: 'string',
            description: 'Optional time of day: DAY, NIGHT, DAWN, DUSK, etc.',
          },
        },
        required: ['storyId', 'name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_scene',
      description: 'Update an existing scene. Only provide fields you want to change.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          intExt: { type: 'string' },
          timeOfDay: { type: 'string' },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_shot',
      description: 'Create a new shot under a scene. Appended to the end of the scene.',
      parameters: {
        type: 'object',
        properties: {
          sceneId: { type: 'string' },
          name: { type: 'string', description: 'Shot label (e.g. "Shot 1A")' },
          description: { type: 'string', description: 'Detailed visual description' },
          dialogue: { type: 'string', description: 'Any dialogue spoken in this shot' },
          shotType: {
            type: 'string',
            enum: [...VALID_SHOT_TYPES],
          },
          cameraMovement: {
            type: 'string',
            description: 'e.g. "slow dolly in", "static", "handheld tracking"',
          },
          duration: { type: 'number', description: 'Estimated duration in seconds, 2-15' },
        },
        required: ['sceneId', 'name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_shot',
      description: 'Update fields on an existing shot. Only provide fields you want to change.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          dialogue: { type: 'string' },
          shotType: { type: 'string' },
          cameraMovement: { type: 'string' },
          duration: { type: 'number' },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_screenplays',
      description:
        'List all screenplay documents in this project. Returns id, name, storyId (if linked), word count, and first 200 chars of content.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_screenplay',
      description:
        'Read the full Fountain content of a screenplay by id. Use this to review existing scripts, check dialogue, or before making edits.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Script UUID' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_screenplay',
      description:
        'Create a new screenplay document in Fountain format. Link it to a Story (episode) via storyId so it appears in context. The content should be a complete Fountain-formatted script.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Screenplay title' },
          content: { type: 'string', description: 'Full Fountain-formatted content' },
          storyId: { type: 'string', description: 'Story UUID to link to (episode)' },
        },
        required: ['name', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_screenplay',
      description:
        'Update an existing screenplay. You can change the name, content, or linked storyId. For content, provide the full updated Fountain text. Note: if the user has the screenplay open in the live editor, changes may not sync until they reload.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          content: { type: 'string', description: 'Full updated Fountain content' },
          storyId: { type: 'string', description: 'Story UUID to link to' },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'assemble_screenplay',
      description:
        'Build a Fountain screenplay document automatically from the existing story→scene→shot structure. Reads every scene and shot in a story, converts descriptions to action lines and shot dialogue to proper Fountain character/dialogue blocks, and saves the result as a screenplay linked to that story. Use this INSTEAD OF create_screenplay when the shots already have dialogue and descriptions — it assembles the final document from the existing data so you do not need to rewrite everything in one huge tool call. Much more efficient for long episodes.',
      parameters: {
        type: 'object',
        properties: {
          storyId: { type: 'string', description: 'Story UUID to assemble from' },
          name: { type: 'string', description: 'Screenplay title' },
        },
        required: ['storyId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_revision',
      description:
        'Snapshot the current state of a screenplay as a named production revision. Use this BEFORE making significant changes to preserve the previous version, or AFTER completing a rewrite so the user can compare. Each revision gets a unique color for visual identification in the editor.',
      parameters: {
        type: 'object',
        properties: {
          scriptId: { type: 'string', description: 'Script UUID' },
          label: { type: 'string', description: 'Revision label, e.g. "First draft", "After dialogue polish", "Rev 2 — restructured act 2"' },
        },
        required: ['scriptId', 'label'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_attachments',
      description:
        'List all reference documents and images the user has attached to this script-writing chat. Returns id, name, kind (text/pdf/docx/rtf/image), and a short preview of each. Call this at the start of a conversation if the user mentions attachments, or when you suspect the user is referring to source material.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_attachment',
      description:
        'Read the full extracted content of an attachment by ID. For text-based documents (txt/md/pdf/docx/rtf) this returns the raw text. For images this returns a detailed vision-model description of the image. Only call this when the attachment content is directly relevant — it can be expensive for large documents.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Attachment UUID' } },
        required: ['id'],
      },
    },
  },
];

/** The tools that change the project: each takes `asked`, and runs only when the user asked (services/text/asked.ts). */
export const CHANGING_TOOLS: Record<string, ChangeKind> = {
  create_story: 'story', update_story: 'story', create_scene: 'scene', update_scene: 'scene', create_shot: 'shot', update_shot: 'shot',
  create_screenplay: 'screenplay', update_screenplay: 'screenplay', assemble_screenplay: 'screenplay',
};

/** The tools the model is offered. */
export const SCRIPT_CHAT_TOOLS: LLMTool[] = BASE_TOOLS.map((t) => (t.function.name in CHANGING_TOOLS
  ? { ...t, function: { ...t.function, parameters: withAsked(t.function.parameters) } } : t));
const tools = SCRIPT_CHAT_TOOLS;

/** The words that name a reading tool or its subject, for the figures check (numbers.ts, point 4). */
const READ_TOOL_NAMES: Record<string, string[]> = {
  get_structure: ['structure', 'story', 'stories', 'episode', 'avsnitt', 'scene', 'scenes', 'scen', 'scenen', 'scener', 'shot', 'shots', 'duration', 'längd', 'lång', 'långa', 'long', 'seconds', 'sekunder', 'sekund'],
  get_shot: ['shot', 'shots', 'shoten', 'duration', 'längd', 'lång', 'long', 'seconds', 'sekunder', 'sekund', 'dialogue', 'dialog'],
  list_screenplays: ['screenplay', 'screenplays', 'manus', 'manuset', 'words', 'ord'],
  get_screenplay: ['screenplay', 'manus', 'manuset', 'words', 'ord', 'scene', 'scen'],
  list_attachments: ['attachment', 'attachments', 'bilaga', 'bilagor', 'fil', 'filer', 'file', 'files', 'bytes'],
  read_attachment: ['attachment', 'bilaga', 'bilagan', 'document', 'dokument', 'dokumentet'],
};


// ============================================
// Ownership checks — prevent the LLM from editing other projects
// ============================================

async function ensureStoryInProject(projectId: string, storyId: string): Promise<boolean> {
  const row = await db.select({ id: stories.id })
    .from(stories)
    .where(and(eq(stories.id, storyId), eq(stories.projectId, projectId), activeStory))
    .limit(1);
  return row.length > 0;
}

async function ensureSceneInProject(
  projectId: string,
  sceneId: string,
): Promise<{ storyId: string } | null> {
  const row = await db.select({
    storyId: scenes.storyId,
    projectId: stories.projectId,
  })
    .from(scenes)
    .innerJoin(stories, eq(scenes.storyId, stories.id))
    .where(and(eq(scenes.id, sceneId), activeScene, activeStory))
    .limit(1);
  if (row.length === 0 || row[0].projectId !== projectId) return null;
  return { storyId: row[0].storyId };
}

async function ensureShotInProject(
  projectId: string,
  shotId: string,
): Promise<{ sceneId: string } | null> {
  const row = await db.select({
    sceneId: shots.sceneId,
    projectId: stories.projectId,
  })
    .from(shots)
    .innerJoin(scenes, eq(shots.sceneId, scenes.id))
    .innerJoin(stories, eq(scenes.storyId, stories.id))
    .where(and(eq(shots.id, shotId), activeShot, activeScene, activeStory))
    .limit(1);
  if (row.length === 0 || row[0].projectId !== projectId) return null;
  return { sceneId: row[0].sceneId };
}

function truncate(s: string | null | undefined, max: number): string | null {
  if (!s) return null;
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * Fetch the full nested story → scene → shot tree for a project.
 * Used by both the `get_structure` LLM tool and the REST `/structure` endpoint
 * that feeds the Script Chat tree view.
 */
export interface StructureShot {
  id: string;
  name: string;
  description: string | null;
  shotType: string | null;
  duration: number | null;
}
export interface StructureScene {
  id: string;
  name: string;
  description: string | null;
  intExt: string | null;
  timeOfDay: string | null;
  shots: StructureShot[];
}
export interface StructureStory {
  id: string;
  name: string;
  description: string | null;
  scenes: StructureScene[];
}

async function fetchProjectStructure(projectId: string): Promise<StructureStory[]> {
  const storyRows = await db.select().from(stories)
    .where(and(eq(stories.projectId, projectId), activeStory))
    .orderBy(asc(stories.sortOrder), asc(stories.createdAt));

  const out: StructureStory[] = [];
  for (const s of storyRows) {
    const sceneRows = await db.select().from(scenes)
      .where(and(eq(scenes.storyId, s.id), activeScene))
      .orderBy(asc(scenes.sortOrder), asc(scenes.createdAt));

    const sceneOut: StructureScene[] = [];
    for (const sc of sceneRows) {
      const shotRows = sortShots(await db.select({
        id: shots.id,
        name: shots.name,
        description: shots.description,
        shotType: shots.shotType,
        duration: shots.duration,
        sortOrder: shots.sortOrder,
      }).from(shots)
        .where(and(eq(shots.sceneId, sc.id), activeShot)));

      sceneOut.push({
        id: sc.id,
        name: sc.name,
        description: truncate(sc.description, 200),
        intExt: sc.intExt,
        timeOfDay: sc.timeOfDay,
        shots: shotRows.map((sh) => ({
          id: sh.id,
          name: sh.name,
          description: truncate(sh.description, 140),
          shotType: sh.shotType,
          duration: sh.duration,
        })),
      });
    }

    out.push({
      id: s.id,
      name: s.name,
      description: truncate(s.description, 200),
      scenes: sceneOut,
    });
  }

  return out;
}

/** The tree as the `get_structure` tool gives it: each story's scene count and each scene's shot count before the lists. */
export function withCounts(tree: StructureStory[]) {
  return tree.map(({ scenes: sceneList, ...story }) => ({
    ...story,
    sceneCount: sceneList.length,
    scenes: sceneList.map(({ shots: shotList, ...scene }) => ({ ...scene, shotCount: shotList.length, shots: shotList })),
  }));
}

// ============================================
// What a turn changed
// ============================================

/** One change a tool made in the project during a turn. Sent to the client with the answer. */
export interface ScriptChatChange {
  /** The tool that made it (`create_shot`, `update_screenplay`, …). */
  tool: string;
  action: 'created' | 'updated';
  kind: 'story' | 'scene' | 'shot' | 'screenplay' | 'revision';
  id: string;
  /** The object's name after the change. */
  name: string;
  /** For `updated`: the fields that were written (`name`, `description`, `dialogue`, `content`, …). */
  fields?: string[];
  /** For a screenplay whose text was replaced: the version that keeps the text as it was before
   * the turn (`GET /api/scripts/:id/versions`, `POST …/versions/:versionId/restore`). */
  previous?: { versionId: string; label: string };
}

/** A deletion the model asked for and did not get. */
export interface ScriptChatRefusal {
  tool: string;
  kind: 'story' | 'scene' | 'shot';
  id: string;
  /** The object's name when the id is one of this project's; otherwise null. */
  name: string | null;
}

/**
 * A change the model made that the user's message did not ask for: not made, held as a
 * proposal the user can accept ("Gör det") or decline ("Låt bli").
 */
export interface ScriptChatProposal {
  id: string;
  tool: string;
  kind: ChangeKind;
  /** The arguments the tool runs with when the user accepts (without `asked`). */
  args: Record<string, unknown>;
  /** What it would change, from the arguments: a name or a short description. */
  title: string;
  state: 'pending' | 'applied' | 'dismissed';
}

/** Everything the tools did (and were refused) in one turn, in order. */
export interface ScriptChatTurnLog {
  changes: ScriptChatChange[];
  refused: ScriptChatRefusal[];
  /** Changes that were not asked for, held as proposals. */
  proposals?: ScriptChatProposal[];
  /** Changing tools that ran and failed (an error from the tool), for the claims check. */
  failed?: { tool: string; kind: ChangeKind }[];
  /** Per screenplay: the version that keeps its text as it was before this turn (one per turn). */
  kept?: Map<string, { versionId: string; label: string }>;
  /** Screenplays this turn created: they had no text before the turn, so none is kept. */
  createdScripts?: Set<string>;
  /** Called for each change as it is made (the stream sends it at once). */
  onChange?: (change: ScriptChatChange) => void;
}

/** What the model is told when a change it made was not asked for. */
export const PROPOSAL_HELD =
  'NOT DONE. Nothing was changed. The user\'s message did not ask for this change (the "asked" words were missing, were not the user\'s own, or ask for no change), ' +
  'so Flimmer shows it to the user as a proposal they can accept or decline. Do not say that it was done; say briefly what you propose and that the user can accept it.';

/** What the model is told when it calls a delete tool. */
export const DELETE_REFUSED =
  'NOT DELETED. Nothing was deleted and nothing was changed. The AI writer cannot delete stories, scenes or shots: ' +
  'only the user can, in Flimmer (a scene, or an empty story, in the scene menu; a shot by right-clicking it on the timeline; ' +
  'it then goes to the project\'s trash, "Papperskorgen…" in the scene menu, and can be restored). Tell the user plainly that you did not delete anything and how they delete it themselves. ' +
  'Do not say or imply that anything was deleted, and do not try another tool instead.';

/** Appended to the answer the user reads when the model tried to delete, whatever the model wrote. */
export const NOTHING_DELETED_NOTE =
  'Inget togs bort. AI-skribenten kan inte ta bort stories, scener eller shots. ' +
  'Ta bort själv i Flimmer: scener och tomma stories i scenmenyn, shots med högerklick på tidslinjen. Det hamnar i projektets papperskorg och kan återställas.';

/** The name of the version saved before the AI writer replaces a screenplay's text. */
export const BEFORE_AI_CHANGE = 'Före AI-skribentens ändring';

/** `Före AI-skribentens ändring 2026-11-16 14:05` (the server's local time). */
export function beforeAIChangeLabel(at = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${BEFORE_AI_CHANGE} ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** What `turn_log` holds for a turn that did not reach its answer. */
export const INTERRUPTED_ANSWER = 'Svaret avbröts innan det blev klart.';

/** The answer with the note when a deletion was refused in the turn. */
export function withRefusalNote(answer: string, log: ScriptChatTurnLog): string {
  if (log.refused.length === 0) return answer;
  return answer.trim() ? `${answer.trimEnd()}\n\n${NOTHING_DELETED_NOTE}` : NOTHING_DELETED_NOTE;
}

/** The extra text the note adds to an answer that has already been streamed. */
const refusalNoteSuffix = (answer: string, log: ScriptChatTurnLog) =>
  (log.refused.length === 0 ? '' : withRefusalNote(answer, log).slice(answer.trimEnd().length));

// ============================================
// Tool handlers (factory — closes over projectId)
// ============================================

function buildToolHandlers(
  projectId: string,
  userId: string,
  log: ScriptChatTurnLog = { changes: [], refused: [] },
  /** The user's message of the turn: a change runs only when it asked for it. Null: every change runs (a proposal the user accepted). */
  question: string | null = null,
): Record<string, (args: Record<string, unknown>) => Promise<string>> {
  const handlers = toolHandlersOf(projectId, userId, log);
  if (question === null) return handlers;
  return gateChangingTools(handlers, log, question);
}

/**
 * The handlers with every changing tool gated on what the user asked for (services/text/asked.ts):
 * a change the message did not ask for is not made but held as a proposal in `log`, and the
 * model is told so; an asked one runs without its `asked`. Exported for the evaluation.
 */
export function gateChangingTools(
  handlers: Record<string, (args: Record<string, unknown>) => Promise<string>>,
  log: ScriptChatTurnLog,
  question: string,
): Record<string, (args: Record<string, unknown>) => Promise<string>> {
  const gated: Record<string, (args: Record<string, unknown>) => Promise<string>> = { ...handlers };
  for (const [name, kind] of Object.entries(CHANGING_TOOLS)) {
    const run = handlers[name];
    if (!run) continue;
    gated[name] = async (args) => {
      const { asked, ...rest } = args;
      if (!askedFor(asked, question).asked) {
        (log.proposals ??= []).push({ id: randomUUID(), tool: name, kind, args: rest, title: proposalTitle(rest), state: 'pending' });
        return PROPOSAL_HELD;
      }
      const result = await run(rest);
      if (/^Error\b/.test(result)) (log.failed ??= []).push({ tool: name, kind });
      return result;
    };
  }
  return gated;
}

/** A proposal's title: what it names (a name, a heading, the start of a description). */
function proposalTitle(args: Record<string, unknown>): string {
  for (const key of ['name', 'title', 'heading', 'description', 'content', 'dialogue']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim().replace(/\s+/g, ' ').slice(0, 120);
  }
  return '';
}

function toolHandlersOf(
  projectId: string,
  userId: string,
  log: ScriptChatTurnLog,
): Record<string, (args: Record<string, unknown>) => Promise<string>> {
  const changed = (change: ScriptChatChange) => {
    log.changes.push(change);
    log.onChange?.(change);
  };
  /** The fields of a patch that were written, without the bookkeeping ones. */
  const fieldsOf = (patch: Record<string, unknown>) => Object.keys(patch).filter((k) => k !== 'updatedAt' && k !== 'screenplayJson' && k !== 'yjsBinary');
  /** A delete tool: nothing is deleted, the model is told why, and the turn remembers the attempt. */
  const refuseDelete = (tool: string, kind: ScriptChatRefusal['kind']) => async (args: Record<string, unknown>) => {
    const id = String(args.id || '');
    let name: string | null = null;
    try {
      if (kind === 'story' && await ensureStoryInProject(projectId, id)) {
        name = (await db.select({ name: stories.name }).from(stories).where(and(eq(stories.id, id), activeStory)).limit(1))[0]?.name ?? null;
      } else if (kind === 'scene' && await ensureSceneInProject(projectId, id)) {
        name = (await db.select({ name: scenes.name }).from(scenes).where(and(eq(scenes.id, id), activeScene)).limit(1))[0]?.name ?? null;
      } else if (kind === 'shot' && await ensureShotInProject(projectId, id)) {
        name = (await db.select({ name: shots.name }).from(shots).where(and(eq(shots.id, id), activeShot)).limit(1))[0]?.name ?? null;
      }
    } catch { /* not an id: the refusal stands without a name */ }
    log.refused.push({ tool, kind, id, name });
    return DELETE_REFUSED;
  };
  return {
    get_structure: async () => {
      const tree = await fetchProjectStructure(projectId);
      if (tree.length === 0) {
        return 'Empty — no stories yet. Use create_story to begin.';
      }
      // With the counts written out: "2 shots" is then a figure of the result, which the
      // figures check lets stand in a sentence about the structure (numbers.ts, point 4);
      // the length of a list the model counted itself is not.
      return JSON.stringify(withCounts(tree), null, 2);
    },

    get_shot: async (args) => {
      const id = String(args.id || '');
      if (!id) return 'Error: id is required';
      const check = await ensureShotInProject(projectId, id);
      if (!check) return `Error: shot ${id} not found in this project`;
      const row = await db.select().from(shots).where(and(eq(shots.id, id), activeShot)).limit(1);
      if (row.length === 0) return `Error: shot ${id} not found`;
      return JSON.stringify(row[0], null, 2);
    },

    create_story: async (args) => {
      const name = String(args.name || '').trim();
      if (!name) return 'Error: name is required';
      const description = args.description ? String(args.description) : null;

      // stories-scope: include-deleted (a story in the trash keeps its slot, so restoring it never collides)
      const existing = await db.select({ sortOrder: stories.sortOrder })
        .from(stories)
        .where(eq(stories.projectId, projectId))
        .orderBy(desc(stories.sortOrder))
        .limit(1);
      const nextOrder = existing.length > 0 ? existing[0].sortOrder + 1 : 0;

      const inserted = await db.insert(stories).values({
        projectId, name, description, sortOrder: nextOrder,
      }).returning({ id: stories.id });

      changed({ tool: 'create_story', action: 'created', kind: 'story', id: inserted[0].id, name });
      return `Created story "${name}" with id=${inserted[0].id}`;
    },

    update_story: async (args) => {
      const id = String(args.id || '');
      if (!id) return 'Error: id is required';
      if (!(await ensureStoryInProject(projectId, id))) {
        return `Error: story ${id} not found in this project`;
      }

      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (typeof args.name === 'string') patch.name = args.name;
      if (typeof args.description === 'string') patch.description = args.description;
      if (Object.keys(patch).length === 1) return 'Error: nothing to update';

      const [saved] = await db.update(stories).set(patch).where(eq(stories.id, id)).returning({ name: stories.name });
      changed({ tool: 'update_story', action: 'updated', kind: 'story', id, name: saved?.name ?? '', fields: fieldsOf(patch) });
      return `Updated story ${id}`;
    },

    delete_story: refuseDelete('delete_story', 'story'),

    create_scene: async (args) => {
      const storyId = String(args.storyId || '');
      const name = String(args.name || '').trim();
      if (!storyId || !name) return 'Error: storyId and name are required';
      if (!(await ensureStoryInProject(projectId, storyId))) {
        return `Error: story ${storyId} not found in this project`;
      }

      // scenes-scope: include-deleted (a scene in the trash keeps its slot, so restoring it never collides)
      const existing = await db.select({ sortOrder: scenes.sortOrder })
        .from(scenes)
        .where(eq(scenes.storyId, storyId))
        .orderBy(desc(scenes.sortOrder))
        .limit(1);
      const nextOrder = existing.length > 0 ? existing[0].sortOrder + 1 : 0;

      const inserted = await db.insert(scenes).values({
        storyId,
        name,
        description: args.description ? String(args.description) : null,
        intExt: args.intExt ? String(args.intExt) : null,
        timeOfDay: args.timeOfDay ? String(args.timeOfDay) : null,
        sortOrder: nextOrder,
      }).returning({ id: scenes.id });

      changed({ tool: 'create_scene', action: 'created', kind: 'scene', id: inserted[0].id, name });
      return `Created scene "${name}" with id=${inserted[0].id} under story ${storyId}`;
    },

    update_scene: async (args) => {
      const id = String(args.id || '');
      if (!id) return 'Error: id is required';
      if (!(await ensureSceneInProject(projectId, id))) {
        return `Error: scene ${id} not found in this project`;
      }

      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (typeof args.name === 'string') patch.name = args.name;
      if (typeof args.description === 'string') patch.description = args.description;
      if (typeof args.intExt === 'string') patch.intExt = args.intExt;
      if (typeof args.timeOfDay === 'string') patch.timeOfDay = args.timeOfDay;
      if (Object.keys(patch).length === 1) return 'Error: nothing to update';

      const [saved] = await db.update(scenes).set(patch).where(eq(scenes.id, id)).returning({ name: scenes.name });
      changed({ tool: 'update_scene', action: 'updated', kind: 'scene', id, name: saved?.name ?? '', fields: fieldsOf(patch) });
      return `Updated scene ${id}`;
    },

    delete_scene: refuseDelete('delete_scene', 'scene'),

    create_shot: async (args) => {
      const sceneId = String(args.sceneId || '');
      const name = String(args.name || '').trim();
      if (!sceneId || !name) return 'Error: sceneId and name are required';
      if (!(await ensureSceneInProject(projectId, sceneId))) {
        return `Error: scene ${sceneId} not found in this project`;
      }

      // shots-scope: include-deleted (a deleted shot keeps its slot, so restoring it never collides)
      const existing = await db.select({ sortOrder: shots.sortOrder })
        .from(shots)
        .where(eq(shots.sceneId, sceneId))
        .orderBy(desc(shots.sortOrder))
        .limit(1);
      const nextOrder = existing.length > 0 ? existing[0].sortOrder + 1 : 0;

      const rawShotType = args.shotType ? String(args.shotType) : null;
      const shotType =
        rawShotType && (VALID_SHOT_TYPES as readonly string[]).includes(rawShotType)
          ? (rawShotType as typeof VALID_SHOT_TYPES[number])
          : null;

      const inserted = await db.insert(shots).values({
        sceneId,
        name,
        description: args.description ? String(args.description) : null,
        dialogue: args.dialogue ? String(args.dialogue) : null,
        shotType,
        cameraMovement: args.cameraMovement ? String(args.cameraMovement) : null,
        duration: typeof args.duration === 'number' ? args.duration : null,
        sortOrder: nextOrder,
      }).returning({ id: shots.id });

      changed({ tool: 'create_shot', action: 'created', kind: 'shot', id: inserted[0].id, name });
      return `Created shot "${name}" with id=${inserted[0].id} under scene ${sceneId}`;
    },

    update_shot: async (args) => {
      const id = String(args.id || '');
      if (!id) return 'Error: id is required';
      if (!(await ensureShotInProject(projectId, id))) {
        return `Error: shot ${id} not found in this project`;
      }

      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (typeof args.name === 'string') patch.name = args.name;
      if (typeof args.description === 'string') patch.description = args.description;
      if (typeof args.dialogue === 'string') patch.dialogue = args.dialogue;
      if (typeof args.cameraMovement === 'string') patch.cameraMovement = args.cameraMovement;
      if (typeof args.duration === 'number') patch.duration = args.duration;
      if (typeof args.shotType === 'string') {
        if ((VALID_SHOT_TYPES as readonly string[]).includes(args.shotType)) {
          patch.shotType = args.shotType as typeof VALID_SHOT_TYPES[number];
        }
      }
      if (Object.keys(patch).length === 1) return 'Error: nothing to update';

      const [saved] = await db.update(shots).set(patch).where(eq(shots.id, id)).returning({ name: shots.name });
      changed({ tool: 'update_shot', action: 'updated', kind: 'shot', id, name: saved?.name ?? '', fields: fieldsOf(patch) });
      return `Updated shot ${id}`;
    },

    delete_shot: refuseDelete('delete_shot', 'shot'),

    assemble_screenplay: async (args) => {
      const storyId = String(args.storyId || '');
      if (!storyId) return 'Error: storyId is required';
      if (!(await ensureStoryInProject(projectId, storyId))) {
        return `Error: story ${storyId} not found in this project`;
      }

      const story = await db.select({ name: stories.name }).from(stories)
        .where(and(eq(stories.id, storyId), activeStory)).limit(1);
      const storyName = story[0]?.name ?? 'Untitled';

      const sceneRows = await db.select().from(scenes)
        .where(and(eq(scenes.storyId, storyId), activeScene))
        .orderBy(asc(scenes.sortOrder), asc(scenes.createdAt));

      const fountainLines: string[] = [];

      for (const scene of sceneRows) {
        // Scene heading
        const intExt = scene.intExt || 'INT';
        const location = scene.name.toUpperCase();
        const tod = scene.timeOfDay || 'DAY';
        fountainLines.push('');
        fountainLines.push(`${intExt}. ${location} - ${tod}`);
        fountainLines.push('');

        // Scene description as action
        if (scene.description) {
          fountainLines.push(scene.description);
          fountainLines.push('');
        }

        // Shots
        const shotRows = sortShots(await db.select().from(shots)
          .where(and(eq(shots.sceneId, scene.id), activeShot)));

        for (const shot of shotRows) {
          // Shot description as action
          if (shot.description) {
            fountainLines.push(shot.description);
          }

          // Shot dialogue → Fountain character + dialogue block
          if (shot.dialogue) {
            const lines = shot.dialogue.split('\n').filter((l) => l.trim());
            for (const line of lines) {
              // Try to detect "CHARACTER: dialogue" pattern
              const colonMatch = line.match(/^([A-ZÅÄÖ][A-ZÅÄÖ0-9 .'-]+):\s*(.+)/);
              if (colonMatch) {
                fountainLines.push('');
                fountainLines.push(colonMatch[1].trim());
                fountainLines.push(colonMatch[2].trim());
              } else {
                // Check if it's already UPPERCASE (character name)
                const upperMatch = line.match(/^([A-ZÅÄÖ][A-ZÅÄÖ0-9 .'-]+)$/);
                if (upperMatch) {
                  fountainLines.push('');
                  fountainLines.push(line.trim());
                } else {
                  // Treat as dialogue continuation or action
                  fountainLines.push(line.trim());
                }
              }
            }
          }

          fountainLines.push('');
        }
      }

      const content = fountainLines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
      const title = typeof args.name === 'string' ? args.name.trim() : storyName;

      let screenplayJson: unknown = null;
      try {
        screenplayJson = parseFountain(content);
      } catch (err) {
        plog.error('Fountain parse failed for assemble_screenplay:', err);
      }

      // `content` is the text of the document stored (yjs/screenplay-text.ts, `contentOf`).
      const [inserted] = await db.insert(scripts).values({
        projectId,
        name: title,
        content: screenplayJson ? contentOf(screenplayJson) : content,
        format: 'fountain',
        storyId,
        ...(screenplayJson ? { screenplayJson } : {}),
      }).returning({ id: scripts.id });

      const wordCount = content.split(/\s+/).filter(Boolean).length;
      (log.createdScripts ??= new Set()).add(inserted.id);
      changed({ tool: 'assemble_screenplay', action: 'created', kind: 'screenplay', id: inserted.id, name: title });
      return `Assembled screenplay "${title}" (${wordCount} words, ${sceneRows.length} scenes) with id=${inserted.id}`;
    },

    create_revision: async (args) => {
      const scriptId = String(args.scriptId || '');
      const label = String(args.label || '').trim();
      if (!scriptId || !label) return 'Error: scriptId and label are required';

      const script = await db.select().from(scripts)
        .where(and(eq(scripts.id, scriptId), eq(scripts.projectId, projectId)))
        .limit(1);
      if (script.length === 0) return `Error: screenplay ${scriptId} not found in this project`;

      const REVISION_COLORS = ['blue', 'pink', 'yellow', 'green', 'goldenrod', 'salmon', 'lavender', 'buff'];
      const existingRevisions = await db.select({ id: scriptVersions.id })
        .from(scriptVersions)
        .where(and(eq(scriptVersions.scriptId, scriptId), eq(scriptVersions.isRevision, true)));
      const color = REVISION_COLORS[existingRevisions.length % REVISION_COLORS.length];

      const content = script[0].content;
      const wordCount = content.split(/\s+/).filter(Boolean).length;

      const [revision] = await db.insert(scriptVersions).values({
        scriptId,
        content,
        screenplayJson: script[0].screenplayJson,
        wordCount,
        label,
        revisionColor: color,
        isRevision: true,
      }).returning({ id: scriptVersions.id });

      changed({ tool: 'create_revision', action: 'created', kind: 'revision', id: revision.id, name: label });
      return `Created revision "${label}" (${color}, ${wordCount} words) with id=${revision.id}`;
    },

    list_screenplays: async () => {
      const rows = await db.select({
        id: scripts.id,
        name: scripts.name,
        storyId: scripts.storyId,
        content: scripts.content,
        format: scripts.format,
        updatedAt: scripts.updatedAt,
      }).from(scripts)
        .where(eq(scripts.projectId, projectId))
        .orderBy(desc(scripts.updatedAt));

      if (rows.length === 0) return 'No screenplays in this project yet. Use create_screenplay to start one.';

      return JSON.stringify(
        rows.map((r) => ({
          id: r.id,
          name: r.name,
          storyId: r.storyId,
          format: r.format,
          wordCount: r.content ? r.content.split(/\s+/).length : 0,
          preview: truncate(r.content, 200),
        })),
        null,
        2,
      );
    },

    get_screenplay: async (args) => {
      const id = String(args.id || '');
      if (!id) return 'Error: id is required';
      const row = await db.select().from(scripts)
        .where(and(eq(scripts.id, id), eq(scripts.projectId, projectId)))
        .limit(1);
      if (row.length === 0) return `Error: screenplay ${id} not found in this project`;
      const s = row[0];
      return `Screenplay "${s.name}" (format: ${s.format}, storyId: ${s.storyId ?? 'none'}):\n\n${s.content}`;
    },

    create_screenplay: async (args) => {
      const name = String(args.name || '').trim();
      const content = String(args.content || '');
      if (!name) return 'Error: name is required';

      let storyId: string | null = null;
      if (args.storyId) {
        if (!(await ensureStoryInProject(projectId, String(args.storyId)))) {
          return `Error: story ${args.storyId} not found in this project`;
        }
        storyId = String(args.storyId);
      }

      // Parse Fountain → ProseMirror JSON so Hocuspocus can hydrate the Y.Doc
      // on first open without requiring a page reload.
      let screenplayJson: unknown = null;
      try {
        screenplayJson = parseFountain(content);
      } catch (err) {
        plog.error('Fountain parse failed for create_screenplay:', err);
      }

      const [inserted] = await db.insert(scripts).values({
        projectId,
        name,
        // The text of the document stored (yjs/screenplay-text.ts, `contentOf`).
        content: screenplayJson ? contentOf(screenplayJson) : content,
        format: 'fountain',
        ...(storyId ? { storyId } : {}),
        ...(screenplayJson ? { screenplayJson } : {}),
      }).returning({ id: scripts.id });
      (log.createdScripts ??= new Set()).add(inserted.id);
      changed({ tool: 'create_screenplay', action: 'created', kind: 'screenplay', id: inserted.id, name });
      return `Created screenplay "${name}" with id=${inserted.id}`;
    },

    update_screenplay: async (args) => {
      const id = String(args.id || '');
      if (!id) return 'Error: id is required';
      const read = () => db.select({ id: scripts.id, content: scripts.content, screenplayJson: scripts.screenplayJson }).from(scripts)
        .where(and(eq(scripts.id, id), eq(scripts.projectId, projectId)))
        .limit(1);
      let existing = await read();
      if (existing.length === 0) return `Error: screenplay ${id} not found in this project`;
      // Someone may have the screenplay open and have typed in the last seconds: what the
      // collaboration server holds is stored first, and the row read again, so that the text
      // saved as a version (and compared with) is the text as it is now (yjs/restore-live.ts).
      if (typeof args.content === 'string') {
        const flushed = await flushLiveScript(id).catch((err) => {
          plog.error('update_screenplay: the open document could not be stored first:', err);
          return false;
        });
        if (flushed) existing = await read();
        if (existing.length === 0) return `Error: screenplay ${id} not found in this project`;
      }
      const before = existing[0];

      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (typeof args.name === 'string') patch.name = args.name;
      // The same text again is not a change: nothing is written (the collaborative document and
      // its comments stay as they are) and no version is saved.
      // Compared as the text it would be stored as (the document's text, `contentOf`).
      const asStored = (text: string) => { try { return contentOf(parseFountain(text)); } catch { return text; } };
      const replacesText = typeof args.content === 'string' && args.content !== before.content && asStored(args.content) !== before.content;
      if (replacesText) {
        patch.content = args.content;
        // Parse Fountain → screenplayJson and clear the Yjs binary so
        // Hocuspocus re-hydrates from the fresh JSON on next editor load.
        try {
          patch.screenplayJson = parseFountain(args.content as string);
          // `content` is the text of the document stored (yjs/screenplay-text.ts, `contentOf`).
          patch.content = contentOf(patch.screenplayJson);
        } catch { /* keep existing */ }
        patch.yjsBinary = null;
      }
      // Someone has the screenplay open: the new text goes THROUGH the open document, so that
      // every open editor gets it and none stores its old text over it (yjs/restore-live.ts).
      // Prepared before anything is written; if the text cannot be put in the open document,
      // the overwrite is refused and the model and the user are told why.
      let live: Awaited<ReturnType<typeof prepareLiveScriptReplacement>>;
      if (replacesText) {
        try {
          live = await prepareLiveScriptReplacement(id, patch.screenplayJson);
        } catch (err) {
          plog.error('update_screenplay: the new text could not be prepared for the open document:', err);
          return `Error: ${LIVE_SCRIPT_OPEN_REFUSAL}`;
        }
      }
      if (typeof args.storyId === 'string') {
        if (!(await ensureStoryInProject(projectId, args.storyId))) {
          return `Error: story ${args.storyId} not found in this project`;
        }
        patch.storyId = args.storyId;
      }
      if (Object.keys(patch).length === 1) {
        return typeof args.content === 'string' ? `Screenplay ${id} already has exactly this text: nothing was changed.` : 'Error: nothing to update';
      }

      // Before the text is replaced, the text as it was before this turn is saved as a version
      // (one per screenplay and turn: a second overwrite in the same turn replaces the AI
      // writer's own text, and the first version already holds the user's). In one transaction
      // with the overwrite: the text is never replaced without its version.
      const kept = (log.kept ??= new Map());
      let previous = kept.get(id);
      const keep = replacesText && !previous && !log.createdScripts?.has(id) && before.content.trim() !== '';
      const [saved] = await db.transaction(async (tx) => {
        if (keep) {
          const label = beforeAIChangeLabel();
          const [version] = await tx.insert(scriptVersions).values({
            scriptId: id,
            content: before.content,
            screenplayJson: before.screenplayJson,
            wordCount: before.content.split(/\s+/).filter(Boolean).length,
            label,
          }).returning({ id: scriptVersions.id });
          previous = { versionId: version.id, label };
        }
        return tx.update(scripts).set(patch).where(eq(scripts.id, id)).returning({ name: scripts.name });
      });
      if (keep && previous) kept.set(id, previous);
      let liveNote = '';
      if (live) {
        try {
          await live.apply();
          liveNote = ' The editors that have it open show the new text now.';
        } catch (err) {
          plog.error('update_screenplay: the open document could not be replaced:', err);
          liveNote = ' WARNING: the screenplay is open in an editor that still shows the old text; tell the user to close and reopen it before typing ("Manuset är öppet i en redigerare som fortfarande visar den gamla texten: stäng och öppna det igen innan du skriver").';
        }
      }
      changed({
        tool: 'update_screenplay', action: 'updated', kind: 'screenplay', id, name: saved?.name ?? '', fields: fieldsOf(patch),
        ...(replacesText && previous ? { previous } : {}),
      });
      return `Updated screenplay ${id}.${replacesText && previous ? ` The text as it was before is kept as the version "${previous.label}", which the user can restore.` : ''} The user may need to re-select it in the editor to see changes.`;
    },

    list_attachments: async () => {
      const rows = await db.select({
        id: scriptChatAttachments.id,
        name: scriptChatAttachments.name,
        kind: scriptChatAttachments.kind,
        sizeBytes: scriptChatAttachments.sizeBytes,
        extractedText: scriptChatAttachments.extractedText,
        createdAt: scriptChatAttachments.createdAt,
      }).from(scriptChatAttachments)
        .where(and(
          eq(scriptChatAttachments.projectId, projectId),
          eq(scriptChatAttachments.userId, userId),
        ))
        .orderBy(asc(scriptChatAttachments.createdAt));

      if (rows.length === 0) return 'No attachments in this chat.';

      return JSON.stringify(
        rows.map((r) => ({
          id: r.id,
          name: r.name,
          kind: r.kind,
          sizeBytes: r.sizeBytes,
          preview: r.extractedText.slice(0, 200) + (r.extractedText.length > 200 ? '…' : ''),
        })),
        null,
        2,
      );
    },

    read_attachment: async (args) => {
      const id = String(args.id || '');
      if (!id) return 'Error: id is required';
      const row = await db.select().from(scriptChatAttachments)
        .where(and(
          eq(scriptChatAttachments.id, id),
          eq(scriptChatAttachments.projectId, projectId),
          eq(scriptChatAttachments.userId, userId),
        ))
        .limit(1);
      if (row.length === 0) return `Error: attachment ${id} not found`;
      const a = row[0];
      if (a.kind === 'image') {
        return `Image "${a.name}" is inlined directly in the user message that attached it — scroll back through the conversation and you will see the actual image. No separate load is needed. (A text description is also available below as a fallback.)\n\nDescription: ${a.extractedText}`;
      }
      return `Attachment "${a.name}" (${a.kind}, ${a.sizeBytes} bytes):\n\n${a.extractedText}`;
    },
  };
}

/**
 * A turn that failed, timed out or was cancelled after it had changed something (or been
 * refused a deletion) stays in the history: one answer row that says the answer was
 * interrupted and carries the turn's log with `interrupted: true`, so that the list of what
 * was changed is there when the chat is opened again. The turn's half-finished tool messages
 * are not stored (a tool call without its result cannot be replayed to a model); the model
 * reads what was changed in this row instead (`historyForModel`). A turn that changed nothing
 * leaves nothing. Never throws: it runs while an error is already being reported.
 */
async function persistInterruptedTurn(projectId: string, userId: string, log: ScriptChatTurnLog | undefined): Promise<void> {
  if (!log || (log.changes.length === 0 && log.refused.length === 0)) return;
  try {
    await db.insert(scriptChatMessages).values({
      projectId,
      userId,
      role: 'assistant',
      content: INTERRUPTED_ANSWER,
      turnLog: { changes: log.changes, refused: log.refused, interrupted: true },
    });
  } catch (err) {
    plog.error('Could not store the interrupted turn:', err);
  }
}

type HistoryRow = typeof scriptChatMessages.$inferSelect;

/** The stored history as the model reads it. An interrupted turn's row also says what it changed. */
export function historyForModel(rows: HistoryRow[]): Record<string, unknown>[] {
  return rows.map((r) => {
    // If contentJson is set, it takes precedence — used for user messages that
    // embedded image content parts.
    let content: unknown = r.contentJson != null ? r.contentJson : r.content;
    if (r.turnLog?.interrupted) {
      const made = (r.turnLog.changes as ScriptChatChange[]).map((c) => `${c.action} ${c.kind} "${c.name}" (id ${c.id})`);
      content = 'The previous answer was interrupted before it was finished.'
        + (made.length > 0 ? ` These changes had already been made and are still in the project: ${made.join('; ')}.` : '')
        + ((r.turnLog.refused?.length ?? 0) > 0 ? ' Nothing was deleted.' : '');
    }
    const base: Record<string, unknown> = { role: r.role, content };
    if (r.toolCalls) base.tool_calls = r.toolCalls;
    if (r.toolCallId) base.tool_call_id = r.toolCallId;
    return base;
  });
}

// ============================================
// POST /projects/:projectId/script-chat/message
// ============================================

/**
 * Stores a turn's messages in order and returns the answer the user reads. The final answer
 * carries the turn's log (`turn_log`) and, when a deletion was refused, the note that nothing
 * was deleted (so the model reads the same thing in the history next time).
 */
async function persistTurn(projectId: string, userId: string, capture: LLMTurnMessage[], log: ScriptChatTurnLog, checked?: { text: string; withheld: Withheld; summaryWithheld: boolean }): Promise<string> {
  // The final assistant message: the last assistant turn with no pending tool calls.
  const final = [...capture].reverse().find((m) => m.role === 'assistant' && (!m.tool_calls || m.tool_calls.length === 0));
  let answer = '';
  for (const m of capture) {
    let contentStr = typeof m.content === 'string' ? m.content : '';
    const contentJson = Array.isArray(m.content) ? m.content : undefined;
    const isFinal = m === final;
    // The answer as the user reads it: checked for figures and claims (services/text/answer.ts).
    if (isFinal) answer = contentStr = withRefusalNote(checked ? checked.text : contentStr, log);
    await db.insert(scriptChatMessages).values({
      projectId,
      userId,
      role: m.role,
      content: contentStr,
      contentJson: (contentJson as unknown) ?? undefined,
      toolCalls: m.tool_calls ?? null,
      toolCallId: m.tool_call_id ?? null,
      toolName: m.name ?? null,
      turnLog: isFinal && (log.changes.length > 0 || log.refused.length > 0 || (log.proposals?.length ?? 0) > 0 || withheldAny(checked))
        ? { changes: log.changes, refused: log.refused, proposals: log.proposals ?? [], withheld: checked?.withheld, summaryWithheld: checked?.summaryWithheld ?? false }
        : null,
    });
  }
  return answer;
}

const withheldAny = (checked?: { withheld: Withheld; summaryWithheld: boolean }) =>
  !!checked && (checked.summaryWithheld || checked.withheld.numbers + checked.withheld.claims > 0);

/** The figures of the turn: what the app measured, with the project's frame rate (services/text/facts.ts). */
async function turnFacts(projectId: string, facts: z.infer<typeof appFactsSchema> | undefined): Promise<WorkedFacts> {
  const row = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { fpsNum: true, fpsDen: true } });
  return workFacts(facts, row ? projectFormat(row).rate : null);
}

/** What backs a figure in this turn's answer: the question, the facts, and the reading tools' results. */
export function evidenceOf(question: string, worked: WorkedFacts, capture: LLMTurnMessage[], log?: ScriptChatTurnLog): NumberEvidence {
  return {
    question, state: worked.state, worked: worked.worked, positions: worked.positions,
    // The turn's changes are its plan's steps: "two changes" counts them.
    steps: (log?.changes.length ?? 0) + (log?.proposals?.length ?? 0) + (log?.refused.length ?? 0),
    operations: capture.filter((m) => m.role === 'tool').map((m) => ({
      names: READ_TOOL_NAMES[m.name ?? ''] ?? [m.name ?? ''],
      text: typeof m.content === 'string' ? m.content : '',
    })),
  };
}

/** What the turn did and did not do, for the claims check. */
export function claimsOf(log: ScriptChatTurnLog) {
  return {
    done: log.changes.map((c) => c.kind as ChangeKind),
    notDone: [...log.refused.map((r) => r.kind as ChangeKind), ...(log.proposals ?? []).map((p) => p.kind), ...(log.failed ?? []).map((f) => f.kind)],
  };
}

const messageSchema = z.object({
  message: z.string().min(1).max(10000),
  /** What the app measured (lengths, starts, counts, pages): the figures the answer may use. */
  facts: appFactsSchema.optional(),
  /** IDs of image attachments to inline into this user turn as image_url content parts */
  imageIds: z.array(z.string().uuid()).optional(),
});

declareBody('POST', '/projects/:projectId/script-chat/message', messageSchema);
router.post('/projects/:projectId/script-chat/message', async (req, res) => {
  /** What the turn has changed so far: a failure after a change keeps it in the history. */
  let turnLog: ScriptChatTurnLog | undefined;
  try {
    const { message, imageIds, facts } = messageSchema.parse(req.body);
    const projectId = req.params.projectId;
    const userId = req.user!.userId;
    const worked = await turnFacts(projectId, facts);

    // Load prior history for this user+project and rebuild as LLM turn messages.
    // NOTE: context window management is naive for v1 — we cap at 200 rows.
    const historyRows = await db.select().from(scriptChatMessages)
      .where(and(
        eq(scriptChatMessages.projectId, projectId),
        eq(scriptChatMessages.userId, userId),
      ))
      .orderBy(asc(scriptChatMessages.createdAt))
      .limit(200);

    const historyMessages = historyForModel(historyRows);

    // Build the new user turn. If the request included image attachment ids,
    // resolve them to data URLs and wrap the message as content parts.
    let newUserContent: string | LLMContentPart[] = message;
    let newUserContentJson: LLMContentPart[] | null = null;

    if (imageIds && imageIds.length > 0) {
      const imageRows = await db.select().from(scriptChatAttachments)
        .where(and(
          eq(scriptChatAttachments.projectId, projectId),
          eq(scriptChatAttachments.userId, userId),
        ));
      // Filter to only the requested ids, preserving order from the client
      const byId = new Map(imageRows.map((r) => [r.id, r]));
      const parts: LLMContentPart[] = [{ type: 'text', text: message }];

      for (const id of imageIds) {
        const row = byId.get(id);
        if (!row || row.kind !== 'image' || !row.storagePath) continue;
        if (!fs.existsSync(row.storagePath)) continue;
        try {
          const dataUrl = await imageToDataUrl(row.storagePath);
          parts.push({ type: 'image_url', image_url: { url: dataUrl, detail: 'auto' } });
        } catch (err) {
          plog.error(`Failed to load image attachment ${row.id} (${row.name}):`, err);
        }
      }

      if (parts.length > 1) {
        newUserContent = parts;
        newUserContentJson = parts;
      }
    }

    const inputMessages = [
      { role: 'system', content: SYSTEM_PROMPT + factsBlock(worked) },
      ...historyMessages,
      { role: 'user', content: newUserContent },
    ];

    // Persist the user message now so it's in history even if the LLM call fails.
    await db.insert(scriptChatMessages).values({
      projectId,
      userId,
      role: 'user',
      content: message,
      contentJson: (newUserContentJson as unknown) ?? undefined,
    });

    // Run the LLM loop — capture every new message it produces.
    const capture: LLMTurnMessage[] = [];
    const log: ScriptChatTurnLog = { changes: [], refused: [] };
    turnLog = log;
    const handlers = buildToolHandlers(projectId, userId, log, message);
    const scriptModel = await getWorkspaceTextModel(projectId, 'script', true);

    await callLLMWithTools(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      inputMessages as any,
      tools,
      handlers,
      {
        temperature: 0.8,
        model: scriptModel,
        scope: { projectId },
        maxTokens: 16384,
        timeout: 180_000,
      },
      capture,
    );

    const final = [...capture].reverse().find((m) => m.role === 'assistant' && !(m.tool_calls?.length));
    const checked = checkAnswer(typeof final?.content === 'string' ? final.content : '', evidenceOf(message, worked, capture, log), claimsOf(log));
    const answer = await persistTurn(projectId, userId, capture, log, checked);
    const toolCallCount = capture.filter((m) => m.role === 'tool').length;

    res.json({
      data: {
        message: answer,
        toolCallCount,
        // What this turn changed in the project (empty when nothing), and the deletions the
        // model asked for and did not get. Always sent: a client shows them under the answer.
        changes: log.changes,
        refused: log.refused,
        // Changes the message did not ask for: not made, for the user to accept or decline.
        proposals: log.proposals ?? [],
        // Sentences held back, and whether the model's summary was held back whole.
        withheld: checked.withheld,
        summaryWithheld: checked.summaryWithheld,
      },
    });
  } catch (err) {
    plog.error('Script chat error:', err);
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    await persistInterruptedTurn(req.params.projectId, req.user!.userId, turnLog);
    sendError(res, err);
  }
});

// ============================================
// POST /projects/:projectId/script-chat/message/stream — SSE streaming variant
// ============================================

declareBody('POST', '/projects/:projectId/script-chat/message/stream', messageSchema);
router.post('/projects/:projectId/script-chat/message/stream', async (req, res) => {
  // Overall deadline for the whole turn (all tool iterations), and abort upstream LLM requests
  // as soon as the client disconnects.
  const guard = createStreamGuard(res, STREAM_TIMEOUT_MS);
  /** What the turn has changed so far: an error after a change still reports it. */
  let turnLog: ScriptChatTurnLog | undefined;
  const soFar = () => ({ changes: turnLog?.changes ?? [], refused: turnLog?.refused ?? [] });

  try {
    const { message, imageIds, facts } = messageSchema.parse(req.body);
    const projectId = req.params.projectId;
    const userId = req.user!.userId;
    const worked = await turnFacts(projectId, facts);

    // Load prior history — same as non-streaming endpoint
    const historyRows = await db.select().from(scriptChatMessages)
      .where(and(
        eq(scriptChatMessages.projectId, projectId),
        eq(scriptChatMessages.userId, userId),
      ))
      .orderBy(asc(scriptChatMessages.createdAt))
      .limit(200);

    const historyMessages = historyForModel(historyRows);

    // Build user turn with optional image content parts — same as non-streaming
    let newUserContent: string | LLMContentPart[] = message;
    let newUserContentJson: LLMContentPart[] | null = null;

    if (imageIds && imageIds.length > 0) {
      const imageRows = await db.select().from(scriptChatAttachments)
        .where(and(
          eq(scriptChatAttachments.projectId, projectId),
          eq(scriptChatAttachments.userId, userId),
        ));
      const byId = new Map(imageRows.map((r) => [r.id, r]));
      const parts: LLMContentPart[] = [{ type: 'text', text: message }];

      for (const id of imageIds) {
        const row = byId.get(id);
        if (!row || row.kind !== 'image' || !row.storagePath) continue;
        if (!fs.existsSync(row.storagePath)) continue;
        try {
          const dataUrl = await imageToDataUrl(row.storagePath);
          parts.push({ type: 'image_url', image_url: { url: dataUrl, detail: 'auto' } });
        } catch (err) {
          plog.error(`Failed to load image attachment ${row.id}:`, err);
        }
      }

      if (parts.length > 1) {
        newUserContent = parts;
        newUserContentJson = parts;
      }
    }

    const inputMessages = [
      { role: 'system', content: SYSTEM_PROMPT + factsBlock(worked) },
      ...historyMessages,
      { role: 'user', content: newUserContent },
    ];

    // Persist user message before streaming starts
    await db.insert(scriptChatMessages).values({
      projectId,
      userId,
      role: 'user',
      content: message,
      contentJson: (newUserContentJson as unknown) ?? undefined,
    });

    // Set SSE headers
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // Run the streaming LLM loop
    const capture: LLMTurnMessage[] = [];
    const scriptModel = await getWorkspaceTextModel(projectId, 'script', true);

    const sseWrite = (event: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        // Flush explicitly — some proxies (Vite dev) buffer chunked responses
        if (typeof (res as any).flush === 'function') (res as any).flush();
      }
    };
    // Each change is sent the moment it is made (`change`), so a turn that is cancelled or
    // fails half-way has still told the client what it changed; `done` repeats the whole list.
    const log: ScriptChatTurnLog = { changes: [], refused: [], onChange: (change) => sseWrite('change', change) };
    turnLog = log;
    const handlers = buildToolHandlers(projectId, userId, log, message);
    // The answer is sent a checked sentence at a time (services/text/answer.ts): a figure the
    // check takes out, or a claim of something not done, is never shown, not even for a moment.
    const evidence = evidenceOf(message, worked, capture);
    const gate = new AnswerGate(evidence, () => claimsOf(log), (text) => sseWrite('token', { content: text }));

    await callLLMWithToolsStreaming(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      inputMessages as any,
      tools,
      handlers,
      {
        temperature: 0.8,
        model: scriptModel,
        scope: { projectId },
        maxTokens: 16384,
        timeout: 180_000,
      },
      capture,
      {
        onToken: (text) => { Object.assign(evidence, evidenceOf(message, worked, capture, log)); gate.push(text); },
        onToolProgress: (names) => sseWrite('tool_progress', { tools: names }),
      },
      guard.signal,
    );
    gate.end();
    const checked = gate.result();

    // The note that nothing was deleted is part of the answer: streamed after the model's own text.
    const note = refusalNoteSuffix(checked.text, log);
    if (note) sseWrite('token', { content: note });
    await persistTurn(projectId, userId, capture, log, checked);
    turnLog = undefined; // stored whole: nothing of it is left to store as interrupted

    const toolCallCount = capture.filter((m) => m.role === 'tool').length;
    sseWrite('done', {
      toolCallCount, changes: log.changes, refused: log.refused, proposals: log.proposals ?? [],
      withheld: checked.withheld, summaryWithheld: checked.summaryWithheld,
    });
    res.end();
  } catch (err) {
    // Whatever ended the turn (the client went away or cancelled, the deadline, the provider):
    // what it had changed stays in the history, marked as interrupted.
    const reported = soFar();
    await persistInterruptedTurn(req.params.projectId, req.user!.userId, turnLog);
    if (guard.reason === 'disconnect') {
      // Client disconnected — silently end
      if (!res.writableEnded) res.end();
      return;
    }
    if (guard.reason === 'timeout') {
      plog.error(`Script chat stream timed out after ${STREAM_TIMEOUT_MS} ms`);
      if (!res.headersSent) {
        fail(res, 504, 'ai_timeout', 'The AI response timed out');
      } else if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify({ message: 'The AI response timed out', ...reported })}\n\n`);
        res.end();
      }
      return;
    }
    plog.error('Script chat stream error:', err);
    if (!res.headersSent) {
      if (err instanceof z.ZodError) {
        fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      } else {
        sendError(res, err);
      }
    } else if (!res.writableEnded) {
      res.write(`event: error\ndata: ${JSON.stringify({ message: clientMessage(err), ...reported })}\n\n`);
      res.end();
    }
  } finally {
    guard.dispose();
  }
});

// ============================================
// GET /projects/:projectId/script-chat/structure
// Shared endpoint that returns the same tree the `get_structure` tool sees.
// Consumed by the tree view in the Script Chat panel.
// ============================================

router.get('/projects/:projectId/script-chat/structure', async (req, res) => {
  try {
    const tree = await fetchProjectStructure(req.params.projectId);
    res.json({ data: tree });
  } catch (err) {
    plog.error('Load script structure error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /projects/:projectId/script-chat/history
// ============================================

router.get('/projects/:projectId/script-chat/history', async (req, res) => {
  try {
    const projectId = req.params.projectId;
    const userId = req.user!.userId;

    const rows = await db.select().from(scriptChatMessages)
      .where(and(
        eq(scriptChatMessages.projectId, projectId),
        eq(scriptChatMessages.userId, userId),
      ))
      .orderBy(asc(scriptChatMessages.createdAt))
      .limit(500);

    const messages = rows.map((r) => ({
      id: r.id,
      role: r.role,
      content: r.content,
      toolCalls: r.toolCalls || null,
      toolName: r.toolName || null,
      timestamp: r.createdAt.toISOString(),
      // On the answer that ended a turn which changed something (or was refused a deletion).
      // `interrupted`: the turn failed or was cancelled after these changes; the row is not an answer.
      ...(r.turnLog ? {
        changes: r.turnLog.changes ?? [], refused: r.turnLog.refused ?? [], proposals: r.turnLog.proposals ?? [],
        ...(r.turnLog.withheld ? { withheld: r.turnLog.withheld } : {}),
        ...(r.turnLog.summaryWithheld ? { summaryWithheld: true } : {}),
        ...(r.turnLog.interrupted ? { interrupted: true } : {}),
      } : {}),
    }));

    res.json({ data: messages });
  } catch (err) {
    plog.error('Load script chat history error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /projects/:projectId/script-chat/proposals/:proposalId
// A change the model made that the message did not ask for ("Gör det" / "Låt bli").
// Body: {decision: "apply" | "dismiss"}. Apply runs the change now, as the tool would have,
// and answers what it changed; dismiss changes nothing. Either way the proposal is settled
// (answered again: 409 `proposal_settled`). Only the user's own proposals in this project.
// ============================================

const proposalDecisionSchema = z.object({ decision: z.enum(['apply', 'dismiss']) }).strict();

declareBody('POST', '/projects/:projectId/script-chat/proposals/:proposalId', proposalDecisionSchema);
router.post('/projects/:projectId/script-chat/proposals/:proposalId', async (req, res) => {
  try {
    const { decision } = proposalDecisionSchema.parse(req.body);
    const projectId = String(req.params.projectId);
    const proposalId = String(req.params.proposalId);
    const userId = req.user!.userId;
    const rows = await db.select().from(scriptChatMessages)
      .where(and(eq(scriptChatMessages.projectId, projectId), eq(scriptChatMessages.userId, userId)))
      .orderBy(desc(scriptChatMessages.createdAt))
      .limit(500);
    const row = rows.find((r) => (r.turnLog?.proposals as ScriptChatProposal[] | undefined)?.some((p) => p.id === proposalId));
    const proposals = (row?.turnLog?.proposals ?? []) as ScriptChatProposal[];
    const proposal = proposals.find((p) => p.id === proposalId);
    if (!row || !proposal) { fail(res, 404, 'not_found', 'Proposal not found', { what: 'proposal' }); return; }
    if (proposal.state !== 'pending') { fail(res, 409, 'proposal_settled', `The proposal was already ${proposal.state}`, { state: proposal.state }); return; }

    const log: ScriptChatTurnLog = { changes: [], refused: [] };
    let result: string | null = null;
    if (decision === 'apply') {
      const run = buildToolHandlers(projectId, userId, log)[proposal.tool];
      if (!run || !(proposal.tool in CHANGING_TOOLS)) { fail(res, 400, 'invalid_request', `Not a change the AI writer can make: ${proposal.tool}`); return; }
      result = await run(proposal.args);
    }
    const failed = decision === 'apply' && log.changes.length === 0;
    const settled = proposals.map((p) => (p.id === proposalId ? { ...p, state: failed ? 'pending' as const : decision === 'apply' ? 'applied' as const : 'dismissed' as const } : p));
    if (!failed) {
      await db.update(scriptChatMessages)
        .set({ turnLog: { ...row.turnLog!, proposals: settled, changes: [...(row.turnLog!.changes ?? []), ...log.changes] } })
        .where(eq(scriptChatMessages.id, row.id));
    }
    if (failed) { fail(res, 422, 'invalid_request', result ?? 'The change could not be made', { tool: proposal.tool }); return; }
    res.json({ data: { proposal: settled.find((p) => p.id === proposalId), changes: log.changes } });
  } catch (err) {
    if (err instanceof z.ZodError) { fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors }); return; }
    plog.error('Script chat proposal error:', err);
    sendError(res, err);
  }
});

// ============================================
// DELETE /projects/:projectId/script-chat/history
// ============================================

router.delete('/projects/:projectId/script-chat/history', async (req, res) => {
  try {
    const projectId = req.params.projectId;
    const userId = req.user!.userId;

    await db.delete(scriptChatMessages)
      .where(and(
        eq(scriptChatMessages.projectId, projectId),
        eq(scriptChatMessages.userId, userId),
      ));

    res.json({ data: { success: true } });
  } catch (err) {
    plog.error('Clear script chat history error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Attachments — REST endpoints for the Script Chat UI
// ============================================

router.get('/projects/:projectId/script-chat/attachments', async (req, res) => {
  try {
    const projectId = req.params.projectId;
    const userId = req.user!.userId;

    const rows = await db.select({
      id: scriptChatAttachments.id,
      name: scriptChatAttachments.name,
      kind: scriptChatAttachments.kind,
      mimeType: scriptChatAttachments.mimeType,
      sizeBytes: scriptChatAttachments.sizeBytes,
      createdAt: scriptChatAttachments.createdAt,
    }).from(scriptChatAttachments)
      .where(and(
        eq(scriptChatAttachments.projectId, projectId),
        eq(scriptChatAttachments.userId, userId),
      ))
      .orderBy(asc(scriptChatAttachments.createdAt));

    res.json({
      data: rows.map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        mimeType: r.mimeType,
        sizeBytes: r.sizeBytes,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    plog.error('List script chat attachments error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const attachmentForm = declareForm('POST', '/projects/:projectId/script-chat/attachments', [], { why: 'the file only: the form has no text fields' });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
router.post('/projects/:projectId/script-chat/attachments', receiveFile(attachmentUpload.single('file'), { fileFields: ['file'], maxBytes: ATTACHMENT_MAX_BYTES }), attachmentForm, async (req: any, res: any) => {
  try {
    if (!req.file) {
      return fail(res, 400, 'no_file', 'No file uploaded');
    }
    const projectId = req.params.projectId;
    const userId = req.user!.userId;

    const filename = String(req.file.originalname || 'untitled');
    const mimeType = String(req.file.mimetype || 'application/octet-stream');
    const buffer = req.file.buffer as Buffer;

    const kind = classifyAttachment(filename, mimeType);
    if (!kind) {
      return fail(res, 400, 'unsupported_file_type', `Unsupported file type: ${filename}. Supported: .txt, .md, .pdf, .docx, .rtf, .png, .jpg, .jpeg, .webp, .gif`);
    }

    let extractedText = '';
    try {
      extractedText = await extractAttachment(kind, buffer, filename, mimeType, String(req.params.projectId));
    } catch (err) {
      plog.error(`Attachment extraction failed for ${filename}:`, err);
      return fail(res, 400, 'attachment_unreadable', `Failed to extract content from ${filename}: ${clientMessage(err)}`);
    }

    // For images, persist the original file to disk so a future UI can preview it.
    let storagePath: string | null = null;
    if (kind === 'image') {
      ensureAttachmentDir();
      const ext = path.extname(filename).toLowerCase() || '.bin';
      const safeExt = /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : '.bin';
      // We don't have the ID yet — use a temp name and rename after insert.
      const tmpName = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${safeExt}`;
      const tmpPath = path.join(ATTACHMENT_STORAGE_DIR, tmpName);
      fs.writeFileSync(tmpPath, buffer);
      storagePath = tmpPath;
    }

    const [inserted] = await db.insert(scriptChatAttachments).values({
      projectId,
      userId,
      name: filename,
      mimeType,
      sizeBytes: buffer.length,
      kind,
      extractedText,
      storagePath,
    }).returning();

    // Rename the temp file to use the real attachment id.
    if (kind === 'image' && inserted && storagePath) {
      const ext = path.extname(storagePath);
      const finalPath = path.join(ATTACHMENT_STORAGE_DIR, `${inserted.id}${ext}`);
      try {
        fs.renameSync(storagePath, finalPath);
        await db.update(scriptChatAttachments)
          .set({ storagePath: finalPath })
          .where(eq(scriptChatAttachments.id, inserted.id));
      } catch (err) {
        plog.error('Failed to rename attachment file:', err);
      }
    }

    res.status(201).json({
      data: {
        id: inserted.id,
        name: inserted.name,
        kind: inserted.kind,
        mimeType: inserted.mimeType,
        sizeBytes: inserted.sizeBytes,
        createdAt: inserted.createdAt.toISOString(),
      },
    });
  } catch (err) {
    plog.error('Upload script chat attachment error:', err);
    if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
      return fail(res, 413, 'file_too_large', `File too large (max ${Math.round(ATTACHMENT_MAX_BYTES / 1024 / 1024)} MB)`);
    }
    sendError(res, err);
  }
});

router.delete('/projects/:projectId/script-chat/attachments/:attachmentId', async (req, res) => {
  try {
    const projectId = req.params.projectId;
    const userId = req.user!.userId;
    const attachmentId = req.params.attachmentId;

    const row = await db.select().from(scriptChatAttachments)
      .where(and(
        eq(scriptChatAttachments.id, attachmentId),
        eq(scriptChatAttachments.projectId, projectId),
        eq(scriptChatAttachments.userId, userId),
      ))
      .limit(1);

    if (row.length === 0) {
      return fail(res, 404, 'not_found', 'Attachment not found', { what: 'attachment' });
    }

    // The row first, then the file (a backup in between must not hold a row without its file).
    await db.delete(scriptChatAttachments).where(eq(scriptChatAttachments.id, attachmentId));

    if (row[0].storagePath && fs.existsSync(row[0].storagePath)) {
      try { fs.unlinkSync(row[0].storagePath); } catch { /* ignore */ }
    }
    res.json({ data: { success: true } });
  } catch (err) {
    plog.error('Delete script chat attachment error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
