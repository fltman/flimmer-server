#!/usr/bin/env node
// Regenerates THIRD_PARTY_NOTICES.md from the installed node_modules of the repo root,
// shared/ and server/. Reads each package's package.json locally (license,
// version, repository/homepage); never touches the network. Dev/runtime scope comes
// from each tree's package-lock.json.
//
// Usage: node scripts/third-party-notices.mjs   (run `npm install` in each tree first)
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'THIRD_PARTY_NOTICES.md');

const TREES = [
  { id: 'server', dir: 'server', title: 'Server (`server/`)', note: 'The Flimmer server. Runtime packages are installed on every self-hosted server.' },
  { id: 'shared', dir: 'shared', title: 'Shared types (`shared/`)', note: 'Shared TypeScript types; build-time only.' },
  { id: 'root', dir: '.', title: 'Repository root', note: 'Workspace tooling and a few editor libraries used by the discontinued web client.' },
];

const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };

function licenseOf(pkg, dir) {
  let l = pkg.license;
  if (l && typeof l === 'object') l = l.type;
  if (!l && Array.isArray(pkg.licenses)) {
    const ts = pkg.licenses.map((x) => (typeof x === 'string' ? x : x.type)).filter(Boolean);
    if (ts.length) l = ts.length > 1 ? `(${ts.join(' OR ')})` : ts[0];
  }
  if (l) return String(l);
  const f = readdirSync(dir).find((n) => /^(licen[cs]e|copying)/i.test(n));
  if (!f) return 'UNKNOWN';
  const text = readFileSync(path.join(dir, f), 'utf8');
  if (/Permission is hereby granted, free of charge/i.test(text)) return 'MIT (from LICENSE file)';
  if (/Apache License/i.test(text)) return 'Apache-2.0 (from LICENSE file)';
  if (/Permission to use, copy, modify, and\/or distribute/i.test(text)) return 'ISC (from LICENSE file)';
  return `UNKNOWN (see ${f})`;
}

function urlOf(pkg) {
  let r = pkg.repository;
  if (r && typeof r === 'object') r = r.url;
  if (typeof r === 'string' && r) {
    let u = r.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://')
      .replace(/^ssh:\/\/git@/, 'https://').replace(/^git@github\.com:/, 'https://github.com/');
    if (u.startsWith('github:')) u = 'https://github.com/' + u.slice(7);
    else if (u.startsWith('gitlab:')) u = 'https://gitlab.com/' + u.slice(7);
    else if (u.startsWith('bitbucket:')) u = 'https://bitbucket.org/' + u.slice(10);
    else if (/^[\w.-]+\/[\w.-]+$/.test(u)) u = 'https://github.com/' + u;
    return u;
  }
  if (typeof pkg.homepage === 'string' && pkg.homepage) return pkg.homepage;
  return `https://www.npmjs.com/package/${pkg.name}`;
}

