// The HTML of the public recipe pages: what goes into list.html (every recipe) and recipe.html (one
// recipe), as [placeholder, value] pairs for lib/page-meta.js, and the same list as JSON for agents.
const { GROUPS, recipeBook } = require('../recipe-book');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// `code` in the text of a recipe
const rich = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
const every = (name) => new RegExp(`\\{\\{${name}\\}\\}`, 'g');
const put = (values) => Object.entries(values).map(([name, value]) => [every(name), () => value]);
const LEVEL = { fail: 'a failure: buyers can\'t pay', warn: 'a warning', info: 'a tip: nothing is broken' };
const words = (s) => String(s).replace(/\s+/g, ' ').trim();

// x402 Doctor inside the agent a person already works with. The key is for the paid fix; nobody needs it to start.
const box = (label, text) => `      <div class="code"><h3>${esc(label)}</h3><div class="box"><pre tabindex="0"><code>${esc(text)}</code></pre><button class="copy" type="button" hidden>Copy</button></div></div>`;
const CONNECT = `  <section class="row" id="connect">
    <div class="side">
      <h2>Use it in Claude or Cursor</h2>
      <p class="note">The quick check is free, without a wallet.</p>
    </div>
    <div class="main">
${[
    box('Claude on the web or in the app: Plugins, Add, Add marketplace', 'Fizzl13/x402-doctor'),
    box('Claude Code', '/plugin marketplace add Fizzl13/x402-doctor\n/plugin install x402-doctor@fizzl'),
    box('Cursor, and any other app with MCP: the server address', 'https://x402-doctor.fizzl.eu/mcp'),
  ].join('\n')}
      <p>Then ask: “Check my x402 endpoint”, with its address.</p>
      <details><summary>Pay once, and let your agent buy the fixes</summary>
      <p>The fix (<code>x402_fix</code>, $0.05) is paid over x402, or with a prepaid key. One x402 payment of $0.80 to <code>GET https://x402-doctor.fizzl.eu/api/v1/credits/1000</code> gives you a key (<code>xdc_…</code>) with 1,000 credits, valid for a year. A fix costs 50.</p>
      <p>Send the key with the connection, for example in Claude Code:</p>
${box('With a key', 'claude mcp add --transport http x402-doctor \\\n  https://x402-doctor.fizzl.eu/mcp \\\n  --header "Authorization: Bearer xdc_YOUR_KEY"')}
      <p>Keep it like a password: whoever has the key can spend the credits.</p>
      </details>
    </div>
  </section>
`;

// The paid way out, for who doesn't want to repair it alone. Prices and terms are those of fizzl.eu/audit.
const AUDIT = `  <section class="row" id="audit">
    <div class="side">
      <h2>Rather have it done for you?</h2>
    </div>
    <div class="main">
      <p>I check every paid route of your API the way a buyer's agent does, and send you a fix list in plain language within 3 working days. Once you've repaired it, I check again. €149 for one API, or €349 and I make the changes too.</p>
      <p><a class="btn" href="https://fizzl.eu/audit/">See the audit</a></p>
    </div>
  </section>
`;

// The reason without the check's own message in front, which the page shows on its own.
function reason(r) {
  const why = words(r.fix.why);
  const message = words(r.message);
  // "GET 429: a caller …" and "GET 502. This answer …": the page has the answer in its title
  const rest = (why.startsWith(message) ? why.slice(message.length).trim() : why).replace(/^(GET|POST) [^:.]{1,40}[:.] /, '');
  return rest ? rest[0].toUpperCase() + rest.slice(1) : message;
}

function cut(s, max) {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1).replace(/\s+\S*$/, '').replace(/[,;:.]$/, '')}…`;
}

function listFill({ missing = false } = {}) {
  const book = recipeBook();
  const html = GROUPS.map((g) => `  <section class="row grp-recipes" id="${g.id}">
    <div class="side">
      <h2>${esc(g.name)}</h2>
      <p class="note">${esc(g.text)}</p>
    </div>
    <div class="main">
      <ul class="recs">
${book.filter((r) => r.group === g.id).map((r) => `        <li data-t="${esc(words(`${r.check} ${r.message} ${r.fix.title} ${r.find}`))}"><a href="/recipes/${r.slug}">${esc(r.title)}</a></li>`).join('\n')}
      </ul>
    </div>
  </section>
`).join('\n');
  return [...put({ count: String(book.length), audit: AUDIT, connect: CONNECT, missing: missing ? '<p class="sub"><b>There is no recipe at this address.</b> Here are all of them.</p>' : '' }), ['<!--recipes-->', () => html]];
}

// null when there is no such recipe
function recipeFill(slug) {
  const book = recipeBook();
  const r = book.find((x) => x.slug === slug);
  if (!r) return null;
  const why = reason(r);
  const others = book.filter((x) => x.group === r.group && x !== r);
  const at = book.filter((x) => x.group === r.group).indexOf(r);
  const more = [...others.slice(at), ...others.slice(0, at)].slice(0, 5); // the next ones, so every page is linked
  return put({
    audit: AUDIT,
    connect: CONNECT,
    count: String(book.length),
    slug: r.slug,
    group: r.group,
    groupName: esc(GROUPS.find((g) => g.id === r.group).name),
    title: esc(r.title),
    desc: esc(cut(`${r.title}. ${r.fix.steps[0]} ${why}`.replace(/`/g, ''), 155)),
    why: rich(why),
    check: esc(r.check),
    level: esc(LEVEL[r.status]),
    message: esc(r.message),
    // for a missing 402 the recipe's title says what is wrong, not what to do: the page's own title already does
    fix: r.recipe === 'no-402' ? '' : `<p class="fixed">${esc(r.fix.title)}</p>`,
    steps: `      <ol>\n${r.fix.steps.map((s) => `        <li>${rich(s)}</li>`).join('\n')}\n      </ol>`,
    code: r.fix.code.map((c) => `      <div class="code"><h3>${esc(c.label)}</h3><div class="box"><pre tabindex="0"><code>${esc(c.snippet)}</code></pre><button class="copy" type="button" hidden>Copy</button></div></div>`).join('\n'),
    more: `      <ul class="more">\n${more.map((x) => `        <li><a href="/recipes/${x.slug}">${esc(x.title)}</a></li>`).join('\n')}\n      </ul>`,
  });
}

const recipesJson = () => ({
  recipes: recipeBook().map((r) => ({ id: r.slug, group: r.group, title: r.title, url: `https://x402-doctor.fizzl.eu/recipes/${r.slug}`, check: r.check, level: r.status, message: r.message, fix: r.fix.title, why: reason(r), steps: r.fix.steps, code: r.fix.code.map(({ language, label, snippet }) => ({ language, label, snippet })) })),
});

module.exports = { listFill, recipeFill, recipesJson, recipePaths: () => ['/recipes', ...recipeBook().map((r) => `/recipes/${r.slug}`)] };
