// x402 Forge's tools, sold by x402 Doctor (Frits, 1 Jan 2027: "Doctor verkoopt ze"). GET or POST /api/v1/tool/{slug}
// sells any tool that x402 Forge (forge.fizzl.eu) sells itself, at Forge's price, on the networks Doctor takes, to
// Doctor's own payout addresses, with Doctor's signed receipt. The tool runs at Forge: once the paywall has verified the
// payment, Doctor asks Forge to run it (POST {forge}/forge/resale/{slug}), signed by Doctor's receipt signer, and Forge
// pays nothing and is paid nothing. GET /api/v1/tools lists them, free.
//
// - Which tools and their prices: Forge's slim resale list (/forge/resale/catalog.json), read through safeFetch, kept
//   for 10 minutes, and for at most an hour when Forge doesn't answer; after that, and before the first read, every
//   tool route answers 503 before any 402. A tool's schemas (/forge/resale/catalog/{slug}.json) are read when its
//   route is asked for, and kept 10 minutes for at most 200 tools. A new Forge tool shows up here by itself.
// - For people who look through the list: its whole name, what it answers in one question, its group and a
//   description that ends on a whole word come from Forge's public catalog (/catalog.json, under 1 MB), of which only
//   those four are kept, for 6 hours.
//   Nothing is sold by it: without it the list shows Forge's short description, and the paid routes never wait for it.
// - An unknown tool is a 404 before any 402. A price above MAX_USD (whatever Forge's list says) is left out: a change in
//   Forge's list can't make Doctor charge more than that.
// - Only x402, as the payment check for shops (no credits, vault, pass or MPP), and no vault credit back.
// - What Forge answers is the answer: 200 is settled, Forge's 400 and 422 (the input or the tool said no) go to the
//   buyer unsettled, anything else (Forge down, slow, refusing the signature) is a 502 and is not settled, so the
//   buyer is not charged (lib/paid-api.js: the paywall settles only an answer below 400).
// - The signed text (the same in x402-forge's src/resale.ts):
//     x402-doctor forge resale v1 / slug / body_sha256 (of the exact body sent) / ts (unix seconds) / nonce (32 hex)
//   as EIP-191 personal_sign. No receipt of Doctor's starts with it: those sign canonical JSON ("{...") or EIP-712.

'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { declareDiscoveryExtension } = require('@x402/extensions/bazaar');
const { canonicalPath } = require('./buy/once');

const TOOLS_ROUTE = '/api/v1/tools';
const TOOL_PREFIX = '/api/v1/tool';
const TOOL_PATTERN = `${TOOL_PREFIX}/:slug`;
const DEFAULT_FORGE_URL = 'https://forge.fizzl.eu';
const CATALOG_PATH = '/forge/resale/catalog.json';
const RESALE_PATH = '/forge/resale';
// The most Doctor charges for one Forge tool, whatever Forge's list says (FORGE_MAX_USD can lower it, never raise it).
const MAX_USD = 0.05;
const TTL_MS = 10 * 60 * 1000;
const STALE_MS = 60 * 60 * 1000;
const RETRY_MS = 15 * 1000;
const ABOUT_PATH = '/catalog.json';
const ABOUT_TTL_MS = 6 * 60 * 60 * 1000;
const ABOUT_RETRY_MS = 60 * 1000;
const ABOUT_WAIT_MS = 3000; // the longest the free list waits for it, and only when it has none yet
const MAX_TOOLS = 500;
const MAX_ENTRY_BYTES = 32 * 1024; // one tool's name, description, schemas and examples
const MAX_FULL = 200; // tools whose schemas are kept at once
const NEGATIVE_MS = 60 * 1000; // how long a tool without schemas at Forge is not asked for again
const MAX_LIST_BYTES = require('./safe-fetch').MAX_BODY_BYTES;
const MAX_BODY = '64kb'; // Forge reads at most 64 KB on its resale route (RESALE_BODY_LIMIT)
// The 402 rides base64 in a header that clients cut at 16 kB (lib/paid-api.js): the Bazaar part of a tool stays under this.
// The 402's PAYMENT-REQUIRED header carries every accept (about 5.3 KB of JSON with all of Doctor's live networks),
// the description and the Bazaar declaration, base64 encoded. Clients (undici, h11) break above 16 KB; the Bazaar part is
// kept at 2,000 bytes and the description at 500 characters (the CDP facilitator refuses more), so the header stays
// near 11 KB. The full schemas are in Forge's per-tool file.
const MAX_BAZAAR_BYTES = 2000;
const MAX_EXAMPLE_BYTES = 2400; // only for a tool whose input example doesn't fit in that (two of 121 on 2 Jan 2027)
const MAX_DESCRIPTION = 500;

