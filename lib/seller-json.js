'use strict';

// A payment challenge is a handful of levels deep, a few dozen with a schema in it. The payment terms are always at the
// top. What is nested deeper than this is cut off, so the checks can't run out of stack on it.
const MAX_NESTING = 200;
const CUT = '[nested too deep]';

// Parses a seller's JSON into something every check can handle: the deepest part cut off, and no "toString" or
// "valueOf" of the seller's own (a value with those throws when it is read as text). An error in a check would leave the
// caller without a verdict, and a different payment could hide behind it. Throws, like JSON.parse, when it isn't JSON.
// The byte order mark that fetch().json() skips is skipped here too.
function parseSellerJson(text) {
  const parsed = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  let level = parsed && typeof parsed === 'object' ? [parsed] : [];
  for (let depth = 1; level.length; depth++) {
    const next = [];
    for (const v of level) {
      if (!Array.isArray(v)) {
        delete v.toString;
        delete v.valueOf;
      }
      for (const k of Object.keys(v)) {
        if (!v[k] || typeof v[k] !== 'object') continue;
        if (depth >= MAX_NESTING) v[k] = CUT;
        else next.push(v[k]);
      }
    }
    level = next;
  }
  return parsed;
}

module.exports = { parseSellerJson };
