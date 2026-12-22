import { and, asc, eq, gte, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { db } from './client';
import {
  puzzles,
  puzzleLoads,
  solves,
  streaks,
  premiumUsers,
  profiles,
  userSettings,
  magicLinks,
  funnelEvents,
  wordmarks,
  puzzleCrumbs,
  adminCosts,
} from './schema';
import { getCurrentDayNumber } from '@/lib/scheduler';
import { secondsUntilUtcMidnight, formatUsdc6 } from '@/lib/format';
import { kv } from '@/lib/kv';
import { slugifyUsername, validateUsername } from '@/lib/username';
import { STREAK_PROTECTION_COOLDOWN_DAYS, streakStep } from '@/lib/streaks';
import { getLeaderboardWordmarks } from '@/lib/wordmarks/leaderboard';

/**
 * Server-side puzzle/solve queries shared between the server component
 * (`app/page.tsx`) and the API route (`app/api/puzzle/today/route.ts`).
 *
 * Read-through cache layer in front of Neon: every per-day puzzle row
 * is the same for every user, so we cache it in Upstash with a TTL that
 * rolls over at the next UTC midnight (when the daily puzzle changes).
 *
 * **Cache key separation is a security boundary, not just an optimization.**
 * The public payload (no word) and the answer word live under DIFFERENT
 * cache keys so a future contributor literally cannot accidentally serve
 * the answer to a public surface  -  `getTodayPuzzle()` only ever reads
 * from the public key. Same type-level guarantee that the original
 * non-cached version had.
 */

/** Public puzzle payload  -  sent to the client. NEVER includes the word. */
export interface TodayPuzzlePayload {
  /** Internal DB id (not sent to client). */
  id: number;
  /** Day number (1-indexed, matches scheduler.getCurrentDayNumber). */
  dayNumber: number;
  /** ISO date (YYYY-MM-DD) this puzzle is scheduled for. */
  date: string;
  /** 9-letter grid string, to be shown to the player. */
  grid: string;
}

/** Server-only payload  -  used by /api/solve to verify the claim. */
interface PuzzleAnswer {
  id: number;
  word: string;
}

const PUBLIC_KEY = (dayNumber: number) => `griddle:puzzle:public:${dayNumber}`;
const ANSWER_KEY = (dayNumber: number) => `griddle:puzzle:answer:${dayNumber}`;

/**
 * Cache-safe wrappers around Upstash. Every kv.get / kv.set call goes
 * through these so a transient Upstash failure (network blip, rate
 * limit, brief outage) never breaks the request  -  we just log and fall
 * through to the DB. The cache is a performance optimization, NOT an
 * availability dependency. The non-cached version of these queries
 * worked fine; the cached version must never be *less* resilient.
 */
async function safeKvGet<T>(key: string): Promise<T | null> {
  try {
    return await kv.get<T>(key);
  } catch (err) {
    console.warn(`[kv] get failed for ${key}:`, err);
    return null;
  }
}

async function safeKvSet<T>(key: string, value: T, ttl: number): Promise<void> {
  try {
    await kv.set(key, value, { ex: ttl });
  } catch (err) {
    console.warn(`[kv] set failed for ${key}:`, err);
  }
}

/**
 * Read today's puzzle row. Returns null if no puzzle is seeded for the
 * current day. Reads from Upstash first; on miss (or kv error), queries
 * Neon and populates BOTH the public and answer caches in a single
 * roundtrip so the next /api/solve hit also gets a cache hit.
 */
export async function getTodayPuzzle(): Promise<TodayPuzzlePayload | null> {
  return getPuzzleByDay(getCurrentDayNumber());
}

/**
 * Fetch a puzzle by day number (any day, not just today). Used by the
 * archive puzzle loader. Returns the public payload — never the word.
 */
export async function getPuzzleByDay(dayNumber: number): Promise<TodayPuzzlePayload | null> {
  const cached = await safeKvGet<TodayPuzzlePayload>(PUBLIC_KEY(dayNumber));
  if (cached) return cached;

  const row = await refreshCacheForDay(dayNumber);
  return row ? toPublicPayload(row) : null;
}

/**
 * Fetch the puzzle answer word by dayNumber. Only used from solve
 * verification  -  never call this from any code path that touches the
 * client response.
 */
export async function getPuzzleWordByDayNumber(
  dayNumber: number,
): Promise<PuzzleAnswer | null> {
  const cached = await safeKvGet<PuzzleAnswer>(ANSWER_KEY(dayNumber));
  if (cached) return cached;

  const row = await refreshCacheForDay(dayNumber);
  return row ? { id: row.id, word: row.word } : null;
}

/**
 * Cold-cache path: query Neon once for the full row and populate both
 * cache keys in parallel. Called from `getTodayPuzzle` and
 * `getPuzzleWordByDayNumber` on a miss  -  whichever fires first warms
 * the cache for the other.
 *
 * TTL is `secondsUntilUtcMidnight()` so the cached row expires exactly
 * when the daily puzzle rolls over. Avoids serving yesterday's puzzle
 * after midnight.
 */
async function refreshCacheForDay(dayNumber: number): Promise<{
  id: number;
  dayNumber: number;
  date: string;
  grid: string;
  word: string;
} | null> {
  const rows = await db
    .select({
      id: puzzles.id,
      dayNumber: puzzles.dayNumber,
      date: puzzles.date,
      grid: puzzles.grid,
      word: puzzles.word,
    })
    .from(puzzles)
    .where(eq(puzzles.dayNumber, dayNumber))
    .limit(1);
  if (rows.length === 0) return null;
  const row = rows[0];

  // TTL must be ≥ 1  -  Upstash rejects 0. If we're within the same
  // second as midnight, fall back to a 60-second TTL.
  const ttl = Math.max(60, secondsUntilUtcMidnight());

  // Two cache keys, populated in parallel via safeKvSet so a transient
  // Upstash failure can never block returning the freshly-fetched row.
  // Public key intentionally omits the word  -  type-level word stripping
  // carried over from the non-cached version.
  await Promise.all([
    safeKvSet(PUBLIC_KEY(dayNumber), toPublicPayload(row), ttl),
    safeKvSet(ANSWER_KEY(dayNumber), { id: row.id, word: row.word }, ttl),
  ]);

  return row;
}

function toPublicPayload(row: {
  id: number;
  dayNumber: number;
  date: string;
  grid: string;
}): TodayPuzzlePayload {
  return {
    id: row.id,
    dayNumber: row.dayNumber,
    date: row.date,
    grid: row.grid,
  };
}

/**
 * Record that `sessionId` first saw `puzzleId` at now(). Idempotent via
 * `ON CONFLICT DO NOTHING`  -  later loads of the same puzzle by the same
 * session keep the earliest `loaded_at`, which is the correct start
 * time for `server_solve_ms`.
 *
 * NOT cached: this is a write-only path and each row is per-session,
 * so there's no shared row to cache.
 */
export async function recordPuzzleLoad(sessionId: string, puzzleId: number): Promise<void> {
  await db
    .insert(puzzleLoads)
    .values({ sessionId, puzzleId })
    .onConflictDoNothing({ target: [puzzleLoads.sessionId, puzzleLoads.puzzleId] });
}

/**
 * Daily leaderboard row  -  one wallet, their fastest legitimate solve.
 */
export interface LeaderboardEntry {
  rank: number;
  /**
   * Synthetic player key — `p:<profile_id>` when the solve carries a
   * profile_id, otherwise the lowercased wallet. Used as the React
   * list key and as the stable identity across a user's solve history.
   */
  playerKey: string;
  /** Display handle (username) when the owning profile has one. */
  handle: string | null;
  /** Lowercased wallet address when known. Used as display fallback. */
  wallet: string | null;
  /** Profile avatar URL when set. */
  avatarUrl: string | null;
  serverSolveMs: number;
  unassisted: boolean;
  /**
   * Top wordmarks (ids) to render as overlapping circular badges next
   * to the player's name. At most 3, filtered through
   * `getLeaderboardWordmarks` so speed/streak groups don't dominate
   * the row. Empty array when the player has earned none (or is
   * anonymous / has no wordmarks rows yet).
   */
  topWordmarks: string[];
}

/**
 * Handles that should never appear on the daily leaderboard. Owner-side
 * alt accounts used for smoke-testing end up polluting the top of the
 * board with clearly-not-public solves. The filter is applied in the
 * outer SELECT of `getDailyLeaderboard` so the row is dropped before
 * ranking — anonymous / handle-less rows are preserved (NULL handle is
 * not in the list by definition of `NOT IN`, so we also allow NULL
 * explicitly).
 *
 * Store and compare in lowercase. The handle unique index in the db is
 * `lower(handle)` and most read paths already normalize, but a couple
 * of write paths (e.g. grantPremium → upsertProfile) can land
 * mixed-case rows. Lowercasing both sides of the filter means we
 * reliably catch the row regardless of what casing made it into the
 * profiles table.
 */
const LEADERBOARD_EXCLUDED_HANDLES: readonly string[] = ['jake'];

/**
 * Top N solvers for a given day. Filters:
 *   - solved = true (no failed attempts)
 *   - flag is NULL or 'suspicious' (only 'ineligible' is excluded)
 *   - (wallet IS NOT NULL OR profile_id IS NOT NULL) — anonymous
 *     session-only solves are still excluded, but handle-only and
 *     email-auth users (who may never bind a wallet) now qualify so
 *     they can appear on the board under their handle.
 *   - same-day only: solve created_at matches the puzzle date
 *     (archive solves don't qualify for leaderboard placement).
 *   - handle not in `LEADERBOARD_EXCLUDED_HANDLES` (owner alt list).
 *
 * Each player appears once with their fastest serverSolveMs. Grouping
 * uses the same synthetic player_key as getPremiumStats — profile_id
 * preferred, wallet fallback — so a user whose pre-wallet and post-
 * wallet solves collapse to a single board entry. A LEFT JOIN back to
 * profiles carries the handle / avatarUrl / canonical wallet to the
 * client.
 */
export async function getDailyLeaderboard(
  dayNumber: number,
  limit = 100,
): Promise<LeaderboardEntry[]> {
  const puzzleRows = await db
    .select({ id: puzzles.id, date: puzzles.date })
    .from(puzzles)
    .where(eq(puzzles.dayNumber, dayNumber))
    .limit(1);
  if (puzzleRows.length === 0) return [];
  const puzzleId = puzzleRows[0].id;
  const puzzleDate = puzzleRows[0].date;

  const rows = await db.execute<{
    player_key: string;
    profile_id: number | null;
    row_wallet: string | null;
    server_solve_ms: number;
    unassisted: boolean;
    handle: string | null;
    profile_wallet: string | null;
    avatar_url: string | null;
  }>(sql`
    WITH eligible AS (
      SELECT
        COALESCE('p:' || solves.profile_id::text, solves.wallet) AS player_key,
        solves.profile_id,
        solves.wallet AS row_wallet,
        solves.server_solve_ms,
        solves.unassisted,
        ROW_NUMBER() OVER (
          PARTITION BY COALESCE('p:' || solves.profile_id::text, solves.wallet)
          ORDER BY solves.server_solve_ms ASC
        ) AS rn
      FROM solves
      WHERE solves.puzzle_id = ${puzzleId}
        AND solves.solved = true
        AND (solves.flag IS NULL OR solves.flag = 'suspicious')
        AND (solves.wallet IS NOT NULL OR solves.profile_id IS NOT NULL)
        AND solves.server_solve_ms IS NOT NULL
        AND solves.created_at::date = ${puzzleDate}::date
    )
    SELECT
      e.player_key,
      e.profile_id,
      e.row_wallet,
      e.server_solve_ms,
      e.unassisted,
      p.handle,
      p.wallet AS profile_wallet,
      p.avatar_url
    FROM eligible e
    LEFT JOIN profiles p ON p.id = e.profile_id
    WHERE e.rn = 1
      AND ${
        // Emit an always-true predicate when the exclusion list is
        // empty — sql.join on an empty array would render `NOT IN ()`,
        // which is a Postgres syntax error and would break the whole
        // leaderboard query. Guarding here keeps the exclusion list
        // safe to empty without regressing the board.
        //
        // Compare lower(p.handle) vs. lowercased constants so casing
        // drift in the profiles table doesn't let an excluded row
        // slip past the filter.
        LEADERBOARD_EXCLUDED_HANDLES.length === 0
          ? sql`true`
          : sql`(
              p.handle IS NULL
              OR lower(p.handle) NOT IN (${sql.join(
                LEADERBOARD_EXCLUDED_HANDLES.map((h) => sql`${h.toLowerCase()}`),
                sql`, `,
              )})
            )`
      }
    ORDER BY e.server_solve_ms ASC
    LIMIT ${limit}
  `);

  const resolved = Array.isArray(rows) ? rows : (rows.rows ?? []);
  if (resolved.length === 0) return [];

  // Batch-fetch every wordmark row for the current leaderboard's
  // player_keys, then group them into a lookup. Single round-trip for
  // up to `limit` players, beats N+1 per-row fetches. The generated
  // `wordmarks.player_key` column matches the leaderboard's computed
  // player_key exactly so we can filter on it directly without any
  // profile-id ↔ wallet translation.
  //
  // NOTE on the shape: previously this used raw `sql\`... ANY(${playerKeys}::varchar[])\``,
  // but Drizzle's sql template expands a JS array as a tuple `($1, $2)`,
  // not as a single array parameter — Postgres then rejected it with
  // SQLSTATE 42846 "cannot cast type record to character varying[]",
  // which threw out of the function on every eligible leaderboard
  // (any day with ≥1 qualified solve). Switching to Drizzle's
  // `inArray` builder emits `player_key IN ($1, $2, …)` with each
  // array element bound as its own parameter — same semantics as
  // `= ANY($array)` but without the array-param shape mismatch.
  const playerKeys = resolved.map((r) => String(r.player_key));
  const wordmarkRows = await db
    .select({
      playerKey: wordmarks.playerKey,
      wordmarkId: wordmarks.wordmarkId,
    })
    .from(wordmarks)
    .where(inArray(wordmarks.playerKey, playerKeys));
  const wordmarksByPlayer = new Map<string, string[]>();
  for (const row of wordmarkRows) {
    const key = row.playerKey;
    const arr = wordmarksByPlayer.get(key) ?? [];
    arr.push(row.wordmarkId);
    wordmarksByPlayer.set(key, arr);
  }

  return resolved.map((r, i) => {
    const playerKey = String(r.player_key);
    const allWordmarks = wordmarksByPlayer.get(playerKey) ?? [];
    return {
      rank: i + 1,
      playerKey,
      handle: r.handle ?? null,
      // Prefer the canonical profile.wallet when set — it's the
      // lowercased / normalized version; fall back to the solve row's
      // wallet (handles pre-backfill rows where the profile join missed).
      wallet: (r.profile_wallet ?? r.row_wallet)?.toLowerCase() ?? null,
      avatarUrl: r.avatar_url ?? null,
      serverSolveMs: Number(r.server_solve_ms),
      unassisted: Boolean(r.unassisted),
      topWordmarks: getLeaderboardWordmarks(allWordmarks),
    };
  });
}

/**
 * Recent flagged solves for the admin anomaly dashboard. Returns the
 * latest N rows where flag IS NOT NULL, ordered by created_at DESC.
 * The flag is set by /api/solve based on the env-tunable thresholds
 * (ineligible / suspicious). Admin can review these to spot bots.
 */
export interface AnomalyRow {
  id: number;
  puzzleId: number;
  /**
   * User-visible puzzle number (puzzles.day_number); differs from
   * puzzleId when the serial PK has drifted. Nullable so a stale
   * puzzle_id on a solve row doesn't silently drop the anomaly — we
   * still surface the flagged solve and just show no day label.
   */
  dayNumber: number | null;
  wallet: string | null;
  sessionId: string;
  serverSolveMs: number | null;
  clientSolveMs: number | null;
  keystrokeStddevMs: number | null;
  keystrokeMinMs: number | null;
  keystrokeCount: number | null;
  flag: 'ineligible' | 'suspicious';
  createdAt: Date;
  /** Profile handle joined via wallet — null when anonymous or no profile. */
  handle: string | null;
  /** Profile avatar URL joined via wallet. */
  avatarUrl: string | null;
}

export async function getRecentAnomalies(limit = 200): Promise<AnomalyRow[]> {
  const rows = await db
    .select({
      id: solves.id,
      puzzleId: solves.puzzleId,
      dayNumber: puzzles.dayNumber,
      wallet: solves.wallet,
      sessionId: solves.sessionId,
      serverSolveMs: solves.serverSolveMs,
      clientSolveMs: solves.clientSolveMs,
      keystrokeStddevMs: solves.keystrokeStddevMs,
      keystrokeMinMs: solves.keystrokeMinMs,
      keystrokeCount: solves.keystrokeCount,
      flag: solves.flag,
      createdAt: solves.createdAt,
      handle: profiles.handle,
      avatarUrl: profiles.avatarUrl,
    })
    .from(solves)
    // leftJoin rather than innerJoin: an anomaly is exactly the kind
    // of row where the puzzle FK might be corrupt or the puzzle got
    // removed — we still want to surface the flagged solve in the
    // dashboard. dayNumber just falls back to null on those rows.
    .leftJoin(puzzles, eq(solves.puzzleId, puzzles.id))
    .leftJoin(profiles, eq(solves.wallet, profiles.wallet))
    .where(isNotNull(solves.flag))
    .orderBy(sql`${solves.createdAt} DESC`)
    .limit(limit);
  return rows.map((r) => ({
    ...r,
    flag: r.flag as 'ineligible' | 'suspicious',
  }));
}

/**
 * Admin moderation: update or clear the flag on a solve.
 * Passing null clears the flag (marks the solve as legitimate).
 */
export async function updateSolveFlag(
  solveId: number,
  flag: 'ineligible' | 'suspicious' | null,
): Promise<void> {
  await db
    .update(solves)
    .set({ flag })
    .where(eq(solves.id, solveId));
}

/**
 * Aggregate stats for the Stats modal. All derived from `solves` +
 * `streaks`, filtered to eligible rows (solved=true, no
 * ineligible/suspicious flag). A player with zero qualifying rows
 * returns zero-valued fields rather than null so the UI can render
 * without branching on undefined.
 */
export interface WalletStats {
  totalSolves: number;
  unassistedSolves: number;
  fastestMs: number | null;
  averageMs: number | null;
  currentStreak: number;
  longestStreak: number;
}

/**
 * Canonical identity used by stats queries. A single player can be
 * identified by any combination of these — the match logic is OR, so
 * a solve row attributed by any of them contributes to the caller's
 * stats:
 *
 *   - `profileId` — canonical identity going forward. Written at
 *     insert time by `/api/solve` from the session→profile KV binding.
 *   - `wallet`    — preserved for crypto/fiat-wallet users whose
 *     solves have always carried a wallet. Also lights up the streaks
 *     table (which is wallet-keyed; handle-only users get zeroes).
 *   - `sessionId` — fallback for rows that have neither profile_id
 *     nor wallet. Catches a handle-only user's pre-backfill solves
 *     (and pre-migration rows in general) so their stats aren't
 *     blank while waiting for a fresh solve to write profile_id.
 *
 * Pass whichever subset the caller knows; missing fields are ignored.
 */
export interface StatsIdentity {
  profileId?: number | null;
  wallet?: string | null;
  sessionId?: string | null;
}

/**
 * Synthetic `player_key` for an identity. Profile wins; wallet is the
 * fallback; session-only has no key (anonymous). Matches the generated
 * column on wordmarks + streaks so app code can hit the unique indexes
 * on those tables directly.
 */
export function playerKeyFor(identity: {
  profileId?: number | null;
  wallet?: string | null;
}): string | null {
  if (identity.profileId != null) return `p:${identity.profileId}`;
  if (identity.wallet) return identity.wallet.toLowerCase();
  return null;
}

/**
 * Every `player_key` an identity may have written rows under across
 * its history. A user who solved before linking a wallet, then linked
 * a wallet, then created a profile, has rows attributed to all three
 * keys; reads that filter on a single key (wordmarks, streaks, the
 * placement CTE) miss the historical rows under the superseded keys
 * and surface as "0/17 wordmarks despite a solve under 30s on the
 * same screen". Returning every plausible key lets the read OR across
 * them — see getWordmarksForPlayer for the read-side use.
 *
 * Order matters: callers that want to prefer the canonical key (for
 * dedupe / "first match wins" semantics) get `p:<id>` first.
 */
export function playerKeyCandidates(identity: {
  profileId?: number | null;
  wallet?: string | null;
}): string[] {
  const keys: string[] = [];
  if (identity.profileId != null) keys.push(`p:${identity.profileId}`);
  if (identity.wallet) keys.push(identity.wallet.toLowerCase());
  return keys;
}

/**
 * SQL fragment matching a solve row to the caller's identity. See
 * StatsIdentity docs for the resolution order; this is the shared
 * predicate used by getWalletStats, getPremiumStats, and any future
 * profile-keyed query that needs the same matching semantics.
 */
export function solveBelongsTo(identity: StatsIdentity) {
  const clauses = [] as ReturnType<typeof sql>[];
  if (identity.profileId != null) {
    clauses.push(sql`${solves.profileId} = ${identity.profileId}`);
  }
  if (identity.wallet) {
    clauses.push(sql`${solves.wallet} = ${identity.wallet.toLowerCase()}`);
  }
  if (identity.sessionId) {
    clauses.push(
      sql`(${solves.sessionId} = ${identity.sessionId} AND ${solves.profileId} IS NULL AND ${solves.wallet} IS NULL)`,
    );
  }
  if (clauses.length === 0) return sql`false`;
  return sql`(${sql.join(clauses, sql` OR `)})`;
}

export async function getWalletStats(identity: StatsIdentity): Promise<WalletStats> {
  const normalizedWallet = identity.wallet?.toLowerCase() ?? null;

  const [agg] = await db
    .select({
      totalSolves: sql<number>`count(*)::int`,
      unassistedSolves: sql<number>`count(*) filter (where ${solves.unassisted} = true)::int`,
      fastestMs: sql<number | null>`min(${solves.serverSolveMs})::int`,
      averageMs: sql<number | null>`avg(${solves.serverSolveMs})::int`,
    })
    .from(solves)
    .where(
      and(
        solveBelongsTo(identity),
        eq(solves.solved, true),
        // Match leaderboard policy: only 'ineligible' is excluded.
        sql`(${solves.flag} IS NULL OR ${solves.flag} = 'suspicious')`,
        isNotNull(solves.serverSolveMs),
      ),
    );

  // Streaks key on the player_key (profile_id preferred, wallet
  // fallback) so handle-only users see their streak here too.
  let currentStreak = 0;
  let longestStreak = 0;
  const playerKey = playerKeyFor(identity);
  if (playerKey) {
    const streakRow = await selectStreakRow(playerKey);
    currentStreak = streakRow?.currentStreak ?? 0;
    longestStreak = streakRow?.longestStreak ?? 0;
  }

  return {
    totalSolves: agg?.totalSolves ?? 0,
    unassistedSolves: agg?.unassistedSolves ?? 0,
    fastestMs: agg?.fastestMs ?? null,
    averageMs: agg?.averageMs ?? null,
    currentStreak,
    longestStreak,
  };
}

/**
 * Admin Pulse aggregate  -  one-shot snapshot feeding the Pulse tab on
 * the admin dashboard. Five headline numbers, each with enough context
 * for a one-glance health read. Kept cheap: every query is indexed on
 * `created_at` or `puzzle_id` + `wallet`, and the 24h/7d windows are
 * small constant-bound scans on recent rows.
 *
 * NOT cached  -  the admin page is low-traffic by definition, staleness
 * hurts more than latency.
 */
export interface AdminPulse {
  /** Successful solves in the last 24h (no flag filter  -  includes flagged). */
  solves24h: number;
  /** Successful solves in the last 7d. */
  solves7d: number;
  /** Distinct wallets with any solve in the last 7d. */
  activeWallets7d: number;
  /** Flagged solves in the last 24h (ineligible + suspicious). */
  flaggedSolves24h: number;
  /** Percentage of last-24h solves that were flagged, 0-100. */
  flaggedRatePct: number;
  /** Premium wallets all-time. */
  premiumUsersTotal: number;
}

export async function getAdminPulse(): Promise<AdminPulse> {
  // Bound the scan to the widest window this query needs (7 days).
  // `FILTER` clauses narrow what gets counted but don't bound the scan,
  // so without this WHERE every call would sequentially scan the full
  // `solves` table. As the table grows an index on `created_at` would
  // let PG range-scan this even tighter; that migration is a follow-up.
  const windowStart = sql<Date>`now() - interval '7 days'`;

  const [row] = await db
    .select({
      // Successful solves in the last 24h  -  includes flagged rows. This
      // is the denominator for `flaggedRatePct`, so the numerator below
      // MUST also filter on `solved = true` or the ratio skews.
      solves24h: sql<number>`count(*) filter (where ${solves.createdAt} >= now() - interval '1 day' and ${solves.solved} = true)::int`,
      solves7d: sql<number>`count(*) filter (where ${solves.solved} = true)::int`,
      activeWallets7d: sql<number>`count(distinct ${solves.wallet}) filter (where ${solves.wallet} is not null)::int`,
      // Intersection: flagged AND solved=true  -  matches the denominator.
      flaggedSolves24h: sql<number>`count(*) filter (where ${solves.createdAt} >= now() - interval '1 day' and ${solves.solved} = true and ${solves.flag} is not null)::int`,
    })
    .from(solves)
    .where(gte(solves.createdAt, windowStart));

  const [premiumRow] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(premiumUsers);

  const solves24h = row?.solves24h ?? 0;
  const flagged = row?.flaggedSolves24h ?? 0;
  // Avoid NaN on a zero-solve day.
  const flaggedRatePct =
    solves24h === 0 ? 0 : Math.round((flagged / solves24h) * 1000) / 10;

  return {
    solves24h,
    solves7d: row?.solves7d ?? 0,
    activeWallets7d: row?.activeWallets7d ?? 0,
    flaggedSolves24h: flagged,
    flaggedRatePct,
    premiumUsersTotal: premiumRow?.total ?? 0,
  };
}

/**
 * Archive listing  -  past puzzle days (excluding today), newest first.
 * Used by the /archive page. Caller is responsible for premium gating.
 */
export interface ArchiveEntry {
  dayNumber: number;
  date: string;
}

export async function getArchiveList(limit = 60): Promise<ArchiveEntry[]> {
  const today = getCurrentDayNumber();
  const rows = await db
    .select({ dayNumber: puzzles.dayNumber, date: puzzles.date })
    .from(puzzles)
    .where(sql`${puzzles.dayNumber} < ${today}`)
    .orderBy(sql`${puzzles.dayNumber} DESC`)
    .limit(limit);
  return rows.map((r) => ({ dayNumber: r.dayNumber, date: r.date }));
}

/**
 * Day numbers the given identity has solved (eligible only). Used by
 * the archive calendar to mark "solved" cells. Resolution order
 * matches the other identity-keyed reads — profile → wallet → session.
 *
 * Excludes `ineligible` flags; `suspicious` still counts (same rule as
 * the leaderboard) so a borderline flag doesn't silently hide a solve
 * from the solver's own archive view.
 *
 * Returns an empty array for fully-anonymous callers (no identity
 * fields) so callers never have to branch on null before rendering.
 */
export async function getMySolvedDayNumbers(identity: StatsIdentity): Promise<number[]> {
  if (identity.profileId == null && !identity.wallet && !identity.sessionId) {
    return [];
  }
  const rows = await db
    .select({ dayNumber: puzzles.dayNumber })
    .from(solves)
    .innerJoin(puzzles, eq(solves.puzzleId, puzzles.id))
    .where(
      and(
        eq(solves.solved, true),
        solveBelongsTo(identity),
        sql`(${solves.flag} IS NULL OR ${solves.flag} = 'suspicious')`,
      ),
    )
    .groupBy(puzzles.dayNumber);
  return rows.map((r) => r.dayNumber);
}

/**
 * Player profile queries  -  scaffolding for the inclusive leaderboard in
 * M5-premium-checkout. A profile is identified by a wallet, a handle, or both; the UI
 * renders `handle` when set and falls back to a truncated wallet.
 *
 * These helpers are safe to call before M5-premium-checkout's UI ships  -  nothing in the
 * game currently reads from `profiles`, so an empty table is a no-op
 * for existing flows. The leaderboard render path will start consuming
 * these once the profile-collection UI lands.
 */
export interface ProfileRow {
  id: number;
  wallet: string | null;
  handle: string | null;
  premiumSource: 'crypto' | 'fiat' | 'admin_grant' | null;
  /** Admin wallet that granted premium (only set for `premiumSource='admin_grant'`). */
  grantedBy: string | null;
  /** Optional operator note (only set for `premiumSource='admin_grant'`). */
  reason: string | null;
  /**
   * Stripe checkout session id for handle-only fiat unlocks. Null for
   * every other origin (crypto unlocks, admin grants, wallet-path fiat
   * unlocks, which record their session id on `premium_users` instead).
   */
  stripeSessionId: string | null;
  /** Email address  -  primary identity for magic link auth profiles. */
  email: string | null;
  /** Set when the user clicks the magic link. Null until verified. */
  emailVerifiedAt: Date | null;
  /** URL to the user's avatar image. */
  avatarUrl: string | null;
  /**
   * Provenance of `avatarUrl`. `'farcaster'` = came from Farcaster
   * sync (safe to auto-refresh); `'custom'` = user-uploaded or
   * user-supplied (do NOT overwrite); `null` = unknown.
   */
  avatarSource: 'farcaster' | 'custom' | null;
  /** Farcaster user id. Set when connected via Farcaster miniapp. */
  farcasterFid: number | null;
  /** Farcaster @username. */
  farcasterUsername: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Map a `profiles` table row (as returned by drizzle's `select()`) to
 * the public `ProfileRow` shape. Collapses ten near-identical hand-
 * written blocks across the query helpers into one place — adding a
 * new identity column now means updating this function, not hunting
 * for every return site.
 */
type RawProfileRow = typeof profiles.$inferSelect;
function toProfileRow(r: RawProfileRow): ProfileRow {
  return {
    id: r.id,
    wallet: r.wallet,
    handle: r.handle,
    premiumSource: r.premiumSource as ProfileRow['premiumSource'],
    grantedBy: r.grantedBy,
    reason: r.reason,
    stripeSessionId: r.stripeSessionId,
    email: r.email ?? null,
    emailVerifiedAt: r.emailVerifiedAt ?? null,
    avatarUrl: r.avatarUrl ?? null,
    avatarSource: (r.avatarSource ?? null) as ProfileRow['avatarSource'],
    farcasterFid: r.farcasterFid ?? null,
    farcasterUsername: r.farcasterUsername ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/**
 * Internal — raw SQL SELECT of a full profiles row by (lowercased)
 * wallet, returning the drizzle-shaped row (same keys as
 * `profiles.$inferSelect`) so every caller that previously consumed
 * the drizzle `select()` output works unchanged.
 *
 * Uses raw SQL per the "Drizzle wallet-eq drift" note in README
 * Code Style — centralizing here so getProfileByWallet and the two
 * byWallet lookups inside `upsertProfileForFarcaster` share one
 * drift-proof implementation instead of duplicating the aliased
 * SELECT three times.
 */
async function selectRawProfileByWallet(
  normalizedWallet: string,
): Promise<typeof profiles.$inferSelect | null> {
  const result = await db.execute<{
    id: number;
    wallet: string | null;
    handle: string | null;
    premiumSource: string | null;
    grantedBy: string | null;
    reason: string | null;
    stripeSessionId: string | null;
    email: string | null;
    emailVerifiedAt: Date | string | null;
    avatarUrl: string | null;
    avatarSource: string | null;
    farcasterFid: number | null;
    farcasterUsername: string | null;
    createdAt: Date | string;
    updatedAt: Date | string;
  }>(sql`
    SELECT
      id,
      wallet,
      handle,
      premium_source     AS "premiumSource",
      granted_by         AS "grantedBy",
      reason,
      stripe_session_id  AS "stripeSessionId",
      email,
      email_verified_at  AS "emailVerifiedAt",
      avatar_url         AS "avatarUrl",
      avatar_source      AS "avatarSource",
      farcaster_fid      AS "farcasterFid",
      farcaster_username AS "farcasterUsername",
      created_at         AS "createdAt",
      updated_at         AS "updatedAt"
    FROM profiles
    WHERE wallet = ${normalizedWallet}
    LIMIT 1
  `);
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  if (rows.length === 0) return null;
  const r = rows[0];
  // Coerce timestamps — neon-http may return ISO strings depending on
  // driver version. Wrap in Date so the shape matches what the drizzle
  // builder would have returned and callers can call `.toISOString()`
  // or compare with Date math without special-casing.
  return {
    ...r,
    emailVerifiedAt: r.emailVerifiedAt == null
      ? null
      : r.emailVerifiedAt instanceof Date ? r.emailVerifiedAt : new Date(r.emailVerifiedAt),
    createdAt: r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt),
    updatedAt: r.updatedAt instanceof Date ? r.updatedAt : new Date(r.updatedAt),
  } as typeof profiles.$inferSelect;
}

/**
 * Lookup by wallet address. Normalized to lowercase before the query so
 * mixed-case input (e.g. the checksummed form from wagmi) hits the same
 * row as the lowercased form stored on write.
 */
export async function getProfileByWallet(wallet: string): Promise<ProfileRow | null> {
  const raw = await selectRawProfileByWallet(wallet.toLowerCase());
  return raw == null ? null : toProfileRow(raw);
}

/**
 * What a card sale needs to know about an account. Raw SQL, see
 * "Drizzle wallet-eq drift" in README Code Style.
 */
export async function getProfilePurchase(
  by: { id: number } | { wallet: string } | { stripeSessionId: string },
): Promise<{
  id: number;
  wallet: string | null;
  premiumSource: string | null;
  stripeSessionId: string | null;
} | null> {
  const match =
    'id' in by
      ? sql`id = ${by.id}::int`
      : 'wallet' in by
        ? sql`wallet = ${by.wallet.toLowerCase()}::text`
        : sql`stripe_session_id = ${by.stripeSessionId}::text`;
  const result = await db.execute<{
    id: number;
    wallet: string | null;
    premiumSource: string | null;
    stripeSessionId: string | null;
  }>(sql`
    SELECT
      id,
      lower(wallet)      AS wallet,
      premium_source     AS "premiumSource",
      stripe_session_id  AS "stripeSessionId"
    FROM profiles
    WHERE ${match}
    LIMIT 1
  `);
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  return rows[0] ?? null;
}

/**
 * Lookup by handle, case-insensitive. Uses `lower(handle)` to hit the
 * `profiles_handle_lower_idx` unique index rather than scanning.
 */
export async function getProfileByHandle(handle: string): Promise<ProfileRow | null> {
  const rows = await db
    .select()
    .from(profiles)
    .where(sql`lower(${profiles.handle}) = lower(${handle})`)
    .limit(1);
  return rows.length === 0 ? null : toProfileRow(rows[0]);
}

/**
 * Lookup by Stripe checkout session id. The partial unique index
 * `profiles_stripe_session_idx` guarantees at most one row per
 * session id, so this returns null or a single profile.
 *
 * Used by `upsertProfile` to find an email-only profile created by
 * the Stripe webhook (M6-premium-email-anchor) when the same buyer
 * later connects a wallet — we link the wallet into that existing
 * row rather than inserting a duplicate and colliding on the unique
 * index.
 */
export async function getProfileByStripeSessionId(
  stripeSessionId: string,
): Promise<ProfileRow | null> {
  const rows = await db
    .select()
    .from(profiles)
    .where(eq(profiles.stripeSessionId, stripeSessionId))
    .limit(1);
  return rows.length === 0 ? null : toProfileRow(rows[0]);
}

/**
 * Lookup by email, case-insensitive. Uses `lower(email)` to hit the
 * `profiles_email_lower_idx` unique index.
 *
 * Pairs with the anti-hijack logic in `upsertProfile`: email is a
 * user-typed claim, not a verified identity, so we need to surface
 * existing email ownership as a typed error rather than letting the
 * caller silently merge into a stranger's row.
 */
export async function getProfileByEmail(email: string): Promise<ProfileRow | null> {
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0) return null;
  const rows = await db
    .select()
    .from(profiles)
    .where(sql`lower(${profiles.email}) = ${normalized}`)
    .limit(1);
  return rows.length === 0 ? null : toProfileRow(rows[0]);
}

/**
 * Upsert a profile. Used by both premium unlock paths:
 *
 *   - **Crypto**: `upsertProfile({ wallet, premiumSource: 'crypto' })`  - 
 *     creates or updates the wallet-keyed profile on unlock.
 *   - **Fiat**: `upsertProfile({ handle, premiumSource: 'fiat' })`  - 
 *     creates the handle-keyed profile during Stripe checkout, before
 *     the player has connected a wallet.
 *
 * If both `wallet` and `handle` are provided, attempts to match an
 * existing row on wallet first (updating handle in place) so that a
 * previously handle-only profile can pick up a wallet on first connect
 * without creating a duplicate row. Callers performing that "merge"
 * path should look up by handle first via `getProfileByHandle`, then
 * call `upsertProfile` with both.
 *
 * Constraint enforcement (wallet OR handle required) lives in the DB
 * `profiles_wallet_or_handle_required` CHECK. Passing both as null will
 * throw; callers should never do this.
 */
/**
 * `wallet` and `handle` accept `null` so callers can pass through
 * normalized input that may have been emptied out  -  `normalizeIdentity`
 * treats `null`, `undefined`, and empty-string the same.
 *
 * The other three fields are `T | undefined` only (not `| null`): the
 * implementation below collapses undefined into "keep existing", and
 * there's no current need for a caller to explicitly clear a
 * `premiumSource` / `grantedBy` / `reason`. Admin grant audit fields
 * in particular are append-only  -  once recorded, they're part of the
 * audit trail forever. If a future caller ever needs to clear them,
 * the type contract will flag it and we can add the distinction then.
 */
export interface UpsertProfileInput {
  wallet?: string | null;
  handle?: string | null;
  premiumSource?: 'crypto' | 'fiat' | 'admin_grant';
  /** Admin wallet, only for `premiumSource='admin_grant'`. Audit trail. */
  grantedBy?: string;
  /** Operator note, only for `premiumSource='admin_grant'`. */
  reason?: string;
  /**
   * Stripe checkout session id  -  three states:
   *   - `undefined` (omitted)  -  keep existing value on update
   *   - `null`                 -  explicitly clear (crypto re-unlock wipes stale fiat id)
   *   - `string`               -  set to new value (fiat unlock)
   * (where the unlock doesn't produce a `premium_users` row to carry
   * the session id). Persisting it here gives us the same two
   * guarantees the wallet-path fiat unlock already has:
   *   - Audit trail from a DB row back to the exact Stripe session
   *   - Idempotency via the partial unique index on this column,
   *     so a replayed webhook can't double-insert the same session
   */
  stripeSessionId?: string | null;
  /**
   * Email address — same three-state semantics as stripeSessionId:
   *   - `undefined` (omitted)  -  keep existing value on update
   *   - `null`                 -  explicitly clear
   *   - `string`               -  set to new value (will be lowercased)
   *
   * When setting from a just-completed purchase, the caller is
   * responsible for validation (see `lib/email.ts`). The partial
   * unique index `profiles_email_lower_idx` prevents collision with
   * another profile's email; callers should catch the unique-violation
   * from a conflicting email.
   */
  email?: string | null;
}

/**
 * Thrown by `upsertProfile` when the wallet and handle passed in
 * already identify two different existing profile rows. See the note
 * on that function for why the merge itself is deferred to M5-premium-checkout.
 */
export class MergeConflictError extends Error {
  constructor(
    public readonly walletProfileId: number,
    public readonly handleProfileId: number,
  ) {
    super(
      `upsertProfile: wallet and handle point at different rows (${walletProfileId}, ${handleProfileId}); merge deferred`,
    );
    this.name = 'MergeConflictError';
  }
}

/**
 * Thrown by `upsertProfile` when the supplied handle already belongs
 * to a profile owned by a different verified identity (wallet, session,
 * email-verified, or FID). Surfaces the takeover attempt cleanly so the
 * caller (e.g. /api/premium/verify) can return a 409 rather than
 * silently overwriting the victim's row. Verified-identity check is
 * the trust boundary — orphan handle-only profiles remain mergeable
 * by the legacy claim path.
 */
export class HandleTakenError extends Error {
  constructor(
    public readonly profileId: number,
    public readonly handle: string,
  ) {
    super(`upsertProfile: handle '${handle}' already belongs to profile ${profileId}`);
    this.name = 'HandleTakenError';
  }
}

/**
 * Thrown by `upsertProfile` when the supplied email already belongs to
 * a profile owned by a different verified identity. Same trust-boundary
 * rationale as `HandleTakenError`; caller decides whether to retry
 * without the email (crypto path) or reject outright.
 */
export class EmailTakenError extends Error {
  constructor(
    public readonly profileId: number,
    public readonly email: string,
  ) {
    super(`upsertProfile: email '${email}' already belongs to profile ${profileId}`);
    this.name = 'EmailTakenError';
  }
}

/**
 * A profile has a verified identity anchor if someone has already
 * proven ownership via a non-form-input signal. This is the trust
 * boundary that separates "unclaimed profile — merge safely" from
 * "belongs to someone else — refuse to take over".
 *
 *   - `wallet`             → proved by an on-chain event (crypto unlock,
 *                            wallet-link signature flow)
 *   - `stripeSessionId`    → set by the Stripe webhook from a signed
 *                            event payload
 *   - `emailVerifiedAt`    → user clicked a magic link to their inbox
 *   - `farcasterFid`       → Farcaster mini-app connector attested the FID
 *
 * A profile with none of these is "orphan" — legacy handle-only rows,
 * freshly webhook-created email rows awaiting magic-link claim. These
 * remain mergeable under the existing claim model.
 */
function hasVerifiedIdentity(p: ProfileRow): boolean {
  return p.wallet !== null
    || p.stripeSessionId !== null
    || p.emailVerifiedAt !== null
    || p.farcasterFid !== null;
}

/**
 * Normalize a possibly-empty / whitespace-only string to null. Used so
 * `upsertProfile({ handle: '' })` is treated the same as omitting
 * `handle` entirely  -  an empty string is never a valid identity, so
 * accepting it would both bypass the "wallet OR handle required" guard
 * AND fail the lookup paths (since `''` is falsy in the `if (handle)`
 * branches below).
 */
function normalizeIdentity(s: string | null | undefined): string | null {
  if (s == null) return null;
  const trimmed = s.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export async function upsertProfile(input: UpsertProfileInput): Promise<ProfileRow> {
  const walletNorm = normalizeIdentity(input.wallet);
  const wallet = walletNorm ? walletNorm.toLowerCase() : null;
  const handle = normalizeIdentity(input.handle);
  const premiumSource = input.premiumSource ?? null;
  const grantedBy = input.grantedBy ? input.grantedBy.toLowerCase() : null;
  const reason = input.reason ?? null;
  // stripeSessionId distinguishes three states:
  //   undefined (omitted) → keep the existing value on update
  //   null                → explicitly clear (crypto re-unlock wipes a stale fiat session id)
  //   string              → set to new value (fiat unlock)
  // We preserve the raw undefined vs null distinction throughout.
  const stripeSessionId = input.stripeSessionId;
  // email uses the same three-state convention. Lowercase on write so
  // the partial unique index `profiles_email_lower_idx` matches
  // regardless of how the caller cased the input.
  const email =
    input.email === undefined
      ? undefined
      : input.email === null
        ? null
        : input.email.trim().toLowerCase() || null;

  if (wallet === null && handle === null) {
    throw new Error('upsertProfile requires at least one of wallet or handle');
  }

  // Look up all candidate identities before deciding what to do. The
  // three partial unique indexes (wallet / handle / stripeSessionId)
  // mean we can't catch duplicates via `onConflictDoUpdate` against all
  // three columns at once. Looking them up here also lets us detect the
  // cross-row merge case.
  //
  // stripeSessionId matters post-M6-premium-email-anchor: the Stripe
  // webhook pre-creates an email-only profile carrying this session
  // id. When the same buyer later connects a wallet and migration
  // runs, we want to UPDATE that existing row (setting wallet) rather
  // than INSERT a new one — a bare insert would collide on the
  // stripe_session_idx unique index.
  const [byWallet, byHandle, bySession, byEmail] = await Promise.all([
    wallet ? getProfileByWallet(wallet) : Promise.resolve(null),
    handle ? getProfileByHandle(handle) : Promise.resolve(null),
    typeof stripeSessionId === 'string' && stripeSessionId.length > 0
      ? getProfileByStripeSessionId(stripeSessionId)
      : Promise.resolve(null),
    typeof email === 'string' && email.length > 0
      ? getProfileByEmail(email)
      : Promise.resolve(null),
  ]);

  // Cross-row merge detection. Any two of {byWallet, byHandle, bySession,
  // byEmail} pointing at different profile rows is a merge conflict we
  // refuse to silently resolve — the stateless neon-http driver can't
  // run a proper CTE merge, so the options are either (a) half-merge and
  // corrupt identity, or (b) surface a typed error and let the caller
  // decide. We pick (b).
  const candidates = [byWallet, byHandle, bySession, byEmail];
  const seenIds = new Set<number>();
  let conflictA: number | null = null;
  let conflictB: number | null = null;
  for (const c of candidates) {
    if (!c) continue;
    if (seenIds.size > 0 && !seenIds.has(c.id)) {
      conflictA = [...seenIds][0];
      conflictB = c.id;
      break;
    }
    seenIds.add(c.id);
  }
  if (conflictA !== null && conflictB !== null) {
    throw new MergeConflictError(conflictA, conflictB);
  }

  // Trust-boundary guard against identity takeover.
  //
  // The pairwise check above collapses when only ONE of the four
  // candidates is non-null — and that's exactly the takeover case we
  // need to catch. A crypto buyer typing a victim's handle has:
  //   byWallet  = null   (attacker is new to the site)
  //   byHandle  = P_victim (verified wallet)
  //   bySession = null   (crypto path)
  //   byEmail   = null or mismatched
  // All pairs involving a null collapse, so the pairwise loop finds
  // no conflict, and the fall-through merge would overwrite P_victim's
  // wallet with the attacker's. Same shape for byEmail-only takeover.
  //
  // Rule: a weak-signal lookup (byHandle / byEmail) is only a safe
  // merge target if (a) a verified lookup (byWallet / bySession) agrees,
  // or (b) the matched profile has no verified identity of its own
  // (it's an unclaimed / legacy handle-only row).
  const verifiedMatch = byWallet ?? bySession;
  if (!verifiedMatch) {
    if (byHandle && hasVerifiedIdentity(byHandle)) {
      throw new HandleTakenError(byHandle.id, handle ?? '(unknown)');
    }
    if (byEmail && hasVerifiedIdentity(byEmail)) {
      throw new EmailTakenError(byEmail.id, email ?? '(unknown)');
    }
  }

  // Session-id row merge: bySession points at the same row as any
  // populated byWallet/byHandle (guaranteed by the pairwise check
  // above). Use it as the target so the webhook-created email profile
  // picks up a wallet / handle from the migrate call. Don't overwrite
  // the email — captured from the Stripe event, remains the durable
  // claim anchor.
  if (bySession) {
    return updateProfileInPlace(bySession.id, {
      wallet: wallet ?? bySession.wallet,
      handle: handle ?? bySession.handle,
      premiumSource: premiumSource ?? bySession.premiumSource,
      grantedBy: grantedBy ?? bySession.grantedBy,
      reason: reason ?? bySession.reason,
      stripeSessionId: stripeSessionId !== undefined ? stripeSessionId : bySession.stripeSessionId,
      email: email !== undefined ? email : bySession.email,
    });
  }

  // Single-row update. Prefer byWallet (verified) so a returning user
  // without a handle change doesn't adopt an unrelated orphan. Fall
  // through to byHandle / byEmail only when they're orphans (guarded
  // by the trust-boundary check above).
  const existing = byWallet ?? byHandle ?? byEmail;
  if (existing) {
    return updateProfileInPlace(existing.id, {
      wallet: wallet ?? existing.wallet,
      handle: handle ?? existing.handle,
      premiumSource: premiumSource ?? existing.premiumSource,
      grantedBy: grantedBy ?? existing.grantedBy,
      reason: reason ?? existing.reason,
      // !==undefined so null explicitly clears; ?? would treat null as "keep existing"
      stripeSessionId: stripeSessionId !== undefined ? stripeSessionId : existing.stripeSessionId,
      email: email !== undefined ? email : existing.email,
    });
  }

  // Insert-fresh path with TOCTOU protection. Between the parallel
  // lookup above and this insert, a concurrent `upsertProfile` call
  // with the same wallet/handle could race us to the insert and win
  //  -  a bare insert would then throw an unhandled unique constraint
  // violation from one of the two partial unique indexes.
  //
  // `onConflictDoNothing()` targets any unique conflict: if someone
  // inserted first, we get an empty `returning()` array instead of
  // a thrown error. We then re-run the lookup and apply our update
  // against the row the concurrent request created, giving the
  // caller the same "last writer wins" semantics as the no-race
  // path without needing to surface raw DB errors.
  // On insert, `email === undefined` means "don't touch" — send null to
  // the DB so the default (NULL) takes effect. `email === null` also
  // inserts null; a string value inserts as-is (already lowercased).
  const insertedRows = await db
    .insert(profiles)
    .values({
      wallet,
      handle,
      premiumSource,
      grantedBy,
      reason,
      stripeSessionId,
      email: email === undefined ? null : email,
    })
    .onConflictDoNothing()
    .returning();

  if (insertedRows.length > 0) {
    return toProfileRow(insertedRows[0]);
  }

  // Race: a concurrent upsert created the row we wanted to insert.
  // Re-query and update in place. We intentionally do NOT recurse
  // into `upsertProfile`  -  recursion would double the lookup + risk
  // re-entering the merge-conflict branch if the race winner happened
  // to combine wallet+handle differently than we expected.
  //
  // Re-query ALL FOUR candidate keys. The critical addition is byEmail:
  // if the insert collided specifically on `profiles_email_lower_idx`
  // (because another profile already owns this email), the other
  // lookups all miss and the old code would throw a generic "not
  // findable" error. Surface the email collision explicitly so the
  // caller (crypto verify route) can retry without email.
  const [retryByWallet, retryByHandle, retryBySession, retryByEmail] = await Promise.all([
    wallet ? getProfileByWallet(wallet) : Promise.resolve(null),
    handle ? getProfileByHandle(handle) : Promise.resolve(null),
    typeof stripeSessionId === 'string' && stripeSessionId.length > 0
      ? getProfileByStripeSessionId(stripeSessionId)
      : Promise.resolve(null),
    typeof email === 'string' && email.length > 0
      ? getProfileByEmail(email)
      : Promise.resolve(null),
  ]);
  // If the insert failed solely because this email belongs to another
  // profile (no match on wallet/handle/session), throw the typed
  // EmailTakenError so the caller retries without email rather than
  // seeing an opaque internal error.
  if (
    !retryByWallet && !retryByHandle && !retryBySession && retryByEmail
  ) {
    throw new EmailTakenError(retryByEmail.id, email ?? '(unknown)');
  }
  const raceWinner = retryByWallet ?? retryByHandle ?? retryBySession ?? retryByEmail;
  if (!raceWinner) {
    throw new Error(
      'upsertProfile: insert rejected by unique constraint but row not findable on re-query',
    );
  }
  // Check for merge-conflict across the race: if the concurrent
  // insert landed with one identity and we wanted the other, we'd
  // still hit the cross-row merge case we already guard above.
  if (
    retryByWallet &&
    retryByHandle &&
    retryByWallet.id !== retryByHandle.id
  ) {
    throw new MergeConflictError(retryByWallet.id, retryByHandle.id);
  }
  // Same trust boundary as the primary path: don't let a race-recovery
  // weak-signal match take over a profile with verified identity.
  const retryVerified = retryByWallet ?? retryBySession;
  if (!retryVerified) {
    if (retryByHandle && hasVerifiedIdentity(retryByHandle)) {
      throw new HandleTakenError(retryByHandle.id, handle ?? '(unknown)');
    }
    if (retryByEmail && hasVerifiedIdentity(retryByEmail)) {
      throw new EmailTakenError(retryByEmail.id, email ?? '(unknown)');
    }
  }

  return updateProfileInPlace(raceWinner.id, {
    wallet: wallet ?? raceWinner.wallet,
    handle: handle ?? raceWinner.handle,
    premiumSource: premiumSource ?? raceWinner.premiumSource,
    grantedBy: grantedBy ?? raceWinner.grantedBy,
    reason: reason ?? raceWinner.reason,
    stripeSessionId: stripeSessionId !== undefined ? stripeSessionId : raceWinner.stripeSessionId,
    email: email !== undefined ? email : raceWinner.email,
  });
}

/**
 * Shared "UPDATE profiles SET ... RETURNING *" step used by both the
 * normal update path and the race-recovery path in `upsertProfile`.
 */
async function updateProfileInPlace(
  id: number,
  patch: {
    wallet: string | null;
    handle: string | null;
    premiumSource: ProfileRow['premiumSource'];
    grantedBy: string | null;
    reason: string | null;
    stripeSessionId: string | null;
    email: string | null;
  },
): Promise<ProfileRow> {
  const updatedRows = await db
    .update(profiles)
    .set({
      wallet: patch.wallet,
      handle: patch.handle,
      premiumSource: patch.premiumSource,
      grantedBy: patch.grantedBy,
      reason: patch.reason,
      stripeSessionId: patch.stripeSessionId,
      email: patch.email,
      updatedAt: new Date(),
    })
    .where(eq(profiles.id, id))
    .returning();
  // Empty `returning()` means the row we tried to update was
  // concurrently deleted between the lookup and this write. The
  // race-recovery path in upsertProfile is the most likely caller
  // to hit this; surface a named error rather than letting the
  // destructure blow up as `Cannot read properties of undefined`.
  if (updatedRows.length === 0) {
    throw new Error(
      `updateProfileInPlace: profile ${id} was concurrently deleted`,
    );
  }
  return toProfileRow(updatedRows[0]);
}

/**
 * Admin premium grant  -  comp premium to a wallet or a handle with no
 * burn, no tx, no Stripe charge. Used by operators from /admin to
 * resolve support issues, reward contributors, hand out comps for
 * Farcaster giveaways, etc.
 *
 * Two identity modes:
 *   - `{ wallet }`  -  inserts a `premium_users` row with `source='admin_grant'`,
 *     `txHash=null`, `grantedBy`, and an optional `reason`. The wallet
 *     immediately reads as premium from `/api/premium/[wallet]`.
 *   - `{ handle }`  -  upserts a `profiles` row with `premium_source='admin_grant'`
 *     and no wallet. The handle becomes premium via the profiles-table
 *     path (wiring up in M5-premium-checkout). For now this creates the profile row so
 *     the grant is recorded even before the M5-premium-checkout check-path lands.
 *
 * Both modes are idempotent: re-granting the same wallet/handle just
 * updates the existing row.
 *
 * Caller is responsible for admin authentication  -  this function does
 * NOT check the allowlist. The `/api/admin/grant-premium` route guards
 * via `requireAdminWallet()` before calling here.
 */
export interface GrantPremiumInput {
  wallet?: string | null;
  handle?: string | null;
  /** Admin wallet performing the grant  -  stored for audit. */
  grantedBy: string;
  /** Optional free-form note (max 200 chars). */
  reason?: string | null;
}

export type GrantPremiumResult =
  | { kind: 'wallet'; wallet: string }
  | { kind: 'handle'; profileId: number; handle: string };

export async function grantPremium(input: GrantPremiumInput): Promise<GrantPremiumResult> {
  const wallet = normalizeIdentity(input.wallet);
  const handle = normalizeIdentity(input.handle);
  const grantedBy = input.grantedBy.toLowerCase();
  const reason = input.reason?.slice(0, 200) ?? null;

  if (wallet === null && handle === null) {
    throw new Error('grantPremium requires wallet or handle');
  }
  if (wallet !== null && handle !== null) {
    throw new Error('grantPremium takes exactly one of wallet or handle, not both');
  }

  if (wallet !== null) {
    const normalizedWallet = wallet.toLowerCase();
    await db
      .insert(premiumUsers)
      .values({
        wallet: normalizedWallet,
        txHash: null,
        source: 'admin_grant',
        grantedBy,
        reason,
      })
      .onConflictDoUpdate({
        target: premiumUsers.wallet,
        set: {
          // Explicitly null txHash on conflict  -  if this wallet
          // previously paid with crypto, its tx_hash is stale now
          // that source flips to 'admin_grant'. Leaving the old
          // hash would leave the audit row internally inconsistent
          // (claims to be an admin grant, still references a burn tx).
          txHash: null,
          source: 'admin_grant',
          grantedBy,
          reason,
          unlockedAt: new Date(),
        },
      });
    return { kind: 'wallet', wallet: normalizedWallet };
  }

  // Handle path. An admin has explicitly named this handle, so we
  // intentionally do NOT round-trip through `upsertProfile` — that
  // function's trust-boundary guard treats any handle match whose
  // profile carries a verified identity anchor (verified email,
  // Stripe session, Farcaster fid) as an attempted takeover and
  // throws HandleTakenError. That guard is correct for user-facing
  // identity binding, but irrelevant here: the admin isn't claiming
  // identity, they're setting premium_source on the profile that
  // already owns the handle. Before this split, granting premium via
  // the Users tab to any profile with a verified email 500'd.
  //
  // Note: the game's premium check currently only reads from
  // premium_users (keyed on wallet). Handle-only premium becomes
  // effective when M5-premium-checkout wires the leaderboard/premium
  // reads through profiles. The grant is recorded now so the audit
  // trail is intact.
  const normalizedHandle = handle as string;
  const existing = await getProfileByHandle(normalizedHandle);
  if (existing) {
    const updated = await updateProfileInPlace(existing.id, {
      wallet: existing.wallet,
      handle: existing.handle,
      premiumSource: 'admin_grant',
      grantedBy,
      reason,
      stripeSessionId: existing.stripeSessionId,
      email: existing.email,
    });
    return { kind: 'handle', profileId: updated.id, handle: normalizedHandle };
  }

  // Handle doesn't belong to any profile yet — insert a fresh
  // handle-only row so the grant is audit-attributable. `onConflictDoNothing`
  // guards the narrow race where another writer claims this handle
  // between the lookup above and this insert.
  const inserted = await db
    .insert(profiles)
    .values({
      handle: normalizedHandle,
      premiumSource: 'admin_grant',
      grantedBy,
      reason,
    })
    .onConflictDoNothing()
    .returning();
  if (inserted.length > 0) {
    return { kind: 'handle', profileId: inserted[0].id, handle: normalizedHandle };
  }

  // Race: someone claimed the handle under us. Re-fetch and update in
  // place so the admin grant still lands on whichever profile owns it.
  const raceWinner = await getProfileByHandle(normalizedHandle);
  if (!raceWinner) {
    throw new Error(
      'grantPremium: handle insert rejected but row not findable on re-query',
    );
  }
  const finalUpdate = await updateProfileInPlace(raceWinner.id, {
    wallet: raceWinner.wallet,
    handle: raceWinner.handle,
    premiumSource: 'admin_grant',
    grantedBy,
    reason,
    stripeSessionId: raceWinner.stripeSessionId,
    email: raceWinner.email,
  });
  return { kind: 'handle', profileId: finalUpdate.id, handle: normalizedHandle };
}

/**
 * One row in the admin grant audit list. Grants live in two different
 * tables depending on identity kind:
 *   - `premium_users`  -  grant-by-wallet path
 *   - `profiles`  -  grant-by-handle path (no wallet, M5-premium-checkout-facing)
 *
 * The discriminated `identity` field lets the audit UI render both
 * without the client needing to know which table each row came from.
 * Both branches carry `grantedBy` + `reason` (wallet branch from
 * `premium_users`, handle branch from `profiles`) so the audit is
 * fully attributable regardless of which identity path was used.
 */
export interface PremiumGrantRow {
  identity: { kind: 'wallet'; wallet: string } | { kind: 'handle'; handle: string };
  unlockedAt: Date;
  source: string;
  grantedBy: string | null;
  reason: string | null;
}

/**
 * Recent admin grants for the `/admin` grant tab. Unions the two
 * storage sources, filters to `source='admin_grant'` so paid unlocks
 * don't clutter the list, and returns rows newest-first. Uses two
 * DB queries rather than a SQL UNION so each side can stay on its
 * own Drizzle builder without raw SQL.
 */
export async function getRecentPremiumGrants(limit = 50): Promise<PremiumGrantRow[]> {
  const [walletRows, handleRows] = await Promise.all([
    db
      .select({
        wallet: premiumUsers.wallet,
        unlockedAt: premiumUsers.unlockedAt,
        source: premiumUsers.source,
        grantedBy: premiumUsers.grantedBy,
        reason: premiumUsers.reason,
      })
      .from(premiumUsers)
      .where(eq(premiumUsers.source, 'admin_grant'))
      .orderBy(sql`${premiumUsers.unlockedAt} DESC`)
      .limit(limit),
    db
      .select({
        handle: profiles.handle,
        unlockedAt: profiles.updatedAt,
        grantedBy: profiles.grantedBy,
        reason: profiles.reason,
      })
      .from(profiles)
      .where(
        and(eq(profiles.premiumSource, 'admin_grant'), isNotNull(profiles.handle)),
      )
      .orderBy(sql`${profiles.updatedAt} DESC`)
      .limit(limit),
  ]);

  const merged: PremiumGrantRow[] = [
    ...walletRows.map(
      (r): PremiumGrantRow => ({
        identity: { kind: 'wallet', wallet: r.wallet },
        unlockedAt: r.unlockedAt,
        source: r.source,
        grantedBy: r.grantedBy,
        reason: r.reason,
      }),
    ),
    ...handleRows
      .filter(
        (r): r is {
          handle: string;
          unlockedAt: Date;
          grantedBy: string | null;
          reason: string | null;
        } => r.handle !== null,
      )
      .map(
        (r): PremiumGrantRow => ({
          identity: { kind: 'handle', handle: r.handle },
          unlockedAt: r.unlockedAt,
          source: 'admin_grant',
          grantedBy: r.grantedBy,
          reason: r.reason,
        }),
      ),
  ];

  merged.sort((a, b) => b.unlockedAt.getTime() - a.unlockedAt.getTime());
  return merged.slice(0, limit);
}

/**
 * Revoke a previously-granted premium entitlement. Clears both storage
 * paths so a wallet+handle profile can't hold onto premium via the
 * half we forgot. Idempotent — a second call when nothing is set
 * resolves to a no-op.
 */
export async function revokePremiumForProfile(profileId: number): Promise<void> {
  // Fetch the profile so we know the wallet (if any) to clean up
  // premium_users alongside profiles.premium_source.
  const [profile] = await db
    .select({ wallet: profiles.wallet })
    .from(profiles)
    .where(eq(profiles.id, profileId))
    .limit(1);
  if (!profile) return;

  await Promise.all([
    db
      .update(profiles)
      .set({ premiumSource: null, grantedBy: null, reason: null })
      .where(eq(profiles.id, profileId)),
    profile.wallet
      ? db.delete(premiumUsers).where(eq(premiumUsers.wallet, profile.wallet))
      : Promise.resolve(),
  ]);
}

/**
 * Admin-initiated profile edit. Optional fields — omit to leave
 * untouched, pass `null` to clear. Returns `false` when the handle or
 * email would collide with another profile (unique constraint), true
 * on success. Caller is responsible for admin auth; this function
 * does NOT check the allowlist.
 */
export interface UpdateAdminProfileInput {
  id: number;
  handle?: string | null;
  email?: string | null;
}

export async function updateAdminProfile(
  input: UpdateAdminProfileInput,
): Promise<{ ok: true } | { ok: false; reason: 'conflict' | 'not_found' }> {
  const patch: Record<string, string | null | Date> = {};
  if (input.handle !== undefined) {
    patch.handle = input.handle ? input.handle.trim().toLowerCase() : null;
  }
  if (input.email !== undefined) {
    patch.email = input.email ? input.email.trim().toLowerCase() : null;
  }
  if (Object.keys(patch).length === 0) return { ok: true };
  patch.updatedAt = new Date();

  try {
    const result = await db
      .update(profiles)
      .set(patch)
      .where(eq(profiles.id, input.id))
      .returning({ id: profiles.id });
    if (result.length === 0) return { ok: false, reason: 'not_found' };
    return { ok: true };
  } catch (err) {
    // Postgres unique-violation SQLSTATE 23505 → a handle or email that
    // another profile already owns. Translate to a structured result so
    // the route can return 409 without leaking driver internals.
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('23505')) return { ok: false, reason: 'conflict' };
    throw err;
  }
}

/**
 * Admin-initiated profile delete. Preserves solves and wordmark rows
 * by nulling their `profile_id` references (so cumulative totals on
 * the leaderboard don't vanish — anonymous solves still count toward
 * the daily board) before removing the profile itself. Also clears
 * the matching `premium_users` row when the profile carried a wallet.
 *
 * Returns `false` if no row exists for the id — safe to call twice.
 */
export async function deleteAdminProfile(profileId: number): Promise<boolean> {
  // Single-statement atomic delete via data-modifying CTEs.
  // Neon-http can't open an interactive transaction (stateless HTTP
  // driver), but one SQL statement is an implicit server
  // transaction: all CTEs run against the statement-start MVCC
  // snapshot and commit or roll back together.
  //
  // The previous implementation issued five separate `db.execute`
  // calls; if the final `DELETE FROM profiles` threw, wordmarks and
  // streaks had already committed on prior HTTP round-trips and the
  // profile row survived — a permanent data-integrity split that
  // admin retry couldn't fix (the foreign children were gone).
  //
  // Per-table strategy differs:
  //   - solves: null out profile_id. Rows stay alive under anonymous
  //     attribution so the daily leaderboard totals don't shift.
  //   - wordmarks: DELETE outright. A naive null-out would violate
  //     the `wordmarks_identity_required` CHECK on any handle-only
  //     or email-auth holder — their rows carry profile_id but no
  //     wallet, so clearing profile_id leaves nothing to satisfy
  //     the "at least one identity" constraint AND collapses the
  //     generated `player_key` column to NULL. Wordmarks are
  //     per-owner achievements; deleting the user deletes them.
  //   - streaks: DELETE outright. Same reasoning — a streak with no
  //     owner has no meaning and some rows are profile-only.
  //   - premium_users: DELETE the matching wallet row. The subselect
  //     reads `profiles.wallet` from the shared pre-modification
  //     snapshot, so it works correctly even though the main query
  //     deletes the profile row in the same statement.
  const rows = await db.execute<{ id: number }>(sql`
    WITH
      upd_solves AS (
        UPDATE solves SET profile_id = NULL
        WHERE profile_id = ${profileId}
        RETURNING 1
      ),
      del_wordmarks AS (
        DELETE FROM wordmarks
        WHERE profile_id = ${profileId}
        RETURNING 1
      ),
      del_streaks AS (
        DELETE FROM streaks
        WHERE profile_id = ${profileId}
        RETURNING 1
      ),
      del_premium AS (
        DELETE FROM premium_users
        WHERE wallet = (SELECT wallet FROM profiles WHERE id = ${profileId})
        RETURNING 1
      )
    DELETE FROM profiles
    WHERE id = ${profileId}
    RETURNING id
  `);
  const resolved = Array.isArray(rows) ? rows : (rows.rows ?? []);
  return resolved.length > 0;
}

/**
 * Record a paid premium unlock from the crypto path. Called by
 * `/api/premium/verify` after the server independently confirms the
 * USDC payment on-chain. `word_burned` stays null: only sales made
 * before M6-one-premium swapped to $WORD. Idempotent
 * on wallet  -  a replayed verify re-runs the same upsert with the same
 * txHash and ends up at identical state.
 */
export interface RecordCryptoUnlockInput {
  wallet: string;
  txHash: string;
  /** USDC pulled on-chain (6-decimal units). Serialized to the
   *  numeric(20,6) column as a decimal string. */
  usdcAmount: bigint;
  /**
   * Optional handle the player chose in the inline crypto unlock form.
   * Required by the UI when no profile exists for this wallet (so we
   * have a second identity anchor alongside the wallet); null / omitted
   * if the player already has a profile and no new handle was collected.
   * Already passed through `validateUsername` at the caller.
   */
  handle?: string | null;
  /**
   * Optional email the player typed into the inline crypto unlock form.
   * Stored both on `premium_users.email` (transaction snapshot) and on
   * `profiles.email` (durable identity anchor for later magic-link
   * sign-in). Validated at the caller.
   */
  email?: string | null;
}

/**
 * Look up the current `premium_users` row for a wallet. Returns null if
 * none exists. Used by:
 *
 *   - **Stripe webhook**: short-circuit before opening a new on-chain
 *     escrow — if the wallet is already premium (prior crypto unlock,
 *     admin grant, or earlier fiat), pulling more $WORD from the
 *     stockpile would lock funds with no DB trace, since
 *     `onConflictDoNothing` on the insert would drop the new row.
 *
 *   - **Escrow-sync cron**: distinguish "incomplete fiat row from THIS
 *     session" (safe to retry) from "row belongs to a different
 *     premium path" (drop the retry). The caller compares
 *     `externalId` against `keccak256(stripeSessionId)`.
 */
export async function getPremiumRowByWallet(wallet: string): Promise<{
  wallet: string;
  source: string;
  unlockedAt: Date;
  externalId: string | null;
  escrowStatus: string | null;
} | null> {
  // Raw SQL, see "Drizzle wallet-eq drift" in README Code Style.
  const result = await db.execute<{
    wallet: string;
    source: string;
    unlockedAt: Date | string;
    externalId: string | null;
    escrowStatus: string | null;
  }>(sql`
    SELECT
      wallet,
      source,
      unlocked_at    AS "unlockedAt",
      external_id    AS "externalId",
      escrow_status  AS "escrowStatus"
    FROM premium_users
    WHERE wallet = ${wallet.toLowerCase()}::text
    LIMIT 1
  `);
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  const row = rows[0];
  return row ? { ...row, unlockedAt: new Date(row.unlockedAt) } : null;
}

export async function recordCryptoUnlock(input: RecordCryptoUnlockInput): Promise<void> {
  const normalized = input.wallet.toLowerCase();
  // USDC is 6-decimal, so convert the integer unit count back to a
  // dollar-precision decimal string for the numeric(20, 6) column.
  // Explicit string representation avoids JS number precision loss.
  const usdcDecimal = formatUsdc6(input.usdcAmount);
  // Optional email snapshot from the inline unlock form. Lowercased so
  // later lookups (magic-link signup, admin search) don't need a case
  // fold at read time. `undefined` means the caller didn't collect one
  // this time — on a re-unlock we don't want to clobber a previously
  // captured email, so treat it as "keep existing" via COALESCE below.
  const emailValue = normalizeIdentity(input.email)?.toLowerCase() ?? null;
  await db
    .insert(premiumUsers)
    .values({
      wallet: normalized,
      txHash: input.txHash,
      source: 'crypto',
      grantedBy: null,
      reason: null,
      stripeSessionId: null,
      usdcAmount: usdcDecimal,
      wordBurned: null,
      escrowStatus: null,
      escrowOpenTx: null,
      escrowBurnTx: null,
      externalId: null,
      email: emailValue,
    })
    .onConflictDoUpdate({
      target: premiumUsers.wallet,
      set: {
        txHash: input.txHash,
        source: 'crypto',
        grantedBy: null,
        reason: null,
        // Explicitly null stripeSessionId on conflict  -  if this wallet
        // previously paid via fiat, its session id is stale now that
        // source flips to 'crypto'. Leaving the old id would leave the
        // row internally inconsistent (claims to be a crypto unlock,
        // still references a Stripe session). Matches the existing
        // txHash / grantedBy / reason clearing pattern above.
        stripeSessionId: null,
        usdcAmount: usdcDecimal,
        // Re-checking an older on-chain burn must not erase its record.
        wordBurned: sql`CASE WHEN lower(${premiumUsers.txHash}) = lower(excluded.tx_hash) THEN ${premiumUsers.wordBurned} END`,
        escrowStatus: null,
        escrowOpenTx: null,
        escrowBurnTx: null,
        externalId: null,
        // COALESCE: new email wins when provided, else keep whatever the
        // wallet already had (e.g. an email captured by a prior fiat
        // attempt that later got overwritten by a crypto re-unlock).
        email: sql`COALESCE(excluded.email, ${premiumUsers.email})`,
        // Checking the same payment again keeps its original sale date.
        unlockedAt: sql`CASE WHEN lower(${premiumUsers.txHash}) = lower(excluded.tx_hash) THEN ${premiumUsers.unlockedAt} ELSE excluded.unlocked_at END`,
      },
    });

  // Mirror into profiles so the leaderboard / archive reads can eventually
  // resolve premium status by handle as well. Intentionally a fire-and-
  // forget pattern from the caller's point of view  -  if the profile
  // upsert races another writer, the error is surfaced here and retried
  // at the verify endpoint level, not silently swallowed.
  // Explicitly null stripeSessionId so a user who previously paid via
  // fiat doesn't retain the stale Stripe session id on their profile row
  // after re-unlocking via crypto  -  mirrors the same clearing done on
  // the premium_users row above.
  //
  // Handle and email pass through with the "keep existing" semantics of
  // upsertProfile — omitted (undefined) when the caller didn't collect
  // them so we don't clobber values from a previous run.
  await upsertProfile({
    wallet: normalized,
    premiumSource: 'crypto',
    stripeSessionId: null,
    handle: normalizeIdentity(input.handle) ?? undefined,
    email: emailValue ?? undefined,
  });
}

/**
 * Record a paid premium unlock from the fiat path (Stripe checkout).
 * Called by the `checkout.session.completed` webhook after signature
 * verification. `stripeSessionId` is the idempotency key  -  a replayed
 * webhook matches the partial unique index on `stripe_session_id` and
 * no-ops instead of double-granting.
 *
 * Both `wallet` and `handle` are optional here but at least one must be
 * present (validated at the caller). If a wallet is present the grant
 * lands in `premium_users` keyed on that wallet; if only a handle is
 * present it lands in `profiles` with `premium_source='fiat'` and the
 * wallet-keyed read path will pick it up once the player connects.
 */
export interface RecordFiatUnlockInput {
  stripeSessionId: string;
  wallet?: string | null;
  handle?: string | null;
  /** keccak256(stripeSessionId). How the webhook's duplicate-payment
   *  guard and the hourly reconcile recognise their own session. */
  externalId?: string | null;
  /** What Stripe actually charged. Stored in dollars in `usdc_amount`
   *  so revenue uses the real price of each sale. */
  amountCents?: number | null;
  /**
   * Profile the buyer was signed in to when they paid, for a purchase
   * with no wallet. Must come from the session binding, never from an
   * email or anything else typed at checkout.
   */
  signedInProfileId?: number | null;
  /**
   * Email from `session.customer_details.email`. Stripe collects email
   * on every checkout, so this is effectively required on the fiat
   * path — kept optional in the type only so a test fixture can skip
   * it. Stored on `premium_users.email` as a transaction snapshot and
   * on `profiles.email` as the durable claim anchor.
   */
  email?: string | null;
}

export async function recordFiatUnlock(input: RecordFiatUnlockInput): Promise<void> {
  const wallet = normalizeIdentity(input.wallet);
  const handle = normalizeIdentity(input.handle);
  const emailValue = normalizeIdentity(input.email)?.toLowerCase() ?? null;
  // Email OR wallet OR handle: at least one identity anchor required.
  // Email is the new durable claim anchor for anonymous Stripe buyers,
  // so a fiat unlock without wallet / handle is legitimate as long as
  // email is present.
  if (!wallet && !handle && !emailValue) {
    throw new Error('recordFiatUnlock requires at least one of wallet, handle, or email');
  }

  if (wallet) {
    const normalizedWallet = wallet.toLowerCase();
    // Wallet path: wallet IS the primary key, so wallet-keyed idempotency
    // is guaranteed by onConflictDoUpdate alone. We do NOT store the
    // stripeSessionId on this row  -  that column exists for handle-only
    // fiat buyers who have no wallet PK to anchor their row. Storing it
    // here would create a unique-index conflict on the stripe_session_idx
    // when a second wallet tries to migrate from the same session (e.g.
    // the buyer disconnects wallet A and connects wallet B). The audit
    // trail for wallet-path fiat purchases is in the profiles row written
    // below, which always carries the stripe_session_id.
    // On a webhook replay, COALESCE fills gaps and never overwrites. The
    // WHERE clause keeps a card payment from touching a crypto or
    // admin_grant row; the webhook's own guard already prevents it.
    const amount = input.amountCents != null ? (input.amountCents / 100).toFixed(2) : null;
    await db
      .insert(premiumUsers)
      .values({
        wallet: normalizedWallet,
        txHash: null,
        source: 'fiat',
        grantedBy: null,
        reason: null,
        stripeSessionId: null,
        externalId: input.externalId ?? null,
        usdcAmount: amount,
        email: emailValue,
      })
      .onConflictDoUpdate({
        target: premiumUsers.wallet,
        set: {
          externalId: sql`COALESCE(${premiumUsers.externalId}, excluded.external_id)`,
          usdcAmount: sql`COALESCE(${premiumUsers.usdcAmount}, excluded.usdc_amount)`,
          // Backfill a missing email (e.g. pre-M6 fiat row re-settled by
          // a later webhook replay). Never clobber an existing email —
          // the first capture is the receipt-of-record address.
          email: sql`COALESCE(${premiumUsers.email}, excluded.email)`,
        },
        setWhere: sql`${premiumUsers.source} = 'fiat'`,
      });
  }

  // Persist the stripe session id on the profile row. For wallet-path
  // fiat unlocks this is the ONLY place the session id lives (we don't
  // store it on premium_users for the wallet path  -  see comment above).
  // For handle-only fiat buyers, profiles is the sole identity row.
  // The partial unique index on profiles.stripe_session_id gives
  // idempotency: a replayed webhook updates in place rather than
  // inserting a duplicate.
  // upsertProfile is supplementary audit  -  premium access is already
  // granted via the premium_users row above (wallet path) or the session
  // key (no-wallet path). A profile write failure must NOT propagate: if it
  // did, the migrate route's catch block would restore the session key even
  // though the premium_users insert already committed, allowing a second
  // wallet to claim the same session and create a double-grant.
  // Anonymous-with-email case (no wallet, no handle).
  //
  // SECURITY: we MUST NOT stamp a new stripeSessionId onto an existing
  // email-owned profile here. The email is unverified — Stripe only
  // saw it once on a checkout form. If an attacker pays $6 using a
  // victim's email, stamping the session id on the victim's profile
  // would let the attacker later connect their own wallet via
  // /api/premium/migrate and have upsertProfile's bySession lookup
  // silently rewire the victim's wallet to the attacker's. See
  // Bugbot finding on commit c248e8c.
  //
  // Safe behavior: only attribute this purchase to a profile if we
  // CREATE one fresh. If the email already owns a profile, the
  // purchase is orphaned — session KV still grants premium on the
  // buyer's current device, and an admin can reconcile manually.
  // Future work: a magic-link-to-claim flow where the real email
  // owner explicitly links an orphaned purchase after verifying.
  if (!wallet && !handle && emailValue) {
    // Signed-in buyer: attach the purchase to the account they were
    // using. This is the buyer's own session, not the unverified email,
    // so the warning above does not apply.
    if (input.signedInProfileId != null) {
      const attached = await db
        .update(profiles)
        .set({
          premiumSource: 'fiat',
          stripeSessionId: input.stripeSessionId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(profiles.id, input.signedInProfileId),
            isNull(profiles.wallet),
            // Never replace a different purchase that landed first.
            or(
              isNull(profiles.premiumSource),
              eq(profiles.stripeSessionId, input.stripeSessionId),
            ),
          ),
        )
        .returning({ id: profiles.id });
      if (attached.length > 0) return;

      const account = await getProfilePurchase({ id: input.signedInProfileId });
      if (account) {
        const row = account.wallet ? await getPremiumRowByWallet(account.wallet) : null;
        const hasOtherPurchase =
          (account.premiumSource && account.stripeSessionId !== input.stripeSessionId) ||
          (row && row.externalId !== input.externalId);
        if (account.wallet && !hasOtherPurchase) {
          // They linked a wallet after the caller looked them up. This
          // writes the wallet row before the account, so a failure leaves
          // the sale unrecorded and the hourly Stripe check picks it up.
          await recordFiatUnlock({ ...input, wallet: account.wallet, signedInProfileId: null });
          return;
        }
        // Left unrecorded on purpose: the hourly Stripe check reports it
        // until someone refunds it.
        console.warn('[recordFiatUnlock] account already premium, manual refund required', {
          profileId: input.signedInProfileId,
          stripeSessionId: input.stripeSessionId,
        });
        return;
      }
    }
    try {
      const inserted = await db
        .insert(profiles)
        .values({
          email: emailValue,
          emailVerifiedAt: null, // Stripe email is unverified until a magic-link click
          premiumSource: 'fiat',
          stripeSessionId: input.stripeSessionId,
          updatedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning();
      if (inserted.length === 0) {
        // Email already owns a profile — by design we don't touch it.
        // The caller (webhook) still has the session KV grant, so the
        // buyer's current browser keeps premium. The DB has no profile-
        // level trace of this purchase until a follow-up claim flow
        // ships.
        console.warn(
          '[recordFiatUnlock] email already owns a profile — purchase orphaned at profile level (session KV still grants premium)',
          { stripeSessionId: input.stripeSessionId, email: emailValue },
        );
      }
    } catch (err) {
      console.error(
        '[recordFiatUnlock] email-only profile insert failed (non-fatal, session KV still gates premium)',
        err,
      );
    }
    return;
  }

  // The card email only fills a blank. It is unverified, and replacing
  // the address someone signs in with would lock them out.
  const current = wallet ? await getProfileByWallet(wallet) : null;
  await upsertProfile({
    wallet: wallet ?? undefined,
    handle: handle ?? undefined,
    premiumSource: 'fiat',
    stripeSessionId: input.stripeSessionId,
    email: current?.email ? undefined : (emailValue ?? undefined),
  }).catch((err) => {
    console.error('[recordFiatUnlock] upsertProfile failed (non-fatal, premium_users row committed)', err);
  });
}

/**
 * Solve-timing read. Returns both the load time and the Start time for
 * this session's puzzle row. The solve route prefers started_at and
 * falls back to loaded_at when it's null (direct POST, or a row that
 * pre-dates the Start gate).
 */
export async function getPuzzleLoadAndStart(
  sessionId: string,
  dayNumber: number,
): Promise<{ loadedAt: Date; startedAt: Date | null } | null> {
  const rows = await db
    .select({
      loadedAt: puzzleLoads.loadedAt,
      startedAt: puzzleLoads.startedAt,
    })
    .from(puzzleLoads)
    .innerJoin(puzzles, eq(puzzleLoads.puzzleId, puzzles.id))
    .where(and(eq(puzzleLoads.sessionId, sessionId), eq(puzzles.dayNumber, dayNumber)))
    .limit(1);
  if (rows.length === 0) return null;
  return {
    loadedAt: new Date(rows[0].loadedAt),
    startedAt: rows[0].startedAt ? new Date(rows[0].startedAt) : null,
  };
}

/**
 * Read the current `started_at` (if any) for a (session, puzzle) pair,
 * addressed by dayNumber. Used by SSR + archive puzzle loads to decide
 * whether to show the Start gate or render the puzzle as already-in-
 * progress (timer running from the stored start).
 *
 * Delegates to getPuzzleLoadAndStart so both callers share a single
 * query shape — schema/join changes land in one place.
 */
export async function getPuzzleStartedAt(
  sessionId: string,
  dayNumber: number,
): Promise<Date | null> {
  const result = await getPuzzleLoadAndStart(sessionId, dayNumber);
  return result?.startedAt ?? null;
}

/**
 * First-Start-wins. Stamps started_at = NOW() on the puzzle_loads row
 * for this (session, puzzle) pair iff started_at is still NULL. Returns
 * the authoritative started_at after the write (either the fresh
 * stamp, or the pre-existing one on a replay).
 *
 * Upserts the row with started_at pre-populated when no puzzle_loads
 * row exists yet. That covers a direct /api/puzzle/start POST that
 * bypassed the SSR page — still rare, but the game shouldn't silently
 * write no row and leave solve timing broken if it happens.
 */
export async function markPuzzleStarted(
  sessionId: string,
  puzzleId: number,
): Promise<Date> {
  // UPDATE first — the common path (row already exists from
  // recordPuzzleLoad). COALESCE keeps started_at immutable after the
  // first stamp: subsequent calls read back the original value.
  const updated = await db
    .update(puzzleLoads)
    .set({ startedAt: sql`COALESCE(${puzzleLoads.startedAt}, NOW())` })
    .where(
      and(
        eq(puzzleLoads.sessionId, sessionId),
        eq(puzzleLoads.puzzleId, puzzleId),
      ),
    )
    .returning({ startedAt: puzzleLoads.startedAt });

  if (updated.length > 0 && updated[0].startedAt != null) {
    return new Date(updated[0].startedAt);
  }

  // No row existed — insert one with started_at populated. Use
  // onConflictDoUpdate with the same COALESCE guard so a parallel
  // recordPuzzleLoad (which sets started_at=null) inserting first
  // doesn't steal the Start stamp.
  const inserted = await db
    .insert(puzzleLoads)
    .values({ sessionId, puzzleId, startedAt: sql`NOW()` })
    .onConflictDoUpdate({
      target: [puzzleLoads.sessionId, puzzleLoads.puzzleId],
      set: { startedAt: sql`COALESCE(${puzzleLoads.startedAt}, NOW())` },
    })
    .returning({ startedAt: puzzleLoads.startedAt });

  if (inserted.length === 0 || inserted[0].startedAt == null) {
    throw new Error('markPuzzleStarted: failed to persist started_at');
  }
  return new Date(inserted[0].startedAt);
}

// ─── Magic link auth ─────────────────────────────────────────────────────────

import { createHash, randomBytes } from 'crypto';

const MAGIC_LINK_TTL_MS = 15 * 60 * 1000; // 15 minutes
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const RATE_LIMIT_MAX = 5;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Generate a magic link token for the given email. Returns the raw
 * token to embed in the link URL; stores only the SHA-256 hash.
 * Rate-limited to 5 requests per email per hour.
 */
export async function createMagicLink(
  email: string,
): Promise<{ token: string } | { error: string }> {
  const normalized = email.toLowerCase().trim();
  const since = new Date(Date.now() - RATE_LIMIT_WINDOW_MS);

  const raw = randomBytes(32).toString('base64url');
  const tokenHash = hashToken(raw);
  const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_MS);

  // Atomic rate limit: a single INSERT ... SELECT that only inserts
  // when the recent-token count is under the cap. Returns a row when
  // the insert happened and nothing when it was rate-limited. Closes
  // the TOCTOU gap between a separate count + insert.
  //
  // Counts ALL tokens created in the last hour, used or not. The
  // rate limit is a spam guard on the email transport — 5 magic link
  // emails per hour is the hard ceiling on how many messages we'll
  // send to a single address, regardless of whether the user clicked
  // them. A legit user needing >5 in an hour is an extreme edge case
  // (most never need more than 1) and is worth the trade against
  // leaving the transport uncapped.
  const inserted = await db.execute<{ id: number }>(sql`
    INSERT INTO magic_links (email, token_hash, expires_at)
    SELECT ${normalized}, ${tokenHash}, ${expiresAt}
    WHERE (
      SELECT count(*) FROM magic_links
      WHERE email = ${normalized}
        AND created_at >= ${since}
    ) < ${RATE_LIMIT_MAX}
    RETURNING id
  `);

  if (inserted.rows.length === 0) {
    return { error: 'Too many sign-in requests. Try again in an hour.' };
  }
  return { token: raw };
}

/**
 * Delete a magic link by its raw token. Used by the request route to
 * roll back a just-created token when the email transport fails, so
 * the wasted slot doesn't count against the hourly rate limit.
 */
export async function deleteMagicLink(token: string): Promise<void> {
  const tokenHash = hashToken(token);
  await db.delete(magicLinks).where(eq(magicLinks.tokenHash, tokenHash));
}

/**
 * Verify a magic link token. Marks it used immediately on success
 * to prevent replay. Returns the email on success.
 */
export async function verifyMagicLink(
  token: string,
): Promise<{ email: string } | { error: string }> {
  const tokenHash = hashToken(token);

  // Single atomic UPDATE: only one concurrent request can set usedAt from
  // NULL to a timestamp. The second concurrent request finds no matching
  // row (usedAt IS NULL fails) and gets an empty returning() array —
  // no SELECT+UPDATE race, no double-verification.
  const rows = await db
    .update(magicLinks)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(magicLinks.tokenHash, tokenHash),
        isNull(magicLinks.usedAt),
        gte(magicLinks.expiresAt, new Date()),
      ),
    )
    .returning({ email: magicLinks.email });

  if (rows.length === 0) {
    return { error: 'Invalid or expired sign-in link.' };
  }

  return { email: rows[0].email };
}

/**
 * Auto-merge two profile rows into one. The older row (by createdAt) is
 * kept as the "survivor" — its id, createdAt, and any non-null identity
 * fields are preserved. Non-null fields from the newer row fill in any
 * gaps. The newer row is then deleted.
 *
 * Implemented as a raw-SQL CTE so both the DELETE and the UPDATE land in
 * a single implicit server transaction on the neon-http driver (one HTTP
 * roundtrip = one transaction on the serverless HTTP protocol).
 *
 * Callers receive the merged survivor ProfileRow.
 */
export async function mergeProfiles(
  idA: number,
  idB: number,
): Promise<ProfileRow> {
  // Fully atomic merge. Previously this function read both rows into JS,
  // computed the merged patch, then issued a CTE to DELETE+UPDATE. The
  // read-compute-write sequence wasn't atomic — a concurrent writer
  // mutating the donor row between the read and the CTE (e.g. an email
  // just getting verified) would silently lose the fresh value.
  //
  // The rewritten version is a single SQL statement. All reads of
  // `profiles` happen from the statement-start MVCC snapshot, so the
  // COALESCEs inside the CTE can't observe a stale version of one row
  // while the DELETE/UPDATE commit another. Neon-http still can't start
  // a transaction, but one statement is an implicit one.
  // NOTE on CTE ordering:
  //
  // The UPDATE's `FROM pair, deleted` is load-bearing — `deleted`
  // carries a RETURNING clause and is referenced here specifically
  // so Postgres serializes the DELETE before the UPDATE. Sibling
  // data-modifying CTEs without a dependency run concurrently under
  // the same MVCC snapshot; our `profiles_email_lower_idx` unique
  // constraint is checked row-by-row as the UPDATE rewrites indexed
  // columns, so a concurrent UPDATE could race ahead of the DELETE
  // and see the old newer-row entry still occupying the email slot.
  // That produced a 23505 unique_violation every time we tried to
  // merge a wallet-only profile with a freshly-verified email-only
  // profile (starl3xx + starl3xx.mail@gmail.com in the wild) — the
  // email-only row persisted as an orphan and the calling route
  // bubbled the error up as "session binding failed".
  //
  // By joining `deleted` into the UPDATE's FROM, we force the UPDATE
  // to read from `deleted`'s RETURNING stream, which in turn forces
  // `deleted` to complete before the UPDATE pass starts writing
  // indexed columns. The cross join with a single-row `pair` × a
  // single-row `deleted` still produces exactly one input row; the
  // UPDATE targets the older profile as before.
  const rows = await db.execute<{ older_id: number }>(sql`
    WITH pair AS (
      SELECT
        older.id            AS older_id,
        newer.id            AS newer_id,
        COALESCE(older.wallet,             newer.wallet)             AS wallet,
        COALESCE(older.handle,             newer.handle)             AS handle,
        COALESCE(older.email,              newer.email)              AS email,
        COALESCE(older.email_verified_at,  newer.email_verified_at)  AS email_verified_at,
        -- Avatar priority: a 'custom' avatar on EITHER side wins over
        -- a 'farcaster'/null avatar on the other side, regardless of
        -- row age. Plain COALESCE would pick the older row first —
        -- which loses the user's uploaded photo if they had an older
        -- Farcaster row that gets merged with a newer custom row.
        -- The avatar_url and avatar_source CASEs mirror each other so
        -- the merged row's (url, source) pair is always from the same
        -- source row (never a Frankenstein of one url + the other source).
        CASE
          WHEN older.avatar_source = 'custom' THEN older.avatar_url
          WHEN newer.avatar_source = 'custom' THEN newer.avatar_url
          ELSE COALESCE(older.avatar_url, newer.avatar_url)
        END                                                            AS avatar_url,
        CASE
          WHEN older.avatar_source = 'custom' THEN older.avatar_source
          WHEN newer.avatar_source = 'custom' THEN newer.avatar_source
          ELSE COALESCE(older.avatar_source, newer.avatar_source)
        END                                                            AS avatar_source,
        COALESCE(older.farcaster_fid,      newer.farcaster_fid)      AS farcaster_fid,
        COALESCE(older.farcaster_username, newer.farcaster_username) AS farcaster_username,
        COALESCE(older.premium_source,     newer.premium_source)     AS premium_source,
        COALESCE(older.granted_by,         newer.granted_by)         AS granted_by,
        COALESCE(older.reason,             newer.reason)             AS reason,
        COALESCE(older.stripe_session_id,  newer.stripe_session_id)  AS stripe_session_id
      FROM
        profiles older,
        profiles newer
      WHERE older.id IN (${idA}, ${idB})
        AND newer.id IN (${idA}, ${idB})
        AND older.id <> newer.id
        AND (older.created_at, older.id) <= (newer.created_at, newer.id)
    ),
    deleted AS (
      DELETE FROM profiles
      WHERE id = (SELECT newer_id FROM pair)
      RETURNING id AS deleted_id
    ),
    updated AS (
      UPDATE profiles p SET
        wallet             = pair.wallet,
        handle             = pair.handle,
        email              = pair.email,
        email_verified_at  = pair.email_verified_at,
        avatar_url         = pair.avatar_url,
        avatar_source      = pair.avatar_source,
        farcaster_fid      = pair.farcaster_fid,
        farcaster_username = pair.farcaster_username,
        premium_source     = pair.premium_source,
        granted_by         = pair.granted_by,
        reason             = pair.reason,
        stripe_session_id  = pair.stripe_session_id,
        updated_at         = now()
      FROM pair, deleted
      WHERE p.id = pair.older_id
      RETURNING p.id AS older_id
    )
    SELECT older_id FROM updated
  `);

  // `db.execute()` returns raw driver rows with snake_case column
  // names; toProfileRow expects drizzle-mapped camelCase. Instead of
  // renaming keys, just fetch the survivor through the query builder —
  // the atomic CTE above already did the merge, so this read is free
  // and guaranteed to see the merged state.
  const resultRows = Array.isArray(rows) ? rows : rows.rows;
  const olderId = resultRows[0]?.older_id;
  if (olderId == null) {
    throw new Error('mergeProfiles: one or both profiles not found');
  }
  const survivor = await db.select().from(profiles).where(eq(profiles.id, olderId)).limit(1);
  if (!survivor[0]) {
    throw new Error('mergeProfiles: survivor row disappeared immediately after merge');
  }
  return toProfileRow(survivor[0]);
}

/**
 * UPDATE the profiles row with the given patch, retrying without
 * `handle` if Postgres rejects the first attempt with a unique-
 * violation on the handle index.
 *
 * Why this exists: `resolveHandleForFarcaster` does a SELECT to check
 * for collisions, then the caller issues an UPDATE — between those
 * two statements another request can claim the same handle, and the
 * UPDATE then throws SQLSTATE 23505 which would surface as a 500 from
 * the /api/profile/farcaster route. Dropping the handle field on
 * retry lets the profile row still get the FC fid/username/avatar/
 * wallet patch applied; the user just lands on the onboarding step
 * once to pick a different handle (rare race, not a regression).
 *
 * Only 23505 on the handle index is swallowed. Any other error (or
 * a 23505 without `handle` in the patch) propagates.
 */
async function updateProfileRowRetryingHandle(
  id: number,
  patch: Record<string, unknown>,
): Promise<ProfileRow> {
  try {
    const rows = await db
      .update(profiles)
      .set(patch)
      .where(eq(profiles.id, id))
      .returning();
    return toProfileRow(rows[0]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes('23505') || !('handle' in patch)) throw err;
    const { handle: _drop, ...rest } = patch;
    const rows = await db
      .update(profiles)
      .set(rest)
      .where(eq(profiles.id, id))
      .returning();
    return toProfileRow(rows[0]);
  }
}

/**
 * Pick a handle to claim for a Farcaster-sourced profile.
 *
 * Preserves any existing handle on the row — a user who's already
 * customized their handle shouldn't have it reverted to their current
 * FC @username on the next auto-connect.
 *
 * If the FC @username slug is free, returns it so the user skips
 * onboarding. If it's already taken by a different profile, returns
 * null — the user lands on the onboarding step and picks something
 * else. A previous version auto-derived `<slug>_<hex4>` as a fallback,
 * but that turned a "handle taken" collision into a silent rename:
 * the user then couldn't claim their canonical slug in onboarding
 * without hitting the Premium-gated rename path. Simpler to stay null
 * on collision and let the user choose.
 *
 * Note: the SELECT/INSERT isn't transactional, so a narrow race can
 * still land two profiles on the same handle. The insert path guards
 * against that with onConflictDoNothing + retry-without-handle, so the
 * worst case is a legitimately-racing new user ends up with no seeded
 * handle and has to pick one in Settings — no data corruption.
 */
async function resolveHandleForFarcaster(args: {
  username: string | null;
  /** The profile this handle would be applied to; null for brand-new inserts. */
  ownerProfileId: number | null;
  /** Current handle on the row (if any) — always preserved. */
  existingHandle: string | null;
}): Promise<string | null> {
  if (args.existingHandle) return args.existingHandle;
  if (!args.username) return null;

  const slug = slugifyUsername(args.username);
  if (!validateUsername(slug).valid) return null;

  const primaryConflict = await getProfileByHandle(slug);
  if (!primaryConflict || primaryConflict.id === args.ownerProfileId) {
    return slug;
  }

  return null;
}

/**
 * Upsert a profile for a Farcaster miniapp user. Called from GameClient
 * when a wallet connects and `inMiniApp === true`.
 *
 * Strategy:
 *   1. Look up by Farcaster FID — if found, bind session and return.
 *   2. Look up by wallet — if found, add FID/username/pfp and return.
 *   3. If both exist as different rows → auto-merge.
 *   4. If neither exists → create a new profile with all Farcaster data.
 *
 * Seeds `handle` from the FC @username on any of the four paths when
 * the profile row doesn't already have one, so Farcaster users skip the
 * "pick a username" onboarding step on first sign-in.
 */
export async function upsertProfileForFarcaster(input: {
  fid: number;
  username: string | null;
  /**
   * Farcaster's human-readable display_name (e.g. "Big Jake"). No
   * longer stored on profiles — we only keep the lowercase
   * `farcaster_username` alongside our own `handle`. Still accepted
   * here as an input so the caller doesn't have to know, but it's
   * effectively ignored.
   */
  displayName?: string | null;
  avatarUrl: string | null;
  wallet: string | null;
  /**
   * Whether this profile is currently premium. Gates whether the FC
   * pfp gets stored into `avatar_url`. Free-tier users render a
   * username-initial monogram instead; the Farcaster pfp only unlocks
   * on premium upgrade. Caller computes via `isSessionPremium`.
   */
  isPremium: boolean;
}): Promise<ProfileRow> {
  const wallet = input.wallet ? input.wallet.toLowerCase() : null;

  // byWallet uses the raw-SQL helper to dodge the drizzle wallet-eq
  // drift. byFid stays on the drizzle builder — no drift observed on
  // integer columns, and farcaster_fid is wholly owned by this helper
  // so a fallback wouldn't save reads elsewhere.
  const [byFid, byWallet] = await Promise.all([
    db.select().from(profiles)
      .where(eq(profiles.farcasterFid, input.fid)).limit(1),
    wallet ? selectRawProfileByWallet(wallet) : Promise.resolve(null),
  ]);

  const fidRow  = byFid[0]   ?? null;
  const walletRow = byWallet ?? null;

  /**
   * Resolve the next (avatar_url, avatar_source) pair for a Farcaster
   * sync, factoring in the premium gate.
   *
   * Rules:
   *   - `avatarSource === 'custom'` wins unconditionally. Custom uploads
   *     were an explicit user action; we never clobber them, and free-
   *     tier users who previously uploaded keep their photo even if
   *     they lose premium later.
   *   - Premium + fresh FC pfp in the payload → store as 'farcaster'.
   *   - Premium + no fresh pfp → keep whatever's already there.
   *   - Non-premium → null out any FC-sourced value. The free tier
   *     renders a username-initial monogram; we don't want stale pfp
   *     data from a prior storage regime lingering in the column.
   */
  const resolveFarcasterAvatar = (
    row: { avatarUrl: string | null; avatarSource: string | null } | null,
  ): { avatarUrl: string | null; avatarSource: 'farcaster' | 'custom' | null } => {
    if (row?.avatarSource === 'custom') {
      return { avatarUrl: row.avatarUrl, avatarSource: 'custom' };
    }
    if (input.isPremium) {
      if (input.avatarUrl) {
        return { avatarUrl: input.avatarUrl, avatarSource: 'farcaster' };
      }
      return {
        avatarUrl: row?.avatarUrl ?? null,
        avatarSource: (row?.avatarSource as 'farcaster' | 'custom' | null) ?? null,
      };
    }
    return { avatarUrl: null, avatarSource: null };
  };

  // Auto-merge if two different rows, then apply fresh Farcaster input
  // on top of the merged survivor so the latest username/avatar/wallet
  // aren't silently lost (mergeProfiles only combines existing row data).
  // Crucially includes farcasterFid in the patch: mergeProfiles uses
  // `older.farcasterFid ?? newer.farcasterFid`, so if the older wallet
  // row had a stale FID (or none), the merged row might not carry the
  // FID belonging to the user who's currently authing. Always overwrite
  // with the incoming FID since we were looked up by it.
  if (fidRow && walletRow && fidRow.id !== walletRow.id) {
    const merged = await mergeProfiles(fidRow.id, walletRow.id);
    const freshPatch: Record<string, unknown> = {
      farcasterFid: input.fid,
      updatedAt: new Date(),
    };
    if (input.username) freshPatch.farcasterUsername = input.username;
    // If the merged survivor has no handle yet, seed from FC username
    // so onboarding is skipped on first sign-in.
    if (!merged.handle) {
      const seed = await resolveHandleForFarcaster({
        username: input.username,
        ownerProfileId: merged.id,
        existingHandle: null,
      });
      if (seed) freshPatch.handle = seed;
    }
    // Avatar policy on the merged survivor: premium + non-custom →
    // store FC pfp; non-premium → null out any FC-sourced pfp;
    // custom uploads always stay. Only write the column(s) whose
    // value actually differs, to preserve idempotent behavior.
    const mergedAvatar = resolveFarcasterAvatar(merged);
    if (mergedAvatar.avatarUrl !== merged.avatarUrl) {
      freshPatch.avatarUrl = mergedAvatar.avatarUrl;
    }
    if (mergedAvatar.avatarSource !== merged.avatarSource) {
      freshPatch.avatarSource = mergedAvatar.avatarSource;
    }
    // Always overwrite the merged wallet with the user's current one
    // when supplied. mergeProfiles picks `older.wallet ?? newer.wallet`,
    // so if both rows had wallets the older one wins and the user's
    // *current* wallet (carried by walletRow, which mergeProfiles just
    // deleted) would disappear from the profiles table entirely,
    // leaving the session-wallet KV referencing a wallet no profile
    // owns. Authoritative source here is the wallet the user is
    // actively connecting with.
    if (wallet) freshPatch.wallet = wallet;
    return await updateProfileRowRetryingHandle(merged.id, freshPatch);
  }

  const existing = fidRow ?? walletRow ?? null;

  // Avatar policy for the single-row update / new-insert path:
  // premium users with a fresh FC pfp store it; non-premium users
  // store nothing FC-sourced (monogram in the UI); custom uploads
  // are preserved. Same rule for update + insert — for a brand-new
  // row (existing=null) we skip straight to the free-tier branch
  // since a brand-new user can't be premium yet.
  const resolvedAvatar = resolveFarcasterAvatar(existing);
  const nextAvatarUrl = resolvedAvatar.avatarUrl;
  const nextAvatarSource = resolvedAvatar.avatarSource;

  // Seed a handle from the FC @username if the row is either new or
  // a pre-existing wallet-only row that never got one. resolveHandle-
  // ForFarcaster preserves any existing non-null handle.
  const seededHandle = await resolveHandleForFarcaster({
    username: input.username,
    ownerProfileId: existing?.id ?? null,
    existingHandle: existing?.handle ?? null,
  });

  const patch = {
    farcasterFid:      input.fid,
    farcasterUsername: input.username ?? existing?.farcasterUsername ?? null,
    handle:            seededHandle ?? existing?.handle ?? null,
    avatarUrl:         nextAvatarUrl,
    avatarSource:      nextAvatarSource,
    wallet:            wallet ?? existing?.wallet ?? null,
    updatedAt:         new Date(),
  };

  if (existing) {
    return await updateProfileRowRetryingHandle(existing.id, patch);
  }

  // New profile. `seededHandle` (computed above) is either the FC
  // @username slug, a `<slug>_<hex4>` fallback if the primary was
  // taken, or null (no username / invalid / fallback also taken).
  // If the insert still collides on handle (narrow race between our
  // SELECT and INSERT), we retry below with null handle so the user
  // lands on the onboarding step instead of erroring out.
  const inserted = await db.insert(profiles).values({
    farcasterFid: input.fid,
    farcasterUsername: input.username ?? null,
    handle: seededHandle,
    avatarUrl: nextAvatarUrl,
    avatarSource: nextAvatarSource,
    wallet,
    updatedAt: new Date(),
  }).onConflictDoNothing().returning();

  let r = inserted[0];
  if (!r) {
    // onConflictDoNothing returned empty — could be fid, wallet, OR
    // handle collision. If it was a handle collision on a new FID/wallet,
    // retry without the handle so the profile still gets created.
    if (seededHandle) {
      const retry = await db.insert(profiles).values({
        farcasterFid: input.fid,
        farcasterUsername: input.username ?? null,
        handle: null,
        avatarUrl: nextAvatarUrl,
        avatarSource: nextAvatarSource,
        wallet,
        updatedAt: new Date(),
      }).onConflictDoNothing().returning();
      r = retry[0];
    }
    if (!r) {
      // True FID/wallet collision — another request won the race.
      const refetch = await db
        .select()
        .from(profiles)
        .where(eq(profiles.farcasterFid, input.fid))
        .limit(1);
      r = refetch[0]
        ?? (wallet
          ? (await selectRawProfileByWallet(wallet)) ?? undefined
          : undefined);
      if (!r) throw new Error('upsertProfileForFarcaster: insert conflict but no row found on re-fetch');
    }
  }

  // Heal refetched rows with a stale wallet — this is the diagnostic fix
  // for orphan profiles like #23 that showed up with `wallet=null`
  // despite the route requiring a valid wallet. If a prior run landed
  // the row without its wallet (earlier bug, schema migration, or any
  // pre-validation state), subsequent FID-matched reconnects were
  // returning it as-is. Now we patch the wallet in place when the
  // caller supplied one and the row is missing or holds a different
  // value. Preserves the row's other state (handle, avatar, solves) —
  // we only touch the wallet column.
  if (wallet && r.wallet !== wallet) {
    const patched = await db
      .update(profiles)
      .set({ wallet, updatedAt: new Date() })
      .where(eq(profiles.id, r.id))
      .returning();
    if (patched[0]) r = patched[0];
  }

  return toProfileRow(r);
}

/**
 * Get or create a profile keyed on email. Two call sites, two modes:
 *
 *   - Default (`verify: true`): used after magic-link verification. A
 *     newly created profile is stamped `emailVerifiedAt=now()` and an
 *     existing unverified profile gets verified in place.
 *
 *   - Pre-verification (`verify: false`): used by the Stripe webhook
 *     for anonymous fiat buyers. We haven't proven the user controls
 *     the inbox yet — they entered the address on Stripe's form. Seed
 *     the profile so the later magic-link sign-in finds a premium row,
 *     but leave `emailVerifiedAt` null so the actual verification
 *     event still gets recorded when the user clicks the link. The
 *     magic-link verify path flips it to verified on first login.
 */
export async function getOrCreateProfileByEmail(
  email: string,
  opts: { verify?: boolean } = { verify: true },
): Promise<ProfileRow> {
  const normalized = email.toLowerCase().trim();
  const verify = opts.verify !== false;

  // Look for existing profile by email
  const existing = await db
    .select()
    .from(profiles)
    .where(sql`lower(${profiles.email}) = lower(${normalized})`)
    .limit(1);

  if (existing.length > 0) {
    let r = existing[0];
    // Only stamp verified when the caller is the magic-link path.
    // The Stripe webhook path leaves an unverified row unverified so
    // the user's actual link-click becomes the source-of-truth
    // verification timestamp.
    if (verify && !r.emailVerifiedAt) {
      const now = new Date();
      const updated = await db
        .update(profiles)
        .set({ emailVerifiedAt: now, updatedAt: now })
        .where(eq(profiles.id, r.id))
        .returning();
      if (updated[0]) r = updated[0];
    }
    return toProfileRow(r);
  }

  // Create new email-only profile — onConflictDoNothing guards the
  // race where two concurrent verify requests for the same email both
  // pass the SELECT above and reach the INSERT simultaneously. The
  // second request gets an empty returning() and falls through to the
  // re-query below. Without this, the second request would throw an
  // uncaught unique constraint violation, consuming the magic link
  // token with no profile created.
  const inserted = await db
    .insert(profiles)
    .values({
      email: normalized,
      emailVerifiedAt: verify ? new Date() : null,
      updatedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning();

  // Re-fetch if the concurrent insert won the race
  const r = inserted[0] ?? (await db
    .select()
    .from(profiles)
    .where(sql`lower(${profiles.email}) = lower(${normalized})`)
    .limit(1)
  )[0];

  if (!r) {
    // Insert hit a conflict but the re-fetch also returned nothing —
    // the racing row must have been deleted between the two queries.
    // Extremely unlikely in practice; surface a clear error instead of
    // crashing on undefined.id.
    throw new Error(`getOrCreateProfileByEmail: conflict on ${normalized} but no row on re-fetch`);
  }
  return toProfileRow(r);
}

// ─── User settings ──────────────────────────────────────────────────────────

export interface UserSettingsRow {
  wallet: string;
  streakProtectionEnabled: boolean;
  streakProtectionUsedAt: Date | null;
  unassistedModeEnabled: boolean;
  darkModeEnabled: boolean;
  updatedAt: Date;
}

/** Default settings used when no row exists for the wallet. */
export const DEFAULT_USER_SETTINGS: Omit<UserSettingsRow, 'wallet' | 'updatedAt'> = {
  streakProtectionEnabled: false,
  streakProtectionUsedAt: null,
  unassistedModeEnabled: false,
  darkModeEnabled: false,
};

/**
 * Uses raw SQL — see "Drizzle wallet-eq drift" in README Code Style.
 * Called from both `/api/settings` and (after the SSR hydration PR)
 * the root `app/page.tsx` server component, so both paths need a
 * drift-proof read.
 */
export async function getUserSettings(wallet: string): Promise<UserSettingsRow | null> {
  const normalized = wallet.toLowerCase();
  const result = await db.execute<{
    wallet: string;
    streakProtectionEnabled: boolean;
    streakProtectionUsedAt: Date | string | null;
    unassistedModeEnabled: boolean;
    darkModeEnabled: boolean;
    updatedAt: Date | string;
  }>(sql`
    SELECT
      wallet,
      streak_protection_enabled   AS "streakProtectionEnabled",
      streak_protection_used_at   AS "streakProtectionUsedAt",
      unassisted_mode_enabled     AS "unassistedModeEnabled",
      dark_mode_enabled           AS "darkModeEnabled",
      updated_at                  AS "updatedAt"
    FROM user_settings
    WHERE wallet = ${normalized}
    LIMIT 1
  `);
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    wallet: r.wallet,
    streakProtectionEnabled: r.streakProtectionEnabled,
    streakProtectionUsedAt:
      r.streakProtectionUsedAt == null
        ? null
        : r.streakProtectionUsedAt instanceof Date
          ? r.streakProtectionUsedAt
          : new Date(r.streakProtectionUsedAt),
    unassistedModeEnabled: r.unassistedModeEnabled,
    darkModeEnabled: r.darkModeEnabled,
    updatedAt: r.updatedAt instanceof Date ? r.updatedAt : new Date(r.updatedAt),
  };
}

export interface UpdateUserSettingsInput {
  streakProtectionEnabled?: boolean;
  unassistedModeEnabled?: boolean;
  darkModeEnabled?: boolean;
}

export async function upsertUserSettings(
  wallet: string,
  patch: UpdateUserSettingsInput,
): Promise<UserSettingsRow> {
  const normalized = wallet.toLowerCase();
  const rows = await db
    .insert(userSettings)
    .values({
      wallet: normalized,
      streakProtectionEnabled: patch.streakProtectionEnabled ?? false,
      unassistedModeEnabled: patch.unassistedModeEnabled ?? false,
      darkModeEnabled: patch.darkModeEnabled ?? false,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: userSettings.wallet,
      set: {
        ...(patch.streakProtectionEnabled !== undefined && {
          streakProtectionEnabled: patch.streakProtectionEnabled,
        }),
        ...(patch.unassistedModeEnabled !== undefined && {
          unassistedModeEnabled: patch.unassistedModeEnabled,
        }),
        ...(patch.darkModeEnabled !== undefined && {
          darkModeEnabled: patch.darkModeEnabled,
        }),
        updatedAt: new Date(),
      },
    })
    .returning();
  const r = rows[0];
  return {
    wallet: r.wallet,
    streakProtectionEnabled: r.streakProtectionEnabled,
    streakProtectionUsedAt: r.streakProtectionUsedAt,
    unassistedModeEnabled: r.unassistedModeEnabled,
    darkModeEnabled: r.darkModeEnabled,
    updatedAt: r.updatedAt,
  };
}

// ─── Funnel telemetry rollups ──────────────────────────────────────

// Type definitions live in `lib/funnel/types.ts` so the admin Funnel
// tab (a `'use client'` component) can import the same shapes without
// dragging db/client.ts and the postgres driver into the client bundle.
// Re-exported here so existing server-side call sites keep their
// import paths.
export type {
  FunnelWindow,
  FunnelStageRow,
  FunnelBreakdownRow,
  FunnelTimeToConvertRow,
  FunnelStats,
} from '@/lib/funnel/types';
import type { FunnelWindow, FunnelStats } from '@/lib/funnel/types';

/** SQL interval string for a FunnelWindow. `all` returns null = no bound. */
function windowIntervalSql(window: FunnelWindow) {
  switch (window) {
    case '24h': return sql`now() - interval '1 day'`;
    case '7d':  return sql`now() - interval '7 days'`;
    case '30d': return sql`now() - interval '30 days'`;
    case 'all': return null;
  }
}

export async function getFunnelStats(window: FunnelWindow = '7d'): Promise<FunnelStats> {
  const since = windowIntervalSql(window);
  const timeBound = since
    ? sql`${funnelEvents.createdAt} >= ${since}`
    : sql`true`;

  // Stage rollup — distinct sessions and total events per event_name.
  const stageRows = await db
    .select({
      eventName: funnelEvents.eventName,
      sessions: sql<number>`count(distinct ${funnelEvents.sessionId})::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(funnelEvents)
    .where(timeBound)
    .groupBy(funnelEvents.eventName);

  // Breakdown — second group key is the metadata discriminator we care
  // about for each event. checkout_failed is special: its metadata has
  // BOTH `method` and `reason`, and we want the bucket to be the reason
  // (e.g. http_400) — not the method — so the funnel surfaces failure
  // taxonomies. Plain coalesce would pick `method` first and collapse
  // all failures under "fiat" / "crypto". Use a CASE expression so
  // checkout_failed routes to `reason`, everything else falls back to
  // the method/feature/variant coalesce.
  const bucketExpr = sql`
    case
      when ${funnelEvents.eventName} = 'checkout_failed'
        then coalesce(${funnelEvents.metadata}->>'reason', 'n/a')
      else coalesce(
        ${funnelEvents.metadata}->>'method',
        ${funnelEvents.metadata}->>'feature',
        ${funnelEvents.metadata}->>'variant',
        'n/a'
      )
    end
  `;
  const breakdownRows = await db
    .select({
      eventName: funnelEvents.eventName,
      bucket: sql<string>`${bucketExpr}`,
      sessions: sql<number>`count(distinct ${funnelEvents.sessionId})::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(funnelEvents)
    .where(timeBound)
    .groupBy(funnelEvents.eventName, bucketExpr);

  // Median time-to-convert per method. For each session we compute the
  // gap between its earliest upgrade_clicked and its earliest
  // checkout_completed of the same method, then take the median via
  // percentile_cont. Sessions that never converted don't appear — we're
  // measuring speed, not rate (that's what the stages query is for).
  //
  // Note: the reusable `timeBound` fragment renders as
  // `funnel_events.created_at` which is ambiguous inside the self-join
  // below (both aliases `uc` and `cc` point at funnel_events). Build
  // a CTE-local time bound that names the alias explicitly.
  const ttcTimeBound = since ? sql`uc.created_at >= ${since}` : sql`true`;
  const ttcRows = await db.execute<{ method: string; median_ms: number | null }>(sql`
    WITH paired AS (
      SELECT
        uc.session_id,
        uc.metadata->>'method' AS method,
        extract(epoch FROM (min(cc.created_at) - min(uc.created_at))) * 1000 AS gap_ms
      FROM funnel_events uc
      JOIN funnel_events cc
        ON cc.session_id = uc.session_id
       AND cc.event_name = 'checkout_completed'
       AND cc.metadata->>'method' = uc.metadata->>'method'
       AND cc.created_at >= uc.created_at
      WHERE uc.event_name = 'upgrade_clicked'
        AND ${ttcTimeBound}
      GROUP BY uc.session_id, uc.metadata->>'method'
    )
    SELECT method,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY gap_ms)::float AS median_ms
    FROM paired
    WHERE gap_ms >= 0
    GROUP BY method
  `);

  const ttcArr = Array.isArray(ttcRows) ? ttcRows : ttcRows.rows;
  const medianTimeToConvertMs: FunnelStats['medianTimeToConvertMs'] = (['crypto', 'fiat'] as const).map(
    (method) => {
      const row = ttcArr.find((r) => r.method === method);
      return { method, ms: row?.median_ms ?? null };
    },
  );

  return {
    window,
    stages: stageRows,
    breakdown: breakdownRows,
    medianTimeToConvertMs,
  };
}

// ─── Wordmarks ──────────────────────────────────────────────────────

export interface EarnedWordmarkRow {
  wordmarkId: string;
  earnedAt: Date;
  puzzleId: number | null;
}

/**
 * Insert a batch of wordmark awards for a wallet, skipping any that
 * already exist (via the `(wallet, wordmark_id)` unique index).
 * Returns the ids that were actually inserted — callers use this
 * return value to decide which ones to surface in the earn toast
 * post-solve.
 *
 * Empty input is a no-op and returns an empty list (don't hit the DB
 * for a zero-row insert, which drizzle handles gracefully but still
 * costs a round trip).
 */
export async function insertWordmarksIfNew(
  identity: StatsIdentity,
  wordmarkIds: readonly string[],
  puzzleId: number | null,
): Promise<string[]> {
  if (wordmarkIds.length === 0) return [];
  const profileId = identity.profileId ?? null;
  const wallet = identity.wallet?.toLowerCase() ?? null;
  // No identifiable player → nothing to write. Anonymous (session-only)
  // callers can't earn wordmarks since there's no durable identity to
  // attach them to.
  if (profileId == null && wallet == null) return [];

  const rows = wordmarkIds.map((id) => ({
    profileId,
    wallet,
    wordmarkId: id,
    puzzleId,
  }));
  // ON CONFLICT targets the generated `player_key` column's unique
  // index so a wallet + profile row collides with a profile-only row
  // (once profile_id is the same), preventing a player from double-
  // earning the same wordmark across identity changes.
  const inserted = await db
    .insert(wordmarks)
    .values(rows)
    .onConflictDoNothing({
      target: [wordmarks.playerKey, wordmarks.wordmarkId],
    })
    .returning({ wordmarkId: wordmarks.wordmarkId });
  return inserted.map((r) => r.wordmarkId);
}

/**
 * Fetch all wordmarks earned by a player, newest first. Used by the
 * Lexicon grid on the Stats panel.
 *
 * Reads under EVERY player_key the identity may have written rows
 * under (see `playerKeyCandidates`) — without this, wordmark rows
 * earned before a wallet→profile link (under wallet key) become
 * invisible to a session that now resolves to `p:<id>`.
 *
 * Drift safety: the wallet-eq drift documented in the README only
 * affects equality comparisons on the wallet column. `inArray` on a
 * generated player_key column emits `IN ($1, $2, ...)` and is the
 * same shape `getLeaderboardWordmarksFor` uses — see its note for
 * the bug history.
 */
export async function getWordmarksForPlayer(
  identity: StatsIdentity,
): Promise<EarnedWordmarkRow[]> {
  // OR across every key the identity may have written under. A user
  // who earned wordmarks before linking a wallet (rows under wallet
  // key) and then created a profile (subsequent rows under p:<id>)
  // would otherwise see only the post-profile half — the bug that
  // surfaced as "Lightning unearned even though Stats shows a 0:08
  // fastest solve" once the profile-id became the read key.
  const candidates = playerKeyCandidates(identity);
  if (candidates.length === 0) return [];
  // `inArray` (not `= ANY($candidates)`): Drizzle's sql template
  // expands a JS array as a tuple `($1, $2)`, not as a single array
  // param, so the raw `ANY(...)` form fails with SQLSTATE 42846. See
  // the same note above `getLeaderboardWordmarksFor` for the bug
  // history — `inArray` emits `player_key IN ($1, $2, ...)` which
  // has the same semantics without the param-shape mismatch.
  const rows = await db
    .select({
      wordmarkId: wordmarks.wordmarkId,
      earnedAt: wordmarks.earnedAt,
      puzzleId: wordmarks.puzzleId,
    })
    .from(wordmarks)
    .where(inArray(wordmarks.playerKey, candidates));
  // Dedupe by wordmarkId — a user could in principle have the same
  // wordmark earned under both their wallet key (legacy) and their
  // profile key (post-link). Keep the earliest earned_at so the
  // "first time you earned X" semantics hold.
  const earliestById = new Map<string, EarnedWordmarkRow>();
  for (const r of rows) {
    const earnedAt = r.earnedAt instanceof Date ? r.earnedAt : new Date(r.earnedAt);
    const existing = earliestById.get(r.wordmarkId);
    if (existing == null || earnedAt < existing.earnedAt) {
      earliestById.set(r.wordmarkId, {
        wordmarkId: r.wordmarkId,
        // Neon HTTP may return timestamps as either Date or ISO string
        // depending on driver version — coerce defensively so callers
        // can always call `.toISOString()` on the result.
        earnedAt,
        puzzleId: r.puzzleId,
      });
    }
  }
  return Array.from(earliestById.values()).sort(
    (a, b) => b.earnedAt.getTime() - a.earnedAt.getTime(),
  );
}

/**
 * Update the streak row for a wallet after a successful solve.
 *
 * Rules (matching the spec):
 *   - First solve ever           → currentStreak = 1, longest = 1
 *   - Same dayNumber as last     → no change (player already solved today)
 *   - dayNumber === last + 1     → currentStreak += 1, bump longest if needed
 *   - Exactly one day missed     → currentStreak += 1 if the player is
 *                                  premium and has a streak protection
 *                                  armed and off cooldown (which this
 *                                  spends), otherwise reset to 1
 *   - Any larger gap             → currentStreak = 1 (streak broken + restart)
 *
 * `isPremium` is passed in by the caller rather than inferred from the
 * settings row: `/api/settings` stores the flag for anyone who sends
 * it, so an armed protection on its own proves nothing.
 *
 * This is the first write path for the `streaks` table — previously
 * the table was read-only from the admin-seeded side, which meant
 * Fireproof / Steadfast / Centurion never had a chance to fire. Now
 * that solves drive streak state, those three wordmarks become
 * earnable.
 *
 * Returns the post-update `currentStreak` so the caller can feed it
 * into awardWordmarks without a follow-up SELECT. `protectionUsed` is
 * true only on the solve that spent a protection, so the UI can say so
 * once.
 */
export async function updateStreakForSolve(
  identity: StatsIdentity,
  dayNumber: number,
  { isPremium }: { isPremium: boolean },
): Promise<{ currentStreak: number; longestStreak: number; protectionUsed?: boolean }> {
  const playerKey = playerKeyFor(identity);
  if (playerKey == null) {
    // Fully anonymous (session-only) — no identity to attach a
    // streak to. Caller shouldn't hit this path, but zero out
    // defensively instead of crashing.
    return { currentStreak: 0, longestStreak: 0 };
  }
  const profileId = identity.profileId ?? null;
  const wallet = identity.wallet?.toLowerCase() ?? null;

  // Raw SQL read — see "Drizzle wallet-eq drift" in README Code Style.
  // Writes below stay on drizzle's builder since no drift has been
  // observed on that path.
  const existing = await selectStreakRow(playerKey);

  const today = getCurrentDayNumber();

  if (existing == null) {
    // Archive solve as first-ever solve: create a row but don't start
    // a streak (no lastSolvedDayNumber, streak stays at 0).
    if (dayNumber !== today) {
      await db
        .insert(streaks)
        .values({
          profileId,
          wallet,
          currentStreak: 0,
          longestStreak: 0,
          lastSolvedDayNumber: null,
          updatedAt: new Date(),
        })
        .onConflictDoNothing({ target: streaks.playerKey });
      return { currentStreak: 0, longestStreak: 0 };
    }
    await db
      .insert(streaks)
      .values({
        profileId,
        wallet,
        currentStreak: 1,
        longestStreak: 1,
        lastSolvedDayNumber: dayNumber,
        updatedAt: new Date(),
      })
      .onConflictDoNothing({ target: streaks.playerKey });
    // Re-read in the rare case a concurrent request won the insert race.
    const after = await selectStreakRow(playerKey);
    return {
      currentStreak: after?.currentStreak ?? 1,
      longestStreak: after?.longestStreak ?? 1,
    };
  }

  const row = existing;
  const last = row.lastSolvedDayNumber;

  // Archive solves (any day that isn't today) never affect streak state.
  // Without this guard, solving an archive puzzle between lastSolved and
  // today would incorrectly break or extend the streak.
  if (dayNumber !== today) {
    return {
      currentStreak: row.currentStreak,
      longestStreak: row.longestStreak,
    };
  }

  const step = streakStep(last, dayNumber);
  if (step === 'same-day') {
    // Same-day re-solve: keep state as-is, don't bump the streak.
    return {
      currentStreak: row.currentStreak,
      longestStreak: row.longestStreak,
    };
  }
  if (step === 'one-missed' && isPremium && last != null) {
    const saved = await spendStreakProtection({ playerKey, wallet, profileId, last, dayNumber });
    if (saved) return { ...saved, protectionUsed: true };
    // Nothing to spend, or a concurrent request got there first. Fall
    // through: the guarded UPDATE below resets in the first case and
    // matches 0 rows (then re-reads the winner) in the second.
  }
  const nextCurrent = step === 'extend' ? row.currentStreak + 1 : 1;

  const nextLongest = Math.max(row.longestStreak, nextCurrent);

  // Optimistic concurrency: include lastSolvedDayNumber in the WHERE
  // so a concurrent request that updated between our SELECT and this
  // UPDATE causes 0 affected rows instead of silently clobbering.
  // The neon-http driver doesn't support interactive transactions, so
  // this is the atomicity primitive we have.
  const updated = await db
    .update(streaks)
    .set({
      currentStreak: nextCurrent,
      longestStreak: nextLongest,
      lastSolvedDayNumber: dayNumber,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(streaks.playerKey, playerKey),
        last == null
          ? isNull(streaks.lastSolvedDayNumber)
          : eq(streaks.lastSolvedDayNumber, last),
      ),
    )
    .returning({
      currentStreak: streaks.currentStreak,
      longestStreak: streaks.longestStreak,
    });

  if (updated.length > 0) {
    return updated[0];
  }

  // Concurrent update won the race — re-read the winner's state.
  const reread = await selectStreakRow(playerKey);
  return {
    currentStreak: reread?.currentStreak ?? nextCurrent,
    longestStreak: reread?.longestStreak ?? nextLongest,
  };
}

/**
 * Spend one streak protection to carry a streak over a single missed
 * day. Returns the new streak, or null if there was nothing to spend.
 *
 * Both writes live in one statement because neon-http has no
 * interactive transactions: a protection must never be consumed without
 * the streak being saved, nor a streak saved for free. `held` locks the
 * streak row first, so of two simultaneous solves the second waits,
 * sees `last_solved_day_number` has moved, and spends nothing.
 *
 * Settings are keyed on wallet. A player signed in by email on another
 * device has no wallet on the session, so fall back to the one on their
 * profile. An account with no wallet at all can't arm a protection.
 */
async function spendStreakProtection(input: {
  playerKey: string;
  wallet: string | null;
  profileId: number | null;
  last: number;
  dayNumber: number;
}): Promise<{ currentStreak: number; longestStreak: number } | null> {
  const { playerKey, wallet, profileId, last, dayNumber } = input;
  const result = await db.execute<{ currentStreak: number; longestStreak: number }>(sql`
    WITH held AS (
      SELECT player_key
      FROM streaks
      WHERE player_key = ${playerKey} AND last_solved_day_number = ${last}
      FOR UPDATE
    ),
    spent AS (
      UPDATE user_settings
      SET streak_protection_used_at = (now() AT TIME ZONE 'utc'),
          updated_at = (now() AT TIME ZONE 'utc')
      WHERE wallet = COALESCE(
              ${wallet}::text,
              (SELECT lower(p.wallet) FROM profiles p WHERE p.id = ${profileId}::int)
            )
        AND streak_protection_enabled
        AND (
          streak_protection_used_at IS NULL
          OR streak_protection_used_at <=
             (now() AT TIME ZONE 'utc') - make_interval(days => ${STREAK_PROTECTION_COOLDOWN_DAYS}::int)
        )
        AND EXISTS (SELECT 1 FROM held)
      RETURNING wallet
    )
    UPDATE streaks
    SET current_streak = current_streak + 1,
        longest_streak = GREATEST(longest_streak, current_streak + 1),
        last_solved_day_number = ${dayNumber},
        updated_at = (now() AT TIME ZONE 'utc')
    WHERE player_key = ${playerKey}
      AND EXISTS (SELECT 1 FROM spent)
    RETURNING current_streak AS "currentStreak", longest_streak AS "longestStreak"
  `);
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  return rows[0] ?? null;
}

/**
 * Internal helper — raw SQL SELECT of a streaks row by player_key.
 * Exists only so the three reads inside `updateStreakForSolve` (and
 * the stats helper above) share a drift-proof code path without
 * duplicating the raw SQL three times. See "Drizzle wallet-eq drift"
 * in README Code Style — the same pattern that bit us on wallet has
 * been observed here too on dynamic routes.
 */
async function selectStreakRow(playerKey: string): Promise<{
  currentStreak: number;
  longestStreak: number;
  lastSolvedDayNumber: number | null;
  updatedAt: Date;
} | null> {
  const result = await db.execute<{
    currentStreak: number;
    longestStreak: number;
    lastSolvedDayNumber: number | null;
    updatedAt: Date | string;
  }>(sql`
    SELECT
      current_streak         AS "currentStreak",
      longest_streak         AS "longestStreak",
      last_solved_day_number AS "lastSolvedDayNumber",
      updated_at             AS "updatedAt"
    FROM streaks
    WHERE player_key = ${playerKey}
    LIMIT 1
  `);
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    currentStreak: r.currentStreak,
    longestStreak: r.longestStreak,
    lastSolvedDayNumber: r.lastSolvedDayNumber,
    updatedAt: r.updatedAt instanceof Date ? r.updatedAt : new Date(r.updatedAt),
  };
}

/**
 * Read-only streak lookup for an identity. Returns `0` for fully
 * anonymous callers and for identities that haven't yet earned a
 * streak row. Does NOT advance or mutate the streak — callers on the
 * replay path use this in place of `updateStreakForSolve` so a post-
 * refresh re-trigger of the solve modal doesn't corrupt the table.
 */
export async function getCurrentStreakForIdentity(
  identity: StatsIdentity,
): Promise<number> {
  const playerKey = playerKeyFor(identity);
  if (playerKey == null) return 0;
  const row = await selectStreakRow(playerKey);
  return row?.currentStreak ?? 0;
}

/**
 * Count of lifetime eligible solves for a player. Used by
 * awardWordmarks to decide Fledgling (1st) and Goldfinch (100th).
 * Includes the just-inserted row since this is called post-insert.
 *
 * Identity-aware so handle-only users (no wallet) still get their
 * milestones. Prefers profile_id matching with a wallet fallback —
 * same rule as solveBelongsTo but embedded inline because we want a
 * single scalar count, not the predicate.
 */
export async function getLifetimeSolveCount(
  identity: StatsIdentity,
): Promise<number> {
  const profileId = identity.profileId ?? null;
  const wallet = identity.wallet?.toLowerCase() ?? null;
  if (profileId == null && wallet == null) return 0;

  // Raw SQL — see "Drizzle wallet-eq drift" in README Code Style. This
  // result feeds Fledgling / Goldfinch awarding, so a drift-induced
  // undercount would deny legitimate milestones.
  //
  // COUNT(DISTINCT puzzle_id) prevents inflated Goldfinch progress
  // when a user re-solves the same puzzle (refresh → re-submit). The
  // solves table has no unique constraint on (wallet, puzzle_id), so
  // duplicate rows are expected. Without DISTINCT, re-solves would
  // accumulate toward the 100-puzzle threshold.
  //
  // Match on profile_id OR wallet so a player's pre-wallet and
  // post-wallet rows both count toward the same milestone. No
  // double-counting because DISTINCT puzzle_id collapses any
  // duplication across identity paths.
  const result = await db.execute<{ count: number }>(sql`
    SELECT COUNT(DISTINCT puzzle_id)::int AS count
    FROM solves
    WHERE solved = true
      AND (flag IS NULL OR flag = 'suspicious')
      AND (
        ${profileId != null ? sql`profile_id = ${profileId}` : sql`false`}
        OR ${wallet != null ? sql`wallet = ${wallet}` : sql`false`}
      )
  `);
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  return rows[0]?.count ?? 0;
}

/**
 * First successful solve by this identity for this puzzle, or null.
 * Used by POST /api/solve to enforce first-solve-wins — a user who
 * has already cracked the puzzle sees their original time, not the
 * time of any replay attempt.
 *
 * Matches on profile_id OR wallet (lowercased), mirroring
 * solveBelongsTo but scoped to a single puzzle and always filtered
 * to solved=true. Session-only anonymous rows are not covered
 * because they carry no cross-device identity to dedupe against —
 * the caller must gate on (profileId || wallet) before invoking.
 */
export async function getFirstSuccessfulSolveForPuzzle(
  identity: StatsIdentity,
  puzzleId: number,
): Promise<{
  serverSolveMs: number | null;
  flag: 'ineligible' | 'suspicious' | null;
} | null> {
  const profileId = identity.profileId ?? null;
  const wallet = identity.wallet?.toLowerCase() ?? null;
  if (profileId == null && wallet == null) return null;

  const result = await db.execute<{
    server_solve_ms: number | null;
    flag: 'ineligible' | 'suspicious' | null;
  }>(sql`
    SELECT server_solve_ms, flag
    FROM solves
    WHERE puzzle_id = ${puzzleId}
      AND solved = true
      AND (
        ${profileId != null ? sql`profile_id = ${profileId}` : sql`false`}
        OR ${wallet != null ? sql`wallet = ${wallet}` : sql`false`}
      )
    ORDER BY created_at ASC
    LIMIT 1
  `);
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  if (rows.length === 0) return null;
  return {
    serverSolveMs: rows[0].server_solve_ms,
    flag: rows[0].flag,
  };
}

/**
 * Earliest successful-solve duration for this (identity, puzzle)
 * combination, or null if the caller hasn't solved it yet. Unlike
 * `getFirstSuccessfulSolveForPuzzle`, this matches on profile_id OR
 * wallet OR session_id (via `solveBelongsTo`) — so an anonymous
 * session's prior solve is still detected on refresh.
 *
 * Used by SSR to hydrate the post-solve UI state (frozen timer, crumb
 * lock) on page load. Without this, a refreshed already-solved page
 * would render the timer ticking from the original `started_at` (so
 * a minutes-old start looks like a live-but-very-slow attempt) and
 * the crumb detector would be armed, letting the player "discover"
 * words they'd already banked.
 */
export async function getPreviousSolveMsForPuzzle(
  identity: StatsIdentity,
  puzzleId: number,
): Promise<number | null> {
  const rows = await db
    .select({ ms: solves.serverSolveMs })
    .from(solves)
    .where(
      and(
        eq(solves.puzzleId, puzzleId),
        eq(solves.solved, true),
        isNotNull(solves.serverSolveMs),
        solveBelongsTo(identity),
      ),
    )
    .orderBy(asc(solves.createdAt))
    .limit(1);
  return rows.length > 0 && rows[0].ms != null ? Number(rows[0].ms) : null;
}

// ─── Premium Stats ─────────────────────────────────────────────────

export interface PremiumStats {
  /** Last 30 eligible solves for this wallet, one point per puzzle, oldest first. */
  solveTrend: { dayNumber: number; serverSolveMs: number }[];
  /** Last 7 puzzle days; serverSolveMs is null for days the user didn't solve. */
  last7Days: { dayNumber: number; date: string; serverSolveMs: number | null }[];
  /**
   * Today's percentile: 0–100, where 88 means "faster than 88% of the
   * field". Null when the user hasn't solved today (or when they're the
   * only solver; the UI handles both by showing a CTA / alternate copy).
   */
  percentileRank: number | null;
  /** Career podium / top-10 counts using the same same-day policy as the leaderboard. */
  placements: {
    first: number;
    second: number;
    third: number;
    /** Includes 1st/2nd/3rd. */
    topTen: number;
  };
}

/**
 * Aggregate stat bundle feeding the premium stats dashboard. Four reads
 * in parallel:
 *
 *   1. solveTrend     — DISTINCT ON (day_number) so a wallet with
 *                       multiple solves per puzzle contributes once,
 *                       keyed on fastest time.
 *   2. last7Days      — left-joined against the puzzles table so days
 *                       with no user solve still appear (as null) and
 *                       the bar chart can render gap placeholders.
 *   3. percentileRank — computed from today's leaderboard: rank among
 *                       eligible wallets by best server_solve_ms,
 *                       inverted to a "faster than %" number.
 *   4. placements     — single window-function CTE over the full
 *                       eligible solve history. Scales with the
 *                       `solves(puzzle_id, server_solve_ms)` index
 *                       added in PR #53.
 *
 * Every read applies the same eligibility filter as the public
 * leaderboard: solved + wallet + server_solve_ms + (flag null | flag =
 * 'suspicious') + same-day-as-puzzle-date. Using different rules here
 * would let the stats dashboard diverge from the leaderboard, which
 * is exactly the kind of drift users notice and distrust.
 */
export async function getPremiumStats(identity: StatsIdentity): Promise<PremiumStats> {
  const today = getCurrentDayNumber();

  // Synthetic "player key" used to group today's/all-time solves when
  // computing percentile + placements. profile_id is preferred over
  // wallet so a single user's pre-wallet and post-wallet solves share
  // the same key — without this preference, a handle-only user who
  // later linked a wallet would have their history split between
  // `p:<profile_id>` and `<wallet>` keys and the ranked queries would
  // silently drop the pre-wallet half.
  //
  // Wallet-only users (no profile) fall back to wallet. Anonymous
  // session-only rows (no wallet, no profile_id) are excluded from
  // ranked queries — they belong to no identifiable player.
  const callerKey =
    identity.profileId != null
      ? `p:${identity.profileId}`
      : (identity.wallet?.toLowerCase() ?? null);

  const identityMatches = solveBelongsTo(identity);

  const [trendRows, weekRows, percentileRows, placementRows] = await Promise.all([
    // 1. solveTrend — last 30 puzzles this player has solved, fastest
    //    per puzzle, oldest first. DISTINCT ON + matching ORDER BY
    //    lets PG use an index walk to pick the fastest per puzzle.
    //
    //    NOTE: no `s` alias on solves here. `solveBelongsTo` renders
    //    Drizzle column references as "solves"."col"; aliasing the
    //    FROM clause would hide the real name and error at runtime
    //    ("invalid reference to FROM-clause entry for table \"solves\"").
    db.execute<{ day_number: number; server_solve_ms: number }>(sql`
      WITH per_puzzle AS (
        SELECT DISTINCT ON (p.day_number)
          p.day_number, solves.server_solve_ms
        FROM solves
        JOIN puzzles p ON p.id = solves.puzzle_id
        WHERE ${identityMatches}
          AND solves.solved = true
          AND (solves.flag IS NULL OR solves.flag = 'suspicious')
          AND solves.server_solve_ms IS NOT NULL
          AND solves.created_at::date = p.date::date
        ORDER BY p.day_number DESC, solves.server_solve_ms ASC
        LIMIT 30
      )
      SELECT day_number, server_solve_ms FROM per_puzzle ORDER BY day_number ASC
    `),

    // 2. last7Days — every day in the trailing 7 appears exactly once,
    //    null server_solve_ms signals a gap for the bar chart. Same
    //    no-alias-on-solves rule as solveTrend so `identityMatches`
    //    (which renders "solves"."col") resolves correctly.
    db.execute<{
      day_number: number;
      date: string;
      server_solve_ms: number | null;
    }>(sql`
      SELECT
        p.day_number,
        p.date::text AS date,
        MIN(CASE
          WHEN solves.solved = true
            AND (solves.flag IS NULL OR solves.flag = 'suspicious')
            AND solves.server_solve_ms IS NOT NULL
            AND solves.created_at::date = p.date::date
          THEN solves.server_solve_ms
        END)::int AS server_solve_ms
      FROM puzzles p
      LEFT JOIN solves
        ON solves.puzzle_id = p.id
        AND ${identityMatches}
      WHERE p.day_number > ${today - 7} AND p.day_number <= ${today}
      GROUP BY p.day_number, p.date
      ORDER BY p.day_number ASC
    `),

    // 3. percentileRank — caller's best vs total field, grouped by
    //    the synthetic player_key so wallet + profile-only players are
    //    ranked side by side. EXISTS guard avoids the `best_ms < NULL`
    //    false-rank-1 trap for non-solvers (see PR #54's Bugbot fix).
    //
    //    LEFT JOIN profiles canonicalizes legacy wallet-only solves
    //    (profile_id IS NULL on the row, but a profile now exists for
    //    that wallet) under the player's `p:<id>` key — without it,
    //    the caller's `p:<id>` group would only contain post-link
    //    solves and the percentile would be computed against a
    //    truncated history.
    callerKey == null
      ? Promise.resolve([{ rank: null, total: 0 }])
      : db.execute<{ rank: number | null; total: number }>(sql`
        WITH today_eligible AS (
          SELECT
            COALESCE(
              'p:' || s.profile_id::text,
              'p:' || prof.id::text,
              s.wallet
            ) AS player_key,
            MIN(s.server_solve_ms) AS best_ms
          FROM solves s
          LEFT JOIN profiles prof ON prof.wallet = s.wallet
          JOIN puzzles p ON p.id = s.puzzle_id
          WHERE p.day_number = ${today}
            AND s.solved = true
            AND (s.flag IS NULL OR s.flag = 'suspicious')
            AND (s.wallet IS NOT NULL OR s.profile_id IS NOT NULL)
            AND s.server_solve_ms IS NOT NULL
            AND s.created_at::date = p.date::date
          GROUP BY player_key
        )
        SELECT
          CASE
            WHEN EXISTS (SELECT 1 FROM today_eligible WHERE player_key = ${callerKey}) THEN
              (SELECT count(*) + 1 FROM today_eligible
                WHERE best_ms < (SELECT best_ms FROM today_eligible WHERE player_key = ${callerKey}))::int
            ELSE NULL
          END AS rank,
          (SELECT count(*) FROM today_eligible)::int AS total
      `),

    // 4. placements — window-function RANK over all eligible solves
    //    gives every player_key a rank per puzzle in a single scan.
    //    FILTER counts collapse to the four numbers we need.
    //
    //    LEFT JOIN profiles serves the same canonicalization role as
    //    in the percentile CTE above: a wallet-only solve whose wallet
    //    has since been bound to a profile is grouped under the
    //    profile's `p:<id>` key rather than its raw wallet, so legacy
    //    solves contribute to the player's career podium.
    callerKey == null
      ? Promise.resolve([{ first: 0, second: 0, third: 0, top_ten: 0 }])
      : db.execute<{ first: number; second: number; third: number; top_ten: number }>(sql`
        WITH eligible AS (
          SELECT
            s.puzzle_id,
            COALESCE(
              'p:' || s.profile_id::text,
              'p:' || prof.id::text,
              s.wallet
            ) AS player_key,
            MIN(s.server_solve_ms) AS best_ms
          FROM solves s
          LEFT JOIN profiles prof ON prof.wallet = s.wallet
          JOIN puzzles p ON p.id = s.puzzle_id
          WHERE s.solved = true
            AND (s.flag IS NULL OR s.flag = 'suspicious')
            AND (s.wallet IS NOT NULL OR s.profile_id IS NOT NULL)
            AND s.server_solve_ms IS NOT NULL
            AND s.created_at::date = p.date::date
          GROUP BY s.puzzle_id, player_key
        ),
        ranked AS (
          SELECT puzzle_id, player_key,
                 RANK() OVER (PARTITION BY puzzle_id ORDER BY best_ms ASC) AS rnk
          FROM eligible
        )
        SELECT
          COUNT(*) FILTER (WHERE rnk = 1)::int  AS first,
          COUNT(*) FILTER (WHERE rnk = 2)::int  AS second,
          COUNT(*) FILTER (WHERE rnk = 3)::int  AS third,
          COUNT(*) FILTER (WHERE rnk <= 10)::int AS top_ten
        FROM ranked
        WHERE player_key = ${callerKey}
      `),
  ]);

  const trend = (Array.isArray(trendRows) ? trendRows : trendRows.rows) ?? [];
  const week = (Array.isArray(weekRows) ? weekRows : weekRows.rows) ?? [];
  const percentile = (Array.isArray(percentileRows) ? percentileRows : percentileRows.rows) ?? [];
  const placements = (Array.isArray(placementRows) ? placementRows : placementRows.rows) ?? [];

  const { rank, total } = percentile[0] ?? { rank: null, total: 0 };
  let percentileRank: number | null = null;
  if (rank != null && total > 0) {
    // "Faster than X%": (field-behind-you / total) * 100. The
    // subtraction by rank gives the count of wallets slower-or-equal;
    // clamping to [0, 100] keeps the value sane when rank > total (a
    // race between today_eligible and wallet could technically produce
    // this mid-query, though the CTE makes it impossible in practice).
    percentileRank = Math.max(0, Math.min(100, Math.round(((total - rank) / total) * 100)));
  }

  const p = placements[0] ?? { first: 0, second: 0, third: 0, top_ten: 0 };

  return {
    solveTrend: trend.map((r) => ({
      dayNumber: Number(r.day_number),
      serverSolveMs: Number(r.server_solve_ms),
    })),
    last7Days: week.map((r) => ({
      dayNumber: Number(r.day_number),
      date: String(r.date),
      serverSolveMs: r.server_solve_ms == null ? null : Number(r.server_solve_ms),
    })),
    percentileRank,
    placements: {
      first: Number(p.first ?? 0),
      second: Number(p.second ?? 0),
      third: Number(p.third ?? 0),
      topTen: Number(p.top_ten ?? 0),
    },
  };
}

// ─── Post-solve summary ────────────────────────────────────────────

export interface PostSolveSummary {
  /** Personal average solve_ms across all eligible solves (includes today). Null for anonymous or first-ever solvers. */
  averageMs: number | null;
  /** 0–100 where 100 = fastest of the field for the given puzzle. Null when caller is anonymous or sole solver. */
  percentileRank: number | null;
  /** Absolute position on the day's leaderboard (1 = first). Premium-gated to match `/api/leaderboard/[day]` — null otherwise. */
  dailyRank: number | null;
}

/**
 * Lightweight companion to `getPremiumStats`, scoped to the data the
 * post-solve modal wants: personal average + today's percentile + today's
 * rank. Shares the same eligibility rules (solved, wallet-or-profile,
 * flag null|suspicious, same-day-as-puzzle-date) so the numbers match
 * what the public leaderboard shows.
 *
 * Designed to run on the /api/solve hot path — two parallel queries, no
 * trend or calendar computation. Returns all-nulls for fully anonymous
 * callers.
 */
export async function getPostSolveSummary(
  identity: StatsIdentity,
  dayNumber: number,
  { isPremium }: { isPremium: boolean },
): Promise<PostSolveSummary> {
  const callerKey = playerKeyFor(identity);
  if (callerKey == null) {
    return { averageMs: null, percentileRank: null, dailyRank: null };
  }

  const [avgRows, rankRows] = await Promise.all([
    db
      .select({
        averageMs: sql<number | null>`avg(${solves.serverSolveMs})::int`,
      })
      .from(solves)
      .where(
        and(
          solveBelongsTo(identity),
          eq(solves.solved, true),
          sql`(${solves.flag} IS NULL OR ${solves.flag} = 'suspicious')`,
          isNotNull(solves.serverSolveMs),
        ),
      ),
    db.execute<{ rank: number | null; total: number }>(sql`
      WITH eligible AS (
        SELECT
          COALESCE('p:' || s.profile_id::text, s.wallet) AS player_key,
          MIN(s.server_solve_ms) AS best_ms
        FROM solves s
        JOIN puzzles p ON p.id = s.puzzle_id
        LEFT JOIN profiles pr ON pr.id = s.profile_id
        WHERE p.day_number = ${dayNumber}
          AND s.solved = true
          AND (s.flag IS NULL OR s.flag = 'suspicious')
          AND (s.wallet IS NOT NULL OR s.profile_id IS NOT NULL)
          AND s.server_solve_ms IS NOT NULL
          AND s.created_at::date = p.date::date
          AND ${
            // Same exclusion as getDailyLeaderboard — if an owner alt
            // is hidden from the public board it MUST also be hidden
            // from the rank/percentile computation powering the
            // SolveModal's dailyRank + percentile, or the stats
            // dashboard would diverge from the leaderboard a single
            // scroll away. Docstring on this function explicitly
            // warns against that drift. Mirror the lowercase guard.
            LEADERBOARD_EXCLUDED_HANDLES.length === 0
              ? sql`true`
              : sql`(
                  pr.handle IS NULL
                  OR lower(pr.handle) NOT IN (${sql.join(
                    LEADERBOARD_EXCLUDED_HANDLES.map((h) => sql`${h.toLowerCase()}`),
                    sql`, `,
                  )})
                )`
          }
        GROUP BY player_key
      )
      SELECT
        CASE
          WHEN EXISTS (SELECT 1 FROM eligible WHERE player_key = ${callerKey}) THEN
            (SELECT count(*) + 1 FROM eligible
              WHERE best_ms < (SELECT best_ms FROM eligible WHERE player_key = ${callerKey}))::int
          ELSE NULL
        END AS rank,
        (SELECT count(*) FROM eligible)::int AS total
    `),
  ]);

  const rankResolved = Array.isArray(rankRows) ? rankRows : (rankRows.rows ?? []);
  const { rank, total } = rankResolved[0] ?? { rank: null, total: 0 };

  // Percentile expresses "beat X% of the rest of the field", so the
  // denominator is (total - 1), not total. With `/total` the fastest
  // solver (rank=1, total=200) hits 99.5 → rounds to 100 and the UI
  // claims they're "faster than 100% of solvers" (impossible); the
  // sole solver (rank=1, total=1) divides by 1 and lands at 0 which
  // reads as "faster than 0%" despite there being nobody to beat.
  //
  // Three null-outs keep the UI copy honest:
  //   - anonymous or not-in-field → rank null
  //   - sole solver → total <= 1 (no field to compare against)
  //   - slowest solver → raw would be 0%; "faster than 0%" is
  //     technically true but a dispiriting celebration moment, so
  //     we omit the row entirely and let the modal collapse it.
  // We also clamp the top to 99 so the fastest solver gets a
  // visible-but-plausible "faster than 99%" instead of rounding up
  // past the logical ceiling.
  let percentileRank: number | null = null;
  if (rank != null && total > 1) {
    const raw = Math.round(((total - rank) / (total - 1)) * 100);
    percentileRank = raw > 0 ? Math.min(99, raw) : null;
  }

  return {
    averageMs: avgRows[0]?.averageMs ?? null,
    percentileRank,
    // Absolute rank is premium-gated (leaderboard mirror); percentile
    // stays free since it's derived, non-identifying, and motivating.
    dailyRank: isPremium && rank != null ? rank : null,
  };
}

// ─── Puzzle Crumbs ─────────────────────────────────────────────────

/**
 * Fetch all crumbs for a given puzzle, matching by session_id OR
 * (when the caller has a wallet bound) by wallet. Returns the raw
 * word strings — the caller owns the response shape.
 *
 * Why the OR: crumbs are written with whatever identity the session
 * has at save time. If the user finds crumbs pre-wallet-connect and
 * the session later connects a wallet, `/api/wallet/link` backfills
 * `puzzle_crumbs.wallet` — but only for rows carrying the current
 * session_id. A user who cycles through multiple sessions (browser
 * vs PWA, cookie eviction, etc.) would otherwise lose crumbs on
 * refresh. Matching by wallet in addition to session_id unions the
 * user's crumbs across every session that ever carried that wallet.
 *
 * Still DISTINCT on word so a crumb found on multiple sessions
 * collapses to a single entry. Oldest-first by `foundAt` so the
 * original discovery order is preserved on the client strip.
 */
export async function getCrumbsForSession(
  sessionId: string,
  puzzleId: number,
  wallet?: string | null,
): Promise<string[]> {
  const normalizedWallet = wallet?.toLowerCase() ?? null;
  const rows = await db
    .select({ word: puzzleCrumbs.word, foundAt: puzzleCrumbs.foundAt })
    .from(puzzleCrumbs)
    .where(
      and(
        eq(puzzleCrumbs.puzzleId, puzzleId),
        normalizedWallet
          ? sql`(${puzzleCrumbs.sessionId} = ${sessionId} OR ${puzzleCrumbs.wallet} = ${normalizedWallet})`
          : eq(puzzleCrumbs.sessionId, sessionId),
      ),
    )
    .orderBy(asc(puzzleCrumbs.foundAt));

  // DISTINCT on word (earliest foundAt wins) so a crumb found on
  // multiple sessions — common when the user bounces between browser
  // and PWA — doesn't render as a duplicate pill.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rows) {
    if (seen.has(r.word)) continue;
    seen.add(r.word);
    out.push(r.word);
  }
  return out;
}

/**
 * Persist a newly discovered crumb. Idempotent — the unique index on
 * (session_id, puzzle_id, word) means a duplicate insert is a silent
 * no-op via ON CONFLICT DO NOTHING.
 *
 * Returns `true` if the row was inserted (new crumb), `false` if it
 * already existed.
 */
export async function saveCrumb(
  sessionId: string,
  puzzleId: number,
  word: string,
  wallet: string | null,
): Promise<boolean> {
  const result = await db
    .insert(puzzleCrumbs)
    .values({
      sessionId,
      puzzleId,
      word: word.toLowerCase(),
      wallet: wallet?.toLowerCase() ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: puzzleCrumbs.id });
  return result.length > 0;
}

// ─── Admin dashboard — aggregate queries ────────────────────────────
//
// Everything below this line powers the `/admin` surfaces: Pulse
// (dashboard overview), Puzzles (content ops), Retention (cohort
// stickiness), Revenue breakdown, user dossier, anon-player listing,
// and the op-cost ledger. Kept together so it's obvious what needs
// updating when adding a new admin card/tab.

import type {
  FunnelDropOffRow,
  FunnelEntryPointRow,
  FunnelTimeToStage,
} from '@/lib/funnel/types';
import { scoreWord } from '@/lib/puzzles/difficulty-score';
import {
  CRYPTO_FALLBACK_USD,
  FIAT_FALLBACK_USD,
} from '@/lib/admin/revenue-assumptions';

// ── DAU / WAU / MAU and trend series ────────────────────────────────

/**
 * Daily active users over the last N days. DAU = distinct session_ids
 * with any solve that day. Uses session_id (not wallet or profile)
 * because every player — anon, wallet-only, profile-only — has one,
 * so no identity-mode bias slips into the metric.
 */
export async function getDailyActiveSeries(days: number): Promise<Array<{ day: string; dau: number; solves: number }>> {
  const rows = await db.execute<{ day: string; dau: number; solves: number }>(sql`
    SELECT
      to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
      count(distinct session_id)::int AS dau,
      count(*) filter (where solved = true)::int AS solves
    FROM solves
    WHERE created_at >= now() - (${days}::int || ' days')::interval
    GROUP BY 1
    ORDER BY 1 ASC
  `);
  return (Array.isArray(rows) ? rows : rows.rows) as Array<{ day: string; dau: number; solves: number }>;
}

/** Current DAU/WAU/MAU with prior-period deltas. */
export async function getDauWauMau(): Promise<{
  dau: number; prevDau: number;
  wau: number; prevWau: number;
  mau: number; prevMau: number;
}> {
  const rows = await db.execute<{
    dau: number; prev_dau: number;
    wau: number; prev_wau: number;
    mau: number; prev_mau: number;
  }>(sql`
    SELECT
      count(distinct session_id) filter (where created_at >= now() - interval '1 day')::int AS dau,
      count(distinct session_id) filter (where created_at >= now() - interval '2 days' and created_at < now() - interval '1 day')::int AS prev_dau,
      count(distinct session_id) filter (where created_at >= now() - interval '7 days')::int AS wau,
      count(distinct session_id) filter (where created_at >= now() - interval '14 days' and created_at < now() - interval '7 days')::int AS prev_wau,
      count(distinct session_id) filter (where created_at >= now() - interval '30 days')::int AS mau,
      count(distinct session_id) filter (where created_at >= now() - interval '60 days' and created_at < now() - interval '30 days')::int AS prev_mau
    FROM solves
    WHERE created_at >= now() - interval '60 days'
  `);
  const arr = Array.isArray(rows) ? rows : rows.rows;
  const r = arr[0] ?? { dau: 0, prev_dau: 0, wau: 0, prev_wau: 0, mau: 0, prev_mau: 0 };
  return {
    dau: r.dau, prevDau: r.prev_dau,
    wau: r.wau, prevWau: r.prev_wau,
    mau: r.mau, prevMau: r.prev_mau,
  };
}

// ── Puzzle health + difficulty ──────────────────────────────────────

export interface TodayPuzzleHealth {
  puzzleId: number;
  dayNumber: number;
  date: string;
  answer: string;
  grid: string;
  heuristicScore: number;
  tier: string;
  solves: number;
  loads: number;
  starts: number;
  /** solves / starts, 0-1. Null when starts = 0. */
  solveRate: number | null;
  avgServerMs: number | null;
  avgClientMs: number | null;
  wordmarksEarned: number;
  topCrumbs: Array<{ word: string; count: number }>;
}

/**
 * Health snapshot for today's puzzle — populates the Puzzles tab's
 * "Today" card. Joins solves, puzzle_loads, wordmarks, and
 * puzzle_crumbs. Min-3-solves floor is applied client-side; this
 * query returns raw numbers so the UI can decide whether to show
 * averages or a "too few solves" placeholder.
 */
export async function getTodaysPuzzleHealth(): Promise<TodayPuzzleHealth | null> {
  const today = getCurrentDayNumber();
  const [puzzle] = await db.select().from(puzzles).where(eq(puzzles.dayNumber, today)).limit(1);
  if (!puzzle) return null;

  const [stats] = await db.execute<{
    solves: number;
    avg_server_ms: number | null;
    avg_client_ms: number | null;
  }>(sql`
    SELECT
      count(*) filter (where solved = true)::int AS solves,
      avg(server_solve_ms) filter (where solved = true)::int AS avg_server_ms,
      avg(client_solve_ms) filter (where solved = true)::int AS avg_client_ms
    FROM solves
    WHERE puzzle_id = ${puzzle.id}
  `).then((r) => Array.isArray(r) ? r : r.rows);

  const [loadStats] = await db.execute<{ loads: number; starts: number }>(sql`
    SELECT
      count(*)::int AS loads,
      count(*) filter (where started_at is not null)::int AS starts
    FROM puzzle_loads
    WHERE puzzle_id = ${puzzle.id}
  `).then((r) => Array.isArray(r) ? r : r.rows);

  const [wmRow] = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM wordmarks WHERE puzzle_id = ${puzzle.id}
  `).then((r) => Array.isArray(r) ? r : r.rows);

  const crumbRows = await db.execute<{ word: string; count: number }>(sql`
    SELECT word, count(*)::int AS count
    FROM puzzle_crumbs
    WHERE puzzle_id = ${puzzle.id}
    GROUP BY word
    ORDER BY count DESC
    LIMIT 5
  `).then((r) => Array.isArray(r) ? r : r.rows);

  const heuristic = scoreWord(puzzle.word);
  const solves = stats?.solves ?? 0;
  const starts = loadStats?.starts ?? 0;

  return {
    puzzleId: puzzle.id,
    dayNumber: puzzle.dayNumber,
    date: String(puzzle.date),
    answer: puzzle.word,
    grid: puzzle.grid,
    heuristicScore: heuristic.score,
    tier: heuristic.tier,
    solves,
    loads: loadStats?.loads ?? 0,
    starts,
    solveRate: starts > 0 ? solves / starts : null,
    avgServerMs: stats?.avg_server_ms ?? null,
    avgClientMs: stats?.avg_client_ms ?? null,
    wordmarksEarned: wmRow?.count ?? 0,
    topCrumbs: crumbRows,
  };
}

export interface PuzzleDifficultyRow {
  puzzleId: number;
  dayNumber: number;
  date: string;
  answer: string;
  solves: number;
  avgMs: number;
  heuristicScore: number;
  tier: string;
}

/**
 * Puzzles ordered by observed difficulty (avg server_solve_ms). Min-n
 * floor applied in SQL so a single stray solver can't skew the ranking.
 * `order='hardest'` sorts ms descending; `'easiest'` ascending.
 */
export async function getPuzzleDifficulty(opts: {
  minSolves?: number;
  limit?: number;
  order?: 'hardest' | 'easiest';
}): Promise<PuzzleDifficultyRow[]> {
  const minSolves = opts.minSolves ?? 10;
  const limit = opts.limit ?? 20;
  const order = opts.order ?? 'hardest';
  const dir = order === 'hardest' ? sql`DESC` : sql`ASC`;
  const rows = await db.execute<{
    puzzle_id: number; day_number: number; date: string; word: string;
    solves: number; avg_ms: number;
  }>(sql`
    SELECT
      p.id AS puzzle_id,
      p.day_number,
      to_char(p.date, 'YYYY-MM-DD') AS date,
      p.word,
      count(*)::int AS solves,
      avg(s.server_solve_ms)::int AS avg_ms
    FROM solves s
    JOIN puzzles p ON p.id = s.puzzle_id
    WHERE s.solved = true
    GROUP BY p.id, p.day_number, p.date, p.word
    HAVING count(*) >= ${minSolves}
    ORDER BY avg(s.server_solve_ms) ${dir}
    LIMIT ${limit}
  `).then((r) => Array.isArray(r) ? r : r.rows);

  return rows.map((r) => {
    const h = scoreWord(r.word);
    return {
      puzzleId: r.puzzle_id,
      dayNumber: r.day_number,
      date: r.date,
      answer: r.word,
      solves: r.solves,
      avgMs: r.avg_ms,
      heuristicScore: h.score,
      tier: h.tier,
    };
  });
}

export interface PuzzleCalibrationPoint {
  puzzleId: number;
  dayNumber: number;
  answer: string;
  heuristic: number;
  observedAvgMs: number;
  /** Observed − predicted (from OLS regression line). Signed. */
  residual: number;
}

export interface PuzzleCalibrationResult {
  points: PuzzleCalibrationPoint[];
  /** OLS line: observedMs = slope * heuristic + intercept */
  slope: number;
  intercept: number;
  rSquared: number;
  /** Standard deviation of residuals, used to flag outliers (|z| > 1). */
  residualStdDev: number;
}

/**
 * Heuristic score × observed solve time, one point per puzzle with
 * enough solves to be meaningful. Returns raw points PLUS a simple
 * OLS regression line so the Puzzles tab can draw the trend and
 * surface outliers — puzzles whose observed difficulty deviates
 * sharply from what the heuristic predicts are the signal for
 * refining the formula.
 */
export async function getPuzzleCalibration(minSolves = 10): Promise<PuzzleCalibrationResult> {
  const rows = await db.execute<{
    puzzle_id: number; day_number: number; word: string; avg_ms: number;
  }>(sql`
    SELECT
      p.id AS puzzle_id,
      p.day_number,
      p.word,
      avg(s.server_solve_ms)::int AS avg_ms
    FROM solves s
    JOIN puzzles p ON p.id = s.puzzle_id
    WHERE s.solved = true
    GROUP BY p.id, p.day_number, p.word
    HAVING count(*) >= ${minSolves}
  `).then((r) => Array.isArray(r) ? r : r.rows);

  const data = rows.map((r) => ({
    puzzleId: r.puzzle_id,
    dayNumber: r.day_number,
    answer: r.word,
    heuristic: scoreWord(r.word).score,
    observedAvgMs: r.avg_ms,
  }));

  if (data.length < 2) {
    return { points: data.map((p) => ({ ...p, residual: 0 })), slope: 0, intercept: 0, rSquared: 0, residualStdDev: 0 };
  }

  // OLS regression: y = slope * x + intercept
  const n = data.length;
  const sumX = data.reduce((a, p) => a + p.heuristic, 0);
  const sumY = data.reduce((a, p) => a + p.observedAvgMs, 0);
  const sumXY = data.reduce((a, p) => a + p.heuristic * p.observedAvgMs, 0);
  const sumXX = data.reduce((a, p) => a + p.heuristic * p.heuristic, 0);
  const meanX = sumX / n;
  const meanY = sumY / n;
  const denom = sumXX - n * meanX * meanX;
  const slope = denom === 0 ? 0 : (sumXY - n * meanX * meanY) / denom;
  const intercept = meanY - slope * meanX;

  const residuals = data.map((p) => p.observedAvgMs - (slope * p.heuristic + intercept));
  const ssRes = residuals.reduce((a, r) => a + r * r, 0);
  const ssTot = data.reduce((a, p) => a + (p.observedAvgMs - meanY) * (p.observedAvgMs - meanY), 0);
  const rSquared = ssTot === 0 ? 0 : 1 - ssRes / ssTot;
  const residualStdDev = Math.sqrt(ssRes / n);

  return {
    points: data.map((p, i) => ({ ...p, residual: residuals[i] })),
    slope,
    intercept,
    rSquared,
    residualStdDev,
  };
}

export interface UpcomingPuzzleRow {
  puzzleId: number;
  dayNumber: number;
  date: string;
  answer: string;
  heuristicScore: number;
  tier: string;
}

export async function getUpcomingPuzzles(n = 10): Promise<UpcomingPuzzleRow[]> {
  const today = getCurrentDayNumber();
  const rows = await db
    .select({ id: puzzles.id, day: puzzles.dayNumber, date: puzzles.date, word: puzzles.word })
    .from(puzzles)
    .where(sql`${puzzles.dayNumber} > ${today}`)
    .orderBy(asc(puzzles.dayNumber))
    .limit(n);
  return rows.map((r) => {
    const h = scoreWord(r.word);
    return {
      puzzleId: r.id,
      dayNumber: r.day,
      date: String(r.date),
      answer: r.word,
      heuristicScore: h.score,
      tier: h.tier,
    };
  });
}

export interface PastPuzzleRow {
  puzzleId: number;
  dayNumber: number;
  date: string;
  answer: string;
  solves: number;
  heuristicScore: number;
  tier: string;
}

/**
 * Past puzzles for the admin Puzzles tab history section. Orders
 * newest-first, excludes today (today has its own health card).
 * Solve counts are denormalized so the admin sees "was this one hard?"
 * alongside the answer.
 */
export async function getPastPuzzles(n = 20): Promise<PastPuzzleRow[]> {
  const today = getCurrentDayNumber();
  const rows = await db.execute<{
    puzzle_id: number;
    day_number: number;
    date: string;
    word: string;
    solves: number;
  }>(sql`
    SELECT p.id AS puzzle_id, p.day_number,
           to_char(p.date, 'YYYY-MM-DD') AS date, p.word,
           count(s.id) filter (where s.solved = true)::int AS solves
    FROM puzzles p
    LEFT JOIN solves s ON s.puzzle_id = p.id
    WHERE p.day_number < ${today}
    GROUP BY p.id, p.day_number, p.date, p.word
    ORDER BY p.day_number DESC
    LIMIT ${n}
  `).then((r) => Array.isArray(r) ? r : r.rows);
  return rows.map((r) => {
    const h = scoreWord(r.word);
    return {
      puzzleId: r.puzzle_id,
      dayNumber: r.day_number,
      date: r.date,
      answer: r.word,
      solves: r.solves,
      heuristicScore: h.score,
      tier: h.tier,
    };
  });
}

export async function getNeverSolvedPuzzles(): Promise<Array<{ puzzleId: number; dayNumber: number; date: string; answer: string }>> {
  const today = getCurrentDayNumber();
  const rows = await db.execute<{ puzzle_id: number; day_number: number; date: string; word: string }>(sql`
    SELECT p.id AS puzzle_id, p.day_number, to_char(p.date, 'YYYY-MM-DD') AS date, p.word
    FROM puzzles p
    LEFT JOIN solves s ON s.puzzle_id = p.id AND s.solved = true
    WHERE p.day_number <= ${today}
    GROUP BY p.id, p.day_number, p.date, p.word
    HAVING count(s.id) = 0
    ORDER BY p.day_number DESC
    LIMIT 50
  `).then((r) => Array.isArray(r) ? r : r.rows);
  return rows.map((r) => ({
    puzzleId: r.puzzle_id,
    dayNumber: r.day_number,
    date: r.date,
    answer: r.word,
  }));
}

// ── Revenue ─────────────────────────────────────────────────────────

export interface RevenueBreakdown {
  crypto: { count: number; usd: number };
  /** Card sales that are final: every sale since M6-one-premium, plus
   *  older ones whose $WORD escrow has been burned. */
  fiatBurned: { count: number; usd: number };
  /** Card sales from before M6-one-premium still waiting in escrow. */
  fiatPending: { count: number; usd: number };
  /** Fiat refunded — revenue reversed. */
  fiatRefunded: { count: number; usd: number };
  adminGrantCount: number;
  /** Total realized USD (crypto + fiat burned). Excludes pending + refunded. */
  totalRealizedUsd: number;
}

export async function getRevenueBreakdown(windowDays?: number): Promise<RevenueBreakdown> {
  const timeBound = windowDays
    ? sql`unlocked_at >= now() - (${windowDays}::int || ' days')::interval`
    : sql`true`;
  const rows = await db.execute<{
    source: string; escrow_status: string | null;
    count: number; usd: number | string | null;
  }>(sql`
    SELECT
      source,
      escrow_status,
      count(*)::int AS count,
      sum(coalesce(usdc_amount, case source
        when 'crypto' then ${CRYPTO_FALLBACK_USD}::numeric
        when 'fiat' then ${FIAT_FALLBACK_USD}::numeric
        else 0 end))::float AS usd
    FROM premium_users
    WHERE ${timeBound}
    GROUP BY source, escrow_status
  `).then((r) => Array.isArray(r) ? r : r.rows);

  const breakdown: RevenueBreakdown = {
    crypto: { count: 0, usd: 0 },
    fiatBurned: { count: 0, usd: 0 },
    fiatPending: { count: 0, usd: 0 },
    fiatRefunded: { count: 0, usd: 0 },
    adminGrantCount: 0,
    totalRealizedUsd: 0,
  };

  for (const r of rows) {
    if (r.source === 'crypto') {
      breakdown.crypto.count += r.count;
      breakdown.crypto.usd += Number(r.usd ?? 0);
    } else if (r.source === 'fiat') {
      const usd = Number(r.usd ?? 0);
      if (r.escrow_status === 'burned' || r.escrow_status === null) {
        breakdown.fiatBurned.count += r.count;
        breakdown.fiatBurned.usd += usd;
      } else if (r.escrow_status === 'pending') {
        breakdown.fiatPending.count += r.count;
        breakdown.fiatPending.usd += usd;
      } else if (r.escrow_status === 'refunded') {
        breakdown.fiatRefunded.count += r.count;
        breakdown.fiatRefunded.usd += usd;
      }
    } else if (r.source === 'admin_grant') {
      breakdown.adminGrantCount += r.count;
    }
  }
  breakdown.totalRealizedUsd = breakdown.crypto.usd + breakdown.fiatBurned.usd;
  return breakdown;
}

/**
 * Gross realized USD for the current calendar month (month-to-date).
 * Separate from the rolling 30-day series used by the trend chart
 * because a 30-day window ending today misses day 1 on the 31st of
 * long months — the Pulse net-margin math needs an exact MTD figure
 * to match the MTD-prorated op-cost side.
 */
export async function getMtdGrossRevenue(): Promise<number> {
  const rows = await db.execute<{ total: number | string }>(sql`
    SELECT coalesce(sum(
      case
        when source = 'crypto'
          then coalesce(usdc_amount, ${CRYPTO_FALLBACK_USD})
        when source = 'fiat' and (escrow_status is null or escrow_status = 'burned')
          then coalesce(usdc_amount, ${FIAT_FALLBACK_USD})
        else 0
      end
    ), 0)::float AS total
    FROM premium_users
    WHERE unlocked_at >= date_trunc('month', now())
  `).then((r) => Array.isArray(r) ? r : r.rows);
  // Explicit Number() coercion — see getRevenueSeries for the same
  // defense; the client math (e.g. `data.mtdGross - opCostMtd`)
  // would silently string-concatenate if a string slipped through.
  return Number(rows[0]?.total ?? 0);
}

export async function getRevenueSeries(days: number): Promise<Array<{ day: string; crypto: number; fiat: number }>> {
  // LEFT JOIN against a generate_series so every day in the window
  // gets a row — days without any unlock land at $0 instead of being
  // absent. Without this, the Recharts stacked bar renders a gap-ridden
  // chart that shows only the 2-3 days with actual revenue.
  const rows = await db.execute<{ day: string; crypto: number | string; fiat: number | string }>(sql`
    WITH day_series AS (
      SELECT generate_series(
        date_trunc('day', now()) - (${days - 1}::int || ' days')::interval,
        date_trunc('day', now()),
        '1 day'::interval
      ) AS day
    )
    SELECT
      to_char(ds.day, 'YYYY-MM-DD') AS day,
      coalesce(sum(
        case when pu.source = 'crypto'
             then coalesce(pu.usdc_amount, ${CRYPTO_FALLBACK_USD})
             else 0 end
      ), 0)::float AS crypto,
      coalesce(sum(
        case when pu.source = 'fiat' and (pu.escrow_status is null or pu.escrow_status = 'burned')
             then coalesce(pu.usdc_amount, ${FIAT_FALLBACK_USD})
             else 0 end
      ), 0)::float AS fiat
    FROM day_series ds
    LEFT JOIN premium_users pu
      ON date_trunc('day', pu.unlocked_at) = ds.day
    GROUP BY ds.day
    ORDER BY ds.day ASC
  `).then((r) => Array.isArray(r) ? r : r.rows);
  // Drizzle's Neon driver returns Postgres `float` as a JS number in
  // practice, but `sum(numeric)::float` can round-trip as a string
  // on some driver versions. Coerce explicitly so the Recharts
  // `StackedBar` always sees numbers (string dataKeys break the
  // bar rendering silently).
  return rows.map((r) => ({
    day: r.day,
    crypto: Number(r.crypto ?? 0),
    fiat: Number(r.fiat ?? 0),
  }));
}

// ── Anon sessions + user dossier ────────────────────────────────────

export interface AnonSessionRow {
  sessionId: string;
  solves: number;
  firstSeen: Date;
  lastActive: Date;
}

/**
 * Sessions that have played but never bound a profile or wallet.
 * Grouped by session_id from the solves table. Paginated.
 *
 * Accepts either `offset` directly OR `page` (for callers that
 * prefer 1-indexed pagination). The unified Users-tab route uses
 * offset so that a single `all` page can contiguously span both
 * registered rows and anon rows without double-counting.
 */
export async function getAnonSessions(opts: {
  page?: number; limit?: number; offset?: number; minSolves?: number; search?: string;
}): Promise<{ rows: AnonSessionRow[]; total: number }> {
  const limit = Math.min(100, Math.max(0, opts.limit ?? 50));
  const offset = opts.offset !== undefined
    ? Math.max(0, opts.offset)
    : (Math.max(1, opts.page ?? 1) - 1) * limit;
  const minSolves = opts.minSolves ?? 1;
  const searchFilter = opts.search
    ? sql`AND session_id ILIKE ${`%${opts.search}%`}`
    : sql``;

  const [totalRow] = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM (
      SELECT session_id
      FROM solves
      WHERE profile_id IS NULL AND wallet IS NULL
      ${searchFilter}
      GROUP BY session_id
      HAVING count(*) >= ${minSolves}
    ) t
  `).then((r) => Array.isArray(r) ? r : r.rows);

  const rows = await db.execute<{ session_id: string; solves: number; first_seen: Date; last_active: Date }>(sql`
    SELECT
      session_id,
      count(*) filter (where solved = true)::int AS solves,
      min(created_at) AS first_seen,
      max(created_at) AS last_active
    FROM solves
    WHERE profile_id IS NULL AND wallet IS NULL
    ${searchFilter}
    GROUP BY session_id
    HAVING count(*) >= ${minSolves}
    ORDER BY max(created_at) DESC
    LIMIT ${limit} OFFSET ${offset}
  `).then((r) => Array.isArray(r) ? r : r.rows);

  return {
    rows: rows.map((r) => ({
      sessionId: r.session_id,
      solves: r.solves,
      firstSeen: new Date(r.first_seen),
      lastActive: new Date(r.last_active),
    })),
    total: totalRow?.count ?? 0,
  };
}

export interface UserDossier {
  summary: {
    identityKind: 'profile' | 'anon';
    profileId: number | null;
    sessionId: string | null;
    handle: string | null;
    wallet: string | null;
    email: string | null;
    emailVerifiedAt: Date | null;
    createdAt: Date | null;
    premium: boolean;
    premiumSource: string | null;
    premiumReason: string | null;
    premiumGrantedBy: string | null;
  };
  solves: Array<{ puzzleId: number; dayNumber: number; answer: string; serverSolveMs: number | null; flag: string | null; createdAt: Date }>;
  funnelEvents: Array<{ eventName: string; metadata: Record<string, unknown>; createdAt: Date }>;
  wordmarks: Array<{ wordmarkId: string; earnedAt: Date; puzzleId: number | null; dayNumber: number | null }>;
  totalSolves: number;
}

export async function getUserDossier(input: { profileId?: number; sessionId?: string }): Promise<UserDossier | null> {
  if (!input.profileId && !input.sessionId) return null;

  // Resolve identity either way — by profile or by session.
  let profileRow: typeof profiles.$inferSelect | null = null;
  let sessionId = input.sessionId ?? null;
  let wallet: string | null = null;

  if (input.profileId) {
    const [p] = await db.select().from(profiles).where(eq(profiles.id, input.profileId)).limit(1);
    profileRow = p ?? null;
    wallet = profileRow?.wallet ?? null;
  }

  // Premium lookup (by wallet if present, else by profile.premiumSource)
  let premium = false;
  let premiumSource: string | null = null;
  let premiumReason: string | null = null;
  let premiumGrantedBy: string | null = null;
  if (wallet) {
    const [pu] = await db.select().from(premiumUsers).where(eq(premiumUsers.wallet, wallet)).limit(1);
    if (pu) {
      premium = true;
      premiumSource = pu.source;
      premiumReason = pu.reason ?? null;
      premiumGrantedBy = pu.grantedBy ?? null;
    }
  }
  if (!premium && profileRow?.premiumSource) {
    premium = true;
    premiumSource = profileRow.premiumSource;
    premiumReason = profileRow.reason ?? null;
    premiumGrantedBy = profileRow.grantedBy ?? null;
  }

  // Solves history — most-recent 20. Scope by profile_id when we have
  // one, otherwise by session_id, otherwise by wallet.
  const solveFilter = input.profileId
    ? sql`s.profile_id = ${input.profileId}`
    : sessionId
      ? sql`s.session_id = ${sessionId}`
      : wallet
        ? sql`s.wallet = ${wallet}`
        : sql`false`;

  const solvesRows = await db.execute<{
    puzzle_id: number; day_number: number; word: string;
    server_solve_ms: number | null; flag: string | null; created_at: Date;
  }>(sql`
    SELECT s.puzzle_id, p.day_number, p.word,
           s.server_solve_ms, s.flag, s.created_at
    FROM solves s
    JOIN puzzles p ON p.id = s.puzzle_id
    WHERE ${solveFilter}
    ORDER BY s.created_at DESC
    LIMIT 20
  `).then((r) => Array.isArray(r) ? r : r.rows);

  const [totalRow] = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM solves s WHERE ${solveFilter}
  `).then((r) => Array.isArray(r) ? r : r.rows);

  // Funnel events — scope identically.
  const feFilter = input.profileId
    ? sql`profile_id = ${input.profileId}`
    : sessionId
      ? sql`session_id = ${sessionId}`
      : wallet
        ? sql`wallet = ${wallet}`
        : sql`false`;

  const feRows = await db.execute<{ event_name: string; metadata: Record<string, unknown>; created_at: Date }>(sql`
    SELECT event_name, metadata, created_at
    FROM funnel_events
    WHERE ${feFilter}
    ORDER BY created_at DESC
    LIMIT 20
  `).then((r) => Array.isArray(r) ? r : r.rows);

  // Wordmarks — only if we have a profile/wallet identity. Join puzzles
  // to surface the user-visible day_number (puzzles.id is a serial PK
  // that drifts from the displayed puzzle number once test data fills
  // the sequence).
  let wmRows: Array<{ wordmarkId: string; earnedAt: Date; puzzleId: number | null; dayNumber: number | null }> = [];
  if (input.profileId || wallet) {
    const wmFilter = input.profileId
      ? sql`w.profile_id = ${input.profileId}`
      : sql`w.wallet = ${wallet}`;
    const raw = await db.execute<{
      wordmark_id: string;
      earned_at: Date;
      puzzle_id: number | null;
      day_number: number | null;
    }>(sql`
      SELECT w.wordmark_id, w.earned_at, w.puzzle_id, p.day_number
      FROM wordmarks w
      LEFT JOIN puzzles p ON p.id = w.puzzle_id
      WHERE ${wmFilter}
      ORDER BY w.earned_at DESC
      LIMIT 30
    `).then((r) => Array.isArray(r) ? r : r.rows);
    wmRows = raw.map((r) => ({
      wordmarkId: r.wordmark_id,
      earnedAt: new Date(r.earned_at),
      puzzleId: r.puzzle_id,
      dayNumber: r.day_number,
    }));
  }

  return {
    summary: {
      identityKind: profileRow ? 'profile' : 'anon',
      profileId: profileRow?.id ?? null,
      sessionId,
      handle: profileRow?.handle ?? null,
      wallet: wallet ?? null,
      email: profileRow?.email ?? null,
      emailVerifiedAt: profileRow?.emailVerifiedAt ?? null,
      createdAt: profileRow?.createdAt ?? null,
      premium,
      premiumSource,
      premiumReason,
      premiumGrantedBy,
    },
    solves: solvesRows.map((r) => ({
      puzzleId: r.puzzle_id,
      dayNumber: r.day_number,
      answer: r.word,
      serverSolveMs: r.server_solve_ms,
      flag: r.flag,
      createdAt: new Date(r.created_at),
    })),
    funnelEvents: feRows.map((r) => ({ eventName: r.event_name, metadata: r.metadata, createdAt: new Date(r.created_at) })),
    wordmarks: wmRows,
    totalSolves: totalRow?.count ?? 0,
  };
}

// ── Retention cohorts ───────────────────────────────────────────────

export interface RetentionRow {
  cohortWeek: string;
  size: number;
  w1Pct: number;
  w2Pct: number;
  w4Pct: number;
  w8Pct: number;
}

/**
 * Weekly cohorts keyed on session_id's first-solve date. For each
 * cohort, the percentage returning in weeks 1, 2, 4, 8 out from that
 * cohort's first-solve week. Last N weeks, newest first.
 *
 * Note: session-based retention is a floor (clearing cookies looks
 * like a new user); operator UI should surface this caveat.
 */
export async function getRetentionCohorts(weeks = 12): Promise<RetentionRow[]> {
  const rows = await db.execute<{
    cohort_week: string; size: number;
    w1: number; w2: number; w4: number; w8: number;
  }>(sql`
    WITH firsts AS (
      SELECT session_id, min(created_at)::date AS first_date
      FROM solves
      WHERE created_at >= now() - (${weeks * 7 + 56}::int || ' days')::interval
      GROUP BY session_id
    ),
    cohorts AS (
      SELECT session_id, date_trunc('week', first_date) AS cohort_week_ts, first_date
      FROM firsts
      WHERE first_date >= (now() - (${weeks * 7}::int || ' days')::interval)::date
    )
    SELECT
      to_char(c.cohort_week_ts, 'YYYY-MM-DD') AS cohort_week,
      count(distinct c.session_id)::int AS size,
      count(distinct s1.session_id)::int AS w1,
      count(distinct s2.session_id)::int AS w2,
      count(distinct s4.session_id)::int AS w4,
      count(distinct s8.session_id)::int AS w8
    FROM cohorts c
    LEFT JOIN solves s1 ON s1.session_id = c.session_id
      AND s1.created_at >= c.first_date + interval '7 days'
      AND s1.created_at <  c.first_date + interval '14 days'
    LEFT JOIN solves s2 ON s2.session_id = c.session_id
      AND s2.created_at >= c.first_date + interval '14 days'
      AND s2.created_at <  c.first_date + interval '21 days'
    LEFT JOIN solves s4 ON s4.session_id = c.session_id
      AND s4.created_at >= c.first_date + interval '28 days'
      AND s4.created_at <  c.first_date + interval '35 days'
    LEFT JOIN solves s8 ON s8.session_id = c.session_id
      AND s8.created_at >= c.first_date + interval '56 days'
      AND s8.created_at <  c.first_date + interval '63 days'
    GROUP BY c.cohort_week_ts
    ORDER BY c.cohort_week_ts DESC
  `).then((r) => Array.isArray(r) ? r : r.rows);

  return rows.map((r) => ({
    cohortWeek: r.cohort_week,
    size: r.size,
    w1Pct: r.size > 0 ? r.w1 / r.size : 0,
    w2Pct: r.size > 0 ? r.w2 / r.size : 0,
    w4Pct: r.size > 0 ? r.w4 / r.size : 0,
    w8Pct: r.size > 0 ? r.w8 / r.size : 0,
  }));
}

// ── Funnel extensions ───────────────────────────────────────────────

const CANONICAL_FUNNEL = [
  'stats_opened',
  'premium_gate_shown',
  'upgrade_clicked',
  'checkout_started',
  'checkout_completed',
] as const;

export async function getFunnelDropOff(window: '24h' | '7d' | '30d' | 'all' = '7d'): Promise<FunnelDropOffRow[]> {
  const since = windowIntervalSql(window);
  const timeBound = since ? sql`created_at >= ${since}` : sql`true`;
  const rows = await db.execute<{ event_name: string; sessions: number }>(sql`
    SELECT event_name, count(distinct session_id)::int AS sessions
    FROM funnel_events
    WHERE ${timeBound}
    GROUP BY event_name
  `).then((r) => Array.isArray(r) ? r : r.rows);

  const byName = new Map(rows.map((r) => [r.event_name, r.sessions] as const));
  const firstCount = byName.get(CANONICAL_FUNNEL[0]) ?? 0;
  let prevCount = firstCount;

  return CANONICAL_FUNNEL.map((stage, i) => {
    const sessions = byName.get(stage) ?? 0;
    const retainedFromPrev = i === 0 ? null : prevCount > 0 ? sessions / prevCount : 0;
    const retainedFromStart = firstCount > 0 ? sessions / firstCount : 0;
    prevCount = sessions;
    return { stage, sessions, retainedFromPrev, retainedFromStart };
  });
}

export async function getFunnelEntryPoints(window: '24h' | '7d' | '30d' | 'all' = '7d'): Promise<FunnelEntryPointRow[]> {
  const since = windowIntervalSql(window);
  const timeBound = since ? sql`created_at >= ${since}` : sql`true`;

  const rows = await db.execute<{
    feature: string; shown: number; clicked: number; started: number; completed: number;
  }>(sql`
    WITH gate_sessions AS (
      SELECT metadata->>'feature' AS feature, session_id
      FROM funnel_events
      WHERE event_name = 'premium_gate_shown' AND ${timeBound}
      GROUP BY metadata->>'feature', session_id
    )
    SELECT
      gs.feature AS feature,
      count(distinct gs.session_id)::int AS shown,
      count(distinct fc.session_id)::int AS clicked,
      count(distinct fs.session_id)::int AS started,
      count(distinct fd.session_id)::int AS completed
    FROM gate_sessions gs
    LEFT JOIN funnel_events fc
      ON fc.session_id = gs.session_id AND fc.event_name = 'upgrade_clicked'
    LEFT JOIN funnel_events fs
      ON fs.session_id = gs.session_id AND fs.event_name = 'checkout_started'
    LEFT JOIN funnel_events fd
      ON fd.session_id = gs.session_id AND fd.event_name = 'checkout_completed'
    GROUP BY gs.feature
    ORDER BY shown DESC
  `).then((r) => Array.isArray(r) ? r : r.rows);

  return rows.map((r) => ({
    feature: r.feature || 'n/a',
    shown: r.shown,
    clicked: r.clicked,
    checkoutStarted: r.started,
    checkoutCompleted: r.completed,
    convertedPct: r.shown > 0 ? r.completed / r.shown : 0,
  }));
}

/**
 * Median elapsed time for each stage-to-stage hop. Null means no
 * session in the window completed that hop.
 */
export async function getFunnelTimeToStage(window: '24h' | '7d' | '30d' | 'all' = '7d'): Promise<FunnelTimeToStage> {
  const since = windowIntervalSql(window);
  // Bare `created_at` would be ambiguous across the fa/fb self-join — same
  // hazard getFunnelStats calls out. Name the alias explicitly.
  const timeBound = since ? sql`fa.created_at >= ${since}` : sql`true`;

  // Helper: median ms between min(event_a) and min(event_b) per session.
  async function median(a: string, b: string): Promise<number | null> {
    const rows = await db.execute<{ median_ms: number | null }>(sql`
      WITH paired AS (
        SELECT fa.session_id,
               extract(epoch FROM (min(fb.created_at) - min(fa.created_at))) * 1000 AS gap_ms
        FROM funnel_events fa
        JOIN funnel_events fb ON fb.session_id = fa.session_id AND fb.event_name = ${b} AND fb.created_at >= fa.created_at
        WHERE fa.event_name = ${a} AND ${timeBound}
        GROUP BY fa.session_id
      )
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY gap_ms)::float AS median_ms
      FROM paired WHERE gap_ms >= 0
    `).then((r) => Array.isArray(r) ? r : r.rows);
    return rows[0]?.median_ms ?? null;
  }

  // "first play" proxy: profile_identified or profile_created (whichever fires first for the session).
  const firstPlayToProfile = await median('profile_identified', 'profile_created');
  const profileToGate = await median('profile_created', 'premium_gate_shown');
  const gateToUpgrade = await median('premium_gate_shown', 'upgrade_clicked');
  const upgradeToCheckout = await median('upgrade_clicked', 'checkout_completed');

  return { firstPlayToProfile, profileToGate, gateToUpgrade, upgradeToCheckout };
}

// ── Op-cost ledger (admin_costs table) ──────────────────────────────

export interface OpCostRow {
  id: number;
  category: string;
  label: string;
  monthlyUsd: number;
  notes: string | null;
  updatedAt: Date;
  updatedBy: string | null;
}

export async function getOpCosts(): Promise<OpCostRow[]> {
  const rows = await db.select().from(adminCosts).orderBy(asc(adminCosts.category), asc(adminCosts.label));
  return rows.map((r) => ({
    id: r.id,
    category: r.category,
    label: r.label,
    monthlyUsd: Number(r.monthlyUsd),
    notes: r.notes,
    updatedAt: r.updatedAt,
    updatedBy: r.updatedBy,
  }));
}

export interface UpsertOpCostInput {
  id?: number;
  category: string;
  label: string;
  monthlyUsd: number;
  notes?: string | null;
  updatedBy: string;
}

export async function upsertOpCost(input: UpsertOpCostInput): Promise<OpCostRow> {
  if (input.id) {
    const [r] = await db
      .update(adminCosts)
      .set({
        category: input.category,
        label: input.label,
        monthlyUsd: String(input.monthlyUsd),
        notes: input.notes ?? null,
        updatedAt: new Date(),
        updatedBy: input.updatedBy,
      })
      .where(eq(adminCosts.id, input.id))
      .returning();
    if (!r) throw new Error(`op-cost row ${input.id} not found`);
    return {
      id: r.id, category: r.category, label: r.label,
      monthlyUsd: Number(r.monthlyUsd), notes: r.notes,
      updatedAt: r.updatedAt, updatedBy: r.updatedBy,
    };
  }
  const [r] = await db
    .insert(adminCosts)
    .values({
      category: input.category,
      label: input.label,
      monthlyUsd: String(input.monthlyUsd),
      notes: input.notes ?? null,
      updatedBy: input.updatedBy,
    })
    .returning();
  return {
    id: r.id, category: r.category, label: r.label,
    monthlyUsd: Number(r.monthlyUsd), notes: r.notes,
    updatedAt: r.updatedAt, updatedBy: r.updatedBy,
  };
}

export async function deleteOpCost(id: number): Promise<boolean> {
  const result = await db.delete(adminCosts).where(eq(adminCosts.id, id)).returning({ id: adminCosts.id });
  return result.length > 0;
}

/**
 * A paid Stripe checkout session, reduced to the two keys the DB uses
 * to record it. `externalId` is `keccak256(sessionId)` — the same key
 * the GriddlePremium contract uses for escrow idempotency.
 */
export interface StripeSessionKey {
  sessionId: string;
  externalId: string;
}

/**
 * Reconcile support: of the given paid Stripe sessions, which ones
 * already have a durable record?
 *
 * A fiat purchase lands in ONE of two shapes, so a single-table check
 * would report false gaps:
 *
 *   - **Wallet path** — `premium_users` row keyed by wallet, carrying
 *     `external_id`. This row is what actually grants premium.
 *   - **Email-only path** — no `premium_users` row at all (premium is
 *     granted through the session KV key); the durable trace is a
 *     `profiles` row carrying `stripe_session_id`.
 *
 * The wallet path ALSO writes `profiles.stripe_session_id`, but that
 * write is deliberately non-fatal in `recordFiatUnlock`, so it can be
 * missing on a row that is otherwise healthy. Checking both tables and
 * unioning the result is therefore the only test that neither
 * over-reports nor under-reports.
 *
 * Returns the set of session ids that ARE recorded. Anything absent
 * from the set is a gap: money taken, nothing delivered.
 */
export async function findRecordedStripeSessions(
  sessions: StripeSessionKey[],
): Promise<Set<string>> {
  const recorded = new Set<string>();
  if (sessions.length === 0) return recorded;

  const sessionIds = sessions.map((s) => s.sessionId);
  const externalIds = sessions.map((s) => s.externalId);

  const [premiumRows, profileRows] = await Promise.all([
    db
      .select({ externalId: premiumUsers.externalId })
      .from(premiumUsers)
      .where(inArray(premiumUsers.externalId, externalIds)),
    db
      .select({ stripeSessionId: profiles.stripeSessionId })
      .from(profiles)
      .where(inArray(profiles.stripeSessionId, sessionIds)),
  ]);

  const recordedExternalIds = new Set(
    premiumRows.map((r) => r.externalId).filter((id): id is string => !!id),
  );
  for (const row of profileRows) {
    if (row.stripeSessionId) recorded.add(row.stripeSessionId);
  }
  for (const s of sessions) {
    if (recordedExternalIds.has(s.externalId)) recorded.add(s.sessionId);
  }

  return recorded;
}
