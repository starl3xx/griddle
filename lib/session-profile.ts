import { eq } from 'drizzle-orm';
import { db } from './db/client';
import { profiles } from './db/schema';
import { kv } from './kv';
import { getSessionWallet } from './wallet-session';

/**
 * Server-side session → profile id binding in Upstash.
 *
 * Mirrors the `wallet-session.ts` pattern. After a user verifies a
 * magic link (or creates a handle-only profile), their profile id is
 * stored here so `/api/profile` can return their profile without a
 * wallet or cookie session.
 *
 * TTL: 1 year — profiles persist long-term, so the session binding
 * should too. If the user clears cookies / gets a new session, they
 * lose the binding and must re-authenticate (magic link again).
 */

const KEY = (sessionId: string) => `griddle:session-account:${sessionId}`;
// Written before linking a wallet required proof. See keepOldBinding.
const OLD_KEY = (sessionId: string) => `griddle:session-profile:${sessionId}`;
const ONE_YEAR = 60 * 60 * 24 * 365;

export async function getSessionProfile(sessionId: string): Promise<number | null> {
  try {
    const [current, old] = await kv.mget<[number | null, number | null]>(
      KEY(sessionId),
      OLD_KEY(sessionId),
    );
    if (current != null || old == null) return current;
    return await keepOldBinding(sessionId, old);
  } catch (err) {
    console.warn(`[session-profile] get failed for ${sessionId}:`, err);
    return null;
  }
}

/**
 * Decide once whether a binding from before wallet proof still counts.
 *
 * Connecting a wallet used to bind its profile without proof, and the
 * old key doesn't say how it was written. So a profile that has a wallet
 * is kept only if this session has now proven that wallet; otherwise the
 * player signs in again, by wallet or email. A profile without a wallet
 * can't have come from that path and carries over untouched.
 */
async function keepOldBinding(sessionId: string, profileId: number): Promise<number | null> {
  const [row] = await db
    .select({ wallet: profiles.wallet })
    .from(profiles)
    .where(eq(profiles.id, profileId))
    .limit(1);
  const keep =
    row !== undefined &&
    (row.wallet === null || row.wallet.toLowerCase() === (await getSessionWallet(sessionId)));
  // NX: a sign-in that landed since the read above wins.
  if (keep) await kv.set(KEY(sessionId), profileId, { ex: ONE_YEAR, nx: true });
  await kv.del(OLD_KEY(sessionId));
  return kv.get<number>(KEY(sessionId));
}

/**
 * Bind a profile id to the session. Throws on KV failure — every
 * caller (magic-link verify, profile/create, profile/farcaster) runs
 * in a create-and-bind flow where a silent failure would strand the
 * user with a DB row and no session anchor. The previous non-throwing
 * variant was removed after all callers converged on fail-closed
 * semantics.
 */
export async function setSessionProfileOrThrow(
  sessionId: string,
  profileId: number,
): Promise<void> {
  await kv.set(KEY(sessionId), profileId, { ex: ONE_YEAR });
}