const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
const DOCTOR_PARAMS = new Set(['pq', 'payWith']);
const HEX64 = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;
const PRICE = /^\$?(\d+)(?:\.(\d{1,6}))?$/;

const sha256Hex = (s) => createHash('sha256').update(s).digest('hex');

function resaleMessage({ slug, bodySha256, ts, nonce }) {
  if (!SLUG.test(String(slug)) || !HEX64.test(String(bodySha256)) || !Number.isSafeInteger(ts) || ts <= 0 || !NONCE.test(String(nonce))) throw new Error('bad resale fields');
  return `x402-doctor forge resale v1\nslug: ${slug}\nbody_sha256: ${bodySha256}\nts: ${ts}\nnonce: ${nonce}`;
}

// "$0.001" → { price: '$0.001', usd: 0.001 }, or null: not a price, zero, or above the cap.
function priceOf(raw, maxUsd) {
  const m = PRICE.exec(String(raw ?? '').trim());
  if (!m) return null;
  const usd = Number(`${m[1]}.${m[2] || '0'}`);
  if (!(usd > 0) || usd > maxUsd + 1e-12) return null;
  return { price: `$${m[1]}${m[2] ? `.${m[2]}` : ''}`, usd };
}

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// One tool from Forge's slim list (slug, name, price, a short description, input names), or why not.
function listedTool(t, maxUsd) {
  if (!isObject(t) || !SLUG.test(String(t.slug))) return { skip: 'bad slug' };
  const p = priceOf(t.price, maxUsd);
  if (!p) return { skip: `price ${String(t.price).slice(0, 20)}` };
  const input = Array.isArray(t.input) ? t.input.filter((k) => typeof k === 'string').slice(0, 8).map((k) => k.slice(0, 40)) : [];
  return { tool: { slug: t.slug, name: text(t.name, 120) || t.slug, description: text(t.description, 300), price: p.price, usd: p.usd, input } };
}

// What a person reads about a tool in Forge's public catalog, or null.
function aboutTool(p) {
  if (!isObject(p) || !SLUG.test(String(p.slug))) return null;
  return {
    name: clipWords(text(p.name, 300), 120) || null,
    question: clipWords(text(p.question, 400), 160) || null,
    category: /^[a-z]{2,20}$/.test(String(p.category)) ? p.category : null,
    description: clipWords(text(p.description, 1200), 180) || null,
  };
}

// One tool in full (Forge's /forge/resale/catalog/{slug}.json), for its 402 and its run; it must have the listed price.
function fullTool(t, listed) {
  if (!isObject(t) || t.slug !== listed.slug) return { skip: 'another tool' };
  if (priceOf(t.price, Infinity)?.price !== listed.price) return { skip: 'price differs from the list' };
  if (!isObject(t.input_schema)) return { skip: 'no input schema' };
  const tool = {
    ...listed,
    name: text(t.name, 120) || listed.name,
    description: text(t.description, 1200) || listed.description,
    input_schema: t.input_schema,
    input_example: isObject(t.input_example) ? t.input_example : {},
    output_schema: isObject(t.output_schema) ? t.output_schema : null,
    output_example: isObject(t.output_example) ? t.output_example : null,
  };
  if (Buffer.byteLength(JSON.stringify(tool)) > MAX_ENTRY_BYTES) return { skip: 'too large' };
  return { tool };
}

