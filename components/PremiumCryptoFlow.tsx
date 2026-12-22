'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useAccount,
  useDisconnect,
  usePublicClient,
  useSwitchChain,
  useWriteContract,
} from 'wagmi';
import { createPublicClient, erc20Abi, http, type Address } from 'viem';
import { base } from 'viem/chains';
import { Crown, CircleNotch } from '@phosphor-icons/react';
import {
  getPremiumTreasuryAddress,
  getUsdcAddress,
} from '@/lib/contracts/addresses';
import { PREMIUM_PRICE_LABEL, PREMIUM_PRICE_USD, PREMIUM_PRICE_USDC } from '@/lib/premium';
import { trackEvent } from '@/lib/funnel/client';
import { validateUsername, suggestUsernameFromWallet } from '@/lib/username';
import { EMAIL_RE } from '@/lib/email';

interface PremiumCryptoFlowProps {
  /** Called once /api/premium/verify confirms the unlock server-side. */
  onUnlocked: (wallet: string) => void;
  /** Called if the user closes / cancels the flow. */
  onCancel: () => void;
}

/** A problem the player can fix, with a message written for them. */
class CheckoutError extends Error {}

/**
 * The payment hash is saved the moment the wallet returns it, and kept
 * until the server confirms or rejects it. If the player closes the
 * window or reloads after paying, reopening checkout finishes that
 * payment instead of asking for a second one.
 */
const pendingKey = (wallet: string) => `griddle:pending-premium-tx:${wallet.toLowerCase()}`;

/** How long a payment can go unseen on-chain before we offer a way out. */
const LOST_AFTER_MS = 10 * 60 * 1000;

function readPending(wallet: string): { txHash: string; sentAt: number } | null {
  try {
    const raw = JSON.parse(localStorage.getItem(pendingKey(wallet)) ?? 'null') as
      | { txHash?: string; sentAt?: number }
      | null;
    if (!raw?.txHash) return null;
    return { txHash: raw.txHash, sentAt: raw.sentAt ?? 0 };
  } catch {
    return null;
  }
}

function writePending(wallet: string, txHash: string | null, sentAt = Date.now()): void {
  try {
    if (txHash) {
      localStorage.setItem(pendingKey(wallet), JSON.stringify({ txHash, sentAt }));
    } else {
      localStorage.removeItem(pendingKey(wallet));
    }
  } catch {
    // Storage blocked. The in-memory copy still covers this window.
  }
}

/**
 * Find the payment on-chain when its saved hash leads nowhere. A wallet's
 * "speed up" gives the payment a new hash, and if the page was reloaded
 * meanwhile, nothing told us. Looks at the five hours from just before
 * it was sent. Base's own public node was rate-limiting log searches when
 * tested, so this one lookup goes to another public node.
 * `undefined` means the search itself failed, so it says nothing about
 * the payment.
 */
async function findSentPayment(
  wallet: Address,
  sentAt: number,
): Promise<string | null | undefined> {
  try {
    const client = createPublicClient({
      chain: base,
      transport: http('https://base-rpc.publicnode.com'),
    });
    const latest = await client.getBlockNumber();
    // Base makes a block every 2 seconds. Start 5 minutes early.
    const age = BigInt(Math.max(0, Math.ceil((Date.now() - sentAt) / 2000)) + 150);
    const fromBlock = latest > age ? latest - age : 0n;
    const logs = await client.getContractEvents({
      address: getUsdcAddress(),
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: wallet, to: getPremiumTreasuryAddress() },
      fromBlock,
      toBlock: latest - fromBlock > 9000n ? fromBlock + 9000n : latest,
    });
    return logs.find((l) => l.args.value === PREMIUM_PRICE_USDC)?.transactionHash ?? null;
  } catch {
    return undefined;
  }
}

type Phase =
  | 'identity'  // collecting handle (+ optional email) before tx
  | 'idle'      // ready to start the payment
  | 'preparing' // checking network and balance
  | 'paying'    // waiting for the player to approve in their wallet
  | 'verifying' // paid; waiting for the server to confirm it
  | 'done'      // unlock confirmed
  | 'error';

