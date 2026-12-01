/**
 * Reads a project package (services/project-package/format.ts) into a NEW project.
 *
 * Two steps. `inspectPackage` reads the zip's directory, the manifest and project.json and
 * checks everything that can be checked without the media: only the entries a package has
 * (no other name, so nothing can be written outside its place: no `..`, no absolute path, no
 * link), the limits, the format version, the schema, that every reference points at
 * something in the package and that the media list and the zip agree. A package that fails
 * is refused before anything runs (400 `package_invalid` with a `reason`).
 *
 * `importPackage` then, as a job: room on the disk, each media file read out of the zip with
 * its SHA-256, size and content type checked against the manifest (into the staging folder,
 * never into uploads), the files moved into `uploads/imported/` under new names, and every row
 * written in ONE transaction with new ids. A failed or canceled import leaves no row and no
 * file: the transaction is rolled back and the moved files removed.
 */
import fs from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import {
  projects, projectMembers, stories, scenes, shots, clips, takes, assets, canvasObjects, scripts, timelineTracks,
  audioTracks, exportPresets, transcripts, characters, locations, props, entityStates,
} from '../../db/schema.js';
import { UPLOADS_ROOT, uploadsDir } from '../../lib/paths.js';
import { unknownFieldsBySchema } from '../../lib/strict-body.js';
import { clonedVoiceOf } from '../../lib/cloned-voice.js';
import { contentOf, jsonOfScreenplayState } from '../../yjs/screenplay-text.js';

/** A packaged screenplay's `content`: its document's text (Yjs, else JSON); its own text when it has no document or it cannot be read. */
function packagedContent(s: { content: string; screenplayJson?: unknown; yjsBinary?: string | null }): string {
  try {
    if (s.yjsBinary) return contentOf(jsonOfScreenplayState(new Uint8Array(Buffer.from(s.yjsBinary, 'base64'))));
    if (s.screenplayJson != null) return contentOf(s.screenplayJson);
  } catch { /* the document cannot be read: keep the text */ }
  return s.content;
}
import { readZipDirectory, readZipEntry, readZipEntryBuffer, ZipReadError, type ZipEntryInfo } from '../../lib/zip-read.js';
import {
  FORMAT_VERSION, HEAD_BYTES, LIBRARY_KINDS, MEDIA_REF, MEDIA_TYPES, PACKAGE_FORMAT, extensionOf, libraryStateSchema, looksLike,
  manifestSchema, packageLimits, projectDocumentSchema, type Library, type Manifest, type ProjectDocument,
} from './format.js';
import { packageTestHooks, progress, requireSpace, stagingDir, stagingPath, type PackageJob } from './jobs.js';

/** 400 `package_invalid`: the file is no package, or a damaged or a dangerous one. */
export class PackageInvalid extends Error {
  constructor(readonly reason: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PackageInvalid';
  }
}

/** 400 `package_newer_format`: written by a newer Flimmer than this server reads. */
export class PackageNewerFormat extends Error {
  constructor(readonly formatVersion: number) {
    super(`The package has format version ${formatVersion}; this server reads version ${FORMAT_VERSION}`);
    this.name = 'PackageNewerFormat';
  }
}

/** The job's failure `package_media_mismatch`: a media file is not what the manifest says. */
export class PackageMediaMismatch extends Error {
  constructor(readonly file: string, readonly reason: 'checksum' | 'size' | 'content_type' | 'damaged') {
    super(`${file}: ${reason === 'checksum' ? 'its SHA-256 is not the one in the manifest' : reason === 'size' ? 'its size is not the one in the manifest' : reason === 'content_type' ? 'its bytes are not the kind of file its name and the manifest say' : 'it is damaged in the zip'}`);
    this.name = 'PackageMediaMismatch';
  }
}

/** A library entry or look the import could not restore: skipped, and said. */
export interface LibrarySkip {
  kind: 'character' | 'location' | 'prop' | 'state' | 'library';
  /** Its local id and name in the package, when it has them (shortened, no control characters). */
  id?: string;
  name?: string;
  /** `schema`: not what the format says (a missing name, a wrong type); `duplicate_id`: its id is used twice. */
  reason: 'schema' | 'duplicate_id';
}

/** What the import does with the package's library beyond restoring it. */
export interface LibraryReport {
  skipped: LibrarySkip[];
  /** References left out of an entry or a look that is restored: to an asset that is not in the package. */
  droppedReferences: number;
}

