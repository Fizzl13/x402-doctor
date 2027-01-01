// /tools: x402 Forge's tools sold by x402 Doctor, from GET /api/v1/tools: one fold per category, and a search.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  // Forge's categories (the same words as the Trust Index), in the order people get them. One we don't know yet keeps its own word.
  const GROUPS = {
    finance: 'Money, banking and tax', places: 'Addresses and phone numbers', data: 'Numbers, dates and codes', crypto: 'Crypto addresses and keys',
    onchain: 'On-chain data and transactions', agents: 'Helpers for agents', dev: 'Developer tools', security: 'Security', ai: 'AI', search: 'Search', media: 'Media', social: 'Social',
  };
  const ORDER = Object.keys(GROUPS);
  const groupOf = (t) => (typeof t.category === 'string' && t.category ? t.category : 'other');
  const place = (g) => (g === 'other' ? 999 : ORDER.includes(g) ? ORDER.indexOf(g) : 500);
  const title = (g) => (Object.hasOwn(GROUPS, g) ? GROUPS[g] : g === 'other' ? 'More tools' : g[0].toUpperCase() + g.slice(1));
  const open = new Set(); // the folds the reader opened, kept while searching
  let tools = [];

  function item(t) {
    const box = el('div');
    const top = el('div', 'top');
    top.append(el('b', '', t.name), el('span', 'mono', t.price));
    const url = el('a', 'mono', t.url.replace(/^https:\/\/[^/]+/, ''));
    url.href = t.url;
    box.append(top, el('p', '', t.question || t.description), url);
    return box;
  }

  function draw() {
    const words = $('q').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const shown = tools.filter((t) => { const hay = `${t.name} ${t.slug} ${t.question || ''} ${t.description} ${title(groupOf(t))} ${groupOf(t)}`.toLowerCase(); return words.every((w) => hay.includes(w)); });
    $('count').textContent = words.length ? `${shown.length} of ${tools.length} tools match.` : `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}. Prices are per call.`;
    const groups = new Map();
    for (const t of shown) groups.set(groupOf(t), [...(groups.get(groupOf(t)) || []), t]);
    const names = [...groups.keys()].sort((a, b) => place(a) - place(b) || a.localeCompare(b));
    $('list').replaceChildren(...names.map((g) => {
      const some = groups.get(g);
      const fold = el('details', 'grp');
      // A search opens what it finds; a list without categories is one group and has nothing to fold.
      fold.open = words.length > 0 || names.length === 1 || open.has(g);
      const head = el('summary');
      const about = el('span', 'n', ` ${some.length}\u00a0${some.length === 1 ? 'tool' : 'tools'}`);
      head.append(el('b', '', title(g)), about);
      const goods = el('div', 'goods');
      goods.append(...some.map(item));
      fold.append(head, goods);
      head.addEventListener('click', () => { if (!words.length) { if (fold.open) open.delete(g); else open.add(g); } });
      return fold;
    }));
  }

  // "USDC on Base, Solana and NEAR; RLUSD or XRP on XRP Ledger": each coin once, with its networks.
  function payWith(nets) {
    const by = new Map();
    for (const n of nets) by.set(n.coins, [...(by.get(n.coins) || []), n.name]);
    const and = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}` : a[0]);
    return [...by].map(([coins, names]) => `${coins} on ${and(names)}`).join('; ');
  }

  $('ask').addEventListener('submit', (e) => e.preventDefault());
  $('q').addEventListener('input', draw);
  fetch('/api/v1/tools').then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then((d) => {
    tools = Array.isArray(d.tools) ? d.tools : [];
    const nets = Array.isArray(d.pay_with) ? d.pay_with : [];
    if (nets.length) { $('nets').textContent = `Pay with ${payWith(nets)}.`; $('nets').hidden = false; }
    draw();
  }).catch(() => {
    $('count').textContent = "The list of tools can't be loaded right now. Try again in a minute, or see them on forge.fizzl.eu.";
  });
})();
