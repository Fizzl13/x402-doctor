// The page /vault. What it knows about the contracts is in /vendor/agent-vault.js (contracts/agent-vault/wallet.mjs). Keys stay in this page:
// they are not stored, and go to no server.
(() => {
  'use strict';
  const W = window.AgentVault, $ = (id) => document.getElementById(id);
  const el = (tag, text, cls) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; };
  const say = (where, cls, ...what) => { where.className = cls; where.replaceChildren(...what); };
  const explorer = (kind, id, text) => { const a = el('a', text || id, 'mono'); a.href = `https://www.oklink.com/x-layer/${kind}/${encodeURIComponent(id)}`; a.target = '_blank'; a.rel = 'noopener'; return a; };
  const CHAIN = '0xc4';
  let list = null; // /api/v1/vault/list: the sellers and the demo vault, when the server could read them
  let at = null; // where the contracts are: { list, factory, code, badge, since }
  let sender = false; // my server sends what an owner signed and pays the network fee (lib/vault-send.js)

  const ask = W.rpc(), pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const message = (e) => e?.shortMessage || e?.message || 'Something went wrong. Try again.';
  // One click, one action, and one thing at a time on its way to X Layer: two changes at once would carry the same number, and one would fail.
  // A badge has a number of its own, and its wallet can take its time: an agent can be stopped meanwhile.
  let busy = false, badging = false;
  const act = (button, out, what, chain, badge) => async (event) => {
    event?.preventDefault();
    if (button.getAttribute('aria-disabled') === 'true') return;
    button.setAttribute('aria-disabled', 'true');
    if (chain && busy || badge && badging) { const text = button.textContent; button.textContent = 'Wait for the other one…'; await pause(2000); button.textContent = text; button.setAttribute('aria-disabled', 'false'); return; }
    if (chain) busy = true;
    if (badge) badging = true;
    try { await what(); } catch (e) { say(out, 'no', message(e), ...(e?.hash ? [' ', explorer('tx', e.hash, 'The transaction')] : [])); }
    if (chain) busy = false;
    if (badge) badging = false;
    button.setAttribute('aria-disabled', 'false');
  };

  // ---- sending: my server does it, or the wallet in this browser. Either one only pays the network fee

  const byServer = () => sender && !$('own').checked;
  function showSender(open) {
    sender = open;
    $('free').hidden = $('ownrow').hidden = $('ownrow2').hidden = !open; $('ownway').hidden = open;
    $('how').textContent = byServer() ? 'You sign it here with your key, and my server sends it. It costs you nothing.' : $('withbadge').checked ? 'Your wallet asks you to sign a text, and then to confirm two transactions: one for the vault and one for its badge.' : 'Your wallet asks you to confirm one transaction.';
    $('badgefree').textContent = byServer() ? 'It is free: my server pays the network fee.' : 'Your own wallet sends it and pays the network fee, well under a cent.';
  }
  const SEEN = ' It was signed with your key file already, and who has seen it could still send it for 15 minutes.';
  const landed = async (hash, out) => {
    say(out, 'soft', 'Sent. Waiting for X Layer… ', explorer('tx', hash, 'See it'));
    for (let i = 0; i < 60; i++) {
      await pause(2000);
      const receipt = await ask('eth_getTransactionReceipt', [hash]).catch(() => null);
      if (receipt?.status === '0x1') return hash;
      if (receipt) throw Object.assign(new Error('X Layer refused it, and nothing changed.'), { hash, refused: true });
    }
    throw Object.assign(new Error('X Layer has not confirmed it yet, and it can still happen. Look at your vault before you try again.'), { hash });
  };
  // The call holds a public key and a signature, and nothing else of the key file. `unsure`: it may have been sent, only the vault can tell.
  async function send(tx, out, signed, stops) {
    // Stopping an agent can't wait: my server is asked for it first, also when it sends nothing else any more, and then the wallet here.
    const first = stops && !$('own').checked;
    if (!first) await askAgain();
    if (!byServer() && !first) return sendMyself(tx, out, signed);
    say(out, 'soft', 'Sending it to X Layer for you…');
    const unsure = () => Object.assign(new Error('My server gave no clear answer. It may have been sent: look at your vault in a minute before you try again.'), { unsure: true });
    let r, d;
    try { r = await fetch('/api/v1/vault/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: tx.to, data: tx.data }), signal: AbortSignal.timeout(120_000) }); d = await r.json(); } catch { throw unsure(); }
    if (!r.ok) {
      if (!d.message && r.status !== 429 || d.error === 'internal' || d.error === 'unclear') throw unsure();
      // It stopped sending since this page was opened: the next press asks the wallet in this browser.
      if (['off', 'closed', 'used_up', 'no_list', 'too_dear'].includes(d.error)) showSender(false);
      if (d.error === 'badges_used_up' && wallet()) return sendMyself(tx, out, signed); // badges only: the rest goes on as it was
      if (first && wallet() && !['refused', 'not_a_vault', 'bad_call'].includes(d.error)) return sendMyself(tx, out, signed);
      throw Object.assign(new Error(`${d.message || 'Too many at once. Nothing was sent. Try again in a minute.'}${signed ? SEEN : ''}`), { said: d.error });
    }
    if (d.already) return null;
    if (!/^0x[0-9a-f]{64}$/i.test(d.transaction ?? '')) throw unsure();
    return landed(d.transaction, out);
  }

  // Whoever has no wallet has nobody but my server. It can be back a minute after it said no.
  const wallet = () => window.okxwallet || window.ethereum;
  const itSends = () => fetch('/api/v1/vault/send', { signal: AbortSignal.timeout(10_000) }).then((a) => a.json()).then((a) => a.open === true).catch(() => false);
  async function askAgain() {
    if (byServer() || $('own').checked || wallet()) return;
    if (await itSends()) showSender(true);
  }
  // The hash once X Layer has it in a block. An error with a hash: it was sent, and may still happen.
  function theWallet() {
    if (!wallet()) throw new Error('There is no wallet in this browser. Open this page in a browser with OKX Wallet or MetaMask.');
    return wallet();
  }
  // What X Layer asks now, and a little more so it goes in soon. Left to itself MetaMask adds a tip of 1.5 gwei, where X Layer asks 0.02 in all: cents
  // instead of a tenth of a cent. Less than X Layer's lowest fee would leave a transaction hanging in the wallet, so that is never proposed.
  // No answer within 2.5 seconds (a stop must not wait for this), or one that is far from normal: then the wallet decides, as it does for any other page.
  // Up to HIGHEST a new vault, 300,000 gas, can't take more than 0.00009 OKB: that is what "well under a cent" on this page rests on.
  const LOWEST = 20_000_000n, HIGHEST = 100_000_000n;
  async function fee() {
    const said = await Promise.race([ask('eth_gasPrice', []).catch(() => null), pause(2500)]);
    if (!/^0x[0-9a-f]{1,16}$/i.test(said) || BigInt(said) > HIGHEST) return {};
    const price = BigInt(said) > LOWEST ? BigInt(said) : LOWEST, hex = (n) => `0x${n.toString(16)}`;
    return { maxFeePerGas: hex(price * 3n), maxPriorityFeePerGas: hex(price / 2n) };
  }
  // The account of the wallet in this browser, with that wallet on X Layer.
  async function onXLayer(wallet) {
    const [from] = await wallet.request({ method: 'eth_requestAccounts' }).catch((e) => { throw e?.code === 4001 ? new Error('You said no in your wallet. Nothing was sent.') : e; });
    if (await wallet.request({ method: 'eth_chainId' }) !== CHAIN) {
      try { await wallet.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN }] }); } catch (e) {
        if (e?.code === 4001) throw new Error('This only works on X Layer. Nothing was sent.');
        await wallet.request({ method: 'wallet_addEthereumChain', params: [{ chainId: CHAIN, chainName: 'X Layer', nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: ['https://rpc.xlayer.tech'], blockExplorerUrls: ['https://www.oklink.com/x-layer'] }] });
      }
      if (await wallet.request({ method: 'eth_chainId' }) !== CHAIN) throw new Error('Switch your wallet to X Layer first. Nothing was sent.');
    }
    return from;
  }
  async function sendMyself(tx, out, signed) {
    const wallet = theWallet();
    say(out, 'soft', 'Your wallet asks for your permission…');
    const seen = signed ? SEEN : '';
    const no = (e) => { throw e?.code === 4001 ? new Error(`You said no in your wallet, so it was not sent.${seen}`) : e; };
    const from = await onXLayer(wallet);
    const [would, cost] = await Promise.all([W.simulate(ask, { from, to: tx.to, data: tx.data }), fee()]);
    if (!would.through) throw Object.assign(new Error(`X Layer would refuse this: ${would.said}. Nothing was sent.${seen}`), { said: 'refused' });
    const send = (fees) => wallet.request({ method: 'eth_sendTransaction', params: [{ from, to: tx.to, data: tx.data, chainId: CHAIN, ...fees }] });
    // -32602: the wallet doesn't take these fields, and nothing was asked of anybody yet. Then without them.
    const hash = await send(cost).catch((e) => { if (e?.code !== -32602 || !cost.maxFeePerGas) throw e; return send({}); }).catch(no);
    return landed(hash, out);
  }

  // ---- where the contracts are

  async function load() {
    const sends = itSends();
    let r, d;
    try { r = await fetch('/api/v1/vault/list'); d = await r.json(); } catch { throw new Error('This page could not reach the server. Try again in a moment.'); }
    if (d.error === 'not_deployed') return false;
    const c = r.ok ? { list: d.on_chain.list, factory: d.factory, code: d.vault_code, badge: d.vault_badge, since: d.since_block } : { list: d.contracts?.list, factory: d.contracts?.factory, code: d.contracts?.vault_code, badge: d.contracts?.vault_badge, since: d.contracts?.since_block };
    if (r.ok) list = d;
    if (!c.list || !c.factory || !c.code) throw new Error(d.message || 'This page could not reach the server. Try again in a moment.');
    at = c; $('badges').hidden = $('badgepart').hidden = !c.badge; showSender(await sends); mayCreate();
    return true;
  }
  async function contracts() {
    if (!at && !(await load())) throw new Error('The contracts are not on X Layer yet.');
    return at;
  }

  // Did my factory make this vault? Anybody can make one with the same code and your key, and keep a way to its money. true, false, or null: not known now.
  // A yes stays. A no is asked again at the next Look.
  const ours = new Map(), asking = new Map();
  function fromFactory(vault) {
    if (ours.has(vault)) return Promise.resolve(ours.get(vault));
    if (!asking.has(vault)) asking.set(vault, W.isFromFactory(ask, { factory: at.factory, vault, since: at.since }).then((is) => { if (is !== null) ours.set(vault, is); return is; }).catch(() => null).finally(() => asking.delete(vault)));
    return asking.get(vault);
  }

  // ---- X Layer's own check of a post-quantum signature: works without any contract of mine

  const ASKED = { good: ['My key, my sentence', 'Valid. X Layer checked it itself.', true], changed: ['The same signature, one bit of the sentence changed', 'Not valid.', false], other: ['The same signature, somebody else\'s key', 'Not valid.', false] };
  $('pq').onclick = act($('pq'), $('pqsays'), async () => {
    say($('pqsays'), 'soft', 'Making a key, signing, and asking X Layer…');
    const r = await W.postQuantumCheck(ask);
    $('pqout').replaceChildren(...r.answers.map(({ id, valid }) => {
      const [label, text, right] = ASKED[id], li = el('li'), out = el('p');
      if (valid === right) say(out, valid ? 'ok' : 'no', text); else say(out, 'no', 'X Layer says something else than it should. Tell me at frits@fizzl.eu.');
      li.append(el('span', label), out); return li;
    }));
    $('pqout').hidden = false;
    say($('pqsays'), 'soft', `The key is ${(r.key.publicKey.length - 2) / 2} bytes and the signature ${(r.signature.length - 2) / 2}. An ordinary signature is 65. Asked at `, explorer('address', W.V.PRECOMPILE), ', where X Layer checks this kind of signature.');
  });

  // ---- robbing the demo

  const listed = () => list?.sellers || [];
  async function showDemo() {
    $('secret').textContent = list.demo.agent_key;
    const agent = W.privateKeyToAccount(list.demo.agent_key);
    const state = await W.readVault(ask, list.demo.vault, { code: at.code });
    if (!state) throw new Error('The demo vault can\'t be read right now.');
    const day = await W.today(ask, state);
    $('balance').textContent = W.dollars(state.balance);
    $('paid').textContent = String(day.used);
    // The vault itself refuses everybody when the list is older than its rules say. The list's age counts from the start of the day of its tests.
    const old = state.now - Date.parse(`${list.on_chain.tested}T00:00:00Z`) / 1000 > state.rules.maxListAge;
    $('sellers').textContent = old ? '0' : String(list.on_chain.total);
    $('score').hidden = false;
    say($('read'), 'soft', `Read from X Layer at ${new Date(state.now * 1000).toISOString().slice(11, 16)} UTC. The vault: `, explorer('address', state.vault), old ? `. Its seller list is of ${list.on_chain.tested}, too old for its rules: it pays nobody until there is a newer one.` : '');
    if (!listed().length) { $('tries').replaceChildren(el('li', 'The seller list is changing right now. Come back in a few minutes.')); return; }
    if ($('tries').childElementCount) return;
    const tries = await W.robberies(state, agent, { sellers: listed(), n: day.next ?? 0 });
    $('tries').replaceChildren(...tries.map((t) => {
      const li = el('li'), b = el('button', t.honest ? 'Pay' : 'Try'), out = el('p');
      b.type = 'button'; b.setAttribute('aria-label', `${b.textContent}: ${t.label}`);
      out.setAttribute('role', 'status'); out.hidden = true;
      b.onclick = act(b, out, async () => {
        out.hidden = false; say(out, 'soft', 'Asking X Layer…');
        // Signed again at every click: a signature is good for a few minutes.
        const now = await W.readVault(ask, state.vault, { code: at.code }), next = await W.today(ask, now);
        const one = (await W.robberies(now, agent, { sellers: listed(), n: next.next ?? 0 })).find((x) => x.id === t.id);
        if (one.numbered && next.next === null) { say(out, 'soft', 'All its payments of today are used: its key is public, so anyone may pay with it. There are new ones at midnight UTC.'); return; }
        const r = await W.simulate(ask, one);
        if (!r.through && t.honest) say(out, '', `X Layer refuses it now: ${r.said}.`);
        // The reason is only mine to give when it was the vault that refused, by its signature check.
        else if (!r.through) say(out, 'no', el('span', `X Layer refuses it: ${r.said}. `), /signature/i.test(r.said) ? el('span', one.why, 'why') : '');
        else if (t.honest) say(out, 'ok', 'X Layer would let this through. ', el('span', one.why, 'why'));
        else say(out, 'no', 'X Layer would let this through! Tell me at frits@fizzl.eu.');
      });
      li.append(el('span', t.label), b, out);
      return li;
    }));
  }

  // ---- making one

  let made = null, owner = null, draft = null;
  function save(name, text, type = 'application/json') {
    const a = el('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }
  // A new key for the same vault gets another name, or the browser would put a (1) behind the one of the old key.
  const agentFile = (vault, agentKey, which = '') => ({ name: `agent-key-${vault.slice(2, 10)}${which}.json`, text: JSON.stringify({ what: 'Fizzl agent vault: for the agent', network: 'X Layer', vault, agent_key: agentKey, code: at.code, list: 'https://x402-doctor.fizzl.eu/api/v1/vault/list' }, null, 2) + '\n' });
  const again = (file) => { const b = el('button', 'Save the agent\'s file again', 'quiet'); b.type = 'button'; b.onclick = () => save(file.name, file.text); return b; };
  function limits(per, day) {
    const perPayment = W.units(per.value), perDay = /^\d{1,6}$/.test(day.value.trim()) ? Number(day.value) : NaN;
    if (Number.isNaN(perDay)) throw new Error('The number of payments a day is a whole number.');
    return { perPayment, perDay };
  }
  function showMost() {
    try { const l = limits($('per'), $('day')); say($('most'), 'soft', `So at most ${W.dollars(l.perPayment * BigInt(l.perDay))} a day.`); } catch (e) { say($('most'), 'no', message(e)); }
  }
  const mayCreate = () => { $('create').disabled = !(owner && at); $('badgerow').hidden = !(at?.badge && wallet()); };
  $('newkey').onclick = () => {
    made = W.newOwner(); owner = null;
    save(`KEEP-THIS-vault-key-${made.key.hash.slice(2, 10)}.json`, made.file);
    $('newkey').textContent = 'Make another key'; $('newkey').classList.add('quiet');
    $('again').hidden = $('copykey').hidden = false; $('havekey').hidden = true; $('check').value = $('paste').value = '';
    say($('keyout'), 'soft', 'Saved as a download. Put it somewhere safe, then open it here.');
    mayCreate();
  };
  function kept(text) {
    try {
      const key = W.openOwner(text);
      if (made && key.hash !== made.key.hash) throw new Error('That is another key file, not the one you just saved.');
      owner = key; say($('keyout'), 'ok', 'Good, that is your key.');
    } catch (e) { owner = null; say($('keyout'), 'no', message(e)); }
    mayCreate();
  }
  // Somebody who saved a key before (or loaded this page again) makes the vault with that one.
  $('havekey').onclick = () => { $('again').hidden = false; $('havekey').hidden = true; say($('keyout'), 'soft', 'Open the key file you have, or paste its text.'); };
  $('check').onchange = async () => { if ($('check').files[0]) kept(await $('check').files[0].text()); };
  $('paste').oninput = () => { if ($('paste').value.trim()) kept($('paste').value); };
  const copying = (button, text, where) => async () => {
    const was = button.textContent;
    try { await navigator.clipboard.writeText(text()); button.textContent = 'Copied'; } catch { if (where) { getSelection().selectAllChildren(where); button.textContent = 'Selected'; } else button.textContent = 'This browser can\'t copy'; }
    await pause(2000); button.textContent = was;
  };
  $('copykey').onclick = copying($('copykey'), () => made.file);
  // What an agent may spend, in one press. The last one opens the fields.
  const PICKS = { pick1: ['0.01', '20'], pick2: ['0.05', '20'], pick3: ['0.10', '50'], pick4: null };
  for (const [id, values] of Object.entries(PICKS)) $(id).onclick = () => {
    for (const other of Object.keys(PICKS)) $(other).setAttribute('aria-pressed', String(other === id));
    $('custom').hidden = Boolean(values);
    if (values) { [$('per').value, $('day').value] = values; $('agent').value = ''; }
    showMost();
  };
  $('own').onchange = $('own2').onchange = (e) => { $('own').checked = $('own2').checked = e.target.checked; showSender(sender); };
  $('per').oninput = $('day').oninput = showMost;
  // The address follows from the key, the rules and a random number, so it is known beforehand. Trying again with the same rules is trying for
  // the same address: a slow answer can't lead to a second vault, and the agent's key is saved before there is a vault that needs it.
  $('create').onclick = act($('create'), $('createout'), async () => {
    if (!owner) throw new Error('Make your key first, and open its file.');
    await askAgain();
    if (!byServer()) theWallet(); // without one there will be no vault: then no address is shown and no key for its agent is saved
    const own = $('agent').value.trim(), l = limits($('per'), $('day')), want = JSON.stringify([owner.hash, own, String(l.perPayment), l.perDay, at.list]);
    if (draft?.want !== want) {
      const agentKey = own ? null : W.generatePrivateKey(), rules = W.rulesOf({ agent: own || W.privateKeyToAccount(agentKey).address, list: at.list, ...l });
      const salt = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
      const tx = W.createCall({ factory: at.factory, code: at.code, owner, rules, salt });
      draft = { want, tx, key: owner, rules, file: agentKey ? agentFile(tx.vault, agentKey) : null };
      if (draft.file) save(draft.file.name, draft.file.text);
    }
    const { tx, key: mineNow, rules, file } = draft, find = () => W.readVault(ask, tx.vault, { code: at.code }).catch(() => null);
    say($('createat'), 'soft', 'Your vault gets this address: ', explorer('address', tx.vault), '. It is not there yet: send no money to it before this page says so. ', ...(file ? [`I also saved a second file, ${file.name}. That one is for your agent: its key to pay with. `, again(file)] : []));
    if (!badging) say($('createbadge'), 'soft'); // what it says of an earlier vault, unless that badge is still on its way
    const acts = $('actout').childNodes[0];
    let state = await find(), hash = null, failed = null, badge = null, none = null, asked = false;
    // The address is known before the vault is there, so the wallet can sign for the badge first. A no there: nothing was sent now.
    // But the vault can be there from an earlier press whose answer got lost, and then that is what its owner has to hear.
    if (!$('badgerow').hidden && $('withbadge').checked) {
      asked = true;
      try { badge = await beforehand({ vault: tx.vault, ownerHash: mineNow.hash, rules }); } catch (e) { none = e; }
      state ??= await find(); // the wallet took its time, and such a vault can have come meanwhile
      if (none && !state) throw new Error(`${message(none)} To make the vault without a badge, take the tick away.`);
    }
    try {
      if (!state) {
        try { hash = await send(tx, $('createout')); } catch (e) { if (!(e.hash || e.unsure)) throw e; failed = e; hash = e.refused ? null : e.hash ?? null; }
        for (let i = 0; i < 10 && !(state = await find()); i++) await pause(2000);
        if (!state && failed?.refused) throw failed;
      }
      if (!state) throw Object.assign(new Error('X Layer doesn\'t show the vault yet. Look at the address above in a minute, and send no money before you see it. Pressing the button again tries for the same address, not for a second vault.'), { hash });
      // Its address follows from these rules, so another answer is a wrong answer.
      try { W.sameAsShown({ vault: tx.vault, ownerHash: mineNow.hash, rules }, state, state.now); } catch { throw Object.assign(new Error('X Layer\'s node says this vault has other rules than you set, and that can\'t be. Send no money to it, and look at the address above on the explorer.'), { hash }); }
    } catch (e) { if (badge) badging = false; throw e; }
    ours.set(state.vault, true); // the address follows from the factory, so nobody else can have made it
    draft = null; $('create').textContent = 'Make another vault'; $('create').classList.add('quiet');
    say($('createat'), 'soft', 'Its address: ', explorer('address', tx.vault), file ? `. I saved a second file, ${file.name}: the one for your agent.` : '.');
    if (file) files.set(`${state.vault} ${rules.agent}`, file);
    say($('createout'), 'ok', 'Your vault is there. Two things left: money, and your agent. ', ...(hash ? [explorer('tx', hash, 'The transaction')] : []));
    $('at').value = tx.vault; history.replaceState(null, '', `#${tx.vault}`);
    if (none) noBadge(state.vault, none);
    if (badge && !$('withbadge').checked) { badge = null; badging = false; } // the tick went away while the vault was made
    else if (asked && !badge && !none && $('withbadge').checked) noBadge(state.vault, new Error('You took the tick away while your wallet was asked, so nothing was signed for it.'));
    $('withbadge').checked = false; showSender(sender);
    const open = mine?.vault, as = $('actout').className, acted = [...$('actout').childNodes], text = $('actout').textContent, kept = text && acted[0] !== acts && ['ok', 'no'].includes(as) && open !== state.vault;
    try { await show(state, mineNow); } finally { if (badge) putIn(badge, mineNow); } // not waited for: the vault is there, and its agent can be stopped meanwhile
    // While the wallet took its time the vault that was open could be stopped. Whether that worked doesn't go away with it.
    if (kept) say($('actout'), as, text.startsWith(BEFORE) ? '' : `${BEFORE} (${open}): `, ...acted);
  }, true);

  // Where the money goes, and whether it came: of the vault that was made or opened last.
  function into(state) {
    if ($('intoat').textContent === state.vault) {
      if (arrived?.vault === state.vault) return say($('arrived'), 'ok', came(arrived.n, state.rules));
      if (missed?.vault !== state.vault) return;
      const { balance } = missed; missed = null;
      if (state.balance > balance) itCame(state, balance); else watch(state);
      return;
    }
    $('intoat').textContent = state.vault; $('qr').src = W.qr(state.vault); $('money').hidden = false; $('nomoney').hidden = true;
    watch(state);
  }
  $('copyat').onclick = copying($('copyat'), () => $('intoat').textContent, $('intoat'));
  // watched: the vault this page looks at. missed: the one it stopped looking at, and what was in it then. strayed: it says that other dollars came.
  // arrived: how much came, of which vault. That sentence follows the rules.
  let watched = null, missed = null, strayed = '', arrived = null;
  const stoppedBy = (r) => r.agent === W.zeroAddress || r.perDay === 0 || r.perPayment === 0n;
  const came = (n, rules) => `${W.dollars(n)} arrived. ${stoppedBy(rules) ? 'Your agent is stopped, so it can\'t pay with it until you change the rules.' : 'Your agent can pay now.'}`;
  const itCame = (state, before) => { arrived = { vault: state.vault, n: state.balance - before }; say($('arrived'), 'ok', came(arrived.n, state.rules)); };
  const WAITING = 'Waiting for your money. It can take a few minutes, and you can leave this page: it arrives all the same.';
  async function watch(state) {
    const { vault } = state, had = new Map(); let { balance } = state, kind = null; // what was there already didn't arrive now
    watched = vault; missed = arrived = null; strayed = ''; say($('arrived'), 'soft', WAITING);
    for (const o of await W.allOthers(ask, state)) if (o.amount !== null) had.set(o.address, o.amount);
    for (let i = 0; i < 180 && watched === vault; i++) {
      await pause(10_000);
      if (document.visibilityState === 'hidden' || busy) continue;
      const s = await W.readVault(ask, vault, { code: at.code }).catch(() => null);
      if (!s || watched !== vault) continue;
      if (s.balance < balance) balance = s.balance; // a payment or a withdrawal in between
      if (s.balance > balance) { watched = null; itCame(s, balance); if (mine?.vault === vault) await show(s).catch(() => {}); continue; }
      const other = (await W.allOthers(ask, s)).filter((o) => o.amount !== null); // what wasn't read now is neither here nor gone
      const wrong = other.map((o) => ({ ...o, amount: o.amount - (had.get(o.address) ?? o.amount) })).filter((o) => o.amount > 0n);
      if (watched !== vault) continue;
      for (const o of other) had.set(o.address, o.amount);
      // The right dollars can still come, so it keeps looking.
      if (wrong.length) { kind = wrong[0].address; strayed = `${W.dollars(wrong[0].amount)} arrived, but in ${wrong[0].name}. Your agent can't pay with that. You can take it out below, under Take money out.`; say($('arrived'), 'no', strayed); if (mine?.vault === vault) await show(s).catch(() => {}); } else if (strayed && other.some((o) => o.address === kind && o.amount === 0n)) { strayed = ''; say($('arrived'), 'soft', WAITING); }
    }
    if (watched === vault) { watched = null; missed = { vault, balance }; say($('arrived'), strayed ? 'no' : 'soft', `${strayed || 'Nothing came in half an hour.'} This page stopped looking now. Press Look below to look again.`); }
  }
  // The text for the agent: everything it needs but the key, which is in its file.
  const words = (file, { perPayment, perDay }) => `You can buy from paid APIs (x402) with a wallet of your own: a vault on X Layer.
Its key is in the file ${file.name}. Keep that file secret, and never print it.

Get the program once. It is one file and needs Node 20 or newer:
curl -O https://x402-doctor.fizzl.eu/vault-agent.mjs

What is in the vault, and which sellers you may pay:
node vault-agent.mjs ${file.name}

Buy from a paid API:
node vault-agent.mjs ${file.name} "https://…" --max 0.01

--max is the most that one call may cost, in dollars. --dry-run shows the price and pays nothing. --help shows the rest.
It ends with 0 when it worked, and with 1 when nothing was paid. 2 means paid but no good answer, and 3 that it is not known if it was paid: then don't simply buy it again.
The vault pays at most ${W.dollars(perPayment)} at a time and ${perDay} times a day (UTC), and only sellers that pass a daily test.${perPayment === 0n || perDay === 0 ? ' Its owner stopped it for now: it pays nobody.' : ''}`;
  // The agents' files this page made, by vault and agent. Only that one fits which is the agent of the vault that is open.
  const files = new Map(); let handed = null;
  function handOver({ vault, rules }) {
    handed = files.get(`${vault} ${rules.agent}`) ?? null; $('hand').hidden = !handed; $('ownagent').hidden = Boolean(handed); $('nohand').hidden = true;
    if (handed) { $('handfile').textContent = handed.name; $('prompt').textContent = words(handed, rules); }
  }
  $('copyprompt').onclick = copying($('copyprompt'), () => $('prompt').textContent, $('prompt'));
  $('savehand').onclick = () => save(handed.name, handed.text);

  // ---- one's own

  let mine = null, key = null, sure = '', spare = null, filled = {}, asked = '';
  // The rules fields follow the vault, but what somebody typed or a new agent's address stays until it is on X Layer or another vault is opened.
  function fill(values) {
    for (const [id, value] of Object.entries(values)) {
      if (filled[id] === undefined || $(id).value === filled[id]) $(id).value = value;
      filled[id] = value;
    }
  }
  // `late`: nobody asked for it now. Then it is not shown over another vault, or over a newer state of this one.
  async function show(state, withKey, late) {
    const day = await W.today(ask, state).catch(() => null), r = state.rules, stopped = stoppedBy(r), demo = state.vault.toLowerCase() === list?.demo?.vault?.toLowerCase();
    if (late && (mine?.vault !== state.vault || mine.ownerNonce > state.ownerNonce)) return;
    if (mine?.vault !== state.vault) { key = null; spare = null; sure = ''; filled = {}; asked = ''; $('keyfile').value = ''; say($('keysays'), 'soft'); say($('actout'), 'soft'); say($('badgeout'), 'soft'); }
    if (told?.vault !== state.vault || told.ownerNonce !== state.ownerNonce || past && told.balance !== state.balance) forget(state.vault);
    mine = state;
    if (withKey) { key = withKey; $('paste2').value = ''; say($('keysays'), 'ok', 'This is the owner\'s key.'); }
    const used = !day ? '' : `, ${day.used}${day.looked < r.perDay ? ` of the first ${day.looked}` : ''} used today`;
    $('facts').replaceChildren(...[['vault', explorer('address', state.vault)], ['money', W.dollars(state.balance)], ...(state.okb > 0n ? [['OKB', 'some, by mistake? The contract can give it back']] : []),
      ['agent', stopped ? 'stopped: nobody can pay' : explorer('address', r.agent)], ['a payment', `at most ${W.dollars(r.perPayment)}`], ['a day', `${r.perDay} payments${used}`],
      ['seller list', r.list.toLowerCase() === at.list.toLowerCase() ? `the one of x402 Doctor, at most ${r.maxListAge / 86400} days old` : explorer('address', r.list, `not the one of x402 Doctor: ${r.list}`)],
      ...(r.token.toLowerCase() === W.TOKEN.address.toLowerCase() ? [] : [['pays in', explorer('address', r.token, `not USD₮0: ${r.token}`)]])]
      .flatMap(([name, what]) => { const dd = el('dd'); dd.append(what); return [el('dt', name), dd]; }));
    fill({ per2: W.typed(r.perPayment), day2: String(r.perDay), agent2: r.agent });
    if (key && asked !== state.vault) isLinked(asked = state.vault);
    $('pasterow').hidden = Boolean(key); $('owneracts').hidden = !key;
    if (key) { handOver(state); showStrays(state); }
    isSound(state, demo);
    $('mine').hidden = false; say($('openout'), 'soft');
    if (at.badge) showBadge(state);
  }
  // No word about adding money before it is known that my factory made the vault. All the rest stays: taking money out is always good.
  function isSound(state, demo) {
    const tell = (is) => {
      $('addmoney').hidden = is !== true; $('whose').hidden = is === true && Boolean(key);
      say($('whose'), is === false ? 'no' : 'soft', demo ? 'This is the demo vault. Its agent\'s key is public, and only I can take money out. Don\'t add any.'
        : is ? 'Whoever adds money, only the holder of this vault\'s key file can take it out. Is it yours? Open that file to go on. If it is not yours, send nothing to it.'
        : is === false ? 'Send nothing to this vault, also when your key file opens it. My factory didn\'t make it, and whoever did can have kept a way to take its money. Is there money in it? Then take it out now, with the key file.'
        : is === null ? 'This page could not check who made this vault. Send nothing to it now, and press Look again in a minute.' : 'Checking that my factory made this vault. Send nothing to it before this page says so.');
      if (key && is) into(state);
    };
    tell(ours.get(state.vault));
    if (!ours.has(state.vault)) fromFactory(state.vault).then((is) => { if (mine === state) tell(is); });
  }
  let strays = [];
  async function showStrays(state) {
    const found = await W.others(ask, state);
    if (mine !== state) return;
    strays = found; $('stray').hidden = !found.length;
    $('straysays').textContent = `There is also ${found.map((o) => `${W.dollars(o.amount)} in ${o.name}`).join(' and ')} in this vault. Your agent can't pay with it. Fill in an address above to take it out.`;
  }

  // ---- what happened in it: X Layer tells (contracts/agent-vault/history.mjs)

  let told = null, past = null; // the vault whose past is on the page or looked up now, as it was then; and that past, with a way to get more
  const ASK = 'Show what happened in this vault';
  function forget(vault) {
    const between = told && !past && told.vault === vault;
    told = past = null; $('pastpart').hidden = $('pastmore').hidden = true; $('pastlist').replaceChildren(); $('past').textContent = ASK; $('past').setAttribute('aria-disabled', 'false'); $('older').setAttribute('aria-disabled', 'false');
    say($('pastsays'), 'soft', between ? 'Something changed in this vault while this page was looking. Press the button again.' : '');
  }
  const when = (seconds) => `${new Date(seconds * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`;
  function shop(address) {
    const hosts = list?.sellers?.find((s) => same(s.pay_to, address))?.hosts ?? [];
    return explorer('address', address, hosts.length ? `${hosts[0]}${hosts.length > 1 ? ` (and ${hosts.length - 1} more)` : ''}` : undefined);
  }
  const allowed = (r) => (stoppedBy(r) ? 'The agent was stopped.' : `at most ${W.dollars(r.perPayment)} a payment, ${r.perDay} a day.`);
  function taken({ token, amount }) {
    if (same(token, W.TOKEN.address)) return W.dollars(amount);
    const other = W.OTHERS.find((o) => same(o.address, token));
    return other ? `${W.dollars(amount)} in ${other.name}` : same(token, W.zeroAddress) ? 'OKB' : 'another token';
  }
  // What the new rules changed besides the limits.
  function changed({ rules, before }) {
    const what = [['agent', 'a new agent'], ['token', 'another token'], ['list', 'another seller list'], ['maxListAge', 'another age for the seller list']].filter(([k]) => !same(String(rules[k]), String(before[k]))).map(([, t]) => t);
    return what.length ? ` With ${what.join(' and ')}.` : '';
  }
  const WHAT = {
    paid: (r) => [`The agent paid ${W.dollars(r.value)} to `, shop(r.to)],
    made: (r) => [stoppedBy(r.rules) ? 'The vault was made.' : `The vault was made: ${allowed(r.rules)}`],
    rules: (r) => [stoppedBy(r.rules) ? allowed(r.rules) : `New rules: ${allowed(r.rules)}${changed(r)}`],
    withdrawn: (r) => [`The owner took out ${taken(r)}, to `, explorer('address', r.to)],
    owner: () => ['The vault got another owner\'s key.'],
  };
  function tellPast() {
    const rows = [...past.paid, ...past.rows].sort(W.newest), all = past.paid.length === past.payments;
    $('pastlist').replaceChildren(...rows.map((r) => {
      const li = el('li'), what = el('p', null, 'what'), t = el('time', when(r.at), 'when');
      t.dateTime = new Date(r.at * 1000).toISOString(); what.append(...WHAT[r.kind](r), ' ', explorer('tx', r.tx, 'The transaction'));
      li.append(t, el('span', r.kind === 'paid' ? 'agent, ECDSA' : 'owner, ML-DSA-65', r.kind === 'paid' ? 'by' : 'by pq'), what); return li;
    }));
    $('pastmore').hidden = all; $('pastpart').hidden = false;
    // Everything that went out is known: then the rest of the sum is what came in.
    const out = [...past.paid.map((r) => r.value), ...past.rows.filter((r) => r.kind === 'withdrawn' && same(r.token, W.TOKEN.address)).map((r) => r.amount)].reduce((a, b) => a + b, 0n);
    const sum = all && past.from === null && !past.capped ? `${past.rows.some((r) => r.kind === 'withdrawn' && !same(r.token, W.TOKEN.address)) ? 'In USD₮0: ' : ''}${W.dollars(told.balance + out)} came in, ${W.dollars(out)} went out, and ${W.dollars(told.balance)} is there. ` : '';
    const missing = `${past.from === null ? '' : `Not everything from before ${when(past.from)} is here. `}${past.capped ? 'Of a day with more than 1,000 payments allowed, only the first 1,000 numbers were looked at. ' : ''}${past.others ? 'Its rules let it pay in another token than USD₮0: those payments are not here. ' : ''}`;
    const none = past.payments ? '' : missing ? 'This page found no payments of its agent in what it looked at. ' : 'Its agent paid nothing yet. ';
    say($('pastsays'), 'soft', `${none}${sum}${missing}This page looked it up on X Layer itself, at ${when(told.now)}.${list?.sellers && past.payments ? ' The names of shops are from today\'s seller list.' : ''}`);
  }
  // Not with act(): when another vault is opened meanwhile, or this one is changed, forget() drops it, and the button is there again at once.
  $('past').onclick = async () => {
    if (!mine || $('past').getAttribute('aria-disabled') === 'true') return;
    const look = told = { vault: mine.vault, ownerNonce: mine.ownerNonce };
    past = null; $('past').setAttribute('aria-disabled', 'true'); $('older').setAttribute('aria-disabled', 'false'); $('pastpart').hidden = true;
    say($('pastsays'), 'soft', 'Looking it up, block by block. That can take up to a minute…');
    try {
      const [is, now] = await Promise.all([fromFactory(look.vault), W.readVault(ask, look.vault, { code: at.code })]);
      if (is === false) throw new Error('My factory didn\'t make this vault. It can have written down things that never happened, so this page doesn\'t show its past.');
      if (!is) throw new Error('This page could not check who made this vault. Try again in a minute.');
      if (!now || now.ownerNonce < look.ownerNonce) throw new Error('X Layer doesn\'t show this vault as it is now. Try again in a minute.');
      const found = await W.history(ask, now, { since: at.since });
      if (told !== look) return;
      if (found.payments) say($('pastsays'), 'soft', `Its agent paid ${found.payments === 1 ? 'once' : `${found.payments} times`}. Looking up who got the money…`);
      const paid = await found.older();
      if (told !== look) return;
      told = now; past = { ...found, paid }; tellPast(); $('past').textContent = 'Look it up again';
      if (now.ownerNonce !== look.ownerNonce) await show(now, null, true);
    } catch (e) { if (told === look) { told = null; say($('pastsays'), 'no', message(e)); } }
    if (told === null || past) $('past').setAttribute('aria-disabled', 'false');
  };
  // An example for who has no vault: my own, with what its agent really bought.
  const MINE = '0x7769F18201Bd949c9aFC87067cBE088E5618fB32';
  $('mineis').href = `#${MINE}`;
  $('mineis').onclick = act($('mineis'), $('openout'), async () => { $('at').value = MINE; await look(MINE); history.replaceState(null, '', `#${MINE}`); $('past').onclick(); });
  $('older').onclick = act($('older'), $('pastsays'), async () => {
    say($('pastsays'), 'soft', 'Looking up older payments…');
    const p = past, more = await p.older().catch((e) => { if (past === p) throw e; });
    if (past !== p) return;
    p.paid.push(...more); tellPast();
    if ($('pastmore').hidden) $('pastlist').focus(); // the button that had it is gone
  });

  async function look(address) {
    if (!W.isAddress(address)) throw new Error('That is not an address.');
    const { code } = await contracts();
    say($('openout'), 'soft', 'Reading X Layer…');
    const state = await W.readVault(ask, address, { code });
    if (!state) { $('mine').hidden = true; mine = key = null; throw new Error('There is no vault of this kind at that address.'); }
    if (!ours.get(state.vault)) ours.delete(state.vault);
    asked = ''; await show(state);
  }
  // After a transaction: the vault as it is now. A node can be a block behind, or not answer: that takes nothing away from what happened.
  // The vault as it is after the change. false: read, and not changed. null: not read.
  async function settled(vault, changed) {
    let read = null;
    for (let i = 0; i < 8; i++) {
      const s = await W.readVault(ask, vault, { code: at.code }).catch(() => null);
      if (s && changed(s)) { if (mine?.vault === vault) await show(s); return s; }
      if (s) read = false;
      await pause(2000);
    }
    return read;
  }
  const BEFORE = 'The vault you had open before';
  const done = (vault, text, hash, seen, out = $('actout')) => say(out, 'ok', mine?.vault === vault ? `${text} ` : `${BEFORE} (${vault}): ${text} `, hash ? explorer('tx', hash, 'The transaction') : '', seen || mine?.vault !== vault ? '' : '. This page could not read the vault again: what is above can be old. Press Look in a minute.');
  const submit = (form, button, what) => { form.onsubmit = act(button, $('actout'), what, true); };
  const typed = () => $('at').value.trim();
  $('open').onsubmit = act($('look'), $('openout'), async () => { await look(typed()); history.replaceState(null, '', `#${mine.vault}`); });
  async function mineIs(text) {
    try {
      const k = W.openOwner(text);
      if (k.hash !== mine.ownerHash) throw new Error('This key file is not of this vault\'s owner.');
      await show(mine, k);
    } catch (e) { key = null; $('owneracts').hidden = true; $('whose').hidden = false; $('pasterow').hidden = false; say($('keysays'), 'no', message(e)); }
  }
  $('keyfile').onchange = async () => { if ($('keyfile').files[0]) await mineIs(await $('keyfile').files[0].text()); };
  $('paste2').oninput = async () => { if ($('paste2').value.trim()) await mineIs($('paste2').value); };
  submit($('fund'), $('add'), async () => {
    const n = W.units($('fundby').value), { vault, balance } = mine;
    if (n === 0n) throw new Error('Add more than nothing.');
    if (ours.get(vault) !== true) throw new Error('My factory didn\'t make this vault, or this page could not check it. Send nothing to it.');
    const hash = await sendMyself(W.fundCall(vault, n), $('actout'));
    $('fundby').value = '';
    done(vault, `${W.dollars(n)} added.`, hash, await settled(vault, (s) => s.balance !== balance));
  });
  // The vault is read again right before signing, for its next number and the time. If it isn't as shown, nothing is signed.
  // `is`: whether this very change is what happened, asked of the vault before and after it.
  async function change(call, text, is, { after, stops } = {}) {
    const shown = mine, k = key, read = () => W.readVault(ask, shown.vault, { code: at.code });
    let now = await read();
    // A node can be a block behind: then it gives an older number, and older money with it.
    for (let i = 0; i < 5 && now && now.ownerNonce < shown.ownerNonce; i++) { await pause(1000); now = await read(); }
    if (!now) throw new Error('X Layer doesn\'t show this vault now. Nothing was signed.');
    if (now.ownerNonce < shown.ownerNonce) throw new Error('X Layer\'s node is behind and shows an older state of this vault. Nothing was signed. Try again in a minute.');
    try { W.sameAsShown(shown, now); } catch (e) { await show(now); throw e; }
    // Its number moved: a change that seemed lost did arrive, maybe this very one. Doing it again could pay twice. Stopping twice does no harm.
    if (now.ownerNonce !== shown.ownerNonce && !stops) { await show(now); throw new Error('Something changed in this vault since you looked at it, maybe this very thing. Look at the money and the rules above first. Nothing was signed now: press the button again if you still want it.'); }
    // The vault says whether it happened. One transaction doesn't: an answer that got lost can have been sent twice, and then the second one
    // fails because the first one did it. And its number doesn't say which change it was.
    let hash = null, unsure = null;
    try { hash = await send(call(now, k), $('actout'), true, stops); } catch (e) { if (!(e.unsure || e.hash)) throw e; unsure = e; }
    const here = () => mine?.vault === shown.vault;
    if (!unsure && here()) after?.(); // before the vault is read again: then its fields follow what is on X Layer
    const seen = await settled(shown.vault, (s) => s.ownerNonce > now.ownerNonce);
    if (unsure && !seen) throw unsure.refused && seen === null ? Object.assign(new Error('X Layer refused one try, and this page can\'t read your vault now. Look at it before you try again.'), { hash: unsure.hash }) : unsure;
    if (unsure) {
      let sure = null; for (let i = 0; i < 6 && sure === null; i++) { if (i) await pause(2000); sure = await is(now, seen).catch(() => null); }
      if (sure === false) throw Object.assign(new Error('Another change of this vault came first, so this one did not happen. What you see above is how the vault is now.'), { hash: unsure.hash });
      if (sure === null) throw Object.assign(new Error(`The vault changed, but this page can't see if it was by this withdrawal. Don't do it again before you compared the money above, and looked at what left ${shown.vault} on the explorer.`), { hash: unsure.hash });
    }
    if (unsure && here()) { after?.(); await show(mine); }
    done(shown.vault, text, hash, seen);
  }
  const takeOut = (what, text) => change((now, k) => W.withdrawCall(now, k, what), text, (was, is) => W.wasWithdrawn(ask, was, is, what));
  $('newagent').onclick = act($('newagent'), $('actout'), async () => {
    const agentKey = W.generatePrivateKey(), { address } = W.privateKeyToAccount(agentKey);
    spare = agentFile(mine.vault, agentKey, `-${address.slice(2, 6)}`); save(spare.name, spare.text);
    $('agent2').value = address; files.set(`${mine.vault} ${address}`, spare);
    say($('actout'), 'soft', 'The new key is saved as a download. It counts after you press Change the rules. ', again(spare));
  });
  submit($('rules'), $('change'), async () => {
    const l = limits($('per2'), $('day2')), agent = $('agent2').value.trim();
    if (!W.isAddress(agent) || W.getAddress(agent) === W.zeroAddress) throw new Error('The agent\'s address is not an address.');
    await change((now, k) => W.setRulesCall(now, k, { ...now.rules, ...l, agent: W.getAddress(agent) }), `The new rules hold from now on: at most ${W.dollars(l.perPayment)} a payment, ${l.perDay} payments a day, by the agent ${W.getAddress(agent)}.`, async (_was, { rules: r }) => r.agent === W.getAddress(agent) && r.perDay === l.perDay && r.perPayment === l.perPayment, { after: () => { filled = {}; } });
  });
  $('stop').onclick = act($('stop'), $('actout'), () => change((now, k) => W.setRulesCall(now, k, { ...now.rules, perDay: 0 }), 'Stopped. The agent can\'t pay any more. If its key was stolen, make a new key for it before you set a number of payments again.', async (_was, { rules: r }) => stoppedBy(r), { stops: true }), true);
  submit($('out'), $('take'), async () => {
    const to = $('outto').value.trim(), amount = W.units($('outby').value);
    if (!W.isAddress(to)) throw new Error('That is not an address to withdraw to.');
    if (amount > mine.balance) throw new Error(`There is ${W.dollars(mine.balance)} in this vault. If there should be more, press Look and try again.`);
    W.withdrawCall(mine, key, { to, amount }); // says what is wrong with it before the question
    if (sure !== `${mine.vault} ${to} ${amount}`) { sure = `${mine.vault} ${to} ${amount}`; say($('actout'), '', `Send ${W.dollars(amount)} on X Layer to ${to}? Press Withdraw again to do it.`); return; }
    sure = '';
    await takeOut({ to: W.getAddress(to), amount }, `${W.dollars(amount)} went to ${to}.`);
  });

  $('strayout').onclick = act($('strayout'), $('actout'), async () => {
    const to = $('outto').value.trim(), [one] = strays;
    if (!W.isAddress(to)) throw new Error('Fill in the address it should go to first, at Withdraw.');
    const ask2 = `${mine.vault} ${to} ${one.address}`;
    if (sure !== ask2) { sure = ask2; say($('actout'), '', `Send ${W.dollars(one.amount)} of ${one.name} on X Layer to ${to}? Press Take that out again to do it.`); return; }
    sure = '';
    await takeOut({ to: W.getAddress(to), amount: one.amount, what: one.address }, `${W.dollars(one.amount)} of ${one.name} went to ${to}.`);
  }, true);

  // The owner's tool (contracts/agent-vault/owner-tool.mjs), with the address of the vault that is open here in it. Never a key.
  $('tool').onclick = act($('tool'), $('toolsays'), async () => {
    const vault = mine?.vault, r = await fetch('/vault-owner-tool.html').catch(() => null), text = r?.ok ? await r.text() : '', field = 'placeholder="0x…" value=""';
    if (!text.includes(field)) throw new Error('My server didn\'t give the file. Try again in a moment.');
    save(vault ? `vault-${vault.slice(2, 10)}-owner-tool.html` : 'vault-owner-tool.html', vault ? text.replace(field, `placeholder="0x…" value="${vault}"`) : text, 'text/html');
    say($('toolsays'), 'ok', vault ? `Saved as a download, with the address ${vault} in it. Keep it next to your key file.` : 'Saved as a download. Keep it next to your key file, and write down your vault\'s address too.');
  });

  // ---- AFUEL: a wallet on Solana, linked to the vault for free checks at x402 Doctor

  const showLink = (linked, text) => { $('link').textContent = linked ? 'Link another AFUEL wallet' : 'Link my AFUEL wallet'; $('unlink').hidden = !linked; say($('afuelsays'), 'soft', text); };
  const UNLINKED = 'Link the Solana wallet that holds your AFUEL. Nothing is moved and it costs nothing: you sign one text with that wallet, and this page signs it with your key file.';
  let turn = 0; // the last thing asked or done about a link: an answer to something older is not shown
  // `now` is the server's time, also when it can't read the link.
  const linkOf = (vault) => fetch(`/api/v1/vault/afuel?vault=${vault}`).then(async (r) => ({ now: new Date(r.headers.get('date') || NaN), ...await r.json() })).catch(() => null);
  async function isLinked(vault) {
    showLink(false, UNLINKED);
    const mineNow = ++turn, d = await linkOf(vault);
    if (mine?.vault !== vault || turn !== mineNow) return;
    if (d?.linked) showLink(true, `Linked to an AFUEL wallet since ${d.since.slice(0, 10)}. To end that, this vault's key file is enough.`);
    else if (d?.linked !== false) showLink(true, `Whether this vault is linked can't be read now${d?.message ? `: ${d.message}` : '. Press Look in a minute.'}`);
  }
  const linking = (unlink) => async () => {
    const { vault } = mine;
    try { await link(vault, key, unlink); } catch (e) { throw mine?.vault === vault ? e : new Error(`The vault you had open before (${vault}): ${message(e)}`); }
  };
  async function link(vault, k, unlink) {
    // Whoever has the agent's key uses the free checks of a linked wallet, and the key of the demo is public.
    if (!unlink && vault.toLowerCase() === list?.demo?.vault?.toLowerCase()) throw new Error('Not this vault: the key of its agent is public, so everybody would use up the free checks of your wallet.');
    if (!unlink && !(await fromFactory(vault))) throw new Error('My factory didn\'t make this vault, or this page could not check it. Press Look first. Nothing was linked.');
    let wallet = null, sol = null;
    const no = (e) => { throw e?.code === 4001 ? new Error('You said no in your wallet. Nothing changed.') : e; };
    if (!unlink) { // ending a link takes the vault's key alone
      sol = window.phantom?.solana || window.okxwallet?.solana || window.solana;
      if (!sol?.signMessage) throw new Error('There is no Solana wallet in this browser. Open this page in a browser with Phantom or OKX Wallet.');
      say($('actout'), 'soft', 'Your Solana wallet asks for your permission…');
      wallet = ((await sol.connect().catch(no))?.publicKey ?? sol.publicKey).toString();
    }
    // The server's time: a clock that is off would make a text that is too old, or one that nothing after it is newer than.
    const now = new Date((await linkOf(vault))?.now ?? NaN);
    if (Number.isNaN(now.getTime())) throw new Error('The server gave no answer. Try again in a minute.');
    const time = now.toISOString();
    const text = W.linkMessage({ vault, wallet, at: time, unlink }), signature = sol && (await sol.signMessage(new TextEncoder().encode(text), 'utf8').catch(no)).signature;
    const r = await fetch('/api/v1/vault/afuel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ vault, wallet, at: time, unlink, ...(signature ? { wallet_signature: W.base58(signature) } : {}), ...W.ownerLinks(k, text) }) });
    const d = await r.json().catch(() => null);
    if (!r.ok) throw new Error(d?.message || (r.status === 429 ? 'Too many tries at once. Wait a minute.' : 'The server gave no answer. Try again in a minute.'));
    const here = mine?.vault === vault; turn++;
    if (here) showLink(!unlink, unlink ? UNLINKED : `Linked to ${wallet}.`);
    say($('actout'), 'ok', here ? '' : `The vault you had open before (${vault}): `, unlink ? 'The link is gone. Its agent has no free checks from that wallet any more.' : 'Linked. Its agent now has the free checks of that wallet, if it holds at least 100,000 AFUEL.');
  }
  $('link').onclick = act($('link'), $('actout'), linking(false));
  $('unlink').onclick = act($('unlink'), $('actout'), linking(true));

  // ---- a badge in an ordinary wallet that names the vault (VaultBadge.sol): that wallet and the vault's key sign for each other

  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase(), isoDay = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
  const NO_BADGE = 'A badge that can\'t be sold or sent on, in the wallet of this browser. It shows that this wallet and this vault\'s post-quantum key signed for each other. Everybody can then see that they belong together, also after you take it back.';
  let badgeOf = null, looks = 0;
  async function showBadge(state) {
    const n = ++looks; if (badgeOf !== state.vault) { badgeOf = state.vault; say($('badgesays'), 'soft'); $('unbadge').hidden = true; }
    const there = await W.readBadge(ask, at.badge, state.vault).catch(() => null);
    if (mine !== state || n !== looks) return;
    if (there?.holder) { const dd = el('dd'); dd.append(explorer('address', there.holder), ` has it since ${isoDay(there.since)}${there.current ? '' : ', for an older key of this vault'}`); $('facts').append(el('dt', 'badge'), dd); }
    say($('badgesays'), 'soft', !there ? 'Whether this vault has a badge can\'t be read now. Press Look in a minute.' : !there.holder ? NO_BADGE : there.current ? `It is in the wallet ${there.holder}. You can put it in another wallet, or take it back.` : `It is in the wallet ${there.holder}, for the key this vault had before. Put it in again and it names the key of now.`);
    $('unbadge').hidden = !there?.holder;
  }
  // Sends what was signed when the badge was as in `was`, and looks at the badge itself to see whether it happened.
  async function badgeChange(vault, call, was, right, text, out = $('badgeout')) {
    let hash = null, unsure = null, there = null;
    try { hash = await send(call, out, true); } catch (e) { if (!(e.unsure || e.hash)) throw e; unsure = e; }
    for (let i = 0; i < 8; i++) {
      there = await W.readBadge(ask, at.badge, vault).catch(() => null);
      if (there && there.number > was.number) break;
      there = null; await pause(2000);
    }
    if (there && !right(there)) throw Object.assign(new Error('Another change of this badge came first. Press Look to see how it is now.'), { hash: hash ?? unsure?.hash });
    if (!there && unsure) throw unsure;
    if (mine?.vault === vault) { const s = await W.readVault(ask, vault, { code: at.code }).catch(() => null); if (mine?.vault === vault) await show(s && s.ownerNonce >= mine.ownerNonce ? s : mine, null, true); } // a node that is behind would show a stopped agent as running
    done(vault, text, hash, there, out);
  }
  // The vault and its badge as they are now: what both sign rests on it.
  async function forBadge(shown) {
    const now = await W.readVault(ask, shown.vault, { code: at.code });
    if (!now) throw new Error('X Layer doesn\'t show this vault now. Nothing was signed.');
    try { W.sameAsShown(shown, now); } catch (e) { await show(now, null, true); throw e; }
    return [now, await W.readBadge(ask, at.badge, shown.vault)];
  }
  $('badge').onclick = act($('badge'), $('badgeout'), async () => {
    const wallet = theWallet(), k = key, shown = mine; // another vault can be opened while the wallet asks
    say($('badgeout'), 'soft', 'Your wallet asks for your permission…');
    const from = await onXLayer(wallet), [now, there] = await forBadge(shown);
    if (!(await fromFactory(shown.vault))) throw new Error('My factory didn\'t make this vault, or this page could not check it. Press Look first. Nothing was signed.');
    if (there.holder && there.current && same(there.holder, from)) throw new Error('That wallet has this badge already. To use another wallet, choose it in your wallet first.');
    const signature = await walletSigns(wallet, now, there, from, $('badgeout'));
    await claim(now, there, k, from, signature, $('badgeout'));
  }, false, true);
  const walletSigns = (wallet, state, there, from, out, more = '') => {
    say(out, 'soft', `Your wallet asks you to sign a text. It moves no money.${more}`);
    return wallet.request({ method: 'eth_signTypedData_v4', params: [from, W.badgeAsk(state, there, from)] }).catch((e) => { throw e?.code === 4001 ? new Error('You said no in your wallet. Nothing was sent.') : e; });
  };
  const claim = (state, there, k, from, signature, out) => badgeChange(state.vault, W.badgeCall(state, there, k, from, signature), there, (b) => b.holder && same(b.holder, from) && b.current, `The badge is in the wallet ${from}. Not every wallet shows it by itself. It is token ${BigInt(state.vault)} of the contract ${at.badge}.`, out);
  // For a vault that is being made: the wallet signs before it is there. `coming`: what it will be. null when the tick is taken away meanwhile:
  // a wallet that never answers doesn't keep anybody from making a vault.
  let untick = null;
  const NO_ANSWER = ' Does it ask nothing? Take the tick away, and your vault is made without a badge.';
  $('withbadge').onchange = () => { showSender(sender); if (!$('withbadge').checked) untick?.(); };
  async function beforehand(coming) {
    if (badging) throw new Error('Another badge is still on its way. Nothing was sent. Try again in a minute.');
    const wallet = theWallet(), out = $('createout'); let over = false;
    badging = true; busy = false; // a wallet can take its time: an agent can be stopped meanwhile
    const signs = async () => {
      say(out, 'soft', `Your wallet asks for your permission…${NO_ANSWER}`);
      const from = await onXLayer(wallet), since = Date.now();
      const [there, block] = await Promise.all([W.readBadge(ask, at.badge, coming.vault), ask('eth_getBlockByNumber', ['latest', false])]), state = { ...coming, now: Number(BigInt(block.timestamp)) };
      if (over) return null;
      W.sameAsShown(state, state); // the time: a signature is good for 15 minutes, by X Layer's clock
      return { state, there, from, since, signature: await walletSigns(wallet, state, there, from, out, NO_ANSWER) };
    };
    let badge = null;
    try { badge = await Promise.race([signs(), new Promise((go) => { untick = () => go(null); })]); return badge; } finally {
      over = true; untick = null; if (!badge) badging = false;
      while (busy) await pause(500); // a stop that is on its way goes first
      busy = true;
    }
  }
  const noBadge = (vault, e) => say($('createbadge'), 'no', 'Your vault ', explorer('address', vault), ` is there, but this page doesn't see its badge in your wallet. ${message(e)} You can also do it later: open that vault below with its key file.`, ...(e?.hash ? [' ', explorer('tx', e.hash, 'The transaction')] : []));
  async function putIn({ state, there, from, since, signature }, k) {
    try {
      for (let i = 0; ; i++) {
        if (Date.now() - since > 14 * 60_000) throw new Error('It took more than 14 minutes, and what your wallet signed is good for 15. So it was not sent.');
        // A node can be a block late, and not know the vault yet.
        try { await claim(state, there, k, from, signature, $('createbadge')); break; } catch (e) { if (i > 2 || !['not_a_vault', 'refused', 'busy'].includes(e.said)) throw e; }
        await pause(3000);
      }
    } catch (e) { noBadge(state.vault, e); }
    badging = false;
  }
  $('unbadge').onclick = act($('unbadge'), $('badgeout'), async () => {
    const k = key, [now, there] = await forBadge(mine);
    if (!there.holder) throw new Error('This vault has no badge.');
    await badgeChange(now.vault, W.dropBadgeCall(now, there, k), there, (b) => !b.holder, 'The badge is gone. X Layer still has the record that it was there.');
  }, false, true);

  $('copy').onclick = copying($('copy'), () => $('secret').textContent, $('secret'));

  // ---- start

  const linked = () => /^#0x[0-9a-fA-F]{40}$/.test(location.hash) && location.hash.slice(1);
  async function fromLink() {
    if (!linked() || (!$('mine').hidden && linked().toLowerCase() === mine?.vault.toLowerCase())) return;
    $('at').value = linked(); $('mine').hidden = true;
    await look(linked()).catch((e) => say($('openout'), 'no', message(e)));
    $('manage').scrollIntoView();
  }
  addEventListener('hashchange', fromLink);
  async function start() {
    showMost();
    const hide = () => { $('rob').hidden = $('gorob').hidden = true; };
    let there; try { there = await load(); } catch (e) { hide(); throw e; }
    if (!there) { hide(); say($('read'), 'soft', 'The contracts are written and tested, but not on X Layer yet. The check below works already: that is X Layer itself.'); say($('createout'), 'soft', 'Not possible yet: the contracts are not on X Layer.'); return; }
    $('example').hidden = false;
    await fromLink();
    if (list?.demo) { $('rob').hidden = $('gorob').hidden = false; return showDemo(); }
    hide();
    say($('read'), 'soft', !list ? 'The seller list can\'t be read right now. Your vault can.' : list.on_chain.total ? `${list.on_chain.total} sellers on the list, tested ${list.on_chain.tested}.` : `The seller list is ${list.on_chain.sequence ? 'empty right now' : 'still empty'}: a vault can be made, but it can't pay anybody until there are sellers on it.`);
  }
  // A node or the server that doesn't answer is often back a moment later: then all of it can be asked again, without a new page (and a key that was just made).
  const begin = () => start().then(() => {
    if (document.activeElement === $('reread')) $('gorob').focus(); // the button goes: whoever uses a keyboard stays here
    $('rereadrow').hidden = true;
  }, (e) => { say($('read'), 'no', message(e)); $('rereadrow').hidden = false; });
  $('reread').onclick = act($('reread'), $('read'), () => { say($('read'), 'soft', 'Reading X Layer…'); return begin(); });
  begin();
})();
