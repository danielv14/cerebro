import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { openDb } from "../src/db.ts";
import { DIGEST_PROMPT } from "../src/digest/prompt.ts";
import type { GitResolver } from "../src/git.ts";
import { dryRunIndex, runIndex } from "../src/indexer.ts";
import {
  appendRaw,
  assistantMsg,
  makeClaudeDir,
  type TempClaude,
  ts,
  userMsg,
  writeSession,
  writeSubagent,
} from "./fixtures.ts";

const countMessages = (db: Database): number =>
  (db.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c;

const countIndexState = (db: Database): number =>
  (db.query("SELECT COUNT(*) AS c FROM index_state").get() as { c: number }).c;

describe("runIndex", () => {
  let env: TempClaude;
  let db: Database;

  beforeEach(() => {
    env = makeClaudeDir();
    db = openDb(":memory:");
  });
  afterEach(() => {
    db.close();
    env.cleanup();
  });

  test("git resolution comes from the injected resolver, per session cwd", () => {
    const resolveGit: GitResolver = (cwd) =>
      cwd === "/checkout/mine"
        ? { root: "/checkout/mine", remote: "git@example.com:mine.git", mainRoot: "/checkout/mine" }
        : { root: null, remote: null, mainRoot: null };

    writeSession(env.projects, "-repo", "INREPO", [
      userMsg("INREPO", "u1", "work", { cwd: "/checkout/mine" }),
    ]);
    writeSession(env.projects, "-elsewhere", "NOREPO", [
      userMsg("NOREPO", "u2", "work", { cwd: "/somewhere/else" }),
    ]);
    runIndex(db, { adapters: env.adapters, resolveGit });

    const rows = db
      .query("SELECT session_id, git_root, git_remote FROM sessions ORDER BY session_id")
      .all() as { session_id: string; git_root: string | null; git_remote: string | null }[];
    expect(rows).toEqual([
      { session_id: "INREPO", git_root: "/checkout/mine", git_remote: "git@example.com:mine.git" },
      { session_id: "NOREPO", git_root: null, git_remote: null },
    ]);
  });

  const repoA = { root: "/a", remote: "git@example.com:a.git", mainRoot: "/a" };
  const repoB = { root: "/b", remote: "git@example.com:b.git", mainRoot: "/b" };
  const resolveAB: GitResolver = (cwd) =>
    cwd === "/a" ? repoA : cwd === "/b" ? repoB : { root: null, remote: null, mainRoot: null };
  const LOCATION_COLUMNS =
    "SELECT project_path, cwd, git_root, git_remote, git_branch FROM sessions WHERE session_id = 'S'";
  const atRepoA = {
    project_path: "/a",
    cwd: "/a",
    git_root: "/a",
    git_remote: repoA.remote,
    git_branch: "main",
  };

  test("a later chunk in another cwd and branch does not move the session (#261)", () => {
    const path = writeSession(env.projects, "-a", "S", [
      userMsg("S", "u1", "start", { cwd: "/a", gitBranch: "main" }),
    ]);
    runIndex(db, { adapters: env.adapters, resolveGit: resolveAB });
    appendRaw(
      path,
      `${JSON.stringify(
        assistantMsg("S", "a1", "moved", { parentUuid: "u1", cwd: "/b", gitBranch: "feature" }),
      )}\n`,
    );
    runIndex(db, { adapters: env.adapters, resolveGit: resolveAB });

    expect(db.query(LOCATION_COLUMNS).get()).toEqual(atRepoA);
  });

  test("a later chunk does not give a branch to a session that started outside a repo", () => {
    const path = writeSession(env.projects, "-home", "S", [
      userMsg("S", "u1", "start", { cwd: "/home", gitBranch: undefined }),
    ]);
    runIndex(db, { adapters: env.adapters, resolveGit: resolveAB });
    appendRaw(
      path,
      `${JSON.stringify(
        assistantMsg("S", "a1", "moved", { parentUuid: "u1", cwd: "/b", gitBranch: "feature" }),
      )}\n`,
    );
    runIndex(db, { adapters: env.adapters, resolveGit: resolveAB });

    expect(db.query(LOCATION_COLUMNS).get()).toEqual({
      project_path: "/home",
      cwd: "/home",
      git_root: null,
      git_remote: null,
      git_branch: null,
    });
  });

  test("--rebuild sets the location from the first message, repairing a moved row (#261)", () => {
    writeSession(env.projects, "-a", "S", [
      userMsg("S", "u1", "start", { cwd: "/a", gitBranch: "main" }),
      assistantMsg("S", "a1", "moved", { parentUuid: "u1", cwd: "/b", gitBranch: "feature" }),
    ]);
    runIndex(db, { adapters: env.adapters, resolveGit: resolveAB });
    db.run(
      `UPDATE sessions SET project_path = '/b', cwd = '/b', git_root = '/b',
         git_remote = ?, git_branch = 'feature' WHERE session_id = 'S'`,
      [repoB.remote],
    );

    runIndex(db, { adapters: env.adapters, resolveGit: resolveAB, mode: "rebuild" });
    expect(db.query(LOCATION_COLUMNS).get()).toEqual(atRepoA);
  });

  test("--rebuild does not keep the moved row's repo when the first cwd no longer resolves", () => {
    writeSession(env.projects, "-a", "S", [
      userMsg("S", "u1", "start", { cwd: "/a", gitBranch: "main" }),
    ]);
    runIndex(db, { adapters: env.adapters, resolveGit: resolveAB });
    db.run(
      `UPDATE sessions SET project_path = '/b', cwd = '/b', git_root = '/b',
         git_remote = ? WHERE session_id = 'S'`,
      [repoB.remote],
    );

    runIndex(db, {
      adapters: env.adapters,
      resolveGit: () => ({ root: null, remote: null, mainRoot: null }),
      mode: "rebuild",
    });
    expect(db.query(LOCATION_COLUMNS).get()).toEqual({
      ...atRepoA,
      git_root: null,
      git_remote: null,
    });
  });

  test("a resolver that reports nothing leaves the git columns null (invariant #9)", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "work", { cwd: "/gone" })]);
    runIndex(db, {
      adapters: env.adapters,
      resolveGit: () => ({ root: null, remote: null, mainRoot: null }),
    });

    const row = db.query("SELECT git_root, git_remote, cwd FROM sessions").get() as {
      git_root: string | null;
      git_remote: string | null;
      cwd: string | null;
    };
    expect(row).toEqual({ git_root: null, git_remote: null, cwd: "/gone" });
  });

  test("cold index stores user/assistant messages and skips bookkeeping", () => {
    writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "first prompt"),
      { type: "file-history-snapshot", uuid: "u1" }, // reuses u1: must not collide
      assistantMsg("S", "a1", "reply", { parentUuid: "u1" }),
      { type: "system", uuid: "sys1", content: "noise" },
    ]);
    const result = runIndex(db, { adapters: env.adapters });
    expect(result.newMessages).toBe(2);
    expect(countMessages(db)).toBe(2);
  });

  test("re-indexing is idempotent (dedup on UUID)", () => {
    writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "hi"),
      assistantMsg("S", "a1", "yo", { parentUuid: "u1" }),
    ]);
    expect(runIndex(db, { adapters: env.adapters }).newMessages).toBe(2);
    expect(runIndex(db, { adapters: env.adapters }).newMessages).toBe(0);
    expect(countMessages(db)).toBe(2);
  });

  test("incremental index reads only appended bytes", () => {
    const path = writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "one")]);
    expect(runIndex(db, { adapters: env.adapters }).newMessages).toBe(1);
    appendRaw(path, `${JSON.stringify(assistantMsg("S", "a1", "two", { parentUuid: "u1" }))}\n`);
    expect(runIndex(db, { adapters: env.adapters }).newMessages).toBe(1);
    expect(countMessages(db)).toBe(2);
  });

  test("title precedence resolves to the session title", () => {
    writeSession(env.projects, "-repo", "S", [
      { type: "ai-title", aiTitle: "AI title", sessionId: "S" },
      userMsg("S", "u1", "hi"),
      { type: "custom-title", customTitle: "Custom title", sessionId: "S" },
    ]);
    runIndex(db, { adapters: env.adapters });
    const row = db.query("SELECT title FROM sessions WHERE session_id = 'S'").get() as {
      title: string;
    };
    expect(row.title).toBe("Custom title");
  });

  test("a later lower-priority title event never clobbers a custom title (#41)", () => {
    const path = writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "hi"),
      { type: "custom-title", customTitle: "Custom title", sessionId: "S" },
    ]);
    runIndex(db, { adapters: env.adapters });
    appendRaw(path, `${JSON.stringify({ type: "summary", summary: "auto", sessionId: "S" })}\n`);
    runIndex(db, { adapters: env.adapters });
    const row = db
      .query("SELECT title, title_priority FROM sessions WHERE session_id='S'")
      .get() as {
      title: string;
      title_priority: number;
    };
    expect(row.title).toBe("Custom title");
    expect(row.title_priority).toBe(3);
  });

  test("a later higher- or equal-priority title event still replaces the title", () => {
    const path = writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "hi"),
      { type: "ai-title", aiTitle: "AI v1", sessionId: "S" },
    ]);
    runIndex(db, { adapters: env.adapters });
    appendRaw(path, `${JSON.stringify({ type: "ai-title", aiTitle: "AI v2", sessionId: "S" })}\n`);
    runIndex(db, { adapters: env.adapters });
    let row = db.query("SELECT title FROM sessions WHERE session_id='S'").get() as {
      title: string;
    };
    expect(row.title).toBe("AI v2");
    appendRaw(
      path,
      `${JSON.stringify({ type: "custom-title", customTitle: "Mine", sessionId: "S" })}\n`,
    );
    runIndex(db, { adapters: env.adapters });
    row = db.query("SELECT title FROM sessions WHERE session_id='S'").get() as { title: string };
    expect(row.title).toBe("Mine");
  });

  test("a full re-read keeps the newest same-priority title (#198)", () => {
    const path = writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "hi"),
      { type: "ai-title", aiTitle: "AI v1", sessionId: "S" },
    ]);
    runIndex(db, { adapters: env.adapters });
    appendRaw(path, `${JSON.stringify({ type: "ai-title", aiTitle: "AI v2", sessionId: "S" })}\n`);
    runIndex(db, { adapters: env.adapters });
    runIndex(db, { adapters: env.adapters, mode: "full" });
    const row = db.query("SELECT title FROM sessions WHERE session_id='S'").get() as {
      title: string;
    };
    expect(row.title).toBe("AI v2");
  });

  test("a standalone session is its own root", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    const row = db
      .query("SELECT root_session_id, parent_session_id FROM sessions WHERE session_id='S'")
      .get() as { root_session_id: string; parent_session_id: string | null };
    expect(row.root_session_id).toBe("S");
    expect(row.parent_session_id).toBeNull();
  });

  test("a resume folds into the original thread via parentUuid", () => {
    writeSession(env.projects, "-repo", "ORIG", [
      userMsg("ORIG", "u1", "start", { timestamp: ts(0) }),
      assistantMsg("ORIG", "a1", "ok", { parentUuid: "u1", timestamp: ts(1) }),
    ]);
    writeSession(env.projects, "-repo", "RESUME", [
      userMsg("RESUME", "u2", "continue", { parentUuid: "a1", timestamp: ts(2) }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const resume = db
      .query("SELECT parent_session_id, root_session_id FROM sessions WHERE session_id='RESUME'")
      .get() as { parent_session_id: string; root_session_id: string };
    expect(resume.parent_session_id).toBe("ORIG");
    expect(resume.root_session_id).toBe("ORIG");
  });

  test("a no-op run skips the relink but keeps existing thread links (#82)", () => {
    writeSession(env.projects, "-repo", "ORIG", [
      userMsg("ORIG", "u1", "start", { timestamp: ts(0) }),
      assistantMsg("ORIG", "a1", "ok", { parentUuid: "u1", timestamp: ts(1) }),
    ]);
    writeSession(env.projects, "-repo", "RESUME", [
      userMsg("RESUME", "u2", "continue", { parentUuid: "a1", timestamp: ts(2) }),
    ]);
    expect(runIndex(db, { adapters: env.adapters }).relinked).toBe(true);

    const second = runIndex(db, { adapters: env.adapters });
    expect(second.filesToRead).toBe(0);
    expect(second.relinked).toBe(false);
    const resume = db
      .query("SELECT parent_session_id, root_session_id FROM sessions WHERE session_id='RESUME'")
      .get() as { parent_session_id: string; root_session_id: string };
    expect(resume.parent_session_id).toBe("ORIG");
    expect(resume.root_session_id).toBe("ORIG");
  });

  test("a resume written after the first run is still relinked on the next run (#82)", () => {
    writeSession(env.projects, "-repo", "ORIG", [
      userMsg("ORIG", "u1", "start", { timestamp: ts(0) }),
      assistantMsg("ORIG", "a1", "ok", { parentUuid: "u1", timestamp: ts(1) }),
    ]);
    runIndex(db, { adapters: env.adapters });
    writeSession(env.projects, "-repo", "RESUME", [
      userMsg("RESUME", "u2", "continue", { parentUuid: "a1", timestamp: ts(2) }),
    ]);
    const second = runIndex(db, { adapters: env.adapters });
    expect(second.filesToRead).toBe(1);
    expect(second.relinked).toBe(true);
    const resume = db
      .query("SELECT parent_session_id, root_session_id FROM sessions WHERE session_id='RESUME'")
      .get() as { parent_session_id: string; root_session_id: string };
    expect(resume.parent_session_id).toBe("ORIG");
    expect(resume.root_session_id).toBe("ORIG");
  });

  test("relink picks the true first main-chain turn: NULL ts and sidechain rows cannot shadow it (#44)", () => {
    writeSession(env.projects, "-repo", "ORIG", [
      userMsg("ORIG", "u1", "start", { timestamp: ts(0) }),
      assistantMsg("ORIG", "a1", "ok", { parentUuid: "u1", timestamp: ts(1) }),
    ]);
    writeSession(env.projects, "-repo", "RESUME", [
      // The true first turn carries the resume link but has a tolerated missing ts:
      // ordering by id (file order) still picks it, where either ts-based ordering
      // would be shadowed (NULLs-first picks noise, NULLs-last skips this one).
      userMsg("RESUME", "u2", "continue", { parentUuid: "a1", timestamp: undefined }),
      userMsg("RESUME", "u3", "later", { parentUuid: "u2", timestamp: ts(2) }),
    ]);
    writeSubagent(env.projects, "-repo", "RESUME", "agent-x", [
      userMsg("RESUME", "sa1", "sub", { isSidechain: true, timestamp: ts(1), parentUuid: null }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const resume = db
      .query("SELECT parent_session_id, root_session_id FROM sessions WHERE session_id='RESUME'")
      .get() as { parent_session_id: string | null; root_session_id: string };
    expect(resume.parent_session_id).toBe("ORIG");
    expect(resume.root_session_id).toBe("ORIG");
  });

  test("subagent transcripts fold into the parent session", () => {
    writeSession(env.projects, "-repo", "PARENT", [userMsg("PARENT", "u1", "do a task")]);
    writeSubagent(env.projects, "-repo", "PARENT", "agent-xyz", [
      userMsg("PARENT", "sa1", "subagent prompt", { isSidechain: true }),
      assistantMsg("PARENT", "sa2", "subagent reply", { isSidechain: true, parentUuid: "sa1" }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const total = (
      db.query("SELECT COUNT(*) AS c FROM messages WHERE session_id='PARENT'").get() as {
        c: number;
      }
    ).c;
    expect(total).toBe(3);
    const sidechain = (
      db
        .query("SELECT COUNT(*) AS c FROM messages WHERE session_id='PARENT' AND is_sidechain=1")
        .get() as { c: number }
    ).c;
    expect(sidechain).toBe(2);
  });

  test("a subagent file never clobbers the parent's identity fields (invariant #7)", () => {
    writeSession(env.projects, "-repo", "PARENT", [
      userMsg("PARENT", "u1", "do a task"),
      { type: "custom-title", customTitle: "Parent title", sessionId: "PARENT" },
    ]);
    runIndex(db, { adapters: env.adapters });
    // The parent's top-level file is unchanged, so this run only touches the parent row via
    // touchParentSession.
    writeSubagent(env.projects, "-repo", "PARENT", "agent-xyz", [
      userMsg("PARENT", "sa1", "subagent prompt", {
        isSidechain: true,
        cwd: "/elsewhere",
        gitBranch: "other-branch",
      }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const row = db
      .query(
        `SELECT project_path, cwd, git_branch, source_file, title, title_priority, msg_count
         FROM sessions WHERE session_id='PARENT'`,
      )
      .get() as {
      project_path: string;
      cwd: string;
      git_branch: string;
      source_file: string;
      title: string;
      title_priority: number;
      msg_count: number;
    };
    expect(row.project_path).toBe("/repo");
    expect(row.cwd).toBe("/repo");
    expect(row.git_branch).toBe("main");
    expect(row.source_file).toEndWith("PARENT.jsonl");
    expect(row.title).toBe("Parent title");
    expect(row.title_priority).toBe(3);
    expect(row.msg_count).toBe(2);
  });

  test("stores the session's provider and the model its turns record", () => {
    writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "hi"),
      assistantMsg("S", "a1", "yo", {
        parentUuid: "u1",
        message: { role: "assistant", content: "yo", model: "claude-sonnet-4-6" },
      }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const row = db.query("SELECT provider, model FROM sessions WHERE session_id='S'").get() as {
      provider: string;
      model: string;
    };
    expect(row).toEqual({ provider: "claude-code", model: "claude-sonnet-4-6" });
  });

  test("a subagent's model never clobbers the parent's (invariant #7)", () => {
    writeSession(env.projects, "-repo", "PARENT", [
      assistantMsg("PARENT", "a1", "parent turn", {
        message: { role: "assistant", content: "parent turn", model: "claude-sonnet-4-6" },
      }),
    ]);
    runIndex(db, { adapters: env.adapters });
    // The parent's top-level file is unchanged, so only touchParentSession runs.
    writeSubagent(env.projects, "-repo", "PARENT", "agent-1", [
      assistantMsg("PARENT", "sa1", "subagent turn", {
        isSidechain: true,
        message: { role: "assistant", content: "subagent turn", model: "claude-haiku-4-5" },
      }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const row = db
      .query("SELECT provider, model FROM sessions WHERE session_id='PARENT'")
      .get() as { provider: string; model: string };
    expect(row).toEqual({ provider: "claude-code", model: "claude-sonnet-4-6" });
  });

  test("the session's model follows the last recorded turn, however the bytes are batched", () => {
    const path = writeSession(env.projects, "-repo", "S", [
      assistantMsg("S", "a1", "first", {
        message: { role: "assistant", content: "first", model: "claude-sonnet-4-6" },
      }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const model = () =>
      (db.query("SELECT model FROM sessions WHERE session_id='S'").get() as { model: string })
        .model;
    expect(model()).toBe("claude-sonnet-4-6");
    appendRaw(
      path,
      `${JSON.stringify(
        assistantMsg("S", "a2", "second", {
          message: { role: "assistant", content: "second", model: "claude-opus-4-6" },
        }),
      )}\n`,
    );
    runIndex(db, { adapters: env.adapters });
    expect(model()).toBe("claude-opus-4-6");
    runIndex(db, { adapters: env.adapters, mode: "full" });
    expect(model()).toBe("claude-opus-4-6");
  });

  test("a '<synthetic>' turn never becomes the session's model", () => {
    writeSession(env.projects, "-repo", "S", [
      assistantMsg("S", "a1", "real", {
        message: { role: "assistant", content: "real", model: "claude-sonnet-4-6" },
      }),
      // Claude Code stamps "<synthetic>" on interrupted/API-error turns; the real
      // model before it must win even when the synthetic turn is the file's last.
      assistantMsg("S", "a2", "interrupted", {
        message: { role: "assistant", content: "interrupted", model: "<synthetic>" },
      }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const row = db.query("SELECT model FROM sessions WHERE session_id='S'").get() as {
      model: string;
    };
    expect(row.model).toBe("claude-sonnet-4-6");
  });

  test("truncated/rotated file is re-read from the start", () => {
    writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "one"),
      assistantMsg("S", "a1", "two", { parentUuid: "u1" }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const cursor = db.query("SELECT bytes_indexed FROM index_state").get() as {
      bytes_indexed: number;
    };
    const path = writeSession(env.projects, "-repo", "S", [userMsg("S", "u3", "fresh")]);
    expect(fs.statSync(path).size).toBeLessThan(cursor.bytes_indexed);
    runIndex(db, { adapters: env.adapters });
    const hasU3 = db.query("SELECT 1 FROM messages WHERE uuid='u3'").get();
    expect(hasU3).not.toBeNull();
  });

  test("--full re-reads everything but dedups to net zero", () => {
    writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "hi"),
      assistantMsg("S", "a1", "yo", { parentUuid: "u1" }),
    ]);
    runIndex(db, { adapters: env.adapters });
    const before = countMessages(db);
    const result = runIndex(db, { adapters: env.adapters, mode: "full" });
    expect(result.newMessages).toBe(0);
    expect(countMessages(db)).toBe(before);
  });

  test("--rebuild re-flattens stored text of on-disk messages and syncs FTS (#43)", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "the real searchable text")]);
    runIndex(db, { adapters: env.adapters });
    db.run("UPDATE messages SET text = 'stale flattening' WHERE uuid = 'u1'");
    db.run("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
    runIndex(db, { adapters: env.adapters, mode: "rebuild" });
    const row = db.query("SELECT text FROM messages WHERE uuid='u1'").get() as { text: string };
    expect(row.text).toBe("the real searchable text");
    const hit = db
      .query("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'searchable'")
      .get();
    expect(hit).not.toBeNull();
  });

  test("--rebuild keeps messages whose source file is deleted (#43)", () => {
    const path = writeSession(env.projects, "-repo", "GONE", [userMsg("GONE", "ug", "precious")]);
    writeSession(env.projects, "-repo", "KEPT", [userMsg("KEPT", "uk", "still here")]);
    runIndex(db, { adapters: env.adapters });
    require("node:fs").rmSync(path);
    const result = runIndex(db, { adapters: env.adapters, mode: "rebuild" });
    expect(result.newMessages).toBe(0);
    const row = db.query("SELECT text FROM messages WHERE uuid='ug'").get() as { text: string };
    expect(row.text).toBe("precious");
    const avail = db.query("SELECT body_available FROM sessions WHERE session_id='GONE'").get() as {
      body_available: number;
    };
    expect(avail.body_available).toBe(0);
  });

  test("--rebuild never re-attributes a shared message to the resume (#43)", () => {
    writeSession(env.projects, "-repo", "ORIG", [
      userMsg("ORIG", "u1", "start", { timestamp: ts(0) }),
    ]);
    writeSession(env.projects, "-repo", "RESUME", [
      userMsg("RESUME", "u1", "start", { timestamp: ts(0) }),
      userMsg("RESUME", "u2", "continue", { parentUuid: "u1", timestamp: ts(2) }),
    ]);
    runIndex(db, { adapters: env.adapters });
    runIndex(db, { adapters: env.adapters, mode: "rebuild" });
    const row = db.query("SELECT session_id FROM messages WHERE uuid='u1'").get() as {
      session_id: string;
    };
    expect(row.session_id).toBe("ORIG");
  });

  test("mid-write final line is deferred, then indexed once complete", () => {
    const path = writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "complete")]);
    const a1 = JSON.stringify(assistantMsg("S", "a1", "later", { parentUuid: "u1" }));
    appendRaw(path, a1.slice(0, 25));
    runIndex(db, { adapters: env.adapters });
    expect(countMessages(db)).toBe(1);
    appendRaw(path, `${a1.slice(25)}\n`);
    runIndex(db, { adapters: env.adapters });
    expect(countMessages(db)).toBe(2);
  });

  test("a deleted source file flips body_available, others stay available", () => {
    const pathA = writeSession(env.projects, "-repo-a", "A", [userMsg("A", "ua", "a")]);
    writeSession(env.projects, "-repo-b", "B", [userMsg("B", "ub", "b")]);
    runIndex(db, { adapters: env.adapters });
    require("node:fs").rmSync(pathA);
    runIndex(db, { adapters: env.adapters });
    const rows = db
      .query("SELECT session_id, body_available FROM sessions ORDER BY session_id")
      .all() as { session_id: string; body_available: number }[];
    expect(rows.find((r) => r.session_id === "A")?.body_available).toBe(0);
    expect(rows.find((r) => r.session_id === "B")?.body_available).toBe(1);
  });

  test("a digest summarization run is not indexed as a session", () => {
    writeSession(env.projects, "-repo", "DIG", [
      userMsg("DIG", "d1", DIGEST_PROMPT),
      assistantMsg("DIG", "d2", "One-line summary. Keywords: foo", { parentUuid: "d1" }),
      { type: "ai-title", aiTitle: "Misleading title from the summary", sessionId: "DIG" },
    ]);
    writeSession(env.projects, "-repo", "REAL", [userMsg("REAL", "u1", "do a real thing")]);

    const result = runIndex(db, { adapters: env.adapters });
    expect(result.newMessages).toBe(1);
    expect(db.query("SELECT COUNT(*) AS c FROM sessions WHERE session_id='DIG'").get()).toEqual({
      c: 0,
    });
    expect(db.query("SELECT COUNT(*) AS c FROM messages WHERE session_id='DIG'").get()).toEqual({
      c: 0,
    });
    expect(runIndex(db, { adapters: env.adapters }).filesToRead).toBe(0);
  });

  test("a digest transcript that grows after detection stays excluded (#42)", () => {
    const path = writeSession(env.projects, "-repo", "DIG", [userMsg("DIG", "d1", DIGEST_PROMPT)]);
    runIndex(db, { adapters: env.adapters });
    appendRaw(
      path,
      `${JSON.stringify(assistantMsg("DIG", "d2", "the summary", { parentUuid: "d1" }))}\n`,
    );
    expect(runIndex(db, { adapters: env.adapters }).newMessages).toBe(0);
    expect(db.query("SELECT COUNT(*) AS c FROM messages WHERE session_id='DIG'").get()).toEqual({
      c: 0,
    });
    expect(db.query("SELECT COUNT(*) AS c FROM sessions WHERE session_id='DIG'").get()).toEqual({
      c: 0,
    });
    appendRaw(path, `${JSON.stringify(assistantMsg("DIG", "d3", "more", { parentUuid: "d2" }))}\n`);
    const plan = dryRunIndex(db, env.adapters);
    expect(plan.candidateMessages).toBe(0);
    expect(plan.filesToRead).toBe(0);
  });

  test("a session that merely contains the digest prompt later is still indexed", () => {
    writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "let us discuss the cerebro digest prompt"),
      userMsg("S", "u2", DIGEST_PROMPT, { parentUuid: "u1", timestamp: ts(2) }),
    ]);
    runIndex(db, { adapters: env.adapters });
    expect(countMessages(db)).toBe(2);
    expect(db.query("SELECT COUNT(*) AS c FROM sessions WHERE session_id='S'").get()).toEqual({
      c: 1,
    });
  });

  test("an empty scan does not wipe body_available (transient-failure guard)", () => {
    const path = writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    require("node:fs").rmSync(path);
    require("node:fs").rmSync(require("node:path").dirname(path), { recursive: true, force: true });
    runIndex(db, { adapters: env.adapters });
    const row = db.query("SELECT body_available FROM sessions WHERE session_id='S'").get() as {
      body_available: number;
    };
    expect(row.body_available).toBe(1);
  });

  test("a deleted source file's index_state cursor is pruned, its messages are not", () => {
    const pathA = writeSession(env.projects, "-repo-a", "A", [userMsg("A", "ua", "a")]);
    writeSession(env.projects, "-repo-b", "B", [userMsg("B", "ub", "b")]);
    runIndex(db, { adapters: env.adapters });
    expect(countIndexState(db)).toBe(2);

    require("node:fs").rmSync(pathA);
    runIndex(db, { adapters: env.adapters });

    expect(countIndexState(db)).toBe(1);
    expect(db.query("SELECT source_file FROM index_state").get()).toEqual({
      source_file: expect.stringContaining("B.jsonl"),
    });
    expect(db.query("SELECT COUNT(*) AS c FROM messages WHERE session_id='A'").get()).toEqual({
      c: 1,
    });
    expect(
      db.query("SELECT body_available FROM sessions WHERE session_id='A'").get(),
    ).toMatchObject({ body_available: 0 });
  });

  test("an empty scan does not wipe index_state (transient-failure guard)", () => {
    const path = writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    require("node:fs").rmSync(path);
    require("node:fs").rmSync(require("node:path").dirname(path), { recursive: true, force: true });
    runIndex(db, { adapters: env.adapters });
    expect(countIndexState(db)).toBe(1);
  });

  test("a pruned file that reappears is re-indexed with no duplicate messages", () => {
    // A second session keeps the scan non-empty, so the transient-failure guard
    // does not short-circuit the prune.
    writeSession(env.projects, "-repo-keep", "K", [userMsg("K", "uk", "keep")]);
    const path = writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hello")]);
    const raw = require("node:fs").readFileSync(path);
    runIndex(db, { adapters: env.adapters });
    require("node:fs").rmSync(path);
    runIndex(db, { adapters: env.adapters });
    expect(countIndexState(db)).toBe(1);

    require("node:fs").writeFileSync(path, raw);
    expect(runIndex(db, { adapters: env.adapters }).newMessages).toBe(0);
    expect(countMessages(db)).toBe(2);
    expect(countIndexState(db)).toBe(2);
  });

  test("an is_digest flag survives a prune when its file still exists", () => {
    writeSession(env.projects, "-repo", "DIG", [userMsg("DIG", "d1", DIGEST_PROMPT)]);
    const pathGone = writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    expect(db.query("SELECT COUNT(*) AS c FROM index_state WHERE is_digest=1").get()).toEqual({
      c: 1,
    });

    require("node:fs").rmSync(pathGone);
    runIndex(db, { adapters: env.adapters });

    const rows = db.query("SELECT source_file, is_digest FROM index_state").all() as {
      source_file: string;
      is_digest: number;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.is_digest).toBe(1);
  });

  test("one unreadable file is skipped and reported through the sink, the rest completes", () => {
    const badPath = writeSession(env.projects, "-repo", "BAD", [userMsg("BAD", "b1", "hidden")]);
    writeSession(env.projects, "-repo", "OK", [userMsg("OK", "u1", "still indexed")]);
    // The file vanishes between discovery and read: a real race, and unlike a
    // chmod it fails the read under root too.
    const [inner] = env.adapters;
    const racing = {
      ...inner!,
      discover: () => {
        const files = inner!.discover();
        require("node:fs").rmSync(badPath);
        return files;
      },
    };

    const skips: string[] = [];
    const result = runIndex(db, { adapters: [racing], onSkip: (line) => skips.push(line) });

    expect(countMessages(db)).toBe(1);
    expect(result.filesScanned).toBe(2);
    expect(result.filesToRead).toBe(1);
    expect(skips).toHaveLength(1);
    expect(skips[0]).toContain("skipped");
    expect(skips[0]).toContain(badPath);
  });

  test("a failing database ends the run instead of skipping every file", () => {
    writeSession(env.projects, "-repo", "A", [userMsg("A", "a1", "one")]);
    writeSession(env.projects, "-repo", "B", [userMsg("B", "b1", "two")]);
    db.run(
      "CREATE TRIGGER refuse BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const skips: string[] = [];
    expect(() =>
      runIndex(db, { adapters: env.adapters, onSkip: (line) => skips.push(line) }),
    ).toThrow("disk full");
    expect(skips).toEqual([]);

    db.run("DROP TRIGGER refuse");
    expect(runIndex(db, { adapters: env.adapters }).newMessages).toBe(2);
  });
});

describe("dryRunIndex", () => {
  let env: TempClaude;
  let db: Database;

  beforeEach(() => {
    env = makeClaudeDir();
    db = openDb(":memory:");
  });
  afterEach(() => {
    db.close();
    env.cleanup();
  });

  test("reports candidate messages without writing anything", () => {
    writeSession(env.projects, "-repo", "S", [
      userMsg("S", "u1", "hi"),
      assistantMsg("S", "a1", "yo", { parentUuid: "u1" }),
    ]);
    const plan = dryRunIndex(db, env.adapters);
    expect(plan.candidateMessages).toBe(2);
    expect(plan.newFiles).toBe(1);
    expect(countMessages(db)).toBe(0);
  });

  test("after a real index, a dry run sees nothing to do", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    const plan = dryRunIndex(db, env.adapters);
    expect(plan.filesToRead).toBe(0);
    expect(plan.unchangedFiles).toBe(1);
  });

  test("--full dry run counts the whole archive as candidates", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    const plan = dryRunIndex(db, env.adapters, "full");
    expect(plan.mode).toBe("full");
    expect(plan.candidateMessages).toBe(1);
  });

  test("a digest flag holds through --full, in the real run and the dry run alike", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    db.run("UPDATE index_state SET is_digest = 1");
    db.run("DELETE FROM messages");

    expect(dryRunIndex(db, env.adapters, "full").skippedFiles).toBe(1);
    runIndex(db, { adapters: env.adapters, mode: "full" });
    expect(db.query("SELECT COUNT(*) AS c FROM messages").get()).toEqual({ c: 0 });
  });

  test("--rebuild clears a digest flag the guard no longer agrees with", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    db.run("UPDATE index_state SET is_digest = 1");
    db.run("DELETE FROM messages");

    expect(dryRunIndex(db, env.adapters, "rebuild").candidateMessages).toBe(1);
    runIndex(db, { adapters: env.adapters, mode: "rebuild" });
    expect(db.query("SELECT COUNT(*) AS c FROM messages").get()).toEqual({ c: 1 });
  });

  test("a digest summarization run is not counted (parity with runIndex skip)", () => {
    writeSession(env.projects, "-repo", "DIG", [
      userMsg("DIG", "d1", DIGEST_PROMPT),
      assistantMsg("DIG", "d2", "summary", { parentUuid: "d1" }),
    ]);
    const plan = dryRunIndex(db, env.adapters);
    expect(plan.candidateMessages).toBe(0);
    expect(plan.filesToRead).toBe(0);
    expect(plan.skippedFiles).toBe(1);
  });

  test("a digest transcript stays counted as not indexable on every later run", () => {
    writeSession(env.projects, "-repo", "DIG", [
      userMsg("DIG", "d1", DIGEST_PROMPT),
      assistantMsg("DIG", "d2", "summary", { parentUuid: "d1" }),
    ]);
    writeSession(env.projects, "-repo", "REAL", [userMsg("REAL", "u1", "do a real thing")]);

    const first = dryRunIndex(db, env.adapters);
    expect(first.skippedFiles).toBe(1);

    runIndex(db, { adapters: env.adapters });

    // Second: the cursor now carries the digest flag, so detection never re-runs.
    // It must still be reported as not indexable rather than folded into unchanged.
    const second = dryRunIndex(db, env.adapters);
    expect(second.skippedFiles).toBe(1);
    expect(second.unchangedFiles).toBe(1);
    expect(second.filesToRead).toBe(0);
    expect(second.skippedFiles + second.unchangedFiles).toBe(second.filesScanned);
  });

  test("a touched but fully indexed file counts as unchanged, not as mid-write", () => {
    const path = writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    runIndex(db, { adapters: env.adapters });
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path, later, later);

    const plan = dryRunIndex(db, env.adapters);
    expect(plan.unchangedFiles).toBe(1);
    expect(plan.pendingFiles).toBe(0);
  });

  test("a tree with a skipped file reports the same file total as the real run", () => {
    writeSession(env.projects, "-repo", "DIG", [userMsg("DIG", "d1", DIGEST_PROMPT)]);
    writeSession(env.projects, "-repo", "REAL", [userMsg("REAL", "u1", "do a real thing")]);
    const partial = writeSession(env.projects, "-repo", "MID", [userMsg("MID", "m1", "first")]);
    runIndex(db, { adapters: env.adapters });
    appendRaw(partial, '{"type":"user","uuid":"m2",');

    const plan = dryRunIndex(db, env.adapters);
    const real = runIndex(db, { adapters: env.adapters });

    expect(plan.filesToRead).toBe(real.filesToRead);
    expect(plan.filesScanned).toBe(real.filesScanned);
    expect(real.filesToRead).toBe(0);
    expect(real.relinked).toBe(false);
    expect(
      plan.newFiles +
        plan.grownFiles +
        plan.truncatedFiles +
        plan.unchangedFiles +
        plan.pendingFiles +
        plan.skippedFiles,
    ).toBe(plan.filesScanned);
    expect(plan.pendingFiles).toBe(1);
    expect(plan.skippedFiles).toBe(1);
  });

  test("a dry run's file tally equals the real run's on a mixed tree", () => {
    writeSession(env.projects, "-repo", "DIG", [userMsg("DIG", "d1", DIGEST_PROMPT)]);
    const grown = writeSession(env.projects, "-repo", "GROW", [userMsg("GROW", "g1", "first")]);
    const partial = writeSession(env.projects, "-repo", "MID", [userMsg("MID", "m1", "first")]);
    writeSession(env.projects, "-repo", "SAME", [userMsg("SAME", "s1", "steady")]);
    runIndex(db, { adapters: env.adapters });
    appendRaw(grown, `${JSON.stringify(userMsg("GROW", "g2", "second", { parentUuid: "g1" }))}\n`);
    appendRaw(partial, '{"type":"user","uuid":"m2",');
    writeSession(env.projects, "-repo", "NEW", [userMsg("NEW", "n1", "fresh")]);

    const { mode, filesScanned, newBytes, candidateMessages, ...planned } = dryRunIndex(
      db,
      env.adapters,
    );
    const { newMessages, relinked, ...real } = runIndex(db, { adapters: env.adapters });

    expect(real).toEqual({ ...planned, filesScanned });
    expect(planned).toMatchObject({
      filesToRead: 2,
      newFiles: 1,
      grownFiles: 1,
      pendingFiles: 1,
      skippedFiles: 1,
      unchangedFiles: 1,
    });
    expect(newMessages).toBe(candidateMessages);
  });

  test("a --full dry run's file tally equals the real --full run's", () => {
    writeSession(env.projects, "-repo", "DIG", [userMsg("DIG", "d1", DIGEST_PROMPT)]);
    writeSession(env.projects, "-repo", "SAME", [userMsg("SAME", "s1", "steady")]);
    runIndex(db, { adapters: env.adapters });
    writeSession(env.projects, "-repo", "NEW", [userMsg("NEW", "n1", "fresh")]);

    const { mode, filesScanned, newBytes, candidateMessages, ...planned } = dryRunIndex(
      db,
      env.adapters,
      "full",
    );
    const { newMessages, relinked, ...real } = runIndex(db, {
      adapters: env.adapters,
      mode: "full",
    });

    expect(real).toEqual({ ...planned, filesScanned });
    expect(planned).toMatchObject({ filesToRead: 2, skippedFiles: 1, newFiles: 0 });
  });

  test("a dry run skips and reports the same broken files as the real run", () => {
    writeSession(env.projects, "-repo", "OK", [userMsg("OK", "u1", "fine")]);
    const bad = writeSession(env.projects, "-repo", "BAD", [userMsg("BAD", "b1", "unparseable")]);
    const [inner] = env.adapters;
    const adapters = [
      {
        ...inner!,
        discover: () =>
          [
            ...inner!.discover(),
            {
              path: "/gone.jsonl",
              kind: "session" as const,
              sessionId: "GONE",
              size: 9,
              mtimeMs: 1,
            },
          ].map((file) => ({ ...file, provider: inner!.id })),
        classifyLines: (lines: string[]) => {
          if (lines.some((line) => line.includes("unparseable"))) throw new Error("bad line");
          return inner!.classifyLines(lines);
        },
      },
    ];
    const skipsOf = (run: (onSkip: (line: string) => void) => { filesToRead: number }) => {
      const skips: string[] = [];
      const { filesToRead } = run((line) => skips.push(line));
      return { filesToRead, skips };
    };

    const planned = skipsOf((onSkip) => dryRunIndex(db, adapters, "incremental", onSkip));
    const real = skipsOf((onSkip) => runIndex(db, { adapters, onSkip }));

    expect(planned).toEqual(real);
    expect(real.filesToRead).toBe(1);
    expect(real.skips).toHaveLength(2);
    expect(real.skips.join("\n")).toContain(bad);
  });

  test("a file from an unregistered provider fails both runs", () => {
    writeSession(env.projects, "-repo", "S", [userMsg("S", "u1", "hi")]);
    const adapters = [{ ...env.adapters[0]!, id: "renamed" }];
    expect(() => dryRunIndex(db, adapters)).toThrow("no source adapter registered");
    expect(() => runIndex(db, { adapters })).toThrow("no source adapter registered");
  });
});
