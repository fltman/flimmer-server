/**
 * The names of the timeline tracks the server creates itself ("Audio 1", "Ljud 2").
 *
 * A track's name is the document's and stays as it was made, so a new one must be in the
 * language of the app that caused it. The server has no language of its own: the app sends the
 * name pattern in its own language with every request, `X-Flimmer-Track-Name: Audio {n}`
 * (percent-encoded, as a header can only carry ASCII), and every track the request creates is
 * named after it (the first tracks from the clips, a new clip's track, the track a shot move
 * makes for linked audio, "+ Track" without a name). A request without the header (an older
 * app, the migration script, any other client) gets the server's English default, "Audio n".
 *
 * The header is checked (decided 2026-11-17): exactly one `{n}`, at most 40 characters, no
 * control characters, something besides the number, percent-encoded UTF-8. Anything else
 * refuses the request with 400 `invalid_track_name` and a `reason`, before anything is done:
 * a name is the document's content and is never guessed. It is the app's own header: the agent
 * API never sends or takes it (an agent that makes a track names it, or gets the default).
 *
 * `trackNaming` puts the request's pattern where those paths read it (`currentTrackName`),
 * without carrying it through every call.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { failWith } from './http-errors.js';

export const TRACK_NAME_HEADER = 'x-flimmer-track-name';

/** The name of the n-th track (1-based). */
export type TrackNamer = (n: number) => string;

/** What a request without the header gets: the server's English default. */
export const defaultTrackName: TrackNamer = (n) => `Audio ${n}`;

/** As long as a pattern may be, `{n}` included. */
export const MAX_TRACK_NAME_PATTERN = 40;

/** Why a header's pattern is refused (`reason` of 400 `invalid_track_name`). */
export type TrackNameRefusal =
  | 'not_percent_encoded' | 'needs_one_n' | 'too_long' | 'control_characters' | 'only_the_number';

/** The namer for a header value, or why it is refused. No header at all is the default. */
export function checkTrackName(raw: string | string[] | undefined): { namer: TrackNamer } | { refused: TrackNameRefusal } {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return { namer: defaultTrackName };
  let pattern: string;
  try { pattern = decodeURIComponent(value).trim(); } catch { return { refused: 'not_percent_encoded' }; }
  if (/\p{Cc}/u.test(pattern)) return { refused: 'control_characters' };
  if (pattern.split('{n}').length !== 2) return { refused: 'needs_one_n' };
  if (pattern.length > MAX_TRACK_NAME_PATTERN) return { refused: 'too_long' };
  if (!pattern.replace('{n}', '').trim()) return { refused: 'only_the_number' };
  return { namer: (n) => pattern.replace('{n}', String(n)) };
}

/** The namer for a header value; a refused one is the default (for code outside a request). */
export function trackNamerFrom(raw: string | string[] | undefined): TrackNamer {
  const checked = checkTrackName(raw);
  return 'namer' in checked ? checked.namer : defaultTrackName;
}

const REFUSAL_WORDS: Record<TrackNameRefusal, string> = {
  not_percent_encoded: 'is not percent-encoded UTF-8',
  needs_one_n: 'must have exactly one {n}',
  too_long: `is longer than ${MAX_TRACK_NAME_PATTERN} characters`,
  control_characters: 'has control characters',
  only_the_number: 'has nothing besides {n}',
};

const scope = new AsyncLocalStorage<TrackNamer>();

/** Middleware: the rest of the request names new tracks after its `X-Flimmer-Track-Name`. A
 * header the server does not take refuses the request (400 `invalid_track_name`). */
export function trackNaming(req: Request, res: Response, next: NextFunction) {
  const checked = checkTrackName(req.headers[TRACK_NAME_HEADER]);
  if ('refused' in checked) {
    failWith(res, 400, {
      error: `The X-Flimmer-Track-Name header ${REFUSAL_WORDS[checked.refused]}: send a pattern such as "Audio%20%7Bn%7D" (exactly one {n}, at most ${MAX_TRACK_NAME_PATTERN} characters, no control characters), or no header.`,
      code: 'invalid_track_name', reason: checked.refused,
    });
    return;
  }
  scope.run(checked.namer, next);
}

/** The namer of the request being served, or the default outside one. */
export function currentTrackName(): TrackNamer {
  return scope.getStore() ?? defaultTrackName;
}
