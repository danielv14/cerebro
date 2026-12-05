import type { Database } from "bun:sqlite";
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

// "skipped" is a file cerebro will never index, as against "unchanged", which is
// one it has nothing new to read from yet.
export type FileStatus = "new" | "grown" | "truncated" | "unchanged" | "skipped";

export interface FileReadPlan {
  start: number;
  status: FileStatus;
  shouldRead: boolean;
}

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
): FileReadPlan => {
  // A digest-flagged file stays excluded even when it grows: the content guard only
  // inspects reads that start at byte 0.
  if (state?.is_digest && mode !== "rebuild") {
    return { start: state.bytes_indexed, status: "skipped", shouldRead: false };
  }

  if (mode !== "incremental") {
    return { start: 0, status: state ? "grown" : "new", shouldRead: true };
  }

  const start = state ? state.bytes_indexed : 0;
  if (start > file.size) {
    return { start: 0, status: "truncated", shouldRead: true };
  }

  if (state && start === file.size && state.mtime_ms === file.mtimeMs) {
    return { start, status: "unchanged", shouldRead: false };
  }

  return { start, status: state ? "grown" : "new", shouldRead: true };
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
  plan: FileReadPlan;
  lines: string[];
  cursor: number;
}

// "nothing-new" is a read that found no complete line yet (a mid-write file).
export type FileVerdict = "digest" | "nothing-new" | "ingest";

// The digest check only fires on a read from byte 0: a mid-file incremental read
// opens on an arbitrary turn.
export const fileVerdict = (
  { file, plan, lines, cursor }: ScannedFile,
  classify: SourceAdapter["classifyLines"],
): FileVerdict => {
  if (cursor === plan.start) return "nothing-new";
  if (file.kind === "session" && plan.start === 0) {
    for (const classified of classify(lines)) {
      if (classified.kind !== "message") continue;
      if (classified.role === "user" && isDigestInput(classified.text)) {
        return "digest";
      }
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

// What one file amounts to in a run. A scanned outcome carries the read, whose
// cursor the real run saves even when it ingests nothing: recording the new mtime
// lets a touched-but-unchanged file settle to "unchanged".
export type FileOutcome =
  | { kind: "unchanged"; scanned?: ScannedFile }
  | { kind: "pending"; scanned: ScannedFile }
  | { kind: "not-indexable"; scanned?: ScannedFile }
  | { kind: "ingest"; scanned: ScannedFile };

const scannedOutcome = (
  scanned: ScannedFile,
  classify: SourceAdapter["classifyLines"],
): FileOutcome => {
  const { file, plan } = scanned;
  switch (fileVerdict(scanned, classify)) {
    case "digest":
      return { kind: "not-indexable", scanned };
    case "nothing-new":
      return plan.start > 0 && plan.start === file.size
        ? { kind: "unchanged", scanned }
        : { kind: "pending", scanned };
    case "ingest":
      return { kind: "ingest", scanned };
  }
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

export const emptyTally = (): FileTally => ({
  filesToRead: 0,
  newFiles: 0,
  grownFiles: 0,
  truncatedFiles: 0,
  unchangedFiles: 0,
  pendingFiles: 0,
  skippedFiles: 0,
});

// new/grown/truncated describe an incremental read only: --full and --rebuild read
// every file from byte 0 whatever its cursor says.
export const tallyOutcome = (tally: FileTally, outcome: FileOutcome, mode: IndexMode): void => {
  switch (outcome.kind) {
    case "unchanged":
      tally.unchangedFiles++;
      return;
    case "pending":
      tally.pendingFiles++;
      return;
    case "not-indexable":
      tally.skippedFiles++;
      return;
    case "ingest": {
      tally.filesToRead++;
      if (mode !== "incremental") return;
      const { status } = outcome.scanned.plan;
      if (status === "new") tally.newFiles++;
      else if (status === "truncated") tally.truncatedFiles++;
      else tally.grownFiles++;
    }
  }
};

// Without `onError` a per-file failure propagates, which is what the dry run
// wants; runIndex passes one so a bad file cannot abort the whole run.
export const eachFileOutcome = (
  db: Database,
  files: SessionFile[],
  mode: IndexMode,
  classifyFor: (file: SessionFile) => SourceAdapter["classifyLines"],
  handle: (outcome: FileOutcome) => void,
  onError?: (file: SessionFile, error: Error) => void,
): void => {
  const getState = db.query(
    "SELECT bytes_indexed, mtime_ms, is_digest FROM index_state WHERE source_file = ?",
  );

  for (const file of files) {
    const state = getState.get(file.path) as Cursor | null;

    const plan = planFileRead(state, file, mode);
    if (!plan.shouldRead) {
      handle({ kind: plan.status === "skipped" ? "not-indexable" : "unchanged" });
      continue;
    }

    try {
      const buf = readRange(file.path, plan.start, file.size);
      const { lines, cursor } = splitBuffer(buf, plan.start);
      handle(scannedOutcome({ file, plan, lines, cursor }, classifyFor(file)));
    } catch (error) {
      if (!onError) throw error;
      onError(file, error as Error);
    }
  }
};
