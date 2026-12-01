/**
 * "An own file's address" (lib/own-address.ts), and what follows from it:
 *
 *  - the definition: `/uploads/…` with no host, on loopback at any port, or on a configured
 *    origin; never with user info, never another host;
 *  - every reader of a stored address takes an old absolute one
 *    (`http://localhost:3001/uploads/<uuid>.png`, the forms in a library made by older code)
 *    for the same file as the relative one: the file resolver behind the render, the exports,
 *    the thumbnails, the storyboard PDF and the analysis, the strict check on a client's
 *    reference, and the local media check, also for addresses nested in JSON;
 *  - the server stores no absolute own address: the source is read for a new one;
 *  - `npm run normalize:urls` (services/normalize-urls.ts) on an embedded database with the
 *    real schema: every shape of value, a dry run that writes nothing, one transaction, twice
 *    is once, a provider's address untouched, another host only with `--also-host`, and no
 *    stored value in what it prints.
 *
 * The purge's reference check and the asset lookups are in `asset-trash-db.test.ts` (they need
 * the server's database object). No network: `fetch` fails the test.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/tmp.js';

const root = tempDir('own-address');
const uploads = path.join(root, 'uploads');
fs.mkdirSync(path.join(uploads, 'thumbs'), { recursive: true });
fs.mkdirSync(path.join(uploads, 'generated'), { recursive: true });
Object.assign(process.env, { UPLOADS_DIR: uploads, PUBLIC_URL: 'https://flimmer.example', PORT: '4747', UPLOADS_ORIGINS: 'http://old.example:3001' });
delete process.env.DATA_DIR; delete process.env.API_URL; delete process.env.FLIMMER_MODE;

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const UUID = '5e07f4d1-a844-419f-b1fd-35506d04e461';
fs.writeFileSync(path.join(uploads, `${UUID}.png`), PNG);
fs.writeFileSync(path.join(uploads, 'thumbs', `${UUID}.webp`), PNG);
fs.writeFileSync(path.join(uploads, 'generated', 'film.mp4'), PNG);

const fetched: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any) => { fetched.push(String(input?.url ?? input)); throw new Error('a test tried to fetch'); }) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

const { isLoopbackHost, isOwnOrigin, ownUploadsAddress, relativeOwnAddresses, ownHostPatterns, configuredOrigins, wholeOwnAddress, isUserTextName, structuredOwnAddresses, storedOwnAddresses } = await import('../src/lib/own-address.js');
const { ownMediaFile, mediaCaller, MediaNotFoundError, replaceUploadReachForTests, StoredMediaGate } = await import('../src/lib/own-media.js');
// Whose file it is is the database's (test/own-media-access-db.test.ts); here every path is the caller's.
const undoReach = replaceUploadReachForTests(async () => true);
after(() => undoReach());
const { resolveLocalPath } = await import('../src/services/thumbnails.js');
const { loadMediaBytes } = await import('../src/services/safe-media.js');
const { resolveImageUrl } = await import('../src/services/ai/resolve-url.js');
const { uploadsRelative, referencedFiles } = await import('../src/local/media-check.js');
const { isAllowedMediaUrl } = await import('../src/lib/media-url.js');
const { normalizeUrls, reportLines } = await import('../src/services/normalize-urls.js');
const { openPglite } = await import('../src/db/pglite.js');

/** The forms of one file's address in a library older code wrote, and the relative one. */
const FORMS = (rel: string) => [
  `/uploads/${rel}`, `http://localhost:3001/uploads/${rel}`, `http://localhost:4747/uploads/${rel}`, `http://localhost/uploads/${rel}`,
  `http://127.0.0.1:3001/uploads/${rel}`, `http://[::1]:3001/uploads/${rel}`, `https://flimmer.example/uploads/${rel}`,
  `http://old.example:3001/uploads/${rel}`,
];

