// A seller is the site behind the endpoints: its domain without subdomains (pay.edge-agents.ai -> edge-agents.ai).
// On shared hosting (onrender.com, vercel.app …) the full host name is the seller. No dependencies, so the weekly
// workflow can use it without npm ci.
// A country's second-level suffix (co.uk, com.au, org.br …) counts as part of the suffix: tippingservice.co.uk, not co.uk.
// The second list (29 Dec 2026): free names, tunnels and more hosts where every customer gets a name under one domain.
// Before it, everyone on duckdns.org or trycloudflare.com counted as one seller.
const SHARED = new RegExp(`\\.(${[
  'run.app', 'onrender.com', 'vercel.app', 'netlify.app', 'railway.app', 'up.railway.app', 'workers.dev', 'pages.dev', 'fly.dev', 'herokuapp.com', 'replit.app', 'deno.dev', 'github.io',
  'amazonaws.com', 'amazonlightsail.com', 'azurecontainerapps.io', 'azurewebsites.net', 'base44.app', 'chatgpt.site', 'chickenkiller.com', 'cloudfront.net', 'ddns.net', 'dedyn.io', 'deno.net',
  'dpdns.org', 'duckdns.org', 'hf.space', 'lovable.app', 'modal.run', 'mooo.com', 'mybluehost.me', 'ngrok-free.app', 'ngrok-free.dev', 'nip.io', 'on.aws', 'pythonanywhere.com', 'sslip.io',
  'supabase.co', 'trycloudflare.com', 'ts.net', 'val.run', 'web.app', 'zeabur.app',
].map((d) => d.replaceAll('.', '\\.')).join('|')})$`, 'i');
const SECOND_LEVEL = /\.(co|com|org|net|gov|ac|edu|ne|or)\.[a-z]{2}$/i;
const isShared = (host) => SHARED.test(String(host || ''));
const isIp = (host) => /^\d+(\.\d+){3}$|:/.test(String(host || '').replace(/^\[|\]$/g, ''));
const siteOf = (host) => {
  const h = String(host || '');
  if (isIp(h)) return h; // an address has no parent: 203.0.113.5 is not 113.5
  if (SHARED.test(h)) return h;
  return h.split('.').slice(SECOND_LEVEL.test(h) ? -3 : -2).join('.');
};

module.exports = { siteOf, isShared, isIp };
