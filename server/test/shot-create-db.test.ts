/**
 * `POST /api/scenes/:sceneId/shots` writes the shot and its default clip together, all or nothing
 * (a durability test found that a crash between the two statements twice left a shot
 * without its clip). A failure of the clip's insert, made here with a trigger, leaves no shot.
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
// Routers create upload folders in the working directory: keep them out of the checkout.
process.chdir(tempDir('shot-create'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, sql } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), workspace: randomUUID(), project: randomUUID(), story: randomUUID(), scene: randomUUID() };
const token = generateAccessToken({ userId: ids.owner, email: `owner-${run}@shot-create.test` });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: `owner-${run}@shot-create.test`, passwordHash: 'x', name: 'Owner' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Shots', slug: `shots-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Hamnen', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Ett', sortOrder: 0 });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Kajen', sortOrder: 0 });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', projectRoutes);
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

const post = (body: unknown) => fetch(`${base}/api/scenes/${ids.scene}/shots`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
});

async function shotsNamed(name: string) {
  const rows = await db.select().from(S.shots).where(eq(S.shots.sceneId, ids.scene));
  const named = rows.filter((r) => r.name === name);
  const clips = [];
  for (const shot of named) clips.push(...await db.select().from(S.clips).where(eq(S.clips.shotId, shot.id)));
  return { shots: named, clips };
}

test('a new shot comes with its one default clip', { skip }, async () => {
  const res = await post({ name: 'Båten' });
  assert.equal(res.status, 201, await res.clone().text());
  const { data } = await res.json() as { data: { id: string; clips: { id: string; shotId: string }[] } };
  assert.equal(data.clips.length, 1);
  assert.equal(data.clips[0].shotId, data.id);
  const stored = await shotsNamed('Båten');
  assert.deepEqual([stored.shots.length, stored.clips.map((c) => c.id)], [1, [data.clips[0].id]]);
});

test('when the default clip cannot be written, no shot is left without it (one transaction)', { skip }, async () => {
  await db.execute(sql.raw(`
    create or replace function shot_create_test_fail() returns trigger language plpgsql as $$
    begin
      if exists (select 1 from shots where id = new.shot_id and name = 'Utan klipp') then raise exception 'made-up failure of the clip'; end if;
      return new;
    end $$`));
  await db.execute(sql.raw('create trigger shot_create_test_fail before insert on clips for each row execute function shot_create_test_fail()'));
  const quiet = console.error;
  try {
    console.error = () => {}; // the route logs the made-up failure
    const res = await post({ name: 'Utan klipp' });
    console.error = quiet;
    assert.equal(res.status, 500, await res.clone().text());
    assert.deepEqual(await shotsNamed('Utan klipp'), { shots: [], clips: [] }, 'neither the shot nor a clip');
  } finally {
    console.error = quiet;
    await db.execute(sql.raw('drop trigger shot_create_test_fail on clips'));
    await db.execute(sql.raw('drop function shot_create_test_fail()'));
  }
  // The same request without the failure: the shot and its clip.
  assert.equal((await post({ name: 'Utan klipp' })).status, 201);
  const after = await shotsNamed('Utan klipp');
  assert.deepEqual([after.shots.length, after.clips.length], [1, 1]);
});
