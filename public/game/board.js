// The scoreboard: who came home with the most. The server hands out the street and plays the game again before a score counts
// (lib/game-scores.js in x402 Doctor). Where there is no server, the best nights on this device are shown instead.
import { usd, RULES } from './rules.js';
const $ = s => document.querySelector(s), el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x !== undefined) e.textContent = x; return e; };
const API = '/api/v1/game/', FRESH = 90 * 60e3;
const ask = async (what, body) => { const c = new AbortController(), k = setTimeout(() => c.abort(), 9000); try { const r = await fetch(API + what, body === undefined ? { signal: c.signal } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: c.signal }), j = await r.json().catch(() => null); if (!r.ok || !j) throw Object.assign(new Error(j?.message || 'The scoreboard does not answer now.'), { code: j?.error, status: r.status }); return j; } finally { clearTimeout(k); } };
export class Board {
  constructor(store) { this.store = store; this.data = null; this.run = null; this.away = false; this.tab = 'today'; this.mine = null; }
  // a street from the server, fetched before it is needed so that the game starts at once
  async fetchRun() { this.run = null; try { const r = await ask('run', {}); if (r.rules !== RULES) throw new Error('old page'); this.run = { ...r, at: Date.now() }; this.away = false; } catch { this.away = true; } }
  takeRun() { const r = this.run && Date.now() - this.run.at < FRESH ? this.run : null; this.run = null; return r; }
  async refresh() { try { this.data = await ask('scores'); this.away = false; if (!this.data.today.top.length && this.data.all.top.length && this.tab === 'today' && !this.picked) this.tab = 'all'; } catch { this.away = true; } this.draw(); }
  local() { return this.store.get('nights', []); }
  keepLocal(e) { const l = [...this.local(), e].sort((a, b) => b.cents - a.cents).slice(0, 10); this.store.set('nights', l); }
  // the place this score would get, or null when the board is full of better ones
  place(cents, part = 'today') { const d = this.data?.[part]; if (!d) return null; const n = d.scores.filter(c => c >= cents).length + 1; return n <= this.data.keep ? n : null; }
  async save(name, g) { const r = await ask('scores', { ...g, name }); this.store.set('name', name); this.data = r.scores; this.mine = r.saved; if (!r.place.today && r.place.all) this.tab = 'all'; this.draw(); return r; }
  draw() {
    for (const box of document.querySelectorAll('.board')) {
      const online = !!this.data, tab = online ? this.tab : 'here', l = online ? this.data[tab].top : this.local().slice(0, 10); box.textContent = ''; const head = el('div', 'bh'); head.append(el('h3', '', online ? 'Scoreboard' : 'Best nights on this device'));
      if (online) { const t = el('div', 'tabs'); for (const [k, n] of [['today', 'Today'], ['all', 'All time']]) { const b = el('button', '', n); b.type = 'button'; b.setAttribute('aria-pressed', k === tab); b.addEventListener('click', () => { this.picked = 1; this.tab = k; const had = box; this.draw(); [...had.querySelectorAll('.tabs button')][k === 'today' ? 0 : 1].focus(); }); t.append(b); } head.append(t); } box.append(head);
      if (!l.length) box.append(el('p', 'none', online ? 'Nobody yet today. The first place is free.' : 'Come home richer and your night stands here.'));
      else { const ol = el('ol'); let seen = false; l.forEach((e, i) => { const me = !seen && this.mine && e.name === this.mine.name && e.cents === this.mine.cents, li = el('li', me ? 'me' : ''); if (me) seen = true; li.append(el('i', '', String(l.findIndex(x => x.cents === e.cents) + 1)), el('b', '', e.name || '···'), el('span', '', usd(e.cents)), el('em', '', `${e.streets} street${e.streets > 1 ? 's' : ''}`)); ol.append(li); }); box.append(ol); }
      if (online && this.data.kept !== 'always') box.append(el('p', 'none', 'Kept until the next restart of the server.'));
    }
  }
}
