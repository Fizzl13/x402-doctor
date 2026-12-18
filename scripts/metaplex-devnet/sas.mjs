// A public record of one x402 purchase: a Solana Attestation Service (SAS) attestation, written only after the
// payment was read back from the chain and the seller's answer was checked.
//
// The issuer (a Fizzl credential) owns one schema, "x402-purchase" v1. Each attestation's nonce is
// sha256(payment tx signature), so anyone who has the payment can find its attestation (deriveAttestationPda), and
// the same payment can never be attested twice. Devnet only here: delegate.mjs mode `attest` drives it.
import crypto from 'node:crypto';
import {
  address, appendTransactionMessageInstructions, createKeyPairSignerFromBytes, createSolanaRpc, createTransactionMessage,
  getAddressDecoder, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners, getSignatureFromTransaction,
} from '@solana/kit';
import {
  deriveAttestationPda, deriveCredentialPda, deriveSchemaPda, deserializeAttestationData, fetchAttestation,
  fetchMaybeAttestation, fetchMaybeCredential, fetchMaybeSchema, fetchSchema, getChangeSchemaVersionInstruction, getCreateAttestationInstruction,
  getCreateCredentialInstruction, getCreateSchemaInstruction, serializeAttestationData,
} from 'sas-lib';

export const CREDENTIAL_NAME = 'Fizzl';
export const SCHEMA_NAME = 'x402-purchase';
export const SCHEMA_VERSION = 1;
export const SCHEMA_DESCRIPTION = 'One x402 purchase by an AI agent: the payment as read back from the chain, and whether the seller delivered.';
// SAS compact layout codes: 1 u16, 3 u64, 8 i64, 10 bool, 12 String.
export const FIELDS = [
  ['payment_tx', 12], ['network', 12], ['agent_wallet', 12], ['seller', 12], ['mint', 12], ['amount', 3],
  ['resource', 12], ['delivered', 10], ['http_status', 1], ['response_sha256', 12], ['checked_at', 8],
];

// x402-purchase v2: the v1 fields plus a post-quantum binding (lib/sas-pq.js): pq_key_id and pq, both hex strings.
export const SCHEMA_VERSION_PQ = 2;
export const FIELDS_V2 = [...FIELDS, ['pq_key_id', 12], ['pq', 12]];

export const nonceFor = (paymentTx) => getAddressDecoder().decode(crypto.createHash('sha256').update(String(paymentTx)).digest());

export function createSas({ rpcUrl }) {
  const rpc = createSolanaRpc(rpcUrl);

  // Send one transaction and wait for it (polling: no websocket needed).
  async function send(feePayer, instructions) {
    const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const signed = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(signed);
    await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
    for (let i = 0; i < 40; i++) {
      const { value: [st] } = await rpc.getSignatureStatuses([signature]).send();
      if (st?.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(st.err, (k, v) => (typeof v === 'bigint' ? String(v) : v))}`);
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return signature;
      await new Promise((done) => setTimeout(done, 1500));
    }
    throw new Error(`transaction ${signature} not confirmed in time`);
  }

  // The Fizzl credential and the purchase schema, created once (both are PDAs of the issuer key).
  async function setup({ payer, issuer, version = SCHEMA_VERSION, fields = FIELDS, description = SCHEMA_DESCRIPTION }) {
    const [credential] = await deriveCredentialPda({ authority: issuer.address, name: CREDENTIAL_NAME });
    const [schema] = await deriveSchemaPda({ credential, name: SCHEMA_NAME, version });
    const made = [];
    if (!(await fetchMaybeCredential(rpc, credential)).exists) {
      made.push(['credential', await send(payer, [getCreateCredentialInstruction({ payer, credential, authority: issuer, name: CREDENTIAL_NAME, signers: [issuer.address] })])]);
    }
    if (version > 1 && !(await fetchMaybeSchema(rpc, schema)).exists) {
      // A later version is made from the one before it (SAS ChangeSchemaVersion); CreateSchema only makes version 1.
      // It takes the new layout and field names only: name and description stay those of version 1.
      const [existingSchema] = await deriveSchemaPda({ credential, name: SCHEMA_NAME, version: version - 1 });
      if (!(await fetchMaybeSchema(rpc, existingSchema)).exists) throw new Error(`schema v${version - 1} does not exist: make it first`);
      made.push([`schema v${version}`, await send(payer, [getChangeSchemaVersionInstruction({
        payer, authority: issuer, credential, existingSchema, newSchema: schema,
        layout: Uint8Array.from(fields.map(([, code]) => code)), fieldNames: fields.map(([name]) => name),
      })])]);
    }
    if (!(await fetchMaybeSchema(rpc, schema)).exists) {
      made.push(['schema', await send(payer, [getCreateSchemaInstruction({
        payer, authority: issuer, credential, schema, name: SCHEMA_NAME, description,
        layout: Uint8Array.from(fields.map(([, code]) => code)), fieldNames: fields.map(([name]) => name),
      })])]);
    }
    return { credential, schema, made };
  }

  // Write the attestation for a checked purchase. Refuses when one already exists for this payment.
  async function attest({ payer, issuer, credential, schema, purchase }) {
    const nonce = nonceFor(purchase.payment_tx);
    const [attestation] = await deriveAttestationPda({ credential, schema, nonce });
    if ((await fetchMaybeAttestation(rpc, attestation)).exists) return { attestation, existed: true };
    const schemaAccount = await fetchSchema(rpc, schema);
    const data = serializeAttestationData(schemaAccount.data, purchase);
    const signature = await send(payer, [getCreateAttestationInstruction({
      payer, authority: issuer, credential, schema, attestation, nonce, data, expiry: 0,
    })]);
    return { attestation, signature, existed: false };
  }

  // Read an attestation back from the chain and decode it with its schema.
  async function read(attestation) {
    const account = await fetchAttestation(rpc, address(attestation));
    const schemaAccount = await fetchSchema(rpc, account.data.schema);
    return {
      signer: account.data.signer, credential: account.data.credential, schema: account.data.schema,
      data: deserializeAttestationData(schemaAccount.data, Uint8Array.from(account.data.data)),
    };
  }

  return { rpc, send, setup, attest, read };
}

export const keyPairSigner = (secretKey) => createKeyPairSignerFromBytes(Uint8Array.from(secretKey));

// Find the agent's payment in a settled transaction: a transferChecked (Core moves it out of ExecuteV1 as an inner
// instruction) from the agent wallet to the seller's token account, of exactly this mint and amount.
export async function readPayment({ rpcUrl, signature, mint, agentWallet, sellerAta, amount }) {
  for (let i = 0; i < 20; i++) {
    const res = await fetch(rpcUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }] }),
    }).then((r) => r.json());
    const tx = res.result;
    if (tx) {
      if (tx.meta?.err) return { ok: false, reason: 'transaction_failed' };
      const all = [...tx.transaction.message.instructions, ...(tx.meta.innerInstructions || []).flatMap((x) => x.instructions)];
      const hit = all.find((ix) => ix.parsed?.type === 'transferChecked'
        && ix.parsed.info.mint === mint && ix.parsed.info.authority === agentWallet
        && ix.parsed.info.destination === sellerAta && ix.parsed.info.tokenAmount.amount === String(amount));
      return hit ? { ok: true, slot: tx.slot, blockTime: tx.blockTime } : { ok: false, reason: 'no_matching_transfer' };
    }
    await new Promise((done) => setTimeout(done, 2000));
  }
  return { ok: false, reason: 'not_found' };
}