export interface InspectedPackage {
  file: string;
  /** The library's entries the import skips and the references it leaves out. */
  library: LibraryReport;
  /** Fields this server does not know (a newer Flimmer's optional ones), by path with `*`
   * for an index: left out of the import, and said in the job's result. */
  ignoredFields: string[];
  manifest: Manifest;
  document: ProjectDocument;
  media: Map<string, ZipEntryInfo>;
  mediaBytes: number;
}

/** A name in an answer: short, printable, never a whole hostile string. */
const shown = (name: string) => name.replace(/[^\x20-\x7e]/g, '?').slice(0, 120);

function parseJson(bytes: Buffer, entry: string): unknown {
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw new PackageInvalid('json', `${entry} is not JSON`, { entry }); }
}

/** Checks a package without writing anything (see the file's comment). */
export async function inspectPackage(file: string): Promise<InspectedPackage> {
  const limits = packageLimits();
  const size = fs.statSync(file).size;
  if (size > limits.maxPackageBytes) throw new PackageInvalid('too_large', `The package is over ${limits.maxPackageBytes} bytes`, { maxBytes: limits.maxPackageBytes });
  let entries: ZipEntryInfo[];
  try { entries = await readZipDirectory(file, { maxEntries: limits.maxMediaFiles + 3 }); } catch (err) {
    if (err instanceof ZipReadError) throw new PackageInvalid(err.reason, err.message, err.entry ? { entry: shown(err.entry) } : {});
    throw err;
  }
  const byName = new Map<string, ZipEntryInfo>();
  const media = new Map<string, ZipEntryInfo>();
  for (const entry of entries) {
    if (byName.has(entry.name)) throw new PackageInvalid('duplicate_entry', `${shown(entry.name)} is in the package twice`, { entry: shown(entry.name) });
    byName.set(entry.name, entry);
    if (entry.name === 'manifest.json' || entry.name === 'project.json') continue;
    if (entry.name === 'media/' && entry.size === 0) continue;
    // Nothing but these names: an entry can never land outside its place.
    if (!MEDIA_REF.test(entry.name)) throw new PackageInvalid('entry_name', `A package has no entry named ${shown(entry.name)}`, { entry: shown(entry.name) });
    media.set(entry.name, entry);
  }
  const manifestEntry = byName.get('manifest.json');
  const projectEntry = byName.get('project.json');
  if (!manifestEntry) throw new PackageInvalid('no_manifest', 'The package has no manifest.json');
  if (!projectEntry) throw new PackageInvalid('no_project', 'The package has no project.json');
  const readJson = async (entry: ZipEntryInfo) => {
    try { return await readZipEntryBuffer(file, entry, limits.maxJsonBytes); } catch (err) {
      if (err instanceof ZipReadError) throw new PackageInvalid(err.reason === 'size' ? 'too_large' : err.reason, err.message, { entry: entry.name });
      throw err;
    }
  };

  const rawManifest = parseJson(await readJson(manifestEntry), 'manifest.json') as Record<string, unknown> | null;
  if (!rawManifest || typeof rawManifest !== 'object' || rawManifest.format !== PACKAGE_FORMAT) {
    throw new PackageInvalid('not_a_package', 'manifest.json does not say it is a Flimmer project package');
  }
  if (typeof rawManifest.formatVersion === 'number' && rawManifest.formatVersion > FORMAT_VERSION) throw new PackageNewerFormat(rawManifest.formatVersion);
  const ignored = new Set<string>();
  const parsedManifest = manifestSchema.safeParse(withoutUnknown(manifestSchema, rawManifest, 'manifest.', ignored));
  if (!parsedManifest.success) throw new PackageInvalid('manifest', 'manifest.json does not follow the format', { issues: issues(parsedManifest.error) });
  const manifest = parsedManifest.data;
  if (manifest.formatVersion !== FORMAT_VERSION) throw new PackageInvalid('format_version', `Format version ${manifest.formatVersion} is not read`);

  const projectBytes = await readJson(projectEntry);
  if (createHash('sha256').update(projectBytes).digest('hex') !== manifest.projectSha256) {
    throw new PackageInvalid('project_checksum', 'project.json is not the one the manifest names (its SHA-256 differs)');
  }
  const cleaned = withoutUnknown(projectDocumentSchema, parseJson(projectBytes, 'project.json'), '', ignored);
  // The library is read on its own, entry by entry (readLibrary): an entry that cannot be
  // restored is skipped and said, and never refuses the package.
  let rawLibrary: unknown;
  if (cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)) {
    rawLibrary = (cleaned as Record<string, unknown>).library;
    delete (cleaned as Record<string, unknown>).library;
  }
  const parsed = projectDocumentSchema.safeParse(cleaned);
  if (!parsed.success) throw new PackageInvalid('schema', 'project.json does not follow the format', { issues: issues(parsed.error) });
  const document = parsed.data;

  // The media list and the zip agree, file by file.
  const listed = new Map(manifest.media.map((m) => [m.file, m]));
  if (listed.size !== manifest.media.length) throw new PackageInvalid('duplicate_entry', 'The manifest lists a media file twice');
  let mediaBytes = 0;
  for (const m of manifest.media) {
    const entry = media.get(m.file);
    if (!entry) throw new PackageInvalid('media_missing', `${m.file} is in the manifest but not in the package`, { entry: m.file });
    const [, sha, extension] = MEDIA_REF.exec(m.file)!;
    if (sha !== m.sha256) throw new PackageInvalid('media_name', `${m.file} is not named by its SHA-256`, { entry: m.file });
    const type = MEDIA_TYPES[extension];
    if (!type || type.contentType !== m.contentType) throw new PackageInvalid('media_type', `${m.file}: a package does not carry ${shown(m.contentType)} as .${extension}`, { entry: m.file });
    if (entry.size !== m.size) throw new PackageInvalid('media_size', `${m.file} is not the size the manifest says`, { entry: m.file });
    mediaBytes += m.size;
  }
  for (const name of media.keys()) if (!listed.has(name)) throw new PackageInvalid('media_unlisted', `${name} is in the package but not in the manifest`, { entry: name });

  checkReferences(document, listed);
  const { library, report } = readLibrary(rawLibrary, document);
  if (library) document.library = library;
  return { file, ignoredFields: [...ignored].sort(), library: report, manifest, document, media, mediaBytes };
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** A name in the library's report: the user's own words, shortened, without control characters. */
const libraryName = (value: unknown) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 120) : undefined);

