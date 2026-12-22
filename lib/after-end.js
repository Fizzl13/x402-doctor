// Work that must follow a paid answer: releasing the check that was bought, handing in the pass that was sold. Not on
// 'finish': that never comes when the buyer hung up first, and the money has moved by then. And not by wrapping
// res.end in the route itself: inside the paywall that end only puts the answer aside, before the payment settles.
//
// So `hooks` is mounted before the paywall, and a route behind it calls afterEnd(res, fn): fn(res) runs once, when the
// response has really ended, with its final status and PAYMENT-RESPONSE, whether or not anyone is still there.
'use strict';

const { whenEnded } = require('./fizzl-vault');

function hooks(_req, res, next) {
  const list = [];
  res.locals.afterEnd = list;
  whenEnded(res, () => { for (const fn of list) { try { fn(res); } catch (err) { console.error('[after-end]', err.message); } } });
  next();
}

// Without the middleware (a route used on its own): on 'finish'.
function afterEnd(res, fn) {
  if (res.locals?.afterEnd) res.locals.afterEnd.push(fn);
  else res.on('finish', () => fn(res));
}

module.exports = { hooks, afterEnd };
