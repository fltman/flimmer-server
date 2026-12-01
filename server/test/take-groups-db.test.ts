/**
 * Collapsed takes (lib/take-groups.ts): `PUT /api/projects/:projectId/take-groups/:groupId`
 * writes a whole take group at once, all or nothing, and its answer's `before` undoes it.
 *
 * - Making a group from old data (the original muted, two takes heard at once), switching the
 *   active take, dissolving it, and every `before` putting back exactly what was there.
 * - `ifActiveId`: 409 `stale` when the active take is another now; nothing changes.
 * - Every refusal, and that nothing changed after it: 400 (an unknown field, a value that is not
 *   an id, a clip twice, `activeId` not among the members, `activeId` with no members, a group
 *   id that is not an id), 403 `read_only` for a viewer, 404 for another project's clip, 409 `in_other_group`
 *   and another project's group id, 422 `group_too_small`, `take_invariant`, `unlisted_member`,
 *   423 `track_locked`.
 * - A write that fails in the middle leaves nothing (a trigger made to fail on the last row).
 * - PATCH `muted:false` on a take that is not active: 409 `take_not_active`; on the active one it
 *   is heard, and a muted active take silences the group.
 * - Deleting the active take: the group has no active take and stays silent.
 * - The clips' JSON says `takeGroupId` (left out when in none) and `takeActive` (always).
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
const cwd = tempDir('take-groups');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray, sql } = await import('drizzle-orm');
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
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@take-groups.test` });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'viewer'] as const).map((who) => ({ id: ids[who], email: `${who}-${run}@take-groups.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Takes', slug: `takes-${run}`, ownerId: ids.owner });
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
    { id: ids.lockedTrack, projectId: ids.project, name: 'Låst', position: 1 },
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
async function clip(name: string, o: { muted?: boolean; source?: string; trackId?: string; project?: string; at?: number } = {}): Promise<string> {
  const id = randomUUID();
  await db.insert(S.audioTracks).values({
    id, projectId: o.project ?? ids.project, filename: `${id}.wav`, originalName: name, url: `/uploads/audio/${id}.wav`, duration: 2,
    endTime: 2, muted: o.muted ?? false, sourceTrackId: o.source ?? null, trackId: o.trackId ?? ids.track,
    timelineOffset: o.at ?? 0,
  });
  return id;
}

interface Row { id: string; takeGroupId: string | null; takeActive: boolean; muted: boolean }
async function rows(clipIds: string[]): Promise<Row[]> {
  const found = await db.select({ id: S.audioTracks.id, takeGroupId: S.audioTracks.takeGroupId, takeActive: S.audioTracks.takeActive, muted: S.audioTracks.muted })
    .from(S.audioTracks).where(inArray(S.audioTracks.id, clipIds));
  return clipIds.map((id) => found.find((r) => r.id === id)!);
}

const put = (groupId: string, body: unknown, who: Who = 'owner', project = ids.project) =>
  fetch(`${base}/api/projects/${project}/take-groups/${groupId}`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token(who)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
const patch = (clipId: string, body: unknown) => fetch(`${base}/api/projects/${ids.project}/audio/${clipId}`, {
  method: 'PATCH', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const list = async () => ((await (await fetch(`${base}/api/projects/${ids.project}/audio`, { headers: { Authorization: `Bearer ${token('owner')}` } })).json()) as any).data as any[];

const putBatch = (groups: unknown[], who: Who = 'owner') =>
  fetch(`${base}/api/projects/${ids.project}/take-groups`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token(who)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ groups }),
  });

/** Answers with `status` and `code`, and nothing in `watched` changed. */
async function refused(res: Response, status: number, code: string, watched: string[], was: Row[]) {
  const text = await res.clone().text();
  assert.equal(res.status, status, text);
  assert.equal((await res.json() as any).code, code, text);
  assert.deepEqual(await rows(watched), was, `nothing changed after ${status} ${code}`);
}

/** The original, muted by an old take, and two takes heard at once (data from before groups). */
async function oldData(tag: string) {
  const orig = await clip(`${tag}.wav`, { muted: true });
  const take1 = await clip(`${tag} (Jämmer).wav`, { source: orig, at: 0.5 });
  const take2 = await clip(`${tag} (Jämmer 2).wav`, { source: orig, at: 1 });
  return { orig, take1, take2, all: [orig, take1, take2] };
}

