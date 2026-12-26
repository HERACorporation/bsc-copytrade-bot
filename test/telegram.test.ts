import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { signerFactory } from '../src/chain/signer.ts';
import { runMonitor } from '../src/core/jobs.ts';
import { handleRequest, safeEqual } from '../src/index.ts';
import { packMessages, plainHtml, stripTags, MAX_MESSAGE } from '../src/telegram/api.ts';
import { copyWallet, short, walletLink } from '../src/format.ts';
import { COMMAND_MENU, handleUpdate, parseCommand } from '../src/telegram/commands.ts';
import { CAKE } from '../src/chain/constants.ts';
import { PAIR, TOKEN, WALLET, addr, dexTrader } from './helpers/fixtures.ts';
import { jsonRpc } from './helpers/net.ts';
import { BNB, receipt, rpcTx, transferLog, txHash } from './helpers/chain.ts';
import { SECRET, World, watchWallet } from './helpers/world.ts';

const NOW = Date.now();
let w: World;
const original = signerFactory.create;

beforeEach(() => {
  w = new World(NOW).install();
});
afterEach(() => {
  w.restore();
  signerFactory.create = original;
});

const say = async (text: string, chat: number | string = 42): Promise<string> => {
  w.clearTelegram();
  await handleUpdate(w.env, { message: { chat: { id: chat }, text } }, NOW);
  return w.telegramText;
};
const kv = (key: string): string | undefined => w.db.row<{ value: string }>(`SELECT value FROM kv WHERE key = ?`, key)?.value;

test('parseCommand handles bot suffixes, case and arguments', () => {
  assert.deepEqual(parseCommand('/status'), { command: 'status', args: [] });
  assert.deepEqual(parseCommand('/Set@my_bot  MIN_SCORE   70'), { command: 'set', args: ['MIN_SCORE', '70'] });
  assert.equal(parseCommand('hello'), null);
  assert.equal(parseCommand('/'), null);
});

test('message packing never splits a message and respects the Telegram limit', () => {
  const parts = packMessages(['a'.repeat(2000), 'b'.repeat(2000), 'c'.repeat(100)]);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((p) => p.length <= MAX_MESSAGE));
  assert.equal(packMessages([]).length, 0);
  assert.equal(packMessages(['x'.repeat(10_000)])[0]!.length, MAX_MESSAGE);
  assert.equal(stripTags('<b>hi</b> &lt;3 &amp; <a href="x">link</a>'), 'hi <3 & link');
});

test('only the configured chat is answered; strangers and non-commands are ignored', async () => {
  assert.equal(await say('/status', 999), '');
  assert.equal(await say('/status', '43'), '');
  assert.equal(await say('just chatting'), '');
  assert.equal(w.net.count('api.telegram.org'), 0);
  assert.match(await say('/help'), /ربات کپی‌ترید/);
  assert.match(await say('/start'), /\/selftest/);
  assert.match(await say('/nonsense'), /دستور ناشناخته/);
});

test('/status shows the mode, the limits, the services and what is missing', async () => {
  const text = await say('/status');
  assert.match(text, /شبیه‌سازی \(paper\)/);
  assert.match(text, /0\.01 BNB/);
  assert.doesNotMatch(text, /تنظیم نشده/);
  w.restore();
  w = new World(NOW, { BSC_RPC_URL: undefined, MOBULA_API_KEY: undefined, TRADE_MODE: 'live' }).install();
  const bare = await say('/status');
  assert.match(bare, /واقعی \(live\)/);
  assert.match(bare, /BSC_RPC_URL/);
  assert.doesNotMatch(bare, /MOBULA_API_KEY/, 'Mobula is optional now, so it is not listed as missing');
  assert.match(bare, /PRIVATE_KEY/);
});

test('watchlist commands: add, list, details, mute, unmute, remove (and bad input)', async () => {
  assert.match(await say('/wallets'), /هنوز کیف پولی در واچ‌لیست نیست/);
  assert.match(await say('/add 0x123'), /آدرس معتبر/);
  assert.match(await say(`/add ${WALLET.toUpperCase().replace('0X', '0x')}`), /به واچ‌لیست اضافه شد/);
  assert.equal(w.db.row<any>(`SELECT status, source FROM wallets WHERE address = ?`, WALLET).status, 'watching');
  assert.match(await say('/wallets'), /اضافه‌شده‌ی دستی/);
  assert.match(await say(`/wallet ${WALLET}`), /وضعیت: <b>watching<\/b>/);
  assert.match(await say(`/wallet ${addr(0x9)}`), /در دیتابیس نیست/);
  assert.match(await say(`/mute ${WALLET}`), /بی‌صدا شد/);
  assert.equal(w.db.row<any>(`SELECT status FROM wallets`).status, 'paused');
  assert.match(await say(`/mute ${WALLET}`), /پیدا نشد/);
  assert.match(await say(`/unmute ${WALLET}`), /دوباره رصد می‌شود/);
  assert.match(await say(`/remove ${WALLET}`), /حذف شد/);
  assert.equal(w.db.row<any>(`SELECT status FROM wallets`).status, 'removed');
  assert.match(await say(`/remove ${addr(0x77)}`), /حذف شد/);
});

