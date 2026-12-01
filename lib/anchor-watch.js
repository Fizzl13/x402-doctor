// Starts the day's Trust Index anchor (Fizzl13/concordium-next .github/workflows/trust-anchor.yml) when GitHub has not.
// The anchor's hourly schedule runs only 2 to 3 times a day on that private repository (26 to 30 Nov 2026: it had to be
// started by hand on four of five days, and on 1 Dec it had no run from 23:40 until after 09:00 UTC). Once Doctor serves
// today's scan, every half hour it asks GitHub whether anchors/<today>.json is in concordium-next; when it is not, it
// starts the workflow, which anchors the day (or stops at once when a run did it in the meantime). At most one start
// per two hours, so a failing anchor is not started over and over; the schedule stays as the fallback.
//
// Needs ANCHOR_DISPATCH_TOKEN in Render: a fine-grained GitHub token for Fizzl13/concordium-next only, with Actions:
// read and write and Contents: read. It can read that repository and start its workflows; the anchor account's key
// stays in GitHub's secrets. Without it, nothing changes.

const API = 'https://api.github.com';
const DEFAULT_GAP_MS = 2 * 60 * 60 * 1000;

// Is the day anchored? true / false, or null when GitHub could not say (then nothing is started).
function createAnchorLookup({ token, repo = 'Fizzl13/concordium-next', ref = 'main', fetchImpl = globalThis.fetch } = {}) {
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'x402-doctor' };
  return async function anchored(day) {
    try {
      const res = await fetchImpl(`${API}/repos/${repo}/contents/anchors/${day}.json?ref=${ref}`, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) });
      if (res.status === 200) return true;
      if (res.status === 404) return false;
      return null;
    } catch { return null; }
  };
}

function createAnchorWatch({ dispatcher, trustIndex, anchored, now = () => Date.now(), log = console, gapMs = DEFAULT_GAP_MS } = {}) {
  let last = 0;
  async function tick() {
    if (!dispatcher?.enabled || !anchored) return false;
    const at = now();
    if (at - last < gapMs) return false;
    const today = new Date(at).toISOString().slice(0, 10);
    // Only once Doctor serves today's scan: the anchor commits to that day's records.
    const updated = trustIndex?.updated?.() ?? null;
    if (typeof updated !== 'string' || updated.slice(0, 10) !== today) return false;
    const done = await anchored(today);
    if (done !== false) return false;
    last = at;
    log.log(`[trust-anchor] ${today} is not anchored yet; starting trust-anchor.yml in concordium-next`);
    return dispatcher.dispatch();
  }
  return { tick };
}

module.exports = { createAnchorWatch, createAnchorLookup };
