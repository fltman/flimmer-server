/**
 * Migration: create default clips for existing shots and link their takes.
 * Run: npx --no tsx scripts/migrate-clips.ts
 */
import 'dotenv/config';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, isNull } from 'drizzle-orm';
import * as schema from '../src/db/schema.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool, { schema });

async function main() {
  // Find all shots that have no clips yet
  const allShots = await db.select({ id: schema.shots.id }).from(schema.shots);
  const existingClips = await db.select({ shotId: schema.clips.shotId }).from(schema.clips);
  const shotsWithClips = new Set(existingClips.map(c => c.shotId));
  const shotsNeedingClips = allShots.filter(s => !shotsWithClips.has(s.id));

  console.log(`Found ${shotsNeedingClips.length} shots without clips (${allShots.length} total)`);

  for (const shot of shotsNeedingClips) {
    // Create a default clip for this shot
    const [clip] = await db.insert(schema.clips).values({
      shotId: shot.id,
      name: null,
      sortOrder: 0,
    }).returning();

    // Update all takes for this shot that have no clipId
    await db.update(schema.takes)
      .set({ clipId: clip.id })
      .where(eq(schema.takes.shotId, shot.id));

    console.log(`  Shot ${shot.id} -> clip ${clip.id}`);
  }

  // Also fix any takes with null clipId on shots that already have clips
  const orphanTakes = await db.select({ id: schema.takes.id, shotId: schema.takes.shotId })
    .from(schema.takes)
    .where(isNull(schema.takes.clipId));

  for (const take of orphanTakes) {
    const firstClip = await db.query.clips.findFirst({
      where: eq(schema.clips.shotId, take.shotId),
      orderBy: (c, { asc }) => [asc(c.sortOrder)],
    });
    if (firstClip) {
      await db.update(schema.takes)
        .set({ clipId: firstClip.id })
        .where(eq(schema.takes.id, take.id));
      console.log(`  Fixed orphan take ${take.id} -> clip ${firstClip.id}`);
    }
  }

  console.log('Migration complete!');
  await pool.end();
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
