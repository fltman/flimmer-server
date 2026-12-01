import { resolveTemplateLang } from './templates.js';

/**
 * The name of the workspace every new account gets, in the client's language: `?lang=sv` on
 * `POST /api/auth/register` gives "Nora Nybergs arbetsyta", anything else the English
 * "Nora Nyberg's Workspace" (as before languages existed). Same `?lang=` rules as templates.
 */
export function defaultWorkspaceName(userName: string, lang: unknown): string {
  const name = userName.trim();
  if (resolveTemplateLang(lang) === 'sv') {
    // Swedish genitive: no extra s after a name that already ends in s, x or z ("Lars arbetsyta").
    const genitive = /[sxz]$/i.test(name) ? name : `${name}s`;
    return `${genitive} arbetsyta`;
  }
  return `${name}'s Workspace`;
}
