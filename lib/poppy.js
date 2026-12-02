// poppy.js: discovery for the Personal Agent Protocol ("Poppy", Sierra and Meta; version 1.0 frozen 14 Nov 2026,
// https://personalagentprotocol.org/docs/1.0/spec). A personal agent (Muse Assistant checks every site it visits,
// and PayAI's merchant portal speaks it since 2 Dec 2026) reads /.well-known/poppy.json to find a company's APIs.
//
// Ours are signed-out only: no accounts and no OAuth server (spec section 4: "Signed-out interactions need no OAuth
// server"), so the document names the organization and its APIs (OpenAPI and MCP), nothing else. Payment stays x402.
// organization.domain must be the host that served the document (spec 3.1), so it is taken from the request; the
// API URLs point at the canonical public address.

// The serving host as the spec wants it: lower case, the port only when it isn't 443; null when it isn't a hostname.
function servingHost(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(h)) return null;
  return h.replace(/:443$/, '');
}

function poppyDocument({ host, name, logoUri, apis }) {
  return {
    protocol_version: '1.0',
    organization: { name, domain: host, ...(logoUri ? { logo_uri: logoUri } : {}) },
    apis: apis.map(({ type, url, description }) => ({ type, url, description })),
  };
}

// An Express handler for GET /.well-known/poppy.json. `doc` gets the public base URL and returns { name, logoUri, apis }.
function poppyRoute(publicUrl, doc) {
  const base = String(publicUrl).replace(/\/$/, '');
  return (req, res) => {
    const host = servingHost(req.get('host')) || new URL(base).host;
    res.set('access-control-allow-origin', '*').set('cache-control', 'public, max-age=3600').json(poppyDocument({ host, ...doc(base) }));
  };
}

module.exports = { servingHost, poppyDocument, poppyRoute };
