import 'dotenv/config';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  const res = await pool.query("SELECT model_id FROM workspace_enabled_models WHERE model_id LIKE '%kling%'");
  console.log('Enabled Kling models:', res.rows.map(r => r.model_id));

  const all = await pool.query("SELECT model_id FROM workspace_enabled_models WHERE model_id LIKE '%video%' OR model_id LIKE '%kling%' OR model_id LIKE '%sora%'");
  console.log('All video-related enabled:', all.rows.map(r => r.model_id));

  await pool.end();
}

main();
