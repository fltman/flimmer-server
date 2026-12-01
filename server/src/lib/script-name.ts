/**
 * A library entry's "Name in the Screenplay" (`scriptName`, 2026-12-01): the
 * name the screenplay uses for a character (its cue: "COBRA" for Otávio "O Cobra" Valente), a
 * location (the place in its scene heading) or a prop. Optional, set by the user only: the
 * server never guesses one from the name. Not unique: two entries may say the same.
 *
 * In a body (POST and PATCH of /characters, /locations, /props): a string, trimmed, at most
 * SCRIPT_NAME_MAX characters, one line (no control characters). An empty string (after the trim)
 * or `null` means none: it clears the field. Left out, the field is not touched.
 */
import { z } from 'zod';

export const SCRIPT_NAME_MAX = 200;

const CONTROL = /[\u0000-\u001f\u007f]/;

/** The body field: the stored value (`string` or `null`) after the trim. */
export const scriptNameField = z.string().nullable()
  .transform((v) => (v === null ? null : v.trim()))
  .refine((v) => v === null || v.length <= SCRIPT_NAME_MAX, { message: `scriptName: at most ${SCRIPT_NAME_MAX} characters` })
  .refine((v) => v === null || !CONTROL.test(v), { message: 'scriptName: one line, no control characters' })
  .transform((v) => (v ? v : null));

/** The value a project package carries: what the body would store, never an empty string. */
export const packageScriptName = z.string().min(1).max(SCRIPT_NAME_MAX)
  .refine((v) => v === v.trim() && !CONTROL.test(v), { message: 'scriptName: trimmed, one line' });
