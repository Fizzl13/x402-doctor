// How often does an x402 seller change the address it gets paid on? Counted from the public day files of the Trust Index
// (https://github.com/Fizzl13/x402-doctor/releases, trust-records-YYYY-MM-DD.ndjson.gz), so anyone can count it again:
//
//   node scripts/payout-moves.js <folder with the day files> [first day] [last day]
//
// One line of a day file is [endpoint, record]; record.pt holds one fingerprint of the payout address per network. A move:
// the same endpoint, on the same network, has another fingerprint than the last time it was tested. A network that is
// new or gone is no move; a second address added on a network is one (the fingerprint covers them together). From
// January 2027 on a fingerprint has 32 characters instead of 10: the same first 10 is the same address.
//
// Only days on which the endpoint was tested and could be paid count (the last letter of record.h is g or c): on other
// days the record keeps the address of before, which says nothing about that day. Endpoints are counted per site
// (lib/site.js): one domain, or on shared hosting one host name. A site that moves on 20 days or more hands out addresses
// as it goes, as payment processors do; it is counted apart.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');
const { siteOf } = require('../lib/site');
const { samePrint, OLD_PRINT } = require('../lib/payee-history');

const OFTEN = 20;
const FILE = /^trust-records-(\d{4}-\d{2}-\d{2})\.ndjson(\.gz)?$/;
const host = (url) => { try { return new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase(); } catch { return null; } };
const weeks = (moves, days) => (days ? Math.round((moves / days) * 7 * 10000) / 10 : null); // moves per 1,000 site-weeks

function counter() {
  const last = new Map(); // endpoint -> { site, print per network }
  const sites = new Map(); // site -> { first, days, had (every print seen there, per network), moves: [{ day, moved, known, fresh, nets }] }
  let days = 0;
  let today = new Map();
  const add = (endpoint, record) => {
    if (!record?.pt || !/[gc]$/.test(record.h || '')) return;
    let e = last.get(endpoint);
    if (!e) { const h = host(endpoint); if (!h) return; e = { site: siteOf(h), pt: {} }; last.set(endpoint, e); }
    let t = today.get(e.site);
    if (!t) { t = { moved: 0, known: 0, fresh: 0, nets: new Set(), prints: new Set() }; today.set(e.site, t); }
    const nets = Object.entries(record.pt);
    if (nets.some(([net]) => e.pt[net])) t.known += 1;
    const other = nets.filter(([net, print]) => e.pt[net] && !samePrint(e.pt[net], print));
    if (other.length) {
      t.moved += 1;
      for (const [net] of other) t.nets.add(net);
      const had = sites.get(e.site)?.had; // up to the day before
      if (other.some(([net, print]) => !had?.has(`${net} ${print.slice(0, OLD_PRINT)}`))) t.fresh += 1;
    }
    for (const [net, print] of nets) { e.pt[net] = print; t.prints.add(`${net} ${print.slice(0, OLD_PRINT)}`); }
  };
  const endDay = (day) => {
    days += 1;
    for (const [site, t] of today) {
      const s = sites.get(site) || { first: day, days: 0, moves: [], had: new Set() };
      s.days += 1;
      if (t.moved) s.moves.push({ day, moved: t.moved, known: t.known, fresh: t.fresh, nets: [...t.nets] });
      for (const x of t.prints) s.had.add(x);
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
    const alone = several.filter((m) => m.moved === 1);
    const perNet = (s) => s.moves.reduce((a, m) => { for (const n of m.nets) a[n] = (a[n] || 0) + 1; return a; }, {});
    return {
      days, endpoints: last.size, sites: all.length, seen_on_one_day: all.filter((s) => s.days === 1).length,
      same_address: all.length - moved.length - often.length, moved: moved.length, new_address_often: often.length,
      seen_the_whole_time: { sites: whole.length, same_address: whole.filter((s) => !s.moves.length).length, moved: whole.filter((s) => s.moves.length && s.moves.length < OFTEN).length, new_address_often: whole.filter((s) => s.moves.length >= OFTEN).length },
      often: often.map((s) => ({ days_with_a_move: s.moves.length, of_days: s.days - 1, moves_per_network: perNet(s) })),
      moves: events.length, moves_to_an_address_the_site_already_had: events.filter((m) => !m.fresh).length, moved_once: moved.filter((s) => s.moves.length === 1).length,
      sites_with_several_endpoints: {
        moves: several.length,
        all_at_once: several.filter((m) => m.moved === m.known).length,
        a_part: several.filter((m) => m.moved > 1 && m.moved < m.known).length,
        one_alone: alone.length,
        one_alone_three_or_more_stayed: alone.filter((m) => m.known >= 4).length,
        one_alone_to_an_address_new_to_the_site: alone.filter((m) => m.fresh).length,
        one_alone_to_a_new_address_three_or_more_stayed: alone.filter((m) => m.fresh && m.known >= 4).length,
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
  const byDay = new Map(); // one file per day, also when it is there both packed and unpacked
  for (const f of fs.readdirSync(folder).sort()) { const day = FILE.exec(f)?.[1]; if (day && day >= from && day <= to) byDay.set(day, f); }
  const files = [...byDay].map(([day, f]) => [f, day]).sort((a, b) => (a[1] < b[1] ? -1 : 1));
  if (!files.length) throw new Error(`no day files (trust-records-YYYY-MM-DD.ndjson.gz) in ${folder}`);
  const c = counter();
  for (const [file, day] of files) {
    const raw = fs.createReadStream(path.join(folder, file));
    for await (const line of readline.createInterface({ input: file.endsWith('.gz') ? raw.pipe(zlib.createGunzip()) : raw, crlfDelay: Infinity })) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { throw new Error(`${file} has a line that is no JSON: download it again`); }
      c.add(...row);
    }
    c.endDay(day);
  }
  return { from: files[0][1], to: files[files.length - 1][1], ...c.result() };
}

if (require.main === module) main(process.argv.slice(2)).then((r) => console.log(JSON.stringify(r, null, 2)), (e) => { console.error(e.message); process.exit(1); });
module.exports = { main, counter };
