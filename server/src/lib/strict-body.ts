/**
 * AN UNKNOWN FIELD IS REFUSED BY NAME, NEVER SILENTLY DROPPED.
 *
 * A route that stores what a body says used to ignore a key it did not know (zod's default
 * strips it; a destructured body never sees it). A misspelt key then looked like a success
 * and nothing was saved: `pasword` on a share link made a link WITHOUT a password,
 * `defaultModell` left the workspace's model as it was. The routes where that can happen now
 * answer 400 before anything is stored:
 *
 *   { "error": "Unknown field: pasword. Known fields: projectId, expiresInDays, password.",
 *     "code": "unknown_field", "fields": ["pasword"] }
 *
 * Two forms, one answer: `validationAnswer(err)` for a zod schema made `.strict()`, and
 * `unknownFieldsOf(body, known)` for a route that reads its body by hand.
 */
import { unlinkSync } from 'fs';
import type { RequestHandler } from 'express';
import { z } from 'zod';

import { failWith } from './http-errors.js';
export interface UnknownFieldAnswer { error: string; code: 'unknown_field'; fields: string[] }
export interface ValidationAnswer { error: string; code: 'validation_failed'; details: z.ZodIssue[] }

export function unknownFieldAnswer(fields: string[], known?: readonly string[]): UnknownFieldAnswer {
  const names = [...new Set(fields)].sort();
  return {
    error: `Unknown field${names.length === 1 ? '' : 's'}: ${names.join(', ')}.${known?.length ? ` Known fields: ${known.join(', ')}.` : ''}`,
    code: 'unknown_field',
    fields: names,
  };
}

/** The keys of `body` that are not in `known` (a body that is no object has none: its own check says so). */
export function unknownFieldsOf(body: unknown, known: readonly string[]): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  return Object.keys(body).filter((key) => !known.includes(key)).sort();
}

/** The unknown keys a `.strict()` schema refused, at any depth (`restoreTracks.clipTrack`). */
export function unknownFieldsIn(err: z.ZodError): string[] {
  return err.issues.flatMap((issue) => issue.code === 'unrecognized_keys'
    ? issue.keys.map((key) => [...issue.path, key].join('.'))
    : []);
}

/** The 400 answer for a zod error: unknown fields by name when that is what it is, else as before. */
export function validationAnswer(err: z.ZodError): UnknownFieldAnswer & { details: z.ZodIssue[] } | ValidationAnswer {
  const unknown = unknownFieldsIn(err);
  return unknown.length ? { ...unknownFieldAnswer(unknown), details: err.errors } : { error: 'Validation failed', code: 'validation_failed', details: err.errors };
}

// ---------------------------------------------------------------------------------------------
// EVERY ROUTE THAT TAKES A BODY DECLARES IT, AND ONE MIDDLEWARE REFUSES WHAT IS NOT DECLARED.
//
// A route file says, beside each POST/PUT/PATCH route, what its body may hold:
//
//   declareBody('POST', '/projects/:projectId/stories', createStorySchema);   // the zod schema it parses with
//   declareBody('POST', '/assets/:assetId/tags', ['tags', 'category']);       // a body read by hand
//   declareBody('POST', '/shots/:shotId/restore', NO_BODY);                   // the route reads no body
//   const form = declareForm('POST', '/assets/upload', ['workspaceId']);      // a form, read by multer:
//   router.post('/assets/upload', upload.array('files'), afterUpload, form, …) // its TEXT fields, after multer
//
// (paths as mounted under /api). `strictBodies()` answers 400 `unknown_field` with the key's
// name before the route runs, so nothing is stored. A schema is walked to any depth, so a
// misspelt key inside a nested object or a list of objects is refused too. Where a schema
// deliberately takes a free object (`z.record`, `z.any`, `.passthrough()`: a canvas node's
// data, metadata) everything under that key is accepted; `openPathsOf` lists those places.
// `test/strict-body-routes.test.ts` fails when a route has no declaration.
// ---------------------------------------------------------------------------------------------

export const NO_BODY: readonly string[] = [];
/** A form (multipart): the names of its TEXT fields. The file field is multer's own business. */
export interface FormSpec { readonly form: readonly string[] }
export type BodySpec = z.ZodTypeAny | readonly string[] | FormSpec;
export function isForm(spec: BodySpec): spec is FormSpec {
  return !Array.isArray(spec) && Array.isArray((spec as FormSpec).form);
}
export interface BodyDeclaration {
  method: 'POST' | 'PUT' | 'PATCH';
  /** As mounted under /api: `/projects/:projectId`, `/auth/login`. */
  path: string;
  spec: BodySpec;
  /** Checked before login (the route itself is public, or answers 401 after this). */
  public: boolean;
  /** What is deliberately open, or anything else worth saying about the body. */
  why?: string;
  pattern: RegExp;
}

const declarations: BodyDeclaration[] = [];