// Forge's resale list, small in memory: the slim list (at most MAX_TOOLS tools) and, per tool that was asked for, its
// schemas (at most MAX_FULL tools, each at most MAX_ENTRY_BYTES, kept ttlMs).
function createForgeCatalog({ safeFetch, forgeUrl = DEFAULT_FORGE_URL, maxUsd = MAX_USD, ttlMs = TTL_MS, staleMs = STALE_MS, aboutWaitMs = ABOUT_WAIT_MS, now = () => Date.now(), log = console } = {}) {
  const url = `${forgeUrl}${CATALOG_PATH}`;
  let tools = null; // Map slug -> listed tool
  let readAt = 0;
  let skipped = 0;
  let lastError = null;
  let failedAt = -Infinity;
  let loading = null;
  let about = null; // Map slug -> { name, question, category, description }
  let aboutAt = 0;
  let aboutTried = -Infinity;
  let aboutLoading = null;
  const full = new Map(); // slug -> { tool, price, at } (insertion order: the oldest goes first)
  const fullLoading = new Map();
  const unavailable = (why) => Object.assign(new Error(`x402 Forge's tool list can't be read now (${why}); try again in a minute`), { statusCode: 503, code: 'forge_catalog_unavailable' });

  async function load() {
    const res = await safeFetch(url, { headers: { accept: 'application/json' } });
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    // safeFetch stops at its size cap: a list cut off there is not read at all (Forge's list must stay slim).
    if (res.truncated) throw new Error(`the list is larger than safeFetch reads (${Math.round(MAX_LIST_BYTES / 1024)} kB); Forge's /forge/resale/catalog.json must stay slim`);
    const body = JSON.parse(res.text);
    if (!isObject(body) || !Array.isArray(body.tools)) throw new Error('no tools[]');
    const next = new Map();
    let skip = 0;
    for (const t of body.tools) {
      if (next.size >= MAX_TOOLS) { skip++; continue; }
      const { tool } = listedTool(t, maxUsd);
      if (tool && !next.has(tool.slug)) next.set(tool.slug, tool); else skip++;
    }
    tools = next;
    skipped = skip;
    readAt = now();
    lastError = null;
    for (const [slug, kept] of full) if (kept.price !== next.get(slug)?.price) full.delete(slug);
  }

  function refresh() {
    if (!loading) {
      loading = load().catch((err) => {
        lastError = err.message;
        failedAt = now();
        log.warn?.(`[forge-resale] tool list not read: ${err.message}`);
      }).finally(() => { loading = null; });
    }
    return loading;
  }

  async function loadAbout() {
    const res = await safeFetch(`${forgeUrl}${ABOUT_PATH}`, { headers: { accept: 'application/json' } });
    if (res.status !== 200 || res.truncated) throw new Error(res.truncated ? 'too large' : `status ${res.status}`);
    const body = JSON.parse(res.text);
    if (!isObject(body) || !Array.isArray(body.products)) throw new Error('no products[]');
    const next = new Map();
    for (const p of body.products) {
      if (next.size >= MAX_TOOLS) break;
      const a = aboutTool(p);
      if (a) next.set(p.slug, a);
    }
    if (!next.size) throw new Error('no usable products'); // what is kept stays
    about = next;
    aboutAt = now();
  }

  async function loadFull(listed) {
    const res = await safeFetch(`${forgeUrl}${CATALOG_PATH.replace(/\.json$/, '')}/${encodeURIComponent(listed.slug)}.json`, { headers: { accept: 'application/json' } })
      .catch((err) => { throw unavailable(`tool ${listed.slug}: ${err.message}`); });
    if (res.status === 404) { keep(listed, null); return null; }
    if (res.status !== 200 || res.truncated) throw unavailable(`tool ${listed.slug}: status ${res.status}${res.truncated ? ', too large' : ''}`);
    let body;
    try { body = JSON.parse(res.text); } catch { throw unavailable(`tool ${listed.slug}: not JSON`); }
    const { tool, skip } = fullTool(body, listed);
    if (!tool) {
      log.warn?.(`[forge-resale] tool ${listed.slug} left out: ${skip}`);
      keep(listed, null);
      return null;
    }
    keep(listed, tool);
    return tool;
  }

  // A tool's schemas, or null for a tool Forge has no file for (kept NEGATIVE_MS, so a missing one isn't asked for at
  // every request). Refreshing a kept tool evicts nothing; only a new one makes room, oldest first.
  function keep({ slug, price }, tool) {
    if (!full.has(slug)) while (full.size >= MAX_FULL) full.delete(full.keys().next().value);
    full.set(slug, { tool, price, at: now() });
  }

  const catalog = {
    // The listed tools now; throws a 503 when there is no list, or only one older than staleMs.
    async all() {
      const age = now() - readAt;
      // After a failed read Forge is asked again at most every RETRY_MS, not at every request.
      if ((!tools || age > ttlMs) && now() - failedAt >= RETRY_MS) {
        const waiting = refresh();
        // Fresh enough to answer at once; the new list comes in the background.
        if (!tools || age > staleMs) await waiting;
      }
      if (!tools || now() - readAt > staleMs) throw unavailable(lastError || 'not read yet');
      return tools;
    },
    // A listed tool (slim), or null.
    async get(slug) {
      return (await catalog.all()).get(slug) || null;
    },
    // A listed tool with its schemas, or null; throws a 503 when Forge can't say.
    async tool(slug) {
      const listed = await catalog.get(slug);
      if (!listed) return null;
      // Only what was read at the listed price counts.
      const had = full.get(slug), kept = had?.price === listed.price ? had : null, age = now() - (kept?.at ?? 0);
      if (kept && age <= (kept.tool ? ttlMs : NEGATIVE_MS)) return kept.tool;
      // A file that is due but can't be read now: the kept one answers, up to staleMs like the list, so one failed read at
      // Forge is no 503 for a buyer. Forge is asked again after RETRY_MS. A new file is waited for, not fetched behind a 402
      // made from the old one: the paid request would be compared with the new one and refused.
      const spare = kept?.tool && age <= staleMs ? kept : null;
      if (spare && now() - (spare.failedAt ?? -Infinity) < RETRY_MS) return spare.tool;
      const key = `${slug} ${listed.price}`; // a read for an earlier price is not for this request
      if (!fullLoading.has(key)) fullLoading.set(key, loadFull(listed).finally(() => fullLoading.delete(key)));
      try {
        return await fullLoading.get(key);
      } catch (err) {
        // The list can have got another price while this read was on its way.
        if (!spare || tools.get(slug)?.price !== listed.price) throw err;
        if (now() - (spare.failedAt ?? -Infinity) < RETRY_MS) return spare.tool; // one line for all who waited for this read
        spare.failedAt = now();
        log.warn?.(`[forge-resale] the kept file of ${slug} still answers: ${err.message}`);
        return spare.tool;
      }
    },
    // What to tell people about the listed tools: a Map, empty when Forge's catalog can't be read. Read again after 6
    // hours, or after 10 minutes when a listed tool isn't in it; what is kept answers meanwhile.
    async about() {
      const age = now() - aboutAt;
      const due = !about || age > ABOUT_TTL_MS || (age > ttlMs && [...(tools?.keys() || [])].some((slug) => !about.has(slug)));
      if (due && !aboutLoading && now() - aboutTried >= ABOUT_RETRY_MS) {
        aboutTried = now();
        aboutLoading = loadAbout().catch((err) => log.warn?.(`[forge-resale] Forge's catalog not read: ${err.message}`)).finally(() => { aboutLoading = null; });
      }
      if (!about && aboutLoading) {
        let timer;
        await Promise.race([aboutLoading, new Promise((ok) => { timer = setTimeout(ok, aboutWaitMs); })]);
        clearTimeout(timer);
      }
      return about || new Map();
    },
    status: () => ({ tools: tools ? tools.size : null, skipped, schemas_kept: full.size, read_at: readAt ? new Date(readAt).toISOString() : null, error: lastError }),
  };
  return catalog;
}

