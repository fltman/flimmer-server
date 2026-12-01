/**
 * EVERY READ OF A CLIENT'S MEDIA REFERENCE GOES THROUGH THE OWNER CHECK (lib/own-media.ts,
 *). No database: this reads the server's source.
 *
 *  - Every call of `ownMediaFile`, `readOwnMedia` and `ownPictureReference` is awaited and
 *    resolves for `mediaCaller(req)`: the caller of THIS request (the only way to make a
 *    `MediaCaller`; its symbol is not exported). The calls are listed here with their field,
 *    and each field is tried through the real route by test/own-media-access-db.test.ts. A new
 *    caller fails this test until it is listed, and tested there.
 *  - The readers that take a path without asking whose file it is (`uploadsFileForPath`,
 *    `resolveLocalPath`, `loadMediaBytes`, `resolveImageUrl`, `ownFileOf`) are used only where
 *    the path is the server's own or comes from the database, never from a request: the files
 *    are listed here with why. A new file that uses one fails this test.
 *  - In `ownMediaFile` the owners are asked before the disk.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

function tsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return tsFiles(p);
    return e.isFile() && p.endsWith('.ts') ? [p] : [];
  });
}
const files = tsFiles(SRC).map((full) => ({ rel: path.relative(SRC, full).split(path.sep).join('/'), text: fs.readFileSync(full, 'utf8') }));
/** Source without comments, line breaks kept. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (_m, pre: string) => pre);

/**
 * Every request field that names a media file, by the call that checks it: `file: field`.
 * The same list is tried, field by field, in test/own-media-access-db.test.ts (`ROUTES`).
 */
const CALLS = [
  'routes/comfyui.ts: imageUrl',
  'routes/generation/image.ts: referenceImageUrls[i]',
  'routes/generation/lipsync.ts: videoUrl',
  'routes/generation/portrait.ts: imageUrl',
  'routes/generation/video.ts: sourceImageUrl',
  'routes/palette.ts: imageUrl',
  'routes/psd-link.ts: imageUrl',
  'routes/upscale.ts: imageUrl',
  'routes/workflows.ts: sourceImageUrl',
  'routes/world3d.ts: imageUrls[0]',
  'routes/world3d.ts: imageUrls[i]',
];

