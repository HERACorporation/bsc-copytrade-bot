import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { hasMetrics, judgeCard, scoreCard } from '../src/core/dexScore.ts';
import { runCycle } from '../src/core/jobs.ts';
import { FILTER_DEFAULTS } from '../src/config.ts';
import { Budget } from '../src/http.ts';
import {
  coinsFromSmartMoney,
  copyTraders,
  parseDurationMin,
  parseNumber,
  parseReport,
  parseRpcBody,
  parseTrader,
  payloadOf,
  smartMoneyTokens,
  traderReport,
} from '../src/sources/dextrading.ts';
import { HOUR, TOKEN, WALLET, addr, dexTrader } from './helpers/fixtures.ts';
import { World } from './helpers/world.ts';

let w: World;
const NOW = Date.now();
beforeEach(() => {
  w = new World(NOW, { MOBULA_API_KEY: undefined }).install(); // DexTrading is the only wallet source here
});
afterEach(() => w.restore());

const wallets = () => w.db.rows<any>(`SELECT * FROM wallets ORDER BY address`);
const rankingCalls = () => w.dexCalls.filter((c) => c.name === 'find_traders_to_copy').length;

// ------------------------------------------------------------------ parsing

test('parseNumber and parseDurationMin understand the formats a report card uses', () => {
  assert.equal(parseNumber(12.5), 12.5);
  assert.equal(parseNumber('$1,234.5'), 1234.5);
  assert.equal(parseNumber('+8.2%'), 8.2);
  assert.equal(parseNumber('x3.4'), 3.4);
  assert.equal(parseNumber('$6.12M'), 6_120_000);
  assert.equal(parseNumber('-3'), -3);
  assert.equal(parseNumber('n/a'), null);
  assert.equal(parseNumber(null), null);
  assert.equal(parseNumber(Number.NaN), null);
  assert.equal(parseDurationMin('1.9 h'), 114);
  assert.equal(parseDurationMin('89 min ago'), 89);
  assert.equal(parseDurationMin('2 days'), 2880);
  assert.equal(parseDurationMin('soon'), null);
  assert.equal(parseDurationMin(5), null);
});

test('parseTrader reads the documented fields, tolerates missing ones, and refuses anything without a wallet address', () => {
  const t = parseTrader(dexTrader(WALLET.toUpperCase().replace('0X', '0x')), NOW)!;
  assert.equal(t.wallet, WALLET);
  assert.equal(t.winRatePct, 72);
  assert.equal(t.wins, 18);
  assert.equal(t.losses, 7);
  assert.equal(t.profitTakenUsd, 18_400);
  assert.equal(t.allInUsd, 15_900);
  assert.equal(t.medianHoldMin, 114);
  assert.deepEqual(t.bestCoin, { coin: 'PEPE2', multiple: 11.5, sharePct: 34 });
  assert.equal(t.verdict, 'good pick');
  // fields the server is not known to send stay null instead of becoming zero
  assert.equal(t.roiPct, null);
  assert.equal(t.coinsTraded, null);
  assert.equal(t.lastTradeAt, null);

  const bare = parseTrader({ wallet: WALLET }, NOW)!;
  assert.equal(bare.winRatePct, null);
  assert.equal(bare.profitTakenUsd, null);
  assert.deepEqual(bare.cautions, []);
  assert.equal(hasMetrics(bare), false);

  assert.equal(parseTrader({ wallet: '0x123' }, NOW), null);
  assert.equal(parseTrader('nope', NOW), null);
  assert.equal(parseTrader({ profitTakenUsd: 5 }, NOW), null);

  // other spellings: a win rate as a fraction, cautions as objects, an optional ROI and last trade
  const alt = parseTrader({ address: WALLET, winRate: 0.64, cautions: [{ text: 'one coin made most of the profit' }, ''], roiPct: 80, lastTrade: '3 h ago', coins: { traded: 20, returned2xOrMore: 5 } }, NOW)!;
  assert.equal(alt.winRatePct, 64);
  assert.deepEqual(alt.cautions, ['one coin made most of the profit']);
  assert.equal(alt.roiPct, 80);
  assert.equal(alt.coinsTraded, 20);
  assert.equal(alt.returned2x, 5);
  assert.equal(alt.lastTradeAt, NOW - 3 * HOUR);
});

