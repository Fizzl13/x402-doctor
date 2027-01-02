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
7. **The game's scoreboard** (`lib/game-scores.js`): play money, but a score is only what the server finds when it plays the
   sent moves again, on a street it handed out itself, once. It shares the Redis with the credits, under `fizzl-game:` only.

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

Each one with the code that keeps it and the test files that try it. The words count: what a rule doesn't say isn't promised.

### Charging

| Rule | Code | Test |
|---|---|---|
| Over x402 and MPP's `evm` method only an answer that succeeded is settled: a 4xx or 5xx costs the buyer nothing. Credits and vault credit are given back. (With CCD on Concordium and MPP's `tempo` method the payment comes first, see "What is not promised".) | `lib/paid-api.js`, `lib/mpp-pay.js`, `lib/credits.js`, `lib/fizzl-vault.js` | `paid-api`, `mpp-pay`, `credits`, `fizzl-vault` |
| The answer leaves after the settlement is confirmed. If the settlement fails, or nobody can say how it ended, the buyer gets no answer. | `@x402/express`, `lib/mpp-pay.js` | `payment-retry`, `mpp-pay` |
| One signed payment pays one answer: with a payment id or without, over x402 (HTTP or MCP) or MPP, in every process of x402 Doctor, Fizzl Buy and Fizzl Pay on the same store. It is claimed before it is sent, and stays claimed while the work on it goes on, for 15 minutes at most; meanwhile it isn't sent again. Once it paid for an answer it isn't either, until a week after that and a week after it ran out, whichever is later. One that gave no answer is free again. Over x402 one that paid already, or that is being sent, is refused before any work is done for it, or, when the store can't say that in time, right before it would be sent. So is one that another request in the same process is worked for (two processes can both do the work; one of the two is sent). Fizzl Buy and Fizzl Pay claim it earlier, before a seller is paid, and look again before they send it; there a payment whose request still runs after those 15 minutes counts as used, as a seller may have been paid for it. A payment is known by what is signed, never by what a sender can write around it or by the form it is written in (one that can't be read is refused), and one that is on the chain already is claimed only with what its buyer alone has: the 402 it paid (Tempo) or its ticket (Concordium). | `lib/payment-lock.js`, `lib/answer-store.js` (`claim`, `replace`), `lib/payment-retry.js`, `lib/mpp-pay.js`, `lib/buy/once.js` | `payment-lock`, `payment-retry`, `mpp-pay`, `answer-recovery`, `buy-mcp` |
| A payment that may have paid already is never answered with a new one to sign, over HTTP, MCP or MPP: not one that is used or in use, not one that the facilitator says the chain has, not one that was sent and of which nobody says how it ended, neither right after it was sent nor when it comes again and is refused then, not a Tempo payment that doesn't fit the request, and not one that is too old to know. The refusal has the reason as a code. (A Concordium payment that the buyer's wallet sent before the request is the exception, see "What is not promised".) | `lib/payment-retry.js` (`noNewPayment`, `refusedAs`, `refusalOf`, `overMcp`), `lib/mpp-pay.js` | `payment-retry`, `mpp-pay`, `mcp`, `buy-mcp`, `a2a` |
| "Used" and "not known any more" are two answers. How long is remembered goes along with each answer to a payment. A payment that ran out longer ago than that is refused as one nobody can tell anything about, whether it was used or not, before it is sent. | `lib/payment-lock.js` (`endOf`, `usedUntil`), `lib/payment-retry.js` (`standing`) | `payment-lock`, `payment-retry`, `mpp-pay` |
| A Tempo payment was made before the request, so nothing is given for it without the store's word: it is claimed first, and written down as used before the answer goes out. It pays the one 402 that its memo names, and no two 402s are the same. While the store is away, or doesn't take what is written to it, `tempo` isn't offered (the second is asked at a 402, once in five minutes: who gets a 402 while it is being asked may still see it). | `lib/mpp-pay.js`, `lib/payment-lock.js` (`strict`) | `mpp-pay`, `payment-lock` |
| Credit only counts when the store has it. For each pack the store is asked first, and when it doesn't answer, or can't keep the pack, no pack is sold and nothing is settled. | `lib/credits.js` | `credits` |
| Vault credit is given only over a payment that settled, in dollars the paywall compared with its own price. | `lib/fizzl-vault.js` | `fizzl-vault`, `buy-pay-guards` |
| No question to the shared store holds a request up for longer than two seconds. What the store takes from a buyer after that (credit, a free check) goes back; what it only counts for the day doesn't, so a day can end up with less room, never with more. What a buyer is owed (credit, a free check that comes back, a check that is paid, a delivery record) is written down once the store can take it, also when it first says no because it is still starting. Not when the process stops before that, nor when it goes on for longer than about a quarter of an hour with a store that answers and refuses; and when the connection breaks after the store was asked and before it answered, credit isn't given a second time, as it may have been given. In all of these the log says whose it is, and how much. | `lib/fizzl-vault.js`, `lib/credits.js`, `lib/pass-perks.js`, `lib/delivery-checks.js`, `lib/delivery-store.js`, `lib/executive-signer.js` | `store-limits`, `credits` |
| An x402 Forge tool sold here (`/api/v1/tool/{slug}`) costs the price in Forge's list, and never more than $0.05, whatever that list says. An unknown tool, or a list or tool file that can't be read (none yet, or none for an hour), gets no 402; a kept tool file answers only at the listed price. Only Forge's 200 is settled: Forge refusing the input, failing or not answering costs the buyer nothing. Never offered on Concordium, where the payment comes first. | `lib/forge-resale.js`, `lib/paid-api.js` (`forgeAccepts`) | `forge-resale` |
| When a Fizzl Pay call paid in CCD fails, the facilitator is asked to send all of it back to the account that paid (with `FIZZL_PAY_REFUND_SECRET` and `CONCORDIUM_FACILITATOR_URL` set; otherwise the answer says it goes back by hand). "Refunded" is only said with the transaction. The facilitator, which has its own repository, looks up the payment itself and sends it back once. | `lib/buy/ccd-refund.js` | `ccd-refund`, `answer-recovery` |

