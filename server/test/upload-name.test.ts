/**
 * Uploaded file names are read as UTF-8 (`lib/upload-name.ts`): "röst.wav" used to be stored
 * as "rÃ¶st.wav". Through a real multer, as each kind of client sends the name; the audio
 * upload route itself is in `export-db.test.ts`.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import express from 'express';
import multer from 'multer';
import { uploadName, utf8Names } from '../src/lib/upload-name.js';

const NFC = 'röst.wav';
const NFD = 'röst.wav';

test('a UTF-8 name read as Latin-1 is put right; NFC and NFD both become NFC', () => {
  const asBusboyReadsIt = (name: string) => Buffer.from(name, 'utf8').toString('latin1');
  assert.equal(asBusboyReadsIt(NFC), 'rÃ¶st.wav');
  assert.equal(uploadName(asBusboyReadsIt(NFC)), NFC);
  assert.equal(uploadName(asBusboyReadsIt(NFD)), NFC);
  assert.equal(uploadName(asBusboyReadsIt('Repliken (Jämmer) – tagning 2 🎬.wav')), 'Repliken (Jämmer) – tagning 2 🎬.wav');
  assert.equal(uploadName(asBusboyReadsIt('日本語.png')), '日本語.png');
});

test('a name that is already right is left alone (but composed)', () => {
  assert.equal(uploadName('plain.wav'), 'plain.wav');
  assert.equal(uploadName(NFC), NFC);          // from filename*: its Latin-1 bytes are not UTF-8
  assert.equal(uploadName(NFD), NFC);
  assert.equal(uploadName('Åsa – ö.png'), 'Åsa – ö.png');
  assert.equal(uploadName('café ü.mp4'), 'café ü.mp4');
  assert.equal(uploadName(''), '');
});

test('every multer in the server reads names as UTF-8', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.name.endsWith('.ts') || path.endsWith('lib/upload-name.ts')) continue;
      const source = readFileSync(path, 'utf8');
      for (const m of source.matchAll(/\bmulter\(/g)) {
        if (!source.startsWith('multer(utf8Names(', m.index)) offenders.push(`${path.split('/src/')[1]}: ${source.slice(m.index, m.index! + 40)}`);
      }
      // busboy used directly would need the same care.
      if (/from 'busboy'|require\('busboy'\)/.test(source)) offenders.push(`${path.split('/src/')[1]}: busboy`);
    }
  };
  walk(new URL('../src', import.meta.url).pathname);
  assert.deepEqual(offenders, []);
});

// MARK: - Through multer, as clients send it

let server: http.Server | undefined;
let base = '';
const seen: { filterSaw: string; storageSaw: string } = { filterSaw: '', storageSaw: '' };

before(async () => {
  const app = express();
  const upload = multer(utf8Names({
    storage: multer.memoryStorage(),
    fileFilter: (_req, file, cb) => { seen.filterSaw = file.originalname; cb(null, true); },
  }));
  const bare = multer(utf8Names({ storage: multer.memoryStorage() }));
  const disk = multer(utf8Names({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, '/dev'),
      filename: (_req, file, cb) => { seen.storageSaw = file.originalname; cb(null, 'null'); },
    }),
  }));
  app.post('/upload', upload.single('file'), (req, res) => { res.json({ name: req.file!.originalname }); });
  app.post('/bare', bare.array('files'), (req, res) => { res.json({ names: (req.files as Express.Multer.File[]).map((f) => f.originalname) }); });
  app.post('/disk', disk.single('file'), (req, res) => { res.json({ name: req.file!.originalname }); });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server?.closeAllConnections(); server?.close(); });

/** A multipart body with the Content-Disposition written by hand. */
async function raw(path: string, disposition: string): Promise<any> {
  const boundary = 'x-flimmer-test';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; ${disposition}\r\nContent-Type: audio/wav\r\n\r\n`, 'utf8'),
    Buffer.from('RIFF'), Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body });
  assert.equal(res.status, 200);
  return res.json();
}

test('multer: "röst.wav" as browsers, Node and curl send it (raw UTF-8), NFC and NFD', async () => {
  for (const name of [NFC, NFD]) {
    const form = new FormData();
    form.append('file', new Blob(['RIFF'], { type: 'audio/wav' }), name);
    const res = await fetch(base + '/upload', { method: 'POST', body: form });
    assert.equal((await res.json() as any).name, NFC);
    assert.equal(seen.filterSaw, NFC, 'the route\'s own fileFilter sees the right name');
    assert.equal((await raw('/upload', `filename="${name}"`)).name, NFC);
  }
});

test('multer: the native app\'s form (ASCII filename plus RFC 5987 filename*) stays right', async () => {
  assert.equal((await raw('/upload', `filename="r_st.wav"; filename*=UTF-8''r%C3%B6st.wav`)).name, NFC);
  assert.equal((await raw('/upload', `filename="ro_st.wav"; filename*=UTF-8''ro%CC%88st.wav`)).name, NFC);
  assert.equal((await raw('/upload', 'filename="plain.wav"')).name, 'plain.wav');
});

test('multer: without a fileFilter of its own, several files, and the disk storage\'s filename()', async () => {
  const form = new FormData();
  form.append('files', new Blob(['a']), NFD);
  form.append('files', new Blob(['b']), 'Åke.png');
  const res = await fetch(base + '/bare', { method: 'POST', body: form });
  assert.deepEqual((await res.json() as any).names, [NFC, 'Åke.png']);
  assert.equal((await raw('/disk', `filename="${NFD}"`)).name, NFC);
  assert.equal(seen.storageSaw, NFC, 'the storage names the file from the right name');
});
