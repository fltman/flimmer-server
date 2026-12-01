/**
 * The arguments of the two purge commands (`npm run purge:assets`, `npm run purge:structure`).
 *
 * A COMMAND THAT DELETES DOES NOT DO IT BECAUSE A WORD WAS LEFT OUT. Both commands are a dry
 * run unless `--apply` is given, and `--apply` needs `--older-than`:
 *
 *   (nothing)                     dry run of everything in the trash: lists it, changes nothing
 *   --older-than 30d              dry run of what has been in the trash for more than 30 days
 *   --older-than 30d --apply      removes it
 *   --apply                       refused: nothing is removed without an age
 *   --dry-run                     accepted and does nothing (it is the default); with `--apply`
 *                                 the two contradict each other and the command is refused
 *
 * Ages: 30d, 12h, 45m, 90s. `--log <file>` and `--uploads <dir>` as before.
 */
import path from 'node:path';
import { parseAge } from './asset-purge.js';

export interface PurgeArgs {
  /** 0 when no age was given (a dry run of everything in the trash). */
  olderThanMs: number;
  olderThanGiven: boolean;
  /** False unless `--apply` was given. */
  apply: boolean;
  logFile?: string;
  uploadsDir: string;
}

export function purgeUsage(command: string): string {
  return `Usage: npm run ${command} -- [--older-than <age: 30d|12h|45m|90s>] [--apply] [--log <file>] [--uploads <dir>]\n`
    + '  Without --apply nothing is removed: the command lists what would go. --apply needs --older-than.';
}

/** The parsed arguments, or `{ error }` with what is wrong. */
export function parsePurgeArgs(args: readonly string[], cwd: string = process.cwd()): PurgeArgs | { error: string } {
  let olderThan: string | undefined;
  let logFile: string | undefined;
  let uploadsDir = path.join(cwd, 'uploads');
  let apply = false;
  let dry = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => args[++i];
    if (a === '--older-than') { olderThan = value(); if (olderThan === undefined) return { error: '--older-than needs a value' }; }
    else if (a.startsWith('--older-than=')) olderThan = a.slice('--older-than='.length);
    else if (a === '--apply') apply = true;
    else if (a === '--dry-run') dry = true;
    else if (a === '--log') { const v = value(); if (v === undefined) return { error: '--log needs a value' }; logFile = path.resolve(cwd, v); }
    else if (a === '--uploads') { const v = value(); if (v === undefined) return { error: '--uploads needs a value' }; uploadsDir = path.resolve(cwd, v); }
    else return { error: `Unknown argument: ${a}` };
  }
  if (apply && dry) return { error: '--apply and --dry-run contradict each other: give one of them.' };
  if (apply && olderThan === undefined) return { error: '--apply needs --older-than (nothing is removed without an age).' };
  let olderThanMs = 0;
  if (olderThan !== undefined) {
    const parsed = parseAge(olderThan);
    if (parsed === null) return { error: `Not an age: ${olderThan}` };
    olderThanMs = parsed;
  }
  return { olderThanMs, olderThanGiven: olderThan !== undefined, apply, logFile, uploadsDir };
}