// The slug of a tool route (canonical: lower case, no trailing slash), or null.
function toolSlugOf(path) {
  const p = canonicalPath(path);
  if (!p.startsWith(`${TOOL_PREFIX}/`)) return null;
  const rest = p.slice(TOOL_PREFIX.length + 1);
  if (!rest || rest.includes('/')) return null;
  let slug;
  try { slug = decodeURIComponent(rest); } catch { return null; }
  return slug;
}

// The tool's Bazaar declaration for this request's method, kept small enough for the 402's header. The input example is
// the last thing to go: agents copy it as it stands, without one they send an empty request the tool refuses, and a
// declaration whose example lacks a required parameter isn't valid to the Bazaar.
function bazaarFor(tool, method, headerSchema) {
  const output = tool.output_schema ? headerSchema(tool.output_schema) : undefined;
  const build = (inputSchema, { withAnswer = false, withExample = true } = {}) => declareDiscoveryExtension({
    method,
    ...(method === 'POST' ? { bodyType: 'json' } : {}),
    input: withExample ? tool.input_example : {},
    inputSchema,
    // The output's schema describes its example: @x402/extensions leaves both out without one.
    ...(withAnswer && tool.output_example ? { output: { ...(output ? { schema: output } : {}), example: tool.output_example } } : {}),
  }).bazaar;
  const short = () => headerSchema(tool.input_schema);
  // Largest first; the first one within the budget is used. Decided by the tool and the method only, so the same
  // declaration is computed again when the paid request comes.
  const ladder = [
    () => build(tool.input_schema, { withAnswer: true }),
    () => build(tool.input_schema),
    () => build(short(), { withAnswer: true }),
    () => build(short()),
  ];
  const bytes = (d) => Buffer.byteLength(JSON.stringify(d));
  let d;
  for (const rung of ladder) {
    d = rung();
    if (bytes(d) <= MAX_BAZAAR_BYTES) return d;
  }
  if (bytes(d) <= MAX_EXAMPLE_BYTES) return d; // the last rung: the example with the short schema
  const bare = build(short(), { withExample: false });
  if (bytes(bare) <= MAX_BAZAAR_BYTES) return bare;
  return build({ type: 'object', properties: {} }, { withExample: false });
}

