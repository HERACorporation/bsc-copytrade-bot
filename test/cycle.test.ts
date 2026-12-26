import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { runCycle } from '../src/core/jobs.ts';
import { DAY, PAIR, TOKEN, WALLET, addr, dexTrader, honeypotOk, mobulaTrader } from './helpers/fixtures.ts';
import { World } from './helpers/world.ts';

let w: World;
const NOW = Date.now();

beforeEach(() => {
  w = new World(NOW).install();
});
afterEach(() => w.restore());

const kv = (key: string): string | undefined => w.db.row<{ value: string }>(`SELECT value FROM kv WHERE key = ?`, key)?.value;

test('full 10-minute cycle: pumped token -> security -> trader wallets -> history check -> watchlist -> Telegram', async () => {
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx, 'the cycle ran');
  assert.deepEqual(ctx.notes, []);

  // stage 1: the token passed and was stored with its security result
  const token = w.db.row<any>(`SELECT * FROM tokens WHERE address = ?`, TOKEN)!;
  assert.equal(token.status, 'passed');
  assert.equal(token.source, 'discovery');
  assert.equal(token.sec_ok, 1);
  assert.equal(token.symbol, 'MEME');
  assert.ok(token.wallets_scanned_at > 0, 'its traders were scanned in the same cycle');

  // stage 2: the profitable trader became a candidate, was analysed from its trade history and is now watched
  const wallet = w.db.row<any>(`SELECT * FROM wallets WHERE address = ?`, WALLET)!;
  assert.equal(wallet.status, 'watching');
  assert.ok(wallet.score >= 60, `score ${wallet.score}`);
  assert.equal(Math.round(wallet.win_rate * 100), 80);
  assert.equal(wallet.closed_tokens, 20);
  assert.equal(w.db.row<any>(`SELECT COUNT(*) AS n FROM wallet_hits WHERE wallet = ? AND token = ?`, WALLET, TOKEN).n, 1);

  // notifications: one packed Telegram message with the new wallet and the stage-1 token
  assert.equal(w.sent.length, 1, 'everything is packed into one message');
  assert.equal(w.sent[0]!.chat, '42');
  assert.equal(w.sent[0]!.parse_mode, 'rich'); // it names a wallet, so it carries a copy button
  assert.match(w.telegramText, /کیف پول جدید به واچ‌لیست اضافه شد/);
  assert.match(w.telegramText, /MEME/);
  assert.match(w.telegramText, /Win rate: <b>80%<\/b>/);

  // nothing unexpected was requested from the outside world
  assert.deepEqual(w.net.unmatched, []);
  assert.equal(w.net.count('geckoterminal.com'), 3);
  assert.equal(w.net.count('api.dexscreener.com'), 1);
  assert.equal(w.net.count('gopluslabs.io'), 2, 'one security check of the token + one batched check of the tokens the new wallet traded');
  assert.equal(w.goplusCalls.length, 2);
  // the fixture history has 20 tokens, one per ~2 days: 14 of them are inside the 30-day look-back, and they go to GoPlus together
  assert.equal(w.goplusCalls[1]!.length, 14, 'the tokens of the wallet go to GoPlus in one request, not one request each');
  assert.equal(w.net.count('honeypot.is'), 1);
  // the company the wallet keeps: all of those tokens are clean, so it joined the watchlist as verified (no quarantine)
  assert.equal(wallet.hyg_state, 'ok');
  assert.equal(wallet.hyg_clean, 14);
  assert.equal(wallet.hyg_scam, 0);
  assert.match(w.telegramText, /سلامت توکن‌ها: ✅ از 14 توکنی که خریده 14 سالم/);
  // the Telegram token is only ever in the URL, never in a body
  for (const call of w.net.callsTo('api.telegram.org')) assert.ok(!JSON.stringify(call.body).includes('TEST-TOKEN'));
});

