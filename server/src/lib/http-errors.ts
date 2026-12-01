import type { Response } from 'express';
import { ZodError } from 'zod';
import { keyProvider, PROVIDER_TITLES } from './provider-keys.js';
import { clientMessage } from './client-errors.js';
import codes from './error-codes.json' with { type: 'json' };
import { requirementOf } from './requirements.js';

/**
 * EVERY ERROR ANSWER HAS A STABLE `code` BESIDE ITS `error`.
 *
 *   { "error": "Project not found", "code": "not_found", "what": "project" }
 *
 * `error` is English, for agents and logs, and may be reworded. `code` is what a client acts on
 * and shows its own text for (the Flimmer app, in Swedish and English); it does not change.
 * THE LIST of codes is `error-codes.json`, beside this file, with what each one means, and the
 * app's tests read it: a code without a text in the app fails there.
 *
 * There is ONE way to answer an error, so that a new route cannot forget the code:
 *
 *   fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
 *   failWith(res, 400, validationAnswer(err));     // a body built elsewhere; its type has `code`
 *   failUnexpected(res, err);                      // a caught error with no meaning of its own: 500
 *   sendError(res, err);                           // a caught error that may carry its own status
 *   throw new HttpError(404, 'Story not found', 'not_found', { what: 'story' });
 *
 * `test/error-codes.test.ts` reads the source and fails a `res.status(…).json(…)` with an
 * error status anywhere else than in this file, a code that is not in the list, and a code in
 * the list that nothing uses.
 *
 * An error that comes from something not installed has `requirement` beside `code`: the id of
 * that thing in the app's register (lib/requirements.ts). A code that always means the same
 * thing (`needs_ffmpeg`, `missing_encoder`, `comfyui_not_connected`, `model_unavailable`) gets
 * it here, in every answer; `unknown_model` and `model_missing` name the model's own entry.
 */
export type ErrorCode = keyof typeof codes;

/** The codes and what they mean (`error-codes.json`). */
export const ERROR_CODES: Readonly<Record<ErrorCode, string>> = codes;

export const isErrorCode = (value: unknown): value is ErrorCode =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(codes, value);

/** The body of every error answer. */
export interface ErrorBody { error: string; code: ErrorCode; [extra: string]: unknown }

/** What an answer is written to: an express `Response`, or the little of one a middleware has. */
export interface Answering { status(code: number): { json(body: unknown): unknown } }

const INTERNAL_TEXT = 'Internal server error';

/** Answers `status` with `{ error, code, …extra }`. The one place an error answer is written. */
export function fail(res: Answering, status: number, code: ErrorCode, error: string, extra?: Record<string, unknown>): void {
  failWith(res, status, code === 'internal_error' ? { ...internalBody(error), ...extra } : { error, code, ...extra });
}

/** The same for a body that is already built (`validationAnswer`, an upload refusal, `errorBody`). */
export function failWith<B extends { error: string; code: ErrorCode }>(res: Answering, status: number, body: B): void {
  res.status(status).json(withRequirement(body));
}

/** `body` with the `requirement` its code always carries, unless it names one already. */
export function withRequirement<B extends { code: string }>(body: B): B & { requirement?: string } {
  const id = requirementOf(body.code);
  if (!id || (body as { requirement?: unknown }).requirement !== undefined) return body;
  return { ...body, requirement: id };
}

/** The three codes a provider's error can have. */
export type ProviderErrorCode = 'provider_error' | 'provider_out_of_credits' | 'provider_key_rejected';

// What the providers say when the account has no money left, and when they do not take the key.
// Recognised from the status the provider answered with (402; 401) and from its own words; a
// 403 alone says neither (fal.ai answers 403 "Exhausted balance" for an empty account).
const OUT_OF_CREDITS = /insufficient[ _-]?(credits?|quota|balance|funds)|exhausted balance|out of credits?|not enough credits?|requires more credits|more credits are required|credit balance is too low|exceeded your current quota|quota[ _]exceeded|billing[ _](hard[ _])?limit|payment required|top up your (balance|account|credits)/i;
const KEY_REJECTED = /invalid[ _-]?(api[ _-]?)?key|incorrect api key|invalid[ _]api[ _]key|api key (is )?(invalid|not valid|not found|missing|revoked|disabled|expired)|invalid (x-api-key|authentication|credentials|token)|no auth credentials|unauthenticated|unauthori[sz]ed|authentication (failed|error|required)|no cookie auth credentials/i;

