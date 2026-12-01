# Third-party notices

Flimmer server is released under the MIT License (see `LICENSE`). It depends on the
third-party open-source packages listed below, each under its own license.

Generated: 2026-11-15 by `node scripts/third-party-notices.mjs`, from the locally installed
`node_modules` of the repository root, `shared/` and `server/` (the discontinued web client's
section was taken out when the server was published on its own). Each entry is
read from the package's own `package.json` (`license`, `version`, `repository`/`homepage`);
"dev" means the package is only a development/build dependency according to `package-lock.json`.
Native prebuilt binaries differ per platform; this list was generated on macOS (arm64).

## Summary

| Tree | Packages | Runtime | Dev only |
|------|---------:|--------:|---------:|
| Server (`server/`) | 361 | 317 | 44 |
| Shared types (`shared/`) | 1 | 0 | 1 |
| Repository root | 34 | 9 | 25 |

Licenses across all trees (unique name@version per tree):

| License | Packages |
|---------|---------:|
| MIT | 318 |
| ISC | 38 |
| Apache-2.0 | 13 |
| BSD-2-Clause | 7 |
| BSD-3-Clause | 6 |
| (MIT AND Zlib) | 2 |
| 0BSD | 2 |
| (BSD-2-Clause OR MIT OR Apache-2.0) | 1 |
| (MIT OR GPL-3.0-or-later) | 1 |
| (MIT OR WTFPL) | 1 |
| (MPL-2.0 OR Apache-2.0) | 1 |
| BlueOak-1.0.0 | 1 |
| BSD | 1 |
| LGPL-3.0-or-later | 1 |
| MIT OR SEE LICENSE IN FEEL-FREE.md | 1 |
| MIT-0 | 1 |
| Python-2.0 | 1 |

Packages without a license field: none.

## GPL-family licenses (GPL, LGPL, AGPL)

No GPL or AGPL licensed code is bundled in Flimmer. The repository contains no
`node_modules`; packages are installed by `npm install`. The GPL-family entries are:

- **@img/sharp-libvips-darwin-arm64** 1.2.4, license `LGPL-3.0-or-later`, in server: https://github.com/lovell/sharp-libvips
- **jszip** 3.10.1, license `(MIT OR GPL-3.0-or-later)`, in server: https://github.com/Stuk/jszip

How they are used:

- **@img/sharp-libvips-*** (LGPL-3.0-or-later). Prebuilt libvips used by `sharp` for image
  processing. It is a separate shared library (`libvips-cpp.*.dylib` / `.so`) that the sharp
  addon loads at run time (dynamic linking). It is installed unmodified from npm and can be
  replaced by the user (for example with a system libvips). Dynamic linking of an LGPL library
  like this is acceptable for an MIT project. Source: https://github.com/libvips/libvips and
  https://github.com/lovell/sharp-libvips.
- **jszip** (MIT OR GPL-3.0-or-later). Dual-licensed; Flimmer uses it under the MIT option.
  It is a dependency of `mammoth` (reading .docx files).
- **canvas** prebuilt libraries. `canvas` itself is MIT, but its prebuilt binary (downloaded
  by `npm install` into `server/node_modules/canvas/build/Release/`) includes shared
  libraries that canvas.node loads dynamically. Their upstream licenses (from the respective
  projects, not from npm metadata) include LGPL: cairo (LGPL-2.1 OR MPL-1.1), GLib/GIO/
  GObject/GModule (LGPL-2.1-or-later), Pango (LGPL-2.0-or-later), gdk-pixbuf, librsvg,
  FriBidi and libintl (LGPL-2.1-or-later), graphite2 (LGPL-2.1-or-later OR MPL-2.0 OR
  GPL-2.0-or-later; used under LGPL/MPL) and FreeType (FTL OR GPL-2.0-or-later; used under
  FTL). The rest are permissive: HarfBuzz, fontconfig, pixman, giflib and the X11/xcb
  libraries (MIT-style), libpng (libpng), libjpeg-turbo (IJG/BSD-3-Clause/Zlib), PCRE2
  (BSD-3-Clause). All are dynamically linked and unmodified, which is acceptable.

## Other licenses worth noting

- **dompurify** (MPL-2.0 OR Apache-2.0): dual-licensed; used under Apache-2.0.
- **argparse** (Python-2.0), **isexe** (BlueOak-1.0.0), **tslib** (0BSD), **pako** (MIT AND
  Zlib), **expand-template** (MIT OR WTFPL), **rgbcolor** (MIT), **duck** (BSD): permissive.
- Apache-2.0 packages (for example sharp, drizzle-orm, typescript) require keeping their
  license and NOTICE files, which npm installs alongside each package.

## AI models and services

Flimmer ships **no AI model weights** and runs no models itself. All AI features call
**remote APIs** of third-party providers, using API keys supplied by the server operator
(environment variables) or by each workspace (workspace settings in the app). Use of these
services is governed by each provider's own terms, and their output by the model's license
and terms. The model catalogues are in `server/src/services/ai/` and the routes that use them.

