import { buyersBefore, ethUsdAt, ethUsdNow, fetchFeed, findCurve, fromFeed, ledger, parseNames, parseSetup, pickCopied, quote, transfers, usdCzkNow, view } from './core.js?v=11';

const POLL_MS = 10_000;
const $ = id => document.getElementById(id);
const store = {
  get(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem('pozice.' + key)) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem('pozice.' + key, JSON.stringify(value));
    } catch {
      /* private mode */
    }
  },
};
const saved = store.get('config', null);
let config = withNames(parseSetup(location.hash)) ?? saved;
let names = parseNames(config?.names ?? '');
// A link without names keeps the ones this phone already has.
function withNames(setup) {
  return setup && !setup.names && saved?.names && saved.wallet === setup.wallet ? { ...setup, names: saved.names } : setup;
}
const labels = store.get('labels', {}); // address -> { name, sure }, named by hand on this phone
let remote = store.get('remote', {}); // names from TradeWiz, published encrypted by the server
let feed = store.get('feed', null); // the last readable feed; an outage never takes it away
let feedTried = 0;
const before = store.get('before', {}); // who bought right before each of our buys
const prefs = store.get('prefs', { sort: 'time', unit: 'eth' });
if (prefs.sort !== 'pnl') prefs.sort = 'time';
const hidden = new Set(store.get('hidden', []));
const kept = new Set(store.get('kept', [])); // put back by hand although nobody prices it
const rates = store.get('rates', {}); // ETH price at each buy
const supplies = store.get('supplies', {}); // supply when first seen, so the entry MC stays put
const curves = store.get('curves', {}); // launch of each token; neither ever changes
// Saved before curves quoted in dollars were understood: look again.
for (const [token, c] of Object.entries(curves)) if (c && c.target === null && c.usd === undefined) delete curves[token];
const history = { incoming: new Map(), outgoing: new Map(), paid: new Map(), block: 0 };
const cards = new Map();
let rows = [];
let balanceEth = null;
let complete = true; // every price source answered in the last poll
let ethUsd = null;
let czk = store.get('czk', null); // { rate, at }: CZK for 1 USD, renewed hourly
let lastOk = 0;
let failure = '';
let showHidden = false;
let timer = 0;
let busy = false;

const cz = (n, d) => n.toLocaleString('cs-CZ', { minimumFractionDigits: d, maximumFractionDigits: d });
const eth = n => cz(n, Math.abs(n) >= 1 ? 3 : 4) + ' ETH';
const usd = n => (n < 0 ? '−' : '') + '$' + cz(Math.abs(n), Math.abs(n) >= 100 ? 0 : 2);
const money = n => (prefs.unit === 'usd' && ethUsd ? usd(n * ethUsd) : eth(n));
const sign = (n, text) => (n > 0 ? '+' : '') + text.replace('-', '−');
const tone = n => (!n ? '' : n > 0 ? 'up' : 'down');
function mc(n) {
  if (n == null) return '—';
  for (const [limit, unit, d] of [[1e9, 'B', 2], [1e6, 'M', 2], [1e3, 'K', 1]]) if (n >= limit) return '$' + cz(n / limit, d) + unit;
  return '$' + cz(n, 0);
}
function age(ms) {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (min < 60) return `před ${min} min`;
  if (min < 2880) return `před ${Math.floor(min / 60)} h ${min % 60} min`;
  return `před ${Math.floor(min / 1440)} ${min < 7200 ? 'dny' : 'dní'}`;
}
function ago(ms) {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return min < 60 ? `${min} min` : min < 2880 ? `${Math.floor(min / 60)} h` : `${Math.floor(min / 1440)} d`;
}
function put(node, text, cls) {
  if (node.textContent !== text) node.textContent = text;
  if (cls !== undefined) {
    node.classList.remove('up', 'down');
    if (cls) node.classList.add(cls);
  }
}

