/**
 * Helpers for PATCH bodies where a field can be left out (unchanged), set, or sent as an
 * explicit `null` (cleared). Routes used to treat a missing field and `null` the same, so a
 * value could be replaced but never emptied.
 */
import { z } from 'zod';

/**
 * A shot's due date. Accepts a calendar day (`2026-11-20`, stored as 12:00 UTC so every
 * time zone reads the same day) or a full ISO timestamp; `null` clears it.
 */
export const dueDateField = z
  .union([
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD'),
    z.string().datetime({ offset: true }),
  ])
  .nullable()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value === null) return value;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00.000Z`) : new Date(value);
    if (Number.isNaN(date.getTime())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid date' });
      return z.NEVER;
    }
    return date;
  });

/**
 * What a settings PATCH does with one key: `undefined` (absent) leaves it, `null` or an empty
 * string clears it, anything else sets it.
 */
export type SettingChange = { kind: 'keep' } | { kind: 'clear' } | { kind: 'set'; value: string };

export function settingChange(value: unknown): SettingChange {
  if (value === undefined) return { kind: 'keep' };
  if (value === null) return { kind: 'clear' };
  if (typeof value !== 'string') return { kind: 'keep' };
  const trimmed = value.trim();
  return trimmed ? { kind: 'set', value: trimmed } : { kind: 'clear' };
}
