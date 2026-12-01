/**
 * `npm run user:create`: makes an account ON THE SERVER, for a server whose registration is
 * closed (REGISTRATION=closed, the default with NODE_ENV=production; lib/registration.ts), and
 * the only way to make the server administrator's account (an address in SERVER_ADMIN_EMAILS
 * is never registered through the API).
 *
 *   cd server && npm run build
 *   npm run user:create -- --email anna@example.com --name "Anna Andersson" [--server-admin] [--lang sv]
 *
 * Built to dist/cli/user-create.js with the rest of the server (`npm run build`): a server in
 * production runs no TypeScript. Reads the same configuration as the server (.env, the
 * environment) and refuses a database whose schema is not this server's (db/schema-check.ts).
 *
 * The password is asked for twice without echo; without a terminal it is the first line of
 * standard input. It is never an argument, and nothing of it is printed.
 *
 * Exit status: 0 made; 1 refused (the address has an account, a short password, the two did
 * not match, the address and --server-admin disagree); 2 wrong arguments; 130 cancelled.
 */
import { InputCancelled, parseUserCreateArgs, readFirstLine, readSecret, USAGE } from './user-create-input.js';

// The arguments first: --help and a wrong argument need no configuration.
const parsed = parseUserCreateArgs(process.argv.slice(2));
if (parsed.help) { console.log(USAGE); process.exit(0); }
if (!parsed.args) { console.error(`${parsed.error}\n\n${USAGE}`); process.exit(2); }
const args = parsed.args;

// The server's configuration (.env, the environment), checked as at the server's start.
await import('../config.js');

const { normalizeEmail, isServerAdminEmail } = await import('../lib/registration.js');
const email = normalizeEmail(args.email);
if (!/^[^\s@]+@[^\s@]+$/.test(email)) { console.error('--email is not an e-mail address'); process.exit(2); }

const admin = isServerAdminEmail(email);
if (admin && !args.serverAdmin) {
  console.error(`${email} is in SERVER_ADMIN_EMAILS: its account is the server administrator's. Run again with --server-admin to make it as that.`);
  process.exit(1);
}
if (!admin && args.serverAdmin) {
  console.error(`--server-admin: ${email} is not in SERVER_ADMIN_EMAILS. Add it there (in .env), restart the server, and run this again. Nothing was made.`);
  process.exit(1);
}

const { PASSWORD_MIN_LENGTH } = await import('../services/accounts.js');

async function askPassword(): Promise<string> {
  if (process.stdin.isTTY) {
    const first = await readSecret('Password (not shown): ', process.stdin, process.stderr);
    const again = await readSecret('The same again: ', process.stdin, process.stderr);
    if (first !== again) { console.error('The two passwords were not the same. Nothing was made.'); process.exit(1); }
    return first;
  }
  return readFirstLine(process.stdin);
}

let password: string;
try {
  password = await askPassword();
} catch (err) {
  if (err instanceof InputCancelled) { console.error('Cancelled. Nothing was made.'); process.exit(130); }
  throw err;
}
if ([...password].length < PASSWORD_MIN_LENGTH) {
  console.error(`The password must be at least ${PASSWORD_MIN_LENGTH} characters. Nothing was made.`);
  process.exit(1);
}

// The database must be at this server's schema version, as for the server itself.
await (await import('../db/schema-check.js')).refuseUnlessSchemaCurrent('user:create');
const { db } = await import('../db/index.js');
const { createAccount, EmailTakenError } = await import('../services/accounts.js');
let status = 0;
try {
  const { workspace } = await createAccount({ email, password, name: args.name, lang: args.lang });
  console.log(`Made the account ${email}${admin ? ' (the server administrator: SERVER_ADMIN_EMAILS)' : ''}, with the workspace "${workspace.name}".`);
} catch (err) {
  if (err instanceof EmailTakenError) {
    console.error(`${email} has an account already. Nothing was made.`);
    status = 1;
  } else {
    // The kind of failure only: a database error quotes the statement's values (the password's hash).
    const cause = (err as { cause?: { code?: string } })?.cause?.code ?? (err as { code?: string })?.code;
    console.error(`The account could not be made (${cause ? `database error ${cause}` : err instanceof Error ? err.name : 'error'}). Nothing was made.`);
    status = 1;
  }
} finally {
  await (db as unknown as { $client: { end(): Promise<void> } }).$client.end().catch(() => {});
}
process.exit(status);
