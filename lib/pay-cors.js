// pay-cors.js
//
// Fizzl Pay's "Try it" page on Fizzl Checkout (https://checkout.fizzl.eu/checkout/fizzl-pay, 30 Nov 2026): a person
// pays a Fizzl Pay quote in CCD from the Concordium app, so that page asks POST /v1/pay for the 402 and sends the
// payment from the browser. Only that origin and only where it is mounted (/v1/pay): the payment headers are allowed
// in and the answer's payment headers can be read. Every other origin gets no CORS headers, as before.
const PAY_ORIGINS = new Set(["https://checkout.fizzl.eu"]);

function payCors(req, res, next) {
  res.vary("Origin");
  const origin = req.get("origin");
  if (!origin || !PAY_ORIGINS.has(origin)) return next();
  res.set({
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, payment-signature, x-payment, x-sealed-delivery",
    "Access-Control-Expose-Headers": "payment-required, payment-response, x-payment-response, x-payment-id-check, x-payment-id-recheck, x-payment-retention, x-fizzl-pay-quote, retry-after",
    "Access-Control-Max-Age": "600",
  });
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
}

module.exports = { payCors, PAY_ORIGINS };
