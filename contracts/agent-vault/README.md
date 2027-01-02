# Agent vault: a wallet for AI agents on X Layer

An agent that pays by itself can be tricked, and its key can be stolen. This is a wallet that keeps the damage small, and whose rules only a
**post-quantum key** can change. X Layer checks that key itself: since 23 December 2026 it has a precompile for ML-DSA-65 (NIST FIPS 204).
The owner's key and signatures are made with [X Layer's own post-quantum SDK](xlayer-pqc/README.md).

**Status: on X Layer mainnet since 30 December 2026, not audited.** Use it with small amounts only. The addresses are in
[deployments.json](deployments.json): the seller list [`0x66fb…BDB8`](https://www.oklink.com/x-layer/address/0x66fb228a33cd120b7B295A8CD3442362c58aBDB8),
the factory [`0x763F…00b3`](https://www.oklink.com/x-layer/address/0x763F0E7d91C65D29d0d4d41133CD696E5bCf00b3) and the code of every vault
[`0x02ee…2A46`](https://www.oklink.com/x-layer/address/0x02eeA0E066faC7F2b2082F07Ad115a7675852A46). `node scripts/check.mjs` compares every byte there with
what `src/` gives.

**Is a vault that somebody sends you one of these?** Its code can't tell you: who makes a contract with the same code without the factory can name your key as its owner and keep a way to its money. The factory's
`VaultCreated` event can. The page looks for it before it says anything about adding money; `isFromFactory` in [`wallet.mjs`](wallet.mjs) does the same for your own program.

| Who | Key | Can |
|---|---|---|
| Owner | ML-DSA-65, checked by X Layer | set the rules, take money out, replace the agent's key or their own |
| Agent | an ordinary key (secp256k1) on a server | pay over x402: at most so much a payment, so many payments a day, only sellers on the list |
| List | ML-DSA-65, x402 Doctor's | say which sellers on X Layer keep passing the daily x402 test |
| Anyone | none | send the transactions: the signatures decide, not the sender |

```
agent signs an x402 payment  ->  facilitator  ->  USD₮0: transferWithAuthorization  ->  "is this signature good?"  ->  the vault
                                                                                          this very transfer · amount · today's number · seller on the list of now
```

The agent pays x402 sellers that take USD₮0 on X Layer, with an "exact" payment. The seller needs nothing new. The seller's facilitator has to take
the signature of a contract (EIP-1271): the code of `@x402/evm` 2.34.0 does, and so does PayAI's facilitator. Not every facilitator does; see
[When a seller refuses a vault](#when-a-seller-refuses-a-vault). The agent does need something: it signs with `signPayment` from [`vault.mjs`](vault.mjs) and counts its
payments of the day itself (the standard client picks a random number, which the vault refuses): see [An agent that buys](#an-agent-that-buys). The vault answers the
token's question (EIP-1271) **at the moment the money moves**, so a seller that went off the list a minute ago is not paid.

## Make one without a wallet

On [x402-doctor.fizzl.eu/vault](https://x402-doctor.fizzl.eu/vault#make) you pick what your agent may spend, save your key, and press a button. You need no other wallet and no OKB: the page signs with your
ML-DSA-65 key, and x402 Doctor sends it to X Layer and pays the network fee, a fraction of a cent ([`lib/vault-send.js`](../../lib/vault-send.js)). The contracts allow that, because the sender
counts for nothing: the signature covers every word, so the server can send it or not, and can't change it. It sends new vaults, rules, withdrawals, a new owner and badges, a dozen a day for one visitor, and
nothing to an address on the US sanctions list. Without it, or when you rather do it yourself, your own wallet sends the same call.

The money comes from anywhere that sends USD₮0 over X Layer, an exchange for instance, straight to the vault's address. Your agent gets one file with its key and one program, [next](#an-agent-that-buys).

## Take your money out without x402 Doctor

[`public/vault-owner-tool.html`](../../public/vault-owner-tool.html) is one file for the owner to keep next to the key file ([save it here](https://x402-doctor.fizzl.eu/vault#without)). Opened in a browser on
a computer, from the disk, it stops the agent or takes the money out. It asks X Layer's public nodes, or one that you fill in, and nothing else, so it works when this website is gone. X Layer wants its network fee
in OKB from an ordinary account: the tool makes that account from the owner's key, one way, so it is the same one each time and there is nothing more to keep. Send it 0.001 OKB, and send back what is left at the end.
It takes out USD₮0, the older USDT, USDC and OKB, no other tokens. While the page is open, a payment whose fate isn't clear is not signed a second time: the same bytes are given to the nodes again. Closed the page too early? Then the tool asks you to look again when the
vault changed since it was shown, so the same money doesn't go twice by mistake. Not tried on X Layer mainnet yet; the tests run it against the contracts in memory.

## Rob one yourself

[`0x1676bbb923003334085b84828c0418ac72aa461f`](https://www.oklink.com/x-layer/address/0x1676bbb923003334085b84828c0418ac72aa461f) is a vault of mine on X Layer
mainnet with a little money in it, and **the key of its agent is public on purpose** (`demo` in [deployments.json](deployments.json)). Its rules: $0.002 a payment, five payments a
day, listed sellers only. On [x402-doctor.fizzl.eu/vault](https://x402-doctor.fizzl.eu/vault#rob) every try is a question to X Layer; with the key in hand you can also really send one. Anyone may use up
its payments, a cent a day, so a payment of this vault says nothing about how many people use the vaults. Its owner's key is not public.

## How the day limit works without bookkeeping

The token asks a read-only question, so the vault can't count. It uses the token's own memory: every payment has a number (EIP-3009's nonce)
that the token takes once. The vault only accepts today's numbers 0 … `perDay` − 1 (`nonce = UTC day × 2³² + number`). After those, nothing
more moves until midnight UTC. The most a stolen agent key can spend is `perPayment × perDay` a day, at sellers on the list.

That memory is also the vault's past. X Layer's nodes give events of 100 blocks at most, far too few to search a month. But the possible
payment numbers of each day are known, and the token says which are used; each thing the owner did raises the vault's own number by one. Nodes also
answer for old blocks. So [`history.mjs`](history.mjs) looks up in which block each of them happened, and asks for the events of that block alone: how
much the agent paid and to whom, and what the owner changed or took out. What was bought is not on the chain. The
[page](https://x402-doctor.fizzl.eu/vault) shows it for a vault that the factory made (another one can log things that never happened): the owner's
newest 20 steps, and at most 1,000 numbers a day and 5,000 in all. It says so when that is not everything. All of it comes from X Layer's node; my
server only gives the contracts' addresses and the names of the shops.

## Try it

```sh
npm ci --ignore-scripts
npm test                      # the contracts in an EVM in memory, and the scripts against made-up nodes
node scripts/on-x-layer.mjs   # the same on the real X Layer: real USD₮0, real ML-DSA-65 check, in one eth_call. Sends nothing
node scripts/check.mjs        # once deployed: is every byte on X Layer what src/ gives?
```

The second one, on 30 December 2026 (behind a proxy, put `NODE_USE_ENV_PROXY=1` in front):

```
ok  the seller list is published: done, 85779 gas
ok  a vault is made: done, 188928 gas
ok  the agent pays a listed seller $0.01: done, 100561 gas
ok  the same payment again: refused (TetherToken: auth invalid)
ok  a seller that is not on the list: refused (TetherToken: invalid signature)
ok  $0.06, above the limit per payment: refused (TetherToken: invalid signature)
…
```

## An agent that buys

One file, nothing to install (Node 20 or newer). `agent-key.json` is the file the page saved for the agent:

```sh
curl -O https://x402-doctor.fizzl.eu/vault-agent.mjs
node vault-agent.mjs agent-key.json                            # what is in the vault, what is left of today, which sellers it may pay
node vault-agent.mjs agent-key.json "https://…" --max 0.01     # buys: the answer on stdout, what was paid on stderr. --dry-run pays nothing
```

It is [`cli.mjs`](cli.mjs) and what it uses in one file (`npm run build`), and a module too: `import { vaultPayer, openAgentFile } from "./vault-agent.mjs"`. It pays a seller on Base through Fizzl Pay by itself;
`--direct-only` turns that off. It refuses the owner's key file, makes the file of `--out` before it pays and never overwrites one, and when the seller's answer is there but not yet whether the money moved, it gives the answer first and then waits for that.
It ends with 0 when it worked, 1 when nothing was paid, 2 when it was paid without a good answer and 3 when it is not known if it was paid. It says so before it sends the payment and before it reads the answer, and leaves
a seller that is not done after two minutes or 32 MB.

[`agent.mjs`](agent.mjs) is `fetch` for an agent with a vault. The key it holds can pay listed sellers inside the rules, and nothing else.

```js
import { vaultPayer } from "./agent.mjs";
const pay = vaultPayer({ vault: "0x…", key: process.env.VAULT_AGENT_KEY, code: "0x02eeA0E066faC7F2b2082F07Ad115a7675852A46" });
const { response, payment } = await pay("https://…", {}, { max: "0.01" });   // max: the most this call may cost, in dollars
```

Before anything is sent it reads the vault, takes the seller's proof from x402 Doctor, picks the next free number of the day and asks X Layer whether this very payment
would go through. If not, it throws `NotPaid` with a reason (`not_listed`, `too_much`, `used_up`, `empty` …). X Layer's node gets the signed payment
for that question, so "not paid" means that nothing went to the seller. Afterwards `payment.paid` is what the chain says: `true` this payment moved the money, `false` it didn't and can't any
more, `null` not known (yet). When the answer got lost, `pay.again(payment)` sends the same payment once more: the token takes it once. A seller that offers x402 payment ids, as Fizzl Pay
does, then gives the answer that got lost; another seller can say that it is already paid. One program at a time per agent key: two can pick the same number of the day, and then one of the two isn't paid.

```sh
VAULT_AGENT_KEY=0x… node scripts/pay.mjs <vault> <url> --max 0.01 --dry-run    # without --dry-run it pays
```

**Sellers on Base.** Most x402 sellers take only USDC on Base. With `{ max, through: FIZZL_PAY }` (`--fizzl-pay`) the vault pays [Fizzl Pay](https://buy.fizzl.eu/v1/pay), whose address is on the
seller list; Fizzl Pay pays the seller on Base and passes the answer on, for the price plus 2% (at least $0.002). It takes a payment from X Layer only for an endpoint that passed the
daily test on at least 7 days, at a payout address on Base that the test has known as long: as strict as the list. X Layer keeps the vault's limits and pays only Fizzl Pay; which seller comes after that is checked by Fizzl's server, not by the chain.

### When a seller refuses a vault

A vault is a contract, so its payment carries the signature of a contract. Some facilitators only take the signature of an ordinary account, and some sellers name X Layer in their 402 while their facilitator can't settle there. The seller then answers with a 402 again, for
instance `invalid_signature`, although X Layer itself would let the payment through. `payment.paid` is `null` then: nothing was paid, but the signed payment can still be sent until it runs out, five minutes at most.
`await pay.landed(payment)` asks again and says `false` once it can't move any more. **Wait for that before you buy another way**, or both can be paid (`scripts/pay.mjs` waits by itself). This
can't be seen beforehand: a 402 doesn't say what its facilitator takes, and the daily test reads that 402 without buying. If the seller takes USDC on Base too, `{ max, through: FIZZL_PAY, direct: false }`
(`--fizzl-pay --not-direct`) leaves its X Layer option alone and goes through Fizzl Pay. The vault then pays Fizzl Pay on X Layer, whose facilitator does take it. Your own headers don't go along on that way, so an API key stays with you, and a body is sent as JSON.

**Free checks for who holds AFUEL.** AFUEL is the token of AgentFuel, launched on Pump.fun. A wallet with at least 100,000 of it has some checks at x402 Doctor free each day. Its owner can link it to a vault on
[/vault](https://x402-doctor.fizzl.eu/vault#afuel); then `{ max, afuel: true }` (`--afuel`) lets the vault's agent use them, and pays only when they are used up. The link needs two signatures: the Solana wallet's, and the
vault owner's post-quantum one. So a stolen agent key can't link the vault to another wallet or take the free calls to another vault, and once the owner stops the agent it has none. Until then, whoever has the agent's key can use
up each day's free calls, no more. Either of the two ends the link; the vault's owner needs only the key file for that. AFUEL itself and the wallet that holds it are ordinary Solana (Ed25519).

**Agents from other chains.** The agent only signs. It needs no account, no OKB and no node on X Layer, so any agent that can hold a key can use a vault, whatever chain it lives on
otherwise. The money in the vault has to be USD₮0 on X Layer.

[`vault-pay.yml`](../../.github/workflows/vault-pay.yml) does this on GitHub: one purchase by hand, and those of [`purchases.json`](purchases.json) (`fizzl_pay`: not directly, but through Fizzl Pay) every day while `VAULT_PAY_DAILY` is on.

## A badge in an ordinary wallet

[`VaultBadge`](src/VaultBadge.sol) puts a token in an ordinary wallet, such as OKX Wallet, that names a vault. It can't be transferred (ERC-721 with ERC-5192, a "soulbound" token). It is on X Layer
since 2 January 2027, at [`0xA27B…b4dD`](https://www.oklink.com/x-layer/address/0xA27B97A348236ef919ce22E1855de9a92503b4dD): `badge` in [deployments.json](deployments.json), which the page and the server use.

Two keys sign for each other, and X Layer checks both in one transaction that anybody may send: the wallet signs a readable text (EIP-712, or EIP-1271 for a wallet that is a contract), and the vault's owner signs with ML-DSA-65. So nobody can put
a badge in a wallet that didn't ask for it, or name a vault that isn't theirs. Its number is the vault's address, so there is one for each vault.

On the page it can go together with a new vault: tick it, and the wallet signs first, as the vault's address is known before it is there. Then the vault is made and the
badge put in the wallet, in two transactions. A badge that fails leaves the vault as it is.

- `badgeOf(vault)` gives the wallet, the time, the hash of the owner key that signed, and whether that is still the vault's owner key. Any contract can ask it.
- The vault's owner moves it to another wallet that agrees (`claim`) or takes it back (`drop`). The wallet that has it can give it up (`giveUp`).
- The picture and the words come from the contract itself (`tokenURI`), so there is no server that can go away. When the vault gets a new owner key the picture says so, where a wallet asks for it again: there is no event for it, and some keep the old one.

What it is good for: it shows which post-quantum key signed together with an ordinary wallet, and since when. The wallet's own signature is ordinary (ECDSA). If such keys can be broken one day, a badge of that day proves little, and the record from before it still does.
What it doesn't say: that the wallet is post-quantum, or anything about the money or the rules of the vault. And it is public: everybody can see that this wallet and this vault belong together, also after the badge is gone.

## The seller list, every day

1. The daily scan of x402 Doctor tests every x402 endpoint. [`lib/seller-list.js`](../../lib/seller-list.js) turns that into the list for X Layer, by the
   same rule as Solana's: on after seven good days, off after three failed days in a row, off at the next scan when it is on the sanctions list.
2. x402 Doctor signs the next version with an ML-DSA-65 key it uses for nothing else: `GET /api/v1/vault/list/next` gives the whole transaction. It signs a file
   that adds up, on a scan of today or yesterday (an older one only to take a seller off). What is in it, the scan decides: whoever can write its `trust-data` branch chooses the sellers.
3. Anyone can send it. [`vault-list.yml`](../../.github/workflows/vault-list.yml) does, with an account that only pays the gas. It fails when the list on chain is
   older than yesterday, so that a list that stands still is noticed before vaults stop paying.
4. A seller whose key was stolen goes into [`seller-list-blocked.json`](../../lib/seller-list-blocked.json): that starts the same workflow, which waits for x402 Doctor
   to have it (some minutes) and takes the seller off, also when the last scan is old.
5. An agent gets the sellers and their proofs from `GET /api/v1/vault/list`. A wrong proof is refused by the chain.
6. The list stands on its own: any contract on X Layer can ask `listed(seller, maxAge, proof)`, with the same proofs.

On 30 December 2026, 14 of the 15 payout addresses found on X Layer pass. The seven good days before that day are those of the sellers' endpoints on any network:
X Layer by itself is only looked at from then on. A few sellers may take only USDC; a vault for USD₮0 can't pay those.

## Deploying

1. x402 Doctor gets `VAULT_LIST_SEED` (64 hex, random, used for nothing else). `GET /api/v1/vault/list/key` then gives the hash of the list's public key.
2. By hand, [`agent-vault-deploy.yml`](../../.github/workflows/agent-vault-deploy.yml): `address`, `dry-run`, `deploy`. Less than 0.0002 OKB. It works out the addresses itself, compares
   every byte on two nodes with what `src/` gives, and only then writes `deployments.json`.

3. The badge: by hand, [`vault-badge-deploy.yml`](../../.github/workflows/vault-badge-deploy.yml): `dry-run`, `deploy`. What it prints goes into `deployments.json` with a pull request.

After that nobody can change the contracts, and the account that paid for them has no say.

**Changing the list's key.** The contract holds the key, so a new `VAULT_LIST_SEED` alone stops the list. First `changeKey` on the list, signed with the old and the new
key (`listKeyDigest` and `signDigest` in [`vault.mjs`](vault.mjs)), then the new seed. If the old one leaked, a thief can do the same first: vaults should then name a new list.

## Files

| File | What |
|---|---|
| [`src/AgentVault.sol`](src/AgentVault.sol) | the wallet: the owner's actions and the check on every payment |
| [`src/AgentVaultFactory.sol`](src/AgentVaultFactory.sol) | makes one, with the owner's signature |
| [`src/SellerList.sol`](src/SellerList.sol) | the list of sellers, as one Merkle root |
| [`src/VaultBadge.sol`](src/VaultBadge.sol) | a badge in an ordinary wallet that names a vault |
| [`src/MLDSA65.sol`](src/MLDSA65.sol) | the call to X Layer's precompile |
| [`scripts/`](scripts) | the rehearsal on the real chain, deploying, comparing what is there, publishing the list |
| [`xlayer-pqc/`](xlayer-pqc) | X Layer's post-quantum SDK, unchanged: the ML-DSA-65 key, its signatures, and the question to the precompile |
| [`vault.mjs`](vault.mjs) | keys, signatures, payments and proofs for a program or page |
| [`agent.mjs`](agent.mjs) | `fetch` for an agent that pays out of a vault |
| [`owner-tool.mjs`](owner-tool.mjs), `owner-tool.html` | the owner's own page for when this website is gone, built into one file: `public/vault-owner-tool.html` |
| [`cli.mjs`](cli.mjs) | the same as a program: served as [`/vault-agent.mjs`](https://x402-doctor.fizzl.eu/vault-agent.mjs), one file |
| [`wallet.mjs`](wallet.mjs) | what the page [x402-doctor.fizzl.eu/vault](https://x402-doctor.fizzl.eu/vault) and an agent do with a vault: make one, read it, pay, change it. `npm run build` puts it in one file for the page, with a QR code ([`page.mjs`](page.mjs)) |
| [`history.mjs`](history.mjs) | what happened in a vault, looked up on X Layer itself |
| [`tests/page-server.mjs`](tests/page-server.mjs) | that page on your own machine, with X Layer replaced by an EVM in memory |
| [`out/contracts.json`](out/contracts.json) | ABI and bytecode; `node build.mjs --check` rebuilds and compares |
| [`THREAT-MODEL.md`](THREAT-MODEL.md) | who can attack it, what stops them, and what is left |
