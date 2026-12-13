import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { FILTER_DEFAULTS, type Filters } from '../src/config.ts';
import { CRITICAL_CAUTION, isCriticalCaution, isGoodPick, judgeCard } from '../src/core/dexScore.ts';
import { DT_RULES_VERSION, rankingStyles } from '../src/core/dtWallets.ts';
import { runCycle } from '../src/core/jobs.ts';
import { isContractCode, judgeWalletFacts, readWalletFacts, type WalletFacts } from '../src/core/walletOnchain.ts';
import { Budget } from '../src/http.ts';
import { Rpc } from '../src/chain/rpc.ts';
import { parseTrader, smartMoneyTokens, styleKindOf } from '../src/sources/dextrading.ts';
import { HOUR, TOKEN, WALLET, addr, dexTrader } from './helpers/fixtures.ts';
import { handleUpdate } from '../src/telegram/commands.ts';
import { World } from './helpers/world.ts';

const NOW = Date.now();
let w: World;
beforeEach(() => {
  w = new World(NOW, { MOBULA_API_KEY: undefined }).install(); // DexTrading is the only wallet source here
});
afterEach(() => w.restore());

const wallets = () => w.db.rows<any>(`SELECT * FROM wallets ORDER BY address`);
const judge = (over: Record<string, unknown> = {}, filters: Partial<Filters> = {}) => judgeCard(parseTrader(dexTrader(WALLET, over), NOW)!, { ...FILTER_DEFAULTS, ...filters }, NOW);
const reasons = (over: Record<string, unknown> = {}, filters: Partial<Filters> = {}) => judge(over, filters).reasons.join(' | ');

// ------------------------------------------------------------------ who the wallet is

test('styleKindOf reads the style DexTrading prints', () => {
  assert.equal(styleKindOf('scalper (seconds to minutes)'), 'scalper');
  assert.equal(styleKindOf('Day trader (minutes to hours)'), 'dayTrader');
  assert.equal(styleKindOf('day-trader'), 'dayTrader');
  assert.equal(styleKindOf('swing (hours to days)'), 'swing');
  assert.equal(styleKindOf('holder (days+)'), 'holder');
  assert.equal(styleKindOf(''), 'unknown');
  assert.equal(styleKindOf('mixed'), 'unknown');
  assert.equal(parseTrader(dexTrader(WALLET, { style: 'scalper (seconds to minutes)' }), NOW)!.styleKind, 'scalper');
});

test('scalpers (bot pattern, too fast to copy) and holders are rejected by default, but can be allowed', () => {
  assert.match(reasons({ style: 'scalper (seconds to minutes)' }), /seconds or minutes/);
  assert.equal(judge({ style: 'scalper' }, { DT_ALLOW_SCALPER: 1 }).ok, true);
  assert.match(reasons({ style: 'holder (days+)' }), /holds for days/);
  assert.equal(judge({ style: 'holder' }, { DT_ALLOW_HOLDER: 1 }).ok, true);
  for (const style of ['day trader (minutes to hours)', 'swing (hours to days)', '']) assert.equal(judge({ style }).ok, true, style);
});

test('red flags always reject (own coins = dev/insider, fake numbers = wash trading, too fast = bot), whatever DT_MAX_CAUTIONS says', () => {
  for (const flag of ['launches its own coins', 'Fake numbers', 'too fast to copy', 'wash trading suspected', 'bundled launches', 'sniper entries', 'MEV bot']) {
    assert.equal(isCriticalCaution(flag), true, flag);
    const verdict = judge({ cautions: [flag] }, { DT_MAX_CAUTIONS: 5 });
    assert.equal(verdict.ok, false, flag);
    assert.match(verdict.reasons.join(' '), /red flag/, flag);
  }
  for (const mild of ['one lucky coin', 'profit from one coin', 'unsold bags', 'coins that went to zero']) assert.equal(isCriticalCaution(mild), false, mild);
  assert.equal(CRITICAL_CAUTION.test('a robot-themed coin'), false, '"bot" only counts as a word of its own');
});

test('mild cautions are still limited by DT_MAX_CAUTIONS (a red flag does not count against that limit twice)', () => {
  assert.equal(judge({ cautions: ['one lucky coin'] }).ok, true);
  assert.match(reasons({ cautions: ['one lucky coin', 'unsold bags'] }), /2 cautions/);
  assert.doesNotMatch(reasons({ cautions: ['launches its own coins'] }), /cautions:/);
  assert.equal(judge({ cautions: ['one lucky coin', 'unsold bags'] }, { DT_MAX_CAUTIONS: 2, DT_MIN_SCORE: 30 }).ok, true, 'allowed by the limit; each caution also costs 10 score points');
});

