/**
 * THE PROJECT PACKAGE (`.flimmerproject`): ONE PROJECT, FLIMMER TO FLIMMER.
 *
 * A zip (stored entries, lib/zip.ts) with exactly these entries and nothing else:
 *
 *   manifest.json            what the package is: `format`, `formatVersion`, the versions that
 *                            wrote it, counts, what was left out, and every media file with its
 *                            size, SHA-256 and content type
 *   project.json             the project itself (`ProjectDocument` below)
 *   media/<sha256>.<ext>     each media file once, named by its content
 *
 * The rules (docs/PROJECT-PACKAGE.md says them for people):
 *  - no absolute path, no address of a server, no database id, no person: every reference
 *    inside the package is to another entry of the package (`story-1`, `media/<sha>.png`);
 *  - nothing is left out silently: what an export does not carry is counted under `omitted`;
 *  - an import creates a NEW project with new ids and never writes over anything.
 *
 * `formatVersion` is 1. A reader takes a package whose `formatVersion` it knows; a newer one is
 * refused by name (`package_newer_format`). What may change WITHOUT a new version: new optional
 * fields, which must have a meaning when they are missing (an older reader leaves a field it
 * does not know out of the import and names it: `ignoredFields`, import.ts). What needs a new
 * version: a field
 * that is removed, renamed, gets another type or another meaning, a new required field, a new
 * kind of entry in the zip, another way of naming media.
 */
import { z } from 'zod';
import { clonedVoiceSchema } from '../../lib/cloned-voice.js';
import { FRAME_RATES, isSupportedRate } from '../../lib/frame-rate.js';
import { packageScriptName } from '../../lib/script-name.js';

export const PACKAGE_FORMAT = 'flimmer.project';
export const FORMAT_VERSION = 1;
export const PACKAGE_EXTENSION = '.flimmerproject';
/** The uniform type the app declares for the file (project.yml). */
export const PACKAGE_UTI = 'com.brattoo.flimmer.project';
export const PACKAGE_CONTENT_TYPE = 'application/vnd.brattoo.flimmer.project+zip';

/** The zip writer has no ZIP64: an archive is under 4 GiB. */
export const ZIP_LIMIT = 0xffffffff - 1;

export interface PackageLimits {
  /** The whole package, as uploaded. */
  maxPackageBytes: number;
  /** Media files in one package. */
  maxMediaFiles: number;
  /** `project.json` and `manifest.json`, each. */
  maxJsonBytes: number;
}

const envBytes = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.min(n, fallback) : fallback;
};

/** The limits, lowered (never raised) by `PACKAGE_MAX_BYTES`, `PACKAGE_MAX_MEDIA` and `PACKAGE_MAX_JSON_BYTES`. */
export function packageLimits(): PackageLimits {
  return {
    maxPackageBytes: envBytes('PACKAGE_MAX_BYTES', ZIP_LIMIT),
    maxMediaFiles: envBytes('PACKAGE_MAX_MEDIA', 20_000),
    maxJsonBytes: envBytes('PACKAGE_MAX_JSON_BYTES', 256 * 1024 * 1024),
  };
}

// ---------------------------------------------------------------------------------------------
// Media: what a package may carry, and how its bytes must begin
// ---------------------------------------------------------------------------------------------

type Family = 'image' | 'video' | 'audio' | 'model';
interface MediaType { contentType: string; family: Family; looksRight: (head: Buffer) => boolean }