async function loadHistory() {
  // A little overlap, so a transfer indexed late is not missed; the maps drop duplicates.
  const from = Math.max(0, history.block - 600);
  const [incoming, outgoing, paid] = await Promise.all([
    transfers(config, 'toAddress', 'erc20', from),
    transfers(config, 'fromAddress', 'erc20', from),
    transfers(config, 'fromAddress', 'external', from),
  ]);
  for (const [name, list] of Object.entries({ incoming, outgoing, paid }))
    for (const t of list) {
      history[name].set(t.uniqueId, t);
      history.block = Math.max(history.block, Number(t.blockNum));
    }
  return ledger({ incoming: [...history.incoming.values()], outgoing: [...history.outgoing.values()], paid: [...history.paid.values()] });
}
/** Fills what is still unknown about the positions; failures are tried again next time. */
async function loadFacts(positions) {
  for (const p of positions) {
    try {
      if (!(p.token in curves)) curves[p.token] = await findCurve(p.token, p.buys[0].block);
    } catch {
      /* next time */
    }
    for (const b of p.buys) {
      if (rates[b.at]) continue;
      try {
        const rate = await ethUsdAt(b.at);
        if (rate) rates[b.at] = rate;
      } catch {
        /* next time */
      }
    }
  }
  store.set('curves', curves);
  store.set('rates', rates);
}
/** Takes over what the feed fixed about the buys. A value this phone already has stays, so nothing jumps. */
function pin(positions) {
  let changed = false;
  for (const p of positions) {
    const known = fromFeed(feed, p);
    p.buys.forEach((b, i) => {
      if (!rates[b.at] && known.rates[i]) changed = !!(rates[b.at] = known.rates[i]);
    });
    const supply = supplies[p.token] ?? known.supply ?? p.supply;
    if (supply && supplies[p.token] !== supply) changed = !!(supplies[p.token] = supply);
  }
  if (!changed) return;
  store.set('rates', rates);
  store.set('supplies', supplies);
}
/** Every two minutes; every minute while a fresh buy is still missing in it. */
async function loadFeed() {
  const fresh = rows.some(r => Date.now() - r.buys.at(-1).at < 900000 && !feed?.tokens[r.token]?.buys[r.buys.at(-1).hash]);
  if (Date.now() - feedTried < (fresh ? 60000 : 120000)) return;
  feedTried = Date.now();
  try {
    const next = await fetchFeed(config.key);
    if (feed && next.at <= feed.at) return;
    feed = next;
    remote = feed.names;
    store.set('feed', feed);
    store.set('remote', remote);
    pin(rows);
    render();
    for (const [token, node] of cards) if (node.querySelector('details').open) showCopied(token, node);
  } catch {
    /* the last known feed stays */
  }
}
async function loadCzk() {
  if (czk && Date.now() - czk.at < 3600000) return;
  try {
    czk = { rate: await usdCzkNow(), at: Date.now() };
    store.set('czk', czk);
    render();
  } catch {
    /* the last known rate stays; next poll tries again */
  }
}
async function poll() {
  if (busy || !config) return;
  busy = true;
  clearTimeout(timer);
  loadCzk();
  loadFeed();
  try {
    const positions = await loadHistory();
    pin(positions);
    let priceOk = true;
    const price = ethUsdNow().catch(() => ((priceOk = false), ethUsd));
    const missing = positions.some(p => !(p.token in curves) || p.buys.some(b => !rates[b.at]));
    const show = async () => {
      const result = await quote(config, positions, curves, price);
      ({ rows, balanceEth, complete } = result);
      pin(rows);
      ethUsd = await price;
      lastOk = Date.now();
      failure = complete && priceOk ? '' : 'Některé ceny se nepodařilo načíst. Zkouším to znovu.';
      render();
    };
    await show();
    if (missing) {
      await loadFacts(positions);
      await show();
    }
  } catch {
    failure = 'Data se nepodařilo načíst. Zkouším to znovu.';
  }
  busy = false;
  renderStatus();
  if (!document.hidden) timer = setTimeout(poll, POLL_MS);
}

