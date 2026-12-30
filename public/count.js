'use strict';
// Counts a visit to this page, and says so. Fizzl's own counter: which page, and the name of the site whose link brought you. No account, no
// number for you, no IP address kept, nothing of anybody else's. The bar at the bottom says so once, with a button to turn it off. The answer
// is a cookie on .fizzl.eu (fizzl_count), the same one as https://wallet.fizzl.eu/count-off, so it holds on every Fizzl site that counts. Browsers
// drop such a cookie sooner than asked (after 400 days, or a week without a visit), so every visit renews a "no".
// Do Not Track and Global Privacy Control count nothing and show no bar. This file reads nothing from the page: a vault's key may be on it.
(() => {
  const n = navigator, KEEP = { yes: 31536000, no: 157680000 };
  if (n.doNotTrack === '1' || window.doNotTrack === '1' || n.globalPrivacyControl || n.webdriver) return;
  const keep = (v) => { document.cookie = `fizzl_count=${v}; max-age=${KEEP[v]}; path=/; SameSite=Lax; Secure${/(^|\.)fizzl\.eu$/.test(location.hostname) ? '; domain=.fizzl.eu' : ''}`; };
  const said = () => document.cookie.match(/(?:^|;\s*)fizzl_count=(yes|no)(?:;|$)/)?.[1], before = said();
  if (before === 'no') { keep('no'); return; }
  let from = ''; try { from = document.referrer ? new URL(document.referrer).hostname : ''; } catch { /* no name */ }
  const body = JSON.stringify({ kind: 'view', path: location.pathname, ...(from && !/(^|\.)fizzl\.eu$/.test(from) ? { from } : {}) });
  fetch('https://wallet.fizzl.eu/api/public/usage/site', { method: 'POST', body, keepalive: true, credentials: 'omit' }).catch(() => {}); // no cookies along
  if (before === 'yes') return;

  const el = (tag, text, more = {}) => Object.assign(document.createElement(tag), { textContent: text }, more);
  const style = el('style', '.count-bar{position:fixed;left:12px;right:12px;bottom:12px;z-index:50;max-width:640px;margin:0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 10px 10px 16px;border:1px solid rgba(97,245,195,.28);border-radius:12px;background:#020708;color:#dfe8e6;font:15px/1.4 "IBM Plex Sans",system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.45)}.count-bar p{margin:0;flex:1 1 260px;min-width:0}.count-bar a{color:#61f5c3;white-space:nowrap}.count-bar button{flex:none;min-height:40px;margin:0;padding:8px 16px;border:1px solid #61f5c3;border-radius:999px;background:transparent;color:#61f5c3;font:600 14px/1 "IBM Plex Sans",system-ui,sans-serif;cursor:pointer}.count-bar button:hover,.count-bar button:focus-visible{background:#61f5c3;color:#02100c}@media print{.count-bar{display:none}}');
  const bar = el('div', '', { className: 'count-bar' }), says = el('p', 'I count visits to this page: how many, and from which site. Nothing about who you are. ');
  bar.setAttribute('role', 'region'); bar.setAttribute('aria-label', 'Visit counter');
  says.setAttribute('role', 'status'); says.append(el('a', 'Privacy', { href: 'https://fizzl.eu/privacy/#3-cookies', target: '_blank', rel: 'noopener' }));
  const fine = el('button', 'Fine', { type: 'button' }), off = el('button', 'Don\'t count me', { type: 'button' });
  const page = document.body, close = () => { bar.remove(); page.style.paddingBottom = ''; };
  fine.addEventListener('click', () => { keep('yes'); close(); });
  off.addEventListener('click', () => {
    keep('no'); const kept = said() === 'no';
    fine.remove(); off.remove(); says.tabIndex = -1; says.focus();
    says.textContent = kept ? 'Done. My counter skips this browser from now on, on every Fizzl site.' : 'Your browser did not let me save that. Turn on Do Not Track or Global Privacy Control: that stops my counter too.';
    setTimeout(close, kept ? 6000 : 15000);
  });
  bar.append(says, off, fine); document.head.append(style); page.prepend(bar); // first on the page for a keyboard
  page.style.paddingBottom = `${bar.offsetHeight + 24}px`; // the last links stay reachable above the bar
})();