test('a second cycle does not repeat work or messages (verdict cached, wallet known, nothing new to report)', async () => {
  await runCycle(w.env, NOW);
  w.clearTelegram();
  w.net.calls.length = 0;
  const ctx = await runCycle(w.env, NOW + 10 * 60_000);
  assert.ok(ctx);
  assert.equal(w.net.count('gopluslabs.io'), 0, 'security verdict is cached for TOKEN_RECHECK_MIN');
  assert.equal(w.net.count('api.mobula.io'), 0, 'token already scanned, wallet already watched (re-check is only every 72 h)');
  assert.equal(w.sent.length, 0, 'no news and no open positions: no message');
  assert.equal(kv('run:cycle:err'), '');
});

test('a token that fails the security check is rejected, stored, and never leads to wallet scanning', async () => {
  w.honeypot = () => honeypotOk({ honeypotResult: { isHoneypot: true, honeypotReason: 'sell blocked' } });
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx);
  const token = w.db.row<any>(`SELECT * FROM tokens WHERE address = ?`, TOKEN)!;
  assert.equal(token.status, 'rejected');
  assert.match(token.reasons, /honeypot/);
  assert.equal(w.net.count('api.mobula.io'), 0);
  assert.equal(w.db.rows(`SELECT * FROM wallets`).length, 0);
  // the only message allowed is the first-run "I am alive" heartbeat, never a wallet or signal notification
  assert.ok(w.sent.every((m) => m.text.startsWith('💓')), w.telegramText);
});

test('fail closed: when the security APIs are down nothing is decided or cached, and the next cycle retries', async () => {
  w.honeypot = () => {
    throw new Error('unused');
  };
  w.net.on('honeypot.is', new Response('{}', { status: 502 }));
  const first = await runCycle(w.env, NOW);
  assert.ok(first);
  assert.equal(w.db.rows(`SELECT * FROM tokens`).length, 0, 'an unknown verdict is not stored');
  assert.match(first.notes.join(' | '), /security check unavailable/);
  assert.equal(w.db.rows(`SELECT * FROM wallets`).length, 0);

  w.net.on('honeypot.is', () => honeypotOk());
  const second = await runCycle(w.env, NOW + 10 * 60_000);
  assert.ok(second);
  assert.equal(w.db.row<any>(`SELECT status FROM tokens WHERE address = ?`, TOKEN)!.status, 'passed');
});

test('a token that is not pumping or too new never reaches the security APIs (saves API calls)', async () => {
  w.pair = { h1: 2, h6: 3, h24: 4 };
  await runCycle(w.env, NOW);
  assert.equal(w.net.count('gopluslabs.io'), 0);
  w.pair = { createdAt: NOW - 5 * 60_000 };
  await runCycle(w.env, NOW + 10 * 60_000 + 1);
  assert.equal(w.net.count('gopluslabs.io'), 0);
});

test('wallet filters: a wallet with a bad record is rejected with reasons and not watched', async () => {
  w.trades = () => {
    // 20 tokens, every one a loss: win rate 0
    const rows: any[] = [];
    for (let i = 0; i < 20; i++) {
      const token = addr(0x8000 + i);
      const buyAt = NOW - (20 - i) * 2 * DAY;
      const make = (type: string, at: number, usd: number) => ({
        type, operation: 'regular', baseToken: { address: token, symbol: 'X', decimals: 18 }, baseTokenAmount: '1000', baseTokenAmountUSD: String(usd), baseTokenPriceUSD: '1', date: at, transactionHash: '0xaa',
      });
      rows.push(make('buy', buyAt, 500), make('sell', buyAt + 3_600_000, 300));
    }
    return rows;
  };
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx);
  const wallet = w.db.row<any>(`SELECT * FROM wallets WHERE address = ?`, WALLET)!;
  assert.equal(wallet.status, 'rejected');
  assert.match(wallet.reasons, /win rate/);
  assert.doesNotMatch(w.telegramText, /کیف پول جدید/);
});

