import { createClient } from '@farcaster/quick-auth';
import { createPublicClient, getAddress, http, verifyMessage, type Address, type Hex } from 'viem';
import { base } from 'viem/chains';
import { createSiweMessage, generateSiweNonce } from 'viem/siwe';
import { kv } from './kv';
import { SITE_NAME } from './site';

/**
 * Proof that the person in a session controls a wallet.
 *
 * Premium, admin access, profiles and solve history all hang off the
 * session's wallet, so `/api/wallet/link` binds one only after a proof:
 *
 *   - a signature over a one-time message, or
 *   - inside Farcaster, a Quick Auth token for the account the wallet
 *     belongs to, which needs no prompt.
 */

const CHALLENGE_SECONDS = 600;
const CHALLENGE_KEY = (sessionId: string) => `griddle:wallet-challenge:${sessionId}`;

interface Challenge {
  wallet: string;
  message: string;
}

const publicClient = createPublicClient({ chain: base, transport: http() });
const quickAuth = createClient();

/**
 * Create the message this session must sign for this wallet. We keep the
 * whole message server-side and check the signature against that copy, so
 * nothing the client says about its contents needs parsing or trusting.
 *
 * `host` is the request's Host header. Wallets warn when it differs from
 * the page asking, which is what stops a look-alike site from getting a
 * player to sign a message meant for someone else's session here.
 */
export async function createWalletChallenge(
  sessionId: string,
  wallet: string,
  host: string,
): Promise<string> {
  const now = Date.now();
  const message = createSiweMessage({
    address: getAddress(wallet),
    chainId: base.id,
    domain: host,
    uri: `https://${host}`,
    version: '1',
    nonce: generateSiweNonce(),
    statement: `Connect this wallet to ${SITE_NAME}. This is free and does not send a transaction.`,
    issuedAt: new Date(now),
    expirationTime: new Date(now + CHALLENGE_SECONDS * 1000),
  });
  const challenge: Challenge = { wallet: wallet.toLowerCase(), message };
  await kv.set(CHALLENGE_KEY(sessionId), challenge, { ex: CHALLENGE_SECONDS });
  return message;
}

/**
 * Check a signature against the session's outstanding message. The
 * message is used up whatever the result. Throws if Base can't be
 * reached, so a caller can tell "wrong" from "try again".
 */
export async function checkWalletSignature(
  sessionId: string,
  wallet: string,
  signature: Hex,
): Promise<boolean> {
  const challenge = await kv.getdel<Challenge>(CHALLENGE_KEY(sessionId));
  if (!challenge || challenge.wallet !== wallet.toLowerCase()) return false;
  const input = { address: wallet as Address, message: challenge.message, signature };
  // Ordinary wallets can be checked right here. Smart wallets, such as
  // Coinbase Smart Wallet, need a contract call, even before they are
  // deployed (ERC-1271 and ERC-6492).
  const local = await verifyMessage(input).catch(() => false);
  return local || (await publicClient.verifyMessage(input));
}

/**
 * The Farcaster account a Quick Auth token proves, or null. A token is
 * issued for one site, so one taken from another mini app fails here.
 */
export async function fidFromToken(token: unknown, host: string): Promise<number | null> {
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096) return null;
  // The bare domain redirects to www, and the Farcaster client may name
  // either one in the token.
  const bare = host.replace(/^www\./, '');
  for (const domain of [host, host === bare ? `www.${bare}` : bare]) {
    try {
      const payload = await quickAuth.verifyJwt({ token, domain });
      const fid = Number(payload.sub);
      return Number.isInteger(fid) && fid > 0 ? fid : null;
    } catch {
      /* not issued for this domain, or not valid at all */
    }
  }
  return null;
}

/** Is this the wallet Farcaster lists as the account's primary address? */
export async function isPrimaryWalletOfFid(wallet: string, fid: number): Promise<boolean> {
  try {
    const res = await fetch(
      `https://api.farcaster.xyz/fc/primary-address?fid=${fid}&protocol=ethereum`,
      { signal: AbortSignal.timeout(3000), cache: 'no-store' },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as {
      result?: { address?: { fid?: number; address?: string } };
    };
    const found = data.result?.address;
    return found?.fid === fid && found.address?.toLowerCase() === wallet.toLowerCase();
  } catch {
    return false;
  }
}
