// A seller's zero-knowledge proof about the person behind its Concordium payTo (made with /concordium-proof.html,
// served by the seller at /.well-known/concordium-proof.json). The owner's Concordium wallet proves facts about the
// identity a regulated identity provider verified ("18 or older", "lives in the EU") without revealing them, for a
// challenge that ties the proof to one network, one site and one payTo:
//   sha256("concordium-x402-seller-proof:v1|<network>|<origin>|<payTo>")
// x402 Doctor checks, read-only and without paying:
//   1. the file is for this site, a Concordium payTo the 402 offers and that payTo's network, and the presentation
//      was made for that challenge (a copied proof fails on another site or payTo);
//   2. the zero-knowledge proofs verify, with Concordium's own verifier service (web3id-verifier.<network>);
//   3. the credential that proved it is the payTo account's own: an account's encryption key ends with the
//      registration id of its first credential (the wallet proxy's /v0/accEncryptionKey);
//   4. which facts the verified statements establish (adult, eu-residence, eu-nationality, id-document-valid,
//      outside-embargo), never what the file claims.
// The same rules as the Concordium x402 facilitator in Fizzl13/x402-examples (src/proof.js), which verifies against
// its own node.
const crypto = require('node:crypto');
const { NETWORKS, isConcordiumNetwork, isConcordiumAccount } = require('./concordium-agent');

const PROOF_PATH = '/.well-known/concordium-proof.json';
const VERIFIER = {
  mainnet: process.env.CONCORDIUM_VERIFIER_MAINNET || 'https://web3id-verifier.mainnet.concordium.software/v0/verify',
  testnet: process.env.CONCORDIUM_VERIFIER_TESTNET || 'https://web3id-verifier.testnet.concordium.com/v0/verify',
};
const WALLET_PROXY = {
  mainnet: 'https://wallet-proxy.mainnet.concordium.software',
  testnet: 'https://wallet-proxy.testnet.concordium.com',
};
const EU = new Set(['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK']);
// outside-embargo: neither a national nor a resident of a country under a comprehensive US embargo (OFAC: Cuba, Iran,
// North Korea), proven with two non-membership statements (nationality and countryOfResidence not in the set). The
// fact holds only when both are proven and each set covers all three; a longer set (a seller's own list) still counts.
const EMBARGOED = ['CU', 'IR', 'KP'];
const FACT_TEXT = { adult: 'an adult (18 or older)', 'eu-residence': 'lives in the EU', 'eu-nationality': 'an EU national', 'id-document-valid': 'holds a valid identity document', 'outside-embargo': 'not a national or resident of Cuba, Iran or North Korea (countries under a comprehensive US embargo)' };
const TIMEOUT_MS = 8000;

// A Concordium payTo as a plain account address: an x402 option may also name it in the CAIP-10 form
// <network>:<account> (ccd:<genesis>:<account>), for the option's own network only.
const plainPayTo = (a) => { const p = String(a?.payTo ?? ''); const pre = `${a?.network}:`; return p.startsWith(pre) ? p.slice(pre.length) : p; };
const challengeFor = (network, origin, payTo) => crypto.createHash('sha256').update(`concordium-x402-seller-proof:v1|${network}|${origin}|${payTo}`).digest('hex');
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');

// A(day): the exclusive dob upper bound that means "18 or older on day" (Concordium ranges are lower <= value < upper):
// the day after `day` (UTC), its year minus 18, month and day kept, as YYYYMMDD (x402#4767 concordium-buyer-proof
// "Facts"; the value of the SDK's addMinimumAge(18) on that day). It can read YYYY0229 in a year without 29 February;
// bounds compare as strings, so that is fine. Subtracting the years first with Date rolls 29 February over to 1 March
// and counts someone born on 1 March as 18 a day early.
function adultBound(day) {
  const next = ymd(new Date(Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8) + 1)));
  return `${String(+next.slice(0, 4) - 18).padStart(4, '0')}${next.slice(4)}`;
}

