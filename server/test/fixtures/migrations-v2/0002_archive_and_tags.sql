-- Fixture: version 2 adds a column with a default, backfills another, and adds a table.
ALTER TABLE notes ADD COLUMN archived_at timestamptz;
ALTER TABLE notes ADD COLUMN word_count integer NOT NULL DEFAULT 0;
UPDATE notes SET word_count = array_length(regexp_split_to_array(trim(coalesce(body, '')), '\s+'), 1) WHERE coalesce(body, '') <> '';
CREATE TABLE tags (
  id serial PRIMARY KEY,
  note_id integer NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  label text NOT NULL
);
