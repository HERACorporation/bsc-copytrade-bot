import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { SELECTOR } from '../src/chain/abi.ts';
import { USDT } from '../src/chain/constants.ts';
import { signerFactory, type LegacyTx } from '../src/chain/signer.ts';
import { runCycle, runMonitor } from '../src/core/jobs.ts';
import { handleUpdate } from '../src/telegram/commands.ts';
import { TOKEN, WALLET, addr, honeypotOk } from './helpers/fixtures.ts';
import { hex, txHash, word } from './helpers/chain.ts';
import { World, watchWallet } from './helpers/world.ts';

// The safety switch and the manual copy mode.

const NOW = Date.now();
const MIN = 60_000;
const KEY = '0x' + 'a'.repeat(64);
const OTHER = addr(0x7777); // a wallet that is not on the watchlist
const SECOND = addr(0x2222); // more tokens
const THIRD = addr(0x3333);
const original = signerFactory.create;

let w: World;
let nextId = 0;
let step = 0;
let signed: LegacyTx[];
let tokensOut: bigint;
let onTokenQuote: (() => void) | null;

beforeEach(() => {
  step = 0;
  signed = [];
  tokensOut = 19_500n * 10n ** 18n; // 0.01 BNB at $600 buys 20,000 tokens at $0.0003
  onTokenQuote = null;
  signerFactory.create = async () => ({
    address: addr(0xb07),
    sign: async (tx: LegacyTx) => {
      signed.push(tx);
      return `0xsigned${signed.length}`;
    },
  });
  w = new World(NOW).install();
  w.setPrice(0.0003, SECOND);
  w.setPrice(0.0003, THIRD);
});
afterEach(() => {
  w.restore();
  signerFactory.create = original;
});

async function say(text: string, o: { at?: number; group?: boolean } = {}): Promise<string> {
  w.clearTelegram();
  await handleUpdate(w.env, { message: { message_id: ++nextId, chat: { id: 42, type: o.group ? 'group' : 'private' }, text } }, o.at ?? NOW);
  return w.telegramText;
}
const kv = (key: string): string | undefined => w.db.row<{ value: string }>('SELECT value FROM kv WHERE key = ?', key)?.value;
const positions = (): any[] => w.db.rows<any>('SELECT * FROM positions ORDER BY id');
const signals = (): any[] => w.db.rows<any>('SELECT * FROM signals ORDER BY id');

/** A wallet buys a token in a fresh block, then the monitor runs. */
async function buy(token: string = TOKEN, wallet: string = WALLET, bnb = 0.5): Promise<void> {
  if (step === 0) {
    w.head = 1000;
    await runMonitor(w.env, NOW);
  }
  step += 1;
  w.clearTelegram();
  w.head = 1000 + step * 10;
  w.leaderBuys(step, w.head - 2, { token, wallet, bnb });
  await runMonitor(w.env, NOW + step * MIN);
}

/** Live mode with a fake chain: quotes, gas and sending. */
async function goLive(): Promise<void> {
  const amounts = (a: bigint, b: bigint): string => '0x' + [32n, 2n, a, b].map((n) => word(n).slice(2)).join('');
  Object.assign(w.handlers, {
    eth_gasPrice: () => hex(1_000_000_000n),
    eth_estimateGas: () => hex(200_000n),
    eth_sendRawTransaction: () => txHash(900 + signed.length),
    eth_call: ([call]: { data: string }[]) => {
      const data = String(call!.data);
      if (data.startsWith(SELECTOR.decimals)) return word(18n);
      if (data.startsWith(SELECTOR.getAmountsOut)) {
        if (data.includes(USDT.slice(2))) return amounts(10n ** 18n, 600n * 10n ** 18n);
        onTokenQuote?.();
        return amounts(10n ** 16n, tokensOut);
      }
      return word(0n);
    },
  });
  await say(`/setkey ${KEY}`);
  await say('/live');
  assert.match(await say('/confirm_live'), /روشن شد/);
}

const honeypot = () => ({ honeypotResult: { isHoneypot: true }, simulationSuccess: true, simulationResult: { buyTax: 0, sellTax: 0 } });

