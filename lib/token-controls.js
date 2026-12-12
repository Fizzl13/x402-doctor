'use strict';

// What a Solana token's issuer can still do to a payment after it settles.
//
// Token-2022 mints can carry powers that plain USDC doesn't: a permanent delegate can move tokens out of ANY holder's
// account (clawback), a Token ACL freeze authority gates who may hold or move the token, accounts can start frozen,
// transfers can be paused, and a transfer hook runs another program on every transfer. Permissioned asset standards
// such as Metaplex's MPL-3643 (Token-2022, DefaultAccountState Frozen, freeze authority = Token ACL MintConfig PDA,
// permanent delegate when recovery is on) are built from exactly these parts. For a seller the clawback matters most:
// a settled payment can be taken back from payTo. For a buyer the gating matters: a frozen or paused account makes
// the payment fail.
//
// Read from the mint's jsonParsed account (getAccountInfo), so no extension layouts are hard-coded here.
const { getAddressEncoder, getProgramDerivedAddress } = require('@solana/kit');

const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
// Token ACL (sRFC 37), live on Solana mainnet; MintConfig PDA = ["MINT_CONFIG", mint] (@solana/token-acl-sdk 0.4.0).
const TOKEN_ACL_PROGRAM = 'TACLkU6CiCdkQN2MjoyDkVg2yAH9zkxiHDsiztQ52TP';
// USDC on mainnet and devnet: classic SPL Token mints whose only issuer power is Circle's freeze; not read.
const PLAIN_MINTS = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU']);

async function tokenAclMintConfig(mint) {
  const [pda] = await getProgramDerivedAddress({ programAddress: TOKEN_ACL_PROGRAM, seeds: [new TextEncoder().encode('MINT_CONFIG'), getAddressEncoder().encode(mint)] });
  return pda;
}

// value: the getAccountInfo(jsonParsed) result's value for the mint. Returns null when it isn't a parsed mint.
async function readTokenControls(mint, value) {
  const info = value?.data?.parsed?.type === 'mint' ? value.data.parsed.info : null;
  if (!info) return null;
  const token2022 = value.owner === TOKEN_2022_PROGRAM;
  const ext = new Map((info.extensions || []).map((e) => [e.extension, e.state || {}]));
  const controls = {
    program: token2022 ? 'token-2022' : 'spl-token',
    freezeAuthority: info.freezeAuthority || null,
    mintAuthority: info.mintAuthority || null,
    tokenAcl: false,
    permanentDelegate: ext.get('permanentDelegate')?.delegate || null,
    defaultFrozen: ext.get('defaultAccountState')?.accountState === 'frozen',
    pausable: ext.has('pausableConfig') ? { authority: ext.get('pausableConfig').authority || null, paused: ext.get('pausableConfig').paused === true } : null,
    transferHook: ext.get('transferHook')?.programId || null,
  };
  if (token2022 && controls.freezeAuthority) controls.tokenAcl = controls.freezeAuthority === (await tokenAclMintConfig(mint));
  return controls;
}

// The findings for one payment option: [{ level: 'warn' | 'info', code, message }].
function describeTokenControls(c) {
  if (!c) return [];
  const out = [];
  if (c.permanentDelegate) out.push({ level: 'warn', code: 'issuer_clawback', message: `The token's issuer can take it back from any holder (Token-2022 permanent delegate ${c.permanentDelegate}): a settled payment is not final for the seller.` });
  if (c.pausable?.paused) out.push({ level: 'warn', code: 'token_paused', message: 'Transfers of this token are paused by its issuer right now: the payment will fail.' });
  else if (c.pausable) out.push({ level: 'info', code: 'issuer_can_pause', message: `The token's issuer can pause all transfers (pause authority ${c.pausable.authority}).` });
  if (c.tokenAcl) out.push({ level: 'info', code: 'token_acl_gated', message: `Holding and moving this token is gated by Token ACL (freeze authority is its MintConfig PDA${c.defaultFrozen ? '; new accounts start frozen' : ''}): the buyer's or the seller's account can be frozen, and then the payment fails. Permissioned asset standards such as MPL-3643 work this way.` });
  else if (c.defaultFrozen) out.push({ level: 'info', code: 'default_frozen', message: 'New accounts of this token start frozen until the issuer (or its gate) thaws them: a payout account that was never thawed cannot receive.' });
  if (c.transferHook) out.push({ level: 'info', code: 'transfer_hook', message: `Every transfer of this token also runs program ${c.transferHook} (a Token-2022 transfer hook), which can refuse it.` });
  // The other end: no key left that can freeze, pause or take it back (e.g. a Metaplex Genesis token with its
  // authorities revoked). Then a settled payment in it is final.
  if (!out.length && !c.freezeAuthority) {
    out.push({ level: 'pass', code: 'token_payment_final', message: `No key can freeze, pause or take back this token (freeze authority revoked${c.program === 'token-2022' ? ', no permanent delegate or pause' : ''}${c.mintAuthority ? '' : '; mint authority revoked too, so the supply is fixed'}): a settled payment in it is final.` });
  }
  return out;
}

module.exports = { readTokenControls, describeTokenControls, tokenAclMintConfig, PLAIN_MINTS, TOKEN_2022_PROGRAM, TOKEN_ACL_PROGRAM };
