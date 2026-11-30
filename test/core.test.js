import test from 'node:test';
import assert from 'node:assert/strict';
import { bestPools, curvePrice, ledger, openNames, parseNames, parseSetup, pickCopied, recipients, view } from '../core.js';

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

test('the published names open only with the right key', async () => {
  const { subtle } = globalThis.crypto;
  const utf8 = s => new TextEncoder().encode(s);
  const seal = async (text, secret) => {
    const base = await subtle.importKey('raw', utf8(secret), 'HKDF', false, ['deriveKey']);
    const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: utf8('pozice'), info: utf8('names-v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await subtle.encrypt({ name: 'AES-GCM', iv }, key, utf8(text));
    return { v: 1, iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') };
  };
  const file = await seal(`${A} Jméno ž\n0x${'b'.repeat(40)}\nbad\n\n\n`, 'secret-one');
  assert.deepEqual(await openNames(file, 'secret-one'), { [A]: 'Jméno ž', ['0x' + 'b'.repeat(40)]: '' });
  await assert.rejects(openNames(file, 'secret-two'));
  await assert.rejects(openNames({ ...file, data: 'AAAA' + file.data.slice(4) }, 'secret-one'));
});
