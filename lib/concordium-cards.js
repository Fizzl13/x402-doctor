// Agent Cards for ccd-agent-kit agents, made and hosted here, so an owner without a website can pin spending rules
// on Concordium (Frits, 4 Dec 2026: "Laptop compleet": the setup page at /concordium-kit.html).
//
// The owner gives a badge and the rules (CCD per payment, CCD per 24 hours, the accounts it may pay). We look the badge
// up in Concordium's own badge service (network, owner, agent id, status), build the card the way Fizzl's own pinned
// cards are built (the Concordium badge extension plus https://fizzl.eu/a2a/spending-rules/v1), store it once and serve
// it at /concordium/cards/<id>.json. The card is never edited: other rules make another card with another id, which the
// owner pins again. Its id comes from its content, so the same badge and rules always give the same URL.
//
// We only build cards from fields we check (no free JSON is hosted) and never touch the chain: pinning is the owner's
// own setAgentURI, signed in their own wallet on the pin page. Stored in the usage-log repo (USAGE_LOG_TOKEN) under
// concordium-cards/; without that token, making cards is off.

const crypto = require('node:crypto');
const { normalizeBadge, isConcordiumAccount } = require('./concordium-agent');

const BADGE_SERVICE = 'https://agent-registry-mcp.concordium.com';
const DEFAULT_REPO = 'Fizzl13/usage-log';
const GENESIS = { mainnet: '9dd9ca4d19e9393877d2c44b70f89acb', testnet: '4221332d34e1694168c2a0c0b3fd0f27' };
const CONTRACTS = { mainnet: { cis8004: '10082.0', cis8: '10081.0' }, testnet: { cis8004: '12802.0', cis8: '12801.0' } };
const RULES_EXT = 'https://fizzl.eu/a2a/spending-rules/v1';
const BADGE_EXT = 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1';
const MAX_PAYEES = 20;
const ID_RE = /^[0-9a-f]{24}$/;

class CardError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// "0.01", "30", "150.5": a positive CCD amount with at most 6 decimals, at most a million.
function ccdAmount(value, what) {
  const s = String(value ?? '').trim();
  if (!/^\d{1,7}(\.\d{1,6})?$/.test(s) || !(Number(s) > 0) || Number(s) > 1e6) throw new CardError(400, `${what}: a CCD amount above 0, at most 6 decimals`);
  return String(Number(s));
}

// Plain text for the card's name and description: no control characters, trimmed, capped.
const plain = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function parseRequest(body) {
  const badge = normalizeBadge(body?.badge);
  if (!badge) throw new CardError(400, 'badge: the CIS-2 token address of your agent (or the Agent ID the registry app shows)');
  const perTx = ccdAmount(body?.perTx, 'perTx');
  const perDay = ccdAmount(body?.perDay, 'perDay');
  if (Number(perDay) < Number(perTx)) throw new CardError(400, 'perDay must be at least perTx');
  const raw = Array.isArray(body?.payees) ? body.payees : String(body?.payees ?? '').split(/[\s,]+/);
  const payees = [...new Set(raw.map((p) => String(p).trim()).filter(Boolean))];
  if (payees.length > MAX_PAYEES) throw new CardError(400, `payees: at most ${MAX_PAYEES}`);
  const wrong = payees.find((p) => !isConcordiumAccount(p));
  if (wrong) throw new CardError(400, `payees: ${wrong.slice(0, 60)} is not a Concordium account address`);
  return { badge, perTx, perDay, payees, name: plain(body?.name, 80), description: plain(body?.description, 300) };
}

