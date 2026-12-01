/**
 * One-time migration: fix shots where thumbnailUrl is a video URL (.mp4/.webm).
 * Looks up the asset's proper thumbnail, generates one if missing, then updates the shot.
 *
 * Usage: npx --no tsx server/scripts/fix-shot-thumbnails.ts
 */

import 'dotenv/config';
import { db } from '../src/db/index.js';
import { shots, takes, assets } from '../src/db/schema.js';
import { eq, or, like } from 'drizzle-orm';
import { generateVideoThumbnail, resolveLocalPath } from '../src/services/thumbnails.js';
import { existsSync } from 'fs';

async function main() {
  // Find all shots with video URLs as thumbnails
  const brokenShots = await db.query.shots.findMany({
    where: or(
      like(shots.thumbnailUrl, '%.mp4'),
      like(shots.thumbnailUrl, '%.webm'),
    ),
  });

  console.log(`Found ${brokenShots.length} shots with video URLs as thumbnails`);

  let fixed = 0;
  let failed = 0;

  for (const shot of brokenShots) {
    // Find the selected take for this shot
    const selectedTake = await db.query.takes.findFirst({
      where: eq(takes.shotId, shot.id),
      with: { asset: true },
      orderBy: (takes, { desc }) => [desc(takes.isSelected)],
    });

    if (!selectedTake?.asset) {
      console.log(`  [skip] Shot ${shot.name} — no take/asset found`);
      failed++;
      continue;
    }

    const asset = selectedTake.asset;

    // Check if asset already has a proper thumbnail
    if (asset.thumbnailUrl) {
      const thumbPath = resolveLocalPath(asset.thumbnailUrl);
      if (thumbPath && existsSync(thumbPath)) {
        await db.update(shots)
          .set({ thumbnailUrl: asset.thumbnailUrl, updatedAt: new Date() })
          .where(eq(shots.id, shot.id));
        console.log(`  [fixed] Shot "${shot.name}" -> ${asset.thumbnailUrl} (existing)`);
        fixed++;
        continue;
      }
    }

    // Generate thumbnail from video
    const sourcePath = resolveLocalPath(asset.url);
    if (!sourcePath || !existsSync(sourcePath)) {
      console.log(`  [skip] Shot "${shot.name}" — source file not found: ${asset.url}`);
      failed++;
      continue;
    }

    const thumbUrl = await generateVideoThumbnail(sourcePath, asset.id);
    if (thumbUrl) {
      await db.update(assets).set({ thumbnailUrl: thumbUrl }).where(eq(assets.id, asset.id));
      await db.update(shots).set({ thumbnailUrl: thumbUrl, updatedAt: new Date() }).where(eq(shots.id, shot.id));
      console.log(`  [fixed] Shot "${shot.name}" -> ${thumbUrl} (generated)`);
      fixed++;
    } else {
      console.log(`  [fail] Shot "${shot.name}" — thumbnail generation failed`);
      failed++;
    }
  }

  console.log(`\nDone: ${fixed} fixed, ${failed} failed/skipped out of ${brokenShots.length} total`);
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
