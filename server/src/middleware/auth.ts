import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';

import { fail } from '../lib/http-errors.js';
export interface JwtPayload {
  userId: string;
  email: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

// Required secrets; config.ts refuses to start the server when they are missing.
const JWT_SECRET = config.jwtSecret;
const JWT_REFRESH_SECRET = config.jwtRefreshSecret;

export function generateAccessToken(payload: JwtPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '24h' });
}

export function generateRefreshToken(payload: JwtPayload): string {
  return jwt.sign(payload, JWT_REFRESH_SECRET, { expiresIn: '30d' });
}

/**
 * A session's access token. A token with a `scope` claim is never one: the media token
 * (`generateMediaToken`, scope "media") reads `/uploads` and nothing else, so every route,
 * WebSocket and bridge that takes a session through here refuses it.
 */
export function verifyAccessToken(token: string): JwtPayload {
  const payload = jwt.verify(token, JWT_SECRET) as JwtPayload & { scope?: unknown };
  if (payload && typeof payload === 'object' && 'scope' in payload) throw new Error('a scoped token is not a session');
  return payload;
}

/**
 * THE MEDIA TOKEN: what the cookie `flimmer_media`
 * carries (routes/auth.ts `POST /auth/media-cookie`, middleware/uploads-access.ts). The same
 * user and the same secret as an access token, with `scope: "media"`, which `verifyAccessToken`
 * refuses; it expires when the access token it was made from does (`expiresAt`, seconds).
 */
export const MEDIA_SCOPE = 'media';

export function generateMediaToken(payload: JwtPayload, expiresAt: number): string {
  return jwt.sign({ userId: payload.userId, email: payload.email, scope: MEDIA_SCOPE, exp: Math.floor(expiresAt) }, JWT_SECRET);
}

/** A media token's user; throws for anything else (an access token included). */
export function verifyMediaToken(token: string): JwtPayload {
  const payload = jwt.verify(token, JWT_SECRET) as JwtPayload & { scope?: unknown };
  if (!payload || typeof payload !== 'object' || payload.scope !== MEDIA_SCOPE) throw new Error('not a media token');
  return { userId: payload.userId, email: payload.email };
}

export function verifyRefreshToken(token: string): JwtPayload {
  return jwt.verify(token, JWT_REFRESH_SECRET) as JwtPayload;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : req.query.token as string;

  if (!token) {
    fail(res, 401, 'unauthenticated', 'Authentication required');
    return;
  }

  try {
    req.user = verifyAccessToken(token);
    next();
  } catch {
    fail(res, 401, 'unauthenticated', 'Invalid or expired token');
  }
}