function saveHidden() {
  store.set('hidden', [...hidden]);
  store.set('kept', [...kept]);
  render();
}
const nameOf = a => labels[a]?.name || remote[a] || names.get(a.slice(2, 12)) || '';
// A label of mine proves nothing by itself: it counts once the wallet was the only possible one.
const isKnown = a => a in remote || names.has(a.slice(2, 12)) || !!labels[a]?.sure;
/** Fills in whom the buys of a token copied; runs when its card is opened. */
async function showCopied(token, node) {
  const line = node.querySelector('.who');
  const row = rows.find(r => r.token === token);
  if (!row || line.querySelector('form')) return;
  const exact = fromFeed(feed, row).copied;
  if (exact) {
    const wallets = exact.map(a => copiedWallet(a, () => showCopied(token, node), line));
    line.replaceChildren(...(wallets.length ? ['Kopie:', ...wallets] : ['Ruční nákup']));
    return;
  }
  if (!line.textContent) line.textContent = 'Kopie: hledám…';
  try {
    const found = new Set();
    let unsure = false;
    let likely = false;
    for (const b of row.buys) {
      const key = `${token}:${b.block}`;
      before[key] ??= await buyersBefore(token, config.wallet, b.block);
      const pick = pickCopied(before[key], isKnown);
      const only = pick.addresses.length === 1 ? pick.addresses[0] : null;
      if (pick.sole && only && labels[only] && !labels[only].sure) {
        labels[only].sure = true;
        store.set('labels', labels);
      }
      unsure ||= !only;
      likely ||= pick.others;
      // More than a few equally possible buyers say nothing.
      if (pick.addresses.length <= 4) for (const a of pick.addresses) found.add(a);
    }
    store.set('before', before);
    const label = !found.size ? 'Kopie: nejde jednoznačně určit' : unsure ? 'Kopie, jedna z možností:' : likely ? 'Kopie nejspíš:' : 'Kopie:';
    line.replaceChildren(label, ...[...found].map(a => copiedWallet(a, () => showCopied(token, node), line)));
  } catch {
    line.textContent = 'Kopie: nepodařilo se načíst, zavři a otevři řádek';
  }
}
const make = (tag, props, ...children) => {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children);
  return el;
};
/** A link to the wallet with a pencil that names it. */
function copiedWallet(address, done, line) {
  const short = `${address.slice(0, 6)}…${address.slice(-4)}`;
  const link = make('a', { href: `https://gmgn.ai/robinhood/address/${address}`, target: '_blank', rel: 'noopener noreferrer' }, nameOf(address) || short);
  const pencil = make('button', { type: 'button', className: 'pencil', title: 'Pojmenovat' }, '✎\ufe0e');
  pencil.setAttribute('aria-label', `Pojmenovat ${nameOf(address) || short}`);
  pencil.addEventListener('click', () => {
    const input = make('input', { value: nameOf(address), maxLength: 40, placeholder: short, autocomplete: 'off', enterKeyHint: 'done' });
    input.setAttribute('aria-label', `Název walletky ${short}`);
    const cancel = make('button', { type: 'button' }, 'Zrušit');
    const form = make('form', {}, input, make('button', { type: 'submit' }, 'Uložit'), cancel);
    const close = () => {
      form.remove();
      done();
    };
    cancel.addEventListener('click', close);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const name = input.value.trim();
      if (name) labels[address] = { name, sure: !!labels[address]?.sure };
      else delete labels[address];
      store.set('labels', labels);
      close();
    });
    line.replaceChildren(form);
    input.focus();
  });
  return make('span', {}, link, pencil);
}
function createCard(token) {
  const node = $('card').content.firstElementChild.cloneNode(true);
  node.querySelector('details').addEventListener('toggle', e => e.target.open && showCopied(token, node));
  node.querySelector('.gmgn').href = `https://gmgn.ai/robinhood/token/${token}`;
  const copy = node.querySelector('.copy');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(token);
      put(copy, 'Zkopírováno');
    } catch {
      put(copy, token);
    }
    setTimeout(() => put(copy, 'Kopírovat adresu'), 2500);
  });
  node.querySelector('.hide').addEventListener('click', () => {
    hidden.add(token);
    kept.delete(token);
    node.querySelector('details').open = false;
    saveHidden();
  });
  node.querySelector('.restore').addEventListener('click', () => {
    hidden.delete(token);
    kept.add(token);
    node.querySelector('details').open = false;
    saveHidden();
  });
  return node;
}
function updateCard(node, row, v) {
  const { sold } = fromFeed(feed, row);
  const q = s => node.querySelector(s);
  put(q('h2'), row.symbol || row.token.slice(0, 8));
  put(q('.pct'), v.pct == null ? '—' : sign(v.pct, cz(v.pct, Math.abs(v.pct) >= 1000 ? 0 : 1) + ' %'), tone(v.pct));
  put(q('.from'), mc(v.entryMc));
  put(q('.to'), mc(v.nowMc), tone(v.pct));
  put(q('.pnl'), v.pnl == null ? '' : sign(v.pnl, money(v.pnl)), tone(v.pnl));
  put(
    q('.cost'),
    (v.value == null ? 'Cena nedostupná, koupeno za ' : money(v.value) + ' z ') +
      money(v.cost) +
      (v.left < 99.5 ? ` · zbývá ${cz(v.left, 0)} %` : '') +
      (row.buys.length > 1 ? ` · nákupů: ${row.buys.length}` : '') +
      (sold > 0 ? ` · prodáno za ${money(sold)}` : ''),
  );
  put(q('.ago'), ago(v.at));
  put(q('.in'), 'za ' + money(v.cost));
  put(q('.age'), age(v.at));
  q('.warn').hidden = !v.wiped;
}
function render() {
  const all = rows.map(row => ({ row, v: view(row, rates, ethUsd, supplies[row.token] ?? row.supply) }));
  const key = ({ v }) => (prefs.sort === 'pnl' ? v.pct : v.at) ?? -Infinity;
  // Old tokens nobody prices any more are folded away; a fresh one stays in sight even without a price.
  const folded = ({ row, v }) => hidden.has(row.token) || (!kept.has(row.token) && v.value == null && Date.now() - v.at > 3 * 86400000);
  all.sort((a, b) => key(b) - key(a) || 0);
  const shown = all.filter(x => !folded(x));
  // The ones hidden by hand come first, then the ones nobody prices.
  const away = showHidden ? all.filter(folded).sort((a, b) => hidden.has(b.row.token) - hidden.has(a.row.token)) : [];
  const wanted = new Set([...shown, ...away].map(x => x.row.token));
  for (const [token, node] of cards)
    if (!wanted.has(token)) {
      node.remove();
      cards.delete(token);
    }
  for (const [list, items] of [[$('list'), shown], [$('folded'), away]])
    items.forEach(({ row, v }, i) => {
      if (!cards.has(row.token)) cards.set(row.token, createCard(row.token));
      const node = cards.get(row.token);
      updateCard(node, row, v);
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null);
    });
  const held = all.filter(x => !folded(x)).map(x => x.v).filter(v => v.value != null);
  const sum = f => held.reduce((s, v) => s + v[f], 0);
  // On the first load, or when a price source is down, some tokens are not priced; a sum without them would be falsely low.
  const partial = !complete || all.some(({ row, v }) => v.value == null && !hidden.has(row.token) && !(row.token in curves));
  const wait = complete ? 'počítám…' : '—';
  const worth = partial || balanceEth == null ? null : balanceEth + sum('value');
  const pnl = partial || !held.length ? null : sum('pnl');
  put($('total'), worth == null ? wait : money(worth));
  put($('czk'), worth != null && prefs.unit === 'usd' && ethUsd && czk ? cz(worth * ethUsd * czk.rate, 0) + ' Kč' : '');
  put($('total-value'), partial ? wait : money(sum('value')));
  put($('balance'), balanceEth == null ? '—' : money(balanceEth));
  put($('total-pnl'), pnl == null ? '—' : sign(pnl, money(pnl)), tone(pnl));
  put($('total-pct'), pnl == null ? '' : sign(pnl, cz((pnl / sum('cost')) * 100, 1) + ' %'), tone(pnl));
  put($('eth-price'), ethUsd ? 'ETH ' + usd(ethUsd) : '');
  $('empty').hidden = shown.length > 0 || !lastOk;
  const count = all.filter(folded).length;
  $('toggle-hidden').hidden = !count;
  put($('toggle-hidden'), showHidden ? 'Schovat skryté' : `Zobrazit skryté a bez ceny (${count})`);
}
function renderStatus() {
  const seconds = Math.round((Date.now() - lastOk) / 1000);
  const stale = lastOk > 0 && seconds >= 25;
  const off = stale || !!failure || !navigator.onLine;
  put($('status'), off ? 'offline' : lastOk ? 'živě' : 'načítám', off ? 'down' : lastOk ? 'up' : '');
  $('status').title = $('status').textContent;
  // The server signs in every half hour even when nothing changed.
  const feedMin = feed ? Math.round((Date.now() - feed.at) / 60000) : null;
  const feedOld = feedMin !== null && feedMin > 45 && navigator.onLine;
  $('feed').hidden = !feedOld;
  if (feedOld) put($('feed'), `TradeWiz naposledy ${age(feed.at)}. Pozice, ceny i MC běží dál z blockchainu.`);
  $('error').hidden = !failure;
  put($('error'), failure);
}

