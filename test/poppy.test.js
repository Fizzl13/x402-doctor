// Personal Agent Protocol ("Poppy") discovery (lib/poppy.js): the serving host, and the document's shape.
const { test } = require('node:test');
const assert = require('node:assert');
const { servingHost, poppyDocument } = require('../lib/poppy');

test('servingHost: lower case, port only when not 443, null for anything that is not a host', () => {
  assert.equal(servingHost('X402-Doctor.Fizzl.eu'), 'x402-doctor.fizzl.eu');
  assert.equal(servingHost('x402-doctor.fizzl.eu:443'), 'x402-doctor.fizzl.eu');
  assert.equal(servingHost('127.0.0.1:8080'), '127.0.0.1:8080');
  assert.equal(servingHost('evil.com/path'), null);
  assert.equal(servingHost(''), null);
});

test('poppyDocument: version 1.0, organization with the serving domain, APIs only (signed out)', () => {
  const doc = poppyDocument({ host: 'x402-doctor.fizzl.eu', name: 'x402 Doctor', logoUri: 'https://x402-doctor.fizzl.eu/icon.png', apis: [{ type: 'openapi', url: 'https://x402-doctor.fizzl.eu/openapi.json', description: 'd', extra: 1 }] });
  assert.deepEqual(doc, {
    protocol_version: '1.0',
    organization: { name: 'x402 Doctor', domain: 'x402-doctor.fizzl.eu', logo_uri: 'https://x402-doctor.fizzl.eu/icon.png' },
    apis: [{ type: 'openapi', url: 'https://x402-doctor.fizzl.eu/openapi.json', description: 'd' }],
  });
});