| Provider (remote API) | Models / endpoints referenced in the code | Used for |
|---|---|---|
| OpenRouter, https://openrouter.ai | `google/gemini-2.0-flash-exp:free`, `google/gemini-2.0-flash-exp`; LLM default `google/gemini-2.5-flash`; `google/gemini-3.1-pro-preview` (copilot audio analysis); any model added via `OPENROUTER_EXTRA_MODELS`, `LLM_MODEL` or the OpenRouter model list | Image generation, LLM text, script chat, copilot, image and mood analysis |
| OpenAI, https://platform.openai.com | `gpt-image-1`, `dall-e-3`, `sora-2`, `sora`; LLM fallback `gpt-4o`; models listed by the OpenAI models API | Image and video generation, LLM text |
| fal.ai, https://fal.ai | Images: `fal-ai/flux/dev`, `fal-ai/flux/schnell`, `fal-ai/flux-pro/v1.1`, `fal-ai/stable-diffusion-v35-large`, `fal-ai/flux-pro/kontext`, `fal-ai/bytedance/seedream/v4/text-to-image`, `fal-ai/nano-banana`, `fal-ai/qwen-image`. Video: `fal-ai/kling-video/v2/master/image-to-video`, `fal-ai/veo3/image-to-video`, `fal-ai/kling-video/v2.5-turbo/pro/image-to-video`, `fal-ai/wan-25-preview/text-to-video`, `fal-ai/ovi/image-to-video`, `fal-ai/kling-video/v1/standard/image-to-video`. Upscaling: `fal-ai/esrgan`. Lip sync: the fal endpoint chosen in the app. Models found via the fal model search API | Image and video generation, lip sync, upscaling |
| Replicate, https://replicate.com | `black-forest-labs/flux-1.1-pro`, `stability-ai/sdxl` | Image generation |
| Google AI (Gemini API), https://ai.google.dev | `veo-2` | Video generation |
| ElevenLabs, https://elevenlabs.io | `eleven_multilingual_v2` | Voice-over and radio-play speech |
| Custom OpenAI-compatible endpoints | Whatever model a workspace registers (BYOK) | Image generation |
| ComfyUI (self-hosted by the user) | Workflows on the user's own ComfyUI instance | Image generation |

The repository contains no model files: a search for `*.onnx`, `*.safetensors`, `*.bin`,
`*.ckpt` and `*.gguf` (tracked files and the working tree outside `node_modules` and the
runtime uploads folders) found none (checked 2026-11-15).

## Server (`server/`)

The Flimmer server. Runtime packages are installed on every self-hosted server.