const ascii = (head: Buffer, at: number, text: string) => head.length >= at + text.length && head.toString('latin1', at, at + text.length) === text;
const bytes = (head: Buffer, at: number, list: number[]) => head.length >= at + list.length && list.every((b, i) => head[at + i] === b);
/** An ISO base media (MP4, QuickTime, M4A) file: its first box is one of these. */
const isoBox = (head: Buffer) => ['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot'].some((box) => ascii(head, 4, box));
const riff = (head: Buffer, kind: string) => (ascii(head, 0, 'RIFF') || ascii(head, 0, 'RF64')) && ascii(head, 8, kind);
const mpegAudio = (head: Buffer) => ascii(head, 0, 'ID3') || (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
const firstNonBlank = (head: Buffer) => head.toString('utf8').replace(/^﻿/, '').trimStart()[0];

/** Every kind of media file a package carries, by extension. Anything else is left out of an
 * export (counted under `omitted.unsupportedMedia`) and refused in an import. */
export const MEDIA_TYPES: Readonly<Record<string, MediaType>> = Object.freeze({
  png: { contentType: 'image/png', family: 'image', looksRight: (h) => bytes(h, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  jpg: { contentType: 'image/jpeg', family: 'image', looksRight: (h) => bytes(h, 0, [0xff, 0xd8, 0xff]) },
  jpeg: { contentType: 'image/jpeg', family: 'image', looksRight: (h) => bytes(h, 0, [0xff, 0xd8, 0xff]) },
  gif: { contentType: 'image/gif', family: 'image', looksRight: (h) => ascii(h, 0, 'GIF87a') || ascii(h, 0, 'GIF89a') },
  webp: { contentType: 'image/webp', family: 'image', looksRight: (h) => riff(h, 'WEBP') },
  mp4: { contentType: 'video/mp4', family: 'video', looksRight: isoBox },
  m4v: { contentType: 'video/x-m4v', family: 'video', looksRight: isoBox },
  mov: { contentType: 'video/quicktime', family: 'video', looksRight: isoBox },
  webm: { contentType: 'video/webm', family: 'video', looksRight: (h) => bytes(h, 0, [0x1a, 0x45, 0xdf, 0xa3]) },
  wav: { contentType: 'audio/wav', family: 'audio', looksRight: (h) => riff(h, 'WAVE') },
  mp3: { contentType: 'audio/mpeg', family: 'audio', looksRight: mpegAudio },
  m4a: { contentType: 'audio/mp4', family: 'audio', looksRight: isoBox },
  aac: { contentType: 'audio/aac', family: 'audio', looksRight: (h) => h.length >= 2 && h[0] === 0xff && (h[1] & 0xf6) === 0xf0 },
  flac: { contentType: 'audio/flac', family: 'audio', looksRight: (h) => ascii(h, 0, 'fLaC') },
  ogg: { contentType: 'audio/ogg', family: 'audio', looksRight: (h) => ascii(h, 0, 'OggS') },
  aif: { contentType: 'audio/aiff', family: 'audio', looksRight: (h) => ascii(h, 0, 'FORM') && (ascii(h, 8, 'AIFF') || ascii(h, 8, 'AIFC')) },
  aiff: { contentType: 'audio/aiff', family: 'audio', looksRight: (h) => ascii(h, 0, 'FORM') && (ascii(h, 8, 'AIFF') || ascii(h, 8, 'AIFC')) },
  glb: { contentType: 'model/gltf-binary', family: 'model', looksRight: (h) => ascii(h, 0, 'glTF') },
  gltf: { contentType: 'model/gltf+json', family: 'model', looksRight: (h) => firstNonBlank(h) === '{' },
  ply: { contentType: 'model/ply', family: 'model', looksRight: (h) => ascii(h, 0, 'ply\n') || ascii(h, 0, 'ply\r\n') },
  usdz: { contentType: 'model/vnd.usdz+zip', family: 'model', looksRight: (h) => bytes(h, 0, [0x50, 0x4b, 0x03, 0x04]) },
});

/** Bytes read from the start of a file to judge its kind. */
export const HEAD_BYTES = 64;

/** The lower-case extension of a file name, without the dot ('' when there is none). */
export function extensionOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}

/** Whether a file's first bytes are what its extension says (false for an unknown extension). */
export function looksLike(extension: string, head: Buffer): boolean {
  const type = MEDIA_TYPES[extension];
  return !!type && head.length > 0 && type.looksRight(head);
}

/** `media/<64 hex>.<ext>`: a media entry's name, and the only way project.json names a file. */
export const MEDIA_REF = /^media\/([0-9a-f]{64})\.([a-z0-9]{1,8})$/;
export const mediaRef = (sha256: string, extension: string) => `media/${sha256}.${extension}`;

// ---------------------------------------------------------------------------------------------
// manifest.json
// ---------------------------------------------------------------------------------------------

const count = z.number().int().min(0);

export const manifestMediaSchema = z.object({
  file: z.string().regex(MEDIA_REF),
  size: z.number().int().min(1).max(ZIP_LIMIT),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  contentType: z.string().min(1).max(100),
}).strict();

export const manifestSchema = z.object({
  format: z.literal(PACKAGE_FORMAT),
  formatVersion: z.number().int().min(1),
  /** What wrote the package: the server's version and its database schema (newest migration). */
  versions: z.object({
    server: z.string().max(100),
    schema: z.string().max(200),
  }).strict(),
  /** SHA-256 of project.json's bytes. */
  projectSha256: z.string().regex(/^[0-9a-f]{64}$/),
  project: z.object({ name: z.string().max(2000) }).strict(),
  counts: z.record(z.string().max(100), count),
  /** What the export did not carry, counted (members, comments, the trash …). */
  omitted: z.record(z.string().max(100), count),
  media: z.array(manifestMediaSchema),
}).strict();

export type Manifest = z.infer<typeof manifestSchema>;
export type ManifestMedia = z.infer<typeof manifestMediaSchema>;

// ---------------------------------------------------------------------------------------------
// project.json
// ---------------------------------------------------------------------------------------------

/** A package-local id: `story-3`, `node-12`. Never a database id. */
const localId = (kind: string) => z.string().regex(new RegExp(`^${kind}-[1-9][0-9]{0,6}$`));
export const ID_KINDS = ['story', 'scene', 'shot', 'clip', 'take', 'asset', 'node', 'script', 'track', 'audio', 'preset',
  'character', 'location', 'prop', 'state'] as const;
export type IdKind = typeof ID_KINDS[number];
export const localIdPattern = /^(story|scene|shot|clip|take|asset|node|script|track|audio|preset|character|location|prop|state)-[1-9][0-9]{0,6}$/;

const ref = z.string().regex(MEDIA_REF);
const text = (max = 1_000_000) => z.string().max(max);
const name = text(2000);
const finite = z.number().finite();
/** A JSON value kept as it is (a canvas node's `data`, an asset's metadata, the story clock). */
const json = z.unknown();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}(T[0-9:.]+Z)?$/);
const many = <T extends z.ZodTypeAny>(item: T) => z.array(item).max(200_000);

