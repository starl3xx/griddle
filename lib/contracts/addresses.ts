/**
 * Contract addresses on Base mainnet, read from env lazily.
 *
 * Evaluated on-access rather than at module load because Next 14's
 * build-time page data collection runs module top-level code without
 * env vars populated. Throwing on import would break `bun build` even
 * though the values are fine at runtime on Vercel.
 */

function parse(value: string | undefined): `0x${string}` | null {
  if (!value || value === '' || !/^0x[a-fA-F0-9]{40}$/.test(value)) return null;
  return value.toLowerCase() as `0x${string}`;
}

/**
 * GriddlePremium contract. New purchases no longer touch it. Still
 * needed to settle card sales made before M6-one-premium, whose $WORD
 * sits in its escrow, and to honour an unlock sent from an old tab.
 */
export function getGriddlePremiumAddress(): `0x${string}` | null {
  return parse(process.env.NEXT_PUBLIC_GRIDDLE_PREMIUM_ADDRESS);
}

/**
 * Wallet that receives USDC Premium payments. Public by nature: players
 * send to it. Defaults to the revenue wallet shared with Lexigotchi,
 * whose Shop sales land there too, which is why `findUsdcPayment` only
 * accepts the exact Premium price. Env can override it for testing.
 */
export function getPremiumTreasuryAddress(): `0x${string}` {
  const fromEnv = parse(process.env.NEXT_PUBLIC_PREMIUM_TREASURY_ADDRESS);
  return fromEnv ?? '0xf606145af72ddb5d2cad146ac0a9c05d32367f1a';
}

/**
 * Native Base USDC. Defaults to the canonical address so the crypto
 * flow works out-of-the-box on mainnet; still overridable via env for
 * testnets / forks.
 */
export function getUsdcAddress(): `0x${string}` {
  const fromEnv = parse(process.env.NEXT_PUBLIC_USDC_ADDRESS);
  return fromEnv ?? '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
}

export const CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? '8453');
