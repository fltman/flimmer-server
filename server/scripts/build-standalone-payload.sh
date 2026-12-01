#!/bin/zsh
# Builds the server payload for the standalone Flimmer app: what the app's helper (Node) runs.
#
#   scripts/build-standalone-payload.sh <output-folder>
#
# The output is self-contained and unsigned:
#   <out>/dist/            compiled server (entry: dist/local/main.js), no source maps or .d.ts
#   <out>/migrations/      the SQL migrations the embedded database applies at start
#   <out>/package.json     (the version GET /health reports)
#   <out>/node_modules/    production dependencies only, pruned
#
# Pruned from node_modules: dev dependencies, tests and test data, docs, examples, source maps,
# TypeScript sources and declarations, and prebuilt binaries for other platforms.
# Never pruned: licence, notice, copying, patents and authors files, however they are spelled
# (`license.md` too): the app ships them beside each package (THIRD_PARTY_NOTICES.md names them).
# Kept on purpose: sharp + libvips, canvas, bcrypt, @napi-rs/canvas (pdf-parse needs it),
# @electric-sql/pglite.
#
# Signing is NOT done here. Every Mach-O in the payload (`.node`, `.dylib`, and node itself)
# must be signed individually with the app's identity before the app is sealed; the script
# lists them at the end. Works offline: it copies this checkout's node_modules and prunes.
set -euo pipefail
SERVER=${0:A:h:h}
OUT=${1:?usage: build-standalone-payload.sh <output-folder>}
# Nothing is fetched here: no npm version check (it asks the registry about npm@latest), the
# checkout's own TypeScript (never a bare `npx tsc`: without TypeScript installed npx fetches the
# package "tsc" from the registry, which is not TypeScript), `npm prune` offline without scripts.
export NPM_CONFIG_UPDATE_NOTIFIER=false
[[ -d "$SERVER/node_modules" ]] || { echo "error: $SERVER/node_modules is missing: the server's packages are not installed. Nothing is fetched from here; install them first (npm ci)." >&2; exit 1; }
[[ -x "$SERVER/node_modules/.bin/tsc" ]] || { echo "error: $SERVER/node_modules/.bin/tsc is missing: TypeScript is not installed in this checkout. Nothing is fetched from here." >&2; exit 1; }
[[ -e "$OUT" && -n "$(ls -A "$OUT" 2>/dev/null)" && ! -f "$OUT/.flimmer-payload" ]] && { echo "error: $OUT exists and is not a payload folder" >&2; exit 1; }
# Finder can drop a .DS_Store into the folder while it is being removed ("Directory not
# empty"); the second pass takes what the first one left.
rm -rf "$OUT" 2>/dev/null || rm -rf "$OUT"
mkdir -p "$OUT"; touch "$OUT/.flimmer-payload"
OUT=${OUT:A}

cd "$SERVER"
echo "== compile"
./node_modules/.bin/tsc --outDir "$OUT/dist" --sourceMap false --declaration false
cp package.json package-lock.json "$OUT/"
cp -R migrations "$OUT/migrations"

echo "== production dependencies"
cp -Rc node_modules "$OUT/node_modules" 2>/dev/null || cp -R node_modules "$OUT/node_modules"
(cd "$OUT" && npm prune --omit=dev --ignore-scripts --offline --no-audit --no-fund >/dev/null 2>&1)
rm -f "$OUT/package-lock.json"

echo "== prune"
NM="$OUT/node_modules"
rm -rf "$NM/.bin" "$NM/.package-lock.json" "$NM/.cache"
# Folders that are never loaded at run time.
find "$NM" -type d \( -name test -o -name tests -o -name __tests__ -o -name docs -o -name doc -o -name example -o -name examples \
  -o -name benchmark -o -name benchmarks -o -name .github -o -name coverage \) -prune -print0 | while IFS= read -r -d '' d; do
  # Keep a folder named like that only when a package's own code lives in it.
  case "$d" in */node_modules/*/lib/*|*/node_modules/*/dist/*|*/node_modules/*/src/*|*/node_modules/@*/*/lib/*|*/node_modules/@*/*/dist/*) continue ;; esac
  rm -rf "$d"
done
find "$NM" -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.cts' -o -name '*.d.mts' -o -name '*.ts' -o -name '*.tsbuildinfo' \
  -o -name '*.md' -o -name '*.markdown' -o -name 'CHANGELOG*' -o -name '.npmignore' -o -name '.eslintrc*' -o -name '.prettierrc*' \
  -o -name '*.c' -o -name '*.cc' -o -name '*.cpp' -o -name '*.h' -o -name '*.hpp' -o -name '*.gyp' -o -name '*.gypi' -o -name 'Makefile' -o -name '*.o' -o -name '*.a' \) \
  ! -iname 'licen[sc]e*' ! -iname 'notice*' ! -iname 'copying*' ! -iname 'third*party*' ! -iname 'patents*' ! -iname 'authors*' ! -iname 'unlicense*' -delete
# Native build leftovers (the built .node files are in build/Release).
find "$NM" -type d \( -path '*/build/Release/obj.target' -o -path '*/build/Release/.deps' -o -path '*/build/Release/obj' \) -prune -exec rm -rf {} +
# Prebuilt binaries for other platforms.
ARCH=$(uname -m); [[ $ARCH == x86_64 ]] && ARCH=x64
for d in "$NM"/@img/sharp-*(N) "$NM"/@napi-rs/canvas-*(N); do
  [[ -d "$d" ]] || continue
  case "${d:t}" in *darwin-$ARCH*) ;; *) rm -rf "$d" ;; esac
done
find "$NM" -type d -empty -delete

echo "== check: the payload loads its native add-ons and the embedded database"
(cd "$OUT" && node -e "
  const r = require('module').createRequire(process.cwd() + '/package.json');
  for (const m of ['sharp', 'canvas', 'bcrypt', '@napi-rs/canvas']) r(m);
  import(r.resolve('@electric-sql/pglite')).then(async ({ PGlite }) => { const d = await PGlite.create(); await d.query('select 1'); await d.close(); console.log('ok'); });
")

echo "== size"
du -sh "$OUT" "$OUT/dist" "$OUT/node_modules" | sed 's/^/  /'
du -sh "$NM"/* "$NM"/@*/* 2>/dev/null | sort -rh | head -12 | sed 's/^/  /'
echo "== Mach-O files to sign individually (next stage)"
find "$OUT" -type f \( -name '*.node' -o -name '*.dylib' \) | sed "s|$OUT/|  |"
