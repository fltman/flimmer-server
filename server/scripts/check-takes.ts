import 'dotenv/config';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  // Find the "ELIAS CROWE - Line 2" shot
  const shotRes = await pool.query("SELECT id, name FROM shots WHERE name LIKE '%Line 2%' LIMIT 5");
  for (const shot of shotRes.rows) {
    console.log(`\nShot: ${shot.name} (${shot.id})`);

    // Get clips for this shot
    const clipRes = await pool.query(
      "SELECT id, name, sort_order, duration FROM clips WHERE shot_id = $1 ORDER BY sort_order",
      [shot.id]
    );

    for (const clip of clipRes.rows) {
      const takeRes = await pool.query(
        "SELECT t.id, t.version, t.clip_id, t.is_selected, a.type, a.url FROM takes t JOIN assets a ON t.asset_id = a.id WHERE t.shot_id = $1 AND t.clip_id = $2 ORDER BY t.version",
        [shot.id, clip.id]
      );
      console.log(`  Clip ${clip.sort_order + 1} (${clip.id.substring(0,8)}): ${takeRes.rows.length} takes`);
      for (const take of takeRes.rows) {
        const isLipsync = take.url?.includes('lipsync');
        console.log(`    v${take.version} ${take.is_selected ? '(selected)' : ''} ${isLipsync ? '[LIPSYNC]' : '[OTHER]'} clip_id=${take.clip_id?.substring(0,8)}`);
      }
    }

    // Check for orphan takes (no clipId or wrong clipId)
    const orphanRes = await pool.query(
      "SELECT t.id, t.version, t.clip_id FROM takes t WHERE t.shot_id = $1 AND (t.clip_id IS NULL OR t.clip_id NOT IN (SELECT id FROM clips WHERE shot_id = $1))",
      [shot.id]
    );
    if (orphanRes.rows.length > 0) {
      console.log(`  ORPHAN TAKES: ${orphanRes.rows.length}`);
    }
  }

  await pool.end();
}

main();