test('safety: a honeypot is refused while it is on and copied, with a warning, while it is off', async () => {
  watchWallet(w.db, WALLET, NOW);
  w.honeypot = honeypot;
  await buy(TOKEN);
  assert.equal(positions().length, 0);
  assert.match(await say('/safety_off'), /Safety خاموش شد/);
  await buy(TOKEN);
  assert.deepEqual(positions().map((p) => p.mode), ['paper']);
  assert.match(w.telegramText, /با safety روشن رد می‌شد/);
  assert.match(w.telegramText, /honeypot/);
  assert.match(await say('/safety on'), /روشن شد/);
  await buy(SECOND);
  assert.equal(positions().length, 1);
});

test('safety off also lets through the market filters, the chase limit, the leader minimum and missing security answers', async () => {
  watchWallet(w.db, WALLET, NOW);
  w.pair = { liquidity: 500 }; // the minimum is 20,000
  w.honeypot = () => ({}); // no answer
  await say('/safety_off');
  await buy(TOKEN, WALLET, 0.01); // $6, the minimum is $150; the leader paid $0.000006 and the price is $0.0003: far past the chase limit
  assert.equal(positions().length, 1);
  assert.match(w.telegramText, /leader spent only/);
  assert.match(w.telegramText, /liquidity/);
  assert.match(w.telegramText, /above the leader/);
  assert.match(w.telegramText, /no answer from honeypot\.is/);
});

test('safety off keeps the money limits', async () => {
  watchWallet(w.db, WALLET, NOW);
  await say('/safety_off');
  await say('/set MAX_OPEN_POSITIONS 1');
  await buy(TOKEN);
  await buy(SECOND);
  assert.deepEqual(positions().map((p) => p.mode), ['paper', 'watch']);
});

test('live: switching safety off needs a confirmation in the private chat; switching it on is immediate', async () => {
  await goLive();
  assert.match(await say('/safety_off'), /\/confirm_safety_off/);
  assert.equal(kv('safety'), undefined);
  assert.match(await say('/confirm_safety_off', { at: NOW + 3 * MIN }), /اول \/safety_off/);
  assert.match(await say('/safety off', { group: true }), /چت خصوصی/);
  await say('/safety off');
  assert.match(await say('/confirm_safety_off', { group: true }), /چت خصوصی/);
  await say('/confirm_safety_off');
  assert.equal(kv('safety'), 'off');
  assert.match(await say('/live'), /Safety: <b>خاموش<\/b>/);
  await say('/safety_on', { group: true });
  assert.equal(kv('safety'), undefined);
});

test('live: a pool with 20% price impact is bought only with safety off', async () => {
  watchWallet(w.db, WALLET, NOW);
  await goLive();
  tokensOut = 16_000n * 10n ** 18n;
  await buy(TOKEN);
  assert.equal(signed.length, 0);
  assert.match(w.telegramText, /اثر قیمتی/);
  await say('/safety_off');
  await say('/confirm_safety_off');
  await buy(SECOND);
  assert.equal(signed.length, 1);
});

test('live: safety switched back on while a run is under way stops its buy', async () => {
  watchWallet(w.db, WALLET, NOW);
  await goLive();
  await say('/safety_off');
  await say('/confirm_safety_off');
  onTokenQuote = () => w.db.exec(`DELETE FROM kv WHERE key = 'safety'`);
  await buy(TOKEN);
  assert.equal(signed.length, 0);
  assert.match(w.telegramText, /متوقف شد/);
});

test('/manual copies only the chosen wallet, also across cycles, until /auto', async () => {
  watchWallet(w.db, WALLET, NOW);
  assert.match(await say(`/manual ${OTHER.toUpperCase().replace('0X', '0x')}`), /حالت manual/);
  await buy(TOKEN, WALLET);
  assert.equal(signals().length, 0, 'the watchlist is not copied');
  await buy(SECOND, OTHER);
  assert.deepEqual(positions().map((p) => p.leader), [OTHER]);

  const before = w.net.calls.length;
  await runCycle(w.env, NOW + 30 * MIN);
  const hosts = w.net.calls.slice(before).map((c) => c.url);
  assert.ok(!hosts.some((u) => /geckoterminal|dextrading|mobula/.test(u)), 'no wallet discovery in manual mode');
  await say('/paper');
  await say('/reset');
  assert.equal(kv('copy_mode'), 'manual', 'only /auto ends manual mode');

  assert.match(await say('/auto'), /خودکار/);
  step = 40; // past the cycle
  await buy(THIRD, WALLET);
  assert.deepEqual(positions().map((p) => p.leader), [OTHER, WALLET]);
});

