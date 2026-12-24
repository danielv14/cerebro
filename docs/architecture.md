# Architecture and design notes

How cerebro's modules fit together and why they are shaped the way they are.
The code keeps its comments short and local; the module-level story lives here.
The load-bearing invariants are in `CLAUDE.md`; this document explains the
design around them. It is not an inventory of the source tree: it covers the
decisions a reader cannot recover from the code, and it should shrink when code
starts explaining itself.

The pipeline, end to end:

```
source adapters (discovery + normalization)
  -> scan layer (byte cursors, complete-line splitting)
  -> indexer (dedup ingest, session rows, thread relinking)
  -> SQLite archive (messages, sessions, FTS indexes, threads view, summaries)
  -> query surfaces (search, sessions/recent, relevant, digest, skills, stats)
  -> CLI (commands as data, one dispatcher that parses, validates and renders)
```

Built on Bun (`bun:sqlite`, synchronous, no native or network deps). Two small
pure-JS dependencies: `stopword` filters filler words out of relevance queries,
and `valibot` validates the untrusted input boundaries (the session JSONL and
the digest hook payload). Ranked search comes from SQLite FTS5 indexes over the
messages and the summaries.

## Sources (`src/sources/`)

The source-adapter seam decouples the archive from any one AI tool. Each adapter
owns discovering its session files on disk and normalizing raw lines into the
`Classified` events the indexer stores. Everything downstream is source-agnostic,
and every session row records its `provider` and `model`.

An adapter is two functions and an id (`SourceAdapter` in `adapter.ts`:
`discover` walks the on-disk layout, `classifyLines` normalizes). The indexer
drives everything else: it merges all adapters' files oldest-first, keeps a byte
cursor per file, reads only appended bytes, classifies them through the owning
adapter, and writes normalized rows. An adapter never touches the database.

Discovery roots are arguments, never environment reads. The CLI edge resolves the
projects root once from `claudeProjectsDir()`, and the built adapter list travels
down the command context beside `now`, `cwd` and `resolveGit`, so `runIndex`,
`dryRunIndex` and `doctor` all receive it rather than consulting a registry that
reads `process.env`; a test builds its adapters from its fixture tree and hands
them in. `adapterFor` throws on an unknown provider: files only enter the
pipeline through an adapter's own discover, so an unknown provider is a
programming error, not something to guess around.

`claude-code-jsonl.ts` is the normalization half of the Claude Code adapter and
one of cerebro's untrusted I/O boundaries. The accepted shapes are Valibot
schemas validated with `safeParse`, deliberately tolerant of an evolving log: an
unknown event type classifies to `skip`, a missing or wrongly-typed optional
field defaults to null, an unrecognized content block is dropped, and unknown
keys are ignored. For the message variant only `type`, `uuid` and `message` are
load-bearing; the optional scalars stay `unknown` and are coerced in the
mapping, so a changed field type degrades that field instead of dropping the
whole turn. `flattenContent` renders block arrays as greppable text: prose and
thinking pass through, while tool blocks get a compact tag and a size cap, because
tool plumbing dominates transcript bytes and ages worst and the head of the
payload already carries the searchable identifiers. Errors are exempt, a truncated
stack trace being useless. The tag itself belongs to the contract, so its
helpers live in `adapter.ts`. The flattener emits `toolUseTag` and `skills`
derives its marker from it. `isToolText` is the one SQL predicate for "this text
is flattened tool output", used by `search --prose`, `skills` and the
opening-prompt ranking.

### What a new adapter must guarantee

These map onto the archive invariants in `CLAUDE.md`; breaking one silently
corrupts the archive. `adapter.ts` states them next to the types that carry them,
and `test/sources.test.ts` has a fake adapter driven end to end as a template.

1. **Append-only files.** The scan layer advances a byte cursor per file and
   never re-reads old bytes on an incremental run. A source that rewrites
   earlier bytes in place cannot be indexed this way.
2. **A stable, globally unique message id** (`Classified.uuid`). This is the dedup
   key: re-reads and rebuilds are idempotent only because the same message always
   classifies to the same id. Without native ids, synthesize one that is stable
   across re-reads and collision-free against other sources (prefix it with the
   provider id), never derived from anything that changes on append.
3. **A provider id you never rename** (`SourceAdapter.id`). It is stamped on
   every session row the adapter discovers, and the schema migration's backfill
   only heals a NULL provider, not a stale one, so a rename orphans history
   instead of failing. The registered ids are pinned as literals in
   `test/sources.test.ts`, which turns a later rename into a red test.
4. **Honest attribution** (`SessionFile.sessionId`). Every message in a file is
   attributed to the file's owning session. Subagent transcripts name the parent
   session and use `kind: "subagent"`; a source without subagents never emits
   that kind.
5. **Honest parent links** (`Classified.parentUuid`). Cross-session links are how
   resumes fold into one logical thread. A source without resume semantics
   returns null everywhere and its sessions are all thread roots. Never
   fabricate links.
