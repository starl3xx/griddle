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
  /** That account, when no wallet was connected. */
  profileId: number | null;
  /** Set when they already had Premium from something else: refund by hand. */
  alreadyPremium: string | null;
}

/**
 * Work out who a paid card checkout belongs to. The webhook and the
 * hourly Stripe check both ask here, so a sale the webhook missed is
 * repaired for the same person the webhook would have picked.
 */
export async function findCardBuyer(session: Stripe.Checkout.Session): Promise<CardBuyer> {
  const metadata = session.metadata ?? {};
  let wallet = isValidAddress(metadata.wallet) ? (metadata.wallet.toLowerCase() as Address) : null;
  let profileId: number | null = null;

  if (!wallet) {
    let id: number | null = Number(metadata.profileId) || null;
    let profile = id ? await getProfilePurchase(id) : null;
    // They signed in after opening checkout, or that account has since
    // been merged into another. Ask the browser session instead.
    if (!profile && isValidSessionId(metadata.sessionId)) {
      id = await getSessionProfile(metadata.sessionId);
      profile = id ? await getProfilePurchase(id) : null;
    }
    if (profile) {
      profileId = id;
      wallet = profile.wallet as Address | null;
      // This same sale, retried.
      if (profile.stripeSessionId === session.id) {
        return { wallet, profileId, alreadyPremium: null };
      }
      if (!wallet && profile.premiumSource) {
        return { wallet, profileId, alreadyPremium: `account already premium via ${profile.premiumSource}` };
      }
    }
  }

  if (wallet) {
    // A matching externalId is this same sale, retried.
    const row = await getPremiumRowByWallet(wallet);
    if (row && row.externalId !== externalIdForStripe(session.id)) {
      return {
        wallet,
        profileId,
        alreadyPremium: `wallet already premium via ${row.source} (externalId ${row.externalId ?? 'null'})`,
      };
    }
  }
  return { wallet, profileId, alreadyPremium: null };
}
