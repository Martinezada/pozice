// Reads everything from public sources, straight from the browser. Nothing here can trade:
// there is no key that could, and no private key anywhere.
export const PUBLIC_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const FACTORY = '0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e';
const LAUNCH = '0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607';
const SPAN = 9_900_000; // the RPC allows 10M blocks for an address-filtered query
const ZERO = '0'.repeat(40);
const USDG = '5fc5360d0400a0fd4f2af552add042d716f1d168'; // dollar stablecoin, 6 decimals
const pad = address => address.slice(2).padStart(64, '0');
const toHex = n => '0x' + n.toString(16);

/** `#<wallet>/<alchemy key>[/<names>]`, or a whole link containing it. */
export function parseSetup(text) {
  const m = /#(0x[0-9a-fA-F]{40})\/([A-Za-z0-9_-]{10,64})(?:\/([A-Za-z0-9_-]{4,6000}))?\s*$/.exec(String(text ?? ''));
  return m ? { wallet: m[1].toLowerCase(), key: m[2], ...(m[3] && { names: m[3] }) } : null;
}
/** Names of the copied wallets: base64url lines of `<first 10 hex digits> <name>`; the name may be empty. */
export function parseNames(text) {
  try {
    const bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
    const lines = new TextDecoder().decode(bytes).split('\n');
    return new Map(lines.filter(l => /^[0-9a-f]{10}( |$)/.test(l)).map(l => [l.slice(0, 10), l.slice(11).trim()]));
  } catch {
    return new Map();
  }
}
/** The feed the server publishes about the copies: whom each buy copied, what was sold, the fixed ETH price
 * and supply of each buy, and the names of the wallets. AES-256-GCM, key derived from the Alchemy key,
 * so only a phone that has the setup can read it, and nobody else can write it. */
export async function openFeed(file, secret) {
  const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const utf8 = text => new TextEncoder().encode(text);
  const base = await crypto.subtle.importKey('raw', utf8(secret), 'HKDF', false, ['deriveKey']);
  const params = { name: 'HKDF', hash: 'SHA-256', salt: utf8('pozice'), info: utf8('feed-v1') };
  const key = await crypto.subtle.deriveKey(params, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(file.iv) }, key, bytes(file.data));
  const feed = JSON.parse(new TextDecoder().decode(plain));
  if (feed?.v !== 1 || !(feed.at > 0) || typeof feed.names !== 'object' || typeof feed.tokens !== 'object') throw new Error('feed');
  return feed;
}
const FEED = 'Martinezada/pozice-data';
/** The API answers with the newest version; its hourly limit is shared by everyone behind the same
 * mobile address, so the CDN (up to 5 minutes old) stands in for it. */
