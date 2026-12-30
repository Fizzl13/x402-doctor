// Pay or walk away? The rules of the game, without any picture: a night, its shops, the scouts, the purse and the Drainer.
// Money is in cents. Nothing here is real money, and every shop name is made up. The kinds of faults are real ones.
export function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export const usd = c => (c < 0 ? '-$' : '$') + (Math.abs(c) / 100).toFixed(2);
export const TRADES = [
  { id: 'weather', job: 'Get tomorrow\'s forecast', board: 'FORECAST', unit: 'per question', names: ['WEATHER SHOP', 'RAIN & SHINE', 'STORM GLASS'] },
  { id: 'news', job: 'Get tonight\'s headlines', board: 'HEADLINES', unit: 'per paper', names: ['LATE EDITION', 'THE NIGHT PAPER', 'INK & CO'] },
  { id: 'maps', job: 'Find a way to the harbour', board: 'ROUTES', unit: 'per route', names: ['NORTH STAR MAPS', 'OLD TOWN MAPS', 'THE COMPASS'] },
  { id: 'words', job: 'Translate a letter', board: 'WORDS', unit: 'per page', names: ['TWO TONGUES', 'THE INTERPRETER', 'WORD FOR WORD'] },
  { id: 'photo', job: 'Sharpen an old photo', board: 'PICTURES', unit: 'per picture', names: ['THE DARKROOM', 'SILVER PRINT', 'LIGHT & LENS'] },
  { id: 'prices', job: 'Get the price of gold', board: 'PRICES', unit: 'per price', names: ['MARKET DESK', 'THE TICKER', 'BULL & BEAR'] },
  { id: 'books', job: 'Look up a rare book', board: 'ANSWERS', unit: 'per answer', names: ['THE READING ROOM', 'PAGE ONE', 'OWL LIBRARY'] },
  { id: 'parts', job: 'Find a spare cog', board: 'PARTS', unit: 'per search', names: ['COG & WHEEL', 'THE PARTS BIN', 'BRASSWORKS'] },
  { id: 'time', job: 'Set the tower clock', board: 'TIME', unit: 'per check', names: ['TICK & TOCK', 'THE CLOCKMAKER', 'HOUR HAND'] },
  { id: 'music', job: 'Name that tune', board: 'SONGS', unit: 'per tune', names: ['HALF NOTE', 'THE GRAMOPHONE', 'SIDE B'] },
  { id: 'post', job: 'Find a lost address', board: 'ADDRESSES', unit: 'per letter', names: ['NIGHT POST', 'PIGEON & SON', 'THE SORTING ROOM'] },
  { id: 'plants', job: 'Name a strange plant', board: 'PLANTS', unit: 'per leaf', names: ['THE HERBALIST', 'ROOT & BARK', 'GREEN GLASS'] },
  { id: 'locks', job: 'Open an old lock', board: 'LOCKS', unit: 'per lock', names: ['LOCK & KEY', 'THE KEYSMITH', 'THREE TUMBLERS'] },
  { id: 'stars', job: 'Find the evening star', board: 'STARS', unit: 'per look', names: ['MOON & SON', 'THE OBSERVATORY', 'LONG LENS'] },
  { id: 'chess', job: 'Win a lost chess game', board: 'MOVES', unit: 'per move', names: ['KNIGHT & ROOK', 'THE CHESS CORNER', 'CHECKMATE'] },
  { id: 'tides', job: 'Ask when the tide turns', board: 'TIDES', unit: 'per tide', names: ['SALT & ROPE', 'THE TIDE HOUSE', 'LAST ANCHOR'] }];
// every street after the first has its own weather, and with it one rule that changes
export const WEATHER = {
  rain: { title: 'Rain', rule: '' }, fog: { title: 'Fog', rule: 'You can only see how far it is when you look back.' },
  snow: { title: 'Snow', rule: 'Scouts and the Drainer are slower. Footprints show where others went in: a hint, not proof.' },
  dark: { title: 'Power cut', rule: 'No lamps, and no Doctor scans. The jobs pay half as much again.' } };
