import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { getSessionWallet } from './wallet-session';
import { getSessionPremium } from './session-premium';
import { getSessionProfile } from './session-profile';

/**
 * Server-side "is this session premium?" check.
 *
 * Three independent sources of truth. Any one is enough:
 *
 *   1. **Session-keyed** (Upstash KV) — set by the Stripe webhook for
 *      fiat buyers who haven't connected a wallet. Fastest path.
 *   2. **Wallet-keyed** (`premium_users` table) — set by the crypto
 *      unlock flow, the Stripe migration flow, or an admin grant. We
 *      fall through here only if the session has a bound wallet AND
 *      the KV check missed.
 *
 *   3. **Profile-keyed** (`profiles.premium_source`): a card buyer with
 *      no wallet who signed in by email. Without this their Premium
 *      would exist only in the browser they paid in, and could not
 *      follow them to another device or another game.
 *
 * Uses raw SQL for the wallet lookup to sidestep the drizzle `eq()`
 * drift documented in commit 6fe4fe7 on `/api/premium/[wallet]`. The
 * drift repros specifically on the premium_users table, so keep the
 * raw SELECT here.
 *
 * Returns `false` on any error so a KV or DB flake fails closed
 * (non-premium) rather than granting premium features accidentally.
 */
export async function isSessionPremium(sessionId: string): Promise<boolean> {
  try {
    const sessionPremium = await getSessionPremium(sessionId);
    if (sessionPremium !== null) return true;

    const [wallet, profileId] = await Promise.all([
      getSessionWallet(sessionId),
      getSessionProfile(sessionId),
    ]);
    return await isPremium({ wallet, profileId });
  } catch (err) {
    console.warn('[premium-check] isSessionPremium failed:', err);
    return false;
  }
}

/**
 * Does this player own Premium? The one question every game that shares
 * Premium asks. Throws on a database error so the caller decides how to
 * fail; `isSessionPremium` fails closed.
 *
 * A profile's own wallet counts too, so an email sign-in still finds a
 * purchase made with the wallet on the same account.
 */
export async function isPremium(player: {
  wallet: string | null;
  profileId: number | null;
}): Promise<boolean> {
  const wallet = player.wallet?.toLowerCase() ?? null;
  const { profileId } = player;
  if (wallet == null && profileId == null) return false;
  const result = await db.execute<{ premium: boolean }>(sql`
    SELECT (
      EXISTS (SELECT 1 FROM premium_users WHERE wallet = ${wallet}::text)
      OR EXISTS (
        SELECT 1
        FROM profiles p
        LEFT JOIN premium_users pu ON pu.wallet = lower(p.wallet)
        WHERE p.id = ${profileId}::int
          AND (p.premium_source IS NOT NULL OR pu.wallet IS NOT NULL)
      )
    ) AS premium
  `);
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  return rows[0]?.premium === true;
}
