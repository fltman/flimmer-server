import { Router } from 'express';
import bcrypt from 'bcrypt';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { validationAnswer } from '../lib/strict-body.js';
import multer from 'multer';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { generateAccessToken, generateRefreshToken, generateMediaToken, verifyRefreshToken, requireAuth } from '../middleware/auth.js';
import { MEDIA_COOKIE, mediaCookieAttributes, mediaCookieHeader } from '../lib/media-cookie.js';
import { BUCKETS, countAttempt, forgetAttempts, holdBack, refuseTooMany, senderOf, waitFor, type Counted } from '../lib/attempt-limit.js';
import { isServerAdminEmail, normalizeEmail, registrationOpen } from '../lib/registration.js';
import { BCRYPT_COST, createAccount, EmailTakenError, findAccountByEmail, PASSWORD_MIN_LENGTH } from '../services/accounts.js';
import { sendPasswordResetEmail } from '../services/email.js';
import { claimInvite, previewInvite, type ClaimedInvite } from '../services/invites.js';
import { INVITE_TOKEN_MAX_LENGTH } from '../lib/invites.js';
import { HttpError, errorBody } from '../lib/http-errors.js';
import { utf8Names } from '../lib/upload-name.js';
import { uploadsDir } from '../lib/paths.js';
import { sessionServerInfo } from '../lib/auto-analyze.js';
import { runServerInfo } from '../lib/run-flags.js';
import { hdrToSdrAvailable } from '../lib/ffmpeg-caps.js';
import { declareBody, declareForm } from '../lib/strict-body.js';
import { onlyTypes, receiveFile } from '../lib/form-upload.js';

import { fail, failWith } from '../lib/http-errors.js';

/** What is stored of a password reset token: its SHA-256, as hex. */
export function resetTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
const router = Router();

// ============================================
// Avatar upload setup
// ============================================

const AVATARS_DIR = uploadsDir('avatars');
mkdirSync(AVATARS_DIR, { recursive: true });

const avatarStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, AVATARS_DIR),
  filename: (_req, file, cb) => {
    const ext = file.originalname.split('.').pop() || 'png';
    cb(null, `${randomUUID()}.${ext}`);
  },
});

const AVATAR_MAX_BYTES = 5 * 1024 * 1024; // 5MB
const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const avatarUpload = multer(utf8Names({
  storage: avatarStorage,
  limits: { fileSize: AVATAR_MAX_BYTES },
  // Another type is refused by name (415); it used to be dropped and answered "No image file provided".
  fileFilter: onlyTypes((file) => AVATAR_TYPES.includes(file.mimetype), `a picture (${AVATAR_TYPES.join(', ')})`),
}));

// ============================================
// Validation schemas
// ============================================

// An address is stored and compared in lower case (lib/registration.ts).
const emailField = z.string().trim().email().transform(normalizeEmail);

const registerSchema = z.object({
  email: emailField,
  password: z.string().min(PASSWORD_MIN_LENGTH),
  name: z.string().min(1),
  // An invite link's token (routes/invite-links.ts): the account is made also when registration
  // is closed, and joins the invite's workspace in the same transaction.
  inviteToken: z.string().min(1).max(INVITE_TOKEN_MAX_LENGTH).optional(),
});

const loginSchema = z.object({
  email: emailField,
  password: z.string(),
});

/**
 * What a password is compared with when the address has no account: a bcrypt hash of nothing
 * anybody knows, at the cost an account's has (services/accounts.ts), so that an unknown address
 * takes about as long to refuse as a known one with a wrong password (lib/attempt-limit.ts).
 * Made once, in the background, when this module loads.
 */
let standIn: Promise<string> | undefined;
function standInHash(): Promise<string> {
  standIn ??= bcrypt.hash(randomBytes(24).toString('base64'), BCRYPT_COST);
  return standIn;
}
void standInHash();

/** The address a body names, lowered, for counting attempts before the body is checked; '' when none. */
function bodyEmail(body: unknown): string {
  const email = (body as { email?: unknown } | null)?.email;
  return typeof email === 'string' ? normalizeEmail(email).slice(0, 320) : '';
}

const changePasswordSchema = z.object({
  currentPassword: z.string(),
  newPassword: z.string().min(8),
});

const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

const resetPasswordSchema = z.object({
  token: z.string(),
  newPassword: z.string().min(8),
});

const updateProfileSchema = z.object({
  name: z.string().min(1).optional(),
}).strict();