6. **Tolerant parsing.** The log format will evolve under you, and a parser that
   throws loses whole files. Validate with Valibot the way `claude-code-jsonl.ts`
   does, fold whatever is searchable into `text`, and drop the rest. A dropped
   line is a `skip` that carries the parsed line, and `describeSkipped` names
   its kind and strips the per-line envelope, so `doctor --full` can list what a
   source never indexes. Only doctor calls it, which keeps that work off the
   indexer's path.
7. **Tool blocks in the shared tag format.** A tool call or result folded into
   `text` opens with `[tool_` (`[tool_use:<name>] <json>`, `[tool_result] …`,
   `[tool_result:error] …`), and prose never does. `isToolText` tells tool
   output from the user's words by that prefix alone, so a source with its own
   tool rendering breaks `search --prose`, `skills` and opening prompts.

Titles, `model`, `cwd` and `gitBranch` are optional and wired through when
present; titles use the shared priority scale (user-set 3 > tool-generated 2 >
derived summary 1). `SessionFile.projectDir` is the source's own grouping
directory if it has one; nothing downstream reads it, so a source that groups
differently omits it rather than inventing a value.

Adding one: answer four questions against real logs first and write the answers
into the adapter's header comment (what is the dedup key, how do resumes link if
at all, what is the owning session of each file, are there title events). Then
implement it, register it in `sourceAdapters()` in `registry.ts`, add its id to
the pinned provider list in `test/sources.test.ts`, and index the same fixtures
through both `runIndex` and `dryRunIndex` asserting the counts agree, so dry-run
parity (invariant #2) holds for your source too. What you do not need to touch:
the schema, the indexer, the scan layer, search, threads or digests. If a new
source seems to need a change there, reconsider the adapter design first.

### What stays Claude-specific on purpose

Claude Code is the only registered adapter. Sessions indexed before the seam
existed were backfilled with `provider = 'claude-code'`; their `model` is NULL
until an `index --full` re-harvests it for files still on disk.

- The digest pipeline spawns the `claude` CLI to *write* summaries, behind the
  `Summarizer` seam; a different backend is a new `Summarizer`, not a source
  adapter.
- The hooks ([hooks.md](hooks.md)) are Claude Code's hook system; a source without
  an equivalent trigger relies on the scheduled reconciler
  ([scheduling.md](scheduling.md)). cerebro's own home stays `~/.claude/cerebro`
  regardless of sources.
- The digest prompt's opening sentence names Claude Code, and neutralizing it is
  not free: that sentence is also the marker `scannedOutcome` matches on,
  so rewording it hides digest transcripts on disk from an archive that has not
  flagged them yet (a fresh index) unless the check keeps recognizing the old
  wording too. Adding a second adapter
  is what makes the wording wrong, so do it then.
- `threadOpeningPrompt` ranks user turns by Claude Code transcript markers: a
  slash-command turn (`<command-name>` / `<command-args>`) ranks below plain
  prose and yields its arguments, or the command name without them, and a skill body (`Base directory for this skill:`) or an interrupt marker
  (`[Request interrupted`) is never picked when a real prompt exists. Another
  source's equivalents fall through as ordinary prose until the ranking learns
  them.

## Scan layer (`src/scan.ts`)

Bytes, cursors, mtimes and `index_state`; nothing about sessions. Every read and
write of the cursor table lives here (load, `cursorWriter`, `pruneCursors`,
`countCursors`), and the `Cursor` row shape is declared once.
`runIndex` and `dryRunIndex` both consume this module, which is what makes
invariant #2 structural: there is one splitter (`splitBuffer`), one read plan
(`planFileRead`), and one walk (`walkFiles`) that hands both callers the same
per-file outcome: unchanged, pending (empty or mid-write), not indexable (digest),
or ingest. The walk also returns the tally, so the real run's file counts and the
dry run's are one computation. A file that cannot be read or parsed is reported
and skipped in both, and it keeps its cursor, so the next run tries it again. A
database error ends the run with exit 1 instead: it would usually hit every
remaining file too, and carrying on past an original could attribute its messages
to a resume. The per-file cursor is a byte offset, so reads work on bytes
(invariant #1), and `splitBuffer` only advances past a trailing newline or a final
unterminated line that parses as JSON; an unparseable tail is a mid-write line
left for the next run.

`planFileRead` decides skip/read/truncate per file. A file flagged `is_digest`
(cerebro's own summarization transcript, see the indexer) stays excluded even
when it grows, `--full` included: the content guard only inspects reads starting
at byte 0, so without the flag a digest transcript still being written when first detected would
leak its later lines into the archive on the next incremental run.

`orphanedCursorPaths` is the one owner of the orphan predicate: the indexer's
presence reconciliation prunes through it and `doctor` counts through it, so
the diagnostic can never disagree with what `cerebro index` would prune. It
returns null on an empty scan, because an empty scan almost always means a
transient readdir failure rather than every session being deleted; "unknown"
must stay distinguishable from "no orphans".

## Indexer (`src/indexer.ts`)

`runIndex` walks the scan layer's output inside a per-file transaction: classify
the new lines, insert messages deduped on UUID (invariant #4), then write the
session row. `--full` reads every file from byte 0 regardless of its cursor (dedup
makes it idempotent) and leaves `index_state` in place, so a digest flag holds and
the dry run plans the same reads as the real run. `--rebuild` also re-reads
digest-flagged files and runs the guard on them again, so a narrowed guard (#251
changed it once) can clear a wrong flag; it additionally refreshes the payload of
already-indexed messages in place, the only way a `flattenContent` change reaches old rows, while
never touching `session_id` or deleting anything, so messages whose source file is
gone keep their only copy.

Two session-row writers exist on purpose (invariant #7):

- `upsertSession` treats the top-level file as the authority for its session:
  the incoming value wins each `COALESCE`, and the title is guarded by the
  stored `title_priority` so an incremental run that only sees a later,
  lower-priority title event (e.g. a `summary`) can never clobber a
  `custom-title` indexed earlier. The location is the exception: path, repo and
  branch come from the session's first message, matching
  `project_dir`. Only a read from byte 0 (first index, `--full`, `--rebuild`) sees
  that message, so only it overwrites them; a later chunk that starts after a `cd`
  or a move into another checkout places only a session with no location yet. The
  git columns follow the chosen cwd, so a rebuild that moves a row back does not
  keep the other repo's git info.
- `touchParentSession` is for subagent files: the existing row wins each
  `COALESCE` so a subagent never clobbers the parent's identity fields, the
  fields a subagent cannot know are passed NULL, and `title_priority` is frozen.

Merging them behind a `prefer` flag is a decided non-goal: it hides the one
thing that differs, and a wrong merge silently mis-attributes sessions.

`reconcilePresence` reconciles the archive against disk and is the only writer of
`body_available`: sessions whose source file is gone are flagged
body-unavailable, and cursors for vanished files are pruned. A NULL
`source_file` is a subagent-only parent stub whose top-level transcript was never
seen; nothing was deleted, so it stays available, and `sessions` and `stats` both
read the column as is. Unlike sessions and messages, where the
row *is* the archive, a cursor into an unreadable file carries no information,
and Claude Code deletes session files on its own schedule, so without pruning the
one working table grows forever. A pruned file that reappears is re-read from
byte 0 and UUID dedup makes that a no-op.

The `not-indexable` outcome keeps cerebro's own headless `claude -p` summarization runs
out of the archive: older runs' transcripts open with the digest prompt as the
first user message, a persisted current run would open with `wrapTranscript`
output, and indexing either would feed prompt boilerplate back into search. New
digest runs pass `--no-session-persistence` and write no transcript at all; the
guard covers transcripts already on disk. Detection only runs on reads starting at
byte 0, and a detected file is flagged `is_digest` so it is never read again. A
`pending` file (no complete line yet) still gets its cursor saved, so a
touched-but-unchanged file settles to "unchanged", but no session row.

`relinkThreads` only runs when at least one file was read: a run that read no
file inserted no message, so no new cross-session parent link can exist. This
keeps a no-op index O(files discovered) instead of O(archive), which is what
keeps the synchronous `/clear` hook cheap. The accepted consequence: a run that
crashed or hit a database error after ingest but before the relink leaves stale links that a later no-op
run does not repair; `cerebro index --full` always relinks. The gate is on files
read, not the message delta, because a file can contribute only title events.

`dryRunIndex` reports what a run would do through the same scan and skip logic,
writing nothing. `candidateMessages` is counted before UUID dedup: in incremental
mode new bytes are genuinely new so it equals net-new, while a `--full` dry run
reports the whole archive.

## Database (`src/db.ts`)

`openDb` stamps `SCHEMA_VERSION` into `PRAGMA user_version` and skips all DDL
when the stamp matches and the threads view has the expected shape, so the
hot-path open does no schema work. DDL, migrations and the stamp commit as one
`BEGIN IMMEDIATE` transaction: two binaries built for different schema versions
racing the first open after an upgrade could otherwise interleave a
current-looking stamp over the other build's view, which the version gate would
trust forever. The view-shape re-check heals databases an old unwrapped binary
already wedged, and the check-then-ALTER migrations need the same write lock to
keep the loser from throwing on the winner's column.

A stamp newer than the build is left alone: no DDL, no migration, no re-stamp.
Migrations are additive, so an older build (the frozen hook binary after a source
upgrade) works against the newer schema, while migrating would stamp the archive
down and swap in its old threads view, and the two builds would keep flipping it.
`doctor` reports the mismatch.

Connection pragmas (busy_timeout, foreign_keys, WAL) run on every open, outside
the version gate: cerebro is opened concurrently by short-lived processes against
one WAL file, and the 5s busy_timeout rides out checkpoint and WAL-recovery
windows that would otherwise fail instantly with SQLITE_BUSY.

`messages.line_no` is legacy, always NULL, and kept on purpose: the deployed hook
binary is a frozen snapshot whose INSERT names the column, so dropping it would
make every automated index run fail silently until the next deploy.

The FTS tables are contentless-delta (`content=` tables) kept in sync by
insert/delete/update triggers; the update triggers exist because `--rebuild`
updates message text in place and re-summarizing upserts summaries.

## Threads (`src/thread.ts`)

The thread module owns what a thread is, end to end: identity and membership, the
`threads` rollup view (DDL and row shape), the listings that read it, and
`relinkThreads`. A logical thread is a root session plus its resumes and folded
subagent transcripts, all sharing one `root_session_id`. Both session upserts in
the indexer seed that column with the session's own id, and `relinkThreads`
rewrites it to the true root, so it is never NULL and readers use it without a
fallback. The db module consumes the view DDL as an opaque fragment, so
adding a rollup column is a one-file change here plus a `SCHEMA_VERSION` bump.

- **Membership is expressed once** (`THREAD_MEMBERSHIP`): every reader that
  scopes to a thread's sessions composes the same fragment, so the rule cannot
  drift between queries.
- **The view is root-preferring**: a rollup column takes the root session's value
  and falls back to MAX over the resumes only when the root's is NULL. The
  aggregate runs over unfiltered rows; callers that scope by project filter the
  view's *output*, because filtering raw sessions before the GROUP BY would drop
  resume rows whose project_path is NULL or differs.
- **The view's columns are declared once** (`THREADS_VIEW_COLUMN_EXPRS`) and
  drive both the CREATE VIEW and the shape check `openDb` runs, so the two
  cannot drift. The view DDL drops and recreates it, but only runs when the
  version gate opens (see the db section). The shape check catches a changed
  column list; any other change to the view, a new `HAVING` for instance, needs
  a `SCHEMA_VERSION` bump.
- **`HAVING SUM(msg_count) > 0`** is what makes "a thread" mean the same thing to
  every reader: a session opened and closed right away still gets a sessions row
  with zero messages, and excluding it in the view rather than per listing keeps
  `countThreads`, `topProjects` and the listings agreeing. Nothing is deleted;
  `show` on such a session still resolves.
- **`threadScope` is the one project and branch filter.** The thread listing and
  the search hit filters both build it, passing their own root-id and
  project-path expressions, so `--project` and `--branch` select the same threads
  in `search` and `sessions`. The branch half is any-session, not
  root-preferring: branch work often starts in a resume of a thread whose root sat
  on master, so a thread touches a branch when any of its sessions was recorded
  on it.
- **`threadLastTs` reads the view's `last_ts`.** It is the coverage point a
  summary stores, and the stale check compares it against the view's `last_ts`,
  so re-aggregating `sessions` separately would let the two drift.
- **`attachThreadIdentity`** is the step every ranked-hit path runs after dedup:
  hydrate the rollup once for the whole batch and pair each hit with its thread's
  identity row, leaving the caller to map that into its own result shape. It reads
  that identity from the rollup, not the root's own sessions row: for a thread with
  resumes the root's row carries the first session's `last_ts` and often no title,
  which made `relevant` and `digest search` disagree with `sessions` and `recent`
  on the same thread. There is one policy, the rollup row or an all-null display,
  and a root with no rollup row keeps its hit, which is what lets a summary survive
  its sessions rows being deleted.
  `threadIdentity` is the single construction site for the shape, id included. `id`
  means the thread on every hit shape and every listing row; the message's own
  rowid is `message_id`.
- **`messageOrdinal`** computes a message's 1-based position with ROW_NUMBER over
  the exact ORDER BY that `rootMessages` sorts with, owned next to it so
  search's `#N` ordinals and `show`'s numbering share one definition.
- **`rootOf` runs once, at the command edge.** `resolveThread` in
  `src/commands/helpers.ts` turns a typed id or prefix into its thread root, and
  everything below (`rootMessages`, `getSummary`, `runDigest`) takes that root. A
  resume id therefore prints as the root in `show`, `digest show` and `digest run`,
  the same id `sessions` lists.
- **`relinkThreads`** builds thread identity across resumes: a resume's first
  main-chain message has a `parentUuid` owned by an earlier session, and chaining
  those parents up gives each thread's root. Sidechain rows are excluded (the
  resume link lives on the first main-chain turn). Ordering is by id, not ts: for
  a session's main-chain messages, insertion order equals file order equals
  conversational order on every path, so the lowest id is the true first turn even
  with missing or unordered timestamps. The walk guards against cycles. The first
  turns come from `MIN(id)` per session over `idx_messages_session_chain`
  (`session_id, is_sidechain`), and only rows whose link moved are written. Cost is
  still linear in archive size, which is why `runIndex` gates it on having read a
  file.
- **`settleThreads`** is what `runIndex` calls after ingest: `relinkThreads`, then
  `reattachSummaries`, then `settleRepoKeys`, in one transaction, so the indexer
  needs no import from the digest layer. Repo keys depend on neither of the other
  steps; `reattachSummaries` has to follow the relink: a moved root leaves
  its summary keyed on a session that is no longer a root, so the summary moves to
  the current root (stale, since it never covered the session that took over) or
  is dropped when that root already has a newer one, and digest failures recorded
  under a former root are cleared.

## FTS layer (`src/fts.ts`)

`RankedHit` is the one declared shape both relevance tiers rank against: thread
id, snippet, bm25 score, and the rollup columns the ranking reads
(`last_ts`, `repo_key`). `rankedMessageHitsPerThread` (and `rankedMessageHits`, for
`search --all`) produces the message-FTS one and `rankedSummaryHits` the
summary-FTS one. All take the non-score columns from `rankedHitColumns` and
select the score themselves, since the snippet query must not compute it. The
queries stay separate because the two FTS tables differ, but the hit shape is
declared once.

`search` and `relevantThreads` used to carry their own copy of the
FTS-join-sessions-join-rollup query and their own spelling of "best hit per
thread", and the two repeatedly disagreed about the same thread. The join and
the hit filters live here once, and so does "best hit per thread":
`rankedMessageHitsPerThread` serves both. `relevant` can rank on bm25 there
because its decay and boost read only thread-level columns, so they scale every
hit in a thread alike and never change which one is the thread's best.

- `escapeLike` (in `src/like.ts`) escapes user-supplied LIKE fragments; every
  LIKE built from user input pairs it with an explicit `ESCAPE '\'`.
- `HitFilters` is what a caller narrows a hit by: named filters (`project`,
  `branch`, `since`, `role`, `prose`), turned into SQL here, with the project and
  branch halves taken from the thread module's `threadScope`. `search` used to
  hand in raw predicate strings, which made the table aliases part of the query's
  interface without being declared anywhere, so renaming one broke search at
  runtime only. The aliases are private to this module now.
- `toMatchQuery` turns prose into an OR-of-tokens FTS5 query: implicit AND would
  require every word to co-occur and return nothing for a conversational prompt,
  and Swedish/English stopwords are dropped via the `stopword` package so filler
  words do not match unrelated threads.
- `rankedMessageHits` attaches the thread rollup via LEFT JOIN (root-preferring
  `last_ts`/`repo_key`, so a resume with no key of its own still ranks with the
  thread's repo), plus the matched message's own git branch, which `search` shows instead
  of the thread's.
- The module owns the FTS error contract. `withSanitizedFallback` catches only
  FTS5's parse errors and retries once with every token quoted; any other error
  (a missing or corrupt index, `SQLITE_BUSY`) propagates, so a broken archive
  fails the command instead of reading as "no results". `relevant` and `digest
  search` need no fallback at all: `toMatchQuery` quotes every token, so their
  MATCH is always valid syntax.
- `rankedMessageHitsPerThread` is the best hit per thread in one ranking
  query: a `MATERIALIZED` CTE computes `bm25()` per match (it cannot be called
  inside a window function), `ROW_NUMBER() OVER (PARTITION BY root ...)` keeps the
  best row per thread, and a second query computes snippets for the kept rows
  only. That query carries the ranking query's scores instead of calling
  `bm25()`: with a `rowid IN (...)` constraint FTS5 runs the MATCH once per id,
  and `bm25()` recomputes its statistics on each.

## Search (`src/search.ts`)

`search` owns the command's result shape and no SQL at all: it names
`HitFilters` and the FTS module builds the query.

User queries pass to MATCH verbatim so power users can use FTS5 operators; on a
syntax error the query is retried once through `withSanitizedFallback`, every
token quoted. Results are deduplicated to the best hit per thread by default; `--all`
disables that.

Filter semantics worth knowing:

- `--project` is thread-level: it reads the root's representative project_path
  from the rollup rather than the matched message's own session row. Filtering
  on the session would silently drop every hit in a resume whose lines carry no
  cwd or a differing one (a subdirectory, a worktree, a moved repo). The rollup
  value is the same one `sessions --project` matches on, through the same
  `threadScope`, so the two commands agree by construction.
- `--since` is per message, deliberately: it is a property of the turn, not the
  thread.
- `--prose` is a prefix heuristic, not a parser: a tool-only message always
  starts with `[tool_` (`isToolText`). A message that opens with prose and calls
  a tool further down is kept on purpose.

Title, project, provider and model on a hit are the thread's, attached by
`attachThreadIdentity` in one query over the kept hits; `ts` and `git_branch` stay
the matched message's own. The ordinal is computed once per kept hit rather than
in the hit query, where it would run a thread-wide COUNT for every matched row the
sorter sees.

## Repo identity (`src/repo.ts`)

"Which repo is this thread in" has one owner. `repoKey` derives a session's key
at index time from its git info: the origin remote, else the main worktree root
(the parent of `git rev-parse --git-common-dir`, which every worktree shares),
else the cwd. `recent` filters the threads view on `repo_key = ?` and the
`relevant` boost compares the same column in both tiers, each with the key of
its own cwd from the same function. The `recent` header names the repo from the
key (`repoName`), so a listing that spans worktrees is named after the repo
rather than the worktree it was run in.

The remote outranks the path because it is what survives: most worktrees are
deleted soon after their sessions, and a deleted worktree's main root can never
be resolved again, while its remote is already stored on the row.

A session whose directory is gone at index time gets no key from git, so a
re-index or `--rebuild` keeps the key it already has, like the rest of its stored
git info, instead of falling back to the cwd.

`settleRepoKeys` runs after every index run that read a file and on migration.
First it fills rows that have no key from their stored columns: a pre-v9
archive, rows an older hook binary wrote, a session indexed after its directory
was deleted. Then the newest remote recorded at a `git_root` claims every row at
that root and every row keyed on it. So a thread recorded before the remote was
added (in a worktree too) keeps matching its repo, and so does a session from a
deleted worktree whose siblings recorded the remote. The fill cannot recover the
main root, so a pre-v9 row from a worktree of a repo without a remote keys on
the worktree's own path until `index --rebuild` re-resolves it, as long as the
worktree still exists.

`git_root` and `git_remote` stay on `sessions` and in the threads view: the
settle step reads `git_root`, and older builds still read both against a newer
archive.

## Relevance (`src/relevance.ts`)

`relevant` answers "what past work relates to this prompt", which is a ranking
question rather than a lookup. Two FTS tiers, ranked within each tier because
bm25 scores are not comparable across the two indexes:

1. **Curated summaries first**: dense and topical, so a match there beats
   raw-transcript bm25.
2. **Raw transcripts** top up threads with no summary yet, so the command keeps
   working during backfill and for un-summarized recent sessions.

Within each tier the bm25 score is recency-decayed (`decayedRank`): half-life 90
days, unknown age treated as a year. bm25 is negative (lower = better), so
multiplying by a decay factor in (0,1] shrinks an old hit's magnitude toward 0.
`search` and `digest search` stay pure bm25: an explicit search should be
deterministic text relevance, while the recall surface should favor fresh work.

The same-repo boost (`repoBoost`, 1.5x) prefers threads in the repo the prompt
was typed in: a hit whose `repo_key` equals the key of `--cwd` (see Repo
identity). A NULL key never matches, so threads with no key do not boost each
other.
1.5x is worth roughly two months of recency at the 90-day half-life. It is a boost, never a filter, so
a much stronger cross-repo match stays reachable. The boost needs an explicit
`--cwd`: `relevant` does not adopt the invoking directory, so a manual call ranks
the same wherever it is typed.

The raw tier takes the best hit of each of the top
`max(80, 20 x limit)` threads by bm25, then sorts them by decayed-and-boosted
rank. Counting threads rather than rows means one chatty thread cannot crowd the
others out of the window (#141), and the window is wide enough for the decay and
the boost to lift a thread past several with a better bm25.

## Digest (`src/digest/`)

The curated-summary layer: one LLM-written summary per thread, stored in the same
database. cerebro owns the prompt, the size tiering and the storage guard, and
never summarizes on its own initiative; the hooks decide when.

- **`prompt.ts`** owns the summarization contract: the prompt, its version (bump
  it to invalidate existing summaries; `staleThreads` then re-surfaces them), the
  size-to-model tiering and the transcript rendering. cerebro has no tokenizer,
  so transcripts are sized in bytes at a conservative 2 bytes/token (the 5.x
  tokenizer measured 2.1-2.4); the budget reserves 100k tokens for the tools and
  CLAUDE.md files `claude -p` adds (~40k tokens measured) plus the response.
  `buildDigestInput` renders a thread verbatim below budget; above it
  every message is kept but each body is capped to the fair share found by a
  binary-search water-fill, so short steering messages stay whole while the
  longest essays are trimmed first. Headers are never trimmed, so when they alone
  would take more than half the budget (tens of thousands of messages) the oldest
  messages are dropped whole and counted in a leading line; the tail is what a
  summary of a long session most needs. The numbers and env overrides are in
  [digest-model-tiering.md](digest-model-tiering.md).
- **`stale.ts`** owns the staleness predicate (never summarized, summarized by an
  older prompt version, a summary with no coverage point because it was moved onto
  a new root, or new activity since), defined once for the listing, the count and
  the coverage reading so they cannot drift. The query also returns each row's
  `reason`, one per predicate branch, and its drain `hold`: `settling` for a
  thread active within the last 30 minutes (it is probably still being worked in,
  and a summary now would be stale again within minutes while the older backlog
  waits) or `backing-off` for one whose recent attempts failed. A drain takes only
  rows with no hold; `digest stale` lists them all with the hold marked, and
  `digest run` ignores both.
- **`store.ts`** owns summary storage. `rejectSummaryReason`
  is the storage guard: a past incident stored a "Prompt is too long" error as a
  summary through a pipeline that skipped the exit-code gate, so the storage
  contract itself refuses error-shaped or fragment-length text. `writeSummary`
  stamps `source_last_ts` as read just before the transcript, not when the model
  returned: a call takes minutes, and messages indexed in between must stay stale
  rather than be marked covered by a summary that never saw them. Reading it after
  the transcript would reopen the same gap for an index commit between the reads.
  The summaries_fts query is `rankedSummaryHits` in the FTS layer, shared by
  `relevant`'s summary tier and `digest search` (`searchSummaries` in
  `src/search.ts`). `digest_failures` records a thread's failed
  attempts: a deterministic failure (a rejected output, an overflow) used to be
  retried by every drain, costing tokens and a slot each time. The wait starts at
  the reconciler's 6-hour cadence and doubles per attempt up to a week; a stored
  summary clears it. A fatal result is the runner's problem, not the thread's, so
  it records nothing. When a relink moves a root, the summary follows it (see
  `settleThreads` in the thread module).
- **`config.ts`** resolves the digest environment into one `DigestConfig` at the
  CLI edge, so nothing in the pipeline reads `process.env` and a test supplies the
  tiering, timeout and binary path directly. It does not move onto the command
  context next to `now`, `cwd` and `resolveGit`: those three are ambient to every
  command, while a digest config would teach the shared context about one command
  group, and the next such need would add another field.
- **`run.ts`** is the summarize pipeline (render, tier, call, guard, store) and
  the one place cerebro spawns a model, behind the `Summarizer` seam
  (`createClaudeSummarizer` builds one that spawns the CLI with the configured
  binary and timeout; tests pass a fake). The pipeline used to live twice in
  bash, untestable and drifting. The spawn passes `--no-session-persistence` so
  the one-shot run is not recorded as a session the indexer would have to skip,
  and enforces a generous timeout so a wedged call cannot hang a drain forever (a
  timeout is an ordinary failure; the thread stays stale and is retried). A
  `fatal` result, meaning the binary cannot be run at all, aborts a drain since
  every remaining thread would fail the same way; any other per-thread failure is
  counted and the drain continues. An empty rendered transcript is never
  summarized: the prompt would answer with the no-content form and storing it
  would permanently mark the thread fresh.

`signature.ts` holds the prompt's opening sentence and the transcript wrapper in
a leaf module (no imports), so the indexer's `isDigestInput` recognizes cerebro's
own summarization transcripts from the same strings the digest sends, without
pulling in the digest layer. The directory has no barrel: every consumer imports
the module it uses, and the one re-export file that existed was the only reason
the signature had to sit outside the directory it belongs to.

## Skills (`src/skills.ts`)

Counts how often each named command was invoked, out of the archive. It lives in
cerebro because the markers do: a skill call is text inside a turn, one of the two
forms is cerebro's own flattener rendering, and an outside consumer counting those
strings would silently report every skill as unused the day the flattener changes.
"Named command", not "skill", is the honest unit: the slash marker is Claude
Code's expansion of any `/name`, built-ins included, and filtering them would be a
denylist to maintain.

The counting rules deal with quoting: a marker only counts when it opens a line
(a real slash expansion always does; mid-line occurrences are cerebro's own
listings quoted back through a tool_result), the role decides which marker can
appear at all, user turns opening with a flattened tool tag are machine output,
and names are bounded by a shape regex so an unclosed tag cannot turn an
arbitrary slice of transcript into a "name". The model-side payload is matched
with a regex rather than JSON.parse because the tool-text cap truncates long
argument lists mid-JSON, dropping exactly the calls that carry arguments.

## Doctor (`src/doctor.ts`)

A read-only health report: doctor never repairs, prunes, optimizes or deploys; it
reports and names the command that fixes each thing. A diagnostic that mutates is
not trustworthy on an archive that is the only copy of deleted sessions. Only
"fail" (corruption, a schema this build cannot speak) sets exit 1, so doctor works
as a cron guard without going red on warnings; "unknown" is what a check degrades
to when its input is unreadable, each check independently. `quick_check` is the
default integrity form because `integrity_check` walks every page and is slow on a
large archive. The search indexes (`src/fts-index.ts` owns their DDL, check and
rebuild) are compared with the tables they cover, and damage there points at
`maintain` rather than a backup as long as the file itself is sound, since an
index is derived data. `--full` also reads every transcript through its adapter and
lists the line kinds the indexer skips, with a count and a sample from each
kind's longest text. That is how a new user-relevant event gets noticed: #223
was 431 queued prompts dropped for months. It runs on demand rather than as a
tally kept by the indexer, because a full scan costs a few seconds, needs no
schema, cannot double-count across `--full` and `--rebuild`, and covers files
read before the feature existed. The listing never touches the exit code. The
deployed-drift check spawns the deployed binary's `version` and
compares build stamps, which is why `version` must answer without opening the
archive.

The two checks that probe the machine rather than the archive (that binary and
`settings.json`) take their paths as arguments, resolved at the CLI edge from
`deployedBinaryPath()` and `settingsPath()`. Doctor stays read-only by
construction and stops deciding on its own where to look, so a test points them
at a fixture instead of steering `CLAUDE_CONFIG_DIR` and restoring it.

Both build on `claudeConfigDir()` in `src/paths.ts`, the one expression for
"where Claude Code keeps its config". `bun run deploy` and the two hook scripts
build the same `${CLAUDE_CONFIG_DIR:-$HOME/.claude}` path in bash, and the
failure when one drifts is silent: deploy installs the binary where the hooks and
doctor do not look. `test/paths.test.ts` runs all three bash copies under `bash
-c` and compares them to this one, so drift is a red test rather than a
convention nobody can check. `CEREBRO_CLAUDE_DIR` answers the different question
of where transcripts are read from, and the default archive path follows it.

## CLI (`src/cli.ts`, `src/commands/`)

A command declares the flags it accepts as data (`commands/args.ts`) and returns
a `CommandOutput`; it never prints, never chooses between JSON and a listing, and
cannot read a flag it did not declare. The same goes for its one operand
(`<query>`, `<session-id>`): the dispatcher rejects a missing or extra one, so
`cerebro sessions my-app` fails instead of listing every project. `runCli` owns parsing, rejecting undeclared
flags (`cerebro sessions --keep 3` used to parse fine and silently ignore
`--keep`), coercion, the database lifetime, the ambient clock/cwd/git resolver,
and rendering. `defineCommand` and `defineDbLessCommand` in `commands/command.ts`
are the two builders, and `test/cli.test.ts` pins the per-command option tables.

- The dispatch table is a Map so a command name colliding with an
  `Object.prototype` key can never resolve to an inherited function.
- `buildParserOptions` builds the whole option vocabulary as one table because
  `parseArgs` needs it before the command is known; a name declared with two
  different kinds throws at startup naming both sides, because resolving it
  silently would break the losing command for every user.
- `progress` emits before the command returns, for the long-running commands whose
  only witness is a log file someone tails (`digest drain` makes up to N model
  calls over minutes); buffering would make a hung call look like a slow one.
  `warn` emits the same way but to stderr, so a scripted run can tell a warning
  (an unreadable session file during `index`) from the result.
- `version` is db-less on purpose: doctor's drift check spawns the deployed
  binary's `version`, and that answer must not depend on whether its archive is
  readable.
- The ambient values a command reads (`now`, `cwd`, `resolveGit`) come from the
  dispatcher, one per run, and are injectable. `resolveGit` is the `GitResolver`
  seam: `index` hands it to `runIndex`, `recent` and `relevant` derive their repo
  key from what it returns, and a test drives the whole command with a known repo state instead
  of depending on which directories on the machine happen to be git repos.

Renderers live with their commands; `render.ts` keeps only the shared vocabulary
(id/time/path/size shorthands). CLI output is consumed by hooks and agents, so
exact bytes are load-bearing: spacing, widths, truncation lengths and labels are
pinned by tests. Timestamps are stored verbatim UTC and displayed in wall-clock
time (default zone Europe/Stockholm, `CEREBRO_TZ` overrides); the sv-SE locale is
what produces the `YYYY-MM-DD HH:mm` shape the tests pin, so it stays fixed while
the zone moves. `src/tz.ts` owns the zone, because `--since` resolves a date to
midnight in it: a date copied from a listing then means the day the listing
showed. The option resolves to a UTC instant, so every query keeps comparing ISO
strings.

## Backup and build stamp

`backup.ts` uses `VACUUM INTO` because it snapshots consistently even against a
concurrently-writing WAL database; pruning (`--keep`) only ever touches the
default directory and the default name pattern, so a custom `--to` target is
never deleted. The runbook is in [operations.md](operations.md).

The automated paths run a compiled binary, not the source, so a code change does
not reach them until `bun run deploy`; without a stamp that drift is invisible.
The three identifiers in `build-stamp.ts` are substituted by `bun build --define`
and deliberately do not exist in a source run (`typeof` on an undeclared
identifier is legal), so `bun run src/cli.ts` reports itself as unbuilt rather
than claiming a commit it does not have.
