import { NextResponse } from 'next/server';
import { getStripe, STRIPE_WEBHOOK_SECRET } from '@/lib/stripe';
import { getPremiumRowByWallet, getProfileWallet, recordFiatUnlock } from '@/lib/db/queries';
import { setSessionPremium } from '@/lib/session-premium';
import { getSessionProfile } from '@/lib/session-profile';
import { recordFunnelEvent } from '@/lib/funnel/record';
import { isValidSessionId } from '@/lib/session';
import { isValidAddress } from '@/lib/address';
import { isValidEmail, normalizeEmail } from '@/lib/email';
import { externalIdForStripe } from '@/lib/contracts/escrowSigner';
import type Stripe from 'stripe';
import type { Address } from 'viem';

/**
 * POST /api/stripe/webhook
 *
 * Handles Stripe events. On `checkout.session.completed`:
 *
 *   1. If the buyer has a wallet, connected now or saved on the account
 *      they are signed in to, write the `premium_users` row.
 *
 *   2. If not, set `griddle:session-premium:{sessionId}` in Upstash so
 *      the buyer's browser has Premium immediately, and record the
 *      purchase on their profile so signing in by email carries it to
 *      other devices. /api/premium/migrate moves it to a wallet if they
 *      connect one later.
 *
 * Nothing here touches the chain. Sales made before M6-one-premium
 * opened a $WORD escrow; the sync-escrow-burns cron still settles those.
 *
 * The session id in metadata was set by the checkout route server-side
 * from the `x-session-id` header — it matches the buyer's current
 * browser session, so the KV write is immediately visible to their
 * next page load.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<NextResponse> {
  if (!STRIPE_WEBHOOK_SECRET) {
    return NextResponse.json(
      { error: 'STRIPE_WEBHOOK_SECRET not configured' },
      { status: 503 },
    );
  }

  const signature = req.headers.get('stripe-signature');
  if (!signature) {
    return NextResponse.json({ error: 'missing stripe-signature header' }, { status: 400 });
  }

  const rawBody = await req.text();

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(rawBody, signature, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.warn('[stripe/webhook] signature verification failed', err);
    return NextResponse.json({ error: 'signature verification failed' }, { status: 400 });
  }

  if (event.type !== 'checkout.session.completed') {
    return NextResponse.json({ received: true, ignored: event.type });
  }

  const session = event.data.object as Stripe.Checkout.Session;

  if (session.payment_status !== 'paid') {
    return NextResponse.json({ received: true, ignored: 'unpaid' });
  }

  const metadata = session.metadata ?? {};
  const sessionId = isValidSessionId(metadata.sessionId) ? metadata.sessionId : null;
  const wallet =
    typeof metadata.wallet === 'string' && isValidAddress(metadata.wallet)
      ? (metadata.wallet.toLowerCase() as Address)
      : null;

  // Email source of truth — what the buyer actually entered on the
  // Stripe page. `customer_details.email` is populated post-payment;
  // fall back to the session-level `customer_email` we may have
  // prefilled at checkout-create time. Both arrive already-validated
  // by Stripe, but we re-check with our own RE so a malformed value
  // can't corrupt the DB column.
  const rawEmail = session.customer_details?.email ?? session.customer_email ?? null;
  const email = isValidEmail(rawEmail) ? normalizeEmail(rawEmail) : null;
  if (!email) {
    // A payment without an email is a red flag — every Stripe Checkout
    // Session collects one by default, so we only land here if the
    // checkout config was changed out from under us. Log and fail hard
    // so the retry cron (which reads live Stripe state) can recover
    // rather than silently burying the row without its claim anchor.
    console.error('[stripe/webhook] no email on completed session', {
      stripeSessionId: session.id,
      hasCustomerDetails: !!session.customer_details,
    });
    return NextResponse.json({ error: 'missing email on completed session' }, { status: 500 });
  }

  if (!sessionId) {
    console.error('[stripe/webhook] missing or malformed sessionId in metadata', {
      stripeSessionId: session.id,
    });
    return NextResponse.json({ error: 'missing sessionId in metadata' }, { status: 500 });
  }

  try {
    // A buyer signed in by email may have a wallet on their account that
    // isn't connected in this browser. Record the sale against it, so it
    // holds in every browser and in every game that shares Premium.
    const profileId = wallet ? null : await getSessionProfile(sessionId);
    const buyerWallet =
      wallet ?? (profileId != null ? await getProfileWallet(profileId) : null);

    if (buyerWallet) {
      // The wallet may already have Premium from another purchase or a
      // grant. Keep that row, log loudly, and refund this charge by hand.
      // A matching externalId means Stripe is retrying THIS session, so
      // let it through; the write below is idempotent.
      const externalId = externalIdForStripe(session.id);
      const existing = await getPremiumRowByWallet(buyerWallet);
      if (existing && existing.externalId !== externalId) {
        console.warn('[stripe/webhook] wallet already premium, manual refund required', {
          wallet: buyerWallet,
          existingSource: existing.source,
          existingExternalId: existing.externalId,
          thisSessionExternalId: externalId,
          existingUnlockedAt: existing.unlockedAt,
          stripeSessionId: session.id,
        });
        // Still counted: we did receive the payment.
        try {
          await recordFunnelEvent(
            { name: 'checkout_completed', method: 'fiat' },
            { sessionId, wallet: buyerWallet, idempotencyKey: event.id },
          );
        } catch (err) {
          console.warn('[stripe/webhook] funnel telemetry emit failed', err);
        }
        return NextResponse.json({
          received: true,
          sessionId: session.id,
          note: 'wallet already premium, manual refund required',
        });
      }

      await recordFiatUnlock({
        stripeSessionId: session.id,
        wallet: buyerWallet,
        externalId,
        amountCents: session.amount_total,
        email,
      });
    } else {
      // No wallet: two complementary bindings.
      //   (a) Session KV. Immediate Premium for the buyer's browser.
      //   (b) A profile. Signed-in buyers get it on their account;
      //       otherwise a new email-only profile is created that they
      //       can claim later by signing in with that email.
      await setSessionPremium(sessionId, session.id, session.amount_total);
      try {
        await recordFiatUnlock({
          stripeSessionId: session.id,
          externalId: externalIdForStripe(session.id),
          email,
          signedInProfileId: profileId,
        });
      } catch (err) {
        console.error(
          '[stripe/webhook] profile write failed, session KV still grants premium on this device',
          err,
        );
      }
    }
  } catch (err) {
    console.error('[stripe/webhook] failed to record unlock', err);
    return NextResponse.json({ error: 'failed to record unlock' }, { status: 500 });
  }

  try {
    await recordFunnelEvent(
      { name: 'checkout_completed', method: 'fiat' },
      { sessionId, wallet, idempotencyKey: event.id },
    );
  } catch (err) {
    console.warn('[stripe/webhook] funnel telemetry emit failed', err);
  }

  return NextResponse.json({ received: true, sessionId: session.id });
}