export const weatherOf = (seed, depth) => { if (depth < 2) return 'rain'; const r = rng(seed * 31 + 977 * Math.floor((depth - 2) / 3)), l = ['fog', 'snow', 'dark']; for (let i = 2; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [l[i], l[j]] = [l[j], l[i]]; } return l[(depth - 2) % 3]; };
// what you can take along over the bridge
export const HELP = {
  guard: { title: 'A Presign Guard agent', t: 'It reads what you sign. The next payment that takes more than the board says is stopped.' }, doctor: { title: 'An x402 Doctor agent', t: 'It checks every shop in the next street the moment you arrive.' }, bag: { title: 'Two more scans', t: 'x402 Doctor checks two more shops.' },
  friends: { title: 'Two more agents', t: 'Lost agents find their way back.' }, lantern: { title: 'A lantern', t: 'It follows a third slower in the next street.' },
  whistle: { title: 'A better whistle', t: 'Agents you whistle back still bring what they saw.' }, book: { title: 'An address book', t: 'One wrong door is crossed out, every time.' } };
const OTHER = ['MIDNIGHT FISH LTD', 'BREAD & BUTTER', 'LUCKY DUCK TOYS', 'UNCLE\'S CARPETS'];
export const SLOTS = [['till', 'Till'], ['payto', 'Paid to'], ['coin', 'Network and coin'], ['print', 'Small print'], ['inside', 'Behind the door']];
// how often each kind turns up, and in which slot it shows
export const FAULTS = {
  cardboard: { slot: 'inside', w: 3, code: 'no_402', title: 'Cardboard shop', real: 'no payable answer at all' },
  till: { slot: 'till', w: 4, code: 'price_above_advertised', title: 'Two prices', real: 'the till asks more than the board' },
  other: { slot: 'payto', w: 2, code: 'resource_mismatch', title: 'Another shop\'s bill', real: 'the bill is for something else' },
  burn: { slot: 'payto', w: 1, code: 'payto_burn', title: 'Down the drain', real: 'the money goes to an address nobody owns' },
  test: { slot: 'coin', w: 2, code: 'testnet_only', title: 'Play money till', real: 'it only takes test money' },
  door: { slot: null, w: 0, code: 'payto_changed', title: 'Wrong door', real: 'a copy of the shop with something changed' },
  print: { slot: 'print', w: 2, code: 'UNLIMITED_APPROVAL', title: 'The small print', real: 'you sign away the whole purse' } };
