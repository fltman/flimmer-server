/**
 * What the local helper tells the app that launched it. One line per event on stdout:
 *   FLIMMER {"event":"listening","port":51234,"pid":123}
 * Everything else on stdout/stderr is ordinary log output.
 */
export const EXIT = {
  ok: 0,
  /** The helper asks to be started again (after a restore). */
  restart: 75,
  /** Another helper holds the data folder. */
  locked: 73,
  /** Missing or invalid configuration from the app. */
  config: 78,
} as const;

export type HelperEvent =
  | { event: 'listening'; port: number; pid: number; mode: 'local'; state: 'ready' | 'recovery' }
  | { event: 'fatal'; code: 'locked' | 'config' | 'listen'; message: string; pid?: number }
  | { event: 'backup'; name: string; reason: string }
  | { event: 'shutdown'; reason: string }
  /** How many paid jobs run, every time the number changes (services/paid-jobs.ts). */
  | { event: 'paid-jobs'; running: number };

export function emit(event: HelperEvent): void {
  process.stdout.write(`FLIMMER ${JSON.stringify(event)}\n`);
}

export const SECRET_HEADER = 'x-flimmer-secret';
export const SECRET_COOKIE = 'flimmer_secret';
export const LOCAL_OWNER_EMAIL = 'local@flimmer.local';