test('only "good pick" passes by default; DexTrading\'s "copy with care" and "avoid" do not', () => {
  assert.equal(isGoodPick('Good pick'), true);
  assert.equal(isGoodPick('good  pick - strong'), true);
  assert.equal(isGoodPick('copy with care'), false);
  assert.match(reasons({ verdict: 'copy with care' }), /only "good pick" is accepted/);
  assert.match(reasons({ verdict: 'avoid' }), /DexTrading verdict: avoid/);
  assert.equal(judge({ verdict: 'copy with care' }, { DT_REQUIRE_GOOD_PICK: 0 }).ok, true);
});

test('a win rate that is too good to be true is rejected (insider, bot, fake numbers); 0 switches it off', () => {
  const perfect = { winRatePct: 96, wins: 48, losses: 2 };
  assert.match(reasons(perfect), /too good to be true/);
  assert.equal(judge(perfect, { MAX_WIN_RATE_PCT: 0 }).ok, true);
  assert.equal(judge({ winRatePct: 88, wins: 44, losses: 6 }).ok, true, '88% is excellent but possible');
});

test('too few trades prove nothing, and a bot-scale trade count is not a person', () => {
  assert.match(reasons({ wins: 9, losses: 6 }), /only 15 closed coins < 20/);
  assert.match(reasons({ wins: 300, losses: 120 }), /420 closed coins looks like a bot/);
});

test('a median hold under 10 minutes is too fast for a copy that arrives a minute or two late', () => {
  assert.match(reasons({ medianHold: '6 min' }), /median hold 6\.0 min \(too fast to copy\)/);
  assert.equal(judge({ medianHold: '12 min' }).ok, true);
  assert.equal(judge({ medianHold: '4 h' }).ok, true);
});

test('coins that went to zero are counted when the card says how many', () => {
  assert.match(reasons({ coinsGoneToZero: 12, wins: 18, losses: 7 }), /12 of 25 coins went to zero \(48%\)/);
  assert.equal(judge({ coinsGoneToZero: 3, wins: 18, losses: 7 }).ok, true);
  assert.equal(judge({ coinsGoneToZero: 12 }, { DT_MAX_ZERO_COINS_PCT: 0 }).ok, true);
  assert.equal(parseTrader(dexTrader(WALLET, { coinsGoneToZero: '4' }), NOW)!.zeroCoins, 4);
  assert.equal(parseTrader(dexTrader(WALLET), NOW)!.zeroCoins, null, 'unknown stays unknown and rejects nothing');
});

test('the default fixture (a good day trader) still passes every new rule', () => {
  const verdict = judge();
  assert.deepEqual(verdict.reasons, []);
  assert.ok(verdict.score >= FILTER_DEFAULTS.DT_MIN_SCORE);
});

test('the ranking is read for day traders and swing traders; scalpers and holders only when allowed', () => {
  assert.deepEqual(rankingStyles(FILTER_DEFAULTS), ['dayTrader', 'swing']);
  assert.deepEqual(rankingStyles({ ...FILTER_DEFAULTS, DT_ALLOW_SWING: 0 }), ['dayTrader']);
  assert.deepEqual(rankingStyles({ ...FILTER_DEFAULTS, DT_ALLOW_SCALPER: 1, DT_ALLOW_HOLDER: 1 }), ['dayTrader', 'swing', 'scalper', 'holder']);
});

test('smart-money coins that are being sold ("taking profit") are not fed into the token discovery', async () => {
  w.dexCoins = [
    { coin: 'AAA', address: TOKEN, signal: 'strong' },
    { coin: 'BBB', address: addr(0x2222), signal: 'Taking profit' },
    { coin: 'CCC', address: addr(0x3333), signal: 'early' },
  ];
  assert.deepEqual((await smartMoneyTokens(new Budget(10))).sort(), [TOKEN, addr(0x3333)].sort());
});

// ------------------------------------------------------------------ the address itself

test('isContractCode: an ordinary account and an EIP-7702 delegating account are people, anything else with code is a contract', () => {
  assert.equal(isContractCode('0x'), false);
  assert.equal(isContractCode(''), false);
  assert.equal(isContractCode('0xef0100' + 'ab'.repeat(20)), false, 'EIP-7702: still a person\'s account');
  assert.equal(isContractCode('0x6080604052348015600f57600080fd5b50'), true);
  assert.equal(isContractCode('0xef0100' + 'ab'.repeat(19)), true, 'not the delegation format');
});