export async function fetchFeed(secret, at = Date.now()) {
  let file;
  try {
    file = await getJson(`https://api.github.com/repos/${FEED}/contents/feed.json`, { headers: { Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' });
  } catch {
    file = await getJson(`https://raw.githubusercontent.com/${FEED}/main/feed.json?t=${Math.floor(at / 60_000)}`, { cache: 'no-store' });
  }
  return openFeed(file, secret);
}
/** What the feed knows about a position: `copied` is null unless it knows every one of its buys. */
export function fromFeed(feed, row) {
  const known = feed?.tokens?.[row.token];
  const buys = row.buys.map(b => known?.buys?.[b.hash]);
  const sells = (known?.sells ?? []).filter(([at]) => at >= row.buys[0].at - 60_000);
  return {
    copied: buys.length && buys.every(Boolean) ? [...new Set(buys.map(b => b[0]).filter(Boolean))] : null,
    sold: sells.reduce((sum, [, eth]) => sum + eth, 0),
    supply: Number(known?.supply) > 0 ? Number(known.supply) / 10 ** row.decimals : null,
    rates: buys.map(b => (b?.[1] > 0 ? b[1] : null)),
  };
}
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
/** Who received the token 1-4 blocks before the copy landed: the copied wallet is among them.
 * The sender of the transaction is no use, a relayer sends it for some wallets.
 * `pass` marks addresses that also send the token on (curve, router), so they are not buyers. */
export function recipients(logs, wallet, block) {
  const at = (l, i) => '0x' + l.topics[i].slice(26).toLowerCase();
  const full = logs.filter(l => l.topics?.length === 3);
  const froms = new Set(full.map(l => at(l, 1)));
  const out = new Map();
  for (const l of full) {
    const gap = block - Number(l.blockNumber);
    const to = at(l, 2);
    if (gap >= 1 && gap <= 4 && to !== wallet && to !== '0x' + ZERO) out.set(to, froms.has(to));
  }
  return [...out].map(([address, pass]) => ({ address, pass }));
}
export async function buyersBefore(token, wallet, block) {
  const filter = { address: token, topics: [TRANSFER], fromBlock: toHex(block - 60), toBlock: toHex(block) };
  return recipients((await rpc([['eth_getLogs', [filter]]], true))[0] ?? [], wallet, block);
}
/** Candidates for the copied wallet. Wallets known to be copied win; otherwise every plain buyer is
 * possible. `sole`: the only plain buyer. `others`: a known wallet won, but it was not the only buyer. */
export function pickCopied(list, known) {
  const plain = list.filter(r => !r.pass).map(r => r.address);
  const mine = list.map(r => r.address).filter(a => known(a));
  return { addresses: mine.length ? mine : plain, sole: plain.length === 1, others: mine.length > 0 && plain.some(a => !mine.includes(a)) };
}

async function getJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}
const post = (url, body) =>
  getJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Batched RPC calls; a failed call is null. `strict`: only a revert is null, any other failure throws.
 * `backup`: a second RPC that answers instead when the first one is down or limits us. */
export async function rpc(calls, strict = false, backup = '') {
  if (backup)
    try {
      return await rpc(calls, strict);
    } catch {
      return rpcFrom(backup, calls, strict);
    }
  return rpcFrom(PUBLIC_RPC, calls, strict);
}
async function rpcFrom(url, calls, strict) {
  const out = [];
  for (let i = 0; i < calls.length; i += 25) {
    const part = calls.slice(i, i + 25);
    const answers = await post(url, part.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params })));
    if (!Array.isArray(answers)) throw new Error('RPC');
    if (strict && (answers.length < part.length || answers.some(a => a.error && a.error.code !== 3 && !/revert/i.test(a.error.message ?? '')))) throw new Error('RPC');
    const byId = new Map(answers.map(a => [a.id, a.result ?? null]));
    part.forEach((_, id) => out.push(byId.get(id) ?? null));
  }
  return out;
}
const call = (to, data) => ['eth_call', [{ to, data }, 'latest']];
const big = value => (/^0x[0-9a-f]+$/i.test(value ?? '') ? BigInt(value) : null);
const units = (value, decimals) => (value === null ? null : Number(value) / 10 ** decimals);

/** One kind of transfer of the wallet from `fromBlock` on, oldest first. */
export async function transfers(config, direction, category, fromBlock) {
  const out = [];
  let pageKey;
  do {
    const params = {
      [direction]: config.wallet, category: [category], fromBlock: toHex(fromBlock), order: 'asc',
      withMetadata: true, excludeZeroValue: true, maxCount: '0x3e8', ...(pageKey && { pageKey }),
    };
    const answer = await post(`https://robinhood-mainnet.g.alchemy.com/v2/${config.key}`, {
      jsonrpc: '2.0', id: 1, method: 'alchemy_getAssetTransfers', params: [params],
    });
    if (!answer.result) throw new Error('Alchemy');
    out.push(...answer.result.transfers);
    pageKey = answer.result.pageKey;
  } while (pageKey && out.length < 20_000);
  return out;
}

/** Open positions by the average-cost method. A buy is a token arriving in a transaction in which
 * the wallet itself paid ETH, so airdropped spam never becomes a position. A position restarts
 * once it has been sold out.
 */
