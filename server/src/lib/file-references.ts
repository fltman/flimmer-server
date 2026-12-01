/**
 * Every column that may refer to a file in the uploads folder. Two things read this list:
 * the purge of the asset trash (services/asset-purge.ts: a file one of these names is kept),
 * and the local helper's check for missing media (local/media-check.ts: a file one of these
 * names must be on disk). A new column that stores an upload path or URL belongs here.
 *
 * `columns`: a text column, or `name::text` for a JSON column (URLs anywhere inside it count).
 * `self`: the column holding the purged asset's id, so its own row and versions don't count.
 * Takes, library entities, mood boards and the like refer to an asset by id, not to a file:
 * their files are the asset's (`assets.url`, `assets.thumbnail_url`). Project snapshots are
 * left out on purpose: they do not keep a file alive.
 */
export const FILE_REFERENCES: { table: string; columns: string[]; self?: string }[] = [
  { table: 'assets', columns: ['url', 'thumbnail_url'], self: 'id' },
  { table: 'asset_versions', columns: ['url', 'thumbnail_url'], self: 'asset_id' },
  { table: 'canvas_objects', columns: ['data::text'] },
  { table: 'canvas_versions', columns: ['nodes::text', 'thumbnail'] },
  { table: 'projects', columns: ['thumbnail_url'] },
  { table: 'shots', columns: ['thumbnail_url'] },
  { table: 'reference_pins', columns: ['url', 'thumbnail_url'] },
  { table: 'audio_tracks', columns: ['url'] },
  { table: 'voiceovers', columns: ['url'] },
  { table: 'prompt_history', columns: ['result_url', 'result_thumbnail'] },
  { table: 'async_jobs', columns: ['result_url'] },
  { table: 'world3d_models', columns: ['url'] },
  { table: 'users', columns: ['avatar_url'] },
  { table: 'animatics', columns: ['timeline::text'] },
  { table: 'radio_plays', columns: ['segments::text'] },
  { table: 'script_chat_attachments', columns: ['storage_path'] },
];
