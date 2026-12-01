/**
 * A PAID SCREENPLAY TOOL RUN IS SAVED BEFORE IT IS ANSWERED.
 *
 * The eleven routes of routes/screenplay/analysis.ts call a language model and answer with what
 * it said. Nothing stops the call when the client goes away (Flimmer quits, the window closes,
 * the network drops), so the server pays for the whole run, and before K1e the result was only
 * in an answer that nobody received. `withToolRun(kind, handler)` wraps each of them:
 *
 *   - a request WITH `clientRunId` (a UUID the app makes per run) gets a row in
 *     `screenplay_tool_runs` with status `running` before the handler runs (before the model is
 *     called), and the handler's answer is written to that row (`done` with the answer, `failed`
 *     with the error answer) BEFORE it is sent. A client that has gone finds it with
 *     `GET /projects/:projectId/screenplay/tool-runs?ids=…` (routes/screenplay/analysis.ts);
 *   - the same `clientRunId` again runs nothing: the saved answer is sent as it was (the same
 *     status and body), or 409 `run_in_progress` while the first is still on its way in this
 *     process. A row left `running` by a server that stopped in the middle is `failed` with
 *     `run_interrupted` (nothing in this process is running it);
 *   - a `clientRunId` of another project is 404 (never shown, never run); one of another tool 400;
 *   - a request WITHOUT `clientRunId` runs exactly as before K1e, and leaves no row: an older
 *     app is not affected.
 *
 * Who may see a run: every member of its project (the policy; every route: a
 * non-member gets 404 for an id, never 403). The rows go with the project (ON DELETE CASCADE),
 * and a finished run goes once the user who started it has fetched it, or after 30 days.
 */
