# Security

For x402 Doctor (`server.js`, https://x402-doctor.fizzl.eu), Fizzl Buy and Fizzl Pay (`buy-server.js`, https://buy.fizzl.eu).

## Reporting a problem

Mail frits@fizzl.eu, in English or Dutch (the same address as in `/.well-known/security.txt`). Please don't put a weak spot
that is still open in a public issue. Say what you did and what happened; a request that shows it helps. Don't pay with
other people's money or read other people's answers to prove it.

## What this is for

The second half is for whoever changes or reviews this code, a person or an agent: what is protected, from whom, and the
rules that always hold. A change that breaks a rule is wrong, also when every test passes. A change to a rule itself
changes this file in the same pull request, and says so in its description.

The on-chain program in `programs/fizzl-limits` has a [threat model of its own](../programs/fizzl-limits/THREAT-MODEL.md).

## What is protected

1. **The buyer's money**: charged once, for an answer that was given.
2. **The buyer's answer**: only for who paid for it.
3. **Fizzl's own wallet** (`BUY_WALLET_KEY`): Fizzl Buy and Fizzl Pay pay the seller before the buyer's payment settles.
4. **Prepaid credit, vault balances and keys** in the shared Redis (`CREDITS_REDIS_URL`), which presign-guard and
   ichimoku-signal use too.
5. **The verdict**: an endpoint can't talk its way into a "go", and what is signed is what was found.
6. **The servers**: what they can reach that the internet can't, and their memory.

## Who is on the other side

| Who | What they control |
|---|---|
| a buyer | every header and byte of a request, how many are sent at once, when to hang up, many fresh wallets |
| the endpoint being checked or paid | its 402, its answer, its size and speed, its redirects, its DNS, and a different answer next time |
| anyone who saw a signed payment | sending it to the chain first, or to another route |
| the facilitator | may be slow, wrong, silent, or say no after the money moved |
| the chain and its public nodes | can take back the last blocks; a node can be behind or down |
| the store (Redis) | may be down, slow, or answer after the fact |
| this service itself | stops at any line (a deploy, a crash), and runs twice for a while when a new version goes live |

## Rules that always hold

Each one with the code that keeps it and the test file that breaks when it doesn't.

### Charging

| Rule | Code | Test |
|---|---|---|
| Only an answer that succeeded is settled. A 4xx or 5xx costs the buyer nothing over x402 or MPP, and gives credits and vault credit back. (CCD on Concordium settles first: there the rule is a full refund.) | `lib/paid-api.js`, `lib/mpp-pay.js`, `lib/credits.js`, `lib/fizzl-vault.js` | `paid-api`, `mpp-pay`, `credits`, `fizzl-vault` |
| The answer leaves after the settlement is confirmed. If the settlement fails, the buyer gets no answer. | `@x402/express`, `lib/mpp-pay.js` | `payment-retry`, `mpp-pay` |
| One payment buys one answer, whichever way it comes in (HTTP, MCP, MPP) and however it is written. A payment is known by what is signed, never by what a sender can write around it. | `lib/buy/once.js`, `lib/payment-retry.js`, `lib/payment-rail.js` | `buy-pay-guards`, `payment-retry`, `payment-rail` |
| Credit is only sold, and only counted, when the store has it. No pack is sold while the store is not connected. | `lib/credits.js` | `credits` |
| Vault credit is given only over a payment that settled, in dollars the paywall compared with its own price. | `lib/fizzl-vault.js` | `fizzl-vault`, `buy-pay-guards` |
| A failed Fizzl Pay call paid in CCD is sent back in full, once, to the account that paid, and "refunded" is only said with the transaction. The facilitator looks up the payment itself. | `lib/buy/ccd-refund.js` | `ccd-refund`, `answer-recovery` |

### The payment id

What a buyer sees is in the README ("One payment pays one answer"). In the code:

| Rule | Code | Test |
|---|---|---|
| An id belongs to one buyer and one request (route, query, body). The same id with another request is a 409: nothing is served, bought or settled. (A CCD transfer that is already on chain is a new purchase: a refusal would leave its buyer with neither the money nor an answer.) | `lib/payment-retry.js` | `payment-retry` |
| The id, the payment and the answer are written down before the payment is sent. | `lib/payment-retry.js` (`onBeforeSettle`) | `payment-retry`, `answer-recovery` |
| An id becomes free only when the payment was never sent, when the money was sent back, or when the chain shows that the payment didn't land and can't any more, for more than 60 seconds in the chain's own time. A facilitator's word is not enough. | `lib/payment-rail.js` | `payment-rail`, `payment-retry` |
| Doubt frees nothing. No node, no store, a block without a time, an unknown network: a 409 that says so. | `lib/payment-rail.js`, `lib/payment-retry.js` | `payment-rail`, `payment-retry` |
| Two processes on one working store send one payment for an id. | `lib/payment-retry.js`, `lib/answer-store.js` (`claim`) | `payment-retry` |
| An answer is only given for the payment it was made for: every run has its own number, and the id, the payment and the answer carry it. | `lib/payment-retry.js` | `payment-retry` |
| Stored answers are encrypted with a key made from the buyer's id, and the id itself is not stored. | `lib/answer-store.js` | `answer-recovery` |
| A store that is down doesn't stop purchases for long, and doubt is no permission: for the first minute an id this process doesn't know is refused ("try again in a few seconds"); after that its own memory decides. | `lib/payment-retry.js`, `lib/answer-store.js` | `payment-retry`, `answer-recovery` |

These three files are copied to presign-guard and ichimoku-signal: change them here, and copy them with the `verify` skill
(`.claude/skills/verify`).

### Fizzl's own wallet

| Rule | Code | Test |
|---|---|---|
| It signs one thing: x402 `exact`, USDC on Base, at most the cap ($0.01 for Fizzl Buy, $1 for Fizzl Pay). A higher price is refused before anything is signed. | `lib/spot-wallet.js` | `spot-wallet` |
| It pays only the terms that were just checked: that amount or less, that token, that address. A seller that asks something else once it is really paid gets nothing. | `lib/spot-wallet.js`, `lib/buy/pay-url.js`, `lib/buy/purchase.js` | `buy-pay-guards` |
| It pays only after the preflight said "go" on that endpoint. | `lib/buy/pay-url.js`, `lib/buy/purchase.js` | `buy-pay`, `buy` |
| What it spends in a day has a limit, held before paying, so many calls at once can't pass it. After a restart the day's spending is read back. | `lib/buy/purchase.js` (`createBudget`), `lib/buy/spent-log.js` | `buy-pay-guards`, `buy` |
| One purchase at a time per buying wallet. A wallet whose payment didn't settle after the seller was paid waits 24 hours, and all such losses together have a limit a day. | `lib/buy/payer-gate.js` | `buy-pay-guards` |
| A purchase goes on when its buyer hangs up: hanging up changes nothing for the buyer, the budget or the log. | `lib/buy/once.js`, `buy-server.js` | `buy-pay-guards`, `answer-recovery` |
| Its requests go through the guarded connection, and a huge answer is cut off while it is read. | `lib/safe-fetch.js` (`createGuardedDispatcher`) | `buy-pay-guards` |

### The facilitator for other sellers

| Rule | Code | Test |
|---|---|---|
| Its fee payer only pays network fees. No instruction may name it, apart from Lighthouse checks; programs outside the list are refused. | `lib/solana-facilitator.js` | `solana-facilitator` |
| The payment must move the right amount of USDC to the seller's `payTo`, also from inside a smart wallet. | `lib/solana-facilitator.js` | `solana-facilitator` |
| No settle without the OFAC screen of payer and payee. When the list can't be read, nothing is settled. | `lib/facilitator-service.js` | `facilitator-service` |
| A daily maximum stops settling, and on NEAR so does a relayer that is low. | `lib/facilitator-service.js`, `lib/near-facilitator.js` | `facilitator-service`, `near-facilitator` |

### The verdict

| Rule | Code | Test |
|---|---|---|
| What an endpoint says is data. Text in a 402, a page or an OpenAPI file is never carried out, and reaches a page only as text. | `lib/preflight.js`, `public/` | `preflight`, `paywall-safe` |
| A model's judgement can only add a caution or information. It never gives a "go", never takes a warning away, and never makes a `no_go` by itself. | `lib/jev-lure.js`, `lib/jev-price.js`, `lib/jev-purpose.js` | `preflight`, `jev-lure`, `jev-purpose` |
| What could not be checked is said (`not_checked`), not passed over in silence. | `lib/preflight.js` | `preflight-coverage` |
| A signed answer can't be changed, or moved to another request, without breaking the signature. The signing key holds no money. | `lib/receipt.js` | `receipt` |
| A check never pays: the web server has no wallet key for it. Doctor's own test purchases and the delivery checks that buyers order run apart from it, in a GitHub workflow, with a wallet of their own, a cap and a day's limit. | `lib/spot-buy.js`, `lib/delivery-runner.js` | `spot-buy`, `delivery-checks` |

### The servers

| Rule | Code | Test |
|---|---|---|
| Every address a caller or an endpoint names is fetched through `lib/safe-fetch.js`: http and https only, no private or reserved address (checked at connect time, on every redirect), 3 redirects, 2 MB, 8 seconds. (What Fizzl's wallet pays, and a refusal report, go through a connection with the same address check.) | `lib/safe-fetch.js` | `diagnose`, `buy-pay-guards` |
| Secrets are compared in constant time. The admin pages don't exist without a password, and ten wrong ones lock an address out for 15 minutes. | `server.js` (`adminAuth`) | `usage` |
| Credit keys are stored as a hash. | `lib/credits.js` | `credits` |
| Logs and error reports never hold a payment header, a credit key or a visitor's IP address. The usage log has a code instead, made with a secret. | `lib/usage-log.js`, `lib/error-report.js` | `usage` |
| What visitors send in (feedback, submitted endpoints) is untrusted. It is never carried out. | `lib/feedback.js`, `lib/trust-submissions.js` | `feedback`, `trust-submissions` |
| No key in the repository, a log or an answer. One devnet key is public on purpose, for https://x402-doctor.fizzl.eu/rob. | `lib/rob-agent.json` | `rob-agent` |

## What is not promised

- The 60 seconds are a margin, the same on every network, not proof that a block is final. A payment that landed gets its
  answer at once; if the chain takes that payment back later, the buyer keeps the answer and isn't charged.
- Only EVM payments (EIP-3009) can be looked up. On other networks an id whose payment has an unknown end stays held for a week.
- An id proves that a retry is the buyer's, so an id that is easy to guess protects less. Clients should pick a random one.
- Someone who sees a signed payment can send it to the chain first. The payment then still goes to the seller it was signed for.
- When the store stays away, a restart forgets which ids were used. A signed payment is still taken only once: the chain sees to that.
- A preflight says what was found at that moment. An endpoint can change after it.

## Changing this code

1. Read the rules above for the part you touch. Say in the pull request which ones it touches and why they still hold.
2. A bug fix comes with a test that fails without it. A new rule gets a row here, a test, and a piece in
   `.claude/skills/verify/scripts/takeout-pieces.mjs` when it is about the payment id.
3. Run the `verify` skill.
4. Think in moments: for every `await` in payment code, what if the process stops here, a second one does the same now, the
   buyer hangs up, or the other side never answers?
5. When in doubt between charging nothing and charging twice, charge nothing. Between refusing and giving someone's answer
   away, refuse.
