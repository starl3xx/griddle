# One Premium for Griddle and Substrate

A player pays once, $5 by card or USDC, and has Premium in both games.

## Where the answer lives

Griddle's database is the only record. There is no second copy to keep in
step. `isPremium({ wallet, profileId })` in `lib/premium-check.ts` is the
one question both games ask. It is true when any of these holds:

- `premium_users` has a row for the wallet
- `premium_users` has a row for the wallet saved on the player's profile
- `profiles.premium_source` is set on the player's profile

`isSessionPremium` adds one more: a card buyer who hasn't signed in has
Premium in the browser they paid in, through a session key in Upstash.

## How Substrate should use it

Substrate has its own repo and its own site, so it can't read Griddle's
session cookie. The connection is not built yet. It needs three parts:

1. A sign-in on Substrate that proves a wallet (a signed message) or an
   email (a magic link).
2. An endpoint here that Substrate's server calls with that proven wallet
   or email and a shared secret. It looks up the profile and answers with
   `isPremium`. Only servers call it, never the browser.
3. A way to buy from Substrate. The simplest is a link to Griddle's
   checkout, so there is one checkout and one record.

Never accept a wallet or email that the browser merely claims.

A card buyer who hasn't signed in has Premium only in the browser they
paid in, on Griddle. They must sign in for it to reach Substrate.

When Substrate is live, set `SUBSTRATE_LIVE = true` in `lib/premium.ts`.
That adds it to the list of benefits in the checkout window.

## What a buyer needs to carry Premium between devices

| How they paid | What carries it |
| --- | --- |
| USDC | The wallet |
| Card, wallet connected | The wallet |
| Card, signed in by email | The account |
| Card, not signed in, new email | Signing in with the email used at checkout |
| Card, not signed in, email already has an account | Only the browser they paid in |

The last row is deliberate. The email typed at checkout is unverified, so
`recordFiatUnlock` never attaches it to an existing account. The checkout
window asks players with an account to sign in before paying.

## Settings

- USDC goes to the revenue wallet shared with Lexigotchi, set in
  `lib/contracts/addresses.ts`. `NEXT_PUBLIC_PREMIUM_TREASURY_ADDRESS`
  overrides it. Only a transfer of exactly 5 USDC counts as a purchase.
  A Lexigotchi Shop sale sends a share of its price (80% by default) from
  the buyer to the same wallet. No Shop price times that share may equal
  $5, or the item would unlock Premium too. At 80%, that rules out $6.25.
- The price is in `lib/premium.ts`. Card checkout charges that amount
  directly, so no Stripe Price needs to exist or be kept in step.
- Keep `NEXT_PUBLIC_GRIDDLE_PREMIUM_ADDRESS` and
  `ESCROW_MANAGER_PRIVATE_KEY` until every card sale made before this
  change shows `burned` or `refunded`. The hourly job that settles them,
  which also checks Stripe for missed payments, stops without the first.