test('the definition: no host, loopback on any port, or a configured origin; under /uploads/; no user info', () => {
  const cases: [string, string | null][] = [
    ['/uploads/a.png', '/uploads/a.png'],
    ['/uploads/a.png?v=2#t', '/uploads/a.png?v=2#t'],
    ['http://localhost:3001/uploads/a.png', '/uploads/a.png'],
    ['http://localhost/uploads/a.png', '/uploads/a.png'],
    ['HTTP://LOCALHOST:8080/uploads/a.png?v=2', '/uploads/a.png?v=2'],
    ['http://127.0.0.1:52011/uploads/thumbs/a.webp', '/uploads/thumbs/a.webp'],
    ['http://[::1]:3001/uploads/a.png', '/uploads/a.png'],
    ['https://flimmer.example/uploads/a.png', '/uploads/a.png'],        // PUBLIC_URL
    ['http://old.example:3001/uploads/a.png', '/uploads/a.png'],         // UPLOADS_ORIGINS
    // As written: the path is not folded here; whoever resolves it to a file refuses `..`.
    ['http://localhost:3001/uploads/../etc/passwd', '/uploads/../etc/passwd'],
    ['http://old.example:9999/uploads/a.png', null],                     // another port of a host that is not loopback
    ['http://flimmer.example/uploads/a.png', null],                      // another scheme is another origin
    ['http://localhost:3001/etc/passwd', null],
    ['http://localhost:3001/api/uploads/a.png', null],
    ['http://user@localhost:3001/uploads/a.png', null],
    ['http://user:pw@localhost/uploads/a.png', null],
    ['http://localhost:3001@evil.test/uploads/a.png', null],
    ['http://localhost.evil.test/uploads/a.png', null],
    ['http://127.0.0.2/uploads/a.png', null],
    ['https://v3.fal.media/files/uploads/a.png', null],
    ['https://cdn.example/uploads/a.png', null],
    ['ftp://localhost/uploads/a.png', null], ['file:///uploads/a.png', null], ['//localhost/uploads/a.png', null],
    ['uploads/a.png', null], ['', null], ['data:image/png;base64,AAAA', null],
  ];
  for (const [value, expected] of cases) assert.equal(ownUploadsAddress(value), expected, value);
  assert.equal(ownUploadsAddress(42), null);
  assert.deepEqual(['localhost', 'LOCALHOST', '127.0.0.1', '[::1]', '::1', '127.0.0.2', 'localhost.example', '0.0.0.0'].map(isLoopbackHost),
    [true, true, true, true, true, false, false, false]);
  assert.equal(isOwnOrigin(new URL('http://localhost:1/x')), true);
  assert.equal(isOwnOrigin(new URL('http://a@localhost:1/x')), false);
  assert.deepEqual([...configuredOrigins()].sort(), ['http://old.example:3001', 'https://flimmer.example']);
});

test('every reader takes an old absolute own address for the same file as the relative one, and nothing is fetched', async () => {
  const caller = mediaCaller({ get: () => '192.168.1.20:4747', user: { userId: 'someone' } } as any);
  const origins = caller.origins;
  for (const rel of [`${UUID}.png`, `thumbs/${UUID}.webp`, 'generated/film.mp4']) {
    const file = path.join(fs.realpathSync(uploads), rel);
    for (const form of FORMS(rel)) {
      // The render, the exports and the package, the thumbnails, the storyboard PDF, lip sync's cut.
      assert.equal(fs.realpathSync(resolveLocalPath(form)!), file, `resolveLocalPath ${form}`);
      // A client's reference (references, image to video, upscale, quick actions, lip sync input).
      const own = await ownMediaFile(form, 'ref', caller);
      assert.deepEqual([fs.realpathSync(own.file), own.url], [file, `/uploads/${rel}`], `ownMediaFile ${form}`);
      // The local media check.
      assert.equal(uploadsRelative(form, uploads), rel, `uploadsRelative ${form}`);
      // What may be stored as a version of an asset.
      assert.equal(isAllowedMediaUrl(form, { assetUrl: null, serverOrigins: [...origins] }), true, `isAllowedMediaUrl ${form}`);
    }
  }
  for (const form of FORMS(`${UUID}.png`)) {
    assert.deepEqual((await loadMediaBytes(form, await StoredMediaGate.of(caller, form)))?.data, PNG, `loadMediaBytes ${form}`);            // the storyboard PDF, image to video
    assert.match(await resolveImageUrl(form), /^data:image\/jpeg;base64,/, `resolveImageUrl ${form}`); // analysis, what a provider is sent
  }
  // Still refused, also on loopback: not under /uploads/, traversal, user info.
  // Each the same 404 as a file that is not there (lib/own-media.ts).
  const refused = async (ref: string) => { try { await ownMediaFile(ref, 'ref', caller); return 'accepted'; } catch (err) { assert.ok(err instanceof MediaNotFoundError); return err.status; } };
  for (const ref of ['http://localhost:3001/etc/passwd', `http://localhost:3001/uploads/../uploads/${UUID}.png`, `http://localhost:3001/uploads/%2e%2e/uploads/${UUID}.png`,
    `http://user@localhost:3001/uploads/${UUID}.png`, `https://cdn.example/uploads/${UUID}.png`]) assert.equal(await refused(ref), 404, ref);
  assert.equal(resolveLocalPath('http://localhost:3001/uploads/../../etc/passwd'), null);
  assert.equal(resolveLocalPath('http://localhost:3001/etc/passwd'), null);
  assert.deepEqual(fetched, []);
});

