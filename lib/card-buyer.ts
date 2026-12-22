import type Stripe from 'stripe';
import type { Address } from 'viem';
import { isValidAddress } from '@/lib/address';
import { externalIdForStripe } from '@/lib/contracts/escrowSigner';
import { getPremiumRowByWallet, getProfilePurchase } from '@/lib/db/queries';
import { isValidSessionId } from '@/lib/session-id';
import { getSessionProfile } from '@/lib/session-profile';

export interface CardBuyer {
  /** Connected at checkout, or saved on the account they were signed in to. */
  wallet: Address | null;
  /** The account of that wallet, or the one they were signed in to. */
  profileId: number | null;
  /** Set when they already had Premium from something else: refund by hand. */
  alreadyPremium: string | null;
}

/**
 * Work out who a paid card checkout belongs to. The webhook and the
 * hourly Stripe check both ask here, so a sale the webhook missed is
 * repaired for the same person the webhook would have picked.
 *
 * `justPaid` also accepts whoever is signed in on the paying browser
 * now. That holds seconds after a payment, but not days later.
 */
export async function findCardBuyer(
  session: Stripe.Checkout.Session,
  { justPaid }: { justPaid: boolean },
): Promise<CardBuyer> {
  const metadata = session.metadata ?? {};
  const connected = isValidAddress(metadata.wallet) ? metadata.wallet.toLowerCase() : null;

  // This same sale, retried: it stays with the account that has it.
  const recorded = await getProfilePurchase({ stripeSessionId: session.id });
  if (recorded) {
    const wallet = (connected ?? recorded.wallet) as Address | null;
    return { wallet, profileId: recorded.id, alreadyPremium: null };
  }

  let profile = connected ? await getProfilePurchase({ wallet: connected }) : null;
  if (!profile && Number(metadata.profileId)) {
    profile = await getProfilePurchase({ id: Number(metadata.profileId) });
  }
  // They signed in after opening checkout, or that account has since
  // been merged into another. Ask the browser session instead.
  if (justPaid && !profile && !connected && isValidSessionId(metadata.sessionId)) {
    const id = await getSessionProfile(metadata.sessionId);
    profile = id ? await getProfilePurchase({ id }) : null;
  }

  const wallet = (connected ?? profile?.wallet ?? null) as Address | null;
  const buyer = { wallet, profileId: profile?.id ?? null, alreadyPremium: null };

  const row = wallet ? await getPremiumRowByWallet(wallet) : null;
  // Also this same sale, retried.
  if (row?.externalId === externalIdForStripe(session.id)) return buyer;

  // Premium can sit on the wallet or on the account (see isPremium).
  if (row) {
    const detail = `wallet already premium via ${row.source} (externalId ${row.externalId ?? 'null'})`;
    return { ...buyer, alreadyPremium: detail };
  }
  if (profile?.premiumSource) {
    return { ...buyer, alreadyPremium: `account already premium via ${profile.premiumSource}` };
  }
  return buyer;
}
