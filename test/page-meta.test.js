// Link previews (lib/page-meta.js): Open Graph and Twitter card tags on the static pages, with today's numbers on /trust.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPageMeta, trustDescription } = require('../lib/page-meta');
const { createApp } = require('../server.js');
const fs = require('node:fs');
const path = require('node:path');

test('adds preview tags from the page title and description, escaped; leaves pages that have them', () => {
  const pages = {
    a: '<html><head><title>Page &amp; more</title><meta name="description" content="Own text"></head><body></body></html>',
    b: '<html><head><meta property="og:title" content="x"></head></html>',
  };
  const m = createPageMeta({ origin: 'https://doc.test', read: (f) => pages[f] });
  const a = m.render('a', { path: '/a' });
  assert.match(a, /<meta property="og:title" content="Page &amp; more">/);
  assert.match(a, /<meta property="og:description" content="Own text">/);
  assert.match(a, /<meta property="og:url" content="https:\/\/doc.test\/a">/);
  assert.match(a, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(a, /og:image" content="https:\/\/doc.test\/og.jpg\?v=2"/);
  assert.ok(a.indexOf('og:title') < a.indexOf('</head>'));
  assert.match(m.render('a', { description: 'Fresh "numbers" <today>' }), /og:description" content="Fresh &quot;numbers&quot; &lt;today&gt;"/);
  assert.equal(m.render('b'), pages.b);
});

test('the Trust Index description has today\'s numbers, none while loading', () => {
  assert.equal(trustDescription(null), null);
  assert.equal(trustDescription({ services: {} }), null);
  assert.match(trustDescription({ services: { payable_endpoints: 39765, services: 18864, sellers: 1789 } }), /^39,765 payable x402 endpoints, but only 18,864 distinct services from 1,789 sellers\./);
});

test('GET /trust and the other pages carry link previews', async (t) => {
  const trustIndex = { lookup: async () => null, seller: async () => ({ resources: 0 }), summary: () => ({ services: { payable_endpoints: 100, services: 40, sellers: 7 } }), refresh: async () => {} };
  const app = createApp({ env: {}, trustIndex, status: { snapshot: async () => ({}) } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const trust = await fetch(`${base}/trust`);
  assert.equal(trust.status, 200);
  assert.match(trust.headers.get('content-type'), /text\/html/);
  const html = await trust.text();
  assert.match(html, /og:description" content="100 payable x402 endpoints, but only 40 distinct services from 7 sellers/);
  assert.match(html, /og:url" content="https:\/\/x402-doctor.fizzl.eu\/trust"/);
  for (const p of ['/xrpl', '/algorand', '/stellar', '/xlayer', '/settlement', '/status', '/sellers']) assert.match(await (await fetch(base + p)).text(), /property="og:title"/, p);
});

test('today\'s numbers in the HTML of /trust and the network pages, for crawlers that don\'t run scripts', async (t) => {
  const { trustFill, networkFill, scanDate } = require('../lib/page-meta');
  assert.equal(scanDate('2026-10-08'), '8 Oct 2026');
  assert.deepEqual(trustFill(null), []);
  assert.deepEqual(networkFill({ endpoints: 0, days: ['2026-10-18'] }), []);
  const summary = { latest: { go: 600, caution: 40, no_go: 350, unreachable: 10 }, daily: [{ date: '2026-10-17' }, { date: '2026-10-18' }], services: { payable_endpoints: 640, services: 300, sellers: 20 } };
  const [[placeholder, headline]] = trustFill(summary);
  assert.equal(placeholder, "Loading today's scan…");
  assert.equal(headline, 'In the scan of 18 Oct 2026, an agent could pay <strong>64%</strong> of the <strong>1,000</strong> paid services checked (x402 and MPP) without a failed payment.');
  // One seller with a large share of the scan: the share without it, in the headline and the FAQ answer.
  const farm = { ...summary, latest: { go: 600, caution: 40, no_go: 1350, unreachable: 10 }, largest_host: { endpoints: 1000, share_pct: 50, down: true, latest_without: { go: 600, caution: 40, no_go: 350, unreachable: 10 } } };
  const farmFill = trustFill(farm);
  assert.equal(farmFill[0][1], 'In the scan of 18 Oct 2026, an agent could pay <strong>32%</strong> of the <strong>2,000</strong> paid services checked (x402 and MPP) without a failed payment. One seller with 1,000 of them (50%) could not be paid in this scan; without it, an agent could pay 64% of the other 1,000.');
  assert.match(farmFill.find(([k]) => k === '<!--trust-faq-->')[1], /One seller with 1,000 of them \(50%\) could not be paid in this scan; without it, an agent could pay 64% of the other 1,000\./);
  assert.match(trustFill({ ...farm, largest_host: { ...farm.largest_host, down: false } })[0][1], /One seller has 1,000 of them \(50%\); without it/);
  const m = createPageMeta({ read: () => '<div class="v">…</div><div class="v">…</div><p>…</p>' });
  assert.equal(m.render('x', { fill: [['<div class="v">…</div>', '<div class="v">1</div>'], ['<div class="v">…</div>', '<div class="v">$2</div>']] }).split('<meta')[0], '<div class="v">1</div><div class="v">$2</div><p>…</p>');

  const view = { endpoints: 1631, payable_now: 1584, sellers: [{}, {}, {}], services: 599, days: ['2026-10-18'] };
  let networkCalls = 0;
  const trustIndex = { lookup: async () => null, seller: async () => ({ resources: 0 }), summary: () => summary, refresh: async () => {}, updated: () => '2026-10-18T03:40:00Z', byNetwork: async (network) => { networkCalls++; return network === 'stellar' || network === 'eip155:196' ? view : null; } };
  const app = createApp({ env: {}, trustIndex, status: { snapshot: async () => ({}) } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const trust = await (await fetch(`${base}/trust`)).text();
  assert.ok(trust.includes(headline));
  assert.ok(!trust.includes("Loading today's scan…"));
  const blocks = [...trust.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  assert.deepEqual([blocks[0]['@type'], blocks[0].dateModified, blocks[0].temporalCoverage], ['Dataset', '2026-10-18', '2026-10-17/2026-10-18']);
  // The FAQ: today's numbers, and the visible questions and answers are the FAQPage JSON-LD's, word for word.
  assert.equal(blocks[1]['@type'], 'FAQPage');
  const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const visible = [...trust.matchAll(/<h3>([^<]*)<\/h3>\s*<p>([^<]*)<\/p>/g)].map((m) => [unesc(m[1]), unesc(m[2])]);
  assert.deepEqual(visible, blocks[1].mainEntity.map((q) => [q.name, q.acceptedAnswer.text]));
  assert.match(visible[0][1], /^In the scan of 18 Oct 2026, x402 Doctor checked 1,000 paid API endpoints listed in .*The 640 payable ones are 300 distinct services from 20 sellers/);
  assert.match(visible[1][1], /^64% in the scan of 18 Oct 2026: 640 of 1,000 endpoints/);
  assert.ok(!trust.includes('<!--trust-faq'));
  const stellar = await (await fetch(`${base}/stellar`)).text();
  assert.match(stellar, /<div class="k">Endpoints<\/div><div class="v">1,631<\/div>.*Payable on Stellar now<\/div><div class="v">1,584<\/div>.*Sellers<\/div><div class="v">3<\/div>.*Distinct services<\/div><div class="v">599<\/div>/s);
  assert.match(stellar, /<p class="note" id="updated">From the daily scan of 2026-10-18\.<\/p>/);
  await fetch(`${base}/stellar`);
  assert.equal(networkCalls, 1, 'once per index update');
  // X Layer is one EVM chain, so its page asks for the chain id rather than a family.
  assert.match(await (await fetch(`${base}/xlayer`)).text(), /Payable on X Layer now<\/div><div class="v">1,584<\/div>/);
  const xrpl = await (await fetch(`${base}/xrpl`)).text();
  assert.match(xrpl, /<div class="v">…<\/div>/, 'no numbers yet: the placeholders stay');
});

test('countFill: "about"/"~" counts follow the latest scan, exact counts and titles stay', () => {
  const { countFill, withCount } = require('../lib/page-meta');
  const summary = { latest: { go: 38595, caution: 2572, no_go: 906, unreachable: 247 } };
  const text = 'a Trust Index of ~42,000 paid x402 endpoints; checks about 50,000 paid x402 and MPP endpoints (about 38,000 endpoints). We check 42,000 paid x402 endpoints every day. 37,624 endpoints checked.';
  assert.equal(withCount(text, countFill(summary)), 'a Trust Index of ~42,000 paid x402 endpoints; checks about 42,000 paid x402 and MPP endpoints (about 42,000 endpoints). We check 42,000 paid x402 endpoints every day. 37,624 endpoints checked.');
  assert.match(withCount('about 42,000 paid', countFill({ latest: { go: 66717, caution: 2695, no_go: 1087, unreachable: 293 } })), /about 71,000 paid/);
  assert.deepEqual(countFill(null), []);
  assert.deepEqual(countFill({ latest: { go: 0, caution: 0, no_go: 0, unreachable: 0 } }), []);
  const meta = createPageMeta({ read: () => '<title>t</title><meta property="og:title" content="t"><p>about 50,000 paid endpoints, ~50,000 paid ones</p>' });
  assert.match(meta.render('x.html', { fill: countFill(summary) }), /about 42,000 paid endpoints, ~42,000 paid ones/);
});

test('the home page, /trust and llms.txt carry the latest scan\'s count; the files as they are while the index loads', async (t) => {
  let summary = { latest: { go: 60000, caution: 2000, no_go: 1000, unreachable: 300 }, daily: [{ date: '2026-10-31', go: 60000, caution: 2000, no_go: 1000, unreachable: 300 }] };
  let updated = 1;
  const trustIndex = { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => summary, updated: () => updated };
  const app = createApp({ env: {}, trustIndex, status: { snapshot: async () => ({}) } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /about 63,000 paid x402 and MPP endpoints/);
  assert.doesNotMatch(home, /about 42,000/);
  assert.match(home, /<title>/);
  const llms = await fetch(`${base}/llms.txt`);
  assert.match(llms.headers.get('content-type'), /text\/plain/);
  assert.match(await llms.text(), /~63,000 paid x402 and MPP endpoints/);
  assert.match(await (await fetch(`${base}/trust`)).text(), /\(about 63,000 endpoints\)/);
  summary = null; updated = 2;
  assert.match(await (await fetch(`${base}/llms.txt`)).text(), /~42,000 paid/);
  assert.match(await (await fetch(`${base}/index.html`)).text(), /about 42,000 paid/);
});

// The home page's "Today's rounds" card: only endpoints that can't be paid (no_go and unreachable), a bar per day, and
// only the reasons that always mean that.
test('homeFill: the day count, a bar per scanned day and the reasons that mean "can\'t be paid"', () => {
  const { homeFill, withCount } = require('../lib/page-meta');
  const day = (i, no_go) => ({ date: `2026-12-${String(i).padStart(2, '0')}`, go: 9000, caution: 500, no_go, unreachable: 100 });
  const daily = Array.from({ length: 22 }, (_, i) => day(i + 1, 1000 + i * 10));
  const reasons = [{ code: 'resource_mismatch', count: 5000 }, { code: 'no_402', count: 700 }, { code: 'unreachable', count: 100 }, { code: 'retired', count: 90 }, { code: 'server_error', count: 80 }, { code: 'toString', count: 99999 }];
  const html = withCount('<div><!--home-scan--></div>', homeFill({ daily, reasons }));
  assert.match(html, /<b>1,310<\/b> of 10,810 paid endpoints can't be paid/);
  assert.match(html, /scan of 22 Dec 2026/);
  assert.equal(html.match(/<i style="height:/g).length, 22);
  assert.match(html, /<i style="height:100\.0%" data-day="22 Dec" data-dead="1,310" data-of="10,810"><\/i>/);
  assert.deepEqual([...html.matchAll(/<li><b>([\d,]+)<\/b> ([^<]+)<\/li>/g)].map((m) => m[1]), ['700', '100', '90'], 'the three largest that always mean unpayable');
  assert.doesNotMatch(html, /5,000|99,999|home-scan/);
  // A day that isn't a date, or a half scan, is no bar; too few days, or no data: the page keeps its own picture.
  assert.equal(homeFill({ daily: [...daily, { ...day(23, 5), date: '"><script>' }, { date: '2026-12-24', go: 3, caution: 0, no_go: 2, unreachable: 0 }], reasons: [] })[0][1].match(/<i style/g).length, 22);
  const half = { date: '2026-12-23', go: 4000, caution: 100, no_go: 50, unreachable: 20 };
  const [[, after]] = homeFill({ daily: [...daily, half], reasons });
  assert.equal(after.match(/<i style/g).length, 22, 'a scan that stopped half way is no bar');
  assert.match(after, /<b>1,310<\/b> of 10,810/);
  assert.doesNotMatch(after, /<li>/, "and its reasons don't stand under another day's count");
  const later = (k) => Array.from({ length: k }, (_, i) => ({ ...half, date: `2026-12-${23 + i}` }));
  assert.equal(homeFill({ daily: [...daily, ...later(3)], reasons }).length, 1);
  assert.deepEqual(homeFill({ daily: [...daily, ...later(4)], reasons }), [], 'no old day for weeks under "Today\'s rounds"');
  for (const none of [null, {}, { daily: daily.slice(0, 6) }, { daily: daily.map((d) => ({ ...d, no_go: 0, unreachable: 0 })) }]) assert.deepEqual(homeFill(none), []);
});

test('GET / fills the card on the server; without a scan the placeholder stays and nothing breaks', async (t) => {
  const daily = Array.from({ length: 10 }, (_, i) => ({ date: `2026-12-${String(i + 10)}`, go: 60000, caution: 1000, no_go: 2000, unreachable: 500 }));
  const summary = { daily, reasons: [{ code: 'no_402', count: 1500 }], latest: daily[9], services: {} };
  for (const [data, want] of [[summary, /<b>2,500<\/b> of 63,500 paid endpoints can't be paid/], [null, /<!--home-scan-->/]]) {
    const trustIndex = { lookup: async () => null, seller: async () => ({ resources: 0 }), summary: () => data, refresh: async () => {} };
    const server = createApp({ env: {}, trustIndex, status: { snapshot: async () => ({}) } }).listen(0);
    t.after(() => server.close());
    await new Promise((r) => server.once('listening', r));
    const html = await (await fetch(`http://127.0.0.1:${server.address().port}/`)).text();
    assert.match(html, want);
    assert.match(html, /id="diagnoseBtn"/);
  }
});

test('a page that names its own picture keeps it, once, also for Twitter', () => {
  const m = createPageMeta({ origin: 'https://doc.test', read: () => '<head><title>T</title>\n<meta property="og:image" content="https://doc.test/media/og/t.jpg?v=1&amp;x=2">\n<meta property="og:image:width" content="1200"></head>' });
  const html = m.render('t');
  assert.equal(html.match(/property="og:image" /g).length, 1);
  assert.equal(html.match(/og:image:width/g).length, 1);
  assert.match(html, /name="twitter:image" content="https:\/\/doc.test\/media\/og\/t.jpg\?v=1&amp;x=2"/);
  assert.match(html, /property="og:title" content="T"/);
});

// The width and height in a JPEG's frame header.
function jpegSize(file) {
  const b = fs.readFileSync(file);
  for (let i = 2; b[i] === 0xff; i += 2 + b.readUInt16BE(i + 2)) if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xc2) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
  return null;
}

test('every page shows a picture of its own when it is shared, and the file is there, 1200 by 630', async (t) => {
  const app = createApp({ env: {}, trustIndex: { lookup: async () => null, seller: async () => ({ resources: 0 }), summary: () => null, refresh: async () => {} }, status: { snapshot: async () => ({}) } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const root = path.join(__dirname, '..');
  const ROUTES = { index: '/', town: '/trust/city', 'trust-city': '/trust/towers' };
  for (const n of ['agent-wallet', 'concordium-agent', 'concordium-kit', 'concordium-payto', 'concordium-proof']) ROUTES[n] = `/${n}.html`;
  const pages = fs.readdirSync(path.join(root, 'public')).filter((f) => f.endsWith('.html') && f !== 'vault-owner-tool.html').map((f) => f.slice(0, -5)); // that one is a file to save, not a page to share
  assert.ok(pages.length >= 20);
  const seen = new Set();
  const check = (name, html, origin, folder) => {
    const of = (attr, key) => [...html.matchAll(new RegExp(`<meta ${attr}="${key}" content="([^"]+)">`, 'g'))].map((x) => x[1]);
    const [image, more] = of('property', 'og:image');
    assert.ok(image && !more, `${name}: one og:image`);
    assert.ok(image.startsWith(`${origin}/`), `${name}: ${image}`);
    assert.deepEqual(of('name', 'twitter:image'), [image], name);
    assert.deepEqual(of('name', 'twitter:card'), ['summary_large_image'], name);
    for (const key of ['og:title', 'og:description', 'og:url', 'og:image:width', 'og:image:height']) assert.equal(of('property', key).length, 1, `${name}: ${key}`);
    assert.deepEqual(jpegSize(path.join(root, folder, new URL(image).pathname)), [1200, 630], name);
    assert.ok(!seen.has(image), `${name} shares its picture with another page`);
    seen.add(image);
  };
  for (const name of pages) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${ROUTES[name] || `/${name}`}`);
    assert.equal(r.status, 200, name);
    check(name, await r.text(), 'https://x402-doctor.fizzl.eu', 'public');
  }
  for (const f of ['index.html', 'pay.html']) check(f, fs.readFileSync(path.join(root, 'public-buy', f), 'utf8'), 'https://buy.fizzl.eu', 'public-buy');
});
