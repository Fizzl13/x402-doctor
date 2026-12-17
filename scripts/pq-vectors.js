// Writes test/vectors/pq-receipt-v1.json: a fixed, reproducible example of a Doctor receipt with its post-quantum
// cosignature (lib/pq-cosign.js), for other verifiers (Agent OS) to put in their CI. Test seed only, never a real key.
//   node scripts/pq-vectors.js            write the file
//   node scripts/pq-vectors.js --check    exit 1 when the file differs from what this code makes
const fs = require('node:fs');
const path = require('node:path');
const { privateKeyToAccount } = require('viem/accounts');
const { canonicalJson, sha256 } = require('../lib/receipt');
const { createPqSigner, DOMAIN_PREFIX, signingBytes } = require('../lib/pq-cosign');

const OUT = path.join(__dirname, '..', 'test', 'vectors', 'pq-receipt-v1.json');
const TEST_SEED = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('hex'); // 000102…1f
const TEST_EVM_KEY = `0x${'11'.repeat(32)}`;

async function build() {
  const pq = createPqSigner({ PQ_SIGNER_SEED: TEST_SEED }, { label: 'x402-doctor' });
  const account = privateKeyToAccount(TEST_EVM_KEY);
  const body = { verdict: 'go', endpoint: 'https://api.example.com/paid', reasons: [], recommended_option: { network: 'eip155:8453', amount: '10000' } };
  const receipt = { request_id: '00000000-0000-4000-8000-000000000001', route: 'GET /api/v1/preflight', input_sha256: sha256(canonicalJson({ route: 'GET /api/v1/preflight', input: { url: 'https://api.example.com/paid' } })), signed_at: '2026-12-17T00:00:00.000Z', signer: account.address, algorithm: 'eip191-canonical-json-v1' };
  const message = canonicalJson({ ...body, receipt });
  const signature = await account.signMessage({ message });
  const payloadDigest = sha256(message);
  const cosignature = pq.cosign(payloadDigest, { signedAt: '2026-12-17T00:00:00.000Z', deterministic: true });
  const tampered = { ...cosignature, classicalPayloadDigest: sha256(`${message} `) };
  return {
    name: 'fizzl pq receipt cosignature v1',
    format: 'agent-os pq-hybrid-v1, attestation-artifact domain (verifyPqArtifactCosignature)',
    note: 'Test keys only. ML-DSA-65 signed deterministically (FIPS 204, no extra entropy) so the bytes are reproducible; live receipts use hedged signing.',
    test_seed_hex: TEST_SEED,
    key_derivation: 'ML-DSA-65 keygen(SHA-256(UTF-8("x402-doctor pq signer v1:") || seed bytes))',
    public_key_base64url: pq.publicKeyBase64Url,
    key_id: pq.keyId,
    domain_prefix: DOMAIN_PREFIX,
    response: { ...body, receipt: { ...receipt, signature, pq_cosignature: cosignature } },
    classical_message: message,
    payload_digest: payloadDigest,
    signing_input_utf8: signingBytes(payloadDigest).toString('utf8'),
    expected: { classical_signer: account.address, pq_valid: true },
    negative: [
      { case: 'digest binding changed', pq_cosignature: tampered, expect: 'PQ_DIGEST_BINDING_MISMATCH' },
      { case: 'body changed after signing (verdict go -> no_go)', change: { verdict: 'no_go' }, expect: 'classical signature fails first' },
    ],
  };
}

if (require.main === module) {
  build().then((v) => {
    const text = `${JSON.stringify(v, null, 2)}\n`;
    if (process.argv.includes('--check')) {
      const same = fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8') === text;
      console.log(same ? 'vectors up to date' : 'vectors differ');
      process.exit(same ? 0 : 1);
    }
    fs.writeFileSync(OUT, text);
    console.log(`wrote ${OUT}`);
  });
}

module.exports = { build, TEST_SEED };
