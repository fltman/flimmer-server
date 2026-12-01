/**
 * A certificate authority and a server certificate for `models.example`, made when a TLS test
 * first asks and never stored in the repository: the tests need a certificate that the client is
 * told to trust and that names `models.example`, and nothing else. They protect nothing.
 *
 * Made with the `openssl` command (OpenSSL or LibreSSL on the PATH; it reaches no network), in a
 * test folder (helpers/tmp.ts) that is removed again before this returns. Only the PEM
 * text is kept, in memory, for the life of the test process. EC P-256 keys, valid for two days.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { removeDir, tempDir } from './tmp.js';

export interface TestTls {
  /** The authority's certificate: what a client trusts. */
  ca: Buffer;
  /** The server's private key and certificate, for `models.example`, signed by the authority. */
  key: Buffer;
  cert: Buffer;
}

export const TEST_TLS_NAME = 'models.example';

let made: TestTls | null = null;

export function testTls(): TestTls {
  if (made) return made;
  const dir = tempDir('test-tls');
  try {
    const file = (name: string) => path.join(dir, name);
    const openssl = (args: string[]) => {
      const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
      if (r.error || r.status !== 0) {
        throw new Error(`openssl ${args[0]} failed (the TLS tests need the openssl command): ${r.error?.message ?? r.stderr.trim()}`);
      }
    };
    // A configuration of its own for each request, with its name in it (LibreSSL does not take
    // `-subj` with `prompt = no`), so that no system openssl.cnf is needed or read.
    const request = (name: string) => `[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = ${name}\n`;
    fs.writeFileSync(file('ca.cnf'), request('Flimmer test authority (tests only)'));
    fs.writeFileSync(file('server.cnf'), request(TEST_TLS_NAME));
    fs.writeFileSync(file('ca.ext'), 'basicConstraints = critical, CA:TRUE\nkeyUsage = critical, keyCertSign, cRLSign\nsubjectKeyIdentifier = hash\n');
    fs.writeFileSync(file('server.ext'), `basicConstraints = CA:FALSE\nkeyUsage = critical, digitalSignature\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:${TEST_TLS_NAME}\n`);

    openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'ca.key']);
    openssl(['req', '-new', '-config', 'ca.cnf', '-key', 'ca.key', '-out', 'ca.csr']);
    openssl(['x509', '-req', '-in', 'ca.csr', '-signkey', 'ca.key', '-days', '2', '-sha256', '-set_serial', '1', '-extfile', 'ca.ext', '-out', 'ca.pem']);

    openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'server.key']);
    openssl(['req', '-new', '-config', 'server.cnf', '-key', 'server.key', '-out', 'server.csr']);
    openssl(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-days', '2', '-sha256', '-set_serial', '2', '-extfile', 'server.ext', '-out', 'server.pem']);

    made = { ca: fs.readFileSync(file('ca.pem')), key: fs.readFileSync(file('server.key')), cert: fs.readFileSync(file('server.pem')) };
    return made;
  } finally {
    removeDir(dir);
  }
}
