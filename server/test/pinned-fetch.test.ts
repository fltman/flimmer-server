/**
 * The addresses the server calls that it did not choose (lib/outbound-address.ts): a custom
 * model's endpoint, and the address a provider answers with for a result. The rule under test
 * is that THE ADDRESS THAT WAS CHECKED IS THE ADDRESS THAT IS CALLED (lib/pinned-fetch.ts):
 *
 *  - a name that resolves to a public address when checked and to 127.0.0.1 afterwards (DNS
 *    rebinding) never reaches the listener on 127.0.0.1;
 *  - the other end still sees the NAME: `Host`, the TLS server name, and a certificate that
 *    must be valid for it;
 *  - a provider's result follows at most three redirects, every hop checked like the first,
 *    and a hop to this machine, a private network or the metadata address is refused without
 *    a connection.
 *
 * NO NETWORK, and that is asserted, not assumed (test/helpers/no-network.ts): a lookup that
 * was not injected, or a socket to anything but 127.0.0.1, fails the test on the spot. The
 * "public" addresses are numbers that are never connected to: the socket for one is opened to
 * a listener on 127.0.0.1 instead (`dial`), and the socket for ANY OTHER address goes to the
 * `forbidden` listener, which counts. Zero there means nothing got past the check.
 *
 * The certificates are made for these tests when they run (test/helpers/test-tls.ts: an
 * authority and `models.example`, kept in memory only); they protect nothing.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { listDir, tempDir } from './helpers/tmp.js';
import { testTls } from './helpers/test-tls.js';
import { forbidNetwork } from './helpers/no-network.js';

const network = forbidNetwork();
const root = tempDir('pinned-fetch');
Object.assign(process.env, { UPLOADS_DIR: path.join(root, 'uploads') });
delete process.env.DATA_DIR; delete process.env.FLIMMER_MODE; delete process.env.CUSTOM_MODEL_ALLOW_PRIVATE;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any) => { throw new Error(`a test used fetch for ${String(input?.url ?? input)}`); }) as typeof fetch;

const { replaceLookupForTests, EndpointNotAllowedError, isPrivateAddress } = await import('../src/lib/outbound-address.js');
const { pinnedFetch, replacePinnedFetchForTests } = await import('../src/lib/pinned-fetch.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { downloadToLocal, ResultNotStoredError, UPLOADS_DIR } = await import('../src/services/file-download.js');
const { downloadImageTo } = await import('../src/lib/save-image.js');
const { CustomProvider } = await import('../src/services/ai/custom-provider.js');

const TLS = testTls();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const SECRET = 'SECRET-FROM-THE-FORBIDDEN-LISTENER';

// MARK: - The listeners (all on 127.0.0.1)

type Seen = { host: string | undefined; path: string; method: string; authorization: string | undefined; servername?: string | false };
const listen = (server: http.Server | https.Server) => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const close = (server: http.Server | https.Server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });

/** What must never be reached: connections are counted, not only requests. */
let forbiddenConnections = 0;
const forbidden = http.createServer((_req, res) => { res.end(SECRET); });
forbidden.on('connection', () => { forbiddenConnections += 1; });
const forbiddenPort = await listen(forbidden);

/** Stands in for public hosts over http: a model endpoint and a CDN with redirects. */
const publicSeen: Seen[] = [];
let customAnswer: unknown = { data: [{ b64_json: PNG.toString('base64') }] };
/** `/hop/<n>/<last>`: n more redirects, then to `last` (decoded); `/file`: the bytes. */
const publicServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  publicSeen.push({ host: req.headers.host, path: url.pathname, method: req.method ?? '', authorization: req.headers.authorization });
  req.resume();
  req.on('end', () => {
    const hop = /^\/hop\/(\d+)\/(.+)$/.exec(url.pathname);
    if (hop) {
      const left = Number(hop[1]);
      const last = decodeURIComponent(hop[2]);
      // Every second hop names the other public host, so the chain crosses origins.
      const other = req.headers.host?.startsWith('cdn.example') ? 'mirror.example' : 'cdn.example';
      const location = left > 0 ? `http://${other}:${publicPort}/hop/${left - 1}/${hop[2]}` : last;
      res.writeHead(302, { Location: location }); res.end('a redirect body that is never read');
      return;
    }
    if (url.pathname === '/file') { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(PNG); return; }
    if (url.pathname === '/v1/images/generations') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(customAnswer)); return; }
    if (url.pathname === '/moved/images/generations') { res.writeHead(307, { Location: `http://cdn.example:${publicPort}/v1/images/generations` }); res.end(); return; }
    res.writeHead(404); res.end();
  });
});
const publicPort = await listen(publicServer);

