import type { ReactNode } from 'react';

export interface FaqItem {
  question: string;
  answer: ReactNode;
}

/**
 * Canonical FAQ content shared between the standalone /faq page and
 * the inline accordion in Settings. Ordered as an implicit hierarchy:
 * how-to-play → profile/sign-in → premium/features → fiat → crypto.
 * Keep copy terse — the longer-form FAQ lives in FAQ.md at the repo root.
 */
export const FAQ_ITEMS: FaqItem[] = [
  {
    question: 'How do I play?',
    answer: (
      <>
        Find the hidden 9-letter word using every cell in the 3×3 grid exactly once.
        Tap cells or type to build your word — consecutive letters in the word cannot be
        orthogonal neighbors in the grid (diagonals are always fine). A new puzzle drops
        every day at midnight UTC.
      </>
    ),
  },
  {
    question: 'When do new puzzles drop?',
    answer: (
      <>
        New puzzles go live at 00:00 UTC every day. The previous day’s puzzle closes and
        moves into the archive, which is Premium-only.
      </>
    ),
  },
  {
    question: 'Do I need an account to play?',
    answer: (
      <>
        No. Griddle is fully playable anonymously — solve, share, walk away. Signing in
        adds streak tracking, leaderboard placement, a personal archive, and $WORD rewards
        at streak milestones. Anonymous solves in the same browser attach to your profile
        retroactively if you sign in later.
      </>
    ),
  },
  {
    question: 'How do I sign in?',
    answer: (
      <>
        Tap the gear icon (top-right) → Sign in. Three paths work: connect a wallet, email
        magic-link (no password, 15-minute expiry), or Farcaster inside a mini-app. They
        all produce a real profile, and combining any of them later merges into one.
      </>
    ),
  },
  {
    question: 'Is a crypto wallet required?',
    answer: (
      <>
        No. You can play and track solves without a wallet. Connecting a wallet links your
        history across devices and lets you pay for Premium with USDC. Paying by card works
        without a wallet. Sign in before you pay and Premium follows you to other devices.
        When you connect a wallet, you sign a short message to prove it’s yours. That’s free
        and can’t move your funds.
      </>
    ),
  },
  {
    question: 'What is Premium?',
    answer: (
      <>
        Griddle Premium is a one-time unlock (no subscription). It gives you the daily
        leaderboard, the full puzzle archive, streak protection, unassisted mode, and
        Wordmarks. It costs $5, by card, Apple Pay, or USDC.
      </>
    ),
  },
  {
    question: 'What is unassisted mode?',
    answer: (
      <>
        When unassisted mode is on, the green and dimmed cell hints are hidden during play.
        You can still use Backspace and Reset, but you won’t see which cells are available
        for your next move. Solving without using Backspace or Reset earns you the
        🎯 Blameless Wordmark.
      </>
    ),
  },
  {
    question: 'What is streak protection?',
    answer: (
      <>
        A Premium setting that covers one missed day. Turn it on in Settings with a wallet
        connected. If you miss a single day, your next solve carries your streak on. It’s
        ready again 7 days after it’s used, and it can’t cover two missed days in a row.
      </>
    ),
  },
  {
    question: 'What are Wordmarks?',
    answer: (
      <>
        Wordmarks are achievements earned by specific types of solves — for example, solving
        without Backspace or Reset earns the 🎯 Blameless Wordmark. More Wordmarks are coming soon.
      </>
    ),
  },
  {
    question: 'How do I use Premium on another device?',
    answer: (
      <>
        Sign in there with the same email, or connect the same wallet. If you paid by card
        without signing in, use the email you gave at checkout.
      </>
    ),
  },
  {
    question: 'What is $WORD?',
    answer: (
      <>
        $WORD is the native token shared between Griddle and our sibling game
        Let’s Have A Word. It lives on Base. You don’t need it to play or to buy Premium.
      </>
    ),
  },
  {
    question: 'How do I pay with USDC?',
    answer: (
      <>
        Connect a wallet that holds 5 USDC on Base and approve one payment. Premium unlocks as
        soon as the payment confirms, usually within a few seconds. Your wallet may add a small
        network fee.
      </>
    ),
  },
];