import type { NextFunction, Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { and, eq, inArray, lt } from 'drizzle-orm';
import { db } from '../db/index.js';
import { screenplayToolRuns } from '../db/schema.js';
import { HttpError, errorBody, fail, failWith, unexpectedBody, type ErrorBody } from './http-errors.js';

/** The eleven routes, by the last part of their path. */
export const TOOL_RUN_KINDS = [
  'analyze', 'analyze-clock', 'analyze-space-lens', 'analyze-arcs', 'analyze-relationships', 'analyze-dialogue-voice',
  'what-if', 'compare-genre', 'analyze-themes', 'rewrite', 'rewrite-chat',
] as const;
export type ToolRunKind = typeof TOOL_RUN_KINDS[number];

/**
 * Other paid JSON routes whose answers are kept the same way: the shot suggestions
 * (routes/suggestions.ts). Their runs are in the same table (its `kind` is free text, no CHECK)
 * and are read with the same `GET …/screenplay/tool-runs?ids=`. A disconnected client never
 * stops the model call (it is paid for already, and an answer that nobody keeps is lost); the
 * same `clientRunId` again gets the saved answer and pays nothing.
 */
export const OTHER_RUN_KINDS = ['suggestions-analyze'] as const;
export type RunKind = ToolRunKind | typeof OTHER_RUN_KINDS[number];

/** How long a run is kept when nobody fetches it. */
export const TOOL_RUN_KEEP_DAYS = 30;

const runIdSchema = z.string().uuid();

/** The route's body schema with the optional `clientRunId` (for `declareBody`: an older server refuses the field). */
export function withRunId<T extends z.AnyZodObject>(schema: T) {
  return schema.extend({ clientRunId: runIdSchema.optional() });
}

/** What a route answered: its HTTP status and its JSON. */
export interface SavedAnswer { status: number; body: unknown }

type Row = typeof screenplayToolRuns.$inferSelect;
type Handler = (req: Request, res: Response, next: NextFunction) => Promise<void> | void;

/** For tests: awaited right before a run's answer is written (the test holds it to see the order). */
export const toolRunSeams: { beforeSave?: () => Promise<void> } = {};

/** The rows being run by THIS process (a `running` row that is not here was left by a server that stopped). */
const active = new Set<string>();

/** The answer a thrown error gets from the error handler (middleware/errorHandler.ts), as data. */
function errorAnswer(err: unknown): SavedAnswer {
  if (err instanceof HttpError) return { status: err.status, body: errorBody(err) };
  if (err instanceof ZodError) return { status: 400, body: { error: 'Validation failed', code: 'validation_failed', details: err.errors } };
  console.error('[tool run] the run failed:', err);
  return { status: 500, body: unexpectedBody(err) };
}

const INTERRUPTED: SavedAnswer = {
  status: 500,
  body: { error: 'The server stopped before this run had an answer', code: 'run_interrupted' },
};

/** A `running` row that no request of this process runs: the server stopped in the middle. */
export async function settleRun(row: Row): Promise<Row> {
  if (row.status !== 'running' || active.has(row.id)) return row;
  const [updated] = await db.update(screenplayToolRuns)
    .set({ status: 'failed', error: INTERRUPTED, finishedAt: new Date() })
    .where(and(eq(screenplayToolRuns.id, row.id), eq(screenplayToolRuns.status, 'running')))
    .returning();
  return updated ?? row;
}

/** Sends a saved answer as it was. */
function send(res: Response, answer: SavedAnswer): void {
  if (answer.status >= 400) failWith(res, answer.status, answer.body as ErrorBody);
  else res.json(answer.body);
}

/** Runs older than `TOOL_RUN_KEEP_DAYS` go (whatever their status). Cheap: one indexed delete. */
export async function pruneToolRuns(now = new Date()): Promise<void> {
  await db.delete(screenplayToolRuns).where(lt(screenplayToolRuns.createdAt, new Date(now.getTime() - TOOL_RUN_KEEP_DAYS * 86_400_000)));
}

/** The answer of the run that already has this id, when there is one (see the file comment). */
async function replay(res: Response, kind: RunKind, projectId: string, clientRunId: string): Promise<boolean> {
  const known = await db.select().from(screenplayToolRuns).where(eq(screenplayToolRuns.clientRunId, clientRunId));
  if (known.length === 0) return false;
  const here = known.find((r) => r.projectId === projectId);
  if (!here) { fail(res, 404, 'not_found', 'Not found', { what: 'run' }); return true; }
  if (here.kind !== kind) { fail(res, 400, 'validation_failed', 'This clientRunId belongs to a run of another tool'); return true; }
  const row = await settleRun(here);
  if (row.status === 'running') { fail(res, 409, 'run_in_progress', 'This run is still on its way; its answer is kept when it comes', { clientRunId }); return true; }
  send(res, (row.status === 'done' ? row.result : row.error) as SavedAnswer);
  return true;
}

export function withToolRun(kind: RunKind, handler: Handler): Handler {
  return async (req, res, next) => {
    const raw = (req.body ?? {}).clientRunId;
    if (raw === undefined) { await handler(req, res, next); return; }
    const parsed = runIdSchema.safeParse(raw);
    if (!parsed.success) { fail(res, 400, 'validation_failed', 'clientRunId must be a UUID', { details: parsed.error.errors }); return; }
    const clientRunId = parsed.data;
    const projectId = String(req.params.projectId);
    const userId = req.user!.userId;

    if (await replay(res, kind, projectId, clientRunId)) return;
    let row: Row;
    try {
      [row] = await db.insert(screenplayToolRuns).values({ projectId, userId, kind, clientRunId }).returning();
    } catch (err) {
      // The same id from two requests at once: the other one is running it.
      if ((err as { code?: string; cause?: { code?: string } })?.code === '23505' || (err as { cause?: { code?: string } })?.cause?.code === '23505') {
        fail(res, 409, 'run_in_progress', 'This run is still on its way; its answer is kept when it comes', { clientRunId });
        return;
      }
      throw err;
    }
    active.add(row.id);
    void pruneToolRuns().catch(() => {});

    // What the handler answers is held here until it is saved.
    let answer: SavedAnswer | null = null;
    const realJson = res.json.bind(res);
    res.json = ((body: unknown) => { answer ??= { status: res.statusCode, body }; return res; }) as Response['json'];
    try {
      await handler(req, res, next);
    } catch (err) {
      answer ??= errorAnswer(err);
    } finally {
      res.json = realJson;
    }
    const saved: SavedAnswer = answer ?? { status: 500, body: { error: 'The tool gave no answer', code: 'internal_error' } };
    try {
      // SAVED BEFORE IT IS SENT: a client that has gone finds it on the server.
      await toolRunSeams.beforeSave?.();
      await db.update(screenplayToolRuns)
        .set(saved.status < 400
          ? { status: 'done', result: saved, finishedAt: new Date() }
          : { status: 'failed', error: saved, finishedAt: new Date() })
        .where(eq(screenplayToolRuns.id, row.id));
    } finally {
      active.delete(row.id);
    }
    send(res, saved);
  };
}

/** What `GET …/tool-runs` says of one run: its status, and the answer the route gave (or its error). */
export function runView(row: Row) {
  const result = row.result as SavedAnswer | null;
  const error = row.error as SavedAnswer | null;
  return {
    clientRunId: row.clientRunId,
    kind: row.kind,
    status: row.status as 'running' | 'done' | 'failed',
    startedBy: row.userId,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    /** The route's JSON answer (`{ data, … }`), as it would have been sent. */
    result: result?.body ?? null,
    /** The error answer (`{ error, code, … }`) and its HTTP status. */
    error: error?.body ?? null,
    errorStatus: error?.status ?? null,
  };
}

/** The runs of `ids` in the project, settled; the caller's own finished ones are deleted (they have been fetched). */
export async function fetchRuns(projectId: string, userId: string, ids: string[]) {
  await pruneToolRuns();
  const rows = ids.length
    ? await db.select().from(screenplayToolRuns).where(and(eq(screenplayToolRuns.projectId, projectId), inArray(screenplayToolRuns.clientRunId, ids)))
    : [];
  const settled = await Promise.all(rows.map(settleRun));
  const fetched = settled.filter((r) => r.userId === userId && r.status !== 'running').map((r) => r.id);
  if (fetched.length) await db.delete(screenplayToolRuns).where(inArray(screenplayToolRuns.id, fetched));
  const found = new Set(settled.map((r) => r.clientRunId));
  return { runs: settled.map(runView), unknown: ids.filter((id) => !found.has(id)) };
}

export const toolRunIdSchema = runIdSchema;