test('own addresses in a text are made relative; everything else stays as it is; twice is once', () => {
  const hosts = ownHostPatterns();
  const cases: [string, string, number][] = [
    ['http://localhost:3001/uploads/a.png', '/uploads/a.png', 1],
    ['http://localhost/uploads/a.png?v=1#x', '/uploads/a.png?v=1#x', 1],
    ['HTTP://LocalHost:3001/uploads/a.png', '/uploads/a.png', 1],
    ['https://127.0.0.1:8443/uploads/thumbs/a.webp', '/uploads/thumbs/a.webp', 1],
    ['http://[::1]:3001/uploads/a.png', '/uploads/a.png', 1],
    ['https://flimmer.example/uploads/a.png', '/uploads/a.png', 1],
    ['http://old.example:3001/uploads/a.png', '/uploads/a.png', 1],
    ['See http://localhost:3001/uploads/a.png and http://localhost:3001/uploads/b.png.', 'See /uploads/a.png and /uploads/b.png.', 2],
    ['{"url":"http://localhost:3001/uploads/a.png","list":["http://localhost:3001/uploads/b.png"]}', '{"url":"/uploads/a.png","list":["/uploads/b.png"]}', 2],
    ['{"url":"http:\\/\\/localhost:3001\\/uploads\\/a.png"}', '{"url":"\\/uploads\\/a.png"}', 1],
    ['<img src="http://localhost:3001/uploads/a.png">', '<img src="/uploads/a.png">', 1],
  ];
  for (const [before, expected, count] of cases) {
    const result = relativeOwnAddresses(before, hosts);
    assert.deepEqual([result.text, result.count], [expected, count], before);
    assert.deepEqual(relativeOwnAddresses(result.text, hosts), { text: expected, count: 0 }, `again: ${before}`);
  }
  for (const untouched of [
    '/uploads/a.png', 'uploads/a.png',
    'https://v3.fal.media/files/uploads/a.png', 'https://cdn.example/uploads/a.png',
    'http://localhost:3001/etc/passwd', 'http://localhost:3001/api/uploads/a.png', 'http://localhost:3001/uploadsx/a.png',
    'http://user@localhost:3001/uploads/a.png', 'http://user:pw@localhost:3001/uploads/a.png',
    'http://localhost.evil.test/uploads/a.png', 'http://notlocalhost/uploads/a.png', 'http://127.0.0.11/uploads/a.png',
    'http://old.example:9999/uploads/a.png', 'http://other.example:3001/uploads/a.png',
    'https://cdn.example/fetch?src=http://localhost:3001/uploads/a.png', 'https://cdn.example/http://localhost:3001/uploads/a.png',
    'ws://localhost:3001/uploads/a.png', 'ftp://localhost/uploads/a.png',
  ]) assert.deepEqual(relativeOwnAddresses(untouched, hosts), { text: untouched, count: 0 }, untouched);
  // A host that is named: with a port it is that port only, without one every port.
  const more = ownHostPatterns(['other.example:3001', 'https://nas.local/']);
  assert.equal(relativeOwnAddresses('http://other.example:3001/uploads/a.png', more).text, '/uploads/a.png');
  assert.equal(relativeOwnAddresses('http://other.example:3002/uploads/a.png', more).count, 0);
  assert.equal(relativeOwnAddresses('http://nas.local:8080/uploads/a.png', more).text, '/uploads/a.png');
  assert.equal(relativeOwnAddresses('http://nas.local.evil.test/uploads/a.png', more).count, 0);
});

