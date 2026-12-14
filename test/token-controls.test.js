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

// Program upgrade keys, read from the first bytes of the program and ProgramData accounts (getAccountInfo base64).
const { readProgramKeys, readUpgradeKey } = require('../lib/token-controls');
const { getAddressEncoder } = require('@solana/kit');
const enc = getAddressEncoder();
const UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111';
const b64 = (bytes) => [Buffer.from(bytes).toString('base64'), 'base64'];
const programAcct = (programData) => ({ owner: UPGRADEABLE, data: b64(Buffer.concat([Buffer.from([2, 0, 0, 0]), Buffer.from(enc.encode(programData))])) });
const programDataAcct = (authority) => ({ owner: UPGRADEABLE, data: b64(Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.alloc(8), authority ? Buffer.concat([Buffer.from([1]), Buffer.from(enc.encode(authority))]) : Buffer.from([0])])) });
// As on mainnet on 13 Dec 2026: SPL Token without an upgrade key, Token-2022 with one.
const TOKENKEG = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const T22_KEY = 'AeLmXCbPaQHGWRLr2saFsEVfmMNuKnxRAbWCT9P5twgz';
const HOOK = 'Hook111111111111111111111111111111111111111';
const HOOK_KEY = 'DXtFpbPjcn2hxPnw79x1Pfoj35vXh5AsWBkS37YnXMVv';
const accounts = {
  [TOKENKEG]: programAcct('3gvYRKWyXRR9xKWe1ZjPhLY5ZJRN7KDB4rFZFGoJfFk2'),
  '3gvYRKWyXRR9xKWe1ZjPhLY5ZJRN7KDB4rFZFGoJfFk2': programDataAcct(null),
  [TOKEN_2022_PROGRAM]: programAcct('DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY'),
  DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY: programDataAcct(T22_KEY),
  [HOOK]: programAcct('GEC5tu9eaZQrNS7ohERwZRqyvLvV8k2iVZqqt6VuwvJu'),
  GEC5tu9eaZQrNS7ohERwZRqyvLvV8k2iVZqqt6VuwvJu: programDataAcct(HOOK_KEY),
};
const getAccount = async (address) => accounts[address] || null;

test('upgrade keys: none on SPL Token, one on Token-2022; old loaders are immutable; unknown owners say nothing', async () => {
  assert.deepEqual(await readUpgradeKey(TOKENKEG, getAccount), { program: TOKENKEG, upgradeKey: null });
  assert.deepEqual(await readUpgradeKey(TOKEN_2022_PROGRAM, getAccount), { program: TOKEN_2022_PROGRAM, upgradeKey: T22_KEY });
  assert.deepEqual(await readUpgradeKey('Old', async () => ({ owner: 'BPFLoader2111111111111111111111111111111111', data: b64([]) })), { program: 'Old', upgradeKey: null });
  assert.equal(await readUpgradeKey('Gone', getAccount), null);
  assert.equal(await readUpgradeKey('Odd', async () => ({ owner: '11111111111111111111111111111111', data: b64([]) })), null);
});

test('a final SPL token says no key can change its program either; Token-2022 names its maintainers key', async () => {
  const genesis = mintValue(TOKENKEG, { decimals: 6, freezeAuthority: null, mintAuthority: null });
  const f = describeTokenControls(await readProgramKeys(await readTokenControls(PYUSD, genesis), TOKENKEG, getAccount));
  assert.deepEqual(f.map((x) => x.code), ['token_payment_final']);
  assert.match(f[0].message, /SPL Token program itself has no upgrade key left/);
  assert.match(f[0].message, /quantum/);
  const t22 = mintValue(TOKEN_2022_PROGRAM, { decimals: 6, freezeAuthority: null, mintAuthority: null, extensions: [] });
  const g = describeTokenControls(await readProgramKeys(await readTokenControls(PYUSD, t22), TOKEN_2022_PROGRAM, getAccount));
  assert.match(g[0].message, new RegExp(`Token-2022 program itself can still be upgraded by its maintainers' key ${T22_KEY}`));
  // Program keys unreadable (RPC down): the old message, no claim about the program.
  const h = describeTokenControls(await readProgramKeys(await readTokenControls(PYUSD, genesis), TOKENKEG, async () => { throw new Error('down'); }));
  assert.doesNotMatch(h[0].message, /program itself/);
});

test('an upgradeable transfer hook is its own finding; an immutable one says so in the hook line', async () => {
  const hooked = (hook) => mintValue(TOKEN_2022_PROGRAM, { decimals: 6, freezeAuthority: null, extensions: [{ extension: 'transferHook', state: { authority: null, programId: hook } }] });
  const f = describeTokenControls(await readProgramKeys(await readTokenControls(PYUSD, hooked(HOOK)), TOKEN_2022_PROGRAM, getAccount));
  assert.deepEqual(f.map((x) => [x.level, x.code]), [['info', 'transfer_hook'], ['info', 'transfer_hook_upgradeable']]);
  assert.match(f[1].message, new RegExp(HOOK_KEY));
  const frozenHook = { ...accounts, GEC5tu9eaZQrNS7ohERwZRqyvLvV8k2iVZqqt6VuwvJu: programDataAcct(null) };
  const g = describeTokenControls(await readProgramKeys(await readTokenControls(PYUSD, hooked(HOOK)), TOKEN_2022_PROGRAM, async (a) => frozenHook[a] || null));
  assert.deepEqual(g.map((x) => x.code), ['transfer_hook']);
  assert.match(g[0].message, /can no longer be changed by anyone/);
});