test('a group made from old data, a switch of the active take and a dissolve; every `before` puts back exactly what was there', { skip }, async () => {
  const { orig, take1, take2, all } = await oldData('Repliken');
  const group = orig;
  const start = await rows(all);
  assert.deepEqual(start.map((r) => [r.takeGroupId, r.takeActive, r.muted]), [[null, false, true], [null, false, false], [null, false, false]]);

  // Collect: the newest heard is active, the other take is muted with the original.
  let res = await put(group, { activeId: take2, members: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }], ifActiveId: null });
  assert.equal(res.status, 200, await res.clone().text());
  const made = (await res.json() as any).data;
  assert.deepEqual(made.group, { id: group, activeId: take2, members: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }] });
  assert.deepEqual(made.before, { activeId: null, members: [], released: [{ id: orig, muted: true }, { id: take1, muted: false }, { id: take2, muted: false }], ifActiveId: take2 });
  assert.deepEqual((await rows(all)).map((r) => [r.takeGroupId, r.takeActive, r.muted]), [[group, false, true], [group, false, true], [group, true, false]]);
  // The clips' JSON.
  const listed = await list();
  const json = (id: string) => listed.find((c) => c.id === id);
  assert.deepEqual([json(take2).takeGroupId, json(take2).takeActive, json(take1).takeActive], [group, true, false]);
  const lone = await clip('Ensam.wav');
  const loneJson = (await list()).find((c) => c.id === lone);
  assert.equal('takeGroupId' in loneJson, false, 'left out when in no group');
  assert.equal(loneJson.takeActive, false, 'always there');

  // Switch to take 1.
  const grouped = await rows(all);
  res = await put(group, { activeId: take1, members: [{ id: orig, muted: true }, { id: take1, muted: false }, { id: take2, muted: true }], ifActiveId: take2 });
  assert.equal(res.status, 200, await res.clone().text());
  const switched = (await res.json() as any).data;
  assert.deepEqual(switched.before, { activeId: take2, members: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }], released: [], ifActiveId: take1 });
  assert.deepEqual((await rows(all)).map((r) => [r.takeActive, r.muted]), [[false, true], [true, false], [false, true]]);

  // The same switch again from what the client saw before: stale, nothing changes.
  const now = await rows(all);
  await refused(await put(group, { activeId: take1, members: [{ id: orig, muted: true }, { id: take1, muted: false }, { id: take2, muted: true }], ifActiveId: take2 }),
    409, 'stale', all, now);
  const stale = await put(group, { activeId: take2, members: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }], ifActiveId: take2 });
  assert.deepEqual(await stale.json(), { error: 'The take group changed since it was read: its active take is another now', code: 'stale', activeId: take1 });

  // Undo the switch: its `before`.
  res = await put(group, switched.before);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await rows(all), grouped);
  // Without ifActiveId it is not checked (the schema has it optional).
  res = await put(group, { activeId: take1, members: [{ id: orig, muted: true }, { id: take1, muted: false }, { id: take2, muted: true }] });
  assert.equal(res.status, 200);
  res = await put(group, { ...((await res.json()) as any).data.before });
  assert.equal(res.status, 200);
  assert.deepEqual(await rows(all), grouped);

  // Dissolve: every clip leaves with its mute, so nothing starts to sound.
  res = await put(group, { activeId: null, members: [], released: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }], ifActiveId: take2 });
  assert.equal(res.status, 200, await res.clone().text());
  const dissolved = (await res.json() as any).data;
  assert.deepEqual(dissolved.group, { id: group, activeId: null, members: [] });
  assert.deepEqual((await rows(all)).map((r) => [r.takeGroupId, r.takeActive, r.muted]), [[null, false, true], [null, false, true], [null, false, false]]);
  // Its `before` makes the group again.
  res = await put(group, dissolved.before);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await rows(all), grouped);
  // And undoing the collect gives back the old data exactly (two takes heard at once).
  res = await put(group, { ...made.before, ifActiveId: take2 });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await rows(all), start);
});