/**
 * The package's library (format.ts `librarySchema`), read entry by entry and look by look. An
 * entry or a look that is not what the format says, or whose id is used twice, is skipped and
 * said in the report; a reference to an asset that is not in the package is left out of its
 * entry (counted), and the entry is restored without it. Nothing here refuses the package.
 */
export function readLibrary(raw: unknown, doc: ProjectDocument): { library?: Library; report: LibraryReport } {
  const report: LibraryReport = { skipped: [], droppedReferences: 0 };
  if (raw === undefined) return { report };
  if (!isRecord(raw)) { report.skipped.push({ kind: 'library', reason: 'schema' }); return { report }; }
  const inPackage = new Set(doc.assets.map((a) => a.id));
  const references = (value: unknown): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) { report.droppedReferences++; return []; }
    const out: string[] = [];
    for (const r of value) {
      if (typeof r === 'string' && inPackage.has(r) && out.length < 10_000) { if (!out.includes(r)) out.push(r); } else report.droppedReferences++;
    }
    return out;
  };
  const said = (kind: LibrarySkip['kind'], value: Record<string, unknown>, name: unknown, reason: LibrarySkip['reason']): LibrarySkip => {
    const skip: LibrarySkip = { kind, reason };
    const id = libraryName(value.id), shownName = libraryName(name);
    if (id !== undefined) skip.id = id;
    if (shownName !== undefined) skip.name = shownName;
    return skip;
  };
  const seen = new Set<string>();
  const library: Library = { characters: [], locations: [], props: [] };
  for (const { list, kind, schema } of LIBRARY_KINDS) {
    const rows = raw[list];
    if (rows === undefined) continue;
    if (!Array.isArray(rows) || rows.length > 200_000) { report.skipped.push({ kind, reason: 'schema' }); continue; }
    for (const row of rows) {
      const value = isRecord(row) ? row : {};
      const states = value.states === undefined ? [] : value.states;
      const head = Array.isArray(states) ? schema.safeParse({ ...value, references: [], states: [] }) : undefined;
      if (!head?.success) { report.skipped.push(said(kind, value, value.name, 'schema')); continue; }
      if (seen.has(head.data.id)) { report.skipped.push(said(kind, value, value.name, 'duplicate_id')); continue; }
      seen.add(head.data.id);
      const looks: Library['characters'][number]['states'] = [];
      for (const state of states as unknown[]) {
        const s = isRecord(state) ? state : {};
        const look = libraryStateSchema.safeParse({ ...s, references: [] });
        if (!look.success) { report.skipped.push(said('state', s, s.label, 'schema')); continue; }
        if (seen.has(look.data.id)) { report.skipped.push(said('state', s, s.label, 'duplicate_id')); continue; }
        seen.add(look.data.id);
        looks.push({ ...look.data, references: references(s.references) });
      }
      (library[list] as unknown[]).push({ ...head.data, references: references(value.references), states: looks });
    }
  }
  return { library, report };
}

