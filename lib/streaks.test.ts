/** Run: `bun test lib/streaks.test.ts` */
import { describe, expect, test } from 'bun:test';
import { protectionCooldownDaysLeft, streakStep } from './streaks';

describe('streakStep', () => {
  test.each([
    [null, 100, 'start'],
    [100, 100, 'same-day'],
    [99, 100, 'extend'],
    [98, 100, 'one-missed'],
    [97, 100, 'reset'],
    [1, 100, 'reset'],
    // A clock that went backwards must not look like a one-day gap.
    [101, 100, 'reset'],
  ] as const)('last solved %p, today %p: %p', (last, today, step) => {
    expect(streakStep(last, today)).toBe(step);
  });
});

describe('protectionCooldownDaysLeft', () => {
  const now = new Date('2026-12-22T12:00:00Z');
  const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

  test('never used is available', () => {
    expect(protectionCooldownDaysLeft(null, now)).toBe(0);
  });
  test('just used waits the full seven days', () => {
    expect(protectionCooldownDaysLeft(now, now)).toBe(7);
  });
  test('a part day rounds up', () => {
    expect(protectionCooldownDaysLeft(ago(6 * 24 + 1), now)).toBe(1);
  });
  test('available again at exactly seven days', () => {
    expect(protectionCooldownDaysLeft(ago(7 * 24), now)).toBe(0);
  });
});
