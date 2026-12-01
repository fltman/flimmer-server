/**
 * What an uploaded 3D model file really is, read from its content.
 *
 * `POST /api/world3d/upload` used to go by the file name alone: anything called `.glb` was
 * stored and listed as a model. The extension still decides the format, but the content has
 * to agree with it before the file is kept:
 *
 * - `.glb`: the binary glTF container. 12-byte header (magic `glTF`, version 2, total
 *   length), then a first chunk of type `JSON` that lies inside the file and holds a JSON
 *   object with `asset.version` 2.x. A declared length beyond the file is a truncated upload.
 * - `.gltf`: JSON text with `asset.version` 2.x.
 * - Both must be self-contained: the upload is one file, stored under a generated name, so a
 *   buffer or image with a relative or remote `uri` can never be found again and the model
 *   would show nothing (or lose its textures). Only `data:` URIs pass.
 * - `.ply` starts with `ply`, `.usdz` is a zip archive (`PK\x03\x04`).
 * - `.obj` and `.splat` have no signature; they are stored as they come.
 *
 * Nothing here makes a file safe to *interpret*; that is the reader's job. It keeps a file
 * that is not a model out of the model library, and `/uploads` serves what is kept with a
 * model content type and `nosniff` (lib/uploads-static.ts).
 */
import fs from 'fs';

import type { ErrorCode } from './http-errors.js';
/** A `.gltf` is JSON read whole into memory; a bigger model belongs in a `.glb`. */
export const GLTF_JSON_MAX_BYTES = 64 * 1024 * 1024;

export type ModelRefusal = { code: ErrorCode; message: string };

const refuse = (code: ErrorCode, message: string): ModelRefusal => ({ code, message });

function gltfJsonProblem(text: string, what: string): ModelRefusal | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return refuse('model_not_gltf', `${what} is not glTF: it does not hold JSON.`);
  }
  const asset = (json as { asset?: { version?: unknown } } | null)?.asset;
  if (typeof json !== 'object' || json === null || Array.isArray(json) || typeof asset?.version !== 'string') {
    return refuse('model_not_gltf', `${what} is not glTF: it has no asset.version.`);
  }
  if (!/^2\.\d+$/.test(asset.version)) {
    return refuse('model_version', `${what} is glTF ${asset.version}; only glTF 2.0 is supported.`);
  }
  const external = externalUris(json);
  if (external.length) {
    const names = external.slice(0, 3).map((u) => (u.length > 60 ? `${u.slice(0, 57)}…` : u)).join(', ');
    return refuse('gltf_external_files',
      `The model refers to separate files (${names}${external.length > 3 ? ', …' : ''}), which are not uploaded with it. `
      + 'Export the model as GLB, or as glTF with embedded data.');
  }
  return null;
}

/** The relative or remote files a glTF JSON document points to (buffers and images). */
export function externalUris(json: unknown): string[] {
  const out: string[] = [];
  for (const key of ['buffers', 'images'] as const) {
    const items = (json as Record<string, unknown> | null)?.[key];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const uri = (item as { uri?: unknown } | null)?.uri;
      if (typeof uri === 'string' && !/^data:/i.test(uri) && !out.includes(uri)) out.push(uri);
    }
  }
  return out;
}

async function readHead(file: string, bytes: number): Promise<Buffer> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readRange(file: string, start: number, length: number): Promise<Buffer> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Null when the file at `file` is what its extension (`.glb`, `.gltf`, …, lower case) says,
 * otherwise why not. `size` is the file's size in bytes.
 */
export async function modelFileProblem(file: string, ext: string, size: number): Promise<ModelRefusal | null> {
  switch (ext) {
    case '.glb': {
      const head = await readHead(file, 20);
      if (head.length < 12 || head.toString('latin1', 0, 4) !== 'glTF') {
        return refuse('model_not_glb', 'The file is not a GLB model: it does not start with the glTF header.');
      }
      const version = head.readUInt32LE(4);
      if (version !== 2) return refuse('model_version', `The file is glTF ${version}; only glTF 2.0 is supported.`);
      const declared = head.readUInt32LE(8);
      if (declared > size) {
        return refuse('model_truncated', `The GLB is cut short: its header says ${declared} bytes, the file has ${size}.`);
      }
      if (head.length < 20 || declared < 20) return refuse('model_truncated', 'The GLB is cut short: it has no JSON chunk.');
      const chunkLength = head.readUInt32LE(12);
      if (head.toString('latin1', 16, 20) !== 'JSON') {
        return refuse('model_not_glb', 'The file is not a GLB model: its first chunk is not JSON.');
      }
      if (chunkLength === 0 || 20 + chunkLength > declared) {
        return refuse('model_truncated', 'The GLB is cut short: its JSON chunk runs past the end of the file.');
      }
      if (chunkLength > GLTF_JSON_MAX_BYTES) {
        return refuse('model_too_large', 'The GLB\'s JSON chunk is larger than 64 MB.');
      }
      const chunk = await readRange(file, 20, chunkLength);
      if (chunk.length !== chunkLength) return refuse('model_truncated', 'The GLB is cut short.');
      return gltfJsonProblem(chunk.toString('utf8'), 'The GLB\'s JSON chunk');
    }
    case '.gltf': {
      if (size > GLTF_JSON_MAX_BYTES) {
        return refuse('model_too_large', 'A .gltf file can be at most 64 MB. Export the model as GLB instead.');
      }
      const text = (await fs.promises.readFile(file)).toString('utf8').replace(/^﻿/, '');
      return gltfJsonProblem(text, 'The file');
    }
    case '.ply': {
      const head = await readHead(file, 4);
      return head.toString('latin1', 0, 3) === 'ply' && (head[3] === 0x0a || head[3] === 0x0d)
        ? null : refuse('model_not_ply', 'The file is not a PLY model: it does not start with "ply".');
    }
    case '.usdz': {
      const head = await readHead(file, 4);
      return head.length === 4 && head.readUInt32LE(0) === 0x04034b50
        ? null : refuse('model_not_usdz', 'The file is not a USDZ model: it is not a zip archive.');
    }
    default:
      return null;
  }
}
