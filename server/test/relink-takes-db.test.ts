/**
 * `POST /api/projects/:projectId/audio/:audioId/relink-takes`: an undo of an original's delete
 * links the takes that were made of it (and were not deleted with it) to it again. Deleting the
 * original cleared their link (`source_track_id` ON DELETE SET NULL), and PATCH cannot set it
 *.
 *
 * - The original deleted and put back with a new id: its take is linked to it again.
 * - A take that has the link already is `unchanged`; one linked to another clip is `skipped`.
 * - Only clips of the same project: another project's take is refused, and nothing changes.
 * - Refused with nothing changed: a closed body, a clip as a take of itself, a link that would
 *   make a circle, a viewer, a locked track.
 *
 * Own database (DB_DRIVER=pglite, never `videoproducer`), own temporary folder, no provider, no file.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { tempDir } from './helpers/tmp.js';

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
const cwd = tempDir('relink-takes');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');

const run = randomUUID().slice(0, 8);
const ids = {
  owner: randomUUID(), viewer: randomUUID(), workspace: randomUUID(), project: randomUUID(), other: randomUUID(),
  track: randomUUID(), lockedTrack: randomUUID(), otherTrack: randomUUID(),
};
type Who = 'owner' | 'viewer';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@relink.test` });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'viewer'] as const).map((who) => ({ id: ids[who], email: `${who}-${run}@relink.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Takes', slug: `relink-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([{ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' }, { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' }]);
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: 'Hamnen', createdById: ids.owner },
    { id: ids.other, workspaceId: ids.workspace, name: 'Den andra', createdById: ids.owner },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' }, { projectId: ids.project, userId: ids.viewer, role: 'viewer' },
    { projectId: ids.other, userId: ids.owner, role: 'owner' },
  ]);
  await db.insert(S.timelineTracks).values([
    { id: ids.track, projectId: ids.project, name: 'Dialog', position: 0 },
    { id: ids.lockedTrack, projectId: ids.project, name: 'Låst', position: 1, locked: true },
    { id: ids.otherTrack, projectId: ids.other, name: 'Dialog', position: 0 },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', audioRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await (db as any).$client.end();
});

/** A clip row (no file: nothing here reads one). */
async function clip(name: string, o: { source?: string; trackId?: string; project?: string } = {}): Promise<string> {
  const id = randomUUID();
  await db.insert(S.audioTracks).values({
    id, projectId: o.project ?? ids.project, filename: `${id}.wav`, originalName: name, url: `/uploads/audio/${id}.wav`, duration: 2,
    endTime: 2, sourceTrackId: o.source ?? null, trackId: o.trackId ?? ids.track,
  });
  return id;
}
const sources = async (clipIds: string[]) => {
  const rows = await db.select({ id: S.audioTracks.id, s: S.audioTracks.sourceTrackId }).from(S.audioTracks).where(inArray(S.audioTracks.id, clipIds));
  return clipIds.map((id) => rows.find((r) => r.id === id)?.s ?? null);
};
const relink = (original: string, body: unknown, who: Who = 'owner') =>
  fetch(`${base}/api/projects/${ids.project}/audio/${original}/relink-takes`, {
    method: 'POST', headers: { Authorization: `Bearer ${token(who)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

test('the original deleted and put back with a new id: its take is linked to it again; linked ones are unchanged, others skipped', { skip }, async () => {
  const original = await clip('Repliken.wav');
  const take = await clip('Repliken (Jämmer).wav', { source: original });
  const elsewhere = await clip('Annan.wav');
  const linkedElsewhere = await clip('Annan (Jämmer).wav', { source: elsewhere });
  // The delete: the database clears the take's link.
  await db.delete(S.audioTracks).where(eq(S.audioTracks.id, original));
  assert.deepEqual(await sources([take]), [null], 'ON DELETE SET NULL');
  // The undo puts the original back (here with a new id), then asks for the link again.
  const back = await clip('Repliken.wav');
  let res = await relink(back, { takes: [take, linkedElsewhere] });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual((await res.json() as any).data, { relinked: [take], unchanged: [], skipped: [linkedElsewhere] });
  assert.deepEqual(await sources([take, linkedElsewhere]), [back, elsewhere]);
  // Again: nothing to do.
  res = await relink(back, { takes: [take] });
  assert.deepEqual((await res.json() as any).data, { relinked: [], unchanged: [take], skipped: [] });
});

test('only clips of the same project, and every refusal leaves the links as they were', { skip }, async () => {
  const original = await clip('Repliken.wav');
  const take = await clip('Repliken (Jämmer).wav');
  const foreign = await clip('Främmande.wav', { project: ids.other, trackId: ids.otherTrack });
  const lockedTake = await clip('Låst (Jämmer).wav', { trackId: ids.lockedTrack });
  const watched = [take, foreign, lockedTake, original];
  const was = await sources(watched);
  const refused = async (res: Response, status: number, code: string) => {
    const text = await res.clone().text();
    assert.equal(res.status, status, text);
    assert.equal((await res.json() as any).code, code, text);
    assert.deepEqual(await sources(watched), was, `nothing changed after ${status} ${code}`);
  };
  // Another project's clip as a take (with one of this project's beside it): refused by the policy.
  const res = await relink(original, { takes: [take, foreign] });
  assert.ok([403, 404].includes(res.status), await res.clone().text());
  assert.deepEqual(await sources(watched), was);
  // Another project's original: refused too.
  const theirs = await fetch(`${base}/api/projects/${ids.project}/audio/${foreign}/relink-takes`, {
    method: 'POST', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ takes: [take] }),
  });
  assert.ok([403, 404].includes(theirs.status), await theirs.clone().text());
  assert.deepEqual(await sources(watched), was);
  await refused(await relink(original, { takes: [take], extra: true }), 400, 'unknown_field');
  await refused(await relink(original, { takes: [] }), 400, 'invalid_request');
  // A value that is not a clip of the project: the policy answers 404 before the body is read.
  await refused(await relink(original, { takes: ['not-an-id'] }), 404, 'not_found');
  await refused(await relink(original, { takes: [original] }), 400, 'invalid_request');
  await refused(await relink(original, { takes: [take] }, 'viewer'), 403, 'read_only');
  await refused(await relink(original, { takes: [lockedTake] }), 423, 'track_locked');
  // A circle: the take is the original's own source.
  const root = await clip('Roten.wav');
  const child = await clip('Roten (Jämmer).wav', { source: root });
  const before = await sources([root, child]);
  const circle = await relink(child, { takes: [root] });
  assert.equal(circle.status, 400, await circle.clone().text());
  assert.deepEqual(await sources([root, child]), before);
});
