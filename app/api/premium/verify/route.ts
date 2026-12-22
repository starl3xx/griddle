import { NextResponse } from 'next/server';
import {
  createPublicClient,
  http,
  parseEventLogs,
  TransactionReceiptNotFoundError,
  type Address,
  type Log,
} from 'viem';
import { base } from 'viem/chains';
import { griddlePremiumAbi } from '@/lib/contracts/griddlePremiumAbi';
import {
  getGriddlePremiumAddress,
  getPremiumTreasuryAddress,
  getUsdcAddress,
} from '@/lib/contracts/addresses';
import { findUsdcPayment } from '@/lib/contracts/usdcPayment';
import {
  getProfileByWallet,
  recordCryptoUnlock,
  HandleTakenError,
  EmailTakenError,
} from '@/lib/db/queries';
import { PREMIUM_PRICE_USDC, PREMIUM_USDC_SINCE_BLOCK } from '@/lib/premium';
import { recordFunnelEvent } from '@/lib/funnel/record';
import { getSessionId } from '@/lib/session';
import { getSessionWallet } from '@/lib/wallet-session';
import { isValidAddress } from '@/lib/address';
import { checkRateLimit, rateLimitResponseInit } from '@/lib/rate-limit';
import { validateUsername } from '@/lib/username';
import { isValidEmail, normalizeEmail } from '@/lib/email';

/**
 * POST /api/premium/verify
 *
 * Body: `{ txHash: '0x…' }`
 *
 * Called by the client after the player sends USDC to our treasury. The
 * client-supplied wallet and amount are NOT trusted: this route reads
 * the transaction receipt from Base and requires all of these before
 * granting anything:
 *
 *   1. The transaction succeeded
 *   2. It carries a Transfer event from the real USDC contract
 *   3. The recipient is our treasury
 *   4. The amount is exactly the Premium price
 *   5. It was sent after USDC checkout opened
 *
 * The buyer is the Transfer event's `from`. Anything else is rejected
 * and nothing is written; the client may retry.
 *
 * A GriddlePremium `UnlockedWithUsdcSwap` event is also accepted. New
 * code never sends one, but a tab opened before M6-one-premium shipped
 * still can, and that player has paid.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const publicClient = createPublicClient({
  chain: base,
  transport: http(),
});

interface VerifyBody {
  txHash?: string;
  /**
   * Handle the player chose in the inline unlock form. Required when
   * no profile yet exists for this wallet (so we have a second identity
   * anchor alongside the wallet). Client MAY still send it on repeat
   * unlocks — validated + ignored if it would collide with another
   * profile's handle.
   */
  handle?: string;
  /**
   * Optional email from the inline unlock form. Stored on
   * `premium_users.email` and `profiles.email`. When present it
   * becomes the durable claim anchor for later magic-link sign-in on
   * a different device.
   */
  email?: string;
}

