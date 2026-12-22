import { NextResponse } from 'next/server';
import { getSessionId } from '@/lib/session';
import { getSessionWallet } from '@/lib/wallet-session';
import { setSessionProfileOrThrow } from '@/lib/session-profile';
import { upsertProfileForFarcaster } from '@/lib/db/queries';
import { isSessionPremium } from '@/lib/premium-check';
import { fidFromToken, isPrimaryWalletOfFid } from '@/lib/wallet-proof';

/**
 * POST /api/profile/farcaster
 *
 * Body: `{ fid, username?, displayName?, avatarUrl?, wallet?, farcasterToken? }`
 *
 * Called by GameClient when a wallet connects and inMiniApp === true.
 * Creates or updates the Farcaster user's profile (auto-merging if a
 * wallet profile already exists), then binds the profile to the
 * browser session in Upstash KV.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface FarcasterBody {
  fid: number;
  username?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
  wallet?: string | null;
  /** Quick Auth token proving the caller is `fid`. */
  farcasterToken?: string | null;
}

export async function POST(req: Request): Promise<NextResponse> {
  let body: FarcasterBody;
  try {
    body = (await req.json()) as FarcasterBody;
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 });
  }

  // Require a positive integer FID. A bare `typeof 'number'` check
  // lets floats like 1.5 through and PG silently truncates them on
  // insert into the int column, risking a unique-index collision
  // with a real user's FID.
  if (
    typeof body.fid !== 'number' ||
    !Number.isInteger(body.fid) ||
    body.fid <= 0
  ) {
    return NextResponse.json({ error: 'fid must be a positive integer' }, { status: 400 });
  }

  const sessionId = await getSessionId();

  // Security: require the wallet in the request body to match the wallet
  // already proven by this session (/api/wallet/link, earlier in the
  // connect flow).
  const sessionWallet = await getSessionWallet(sessionId);
  const requestWallet = body.wallet ? body.wallet.toLowerCase() : null;

  if (!sessionWallet || sessionWallet !== requestWallet) {
    return NextResponse.json(
      { error: 'wallet mismatch — connect wallet before updating Farcaster profile' },
      { status: 403 },
    );
  }

  // The wallet alone doesn't say which Farcaster account this is, and
  // the profile for that account gets bound to this session below. So
  // the fid needs its own proof: a Quick Auth token, or, for clients
  // that don't support one, Farcaster listing the proven wallet as that
  // account's primary address.
  const tokenFid = await fidFromToken(body.farcasterToken, req.headers.get('host') ?? '');
  if (tokenFid !== body.fid && !(await isPrimaryWalletOfFid(sessionWallet, body.fid))) {
    return NextResponse.json({ error: 'could not confirm this Farcaster account' }, { status: 403 });
  }

  // Premium gate for the Farcaster avatar. Non-premium users render a
  // username-initial monogram; the Farcaster pfp only lands in
  // avatar_url once they upgrade. isSessionPremium covers both the
  // wallet-keyed and session-keyed premium paths. Fails closed.
  const isPremium = await isSessionPremium(sessionId);

  // We still accept `displayName` in the request body for back-compat
  // with older client bundles, but it's ignored by upsertProfileForFarcaster
  // now that the profiles table no longer has a display_name column.
  // The authoritative human-readable tag is the Farcaster @username
  // (stored as `farcaster_username`) and the slugged `handle`.
  const profile = await upsertProfileForFarcaster({
    fid: body.fid,
    username: body.username ?? null,
    avatarUrl: body.avatarUrl ?? null,
    wallet: requestWallet,
    isPremium,
  });
  // Consistent with /api/profile/create and /api/auth/verify: use the
  // throwing variant so callers know for sure the binding landed.
  // The wallet-based fallback in GET /api/profile would usually cover
  // a Farcaster user reloading after a KV miss, but the contract
  // inconsistency caused real confusion in testing — every endpoint
  // that creates-and-binds should fail closed.
  try {
    await setSessionProfileOrThrow(sessionId, profile.id);
  } catch (err) {
    console.error('[profile/farcaster] setSessionProfile failed', err);
    return NextResponse.json(
      { error: 'Could not bind profile to session; please retry.' },
      { status: 503 },
    );
  }

  return NextResponse.json({
    profile: {
      id: profile.id,
      farcasterFid: profile.farcasterFid,
      farcasterUsername: profile.farcasterUsername,
      handle: profile.handle,
      avatarUrl: profile.avatarUrl,
      wallet: profile.wallet,
      email: profile.email,
      premiumSource: profile.premiumSource,
    },
  });
}
