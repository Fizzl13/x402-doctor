'use strict';

// lib/token-controls.js: what a Solana token's issuer can still do after a payment settles.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readTokenControls, describeTokenControls, tokenAclMintConfig, TOKEN_2022_PROGRAM } = require('../lib/token-controls');

const mintValue = (owner, info) => ({ owner, data: { parsed: { type: 'mint', info } } });
// PayPal USD on Solana mainnet, as getAccountInfo(jsonParsed) returned it on 13 Dec 2026 (trimmed).
const PYUSD = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
const ISSUER = '2apBGMsS6ti9RyF5TwQTDswXBWskiJP2LD4cUEDqYJjk';
const pyusd = mintValue(TOKEN_2022_PROGRAM, {
  decimals: 6, freezeAuthority: ISSUER, mintAuthority: 'DRXA1H9SjZPyPCEeuAWpfwk8GqVW6dZsKFAtdfpFwApX',
  extensions: [
    { extension: 'mintCloseAuthority', state: { closeAuthority: ISSUER } },
    { extension: 'permanentDelegate', state: { delegate: ISSUER } },
    { extension: 'transferHook', state: { authority: ISSUER, programId: null } },
    { extension: 'metadataPointer', state: { authority: ISSUER, metadataAddress: PYUSD } },
  ],
});

test('PYUSD: the issuer can claw back; an unset transfer hook is not reported', async () => {
  const c = await readTokenControls(PYUSD, pyusd);
  assert.equal(c.program, 'token-2022');
  assert.equal(c.permanentDelegate, ISSUER);
  assert.equal(c.transferHook, null);
  assert.equal(c.tokenAcl, false);
  const f = describeTokenControls(c);
  assert.deepEqual(f.map((x) => [x.level, x.code]), [['warn', 'issuer_clawback']]);
  assert.match(f[0].message, /not final for the seller/);
});

test('an MPL-3643-style mint: Token ACL gated, starts frozen, recovery on', async () => {
  const mint = 'So11111111111111111111111111111111111111112';
  const aclPda = await tokenAclMintConfig(mint);
  const c = await readTokenControls(mint, mintValue(TOKEN_2022_PROGRAM, {
    decimals: 6, freezeAuthority: aclPda, mintAuthority: '11111111111111111111111111111111',
    extensions: [
      { extension: 'defaultAccountState', state: { accountState: 'frozen' } },
      { extension: 'permanentDelegate', state: { delegate: 'Lifecyc1e111111111111111111111111111111111' } },
      { extension: 'transferHook', state: { authority: null, programId: 'Hook111111111111111111111111111111111111111' } },
    ],
  }));
  assert.equal(c.tokenAcl, true);
  assert.equal(c.defaultFrozen, true);
  const codes = describeTokenControls(c).map((x) => x.code);
  assert.deepEqual(codes, ['issuer_clawback', 'token_acl_gated', 'transfer_hook']);
  assert.match(describeTokenControls(c)[1].message, /new accounts start frozen/);
});

test('pause: a paused token is a warning, pause power is information', async () => {
  const value = (paused) => mintValue(TOKEN_2022_PROGRAM, { decimals: 6, freezeAuthority: null, extensions: [{ extension: 'pausableConfig', state: { authority: ISSUER, paused } }] });
  assert.deepEqual(describeTokenControls(await readTokenControls(PYUSD, value(true))).map((x) => [x.level, x.code]), [['warn', 'token_paused']]);
  assert.deepEqual(describeTokenControls(await readTokenControls(PYUSD, value(false))).map((x) => [x.level, x.code]), [['info', 'issuer_can_pause']]);
});

test('a token with every authority revoked (e.g. Metaplex Genesis) is reported as final', async () => {
  const genesis = mintValue('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', { decimals: 6, freezeAuthority: null, mintAuthority: null });
  const f = describeTokenControls(await readTokenControls(PYUSD, genesis));
  assert.deepEqual(f.map((x) => [x.level, x.code]), [['pass', 'token_payment_final']]);
  assert.match(f[0].message, /supply is fixed/);
  assert.match(f[0].message, /final/);
  // Still mintable: final, but no claim about the supply.
  const mintable = describeTokenControls(await readTokenControls(PYUSD, mintValue('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', { decimals: 6, freezeAuthority: null, mintAuthority: ISSUER })));
  assert.doesNotMatch(mintable[0].message, /supply/);
  // A Token-2022 mint with a permanent delegate is never called final.
  assert.equal(describeTokenControls(await readTokenControls(PYUSD, pyusd)).some((x) => x.code === 'token_payment_final'), false);
});

test('a classic SPL token with only a freeze authority, or no parsed mint, reports nothing', async () => {
  const classic = mintValue('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', { decimals: 6, freezeAuthority: ISSUER });
  assert.deepEqual(describeTokenControls(await readTokenControls(PYUSD, classic)), []);
  assert.equal(await readTokenControls(PYUSD, null), null);
  assert.equal(await readTokenControls(PYUSD, { owner: TOKEN_2022_PROGRAM, data: ['AAAA', 'base64'] }), null);
  assert.deepEqual(describeTokenControls(null), []);
});
