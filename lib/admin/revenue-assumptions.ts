/**
 * Revenue assumptions for the admin Pulse and Revenue views.
 *
 * Every sale since M6-one-premium stores what was actually paid in
 * `premium_users.usdc_amount` (dollars, for card and USDC alike), so
 * these only fill in older rows where that column is null. Do not change
 * them when the price changes: they describe past sales.
 */

/** Crypto unlocks from before the amount was recorded. */
export const CRYPTO_FALLBACK_USD = 6;

/** Card sales from before the amount was recorded, all charged $6. */
export const FIAT_FALLBACK_USD = 6;