/**
 * `value` without the fields the (closed) schema does not name. A newer Flimmer may add
 * optional fields without a new format version (docs/PROJECT-PACKAGE.md): this server imports
 * what it knows and names what it left out, instead of refusing the package.
 */
function withoutUnknown(schema: Parameters<typeof unknownFieldsBySchema>[0], value: unknown, prefix: string, into: Set<string>): unknown {
  const copy = structuredClone(value);
  for (const field of unknownFieldsBySchema(schema, copy)) {
    const parts = field.split('.');
    let at: any = copy;
    for (const part of parts.slice(0, -1)) at = at?.[part];
    if (at && typeof at === 'object') delete at[parts[parts.length - 1]];
    into.add(prefix + parts.map((p) => (/^\d+$/.test(p) ? '*' : p)).join('.'));
  }
  return copy;
}

function issues(err: { issues: { path: (string | number)[]; message: string }[] }): string[] {
  return err.issues.slice(0, 10).map((i) => `${i.path.join('.') || '(top)'}: ${i.message}`);
}

/** Every local id is unique and every reference points at a row of the right kind; every
 * media reference is in the manifest. */
function checkReferences(doc: ProjectDocument, listed: ReadonlyMap<string, unknown>): void {
  const ids = new Set<string>();
  const all = [doc.stories, doc.scenes, doc.shots, doc.clips, doc.assets, doc.takes, doc.canvas.nodes, doc.scripts, doc.timelineTracks, doc.audioClips, doc.exportPresets];
  for (const rows of all) for (const row of rows) {
    if (ids.has(row.id)) throw new PackageInvalid('duplicate_id', `The id ${row.id} is used twice`);
    ids.add(row.id);
  }
  const need = (id: string | null, what: string) => {
    if (id !== null && !ids.has(id)) throw new PackageInvalid('reference', `${what} refers to ${id}, which is not in the package`);
  };
  const file = (ref: string | null, what: string) => {
    if (ref !== null && !listed.has(ref)) throw new PackageInvalid('media_missing', `${what} refers to ${ref}, which is not in the package`);
  };
  file(doc.project.thumbnail, 'project');
  for (const s of doc.scenes) need(s.story, s.id);
  for (const s of doc.shots) { need(s.scene, s.id); file(s.thumbnail, s.id); }
  for (const c of doc.clips) need(c.shot, c.id);
  for (const a of doc.assets) { file(a.file, a.id); file(a.thumbnail, a.id); walkRefs(a.metadata, a.id, ids, listed); }
  for (const t of doc.takes) {
    need(t.shot, t.id); need(t.clip, t.id); need(t.asset, t.id);
    if (!t.asset.startsWith('asset-') || (t.clip && !t.clip.startsWith('clip-'))) throw new PackageInvalid('reference', `${t.id} refers to the wrong kind of row`);
  }
  for (const n of doc.canvas.nodes) { need(n.group, n.id); need(n.scene, n.id); walkRefs(n.data, n.id, ids, listed); }
  for (const e of doc.canvas.edges) { need(e.from, 'an edge'); need(e.to, 'an edge'); }
  for (const s of doc.scripts) need(s.story, s.id);
  for (const a of doc.audioClips) {
    for (const r of [a.track, a.scene, a.linkedShot, a.unlinkedFromShot, a.sourceClip, a.movedFromScene]) need(r, a.id);
    file(a.file, a.id);
  }
  for (const p of doc.exportPresets) { walkRefs(p.watermark, p.id, ids, listed); walkRefs(p.settings, p.id, ids, listed); }
  const kind = (id: string | null, k: string, what: string) => { if (id && !id.startsWith(`${k}-`)) throw new PackageInvalid('reference', `${what} refers to the wrong kind of row`); };
  for (const s of doc.scenes) kind(s.story, 'story', s.id);
  for (const s of doc.shots) kind(s.scene, 'scene', s.id);
  for (const c of doc.clips) kind(c.shot, 'shot', c.id);
  for (const t of doc.takes) kind(t.shot, 'shot', t.id);
  for (const n of doc.canvas.nodes) { kind(n.group, 'node', n.id); kind(n.scene, 'scene', n.id); }
  for (const s of doc.scripts) kind(s.story, 'story', s.id);
  for (const a of doc.audioClips) {
    kind(a.track, 'track', a.id); kind(a.scene, 'scene', a.id); kind(a.linkedShot, 'shot', a.id);
    kind(a.unlinkedFromShot, 'shot', a.id); kind(a.sourceClip, 'audio', a.id); kind(a.movedFromScene, 'scene', a.id);
  }
  // Take groups: an active take is in a group, a group has two or more clips and at most one active take.
  const groups = new Map<string, { count: number; active: number }>();
  for (const a of doc.audioClips) {
    if (a.takeActive && !a.takeGroup) throw new PackageInvalid('reference', `${a.id} is an active take in no take group`);
    if (!a.takeGroup) continue;
    const g = groups.get(a.takeGroup) ?? { count: 0, active: 0 };
    g.count++; if (a.takeActive) g.active++;
    groups.set(a.takeGroup, g);
  }
  for (const [label, g] of groups) {
    if (g.count < 2) throw new PackageInvalid('reference', `The take group ${label} has one clip`);
    if (g.active > 1) throw new PackageInvalid('reference', `The take group ${label} has more than one active take`);
  }
}

