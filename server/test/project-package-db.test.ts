/**
 * The project package (`.flimmerproject`, docs/PROJECT-PACKAGE.md) against a real database,
 * through the real routers, auth and policy:
 *
 *  - the leak scanner finds a planted leak of every kind first, then finds nothing in an
 *    exported package (no absolute path, no address, no e-mail, no token or key, no database
 *    or provider id), although the project is full of them;
 *  - what the package carries and what it leaves out (members, comments, chat, share links,
 *    the trash, the generation history), counted in the manifest;
 *  - the round trip: export → import → export gives the same project.json and the same
 *    SHA-256 for every media file, in both directions between two workspaces;
 *  - an import makes a new project, writes over nothing, and is counted by the media check
 *    and the backups' media store;
 *  - every bad package is refused before anything runs (zip-slip, links, limits, schema,
 *    format version, checksums), a media file that is not what the manifest says fails the
 *    job, and a canceled or failed import leaves no row and no file;
 *  - the free space is checked; a reader never exports.
 *
 * The database: DB_DRIVER=pglite (the embedded one, as Flimmer on a Mac alone) or a SEPARATE
 * Postgres test database in TEST_DATABASE_URL (never `videoproducer`). Without either the tests
 * are skipped. No AI provider, no network. Files go to a temporary working directory.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

const serverPaths = guardServerPaths();
after(() => serverPaths.assertClean());

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
const cwd = tempDir('package-test');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const Y = await import('yjs');
const { eq, inArray, and } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: packageRoutes } = await import('../src/routes/project-package.js');
const { planZip, writeZip } = await import('../src/lib/zip.js');
const { readZipDirectory, readZipEntryBuffer } = await import('../src/lib/zip-read.js');
const { packageTestHooks, resetPackageJobs } = await import('../src/services/project-package/jobs.js');
const { referencedFiles, findMissing } = await import('../src/local/media-check.js');
const { snapshotMedia } = await import('../src/local/backup.js');
const { UPLOADS_ROOT } = await import('../src/lib/paths.js');

const run = randomUUID().slice(0, 8);
const id = () => randomUUID();
const ids = {
  owner: id(), editor: id(), viewer: id(), outsider: id(), wsA: id(), wsB: id(), project: id(),
  story: id(), storyTrashed: id(), sceneA: id(), sceneB: id(), sceneTrashed: id(),
  shot1: id(), shot2: id(), shotDeleted: id(), clip1: id(), clip2: id(),
  still: id(), film: id(), assetTrashed: id(), take1: id(), take2: id(),
  nodeImage: id(), nodeDerived: id(), nodeNote: id(), nodeGroup: id(), nodeAudio: id(),
  script: id(), track: id(), audio: id(), audioCopy: id(), preset: id(), generation: id(),
};
type Who = 'owner' | 'editor' | 'viewer' | 'outsider';
const email = (who: Who) => `${who}-${run}@package.test`;
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: email(who) });

/** A provider's job id and keys, planted in the project: none may reach a package. */
const PLANTED = {
  falRequest: '7b1f3c2e-1d4a-4b6e-9c3f-2a8d6e5f4c3b',
  replicateId: 'ufawqhfynnddngldkgtslldrkq',
  openaiKey: 'sk-proj-PLANTEDabcdefghijklmnopqrstuvwxyz0123',
  falKey: '11111111-2222-3333-4444-555555555555:0123456789abcdef0123456789abcdef',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwbGFudGVkIn0.c2lnbmF0dXJlLXBsYW50ZWQ',
};

let base = '';
let server: http.Server | undefined;

async function call(who: Who, method: string, p: string, body?: Buffer | unknown, type = 'application/json') {
  const headers: Record<string, string> = { Authorization: `Bearer ${token(who)}` };
  let payload: BodyInit | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = type;
    payload = Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body);
  }
  return fetch(base + '/api' + p, { method, headers, body: payload });
}

