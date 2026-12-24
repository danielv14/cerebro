import { type Database, SQLiteError } from "bun:sqlite";
import fs from "node:fs";
import { count } from "./db.ts";
import { isDigestInput } from "./digest/signature.ts";
import { parseLine, type SessionFile, type SourceAdapter } from "./sources/adapter.ts";

// Bytes, not characters: the per-file cursor is a byte offset, and 0x0A never
// appears inside a UTF-8 multibyte sequence, so a newline split is safe.
const readRange = (path: string, start: number, size: number): Buffer => {
  const length = size - start;
  if (length <= 0) return Buffer.alloc(0);

  const fd = fs.openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    let offset = 0;
    let position = start;
    while (offset < length) {
      const read = fs.readSync(fd, buf, offset, length - offset, position);
      if (read === 0) break;
      offset += read;
      position += read;
    }
    return offset === length ? buf : buf.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
};

// The cursor only advances past a trailing '\n', or past a final line that parses
// cleanly without one; an unparseable tail is a mid-write line left for the next
// run (invariant #1).
export const splitBuffer = (buf: Buffer, start: number): { lines: string[]; cursor: number } => {
  // No newline at all gives lastNewline -1: lines stay empty, the cursor stays at
  // `start`, and the whole buffer is the tail, so one rule covers both cases.
  const lastNewline = buf.lastIndexOf(0x0a);
  const lines = lastNewline >= 0 ? buf.subarray(0, lastNewline).toString("utf8").split("\n") : [];
  let cursor = start + lastNewline + 1;

  const tail = buf
    .subarray(lastNewline + 1)
    .toString("utf8")
    .trim();
  if (tail && parseLine(tail) !== undefined) {
    lines.push(tail);
    cursor = start + buf.length;
  }
  return { lines, cursor };
};

export type FileChange = "new" | "grown" | "truncated";

// `change` is null under --full and --rebuild, which read every file whatever its
// cursor says.
export type FilePlan =
  | { read: false; outcome: "unchanged" | "not-indexable" }
  | { read: true; start: number; change: FileChange | null };

export interface Cursor {
  bytes_indexed: number;
  mtime_ms: number;
  is_digest: number;
}

// "rebuild" also re-runs the digest guard on flagged files: the one way to clear a
// flag the guard no longer agrees with.
export type IndexMode = "incremental" | "full" | "rebuild";

export const planFileRead = (
  state: Cursor | null,
  file: SessionFile,
  mode: IndexMode,
): FilePlan => {
  // A digest-flagged file stays excluded even when it grows: the content guard only
  // inspects reads that start at byte 0.
  if (state?.is_digest && mode !== "rebuild") return { read: false, outcome: "not-indexable" };
  if (mode !== "incremental") return { read: true, start: 0, change: null };
  if (!state) return { read: true, start: 0, change: "new" };

  const start = state.bytes_indexed;
  if (start > file.size) return { read: true, start: 0, change: "truncated" };
  if (start === file.size && state.mtime_ms === file.mtimeMs) {
    return { read: false, outcome: "unchanged" };
  }
  return { read: true, start, change: "grown" };
};

// Returns null on an empty scan: that almost always means a transient readdir
// failure, so "unknown" stays distinguishable from "no orphans".
export const orphanedCursorPaths = (db: Database, files: SessionFile[]): string[] | null => {
  if (files.length === 0) return null;
  const present = new Set(files.map((file) => file.path));
  const cursors = db.query("SELECT source_file FROM index_state").all() as {
    source_file: string;
  }[];
  return cursors.map((row) => row.source_file).filter((path) => !present.has(path));
};

export interface ScannedFile {
  file: SessionFile;
  start: number;
  change: FileChange | null;
  lines: string[];
  cursor: number;
}

// "pending" is a file with no complete line yet; "not-indexable" is cerebro's own
// digest transcript.
export type FileOutcome =
  | { kind: "unchanged" | "not-indexable"; scanned?: ScannedFile }
  | { kind: "pending" | "ingest"; scanned: ScannedFile };