test('parseReport merges the top level (verdict, rankings) with the nested report card', () => {
  const card = parseReport(
    { wallet: WALLET, verdict: 'good pick', rankings: [{ period: '7d', rank: 4, winRatePct: 70 }], reportCard: { profitTakenUsd: 9000, wins: 9, losses: 3, cautions: ['bags'] } },
    NOW,
  )!;
  assert.equal(card.wallet, WALLET);
  assert.equal(card.verdict, 'good pick');
  assert.equal(card.winRatePct, 70, 'taken from the ranking row when the card has none');
  assert.equal(card.profitTakenUsd, 9000);
  assert.deepEqual(card.cautions, ['bags']);
  assert.equal(parseReport({ nothing: true }, NOW), null);
  assert.equal(parseReport(null, NOW), null);
});

test('coinsFromSmartMoney finds token contracts, never reads buyer wallets as tokens, and skips quote tokens', () => {
  const buyer = addr(0xb0b);
  const found = coinsFromSmartMoney({
    coins: [
      { coin: 'AAA', address: TOKEN.toUpperCase().replace('0X', '0x'), signal: 'strong', topBuyers: [{ wallet: buyer, profit30d: 1000 }] },
      { symbol: 'BBB', url: `https://dextrading.com/tokens/bsc/${addr(0xb1)}`, topBuyers: [{ wallet: buyer }] },
      { coin: 'CCC', topBuyers: [{ wallet: buyer, link: `/wallet/${buyer}` }] }, // only wallets: no token address
      { coin: 'WBNB', address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' },
      { coin: 'AAA again', address: TOKEN },
    ],
  });
  assert.deepEqual(found.map((c) => c.address), [TOKEN, addr(0xb1)]);
  assert.equal(found[0]!.symbol, 'AAA');
  assert.equal(found[0]!.signal, 'strong');
  assert.deepEqual(coinsFromSmartMoney({ coins: [] }), []);
  assert.deepEqual(coinsFromSmartMoney('garbage'), []);
});

test('coinsFromSmartMoney reads the contract from a nested token object', () => {
  const found = coinsFromSmartMoney({ coins: [{ coin: 'NEST', token: { symbol: 'NEST', address: TOKEN }, topBuyers: [{ wallet: addr(0xb0b) }] }] });
  assert.deepEqual(found.map((c) => c.address), [TOKEN]);
});

test('payloadOf falls back to the text when structuredContent is empty', () => {
  const message = { result: { structuredContent: {}, content: [{ type: 'text', text: JSON.stringify({ traders: [] }) }] } };
  assert.deepEqual(payloadOf(message), { traders: [] });
  assert.deepEqual(payloadOf({ result: { structuredContent: { a: 1 }, content: [] } }), { a: 1 });
});

test('parseRpcBody reads plain JSON and server-sent events; payloadOf unwraps results and reports errors', () => {
  const message = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"traders":[]}' }] } };
  assert.deepEqual(payloadOf(parseRpcBody(JSON.stringify(message))), { traders: [] });
  assert.deepEqual(payloadOf(parseRpcBody(`event: message\ndata: ${JSON.stringify(message)}\n\n`)), { traders: [] });
  assert.throws(() => parseRpcBody('<html>blocked</html>'), /unreadable/);
  assert.throws(() => parseRpcBody('{broken'), /unreadable/);

  assert.deepEqual(payloadOf({ result: { structuredContent: { a: 1 }, content: [] } }), { a: 1 }, 'structured content wins');
  assert.deepEqual(payloadOf({ result: { content: [{ type: 'text', text: 'Here you go:\n```json\n{"x": 2}\n```' }] } }), { x: 2 }, 'JSON inside prose');
  assert.throws(() => payloadOf({ result: { content: [{ type: 'text', text: 'no json here' }] } }), /not JSON/);
  assert.throws(() => payloadOf({ result: { isError: true, content: [{ type: 'text', text: 'bad wallet' }] } }), /bad wallet/);
  assert.throws(() => payloadOf({ error: { code: -32602, message: 'invalid params' } }), /invalid params/);
  assert.throws(() => payloadOf({ result: {} }), /empty/);
  assert.throws(() => payloadOf(null), /unexpected/);
});

