#!/usr/bin/env node
'use strict';

// The buyer for week 2 on mainnet: a Metaplex agent pays through its executive, within the limits its owner signed.
//
// Three purchases from x402 Doctor itself, paid in USDC on Solana from the agent wallet:
//   1 and 2: GET /api/v1/preflight ($0.001 each). The executive signer (/api/v1/executive/sign) signs, we pay, the
//            Doctor answers 200.
//   3:       GET /api/v1/fix ($0.05), above the owner's 0.02 per payment. The signer must refuse it, and nothing is
//            signed or paid.
// The run fails when any of these turns out otherwise.
//
// Needs EXECUTIVE_API_TOKEN (the bearer token for the executive routes; a GitHub secret the owner sets). With
// DRY_RUN=true it reads the status and the two 402s and stops before anything is signed.
// Workflow: .github/workflows/executive-buy.yml.

const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const DEFAULT_BASE = 'https://x402-doctor.fizzl.eu';
const CHECKED_URL = 'https://ichimoku-signal.fizzl.eu';

const b64json = (s) => JSON.parse(Buffer.from(String(s), 'base64').toString('utf8'));
const usdc = (units) => (Number(units) / 1e6).toFixed(3);

// The Solana mainnet option of a 402 (from the PAYMENT-REQUIRED header, or a v1 body).
async function solanaOption(res) {
  const header = res.headers.get('payment-required');
  let challenge = null;
  if (header) challenge = b64json(header);
  else { try { challenge = await res.json(); } catch { /* no body */ } }
  const option = (challenge?.accepts ?? []).find((a) => a.network === SOLANA_MAINNET && a.scheme === 'exact');
  if (!option) throw new Error('the 402 has no exact option on Solana mainnet');
  return option;
}

async function buy({ base, token, path, expect, dryRun, fetch, log }) {
  const url = `${base}${path}`;
  const step = { path, expect };
  const first = await fetch(url);
  if (first.status !== 402) throw new Error(`${path}: expected 402 before paying, got ${first.status}`);
  const option = await solanaOption(first);
  step.price = usdc(option.amount);
  step.payTo = option.payTo;
  log(`${path}: price ${step.price} USDC to ${option.payTo}`);
  if (dryRun) return { ...step, result: 'dry_run' };

  const signRes = await fetch(`${base}/api/v1/executive/sign`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ requirements: option }),
  });
  const signed = await signRes.json().catch(() => ({}));
  if (!signed.ok) {
    log(`${path}: the executive refused (${signRes.status} ${signed.reason ?? ''})`);
    return { ...step, result: 'refused', status: signRes.status, reason: signed.reason ?? null };
  }
  log(`${path}: signed by the executive (spent today ${usdc(signed.spentToday)} USDC)`);
  const paid = await fetch(url, { headers: { 'payment-signature': signed.paymentHeader } });
  const receipt = paid.headers.get('payment-response');
  let tx = null;
  if (receipt) { try { tx = b64json(receipt).transaction ?? null; } catch { /* unreadable */ } }
  log(`${path}: ${paid.status}${tx ? `, tx ${tx}` : ''}`);
  return { ...step, result: paid.status === 200 ? 'paid' : 'not_delivered', status: paid.status, tx, spentToday: usdc(signed.spentToday) };
}

async function run({ env = process.env, fetch = globalThis.fetch, log = console.log } = {}) {
  const base = (env.DOCTOR_BASE || DEFAULT_BASE).replace(/\/$/, '');
  const token = env.EXECUTIVE_API_TOKEN;
  const dryRun = env.DRY_RUN === 'true';
  if (!token) throw new Error('EXECUTIVE_API_TOKEN is not set (a repository secret the owner sets)');

  const statusRes = await fetch(`${base}/api/v1/executive/status`, { headers: { authorization: `Bearer ${token}` } });
  if (statusRes.status === 404) throw new Error('the executive route is off (EXECUTIVE_ROUTE, or one of its settings is wrong: see the Render log at "[executive]")');
  if (statusRes.status === 401) throw new Error('the token is wrong: EXECUTIVE_API_TOKEN differs from the one on Render');
  if (!statusRes.ok) throw new Error(`status answered ${statusRes.status}`);
  const status = await statusRes.json();
  if (status.network !== SOLANA_MAINNET) throw new Error(`the policy is for ${status.network}, not Solana mainnet`);
  log(`executive ${status.executive} for agent ${status.agent}; limits ${usdc(status.maxPerPayment)} a payment, ${usdc(status.maxPerDay)} a day; spent today ${usdc(status.spentToday ?? 0)}`);
  if (BigInt(status.maxPerDay) - BigInt(status.spentToday ?? 0) < 2000n) throw new Error('less than 0.002 USDC left of today\'s limit: try again tomorrow (UTC)');

  const q = `?url=${encodeURIComponent(CHECKED_URL)}`;
  const plan = [
    { path: `/api/v1/preflight${q}`, expect: 'paid' },
    { path: `/api/v1/preflight${q}`, expect: 'paid' },
    { path: `/api/v1/fix${q}`, expect: 'refused' },
  ];
  const steps = [];
  for (const p of plan) steps.push(await buy({ base, token, dryRun, fetch, log, ...p }));
  const ok = dryRun || steps.every((s) => s.result === s.expect);
  return { ok, dryRun, executive: status.executive, agent: status.agent, agentWallet: status.agentWallet, steps };
}

function summary(r) {
  const rows = r.steps.map((s, i) => `| ${i + 1} | \`${s.path.split('?')[0]}\` | ${s.price} | ${s.expect} | ${s.result}${s.reason ? ` (${s.reason})` : ''} | ${s.tx ? `[${s.tx.slice(0, 8)}…](https://solscan.io/tx/${s.tx})` : ''} |`);
  return [
    `## Executive buyer${r.dryRun ? ' (dry run: nothing signed or paid)' : ''}: ${r.ok ? 'as expected' : 'NOT as expected'}`,
    '',
    `Agent \`${r.agent}\`, wallet \`${r.agentWallet}\`, executive \`${r.executive}\`.`,
    '',
    '| # | Route | Price (USDC) | Expected | Result | Transaction |',
    '|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
}

module.exports = { run, summary, solanaOption };

if (require.main === module) {
  run().then((r) => {
    const text = summary(r);
    console.log(`\n${text}`);
    if (process.env.GITHUB_STEP_SUMMARY) require('node:fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
    process.exit(r.ok ? 0 : 1);
  }).catch((err) => { console.error(`executive-buy: ${err.message}`); process.exit(1); });
}