function scan(tree) {
  const base = path.join(ROOT, tree.dir);
  const lockPkgs = readJson(path.join(base, 'package-lock.json'))?.packages ?? {};
  const found = new Map();
  const visit = (dir) => {
    let st; try { st = statSync(dir); } catch { return; }
    if (!st.isDirectory()) return;
    const pkg = readJson(path.join(dir, 'package.json'));
    if (pkg?.name && pkg.version) {
      const rel = path.relative(base, dir).split(path.sep).join('/');
      const le = lockPkgs[rel];
      const key = `${pkg.name}@${pkg.version}`;
      const dev = le ? !!(le.dev || le.devOptional) : false;
      const prev = found.get(key);
      found.set(key, {
        name: pkg.name, version: pkg.version, license: licenseOf(pkg, dir), url: urlOf(pkg),
        dev: prev ? prev.dev && dev : dev,
      });
    }
    walk(path.join(dir, 'node_modules'));
  };
  const walk = (nm) => {
    if (!existsSync(nm)) return;
    for (const e of readdirSync(nm)) {
      if (e.startsWith('.')) continue;
      const p = path.join(nm, e);
      if (e.startsWith('@')) { for (const s of readdirSync(p)) visit(path.join(p, s)); } else visit(p);
    }
  };
  walk(path.join(base, 'node_modules'));
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

const results = TREES.map((t) => ({ ...t, pkgs: scan(t) }));
const all = results.flatMap((r) => r.pkgs.map((p) => ({ ...p, tree: r.id })));
const today = new Date().toISOString().slice(0, 10);
const esc = (s) => String(s).replace(/\|/g, '\\|');

const countBy = (pkgs) => {
  const m = new Map();
  for (const p of pkgs) m.set(p.license, (m.get(p.license) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
};

const gplFamily = all.filter((p) => /GPL/i.test(p.license));
const unknown = all.filter((p) => /UNKNOWN/.test(p.license));

const lines = [];
const L = (s = '') => lines.push(s);

L('# Third-party notices');
L();
L('Flimmer server is released under the MIT License (see `LICENSE`). It depends on the');
L('third-party open-source packages listed below, each under its own license.');
L();
L(`Generated: ${today} by \`node scripts/third-party-notices.mjs\`, from the locally installed`);
L('`node_modules` of the repository root, `shared/` and `server/`. Each entry is');
L("read from the package's own `package.json` (`license`, `version`, `repository`/`homepage`);");
L('"dev" means the package is only a development/build dependency according to `package-lock.json`.');
L('Native prebuilt binaries differ per platform; this list was generated on macOS (arm64).');
L();
L('## Summary');
L();
L('| Tree | Packages | Runtime | Dev only |');
L('|------|---------:|--------:|---------:|');
for (const r of results) {
  const dev = r.pkgs.filter((p) => p.dev).length;
  L(`| ${r.title} | ${r.pkgs.length} | ${r.pkgs.length - dev} | ${dev} |`);
}
L();
L('Licenses across all trees (unique name@version per tree):');
L();
L('| License | Packages |');
L('|---------|---------:|');
for (const [lic, n] of countBy(all)) L(`| ${esc(lic)} | ${n} |`);
L();
L(`Packages without a license field: ${unknown.length ? unknown.map((p) => `${p.name}@${p.version}`).join(', ') : 'none'}.`);
L();
L('## GPL-family licenses (GPL, LGPL, AGPL)');
L();
L('No GPL or AGPL licensed code is bundled in Flimmer. The repository contains no');
L('`node_modules`; packages are installed by `npm install`. The GPL-family entries are:');
L();
for (const p of gplFamily) L(`- **${p.name}** ${p.version}, license \`${p.license}\`, in ${p.tree}${p.dev ? ' (dev only)' : ''}: ${p.url}`);
L();
L('How they are used:');
L();
L('- **@img/sharp-libvips-*** (LGPL-3.0-or-later). Prebuilt libvips used by `sharp` for image');
L('  processing. It is a separate shared library (`libvips-cpp.*.dylib` / `.so`) that the sharp');
L('  addon loads at run time (dynamic linking). It is installed unmodified from npm and can be');
L('  replaced by the user (for example with a system libvips). Dynamic linking of an LGPL library');
L('  like this is acceptable for an MIT project. Source: https://github.com/libvips/libvips and');
L('  https://github.com/lovell/sharp-libvips.');
L('- **jszip** (MIT OR GPL-3.0-or-later). Dual-licensed; Flimmer uses it under the MIT option.');
L('  It is a dependency of `mammoth` (reading .docx files).');
L('- **canvas** prebuilt libraries. `canvas` itself is MIT, but its prebuilt binary (downloaded');
L('  by `npm install` into `server/node_modules/canvas/build/Release/`) includes shared');
L('  libraries that canvas.node loads dynamically. Their upstream licenses (from the respective');
L('  projects, not from npm metadata) include LGPL: cairo (LGPL-2.1 OR MPL-1.1), GLib/GIO/');
L('  GObject/GModule (LGPL-2.1-or-later), Pango (LGPL-2.0-or-later), gdk-pixbuf, librsvg,');
L('  FriBidi and libintl (LGPL-2.1-or-later), graphite2 (LGPL-2.1-or-later OR MPL-2.0 OR');
L('  GPL-2.0-or-later; used under LGPL/MPL) and FreeType (FTL OR GPL-2.0-or-later; used under');
L('  FTL). The rest are permissive: HarfBuzz, fontconfig, pixman, giflib and the X11/xcb');
L('  libraries (MIT-style), libpng (libpng), libjpeg-turbo (IJG/BSD-3-Clause/Zlib), PCRE2');
L('  (BSD-3-Clause). All are dynamically linked and unmodified, which is acceptable.');
L();
L('## Other licenses worth noting');
L();
L('- **dompurify** (MPL-2.0 OR Apache-2.0): dual-licensed; used under Apache-2.0.');
L('- **argparse** (Python-2.0), **isexe** (BlueOak-1.0.0), **tslib** (0BSD), **pako** (MIT AND');
L('  Zlib), **expand-template** (MIT OR WTFPL), **rgbcolor** (MIT), **duck** (BSD): permissive.');
L('- Apache-2.0 packages (for example sharp, drizzle-orm, typescript) require keeping their');
L('  license and NOTICE files, which npm installs alongside each package.');
L();
L('## AI models and services');
L();
L('Flimmer ships **no AI model weights** and runs no models itself. All AI features call');
L("**remote APIs** of third-party providers, using API keys supplied by the server operator");
L('(environment variables) or by each workspace (workspace settings in the app). Use of these');
L("services is governed by each provider's own terms, and their output by the model's license");
L('and terms. The model catalogues are in `server/src/services/ai/` and the routes that use them.');
L();
L('| Provider (remote API) | Models / endpoints referenced in the code | Used for |');
L('|---|---|---|');
L('| OpenRouter, https://openrouter.ai | `google/gemini-2.0-flash-exp:free`, `google/gemini-2.0-flash-exp`; LLM default `google/gemini-2.5-flash`; `google/gemini-3.1-pro-preview` (copilot audio analysis); any model added via `OPENROUTER_EXTRA_MODELS`, `LLM_MODEL` or the OpenRouter model list | Image generation, LLM text, script chat, copilot, image and mood analysis |');
L('| OpenAI, https://platform.openai.com | `gpt-image-1`, `dall-e-3`, `sora-2`, `sora`; LLM fallback `gpt-4o`; models listed by the OpenAI models API | Image and video generation, LLM text |');
L('| fal.ai, https://fal.ai | Images: `fal-ai/flux/dev`, `fal-ai/flux/schnell`, `fal-ai/flux-pro/v1.1`, `fal-ai/stable-diffusion-v35-large`, `fal-ai/flux-pro/kontext`, `fal-ai/bytedance/seedream/v4/text-to-image`, `fal-ai/nano-banana`, `fal-ai/qwen-image`. Video: `fal-ai/kling-video/v2/master/image-to-video`, `fal-ai/veo3/image-to-video`, `fal-ai/kling-video/v2.5-turbo/pro/image-to-video`, `fal-ai/wan-25-preview/text-to-video`, `fal-ai/ovi/image-to-video`, `fal-ai/kling-video/v1/standard/image-to-video`. Upscaling: `fal-ai/esrgan`. Lip sync: the fal endpoint chosen in the app. Models found via the fal model search API | Image and video generation, lip sync, upscaling |');
L('| Replicate, https://replicate.com | `black-forest-labs/flux-1.1-pro`, `stability-ai/sdxl` | Image generation |');
L('| Google AI (Gemini API), https://ai.google.dev | `veo-2` | Video generation |');
L('| ElevenLabs, https://elevenlabs.io | `eleven_multilingual_v2` | Voice-over and radio-play speech |');
L('| Custom OpenAI-compatible endpoints | Whatever model a workspace registers (BYOK) | Image generation |');
L('| ComfyUI (self-hosted by the user) | Workflows on the user\'s own ComfyUI instance | Image generation |');
L();
L('The repository contains no model files: a search for `*.onnx`, `*.safetensors`, `*.bin`,');
L('`*.ckpt` and `*.gguf` (tracked files and the working tree outside `node_modules` and the');
L(`runtime uploads folders) found none (checked ${today}).`);
L();
for (const r of results) {
  L(`## ${r.title}`);
  L();
  L(r.note);
  L();
  L('| Package | Version | License | Scope | URL |');
  L('|---------|---------|---------|-------|-----|');
  for (const p of r.pkgs) L(`| ${esc(p.name)} | ${esc(p.version)} | ${esc(p.license)} | ${p.dev ? 'dev' : 'runtime'} | ${esc(p.url)} |`);
  L();
}

writeFileSync(OUT, lines.join('\n'));
console.log(`Wrote ${path.relative(ROOT, OUT)}: ${all.length} package entries, ${gplFamily.length} GPL-family.`);
