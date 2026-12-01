/**
 * The lip-sync models Flimmer can call: the register's (lib/model-registry.ts, kind
 * `lipsync`). The route used to post to whatever endpoint the client named (any path on fal's
 * queue host, with the workspace's key and the addresses of the user's uploaded video and
 * sound). Now only the register's three, each of which takes exactly `video_url` and
 * `audio_url` and answers with `video` (read from fal's own model pages 2026-11-16). Anything
 * else is refused before a file is cut, uploaded or billed.
 */
import { HttpError } from './http-errors.js';
import { modelsOf } from './model-registry.js';

export const LIPSYNC_MODELS: readonly string[] = Object.freeze(modelsOf('lipsync', 'fal').map((m) => m.id));
export type LipsyncModel = string;

/** 400 `unknown_lipsync_model`: the request named a model that is not one of the three. */
export class UnknownLipsyncModelError extends HttpError {
  readonly code = 'unknown_lipsync_model';
  constructor() {
    super(400, `Unknown lip-sync model. Flimmer can run: ${LIPSYNC_MODELS.join(', ')}`, 'unknown_lipsync_model');
    this.name = 'UnknownLipsyncModelError';
  }
}

export function isLipsyncModel(value: unknown): value is LipsyncModel {
  return typeof value === 'string' && LIPSYNC_MODELS.includes(value);
}

/** The model, or `UnknownLipsyncModelError`. The message never repeats what was sent. */
export function requireLipsyncModel(value: unknown): LipsyncModel {
  if (!isLipsyncModel(value)) throw new UnknownLipsyncModelError();
  return value;
}