test('judgeWalletFacts: contract, throwaway, bot-scale and drained wallets are rejected; each limit can be switched off with 0', () => {
  const person: WalletFacts = { isContract: false, txCount: 900, balanceBnb: 0.5 };
  assert.deepEqual(judgeWalletFacts(person, FILTER_DEFAULTS), []);
  assert.match(judgeWalletFacts({ ...person, isContract: true }, FILTER_DEFAULTS).join(), /smart contract/);
  assert.match(judgeWalletFacts({ ...person, txCount: 12 }, FILTER_DEFAULTS).join(), /only 12 transactions/);
  assert.match(judgeWalletFacts({ ...person, txCount: 250_000 }, FILTER_DEFAULTS).join(), /bot scale/);
  assert.match(judgeWalletFacts({ ...person, balanceBnb: 0 }, FILTER_DEFAULTS).join(), /drained/);
  assert.deepEqual(judgeWalletFacts({ ...person, txCount: 12 }, { ...FILTER_DEFAULTS, MIN_WALLET_TXS: 0 }), []);
  assert.deepEqual(judgeWalletFacts({ ...person, txCount: 250_000 }, { ...FILTER_DEFAULTS, MAX_WALLET_TXS: 0 }), []);
  assert.deepEqual(judgeWalletFacts({ ...person, balanceBnb: 0 }, { ...FILTER_DEFAULTS, MIN_WALLET_BNB: 0 }), []);
});

test('readWalletFacts asks the whole list in one batched request and leaves unreadable answers unknown', async () => {
  const a = addr(0xa1);
  const b = addr(0xb2);
  w.codes.set(a, '0x6080');
  w.nonces.set(b, 7);
  w.balances.set(b, 5n * 10n ** 15n);
  const before = w.net.count('rpc.test');
  const facts = await readWalletFacts(new Rpc(w.env.BSC_RPC_URL!, new Budget(10)), [a, b, a]);
  assert.equal(w.net.count('rpc.test') - before, 1, 'three calls per wallet, one HTTP request in total');
  assert.deepEqual(facts.get(a), { isContract: true, txCount: 800, balanceBnb: 2 });
  assert.deepEqual(facts.get(b), { isContract: false, txCount: 7, balanceBnb: 0.005 });
  assert.equal(facts.size, 2, 'a duplicate is asked once');

  w.handlers.eth_getCode = () => {
    throw new Error('method not supported');
  };
  const unknown = await readWalletFacts(new Rpc(w.env.BSC_RPC_URL!, new Budget(10)), [a]);
  assert.equal(unknown.get(a), null);
});

// ------------------------------------------------------------------ inside the cycle

test('a smart contract in the ranking is never watched, and says why', async () => {
  w.codes.set(WALLET, '0x6080604052');
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  const row = wallets()[0];
  assert.equal(row.status, 'rejected');
  assert.match(row.reasons, /smart contract/);
});

test('a brand-new or bot-scale address is rejected even with a perfect card', async () => {
  const fresh = addr(0xf1);
  const huge = addr(0xf2);
  w.nonces.set(fresh, 4);
  w.nonces.set(huge, 900_000);
  w.dexTraders = [dexTrader(fresh), dexTrader(huge)];
  await runCycle(w.env, NOW);
  const byAddress = Object.fromEntries(wallets().map((r) => [r.address, r]));
  assert.equal(byAddress[fresh].status, 'rejected');
  assert.match(byAddress[fresh].reasons, /only 4 transactions/);
  assert.equal(byAddress[huge].status, 'rejected');
  assert.match(byAddress[huge].reasons, /bot scale/);
});

test('an ordinary wallet is added, and the Telegram message shows what the chain says about it', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(wallets()[0].status, 'watching');
  assert.match(w.telegramText, /روی بلاکچین: حساب عادی/);
  assert.match(w.telegramText, /800 تراکنش/);
});

test('when the RPC cannot tell what an address is, a good card waits: neither added nor rejected, asked again next ranking', async () => {
  w.handlers.eth_getCode = () => {
    throw new Error('rpc broke');
  };
  w.dexTraders = [dexTrader(WALLET)];
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx);
  assert.equal(wallets().length, 0, 'no row at all: it is simply not decided yet');
  assert.match(ctx.notes.join(' '), /the RPC did not answer for 1 good wallet/);

  delete (w.handlers as Record<string, unknown>).eth_getCode;
  w.handlers.eth_getCode = () => '0x';
  await runCycle(w.env, NOW + 61 * 60_000);
  assert.equal(wallets()[0].status, 'watching');
});