test('a removed wallet is never queued again by discovery', async () => {
  await say(`/remove ${WALLET}`);
  const { runCycle } = await import('../src/core/jobs.ts');
  await runCycle(w.env, NOW);
  assert.equal(w.db.row<any>(`SELECT status FROM wallets WHERE address = ?`, WALLET).status, 'removed');
});

test('filters: list is split into messages under the limit, /set and /reset persist', async () => {
  await handleUpdate(w.env, { message: { chat: { id: 42 }, text: '/filters' } }, NOW);
  assert.ok(w.sent.length >= 1);
  assert.ok(w.sent.every((m) => m.text.length <= MAX_MESSAGE));
  assert.match(w.telegramText, /MIN_SCORE<\/code> = 60/);

  assert.match(await say('/set min_score 70'), /MIN_SCORE<\/code> = <b>70/);
  assert.equal(JSON.parse(kv('filters')!).MIN_SCORE, 70);
  assert.match(await say('/filters'), /MIN_SCORE<\/code> = 70 ✏️ \(پیش‌فرض 60\)/);
  assert.match(await say('/set NOPE 1'), /نامعتبر/);
  assert.match(await say('/set MIN_SCORE abc'), /عدد/);
  assert.match(await say('/set MIN_SCORE -3'), /عدد/);
  assert.match(await say('/set MIN_SCORE'), /عدد/);
  assert.match(await say('/set PRIVATE_KEY 1'), /نامعتبر/);
  assert.match(await say('/reset MIN_SCORE'), /به پیش‌فرض/);
  assert.equal(JSON.parse(kv('filters')!).MIN_SCORE, undefined);
  await say('/set TAKE_PROFIT_PCT 0');
  await say('/set STOP_LOSS_PCT 10');
  assert.match(await say('/reset'), /همه‌ی فیلترها/);
  assert.equal(kv('filters'), undefined);
});

test('a changed filter really changes the next run (min wallet score raised above the good wallet)', async () => {
  await say('/set MIN_SCORE 99');
  const { runCycle } = await import('../src/core/jobs.ts');
  await runCycle(w.env, NOW);
  const wallet = w.db.row<any>(`SELECT * FROM wallets WHERE address = ?`, WALLET);
  assert.equal(wallet.status, 'rejected');
  assert.match(wallet.reasons, /score/);
});

test('/pause and /resume', async () => {
  assert.match(await say('/pause'), /متوقف شد/);
  assert.equal(kv('paused'), '1');
  assert.match(await say('/status'), /متوقف/);
  assert.match(await say('/resume'), /ادامه پیدا کرد/);
  assert.equal(kv('paused'), '0');
});

async function openOnePosition(): Promise<void> {
  watchWallet(w.db, WALLET, NOW);
  w.head = 1000;
  await runMonitor(w.env, NOW);
  w.head = 1006;
  const hash = txHash(1);
  const log = transferLog(TOKEN, PAIR, WALLET, 1_000_000n * 10n ** 18n, 1004, hash);
  w.logs.push(log);
  w.txs.set(hash, rpcTx(hash, WALLET, BNB(0.5)));
  w.receipts.set(hash, receipt(hash, 1004, [log]));
  await runMonitor(w.env, NOW + 60_000);
  w.clearTelegram();
}