// ------------------------------------------------------------------ client

test('copyTraders asks for the BNB Chain ranking (limit capped at the server maximum of 10, style only when asked) and reads the report cards', async () => {
  w.dexTraders = [dexTrader(WALLET), dexTrader(addr(0xcc), { winRatePct: 66 }), { wallet: 'bad' }];
  const cards = await copyTraders(new Budget(10), '30d', 99, NOW);
  assert.equal(cards.length, 2, 'the row without an address is skipped');
  assert.equal(cards[1]!.winRatePct, 66);
  const call = w.dexCalls[0]!;
  assert.equal(call.name, 'find_traders_to_copy');
  assert.deepEqual(call.args, { chain: 'bsc', period: '30d', limit: 10 }, 'the server accepts 1-10 traders per call and no style by default');
  await copyTraders(new Budget(10), '7d', 0, NOW, 'swing');
  assert.deepEqual(w.dexCalls[1]!.args, { chain: 'bsc', period: '7d', limit: 1, style: 'swing' });
  const sent = w.net.callsTo('dextrading.com')[0]!;
  assert.equal(sent.method, 'POST');
  assert.match(String((sent.headers as any).accept), /text\/event-stream/);
  assert.ok((sent.headers as any)['user-agent'], 'a User-Agent is sent');
});

test('the client also works when the server answers with an event stream', async () => {
  w.dexTradingSse = true;
  w.dexTraders = [dexTrader(WALLET)];
  assert.equal((await copyTraders(new Budget(10), '7d', 5, NOW)).length, 1);
});

test('traderReport and smartMoneyTokens', async () => {
  w.dexReports.set(WALLET, { wallet: WALLET, verdict: 'good pick', rankings: [], reportCard: { winRatePct: 71, profitTakenUsd: 5000, wins: 10, losses: 4, cautions: [] } });
  const card = (await traderReport(new Budget(10), WALLET, NOW))!;
  assert.equal(card.winRatePct, 71);
  assert.deepEqual(w.dexCalls[0], { name: 'trader_report_card', args: { wallet: WALLET, chain: 'bsc' } });
  w.dexCoins = [{ coin: 'MEME', address: TOKEN }];
  assert.deepEqual(await smartMoneyTokens(new Budget(10), 50), [TOKEN]);
  assert.deepEqual(w.dexCalls[1]!.args, { chain: 'bsc', period: '24h', limit: 15 });
});

// ------------------------------------------------------------------ judge

const NOW_MS = 1_800_000_000_000;
const judge = (over: Record<string, unknown> = {}, filters: Partial<typeof FILTER_DEFAULTS> = {}) =>
  judgeCard(parseTrader(dexTrader(WALLET, over), NOW_MS)!, { ...FILTER_DEFAULTS, ...filters }, NOW_MS);

test('judgeCard accepts a good card that has none of the fields DexTrading does not send (the old judge rejected every wallet)', () => {
  const v = judge();
  assert.equal(v.ok, true, v.reasons.join('; '));
  assert.ok(v.score >= FILTER_DEFAULTS.DT_MIN_SCORE && v.score <= 100, `score ${v.score}`);
});

