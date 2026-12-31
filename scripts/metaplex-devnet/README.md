# Metaplex agent pays through Fizzl's facilitator (devnet)

A [Metaplex Core](https://developers.metaplex.com/core) agent keeps its money in its asset signer, a PDA that only
`ExecuteV1` can move. This script shows such an agent paying an x402 price through Fizzl's Solana facilitator
(`lib/solana-facilitator.js`). The facilitator code is the same one that runs on mainnet; only the network and RPC
differ.

The transaction: two ComputeBudget instructions, then Core `ExecuteV1` around one `transferChecked` from the agent
wallet to `payTo`. The agent's owner signs. The facilitator is the fee payer: it verifies (simulation, exactly one
matching transfer, fee payer isolated) and settles.

```sh
cd scripts/metaplex-devnet
npm install
node pay.mjs          # first run prints the fee payer address: send it ~0.1 devnet SOL, run again
node pay.mjs short    # 1 unit too little: refused
node pay.mjs thief    # another recipient: refused
```

- Devnet only: the script checks the genesis hash and stops on any other cluster.
- Keys are throwaway devnet keys in `.devnet/` (git-ignored), created on the first run and never printed.
- A 6-decimal test mint stands in for USDC.
- Core's Execute moves about 48,720 lamports from the owner to the asset account, so the owner needs a little SOL. The
  facilitator pays only the network fee.

