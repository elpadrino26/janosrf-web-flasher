CREATE TABLE IF NOT EXISTS spent_challenges (
  id TEXT PRIMARY KEY,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS spent_challenges_expires ON spent_challenges (expires);
