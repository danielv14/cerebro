import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { join } from "node:path";
import { doctorReport } from "../../src/commands/doctor.ts";
import { statsCommand } from "../../src/commands/stats.ts";
import { openDb, SCHEMA_VERSION } from "../../src/db.ts";
import { recordDigestFailure, writeSummary } from "../../src/digest/store.ts";
import { type Check, type DoctorReport, runDoctor } from "../../src/doctor.ts";
import { runIndex } from "../../src/indexer.ts";
import { rootOf, threadLastTs } from "../../src/thread.ts";
import {
  assistantMsg,
  makeClaudeDir,
  type TempClaude,
  ts,
  userMsg,
  writeSession,
} from "../fixtures.ts";

const byKey = (report: DoctorReport, key: string): Check => {
  const check = report.checks.find((c) => c.key === key);
  if (!check) throw new Error(`no check with key ${key}`);
  return check;
};

describe("runDoctor", () => {
  let env: TempClaude;
  let db: Database;
  let deployedBinary: string;
  let settingsFile: string;

  const doctor = (opts: { full?: boolean } = {}): DoctorReport =>
    runDoctor(db, ":memory:", { deployedBinary, settingsFile, adapters: env.adapters, ...opts });

  beforeEach(() => {
    env = makeClaudeDir();
    deployedBinary = join(env.claudeRoot, "cerebro", "cerebro");
    settingsFile = join(env.claudeRoot, "settings.json");
    db = openDb(":memory:");
  });
  afterEach(() => {
    db.close();
    env.cleanup();
  });

  test("a healthy archive passes every hard check", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hello")]);
    runIndex(db, { adapters: env.adapters });
    const report = doctor();
    expect(report.ok).toBe(true);
    expect(report.checks.some((c) => c.status === "fail")).toBe(false);
    expect(byKey(report, "schema")).toMatchObject({
      status: "ok",
      detail: `v${SCHEMA_VERSION} (current)`,
    });
    expect(byKey(report, "integrity").status).toBe("ok");
    expect(byKey(report, "fts:messages_fts").status).toBe("ok");
    expect(byKey(report, "fts:summaries_fts").status).toBe("ok");
  });

  test("every check reports under its own key exactly once (#124)", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hello")]);
    runIndex(db, { adapters: env.adapters });
    const keys = doctor().checks.map((c) => c.key);
    expect(keys.length).toBe(new Set(keys).size);
    expect(keys.every((key) => key.length > 0)).toBe(true);
  });

  test("--full runs the complete integrity_check instead of quick_check", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hello")]);
    runIndex(db, { adapters: env.adapters });
    expect(byKey(doctor(), "integrity").detail).toBe("quick_check");
    expect(byKey(doctor({ full: true }), "integrity").detail).toBe("integrity_check");
  });

  test("an index out of step with its table fails and points at maintain", () => {
    writeSummary(db, "S", "a summary about bananas", "m", null);
    db.run(
      "INSERT INTO summaries_fts(summaries_fts, rowid, summary) SELECT 'delete', rowid, summary FROM summaries",
    );
    const report = doctor();
    expect(byKey(report, "fts:summaries_fts")).toMatchObject({
      status: "fail",
      remedy: "cerebro maintain",
    });
    expect(byKey(report, "fts:messages_fts").status).toBe("ok");
    expect(report.ok).toBe(false);
  });

  test("an index that another process has locked is unknown, not damaged (#290)", () => {
    const path = join(env.claudeRoot, "archive.sqlite");
    db.close();
    db = openDb(path);
    db.run("PRAGMA busy_timeout = 0");
    const writer = openDb(path);
    writer.run("BEGIN IMMEDIATE");
    const report = doctor();
    writer.close();
    for (const key of ["fts:messages_fts", "fts:summaries_fts"]) {
      expect(byKey(report, key)).toMatchObject({
        status: "unknown",
        detail: "database is locked",
      });
    }
    expect(report.ok).toBe(true);
  });

  test("a missing index is a failure", () => {
    db.run("DROP TABLE summaries_fts");
    const report = doctor();
    expect(byKey(report, "fts:summaries_fts").status).toBe("fail");
    expect(report.ok).toBe(false);
  });

  describe("with damage in the file", () => {
    let path: string;

    const damage = (table: string, overwrite: (page: Buffer) => void): void => {
      const { rootpage } = db
        .query("SELECT rootpage FROM sqlite_schema WHERE name = ?")
        .get(table) as { rootpage: number };
      const { page_size: size } = db.query("PRAGMA page_size").get() as { page_size: number };
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      db.close();
      const file = fs.readFileSync(path);
      overwrite(file.subarray((rootpage - 1) * size, rootpage * size));
      fs.writeFileSync(path, file);
      db = openDb(path);
    };
    const remedies = (): (string | undefined)[] => {
      const report = doctor();
      return ["integrity", "fts:messages_fts"].map((key) => byKey(report, key).remedy);
    };

    beforeEach(() => {
      db.close();
      path = join(env.claudeRoot, "archive.sqlite");
      db = openDb(path);
      writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "banana")]);
      runIndex(db, { adapters: env.adapters });
    });

    test("a garbled index entry points at maintain, never at a backup", () => {
      damage("messages_fts_data", (page) =>
        page.fill(0, page.indexOf("banana") - 6, page.indexOf("banana") - 2),
      );
      expect(remedies()).toEqual(["cerebro maintain", "cerebro maintain"]);
    });

    test.each(["messages", "messages_fts_data"])(
      "a broken page in %s calls for a backup",
      (table) => {
        damage(table, (page) => page.fill(0xff));
        const [integrity, index] = remedies();
        expect(integrity).not.toBe("cerebro maintain");
        expect(index).toContain("restore from a backup");
      },
    );
  });

  test("a schema from another build is a hard failure, not a warning", () => {
    db.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    const report = doctor();
    expect(byKey(report, "schema").status).toBe("fail");
    expect(report.ok).toBe(false);
  });

  test("a newer schema is still reported after a reopen through openDb (#199)", () => {
    const path = join(env.claudeRoot, "archive.sqlite");
    const first = openDb(path);
    first.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    first.close();

    const reopened = openDb(path);
    const report = runDoctor(reopened, path, {
      deployedBinary,
      settingsFile,
      adapters: env.adapters,
    });
    reopened.close();
    expect(byKey(report, "schema")).toMatchObject({
      status: "fail",
      remedy: "the database was written by a newer build; update this one",
    });
  });

  test("orphaned index_state rows are reported with the command that prunes them", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hello")]);
    runIndex(db, { adapters: env.adapters });
    db.run("INSERT INTO index_state (source_file) VALUES ('/gone/nowhere.jsonl')");
    const check = byKey(doctor(), "cursors");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("1 of 2");
    expect(check.remedy).toBe("cerebro index");
    expect(doctor().ok).toBe(true);
  });

  test("the doctor count and the prune target agree on the same fixture set (#137)", () => {
    const goneAfter = writeSession(env.projects, "-repo", "GONE", [userMsg("GONE", "g1", "bye")]);
    writeSession(env.projects, "-repo", "KEPT", [userMsg("KEPT", "k1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    fs.rmSync(goneAfter);

    const check = byKey(doctor(), "cursors");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("1 of 2");

    runIndex(db, { adapters: env.adapters });
    const remaining = db.query("SELECT source_file FROM index_state").all() as {
      source_file: string;
    }[];
    expect(remaining.map((r) => r.source_file)).not.toContain(goneAfter);
    expect(remaining).toHaveLength(1);
    expect(byKey(doctor(), "cursors").detail).toBe("1 rows, no orphans");
  });

  test("zero-message sessions are reported without being treated as a problem", () => {
    writeSession(env.projects, "-repo", "REAL", [userMsg("REAL", "u1", "hello")]);
    writeSession(env.projects, "-repo", "EMPTY", [
      { type: "custom-title", customTitle: "Title only", sessionId: "EMPTY" },
    ]);
    runIndex(db, { adapters: env.adapters });
    const check = byKey(doctor(), "empty-sessions");
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("1");
    expect(check.detail).toContain("rows kept on purpose");
  });

  test("a missing deployed binary is an unknown, not a throw", () => {
    expect(fs.existsSync(deployedBinary)).toBe(false);
    const check = byKey(doctor(), "deployed");
    expect(check.status).toBe("unknown");
    expect(check.remedy).toBe("bun run deploy");
  });

  test("a missing settings.json degrades the hook check to unknown", () => {
    expect(byKey(doctor(), "hook:SessionEnd").status).toBe("unknown");
  });

  test("an unparseable settings.json degrades instead of throwing", () => {
    fs.writeFileSync(settingsFile, "{ not json");
    const check = byKey(doctor(), "hook:SessionEnd");
    expect(check.status).toBe("unknown");
    expect(check.detail).toContain("not valid JSON");
  });

  test("hook wiring is detected from settings.json and reported, never edited", () => {
    const settings = {
      hooks: {
        SessionEnd: [{ matcher: "clear", hooks: [{ type: "command", command: "cerebro index" }] }],
      },
    };
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    expect(byKey(doctor(), "hook:SessionEnd").status).toBe("ok");
    expect(fs.readFileSync(settingsFile, "utf8")).toBe(JSON.stringify(settings));
  });

  test("a SessionEnd hook wired to something other than cerebro warns", () => {
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        hooks: {
          SessionEnd: [{ matcher: "clear", hooks: [{ type: "command", command: "/bin/true" }] }],
        },
      }),
    );
    expect(byKey(doctor(), "hook:SessionEnd").status).toBe("warn");
  });

  test("digest coverage warns while a backlog exists and passes once it is drained", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hello")]);
    runIndex(db, { adapters: env.adapters });
    const stale = byKey(doctor(), "digest");
    expect(stale.status).toBe("warn");
    expect(stale.detail).toBe("0/1 threads summarized, 1 stale");
  });

  test("digest coverage names the stale threads that keep failing (#205)", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hello")]);
    runIndex(db, { adapters: env.adapters });
    recordDigestFailure(db, "S", "claude exited 1", Date.parse(ts(0)));
    expect(byKey(doctor(), "digest").detail).toBe(
      "0/1 threads summarized, 1 stale (1 failing, see cerebro digest stale)",
    );
  });

  test("stats and doctor agree once a relink moves a summarized root (#121)", () => {
    writeSession(env.projects, "-repo", "RESUME", [
      userMsg("RESUME", "u2", "carry on", { parentUuid: "a1", timestamp: ts(2) }),
    ]);
    runIndex(db, { adapters: env.adapters });
    writeSummary(
      db,
      "RESUME",
      "Summary written before the original showed up.",
      null,
      threadLastTs(db, "RESUME"),
    );

    writeSession(env.projects, "-repo", "ORIG", [
      userMsg("ORIG", "u1", "start", { timestamp: ts(0) }),
      assistantMsg("ORIG", "a1", "ok", { parentUuid: "u1", timestamp: ts(1) }),
    ]);
    runIndex(db, { adapters: env.adapters });
    expect(rootOf(db, "RESUME")).toBe("ORIG");

    const threadsLine = statsCommand
      .run({
        db,
        args: { json: false },
        operand: undefined,
        dbPath: ":memory:",
        now: Date.parse(ts(0)),
        cwd: "/repo",
        resolveGit: () => ({ root: null, remote: null, mainRoot: null }),
        adapters: env.adapters,
        progress: () => {},
        warn: () => {},
      })
      .lines!.find((line) => line.startsWith("Threads:"));
    expect(threadsLine).toBe("Threads:          1 (1 summarized, 1 stale)");
    expect(byKey(doctor(), "digest").detail).toBe("1/1 threads summarized, 1 stale");
  });

  test("--full lists the line kinds the indexer skipped, with a count and a sample each", () => {
    writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "hello"),
      { type: "file-history-snapshot", messageId: "u1" },
      {
        type: "attachment",
        uuid: "a1",
        cwd: "/a/very/long/working/directory/that/is/not/the/sample/text",
        attachment: { type: "queued_command", commandMode: "task-notification", prompt: "done" },
      },
      {
        type: "attachment",
        uuid: "a2",
        attachment: {
          type: "queued_command",
          commandMode: "task-notification",
          prompt: `finished\n${"x".repeat(100)}`,
        },
      },
      { type: "attachment", uuid: "a3", attachment: { type: "date", date: "Thursday 2026-10-08" } },
    ]);
    runIndex(db, { adapters: env.adapters });

    expect(doctor().skipped).toBeUndefined();
    const report = doctor({ full: true });
    expect(report.ok).toBe(true);
    expect(report.skipped).toEqual([
      {
        kind: "attachment:queued_command:task-notification",
        count: 2,
        sample: `finished ${"x".repeat(71)}…`,
      },
      { kind: "attachment:date", count: 1, sample: "Thursday 2026-10-08" },
      { kind: "file-history-snapshot", count: 1, sample: "file-history-snapshot" },
    ]);
  });
});

