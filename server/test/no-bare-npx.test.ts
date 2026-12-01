/**
 * No script, package script or Dockerfile runs a bare `npx <package>`: when the package is not
 * installed npx downloads it from the registry without asking (`npx tsc` without TypeScript
 * fetched the junk package "tsc"). A script names the local binary (./node_modules/.bin/…) or
 * uses `npx --no` / `npx --offline`, which never install. A comment line is not code and is
 * not judged (the run instructions in this repository's comments say `npx --no` all the same).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ALLOWED = new Set(['--no', '--no-install', '--offline']);

/** Every `npx <word>` on a line whose word is not one of the flags that never install. */
export function bareNpx(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split('\n')) {
    if (/^\s*(#|\/\/|\*|\/\*)/.test(line)) continue;
    const words = line.replace(/["',\[\]]/g, ' ');
    for (const match of words.matchAll(/(?:^|[^A-Za-z0-9_./-])npx\s+(\S+)/g)) {
      if (!ALLOWED.has(match[1])) found.push(line.trim());
    }
  }
  return found;
}

function files(): string[] {
  const out: string[] = [];
  const add = (dir: string, keep: (name: string) => boolean) => {
    const full = path.join(REPO, dir);
    if (!fs.existsSync(full)) return;
    for (const name of fs.readdirSync(full)) if (keep(name) && fs.statSync(path.join(full, name)).isFile()) out.push(path.join(dir, name));
  };
  add('scripts', () => true);
  add('server/scripts', () => true);
  add('server/test', (name) => name.endsWith('.ts') && name !== 'no-bare-npx.test.ts');
  add('server/test/helpers', () => true);
  add('.github/workflows', () => true);
  for (const file of ['package.json', 'server/package.json', 'client/package.json', 'shared/package.json', 'server/Dockerfile', 'server/Dockerfile.production', 'client/Dockerfile', 'docker-compose.yml', 'compose.production.yml', 'compose.mac.yml']) {
    if (fs.existsSync(path.join(REPO, file))) out.push(file);
  }
  return out;
}

test('the rule finds a bare npx and lets the forms that never install through', () => {
  assert.deepEqual(bareNpx('cd server && npx tsc --noEmit'), ['cd server && npx tsc --noEmit']);
  assert.deepEqual(bareNpx('CMD ["npx", "vite", "--host"]'), ['CMD ["npx", "vite", "--host"]']);
  assert.deepEqual(bareNpx('"build": "npx drizzle-kit push"'), ['"build": "npx drizzle-kit push"']);
  assert.deepEqual(bareNpx('npx --no tsc && npx tsc'), ['npx --no tsc && npx tsc']);
  for (const fine of ['./node_modules/.bin/tsc --noEmit', 'npx --no tsc --noEmit', 'npx --offline tsc', 'CMD ["npx", "--no", "vite"]', 'snpx tsc', '# never npx tsc here', ' * Run: npx tsx scripts/x.ts', '// npx tsx']) {
    assert.deepEqual(bareNpx(fine), [], fine);
  }
});

test('no script, package script, Dockerfile or run instruction in the repository has a bare npx', () => {
  const found = files().flatMap((file) => bareNpx(fs.readFileSync(path.join(REPO, file), 'utf8')).map((line) => `${file}: ${line}`));
  assert.deepEqual(found, []);
});

test('the payload script uses the checkout\'s own TypeScript and turns npm\'s version check off', () => {
  const script = fs.readFileSync(path.join(REPO, 'server/scripts/build-standalone-payload.sh'), 'utf8');
  assert.match(script, /^\.\/node_modules\/\.bin\/tsc --outDir/m);
  assert.match(script, /node_modules\/\.bin\/tsc is missing/);
  assert.match(script, /^export NPM_CONFIG_UPDATE_NOTIFIER=false$/m);
  assert.match(script, /npm prune --omit=dev --ignore-scripts --offline/);
});