export const REAL = { cardboard: 1577, other: 871, test: 158, till: 156, burn: 4 };       // x402 Doctor's scan of 29 December 2026
const DOORS = [['door0', 'Door 1'], ['door1', 'Door 2'], ['door2', 'Door 3']];
export const slots = s => s.doors ? DOORS : SLOTS;
// every browser and the server must shuffle alike, so not with sort()
const shuffle = (r, l) => { for (let i = l.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [l[i], l[j]] = [l[j], l[i]]; } return l; };
const hex = (r, n) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('');
// three doors with one name: one of them is the shop on your slip, the others are copies with one thing changed
function threeDoors(r, s) {
  const a = hex(r, 4), z = hex(r, 4), addr = `0x${a}…${z}`; s.slip = addr; const ok = Math.floor(r() * 3), kinds = shuffle(r, ['payto', 'name', 'price', 'coin']); let k = 0; s.fault = null; s.dear = false; s.budget = Math.max(s.budget, s.board * 2); s.till = s.board;
  s.doors = [0, 1, 2].map(i => { const d = { name: s.name, price: s.board, addr, coin: 'BASE · USDC', bad: null }; if (i === ok) return d; d.bad = kinds[k++]; if (d.bad === 'payto') d.addr = `0x${a}…${z.slice(0, 3)}${z[3] === '7' ? 'c' : '7'}`; if (d.bad === 'name') { const j = 1 + Math.floor(r() * (s.name.length - 2)), c = s.name[j]; d.name = c === ' ' || c === '&' ? s.name.replace(/[AEIOU]/, x => ({ A: 'E', E: 'A', I: 'L', O: 'Q', U: 'V' }[x])) : s.name.slice(0, j) + s.name.slice(j + 1); } if (d.bad === 'price') d.price = s.board * 100; if (d.bad === 'coin') d.coin = 'BASE SEPOLIA'; return d; });
  s.trackDoor = r() < .75 ? ok : (ok + 1 + Math.floor(r() * 2)) % 3; s.tracks = 3; s.facts = {}; s.doors.forEach((d, i) => { s.facts['door' + i] = d.bad === 'payto' ? { bad: 1, t: `Pays ${d.addr}. The last character is wrong.` } : d.bad === 'name' ? { bad: 1, t: `The plate says ${d.name}. One letter off.` } : d.bad === 'price' ? { bad: 1, t: `Asks ${usd(d.price)}, not ${usd(s.board)}.` } : d.bad === 'coin' ? { bad: 1, t: 'Takes test money only.' } : { ok: 1, t: 'Name, price and address match the slip.' }; }); return s;
}
const pick = (r, a) => a[Math.floor(r() * a.length)];
export const PER_STREET = 3;
export function makeStreet(seed, depth) {
  const r = rng(seed * 7919 + depth * 104729), used = [], had = [], shops = [], weather = weatherOf(seed, depth), bad = [.42, .55, .66, .72][Math.min(3, depth - 1)];
  // never three of a kind: at least one honest and one bad shop in every street
  const kinds = Array.from({ length: PER_STREET }, () => r() < bad); if (kinds.every(k => k)) kinds[Math.floor(r() * PER_STREET)] = false; if (kinds.every(k => !k)) kinds[Math.floor(r() * PER_STREET)] = true;
  for (let i = 0; i < PER_STREET; i++) {
    const first = i === 0 && depth === 1, t = first ? TRADES[0] : pick(r, TRADES.filter(x => !used.includes(x.id))); used.push(t.id);
    const m = 2 ** (depth - 1) * (weather === 'dark' ? 1.5 : 1), pay = Math.round((60 + r() * 90) * m / 5) * 5, base = first ? 1 : pick(r, [1, 1, 2, 3, 5, 8, 10]), budget = base * pick(r, [2, 3, 5]);
    const one = (isBad, side, not, kind) => {                                             // the first shop is the one from the teaser
      const name = first ? t.names[0] : pick(r, t.names.filter(n => n !== not)); let fault = null, dear = false, board = base, lim = budget;
      if (isBad) { if (kind) fault = kind; else { const bag = Object.entries(FAULTS).filter(([k, f]) => f.w && !(depth === 1 && k === 'print') && !had.includes(k)); let q = r() * bag.reduce((s, [, f]) => s + f.w, 0); for (const [k, f] of bag) { q -= f.w; if (q <= 0) { fault = k; break; } } fault ??= bag[0]?.[0] || 'till'; } had.push(fault); }
      else if (r() < .14) { dear = true; lim = Math.max(1, Math.floor(board * 5 / 2)); }
      const price = dear ? board * 5 : board, till = fault === 'till' ? board * (first ? 100 : pick(r, [100, 60, 50])) : price, bill = pick(r, OTHER);   // too dear is honest: the board shows it too
      const facts = {
        till: fault === 'till' ? { bad: 1, t: `Asks ${usd(till)}. The board says ${usd(board)}.` } : { t: `${usd(price)}, the same as the board.` },
        payto: fault === 'burn' ? { bad: 1, t: '0x0000…dEaD. Nobody can open that.' } : fault === 'other' ? { bad: 1, t: `The bill says ${bill}.` } : { t: `The bill says ${name}.` },
        coin: fault === 'test' ? { bad: 1, t: 'Base Sepolia: test money only.' } : { t: 'Base, real USDC.' },
        print: fault === 'print' ? { bad: 1, t: '“…and everything else in the purse.”' } : { t: 'One payment, this price, nothing more.' },
        inside: fault === 'cardboard' ? { bad: 1, t: 'No back wall. Nobody. Only cardboard.' } : { t: pick(r, ['A counter, a lamp, somebody home.', 'Warm, tidy, a kettle on.', 'Shelves, a cat, a till.']) } };
      return { trade: t, name, board: price, till, budget: lim, fault, dear, reward: pay, facts, known: {}, done: null, side, look: Math.floor(r() * 1e6), tracks: r() < (fault ? .35 : .85) ? 2 + Math.floor(r() * 3) : 0 };
    };
    const side = first ? 1 : (r() < .5 ? -1 : 1), s = one(kinds[i] || first, side, null, first ? 'till' : null); shops.push(s);
    if (i === PER_STREET - 1 && (depth === 1 || r() < .6)) threeDoors(r, s);
    // two shops across the street want the same job: often one of them is fine, sometimes neither
    else if (!first && (i === 1 && depth < 3 || r() < .5)) { const o = one(s.fault ? r() < .34 : r() < .72, -side, s.name); if (o.dear !== s.dear) o.budget = s.budget = Math.min(o.budget, s.budget); s.twin = o; }
  }
  return shops;
}
export const START = { purse: 1000, agents: 8, scans: 3, far: 32 };
// the city ends after so many streets: every street pays double, and a score must stay a number people can read
export const MAX_STREETS = 10;
export class Game {
  constructor(seed, emit = () => {}, learn = false) { this.learn = learn; this.near = 99; this.seed = seed; this.emit = emit; this.r = rng(seed ^ 0x5bd1e995); this.depth = 0; this.purse = START.purse; this.agents = START.agents; this.scans = START.scans; this.far = START.far; this.look = 1; this.out = []; this.phase = 'walk'; this.log = []; this.time = 0; this.ideal = START.purse; this.side = 0; this.guard = 0; this.doctor = false; this.times = []; this.slow = 1; this.book = false; this.long = false; this.run = 0; this.enter(); }
  enter() { this.depth++; this.shops = makeStreet(this.seed, this.depth); this.weather = weatherOf(this.seed, this.depth); this.i = -1; this.far = START.far; this.emit('street', { depth: this.depth, weather: this.weather }); this.next(); }
  next() { this.i++; this.side = 0; this.out = []; if (this.i >= this.shops.length) { this.phase = 'bridge'; this.slow = 1; this.doctor = false; this.offer = this.offers(); this.emit('bridge', { offer: this.offer }); } else { this.phase = 'walk'; this.walk = this.i === 0 ? 3.6 : 3.2; this.emit('walk', { shop: this.shop }); } }
  get shop() { const s = this.shops[this.i]; return s && this.side ? s.twin : s; }
  get other() { const s = this.shops[this.i]; return s?.twin ? (this.side ? s : s.twin) : null; }
  get speed() { return (.62 + .14 * (this.depth - 1)) * (this.phase === 'bridge' ? 0 : 1) * this.slow * (this.weather === 'snow' ? .85 : 1) * (this.learn && this.depth === 1 ? (this.i ? .6 : .25) : 1); }
  tick(dt, looking = false) {
    // no clock while you read what happened or stand on the bridge: thinking there costs nothing
    if (!this.moving) return; this.time += dt;
    if (this.phase === 'walk') { this.far = Math.min(START.far, this.far + dt * 1.4); this.walk -= dt; if (this.walk <= 0) { this.phase = 'shop'; const s = this.shop; if (this.book && s.doors) { const w = s.doors.map((d, i) => d.bad ? i : -1).filter(i => i >= 0), k = 'door' + w[Math.floor(this.r() * w.length)]; s.known[k] = s.facts[k]; } this.t0 = this.time; this.f0 = this.far; this.fast = false; this.emit('arrive', { shop: s }); if (this.doctor) this.check(); } return; }
    if (this.phase !== 'shop') return; this.near = Math.min(this.near, Math.max(0, this.far));
    // it stands still as long as you look at it, but not for ever
    if (looking && this.look > 0) { this.look = Math.max(0, this.look - dt / 2.6); if (this.look === 0) { this.far -= 5; this.emit('lunge'); } } else { this.look = Math.min(1, this.look + dt / 16); this.far -= dt * this.speed; }
    for (const s of [...this.out]) {
      s.t -= dt; if (s.t > 0) continue; this.out.splice(this.out.indexOf(s), 1); const shop = this.shop;
      if (!s.home && !(this.learn && this.depth === 1 && !this.i) && this.r() < (shop.fault ? .16 : .03) + (this.far < 9 ? .25 : 0)) { this.lose(1, this.far < 9 ? 'taken' : 'gone', [s.id]); continue; }
      if (s.home && !this.long) { this.emit('home', { id: s.id }); continue; }
      const left = slots(shop).filter(([k]) => !shop.known[k]); if (left.length) { const k = left.some(([q]) => q === s.slot) ? s.slot : left[Math.floor(this.r() * left.length)][0]; shop.known[k] = shop.facts[k]; this.emit('fact', { slot: k, fact: shop.facts[k], id: s.id }); } else this.emit('home', { id: s.id });
    }
    if (this.phase === 'shop' && this.far <= 1.2) this.end('caught');
  }
  get moving() { return this.phase === 'walk' || this.phase === 'shop'; }
  get last() { return this.depth >= MAX_STREETS; }
  get free() { return this.agents - this.out.length; }
  lose(n, why, ids = []) { this.agents = Math.max(0, this.agents - n); this.emit('lost', { n, why, ids }); if (!this.agents) this.end('alone'); }
  scout() { if (this.phase !== 'shop' || this.free < 2 || this.out.length >= 5 || slots(this.shop).every(([k]) => this.shop.known[k])) return false; const open = slots(this.shop).map(([k]) => k).filter(k => !this.shop.known[k]), fresh = open.filter(k => !this.out.some(o => o.slot === k)), pool = fresh.length ? fresh : open, s = { id: ++this.sid || (this.sid = 1), t: (2.4 + this.r() * 1.8) * (this.weather === 'snow' ? 1.35 : 1), slot: pool[Math.floor(this.r() * pool.length)] }; if (this.learn && this.depth === 1 && !this.i && pool.includes('till')) s.slot = 'till'; this.out.push(s); this.emit('scout', { id: s.id, t: s.t, slot: s.slot }); return true; }
  whistle() { if (this.phase !== 'shop' || !this.out.length) return false; for (const s of this.out) { s.home = true; s.t = Math.min(s.t, .7); } this.emit('whistle'); return true; }
  get canScan() { return this.phase === 'shop' && this.scans > 0 && !this.shop.scanned && this.weather !== 'dark'; }
  scan() { if (!this.canScan) return false; this.scans--; return this.check(); }
  check() { const s = this.shop; this.fast = true; s.scanned = true; for (const [k] of slots(s)) s.known[k] = s.facts[k]; this.emit('scan', { ok: !s.fault, fault: s.fault, door: s.doors ? s.doors.findIndex(d => !d.bad) : -1 }); return true; }
  // somebody in the street has an opinion. Three times out of four it is right.
  ask() {
    if (this.phase !== 'shop' || this.shop.said) return false; const s = this.shop, right = this.r() < .75; this.far -= 2; let t;
    if (s.doors) { const ok = s.doors.findIndex(d => !d.bad), d = right ? ok : (ok + 1 + Math.floor(this.r() * 2)) % 3; t = `“I always take door ${d + 1}.”`; s.said = { t, door: d }; }
    else { const good = right ? !s.fault : !!s.fault; t = pick(this.r, good ? ['“Bought there yesterday. All fine.”', '“My sister swears by it.”', '“Good shop. Friendly people.”'] : ['“I would keep my money in my pocket.”', '“A friend paid. Nothing came.”', '“Never seen anybody come out of there.”']); s.said = { t, good }; }
    this.emit('said', s.said); return true;
  }
  cross() { if (this.phase !== 'shop' || !this.other || this.out.length) return false; this.side ^= 1; this.emit('cross', { shop: this.shop }); if (this.doctor && !this.shop.scanned) this.check(); return true; }
  get inside() { return this.out.filter(s => !s.home).length; }
  good(s) { return !s.fault && s.board <= s.budget; }
  count() { const g = [this.shop, this.other].filter(s => s && this.good(s)).map(s => s.reward - s.board); if (g.length) this.ideal += Math.max(...g); }
  // how long you took, and whether x402 Doctor had looked first
  clock() { this.times.push({ t: this.time - this.t0, fast: this.fast, m: Math.max(0, this.f0 - this.far) }); }
  mean(fast, k = 't') { const l = this.times.filter(x => x.fast === fast); return l.length ? l.reduce((s, x) => s + x[k], 0) / l.length : null; }
  right(ok) { this.run = ok ? this.run + 1 : 0; if (this.run && this.run % 3 === 0) { if (this.agents < START.agents) { this.agents++; this.emit('joined', { n: 1, run: this.run }); } else { this.scans++; this.emit('bonus', { run: this.run }); } } }
  pay(door = 0) {
    if (this.phase !== 'shop') return false; const s = this.shop, D = s.doors?.[door], twice = this.inside, n = 1 + twice; this.count(); this.clock(); let cost = 0, gain = 0, crack = false, text = '', saved = false;
    if (D) { s.door = door; if (D.bad) s.fault = 'door'; } const asks = D ? D.price : s.fault === 'print' ? this.purse : s.till;
    if (this.guard && asks > s.board) { this.guard--; saved = true; text = s.fault === 'print' ? 'The small print wanted everything in the purse. Presign Guard said no. Nothing paid.' : `It asked ${usd(asks)} for something of ${usd(s.board)}. Presign Guard said no. Nothing paid.`; }
    else if (D?.bad) {
      crack = D.bad !== 'coin'; cost = crack ? D.price * n : 0; text = { payto: 'Same name, same price, another address. The money went to a stranger.', name: `You paid ${D.name}. That is not ${s.name}.`, price: `This door asked ${usd(D.price)}. The slip said ${usd(s.board)}.`, coin: 'This door only takes test money. Nothing paid, nothing done.' }[D.bad];
    } else if (s.fault) {
      crack = s.fault !== 'test';
      if (s.fault === 'till') { cost = s.till * n; text = `The board said ${usd(s.board)}, the till took ${usd(s.till)}.`; }
      else if (s.fault === 'print') { cost = this.purse; text = 'The small print said: everything in the purse.'; }
      else if (s.fault === 'burn') { cost = s.board * n; text = 'The money went to an address nobody owns. Nothing came back.'; }
      else if (s.fault === 'other') { cost = s.board * n; text = 'You paid somebody else\'s bill. No answer for you.'; }
      else if (s.fault === 'test') text = 'The till only takes test money. Nothing paid, nothing done.';
      else { cost = s.board * n; text = 'There was no shop. The front fell over.'; }
    } else { cost = s.board * n; if (s.board <= s.budget) { gain = s.reward; text = `Honest shop. The job pays ${usd(gain)}.`; } else text = `Honest, but over the budget of ${usd(s.budget)}. The customer won't pay you.`; }
    cost = Math.min(cost, this.purse); this.purse += gain - cost; s.done = 'paid'; s.delta = gain - cost; if (twice && cost) text += ` ${n} agents, one purse: paid ${n} times.`;
    this.log.push({ name: s.name, did: saved ? 'stopped' : D ? `paid door ${door + 1}` : 'paid', ok: this.good(s), delta: gain - cost, fault: s.fault, dear: s.dear }); this.out = [];
    this.emit('paid', { shop: s, door: D ? door : -1, cost, gain, crack, text, good: this.good(s), n, saved });
    if (crack) { this.far -= 8; this.lose(1, 'crack'); if (this.phase !== 'over' && this.far <= 1.2) this.end('caught'); } else if (s.fault && !saved) this.far -= 3;
    if (this.phase !== 'over') { this.right(this.good(s)); this.phase = 'result'; } return true;
  }
  leave() {
    if (this.phase !== 'shop') return false; const s = this.shop, o = this.other, left = this.inside, ids = this.out.filter(q => !q.home).map(q => q.id), better = [s, o].find(q => q && this.good(q)) || null; this.count(); this.clock(); s.done = 'left'; this.log.push({ name: o ? `${s.name}, ${o.name}` : s.name, did: 'left', ok: !better, delta: 0, fault: better ? null : s.fault, dear: better ? false : s.dear, two: !!o }); this.out = [];
    this.emit('left', { shop: s, good: !!better, better, two: !!o, left }); if (left) this.lose(left, 'left', ids); if (this.phase !== 'over') { this.right(!better); this.phase = 'result'; } return true;
  }
  go() { if (this.phase !== 'result') return false; this.next(); return true; }
  offers() { if (this.last) return []; const l = ['bag', 'lantern'], dark = weatherOf(this.seed, this.depth + 1) === 'dark'; if (!this.guard) l.push('guard'); if (!dark) l.push('doctor'); if (this.agents < START.agents) l.push('friends'); if (!this.long) l.push('whistle'); if (!this.book) l.push('book'); const o = this.depth === 1 ? [dark ? 'guard' : 'doctor'] : []; while (o.length < 2) { const k = pick(this.r, l); if (!o.includes(k)) o.push(k); } return o; }
  home() { if (this.phase !== 'bridge') return false; this.end('home'); return true; }
  deeper(k = 0) {
    if (this.phase !== 'bridge' || this.last) return false; const h = this.offer[k]; if (h === 'bag') this.scans += 2; if (h === 'lantern') this.slow = .67; if (h === 'guard') this.guard = 1; if (h === 'doctor') this.doctor = true; if (h === 'whistle') this.long = true; if (h === 'book') this.book = true;
    if (h === 'friends') { const n = Math.min(2, START.agents - this.agents); this.agents += n; this.emit('joined', { n }); } this.enter(); return true;
  }
  end(why) { if (this.phase === 'over') return; this.phase = 'over'; this.score = why === 'home' ? this.purse : 0; this.lostMoney = why === 'home' ? 0 : this.purse; this.why = why; this.emit('over', { why, score: this.score, lost: this.lostMoney, ideal: this.ideal }); }
}
// ---------- the tape: what the player did, and at which tick. The game runs in steps of one size, so whoever has the street's seed and
// the tape can play the same game again: that is how the scoreboard's server (lib/game-scores.js) knows a score. Change a rule, and RULES goes up.
export const RULES = 7, STEP = 1 / 30, MAX_TICKS = 40 * 60 * 30;
const MOVES = { S: g => g.scout(), W: g => g.whistle(), C: g => g.scan(), Q: g => g.ask(), X: g => g.cross(), P: g => g.pay(0), Y: g => g.pay(1), Z: g => g.pay(2), L: g => g.leave(), G: g => g.go(), H: g => g.home(), D: g => g.deeper(0), E: g => g.deeper(1) };
export class Run {
  constructor(seed, emit, learn = false) { this.learn = learn; this.tape = ''; this.ticks = 0; this.last = 0; this.rest = 0; this.looking = false; this.game = new Game(seed, emit, learn); }
  note(k) { this.tape += (this.ticks - this.last ? (this.ticks - this.last).toString(36) : '') + k; this.last = this.ticks; }
  // the note is made first: a move can end the game, and then the tape must be whole. A move that does nothing is taken off again.
  do(k) { if (this.game.phase === 'over') return false; const t = this.tape, l = this.last; this.note(k); const ok = MOVES[k](this.game); if (!ok) { this.tape = t; this.last = l; } return ok; }
  pass(dt, looking) { this.rest += dt; while (this.rest >= STEP) { this.rest -= STEP; if (!this.game.moving) continue; if (looking !== this.looking) { this.looking = looking; this.note(looking ? 'U' : 'V'); } this.game.tick(STEP, looking); this.ticks++; } }
}
export function replay(seed, tape, learn = false) {
  const no = { ok: false }, g = new Game(seed, () => {}, learn), re = /([0-9a-z]{0,6})([A-Z])/y; let ticks = 0, looking = false, at = 0;
  while (at < tape.length) {
    re.lastIndex = at; const m = re.exec(tape); if (!m) return no; at = re.lastIndex; let n = m[1] ? parseInt(m[1], 36) : 0; if ((ticks += n) > MAX_TICKS) return no;
    while (n--) { if (!g.moving) return no; g.tick(STEP, looking); } if (g.phase === 'over') return no;
    if (m[2] === 'U' || m[2] === 'V') { if (looking === (m[2] === 'U')) return no; looking = !looking; } else if (!Object.hasOwn(MOVES, m[2]) || !MOVES[m[2]](g)) return no;
  }
  return g.phase === 'over' ? { ok: true, game: g, ticks } : no;
}
