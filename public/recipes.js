// /recipes: the search box over the list. /recipes/<slug>: the copy buttons. Without this script both pages still work.
(() => {
  const find = document.getElementById('find');
  if (find) {
    const q = document.getElementById('q'), hits = document.getElementById('hits');
    const rows = [...document.querySelectorAll('.recs li')];
    const groups = [...document.querySelectorAll('.grp-recipes')];
    const show = () => {
      const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
      let n = 0;
      for (const li of rows) {
        const text = `${li.textContent} ${li.dataset.t}`.toLowerCase();
        li.hidden = !words.every((w) => text.includes(w));
        if (!li.hidden) n++;
      }
      for (const g of groups) g.hidden = !g.querySelector('li:not([hidden])');
      hits.textContent = !words.length ? '' : n ? `${n} recipe${n === 1 ? '' : 's'}` : 'No recipe for that. Check your endpoint above: Doctor tells you what it sees.';
    };
    find.hidden = false;
    q.addEventListener('input', show);
    q.form.addEventListener('submit', (e) => { e.preventDefault(); show(); });
    if (q.value) show(); // the browser filled it in again after "back"
  }
  for (const button of document.querySelectorAll('.copy')) {
    button.hidden = false;
    button.addEventListener('click', async () => {
      const pre = button.parentElement.querySelector('pre');
      try { await navigator.clipboard.writeText(pre.textContent); button.textContent = 'Copied'; } catch { getSelection().selectAllChildren(pre); button.textContent = 'Selected'; }
      setTimeout(() => { button.textContent = 'Copy'; }, 1600);
    });
  }
})();