// The facts a set of verified account-credential statements establishes, as of `now` (its UTC day).
function factsOf(statements, now = Date.now()) {
  const facts = new Set();
  const day = ymd(new Date(now));
  const maxUpper = adultBound(day);
  for (const s of statements || []) {
    if (s?.type === 'AttributeInRange' && s.attributeTag === 'dob' && /^\d{8}$/.test(String(s.upper)) && String(s.upper) <= maxUpper) facts.add('adult');
    if (s?.type === 'AttributeInSet' && Array.isArray(s.set) && s.set.length && s.set.every((c) => EU.has(String(c).toUpperCase()))) {
      if (s.attributeTag === 'countryOfResidence') facts.add('eu-residence');
      if (s.attributeTag === 'nationality') facts.add('eu-nationality');
    }
    if (s?.type === 'AttributeInRange' && s.attributeTag === 'idDocExpiresAt' && /^\d{8}$/.test(String(s.lower)) && String(s.lower) >= day) facts.add('id-document-valid');
  }
  const outside = (tag) => (statements || []).some((s) => s?.type === 'AttributeNotInSet' && s.attributeTag === tag && Array.isArray(s.set) && EMBARGOED.every((c) => s.set.map((x) => String(x).toUpperCase()).includes(c)));
  if (outside('nationality') && outside('countryOfResidence')) facts.add('outside-embargo');
  return [...facts].sort();
}

