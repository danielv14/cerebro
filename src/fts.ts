import type { Database } from "bun:sqlite";
import { eng, removeStopwords, swe } from "stopword";
import { isToolText } from "./sources/adapter.ts";
import { type ThreadScope, threadScope } from "./thread.ts";

// A quoted FTS5 string is always valid syntax, whatever the token holds.
export const quoteFtsToken = (token: string): string => `"${token.replace(/"/g, '""')}"`;

// OR-of-tokens rather than FTS5's implicit AND, which returns nothing for prose.
export const toMatchQuery = (text: string): string | null => {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const meaningful = removeStopwords(tokens, [...swe, ...eng]);
  const unique = [...new Set(meaningful)].slice(0, 40);
  if (unique.length === 0) return null;
  return unique.map(quoteFtsToken).join(" OR ");
};

// "no such column" is also what a schema mismatch raises; that one fails again on
// the retry and propagates.
// A bare "fts5" prefix is too wide: index corruption is reported under it too.
const FTS_SYNTAX_ERRORS = [
  "fts5: syntax error",
  "fts5: parser stack overflow",
  "fts5 expression tree is too large",
  "expected integer",
  "no such column",
  "unterminated string",
  "unknown special query",
];

const isFtsSyntaxError = (error: unknown): boolean =>
  error instanceof Error && FTS_SYNTAX_ERRORS.some((prefix) => error.message.startsWith(prefix));

export const withSanitizedFallback = <T>(query: string, run: (match: string) => T[]): T[] => {
  try {
    return run(query);
  } catch (error) {
    if (!isFtsSyntaxError(error)) throw error;
    const sanitized = query.split(/\s+/).filter(Boolean).map(quoteFtsToken).join(" ");
    if (!sanitized) return [];
    return run(sanitized);
  }
};

export interface RankedHit {
  // The thread, never the row the hit came from.
  id: string;
  snippet: string;
  // bm25; lower = more relevant.
  score: number;
  last_ts: string | null;
  repo_key: string | null;
}

export interface RankedMessageHit extends RankedHit {
  message_id: number;
  session_id: string;
  ts: string | null;
  role: string;
  session_git_branch: string | null;
}

export interface HitFilters extends ThreadScope {
  since?: string;
  role?: string;
  prose?: boolean;
}

const hitPredicates = (filters: HitFilters): { where: string; params: (string | number)[] } => {
  const out: { sql: string; params: (string | number)[] }[] = threadScope(filters, {
    root: "s.root_session_id",
    projectPath: "t.project_path",
  });
  if (filters.since) out.push({ sql: "m.ts >= ?", params: [filters.since] });
  if (filters.role) out.push({ sql: "m.role = ?", params: [filters.role] });
  if (filters.prose) {
    // A message that opens with prose and then calls a tool further down is kept
    // on purpose.
    out.push({ sql: `NOT ${isToolText("m.text")}`, params: [] });
  }
  return {
    where: out.map((filter) => `AND ${filter.sql}`).join(" "),
    params: out.flatMap((filter) => filter.params),
  };
};

export interface RankedHitWindow {
  limit: number;
  snippetTokens: number;
  filters?: HitFilters;
}

const messageHitJoins = `
    FROM messages_fts
    JOIN messages m ON m.id = messages_fts.rowid
    JOIN sessions s ON s.session_id = m.session_id
    LEFT JOIN threads t ON t.id = s.root_session_id`;

// Every RankedHit column but the score, which each ranking query selects itself
// (the snippet query must not call bm25(), see rankedMessageHitsPerThread).
// Callers alias the table holding root_session_id `s` and the threads rollup `t`,
// and bind the snippet length first.
const rankedHitColumns = (table: string): string =>
  `s.root_session_id AS id,
    snippet(${table}, 0, '[', ']', ' … ', ?) AS snippet,
    t.last_ts, t.repo_key`;

const messageHitColumns = `
    m.id AS message_id, m.session_id, m.ts, m.role,
    s.git_branch AS session_git_branch,
    ${rankedHitColumns("messages_fts")}`;

export const rankedMessageHits = (
  db: Database,
  match: string,
  window: RankedHitWindow,
): RankedMessageHit[] => {
  const filters = hitPredicates(window.filters ?? {});
  const sql = `
    SELECT ${messageHitColumns}, bm25(messages_fts) AS score
    ${messageHitJoins}
    WHERE messages_fts MATCH ?
    ${filters.where}
    ORDER BY score
    LIMIT ?`;
  return db
    .query(sql)
    .all(window.snippetTokens, match, ...filters.params, window.limit) as RankedMessageHit[];
};

// bm25() cannot be called inside a window function, so the CTE materializes it
// first. Snippets are computed for the kept rows only, in a second query.
export const rankedMessageHitsPerThread = (
  db: Database,
  match: string,
  window: RankedHitWindow,
): RankedMessageHit[] => {
  const filters = hitPredicates(window.filters ?? {});
  const best = db
    .query(`
    WITH matched AS MATERIALIZED (
      SELECT m.id AS message_id, s.root_session_id AS id, bm25(messages_fts) AS score
      ${messageHitJoins}
      WHERE messages_fts MATCH ?
      ${filters.where}
    ),
    ranked AS (
      SELECT message_id, score,
             ROW_NUMBER() OVER (PARTITION BY id ORDER BY score, message_id) AS rn
      FROM matched
    )
    SELECT message_id, score FROM ranked
    WHERE rn = 1
    ORDER BY score, message_id
    LIMIT ?`)
    .all(match, ...filters.params, window.limit) as { message_id: number; score: number }[];
  if (best.length === 0) return [];

  const ids = best.map((row) => row.message_id);
  // No bm25() here: under rowid IN, FTS5 re-runs the MATCH's statistics once per
  // id, so the scores come from the ranking query instead.
  const hits = db
    .query(`
    SELECT ${messageHitColumns}
    ${messageHitJoins}
    WHERE messages_fts MATCH ?
    AND messages_fts.rowid IN (${ids.map(() => "?").join(", ")})`)
    .all(window.snippetTokens, match, ...ids) as Omit<RankedMessageHit, "score">[];
  const byId = new Map(hits.map((hit) => [hit.message_id, hit]));
  // An index --rebuild between the two queries can change a kept row so it no
  // longer matches.
  return best.flatMap(({ message_id, score }) => {
    const hit = byId.get(message_id);
    return hit ? [{ ...hit, score }] : [];
  });
};

// LEFT JOIN so a summary whose sessions rows are gone still returns its snippet.
export const rankedSummaryHits = (
  db: Database,
  match: string,
  limit: number,
  snippetTokens: number,
): RankedHit[] =>
  db
    .query(
      `SELECT ${rankedHitColumns("summaries_fts")}, bm25(summaries_fts) AS score
       FROM summaries_fts
       JOIN summaries s ON s.rowid = summaries_fts.rowid
       LEFT JOIN threads t ON t.id = s.root_session_id
       WHERE summaries_fts MATCH ?
       ORDER BY bm25(summaries_fts)
       LIMIT ?`,
    )
    .all(snippetTokens, match, limit) as RankedHit[];
