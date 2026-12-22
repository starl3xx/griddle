import { erc20Abi, parseEventLogs, type Address, type Log } from 'viem';

/**
 * Find a payment of exactly `amount` USDC to our treasury inside a
 * transaction's logs.
 *
 * The amount must match exactly because the treasury is shared: every
 * Lexigotchi Shop sale sends 80% of its price from the buyer to the same
 * wallet. With "at least the price", a $10 Shop item would buy Premium.
 *
 * Everything returned comes from the chain. `from` is taken from the
 * Transfer event rather than the transaction sender because a smart
 * wallet's transaction is sent by a bundler, not by the player.
 *
 * Replaying someone else's hash is harmless: it can only ever grant
 * premium to the wallet that paid.
 */
export function findUsdcPayment(input: {
  logs: Log[];
  usdc: Address;
  treasury: Address;
  amount: bigint;
}): { from: Address; amount: bigint } | null {
  const usdc = input.usdc.toLowerCase();
  const treasury = input.treasury.toLowerCase();
  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: input.logs.filter((l) => l.address.toLowerCase() === usdc),
  });
  for (const { args } of transfers) {
    if (args.to.toLowerCase() === treasury && args.value === input.amount) {
      return { from: args.from.toLowerCase() as Address, amount: args.value };
    }
  }
  return null;
}
