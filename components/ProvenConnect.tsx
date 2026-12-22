'use client';

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { createPortal } from 'react-dom';
import { useAccount, useDisconnect, useSignMessage } from 'wagmi';
import { getFarcasterToken } from '@/lib/farcaster';
import { ConnectButton } from './ConnectButton';
import { connectorKind } from './WalletIcon';

interface ProvenConnectProps {
  onConnect?: (address: string) => void;
  onDisconnect?: () => void;
  inMiniApp: boolean;
  /**
   * Set to true just before the app itself drops a connection in order
   * to reconnect. The player didn't leave, so the server keeps the link
   * unless no wallet comes back.
   */
  reconnectingRef?: MutableRefObject<boolean>;
}

type LinkResult =
  | { status: 'linked' }
  | { status: 'proof_required'; message: string }
  | { status: 'error' };

async function linkWallet(body: {
  wallet: string;
  signature?: string;
  farcasterToken?: string;
}): Promise<LinkResult> {
  try {
    const res = await fetch('/api/wallet/link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return { status: 'linked' };
    const data = (await res.json().catch(() => null)) as { message?: string } | null;
    if (res.status === 401 && data?.message) {
      return { status: 'proof_required', message: data.message };
    }
  } catch {
    /* network failure: same as any other error */
  }
  return { status: 'error' };
}

/** Best effort: if it fails, the next connect replaces the binding. */
async function unlinkWallet(): Promise<void> {
  await fetch('/api/wallet/link', { method: 'DELETE' }).catch(() => {});
}

/** How long an automatic reconnect may take before we treat it as gone. */
const RECONNECT_MS = 10_000;

/** One connection of one wallet. Answers for an earlier one are stale. */
interface Attempt {
  address: string;
}

/**
 * ConnectButton, plus proof that the wallet is the player's own. The
 * rest of the app hears about a wallet only after the server accepts it.
 *
 * Signing starts from a button in our dialog, not straight after the
 * wallet connects, because browsers block wallet popups that no tap
 * asked for. Declining disconnects the wallet, and switching accounts
 * drops the earlier one, so "connected" always means "proven".
 */
export function ProvenConnect({ onConnect, onDisconnect, inMiniApp, reconnectingRef }: ProvenConnectProps) {
  const { connector } = useAccount();
  const { disconnect } = useDisconnect();
  const { signMessageAsync } = useSignMessage();

  // `message` is null when the server couldn't be reached.
  const [pending, setPending] = useState<{ attempt: Attempt; message: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connectorRef = useRef(connector);
  connectorRef.current = connector;
  const currentRef = useRef<Attempt | null>(null);
  const linkedRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout>>();

  // Requests run one at a time, in order. Otherwise a slow link could
  // land after the unlink for the same wallet and leave it bound.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const enqueue = useCallback(<T,>(request: () => Promise<T>): Promise<T> => {
    const next = queueRef.current.then(request);
    queueRef.current = next;
    return next;
  }, []);
  const link = useCallback(
    (attempt: Attempt, proof?: { signature?: string; farcasterToken?: string }) =>
      enqueue<LinkResult>(async () =>
        currentRef.current === attempt
          ? linkWallet({ wallet: attempt.address, ...proof })
          : { status: 'error' },
      ),
    [enqueue],
  );

  const finish = useCallback((attempt: Attempt, result: LinkResult) => {
    if (currentRef.current !== attempt) return;
    setBusy(false);
    if (result.status === 'linked') {
      linkedRef.current = true;
      setPending(null);
      setError(null);
      onConnect?.(attempt.address);
    } else if (result.status === 'proof_required') {
      setPending({ attempt, message: result.message });
    } else {
      setPending({ attempt, message: null });
      setError('We couldn’t reach Griddle. Check your connection and try again.');
    }
  }, [onConnect]);

  const start = useCallback(async (attempt: Attempt) => {
    setError(null);
    let result = await link(attempt);
    if (
      result.status === 'proof_required' &&
      connectorRef.current &&
      connectorKind(connectorRef.current) === 'farcaster'
    ) {
      const farcasterToken = await getFarcasterToken();
      if (farcasterToken) result = await link(attempt, { farcasterToken });
    }
    finish(attempt, result);
  }, [finish, link]);

  // Tell the app the wallet it knew is gone, if it knew one.
  const forget = useCallback(() => {
    setPending(null);
    setBusy(false);
    if (!linkedRef.current) return;
    linkedRef.current = false;
    onDisconnect?.();
  }, [onDisconnect]);

  // Also runs when the player switches accounts. The server drops the
  // earlier wallet when it sees a different one.
  const handleConnect = useCallback((address: string) => {
    clearTimeout(reconnectTimerRef.current);
    if (reconnectingRef) reconnectingRef.current = false;
    forget();
    currentRef.current = { address };
    void start(currentRef.current);
  }, [forget, reconnectingRef, start]);

  const handleDisconnect = useCallback(() => {
    currentRef.current = null;
    clearTimeout(reconnectTimerRef.current);
    setError(null);
    if (reconnectingRef?.current) {
      reconnectingRef.current = false;
      reconnectTimerRef.current = setTimeout(() => void enqueue(unlinkWallet), RECONNECT_MS);
    } else {
      void enqueue(unlinkWallet);
    }
    forget();
  }, [enqueue, forget, reconnectingRef]);

  const handleSign = async () => {
    if (!pending) return;
    const { attempt, message } = pending;
    setBusy(true);
    setError(null);
    if (message === null) {
      await start(attempt);
      return;
    }
    let signature: string;
    try {
      signature = await signMessageAsync({ message, account: attempt.address as `0x${string}` });
    } catch {
      if (currentRef.current !== attempt) return;
      setBusy(false);
      setError('The message wasn’t signed. You can try again.');
      return;
    }
    const result = await link(attempt, { signature });
    if (result.status === 'proof_required' && currentRef.current === attempt) {
      setError('That signature didn’t match this wallet. Please try again.');
    }
    finish(attempt, result);
  };

  return (
    <>
      <ConnectButton onConnect={handleConnect} onDisconnect={handleDisconnect} inMiniApp={inMiniApp} />
      {pending && (
        <ProofDialog
          address={pending.attempt.address}
          canSign={pending.message !== null}
          busy={busy}
          error={error}
          onSign={handleSign}
          onDecline={() => disconnect()}
        />
      )}
    </>
  );
}