// MARK: - The source

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = path.join(dir, entry.name);
    return entry.isDirectory() ? sources(p) : entry.name.endsWith('.ts') ? [p] : [];
  });
}
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
/** An origin put in front of `/uploads/`: `${x}/uploads/…`, `x + '/uploads/…'`, a literal `http://…/uploads/`. */
const ABSOLUTE_OWN = /\$\{[^}]*\}\/uploads\/|\+\s*['"`]\/uploads\/|['"`]https?:\/\/[^'"`\s]*\/uploads\//;

test('structure is rewritten and a user\'s text is not: each side of the line, per field', () => {
  const hosts = ownHostPatterns();
  const A = 'http://localhost:3001/uploads/a.png';
  // Whole values.
  assert.equal(wholeOwnAddress(A, hosts), '/uploads/a.png');
  assert.equal(wholeOwnAddress(`${A}?v=2#t`, hosts), '/uploads/a.png?v=2#t');
  for (const not of ['/uploads/a.png', `See ${A}`, `${A} `, `${A} and more`, 'http://evil.example/uploads/a.png', 'http://user@localhost/uploads/a.png', `https://cdn.example/x?src=${A}`, 'http://localhost:3001/api/x', '']) {
    assert.equal(wholeOwnAddress(not, hosts), null, not);
  }
  // Which names hold a user's text.
  for (const name of ['text', 'content', 'note', 'notes', 'prompt', 'negativePrompt', 'negative_prompt', 'revised_prompt', 'description', 'visual_description', 'title', 'label',
    'name', 'original_name', 'caption', 'comment', 'message', 'dialogue', 'quoted_text', 'extracted_text', 'general_notes', 'parking_notes', 'change_summary',
    'prompt_fragment', 'location_address', 'arguments', 'error', 'pros', 'cons']) assert.equal(isUserTextName(name), true, name);
  for (const name of ['url', 'thumbnailUrl', 'thumbnail_url', 'avatar_url', 'result_url', 'result_thumbnail', 'thumbnail', 'src', 'sourceImageUrl', 'referenceImageUrls',
    'versions', 'layers', 'link', 'storage_path', 'data', 'nodes', 'metadata', 'value', 'settings', 'image_url', 'poster']) assert.equal(isUserTextName(name), false, name);

  const tally = { rewritten: 0, left: 0 };
  const sent = {
    url: A, thumbnailUrl: `${A}?v=2`, versions: [{ url: A }, [A]],                                    // structure: whole values, at any depth
    text: `Titta på ${A}`, prompt: A, description: A, note: { text: A }, comments: [A],                 // a user's text: never, not even a whole value
    caption: `före ${A} efter`,
    poster: `Affisch: ${A}`,                                                                             // structure field, but a longer text: left
    settings: JSON.stringify({ mask: A, label: A, list: [A] }),                                          // serialized JSON: walked field by field
    broken: `{"url":"${A}"`,                                                                             // not JSON after all: left
    other: 'http://evil.example/uploads/a.png', n: 1, flag: true, nothing: null,
  };
  const stored = structuredOwnAddresses(sent, hosts, tally);
  assert.deepEqual(stored, {
    url: '/uploads/a.png', thumbnailUrl: '/uploads/a.png?v=2', versions: [{ url: '/uploads/a.png' }, ['/uploads/a.png']],
    text: `Titta på ${A}`, prompt: A, description: A, note: { text: A }, comments: [A],
    caption: `före ${A} efter`,
    poster: `Affisch: ${A}`,
    settings: JSON.stringify({ mask: '/uploads/a.png', label: A, list: ['/uploads/a.png'] }),
    broken: `{"url":"${A}"`,
    other: 'http://evil.example/uploads/a.png', n: 1, flag: true, nothing: null,
  });
  assert.deepEqual(tally, { rewritten: 6, left: 9 });
  // Twice is once, the same object comes back, and the input was not changed in place.
  assert.equal(structuredOwnAddresses(stored, hosts), stored);
  assert.equal(sent.url, A);
  // The write paths' name for the same rule; a top-level string is a whole value or nothing.
  assert.deepEqual(storedOwnAddresses(sent, hosts), stored);
  assert.equal(storedOwnAddresses(A, hosts), '/uploads/a.png');
  assert.equal(storedOwnAddresses(`See ${A}`, hosts), `See ${A}`);
});