export async function POST(req: Request): Promise<NextResponse> {
  const premiumAddress = getGriddlePremiumAddress();

  let body: VerifyBody;
  try {
    body = (await req.json()) as VerifyBody;
  } catch {
    return NextResponse.json({ error: 'invalid json body' }, { status: 400 });
  }

  // Lowercased so the same payment always matches its recorded sale.
  const txHash = typeof body.txHash === 'string' ? body.txHash.toLowerCase() : '';
  if (!/^0x[a-f0-9]{64}$/.test(txHash)) {
    return NextResponse.json({ error: 'txHash must be 0x + 64 hex' }, { status: 400 });
  }

  // Optional handle — validated here rather than deeper in the stack
  // so a bad handle rejects with 400 before we kick off a receipt
  // read. Null when the client didn't collect one (signed-in user with
  // a profile already, or pre-M6 client that doesn't know about the
  // inline form).
  let handle: string | null = null;
  if (typeof body.handle === 'string' && body.handle.trim().length > 0) {
    const normalized = body.handle.trim().toLowerCase();
    const validation = validateUsername(normalized);
    if (!validation.valid) {
      return NextResponse.json(
        { error: validation.error ?? 'invalid handle' },
        { status: 400 },
      );
    }
    handle = normalized;
  }

  // Optional email — same permissive stance. A malformed email is
  // still a 400 (typo caught early beats a silently-dropped claim
  // anchor) but omitting it entirely is fine: handle + wallet already
  // give us two anchors on the crypto path.
  let email: string | null = null;
  if (typeof body.email === 'string' && body.email.trim().length > 0) {
    if (!isValidEmail(body.email)) {
      return NextResponse.json({ error: 'invalid email' }, { status: 400 });
    }
    email = normalizeEmail(body.email);
  }

  const sessionId = await getSessionId();
  const rl = await checkRateLimit(`premium-verify:${sessionId}`, 10, 60);
  if (!rl.allowed) {
    return new NextResponse(
      JSON.stringify({ error: 'too many verify attempts, slow down' }),
      rateLimitResponseInit(rl),
    );
  }

  let receipt: Awaited<ReturnType<typeof publicClient.getTransactionReceipt>>;
  try {
    receipt = await publicClient.getTransactionReceipt({ hash: txHash as `0x${string}` });
  } catch (err) {
    // 404 only when Base says it has no such transaction. The client
    // takes a lasting 404 as a lost payment and offers to start over.
    if (!(err instanceof TransactionReceiptNotFoundError)) {
      console.error('[premium/verify] could not read Base', err);
      return NextResponse.json({ error: 'could not reach Base; please retry' }, { status: 503 });
    }
    return NextResponse.json(
      { error: 'transaction not yet indexed; retry shortly' },
      { status: 404 },
    );
  }

  if (receipt.status !== 'success') {
    return NextResponse.json({ error: 'transaction reverted', code: 'payment_invalid' }, { status: 400 });
  }

  const usdcPayment =
    receipt.blockNumber >= PREMIUM_USDC_SINCE_BLOCK
      ? findUsdcPayment({
          logs: receipt.logs,
          usdc: getUsdcAddress(),
          treasury: getPremiumTreasuryAddress(),
          amount: PREMIUM_PRICE_USDC,
        })
      : null;
  const payment =
    usdcPayment ||
    (premiumAddress && findLegacyUnlock(receipt.logs, premiumAddress)) ||
    null;
  if (!payment) {
    return NextResponse.json(
      { error: 'no Premium payment found in this transaction', code: 'payment_invalid' },
      { status: 400 },
    );
  }
  const wallet = payment.from;
  const usdcIn = payment.amount;

  if (!isValidAddress(wallet)) {
    return NextResponse.json({ error: 'payer is not a valid address' }, { status: 400 });
  }

  // The form is only shown to a wallet with no username yet, so once
  // there is one, ignore whatever identity the caller sent.
  const existingProfile = await getProfileByWallet(wallet);
  if (existingProfile?.handle) {
    handle = null;
    email = null;
  } else if (existingProfile?.email) {
    email = null;
  }

  // Transaction hashes are public, so anyone can call this route with
  // someone else's payment. Only the payer may name the account: a
  // stranger's email here would let them sign in as the payer.
  let identityIgnored = false;
  if ((await getSessionWallet(sessionId)) !== wallet) {
    identityIgnored = handle !== null || email !== null;
    handle = null;
    email = null;
  }

  // Attempt the unlock with the supplied identity anchors. Two typed
  // errors from upsertProfile need opposite treatment:
  //
  //   - `HandleTakenError`: another profile (with a verified identity)
  //     owns this handle. Surface as 409 so the client re-opens the
  //     identity form with the already-landed txHash preserved;
  //     subsequent retries only re-call this verify route, never the
  //     on-chain payment.
  //
  //   - `EmailTakenError`: another profile owns this email. Retrying
  //     the form can't fix it, so we retry server-side with email=null
  //     so the handle still lands on the profile. The `premium_users`
  //     row already captured the email as a transaction snapshot
  //     (no unique constraint there), so the audit trail survives
  //     even though the profile doesn't adopt the collided email.
  //     Client is told via `emailTaken: true` so the UI can explain.
  let emailTaken = false;
  try {
    await recordCryptoUnlock({ wallet, txHash, usdcAmount: usdcIn, handle, email });
  } catch (err) {
    if (err instanceof HandleTakenError) {
      return NextResponse.json(
        { error: 'That username is taken.', code: 'handle_taken', wallet, txHash },
        { status: 409 },
      );
    }
    if (err instanceof EmailTakenError) {
      console.warn(
        '[premium/verify] email already owned by another profile; retrying without email',
        { wallet, txHash },
      );
      emailTaken = true;
      try {
        await recordCryptoUnlock({
          wallet,
          txHash,
          usdcAmount: usdcIn,
          handle,
          email: null,
        });
      } catch (retryErr) {
        // Retry can still fail if the handle is ALSO taken — surface
        // as 409 so the client can re-prompt. Any other error is a
        // 500. The payment already landed, and the client keeps the
        // hash so the player can check again.
        if (retryErr instanceof HandleTakenError) {
          return NextResponse.json(
            { error: 'That username is taken.', code: 'handle_taken', wallet, txHash },
            { status: 409 },
          );
        }
        console.error('[premium/verify] retry-without-email also failed', retryErr);
        return NextResponse.json(
          { error: 'failed to record unlock' },
          { status: 500 },
        );
      }
    } else {
      console.error('[premium/verify] recordCryptoUnlock failed', err);
      return NextResponse.json(
        { error: 'failed to record unlock' },
        { status: 500 },
      );
    }
  }

  try {
    await recordFunnelEvent(
      { name: 'checkout_completed', method: 'crypto' },
      { sessionId, wallet, idempotencyKey: `crypto:${txHash}` },
    );
  } catch (err) {
    console.warn('[premium/verify] funnel telemetry emit failed', err);
  }

  return NextResponse.json({ premium: true, wallet, txHash, emailTaken, identityIgnored });
}

/** An unlock paid through the GriddlePremium contract by an old tab. */
function findLegacyUnlock(
  logs: Log[],
  premiumAddress: Address,
): { from: Address; amount: bigint } | null {
  const [event] = parseEventLogs({
    abi: griddlePremiumAbi,
    eventName: 'UnlockedWithUsdcSwap',
    logs: logs.filter((l) => l.address.toLowerCase() === premiumAddress),
  });
  if (!event) return null;
  return { from: event.args.user.toLowerCase() as Address, amount: event.args.usdcIn };
}
