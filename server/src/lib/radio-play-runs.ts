/**
 * A RADIO PLAY THAT IS BEING GENERATED IS NEVER LEFT STUCK, AND A LINE THAT IS PAID FOR IS NEVER
 * LOST.
 *
 * Before: `POST /radio-plays/:id/generate` set `generating`, kept every paid line in memory and
 * wrote them and `completed` after the last one. A process that ended in the middle (the
 * helper's stop after 8 s, a quit, SIGKILL, a crash, a restart or deploy of a server) never ran
 * the route's `catch`: the play stayed `generating` for good, the paid lines' files were on disk
 * with nothing pointing at them, and the app (whose Generera is off while `generating`) could
 * never generate it again.
 *
 * Now (routes/radio-play.ts uses this):
 *   - each line is written to the play as soon as its sound is stored (`saveLine`), so only the
 *     line on its way when a process ends can be lost;
 *   - the plays THIS process is generating are in `runs` (as `turn_in_progress` in K1e): a second
 *     generate of one is 409 `generation_in_progress`; a play in `generating` that no process runs
 *     any more is left over, and a generate takes it over and makes the lines still missing;
 *   - at start `recoverRadioPlays` sets the left-over plays back to `draft` (their saved lines stay);
 *   - `POST /radio-plays/:id/cancel` (Avbryt) sets the play to `draft` and the run's flag. The run
 *     reads it BEFORE each new line: a line already on its way is paid for, so it is finished and
 *     saved first.
 *
 * WHO ELSE MAY WRITE THE DATABASE (checked in the code):
 *   - PGlite (local mode, and the test suite) is a database inside the process that opens it. In
 *     local mode the helper takes the data folder's lock before it opens the database
 *     (local/main.ts `acquireLock`, local/lock.ts: "Two processes on one PGlite folder corrupt
 *     it"; db/index.ts refuses to open it in local mode without the lock), and a second helper
 *     exits with LocalHelperExit.locked. So no other process can be generating a play: at start
 *     every play in `generating` is left over and goes back to `draft` at once.
 *   - PostgreSQL (server mode) is shared by any number of processes: several instances behind a
 *     balancer, a server being replaced during a deploy, or a second server started against the
 *     same DATABASE_URL. A play in `generating` there may be another process's run. So it is
 *     taken as left over only when it has not been touched for STALE_GENERATING_MS (each saved
 *     line touches `updatedAt`, and no single line takes ten minutes); the claim of a play is one
 *     conditional UPDATE, so two processes never both start it; and Avbryt works across
 *     processes because the run reads the play's status from the database before each line.
 *     (ElevenLabs is offered only in local mode since 2026-11-17, so a server makes no new
 *     radio plays; the rule is for plays a server left `generating` before that, and for safety.)
 */
