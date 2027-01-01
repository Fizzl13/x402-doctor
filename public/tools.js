// /tools: x402 Forge's tools sold by x402 Doctor, from GET /api/v1/tools, with a search.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  let tools = [];
  let payWith = '';
  function draw() {
    const words = $('q').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const shown = tools.filter((t) => { const hay = `${t.name} ${t.slug} ${t.description}`.toLowerCase(); return words.every((w) => hay.includes(w)); });
    $('count').textContent = words.length ? `${shown.length} of ${tools.length} tools match.` : `${tools.length} tools.`;
    $('list').replaceChildren(...shown.map((t) => {
      const card = el('div', 'card');
      const top = el('div', 'top');
      top.append(el('b', '', t.name), el('span', 'mono', `${t.price} a call`));
      const url = el('p', 'note mono');
      const a = el('a', '', t.url.replace(/^https:\/\/[^/]+/, ''));
      a.href = t.url;
      url.append(a);
      card.append(top, el('p', 'note', t.description), url);
      if (payWith) card.append(el('p', 'note', `Pay with ${payWith}.`));
      return card;
    }));
  }
  $('ask').addEventListener('submit', (e) => e.preventDefault());
  $('q').addEventListener('input', draw);
  fetch('/api/v1/tools').then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then((d) => {
    tools = Array.isArray(d.tools) ? d.tools : [];
    const nets = Array.isArray(d.pay_with) ? d.pay_with : [];
    payWith = nets.map((n) => `${n.coins} on ${n.name}`).join(', ');
    if (nets.length) $('nets').textContent = ` (${nets.slice(0, 3).map((n) => `${n.coins} on ${n.name}`).join(', ')}${nets.length > 3 ? ' and more' : ''})`;
    draw();
  }).catch(() => {
    $('count').textContent = "The list of tools can't be loaded right now. Try again in a minute, or see them on forge.fizzl.eu.";
  });
})();
