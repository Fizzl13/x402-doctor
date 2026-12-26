// The public recipe pages (/recipes and /recipes/<slug>): every repair recipe of lib/recipes.js, filled in for a made-up
// endpoint. The text and the code come from the recipes themselves, so a page never says something else than the fix
// does. An entry holds what the recipes can't know: a title in a seller's words and an example of what went wrong. For a
// check on the option itself (accepts[0]-…) the message and the hint come from Doctor's own check of that example.
// test/recipe-book.test.js fails when a recipe has no entry here.
const { buildFixes } = require('./recipes');
const { checkAccepts } = require('./diagnose');

const URL_ = 'https://api.example.com/v1/report';
const PAY_TO = '0xYourPayoutAddress';
const BASE = { scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' } };
const SOLANA = { scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', amount: '10000', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', payTo: 'YourSolanaWallet', maxTimeoutSeconds: 300, extra: { feePayer: 'TheFacilitatorsFeePayer' } };
const XRPL = { scheme: 'exact', network: 'xrpl:0', amount: '0.01', asset: '524C555344000000000000000000000000000000', payTo: 'rYourXrplAccount', maxTimeoutSeconds: 300, extra: { issuer: 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De', invoiceId: 'api.example.com /v1/report', sourceTag: 804681468 } };
const ALGORAND = { scheme: 'exact', network: 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k', amount: '10000', asset: '31566704', payTo: 'YOURALGORANDADDRESS', maxTimeoutSeconds: 300, extra: { feePayer: 'THEFACILITATORSFEEPAYER' } };
const STELLAR = { scheme: 'exact', network: 'stellar:pubnet', amount: '100000', asset: 'USDC', payTo: 'GYOURSTELLARACCOUNT', maxTimeoutSeconds: 300, extra: { areFeesSponsored: true } };
const CONCORDIUM = { scheme: 'exact', network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', amount: '1000000', asset: 'CCD', payTo: 'YourConcordiumAccount', maxTimeoutSeconds: 300, extra: { feePayer: 'TheFacilitatorsSponsorAccount' } };
const CARDANO = { scheme: 'exact', network: 'cardano:mainnet', amount: '1000000', asset: 'ADA', payTo: 'addr1YourCardanoAddress', maxTimeoutSeconds: 300, extra: {} };
const TRON = { scheme: 'exact', network: 'tron:0x2b6653dc', amount: '10000', asset: 'USDT', payTo: 'TYourTronAddress', maxTimeoutSeconds: 300, extra: { assetTransferMethod: 'permit2' } };
const NEAR = { scheme: 'exact', network: 'near:mainnet', amount: '10000', asset: '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1', payTo: 'shop.near', maxTimeoutSeconds: 300, extra: {} };
const BNB = { ...BASE, network: 'eip155:56', amount: '10000000000000000', asset: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d' };
const GATEWAY = { name: 'GatewayWalletBatched', version: '1', verifyingContract: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE' };
const CLOUDFLARE = { scheme: 'batch-settlement', network: 'cloudflare:402', amount: '1', asset: 'USD', payTo: '0xYourPayoutAddress', maxTimeoutSeconds: 300, extra: { version: '1.0.0' } };

const GROUPS = [
  { id: 'no-402', name: 'The endpoint does not ask for payment', text: 'An agent that calls without paying has to get a 402 with your terms. Anything else, and you are not for sale.' },
  { id: 'challenge', name: 'The 402 is there, but clients can\'t read it', text: 'The challenge must be x402 v2, in the right header, with at least one payment option.' },
  { id: 'option', name: 'A payment option is wrong', text: 'Price, network, token and payout address: one wrong field and nobody can pay.' },
  { id: 'payout', name: 'The payout account can\'t receive the money', text: 'The option is right, but the account behind it is not ready for this token.' },
  { id: 'chains', name: 'Per network: Algorand, Cardano, Concordium, Stellar, TRON, XRP Ledger', text: 'Each network has fields of its own that its clients need.' },
  { id: 'schemes', name: 'Other ways to pay: upto, batches, Gateway, Cloudflare, Lightning', text: 'Schemes next to "exact", each with its own required fields.' },
  { id: 'mpp', name: 'MPP, L402, x401 and MCP', text: 'The same endpoint can speak more than one payment protocol. Each has its own check.' },
  { id: 'found', name: 'Getting found by agents', text: 'The Bazaar, x402scan and other directories read these files and fields.' },
  { id: 'trust', name: 'Identity and safety', text: 'Who you are, one fixed payout address, and no free way around the paywall.' },
  { id: 'better', name: 'Good to have', text: 'Nothing is broken here. These make a working endpoint easier to buy from.' },
];

const h = (name, value) => ({ [name]: value });
const down = (status, headers = {}, error) => ({ challenge: null, probes: [{ method: 'GET', status, headers: { 'x-powered-by': 'Express', ...headers }, ...(error ? { error } : {}) }] });
const no402 = (seen) => ['returns-402', 'fail', `Endpoint did not return 402 Payment Required (${seen}). Agents and registries will not recognise it as a paid x402 resource.`];
const opt = (o) => ({ accepts: [o] });

// [group, slug, title, [check id, status, message, extra], report, more words to find it by]
const ENTRIES = [
  ['no-402', 'answers-200-without-payment', 'The endpoint answers 200 without asking for payment', no402('GET 200'), down(200)],
  ['no-402', 'login-before-402', 'A login or API key is asked before the 402', ['returns-402', 'fail', "Endpoint answered GET 401 Unauthorized before any 402 (GET 401): it asks for a login or an API key first, so an agent without an account never sees the price and can't pay with x402."], down(401)],
  ['no-402', 'input-check-before-402', 'The input is checked before the 402', ['returns-402', 'warn', 'POST answered 400 without a valid request body: the endpoint most likely checks its input before asking for payment.', { needs_input: true }], { ...down(400), method: 'POST' }],
  ['no-402', 'rate-limit-429-before-402', '429 Too Many Requests instead of a 402', no402('GET 429'), down(429, h('retry-after', '30'))],
  ['no-402', '404-not-found', '404: nothing answers at this path', no402('GET 404'), down(404)],
  ['no-402', '405-method-not-allowed', '405: the wrong method', no402('GET 405'), down(405)],
  ['no-402', 'unpaid-get-on-a-post-route', 'An unpaid GET says 404 while POST gets the 402', ['get-probe', 'warn', 'An unpaid GET answers 404, while POST gets the 402.', { get_status: 404 }], { method: 'POST' }],
  ['no-402', '500-before-402', '500: the server fails before the paywall', no402('GET 500'), down(500)],
  ['no-402', '410-gone', '410 Gone: the endpoint is retired', no402('GET 410'), down(410)],
  ['no-402', 'too-many-redirects', 'The address keeps redirecting', ['returns-402', 'fail', 'No answer to check: the address redirects more than 3 times (GET).'], down(null, {}, 'more than 3 redirects')],
  ['no-402', 'cannot-be-reached', 'The endpoint times out or can\'t be reached', ['returns-402', 'fail', 'No answer to check (GET timed out after 8s): the endpoint timed out or could not be reached.'], down(null, {}, 'timed out after 8s'), 'timeout ETIMEDOUT ECONNREFUSED ENOTFOUND DNS 504'],
  ['no-402', 'vercel-deployment-paused-or-disabled', 'Vercel: DEPLOYMENT_PAUSED or DEPLOYMENT_DISABLED', no402('GET 503'), down(503, h('x-vercel-error', 'DEPLOYMENT_PAUSED'))],
  ['no-402', 'vercel-deployment-not-found', 'Vercel: DEPLOYMENT_NOT_FOUND', no402('GET 404'), down(404, h('x-vercel-error', 'DEPLOYMENT_NOT_FOUND'))],
  ['no-402', 'render-service-suspended', 'Render: "Service Suspended"', no402('GET 503'), down(503, h('x-render-routing', 'suspend'))],
  ['no-402', 'render-no-server', 'Render: 404 with "no-server"', no402('GET 404'), down(404, h('x-render-routing', 'no-server'))],
  ['no-402', 'railway-application-not-found', 'Railway: "Application not found"', no402('GET 404'), down(404, h('x-railway-fallback', 'true'))],
  ['no-402', 'railway-application-failed-to-respond', 'Railway: "Application failed to respond"', no402('GET 502'), down(502, h('x-railway-fallback', 'true'))],
  ['no-402', 'cloudflare-530-origin-unreachable', 'Cloudflare: 530, 521 or 525, the server can\'t be reached', no402('GET 530'), down(530, h('cf-ray', 'a1b2c3d4')), '522 523 526 1016 1033 tunnel'],

  ['challenge', 'x402-v1-challenge', 'The endpoint still speaks x402 v1', ['protocol-version', 'warn', 'Uses x402 v1 (JSON body, no challenge header). v1 is deprecated and not indexed by the x402 Bazaar or x402scan.'], {}],
  ['challenge', 'wrong-header-name', 'The challenge is in the wrong header', ['challenge-header', 'warn', 'Challenge sent in "X-PAYMENT-REQUIRED" instead of "PAYMENT-REQUIRED".'], {}],
  ['challenge', 'empty-402-body', 'The 402 has an empty body', ['envelope-body-mirror', 'warn', 'Payment challenge is delivered only via the header, with no JSON body mirror.'], {}],
  ['challenge', 'no-accepts', 'The 402 has no payment options (accepts)', ['accepts-present', 'fail', 'No accepts[] entries in the challenge; clients have nothing to pay against.'], { accepts: [] }],
  ['challenge', 'too-many-options', 'The 402 lists too many payment options', ['accepts-count', 'warn', 'The 402 lists 60 payment options. Doctor checks the first 40, not the rest.'], {}],
  ['challenge', 'resource-url-http', 'resource.url is http behind a proxy', ['resource-url', 'fail', `resource.url is ${URL_.replace('https', 'http')} but the endpoint is served over https.`], {}],
  ['challenge', 'resource-url-missing-or-other', 'resource.url is missing or names another address', ['resource-url', 'warn', 'The challenge has no resource.url.'], {}],
  ['challenge', 'resource-description-missing', 'The 402 doesn\'t say what is for sale', ['resource-metadata', 'warn', 'resource is missing description and mimeType.'], {}],
  ['challenge', 'description-too-long', 'The description is over 500 characters', ['resource-description-length', 'warn', 'resource.description is 612 characters; the CDP facilitator accepts at most 500.'], {}],
  ['challenge', 'browser-paywall-testnet', 'The browser paywall runs in testnet mode', ['paywall', 'fail', 'The browser paywall runs in testnet mode while the endpoint charges on mainnet.'], {}],

  ['option', 'amount-in-dollars', 'The amount is in dollars, not in atomic units', ['accepts[0]-amount', 'warn', 'accepts[0]: amount "0.01" looks like a decimal dollar value, not atomic token units.'], opt({ ...BASE, amount: '0.01' })],
  ['option', 'amount-18-decimals', 'USDC on BNB Chain has 18 decimals', ['accepts[0]-amount', 'warn', 'accepts[0]: amount "10000" looks written for 6-decimal USDC.'], opt({ ...BNB, amount: '10000', extra: { assetTransferMethod: 'permit2' } })],
  ['option', 'amount-zero', 'The price is quoted as $0', ['accepts[0]-amount-zero', 'warn', 'accepts[0]: amount "0": this request is quoted $0, so the price most likely depends on the request.'], { ...opt({ ...BASE, amount: '0' }), method: 'POST' }],
  ['option', 'legacy-network-name', 'network says "base" instead of "eip155:8453"', ['accepts[0]-network', 'warn', 'accepts[0]: network "base" is a v1/legacy name, not a CAIP-2 id.'], opt({ ...BASE, network: 'base' })],
  ['option', 'unknown-scheme', 'The scheme is one that clients don\'t know', ['accepts[0]-scheme', 'warn', 'accepts[0]: scheme "eip3009" names how EVM payments are signed (EIP-3009), not an x402 scheme; x402 clients pay EIP-3009 transfers under "exact", so none of them pays this option.'], opt({ ...BASE, scheme: 'eip3009' })],
  ['option', 'payto-invalid', 'payTo is not a valid address', ['accepts[0]-payto', 'fail', 'accepts[0]: "payTo" is missing or not an EVM address (0x + 40 hex).'], opt({ ...BASE, payTo: '"0x6B0F4651eD42893ab58139938175E4a69f175F25"' })],
  ['option', 'payto-placeholder', 'payTo is still the zero address', ['accepts[0]-payto', 'fail', 'accepts[0]: payTo is the zero address.'], opt({ ...BASE, payTo: '0x0000000000000000000000000000000000000000' })],
  ['option', 'unknown-token', 'The token (asset) is missing or not known', ['accepts[0]-asset', 'warn', 'accepts[0]: "asset" is missing or not a valid contract address.'], opt({ ...BASE, asset: 'USDC' })],
  ['option', 'eip712-domain-missing', 'The token\'s EIP-712 name and version are missing', ['accepts[0]-extra', 'fail', "accepts[0]: extra.name/extra.version (the token's EIP-712 domain) is missing; EIP-3009 signatures cannot be built."], opt({ ...BASE, extra: {} })],
  ['option', 'token-without-eip3009', 'The token has no EIP-3009 transfer', ['accepts[0]-extra', 'fail', "accepts[0]: USDC on BNB Chain has no transferWithAuthorization (EIP-3009), so this EIP-3009 option can't be settled."], opt(BNB)],
  ['option', 'solana-fee-payer-missing', 'Solana: "feePayer is required"', ['accepts[0]-extra', 'fail', 'accepts[0]: no extra.feePayer. Solana clients cannot build the transaction without it ("feePayer is required").'], opt({ ...SOLANA, extra: {} })],
  ['option', 'max-timeout-seconds', 'maxTimeoutSeconds is out of range', ['accepts[0]-timeout', 'warn', 'accepts[0]: maxTimeoutSeconds 0 is outside 1..3600.'], opt({ ...BASE, maxTimeoutSeconds: 0 })],
  ['option', 'only-testnets', 'Only test networks are offered', ['testnet-only', 'warn', 'Only test networks are offered (Base Sepolia): agents paying with real USDC have no option here.'], opt({ ...BASE, network: 'eip155:84532' })],

  ['payout', 'solana-no-usdc-account', 'Solana: the payout wallet has no USDC account', ['solana-payout-account', 'fail', 'payTo has no token account for USDC on Solana. Every settlement fails on-chain until it exists.', { option: 0 }], opt(SOLANA)],
  ['payout', 'solana-splits', 'Solana: the payment splits break the rules', ['solana-splits', 'fail', 'The payment splits (extra.splits) on Solana break the x402 rules. Every facilitator refuses this payment (invalid_exact_svm_splits_invalid).', { option: 0 }], opt(SOLANA)],
  ['payout', 'solana-phantom-rejected', 'Solana: Phantom users can\'t pay', ['solana-wallets', 'warn', 'Solana payments are settled by PayAI, which rejects Phantom: Phantom inserts Lighthouse instructions before the transfer (invalid_exact_svm_smart_wallet_program_not_allowed).'], opt(SOLANA)],
  ['payout', 'algorand-not-opted-in', 'Algorand: the payout account has not opted in to USDC', ['algorand-payout-optin', 'fail', 'payTo has not opted in to ASA 31566704 on Algorand (or the account does not exist). Every payment to it fails until it does.', { option: 0 }], opt(ALGORAND)],
  ['payout', 'stellar-no-trustline', 'Stellar: the payout account has no USDC trustline', ['stellar-payout-trustline', 'fail', 'payTo has no trustline to USDC on Stellar, so every payment to it fails.', { option: 0 }], opt(STELLAR)],
  ['payout', 'xrpl-no-trust-line', 'XRP Ledger: no trust line for the token', ['xrpl-payout-trustline', 'fail', 'payTo has no trust line for RLUSD on the XRP Ledger, so it cannot receive the payment.', { option: 0 }], opt(XRPL)],
  ['payout', 'xrpl-deposit-authorization', 'XRP Ledger: Deposit Authorization refuses buyers', ['xrpl-payout-account', 'fail', "payTo has Deposit Authorization on: it only accepts payments from accounts it pre-authorised, so buyers' payments are refused.", { option: 0 }], opt(XRPL)],
  ['payout', 'xrpl-destination-tag', 'XRP Ledger: a destination tag is required', ['xrpl-payout-account', 'fail', 'payTo requires a destination tag, but the option gives none (extra.destinationTag): payments without one are refused.', { option: 0 }], opt(XRPL)],
  ['payout', 'near-storage-deposit', 'NEAR: the payout account is not registered on the token', ['near-payout-registered', 'fail', 'payTo shop.near is not registered on USDC on NEAR (no storage_deposit), so every payment to it fails.', { option: 0 }], opt(NEAR)],
  ['payout', 'concordium-account-cannot-receive', 'Concordium: the payout account can\'t receive the token', ['concordium-payout-token', 'fail', "payTo can't receive USC on Concordium: the token has an allow list and payTo is not on it. Every payment in it fails at the facilitator.", { option: 0 }], opt({ ...CONCORDIUM, asset: 'USC' })],

  ['chains', 'algorand-network-id', 'Algorand: the network id is too long', ['accepts[0]-network-id', 'warn', 'accepts[0]: network "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=" is the whole genesis hash.'], opt({ ...ALGORAND, network: 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=' })],
  ['chains', 'algorand-fee-payer', 'Algorand: the fee payer is not a valid address', ['accepts[0]-feepayer', 'fail', 'accepts[0]: extra.feePayer "nope" is not a valid Algorand address; clients cannot build the payment group.'], opt({ ...ALGORAND, extra: { feePayer: 'nope' } })],
  ['chains', 'cardano-asset', 'Cardano: the asset is written wrong', ['accepts[0]-asset', 'fail', 'accepts[0]: asset "ADA": the Cardano scheme names ADA "lovelace" (lowercase), the unit amounts count in.'], opt(CARDANO)],
  ['chains', 'cardano-minimum-ada', 'Cardano: the price is below the minimum of about 1 ADA', ['accepts[0]-min-ada', 'warn', "accepts[0]: 0.1 ADA is below Cardano's minimum for one output (about 1 ADA), so a pure-ADA payment of this amount can't be built."], opt({ ...CARDANO, asset: 'lovelace', amount: '100000' })],
  ['chains', 'concordium-asset', 'Concordium: the asset is not a valid token id', ['accepts[0]-asset', 'fail', 'accepts[0]: asset "USD token" is not "CCD" or a Concordium protocol-level token id; a payer can\'t tell what to send.'], opt({ ...CONCORDIUM, asset: 'USD token' })],
  ['chains', 'concordium-fee-payer', 'Concordium: the sponsor account (feePayer) is missing', ['accepts[0]-feepayer', 'warn', "accepts[0]: no extra.feePayer. x402's Concordium scheme (@x402/concordium) needs the facilitator's sponsor account there to build the sponsored transfer; without it clients can't pay this option."], opt({ ...CONCORDIUM, extra: {} })],
  ['chains', 'concordium-buyer-proof', 'Concordium: buyers are asked for a proof nobody checks', ['accepts[0]-buyer-proof', 'warn', 'accepts[0]: extra.buyerProof asks for "over18", which no Concordium facilitator checks; a buyer can\'t prove it and the payment won\'t settle.'], opt({ ...CONCORDIUM, extra: { ...CONCORDIUM.extra, buyerProof: ['over18'] } })],
  ['chains', 'concordium-seller-proof', 'Concordium: the seller proof is for another site', ['concordium-proof', 'warn', 'The Concordium proof is tied to another site.'], opt(CONCORDIUM)],
  ['chains', 'stellar-asset-contract', 'Stellar: the asset must be the USDC contract', ['accepts[0]-asset', 'fail', 'accepts[0]: asset "USDC" is not a Soroban token contract (C…); x402 Stellar clients refuse it ("Invalid Stellar asset address").'], opt(STELLAR)],
  ['chains', 'tron-asset-contract', 'TRON: the asset must be the token contract', ['accepts[0]-asset', 'fail', 'accepts[0]: asset "USDT" is not a TRON token contract (base58, T…); TRON x402 clients need the contract address.'], opt(TRON)],
  ['chains', 'incentiv-asset', 'Incentiv: the option doesn\'t match its facilitator', ['accepts[0]-asset', 'fail', 'accepts[0]: asset is not USDC on Incentiv; the facilitator refuses any other asset (asset_mismatch).'], opt({ ...BASE, scheme: 'incentiv-userop', network: 'eip155:24101', extra: { ...BASE.extra, entryPoint: '0x3eC61c5633BBD7Afa9144C6610930489736a72d4' } })],
  ['chains', 'xrpl-invoice-id', 'XRP Ledger: extra.invoiceId is missing', ['accepts[0]-invoice', 'warn', "accepts[0]: no extra.invoiceId. Agents built on t54's SDK (most of the XRPL AI Hub) refuse to pay an XRPL option without one, and t54's facilitator answers missing_invoice_id."], opt({ ...XRPL, extra: { issuer: XRPL.extra.issuer } })],

  ['schemes', 'circle-gateway-option', 'Circle Gateway: buyers skip the option', ['accepts[0]-extra', 'fail', 'accepts[0]: Circle Gateway option with extra.version "2"; Circle\'s Gateway client only pays "GatewayWalletBatched" version "1", so it skips this option.'], opt({ ...BASE, extra: { ...GATEWAY, version: '2' } })],
  ['schemes', 'gateway-before-exact', 'Circle Gateway stands before the ordinary option', ['accepts-order', 'warn', 'accepts[0] (Circle Gateway) comes before accepts[1] (standard "exact") on Base. x402 clients take the first option they can sign.'], { accepts: [{ ...BASE, extra: GATEWAY }, BASE] }],
  ['schemes', 'batch-settlement', '"batch-settlement" misses a field', ['accepts[0]-extra', 'fail', 'accepts[0]: "batch-settlement" needs extra.receiverAuthorizer (a non-zero EVM address that signs the claims).'], opt({ ...BASE, scheme: 'batch-settlement' })],
  ['schemes', 'auth-capture', '"auth-capture" misses a field', ['accepts[0]-extra', 'fail', 'accepts[0]: "auth-capture" needs extra.captureAuthorizer (the operator, a non-zero EVM address that captures the payment); without it the escrow can\'t be called.'], opt({ ...BASE, scheme: 'auth-capture' })],
  ['schemes', 'upto-facilitator-address', '"upto" misses the facilitator\'s address', ['accepts[0]-extra', 'fail', 'accepts[0]: "upto" needs extra.facilitatorAddress (the facilitator that settles the Permit2 transfer); x402 upto clients refuse to pay without it.'], opt({ ...BASE, scheme: 'upto' })],
  ['schemes', 'upto-network-not-supported', '"upto" on a network without its contract', ['upto-proxy', 'fail', 'The x402 upto proxy (0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002) is not deployed on X Layer, so every "upto" payment on it fails at verify.', { option: 0, hint: 'Use the "exact" scheme on this network.' }], opt({ ...BASE, network: 'eip155:196', asset: '0x74b7f16337b8972027f6196a17a631ac6de26d22', scheme: 'upto', extra: { ...BASE.extra, facilitatorAddress: '0xYourFacilitatorsAddress' } })],
  ['schemes', 'cloudflare-offer', 'A Cloudflare offer in the wrong form', ['accepts[0]-payto', 'warn', 'accepts[0]: payTo is an address; on Cloudflare\'s network it is "merchant", because Cloudflare settles and pays the site out.'], opt(CLOUDFLARE)],
  ['schemes', 'cloudflare-registration', 'Cloudflare: agents can\'t find where to register', ['cloudflare-registration', 'warn', "Cloudflare option without the http-message-signatures extension (info.registrationUrl): agents can't learn where to register the key they sign with."], opt({ ...CLOUDFLARE, payTo: 'merchant' })],
  ['schemes', 'nevermined-plan', 'Nevermined: the plan or agent id is missing', ['accepts[0]-plan', 'warn', 'accepts[0]: plan without an extra.agentId; Nevermined clients pass the agent id when they ask for an access token.'], opt({ scheme: 'nvm:erc4337', network: 'eip155:8453', planId: '12345678901234567890', extra: { version: '1' } })],
  ['schemes', 'lightning-exact', 'Lightning: the option doesn\'t follow the lnbtc scheme', ['lightning-request-hash', 'fail', 'accepts[0]: extra.requestHash is not the http:1 hash of this request; clients compute it themselves and will refuse to pay.', { hint: 'Hash JCS({domain, method, url, bodyHash, headers}) of the request as received (public URL with query, raw body bytes), per the lnbtc spec.' }], opt(BASE)],

  ['mpp', 'mpp-incomplete-challenge', 'MPP: the challenge is incomplete', ['mpp-id', 'fail', 'An MPP challenge has no id; clients send it back with the credential so the server can match the payment.'], {}],
  ['mpp', 'mpp-rejected-credential', 'MPP: a rejected credential gets 400 instead of 402', ['mpp-bad-credential', 'warn', 'A malformed Payment credential gets HTTP 400; clients expect 402 with a fresh challenge.'], {}],
  ['mpp', 'mpp-credential-not-verified', 'MPP: a made-up credential gets the answer', ['mpp-bad-credential', 'fail', 'A made-up Payment credential got HTTP 200: the resource is served without a valid payment.'], {}],
  ['mpp', 'mpp-credential-crash', 'MPP: a malformed credential crashes the endpoint', ['mpp-bad-credential', 'fail', 'A malformed Payment credential crashes the endpoint (HTTP 500).'], {}],
  ['mpp', 'mpp-realm', 'MPP: the realm is not your host', ['mpp-realm', 'warn', 'realm="my api" isn\'t this host (api.example.com).'], {}],
  ['mpp', 'mpp-stripe', 'MPP: the Stripe details are incomplete', ['mpp-stripe', 'fail', '[stripe] methodDetails.networkId is missing (your Stripe profile id).'], {}],
  ['mpp', 'l402-challenge', 'L402: the challenge or invoice is not valid', ['l402-expiry', 'fail', 'The invoice in the L402 challenge has expired.', { hint: 'Make a fresh invoice for every 402, and check the server clock.' }], {}],
  ['mpp', 'l402-credential-not-verified', 'L402: a made-up preimage gets the answer', ['l402-bad-credential', 'fail', 'A made-up preimage got HTTP 200: the resource is served without a payment.'], {}],
  ['mpp', 'x401-proof-request', 'x401: the proof request can\'t be read', ['x401', 'warn', 'x401: the PROOF-REQUEST header is not base64url-encoded JSON, so agents cannot read what proof is asked.', { hint: 'PROOF-REQUEST: one unpadded base64url JSON object { scheme: "x401", version, credential_requirements: { digital: { requests: [{ protocol: "openid4vp-v1-signed", data }] } } }, as the x401 SDK builds it.' }], {}],
  ['mpp', 'mcp-payment-required', 'MCP: a paid tool doesn\'t say how to pay', ['mcp-payment-text', 'fail', 'my_tool: the payment requirement is only in structuredContent; clients that read the text of the result miss it.', { hint: '@x402/mcp sends both; if you build the result yourself, add { type: "text", text: JSON.stringify(paymentRequired) }.' }], {}],
  ['mpp', 'mcp-tool-descriptions', 'MCP: the tools don\'t say that they cost money', ['mcp-paid-tools', 'warn', 'No tool description says it is paid.', { hint: 'If some tools are paid, say so in the description ("Paid ($0.01 USDC via x402): …"); agents choose tools by their description. If all are free, say "free" in each.' }], {}],

  ['found', 'bazaar-declaration', 'The CDP Bazaar can\'t list the route', ['bazaar', 'warn', 'No Bazaar discovery extension; agents cannot find this resource through the x402 Bazaar.'], {}],
  ['found', 'bazaar-other-address', 'The Bazaar lists the route under an old address', ['bazaar-listing', 'warn', 'The CDP Bazaar lists this route (same payTo) only under https://old.example.net.'], {}],
  ['found', 'bazaar-drops-after-30-days', 'The Bazaar is about to drop the route', ['bazaar-last-payment', 'warn', 'The CDP Bazaar counted the last settled payment for this route 25 days ago; it drops a route after 30 days without one.'], {}],
  ['found', 'bazaar-output-example', 'The output example doesn\'t match its schema', ['bazaar-output', 'warn', 'Output example does not match its schema: score must be a number.'], {}],
  ['found', 'coinbase-validator-rejects', 'Coinbase\'s validator rejects the endpoint', ['cdp-validate', 'warn', "Coinbase's own validator (CDP) rejects this endpoint for the Bazaar."], {}],
  ['found', 'openapi-missing', 'There is no /openapi.json', ['openapi-present', 'warn', 'No /openapi.json (HTTP 404).'], {}],
  ['found', 'openapi-title-and-guidance', 'openapi.json has no title or guidance', ['openapi-guidance', 'warn', 'Missing info.x-guidance, the field agents read to judge whether your service fits their task.'], {}],
  ['found', 'x402scan-ownership-proof', 'x402scan ignores the ownership proof', ['openapi-ownership', 'warn', 'ownershipProofs sits at the top level of openapi.json, where x402scan ignores it.'], {}],
  ['found', 'well-known-other-domain', '/.well-known/x402 lists another domain', ['well-known', 'warn', '/.well-known/x402 lists resources on https://old.example.net, not on https://api.example.com.'], {}],
  ['found', 'well-known-too-large', '/.well-known/x402 is too large to read', ['well-known', 'warn', '/.well-known/x402 is too large to read (over 2.0 MB), so Doctor could not check its list; crawlers may give up on it too.'], {}],
  ['found', 'x402-merchant', 'The x402-merchant extension is incomplete', ['merchant', 'warn', 'x402-merchant extension: info.name is missing.'], {}],
  ['found', 'poppy-json', 'poppy.json has a mistake', ['poppy', 'warn', '/.well-known/poppy.json is not valid.'], {}],

  ['trust', 'payout-address-changes', 'The payout address changes with every 402', ['payto-stable', 'warn', 'The payout address changes from one 402 to the next.'], {}],
  ['trust', 'head-request-free', 'A HEAD request runs your handler for free', ['head-unpaid', 'warn', 'HEAD answers 200 without payment, while GET asks for 402.'], {}],
  ['trust', 'payment-identifier', 'The payment-identifier extension stops buyers', ['payment-identifier', 'warn', 'payment-identifier is required (info.required: true): a buyer whose client adds no id gets 400.'], {}],
  ['trust', 'refusal-url', 'The refusal url can\'t be used', ['refusal-extension', 'warn', "Refusal url (missing): buyers only send to an https url on the resource's own site."], {}],
  ['trust', 'signed-offers', 'A signed offer doesn\'t match the 402', ['signed-offers', 'warn', 'Signed offers (x402 Offer and Receipt extension): an offer names other terms than any accepts entry.'], {}],
  ['trust', 'base-builder-code', 'The Base Builder Code is incomplete', ['builder-code', 'warn', 'Base Builder Code: info.a (the app code) is missing.'], {}],
  ['trust', 'erc-8004-registration', 'The ERC-8004 registration file has a mistake', ['agent-identity', 'warn', '/.well-known/agent-registration.json is not an ERC-8004 registration file (it needs "type": "https://eips.ethereum.org/EIPS/eip-8004#registration-v1" and a name).'], {}],
  ['trust', 'erc-8004-payee-not-bound', 'ERC-8004: the payout address is not tied to the agent', ['payee-identity', 'warn', 'Not every payTo is bound to this agent (ERC-8004 payee verification): agent #1234 at block 1.', { payees: [{ network: 'eip155:8453', payTo: PAY_TO }] }], {}],

  ['better', 'add-payment-identifier', 'Let buyers retry without paying twice', ['payment-identifier', 'info', 'No payment-identifier extension.'], {}],
  ['better', 'add-refusal-url', 'Hear why a buyer did not pay', ['refusal-extension', 'info', 'No refusal url.'], {}],
  ['better', 'add-builder-code', 'Add a Base Builder Code', ['builder-code', 'info', 'No Base Builder Code.'], {}],
  ['better', 'add-erc-8004-identity', 'Give the service an ERC-8004 identity', ['agent-identity', 'info', 'No ERC-8004 registration file.'], {}],
  ['better', 'add-ownership-proof', 'Prove to x402scan that the site is yours', ['openapi-ownership', 'info', 'No ownership proof in openapi.json.'], {}],
  ['better', 'add-well-known-x402', 'Publish /.well-known/x402', ['well-known', 'info', 'No /.well-known/x402 (HTTP 404).'], {}],
  ['better', 'name-well-known-resources', 'Name each route in /.well-known/x402', ['well-known-names', 'info', '2 of 2 resource(s) in /.well-known/x402 have no name and description.'], {}],
  ['better', 'add-merchant-name', 'Name yourself for GoPlausible\'s catalog', ['merchant', 'info', 'No x402-merchant extension.'], {}],
  ['better', 'add-output-schema', 'Add a schema next to the output example', ['bazaar-output', 'info', 'Output example declared without an output schema.'], {}],
  ['better', 'add-browser-paywall', 'Add a paywall for people with a browser', ['paywall', 'info', 'No browser paywall.'], {}],
  ['better', 'add-contact-email', 'Add a contact address to openapi.json', ['openapi-contact', 'info', 'No info.contact.email in openapi.json.'], {}],
  ['better', 'describe-the-input', 'Describe the input in openapi.json', ['openapi-input-schema', 'info', 'Paid operations without parameters or requestBody: GET /v1/report. x402scan does not register a paid operation without an input schema.'], {}],
  ['better', 'mark-free-routes', 'Mark the free routes in openapi.json', ['openapi-free-routes', 'info', 'Operations with neither x-payment-info nor "security": []: GET /health.'], {}],
  ['better', 'add-skill-md', 'Publish /skill.md for agents', ['agent-instructions', 'info', 'No /skill.md or /llms.txt.'], {}],
  ['better', 'add-poppy-json', 'Publish poppy.json for personal agents', ['poppy', 'info', 'No /.well-known/poppy.json.'], {}],
];

// What Doctor itself says about the example's option; null for a check that isn't about the option alone.
function ownCheck(id, accepts) {
  if (!id.startsWith('accepts[0]-')) return null;
  const checks = [];
  checkAccepts(accepts, checks);
  const own = checks.find((c) => c.id === id && c.status !== 'pass');
  if (!own) throw new Error(`recipe book: Doctor finds no ${id} in the example`);
  return own;
}

function report([, , , check, r]) {
  const method = r.method || 'GET';
  const accepts = r.accepts || [BASE];
  const own = ownCheck(check[0], accepts);
  const [id, status, message, extra] = own ? [own.id, own.status, own.message, own] : check;
  return {
    url: URL_,
    method: r.probes ? null : method,
    overall: status === 'info' ? 'pass' : status,
    checks: [{ id, status, message, group: 'challenge', ...extra }],
    challenge: r.challenge === null ? null : { x402Version: 2, resource: { url: URL_, description: 'A report on one company', mimeType: 'application/json' }, accepts },
    probes: (r.probes || [{ method, status: 402, headers: { 'x-powered-by': 'Express' } }]).map((p) => ({ ...p, method })),
  };
}

function buildBook() {
  return ENTRIES.map((e) => {
    const [group, slug, title, [check]] = e;
    const seen = report(e);
    const { status, message } = seen.checks[0];
    const out = buildFixes(seen);
    const fix = (status === 'info' ? out.improvements : out.fixes)[0] || null;
    return { group, slug, title, find: e[5] || '', check: check.replace(/^accepts\[0\]/, 'accepts[…]'), status, message, recipe: fix?.recipe || null, fix, option: seen.challenge?.accepts[0] };
  });
}

let book = null;
const recipeBook = () => (book ||= buildBook());

module.exports = { GROUPS, recipeBook };
