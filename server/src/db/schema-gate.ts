/**
 * Imported by index.ts right after the configuration and the test server's check, before any
 * route module: in server mode the database must be at this server's schema version, or the
 * server does not start (db/schema-check.ts). Local mode checks while it opens the database
 * (local/main.ts), before index.ts is loaded.
 */
import { STANDALONE } from '../lib/runtime.js';
import { refuseUnlessSchemaCurrent } from './schema-check.js';

if (!STANDALONE) await refuseUnlessSchemaCurrent('Flimmer server');