interface IdentityDraft {
  /** null when the client's /api/profile lookup says the profile
   *  already carries a handle — we hide the form + pass null so the
   *  server keeps the existing value. */
  handle: string | null;
  email: string | null;
}

/**
 * USDC checkout. The player sends the Premium price in USDC straight to
 * our treasury on Base, and the server reads the transaction before
 * unlocking anything. No contract, no approval, no token swap.
 *
 * Identity phase (M6): before the unlock tx fires, the user picks a
 * handle. This gives us a second durable anchor alongside the wallet
 * so the player still has an identity if they later lose the wallet
 * key. Email is collected optionally in the same form — when provided
 * it becomes a cross-device claim anchor for a later magic-link
 * sign-in. Users who are already signed in (profile with a handle
 * exists) skip straight to the tx.
 *
 * Steps:
 *   1. Prepare: make sure the wallet is on Base and holds enough USDC.
 *   2. Pay: one ordinary USDC transfer.
 *   3. Verify: POST `{txHash, handle, email}` to /api/premium/verify,
 *      which checks the payment on-chain and records the purchase.
 */
export function PremiumCryptoFlow({ onUnlocked, onCancel }: PremiumCryptoFlowProps) {
  const { address, isConnected, chainId } = useAccount();
  const { disconnect } = useDisconnect();
  // Pinned to Base: the wallet may start on another network.
  const publicClient = usePublicClient({ chainId: base.id });
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();

  const [phase, setPhase] = useState<Phase>('identity');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // True when the money has left the wallet but the server hasn't
  // confirmed it. The error pane then offers to check again, never to
  // pay again.
  const [paidUnconfirmed, setPaidUnconfirmed] = useState(false);
  // The chain has never seen the payment and enough time has passed that
  // the network has probably dropped it.
  const [looksLost, setLooksLost] = useState(false);
  // The username form can appear after paying (name taken, or coming
  // back to an unfinished payment), and must not ask for money then.
  const [hasPaid, setHasPaid] = useState(false);

  // Identity form state. `handle` is the input value; `identityDraft`
  // is the submitted-to-unlock snapshot the tx path reads.
  const [handleInput, setHandleInput] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [handleError, setHandleError] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [identityDraft, setIdentityDraft] = useState<IdentityDraft | null>(null);
  const [identityLoading, setIdentityLoading] = useState(true);

  const treasury = getPremiumTreasuryAddress();
  const usdcAddress = getUsdcAddress();

  // Guard against kicking off the unlock twice — StrictMode re-runs
  // the identity-to-idle effect, and a network hiccup could re-trigger
  // handleUnlock if we watched phase directly.
  const unlockStartedRef = useRef(false);

  // Captures the on-chain txHash the moment `writeContractAsync`
  // resolves. If `/api/premium/verify` later returns 409 (handle
  // collision) we MUST NOT run the payment again, or the buyer would
  // pay twice. On 409 we bounce to the identity form but keep
  // this ref, and the retry path only re-calls the verify endpoint
  // with the new handle. A useRef (rather than useState) so a rapid
  // re-render after 409 doesn't briefly read an old snapshot.
  const paidTxHashRef = useRef<string | null>(null);
  const sentAtRef = useRef(0);
  // Which wallet the two refs above belong to.
  const paidWalletRef = useRef<string | null>(null);

  // Premium is active, but something they typed wasn't saved. The
  // success pane then waits for a tap, because onUnlocked closes it.
  const [notSaved, setNotSaved] = useState<'email' | 'identity' | null>(null);

  // ────────────────────────────────────────────────────────────────
  // Identity preflight: see if the user already has a handle.
  // ────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!isConnected || !address) return;
    let cancelled = false;
    setIdentityLoading(true);
    if (paidWalletRef.current !== address) {
      paidWalletRef.current = address;
      const pending = readPending(address);
      paidTxHashRef.current = pending?.txHash ?? null;
      sentAtRef.current = pending?.sentAt ?? 0;
    }
    setHasPaid(paidTxHashRef.current !== null);
    (async () => {
      try {
        const res = await fetch('/api/profile');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as {
          profile: { handle: string | null; email: string | null } | null;
        };
        if (cancelled) return;
        const existingHandle = data.profile?.handle?.trim() ?? null;
        const existingEmail = data.profile?.email?.trim() ?? null;
        if (existingHandle) {
          // Already has a handle — skip the form.
          setIdentityDraft({ handle: null, email: null });
          setPhase('idle');
        } else {
          // Seed the handle suggestion from the wallet + prefill any
          // email we already know about (signed-in-but-no-handle case).
          setHandleInput(suggestUsernameFromWallet(address));
          if (existingEmail) setEmailInput(existingEmail);
          setPhase('identity');
        }
      } catch (err) {
        if (cancelled) return;
        // Profile lookup failure shouldn't block the unlock — fall
        // through to the identity form with a wallet-derived handle
        // suggestion. The server will validate it on submit.
        console.warn('[PremiumCryptoFlow] /api/profile failed — falling back to identity form', err);
        setHandleInput(suggestUsernameFromWallet(address));
        setPhase('identity');
      } finally {
        if (!cancelled) setIdentityLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [isConnected, address]);

  // ────────────────────────────────────────────────────────────────
  // Server-side verify, with the 404-retry loop and 409 short-circuit.
  // Shared between:
  //   (a) initial unlock — called with a fresh txHash from the just-
  //       landed on-chain payment
  //   (b) 409 recovery — called with the cached `paidTxHashRef` txHash
  //       after the user picks a new handle; does NOT re-run the
  //       payment flow (the money already moved on the first pass).
  // Returns a discriminated result so the caller can branch on
  // handle-taken vs. success vs. generic failure without re-parsing
  // the Response.
  // ────────────────────────────────────────────────────────────────
  const callVerify = useCallback(
    async (
      txHash: string,
      draft: IdentityDraft,
    ): Promise<
      | { kind: 'ok'; wallet: string; notSaved: 'email' | 'identity' | null }
      | { kind: 'handle_taken'; error: string }
      | { kind: 'rejected'; error: string }
      | { kind: 'error'; error: string; notFound?: boolean }
    > => {
      let verifyResult: Response | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        verifyResult = await fetch('/api/premium/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            txHash,
            ...(draft.handle ? { handle: draft.handle } : {}),
            ...(draft.email ? { email: draft.email } : {}),
          }),
        });
        if (verifyResult.ok) break;
        if (verifyResult.status === 409) break;
        if (verifyResult.status !== 404) break;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }

      if (!verifyResult) {
        return { kind: 'error', error: 'no response' };
      }

      if (verifyResult.status === 409) {
        const body = (await verifyResult.json().catch(() => ({}))) as {
          error?: string; code?: string;
        };
        if (body.code === 'handle_taken') {
          return { kind: 'handle_taken', error: body.error ?? 'That username is taken.' };
        }
        return { kind: 'error', error: body.error ?? 'Conflict during verify.' };
      }

      if (!verifyResult.ok) {
        const data = (await verifyResult.json().catch(() => ({}))) as {
          error?: string; code?: string;
        };
        return {
          // The chain says this is not a valid payment (it failed, for
          // example), so there is nothing left to wait for. Any other
          // failure keeps the hash: the player may well have paid.
          kind: data.code === 'payment_invalid' ? 'rejected' : 'error',
          error: data.error ?? 'verify failed',
          notFound: verifyResult.status === 404,
        };
      }

      const body = (await verifyResult.json()) as {
        wallet: string; emailTaken?: boolean; identityIgnored?: boolean;
      };
      return {
        kind: 'ok',
        wallet: body.wallet,
        notSaved: body.identityIgnored ? 'identity' : body.emailTaken ? 'email' : null,
      };
    },
    [],
  );

  // ────────────────────────────────────────────────────────────────
  // Confirm a payment that has already been sent (txHash is cached in
  // paidTxHashRef). Runs right after paying, after the user picks a new
  // handle, when they tap "Check again", and when they come back to an
  // unfinished payment. Never starts a payment.
  // ────────────────────────────────────────────────────────────────
  const confirmPayment = useCallback(async (draft: IdentityDraft) => {
    let txHash = paidTxHashRef.current;
    if (!txHash || !address) return;
    setPaidUnconfirmed(false);
    setLooksLost(false);
    setErrorMessage(null);
    setPhase('verifying');
    // Give the chain time to include the payment. On a timeout the
    // server check below still gets the final say.
    const receipt = await publicClient
      ?.waitForTransactionReceipt({ hash: txHash as `0x${string}`, timeout: 60_000 })
      .catch(() => null);
    // Speeding up a payment in the wallet replaces it with a new hash,
    // and the first one never lands. Follow the one that did.
    if (receipt && receipt.transactionHash !== txHash) {
      txHash = receipt.transactionHash;
      paidTxHashRef.current = txHash;
      writePending(address, txHash, sentAtRef.current);
    }
    const verify = (hash: string) => callVerify(hash, draft).catch(
      () => ({ kind: 'error' as const, error: 'network error', notFound: false }),
    );
    let result = await verify(txHash);
    let searchFailed = false;
    if (result.kind === 'error' && result.notFound) {
      const found = await findSentPayment(address, sentAtRef.current);
      searchFailed = found === undefined;
      if (found && found !== txHash) {
        paidTxHashRef.current = found;
        writePending(address, found, sentAtRef.current);
        result = await verify(found);
      }
    }
    if (result.kind === 'ok') {
      paidTxHashRef.current = null;
      writePending(address, null);
      setNotSaved(result.notSaved);
      setPhase('done');
      if (!result.notSaved) onUnlocked(result.wallet);
      return;
    }
    if (result.kind === 'handle_taken') {
      setHandleError(result.error);
      setPhase('identity');
      return;
    }
    if (result.kind === 'rejected') {
      paidTxHashRef.current = null;
      writePending(address, null);
      setErrorMessage('That payment didn’t go through. Close this window to try again.');
    } else {
      const lost = result.notFound === true && !searchFailed && Date.now() - sentAtRef.current > LOST_AFTER_MS;
      setPaidUnconfirmed(true);
      setLooksLost(lost);
      setErrorMessage(
        lost
          ? 'We can’t find your payment on Base. If your wallet shows it went through, check again. If it shows no payment, start over.'
          : 'Your payment was sent, but we can’t confirm it yet. Checking again won’t charge you.',
      );
    }
    setPhase('error');
    trackEvent({ name: 'checkout_failed', method: 'crypto', reason: 'verify_failed' });
  }, [address, callVerify, onUnlocked, publicClient]);

  // ────────────────────────────────────────────────────────────────
  // Unlock tx — runs once phase transitions to 'idle' with a draft.
  // ────────────────────────────────────────────────────────────────
  const handleUnlock = useCallback(async (draft: IdentityDraft) => {
    setErrorMessage(null);

    if (!isConnected || !address) {
      setErrorMessage('Connect a wallet first.');
      setPhase('error');
      return;
    }
    if (!publicClient) {
      setErrorMessage('USDC checkout is not available right now. You can pay by card instead.');
      setPhase('error');
      return;
    }

    // Phase mirror that the catch can read synchronously — setPhase is
    // async and `phase` from useState would be stale on the first throw.
    let currentPhase: Phase = 'preparing';

    try {
      setPhase('preparing');
      if (chainId !== base.id) await switchChainAsync({ chainId: base.id });
      const balance = await publicClient.readContract({
        address: usdcAddress,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [address],
      });
      if (balance < PREMIUM_PRICE_USDC) {
        throw new CheckoutError(
          `This wallet needs ${PREMIUM_PRICE_USD} USDC on Base. You can also pay by card.`,
        );
      }

      currentPhase = 'paying';
      setPhase('paying');
      trackEvent({ name: 'checkout_started', method: 'crypto' });
      const txHash = await writeContractAsync({
        address: usdcAddress,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [treasury, PREMIUM_PRICE_USDC],
        chainId: base.id,
      });

      // From here on the money has moved. Save the hash first, then only
      // ever confirm; handleUnlock never runs again for this payment.
      paidTxHashRef.current = txHash;
      sentAtRef.current = Date.now();
      writePending(address, txHash, sentAtRef.current);
      setHasPaid(true);
    } catch (err) {
      let reason: string = 'unknown';
      const message = err instanceof Error ? err.message : '';
      const isUserReject =
        err instanceof Error &&
        (err.name === 'UserRejectedRequestError' || /rejected|denied/i.test(message));
      // Zombie wagmi connector from stale cookie storage — see the
      // rationale in AutoConnectMiniapp. Forcing disconnect here lets
      // the auto-reconnect effect re-fire with a real Farcaster
      // connector on next tick.
      if (/getChainId is not a function/i.test(message)) {
        disconnect();
        setErrorMessage('Wallet connection hiccup. Close this window and try again in a moment.');
        reason = 'zombie_connector';
      } else if (err instanceof CheckoutError) {
        setErrorMessage(message);
        reason = 'insufficient_usdc';
      } else if (isUserReject) {
        setErrorMessage('Payment cancelled. You haven’t been charged.');
        reason = 'user_rejected';
      } else {
        console.error('[PremiumCryptoFlow] payment failed', err);
        setErrorMessage('We couldn’t start the payment. Check your wallet before you try again.');
        reason = currentPhase === 'paying' ? 'submit_failed' : 'prepare_failed';
      }
      trackEvent({ name: 'checkout_failed', method: 'crypto', reason });
      setPhase('error');
      return;
    }

    await confirmPayment(draft);
  }, [address, chainId, confirmPayment, disconnect, isConnected, publicClient, switchChainAsync, treasury, usdcAddress, writeContractAsync]);

  // Effect that reacts to phase='idle' with an identity draft:
  //
  //   - First submit: no txHash cached → run the full handleUnlock
  //     (prepare → pay → verify). unlockStartedRef prevents
  //     StrictMode's double-invoke from submitting twice.
  //
  //   - Already paid: paidTxHashRef holds the on-chain hash →
  //     confirmPayment only. This is the invariant that prevents the
  //     double-charge: handleUnlock is NEVER called once paidTxHashRef
  //     is set.
  useEffect(() => {
    if (phase !== 'idle') return;
    if (!identityDraft) return;
    if (!isConnected) return;
    if (paidTxHashRef.current) {
      // The payment already left the wallet. Fire and forget;
      // confirmPayment manages its own phase transitions.
      void confirmPayment(identityDraft);
      return;
    }
    if (unlockStartedRef.current) return;
    unlockStartedRef.current = true;
    handleUnlock(identityDraft);
  }, [phase, identityDraft, isConnected, handleUnlock, confirmPayment]);

  // Forget a payment the network dropped. Closes checkout rather than
  // paying straight away, so a second payment is always a fresh choice.
  const startOver = () => {
    if (address) writePending(address, null);
    paidTxHashRef.current = null;
    onCancel();
  };

  const handleIdentitySubmit = (ev: React.FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    setHandleError(null);
    setEmailError(null);

    const handle = handleInput.trim().toLowerCase();
    const validation = validateUsername(handle);
    if (!validation.valid) {
      setHandleError(validation.error ?? 'invalid username');
      return;
    }

    const email = emailInput.trim();
    if (email.length > 0 && !EMAIL_RE.test(email)) {
      setEmailError('That email doesn’t look right.');
      return;
    }

    setIdentityDraft({ handle, email: email.length > 0 ? email.toLowerCase() : null });
    setPhase('idle');
  };

  const statusText = (() => {
    switch (phase) {
      case 'identity':
        return 'Pick a username';
      case 'idle':
        return 'Preparing…';
      case 'preparing':
        return 'Checking your wallet…';
      case 'paying':
        return `Approve the ${PREMIUM_PRICE_LABEL} USDC payment in your wallet`;
      case 'verifying':
        return 'Confirming your payment…';
      case 'done':
        return 'Premium unlocked!';
      case 'error':
        return errorMessage ?? 'Something went wrong.';
    }
  })();

  const inProgress =
    phase !== 'identity' && phase !== 'idle' && phase !== 'done' && phase !== 'error';

  if (phase === 'identity') {
    return (
      <div className="flex flex-col gap-4 p-4">
        <div className="flex flex-col items-center gap-2">
          <div className="w-12 h-12 rounded-full bg-accent/15 text-accent flex items-center justify-center">
            <Crown className="w-6 h-6" weight="fill" aria-hidden />
          </div>
          <h3 className="text-base font-bold text-gray-900 dark:text-gray-100">
            Choose your username
          </h3>
          <p className="text-xs font-medium text-gray-500 text-center">
            {hasPaid
              ? 'Your payment is in. Pick a username to finish. You won’t be charged again.'
              : 'This is your name on the leaderboard. Add an email to use Premium on any device.'}
          </p>
        </div>

        {identityLoading ? (
          <div className="flex items-center justify-center py-4">
            <CircleNotch className="w-5 h-5 animate-spin text-gray-400" weight="bold" aria-hidden />
          </div>
        ) : (
          <form onSubmit={handleIdentitySubmit} className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">
                Username
              </span>
              <input
                type="text"
                value={handleInput}
                onChange={(e) => {
                  setHandleInput(e.target.value);
                  setHandleError(null);
                }}
                required
                autoFocus
                inputMode="text"
                autoCapitalize="none"
                autoComplete="username"
                spellCheck={false}
                maxLength={32}
                placeholder="griddle_pro"
                className="rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
              />
              {handleError && (
                <span className="text-[11px] font-semibold text-error-700">{handleError}</span>
              )}
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">
                Email <span className="font-medium normal-case text-gray-400">(optional)</span>
              </span>
              <input
                type="email"
                value={emailInput}
                onChange={(e) => {
                  setEmailInput(e.target.value);
                  setEmailError(null);
                }}
                autoComplete="email"
                spellCheck={false}
                maxLength={254}
                placeholder="you@example.com"
                className="rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
              />
              {emailError && (
                <span className="text-[11px] font-semibold text-error-700">{emailError}</span>
              )}
            </label>

            <div className="flex gap-2 mt-1">
              <button
                type="button"
                onClick={onCancel}
                className="flex-1 rounded-md border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm font-semibold text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 rounded-md bg-accent text-white px-3 py-2 text-sm font-bold hover:bg-accent/90 transition-colors"
              >
                {hasPaid ? 'Finish' : 'Continue to pay'}
              </button>
            </div>
          </form>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-3 p-4">
      <div className="w-12 h-12 rounded-full bg-accent/15 text-accent flex items-center justify-center">
        {inProgress ? (
          <CircleNotch className="w-6 h-6 animate-spin" weight="bold" aria-hidden />
        ) : (
          <Crown className="w-6 h-6" weight="fill" aria-hidden />
        )}
      </div>
      <p className="text-sm font-medium text-gray-700 dark:text-gray-300 text-center">{statusText}</p>
      {phase === 'done' && notSaved && (
        <>
          <p className="text-sm font-medium text-gray-500 dark:text-gray-400 text-center max-w-xs">
            {notSaved === 'email'
              ? 'That email belongs to another Griddle account, so we didn’t save it here.'
              : 'We couldn’t save the username or email you typed. You can set your username in Settings.'}
          </p>
          <button
            type="button"
            onClick={() => address && onUnlocked(address)}
            className="btn-primary"
          >
            Done
          </button>
        </>
      )}
      {phase === 'error' && paidUnconfirmed && identityDraft && (
        <button
          type="button"
          onClick={() => void confirmPayment(identityDraft)}
          className="btn-accent text-sm"
        >
          Check again
        </button>
      )}
      {phase === 'error' && looksLost && (
        <button type="button" onClick={startOver} className="btn-secondary text-sm">
          Start over
        </button>
      )}
      {phase === 'error' && (
        <button type="button" onClick={onCancel} className="btn-secondary text-sm">
          Close
        </button>
      )}
    </div>
  );
}