test('every refusal, and nothing changed after it', { skip }, async () => {
  const { orig, take1, take2, all } = await oldData('Vägran');
  const group = orig;
  const first = { activeId: take2, members: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }], ifActiveId: null };
  assert.equal((await put(group, first)).status, 200);
  const was = await rows(all);
  // The body as the app sends it now: the active take it saw.
  const body = { ...first, ifActiveId: take2 };
  const members = body.members;

  // 400: the body.
  await refused(await put(group, { ...body, extra: 1 }), 400, 'unknown_field', all, was);
  await refused(await put(group, { ...body, members: [...members, { id: take1, muted: true, gain: 1 }] }), 400, 'unknown_field', all, was);
  await refused(await put(group, { ...body, activeId: 'take-2' }), 400, 'invalid_request', all, was);
  await refused(await put(group, { ...body, members: [{ id: 'nope', muted: true }] }), 400, 'invalid_request', all, was);
  await refused(await put(group, { ...body, members: [...members, { id: take1, muted: true }] }), 400, 'invalid_request', all, was);
  await refused(await put(group, { ...body, released: [{ id: take1, muted: true }] }), 400, 'invalid_request', all, was);
  await refused(await put(group, { ...body, activeId: randomUUID() }), 400, 'invalid_request', all, was);
  await refused(await put(group, { activeId: take2, members: [], released: members }), 400, 'invalid_request', all, was);
  await refused(await put(group, { activeId: take2 }), 400, 'invalid_request', all, was);
  await refused(await put('not-an-id', body), 400, 'invalid_request', all, was);
  // 403: a viewer.
  await refused(await put(group, body, 'viewer'), 403, 'read_only', all, was);
  // 404: another project's clip (named in members or in released).
  const foreign = await clip('Främmande.wav', { project: ids.other, trackId: ids.otherTrack, muted: true });
  await refused(await put(group, { ...body, members: [...members, { id: foreign, muted: true }] }), 404, 'not_found', [...all, foreign], [...was, ...(await rows([foreign]))]);
  await refused(await put(group, { ...body, released: [{ id: foreign, muted: true }] }), 404, 'not_found', all, was);
  // 409: stale; a clip of another group; a group id another project uses.
  await refused(await put(group, { ...body, ifActiveId: take1 }), 409, 'stale', all, was);
  const a = await clip('Annan.wav', { muted: true });
  const b = await clip('Annan (Jämmer).wav', { source: a });
  assert.equal((await put(a, { activeId: b, members: [{ id: a, muted: true }, { id: b, muted: false }] })).status, 200);
  const other = await rows([a, b]);
  await refused(await put(group, { ...body, members: [...members, { id: b, muted: true }] }), 409, 'in_other_group', [...all, a, b], [...was, ...other]);
  const elsewhere = await clip('Där.wav', { project: ids.other, trackId: ids.otherTrack, muted: true });
  const elsewhere2 = await clip('Där (Jämmer).wav', { project: ids.other, trackId: ids.otherTrack });
  assert.equal((await put(group, { activeId: elsewhere2, members: [{ id: elsewhere, muted: true }, { id: elsewhere2, muted: false }] }, 'owner', ids.other)).status, 409,
    'another project may not use this project\'s group id');
  // 422: the group's rules.
  await refused(await put(group, { activeId: take2, members: [{ id: take2, muted: false }], released: [{ id: orig, muted: true }, { id: take1, muted: true }] }),
    422, 'group_too_small', all, was);
  await refused(await put(group, { ...body, members: [{ id: orig, muted: false }, { id: take1, muted: true }, { id: take2, muted: false }] }), 422, 'take_invariant', all, was);
  await refused(await put(group, { ...body, activeId: null, members: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }] }),
    422, 'take_invariant', all, was);
  await refused(await put(group, { ...body, members: [{ id: take1, muted: true }, { id: take2, muted: false }] }), 422, 'unlisted_member', all, was);
  // 423: a clip that would change sits in a locked track.
  const locked = await clip('Låst (Jämmer).wav', { source: orig, trackId: ids.lockedTrack });
  await db.update(S.timelineTracks).set({ locked: true }).where(eq(S.timelineTracks.id, ids.lockedTrack));
  try {
    await refused(await put(group, { ...body, members: [...members, { id: locked, muted: true }] }), 423, 'track_locked', [...all, locked], [...was, ...(await rows([locked]))]);
    // A clip in a locked track that does not change is no reason to refuse (here: already muted, in no group, released).
    await db.update(S.audioTracks).set({ muted: true }).where(eq(S.audioTracks.id, locked));
    assert.equal((await put(group, { ...body, ifActiveId: take2, released: [{ id: locked, muted: true }] })).status, 200);
  } finally {
    await db.update(S.timelineTracks).set({ locked: false }).where(eq(S.timelineTracks.id, ids.lockedTrack));
  }
  assert.deepEqual(await rows(all), was);
});