const RESOLVER = /\b(ownMediaFile|readOwnMedia|ownPictureReference)\(/g;

test('every call of the media resolvers is awaited, for this request\'s caller, and is one of the listed fields', () => {
  const found: string[] = [];
  const problems: string[] = [];
  for (const { rel, text } of files) {
    if (rel === 'lib/own-media.ts') continue;
    const src = code(text);
    // Names a file gives the caller: `const caller = mediaCaller(req)`.
    const callers = new Set([...src.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*mediaCaller\(req\)/g)].map((m) => m[1]));
    for (const m of src.matchAll(RESOLVER)) {
      const before = src.slice(Math.max(0, m.index! - 7), m.index);
      const line = src.slice(0, m.index).split('\n').length;
      if (/import\s*\{[^}]*$/.test(src.slice(Math.max(0, m.index! - 200), m.index))) continue;   // in an import list
      const args = src.slice(m.index! + m[0].length, src.indexOf('\n', m.index));
      const field = /^[^,]+,\s*(['`])([^'`]+)\1/.exec(args)?.[2]?.replace(/\$\{i\}/, 'i');
      if (!/await\s+$/.test(before)) problems.push(`${rel}:${line}: ${m[1]} is not awaited`);
      const third = /^[^,]+,\s*[^,]+,\s*([\w.]+(?:\([^)]*\))?)/.exec(args)?.[1]?.trim() ?? '';
      if (third !== 'mediaCaller(req)' && !callers.has(third)) problems.push(`${rel}:${line}: ${m[1]} resolves for "${third}", not for mediaCaller(req)`);
      found.push(`${rel}: ${field ?? '(no field)'}`);
    }
  }
  assert.deepEqual(problems, []);
  assert.deepEqual([...new Set(found)].sort(), [...CALLS].sort(),
    'a new caller of the media resolvers: list its field here and try it in test/own-media-access-db.test.ts');
});

test('a MediaCaller is made nowhere but by mediaCaller(req)', () => {
  const offenders = files.filter(({ rel, text }) => rel !== 'lib/own-media.ts' && /\bas\s+MediaCaller\b|\[CALLER\]|Symbol\('media caller'\)/.test(code(text))).map((f) => f.rel);
  assert.deepEqual(offenders, []);
  const own = files.find((f) => f.rel === 'lib/own-media.ts')!.text;
  assert.match(own, /^const CALLER = Symbol\('media caller'\);$/m);
  assert.doesNotMatch(own, /export\s+(const|\{)[^\n]*\bCALLER\b/, 'the symbol is not exported');
});

/** The files that read an uploaded file by path without the owner check, and why that is right there. */
const PATH_READERS: Record<string, string> = {
  'lib/paths.ts': 'defines uploadsFileForPath',
  'lib/own-media.ts': 'StoredMediaGate.file: uploadsFileForPath only for a path the caller reaches',
  'routes/audio.ts': 'ownFileOf of a stored audio row (the server wrote it) and, after StoredMediaGate, of a take\'s film',
  'routes/generation/video.ts': 'the file the server downloaded and stored itself',
  'routes/storyboard-pdf.ts': 'loadMediaBytes through the StoredMediaGate of the requesting user',
  'services/ai/fal-provider.ts': 'resolveImageUrl: references the route already checked (ownPictureReference)',
  'services/ai/google-provider.ts': 'resolveImageUrl: references the route already checked (ownPictureReference)',
  'services/ai/google-video-provider.ts': 'resolveImageUrl: references the route already checked (ownPictureReference)',
  'services/ai/openai-provider.ts': 'resolveImageUrl: references the route already checked (ownPictureReference)',
  'services/ai/openrouter-provider.ts': 'resolveImageUrl: references the route already checked (ownPictureReference)',
  'services/ai/resolve-url.ts': 'defines resolveImageUrl, the second lock for references already checked or stored',
  'services/ai/video-providers.ts': 'resolveImageUrl: references the route already checked (ownPictureReference)',
  'services/fetch-home.ts': 'ownFileOf: `npm run fetch-home`, the operator\'s own tool on the server, for no user',
  'services/missing-media.ts': 'defines ownFileOf; asks the disk only whether stored files are there (no bytes), for the media check',
  'services/mood-analyze.ts': 'resolveImageUrl of the urls routes/mood-board.ts let through its StoredMediaGate',
  'services/project-package/export.ts': 'uploadsFileForPath only after MediaCollector asked its StoredMediaGate',
  'services/safe-media.ts': 'defines loadMediaBytes, which reads through a StoredMediaGate',
  'services/thumbnails.ts': 'defines resolveLocalPath for stored urls',
  'services/vision-analyze.ts': 'resolveImageUrl of an asset url: the analyse route asks its StoredMediaGate first; the automatic analysis gets a file the server just made',
};

test('the readers that take a path without asking whose file it is are used only in the listed files', () => {
  const users = files
    .filter(({ text }) => /\b(uploadsFileForPath|resolveLocalPath|loadMediaBytes|resolveImageUrl|ownFileOf)\b/.test(code(text)))
    .map((f) => f.rel).sort();
  assert.deepEqual(users, Object.keys(PATH_READERS).sort(),
    'a new reader of an upload by path: a path from a request goes through lib/own-media.ts (ownMediaFile with mediaCaller(req)); list it here only when its path never comes from a request');
});

test('ownMediaFile asks whose file it is before it asks the disk', () => {
  const own = code(files.find((f) => f.rel === 'lib/own-media.ts')!.text);
  const body = own.slice(own.indexOf('export async function ownMediaFile('));
  const end = body.indexOf('\n}\n');
  const fn = body.slice(0, end);
  const reach = fn.indexOf('await reach(');
  const disk = Math.min(...['realFileInUploads(', 'fs.'].map((s) => (fn.indexOf(s) < 0 ? Infinity : fn.indexOf(s))));
  assert.ok(reach > 0, 'the owners are asked');
  assert.ok(Number.isFinite(disk) && reach < disk, 'before the disk');
  assert.ok(fn.indexOf('mediaReferencePath(') < reach, 'and after the text alone');
});


// MARK: - Every column of FILE_REFERENCES, on its write path and its read path

const { FILE_REFERENCES } = await import('../src/lib/file-references.js');
const camel = (t: string) => t.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase());

/**
 * Every place a client's value is checked before it is STORED in a column of `FILE_REFERENCES`
 * (lib/own-media.ts `requireOwnReference`, lib/canvas-media.ts `requireOwnCanvasMedia`):
 * `file: field`. The same fields are tried, one by one, by test/own-media-writes-db.test.ts.
 */
const WRITE_CHECKS = [
  'routes/animatic.ts: timeline[i].thumbnailUrl',
  'routes/asset-versions.ts: thumbnailUrl',
  'routes/asset-versions.ts: url',
  'routes/canvas.ts: nodes (PUT)',
  'routes/canvas.ts: upsert (PATCH)',
  'routes/project-package.ts: canvas nodes (import)',
  'routes/projects.ts: thumbnailUrl',
  'routes/projects.ts: url',
  'routes/prompt-history.ts: resultThumbnail',
  'routes/prompt-history.ts: resultUrl',
  'routes/references.ts: url',
  'routes/versions.ts: nodes',
  'routes/versions.ts: thumbnail',
];

test('every check of a value to be stored is awaited, for this request\'s caller, and is one of the listed fields', () => {
  const found: string[] = [];
  const problems: string[] = [];
  for (const { rel, text } of files) {
    if (rel === 'lib/own-media.ts' || rel === 'lib/canvas-media.ts') continue;
    const src = code(text);
    const callers = new Set([...src.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*mediaCaller\(req\)/g)].map((m) => m[1]));
    for (const m of src.matchAll(/\b(requireOwnReference|requireOwnCanvasMedia)\(/g)) {
      if (/import\s*\{[^}]*$/.test(src.slice(Math.max(0, m.index! - 200), m.index))) continue;
      const line = src.slice(0, m.index).split('\n').length;
      if (!/await\s+$/.test(src.slice(Math.max(0, m.index! - 7), m.index))) problems.push(`${rel}:${line}: ${m[1]} is not awaited`);
      const args = src.slice(m.index! + m[0].length, src.indexOf('\n', m.index));
      const parts = args.split(',').map((a) => a.trim());
      const who = m[1] === 'requireOwnReference' ? parts[2]?.replace(/\).*$/, '') : parts[1];
      if (who !== 'mediaCaller(req' && who !== 'mediaCaller(req)' && !callers.has(who ?? '')) problems.push(`${rel}:${line}: ${m[1]} checks for "${who}", not for mediaCaller(req)`);
      if (m[1] === 'requireOwnReference') {
        found.push(`${rel}: ${(/^[^,]+,\s*(['`])([^'`]+)\1/.exec(args)?.[2] ?? '(no field)').replace(/\$\{i\}/, 'i')}`);
      } else {
        const what = rel === 'routes/canvas.ts' ? (/^upsert\b/.test(parts[0]) ? 'upsert (PATCH)' : 'nodes (PUT)') : rel === 'routes/project-package.ts' ? 'canvas nodes (import)' : 'nodes';
        found.push(`${rel}: ${what}`);
      }
    }
  }
  assert.deepEqual(problems, []);
  assert.deepEqual([...new Set(found)].sort(), [...WRITE_CHECKS].sort(),
    'a new check of a stored reference: list it here and try it in test/own-media-writes-db.test.ts');
});

/**
 * WHO WRITES each table of `FILE_REFERENCES` (an `insert(…)` or `update(…)` of its schema
 * table, in any file), and why what it stores in the file columns is safe: `check` (a client's
 * value, checked by the file's `requireOwnReference`/`requireOwnCanvasMedia`, WRITE_CHECKS) or
 * the reason the value is the server's own. A new writer fails until it is classified here.
 */
const check = 'check';
const WRITERS: Record<string, Record<string, string>> = {
  assets: {
    'routes/assets.ts': 'the upload\'s own new path and the thumbnail the server made',
    'routes/comfyui.ts': 'a ComfyUI result the server downloaded into uploads itself',
    'routes/export.ts': 'the render the server wrote',
    'routes/generation/image.ts': 'a generation the server downloaded itself',
    'routes/generation/lipsync.ts': 'a lip sync the server downloaded itself',
    'routes/generation/portrait.ts': 'a portrait the server downloaded itself',
    'routes/generation/video.ts': 'a film the server downloaded itself',
    'routes/projects.ts': check,
    'routes/upscale.ts': 'an upscale the server wrote',
    'routes/workflows.ts': 'a quick action\'s result the server downloaded itself',
    'services/asset-trash.ts': 'trash flags only, no file column',
    'services/fetch-home.ts': 'the operator\'s fetch-home: the path the server downloaded to',
    'services/vision-analyze.ts': 'the analysis in metadata, no file column',
    'services/project-package/import.ts': 'the package\'s media, placed under new names by the server',
  },
  asset_versions: { 'routes/asset-versions.ts': check },
  canvas_objects: { 'routes/canvas.ts': check, 'services/project-package/import.ts': 'node data checked by routes/project-package.ts before the job (requireOwnCanvasMedia); its media placed by the server' },
  canvas_versions: { 'routes/versions.ts': check },
  projects: {
    'routes/projects.ts': check,
    'routes/templates.ts': 'a project from a template of the server\'s own, no picture',
    'services/project-package/import.ts': 'the picture the server placed',
    'services/project-trash.ts': 'trash flags only',
  },
  shots: {
    'routes/generation/lipsync.ts': 'the lip sync\'s thumbnail the server made',
    'routes/generation/portrait.ts': 'the portrait\'s thumbnail the server made',
    'routes/projects.ts': check,
    'routes/script-breakdown.ts': 'shots from the breakdown: text only',
    'routes/script-chat.ts': 'shots from the screenplay chat: text only',
    'routes/suggestions.ts': 'shots from suggestions: text only',
    'routes/templates.ts': 'shots of a template of the server\'s own',
    'services/project-package/import.ts': 'the picture the server placed',
    'services/shot-moves.ts': 'order and scene only',
    'services/shot-trash.ts': 'trash flags only',
    'services/structure-trash.ts': 'trash flags only',
  },
  reference_pins: { 'routes/references.ts': check },
  audio_tracks: {
    'routes/timeline-tracks.ts': 'the track a clip is in, no file column',
    'services/project-package/import.ts': 'the sound the server placed',
    'services/shot-moves.ts': 'offsets only',
    'services/shot-trash.ts': 'trash flags only',
    'services/snapshot-service.ts': 'a snapshot\'s own rows, made by the server from the project',
    'services/structure-purge.ts': 'purge flags only',
    'services/structure-trash.ts': 'trash flags only',
    'services/timeline-tracks.ts': 'the track a clip is in, no file column',
  },
  voiceovers: { 'routes/voiceover.ts': 'the voice-over the server wrote' },
  prompt_history: { 'routes/prompt-history.ts': check },
  async_jobs: { 'services/jobs.ts': 'a job\'s result the server wrote' },
  world3d_models: { 'routes/world3d.ts': 'the model the server stored (upload or generation)' },
  users: { 'local/owner.ts': 'the local owner, no avatar', 'routes/auth.ts': 'the avatar the server stored from the upload', 'services/accounts.ts': 'an account, no avatar' },
  animatics: { 'routes/animatic.ts': check, 'routes/radio-play.ts': 'the radio play link only' },
  radio_plays: { 'lib/radio-play-runs.ts': 'the sound the server synthesised', 'routes/radio-play.ts': 'segments from the shots and the sound the server synthesised' },
  script_chat_attachments: { 'routes/script-chat.ts': 'a path on the server\'s disk the server chose; never anyone\'s by path (lib/upload-owners.ts)' },
};

test('every writer of a FILE_REFERENCES table is known: a client\'s value is checked, or the value is the server\'s own', () => {
  assert.deepEqual(Object.keys(WRITERS).sort(), FILE_REFERENCES.map((r) => r.table).sort(), 'a table in FILE_REFERENCES without its writers, or one gone');
  const problems: string[] = [];
  for (const ref of FILE_REFERENCES) {
    const name = camel(ref.table);
    const writers = files.filter(({ text }) => new RegExp(`\\b(insert|update)\\(\\s*${name}\\s*[,)]`).test(code(text))).map((f) => f.rel).sort();
    assert.deepEqual(writers, Object.keys(WRITERS[ref.table]).sort(), `${ref.table}: a new writer must be classified here (checked, or why its value is the server's own)`);
    for (const [rel, why] of Object.entries(WRITERS[ref.table])) {
      if (why !== check) continue;
      const own = WRITE_CHECKS.filter((c) => c.startsWith(`${rel}:`));
      if (own.length === 0) problems.push(`${ref.table} in ${rel}: marked checked, but no check is listed for the file`);
    }
  }
  assert.deepEqual(problems, []);
});

/**
 * Every column of `FILE_REFERENCES` on its READ path: the readers that take its stored paths to
 * the disk for a user, each of which asks a StoredMediaGate first, or why none does.
 */
const READERS: Record<string, string[] | string> = {
  'assets.url': ['routes/storyboard-pdf.ts', 'services/exporters.ts', 'routes/export.ts', 'services/project-package/export.ts', 'routes/assets.ts', 'routes/projects.ts', 'routes/audio.ts', 'routes/mood-board.ts'],
  'assets.thumbnail_url': ['routes/storyboard-pdf.ts', 'routes/assets.ts', 'services/project-package/export.ts'],
  'asset_versions.url': 'no reader takes it to the disk: served as /uploads only',
  'asset_versions.thumbnail_url': 'no reader takes it to the disk: served as /uploads only',
  'canvas_objects.data::text': ['services/project-package/export.ts'],
  'canvas_versions.nodes::text': 'no reader takes it to the disk: given back to the client to save again (lib/canvas-media.ts checks it then)',
  'canvas_versions.thumbnail': 'no reader takes it to the disk: served as /uploads only',
  'projects.thumbnail_url': ['services/project-package/export.ts'],
  'shots.thumbnail_url': ['services/project-package/export.ts', 'services/exporters.ts'],
  'reference_pins.url': 'no reader takes it to the disk: served as /uploads only',
  'reference_pins.thumbnail_url': 'no reader takes it to the disk: served as /uploads only',
  'audio_tracks.url': ['services/exporters.ts', 'routes/export.ts', 'services/project-package/export.ts'],
  'voiceovers.url': 'the server\'s own file (routes/voiceover.ts wrote it); served as /uploads',
  'prompt_history.result_url': 'no reader takes it to the disk: served as /uploads only',
  'prompt_history.result_thumbnail': 'no reader takes it to the disk: served as /uploads only',
  'async_jobs.result_url': 'the server\'s own file; served as /uploads',
  'world3d_models.url': 'the server\'s own file; served as /uploads',
  'users.avatar_url': 'the server\'s own file; served as /uploads',
  'animatics.timeline::text': 'no reader takes it to the disk: the app plays it',
  'radio_plays.segments::text': 'the server\'s own synthesised sound (lib/radio-play-runs.ts)',
  'script_chat_attachments.storage_path': 'the server\'s own path, read by routes/script-chat.ts only; never anyone\'s by path',
};

test('every FILE_REFERENCES column has its read path: each reader asks a StoredMediaGate for the requesting user before the disk', () => {
  const columns = FILE_REFERENCES.flatMap((r) => r.columns.map((c) => `${r.table}.${c}`)).sort();
  assert.deepEqual(Object.keys(READERS).sort(), columns, 'a column in FILE_REFERENCES without its read path here, or one gone');
  const problems: string[] = [];
  for (const [column, readers] of Object.entries(READERS)) {
    if (typeof readers === 'string') continue;
    for (const rel of readers) {
      const file = files.find((f) => f.rel === rel);
      if (!file) { problems.push(`${column}: ${rel} is not there`); continue; }
      const src = code(file.text);
      if (!/StoredMediaGate\.of\(|gate\.(file|resolve|reaches)\b|\bloadPicture\(|\bgatherTimeline\(/.test(src)) problems.push(`${column}: ${rel} reads without a StoredMediaGate`);
    }
  }
  // The planners and readers that used to take any path take the gate's resolver now.
  for (const rel of ['services/exporters.ts', 'routes/export.ts', 'routes/assets.ts', 'routes/projects.ts']) {
    if (/\bresolveLocalPath\b/.test(code(files.find((f) => f.rel === rel)!.text))) problems.push(`${rel} uses resolveLocalPath again`);
  }
  assert.deepEqual(problems, []);
});