First run, 12 Dec 2026: settled in
[`5FU6jtWt…vXzQ`](https://explorer.solana.com/tx/5FU6jtWtT6gmDAiGV7YXhpvsGDoqoCDwdxRgySi4hYAfaxpJ93rHx9YtDZoc8cngjzbLJSny9auvb4GnAkABvXzQ?cluster=devnet).
The facilitator reported the asset signer as the payer. `short` was refused as `invalid_exact_svm_smart_wallet_transfer_mismatch`.

## Week 2: a delegated executive pays, within the owner's limits

`delegate.mjs` lets someone other than the owner pay for the agent. Metaplex's agent tools
([`mpl-agent-tools`](https://github.com/metaplex-foundation/mpl-agent)) let an owner register the agent's identity
and hand an executive the right to run `ExecuteV1` for that one asset (`RegisterExecutiveV1`, `DelegateExecutionV1`).
The executive signs the payment; the owner signs nothing per payment.

That right has no amount, seller or day limit on chain: an executive can make the agent wallet do anything. So the
owner's limits sit in front of the executive's key, in `lib/executive-guard.js`. The executive signs only when the
guard allows the payment. On chain the owner keeps two backstops: the agent wallet holds only a small float, and
`RevokeExecutionV1` ends the delegation.

The limits in the script: 0.02 a payment, 0.10 a UTC day, two listed sellers, one token. A payment counts toward the
day limit as soon as the executive signs it, because a signed payment can land even when the facilitator's answer
is lost.

```sh
node delegate.mjs                # first run: owner, executive, identity, delegation; then one payment
node delegate.mjs over-limit     # 0.03: the guard refuses, nothing is signed
node delegate.mjs wrong-seller   # a seller not on the list: the guard refuses, nothing is signed
node delegate.mjs day-limit      # pays until the day total would pass 0.10: the guard refuses the next one
node delegate.mjs stranger       # a key without a delegation signs: Core refuses it (NoApprovals), so the facilitator does too
```

The delegate record goes first in the inner instruction's accounts: Core's AgentIdentity check reads it there and
strips it before the CPI, so the token program sees a plain `transferChecked` and the facilitator's checks are the
same as in week 1. Keys are throwaway devnet keys in `.devnet-exec/` (git-ignored), never printed.

First run, 12 Dec 2026:
- `ok` settled in [`HfaCDho6…b4RQ`](https://explorer.solana.com/tx/HfaCDho6UMqVRsZbZ819HDHYQMvy2ynpK1AFXNsh2GxapCd4FvydqZKmWoV3F7LSVjZQj5LVT1CgRwQZsjqb4RQ?cluster=devnet).
  The executive signed; the facilitator reported the asset signer as the payer.
- The delegation: [`y3Pm9L4h…YdbV`](https://explorer.solana.com/tx/y3Pm9L4hEz61jhjQHFSusq14FdaF93bMuaaNdV3NhfQ7oVEgP7diurU5j5GJrSB7bgPRUk7yJDrS5G6fkE8YdbV?cluster=devnet), signed by the owner once.
- `over-limit` and `wrong-seller` were refused by the guard. `stranger` was refused by the facilitator: the
  simulation failed with Core error 26, `NoApprovals`.
- `day-limit` paid until 0.10 for the day and refused the next payment. The agent wallet went from 0.20 to 0.10:
  five payments of 0.02.
- One of those payments came back from the facilitator as `settlement_pending` (the public devnet RPC answered 429)
  but had landed. That is why the guard counts a payment when it is signed, not when it settles.

## Step 3: the Doctor signs for the executive (off by default)

`lib/executive-signer.js` puts the executive behind two routes of x402 Doctor:

- `POST /api/v1/executive/sign` with `{ "requirements": <one entry of a 402's accepts> }` returns the signed x402
  payment (`payment`, and `paymentHeader` in base64) or a refusal with its reason.
- `GET /api/v1/executive/status` shows the policy, today's total and the last 50 signatures and refusals.

Both need `Authorization: Bearer <EXECUTIVE_API_TOKEN>` and answer 404 unless `EXECUTIVE_ROUTE=on`. The signer:

1. uses only a policy the owner signed: `EXECUTIVE_POLICY` (JSON with version, expires, network, agent asset, owner,
   mint, decimals, limits and sellers) and `EXECUTIVE_POLICY_SIG`, the owner's ed25519 signature over that exact text, as a wallet's
   `signMessage` makes it. A changed policy without a new signature keeps the signer off. After `expires` (at most a year ahead) it signs
   nothing; once a higher `version` has signed, an older policy is refused (the highest version is kept in Redis);
2. checks token, seller and amount, and reserves the amount in the UTC day total. In Redis (`CREDITS_REDIS_URL`) the
   reservation is atomic; on mainnet the signer stays off without Redis;
3. builds the transaction itself (ComputeBudget x2, Core `ExecuteV1` around one `transferChecked`), reads it back and
   checks every account and the amount against the policy;
4. only then signs with `EXECUTIVE_KEY`. The fee payer's signature stays empty for the seller's facilitator. A fee
   payer equal to the executive, the owner or the agent wallet is refused.

If building fails, nothing was signed and the amount goes back to the day. Once signed, it stays counted.

```sh
node delegate.mjs server   # the signer, given the owner-signed policy, signs; our facilitator settles; then 0.03 is refused
node delegate.mjs revoke   # the owner revokes: the executive's next payment fails in simulation (Core NoApprovals); then delegates again
```

Devnet runs, 12 Dec 2026:
- `server` settled [`2axRj9xy…gU5ft`](https://explorer.solana.com/tx/2axRj9xyenoCDxPcjzR7XMyB4JBULAdndLacBqkMWKrh3PfcxDrXphMTNdxJLwoAanH1L8rx5LdLqbyuf5qgU5ft?cluster=devnet).
  This transaction was built with `@solana/kit` in the Doctor, not with umi. The 0.03 request was refused as
  `over_payment_limit`.
- `revoke`: the revoke was [`3SL7WvgY…UPJg9`](https://explorer.solana.com/tx/3SL7WvgYmdmBbvXaYTHmaTrgorFKukGakGYXdHe7BKvHTsCRWfMS82t2yL3FTmyRfhuwTnBnaok9wfb1dR2UPJg9?cluster=devnet).
  The executive's next payment then failed in the facilitator's simulation with Core error 26. After the new
  delegation, `server` settled again.

Before mainnet: a security review, then the owner (Frits) creates the executive key, sets the env himself, and signs
the delegation and the policy in Phantom.

## Week 3: a public record of each purchase (Solana Attestation Service)

`node delegate.mjs attest` runs one whole purchase on devnet and leaves a record of it on chain:

1. A seller (a small x402 server inside the script) answers `402` with its price.
2. The Doctor's executive signer pays it within the owner's limits (as in step 3). The seller has our facilitator
   verify and settle the payment, then delivers its answer.
3. The buyer checks the delivery: a `200` with a JSON answer. The sha256 of that answer goes into the record.
4. The payment is read back from the chain (`getTransaction`): a `transferChecked` from the agent wallet to the
   seller's token account, of exactly this mint and amount. If it is not there, nothing is attested.
5. `sas.mjs` writes a [Solana Attestation Service](https://github.com/solana-foundation/solana-attestation-service)
   attestation (program `22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG`, `sas-lib` 1.0.10). The issuer is a Fizzl
   credential with one schema, `x402-purchase` v1: `payment_tx`, `network`, `agent_wallet`, `seller`, `mint`,
   `amount`, `resource`, `delivered`, `http_status`, `response_sha256`, `checked_at`. Its nonce is
   sha256(payment tx), so anyone who has the payment can find the attestation (`deriveAttestationPda`), and a payment
   can be attested only once.
6. The script reads the attestation back and checks that it matches the purchase.

Devnet run, 13 Dec 2026:
- payment [`RSTkeZ7Y…SGnr`](https://explorer.solana.com/tx/RSTkeZ7YRdnzMDZtn7nHnubUAbPjYCBQQpCCjGpz9oy6M553RLVrubqwhWdkLVQ4aXio72i1NYEfMWv5YG9SGnr?cluster=devnet)
  (0.02 test USDC from the agent wallet, signed by the executive);
- attestation [`BwAcra9C…WPk89`](https://explorer.solana.com/address/BwAcra9CokMQ2VKYMCDUCg1ExR9E9d3JojgxRdwWPk89?cluster=devnet)
  (tx `4TdJcDvd…wFAX`): delivered `true`, status `200`, answer sha256 `6d28d0b4…3d01`;
- credential `3WWnxsdx…4BVqv`, schema `ANiWEHSC…AEfQ` (created in the same run).

On mainnet the issuer is Fizzl's own key, and Fizzl Buy attests its purchases after its delivery check (x402-doctor#750,
off until `SAS_ATTEST=on`).

### Mainnet issuer: one-time setup (the key's owner runs it)

`sas-setup.mjs` creates the "Fizzl" credential and its `x402-purchase` v1 schema on mainnet. It runs on the owner's
own machine with a keypair file; the key is never printed or sent anywhere.

```sh
npm ci
solana-keygen new -o ~/fizzl-sas-issuer.json        # or any keypair file (a JSON array of 64 bytes)
node sas-setup.mjs ~/fizzl-sas-issuer.json          # check only: address, balance, the two addresses; sends nothing
# send 0.02 SOL to the issuer address it prints
node sas-setup.mjs ~/fizzl-sas-issuer.json --create # two transactions, ~0.01 SOL of rent; a second run creates nothing
```

It prints the env lines for Render: `SAS_CLUSTER`, `SAS_RPC_URL`, `SAS_CREDENTIAL`, `SAS_SCHEMA` for x402 Doctor (reads
the record at /reputation), and the same plus `SAS_ATTEST=on` and `SAS_ISSUER_KEY` (the file's contents, pasted by the
owner) for Fizzl Buy. `SAS_RPC_URL` picks another cluster (devnet check, 13 Dec: it finds the devnet credential
`3WWnxsdx…` and schema `ANiWEHSC…` and creates nothing).

### Seller reputation from the attestations (13 Dec 2026)

`node delegate.mjs topup` mints 0.20 more of the test token to the agent wallet (the fee payer is the test mint's
authority). `ATTEST_SELLER_FAILS=1 node delegate.mjs attest` runs a purchase where the seller takes the payment and
answers 500: the attestation then says `delivered: false`. x402 Doctor reads all of them back from the chain
(`lib/sas-reputation.js`) and counts per seller: https://x402-doctor.fizzl.eu/reputation and `/api/v1/reputation`.
Devnet on 13 Dec: 3 attestations for seller HZ2GPwd3…, 2 delivered (BwAcra9C…, 6Ez3R4Ux…), 1 not (GgMrezoJ…, HTTP 500).

### On-chain limits: the program is the executive (13 Dec 2026)

`node limits.mjs` uses `programs/fizzl-limits`: the owner delegates execution to the program's PDA instead of a key,
writes the policy on chain, and every payment goes through the program, which refuses anything outside it. Devnet run:
one payment inside the limits, then 0.03 (error 1, now 0x4c11), a seller not on the list (3), a stranger's key (5), two more
payments, and the day limit (2). `node limits.mjs close`: the owner closes the policy, every payment after it fails.
See `programs/fizzl-limits/README.md`.
`node limits.mjs live`: policy v3, a live seller list. An updater key publishes the list (`SELLER_LIST=<file>` takes the
real one of `scripts/seller-list.js`); a seller that drops off is refused with its old proof while the others are still
paid, and is paid again once it is back. `node limits.mjs trust`: policy v4, where sellers with few good days share a small
amount a day (`SEND_REFUSED=1` puts the refused payments on the chain too). Any mode also runs on a local `solana-test-validator` with `SOLANA_LOCAL=1` and
`DEVNET_RPC_URL=http://127.0.0.1:8899`; `DEVNET_KEYS_DIR` moves the throwaway keys, `LIMITS_PROGRAM` names the program.

`node limits.mjs x402`: the same payment as an x402 payment that Fizzl's Solana facilitator verifies and settles (devnet,
program allowed via `extraPrograms` / `SOLANA_FACILITATOR_EXTRA_PROGRAMS`): 0.02 settled (`2VrA4a3s…`), 0.03 refused at
verify because the chain would refuse it.
`node limits.mjs t22`: Token-2022. The owner points the policy at a test mint with a 1% transfer fee: 0.02 to seller 1
(the seller gets 0.0198, the policy counts 0.02), 0.03 refused (0x4c11), the day filled with two more, then one base
unit more refused (0x4c12) and a payment to the other token's account refused (0x4c13). A mint with a transfer hook:
refused by Token-2022 (`MissingAccount`), nothing moves. Then the original policy is restored (0.02 / 0.10 a day; the
day's spending starts at 0 again).
`node multisig.mjs create | upgrade | show`: the mainnet plan for the upgrade key, rehearsed on devnet (13 Dec 2026).
`create` makes a Squads v4 multisig (2 of 3 throwaway member keys, 10-minute time lock, no config authority,
`Djp8EVLq…`) and moves the program's upgrade authority to its vault `5vFE1hmH…`. `upgrade` writes the local build to a
buffer, hands the buffer to the vault, and proposes the upgrade: two approvals, execute refused inside the time lock,
executed after it (`2vVgEQ1w…`). A run that stops half-way resumes its own proposal.
The Squads instructions are written by hand in `squads.mjs` (14 Dec 2026), so this folder no longer needs
`@sqds/multisig`, whose dependency tree brought four high-severity advisories (bigint-buffer); `npm audit` is back to
9 moderate, 0 high. `npm test` here runs `squads-check.mjs`: every encoder byte for byte against what the SDK built
for the same inputs (`squads-fixture.json`, written once by `squads-fixture.mjs` while the SDK was installed, including
the execute of the real devnet proposal #1).

## Post-quantum purchase records (x402-purchase v2)

`node sas-pq.mjs` binds a checked purchase to a post-quantum signature on the Solana Attestation Service. It takes the
newest x402-purchase v1 attestation on devnet, signs its v1 fields with ML-DSA-65 (FIPS 204), and writes the same
record under schema v2 with two more fields: `pq_key_id` (SHA-256 of the ML-DSA-65 public key) and `pq` (SHA-256 of
the record digest followed by the signature; the same binding as the daily Concordium anchor lines). The envelope
(signature and public key, 3.3 kB, too large to keep on chain cheaply) is published in `pq-attestations/`. Anyone can
check a record without trusting Ed25519: `node sas-pq.mjs --check` reads the v2 records back from devnet and verifies
each against its published envelope (lib/sas-pq.js `verifyPqRecord`). It trusts only the key ids in
`pq-attestations/trusted-keys.json` (anyone can make an ML-DSA key and sign a forged record with it), and a record must
sit at its payment's nonce, so a copy under another nonce fails. The reputation reader counts one purchase per payment:
a v2 record replaces its v1 record instead of counting twice; `pq_claimed` counts records that carry a binding, not
checked signatures.

First record (18 Dec 2026, devnet): schema v2 `XhRUfmKvBXLZS6MwfrB9s9f6tEunbwDJA8fYzsGxmry` (made from v1 with SAS
ChangeSchemaVersion), attestation `GGGnh9qGuqJQ3fu73TQbFw7kH1sFFbWqRm8eLcqngyY1`. The devnet ML-DSA-65 key is a
throwaway (`.devnet-exec/pq-seed.hex`, git-ignored); on mainnet a record would be signed by the buy server's own PQ key.

## Fizzl Buy reads the sellers' on-chain record before it pays

With `SAS_ATTEST_BASE=on` (and the attester on) each seller Fizzl Buy pays on Base gets an x402-purchase record,
delivered or not. The seller's PAYMENT-RESPONSE is only the seller's word, so the transaction is first read back from
Base: it must have succeeded and moved USDC out of the buy wallet (lib/buy/base-payment.js). At most one record per
seller, outcome and UTC day, and at most `SAS_ATTEST_BASE_DAILY_MAX` (default 20) a day.

With `BUY_ONCHAIN_RECORD=on` and `SAS_CLUSTER` named, Fizzl Buy reads those records (network `BUY_ONCHAIN_NETWORK`,
default eip155:8453; records of purchases agents paid on Solana don't count) before each pick and purchase
(lib/buy/onchain-record.js). A seller paid at least twice without delivery, more often than with, the last within 30
days, is held back: it is not paid and does not use up one of the three tries; the pick lists it under `held_back`
with the reason. A single failure is left to the six-hour strike. When the chain can't be read within 5 s, nothing is
held back, the pick says `onchain_record.read: false`, and the failed read is remembered for a minute.

`node onchain-record.mjs` shows it on devnet (18 Dec 2026), with two test sellers under the reserved `.test` domain:
`no-delivery.test` (paid twice, not delivered: attestations 4Eyh8N3opQ1dyJPgXccAkrm4tV5TxqFVuZEFs16reNBy and
CGyvdEyn9msnaU55zhXFqGuktCgnvjAkgAFDbEcLb8pn) and `delivers.test` (delivered: DcW7A7nm8piwHEZZ3aM3ssfQLFZhU4ziQvrriLX5TjYu).
The catalog ranks no-delivery.test first; read back from devnet, it is held back and delivers.test is the pick.
`--check` only reads.
