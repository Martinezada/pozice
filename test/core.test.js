import test from 'node:test';
import assert from 'node:assert/strict';
import { bestPools, curvePrice, fromFeed, ledger, openFeed, parseNames, parseSetup, pickCopied, readLaunch, recipients, rpc, view } from '../core.js';

const A = '0x' + 'a'.repeat(40);
const move = (hash, block, qty, token = A) => ({
  hash, blockNum: '0x' + block.toString(16), asset: 'AAA', metadata: { blockTimestamp: new Date(block * 1000).toISOString() },
  rawContract: { address: token, decimal: '0x12', value: '0x' + (BigInt(qty) * 10n ** 18n).toString(16) },
});
const pay = (hash, value) => ({ hash, value });

test('setup link', () => {
  assert.deepEqual(parseSetup(`https://x.github.io/pozice/#${A.toUpperCase().replace('0X', '0x')}/abcDEF_1234`), { wallet: A, key: 'abcDEF_1234' });
  for (const bad of ['', '#0x12/abcdefghij', null, `#${A}`]) assert.equal(parseSetup(bad), null);
});
test('averages buys, keeps the average after a partial sell', () => {
  const [p] = ledger({ incoming: [move('1', 1, 100), move('2', 2, 300)], outgoing: [move('3', 3, 200)], paid: [pay('1', 0.1), pay('2', 0.1)] });
  assert.equal(p.qty, 200);
  const v = view({ ...p, balance: 200, supply: 1e9, priceEth: 0.001 }, { 1000: 1000, 2000: 2000 }, 3000);
  assert.ok(Math.abs(v.cost - 0.1) < 1e-12 && Math.abs(v.pct - 100) < 1e-9);
  assert.equal(v.left, 50);
  assert.ok(Math.abs(v.entryMc - (300 / 400) * 1e9) < 1);
  assert.equal(v.nowMc, 3e9);
});
test('a sold-out position restarts', () => {
  const list = ledger({ incoming: [move('1', 1, 100), move('3', 3, 50)], outgoing: [move('2', 2, 100)], paid: [pay('1', 1), pay('3', 0.2)] });
  assert.deepEqual([list.length, list[0].qty, list[0].eth, list[0].buys.length], [1, 50, 0.2, 1]);
  assert.equal(ledger({ incoming: [move('1', 1, 100)], outgoing: [move('2', 2, 100)], paid: [pay('1', 1)] }).length, 0);
});
test('an airdrop the wallet did not pay for is not a position', () => {
  assert.equal(ledger({ incoming: [move('1', 1, 100)], outgoing: [], paid: [] }).length, 0);
});
test('unknown stays unknown and a wiped balance is flagged', () => {
  const [p] = ledger({ incoming: [move('1', 1, 100)], outgoing: [], paid: [pay('1', 0.1)] });
  const v = view({ ...p, balance: 1, supply: 1e9, priceEth: null }, {}, null);
  assert.deepEqual([v.value, v.pct, v.entryMc, v.nowMc, v.wiped], [null, null, null, null, true]);
});
test('curve price matches a price TradeWiz reported', () => {
  assert.ok(Math.abs(curvePrice(4.2, 366468938.1345052) / 1.2509355712007331e-8 - 1) < 1e-12);
});
test('the deepest ETH pool wins', () => {
  const pool = (priceNative, usd, symbol = 'ETH') => ({ baseToken: { address: A }, quoteToken: { symbol }, priceNative, liquidity: { usd } });
  assert.equal(bestPools([pool('1', 10), pool('2', 50), pool('9', 999, 'USDG')]).get(A), 2);
});

test('names travel in the setup link', () => {
  const names = Buffer.from('1111111111 Jméno ž 👀\n2222222222\nbad line').toString('base64url');
  const setup = parseSetup(`#${A}/abcDEF_1234/${names}`);
  assert.equal(setup.names, names);
  assert.deepEqual([...parseNames(names)], [['1111111111', 'Jméno ž 👀'], ['2222222222', '']]);
  assert.equal(parseNames('%%%').size, 0);
});
test('the copied wallet is the one that received the token just before', () => {
  const a = d => '0x' + d.repeat(40);
  const log = (block, from, to) => ({ blockNumber: '0x' + block.toString(16), topics: ['0x', a(from), a(to)].map((t, i) => (i ? '0x' + t.slice(2).padStart(64, '0') : t)) });
  const [curve, target, other, me] = ['c', '1', '2', 'a'];
  const list = recipients([log(99, curve, target), log(97, curve, other), log(98, target, curve), log(90, curve, '3'), log(100, curve, '4'), log(100, curve, me)], a(me), 100);
  assert.deepEqual(list.map(r => [r.address, r.pass]).sort(), [[a('1'), true], [a('2'), false], [a('c'), true]]);
  // A known wallet wins even when it also sold; without one, only plain buyers are possible.
  assert.deepEqual(pickCopied(list, x => x === a('1')), { addresses: [a('1')], sole: true, others: true });
  assert.deepEqual(pickCopied(list, () => false), { addresses: [a('2')], sole: true, others: false });
  const two = recipients([log(99, curve, other), log(98, curve, '5')], a(me), 100);
  assert.deepEqual([pickCopied(two, () => false).addresses.length, pickCopied(two, () => false).sole], [2, false]);
  assert.deepEqual(pickCopied(two, x => x === a('5')), { addresses: [a('5')], sole: false, others: true });
});