/** The status a provider answered with, as this server writes it at the head of the message: "… (402): …", "… (provider/model) 402: …". */
function statusIn(message: string): number | null {
  const found = /(?:\((\d{3})\)|\)\s(\d{3})):/.exec(message.slice(0, 160));
  return found ? Number(found[1] ?? found[2]) : null;
}

/**
 * Which of the three a provider's error is. "Out of credits" is looked for first: an account
 * without money is often refused with words about authorisation too.
 */
export function providerErrorCode(message: string): ProviderErrorCode {
  const status = statusIn(message);
  if (status === 402 || OUT_OF_CREDITS.test(message)) return 'provider_out_of_credits';
  if (status === 401 || KEY_REJECTED.test(message)) return 'provider_key_rejected';
  return 'provider_error';
}

/**
 * A provider (fal.ai, OpenRouter, ElevenLabs …) answered with an error. The message is the
 * provider's own text and reaches the client word for word, with `provider` and a code:
 * `provider_out_of_credits` when the provider says the account has no credits left,
 * `provider_key_rejected` when it does not take the key, else `provider_error`. The words are
 * the same in all three: the code only says which of them it is.
 * It is an `Error` and no `HttpError`: the status is the route's own, as before.
 */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  constructor(public readonly provider: string, message: string) {
    super(message);
    this.name = 'ProviderError';
    this.code = providerErrorCode(message);
  }
}

/**
 * The body for a caught error that has no status of its own: a provider's error as itself, an
 * error that carries one of the list's codes with that code, anything else `internal_error`
 * (with the error's own words in `detail` when it has any). No server folder is spelled out
 * (lib/client-errors.ts).
 */
export function unexpectedBody(err: unknown): ErrorBody {
  const error = clientMessage(err);
  if (err instanceof ProviderError) return { error, code: err.code, provider: err.provider };
  const own = (err as { code?: unknown } | null)?.code;
  if (err instanceof Error && isErrorCode(own)) {
    // A model's own entry (`model_missing`, `unknown_model`) travels with the error; else the code's.
    const named = err instanceof HttpError && typeof err.extra?.requirement === 'string' ? { requirement: err.extra.requirement } : {};
    return withRequirement({ error, code: own, ...named });
  }
  return internalBody(error);
}

/**
 * The code of an error that is NOT an HTTP answer: what is saved on a failed job and sent in a
 * `generation:failed` event, beside the same `error` text. The same code the error would have
 * had as an answer (`unexpectedBody`), the provider when it is a provider's error, and the
 * `requirement` when something is not installed.
 */
export function errorCodeOf(err: unknown): { code: ErrorCode; provider?: string; requirement?: string } {
  const body = unexpectedBody(err);
  return {
    code: body.code,
    ...(typeof body.provider === 'string' ? { provider: body.provider } : {}),
    ...(typeof body.requirement === 'string' ? { requirement: body.requirement } : {}),
  };
}

/** What a failed job keeps in its `metadata` for `failure` (`errorCodeOf`). */
export function failedJobMetadata(failure: { code: ErrorCode; provider?: string }): { errorCode: ErrorCode; errorProvider?: string } {
  return { errorCode: failure.code, ...(failure.provider ? { errorProvider: failure.provider } : {}) };
}

/** `internal_error`, with `detail` when the text is more than the generic sentence. */
export function internalBody(error: string): ErrorBody {
  return { error, code: 'internal_error', ...(error && error !== INTERNAL_TEXT ? { detail: error } : {}) };
}

/** Answers 500 for a caught error, whatever it is (`unexpectedBody`). */
export function failUnexpected(res: Answering, err: unknown): void {
  failWith(res, 500, unexpectedBody(err));
}

