/**
 * What `npm run user:create` reads: its arguments, and the password, which is NEVER an argument
 * (a command line is seen by every user of the machine in `ps` and kept in the shell's history).
 * Pure: no database, no environment, so it is tested on its own.
 */

export interface UserCreateArgs {
  email: string;
  name: string;
  serverAdmin: boolean;
  lang?: string;
}

export const USAGE = `Makes an account on this server (the user and a personal workspace it owns).

  npm run user:create -- --email <address> --name <name> [--server-admin] [--lang sv]

  --email         the address to sign in with (stored in lower case)
  --name          the name shown to others
  --server-admin  the address is one of SERVER_ADMIN_EMAILS: it is made as the server's
                  administrator. Required for such an address, refused for any other
  --lang sv       the workspace is named in Swedish ("Nora Nybergs arbetsyta")

The password is asked for twice in the terminal and not shown. Without a terminal it is
the first line of standard input. It is never an argument.`;

/** The arguments, or the reason they are not usable. */
export function parseUserCreateArgs(argv: readonly string[]): { args?: UserCreateArgs; error?: string; help?: boolean } {
  const out: Partial<UserCreateArgs> = { serverAdmin: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const valueOf = () => inline ?? argv[++i];
    switch (flag) {
      case '--help': case '-h': return { help: true };
      case '--server-admin': out.serverAdmin = true; break;
      case '--email': out.email = valueOf(); break;
      case '--name': out.name = valueOf(); break;
      case '--lang': out.lang = valueOf(); break;
      case '--password': case '-p':
        return { error: 'The password is never given as an argument: it is asked for in the terminal (or read from standard input)' };
      default: return { error: `Unknown argument: ${flag}` };
    }
  }
  if (!out.email?.trim()) return { error: '--email is required' };
  if (!out.name?.trim()) return { error: '--name is required' };
  return { args: { email: out.email.trim(), name: out.name.trim(), serverAdmin: out.serverAdmin!, ...(out.lang ? { lang: out.lang } : {}) } };
}

/** What `readSecret` needs of a terminal (process.stdin is one). */
export interface SecretInput extends NodeJS.EventEmitter {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
  setEncoding?(encoding: BufferEncoding): unknown;
}

export class InputCancelled extends Error {
  constructor() { super('Cancelled'); this.name = 'InputCancelled'; }
}

/**
 * Reads one line from a terminal WITHOUT ECHO: the terminal is put in raw mode, nothing of what
 * is typed is written anywhere (not even a `*` per character), and the mode is put back
 * afterwards, also on Control-C (`InputCancelled`). Backspace takes the last character back.
 */
export function readSecret(prompt: string, input: SecretInput, output: { write(text: string): unknown }): Promise<string> {
  if (!input.isTTY || !input.setRawMode) return Promise.reject(new Error('readSecret needs a terminal'));
  output.write(prompt);
  return new Promise((resolve, reject) => {
    let typed = '';
    const finish = (error?: Error) => {
      input.removeListener('data', onData);
      input.setRawMode!(false);
      input.pause();
      output.write('\n');
      if (error) reject(error); else resolve(typed);
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n') { finish(); return; }
        if (ch === '\u0003') { finish(new InputCancelled()); return; }            // Control-C
        if (ch === '\u0004') { if (!typed) { finish(new InputCancelled()); return; } continue; } // Control-D on an empty line
        if (ch === '\u007f' || ch === '\b') { typed = [...typed].slice(0, -1).join(''); continue; }
        if (ch < ' ') continue;                                                   // other control characters
        typed += ch;
      }
    };
    input.setRawMode!(true);
    input.setEncoding?.('utf8');
    input.on('data', onData);
    input.resume();
  });
}

/** The first line of a stream that is not a terminal (a pipe), without its line ending. */
export function readFirstLine(input: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const done = () => { input.removeListener('data', onData); input.removeListener('end', done); resolve(text.split(/\r?\n/)[0]); };
    const onData = (chunk: Buffer | string) => { text += String(chunk); if (/\r?\n/.test(text)) { done(); (input as any).pause?.(); } };
    input.on('data', onData);
    input.once('end', done);
    input.once('error', reject);
  });
}