/** A model server on the operator's own machine: reachable only with the switch. */
const localSeen: Seen[] = [];
const localModel = http.createServer((req, res) => {
  localSeen.push({ host: req.headers.host, path: req.url ?? '', method: req.method ?? '', authorization: req.headers.authorization });
  req.resume();
  req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] })); });
});
const localPort = await listen(localModel);

/** Stands in for a public host over https, with the certificate of `models.example`. */
const tlsSeen: Seen[] = [];
const tlsServer = https.createServer({ key: TLS.key, cert: TLS.cert }, (req, res) => {
  tlsSeen.push({ host: req.headers.host, path: req.url ?? '', method: req.method ?? '', authorization: req.headers.authorization, servername: (req.socket as any).servername });
  res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('over tls');
});
const tlsPort = await listen(tlsServer);

// MARK: - The injected lookup and dial

const PUBLIC = new Set(['93.184.216.34', '93.184.216.35', '2606:2800:220:1:248:1893:25c8:1946']);
/** What each name answers, one entry per lookup; the last entry repeats. */
const NAMES: Record<string, string[][]> = {
  'cdn.example': [['93.184.216.34']],
  'mirror.example': [['93.184.216.35']],
  'models.example': [['93.184.216.34']],
  'wrong.example': [['93.184.216.34']],
  'six.example': [['2606:2800:220:1:248:1893:25c8:1946', '93.184.216.34']],
  'internal.example': [['192.168.1.5']],
  'metadata.example': [['169.254.169.254']],
  'mixed.example': [['93.184.216.34', '10.0.0.7']],
  // Public when it is checked, this machine ever after: DNS rebinding.
  'rebind.example': [['93.184.216.34'], ['127.0.0.1']],
};
const lookups: string[] = [];
/** How many times each name has been asked for, over the whole file (never reset). */
const asked = new Map<string, number>();
const restoreLookup = replaceLookupForTests(async (host) => {
  lookups.push(host);
  const answers = NAMES[host];
  if (!answers) throw new Error(`ENOTFOUND ${host}`);
  const nth = asked.get(host) ?? 0;
  asked.set(host, nth + 1);
  return answers[Math.min(nth, answers.length - 1)].map((address) => ({ address }));
});
const dialed: string[] = [];
const restoreSeams = replacePinnedFetchForTests({
  ca: TLS.ca,
  dial: (address, port) => {
    dialed.push(`${address}:${port}`);
    // The first IPv6 "public" address is not listening: the next checked address is tried.
    if (address.includes(':') && PUBLIC.has(address)) return { address: '127.0.0.1', port: deadPort };
    // A public number, whatever the port in the address: the stand-ins, never `forbidden`.
    if (PUBLIC.has(address)) return { address: '127.0.0.1', port: port === 443 ? tlsPort : publicPort };
    if (address === '127.0.0.1' && port === localPort) return { address, port };
    return { address: '127.0.0.1', port: forbiddenPort };
  },
});
const restoreWait = replacePollWaitForTests(async () => {});

/** A port nothing listens on: taken and released. */
const deadServer = http.createServer();
const deadPort = await listen(deadServer);
await close(deadServer);

after(async () => {
  restoreLookup(); restoreSeams(); restoreWait(); network.restore(); globalThis.fetch = realFetch;
  await Promise.all([close(forbidden), close(publicServer), close(localModel), close(tlsServer)]);
});

const reset = () => { publicSeen.length = 0; localSeen.length = 0; tlsSeen.length = 0; lookups.length = 0; dialed.length = 0; forbiddenConnections = 0; customAnswer = { data: [{ b64_json: PNG.toString('base64') }] }; };
const stored = (name: string) => path.join(UPLOADS_DIR, name);
const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; } catch (err) {
    assert.ok(err instanceof EndpointNotAllowedError, `a typed refusal, not ${err}`);
    assert.equal(err.code, 'endpoint_not_allowed');
    return err.reason;
  }
  return 'allowed';
};
const params = { prompt: 'a lighthouse', model: 'custom/x', numImages: 1, width: 64, height: 64 } as any;
const auth = (baseUrl: string) => ({ apiKey: 'not-a-key-0123456789', endpoint: { baseUrl, modelId: 'some-model' } }) as any;