test('a bare /manual asks for the address; links are understood; anything else is refused', async () => {
  assert.match(await say('/manual'), /آدرس کیف پولی/);
  assert.match(await say(`https://bscscan.com/address/${OTHER}`), /حالت manual/);
  assert.deepEqual(JSON.parse(kv('manual_wallets')!), [OTHER]);
  await say('/auto');
  await say('/manual');
  assert.match(await say('hello'), /آدرس کیف پولی در پیام نبود/);
  await say('/manual');
  await say('/status');
  assert.equal(await say(OTHER), '', 'another command ended the question');
  assert.match(await say(`/manual ${OTHER}`, { group: true }), /چت خصوصی/);
  assert.match(await say('/manual 0x123'), /آدرس معتبر/);
  assert.equal(kv('copy_mode'), undefined);
});

test('/manual add and remove, /remove and /mute; an emptied list stays manual and copies nothing', async () => {
  watchWallet(w.db, WALLET, NOW);
  await say(`/manual ${OTHER}`);
  await say(`/manual add ${THIRD}`);
  assert.deepEqual(JSON.parse(kv('manual_wallets')!), [OTHER, THIRD]);
  assert.match(await say(`/mute ${THIRD}`), /\/manual add|\/manual remove/);
  await say(`/manual remove ${THIRD}`);
  assert.match(await say(`/remove ${OTHER}`), /manual/);
  assert.equal(kv('copy_mode'), 'manual');
  assert.deepEqual(JSON.parse(kv('manual_wallets')!), []);
  assert.match(await say('/status'), /لیست خالی/);
  assert.match(await say(`/add ${OTHER}`), /\/manual add/);
  await buy(TOKEN, WALLET);
  await buy(SECOND, OTHER);
  assert.equal(positions().length, 0);
});

test('a position opened before /manual still follows the sale of its leader', async () => {
  watchWallet(w.db, WALLET, NOW);
  await buy(TOKEN);
  await say(`/manual ${OTHER}`);
  w.head = 1100;
  w.leaderSells(99, 1098, { tokens: 1_000_000n });
  await runMonitor(w.env, NOW + 2 * MIN);
  assert.equal(positions()[0].close_reason, 'leader_sold');
});

test('a leader that is watched only for his sale is not copied when he buys again', async () => {
  watchWallet(w.db, WALLET, NOW);
  await buy(TOKEN);
  await say(`/manual ${OTHER}`);
  await buy(SECOND, WALLET); // still watched because of the open position, but not followed
  assert.equal(signals().length, 1);
  await say('/auto');
  await say(`/mute ${WALLET}`);
  await buy(THIRD, WALLET); // muted: the same
  assert.equal(signals().length, 1);
  assert.equal(positions().length, 1);
});

test('a buy that still waits when the mode changes is dropped', async () => {
  watchWallet(w.db, WALLET, NOW);
  w.honeypot = () => ({}); // the signal waits for the second security source
  await buy(TOKEN, WALLET);
  assert.equal(signals()[0].state, 'pending');
  await say(`/manual ${OTHER}`);
  w.honeypot = () => honeypotOk();
  await runMonitor(w.env, NOW + 2 * MIN);
  assert.equal(signals()[0].state, 'skipped');

  w.honeypot = () => ({});
  step = 2;
  await buy(SECOND, OTHER);
  assert.equal(signals()[1].state, 'pending');
  await say('/auto');
  assert.equal(signals()[1].state, 'skipped');
  assert.equal(positions().length, 0);
});

test('live: a wallet taken off the manual list while a run is under way is not bought for', async () => {
  await goLive();
  await say(`/manual ${OTHER}`);
  onTokenQuote = () => w.db.exec(`UPDATE kv SET value = '[]' WHERE key = 'manual_wallets'`);
  await buy(TOKEN, OTHER);
  assert.equal(signed.length, 0);
  onTokenQuote = null;
  await say(`/manual ${OTHER}`);
  await buy(SECOND, OTHER);
  assert.equal(signed.length, 1, 'and it is bought for when it is on the list');
});

test('/status and /filters show both switches', async () => {
  for (const command of ['/status', '/filters']) {
    const text = await say(command);
    assert.match(text, /Safety: <b>روشن<\/b>/);
    assert.match(text, /کپی: خودکار/);
  }
  await say('/safety_off');
  await say(`/manual ${OTHER}`);
  for (const command of ['/status', '/filters']) {
    const text = await say(command);
    assert.match(text, /Safety: <b>خاموش<\/b>/);
    assert.match(text, /کپی: <b>manual<\/b>/);
  }
});
