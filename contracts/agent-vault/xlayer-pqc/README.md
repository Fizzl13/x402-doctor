# xlayer-pqc: X Layer's post-quantum SDK

`ml-dsa/index.js`, `ml-dsa/index.d.ts` and `package.json` are unchanged copies from [okx/xlayer-sdk](https://github.com/okx/xlayer-sdk/tree/31161954c8c279276aecb7c260dc286ca70750cb/pqc/js),
folder `pqc/js`, commit `31161954c8c279276aecb7c260dc286ca70750cb` (15 December 2026), version 0.1.0, licensed "MIT OR Apache-2.0" according to its `package.json`.
Their repository has no licence text or copyright line; the text of Apache-2.0, under which it is used here, is in [LICENSE-APACHE](LICENSE-APACHE). The SDK is not on npm, so it is copied here.
A test (`tests/sdk.spec.mjs`) compares the files with these SHA-256 sums:

| File | SHA-256 |
|---|---|
| `ml-dsa/index.js` | `7f091d8aaa269a82f3d1d912a3d4939ea737b1a1696072e431fce5fe68177d05` |
| `ml-dsa/index.d.ts` | `11ca93b776d2a63348b72d8cb297404cbd350cdeea3cd5c1ee68ec055655df48` |
| `package.json` | `eac176d0331aad9c446d17f64327cf8a08e02b7198c2cbbcd66f395bee2b3157` |

The vault uses it for the ML-DSA-65 key, every signature with it, and the question to X Layer's precompile. It is built on `@noble/post-quantum` 0.7.1, which the vault used by itself
before: the same seed gives the same key. The SDK's own 27 tests for ML-DSA and its exports (NIST ACVP and Wycheproof vectors among them) pass at that commit. Left out: SLH-DSA, the examples and the tests.

To update: copy the files again, read what changed, put the new commit and sums here.
