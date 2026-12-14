import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { SELECTOR } from '../src/chain/abi.ts';
import { USDT } from '../src/chain/constants.ts';
import { signerFactory, type LegacyTx } from '../src/chain/signer.ts';
import { sealKey, unsealKey } from '../src/core/botWallet.ts';
import { runMonitor } from '../src/core/jobs.ts';
import { MAX_MESSAGE } from '../src/telegram/api.ts';
import { COMMAND_MENU, handleUpdate } from '../src/telegram/commands.ts';
import { utcDay } from '../src/util.ts';
import { TOKEN, WALLET, addr } from './helpers/fixtures.ts';
import { hex, txHash, word } from './helpers/chain.ts';
import { World, watchWallet } from './helpers/world.ts';

// The bot's wallet, the paper/live switch and the dollar amounts, all driven from Telegram.

const NOW = Date.now();
const MIN = 60_000;
const KEY_A = '0x' + 'a'.repeat(64);
const KEY_B = '0x' + 'b'.repeat(64);
const addressOf = (key: string): string => '0x' + key.slice(-40);
const SEED = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
const original = signerFactory.create;

let w: World;
let nextId = 0;
let signed: LegacyTx[];
let usedKeys: string[];
// the fake chain
let tokensOut: bigint; // what the router quotes for a buy
let bnbOnChain: bigint | null; // USDT for 1 BNB; null = the quote fails
let onTokenQuote: (() => void) | null;

const amounts = (a: bigint, b: bigint): string => '0x' + [32n, 2n, a, b].map((n) => word(n).slice(2)).join('');

function withChain(world: World): World {
  Object.assign(world.handlers, {
    eth_gasPrice: () => hex(1_000_000_000n),
    eth_estimateGas: () => hex(200_000n),
    eth_sendRawTransaction: () => txHash(900 + signed.length),
    eth_call: ([call]: { data: string }[]) => {
      const data = String(call!.data);
      if (data.startsWith(SELECTOR.decimals)) return word(18n);
      if (data.startsWith(SELECTOR.balanceOf) || data.startsWith(SELECTOR.allowance)) return word(0n);
      if (data.startsWith(SELECTOR.getAmountsOut)) {
        if (data.includes(USDT.slice(2))) {
          if (bnbOnChain === null) throw new Error('execution reverted');
          return amounts(10n ** 18n, bnbOnChain);
        }
        onTokenQuote?.();
        return amounts(10n ** 16n, tokensOut);
      }
      throw new Error(`unexpected eth_call ${data.slice(0, 10)}`);
    },
  });
  watchWallet(world.db, WALLET, NOW);
  return world;
}

function use(world: World): void {
  w.restore();
  w = world.install();
}