test('judgeCard rejects each kind of weak wallet with a readable reason', () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ winRatePct: 45 }, /win rate 45%/],
    [{ wins: 4, losses: 3 }, /only 7 closed coins/],
    [{ wins: 900, losses: 800 }, /bot/],
    [{ profitTakenUsd: 500, allInUsd: 500 }, /profit taken/],
    [{ allInUsd: 3000 }, /unsold coins/],
    [{ medianHold: '0.5 min' }, /median hold/],
    [{ bestCoin: { coin: 'X', multiple: 40, shareOfProfitPct: 92 } }, /92% of the profit/],
    [{ cautions: ['coins that went to zero', 'profit from one coin'] }, /2 cautions/],
    [{ verdict: 'not a good pick' }, /verdict/],
    [{ verdict: 'avoid' }, /verdict/],
  ];
  for (const [over, reason] of cases) {
    const v = judge(over);
    assert.equal(v.ok, false, JSON.stringify(over));
    assert.match(v.reasons.join(' | '), reason, JSON.stringify(over));
  }
});

test('judgeCard: one caution is fine by default, unknown verdict wording is not a rejection, filters are tunable', () => {
  assert.equal(judge({ cautions: ['profit from one coin'] }).ok, true);
  assert.equal(judge({ verdict: 'watch only' }, { DT_REQUIRE_GOOD_PICK: 0 }).ok, true, 'unknown wording: with the strict verdict switched off the numbers decide');
  assert.equal(judge({ verdict: 'watch only' }).ok, false, 'by default only \"good pick\" passes');
  assert.equal(judge({ verdict: 'copy with care' }).ok, false, '\"copy with care\" is DexTrading saying it is not sure');
  assert.equal(judge({ verdict: 'copy with care' }, { DT_REQUIRE_GOOD_PICK: 0 }).ok, true);
  assert.equal(judge({ verdict: '' }).ok, true, 'a card without any verdict text is judged by its numbers');
  assert.equal(judge({ verdict: 'Good pick' }).ok, true);
  assert.equal(judge({ verdict: 'good pick, not a bot' }).ok, true, '"not a bot" is not a warning');
  assert.equal(judge({ verdict: 'no rug risk seen' }, { DT_REQUIRE_GOOD_PICK: 0 }).ok, true, 'a negated warning is not a warning');
  assert.equal(judge({ verdict: 'not a bot, but risky' }).ok, false, 'a real warning next to a negated one still counts');
  assert.equal(judge({ verdict: 'not a good pick, not a bot' }).ok, false);
  assert.equal(judge({ winRatePct: 58 }, { MIN_WIN_RATE_PCT: 60 }).ok, false);
  assert.equal(judge({ cautions: ['a', 'b'] }, { DT_MAX_CAUTIONS: 2, DT_MIN_SCORE: 30 }).ok, true);
  assert.equal(judge({ cautions: ['a', 'b'] }, { DT_MAX_CAUTIONS: 2 }).ok, false, 'two cautions also cost 20 score points');
  assert.equal(judge({ allInUsd: 3000 }, { DT_MIN_ALLIN_RATIO: 0 }).ok, true, '0 switches the bags check off');
});

test('judgeCard uses the optional fields only when the server sends them', () => {
  assert.equal(judge({ roiPct: 5 }).ok, false);
  assert.match(judge({ roiPct: 5 }).reasons.join(' '), /ROI/);
  assert.equal(judge({ roiPct: 120 }).ok, true);
  const idle = judge({ lastTrade: '20 days ago' });
  assert.equal(idle.ok, false);
  assert.match(idle.reasons.join(' '), /inactive/);
  assert.equal(judge({ lastTrade: '2 h ago' }).ok, true);
  // a card without a win rate or profit cannot be judged
  const none = judgeCard(parseTrader({ wallet: WALLET }, NOW_MS)!, FILTER_DEFAULTS, NOW_MS);
  assert.equal(none.ok, false);
  assert.match(none.reasons.join(' '), /no win rate/);
});