// The library (optional, 2026-12-01): the project's characters, locations and
// props with their looks (entity states). `references` are the reference pictures, by the local
// id of an asset in the package (`asset-3`); the asset carries the file, so a picture that is
// also a take or on the canvas travels once. A package without `library` (from before) means a
// project without a library.

/** At most this many references on an entry or a look. */
const MAX_LIBRARY_REFERENCES = 10_000;

/** A look (an entity state): `id` is package-local (`state-1`…, unique across the library). */
export const libraryStateSchema = z.object({
  id: localId('state'), label: z.string().min(1).max(2000), description: text().nullable(), sortOrder: z.number().int(),
  references: z.array(localId('asset')).max(MAX_LIBRARY_REFERENCES),
}).strict();

const libraryEntryFields = {
  name: z.string().min(1).max(2000),
  // The name the screenplay uses for it (2026-12-01; lib/script-name.ts):
  // written only when the entry has one. Optional: formatVersion stays 1.
  scriptName: packageScriptName.optional(),
  description: text().nullable(),
  references: z.array(localId('asset')).max(MAX_LIBRARY_REFERENCES),
  states: z.array(libraryStateSchema).max(MAX_LIBRARY_REFERENCES),
};
export const libraryCharacterSchema = z.object({
  id: localId('character'), ...libraryEntryFields, defaultCostume: text().nullable(), notes: text().nullable(),
}).strict();
export const libraryLocationSchema = z.object({ id: localId('location'), ...libraryEntryFields }).strict();
export const libraryPropSchema = z.object({ id: localId('prop'), ...libraryEntryFields }).strict();
export const librarySchema = z.object({
  characters: many(libraryCharacterSchema), locations: many(libraryLocationSchema), props: many(libraryPropSchema),
}).strict();
/** The library's three kinds, as the package names them and as `entity_states.entity_type` does. */
export const LIBRARY_KINDS = [
  { list: 'characters', kind: 'character', schema: libraryCharacterSchema },
  { list: 'locations', kind: 'location', schema: libraryLocationSchema },
  { list: 'props', kind: 'prop', schema: libraryPropSchema },
] as const;
export type Library = z.infer<typeof librarySchema>;

