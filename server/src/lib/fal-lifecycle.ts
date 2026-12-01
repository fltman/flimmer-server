/**
 * What Flimmer asks fal to do with the files of a call: how long they are kept, and who may
 * read them. One header, which fal documents for uploads and for requests alike
 * (https://fal.ai/docs/documentation/model-apis/common-parameters, "X-Fal-Object-Lifecycle-
 * Preference"; https://fal.ai/docs/documentation/model-apis/file-access-controls):
 *
 *   X-Fal-Object-Lifecycle-Preference: {"expiration_duration_seconds": 3600,
 *                                       "initial_acl": {"default": "forbid", "rules": []}}
 *
 * Without it fal's documentation says of an account that has set nothing: "forever and
 * publicly readable".
 *
 * RESULTS (every request to a fal model: image, video, upscaling, quick actions, lip sync):
 * an expiry of one day and NO access rule. Flimmer downloads every result to its own storage
 * as soon as the job is done and never keeps or shows fal's address, so a day is ample. No
 * access rule, because a restricted result could stop Flimmer's own download (the result is
 * fetched without a credential), and that cannot be tried without a paid call. Until it
 * expires, a result is at an address that anyone who has the address can download from.
 *
 * UPLOADS (lip sync only: the trimmed video and the dialogue sound): an expiry of one hour
 * and one of two access modes, chosen per workspace (services/fal-upload-access.ts):
 *   - `restricted` (the default): `initial_acl` with default `forbid`, so that only the
 *     account that uploaded the file can read it. fal's documentation does not say whether a
 *     hosted model can then read it; if it cannot, the job fails and says so. It is never
 *     retried as public.
 *   - `public_expiring`: `initial_acl` with default `allow`, said outright so that the mode
 *     means the same whatever the account's own default is.
 * The files are also deleted when the job is over (services/fal-storage.ts); the expiry is
 * what remains if that fails.
 *
 * Not sent: `X-Fal-Store-IO: 0`. Inputs and outputs of a request therefore stay in fal's
 * request history (90 days by default, by fal's documentation). Whether a queued request's
 * result can still be fetched without that history is not documented, so it is left as it is.
 *
 * WHETHER fal HONOURS THE HEADER cannot be shown without a paid call. docs/STANDALONE.md and
 * the app's release checklist says what to look at after the next real generation.
 */
export const FAL_LIFECYCLE_HEADER = 'X-Fal-Object-Lifecycle-Preference';

/** A result is kept at fal for one day. */
export const FAL_RESULT_EXPIRY_SECONDS = 24 * 60 * 60;
/** An uploaded input is kept at fal for one hour at most (a lip-sync job has ten minutes). */
export const FAL_UPLOAD_EXPIRY_SECONDS = 60 * 60;

export const FAL_UPLOAD_ACCESS = ['restricted', 'public_expiring'] as const;
export type FalUploadAccess = typeof FAL_UPLOAD_ACCESS[number];
export const DEFAULT_FAL_UPLOAD_ACCESS: FalUploadAccess = 'restricted';

/** The value as a mode; anything that is not exactly `public_expiring` is `restricted`. */
export function falUploadAccess(value: unknown): FalUploadAccess {
  return value === 'public_expiring' ? 'public_expiring' : 'restricted';
}

/** The header for a request to a fal model: its result files expire after a day. No access rule. */
export function falResultHeaders(): Record<string, string> {
  return { [FAL_LIFECYCLE_HEADER]: JSON.stringify({ expiration_duration_seconds: FAL_RESULT_EXPIRY_SECONDS }) };
}

/** The header for an upload to fal storage in the given access mode. */
export function falUploadHeaders(access: FalUploadAccess): Record<string, string> {
  return {
    [FAL_LIFECYCLE_HEADER]: JSON.stringify({
      expiration_duration_seconds: FAL_UPLOAD_EXPIRY_SECONDS,
      initial_acl: { default: access === 'restricted' ? 'forbid' : 'allow', rules: [] },
    }),
  };
}
