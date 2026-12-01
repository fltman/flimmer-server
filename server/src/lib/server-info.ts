/**
 * What `GET /health` reports: the server's name and the version from server/package.json,
 * read once at startup. Clients use the version to require a minimum server. `mode` is
 * "local" for the app's own helper on this Mac and "server" otherwise.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { MODE } from './runtime.js';
import { testServerInfo } from './test-server.js';

export const SERVER_NAME = 'flimmer-server';

/** This file lives in server/src/lib (dev) or server/dist/lib (build); `../..` is server/. */
const PACKAGE_JSON = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../package.json');

export function readServerVersion(file = PACKAGE_JSON): string {
  try {
    const version = JSON.parse(fs.readFileSync(file, 'utf8')).version;
    return typeof version === 'string' && version ? version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const SERVER_VERSION = readServerVersion();

export function healthBody(now = new Date()) {
  // `testServer` is there only in a checked test server (lib/test-server.ts): the E2E scripts
  // refuse a server whose answer does not have it.
  const testServer = testServerInfo();
  return { status: 'ok', name: SERVER_NAME, version: SERVER_VERSION, mode: MODE, timestamp: now.toISOString(), ...(testServer ? { testServer } : {}) };
}
