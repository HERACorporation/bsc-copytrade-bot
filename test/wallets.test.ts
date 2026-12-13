import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FILTER_DEFAULTS } from '../src/config.ts';
import type { Filters } from '../src/config.ts';
import { computeWalletMetrics } from '../src/core/walletMetrics.ts';
import { judgeWallet, scoreWallet, selectCandidates } from '../src/core/walletScore.ts';
import { mapTrade, mapTrader } from '../src/sources/mobula.ts';
import type { Trade, Trader } from '../src/sources/mobula.ts';
import { DAY, HOUR, PAIR, WALLET, addr, goodTrades, mobulaTrader } from './helpers/fixtures.ts';

const f: Filters = { ...FILTER_DEFAULTS };
const NOW = 1_800_000_000_000;

function trade(over: Partial<Trade> & Pick<Trade, 'type' | 'token' | 'time'>): Trade {
  return { operation: 'regular', symbol: 'T', amountUsd: 100, amountTokens: 1000, priceUsd: 0.1, tx: '0x', labels: [], ...over };
}

test('mapTrade understands the Mobula shape and skips non-meme trades', () => {
  const raw = goodTrades(NOW)[0];
  const mapped = mapTrade(raw);
  assert.ok(mapped);
  assert.equal(mapped.type === 'buy' || mapped.type === 'sell', true);
  assert.equal(mapped.token, raw.baseToken.address);
  assert.ok(mapped.amountUsd > 0 && mapped.time > 0);
  // WBNB / stable as the traded token is not a meme-coin trade
  assert.equal(mapTrade({ ...raw, baseToken: { address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' } }), null);
  assert.equal(mapTrade({ ...raw, type: 'transfer' }), null);
  assert.equal(mapTrade({ ...raw, baseTokenAmountUSD: '0', quoteTokenAmountUSD: '0' }), null);
  assert.equal(mapTrade({ ...raw, date: 'not a date' }), null);
  assert.equal(mapTrade(null), null);
  // seconds are converted to milliseconds
  assert.equal(mapTrade({ ...raw, date: 1_700_000_000 })!.time, 1_700_000_000_000);
});

test('mapTrader reads PnL, labels, supply share and timestamps', () => {
  const t = mapTrader(mobulaTrader(WALLET.toUpperCase().replace('0X', '0x'), { pnl: 1234.5, labels: ['smartTrader', 'sniper'], supplyPct: 2.5 }));
  assert.ok(t);
  assert.equal(t.wallet, WALLET);
  assert.equal(t.realizedPnlUsd, 1234.5);
  assert.deepEqual(t.labels, ['smartTrader', 'sniper']);
  assert.equal(t.percentOfSupply, 2.5);
  assert.ok(t.firstTradeAt! > 0 && t.fundedAt! > 0);
  assert.equal(mapTrader({ walletAddress: 'nope' }), null);
  assert.equal(mapTrader(null), null);
});

test('metrics: average-cost accounting, partial sells and win/loss per token', () => {
  const a = addr(0xa1);
  const b = addr(0xb1);
  const trades = [
    // token A: buy 100 for $100, buy 100 more for $300 (avg $2/token); sell 100 for $400 (basis 200 -> +200), sell 100 for $100 (basis 200 -> -100)
    trade({ type: 'buy', token: a, time: NOW - 10 * DAY, amountTokens: 100, amountUsd: 100 }),
    trade({ type: 'buy', token: a, time: NOW - 10 * DAY + HOUR, amountTokens: 100, amountUsd: 300 }),
    trade({ type: 'sell', token: a, time: NOW - 9 * DAY, amountTokens: 100, amountUsd: 400 }),
    trade({ type: 'sell', token: a, time: NOW - 8 * DAY, amountTokens: 100, amountUsd: 100 }),
    // token B: a sell with no known basis is ignored, then a clean loss
    trade({ type: 'sell', token: b, time: NOW - 7 * DAY, amountTokens: 50, amountUsd: 999 }),
    trade({ type: 'buy', token: b, time: NOW - 6 * DAY, amountTokens: 50, amountUsd: 200 }),
    trade({ type: 'sell', token: b, time: NOW - 6 * DAY + 2 * HOUR, amountTokens: 50, amountUsd: 150 }),
  ];
  const m = computeWalletMetrics(trades, NOW);
  assert.equal(m.closedTokens, 2);
  assert.equal(m.winRate, 0.5); // A nets +100, B nets -50
  assert.equal(Math.round(m.realizedPnlUsd), 50);
  assert.equal(m.tradeCount, 7);
  assert.equal(Math.round(m.roi * 1000) / 1000, Math.round((50 / 600) * 1000) / 1000);
  assert.equal(m.bigWins, 0); // A: +100 on 400 basis = 25%
  assert.equal(m.winStreak, 1);
  assert.ok(m.walletAgeDays > 9.9 && m.walletAgeDays < 10.1);
  assert.equal(m.lastTradeAt, NOW - 6 * DAY + 2 * HOUR);
});

test('metrics: win streak, profitable days, hold time, MEV share and funding age', () => {
  const trades: Trade[] = [];
  const outcomes = [1, 1, 1, 0, 1, 1]; // streak of 3 then 2
  outcomes.forEach((win, i) => {
    const token = addr(0xc0 + i);
    const t0 = NOW - (20 - i * 2) * DAY;
    trades.push(trade({ type: 'buy', token, time: t0, amountTokens: 10, amountUsd: 100 }));
    trades.push(trade({ type: 'sell', token, time: t0 + 30 * 60_000, amountTokens: 10, amountUsd: win ? 180 : 60, operation: i === 5 ? 'mev' : 'regular' }));
  });
  const m = computeWalletMetrics(trades, NOW, NOW - 100 * DAY);
  assert.equal(m.closedTokens, 6);
  assert.equal(m.winStreak, 3);
  assert.equal(m.bigWins, 5); // +80% each
  assert.equal(Math.round(m.winRate * 100), 83);
  assert.equal(m.medianHoldMin, 30);
  assert.equal(m.holdSamples, 6);
  assert.equal(Math.round(m.mevShare * 1000) / 1000, Math.round((1 / 12) * 1000) / 1000);
  assert.equal(m.activeDays, 6);
  assert.equal(Math.round(m.profitableDayRatio * 100), 83);
  assert.equal(Math.round(m.walletAgeDays), 100); // funded long ago, not "first seen trade"
  assert.equal(Math.round(m.tradesPerActiveDay), 2);
  assert.ok(m.topWinShare > 0.19 && m.topWinShare < 0.21); // five equal wins
});

test('metrics: empty or junk history is harmless', () => {
  const m = computeWalletMetrics([], NOW);
  assert.equal(m.closedTokens, 0);
  assert.equal(m.winRate, 0);
  assert.equal(m.lastTradeAt, null);
  assert.equal(m.walletAgeDays, 0);
  const junk = computeWalletMetrics([trade({ type: 'buy', token: addr(1), time: 0 }), trade({ type: 'sell', token: addr(1), time: NOW, amountUsd: 0 })], NOW);
  assert.equal(junk.tradeCount, 0);
});

const goodMetrics = () => computeWalletMetrics(goodTrades(NOW).map((raw) => mapTrade(raw)!), NOW);

test('a consistently profitable wallet is accepted with a score above the threshold', () => {
  const m = goodMetrics();
  assert.equal(m.closedTokens, 20);
  assert.equal(Math.round(m.winRate * 100), 80);
  assert.equal(Math.round(m.realizedPnlUsd), 4400);
  assert.ok(m.winStreak >= 4);
  assert.ok(m.walletAgeDays > 30);
  const verdict = judgeWallet(m, f, NOW);
  assert.deepEqual(verdict.reasons, []);
  assert.equal(verdict.ok, true);
  assert.ok(verdict.score >= f.MIN_SCORE && verdict.score <= 100, `score ${verdict.score}`);
});

test('each hard wallet filter can reject on its own', () => {
  const base = goodMetrics();
  const cases: [Partial<typeof base>, RegExp][] = [
    [{ walletAgeDays: 5 }, /wallet age/],
    [{ closedTokens: 3 }, /closed tokens/],
    [{ closedTokens: 5000 }, /looks like a bot/],
    [{ winRate: 0.3 }, /win rate/],
    [{ realizedPnlUsd: 100 }, /realised PnL/],
    [{ roi: 0.01 }, /ROI/],
    [{ activeDays: 2 }, /active days/],
    [{ profitableDayRatio: 0.1 }, /profitable days/],
    [{ winStreak: 1 }, /win streak/],
    [{ tradesPerActiveDay: 200 }, /per active day/],
    [{ medianHoldMin: 0.5 }, /median hold/],
    [{ mevShare: 0.5 }, /MEV/],
    [{ lastTradeAt: NOW - 30 * DAY }, /inactive for 30 days/],
    [{ lastTradeAt: null }, /inactive/],
  ];
  for (const [over, pattern] of cases) {
    const verdict = judgeWallet({ ...base, ...over }, f, NOW);
    assert.equal(verdict.ok, false, JSON.stringify(over));
    assert.match(verdict.reasons.join('; '), pattern, JSON.stringify(over));
  }
});

test('a wallet that passes every hard rule but scores low is still rejected by MIN_SCORE', () => {
  const base = goodMetrics();
  const weak = { ...base, winRate: 0.59, roi: 0.16, realizedPnlUsd: 3100, profitableDayRatio: 0.5, winStreak: 4, bigWins: 0, activeDays: 10, topWinShare: 0.9, lastTradeAt: NOW - 4.5 * DAY, medianHoldMin: 11 };
  const verdict = judgeWallet(weak, f, NOW);
  assert.ok(verdict.score < f.MIN_SCORE, `score ${verdict.score}`);
  assert.match(verdict.reasons.join(), /score/);
  assert.ok(scoreWallet(weak, NOW) < scoreWallet(base, NOW));
  assert.ok(scoreWallet({ ...base, mevShare: 0.6 }, NOW) < scoreWallet(base, NOW));
});

test('score stays inside 0..100', () => {
  const base = goodMetrics();
  for (const m of [base, { ...base, winRate: 1, roi: 50, realizedPnlUsd: 1e9, profitableDayRatio: 1, winStreak: 99, bigWins: 20, activeDays: 90 }, { ...base, winRate: 0, roi: -5, realizedPnlUsd: -1000, topWinShare: 1, mevShare: 1 }]) {
    const s = scoreWallet(m, NOW);
    assert.ok(s >= 0 && s <= 100, String(s));
  }
});

test('candidate selection: only profitable, non-sniper, non-whale, unknown wallets, best first, capped', () => {
  const trader = (n: number, over: Partial<Trader> = {}): Trader =>
    ({ ...mapTrader(mobulaTrader(addr(0x500 + n), { pnl: 1000 + n * 100, labels: [] }))!, ...over });
  const traders: Trader[] = [
    trader(1),
    trader(2, { labels: ['sniper'] }),
    trader(3, { labels: ['insider'] }),
    trader(4, { realizedPnlUsd: 10 }),
    trader(5, { percentOfSupply: 20 }),
    trader(6, { sells: 0 }),
    trader(7),
    trader(8, { labels: ['smartTrader'] }),
    trader(9),
    { ...trader(1), labels: ['proTrader'] }, // duplicate row of wallet 1: merged
    trader(10, { wallet: PAIR }),
  ];
  const picked = selectCandidates(traders, f, new Set([PAIR]), new Set([addr(0x509)])).map((c) => c.trader.wallet);
  for (const bad of [2, 3, 4, 5, 6, 9]) assert.ok(!picked.includes(addr(0x500 + bad)), `wallet ${bad} excluded`);
  assert.ok(!picked.includes(PAIR));
  assert.deepEqual(picked.sort(), [addr(0x501), addr(0x507), addr(0x508)].sort());
  // smart-trader label and bigger PnL go first
  const ordered = selectCandidates(traders, f, new Set([PAIR]), new Set([addr(0x509)])).map((c) => c.trader.wallet);
  assert.equal(ordered[0], addr(0x508));
  // cap per token
  const many = Array.from({ length: 30 }, (_, i) => trader(100 + i));
  assert.equal(selectCandidates(many, f, new Set(), new Set()).length, f.CANDIDATE_MAX_PER_TOKEN);
  // merged duplicate keeps the labels of both rows
  const merged = selectCandidates([trader(1, { labels: ['smartTrader'] }), { ...trader(1), labels: ['proTrader'] }], f, new Set(), new Set());
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]!.trader.labels.sort(), ['proTrader', 'smartTrader']);
});