/** Waits until the job has finished; returns it. */
async function settle(who: Who, jobId: string): Promise<any> {
  for (let i = 0; i < 400; i++) {
    const res = await call(who, 'GET', `/project-packages/${jobId}`);
    assert.equal(res.status, 200);
    const { data } = await res.json() as any;
    if (['done', 'failed', 'canceled'].includes(data.job.status)) return data.job;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('the job did not finish');
}

/** Exports a project as `who`; the package's bytes. */
async function exportPackage(who: Who, projectId: string): Promise<Buffer> {
  const res = await call(who, 'POST', `/projects/${projectId}/package`);
  assert.equal(res.status, 202, await res.clone().text());
  const job = await settle(who, ((await res.json()) as any).data.job.id);
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  const file = await call(who, 'GET', job.result.download.replace(/^\/api/, ''));
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition') ?? '', /\.flimmerproject/);
  return Buffer.from(await file.arrayBuffer());
}

async function importPackage(who: Who, workspaceId: string, bytes: Buffer): Promise<{ status: number; body: any; job?: any }> {
  const res = await call(who, 'POST', `/projects/import-package?workspaceId=${workspaceId}`, bytes, 'application/zip');
  const body = await res.json() as any;
  if (res.status !== 202) return { status: res.status, body };
  return { status: 202, body, job: await settle(who, body.data.job.id) };
}

/** A package's entries, by name. */
async function entriesOf(bytes: Buffer): Promise<Map<string, Buffer>> {
  const file = path.join(tempDir('read'), 'p.zip');
  fs.writeFileSync(file, bytes);
  const out = new Map<string, Buffer>();
  for (const e of await readZipDirectory(file, { maxEntries: 100000 })) out.set(e.name, await readZipEntryBuffer(file, e, 1 << 30));
  return out;
}

/** A zip of these entries (stored), for hand-made packages. */
async function zipOf(entries: { name: string; data: Buffer }[]): Promise<Buffer> {
  const planned = await planZip(entries);
  const chunks: Buffer[] = [];
  const sink = new (await import('node:stream')).Writable({ write(chunk, _e, done) { chunks.push(Buffer.from(chunk)); done(); } });
  await writeZip(sink, planned);
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------------------------
// The leak scanner
// ---------------------------------------------------------------------------------------------

const LEAKS: [string, RegExp][] = [
  ['absolute path (/Users/)', /\/Users\//],
  ['absolute path (/Volumes/)', /\/Volumes\//],
  ['absolute path (system)', /\/(private|var\/folders|tmp|home)\//],
  ['file address', /file:\/\//i],
  ['server address', /localhost|127\.0\.0\.1|\/uploads\//],
  ['e-mail address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ['token (JWT)', /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./],
  ['token (Bearer)', /Bearer\s+\S{8,}/],
  ['provider key (sk-)', /sk-[A-Za-z0-9_-]{16,}/],
  ['provider key (fal)', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{32}/i],
  ['provider key (other)', /\b(r8_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})/],
  ['database or provider id (UUID)', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ['provider job id (planted)', new RegExp(PLANTED.replicateId)],
];

/** What a package must never hold: in its entry names, its JSON, and the text of the Yjs
 * documents inside project.json. The media files' own bytes are the user's pictures and sound. */
async function scanPackage(bytes: Buffer): Promise<string[]> {
  const found: string[] = [];
  const look = (where: string, text: string) => {
    for (const [what, re] of LEAKS) if (re.test(text)) found.push(`${what} in ${where}: ${re.exec(text)![0]}`);
  };
  const entries = await entriesOf(bytes);
  for (const [name, data] of entries) {
    look(`the entry name ${name}`, name);
    if (!name.endsWith('.json')) continue;
    const text = data.toString('utf8');
    look(name, text);
    const yjs = [...text.matchAll(/"(yjsDocument|yjsBinary)": ?"([A-Za-z0-9+/=]+)"/g)];
    for (const [, field, b64] of yjs) {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(Buffer.from(b64, 'base64')));
      for (const key of doc.share.keys()) look(`${name} ${field} (${key})`, doc.getXmlFragment(key).toString());
    }
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// The project
// ---------------------------------------------------------------------------------------------

const png = (n: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`picture ${n} `.repeat(40))]);
const mp4 = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(12), Buffer.from('film '.repeat(200))]);
function wav(samples = 4410): Buffer {
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(8000 * Math.sin(i / 20)), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(44100, 24);
  h.writeUInt32LE(88200, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** A screenplay's Yjs document: an action block with a comment anchor on its text. */
function screenplayDoc(): string {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  const action = new Y.XmlElement('action');
  const text = new Y.XmlText();
  action.insert(0, [text]);
  fragment.insert(0, [action]);
  text.insert(0, 'Hamnen ligger i dimma. Anna går ut på bryggan.');
  text.format(0, 6, { comment: { commentId: id() } });
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
}

const files = {
  still: path.join(cwd, 'uploads', 'user', `${ids.still}.png`),
  thumb: path.join(cwd, 'uploads', 'user', 'thumb.png'),
  film: path.join(cwd, 'uploads', 'generated', `${ids.generation}.mp4`),
  derived: path.join(cwd, 'uploads', 'generated', 'derived.png'),
  audio: path.join(cwd, 'uploads', 'audio', `${ids.audio}.wav`),
  trashed: path.join(cwd, 'uploads', 'user', 'trashed.png'),
  unsupported: path.join(cwd, 'uploads', 'user', 'page.html'),
};

before(async () => {
  if (skip) return;
  for (const f of Object.values(files)) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(files.still, png(1));
  fs.writeFileSync(files.thumb, png(2));
  fs.writeFileSync(files.film, mp4());
  fs.writeFileSync(files.derived, png(3));
  fs.writeFileSync(files.audio, wav());
  fs.writeFileSync(files.trashed, png(4));
  fs.writeFileSync(files.unsupported, '<html>not media</html>');

  await db.insert(S.users).values((['owner', 'editor', 'viewer', 'outsider'] as const).map((who) => ({
    id: ids[who], email: email(who), passwordHash: 'x', name: `Person ${who}`,
  })));
  await db.insert(S.workspaces).values([
    { id: ids.wsA, name: 'Studio A', slug: `pkg-a-${run}`, ownerId: ids.owner },
    { id: ids.wsB, name: 'Studio B', slug: `pkg-b-${run}`, ownerId: ids.owner },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.wsA, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.wsA, userId: ids.editor, role: 'editor' },
    { workspaceId: ids.wsA, userId: ids.viewer, role: 'viewer' },
    { workspaceId: ids.wsB, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.wsB, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.projects).values({
    id: ids.project, workspaceId: ids.wsA, name: 'Sjön i dimma', description: `Skriv till ${email('owner')} om musiken.`,
    createdById: ids.owner, fpsNum: 24000, fpsDen: 1001, frameWidth: 3840, frameHeight: 2160,
    thumbnailUrl: '/uploads/user/thumb.png',
  });
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.project, userId: ids.editor, role: 'editor' },
    { projectId: ids.project, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.stories).values([
    { id: ids.story, projectId: ids.project, name: 'Första', sortOrder: 0, storyClockData: { acts: [1, 2] } },
    { id: ids.storyTrashed, projectId: ids.project, name: 'I papperskorgen', sortOrder: 1, deletedAt: new Date() },
  ]);
  await db.insert(S.scenes).values([
    { id: ids.sceneB, storyId: ids.story, name: 'Bryggan', sortOrder: 1, intExt: 'EXT', timeOfDay: 'DAWN' },
    { id: ids.sceneA, storyId: ids.story, name: 'Hamnen', sortOrder: 0, estimatedDuration: 1.5 },
    { id: ids.sceneTrashed, storyId: ids.story, name: 'Borta', sortOrder: 2, deletedAt: new Date() },
  ]);
  await db.insert(S.shots).values([
    { id: ids.shot1, sceneId: ids.sceneA, name: 'Total', sortOrder: 0, duration: 2.5, status: 'approved', shotType: 'wide',
      assigneeId: ids.editor, thumbnailUrl: `http://localhost:3001/uploads/user/${ids.still}.png`, dueDate: new Date('2026-12-01T00:00:00Z') },
    { id: ids.shot2, sceneId: ids.sceneB, name: 'Närbild', sortOrder: 0, duration: 1, dialogue: 'Ser du båten?' },
    { id: ids.shotDeleted, sceneId: ids.sceneA, name: 'Raderad', sortOrder: 1, deletedAt: new Date() },
  ]);
  await db.insert(S.clips).values([
    { id: ids.clip1, shotId: ids.shot1, name: 'Ett', sortOrder: 0, duration: 1.5, clipStartOffset: 0.25 },
    { id: ids.clip2, shotId: ids.shot1, name: 'Två', sortOrder: 1, duration: 1 },
  ]);
  const asset = { workspaceId: ids.wsA, projectId: ids.project, createdById: ids.editor };
  await db.insert(S.assets).values([
    { ...asset, id: ids.still, createdAt: new Date('2026-11-01T10:00:00Z'), type: 'image', url: `/uploads/user/${ids.still}.png`, thumbnailUrl: '/uploads/user/thumb.png',
      filename: `${ids.still}.png`, mimeType: 'image/png', fileSize: png(1).length, width: 800, height: 600,
      metadata: { prompt: 'Dimma över hamnen', model: 'fal-ai/flux/dev', seed: 42, requestId: PLANTED.falRequest,
        provider: 'fal', userId: ids.editor, uploadedByEmail: email('editor'), apiKey: PLANTED.openaiKey, falToken: PLANTED.falKey } },
    { ...asset, id: ids.film, createdAt: new Date('2026-11-01T11:00:00Z'), type: 'video', url: `/uploads/generated/${ids.generation}.mp4`, filename: 'Film.mp4',
      mimeType: 'video/mp4', fileSize: mp4().length, metadata: { generationId: ids.generation, predictionId: PLANTED.replicateId } },
    { ...asset, id: ids.assetTrashed, type: 'image', url: '/uploads/user/trashed.png', filename: 'trashed.png', mimeType: 'image/png', fileSize: 1, deletedAt: new Date() },
  ]);
  await db.insert(S.takes).values([
    { id: ids.take1, shotId: ids.shot1, clipId: ids.clip1, assetId: ids.still, version: 1, isSelected: true, notes: 'Bäst' },
    { id: ids.take2, shotId: ids.shot1, clipId: ids.clip2, assetId: ids.film, version: 2, isSelected: false },
  ]);
  await db.insert(S.canvasObjects).values([
    { id: ids.nodeGroup, projectId: ids.project, type: 'group', x: 0, y: 0, width: 900, height: 700, zIndex: 0, data: { label: 'Hamnen' } },
    { id: ids.nodeImage, projectId: ids.project, type: 'image', x: 40.5, y: 60.25, width: 320, height: 180, zIndex: 1, groupId: ids.nodeGroup,
      data: { url: `/uploads/user/${ids.still}.png`, thumbnailUrl: path.join(cwd, 'uploads', 'user', 'thumb.png'), assetId: ids.still,
        createdBy: ids.editor, createdByName: 'Person editor', generationId: ids.generation, prompt: 'Dimma', canvasId: 'canvas-1731' } },
    { id: `gen-${ids.generation}-0`, projectId: ids.project, type: 'image', x: 400, y: 60, width: 320, height: 180, zIndex: 2,
      data: { url: '/uploads/generated/derived.png', sourceNodeId: ids.nodeImage, upscaledFrom: ids.nodeImage, generatedBy: ids.owner,
        falRequestId: PLANTED.falRequest, previousUrl: `https://v3.fal.media/files/${PLANTED.falRequest}/x.png`, seed: 7 } },
    { id: ids.nodeNote, projectId: ids.project, type: 'sticky_note', x: 10, y: 800, width: 200, height: 200, zIndex: 3, sceneId: ids.sceneA,
      data: { text: `Ring ${email('viewer')} – ${PLANTED.jwt.slice(0, 0)}det är bråttom`, color: '#ffd60a',
        sessionToken: PLANTED.jwt, localFile: '/Users/someone/Desktop/ref.png', unsupported: '/uploads/user/page.html' } },
    { id: ids.nodeAudio, projectId: ids.project, type: 'audio', x: 10, y: 1100, width: 300, height: 80, zIndex: 4,
      data: { url: `http://127.0.0.1:9999/uploads/audio/${ids.audio}.wav`, audioTrackId: ids.audio, originalName: 'Repliken.wav' } },
    { id: id(), projectId: ids.project, type: 'sticky_note', x: 0, y: 0, width: 10, height: 10, zIndex: 5, sceneId: ids.sceneTrashed, data: { text: 'i papperskorgen' } },
  ]);
  await db.insert(S.scripts).values({
    id: ids.script, projectId: ids.project, storyId: ids.story, name: 'Manus', content: 'INT. HAMNEN - GRYNING', format: 'fountain',
    screenplayJson: { type: 'doc', content: [{ type: 'action', content: [{ type: 'text', text: 'Hamnen', marks: [{ type: 'comment', attrs: { commentId: id() } }] }] }] },
    yjsBinary: screenplayDoc(),
  });
  await db.insert(S.timelineTracks).values({ id: ids.track, projectId: ids.project, name: 'Ljud 1', position: 0, volume: 0.8 });
  await db.insert(S.audioTracks).values([
    { id: ids.audio, projectId: ids.project, sceneId: ids.sceneA, linkedShotId: ids.shot1, trackId: ids.track, filename: `${ids.audio}.wav`,
      originalName: 'Repliken.wav', url: `/uploads/audio/${ids.audio}.wav`, duration: 0.1, endTime: 0.1, timelineOffset: 1.25, waveform: [0.1, 0.5, 0.2],
      muted: true, takeGroupId: ids.audio }, // the original of the take below, muted with its own flag; one take group with it
    { id: ids.audioCopy, projectId: ids.project, sceneId: ids.sceneTrashed, trackId: ids.track, sourceTrackId: ids.audio, filename: `${ids.audio}.wav`,
      originalName: 'Repliken (Jämmer).wav', url: `/uploads/audio/${ids.audio}.wav`, duration: 0.1, endTime: 0.1, timelineOffset: 3,
      clonedVoice: { voiceName: 'Påhittad röst', provider: 'elevenlabs', model: 'eleven_multilingual_v2' }, // made with a (made-up) cloned voice
      takeGroupId: ids.audio, takeActive: true }, // the group's active take
  ]);
  // The original's transcript (made up), which travels with its clip.
  await db.insert(S.transcripts).values({ projectId: ids.project, audioTrackId: ids.audio, language: 'sv-SE', text: 'God morgon.',
    words: [{ text: 'God', start: 0.01, end: 0.04 }, { text: 'morgon.', start: 0.05, end: 0.09 }], source: { engine: 'whisper', local: true }, edited: true, mediaDuration: 0.1 });
  // A film's own sound has its transcript on the asset (filmTranscripts), and travels with it.
  await db.insert(S.transcripts).values({ projectId: ids.project, assetId: ids.film, language: 'sv-SE', text: 'Båten går.',
    words: [{ text: 'Båten', start: 0.1, end: 0.4 }, { text: 'går.', start: 0.5, end: 0.8 }], source: { engine: 'whisper', local: false, provider: 'made-up' }, edited: false, mediaDuration: 1 });
  await db.insert(S.exportPresets).values({ id: ids.preset, workspaceId: ids.wsA, name: 'Klient 4K', format: 'h264',
    resolution: { width: 3840, height: 2160, label: '4K' }, settings: { bitrate: 40, owner: ids.owner } });
  // What a package never carries.
  await db.insert(S.comments).values({ targetType: 'shot', targetId: ids.shot1, userId: ids.viewer, content: `Snyggt! /${email('viewer')}` });
  await db.insert(S.projectChatMessages).values({ projectId: ids.project, userId: ids.owner, content: 'Hej teamet' });
  await db.insert(S.shareLinks).values({ token: `share-${run}`, projectId: ids.project, createdById: ids.owner });
  await db.insert(S.generationLog).values({ id: ids.generation, workspaceId: ids.wsA, userId: ids.owner, provider: 'fal', model: 'fal-ai/flux/dev',
    prompt: 'Dimma', projectId: ids.project, metadata: { requestId: PLANTED.falRequest } });

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', packageRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  resetPackageJobs();
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  const people = [ids.owner, ids.editor, ids.viewer, ids.outsider];
  const all = await db.select({ id: S.projects.id }).from(S.projects).where(inArray(S.projects.workspaceId, [ids.wsA, ids.wsB]));
  const projectIds = all.map((p) => p.id);
  if (projectIds.length) {
    const shotIds = (await db.select({ id: S.shots.id }).from(S.shots).innerJoin(S.scenes, eq(S.shots.sceneId, S.scenes.id))
      .innerJoin(S.stories, eq(S.scenes.storyId, S.stories.id)).where(inArray(S.stories.projectId, projectIds))).map((r) => r.id);
    if (shotIds.length) await db.delete(S.takes).where(inArray(S.takes.shotId, shotIds));
    await db.delete(S.audioTracks).where(inArray(S.audioTracks.projectId, projectIds));
    await db.delete(S.generationLog).where(inArray(S.generationLog.projectId, projectIds));
    await db.delete(S.comments).where(inArray(S.comments.targetId, [ids.shot1]));
    await db.delete(S.assets).where(inArray(S.assets.projectId, projectIds));
  }
  await db.delete(S.shareLinks).where(eq(S.shareLinks.projectId, ids.project));
  await db.delete(S.exportPresets).where(inArray(S.exportPresets.workspaceId, [ids.wsA, ids.wsB]));
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.wsA, ids.wsB]));
  await db.delete(S.users).where(inArray(S.users.id, people));
  await (db as any).$client.end?.();
});

const projectsIn = async (ws: string) => (await db.select({ id: S.projects.id }).from(S.projects).where(eq(S.projects.workspaceId, ws))).map((r) => r.id).sort();
const filesUnder = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string) => { for (const e of listDir(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out.push(path.relative(UPLOADS_ROOT, f)); } };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
};
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

// ---------------------------------------------------------------------------------------------

test('the leak scanner finds every kind of planted leak (it is proven before it is trusted)', { skip }, async () => {
  const leaky = await zipOf([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ note: '/Users/anna/Projekt/x.png', disk: '/Volumes/External/media/y.mov', tmp: '/private/var/folders/x', file: 'file:///Users/a' })) },
    { name: 'project.json', data: Buffer.from(JSON.stringify({ who: 'anna@example.com', url: 'http://localhost:3001/uploads/user/a.png', jwt: PLANTED.jwt,
      bearer: 'Bearer abcdefgh12345678', key: PLANTED.openaiKey, fal: PLANTED.falKey, id: PLANTED.falRequest, replicate: PLANTED.replicateId, google: 'AIza' + 'x'.repeat(35) })) },
  ]);
  const found = (await scanPackage(leaky)).map((f) => f.split(' in ')[0]);
  for (const [what] of LEAKS) assert.ok(found.includes(what), `the scanner missed: ${what}`);
  // …and inside a Yjs document's text.
  const doc = new Y.Doc();
  const t = new Y.XmlText(); const el = new Y.XmlElement('action'); el.insert(0, [t]); doc.getXmlFragment('default').insert(0, [el]);
  t.insert(0, 'mejla anna@example.com');
  const inYjs = await zipOf([{ name: 'project.json', data: Buffer.from(JSON.stringify({ yjsBinary: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64') })) }]);
  assert.ok((await scanPackage(inYjs)).some((f) => f.startsWith('e-mail address in project.json yjsBinary')));
});

let first: Buffer;

test('an editor exports the project: nothing private in it, and what is left out is counted', { skip }, async () => {
  first = await exportPackage('editor', ids.project);
  assert.deepEqual(await scanPackage(first), []);
  const entries = await entriesOf(first);
  const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8'));
  const project = JSON.parse(entries.get('project.json')!.toString('utf8'));
  assert.equal(manifest.format, 'flimmer.project');
  assert.equal(manifest.formatVersion, 1);
  assert.equal(manifest.projectSha256, sha(entries.get('project.json')!));
  // Every media file once, with its size and SHA-256, and nothing else in the zip.
  assert.deepEqual([...entries.keys()].sort(), ['manifest.json', 'project.json', ...manifest.media.map((m: any) => m.file)].sort());
  for (const m of manifest.media) {
    const data = entries.get(m.file)!;
    assert.equal(data.length, m.size);
    assert.equal(sha(data), m.sha256);
    assert.equal(m.file, `media/${m.sha256}.${m.file.split('.').pop()}`);
  }
  const shas = new Set(manifest.media.map((m: any) => m.sha256));
  for (const b of [png(1), png(2), mp4(), png(3), wav()]) assert.ok(shas.has(sha(b)));
  assert.equal(manifest.media.length, 5, 'the WAV is used twice and carried once; the trashed and the unsupported file are not carried');
  // The project with its format.
  assert.deepEqual(project.project.frameRate, { num: 24000, den: 1001 });
  assert.deepEqual(project.project.frameSize, { width: 3840, height: 2160 });
  assert.equal(project.project.description, 'Skriv till  om musiken.', 'an account\'s address is taken out of a text');
  assert.deepEqual(project.stories.map((s: any) => s.name), ['Första']);
  assert.deepEqual(project.scenes.map((s: any) => s.name), ['Hamnen', 'Bryggan']);
  assert.deepEqual(project.shots.map((s: any) => s.name), ['Total', 'Närbild']);
  assert.equal(project.shots[0].dueDate, '2026-12-01T00:00:00.000Z');
  assert.ok(!('assignee' in project.shots[0]) && !('assigneeId' in project.shots[0]));
  assert.deepEqual(project.takes.map((t: any) => [t.shot, t.clip, t.asset, t.isSelected]), [['shot-1', 'clip-1', 'asset-1', true], ['shot-1', 'clip-2', 'asset-2', false]]);
  assert.deepEqual(project.assets.map((a: any) => a.filename), ['asset-1.png', 'Film.mp4']);
  assert.deepEqual(project.assets[0].metadata, { prompt: 'Dimma över hamnen', model: 'fal-ai/flux/dev', seed: 42 });
  assert.equal(project.assets[1].metadata, null);
  // The canvas: nodes, the group, and the edges between them.
  const nodes = project.canvas.nodes;
  assert.deepEqual(nodes.map((n: any) => n.type), ['group', 'image', 'image', 'sticky_note', 'audio']);
  assert.equal(nodes[1].group, 'node-1');
  assert.deepEqual(nodes[1].data, { url: `media/${sha(png(1))}.png`, thumbnailUrl: `media/${sha(png(2))}.png`, assetId: 'asset-1', prompt: 'Dimma', canvasId: 'canvas-1731' });
  assert.deepEqual(project.canvas.edges, [{ kind: 'derivedFrom', from: 'node-3', to: 'node-2' }, { kind: 'upscaledFrom', from: 'node-3', to: 'node-2' }]);
  assert.deepEqual(nodes[2].data, { url: `media/${sha(png(3))}.png`, seed: 7 });
  assert.deepEqual(nodes[3].data, { text: 'Ring  – det är bråttom', color: '#ffd60a' });
  assert.equal(nodes[3].scene, 'scene-1');
  assert.deepEqual(nodes[4].data, { url: `media/${sha(wav())}.wav`, audioTrackId: 'audio-1', originalName: 'Repliken.wav' });
  // The screenplay as stored, without its comment anchors.
  const script = project.scripts[0];
  assert.equal(script.story, 'story-1');
  assert.deepEqual(script.screenplayJson, { type: 'doc', content: [{ type: 'action', content: [{ type: 'text', text: 'Hamnen' }] }] });
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(Buffer.from(script.yjsBinary, 'base64')));
  assert.equal(doc.getXmlFragment('default').toString(), '<action>Hamnen ligger i dimma. Anna går ut på bryggan.</action>');
  // The timeline.
  assert.deepEqual(project.timelineTracks.map((t: any) => [t.id, t.name, t.volume]), [['track-1', 'Ljud 1', 0.8]]);
  assert.deepEqual(project.audioClips.map((a: any) => [a.id, a.track, a.scene, a.linkedShot, a.sourceClip, a.timelineOffset]),
    [['audio-1', 'track-1', 'scene-1', 'shot-1', null, 1.25], ['audio-2', 'track-1', null, null, 'audio-1', 3]]);
  assert.deepEqual(project.exportPresets.map((p: any) => [p.name, p.settings]), [['Klient 4K', { bitrate: 40 }]]);
  // Left out, and said so.
  assert.equal(manifest.omitted.members, 3);
  assert.equal(manifest.omitted.comments, 1);
  assert.equal(manifest.omitted.chatMessages, 1);
  assert.equal(manifest.omitted.shareLinks, 1);
  assert.equal(manifest.omitted.generationHistory, 1);
  assert.equal(manifest.omitted.trashedStories, 1);
  assert.equal(manifest.omitted.trashedScenes, 1);
  assert.equal(manifest.omitted.trashedAssets, 1);
  assert.equal(manifest.omitted.assignees, 1);
  assert.equal(manifest.omitted.unsupportedMedia, 1);
  assert.ok(manifest.omitted.externalUrls >= 2, 'the provider\'s address and the path on someone\'s disk');
  assert.deepEqual(manifest.counts, { stories: 1, scenes: 2, shots: 2, clips: 2, takes: 2, assets: 2, canvasNodes: 5, scripts: 1,
    timelineTracks: 1, audioClips: 2, exportPresets: 1, characters: 0, locations: 0, props: 0, mediaFiles: 5 });
  // No library, so no `library` field (an optional one: written only when there is one).
  assert.ok(!('library' in project));
  assert.equal(manifest.omitted.libraryEntries, 0);
});

test('a reader never exports, and nobody outside the project can', { skip }, async () => {
  assert.equal((await call('viewer', 'POST', `/projects/${ids.project}/package`)).status, 403);
  assert.notEqual((await call('outsider', 'POST', `/projects/${ids.project}/package`)).status, 202);
  // The body is declared: a field is refused by name before anything runs.
  const res = await call('editor', 'POST', `/projects/${ids.project}/package`, { includeComments: true });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as any).code, 'unknown_field');
  // Another user's job is not there for them.
  const own = await call('editor', 'POST', `/projects/${ids.project}/package`);
  const jobId = ((await own.json()) as any).data.job.id;
  assert.equal((await call('owner', 'GET', `/project-packages/${jobId}`)).status, 404);
  assert.equal((await call('owner', 'DELETE', `/project-packages/${jobId}`)).status, 404);
  await settle('editor', jobId);
});

/** The text of the fixture screenplay's Yjs state (its `content` says something else on purpose). */
const SCRIPT_DOCUMENT_TEXT = 'Hamnen ligger i dimma. Anna går ut på bryggan.';

test('round trip in both directions: the same project.json and the same media, a new project each time', { skip }, async () => {
  const before = filesUnder(UPLOADS_ROOT);
  const aProjects = await projectsIn(ids.wsA);
  // A → B
  const intoB = await importPackage('owner', ids.wsB, first);
  assert.equal(intoB.status, 202, JSON.stringify(intoB.body));
  assert.equal(intoB.job.status, 'done', JSON.stringify(intoB.job.error));
  const b = intoB.job.result.projectId;
  assert.notEqual(b, ids.project);
  assert.deepEqual(await projectsIn(ids.wsB), [b]);
  // The imported screenplay's content is its document's text (the Yjs state), not the package's
  // own text, which said something else (yjs/screenplay-text.ts, `contentOf`).
  const [importedScript] = await db.select().from(S.scripts).where(eq(S.scripts.projectId, b));
  assert.equal(importedScript.content, SCRIPT_DOCUMENT_TEXT);
  const second = await exportPackage('owner', b);
  const e1 = await entriesOf(first), e2 = await entriesOf(second);
  // So the package made again says the same, with the screenplay's content its document's text.
  assert.equal(e2.get('project.json')!.toString('utf8'),
    e1.get('project.json')!.toString('utf8').replace(`"content": ${JSON.stringify('INT. HAMNEN - GRYNING')}`, `"content": ${JSON.stringify(SCRIPT_DOCUMENT_TEXT)}`));
  const media = (e: Map<string, Buffer>) => [...e].filter(([n]) => n.startsWith('media/')).map(([n, d]) => [n, sha(d)]).sort();
  assert.deepEqual(media(e2), media(e1));
  // The clip's own mute travels (an optional field, written only when true), and so does its absence.
  const clipsOut = JSON.parse(e1.get('project.json')!.toString('utf8')).audioClips as Array<{ originalName: string; muted?: boolean }>;
  assert.deepEqual(clipsOut.map((c) => [c.originalName, c.muted]), [['Repliken.wav', true], ['Repliken (Jämmer).wav', undefined]]);
  const doc1 = JSON.parse(e1.get('project.json')!.toString('utf8'));
  assert.deepEqual(doc1.transcripts.map((t: any) => [t.text, t.edited, t.words.length, t.source.local]), [['God morgon.', true, 2, true]]);
  const importedTranscripts = await db.select().from(S.transcripts).where(eq(S.transcripts.projectId, b));
  assert.deepEqual(doc1.filmTranscripts.map((t: any) => [t.text, t.source.local, t.source.provider]), [['Båten går.', false, 'made-up']]);
  assert.equal(importedTranscripts.length, 2);
  assert.deepEqual(importedTranscripts.map((t) => [t.text, !!t.audioTrackId, !!t.assetId]).sort(), [['Båten går.', false, true], ['God morgon.', true, false]]);
  const imported = await db.select({ name: S.audioTracks.originalName, muted: S.audioTracks.muted }).from(S.audioTracks).where(eq(S.audioTracks.projectId, b));
  assert.deepEqual(imported.map((r) => [r.name, r.muted]).sort(), [['Repliken (Jämmer).wav', false], ['Repliken.wav', true]]);
  // The mark of speech made with a cloned voice travels (rule 9; an optional field, only on a marked clip).
  const voice = { voiceName: 'Påhittad röst', provider: 'elevenlabs', model: 'eleven_multilingual_v2' };
  assert.deepEqual(doc1.audioClips.map((c: any) => [c.originalName, c.clonedVoice]), [['Repliken.wav', undefined], ['Repliken (Jämmer).wav', voice]]);
  const importedVoices = await db.select({ name: S.audioTracks.originalName, v: S.audioTracks.clonedVoice }).from(S.audioTracks).where(eq(S.audioTracks.projectId, b));
  assert.deepEqual(importedVoices.map((r) => [r.name, r.v]).sort(), [['Repliken (Jämmer).wav', voice], ['Repliken.wav', null]]);
  // The take group travels by a package-local label, and the import makes it again with an id of its own,
  // the same active take (the groups were once lost on import).
  assert.deepEqual(doc1.audioClips.map((c: any) => [c.originalName, c.takeGroup, c.takeActive]),
    [['Repliken.wav', 'takegroup-1', undefined], ['Repliken (Jämmer).wav', 'takegroup-1', true]]);
  assert.ok(!JSON.stringify(doc1).includes(ids.audio), 'no database id in the package');
  const importedGroups = await db.select({ name: S.audioTracks.originalName, g: S.audioTracks.takeGroupId, active: S.audioTracks.takeActive, muted: S.audioTracks.muted })
    .from(S.audioTracks).where(eq(S.audioTracks.projectId, b));
  const group = importedGroups[0].g;
  assert.ok(group && group !== ids.audio, 'a new group id');
  assert.deepEqual(importedGroups.map((r) => [r.name, r.g, r.active, r.muted]).sort(),
    [['Repliken (Jämmer).wav', group, true, false], ['Repliken.wav', group, false, true]]);
  // B → A: a second project beside the original, which is untouched.
  const intoA = await importPackage('editor', ids.wsA, second);
  assert.equal(intoA.job.status, 'done', JSON.stringify(intoA.job.error));
  const a2 = intoA.job.result.projectId;
  assert.deepEqual(await projectsIn(ids.wsA), [...aProjects, a2].sort());
  const third = await exportPackage('editor', a2);
  const e3 = await entriesOf(third);
  assert.equal(e3.get('project.json')!.toString('utf8'), e2.get('project.json')!.toString('utf8'));
  assert.deepEqual(media(e3), media(e1));
  assert.equal((await entriesOf(await exportPackage('editor', ids.project))).get('project.json')!.toString('utf8'), e1.get('project.json')!.toString('utf8'),
    'the original is as it was');
  // The importer owns the new project; nobody else came with it.
  const members = await db.select().from(S.projectMembers).where(eq(S.projectMembers.projectId, b));
  assert.deepEqual(members.map((m) => [m.userId, m.role]), [[ids.owner, 'owner']]);
  // The workspace already had the preset: not added twice, and not replaced.
  assert.equal((await db.select().from(S.exportPresets).where(eq(S.exportPresets.workspaceId, ids.wsA))).length, 1);
  assert.equal((await db.select().from(S.exportPresets).where(eq(S.exportPresets.workspaceId, ids.wsB))).length, 1);
  // The new files are under uploads, and the media check and the backups count them.
  const added = filesUnder(UPLOADS_ROOT).filter((f) => !before.includes(f));
  assert.equal(added.length, 10, 'five files for each of the two imports');
  assert.ok(added.every((f) => /^(imported|audio)\/[0-9a-f-]{36}\.(png|mp4|wav)$/.test(f)), added.join(', '));
  const client = (db as any).$client;
  const queryable = { query: async (q: string, p?: unknown[]) => { const r = await client.query(q, p); return { rows: r.rows }; } };
  const referenced = await referencedFiles(queryable, UPLOADS_ROOT);
  for (const f of added) assert.ok(referenced.has(f), `the media check knows ${f}`);
  const { missing } = await findMissing(referenced, UPLOADS_ROOT, tempDir('backups'));
  assert.deepEqual([...missing.keys()].filter((f) => added.includes(f)), []);
  const store = path.join(tempDir('store'), 'media');
  const snapshot = await snapshotMedia(UPLOADS_ROOT, store);
  for (const f of added) assert.ok(snapshot.entries.some((e) => e.path === f), `the backups' media store has ${f}`);
});

/** A package as hand-made variations of the real one. */
async function variant(change: (entries: { name: string; data: Buffer }[]) => void): Promise<Buffer> {
  const list = [...(await entriesOf(first))].map(([name, data]) => ({ name, data }));
  change(list);
  return zipOf(list);
}
const manifestOf = (l: { name: string; data: Buffer }[]) => l.find((e) => e.name === 'manifest.json')!;
const projectOf = (l: { name: string; data: Buffer }[]) => l.find((e) => e.name === 'project.json')!;
function editProject(l: { name: string; data: Buffer }[], edit: (p: any) => void) {
  const p = JSON.parse(projectOf(l).data.toString('utf8'));
  edit(p);
  projectOf(l).data = Buffer.from(JSON.stringify(p));
  const m = JSON.parse(manifestOf(l).data.toString('utf8'));
  m.projectSha256 = sha(projectOf(l).data);
  manifestOf(l).data = Buffer.from(JSON.stringify(m));
}

test('a bad package is refused before anything runs, and nothing is made', { skip }, async () => {
  const projects = await projectsIn(ids.wsB);
  const uploads = filesUnder(UPLOADS_ROOT);
  const refused = async (bytes: Buffer, reason: string, code = 'package_invalid') => {
    const r = await importPackage('owner', ids.wsB, bytes);
    assert.equal(r.status, 400, `${reason}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, code, reason);
    if (code === 'package_invalid') assert.equal(r.body.reason, reason, JSON.stringify(r.body));
  };
  // Zip-slip: a name that would climb out, an absolute one, one beside the known names.
  await refused(await variant((l) => l.push({ name: '../evil.png', data: png(9) })), 'entry_name');
  await refused(await variant((l) => l.push({ name: '/Users/someone/evil.png', data: png(9) })), 'entry_name');
  await refused(await variant((l) => l.push({ name: `media/../../${sha(png(9))}.png`, data: png(9) })), 'entry_name');
  await refused(await variant((l) => l.push({ name: 'readme.txt', data: Buffer.from('hi') })), 'entry_name');
  // A link in the zip (made on Unix, mode lrwxrwxrwx): its name is a media name, so only the link check stops it.
  {
    const bytes = await variant(() => {});
    const linkName = Buffer.from('media/');
    const cd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const evil = Buffer.from(bytes);
    // The last central header is a media file's: mark it a symbolic link.
    evil.writeUInt32LE(((0o120777) << 16) >>> 0, cd + 38);
    assert.ok(linkName.length);
    await refused(evil, 'symlink');
  }
  await refused(Buffer.from('this is no zip at all, just some words in a file'), 'not_zip');
  await refused(await variant((l) => { l.splice(l.indexOf(manifestOf(l)), 1); }), 'no_manifest');
  await refused(await variant((l) => { l.push({ name: 'project.json', data: projectOf(l).data }); }), 'duplicate_entry');
  // The format version: newer is refused by name.
  await refused(await variant((l) => { const m = JSON.parse(manifestOf(l).data.toString()); m.formatVersion = 2; manifestOf(l).data = Buffer.from(JSON.stringify(m)); }), '', 'package_newer_format');
  // The schema: a wrong type, a value it does not have, a reference to nothing.
  await refused(await variant((l) => editProject(l, (p) => { p.shots[0].status = 'lost'; })), 'schema');
  await refused(await variant((l) => editProject(l, (p) => { p.scenes[0].sortOrder = 'first'; })), 'schema');
  await refused(await variant((l) => editProject(l, (p) => { p.project.frameRate = { num: 17, den: 1 }; })), 'schema');
  await refused(await variant((l) => editProject(l, (p) => { p.takes[0].asset = 'asset-99'; })), 'reference');
  await refused(await variant((l) => editProject(l, (p) => { p.canvas.nodes[1].data.assetId = 'asset-99'; })), 'reference');
  await refused(await variant((l) => editProject(l, (p) => { p.canvas.nodes[1].data.url = `media/${'0'.repeat(64)}.png`; })), 'media_missing');
  // Take groups: an active take in no group, a group of one, two active takes in one group.
  await refused(await variant((l) => editProject(l, (p) => { for (const c of p.audioClips) delete c.takeGroup; })), 'reference');
  await refused(await variant((l) => editProject(l, (p) => { delete p.audioClips[0].takeGroup; })), 'reference');
  await refused(await variant((l) => editProject(l, (p) => { p.audioClips[0].takeActive = true; })), 'reference');
  await refused(await variant((l) => editProject(l, (p) => { p.audioClips[0].takeGroup = 'group-1'; })), 'schema');
  // project.json that is not the one the manifest names.
  await refused(await variant((l) => { projectOf(l).data = Buffer.from(projectOf(l).data.toString().replace('Sjön i dimma', 'Sjön i dimma!')); }), 'project_checksum');
  // A media file in the zip that the manifest does not list, and one listed that is not there.
  await refused(await variant((l) => l.push({ name: `media/${sha(png(9))}.png`, data: png(9) })), 'media_unlisted');
  await refused(await variant((l) => { l.splice(l.findIndex((e) => e.name.startsWith('media/')), 1); }), 'media_missing');
  // The limits: the package's size, and the number of entries.
  process.env.PACKAGE_MAX_MEDIA = '2';
  await refused(first, 'too_many_entries');
  delete process.env.PACKAGE_MAX_MEDIA;
  process.env.PACKAGE_MAX_BYTES = '1000';
  const big = await importPackage('owner', ids.wsB, first);
  assert.equal(big.status, 413);
  assert.equal(big.body.code, 'file_too_large');
  delete process.env.PACKAGE_MAX_BYTES;
  // The query is declared: an unknown parameter is refused by name; the body must be the package.
  const unknown = await call('owner', 'POST', `/projects/import-package?workspaceId=${ids.wsB}&overwrite=true`, first, 'application/zip');
  assert.equal(unknown.status, 400);
  assert.deepEqual(((await unknown.json()) as any).fields, ['overwrite']);
  assert.equal((await call('owner', 'POST', `/projects/import-package?workspaceId=${ids.wsB}`, Buffer.from('a package?'), 'text/plain')).status, 415);
  // A reader of the workspace imports nothing.
  assert.equal((await importPackage('viewer', ids.wsB, first)).status, 403);

  assert.deepEqual(await projectsIn(ids.wsB), projects);
  assert.deepEqual(filesUnder(UPLOADS_ROOT), uploads);
  assert.deepEqual(listDir(path.join(cwd, 'package-staging')).filter((f) => !f.includes('export')), [], 'nothing is left in the staging folder');
});

test('a field this server does not know (a newer Flimmer\'s optional one) is left out and named, not refused', { skip }, async () => {
  const newer = await variant((l) => editProject(l, (p) => { p.shots[0].lens = '35mm'; p.shots[1].lens = '50mm'; p.project.colorSpace = 'rec709'; }));
  const r = await importPackage('owner', ids.wsB, newer);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.package.ignoredFields, ['project.colorSpace', 'shots.*.lens']);
  assert.equal(r.job.status, 'done');
  assert.deepEqual(r.job.result.ignoredFields, ['project.colorSpace', 'shots.*.lens']);
  const again = (await entriesOf(await exportPackage('owner', r.job.result.projectId))).get('project.json')!.toString('utf8');
  // (The screenplay's content comes back as its document's text: see the round trip.)
  assert.equal(again, (await entriesOf(first)).get('project.json')!.toString('utf8')
    .replace(`"content": ${JSON.stringify('INT. HAMNEN - GRYNING')}`, `"content": ${JSON.stringify(SCRIPT_DOCUMENT_TEXT)}`));
});

test('a media file that is not what the manifest says fails the job, and nothing is made', { skip }, async () => {
  const projects = await projectsIn(ids.wsB);
  const uploads = filesUnder(UPLOADS_ROOT);
  // Its bytes changed, its name and the manifest not: the SHA-256 differs.
  const tampered = await variant((l) => {
    const m = l.find((e) => e.name === `media/${sha(png(3))}.png`)!;
    m.data = Buffer.from(m.data); m.data[m.data.length - 1] ^= 0xff;
  });
  const bad = await importPackage('owner', ids.wsB, tampered);
  assert.equal(bad.status, 202);
  assert.equal(bad.job.status, 'failed');
  assert.equal(bad.job.error.code, 'package_media_mismatch');
  assert.equal(bad.job.error.reason, 'checksum');
  // A film named .png, with a manifest that agrees with its bytes' SHA-256: the content type is wrong.
  const film = mp4();
  const disguised = await variant((l) => {
    l.push({ name: `media/${sha(film)}.png`, data: film });
    const m = JSON.parse(manifestOf(l).data.toString());
    m.media.push({ file: `media/${sha(film)}.png`, size: film.length, sha256: sha(film), contentType: 'image/png' });
    manifestOf(l).data = Buffer.from(JSON.stringify(m));
  });
  const wrongType = await importPackage('owner', ids.wsB, disguised);
  assert.equal(wrongType.job.status, 'failed');
  assert.equal(wrongType.job.error.code, 'package_media_mismatch');
  assert.equal(wrongType.job.error.reason, 'content_type');
  assert.deepEqual(await projectsIn(ids.wsB), projects);
  assert.deepEqual(filesUnder(UPLOADS_ROOT), uploads);
});

test('a canceled import leaves no row and no file, also when canceled inside its transaction', { skip }, async () => {
  const assetsInB = async () => (await db.select({ id: S.assets.id }).from(S.assets).where(and(eq(S.assets.workspaceId, ids.wsB)))).length;
  const assetsBefore = await assetsInB();
  const projects = await projectsIn(ids.wsB);
  const uploads = filesUnder(UPLOADS_ROOT);
  for (const hook of ['beforeImportWrite', 'insideImportTransaction'] as const) {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const there = new Promise<void>((r) => { reached = r; });
    packageTestHooks[hook] = async () => { reached(); await held; };
    const res = await call('owner', 'POST', `/projects/import-package?workspaceId=${ids.wsB}`, first, 'application/zip');
    assert.equal(res.status, 202);
    const jobId = ((await res.json()) as any).data.job.id;
    await there;
    const canceled = await call('owner', 'DELETE', `/project-packages/${jobId}`);
    assert.equal(((await canceled.json()) as any).data.job.status, 'canceled');
    release();
    delete packageTestHooks[hook];
    const job = await settle('owner', jobId);
    assert.equal(job.status, 'canceled', hook);
    // The rollback (and the files' removal) runs after the answer: give it its turn.
    for (let i = 0; i < 100 && (filesUnder(UPLOADS_ROOT).length !== uploads.length); i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await projectsIn(ids.wsB), projects, hook);
    assert.deepEqual(filesUnder(UPLOADS_ROOT), uploads, hook);
  }
  assert.equal(await assetsInB(), assetsBefore, 'no asset row is left');
});

test('a canceled export is canceled, and its file is gone', { skip }, async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  packageTestHooks.beforeExportWrite = async () => { await held; };
  const res = await call('editor', 'POST', `/projects/${ids.project}/package`);
  const jobId = ((await res.json()) as any).data.job.id;
  const canceled = await call('editor', 'DELETE', `/project-packages/${jobId}`);
  assert.equal(((await canceled.json()) as any).data.job.status, 'canceled');
  release();
  delete packageTestHooks.beforeExportWrite;
  assert.equal((await settle('editor', jobId)).status, 'canceled');
  assert.equal((await call('editor', 'GET', `/project-packages/${jobId}/file`)).status, 409);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(listDir(path.join(cwd, 'package-staging')).filter((f) => f.includes(jobId)), []);
});

test('the free space is checked before an export or an import writes', { skip }, async () => {
  process.env.PACKAGE_FREE_BYTES = '1000';
  try {
    const projects = await projectsIn(ids.wsB);
    const r = await importPackage('owner', ids.wsB, first);
    assert.equal(r.status, 507);
    assert.equal(r.body.code, 'not_enough_space');
    assert.ok(r.body.needed > r.body.available);
    assert.deepEqual(await projectsIn(ids.wsB), projects);
    const res = await call('editor', 'POST', `/projects/${ids.project}/package`);
    const job = await settle('editor', ((await res.json()) as any).data.job.id);
    assert.equal(job.status, 'failed');
    assert.equal(job.error.code, 'not_enough_space');
  } finally {
    delete process.env.PACKAGE_FREE_BYTES;
  }
});

// ---------------------------------------------------------------------------------------------
// The import's own job id
// ---------------------------------------------------------------------------------------------

const ownJobId = () => `pkg_${randomUUID().replace(/-/g, '')}`;
const stagingFilesOf = (jobId: string) => listDir(path.join(cwd, 'package-staging')).filter((f) => f.includes(jobId));

test('an import stopped by its own id before the 202 is read is canceled, and nothing is made', { skip }, async () => {
  const projects = await projectsIn(ids.wsB);
  const uploads = filesUnder(UPLOADS_ROOT);
  const jobId = ownJobId();
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let reached!: () => void;
  const there = new Promise<void>((r) => { reached = r; });
  packageTestHooks.beforeImportWrite = async () => { reached(); await held; };
  // The app sends the package with an id of its own and stops before it has read the answer:
  // the stop names the id the app chose, not the one in the 202.
  const answer = fetch(`${base}/api/projects/import-package?workspaceId=${ids.wsB}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/zip', 'X-Flimmer-Package-Job': jobId },
    body: new Uint8Array(first),
  });
  await there;
  const canceled = await call('owner', 'DELETE', `/project-packages/${jobId}`);
  assert.equal(canceled.status, 200, await canceled.clone().text());
  assert.equal(((await canceled.json()) as any).data.job.status, 'canceled');
  release();
  delete packageTestHooks.beforeImportWrite;
  const res = await answer;
  assert.equal(res.status, 202);
  assert.equal(((await res.json()) as any).data.job.id, jobId, 'the job has the id the app chose');
  assert.equal((await settle('owner', jobId)).status, 'canceled');
  for (let i = 0; i < 100 && (filesUnder(UPLOADS_ROOT).length !== uploads.length); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await projectsIn(ids.wsB), projects, 'no project was made');
  assert.deepEqual(filesUnder(UPLOADS_ROOT), uploads, 'no media file was left');
  assert.deepEqual(stagingFilesOf(jobId), [], 'the upload is gone');

  // Another user cannot stop it by that id; an id that is not of the form, or is in use, is refused.
  assert.equal((await call('editor', 'DELETE', `/project-packages/${jobId}`)).status, 404);
  for (const bad of ['pkg_short', jobId]) {
    const refused = await fetch(`${base}/api/projects/import-package?workspaceId=${ids.wsB}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/zip', 'X-Flimmer-Package-Job': bad },
      body: new Uint8Array(first),
    });
    assert.equal(refused.status, 400, bad);
    assert.equal(((await refused.json()) as any).code, 'validation_failed');
  }
  assert.deepEqual(await projectsIn(ids.wsB), projects);
});

test('an upload that is closed halfway leaves no job and no file', { skip }, async () => {
  const { request } = await import('node:http');
  const projects = await projectsIn(ids.wsB);
  const jobId = ownJobId();
  const req = request(`${base}/api/projects/import-package?workspaceId=${ids.wsB}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/zip', 'Content-Length': String(first.length), 'X-Flimmer-Package-Job': jobId },
  });
  req.on('error', () => { /* the client is gone */ });
  req.write(first.subarray(0, Math.floor(first.length / 2)));
  // The server has the job while the upload comes in.
  for (let i = 0; i < 100; i++) {
    if ((await call('owner', 'GET', `/project-packages/${jobId}`)).status === 200) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  req.destroy();
  for (let i = 0; i < 100 && (await call('owner', 'GET', `/project-packages/${jobId}`)).status !== 404; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await call('owner', 'GET', `/project-packages/${jobId}`)).status, 404, 'the job is gone');
  assert.deepEqual(stagingFilesOf(jobId), [], 'no part of the upload is left');
  assert.deepEqual(await projectsIn(ids.wsB), projects);
});

test('a package whose canvas names a file of this server that the importer does not reach is refused, naming the node; nothing is made', { skip }, async () => {
  // A node's data keeps its strings (services/project-package/import.ts `imported`); one that
  // names a file in this server's uploads must be the importer's (lib/canvas-media.ts).
  // A package this server wrote has none: own media are package references, other paths dropped.
  const projects = await projectsIn(ids.wsB);
  const uploads = filesUnder(UPLOADS_ROOT);
  const ghost = `/uploads/user/${randomUUID()}.png`;
  let nodeId = '';
  const bad = await variant((l) => editProject(l, (p) => {
    const n = p.canvas.nodes[0];
    nodeId = n.id;
    n.data = { ...(n.data ?? {}), previousUrl: ghost };
  }));
  const r = await importPackage('owner', ids.wsB, bad);
  assert.equal(r.status, 404, JSON.stringify(r.body));
  assert.equal(r.body.code, 'not_found');
  assert.equal(r.body.what, 'media');
  assert.equal(r.body.nodeId, nodeId);
  assert.equal(r.body.field, 'data.previousUrl');
  assert.deepEqual(await projectsIn(ids.wsB), projects, 'no project was made');
  assert.deepEqual(filesUnder(UPLOADS_ROOT), uploads, 'no file was placed');
});
