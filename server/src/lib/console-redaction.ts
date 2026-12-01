/**
 * Imported first by both entry points (src/index.ts, src/local/main.ts), for its effect: from
 * here on everything this process prints through `console` has addresses cut to their host and
 * `data:` URIs, keys and long bodies taken out (lib/provider-log.ts says why and how).
 */
import { installConsoleRedaction } from './provider-log.js';

installConsoleRedaction();