test('the server stores no absolute address of its own files: no origin is put in front of /uploads/ anywhere in src', () => {
  const files = sources(SRC);
  assert.ok(files.length > 100, 'the guard reads the source');
  const found: string[] = [];
  for (const file of files) {
    const name = path.relative(SRC, file);
    const body = code(fs.readFileSync(file, 'utf8'));
    body.split('\n').forEach((line, i) => {
      if (ABSOLUTE_OWN.test(line)) found.push(`${name}:${i + 1}: ${line.trim().slice(0, 120)}`);
      if (/\bSERVER_URL\b/.test(line)) found.push(`${name}:${i + 1}: SERVER_URL is gone; an own file is stored as /uploads/…`);
    });
  }
  assert.deepEqual(found, [], 'an own file is stored as its path only (lib/own-address.ts); a provider is sent bytes, never an address');
  // The guard sees what it is for.
  for (const bad of ['return `${SERVER_URL}/uploads/generated/${name}`;', "const url = origin + '/uploads/' + name;", "url: 'http://localhost:3001/uploads/x.png',", 'const u = `${process.env.PUBLIC_URL}/uploads/x`;']) {
    assert.ok(ABSOLUTE_OWN.test(code(bad)), bad);
  }
  for (const good of ['return `/uploads/generated/${name}`;', "if (!rel.startsWith('uploads/')) return null;", 'const p = `/uploads/thumbs/${outFilename}`;']) {
    assert.ok(!ABSOLUTE_OWN.test(code(good)), good);
  }
  // And what the two writers return is relative.
  const download = fs.readFileSync(path.join(SRC, 'services/file-download.ts'), 'utf8');
  assert.equal([...download.matchAll(/localUrl ?[:=] *`\/uploads\/generated\/\$\{filename\}`/g)].length, 2);
});

// MARK: - The media check and the normalising script, on the embedded database

interface Lib { dir: string; client: Awaited<ReturnType<typeof openPglite>>['client']; user: string; workspace: string; project: string }
async function library(): Promise<Lib> {
  const dir = tempDir('own-address-db');
  const { client } = await openPglite({ dir: path.join(dir, 'pgdata') });
  const [user, workspace, project] = [randomUUID(), randomUUID(), randomUUID()];
  await client.query(`insert into users (id, email, password_hash, name) values ($1, 'person@private.test', 'x', 'A Person')`, [user]);
  await client.query(`insert into workspaces (id, name, slug, owner_id) values ($1, 'W', 'w', $2)`, [workspace, user]);
  await client.query(`insert into projects (id, workspace_id, name, created_by_id, thumbnail_url) values ($1, $2, 'P', $3, $4)`,
    [project, workspace, user, `http://localhost:3001/uploads/thumbs/${UUID}.webp`]);
  return { dir, client, user, workspace, project };
}
const OLD = 'http://localhost:3001';
const CDN = 'https://v3.fal.media/files/uploads/kept.png';
const ELSEWHERE = 'http://192.168.1.20:3001/uploads/elsewhere.png';