test('candidate selection: snipers, dust and the pool itself are not queued', async () => {
  w.traders = [
    mobulaTrader(addr(0x61), { labels: ['sniper'] }),
    mobulaTrader(addr(0x62), { pnl: 20 }),
    mobulaTrader(PAIR),
    mobulaTrader(TOKEN),
    mobulaTrader(addr(0x63), { supplyPct: 30 }),
  ];
  await runCycle(w.env, NOW);
  assert.equal(w.db.rows(`SELECT * FROM wallets`).length, 0);
  assert.equal(w.net.count('wallet/trades'), 0);
});

test('without a Mobula key the cycle still runs stage 1 and finds wallets through DexTrading', async () => {
  w.restore();
  const noKey = new World(NOW, { MOBULA_API_KEY: undefined }).install();
  noKey.dexTraders = [dexTrader(WALLET)];
  try {
    const ctx = await runCycle(noKey.env, NOW);
    assert.ok(ctx);
    assert.deepEqual(ctx.notes, [], 'no complaint: Mobula is optional');
    assert.equal(noKey.db.row<any>(`SELECT status FROM tokens WHERE address = ?`, TOKEN)!.status, 'passed');
    const wallet = noKey.db.row<any>(`SELECT * FROM wallets WHERE address = ?`, WALLET)!;
    assert.equal(wallet.status, 'watching');
    assert.equal(wallet.source, 'dextrading');
    assert.equal(noKey.net.count('api.mobula.io'), 0);
    assert.match(noKey.telegramText, /DexTrading/);
  } finally {
    noKey.restore();
  }
});

test('with DexTrading switched off and no Mobula key the cycle says wallet discovery is off', async () => {
  w.restore();
  const off = new World(NOW, { MOBULA_API_KEY: undefined }).install();
  off.db.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('filters', '{"DT_ENABLED":0}', 0)`);
  try {
    const ctx = await runCycle(off.env, NOW);
    assert.ok(ctx);
    assert.match(ctx.notes.join(' '), /DT_ENABLED is 0/);
    assert.equal(off.dexCalls.length, 0);
  } finally {
    off.restore();
  }
});

test('two cycles at the same time: the second one is refused by the lock', async () => {
  const first = runCycle(w.env, NOW);
  const second = runCycle(w.env, NOW);
  const [a, b] = await Promise.all([first, second]);
  assert.ok((a === null) !== (b === null), 'exactly one of them ran');
});

test('Telegram outage: messages are kept and delivered on the next run', async () => {
  w.telegramStatus = 500;
  const first = await runCycle(w.env, NOW);
  assert.ok(first);
  assert.match(first.notes.join(' '), /Telegram send failed/);
  assert.ok(kv('outbox:retry'), 'unsent messages are stored');
  assert.equal(w.sent.length, 0);

  w.telegramStatus = 200;
  await runCycle(w.env, NOW + 10 * 60_000);
  assert.match(w.telegramText, /کیف پول جدید به واچ‌لیست اضافه شد/);
  assert.equal(kv('outbox:retry'), undefined);
});

test('the run stays inside the free-plan guard rails when they are set to the free defaults', async () => {
  w.restore();
  const free = new World(NOW, { SUBREQUEST_LIMIT: '42', D1_QUERY_LIMIT: '45' }).install();
  try {
    const ctx = await runCycle(free.env, NOW);
    assert.ok(ctx);
    assert.deepEqual(ctx.notes, []);
    assert.equal(free.db.row<any>(`SELECT status FROM wallets`)!.status, 'watching', 'the whole pipeline fits the free-plan limits');
    assert.ok(ctx.budget.used <= 42, `requests ${ctx.budget.used}`);
    assert.ok(ctx.db.used <= 45 + 6, `queries ${ctx.db.used}`);
  } finally {
    free.restore();
  }
});
