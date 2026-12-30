# Agent vault: a wallet for AI agents on X Layer

An agent that pays by itself can be tricked, and its key can be stolen. This is a wallet that keeps the damage small, and whose rules only a
**post-quantum key** can change. X Layer checks that key itself: since 23 December 2026 it has a precompile for ML-DSA-65 (NIST FIPS 204).

**Status: written and tested, not deployed, not audited.** Use it with small amounts only, once it is there.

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

The agent pays any x402 seller that takes USD₮0 on X Layer, with an "exact" payment. The seller and the facilitator need nothing new:
the facilitator code of `@x402/evm` 2.34.0 takes these payments as they are. The agent does: it signs with `signPayment` from [`vault.mjs`](vault.mjs) and counts its
payments of the day itself (the standard client picks a random number, which the vault refuses). The vault answers the
token's question (EIP-1271) **at the moment the money moves**, so a seller that went off the list a minute ago is not paid.

## How the day limit works without bookkeeping

The token asks a read-only question, so the vault can't count. It uses the token's own memory: every payment has a number (EIP-3009's nonce)
that the token takes once. The vault only accepts today's numbers 0 … `perDay` − 1 (`nonce = UTC day × 2³² + number`). After those, nothing
more moves until midnight UTC. The most a stolen agent key can spend is `perPayment × perDay` a day, at sellers on the list.

## Try it

```sh
npm ci --ignore-scripts
npm test                      # the contracts in an EVM in memory
node scripts/on-x-layer.mjs   # the same on the real X Layer: real USD₮0, real ML-DSA-65 check, in one eth_call. Sends nothing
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

## The seller list, every day

1. The daily scan of x402 Doctor tests every x402 endpoint. [`lib/seller-list.js`](../../lib/seller-list.js) turns that into the list for X Layer, by the
   same rule as Solana's: on after seven good days, off after three failed days in a row, at once when it is sanctioned or blocked.
2. x402 Doctor signs the next version with an ML-DSA-65 key it uses for nothing else: `GET /api/v1/vault/list/next` gives the whole transaction. It only signs what it
   read and checked itself, on a scan of today or yesterday.
3. Anyone can send it. [`vault-list.yml`](../../.github/workflows/vault-list.yml) does, with an account that only pays the gas.
4. An agent gets the sellers and their proofs from `GET /api/v1/vault/list`. A wrong proof is refused by the chain.

On 30 December 2026, 14 of the 15 payout addresses found on X Layer pass.

## Deploying

By hand, with [`agent-vault-deploy.yml`](../../.github/workflows/agent-vault-deploy.yml) (`address`, `dry-run`, `deploy`). About 0.0002 OKB. The addresses go into
`deployments.json`. After that nobody can change the contracts, and the account that paid for them has no say.

## Files

| File | What |
|---|---|
| [`src/AgentVault.sol`](src/AgentVault.sol) | the wallet: the owner's actions and the check on every payment |
| [`src/AgentVaultFactory.sol`](src/AgentVaultFactory.sol) | makes one, with the owner's signature |
| [`src/SellerList.sol`](src/SellerList.sol) | the list of sellers, as one Merkle root |
| [`src/MLDSA65.sol`](src/MLDSA65.sol) | the call to X Layer's precompile |
| [`scripts/`](scripts) | the rehearsal on the real chain, deploying, publishing the list |
| [`vault.mjs`](vault.mjs) | keys, signatures, payments and proofs for a program or page |
| [`out/contracts.json`](out/contracts.json) | ABI and bytecode; `node build.mjs --check` rebuilds and compares |
| [`THREAT-MODEL.md`](THREAT-MODEL.md) | who can attack it, what stops them, and what is left |