const localsOf = (ctx) => ctx?.adapter?.req?.res?.locals || ctx?.request?.adapter?.req?.res?.locals || null;
const methodOf = (ctx) => String(ctx?.method || ctx?.request?.method || ctx?.adapter?.getMethod?.() || 'GET').toUpperCase();

// A resource-server extension under the Bazaar's key: on a tool route the 402 carries that tool's schemas and
// description (computed again, the same, when the paid request comes, so the echo check holds). Elsewhere it changes
// nothing.
function bazaarExtension(headerSchema) {
  return {
    key: 'bazaar',
    enrichDeclaration(declaration, ctx) {
      const tool = localsOf(ctx)?.forgeTool;
      return tool ? bazaarFor(tool, methodOf(ctx) === 'POST' ? 'POST' : 'GET', headerSchema) : declaration;
    },
    async enrichPaymentRequiredResponse(declaration, ctx) {
      const tool = localsOf(ctx?.transportContext)?.forgeTool;
      if (tool && ctx.paymentRequiredResponse?.resource) {
        ctx.paymentRequiredResponse.resource.description = toolDescription(tool);
        ctx.paymentRequiredResponse.resource.serviceName = `x402 Doctor: ${tool.name}`.slice(0, 80);
      }
      return declaration;
    },
  };
}

const DESCRIPTION_TAIL = ' An x402 Forge tool, sold by x402 Doctor at Forge\'s price with a signed receipt; a failed run is not charged.';

