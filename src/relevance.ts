import type { Database } from "bun:sqlite";
import {
  type RankedHit,
  rankedMessageHitsPerThread,
  rankedSummaryHits,
  toMatchQuery,
} from "./fts.ts";
import { attachThreadIdentity, type ThreadIdentity, threadOpeningPrompt } from "./thread.ts";

// bm25 is negative (lower = better); a decay factor in (0,1] shrinks an old hit's
// magnitude toward 0, ranking it worse.
const RELEVANCE_HALF_LIFE_DAYS = 90;
const UNKNOWN_AGE_DAYS = 365;
export const decayedRank = (
  bm25: number,
  lastTs: string | null,
  nowMs: number,
  boost = 1,
): number => {
  const parsed = lastTs ? Date.parse(lastTs) : Number.NaN;
  const ageDays = Number.isFinite(parsed)
    ? Math.max(0, (nowMs - parsed) / 86_400_000)
    : UNKNOWN_AGE_DAYS;
  return bm25 * 2 ** (-ageDays / RELEVANCE_HALF_LIFE_DAYS) * boost;
};

// A boost, never a filter: a much stronger cross-repo match stays reachable.
const SAME_REPO_BOOST = 1.5;
const repoBoost = (hit: RankedHit, repoKey: string | null): number =>
  repoKey && hit.repo_key === repoKey ? SAME_REPO_BOOST : 1;

const DEFAULT_RELEVANT_LIMIT = 3;

const RAW_WINDOW_MIN_THREADS = 80;
const RAW_WINDOW_THREADS_PER_RESULT = 20;

export interface RelevantThread extends ThreadIdentity {
  snippet: string;
  opening: string | null;
  fromSummary: boolean;
}

export const relevantThreads = (
  db: Database,
  prompt: string,
  limit = DEFAULT_RELEVANT_LIMIT,
  now = Date.now(),
  scope: { repoKey?: string | null } = {},
): RelevantThread[] => {
  const match = toMatchQuery(prompt);
  if (!match) return [];

  // Insertion order is the final order and a root is only added once, so the
  // summary tier always outranks the raw tier for the same thread.
  const chosen = new Map<string, { snippet: string; fromSummary: boolean }>();
  const rankOf = (hit: RankedHit): number =>
    decayedRank(hit.score, hit.last_ts, now, repoBoost(hit, scope.repoKey ?? null));
  const choose = (hits: RankedHit[], fromSummary: boolean): void => {
    for (const hit of hits.sort((a, b) => rankOf(a) - rankOf(b))) {
      if (chosen.size >= limit) return;
      if (!chosen.has(hit.id)) chosen.set(hit.id, { snippet: hit.snippet, fromSummary });
    }
  };
  const summaryHits = rankedSummaryHits(db, match, Math.max(limit * 4, 12), 10);
  choose(summaryHits, true);

  if (chosen.size < limit) {
    // Decay and boost read only thread-level columns, so they scale every hit in a
    // thread alike: the thread's best bm25 hit is also its best ranked hit.
    const rawHits = rankedMessageHitsPerThread(db, match, {
      limit: Math.max(RAW_WINDOW_MIN_THREADS, limit * RAW_WINDOW_THREADS_PER_RESULT),
      snippetTokens: 10,
    });
    choose(rawHits, false);
  }

  const hits = [...chosen.entries()].map(([id, info]) => ({ id, ...info }));
  return attachThreadIdentity(db, hits).map(({ hit, identity }) => ({
    ...identity,
    snippet: hit.snippet,
    opening: threadOpeningPrompt(db, hit.id),
    fromSummary: hit.fromSummary,
  }));
};
