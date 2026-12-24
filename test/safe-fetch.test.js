// Which addresses the Doctor never connects to (lib/safe-fetch.js), whoever asks for them: the same list as presign-guard's.
const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const { isPrivateIp, guardedLookup, createSafeFetch } = require('../lib/safe-fetch');

const INWARD = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '192.0.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.1', '192.88.99.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '0.0.0.0',
  '::', '::1', 'fd00::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::127.0.0.1', '::ffff:0:127.0.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1',
  '100::1', '2001::1', '2001:20::1', '2001:db8::1', '2002:7f00:1::1', '3fff::1', '5f00::1', 'not an address'];
const PUBLIC = ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '2a00:1450:4001::1', '2001:4860:4860::8888', '::ffff:8.8.8.8'];

test('only the public internet: no private, reserved or tunnel address in any notation', async () => {
  for (const ip of INWARD) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of PUBLIC) assert.equal(isPrivateIp(ip), false, ip);
  const get = createSafeFetch();
  for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'http://[::127.0.0.1]/', 'http://[2002:7f00:1::1]/', 'http://localhost/', 'http://a.internal/']) await assert.rejects(get(url), (err) => err.code === 'EBLOCKED', url);
});

test('a name is refused when any of its addresses points inward', async (t) => {
  let list;
  t.mock.method(dns, 'lookup', (_host, _options, cb) => cb(null, list));
  const look = (options) => new Promise((ok) => guardedLookup('seller.example', options, (err, ...found) => ok(err ? err.code : found)));
  list = [{ address: '1.1.1.1', family: 4 }, { address: '2002:7f00:1::1', family: 6 }];
  assert.equal(await look({}), 'EBLOCKED');
  assert.equal(await look({ all: true }), 'EBLOCKED');
  list = [{ address: '1.1.1.1', family: 4 }];
  assert.deepEqual(await look({}), ['1.1.1.1', 4]);
});
