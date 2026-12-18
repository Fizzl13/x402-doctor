// Fizzl Buy's on-chain record of sellers, end to end on devnet (lib/buy/onchain-record.js).
//
//   node onchain-record.mjs           write two x402-purchase records on devnet for two test sellers, then pick
//   node onchain-record.mjs --check   only read the record and pick (writes nothing)
//
// The two sellers are test hosts under the reserved .test domain, so no real seller is named:
//   no-delivery.test  was paid twice and did not deliver (delivered false)
//   delivers.test     was paid and delivered
// The records name Base Sepolia (eip155:84532) as the network the inkoper paid on, and the record is read for that
// network (BUY_ONCHAIN_NETWORK), as Fizzl Buy reads eip155:8453 on mainnet.
// Then the inkoper's candidate list (lib/buy/search.js, with a stand-in catalog search that ranks no-delivery.test
// first) is built with the record read back from devnet: no-delivery.test is held back and not paid; delivers.test
// is the pick. The records are written by the devnet Fizzl issuer (.devnet-exec/issuer.json, git-ignored).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { deriveCredentialPda, deriveSchemaPda } from 'sas-lib';
import { createSas, keyPairSigner, CREDENTIAL_NAME, SCHEMA_NAME, SCHEMA_VERSION } from './sas.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../package.json'));
const { createOnchainRecord } = require('./lib/buy/onchain-record');
const { candidatesFor } = require('./lib/buy/search');

const RPC = process.env.SAS_RPC_URL || 'https://api.devnet.solana.com';
const KEYS = path.join(here, '.devnet-exec');
const check = process.argv.includes('--check');
const issuerAddress = '9qusQPPPxSg49RPoRoVRQzbaTm6Df3B9xmgt6gvMDSCL'; // the devnet Fizzl issuer (x402-doctor#746)
const loadKey = (name) => {
  const bytes = JSON.parse(fs.readFileSync(path.join(KEYS, name), 'utf8'));
  return keyPairSigner(bytes).finally(() => bytes.fill(0));
};

// Test purchases. payment_tx is a label, not a real transaction: these sellers don't exist.
const DEMO = [
  { host: 'no-delivery.test', delivered: false, http_status: 500, n: '' },
  { host: 'no-delivery.test', delivered: false, http_status: 502, n: 'b' },
  { host: 'delivers.test', delivered: true, http_status: 200, n: '' },
];
const HOSTS = [...new Set(DEMO.map((d) => d.host))];
const purchaseFor = ({ host, delivered, http_status, n }) => ({
  payment_tx: `devnet-demo:${host}:2026-12-18${n}`,
  network: 'eip155:84532',
  agent_wallet: 'devnet-demo-inkoper',
  seller: host,
  mint: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  amount: 2000n,
  resource: `https://${host}/weather`,
  delivered,
  http_status,
  response_sha256: '0'.repeat(64),
  checked_at: BigInt(Math.floor(Date.now() / 1000)),
});

const sas = createSas({ rpcUrl: RPC });
const [credential] = await deriveCredentialPda({ authority: issuerAddress, name: CREDENTIAL_NAME });
const [schema] = await deriveSchemaPda({ credential, name: SCHEMA_NAME, version: SCHEMA_VERSION });
console.log(`credential ${credential}\nschema     ${schema} (x402-purchase v${SCHEMA_VERSION})`);

if (!check) {
  const issuer = await loadKey('issuer.json');
  const payer = await loadKey('fee-payer.json');
  if (issuer.address !== issuerAddress) throw new Error('.devnet-exec/issuer.json is not the devnet Fizzl issuer');
  for (const d of DEMO) {
    const r = await sas.attest({ payer, issuer, credential, schema, purchase: purchaseFor(d) });
    console.log(`${d.host.padEnd(17)} delivered ${String(d.delivered).padEnd(5)} ${r.existed ? `exists ${r.attestation}` : `attested ${r.attestation}\n                  tx https://explorer.solana.com/tx/${r.signature}?cluster=devnet`}`);
  }
}

// Read back from devnet, as Fizzl Buy does with BUY_ONCHAIN_RECORD=on (no v2 read: SAS_SCHEMA_PQ=off keeps it to one call).
const record = await createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on', SAS_CLUSTER: 'devnet', SAS_RPC_URL: RPC, SAS_SCHEMA_PQ: 'off', BUY_ONCHAIN_NETWORK: 'eip155:84532' }, timeoutMs: 30000 }).load();
if (record.error) throw new Error(`record not read: ${record.error}`);
for (const h of HOSTS) console.log(`record ${h.padEnd(17)} ${JSON.stringify(record.record(h))}${record.held(h) ? `  HELD: ${record.held(h)}` : ''}`);

// The catalog search ranks no-delivery.test first; the record decides.
const catalog = [
  { url: 'https://no-delivery.test/weather', description: 'weather', method: 'GET', prices: [{ network: 'Base', usd: 0.002 }], relevance: 1, record: { days: 30, payableDays: 30, ratio: 1 } },
  { url: 'https://delivers.test/weather', description: 'weather', method: 'GET', prices: [{ network: 'Base', usd: 0.002 }], relevance: 0.95, record: { days: 30, payableDays: 30, ratio: 1 } },
];
const candidates = await candidatesFor('weather in Amsterdam', { capUsd: 0.01, fetch: async () => Response.json({ results: catalog }), onchain: record });
const pick = candidates.find((c) => !c.held);
console.log(`\npick       ${pick?.url} ${pick?.onchain ? JSON.stringify(pick.onchain) : ''}`);
for (const c of candidates.filter((x) => x.held)) console.log(`held back  ${c.url}: ${c.held}`);
if (pick?.url !== 'https://delivers.test/weather') { console.log('UNEXPECTED: the held seller was picked'); process.exit(1); }
console.log('OK: the seller that took the money without delivering is not paid again.');