import { and, eq, inArray, lt, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { radioPlays } from '../db/schema.js';
import { DB_DRIVER } from './runtime.js';
import type { RadioSegment } from './radio-play.js';

/** How long a play in `generating` that this process does not run must be untouched before a shared database's process takes it as left over. */
export const STALE_GENERATING_MS = 10 * 60_000;
/** How long Avbryt waits for the line on its way to be saved before it answers. The app gives the request 45 s (RadioPlayFollow.cancelTimeout): keep this well below that. */
export const CANCEL_WAIT_MS = 30_000;

/**
 * True when one process alone writes this database: PGlite, which lives in the process that
 * opened it (in local mode behind the folder lock). False for PostgreSQL, which several
 * processes can share. See the file comment.
 */
export function singleWriter(driver: 'postgres' | 'pglite' = DB_DRIVER): boolean {
  return driver === 'pglite';
}

/** A run of this process: Avbryt's flag, and its end. */
export interface PlayRun {
  cancelled: boolean;
  readonly finished: Promise<void>;
}
interface Held extends PlayRun { finish: () => void }

/** The plays THIS process is generating, by id. Always empty when the process starts. */
const runs = new Map<string, Held>();

/** Starts this process's run of a play, or null when it already runs one (checked and set at once: no await between). */
export function beginRun(id: string): PlayRun | null {
  if (runs.has(id)) return null;
  let finish = () => {};
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const run: Held = { cancelled: false, finished, finish };
  runs.set(id, run);
  return run;
}

/** The run is over (finished, cancelled or failed): the play may be generated again. */
export function endRun(id: string, run: PlayRun): void {
  const held = runs.get(id);
  if (held !== run) return;
  runs.delete(id);
  held.finish();
}

export function runningHere(id: string): boolean {
  return runs.has(id);
}

/** Avbryt: the run (if this process has it) stops before its next line. */
export function cancelRun(id: string): PlayRun | undefined {
  const run = runs.get(id);
  if (run) run.cancelled = true;
  return run;
}

/**
 * Whether a play in `generating` is left over: no run of this process has it, and (on a shared
 * database) nobody has touched it for STALE_GENERATING_MS.
 */
export function leftOver(row: { id: string; status: string; updatedAt: Date }, opts: { single?: boolean; now?: Date } = {}): boolean {
  if (row.status !== 'generating' || runs.has(row.id)) return false;
  if (opts.single ?? singleWriter()) return true;
  return (opts.now ?? new Date()).getTime() - new Date(row.updatedAt).getTime() >= STALE_GENERATING_MS;
}

/**
 * A play read while left over (a process stopped in its middle, and the start's recovery has not
 * reached it, or on a shared database the time rule has passed since) is set back to `draft`
 * then, with its saved lines, as `settleRun` does for a screenplay tool run (lib/tool-runs.ts).
 */
export async function settleLeftOver<T extends { id: string; status: string; updatedAt: Date }>(row: T): Promise<T> {
  if (!leftOver(row)) return row;
  const [updated] = await db.update(radioPlays)
    .set({ status: 'draft', updatedAt: new Date() })
    .where(and(eq(radioPlays.id, row.id), eq(radioPlays.status, 'generating'), lt(radioPlays.updatedAt, new Date(new Date(row.updatedAt).getTime() + 1))))
    .returning();
  return (updated as unknown as T) ?? row;
}

/**
 * The play's claim for a run, as one UPDATE: `generating` now. On a shared database only a play
 * that is not generating, or is left over by the time rule, is claimed (two processes never both
 * start it). Returns false when it was not claimed.
 */
export async function claimForRun(id: string, opts: { single?: boolean; now?: Date } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  const where: SQL | undefined = (opts.single ?? singleWriter())
    ? eq(radioPlays.id, id)
    : and(eq(radioPlays.id, id), or(ne(radioPlays.status, 'generating'), lt(radioPlays.updatedAt, new Date(now.getTime() - STALE_GENERATING_MS))));
  const claimed = await db.update(radioPlays).set({ status: 'generating', updatedAt: now }).where(where).returning({ id: radioPlays.id });
  return claimed.length > 0;
}

/**
 * One line, written to the play AS SOON AS its sound is stored (only this line: `jsonb_set` at
 * its index, so a run never writes back an older copy of the other lines). Touches `updatedAt`,
 * which the time rule reads. The play's status is not changed: a line that comes after Avbryt is
 * saved, and the play stays `draft`.
 */
export async function saveLine(id: string, index: number, segment: RadioSegment): Promise<void> {
  await db.update(radioPlays)
    .set({
      segments: sql`jsonb_set(coalesce(${radioPlays.segments}, '[]'::jsonb), ${`{${index}}`}::text[], ${JSON.stringify(segment)}::jsonb)`,
      updatedAt: new Date(),
    })
    .where(eq(radioPlays.id, id));
}

/**
 * Whether the run may make its next line: not cancelled here, and the play is still
 * `generating` in the database (Avbryt from another process, or the play was deleted).
 */
export async function mayContinue(id: string, run: PlayRun): Promise<boolean> {
  if (run.cancelled) return false;
  const [row] = await db.select({ status: radioPlays.status }).from(radioPlays).where(eq(radioPlays.id, id));
  return row?.status === 'generating';
}

/**
 * At start: every play in `generating` that is left over goes back to `draft`, with the lines it
 * has saved (see the file comment for which ones are left over). Returns how many.
 */
export async function recoverRadioPlays(opts: { single?: boolean; now?: Date; log?: boolean } = {}): Promise<number> {
  const now = opts.now ?? new Date();
  const single = opts.single ?? singleWriter();
  const mine = [...runs.keys()];
  const conditions: SQL[] = [eq(radioPlays.status, 'generating')];
  if (mine.length) conditions.push(notInArray(radioPlays.id, mine));
  if (!single) conditions.push(lt(radioPlays.updatedAt, new Date(now.getTime() - STALE_GENERATING_MS)));
  // Read first: an UPDATE that changes nothing is still a write statement, and in local mode
  // every write makes the next backup (local/backup.ts counts them), also an empty one at start.
  const left = await db.select({ id: radioPlays.id }).from(radioPlays).where(and(...conditions));
  if (left.length === 0) return 0;
  const rows = await db.update(radioPlays).set({ status: 'draft', updatedAt: now })
    .where(and(...conditions, inArray(radioPlays.id, left.map((r) => r.id)))).returning({ id: radioPlays.id });
  if (rows.length && opts.log !== false) {
    console.log(`[radio play] after restart: ${rows.length} radio play(s) left generating set back to draft, with the lines already made`);
  }
  return rows.length;
}

/** Tests only: what a process that has ended leaves (no runs; the rows as they are). */
export function forgetRunsForTests(): void {
  runs.clear();
}