test('the feed opens only with the right key and in the right shape', async () => {
  const { subtle } = globalThis.crypto;
  const utf8 = s => new TextEncoder().encode(s);
  const seal = async (text, secret) => {
    const base = await subtle.importKey('raw', utf8(secret), 'HKDF', false, ['deriveKey']);
    const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: utf8('pozice'), info: utf8('feed-v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await subtle.encrypt({ name: 'AES-GCM', iv }, key, utf8(text));
    return { v: 1, iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') };
  };
  const feed = { v: 1, at: 5, names: { [A]: 'Jméno ž' }, tokens: {} };
  const file = await seal(JSON.stringify(feed) + '   \n', 'secret-one');
  assert.deepEqual(await openFeed(file, 'secret-one'), feed);
  await assert.rejects(openFeed(file, 'secret-two'));
  await assert.rejects(openFeed({ ...file, data: 'AAAA' + file.data.slice(4) }, 'secret-one'));
  await assert.rejects(seal('{"v":2}', 'secret-one').then(f => openFeed(f, 'secret-one')));
});
test('the feed names the copied wallet only when it knows every buy', () => {
  const [row] = ledger({ incoming: [move('0xA', 100, 100), move('0xB', 200, 100)], outgoing: [], paid: [pay('0xA', 0.1), pay('0xB', 0.1)] });
  const token = { supply: String(10n ** 27n), buys: { '0xa': ['0x1', 2000] }, sells: [[10_000, 5], [300_000, 0.25]] };
  const feed = { v: 1, at: 1, names: {}, tokens: { [A]: token } };
  const half = fromFeed(feed, row);
  assert.deepEqual([half.copied, half.rates, half.supply, half.sold], [null, [2000, null], 1e9, 0.25]); // an older sell belongs to an earlier position
  token.buys['0xb'] = ['0x1', null];
  assert.deepEqual(fromFeed(feed, row).copied, ['0x1']);
  token.buys = { '0xa': ['', 1], '0xb': ['', 1] };
  assert.deepEqual(fromFeed(feed, row).copied, []);
  assert.deepEqual(fromFeed(null, row), { copied: null, sold: 0, supply: null, rates: [null, null] });
});
test('the entry market cap does not move with the current supply or an outage of the prices', () => {
  const [p] = ledger({ incoming: [move('1', 1, 100)], outgoing: [], paid: [pay('1', 0.1)] });
  const row = { ...p, balance: 100, supply: 5e8, priceEth: null };
  assert.equal(view(row, { 1000: 1000 }, null, 1e9).entryMc, 1e9);
  assert.equal(view({ ...row, supply: null }, { 1000: 1000 }, null, 1e9).entryMc, 1e9);
});
test('a second RPC answers when the first one is down', async t => {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    asked.push(new URL(url).host);
    if (asked.length === 1) throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(JSON.parse(body).map(({ id }) => ({ id, result: '0x1' }))));
  });
  assert.deepEqual(await rpc([['eth_call', []]], true, 'https://backup.example/x'), ['0x1']);
  assert.deepEqual(asked, ['rpc.mainnet.chain.robinhood.com', 'backup.example']);
  asked.length = 0;
  await assert.rejects(rpc([['eth_call', []]], true));
});
test('a token quoted in USDG is priced from its curve and from its pool', () => {
  const word = v => BigInt(v).toString(16).padStart(64, '0');
  const usdg = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
  const info = readLaunch({ topics: ['', '', '0x' + word('0x' + 'c'.repeat(40))], data: '0x' + word(usdg) + word(0) + word(7225722000n) });
  assert.deepEqual([info.target, info.usd], [null, 7225.722]);
  const pool = quoteToken => [{ baseToken: { address: A }, quoteToken, priceNative: '0.002', liquidity: { usd: 5 } }];
  assert.equal(bestPools(pool({ symbol: 'USDG', address: usdg }), 2000).get(A), 0.000001);
  assert.equal(bestPools(pool({ symbol: 'USDG', address: usdg })).size, 0);
  assert.equal(bestPools(pool({ symbol: 'USDG', address: A }), 2000).size, 0); // a lookalike
});
