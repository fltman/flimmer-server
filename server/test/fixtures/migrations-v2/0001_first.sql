-- Fixture: schema version 1 of a made-up app (see test/migrations.test.ts).
CREATE TABLE notes (
  id serial PRIMARY KEY,
  title text NOT NULL,
  body text
);
CREATE INDEX notes_title_idx ON notes (title);