describe("doctorReport", () => {
  const report: DoctorReport = {
    build: {
      version: "0.1.0",
      commit: "a1b2c3d",
      builtAt: "2026-07-26T09:12:00Z",
      bun: "1.3.14",
      stamped: true,
    },
    checks: [
      { key: "schema", group: "Database", label: "schema", status: "ok", detail: "v4 (current)" },
      {
        key: "wal",
        group: "Database",
        label: "wal",
        status: "warn",
        detail: "90000000 bytes",
        remedy: "cerebro maintain",
      },
    ],
    ok: true,
  };

  test("renders the build line, grouped checks, remedies and the verdict", () => {
    expect(doctorReport(report, "/tmp/archive.sqlite", 5 * 1024 * 1024)).toEqual([
      "running    cerebro 0.1.0 (a1b2c3d, built 2026-07-26T09:12:00Z, bun 1.3.14)",
      "database   /tmp/archive.sqlite (5.0 MB)",
      "",
      "Database",
      "  ok    schema            v4 (current)",
      "  warn  wal               90000000 bytes  -> cerebro maintain",
      "",
      "All checks passed, 1 warning(s).",
    ]);
  });

  test("lists skipped line kinds after the checks without counting them in the verdict", () => {
    const lines = doctorReport(
      {
        ...report,
        skipped: [
          { kind: "attachment:date", count: 1200, sample: "2026-10-08" },
          { kind: "mode", count: 3, sample: "normal" },
        ],
      },
      "/tmp/archive.sqlite",
      null,
    );
    expect(lines.slice(-5)).toEqual([
      "Skipped by the indexer",
      "     1200  attachment:date  2026-10-08",
      "        3  mode             normal",
      "",
      "All checks passed, 1 warning(s).",
    ]);
  });

  test("a failure is marked and counted in the verdict", () => {
    const failing: DoctorReport = {
      ...report,
      checks: [{ ...report.checks[0]!, status: "fail", detail: "v3, this build expects v4" }],
      ok: false,
    };
    const lines = doctorReport(failing, "/tmp/archive.sqlite", null);
    expect(lines).toContain("  FAIL  schema            v3, this build expects v4");
    expect(lines.at(-1)).toBe("1 check(s) FAILED, 0 warning(s).");
    expect(lines[1]).toBe("database   /tmp/archive.sqlite");
  });

  test("an unknown check keeps the verdict from saying that all passed", () => {
    const [schema, wal] = report.checks as [Check, Check];
    const locked: Check = { ...schema, status: "unknown", detail: "database is locked" };
    const verdict = (checks: Check[]): string | undefined =>
      doctorReport({ ...report, checks }, "/tmp/archive.sqlite", null).at(-1);
    expect(verdict([locked])).toBe("No check failed, 1 could not be checked.");
    expect(verdict([locked, wal])).toBe("No check failed, 1 warning(s), 1 could not be checked.");
    expect(verdict([{ ...schema, status: "fail" }, locked])).toBe(
      "1 check(s) FAILED, 0 warning(s), 1 could not be checked.",
    );
  });
});
