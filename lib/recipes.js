// Fix recipes: for each failed or warning check of a diagnosis, the concrete
// change that fixes it, as code for the detected stack (lib/stack.js), filled
// in with the endpoint's own values (payTo, amount, network, route).
//
// Node snippets use the @x402 TypeScript SDK (v2) route config, which is the
// same object for @x402/express, @x402/next and @x402/hono; lines that only
// apply to Express say so. "generic" snippets describe the raw HTTP response,
// for any language. Each recipe has its own test in test/recipes.test.js.

const { NETWORKS, V1_NAMES, familyOf, isEvmAddress, isSolanaAddress, dollarToken, burnAddress, GATEWAY, isGatewayOption } = require('./networks');
// x402 Doctor's own facilitator for sellers (lib/facilitator-service.js): Solana (Phantom included) and NEAR.
const FIZZL_FACILITATOR = 'https://x402-doctor.fizzl.eu/facilitator';
const FIZZL_FREE_SETTLES = 20;

const AUTH_CAPTURE_ESCROWS = { 'v1.1': '0xf96815976523E00e65Be8f34cA5e64b4f41EB19c', 'v1.0': '0xBdEA0D1bcC5966192B070Fdf62aB4EF5b4420cff' }; // as lib/diagnose.js
const { detectStack } = require('./stack');
const { repairedBuyerProof } = require('./concordium-proof');

const USDC_DECIMALS = 6;
const EIP712 = {
  'eip155:8453': { name: 'USD Coin', version: '2' },
  'eip155:84532': { name: 'USDC', version: '2' },
  'eip155:137': { name: 'USD Coin', version: '2' },
  'eip155:43114': { name: 'USD Coin', version: '2' },
};
// The EIP-712 domain the option's own token signs with; null for a token x402 Doctor doesn't know (USD₮0 on X Layer
// signs as "USD₮0" v1, so the network alone doesn't say it).
function domainOf(a) {
  const network = V1_NAMES[a.network] || a.network;
  const token = dollarToken(network, a.asset);
  return token ? token.domain || (token.symbol === 'USDC' ? EIP712[network] : null) || null : null;
}

const j = (v) => JSON.stringify(v);
// "10000" -> "$0.01", "1000" -> "$0.001", "2500000" -> "$2.50"
function usd(atomic) {
  const n = Number(atomic) / 10 ** USDC_DECIMALS;
  return Number.isInteger(n * 100) ? `$${n.toFixed(2)}` : `$${n.toFixed(USDC_DECIMALS).replace(/0+$/, '')}`;
}

// "0.01" -> "10000"; null when it is not a plain decimal.
function toAtomic(value) {
  const text = String(value).trim().replace(/^\$/, '');
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const [whole, frac = ''] = text.split('.');
  return String(BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt((frac + '0'.repeat(USDC_DECIMALS)).slice(0, USDC_DECIMALS)));
}

function optionIndex(check) {
  const m = /^accepts\[(\d+)\]/.exec(check.id);
  return m ? Number(m[1]) : check.option ?? null;
}

// The route config an @x402 SDK expects, with this endpoint's own values.
function routeConfig(ctx, { extensions = false, comment } = {}) {
  const options = (ctx.accepts.length ? ctx.accepts : [{ network: 'eip155:8453' }]).map((a) => {
    const network = V1_NAMES[a.network] || a.network || 'eip155:8453';
    const price = a.amount && /^\d+$/.test(String(a.amount)) ? usd(a.amount) : toAtomic(a.amount || a.maxAmountRequired || '') ? usd(toAtomic(a.amount || a.maxAmountRequired)) : '$0.01';
    const payTo = familyOf(network) === 'solana' ? 'process.env.PAY_TO_SOLANA' : 'process.env.PAY_TO';
    return `      { scheme: "exact", price: ${j(price)}, network: ${j(network)}, payTo: ${payTo} },`;
  });
  return [
    comment ? `// ${comment}` : null,
    `app.use(paymentMiddleware({`,
    ctx.method ? null : '  // no method in the key: GET and POST both pay. Write "GET " or "POST " before the path when you sell only one.',
    `  ${j(ctx.method ? `${ctx.method} ${ctx.path}` : ctx.path)}: {`,
    `    accepts: [`,
    ...options,
    `    ],`,
    `    description: ${j(ctx.challenge?.resource?.description || 'What the caller gets for the payment')},`,
    `    mimeType: ${j(ctx.challenge?.resource?.mimeType || 'application/json')},`,
    extensions ? `    extensions: discovery, // the declareDiscoveryExtension(...) above` : null,
    `  },`,
    `}, resourceServer));`,
  ].filter((l) => l !== null).join('\n');
}

// The option as it should be: the endpoint's own option with the fields that fix it, as JSON. extra is merged into
// the option's extra; replaceExtra replaces it (for another scheme).
function fixedOption(a, { extra, replaceExtra, ...top } = {}) {
  const fixed = { ...a, ...top };
  if (replaceExtra) fixed.extra = replaceExtra;
  else if (extra && Object.keys(extra).length) fixed.extra = { ...(a.extra || {}), ...extra };
  return { language: 'json', stack: 'generic', label: 'The option, fixed', snippet: JSON.stringify(fixed, null, 2) };
}

const node = (label, snippet) => ({ language: 'javascript', stack: 'node', label, snippet });
const express = (label, snippet) => ({ language: 'javascript', stack: 'express', label, snippet });
const raw = (label, snippet, language = 'http') => ({ language, stack: 'generic', label, snippet });
const shell = (label, snippet) => ({ language: 'shell', stack: 'any', label, snippet });

const MIRROR = `// @x402 SDKs put the v2 challenge only in the PAYMENT-REQUIRED header and send
// an empty {} body; some clients read the challenge from the body, so mirror it there.
function mirrorChallengeIntoBody(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode === 402 && !(body && Array.isArray(body.accepts))) {
      const header = res.getHeader("PAYMENT-REQUIRED");
      if (header) {
        try {
          const challenge = JSON.parse(Buffer.from(String(header), "base64").toString("utf8"));
          // the whole challenge: x402 v2 carries resource next to accepts
          body = { ...(body || {}), ...challenge };
        } catch {}
      }
    }
    return json(body);
  };
  next();
}
app.use(mirrorChallengeIntoBody); // before app.use(paymentMiddleware(...))`;

function rawChallenge(ctx) {
  const accepts = ctx.accepts.length ? ctx.accepts : [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: NETWORKS['eip155:8453'].usdc, payTo: '0xYourPayoutAddress', maxTimeoutSeconds: 300, extra: EIP712['eip155:8453'] }];
  const challenge = { x402Version: 2, error: 'Payment required', resource: { url: ctx.url, description: ctx.challenge?.resource?.description || 'What the caller gets', mimeType: 'application/json' }, accepts };
  return `HTTP/1.1 402 Payment Required
PAYMENT-REQUIRED: <base64 of the JSON below>
Content-Type: application/json

${JSON.stringify(challenge, null, 2)}`;
}

// The one method whose answer passes `test`, or '' when several do: a key without a method prices them all, and none of
// them ends up free.
function methodOf(ctx, test) {
  const methods = [...new Set(ctx.probes.filter((p) => test(p.status)).map((p) => p.method))];
  return methods.length === 1 ? methods[0] : '';
}
const onExpress = (ctx) => ctx.family === 'node' && ['express', 'node'].includes(ctx.stack.id);

// Who answers for an app that is not there: the hosting platform itself, told by its own response header. One recipe
// per platform state. Of 822 sellers in the Trust Index without a 402, on 26 Dec 2026: Railway 69, Render 52, Cloudflare
// about 40, Vercel 24.
function hostAnswer(p) {
  const h = p.headers || {};
  const vercel = h['x-vercel-error'];
  if (vercel === 'DEPLOYMENT_PAUSED' || vercel === 'DEPLOYMENT_DISABLED') return { host: 'Vercel', state: 'off', sign: `x-vercel-error: ${vercel}`, steps: ['Open the project in Vercel. If a spending limit or a manual pause stopped it, resume the project there: raising the limit alone does not start it again.', 'Check Billing for an unpaid invoice, and the usage limits of your plan.'] };
  if (vercel === 'DEPLOYMENT_NOT_FOUND') return { host: 'Vercel', state: 'gone', sign: `x-vercel-error: ${vercel}`, steps: ['The address belongs to a deployment that no longer exists. Deploy again, or list the address of the current deployment.', "List the project's own domain, not the address of one deployment: that one stops working when the deployment is removed."] };
  const render = h['x-render-routing'];
  if (/^suspend/.test(render || '')) return { host: 'Render', state: 'off', sign: `x-render-routing: ${render === 'suspend-by-user' ? render : 'suspend'}`, steps: [render === 'suspend-by-user' ? 'Resume the service in the Render dashboard: it was suspended by its owner.' : 'Open the service in the Render dashboard and see why it is suspended. A free service stops when the free hours of the month are used up and comes back on the 1st, or at once on a paid instance.', 'Check Billing for an unpaid invoice.'] };
  if (render === 'no-server') return { host: 'Render', state: 'gone', sign: `x-render-routing: ${render}`, steps: ['Render has no service at this address. Check the name of the service and whether it was deleted or renamed.', 'If the service has its own domain and its onrender.com address is switched off, list the own domain.'] };
  if (h['cf-ray'] && ((p.status >= 521 && p.status <= 526) || p.status === 530)) return { host: 'Cloudflare', state: 'no-origin', sign: `status ${p.status}, with a cf-ray header`, steps: ['Check that your server runs and accepts connections from Cloudflare. With a Cloudflare Tunnel: check that cloudflared is running on that machine.', p.status === 525 || p.status === 526 ? 'The TLS connection between Cloudflare and your server fails: renew the certificate on the server, or install a Cloudflare origin certificate.' : 'Check in the DNS settings of the zone that the record points to the right server.', 'A server at home or on a laptop is offline when that machine is: sell from a host that stays on.'] };
  if (h['x-railway-fallback'] && p.status === 404) return { host: 'Railway', state: 'gone', sign: 'the x-railway-fallback header', steps: ['Railway has no running app at this address. Check that the service still exists and has an active deployment.', 'Check under the settings of the service that this domain still belongs to it.'] };
  if (h['x-railway-fallback']) return { host: 'Railway', state: 'no-origin', sign: 'the x-railway-fallback header', steps: ['Let the app listen on 0.0.0.0 and on the port in process.env.PORT, not on localhost or a port of its own.', 'Check that the target port of the domain, in the settings of the service, is the port the app listens on.', 'Look in the deploy log whether the app starts and keeps running.'] };
  return null;
}

// Only when every answer comes from a hosting: one real answer of the app (a 401 to POST, say) means that it runs.
function hostOf(probes) {
  const answered = probes.filter((p) => p.status !== null && p.status !== undefined);
  const hosts = answered.map(hostAnswer);
  const cloudflare = (p) => [502, 504, 520].includes(p.status) && p.headers?.['cf-ray'] && !p.headers['x-powered-by'];
  return answered.every((p, i) => hosts[i] || cloudflare(p)) ? hosts.find(Boolean) || null : null;
}

function hostFix(ctx) {
  const host = hostOf(ctx.probes);
  if (!host) return null;
  return {
    title: { off: `${host.host} has switched this app off`, gone: `${host.host} has no app at this address`, 'no-origin': `${host.host} cannot reach your server` }[host.state],
    why: `${ctx.probes.map((p) => `${p.method} ${p.status ?? p.error}`).join(', ')}. This answer comes from ${host.host}, not from your code (${host.sign}), so the payment middleware never runs. Every directory that lists this address shows an endpoint that cannot be bought.`,
    steps: [...host.steps, 'If you stopped selling here on purpose, take the address out of the directories that list it, and out of your own /openapi.json and /.well-known/x402.'],
    code: [],
  };
}

// ------------------------------------------------------------------ recipes
// Each: { key, match(check), fix(check, ctx) -> fix | null }.

