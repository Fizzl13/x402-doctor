# fizzl-limits: threat model

What the program protects, who can attack it, and what stops them. Written for a reviewer before an audit. Devnet only
so far: `HJXqJq92…RM1Q` runs v1 and v2, `3pBgMkEn…GU3D` runs v3 and v4 with the live seller list. Mainnet waits on an outside audit.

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
| List updater (v3, a robot's hot key) | decide which sellers are on the list its followers accept; pause it | pay, change amounts, change its own key's rights |
| List admin (v3, a cold key) | create the list, replace the updater | publish (unless it names itself updater), pay |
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
| 21 | v3: pay a seller that dropped off the live list, with its old proof or another's | `pay` folds the proof to the root in the list account at that moment | `v3 pay: a dropped seller…` (0x4c13) |
| 22 | v3: bring a list of one's own | the list must be the account the policy names, owned by the program, 119 bytes, tag `L` | `v3 pay: too old, paused, the wrong list…` (0x4c17) |
| 23 | v3: stop the updates so a bad seller stays on | the owner's maximum age: an older list pays nobody | 0x4c1a |
| 24 | v3: publish someone else's list, or put an old root over a new one | the updater must sign; the sequence must be exactly the next one | `live list: only the PDA…` (0x4c1c, 0x4c18) |
| 25 | v3: pre-fund the list address | the same `create_pda` as the policy (row 9) | same test |
| 26 | v3: pass a policy as a list, or a list as a policy | four different sizes, plus version byte or tag | `v3_accounts_do_not_mix`, `v3 policy: only the owner…` |
| 27 | v3: publish an old or broken list file, so old tests look fresh | the robot only takes a scan of today or yesterday, and only a file whose root, token accounts and good days add up (not a file somebody changed on purpose: see "The robot") | `test/list-publisher.test.js` in x402-doctor |
| 28 | v4: get a new shop on the list and spend a stolen agent key on it | sellers with few good days share one small amount a day | `v4 pay: new sellers share…` (0x4c1d) |
| 29 | v4: open ten shops, or split the payment | the amount counts for all of them together | same test |
| 30 | v4: say that a new shop is an old one | the good days are under the list's root, tied to the account | `v4 pay: the agent can not make…` (0x4c13) |
| 31 | v4: use v3's pay data or a list without good days to get around the steps | the data's length, and the root, no longer fit | same test, `v4_the_days_are_the_lists_not_the_agents` |
| 32 | v4: have an old v3 proof prove something else now that the tree has a second kind of leaf | three prefixes: 0x00 account, 0x01 node, 0x02 good days | `v4_the_days_are_the_lists_not_the_agents` |

## Known limits and open points

- **Upgrade key.** The program is upgradeable; whoever holds the upgrade authority could ship a version without
  limits. Since 13 Dec 2026 the devnet program's upgrade authority is the vault of a Squads v4 multisig
  (`Djp8EVLq…`, 2 of 3 members, 10-minute time lock, no config authority), rehearsed with
  `scripts/metaplex-devnet/multisig.mjs`: an upgrade needed a proposal and two approvals, executing it inside the time
  lock was refused, and it ran after the lock (`2vVgEQ1w…`). /limits and `/api/v1/limits` show this from the chain
  (`upgrade_key`, `upgrade_multisig` with threshold, members and time lock). For mainnet: the members are Fizzl's
  own hardware keys and the time lock long enough to react (24 h or more), or the key is removed after the audit.
  The devnet member keys were throwaway files on one machine, and on 22 Dec 2026 they were gone with it: that devnet
  program can no longer be upgraded and stays at v2. v3 has a program address of its own, whose upgrade key is one
  throwaway key too, no multisig. On mainnet that would be the
  same as removing the key, by accident: the members' keys need a backup before anything is deployed there.
- **List updater compromise (v3).** With only the updater key a thief can put any account on the list or empty it, but
  cannot pay. With the updater key *and* an agent key they can pay themselves, up to that owner's day limit. The admin
  replaces the updater, and that pauses the list, so the thief's last root is gone at once; until then a follower's owner can lower the limits, close the policy, or go back to v2 with a
  list of their own. New sellers take effect at once: a delay on additions (not on removals) would give time to notice,
  and is not built.
- **What the list says (v3).** It says a seller kept answering its tests and pays out to the same address, not that its
  answers are good. A patient thief can get an endpoint listed (README, "What it does not do"); the day limit is the bound.
  With trust steps (v4) the bound is smaller until the shop has the owner's number of good days, and all new shops share it. After
  that it is the day limit again: waiting longer still works, it only costs the thief more time in which to be noticed.
- **Trust steps and honest new sellers (v4).** New sellers share their amount with each other, so one of them can use it up for
  the day. That is on purpose: the agent asks, so only the agent (or who holds its key) can do that to its own owner.
- **More days for a step, halfway a day (v4).** The policy keeps what each step had, not who had it. When the owner raises a step from 14 to 25
  days, what a seller of 20 days got earlier that day isn't in the step's count, so that day the step's amount can be spent once more. The day
  limit still holds, and the next day is right. Against a theft that is going on: a new agent key, or close the policy.
- **Where the good days come from (v4).** Until about 20 January 2027 part of them is older than the list (README, policy v4): the shop worked, but whether
  its Solana option did was not kept per day. The robot checks the number against the history in the same file, which catches a mistake, not somebody who can write the file.
- **Good days can go down (v4).** They count the last 30 days. A proven seller with a few bad days falls back a step until it has
  them again, and an agent that relies on it may hit the smaller amount.
- **Someone else's endpoints (v3).** Anyone can publish an endpoint that names another seller's payout address. A broken
  one does not push that seller off (the list counts per host); a working one can keep an address on while its own host
  is down. On a platform where strangers share one host name, half of that host's endpoints must work.
- **A second signature under the list (v3).** x402 Doctor signs each version of its list with ML-DSA-65 as well
  (`lib/seller-list-pq.js`), only when the root and number of sellers on chain are those it worked out from the newest file of the daily scan. The key is on
  the server, not in GitHub Actions: with only the updater's key a thief gets no signature under a list of their own. An older list of Fizzl's, put
  back in the few minutes that GitHub can still serve the file before the newest, could get one. So could the list from before a seller was blocked,
  until x402 Doctor runs with the new blocklist (its next deploy, minutes later). The program doesn't read it, so it
  stops no payment, and a policy's owner and agent key stay Ed25519. Who can change the scan's file as well (the repository) gets a signature.
- **The robot (v3).** The updater's key is a GitHub Actions secret, read by one workflow with read-only rights on the
  repository. Whoever can push to the repository can read it, and can also change the list file or the blocklist: the
  robot trusts the repository, its checks catch mistakes and stale data, not a thief in there. The admin's key, which
  replaces the updater, must not be kept in the same place.
- **Look-alike addresses (v3).** The public index names payout addresses by a 40-bit fingerprint. A look-alike can't take
  over or push off an address the list already knows. One published on the very same day as a new seller keeps both off,
  until the index has longer fingerprints.
- **Very large hosts (v3).** The scan takes turns on a host with more than 5,000 endpoints, so an address with a single
  endpoint there may not get its 7 good days within 30, and then doesn't get on.
- **Old tests under a new root (v3).** The program sees the time of the publish, not the day of the tests. The publisher
  has to refuse a stale list file (`index_day`).
- **A list that stops (v3).** When updates stop, followers stop paying after their maximum age. That is on purpose; the
  owner chooses how much delay to accept.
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

`cargo test` (policy logic, 17), `tests/limits.spec.mjs` in LiteSVM against the built `.so` (17), the devnet runs
(13 and 14 Dec 2026, v1 and v2; 22 Dec 2026, v3; 31 Dec 2026, v4 and v3 again on the same program), a local node with the real Core program (22 Dec 2026, v2 and v3; 31 Dec 2026, the upgrade and v4), and x402 Doctor's facilitator tests. CI: `.github/workflows/fizzl-limits.yml`.
