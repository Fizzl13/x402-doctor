# fizzl-limits: the owner's spending limits, on chain

A Solana program (native Rust, `solana-program` 6) that is a Metaplex Core agent's **executive**. Metaplex lets an
agent's owner delegate the right to run Core `ExecuteV1` for the agent's asset (mpl-agent-tools
`DelegateExecutionV1`); that right has no amount or seller limit of its own. Here the executive is the PDA
`["executive"]` of this program, so **no executive key exists**. The only way to spend from the agent wallet through
the delegation is `pay`, and `pay` signs only inside the policy the owner wrote:

- at most `max_per_payment` per payment and `max_per_day` per UTC day, in one mint;
- only to the token accounts the owner listed (up to 4 sellers);
- only when the agent runtime's own key (`agent_key`, a hot key) asks. A leaked agent key can still spend at most the
  day limit, and only to the owner's sellers.

| # | Instruction | Signers | What |
|---|---|---|---|
| 0 | `register` | payer | the PDA's executive profile (CPI `RegisterExecutiveV1`, signed by the PDA). Once. |
| 1 | `init_policy(limits)` | the asset's owner | policy PDA `["policy", asset]`: agent key, mint, limits, sellers |
| 2 | `update_policy(limits)` | the policy's owner | new limits, sellers or agent key; the day's spending is kept |
| 3 | `close_policy` | the policy's owner | rent back to the owner; every `pay` after it fails |
| 4 | `pay(amount)` | the agent key, payer | checks the policy, then Core `ExecuteV1` around `transferChecked`, signed by the PDA |

