---
name: verify
description: Check a change in x402 Doctor, Fizzl Buy or Fizzl Pay before it is merged and after it is live. Use after changing code here, before opening or updating a pull request, after a deploy, and when the payment files shared with presign-guard and ichimoku-signal changed. Covers the whole test set without network, starting the servers without keys, the payment-id checks (random buyers, a chain that takes back blocks, taking pieces out), pages on a laptop and a phone, and live checks that never pay.
---

# Verify a change in x402 Doctor

Two servers live here: `server.js` (x402 Doctor) and `buy-server.js` (Fizzl Buy and Fizzl Pay). What must stay true about
money, answers and keys is in [docs/SECURITY.md](../../../docs/SECURITY.md); read it before changing or reviewing payment code.

**Nothing here pays, and nothing may.** No wallet key, no `index-payment`, `live-payments`, `spot-buy` or `buy-check` workflow, no payment
header that could settle. The live checks use a payment nobody can settle, or none.

Commands run from the root of the repository, with Node 24 (`node -v`), after `npm ci`. `S` stands for the scripts:

```sh
S=.claude/skills/verify/scripts
OFF="--import=$PWD/$S/no-network.mjs"      # for NODE_OPTIONS: Node can't connect to anything outside this machine
```

## What to run

| Changed | Run |
|---|---|
| anything | the whole test set, offline |
| `lib/payment-lock.js`, `lib/payment-retry.js`, `lib/payment-rail.js`, `lib/answer-store.js`, `lib/verdict-evidence.js`, `lib/mpp-pay.js` | also `race.mjs`, `reorg.mjs`, `takeout.mjs`, then `copies.mjs` |
| `lib/pay-again.js` (runs in the browser of who pays) | also `copies.mjs` |
| the nodes or networks in `lib/payment-rail.js` | also `live-chain.mjs` |
| `lib/buy/`, `lib/spot-wallet.js`, `buy-server.js` | also the rules under "Fizzl's own wallet" in docs/SECURITY.md, one by one |
| a page, its script or its style | also `pages.mjs` on the server started here |
| after a merge | "After the deploy" below |

A long run goes in the background. Independent ones run side by side, but the whole test set and `takeout.mjs` (six test runs at a
time) each want the computer for themselves.

## Before the pull request

**The whole test set** (about two minutes on four cores; the same as `npm test`, which CI runs on Node 22 and 24):

```sh
NODE_OPTIONS="$OFF" node --test --test-reporter=tap > /tmp/doctor-tests.txt; grep -E '^not ok|^# (tests|pass|fail)' /tmp/doctor-tests.txt
```

A test that passes in CI and fails here reaches the real network: give it an answer of its own.

A few files: `NODE_OPTIONS="$OFF" node --test test/payment-retry.test.js test/mpp-pay.test.js`. Run a new test on Node 22 too: it
ends a test once only an `unref` timer is left. A test that fails only sometimes is a bug in the test or the code: find it, don't
run it again until it passes.

**The servers, without network, keys or money** (the payout address is a burn address):

```sh
env -i PATH="$PATH" HOME="$HOME" PORT=4491 AGENT_PAYOUT_WALLET=0x000000000000000000000000000000000000dEaD NODE_OPTIONS="$OFF" node server.js
env -i PATH="$PATH" HOME="$HOME" PORT=4492 AGENT_PAYOUT_WALLET=0x000000000000000000000000000000000000dEaD NODE_OPTIONS="$OFF" node buy-server.js
```

`/api/health` (Doctor) and `/health` (Fizzl Buy) answer 200, pages show without their live numbers, and a paid route answers
with an error instead of a 402, because no facilitator can be reached. Paid calls are for the tests, which bring a
facilitator of their own. Stop a server by its process id.

**The payment id**: one id is one purchase, one payment is one answer, and an id is free only when the chain can't take
that back.

```sh
node $S/race.mjs                 # 20 s: random buyers, two or three processes on one store, a facilitator that loses its words: 0 wrong
node $S/race.mjs lib 20 1 0.05   # the same from seed 1, with a store that fails or is late one time in twenty: 0 wrong
node $S/reorg.mjs                # 15 s: a chain that takes back its last blocks; it says itself whether all four counts that must be 0 are
node $S/takeout.mjs              # two minutes: takes some 300 pieces out of the code one by one; a test must notice each (needs redis-server)
```

The first two look for what nobody thought of; they don't find every mistake. `race.mjs` tries only
the lock of Tempo, and not A2A, a Concordium payment that was sent before the request, or a process that stops while it settles. It
doesn't check whether a new payment is asked for when the first one lands during that same request, or whether a buyer whose
payment never went through hears so. `takeout.mjs` shows that the tests do find
the ones we know. It says `missed` for a rule without a test (write that test), `unclear` when the test file crashed or the run
never stopped (find out why), and `changed` for a piece whose code is different now (bring `takeout-pieces.mjs` up to date in the
same pull request). A new rule gets a piece.

**The copies**: presign-guard and ichimoku-signal run the same five files. A change is made and reviewed here, copied, and
goes live in all three.

```sh
node $S/copies.mjs ../presign-guard ../ichimoku-signal            # which copies differ
node $S/copies.mjs --write ../presign-guard ../ichimoku-signal    # copy the code and its tests
```

What the services do with it (alerts, credits, MPP) has tests of its own there (`payment-id-server`): run their whole test sets.

**Pages**, on the server started above or live. Look at the pictures as well: a page can be wrong without an error. On the
server without network the live numbers are missing, so there it always reports the 404 and 503 of `/api/trust/…` and
`/api/v1/…`; anything else is new.

```sh
node $S/pages.mjs /tmp/pages http://127.0.0.1:4491/ http://127.0.0.1:4491/trust
```

A new or changed file address (`?v=N`, a hashed name) is not opened live before its deploy is done: a cache would keep the
old answer.

## After the deploy

A merge to `master` goes live by itself: Doctor on Render, Fizzl Buy on Railway, each in a few minutes. It is the new
version only when `uptime_s` in the health answer is less than the time since the merge. Then, without paying (behind a proxy
with `NODE_USE_ENV_PROXY=1` in front):

```sh
curl -s https://x402-doctor.fizzl.eu/api/health; curl -s https://buy.fizzl.eu/health
D=https://x402-doctor.fizzl.eu/api/v1/diagnose?url=https://example.com
node $S/live-refusal.mjs $D/a $D/b     # one id for two requests: 409 request_mismatch, and no answer for anyone
node $S/live-chain.mjs                 # the public nodes can still be read, on every network
```

`/api/stats` can take most of a minute just after a restart. What only a real payment would show (a settlement whose
outcome nobody knows) is not tried live: say in the report that it rests on the tests.

## The report

Say what ran and what came out, with the numbers (tests passed, scenarios, pieces caught), what was not checked and why. A
weak spot that is still open is reported to the owner, not written in this public repository.
