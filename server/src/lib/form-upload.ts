/**
 * Receiving the file of a form (multipart) so that what multer refuses is the CLIENT's fault
 * with a name, never a 500:
 *
 *   - a file in a field the route does not have (a misspelt FILE field: multer's "Unexpected
 *     field") → 400 `unknown_field`, with the field's name and the field the file goes in:
 *     the same code and shape as a misspelt text field (lib/strict-body.ts);
 *   - a file of a type the route does not take → 415 `unsupported_file_type`, with the file's
 *     name (`file`, `files`, `fileName`), the type it was sent as, and what the route takes;
 *     when it is one of several files, the WHOLE upload is refused and nothing is kept;
 *   - a file over the route's limit → 413 `file_too_large`, with the limit;
 *   - too many files, parts or fields, or a field name that is too long → 400 `upload_refused`
 *     with multer's own word for it.
 *
 * Nothing is kept: multer removes what it had written when it fails, and this removes
 * whatever is still on the request. A failure that is not about the request (the disk) goes
 * on to the error handler as before.
 *
 *   const upload = multer(utf8Names({ storage, fileFilter: onlyTypes('audio', isAudio, 'audio files (WAV, MP3, …)') }));
 *   router.post('/…/upload', receiveFile(upload.single('file'), { fileFields: ['file'] }), afterUpload, form, handler)
 */
import { unlinkSync } from 'node:fs';
import type { Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import { uploadedPathsOf } from './strict-body.js';

import { failWith, type ErrorBody } from './http-errors.js';
/** A file of a type the route does not take (raised by `onlyTypes`). */
export class UnsupportedFileType extends Error {
  constructor(readonly field: string, readonly fileName: string, readonly mimeType: string, readonly accepted: string) {
    super(`Unsupported file type: "${fileName}" was sent as ${mimeType || 'no type'}. This takes ${accepted}.`);
  }
}

type FileFilter = NonNullable<multer.Options['fileFilter']>;

/** A multer `fileFilter` that refuses the whole request, by name, for a file `accepts` says no to. */
export function onlyTypes(accepts: (file: Express.Multer.File) => boolean, accepted: string): FileFilter {
  return (_req, file, cb) => {
    if (accepts(file)) cb(null, true);
    else cb(new UnsupportedFileType(file.fieldname, file.originalname, file.mimetype, accepted));
  };
}

export interface ReceiveOptions {
  /** The field(s) the file goes in, for the answer to a file sent in another. */
  fileFields: readonly string[];
  /** The size limit in bytes, for the answer to a file that is over it. */
  maxBytes?: number;
}

const megabytes = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;

/** What the client is told for `err`, or null when the failure is not the request's. */
export function uploadRefusal(err: unknown, options: ReceiveOptions): { status: number; body: ErrorBody } | null {
  if (err instanceof UnsupportedFileType) {
    return { status: 415, body: {
      error: err.message, code: 'unsupported_file_type', field: err.field,
      // The file that was refused, by name, also when it was one of several: the whole upload
      // is refused for it (nothing of the others is kept), and the client must be able to say which.
      // `files` lists every refused file this server got to see: the upload stops at the first.
      file: err.fileName, files: [err.fileName],
      fileName: err.fileName, mimeType: err.mimeType, accepted: err.accepted,
    } };
  }
  if (!(err instanceof multer.MulterError)) return null;
  const known = [...options.fileFields];
  switch (err.code) {
    case 'LIMIT_UNEXPECTED_FILE': {
      // A file in a field of another name, or more files in the field than it takes.
      const field = err.field ?? '';
      if (known.includes(field)) {
        return { status: 400, body: { error: `Too many files in the field "${field}".`, code: 'upload_refused', field } };
      }
      return {
        status: 400,
        body: {
          error: `Unknown field: ${field || '(no name)'}. The file is sent in the field ${known.map((f) => `"${f}"`).join(' or ')}.`,
          code: 'unknown_field', fields: [field], fileFields: known,
        },
      };
    }
    case 'LIMIT_FILE_SIZE':
      return {
        status: 413,
        body: { error: options.maxBytes ? `The file is larger than ${megabytes(options.maxBytes)}.` : 'The file is too large.', code: 'file_too_large', ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}), ...(err.field ? { field: err.field } : {}) },
      };
    default:
      return { status: 400, body: { error: `The upload was refused: ${err.message}.`, code: 'upload_refused', ...(err.field ? { field: err.field } : {}) } };
  }
}

/** Answers a refusal: what multer left on the request is removed, and one line is logged (names only). */
export function answerRefusal(req: Request, res: Response, refusal: { status: number; body: ErrorBody }): void {
  for (const file of uploadedPathsOf(req)) {
    try { unlinkSync(file); } catch { /* already gone */ }
  }
  const where = `${req.baseUrl ?? ''}${req.path}`.replace(/^\/api(?=\/)/, '');
  const what = String(refusal.body.field ?? (refusal.body.fields as string[] | undefined)?.join(', ') ?? '');
  console.warn(`${String(refusal.body.code)}: ${req.method} ${where} refused ${what}`.trimEnd());
  failWith(res, refusal.status, refusal.body);
}

/** Runs multer's own middleware and answers its refusals as above. */
export function receiveFile(receive: RequestHandler, options: ReceiveOptions): RequestHandler {
  return (req, res, next) => {
    receive(req, res, (err?: unknown) => {
      if (!err) { next(); return; }
      const refusal = uploadRefusal(err, options);
      if (refusal) answerRefusal(req, res, refusal); else next(err);
    });
  };
}
