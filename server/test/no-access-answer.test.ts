/**
 * No role is 404, and only a role that is not enough is 403, read from the source:
 *
 *  - `not_a_member` is in no source file and not in error-codes.json: no route answers it;
 *  - every 403 the server writes in routes, services, lib, middleware, the live channels (yjs)
 *    and the policy is on the
 *    list below with its reason (a role that is not enough, or something that is not a
 *    membership at all), so a new 403 for "not a member" cannot slip in;
 *  - a route that checks a membership itself answers its absence with `noAccess` (the 404 of an
 *    id that does not exist), and `authorize` does the same for every target.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []);
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join('/');
/**
 * The code of a file without its comments, line numbers kept: block and `//` comments become
 * spaces; strings ('…', "…", `…`) are kept as they are, so a `/*` or `//` inside one is not a comment.
 */
function code(text: string): string[] {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (c === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
    } else if (c === "'" || c === '"' || c === '`') {
      let k = i + 1;
      while (k < text.length && text[k] !== c && !(c !== '`' && text[k] === '\n')) k += text[k] === '\\' ? 2 : 1;
      out += text.slice(i, k + 1);
      i = k + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out.split('\n');
}

// yjs: a channel's handshake answers no role with the 404 of a project that does not exist.
const SCANNED = ['routes', 'services', 'lib', 'middleware', 'yjs', 'policy.ts'].flatMap((p) => {
  const full = path.join(SRC, p);
  return fs.statSync(full).isDirectory() ? files(full) : [full];
});

/** Every 403 in the scanned source, by file and code, with why it is a 403 and not the 404 of no role. */
const ALLOWED_403: Record<string, string> = {
  'services/access.ts refusal': 'a member whose role does not allow the action (read_only, owner_required, admin_required)',
  'services/access.ts forbidden': 'ids that span several projects or workspaces: reached only with a role in all of them',
  'routes/projects.ts forbidden': 'a workspace viewer who creates a project (the workspace is theirs)',
  'routes/projects.ts owner_required': 'the project trash for its editors and viewers, and its members routes for a non-owner member',
  'routes/analytics.ts refusal': 'a workspace viewer on the per-user numbers',
  'routes/settings.ts refusal': 'a workspace viewer on the credits',
  'routes/settings.ts admin_required': 'a workspace editor or viewer on its settings, keys and members',
  'routes/share.ts owner_required': 'a project member who neither made the link nor owns the project',
  'routes/share.ts admin_required': 'a workspace editor or viewer on all the links at once (the policy answers no role with the 404 first)',
  'routes/share.ts wrong_password': 'the share link\'s password: who has the link knows it is there',
  'routes/assets.ts refusal': 'a workspace viewer asking for a paid analysis',
  'routes/comments.ts own_comments_only': 'a member changing another\'s comment',
  'routes/templates.ts forbidden': 'a workspace viewer applying a template',
  'routes/custom-models.ts admin_required': 'a workspace editor or viewer on its custom models',
  'routes/export-presets.ts builtin_preset': 'a built-in preset is never changed',
  'routes/comfyui.ts server_admin_required': 'the server\'s own ComfyUI bridge, not a membership',
  'routes/missing-media.ts server_admin_required': 'the whole server\'s report, not a membership',
  'routes/auth.ts registration_closed': 'registration, not a membership',
  'routes/auth.ts email_reserved': 'registration, not a membership',
  'services/invites.ts admin_required': 'a workspace member who may not invite',
  'services/invites.ts invite_email_mismatch': 'the invite link\'s address, not a membership',
  'lib/provider-offer.ts provider_not_offered': 'a provider this server does not offer, not a membership',
  'services/fetch-home.ts provider': 'a 403 another server answered us, read, not written',
  'services/fal-storage.ts provider': 'a 403 fal answered us, read, not written',
  'services/ai/hedra.ts provider': 'a 403 Hedra answered us, read, not written',
};

function found403(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const file of SCANNED) {
    const lines = code(fs.readFileSync(file, 'utf8'));
    lines.forEach((line, i) => {
      if (!/\b403\b/.test(line)) return;
      let what: string;
      if (/status\s*===\s*403|\.status === 401 \|\| res\.status === 403/.test(line)) what = 'provider';
      else if (/refusal\(/.test(line)) what = 'refusal';
      else {
        // The code is the first quoted lower-case word after the 403 (the text before it, if any, is not one).
        const m = /\b403\b.*?'([a-z_]+)'/.exec(line);
        what = m?.[1] ?? `unread: ${line.trim()}`;
      }
      const key = `${rel(file)} ${what}`;
      out.set(key, [...(out.get(key) ?? []), `${rel(file)}:${i + 1}`]);
    });
  }
  return out;
}

test('not_a_member is answered nowhere and listed nowhere', () => {
  for (const file of files(SRC)) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /['"]not_a_member['"]/, rel(file));
  }
  const codes = JSON.parse(fs.readFileSync(path.join(SRC, 'lib/error-codes.json'), 'utf8'));
  assert.equal('not_a_member' in codes, false);
});

test('every 403 the server writes is on the list, with its reason', () => {
  const seen = found403();
  for (const [key, where] of seen) {
    assert.ok(ALLOWED_403[key], `a 403 that is not on the list (a missing role is noAccess, the 404): ${key} at ${where.join(', ')}`);
  }
  // And the list names nothing that is gone (so it stays the truth).
  for (const key of Object.keys(ALLOWED_403)) assert.ok(seen.has(key), `on the list but not in the source: ${key}`);
});

test('a missing role is answered with noAccess, in authorize and in every route that checks itself', () => {
  const access = fs.readFileSync(path.join(SRC, 'services/access.ts'), 'utf8');
  const noAccessBody = /export function noAccess\(res: Answering\): void \{\n\s*fail\(res, 404, 'not_found', 'Not found'\);\n\}/;
  assert.match(access, noAccessBody, 'noAccess writes the 404 of an id that does not exist');
  const authorize = access.slice(access.indexOf('export function authorize('), access.indexOf('export function commentTarget('));
  assert.ok(authorize.length > 0);
  // The unknown id and every missing role go through the one function.
  assert.equal((authorize.match(/if \(!role\) \{ noAccess\(res\); return; \}/g) ?? []).length, 3);
  assert.match(authorize, /if \(scopeId === undefined\) \{ noAccess\(res\); return; \}/);
  assert.doesNotMatch(authorize, /fail\(res, 404/, 'no 404 of its own beside noAccess');

  for (const file of files(path.join(SRC, 'routes'))) {
    const lines = code(fs.readFileSync(file, 'utf8'));
    lines.forEach((line, i) => {
      if (!/if \(!(member|membership)\)/.test(line)) return;
      const block = lines.slice(i, i + 4).join('\n');
      if (/return (null|false|undefined);/.test(block)) return; // a helper, not an answer
      assert.match(block, /noAccess\(res\)/, `${rel(file)}:${i + 1}: a missing membership answers with noAccess`);
      assert.doesNotMatch(block.split('noAccess')[0], /fail(With)?\(res/, `${rel(file)}:${i + 1}`);
    });
  }
});
