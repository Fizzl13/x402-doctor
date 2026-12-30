// The page /vault. What it knows about the contracts is in /vendor/agent-vault.js (contracts/agent-vault/wallet.mjs). Keys stay in this page:
// they are not stored, and go to no server.
(() => {
  'use strict';
  const W = window.AgentVault, $ = (id) => document.getElementById(id);
  const el = (tag, text, cls) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; };
  const say = (where, cls, ...what) => { where.className = cls; where.replaceChildren(...what); };
  const explorer = (kind, id, text) => { const a = el('a', text || id, 'mono'); a.href = `https://www.oklink.com/x-layer/${kind}/${encodeURIComponent(id)}`; a.target = '_blank'; a.rel = 'noopener'; return a; };
  const CHAIN = '0xc4';
  let list = null; // /api/v1/vault/list: the contracts, the sellers and the demo vault

  const ask = W.rpc();
  const message = (e) => (e?.code === 4001 ? 'You said no in your wallet. Nothing was sent.' : e?.shortMessage || e?.message || 'Something went wrong. Try again.');
  // One click, one action: the button waits, and an error is said next to it.
  const act = (button, out, what) => async (event) => {
    event?.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    try { await what(); } catch (e) { say(out, 'no', message(e)); }
    button.disabled = false;
  };

  // ---- the wallet in the browser: it only pays the network fee

  async function send(tx, out) {
    const wallet = window.okxwallet || window.ethereum;
    if (!wallet) throw new Error('There is no wallet in this browser. Open this page in the browser of OKX Wallet or MetaMask, or add one of them.');
    say(out, 'soft', 'Your wallet asks for your permission…');
    const [from] = await wallet.request({ method: 'eth_requestAccounts' });
    if (await wallet.request({ method: 'eth_chainId' }) !== CHAIN) {
      try { await wallet.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN }] }); } catch (e) {
        if (e?.code === 4001) throw e;
        await wallet.request({ method: 'wallet_addEthereumChain', params: [{ chainId: CHAIN, chainName: 'X Layer', nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: ['https://rpc.xlayer.tech'], blockExplorerUrls: ['https://www.oklink.com/x-layer'] }] });
      }
      if (await wallet.request({ method: 'eth_chainId' }) !== CHAIN) throw new Error('Switch your wallet to X Layer first.');
    }
    const would = await W.simulate(ask, { from, to: tx.to, data: tx.data });
    if (!would.through) throw new Error(`X Layer would refuse this: ${would.said}. Nothing was sent.`);
    const hash = await wallet.request({ method: 'eth_sendTransaction', params: [{ from, to: tx.to, data: tx.data }] });
    say(out, 'soft', 'Sent. Waiting for X Layer… ', explorer('tx', hash, 'See it'));
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const receipt = await ask('eth_getTransactionReceipt', [hash]).catch(() => null);
      if (receipt?.status === '0x1') return hash;
      if (receipt) throw new Error('X Layer refused it. Nothing changed but the network fee.');
    }
    throw new Error('X Layer has not confirmed it yet. Look at your wallet before you try again.');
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
    const state = await W.readVault(ask, list.demo.vault, { code: list.vault_code });
    if (!state) throw new Error('The demo vault can\'t be read right now.');
    const day = await W.today(ask, state);
    $('balance').textContent = W.dollars(state.balance);
    $('paid').textContent = String(day.used);
    $('sellers').textContent = String(list.on_chain.total);
    $('score').hidden = false;
    say($('read'), 'soft', `Read from X Layer at ${new Date(state.now * 1000).toISOString().slice(11, 16)} UTC. The vault: `, explorer('address', state.vault));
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
        const now = await W.readVault(ask, state.vault, { code: list.vault_code }), next = await W.today(ask, now);
        const one = (await W.robberies(now, agent, { sellers: listed(), n: next.next ?? 0 })).find((x) => x.id === t.id);
        const r = await W.simulate(ask, one);
        if (!r.through) say(out, t.honest ? '' : 'no', el('span', t.honest ? `Refused: ${r.said}. The agent has used up its payments of today.` : `X Layer refuses it: ${r.said}. `), t.honest ? '' : el('span', one.why, 'why'));
        else if (t.honest) say(out, 'ok', 'X Layer would let this through. ', el('span', one.why, 'why'));
        else say(out, 'no', 'X Layer would let this through! Tell me at frits@fizzl.eu.');
      });
      li.append(el('span', t.label), b, out);
      return li;
    }));
  }

  // ---- making one

  let made = null, owner = null;
  function save(name, text) {
    const a = el('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = name;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }
  function limits(per, day) {
    const perPayment = W.units(per.value), perDay = /^\d{1,6}$/.test(day.value.trim()) ? Number(day.value) : NaN;
    if (Number.isNaN(perDay)) throw new Error('The number of payments a day is a whole number.');
    return { perPayment, perDay };
  }
  function showMost() {
    try { const l = limits($('per'), $('day')); say($('most'), 'soft', `So at most ${W.dollars(l.perPayment * BigInt(l.perDay))} a day.`); } catch (e) { say($('most'), 'no', message(e)); }
  }
  const mayCreate = () => { $('create').disabled = !(owner && list?.factory); };
  $('newkey').onclick = () => {
    made = W.newOwner(); owner = null;
    save(`vault-owner-key-${made.key.hash.slice(2, 10)}.json`, made.file);
    $('newkey').textContent = 'Make another key'; $('newkey').classList.add('quiet');
    $('again').hidden = false; $('check').value = '';
    say($('keyout'), 'soft', 'Saved as a download. Put it somewhere safe, then open it here.');
    mayCreate();
  };
  $('check').onchange = async () => {
    try {
      const key = W.openOwner(await $('check').files[0].text());
      if (key.hash !== made.key.hash) throw new Error('That is another key file, not the one you just saved.');
      owner = key; say($('keyout'), 'ok', 'Good, that is your key.');
    } catch (e) { owner = null; say($('keyout'), 'no', message(e)); }
    mayCreate();
  };
  $('per').oninput = $('day').oninput = showMost;
  $('create').onclick = act($('create'), $('createout'), async () => {
    const own = $('agent').value.trim(), agentKey = own ? null : W.generatePrivateKey();
    const rules = W.rulesOf({ agent: own || W.privateKeyToAccount(agentKey).address, list: list.on_chain.list, ...limits($('per'), $('day')) });
    const salt = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const tx = W.createCall({ factory: list.factory, code: list.vault_code, owner, rules, salt });
    const hash = await send(tx, $('createout'));
    const state = await W.readVault(ask, tx.vault, { code: list.vault_code });
    if (!state || state.ownerHash !== owner.hash) throw new Error('The vault can\'t be read yet. Look it up below in a minute.');
    const file = JSON.stringify({ what: 'Fizzl agent vault: for the agent', network: 'X Layer', vault: tx.vault, ...(agentKey ? { agent_key: agentKey } : { agent: rules.agent }), code: list.vault_code, list: 'https://x402-doctor.fizzl.eu/api/v1/vault/list' }, null, 2) + '\n';
    const again = el('button', 'Save the agent\'s file', 'quiet'); again.type = 'button'; again.onclick = () => save('vault-agent.json', file);
    if (agentKey) save('vault-agent.json', file);
    say($('createout'), 'ok', 'Your vault is there: ', explorer('address', tx.vault), '. ', explorer('tx', hash, 'The transaction'), '. Add money below. ', again);
    $('at').value = tx.vault; history.replaceState(null, '', `#${tx.vault}`);
    await open();
  });

  // ---- one's own

  let mine = null, key = null;
  async function open() {
    const at = $('at').value.trim();
    if (!W.isAddress(at)) throw new Error('That is not an address.');
    if (!list?.vault_code) throw new Error('The contracts are not on X Layer yet.');
    say($('openout'), 'soft', 'Reading X Layer…');
    const state = await W.readVault(ask, at, { code: list.vault_code });
    if (!state) { $('mine').hidden = true; throw new Error('There is no vault of this kind at that address.'); }
    const day = await W.today(ask, state), r = state.rules, stopped = r.agent === W.zeroAddress || r.perDay === 0;
    if (mine?.vault !== state.vault) { key = null; $('keyfile').value = ''; $('owneracts').hidden = true; say($('keysays'), 'soft'); say($('actout'), 'soft'); }
    mine = state;
    $('facts').replaceChildren(...[['vault', explorer('address', state.vault)], ['money', W.dollars(state.balance)], ['agent', stopped ? 'stopped: nobody can pay' : explorer('address', r.agent)], ['a payment', `at most ${W.dollars(r.perPayment)}`], ['a day', `${r.perDay} payments, ${day.used}${day.looked < r.perDay ? ' of the first ' + day.looked : ''} used today`], ['seller list', r.list.toLowerCase() === list.on_chain.list.toLowerCase() ? 'the one of x402 Doctor' : explorer('address', r.list)]]
      .flatMap(([name, what]) => { const dd = el('dd'); dd.append(what); return [el('dt', name), dd]; }));
    if (document.activeElement !== $('per2') && document.activeElement !== $('day2')) { $('per2').value = W.dollars(r.perPayment).replace(/[$,]/g, ''); $('day2').value = r.perDay; }
    $('mine').hidden = false; say($('openout'), 'soft');
  }
  const submit = (form, what) => { const b = form.querySelector('button'); form.onsubmit = act(b, $('actout'), what); };
  $('open').onsubmit = act($('open').querySelector('button'), $('openout'), async () => { await open(); history.replaceState(null, '', `#${mine.vault}`); });
  submit($('fund'), async () => { const n = W.units($('fundby').value); const h = await send(W.fundCall(mine.vault, n), $('actout')); $('fundby').value = ''; await open(); say($('actout'), 'ok', `${W.dollars(n)} added. `, explorer('tx', h, 'The transaction')); });
  $('keyfile').onchange = async () => {
    try {
      const k = W.openOwner(await $('keyfile').files[0].text());
      if (k.hash !== mine.ownerHash) throw new Error('This key file is not of this vault\'s owner.');
      key = k; $('owneracts').hidden = false; say($('keysays'), 'ok', 'This is the owner\'s key.');
    } catch (e) { key = null; $('owneracts').hidden = true; say($('keysays'), 'no', message(e)); }
  };
  // The vault is read again right before signing: the signature names its next number and a deadline of 15 minutes.
  const change = async (call, done) => { await open(); const h = await send(call(), $('actout')); await open(); say($('actout'), 'ok', `${done} `, explorer('tx', h, 'The transaction')); };
  submit($('rules'), () => { const l = limits($('per2'), $('day2')); return change(() => W.setRulesCall(mine, key, { ...mine.rules, ...l }), 'The new rules hold from now on.'); });
  $('stop').onclick = act($('stop'), $('actout'), () => change(() => W.setRulesCall(mine, key, { ...mine.rules, perDay: 0 }), 'Stopped. The agent can\'t pay any more. Set a number of payments a day to start it again.'));
  submit($('out'), () => {
    const to = $('outto').value.trim(), amount = W.units($('outby').value);
    if (!W.isAddress(to)) throw new Error('That is not an address to withdraw to.');
    return change(() => W.withdrawCall(mine, key, { to: W.getAddress(to), amount }), `${W.dollars(amount)} is on its way to ${to}.`);
  });

  $('copy').onclick = async () => {
    try { await navigator.clipboard.writeText($('secret').textContent); $('copy').textContent = 'Copied'; } catch { getSelection().selectAllChildren($('secret')); $('copy').textContent = 'Selected'; }
    setTimeout(() => { $('copy').textContent = 'Copy key'; }, 2000);
  };

  // ---- start

  async function start() {
    showMost();
    const r = await fetch('/api/v1/vault/list'), d = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (d.error === 'not_deployed') { $('rob').hidden = $('gorob').hidden = true; say($('read'), 'soft', 'The contracts are written and tested, but not on X Layer yet. The check below works already: that is X Layer itself.'); say($('createout'), 'soft', 'Not possible yet: the contracts are not on X Layer.'); return; }
      throw new Error(d.message || 'This page could not reach the server.');
    }
    list = d; mayCreate();
    if (/^#0x[0-9a-fA-F]{40}$/.test(location.hash)) { $('at').value = location.hash.slice(1); await open().catch((e) => say($('openout'), 'no', message(e))); $('manage').scrollIntoView(); }
    if (d.demo) await showDemo(); else { $('rob').hidden = $('gorob').hidden = true; say($('read'), 'soft', `${d.on_chain.total} sellers on the list, tested ${d.on_chain.tested}.`); }
  }
  start().catch((e) => say($('read'), 'no', message(e)));
})();
