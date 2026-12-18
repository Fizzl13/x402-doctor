// Devnet: a post-quantum bound purchase record on the Solana Attestation Service (x402-purchase v2, lib/sas-pq.js).
//
// It takes the newest x402-purchase v1 attestation of the Fizzl credential on devnet (a real, checked devnet
// purchase), signs its v1 fields with ML-DSA-65 (FIPS 204), and writes the same record under schema v2 with two more
// fields: pq_key_id and pq (SHA-256 of the record digest and the signature). The ML-DSA-65 envelope goes to
// pq-attestations/<attestation>.json, published next to the code. Then it reads the v2 record back from the chain and
// verifies it with the envelope alone (no Ed25519 involved).
//
//   node sas-pq.mjs           create the v2 schema if missing, attest, read back, verify
//   node sas-pq.mjs --check   read and verify the attestations already published, send nothing
//
// Keys: the throwaway devnet issuer and fee payer in .devnet-exec/ (git-ignored, never printed), and a throwaway
// devnet ML-DSA-65 seed in .devnet-exec/pq-seed.hex (made on first run). On mainnet the record would be signed by the
// buy server's own PQ key (PQ_SIGNER_SEED), published at buy.fizzl.eu/.well-known/fizzl-pq-keys.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { deriveCredentialPda, deriveSchemaPda } from 'sas-lib';
import { createSas, keyPairSigner, CREDENTIAL_NAME, SCHEMA_NAME, SCHEMA_VERSION, SCHEMA_VERSION_PQ, FIELDS_V2 } from './sas.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../package.json'));
const { createPqSigner } = require('./lib/pq-cosign');
const { pqFieldsFor, verifyPqRecord, FIELDS_V1, FIELDS_V2: FIELDS_V2_LIB } = require('./lib/sas-pq');
const { readAttestations, nonceFor } = require('./lib/sas-reputation');

const RPC = process.env.SAS_RPC_URL || 'https://api.devnet.solana.com';
const KEYS = path.join(here, '.devnet-exec');
const OUT = path.join(here, 'pq-attestations');
const check = process.argv.includes('--check');
// The ML-DSA-65 key ids the Fizzl issuer stands behind (pq-attestations/trusted-keys.json). --check trusts only these:
// a record signed by any other key fails, however valid its signature.
const TRUSTED = JSON.parse(fs.readFileSync(path.join(OUT, 'trusted-keys.json'), 'utf8')).keys.map((k) => k.key_id);

const loadKey = (name) => {
  const bytes = JSON.parse(fs.readFileSync(path.join(KEYS, name), 'utf8'));
  return keyPairSigner(bytes).finally(() => bytes.fill(0));
};
if (FIELDS_V2.map(([n]) => n).join() !== FIELDS_V2_LIB.map(([n]) => n).join()) throw new Error('sas.mjs FIELDS_V2 and lib/sas-pq.js FIELDS_V2 differ');

const sas = createSas({ rpcUrl: RPC });
const issuerAddress = '9qusQPPPxSg49RPoRoVRQzbaTm6Df3B9xmgt6gvMDSCL'; // the devnet Fizzl issuer (x402-doctor#746)
const [credential] = await deriveCredentialPda({ authority: issuerAddress, name: CREDENTIAL_NAME });
const [schemaV1] = await deriveSchemaPda({ credential, name: SCHEMA_NAME, version: SCHEMA_VERSION });
const [schemaV2] = await deriveSchemaPda({ credential, name: SCHEMA_NAME, version: SCHEMA_VERSION_PQ });
console.log(`credential ${credential}\nschema v1  ${schemaV1}\nschema v2  ${schemaV2}`);

async function verifyPublished() {
  const records = await readAttestations({ rpcUrl: RPC, credential, schema: schemaV2, fields: FIELDS_V2_LIB });
  let ok = 0;
  for (const r of records) {
    const file = path.join(OUT, `${r.address}.json`);
    if (!fs.existsSync(file)) { console.log(`${r.address}  no published envelope`); continue; }
    const { envelope } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const v = verifyPqRecord(r, envelope, { trustedKeyIds: TRUSTED, nonceFor });
    console.log(`${r.address}  ${v.valid ? `PQ VALID (ML-DSA-65, key ${v.key_id.slice(0, 16)}…)` : `INVALID ${v.code}: ${v.reason}`}`);
    if (v.valid) ok += 1;
  }
  return { records: records.length, ok };
}

if (!check) {
  const issuer = await loadKey('issuer.json');
  const payer = await loadKey('fee-payer.json');
  if (issuer.address !== issuerAddress) throw new Error('.devnet-exec/issuer.json is not the devnet Fizzl issuer');
  const seedFile = path.join(KEYS, 'pq-seed.hex');
  if (!fs.existsSync(seedFile)) fs.writeFileSync(seedFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  const signer = createPqSigner({ PQ_SIGNER_SEED: fs.readFileSync(seedFile, 'utf8').trim() }, { label: 'fizzl-sas-devnet' });

  const { made } = await sas.setup({ payer, issuer, version: SCHEMA_VERSION_PQ, fields: FIELDS_V2 });
  for (const [what, sig] of made) console.log(`created ${what}: https://explorer.solana.com/tx/${sig}?cluster=devnet`);

  const v1 = (await readAttestations({ rpcUrl: RPC, credential, schema: schemaV1 })).sort((a, b) => b.checked_at - a.checked_at);
  if (!v1.length) throw new Error('no x402-purchase v1 attestation on devnet to bind');
  const src = v1[0];
  const purchase = Object.fromEntries(FIELDS_V1.map(([name]) => [name, src[name]]));
  const { fields, envelope, digest } = pqFieldsFor(purchase, signer);
  console.log(`source v1  ${src.address} (payment ${src.payment_tx.slice(0, 16)}…, ${src.seller})\ndigest     ${digest}\npq_key_id  ${fields.pq_key_id}\npq         ${fields.pq}`);

  const record = { ...purchase, ...fields, amount: BigInt(purchase.amount), checked_at: BigInt(purchase.checked_at) };
  const res = await sas.attest({ payer, issuer, credential, schema: schemaV2, purchase: record });
  console.log(res.existed ? `v2 record exists: ${res.attestation}` : `attested v2: ${res.attestation}\ntx https://explorer.solana.com/tx/${res.signature}?cluster=devnet`);
  if (!res.existed) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, `${res.attestation}.json`), `${JSON.stringify({
      cluster: 'devnet', attestation: res.attestation, credential, schema: schemaV2, source_v1: src.address,
      record_digest: digest, envelope, how: 'record_digest = SHA-256 of the record\'s v1 fields in borsh order (lib/sas-pq.js recordDigest); the ML-DSA-65 signature is over "agent-os-pq-attestation-v1:" + record_digest; the on-chain pq field = SHA-256(record_digest bytes || signature bytes). Check: node scripts/metaplex-devnet/sas-pq.mjs --check',
    }, null, 2)}\n`);
  }
}

const { records, ok } = await verifyPublished();
console.log(`v2 records on devnet: ${records}, post-quantum valid: ${ok}`);
