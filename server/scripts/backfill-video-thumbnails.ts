/**
 * Backfill thumbnails for video assets that don't have one (or whose
 * thumbnailUrl points at the .mp4 file itself — legacy lipsync output).
 *
 * Also fixes shots whose thumbnailUrl is a video file so the filmstrip
 * renders a still image again.
 *
 * Run: cd server && npx --no tsx scripts/backfill-video-thumbnails.ts
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { eq, or, isNull, and, like } from 'drizzle-orm';
import * as schema from '../src/db/schema.js';
import { generateVideoThumbnail, resolveLocalPath } from '../src/services/thumbnails.js';

(async () => {
  const connectionString = process.env.DATABASE_URL
    || 'postgresql://videoproducer:videoproducer_dev@localhost:5432/videoproducer';
  const pool = new pg.Pool({ connectionString });
  const db = drizzle(pool, { schema });

  // --- 1) Assets ---
  // Any video asset whose thumbnailUrl is empty OR points at an .mp4/.webm
  const videoAssets = await db.query.assets.findMany({
    where: and(
      eq(schema.assets.type, 'video'),
      or(
        isNull(schema.assets.thumbnailUrl),
        like(schema.assets.thumbnailUrl, '%.mp4'),
        like(schema.assets.thumbnailUrl, '%.webm'),
      ),
    ),
  });

  console.log(`Found ${videoAssets.length} video assets missing a still thumbnail.`);

  let assetOk = 0;
  let assetFail = 0;
  for (const asset of videoAssets) {
    const localPath = resolveLocalPath(asset.url);
    if (!localPath) {
      console.warn(`  SKIP ${asset.id} — cannot resolve local path from ${asset.url}`);
      assetFail++;
      continue;
    }
    try {
      const thumbUrl = await generateVideoThumbnail(localPath, asset.id);
      if (thumbUrl) {
        await db.update(schema.assets)
          .set({ thumbnailUrl: thumbUrl })
          .where(eq(schema.assets.id, asset.id));
        console.log(`  ✓ ${asset.filename}`);
        assetOk++;
      } else {
        console.warn(`  FAIL ${asset.id} — generateVideoThumbnail returned null`);
        assetFail++;
      }
    } catch (err) {
      console.warn(`  FAIL ${asset.id}:`, (err as Error).message);
      assetFail++;
    }
  }

  // --- 2) Shots ---
  // Shots whose thumbnailUrl ends in .mp4/.webm: redirect them to the
  // thumbnailUrl of their currently selected take's asset, if available.
  const shotsWithBadThumb = await db.query.shots.findMany({
    where: or(
      like(schema.shots.thumbnailUrl, '%.mp4'),
      like(schema.shots.thumbnailUrl, '%.webm'),
    ),
    with: {
      takes: { with: { asset: true } },
    },
  });

  console.log(`\nFound ${shotsWithBadThumb.length} shots with video thumbnailUrl.`);

  let shotOk = 0;
  for (const shot of shotsWithBadThumb) {
    const selectedTake = shot.takes?.find((t) => t.isSelected)
      || shot.takes?.[shot.takes.length - 1];
    const newThumb = selectedTake?.asset?.thumbnailUrl;
    if (newThumb && !newThumb.endsWith('.mp4') && !newThumb.endsWith('.webm')) {
      await db.update(schema.shots)
        .set({ thumbnailUrl: newThumb })
        .where(eq(schema.shots.id, shot.id));
      console.log(`  ✓ ${shot.name} → ${newThumb}`);
      shotOk++;
    }
  }

  console.log(`\nSummary:`);
  console.log(`  Assets updated: ${assetOk} ok, ${assetFail} fail`);
  console.log(`  Shots updated:  ${shotOk}`);

  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