test('/positions, /signals, /tokens, /report show the data; /close closes on the next minute', async () => {
  await openOnePosition();
  assert.match(await say('/positions'), /MEME/);
  assert.match(await say('/positions'), /شبیه‌سازی/);
  assert.match(await say('/signals'), /🟢 .*MEME/);
  assert.match(await say('/tokens'), /هنوز توکنی/);
  assert.match(await say('/report'), /گزارش/);
  assert.match(await say('/report'), /MEME/);

  assert.match(await say('/close'), /شماره/);
  assert.match(await say('/close 999'), /پیدا نشد/);
  assert.match(await say('/close 1'), /درخواست بستن موقعیت #1/);
  assert.equal(w.db.row<any>(`SELECT close_requested FROM positions`).close_requested, 'manual');
  await runMonitor(w.env, NOW + 2 * 60_000);
  const p = w.db.row<any>(`SELECT * FROM positions`);
  assert.equal(p.status, 'closed');
  assert.equal(p.close_reason, 'manual');
  assert.match(w.telegramText, /بستن دستی/);
  assert.match(await say('/close all'), /موقعیت بازی نیست/);
});

test('/close all closes every open position', async () => {
  await openOnePosition();
  assert.match(await say('/close all'), /بستن 1 موقعیت/);
});

test('/selftest checks every service and reports each one', async () => {
  w.pairs.set(CAKE, { token: CAKE, priceUsd: 2.5, priceNative: 0.004, liquidity: 9_000_000 });
  w.logs = [];
  let created = '';
  signerFactory.create = async (key: string) => {
    created = key;
    return { address: addr(0xfeed), sign: async () => '0x' } as never;
  };
  w.restore();
  w = new World(NOW, { PRIVATE_KEY: '0x' + '1'.repeat(64) }).install();
  w.pairs.set(CAKE, { token: CAKE, priceUsd: 2.5, priceNative: 0.004, liquidity: 9_000_000 });
  w.dexTraders = [dexTrader(WALLET)];
  w.dexCoins = [{ coin: 'MEME', address: TOKEN, signal: 'strong' }];
  w.net.on('portal.sqd.dev', (call) => new Response(`${JSON.stringify({ header: { number: call.body.toBlock } })}\n`));
  for (const host of ['bsc-dataseed.bnbchain.org', 'bsc-rpc.publicnode.com']) w.net.on(host, jsonRpc({ eth_blockNumber: () => '0x3e8' }));
  const text = await say('/selftest');
  for (const name of ['DexTrading — تریدرهای برتر', 'DexTrading — کوین‌های سمارت‌مانی', 'GeckoTerminal', 'DexScreener', 'DexPaprika', 'GoPlus', 'Mobula', 'RPC بلاک‌چین', 'getLogs', 'نود پشتیبان', 'SQD Portal', 'PRIVATE_KEY']) assert.match(text, new RegExp(name));
  assert.doesNotMatch(text, /❌/);
  assert.match(text, /CAKE \$2\.5000/);
  assert.match(text, /1 تریدر، 1 کارنامه‌ی خوانا/);
  assert.match(text, /1 کوین، 1 آدرس قرارداد/);
  assert.match(text, /هم‌خوان/, 'DexPaprika agrees with DexScreener on the test token');
  assert.match(text, /موجودی/);
  assert.equal(created, '0x' + '1'.repeat(64));
  assert.doesNotMatch(text, /1111111111/, 'the private key is never echoed');
});

test('/selftest names the service that is broken', async () => {
  w.net.on('honeypot.is', new Response('{}', { status: 500 }));
  w.rpcDown = true;
  const text = await say('/selftest');
  assert.match(text, /❌ GoPlus \+ honeypot\.is/);
  assert.match(text, /❌ RPC/);
  assert.match(text, /❌ DexScreener/);
});

// ---------------------------------------------------------------- the HTTP side

const ctxWait = () => {
  const jobs: Promise<unknown>[] = [];
  return { waitUntil: (p: Promise<unknown>) => void jobs.push(p), done: () => Promise.all(jobs) };
};

const post = (path: string, body: unknown, header: string | null = SECRET) =>
  new Request(`https://bot.example.workers.dev${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(header === null ? {} : { 'x-telegram-bot-api-secret-token': header }) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('webhook: the secret in the path AND the Telegram header are both required', async () => {
  const update = { message: { chat: { id: 42 }, text: '/help' } };
  for (const req of [post(`/telegram/${SECRET}`, update, null), post(`/telegram/${SECRET}`, update, 'wrong'), post('/telegram/wrong', update), post('/telegram/', update)]) {
    const wait = ctxWait();
    const res = await handleRequest(req, w.env, wait);
    assert.equal(res.status, 403);
    await wait.done();
  }
  assert.equal(w.sent.length, 0);

  const wait = ctxWait();
  const res = await handleRequest(post(`/telegram/${SECRET}`, update), w.env, wait);
  assert.equal(res.status, 200);
  await wait.done();
  assert.match(w.telegramText, /ربات کپی‌ترید/);
});

test('webhook: without a configured secret everything is refused; bad JSON is a 400', async () => {
  const noSecret = { ...w.env, TELEGRAM_WEBHOOK_SECRET: undefined };
  assert.equal((await handleRequest(post('/telegram/', {}, ''), noSecret, ctxWait())).status, 403);
  assert.equal((await handleRequest(post(`/telegram/${SECRET}`, '{not json'), w.env, ctxWait())).status, 400);
});

test('webhook: a message from a stranger is accepted (200) but never answered', async () => {
  const wait = ctxWait();
  const res = await handleRequest(post(`/telegram/${SECRET}`, { message: { chat: { id: 1 }, text: '/wallets' } }), w.env, wait);
  assert.equal(res.status, 200);
  await wait.done();
  assert.equal(w.sent.length, 0);
});

test('health check, unknown routes and wrong methods', async () => {
  const get = (path: string, method = 'GET') => handleRequest(new Request(`https://x.dev${path}`, { method }), w.env, ctxWait());
  assert.equal((await get('/')).status, 200);
  assert.equal(await (await get('/health')).text(), 'ok');
  assert.equal((await get('/nope')).status, 404);
  assert.equal((await get('/telegram/' + SECRET)).status, 404, 'GET on the webhook path');
  assert.equal((await get('/setup/' + SECRET, 'POST')).status, 404);
});