for (const name of ['sort', 'unit']) {
  const buttons = [...$(name).children];
  const mark = () => buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === prefs[name])));
  for (const b of buttons)
    b.addEventListener('click', () => {
      prefs[name] = b.dataset.v;
      store.set('prefs', prefs);
      mark();
      render();
    });
  mark();
}
$('toggle-hidden').addEventListener('click', () => {
  showHidden = !showHidden;
  render();
});
function start() {
  $('setup').hidden = !!config;
  $('app').hidden = !config;
  if (!config) return;
  store.set('config', config);
  poll();
}
$('setup').addEventListener('submit', event => {
  event.preventDefault();
  config = withNames(parseSetup($('link').value));
  names = parseNames(config?.names ?? '');
  put($('setup-error'), config ? '' : 'Tohle není odkaz s nastavením.');
  // The setup stays in the address too, so a home-screen icon carries it along.
  if (config) window.history.replaceState(null, '', `#${config.wallet}/${config.key}${config.names ? '/' + config.names : ''}`);
  start();
});
document.addEventListener('visibilitychange', () => (document.hidden ? clearTimeout(timer) : poll()));
addEventListener('hashchange', () => location.reload());
setInterval(renderStatus, 1000);
addEventListener('offline', renderStatus);
addEventListener('online', poll);
start();
