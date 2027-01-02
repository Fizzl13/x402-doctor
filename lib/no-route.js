// The last answer under /api/, as JSON instead of Express's HTML page "Cannot POST /api/…", which an agent can't read.
// A path that exists under another method: 405 with Allow. An unknown path: 404.

// The methods a path has in this app, routers inside it included. '*' when a route takes every method.
// What Express itself knows (layer.regexp, route.methods): the same list it gives to an OPTIONS request.
function methodsOf(stack, path, found = new Set()) {
  for (const layer of stack || []) {
    const hit = layer.regexp?.exec(path);
    if (!hit) continue;
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) found.add(method === '_all' ? '*' : method.toUpperCase());
    } else if (layer.handle?.stack) {
      const rest = path.slice(hit[0].length);
      methodsOf(layer.handle.stack, rest.startsWith('/') ? rest : `/${rest}`, found);
    }
  }
  if (found.has('GET')) found.add('HEAD');
  return found;
}

function noApiRoute(app) {
  return (req, res, next) => {
    if (!/^\/api\//i.test(req.path)) return next();
    const has = methodsOf(app._router.stack, req.path);
    // Express gives its own answer to OPTIONS (200 with Allow) after the last middleware.
    if (req.method === 'OPTIONS' && has.size) return next();
    res.set('cache-control', 'no-store');
    if (!has.size || has.has('*') || has.has(req.method)) return res.status(404).json({ error: 'no such route', openapi: '/openapi.json' });
    const allow = [...has].sort();
    res.set('allow', allow.join(', ')).status(405).json({ error: `this route takes ${allow.filter((m) => m !== 'HEAD' && m !== 'OPTIONS').join(' or ')}, not ${req.method}`, allow });
  };
}

module.exports = { noApiRoute, methodsOf };
