import { type Database, SQLiteError } from "bun:sqlite";

export const FTS_INDEXES = ["messages_fts", "summaries_fts"] as const;
export type FtsIndex = (typeof FTS_INDEXES)[number];

export const FTS_INDEX_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
  USING fts5(text, content='messages', content_rowid='id');

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
  INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS summaries_fts
  USING fts5(summary, content='summaries', content_rowid='rowid');

CREATE TRIGGER IF NOT EXISTS summaries_ai AFTER INSERT ON summaries BEGIN
  INSERT INTO summaries_fts(rowid, summary) VALUES (new.rowid, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS summaries_ad AFTER DELETE ON summaries BEGIN
  INSERT INTO summaries_fts(summaries_fts, rowid, summary)
    VALUES ('delete', old.rowid, old.summary);
END;
CREATE TRIGGER IF NOT EXISTS summaries_au AFTER UPDATE ON summaries BEGIN
  INSERT INTO summaries_fts(summaries_fts, rowid, summary)
    VALUES ('delete', old.rowid, old.summary);
  INSERT INTO summaries_fts(rowid, summary) VALUES (new.rowid, new.summary);
END;
`;

// A prefix, because SQLite also reports extended codes such as SQLITE_CORRUPT_VTAB.
const hasSqliteCode = (error: unknown, code: string): error is SQLiteError =>
  error instanceof SQLiteError && error.code?.startsWith(code) === true;

export const isBusy = (error: unknown): boolean => hasSqliteCode(error, "SQLITE_BUSY");

// Rank 1 also compares the index with the table it covers; without it SQLite only
// checks that the index agrees with itself.
export const ftsIndexDamage = (db: Database, index: FtsIndex): string | null => {
  try {
    db.run(`INSERT INTO ${index}(${index}, rank) VALUES('integrity-check', 1)`);
    return null;
  } catch (error) {
    if (!hasSqliteCode(error, "SQLITE_CORRUPT")) throw error;
    return error.message;
  }
};

// SQLite reports a damaged index through its database-wide check too.
export const namesFtsIndex = (message: string): boolean =>
  FTS_INDEXES.some((index) => message.includes(index));

export const maintainFtsIndexes = (db: Database): FtsIndex[] => {
  const rebuilt = FTS_INDEXES.filter((index) => ftsIndexDamage(db, index) !== null);
  for (const index of rebuilt) db.run(`INSERT INTO ${index}(${index}) VALUES('rebuild')`);
  for (const index of FTS_INDEXES) db.run(`INSERT INTO ${index}(${index}) VALUES('optimize')`);
  return rebuilt;
};