/** An error that carries the HTTP status, a client-safe message and its code. */
export class HttpError extends Error {
  readonly code: ErrorCode;
  constructor(public readonly status: number, message: string, code: ErrorCode, public readonly extra?: Record<string, unknown>) {
    super(message);
    this.name = 'HttpError';
    this.code = code;
  }
}

/**
 * A LOCAL MODEL THE REQUEST NEEDS IS NOT INSTALLED: Ollama answered that it has no model by that
 * name (`ollama pull` was not done). 422, with the model and, when the model has an entry in the
 * app's register, `requirement` naming it (`qwen3:8b` → `ollama-qwen3-8b`). It was a
 * `provider_error` until 2026-11-20. Nothing was generated.
 */
export class ModelMissingError extends HttpError {
  readonly code = 'model_missing';
  constructor(public readonly model: string, provider: string, requirement?: string) {
    super(422, `The ${provider} model ${model} is not installed on this Mac (${provider} has no model by that name): pull it, then try again.`, 'model_missing',
      { model, ...(requirement ? { requirement } : {}) });
    this.name = 'ModelMissingError';
  }
}

/**
 * A LOCAL MODEL SERVER THAT DOES NOT ANSWER: Ollama is installed (or was) but nothing answers on
 * its port, or the connection broke. 503 with `requirement: "ollama"` (lib/requirements.json).
 * Nothing was generated.
 */
export class ModelUnavailableError extends HttpError {
  readonly code = 'model_unavailable';
  constructor(provider: string, reason: string) {
    super(503, `${provider} does not answer on this Mac (${reason}): start it, then try again.`, 'model_unavailable');
    this.name = 'ModelUnavailableError';
  }
}

/**
 * A provider (ElevenLabs, OpenRouter, fal…) has no API key: none in the workspace settings and
 * none in the environment (in local mode: the user has not added one in the Flimmer app). The
 * user can fix it, so it is a 400 that says which provider, in a form a client can act on:
 *
 *   { "error": "Fal.ai API key not configured", "code": "missing_key", "provider": "fal" }
 *
 * The same in server mode and in local mode. Nothing but the provider's name is in it. Thrown
 * before anything is sent to the provider.
 */
export class MissingApiKeyError extends HttpError {
  readonly code = 'missing_key';
  /** The canonical id (`KEY_PROVIDERS`), or the name as given when it is not a known provider. */
  readonly provider: string;
  /** `name`: a provider id or display name in any of the forms `keyProvider` knows. */
  constructor(name: string) {
    const known = keyProvider(name);
    super(400, `${known ? PROVIDER_TITLES[known] : name} API key not configured`, 'missing_key');
    this.name = 'MissingApiKeyError';
    this.provider = known ?? name;
  }
}

/**
 * Sends the error response for a caught route error: HttpError → its status, message and code,
 * ZodError → 400 `validation_failed`, anything else → 500 (`unexpectedBody`), in which the
 * server's own folders are named instead of spelled out (lib/client-errors.ts).
 */
export function sendError(res: Response, err: unknown): void {
  if (res.headersSent) return;
  if (err instanceof HttpError) {
    failWith(res, err.status, errorBody(err));
    return;
  }
  if (err instanceof ZodError) {
    failWith(res, 400, { error: 'Validation failed', code: 'validation_failed', details: err.errors });
    return;
  }
  failUnexpected(res, err);
}

/**
 * `{ error, code }`, plus what the error says beside it (`extra`), plus `provider` for a
 * missing key (`MissingApiKeyError`), `field` and `reason` for a refused media reference
 * (`MediaReferenceError`).
 */
export function errorBody(err: HttpError): ErrorBody {
  const own = err as unknown as Record<string, unknown>;
  const text = (key: string) => (typeof own[key] === 'string' ? { [key]: own[key] as string } : {});
  return withRequirement({ error: err.message, code: err.code, ...err.extra, ...text('provider'), ...text('field'), ...text('reason'), ...text('id') });
}
