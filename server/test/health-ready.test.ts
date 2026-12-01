/**
 * `GET /health` IS THE PROCESS, `GET /health/ready` THE DATABASE, and `/health/client` the caller:
 *
 *  - /health answers as before and asks the database nothing;
 *  - /health/ready runs `select 1`: 200 {"db":"ok"}, or 503 `db_unavailable` with
 *    {"db":"unavailable"} when the database fails or does not answer in time, without its words;
 *  - the real server mounts both (started as a child process on its embedded database).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { healthReady, databaseAnswers } from '../src/lib/readiness.js';
import { healthBody } from '../src/lib/server-info.js';
import { killAtExit, tempDir } from './helpers/tmp.js';

const SERVER = path.resolve(import.meta.dirname, '..');

async function serve(query: () => Promise<unknown>, timeoutMs = 200) {
  const app = express();
  app.get('/health', (_req, res) => { res.json(healthBody()); });
  app.get('/health/ready', healthReady(query, timeoutMs));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => { server.closeAllConnections(); server.close(); } };
}

test('/health/ready says {"db":"ok"} when select 1 answers', async () => {
  let asked = 0;
  const s = await serve(async () => { asked += 1; });
  try {
    const res = await fetch(`${s.base}/health/ready`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { db: 'ok' });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(asked, 1);
    // /health asks nothing of the database.
    assert.equal((await fetch(`${s.base}/health`)).status, 200);
    assert.equal(asked, 1);
  } finally { s.close(); }
});

test('/health/ready is 503 db_unavailable when the database fails or does not answer in time, without its words', async () => {
  const failing = await serve(async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:5432 password=made-up'); });
  const hanging = await serve(() => new Promise(() => {}), 100);
  try {
    for (const s of [failing, hanging]) {
      const res = await fetch(`${s.base}/health/ready`);
      assert.equal(res.status, 503);
      const body = await res.json() as any;
      assert.deepEqual({ code: body.code, db: body.db }, { code: 'db_unavailable', db: 'unavailable' });
      assert.ok(!JSON.stringify(body).includes('ECONNREFUSED') && !JSON.stringify(body).includes('made-up'));
    }
  } finally { failing.close(); hanging.close(); }
  assert.equal(await databaseAnswers(async () => { throw new Error('x'); }), false);
});

const freePort = () => new Promise<number>((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); });
});

test('the server mounts /health (unchanged), /health/ready and /health/client', { timeout: 180_000 }, async () => {
  const port = await freePort();
  const child = killAtExit(spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', FLIMMER_NO_DOTENV: '1',
      NODE_ENV: 'test', DB_DRIVER: 'pglite', JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64), SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64),
      PORT: String(port), HOST: '127.0.0.1', UPLOADS_DIR: tempDir('health-ready-uploads'), TRUST_PROXY: 'loopback',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  try {
    await new Promise<void>((resolve, reject) => {
      let out = '';
      const onData = (d: Buffer) => { out += d; if (/running on http/.test(out)) resolve(); };
      child.stdout!.on('data', onData);
      child.stderr!.on('data', onData);
      child.once('exit', (code) => reject(new Error(`the server exited (${code}):\n${out.slice(-2000)}`)));
    });
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.deepEqual(Object.keys(await health.json() as object).sort(), Object.keys(healthBody()).sort());
    const ready = await fetch(`http://127.0.0.1:${port}/health/ready`);
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { db: 'ok' });
    // Behind a proxy on this machine (TRUST_PROXY=loopback) the client's address, never the proxy's.
    const client = await fetch(`http://127.0.0.1:${port}/health/client`, { headers: { 'X-Forwarded-For': '203.0.113.9' } });
    assert.deepEqual(await client.json(), { address: '203.0.113.9' });
  } finally {
    child.kill('SIGKILL');
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r(null) : child.once('exit', r)));
  }
});