// MARK: - Item 1: a custom model's endpoint

test('a name that is public when checked and 127.0.0.1 afterwards never reaches the listener on 127.0.0.1', async () => {
  reset();
  // The public stand-in is reached only through `dial` for the public number; a socket for
  // any other number (127.0.0.1 after the rebinding, say) would land on `forbidden`.
  const provider = new CustomProvider();
  const address = `http://rebind.example:${publicPort}/v1`;

  // First call: ONE lookup (public). The old code looked the name up for the check and `fetch`
  // looked it up again; that second answer (127.0.0.1) is what rebinding rides on.
  const first = await provider.generateImage(params, auth(address));
  assert.equal(first.images.length, 1);
  assert.deepEqual(lookups, ['rebind.example'], 'the name was looked up once for the whole call');
  assert.deepEqual(dialed, [`93.184.216.34:${publicPort}`], 'the socket went to the address that was checked');
  assert.equal(publicSeen.length, 1);
  assert.equal(publicSeen[0].host, `rebind.example:${publicPort}`, 'the Host header is the name');
  assert.equal(publicSeen[0].authorization, 'Bearer not-a-key-0123456789');

  // Second call: the name now answers 127.0.0.1. Refused at the check; no socket at all.
  await assert.rejects(provider.generateImage(params, auth(address)), (err: any) => err instanceof EndpointNotAllowedError && err.reason === 'private_address');
  assert.deepEqual(lookups, ['rebind.example', 'rebind.example']);
  assert.equal(dialed.length, 1, 'nothing was dialed for the second call');
  assert.equal(publicSeen.length, 1);
  assert.equal(forbiddenConnections, 0, 'the listener on 127.0.0.1 was never connected to');
  network.assertUntouched();
});