const RECIPES = [
  {
    key: 'no-402',
    match: (c) => c.id === 'returns-402' && c.status === 'fail',
    fix(_c, ctx) {
      const statuses = ctx.probes.map((p) => p.status);
      const tried = ctx.probes.map((p) => `${p.method} ${p.status ?? p.error}`).join(', ');
      const noAnswer = ctx.probes.filter((p) => p.status === null).map((p) => p.error || '');
      if (statuses.length && noAnswer.length === statuses.length && noAnswer.every((e) => /^more than \d+ redirects/.test(e))) {
        return {
          title: 'The address keeps redirecting',
          why: `${tried}: every request is sent on to another address more than three times, and x402 Doctor stops there. It is a loop, or a chain that is too long for a buyer to follow.`,
          steps: [
            `Look where the address goes: curl -sIL --max-redirs 9 '${ctx.url.replace(/'/g, '%27')}'`,
            'The usual loop is a proxy in front of the server (Cloudflare on "Flexible" TLS, for example) that calls it over http, while the server sends every http request to https. Let the proxy call the server over https.',
            'Two rules can also undo each other: www and no www, or with and without a slash at the end. Keep one.',
            'Answer the 402 on the listed address itself, so that a buyer needs no redirect at all.',
          ],
          code: onExpress(ctx) ? [express('Express behind a proxy: trust its https header before you redirect', `app.set("trust proxy", 1); // one proxy in front of the server\napp.use((req, res, next) => {\n  if (req.secure) return next();\n  // 308 keeps the method and the body; 301 and 302 turn a POST into a GET\n  res.redirect(308, \`https://\${req.hostname}\${req.originalUrl}\`);\n});`)] : [],
        };
      }
      if (statuses.every((s) => s === null)) {
        return { title: 'The endpoint cannot be reached', why: `Every request failed (${tried}). Nothing reaches your payment middleware.`, steps: ['Check that the URL is public and the service is running (a sleeping free instance can take up to a minute to wake).', 'Check DNS and the TLS certificate.'], code: [] };
      }
      if (statuses.some((s) => s >= 200 && s < 300)) {
        // a POST route priced as GET stays free: the method that answered 200, or both
        const method = methodOf(ctx, (s) => s >= 200 && s < 300);
        return {
          title: 'The route answers 200 without asking for payment',
          why: `A caller without payment got ${tried}. Either the payment middleware does not cover this method and path, it runs after your handler, or something (a free tier, a cache, an auth shortcut) answers first. Agents, x402scan and the CDP Bazaar only see a paid resource when the first answer is a 402.`,
          steps: [
            method ? `Make the route key exactly "${method} ${ctx.path}" (method and path; path parameters in the form your SDK version documents).`
              : `Give each method you sell a route key ("GET ${ctx.path}", "POST ${ctx.path}"), or both at once with the path alone (path parameters in the form your SDK version documents). A method without a key stays free.`,
            'Register the payment middleware before the route handler.',
            'If you offer free calls, make them opt-in (a header or query flag), so a caller without it gets the 402.',
          ],
          code: [
            ...(ctx.family === 'node' ? [node('Payment middleware before the route', `${routeConfig({ ...ctx, method })}\n\napp.${method.toLowerCase() || 'all'}(${j(ctx.path)}, handler); // after the middleware\n\n// A Vercel/Node function without an app: run the same middleware at the top of the\n// handler and only continue to your logic when it calls next().`)] : []),
            node('Free calls only when asked for', `// Everyone else gets the 402 challenge first. (req.headers works in Express and in Vercel/Node functions.)
const wantsFree = req.headers["x-free-tier"] === "1";
if (wantsFree && (await freeTierAllows(req))) return handler(req, res);
// ...otherwise fall through to the payment middleware`),
            raw('What a caller without payment must get', rawChallenge(ctx)),
          ],
        };
      }
      const host = hostFix(ctx);
      if (host) return host;
      const answered = statuses.filter((s) => s !== null);
      if (answered.includes(410) && answered.every((s) => [404, 405, 410].includes(s))) {
        return {
          title: 'The endpoint is retired (410 Gone)',
          why: `${tried}: 410 says that the endpoint is gone for good. That is the right answer for a route you retired on purpose. It is a problem only when you still want to sell it.`,
          steps: [
            'Retired on purpose: keep the 410, name the successor in the answer, and take the route out of /openapi.json, /.well-known/x402 and the directories that list it.',
            `Still for sale: put the route back, so that ${methodOf(ctx, (s) => s === 410) || ctx.method} ${ctx.path} without a payment answers 402.`,
            'Never answer 402 on a retired route: a buyer would pay for something that is gone.',
          ],
          code: onExpress(ctx) ? [express('A retired route that sends buyers on (Express)', `// before the payment middleware, so that nobody is asked to pay\napp.all(${j(ctx.path)}, (req, res) => {\n  res.set("Link", '</v2/your-new-route>; rel="successor-version"');\n  res.status(410).json({ error: "gone", message: "This endpoint is retired.", successor: "/v2/your-new-route" });\n});`)] : [raw('A retired route that sends buyers on', `HTTP/1.1 410 Gone\nLink: </v2/your-new-route>; rel="successor-version"\nContent-Type: application/json\n\n{"error":"gone","message":"This endpoint is retired.","successor":"/v2/your-new-route"}`)],
        };
      }
      if (statuses.includes(429) && !statuses.includes(401)) {
        const wait = ctx.probes.map((p) => p.headers?.['retry-after']).find((v) => /^(\d{1,8}|[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} [\d:]{8} GMT)$/.test(v || ''));
        return {
          title: 'A rate limit answers before the paywall',
          why: `${tried}: a caller that wants to buy is refused as too many before it sees the price${wait ? ` (retry-after: ${wait})` : ''}. Agents often share an address, and directories check many routes of one seller in a row, so a limit on unpaid requests hides you from both.`,
          steps: [
            'Answer the 402 first and count after it. An unpaid 402 does no work, so it can have a much higher limit than your handler.',
            'Agents share IP addresses, so count paid requests per payer where you can, and keep a limit per IP address wide.',
            'Keep a high limit per IP address in front of everything against floods, and send Retry-After with each 429.',
            'If the limit comes from your hosting or from Cloudflare, change its rule for this path there.',
          ],
          code: onExpress(ctx) ? [express('The 402 before the strict limit (Express)', `import { rateLimit } from "express-rate-limit";\n\napp.set("trust proxy", 1); // behind one proxy: count the caller's address, not the proxy's\n\n// a wide limit against floods, for every request; it sends Retry-After with each 429\napp.use(rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: "draft-7" }));\n\n// an unpaid request gets its 402 here and never reaches the strict limit below\n${routeConfig({ ...ctx, method: methodOf(ctx, (s) => s === 429) })}\n\napp.use(rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-7" }));`)] : [],
        };
      }
      // one method that is there (a login, a server error, checked input) says more than the other one that isn't
      const there = statuses.some((s) => [400, 401, 403, 422].includes(s) || s >= 500);
      if (statuses.includes(404) && !there) {
        return { title: 'Nothing answers at this path', why: `${tried}: the path or method is not routed here, so the payment middleware never runs.`, steps: ['Check the exact path (trailing slash, prefix such as /api) and the method.', 'If the path has a parameter, diagnose it with a real value (e.g. /signal/BTC-USDT, not /signal/{pair}).'], code: [] };
      }
      if (statuses.includes(405) && !there) {
        return { title: 'Wrong method', why: `${tried}. Call it with the method the route is registered for, and use that method in the route key.`, steps: [`If the route is POST, diagnose it with method=POST.`], code: [] };
      }
      if (statuses.some((s) => s === 401 || s === 403)) {
        return { title: 'Authentication runs before the paywall', why: `${tried}: an auth check rejects the request before x402 can ask for payment. x402 callers do not have your API key; the payment is the authorisation.`, steps: ['Exempt the paid route from the auth middleware. Moving the paywall in front of it is not enough: the agent pays, and is then refused for the missing key.'], code: onExpress(ctx) ? [express('No API key on a paid route (Express)', `${routeConfig({ ...ctx, method: methodOf(ctx, (s) => s === 401 || s === 403) })}\n// a paid route needs no key: the payment is checked above\nconst paidPaths = new Set([${j(ctx.path)}]);\napp.use((req, res, next) => (paidPaths.has(req.path) ? next() : requireApiKey(req, res, next)));`)] : [] };
      }
      if (statuses.some((s) => s >= 500)) {
        return { title: 'The server fails before the paywall', why: `${tried}: a server error happens before the payment middleware answers. Check the logs for this request; common causes are a missing setting at startup or a facilitator that cannot be reached.`, steps: ['Look at the server log for the request.', 'Check that the facilitator URL is reachable from the server.'], code: [] };
      }
      if (statuses.some((s) => s === 400 || s === 422)) {
        return { title: 'Input validation answers before the paywall', why: `${tried}: the probe sends no input, and your validation rejects it before x402 can answer. Indexers probe without input too.`, steps: ['Let a request without any input through to the payment middleware (so it gets the 402), and validate real input before the paywall only when it is present.'], code: [node('Validate only when input is present', `function validate(req, res, next) {
  if (req.query.url === undefined && !Object.keys(req.body || {}).length) return next(); // probe: let x402 answer
  // ...reject invalid input with 400 here, before anyone pays
  next();
}`)] };
      }
      return null;
    },
  },
  {
    // POST answered 400/422 to an empty body, and no example body reached the 402 (a warning, not a broken paywall).
    key: 'needs-input',
    match: (c) => c.id === 'returns-402' && c.status === 'warn' && c.needs_input,
    fix(_c, ctx) {
      const tried = ctx.probes.map((p) => `${p.method}${p.example ? ' with the example body' : ''} ${p.status ?? p.error}`).join(', ');
      const spec = { paths: { [ctx.path]: { post: { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['input'], properties: { input: { type: 'string' } } }, example: { input: 'a real example' } } } } } } } };
      return {
        title: 'Input validation answers before the 402',
        why: `${tried}: a request without valid input is rejected before x402 can answer. That keeps anyone from paying for a bad request, but agents, indexers and checkers that probe with an empty body never see the price.`,
        steps: [
          'Publish an example request body in /openapi.json (requestBody, content application/json, example). x402 Doctor sends it once, unpaid, to reach the 402, and agents read it too.',
          'Or let a request without any input through to the payment middleware, so it gets the 402, and reject invalid input before the paywall only when input is present.',
        ],
        code: [
          raw('openapi.json: an example body for this route', JSON.stringify(spec, null, 2), 'json'),
          node('Validate only when input is present', `function validate(req, res, next) {
  if (!Object.keys(req.body || {}).length) return next(); // no input: let x402 answer with the 402
  // ...reject invalid input with 400 here, before anyone pays
  next();
}`),
        ],
      };
    },
  },
  {
    // A POST route whose unpaid GET answers 404 or 410: directories that probe with GET list it as gone. The same
    // change as presign-guard's src/post-only.js (29 Oct 2026).
    key: 'get-probe',
    match: (c) => c.id === 'get-probe' && c.status === 'warn',
    fix(c, ctx) {
      const status = c.get_status ?? 404;
      return {
        title: 'Answer an unpaid GET with the same 402 as POST',
        why: `An unpaid GET on ${ctx.path} answers ${status}, while POST gets the 402. Directories that list x402 routes by probing each one with an unpaid GET (such as the Agent Exchange x402 census) mark this route as gone, although it sells fine.`,
        steps: [
          `Before the payment middleware, answer GET and HEAD on ${ctx.path} with the 402 an unpaid POST gets, plus the header Allow: POST.`,
          'Refuse a GET that carries a payment (PAYMENT-SIGNATURE, X-PAYMENT or Authorization: Payment) with 405 and Allow: POST: the paid answer needs the POST body, and a payment on a GET would buy nothing.',
          'Leave POST and your other routes as they are.',
        ],
        code: [
          express("GET and HEAD get the POST's 402", `// paywall: the paymentMiddleware(...) you already use for POST ${ctx.path}.
const paywall = paymentMiddleware(routes, resourceServer);
const POST_ONLY = new Set([${j(ctx.path)}]);

app.use((req, res, next) => {
  if ((req.method !== "GET" && req.method !== "HEAD") || !POST_ONLY.has(req.path)) return next();
  res.set("Allow", "POST");
  const refuse = () => res.status(405).json({ error: "method_not_allowed", message: \`\${req.path} takes POST with a JSON body\` });
  const paying = req.headers["payment-signature"] || req.headers["x-payment"] || /(^|,)\\s*Payment\\s/i.test(req.headers.authorization || "");
  if (paying) return refuse(); // never take a payment on a GET
  // The paywall sees the POST this GET stands for and answers its 402 (Node sends no body for HEAD).
  paywall(Object.create(req, { method: { value: "POST" } }), res, refuse);
});
app.use(paywall);`),
          raw('What an unpaid GET or HEAD should get', rawChallenge(ctx).replace('HTTP/1.1 402 Payment Required\n', 'HTTP/1.1 402 Payment Required\nAllow: POST\n')),
          raw('What a GET that carries a payment should get', `HTTP/1.1 405 Method Not Allowed
Allow: POST
Content-Type: application/json

{"error":"method_not_allowed","message":"${ctx.path} takes POST with a JSON body"}`),
        ],
      };
    },
  },
  {
    // MPP: a malformed or made-up Payment credential must get 402 with a fresh challenge: not 400, not a crash, and
    // never the resource (13 of 200 sellers in a sample of the Trust Index on 29 Oct 2026 answered 400).
    key: 'mpp-bad-credential',
    match: (c) => c.id === 'mpp-bad-credential' && (c.status === 'warn' || c.status === 'fail'),
    fix(c, ctx) {
      const served = /got HTTP 2\d\d/.test(c.message);
      const crash = /crashes/.test(c.message);
      return {
        title: served ? 'A made-up MPP credential gets the resource: verify before serving' : crash ? 'A malformed MPP credential crashes the endpoint' : 'Answer a rejected MPP credential with 402 and a fresh challenge',
        why: `${c.message} ${served ? 'Anyone can send "Authorization: Payment <anything>" and get the paid answer for free.' : 'An MPP client that sent a bad or expired credential retries only when it gets a 402 with a new WWW-Authenticate: Payment challenge; a 400 or 500 ends the purchase.'}`,
        steps: [
          'Read and verify the credential before your handler runs; serve the resource only after the payment is verified.',
          'When the credential can\'t be read, doesn\'t match a challenge you issued, has expired or doesn\'t verify: answer 402 with a fresh WWW-Authenticate: Payment challenge (and Cache-Control: no-store), never 400 or 500.',
          'Catch every error in that path, so a malformed header can\'t crash the request.',
        ],
        code: [
          express('Refuse with a fresh 402, never 400/500 or the resource', `// verifyCredential(auth, req): your MPP SDK's verify call; it throws or returns false when the credential is bad.
// challengeFor(req): the WWW-Authenticate: Payment value your unpaid 402 already sends for this route.
app.use(${j(ctx.path)}, async (req, res, next) => {
  const auth = req.headers.authorization || "";
  if (!/(^|,)\\s*Payment\\s/i.test(auth)) return next(); // no credential: your normal 402
  let ok = false;
  try { ok = Boolean(await verifyCredential(auth, req)); } catch { ok = false; }
  if (ok) return next(); // verified: serve (and settle after a 2xx answer)
  res.status(402).set("WWW-Authenticate", challengeFor(req)).set("Cache-Control", "no-store")
    .type("application/problem+json")
    .send(JSON.stringify({ type: "https://paymentauth.org/problems/verification-failed", title: "Payment failed", status: 402, detail: "The Payment credential was not accepted. Pay the fresh challenge." }));
});`),
          raw('What a rejected credential should get', `HTTP/1.1 402 Payment Required
WWW-Authenticate: Payment id="<new id>", realm="${new URL(ctx.url).host}", method="…", intent="charge", request="…", expires="…"
Cache-Control: no-store
Content-Type: application/problem+json

{"type":"https://paymentauth.org/problems/verification-failed","title":"Payment failed","status":402,"detail":"…"}`),
        ],
      };
    },
  },
  {
    key: 'mpp-realm',
    match: (c) => c.id === 'mpp-realm' && (c.status === 'warn' || c.status === 'fail'),
    fix(c, ctx) {
      const host = new URL(ctx.url).host;
      return {
        title: `Set the MPP realm to ${host}`,
        why: `${c.message} The realm tells the client which site asks for the payment; a client may refuse a challenge whose realm is another domain, or none.`,
        steps: [`Set the realm of your MPP challenges to "${host}" (or its base domain), in your MPP server's options or where you build the WWW-Authenticate header.`],
        code: [raw('The challenge header', `WWW-Authenticate: Payment id="…", realm="${host}", method="…", intent="charge", request="…", expires="…"`)],
      };
    },
  },
  {
    key: 'mpp-stripe',
    match: (c) => c.id === 'mpp-stripe' && c.status === 'fail',
    fix(c) {
      return {
        title: 'Complete the Stripe method details',
        why: `${c.message} An MPP client paying by card needs your Stripe profile id and the payment method types in the challenge's request.`,
        steps: ['Put methodDetails.networkId (your Stripe profile id, from the Stripe dashboard) and methodDetails.paymentMethodTypes (for example ["card"]) in the request of the stripe challenge.'],
        code: [raw('The request of the stripe challenge (base64url-encoded in request=…)', JSON.stringify({ amount: '100', currency: 'usd', methodDetails: { networkId: 'profile_…', paymentMethodTypes: ['card'] } }, null, 2), 'json')],
      };
    },
  },
  {
    // ERC-8004: the registration file must be one, its agent must exist, and the registry must point back here.
    key: 'agent-identity',
    match: (c) => c.id === 'agent-identity' && c.status === 'warn',
    fix(c, ctx) {
      const host = new URL(ctx.url).host;
      const fileUrl = `${ctx.origin}/.well-known/agent-registration.json`;
      const agentId = (c.message.match(/agent #(\d+)/i) || [])[1];
      const file = { type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1', name: 'Your service name', description: 'What it does, in one or two sentences.', image: `${ctx.origin}/icon.png`, services: [{ name: 'web', endpoint: `${ctx.origin}/` }], active: true, x402Support: true, registrations: [{ agentId: Number(agentId) || 0, agentRegistry: 'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' }], supportedTrust: [] };
      if (/isn't an ERC-8004 registration file|is not an ERC-8004 registration file/.test(c.message)) {
        return {
          title: 'Make /.well-known/agent-registration.json an ERC-8004 registration file',
          why: `${c.message} Agents and registries only read the file when it has the ERC-8004 type and a name.`,
          steps: [`Serve this JSON at ${fileUrl} (Content-Type application/json), with your own name, description and services.`, 'Register the agent in the ERC-8004 Identity Registry (Base: 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432) with this URL as its URI, then put the agent id in registrations.'],
          code: [raw('agent-registration.json', JSON.stringify(file, null, 2), 'json')],
        };
      }
      if (/doesn't exist there/.test(c.message)) {
        return {
          title: 'The agent id in the registration file is not registered',
          why: `${c.message} An agent checking you looks the id up in the registry and finds nothing.`,
          steps: ['Register the agent in the ERC-8004 Identity Registry with your registration file URL, then put the id it gets in registrations.', 'Or remove that entry from registrations.'],
          code: [shell('Register (Foundry cast; Base)', `cast send 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432 "register(string)" ${j(fileUrl)} --rpc-url https://mainnet.base.org --private-key $OWNER_KEY`)],
        };
      }
      if (/not to /.test(c.message)) {
        return {
          title: `Point agent #${agentId || '<id>'} back to ${host}`,
          why: `${c.message}`,
          steps: [`From the wallet that owns agent #${agentId || '<id>'}, set its URI to ${fileUrl}.`],
          code: [shell('Set the agent URI (Foundry cast; Base)', `cast send 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432 "setAgentURI(uint256,string)" ${agentId || '<agentId>'} ${j(fileUrl)} --rpc-url https://mainnet.base.org --private-key $OWNER_KEY`)],
        };
      }
      return null;
    },
  },
  {
    // ERC-8004 payee verification (draft ERC, ethereum/ERCs#2132): each payTo is the agent wallet, or covered by a
    // payee delegation the agent wallet signed.
    key: 'payee-identity',
    match: (c) => c.id === 'payee-identity' && (c.status === 'warn' || /no-agent-wallet|owner-only/.test(c.message)),
    fix(c, ctx) {
      const agentId = (c.message.match(/agent #(\d+)/i) || [])[1] || '<agentId>';
      const payTo = (c.hint?.match(/Make (0x[0-9a-fA-F]{40}) the agent wallet/) || [])[1] || null;
      const other = (c.payees || []).filter((p) => ['mismatch', 'invalid-delegation'].includes(p.outcome) && p.payTo !== payTo);
      const page = `https://x402-doctor.fizzl.eu/agent-wallet.html?agents=${agentId}${payTo ? `&wallet=${payTo}` : ''}&route=${encodeURIComponent(ctx.url)}`;
      const delegation = { network: other[0]?.network || '<CAIP-2 network>', payTo: other[0]?.payTo || '<payTo>', delegation: { message: { chainId: '8453', registry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432', agentId, agentWallet: '<agent wallet>', walletSetAt: '<block the agent wallet was set>', network: other[0]?.network || '<network>', payTo: other[0]?.payTo || '<payTo>', asset: other[0]?.asset || '<asset>', origin: ctx.origin, validAfter: '<unix s>', validUntil: '<unix s, at most 90 days later>', nonce: '<32 random bytes, 0x…>' }, signature: '0x…' } };
      return {
        title: `Bind every payTo to agent #${agentId}`,
        why: `${c.message} An agent that verifies payees pays only a payTo that is the agent wallet or that the agent wallet authorised.`,
        steps: [
          `Easiest: open ${page} in your wallet app's browser. Steps 1 to 3 make the payTo your agent wallet; step 4 has the agent wallet sign a delegation for each other payee.`,
          ...(payTo ? [`By hand, for ${payTo}: the payTo wallet signs the registry's EIP-712 AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline) (domain ERC8004IdentityRegistry v1, chain 8453, deadline at most 5 minutes ahead) and the agent's owner calls setAgentWallet with it.`] : []),
          ...(other.length ? [`For ${other.map((p) => p.network).join(', ')}: the agent wallet signs an EIP-712 PayeeDelegation (ERC-8478: domain "x402 Payee Delegation" version 2, chainId and verifyingContract of the identity registry; walletSetAt is the block the agent wallet was set, GET https://x402-doctor.fizzl.eu/api/v1/agent-wallet-set-at?agentId=${agentId}; valid at most 90 days) per payTo, network and asset; list each network and payTo under payees in your registration file's x402 service (a delegation binds only a listed payee), with the delegation there or in each option's extra.erc8004.delegation.`] : []),
          'Run the check again: payee-identity should pass.',
        ],
        code: [
          ...(payTo ? [shell('Set the agent wallet (Foundry cast; Base)', `cast send 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432 "setAgentWallet(uint256,address,uint256,bytes)" ${agentId} ${payTo} $DEADLINE $SIGNATURE_FROM_PAYTO --rpc-url https://mainnet.base.org --private-key $OWNER_KEY`)] : []),
          ...(other.length ? [raw('A payee in your registration file (services[] entry "x402", under payees)', JSON.stringify(delegation, null, 2), 'json')] : []),
          shell('Check the agent wallet', `cast call 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432 "getAgentWallet(uint256)(address)" ${agentId} --rpc-url https://mainnet.base.org`),
        ],
      };
    },
  },
  {
    key: 'payto-stable',
    match: (c) => c.id === 'payto-stable' && c.status === 'warn',
    fix(c) {
      return {
        title: 'Use one fixed payout address per network',
        why: `${c.message}`,
        steps: ['Read payTo from one fixed setting per network (an environment variable), not from a per-request generator.', 'If you must hand out a new address per request, keep accepting and settling payments to the earlier ones until they expire, and never answer a paid request with a fresh 402.'],
        code: [node('One payTo per network', `const PAY_TO = { "eip155:8453": process.env.PAY_TO, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": process.env.PAY_TO_SOLANA };
// in the route config: payTo: PAY_TO[network]  (never a fresh address per request)`)],
      };
    },
  },
  {
    // MPP: a challenge that can't be read or misses what a client needs (id, method/intent, a future expires, the
    // chain, a real recipient, the amount or currency). One complete example covers them.
    key: 'mpp-challenge',
    match: (c) => /^mpp-(challenge|id|method|expires|chain|recipient|amount|currency)$/.test(c.id) && (c.status === 'fail' || c.status === 'warn'),
    fix(c, ctx) {
      const host = new URL(ctx.url).host;
      const request = { amount: '10000', currency: NETWORKS['eip155:8453'].usdc, recipient: '0xYourPayoutAddress', methodDetails: { chainId: 8453 } };
      return {
        title: 'Send a complete MPP challenge',
        why: `${c.message} An MPP client builds its payment from the challenge: it needs a unique id to send back, method and intent, an expiry a few minutes ahead, and a request with the amount in the smallest unit, the token contract, your real payout address and the chain.`,
        steps: [
          'Give every challenge a unique id (for example an HMAC over the challenge) and check it when the credential comes back.',
          'Set expires to an ISO 8601 time a few minutes ahead, made fresh for every 402.',
          'Put the request in request= as base64url JSON: amount (digits, smallest unit), currency (the token contract), recipient (your payout address, never 0x000…) and methodDetails.chainId.',
        ],
        code: [
          raw('The challenge header', `WWW-Authenticate: Payment id="<unique, e.g. HMAC of the fields below>", realm="${host}", method="evm", intent="charge", request="<base64url of the JSON below>", expires="<now + 5 minutes, ISO 8601>"`),
          raw('The request (decoded)', JSON.stringify(request, null, 2), 'json'),
          node('Build it', `import crypto from "node:crypto";
const request = { amount: "10000", currency: ${j(NETWORKS['eip155:8453'].usdc)}, recipient: process.env.PAY_TO, methodDetails: { chainId: 8453 } };
const expires = new Date(Date.now() + 5 * 60 * 1000).toISOString();
const encoded = Buffer.from(JSON.stringify(request)).toString("base64url");
const id = crypto.createHmac("sha256", process.env.MPP_SECRET).update(\`\${encoded}|\${expires}\`).digest("base64url");
res.set("WWW-Authenticate", \`Payment id="\${id}", realm=${j(host)}, method="evm", intent="charge", request="\${encoded}", expires="\${expires}"\`);`),
        ],
      };
    },
  },
  {
    // Stellar options: the asset must be the token's C… contract and extra.areFeesSponsored true.
    key: 'stellar-option',
    match: (c) => /^accepts\[\d+\]-(asset|extra)$/.test(c.id) && c.status === 'fail' && /Soroban token contract|areFeesSponsored/.test(c.message),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const net = NETWORKS[a.network] || NETWORKS['stellar:pubnet'];
      const option = { scheme: 'exact', network: a.network || 'stellar:pubnet', amount: a.amount && /^\d+$/.test(String(a.amount)) ? String(a.amount) : '100000', asset: net.usdc, payTo: a.payTo || 'G…your account', maxTimeoutSeconds: 300, extra: { areFeesSponsored: true } };
      return {
        title: /areFeesSponsored/.test(c.message) ? 'Settle Stellar through a facilitator that sponsors the fees' : `Use the USDC contract on ${net.name} as asset`,
        why: `${c.message}`,
        steps: [
          `asset is the token's Stellar Asset Contract: USDC on ${net.name} is ${net.usdc} (not "USDC" or "USDC:<issuer>"). Amounts have 7 decimals ("100000" is $0.01).`,
          'Register @x402/stellar with a facilitator that sponsors Stellar fees; the x402 server then copies areFeesSponsored: true from its /supported into extra.',
        ],
        code: [
          raw('The Stellar option', JSON.stringify(option, null, 2), 'json'),
          node('Register Stellar', `import { ExactStellarScheme } from "@x402/stellar/exact/server";
const stellar = new HTTPFacilitatorClient({ url: process.env.STELLAR_FACILITATOR_URL }); // one that sponsors fees
resourceServer.register(${j(a.network || 'stellar:pubnet')}, new ExactStellarScheme());`),
        ],
      };
    },
  },
  {
    // Concordium options (no x402 scheme for Concordium yet): the asset is "CCD" or a protocol-level token id.
    key: 'concordium-option',
    match: (c) => /^accepts\[\d+\]-asset$/.test(c.id) && /Concordium protocol-level token/.test(c.message),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      return {
        title: 'Name what the payer sends on Concordium',
        why: c.message,
        steps: [
          'Set "asset" to "CCD" (6 decimals: 0.01 CCD is "10000"), or to the token id of the protocol-level token (PLT) you are paid in.',
          'The amount is in the asset\'s smallest unit (a PLT\'s own decimals, which clients read from the chain).',
        ],
        code: [fixedOption(a, { asset: 'CCD' })],
      };
    },
  },
  {
    // Concordium's sponsor account: x402's Concordium scheme names the facilitator that pays the fee in extra.feePayer.
    key: 'concordium-feepayer',
    match: (c) => /^accepts\[\d+\]-feepayer$/.test(c.id) && /Concordium|sponsor/.test(c.message),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      return {
        title: 'Name the facilitator that sponsors the fee',
        why: c.message,
        steps: [
          'Ask your Concordium facilitator\'s GET /supported and copy kinds[].extra.feePayer (its sponsor account).',
          'Put it in this option\'s extra.feePayer; it must not be your payTo.',
        ],
        code: [fixedOption(a, { extra: { ...(a.extra || {}), feePayer: '<facilitator sponsor account from /supported>' } })],
      };
    },
  },
  {
    // A Concordium option whose extra.buyerProof asks for a fact no facilitator checks (lib/concordium-proof.js).
    key: 'concordium-buyer-proof',
    match: (c) => /^accepts\[\d+\]-buyer-proof$/.test(c.id),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      return {
        title: 'Ask buyers only for facts a facilitator can check',
        why: c.message,
        steps: [
          'List only adult, eu-residence, eu-nationality, id-document-valid or outside-embargo in extra.buyerProof, or your own countries: { "residenceIn": ["AT", "CZ"] } (1 to 100 two-letter ISO codes: GB, not UK).',
          'Not every identity holds a country of residence. If another tie to your countries is enough for you, ask { "countryIn": ["AT", "CZ"], "by": ["countryOfResidence", "nationality"] } (idDocIssuer is possible too): one of them is proven. With nationality, buyers who live elsewhere get in as well.',
          'Ask one thing about where the buyer lives: residenceIn, eu-residence or outside-embargo. A wallet can\'t prove two of them in one proof. A list of countries says nothing about nationality: if nationals of Cuba, Iran and North Korea must stay out, ask outside-embargo instead.',
          'The code below puts your rules about countries together so that one wallet can prove them: read whether it still says what you meant. Next to such a list outside-embargo often can\'t be kept: then nationals of Cuba, Iran and North Korea, and with countryIn people who live there, are no longer all kept out. Two countryIn rules become one: where it offers a choice, a wallet can\'t prove both. Drop extra.buyerProof if you sell to anyone.',
        ],
        code: [fixedOption(a, { extra: { ...(a.extra || {}), buyerProof: repairedBuyerProof(a.extra?.buyerProof) } })],
      };
    },
  },
  {
    // A seller's zero-knowledge proof about the person behind its Concordium payTo (lib/concordium-proof.js) that
    // doesn't hold: tied to another site or payTo, not verifying, or not made with the payTo account's credential.
    key: 'concordium-proof',
    match: (c) => c.id === 'concordium-proof',
    fix(c) {
      return {
        title: 'Make the Concordium proof again for this site and payTo',
        why: c.message,
        steps: [
          'Open https://x402-doctor.fizzl.eu/concordium-proof.html in Chrome or Brave with the Concordium Wallet for Web.',
          'Enter this paid endpoint and the Concordium payTo your 402 offers, pick the facts to prove, and prove them with that payTo account (the wallet asks which account).',
          'Serve the file the page gives you, unchanged, at /.well-known/concordium-proof.json on this site. A proof is tied to one site and one payTo: make a new one when either changes.',
        ],
      };
    },
  },
  {
    // Cardano options: the asset is "lovelace" (ADA) or a native token as policyId.assetNameHex.
    key: 'cardano-option',
    match: (c) => /^accepts\[\d+\]-asset$/.test(c.id) && /Cardano|lovelace|policyId\.assetNameHex/.test(c.message) && c.status === 'fail',
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const ada = /^(ada|lovelace)$/i.test(String(a.asset || ''));
      const low = ada && /^\d+$/.test(String(a.amount)) && Number(a.amount) < 1000000;
      const usdm = /preprod/.test(String(a.network)) ? 'e675b46e4d2242c991a8932a99db3044e80515ae14b4c4ccf6b3f4c9.0014df10745553444d' : 'c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad.0014df105553444d';
      return {
        title: 'Name what the payer sends on Cardano',
        why: c.message,
        steps: [
          'For ADA set "asset" to "lovelace" (1 ADA is "1000000"; one output needs about 1 ADA at least' + (low ? `, so the amount goes from "${a.amount}" to "1000000"` : '') + ').',
          'For a token write it as policyId.assetNameHex in lowercase hex, e.g. USDM on Cardano mainnet (6 decimals: 0.01 USDM is "10000"). The policy id and asset name differ per network.',
        ],
        code: [fixedOption(a, { asset: ada ? 'lovelace' : usdm, ...(low ? { amount: '1000000' } : {}) })],
      };
    },
  },
  {
    // Cardano options: the amount under the min-ADA of one output, a transfer method or confirmation policy the
    // scheme doesn't define.
    key: 'cardano-settings',
    match: (c) => /^accepts\[\d+\]-(min-ada|confirmations)$/.test(c.id) || (/^accepts\[\d+\]-extra$/.test(c.id) && /Cardano scheme/.test(c.message)),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const extra = { ...(a.extra || {}) };
      if (!['default', 'masumi', 'script'].includes(extra.assetTransferMethod)) delete extra.assetTransferMethod;
      if (extra.confirmationPolicy !== undefined) delete extra.confirmationPolicy;
      const lowAda = /-min-ada$/.test(c.id);
      return {
        title: lowAda ? 'Charge at least the min-ADA, or price in a token' : 'Use the Cardano scheme\'s own settings',
        why: c.message,
        steps: lowAda
          ? ['Every Cardano output must hold about 1 ADA at least: charge "1000000" lovelace or more, or price in USDM (the buyer adds the min-ADA).']
          : ['Leave extra.assetTransferMethod out for a plain payment (or use "masumi" or "script").', 'extra.confirmationPolicy is optional: { "l1Confirmations": 1 } is the default; -1 is mempool acceptance, 0 a block, up to 20 blocks on top.'],
        code: [lowAda ? fixedOption(a, { amount: '1000000' }) : fixedOption(a, { replaceExtra: extra })],
      };
    },
  },
  {
    // TRON options: the asset is the token's base58 contract; USDT has no EIP-3009, so "exact" needs Permit2 (or the
    // TRON-only "exact_gasfree", where the buyer needs no TRX).
    key: 'tron-option',
    match: (c) => /^accepts\[\d+\]-(asset|extra)$/.test(c.id) && /TRON token contract|on TRON (has no|doesn't have)/.test(c.message),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const id = NETWORKS[a.network]?.family === 'tron' && NETWORKS[a.network].stablecoins ? a.network : 'tron:728126428';
      const net = NETWORKS[id];
      const [usdt] = Object.entries(net.stablecoins).find(([, t]) => t.symbol === 'USDT');
      const asset = /TRON token contract/.test(c.message);
      return {
        title: asset ? `Use the token contract on ${net.name} as asset` : 'Pay USDT on TRON with Permit2 or exact_gasfree',
        why: c.message,
        steps: [
          asset ? `asset is the token's base58 contract address: USDT on ${net.name} is ${usdt} (6 decimals, "10000" is $0.01).` : 'Tether\'s USDT on TRON has no transferWithAuthorization, so set extra.assetTransferMethod to "permit2" (the buyer approves Permit2 once).',
          'Or offer "exact_gasfree" next to it: the buyer signs, a GasFree relayer sends the USDT, and the buyer needs no TRX. Only TRON x402 clients (BofAI\'s SDK) pay TRON options.',
        ],
        code: [asset ? fixedOption(a, { asset: usdt }) : fixedOption(a, { extra: { assetTransferMethod: 'permit2' } })],
      };
    },
  },
  {
    // x402 on Incentiv (incentiv-eoa-tx, incentiv-userop): what its facilitator refuses (SPEC.md 2.1, 4.1).
    key: 'incentiv-option',
    match: (c) => /^accepts\[\d+\]-(asset|timeout|entrypoint)$/.test(c.id) && c.status === 'fail' && /Incentiv/.test(c.message),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const what = /-asset$/.test(c.id) ? 'asset' : /-timeout$/.test(c.id) ? 'timeout' : 'entrypoint';
      const patch = what === 'asset' ? { asset: '0x16e43840d8D79896A389a3De85aB0B0210C05685' }
        : what === 'timeout' ? { maxTimeoutSeconds: 120 }
        : { extra: { ...(a.extra || {}), entryPoint: '0x3eC61c5633BBD7Afa9144C6610930489736a72d4' } };
      return {
        title: what === 'asset' ? 'Price the Incentiv option in USDC' : what === 'timeout' ? 'Set maxTimeoutSeconds to 120' : "Name Incentiv's EntryPoint in extra",
        why: c.message,
        steps: [
          what === 'asset' ? 'The Incentiv facilitator settles USDC only: 0x16e43840d8D79896A389a3De85aB0B0210C05685, 6 decimals ("10000" is $0.01).'
            : what === 'timeout' ? 'The facilitator takes 1 to 300 seconds; 120 is recommended.'
            : 'incentiv-userop payments are user operations for Incentiv\'s EntryPoint (ERC-4337 v0.7): extra.entryPoint must name it.',
          'The seller quickstart on x402.incentiv.io shows a complete option for both schemes.',
        ],
        code: [fixedOption(a, patch)],
      };
    },
  },
  {
    key: 'algorand-id',
    match: (c) => /^accepts\[\d+\]-network-id$/.test(c.id) && c.status === 'warn',
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const caip2 = `algorand:${String(a.network || '').slice('algorand:'.length, 'algorand:'.length + 32)}`;
      return {
        title: 'Name Algorand by its CAIP-2 id',
        why: c.message,
        steps: [
          `Change the option's network from "${a.network}" to "${caip2}": the same chain, written as CAIP-2 (the first 32 characters of the genesis hash).`,
          'With @x402/avm, register the scheme under that id and upgrade to 2.29 or later. Your facilitator must list the id in its /supported (GoPlausible lists both).',
          "Then check that a buyer on @x402/avm 2.29 can pay, and that Coinbase's validator no longer names the network.",
        ],
        code: [
          raw('The Algorand option', JSON.stringify({ ...a, network: caip2 }, null, 2), 'json'),
          node('Register Algorand under the CAIP-2 id', `import { ExactAvmScheme } from "@x402/avm/exact/server";
resourceServer.register(${j(caip2)}, new ExactAvmScheme());`),
        ],
      };
    },
  },
  {
    key: 'protocol',
    match: (c) => c.id === 'protocol-version' && (c.status === 'fail' || c.status === 'warn'),
    fix(c, ctx) {
      // a 402 the hosting sends for an app it switched off: there is no challenge of the seller to repair
      const host = hostFix({ probes: ctx.probes.filter((p) => p.status === 402) });
      if (host) return host;
      return {
        title: /v1/.test(c.message) ? 'Move to x402 v2' : 'Send a valid x402 v2 challenge',
        why: `${c.message} v2 sends the PaymentRequired object base64-encoded in the PAYMENT-REQUIRED header, with CAIP-2 networks; the Bazaar, x402scan and current clients read that.`,
        steps: ['Use a v2 SDK (the @x402/* packages) or send the header yourself as below.'],
        code: [
          ...(ctx.family === 'node' ? [shell('Install the v2 SDK', 'npm install @x402/express @x402/core @x402/evm   # plus @x402/svm for Solana'), express('Route config', `import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";

const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: "https://facilitator.payai.network" }))
  .register("eip155:8453", new ExactEvmScheme());

${routeConfig(ctx)}`)] : []),
          raw('The v2 402 response', rawChallenge(ctx)),
        ],
      };
    },
  },
  {
    key: 'header-name',
    match: (c) => c.id === 'challenge-header' && c.status === 'warn',
    fix: (c) => ({ title: 'Use the PAYMENT-REQUIRED header', why: `${c.message} v2 clients look for exactly this header name.`, steps: ['Rename the header to PAYMENT-REQUIRED (value unchanged: base64 JSON).', 'Browsers: also expose it, see the CORS line below.'], code: [raw('Headers', 'PAYMENT-REQUIRED: <base64 JSON>\nAccess-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE')] }),
  },
  {
    key: 'body-mirror',
    match: (c) => c.id === 'envelope-body-mirror' && c.status === 'warn',
    fix(c, ctx) {
      return {
        title: /disagree/.test(c.message) ? 'Make the 402 body match the header' : 'Mirror the challenge into the 402 body',
        why: c.message,
        steps: ['Build the body from the same object as the header, so they can never differ.'],
        code: [...(ctx.family === 'node' ? [express('Middleware (Express; same idea for other frameworks)', MIRROR)] : []), raw('402 body', `{ "x402Version": 2, "accepts": ${JSON.stringify(ctx.accepts)} }`, 'json')],
      };
    },
  },
  {
    key: 'accepts',
    match: (c) => c.id === 'accepts-present' && c.status === 'fail',
    fix: (c, ctx) => ({ title: 'List at least one payment option', why: c.message, steps: ['Add an accepts[] entry per network you want to be paid on.'], code: [...(ctx.family === 'node' ? [node('Route config', routeConfig(ctx))] : []), raw('accepts[] entry', rawChallenge(ctx))] }),
  },
  {
    key: 'scheme',
    match: (c) => /^accepts\[\d+\]-scheme$/.test(c.id),
    fix: (c) => ({ title: 'Use the "exact" scheme', why: c.message, steps: ['Set "scheme": "exact" in this option; it is the scheme x402 clients implement.'], code: [raw('Option field', '"scheme": "exact"', 'json')] }),
  },
  {
    key: 'network',
    match: (c) => /^accepts\[\d+\]-network$/.test(c.id) && (c.status === 'warn' || c.status === 'fail'),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const caip = V1_NAMES[a.network];
      return {
        title: caip ? `Network "${a.network}" → "${caip}"` : 'Use a CAIP-2 network id',
        why: c.message,
        steps: [caip ? `Replace "${a.network}" with "${caip}".` : 'Use a CAIP-2 id: "eip155:8453" (Base), "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" (Solana), "eip155:137" (Polygon).'],
        code: [raw('Option field', `"network": ${j(caip || 'eip155:8453')}`, 'json')],
      };
    },
  },
  {
    key: 'payto',
    match: (c) => /^accepts\[\d+\]-payto$/.test(c.id) && c.status === 'fail',
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const solana = familyOf(V1_NAMES[a.network] || a.network) === 'solana';
      const value = typeof a.payTo === 'string' ? a.payTo : '';
      const hints = [];
      if (/^\s|\s$/.test(value)) hints.push('it has spaces around it');
      if (/^["']|["']$/.test(value.trim())) hints.push('it is wrapped in quotes');
      if (!solana && isSolanaAddress(value.trim())) hints.push('it is a Solana address on an EVM network');
      if (solana && isEvmAddress(value.trim())) hints.push('it is an EVM address on a Solana network');
      if (!solana && value && !value.startsWith('0x')) hints.push(`an EVM address is 0x + 40 hex characters (42 in total); this value has ${value.length}`);
      const burned = burnAddress(value.trim());
      if (burned) {
        return {
          title: 'Set payTo to your own wallet',
          why: `${c.message} Usually an example value or an unset PAY_TO that fell back to a default.`,
          steps: ['Put the address of the wallet you want to be paid in into your PAY_TO setting.', 'Refuse placeholder addresses at startup, so a missing setting stops the deploy instead of publishing a 402 nobody can pay.'],
          code: [node('Refuse a placeholder at startup', solana
            ? `const PAY_TO_SOLANA = process.env.PAY_TO_SOLANA?.trim();
if (!PAY_TO_SOLANA || /^1{32}$|^1nc1nerator1{32}$/.test(PAY_TO_SOLANA)) throw new Error("PAY_TO_SOLANA is not set to your wallet");`
            : `const PAY_TO = process.env.PAY_TO?.trim();
if (!/^0x[0-9a-fA-F]{40}$/.test(PAY_TO || "") || /^0x0{40}$|^0x0{36}dead$/i.test(PAY_TO)) {
  throw new Error("PAY_TO must be your own wallet address, not the zero or 0x…dEaD address");
}`)],
        };
      }
      return {
        title: 'Fix the payout address (payTo)',
        why: `${c.message}${hints.length ? ` Likely cause: ${hints.join('; ')}.` : ''} Nobody can pay until it is a valid ${solana ? 'Solana' : 'EVM'} address.`,
        steps: ['Put only the address in your PAY_TO setting: no quotes, no spaces, no ENS name.', 'Validate it at startup, so a typo stops the deploy instead of publishing an unpayable 402.'],
        code: [node('Validate at startup', solana
          ? `const PAY_TO_SOLANA = process.env.PAY_TO_SOLANA?.trim();
if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(PAY_TO_SOLANA || "")) throw new Error("PAY_TO_SOLANA must be a Solana address");`
          : `const PAY_TO = process.env.PAY_TO?.trim();
if (!/^0x[0-9a-fA-F]{40}$/.test(PAY_TO || "")) {
  throw new Error(\`PAY_TO must be 0x + 40 hex characters (got \${PAY_TO?.length ?? 0})\`);
}`)],
      };
    },
  },
  {
    key: 'asset',
    match: (c) => /^accepts\[\d+\]-asset$/.test(c.id) && c.status === 'warn',
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const net = NETWORKS[V1_NAMES[a.network] || a.network];
      if (net && !net.usdc && net.stablecoins) {
        // BNB Chain, TRON: no Circle USDC; suggest a listed dollar token, one with EIP-3009 first.
        const listed = Object.entries(net.stablecoins);
        const [address, pick] = listed.find(([, s]) => s.eip3009) || listed[0];
        return { title: `Use a dollar stablecoin on ${net.name}`, why: c.message, steps: [`Known on ${net.name}: ${[...new Set(listed.map(([, s]) => `${s.symbol} (${s.decimals} decimals)`))].join(', ')}.`], code: [raw('Option field', `"asset": ${j(address)}`, 'json')] };
      }
      return { title: net ? `Use USDC on ${net.name}` : 'Set the token address', why: c.message, steps: ['With an @x402 SDK, give a dollar price ("$0.01") and it fills in USDC for you.'], code: net ? [raw('Option field', `"asset": ${j(net.usdc)}`, 'json')] : [] };
    },
  },
  {
    key: 'amount',
    match: (c) => /^accepts\[\d+\]-amount$/.test(c.id) && (c.status === 'fail' || c.status === 'warn'),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const given = a.amount ?? a.maxAmountRequired;
      const token = dollarToken(V1_NAMES[a.network] || a.network, a.asset);
      if (token && token.decimals > 6 && given !== undefined) {
        // An 18-decimal token (BNB Chain): scale a dollar value, or a 6-decimal USDC amount, to its own decimals.
        const six = /^\d+$/.test(String(given)) ? String(given) : toAtomic(given);
        if (six && BigInt(six) > 0n) {
          const scaled = (BigInt(six) * 10n ** BigInt(token.decimals - 6)).toString();
          return { title: `Amount "${given}" → "${scaled}" (${usd(six)} of ${token.symbol})`, why: `${c.message} ${token.symbol} has ${token.decimals} decimals here, so $0.01 is "${10n ** BigInt(token.decimals - 2)}".`, steps: [`Set "amount": "${scaled}".`, ...(token.eip3009 === false ? [`${token.symbol} has no EIP-3009 transfer here, so the option also needs extra.assetTransferMethod "permit2" (the buyer then needs a one-time Permit2 approval for the token).`] : [])], code: [raw('Option field', `"amount": ${j(scaled)}`, 'json')] };
        }
      }
      const atomic = given !== undefined ? toAtomic(given) : null;
      return {
        title: atomic ? `Amount "${given}" → "${atomic}" (${usd(atomic)})` : 'Give the amount in atomic units',
        why: `${c.message} x402 amounts are integer strings in the token's smallest unit; USDC has 6 decimals, so $0.01 is "10000".`,
        steps: [ctx.family === 'node' ? `Easiest: let the SDK convert it by using price: "${atomic ? usd(atomic) : '$0.01'}" instead of an amount.` : `Set "amount": "${atomic || '10000'}".`],
        code: [
          ...(ctx.family === 'node' ? [node('Route config', `accepts: [{ scheme: "exact", price: ${j(atomic ? usd(atomic) : '$0.01')}, network: ${j(V1_NAMES[a.network] || a.network || 'eip155:8453')}, payTo: process.env.PAY_TO }]`)] : []),
          raw('Option field', `"amount": ${j(atomic || '10000')}`, 'json'),
        ],
      };
    },
  },
  {
    key: 'fee-payer',
    match: (c) => /^accepts\[\d+\]-extra$/.test(c.id) && (c.status === 'fail' || (c.status === 'warn' && /equals payTo/.test(c.message))) && /feePayer/.test(c.message),
    fix(c, ctx) {
      const equals = /equals payTo/.test(c.message);
      return {
        title: equals ? 'Your own facilitator pays the fees from your payout wallet' : 'Add the Solana fee payer (extra.feePayer)',
        why: equals
          ? `${c.message} With your own facilitator that works; to use a hosted facilitator instead, put its signer address (not yours) in extra.feePayer.`
          : `${c.message} On Solana the facilitator pays the network fee, so its signer address (not yours) goes in extra.feePayer.`,
        steps: [
          ctx.family === 'node' ? 'Register the Solana scheme on the resource server with a facilitator that supports Solana; the SDK then fills extra.feePayer from the facilitator\'s /supported response. Do not set it by hand.' : 'Read the fee payer from your facilitator\'s /supported response and put it in extra.feePayer.',
        ],
        code: [
          ...(ctx.family === 'node' ? [node('Solana on the resource server', `import { ExactSvmScheme } from "@x402/svm/exact/server";

const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: "https://facilitator.payai.network" }))
  .register("eip155:8453", new ExactEvmScheme())
  .register("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", new ExactSvmScheme());`)] : []),
          shell('Find the fee payer', 'curl -s https://facilitator.payai.network/supported | jq \'.kinds[] | select(.network|startswith("solana")) | .extra.feePayer\''),
          raw('Option field', '"extra": { "feePayer": "<the facilitator signer from /supported>" }', 'json'),
        ],
      };
    },
  },
  {
    key: 'eip712',
    match: (c) => /^accepts\[\d+\]-extra$/.test(c.id) && c.status === 'fail' && /EIP-712|extra\.name/.test(c.message),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      // The token's own domain where x402 Doctor knows it (Celo's USDC signs as "USDC", BNB Chain's USD1 by its full name).
      const network = V1_NAMES[a.network] || a.network;
      const domain = dollarToken(network, a.asset)?.domain || EIP712[network] || EIP712['eip155:8453'];
      return { title: 'Add the token\'s EIP-712 domain (extra.name, extra.version)', why: `${c.message} Wallets sign the payment against this domain; without it the signature cannot be built.`, steps: [ctx.family === 'node' ? 'With a dollar price and the ExactEvmScheme, the SDK fills this in for USDC.' : 'Add it to the option.'], code: [raw('Option field', `"extra": ${j(domain)}`, 'json')] };
    },
  },
  {
    key: 'resource-https',
    match: (c) => c.id === 'resource-url' && c.status === 'fail' && /https/.test(c.message),
    fix: (c, ctx) => ({
      title: 'resource.url must be https',
      why: `${c.message} Behind a proxy that ends TLS (Render, Heroku, Fly, Railway) the app sees plain http and builds an http:// URL; browser paywalls then retry the payment at the wrong URL.`,
      steps: [ctx.stack.id === 'express' || ctx.family === 'node' ? 'Tell Express to trust the proxy, so req.protocol is https.' : 'Build resource.url from the public https URL.'],
      code: [express('Express', 'app.set("trust proxy", 1); // before the payment middleware'), raw('Challenge field', `"resource": { "url": ${j(ctx.url.replace(/^http:/, 'https:'))} }`, 'json')],
    }),
  },
  {
    key: 'resource-url',
    match: (c) => c.id === 'resource-url' && (c.status === 'warn' || (c.status === 'fail' && !/https/.test(c.message))),
    fix: (c, ctx) => ({ title: 'Set resource.url to the public URL', why: c.message, steps: ['resource.url should be the exact URL callers use (scheme, host, path).'], code: [raw('Challenge field', `"resource": { "url": ${j(ctx.url)} }`, 'json')] }),
  },
  {
    key: 'resource-metadata',
    match: (c) => c.id === 'resource-metadata' && c.status === 'warn',
    fix: (c, ctx) => ({ title: 'Describe the resource', why: `${c.message} Agents and the Bazaar show these to decide whether to pay.`, steps: ['Add description and mimeType to the route config.'], code: [...(ctx.family === 'node' ? [node('Route config', routeConfig(ctx))] : []), raw('Challenge field', `"resource": { "url": ${j(ctx.url)}, "description": "What the caller gets", "mimeType": "application/json" }`, 'json')] }),
  },
  {
    key: 'description-length',
    match: (c) => /description-length$/.test(c.id) && c.status === 'warn',
    fix: (c) => ({
      title: 'Shorten the description to 500 characters',
      why: c.message,
      steps: ['Keep the description to one or two sentences about what the caller gets (500 characters at most).', 'Move longer explanations to your OpenAPI description or docs; agents can read those before paying.'],
      code: [],
    }),
  },
  {
    key: 'merchant',
    match: (c) => c.id === 'merchant' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Fix the x402-merchant extension',
      why: `${c.message} GoPlausible's x402 catalog shows the seller from this extension (name, website, logo, categories), one merchant per pay-to address.`,
      steps: ['Add the x402-merchant extension next to the Bazaar extension on every paid route (the same on every route that pays the same address).', 'Use https URLs for website and logo; a square logo of 512 px works best.', 'Then make one payment through GoPlausible\'s facilitator.'],
      code: [raw('In the 402 (any stack): extensions', JSON.stringify({ 'x402-merchant': { info: { name: 'Your service', website: ctx.origin, logo: `${ctx.origin}/logo-512.png`, categories: ['data'] } } }, null, 2), 'json'), ...(ctx.family === 'node' ? [node('x402-merchant extension', `const merchant = {
  "x402-merchant": {
    info: {
      name: "Your service",
      website: "https://example.com",
      logo: "https://example.com/logo-512.png",
      categories: ["data", "ai-agents"],
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        website: { type: "string" },
        logo: { type: "string" },
        categories: { type: "array", items: { type: "string" } },
      },
    },
  },
};

// in the route config, next to the Bazaar extension:
extensions: { ...discovery, ...merchant },`)] : [])],
    }),
  },
  {
    key: 'head-unpaid',
    match: (c) => c.id === 'head-unpaid' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Make HEAD pay too (or refuse it)',
      why: `${c.message} Anyone can make your server do the work of a paid call for free, as often as they like.`,
      steps: ['Update @x402/core and your framework adapter (@x402/express, @x402/hono, @x402/next) to the release that includes x402-foundation/x402#3796.', 'Until then, key the paid route without a method, so the middleware asks every method for payment, or refuse HEAD before the payment middleware.', 'Check again: HEAD on the paid URL must answer 402 or 405.'],
      code: ctx.family === 'node' ? [node('refuse HEAD on paid routes (Express, before paymentMiddleware)', `app.use((req, res, next) => (req.method === "HEAD" ? res.sendStatus(405) : next()));`)] : [],
    }),
  },
  {
    key: 'payment-identifier',
    match: (c) => c.id === 'payment-identifier' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: /required/.test(c.message) && /: true/.test(c.message) ? 'Make the payment id optional' : 'Fix the payment-identifier declaration',
      why: `${c.message} With x402's payment-identifier a buyer sends an id with the payment and keeps it when it retries after a lost answer, so you can give the answer again instead of charging twice.`,
      steps: [
        'Declare it with declarePaymentIdentifierExtension() (required: false) on every paid route, next to the Bazaar extension; most clients add no id, and they must still be able to pay.',
        'Before the payment middleware, look up the id from the payment: when you already answered it for this payer and the same request (method, address with its query, body), send that answer again and skip settling. The payment terms (scheme, network, asset, amount, payTo) belong to that request too.',
        'The same id with another request gets a 409: not the stored answer, and not a second charge (payment_identifier.md, "Request Binding"). Take the id before you start the work, so two requests at once can\'t both charge, and keep it when settling failed: the money may have moved.',
        'Keep the answers for about a day (Redis or your database); an id is 16 to 128 characters, chosen by the buyer.',
      ],
      code: ctx.family === 'node' ? [node('payment-identifier (Express)', 'import { PAYMENT_IDENTIFIER, declarePaymentIdentifierExtension, extractPaymentIdentifier } from "@x402/extensions/payment-identifier";\n\n// 1. In the route config, next to the Bazaar extension:\nextensions: { ...discovery, [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension() },\n\n// 2. After the body parser, before paymentMiddleware: a retry with an id you already answered gets that answer and is\n//    not settled again; the same id with another request is refused.\nimport { createHash } from "node:crypto";\nconst answers = new Map(); // in production Redis or your database, kept for a day\n// EVM "exact": the payer. Concordium with a transfer already sent: its hash, since that money has moved. Empty elsewhere.\nconst payerOf = (p) => (p?.payload?.submittedTransaction?.hash ?? p?.payload?.authorization?.from ?? "").toLowerCase();\napp.use((req, res, next) => {\n  let payment = null;\n  try { payment = JSON.parse(Buffer.from(req.get("payment-signature") ?? "", "base64").toString("utf8")); } catch {}\n  const id = payment && extractPaymentIdentifier(payment);\n  if (!id) return next();\n  const key = `${id} ${payerOf(payment)}`;\n  const { scheme, network, asset, amount, payTo } = payment.accepted ?? {};\n  const request = createHash("sha256").update(JSON.stringify([req.method, req.originalUrl, req.body ?? null, scheme, network, asset, amount, payTo].map((v) => (typeof v === "string" && /^0x[0-9a-f]{40}$/i.test(v) ? v.toLowerCase() : v)))).digest("hex");\n  const stored = answers.get(key);\n  if (stored && stored.request !== request) return res.status(409).json({ error: "This payment id was already used for another request, or on other payment terms. If you lost an answer, repeat the first request exactly, with the payment you sent then. Use a new id only for a new purchase." });\n  if (stored?.status) return res.status(stored.status).type(stored.type).send(stored.body);\n  if (stored?.runs > Date.now()) return res.status(409).set("Retry-After", "5").json({ error: "This request is still running. Send it again in a few seconds." });\n  answers.set(key, { request, runs: Date.now() + 15 * 60_000 }); // taken from now on, so two at once never both charge\n  let body, worked = false;\n  const send = res.send.bind(res);\n  res.send = (b) => { body = b; worked ||= res.statusCode < 400; return send(b); };\n  // The paywall calls this end once the payment settled (PAYMENT-RESPONSE is then on the answer), also when the buyer hung up.\n  const end = res.end;\n  res.end = (...args) => {\n    const paid = res.getHeader("payment-response"); // also on a settlement that failed\n    if (paid && res.statusCode < 400 && body !== undefined) answers.set(key, { request, status: res.statusCode, type: res.getHeader("content-type") ?? "application/json", body });\n    else if (paid || (worked && res.statusCode >= 400)) answers.set(key, { request }); // the money may have moved: only this request may try again\n    else answers.delete(key);\n    return end.apply(res, args);\n  };\n  next();\n});\napp.use(paymentMiddleware(routes, resourceServer));')] : [],
    }),
  },
  {
    key: 'refusal-extension',
    match: (c) => c.id === 'refusal-extension' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Fix the refusal url',
      why: `${c.message} With the refusal extension (a draft proposal, x402-foundation/x402#4087) a buyer that decides not to pay tells you why: a reason code and which offer it refused.`,
      steps: [
        'Put the url under extensions.refusal.info.url on every paid route, over https, on the same host as the route (on shared hosting such as onrender.com, the exact host).',
        'Serve it: take a POSTed JSON report and answer 204; never wait on it or change prices from unsigned reports.',
        'Check again: the url must answer (a GET that lists the reason codes helps).',
      ],
      code: [raw('In the 402 (any stack): extensions', JSON.stringify({ refusal: { info: { url: `${ctx.origin}/.well-known/x402-refusal`, version: '0.4-draft' } } }, null, 2), 'json'), ...(ctx.family === 'node' ? [node('refusal url (Express)', 'const refusal = { refusal: { info: { url: "https://api.example.com/.well-known/x402-refusal", version: "0.4-draft" } } };\n// In each paid route config: extensions: { ...discovery, ...refusal }\napp.post("/.well-known/x402-refusal", express.json({ limit: "4kb" }), (req, res) => {\n  console.log("refusal", req.body?.reason, req.body?.resource); // a hint, not proof: anyone can post\n  res.status(204).end();\n});')] : [])],
    }),
  },
  {
    key: 'signed-offers',
    match: (c) => c.id === 'signed-offers' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Fix your signed offers',
      why: `${c.message} A signed offer (x402 Offer and Receipt extension) is the buyer's evidence of your terms; one that does not verify, or names other terms than the accepts entry it signs, is worse than none.`,
      steps: [
        'Sign each accepts entry exactly as you send it (scheme, network, asset, payTo, amount) and point acceptIndex at it.',
        'Sign with payTo\'s key, or publish the signing key in https://<your host>/.well-known/did.json (did:web) so buyers can tie it to your site.',
        'Re-sign when a price or payTo changes; keep validUntil a few minutes ahead.',
      ],
      code: ctx.family === 'node' ? [node('signed offers (Express)', 'import { createOfferReceiptExtension, createEIP712OfferReceiptIssuer, declareOfferReceiptExtension } from "@x402/extensions/offer-receipt";\n\nconst issuer = createEIP712OfferReceiptIssuer(`did:pkh:eip155:1:${signer.address}`, (args) => signer.signTypedData(args));\nresourceServer.registerExtension(createOfferReceiptExtension(issuer));\n// In each paid route config:\nextensions: { ...discovery, ...declareOfferReceiptExtension() },')] : [],
    }),
  },
  {
    key: 'builder-code',
    match: (c) => c.id === 'builder-code' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Fix the Base Builder Code declaration',
      why: `${c.message} Base attributes an x402 payment to your app only when the facilitator finds your app code in the payment, which the buyer's client copies from extensions["builder-code"].info in your 402.`,
      steps: ['Mint your code at base.dev (Settings → Project Settings → Builder Code).', 'Declare it with declareBuilderCodeExtension on every paid route, next to the Bazaar extension; it validates the code and adds the schema.', 'Serve an x402 v2 challenge and settle on Base (the CDP facilitator writes the code into the settlement).'],
      code: ctx.family === 'node' ? [node('builder-code extension', `import { BUILDER_CODE, declareBuilderCodeExtension } from "@x402/extensions/builder-code";

// in the route config, next to the Bazaar extension:
extensions: { ...discovery, [BUILDER_CODE]: declareBuilderCodeExtension("bc_yourcode") },`)] : [],
    }),
  },
  {
    key: 'bazaar',
    match: (c) => (c.id === 'bazaar' && (c.status === 'warn' || c.status === 'fail')) || ((c.id === 'bazaar-replay' || c.id === 'bazaar-route') && c.status === 'warn'),
    fix(c, ctx) {
      const query = Object.fromEntries(new URL(ctx.url).searchParams);
      const isGet = ctx.method === 'GET';
      const example = isGet ? (Object.keys(query).length ? query : { example: 'value' }) : { example: 'value' };
      const props = Object.keys(example).map((k) => `      ${k}: { type: "string", description: "…" },`).join('\n');
      return {
        title: c.id === 'bazaar-replay' ? 'Make the Bazaar example a request that works' : c.id === 'bazaar-route' ? 'Fix the Bazaar route template' : c.status === 'fail' ? 'Fix the Bazaar declaration' : 'Declare the route for the x402 Bazaar',
        why: `${c.message} The CDP Bazaar and x402scan index a route from this declaration after its first settled payment; agents read the example and schemas to call it correctly.`,
        steps: ['Declare input (a real, valid example), inputSchema and output (schema + example) with declareDiscoveryExtension.', 'Pass it as extensions in the route config.', 'Make one real payment through the CDP facilitator; the route then appears in the Bazaar.'],
        code: [
          ...(ctx.family === 'node' ? [node('Discovery declaration', `import { declareDiscoveryExtension } from "@x402/extensions/bazaar";

const discovery = declareDiscoveryExtension({
  method: ${j(ctx.method)},${isGet ? '' : '\n  bodyType: "json",'}
  input: ${j(example)},
  inputSchema: {
    properties: {
${props}
    },
    required: ${j(Object.keys(example))},
  },
  output: {
    schema: { type: "object", properties: { /* your response fields */ } },
    example: { /* a real response */ },
  },
});

${routeConfig(ctx, { extensions: true })}`)] : []),
        ],
      };
    },
  },
  {
    key: 'bazaar-output',
    match: (c) => c.id === 'bazaar-output' && c.status === 'warn',
    fix: (c) => ({ title: 'Make the output example match its schema', why: c.message, steps: ['Copy a real response into output.example, and make sure every enum value and type in output.schema allows it.'], code: [] }),
  },
  {
    key: 'well-known',
    match: (c) => c.id === 'well-known' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: /too large/.test(c.message) ? 'Make /.well-known/x402 smaller' : 'List your paid routes under your public domain in /.well-known/x402',
      why: c.message,
      steps: [...(/too large/.test(c.message) ? ['List only the URLs, and leave prices, schemas and examples to the 402 of each route or to /openapi.json.'] : []), 'Build the URLs from a fixed public origin, not from the Host header of the request.', 'Serve the same list on every host the service answers on (an old platform address too).'],
      code: [express('Serve it (Express)', `const PUBLIC_URL = process.env.PUBLIC_URL || ${j(ctx.origin)};
app.get("/.well-known/x402", (_req, res) => res.json({ version: 1, resources: [\`\${PUBLIC_URL}${ctx.path}\`] }));`)],
    }),
  },
  {
    key: 'bazaar-listing',
    match: (c) => c.id === 'bazaar-listing' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Get this URL listed in the CDP Bazaar',
      why: c.message,
      steps: [`Make one real payment to ${ctx.url} through the CDP facilitator; the Bazaar then lists the route under this origin.`, 'Point your own clients, scripts, docs and directory listings at this URL, so later payments use it too.', 'Keep the old host answering until the new listing appears; the old entry stays but stops being refreshed.'],
      code: [],
    }),
  },
  {
    key: 'cdp-validate',
    match: (c) => c.id === 'cdp-validate' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: "Fix what Coinbase's validator rejects",
      why: c.message,
      steps: [
        'Fix each failure CDP names. Once one check fails CDP skips the ones after it, so new ones can show up after a fix.',
        `Run Coinbase's check again until it answers "valid": true and "simulation": { "outcome": "accepted" }: curl -X POST https://api.cdp.coinbase.com/platform/v2/x402/validate -H 'content-type: application/json' -d '${JSON.stringify({ resource: ctx.url, method: ctx.method === 'POST' ? 'POST' : 'GET' })}'`,
        'Then one real payment through the CDP facilitator lists the route in the CDP Bazaar.',
      ],
      code: [],
    }),
  },
  {
    key: 'solana-account',
    match: (c) => c.id === 'solana-payout-account' && (c.status === 'fail' || c.status === 'warn'),
    fix(c, ctx) {
      const a = ctx.accepts[c.option] || ctx.accepts.find((x) => familyOf(x.network) === 'solana') || {};
      return {
        title: 'Create the USDC account of your Solana payout wallet',
        why: c.status === 'fail' ? `${c.message} x402 clients do not create it, so every Solana settlement fails until it exists.` : c.message,
        steps: ['Send any small amount of USDC (e.g. 0.01) to the payout wallet once, from any wallet or exchange. Or create the account yourself:'],
        code: [shell('Create the token account (Solana CLI)', `spl-token create-account ${a.asset || NETWORKS['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'].usdc} --owner ${a.payTo || '<payTo>'} --fee-payer <your keypair.json>`)],
      };
    },
  },
  {
    key: 'solana-splits',
    match: (c) => c.id === 'solana-splits' && (c.status === 'fail' || c.status === 'warn'),
    fix(c) {
      if (c.status === 'fail') {
        return {
          title: 'Fix the payment splits of your Solana option',
          why: c.message,
          steps: [
            'extra.splits takes at most 8 entries, each { payTo, amount } with a valid Solana address that differs from payTo and from the other splits, and amount a positive whole number in the token\'s smallest unit (a string).',
            'Together the splits must stay below amount: payTo receives what is left. An optional memo is at most 566 bytes.',
            'Only use splits with a facilitator that advertises maxSplits in /supported, and buyers on @x402/svm 2.33.0 or later (spec: x402 scheme_exact_svm, section 5).',
          ],
        };
      }
      return {
        title: 'Tell buyers who the split recipients are',
        why: c.message,
        steps: [
          'Buyers that check the payout address (payTo) alone see only part of where the money goes. Say on your site or in the resource description who each split recipient is and why it is paid.',
          'If the splits are fees or royalties, keep them small next to the seller\'s remainder, or list the recipients in your Agent Card so a payee check can cover them.',
        ],
      };
    },
  },
  {
    key: 'solana-wallets',
    match: (c) => c.id === 'solana-wallets' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Let Phantom users pay on Solana',
      why: c.message,
      steps: [
        'Settle Solana through a facilitator that accepts the Lighthouse instructions Phantom adds, and keep PayAI as the fallback. Three that do:',
        `x402 Doctor's own facilitator (${FIZZL_FACILITATOR}): no account or API key; ${FIZZL_FREE_SETTLES} free settles a day per payTo, then $0.001 a settle from a prepaid credit key; it also screens payer and payTo against the OFAC list.`,
        'Coinbase CDP (needs a CDP API key), or a self-hosted facilitator with the x402 reference code in smart-wallet mode.',
      ],
      code: ctx.family === 'node' ? [
        node("x402 Doctor's facilitator first, PayAI as fallback", `const facilitators = [
  new HTTPFacilitatorClient({ url: "${FIZZL_FACILITATOR}" }),
  new HTTPFacilitatorClient({ url: "https://facilitator.payai.network" }),
];
const resourceServer = new x402ResourceServer(facilitators); // the first that supports a network handles it`),
        node('Or CDP first', `import { createFacilitatorConfig } from "@coinbase/x402";

const facilitators = [
  new HTTPFacilitatorClient(createFacilitatorConfig(process.env.CDP_API_KEY_ID, process.env.CDP_API_KEY_SECRET)),
  new HTTPFacilitatorClient({ url: "https://facilitator.payai.network" }),
];`),
      ] : [],
    }),
  },
  {
    key: 'paywall-testnet',
    match: (c) => c.id === 'paywall' && c.status === 'fail',
    fix: (c) => ({ title: 'Put the browser paywall in mainnet mode', why: `${c.message} People would be asked to pay with test money on a mainnet price.`, steps: ['@x402/paywall defaults to testnet; pass testnet: false.'], code: [node('Paywall config', `const paywall = createPaywall()
  .withNetwork(evmPaywall)
  .withNetwork(svmPaywall)
  .withConfig({ appName: "Your service", testnet: false })
  .build();`)] }),
  },
  {
    key: 'openapi',
    match: (c) => c.id === 'openapi-present' && c.status === 'warn',
    fix(c, ctx) {
      const spec = {
        openapi: '3.1.0',
        info: { title: ctx.challenge?.resource?.description ? ctx.challenge.resource.description.slice(0, 60) : 'Your service', version: '1.0.0', 'x-guidance': 'When to call which route, with an example request.' },
        servers: [{ url: ctx.origin }],
        paths: {
          [ctx.path]: {
            [ctx.method.toLowerCase()]: {
              summary: ctx.challenge?.resource?.description || 'What the caller gets',
              'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: ctx.accepts[0]?.amount && /^\d+$/.test(ctx.accepts[0].amount) ? (Number(ctx.accepts[0].amount) / 1e6).toString() : '0.01' }, protocols: [{ x402: {} }], networks: ctx.accepts.length ? [...new Set(ctx.accepts.map((a) => V1_NAMES[a.network] || a.network))] : ['eip155:8453'], asset: 'USDC' },
              responses: { 200: { description: 'OK' }, 402: { description: 'Payment Required' } },
            },
          },
        },
      };
      return {
        title: 'Publish /openapi.json',
        why: `${c.message}`,
        steps: ['Serve this spec at /openapi.json on the same origin (fill in parameters and response schemas).'],
        code: [raw('openapi.json', JSON.stringify(spec, null, 2), 'json'), express('Serve it (Express)', 'app.get("/openapi.json", (_req, res) => res.json(require("./openapi.json")));')],
      };
    },
  },
  {
    key: 'openapi-fields',
    match: (c) => (c.id === 'openapi-guidance' || c.id === 'openapi-title') && c.status === 'warn',
    fix: (c) => ({ title: c.id === 'openapi-title' ? 'Add info.title to openapi.json' : 'Add info.x-guidance to openapi.json', why: `${c.message}`, steps: ['Agents read x-guidance to decide whether your service fits their task; one or two sentences with an example call.'], code: [raw('openapi.json', '"info": {\n  "title": "Your service",\n  "x-guidance": "Call GET /path?x=… when you need …; returns {…}."\n}', 'json')] }),
  },
  {
    key: 'openapi-ownership',
    match: (c) => c.id === 'openapi-ownership' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Sign your origin with the payout wallet for x402scan',
      why: `${c.message}`,
      steps: [
        `Sign the exact text "${ctx.origin}" (no trailing slash, no path) with personal_sign from the wallet your 402 pays to.`,
        'Put the signature in openapi.json under x-agentcash-provenance.ownershipProofs, deploy, and add the origin on x402scan again.',
      ],
      code: [
        raw('Sign with Foundry (or personal_sign from a browser wallet)', `cast wallet sign --interactive "${ctx.origin}"`, 'bash'),
        raw('openapi.json', '"x-agentcash-provenance": {\n  "ownershipProofs": ["0x…the signature…"]\n}', 'json'),
      ],
    }),
  },
  {
    key: 'bazaar-last-payment',
    match: (c) => c.id === 'bazaar-last-payment' && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Keep the route listed in the CDP Bazaar with one settled payment',
      why: `${c.message}`,
      steps: [
        'Pay one call of this route through the CDP facilitator before day 30, from any wallet (paying from a wallet of your own sends the money back to your payout address).',
        'The Bazaar counts the payment within about six hours; a route it dropped is indexed again by the next settled payment.',
      ],
      code: [
        raw('One paid call with the x402 fetch client', `import { wrapFetchWithPayment, x402Client } from "@x402/fetch";\nimport { ExactEvmScheme } from "@x402/evm/exact/client";\nimport { privateKeyToAccount } from "viem/accounts";\n\nconst client = new x402Client().register("eip155:8453", new ExactEvmScheme(privateKeyToAccount(process.env.PAYER_KEY)));\nconst res = await wrapFetchWithPayment(fetch, client)(${j(ctx.url)});\nconsole.log(res.status, res.headers.get("payment-response"));`, 'js'),
      ],
    }),
  },
  // ---- Recipes for the remaining option checks (31 Oct 2026): every failed or warning check that a seller can fix
  // gets one. Each gives the option as it should be, from the endpoint's own 402, plus the check's hint as a step.
  {
    key: 'gateway-option',
    match: (c) => /^accepts\[\d+\]-extra$/.test(c.id) && (c.status === 'fail' || c.status === 'warn') && /Circle Gateway|Gateway Wallet/.test(c.message),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const wallet = NETWORKS[a.network]?.testnet ? GATEWAY.testnetWallet : GATEWAY.wallet;
      return {
        title: "Sign Circle Gateway options for Circle's Gateway Wallet",
        why: c.message,
        steps: [`Circle's Gateway client signs for "${GATEWAY.domain}" version "${GATEWAY.version}" with the Gateway Wallet ${wallet} as verifyingContract; any other value and it skips or Gateway refuses the option.`, 'Keep a standard "exact" option first in accepts[], so other x402 clients can pay too.'],
        code: [fixedOption(a, { extra: { version: GATEWAY.version, verifyingContract: wallet } })],
      };
    },
  },
  {
    key: 'testnet-only',
    match: (c) => c.id === 'testnet-only' && c.status === 'warn',
    fix(c, ctx) {
      // A testnet option's mainnet twin: same family, so the seller's payTo works there too (EVM and Solana addresses do).
      const evm = (ctx.accepts || []).find((a) => /^eip155:/.test(String(a?.network)));
      const sol = (ctx.accepts || []).find((a) => /^solana:/.test(String(a?.network)));
      const option = evm
        ? { ...evm, network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }
        : sol
          ? { ...sol, network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', asset: 'EPjFWJd5Wh8kBUHoZLqcmp2bw6wkdMBJyBzSDtsyDvzk' }
          : null;
      return {
        title: 'Add a mainnet option',
        why: c.message,
        steps: [
          'Agents that pay with real money look for a mainnet option and find none, so they skip this endpoint. Add one next to the test option, for example USDC on Base or Solana, and point your facilitator at mainnet.',
          'If the endpoint is still a test, keep it out of public listings (the Bazaar, directories) until it takes real payments.',
        ],
        code: option ? [raw('accepts[] entry for mainnet USDC (check the payTo: it must be your mainnet address)', JSON.stringify(option, null, 2), 'json')] : [],
      };
    },
  },
  {
    key: 'accepts-count',
    match: (c) => c.id === 'accepts-count' && c.status === 'warn',
    fix(c) {
      return {
        title: 'List fewer payment options',
        why: c.message,
        steps: ['Keep one option per network and token you accept. A client reads the whole list before it can pay, and checkers stop somewhere: a buyer may skip an endpoint whose options nobody could check.'],
        code: [],
      };
    },
  },
  {
    key: 'accepts-order',
    match: (c) => c.id === 'accepts-order' && c.status === 'warn',
    fix(c, ctx) {
      const standard = ctx.accepts.filter((a) => !isGatewayOption(a));
      const gateway = ctx.accepts.filter((a) => isGatewayOption(a));
      return {
        title: 'Put the standard "exact" option first',
        why: c.message,
        steps: ['x402 clients take the first option they can pay. List the standard "exact" options first and the Circle Gateway options after them; Gateway clients still find theirs.'],
        code: standard.length && gateway.length ? [raw('accepts[], reordered', JSON.stringify([...standard, ...gateway], null, 2), 'json')] : [],
      };
    },
  },
  {
    key: 'batch-settlement',
    match: (c) => (/^accepts\[\d+\]-extra$/.test(c.id) && c.status === 'fail' && /batch-settlement/.test(c.message)) || (/^accepts\[\d+\]-batch-(delay|deposit)$/.test(c.id) && (c.status === 'fail' || c.status === 'warn')),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const extra = a.extra || {};
      const patch = {};
      if (!isEvmAddress(extra.receiverAuthorizer) || /^0x0{40}$/i.test(extra.receiverAuthorizer)) patch.receiverAuthorizer = '<the address that signs your claims>';
      if (!Number.isInteger(extra.withdrawDelay) || extra.withdrawDelay < 900 || extra.withdrawDelay > 2592000) patch.withdrawDelay = 86400;
      if (extra.assetTransferMethod !== 'permit2' && (!extra.name || !extra.version)) Object.assign(patch, domainOf(a) || { assetTransferMethod: 'permit2' });
      if (extra.minDeposit !== undefined && !/^\d+$/.test(String(extra.minDeposit))) patch.minDeposit = toAtomic(extra.minDeposit) || String(a.amount || '10000');
      return {
        title: 'Complete the "batch-settlement" option',
        why: c.message,
        steps: [
          c.hint,
          'Let the server scheme of @x402/evm batch-settlement write these fields: it adds the receiverAuthorizer of your channel manager, the withdraw delay (900 s to 30 days; 86400 suits PayAI, whose minimum is 3600) and the token\'s EIP-712 domain.',
          'Offer an "exact" option next to it: browser wallets and most x402 clients pay only "exact".',
        ].filter(Boolean),
        code: [fixedOption(a, { extra: patch })],
      };
    },
  },
  {
    key: 'auth-capture',
    match: (c) => (/^accepts\[\d+\]-extra$/.test(c.id) && c.status === 'fail' && /auth-capture/.test(c.message)) || (/^accepts\[\d+\]-auth-(deadlines|domain|escrow|fees|flow|operator)$/.test(c.id) && (c.status === 'fail' || c.status === 'warn')),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const extra = a.extra || {};
      const zero = (x) => !isEvmAddress(x) || /^0x0{40}$/i.test(x);
      const patch = {};
      if (zero(extra.captureAuthorizer)) patch.captureAuthorizer = '<the operator address your facilitator captures from>';
      if (extra.authCaptureEscrow !== undefined && !Object.values(AUTH_CAPTURE_ESCROWS).some((e) => e.toLowerCase() === String(extra.authCaptureEscrow).toLowerCase())) patch.authCaptureEscrow = AUTH_CAPTURE_ESCROWS['v1.1'];
      if (!(Number.isInteger(extra.minFeeBps) && Number.isInteger(extra.maxFeeBps) && extra.minFeeBps >= 0 && extra.maxFeeBps <= 10000 && extra.minFeeBps <= extra.maxFeeBps)) Object.assign(patch, { minFeeBps: 0, maxFeeBps: 0 });
      if (!isEvmAddress(extra.feeRecipient)) patch.feeRecipient = '<the address that receives the fee>';
      if (extra.assetTransferMethod !== 'permit2' && (!extra.name || !extra.version)) Object.assign(patch, domainOf(a) || { assetTransferMethod: 'permit2' });
      if (!['escrow', 'authorization'].includes(extra.paymentFlow ?? 'escrow')) patch.paymentFlow = 'escrow';
      if ((extra.paymentFlow === 'authorization') && zero(extra.receiverAuthorizer)) patch.receiverAuthorizer = '<a non-zero address that authorizes the charge>';
      if (!['delegated', 'custom'].includes(extra.operatorType ?? 'delegated')) patch.operatorType = 'delegated';
      patch.captureDeadline = '<now + your capture window, per 402>';
      patch.refundDeadline = '<later than captureDeadline>';
      return {
        title: 'Complete the "auth-capture" option',
        why: c.message,
        steps: [
          c.hint,
          'Let the server scheme of @x402/evm auth-capture write extra: the operator (captureAuthorizer) your facilitator submits from, the commerce-payments escrow, fee bounds and recipient, and the token\'s EIP-712 domain.',
          'Compute captureDeadline and refundDeadline for every 402 (now plus a window), never once at start-up, and keep refundDeadline after captureDeadline.',
          'Offer an "exact" option next to it: browser wallets and most x402 clients pay only "exact".',
        ].filter(Boolean),
        code: [
          fixedOption(a, { extra: patch }),
          node('Deadlines per 402', `const now = Math.floor(Date.now() / 1000);
const extra = {
  ...authCaptureExtra,                  // what the server scheme gives you
  captureDeadline: now + 24 * 3600,     // capture within a day
  refundDeadline: now + 30 * 24 * 3600, // refunds possible for 30 days, always after captureDeadline
};`),
        ],
      };
    },
  },
  {
    key: 'upto-extra',
    match: (c) => (/^accepts\[\d+\]-extra$/.test(c.id) && c.status === 'fail' && /facilitatorAddress/.test(c.message)) || (/^accepts\[\d+\]-upto$/.test(c.id) && c.status === 'fail') || (/^accepts\[\d+\]-extra$/.test(c.id) && c.status === 'warn' && /"upto" with assetTransferMethod/.test(c.message)),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const solana = familyOf(a.network) === 'solana';
      const patch = solana ? { receiverAuthorizer: '<the Solana address your upto facilitator advertises>' } : { facilitatorAddress: isEvmAddress(a.extra?.facilitatorAddress) ? a.extra.facilitatorAddress : '<your upto facilitator\'s address>', assetTransferMethod: 'permit2' };
      return {
        title: 'Give the "upto" option what upto clients need',
        why: c.message,
        steps: [c.hint || 'Configure the server with an upto facilitator: its getExtra() fills these fields.', 'Upto buyers need a one-time Permit2 approval, so most x402 clients can\'t pay it: offer an "exact" option next to it.'].filter(Boolean),
        code: [fixedOption(a, { extra: patch })],
      };
    },
  },
  {
    key: 'transfer-method',
    match: (c) => /^accepts\[\d+\]-extra$/.test(c.id) && ((c.status === 'fail' && /transferWithAuthorization \(EIP-3009\)/.test(c.message)) || (c.status === 'warn' && /assetTransferMethod .* one standard x402 clients know/.test(c.message))),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      return {
        title: 'Use a transfer method the token and clients support',
        why: c.message,
        steps: [c.hint || 'Use "permit2", or "eip3009" for a token that has transferWithAuthorization (USDC does).', 'With "permit2" the buyer needs a one-time Permit2 approval for the token; a token with "eip3009", such as USDC on Base, needs no approval.'],
        code: [fixedOption(a, { extra: { assetTransferMethod: 'permit2' } })],
      };
    },
  },
  {
    key: 'cloudflare-option',
    match: (c) => (/^accepts\[\d+\]-(scheme|payto)$/.test(c.id) && c.status === 'warn' && /Cloudflare/.test(c.message)) || (/^accepts\[\d+\]-extra$/.test(c.id) && c.status === 'warn' && /Cloudflare network version/.test(c.message)),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      return {
        title: "Write the Cloudflare option the way Cloudflare's offers do",
        why: c.message,
        steps: ['On Cloudflare\'s network the scheme is "batch-settlement", payTo is "merchant" (Cloudflare settles and pays you out) and extra.version is the network version, e.g. "1.0.0".', 'Offer an "exact" option next to it: only agents registered with Cloudflare can pay this one.'],
        code: [fixedOption(a, { scheme: 'batch-settlement', payTo: 'merchant', ...(/^\d+\.\d+\.\d+/.test(String(a.extra?.version ?? '')) ? {} : { extra: { version: '1.0.0' } }) })],
      };
    },
  },
  {
    key: 'cloudflare-registration',
    match: (c) => c.id === 'cloudflare-registration' && c.status === 'warn',
    fix: (c) => ({
      title: 'Say where agents register with Cloudflare',
      why: c.message,
      steps: ['Add the http-message-signatures extension to the 402, with the registration URL Cloudflare gives you for Web Bot Auth: agents learn there how to register the key they sign with.'],
      code: [raw('402 extensions', JSON.stringify({ extensions: { 'http-message-signatures': { info: { registrationUrl: '<the registration URL from Cloudflare>' } } } }, null, 2), 'json')],
    }),
  },
  {
    key: 'nevermined-plan',
    match: (c) => /^accepts\[\d+\]-plan$/.test(c.id) && (c.status === 'fail' || c.status === 'warn'),
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      const plan = /^\d+$/.test(String(a.planId ?? '')) ? String(a.planId) : '<your Nevermined plan id, a decimal number>';
      return {
        title: 'Name the Nevermined plan and agent',
        why: c.message,
        steps: ['Put the plan id from your Nevermined dashboard in planId (a decimal number, as a string) and your agent id in extra.agentId: buyers buy credits from that plan and pass the agent id when they ask for an access token.'],
        code: [fixedOption(a, { planId: plan, extra: { agentId: /^\d+$/.test(String(a.extra?.agentId ?? '')) ? String(a.extra.agentId) : '<your Nevermined agent id>' } })],
      };
    },
  },
  {
    key: 'timeout',
    match: (c) => /^accepts\[\d+\]-timeout$/.test(c.id) && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Set maxTimeoutSeconds between 1 and 3600',
      why: c.message,
      steps: ['How long the signed payment stays valid. 300 (five minutes) works for every x402 client and facilitator; the @x402 SDKs write it for you.'],
      code: [fixedOption(ctx.accepts[optionIndex(c)] || {}, { maxTimeoutSeconds: 300 })],
    }),
  },
  {
    key: 'amount-zero',
    match: (c) => /^accepts\[\d+\]-amount-zero$/.test(c.id) && c.status === 'warn',
    fix: (c, ctx) => ({
      title: 'Never quote $0: ask for the input, or quote the smallest request',
      why: c.message,
      steps: [c.hint, ctx.method === 'POST' ? 'With the 400, put an example body in /openapi.json (requestBody, content application/json, example): x402 Doctor sends it, unpaid, to reach the 402, and agents read it too.' : 'On a GET route quote the price of the smallest request: a call without parameters, from an agent or a checker, then still sees a 402.'].filter(Boolean),
      code: ctx.family !== 'node' ? [] : ctx.method !== 'POST' ? [node('A dynamic price that is never $0', 'price: (ctx) => Math.max(priceOf(ctx), 0.001), // the price of the smallest request')] : [express('Answer 400 before the 402 when the input that sets the price is missing', `app.use(${j(ctx.path)}, express.json(), (req, res, next) => {
  if (!Object.keys(req.body || {}).length) {
    return res.status(400).json({ error: "missing input", example: { /* one valid request */ } });
  }
  next();
}); // before app.use(paymentMiddleware(...))

// and in the dynamic price: never below the smallest request
price: (ctx) => Math.max(priceOf(ctx), 0.001),`)],
    }),
  },
  {
    key: 'xrpl-invoice',
    match: (c) => /^accepts\[\d+\]-invoice$/.test(c.id) && c.status === 'warn',
    fix(c, ctx) {
      const a = ctx.accepts[optionIndex(c)] || {};
      return {
        title: 'Add extra.invoiceId (and the x402 SourceTag) to the XRPL option',
        why: c.message,
        steps: [c.hint, 'Add extra.sourceTag 804681468 too: payers built on t54\'s SDK sign with it, and t54\'s facilitator checks it.'].filter(Boolean),
        code: [fixedOption(a, { extra: { invoiceId: `${new URL(ctx.url).host}${ctx.path === '/' ? '' : ` ${ctx.path}`}`, sourceTag: 804681468 } })],
      };
    },
  },
  {
    key: 'algorand-feepayer',
    match: (c) => /^accepts\[\d+\]-feepayer$/.test(c.id) && c.status === 'fail',
    fix: (c, ctx) => ({
      title: "Use your facilitator's Algorand fee payer",
      why: c.message,
      steps: ["extra.feePayer is the account that pays the network fee in the payment group: take it from your facilitator's /supported (the signers it lists for your Algorand network), or leave the field out if the facilitator doesn't sponsor fees.", 'With @x402/avm on the server, the scheme fills it in from the facilitator.'],
      code: [shell('Your facilitator\'s Algorand fee payer', 'curl -s https://facilitator.goplausible.xyz/supported | jq \'.signers\''), fixedOption(ctx.accepts[optionIndex(c)] || {}, { extra: { feePayer: '<the fee payer from /supported>' } })],
    }),
  },
  {
    key: 'algorand-optin',
    match: (c) => c.id === 'algorand-payout-optin' && c.status === 'fail',
    fix(c, ctx) {
      const a = ctx.accepts[c.option] || ctx.accepts.find((x) => familyOf(x.network) === 'algorand') || {};
      return {
        title: 'Opt the payout account in to USDC on Algorand',
        why: `${c.message} An Algorand account only receives an asset after it opted in (a 0-amount transfer to itself); x402 clients don't do that for you.`,
        steps: ['In Pera or Defly: add the asset (ASA ' + (a.asset || '31566704') + ' is USDC) to the payout account. It needs 0.1 ALGO extra minimum balance and a 0.001 ALGO fee.', 'Or from the command line:'],
        code: [shell('Opt in (goal)', `goal asset optin --assetid ${a.asset || '31566704'} --account ${a.payTo || '<payTo>'}`)],
      };
    },
  },
  {
    key: 'concordium-payout-token',
    match: (c) => c.id === 'concordium-payout-token' && c.status === 'fail',
    fix(c, ctx) {
      const a = ctx.accepts[c.option] || {};
      const allowList = /allow list/.test(c.message);
      const noAccount = /is not an account/.test(c.message);
      const noToken = /is not a token/.test(c.message);
      return {
        title: noAccount ? 'Use a Concordium account on this network as payTo' : noToken ? 'Ask for a token that exists on this network' : allowList ? `Get payTo on ${a.asset || 'the token'}'s allow list, or ask for another token` : `Use another payout account or token than ${a.asset || 'this one'}`,
        why: `${c.message} Several Concordium protocol-level tokens keep an allow or deny list at the protocol level; the facilitator's check refuses a transfer the list doesn't allow.`,
        steps: [
          noAccount ? 'Copy the receiving account from the wallet on this network (a testnet account is not on mainnet).' : null,
          allowList ? `Ask ${a.asset || 'the token'}'s issuer to add ${a.payTo || 'your payTo'} to its allow list.` : null,
          noAccount ? null : `${allowList ? 'Or ask' : 'Ask'} for a token your payTo can receive: USDR, EURR, t-USDC and CCD have no allow list on mainnet.`,
          'Check per token before you go live: GET https://checkout.fizzl.eu/payto?payTo=<your account> (mainnet).',
        ].filter(Boolean),
        code: [],
      };
    },
  },
  {
    key: 'stellar-trustline',
    match: (c) => c.id === 'stellar-payout-trustline' && c.status === 'fail',
    fix(c, ctx) {
      const a = ctx.accepts[c.option] || ctx.accepts.find((x) => familyOf(x.network) === 'stellar') || {};
      const missing = /does not exist/.test(c.message);
      const unauthorised = /not authorised/.test(c.message);
      return {
        title: missing ? 'Fund the Stellar payout account, then add a USDC trustline' : unauthorised ? 'Get the USDC trustline authorised, or pay out to another account' : 'Add a USDC trustline to the Stellar payout account',
        why: c.message,
        steps: [
          missing ? 'Send at least 2 XLM to the payout account to create it (1 XLM base reserve plus 0.5 XLM per trustline, and some for fees).' : null,
          unauthorised ? "The issuer has to authorise the trustline. Circle's USDC (issuer GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN) doesn't require that; a trustline to another USDC does. Pay out to an account with a trustline to Circle's USDC." : 'Add a trustline to USDC issued by Circle (GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN), from a wallet such as Lobstr or Freighter, or with the Stellar CLI (YOUR_KEY_NAME is the name you gave this account\'s key in it):',
        ].filter(Boolean),
        code: unauthorised ? [] : [shell('USDC trustline (Stellar CLI)', `stellar tx new change-trust --source-account ${a.payTo || '<payTo>'} --line USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN --network mainnet --sign-with-key YOUR_KEY_NAME`)],
      };
    },
  },
  {
    key: 'near-registered',
    match: (c) => c.id === 'near-payout-registered' && c.status === 'fail',
    fix(c, ctx) {
      const a = ctx.accepts[c.option] || ctx.accepts.find((x) => familyOf(x.network) === 'near') || {};
      const missing = /does not exist/.test(c.message);
      const token = a.asset || '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';
      return {
        title: missing ? 'Create the NEAR payout account, then register it on USDC' : 'Register the NEAR payout account on the token (storage_deposit)',
        why: c.message,
        steps: [
          missing ? 'Create the account in a NEAR wallet (Meteor, MyNearWallet) and give it a little NEAR.' : null,
          'Register it once on the token contract: storage_deposit with about 0.00125 NEAR. A wallet does this when you receive the token the first time; from the command line:',
        ].filter(Boolean),
        code: [shell('Register on the token (near-cli-rs)', `near contract call-function as-transaction ${token} storage_deposit json-args '{"account_id":"${a.payTo || '<payTo>'}","registration_only":true}' prepaid-gas '30 Tgas' attached-deposit '0.00125 NEAR' sign-as ${a.payTo || '<payTo>'} network-config mainnet sign-with-keychain send`)],
      };
    },
  },
  {
    key: 'xrpl-account',
    match: (c) => c.id === 'xrpl-payout-account' && c.status === 'fail',
    fix(c, ctx) {
      const a = ctx.accepts[c.option] || ctx.accepts.find((x) => familyOf(x.network) === 'xrpl') || {};
      const account = a.payTo || '<payTo>';
      if (/Deposit Authorization/.test(c.message)) {
        return { title: 'Turn Deposit Authorization off on the payout account', why: c.message, steps: ['Deposit Authorization only lets in payments from accounts you pre-authorised, so buyers\' payments bounce. Clear the flag with an AccountSet (asfDepositAuth = 9), from Xaman or any XRPL wallet:'], code: [raw('AccountSet', JSON.stringify({ TransactionType: 'AccountSet', Account: account, ClearFlag: 9 }, null, 2), 'json')] };
      }
      if (/destination tag/.test(c.message)) {
        return { title: 'Give the destination tag, or stop requiring one', why: c.message, steps: ['Either add extra.destinationTag to the XRPL option (the tag your exchange or account expects), or, if the account is your own, clear Require Destination Tag (asfRequireDest = 1):'], code: [fixedOption(a, { extra: { destinationTag: '<your destination tag, a number>' } }), raw('AccountSet', JSON.stringify({ TransactionType: 'AccountSet', Account: account, ClearFlag: 1 }, null, 2), 'json')] };
      }
      return { title: 'Activate the XRPL payout account', why: c.message, steps: ['An XRPL account exists once it has received the base reserve: send it at least 1 XRP (more if it needs trust lines: 0.2 XRP each). Then add the trust line for the token you are paid in.'] , code: [] };
    },
  },
  {
    key: 'xrpl-trustline',
    match: (c) => c.id === 'xrpl-payout-trustline' && c.status === 'fail',
    fix(c, ctx) {
      const a = ctx.accepts[c.option] || ctx.accepts.find((x) => familyOf(x.network) === 'xrpl') || {};
      if (/frozen/.test(c.message)) return { title: 'Pay out to an account whose trust line is not frozen', why: c.message, steps: ['The issuer froze this trust line; only the issuer can lift that. Until then, pay out to another account with an open trust line to the token.'], code: [] };
      return {
        title: 'Set the trust line for the token on the payout account',
        why: c.message,
        steps: ['An XRPL account only receives an issued token (such as RLUSD) over a trust line to its issuer. Sign a TrustSet from the payout account (Xaman or any XRPL wallet); it costs 0.2 XRP of owner reserve.'],
        code: [raw('TrustSet', JSON.stringify({ TransactionType: 'TrustSet', Account: a.payTo || '<payTo>', LimitAmount: { currency: a.asset || '524C555344000000000000000000000000000000', issuer: a.extra?.issuer || 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De', value: '1000000000' } }, null, 2), 'json')],
      };
    },
  },
  {
    key: 'upto-proxy',
    match: (c) => c.id === 'upto-proxy' && c.status === 'fail',
    fix(c, ctx) {
      const a = ctx.accepts[c.option] || {};
      return {
        title: 'Use "exact" on a network without the upto proxy',
        why: c.message,
        steps: [c.hint || 'Use the "exact" scheme on this network.', 'Keep "upto" only on networks where the x402 upto proxy is deployed (Doctor says so per network).'],
        code: [fixedOption(a, { scheme: 'exact', replaceExtra: domainOf(a) || { name: '<the token\'s EIP-712 name>', version: '<its version>' } })],
      };
    },
  },
  {
    key: 'x401',
    match: (c) => c.id === 'x401' && c.status === 'warn',
    fix: (c) => ({
      title: 'Send one valid x401 proof request',
      why: c.message,
      steps: [c.hint, 'One PROOF-REQUEST header, one value, no commas: unpadded base64url of the JSON. The x401 SDK builds it for you.'].filter(Boolean),
      code: [node('PROOF-REQUEST header', `const request = {
  scheme: "x401",
  version: "0.2.0",
  credential_requirements: { digital: { requests: [{ protocol: "openid4vp-v1-signed", data: { /* your OpenID4VP request */ } }] } },
};
res.set("PROOF-REQUEST", Buffer.from(JSON.stringify(request)).toString("base64url"));`)],
    }),
  },
  {
    key: 'l402',
    match: (c) => /^l402-(challenge|macaroon|invoice|network|amount|expiry|bad-credential)$/.test(c.id) && (c.status === 'fail' || c.status === 'warn'),
    fix(c) {
      const credential = c.id === 'l402-bad-credential';
      return {
        title: credential ? 'Verify the L402 credential, and answer 401 when it fails' : 'Send a complete L402 challenge with a fresh, priced invoice',
        why: c.message,
        steps: [c.hint, credential ? 'Serve only when sha256(preimage) equals the payment hash the macaroon commits to; otherwise answer 401, never 200 or a 5xx.' : 'For every 402, make a new BOLT 11 invoice for the price (mainnet, lnbc…), bake its payment hash into the macaroon, and send both.'].filter(Boolean),
        code: [credential
          ? node('Check the credential', `import { createHash } from "node:crypto";
// Authorization: L402 <macaroon>:<preimage>
const [, token = ""] = (req.get("authorization") || "").split(" ");
const [macaroon, preimage] = token.split(":");
const paymentHash = paymentHashOf(macaroon); // the hash your macaroon commits to (verify its signature first)
if (!preimage || !paymentHash || createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex") !== paymentHash) {
  return res.status(401).json({ error: "invalid L402 credential" });
}`)
          : raw('The challenge', 'HTTP/1.1 402 Payment Required\nWWW-Authenticate: L402 macaroon="<base64 macaroon>", invoice="lnbc100n1…"  (a fresh mainnet invoice with the price, per request)')],
      };
    },
  },
  {
    key: 'lightning-option',
    match: (c) => (/^accepts\[\d+\]-lightning$/.test(c.id) && c.status === 'fail') || c.id === 'lightning-request-hash' || (/^accepts\[\d+\]-asset$/.test(c.id) && c.status === 'fail' && /lnbtc/.test(c.message)),
    fix: (c) => ({
      title: 'Follow the lnbtc exact scheme',
      why: c.message,
      steps: [c.hint, 'asset is "BTC", amount is in millisatoshis ("21000" is 21 sats), and every 402 carries a fresh invoice for exactly that amount, expiring after maxTimeoutSeconds, with the request hash as its description hash. See specs/schemes/exact/scheme_exact_lnbtc.md in the x402 repository.'].filter(Boolean),
      code: [],
    }),
  },
  {
    key: 'mcp-payment',
    match: (c) => /^mcp-payment-(required|text|structured)$/.test(c.id) && (c.status === 'fail' || c.status === 'warn'),
    fix: (c, ctx) => ({
      title: 'Return the payment requirement in the tool result',
      why: c.message,
      steps: [c.hint, 'x402 MCP clients pay when tools/call returns isError with the PaymentRequired object, as JSON text in content[0] and as structuredContent; the payment comes back in _meta["x402/payment"]. @x402/mcp does all of this.'].filter(Boolean),
      code: ctx.family === 'node' || ctx.family === 'generic' ? [node('Wrap the paid tool (@x402/mcp)', `import { createPaymentWrapper } from "@x402/mcp";

const paid = createPaymentWrapper(resourceServer, {
  accepts: [{ scheme: "exact", network: "eip155:8453", price: "$0.01", payTo: process.env.PAY_TO }],
});
server.registerTool("my_tool", { description: "Paid ($0.01 USDC via x402): …", inputSchema }, paid(async (args) => ({
  content: [{ type: "text", text: JSON.stringify(await work(args)) }],
})));`)] : [],
    }),
  },
  {
    key: 'mcp-describe',
    match: (c) => (c.id === 'mcp-paid-tools' || c.id === 'mcp-server') && c.status === 'warn',
    fix: (c) => ({
      title: c.id === 'mcp-server' ? 'Let tools/list work without payment' : 'Say in each tool description whether it is paid',
      why: c.message,
      steps: [c.hint, c.id === 'mcp-paid-tools' ? 'Agents pick tools by their description: start a paid one with "Paid ($0.01 USDC via x402): …", and say "free" in the free ones.' : null].filter(Boolean),
      code: [],
    }),
  },
  // A poppy.json that personal agents would refuse (lib/diagnose.js checkPoppy): the same document as the
  // improvement for a missing one (IMPROVEMENTS, key poppy), to compare against.
  {
    key: 'poppy-fix',
    match: (c) => c.id === 'poppy' && c.status === 'warn',
    fix: (c, ctx) => IMPROVEMENTS.find((r) => r.key === 'poppy').fix(c, ctx),
  },
];

// Improvements: info checks that aren't wrong, but make a seller easier to find, trust or pay (measured on 200
// sellers of the Trust Index on 29 Oct 2026: most had several). They come after the fixes, as their own list.
const recipeFor = (key) => RECIPES.find((r) => r.key === key);
const asImprovement = (key, title) => (c, ctx) => {
  const f = recipeFor(key).fix({ ...c, status: 'warn' }, ctx);
  return f ? { ...f, title } : null;
};
const IMPROVEMENTS = [
  {
    key: 'agent-identity',
    match: (c) => c.id === 'agent-identity' && /^No ERC-8004 registration file|isn't registered anywhere|Not in the Identity Registry/.test(c.message),
    fix(c, ctx) {
      const fileUrl = `${ctx.origin}/.well-known/agent-registration.json`;
      const hasFile = !/^No ERC-8004/.test(c.message);
      return {
        title: hasFile ? 'Register your agent in the ERC-8004 Identity Registry' : 'Give your service an ERC-8004 identity',
        why: `${c.message} An agent can then look your service up on-chain and see that the registration points back to this domain.`,
        steps: [
          ...(hasFile ? [] : [`Serve the registration file below at ${fileUrl}, with your own name, description and services.`]),
          `Register it in the Identity Registry on Base (0x8004A169FB4a3325136EB29fA0ceB6D2e539a432) with ${fileUrl} as its URI; the transaction's Registered event gives your agent id.`,
          'Put that id in registrations in the file, and run the check again.',
        ],
        code: [
          ...(hasFile ? [] : [raw('agent-registration.json', JSON.stringify({ type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1', name: 'Your service name', description: 'What it does, in one or two sentences.', image: `${ctx.origin}/icon.png`, services: [{ name: 'web', endpoint: `${ctx.origin}/` }], active: true, x402Support: true, registrations: [{ agentId: 0, agentRegistry: 'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' }], supportedTrust: [] }, null, 2), 'json')]),
          shell('Register (Foundry cast; Base)', `cast send 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432 "register(string)" ${j(fileUrl)} --rpc-url https://mainnet.base.org --private-key $OWNER_KEY`),
        ],
      };
    },
  },
  { key: 'builder-code', match: (c) => c.id === 'builder-code' && /^No Base Builder Code/.test(c.message), fix: asImprovement('builder-code', 'Add a Base Builder Code') },
  { key: 'payment-identifier', match: (c) => c.id === 'payment-identifier' && /^No payment-identifier/.test(c.message), fix: asImprovement('payment-identifier', 'Let buyers retry a purchase without paying twice') },
  { key: 'openapi-ownership', match: (c) => c.id === 'openapi-ownership' && /^No ownership proof/.test(c.message), fix: asImprovement('openapi-ownership', 'Prove you own this origin, for x402scan') },
  { key: 'well-known', match: (c) => c.id === 'well-known' && /^No \/\.well-known\/x402/.test(c.message), fix: asImprovement('well-known', 'Publish /.well-known/x402') },
  { key: 'refusal-extension', match: (c) => c.id === 'refusal-extension' && /^No refusal url/.test(c.message), fix: asImprovement('refusal-extension', 'Hear why a buyer did not pay') },
  { key: 'merchant', match: (c) => c.id === 'merchant' && /^No x402-merchant/.test(c.message), fix: asImprovement('merchant', 'Name yourself as a merchant for GoPlausible') },
  {
    key: 'bazaar-output',
    match: (c) => c.id === 'bazaar-output' && /without an output schema/.test(c.message),
    fix: (c) => ({
      title: 'Add an output schema next to the output example',
      why: `${c.message} Agents and the Bazaar read the schema to know which fields your answer has before they pay.`,
      steps: ['Describe the fields of your response in output.schema, next to output.example, in the Bazaar declaration.'],
      code: [node('Discovery declaration', `output: {
  example: { /* your real response, as now */ },
  schema: { type: "object", properties: { /* each field: { type, description } */ }, required: [ /* the fields always present */ ] },
},`)],
    }),
  },
  {
    key: 'well-known-names',
    match: (c) => c.id === 'well-known-names',
    fix(c, ctx) {
      // The seller's own unnamed resources when the check lists them (lib/diagnose.js), else this endpoint.
      const listed = Array.isArray(c.resources) && c.resources.length ? c.resources : [{ url: ctx.url, method: ctx.method }];
      const resources = listed.map((r) => ({ url: r.url, method: r.method || (r.url === ctx.url ? ctx.method : 'GET'), name: r.name || 'Short name', description: r.description || 'What the caller gets, in one line.' }));
      return {
        title: 'Name each resource in /.well-known/x402',
        why: `${c.message}`,
        steps: [
          'List each paid route as an object with url, method, name and a one-line description instead of a bare URL.',
          ...(listed.length > 1 ? [`Below are your ${listed.length === 20 ? 'first 20' : listed.length} unnamed routes; replace each "Short name" and description with your own.`] : []),
        ],
        code: [raw('/.well-known/x402', JSON.stringify({ version: 1, resources }, null, 2), 'json')],
      };
    },
  },
  {
    key: 'paywall',
    match: (c) => c.id === 'paywall' && /^No browser paywall/.test(c.message),
    fix: (c) => ({
      title: 'Add a browser paywall for people',
      why: `${c.message} With @x402/paywall a person who opens the URL gets a page to pay with their wallet instead of raw JSON.`,
      steps: ['Install @x402/paywall, build a paywall in mainnet mode and pass it to paymentMiddleware.'],
      code: [
        shell('Install', 'npm install @x402/paywall'),
        node('Paywall (mainnet)', `import { createPaywall, evmPaywall, svmPaywall } from "@x402/paywall";

const paywall = createPaywall()
  .withNetwork(evmPaywall)
  .withNetwork(svmPaywall)
  .withConfig({ appName: "Your service", testnet: false }) // the default is testnet
  .build();

app.use(paymentMiddleware(routes, resourceServer, undefined, paywall));`),
      ],
    }),
  },
  {
    key: 'openapi-contact',
    match: (c) => c.id === 'openapi-contact',
    fix: (c) => ({
      title: 'Add a contact e-mail to openapi.json',
      why: `${c.message}`,
      steps: ['Add info.contact with an e-mail address you read.'],
      code: [raw('openapi.json', '"info": {\n  "title": "Your service",\n  "contact": { "name": "Your name or company", "email": "you@example.com" }\n}', 'json')],
    }),
  },
  {
    key: 'poppy',
    match: (c) => c.id === 'poppy' && (c.status === 'info' || c.status === 'warn') && /poppy\.json/.test(c.message),
    fix(c, ctx) {
      const host = new URL(ctx.origin).host;
      const missing = /^No \/\.well-known\/poppy\.json/.test(c.message);
      return {
        title: missing ? 'Publish /.well-known/poppy.json for personal agents' : 'Fix /.well-known/poppy.json so personal agents use it',
        why: `${c.message}`,
        steps: [
          missing ? `Serve this JSON at ${ctx.origin}/.well-known/poppy.json, with your own name, OpenAPI and MCP URLs (leave out what you don't have).` : `Compare your ${ctx.origin}/.well-known/poppy.json with this one and fix what the check names.`,
          'organization.domain must be the host that serves the file, every URL HTTPS, and at least one channel listed. No sign-in section is needed for a pay-per-call API.',
        ],
        code: [
          raw('poppy.json', JSON.stringify({
            protocol_version: '1.0',
            organization: { name: 'Your service', domain: host, logo_uri: `https://${host}/icon.png` },
            apis: [
              { type: 'openapi', url: `https://${host}/openapi.json`, description: 'What the API does, in one line' },
              { type: 'mcp', url: `https://${host}/mcp`, description: 'The same as MCP tools' },
            ],
          }, null, 2), 'json'),
          express('Serve it (Express)', 'app.get("/.well-known/poppy.json", (req, res) => res.json({ ...require("./poppy.json"), organization: { ...require("./poppy.json").organization, domain: req.get("host") } }));'),
        ],
      };
    },
  },
  {
    key: 'agent-instructions',
    match: (c) => c.id === 'agent-instructions' && /^No \/skill\.md/.test(c.message),
    fix(c, ctx) {
      const host = new URL(ctx.url).host;
      const price = ctx.accepts[0]?.amount && /^\d+$/.test(String(ctx.accepts[0].amount)) && ctx.accepts[0].network?.startsWith('eip155:') ? `$${(Number(ctx.accepts[0].amount) / 1e6).toString()}` : '$0.01';
      return {
        title: 'Publish /skill.md for agents',
        why: `${c.message}`,
        steps: [`Serve this Markdown at ${ctx.origin}/skill.md (and the same at /llms.txt if you like), with your own routes and prices.`, `Then a user can tell an agent "connect to ${host}/skill.md".`],
        code: [
          raw('skill.md', `---
name: ${host}
description: One line on what this service does for an agent.
---

# ${host}

Paid with x402 (USDC on Base). An unpaid call answers 402 with the payment terms; pay and call again.

| Route | Price | What you get |
|---|---|---|
| \`${ctx.method} ${ctx.url}\` | ${price} | What the caller gets |

Example: \`${ctx.method} ${ctx.url}\`
`, 'markdown'),
          express('Serve it (Express)', 'app.get(["/skill.md", "/llms.txt"], (_req, res) => res.type("text/markdown").sendFile(require("path").join(__dirname, "skill.md")));'),
        ],
      };
    },
  },
  {
    key: 'openapi-input-schema',
    match: (c) => c.id === 'openapi-input-schema',
    fix: (c, ctx) => ({
      title: 'Describe the input of each paid operation in openapi.json',
      why: `${c.message} An agent reads the input schema to know what to send before it pays.`,
      steps: ['Give each paid operation its parameters (query or path) or a requestBody with a JSON schema.', 'An operation that really takes no input can stay as it is, or be left out of the listing.'],
      code: [raw('openapi.json, under "paths"', JSON.stringify({ [new URL(ctx.url).pathname]: ctx.method === 'POST'
        ? { post: { summary: 'What the caller gets', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['query'], properties: { query: { type: 'string', description: 'What to look up' } } } } } } } }
        : { get: { summary: 'What the caller gets', parameters: [{ name: 'query', in: 'query', required: true, description: 'What to look up', schema: { type: 'string' } }] } } }, null, 2).replace(/^\{\n|\n\}$/g, ''), 'json')],
    }),
  },
  {
    key: 'openapi-free-routes',
    match: (c) => c.id === 'openapi-free-routes',
    fix: (c) => ({
      title: 'Mark the free routes in openapi.json',
      why: `${c.message}`,
      steps: ['Give every free operation "security": [] so x402scan lists it as public instead of reporting it as unprotected.'],
      code: [raw('openapi.json', '"/your/free/route": {\n  "get": {\n    "summary": "…",\n    "security": [],\n    "responses": { "200": { "description": "OK" } }\n  }\n}', 'json')],
    }),
  },
];

// Every failed or warning check, with a fix where a recipe exists.
function buildFixes(report, { stack: override } = {}) {
  const stack = detectStack(report, override);
  const url = new URL(report.url);
  const ctx = {
    report,
    stack,
    family: stack.family,
    url: report.url,
    origin: url.origin,
    path: url.pathname,
    // The method that got the 402, else the one method that was tried (e.g. method=POST), else GET.
    method: report.method || (report.probes || []).find((p) => p.status === 402)?.method || ((report.probes || []).length === 1 ? report.probes[0].method : 'GET'),
    challenge: report.challenge || null,
    accepts: (report.challenge && Array.isArray(report.challenge.accepts) ? report.challenge.accepts : []).filter((a) => a && typeof a === 'object'),
    probes: report.probes || [],
  };

  const fixes = [];
  const unfixed = [];
  const seen = new Set();
  for (const check of report.checks || []) {
    if (check.status !== 'fail' && check.status !== 'warn') continue;
    const recipe = RECIPES.find((r) => r.match(check));
    const fix = recipe ? recipe.fix(check, ctx) : null;
    if (!fix) {
      unfixed.push({ id: check.id, status: check.status, message: check.message, hint: check.hint });
      continue;
    }
    const key = `${recipe.key}:${fix.title}`;
    if (seen.has(key)) {
      fixes.find((f) => f.key === key).checks.push(check.id);
      continue;
    }
    seen.add(key);
    fixes.push({ key, recipe: recipe.key, severity: check.status, checks: [check.id], ...fix });
  }
  fixes.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'fail' ? -1 : 1));

  const improvements = [];
  for (const check of report.checks || []) {
    if (check.status !== 'info') continue;
    const recipe = IMPROVEMENTS.find((r) => r.match(check));
    const fix = recipe ? recipe.fix(check, ctx) : null;
    if (!fix || improvements.some((f) => f.recipe === recipe.key)) continue;
    improvements.push({ recipe: recipe.key, severity: 'info', checks: [check.id], ...fix });
  }

  // A recipe without code (a step-only fix such as concordium-proof) gives no snippets instead of a TypeError.
  const code = (f) => (Array.isArray(f.code) ? f.code : []).filter((c) => c.stack === 'any' || c.stack === 'generic' || (stack.family === 'node' && (c.stack === 'node' || c.stack === 'express')));
  return {
    url: report.url,
    method: report.method,
    overall: report.overall,
    stack: { id: stack.id, name: stack.name, detected_from: stack.detected_from },
    summary: `${fixes.length
      ? `${fixes.length} fix${fixes.length === 1 ? '' : 'es'} (${fixes.filter((f) => f.severity === 'fail').length} blocking), for ${stack.name}.`
      : unfixed.length ? 'No recipe for the remaining warnings; see unfixed.' : 'Nothing to fix: every check passes.'}${improvements.length ? ` ${improvements.length} improvement${improvements.length === 1 ? '' : 's'} to be easier to find, trust or pay.` : ''}`,
    fixes: fixes.map(({ key, ...f }) => ({ ...f, code: code(f), verify: `Run x402 Doctor again on ${report.url}; ${f.checks.join(', ')} should pass.` })),
    improvements: improvements.map((f) => ({ ...f, code: code(f) })),
    unfixed,
  };
}

module.exports = { buildFixes, RECIPES, IMPROVEMENTS, toAtomic, usd };