// At most 500 characters (CDP refuses a longer resource.description), cut on a word boundary.
function clipWords(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

function toolDescription(t) {
  const name = clipWords(t.name, 80);
  const room = MAX_DESCRIPTION - name.length - 2 - DESCRIPTION_TAIL.length;
  const about = clipWords(t.description, room);
  return about ? `${name}: ${about}${DESCRIPTION_TAIL}` : `${name}.${DESCRIPTION_TAIL}`;
}

function createForgeResale({ safeFetch, signer, env = process.env, catalog = null, headerSchema = (s) => s, payWith = () => [], log = console } = {}) {
  const forgeUrl = String(env.FORGE_URL || DEFAULT_FORGE_URL).replace(/\/+$/, '');
  const cap = Math.min(MAX_USD, Number(env.FORGE_MAX_USD) > 0 ? Number(env.FORGE_MAX_USD) : MAX_USD);
  const list = catalog || createForgeCatalog({ safeFetch, forgeUrl, maxUsd: cap, log });
  const off = env.FORGE_RESALE === 'off';
  const express = require('express');
  const parseJson = express.json({ limit: MAX_BODY, type: () => true });

  // Before the payment id and the paywall: the tool is known and priced, the input can be read, or the answer comes now.
  async function before(req, res, next) {
    const slug = toolSlugOf(req.path);
    if (slug === null) return next();
    if (req.method !== 'GET' && req.method !== 'POST') return next();
    res.set('Cache-Control', 'no-store');
    if (off || !signer || !signer.signForgeResale) return res.status(503).json({ error: 'forge_resale_off', message: 'x402 Forge tools are not sold here right now.' });
    if (!SLUG.test(slug)) return res.status(404).json({ error: 'unknown_tool', tools: TOOLS_ROUTE });
    let tool;
    try { tool = await list.tool(slug); } catch (err) { return res.status(err.statusCode || 503).json({ error: err.code || 'forge_catalog_unavailable', message: err.message }); }
    if (!tool) return res.status(404).json({ error: 'unknown_tool', message: `x402 Forge sells no tool "${slug}" through x402 Doctor.`, tools: TOOLS_ROUTE });
    // One spelling of the route for the paywall, the receipt and the payment id.
    const path = `${TOOL_PREFIX}/${slug}`;
    if (req.path !== path) req.url = path + req.url.slice(req.path.length);
    res.locals.forgeTool = tool;
    res.locals.forgeUsd = tool.price;
    res.locals.noVaultCredit = true; // the whole price goes to the tool; nothing is given back
    if (req.method === 'GET') {
      if (Object.values(req.query || {}).some((v) => typeof v !== 'string')) return res.status(400).json({ ok: false, error: 'invalid_input', details: ['give each parameter once'], warnings: [] });
      return next();
    }
    parseJson(req, res, (err) => {
      if (err) return res.status(err.type === 'entity.too.large' ? 413 : 400).json({ ok: false, error: err.type === 'entity.too.large' ? 'body_too_large' : 'invalid_json', warnings: [] });
      // An unpaid POST gets the 402 whatever its body (probes send none); a paid one must be one JSON object.
      if (req.body !== undefined && !isObject(req.body) && (req.headers['payment-signature'] || req.headers['x-payment'])) {
        return res.status(400).json({ ok: false, error: 'invalid_input', details: ['send the parameters as one JSON object'], warnings: [] });
      }
      next();
    });
  }

  // After the paywall verified the payment: Forge runs the tool.
  async function run(req, res) {
    const tool = res.locals.forgeTool;
    if (!tool) return res.status(404).json({ error: 'unknown_tool' });
    let params;
    if (req.method === 'GET') {
      // Doctor's own parameters (the receipt's post-quantum cosignature, paying in AFUEL) are not the tool's.
      params = Object.fromEntries(Object.entries(req.query || {}).filter(([k]) => !DOCTOR_PARAMS.has(k)));
    } else {
      params = isObject(req.body) ? req.body : {};
    }
    const body = JSON.stringify(params);
    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(16).toString('hex');
    let signature;
    try {
      signature = await signer.signForgeResale({ slug: tool.slug, bodySha256: sha256Hex(body), ts, nonce });
    } catch (err) {
      log.error?.(`[forge-resale] signing failed: ${err.message}`);
      return res.status(503).json({ error: 'forge_resale_unavailable', message: 'Not charged. Try again in a minute.' });
    }
    let answer;
    try {
      answer = await safeFetch(`${forgeUrl}${RESALE_PATH}/${encodeURIComponent(tool.slug)}`, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-resale-ts': String(ts), 'x-resale-nonce': nonce, 'x-resale-signature': signature },
      });
    } catch (err) {
      log.warn?.(`[forge-resale] ${tool.slug}: Forge did not answer (${err.message})`);
      return res.status(/timed out/.test(err.message) ? 504 : 502).json({ error: 'forge_unavailable', message: 'x402 Forge did not answer. Not charged.' });
    }
    let out = null;
    try { out = answer.truncated ? null : JSON.parse(answer.text); } catch { out = null; }
    // The tool's own answer, or its refusal of the input: passed on, and only a 200 is settled.
    if (isObject(out) && (answer.status === 200 || answer.status === 400 || answer.status === 422)) return res.status(answer.status).json(out);
    log.warn?.(`[forge-resale] ${tool.slug}: Forge answered ${answer.status}${isObject(out) && out.error ? ` (${String(out.error).slice(0, 40)})` : ''}`);
    return res.status(502).json({ error: 'forge_failed', message: 'x402 Forge could not run the tool. Not charged.', forge_status: answer.status });
  }

  // GET /api/v1/tools: the list, free.
  async function listHandler(req, res) {
    const origin = env.PUBLIC_URL || 'https://x402-doctor.fizzl.eu';
    let tools;
    try { tools = await list.all(); } catch (err) { return res.status(503).json({ error: err.code || 'forge_catalog_unavailable', message: err.message }); }
    const about = await list.about();
    // Without Forge's texts only for a moment: they can be there seconds later.
    res.set('Cache-Control', about.size ? 'public, max-age=300' : 'public, max-age=15');
    res.json({
      service: 'x402 Doctor',
      note: "x402 Forge tools (forge.fizzl.eu), run by Forge and sold by x402 Doctor at the Forge price on every network Doctor takes. GET with query parameters or POST with a JSON body; unpaid, a tool's url answers 402 with the payment options and the tool's input schema and an example, and its output schema when that fits; the full schemas are on forge.fizzl.eu. A failed run is not charged.",
      max_usd: cap,
      pay_with: payWith(),
      count: tools.size,
      tools: [...tools.values()].map((t) => {
        const a = about.get(t.slug);
        return { slug: t.slug, name: a?.name || t.name, ...(a?.question && { question: a.question }), ...(a?.category && { category: a.category }), description: a?.description || t.description, price: t.price, input: t.input, url: `${origin}${TOOL_PREFIX}/${t.slug}` };
      }),
    });
  }

  const price = (ctx) => localsOf(ctx)?.forgeUsd ?? null;

  return { before, run, list: listHandler, price, catalog: list, bazaar: bazaarExtension(headerSchema), enabled: !off && Boolean(signer && signer.signForgeResale), status: () => ({ on: !off && Boolean(signer), forge: forgeUrl, max_usd: cap, ...list.status() }) };
}

module.exports = { createForgeResale, createForgeCatalog, resaleMessage, priceOf, listedTool, fullTool, DOCTOR_PARAMS, toolSlugOf, bazaarFor, bazaarExtension, toolDescription, MAX_BAZAAR_BYTES, MAX_EXAMPLE_BYTES, MAX_DESCRIPTION, sha256Hex, TOOLS_ROUTE, TOOL_PREFIX, TOOL_PATTERN, CATALOG_PATH, RESALE_PATH, DEFAULT_FORGE_URL, MAX_USD };