export function ledger({ incoming, outgoing, paid }) {
  const ethByTx = new Map();
  for (const t of paid) ethByTx.set(t.hash, (ethByTx.get(t.hash) ?? 0) + (Number(t.value) || 0));
  const events = [...incoming.map(t => ({ ...t, sign: 1 })), ...outgoing.map(t => ({ ...t, sign: -1 }))]
    .map(t => ({
      sign: t.sign,
      hash: t.hash,
      block: Number(t.blockNum),
      at: Date.parse(t.metadata?.blockTimestamp),
      token: t.rawContract?.address?.toLowerCase(),
      decimals: Number(t.rawContract?.decimal ?? 18),
      symbol: t.asset ?? '',
      qty: units(big(t.rawContract?.value), Number(t.rawContract?.decimal ?? 18)),
    }))
    .filter(e => /^0x[0-9a-f]{40}$/.test(e.token ?? '') && e.qty > 0)
    .sort((a, b) => a.block - b.block || b.sign - a.sign);
  const open = new Map();
  for (const e of events) {
    let p = open.get(e.token);
    if (e.sign > 0) {
      const eth = ethByTx.get(e.hash);
      if (!eth) continue;
      if (!p) open.set(e.token, (p = { token: e.token, symbol: e.symbol, decimals: e.decimals, qty: 0, bought: 0, eth: 0, buys: [] }));
      p.qty += e.qty;
      p.bought += e.qty;
      p.eth += eth;
      p.buys.push({ at: e.at, block: e.block, eth, qty: e.qty, hash: String(e.hash).toLowerCase() });
    } else if (p) {
      p.qty -= e.qty;
      if (p.qty < p.bought * 0.002) open.delete(e.token);
    }
  }
  return [...open.values()];
}

/** The Pons V2 launch of a token: its curve and how much ETH it raises. null = not a Pons token. */
export async function findCurve(token, block) {
  for (let to = block; to > 0; to -= SPAN + 1) {
    const [logs] = await rpc([
      ['eth_getLogs', [{ address: FACTORY, topics: [LAUNCH, '0x' + pad(token)], fromBlock: toHex(Math.max(0, to - SPAN)), toBlock: toHex(to) }]],
    ]);
    if (logs === null) throw new Error('RPC');
    if (logs.length) return readLaunch(logs[0]);
    if (block - to > 4 * SPAN) break;
  }
  return null;
}
export function readLaunch(log) {
  const words = log.data.slice(2).match(/.{64}/g);
  return {
    curve: '0x' + log.topics[2].slice(26),
    // Curves quoted in ETH or in USDG can be priced from the curve; the rest goes through DexScreener.
    target: words[0].slice(24) === ZERO ? units(BigInt('0x' + words[2]), 18) : null,
    usd: words[0].slice(24).toLowerCase() === USDG ? units(BigInt('0x' + words[2]), 6) : null,
  };
}
/** ETH price of one token on the curve: constant product, virtual reserves target/2.5 × 1e9. */
export const curvePrice = (target, left) => ((target / 2.5) * 1e9) / left ** 2;

