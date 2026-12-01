import { config as loadDotenv } from 'dotenv';
import { defineConfig } from 'drizzle-kit';

// Same .env files as the server (run from server/): server/.env first, then the repo root .env.
// Variables already set in the environment win.
loadDotenv({ path: ['.env', '../.env'], quiet: true });

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set. See .env.example in the repository root.');
}

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
