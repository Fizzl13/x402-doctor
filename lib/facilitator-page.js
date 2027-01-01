// GET /facilitator in a browser: the same facts as the JSON (lib/facilitator-service.js info()), as a page a seller
// can read. Agents and curl keep getting JSON: the page is only served when the request prefers text/html.
// The top bar, the footer, the icon and the stylesheets are the ones of public/facilitators.html, so they can't drift apart.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const shared = fs.readFileSync(path.join(__dirname, '..', 'public', 'facilitators.html'), 'utf8');
const part = (from, to) => { const i = shared.indexOf(from), j = shared.indexOf(to, i); if (i < 0 || j < 0) throw new Error(`facilitators.html has no ${from}`); return shared.slice(i, j + to.length); };
const ICON = part('<link rel="icon"', '>');
const STYLES = part('<link rel="preload"', '</head>').replace('</head>', '').trim();
const TOP = part('<header class="topbar">', '</header>');
const FOOT = part('<footer>', '</footer>');

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const NEAR = 'near:mainnet';
const GUIDE_NEAR = 'https://fizzl.eu/guides/accept-usdc-near-x402/';

function codeFor(url) {
  return `import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "${url}",
  // Only needed after the free settles of the day:
  createAuthHeaders: async () => ({
    settle: { "x-credit-key": process.env.DOCTOR_CREDIT_KEY },
  }),
});`;
}

// The picture: what happens to one payment here before the seller has the money (lib/facilitator-service.js settle).
// Without motion (prefers-reduced-motion) everything simply stands there, lit.
const STEPS = ['Signature, amount, balance', 'OFAC list: payer and seller', 'Network fee: paid here'];
const PICTURE = `<svg class="pic f-pic" viewBox="0 0 400 440" role="img" aria-label="The buyer signs a payment. The facilitator checks the signature, the amount and the balance, screens payer and seller against the OFAC list, and pays the network fee. The seller receives USDC.">
      <style>
        @media (max-width:900px){.hero .f-pic{width:min(100%,330px);order:0;margin:12px auto 0}}
        .f-line{stroke:#61f5c3;stroke-opacity:.3;stroke-width:2;stroke-dasharray:5 6}
        .f-box{fill:#061413;stroke:#61f5c3;stroke-opacity:.38;stroke-width:1.5}
        .f-t{fill:#f4f8f7;font:600 21px 'IBM Plex Sans Condensed','Arial Narrow',sans-serif}
        .f-s{fill:#a9b8b4;font:400 15px 'IBM Plex Sans',sans-serif}
        .f-tick{fill:none;stroke:#61f5c3;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}
        .f-glow{fill:none;stroke:#61f5c3;stroke-width:2.5}
        .f-dot{fill:#61f5c3;opacity:0}
        @media (prefers-reduced-motion:no-preference){
          .f-dot{animation:f-dot 7s linear infinite}
          .f-tick{animation:f-tick 7s linear infinite both}
          .f-k1{animation-name:f-k1}.f-k2{animation-name:f-k2}.f-k3{animation-name:f-k3}
          .f-glow{animation:f-glow 7s linear infinite both}
        }
        @keyframes f-dot{0%,3%{opacity:0;transform:translateY(0)}5%{opacity:1}15%{opacity:1;transform:translateY(48px)}17%,64%{opacity:0;transform:translateY(48px)}65%{opacity:0;transform:translateY(264px)}67%{opacity:1}77%{opacity:1;transform:translateY(312px)}79%,100%{opacity:0;transform:translateY(312px)}}
        @keyframes f-k1{0%,22%{opacity:.14}26%,94%{opacity:1}100%{opacity:.14}}
        @keyframes f-k2{0%,37%{opacity:.14}41%,94%{opacity:1}100%{opacity:.14}}
        @keyframes f-k3{0%,52%{opacity:.14}56%,94%{opacity:1}100%{opacity:.14}}
        @keyframes f-glow{0%,77%{opacity:0}80%,92%{opacity:1}100%{opacity:0}}
      </style>
      <path class="f-line" d="M200 68V116M200 332V380"/>
      <rect class="f-box" x="90" y="8" width="220" height="60" rx="16"/><text class="f-t" x="200" y="45" text-anchor="middle">Buyer signs</text>
      <rect class="f-box" x="22" y="116" width="356" height="216" rx="20"/><text class="f-t" x="48" y="156">Facilitator</text>
      ${STEPS.map((s, i) => `<path class="f-tick f-k${i + 1}" d="m50 ${197 + i * 48} 7 7 13-15"/><text class="f-s" x="86" y="${203 + i * 48}">${s}</text>`).join('')}
      <rect class="f-box" x="90" y="380" width="220" height="52" rx="16"/><rect class="f-glow" x="90" y="380" width="220" height="52" rx="16"/><text class="f-t" x="200" y="413" text-anchor="middle">Seller gets USDC</text>
      <circle class="f-dot" cx="200" cy="68" r="6"/>
    </svg>`;

function renderFacilitatorPage(info) {
  const near = info.near;
  const by = (info.today && info.today.by_network) || {};
  const n = (v) => Number(v).toLocaleString('en-US');
  const row = (label, network) => {
    const t = by[network];
    return t ? `<tr><td>${esc(label)}</td><td class="num">${n(t.settled)}</td><td class="num">${n(t.refused)}</td><td class="num">${n(t.daily_max)}</td></tr>` : '';
  };
  const today = row('Solana', SOLANA) + row('NEAR', NEAR);
  const off = info.enabled ? '' : '<p class="sub no">The facilitator is switched off here right now: verify and settle answer 503.</p>';
  const title = 'x402 facilitator for USDC on Solana and NEAR';
  const about = 'An x402 facilitator any seller can use for USDC on Solana and on NEAR. Verify is free, the first settles a day per payTo are free, payer and payTo are screened against OFAC, and on NEAR the relayer pays the gas.';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title} | x402 Doctor</title>
