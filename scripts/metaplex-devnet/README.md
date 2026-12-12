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
