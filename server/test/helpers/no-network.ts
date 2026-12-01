/**
 * Proof that a test file touches no network: every name lookup that was not injected, and
 * every socket opened to anything but 127.0.0.1, is recorded AND fails on the spot.
 *
 *   const network = forbidNetwork();        // before the code under test is imported
 *   after(() => network.restore());
 *   test('…', () => { …; network.assertUntouched(); });
 *
 * Opening a socket to an address written as a number asks no name server, so a listener on
 * 127.0.0.1 works; a socket to a NAME would go through `dns.lookup`, which throws here.
 */
import dns from 'node:dns';
import net from 'node:net';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';

export function forbidNetwork() {
  const lookups: string[] = [];
  const connections: string[] = [];
  const saved = { lookup: dns.lookup, promisesLookup: dns.promises.lookup, resolve: dns.resolve, connect: net.Socket.prototype.connect };
  const refuseLookup = (host: unknown) => { lookups.push(String(host)); throw new Error(`a test asked a name server for ${String(host)}`); };
  // An address written as a number is not a question to a name server (`listen('127.0.0.1')`
  // passes through here): only names are refused.
  (dns as any).lookup = (host: unknown, ...rest: any[]) => (net.isIP(String(host)) ? (saved.lookup as any)(host, ...rest) : refuseLookup(host));
  (dns.promises as any).lookup = async (host: unknown, ...rest: any[]) => (net.isIP(String(host)) ? (saved.promisesLookup as any)(host, ...rest) : refuseLookup(host));
  (dns as any).resolve = refuseLookup;
  (net.Socket.prototype as any).connect = function (this: net.Socket, ...args: any[]) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof options === 'object' && options !== null ? (options.host ?? (options.path ? 'unix' : 'localhost')) : (typeof args[1] === 'string' ? args[1] : 'localhost');
    if (host !== '127.0.0.1' && host !== 'unix') {
      connections.push(String(host));
      throw new Error(`a test opened a connection to ${String(host)}`);
    }
    return saved.connect.apply(this, args as any);
  };
  syncBuiltinESMExports();
  return {
    lookups, connections,
    assertUntouched() {
      assert.deepEqual(lookups, [], 'no name server was asked');
      assert.deepEqual(connections, [], 'no connection left this machine');
    },
    restore() {
      (dns as any).lookup = saved.lookup; (dns.promises as any).lookup = saved.promisesLookup; (dns as any).resolve = saved.resolve;
      (net.Socket.prototype as any).connect = saved.connect;
      syncBuiltinESMExports();
    },
  };
}
