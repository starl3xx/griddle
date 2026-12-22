/** Run: `bun test lib/contracts/usdcPayment.test.ts` */
import { describe, expect, test } from 'bun:test';
import { encodeAbiParameters, encodeEventTopics, erc20Abi, type Address, type Log } from 'viem';
import { PREMIUM_PRICE_USDC } from '@/lib/premium';
import { findUsdcPayment } from './usdcPayment';

const USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TREASURY: Address = '0x1111111111111111111111111111111111111111';
const PLAYER: Address = '0x2222222222222222222222222222222222222222';
const OTHER: Address = '0x3333333333333333333333333333333333333333';

function transfer(token: Address, from: Address, to: Address, value: bigint): Log {
  return {
    address: token,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from, to } }),
    data: encodeAbiParameters([{ type: 'uint256' }], [value]),
    blockHash: null, blockNumber: null, logIndex: 0,
    transactionHash: null, transactionIndex: null, removed: false,
  } as unknown as Log;
}
const find = (...logs: Log[]) =>
  findUsdcPayment({ logs, usdc: USDC, treasury: TREASURY, amount: PREMIUM_PRICE_USDC });

describe('findUsdcPayment', () => {
  test('the price is exactly 5 USDC', () => {
    expect(PREMIUM_PRICE_USDC).toBe(5_000_000n);
  });
  test('accepts a payment and reports the payer', () => {
    expect(find(transfer(USDC, PLAYER, TREASURY, 5_000_000n))).toEqual({ from: PLAYER, amount: 5_000_000n });
  });
  test('rejects one unit short', () => {
    expect(find(transfer(USDC, PLAYER, TREASURY, 4_999_999n))).toBeNull();
  });
  test('rejects a larger Lexigotchi Shop sale to the same wallet', () => {
    expect(find(transfer(USDC, PLAYER, TREASURY, 8_000_000n), transfer(USDC, PLAYER, OTHER, 2_000_000n))).toBeNull();
  });
  test('rejects two half payments', () => {
    const half = transfer(USDC, PLAYER, TREASURY, 2_500_000n);
    expect(find(half, half)).toBeNull();
  });
  test('rejects a different token', () => {
    expect(find(transfer(OTHER, PLAYER, TREASURY, 5_000_000n))).toBeNull();
  });
  test('rejects a payment to someone else', () => {
    expect(find(transfer(USDC, PLAYER, OTHER, 5_000_000n))).toBeNull();
  });
  test('finds the payment among unrelated transfers', () => {
    expect(
      find(transfer(USDC, OTHER, PLAYER, 9_000_000n), transfer(USDC, PLAYER, TREASURY, 5_000_000n)),
    ).toEqual({ from: PLAYER, amount: 5_000_000n });
  });
  test('rejects a transaction with no transfers', () => {
    expect(find()).toBeNull();
  });
});