function walkRefs(value: unknown, owner: string, ids: ReadonlySet<string>, listed: ReadonlyMap<string, unknown>, key = ''): void {
  if (typeof value === 'string') {
    if (MEDIA_REF.test(value) && !listed.has(value)) throw new PackageInvalid('media_missing', `${owner} refers to ${value}, which is not in the package`);
    if ((key === 'assetId' && !(value.startsWith('asset-') && ids.has(value))) || (key === 'audioTrackId' && !(value.startsWith('audio-') && ids.has(value)))) {
      throw new PackageInvalid('reference', `${owner} refers to ${shown(value)}, which is not in the package`);
    }
  } else if (Array.isArray(value)) for (const v of value) walkRefs(v, owner, ids, listed, key);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walkRefs(v, owner, ids, listed, k);
}

export interface ImportedProject { projectId: string; name: string; media: number }

/** Moves a file, also between volumes (the staging folder and uploads may be on two). */
function moveFile(from: string, to: string): void {
  try { fs.renameSync(from, to); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.rmSync(from, { force: true });
  }
}

/** Imports an inspected package into `workspaceId` as a new project owned by `userId`. */
export async function importPackage(inspected: InspectedPackage, job: PackageJob, who: { workspaceId: string; userId: string }): Promise<ImportedProject> {
  const signal = job.controller.signal;
  const { manifest, document: doc } = inspected;
  progress(job, 'checking', 0);
  // Room for the files twice over (read out of the zip, then moved), on both volumes.
  requireSpace(stagingDir(), inspected.mediaBytes);
  fs.mkdirSync(uploadsDir('imported'), { recursive: true });
  fs.mkdirSync(uploadsDir('audio'), { recursive: true });
  requireSpace(UPLOADS_ROOT, inspected.mediaBytes);
  // An audio clip's file lives in uploads/audio (the audio routes find it there by its name).
  const audioFiles = new Set(doc.audioClips.map((a) => a.file));

  // 1. Every media file out of the zip, checked, into the staging folder.
  const folder = stagingPath(job, 'media');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const staged = new Map<string, string>();
  let done = 0;
  for (const m of manifest.media) {
    signal.throwIfAborted();
    const entry = inspected.media.get(m.file)!;
    const [, sha, extension] = MEDIA_REF.exec(m.file)!;
    const target = path.join(folder, `${sha}.${extension}`);
    const out = fs.createWriteStream(target, { mode: 0o600, flags: 'wx' });
    let read;
    try {
      read = await readZipEntry(inspected.file, entry, { sink: out, headBytes: HEAD_BYTES, signal, onBytes: (n) => { done += n; progress(job, 'extracting', 0.9 * done / Math.max(1, inspected.mediaBytes)); } });
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    } catch (err) {
      out.destroy();
      if (err instanceof ZipReadError) throw new PackageMediaMismatch(m.file, err.reason === 'size' ? 'size' : 'damaged');
      throw err;
    }
    if (read.sha256 !== m.sha256) throw new PackageMediaMismatch(m.file, 'checksum');
    if (read.size !== m.size) throw new PackageMediaMismatch(m.file, 'size');
    if (extensionOf(m.file) !== extension || !looksLike(extension, read.head)) throw new PackageMediaMismatch(m.file, 'content_type');
    staged.set(m.file, target);
  }
  signal.throwIfAborted();

  // 2. Into uploads under new names; removed again if anything after this fails.
  progress(job, 'saving', 0.92);
  const placed = new Map<string, string>();
  const moved: string[] = [];
  try {
    for (const [ref, from] of staged) {
      const name = `${randomUUID()}.${extensionOf(ref)}`;
      const place = audioFiles.has(ref) ? 'audio' : 'imported';
      const to = uploadsDir(place, name);
      moveFile(from, to);
      moved.push(to);
      placed.set(ref, `/uploads/${place}/${name}`);
    }
    signal.throwIfAborted();
    await packageTestHooks.beforeImportWrite?.(job);
    signal.throwIfAborted();
    const projectId = await writeRows(doc, placed, who, job);
    return { projectId, name: doc.project.name, media: placed.size };
  } catch (err) {
    for (const file of moved) { try { fs.rmSync(file, { force: true }); } catch { /* gone */ } }
    throw err;
  }
}