export const projectDocumentSchema = z.object({
  project: z.object({
    name: z.string().min(1).max(2000),
    description: text().nullable(),
    thumbnail: ref.nullable(),
    frameRate: z.object({ num: z.number().int(), den: z.number().int() }).strict()
      .refine(isSupportedRate, { message: `a frame rate Flimmer has (${FRAME_RATES.map((r) => `${r.num}/${r.den}`).join(', ')})` }),
    frameSize: z.object({ width: z.number().int().min(16).max(16384), height: z.number().int().min(16).max(16384) }).strict(),
  }).strict(),
  stories: many(z.object({
    id: localId('story'), name, description: text().nullable(), sortOrder: z.number().int(), storyClock: json,
  }).strict()),
  scenes: many(z.object({
    id: localId('scene'), story: localId('story'), name, description: text().nullable(), sortOrder: z.number().int(),
    intExt: text(100).nullable(), timeOfDay: text(100).nullable(), scriptDay: z.number().int().nullable(),
    estimatedDuration: finite.nullable(), scriptSceneIndex: z.number().int().nullable(),
    actNumber: z.number().int().nullable(), clockPosition: z.number().int().nullable(),
    /** The scene's Yjs document as stored (base64), comment anchors taken out. */
    yjsDocument: z.string().max(100_000_000).nullable(),
  }).strict()),
  shots: many(z.object({
    id: localId('shot'), scene: localId('scene'), name, description: text().nullable(), dialogue: text().nullable(),
    status: z.enum(['none', 'in_progress', 'needs_review', 'approved', 'done']),
    shotType: z.enum(['wide', 'medium', 'close_up', 'extreme_close_up', 'over_shoulder', 'pov', 'aerial', 'custom']).nullable(),
    cameraMovement: text(2000).nullable(), thumbnail: ref.nullable(), duration: finite.nullable(), sortOrder: z.number().int(),
    dueDate: isoDate.nullable(), priority: z.number().int().nullable(),
  }).strict()),
  clips: many(z.object({
    id: localId('clip'), shot: localId('shot'), name: name.nullable(), duration: finite.nullable(),
    clipStartOffset: finite, sortOrder: z.number().int(),
  }).strict()),
  assets: many(z.object({
    id: localId('asset'), type: z.enum(['image', 'video', 'reference', '3d_model']), file: ref, thumbnail: ref.nullable(),
    filename: name, mimeType: text(200), fileSize: z.number().int().min(0), width: z.number().int().nullable(),
    height: z.number().int().nullable(), metadata: z.record(z.string().max(200), json).nullable(),
  }).strict()),
  takes: many(z.object({
    id: localId('take'), shot: localId('shot'), clip: localId('clip').nullable(), asset: localId('asset'),
    version: z.number().int(), isSelected: z.boolean(), notes: text().nullable(),
  }).strict()),
  canvas: z.object({
    nodes: many(z.object({
      id: localId('node'),
      type: z.enum(['image', 'sticky_note', 'text_label', 'group', 'video', 'freehand', 'arrow', 'shape', 'line', 'wormhole', 'audio']),
      x: finite, y: finite, width: finite, height: finite, rotation: finite, zIndex: z.number().int(), locked: z.boolean(),
      group: localId('node').nullable(), scene: localId('scene').nullable(),
      /** The node's own data. References in it are package references: `assetId` an asset,
       * `audioTrackId` an audio clip, media addresses `media/…`. */
      data: z.record(z.string().max(200), json),
    }).strict()),
    /** How nodes come from one another: a generation from its source, an upscale from the original. */
    edges: many(z.object({
      kind: z.enum(['derivedFrom', 'upscaledFrom']), from: localId('node'), to: localId('node'),
    }).strict()),
  }).strict(),
  scripts: many(z.object({
    id: localId('script'), story: localId('story').nullable(), name, content: text(100_000_000), format: text(50),
    screenplayJson: json,
    /** The Yjs document as stored (base64), comment anchors taken out. */
    yjsBinary: z.string().max(100_000_000).nullable(),
  }).strict()),
  timelineTracks: many(z.object({
    id: localId('track'), kind: text(50), name, position: z.number().int(), muted: z.boolean(), locked: z.boolean(), volume: finite,
  }).strict()),
  audioClips: many(z.object({
    id: localId('audio'), track: localId('track').nullable(), scene: localId('scene').nullable(),
    linkedShot: localId('shot').nullable(), unlinkedFromShot: localId('shot').nullable(),
    sourceClip: localId('audio').nullable(), movedFromScene: localId('scene').nullable(),
    file: ref, originalName: name, duration: finite, waveform: json, clipRelativeOffset: finite,
    startTime: finite, endTime: finite, timelineOffset: finite, volume: finite, fadeIn: finite, fadeOut: finite,
    /** Optional (2026-11-17): written only when true, the clip's own shared mute. */
    muted: z.boolean().optional(),
    /** Optional (2026-11-19): written only for a clip made with a cloned voice (the provider rules
     * rule 9, lib/cloned-voice.ts), the voice it was made with. */
    clonedVoice: clonedVoiceSchema.optional(),
    /** Optional (2026-11-19): the take group the clip is in, by a package-local label
     * (`takegroup-1`…; collapsed takes, lib/take-groups.ts), written only for a group of two or
     * more clips in the package, and `takeActive: true` on its active take (written only when true). */
    takeGroup: z.string().regex(/^takegroup-[1-9][0-9]{0,6}$/).optional(),
    takeActive: z.literal(true).optional(),
  }).strict()),
  /** Optional (2026-11-17): the audio clips' transcripts, one per clip that has one. Times are in the clip's file. */
  transcripts: many(z.object({
    audio: localId('audio'), language: z.string().max(35).nullable(), text: z.string().max(5_000_000), words: json, speakers: json,
    source: json, edited: z.boolean(), mediaDuration: finite.nullable(), mediaBytes: finite.nullable(),
  }).strict()).optional(),
  /** Optional (2026-11-17): the transcripts of films' own sound, one per film asset that has one. Times are in the film's file. */
  filmTranscripts: many(z.object({
    asset: localId('asset'), language: z.string().max(35).nullable(), text: z.string().max(5_000_000), words: json, speakers: json,
    source: json, edited: z.boolean(), mediaDuration: finite.nullable(), mediaBytes: finite.nullable(),
  }).strict()).optional(),
  exportPresets: many(z.object({
    id: localId('preset'), name, format: text(100),
    resolution: z.object({ width: z.number().int(), height: z.number().int(), label: text(200) }).strict(),
    watermark: json, settings: z.record(z.string().max(200), json),
  }).strict()),
  /** Optional (2026-12-01): the library, written only when the project has one
   * (see `librarySchema`). An older reader leaves it out and names it (`library`). An import
   * reads it entry by entry (import.ts `readLibrary`): an entry or a look it cannot restore is
   * skipped and said, never the whole package refused. */
  library: librarySchema.optional(),
}).strict();

export type ProjectDocument = z.infer<typeof projectDocumentSchema>;

/** What the counts in the manifest count (the confirmation in the app shows them). */
export function documentCounts(doc: ProjectDocument, mediaFiles: number): Record<string, number> {
  return {
    stories: doc.stories.length, scenes: doc.scenes.length, shots: doc.shots.length, clips: doc.clips.length,
    takes: doc.takes.length, assets: doc.assets.length, canvasNodes: doc.canvas.nodes.length,
    scripts: doc.scripts.length, timelineTracks: doc.timelineTracks.length, audioClips: doc.audioClips.length,
    exportPresets: doc.exportPresets.length,
    characters: doc.library?.characters.length ?? 0, locations: doc.library?.locations.length ?? 0, props: doc.library?.props.length ?? 0,
    mediaFiles,
  };
}
