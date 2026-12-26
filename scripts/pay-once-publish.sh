#!/usr/bin/env bash
# Puts index.json of the folder $1 on the pay-once-data branch (.github/workflows/pay-once.yml). Only this workflow writes there, one run
# at a time.
set -euo pipefail
data=$(realpath "$1")
remote="${PAY_ONCE_REMOTE:-https://x-access-token:${GITHUB_TOKEN:-}@github.com/${GITHUB_REPOSITORY:-}.git}"
pub=$(mktemp -d)
code=0
git ls-remote --exit-code --heads "$remote" pay-once-data > /dev/null || code=$?
if [ "$code" = 0 ]; then
  git clone -q --depth 5 --branch pay-once-data "$remote" "$pub"
elif [ "$code" = 2 ]; then
  git init -q -b pay-once-data "$pub"
  git -C "$pub" remote add origin "$remote"
else
  exit 1
fi
cp "$data/index.json" "$pub/index.json"
cat > "$pub/README.md" <<'MD'
# x402 payment checks

Written by `.github/workflows/pay-once.yml` on `master` (see `lib/pay-once.js`). Each result is one check that a seller ordered for
its own shop: is a buyer charged once, whatever happens to the request or the answer? One result:
https://x402-doctor.fizzl.eu/api/v1/pay-once/<id>
MD
git -C "$pub" add index.json README.md
if git -C "$pub" diff --cached --quiet; then echo "nothing new"; exit 0; fi
git -C "$pub" -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" commit -qm "Payment checks $(date -u +%FT%H:%M)"
git -C "$pub" push -q origin pay-once-data
