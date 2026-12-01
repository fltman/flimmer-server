/**
 * How a stored provider key is shown in an answer. Never the key itself.
 *
 * - The workspace's owner and its administrators (the ones who add, change and remove keys)
 *   see its first and last four characters (`sk-o...9f2c`), enough to tell which key it is.
 * - Everybody else who may read the settings, an EDITOR and a READER (`viewer`), sees only THAT
 *   a key is set (`****`), nothing of it: they cannot add or change a key, so there is nothing
 *   for them to recognise, and eight characters of a key are not for someone who was given the
 *   right to work in the project.
 * - Anyone else gets nothing: the routes refuse them before this is asked.
 */
export const KEY_IS_SET = '****';

export function maskKey(key: string): string {
  if (key.length <= 8) return KEY_IS_SET;
  return key.slice(0, 4) + '...' + key.slice(-4);
}

export function maskKeyFor(role: string | null | undefined, key: string): string {
  return role === 'owner' || role === 'admin' ? maskKey(key) : KEY_IS_SET;
}