/** Every row, in ONE transaction, with new ids. Rows of a table are made in the package's
 * order, a millisecond apart, so the project exports again in the same order. */
async function writeRows(doc: ProjectDocument, placed: ReadonlyMap<string, string>, who: { workspaceId: string; userId: string }, job: PackageJob): Promise<string> {
  const signal = job.controller.signal;
  const ids = new Map<string, string>();
  const idOf = (local: string | null) => (local ? ids.get(local) ?? null : null);
  for (const rows of [doc.stories, doc.scenes, doc.shots, doc.clips, doc.assets, doc.takes, doc.canvas.nodes, doc.scripts, doc.timelineTracks, doc.audioClips, doc.exportPresets]) {
    for (const row of rows) ids.set(row.id, randomUUID());
  }
  for (const { list } of LIBRARY_KINDS) for (const entry of doc.library?.[list] ?? []) {
    ids.set(entry.id, randomUUID());
    for (const state of entry.states) ids.set(state.id, randomUUID());
  }
  const fileOf = (ref: string | null) => (ref ? placed.get(ref) ?? null : null);
  const base = Date.now();
  const at = (i: number) => new Date(base + i);
  /** A node's data or an asset's metadata with the package's references made the new ones. */
  const imported = (value: unknown, key = ''): unknown => {
    if (typeof value === 'string') {
      if (MEDIA_REF.test(value)) return placed.get(value) ?? value;
      if (key === 'assetId' || key === 'audioTrackId') return ids.get(value) ?? value;
      return value;
    }
    if (Array.isArray(value)) return value.map((v) => imported(v, key));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, imported(v, k)]));
    return value;
  };
  const edgesFrom = new Map<string, Record<string, string>>();
  for (const e of doc.canvas.edges) {
    const data = edgesFrom.get(e.from) ?? {};
    data[e.kind === 'derivedFrom' ? 'sourceNodeId' : 'upscaledFrom'] = ids.get(e.to)!;
    edgesFrom.set(e.from, data);
  }

  return db.transaction(async (tx) => {
    const p = doc.project;
    const [project] = await tx.insert(projects).values({
      workspaceId: who.workspaceId, name: p.name, description: p.description, thumbnailUrl: fileOf(p.thumbnail),
      fpsNum: p.frameRate.num, fpsDen: p.frameRate.den, frameWidth: p.frameSize.width, frameHeight: p.frameSize.height,
      createdById: who.userId,
    }).returning({ id: projects.id });
    await tx.insert(projectMembers).values({ projectId: project.id, userId: who.userId, role: 'owner' });
    const insert = async (table: any, rows: Record<string, unknown>[]) => {
      for (let i = 0; i < rows.length; i += 500) await tx.insert(table).values(rows.slice(i, i + 500));
    };
    await insert(stories, doc.stories.map((s, i) => ({
      id: ids.get(s.id), projectId: project.id, name: s.name, description: s.description, sortOrder: s.sortOrder,
      storyClockData: s.storyClock ?? null, createdAt: at(i), updatedAt: at(i),
    })));
    await insert(scenes, doc.scenes.map((s, i) => ({
      id: ids.get(s.id), storyId: idOf(s.story), name: s.name, description: s.description, sortOrder: s.sortOrder,
      yjsDocument: s.yjsDocument, intExt: s.intExt, timeOfDay: s.timeOfDay, scriptDay: s.scriptDay,
      estimatedDuration: s.estimatedDuration, scriptSceneIndex: s.scriptSceneIndex, actNumber: s.actNumber,
      clockPosition: s.clockPosition, createdAt: at(i), updatedAt: at(i),
    })));
    await insert(shots, doc.shots.map((s, i) => ({
      id: ids.get(s.id), sceneId: idOf(s.scene), name: s.name, description: s.description, dialogue: s.dialogue,
      status: s.status, shotType: s.shotType, cameraMovement: s.cameraMovement, thumbnailUrl: fileOf(s.thumbnail),
      duration: s.duration, sortOrder: s.sortOrder, dueDate: s.dueDate ? new Date(s.dueDate) : null, priority: s.priority,
      createdAt: at(i), updatedAt: at(i),
    })));
    await insert(clips, doc.clips.map((c, i) => ({
      id: ids.get(c.id), shotId: idOf(c.shot), name: c.name, duration: c.duration, clipStartOffset: c.clipStartOffset,
      sortOrder: c.sortOrder, createdAt: at(i), updatedAt: at(i),
    })));
    await insert(assets, doc.assets.map((a, i) => ({
      id: ids.get(a.id), workspaceId: who.workspaceId, projectId: project.id, type: a.type, url: fileOf(a.file),
      thumbnailUrl: fileOf(a.thumbnail), filename: a.filename, mimeType: a.mimeType, fileSize: a.fileSize,
      width: a.width, height: a.height, metadata: a.metadata ? imported(a.metadata) as Record<string, unknown> : null,
      createdById: who.userId, createdAt: at(i), updatedAt: at(i),
    })));
    await insert(takes, doc.takes.map((t, i) => ({
      id: ids.get(t.id), shotId: idOf(t.shot), clipId: idOf(t.clip), assetId: idOf(t.asset), version: t.version,
      isSelected: t.isSelected, notes: t.notes, createdAt: at(i),
    })));
    await insert(canvasObjects, doc.canvas.nodes.map((n, i) => ({
      id: ids.get(n.id), projectId: project.id, sceneId: idOf(n.scene), type: n.type, x: n.x, y: n.y, width: n.width,
      height: n.height, rotation: n.rotation, zIndex: n.zIndex, locked: n.locked, groupId: idOf(n.group),
      data: { ...(imported(n.data) as Record<string, unknown>), ...(edgesFrom.get(n.id) ?? {}) }, createdAt: at(i), updatedAt: at(i),
    })));
    // `content` is the text of the document the screenplay gets (its Yjs state, else its JSON;
    // yjs/screenplay-text.ts), not the package's own `content`, which may say something else.
    await insert(scripts, doc.scripts.map((s, i) => ({
      id: ids.get(s.id), projectId: project.id, storyId: idOf(s.story), name: s.name, content: packagedContent(s), format: s.format,
      screenplayJson: s.screenplayJson ?? null, yjsBinary: s.yjsBinary, createdAt: at(i), updatedAt: at(i),
    })));
    await insert(timelineTracks, doc.timelineTracks.map((t, i) => ({
      id: ids.get(t.id), projectId: project.id, kind: t.kind, name: t.name, position: t.position, muted: t.muted,
      locked: t.locked, volume: t.volume, createdAt: at(i),
    })));
    const groupIds = new Map<string, string>();
    for (const a of doc.audioClips) if (a.takeGroup && !groupIds.has(a.takeGroup)) groupIds.set(a.takeGroup, randomUUID());
    await insert(audioTracks, doc.audioClips.map((a, i) => {
      const url = fileOf(a.file)!;
      return {
        id: ids.get(a.id), projectId: project.id, sceneId: idOf(a.scene), linkedShotId: idOf(a.linkedShot),
        clipRelativeOffset: a.clipRelativeOffset, filename: path.posix.basename(url), originalName: a.originalName, url,
        duration: a.duration, waveform: a.waveform ?? [], startTime: a.startTime, endTime: a.endTime,
        timelineOffset: a.timelineOffset, volume: a.volume, fadeIn: a.fadeIn, fadeOut: a.fadeOut, muted: a.muted === true,
        trackId: idOf(a.track), unlinkedFromShotId: idOf(a.unlinkedFromShot), movedFromSceneId: idOf(a.movedFromScene),
        clonedVoice: clonedVoiceOf(a.clonedVoice),
        // A take group gets a new id of its own in the new project (the label is the package's).
        takeGroupId: a.takeGroup ? groupIds.get(a.takeGroup)! : null, takeActive: a.takeActive === true,
        createdAt: at(i),
      };
    }));
    // A clip made from another: linked once both are there.
    for (const a of doc.audioClips) {
      if (a.sourceClip) await tx.update(audioTracks).set({ sourceTrackId: idOf(a.sourceClip) }).where(eq(audioTracks.id, ids.get(a.id)!));
    }
    // The clips' transcripts (an optional field), each with its clip's new id.
    await insert(transcripts, (doc.transcripts ?? []).filter((t) => ids.get(t.audio)).map((t, i) => ({
      projectId: project.id, audioTrackId: ids.get(t.audio), language: t.language, text: t.text, words: t.words ?? [], speakers: t.speakers ?? [],
      source: t.source ?? {}, edited: t.edited, mediaDuration: t.mediaDuration, mediaBytes: t.mediaBytes, createdById: who.userId, createdAt: at(i), updatedAt: at(i),
    })));
    // The films' transcripts (an optional field), each with its asset's new id.
    await insert(transcripts, (doc.filmTranscripts ?? []).filter((t) => ids.get(t.asset)).map((t, i) => ({
      projectId: project.id, assetId: ids.get(t.asset), language: t.language, text: t.text, words: t.words ?? [], speakers: t.speakers ?? [],
      source: t.source ?? {}, edited: t.edited, mediaDuration: t.mediaDuration, mediaBytes: t.mediaBytes, createdById: who.userId, createdAt: at(i), updatedAt: at(i),
    })));
    // The workspace's export presets: added when it has none of that name and format. Never replaced.
    const existing = await tx.select({ name: exportPresets.name, format: exportPresets.format }).from(exportPresets).where(eq(exportPresets.workspaceId, who.workspaceId));
    const have = new Set(existing.map((e) => `${e.format}\u0000${e.name}`));
    const fresh = doc.exportPresets.filter((p) => !have.has(`${p.format}\u0000${p.name}`));
    await insert(exportPresets, fresh.map((p, i) => ({
      id: ids.get(p.id), workspaceId: who.workspaceId, name: p.name, format: p.format, resolution: p.resolution,
      watermark: p.watermark === null ? null : imported(p.watermark), settings: imported(p.settings) as Record<string, unknown>, createdAt: at(i),
    })));
    // The library: each entry and look with a new id, its references the imported
    // assets' new ids (inspectPackage kept only references to assets in the package).
    if (doc.library) {
      const assetIdsOf = (refs: string[]) => refs.map((r) => ids.get(r)).filter((x): x is string => !!x);
      let look = 0;
      for (const { list, kind } of LIBRARY_KINDS) {
        const table = kind === 'character' ? characters : kind === 'location' ? locations : props;
        const entries = doc.library[list] as Library['characters'];
        await insert(table, entries.map((e, i) => ({
          id: ids.get(e.id), projectId: project.id, name: e.name, scriptName: e.scriptName ?? null, description: e.description, referenceAssetIds: assetIdsOf(e.references),
          ...(kind === 'character' ? { defaultCostume: e.defaultCostume ?? null, notes: e.notes ?? null } : {}),
          createdAt: at(i), updatedAt: at(i),
        })));
        await insert(entityStates, entries.flatMap((e) => e.states.map((s) => {
          const when = at(look++);
          return {
            id: ids.get(s.id), entityType: kind, entityId: ids.get(e.id), label: s.label, description: s.description,
            referenceAssetIds: assetIdsOf(s.references), sortOrder: s.sortOrder, createdAt: when, updatedAt: when,
          };
        })));
      }
    }
    // Canceled while writing: the transaction is rolled back, and nothing was made.
    await packageTestHooks.insideImportTransaction?.(job);
    signal.throwIfAborted();
    return project.id;
  });
}
