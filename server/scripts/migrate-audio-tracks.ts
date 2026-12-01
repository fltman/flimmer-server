/**
 * Migration: give every project its timeline tracks and put every audio clip in one.
 *
 * Projects without tracks get "Audio 1…n" (the server's default name outside a request; the app's
 * own requests name them in its language) laid out exactly as the native app packed its
 * audio rows; clips without a track go to the first track with room, or a new one. Clips
 * that already have a track are never touched, so running it again changes nothing.
 * A project without audio gets no track (its first clip brings "Audio 1"); empty tracks made
 * by an earlier run are left as they are.
 * Safe while the server runs: each project is done in one transaction under the same
 * advisory lock the server takes when it opens a project's tracks.
 *
 * Run (after server/sql/2026-11-add-timeline-tracks.sql or `npm run db:push`):
 *   npm run migrate:audio-tracks            # every project
 *   npm run migrate:audio-tracks -- <id>…   # only these projects
 */
import '../src/config.js';
import { db } from '../src/db/index.js';
import { projects } from '../src/db/schema.js';
import { ensureAudioTracks } from '../src/services/timeline-tracks.js';

async function main() {
  const only = process.argv.slice(2).filter((a) => /^[0-9a-f-]{36}$/i.test(a));
  const ids = only.length > 0 ? only : (await db.select({ id: projects.id }).from(projects)).map((p) => p.id);
  let changed = 0;
  let created = 0;
  let assigned = 0;
  for (const id of ids) {
    const r = await ensureAudioTracks(id);
    if (r.changed) {
      changed++;
      created += r.created;
      assigned += r.assigned;
      console.log(`  ${id}: ${r.created} track(s) created, ${r.assigned} clip(s) placed`);
    }
  }
  console.log(`Audio tracks: ${ids.length} project(s) checked, ${changed} changed (${created} tracks, ${assigned} clips).`);
  await (db as any).$client.end();
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
