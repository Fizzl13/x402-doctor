# fizzl-limits: threat model

What the program protects, who can attack it, and what stops them. Written for a reviewer before an audit. Devnet only
so far (program `HJXqJq92…RM1Q`); mainnet waits on an outside audit.

## What it protects

The tokens in a Metaplex Core agent's wallet (the asset signer's token accounts), once the owner has delegated
execution to the program's PDA `["executive"]`. The promise: **nobody can move them through that delegation except
inside the owner's policy**: at most `max_per_payment` per payment and `max_per_day` per UTC day, in one mint, to
one of up to four listed token accounts, and only when `agent_key` signs.

What it does not protect: the owner's own key (the owner can always act directly through Core), other delegations the
owner gave, tokens in other accounts, or what a seller delivers after being paid (that is the SAS record's job).

## Actors

| Actor | Can do | Cannot do |
|---|---|---|
| Owner (the asset's owner in Core) | init, update, close the policy; revoke the delegation in Metaplex | — (trusted) |
| Agent hot key (`agent_key`) | ask `pay` for an amount to a listed seller | exceed the limits, pay an unlisted account, change the policy |
| Anyone else | call any instruction, pass any accounts, pre-fund addresses | sign as the owner, the agent key, or the PDA |
| A listed seller | receive payments | pull funds; only the agent key asks |
| Fizzl (us) | deploy and upgrade the program (upgrade authority) | — see "upgrade key" below |

## Attacks and what stops them

| # | Attack | Stopped by | Test |
|---|---|---|---|
| 1 | Pay more than the limit per payment | `check_payment`: amount ≤ `max_per_payment`, > 0 | `pay: every refusal…` (0x4c11) |
| 2 | Many small payments | day total in the policy, per UTC day from the Clock sysvar | `day limit…` (0x4c12) |
| 3 | Pay an account the owner did not list | destination must equal a listed token account | 0x4c13 |
| 4 | Pay in another token | mint must equal the policy's mint and be owned by the token program passed | 0x4c14 |
| 5 | Someone other than the agent asks | `agent_key` must sign | 0x4c15 |
| 6 | Pass a fake executive, Core, token or system program | fixed program IDs; executive PDA re-derived | 0x4c17 |
| 7 | Pass another asset's policy, or a non-policy account | policy must be owned by the program, 291 bytes, at PDA `["policy", asset]`, with `asset` inside | 0x4c17 |
| 8 | A stranger writes, changes or closes a policy | owner read from the Core asset account (AssetV1, owner at byte 1) for init; the stored owner must sign for update/close | 0x4c16 |
| 9 | Pre-fund the policy address so `init_policy` fails (DoS) | a plain system account there is topped up to rent, then Allocate + Assign signed by the PDA | `init_policy works when someone pre-funded…` |
| 10 | Make the program sign something other than the transfer | the program builds the inner `transferChecked` itself (amount, decimals from the mint); the caller only picks accounts | `reaches the Core CPI` |
| 11 | Re-use the day budget by failing a transfer | spending is written before the CPI; a failed CPI reverts the whole transaction | by Solana's atomicity |
| 12 | Overflow the day total | `checked_add`; `overflow-checks = true` in release | unit tests |
| 13 | Bad limits (0, day < payment, no or > 4 sellers) | `parse_limits` refuses them | `bad limits…` (0x4c18) |
| 14 | Pay after the owner closed the policy | the account is gone; `pay` needs a program-owned 291-byte policy | `close_policy…` (0x4c17) |
| 16 | Mistake a token error for a policy refusal (or the reverse) | own error range 0x4c10 + n; SPL Token's errors are small numbers | `tests/limits.spec.mjs` asserts the codes |
| 15 | Use the facilitator's fee payer as a source of funds | the facilitator refuses any instruction that names its fee payer (library check, test in x402-doctor) | `test/solana-facilitator.test.js` |
| 17 | v2: pay an account that isn't under the owner's root | the destination's leaf must fold to the stored root with the proof given | `check_payment_v2`, `v2 pay…` (0x4c13) |
| 18 | v2: pass an inner node as a seller (second preimage) | leaves are hashed with 0x00, nodes with 0x01 | `v2_a_node_cannot_pass_as_a_seller` |
| 19 | v2: a huge proof to burn compute | at most 16 proof steps; data length must be exactly 9 + 32n | `v2 pay…` (0x4c18) |
| 20 | v2: mix up versions (v1 pay or update on a v2 policy, or the reverse) | each path checks the account size and version byte | `v2_limits_hold_and_versions_do_not_mix`, `v2: … a v1 update can't touch it` |

## Known limits and open points

- **Upgrade key.** The program is upgradeable; whoever holds the upgrade authority could ship a version without
  limits. Since 13 Dec 2026 the devnet program's upgrade authority is the vault of a Squads v4 multisig
  (`Djp8EVLq…`, 2 of 3 members, 10-minute time lock, no config authority), rehearsed with
  `scripts/metaplex-devnet/multisig.mjs`: an upgrade needed a proposal and two approvals, executing it inside the time
  lock was refused, and it ran after the lock (`2vVgEQ1w…`). /limits and `/api/v1/limits` show this from the chain
  (`upgrade_key`, `upgrade_multisig` with threshold, members and time lock). For mainnet: the members are Fizzl's
  own hardware keys and the time lock long enough to react (24 h or more), or the key is removed after the audit.
  Open point: the devnet member keys are throwaway files on one machine, which is fine for a rehearsal only.
- **Hot key compromise.** A leaked `agent_key` can spend up to the day limit to listed sellers. That is the designed
  bound; the owner rotates the key with `update_policy`.
- **Owner changes.** If the Core asset is transferred, the old owner still controls an existing policy until it is
  closed. The new owner should revoke the delegation in Metaplex (which stops `pay` at once) and write a new policy.
- **Seller account vs seller.** Sellers are token accounts, not wallets. A seller who changes token account needs a
  policy update.
- **Token-2022 extensions.** Tested on devnet 13 Dec 2026 (`node limits.mjs t22`): with a 1% transfer fee the seller
  received 0.0198 while the policy counted the full 0.02 (`4R3LN6G4…`), so a fee never frees room; 0.03 and one more
  base unit after the day limit were still refused (0x4c11, 0x4c12). A mint with a transfer hook fails closed: the
  program passes no hook accounts, Token-2022 refuses (`MissingAccount`), nothing moves. Other extensions are the
  owner's choice of mint and stay outside the program: a permanent delegate can take tokens from the agent's wallet
  without any payment, a pausable or non-transferable mint makes every payment fail, CPI guard on the source account
  refuses the CPI transfer, and a scaled UI amount shows different numbers than the raw base units the policy counts.
- **No Core in the LiteSVM tests.** The successful payment path through Core is tested on devnet
  (`scripts/metaplex-devnet/limits.mjs`), not in CI.

## Checked by

`cargo test` (policy logic, 4), `tests/limits.spec.mjs` in LiteSVM against the built `.so` (8), the devnet run
(13 Dec 2026), and x402 Doctor's facilitator tests. CI: `.github/workflows/fizzl-limits.yml`.