test('a write that fails in the middle leaves nothing: one transaction', { skip }, async () => {
  const { orig, take1, take2, all } = await oldData('Halvvägs');
  const before = await rows(all);
  // The database refuses the last row the route writes; the rows written before it must go back.
  await db.execute(sql.raw(`
    create or replace function take_groups_test_fail() returns trigger language plpgsql as $$
    begin if new.id = '${take2}' then raise exception 'made-up failure on the last row'; end if; return new; end $$`));
  await db.execute(sql.raw('create trigger take_groups_test_fail before update on audio_tracks for each row execute function take_groups_test_fail()'));
  try {
    const res = await put(orig, { activeId: take2, members: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }], ifActiveId: null });
    assert.equal(res.status, 500, await res.clone().text());
    assert.deepEqual(await rows(all), before, 'not one row changed');
  } finally {
    await db.execute(sql.raw('drop trigger take_groups_test_fail on audio_tracks'));
    await db.execute(sql.raw('drop function take_groups_test_fail()'));
  }
  assert.equal((await put(orig, { activeId: take2, members: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }], ifActiveId: null })).status, 200);
});

test('PATCH: a take that is not active cannot be heard on its own (409), the active one can; deleting the active take leaves the group silent', { skip }, async () => {
  const { orig, take1, take2, all } = await oldData('Patch');
  assert.equal((await put(orig, { activeId: take2, members: [{ id: orig, muted: true }, { id: take1, muted: true }, { id: take2, muted: false }], ifActiveId: null })).status, 200);
  const was = await rows(all);
  const res = await patch(take1, { muted: false });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), {
    error: 'This clip is a take that is not its group\'s active take: make it the active take to hear it', code: 'take_not_active', takeGroupId: orig,
  });
  assert.deepEqual(await rows(all), was);
  // Anything else on that take is as before.
  assert.equal((await patch(take1, { volume: 0.5, muted: true })).status, 200);
  // The active take: muted, the whole group is silent; heard again.
  assert.equal((await patch(take2, { muted: true })).status, 200);
  assert.deepEqual((await rows(all)).map((r) => r.muted), [true, true, true]);
  assert.equal((await patch(take2, { muted: false })).status, 200);

  // Deleting the active take: no active take, and nothing starts to sound.
  const del = await fetch(`${base}/api/projects/${ids.project}/audio/${take2}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token('owner')}` } });
  assert.equal(del.status, 200, await del.clone().text());
  const left = await rows([orig, take1]);
  assert.deepEqual(left.map((r) => [r.takeGroupId, r.takeActive, r.muted]), [[orig, false, true], [orig, false, true]]);
  assert.equal((await patch(take1, { muted: false })).status, 409, 'still a take that is not active');
  // The group without an active take is written as it is (ifActiveId null), then a member made active.
  let res2 = await put(orig, { activeId: null, members: [{ id: orig, muted: true }, { id: take1, muted: true }], ifActiveId: null });
  assert.equal(res2.status, 200, await res2.clone().text());
  res2 = await put(orig, { activeId: take1, members: [{ id: orig, muted: true }, { id: take1, muted: false }], ifActiveId: null });
  assert.equal(res2.status, 200, await res2.clone().text());
  assert.deepEqual((await rows([orig, take1])).map((r) => [r.takeActive, r.muted]), [[false, true], [true, false]]);
});

test('a group left with one clip is no group: that clip can be heard, and a new group may take it', { skip }, async () => {
  const orig = await clip('Kvar.wav', { muted: true });
  const take = await clip('Kvar (Jämmer).wav', { source: orig });
  assert.equal((await put(orig, { activeId: take, members: [{ id: orig, muted: true }, { id: take, muted: false }], ifActiveId: null })).status, 200);
  await fetch(`${base}/api/projects/${ids.project}/audio/${take}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token('owner')}` } });
  assert.equal((await patch(orig, { muted: false })).status, 200);
  assert.equal((await patch(orig, { muted: true })).status, 200);
  // A new take joins: the lone member is in the body; its `before` releases it (a group of one cannot be written).
  const take2 = await clip('Kvar (Jämmer 2).wav', { source: orig });
  const res = await put(orig, { activeId: take2, members: [{ id: orig, muted: true }, { id: take2, muted: false }], ifActiveId: null });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(((await res.json()) as any).data.before, { activeId: null, members: [], released: [{ id: orig, muted: true }, { id: take2, muted: false }], ifActiveId: take2 });
});