/** One row of every shape an address is stored in. Returns what to read back. */
async function seed(lib: Lib) {
  const { client } = lib;
  const ids = { asset: randomUUID(), cdnAsset: randomUUID(), story: randomUUID(), scene: randomUUID(), shot: randomUUID(), gen: randomUUID(), snap: randomUUID(), comment: randomUUID() };
  // A plain column, and JSON with a nested list.
  await client.query(
    `insert into assets (id, workspace_id, project_id, type, url, thumbnail_url, filename, mime_type, file_size, created_by_id, metadata)
     values ($1, $2, $3, 'image', $4, $5, 'a.png', 'image/png', 1, $6, $7::jsonb)`,
    [ids.asset, lib.workspace, lib.project, `${OLD}/uploads/${UUID}.png`, `${OLD}/uploads/thumbs/${UUID}.webp`, lib.user,
      JSON.stringify({ sourceImageUrl: `${OLD}/uploads/src.png`, referenceImageUrls: [`${OLD}/uploads/r1.png`, CDN, '/uploads/r2.png'], prompt: 'a secret prompt', n: 3, nothing: null })]);
  // A provider's address in a plain column, and an own address on a host nobody named.
  await client.query(
    `insert into assets (id, workspace_id, project_id, type, url, thumbnail_url, filename, mime_type, file_size, created_by_id, metadata)
     values ($1, $2, $3, 'image', $4, $5, 'b.png', 'image/png', 1, $6, '{}'::jsonb)`,
    [ids.cdnAsset, lib.workspace, lib.project, CDN, ELSEWHERE, lib.user]);
  await client.query(`insert into stories (id, project_id, name) values ($1, $2, 'S')`, [ids.story, lib.project]);
  await client.query(`insert into scenes (id, story_id, name) values ($1, $2, 'Sc')`, [ids.scene, ids.story]);
  await client.query(`insert into shots (id, scene_id, name, thumbnail_url) values ($1, $2, '1A', $3)`, [ids.shot, ids.scene, `http://127.0.0.1:3001/uploads/thumbs/shot.webp?v=2`]);
  await client.query(`insert into canvas_objects (id, project_id, type, data) values ('node-1', $1, 'image', $2::jsonb)`,
    [lib.project, JSON.stringify({ url: `${OLD}/uploads/${UUID}.png`, thumbnailUrl: `${OLD}/uploads/thumbs/${UUID}.webp`,
      versions: [{ url: `${OLD}/uploads/v1.png` }, { url: '/uploads/v2.png', layers: [[`${OLD}/uploads/deep.png`]] }], label: 'http://localhost:3001 is where it ran',
      // A user's text: a sticky note that quotes an address, and a prompt that is nothing but one.
      text: `Se ${OLD}/uploads/note.png`, prompt: `${OLD}/uploads/whole-prompt.png`,
      // Serialized JSON in a field of the structure: walked field by field (its own `note` is a user's text).
      settings: JSON.stringify({ mask: `${OLD}/uploads/mask.png`, note: `${OLD}/uploads/n.png` }) })]);
  // A column of a user's text whose whole value is an address: it is still the user's text.
  await client.query(`update projects set description = $2 where id = $1`, [lib.project, `${OLD}/uploads/desc.png`]);
  await client.query(`insert into generation_log (id, workspace_id, user_id, provider, model, prompt, metadata) values ($1, $2, $3, 'fal', 'm', 'p', $4::jsonb)`,
    [ids.gen, lib.workspace, lib.user, JSON.stringify({ sourceImageUrl: `${OLD}/uploads/src.png`, resultUrl: CDN })]);
  await client.query(`insert into project_snapshots (id, project_id, name, data, created_by_id) values ($1, $2, 'snap', $3::jsonb, $4)`,
    [ids.snap, lib.project, JSON.stringify({ canvas: { nodes: [{ data: { url: `${OLD}/uploads/${UUID}.png` } }] }, shots: [{ thumbnailUrl: `http://[::1]:3001/uploads/thumbs/shot.webp` }] }), lib.user]);
  // An address inside a longer text.
  await client.query(`insert into comments (id, target_type, target_id, user_id, content) values ($1, 'asset', $2, $3, $4)`,
    [ids.comment, ids.asset, lib.user, `Compare with ${OLD}/uploads/${UUID}.png (and ${CDN}), please.`]);
  return ids;
}
async function snapshot(lib: Lib) {
  const q = async (sql: string) => (await lib.client.query<{ v: string }>(sql)).rows.map((r) => r.v);
  return {
    assets: await q(`select url || ' ' || coalesce(thumbnail_url, '') as v from assets order by filename`),
    metadata: (await q(`select metadata::text as v from assets order by filename`)).map((v) => JSON.parse(v)),
    project: await q(`select thumbnail_url as v from projects`),
    shots: await q(`select thumbnail_url as v from shots`),
    canvas: await q(`select data::text as v from canvas_objects`),
    gen: await q(`select metadata::text as v from generation_log`),
    snap: await q(`select data::text as v from project_snapshots`),
    comments: await q(`select content as v from comments`),
    descriptions: await q(`select description as v from projects where description is not null`),
    people: await q(`select email || ' ' || name as v from users`),
  };
}