| Package | Version | License | Scope | URL |
|---------|---------|---------|-------|-----|
| @babel/runtime | 7.28.6 | MIT | runtime | https://github.com/babel/babel |
| @drizzle-team/brocli | 0.10.2 | Apache-2.0 | dev | https://github.com/drizzle-team/brocli |
| @esbuild-kit/core-utils | 3.3.2 | MIT | dev | https://github.com/esbuild-kit/core-utils |
| @esbuild-kit/esm-loader | 2.6.5 | MIT | dev | https://github.com/esbuild-kit/esm-loader |
| @esbuild/darwin-arm64 | 0.18.20 | MIT | dev | https://github.com/evanw/esbuild |
| @esbuild/darwin-arm64 | 0.19.12 | MIT | dev | https://github.com/evanw/esbuild |
| @esbuild/darwin-arm64 | 0.27.4 | MIT | dev | https://github.com/evanw/esbuild |
| @hocuspocus/common | 3.4.4 | MIT | runtime | https://github.com/ueberdosis/hocuspocus |
| @hocuspocus/extension-database | 3.4.4 | MIT | runtime | https://github.com/ueberdosis/hocuspocus |
| @hocuspocus/server | 3.4.4 | MIT | runtime | https://github.com/ueberdosis/hocuspocus |
| @hocuspocus/transformer | 3.4.4 | MIT | runtime | https://github.com/ueberdosis/hocuspocus |
| @img/colour | 1.1.0 | MIT | runtime | https://github.com/lovell/colour |
| @img/sharp-darwin-arm64 | 0.34.5 | Apache-2.0 | runtime | https://github.com/lovell/sharp |
| @img/sharp-libvips-darwin-arm64 | 1.2.4 | LGPL-3.0-or-later | runtime | https://github.com/lovell/sharp-libvips |
| @mapbox/node-pre-gyp | 1.0.11 | BSD-3-Clause | runtime | https://github.com/mapbox/node-pre-gyp |
| @napi-rs/canvas | 0.1.80 | MIT | runtime | https://github.com/Brooooooklyn/canvas |
| @napi-rs/canvas-darwin-arm64 | 0.1.80 | MIT | runtime | https://github.com/Brooooooklyn/canvas |
| @petamoriken/float16 | 3.9.3 | MIT | dev | https://github.com/petamoriken/float16 |
| @remirror/core-constants | 3.0.0 | MIT | runtime | https://github.com/remirror/remirror |
| @tiptap/core | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-blockquote | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-bold | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-bullet-list | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-code | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-code-block | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-document | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-dropcursor | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-gapcursor | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-hard-break | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-heading | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-horizontal-rule | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-italic | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-link | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-list | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-list-item | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-list-keymap | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-ordered-list | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-paragraph | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-strike | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-text | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extension-underline | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/extensions | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/pm | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @tiptap/starter-kit | 3.20.4 | MIT | runtime | https://github.com/ueberdosis/tiptap |
| @types/bcrypt | 5.0.2 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/body-parser | 1.19.6 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/connect | 3.4.38 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/cors | 2.8.19 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/express | 5.0.6 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/express-serve-static-core | 5.1.1 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/http-errors | 2.0.5 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/jsonwebtoken | 9.0.10 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/linkify-it | 5.0.0 | MIT | runtime | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/markdown-it | 14.1.2 | MIT | runtime | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/mdurl | 2.0.0 | MIT | runtime | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/ms | 2.1.0 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/multer | 1.4.13 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/node | 25.5.0 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/nodemailer | 7.0.11 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/pako | 2.0.4 | MIT | runtime | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/pg | 8.18.0 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/qs | 6.15.0 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/raf | 3.4.3 | MIT | runtime | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/range-parser | 1.2.7 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/send | 1.2.1 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/serve-static | 2.2.0 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/trusted-types | 2.0.7 | MIT | runtime | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/uuid | 10.0.0 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/ws | 8.18.1 | MIT | dev | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @xmldom/xmldom | 0.8.12 | MIT | runtime | https://github.com/xmldom/xmldom |
| abbrev | 1.1.1 | ISC | runtime | http://github.com/isaacs/abbrev-js |
| accepts | 1.3.8 | MIT | runtime | https://github.com/jshttp/accepts |
| agent-base | 6.0.2 | MIT | runtime | https://github.com/TooTallNate/node-agent-base |
| ansi-regex | 5.0.1 | MIT | runtime | https://github.com/chalk/ansi-regex |
| append-field | 1.0.0 | MIT | runtime | http://github.com/LinusU/node-append-field |
| aproba | 2.1.0 | ISC | runtime | https://github.com/iarna/aproba |
| are-we-there-yet | 2.0.0 | ISC | runtime | https://github.com/npm/are-we-there-yet |
| argparse | 1.0.10 | MIT | runtime | https://github.com/nodeca/argparse |
| argparse | 2.0.1 | Python-2.0 | runtime | https://github.com/nodeca/argparse |
| array-flatten | 1.1.1 | MIT | runtime | https://github.com/blakeembrey/array-flatten |
| async-lock | 1.4.1 | MIT | runtime | https://github.com/rogierschouten/async-lock |
| async-mutex | 0.5.0 | MIT | runtime | https://github.com/DirtyHairy/async-mutex |
| balanced-match | 1.0.2 | MIT | runtime | https://github.com/juliangruber/balanced-match |
| base64-arraybuffer | 1.0.2 | MIT | runtime | https://github.com/niklasvh/base64-arraybuffer |
| base64-js | 1.5.1 | MIT | runtime | https://github.com/beatgammit/base64-js |
| bcrypt | 5.1.1 | MIT | runtime | https://github.com/kelektiv/node.bcrypt.js |
| bl | 4.1.0 | MIT | runtime | https://github.com/rvagg/bl |
| bluebird | 3.4.7 | MIT | runtime | https://github.com/petkaantonov/bluebird |
| body-parser | 1.20.4 | MIT | runtime | https://github.com/expressjs/body-parser |
| brace-expansion | 1.1.12 | MIT | runtime | https://github.com/juliangruber/brace-expansion |
| buffer | 5.7.1 | MIT | runtime | https://github.com/feross/buffer |
| buffer-equal-constant-time | 1.0.1 | BSD-3-Clause | runtime | https://github.com/goinstant/buffer-equal-constant-time |
| buffer-from | 1.1.2 | MIT | runtime | https://github.com/LinusU/buffer-from |
| busboy | 1.6.0 | MIT | runtime | http://github.com/mscdex/busboy |
| bytes | 3.1.2 | MIT | runtime | https://github.com/visionmedia/bytes.js |
| call-bind-apply-helpers | 1.0.2 | MIT | runtime | https://github.com/ljharb/call-bind-apply-helpers |
| call-bound | 1.0.4 | MIT | runtime | https://github.com/ljharb/call-bound |
| canvas | 3.2.1 | MIT | runtime | https://github.com/Automattic/node-canvas |
| canvg | 3.0.11 | MIT | runtime | https://github.com/canvg/canvg |
| chownr | 1.1.4 | ISC | runtime | https://github.com/isaacs/chownr |
| chownr | 2.0.0 | ISC | runtime | https://github.com/isaacs/chownr |
| color-support | 1.1.3 | ISC | runtime | https://github.com/isaacs/color-support |
| concat-map | 0.0.1 | MIT | runtime | https://github.com/substack/node-concat-map |
| concat-stream | 1.6.2 | MIT | runtime | http://github.com/maxogden/concat-stream |
| console-control-strings | 1.1.0 | ISC | runtime | https://github.com/iarna/console-control-strings |
| content-disposition | 0.5.4 | MIT | runtime | https://github.com/jshttp/content-disposition |
| content-type | 1.0.5 | MIT | runtime | https://github.com/jshttp/content-type |
| cookie | 0.7.2 | MIT | runtime | https://github.com/jshttp/cookie |
| cookie-signature | 1.0.7 | MIT | runtime | https://github.com/visionmedia/node-cookie-signature |
| core-js | 3.48.0 | MIT | runtime | https://github.com/zloirock/core-js |
| core-util-is | 1.0.3 | MIT | runtime | https://github.com/isaacs/core-util-is |
| cors | 2.8.6 | MIT | runtime | https://github.com/expressjs/cors |
| crelt | 1.0.6 | MIT | runtime | https://github.com/marijnh/crelt |
| css-line-break | 2.1.0 | MIT | runtime | https://github.com/niklasvh/css-line-break |
| debug | 2.6.9 | MIT | runtime | https://github.com/visionmedia/debug |
| debug | 4.4.3 | MIT | runtime | https://github.com/debug-js/debug |
| decompress-response | 6.0.0 | MIT | runtime | https://github.com/sindresorhus/decompress-response |
| deep-extend | 0.6.0 | MIT | runtime | https://github.com/unclechu/node-deep-extend |
| delegates | 1.0.0 | MIT | runtime | https://github.com/visionmedia/node-delegates |
| depd | 2.0.0 | MIT | runtime | https://github.com/dougwilson/nodejs-depd |
| destroy | 1.2.0 | MIT | runtime | https://github.com/stream-utils/destroy |
| detect-libc | 2.1.2 | Apache-2.0 | runtime | https://github.com/lovell/detect-libc |
| dingbat-to-unicode | 1.0.1 | BSD-2-Clause | runtime | https://github.com/mwilliamson/dingbat-to-unicode |
| dompurify | 3.3.3 | (MPL-2.0 OR Apache-2.0) | runtime | https://github.com/cure53/DOMPurify |
| dotenv | 16.6.1 | BSD-2-Clause | runtime | https://github.com/motdotla/dotenv |
| drizzle-kit | 0.30.6 | MIT | dev | https://github.com/drizzle-team/drizzle-orm |
| drizzle-orm | 0.38.4 | Apache-2.0 | runtime | https://github.com/drizzle-team/drizzle-orm |
| duck | 0.1.12 | BSD | runtime | https://github.com/mwilliamson/duck.js |
| dunder-proto | 1.0.1 | MIT | runtime | https://github.com/es-shims/dunder-proto |
| ecdsa-sig-formatter | 1.0.11 | Apache-2.0 | runtime | https://github.com/Brightspace/node-ecdsa-sig-formatter |
| ee-first | 1.1.1 | MIT | runtime | https://github.com/jonathanong/ee-first |
| emoji-regex | 8.0.0 | MIT | runtime | https://github.com/mathiasbynens/emoji-regex |
| encodeurl | 2.0.0 | MIT | runtime | https://github.com/pillarjs/encodeurl |
| end-of-stream | 1.4.5 | MIT | runtime | https://github.com/mafintosh/end-of-stream |
| entities | 4.5.0 | BSD-2-Clause | runtime | https://github.com/fb55/entities |
| env-paths | 3.0.0 | MIT | dev | https://github.com/sindresorhus/env-paths |
| es-define-property | 1.0.1 | MIT | runtime | https://github.com/ljharb/es-define-property |
| es-errors | 1.3.0 | MIT | runtime | https://github.com/ljharb/es-errors |
| es-object-atoms | 1.1.1 | MIT | runtime | https://github.com/ljharb/es-object-atoms |
| esbuild | 0.18.20 | MIT | dev | https://github.com/evanw/esbuild |
| esbuild | 0.19.12 | MIT | dev | https://github.com/evanw/esbuild |
| esbuild | 0.27.4 | MIT | dev | https://github.com/evanw/esbuild |
| esbuild-register | 3.6.0 | MIT | dev | https://www.npmjs.com/package/esbuild-register |
| escape-html | 1.0.3 | MIT | runtime | https://github.com/component/escape-html |
| escape-string-regexp | 4.0.0 | MIT | runtime | https://github.com/sindresorhus/escape-string-regexp |
| etag | 1.8.1 | MIT | runtime | https://github.com/jshttp/etag |
| expand-template | 2.0.3 | (MIT OR WTFPL) | runtime | https://github.com/ralphtheninja/expand-template |
| express | 4.22.1 | MIT | runtime | https://github.com/expressjs/express |
| fast-png | 6.4.0 | MIT | runtime | https://github.com/image-js/fast-png |
| fflate | 0.8.2 | MIT | runtime | https://github.com/101arrowz/fflate |
| finalhandler | 1.3.2 | MIT | runtime | https://github.com/pillarjs/finalhandler |
| forwarded | 0.2.0 | MIT | runtime | https://github.com/jshttp/forwarded |
| fresh | 0.5.2 | MIT | runtime | https://github.com/jshttp/fresh |
| fs-constants | 1.0.0 | MIT | runtime | https://github.com/mafintosh/fs-constants |
| fs-minipass | 2.1.0 | ISC | runtime | https://github.com/npm/fs-minipass |
| fs.realpath | 1.0.0 | ISC | runtime | https://github.com/isaacs/fs.realpath |
| fsevents | 2.3.3 | MIT | dev | https://github.com/fsevents/fsevents |
| function-bind | 1.1.2 | MIT | runtime | https://github.com/Raynos/function-bind |
| gauge | 3.0.2 | ISC | runtime | https://github.com/iarna/gauge |
| gel | 2.2.0 | Apache-2.0 | dev | https://github.com/geldata/gel-js |
| get-intrinsic | 1.3.0 | MIT | runtime | https://github.com/ljharb/get-intrinsic |
| get-proto | 1.0.1 | MIT | runtime | https://github.com/ljharb/get-proto |
| get-tsconfig | 4.13.6 | MIT | dev | https://github.com/privatenumber/get-tsconfig |
| github-from-package | 0.0.0 | MIT | runtime | https://github.com/substack/github-from-package |
| glob | 7.2.3 | ISC | runtime | https://github.com/isaacs/node-glob |
| gopd | 1.2.0 | MIT | runtime | https://github.com/ljharb/gopd |
| has-symbols | 1.1.0 | MIT | runtime | https://github.com/inspect-js/has-symbols |
| has-unicode | 2.0.1 | ISC | runtime | https://github.com/iarna/has-unicode |
| hasown | 2.0.2 | MIT | runtime | https://github.com/inspect-js/hasOwn |
| html2canvas | 1.4.1 | MIT | runtime | https://github.com/niklasvh/html2canvas |
| http-errors | 2.0.1 | MIT | runtime | https://github.com/jshttp/http-errors |
| https-proxy-agent | 5.0.1 | MIT | runtime | https://github.com/TooTallNate/node-https-proxy-agent |
| iconv-lite | 0.4.24 | MIT | runtime | https://github.com/ashtuchkin/iconv-lite |
| ieee754 | 1.2.1 | BSD-3-Clause | runtime | https://github.com/feross/ieee754 |
| immediate | 3.0.6 | MIT | runtime | https://github.com/calvinmetcalf/immediate |
| inflight | 1.0.6 | ISC | runtime | https://github.com/npm/inflight |
| inherits | 2.0.4 | ISC | runtime | https://github.com/isaacs/inherits |
| ini | 1.3.8 | ISC | runtime | https://github.com/isaacs/ini |
| iobuffer | 5.4.0 | MIT | runtime | https://github.com/image-js/iobuffer |
| ipaddr.js | 1.9.1 | MIT | runtime | https://github.com/whitequark/ipaddr.js |
| is-fullwidth-code-point | 3.0.0 | MIT | runtime | https://github.com/sindresorhus/is-fullwidth-code-point |
| isarray | 1.0.0 | MIT | runtime | https://github.com/juliangruber/isarray |
| isexe | 3.1.5 | BlueOak-1.0.0 | dev | https://github.com/isaacs/isexe |
| isomorphic.js | 0.2.5 | MIT | runtime | https://github.com/dmonad/isomorphic.js |
| jsonwebtoken | 9.0.3 | MIT | runtime | https://github.com/auth0/node-jsonwebtoken |
| jspdf | 4.2.0 | MIT | runtime | https://github.com/parallax/jsPDF |
| jszip | 3.10.1 | (MIT OR GPL-3.0-or-later) | runtime | https://github.com/Stuk/jszip |
| jwa | 2.0.1 | MIT | runtime | https://github.com/brianloveswords/node-jwa |
| jws | 4.0.1 | MIT | runtime | https://github.com/brianloveswords/node-jws |
| kleur | 4.1.5 | MIT | runtime | https://github.com/lukeed/kleur |
| lib0 | 0.2.117 | MIT | runtime | https://github.com/dmonad/lib0 |
| lie | 3.3.0 | MIT | runtime | https://github.com/calvinmetcalf/lie |
| linkify-it | 5.0.0 | MIT | runtime | https://github.com/markdown-it/linkify-it |
| linkifyjs | 4.3.2 | MIT | runtime | https://github.com/nfrasser/linkifyjs |
| lodash.includes | 4.3.0 | MIT | runtime | https://github.com/lodash/lodash |
| lodash.isboolean | 3.0.3 | MIT | runtime | https://github.com/lodash/lodash |
| lodash.isinteger | 4.0.4 | MIT | runtime | https://github.com/lodash/lodash |
| lodash.isnumber | 3.0.3 | MIT | runtime | https://github.com/lodash/lodash |
| lodash.isplainobject | 4.0.6 | MIT | runtime | https://github.com/lodash/lodash |
| lodash.isstring | 4.0.1 | MIT | runtime | https://github.com/lodash/lodash |
| lodash.once | 4.1.1 | MIT | runtime | https://github.com/lodash/lodash |
| lop | 0.4.2 | BSD-2-Clause | runtime | https://github.com/mwilliamson/lop |
| make-dir | 3.1.0 | MIT | runtime | https://github.com/sindresorhus/make-dir |
| mammoth | 1.12.0 | BSD-2-Clause | runtime | https://github.com/mwilliamson/mammoth.js |
| markdown-it | 14.1.1 | MIT | runtime | https://github.com/markdown-it/markdown-it |
| math-intrinsics | 1.1.0 | MIT | runtime | https://github.com/es-shims/math-intrinsics |
| mdurl | 2.0.0 | MIT | runtime | https://github.com/markdown-it/mdurl |
| media-typer | 0.3.0 | MIT | runtime | https://github.com/jshttp/media-typer |
| merge-descriptors | 1.0.3 | MIT | runtime | https://github.com/sindresorhus/merge-descriptors |
| methods | 1.1.2 | MIT | runtime | https://github.com/jshttp/methods |
| mime | 1.6.0 | MIT | runtime | https://github.com/broofa/node-mime |
| mime-db | 1.52.0 | MIT | runtime | https://github.com/jshttp/mime-db |
| mime-types | 2.1.35 | MIT | runtime | https://github.com/jshttp/mime-types |
| mimic-response | 3.1.0 | MIT | runtime | https://github.com/sindresorhus/mimic-response |
| minimatch | 3.1.5 | ISC | runtime | https://github.com/isaacs/minimatch |
| minimist | 1.2.8 | MIT | runtime | https://github.com/minimistjs/minimist |
| minipass | 3.3.6 | ISC | runtime | https://github.com/isaacs/minipass |
| minipass | 5.0.0 | ISC | runtime | https://github.com/isaacs/minipass |
| minizlib | 2.1.2 | MIT | runtime | https://github.com/isaacs/minizlib |
| mkdirp | 0.5.6 | MIT | runtime | https://github.com/substack/node-mkdirp |
| mkdirp | 1.0.4 | MIT | runtime | https://github.com/isaacs/node-mkdirp |
| mkdirp-classic | 0.5.3 | MIT | runtime | https://github.com/mafintosh/mkdirp-classic |
| ms | 2.0.0 | MIT | runtime | https://github.com/zeit/ms |
| ms | 2.1.3 | MIT | runtime | https://github.com/vercel/ms |
| multer | 1.4.5-lts.2 | MIT | runtime | https://github.com/expressjs/multer |
| napi-build-utils | 2.0.0 | MIT | runtime | https://github.com/inspiredware/napi-build-utils |
| negotiator | 0.6.3 | MIT | runtime | https://github.com/jshttp/negotiator |
| node-abi | 3.88.0 | MIT | runtime | https://github.com/electron/node-abi |
| node-addon-api | 5.1.0 | MIT | runtime | https://github.com/nodejs/node-addon-api |
| node-addon-api | 7.1.1 | MIT | runtime | https://github.com/nodejs/node-addon-api |
| node-fetch | 2.7.0 | MIT | runtime | https://github.com/bitinn/node-fetch |
| nodemailer | 8.0.4 | MIT-0 | runtime | https://github.com/nodemailer/nodemailer |
| nopt | 5.0.0 | ISC | runtime | https://github.com/npm/nopt |
| npmlog | 5.0.1 | ISC | runtime | https://github.com/npm/npmlog |
| object-assign | 4.1.1 | MIT | runtime | https://github.com/sindresorhus/object-assign |
| object-inspect | 1.13.4 | MIT | runtime | https://github.com/inspect-js/object-inspect |
| on-finished | 2.4.1 | MIT | runtime | https://github.com/jshttp/on-finished |
| once | 1.4.0 | ISC | runtime | https://github.com/isaacs/once |
| option | 0.2.4 | BSD-2-Clause | runtime | https://github.com/mwilliamson/node-options |
| orderedmap | 2.1.1 | MIT | runtime | https://github.com/marijnh/orderedmap |
| pako | 1.0.11 | (MIT AND Zlib) | runtime | https://github.com/nodeca/pako |
| pako | 2.1.0 | (MIT AND Zlib) | runtime | https://github.com/nodeca/pako |
| parseurl | 1.3.3 | MIT | runtime | https://github.com/pillarjs/parseurl |
| path-is-absolute | 1.0.1 | MIT | runtime | https://github.com/sindresorhus/path-is-absolute |
| path-to-regexp | 0.1.12 | MIT | runtime | https://github.com/pillarjs/path-to-regexp |
| pdf-parse | 2.4.5 | Apache-2.0 | runtime | https://github.com/mehmet-kozan/pdf-parse |
| pdfjs-dist | 5.4.296 | Apache-2.0 | runtime | https://github.com/mozilla/pdf.js |
| performance-now | 2.1.0 | MIT | runtime | https://github.com/braveg1rl/performance-now |
| pg | 8.20.0 | MIT | runtime | https://github.com/brianc/node-postgres |
| pg-cloudflare | 1.3.0 | MIT | runtime | https://github.com/brianc/node-postgres |
| pg-connection-string | 2.12.0 | MIT | runtime | https://github.com/brianc/node-postgres |
| pg-int8 | 1.0.1 | ISC | runtime | https://github.com/charmander/pg-int8 |
| pg-pool | 3.13.0 | MIT | runtime | https://github.com/brianc/node-postgres |
| pg-protocol | 1.13.0 | MIT | runtime | https://github.com/brianc/node-postgres |
| pg-types | 2.2.0 | MIT | runtime | https://github.com/brianc/node-pg-types |
| pgpass | 1.0.5 | MIT | runtime | https://github.com/hoegaarden/pgpass |
| postgres-array | 2.0.0 | MIT | runtime | https://github.com/bendrucker/postgres-array |
| postgres-bytea | 1.0.1 | MIT | runtime | https://github.com/bendrucker/postgres-bytea |
| postgres-date | 1.0.7 | MIT | runtime | https://github.com/bendrucker/postgres-date |
| postgres-interval | 1.2.0 | MIT | runtime | https://github.com/bendrucker/postgres-interval |
| prebuild-install | 7.1.3 | MIT | runtime | https://github.com/prebuild/prebuild-install |
| process-nextick-args | 2.0.1 | MIT | runtime | https://github.com/calvinmetcalf/process-nextick-args |
| prosemirror-changeset | 2.4.0 | MIT | runtime | https://github.com/prosemirror/prosemirror-changeset |
| prosemirror-collab | 1.3.1 | MIT | runtime | https://github.com/prosemirror/prosemirror-collab |
| prosemirror-commands | 1.7.1 | MIT | runtime | https://github.com/prosemirror/prosemirror-commands |
| prosemirror-dropcursor | 1.8.2 | MIT | runtime | https://github.com/prosemirror/prosemirror-dropcursor |
| prosemirror-gapcursor | 1.4.1 | MIT | runtime | https://github.com/prosemirror/prosemirror-gapcursor |
| prosemirror-history | 1.5.0 | MIT | runtime | https://github.com/prosemirror/prosemirror-history |
| prosemirror-inputrules | 1.5.1 | MIT | runtime | https://github.com/prosemirror/prosemirror-inputrules |
| prosemirror-keymap | 1.2.3 | MIT | runtime | https://github.com/prosemirror/prosemirror-keymap |
| prosemirror-markdown | 1.13.4 | MIT | runtime | https://github.com/prosemirror/prosemirror-markdown |
| prosemirror-menu | 1.3.0 | MIT | runtime | https://github.com/prosemirror/prosemirror-menu |
| prosemirror-model | 1.25.4 | MIT | runtime | https://github.com/prosemirror/prosemirror-model |
| prosemirror-schema-basic | 1.2.4 | MIT | runtime | https://github.com/prosemirror/prosemirror-schema-basic |
| prosemirror-schema-list | 1.5.1 | MIT | runtime | https://github.com/prosemirror/prosemirror-schema-list |
| prosemirror-state | 1.4.4 | MIT | runtime | https://github.com/prosemirror/prosemirror-state |
| prosemirror-tables | 1.8.5 | MIT | runtime | https://github.com/ProseMirror/prosemirror-tables |
| prosemirror-trailing-node | 3.0.0 | MIT | runtime | https://github.com/remirror/remirror |
| prosemirror-transform | 1.11.0 | MIT | runtime | https://github.com/prosemirror/prosemirror-transform |
| prosemirror-view | 1.41.7 | MIT | runtime | https://github.com/prosemirror/prosemirror-view |
| proxy-addr | 2.0.7 | MIT | runtime | https://github.com/jshttp/proxy-addr |
| pump | 3.0.4 | MIT | runtime | https://github.com/mafintosh/pump |
| punycode.js | 2.3.1 | MIT | runtime | https://github.com/mathiasbynens/punycode.js |
| qs | 6.14.2 | BSD-3-Clause | runtime | https://github.com/ljharb/qs |
| raf | 3.4.1 | MIT | runtime | https://github.com/chrisdickinson/raf |
| range-parser | 1.2.1 | MIT | runtime | https://github.com/jshttp/range-parser |
| raw-body | 2.5.3 | MIT | runtime | https://github.com/stream-utils/raw-body |
| rc | 1.2.8 | (BSD-2-Clause OR MIT OR Apache-2.0) | runtime | https://github.com/dominictarr/rc |
| readable-stream | 2.3.8 | MIT | runtime | https://github.com/nodejs/readable-stream |
| readable-stream | 3.6.2 | MIT | runtime | https://github.com/nodejs/readable-stream |
| regenerator-runtime | 0.13.11 | MIT | runtime | https://github.com/facebook/regenerator/tree/main/packages/runtime |
| resolve-pkg-maps | 1.0.0 | MIT | dev | https://github.com/privatenumber/resolve-pkg-maps |
| rgbcolor | 1.0.1 | MIT OR SEE LICENSE IN FEEL-FREE.md | runtime | https://github.com/yetzt/node-rgbcolor |
| rimraf | 3.0.2 | ISC | runtime | https://github.com/isaacs/rimraf |
| rope-sequence | 1.3.4 | MIT | runtime | https://github.com/marijnh/rope-sequence |
| safe-buffer | 5.1.2 | MIT | runtime | https://github.com/feross/safe-buffer |
| safe-buffer | 5.2.1 | MIT | runtime | https://github.com/feross/safe-buffer |
| safer-buffer | 2.1.2 | MIT | runtime | https://github.com/ChALkeR/safer-buffer |
| semver | 6.3.1 | ISC | runtime | https://github.com/npm/node-semver |
| semver | 7.7.4 | ISC | runtime | https://github.com/npm/node-semver |
| send | 0.19.2 | MIT | runtime | https://github.com/pillarjs/send |
| serve-static | 1.16.3 | MIT | runtime | https://github.com/expressjs/serve-static |
| set-blocking | 2.0.0 | ISC | runtime | https://github.com/yargs/set-blocking |
| setimmediate | 1.0.5 | MIT | runtime | https://github.com/YuzuJS/setImmediate |
| setprototypeof | 1.2.0 | ISC | runtime | https://github.com/wesleytodd/setprototypeof |
| sharp | 0.34.5 | Apache-2.0 | runtime | https://github.com/lovell/sharp |
| shell-quote | 1.8.3 | MIT | dev | http://github.com/ljharb/shell-quote |
| side-channel | 1.1.0 | MIT | runtime | https://github.com/ljharb/side-channel |
| side-channel-list | 1.0.0 | MIT | runtime | https://github.com/ljharb/side-channel-list |
| side-channel-map | 1.0.1 | MIT | runtime | https://github.com/ljharb/side-channel-map |
| side-channel-weakmap | 1.0.2 | MIT | runtime | https://github.com/ljharb/side-channel-weakmap |
| signal-exit | 3.0.7 | ISC | runtime | https://github.com/tapjs/signal-exit |
| simple-concat | 1.0.1 | MIT | runtime | https://github.com/feross/simple-concat |
| simple-get | 4.0.1 | MIT | runtime | https://github.com/feross/simple-get |
| source-map | 0.6.1 | BSD-3-Clause | dev | http://github.com/mozilla/source-map |
| source-map-support | 0.5.21 | MIT | dev | https://github.com/evanw/node-source-map-support |
| split2 | 4.2.0 | ISC | runtime | https://github.com/mcollina/split2 |
| sprintf-js | 1.0.3 | BSD-3-Clause | runtime | https://github.com/alexei/sprintf.js |
| stackblur-canvas | 2.7.0 | MIT | runtime | https://github.com/flozz/StackBlur |
| statuses | 2.0.2 | MIT | runtime | https://github.com/jshttp/statuses |
| streamsearch | 1.1.0 | MIT | runtime | http://github.com/mscdex/streamsearch |
| string_decoder | 1.1.1 | MIT | runtime | https://github.com/nodejs/string_decoder |
| string-width | 4.2.3 | MIT | runtime | https://github.com/sindresorhus/string-width |
| strip-ansi | 6.0.1 | MIT | runtime | https://github.com/chalk/strip-ansi |
| strip-json-comments | 2.0.1 | MIT | runtime | https://github.com/sindresorhus/strip-json-comments |
| svg-pathdata | 6.0.3 | MIT | runtime | https://github.com/nfroidure/svg-pathdata |
| tar | 6.2.1 | ISC | runtime | https://github.com/isaacs/node-tar |
| tar-fs | 2.1.4 | MIT | runtime | https://github.com/mafintosh/tar-fs |
| tar-stream | 2.2.0 | MIT | runtime | https://github.com/mafintosh/tar-stream |
| text-segmentation | 1.0.3 | MIT | runtime | https://github.com/niklasvh/text-segmentation |
| toidentifier | 1.0.1 | MIT | runtime | https://github.com/component/toidentifier |
| tr46 | 0.0.3 | MIT | runtime | https://github.com/Sebmaster/tr46.js |
| tslib | 2.8.1 | 0BSD | runtime | https://github.com/Microsoft/tslib |
| tsx | 4.21.0 | MIT | dev | https://github.com/privatenumber/tsx |
| tunnel-agent | 0.6.0 | Apache-2.0 | runtime | https://github.com/mikeal/tunnel-agent |
| type-is | 1.6.18 | MIT | runtime | https://github.com/jshttp/type-is |
| typedarray | 0.0.6 | MIT | runtime | https://github.com/substack/typedarray |
| typescript | 5.9.3 | Apache-2.0 | dev | https://github.com/microsoft/TypeScript |
| uc.micro | 2.1.0 | MIT | runtime | https://github.com/markdown-it/uc.micro |
| underscore | 1.13.8 | MIT | runtime | https://github.com/jashkenas/underscore |
| undici-types | 7.18.2 | MIT | dev | https://github.com/nodejs/undici |
| unpipe | 1.0.0 | MIT | runtime | https://github.com/stream-utils/unpipe |
| util-deprecate | 1.0.2 | MIT | runtime | https://github.com/TooTallNate/util-deprecate |
| utils-merge | 1.0.1 | MIT | runtime | https://github.com/jaredhanson/utils-merge |
| utrie | 1.0.2 | MIT | runtime | https://github.com/niklasvh/utrie |
| uuid | 11.1.0 | MIT | runtime | https://github.com/uuidjs/uuid |
| vary | 1.1.2 | MIT | runtime | https://github.com/jshttp/vary |
| w3c-keyname | 2.2.8 | MIT | runtime | https://github.com/marijnh/w3c-keyname |
| webidl-conversions | 3.0.1 | BSD-2-Clause | runtime | https://github.com/jsdom/webidl-conversions |
| whatwg-url | 5.0.0 | MIT | runtime | https://github.com/jsdom/whatwg-url |
| which | 4.0.0 | ISC | dev | https://github.com/npm/node-which |
| wide-align | 1.1.5 | ISC | runtime | https://github.com/iarna/wide-align |
| wrappy | 1.0.2 | ISC | runtime | https://github.com/npm/wrappy |
| ws | 8.19.0 | MIT | runtime | https://github.com/websockets/ws |
| xmlbuilder | 10.1.1 | MIT | runtime | https://github.com/oozcitak/xmlbuilder-js |
| xtend | 4.0.2 | MIT | runtime | https://github.com/Raynos/xtend |
| y-prosemirror | 1.3.7 | MIT | runtime | https://github.com/yjs/y-prosemirror |
| y-protocols | 1.0.7 | MIT | runtime | https://github.com/yjs/y-protocols |
| yallist | 4.0.0 | ISC | runtime | https://github.com/isaacs/yallist |
| yjs | 13.6.29 | MIT | runtime | https://github.com/yjs/yjs |
| zod | 3.25.76 | MIT | runtime | https://github.com/colinhacks/zod |

