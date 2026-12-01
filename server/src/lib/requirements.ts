/**
 * WHAT IS MISSING, BY ITS ID IN THE APP'S REGISTER. An error that comes from something not installed carries `requirement`: the id
 * of that thing in the Flimmer app's register of what may need installing
 * (the app repository's `Packages/SparkKit/Sources/SparkKit/Resources/requirements.json`), so that an
 * agent can look it up in the app's `GET /api/v1/requirements` and explain it.
 *
 *   { "error": "…", "code": "needs_ffmpeg", "requirement": "ffmpeg" }
 *
 * The ids are in `requirements.json` beside this file: `byCode` for a code that always means the
 * same thing is missing, `localModels` for a local model by its name in Ollama. The app's tests
 * read that file and fail an id that has no entry in its register. The server holds only the ids,
 * never the register itself.
 */
import ids from './requirements.json' with { type: 'json' };

/** The id a code always carries (`needs_ffmpeg` → `ffmpeg`), or undefined. */
export function requirementOf(code: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(ids.byCode, code) ? (ids.byCode as Record<string, string>)[code] : undefined;
}

/** The register's id of a local model by its name in Ollama (`qwen3:8b` → `ollama-qwen3-8b`), or undefined. */
export function localModelRequirement(model: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(ids.localModels, model) ? (ids.localModels as Record<string, string>)[model] : undefined;
}

/** `{ requirement }` for a local model with an entry, else nothing: an id that is not in the register has nothing to install. */
export function withLocalModelRequirement(model: string): { requirement?: string } {
  const id = localModelRequirement(model);
  return id ? { requirement: id } : {};
}

export const REQUIREMENT_IDS: Readonly<{ byCode: Readonly<Record<string, string>>; localModels: Readonly<Record<string, string>> }> = ids;
