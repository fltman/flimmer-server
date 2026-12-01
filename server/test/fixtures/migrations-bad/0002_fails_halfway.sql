-- Fixture: the first statement works, the second fails. Nothing of this may remain.
ALTER TABLE notes ADD COLUMN half_done text;
ALTER TABLE no_such_table ADD COLUMN x text;
