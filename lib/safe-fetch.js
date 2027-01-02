// Outbound HTTP for diagnosing user-submitted URLs.
//
// The doctor fetches arbitrary URLs server-side, so every connection is
// checked against private/reserved address ranges *at connect time* (not in
// a separate DNS lookup beforehand, which DNS rebinding would bypass).
// Redirects are followed manually so each hop is re-checked, responses are
// size-capped, and every request has a timeout.

const dns = require('dns');
const net = require('net');
const { Agent, buildConnector, fetch } = require('undici');

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

// Not the public internet: private, loopback, link-local, multicast, documentation, benchmarks and what is reserved (IANA's
// special-purpose registries). In IPv6 only 2000::/3 is given out; tunnels inside it (Teredo, 6to4) carry any IPv4 address.
// The same list as presign-guard's src/guarded-fetch.js.
const RESERVED = new net.BlockList(), PUBLIC_V6 = new net.BlockList();
for (const [base, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) RESERVED.addSubnet(base, bits, 'ipv4');
for (const [base, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) RESERVED.addSubnet(base, bits, 'ipv6');
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
// An IPv4 address in IPv6, dotted (::ffff:127.0.0.1) or as the URL parser writes it (::ffff:7f00:1).
const V4_IN_V6 = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i;

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return RESERVED.check(ip, 'ipv4');
  if (!net.isIPv6(ip)) return true;
  const inside = V4_IN_V6.exec(ip);
  if (inside) return isPrivateIp(inside[1] ?? [inside[2], inside[3]].flatMap((h) => [parseInt(h, 16) >> 8, parseInt(h, 16) & 255]).join('.'));
  return !PUBLIC_V6.check(ip, 'ipv6') || RESERVED.check(ip, 'ipv6');
}

class BlockedAddressError extends Error {
  constructor(message) {
    super(message);
    this.code = 'EBLOCKED';
    this.statusCode = 400;
  }
}

// dns.lookup replacement used by the connection pool: resolves every address
// and refuses the connection if any of them is private.
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const blocked = addresses.find((a) => isPrivateIp(a.address));
    if (blocked) return callback(new BlockedAddressError(`${hostname} resolves to a private/internal address (${blocked.address}).`));
    if (options && options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

// A connection pool for a fetch that isn't safeFetch (the paying wallet, lib/spot-wallet.js): every connection it opens,
// redirects included, is refused when it goes to a private address. An IP in the URL never reaches the DNS lookup, so
// it is checked before connecting.
function createGuardedDispatcher(options = {}) {
  const connect = buildConnector({ lookup: guardedLookup });
  return new Agent({
    ...options,
    connect(opts, callback) {
      const host = String(opts.hostname || '').replace(/^\[|\]$/g, '');
      if (net.isIP(host) && isPrivateIp(host)) return callback(new BlockedAddressError('Refused: a local/internal address.'));
      return connect(opts, callback);
    },
  });
}

function createSafeFetch({ allowPrivate = false, timeoutMs = DEFAULT_TIMEOUT_MS, maxBodyBytes = MAX_BODY_BYTES } = {}) {
  const dispatcher = new Agent({
    connect: allowPrivate ? {} : { lookup: guardedLookup },
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  });

  function assertAllowedUrl(url) {
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw Object.assign(new Error('Only http/https URLs are supported.'), { statusCode: 400 });
    }
    if (isLocal(url)) throw new BlockedAddressError('Cannot diagnose a local/internal address.');
  }

  // The URL itself names this machine or a private network. A name that only resolves there is refused when connecting.
  function isLocal(url) {
    if (allowPrivate) return false;
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || (net.isIP(host) !== 0 && isPrivateIp(host));
  }

  // Returns { status, headers, url, text, redirects }. The body is read up to
  // maxBodyBytes; anything beyond is dropped and `truncated` is set.
  async function safeFetch(rawUrl, options = {}) {
    let url = new URL(rawUrl);
    const redirects = [];
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      assertAllowedUrl(url);
      let res;
      try {
        res = await fetch(url, { ...options, dispatcher, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        const cause = err.cause || err;
        if (cause.code === 'EBLOCKED') throw cause;
        if (cause.name === 'TimeoutError' || err.name === 'TimeoutError') throw new Error(`timed out after ${timeoutMs / 1000}s`);
        throw new Error(cause.message || err.message);
      }
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
        await res.body?.cancel();
        const next = new URL(res.headers.get('location'), url);
        redirects.push({ status: res.status, from: url.href, to: next.href });
        url = next;
        if (res.status === 303) options = { ...options, method: 'GET', body: undefined };
        continue;
      }
      const { text, truncated } = await readCapped(res, maxBodyBytes);
      return { status: res.status, headers: res.headers, url: url.href, text, truncated, redirects };
    }
    throw new Error(`more than ${MAX_REDIRECTS} redirects`);
  }

  // For the paid routes: what will never be fetched is refused before the 402, so nobody is asked to pay for it.
  safeFetch.isLocal = isLocal;
  return safeFetch;
}

async function readCapped(res, maxBytes) {
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      truncated = true;
      chunks.push(value.subarray(0, value.length - (size - maxBytes)));
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

module.exports = { MAX_BODY_BYTES, createSafeFetch, createGuardedDispatcher, readCapped, isPrivateIp, guardedLookup, BlockedAddressError };
