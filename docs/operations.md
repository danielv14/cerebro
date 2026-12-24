# Operations

Keeping the archive healthy: backups, restore, housekeeping and the health
report. See [hooks.md](hooks.md) and [scheduling.md](scheduling.md) for the
automation that keeps the archive current, and
[architecture.md](architecture.md) for why `doctor` reports rather than repairs.

## Where the archive lives

`~/.claude/cerebro/archive.sqlite` by default, or
`$CLAUDE_CONFIG_DIR/cerebro/archive.sqlite` when that variable is set: the
archive follows the same directory as the deployed binary, the hook scripts and
their logs, so the whole installation moves as one. `$CEREBRO_DB` overrides the
file outright and wins over both.

Setting `$CLAUDE_CONFIG_DIR` after you already have an archive therefore points
cerebro at a new empty database rather than migrating the old one, and no
warning is printed. For sessions whose source files Claude Code has deleted the
old file is the only copy, so move it yourself:

```sh
mkdir -p "$CLAUDE_CONFIG_DIR/cerebro"
mv ~/.claude/cerebro/archive.sqlite "$CLAUDE_CONFIG_DIR/cerebro/archive.sqlite"
cerebro doctor
```

## Backups

For sessions whose source files Claude Code has already deleted, the archive is
the only copy, so back it up. `cerebro backup` snapshots the database into a
single compact file at `<db-dir>/backups/archive-<timestamp>.sqlite`. It uses
`VACUUM INTO`, which is safe to run while another process writes to the
database. `--to <path>` picks an explicit target, and `--keep N` deletes the
oldest default-named backups beyond N.

A natural place to hang it is the scheduled digest batch, e.g. append
`~/.claude/cerebro/cerebro backup --keep 8` to `digest-stale-batch.sh`'s
schedule or run it from the same launchd/cron entry.

To restore one, stop whatever writes to the archive first (disable the hook or
the launchd agent), then:

```sh
cp ~/.claude/cerebro/backups/archive-<timestamp>.sqlite ~/.claude/cerebro/archive.sqlite
rm -f ~/.claude/cerebro/archive.sqlite-wal ~/.claude/cerebro/archive.sqlite-shm
cerebro index      # catch up on everything written since the snapshot
cerebro doctor     # confirm integrity and schema before re-enabling the hook
```

Deleting the stale `-wal` / `-shm` files matters: they are SQLite working files
that belong to the replaced database, and SQLite would otherwise try to replay
them onto the snapshot.

## Housekeeping

`cerebro maintain` compacts the search indexes, refreshes SQLite's internal
statistics, and trims the working files. It first checks each search index
against the text it covers and rebuilds one that is damaged. The indexes are
derived from the archive, so a rebuild keeps every message and covers sessions
whose source files are gone, which `index --rebuild` cannot reach. A backup is
only needed when `doctor` says so: when the database file itself is damaged,
SQLite cannot rebuild an index in it. The check and a rebuild hold the write
lock, so on a very large archive an `index` running at the same moment can
fail with "database is locked"; the next run picks up what it missed. The
scheduled digest batch runs it automatically at the end of each run, so you
rarely need it by hand.

## Health checks

`cerebro doctor` is one read-only report over everything that can quietly go
wrong. It checks database and search-index integrity, the schema version,
leftover index state, sessions with no messages, oversized working files,
summary coverage and staleness, whether the deployed binary is out of date with
the repo, and whether the hook is wired in `settings.json` at all. It never
repairs anything; each finding names the command that does.

```sh
cerebro doctor            # quick integrity check, the everyday form
cerebro doctor --full     # the thorough integrity check, plus the line kinds the indexer skips
cerebro doctor --json     # the same checks as structured rows
```

`--full` also reads every transcript and lists what the indexer skipped, grouped
by line kind with a count and a sample of each kind's longest text. The list is
a full inventory, bookkeeping included, so read it for a kind that recurs often
with long text a person typed: that one may deserve indexing. Samples are taken
verbatim from transcripts, so they can show anything a session saw, secrets
included. The list never affects the exit code.

```
Skipped by the indexer
    40883  attachment:total_tokens_reminder             <system-reminder> <total_tokens>15000000 tokens left</total_tokens> </system-rem…
      290  attachment:queued_command:task-notification  <system-reminder> [SYSTEM NOTIFICATION - NOT USER INPUT] This is an automated ba…
      175  system:away_summary                          Second opinion on the layout refactor: the grid solution with named tracks is …
```

The exit code is 1 only on a hard failure (corruption, or a database schema this
build does not understand), so it works as a cron or CI guard without going red
on a warning like a summary backlog.

`cerebro version` prints the build identity on its own, which is what makes the
out-of-date check possible: a binary built from source reports itself as unbuilt
rather than claiming a commit it does not have. The deployed binary is a frozen
snapshot, so a code change does not reach the hook or the scheduled job until
`bun run deploy` (see [hooks.md](hooks.md)).