test('with DT_ONCHAIN_CHECK = 0 the card decides alone', async () => {
  w.db.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('filters', '{"DT_ONCHAIN_CHECK":0}', 0)`);
  w.codes.set(WALLET, '0x6080604052');
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(wallets()[0].status, 'watching');
  assert.equal(w.net.callsTo('rpc.test').filter((c) => JSON.stringify(c.body).includes('eth_getCode')).length, 0);
});

test('a wallet that is already watched is removed at once when the chain shows it is a contract (no second strike)', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(wallets()[0].status, 'watching');
  w.clearTelegram();

  w.codes.set(WALLET, '0x6080604052');
  await runCycle(w.env, NOW + 61 * 60_000);
  assert.equal(wallets()[0].status, 'rejected');
  assert.match(wallets()[0].reasons, /smart contract/);
  assert.match(w.telegramText, /از واچ‌لیست خارج شد/);
});

test('a wallet that was dropped on-chain is not brought back by the stale report-card re-check in the same run', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  w.dexTraders = []; // it left the ranking, so it is up for a report-card re-check (72 h later)
  w.dexReports.set(WALLET, { wallet: WALLET, verdict: 'good pick', rankings: [], reportCard: { winRatePct: 70, profitTakenUsd: 15_000, allInUsd: 14_000, wins: 20, losses: 8, medianHold: '2 h', cautions: [] } });
  w.codes.set(WALLET, '0x6080604052');
  await runCycle(w.env, NOW + 73 * HOUR);
  assert.equal(wallets()[0].status, 'rejected');
});

test('stricter rules: wallets watched under the old rules get judged again soon, and one failing check is enough to remove them', async () => {
  // a wallet that was chosen by the old, lenient rules (a scalper with a "copy with care" verdict)
  w.db.exec(`INSERT INTO wallets (address, status, source, score, reasons, priority, added_at, next_check_at, attempts, analyzed_at) VALUES ('${WALLET}', 'watching', 'dextrading', 70, '[]', 0, ${NOW - 5 * HOUR}, 0, 0, ${NOW - HOUR})`);
  w.dexTraders = [dexTrader(WALLET, { style: 'scalper (seconds to minutes)', verdict: 'copy with care' })];
  await runCycle(w.env, NOW);
  assert.equal(wallets()[0].status, 'rejected', 'removed after ONE failing ranking');
  assert.match(wallets()[0].reasons, /seconds or minutes/);
  assert.equal(w.db.row<any>(`SELECT value FROM kv WHERE key = 'dt:rules'`)!.value, DT_RULES_VERSION);

  // once the new rules are in place, the old "two failing rankings" patience applies again
  const second = addr(0x777);
  w.dexTraders = [dexTrader(second)];
  await runCycle(w.env, NOW + 61 * 60_000);
  w.dexTraders = [dexTrader(second, { verdict: 'copy with care' })];
  await runCycle(w.env, NOW + 122 * 60_000);
  assert.equal(wallets().find((r) => r.address === second).status, 'watching', 'one strike only');
});

test('wallets that are not in the new ranking are re-checked through their report card right away after the rules changed', async () => {
  w.db.exec(`INSERT INTO wallets (address, status, source, score, reasons, priority, added_at, next_check_at, attempts, analyzed_at) VALUES ('${WALLET}', 'watching', 'dextrading', 70, '[]', 0, ${NOW - 5 * HOUR}, 0, 0, ${NOW - HOUR})`);
  w.dexTraders = [];
  w.dexReports.set(WALLET, { wallet: WALLET, verdict: 'copy with care', rankings: [], reportCard: { winRatePct: 70, profitTakenUsd: 15_000, allInUsd: 14_000, wins: 20, losses: 8, medianHold: '2 h', cautions: [] } });
  await runCycle(w.env, NOW);
  assert.equal(w.dexCalls.filter((c) => c.name === 'trader_report_card').length, 1, 'asked at once, not after 72 hours');
  assert.equal(wallets()[0].status, 'rejected');
});

test('wallets of other sources (manual, Mobula) are never touched by the DexTrading rules reset or the on-chain check', async () => {
  const manual = addr(0x901);
  w.db.exec(`INSERT INTO wallets (address, status, source, score, reasons, priority, added_at, next_check_at, attempts) VALUES ('${manual}', 'watching', 'manual', 70, '[]', 0, ${NOW}, 0, 0)`);
  w.codes.set(manual, '0x6080604052');
  w.dexTraders = [];
  await runCycle(w.env, NOW);
  assert.equal(wallets().find((r) => r.address === manual).status, 'watching');
  assert.equal(wallets().find((r) => r.address === manual).attempts, 0);
});

test('/filters lists every filter (a new one that is not in a group would be invisible and only settable by guessing its name)', async () => {
  w.clearTelegram();
  await handleUpdate(w.env, { message: { chat: { id: 42 }, text: '/filters' } }, NOW);
  const text = w.telegramText;
  const missing = Object.keys(FILTER_DEFAULTS).filter((key) => !text.includes(key));
  assert.deepEqual(missing, []);
});
