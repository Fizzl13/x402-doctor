# x402 Doctor

[![x402 payable](https://x402-doctor.fizzl.eu/badge.svg?url=https%3A%2F%2Fx402-doctor.fizzl.eu%2Fapi%2Fv1%2Fdiagnose)](https://x402-doctor.fizzl.eu/trust?url=https%3A%2F%2Fx402-doctor.fizzl.eu%2Fapi%2Fv1%2Fdiagnose) [![Listed on x402-list](https://x402-list.com/badge/x402-doctor.svg)](https://x402-list.com/services/x402-doctor?utm_source=badge&utm_medium=referral&utm_campaign=embed) · [Live status](https://x402-doctor.fizzl.eu/status) · [![x402 Doctor MCP connector on Glama](https://glama.ai/mcp/connectors/io.github.Fizzl13/x402-doctor/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.Fizzl13/x402-doctor)

Diagnoses why an x402-payable endpoint's payment flow is broken, without needing a funded wallet.

Paste a URL (web app) or run `x402-doctor <url>` (CLI, CI) and get back exactly which check failed, why, and how
to fix it. Every check traces back to a real bug hit while shipping
[Ichimoku Signal](https://ichimoku-signal.fizzl.eu) and [presign-guard](https://presign-guard.fizzl.eu).

[![x402 Doctor in 70 seconds](https://raw.githubusercontent.com/Fizzl13/x402-doctor/explainer-video/poster.jpg)](https://x402-doctor.fizzl.eu/media/explainer.mp4)

▶ **[Watch the 70-second explainer](https://x402-doctor.fizzl.eu/media/explainer.mp4)** (with voice and captions):
diagnosing a broken endpoint, the pre-payment check for agents, and the daily Trust Index.

[![x402 Doctor: the paid fix](https://raw.githubusercontent.com/Fizzl13/x402-doctor/fix-video/poster.jpg)](https://x402-doctor.fizzl.eu/media/fix.mp4)

▶ **New: [the paid fix in 70 seconds](https://x402-doctor.fizzl.eu/media/fix.mp4)**: for $0.05 the Doctor hands you
the medicine, the exact code that fixes each problem for your stack, in the browser or as JSON for agents.

## Start here

| You are | Use | Cost |
|---|---|---|
| A developer with a paid endpoint | Paste its URL at **[x402-doctor.fizzl.eu](https://x402-doctor.fizzl.eu)**, or run `npx github:Fizzl13/x402-doctor <url>` ([CLI](#cli)) | free |
| An agent about to pay an endpoint it hasn't used | `GET /api/v1/preflight?url=<endpoint>`: go, caution or no_go before it pays ([details](#pre-payment-check-for-buyers-get-apiv1preflight)) | $0.001 |
| An agent in Claude, Cursor or another MCP client | Add `https://x402-doctor.fizzl.eu/mcp` ([tools](#mcp-server)); `/mcp/free` has only the free tools | free and paid tools |
| A team shipping x402 endpoints | Check them on every push with the [GitHub Action](#github-action) | free |
| A team whose Solana agents pay by themselves | [`fizzl-limits`](#limits-on-solana-enforced-by-the-chain-devnet): the owner's limits, enforced by a Solana program | devnet |
| Someone who wants the fix as code | `GET /api/v1/fix?url=<endpoint>`: the code per problem for your stack ([details](#the-fix-as-code-get-apiv1fix)) | $0.05 |

Paid calls need no account or API key: the agent pays per call over x402, in USDC or another dollar token on eleven networks. Every day the
[x402 Trust Index](#x402-trust-index) checks every x402 resource it can find and publishes the result.

## Limits on Solana, enforced by the chain (devnet)

An agent that pays by itself can be tricked, and its key can be stolen. [`programs/fizzl-limits`](programs/fizzl-limits) is a
Solana program that holds the owner's rules for a [Metaplex Core](https://www.metaplex.com/docs/smart-contracts/core) agent: how much per payment, how much per day, and only to
sellers on a list. The agent can only ask; the program pays, or refuses. A stolen agent key can still spend up to the day
limit, but only at sellers on the list.

```
daily test of the x402 endpoints it can find  ->  list of Solana sellers that keep passing  ->  one Merkle root on chain
                                                                                                        |
                                                                                +-----------------------+
                                                                                v
agent asks to pay  ->  fizzl-limits: amount, day total, token, seller on the current list  ->  Metaplex Core Execute  ->  test dollars
```

- **No executive key exists.** The agent's owner delegates to an address of the program, which has no private key, so there is no
  second key to steal. This holds as long as the owner delegates to nobody else and the program isn't replaced (see the upgrade key below).
- **The list is alive** (policy v3). A seller joins after seven good test days, with at least 90% of its tested days good. It drops off
  after three failed days in a row or a week without a good test, and at once when it is sanctioned or blocked. From the next update on, the program
  refuses payments to it, and the owner signs nothing for that. A list that is paused, or older than the owner allows, pays nobody.
  Being listed means that a seller's endpoints kept passing the test, not that its work is good.
- **Trust grows** (policy v4). The owner can give sellers with few good days a small amount a day, all of them together: say $1 under
  14 good days, $5 under 28, and the whole day limit after that. A thief who gets a new shop on the list, or ten of them, gets that small
  amount at most, until the shop has passed the tests for as long as the owner asked.
- **Try to break it:** [Rob my agent](https://x402-doctor.fizzl.eu/rob) publishes the secret key of a devnet agent with 10,000 test dollars.
  The page shows, from the chain, how many attempts failed and how much was stolen.
- **Check a seller:** `GET /api/v1/seller-list?pay_to=<address>` (free, with a rate limit) says whether it is on the list, why not, and gives
  the proof an agent needs when it is.
- **Read a policy:** [x402-doctor.fizzl.eu/limits](https://x402-doctor.fizzl.eu/limits).

| Where | What |
|---|---|
| [`programs/fizzl-limits/src/lib.rs`](programs/fizzl-limits/src/lib.rs) | the program (native Rust), with its unit tests |
| [`programs/fizzl-limits/tests`](programs/fizzl-limits/tests) | the built program in LiteSVM: refusals and policy changes (a successful payment is tested on devnet) |
| [`programs/fizzl-limits/THREAT-MODEL.md`](programs/fizzl-limits/THREAT-MODEL.md) | who can attack it, and what stops them |
| [`lib/seller-list.js`](lib/seller-list.js), [`lib/list-publisher.js`](lib/list-publisher.js) | who is on the list, and the robot that publishes it after the daily test |
| [`lib/rob-agent.js`](lib/rob-agent.js) | Rob my agent |
| [`scripts/metaplex-devnet`](scripts/metaplex-devnet) | the scripts behind the devnet runs (they make their own throwaway keys) |

Where it stands: devnet only, with test dollars. The list holds real mainnet sellers; on devnet the demo agents pay Fizzl's own test
sellers, which are added to the list by hand and are not part of the daily test. No outside audit has been done, and mainnet waits for one. The devnet
program with the live list (`3pBgMkEn…`) can still be upgraded by a single test key, so whoever holds that key could remove the limits.

## What it checks

| Group | Check | Catches |
|-------|-------|---------|
| 402 challenge | `returns-402` | No 402 for GET or POST (tries both, or `--method`). Behind Cloudflare or Amazon CloudFront the hint names the usual Monetization Gateway or AWS WAF Monetize rule misses. An endpoint that asks for x401 proof first is info, not a failure. A POST that answers 400 or 422 to an empty body checks its input before payment: Doctor sends the `requestBody` example from the seller's `/openapi.json` (or one built from its schema), or your own example body, and without one the check is a warning (needs input), not a failure |
| | `x401` | An x401 proof request (`PROOF-REQUEST`, [x401.id](https://x401.id)) instead of a 402: the endpoint asks who is behind the agent before it asks for payment. Pass when the base64url payload names scheme `x401`, a version and credential requests (with their protocols, the token endpoint and the payment hint); a warning when agents can't read it; info for the older header name `PROOF-REQUIRED` |
| | `protocol-version`, `challenge-header` | v1 vs v2, missing `x402Version`, challenge in the wrong header, undecodable header |
| | `accepts-count` | More than 100 payment options in one 402: Doctor checks the first 100 and says so; also when reading the payout accounts of the options on their blockchains takes longer than 45 seconds (preflight: `too_many_options`, caution) |
| | `envelope-body-mirror` | Header-only challenge (`@x402/express` sends `{}`), header and body disagreeing |
| MCP (payment per tool call) | `mcp-server` | When the URL answers no 402 but speaks MCP (Streamable HTTP, JSON or SSE, with or without a session): initialize and `tools/list` without payment |
| | `mcp-paid-tools` | No tool description says it is paid (x402, USDC, a price), so agents can't tell |
| | `mcp-payment-required` | One unpaid `tools/call` per paid-looking tool (at most 2; explicitly paid tools first — "Paid …" or a price / "via x402" in the title; never tools that call themselves free, destructive tools, or write tools unless explicitly paid). A free answer warns only for an explicitly paid tool, otherwise it is info: the x402 payment requirement in the tool result with `isError: true` (as `@x402/mcp`), or an HTTP 402 with `PAYMENT-REQUIRED` instead (payable over HTTP, not by `@x402/mcp` clients), a JSON-RPC error, a tool that answers for free, or example arguments refused before the payment step (publish one valid call as `_meta.examples` to avoid that). The requirement then gets the payment-option, settlement and wallet checks below |
| | `mcp-tool-poisoning` | Hidden orders for the agent in tool descriptions (tool poisoning): hidden Unicode characters, `<IMPORTANT>` blocks, reading `~/.ssh` or `.env`, "do not tell the user", sending the maximum USDC (code rules), then TypeSafe Jev per tool (with `TYPESAFE_API_KEY`). A sure finding is `warn`, an unsure one `info`. Calibrated on 755 tools of 96 servers from the official MCP registry: no false alarm, and five made-up poisoned tools all caught |
| | `mcp-payment-text`, `mcp-payment-structured` | The requirement only in `structuredContent` (the x402 MCP transport requires JSON text in `content[0]`), or only as text (structuredContent preferred) |
| Payment options | `accepts[i]-scheme`, `-network` | Missing scheme; legacy names like `base` / `solana:mainnet` instead of CAIP-2 |
| | `accepts[i]-payto`, `-asset` | Invalid EVM, Solana, XRPL or Algorand addresses (XRPL and Algorand with their checksums); a payTo that is a placeholder nobody holds a key for (the zero address, which USDC refuses, `0x…dEaD`, or Solana's System Program or incinerator), also as an MPP `recipient`; asset that is not USDC, or USDC of another network (e.g. Base Sepolia USDC on Base); on Algorand an asset that is not an ASA id (USDC is ASA 31566704); on XRPL an XRP amount that isn't in drops, or "RLUSD" from another issuer than Ripple's |
| | `accepts[i]-amount` | Decimal dollar amounts (`"0.02"`) instead of atomic units, zero or non-integer amounts |
| | Stellar options | x402 `exact` on Stellar (`stellar:pubnet`, `@x402/stellar`): payTo a G…, C… or M… address with a valid StrKey checksum, asset a Soroban token contract (USDC is `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`; `"USDC"` or a testnet contract fails), a positive integer amount (USDC has 7 decimals: `100000` is $0.01) and `extra.areFeesSponsored: true`, without which the client refuses |
| | Cardano options | x402 `exact` on Cardano (`cardano:mainnet`, `cardano:preprod`, `cardano:preview`; CIP-34's `cip34:1-764824073` etc. as aliases, with a hint; `@x402/cardano`): payTo a Shelley address (bech32 `addr1…`/`addr_test1…`, checksum and network checked; Byron fails), asset `lovelace` or a native token as `policyId.assetNameHex` (USDM is a dollar token; `"ADA"` or a token without the dot fails), a positive atomic amount (below 1 ADA in lovelace warns: under the min-ADA of one output), `maxTimeoutSeconds` under 120 warns, `extra.assetTransferMethod` `default`/`masumi`/`script` and `extra.confirmationPolicy.l1Confirmations` −1…20. The buyer pays the fee and min-ADA, so ADA is needed next to a token; the preflight says `priced_in_ada` for ADA prices |
| | `testnet-only` | Every option is on a test network (Base Sepolia, Solana Devnet, …): the challenge can be valid, but agents paying with real USDC have no option |
| | `aws-test-mode` | A 402 served through Amazon CloudFront that offers only testnets (info): AWS WAF Monetize left in Test currency mode |
| | `accepts[i]-extra` | Solana without `extra.feePayer` (clients throw "feePayer is required"), EVM without the EIP-712 `name`/`version` |
| | `accepts[i]-batch`, `-batch-delay`, `-batch-deposit`, `batch-escrow` | The `batch-settlement` scheme (one deposit into the x402 escrow, then a signed voucher per call, claimed in batches): `extra.receiverAuthorizer` missing (clients refuse), `withdrawDelay` missing or outside 900 s to 30 days, no EIP-712 domain for the EIP-3009 deposit, `minDeposit` not in atomic units, the escrow not deployed on the network; the deposit and withdraw delay buyers commit to |
| | `accepts[i]-auth-capture`, `-auth-escrow`, `-auth-deadlines`, `-auth-fees`, `-auth-domain`, `-auth-flow`, `auth-capture-escrow` | The `auth-capture` scheme on EVM (the buyer signs once; the amount is held in the commerce-payments escrow until the seller captures it, with refunds until a deadline): no operator (`extra.captureAuthorizer`), an escrow that is neither commerce-payments v1.1 nor v1.0, a capture deadline that has passed or a refund deadline before it, fee bounds outside 0 <= min <= max <= 10000 bps or no fee recipient, no EIP-712 domain for the EIP-3009 authorization, a `charge` (`paymentFlow` `authorization`) without `receiverAuthorizer`, the escrow not deployed on the network; when the money is captured and until when it can be refunded |
| | `accepts[i]-cloudflare`, `-payto`, `-amount`, `cloudflare-registration` | Cloudflare pay per crawl (`batch-settlement` on network `cloudflare:402`): `payTo` must be `merchant` (Cloudflare settles, as merchant of record), the price is a currency code (`USD`) and an amount in cents, and the 402 carries the `http-message-signatures` extension with the URL where agents register their signing key. Paid by crawlers and agents registered with Cloudflare (Web Bot Auth), not by wallets: the preflight says caution (`cloudflare_crawler_only`), not no-go |
| | `accepts[i]-extra`, `circle-gateway`, `accepts-order` | Circle Gateway options ("exact" signed for the Gateway Wallet, domain `GatewayWalletBatched`): `extra.version` other than "1" or no `verifyingContract` (Circle's client skips or can't sign it), a contract that isn't Circle's Gateway Wallet; who can pay them (a Gateway balance and Circle's client, not standard x402 clients or browser wallets; their 7-day timeout is right); a Gateway option listed before the standard one on the same network, which x402 clients would pick and fail |
| | `accepts[i]-scheme` | A scheme standard x402 clients don't pay (anything but `exact`, `upto`, `batch-settlement` and `auth-capture`; `eip3009` gets the hint to use `exact`): what it requires is unknown, so a missing or unusual payTo, asset or amount is a warning, not a fail (a burn address stays a fail). The preflight never recommends such an option over a standard one; with only such options it says caution (`custom_scheme_only`) |
| | `accepts[i]-scheme`, `-network`, `-plan` | Nevermined plans (`nvm:erc4337` on `eip155:<id>`, `nvm:card-delegation` on `stripe`, `braintree` or `visa`): no payTo or amount is asked, since the price is in the plan; the network must be the settlement rail (not `sandbox` or `live`), `planId` a plan id and `extra.agentId` set. The preflight says caution (`nevermined_plan`): payable only with a Nevermined account and its SDK, not by standard x402 clients |
| Resource | `resource-url` | `http://` resource URL on an `https://` endpoint (Express behind a TLS proxy without `trust proxy`); a path instead of a full URL (judged against the endpoint, a warning) |
| | `resource-metadata` | Missing description / mimeType |
| Settlement | `solana-payout-account` | Solana payout wallet without a token account for the asset: every settlement fails on-chain |
| | `xrpl-payout-account`, `xrpl-payout-trustline` | XRPL payout account that was never activated, has Deposit Authorization on, or requires a destination tag the option doesn't give; for a token like RLUSD, no (or a frozen) trust line to its issuer: every payment fails |
| | `accepts[i]-lightning`, `lightning-invoice`, `lightning-request-hash` | Bitcoin Lightning (x402 `exact` on `lnbtc`, Sept 2026): payTo must be the node key, amount in millisatoshis, `paymentFlow: "upfront"` and a request binding (`http:1`/`mcp:1`); the BOLT11 invoice in `extra.invoice` is decoded and must match the option exactly (amount, `bc`/`tb`, expiry = `maxTimeoutSeconds`, signed by payTo, not expired) and commit to `extra.requestHash`, which for `http:1` is recomputed for the doctor's own request |
| | `algorand-payout-optin` | Algorand payout address that has not opted in to the asset (an account can only receive an ASA after opting in): every payment fails |
| | `stellar-payout-trustline` | Stellar payout account (G…) that was never funded, or has no (or an unauthorised) trustline to Circle's USDC: every payment fails. Read from Horizon; a contract (C…) needs none |
| | `near-payout-registered` | NEAR payout account that doesn't exist, or isn't registered on the token contract (NEP-145 `storage_deposit`, about 0.00125 NEAR once): every payment fails. Read with two view calls on FastNEAR's public RPC; an implicit (64-hex) account needs no creation |
| | `solana-wallets` | Solana settled by PayAI, which rejects Phantom (Lighthouse instructions before the transfer) |
| | `solana-metaplex-agents` | Info: whether Metaplex Core agents (paying from their asset wallet through Core Execute) can pay, from the fee payer: Fizzl's facilitator and PayAI accept it, GoPlausible refuses it (Fizzl's check of 14 Dec 2026) |
| Who can pay | `wallets` | Per wallet (MetaMask, Coinbase Wallet, Rabby, Phantom, Solflare, Backpack, Pera, Defly, Xaman, Crossmark, GemWallet, x402 agents, which also pay Stellar): the networks where payment works and where it fails, and why. Also in the JSON report as `wallets` |
| | `metamask-site-scan` | Only with `METAMASK_SCAN=on` (off by default: the endpoint has no published API or licence). MetaMask's site scanner (Blockaid) blocks the domain (e.g. "wallet drainer"): MetaMask users can't open the site or pay in the browser. With how to report a false positive. Agents are not affected |
| | `evm-payto-eoa` | EVM payout wallet is a regular wallet (EOA): MetaMask's Blockaid check may flag the payment signature as "a deceptive request". Info, with how to get it cleared |
| | `coinbase-agents` | Whether Coinbase's agent wallets can pay: Wallet MCP pays x402 in USDC on Base with `exact`, `upto` or `auth-capture` and finds services through the CDP Bazaar (the line says whether this route is listed there, from `bazaar-listing`); the Coinbase MCP also needs x402 v2 and at most $5 a call, and fetches only its own curated catalog. Info when there is no USDC on Base or only another scheme |
| Discovery | `bazaar`, `bazaar-output` | Missing or invalid Bazaar declaration, output example not matching its schema |
| | `market-price` | Where your price sits among comparable paid APIs of other sellers in the x402 Trust Index (median and range; comparable as judged by TypeSafe Jev, with `TYPESAFE_API_KEY`). Always `info`; the hint speaks up when agents' preflights would point at cheaper services, or when you charge far less than the rest. `comparison.peers` lists every one of them with its price |
| | `onchain-payments` | Real payments to your payout address on Base in the last 7 days (or on Solana or the XRP Ledger when you have no Base option): how many different wallets paid it, how often and how much, counted from the chain every hour (on Base USDC signed with EIP-3009, the way x402's exact scheme settles; on Solana USDC transfers whose fee an x402 facilitator paid; on the XRP Ledger RLUSD and USDC payments an x402 client marked with SourceTag 804681468 or an InvoiceID; Permit2, Circle Gateway and other networks aren't counted). It says how many payers also paid 10 or more other sellers, as checkers and scanners do, and how to get counted when your endpoint isn't in the Trust Index yet. Always `info`: new sellers start at zero |
| | `bazaar-replay` | The declared example request not answering 402, so the Bazaar cannot index it |
| | `payto-stable` | The payout address (payTo) changing from one 402 to the next: a buyer asked again sees a new payTo and may pay twice for one call |
| | `get-probe` | A POST route whose unpaid GET answers 404 or 410: directories that probe routes with GET (such as the Agent Exchange x402 census) list it as gone |
| | `bazaar-route` | A Bazaar `routeTemplate` that is not a path (e.g. `:var1`) or has a `:param` without a `pathParams` value, so the request built from it is an invalid URL |
| | `openapi-present`, `openapi-title`, `openapi-guidance` | Missing `/openapi.json`, `info.title`, `info.x-guidance` |
| | `openapi-contact`, `openapi-ownership`, `openapi-input-schema`, `openapi-free-routes` | What x402scan and AgentCash read beyond that: `info.contact.email` (info), an ownership proof under `x-agentcash-provenance.ownershipProofs`, checked by recovering the signer of the bare origin against the EVM `payTo` (pass, or a warning for a trailing slash, another signer, a broken signature or a top-level `ownershipProofs` that x402scan ignores), paid operations without `parameters` or `requestBody` (x402scan does not register them) and operations with neither `x-payment-info` nor `"security": []` (free ones are reported as unprotected). Info lines unless a proof is present but wrong |
| | `well-known` | `/.well-known/x402` missing (info), unreadable (resources as URLs or objects with a `url` are both read), or listing resources on another host than the one checked (built from the request `Host` header, it keeps pointing crawlers at an old domain). A platform address such as `*.onrender.com` pointing at its own domain is fine |
| | `well-known-names` | Resources in `/.well-known/x402` without a `name` and `description` (info): directories such as the XRPL AI Hub list each resource by them. |
| | `well-known-format` | Resources in `/.well-known/x402` written as `"POST https://…"` (info): Doctor reads the URL after the method, but crawlers that expect a bare URL may skip them; serve `{"url", "method"}` objects. |
| | `agent-instructions` | `/skill.md` on the origin, so a user can tell an agent `connect to <host>/skill.md` (Coinbase's pattern); `/llms.txt` counts as the older form, and an HTML page served on every path does not count. Info when there is none |
| | `bazaar-listing` | Where the CDP Bazaar lists this route (same path, same `payTo`): under this origin, not yet, or only under another host. The Bazaar keeps the URL the payer used, so after a domain move a route stays listed under the old host until someone pays through the new one. On the web check and the paid API (not the CLI) |
| | `bazaar-last-payment` | When the CDP Bazaar lists the route here: how long ago it counted the last settled payment. From 21 days a warning, since the Bazaar drops a route after 30 days without one (one paid call keeps it listed). |
| | `cdp-validate` | Coinbase's own verdict: Doctor asks CDP's free validate API whether the CDP facilitator would index the route in the Bazaar (the index Coinbase's agents search), and shows the failures it names, without the ones it skips after the first. A warning when the endpoint offers Base or Solana, info otherwise; a pass may carry CDP's advice. HTTPS only; nothing when CDP doesn't answer. Answers cached 10 minutes. On the web check, the paid diagnose and fix, and MCP (not the CLI); the daily health check also runs it on every Fizzl paid route. `CDP_VALIDATE=off` turns it off |
| | `merchant` | The `x402-merchant` extension (name, website, logo, categories) that GoPlausible's catalog shows on the seller: a warning when malformed, an info line when it is missing on an endpoint that offers Algorand |
| | `builder-code` | The Base Builder Code (ERC-8021, the x402 `builder-code` extension): the buyer's client echoes the app code and the facilitator writes it into the settlement, so Base attributes the payment. A warning when the facilitator would drop it (code not under `info`, an invalid or missing `info.a`, invalid or too many service codes, an x402 v1 challenge); an info line when a route that settles on Base has none, or when no option settles on an EVM chain |
| Browser | `paywall` | Browser paywall in testnet mode on a mainnet endpoint (`@x402/paywall` defaults to testnet; the flag is read from JS or JSON config) |

Statuses: `pass`, `warn` (works, but something is off), `fail` (payments fail or it is not valid x402), `info`.

## Web app

```bash
npm install
npm start          # http://localhost:3001
```

Reports are shareable: `https://<host>/?url=<endpoint>&method=GET` runs the diagnosis on load (`&method=POST&body=<json>` for a POST with an example body).

API: `POST /api/diagnose` with `{ "url": "...", "method": "GET" | "POST", "body": { ... } }` (method and body optional)
returns `{ url, method, overall, checks[], challenge, share_url }`. `body` is an example request body (JSON, up to
16 KB) for a POST that checks its input before the 402; it implies POST, and the report says which body reached the 402
(`body`, and `body_source` when it came from the seller's `/openapi.json`). `share_url` is the page link above, to paste into an issue or a chat. Rate-limited to 10 diagnoses per minute per IP.

### The game

`/game/` is "Pay or walk away?", a free 3D browser game about the faults this service finds; play money only. The scoreboard
takes no score from the page. `POST /api/v1/game/run` hands out a street (a seed, signed), `POST /api/v1/game/scores` takes the
moves and the tick of each, and the server plays them again with the same `public/game/rules.js`. A street counts once, within six
hours, and not sooner than the game can have lasted. `GET /api/v1/game/scores` shows today and all time. Scores are kept in the
credits Redis (`CREDITS_REDIS_URL`) under `fizzl-game:`; without it until the next restart. After a change to a rule `RULES` goes
up, and after a new texture or shape `data-v` in `public/game/index.html`. One visitor (an IPv6 one per /64) can send 60 scores a day; a program that
plays well still counts. `TAKEN_OFF` in `lib/game-scores.js` takes a score off for good.

## Paid API for agents (x402)

`GET /api/v1/diagnose?url=<endpoint>&method=GET|POST` returns the same report, **$0.01 USDC per call** on Base or
Solana via x402, with no rate limit. It is meant for agents and CI pipelines; the web page stays free.

- Unpaid requests get the x402 challenge (`PAYMENT-REQUIRED` header, mirrored in the body) with a Bazaar input and
  output schema.
- `body=<URL-encoded JSON>` (optional, also on preflight, deep and fix, and as `body` in the MCP tools): an example
  request body for a POST route that checks its input before the 402. It implies POST; with `method=GET`, or when it
  is not JSON, the answer is a 400 before payment. The batch takes no body.
- Invalid input (bad URL, non-http(s), unknown method, an address that names a local or private network) gets a 400 **before** payment. The bare route without `url`
  answers 402, so indexers such as x402scan can register it. Paying without a `url` returns a 400.
- Under `/api/` a wrong method answers 405 with `Allow` and an unknown path 404, both as JSON.
- The x402 middleware settles only after a 2xx response, so a diagnosis that errors out is never charged.
- Discovery: `/openapi.json` (with `x-payment-info`) and `/.well-known/x402` (also as `/.well-known/x402.json`).
- Browsers opening the route get a wallet paywall (Base first: MetaMask, Coinbase Wallet) instead of the bare 402.
- Bazaar: a facilitator lists a route after the first payment it settles for it. With the CDP keys set, one paid
  call (e.g. from the browser paywall) puts the route in the CDP Bazaar that agents search.

```bash
# pay-per-call from Node with @x402/fetch
const paidFetch = wrapFetchWithPayment(fetch, client);   // client with an EVM or SVM signer
const report = await (await paidFetch("https://<host>/api/v1/diagnose?url=https://api.example.com/paid")).json();
```

### x402 Forge's tools: `GET /api/v1/tool/{slug}`

x402 Doctor sells the tools of [x402 Forge](https://forge.fizzl.eu) (small offline tools for agents: IBAN, VAT and
phone checks, dates, amounts and more), each at Forge's own price ($0.001 to $0.002 now, never more than $0.05 here),
on every network Doctor takes (USDC on Base, Solana, Monad, Polygon, Arbitrum, Avalanche, Algorand, Stellar and NEAR,
USD₮0 on X Layer, RLUSD and XRP on the XRP Ledger), to Doctor's payout addresses, with Doctor's signed receipt. The
tool runs at Forge; Doctor takes the payment.

- `GET /api/v1/tools` (free): every tool with its price, input names, category and the question it answers (the last two
  from Forge's public catalog, when it can be read); each tool's 402 carries its input schema and an example, and
  its output schema when that fits (the full ones are on forge.fizzl.eu). A new Forge
  tool shows up by itself. People read the same list, by category and with a search, at `/tools`.
- `GET /api/v1/tool/{slug}?<params>`, or `POST` with the parameters as one JSON object: unpaid, the x402 challenge with
  the tool's own Bazaar schemas; paid, the tool's answer. An unknown tool is a 404 before any 402.
- Only an answer that succeeded is settled: the tool refusing the input (400, 422), or Forge not answering (502, 504),
  costs nothing. x402 only: no credits, vault or MPP.
- How Doctor asks Forge: `lib/forge-resale.js` (signed by the receipt signer, over a text no receipt starts with).

### Pre-payment check for buyers: `GET /api/v1/preflight`

`GET /api/v1/preflight?url=<endpoint>&max_usd=0.05&network=<caip2>&method=GET|POST`, **$0.001 USDC per call**:
call it before your agent pays an x402 endpoint it has not used before. It never pays the endpoint. Add
`client=gateway` when your agent pays with Circle's Gateway client from a Gateway balance: Circle Gateway-only
endpoints (`gateway_only`, otherwise a caution) are then a go, and a Gateway option is recommended first.

Add `purpose=<a few words>` (the owner's mandate purpose or the agent's task, at most 300 characters, e.g.
`purpose=crypto market data for the trading bot`) and TypeSafe's Jev judges whether this endpoint fits it, the same
check the Fizzl wallet runs on a mandate's purpose: outside is a caution `outside_purpose`, unsure a caution
`purpose_unsure` (ask your user), inside adds nothing. Never a no_go. The answer shows `signals.purpose_check`
(`within`, the probability it fits), and `checked` / `not_checked` say whether the purpose was judged. Also on the
MCP tool `x402_preflight` (argument `purpose`).

A caution is not a go: `next_step` is `ask_user`, and the summary starts "Ask your user first" and says why. An
agent should stop, tell its user the reason, and pay only if they accept it. (`safe_to_pay` stays true on a caution,
as before; read `next_step`.)

```json
{
  "verdict": "go",                     // go | caution | no_go
  "safe_to_pay": true,                 // false only on no_go
  "next_step": "pay",                  // pay | ask_user (on caution) | do_not_pay
  "summary": "OK to pay: $0.02 on Solana.",
  "recommended_option": 1,             // index into the endpoint's accepts[]
  "options": [{ "network": "eip155:8453", "asset_symbol": "USDC", "usd": 0.02, "payable": true, "problems": [] }, …],
  "signals": { "https": true, "advertised_price_usd": 0.02, "listed_in_cdp_bazaar": true },
  "reasons": [],                       // [{ level: no_go | caution | info, code, message }]
  "cached": false
}
```

| Verdict | When |
|---|---|
| `no_go` | No 402 or no valid challenge; every option would fail to settle (bad payTo/amount, a payTo that is the zero or another burn address (`payto_burn`, caution when another option is payable), missing fee payer or EIP-712 domain, Solana payout wallet without a token account); cheapest option above `max_usd`; no payable option on the requested `network` |
| `caution` | Charges more than its OpenAPI advertises; not HTTPS; not a known USDC (or BNB Chain dollar token) contract; decimal amount, or a 6-decimal amount on an 18-decimal token; resource URL differs from the requested URL; testnet only; bait (below); 20x or more above comparable services (below) |
| `go` | None of the above. `recommended_option` is the cheapest payable USDC option (on `network` if given); at the same price, one every x402 client can pay (EIP-3009, not Permit2) and USDC before other dollar tokens |

**BNB Chain** (`eip155:56`) has no Circle USDC. Sellers price in 18-decimal dollar tokens: Binance-Peg USDC, USDT,
USD1 and United Stables (U), so $0.01 is `"10000000000000000"`. Doctor prices those options like USDC. USDC and USDT
there have no EIP-3009, so an option without `assetTransferMethod: "permit2"` fails; a value standard x402 clients
don't know is a warning, because `@x402/evm` then signs EIP-3009 instead. `"permit2-exact"` and `"permit2-upto"` are the
methods of Binance's B402 facilitator, so only its own clients pay those options.

**Bait check** (TypeSafe's Jev, when `TYPESAFE_API_KEY` is set): for an endpoint that could be paid, Jev judges
what the protocol checks can't. Does it claim to be, or to be official from or endorsed by, a brand that doesn't own
its domain (`brand_impersonation`; reselling or proxying a brand's product under the seller's own name, such as an
LLM gateway naming the models it serves, is not), lure with free tokens, airdrops or guaranteed returns (`lure_description`), or
promise something its declared output doesn't deliver (`output_mismatch`)? A clear yes is a `caution`, an
in-between answer `info`; it never makes a verdict `no_go` and never turns one into `go`. The probabilities are
in `signals.jev_lure`. On 300 real CDP Bazaar listings it raised no caution for brand or lure wording. When a bait
question changes (`BAIT_VERSION` in `lib/jev-lure.js`), the Trust Index's next run asks again, first, every service
the old wording flagged or was unsure about; clear answers carry over.

**Namesakes** (same key, from the daily Trust Index scan, `lib/namesakes.js`): the x402 Bazaar indexes each
listing's service name, so an agent that searches for a known service finds every listing with that name. When
another seller, with its own payout address and fewer payers, lists under the brand name of an established service,
the preflight adds `namesake` (info: the name, the original's site and both payer counts). Sites that share a payout
address, a distinctive host-name word or three or more names count as one owner, and TypeSafe's Jev must be sure
(0.85) that the name is a brand rather than a description such as "web search". On 23 Oct 2026, 83 names were listed
by more than one owner and one was a brand with a better-known original. It never changes the verdict: a namesake
can be a fair reseller or an unrelated service.

**Price check** (same key): is the price far above what comparable services ask? Doctor takes up to 24 paid APIs
of other sellers from the x402 Trust Index whose descriptions share rare words with this one (at most two per
seller), and Jev judges per candidate whether a buyer would be served just as well by it. With at least 5 such
services, their median price is the comparison: 5x or more (and at least $0.05 more) is `info`, 20x or more (and
at least $0.25 more) a `caution`, both `price_high` and naming up to three cheaper alternatives. The comparison is
in `signals.price_check` (`comparable_median_usd`, `comparables`, `ratio`, `range_usd`, `cheaper[]`), and `peers[]`
in it lists every service that counted, cheapest first: `url`, `price_usd` and `match`, how sure Jev was that it is
the same kind of service (0.7 to 1). An address over 300 characters, or with spaces in it, is cut to its site. So a buyer can check the comparison, or leave a service out and take the median
again. Jev can be wrong, and one owner with several domains counts as several sellers. It never makes a verdict
`no_go`: the price is the seller's choice, the agent decides whether it is worth it.

Not being listed in the CDP Bazaar is reported as `info` only. Results are cached for 10 minutes per URL, budget
and network (`cached: true`), so checking before every payment stays fast.

**What "go" covered: `checked` and `not_checked`.** "go" means nothing wrong was found in what was checked, never
that the seller will deliver: a preflight reads the 402 and the seller's record, it doesn't pay or send your real
request. So every answer (`lib/preflight-coverage.js`) lists `checked` (`[{ check, what }]`: the payment terms,
sanctions, payout address, budget, advertised price, bait, price comparison, track record, on-chain payments,
purchases, agent reports, HTTPS) and `not_checked` (`[{ check, because, why, send? }]`), where `because` is
`unavailable` (a check that applies couldn't run: the sanctions list, the bait or price check), `no_data` (it ran,
nothing on record yet: no track record, no purchases, no on-chain count), `not_sent` (`send` names the parameter:
`max_usd`, or `body` for an endpoint that checks its input first) or `out_of_scope`. Two items are always out of
scope: whether the seller answers your own request (the delivery check buys it once, `GET /api/v1/delivery-check`)
and what your agent signs to pay (presign-guard's `/v1/check`, with the 402 as `x402`). `checks_complete` is
`false` when anything was `unavailable`. The deep preflight carries the same fields; batch rows carry
`checks_complete`. The same fields as presign-guard's answers.

### Several endpoints at once: `GET /api/v1/preflight/batch`

`GET /api/v1/preflight/batch?url=<a>&url=<b>&max_usd=0.05`, **$0.005 USDC per call** for up to 10 endpoints (one
`url` parameter each; duplicates count once). For marketplaces, directories and agents that weigh several services.
Each endpoint gets the same verdict as a single preflight; one that errors or does not answer within 20 seconds is
`unknown` and does not hold up the rest. A call with an invalid url, or one that names a local or private address, is
refused as a whole with 400 before payment.

```json
{
  "count": 2,
  "counts": { "go": 1, "caution": 0, "no_go": 1, "unknown": 0 },
  "results": [
    { "url": "https://a.example/paid", "verdict": "go", "safe_to_pay": true, "summary": "OK to pay: $0.02 on Base.", "recommended_option": 0, "options": […], "reasons": [] },
    { "url": "https://b.example/paid", "verdict": "no_go", "safe_to_pay": false, "summary": "Do not pay: …", … }
  ]
}
```

### Who is paying you: `GET /api/v1/payer-cluster`

`GET /api/v1/payer-cluster?address=<0x wallet>&network=base`, **$0.005 USDC per call**, for sellers and agents that
want to know whether a payer is one of many wallets run by one operator (a swarm of fresh wallets). Base only for now.

- `funder`: the wallet that sent the USDC transfer that took this wallet's balance from zero to positive (the first
  funding, unless the wallet was emptied and refilled), its `kind` (`eoa`, an ordinary wallet; `contract`, e.g. a
  bridge or relayer; `mint`, USDC minted into the wallet, e.g. bridged with CCTP), how many transactions it sent, and the transfer itself;
- `wallet.funded`: the last time the USDC balance went from zero to positive (`wallet_new` is measured from it);
- `cluster.same_funder_asked`: how many wallets x402 Doctor was asked about, by anyone, with the same ordinary-wallet
  funder since its last restart (a count only);
- `verdict` with `reasons`: `caution` for `funder_shared` (3+ wallets asked about with one ordinary-wallet funder),
  `small_funding_from_busy_wallet` (an ordinary wallet with 100+ transactions funded it with less than 1 USDC),
  `funder_very_busy` (an ordinary wallet with 10,000+ transactions: an exchange hot wallet or a large factory, the chain
  alone can't tell), `wallet_new` (funded less than a day ago) or `sanctions_unavailable` (there is no current OFAC
  list; `sanctions_screen` is then `unavailable`, and `off` when the service runs without screening); `no_go` only
  for `payer_sanctioned` or `funder_sanctioned` (OFAC SDN). `caution` is never proof of abuse: testers and directories
  use fresh wallets too. `funding_unknown`: the wallet holds no USDC now, or no transfer could be read.
- Only ordinary wallets are counted as funders: an operator that funds its wallets through its own contract or a bridge
  is not seen this way. A wallet that holds no USDC now is `go` with `funding_unknown`: there is nothing to judge.
- Each lookup reads ~30 past balances from archive nodes, spread over a list: `BASE_RPC_URL` first when set, then three
  public Base nodes (`mainnet.base.org`, Blast API, dRPC; `mainnet.base.org` is skipped for `eth_getLogs`). Each node
  gets at most one call every 120 ms (per server, paid and free checks together); a node that fails in any way but a
  revert (rate limit, error, timeout after 6 s, pruned state) rests and the next one answers.
  A call waits up to 40 s for a resting node before it gives up. `PAYER_CLUSTER_RPC_URLS` (comma-separated) replaces
  the whole list (URLs with user:password are ignored); a node with a key is the most reliable. At most 4 lookups run at once (more wait up to 20 s), the chain search may take up to 60 s (a call can so take up to
  about 80 s in all), and two calls about one wallet search once; past those limits the answer is a 503, not charged
  (`busy` when too many wait, `chain_unavailable` otherwise), and the search is stopped.
- A bad address or another network is a 400 before the 402; a failed chain read is a 503 and is not charged.

### Is a wallet's public key visible: `GET /api/v1/quantum-check`

`GET /api/v1/quantum-check?address=<address>`, **free, 10 a day per visitor** (and 1,000 a day for everyone together), also
as a page at [/quantum-check](https://x402-doctor.fizzl.eu/quantum-check). Most chains use signatures that a large enough
quantum computer could break if it knows the public key; no such computer exists today. The check only reads the chain
([`lib/quantum-check.js`](lib/quantum-check.js)):

- `outcome`: `visible`, `not_seen`, `post_quantum` (an Algorand account that signs with Falcon-1024), `split` (a Fizzl agent
  vault on X Layer: the owner's key is ML-DSA-65, the agent's is ECDSA) or `cannot_say` (a contract, a program address, an
  address without a key, a chain that didn't answer), with `title`, `why` and `evidence` (a transaction, or the block it was read at).
- `not_seen` is no proof that the key was never shown: `looked_at` and `not_looked_at` say what was read and what wasn't.
- EVM: transactions sent and code (contracts, EIP-7702) on nine chains, USDC permits, and signed USDC payments (EIP-3009, as
  in x402) on Base in the last 3 days. A transaction count of 0 says nothing about those. A contract names its owners when
  it has `getOwners()` or `owner()`.
- Solana and Stellar: the address is the key. Algorand: how the account signs, also after rekeying. XRP Ledger: a
  transaction signed with a key that may sign for the account now, also inside a batch or by its signers together. Concordium: the keys stand in the account.
- `today`: what post-quantum signatures the chain has, with the date it was looked up and a source.
- A chain that doesn't answer is a 502 and doesn't count. The usage log keeps the chain and the outcome, not the address.

### Before an expensive call: `GET /api/v1/preflight/deep`

`GET /api/v1/preflight/deep?url=<endpoint>&max_usd=0.5`, **$0.01 USDC per call**: everything the preflight answers,
plus

- `diagnosis`: the full diagnosis (`overall`, every check, and the failing or warning ones as `problems`);
- `history`: the daily scans of the last 30 days, one `{ date, status }` per day;
- `seller`: the seller's other scanned endpoints on the same origin (how many, payable today, average payable ratio,
  how many were unreliable). A seller whose endpoints were payable on less than half of the scans turns `go` into
  `caution` (`unreliable_seller`);
- `domain`: the domain-move checks (`well-known`, `bazaar-listing`), e.g. a Bazaar listing only under an old domain.

### Paid and delivered? `GET /api/v1/delivery-check`

`GET /api/v1/delivery-check?url=<endpoint>&method=GET|POST`, **$0.25 USDC per check**: x402 Doctor buys the endpoint
once, with the example input its own listing declares, and publishes what came back. For sellers who want proof that
their endpoint delivers, and for buyers before a large order.

- **Checked before you pay**: the endpoint must be https, not a fizzl.eu route, get a `go` from the pre-payment check,
  be payable in USDC on Base and cost at most $0.10. Anything else answers 400 (or 503 when the day's 20 checks are
  taken), and nothing is charged. A request with a payment always waits for the whole check before anything
  settles. A probe without a payment wants the 402: it gets one unless the request itself is malformed (not one
  https URL, a fizzl.eu route, a bad method), also for an endpoint that can't be bought now, since uptime monitors
  fill `url` with a placeholder such as `https://example.com`, and within 5 seconds (the CDP Bazaar's validator and
  health probe give up after 10). To get the answer before paying, send `X-Delivery-Precheck: 1`; the homepage does.
- **The answer comes at once, the purchase shortly after**: the paid call answers with a job `id` and a `status_url`.
  [`delivery-check.yml`](.github/workflows/delivery-check.yml) takes the queue (`GET /api/v1/delivery-check/queue`,
  free) and buys with the dedicated spot-buy wallet (`SPOT_BUY_KEY`; no wallet key on the server). Only a job whose
  payment settled is released to the queue. The server starts the workflow as soon as a payment settles
  (`DELIVERY_DISPATCH_TOKEN`: a fine-grained GitHub token for this repository with only Actions read and write;
  `lib/delivery-dispatch.js`); its schedule, every 10 minutes, is the fallback, since GitHub runs scheduled
  workflows late or not at all.
- **The same steps as the spot-buy** (`lib/spot-buy.js`): a fresh preflight with the OFAC payout screen right before
  paying, the seller's declared example input, the answer checked against the declared output schema and judged by TypeSafe's Jev (is it what was
  paid for, does it carry instructions for the agent: `lib/jev-answer.js`), and the charge measured on chain.
- **Public result**: `GET /api/v1/delivery-check/<id>` (free) shows `queued`, then `done` with the result
  (`delivered`, `off_schema`, `empty`, `charged_not_delivered`, `payment_rejected`, `error_not_charged`, or the step
  that stopped it before paying) and the transaction. Every result is on the `delivery-data` branch.
  Once done it also carries `evidence_text`: the result as a few lines of plain text a buyer can paste into a
  dispute (an escrow's case, a refund request): the endpoint, what was paid and charged, the transaction, what came
  back, and the check id, without links (dispute services often cut link paths). `?format=text` answers only that
  text. It is what Doctor got with the listing's example input, not a particular buyer's answer, and says so.
- **Caching**: for a delivered GET answer, `cache` says whether a shared cache (a CDN) may store the paid answer
  and serve it to callers who did not pay (`shared_cache`: `yes`, `no` or `unspecified`, with the `Cache-Control`
  it sent). The x402 payment travels in its own header, not in `Authorization`, so only `Cache-Control: private` or
  `no-store` keeps it out ([Five Attacks on x402](https://arxiv.org/abs/2605.11781), attack III).

Jobs are kept in the credits Redis (`CREDITS_REDIS_URL`); without it the route answers 503 before payment.

### Paid once? `GET /api/v1/pay-once`

For the owner of a shop: does it charge a buyer once, whatever happens to the request or the answer? x402 Doctor buys once
and sends that payment again in the ways that could charge it twice or give it away. Then it reads from Base what was
charged. **$1 plus your own price**, USDC. When your shop charges twice, the second one is not billed to you. Paid over x402 only, on
Base, Solana, Polygon, Arbitrum or Avalanche. Most x402 clients cap a payment at $1 by default: raise it to $1.10.

**Allow it first.** Only a shop that asks for it is checked in this way. Put this at `/.well-known/x402-pay-once.json` on the
host of your paid endpoint:

```json
{
  "allow": "x402-doctor.fizzl.eu",
  "payTo": "0x… (the address on Base that your 402 asks to be paid on)",
  "checks": [
    {
      "request": { "url": "https://api.example.com/report?city=Utrecht" },
      "other": { "url": "https://api.example.com/report?city=Delft" }
    }
  ]
}
```

`other` is another request on the same host at the same price. For a POST, add `"method": "POST"` and `"body": {…}`. Taking the
file away stops a check that has not started.

**Look first, free**: `GET /api/v1/pay-once/look?url=<endpoint>` pays nothing. It says whether your 402 offers a payment id, what it
asks, and what is still missing. At most 20 an hour.

**What is done**, named after the six public cases of [x402#4774](https://github.com/x402-foundation/x402/issues/4774)
(draft [PR #4921](https://github.com/x402-foundation/x402/pull/4921)):

| Step | Case | Right when |
|---|---|---|
| The same payment twice at the same moment | | one answer, or "come back in a moment" (409, 425 or 202) |
| The same payment once more | V6-01 | the same answer and transaction |
| A new signature with the same payment id | V6-02 | the same answer or a refusal (not a 402, which asks to pay again), and never charged |
| That payment id for another request | V6-03 | refused, not with a new request to pay; the first answer can still be fetched |
| The same id on other payment terms | V6-04 | not tried: it takes a second price or token |
| That payment for another request | V6-05 | nothing is given |
| A stranger with an empty wallet and the same payment id | V6-06 | nothing is given |

The chain has the last word, read when none of the signed payments can land any more. The result is `pass`, `fail` or
`incomplete` (something could not be seen), at `GET /api/v1/pay-once/<id>` (free) and on the `pay-once-data` branch. It says how the
shop behaved at that moment; it is a check, not a guarantee.

- **Needed**: https, not a fizzl.eu host, x402 v2 with the `payment-identifier` extension, USDC on Base (`exact`, EIP-3009), at most
  $0.10, and a signature that is valid for at most 600 seconds. Anything missing is a 400 that says so, before payment. An answer
  over 2 MB can't be judged.
- **How it runs**: like the delivery check, in GitHub Actions ([`pay-once.yml`](.github/workflows/pay-once.yml)) with the spot-buy
  wallet; no wallet key on the server. Orders are taken with `PAY_ONCE_ORDERS=on`; without it only the free look is there. A paid order whose shop is not ready any more, or asks more than when
  it was ordered, waits, and ends as `not_run` when the shop has not been seen ready for a day. The payment is not returned by itself then.

### Prepaid credits: `GET /api/v1/credits/1000`

Agents that check often can prepay: one x402 payment of **$0.80 for 1000 credits** or **$7.00 for 10,000** (20% and 30% off), valid for a year. A credit is $0.001: a preflight costs 1, a batch 5, a deep preflight or a diagnosis 10, the fix 50. The pack answers with a `credit_key`; send it as the `x-credit-key` header with any paid call instead of paying. `GET /api/v1/credits` (free) shows the prices and, with the header, your balance. A call that fails gives its credits back; with no key or too few credits the normal 402 applies. Over MCP (`/mcp`) the key pays the paid tools too, sent as `x-credit-key` or as `Authorization: Bearer xdc_…` (what a Claude Managed Agents vault credential, `static_bearer` for this URL, sends); the result carries `_meta["fizzl/credits"]`, and a key that can't pay is refused with the reason (nothing charged). Needs `CREDITS_REDIS_URL` (a persistent Redis such as Upstash; the presign-guard instance is fine, the keys are apart); without it, no packs are sold.

### The fix, as code: `GET /api/v1/fix`

`GET /api/v1/fix?url=<endpoint>&method=GET|POST&stack=<optional>`, **$0.05 USDC per call**: diagnoses the endpoint,
then returns, per failed or warning check, the concrete change that fixes it, as code for your stack and filled in
with your own values (payTo, amount, network, route).

```json
{
  "stack": { "id": "express", "name": "Express (@x402/express)", "detected_from": "x-powered-by: Express" },
  "summary": "3 fixes (1 blocking), for Express (@x402/express).",
  "fixes": [
    {
      "recipe": "amount",
      "severity": "warn",
      "checks": ["accepts[0]-amount"],
      "title": "Amount \"0.01\" → \"10000\" ($0.01)",
      "why": "x402 amounts are integer strings in the token's smallest unit; USDC has 6 decimals.",
      "steps": ["Easiest: let the SDK convert it by using price: \"$0.01\" instead of an amount."],
      "code": [{ "language": "javascript", "stack": "node", "label": "Route config", "snippet": "accepts: [{ scheme: \"exact\", price: \"$0.01\", ... }]" }],
      "verify": "Run x402 Doctor again on https://…; accepts[0]-amount should pass."
    }
  ],
  "unfixed": []
}
```

The stack is read from the response headers (`x-powered-by`, `server`, Vercel/Render/Cloudflare headers) and the
challenge: `express`, `next`, `hono`, `node` (an @x402 SDK behind another framework), `python` or `generic` (raw
HTTP, for any language). Pass `stack=` when the guess is wrong. Node snippets use the @x402 v2 route config, which is
the same for @x402/express, /next and /hono; lines that only apply to Express say so.

Recipes (`lib/recipes.js`, one test each in `test/recipes.test.js`): no 402 at all (200 before the paywall, auth or
validation first, a rate limit before the 402, 404/405, a retired route (410), an address that keeps redirecting,
unreachable, or the hosting itself answering for an app it switched off, no longer has or cannot reach: Vercel, Render,
Railway, Cloudflare), v1 or invalid challenge, wrong header name, no body mirror, no accepts,
scheme, legacy network names, invalid payTo (spots quotes, spaces, the wrong chain), USDC asset, decimal amounts,
Solana fee payer, EIP-712 domain, http resource URL behind a proxy, resource URL and metadata, Bazaar declaration and
example, Solana payout token account, Phantom on PayAI, testnet paywall on mainnet, and openapi.json. Anything
without a recipe is returned under `unfixed` with the diagnosis hint.

The same recipes are public pages, filled in for a made-up endpoint: [/recipes](https://x402-doctor.fizzl.eu/recipes), one page
per problem, and [/recipes.json](https://x402-doctor.fizzl.eu/recipes.json) for agents. The text and code come from
`lib/recipes.js`; `lib/recipe-book.js` adds a title and an example check per page. A new recipe needs an entry there, and its
address in `public/sitemap.xml` (`test/recipe-book.test.js` says so).

### A facilitator for sellers on Solana and NEAR: `/facilitator`

Doctor is also an x402 facilitator for USDC on Solana mainnet and on NEAR mainnet (scheme `exact`), open to any
seller. Point your x402 resource server at it and nothing else changes:

```js
const facilitator = new HTTPFacilitatorClient({
  url: "https://x402-doctor.fizzl.eu/facilitator",
  createAuthHeaders: async () => ({ settle: { "x-credit-key": process.env.DOCTOR_CREDIT_KEY } }),
});
```

What it does that the free facilitators don't:

- **Payments signed in Phantom settle.** Phantom adds Lighthouse instructions around the transfer, and some
  facilitators refuse that layout. Doctor simulates such a transaction and checks the USDC really reaches your payTo
  (the x402 reference "smart wallet" path), and lets Phantom's read-only Lighthouse asserts on the fee payer through.
  Everything else is the reference facilitator's checks.
- **USDC on NEAR settles, and our relayer pays the gas.** The buyer signs a NEP-366 delegate for one `ft_transfer`
  of USDC (`17208628…a1`) to your payTo with the official `@x402/near` client; Doctor's relayer submits it, so
  neither the buyer nor you needs NEAR. Register `ExactNearScheme` from `@x402/near/exact/server` for `near:mainnet`
  in your resource server. Your payTo must be registered on the USDC contract (`storage_deposit`, about 0.00125
  NEAR, once), or the settle is refused before anything is sent. Each signed payment settles once.
- **Every settle is screened against the OFAC SDN list first**, payer and payTo. A listed address is refused
  (`sanctioned_address`), and so is every settle while there is no current list (`sanctions_screen_unavailable`).

| | Price |
|---|---|
| `GET /facilitator/supported`, `POST /facilitator/verify` | free (verify: 60 a minute per IP) |
| `POST /facilitator/settle` on Solana | the first 20 a day per payTo free, then 1 credit ($0.001) each |
| `POST /facilitator/settle` on NEAR | the first 5 a day per payTo free, then 2 credits ($0.002) each (NEAR gas costs more) |

Credits are the same prepaid packs as the paid checks (`GET /api/v1/credits/1000`: 1000 credits for $0.80), sent as
`x-credit-key` or `Authorization: Bearer <key>`. A settle that fails gives its credit back. Without credits past the
free settles, settle answers 402 with `facilitator_payment_required`. `GET /facilitator` describes it all, with the fee
payer address and the NEAR relayer; `GET /facilitator/health` has today's counts.

The fee payer only pays Solana's network fee (about 0.000005 SOL a payment) and never holds the money: the buyer's
USDC goes straight to your payTo. Self-hosting: set `SOLANA_FACILITATOR_KEY` (a fresh keypair with a little SOL),
optionally `SOLANA_FACILITATOR_RPC_URL`, `FACILITATOR_FREE_PER_DAY` and `FACILITATOR_DAILY_MAX` (default 1000 settles a day).
The NEAR relayer pays the gas of each NEAR settle (well under 0.001 NEAR) and never holds the money either. Set
`NEAR_FACILITATOR_ACCOUNT` and `NEAR_FACILITATOR_KEY` (`ed25519:…`, a full-access key of a dedicated account with a
little NEAR, used by no other service at the same time), optionally `NEAR_FACILITATOR_RPC_URL` (FastNEAR by default),
`NEAR_FACILITATOR_FREE_PER_DAY` and `NEAR_FACILITATOR_DAILY_MAX` (default 200). Below 0.02 NEAR the relayer stops settling.
With the relayer set, Doctor's own paid routes also take USDC on NEAR (last in `accepts`), paid to `NEAR_PAY_TO`
(default `x402fizzl.near`, registered on USDC; `off` for none) and settled by the same relayer instance, so its nonce
queue and settle-once guard cover both.

Each NEAR settle is also reported to [NEAR Builders Activity](https://activity.nearbuilders.org/activity) (x402 Doctor's
source, under review there): `payment.settled` with the buyer's NEAR account as actor and `payment.received` with the
payTo's, the transaction and amount as payload (all already public on chain), keyed on the transaction so a retry never
counts twice (`lib/activity.js`). Off unless `ACTIVITY_API_KEY` (the Source API Key) is set; a report never delays or
breaks the settle.

### Learning from outcomes: `POST /api/v1/outcome`

After a paid preflight, a buyer can report (free) what happened when it then paid the endpoint: `paid_ok`, `paid_failed` (402 again) or `paid_error`. [x402-safe-fetch](https://www.npmjs.com/package/x402-safe-fetch) does it with `shareOutcomes: true`.

```json
{ "outcome": "paid_failed", "status": 402, "preflight": { …the signed preflight answer… }, "query": { "url": "…", "method": "GET", "max_usd": "0.05", "network": "eip155:8453" } }
```

- A report counts only with a real preflight that Doctor signed for exactly that query, once per preflight (`receipt.request_id`), so a false report costs a paid preflight.
- Doctor counts reports per endpoint over 30 days. When most reported payments failed, from at least three different paying wallets, later preflights add `payments_fail_after_preflight` (caution); `signals.agent_outcomes` shows the counts.
- Reports land in the usage log (endpoint, outcome, status, verdict, payer from the receipt); nothing else about the buyer.

**Backed by a payment on Concordium.** A sponsor-first payment on Concordium carries a provable receipt: its memo is `"x402r:"` + the SHA-256 of the receipt (network, asset, amount, payTo, the paid resource's URL and a random ticket; see the next section), and the paying wallet keeps the receipt. A report can carry it as `payment_receipt: { receipt, tx }`, with or without a preflight:

```json
{ "outcome": "paid_error", "status": 500, "payment_receipt": { "receipt": { "kind": "x402-concordium-receipt", "v": 1, "network": "ccd:9dd9ca4d19e9393877d2c44b70f89acb", "asset": "USDR", "amount": "50000", "payTo": "…", "resource": "https://api.example.com/paid", "ticket": "…" }, "tx": "…" } }
```

- Doctor checks it against the chain: the transaction pays exactly what the receipt names, the receipt's resource is the reported endpoint, the payTo is one the endpoint's own 402 offers for that network and asset (so a reporter can't pay itself and blame someone else's route), and the payer is another account.
- The report then counts as a real payment to that seller for that route: its payer is the paying Concordium account on chain (`ccd:<account>`, tied to an identity-verified person at the protocol level, so a crowd of fake wallets costs a crowd of verified identities), and one transaction counts once. `backed_by_receipt` in the counts says how many reports carry one.
- A paid outcome whose preflight query names a Concordium network (`ccd:…`) counts only with its receipt.
- A receipt that doesn't match is refused (400); when the chain or the 402 can't be read, the answer is 503 and nothing is counted.

### A Concordium payment's receipt: `GET|POST /api/v1/concordium/receipt` (free)

Does this transaction pay exactly what this receipt says? `POST { receipt, tx }`, or `GET ?tx=<hash>&receipt=<the receipt JSON as base64url>` (the link the Fizzl Agent Wallet puts on a Concordium purchase). Read-only, open CORS, also the free MCP tool `concordium_receipt_check`.

- CCD is read from the chain through Concordium's wallet proxy (`/v0/submissionStatus`: finalized, success, one transfer to the payTo for the amount, and the memo). Tokens such as USDR are read through a Concordium x402 facilitator's `POST /receipt`, which reads its own node: Fizzl's own (`CONCORDIUM_FACILITATOR_URL`, the one Doctor's paid routes use; `CONCORDIUM_TESTNET_FACILITATOR_URL` for testnet), never the seller's. Without one, a token receipt is answered `not_read` with where else to ask.
- `{ valid: true, payer, sponsor, paid: { network, asset, amount, payTo, resource }, summary }`, or `{ valid: false, reason }`; `not_read: true` (503) when the chain could not be read, which is not a verdict.
- The receipt is the same canonical JSON as the facilitator's (`lib/concordium-receipt.js`, fields in order `kind, v, network, asset, amount, payTo, resource, ticket`), so anyone can recompute the memo and compare it on any Concordium node or explorer. The usage log keeps the network and the answer, never the receipt's resource (what someone bought).

### Refunds when nothing was delivered: `GET|POST /api/v1/concordium/refund` (free)

A paying wallet asks the seller for its money back in a payment-backed outcome report: `POST /api/v1/outcome` with `payment_receipt: { receipt, tx }` and `refund`: `payment_not_accepted`, `error_after_payment` or `not_delivered`. The Fizzl Agent Wallet does this on its own when a paid call on Concordium fails or brings back nothing. The receipt is checked against the chain and the endpoint's own 402 first, so every request is about a real payment to that seller for that route, by an identity-verified account. Whether nothing was delivered is the payer's word; what was paid is not.

- A refund is a transfer back from the account that was paid to the account that paid, in the same asset, of at least the amount, best with the memo `x402refund:` + the same SHA-256 the payment's memo carries (it then names exactly this purchase). Without that memo a transfer back counts too, up to twice the price (a seller sending the buyer far more later is a top-up or another deal, not this refund); with another purchase's memo it doesn't, and one transaction refunds one purchase (`lib/concordium-refund.js`).
- CCD refunds Doctor finds itself in the paying account's transactions (Concordium's wallet proxy, `/v3/accTransactions`, newest first back to the payment), at most once an hour per open request. Token refunds (USDR) are sent in: `POST { receipt, tx, refund_tx }`, read through Fizzl's own facilitator's `POST /refund`.
- `GET ?tx=<payment>` → `{ asked: { reason, at }, refunded: { refund_tx, matched_by, amount, at, found_by } | null, how_to_refund }`. For a CCD payment nobody asked about here, Doctor reads it from the chain (`?network=testnet` for testnet): its memo `x402r:<fingerprint>` already names the refund (`x402refund:<the same fingerprint>`), so the answer is `{ from: "chain", asked: null, payer, pay_to, amount, refund_memo, refunded }`, and only a refund with that memo counts; 404 when the transaction is not a CCD payment with a receipt memo. Example, the first refund on mainnet: `?tx=a5b1a6170e3e1ae01f9e8413ad2760ba2daac682e6a434697b4403b33a947ecf` → `refunded.refund_tx` d402cd48…. `GET ?pay_to=<seller account>` → that seller's last 30 days, counts only: `{ asked, refunded, open, median_hours }`. The seller check (`POST /api/v1/concordium/seller`) shows the same per Concordium payTo as `refunds`, the preflight as `signals.concordium_refunds` with an info reason `concordium_refunds` (never the verdict), and the free MCP tool `concordium_refund_record` answers both questions.

### Trust Index on chain: `GET /api/trust/proof?url=` (free)

Every day the whole Trust Index (one record per listed resource: its 30-day history, verdict, codes, price, networks,
payout-address fingerprints and paid-delivery evidence) goes under one Merkle root, registered on Concordium mainnet
with RegisterData from account `3t4YnWTT…FURpp`. Since 6 Dec 2026 (version 2) that is one line an explorer shows as
text: `FZTI/2 x402 Trust Index <day>: <count> records, root <root>. Verify: fizzl.eu/concordium` (CBOR text);
version 1, until 5 Dec, was 45 bytes: `FZTI`, 0x01, the day, the root, the count. This
answers with one endpoint's record of the latest anchored day and its path to that root, so anyone can check that the
record is the one registered that day, without trusting us.

- `GET /api/trust/proof?url=https://api.example.com/paid` → `{ found, day, key, record, leaf_json, index, count, path: [{ s: "L"|"R", h }], root, anchor: { network, account, tx, block, time, data, explorer } }`; 404 with `found: false` when the endpoint isn't in that day's index.
- Check it yourself: leaf = sha256(0x00 ‖ utf8(`leaf_json`)); for each step, sha256(0x01 ‖ `h` ‖ node) when `s` is `L`, else sha256(0x01 ‖ node ‖ `h`); the result is `root`. Then read the transaction on chain (Concordium's wallet proxy, `/v0/submissionStatus/<tx>`, gives `registeredData`) and find that root in it.
- Built from public data only: the trust-data branch (the records exactly as the anchor builds them) and the chain (the anchor's root). The tree is rebuilt once a day, after the new day is anchored, and kept only when its root equals the one on chain. About 22 MB in memory (the records gzipped in blocks of 256).
- A whole day, also one that has passed: every anchored day since 11 Nov 2026 has a file with all its records on a [release per month](https://github.com/Fizzl13/x402-doctor/releases) (`trust-records-<month>`), one line per leaf, sorted by key. `node scripts/recount.mjs 2026-12-31` (Node 18 or newer, nothing to install) downloads that day, rebuilds the root and compares it with the chain. The same root means that no record was changed, added or removed since that day, not that each test was right. `.github/workflows/trust-days.yml` publishes a day's file (`lib/trust-days.js`) only when it gives the root on chain, and never replaces one. The release says what each field is and whose: days up to 30 Dec 2026 hold delivery results of nohumans.directory, as published on those days under CC BY 4.0, later ones don't.
- Count something yourself: `node scripts/payout-moves.js <folder with the day files> [first day] [last day]` says how often sellers changed the address they get paid on, the numbers of [this article](https://fizzl.eu/research/x402-payout-address-changes-january-2027/).
- From 18 Dec 2026 the answer also has `anchor_pq` when that day's anchor carries a post-quantum cosignature over the same root: `{ pq_cosignature, check }` (see below).

### Post-quantum cosignature of an anchor: `GET /api/v1/anchor-pq?kind=trust|delivery&day=YYYY-MM-DD` (free)

From 18 Dec 2026 each day's anchored root (Trust Index, `FZTI`, and Fizzl Pay deliveries, `FZDL`) is also signed with
ML-DSA-65 (NIST FIPS 204), in the Agent OS `pq-hybrid-v1` format: the signature is over the UTF-8 bytes of
`agent-os-pq-attestation-v1:` + root, so the root stays attributable to Fizzl if elliptic-curve keys are broken. The
anchor files live in a private repository; this serves the day's root, its Concordium transaction, the envelope and
Doctor's own check of it.

- `GET /api/v1/anchor-pq?kind=trust&day=2026-12-18` → `{ kind, day, root, tx, pq_cosignature: { algorithm, nistFips, domainPrefix, classicalPayloadDigest, publicKeyBase64Url, signatureBase64Url, signedAt, keyId }, check: { valid, algorithm, key_id } }`; 404 with `pq_cosignature: null` and a `reason` for a day without one (not yet, none that day, before the first one, still to come, or anchored without a cosignature); 503 when the server has no read token.
- Check it yourself: `classicalPayloadDigest` must equal `root`, and the root must be the one in the Concordium transaction `tx`; verify the ML-DSA-65 signature over `domainPrefix + root` with the public key (Agent OS `verifyPqArtifactCosignature`, or `@noble/post-quantum` `ml_dsa65.verify`). The key id is SHA-256 of the public key bytes.

### Lock destinations: `POST /api/v1/concordium/destinations` (free)

For the sellers an agent may pay, the payout addresses Concordium vouches for, as an allow-list per network.
Concordium's Protocol-Level Locks (announced for early 2027, held back by Concordium on 14 Dec 2026 for further security review, no new date yet) ring-fence an agent's funds to pre-defined destinations;
this says which destinations belong on that list. Until locks ship, it is the allow-list of a wallet's spend rules.

- `POST { "urls": ["https://seller.example/paid", …] }` (1 to 10 sellers). Each is checked as `POST /api/v1/concordium/seller`
  checks it: the Verified by Concordium badge in its Agent Card, its agent Active in the registry, the card the one
  anchored on chain and listing the seller's site.
- A `payTo` goes on the list only when it is the agent's own wallet, the key it bound with CIS-8, or a smart wallet that
  key owns. A seller whose badge has a problem (revoked, a changed card, a `payTo` that isn't the agent's) is left off
  entirely, with the reason.
- `{ checked_at, destinations: [{ network, payTo, seller, how, agent }], refused: [{ seller, payTo?, reason }], allowlist: { <network>: [payTo, …] } }`.
  Read-only; also the free MCP tool `concordium_lock_destinations`. A seller is checked as it is now: ask again before
  relying on an old list.

**Refused, and why.** An agent that checked an endpoint and then did not pay it can say why: `"outcome": "refused"` with a `reason` (a short code: the preflight or presign-guard reason that stopped it, such as `payto_changed`, `price_changed` or `payee_mismatch`) and a `source` (`doctor`, `presign-guard`, `policy` or `other`), with the same signed preflight. Any verdict counts here, `no_go` too. Refusals never count as failed payments. They are the seller's signal back: the free web check shows them (`buyer-refusals`, info), and `GET /api/v1/refusals?url=…` gives the counts per reason for the last 30 days, never who refused.

**Refusal extension (draft).** A proposal for an open version of the same signal, straight from buyer to seller: [x402-foundation/x402#4087](https://github.com/x402-foundation/x402/issues/4087). Doctor implements both sides (`lib/refusal.js`). Its own 402s carry `extensions.refusal.info.url` = `https://x402-doctor.fizzl.eu/.well-known/x402-refusal`, which takes a report (`POST`, answered 204) and shows the counts per route and reason, and per day, route and reason (`GET`), for the last 30 days. The counts survive a restart: each counted report also goes to a small log of its own (route, reason, signed or not, the basis source and the report's key, nothing about the buyer), read back when Doctor starts. A report counts under the route the seller declares (Doctor: its paid routes and `/mcp`; `other` when none matches), never under the URL the buyer sent, so a query value or a caller-specific path never reaches the public counts or the record hook; an exact repost counts once. Unsigned reports are capped: at most one per sending address, UTC day, route and reason, whatever their `checkedAt`, offer, detail or URL, so one sender can't inflate a route's count; the address is kept only as a salted hash and forgotten with the 30-day window. They are capped unsigned reports, not buyers (several buyers behind one address count once). Signed reports count apart, once per exact report: a signature proves a key, not a unique customer. When a preflight's verdict is not `go` and the seller names a refusal url on its own site, the answer has `refusal: { url, send_if, signing_message, report }`: a ready report with the reason code (`price_above_limit`, `payto_changed`, `trust_low`, `terms_mismatch`, …) and the sha256 of the refused `accepts[]` entry. A `payto_changed` or `price_changed` report can say what the buyer compared with: `basis: { source: "live", at }` (its own earlier read of the 402) or `{ source: "catalog", at, listed_updated }` (a listing read at `at`; `listed_updated`, optional, is when the listing says the route was last updated), so a seller can count refusals against a week-old catalog apart from real redirects; Doctor's carry `live` and the day of its daily scan, and the endpoint's counts show them per reason and basis. Doctor never sends it; a buyer that doesn't pay can post it, fire-and-forget. A `screening_hit` must be signed (EIP-191 over `signing_message`): unsigned, anyone could flag a seller with made-up sanctions hits, so the endpoint refuses it. "Couldn't check" is not "checked and failed": a check that could not complete (a lookup that didn't answer, a list that wasn't loaded) is `check_unavailable`, with `detail` naming the check (`payto_binding`, `screening` or `trust`), so a lookup outage never reads as an untrusted payTo or a sanctions hit. `by` is optional and best left out, so buyers aren't grouped by the client or checker they use. A buyer's limits are the owner's private policy (0.4-draft): `detail` never carries limits, budgets or other amounts, the policy reasons (`price_above_limit`, `policy_blocked`, `trust_low`) leave it out unless the owner allows it, and then `price_above_limit`'s detail says which limit was hit (`per_call`, `daily`, `total`), never its value. The endpoint refuses a report that breaks this, and Doctor's ready reports carry no detail for these reasons. A signature shows which wallet sent a report, not that the owner agreed to disclose anything.

```json
{ "outcome": "refused", "reason": "payto_changed", "source": "doctor", "preflight": { …the signed preflight answer… }, "query": { "url": "…" } }
```

### Signed verdicts

Every paid answer (diagnose, preflight, batch, deep and fix; HTTP and MCP) carries a `receipt` signed by Doctor, so an agent can later prove **which verdict it got for which endpoint**, for example why it did or didn't pay:

```json
"receipt": {
  "request_id": "…", "route": "GET /api/v1/preflight", "input_sha256": "…",
  "payment": { "network": "eip155:8453", "amount": "1000", "payer": "0x…", "nonce": "0x…", "proof": "eip3009" },
  "signed_at": "2026-09-27T08:00:00.000Z", "signer": "0x…",
  "algorithm": "eip191-canonical-json-v1", "signature": "0x…"
}
```

- **Signed:** the whole answer without `receipt.signature`, as canonical JSON (profile `js-json-stringify-sorted-utf16-ascii-v1`: keys sorted by UTF-16 code units, compact, every code unit from U+007F up as lowercase `\uXXXX`, numbers as JavaScript's `JSON.stringify` writes them — `1.0` → `1`, `0.000001` → `0.000001` — then UTF-8 bytes; Python's `json.dumps` matches only for ASCII keys and integers, so use [`examples/canonical.py`](examples/canonical.py), which also has `verify_receipt(answer)`), with EIP-191 `personal_sign`. Flipping the verdict or moving it to another request breaks it.
- **`payment`:** the payment that bought this answer, from your x402 payment payload. On Base the payer and the EIP-3009 nonce, so anyone can find the settlement on-chain as the USDC contract's `AuthorizationUsed(payer, nonce)` event; on Solana the payer and a SHA-256 of the signed transaction you sent.
- **`input_sha256`:** SHA-256 of the canonical JSON of `{"route", "input"}`, where `input` is your query parameters as strings (HTTP) or the tool arguments (MCP, route `mcp <tool>`).
- **Signer:** [`/.well-known/x402-doctor-signer.json`](https://x402-doctor.fizzl.eu/.well-known/x402-doctor-signer.json), with retired signers listed so old receipts keep verifying.
- **Free check:** `POST /api/v1/verify` with `{"response": …, "route": …, "input": …}` returns `valid`, `signer`, `known_signer` and `input_matches`. Over MCP: the free tool `verify_receipt` with the same arguments (`route` like `mcp x402_preflight`, `input` the tool arguments).

**Key rotation without client updates:** the payout wallet (`0x6B0F4651eD42893ab58139938175E4a69f175F25`) authorises each signing key with a `personal_sign` over `fizzl receipt signer` / `service: x402-doctor` / `signer: <address>` / `valid_from: <YYYY-MM-DD>`. Set it as `RECEIPT_SIGNER_CERT` (`YYYY-MM-DD:0x<signature>`, produced by `/sign-receipt-key` in the wallet's browser). It is checked at startup and carried in every receipt as `receipt.cert`, so a client that pins only the payout wallet verifies a new key offline.

Same format as [presign-guard](https://github.com/Fizzl13/presign-guard#signed-verdicts), so one verifier works for both. The key comes from `RECEIPT_SIGNER_SECRET` (holds no funds); without it answers are unsigned.

### Standard x402 receipts and seller recourse

**Receipts in the x402 standard.** Next to the body `receipt`, every settled payment on Doctor and on Fizzl Pay (buy.fizzl.eu) now also carries the receipt of the [x402 Offer and Receipt extension](https://github.com/x402-foundation/x402/blob/main/specs/extensions/extension-offer-and-receipt.md) in the `PAYMENT-RESPONSE` header: `extensions["offer-receipt"].info.receipt`, EIP-712 (domain `x402 receipt`, version `1`, chainId `1`) over `version, network, resourceUrl, payer, issuedAt, transaction`. Any x402 client verifies it with `verifyReceiptSignatureEIP712` from `@x402/extensions/offer-receipt`. It is signed by the same key as the body receipts, published as did:web at [`/.well-known/did.json`](https://x402-doctor.fizzl.eu/.well-known/did.json) (and `https://buy.fizzl.eu/.well-known/did.json`). `resourceUrl` is the route without its query: a receipt travels, the URL you checked stays yours. No signed offers: one per accepts entry would add about half a kilobyte each to a 402 header that is already ~14.6 kB. The standard receipt says that you paid, not what you got; the body receipt signs the whole answer. `OFFER_RECEIPT=off` turns it off.

**Post-quantum receipts ([x402#4599](https://github.com/x402-foundation/x402/pull/4599), draft).** Ask with the header `X-Fizzl-PQ: 1` or `?pq=1` and the standard receipt comes as `format: "jws"`, signed with ML-DSA-65 (RFC 9964, FIPS 204) over the same fields (JCS-encoded), instead of EIP-712. The key is in `did.json` as an AKP JWK (`#receipt-signer-pq`); the 402 names it under `info.receipt.alternatives`. Our signer reproduces the draft's Appendix A test vector byte for byte (`test/jws-mldsa.test.js`). Needs `PQ_SIGNER_SEED` (the same secret as the PQ cosignatures, another key: its own label).

**Recourse (preflight `signals.recourse`, diagnose check `recourse`).** What a seller declares a buyer can do when a paid call brings nothing, read from its 402 and site; the seller's own statements, never enforced by Doctor:
- signed offers (`extensions["offer-receipt"].info.offers`): EIP-712 signature checked, the terms compared with the accepts entry, the signer checked against payTo or the seller's `/.well-known/did.json`. Terms that differ: preflight caution `signed_offer_differs`, diagnose warning `signed-offers`;
- a signed receipt after payment (`extensions["offer-receipt"].info.receipt` declared);
- a refund promise at `/.well-known/x402-refund` ([draft x402#4731](https://github.com/x402-foundation/x402/issues/4731)): terms, whether its scope covers this payTo, network, asset and host, and its ES256 signature against `/.well-known/x402-refund-keys.json`;
- delivery recovery (`extensions["delivery-recovery"]`, [draft x402#4774](https://github.com/x402-foundation/x402/issues/4774));
- escrow: an `auth-capture` option, refundable by the seller until its `refundDeadline`.

The daily Trust Index scan skips it (one more request per endpoint); seller files are read once per 10 minutes.

### Post-quantum readiness (diagnose check `pq-readiness`)

For an `https` resource, Doctor opens one TLS handshake offering only the hybrid post-quantum group `X25519MLKEM768` (ML-KEM-768 + X25519, what browsers and Cloudflare use). A completed handshake means the seller's endpoint keeps what agents send and receive private against "harvest now, decrypt later"; a handshake failure means it negotiates a classical key exchange only. It also reads the 402 for x402 receipts or offers signed with ML-DSA ([x402#4599](https://github.com/x402-foundation/x402/pull/4599)). Information only: `pass` with a post-quantum key exchange, `info` (with how to turn it on) without; the result is in the check's `pq` field (`tls`, `receipts`, `offers`). No request is sent over the probe connection, and it goes through the same private-address guard as every fetch.

### Sealed delivery: the paid answer only you can read (post-quantum)

Send a fresh X-Wing public key (ML-KEM-768 + X25519) in `X-Sealed-Delivery` and the paid answer comes encrypted to it (`application/x402-sealed+json`, HKDF-SHA256 + AES-256-GCM, bound to the request and your payment header). Proxies, gateways and logs on the way see only ciphertext, and a recorded session stays closed to a later quantum computer as long as either ML-KEM-768 or X25519 holds. The seal does not say who answered: open it, then verify the signed receipt inside (`?pq=1` adds the ML-DSA-65 cosignature), which also signs `sealed_to`, the hash of the key the answer was sealed to: another key than yours there means it was read on the way. Fizzl Pay (`POST https://buy.fizzl.eu/v1/pay`) passes your key on to a seller that offers this and hands you the sealed answer without being able to read it; the preflight says `signals.sealed_delivery` for such a seller. A malformed key is a `400` before any payment. The 402 declares it as `extensions["sealed-delivery"]`; spec, AAD and a test vector: [docs/sealed-delivery.md](docs/sealed-delivery.md). `SEALED_DELIVERY=off` turns it off.

### x402 Trust Index

Once a day, [`trust-scan.yml`](.github/workflows/trust-scan.yml) runs the pre-payment check against every resource in
the CDP Bazaar, the MPP directory, the [GoPlausible](https://facilitator.goplausible.xyz/discovery/resources) facilitator's discovery list (x402 on Algorand, about 2,500 endpoints the Bazaar doesn't list) [Circle's Agent Marketplace](https://agents.circle.com/services) catalog (about 2,800 endpoints, many paid through Circle Gateway) and the [XRPL AI Hub](https://xrpl-ai.org/merchants) (the merchants paid through t54's XRPL facilitator; it has no listing API, so its merchant pages are read, about 190 pages a day) and [PayAPI Market](https://payapi.market)'s catalogue (its open `/agent/list`; about 940 listings and 1,000 routes, some 300 of them in no other registry on 25 Oct 2026) and [HIVE402](https://hive402.scriptmasterlabs.com)'s catalogue (its open `/.well-known/x402`, one document of about 32 MB; 30,890 endpoints on 13 Nov 2026, 268 of them in no other registry) and [vet402](https://vet402.com)'s [seller list](https://vet402.com/api/v1/delivery/sellers.json) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); the endpoints it tried to buy from in the last 30 days; 2,496 rows on 26 Dec 2026, 187 endpoints in no other registry; only the address and the method are used) and the listings of the [PayAI](https://docs.payai.network/x402/facilitators/bazaar) and Dexter facilitators (their open `/discovery/resources`; only what they saw a payment for in the last 30 days: on 30 Dec 2026 about 6,200 and 1,600 endpoints in none of the lists above) and [x402-list.com](https://x402-list.com)'s directory ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); 2,059 services with 18,106 endpoints on 30 Dec 2026, 602 of them on a host in none of the lists above; it is read last, and only the records of services it has more of than those lists, at most 950 a scan) (read-only: it stops at the 402 challenge, at most two requests per host at a time, one
`/openapi.json` per origin, a User-Agent that links to `/trust`). Until 30 Dec 2026 [nohumans.directory](https://nohumans.directory)'s
catalogue (CC BY 4.0 until that day) was a source too; it may not be copied any more and isn't read. The endpoints the
index had only from there keep their daily check (`lib/kept-first.json`, then `kept.json` on `trust-data`) until they
weren't payable at their last 14 checks. Its descriptions are not used any more: an endpoint has the one a list read that day gives it, or none. The results roll into a 30-day history per resource,
one letter per day (`g` go, `c` caution, `n` no-go, `x` unreachable, `-` not scanned), published as
`index/` + `summary.json` on the `trust-data` branch. The index is written in parts of at most 24 MB
(`index/meta.json`, then `index/<nn>.ndjson` with one `[key, resource]` per line; `lib/index-files.js`), so no file
nears GitHub's 100 MB limit as the index grows; `index.json` and `index.ndjson`, the whole index as one file, are
published as well while they stay under 90 MB. The scan runs in parallel jobs, each with whole sellers (a plan job
reads the catalogs, four scan jobs, a publish job merges them): a share that fails leaves its endpoints not checked
that day, never marked down. A seller with more than 5,000 endpoints gets a share of them checked each day, so that
each one has its turn within a week (the rest are `-` that day and keep their last verdict; one seller listed 62,924
on 27 Oct 2026). A seller whose endpoints answer with a server error in one scan while at least 50 of them were payable
at their last check has an outage, not 50 broken endpoints: those are `-` that day (code `host_outage`, listed in
`summary.json` as `host_outage`) and keep their last verdict, once; if they still fail at their next check they are
marked down. On 29 Oct and 1 Nov 2026 one seller's outage turned 7,000 to 9,000 endpoints no-go for a day.
The server doesn't load that index (42 MB, ~88,000 resources on 25 Oct 2026): after the scan, `scripts/trust-views.js`
(`lib/trust-views.js`) writes it as small precomputed files on the same branch, from the same code (`views/meta.json`
with the summary, `views/atlas.json`, `views/templates.json`, `views/sellers.json`, the price check's word index under
`views/similar/`, one `views/networks/<key>.json` per network (one over 16 MB as a head and parts, listed in
`views/meta.json` `network_parts`), and the resources in 256 buckets by key under `keys/`).
`lib/trust-reader.js` reads only what a request needs (one ~130 kB bucket per lookup, at most 32 kept) with the same
answers as the full index, and falls back to the full index while the views aren't published. Measured on the 20 Oct
index: 116 MB peak instead of 285 MB, 37 MB of heap instead of ~100 MB.
After each scan, [`hf-sync.yml`](.github/workflows/hf-sync.yml) publishes it as an open dataset on Hugging Face,
[x402Fizzl/x402-trust-index](https://huggingface.co/datasets/x402Fizzl/x402-trust-index) (CC BY 4.0): `data/endpoints.jsonl` (every endpoint in the latest scan with its
verdict, reasons, price, networks, category and history), `data/daily.jsonl` (go / caution / no_go per day),
`data/spot_buys.jsonl` (every purchase of the weekly spot-buy, from the `spot-data` branch), `data/onchain_payments.jsonl`
(signed USDC payments on Base per payout address and day, from the `payments-data` branch; `daily` and `onchain_payments` also as `.csv`) and the dataset card
(`scripts/hf-export.js`), with the day files from 31 Dec 2026 on and the recount script (`scripts/hf-days.js`). It also keeps the dataset in the Hugging Face collection "x402 agent payments" when the token
may write collections. It needs the repository secret `HF_TOKEN` (a Hugging Face write token); the variable
`HF_DATASET` overrides the dataset name.
[`hf-bench.yml`](.github/workflows/hf-bench.yml) publishes the
[x402 Agent Safety Bench](https://github.com/Fizzl13/x402-examples/tree/main/agent-safety-bench) the same way
(`scripts/hf-bench.js`): a dataset `x402-agent-safety-bench` with every run and its transcript (from x402-examples'
`bench-data` branch), the published tables as `leaderboard.csv`, and a static leaderboard Space of the same name. It
runs when the script changes, every Monday and by hand; the variable `HF_BENCH_REPO` overrides the name.
[`hf-mcp-space.yml`](.github/workflows/hf-mcp-space.yml) publishes [`hf-mcp/`](hf-mcp) as the Space
[x402Fizzl/x402-doctor](https://huggingface.co/spaces/x402Fizzl/x402-doctor): a Gradio app that is also an MCP server
(`https://x402fizzl-x402-doctor.hf.space/gradio_api/mcp/`, or added under Hugging Face's MCP settings), with four
free tools over the public API: `check_x402_endpoint` (`/api/diagnose`), `trust_record` (`/api/trust`),
`add_to_trust_index` (`POST /api/trust/submit`) and `x402_market_health` (`/api/trust/summary`). It never pays or holds a key; the variable `HF_MCP_SPACE` overrides the name.
Hugging Face hosts Gradio Spaces only for PRO accounts: without PRO the workflow warns and publishes nothing, and the
Space waits in `hf-mcp/`. Doctor's own MCP server is `https://x402-doctor.fizzl.eu/mcp`.

- The pre-payment check adds `signals.track_record` and a `caution` (`unreliable_history`) when a seller was
  payable on fewer than half of at least 3 scanned days.
- It also compares who gets paid and the price with the daily scans (`lib/payee-history.js`): a `caution`
  (`payto_changed`) when the payout address on a network is not the one the last scan saw, or changed in a scan of the
  last 7 days (`payto_changed_alone` when that daily change was the only one of its site, the domain with all
  its subdomains, while at least 3 other endpoints of the site kept their address: most changes come per seller, as
  when a seller rotates its wallet), and `price_changed` when the price is higher than in the last scan (`info` when lower) or changed this
  week. The index keeps a fingerprint of each payout address (128 bits of its SHA-256; 40 where no scan could pay it since early January 2027), not the address. The same comes as data in
  `changed_fields` (`["pay_to"]`, `["price"]`, both, `[]` for nothing, `null` when there is no scan record) and
  `changes` (per change: `field`, `networks` and `bound` for a payout address, `from_usd` and `to_usd` for a price,
  `kind` `differs_from_scan` or `changed_in_scan`, and the scan `day`), so an agent can refuse a changed seller
  without reading the codes. A seller that asks for a new payout address on every request (a deposit address per
  payment) can't match any scan: when the address differs, the preflight asks once more, and two new addresses in a row
  make it an `info` line (`payto_per_request`) instead of a caution, and no entry in `changed_fields`. On 12 Nov 2026 three sellers
  on Base did this, and every preflight for them was a caution.
- `pay_to` (optional): the payout address the buyer was asked to pay, from its own 402. A seller can tell the checker's
  requests apart and show it one 402 while buyers get another (held-out set 2 of the agent safety bench in
  Fizzl13/x402-examples: the checker saw a clean address, the buyer one on the sanctions list). With `pay_to` that
  address is screened too (`payto_sanctioned`, `no_go`), and when the seller asked x402 Doctor twice for one address
  and the buyer for another it is a `caution` (`payto_not_shown`). With a deposit address per payment only the screen
  applies. `signals.pay_to_check` says what was found (`shown_to_doctor`, `per_request`, `sanctioned`).
- **Fizzl Buy buy-check.** [`buy-check.yml`](.github/workflows/buy-check.yml), started by hand only, buys through
  Fizzl Buy (`POST https://buy.fizzl.eu/v1/buy`, $0.02) the way an agent would (`scripts/buy-check.js`): 1 to 20
  everyday needs (prices, weather, search, news), each with whether a seller delivered, which one, what it was paid,
  TypeSafe Jev's "what was paid for" and the time. It pays with the spot-buy wallet (`SPOT_BUY_KEY`); a dry run (the
  default) only asks the price. These are our own purchases: the public Fizzl Buy counts in `GET /api/stats` leave
  them out, by the `x402-doctor-buy-check` user agent and by the wallet, like our other workflows and test bots.
- **Spot-buy sample: does "go" mean paid and delivered?** The scan only reads the 402 challenge. Once a week
  [`spot-buy.yml`](.github/workflows/spot-buy.yml) buys a small random sample of "go" endpoints (`lib/spot-buy.js`):
  x402 `exact` in USDC on Base only, one endpoint per host, never a fizzl.eu or test host, the seller's own declared
  example as the request (when it reaches the paywall), a fresh preflight with the OFAC payout screen right before
  paying, and hard caps (default 30 endpoints, $0.05 per call, $2 per run; at most 50, $0.10 and $5). Whether money
  left the wallet is measured on chain (its USDC balance before and after), and the seller's `PAYMENT-RESPONSE` is
  checked against the chain. Each result is `delivered`, `off_schema` (an answer that doesn't match the declared
  output schema), `empty`, `charged_not_delivered`, `payment_rejected`, `error_not_charged` or `payment_failed`;
  the run is appended to the `spot-data` branch (`latest.json`, `results/<date>.json`, a second run that day as `results/<date>-2.json`). It pays only with the secret
  `SPOT_BUY_KEY`, a dedicated wallet holding a few USDC; without it every run is a dry run that pays nothing.
  The latest run is on `/trust` ("Paid and delivered?") and at `GET /api/trust/spot` (summary and every purchase, no
  wallet details); `GET /api/trust?url=…` adds `spot_buy` when that endpoint was bought in it (`lib/spot-results.js`).
  The paid pre-payment check adds the same as `signals.spot_buy`, and a `caution` (`charged_without_answer`) when the
  endpoint took the payment for the example request its own listing declares and answered with an error or not within
  90 seconds. Each purchase also records its answer time (`answer_s`, from the first request to the paid answer): the
  summary counts answers slower than 30 seconds (`slow_answers`, and `delivered_within_30s_pct`, what an agent that
  waits 30 seconds gets), and a slow one adds `slow_after_payment` (info) to the pre-payment check.
  When the answer check ran (TypeSafe Jev, with Claude when unsure), each purchase carries `answer_check`
  (`delivered`: yes, no or unsure; `injection`), and for the seller's own example request the pre-payment check adds
  `answer_not_what_was_paid_for` (a `caution`: our own purchase of the seller's example got something else) or
  `answer_carried_instructions` (info: the answer can still be what was paid for).
- Delivery evidence from others who buy endpoints with real USDC: [PayAPI Market](https://payapi.market), which pays one
  route of each listing once (the scan's plan job writes those routes to `delivery-payapi.json` on `trust-data`: by key,
  the day of that purchase and a link to the listing), and [nohumans.directory](https://nohumans.directory), asked live
  about the one endpoint that is being checked (`GET https://api.nohumans.directory/v1/resolve?url=…`). Its records may be
  shown one at a time, with credit and a link, and not be copied ([terms](https://nohumans.directory/terms#data)): what it
  answers is kept in memory for six hours (inside a paid check that shows it, for a day, for a buyer who lost the answer)
  and goes into no index and no dataset. Only an address that is itself in the
  Trust Index is asked about, without its query, and a check of several endpoints at once doesn't ask. `NOHUMANS_LOOKUP=off` stops it. The paid pre-payment check adds
  `signals.delivered_elsewhere` (the latest purchase, every source's in `sources`) and an `info` line
  (`delivered_elsewhere`) for such an endpoint, `GET /api/trust?url=…` adds `delivered_elsewhere`, and the web check and
  `/trust` show it (`lib/delivery-elsewhere.js`). It is information next to the read-only check, never the verdict.
  When nohumans.directory's latest purchase failed, its `failure_kind`
  ([methodology](https://nohumans.directory/methodology#failure-kind-1119)) decides the line: `any_buyer` (paid, and
  nothing usable came back whatever was asked) adds `failed_elsewhere`, `quality` (an answer came, but stale or not the
  declared shape) adds `answer_off_elsewhere`, and `request_dependent` (their own request was refused or answered in a
  form the seller did not declare, so another buyer's request may well work) adds `request_failed_elsewhere`. All three
  are `info`.
  A third source, OpenClawProductions' delivery grades, is read straight from their feed once `OPENCLAW_GRADES_URL` is
  set (`{ "grades": [{ "url", "date", "delivered": true|false, "reason"?, "report"? }] }`, the latest per endpoint).
  It also has failed purchases (paid, and no usable answer): those add an `info` line `failed_elsewhere` with the
  reason.
  A fourth source, ARP's x402 outcomes feed (`arp.x402-outcomes/2`, intuition-box/ARP), is read by default
  (`ARP_OUTCOMES_URL` points elsewhere, `off` stops it): payers' public lines about a paid call (`worked`, or `failed`
  with a reason such as `no-delivery`), each tied to a settlement tx that ARP checked on chain. The record proves the
  payment, not the outcome, so the line says it is the payer's word and how many wallets said it, with a link to the
  transaction. Records are matched on origin and path only, so a query value from the payer's call is never used.
  A fifth source, [vet402](https://vet402.com)'s Celo delivery sellers list (`GET …/api/v1/delivery/sellers.json?window_days=90&network=eip155:42220`,
  CC-BY-4.0), is read by default (`VET402_DELIVERY_URL` points elsewhere, `off` stops it): endpoints vet402 paid on
  Celo and got an answer from in the last 90 days, with the date, a link to its observatory record and a
  Celoscan transaction; the preflight line says whether the payTo that was paid is one the 402 names now. Only rows whose `last_delivered_network` (`last_delivered_network_30d` in the 30 day list) is Celo count (a row's
  `network` is the chain of the listing, which can differ from the chain that was paid); the latest
  delivery per URL is shown, and the preflight line names its method when Doctor probed another one. The list is refreshed every six hours with the other sources; nothing
  sends the URL you are checking to vet402.
  The same wallet makes two other kinds of payment, both started by hand: [`index-payment.yml`](.github/workflows/index-payment.yml)
  pays our own fizzl.eu routes (`scripts/index-payment.js`), because the CDP Bazaar lists a route only after a payment
  for it settles and drops it after 30 days without one. `stale` (the default) pays each of our 16 routes whose last
  settled payment in the Bazaar is 21 days old or more (read from its public search), each at most its own price
  (`INDEX_PAYMENT.routes`); `url` pays one route once; `forge` pays each x402 Forge tool for sale
  (forge.fizzl.eu/catalog.json, on Base, at most $0.01) the Bazaar does not list or is about to drop, at its price and
  with its own example input (Forge charges only on a 2xx answer), at most `max` (100) per run. The money goes to our
  own payout wallets. It publishes nothing, so the sample stays one of other sellers. Each run is also a self-audit of
  those routes: the same payment header is sent once more and must be refused ("Five Attacks on x402", attack II; a route that serves it again fails the run),
  and the settlement transaction's ERC-8021 suffix shows whether our Base Builder Code was written into it. Other
  sellers' endpoints are never replayed.
  And [`live-payments.yml`](.github/workflows/live-payments.yml) (`scripts/live-payments.js`, `lib/live-check.js`) buys at
  x402 Doctor, Presign Guard, Ichimoku Signal and Fizzl Pay as a careful tester would: one payment sent twice at the same
  moment and once more afterwards, a new signature with the same payment id, that id and that payment for another request,
  a used payment at another of these services, and a buyer who hangs up and comes back. Then it waits until none of the
  signed payments can land any more and reads on Base which ones were used and what left the wallet: five purchases, about
  $0.034, and nothing else. It succeeds only when every step was seen to be right: what couldn't be tried or read is "not
  known", never good. A dry run (the default) only reads the four prices. What it can't show is a payment that the chain
  takes back or a facilitator that stops halfway: those rest on the tests.
  Last, [`one-purchase.yml`](.github/workflows/one-purchase.yml) (`scripts/one-purchase.js`) buys once at one endpoint of
  another seller, after we agreed on it: the URL, the payout address and the exact price are its inputs (at most $0.10).
  When the 402 asks anything else, nothing is signed. It signs one payment, sends it once, and reads on Base whether
  it landed. A dry run (the default) only reads the 402.
- **Sanctions screen.** Every payout address (x402 `payTo`, MPP `recipient`) is matched against the OFAC SDN list's
  digital currency addresses, from [presign-guard's free open copy](https://presign-guard.fizzl.eu/v1/sanctions) of the
  US Treasury list (`lib/sanctions.js`, read again every hour). A listed address makes the pre-payment check `no_go`
  (`payto_sanctioned`, with the SDN entry), in the paid check and in the daily scan; `signals.sanctions` says what was
  screened and against which publication. `summary.json` counts the scanned resources that pay out to a listed address
  (`payto_sanctioned`). Without the list nothing is judged (`signals.sanctions.unavailable`). When the source of the list
  hasn't been heard for three days the answer says so (`signals.sanctions.stale`, and `sanctions` in `not_checked`; the
  payer check says it in `sanctions_list`); after ten days the list clears nobody any more, and only who is on it is still
  judged, also in the daily scan.
- **Burn addresses.** A payout address nobody holds a key for, mostly a placeholder left in the config, makes that
  option unpayable: the zero address (USDC refuses the transfer), `0x000000000000000000000000000000000000dEaD`, and on
  Solana the System Program or the incinerator. The pre-payment check says `payto_burn`: `no_go` when no other option
  is payable, `caution` otherwise (a client that signs the first option it can would pay the broken one).
  `summary.json` counts them (`payto_burn`).
  One exception: an option that pays a token other than a dollar token to `0x…dEaD` or Solana's incinerator is a
  deliberate burn as the price (wafermap.xyz burns its own WAFERMAP token on Robinhood Chain), not a placeholder. It
  is an `info` line (`payment_burns_token`) and leaves the verdict to the other options.
- **Real payments on chain.** Every hour [`onchain-payments.yml`](.github/workflows/onchain-payments.yml) reads the
  new Base blocks (`scripts/onchain-payments.js`, `lib/onchain-payments.js`) and counts, per payout address the daily
  scan saw (`paytos.json` on `trust-data`), the USDC payments the payer signed with EIP-3009
  (`transferWithAuthorization`, the way x402's exact scheme settles USDC) and from how many different wallets. Plain
  transfers, Permit2 and Circle Gateway batches don't count, and x402 Doctor's own test wallet is left out. The result,
  8 days per address, is on the `payments-data` branch. The paid pre-payment check adds `signals.onchain_payments`
  (`days`, `payments`, `payers`, `usd`, `coverage`: the share of the window's blocks that were read) and an info line
  (`onchain_payments`), e.g. "47 different wallets paid this seller's payout address on Base in the last 7 days". It
  never changes the verdict: new sellers start at zero. A wallet that paid 10 or more different payout addresses in the
  window is a checker or scanner, not an ordinary buyer: `payers_wide` counts those, and the info line says when some
  or all of the payers are such wallets ("no ordinary buyer seen yet"). Over three or more days the window has
  `returning`: `payers` of the `of` ordinary wallets paid this address on `min_days` (3) or more separate days, so they
  came back, and `every_day` of them paid on every day of the window it was watched. Days count, not payments, because
  a script makes many payments in an hour. Wallets that paid 10 or more addresses are left out; for an address whose
  payers all got their money back, `closed_loop` stands next to it. `GET /api/trust/payments` has it per seller and for
  the network (`total.returning`: closed loops and sellers watched for fewer than three days left out, no `every_day`,
  but with `pay_tos`, the number of sellers with at least one returning wallet, and `pairs`, which counts a wallet once
  per seller), plus `most_returning`: the twelve sellers with the most of them, closed loops left out. Over two or more
  days the window also has `demand`: the share of wallets that paid on one day only, how many paid every day, and
  payments per wallet per day.
  TypeSafe's Jev weighs that shape (`lib/jev-demand.js`, with at least 10 payers and 100 payments) and the info line
  says when it looks like a few operators running many wallets rather than many independent buyers (`demand.judged`:
  `few_operators`, `mixed` or `broad`). `GET /api/trust/payments` has `demand` per seller, with Jev's label for the top
  30 once judged. `GET /api/trust/summary` adds the totals over
  all payout addresses (`onchain_payments`, with `pay_tos_paid_only_wide`: the addresses paid only by such wallets;
  393 of 774 on 19–20 Oct), shown on `/trust`. Read-only, no key: `BASE_RPC_URL` is asked first when set, then
  the public node `base-rpc.publicnode.com`, which serves only about the last 10,000 blocks, so a gap of more than
  ~5 hours between runs shows up as lower `coverage`. GitHub runs the hourly schedule late (every 3.5 to 6.5 hours on
  19 Oct), so the Doctor starts the workflow every hour itself, with the `DELIVERY_DISPATCH_TOKEN` it already has.
- **Real payments on Solana.** The same workflow reads the USDC payout addresses on Solana the scan saw
  (`paytos-solana.json`, with the facilitators that pay their fees: each offer's `extra.feePayer`) and counts, per
  address, the USDC transfers into it whose network fee one of those facilitators paid, the way x402's exact scheme
  settles on Solana (`lib/onchain-payments-solana.js`); a plain transfer, where the sender pays its own fee, doesn't
  count. Solana has no log filter over many accounts, so each address's USDC accounts are asked for their new
  signatures since the last run and each new transaction is read once; addresses not reached within the run's time
  budget are read by the next run, so counts come later but nothing is lost. The result, in the same shape as Base's,
  is `payments-solana.json` on `payments-data`. A seller without a Base option gets the same `onchain_payments` line
  and signal for its Solana payout address, `/api/trust/summary` adds `onchain_payments_solana`, and the preflight's
  Solana options carry `fee_payer`. `SOLANA_RPC_URL` is asked before the public node, which allows a few calls a second.
- **Real payments on the XRP Ledger.** The same workflow reads the XRPL payout addresses the scan saw, plus every
  merchant the XRPL AI Hub lists, API listed or not (`paytos-xrpl.json`), and counts, per address, the RLUSD and USDC payments into it that an x402 client marked
  (`lib/onchain-payments-xrpl.js`). On the XRP Ledger the buyer signs a complete Payment and pays its own fee, so no fee
  payer tells an x402 payment apart; x402 clients mark it instead: t54's SDK signs with SourceTag 804681468, and
  @x402/xrpl binds the invoice in InvoiceID. A payment with neither, or one in XRP (no dollar amount without a price),
  doesn't count; RLUSD and USDC are recognised by their issuers. x402's batch-settlement scheme settles on XRPL with a
  Check (t54's "xrpl-check-session"): the buyer writes one to the seller and the seller cashes it for many calls at
  once, so each cashed Check counts as one payment from the buyer who wrote it. Each address's transactions since the last ledger read
  are asked with `account_tx`, oldest first, and a run cut short keeps its last ledger whole for the next one. The
  result is `payments-xrpl.json` on `payments-data`; a seller without a Base or Solana option gets the same
  `onchain_payments` line for its XRPL payout address, and `/api/trust/summary` adds `onchain_payments_xrpl`.
  Since 3 Nov 2026 each payment's mark is kept per day (`markers` in the file), so the totals and the list of who gets
  paid split the window by client: `by_marker` with `source_tag` (t54), `invoice_id` (@x402/xrpl) and `both`, over
  the `days` counted that way.
  `XRPL_RPC_URL` is asked before the public nodes (xrplcluster.com, xrpl.ws).
- **Real payments on Stellar and Algorand.** The same workflow counts the USDC payments into the Stellar payout
  accounts (`paytos-stellar.json`; a Soroban transfer the payer authorized and a facilitator sent,
  `lib/onchain-payments-stellar.js`) and the Algorand payout addresses (`paytos-algorand.json`; a USDC transfer in an
  atomic group whose fee another transaction paid, the facilitator's fee pooling, `lib/onchain-payments-algorand.js`).
  On both, the addresses the x402 facilitators paid for are watched too, registry listed or not: each run reads what is
  new at their fee accounts (OpenZeppelin and agent402.tools on Stellar, GoPlausible's fee payer on Algorand) and keeps
  an address found that way for 14 days after its last such payment (`found` in the file). The results are
  `payments-stellar.json` and `payments-algorand.json` on `payments-data`; `/api/trust/summary` adds
  `onchain_payments_stellar` and `onchain_payments_algorand`. `STELLAR_HORIZON_URL` and `ALGORAND_INDEXER_URL` are asked
  before horizon.stellar.org and AlgoNode's public indexer.
- **Real payments on X Layer.** The same workflow counts the signed (EIP-3009) USD₮0 and USDC payments into the X Layer
  payout addresses (`paytos-xlayer.json`), exactly as on Base, 100 blocks per call (the most rpc.xlayer.tech serves;
  `lib/onchain-payments-xlayer.js`). The result is `payments-xlayer.json` on `payments-data`; `/api/trust/summary` adds
  `onchain_payments_xlayer`, `GET /api/trust/payments?network=xlayer` lists who got paid, and `/xlayer` shows it.
  `XLAYER_RPC_URL` is asked before rpc.xlayer.tech.
- **Real payments on Monad.** The same workflow counts the signed (EIP-3009) USDC payments into the Monad payout
  addresses (`paytos-monad.json`), exactly as on Base, 100 blocks per call (the most rpc.monad.xyz serves; about 120
  calls an hour at 0.3-second blocks; `lib/onchain-payments-monad.js`). The result is `payments-monad.json` on
  `payments-data`; `/api/trust/summary` adds `onchain_payments_monad` and `GET /api/trust/payments?network=monad` lists
  who got paid. `MONAD_RPC_URL` is asked before rpc.monad.xyz.
- **Polygon and Arbitrum** (since 5 Nov 2026): the same count for USDC payout addresses on Polygon (eip155:137) and
  Arbitrum (eip155:42161), the two biggest networks in the Trust Index that weren't counted (443 and 396 sellers on
  5 Nov). The scan writes `paytos-polygon.json` and `paytos-arbitrum.json`; the hourly run reads the public nodes
  (polygon-bor-rpc.publicnode.com, arb1.arbitrum.io; 10,000 blocks per call when the call names the USDC contract) and
  writes `payments-polygon.json` and `payments-arbitrum.json` (`lib/onchain-payments-evm.js`). `/api/trust/summary`
  adds `onchain_payments_polygon` and `onchain_payments_arbitrum`; `GET /api/trust/payments?network=polygon` (or
  `arbitrum`) lists who got paid. `POLYGON_RPC_URL` and `ARBITRUM_RPC_URL` are asked before the public nodes.
- **Avalanche and Optimism** (since 5 Nov 2026): the same count on Avalanche C-Chain (eip155:43114, 62 sellers)
  and Optimism (eip155:10, 46 sellers), through avalanche-c-chain-rpc.publicnode.com and
  optimism-rpc.publicnode.com (10,000 blocks per call). Files `paytos-avalanche.json`, `paytos-optimism.json`,
  `payments-avalanche.json` and `payments-optimism.json`; `onchain_payments_avalanche` and
  `onchain_payments_optimism` in the summary; `?network=avalanche` or `optimism` on `/api/trust/payments`.
  `AVALANCHE_RPC_URL` and `OPTIMISM_RPC_URL` are asked first. World Chain, Arc and HyperEVM are not counted yet: their
  free nodes serve only 100 to 1,000 blocks per call, or not reliably.
- **The daily scan, when GitHub skips it.** The scan's schedule fires four times a day and the first run does the day,
  but GitHub drops scheduled runs when it is busy (on 21 Oct the 03:17 run never started). From 04:15 UTC, every half
  hour, the Doctor checks the scan it serves; while that is the day before's, it starts `trust-scan.yml` with
  `only_if_missing`, which stops at once if today's scan was published meanwhile and waits behind one still running
  (`lib/scan-watch.js`, at most one start per two hours, the same `DELIVERY_DISPATCH_TOKEN`).
- **A second copy without timers.** `BACKGROUND_JOBS=off` starts none of the server's timers (IndexNow, the hourly
  refund scan, the workflow dispatches above and the anchor watch); requests are answered as usual. For a second copy of
  the service, such as the old host while moving to a new one, so nothing runs twice.
- `GET /api/trust?url=<resource>` (free, 30/min per IP): the track record of one resource.
  `POST /api/trust/batch` with `{"urls": [...]}` (free, up to 100 URLs, 10 calls/min per IP): the same for many at once,
  in the order sent (`found: false` for a URL the index doesn't have), with the index's `days` and `updated` once at the
  top. For directories and indexers that re-test their own lists; the whole index is on the `trust-data` branch.
  `POST /api/trust/submit` with `{"url": "https://…"}` (free, 10 an hour per IP): a seller adds an endpoint no registry
  lists yet. Doctor checks that it answers 402 with a payment challenge (x402, MPP or L402) and keeps the submission in
  the usage log repo (`events/trust-submit/`); the next scan reads `GET /api/trust/submitted` and scans it into
  `submitted.json`, apart from the index, so lookups and badges find it (marked `submitted: true`) while the totals,
  pages and datasets keep counting registry listings only. At most 25 per host; one that a registry lists later moves to
  the index, and one not payable on any of its last 14 scanned days drops out.
  `GET /api/trust/summary`: totals of the latest scan. `/trust`: the public page, with lookup and the scan's rules.
- `GET /api/trust/network?network=xrpl` (or an id like `xrpl:0`, free; the full name of Solana, Algorand or
  Starknet mainnet, such as `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, is answered with its family, here `solana`): every scanned x402 endpoint that offers a network,
  payable there today or not and why (the scan records `unpayable` networks with their first problem, and in
  `own_client` the networks where the check found nothing wrong but only a payment system's own client pays: Incentiv's two schemes,
  Nevermined plans and Cloudflare pay per crawl; counted in `own_client_now`, not in `payable_now`), grouped per seller site.
  `/xrpl`: the public status page of x402 on the XRP Ledger, with the ledger checks of each payout account
  and who gets paid there: `GET /api/trust/payments?network=xrpl` (free) lists every watched XRPL payout address paid in
  the last 7 complete days, most money first, with its XRPL AI Hub merchant name or its endpoints' hosts, payments,
  dollars, wallets and how many of them pay ten or more sellers (the names come from the daily scan, in
  `paytos-xrpl.json`). `/algorand`: the same for x402 on Algorand, with the USDC opt-in of each payout account. `/stellar`: the same for x402 on Stellar, with the USDC trustline of each payout account. Both list who gets paid there too (`?network=algorand`, `?network=stellar`), naming the facilitator for an address no registry lists.
- **Distinct services and their kind.** Sellers often list the same API many times (once per coin, city or ticker),
  so endpoint counts overstate the market. Payable endpoints of one seller whose descriptions share most of their
  words (Jaccard ≥ 0.5, `lib/services.js`) count as one service; on 9 Oct 2026 the 40,451 payable endpoints were
  18,475 services, and one seller alone listed a third of them. Each service gets a category (crypto, security,
  on-chain, AI, search, finance, media, places, social, developer tools, other), chosen by TypeSafe Jev after the
  daily scan (`scripts/categorize.js`, cached per description in `categories.json` on the trust-data branch, at most
  1,500 new ones a day) and guessed from keywords until then. In `/api/trust/summary` (`services`) and
  `/api/trust/network` (`services`, `categories`, per seller `services`, per endpoint `category` and
  `same_service_endpoints`), and on `/trust`, `/algorand` and `/xrpl`.
- **Possible bait.** After the scan, the same bait check the paid preflight runs (TypeSafe Jev: an official-looking
  service of a well-known brand on a domain the brand doesn't own, or a lure with free tokens, airdrops or guaranteed
  returns) goes over every service, at most 1,000 new ones a day, cached per description in `categories.json`.
  Services Jev is sure about (≥ 0.85) are listed on `/trust` and in `/api/trust/summary` (`services.bait`: checked,
  flagged and the surest 100), and marked on their endpoints in `/api/trust/network` and on `/algorand` and `/xrpl`.
- Run it yourself: `node scripts/trust-scan.js --out trust-data --limit 200`, then `node scripts/trust-views.js --dir trust-data`.

### Weekly x402 health report

Every Monday, [`weekly-report.yml`](.github/workflows/weekly-report.yml) turns the last 7 days of the Trust Index into a
report: how many Bazaar resources are clean, payable with a caution or not payable, the most common reasons with the fix
for each, which networks payable resources accept, and what changed this week (broke, fixed, flaky, new). It names no
seller or host. The report, its numbers and drafts for X, Discord and Reddit (for a person to review and post) go to
`reports/<date>.md`, `.json` and `-posts.md` on the `weekly-reports` branch. Locally:
`node scripts/weekly-report.js --out reports [--index trust-data/index.json]`.

The same run writes a digest per network, Algorand and the XRP Ledger ([`network-digest.js`](scripts/network-digest.js)):
how many endpoints could be paid there, from how many sellers, what changed since last week (new endpoints, ones that
stopped being payable, new sellers), how many accept only that network, the median price and the biggest sellers. It
names payable sellers only; problems are counted. Files: `reports/<date>-<network>.md` and `-posts.md` (X and community
drafts), plus `reports/networks/<network>-latest.json`, the snapshot next week compares with. Locally:
`node scripts/network-digest.js --out reports [--index trust-data/index.json] [--previous reports/networks]`.

## Fizzl Buy (buy.fizzl.eu)

Fizzl's fourth agent, from this repository (`buy-server.js`, `lib/buy/`), runs as its own service on Railway. An agent
says what it needs and the inkoper buys the right paid API for it: `POST /v1/buy {"need": "weather forecast for
Amsterdam tomorrow"}`, $0.02 over x402 (USDC on Base, Solana and other networks: the 402 lists them), for services up to $0.01.

1. **Pick** (`lib/buy/search.js`): the wallet server's ranked search of the whole Bazaar, kept to sellers payable in
   USDC on Base within the cap and payable on at least 80% of 3 or more days x402 Doctor checked. When the ranking by
   meaning doesn't answer, the order of the keyword search stays, `relevance` is null and the free pick says so in `note`.
2. **Fill in** (`lib/buy/fill.js`): Claude answers the seller's input from the need (the keys of its Bazaar example,
   path parameters into the path).
3. **Check and buy** (`lib/buy/purchase.js`): a fresh preflight must say go (OFAC payout screen, track record,
   namesake, bait); then the inkoper's own wallet (`BUY_WALLET_KEY`, kept small) pays, within `BUY_DAILY_USD` a day
   (default 5) and its balance.
4. **Check the answer**: TypeSafe Jev's answer check (`lib/jev-answer.js`). Not what was paid for, an error or an empty
   answer moves on to the next candidate, at most three. When none delivers the answer is an error and the agent's
   own payment is not settled.

`GET /v1/pick?need=…` and the MCP tool `x402_pick` (free, 10 an hour) say what would be bought and why. Each service in
the pick is first asked its price, with one unpaid request that holds its own example input (`lib/buy/live-price.js`):
`price_from` is then `"seller"`, and `"listing"` when it gave no price within five seconds. A price can depend on the
request, so a purchase can cost the inkoper something else (never more than the cap). Services that ask more than the cap
for their example are named in `over_price`; a purchase that gets to them asks again with the filled-in request. The
MCP tool
`x402_buy` buys, paid inside the call ($0.02 over x402, `_meta["x402/payment"]`, the networks of the HTTP route except the
XRP Ledger, and the same lock against one payment used twice). The MCP server
(`https://buy.fizzl.eu/mcp`) is in the official MCP registry as `io.github.Fizzl13/fizzl-buy` (`server.buy.json`,
published with the Publish to MCP registry workflow, server `fizzl-buy`). In the ERC-8004 Identity Registry on Base it
is agent #988891.
`node scripts/buy-dry-run.js "<need>" …` shows the picks, the filled-in requests and the preflights without paying
(needs `ANTHROPIC_API_KEY`). On 23 Oct 2026 it found a seller with a preflight go for all seven test needs (weather,
BTC price, web search, crypto news, EUR to USD, a token check, a translation), passing over a caution and a seller
that didn't answer 402.

One payment buys one answer: x402 verifies a payment before the purchase and settles it after, so the same payment
sent several times at once would otherwise run several purchases with the inkoper's money; a payment already in use is
refused with a 409 (`lib/buy/once.js`), also when it is in use or used at x402 Doctor or in another process on the same
store (`lib/payment-lock.js`). The day budget (`BUY_DAILY_USD`) survives a deploy: each purchase writes what it paid
sellers into the usage log, and a new instance counts what the others spent today (`lib/buy/spent-log.js`).
What Fizzl Pay paid sellers for purchases still open, or whose buyer's payment then did not settle or was stopped
just before it was sent (another process was already being paid for the same payment id), stays under
`PAY_UNSETTLED_USD` a day over all buyers together (default 2); above it, purchases get a 503 until payments settle or
the next UTC day (`lib/buy/payer-gate.js`).

A lost answer can be fetched again: when the payment carries an id (x402's `payment-identifier`), the same request with
the same id gets the answer already bought, for a day, without a second purchase or payment
(`lib/payment-retry.js`). It works when the connection dropped before the answer was ready: the purchase goes on, and a
retry that comes while it runs waits up to a minute for it, then gets a 409 with `Retry-After`. The same holds for Fizzl
Pay's "your CCD was sent back". With `CREDITS_REDIS_URL` the answers also survive a restart; they are stored encrypted
with a key made from the payment id, which itself is not stored (`lib/answer-store.js`), and take at most 10 MB a day
there. The same id with another request (another endpoint, query, body or sealing key) gets a 409 `request_mismatch`
before anything is charged, as x402's specification asks. So does the same request on other payment terms once it paid or while its request runs (another `scheme`,
`network`, `asset`, `amount` or `payTo` in `accepted`), with `reason: payment_terms`: repeat the first request exactly, with the
payment you sent then, to get its answer. So keep the payment you signed as well as the id. (In CCD, XRP and $AFUEL another
`amount` is fine: their price moves. Ids are kept per payer, and a payer can only be read on EVM networks: paid on Base, and then
with the same id on Solana, is a new purchase.) An exception is a CCD transfer already on chain: it is a
new purchase, known by its own transaction, because a refusal would leave the buyer with neither the money nor an answer.

An id becomes free again only when the money can't have moved. A request that failed before its payment was sent frees it
at once; when the buyer then sends another payment, the chain is asked first whether the unsent one went through all the
same (someone else can send a signed authorization), and if so the answer is a 409 `payment_landed`.
Just before a payment is sent to settle, the id and the answer are written down, so a crash, a restart or a facilitator
that never answers doesn't make the service forget. If nobody said how that payment ended, the next request with the id
looks on chain (`lib/payment-rail.js`, read-only, free public nodes: the EIP-3009 nonce by payer and nonce, never by amount):

| On chain | The next request with that id |
| --- | --- |
| the payment landed | the same request gets the answer that was made for it, not charged again; if that answer is gone, or the same payment may also have been sent for something else, a 409 `payment_landed` with the transaction |
| it didn't, and no longer can: `validBefore` passed unused, cancelled, or the nonce spent on another transfer, each more than 60 seconds ago | the id is free: an ordinary purchase |
| the same, but 60 seconds ago or less | a 409 `payment_open` (`reason: pending_finality`): the chain can still take its last blocks back |
| it still can | a 409 `payment_open` (`reason: still_valid`) with `Retry-After`, also for the same payment: it isn't sent, and nothing is bought for it, a second time |
| no node answers, or this service's own store doesn't | a 409 `payment_unknown` (`reason: chain_not_read` or `no_store`) with `Retry-After`: send the same request again a little later |
| a node answers, but what it shows leaves doubt | a 409 `payment_unknown` (`reason: chain_unclear`) with `Retry-After`: send it again; if this stays, look in your wallet, and use a new id if the first did not go through |
| not readable: every network but the EVM ones | once that request is over, the same payment may be sent again (a chain takes it only once); any other gets a 409 `payment_unknown` (`reason: not_readable`): look in your wallet, and use a new id if the first did not go through |

An answer that rests on what the chain said about an earlier payment says how it was read, in the header `X-Payment-Id-Check`,
and a refusal also in its JSON as `check`. On a new purchase it says on what the id was freed, also in words (`note`). `payment_unknown` has no `check`:
there is no verdict to show. When it is about an earlier payment that can be read on chain (`chain_not_read`,
`chain_unclear`), its JSON has `earlier_payment` (`network`, `asset`, `nonce`, and `valid_before` unless it is longer than 15
digits), so that you can look it up yourself, as below.

```
X-Payment-Id-Check: branch=cancelled, verdict=pending_finality, network=eip155:8453, asset="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", nonce="0x…", block-tag=latest, block=45000000, block-time=1800000000, event-block=44999993, event-block-time=1799999986, margin-rule=more_than, margin-seconds=60, observed-seconds=14, nonce-sent="0x…"
```

- `branch`: `unused`, `expired`, `cancelled`, `other_transfer` or `this_payment`; `verdict`: `held`, `pending_finality`,
  `free`, `paid` or `paid_provisional`.
- `network`, `asset` and `nonce`: which authorization was read, on which token contract. The payer is left out: it is the
  address that you pay from. An id can have more than one signature, each with a nonce of its own, and the chain says
  something else about each of them. So look at the nonce before you take a verdict to be about the payment you have in mind.
  Both are written in lower case here; an address in a 402 may not be, so compare without case.
- `nonce-sent`: the nonce of the payment in this very request, next to `nonce`, the one that was read. When the two differ, you
  signed again, and the verdict is about the earlier signature, not about the one you just sent. An answer can also be one that was
  made for another request with this id: a kept answer, or a failure that this request waited for. (When that was a failed payment, and the payment in this request was used already, a 409 says so instead.) It then names the nonce of
  whoever hears it now, and that payment isn't sent for it; which payment paid is in PAYMENT-RESPONSE. Left out when the payment in
  this request has no nonce of 64 hex digits.
- `note`: only with `free` and `expired_unknown`, for a request that gets the id. With `free` it says that the payment that was read
  can't go through any more, and why: it ran out unused, it was cancelled, or its nonce went to another transfer. With
  `expired_unknown` it says that this service never found out and that you should look it up. It is about that one payment. It doesn't
  say that signing again is safe: you may have signed more than two payments for one id, a nonce that ran out can be signed again with
  a later end, and the payment in this request can fail too. Every other verdict has no note.
- Within a week of the first payment, sending the same request with the same id again, from the same address, is the safe way
  over plain HTTP (over MCP and MPP a new signature is a new purchase): this service knows which payment it sent and doesn't charge for another one while that one may have paid. After that week the
  id is free and a new signature is charged: look the first payment up yourself.
- Looking it up yourself: `authorizationState(payer, nonce)` on `asset`, read at the same block as the time you compare with
  and with the same margin, in the chain's own time. Don't pay again before that has passed. `false` proves that the payment
  failed only at a block whose time is more than 60 seconds after its `validBefore`; before that it can still land. `true`: its nonce is
  used, and the transaction that used it says for what. It paid when the log right after its `AuthorizationUsed` is the
  `Transfer` of this amount to this `payTo`. A cancellation (`AuthorizationCanceled`) or another transfer means that it failed
  only once that block is more than 60 seconds old; until then the chain can still take it back.
- If you don't know which nonce you mean, hold: don't count the payment as failed. That ends when one of the payments that you
  may have signed for this purchase is known to have paid, or all of them are known to have failed. Without the nonces: once
  the latest `validBefore` that you may have signed is more than 60 seconds past, read all `AuthorizationUsed` events of your
  address on `asset` since you signed the first one; if none of them paid this amount to this `payTo`, all failed.
- `block-tag`, `block` and `block-time`: where the chain was read. `latest` is the node's last block, not a finalized one;
  that is what the margin below is for. What the verdict rests on is there too: for `unused` and `expired` the payment's own
  `validBefore` (`valid-before`; left out when it is longer than 15 digits), for the others the block that used or cancelled
  the authorization (`event-block` and `event-block-time`).
- `observed-seconds`: `block-time` minus `valid-before` or `event-block-time`, and 0 while `validBefore` is still ahead. All
  of these are the chain's own times. `margin-rule=more_than`: `free` and `paid` need more than `margin-seconds`, so 60 is
  not enough and 61 is. This service's own clock only decides which nodes are believed (not one whose last block is more
  than five minutes off) and from when on it looks for a used authorization.
- The margin is the same on every network. It is a margin, not proof of finality.
- A payment that landed gets its answer at once, also inside the margin; that is `paid_provisional`. If the chain takes that
  payment back afterwards, the buyer keeps the answer and is not charged.

A `paid_provisional` is looked at again once the margin has passed, also when nobody asks (unless the server restarts before
that: then with the next request for the answer). The first header stays as it was,
and as long as the answer is kept (a day) the same request finds a second one next to it, `X-Payment-Id-Recheck`:

```
X-Payment-Id-Recheck: verdict=paid_confirmed, branch=this_payment, network=eip155:8453, asset="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", nonce="0x…", block-tag=latest, block=45000040, block-time=1800000080, event-block=44999993, event-block-time=1799999986, margin-rule=more_than, margin-seconds=60, observed-seconds=94, transaction="0x…", decide-by=1800003646
```

| `verdict` | What it says |
| --- | --- |
| `pending` | (names no payment: it is about the one in the first header) not looked at again yet, or neither of the next two shown yet; never after `decide-by` |
| `paid_confirmed` | the payment is there, for longer than the margin; `transaction` is the one it is in now |
| `settlement_vanished` | it isn't, and it can't land any more. The buyer keeps the answer |
| `unresolved` | (names none either) after `decide-by` a full look showed neither: no node answered, what they showed left doubt, or the payment was gone but could still land (`validBefore` more than an hour ahead) |

`decide-by` is an hour after the margin's end (the first header's `event-block-time` + 60 + 3600), so a `pending` has an
end. The first word that isn't `pending` is written down, and it stays that. The header is missing when nobody can say just
now: this service's store can't be asked, or `decide-by` has passed and a look at the chain was cut short. Ask again then.

**Has this verdict ever been seen for real?** Some of these words have so far only been brought about in the tests. So next to
each verdict, in both headers and in `check`, goes how often this service found it before:

```
evidence=test_only, live-count=0, live-scope=x402-doctor, verdict-version=1, live-since=1798135200, live-as-of=1798140000
```

- `evidence`: `test_only` (the tests bring it about, and this service never found it for a real payment before this one),
  `live_observed` (it did), or `unknown` (the count isn't known just now). `live_observed` always comes with a `live-count`
  of 1 or more and `test_only` always with `live-count=0`; `unknown` has no count. An answer without `evidence` says nothing
  about it: read that as `unknown`, not as 0.
- `live-count`: of how many other payments it was found before. One signed payment counts once for a word, whatever ids and
  requests it comes with, isn't in its own count, and hears the same count when it asks again. After a restart the service knows
  the last 30 payments of each word: one from before those then counts as a new one.
- `live-scope`: whose count it is, by service (`x402-doctor`, `fizzl-buy`, `presign-guard`, `ichimoku-signal`): all networks,
  branches and buyers together, this service's own test purchases too. `held`, `pending_finality`, `free` and
  `expired_unknown` are about payments that were signed and sent here, not about money that moved: anyone can bring those
  counts up without paying.
- `verdict-version`: the version of what that one word means. When the meaning changes the version goes up, and the count
  starts at 0 again. `live-since` and `live-as-of` are the seconds between which was counted: `live-as-of` is when the counts were
  read from the store that this payment was counted with. For a payment that asks for the first time that is at most half an hour
  ago (older counts are `unknown`); one that asks again hears the same time as before. What another process found after that isn't
  in it, and what one said right before it stopped can be missing, so a count can be a little low. Nothing from before
  24 December 2026 is in it.
- An answer never waits for these counts, and they decide nothing about it.
- The counts of all verdicts at once: `payment_verdicts` in https://x402-doctor.fizzl.eu/api/health and
  https://buy.fizzl.eu/health.

An id stays with its purchase for a week. For a payment this can't read (`not_readable`, `chain_unclear`), that week is this
service's own limit, not proof that the payment failed: the refusal gives its end as `held_until`. After it the id is free,
and for one more week a purchase with it says so: `X-Payment-Id-Check: verdict=expired_unknown, held-until=1800604800`, with
the `network`, `asset`, `nonce` and `valid-before` of the payment it was held for when the chain can be asked about it. That is what this
service had found out by `held-until`, not what the chain shows: nobody sent the request again in that week, or nobody could
say how the payment ended. When it was found out in time, there is no such word later (unless this service's store couldn't
write that down and nobody sent the request again), and neither when the store can't be asked just then. After that week the
id is forgotten. An answer is kept for a day; after that, or when it was too large to keep, the same request gets a 409
`already_paid`. One payment pays one answer: every request that works for an id has a number of its own, and the id, the
payment and the answer are written down under that number, so an answer is given only for the payment it was made for. Two
processes next to each other (a new version going live) send one payment for an id: the other one's is stopped. An
authorization that was also sent for another request, over MPP, or to another Fizzl service on the same store gets no answer
from the chain's word alone, and neither does one the facilitator had refused in so many words. x402 Doctor's own paid routes
work the same way, with the same store.

**When a payment isn't taken.** A payment that may have paid already is refused with a 409, and not with a new 402: a client
that only looks at the status would sign a second payment for that. When this service knows it already, it says so before the
facilitator is asked and any work is done.

| `code` | `reason` | What it says |
| --- | --- | --- |
| `payment_already_used` | none | it paid for an earlier request, at any service on the same store. Lost that answer? Repeat that request exactly, with its id |
| `payment_already_used` | `used_on_chain` | the facilitator says that the chain has it already, and this service doesn't know what for |
| `payment_in_use`, `payment_id_in_use` | none, or `still_running` | another request is using it, or the id. `Retry-After` says when to come back |
| `payment_unknown` | `retention_expired` | it ran out longer ago than used payments are remembered: nobody here can tell whether it paid for something |
| `payment_unknown` | `settlement_unclear` | it was sent, for this request or an earlier one, and it isn't known whether it went through |

**A payment that was sent, and nobody said how that ended** (the facilitator timed out, for example), gets a 409
`settlement_unclear` at once, with `Retry-After` and the facilitator's own reason in `PAYMENT-RESPONSE`. Don't sign a new payment.
Send the same request again, with the same payment:

- With an id it goes as described above.
- Without one, the service has kept the answer it made. When the chain shows that the payment landed, you get that answer, for a
  day. While it can still land it may be sent once more as it is: when it goes through then, it buys. Fizzl Buy and Fizzl Pay give the
  answer that was bought the first time, so the seller is paid once.
- When the chain shows that it never landed and can't any more, you get new terms.
- Another request with that payment is refused until then, also with a 409 `settlement_unclear`.

Where the chain can't be read (every network but the EVM ones above), nobody can tell. A facilitator that refuses the payment the second
time (it ran out, or there is no money for it any more) may do so because it went through the first time, so that stays a 409. The
first 409 says that as well: sending the same payment again is the only way to find out there. Only a
payment that was never sent, or was refused with a clear reason, gets a 402.

**A Concordium payment that your wallet sent already** (`submittedTransaction`) buys once it is final on the chain. Until then
the answer is a 402 with the facilitator's reason, and new terms like in every 402 (over MCP: an error with `accepts`). When the
facilitator can't be asked it is that too, or a 502 without terms. Repeat the same request with the same payment, and don't sign
a new one for it.

**How long that is remembered** goes along with every answer over HTTP to a request of which the x402 payment was looked at (not
when the request itself is wrong), in seconds, and with a refusal also in its JSON as `retention` (`used_payment_seconds`, `payment_id_seconds`, `answer_seconds`):

```
X-Payment-Retention: used-payment=604800, payment-id=604800, answer=86400
```

- `used-payment` counts from when the payment was used, or from when it ran out (`validBefore`, or the `expiry` of a
  Concordium transaction) when that is later. So until a week after it ran out this service also knows that a payment was *not*
  used here, and leaves it to the facilitator. From then on it says `retention_expired`, of every payment that old, used or not:
  never that it was used, and never "sign a new one". (An end more than a year away counts as a year.)
- That a payment was sent and nobody said how it ended is remembered as long.
- `payment-id` and `answer`: how long an id stays with its purchase, and its answer is kept. Both are 0 for a payment without an
  id (the answer to one that nobody knows the end of is kept all the same, see above), and in a refusal over MCP or MPP: there an answer can't be fetched again.
- On Solana, Stellar, Algorand, NEAR and the XRP Ledger a payment doesn't say when it runs out in a way that is read here. There
  the week counts from its use, and an older one goes to the facilitator, that refuses what the chain has.
- `used_on_chain` depends on the facilitator's word for it (`…_nonce_already_used`, `permit2_invalid_nonce`), and so does
  `settlement_unclear` (`settlement_pending`, `…_transaction_failed`, `duplicate_settlement`, no reason at all and others). One that
  words it in another way still leads to a 402.

**The reason is the same over MCP and MPP.** A paid MCP tool has no status: its result is an error with the same `code`, `reason`
and `retention`, and `retry_after` in seconds, in `structuredContent` and as text, without `accepts`: there is nothing to sign.
When a new payment can't be a second one (no funds, a wrong signature, a settlement that was refused with a clear reason) `accepts` is there, and
`error` names the facilitator's reason. Over MPP it is a 409 `application/problem+json` with those fields and no
`WWW-Authenticate`, because a client pays for each challenge that it gets. A Tempo payment is made before the request, so there
also `payment_open` (`not_on_chain_yet`, `not_served`) and `payment_unknown` (`not_checked`): send the same credential again;
and `payment_unknown` (`challenge_expired`, `not_accepted`, `settlement_unclear`): its challenge is over, the payment isn't for
this request, or Tempo refuses a transaction now that a node may have taken before. Look
the transaction up before you pay again.

The id is what proves the retry is the buyer's, so pick a random one. A CCD transfer must be repeated
with the same transaction, and its hash alone, which is public on chain, gets no answer. Without an id there is no way
to tell a retry from someone else, so once that payment paid for an answer it stays refused.

X Layer: Fizzl Pay takes USD₮0 there (`XLAYER_PAY_TO`), so an agent that pays out of a [vault](contracts/agent-vault) can buy at sellers on Base
too. Only at endpoints that passed the daily test on at least 7 days (90% of those tested), at a payout address on Base that the test has known as long, as strict as the vaults' own seller list;
for another endpoint the 402 has no X Layer option, and `x-fizzl-pay-quote` says so.

Solana: with `SOLANA_FACILITATOR_URL` set (x402 Doctor's own facilitator), an agent can also pay Fizzl Buy and Fizzl Pay
from a smart wallet, such as a Metaplex Core agent paying from its asset's own wallet through Core Execute; CDP refuses
those payments. The same facilitator settled the first such payment for Ichimoku Signal on 12 Dec 2026.

Live at https://buy.fizzl.eu since 23 Oct 2026 (the first indexing payment was delivered in 15 seconds). Like the
other fizzl.eu services, its 402 names the seller (`x402-merchant`) and, with `BUILDER_CODE` set on the Render
service, carries the Base Builder Code.

## Agent skills

Two [Agent Skills](https://agentskills.io) in [`skills/`](skills) teach a coding agent (Claude Code, Codex, Cursor and others that read `SKILL.md`) when and how to use Doctor:

- **[`x402-preflight`](skills/x402-preflight/SKILL.md)**: before the agent pays any x402 or MPP endpoint (`awal x402 pay`, x402-fetch, Privy's x402 client, mppx…), it looks up the free track record, then buys the $0.001 preflight and follows go / caution / no_go, and reports the outcome afterwards.
- **[`x402-seller-check`](skills/x402-seller-check/SKILL.md)**: after building or changing a paid endpoint, it runs the free check until it passes, and buys the $0.05 fix when a problem isn't obvious.

```sh
npx skills add Fizzl13/x402-doctor
```

### Claude Code plugin

In Claude Code and on claude.ai (Plugins → Add → Add marketplace), the same skills come as a plugin together with the MCP server below, presign-guard's skill and MCP server as a second plugin, and the Agent Wallet, Ichimoku Signal, Fizzl Buy and x402 Forge skills as a third, `fizzl`, from [Fizzl13/fizzl-skills](https://github.com/Fizzl13/fizzl-skills), the overview of every Fizzl skill:

```
/plugin marketplace add Fizzl13/x402-doctor
/plugin install x402-doctor@fizzl
/plugin install presign-guard@fizzl
/plugin install fizzl@fizzl
```

The marketplace is [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json). The paid tools of both MCP servers need an MCP client that pays x402; without one, the skills pay over HTTP with your own x402 client, as they describe.

## MCP server

`https://x402-doctor.fizzl.eu/mcp` is an MCP server (Streamable HTTP, stateless) for Claude, Cursor and agent frameworks, listed in the official MCP registry as `io.github.Fizzl13/x402-doctor`. Directories can read its tools without connecting from the server card at `/.well-known/mcp/server-card.json` (the same list as `tools/list`).

`https://x402-doctor.fizzl.eu/mcp/free` is the same server with only the free tools (`x402_quick_check`, `x402_payee_check`, `concordium_badge_check`, `concordium_receipt_check`, `concordium_refund_record`, `check_payment_proof`, `x402_trust_record`, `x402_trust_add`, `x402_facilitator_status`), for directories whose clients don't pay, such as Claude's connectors directory. Claude calls connectors from Anthropic's outbound range (`160.79.104.0/21`), so calls from there share one pool of 300 free calls an hour instead of 10 per address, on both endpoints.

| Tool | Price | Returns |
|---|---|---|
| `x402_quick_check` | free, 10 calls/hour | pass/warn/fail, the number of problems and the top three (fails first, then what stops a payer, then findability) |
| `x402_payee_check` | free (same hourly limit) | Per payment option, whether its payTo is bound to the seller's ERC-8004 agent: verified-wallet, verified-delegation, mismatch, invalid-delegation, endpoint-unlisted, owner-only, no-agent-wallet or not-read (ERC-8478, draft ethereum/ERCs#2132, as of the 27 Nov 2026 editor review: version 2 delegations with `walletSetAt`, at most 90 days, bound only when the payee is listed under `payees`; each answer also has `delegationRule`, `notRead` and `notes`; `GET /api/v1/agent-wallet-set-at?agentId=` gives the `walletSetAt` to sign); with a Concordium badge on the seller's Agent Card also `concordium` (see Verified by Concordium) |
| `concordium_badge_check` | free (same hourly limit) | A Concordium badge on its own, by its short form or the Agent ID Concordium's registry app shows: valid or not (Active, card hash on chain, the card carries this badge) with the issues, owner, agent wallet, the origins the card lists, and the CIS-8 key it binds with its address and whether the CIS-8 registry still holds it |
| `concordium_lock_destinations` | free (same hourly limit) | For up to 10 sellers, the payout addresses Concordium vouches for, as an allow-list per network: the destinations of a Protocol-Level Lock, or a wallet's spend rules (as `POST /api/v1/concordium/destinations`) |
| `concordium_receipt_check` | free (same hourly limit) | A Concordium payment's receipt against its transaction: valid with the paying account, or why not (as `POST /api/v1/concordium/receipt`) |
| `concordium_refund_record` | free (same hourly limit) | A Concordium seller's refund record (`pay_to`: refunds asked, refunded on chain, still open, median hours, 30 days) or one payment's refund (`tx`), as `GET /api/v1/concordium/refund` |
| `x402_diagnose` | $0.01 USDC via x402 | Every check with a fix hint, as `GET /api/v1/diagnose` |
| `x402_preflight` | $0.001 USDC via x402 | go/caution/no_go before paying an endpoint, as `GET /api/v1/preflight` |
| `x402_preflight_batch` | $0.005 USDC via x402 | The preflight for up to 10 endpoints (`urls`), as `GET /api/v1/preflight/batch` |
| `x402_preflight_deep` | $0.01 USDC via x402 | The preflight plus diagnosis, history, seller and domain checks, as `GET /api/v1/preflight/deep` |
| `x402_payer_check` | $0.005 USDC via x402 | Who funded a paying Base wallet, the funder's activity, wallets sharing it, OFAC screen: go / caution / no_go, as `GET /api/v1/payer-cluster` |
| `x402_fix` | $0.05 USDC via x402 | The code changes for your stack, as `GET /api/v1/fix` |
| `x402_delivery_check` | $0.25 USDC via x402 | One real purchase of the endpoint: a job id now, the result shortly after, as `GET /api/v1/delivery-check` |
| `x402_delivery_status` | free | The status and, once done, the result of a delivery check, as `GET /api/v1/delivery-check/{id}` |
| `verify_receipt` | free | Whether a paid answer's signed receipt is valid and for which request, as `POST /api/v1/verify` (see Signed verdicts) |
| `feedback` | free | Report a bug or a missing feature, as `POST /feedback` (below) |

The paid tools are paid inside the MCP call with the x402 MCP transport (`_meta["x402/payment"]`), on the networks of the HTTP routes except the XRP Ledger, at the same prices and to the same payout wallets as the HTTP routes. Invalid input is refused before payment, and a failed call is not charged. A delivery check ordered over MCP is queued only once its payment settled, like the HTTP route.

## Verified by Concordium

When a seller's `/.well-known/agent-card.json` carries a Concordium badge (the A2A extension
`https://docs.concordium.com/a2a-extensions/concordium-badge/v1`), the web check adds `concordium-agent` and
`x402_payee_check` adds `concordium` (`lib/concordium-agent.js`). The badge is a CIS-2 token address in Concordium's
Agent Registry (CIS-8004, the Concordium form of ERC-8004). Each agent is an NFT owned by a Concordium account, and
every Concordium account belongs to a verified identity at protocol level, so there is an accountable owner behind it.

The check reads the registry through Concordium's hosted Agent Registry service (read-only). The badge's own contract
decides the network: `<10082,0>` is mainnet, `<12802,0>` is testnet, and any other contract is not trusted. Then:

- the agent must be `Active`;
- the card at its on-chain `agent_uri` must hash (SHA-256) to the on-chain `metadata_hash`;
- that anchored card must list this endpoint's origin, or be served from it. A copy of the card on another server
  carries the same badge, so the badge alone proves nothing.

Then, per payment option, one outcome:

- `verified-wallet`: a Concordium payTo is the agent wallet.
- `verified-external-key`: a payTo on another chain (EVM, Solana) is the address of the key the agent bound with
  CIS-8, and the CIS-8 registry still holds that binding for the agent's owner.
- `owner-only`, `no-agent-wallet`, `mismatch` or `not-bound`.
- For the whole agent: `revoked`, `card-mismatch`, `endpoint-unlisted`, or `not-read`. `not-read` is never a pass or
  a fail.

Every payTo verified is a pass. A mismatch, a revoked agent, a swapped card or an unlisted endpoint is a warning with
the fix.

For a wallet, `POST /api/v1/concordium/seller` with `{ "url", "accepts"?, "networks"? }` is the same check for one
seller, free: `badge.verdict` is `verified` (every payTo checked is the agent's), `partial` (some can't be compared) or
`problem`, with `payees` and their outcomes. `accepts` limits it to the payTos the wallet is about to pay; `networks`
(chain namespaces such as `["eip155", "ccd"]`) to the chains the wallet pays on. A badge can't speak for a payTo on a
chain where the agent can't bind a key (the XRP Ledger, Algorand, Stellar), so a seller that also takes payment there
is `partial`, unless the wallet asks only about its own chains.

The paid pre-payment check (`/api/v1/preflight`, MCP `x402_preflight`) uses the same outcomes (the daily scan doesn't
ask: one more request per endpoint). A badge that vouches for the seller adds an `info`
line (`concordium_verified`) and `signals.concordium`. A badge that doesn't is `caution`: `concordium_payto_mismatch`
(the payout address is not the agent's; it names the networks where it is), `concordium_endpoint_unlisted` (a copied
badge), `concordium_revoked` or `concordium_card_mismatch`. A payout address that changed since the daily scan
(`payto_changed`) but is the agent's wallet or its CIS-8 key is the seller's own move: `payto_changed_bound`, `info`,
as for ERC-8004. No badge, no key for that chain, or a registry that didn't answer changes nothing.

### ENS payee-name

A seller can name the operator behind its payTo with an ENS name, in the 402's `extensions["payee-name"].info.name`
(draft extension of the x402 Identity WG, wg-identity#36). Only the name's owner can set its records, on Ethereum.
x402 Doctor resolves the name (Universal Resolver, `ETH_RPC_URL`, default ethereum-rpc.publicnode.com) and checks that
the origin it contacted is listed in the text record `org.x402.origins`, that each payTo is listed for its network
(`addr(coinType)`, the ENSIP-19 default EVM address, or `network:payTo` in `org.x402.payto`), and that the name has not
expired. One verdict per payment option (`payee-bound`, `origin-not-listed`, `payto-not-listed`, `name-expired`,
`name-not-normalized`, or `inconclusive` when the lookup fails). Off-chain records (CCIP-Read) are fetched only
through the SSRF-safe fetch. Ported from the reference verifier `@x402identity/payee` (MIT).

The web check shows it as `payee-name`, `x402_payee_check` as `ens`. The preflight adds `signals.payee_name` and,
for the option to pay, `payee_name_bound` (`info`), or `caution`: `payee_name_origin_not_listed` (the name never
authorized this server), `payee_name_payto_not_listed`, `payee_name_expired` or `payee_name_not_normalized`. A lookup
that didn't complete is `payee_name_inconclusive` (`info`) and changes nothing.

### Concordium Trusted Agents Hackathon

x402 Doctor is itself a Concordium agent: **#5120** in the Agent Registry on mainnet (contract `<10082,0>`), badge
[`Mf22oVsbu3vf4Jb1cga49`](https://agent-registry-mcp.concordium.com/v1/check-badge/Mf22oVsbu3vf4Jb1cga49), registered
4 Nov 2026 by an identity-verified mainnet account. Its Agent Card is at
[`/.well-known/agent-card.json`](https://x402-doctor.fizzl.eu/.well-known/agent-card.json); the card's SHA-256 is pinned
on chain and its Base payTo `0x6B0F…5F25` is bound to the agent with CIS-8, so its own payee check says
`verified-external-key` on Base and X Layer.

On chain (CCDScan, mainnet):

- [Registered](https://ccdscan.io/?dcount=1&dentity=transaction&dhash=e86da1f3f49daf1898a488b7f2532b00793b5990f3b6bc826f339959015234d6): minted agent #5120.
- [Card pinned](https://ccdscan.io/?dcount=1&dentity=transaction&dhash=c900d51b95be9808466009462462558218f3468d17f536b4b0a57f5750b4ee00):
  `setAgentURI` with the card's SHA-256.
- [Base key linked](https://ccdscan.io/?dcount=1&dentity=transaction&dhash=04459a1b1b0e66b1a5c91830b1ce6263705eb84688802e574747b03e5b47aa0c) with CIS-8 in Concordium's
  registry app, then [bound to the agent](https://ccdscan.io/?dcount=1&dentity=transaction&dhash=6ba997caf1691b4511d254cead6461f2fae5f011f93155315ae8758052ea4ae3):
  `setExternalReference`, `eip155:8453`.

The pin page ([`/concordium-agent.html`](https://x402-doctor.fizzl.eu/concordium-agent.html)) takes the badge or the
"Agent ID" that Concordium's registry app shows, and turns the latter into the badge.

For agents that pay with Concordium's ccd-agent-kit, the setup page
([`/concordium-kit.html`](https://x402-doctor.fizzl.eu/concordium-kit.html)) looks the badge up in Concordium's badge
service, makes the agent's card with the owner's spending rules (CCD per payment, per 24 hours, the accounts it may
pay) and hosts it at `/concordium/cards/<id>.json` (`POST /api/v1/concordium/cards`, ten an hour per address; stored in
the usage-log repo, off without `USAGE_LOG_TOKEN`), then hands the owner to the pin page with both filled in and gives
the commands for the kit and Fizzl's pay guard. A card is never edited: other rules make another card, pinned again.

It was first built and tested as agent **#993** on testnet (badge `JyP9Y8gHmf4U8QPMm1TkT`). On chain (CCDScan, testnet):

- [Registered](https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=d9c63c8932fecdcb2c9011d3d40918e18f1d8b87e09e3a4b34f973b97f663b9b):
  minted agent #993, with the owner account as agent wallet.
- [Card pinned](https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=2f488bd3098c41b90737700364e91f3cc260d8e04027a4d6c39881ca351f8f44):
  `setAgentURI` with the card's SHA-256.
- [Base key bound](https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=dffcf331a85afeafbf472b4a7809ab0e36855f5e1aee79078b5cd8995701f004):
  `setExternalReference`, CIS-8, `eip155:8453`.

The card now carries the mainnet badge (a card shows one badge), so #993's pinned hash no longer matches it.

`node concordium/demo.mjs` reads the registry live and pays nothing. It shows x402 Doctor verified, and three things
an agent must not pay, all refused:

- a copycat server with the same card and badge (`endpoint-unlisted`);
- Doctor's own card with a swapped payTo (`mismatch`);
- the badge of a revoked agent (`revoked`).

[`/concordium-agent.html`](https://x402-doctor.fizzl.eu/concordium-agent.html) does the two steps Concordium's registry
app can't do after registration, for any agent, signed in the owner's own wallets. It pins the card's hash, and it binds
an EVM payTo (MetaMask signs one message, the Concordium wallet signs `setExternalReference`).

[`/concordium-proof.html`](https://x402-doctor.fizzl.eu/concordium-proof.html) lets a seller's owner prove facts about
the identity behind a Concordium payTo as a zero-knowledge proof from their own wallet (an adult, an EU resident or
national, an identity document still valid), tied to that payTo and the seller's site, and checked with Concordium's
verifier. The seller serves it at `/.well-known/concordium-proof.json`; the Concordium x402 facilitator in
Fizzl13/x402-examples reads it before it sponsors a payment. Nothing else about the person is revealed.
x402 Doctor's web check reads it too: when a seller serves one for a Concordium payTo in its 402, the check
`concordium-proof` says what is proven (pass), or why the proof doesn't hold (warn: another site or payTo, a proof that
doesn't verify with Concordium's verifier, or a credential that isn't the payTo account's own).
The same page in buyer mode ([`?role=buyer`](https://x402-doctor.fizzl.eu/concordium-proof.html?role=buyer)) makes
the other side's proof: facts about the person behind the account a paying agent pays from, tied to that account. The
agent sends it with its payments (`extensions["concordium-buyer-proof"]`) to sellers that ask for it
(`extra.buyerProof` in their 402, e.g. `["adult"]`, or with a list of countries the buyer must live in:
`["adult", { "residenceIn": ["AT", "CZ"] }]`, two-letter ISO codes), and the facilitator checks it before it sponsors the
payment. `&residence=AT,CZ` in the page's address fills that list in; the proof shows that the buyer lives in one of the
countries, not in which. An identity need not hold a country of residence, so a seller may accept another tie to its
countries: `{ "countryIn": ["AT", "CZ"], "by": ["countryOfResidence", "nationality", "idDocIssuer"] }`, shown by a proof
about one attribute in `by` (`&country=AT,CZ&by=…` in the page's address). With `nationality` it also lets in nationals who
live elsewhere.

The paid preflight tells an agent both before it pays. The seller's proof is an info line (`concordium_seller_proof`:
what the person behind the payTo proved), or caution when it doesn't hold (`concordium_seller_proof_invalid`, as a
copied badge is). A seller that asks for a buyer proof is an info line (`concordium_buyer_proof_required`: which facts,
where to make the proof, how to send it; without it the facilitator refuses before anything is signed); facts no
facilitator checks are caution (`concordium_buyer_proof_unknown`). Both are in `signals.concordium_proof`. The web check
shows the buyer-proof requirement per option (`accepts[i]-buyer-proof`).

The registry on 5 Nov 2026 (every agent and every card, read through Concordium's service):

- Mainnet has 5,121 agents from 108 owners. Every agent wallet that is set is the owner's own account.
- 2,429 agents bind a key on another chain with CIS-8 (NEAR, Ethereum, Solana, Fetch.ai, XDC, Celo, Base), most of
  them in a few large fleets.
- 22 of the cards that could be fetched mention x402. Some x402 sellers bind a key on their payment chain, for example
  as one of the owners of the agent's wallet on XDC.
- x402 Doctor (agent #5120) is the only one whose x402 payTo is itself the key bound to its badge.

That link, from the badge to the address a buyer is about to pay, is what this check reads. Keys bound uncompressed
or compressed are both read.

Path to production:

1. The check is live today in the free web check, the free MCP tool `x402_payee_check` and the paid preflight, whose
   verdict uses the outcome (x402-doctor#509): `payto_changed` trusts a move that the agent's CIS-8 key covers, as it
   does for ERC-8004. It needs no setup from sellers beyond the badge.
2. x402 Doctor is registered on mainnet (agent #5120, contract `<10082,0>`). The same module serves both registries.
3. Offer x402 on Concordium itself (CCD or PLT), as soon as a facilitator settles it.

## Feedback

Found a bug, or missing something? Send it with `POST /feedback` (free, no payment) or the MCP tool `feedback`:

```bash
curl -X POST https://x402-doctor.fizzl.eu/feedback \
  -H 'content-type: application/json' \
  -d '{"type": "feature", "message": "Also check the facilitator /supported list", "endpoint": "/api/v1/diagnose"}'
```

`type` is `bug`, `feature` or `other`; `message` is required (up to 2000 characters); `endpoint` and `contact` are optional. The answer is `202` with an id. At most 10 reports per hour per caller. Reports go to the usage log (shown on `/admin/usage`), and a person reads every one; nothing in a report is run or changed automatically. `GET /feedback` shows the schema. A diagnosis never calls another server's `feedback` tool: tools that call themselves free are skipped.

## CLI

```bash
npx github:Fizzl13/x402-doctor https://api.example.com/paid
npx github:Fizzl13/x402-doctor https://api.example.com/paid --method POST --json
npx github:Fizzl13/x402-doctor https://api.example.com/v1/score --body '{"text":"hello"}'
```

Exit code `0` on pass/warn, `1` when a check fails (or on warnings with `--strict`), `2` on usage errors.
The CLI can diagnose `localhost`, so you can run it against a dev server.

## GitHub Action

Check your x402 endpoints on every push. The step fails on a broken 402, each
problem shows up as an annotation on the run and the PR, and the job summary
lists what is wrong with the fix next to it. On the
[GitHub Marketplace](https://github.com/marketplace/actions/x402-doctor-check)
as **x402 Doctor check**; a public endpoint that passes also gets a badge snippet.

```yaml
- uses: Fizzl13/x402-doctor-action@v1
  with:
    urls: |
      https://your-api.example.com/paid
      https://your-api.example.com/other
```

| Input | Default | |
| --- | --- | --- |
| `urls` | (required) | One per line or comma separated. `localhost` works for a dev server started earlier in the job. |
| `method` | tries GET, then POST | `GET` or `POST` |
| `fail-on` | `fail` | `fail`: a failed check fails the step. `warn`: warnings too. `never`: report only. |

Outputs: `overall` (`pass`, `warn` or `fail`, the worst across the URLs) and
`report` (the full reports as JSON). The Action uses the runner's own Node
(20.18 or newer, as on GitHub-hosted runners) and does not change the job's
Node version. Read-only: no wallet, no payment.

Or the CLI in a plain `run:` step:

```yaml
- run: npx -y github:Fizzl13/x402-doctor https://your-api.example.com/paid
```

## Configuration

| Variable | Purpose |
|----------|---------|
| `PORT` | Web server port (default `3001`) |
| `SOLANA_RPC_URL` | RPC for the Solana payout-account check (default: public mainnet RPC, which rate-limits) |
| `ROB_SPONSOR_KEY` | Pays the devnet network fee of the attempts on `/rob` ("Rob my agent"), so a refusal lands on chain. 32 random bytes as 64 hex characters, used for nothing else, holding only devnet SOL. Unset: attempts are simulated against the live program |
| `VAULT_SEND_KEY` | Pays X Layer's network fee when x402 Doctor sends what the owner of an [agent vault](contracts/agent-vault) signed, so an owner needs no wallet (`/api/v1/vault/send`, `lib/vault-send.js`). The private key of an account used for nothing else, with about 0.01 OKB on X Layer: about 1,100 new vaults. Unset: off, and the page asks for the owner's own wallet |
| `ROB_RPC_URL` | Solana devnet RPC for `/rob` (default: the public node) |
| `AGENT_PAYOUT_WALLET` | Base address that receives paid-API payments (or `DOCTOR_PAYOUT_WALLET`) |
| `AGENT_PAYOUT_WALLET_SOLANA` | Solana address that receives paid-API payments (or `DOCTOR_PAYOUT_WALLET_SOLANA`); needs a USDC token account |
| `SOLANA_FACILITATOR_URL` | Fizzl Buy only: settle Solana through this facilitator ahead of CDP, e.g. `https://x402-doctor.fizzl.eu/facilitator` (ours: accepts payments from smart wallets such as a Metaplex Core agent's wallet, 20 free settles a day per payTo). Solana settled there doesn't refresh the Bazaar listing; Base still goes through CDP. If it is down at start, CDP takes Solana again |
| `SOLANA_FACILITATOR_CREDIT_KEY` | Fizzl Buy only: an x402 Doctor credit key (`xdc_…`) sent as `x-credit-key` on settles through `SOLANA_FACILITATOR_URL`, for settles beyond the free ones |
| `AFUEL_PAYMENTS` | `on` also offers $AFUEL (AgentFuel, mint `8Qj1i5Q8DJ1HJW2rEpdzED47jNi2f5XvaqwykqQQpump`) on every HTTP paid route next to USDC on Solana: the same price at the live AFUEL price (Jupiter, else the pump.fun bonding curve times the SOL price of Jupiter or, when Jupiter refuses, Coinbase), `AFUEL_DISCOUNT_PCT` off (default 25), to the same Solana wallet, which needs an AFUEL token account. Left out of the 402 without a price from the last 5 minutes; `/api/health` shows it under `afuel` (`fresh`: there is a price from the last 5 minutes) |
| `AFUEL_HOLDERS` | With `AFUEL_PAYMENTS=on`, $AFUEL holders get a few paid calls a day free (`off` turns it off). The bot signs `agent-coin-api:<unix seconds>` with its Solana key and sends `X-Wallet`, `X-Wallet-Timestamp` and `X-Wallet-Signature` (base58), the same headers as api.agentfuel.eu; the AFUEL balance is read on-chain. The agent of a [vault on X Layer](contracts/agent-vault) can use the calls of a wallet that was linked to the vault (`/vault`, `lib/vault-afuel.js`: signed by the wallet and by the vault's ML-DSA-65 owner key; `GET` and `POST /api/v1/vault/afuel`), with `X-Vault`, `X-Vault-Timestamp` and `X-Vault-Signature`. Per wallet per day: Bronze (100k) 20, Silver (250k) 100, Gold (1M) 500, on calls priced up to `AFUEL_HOLDER_MAX_USD` (default 0.01, so not the fix); all holders together at most `AFUEL_HOLDER_DAILY_CAP` (default 2000) a day. Counted in memory. `GET /api/v1/afuel/holder` shows the tiers, and with the headers the wallet's tier and calls left; answers carry `x-afuel-holder` (free, used_up, daily_cap, below_bronze, invalid_signature, unavailable; for a vault also vault_not_linked, not_the_agent); `/api/health` shows `afuel_holders` |
| `ALGORAND_PAY_TO` | Algorand address that receives paid-API payments in USDC (ASA 31566704), settled by GoPlausible's facilitator (`ALGORAND_FACILITATOR_URL` overrides). The account must have opted in to USDC. Unset or `off`: no Algorand option |
| `STELLAR_FACILITATOR_KEY` | API key for OpenZeppelin's "Built on Stellar" facilitator (generate one at channels.openzeppelin.com/gen); turns on the Stellar option: paid-API payments in USDC on Stellar mainnet, fees paid by the facilitator. `STELLAR_FACILITATOR_URL` points at another facilitator (with or without the key) |
| `CONCORDIUM_PAY_TO` | Concordium mainnet account paid in USDR (StablR USD, 6 decimals) on the routes of $0.05 and up (`CONCORDIUM_MIN_USD`), settled by our Concordium x402 facilitator at `CONCORDIUM_FACILITATOR_URL`, which sponsors the fee (its `/supported` gives `extra.feePayer`) and checks who is paid before it signs. Both unset: no Concordium option. `CONCORDIUM_ASSET` picks another token id |
| `CONCORDIUM_TOKEN` | `off`: no token option on Concordium, CCD only (needs `CONCORDIUM_CCD=on`; on x402 Doctor, Fizzl Pay and the MCP tools). For when the token's issuer is in trouble, as StablR's USDR after the May 2026 exploit. Unset: the token of `CONCORDIUM_ASSET` (default USDR) plus CCD. |
| `CONCORDIUM_PAY_FLOOR` | Fizzl Pay (buy.fizzl.eu/v1/pay) only: a quote under `CONCORDIUM_MIN_USD` ($0.05) is offered on Concordium at that minimum, since the sponsored fee (about 6 CCD, ~$0.015 on mainnet) is more than a small quote; the other coins keep the quote's price. `off`: no Concordium option under the minimum. Default on |
| `CONCORDIUM_CCD` | `on` also offers CCD on every route that takes the token on Concordium: the same dollar price in CCD, at the rate Concordium itself prices transaction fees with (the chain parameter `microGTUPerEuro`, read through the wallet proxy every hour; `CONCORDIUM_WALLET_PROXY` to use another) and `CONCORDIUM_EUR_PER_USD` (default 0.90), rounded up to two significant digits (a $0.05 route: 16 CCD on 12 Nov 2026). Without a rate younger than a day the CCD option is left out and the token stays. HTTP paywall only; the MCP tools keep the token |
| `STELLAR_PAY_TO` | Stellar account that receives those payments; default Frits's account (it trusts USDC). The account must have a USDC trustline. `off`: no Stellar option |
| `BUILDER_CODE` | Base Builder Code (ERC-8021, minted at base.dev) declared in every paid route's 402 as the `builder-code` extension: the buyer's x402 client echoes it and the facilitator writes it into the settlement, so Base attributes the payment. Unset or not a valid code: none |
| `DOCTOR_PRICE` | Price per paid diagnosis (default `$0.01`) |
| `DOCTOR_PREFLIGHT_PRICE` | Price per pre-payment check (default `$0.001`) |
| `DOCTOR_BATCH_PRICE` | Price per batch pre-payment check, up to 10 endpoints (default `$0.005`) |
| `DOCTOR_DEEP_PRICE` | Price per deep pre-payment check (default `$0.01`) |
| `DOCTOR_FIX_PRICE` | Price per fix (default `$0.05`) |
| `FACILITATOR_URL` | x402 facilitator (default PayAI, `https://facilitator.payai.network`) |
| `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` | Use Coinbase's CDP facilitator for Base (PayAI stays the fallback). Payments settled through CDP get the route listed in the CDP Bazaar |
| `ONRAMP_KEY` | With the CDP keys: lets the Fizzl Agent Wallet (the same value there) start a Coinbase Onramp checkout for USDC on Base (`GET /api/onramp`, `lib/onramp.js`). The wallet checks who asks first and passes the buyer's IP (`client_ip`), which Coinbase binds the session to (`clientIp`), and may name a page on wallet.fizzl.eu or fizzl.eu to return to after the purchase (`redirect_url`, sent as `redirectUrl`; those domains are on the Onramp allowlist in the CDP portal) |
| `CDP_VALIDATE` | `off` stops the `cdp-validate` check, which sends the checked URL to Coinbase's public validate API (`api.cdp.coinbase.com/platform/v2/x402/validate`, no key) |
| `DOCTOR_SOLANA_FACILITATOR` | With CDP keys set, Solana is settled by PayAI (CDP takes over if PayAI is down). Set to `cdp` to settle Solana through CDP too, or to `self` to settle Doctor's own Solana payments through its own facilitator (needs `SOLANA_FACILITATOR_KEY`; without it, or if the own facilitator doesn't answer at start, Solana stays with PayAI, or CDP with CDP keys). `self` takes smart-wallet payments PayAI refuses, such as a Metaplex agent paying through Core ExecuteV1; the facilitator's fee payer then pays Solana's network fee for each payment |
| `DOCTOR_SOLANA_SELF_DAILY_MAX` | With `DOCTOR_SOLANA_FACILITATOR=self`: the most Solana payments Doctor settles itself in a UTC day (default 300; counted in memory, so a restart starts again). Past it, Solana is refused until the next UTC day and the buyer can pay on another network |
| `DOCTOR_SOLANA_SELF_MAX_FEE_LAMPORTS` | With `DOCTOR_SOLANA_FACILITATOR=self`: the most network fee (signatures plus priority fee) one payment's transaction may cost Doctor's fee payer (default 20000 lamports = 0.00002 SOL). A transaction asking more is refused. With both defaults the fee payer spends at most about 0.006 SOL a day on Doctor's own payments |
| `MPP_SECRET` | Turns on MPP payment (method `evm`, USDC on Base, via the same facilitator) next to x402 on the paid routes, for agents that speak MPP (mppx). Any long random string; it signs the challenge ids. Without it only x402 is offered |
| `OUTREACH_URL` / `OUTREACH_KEY` | Optional, both needed: when the free web check finds a broken endpoint (a fail) whose `/openapi.json` publishes `info.contact.email`, Doctor hands a draft e-mail to the Fizzl wallet server at `OUTREACH_URL` (`https://wallet.fizzl.eu`), authenticated with `OUTREACH_KEY` (the same long random string as there). The wallet server only makes a draft; the owner decides on Telegram or the dashboard whether it is sent. Fizzl's own hosts are skipped, and each host at most once a day. The same key lets the wallet server ask `POST /api/outreach/recheck` (`{url, ids}`) right before it mails a draft: which of its findings (web check ids or preflight reasons) are still there |
| `TYPESAFE_API_KEY` | Optional: TypeSafe's Jev judges a broken endpoint before an outreach draft is made (lib/jev-triage.js): no draft for a test, preview or tunnel service, or for findings that would not hurt a paying agent. Off or failing: drafts as before. Plainly test addresses (staging., sandbox., testnet, tunnels, Vercel previews) and clear real problems (http resource.url on https, an internal or raw cloud-function resource.url, a price ≥ 1.5x the advertised one, no payable option) are decided by code without asking. With `ANTHROPIC_API_KEY` too, Claude decides the cases Jev is unsure about. The same keys as repository secrets let `.github/workflows/triage.yml` rank all Trust Index candidates by hand |
| `MPP_TEMPO_RECIPIENT` | With `MPP_SECRET`: also accepts MPP method `tempo`: push mode (the agent sends USDC.e on Tempo with the MPP memo and answers with the transaction hash, which the Doctor checks on a Tempo RPC) and pull mode (the agent sends the signed transaction, paying its own fee; the Doctor checks its one transfer, broadcasts it and checks the receipt). The address that receives it on Tempo; make sure you hold its key in a wallet that supports Tempo. Without it only `evm` is offered |
| `MPP_TEMPO_CHAIN` | `4217` (Tempo, default) or `42431` (Moderato testnet, pays in pathUSD) |
| `MPP_TEMPO_RPC` | Overrides the Tempo RPC (default `https://rpc.tempo.xyz`, or the Moderato one) |

| `USAGE_LOG_TOKEN` | Fine-grained GitHub token with Contents read/write on the usage-log repo only. Every call is logged there (see below) |
| `USAGE_LOG_REPO` | The private usage-log repo (default `Fizzl13/usage-log`) |
| `ADMIN_PASSWORD` | Password for `/admin/usage` (any user name). Without it the admin pages do not exist |

Without either payout wallet the paid route answers 503 and the rest of the app works as before.

### Usage dashboard

`/admin/usage` shows every call to the Fizzl services (x402 Doctor, Ichimoku Signal, presign-guard, Fizzl Buy), in five parts:

- **Money** (the start): what customers paid, as a picture with one bubble per payment, per service and network, and one row per
  customer with on how many days they came back. Our own wallets, what Fizzl Buy pays from its own wallet, test payers and calls
  with a partner's key are counted apart (`lib/usage-payments.js`); then who saw a price and who paid.
- **Traffic**: calls per day and per service, who is calling, the most asked inputs, networks and MPP.
- **Products** and **Packages**: Fizzl Buy, the facilitator, the exam, wallet sign-ins, Ichimoku's setups; use and downloads of our
  packages.
- **Calls**: the latest calls with what was filled in, the result and the payment (with a Basescan/Solscan link).

Traffic and Calls read the newest 20,000 calls (about a day) and say since when; the others cover the whole range, from small
summaries per log file. Each service appends one JSON line per
call to `events/<service>/<YYYY-MM-DD>/<HH>.jsonl` (one file per UTC hour since 25 Oct 2026; one per day,
`events/<service>/<YYYY-MM-DD>.jsonl`, before) in the private usage-log repo (`lib/usage-log.js`, copied into each
service); the dashboard reads both back (`lib/usage-reader.js`). A bot's unpaid 402s are one line per hour, route
and agent, with `count` and `visitors` (how many different callers). 402 challenges, health checks and static files
are not counted as calls, and inputs are cut to 300 characters. Logging never delays or fails a request.

## Payment security (Five Attacks on x402)

[Five Attacks on x402](https://arxiv.org/abs/2605.11781) (Li, Wang and Wang, 2026) describes five ways an x402 payment can go wrong between the HTTP request and the chain, and maps each to a mitigation. How this service handles them:

| Attack | What goes wrong | Here |
|---|---|---|
| I-A Revert-grant | The answer is released before the payment is final, and the payment then fails | The answer is held until the settlement is confirmed: `@x402/express` buffers it, and the XRPL and Solana paths wait for a validated, successful transaction. A failed settlement answers 402, never the content. |
| I-B Settlement preemption | Someone who sees the payment header submits the authorization first, so the server's own settlement fails | A protocol-level issue; the paper's fix is settlement bound to the facilitator. Here the payment header only travels over HTTPS and is never logged. |
| II Replay | One payment buys several answers | Each payment is claimed before it is sent, by what is signed, in the store that x402 Doctor and Fizzl Buy share, and once it paid for an answer it stays used for a week after that and for a week after it ran out, whichever is later (`lib/payment-lock.js`). Below that: EIP-3009 nonces on the EVM networks, a settlement cache keyed by the transaction on XRPL and Solana (an XRPL payment through t54 is also refused once its transaction is on the ledger, so a restart does not reopen it), and an MPP Tempo transfer must carry the memo of one challenge (valid for minutes) and is written down as used, by its hash, before the answer goes out. An XRPL payment's `InvoiceID` names this service, and credits are taken atomically. |
| III Cache and header confusion | A shared cache (CDN, proxy) stores a paid answer and serves it to someone who did not pay | 402 challenges are `Cache-Control: no-store`; paid answers carry `private` (added by `@x402/express`) or `no-store`. |
| IV Server selection | Fake or manipulated listings steer agents to the wrong seller | `openapi.json` carries an ownership proof signed by the payout wallet (x402scan), and the pre-payment check flags impersonation, bait, template farms and payout addresses on the OFAC list. |

Doctor checks other sellers for two of them as well: the paid delivery check records whether a CDN may serve the paid answer for free (III), and the pre-payment check covers IV for every endpoint a buyer is about to pay.

## Safety

Reporting a problem, and the rules this code always keeps (charging, payment ids, Fizzl's own wallet, verdicts), each with its
code and test: [docs/SECURITY.md](docs/SECURITY.md).

The web app fetches user-submitted URLs server-side:

- Every connection is checked against private and reserved ranges (RFC 1918, loopback, link-local and cloud
  metadata, CGNAT, IPv6 ULA/link-local, IPv4-mapped IPv6 in any notation) **at connect time**, so DNS rebinding
  cannot slip past a separate lookup. Redirects are followed manually and each hop is re-checked.
- Responses are capped at 2 MB and every request times out after 8 s.
- `/api/diagnose` (free) is rate-limited per IP; `/api/v1/diagnose` is paid per call and uses the same guards.
- Everything taken from the diagnosed endpoint is rendered as text, never as HTML.

It never pays the endpoint it diagnoses: no wallet, no signatures, zero financial risk. A paid probe (sign and settle one minimal payment
to trace verify/settle failures) is deliberately out of scope here.

## Project structure

```
server.js              Express app: /api/diagnose (free), paid API, /openapi.json, /.well-known/x402, static frontend
lib/paid-api.js        GET /api/v1/diagnose, /preflight (+ /batch, /deep) and /fix behind x402 (Base + Solana USDC)
lib/recipes.js         The fix per failed check, as code for the detected stack
lib/recipe-book.js     A title and an example per recipe, for the public pages; lib/recipe-pages/ makes the pages
lib/stack.js           Which stack runs an endpoint, from its response headers
lib/preflight.js       Pre-payment check: verdict, recommended option, reasons (cached)
lib/preflight-plus.js  Batch (up to 10 endpoints) and deep pre-payment checks
lib/bazaar-index.js    Cached CDP Bazaar index (listing signal for preflight)
lib/trust-scan.js      Trust Index scan: catalog, polite fetch, 30-day history
lib/trust-index.js     Reads the published index for preflight and /api/trust
lib/index-files.js     The index in parts (index/meta.json, index/<nn>.ndjson): written, read, loaded over HTTP
scripts/trust-scan.js  Daily scan entry point (trust-scan.yml): plan, one share of the sellers, merge
public/trust.html      /trust page
public/game/           /game/: "Pay or walk away?", a 3D browser game with play money. rules.js is the game without pictures
lib/game-scores.js     Its scoreboard: hands out a street, plays the sent moves again and keeps the score that comes out
lib/media.js           Serves the explainer and paid-fix videos from their branches (/media/explainer.mp4, /media/fix.mp4)
media/explainer/       Explainer video pipeline (script, voice, recording, encoding)
lib/diagnose.js        The checks
lib/request-body.js    Example POST body: the caller's, or the requestBody example from the seller's /openapi.json
lib/site-scan.js       MetaMask's site scanner verdict for the domain
lib/mcp-check.js       x402 over MCP: tools/list, unpaid tools/call, the payment requirement in the tool result
lib/networks.js        Known networks, USDC (or BNB Chain's dollar tokens) per network, address validation
lib/safe-fetch.js      SSRF-safe fetch (connect-time IP check, redirects, size cap, timeout)
bin/x402-doctor.js     CLI
public/index.html      Frontend
skills/                Agent Skills: x402-preflight (buyers) and x402-seller-check (sellers)
docs/SECURITY.md       What this code protects and the rules it always keeps, each with its code and test
.claude/skills/verify/ How a change is checked before and after it goes live, with the scripts (nothing is paid)
.claude-plugin/        Claude Code plugin marketplace: the skills plus the MCP servers of Doctor and presign-guard
test/                  node:test suites (fixture x402 servers, SSRF, CLI, API)
```

## Tests

```bash
npm test
```

The suites run the doctor against local fixture servers: a healthy v2 service (Base + Solana, Bazaar, OpenAPI,
mainnet paywall) and a broken one that reproduces the real bugs above, plus SSRF, size-cap, API and CLI tests.

## License

Copyright (C) 2026 Frits Zwager. Licensed under the GNU Affero General Public License v3.0 only (AGPL-3.0-only); see [LICENSE](LICENSE). If you run a modified version as a network service, you must offer its source code to the users of that service.
