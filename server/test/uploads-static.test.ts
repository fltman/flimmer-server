/**
 * `/uploads` never serves a path with a dot segment: the purge's log in `uploads/.purge-log/`
 * (file paths and asset ids) stays private, while ordinary media is served. And it never
 * follows a symbolic link out of the uploads folder, or into a dot folder of it. No database.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { uploadsStatic } from '../src/lib/uploads-static.js';
import { removeDir, tempDir } from './helpers/tmp.js';

const top = tempDir('uploads-static');
const dir = path.join(top, 'uploads');
const outside = path.join(top, 'outside');
fs.mkdirSync(dir);
fs.mkdirSync(path.join(outside, 'deep'), { recursive: true });
fs.writeFileSync(path.join(outside, 'secret.png'), 'SECRET');
fs.writeFileSync(path.join(outside, 'deep', 'secret.png'), 'SECRET');
fs.mkdirSync(path.join(dir, 'user'));
fs.mkdirSync(path.join(dir, '.purge-log'));
fs.writeFileSync(path.join(dir, 'user', 'a.png'), 'png');
fs.writeFileSync(path.join(dir, '.purge-log', 'purge-x.jsonl'), '{"event":"file-deleted"}\n');
fs.writeFileSync(path.join(dir, 'user', '.hidden'), 'x');

const app = express();
app.use('/uploads', ...uploadsStatic(dir));   // as index.ts
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.close(); removeDir(top); });

test('media is served private, with nosniff and no CORS headers; the purge log and other dot paths are not', async () => {
  const ok = await fetch(`${base}/uploads/user/a.png`);
  assert.equal(ok.status, 200);
  // The files need a session, so no web page may read them and no shared cache keeps them.
  assert.equal(ok.headers.get('access-control-allow-origin'), null);
  assert.equal(ok.headers.get('cross-origin-resource-policy'), null);
  assert.equal(ok.headers.get('cache-control'), 'private, no-cache');
  assert.ok(ok.headers.get('etag'), 'the ETag stays: a client asks again with it');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(`${base}/uploads/.purge-log/purge-x.jsonl`)).status, 404);
  assert.equal((await fetch(`${base}/uploads/.purge-log/`)).status, 404);
  assert.equal((await fetch(`${base}/uploads/user/.hidden`)).status, 404);
});

test('a symbolic link is followed only when it stays inside uploads, and never into a dot folder', async () => {
  const link = (target: string, ...at: string[]) => fs.symlinkSync(target, path.join(dir, ...at));
  fs.mkdirSync(path.join(dir, 'generated'));
  fs.writeFileSync(path.join(dir, 'generated', 'b.png'), 'png');
  link(path.join(outside, 'secret.png'), 'user', 'file-out.png');             // a file outside
  link('../../outside/secret.png', 'user', 'file-out-relative.png');          // the same, written relatively
  link(outside, 'dir-out');                                                   // a folder outside
  link(outside, 'user', 'dir-out');                                           // … further down
  link(path.join(dir, 'user', 'chain-2.png'), 'user', 'chain-1.png');         // a chain: inside, inside, outside
  link(path.join(dir, 'user', 'chain-3.png'), 'user', 'chain-2.png');
  link(path.join(outside, 'secret.png'), 'user', 'chain-3.png');
  link(path.join(dir, 'generated'), 'user', 'via-dir');                       // a folder chain that ends outside
  link(path.join(dir, 'dir-out'), 'generated', 'onward');
  link(path.join(dir, '.purge-log', 'purge-x.jsonl'), 'user', 'log.jsonl');   // inside, but into a dot folder
  link(path.join(dir, '.purge-log'), 'user', 'logs');
  link(path.join(top, 'nowhere.png'), 'user', 'dangling.png');                // points at nothing
  link(path.join(dir, 'user', 'a.png'), 'user', 'inner.png');                 // stays inside: served
  link(path.join(dir, 'generated'), 'inner-dir');

  const get = async (p: string) => { const res = await fetch(`${base}/uploads/${p}`); return { status: res.status, body: await res.text() }; };
  for (const p of [
    'user/file-out.png', 'user/file-out-relative.png',
    'dir-out/secret.png', 'dir-out/deep/secret.png', 'user/dir-out/secret.png', 'dir-out/', 'dir-out',
    'user/chain-1.png', 'user/chain-2.png', 'user/chain-3.png',
    'user/via-dir/onward/secret.png', 'generated/onward/deep/secret.png',
    'user/log.jsonl', 'user/logs/purge-x.jsonl',
    'user/dangling.png',
    'user/%66ile-out.png', 'dir-out/%73ecret.png', 'user/../dir-out/secret.png', 'user/%2e%2e/dir-out/secret.png',
  ]) {
    const got = await get(p);
    assert.equal(got.status, 404, p);
    assert.doesNotMatch(got.body, /SECRET|file-deleted/, p);
  }
  // What stays inside is served as before, through a link or not.
  for (const p of ['user/a.png', 'user/inner.png', 'generated/b.png', 'inner-dir/b.png', 'user/via-dir/b.png']) {
    const got = await get(p);
    assert.equal(got.status, 200, p);
    assert.equal(got.body, 'png', p);
  }
  assert.equal((await get('user/missing.png')).status, 404);
});

test('an uploads folder that is itself reached through a link still serves its files', async () => {
  const alias = path.join(top, 'uploads-alias');
  fs.symlinkSync(dir, alias);
  const other = express();
  other.use('/uploads', ...uploadsStatic(alias));
  const listener = other.listen(0, '127.0.0.1');
  await new Promise((r) => listener.once('listening', r));
  try {
    const at = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    assert.equal((await fetch(`${at}/uploads/user/a.png`)).status, 200);
    assert.equal((await fetch(`${at}/uploads/user/file-out.png`)).status, 404);
  } finally { listener.close(); }
});

test('a missing file, a folder and a dot path are one answer: 404 text/plain "Not found"', async () => {
  const fingerprint = async (p: string) => {
    const res = await fetch(`${base}/uploads/${p}`);
    const headers = [...res.headers.entries()].filter(([k]) => k !== 'date').map(([k, v]) => `${k}: ${v}`).sort();
    return [res.status, ...headers, await res.text()].join('\n');
  };
  const missing = await fingerprint('user/missing.png');
  assert.match(missing, /^404\n/);
  assert.match(missing, /\nNot found$/);
  for (const p of ['user', 'user/', '.purge-log/purge-x.jsonl', 'user/.hidden']) assert.equal(await fingerprint(p), missing, p);
});