test('the local media check finds the file behind an old absolute address, also nested in JSON', async () => {
  const lib = await library();
  try {
    await seed(lib);
    const files = await referencedFiles(lib.client as any, uploads);
    for (const rel of [`${UUID}.png`, `thumbs/${UUID}.webp`, 'thumbs/shot.webp', 'v1.png', 'v2.png', 'deep.png']) assert.ok(files.has(rel), rel);
    assert.ok(!files.has('kept.png') && !files.has('elsewhere.png'), 'another server\'s files are not this one\'s');
  } finally { await lib.client.close().catch(() => {}); }
});

test('normalize:urls: a dry run counts and writes nothing; --apply rewrites every shape in one go; again changes nothing', async () => {
  const lib = await library();
  try {
    await seed(lib);
    const before = await snapshot(lib);

    const dry = await normalizeUrls(lib.client as any, {});
    assert.equal(dry.applied, false);
    assert.deepEqual(await snapshot(lib), before, 'a dry run writes nothing');
    assert.deepEqual(dry.columns, [
      { table: 'assets', column: 'metadata', rows: 1, addresses: 2 },
      { table: 'assets', column: 'thumbnail_url', rows: 1, addresses: 1 },
      { table: 'assets', column: 'url', rows: 1, addresses: 1 },
      { table: 'canvas_objects', column: 'data', rows: 1, addresses: 5 },
      { table: 'generation_log', column: 'metadata', rows: 1, addresses: 1 },
      { table: 'project_snapshots', column: 'data', rows: 1, addresses: 2 },
      { table: 'projects', column: 'thumbnail_url', rows: 1, addresses: 1 },
      { table: 'shots', column: 'thumbnail_url', rows: 1, addresses: 1 },
    ]);
    assert.deepEqual([dry.rows, dry.addresses], [6, 14]);
    // What a user wrote is left as written, and counted separately, as information.
    assert.deepEqual(dry.leftAsWritten, [
      { table: 'canvas_objects', column: 'data', addresses: 3 },
      { table: 'comments', column: 'content', addresses: 1 },
      { table: 'projects', column: 'description', addresses: 1 },
    ]);
    assert.equal(dry.left, 5);
    assert.deepEqual(dry.otherHosts, [{ host: '192.168.1.20:3001', addresses: 1 }]);

    const applied = await normalizeUrls(lib.client as any, { apply: true });
    assert.deepEqual([applied.applied, applied.columns, applied.rows, applied.addresses], [true, dry.columns, dry.rows, dry.addresses]);
    const now = await snapshot(lib);
    assert.deepEqual(now.assets, [`/uploads/${UUID}.png /uploads/thumbs/${UUID}.webp`, `${CDN} ${ELSEWHERE}`], 'a provider\'s address and an unnamed host are not changed');
    assert.deepEqual(now.metadata, [{ sourceImageUrl: '/uploads/src.png', referenceImageUrls: ['/uploads/r1.png', CDN, '/uploads/r2.png'], prompt: 'a secret prompt', n: 3, nothing: null }, {}]);
    assert.deepEqual(now.project, [`/uploads/thumbs/${UUID}.webp`]);
    assert.deepEqual(now.shots, ['/uploads/thumbs/shot.webp?v=2']);
    assert.deepEqual(JSON.parse(now.canvas[0]), { url: `/uploads/${UUID}.png`, thumbnailUrl: `/uploads/thumbs/${UUID}.webp`,
      versions: [{ url: '/uploads/v1.png' }, { url: '/uploads/v2.png', layers: [['/uploads/deep.png']] }], label: 'http://localhost:3001 is where it ran',
      text: `Se ${OLD}/uploads/note.png`, prompt: `${OLD}/uploads/whole-prompt.png`,
      settings: JSON.stringify({ mask: '/uploads/mask.png', note: `${OLD}/uploads/n.png` }) });
    assert.deepEqual(JSON.parse(now.gen[0]), { sourceImageUrl: '/uploads/src.png', resultUrl: CDN });
    assert.deepEqual(JSON.parse(now.snap[0]), { canvas: { nodes: [{ data: { url: `/uploads/${UUID}.png` } }] }, shots: [{ thumbnailUrl: '/uploads/thumbs/shot.webp' }] });
    // The user's own text is exactly as they wrote it: the comment, the description.
    assert.deepEqual(now.comments, before.comments);
    assert.deepEqual(now.comments, [`Compare with ${OLD}/uploads/${UUID}.png (and ${CDN}), please.`]);
    assert.deepEqual(now.descriptions, [`${OLD}/uploads/desc.png`]);
    assert.deepEqual([applied.left, applied.leftAsWritten], [dry.left, dry.leftAsWritten]);
    assert.deepEqual(now.people, before.people);

    // Idempotent.
    const again = await normalizeUrls(lib.client as any, { apply: true });
    assert.deepEqual([again.columns, again.rows, again.addresses, again.left], [[], 0, 0, 5]);
    assert.deepEqual(await snapshot(lib), now);

    // An own address on an unexpected host: only when it is named.
    const named = await normalizeUrls(lib.client as any, { apply: true, alsoHosts: ['192.168.1.20:3001'] });
    assert.deepEqual(named.columns, [{ table: 'assets', column: 'thumbnail_url', rows: 1, addresses: 1 }]);
    assert.equal((await snapshot(lib)).assets[1], `${CDN} /uploads/elsewhere.png`);

    // What it prints: counts and host names, never a stored value.
    const printed = [...reportLines(dry), ...reportLines(applied), ...reportLines(named)].join('\n');
    for (const secret of [UUID, 'a secret prompt', 'note.png', 'whole-prompt', 'desc.png', 'person@private.test', 'A Person', 'elsewhere.png', 'kept.png', '/uploads/']) {
      if (secret === '/uploads/') { assert.ok(!/\/uploads\/[A-Za-z0-9]/.test(printed), 'no path is printed'); continue; }
      assert.ok(!printed.includes(secret), `the report does not print ${secret}`);
    }
    assert.match(printed, /Would rewrite 14 address\(es\) in 6 row\(s\)\. Nothing was written: run again with --apply\./);
    assert.match(printed, /Rewrote 14 address\(es\) in 6 row\(s\)\./);
    assert.match(printed, /Left as written: 5 /);
    assert.match(printed, /  comments\.content: 1\n/);
    assert.match(printed, /192\.168\.1\.20:3001: 1/);
    assert.deepEqual(fetched, []);
  } finally { await lib.client.close().catch(() => {}); }
});

test('normalize:urls is one transaction: a failure on the way leaves every row as it was', async () => {
  const lib = await library();
  try {
    await seed(lib);
    const before = await snapshot(lib);
    let updates = 0;
    const failing = { query: async (sql: string, params?: unknown[]) => {
      if (/^update /.test(sql) && ++updates === 3) throw new Error('the connection went away');
      return lib.client.query(sql, params as any[]);
    } };
    await assert.rejects(normalizeUrls(failing as any, { apply: true }), /the connection went away/);
    assert.ok(updates >= 3);
    assert.deepEqual(await snapshot(lib), before);
  } finally { await lib.client.close().catch(() => {}); }
});