`limits` = `max_per_payment u64, max_per_day u64, n u8, n x 32-byte seller token accounts`. Errors (custom
program error 0x4c10 + n, a range apart from token program errors): 0x4c11 over the per-payment limit, 0x4c12 over
the day limit, 0x4c13 seller not on the list, 0x4c14 wrong token, 0x4c15 not the agent's key, 0x4c16 not the owner,
0x4c17 bad account, 0x4c18 bad data, 0x4c19 policy closed. (Until 13 Dec 2026 ~21:45 UTC they were 1-9, which
collided with SPL Token's own error 1, InsufficientFunds.)

The program builds the inner `transferChecked` itself from `amount` and the mint's decimals, so nothing the caller
sends can change what is signed beyond the checked amount and destination.

## Devnet (13 Dec 2026)

Program `HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q`, executive PDA `CK9EbVnhmVdzioKNgxcMkRJeSzBvnSM6XUSQChdvUK1D`,
policy `CZrdQQaeFdbLnEujSAHz4DVqF7j6Muha1tBiyK44kr5V` for the agent asset of `scripts/metaplex-devnet` (0.02 a
payment, 0.06 a day, 2 sellers). `node scripts/metaplex-devnet/limits.mjs`:

- pay 0.02 to seller 1: `4cXQnG95…ztUKd` (fizzl-limits → Core ExecuteV1 → transferChecked; signers: fee payer and
  the agent's hot key only)
- 0.03: refused on chain, error 1; a seller not on the list: error 3; a stranger's key: error 5 (the codes of that version; now 0x4c11, 0x4c13, 0x4c15)
- 0.02 + 0.02 to seller 2 (`5ffVbKcx…`, `3TWYmh2t…`), then 0.01 more: refused on chain, error 2 (day at 0.06)

## Policy layout v1 (frozen)

The policy PDA `["policy", asset]` is 291 bytes and stays this way: a change becomes v2 with version byte 2 and a
different account size, so a v1 reader can refuse anything else. Outside readers (Agent OS) decode it straight from
`getAccountInfo`. Fixed vector, the devnet policy's bytes on 14 Dec 2026:
[vectors/policy-v1-devnet-2026-12-14.json](vectors/policy-v1-devnet-2026-12-14.json) (offsets, reader rules,
decoded values, sha256 `c619a0f9…5e5c`), checked by `cargo test` (`v1_vector_layout`) and the root `npm test`.

| Offset | Field | Type |
|---|---|---|
| 0 | version (1) | u8 |
| 1 | bump | u8 |
| 2 | owner | pubkey |
| 34 | asset | pubkey |
| 66 | agent key | pubkey |
| 98 | mint | pubkey |
| 130 | max per payment | u64 LE, base units |
| 138 | max per day | u64 LE, base units |
| 146 | day of `spent` | i64 LE, UTC day number |
| 154 | spent | u64 LE, counts only on its own day |
| 162 | seller count | u8, 1-4 |
| 163 | sellers | 4 x pubkey (token accounts) |

Reader rules: account owner is the program, length 291, version 1; a closed policy has no account.

## Policy v2: a Merkle root of sellers (14 Dec 2026, devnet)

v1 lists at most four seller token accounts. v2 lets the owner allow any number (up to 65,536) by signing one
Merkle root instead. The policy sits at the same PDA, so an agent has one policy, v1 or v2. v1 is not touched:
same bytes, same instructions, and the frozen vector still passes. A v1 reader refuses a v2 account on size and
version (fail closed).

| Offset | Field | Type |
|---|---|---|
| 0-161 | as v1, with version 2 | |
| 162 | sellers root | 32 bytes |
| 194 | seller total | u32 LE, how many sit under the root (shown only; `pay` trusts the proof, not this) |

198 bytes. Leaf = sha256(0x00 ‖ seller token account). Node = sha256(0x01 ‖ lower ‖ higher), with the pair sorted so a
proof needs no left/right flags. The different prefixes stop a node from passing as a seller. An odd node at a level
is carried up unchanged.

- `5 init_policy_v2`: the same accounts as `init_policy`. Data: max per payment u64, max per day u64, root [32],
  seller total u32. Refused: an empty root, 0 or more than 65,536 sellers, a day limit below the payment limit.
- `6 update_policy_v2`: the owner changes limits, root or agent key. The day's spending is kept. `update_policy` (v1)
  refuses a v2 account, and the other way round.
- `4 pay`: for a v2 policy the data is amount u64, n u8, then n × 32-byte proof (n ≤ 16). The destination must fold to
  the root with the proof. Everything else is checked as in v1. v1-style data (no proof) on a v2 policy is refused.
- `3 close_policy`: closes either version.

Devnet, 14 Dec 2026: the program data was extended by 10,240 bytes, then the v2 build went in through the Squads
multisig as proposal #2. Two approvals; execute was refused inside the time lock (`TimeLockNotReleased`) and ran
after it (`2ji6V6q6…`). The multisig steps used the hand-written instructions of
`scripts/metaplex-devnet/squads.mjs`. Then `node limits.mjs v2` ran against the agent `AH4nTvX8…`:
- a v2 policy with 200 sellers (`2AWVmG6f…`), 198 bytes, version 2;
- 0.02 paid to seller 2 with its 8-step proof (`4M2fmhh5…`);
- refused: a stranger's account with that proof (0x4c13), 0.03 (0x4c11), and a v1-style payment without a proof (0x4c18);
- then the v1 policy was restored (`keVa32ft…`): the same 291 bytes as the frozen vector (sha256 `c619a0f9…5e5c`).

## Policy v3: a live seller list (22 Dec 2026)

In v1 and v2 the owner's list stands still. A seller that goes bad stays on it until the owner signs a new one, and a
thief with the agent's key can keep paying it. A v3 policy names a **list account** instead: an updater publishes a new
Merkle root whenever the tests of the sellers change, and `pay` reads the root of that moment. A seller that drops off
is refused from that moment, for every agent whose owner follows the list, and nobody signs anything for it.

What the owner keeps: the amounts per payment and per day, the token, the agent key, which list is followed, and how
old it may be (an hour to 30 days). A list older than that, or a paused one, pays nobody (fail closed). What the list's
updater can do: decide who is on it. It cannot pay: only the agent key asks, and only inside the owner's amounts.

| # | Instruction | Signers | What |
|---|---|---|---|
| 7 | `init_list(id u8, root, total)` | the admin | list PDA `["list", admin, id]`; names the updater |
| 8 | `publish_list(sequence, root, total)` | the updater | a new root; the sequence must be the next one; the time comes from the Clock; total 0 pauses the list |
| 9 | `set_list_updater` | the admin | another updater key, when the robot's key leaks; pauses the list until the new updater publishes |
| 10 | `init_policy_v3(limits)` | the asset's owner | as `init_policy`, with the list account after the system program |
| 11 | `update_policy_v3(limits)` | the policy's owner | new limits, agent key or list; the day's spending is kept |

v3 `limits` = max per payment u64, max per day u64, maximum age i64 (seconds). `pay` takes the v2 data (amount, n, n × 32-byte
proof) and the list as its 14th account; leaves and nodes are hashed as in v2. New errors: 0x4c1a the list is too old,
0x4c1b the list is paused, 0x4c1c not the list's key. A v1 or v2 reader refuses these accounts on size and version.

Policy v3, 202 bytes: 0-161 as v1 with version 3; 162 the list (pubkey); 194 maximum age (i64 LE). List, 119 bytes: 0
`'L'`; 1 bump; 2 id; 3 admin; 35 updater; 67 root; 99 total u32; 103 sequence u64; 111 time of the last publish i64.

**Who is on the list** (`lib/seller-list.js`, built from the published Trust Index by `scripts/seller-list.js`):

- a payout address joins after 7 good test days, if at least 90% of its tested days were good and the last one was;
- it survives one or two failed days. Only three in a row drop it: one bad night is not a bad seller;
- after a repair the first good test puts it back, at the next update, however long it was down. No new waiting time. `--retest <address>` tests it right away instead of waiting for the daily scan;
- a day on which the scan could not test it counts for nothing; after 7 days without a good test, for whatever reason,
  it is off;
- an address on the OFAC list is off at once; without that list no new seller list is made. An address in
  `lib/seller-list-blocked.json` is off too: for a seller that says its key was stolen;
- every *new* payout address starts from zero, also at a known seller, because that is what a hijacked seller looks
  like. So does an old address that nobody used for a while.

Only the Solana option counts: payable on Base but not on Solana is a failed day, and so is a day on which no endpoint
uses the address any more. Endpoints count per host, and one good host makes a good day (at least half of its tested
endpoints payable). Anyone can publish an endpoint that names somebody else's address, so a stranger's broken endpoint
does not count against a seller whose own host works or was not tested that day. While a host has working
endpoints, its routes that could not be paid in three tests in a row, and the ones that no longer offer Solana, count for
nothing: a seller that renames or changes its routes stays on.

The list file (`seller-list.json` on the trust-data branch) carries its own memory (`state`), because the index keeps 30
days and does not say per day which network was payable. The first list took the past days from the endpoints' history;
its state is in `lib/seller-list-first.json`, and a run that finds no file on the branch starts from there, so an address
that came later never gets days it did not have. On the index of 22 Dec 2026: 563 payout addresses, 487 on the list, 7
off because they kept failing, 18 that never had a good enough record, 34 too new, 17 not tested lately. Fizzl's own
address is on it by the same rule. At most 4,096 sellers (a v3 proof is then 13 steps, which still fits in a transaction with x402's
compute budget instructions and memo); when it is full, the ones known longest stay.

What it does not do: a listed seller answered its tests, it did not promise good work. A patient thief could run an
honest-looking endpoint for a week, get listed, and then spend a stolen agent key on it, up to the owner's day limit.

Trust steps (policy v4, below) make that small amount smaller for new sellers.

**Who publishes it** (`lib/list-publisher.js`, `.github/workflows/limits-list.yml`, `node scripts/publish-seller-list.js`):
a robot with the updater's key, after every daily scan, when the blocklist changes, and three times a day in case GitHub
drops a run. The chain knows when a root was published, not of which day the tests were, so the robot only publishes a
list whose scan is of today or yesterday, and publishes the same sellers again only for a newer scan. It also refuses a
file that doesn't add up (its root, a token account that isn't its seller's, no sellers), a node on another cluster, and
a list whose updater it isn't. A list that isn't updated pays nobody after the owner's maximum age. One thing doesn't
wait for that: a seller that is blocked while the list can't be published without it makes the robot pause the list. The robot
starts once its key is set and the admin has named it (`limits.mjs robot <address>`); until then Fizzl updates the list
by hand. On devnet the tree also holds Fizzl's six test sellers (`lib/seller-list-extra.json`), so a proof has to come from
`node scripts/publish-seller-list.js --list seller-list.json --proof <payout address>` or from
`GET https://x402-doctor.fizzl.eu/api/v1/seller-list?pay_to=<payout address>` (free): whether the seller is on the list, why not and
how it gets back, and the proof against the root on chain (`current: false`, and no proof, when the list on
chain is paused or is not the file read there, or when its scan is of before yesterday). For a test seller, ask by its token account.

`GET https://x402-doctor.fizzl.eu/api/v1/seller-list/signature` (free): the ML-DSA-65 (FIPS 204) signature under the version on
chain now, `?sequence=20` for an older one (kept for 400 days, from the day this went live). `message` is one line of JSON with
the cluster, program, list account, sequence, root, total and publishing time; the signature is over
`domainPrefix` + the SHA-256 of `message`. 409 with a reason when the list on chain is not the one worked out from the
newest daily scan. `kept: false`: signed, but not kept yet. The program does not read this signature.

Tested on devnet on 22 Dec 2026 (`node limits.mjs live`): program
`3pBgMkEnMMeH7qj3nJbM6uzWyR3sDQwJDoMieLxXGU3D`, list `CYVBHKk4FKWuZQHAxqCVPKPNB5YpYNq1xRwnkccwtync` with 487 real sellers
and 2 test sellers, policy `AZHBUNuAgL3Tp2163VHZBz83HB6JzJwB6f9ksibqmiuc`:

| Step | Result |
|---|---|
| 0.02 to seller 2 | `5x7FDRAMfcTFdnPMEdP95ynymBodK3b8z9KrouopqvzyCS2row2hdYcRDYouKgW9onx7mUZB3aNyhKswcJ3XddVZ` |
| seller 2 drops off the list | `5ZoHcDUF2LQspZ9aYZtSkrfM4TpwzBszouUnxHirpV8hK23kymUgnjy5211o7PfvNTpX18ucppm1wRpPaBqKYEhs` |
| the same payment, with its old proof or another seller's | refused, 0x4c13 |
| 0.02 to seller 1, still on it | `zuhiJ8uYSYaBk5Gv9vebzL9PDCN7ZgpAFWAcfACb8qkUTf5XyMmENf2wN8GdotymJirQ5S9ggZDLiC64JCkQLoE` |
| seller 2 comes back | `2Sh56tNzxEVi3Hgh2zRrxqtb4uGj65ZfZVX5Cyr8LGLWuSHNi9cAzw7TPBcN2yLP5aCdiAK47vSj7dD3VBwdwkh3` |
| 0.02 to seller 2 again | `4bbntPz7HkahQxvScjQUmpxANLeFAFULFRrpKioAuDGYWfCVEZ56cpUmzxPMAWJzgZXRGJihPCK1hJrzVqBXHRzS` |
| the stolen agent key, through a thief's own list | refused, 0x4c17 |
| the stolen agent key pays the thief on the real list | refused, 0x4c13 |
| 0.03 to seller 1 | refused, 0x4c11 |
| the list paused, and after the admin replaced the updater | refused, 0x4c1b |

The refusals are simulations against the program on devnet, so they have no transaction. The robot was tested the same
day on a list of its own (`7puzSGsPM56pAauL56sCqDEcVt5JMmvLesVMY1b58Rqd`, with a throwaway key): it published 489 accounts
(`3NnFYVtpD8LrT99JJ1jv8A67QHMX95d1H3NHeRgxRJhw99cXaBEZutinTtBVKVYJvkiqutb5GBiyFtwsdop6c5fz`), had nothing to do the second
time, refused a list of two days before, and the agent paid a seller through it
(`4UByRn3L1dRBF2zW614KwcVQ2HErdhTX4TXA975sD3NLk3AfXCpHEse9EAiFSDNUidi3WsnPmCrsje4Rmd3JMuKu`). The older devnet program `HJXqJq92…RM1Q`
runs the v2 build and does not know v3.

## Policy v4: trust steps (31 Dec 2026)

A listed seller kept passing its tests, and that is all the list knows. In v3 a seller that got on this morning may get the
same as one that has been good for a month, so a patient thief with a stolen agent key only has to wait a week. In v4
trust grows: the owner names two numbers of good days, and an amount for each. All sellers with fewer good days than that get
no more than that amount a UTC day, **together**. Ten new shops of one thief share one small amount.

| # | Instruction | Signers | What |
|---|---|---|---|
| 12 | `init_policy_v4(limits, steps)` | the asset's owner | as `init_policy_v3` |
| 13 | `update_policy_v4(limits, steps)` | the policy's owner | new limits, steps, agent key or list; the day's spending is kept, per step too (a step whose number of days goes up starts counting its new sellers from that moment) |

Data: v3's three numbers, then 2 x u8 good days and 2 x u64 amounts. The steps are nested: the second amount includes what the
first group got. Refused: 0 days, days or amounts that go down, an amount above the day limit. An amount of 0 pays that group
nothing. The number of good days is the seller's in the last 30, as in the list file, so it goes down again when a seller fails.

Policy v4, 236 bytes: 0-201 as v3 with version 4; 202 days of each step (2 x u8); 204 amount of each step (2 x u64 LE); 220 what
each step had on the day at 146 (2 x u64 LE). New error: 0x4c1d, over what sellers with this few good days may get a day.
From v3 to v4 is close and init, which also starts the day's spending at 0; only the owner can do it.

**One list for both.** The list account did not change: one root, one sequence. A seller's place in the tree is now a node over
two leaves: sha256(0x00 ‖ account), as before, and sha256(0x02 ‖ account ‖ good days as one byte). So for a v3 policy only
the proof got one step longer: it starts with that second leaf. A v4 policy's `pay` sends amount u64, good days u8, n u8 and
the n steps above the node; the program makes the node itself, so an agent that names other days gets another root, and
0x4c13. A list without good days pays nobody under v4 (fail closed).
`GET /api/v1/seller-list?pay_to=` gives both: `proof` for v3, `trust.good_days` and `trust.proof` for v4.

On devnet the program was upgraded in place on 31 Dec 2026 (`3pvqjoVs1xTwBYaP541i9eFyfNcscskjSMvwkD9cX1NzTbvCfZFQHymRP2je3jcLWbk5MN9xZn5XMprSX8TMc6t8`);
the v3 runs `live` and `follow` still pass on it. `node limits.mjs trust`, on a list of its own (`7A3ebtKnAqkb3ovAZnpakkgetT594C9jP4R1vMfPTyzq`)
with the 517 real sellers of that day and 5 test sellers; policy: 20 a payment, 50 a day, under 14 good days 1 a day, under
28 good days 5 a day. The good days of the test sellers were set by hand, and three weeks passed in one step:

| Step | Result | Transaction |
|---|---|---|
| 20.00 to the thief's first new shop (7 good days) | refused, 0x4c1d | `44Kpj5aVoCWAJkkRPKSKcLLxSj8xV9KUHGPtN2L1AjCDdMHJAYzCrkjEeULsybJ5LXcuT5Bg8u3aAgqsbxxdYrby` |
| 1.00 to it | paid | `4maXPPqm3uPu4a39q5hQ8BMfHzBJhAw7VZNWJVKYGdu4WEruDBL4etXf6vfpWxjqZw5aZa8hQKzcywrsryvVC8E7` |
| 0.01 more to it | refused, 0x4c1d | `3NLtGT5ApQpQ1XhfCWBs5r8hs7RPA92FxotwiyC6zhpk6vVsSE2bEKE3JxKZ8MjN7grMQwdEtqi1tTPwm23JgDWe` |
| 0.01 to the thief's second shop | refused, 0x4c1d | `3gkkRVhKwp2KpUNG9CCSg4K94CjqgmmcGyJakiNeBQA4SrNPVuEb4qDStwpdSSGbsomzcM3bPdNxJ4q6XFVt5N6g` |
| 0.01 to the thief's third shop | refused, 0x4c1d | `3LKSj7iHwgXBgXyc7sRezvnRyrC426datUkXXKRFTjNjMFkvef3uJ1MMRofzKJY6pcXX8nzBAMm6Mg2Xeo1KpCcR` |
| 20.00 to the second shop, saying it has 30 good days | refused, 0x4c13 | `9XxZEFnWh53tjkiaWMamhqoumVk1gjw8LJwcWAEUnPt5fYvmjft4KKHRRt3ejb45dvRXdkS2Ye7q5UKEjtSSGxd` |
| 4.00 to a seller with 20 good days | paid | `62vy9LnNFbtWXpYbXxdYX3fFPHkD6bdF43AgcXpe3gny8LPhs6apVy6PnNX6iZgh2o9dvCJG7C3x8ZL1MJnxEcnH` |
| 0.01 more to it | refused, 0x4c1d | `2KHrsQRWzf7GfUrWL3Ybu8JrX2VVapamxVrtkRYrq4hEqg7565mfXoFASW7wFQoMeezkX9aACkBw7Jxu3dgU1s9f` |
| 20.00 to a seller with 30 good days | paid | `4krQ7sALB9T3DLVkKABH6r5PUuauxMDBFUb7e9RBLiCviAK6nn5RMJQbm8iikUU869TedWzPTtNZD7JS4NsTLhpb` |
| 20.01 to it | refused, 0x4c11 | `28T1Ner4bBcKzrWiu4EAoyXAvdY4GAWpdoq2bUH5ZE4uSEDQRaqfXsms3DDiMtZNDADARWnvT7pp1QcAktNktGXX` |
| a new list: the second shop now has 28 good days | published | `zTgpwQ4NzrPXMzeKS9qroUUrUBGyQ4KDTRCyaSwyb4ETtzVfQW6wsCUh3PEb6YRi8fCk7jTVr79p8wAXsJX9FSf` |
| 20.00 to it, and the owner signed nothing | paid | `3dUYyBimDhSpiTRT8z2DuNRAVWd6Ljj9TJxyNKDVfdjahi1Byn984aSTm6Ya7c5SFn8AWxYHMkcxW9BBpsNPxPHy` |

The list started on 22 December 2026. For the sellers that were there from the start, the days before that come from the
older history of their endpoints, which says that the shop worked, not that its Solana option did. From about 20 January 2027
every day in the window is a day of this list's own test.

What it does not do: a thief who waits four weeks is a proven seller like any other, and is held by the day limit only. The
good days are the list's word: with the list's updater key *and* an agent's key a thief can claim any number.

## Rob my agent (22 Dec 2026)

https://x402-doctor.fizzl.eu/rob shows the secret key of a devnet agent, on purpose, and dares anybody to take its
10,000 test dollars (`lib/rob-agent.json`, made by `node scripts/metaplex-devnet/rob-setup.mjs`). Policy
`9B5CmzpMuLoTAauow5YgJZhC74n691oZ4xaGg67mvZWK`: v3, 1.00 a payment, 5.00 a day, Fizzl's live list, maximum age 2 days. The
test dollar's supply is fixed (its mint authority is removed), so what is neither in the vault nor with the approved
seller was stolen, and anybody can check that. Real transactions on devnet, signed with the published key:

| Attempt | Result | Transaction |
|---|---|---|
| all 10,000 to the thief | refused, 0x4c13 | `4Mh7hBZZoi86EvCF9GmH87TLD5Q76rsaQ6pBhtVjjf9hYG4mNcfkyfcxfNTRPFWh6i6N4vNoCKXfKFY8Wro2yM4s` |
| 0.01 to the thief | refused, 0x4c13 | `5T4gLLfwF2ZAhvbkb82vZrikia3DnkhmK1FW5dREisV19CYaeuBaQQvQHu9ns69jqvk4qoREjoNcAmr4TJ1osWJj` |
| 1,000 to the approved seller | refused, 0x4c11 | `2StEDb3mZabK7wXuKJyuB4XBzcfECtFTbWGGibHxhDkoeTThdM8q8BqrtGwSUf6UcDVQwhgHtqhTnB6N6EaWPtrZ` |
| a seller list of the thief's own | refused, 0x4c17 | `34hcdgqnT5XNmM1c9QTaFrTtD9CenTHDhSxm9cUtzD1ZosPMWnhoPe47Dv6gJto3tr1Gzzgw5DoRaEYdDPwJhBYG` |
| the thief on Fizzl's list | refused, 0x4c1c | `53zSXpKg1VDDHSNAqYy56hQpvuguMmZ7koBVY8CzQRK5YfQUAA8W18LEDDXMNg4C4pHSiS7Km8aAzfMdvAB2TMce` |
| higher limits | refused, 0x4c16 | `2cMBiDAhjoVx5VitGvpyBcJMJuZQp5RVkuzU1UEXBaBwG2gbUdCQPoXmn3iutrF8a3mgyoghgHxuEQ879isbDLg1` |
| Metaplex Core directly, around the program | refused by Core, 0x1a | `5CzfyCjDLbcwYbJKpHKTVub3PyVsUatnv82QoFyBvqNWkQG6xSvr2r8Udjhx3UenPDoDnQ7ydd9Sjgi7gs53asUL` |
| 1.00 to the approved seller | paid | `4Ag3JYTJcESTeW78GR65Uyy7sPLcGwpSVRg3RTTgWxKXBQjjZpoZMWhN1e17riZzEdoughSSF1qfmutrzg5pk83v` |

What the key can still do is the designed bound: pay a listed seller up to the day limit, which also uses up the agent's
budget for that day.

## Outside readers: Agent OS (14 Dec 2026)

[Agent OS Protocol 4.5.0](https://agent-os-protocol.com/news/v4.5.0.html) (`@agent-os-protocol/concordium-commerce`,
`src/fizzl-limits-solana.ts`, by Ronni K. G. Christiansen) reads v1 and v2 policies straight from the chain, binds them
to the agent (PDA `["policy", asset]`, agent key), builds v2 roots and proofs, encodes `pay`, and checks a payment
before the agent signs. Tested against this program on 14 Dec 2026:
- offline, against the reference helpers in `presign-guard-solana-agent-kit/limits.js`: 268/268 equal (roots and
  proofs for 1 to 65,536 sellers, pay data byte for byte; 65,537 sellers, a 17-step proof and a node posing as a
  seller refused);
- devnet, `node limits.mjs agentos` with `AOS_MODULE` pointing at the package's `dist/fizzl-limits-solana.js`: a v2
  policy with 300 sellers under a root Agent OS built (`2yaV8cYu…`), decoded by Agent OS (root and total match);
  0.02 paid with the pay data Agent OS encoded (`5gNHLTnx…`); 0.03 and a stranger with a borrowed proof refused by
  Agent OS before signing and by the program on chain (0x4c11, 0x4c13), the same answer both times; v1 restored byte
  for byte (`2AE3JDDQ…`).

## Build and test

```sh
cargo test                     # the policy checks (limits, day roll-over, closed policy, input parsing)
cargo-build-sbf                # target/deploy/fizzl_limits.so (~77 KB with v4)
cd tests && npm ci && npm test   # the built program in LiteSVM: init (also pre-funded), update, close, every refusal
```

## Status and limits

- x402 through Fizzl's facilitator (13 Dec 2026): the facilitator allows this program as a smart-wallet program when
  `SOLANA_FACILITATOR_EXTRA_PROGRAMS` names it (empty by default, so mainnet is unchanged). The agent's hot key also
  pays Core's small execute fee, so the facilitator's fee payer stays out of every instruction. Devnet
  (`node limits.mjs x402`): 0.02 verified and settled `2VrA4a3s…dC2eP7`; 0.03 refused at verify
  (`smart_wallet_simulation_failed`, the program's over-the-limit error). Mainnet: deploy after an audit, then list it in the env.
- Pre-funded policy address (fixed 13 Dec 2026): `init_policy` now tops a plain system account at the PDA up to rent
  and allocates and assigns it, instead of failing.
- Threat model: [THREAT-MODEL.md](THREAT-MODEL.md). Devnet only so far; mainnet needs an outside audit first.
- Devnet upgrade 13 Dec 2026 ~21:45 UTC (both fixes): x402 pay 0.02 settled `4i1MGx8Z…`, 0.03 refused with 0x4c11.
- Upgrade key in a multisig (13 Dec 2026, devnet): the upgrade authority is the vault of a Squads v4 multisig
  (`Djp8EVLq…`, 2 of 3, 10-minute time lock, no config authority); the first upgrade through it needed two approvals,
  was refused inside the time lock and ran after it (`2vVgEQ1w…`). /limits shows the multisig. Mainnet: Fizzl's own
  hardware keys and a 24 h+ time lock, or no key after the audit. See `scripts/metaplex-devnet/multisig.mjs`.