beforeEach(() => {
  signed = [];
  usedKeys = [];
  tokensOut = 19_500n * 10n ** 18n; // 0.01 BNB at $600 buys 20,000 tokens at $0.0003
  bnbOnChain = 600n * 10n ** 18n;
  onTokenQuote = null;
  signerFactory.create = async (key: string) => {
    usedKeys.push(key);
    return {
      address: addressOf(key),
      sign: async (tx: LegacyTx) => {
        signed.push(tx);
        return `0xsigned${signed.length}`;
      },
    };
  };
  w = new World(NOW).install();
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

/** The watched wallet buys these tokens and the monitor picks it up. */
async function copy(tokens: string[] = [TOKEN]): Promise<void> {
  w.clearTelegram();
  w.head = 1000;
  await runMonitor(w.env, NOW);
  w.head = 1006;
  tokens.forEach((token, i) => w.leaderBuys(i + 1, 1004, { token }));
  await runMonitor(w.env, NOW + MIN);
}

async function goLiveFromTelegram(): Promise<void> {
  await say(`/setkey ${KEY_A}`);
  await say('/live');
  assert.match(await say('/confirm_live'), /روشن شد/);
}

test('/setkey asks, erases the next message, stores the key encrypted and shows only the address', async () => {
  assert.match(await say('/setkey'), /private key/);
  const reply = await say(KEY_A.slice(2));
  assert.deepEqual(w.deleted, [nextId]);
  assert.match(reply, new RegExp(addressOf(KEY_A)));
  assert.match(reply, /از چت پاک شد/);
  assert.doesNotMatch(reply, /a{60}/);
  assert.match(kv('wallet:key')!, /^v1:/);
  assert.doesNotMatch(JSON.stringify(w.db.rows('SELECT * FROM kv')), /a{60}/i, 'the plain key is nowhere in the database');
  assert.equal(await unsealKey(w.env, kv('wallet:key')!), KEY_A);
  assert.match(await say('/mywallet'), /از تلگرام/);
});

test('a secret sent without /setkey is erased and never stored; ordinary text is left alone', async () => {
  for (const text of [KEY_A, `/add ${KEY_A}`, `/set PRIVATE_KEY ${KEY_A}`, KEY_A.slice(0, 63), SEED]) {
    const reply = await say(text);
    assert.ok(w.deleted.includes(nextId), text.slice(0, 20));
    assert.match(reply, /ذخیره نشد/, text.slice(0, 20));
  }
  assert.equal(kv('wallet:key'), undefined);
  assert.equal(await say('سلام'), '');
  await say(`/wallet ${addr(1)}`); // an address is not a secret
  assert.ok(!w.deleted.includes(nextId));
});

test('/setkey refuses groups, recovery phrases and garbage; another command or 5 minutes end the prompt', async () => {
  assert.match(await say('/setkey', { group: true }), /چت خصوصی/);
  assert.match(await say(`/setkey ${KEY_A}`, { group: true }), /دیده شده/);
  assert.ok(w.deleted.includes(nextId));
  await say('/setkey');
  assert.match(await say(SEED), /عبارت بازیابی/);
  await say('/setkey');
  assert.match(await say('hello'), /private key نیست/);
  await say('/setkey');
  await say('/status');
  assert.match(await say(KEY_A), /ذخیره نشد/);
  await say('/setkey');
  assert.match(await say(KEY_A, { at: NOW + 6 * MIN }), /ذخیره نشد/);
  assert.equal(kv('wallet:key'), undefined);
});

test('a key leaves the chat even when the database is down', async () => {
  w.env.DB = { prepare: () => { throw new Error('database is down'); }, batch: async () => [] };
  await assert.rejects(say(KEY_A), /database is down/);
  assert.deepEqual(w.deleted, [nextId]);
});

test('a message Telegram does not delete is reported', async () => {
  w.deleteFails = true;
  await say('/setkey');
  assert.match(await say(KEY_A), /خودتان پاکش کنید/);
});

test('/live needs a wallet and a confirmation within 2 minutes; /paper goes back', async () => {
  assert.match(await say('/live'), /\/setkey/);
  assert.match(await say('/confirm_live'), /اول \/live/);
  await say(`/setkey ${KEY_A}`);
  const ask = await say('/live');
  assert.match(ask, /\/confirm_live/);
  assert.match(ask, new RegExp(addressOf(KEY_A)));
  assert.match(ask, /0\.01 BNB/);
  assert.equal(kv('trade_mode'), undefined, 'nothing changes before the confirmation');
  assert.match(await say('/confirm_live', { at: NOW + 3 * MIN }), /اول \/live/);
  await say('/live');
  assert.match(await say('/confirm_live', { group: true }), /چت خصوصی/);
  assert.match(await say('/confirm_live'), /روشن شد/);
  assert.equal(kv('trade_mode'), 'live');
  assert.match(await say('/status'), /واقعی \(live\)/);
  await say('/paper');
  assert.equal(kv('trade_mode'), 'paper');
  assert.match(await say('/live', { group: true }), /چت خصوصی/);
});

test('/live is refused without an RPC or without a database that survives a deploy', async () => {
  use(new World(NOW, { BSC_RPC_URL: undefined, PRIVATE_KEY: KEY_A }));
  assert.match(await say('/live'), /BSC_RPC_URL/);
  assert.match(await say('/confirm_live'), /اول \/live/);
  use(new World(NOW, { PRIVATE_KEY: KEY_A, DB_PERSISTENT: '0' }));
  assert.match(await say('/live'), /Volume/);
});

test('the wallet cannot be swapped or removed while real money can be at work', async () => {
  await goLiveFromTelegram();
  assert.match(await say(`/setkey ${KEY_B}`), /\/paper/);
  await say('/paper');
  w.db.exec(`INSERT INTO positions (token, leader, mode, status, entry_price_usd, peak_price_usd, last_price_usd, size_bnb, opened_at)
             VALUES ('${TOKEN}', '${WALLET}', 'live', 'open', 1, 1, 1, 0.01, ${NOW})`);
  assert.match(await say(`/setkey ${KEY_B}`), /\/close all/);
  assert.match(await say('/removekey'), /\/close all/);
  assert.match(await say(`/setkey ${KEY_A}`), /ذخیره شد/, 'the same wallet again is always fine');
  w.db.exec('DELETE FROM positions');
  w.db.exec(`INSERT INTO locks (name, owner, expires_at) VALUES ('monitor', 'x', ${NOW + MIN})`);
  assert.match(await say(`/setkey ${KEY_B}`), /در جریان/);
  assert.match(await say('/removekey'), /در جریان/);
  assert.equal(kv('wallet:address'), addressOf(KEY_A));
  w.db.exec('DELETE FROM locks');
  assert.match(await say(`/setkey ${KEY_B}`), /ذخیره شد/);
  assert.equal(kv('wallet:address'), addressOf(KEY_B));
  await say('/removekey');
  assert.equal(kv('wallet:key'), undefined);
  assert.equal(kv('trade_mode'), 'paper');
});

test('a first key on a server that says TRADE_MODE=live still waits for /live', async () => {
  use(new World(NOW, { TRADE_MODE: 'live' }));
  assert.match(await say(`/setkey ${KEY_A}`), /\/live/);
  assert.equal(kv('trade_mode'), 'paper');
});

test('/set: dollars per coin and trades at once, shown in /filters and /status', async () => {
  assert.match(await say('/set BUY_AMOUNT_USD 10'), /ثبت شد/);
  assert.match(await say('/set max_open_positions ۳'), /ثبت شد/);
  const filters = await say('/filters');
  assert.ok(w.sent.every((m) => m.text.length <= MAX_MESSAGE));
  assert.match(filters, /خرید از هر ارز: <b>\$10<\/b>/);
  assert.match(filters, /معامله‌ی هم‌زمان: <b>3<\/b>/);
  assert.match(filters, /\/set BUY_AMOUNT_USD/);
  assert.match(await say('/status'), /\$10/);
  for (const bad of ['1,5', '0', 'abc', '1e3', '-5', '100000', '']) assert.match(await say(`/set BUY_AMOUNT_USD ${bad}`), /مقدار باید/, bad);
  assert.match(await say('/set MAX_OPEN_POSITIONS 2.5'), /عدد صحیح/);
  assert.match(await say('/set BUY_AMOUNT_USD 500', { group: true }), /چت خصوصی/);
  assert.deepEqual(JSON.parse(kv('money')!), { BUY_AMOUNT_USD: 10, MAX_OPEN_POSITIONS: 3 });
  await say('/reset');
  assert.ok(kv('money'), '/reset without a name only resets the filters');
  await say('/reset BUY_AMOUNT_USD');
  await say('/reset MAX_OPEN_POSITIONS');
  assert.equal(kv('money'), undefined);
});

test('paper trades have the dollar size, and the daily limit counts dollars', async () => {
  const second = addr(0x2222);
  w.setPrice(0.0003, second);
  watchWallet(w.db, WALLET, NOW);
  await say('/set BUY_AMOUNT_USD 12');
  await say('/set MAX_DAILY_BUY_USD 20');
  await copy([TOKEN, second]);
  assert.deepEqual(positions().map((p) => p.mode).sort(), ['paper', 'watch']);
  assert.ok(Math.abs(positions().find((p) => p.mode === 'paper').size_bnb - 12 / 600) < 1e-9);
  assert.match(w.telegramText, /\$12 \(≈0\.02 BNB\)/);
  assert.match(w.telegramText, /سقف خرید روزانه رسیده \(\$20\)/);
});

test('MAX_OPEN_POSITIONS from Telegram limits the trades open at once', async () => {
  const second = addr(0x2222);
  w.setPrice(0.0003, second);
  watchWallet(w.db, WALLET, NOW);
  await say('/set MAX_OPEN_POSITIONS 1');
  await copy([TOKEN, second]);
  assert.deepEqual(positions().map((p) => p.mode).sort(), ['paper', 'watch']);
  assert.match(w.telegramText, /سقف پوزیشن‌های باز رسیده \(1\)/);
});

test('live: the key given in Telegram signs a buy sized in dollars at the price of the chain', async () => {
  use(withChain(new World(NOW)));
  bnbOnChain = 500n * 10n ** 18n; // the market data says 600: the chain's own price decides
  tokensOut = 32_500n * 10n ** 18n;
  await goLiveFromTelegram();
  await say('/set BUY_AMOUNT_USD 10');
  usedKeys = [];
  await copy();
  assert.equal(signed.length, 1);
  assert.equal(signed[0]!.value, 2n * 10n ** 16n, '$10 = 0.02 BNB');
  assert.ok(usedKeys.includes(KEY_A));
  assert.equal(positions()[0].mode, 'live');
  assert.equal(positions()[0].bnb_usd, 500);
  assert.match(w.telegramText, /\$10 \(≈0\.02 BNB\)/);
  assert.equal(Number(kv(`buyusd:live:${utcDay(NOW + MIN)}`)), 10);
});

test('live: without the chain price a dollar amount buys nothing', async () => {
  use(withChain(new World(NOW)));
  bnbOnChain = null;
  await goLiveFromTelegram();
  await say('/set BUY_AMOUNT_USD 10');
  await copy();
  assert.equal(signed.length, 0);
  assert.equal(positions()[0].mode, 'watch');
  assert.match(w.telegramText, /قیمت BNB معلوم نیست/);
});

test('/paper that arrives while a run is under way stops its buy', async () => {
  use(withChain(new World(NOW)));
  await goLiveFromTelegram();
  onTokenQuote = () => w.db.exec(`UPDATE kv SET value = 'paper' WHERE key = 'trade_mode'`);
  await copy();
  assert.equal(signed.length, 0);
  assert.match(w.telegramText, /متوقف شد/);
  assert.equal(kv('trade_mode'), 'paper', 'the run does not write its old mode back');
});

test('new server secrets: the stored key cannot be opened, nothing is sent, sending it again repairs that', async () => {
  use(withChain(new World(NOW)));
  await goLiveFromTelegram();
  w.env.TELEGRAM_WEBHOOK_SECRET = 'another_secret_value_1234';
  await assert.rejects(unsealKey(w.env, kv('wallet:key')!));
  await copy();
  assert.equal(signed.length, 0);
  assert.match(w.telegramText, /کلید کیف پول ربات/);
  assert.match(await say(`/setkey ${KEY_A}`), /ذخیره شد/);
  assert.equal(await unsealKey(w.env, kv('wallet:key')!), KEY_A);
  assert.equal(kv('trade_mode'), 'live');
});

test('every sealed copy of a key is different and needs both server secrets', async () => {
  const sealed = await sealKey(w.env, KEY_A);
  assert.notEqual(sealed, await sealKey(w.env, KEY_A));
  await assert.rejects(unsealKey({ ...w.env, TELEGRAM_BOT_TOKEN: '1:another' }, sealed));
  await assert.rejects(sealKey({ ...w.env, TELEGRAM_WEBHOOK_SECRET: undefined }, KEY_A));
});

test('every command of the menu has a handler and /help fits into one message', async () => {
  for (const { command } of COMMAND_MENU) assert.doesNotMatch(await say(`/${command}`), /دستور ناشناخته/, command);
  assert.match(await say('/help'), /\/setkey/);
  assert.equal(w.sent.length, 1);
  assert.ok(w.sent[0]!.text.endsWith('اختیاری)'), 'the help text is not cut off');
});