// The proof the seller of `url` serves, checked against the 402's Concordium payTos. null when no proof is served or
// the 402 has no Concordium payTo; otherwise { status: 'verified', network, payTo, facts, issuer, credential, created }
// or { status: 'invalid', reason } (or 'not-read' when Concordium's services can't be reached).
async function checkSellerProof(accepts, { url, safeFetch, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const payTos = (accepts || []).filter((a) => isConcordiumNetwork(a?.network) && NETWORKS[a.network] && isConcordiumAccount(plainPayTo(a))).map((a) => ({ network: NETWORKS[a.network].id, payTo: plainPayTo(a) }));
  if (!payTos.length || !url) return null;
  let origin;
  try { origin = new URL(url).origin.toLowerCase(); } catch { return null; }
  let text;
  try {
    const res = await safeFetch(`${origin}${PROOF_PATH}`, { headers: { accept: 'application/json' } });
    if (res.status !== 200) return null;
    text = res.text;
  } catch { return null; }
  let file;
  try { file = JSON.parse(text); } catch { return { status: 'invalid', reason: 'the proof file is not JSON' }; }
  if (file?.type !== 'concordium-x402-seller-proof' || file.version !== 1) return { status: 'invalid', reason: 'not a concordium-x402-seller-proof v1 file' };
  const target = payTos.find((p) => p.payTo === file.payTo && p.network === file.network);
  if (!target) return { status: 'invalid', reason: `the proof is for ${file.network} payTo ${String(file.payTo).slice(0, 8)}…, which this 402 doesn't offer` };
  if (String(file.origin).toLowerCase() !== origin) return { status: 'invalid', reason: `the proof is tied to ${file.origin}, not ${origin}` };
  const challenge = challengeFor(target.network, origin, target.payTo);
  const vp = file.presentation;
  if (String(vp?.presentationContext || '').toLowerCase() !== challenge) return { status: 'invalid', reason: 'the presentation was not made for this site and payTo' };
  const creds = vp.verifiableCredential || [];
  if (creds.length !== 1 || !String(creds[0]?.credentialSubject?.id || '').includes(':cred:')) return { status: 'invalid', reason: 'expected one account credential' };
  const credential = String(creds[0].credentialSubject.id).split(':cred:')[1].toLowerCase();

  let verified;
  try {
    const res = await fetchImpl(VERIFIER[target.network], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(vp), signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = await res.text();
    if (res.status === 400) return { status: 'invalid', reason: `the zero-knowledge proof does not verify (${body.slice(0, 120)})` };
    if (res.status === 404) return { status: 'invalid', reason: 'the credential is not on chain' };
    if (res.status !== 200) return { status: 'not-read', reason: `Concordium's verifier answered ${res.status}` };
    verified = JSON.parse(body);
  } catch (err) { return { status: 'not-read', reason: `Concordium's verifier could not be reached (${err?.message || err})` }; }
  const echoed = verified?.challenge ?? verified?.request?.challenge;
  if (String(echoed || '').toLowerCase() !== challenge) return { status: 'invalid', reason: 'verified for another challenge' };

  let key;
  try {
    const res = await fetchImpl(`${WALLET_PROXY[target.network]}/v0/accEncryptionKey/${target.payTo}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    // A server error or rate limit is the proxy's problem (not-read); a 404 (no such account) still refuses the proof.
    if (res.status >= 500 || res.status === 429) return { status: 'not-read', reason: `the payTo account could not be read (wallet proxy answered ${res.status})` };
    key = String((await res.json())?.accountEncryptionKey || '').toLowerCase();
  } catch { return { status: 'not-read', reason: 'the payTo account could not be read' }; }
  if (!key || !key.endsWith(credential)) return { status: 'invalid', reason: 'the proof comes from a credential that is not the payTo account\'s' };

  const statements = (verified.credentialStatements || verified.request?.credentialStatements || []).flatMap((c) => c?.statement || []);
  const facts = factsOf(statements, now);
  const issuer = String(creds[0].issuer || '').split(':idp:')[1];
  return { status: 'verified', network: target.network, payTo: target.payTo, facts, issuer: issuer !== undefined ? Number(issuer) : null, credential, created: vp.proof?.created ?? file.created ?? null };
}

// The other side: a seller can sell only to buyers who prove a fact about the person behind the paying account. Its
// Concordium option lists the facts in extra.buyerProof (["adult"], or { facts: [...] }); the buyer sends a proof made
// for the account it pays from (/concordium-proof.html?role=buyer, challenge
// sha256("concordium-x402-buyer-proof:v1|<network>|<account>")) as extensions["concordium-buyer-proof"], and the
// facilitator checks it before it sponsors the payment (Fizzl13/x402-examples, concordium-facilitator).
const COUNTRIES = new Set((
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY '
  + 'BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK '
  + 'FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR '
  + 'IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK '
  + 'ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM '
  + 'PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF '
  + 'TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' '));
// A seller's own list of countries the buyer must live in, { residenceIn: ["AT", "CZ"] } next to the facts, reads as one
// fact, "residence-in:AT,CZ" (sorted, no doubles), as in the facilitator's src/proof.js; null when a code is no country.
const RESIDENCE_IN = 'residence-in:';
const countryCodes = (list) => {
  if (!Array.isArray(list) || !list.length || list.length > 100 || !list.every((c) => typeof c === 'string' && /^[A-Za-z]{2}$/.test(c))) return null;
  const codes = [...new Set(list.map((c) => c.toUpperCase()))].sort();
  return codes.every((c) => COUNTRIES.has(c)) ? codes : null;
};
const residenceFact = (list) => { const codes = countryCodes(list); return codes && `${RESIDENCE_IN}${codes.join(',')}`; };
const isResidence = (f) => String(f).startsWith(RESIDENCE_IN);
const residenceCodes = (f) => String(f).slice(RESIDENCE_IN.length).split(',');
// Or a tie to those countries that the seller chooses, since a Concordium identity need not say where somebody lives:
// { countryIn: ["AT", "CZ"], by: ["countryOfResidence", "nationality", "idDocIssuer"] }, shown by a proof about any one
// attribute in `by`. It reads as "country-in:AT,CZ;by=countryOfResidence,nationality", as in the facilitator.
const COUNTRY_IN = 'country-in:';
const COUNTRY_BY = { countryOfResidence: 'lives in', nationality: 'is a national of', idDocIssuer: 'has an identity document from' };
const countryFact = (list, by) => {
  const codes = countryCodes(list);
  if (!codes || !Array.isArray(by) || !by.length || !by.every((a) => typeof a === 'string' && Object.hasOwn(COUNTRY_BY, a))) return null;
  return `${COUNTRY_IN}${codes.join(',')};by=${Object.keys(COUNTRY_BY).filter((a) => by.includes(a)).join(',')}`;
};
const isCountry = (f) => String(f).startsWith(COUNTRY_IN);
const countryParts = (f) => { const [list, by = '', ...rest] = String(f).slice(COUNTRY_IN.length).split(';by='); return { codes: list.split(','), by: rest.length ? [] : by.split(',') }; };
// What each fact is about: a wallet proves one thing about each attribute.
const TAKES = { 'eu-residence': ['countryOfResidence'], 'eu-nationality': ['nationality'], 'outside-embargo': ['countryOfResidence', 'nationality'] };
const takenBy = (facts) => new Set(facts.flatMap((f) => (isResidence(f) ? ['countryOfResidence'] : TAKES[f] ?? [])));
// Whether a wallet can't prove these together.
const clashOf = (facts) => {
  const lists = facts.filter(isResidence).length, countries = facts.filter(isCountry), taken = takenBy(facts);
  return lists > 1 || (lists > 0 && (facts.includes('eu-residence') || facts.includes('outside-embargo')))
    || countries.length > 1 || countries.some((f) => countryParts(f).by.every((a) => taken.has(a)));
};
// One asked fact in this spelling, or null when nobody knows it.
const knownFact = (f) => {
  if (typeof f === 'string') {
    if (isCountry(f)) { const { codes, by } = countryParts(f); return countryFact(codes, by); }
    return Object.hasOwn(FACT_TEXT, f) ? f : isResidence(f) ? residenceFact(residenceCodes(f)) : null;
  }
  if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
  const keys = Object.keys(f).sort().join();
  return keys === 'residenceIn' ? residenceFact(f.residenceIn) : keys === 'by,countryIn' ? countryFact(f.countryIn, f.by) : null;
};
const countryNames = new Intl.DisplayNames(['en'], { type: 'region' });
const orList = (words) => words.join(', ').replace(/, ([^,]*)$/, ' or $1');
// A fact in plain words, to follow "is" or "that they are"; undefined for one nobody knows.
const factText = (f) => {
  if (isResidence(f)) return `living in ${orList(residenceCodes(f).map((c) => countryNames.of(c)))}`;
  if (!isCountry(f)) return FACT_TEXT[f];
  const { codes, by } = countryParts(f);
  return `someone who ${orList(by.map((a) => COUNTRY_BY[a]))} ${orList(codes.map((c) => countryNames.of(c)))}`;
};
const FACTS_HELP = `${Object.keys(FACT_TEXT).join(', ')}, or { "residenceIn": ["AT", "CZ"] } with 1 to 100 two-letter country codes (ISO 3166-1: GB, not UK), or { "countryIn": ["AT", "CZ"], "by": ["countryOfResidence", "nationality", "idDocIssuer"] } with in "by" one or more of these three`;
const CLASH_HELP = 'a wallet proves one thing about each attribute of the identity (country of residence, nationality, issuer of the document), so residenceIn can\'t be asked twice or next to eu-residence or outside-embargo, and countryIn only once, with in "by" an attribute that no other fact is about';
// An asked fact as the seller wrote it: a word in quotes, a rule as the JSON it is.
const asWritten = (f) => (/^[[{]|^\d+ more$/.test(f) ? f : JSON.stringify(f));
// Any JSON a seller wrote, short enough for a message.
const shortJson = (v) => {
  let s;
  try { s = JSON.stringify(v) ?? String(v); } catch { return 'something nested too deep to read'; }
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
};
// The buyerProof to put in place of one that can't be checked or proven: the rules that can be read stay, so the
// seller doesn't end up selling to people it meant to leave out. One list of countries: those on every rule about the
// country of residence, or a place to fill in when none is left. What outside-embargo says about nationality can't be
// kept next to a list (a wallet can't prove both); the recipe says so.
function repairedBuyerProof(want) {
  const inFacts = !Array.isArray(want) && want && typeof want === 'object' && Object.hasOwn(want, 'facts');
  const list = [inFacts ? want.facts : want].flat(5); // a single rule outside a list is still a rule
  const lists = [...list.map((f) => (typeof f === 'string' && isResidence(f) ? residenceCodes(f) : f?.residenceIn)), inFacts ? want.residenceIn : undefined].filter((l) => l !== undefined);
  const facts = [...new Set(list.filter((f) => typeof f === 'string' && Object.hasOwn(FACT_TEXT, f)))];
  const ties = [...list, inFacts ? want : null].map((f) => (typeof f === 'string' ? tieOf(f) : f)).filter((f) => f && typeof f === 'object' && f.countryIn !== undefined);
  if (ties.length) return repairedCountryIn(facts, lists, ties);
  if (!lists.length) return facts.length ? facts : ['adult'];
  let codes = null;
  for (const l of lists) {
    const known = knownCodes(l);
    codes = codes ? codes.filter((c) => known.includes(c)) : [...new Set(known)].sort();
  }
  if (facts.includes('eu-residence')) codes = codes.filter((c) => EU.has(c));
  if (facts.includes('outside-embargo')) codes = codes.filter((c) => !EMBARGOED.includes(c));
  return [...facts.filter((f) => f !== 'eu-residence' && f !== 'outside-embargo'), { residenceIn: codes.length && codes.length <= 100 ? codes : [COUNTRY_CODE] }];
}
// A tie written as a string: the rule's own spelling, or what an answer says showed it ("nationality-in:AT,CZ").
const tieOf = (f) => {
  if (isCountry(f)) { const { codes, by } = countryParts(f); return { countryIn: codes, by }; }
  const [, about, list] = /^(nationality|document-issuer)-in:(.*)$/s.exec(f) || [];
  return about ? { countryIn: list.split(','), by: [about === 'nationality' ? 'nationality' : 'idDocIssuer'] } : null;
};
const knownCodes = (l) => [l].flat().filter((c) => typeof c === 'string').map((c) => c.toUpperCase()).filter((c) => COUNTRIES.has(c));
const COUNTRY_CODE = '<two-letter country code>';
// The same for a seller that asks countryIn. What can be proven together stays as it is. Otherwise each attribute keeps
// one rule, over the countries that are on every rule about it, and "by" keeps what no other rule is about: narrower than
// what was written, never wider. Only outside-embargo can't be kept (it takes residence and nationality both): its
// countries come off the lists, and the recipe says what is lost. A tie only residence may show is a list about residence.
// Two ties that no attribute can show together become one, with a place to choose. What may show the tie is the seller's choice: where "by"
// can't be read there is a place to fill in, never a guess, since nationality lets in people who live elsewhere.
function repairedCountryIn(facts, lists, allTies) {
  const byOf = (t) => Object.keys(COUNTRY_BY).filter((a) => [t.by].flat().includes(a));
  const residenceOnly = (t) => byOf(t).join() === 'countryOfResidence';
  const ties = allTies.filter((t) => !residenceOnly(t));
  lists = [...lists, ...allTies.filter(residenceOnly).map((t) => t.countryIn)];
  const meet = (all) => all.map(knownCodes).reduce((a, b) => a.filter((c) => b.includes(c))).filter((c, k, a) => a.indexOf(c) === k).sort();
  const fill = (codes) => (codes.length && codes.length <= 100 ? codes : [COUNTRY_CODE]);
  const named = ties.map(byOf).filter((b) => b.length);
  const by = named.length ? named.reduce((a, b) => a.filter((x) => b.includes(x))) : [];
  const could = named.flat().length ? Object.keys(COUNTRY_BY).filter((a) => named.flat().includes(a)) : Object.keys(COUNTRY_BY);
  let tie = ties.length ? meet(ties.map((t) => t.countryIn)) : null, living = lists.length ? meet(lists) : null;
  const embargo = facts.includes('outside-embargo'), others = facts.filter((f) => !Object.hasOwn(TAKES, f));
  let livesInEu = facts.includes('eu-residence'), euNational = facts.includes('eu-nationality');
  // outside-embargo stays only when nothing else is about residence or nationality and the document can show the tie.
  if (embargo && tie && !living && !livesInEu && !euNational && (by.includes('idDocIssuer') || !named.flat().length)) {
    return [...others, 'outside-embargo', { countryIn: fill(tie), by: [by.length ? 'idDocIssuer' : '<idDocIssuer>'] }];
  }
  if (embargo) { tie = tie && tie.filter((c) => !EMBARGOED.includes(c)); living = living && living.filter((c) => !EMBARGOED.includes(c)); }
  if (living && livesInEu) { living = living.filter((c) => EU.has(c)); livesInEu = false; }
  const taken = [...(living || livesInEu ? ['countryOfResidence'] : []), ...(euNational ? ['nationality'] : [])];
  const free = (list) => list.filter((a) => !taken.includes(a));
  let shownBy = by.length ? free(by) : [`<${orList(free(could).length ? free(could) : ['idDocIssuer'])}>`];
  const both = tie && !shownBy.length && by.includes('countryOfResidence') ? (living ?? [...EU]).filter((c) => tie.includes(c)).sort() : [];
  if (tie && !shownBy.length && (both.length || !by.includes('nationality'))) { // residence shows it: one list about residence
    living = both;
    livesInEu = false;
    tie = null;
  } else if (tie && !shownBy.length) { // only nationality: one list about nationality
    tie = tie.filter((c) => EU.has(c));
    euNational = false;
    shownBy = ['nationality'];
  }
  return [...others, ...(livesInEu ? ['eu-residence'] : []), ...(euNational ? ['eu-nationality'] : []),
    ...(living ? [{ residenceIn: fill(living) }] : []), ...(tie ? [{ countryIn: fill(tie), by: shownBy }] : [])];
}
// Where the buyer makes its proof, with the seller's lists of countries filled in. The page starts on testnet, and a proof
// counts on its own network only.
const MAINNET = 'mainnet';
const makeProofAt = (facts, network = null) => {
  const f = facts.find(isResidence), g = facts.find(isCountry);
  const { codes, by } = g ? countryParts(g) : {};
  return `https://x402-doctor.fizzl.eu/concordium-proof.html?role=buyer${network === MAINNET ? '&network=mainnet' : ''}${f ? `&residence=${residenceCodes(f).join(',')}` : ''}${g ? `&country=${codes.join(',')}&by=${by.join(',')}` : ''}`;
};
// What a 402's Concordium options ask the buyer to prove: [{ network, payTo, facts, unknown }] (unknown: facts no
// Concordium facilitator checks), empty when none asks. clash: true when a wallet can't prove them together: it proves
// one thing about each attribute (CLASH_HELP).
function buyerProofAsks(accepts) {
  const out = [];
  for (const a of accepts || []) {
    if (!isConcordiumNetwork(a?.network)) continue;
    const want = a?.extra?.buyerProof;
    if (want === undefined || want === null) continue;
    const list = Array.isArray(want) ? want : Array.isArray(want?.facts) ? want.facts : [];
    const facts = new Set(), unknown = new Set();
    for (const f of list) {
      const known = knownFact(f);
      if (known) facts.add(known); else unknown.add(typeof f === 'string' && f.length <= 120 ? f : shortJson(f));
    }
    // Not a list at all, or an empty one: refused by the facilitator, so no option to sell to anyone.
    if (!list.length) unknown.add(shortJson(want));
    // Next to facts, a rule would be skipped by whoever reads only the facts.
    if (!Array.isArray(want) && typeof want === 'object') for (const k of Object.keys(want)) if (k !== 'facts') unknown.add(k.slice(0, 120));
    const clash = clashOf([...facts]);
    out.push({ network: NETWORKS[a.network]?.id ?? a.network, payTo: plainPayTo(a), facts: [...facts], unknown: unknown.size > 5 ? [...[...unknown].slice(0, 5), `${unknown.size - 5} more`] : [...unknown], ...(clash ? { clash } : {}) });
  }
  return out;
}

module.exports = { checkSellerProof, buyerProofAsks, challengeFor, factsOf, adultBound, factText, asWritten, makeProofAt, repairedBuyerProof, FACTS_HELP, CLASH_HELP, FACT_TEXT, PROOF_PATH, EMBARGOED };
