import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, readdir } from 'fs/promises';
import { join } from 'path';
import sharp from 'sharp';
import { saveImageBuffer } from '../src/lib/save-image.js';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

test('saveImageBuffer stores PNG/JPEG by content and reports size', async () => {
  const dir = tempDir('save-image');
  try {
    const png = await sharp({ create: { width: 64, height: 32, channels: 3, background: '#f00' } }).png().toBuffer();
    const saved = await saveImageBuffer(png, dir, 'comfyui', 'abc');
    assert.ok(saved);
    assert.equal(saved.fileName, 'comfyui-abc.png');
    assert.equal(saved.mimeType, 'image/png');
    assert.equal(saved.width, 64);
    assert.equal(saved.height, 32);
    assert.deepEqual(await readFile(saved.filePath), png);

    // JPEG data is stored as .jpg whatever name ComfyUI gave it.
    const jpg = await sharp(png).jpeg().toBuffer();
    assert.equal((await saveImageBuffer(jpg, dir, 'comfyui', 'def'))?.fileName, 'comfyui-def.jpg');

    // Not an image: nothing is written.
    assert.equal(await saveImageBuffer(Buffer.from('<svg/>'), dir, 'comfyui', 'x'), null);
    assert.deepEqual((listDir(dir)).sort(), ['comfyui-abc.png', 'comfyui-def.jpg']);
  } finally {
    removeDir(dir);
  }
});