<meta name="description" content="${about}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${about}">
<meta property="og:url" content="${esc(info.url)}">
<meta property="og:image" content="https://x402-doctor.fizzl.eu/media/og/facilitators.jpg?v=1">
<link rel="canonical" href="${esc(info.url)}">
<link rel="alternate" type="application/json" href="${esc(info.url)}">
${ICON}
${STYLES}
</head>
<body>
<div class="wrap">
  ${TOP}

  <main>
  <div class="hero">
    <div>
      <h1>An x402 facilitator for USDC on Solana and NEAR</h1>
      <p class="sub">Open to any seller. Point your x402 resource server at the address below and nothing else in your code changes. Agents reading this page get the same facts as JSON.</p>
      <code class="snippet">${esc(info.url)}</code>
      ${off}
    </div>
    ${PICTURE}
  </div>

  <section class="row">
    <div class="side"><h2>USDC on Solana</h2></div>
    <div class="main">
      <ul>
        <li>${esc((info.pricing && info.pricing.settle) || 'Off right now')}</li>
        <li>Fee payer <code>${esc(info.fee_payer || 'not set')}</code> pays the network fee</li>
        <li>Payments signed in Phantom settle too</li>
        <li>Payments from an agent's own wallet settle too: a <a href="https://developers.metaplex.com/core">Metaplex Core</a> agent pays through Core <code>Execute</code>, its owner signs. Live since 12 Dec 2026: <a href="https://solscan.io/tx/2q8Jq8aUX6Eo7HUsjMzYyxvXZckmRuDXvP9KUZmZpXnEoqivzE7JHxHxPCQnLghCCG3FpRVsLFGNvMR87BFJABys">an Ichimoku signal</a> and, through Fizzl Pay, <a href="https://solscan.io/tx/3NTVr5eqwYKBZQSpZML3bmJRjyLL1h5qnTUohNYRRqtenRPB2rVHpNEnGw3UbkMaaXMYwRjvnhwVLp322gvzTGJB">an API on Base</a>. <a href="https://ichimoku-signal.fizzl.eu/metaplex-agent">Try it</a></li>
        <li>Scheme <code>exact</code>, network <code>${esc(SOLANA)}</code></li>
      </ul>
    </div>
  </section>
${near ? `
  <section class="row">
    <div class="side"><h2>USDC on NEAR</h2></div>
    <div class="main">
      <ul>
        <li>${esc(near.settle)}</li>
        <li>Relayer <code>${esc(near.relayer || 'not set')}</code> pays the gas; buyer and seller need no NEAR</li>
        <li>Your payTo must be registered on the USDC contract once (<code>storage_deposit</code>, about 0.00125 NEAR)</li>
        <li>Scheme <code>exact</code>, network <code>${esc(NEAR)}</code>, USDC <code>${esc(near.asset)}</code></li>
      </ul>
    </div>
  </section>
` : ''}
  <section class="row">
    <div class="side"><h2>On every settle</h2></div>
    <div class="main">
      <ul>
        <li>Payer and payTo are screened against the OFAC SDN list first; a listed address is refused, and so is every settle while the list can't be read.</li>
        <li>Each signed payment settles once.</li>
        <li>Verify is free. Past the free settles, each settle takes credits from a prepaid key (<a href="${esc(info.pricing && info.pricing.credits)}">credit packs</a>, sent as <code>x-credit-key</code>); a settle that fails gives its credit back.</li>
      </ul>
    </div>
  </section>

  <section class="row">
    <div class="side"><h2>Use it</h2></div>
    <div class="main">
      <div class="do"><pre tabindex="0" role="group" aria-label="Example code"><code>${esc(codeFor(info.url))}</code></pre>
      <p>Register the scheme for each network you offer: <code>ExactSvmScheme</code> from <code>@x402/svm/exact/server</code> for Solana (the library fills <code>extra.feePayer</code> from <code>/supported</code>), <code>ExactNearScheme</code> from <code>@x402/near/exact/server</code> for NEAR. Step by step for NEAR, with working code: <a href="${GUIDE_NEAR}">Accept USDC on NEAR with x402</a>.</p>
      <p>Endpoints: <code>${esc(info.endpoints && info.endpoints.supported)}</code>, <code>${esc(info.endpoints && info.endpoints.verify)}</code>, <code>${esc(info.endpoints && info.endpoints.settle)}</code>.</p></div>
    </div>
  </section>
${today ? `
  <section class="row">
    <div class="side"><h2>Today</h2><p class="note">${esc(info.today.day)}, UTC. Counted since the service last started.</p></div>
    <div class="main">
      <div class="tbl"><table>
        <tr><th>Network</th><th class="num">Settled</th><th class="num">Refused</th><th class="num">Daily max</th></tr>
        ${today}
      </table></div>
    </div>
  </section>
` : ''}
  <section class="row">
    <div class="side"><h2>Other facilitators</h2></div>
    <div class="main"><p>For another network: <a href="/facilitators">which facilitators answer now, and what each one settles</a>. Or <a href="/">check your own 402 for free</a>.</p></div>
  </section>
  </main>

  ${FOOT}
</div>
</body>
</html>`;
}

module.exports = { renderFacilitatorPage };