// What Concordium's own badge service says about the agent: network, owner, agent id, status.
async function lookupAgent(badge, { fetchImpl = globalThis.fetch, service = BADGE_SERVICE } = {}) {
  let res;
  try {
    res = await fetchImpl(`${service}/v1/badge-check/${encodeURIComponent(badge)}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  } catch {
    throw new CardError(502, "Concordium's badge service didn't answer; try again in a minute");
  }
  const data = await res.json().catch(() => null);
  const on = data?.on_chain || {};
  if (!data || res.status === 404 || !on.owner_account || !Number.isInteger(data.token_id)) throw new CardError(404, 'No agent with this badge in Concordium\'s Agent Registry: register the agent first');
  if (!GENESIS[data.network]) throw new CardError(502, `Concordium's badge service named an unknown network (${String(data.network).slice(0, 20)})`);
  if (!isConcordiumAccount(on.owner_account)) throw new CardError(502, "Concordium's badge service gave no owner account");
  if (on.status !== 'Active') throw new CardError(409, `The agent is ${String(on.status || 'not Active').slice(0, 20)}: only an Active agent may pay`);
  return { network: data.network, owner: on.owner_account, agentId: data.token_id };
}

// The card, as Fizzl's pinned cards are built (concordium-pay-guard/live/agent-card-mainnet.json), without its url.
function buildCard(req, agent) {
  const g = GENESIS[agent.network];
  const c = CONTRACTS[agent.network];
  const owner = `ccd:${g}:${agent.owner}`;
  const limits = {
    tokens: { CCD: { perTx: req.perTx, perDay: req.perDay } },
    window: '24h',
    otherTokens: 'deny',
    sellers: req.payees.length ? `an allow list of ${req.payees.length}` : 'any',
    aboveLimits: 'the owner approves or denies; no answer means not paid',
    sharedBy: 'this agent only',
  };
  const rules = { v: '1', issuer: null, limits, ...(req.payees.length ? { payees: req.payees } : {}), mandate: null };
  return {
    name: req.name || `Agent #${agent.agentId}`,
    description: req.description || `A Concordium agent that pays with ccd-agent-kit. Its owner's spending rules are in this card, pinned on Concordium with it: at most ${req.perTx} CCD a payment and ${req.perDay} CCD in 24 hours.`,
    version: '1.0.0',
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    authentication: { schemes: [] },
    skills: [],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [
        {
          uri: BADGE_EXT,
          description: 'Verified by Concordium badge — on-chain agent identity in a CIS-8004 registry',
          required: false,
          params: {
            tokenAddress: `ccd:${g}/cis-2:${req.badge}`,
            owner: { account: owner },
            agentWallet: owner,
            contracts: { cis8004: `ccd:${g}:${c.cis8004}`, cis8: `ccd:${g}:${c.cis8}` },
            verify: 'Resolve tokenAddress via CIS-8004 agent_of; confirm owner + status=Active + card SHA-256 == metadata_hash.',
            verification: {
              service: 'Concordium Agent Registry',
              verifyUrl: `${BADGE_SERVICE}/v1/badge-check/${req.badge}`,
              mcp: `${BADGE_SERVICE}/mcp`,
              docs: 'https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html',
            },
          },
        },
        { uri: RULES_EXT, description: "The owner's spending rules for this agent, pinned on Concordium with this card: the limits per token and the payees it may pay.", required: false, params: rules },
      ],
    },
    provider: { organization: 'Fizzl', url: 'https://fizzl.eu' },
    documentationUrl: 'https://github.com/Fizzl13/x402-examples/tree/main/concordium-pay-guard',
    registrations: [{ agentId: agent.agentId, agentRegistry: `ccd:${g}:${c.cis8004}` }],
  };
}

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// The card with its own url, as the exact text served (and hashed by the pin page and the badge check).
function finishCard(card, publicUrl) {
  const id = sha256(JSON.stringify(card)).slice(0, 24);
  const url = `${publicUrl.replace(/\/$/, '')}/concordium/cards/${id}.json`;
  const { name, description, ...rest } = card;
  const text = `${JSON.stringify({ name, description, url, ...rest }, null, 2)}\n`;
  return { id, url, text, sha256: sha256(text) };
}

// Cards in the usage-log repo (GitHub contents API), with a memory cache; null without USAGE_LOG_TOKEN.
function createCardStore({ env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const token = env.USAGE_LOG_TOKEN;
  if (!token) return null;
  const repo = env.USAGE_LOG_REPO || DEFAULT_REPO;
  const headers = { authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'x402-doctor/concordium-cards' };
  const memo = new Map();
  // Ids asked for that aren't there, for 10 minutes: random ids must not each cost a GitHub API call on our token
  // (5,000 an hour, shared with the usage log).
  const missing = new Map();
  const MISS_MS = 10 * 60 * 1000;
  const url = (id) => `https://api.github.com/repos/${repo}/contents/concordium-cards/${id}.json`;
  const remember = (id, text) => { missing.delete(id); memo.set(id, text); if (memo.size > 500) memo.delete(memo.keys().next().value); };
  async function get(id) {
    if (!ID_RE.test(id)) return null;
    if (memo.has(id)) return memo.get(id);
    if (missing.has(id) && now() - missing.get(id) < MISS_MS) return null;
    const res = await fetchImpl(url(id), { headers: { ...headers, accept: 'application/vnd.github.raw+json' }, signal: AbortSignal.timeout(15000) });
    if (res.status === 404) { missing.set(id, now()); if (missing.size > 5000) missing.delete(missing.keys().next().value); return null; }
    if (!res.ok) throw new Error(`card store: HTTP ${res.status}`);
    const text = await res.text();
    remember(id, text);
    return text;
  }
  async function put(id, text) {
    missing.delete(id);
    if (await get(id)) return;
    const res = await fetchImpl(url(id), { method: 'PUT', headers: { ...headers, accept: 'application/vnd.github+json', 'content-type': 'application/json' }, body: JSON.stringify({ message: `concordium card ${id}`, content: Buffer.from(text, 'utf8').toString('base64') }), signal: AbortSignal.timeout(15000) });
    // 422: another request stored the same card just now (same id, same text).
    if (!res.ok && res.status !== 422) throw new Error(`card store: HTTP ${res.status}`);
    remember(id, text);
  }
  return { get, put };
}

// POST /api/v1/concordium/cards and GET /concordium/cards/:id.json.
// At most this many new cards per badge a day: an owner tries a few rule sets, nobody needs more (the name and
// description are free text, so this keeps the store from filling with text under our domain).
const PER_BADGE_DAY = 10;

function createCardRoutes({ store, publicUrl, fetchImpl = globalThis.fetch, service = BADGE_SERVICE, now = () => Date.now() }) {
  const perBadge = new Map(); // badge -> { day, n }
  async function make(req, res) {
    if (!store) return res.status(503).json({ error: 'card hosting is off on this server' });
    try {
      const request = parseRequest(req.body);
      const day = new Date(now()).toISOString().slice(0, 10);
      const used = perBadge.get(request.badge);
      if (used?.day === day && used.n >= PER_BADGE_DAY) throw new CardError(429, `at most ${PER_BADGE_DAY} new cards a day for one badge; try again tomorrow`);
      const agent = await lookupAgent(request.badge, { fetchImpl, service });
      const card = finishCard(buildCard(request, agent), publicUrl);
      await store.put(card.id, card.text);
      perBadge.set(request.badge, { day, n: (used?.day === day ? used.n : 0) + 1 });
      if (perBadge.size > 5000) perBadge.delete(perBadge.keys().next().value);
      const pin = `${publicUrl.replace(/\/$/, '')}/concordium-agent.html?badge=${encodeURIComponent(request.badge)}&uri=${encodeURIComponent(card.url)}`;
      return res.json({ url: card.url, sha256: card.sha256, network: agent.network, owner: agent.owner, agent_id: agent.agentId, badge: request.badge, pin, card: JSON.parse(card.text) });
    } catch (err) {
      if (err instanceof CardError) return res.status(err.status).json({ error: err.message });
      return res.status(502).json({ error: 'the card could not be stored; try again in a minute' });
    }
  }
  async function serve(req, res) {
    const id = String(req.params.id || '');
    if (!store || !ID_RE.test(id)) return res.status(404).json({ error: 'no such card' });
    try {
      const text = await store.get(id);
      if (!text) return res.status(404).json({ error: 'no such card' });
      res.set({ 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=31536000, immutable' });
      return res.send(text);
    } catch {
      return res.status(502).json({ error: 'the card store did not answer; try again' });
    }
  }
  return { make, serve };
}

module.exports = { parseRequest, lookupAgent, buildCard, finishCard, createCardStore, createCardRoutes, CardError, GENESIS, CONTRACTS };