test('scoreCard grows with quality and is penalised by cautions and one-coin profit', () => {
  const score = (over: Record<string, unknown> = {}) => scoreCard(parseTrader(dexTrader(WALLET, over), NOW_MS)!, NOW_MS);
  assert.ok(score({ winRatePct: 85 }) > score({ winRatePct: 60 }));
  assert.ok(score({ profitTakenUsd: 90_000, allInUsd: 90_000 }) > score({ profitTakenUsd: 3_000, allInUsd: 3_000 }));
  assert.ok(score({ cautions: ['x'] }) < score());
  assert.ok(score({ bestCoin: { coin: 'X', multiple: 11.5, shareOfProfitPct: 90 } }) < score());
  assert.ok(score() <= 100 && score({ winRatePct: 100, profitTakenUsd: 1e9, allInUsd: 1e9, wins: 500, losses: 0 }) <= 100);
});

// ------------------------------------------------------------------ wallet sync inside the cycle

test('stage 2 through DexTrading: a good wallet is watched with its card numbers, a weak one is rejected with reasons', async () => {
  const weak = addr(0xdd);
  w.dexTraders = [dexTrader(WALLET), dexTrader(weak, { winRatePct: 40, wins: 8, losses: 12 })];
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx);
  assert.deepEqual(ctx.notes, []);

  const good = wallets().find((r) => r.address === WALLET)!;
  assert.equal(good.status, 'watching');
  assert.equal(good.source, 'dextrading');
  assert.equal(good.win_rate, 0.72);
  assert.equal(good.realized_pnl_usd, 18_400);
  assert.equal(good.closed_tokens, 25);
  assert.equal(good.median_hold_min, 114);
  assert.equal(good.roi, null, 'unmeasured numbers stay empty instead of 0');
  assert.equal(good.wallet_age_days, null);
  assert.ok(good.score >= FILTER_DEFAULTS.DT_MIN_SCORE);

  const bad = wallets().find((r) => r.address === weak)!;
  assert.equal(bad.status, 'rejected');
  assert.match(bad.reasons, /win rate 40%/);

  assert.match(w.telegramText, /کیف پول جدید از DexTrading/);
  assert.match(w.telegramText, /Win rate: <b>72%<\/b> \(18 برد \/ 7 باخت\)/);
  assert.match(w.telegramText, /\$18\.4K|18[,.]4/);
  assert.match(w.telegramText, /good pick/);
  assert.match(w.telegramText, /سن کیف پول، استریک برد و ROI در این منبع نیست/);
});

test('the ranking is read once per DT_RANK_EVERY_MIN (one call per style and window: day traders and swing traders, 30 and 7 days), not every cycle', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(rankingCalls(), 4);
  const asked = w.dexCalls.filter((c) => c.name === 'find_traders_to_copy').map((c) => `${c.args.period}:${c.args.style}`);
  assert.deepEqual(asked, ['30d:dayTrader', '30d:swing', '7d:dayTrader', '7d:swing']);
  await runCycle(w.env, NOW + 10 * 60_000);
  await runCycle(w.env, NOW + 20 * 60_000);
  assert.equal(rankingCalls(), 4, 'within the hour nothing is asked again');
  await runCycle(w.env, NOW + 61 * 60_000);
  assert.equal(rankingCalls(), 8);
  assert.equal(wallets().length, 1, 'the same wallet in all four lists is one wallet');
});

