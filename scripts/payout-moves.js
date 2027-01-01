// How often does an x402 seller change the address it gets paid on? Counted from the public day files of the Trust Index
// (https://github.com/Fizzl13/x402-doctor/releases, trust-records-YYYY-MM-DD.ndjson.gz), so anyone can count it again:
//
//   node scripts/payout-moves.js <folder with the day files> [first day] [last day]
//
// One line of a day file is [endpoint, record]; record.pt holds one fingerprint of the payout address per network. A move:
// the same endpoint, on the same network, has another fingerprint than in the last file that had one. A network that is
// new or gone is no move. Endpoints are counted per site (lib/site.js). A site that moves on 20 days or more hands out
// addresses as it goes, as payment processors do; it is counted apart.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');
const { siteOf } = require('../lib/site');

const OFTEN = 20;
const FILE = /^trust-records-(\d{4}-\d{2}-\d{2})\.ndjson(\.gz)?$/;
const host = (url) => { try { return new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase(); } catch { return null; } };
const weeks = (moves, days) => (days ? Math.round((moves / days) * 7 * 10000) / 10 : null); // moves per 1,000 site-weeks

function counter() {
  const last = new Map(); // endpoint -> { site, print per network }
  const sites = new Map(); // site -> { first, days, moves: [{ day, moved, known }] }
  let days = 0;
  let today = new Map();
  const add = (endpoint, record) => {
    if (!record?.pt) return;
    let e = last.get(endpoint);
    if (!e) { const h = host(endpoint); if (!h) return; e = { site: siteOf(h), pt: {} }; last.set(endpoint, e); }
    let t = today.get(e.site);
    if (!t) { t = { moved: 0, known: 0 }; today.set(e.site, t); }
    const nets = Object.entries(record.pt);
    if (nets.some(([net]) => e.pt[net])) t.known += 1;
    if (nets.some(([net, print]) => e.pt[net] && e.pt[net] !== print)) t.moved += 1;
    for (const [net, print] of nets) e.pt[net] = print;
  };
  const endDay = (day) => {
    days += 1;
    for (const [site, t] of today) {
      const s = sites.get(site) || { first: day, days: 0, moves: [] };
      s.days += 1;
      if (t.moved) s.moves.push({ day, ...t });
      sites.set(site, s);
    }
    today = new Map();
  };
  const result = () => {
    const all = [...sites.values()];
    const often = all.filter((s) => s.moves.length >= OFTEN);
    const rest = all.filter((s) => s.moves.length < OFTEN);
    const moved = rest.filter((s) => s.moves.length);
    const events = moved.flatMap((s) => s.moves);
    const several = events.filter((m) => m.known > 1);
    const whole = all.filter((s) => s.days >= days - 2);
    const week = (s, m) => (Date.parse(m.day) - Date.parse(s.first)) / 864e5 <= 7;
    const start = all.reduce((a, s) => (a && a < s.first ? a : s.first), null);
    const later = rest.filter((s) => s.first !== start);
    const early = rest.filter((s) => s.first === start);
    const siteDays = (list) => list.reduce((a, s) => a + s.days - 1, 0);
    return {
      days, endpoints: last.size, sites: all.length,
      same_address: all.length - moved.length - often.length, moved: moved.length, new_address_often: often.length,
      seen_the_whole_time: { sites: whole.length, moved: whole.filter((s) => s.moves.length && s.moves.length < OFTEN).length, new_address_often: whole.filter((s) => s.moves.length >= OFTEN).length },
      moves: events.length, moved_once: moved.filter((s) => s.moves.length === 1).length,
      sites_with_several_endpoints: {
        moves: several.length,
        all_at_once: several.filter((m) => m.moved === m.known).length,
        a_part: several.filter((m) => m.moved > 1 && m.moved < m.known).length,
        one_alone: several.filter((m) => m.moved === 1).length,
        one_alone_three_or_more_stayed: several.filter((m) => m.moved === 1 && m.known >= 4).length,
      },
      per_1000_site_weeks: {
        all: weeks(events.length, siteDays(rest)),
        there_since_the_first_day: weeks(early.reduce((a, s) => a + s.moves.length, 0), siteDays(early)),
        first_week_of_a_later_site: weeks(later.reduce((a, s) => a + s.moves.filter((m) => week(s, m)).length, 0), later.reduce((a, s) => a + Math.min(s.days - 1, 7), 0)),
      },
      most_endpoints_in_one_move: events.reduce((a, m) => Math.max(a, m.moved), 0),
    };
  };
  return { add, endDay, result };
}

async function main([folder, from = '0000', to = '9999'] = []) {
  if (!folder) throw new Error('usage: node scripts/payout-moves.js <folder with the day files> [first day] [last day]');
  const files = fs.readdirSync(folder).map((f) => [f, FILE.exec(f)?.[1]]).filter(([, day]) => day && day >= from && day <= to).sort((a, b) => (a[1] < b[1] ? -1 : 1));
  if (!files.length) throw new Error(`no day files (trust-records-YYYY-MM-DD.ndjson.gz) in ${folder}`);
  const c = counter();
  for (const [file, day] of files) {
    const raw = fs.createReadStream(path.join(folder, file));
    for await (const line of readline.createInterface({ input: file.endsWith('.gz') ? raw.pipe(zlib.createGunzip()) : raw, crlfDelay: Infinity })) if (line) c.add(...JSON.parse(line));
    c.endDay(day);
  }
  return { from: files[0][1], to: files[files.length - 1][1], ...c.result() };
}

if (require.main === module) main(process.argv.slice(2)).then((r) => console.log(JSON.stringify(r, null, 2)), (e) => { console.error(e.message); process.exit(1); });
module.exports = { main, counter };