// ============================================
// Helper to strip sensitive fields
// ============================================

function safeUser(user: typeof users.$inferSelect) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

// ============================================
// Routes
// ============================================

declareBody('POST', '/auth/register', registerSchema, { public: true });
router.post('/register', async (req, res) => {
  try {
    // Counted first, every attempt: per sender, per address from that sender, and per address
    // over every sender as a growing delay only (lib/attempt-limit.ts): nobody can use up
    // another sender's attempts for an address.
    const email = bodyEmail(req.body);
    const sender = senderOf(req);
    const counted: Counted[] = [[BUCKETS.registerSender, sender],
      ...(email ? [[BUCKETS.registerPair, `${sender}|${email}`] as Counted, [BUCKETS.registerAddress, email] as Counted] : [])];
    const wait = waitFor(counted);
    if (wait) { refuseTooMany(res, wait, 'Too many registration attempts. Please try again later.'); return; }
    countAttempt(counted);
    await holdBack(counted);

    // REGISTRATION=closed (the default with NODE_ENV=production): accounts are made on the server,
    // or through an invite link (inviteToken), which is checked before anything else is said.
    const hasInvite = (req.body as { inviteToken?: unknown } | null)?.inviteToken !== undefined;
    if (!registrationOpen() && !hasInvite) {
      fail(res, 403, 'registration_closed', 'Registration is closed on this server: an account is made by its operator (npm run user:create)');
      return;
    }

    const { email: address, password, name, inviteToken } = registerSchema.parse(req.body);

    // The server's administrator is never made through the API, open registration or not, invite or not.
    if (isServerAdminEmail(address)) {
      fail(res, 403, 'email_reserved', 'This address cannot be registered through the API: its account is made on the server (npm run user:create)');
      return;
    }

    // A link that does not work is said before whether the address has an account: a made-up
    // token never tells anybody which addresses are registered. The claim itself is made again
    // in the account's transaction (claimInvite), which is what counts.
    if (inviteToken !== undefined) await previewInvite(inviteToken);

    let user;
    let invite: ClaimedInvite | undefined;
    try {
      ({ user, also: invite } = await createAccount({
        email: address, password, name, lang: req.query.lang,
        alsoInTransaction: inviteToken !== undefined ? (tx, made) => claimInvite(tx, inviteToken, made, 'register') : undefined,
      }));
    } catch (err) {
      if (err instanceof EmailTakenError) { fail(res, 409, 'email_taken', 'Email already registered'); return; }
      throw err;
    }

    const payload = { userId: user.id, email: user.email };
    res.status(201).json({
      user: safeUser(user),
      tokens: {
        accessToken: generateAccessToken(payload),
        refreshToken: generateRefreshToken(payload),
      },
      ...(invite ? { invite: { workspace: invite.workspace, role: invite.role, memberId: invite.memberId } } : {}),
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    if (err instanceof HttpError) {
      failWith(res, err.status, errorBody(err));
      return;
    }
    console.error('Register error:', err instanceof Error ? err.message : 'unknown');
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

declareBody('POST', '/auth/login', loginSchema, { public: true });
router.post('/login', async (req, res) => {
  try {
    // Wrong attempts are counted per sender and address together and per sender, which refuse
    // (even the right password) when they are full; and per address over every sender, which
    // only holds the answer back longer and longer (lib/attempt-limit.ts). So nobody can lock
    // another person out, and an address without an account is answered exactly like one with.
    const sender = senderOf(req);
    const email = bodyEmail(req.body);
    const pair: Counted = [BUCKETS.loginPair, `${sender}|${email}`];
    const counted: Counted[] = [pair, [BUCKETS.loginSender, sender], ...(email ? [[BUCKETS.loginAddress, email] as Counted] : [])];
    const wait = waitFor(counted);
    if (wait) { refuseTooMany(res, wait, 'Too many login attempts. Please try again later.'); return; }
    await holdBack(counted);

    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) { countAttempt(counted); throw parsed.error; }
    const { password } = parsed.data;

    const user = await findAccountByEmail(parsed.data.email);
    // Compared also without an account, against the stand-in: the same answer in about the same time.
    const matches = await bcrypt.compare(password, user?.passwordHash ?? await standInHash());
    if (!user || !matches) {
      countAttempt(counted);
      fail(res, 401, 'invalid_credentials', 'Invalid credentials');
      return;
    }

    // The right password: this sender and address start from nothing again.
    forgetAttempts([pair]);

    const payload = { userId: user.id, email: user.email };
    res.json({
      user: safeUser(user),
      tokens: {
        accessToken: generateAccessToken(payload),
        refreshToken: generateRefreshToken(payload),
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Login error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

declareBody('POST', '/auth/refresh', ['refreshToken'], { public: true });
router.post('/refresh', async (req, res) => {
  try {
    // Every attempt per sender, invalid ones per sender, and per account when the token is
    // valid: a forged token never names whose count it uses (lib/attempt-limit.ts).
    const sender = senderOf(req);
    const perSender: Counted[] = [[BUCKETS.refreshSender, sender], [BUCKETS.refreshInvalid, sender]];
    const senderWait = waitFor(perSender);
    if (senderWait) { refuseTooMany(res, senderWait, 'Too many token refreshes. Please try again later.'); return; }
    countAttempt([[BUCKETS.refreshSender, sender]]);

    const { refreshToken } = req.body;
    if (!refreshToken) {
      countAttempt([[BUCKETS.refreshInvalid, sender]]);
      fail(res, 400, 'invalid_request', 'Refresh token required');
      return;
    }

    let payload;
    try {
      payload = verifyRefreshToken(refreshToken);
    } catch {
      countAttempt([[BUCKETS.refreshInvalid, sender]]);
      fail(res, 401, 'unauthenticated', 'Invalid refresh token');
      return;
    }
    const account: Counted[] = [[BUCKETS.refreshAccount, String(payload.userId)]];
    const accountWait = waitFor(account);
    if (accountWait) { refuseTooMany(res, accountWait, 'Too many token refreshes. Please try again later.'); return; }
    countAttempt(account);

    const user = await db.query.users.findFirst({
      where: eq(users.id, payload.userId),
    });
    if (!user) {
      fail(res, 401, 'unauthenticated', 'User not found');
      return;
    }

    const newPayload = { userId: user.id, email: user.email };
    res.json({
      tokens: {
        accessToken: generateAccessToken(newPayload),
        refreshToken: generateRefreshToken(newPayload),
      },
    });
  } catch {
    fail(res, 401, 'unauthenticated', 'Invalid refresh token');
  }
});

/**
 * `POST /auth/media-cookie`: the cookie that lets the app's players read `/uploads` (
 * lib/media-cookie.ts, middleware/uploads-access.ts). For the session of this request's access
 * token, which it never outlives: its expiry is that token's. Set as `Set-Cookie`, and given in
 * the body as well (`data`: name, value, path, expiresAt and the attributes), because the app
 * puts it in its cookie store itself, for the server's host and port only. One route, called
 * after sign-in, after each refresh and at launch with a stored session, so the answers of
 * sign-in and refresh stay as they were and an app already signed in gets one too.
 */
declareBody('POST', '/auth/media-cookie', [], { public: true });
router.post('/media-cookie', requireAuth, (req, res) => {
  const user = req.user!;
  const exp = (user as { exp?: unknown }).exp;
  if (typeof exp !== 'number' || exp * 1000 <= Date.now()) {
    fail(res, 401, 'unauthenticated', 'Invalid or expired token');
    return;
  }
  const value = generateMediaToken(user, exp);
  const expiresAt = new Date(exp * 1000);
  // Secure only when this request came over https: TLS here, or X-Forwarded-Proto from the
  // proxy TRUST_PROXY names (Express believes it from nobody else; lib/media-cookie.ts).
  const secure = req.secure;
  res.setHeader('Set-Cookie', mediaCookieHeader(value, expiresAt, secure));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ data: { name: MEDIA_COOKIE, value, expiresAt: expiresAt.toISOString(), ...mediaCookieAttributes(secure) } });
});

router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await db.query.users.findFirst({
      where: eq(users.id, req.user!.userId),
    });
    if (!user) {
      fail(res, 404, 'not_found', 'User not found', { what: 'user' });
      return;
    }
    // `server`: what a signed-in client may know about this server (not in /health, which
    // answers anybody). The app reads it when it starts and after signing in.
    // hdrToSdr: this server's ffmpeg tone-maps an HLG or PQ film to SDR in a render and a
    // thumbnail (lib/hdr.ts); false when it cannot (older than ffmpeg 8) or there is no ffmpeg.
    res.json({ data: safeUser(user), server: { ...sessionServerInfo(), hdrToSdr: hdrToSdrAvailable(), ...runServerInfo() } });
  } catch (err) {
    console.error('Me error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Change password (authenticated)
// ============================================

declareBody('PUT', '/auth/password', changePasswordSchema, { public: true });
router.put('/password', requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);

    const user = await db.query.users.findFirst({
      where: eq(users.id, req.user!.userId),
    });
    if (!user) {
      fail(res, 404, 'not_found', 'User not found', { what: 'user' });
      return;
    }

    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) {
      fail(res, 400, 'wrong_current_password', 'Current password is incorrect');
      return;
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await db.update(users)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(users.id, user.id));

    res.json({ message: 'Password changed successfully' });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Change password error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Forgot password (generates reset token)
// ============================================

declareBody('POST', '/auth/forgot-password', forgotPasswordSchema, { public: true });
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = forgotPasswordSchema.parse(req.body);

    const user = await findAccountByEmail(email);

    // Always return success to prevent email enumeration
    if (!user) {
      res.json({ message: 'If an account with that email exists, a password reset link has been sent.' });
      return;
    }

    // Generate a secure reset token
    const resetToken = randomBytes(32).toString('hex');
    const resetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    // Only the token's SHA-256 is kept: the token itself is in the mail and nowhere else, so
    // a copy of the database cannot be used to take an account over.
    await db.update(users)
      .set({
        passwordResetToken: null,
        passwordResetTokenHash: resetTokenHash(resetToken),
        passwordResetExpires: resetExpires,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id));

    const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
    const resetUrl = `${clientUrl}/reset-password?token=${resetToken}`;

    await sendPasswordResetEmail(user.email, resetUrl, user.name);

    res.json({ message: 'If an account with that email exists, a password reset link has been sent.' });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Forgot password error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Reset password (uses token from email)
// ============================================

declareBody('POST', '/auth/reset-password', resetPasswordSchema, { public: true });
router.post('/reset-password', async (req, res) => {
  try {
    const { token, newPassword } = resetPasswordSchema.parse(req.body);

    // Found by the token's hash, and the hash compared once more in constant time. A token
    // from before the hashes (plain text in the old column) is not looked for: migration 0006
    // emptied them.
    const hash = resetTokenHash(token);
    const user = await db.query.users.findFirst({
      where: eq(users.passwordResetTokenHash, hash),
    });
    const matches = !!user?.passwordResetTokenHash
      && timingSafeEqual(Buffer.from(user.passwordResetTokenHash, 'utf8'), Buffer.from(hash, 'utf8'));

    if (!user || !matches || !user.passwordResetExpires || new Date() > user.passwordResetExpires) {
      fail(res, 400, 'invalid_reset_token', 'Invalid or expired reset token');
      return;
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await db.update(users)
      .set({
        passwordHash,
        // Used up: the same token does not work twice.
        passwordResetToken: null,
        passwordResetTokenHash: null,
        passwordResetExpires: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id));

    res.json({ message: 'Password has been reset successfully' });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Reset password error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Update profile (name)
// ============================================

declareBody('PUT', '/auth/profile', updateProfileSchema, { public: true });
router.put('/profile', requireAuth, async (req, res) => {
  try {
    const { name } = updateProfileSchema.parse(req.body);

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (name !== undefined) updates.name = name;

    const [updated] = await db.update(users)
      .set(updates)
      .where(eq(users.id, req.user!.userId))
      .returning();

    if (!updated) {
      fail(res, 404, 'not_found', 'User not found', { what: 'user' });
      return;
    }

    res.json({ data: safeUser(updated) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Update profile error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Upload avatar
// ============================================

const avatarForm = declareForm('POST', '/auth/avatar', [], { public: true, why: 'the picture only: the form has no text fields' });
router.post('/avatar', requireAuth, receiveFile(avatarUpload.single('avatar'), { fileFields: ['avatar'], maxBytes: AVATAR_MAX_BYTES }), avatarForm, async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      fail(res, 400, 'no_file', 'No image file provided');
      return;
    }

    const apiUrl = process.env.API_URL || `http://localhost:${process.env.PORT || 3001}`;
    const avatarUrl = `/uploads/avatars/${file.filename}`;

    const [updated] = await db.update(users)
      .set({ avatarUrl, updatedAt: new Date() })
      .where(eq(users.id, req.user!.userId))
      .returning();

    if (!updated) {
      fail(res, 404, 'not_found', 'User not found', { what: 'user' });
      return;
    }

    res.json({ data: safeUser(updated) });
  } catch (err) {
    console.error('Avatar upload error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
