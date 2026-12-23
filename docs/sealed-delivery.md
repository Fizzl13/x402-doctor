# x402 extension: `sealed-delivery` (v1, draft)

The paid answer, encrypted to a key only the buyer holds, with a post-quantum KEM.

Status: draft by Fizzl, live on x402 Doctor's paid checks (`x402-doctor.fizzl.eu`, `GET /api/v1/` `diagnose`, `fix`, `preflight`, `preflight/batch`, `preflight/deep`, `delivery-check` and `payer-cluster`; not on its credit packs and passes, whose 402 doesn't offer it); Fizzl Pay (`buy.fizzl.eu/v1/pay`) passes it on. Not part of the x402 specification.

## Why

TLS protects an x402 answer on the wire, but it ends at every proxy, CDN, API gateway, reseller and log the answer passes. A TLS session recorded today with a classical key exchange can also be decrypted later by whoever gets a large quantum computer ("harvest now, decrypt later"). x402 sells answers to agents, often through intermediaries; the answer is the product.

With `sealed-delivery` the buyer sends a fresh public key with the request, and the seller encrypts the paid answer to it. Whoever only sees the traffic or its logs can't read it, wherever it travels, as long as either ML-KEM-768 or X25519 holds. Someone who changes the request on the way is found out afterwards (see [Which key](#which-key-it-was-sealed-to-sealed_to)).

## What it does not do

- **It does not say who sealed the answer.** The public key is in the request, so anyone who sees it can seal something to it. Who answered is what a signature inside the answer says. On x402 Doctor that is the signed receipt in the body (add `?pq=1` for the ML-DSA-65 cosignature). Open first, then verify the receipt.
- **It does not stop someone who changes the request.** A proxy that replaces the buyer's key with its own can open the answer and seal it again to the buyer's key. It can't hide that: see [Which key](#which-key-it-was-sealed-to-sealed_to).
- It does not hide the request, the 402, the payment or the `PAYMENT-RESPONSE` header. Errors (4xx and 5xx) are not sealed either: they carry no paid content.
- It does not replace TLS. Use both.

## Algorithms

| Part | Choice |
|---|---|
| KEM | X-Wing: ML-KEM-768 + X25519 ([draft-connolly-cfrg-xwing-kem](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/)). Public key 1216 bytes, encapsulation 1120 bytes, shared secret 32 bytes. |
| KDF | HKDF-SHA256, salt empty, info `"x402-sealed-delivery:v1 AES-256-GCM"` (UTF-8), 32 bytes out |
| AEAD | AES-256-GCM, 12-byte nonce, 16-byte tag appended to the ciphertext |

Fizzl's implementation uses `ml_kem768_x25519` from `@noble/post-quantum`. Its keygen, encapsulate and decapsulate match the three test vectors in the X-Wing draft byte for byte (checked 18 Dec 2026).

## Declaration in the 402

```json
"extensions": {
  "sealed-delivery": {
    "info": { "version": 1, "kem": "X-Wing", "aead": "AES-256-GCM", "kdf": "HKDF-SHA256", "header": "X-Sealed-Delivery", "spec": "<this document>" },
    "schema": { "type": "object" }
  }
}
```

A client that does not know the extension ignores it and gets the plain answer, as before.

## Request

The buyer makes a new X-Wing key pair for each purchase and sends the public key, base64url without padding (1622 characters), on the request that carries the payment:

```
X-Sealed-Delivery: <base64url X-Wing public key>
```

The seller checks the key **before** it asks for or takes payment. Its length is not enough: 1216 bytes can still hold ML-KEM numbers above the modulus or an X25519 point of low order, and then the encapsulation fails. So the seller checks both (FIPS 203's modulus check, and that X25519 with the point isn't all zeros), or tries one encapsulation. A malformed key, or any key while the seller has sealing turned off, is a `400`, so nobody pays for an answer they could not open or would get in the clear:

```json
{ "error": "invalid_sealed_delivery_key", "message": "…" }
{ "error": "sealed_delivery_off", "message": "…" }
```

## Response

Every `2xx` answer to the paid request comes sealed, as `Content-Type: application/x402-sealed+json`, with nothing next to `sealed`. That includes a `202` that only says where to fetch the result: that address is worth as much as the answer.

```json
{
  "sealed": {
    "v": 1, "kem": "X-Wing", "aead": "AES-256-GCM", "kdf": "HKDF-SHA256",
    "type": "application/json",
    "enc": "<base64url, 1120 bytes>",
    "nonce": "<base64url, 12 bytes>",
    "ct": "<base64url, ciphertext || 16-byte tag>"
  }
}
```

`type` is the media type of the plaintext. The seal doesn't cover it, so whoever carries the answer can change it: check `sealed_to` whatever `type` says. The response also has `Vary: X-Sealed-Delivery` and `Cache-Control: no-store`.

## What the answer is bound to (AAD)

The AEAD's associated data is this UTF-8 string, four lines joined by `\n`:

```
x402-sealed-delivery:v1
<METHOD, upper case>
<request target: path and query exactly as sent, e.g. /api/v1/diagnose?url=https%3A%2F%2Fexample.com (a query that is only "?" counts too)>
<lowercase hex SHA-256 of the PAYMENT-SIGNATURE header value as sent (else X-PAYMENT), or "-" when the call was paid another way>
```

The host is left out because one service can answer on several names. A sealed answer moved to another request or another payment does not open.

## Which key it was sealed to (`sealed_to`)

Before signing and sealing, the seller adds the lowercase hex SHA-256 of the public key bytes to the answer:

```json
{ "…": "the answer", "sealed_to": "<hex SHA-256 of the 1216-byte public key>", "receipt": { "…": "signs all of it" } }
```

The buyer opens the answer, verifies the seller's signature, and compares `sealed_to` with its own key. Another value means that someone on the way put in another key and has read the answer. Without a signature that covers it, `sealed_to` says nothing.

## Through a service that pays for the buyer

An agent can buy through a service that pays the seller itself (Fizzl Pay, a gateway, a marketplace). The agent sends its key to that service, which sends it on to the seller in the same header and passes the sealed answer back as it is. The seller binds the answer to the payment it saw, and that is the service's payment, not the agent's. So the service adds what the agent needs for the AAD:

```json
{
  "answer": { "sealed": { "…": "as above" } },
  "sealed_for": { "method": "GET", "target": "/api/v1/diagnose?url=…", "payment_sha256": "<the last line's hash: SHA-256 of the payment header the seller saw>" }
}
```

After a redirect, `target` is the one the seller that answered saw. `"redirected": true` is there when a `POST` was redirected: a `302` or `303` turns it into a `GET`, a `307` or `308` doesn't, so the agent opens with `POST` and, if that fails, with `GET`.

A service should refuse before any payment when the seller's 402 doesn't declare the extension, and never hand over an unsealed answer to an agent that sent a key. It can only check that an answer is sealed, not what is in it: whether the answer is worth its price is for the agent to judge, after opening. `sealed_to` tells the agent whether the service passed on its key or one of its own.

On Fizzl Pay: `400` for a malformed key, `422` for a seller that doesn't offer it, `502` when the seller then answers unsealed or with more than 1 MB; nothing is charged in any of these. After such a `502` Fizzl Pay doesn't pay that seller for a sealed answer for six hours (`409`), whoever asks; plain calls go on. So one buyer who asks a seller for a sealed answer over 1 MB stops Fizzl Pay's sealed calls to that seller for everyone for that time. The delivery record holds the hash of the sealed answer.

## Steps

Seller:

1. `(enc, ss) = X-Wing.Encapsulate(pk)`
2. `key = HKDF-SHA256(ikm = ss, salt = "", info = "x402-sealed-delivery:v1 AES-256-GCM", L = 32)`
3. `nonce` = 12 random bytes
4. `ct = AES-256-GCM.Seal(key, nonce, plaintext, aad)` (tag appended)

Buyer: `ss = X-Wing.Decapsulate(enc, sk)`, the same `key`, then `AES-256-GCM.Open`. Anything that fails (wrong key, a changed `enc`, `nonce` or `ct`, another request, an unknown `v`, `kem`, `aead` or `kdf`) is an error, never a partial answer.

## Retries

A seller that replays stored answers for retried payments (x402's `payment-identifier`) must treat the sealing key as part of the request: a retry with another key, or none, does not get the answer sealed to the first key. x402 Doctor and Fizzl Pay refuse such a retry with a 409 before anything is charged.

## Test vector

[`test/fixtures/sealed-delivery-v1.json`](../test/fixtures/sealed-delivery-v1.json): fixed key-generation seed, encapsulation seed and nonce (for the vector only; real sealing uses fresh randomness), the request, the AAD, the plaintext and the expected envelope.

## Use from Node

```js
const { createSealedRequest, requestTarget } = require('./lib/sealed-delivery');
const buyer = createSealedRequest();                  // a fresh key for this purchase
const res = await paidFetch(url, { headers: buyer.headers });
const answer = buyer.open(await res.json(), { target: requestTarget(url), paymentHeader }); // Node 24; Node 22 sends "/d?" as "/d"
// then verify the receipt inside `answer`; open() already refuses an answer that names another key in sealed_to
```

`paymentHeader` is the `PAYMENT-SIGNATURE` value your x402 client sent (or `null` for credits, the vault or a partner key).

Through Fizzl Pay:

```js
const res = await paidFetch(`https://buy.fizzl.eu/v1/pay?url=${encodeURIComponent(url)}`, { method: 'POST', headers: buyer.headers });
const out = await res.json();
const { payment_sha256: paymentSha256, ...request } = out.sealed_for;
const answer = buyer.open(out.answer, { ...request, paymentSha256 });
```

## Turning it off

`SEALED_DELIVERY=off` removes the declaration from the 402 and answers a request that carries the header with `400 sealed_delivery_off`.