test('/setup/<secret> registers the webhook and the command menu with Telegram', async () => {
  const res = await handleRequest(new Request(`https://bot.example.workers.dev/setup/${SECRET}`), w.env, ctxWait());
  assert.equal(res.status, 200);
  const hook = w.net.callsTo('/setWebhook')[0]!;
  assert.equal(hook.body.url, `https://bot.example.workers.dev/telegram/${SECRET}`);
  assert.equal(hook.body.secret_token, SECRET);
  assert.deepEqual(hook.body.allowed_updates, ['message']);
  assert.deepEqual(w.net.callsTo('/setMyCommands')[0]!.body.commands, COMMAND_MENU);
  assert.ok(!(await res.text()).includes(SECRET), 'the secret is not echoed back');
  assert.equal((await handleRequest(new Request('https://x.dev/setup/wrong'), w.env, ctxWait())).status, 403);
  w.net.on('/setWebhook', new Response('{}', { status: 401 }));
  const failed = await handleRequest(new Request(`https://x.dev/setup/${SECRET}`), w.env, ctxWait());
  assert.equal(failed.status, 500);
  assert.ok(!(await failed.text()).includes('TEST-TOKEN'), 'errors never contain the bot token');
});

test('safeEqual', () => {
  assert.ok(safeEqual('abc', 'abc'));
  assert.ok(!safeEqual('abc', 'abd'));
  assert.ok(!safeEqual('abc', 'ab'));
  assert.ok(safeEqual('', ''));
});

test('Telegram HTML rejected (400): the message is resent as plain text', async () => {
  let attempt = 0;
  w.net.on('/sendMessage', (call) => {
    attempt += 1;
    if (attempt === 1) return new Response('{"ok":false}', { status: 400 });
    w.sent.push({ chat: call.body.chat_id, text: call.body.text, parse_mode: call.body.parse_mode });
    return { ok: true };
  });
  await handleUpdate(w.env, { message: { chat: { id: 42 }, text: '/pause' } }, NOW);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.parse_mode, undefined);
  assert.doesNotMatch(w.sent[0]!.text, /<b>|<code>/);
});

test('a wallet is shown short with a button that copies the full address (rich message, line breaks written out)', async () => {
  await handleUpdate(w.env, { message: { message_id: 1, chat: { id: 42, type: 'private' }, text: `/add ${WALLET}` } }, NOW);
  assert.equal(w.net.callsTo('/sendMessage').length, 0);
  const sent = w.net.callsTo('/sendRichMessage')[0]!.body;
  assert.equal(String(sent.chat_id), '42');
  assert.ok(sent.rich_message.html.includes(`<tg-button type="copy_text" text="${WALLET}">${short(WALLET)}</tg-button>`), sent.rich_message.html);
  assert.ok(sent.rich_message.html.startsWith('<p>') && !sent.rich_message.html.includes('\n'), sent.rich_message.html);
});

test('rich message rejected (400): sent with sendMessage and the full address, which can still be copied', async () => {
  w.net.on('/sendRichMessage', () => new Response('{"ok":false}', { status: 400 }));
  await handleUpdate(w.env, { message: { message_id: 1, chat: { id: 42, type: 'private' }, text: `/add ${WALLET}` } }, NOW);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.parse_mode, 'HTML');
  assert.ok(w.sent[0]!.text.includes(`<code>${WALLET}</code>`), w.sent[0]!.text);
  assert.doesNotMatch(w.sent[0]!.text, /tg-button/);
});

test('copy buttons are never cut in half by the size limit', () => {
  const list = Array.from({ length: 60 }, (_, i) => `${i + 1}. ${walletLink(addr(i + 1))} — Win 80%`).join('\n');
  const parts = packMessages([list]);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => plainHtml(p).length <= MAX_MESSAGE));
  assert.equal(parts.join('\n'), list, 'nothing is lost or cut');
  assert.equal(packMessages([copyWallet(WALLET)])[0], copyWallet(WALLET));
});
