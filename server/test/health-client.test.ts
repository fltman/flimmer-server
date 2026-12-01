/**
 * `GET /health/client`: the caller's address as the limits count it (senderOf,
 * lib/attempt-limit.ts), the check docs/SERVER-SETUP.md gives for TRUST_PROXY:
 *  - without TRUST_PROXY the connection's address, and an X-Forwarded-For header is not believed;
 *  - with TRUST_PROXY=loopback and the proxy on this machine, the client's address from the
 *    header (the last one in it the proxy did not make up), never the proxy's;
 *  - with TRUST_PROXY naming another address, a request from here is not from the proxy and its
 *    header is not believed;
 *  - the real server mounts it: test/health-ready.test.ts, "the server mounts …".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { healthClient } from '../src/lib/readiness.js';
import { applyTrustProxy } from '../src/lib/trust-proxy.js';

async function serve(trustProxy?: string) {
  const app = express();
  applyTrustProxy(app, trustProxy === undefined ? {} : { TRUST_PROXY: trustProxy });
  app.get('/health/client', healthClient());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = async (forwardedFor?: string) => {
    const res = await fetch(`${base}/health/client`, { headers: forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {} });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return ((await res.json()) as { address: string }).address;
  };
  return { ask, close: () => { server.closeAllConnections(); server.close(); } };
}

test('without TRUST_PROXY: the connection\'s address, and X-Forwarded-For is not believed', async () => {
  const s = await serve();
  try {
    assert.equal(await s.ask(), '127.0.0.1');
    assert.equal(await s.ask('203.0.113.9'), '127.0.0.1');
  } finally { s.close(); }
});

test('TRUST_PROXY=loopback behind a proxy on this machine: the client\'s address, not the proxy\'s', async () => {
  const s = await serve('loopback');
  try {
    assert.equal(await s.ask('203.0.113.9'), '203.0.113.9');
    // A client that sends its own header to the proxy: the proxy adds the real address last, and that one counts.
    assert.equal(await s.ask('198.51.100.1, 203.0.113.9'), '203.0.113.9');
    assert.equal(await s.ask(), '127.0.0.1', 'no header: the connection, which is the proxy itself');
  } finally { s.close(); }
});

test('TRUST_PROXY naming another address: a request from here is not the proxy\'s, its header is not believed', async () => {
  const s = await serve('172.29.89.10');
  try {
    assert.equal(await s.ask('203.0.113.9'), '127.0.0.1');
  } finally { s.close(); }
});
