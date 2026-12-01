/**
 * Backfill script: generate thumbnails for all existing assets that lack one.
 *
 * Usage:
 *   npx --no tsx server/scripts/generate-thumbnails.ts
 */

import 'dotenv/config';
import { db } from '../src/db/index.js';
import { assets } from '../src/db/schema.js';
import { isNull, eq } from 'drizzle-orm';
import {
  generateImageThumbnail,
  generateVideoThumbnail,
  resolveLocalPath,
} from '../src/services/thumbnails.js';

async function main() {
  const rows = await db
    .select({ id: assets.id, url: assets.url, type: assets.type })
    .from(assets)
    .where(isNull(assets.thumbnailUrl));

  console.log(`Found ${rows.length} assets without thumbnails`);

  let ok = 0;
  let fail = 0;

  for (const row of rows) {
    const localPath = resolveLocalPath(row.url);
    if (!localPath) {
      console.log(`  SKIP ${row.id} — cannot resolve path for ${row.url}`);
      fail++;
      continue;
    }

    let thumbUrl: string | null = null;
    if (row.type === 'video') {
      thumbUrl = await generateVideoThumbnail(localPath, row.id);
    } else {
      thumbUrl = await generateImageThumbnail(localPath, row.id);
    }

    if (thumbUrl) {
      await db.update(assets).set({ thumbnailUrl: thumbUrl }).where(eq(assets.id, row.id));
      ok++;
      console.log(`  OK   ${row.id} → ${thumbUrl}`);
    } else {
      fail++;
      console.log(`  FAIL ${row.id}`);
    }
  }

  console.log(`\nDone: ${ok} generated, ${fail} failed/skipped`);
  process.exit(0);
}

main().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
