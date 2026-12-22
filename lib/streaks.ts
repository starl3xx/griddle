/**
 * Streak rules, kept free of I/O so they can be unit tested and shared
 * between the server (`updateStreakForSolve`) and the Settings UI.
 */

/** Days before a used streak protection becomes available again. */
export const STREAK_PROTECTION_COOLDOWN_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What a solve of TODAY's puzzle does to a streak.
 *
 *   - `start`    first counted solve ever, streak becomes 1
 *   - `same-day` already solved today, nothing changes
 *   - `extend`   solved yesterday, streak grows by 1
 *   - `one-missed` exactly one day was missed. Resets to 1 unless a
 *                protection can be spent, in which case it grows by 1.
 *   - `reset`    two or more days missed, streak becomes 1. A single
 *                protection covers a single day, never a longer gap.
 */
export type StreakStep = 'start' | 'same-day' | 'extend' | 'one-missed' | 'reset';

export function streakStep(lastSolvedDay: number | null, today: number): StreakStep {
  if (lastSolvedDay == null) return 'start';
  const gap = today - lastSolvedDay;
  if (gap === 0) return 'same-day';
  if (gap === 1) return 'extend';
  if (gap === 2) return 'one-missed';
  return 'reset';
}

/** Whole days until a used protection is available again. 0 = available now. */
export function protectionCooldownDaysLeft(usedAt: Date | null, now: Date): number {
  if (!usedAt) return 0;
  const left = STREAK_PROTECTION_COOLDOWN_DAYS * DAY_MS - (now.getTime() - usedAt.getTime());
  return left > 0 ? Math.ceil(left / DAY_MS) : 0;
}