test('DT_BOTH_PERIODS 0 reads only the window of DT_PERIOD_DAYS (the old behaviour: 2 calls per ranking)', async () => {
  w.db.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('filters', '{"DT_BOTH_PERIODS":0,"DT_PERIOD_DAYS":7}', 0)`);
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.deepEqual(w.dexCalls.filter((c) => c.name === 'find_traders_to_copy').map((c) => `${c.args.period}:${c.args.style}`), ['7d:dayTrader', '7d:swing']);
});

test('both ranking windows widen the pool: a trader that only the 7-day list shows is found too', async () => {
  const hot = addr(0x7a1);
  w.dexTraders = [dexTrader(WALLET)];
  const answer = w.net.callsTo('dextrading.com');
  assert.equal(answer.length, 0);
  // the 30-day list shows WALLET, the 7-day list shows `hot`
  w.net.on('dextrading.com/api/mcp', (call: any) => {
    const name = String(call.body?.params?.name);
    const args = call.body?.params?.arguments ?? {};
    w.dexCalls.push({ name, args });
    const traders = name === 'find_traders_to_copy' ? (args.period === '7d' ? [dexTrader(hot)] : [dexTrader(WALLET)]) : [];
    const payload = name === 'find_traders_to_copy' ? { traders } : { coins: [] };
    return { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } };
  });
  await runCycle(w.env, NOW);
  assert.deepEqual(
    wallets().map((r) => r.address).sort(),
    [WALLET, hot].sort(),
    'with only the 30-day list the second wallet would never have been seen',
  );
});

test('a watched DexTrading wallet is dropped only after two failing rankings in a row, and a good one resets the count', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(wallets()[0].status, 'watching');
  w.clearTelegram();

  w.dexTraders = [dexTrader(WALLET, { winRatePct: 40, wins: 8, losses: 12 })];
  await runCycle(w.env, NOW + 61 * 60_000);
  assert.equal(wallets()[0].status, 'watching', 'one bad snapshot is not enough');
  assert.equal(wallets()[0].attempts, 1);

  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW + 122 * 60_000);
  assert.equal(wallets()[0].status, 'watching');
  assert.equal(wallets()[0].attempts, 0, 'a good card resets the strikes');

  w.dexTraders = [dexTrader(WALLET, { verdict: 'avoid' })];
  await runCycle(w.env, NOW + 183 * 60_000);
  await runCycle(w.env, NOW + 244 * 60_000);
  assert.equal(wallets()[0].status, 'rejected');
  assert.match(wallets()[0].reasons, /verdict/);
  assert.match(w.telegramText, /از واچ‌لیست حذف شد|حذف/);
});

test('a wallet that left the ranking gets a report-card re-check; an unreadable card never removes it', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  w.dexTraders = [];
  const later = NOW + 73 * HOUR;
  const ctx = await runCycle(w.env, later);
  assert.ok(ctx);
  assert.equal(w.dexCalls.filter((c) => c.name === 'trader_report_card').length, 1);
  assert.equal(wallets()[0].status, 'watching', 'the default card has no numbers: kept');
  assert.match(ctx.notes.join(' '), /no readable win rate\/profit, kept/);
  assert.equal(wallets()[0].analyzed_at, later, 'not asked again every cycle');

  // a readable and bad card, twice, removes it
  w.dexReports.set(WALLET, { wallet: WALLET, verdict: 'avoid', rankings: [], reportCard: { winRatePct: 30, profitTakenUsd: 100, wins: 3, losses: 7, cautions: [] } });
  await runCycle(w.env, later + 73 * HOUR);
  assert.equal(wallets()[0].status, 'watching');
  await runCycle(w.env, later + 146 * HOUR);
  assert.equal(wallets()[0].status, 'rejected');
});

test('wallets added by hand, paused or removed are never overwritten by the ranking', async () => {
  const manual = addr(0x111);
  const paused = addr(0x222);
  const removed = addr(0x333);
  for (const [address, status, source] of [[manual, 'watching', 'manual'], [paused, 'paused', 'dextrading'], [removed, 'removed', 'dextrading']] as const) {
    w.db.exec(`INSERT INTO wallets (address, status, source, score, reasons, priority, added_at, next_check_at) VALUES ('${address}', '${status}', '${source}', 70, '[]', 0, ${NOW}, 0)`);
  }
  w.dexTraders = [manual, paused, removed].map((a) => dexTrader(a, { winRatePct: 20 }));
  await runCycle(w.env, NOW);
  const rows = wallets();
  assert.equal(rows.find((r) => r.address === manual).status, 'watching');
  assert.equal(rows.find((r) => r.address === manual).source, 'manual');
  assert.equal(rows.find((r) => r.address === paused).status, 'paused');
  assert.equal(rows.find((r) => r.address === removed).status, 'removed');
});

test('a full watchlist keeps the better wallets: a clearly better newcomer replaces the weakest, a similar one is turned away', async () => {
  w.db.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('filters', '{"MAX_WATCHED_WALLETS":1}', 0)`);
  w.dexTraders = [dexTrader(WALLET, { winRatePct: 66, profitTakenUsd: 9000, allInUsd: 9000, wins: 20, losses: 8 })];
  await runCycle(w.env, NOW);
  const first = wallets()[0];
  assert.equal(first.status, 'watching');

  const better = addr(0x444);
  w.dexTraders = [dexTrader(better, { winRatePct: 85, profitTakenUsd: 80_000, allInUsd: 80_000, wins: 40, losses: 7 })];
  await runCycle(w.env, NOW + 61 * 60_000);
  assert.equal(wallets().find((r) => r.address === better).status, 'watching');
  assert.equal(wallets().find((r) => r.address === WALLET).status, 'rejected');
  assert.match(wallets().find((r) => r.address === WALLET).reasons, /replaced by a better wallet/);

  const similar = addr(0x555);
  w.dexTraders = [dexTrader(similar, { winRatePct: 85, profitTakenUsd: 80_000, allInUsd: 80_000, wins: 40, losses: 7 })];
  await runCycle(w.env, NOW + 122 * 60_000);
  assert.equal(wallets().find((r) => r.address === similar).status, 'rejected');
  assert.match(wallets().find((r) => r.address === similar).reasons, /watchlist is full/);
});

