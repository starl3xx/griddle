import { NextResponse } from 'next/server';
import { getSessionId } from '@/lib/session';
import { isSessionPremium } from '@/lib/premium-check';

/**
 * GET /api/premium/session
 *
 * Returns `{ premium: boolean }` for the current browser session. Used by
 * GameClient on page load, and polled after a card payment. Uses the same
 * check as every gated route, so a card buyer who signs in by email on a
 * second device sees Premium there too.
 *
 * The session id is read from the `x-session-id` header, which middleware
 * sets on every request. It never comes from the client body.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  const sessionId = await getSessionId();
  return NextResponse.json({ premium: await isSessionPremium(sessionId) });
}