function ProofDialog({ address, canSign, busy, error, onSign, onDecline }: {
  address: string;
  canSign: boolean;
  busy: boolean;
  error: string | null;
  onSign: () => void;
  onDecline: () => void;
}) {
  const signRef = useRef<HTMLButtonElement>(null);
  useEffect(() => signRef.current?.focus(), []);

  // Portalled to <body>: LazyConnectFlow sits in an aria-hidden wrapper,
  // and this has to be readable by a screen reader. z-[70] keeps it above
  // the wallet picker and the Premium window.
  return createPortal(
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[70] p-4 animate-fade-in">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="proof-title"
        aria-describedby="proof-text"
        className="modal-sheet animate-slide-up"
      >
        <h2 id="proof-title" className="text-xl font-bold tracking-tight text-gray-900 dark:text-gray-100">
          Confirm this wallet is yours
        </h2>
        <p id="proof-text" className="text-sm text-gray-500 dark:text-gray-400 mt-1">
          Sign a short message to finish connecting {address.slice(0, 6)}…{address.slice(-4)}. It’s
          free and can’t move your funds.
        </p>
        {error && (
          <p role="alert" className="text-sm font-medium text-red-600 dark:text-red-400 mt-3">
            {error}
          </p>
        )}
        <div className="flex flex-col gap-2 mt-5">
          <button ref={signRef} type="button" onClick={onSign} disabled={busy} className="btn-primary">
            {busy ? 'Waiting for your wallet…' : canSign ? 'Sign message' : 'Try again'}
          </button>
          <button type="button" onClick={onDecline} className="btn-secondary">
            Disconnect
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
