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
