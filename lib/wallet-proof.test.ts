/** Run: `bun test lib/wallet-proof.test.ts` */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import * as viem from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const store = new Map<string, unknown>();
mock.module('@/lib/kv', () => ({
  kv: {
    set: async (k: string, v: unknown) => void store.set(k, v),
    getdel: async (k: string) => {
      const v = store.get(k) ?? null;
      store.delete(k);
      return v;
    },
  },
}));
// The contract check for smart wallets. Off unless a test turns it on.
let onChain: () => Promise<boolean> = async () => false;
mock.module('viem', () => ({
  ...viem,
  createPublicClient: () => ({ verifyMessage: () => onChain() }),
}));
let token: { sub: number; domain: string } | null = null;
mock.module('@farcaster/quick-auth', () => ({
  createClient: () => ({
    verifyJwt: async ({ domain }: { domain: string }) => {
      if (!token || token.domain !== domain) throw new Error('invalid token');
      return { sub: token.sub };
    },
  }),
}));

const { checkWalletSignature, createWalletChallenge, fidFromToken } = await import('./wallet-proof');

const HOST = 'griddle.fun';
const player = privateKeyToAccount(generatePrivateKey());
const attacker = privateKeyToAccount(generatePrivateKey());

beforeEach(() => {
  store.clear();
  onChain = async () => false;
  token = null;
});

describe('wallet signature', () => {
  test('the message names the site, the wallet and that it is free', async () => {
    const message = await createWalletChallenge('s1', player.address, HOST);
    expect(message).toStartWith(`${HOST} wants you to sign in with your Ethereum account:\n${player.address}`);
    expect(message).toContain('does not send a transaction');
  });
  test('accepts the owner, once', async () => {
    const signature = await player.signMessage({ message: await createWalletChallenge('s1', player.address, HOST) });
    expect(await checkWalletSignature('s1', player.address, signature)).toBe(true);
    expect(await checkWalletSignature('s1', player.address, signature)).toBe(false);
  });
  test('rejects someone else signing for the wallet', async () => {
    const signature = await attacker.signMessage({ message: await createWalletChallenge('s1', player.address, HOST) });
    expect(await checkWalletSignature('s1', player.address, signature)).toBe(false);
  });
  test('rejects a signature made for another session', async () => {
    const signature = await player.signMessage({ message: await createWalletChallenge('s1', player.address, HOST) });
    await createWalletChallenge('s2', player.address, HOST);
    expect(await checkWalletSignature('s2', player.address, signature)).toBe(false);
  });
  test('rejects a message issued for a different wallet', async () => {
    const signature = await attacker.signMessage({ message: await createWalletChallenge('s1', attacker.address, HOST) });
    onChain = async () => true;
    expect(await checkWalletSignature('s1', player.address, signature)).toBe(false);
  });
  test('rejects a signature when no message was issued', async () => {
    onChain = async () => true;
    expect(await checkWalletSignature('s1', player.address, '0x12')).toBe(false);
  });
  test('accepts a smart wallet its contract vouches for', async () => {
    await createWalletChallenge('s1', player.address, HOST);
    onChain = async () => true;
    expect(await checkWalletSignature('s1', player.address, '0x1234')).toBe(true);
  });
  test('reports a network failure instead of calling the signature wrong', async () => {
    await createWalletChallenge('s1', player.address, HOST);
    onChain = async () => { throw new Error('rpc down'); };
    expect(checkWalletSignature('s1', player.address, '0x1234')).rejects.toThrow('rpc down');
  });
});

describe('Farcaster token', () => {
  test('gives the account for a token issued to this site', async () => {
    token = { sub: 42, domain: HOST };
    expect(await fidFromToken('t', HOST)).toBe(42);
  });
  test('treats griddle.fun and www.griddle.fun as the same site', async () => {
    token = { sub: 42, domain: 'griddle.fun' };
    expect(await fidFromToken('t', 'www.griddle.fun')).toBe(42);
    token = { sub: 42, domain: 'www.griddle.fun' };
    expect(await fidFromToken('t', 'griddle.fun')).toBe(42);
  });
  test('rejects a token issued to another mini app', async () => {
    token = { sub: 42, domain: 'evil.example' };
    expect(await fidFromToken('t', HOST)).toBeNull();
  });
  test('rejects a missing or malformed token', async () => {
    token = { sub: 42, domain: HOST };
    expect(await fidFromToken(undefined, HOST)).toBeNull();
    expect(await fidFromToken('', HOST)).toBeNull();
    token = { sub: Number.NaN, domain: HOST };
    expect(await fidFromToken('t', HOST)).toBeNull();
  });
});