/** Balances, supplies and prices of the positions, plus the wallet's ETH. */
export async function quote(config, positions, curves, ethUsdPromise) {
  const calls = [['eth_getBalance', [config.wallet, 'latest']]];
  for (const p of positions) {
    const curve = curves[p.token]?.curve;
    calls.push(call(p.token, '0x70a08231' + pad(config.wallet)), call(p.token, '0x18160ddd'));
    calls.push(call(p.token, '0x70a08231' + pad(curve ?? p.token)));
  }
  const answers = await rpc(calls, true, `https://robinhood-mainnet.g.alchemy.com/v2/${config.key}`);
  const ethUsd = await ethUsdPromise;
  let complete = true;
  const rows = positions.map((p, i) => {
    const [balance, supply, left] = answers.slice(1 + i * 3, 4 + i * 3).map(big);
    const info = curves[p.token];
    const onCurve = (info?.target || info?.usd) && left !== null && left > 0n ? units(left, p.decimals) : null;
    return {
      ...p,
      balance: units(balance, p.decimals),
      supply: units(supply, p.decimals),
      priceEth: !onCurve ? null : info.target ? curvePrice(info.target, onCurve) : ethUsd ? curvePrice(info.usd, onCurve) / ethUsd : null,
      phase: onCurve ? 'curve' : 'pool',
    };
  });
  const pool = rows.filter(r => r.priceEth === null).map(r => r.token);
  const pairs = new Map();
  for (let i = 0; i < pool.length; i += 30) {
    try {
      const list = await getJson('https://api.dexscreener.com/tokens/v1/robinhood/' + pool.slice(i, i + 30).join(','));
      for (const [token, price] of bestPools(list, ethUsd)) pairs.set(token, price);
    } catch {
      complete = false; // those tokens show no price this time
    }
  }
  for (const row of rows) row.priceEth ??= pairs.get(row.token) ?? null;
  return { balanceEth: units(big(answers[0]), 18), rows, complete };
}
/** Price in ETH from each token's deepest ETH or USDG pool. */
export function bestPools(list, ethUsd = null) {
  const best = new Map();
  for (const p of Array.isArray(list) ? list : []) {
    const token = String(p.baseToken?.address ?? '').toLowerCase();
    const dollars = /^USDG$/i.test(p.quoteToken?.symbol ?? '') && String(p.quoteToken?.address).toLowerCase() === '0x' + USDG;
    const price = dollars ? (ethUsd ? Number(p.priceNative) / ethUsd : 0) : Number(p.priceNative);
    const depth = Number(p.liquidity?.usd ?? 0);
    if (!(dollars || /^(W?ETH)$/i.test(p.quoteToken?.symbol ?? '')) || !(price > 0)) continue;
    if (!best.has(token) || best.get(token).depth < depth) best.set(token, { price, depth });
  }
  return new Map([...best].map(([token, b]) => [token, b.price]));
}

export async function ethUsdNow() {
  const price = Number((await getJson('https://api.exchange.coinbase.com/products/ETH-USD/ticker')).price);
  if (!(price > 0)) throw new Error('Coinbase');
  return price;
}
export async function usdCzkNow() {
  const rate = Number((await getJson('https://api.coinbase.com/v2/exchange-rates?currency=USD')).data.rates.CZK);
  if (!(rate > 0)) throw new Error('Coinbase');
  return rate;
}
/** ETH price in the minute of a buy. */
export async function ethUsdAt(ms) {
  const t = Math.floor(ms / 1000);
  const start = Math.floor(t / 60) * 60 - 600;
  const list = await getJson(`https://api.exchange.coinbase.com/products/ETH-USD/candles?granularity=60&start=${start}&end=${start + 660}`);
  const candle = list.filter(c => c[0] <= t).sort((a, b) => b[0] - a[0])[0];
  return candle ? (candle[1] + candle[2]) / 2 : null;
}

/** What a card shows; null where something is not known. `rates`: buy time -> ETH price. The entry
 * market cap uses `supply`, the supply when the position was first seen, so it never moves afterwards. */
export function view(row, rates, ethUsd, supply = row.supply) {
  const avg = row.eth / row.bought;
  const value = row.priceEth === null || row.balance === null ? null : row.priceEth * row.balance;
  const cost = avg * row.qty;
  const usd = row.buys.map(b => (rates[b.at] ? b.eth * rates[b.at] : null));
  return {
    value,
    cost,
    pnl: value === null ? null : value - cost,
    pct: value === null ? null : (value / cost - 1) * 100,
    entryMc: supply && usd.every(u => u !== null) ? (usd.reduce((a, b) => a + b, 0) / row.bought) * supply : null,
    nowMc: row.supply && row.priceEth && ethUsd ? row.priceEth * ethUsd * row.supply : null,
    left: Math.min(100, (row.qty / row.bought) * 100),
    // Some scam tokens lower a holder's balance without any transfer.
    wiped: row.balance !== null && row.balance < row.qty * 0.98,
    at: row.buys[0].at,
  };
}