## Shared types (`shared/`)

Shared TypeScript types; build-time only.

| Package | Version | License | Scope | URL |
|---------|---------|---------|-------|-----|
| typescript | 5.9.3 | Apache-2.0 | dev | https://github.com/microsoft/TypeScript |

## Repository root

Workspace tooling and a few editor libraries used by the discontinued web client.

| Package | Version | License | Scope | URL |
|---------|---------|---------|-------|-----|
| @tiptap/y-tiptap | 3.0.2 | MIT | runtime | https://github.com/ueberdosis/y-tiptap |
| ansi-regex | 5.0.1 | MIT | dev | https://github.com/chalk/ansi-regex |
| ansi-styles | 4.3.0 | MIT | dev | https://github.com/chalk/ansi-styles |
| chalk | 4.1.2 | MIT | dev | https://github.com/chalk/chalk |
| cliui | 8.0.1 | ISC | dev | https://github.com/yargs/cliui |
| color-convert | 2.0.1 | MIT | dev | https://github.com/Qix-/color-convert |
| color-name | 1.1.4 | MIT | dev | https://github.com/colorjs/color-name |
| concurrently | 9.2.1 | MIT | dev | https://github.com/open-cli-tools/concurrently |
| emoji-regex | 8.0.0 | MIT | dev | https://github.com/mathiasbynens/emoji-regex |
| escalade | 3.2.0 | MIT | dev | https://github.com/lukeed/escalade |
| get-caller-file | 2.0.5 | ISC | dev | https://github.com/stefanpenner/get-caller-file |
| has-flag | 4.0.0 | MIT | dev | https://github.com/sindresorhus/has-flag |
| is-fullwidth-code-point | 3.0.0 | MIT | dev | https://github.com/sindresorhus/is-fullwidth-code-point |
| isomorphic.js | 0.2.5 | MIT | runtime | https://github.com/dmonad/isomorphic.js |
| lib0 | 0.2.117 | MIT | runtime | https://github.com/dmonad/lib0 |
| orderedmap | 2.1.1 | MIT | runtime | https://github.com/marijnh/orderedmap |
| prosemirror-model | 1.25.4 | MIT | runtime | https://github.com/prosemirror/prosemirror-model |
| prosemirror-state | 1.4.4 | MIT | runtime | https://github.com/prosemirror/prosemirror-state |
| prosemirror-transform | 1.11.0 | MIT | runtime | https://github.com/prosemirror/prosemirror-transform |
| prosemirror-view | 1.41.7 | MIT | runtime | https://github.com/prosemirror/prosemirror-view |
| require-directory | 2.1.1 | MIT | dev | https://github.com/troygoode/node-require-directory |
| rxjs | 7.8.2 | Apache-2.0 | dev | https://github.com/reactivex/rxjs |
| shell-quote | 1.8.3 | MIT | dev | http://github.com/ljharb/shell-quote |
| string-width | 4.2.3 | MIT | dev | https://github.com/sindresorhus/string-width |
| strip-ansi | 6.0.1 | MIT | dev | https://github.com/chalk/strip-ansi |
| supports-color | 7.2.0 | MIT | dev | https://github.com/chalk/supports-color |
| supports-color | 8.1.1 | MIT | dev | https://github.com/chalk/supports-color |
| tree-kill | 1.2.2 | MIT | dev | https://github.com/pkrumins/node-tree-kill |
| tslib | 2.8.1 | 0BSD | dev | https://github.com/Microsoft/tslib |
| wrap-ansi | 7.0.0 | MIT | dev | https://github.com/chalk/wrap-ansi |
| y-protocols | 1.0.7 | MIT | runtime | https://github.com/yjs/y-protocols |
| y18n | 5.0.8 | ISC | dev | https://github.com/yargs/y18n |
| yargs | 17.7.2 | MIT | dev | https://github.com/yargs/yargs |
| yargs-parser | 21.1.1 | ISC | dev | https://github.com/yargs/yargs-parser |
