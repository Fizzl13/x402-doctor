// Fizzl's own paying accounts, left out wherever a public number says "from outside Fizzl" or "sold": Fizzl Pay's
// numbers (lib/buy/pay-stats.js) and the buy and fix counts (lib/public-stats.js). Only accounts that are public as
// Fizzl's already. Until 23 Dec 2026 each list was kept by hand: Fizzl's own agents were missing from the first (26 of
// their purchases counted as outside), the test account 4qqr… from the second (its one fix counted as sold).
'use strict';

const OWN_PAYERS = [
  '0xA12871853F653F76EC303B94AC4fb6C46578a3F1', // the checking workflows: spot-buy, index payments, delivery and buy checks
  '0x4998D0F55E97598E1711faC4EB196EC318d8e08c', // Fizzl Buy's own wallet
  '4qqrSf3Ca8SnbsxGDQSVritpBULxGPPRzB6bVFB3KNzLkeoVoq', // Concordium test account
  '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J', // Fizzl's Concordium account
  '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G', // the Concordium procurement agent
  'FPhKw8XE4qk6RcCYfydqGGyb1Qj7xdD13xRxFZ5ZAn7W', // the Metaplex agent (Solana)
  '0x7769F18201Bd949c9aFC87067cBE088E5618fB32', // Fizzl's agent vault on X Layer, for the purchases of vault-pay.yml
  '0x1676bbb923003334085b84828c0418ac72aa461f', // the demo vault on /vault: its agent's key is public, so anyone can pay with it, but with Fizzl's money
];
const set = new Set(OWN_PAYERS.map((a) => a.toLowerCase()));

module.exports = { OWN_PAYERS, isOwnPayer: (payer) => set.has(String(payer || '').toLowerCase()) };
