-- FTS5 index of people's names, so that a search finds them without regard
-- to accents and capitals. Uses people as a content table, as emails_fts
-- does with emails; triggers keep it in sync.
CREATE VIRTUAL TABLE people_fts USING fts5(
  name,
  content='people',
  content_rowid='rowid',
  tokenize="unicode61 remove_diacritics 2"
);

-- Backfill existing people into the index
INSERT INTO people_fts(rowid, name)
SELECT rowid, name FROM people;

CREATE TRIGGER people_fts_ai AFTER INSERT ON people BEGIN
  INSERT INTO people_fts(rowid, name) VALUES (new.rowid, new.name);
END;

CREATE TRIGGER people_fts_ad AFTER DELETE ON people BEGIN
  INSERT INTO people_fts(people_fts, rowid, name)
  VALUES ('delete', old.rowid, old.name);
END;

-- Only a new name touches the index: the counters change with every mail.
CREATE TRIGGER people_fts_au AFTER UPDATE OF name ON people
WHEN old.name IS NOT new.name BEGIN
  INSERT INTO people_fts(people_fts, rowid, name)
  VALUES ('delete', old.rowid, old.name);
  INSERT INTO people_fts(rowid, name) VALUES (new.rowid, new.name);
END;
