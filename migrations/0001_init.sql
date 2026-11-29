-- What is in the search indexes. Written only by the indexer (the queue consumer).
CREATE TABLE manifest (
  path       TEXT PRIMARY KEY,
  sha        TEXT NOT NULL,     -- Git blob sha of the indexed version
  chunks     INTEGER NOT NULL,  -- how many chunks (and vectors) the note has
  indexed_at TEXT NOT NULL      -- ISO 8601, UTC
);

-- Keyword index: one row per chunk, the same chunks that are embedded into Vectorize.
-- Ignores case and accents; the prefix index keeps 3-character prefix queries fast.
CREATE VIRTUAL TABLE chunks_fts USING fts5(
  path UNINDEXED,
  seq UNINDEXED,
  text,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '3'
);