test('when every card is unreadable the cycle says so instead of silently finding nothing', async () => {
  w.dexTraders = [{ wallet: WALLET }];
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx);
  assert.match(ctx.notes.join(' '), /no readable win rate and profit/);
  assert.equal(wallets()[0].status, 'rejected');
});

// ------------------------------------------------------------------ stage 1 and rate limits

test('smart-money coins from DexTrading feed stage 1 (and only every DT_COINS_EVERY_MIN)', async () => {
  w.trending = [];
  w.dexCoins = [{ coin: 'MEME', address: TOKEN, signal: 'strong' }];
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx);
  assert.equal(w.db.row<any>(`SELECT status FROM tokens WHERE address = ?`, TOKEN)!.status, 'passed');
  const asked = () => w.dexCalls.filter((c) => c.name === 'smart_money_buying_now').length;
  assert.equal(asked(), 1);
  await runCycle(w.env, NOW + 10 * 60_000);
  assert.equal(asked(), 1);
  await runCycle(w.env, NOW + 31 * 60_000);
  assert.equal(asked(), 2);
});

test('HTTP 429 from DexTrading pauses the host, for longer each time it happens again, instead of hammering it', async () => {
  w.dexTradingStatus = 429;
  w.dexTraders = [dexTrader(WALLET)];
  const calls = () => w.net.count('dextrading.com');
  const pause = () => w.db.row<any>(`SELECT value FROM kv WHERE key = 'cool:dextrading.com'`)?.value;

  const first = await runCycle(w.env, NOW);
  assert.ok(first);
  assert.match(first.notes.join(' '), /dextrading\.com/);
  assert.equal(calls(), 1, 'the first 429 pauses the host, so the ranking call is not even sent');
  assert.equal(pause(), `${NOW + 120_000}:120000`);

  await runCycle(w.env, NOW + 60_000);
  assert.equal(calls(), 1, 'paused: no new request');

  await runCycle(w.env, NOW + 10 * 60_000);
  assert.equal(calls(), 2, 'one probe once the pause is over');
  assert.equal(pause(), `${NOW + 10 * 60_000 + 240_000}:240000`, 'still limited: the pause doubles');
  assert.equal(wallets().length, 0);

  // the host is back: the wallet is found and the pause is forgotten
  w.dexTradingStatus = 200;
  await runCycle(w.env, NOW + 20 * 60_000);
  assert.equal(wallets()[0].status, 'watching');
  assert.equal(pause(), undefined);
});