test('a custom endpoint: every resolved address is checked, redirects are not followed, and an address in the answer is held to the same rule', async () => {
  reset();
  const provider = new CustomProvider();
  for (const [address, reason] of [
    [`http://mixed.example:${forbiddenPort}/v1`, 'private_address'],       // one public answer and one private
    [`http://internal.example:${forbiddenPort}/v1`, 'private_address'],
    [`http://metadata.example/v1`, 'private_address'],
    [`http://127.0.0.1:${forbiddenPort}/v1`, 'private_address'],
    [`http://[::ffff:127.0.0.1]:${forbiddenPort}/v1`, 'private_address'],
    [`http://[64:ff9b::7f00:1]:${forbiddenPort}/v1`, 'private_address'],
    [`http://localhost:${forbiddenPort}/v1`, 'private_address'],
    [`http://nowhere.example/v1`, 'unresolvable'],
    [`http://cdn.example:${publicPort}/moved`, 'redirect'],                // 307 to an allowed place: still not followed
  ] as const) {
    assert.equal(await refusal(provider.generateImage(params, auth(address))), reason, address);
  }
  assert.equal(publicSeen.filter((s) => s.path === '/v1/images/generations').length, 0, 'the redirect was not followed');

  // The endpoint is fine, and answers with where the picture is.
  for (const where of [`http://127.0.0.1:${forbiddenPort}/x.png`, `http://internal.example:${forbiddenPort}/x.png`, 'http://169.254.169.254/latest/meta-data/x.png',
    `http://metadata.example:${forbiddenPort}/x.png`, `http://cdn.example:${publicPort}/hop/0/${encodeURIComponent(`http://127.0.0.1:${forbiddenPort}/x.png`)}`]) {
    customAnswer = { data: [{ url: where }] };
    assert.notEqual(await refusal(provider.generateImage(params, auth(`http://cdn.example:${publicPort}/v1`))), 'allowed', where);
  }
  customAnswer = { data: [{ url: `http://mirror.example:${publicPort}/file` }] };
  const ok = await provider.generateImage(params, auth(`http://cdn.example:${publicPort}/v1`));
  assert.equal(ok.images[0].url, `data:image/png;base64,${PNG.toString('base64')}`);
  assert.equal(forbiddenConnections, 0);
  network.assertUntouched();
});

test('the other end sees the name: Host, the TLS server name, and a certificate that must be valid for it', async () => {
  reset();
  const res = await pinnedFetch('https://models.example/v1/models', { allowPrivate: false });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'over tls');
  assert.deepEqual(dialed, ['93.184.216.34:443'], 'opened to the checked address, by number');
  assert.equal(tlsSeen.length, 1);
  assert.equal(tlsSeen[0].host, 'models.example', 'the Host header is the name, not the number');
  assert.equal(tlsSeen[0].servername, 'models.example', 'the TLS server name (SNI) is the name');

  // The same listener (the certificate of models.example) under another name: refused before
  // any request is sent.
  await assert.rejects(pinnedFetch('https://wrong.example/v1/models', { allowPrivate: false }), (err: any) => {
    assert.equal(err.code, 'ERR_TLS_CERT_ALTNAME_INVALID', String(err));
    return true;
  });
  // By number: the certificate does not name the number either.
  await assert.rejects(pinnedFetch('https://93.184.216.34/v1/models', { allowPrivate: false }), (err: any) => err.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
  // A certificate from an authority that is not trusted (the machine's own store, without the test's).
  const undo = replacePinnedFetchForTests({ ca: undefined });
  try {
    await assert.rejects(pinnedFetch('https://models.example/v1/models', { allowPrivate: false }), (err: any) => {
      assert.match(String(err.code), /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT/, String(err));
      return true;
    });
  } finally { undo(); }
  assert.equal(tlsSeen.length, 1, 'no request was sent over a connection whose certificate was refused');
  assert.equal(forbiddenConnections, 0);
  network.assertUntouched();
});

test('a name with several addresses: all are checked, and the next is tried when one does not answer', async () => {
  reset();
  const res = await pinnedFetch(`http://six.example:${publicPort}/file`, { allowPrivate: false });
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
  assert.deepEqual(dialed, [`2606:2800:220:1:248:1893:25c8:1946:${publicPort}`, `93.184.216.34:${publicPort}`]);
  assert.deepEqual(lookups, ['six.example'], 'one lookup for both tries');
  network.assertUntouched();
});

test('the operator\'s switch opens a custom endpoint on this machine, pinned all the same, and nothing else', async () => {
  reset();
  const provider = new CustomProvider();
  const here = `http://127.0.0.1:${localPort}/v1`;
  assert.equal(await refusal(provider.generateImage(params, auth(here))), 'private_address');
  assert.equal(localSeen.length, 0);
  process.env.CUSTOM_MODEL_ALLOW_PRIVATE = 'true';
  try {
    const made = await provider.generateImage(params, auth(here));
    assert.equal(made.images.length, 1);
    assert.equal(localSeen.length, 1);
    assert.equal(localSeen[0].host, `127.0.0.1:${localPort}`);
    // Still http(s) only, no credentials, no redirects.
    assert.equal(await refusal(provider.generateImage(params, auth('file:///etc/passwd'))), 'not_http');
    assert.equal(await refusal(provider.generateImage(params, auth(`http://user:pw@127.0.0.1:${localPort}/v1`))), 'credentials');
    assert.equal(await refusal(provider.generateImage(params, auth(`http://cdn.example:${publicPort}/moved`))), 'redirect');
    // And it does not open the download of a provider's result.
    await assert.rejects(downloadToLocal(`http://127.0.0.1:${forbiddenPort}/secret.png`, 'switch-result.png'), (err: any) => err instanceof ResultNotStoredError);
    assert.ok(!fs.existsSync(stored('switch-result.png')));
  } finally { delete process.env.CUSTOM_MODEL_ALLOW_PRIVATE; }
  assert.equal(forbiddenConnections, 0);
  network.assertUntouched();
});

// MARK: - Item 2: the download of a provider's result

const chain = (redirects: number, last: string) => `http://cdn.example:${publicPort}/hop/${redirects - 1}/${encodeURIComponent(last)}`;
const file = () => `http://mirror.example:${publicPort}/file`;

test('a result follows up to three redirects, each hop checked and pinned, and no more', async () => {
  reset();
  const direct = await downloadToLocal(file(), 'direct.png');
  assert.equal(direct.fileSize, PNG.length);

  for (const redirects of [1, 2, 3]) {
    reset();
    // A result is downloaded without a key (a download WITH one follows no redirect at all:
    // lib/provider-hosts.ts, test/provider-hosts.test.ts).
    const got = await downloadToLocal(chain(redirects, file()), `chain-${redirects}.png`);
    assert.equal(got.fileSize, PNG.length, `${redirects} redirects`);
    assert.deepEqual(fs.readFileSync(stored(`chain-${redirects}.png`)), PNG);
    assert.equal(publicSeen.length, redirects + 1);
    assert.equal(dialed.length, redirects + 1, 'every hop was resolved and dialed by its checked number');
    for (const hop of publicSeen) assert.equal(hop.authorization, undefined, hop.path);

    // The pinned fetch itself, given a header: it goes to the host it was meant for, and to
    // no other origin the chain leads to.
    reset();
    const res = await pinnedFetch(chain(redirects, file()), { headers: { Authorization: 'Bearer not-a-key-for-the-first-host' }, allowPrivate: false, redirects: 3, subject: 'result' });
    await res.arrayBuffer();
    assert.equal(publicSeen[0].authorization, 'Bearer not-a-key-for-the-first-host');
    for (const hop of publicSeen.filter((s) => !s.host?.startsWith('cdn.example'))) assert.equal(hop.authorization, undefined, hop.path);
  }

  // Four: refused at the limit, once (a refusal is not tried again), and nothing is stored.
  reset();
  await assert.rejects(downloadToLocal(chain(4, file()), 'chain-4.png'), (err: any) => {
    assert.ok(err instanceof ResultNotStoredError);
    assert.match(err.message, /redirected too many times/);
    return true;
  });
  assert.equal(publicSeen.length, 4, 'the first address and three redirects, then no further');
  assert.equal(publicSeen.filter((s) => s.path === '/file').length, 0);
  assert.ok(!fs.existsSync(stored('chain-4.png')));
  for (const name of ['direct.png', 'chain-1.png', 'chain-2.png', 'chain-3.png']) fs.unlinkSync(stored(name));
  assert.equal(forbiddenConnections, 0);
  network.assertUntouched();
});

test('a result is never fetched from this machine, a private network or the metadata address, at the first address or after a redirect', async () => {
  const targets = [
    `http://127.0.0.1:${forbiddenPort}/secret.png`,
    `http://localhost:${forbiddenPort}/secret.png`,
    `http://[::1]:${forbiddenPort}/secret.png`,
    `http://[::ffff:7f00:1]:${forbiddenPort}/secret.png`,
    `http://10.0.0.5:${forbiddenPort}/secret.png`,
    `http://172.16.9.9:${forbiddenPort}/secret.png`,
    `http://192.168.1.5:${forbiddenPort}/secret.png`,
    `http://100.64.0.9:${forbiddenPort}/secret.png`,
    'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
    `http://[fe80::1]:${forbiddenPort}/secret.png`,
    `http://[fd00::5]:${forbiddenPort}/secret.png`,
    `http://0.0.0.0:${forbiddenPort}/secret.png`,
    `http://internal.example:${forbiddenPort}/secret.png`,
    `http://metadata.example/latest/meta-data/`,
    `http://mixed.example:${forbiddenPort}/secret.png`,
    `http://rebind.example:${forbiddenPort}/secret.png`,       // already rebound to 127.0.0.1 by the first test
  ];
  for (const target of targets) {
    for (const [how, address] of [['first', target], ['after one redirect', chain(1, target)], ['after three redirects', chain(3, target)]] as const) {
      reset();
      await assert.rejects(downloadToLocal(address, 'never.png'), (err: any) => {
        assert.ok(err instanceof ResultNotStoredError, `${how}: ${target}: ${err}`);
        assert.equal(err.code, 'result_not_stored');
        assert.match(err.message, /own machine or a private network/, `${how}: ${target}`);
        assert.doesNotMatch(err.message, /127\.0\.0\.1|169\.254|secret|CUSTOM_MODEL_ALLOW_PRIVATE/, 'the address is in no message, and no switch is offered');
        return true;
      });
      assert.equal(forbiddenConnections, 0, `${how}: ${target}: nothing was connected to`);
      assert.ok(dialed.every((d) => d.startsWith('93.184.216.3')), `${how}: ${target}: only checked public numbers were dialed (${dialed.join(', ')})`);
      assert.ok(!fs.existsSync(stored('never.png')), 'nothing was stored');
      if (how !== 'first') assert.equal(publicSeen.length, how === 'after one redirect' ? 1 : 3, 'the chain was walked once, not three times');
    }
  }
  // Not http(s) at all, and credentials in the address.
  for (const address of ['file:///etc/passwd', 'ftp://cdn.example/x.png', chain(1, 'file:///etc/passwd'), `http://user:pw@cdn.example:${publicPort}/file`]) {
    reset();
    await assert.rejects(downloadToLocal(address, 'never.png'), (err: any) => err instanceof ResultNotStoredError, address);
    assert.ok(!fs.existsSync(stored('never.png')));
  }
  // The picture download of the upscale goes the same way.
  reset();
  assert.equal(await downloadImageTo(chain(2, `http://127.0.0.1:${forbiddenPort}/secret.png`), root, 'upscale', 'refused'), null);
  assert.equal(await downloadImageTo(`http://internal.example:${forbiddenPort}/secret.png`, root, 'upscale', 'refused'), null);
  const saved = await downloadImageTo(chain(3, file()), root, 'upscale', 'kept');
  assert.equal(saved?.fileName, 'upscale-kept.png');
  assert.deepEqual(listDir(root).filter((name) => name.startsWith('upscale-')), ['upscale-kept.png']);
  assert.equal(forbiddenConnections, 0);
  network.assertUntouched();
});

test('what counts as this machine or a private network, in every way an address can be written', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '198.18.0.1', '192.0.0.8', '::1', '::', '0:0:0:0:0:0:0:1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%en0', 'febf::1', 'fec0::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '::ffff:169.254.169.254', '0:0:0:0:0:ffff:c0a8:0101', '::127.0.0.1', '64:ff9b::a00:1', '64:ff9b::169.254.169.254', '2002:7f00:1::1', '2002:c0a8:101::',
    'not-an-address', '']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '169.253.1.1', '100.63.0.1', '100.128.0.1', '198.17.0.1', '198.20.0.1',
    '2606:4700::1111', '2606:2800:220:1:248:1893:25c8:1946', '::ffff:5db8:d822', '64:ff9b::5db8:d822', '2002:5db8:d822::1', 'fbff::1']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('a redirect from https down to http is refused, at the first hop or a later one, and nothing is fetched from there', async () => {
  reset();
  const asked: string[] = [];
  const hops: Record<string, string> = {
    'https://cdn.example/a': 'http://cdn.example/a',                 // the same host, in the clear
    'https://cdn.example/b': 'http://mirror.example/b',              // another host, in the clear
    'https://cdn.example/c': 'https://mirror.example/c2',            // https to https: followed…
    'https://mirror.example/c2': 'http://mirror.example/c3',         // …and the next hop down is refused
    'http://cdn.example/d': 'https://cdn.example/d2',                // up to https: followed
  };
  const undoTransport = replacePinnedFetchForTests({
    transport: async (url) => {
      asked.push(url.href);
      const to = hops[url.href];
      return to ? new Response(null, { status: 302, headers: { Location: to } }) : new Response(new Uint8Array(PNG), { status: 200 });
    },
  });
  try {
    for (const [first, requests] of [['https://cdn.example/a', 1], ['https://cdn.example/b', 1], ['https://cdn.example/c', 2]] as const) {
      asked.length = 0;
      await assert.rejects(pinnedFetch(first, { allowPrivate: false, redirects: 3, subject: 'result' }), (err: any) => {
        assert.ok(err instanceof EndpointNotAllowedError, first);
        assert.equal(err.reason, 'https_to_http');
        return true;
      });
      assert.equal(asked.length, requests, `${first}: nothing was asked for over http`);
      assert.ok(asked.every((a) => a.startsWith('https://')));
    }
    // The download says so in the job's error, and tries once (a refusal is not a failure to try again).
    asked.length = 0;
    await assert.rejects(downloadToLocal('https://cdn.example/a', 'downgrade.png'), (err: any) => err instanceof ResultNotStoredError && /plain http/.test(err.message));
    assert.deepEqual(asked, ['https://cdn.example/a']);
    assert.ok(!fs.existsSync(stored('downgrade.png')));
    // Up to https is still followed.
    asked.length = 0;
    const res = await pinnedFetch('http://cdn.example/d', { allowPrivate: false, redirects: 3, subject: 'result' });
    assert.equal(res.status, 200);
    assert.deepEqual(asked, ['http://cdn.example/d', 'https://cdn.example/d2']);
  } finally {
    undoTransport();
  }
  assert.equal(forbiddenConnections, 0);
  network.assertUntouched();
});