// MARK: - Several groups in one transaction (PUT …/take-groups)

test('a batch writes two groups in one transaction, and its `before` undoes both', { skip }, async () => {
  const a = await oldData('Batch A');
  const b = await oldData('Batch B');
  const start = await rows([...a.all, ...b.all]);
  let res = await putBatch([
    { id: a.orig, activeId: a.take2, members: [{ id: a.orig, muted: true }, { id: a.take1, muted: true }, { id: a.take2, muted: false }], released: [], ifActiveId: null },
    { id: b.orig, activeId: b.take1, members: [{ id: b.orig, muted: true }, { id: b.take1, muted: false }, { id: b.take2, muted: true }], released: [], ifActiveId: null },
  ]);
  assert.equal(res.status, 200, await res.clone().text());
  const data = (await res.json() as any).data;
  assert.deepEqual(data.groups.map((g: any) => [g.group.id, g.group.activeId]), [[a.orig, a.take2], [b.orig, b.take1]]);
  assert.deepEqual(data.before.groups.map((g: any) => [g.id, g.ifActiveId]), [[b.orig, b.take1], [a.orig, a.take2]], 'the opposite order, each with the active take it made');
  assert.deepEqual((await rows([a.take2, b.take1])).map((r) => [r.takeGroupId, r.takeActive, r.muted]), [[a.orig, true, false], [b.orig, true, false]]);
  // The undo: the batch's `before`, as it came.
  res = await putBatch(data.before.groups);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await rows([...a.all, ...b.all]), start, 'both groups back exactly as they were');
});

test('a batch where the SECOND group is stale writes nothing, and the answer names that group', { skip }, async () => {
  const a = await oldData('Stale A');
  const b = await oldData('Stale B');
  // Group B exists with take1 active; the batch thinks take2 is.
  let res = await put(b.orig, { activeId: b.take1, members: [{ id: b.orig, muted: true }, { id: b.take1, muted: false }, { id: b.take2, muted: true }], ifActiveId: null });
  assert.equal(res.status, 200, await res.clone().text());
  const watched = [...a.all, ...b.all];
  const was = await rows(watched);
  res = await putBatch([
    { id: a.orig, activeId: a.take2, members: [{ id: a.orig, muted: true }, { id: a.take1, muted: true }, { id: a.take2, muted: false }], released: [], ifActiveId: null },
    { id: b.orig, activeId: b.orig, members: [{ id: b.orig, muted: false }, { id: b.take1, muted: true }, { id: b.take2, muted: true }], released: [], ifActiveId: b.take2 },
  ]);
  const text = await res.clone().text();
  assert.equal(res.status, 409, text);
  const body = await res.json() as any;
  assert.deepEqual([body.code, body.groupId, body.index, body.activeId], ['stale', b.orig, 1, b.take1], text);
  assert.deepEqual(await rows(watched), was, 'nothing written: the first group\'s write was rolled back too');
  // Other refusals name their group the same way, and write nothing either.
  res = await putBatch([
    { id: a.orig, activeId: a.take2, members: [{ id: a.orig, muted: true }, { id: a.take1, muted: true }, { id: a.take2, muted: false }], released: [], ifActiveId: null },
    { id: b.orig, activeId: b.take1, members: [{ id: b.take1, muted: false }], released: [], ifActiveId: b.take1 },
  ]);
  assert.equal(res.status, 422, await res.clone().text());
  assert.deepEqual([(await res.clone().json() as any).code, (await res.json() as any).groupId], ['group_too_small', b.orig]);
  assert.deepEqual(await rows(watched), was);
  // A group named twice, an empty batch, an unknown field: 400 before anything is read.
  for (const bad of [[{ id: a.orig, activeId: null, members: [] }, { id: a.orig, activeId: null, members: [] }], []]) {
    res = await putBatch(bad);
    assert.equal(res.status, 400, await res.clone().text());
  }
  res = await fetch(`${base}/api/projects/${ids.project}/take-groups`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ groups: [], extra: 1 }),
  });
  assert.equal(res.status, 400, await res.clone().text());
  // A viewer: read_only.
  res = await putBatch([{ id: a.orig, activeId: null, members: [], released: [], ifActiveId: null }], 'viewer');
  assert.equal(res.status, 403, await res.clone().text());
  assert.deepEqual(await rows(watched), was);
});