// The digest check only fires on a read from byte 0: a mid-file incremental read
// opens on an arbitrary turn.
export const scannedOutcome = (
  { file, start, lines, cursor }: ScannedFile,
  classify: SourceAdapter["classifyLines"],
): FileOutcome["kind"] => {
  if (cursor === start) return start > 0 && start === file.size ? "unchanged" : "pending";
  if (file.kind === "session" && start === 0) {
    for (const classified of classify(lines)) {
      if (classified.kind !== "message") continue;
      if (classified.role === "user" && isDigestInput(classified.text)) return "not-indexable";
      break;
    }
  }
  return "ingest";
};

export const cursorWriter = (db: Database) => {
  const save = db.query(
    `INSERT INTO index_state (source_file, bytes_indexed, mtime_ms, indexed_at, is_digest)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(source_file) DO UPDATE SET
       bytes_indexed = excluded.bytes_indexed,
       mtime_ms      = excluded.mtime_ms,
       indexed_at    = excluded.indexed_at,
       is_digest     = excluded.is_digest`,
  );
  return (file: SessionFile, bytes: number, isDigest: boolean): void => {
    save.run(file.path, bytes, file.mtimeMs, new Date().toISOString(), isDigest ? 1 : 0);
  };
};

export const countCursors = (db: Database): number =>
  count(db, "SELECT COUNT(*) AS c FROM index_state");

export const pruneCursors = (db: Database, paths: string[]): void => {
  const drop = db.query("DELETE FROM index_state WHERE source_file = ?");
  db.transaction(() => {
    for (const path of paths) drop.run(path);
  })();
};

export interface FileTally {
  filesToRead: number;
  newFiles: number;
  grownFiles: number;
  truncatedFiles: number;
  unchangedFiles: number;
  pendingFiles: number;
  skippedFiles: number;
}

const tallyOutcome = (tally: FileTally, { kind, scanned }: FileOutcome): void => {
  switch (kind) {
    case "unchanged":
      tally.unchangedFiles++;
      return;
    case "pending":
      tally.pendingFiles++;
      return;
    case "not-indexable":
      tally.skippedFiles++;
      return;
    case "ingest":
      tally.filesToRead++;
      if (scanned.change === "new") tally.newFiles++;
      else if (scanned.change === "grown") tally.grownFiles++;
      else if (scanned.change === "truncated") tally.truncatedFiles++;
  }
};

const readOutcome = (
  file: SessionFile,
  { start, change }: Extract<FilePlan, { read: true }>,
  classify: SourceAdapter["classifyLines"],
): FileOutcome => {
  const scanned = {
    file,
    start,
    change,
    ...splitBuffer(readRange(file.path, start, file.size), start),
  };
  return { kind: scannedOutcome(scanned, classify), scanned };
};

export type SkipSink = (line: string) => void;

// A failure while reading or parsing a file is that file's: it is reported and the
// walk goes on. A failing database would fail every file after it too, so it ends the
// run, and so does a provider nobody registered.
export const walkFiles = (
  db: Database,
  files: SessionFile[],
  mode: IndexMode,
  classifyFor: (file: SessionFile) => SourceAdapter["classifyLines"],
  handle: (outcome: FileOutcome) => void,
  onSkip?: SkipSink,
): FileTally => {
  const getState = db.query(
    "SELECT bytes_indexed, mtime_ms, is_digest FROM index_state WHERE source_file = ?",
  );
  const tally: FileTally = {
    filesToRead: 0,
    newFiles: 0,
    grownFiles: 0,
    truncatedFiles: 0,
    unchangedFiles: 0,
    pendingFiles: 0,
    skippedFiles: 0,
  };

  for (const file of files) {
    const classify = classifyFor(file);
    const plan = planFileRead(getState.get(file.path) as Cursor | null, file, mode);
    try {
      const outcome = plan.read ? readOutcome(file, plan, classify) : { kind: plan.outcome };
      handle(outcome);
      tallyOutcome(tally, outcome);
    } catch (error) {
      if (error instanceof SQLiteError) throw error;
      onSkip?.(`cerebro: skipped ${file.path}: ${(error as Error).message}`);
    }
  }
  return tally;
};