### The payment id

What a buyer sees is in the README ("One payment pays one answer"). In the code:

| Rule | Code | Test |
|---|---|---|
| A payment without an id that was sent while nobody said how that ended keeps its request and its answer. It gives that answer only for the same request on the same terms, and only when the chain shows that it landed, that this service sent it, and that it was sent for nothing else, here or at another service on this store; what it paid for is released once. When two processes each made an answer, because one of them couldn't look, both give the one that is in the store (what can go wrong while the store fails: see "What is not promised"). When it settles later it pays that one request. Nothing is kept for a payment that settled, or that was refused with a clear reason. | `lib/payment-retry.js` (`handleBare`, `startBare`) | `payment-retry` |
| An id belongs to one buyer and one request (route, query, body, sealing key) on one set of payment terms (scheme, network, asset, amount, payTo; not the amount in a coin whose price moves). The same id with another request is a 409, and so is one on other terms once it paid or while its request runs, also when the answer is still there: nothing is served, bought or settled. On other terms the refusal says how to get the answer with the first payment, so that nobody buys a lost answer twice; as long as nobody knows whether that payment landed, it says that. (Where this service can't read the chain, the very same payment sent again on other terms is refused as other terms.) (A payer can only be read on EVM networks: the same id on Base and then on Solana belongs to two buyers.) (A CCD transfer that is already on chain is a new purchase: a refusal would leave its buyer with neither the money nor an answer.) | `lib/payment-retry.js` | `payment-retry` |
| The id, the payment and the answer are written down before the payment is sent, except an answer over 256 kB, and while the store is away only in memory. | `lib/payment-retry.js` (`onBeforeSettle`) | `payment-retry`, `answer-recovery` |
| An id becomes free only when the payment was never sent, when the money was sent back, or when the chain shows that the payment didn't land and can't any more, for more than 60 seconds in the chain's own time. A facilitator's word is not enough. (After a week an id is let go: this service's own limit, not proof. When this service hadn't found out by then how its payment ended, a purchase with it says that for one more week: `expired_unknown`.) | `lib/payment-rail.js` | `payment-rail`, `payment-retry` |
| An answer that was given while the chain could still take its payment back is looked at again after the margin. What comes of it is written down once, next to the first word, which never changes, and at the latest an hour after the margin it is no longer `pending`. A look that was cut short decides nothing. | `lib/payment-retry.js` (`recheck`) | `payment-retry` |
| Each verdict says how often it was found before, for that word and not for the service as a whole. One signed payment counts once for a word, whatever ids it comes with (after a restart: when it is one of the last 30). A count that isn't known is `unknown`, never 0. When the meaning of a word changes, its version goes up and its count starts again. No answer waits for these counts, they decide nothing, and a store that is late with them holds up no purchase. | `lib/verdict-evidence.js`, `lib/answer-store.js` (`aside`) | `verdict-evidence`, `payment-retry`, `answer-recovery` |
| In a browser the pay button signs a new payment at each click. A payment whose answer got lost, or broke off halfway, goes again as it is. Until its end is known it is kept in the tab's own storage, and at the next click for the same request it goes first: a 402 for it lets the new one go. When the service can't tell how it ended (it can't read every chain), or says it was used, the new one only goes when the person says so after a look in the wallet, and not within ten minutes while it is unknown. The signed payment goes nowhere but to the request it was signed for. | `lib/pay-again.js`, `lib/paywall-safe.js`, `public/index.html` | `pay-again`, `paywall-safe` |
| Doubt frees nothing. No node, no store, a block without a time, an unknown network: a 409 that says so. | `lib/payment-rail.js`, `lib/payment-retry.js` | `payment-rail`, `payment-retry` |
| Two processes on one working store send one payment for an id. | `lib/payment-retry.js`, `lib/answer-store.js` (`claim`) | `payment-retry` |
| An answer is only given for the payment it was made for: every run has its own number, and the id, the payment and the answer carry it. | `lib/payment-retry.js` | `payment-retry` |
| Stored answers are encrypted with a key made from the buyer's id, and the id itself is not stored. | `lib/answer-store.js` | `answer-recovery` |
| A store that is down doesn't stop purchases for long, and doubt is no permission: an id this process doesn't know is refused ("try again in a few seconds") until the store hasn't answered for a minute, asked at least twice a minute; after that its own memory decides. | `lib/payment-retry.js`, `lib/answer-store.js` | `payment-retry`, `answer-recovery` |

These files and `lib/payment-lock.js` are copied to presign-guard and ichimoku-signal: change them here, and copy them with the `verify` skill
(`.claude/skills/verify`).

### Fizzl's own wallet

| Rule | Code | Test |
|---|---|---|
| It signs one thing: x402 `exact`, USDC on Base, at most the cap ($0.01 for Fizzl Buy, $1 for Fizzl Pay). A higher price is refused before anything is signed. | `lib/spot-wallet.js` | `spot-wallet` |
| It pays only the terms that were just checked: that amount or less, that token, that address. A seller that asks something else once it is really paid gets nothing. | `lib/spot-wallet.js`, `lib/buy/pay-url.js`, `lib/buy/purchase.js` | `buy-pay-guards` |
| It pays only after the preflight said "go" on that endpoint. | `lib/buy/pay-url.js`, `lib/buy/purchase.js` | `buy-pay`, `buy` |
| Paid from X Layer, Fizzl Pay buys only at an endpoint that passed the daily test on at least 7 days and 90% of the days tested, at a payout address on Base that the test has known for 7 days, and that is not on the seller list's blocklist. Its own address is on the seller list of the agent vaults there, and without this rule a stolen agent key could be paid out through it at any endpoint. What is left is what that list leaves too: a thief can run an endpoint that passes for a week. | `lib/fizzl-pay-hint.js` (`proven`), `lib/buy/pay-url.js`, `buy-server.js` | `buy-pay-xlayer`, `fizzl-pay-hint` |
| An AFUEL wallet is linked to an agent vault only with the wallet's signature and the vault owner's ML-DSA-65 signature over one text (vault, wallet, time; ten minutes old at most, at most one minute ahead, newer than the last one). Either of the two ends it. Whose vault it is is checked before anything is said about a wallet, and the usage log names the vault, not the wallet. The vault's agent shows with its own key that it is the agent, for five minutes; who the owner and the agent are is read on X Layer. The owner's signature starts with a text that no message for the vault's contract starts with. | `lib/vault-afuel.js`, `lib/afuel-holders.js` | `vault-afuel`, `afuel-holders` |
| What a vault's owner signed is sent to X Layer on Fizzl's network fee, by an account of its own that only holds a little OKB. Six calls and no others, two of them for the badge (`claim` and `drop` at our VaultBadge, at most 100 of the 300 a day, no wallet on the sanctions list): `create` at our factory (USD₮0, our seller list), and `setRules`, `withdraw` and `changeOwner` at a contract with the code of our vaults (also one that the factory didn't make: this is how its owner takes money out); written out again the call must be the same bytes. The owner's ML-DSA-65 signature is what counts, so the server can send it or not, and never gets a key. X Layer is asked first whether it would go through, with a cap on gas and price, one at a time, one waiting for a visitor, 12 a day for a visitor and 300 in all (counted in memory; stopping an agent has a dozen a day for a visitor of its own, no number for everybody, places of its own in the queue, and the last of the OKB for itself). It never says "nothing was sent" when a node gave no clear answer, and it doesn't sign the same change for another number then. No withdrawal to an address on the OFAC list, no new agent that is on it, and without a current list neither. Stopping an agent waits for no list. Without `VAULT_SEND_KEY` it is off, and the page uses the owner's own wallet. | `lib/vault-send.js` | `vault-send`, `contracts/agent-vault/tests/send.spec.mjs` |
| It pays nobody before it has read the OFAC list. The list is read again every hour; when that fails the last one that was read stays in use, until ten days after its source last knew that there was nothing newer. From then on it clears nobody, so nobody is paid. After three such days the preflight and the payer check say in their answer that the list is old. (`SANCTIONS=off` turns the screen off; it is meant for tests.) | `lib/sanctions.js` (`canScreen`, `unscreened`), `lib/buy/pay-url.js`, `lib/buy/purchase.js` | `sanctions`, `buy-pay`, `buy` |
| What it spends in a day has a limit, held before paying, so many calls at once can't pass it. Each process keeps its own count; one that has just started reads back from the usage log what was spent before it. The hard limit is the wallet's balance, which is kept small. | `lib/buy/purchase.js` (`createBudget`), `lib/buy/spent-log.js` | `buy-pay-guards`, `buy` |
| While a buyer's payment still has to settle, that wallet gets one purchase at a time. When the facilitator clearly says that the buyer couldn't pay after the seller was paid, the wallet waits 24 hours. For Fizzl Pay, what sellers were paid for purchases that are open or didn't settle also has a limit a day. (Counted in memory, per process.) | `lib/buy/payer-gate.js` | `buy-pay-guards` |
| Fizzl Buy and Fizzl Pay pay a seller once for a payment. One that was sent while nobody said how that ended is written down, with the answer that was bought for it, before another request can have it. The same request with it gives that answer (once the chain shows that it landed, or when it settles after all), and no seller is paid again; without that answer, for another request, with another id or over MCP it is refused. While the store can't say whether a payment was sent before, no seller is paid for it. Only when it hasn't answered for a minute, asked at least twice a minute, a process decides from its own memory (see "What is not promised"). | `lib/payment-retry.js` (`handleBare`, `madeBefore`), `lib/buy/once.js` (`unsure`), `buy-server.js` | `answer-recovery`, `buy-mcp`, `payment-retry` |
| A purchase goes on when its buyer hangs up: hanging up changes nothing for the buyer, the budget or the log. | `lib/buy/once.js`, `buy-server.js` | `buy-pay-guards`, `answer-recovery` |
| Its requests go through the guarded connection, and a huge answer is cut off while it is read. | `lib/safe-fetch.js` (`createGuardedDispatcher`) | `buy-pay-guards` |

### The facilitator for other sellers

| Rule | Code | Test |
|---|---|---|
| Its fee payer only pays network fees. No instruction may name it, apart from Lighthouse checks; programs outside the list are refused. | `lib/solana-facilitator.js` | `solana-facilitator` |
| The payment must move the right amount of USDC to the seller's `payTo`, also from inside a smart wallet. | `lib/solana-facilitator.js` | `solana-facilitator` |
| Doctor's own Solana payments: a transaction whose network fee is above the maximum is refused, also a version 1 message (which names its fee itself). One that was sent and not confirmed in time isn't checked a second time: the same transaction on the same terms goes to settle, which only looks up how it ended, for five minutes from the first try. One that failed on chain is called failed. | `lib/paid-api.js`, `lib/solana-facilitator.js` | `doctor-solana-self`, `solana-facilitator` |
| No settle without the OFAC screen of payer and payee. Until a list has been read nothing is settled, and neither when the last one is too old to clear anybody (ten days after its source last knew that there was nothing newer). | `lib/facilitator-service.js` | `facilitator-service` |
| A daily maximum stops settling (counted in memory: a restart starts it again), and on NEAR so does a relayer that is low. | `lib/facilitator-service.js`, `lib/near-facilitator.js` | `facilitator-service`, `near-facilitator` |

### The verdict

| Rule | Code | Test |
|---|---|---|
| What an endpoint says is data. Text in a 402, a page or an OpenAPI file is never carried out, and reaches a page only as text. | `lib/preflight.js`, `public/` | `preflight`, `paywall-safe` |
| A model's judgement can only add a caution or information. It never gives a "go", never takes a warning away, and never makes a `no_go` by itself. About what a seller sent back it can only say that it is no answer; it never makes a failed one count. | `lib/jev-lure.js`, `lib/jev-price.js`, `lib/jev-purpose.js`, `lib/jev-answer.js` | `preflight`, `jev-lure`, `jev-price`, `jev-purpose`, `jev-answer`, `buy` |
| What could not be checked is said (`not_checked`), not passed over in silence. | `lib/preflight.js` | `preflight-coverage` |
| A signed answer can't be changed without breaking the signature. It carries a hash of its route and input, so a checker who gives those sees when it was made for another request. The signing key holds no money. | `lib/receipt.js` | `receipt` |
| The receipt signer signs one other thing: x402 Doctor's request to x402 Forge to run a tool that was paid here (`signForgeResale`), a fixed text that starts `x402-doctor forge resale v1` and names the tool, the SHA-256 of the body, the time and a nonce. No receipt starts with it (those sign canonical JSON or EIP-712). Whoever has that key can have Forge run its tools without paying; Forge checks the time (60 seconds) and each nonce once. | `lib/receipt.js`, `lib/forge-resale.js` | `forge-resale` |
| A check never pays: the web server has no wallet key for it. Doctor's own test purchases and the delivery checks that buyers order run apart from it, in a GitHub workflow, with a wallet of their own, a cap per purchase and a budget per run or per day. No setting raises a test run above 50 endpoints, $0.10 each ($0.50 for our own routes) and $5 in all. | `lib/spot-buy.js`, `lib/delivery-runner.js` | `spot-buy`, `delivery-checks` |
| A payment is sent twice, or under another request, only at our own services and at a shop that asks for it: its own host says so in `/.well-known/x402-pay-once.json`, with the two requests and the address that is paid. That file is read before the order is paid and again right before the purchase, and the address in the 402 that is signed is the one looked up in the OFAC list. An order is written down as started before anything is bought, so a run that breaks halfway never buys twice. At most $0.10 a purchase, two purchases an order, ten orders a day. | `lib/pay-once.js`, `lib/pay-once-orders.js`, `scripts/pay-once.js` | `pay-once`, `pay-once-orders` |

### The servers

| Rule | Code | Test |
|---|---|---|
| Every address a caller or an endpoint names is fetched through `lib/safe-fetch.js`: http and https only, no private, reserved or tunnel address (checked at connect time, on every redirect), 3 redirects, 2 MB, 8 seconds for each of them (15 in Fizzl Buy, Fizzl Pay and the test purchases). (The TLS check makes a connection of its own with the same address check. What Fizzl's wallet pays, and a refusal report, go through a connection with the same address check.) | `lib/safe-fetch.js` | `safe-fetch`, `diagnose`, `buy-pay-guards` |
| Secrets are compared in constant time (to be read in the code: a test can't show it). The admin pages don't exist without a password, and ten wrong ones lock an address out for 15 minutes. | `server.js` (`adminAuth`) | `usage` |
| Credit keys are stored as a hash. | `lib/credits.js` | `credits` |
| Logs and error reports never hold a payment header, a credit key or a visitor's IP address. The usage log has a code instead, made with a secret. | `lib/usage-log.js`, `lib/error-report.js` | `usage`, `error-report` |
| What visitors send in (feedback, submitted endpoints) is untrusted. It is never carried out. | `lib/feedback.js`, `lib/trust-submissions.js` | `feedback`, `trust-submissions` |
| No key in the repository, a log or an answer. Two keys of agents are public on purpose: a devnet one for https://x402-doctor.fizzl.eu/rob, and the one of the demo vault on X Layer mainnet for https://x402-doctor.fizzl.eu/vault, which can spend a cent a day at listed sellers. | `lib/rob-agent.json`, `contracts/agent-vault/deployments.json` | `rob-agent`, `vault-page` |

## What is not promised

- The 60 seconds are a margin, the same on every network, not proof that a block is final. A payment that landed gets its
  answer at once; if the chain takes that payment back later, the buyer keeps the answer and isn't charged. It is looked at
  again and written down (`settlement_vanished`), and that is all.
- That second look happens in the process that gave the answer. When it stops before that, the look comes with the next request
  for the answer; when nobody asks again within the day that the answer is kept, it doesn't come.
- Only EVM payments (EIP-3009) can be looked up. On other networks an id whose payment has an unknown end stays held for a week.
- A payment in CCD, and one over MPP's `tempo` method, is on the chain before the answer is made. When the answer after a
  Tempo payment fails, the same credential works again until its challenge ends (five minutes). CCD goes back by itself only
  for a failed Fizzl Pay call; for another paid call nothing here sends it back by itself.
- A Concordium payment that the buyer's wallet sent before the request (`submittedTransaction`) has to be final on the chain
  before it buys, which takes some seconds. Until then the answer is x402's own 402 with the facilitator's reason, and so it is
  when the facilitator refuses it for another reason or can't be reached (one that times out gives a 502 without terms): buyers
  repeat the same request on it until it is taken. That 402 (over MCP, also after a time-out: an error with `accepts`) asks for the
  payment again, as every 402 does, so a client that signs whenever it sees one can pay twice. Repeat the same payment, and look
  it up on the chain before you sign a new one. (One that paid for an answer here is refused with a 409 like any other.)
- When a payment runs out is read on the EVM networks and in Concordium's signed transactions. On the others a used payment is known
  for a week after its use, and after that the facilitator and the chain have to refuse it. The same goes for a payment that is
  good for longer than a year, a year and a week after its use.
- That a payment was sent and nobody said how it ended is written down when that is known. When the process stops while a payment
  without an id is being settled, or the shared store can't be asked, one that comes again and is refused then gets an ordinary
  402. (With an id the chain is asked, where that can be done.)
- That a Tempo node took a transaction is remembered by the process that sent it, not in the store. At another process, or after a
  restart, a node that refuses that transaction while it isn't in a block yet leads to an ordinary 402, unless the node says that it
  has it already or that its nonce was used.
- That the chain has a payment already, while this service doesn't know it, is the facilitator's word, and so is that a settlement
  has no known end. One that doesn't say it in words that are known here (`CHAIN_HAS_IT`, `NO_WORD` and `TROUBLE` in
  `lib/payment-retry.js`) leads to an ordinary 402.
- An id proves that a retry is the buyer's, so an id that is easy to guess protects less. Clients should pick a random one.
- Someone who sees a signed payment can send it to the chain first. The payment then still goes to the seller it was signed for.
- While the store is away, and when it answers late (after about two seconds) or fails twice in a row as a payment is claimed,
  each process decides from its own memory (except for Tempo), and a restart forgets which ids and payments were used. A
  signed EIP-3009 payment is still taken only once: the chain sees to that. Without a store set up, that memory is all there
  is, for Tempo too. Fizzl Buy and Fizzl Pay pay a seller before the chain takes the payment, so there one that was sent before can
  pay a seller twice when the store doesn't answer and another process, or a restarted one, gets it. Sent again sooner than the ten
  seconds a buyer is told to wait, a payment without an id can also get two answers then, or none, when the store fails at just
  that moment; the chain still takes it once.
- An answer can be fetched again only over plain x402 with a payment id. Without one, and over MCP or MPP, a buyer whose
  connection breaks off after paying doesn't get it: that payment is used. (Over plain x402 there is one exception without an id: a
  payment that was sent while nobody said how that ended.)
- A payment is public once it is on the chain, and an id is not. So in that one exception whoever has the payment and knows the
  whole request it was sent with, body included, gets the same answer for a day. A buyer who minds that uses an id, or asks for
  a sealed answer.
- A process that stops while it works on a payment leaves it claimed: another request with that payment is refused for up to
  2 minutes. One that stands still for longer than that loses its claim, and another process may take the payment.
- That a payment is used is written to the store as its answer goes out, and tried again for about an hour; only a Tempo payment
  waits for it. If the process stops in that same moment, or the store stays away longer, the other processes know that payment
  only by what the facilitator and the chain say.
- A Tempo challenge that was given out just before the store went away can still be paid. That payment is only of use when the
  store is back before the challenge ends.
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
