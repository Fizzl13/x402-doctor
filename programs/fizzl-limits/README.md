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

## Build and test

```sh
cargo test                     # the policy checks (limits, day roll-over, closed policy, input parsing)
cargo-build-sbf                # target/deploy/fizzl_limits.so (~51 KB)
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
