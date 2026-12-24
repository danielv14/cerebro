import { describe, expect, test } from "bun:test";
import { dryRunReport, indexResult } from "../../src/commands/index-cmd.ts";

describe("indexResult", () => {
  test("reports new messages and files touched", () => {
    expect(
      indexResult({
        newMessages: 7,
        filesScanned: 3,
        filesToRead: 2,
        newFiles: 2,
        grownFiles: 0,
        truncatedFiles: 0,
        unchangedFiles: 1,
        pendingFiles: 0,
        skippedFiles: 0,
        relinked: true,
      }),
    ).toEqual(["Indexed 7 new message(s) (2/3 files touched)."]);
  });
});

describe("dryRunReport", () => {
  test("normal incremental plan", () => {
    expect(
      dryRunReport({
        mode: "incremental",
        filesScanned: 5,
        filesToRead: 2,
        newFiles: 1,
        grownFiles: 1,
        truncatedFiles: 0,
        unchangedFiles: 3,
        pendingFiles: 0,
        skippedFiles: 0,
        newBytes: 2048,
        candidateMessages: 12,
      }),
    ).toEqual([
      "Dry run. Would index:",
      "  New messages:  12",
      "  New bytes:     2.0 KB",
      "  Files:         1 new, 1 grown, 0 truncated, 3 unchanged, 0 not indexable",
      "\nNothing written. Run `cerebro index` to apply.",
    ]);
  });

  test("nothing to index", () => {
    expect(
      dryRunReport({
        mode: "incremental",
        filesScanned: 5,
        filesToRead: 0,
        newFiles: 0,
        grownFiles: 0,
        truncatedFiles: 0,
        unchangedFiles: 5,
        pendingFiles: 0,
        skippedFiles: 0,
        newBytes: 0,
        candidateMessages: 0,
      }),
    ).toEqual([
      "Dry run: nothing to index. 5/5 files unchanged.",
      "\nNothing written. Run `cerebro index` to apply.",
    ]);
  });

  test("--full re-read", () => {
    expect(
      dryRunReport({
        mode: "full",
        filesScanned: 5,
        filesToRead: 5,
        newFiles: 0,
        grownFiles: 0,
        truncatedFiles: 0,
        unchangedFiles: 0,
        pendingFiles: 0,
        skippedFiles: 0,
        newBytes: 1024 * 1024,
        candidateMessages: 100,
      }),
    ).toEqual([
      "Dry run (--full): would re-index all 5 file(s).",
      "  Candidate messages: 100 (before UUID dedup)",
      "  Bytes to index:     1.0 MB",
      "  On an up-to-date archive dedup collapses this to ~0 net-new messages.",
      "\nNothing written. Run `cerebro index --full` to apply.",
    ]);
  });

  test("--rebuild labels itself as --rebuild", () => {
    expect(
      dryRunReport({
        mode: "rebuild",
        filesScanned: 5,
        filesToRead: 5,
        newFiles: 0,
        grownFiles: 0,
        truncatedFiles: 0,
        unchangedFiles: 0,
        pendingFiles: 0,
        skippedFiles: 0,
        newBytes: 1024 * 1024,
        candidateMessages: 100,
      }),
    ).toEqual([
      "Dry run (--rebuild): would re-index all 5 file(s).",
      "  Candidate messages: 100 (before UUID dedup)",
      "  Bytes to index:     1.0 MB",
      "  On an up-to-date archive dedup collapses this to ~0 net-new messages.",
      "\nNothing written. Run `cerebro index --rebuild` to apply.",
    ]);
  });

  test("--full does not claim all files when some are not indexable", () => {
    expect(
      dryRunReport({
        mode: "full",
        filesScanned: 5,
        filesToRead: 3,
        newFiles: 0,
        grownFiles: 0,
        truncatedFiles: 0,
        unchangedFiles: 0,
        pendingFiles: 0,
        skippedFiles: 2,
        newBytes: 1024 * 1024,
        candidateMessages: 100,
      })[0],
    ).toBe("Dry run (--full): would re-index 3 of 5 file(s), 2 not indexable.");
  });

  test("names not indexable files when nothing is left to index", () => {
    expect(
      dryRunReport({
        mode: "incremental",
        filesScanned: 4,
        filesToRead: 0,
        newFiles: 0,
        grownFiles: 0,
        truncatedFiles: 0,
        unchangedFiles: 2,
        pendingFiles: 0,
        skippedFiles: 2,
        newBytes: 0,
        candidateMessages: 0,
      }),
    ).toEqual([
      "Dry run: nothing to index. 2/4 files unchanged, 2 not indexable.",
      "\nNothing written. Run `cerebro index` to apply.",
    ]);
  });

  test("--rebuild separates empty or mid-write files from not indexable ones", () => {
    expect(
      dryRunReport({
        mode: "rebuild",
        filesScanned: 6,
        filesToRead: 3,
        newFiles: 0,
        grownFiles: 0,
        truncatedFiles: 0,
        unchangedFiles: 0,
        pendingFiles: 1,
        skippedFiles: 2,
        newBytes: 0,
        candidateMessages: 0,
      })[0],
    ).toBe(
      "Dry run (--rebuild): would re-index 3 of 6 file(s), 2 not indexable, 1 empty or mid-write.",
    );
  });

  test("an incremental plan names empty or mid-write files apart from not indexable ones", () => {
    expect(
      dryRunReport({
        mode: "incremental",
        filesScanned: 4,
        filesToRead: 0,
        newFiles: 0,
        grownFiles: 0,
        truncatedFiles: 0,
        unchangedFiles: 2,
        pendingFiles: 1,
        skippedFiles: 1,
        newBytes: 0,
        candidateMessages: 0,
      })[0],
    ).toBe(
      "Dry run: nothing to index. 2/4 files unchanged, 1 not indexable, 1 empty or mid-write.",
    );
  });

  test("an empty scan is reported as no files found, in every mode", () => {
    for (const mode of ["incremental", "full", "rebuild"] as const) {
      expect(
        dryRunReport({
          mode,
          filesScanned: 0,
          filesToRead: 0,
          newFiles: 0,
          grownFiles: 0,
          truncatedFiles: 0,
          unchangedFiles: 0,
          pendingFiles: 0,
          skippedFiles: 0,
          newBytes: 0,
          candidateMessages: 0,
        }),
      ).toEqual(["Dry run: no session files found. Nothing written."]);
    }
  });
});
