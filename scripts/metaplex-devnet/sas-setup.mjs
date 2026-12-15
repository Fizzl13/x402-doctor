// Create Fizzl's SAS issuer on mainnet (or any cluster): the "Fizzl" credential and its "x402-purchase" v1 schema.
// Run once, by the key's owner, on their own machine. The key never leaves that machine and is never printed.
//
//   node sas-setup.mjs <issuer-key.json>            check only: issuer address, balance, the two addresses, sends nothing
//   node sas-setup.mjs <issuer-key.json> --create   create what is missing (two transactions, ~0.01 SOL of rent in all)
//
// <issuer-key.json> is a Solana keypair file (a JSON array of 64 bytes, as `solana-keygen new -o` writes it).
// SAS_RPC_URL picks the cluster (default mainnet-beta). Both accounts are PDAs of the issuer key, so a second run
// finds them and creates nothing. At the end it prints the env lines for Render; SAS_ISSUER_KEY is the file's
// contents, which the owner pastes into Render himself.
import fs from 'node:fs';
import { createSas, keyPairSigner, CREDENTIAL_NAME, SCHEMA_NAME, SCHEMA_VERSION } from './sas.mjs';
import { deriveCredentialPda, deriveSchemaPda, fetchMaybeCredential, fetchMaybeSchema } from 'sas-lib';

const MIN_LAMPORTS = 20_000_000n; // 0.02 SOL: two accounts' rent plus fees, with room to spare

const [keyFile, flag] = process.argv.slice(2);
if (!keyFile || (flag && flag !== '--create')) {
  console.error('usage: node sas-setup.mjs <issuer-key.json> [--create]');
  process.exit(2);
}
const rpcUrl = process.env.SAS_RPC_URL || 'https://api.mainnet-beta.solana.com';
const cluster = /devnet/.test(rpcUrl) ? 'devnet' : /testnet/.test(rpcUrl) ? 'testnet' : 'mainnet';

let bytes;
try {
  bytes = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
} catch {
  console.error(`cannot read ${keyFile} as JSON`);
  process.exit(2);
}
if (!Array.isArray(bytes) || bytes.length !== 64) {
  console.error(`${keyFile} is not a Solana keypair file (a JSON array of 64 bytes)`);
  process.exit(2);
}
const issuer = await keyPairSigner(bytes);
bytes.fill(0);

const sas = createSas({ rpcUrl });
const [credential] = await deriveCredentialPda({ authority: issuer.address, name: CREDENTIAL_NAME });
const [schema] = await deriveSchemaPda({ credential, name: SCHEMA_NAME, version: SCHEMA_VERSION });
const { value: lamports } = await sas.rpc.getBalance(issuer.address).send();
const hasCredential = (await fetchMaybeCredential(sas.rpc, credential)).exists;
const hasSchema = (await fetchMaybeSchema(sas.rpc, schema)).exists;

console.log(`cluster     ${cluster} (${rpcUrl})`);
console.log(`issuer      ${issuer.address}  balance ${Number(lamports) / 1e9} SOL`);
console.log(`credential  ${credential}  ${hasCredential ? 'exists' : 'missing'}`);
console.log(`schema      ${schema}  ${hasSchema ? 'exists' : 'missing'}`);

if (!hasCredential || !hasSchema) {
  if (flag !== '--create') {
    console.log('\nNothing sent. Run again with --create to create the missing account(s).');
    process.exit(0);
  }
  if (lamports < MIN_LAMPORTS) {
    console.error(`\nThe issuer needs at least ${Number(MIN_LAMPORTS) / 1e9} SOL; send some to ${issuer.address} first.`);
    process.exit(1);
  }
  const { made } = await sas.setup({ payer: issuer, issuer });
  for (const [what, signature] of made) console.log(`created ${what}: https://explorer.solana.com/tx/${signature}${cluster === 'mainnet' ? '' : `?cluster=${cluster}`}`);
}

console.log(`
Render env (x402-doctor, reads the record):
  SAS_CLUSTER=${cluster}
  SAS_RPC_URL=${rpcUrl}
  SAS_CREDENTIAL=${credential}
  SAS_SCHEMA=${schema}

Render env (Fizzl Buy, writes the record; off until SAS_ATTEST=on):
  SAS_ATTEST=on
  SAS_RPC_URL=${rpcUrl}
  SAS_CREDENTIAL=${credential}
  SAS_SCHEMA=${schema}
  SAS_ISSUER_KEY=<the contents of ${keyFile}: paste it yourself>
  SAS_ATTEST_DAILY_MAX=50`);
