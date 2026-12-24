import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { buildParserOptions, type CliEnv, type CliIO, commands, runCli } from "../src/cli.ts";
import { flag, positiveInt, text } from "../src/commands/args.ts";
import { type CommandNode, defineCommand, eachCommand } from "../src/commands/command.ts";
import { openDb } from "../src/db.ts";
import { staleThreads } from "../src/digest/stale.ts";
import { getSummary, writeSummary } from "../src/digest/store.ts";
import type { GitResolver } from "../src/git.ts";
import { runIndex } from "../src/indexer.ts";
import { threadLastTs } from "../src/thread.ts";
import {
  assistantMsg,
  makeClaudeDir,
  type TempClaude,
  ts,
  userMsg,
  writeSession,
} from "./fixtures.ts";

const makeIO = () => {
  const logs: string[] = [];
  const errs: string[] = [];
  let exitCode = 0;
  const io: CliIO = {
    log: (line) => logs.push(line),
    error: (line) => errs.push(line),
    setExitCode: (code) => {
      exitCode = code;
    },
  };
  return {
    io,
    logs,
    errs,
    get exitCode() {
      return exitCode;
    },
  };
};

describe("option declarations", () => {
  // The dispatcher derives what it accepts from these declarations, so this is the one place that
  // notices a flag quietly disappearing from a command (or appearing on the wrong one).
  const EXPECTED: Record<string, string[]> = {
    index: ["dry-run", "full", "rebuild"],
    search: ["all", "branch", "json", "limit", "project", "prose", "role", "since"],
    sessions: ["branch", "json", "limit", "project", "since"],
    recent: ["cwd", "days", "json", "limit"],
    relevant: ["cwd", "json", "limit"],
    show: ["full", "grep", "json", "range"],
    stats: ["json"],
    skills: ["json", "limit", "since"],
    doctor: ["full", "json"],
    maintain: [],
    backup: ["keep", "to"],
    version: ["json"],
    "digest stale": ["ids", "json", "limit"],
    "digest run": ["stdin"],
    "digest drain": ["limit"],
    "digest search": ["json", "limit"],
    "digest show": ["json"],
  };

  const declared = (): Record<string, string[]> =>
    Object.fromEntries(
      eachCommand(commands).map(([label, command]) => [label, Object.keys(command.options).sort()]),
    );

  test("every command declares exactly the options it accepts", () => {
    expect(declared()).toEqual(
      Object.fromEntries(Object.entries(EXPECTED).map(([k, v]) => [k, [...v].sort()])),
    );
  });

  test("every command declares the operand it takes, if any", () => {
    const operands = Object.fromEntries(
      eachCommand(commands).flatMap(([label, { operand }]) => (operand ? [[label, operand]] : [])),
    );
    expect(operands).toEqual({
      search: { name: "query", words: true },
      relevant: { name: "prompt", words: true },
      show: { name: "session-id" },
      "digest run": { name: "session-id", optional: true },
      "digest search": { name: "query", words: true },
      "digest show": { name: "session-id" },
    });
  });

  test("version is the only command that runs without a database", () => {
    const dbLess = eachCommand(commands)
      .filter(([, command]) => !command.needsDb)
      .map(([label]) => label);
    expect(dbLess).toEqual(["version"]);
  });

  test("the real option table builds, so no two commands disagree on a kind", () => {
    const table = buildParserOptions(commands);
    expect(table.limit).toEqual({ type: "string" });
    expect(table.help).toEqual({ type: "boolean", short: "h" });
    expect(table.db).toEqual({ type: "string" });
  });

  test("building the table refuses an option two commands declare with different kinds", () => {
    const clashing = new Map<string, CommandNode>([
      ["first", defineCommand({ options: { limit: positiveInt() }, run: () => ({}) })],
      ["second", defineCommand({ options: { limit: flag() }, run: () => ({}) })],
    ]);
    expect(() => buildParserOptions(clashing)).toThrow(
      "Option --limit is declared as string by `cerebro first` and as boolean by " +
        "`cerebro second`. The parser needs one kind per option name.",
    );
  });

  test("building the table refuses a command that redeclares a global option's kind", () => {
    const clashing = new Map<string, CommandNode>([
      ["rogue", defineCommand({ options: { db: flag() }, run: () => ({}) })],
    ]);
    expect(() => buildParserOptions(clashing)).toThrow(
      "Option --db is declared as string by the global options and as boolean by " +
        "`cerebro rogue`. The parser needs one kind per option name.",
    );
  });

  test("the seeded --help is inside the rule, not beside it", () => {
    const clashing = new Map<string, CommandNode>([
      ["rogue", defineCommand({ options: { help: text() }, run: () => ({}) })],
    ]);
    expect(() => buildParserOptions(clashing)).toThrow(
      "Option --help is declared as boolean by the parser's own -h alias and as " +
        "string by `cerebro rogue`. The parser needs one kind per option name.",
    );
  });

  test("the clash is caught inside a group's actions too", () => {
    const clashing = new Map<string, CommandNode>([
      ["straight", defineCommand({ options: { bytes: positiveInt() }, run: () => ({}) })],
      [
        "grouped",
        {
          subcommands: {
            act: defineCommand({ options: { bytes: flag() }, run: () => ({}) }),
          },
          unknownAction: () => "unknown",
        },
      ],
    ]);
    expect(() => buildParserOptions(clashing)).toThrow(
      "declared as string by `cerebro straight` and as boolean by `cerebro grouped act`",
    );
  });
});

