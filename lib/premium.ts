/**
 * Premium is one purchase: a flat price, one time, by card or USDC.
 * Every surface that shows or charges the price reads it from here, so
 * what a player is told and what they pay cannot drift apart.
 */
export const PREMIUM_PRICE_USD = 5;
export const PREMIUM_PRICE_LABEL = `$${PREMIUM_PRICE_USD}`;
/** Stripe charges in cents. */
export const PREMIUM_PRICE_CENTS = PREMIUM_PRICE_USD * 100;
/** USDC has 6 decimals. */
export const PREMIUM_PRICE_USDC = BigInt(PREMIUM_PRICE_USD) * 1_000_000n;
/**
 * Base block from 2026-12-22, before USDC checkout opened. The receiving
 * wallet is shared, so a transfer older than this was for something else.
 */
export const PREMIUM_USDC_SINCE_BLOCK = 73_837_669n;

/**
 * The same Premium also covers Substrate (see docs/one-premium.md).
 * Flip to true when Substrate is live, so the store never sells
 * something a buyer can't open yet.
 */
export const SUBSTRATE_LIVE = false;
