# x402 Trust Index data

Written daily by `.github/workflows/trust-scan.yml` on `master`. `index/`: the 30-day history per resource,
in parts that each stay far below GitHub's file size limit (`index/meta.json` has `days[]`, the count and the
parts; each part `index/<nn>.ndjson` has one `[key, resource]` per line, and per resource `h` has one letter
per day: g go, c caution, n no-go, x unreachable, - not scanned; lib/index-files.js). `index.json` (the whole
index as one JSON) and `index.ndjson` (a header line, then the same lines) are published as well while they
stay under 90 MB, and left out after that. `views/` and `keys/`: the same index as small precomputed files (the
summary, the atlas, path templates, seller totals, the price check's word index, one view per network, a large
one in parts as listed in `views/meta.json` `network_parts`, and the resources in 256 buckets by key), which
the Doctor reads instead of the whole index (lib/trust-views.js, lib/trust-reader.js). `summary.json`: totals
of the latest scan. `categories.json`: the kind of service per description (TypeSafe Jev, keyed by
lib/services.js descKey). `paytos.json`: the payout addresses on Base and the day each was last seen, for the
hourly on-chain payment count; `paytos-solana.json` the same for USDC payout addresses on Solana, with the
facilitators that pay their fees (`fee_payers`), and `paytos-xrpl.json` for payout addresses on the XRP
Ledger, `paytos-stellar.json` for USDC payout accounts on Stellar, `paytos-algorand.json` for USDC payout addresses on Algorand, `paytos-xlayer.json` for USD₮0 or USDC payout addresses on X Layer, `paytos-monad.json` for USDC payout addresses on Monad. `regions.json`: the hosting region each payable seller declares in its /.well-known/x402 (`hosting_region`) or OpenAPI (`info["x-hosting-region"]`), as `{ host: { region, source, checked } }` (region null when none; the seller's claim, not verified; lib/hosting-region.js). `namesakes.json`: brand names listed by more than one seller (lib/namesakes.js); the namesakes'
resources carry `ns` in the index. `homes.json`: whether a seller has a web page at its own address (lib/homes.js). `submitted.json`: the same history for endpoints their sellers added on
Doctor (POST /api/trust/submit), kept apart from the registry listings in the index. `delivery-payapi.json`:
the routes PayAPI Market paid once and got product from, by key, as [day of that purchase, 'verified', the
listing page]. `kept.json`: the endpoints the scan goes on testing though the list they came from is no longer
read, as [url, method, history] (lib/trust-scan.js keptResources). `seller-list-xlayer.json`: the same as
the next one, for the sellers on X Layer (contracts/agent-vault). `seller-list.json`: the Solana
sellers that pass the daily tests, with the Merkle root of their USDC accounts for fizzl-limits policy v3, and
the ones that don't, with the reason and how to get back on (lib/seller-list.js); the list on devnet also holds Fizzl's test sellers, so
its root differs, and `scripts/publish-seller-list.js --proof` gives the proof that fits. See
https://x402-doctor.fizzl.eu/trust
