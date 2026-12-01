/**
 * sharp (libvips), canvas (libgio) and pdf-parse (pdfjs with @napi-rs/canvas) in ONE process.
 *
 * sharp's libvips and canvas's libgio both define the Objective-C class
 * `GNotificationCenterDelegate`, and the system warns that "one of the duplicates must be
 * removed … mysterious crashes". The local helper loads all three, so this runs real work
 * through each of them, a few hundred times, in parallel and interleaved, and checks every
 * result: thumbnail size and format, image metadata, the extracted palette within a
 * tolerance, and the text read from a PDF. A crash fails the whole suite.
 *
 * No database queries, no network, no provider.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeDir, tempDir } from './helpers/tmp.js';

const dir = tempDir('native-stress');
Object.assign(process.env, {
  NODE_ENV: 'test',
  UPLOADS_DIR: join(dir, 'uploads'),
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
});
if (process.env.DB_DRIVER !== 'pglite') process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/none'; // never queried

const { default: sharp } = await import('sharp');
const { jsPDF } = await import('jspdf');
const { generateImageThumbnail } = await import('../src/services/thumbnails.js');
const { extractPalette } = await import('../src/routes/palette.js');
const { extractPdfText } = await import('../src/services/pdf-text.js');
const { db } = await import('../src/db/index.js');

const ITERATIONS = 300;
const CONCURRENCY = 12;

// Three images with known sizes and colours: the top band one colour (`left`), the rest another.
const IMAGES = [
  { name: 'a.png', width: 1200, height: 800, left: [220, 30, 40] as const, right: [20, 60, 200] as const, split: 0.75 },
  { name: 'b.jpg', width: 640, height: 960, left: [30, 170, 60] as const, right: [245, 220, 40] as const, split: 0.6 },
  { name: 'c.png', width: 300, height: 200, left: [10, 10, 10] as const, right: [240, 240, 240] as const, split: 0.7 },
];
const PDF_TEXTS = ['Flimmer standalone stress page one', 'INT. KITCHEN - NIGHT a second document', 'Tredje dokumentet med svensk text'];

const files: { path: string; bytes: Buffer }[] = [];
const pdfs: Buffer[] = [];

before(async () => {
  for (const img of IMAGES) {
    const topH = Math.round(img.height * img.split);
    const block = (h: number, rgb: readonly number[]) => sharp({
      create: { width: img.width, height: h, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } },
    }).png().toBuffer();
    const composed = sharp({ create: { width: img.width, height: img.height, channels: 3, background: { r: 0, g: 0, b: 0 } } })
      .composite([
        { input: await block(topH, img.left), left: 0, top: 0 },
        { input: await block(img.height - topH, img.right), left: 0, top: topH },
      ]);
    const bytes = img.name.endsWith('.jpg') ? await composed.jpeg({ quality: 95 }).toBuffer() : await composed.png().toBuffer();
    const path = join(dir, img.name);
    writeFileSync(path, bytes);
    files.push({ path, bytes });
  }
  for (const text of PDF_TEXTS) {
    const doc = new jsPDF();
    doc.text(text, 20, 30);
    pdfs.push(Buffer.from(doc.output('arraybuffer')));
  }
});

after(async () => {
  await (db as any).$client.end?.();
  removeDir(dir);
});

const near = (a: readonly number[], b: readonly number[], tolerance: number) =>
  Math.max(...a.map((v, i) => Math.abs(v - b[i]))) <= tolerance;

async function sharpWork(i: number) {
  const n = i % IMAGES.length;
  const img = IMAGES[n];
  const meta = await sharp(files[n].path).metadata();
  assert.equal(meta.width, img.width);
  assert.equal(meta.height, img.height);
  assert.equal(meta.format, img.name.endsWith('.jpg') ? 'jpeg' : 'png');
  const url = await generateImageThumbnail(files[n].path, `stress-${i}`);
  assert.equal(url, `/uploads/thumbs/stress-${i}.webp`);
  const thumb = await sharp(readFileSync(join(dir, 'uploads', 'thumbs', `stress-${i}.webp`))).metadata();
  const expectedWidth = Math.min(400, img.width);
  assert.equal(thumb.format, 'webp');
  assert.equal(thumb.width, expectedWidth);
  assert.equal(thumb.height, Math.round(img.height * expectedWidth / img.width));
  // Raw pixels through sharp too (what world3d does): the top-left pixel is the left colour.
  const { data, info } = await sharp(files[n].path).resize(64, 64, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width * info.height * info.channels, data.length);
  assert.ok(near([data[0], data[1], data[2]], img.left, 6), `sharp raw pixel ${[data[0], data[1], data[2]]} vs ${img.left}`);
}

async function canvasWork(i: number) {
  const n = i % IMAGES.length;
  const img = IMAGES[n];
  // Four seeds (rows 0, 25, 50 and 75 of the 100×100 downscale) find both bands.
  const colors = await extractPalette(files[n].bytes, 4);
  assert.ok(colors && colors.length >= 2, `at least two colours, got ${colors?.length}`);
  const [first, second] = colors!;
  assert.ok(near(first.rgb, img.left, 12), `palette ${first.rgb} vs ${img.left}`);
  assert.ok(near(second.rgb, img.right, 12), `palette ${second.rgb} vs ${img.right}`);
  assert.ok(Math.abs(first.percentage - img.split * 100) <= 4, `share ${first.percentage} vs ${img.split * 100}`);
}

async function pdfWork(i: number) {
  const n = i % PDF_TEXTS.length;
  const text = await extractPdfText(pdfs[n], { pageMarkers: false });
  assert.equal(text.replace(/\s+/g, ' ').trim(), PDF_TEXTS[n]);
}

async function pool(count: number, concurrency: number, job: (i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < count) { const i = next++; await job(i); }
  }));
}

test(`sharp, canvas and pdf-parse interleaved: ${ITERATIONS} rounds, one after the other`, async () => {
  for (let i = 0; i < ITERATIONS; i++) {
    await [sharpWork, canvasWork, pdfWork][i % 3](i);
  }
});

test(`sharp, canvas and pdf-parse in parallel: ${ITERATIONS} rounds of all three, ${CONCURRENCY} at a time`, async () => {
  await pool(ITERATIONS, CONCURRENCY, async (i) => {
    await Promise.all([sharpWork(1000 + i), canvasWork(i), pdfWork(i)]);
  });
});

test('each library alone still answers after the mixed runs', async () => {
  await pool(60, CONCURRENCY, (i) => sharpWork(5000 + i));
  await pool(60, CONCURRENCY, canvasWork);
  await pool(60, CONCURRENCY, pdfWork);
});