export function declareBody(method: BodyDeclaration['method'], path: string, spec: BodySpec, options: { public?: boolean; why?: string } = {}): void {
  if (declarations.some((d) => d.method === method && d.path === path)) return; // a module evaluated twice
  const pattern = new RegExp('^' + path.split('/').map((part) => part.startsWith(':') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/') + '/?$');
  declarations.push({ method, path, spec, public: options.public ?? false, why: options.why, pattern });
}

export function bodyDeclarations(): readonly BodyDeclaration[] { return declarations; }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** True when the object schema accepts keys it does not name. */
function isOpenObject(def: any): boolean {
  return def.unknownKeys === 'passthrough' || (def.catchall && def.catchall._def?.typeName !== 'ZodNever');
}

/** The keys of `value`, at any depth, that `schema` does not name (`restoreTracks.clipTrack`, `nodes.0.colour`). */
export function unknownFieldsBySchema(schema: z.ZodTypeAny, value: unknown, prefix = ''): string[] {
  const def: any = schema?._def;
  if (!def || value === null || value === undefined) return [];
  switch (def.typeName) {
    case 'ZodObject': {
      if (!isPlainObject(value)) return [];
      const shape = (schema as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>;
      const open = isOpenObject(def);
      return Object.keys(value).flatMap((key) => Object.prototype.hasOwnProperty.call(shape, key)
        ? unknownFieldsBySchema(shape[key], value[key], `${prefix}${key}.`)
        : open ? [] : [`${prefix}${key}`]);
    }
    case 'ZodOptional': case 'ZodNullable': case 'ZodDefault': case 'ZodCatch': case 'ZodReadonly':
      return unknownFieldsBySchema(def.innerType, value, prefix);
    case 'ZodBranded': return unknownFieldsBySchema(def.type, value, prefix);
    case 'ZodEffects': return unknownFieldsBySchema(def.schema, value, prefix);
    case 'ZodPipeline': return unknownFieldsBySchema(def.in, value, prefix);
    case 'ZodLazy': return unknownFieldsBySchema(def.getter(), value, prefix);
    case 'ZodArray':
      return Array.isArray(value) ? value.flatMap((item, index) => unknownFieldsBySchema(def.type, item, `${prefix}${index}.`)) : [];
    case 'ZodRecord':
      return isPlainObject(value) ? Object.keys(value).flatMap((key) => unknownFieldsBySchema(def.valueType, value[key], `${prefix}${key}.`)) : [];
    case 'ZodUnion': case 'ZodDiscriminatedUnion': {
      // Known when ANY alternative knows it: the fewest unknown keys of the alternatives.
      const options: z.ZodTypeAny[] = Array.isArray(def.options) ? def.options : [...def.options.values()];
      let best: string[] | undefined;
      for (const option of options) {
        const found = unknownFieldsBySchema(option, value, prefix);
        if (!best || found.length < best.length) best = found;
        if (!best.length) break;
      }
      return best ?? [];
    }
    case 'ZodIntersection': {
      const right = new Set(unknownFieldsBySchema(def.right, value, prefix));
      return unknownFieldsBySchema(def.left, value, prefix).filter((key) => right.has(key));
    }
    default: return [];
  }
}

/** The places in a schema that take anything (`data`, `nodes.*.data`): the deliberately open parts. */
export function openPathsOf(schema: z.ZodTypeAny, prefix = '', seen = new Set<unknown>()): string[] {
  const def: any = schema?._def;
  if (!def || seen.has(schema)) return [];
  seen.add(schema);
  const here = prefix.replace(/\.$/, '') || '(the whole body)';
  switch (def.typeName) {
    case 'ZodObject': {
      const shape = (schema as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>;
      return [...(isOpenObject(def) ? [here] : []), ...Object.keys(shape).flatMap((key) => openPathsOf(shape[key], `${prefix}${key}.`, seen))];
    }
    case 'ZodOptional': case 'ZodNullable': case 'ZodDefault': case 'ZodCatch': case 'ZodReadonly':
      return openPathsOf(def.innerType, prefix, seen);
    case 'ZodBranded': return openPathsOf(def.type, prefix, seen);
    case 'ZodEffects': return openPathsOf(def.schema, prefix, seen);
    case 'ZodPipeline': return openPathsOf(def.in, prefix, seen);
    case 'ZodLazy': return openPathsOf(def.getter(), prefix, seen);
    case 'ZodArray': return openPathsOf(def.type, `${prefix}*.`, seen);
    case 'ZodRecord': {
      const inner = openPathsOf(def.valueType, `${prefix}*.`, seen);
      const free = ['ZodAny', 'ZodUnknown'].includes(def.valueType?._def?.typeName);
      return free ? [here] : [`${here} (any key)`, ...inner];
    }
    case 'ZodUnion': case 'ZodDiscriminatedUnion':
      return (Array.isArray(def.options) ? def.options : [...def.options.values()]).flatMap((option: z.ZodTypeAny) => openPathsOf(option, prefix, seen));
    case 'ZodIntersection': return [...openPathsOf(def.left, prefix, seen), ...openPathsOf(def.right, prefix, seen)];
    case 'ZodAny': case 'ZodUnknown': return [here];
    default: return [];
  }
}

/** The top-level names a declaration knows (for the answer's "Known fields"). */
export function knownFieldsOf(spec: BodySpec): string[] {
  if (isForm(spec)) return [...spec.form];
  if (Array.isArray(spec)) return [...spec];
  let schema: any = spec;
  for (let depth = 0; depth < 12 && schema?._def && schema._def.typeName !== 'ZodObject'; depth++) {
    schema = schema._def.innerType ?? schema._def.schema ?? schema._def.in ?? schema._def.type;
  }
  return schema?._def?.typeName === 'ZodObject' ? Object.keys(schema.shape) : [];
}

export function unknownFieldsFor(declaration: BodyDeclaration, body: unknown): string[] {
  if (isForm(declaration.spec)) return unknownFieldsOf(body, declaration.spec.form);
  if (Array.isArray(declaration.spec)) return unknownFieldsOf(body, declaration.spec as readonly string[]);
  return unknownFieldsBySchema(declaration.spec as z.ZodTypeAny, body).sort();
}

export function declarationFor(method: string, path: string): BodyDeclaration | undefined {
  return declarations.find((d) => d.method === method && d.pattern.test(path));
}

interface StrictRequest { method: string; path: string; body?: unknown }
interface StrictResponse { status(code: number): { json(body: unknown): unknown } }

/**
 * The one check. Mounted on /api twice (index.ts): `{ publicOnly: true }` before the routes
 * that need no login, and plain after login and the policy, so that a caller who may not
 * touch a project is told that (401/403/404) before being told about its fields.
 */
export function strictBodies(options: { publicOnly?: boolean } = {}) {
  return (req: StrictRequest, res: StrictResponse, next: () => void): void => {
    if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') { next(); return; }
    const declaration = declarationFor(req.method, req.path);
    if (!declaration || (options.publicOnly && !declaration.public)) { next(); return; }
    const unknown = unknownFieldsFor(declaration, req.body);
    if (unknown.length) {
      // One line per refusal, with the names only (never a value): a client that sends a field
      // the server does not have is a fault somebody has to be able to find in the log.
      console.warn(`unknown_field: ${req.method} ${req.path} refused ${[...new Set(unknown)].sort().join(', ')}`);
      failWith(res, 400, unknownFieldAnswer(unknown, knownFieldsOf(declaration.spec)));
      return;
    }
    next();
  };
}

// ---------------------------------------------------------------------------------------------
// FORMS (uploads). Multer reads a form after `strictBodies()` has run, and by then the file is
// on disk. So a form route declares its text fields with `declareForm`, which gives back the
// check to place AFTER multer (and after `afterUpload`, so that a caller who may not touch the
// project is told that first): an unknown text field is refused with the same 400
// `unknown_field` and the same log line, and the file that came with it is removed. The route
// is not reached, so nothing is stored. A misspelt `projectId` used to be dropped silently and
// the file landed outside the project.
// ---------------------------------------------------------------------------------------------

interface UploadedFile { path?: string }
interface FormRequest {
  method: string; path: string; baseUrl?: string; body?: unknown;
  file?: UploadedFile; files?: UploadedFile[] | Record<string, UploadedFile[]>;
}

/** The files multer wrote to disk for this request (memory storage has no path). */
export function uploadedPathsOf(req: Pick<FormRequest, 'file' | 'files'>): string[] {
  const files = [
    ...(req.file ? [req.file] : []),
    ...(Array.isArray(req.files) ? req.files : Object.values(req.files ?? {}).flat()),
  ];
  return files.map((file) => file?.path).filter((each): each is string => typeof each === 'string' && each.length > 0);
}

export function declareForm(method: BodyDeclaration['method'], path: string, fields: readonly string[], options: { public?: boolean; why?: string } = {}): RequestHandler {
  declareBody(method, path, { form: fields }, options);
  const check = (req: FormRequest, res: StrictResponse, next: () => void): void => {
    const unknown = unknownFieldsOf(req.body, fields);
    if (!unknown.length) { next(); return; }
    for (const file of uploadedPathsOf(req)) {
      try { unlinkSync(file); } catch { /* already gone */ }
    }
    const where = `${req.baseUrl ?? ''}${req.path}`.replace(/^\/api(?=\/)/, '');
    console.warn(`unknown_field: ${req.method} ${where} refused ${[...new Set(unknown)].sort().join(', ')}`);
    failWith(res, 400, unknownFieldAnswer(unknown, [...fields]));
  };
  return check as unknown as RequestHandler;
}