describe("runCli", () => {
  let env: TempClaude;

  beforeEach(() => {
    env = makeClaudeDir();
  });
  afterEach(() => env.cleanup());

  // Every dispatch gets the fixture's adapters, so no command in these tests can
  // reach the developer's real ~/.claude.
  const cli = (
    args: string[],
    io: CliIO,
    makeDb?: (path: string) => Database,
    over: CliEnv = {},
  ): void => runCli(args, io, makeDb, { adapters: env.adapters, ...over });

  // runCli owns the db lifetime (it closes it in finally), so each call gets its own.
  const seeded = () => (): ReturnType<typeof openDb> => {
    const db = openDb(":memory:");
    runIndex(db, { adapters: env.adapters });
    return db;
  };

  const memDb = () => openDb(":memory:");

  // The fixture timestamps sit at a fixed base (see ts()), so pinning the dispatcher's
  // instant there is what lets these tests use the real default windows.
  const NOW = Date.parse(ts(0));

  test("--help prints help, no error, exit 0, and never opens a db", () => {
    const cap = makeIO();
    let opened = false;
    cli(["--help"], cap.io, () => {
      opened = true;
      return memDb();
    });
    expect(cap.logs.join("\n")).toContain("permanent verbatim archive");
    expect(cap.errs).toEqual([]);
    expect(cap.exitCode).toBe(0);
    expect(opened).toBe(false);
  });

  test("no command prints help", () => {
    const cap = makeIO();
    cli([], cap.io, () => memDb());
    expect(cap.logs.join("\n")).toContain("Usage:");
    expect(cap.exitCode).toBe(0);
  });

  test("unknown command reports it, prints help, exits 1", () => {
    const cap = makeIO();
    cli(["bogus"], cap.io, () => memDb());
    expect(cap.errs.join("\n")).toContain("Unknown command: bogus");
    expect(cap.logs.join("\n")).toContain("Usage:");
    expect(cap.exitCode).toBe(1);
  });

  test("index sends a skipped file to stderr and keeps the summary on stdout (#230)", () => {
    const badPath = writeSession(env.projects, "-repo", "BAD", [userMsg("BAD", "b1", "hidden")]);
    writeSession(env.projects, "-repo", "OK", [userMsg("OK", "u1", "still indexed")]);
    const [inner] = env.adapters;
    const racing = {
      ...inner!,
      discover: () => {
        const files = inner!.discover();
        fs.rmSync(badPath);
        return files;
      },
    };

    const cap = makeIO();
    cli(["index"], cap.io, memDb, { adapters: [racing] });
    expect(cap.errs).toHaveLength(1);
    expect(cap.errs[0]).toContain(`skipped ${badPath}`);
    expect(cap.logs).toEqual(["Indexed 1 new message(s) (1/2 files touched)."]);
    expect(cap.exitCode).toBe(0);
  });

  test("--limit must be a positive integer", () => {
    const cap = makeIO();
    cli(["search", "foo", "--limit", "0"], cap.io, () => memDb());
    expect(cap.errs.join("\n")).toContain('--limit must be a positive integer (got "0")');
    expect(cap.exitCode).toBe(1);
  });

  test("an unknown option exits 1 with a clean message, not a stack trace", () => {
    const cap = makeIO();
    cli(["search", "--nope"], cap.io, () => memDb());
    expect(cap.errs.join("\n").toLowerCase()).toContain("unknown option");
    expect(cap.exitCode).toBe(1);
  });

  test("a flag another command owns is rejected, not swallowed (#105)", () => {
    for (const args of [
      ["sessions", "--keep", "3"],
      ["sessions", "--range", "1..2"],
      ["stats", "--days", "5"],
      ["maintain", "--json"],
    ]) {
      const cap = makeIO();
      cli(args, cap.io, () => memDb());
      expect(cap.errs.join("\n")).toContain(`Unknown option --${args[1]!.slice(2)}`);
      expect(cap.errs.join("\n")).toContain(`cerebro ${args[0]}`);
      expect(cap.exitCode).toBe(1);
    }
  });

  test("a flag another digest action owns is rejected per action", () => {
    const cap = makeIO();
    cli(["digest", "search", "--ids"], cap.io, () => memDb());
    expect(cap.errs.join("\n")).toContain("Unknown option --ids for `cerebro digest search`");
    expect(cap.exitCode).toBe(1);
  });

  test("the global options work with every command", () => {
    const cap = makeIO();
    cli(["sessions", "--db", ":memory:"], cap.io, () => memDb());
    expect(cap.errs).toEqual([]);
    expect(cap.exitCode).toBe(0);

    const help = makeIO();
    cli(["backup", "--help"], help.io, () => memDb());
    expect(help.logs.join("\n")).toContain("Usage:");
    expect(help.exitCode).toBe(0);
  });

  test("show without an id is refused by the dispatcher", () => {
    const cap = makeIO();
    cli(["show"], cap.io, () => memDb());
    expect(cap.errs.join("\n")).toContain("show: missing <session-id>");
    expect(cap.exitCode).toBe(1);
  });

  test("show on an unknown id reports no match and exits 1", () => {
    const cap = makeIO();
    cli(["show", "NOPE"], cap.io, () => memDb());
    expect(cap.errs.join("\n")).toContain('No session matching "NOPE".');
    expect(cap.exitCode).toBe(1);
  });

  test("show renders a thread outline for an existing session", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "hello there", { timestamp: ts(0) }),
      assistantMsg("SESS", "a1", "general kenobi", { parentUuid: "u1", timestamp: ts(1) }),
    ]);
    const cap = makeIO();
    cli(["show", "SESS"], cap.io, seeded());
    const out = cap.logs.join("\n");
    expect(out).toContain("Thread SESS");
    expect(out).toContain("hello there");
    expect(out).toContain("Full transcript: cerebro show <id> --full");
    expect(cap.exitCode).toBe(0);
  });

  test("show --grep lists the matching turns, and --json carries their ordinals", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "tune the limiter", { timestamp: ts(0) }),
      assistantMsg("SESS", "a1", "sure", { parentUuid: "u1", timestamp: ts(1) }),
      userMsg("SESS", "u2", "limiter again", { parentUuid: "a1", timestamp: ts(2) }),
    ]);
    const cap = makeIO();
    cli(["show", "SESS", "--grep", "limiter"], cap.io, seeded());
    expect(cap.logs.join("\n")).toContain('2 of 3 message(s) contain "limiter"');

    const json = makeIO();
    cli(["show", "SESS", "--grep", "limiter", "--json"], json.io, seeded());
    const payload = JSON.parse(json.logs.join("\n"));
    expect(payload.total).toBe(3);
    expect(payload.matches.map((m: { ordinal: number }) => m.ordinal)).toEqual([1, 3]);

    const mixed = makeIO();
    cli(["show", "SESS", "--grep", "limiter", "--full"], mixed.io, seeded());
    expect(mixed.errs.join("\n")).toContain("--grep cannot be combined with --full or --range");
    expect(mixed.exitCode).toBe(1);
  });

  test("show --range prints a numbered verbatim slice (#58)", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "first", { timestamp: ts(0) }),
      assistantMsg("SESS", "a1", "second", { parentUuid: "u1", timestamp: ts(1) }),
      userMsg("SESS", "u2", "third", { parentUuid: "a1", timestamp: ts(2) }),
    ]);
    const cap = makeIO();
    cli(["show", "SESS", "--range", "2..3"], cap.io, seeded());
    const out = cap.logs.join("\n");
    expect(out).toContain("showing 2..3 of 3 message(s)");
    expect(out).toContain("#2 assistant");
    expect(out).toContain("second");
    expect(out).not.toContain("first");
    expect(cap.exitCode).toBe(0);
  });

  test("show --range rejects malformed and out-of-bounds ranges", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "only one")]);
    const bad = makeIO();
    cli(["show", "SESS", "--range", "3..2"], bad.io, seeded());
    expect(bad.errs.join("\n")).toContain("--range must be N or A..B");
    expect(bad.exitCode).toBe(1);

    const oob = makeIO();
    cli(["show", "SESS", "--range", "5"], oob.io, seeded());
    expect(oob.errs.join("\n")).toContain("starts at 5 but the thread has 1 message(s)");
    expect(oob.exitCode).toBe(1);
  });

  test("search with no hits prints the empty-state line", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "work", { timestamp: ts(0) }),
    ]);
    const cap = makeIO();
    cli(["search", "zzzneverappears"], cap.io, seeded());
    expect(cap.logs.join("\n")).toContain("No matches.");
    expect(cap.exitCode).toBe(0);
  });

  test("stats prints the archive counts", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "work", { timestamp: ts(0) }),
      assistantMsg("SESS", "a1", "ok", { parentUuid: "u1", timestamp: ts(1) }),
    ]);
    const cap = makeIO();
    cli(["stats"], cap.io, seeded());
    const out = cap.logs.join("\n");
    expect(out).toContain("Threads:");
    expect(out).toContain("Messages:");
    expect(cap.exitCode).toBe(0);
  });

  test("skills counts both markers and --json carries the window", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "<command-name>/commit</command-name>", { timestamp: ts(0) }),
      assistantMsg(
        "SESS",
        "a1",
        [{ type: "tool_use", name: "Skill", input: { skill: "commit" } }],
        {
          parentUuid: "u1",
          timestamp: ts(1),
        },
      ),
    ]);
    const cap = makeIO();
    cli(["skills"], cap.io, seeded());
    const out = cap.logs.join("\n");
    expect(out).toContain("1 name,");
    expect(out).toMatch(/commit\s+1\s+1\s+2\s+0/);
    expect(cap.exitCode).toBe(0);

    const jsonCap = makeIO();
    cli(["skills", "--json"], jsonCap.io, seeded());
    const usage = JSON.parse(jsonCap.logs.join("\n"));
    expect(usage.rows).toHaveLength(1);
    expect(usage.distinct).toBe(1);
    expect(usage.from).toBe(ts(0));
    expect(usage.to).toBe(ts(1));
  });

  test("--json emits parseable rows for search, sessions, and stats (#54)", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "a limiter question", { timestamp: ts(0) }),
    ]);

    const searchCap = makeIO();
    cli(["search", "limiter", "--json"], searchCap.io, seeded());
    const hits = JSON.parse(searchCap.logs.join("\n"));
    expect(hits.length).toBe(1);
    expect(hits[0].session_id).toBe("SESS");
    expect(hits[0].ordinal).toBe(1);

    const sessionsCap = makeIO();
    cli(["sessions", "--json"], sessionsCap.io, seeded());
    expect(JSON.parse(sessionsCap.logs.join("\n"))[0].id).toBe("SESS");

    const statsCap = makeIO();
    cli(["stats", "--json"], statsCap.io, seeded());
    const s = JSON.parse(statsCap.logs.join("\n"));
    expect(s.messages).toBe(1);
    expect(s.staleThreads).toBe(1);
  });

  test("--json emits an empty array on no matches instead of prose (#54)", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "hello")]);
    const cap = makeIO();
    cli(["search", "zzyzx", "--json"], cap.io, seeded());
    expect(JSON.parse(cap.logs.join("\n"))).toEqual([]);
    expect(cap.exitCode).toBe(0);
  });

  test("--json emits an empty array rather than the empty-state prose, for every reader", () => {
    for (const args of [
      ["sessions", "--json"],
      ["search", "zzyzx", "--json"],
      ["digest", "search", "zzyzx", "--json"],
      ["recent", "--cwd", "/nowhere", "--json"],
      ["relevant", "zzzqqq", "--json"],
    ]) {
      const cap = makeIO();
      cli(args, cap.io, () => memDb());
      expect(JSON.parse(cap.logs.join("\n"))).toEqual([]);
      expect(cap.errs).toEqual([]);
      expect(cap.exitCode).toBe(0);
    }
  });

  test("a broken FTS index fails every reader instead of reading as no results (#248)", () => {
    for (const [table, args] of [
      ["messages_fts", ["search", "zzyzx"]],
      ["messages_fts", ["relevant", "zzyzx"]],
      ["summaries_fts", ["relevant", "zzyzx"]],
      ["summaries_fts", ["digest", "search", "zzyzx"]],
    ] as const) {
      const cap = makeIO();
      cli([...args], cap.io, () => {
        const db = memDb();
        db.run(`DROP TABLE ${table}`);
        return db;
      });
      expect(`${args.join(" ")}: ${cap.errs.join("\n")}`).toContain(`no such table: ${table}`);
      expect(cap.logs).toEqual([]);
      expect(cap.exitCode).toBe(1);
    }
  });

  test("search falls back to the sanitized phrase on malformed FTS syntax (#248)", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "near limiter question x", { timestamp: ts(0) }),
    ]);
    for (const query of [
      'limiter"',
      "limiter(",
      "limiter.question",
      "NEAR(limiter question, x)",
      `${"(".repeat(300)}limiter`,
    ]) {
      const cap = makeIO();
      cli(["search", query, "--json"], cap.io, seeded());
      expect(JSON.parse(cap.logs.join("\n"))[0].session_id).toBe("SESS");
      expect(cap.exitCode).toBe(0);
    }
  });

  test("the human empty state is printed instead, once, when JSON is not asked for", () => {
    const cap = makeIO();
    cli(["sessions"], cap.io, () => memDb());
    expect(cap.logs).toEqual(["No sessions indexed yet. Run: cerebro index"]);

    const digest = makeIO();
    cli(["digest", "search", "zzyzx"], digest.io, () => memDb());
    expect(digest.logs).toEqual(["No matching summaries."]);
  });

  test.each([
    ["--project", "zzyzx"],
    ["--branch", "zzyzx"],
    ["--since", "2099-01-01"],
  ])("sessions %s that matches nothing does not claim the archive is empty (#293)", (...filter) => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "hello", { timestamp: ts(0) }),
    ]);
    const cap = makeIO();
    cli(["sessions", ...filter], cap.io, seeded());
    expect(cap.logs).toEqual(["No matching sessions."]);
  });

  test("show --json returns the thread's messages (#54)", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "hello there", { timestamp: ts(0) }),
      assistantMsg("SESS", "a1", "general kenobi", { parentUuid: "u1", timestamp: ts(1) }),
    ]);
    const cap = makeIO();
    cli(["show", "SESS", "--json"], cap.io, seeded());
    const payload = JSON.parse(cap.logs.join("\n"));
    expect(payload.id).toBe("SESS");
    expect(payload.total).toBe(2);
    expect(payload.messages[1].text).toBe("general kenobi");
  });

  test("show --range combined with --json returns the slice, not the whole thread", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "first", { timestamp: ts(0) }),
      assistantMsg("SESS", "a1", "second", { parentUuid: "u1", timestamp: ts(1) }),
      userMsg("SESS", "u2", "third", { parentUuid: "a1", timestamp: ts(2) }),
    ]);
    const cap = makeIO();
    cli(["show", "SESS", "--range", "2..3", "--json"], cap.io, seeded());
    const payload = JSON.parse(cap.logs.join("\n"));
    expect(payload.total).toBe(3);
    expect(payload.from).toBe(2);
    expect(payload.messages.map((m: { text: string }) => m.text)).toEqual(["second", "third"]);
    const bad = makeIO();
    cli(["show", "SESS", "--range", "9", "--json"], bad.io, seeded());
    expect(bad.errs.join("\n")).toContain("starts at 9");
    expect(bad.exitCode).toBe(1);
  });

  test("search --since rejects invalid calendar dates and trailing garbage", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "limiter")]);
    for (const since of ["2026-31-01", "2026-01-31foo", "2026-02-30"]) {
      const cap = makeIO();
      cli(["search", "limiter", "--since", since], cap.io, seeded());
      expect(cap.errs.join("\n")).toContain(
        "--since must be an ISO date like 2026-01-31 or an age",
      );
      expect(cap.exitCode).toBe(1);
    }
  });

  test("search --since takes an age against the dispatch's instant (#210)", () => {
    writeSession(env.projects, "-repo", "OLD", [
      userMsg("OLD", "o1", "limiter old", { timestamp: ts(0) }),
    ]);
    writeSession(env.projects, "-repo", "NEW", [
      userMsg("NEW", "n1", "limiter new", { timestamp: ts(5 * 86_400) }),
    ]);
    const cap = makeIO();
    cli(["search", "limiter", "--since", "2d", "--json"], cap.io, seeded(), {
      now: Date.parse(ts(6 * 86_400)),
    });
    const hits = JSON.parse(cap.logs.join("\n")) as { session_id: string }[];
    expect(hits.map((hit) => hit.session_id)).toEqual(["NEW"]);
  });

  test("sessions --since means the display zone's midnight, not UTC's (#208)", () => {
    // 23:30 UTC on Jan 1 is 00:30 on Jan 2 in Stockholm, which is how it is listed.
    writeSession(env.projects, "-repo", "LATE", [
      userMsg("LATE", "l1", "hello", { timestamp: "2026-01-01T23:30:00.000Z" }),
    ]);
    const cap = makeIO();
    cli(["sessions", "--since", "2026-01-02", "--json"], cap.io, seeded());
    const threads = JSON.parse(cap.logs.join("\n")) as { id: string }[];
    expect(threads.map((thread) => thread.id)).toEqual(["LATE"]);
  });

  test("version prints the unstamped identity and never opens a db", () => {
    const cap = makeIO();
    let opened = false;
    cli(["version"], cap.io, () => {
      opened = true;
      return memDb();
    });
    expect(cap.logs.join("\n")).toContain("cerebro dev (unknown, built unknown, bun ");
    expect(cap.exitCode).toBe(0);
    expect(opened).toBe(false);
  });

  test("version --json emits the stamp fields", () => {
    const cap = makeIO();
    cli(["version", "--json"], cap.io, () => memDb());
    expect(JSON.parse(cap.logs.join("\n"))).toMatchObject({
      version: "dev",
      commit: "unknown",
      stamped: false,
    });
  });

  test("doctor reports on a healthy archive and exits 0", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "limiter")]);
    const cap = makeIO();
    cli(["doctor"], cap.io, seeded());
    const out = cap.logs.join("\n");
    expect(out).toContain("Database");
    expect(out).toContain("schema");
    expect(out).not.toContain("FAILED");
    expect(cap.exitCode).toBe(0);
  });

  test("doctor --json emits the checks and exits 1 on a hard failure", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "limiter")]);
    const cap = makeIO();
    cli(["doctor", "--json"], cap.io, () => {
      const db = seeded()();
      db.run("PRAGMA user_version = 999");
      return db;
    });
    const payload = JSON.parse(cap.logs.join("\n"));
    expect(payload.ok).toBe(false);
    expect(payload.checks.find((c: { key: string }) => c.key === "schema").status).toBe("fail");
    expect(cap.exitCode).toBe(1);
  });

  test("sessions --since rejects an invalid date with the same message as search", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "limiter")]);
    const cap = makeIO();
    cli(["sessions", "--since", "2026-02-30"], cap.io, seeded());
    expect(cap.errs.join("\n")).toContain(
      '--since must be an ISO date like 2026-01-31 or an age like 7d or 2w (got "2026-02-30")',
    );
    expect(cap.exitCode).toBe(1);
  });

  test("search --role rejects a value outside user | assistant", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "limiter")]);
    const cap = makeIO();
    cli(["search", "limiter", "--role", "system"], cap.io, seeded());
    expect(cap.errs.join("\n")).toContain('--role must be one of user | assistant (got "system")');
    expect(cap.exitCode).toBe(1);
  });

  test("a failing database open reports cleanly instead of throwing", () => {
    const cap = makeIO();
    cli(["stats"], cap.io, () => {
      throw new Error("disk io error");
    });
    expect(cap.errs.join("\n")).toContain("could not open database");
    expect(cap.errs.join("\n")).toContain("disk io error");
    expect(cap.exitCode).toBe(1);
  });

  test("backup dispatch writes a snapshot and validates --keep", () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const join = require("node:path").join;
    const dir = fs.mkdtempSync(join(os.tmpdir(), "cerebro-cli-backup-"));
    try {
      const dbPath = join(dir, "archive.sqlite");
      const ok = makeIO();
      cli(["backup", "--db", dbPath], ok.io);
      expect(ok.logs.join("\n")).toContain("Backup written:");
      expect(fs.readdirSync(join(dir, "backups")).length).toBe(1);
      expect(ok.exitCode).toBe(0);

      const bad = makeIO();
      cli(["backup", "--db", dbPath, "--keep", "0"], bad.io);
      expect(bad.errs.join("\n")).toContain("--keep must be a positive integer");
      expect(bad.exitCode).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    [["sessions", "my-app"], 'Unexpected argument "my-app" for `cerebro sessions`'],
    [["index", "full"], 'Unexpected argument "full" for `cerebro index`'],
    [["backup", "/tmp/copy.sqlite"], 'Unexpected argument "/tmp/copy.sqlite" for `cerebro backup`'],
    [["show", "SESS", "3..5"], 'Unexpected argument "3..5" for `cerebro show`'],
    [["digest", "drain", "5"], 'Unexpected argument "5" for `cerebro digest drain`'],
    [["version", "extra"], 'Unexpected argument "extra" for `cerebro version`'],
    [["search"], "search: missing <query>"],
    [["relevant", ""], "relevant: missing <prompt>"],
    [["digest", "search"], "digest search: missing <query>"],
    [["digest", "show"], "digest show: missing <session-id>"],
  ])("%j is refused without opening the archive", (args, message) => {
    const cap = makeIO();
    let opened = false;
    cli(args, cap.io, () => {
      opened = true;
      return memDb();
    });
    expect(opened).toBe(false);
    expect(cap.errs.join("\n")).toContain(message);
    expect(cap.logs).toEqual([]);
    expect(cap.exitCode).toBe(1);
  });

  test.each([[[]], [["SESS", "--stdin"]]])("digest run %j needs exactly one source", (args) => {
    const cap = makeIO();
    cli(["digest", "run", ...args], cap.io, memDb);
    expect(cap.errs).toEqual(["digest run: pass either <session-id> or --stdin"]);
    expect(cap.exitCode).toBe(1);
  });

  test("a query of several words needs no quotes", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "blue whale song")]);
    const cap = makeIO();
    cli(["search", "blue", "song"], cap.io, seeded());
    expect(cap.logs[0]).toContain("SESS");
  });

  test("index exits 1 when the archive cannot be written", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "work")]);
    const cap = makeIO();
    cli(["index"], cap.io, () => {
      const db = memDb();
      db.run(
        "CREATE TRIGGER refuse BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END",
      );
      return db;
    });
    expect(cap.errs).toEqual([
      expect.stringMatching(/^indexing stopped at .*SESS\.jsonl: disk full$/),
    ]);
    expect(cap.logs).toEqual([]);
    expect(cap.exitCode).toBe(1);
  });

  test("maintain runs the housekeeping and reports it (#56)", () => {
    writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "work")]);
    const cap = makeIO();
    cli(["maintain"], cap.io, seeded());
    expect(cap.logs.join("\n")).toContain("Maintenance done");
    expect(cap.logs.join("\n")).not.toContain("Rebuilt");
    expect(cap.exitCode).toBe(0);
  });

  test("maintain rebuilds a damaged index, deleted sources included", () => {
    const source = writeSession(env.projects, "-repo", "SESS", [userMsg("SESS", "u1", "precious")]);
    const dbPath = join(env.claudeRoot, "archive.sqlite");
    const db = openDb(dbPath);
    runIndex(db, { adapters: env.adapters });
    db.run(
      "INSERT INTO messages_fts(messages_fts, rowid, text) SELECT 'delete', id, text FROM messages",
    );
    db.close();
    fs.rmSync(source);

    const before = makeIO();
    cli(["search", "precious", "--db", dbPath], before.io);
    expect(before.logs).toEqual(["No matches."]);

    const cap = makeIO();
    cli(["maintain", "--db", dbPath], cap.io);
    expect(cap.logs[0]).toBe("Rebuilt damaged search index: messages_fts");

    const after = makeIO();
    cli(["search", "precious", "--db", dbPath], after.io);
    expect(after.logs.join("\n")).toContain("[precious]");
  });

  describe("a resume id resolves to its thread root", () => {
    beforeEach(() => {
      writeSession(env.projects, "-repo", "ROOT", [
        userMsg("ROOT", "u1", "start", { timestamp: ts(0) }),
        assistantMsg("ROOT", "a1", "ok", { parentUuid: "u1", timestamp: ts(1) }),
      ]);
      writeSession(env.projects, "-repo", "RESUME", [
        userMsg("RESUME", "u2", "more", { parentUuid: "a1", timestamp: ts(2) }),
      ]);
    });

    test("show labels the thread with the root, in text and JSON", () => {
      const text = makeIO();
      cli(["show", "RESUME"], text.io, seeded());
      expect(text.logs.join("\n")).toContain("Thread ROOT");

      const json = makeIO();
      cli(["show", "RESUME", "--json"], json.io, seeded());
      expect(JSON.parse(json.logs.join("\n")).id).toBe("ROOT");
    });

    test("digest show finds the root's summary, in text and JSON", () => {
      const withSummary = () => () => {
        const db = seeded()();
        writeSummary(
          db,
          "ROOT",
          "A stored summary. Keywords: work",
          null,
          threadLastTs(db, "ROOT"),
        );
        return db;
      };
      const text = makeIO();
      cli(["digest", "show", "RESUME"], text.io, withSummary());
      expect(text.logs.join("\n")).toContain("Summary for thread ROOT");

      const json = makeIO();
      cli(["digest", "show", "RESUME", "--json"], json.io, withSummary());
      expect(JSON.parse(json.logs.join("\n")).root_session_id).toBe("ROOT");
    });

    test("the no-summary hint names the root", () => {
      const cap = makeIO();
      cli(["digest", "show", "RESUME"], cap.io, seeded());
      expect(cap.logs.join("\n")).toContain("No summary yet for ROOT");
    });
  });

  test("digest show prints a stored summary", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "work", { timestamp: ts(0) }),
    ]);
    const cap = makeIO();
    cli(["digest", "show", "SESS"], cap.io, () => {
      const db = openDb(":memory:");
      runIndex(db, { adapters: env.adapters });
      writeSummary(db, "SESS", "A stored summary. Keywords: work", null, threadLastTs(db, "SESS"));
      return db;
    });
    expect(cap.logs.join("\n")).toContain("A stored summary");
    expect(cap.exitCode).toBe(0);
  });

  test("digest stale --ids prints one full session id per line, no human formatting", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "unsummarized work", { timestamp: ts(0) }),
    ]);
    const cap = makeIO();
    cli(["digest", "stale", "--ids"], cap.io, seeded());
    // Exactly the full id, nothing else: no msg counts, titles, or help footer that
    // the batch hook would otherwise have to scrape past.
    expect(cap.logs).toEqual(["SESS"]);
    expect(cap.exitCode).toBe(0);
  });

  test("digest stale --ids stays silent when nothing is stale", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "work", { timestamp: ts(0) }),
    ]);
    const cap = makeIO();
    cli(["digest", "stale", "--ids"], cap.io, () => {
      const db = openDb(":memory:");
      runIndex(db, { adapters: env.adapters });
      writeSummary(db, "SESS", "A stored summary. Keywords: work", null, threadLastTs(db, "SESS"));
      return db;
    });
    // No "All threads are summarized" line in machine mode, so the hook's
    // `[ -n "$ids" ]` guard reads empty output as a clean backlog.
    expect(cap.logs).toEqual([]);
    expect(cap.exitCode).toBe(0);
  });

  test("recent's window is measured from the dispatcher's instant (#125)", () => {
    // Two threads in the same project, three weeks apart. With the instant pinned to
    // the fresh one, the default 14-day window has to include it and exclude the other.
    writeSession(env.projects, "-repo", "FRESHTHREAD", [
      userMsg("FRESHTHREAD", "u1", "fresh work", { timestamp: ts(0) }),
    ]);
    writeSession(env.projects, "-repo", "OLDTHREAD", [
      userMsg("OLDTHREAD", "u2", "older work", { timestamp: ts(-21 * 86_400) }),
    ]);
    const cap = makeIO();
    cli(["recent", "--cwd", "/repo", "--json"], cap.io, seeded(), { now: NOW });
    expect(JSON.parse(cap.logs.join("\n")).map((row: { id: string }) => row.id)).toEqual([
      "FRESHTHREAD",
    ]);

    const wide = makeIO();
    cli(["recent", "--cwd", "/repo", "--days", "30", "--json"], wide.io, seeded(), { now: NOW });
    expect(JSON.parse(wide.logs.join("\n")).map((row: { id: string }) => row.id)).toEqual([
      "FRESHTHREAD",
      "OLDTHREAD",
    ]);
  });

  test("recent scopes a subdirectory to its repo (#164)", () => {
    const resolveGit: GitResolver = (cwd) =>
      cwd === "/checkout/mine" || cwd === "/checkout/mine/packages/api"
        ? { root: "/checkout/mine", remote: null, mainRoot: "/checkout/mine" }
        : { root: null, remote: null, mainRoot: null };

    // Two threads in the same repo but under different working directories, plus
    // one outside it. Only git_root scoping can return the first two together.
    writeSession(env.projects, "-mine", "ROOTDIR", [
      userMsg("ROOTDIR", "u1", "work at the root", { cwd: "/checkout/mine", timestamp: ts(0) }),
    ]);
    writeSession(env.projects, "-mine-api", "SUBDIR", [
      userMsg("SUBDIR", "u2", "work in a package", {
        cwd: "/checkout/mine/packages/api",
        timestamp: ts(1),
      }),
    ]);
    writeSession(env.projects, "-other", "OUTSIDE", [
      userMsg("OUTSIDE", "u3", "work elsewhere", { cwd: "/checkout/other", timestamp: ts(2) }),
    ]);

    const seededInRepo = () => (): ReturnType<typeof openDb> => {
      const db = openDb(":memory:");
      runIndex(db, { adapters: env.adapters, resolveGit });
      return db;
    };

    const cap = makeIO();
    cli(["recent", "--cwd", "/checkout/mine/packages/api", "--json"], cap.io, seededInRepo(), {
      now: NOW,
      resolveGit,
    });
    expect(JSON.parse(cap.logs.join("\n")).map((row: { id: string }) => row.id)).toEqual([
      "SUBDIR",
      "ROOTDIR",
    ]);
  });

  test("recent falls back to the invoked directory, and --cwd still wins (#125)", () => {
    writeSession(env.projects, "-repo", "SESS", [
      userMsg("SESS", "u1", "some work", { timestamp: ts(0) }),
    ]);
    const ambient = makeIO();
    cli(["recent", "--json"], ambient.io, seeded(), { now: NOW, cwd: "/repo" });
    expect(JSON.parse(ambient.logs.join("\n")).map((row: { id: string }) => row.id)).toEqual([
      "SESS",
    ]);

    const flagWins = makeIO();
    cli(["recent", "--cwd", "/repo", "--json"], flagWins.io, seeded(), {
      now: NOW,
      cwd: "/elsewhere",
    });
    expect(JSON.parse(flagWins.logs.join("\n")).length).toBe(1);

    const flagMisses = makeIO();
    cli(["recent", "--cwd", "/elsewhere", "--json"], flagMisses.io, seeded(), {
      now: NOW,
      cwd: "/repo",
    });
    expect(JSON.parse(flagMisses.logs.join("\n"))).toEqual([]);
  });

  test("relevant ranks globally on the ambient cwd, and boosts only on --cwd (#125)", () => {
    // Two identical matches, one a month newer in another repo, so only the boost can change the
    // order.
    const month = 30 * 86_400;
    writeSession(env.projects, "-repo-mine", "MINETHREAD", [
      userMsg("MINETHREAD", "u1", "the limiter work", { cwd: "/repo-mine", timestamp: ts(0) }),
    ]);
    writeSession(env.projects, "-repo-other", "OTHERTHREAD", [
      userMsg("OTHERTHREAD", "u2", "the limiter work", {
        cwd: "/repo-other",
        timestamp: ts(month),
      }),
    ]);
    const ids = (cap: ReturnType<typeof makeIO>): string[] =>
      JSON.parse(cap.logs.join("\n")).map((row: { id: string }) => row.id);
    const now = Date.parse(ts(month));

    const ambient = makeIO();
    cli(["relevant", "limiter", "--json"], ambient.io, seeded(), { now, cwd: "/repo-mine" });
    expect(ids(ambient)).toEqual(["OTHERTHREAD", "MINETHREAD"]);

    const scoped = makeIO();
    cli(["relevant", "limiter", "--cwd", "/repo-mine", "--json"], scoped.io, seeded(), { now });
    expect(ids(scoped)).toEqual(["MINETHREAD", "OTHERTHREAD"]);
  });

  test("recent --days must be a positive number", () => {
    const cap = makeIO();
    cli(["recent", "--cwd", "/repo", "--days", "0"], cap.io, () => memDb());
    expect(cap.errs.join("\n")).toContain("--days must be a positive number");
    expect(cap.exitCode).toBe(1);
  });

  test("--days past the date range fails as a CliError, not Invalid Date", () => {
    const cap = makeIO();
    cli(["recent", "--days", "1e9"], cap.io, () => memDb());
    expect(cap.errs.join("\n")).toContain(
      '--days must be a positive number up to 99999 (got "1e9")',
    );
    expect(cap.exitCode).toBe(1);
  });

  test("relevant --cwd boosts threads from that repo (#88)", () => {
    writeSession(env.projects, "-repo-mine", "MINE", [
      userMsg("MINE", "u1", "notes about the limiter design", {
        cwd: "/repo-mine",
        timestamp: ts(0),
      }),
    ]);
    writeSession(env.projects, "-repo-other", "OTHER", [
      userMsg("OTHER", "u2", "notes about the limiter design", {
        cwd: "/repo-other",
        timestamp: ts(30 * 86_400),
      }),
    ]);

    const order = (args: string[]): string[] => {
      const cap = makeIO();
      cli(["relevant", "limiter", "--json", ...args], cap.io, seeded());
      return (JSON.parse(cap.logs.join("\n")) as { id: string }[]).map((row) => row.id);
    };

    expect(order([])).toEqual(["OTHER", "MINE"]);
    expect(order(["--cwd", "/repo-mine"])).toEqual(["MINE", "OTHER"]);
  });

  // `digest run` / `digest drain` drive the real summarizer, so these go through a stand-in for the
  // claude CLI (CEREBRO_CLAUDE_BIN) rather than a seam injected in the test.
  describe("digest run and drain", () => {
    let binDir: string;
    let savedBin: string | undefined;

    const fakeClaude = (script: string): void => {
      const path = join(binDir, "claude");
      fs.writeFileSync(path, `#!/usr/bin/env bash\n${script}\n`);
      fs.chmodSync(path, 0o755);
      process.env.CEREBRO_CLAUDE_BIN = path;
    };

    beforeEach(() => {
      binDir = fs.mkdtempSync(join(os.tmpdir(), "cerebro-cli-claude-"));
      savedBin = process.env.CEREBRO_CLAUDE_BIN;
      // Point at nothing by default, so a test that forgets fakeClaude() fails
      // loudly instead of spawning the developer's real claude CLI.
      process.env.CEREBRO_CLAUDE_BIN = join(binDir, "no-such-binary");
    });
    afterEach(() => {
      if (savedBin === undefined) delete process.env.CEREBRO_CLAUDE_BIN;
      else process.env.CEREBRO_CLAUDE_BIN = savedBin;
      fs.rmSync(binDir, { recursive: true, force: true });
    });

    test("digest run summarizes the thread and exits 0", () => {
      writeSession(env.projects, "-repo", "SESS", [
        userMsg("SESS", "u1", "tuning the limiter", { timestamp: ts(0) }),
      ]);
      fakeClaude('echo "Tuned the limiter in cerebro. Keywords: limiter"');
      const cap = makeIO();
      cli(["digest", "run", "SESS"], cap.io, seeded());

      expect(cap.logs.join("\n")).toContain("Summarized SESS");
      expect(cap.exitCode).toBe(0);
    });

    test("digest run on a resume id summarizes its thread root", () => {
      writeSession(env.projects, "-repo", "ROOT", [
        userMsg("ROOT", "u1", "tuning the limiter", { timestamp: ts(0) }),
      ]);
      writeSession(env.projects, "-repo", "RESUME", [
        userMsg("RESUME", "u2", "more", { parentUuid: "u1", timestamp: ts(1) }),
      ]);
      fakeClaude('echo "Tuned the limiter in cerebro. Keywords: limiter"');
      const archive = join(binDir, "archive.sqlite");
      const cap = makeIO();
      cli(["digest", "run", "RESUME"], cap.io, () => {
        const db = openDb(archive);
        runIndex(db, { adapters: env.adapters });
        return db;
      });

      expect(cap.logs.join("\n")).toContain("Summarized ROOT");
      const db = openDb(archive);
      expect(getSummary(db, "ROOT")?.summary).toContain("Tuned the limiter");
      expect(staleThreads(db, { limit: 10 })).toEqual([]);
      db.close();
    });

    test("digest run exits 1 and says why when no summary was stored", () => {
      writeSession(env.projects, "-repo", "SESS", [
        userMsg("SESS", "u1", "tuning the limiter", { timestamp: ts(0) }),
      ]);
      fakeClaude('echo "Prompt is too long" >&2; exit 1');
      const cap = makeIO();
      cli(["digest", "run", "SESS"], cap.io, seeded());

      expect(cap.logs.join("\n")).toContain("Failed SESS");
      expect(cap.logs.join("\n")).toContain("digest drain will retry it");
      expect(cap.exitCode).toBe(1);
    });

    test("digest run on an unknown id reports it like every other id-taking command", () => {
      const cap = makeIO();
      cli(["digest", "run", "NOPE"], cap.io, () => memDb());

      expect(cap.errs.join("\n")).toContain('No session matching "NOPE".');
      expect(cap.exitCode).toBe(1);
    });

    test("digest drain summarizes the backlog and reports the counts", () => {
      writeSession(env.projects, "-repo", "ONE", [
        userMsg("ONE", "u1", "first thread", { timestamp: ts(0) }),
      ]);
      writeSession(env.projects, "-repo", "TWO", [
        userMsg("TWO", "u2", "second thread", { timestamp: ts(1) }),
      ]);
      fakeClaude('echo "Did some work in cerebro. Keywords: work"');
      const cap = makeIO();
      cli(["digest", "drain", "--limit", "2"], cap.io, seeded());

      expect(cap.logs[0]).toBe("Draining up to 2 stale thread(s): 2 to do.");
      expect(cap.logs[1]).toMatch(/^Summarizing \w+: \d+ bytes -> \S+$/);
      expect(cap.logs[2]).toMatch(/^Summarized \w+: \d+ chars stored\.$/);
      expect(cap.logs.at(-1)).toBe("Drain complete: 2 summarized, 0 failed.");
      expect(cap.exitCode).toBe(0);
    });

    test("digest drain says the backlog is clean when nothing is stale", () => {
      writeSession(env.projects, "-repo", "SESS", [
        userMsg("SESS", "u1", "work", { timestamp: ts(0) }),
      ]);
      const cap = makeIO();
      cli(["digest", "drain"], cap.io, () => {
        const db = openDb(":memory:");
        runIndex(db, { adapters: env.adapters });
        writeSummary(
          db,
          "SESS",
          "A stored summary. Keywords: work",
          null,
          threadLastTs(db, "SESS"),
        );
        return db;
      });

      expect(cap.logs.join("\n")).toContain("Nothing stale, the backlog is clean.");
      expect(cap.exitCode).toBe(0);
    });

    test("digest drain aborts and exits 1 when the model runner cannot be started", () => {
      writeSession(env.projects, "-repo", "SESS", [
        userMsg("SESS", "u1", "work", { timestamp: ts(0) }),
      ]);
      process.env.CEREBRO_CLAUDE_BIN = join(binDir, "does-not-exist");
      const cap = makeIO();
      cli(["digest", "drain"], cap.io, seeded());

      expect(cap.logs.join("\n")).toContain("Drain aborted:");
      expect(cap.exitCode).toBe(1);
    });
  });
});
