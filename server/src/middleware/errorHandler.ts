import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { HttpError, errorBody, fail, failWith, failUnexpected } from '../lib/http-errors.js';
import { plog } from '../lib/provider-log.js';

/**
 * Global Express error-handling middleware.
 * Catches ZodError (validation) -> 400, HttpError (e.g. a missing provider key) -> its status,
 * everything else -> 500.
 * Must be registered AFTER all routes.
 */
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof ZodError) {
    fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
    return;
  }
  if (err instanceof HttpError) {
    failWith(res, err.status, errorBody(err));
    return;
  }

  plog.error('Unhandled route error:', err);
  failUnexpected(res, err);
}
