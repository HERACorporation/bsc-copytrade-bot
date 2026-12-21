import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { FILTER_DEFAULTS, type Filters } from '../src/config.ts';
import { runJob } from '../src/core/ctx.ts';
import { runCycle, runMonitor } from '../src/core/jobs.ts';
import {
  CLEAN_TTL_MS,
  STICKY_TTL_MS,
  classifyToken,
  judgeHygiene,
  knownLevel,
  rankTradedTokens,
  runHygiene,
  type HygieneResult,
  type HygieneStats,
} from '../src/core/walletHygiene.ts';
import { Budget } from '../src/http.ts';
import { tokenSecurityBatch } from '../src/sources/goplusTokens.ts';
import type { Trade } from '../src/sources/mobula.ts';
import { handleUpdate, ruleOf, ruleSummary } from '../src/telegram/commands.ts';
import { DAY, TOKEN, WALLET, addr, dexTrader, goodTrades, goplusOk } from './helpers/fixtures.ts';
import { World } from './helpers/world.ts';

const NOW = Date.now();
const MIN = 60_000;
const F: Filters = { ...FILTER_DEFAULTS };
let w: World;

beforeEach(() => {
  w = new World(NOW, { MOBULA_API_KEY: undefined }).install(); // DexTrading is the wallet source unless a test turns Mobula on
});
afterEach(() => w.restore());

const LEADER = addr(0xdead01);
const walletRow = (address: string): any => w.db.row<any>(`SELECT * FROM wallets WHERE address = ?`, address);
const ledger = (address: string): any[] => w.db.rows<any>(`SELECT * FROM wallet_tokens WHERE wallet = ? ORDER BY last_seen_at DESC`, address);
const verdicts = (): any[] => w.db.rows<any>(`SELECT * FROM token_hygiene ORDER BY token`);
const signals = (): any[] => w.db.rows<any>(`SELECT * FROM signals ORDER BY id`);
const setFilters = (over: Record<string, number>): void => {
  w.db.exec(`INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES ('filters', '${JSON.stringify(over)}', 0)`);
};

/** A followed wallet. hyg: its state (null = followed since before the check existed). */
function insertWallet(address: string, o: { source?: string; hyg?: string | null; status?: string; score?: number } = {}): void {
  const hyg = o.hyg === undefined || o.hyg === null ? 'NULL' : `'${o.hyg}'`;
  w.db.exec(
    `INSERT INTO wallets (address, status, source, score, win_rate, realized_pnl_usd, closed_tokens, added_at, analyzed_at, next_check_at, hyg_state)
     VALUES ('${address}', '${o.status ?? 'watching'}', '${o.source ?? 'dextrading'}', ${o.score ?? 70}, 0.7, 4000, 20, ${NOW}, ${NOW}, 0, ${hyg})`,
  );
}

/** Puts `count` tokens into the ledger of a wallet, the newest bought `i` minutes ago. Returns the token addresses. */
function addTokens(wallet: string, count: number, from = 0): string[] {
  const tokens = Array.from({ length: count }, (_, i) => addr(0xa000 + from + i));
  tokens.forEach((token, i) => {
    const at = NOW - (i + 1) * MIN;
    w.db.exec(`INSERT INTO wallet_tokens (wallet, token, source, first_seen_at, last_seen_at, buys) VALUES ('${wallet}', '${token}', 'monitor', ${at}, ${at}, 1)`);
  });
  return tokens;
}

/** The 10-minute hygiene job on its own. */
async function hygiene(minutes = 0): Promise<{ result: HygieneResult; notes: string[] }> {
  let result!: HygieneResult;
  const ctx = await runJob(w.env, 'cycle', 0, async (c) => {
    result = await runHygiene(c);
  }, NOW + minutes * MIN);
  assert.ok(ctx);
  return { result, notes: ctx.notes };
}

// ------------------------------------------------------------------ judging one token

const base = { token_symbol: 'OK', is_honeypot: '0', is_open_source: '1', buy_tax: '0.01', sell_tax: '0.01', is_mintable: '0' };

test('classifyToken: a plain contract is clean; flags that let the creator trap money are scam-grade; the others make it risky', () => {
  assert.deepEqual(classifyToken(base, F), { level: 'clean', reasons: [], symbol: 'OK' });
  for (const flag of ['is_honeypot', 'cannot_sell_all', 'honeypot_with_same_creator', 'is_airdrop_scam', 'selfdestruct', 'owner_change_balance', 'is_whitelisted']) {
    assert.equal(classifyToken({ ...base, [flag]: '1' }, F).level, 'scam', flag);
  }
  for (const flag of ['cannot_buy', 'transfer_pausable', 'is_blacklisted', 'is_mintable', 'hidden_owner', 'can_take_back_ownership', 'is_proxy', 'slippage_modifiable', 'personal_slippage_modifiable']) {
    assert.equal(classifyToken({ ...base, [flag]: '1' }, F).level, 'risky', flag);
  }
  const both = classifyToken({ ...base, is_honeypot: '1', is_mintable: '1' }, F);
  assert.equal(both.level, 'scam');
  assert.deepEqual(both.reasons, ['honeypot', 'mintable'], 'a scam-grade token also lists its lesser flags');
});

test('classifyToken: only what the contract can do counts - a dead or illiquid token is not a scam by itself', () => {
  const dead = classifyToken({ ...base, is_in_dex: '0', holder_count: '3', lp_holders: [], creator_percent: '0.9' }, F);
  assert.equal(dead.level, 'clean');
});

test('classifyToken: taxes - 50% or more is a trap, above the limit is risky, and a limit of 0 switches the tax rule off', () => {
  const trap = classifyToken({ ...base, sell_tax: '0.5' }, F);
  assert.equal(trap.level, 'scam');
  assert.deepEqual(trap.reasons, ['sell tax 50%']);
  const taxed = classifyToken({ ...base, buy_tax: '0.15' }, F);
  assert.equal(taxed.level, 'risky');
  assert.deepEqual(taxed.reasons, ['buy tax 15% > 10%']);
  assert.equal(classifyToken({ ...base, buy_tax: '0.15' }, { ...F, MAX_BUY_TAX_PCT: 0 }).level, 'clean');
  assert.equal(classifyToken({ ...base, buy_tax: '' , sell_tax: 'abc' }, F).level, 'clean', 'an unreadable tax is ignored, not counted');
});

test('classifyToken: an unverified contract is risky; no data, or an entry whose key fields are all empty, is unknown - never clean by default', () => {
  assert.deepEqual(classifyToken({ ...base, is_open_source: '0' }, F).reasons, ['contract not verified']);
  assert.equal(classifyToken({ ...base, is_open_source: '0' }, F).level, 'risky');
  assert.equal(classifyToken(null, F).level, 'unknown');
  assert.equal(classifyToken({ token_symbol: 'NEW', is_honeypot: '', is_open_source: '', buy_tax: '', sell_tax: '', is_mintable: '' }, F).level, 'unknown');
  assert.equal(classifyToken({ token_symbol: 'NEW', is_honeypot: '', is_open_source: '', buy_tax: '', sell_tax: '', is_mintable: '' }, F).symbol, 'NEW');
  assert.equal(classifyToken({ ...base, token_symbol: '  ' }, F).symbol, null);
});

// ------------------------------------------------------------------ judging a wallet

const stats = (clean: number, risky = 0, scam = 0, unknown = 0): HygieneStats => ({ clean, risky, scam, unknown });

test('judgeHygiene: pending until enough tokens are judged, then ok / bad by the clean share', () => {
  assert.equal(judgeHygiene(stats(5), F).state, 'pending', '5 judged < 6 needed');
  assert.deepEqual(judgeHygiene(stats(5, 0, 0, 20), F).reasons, ['5 of 6 tokens judged so far'], 'tokens without data do not count');
  assert.equal(judgeHygiene(stats(6), F).state, 'ok');
  assert.equal(judgeHygiene(stats(4, 2), F).state, 'ok', '67% clean is enough (65% needed)');
  const half = judgeHygiene(stats(3, 3), F);
  assert.equal(half.state, 'bad');
  assert.match(half.reasons.join(' '), /only 3 of 6 tokens it bought are clean \(50% < 65%\)/);
});

test('judgeHygiene: the scam share has its own limit (90% safe by default): a high clean share cannot hide scam-grade tokens', () => {
  assert.equal(judgeHygiene(stats(9, 0, 1), F).state, 'ok', '1 scam-grade token in 10 is 90% safe: exactly the limit');
  const hidden = judgeHygiene(stats(5, 0, 1), F);
  assert.equal(hidden.state, 'bad', '83% clean would pass, but 1 scam token in 6 is more than 10%');
  assert.deepEqual(hidden.reasons, ['1 of 6 tokens it bought are scam-grade (83% safe < 90%)']);
  assert.equal(judgeHygiene(stats(5, 0, 1), { ...F, WALLET_TOKEN_MIN_SAFE_PCT: 80 }).state, 'ok', 'the limit can be loosened');
  assert.equal(judgeHygiene(stats(5, 0, 1), { ...F, WALLET_TOKEN_MIN_SAFE_PCT: 0 }).state, 'ok', 'and switched off');
  assert.equal(judgeHygiene(stats(9, 0, 1), { ...F, WALLET_TOKEN_MIN_SAFE_PCT: 100 }).state, 'bad', '100 = not a single scam token');
});

test('judgeHygiene: examples of the worst tokens are added, early condemnation needs 3 scam tokens, 0 switches a rule off', () => {
  const bad = judgeHygiene(stats(2, 2, 4), F, ['RUG (honeypot)', 'TRAP (tax 99%)']);
  assert.equal(bad.state, 'bad');
  assert.match(bad.reasons.at(-1)!, /^e\.g\. RUG \(honeypot\) ; TRAP \(tax 99%\)$/);
  assert.equal(judgeHygiene(stats(0, 0, 3), F).state, 'bad', '3 scam tokens condemn a wallet before 6 are judged');
  assert.equal(judgeHygiene(stats(0, 0, 2), F).state, 'pending', '2 are not enough to condemn early');
  assert.equal(judgeHygiene(stats(0, 0, 0, 5), { ...F, WALLET_TOKEN_MIN_CHECKED: 0 }).state, 'pending', 'a minimum of 0 never turns "nothing judged" into a verdict');
  const off = { ...F, WALLET_TOKEN_MIN_CLEAN_PCT: 0, WALLET_TOKEN_MIN_SAFE_PCT: 0 };
  assert.equal(judgeHygiene(stats(0, 0, 6), off).state, 'ok', 'both rules off: only the number of judged tokens is needed');
  assert.equal(judgeHygiene(stats(0, 0, 3), off).state, 'pending');
});

// ------------------------------------------------------------------ what is known about a token

test('knownLevel: the own security check, the stored verdict, its age and retries', () => {
  const none = { level: null, th_at: null, attempts: null, sec_ok: null, sec_checked_at: null };
  assert.deepEqual(knownLevel(none, NOW), { level: null, due: true });
  assert.deepEqual(knownLevel({ ...none, sec_ok: 1, sec_checked_at: NOW - DAY }, NOW), { level: 'clean', due: false }, 'the bot already passed it');
  assert.deepEqual(knownLevel({ ...none, sec_ok: 0, sec_checked_at: NOW - DAY }, NOW), { level: null, due: true }, 'a rejection says nothing about why: GoPlus is asked');
  assert.deepEqual(knownLevel({ ...none, sec_ok: 1, sec_checked_at: NOW - CLEAN_TTL_MS - 1 }, NOW), { level: null, due: true }, 'an old pass is not trusted');
  assert.deepEqual(knownLevel({ ...none, level: 'clean', th_at: NOW - DAY }, NOW), { level: 'clean', due: false });
  assert.deepEqual(knownLevel({ ...none, level: 'clean', th_at: NOW - CLEAN_TTL_MS - 1 }, NOW), { level: 'clean', due: true }, 'stale: still counts, asked again');
  assert.deepEqual(knownLevel({ ...none, level: 'scam', th_at: NOW - 20 * DAY }, NOW), { level: 'scam', due: false });
  assert.deepEqual(knownLevel({ ...none, level: 'scam', th_at: NOW - STICKY_TTL_MS - 1 }, NOW), { level: 'scam', due: true });
  assert.deepEqual(knownLevel({ ...none, level: 'unknown', th_at: NOW - 10 * MIN, attempts: 1 }, NOW), { level: null, due: false }, 'GoPlus had no data: wait half an hour');
  assert.deepEqual(knownLevel({ ...none, level: 'unknown', th_at: NOW - 31 * MIN, attempts: 1 }, NOW), { level: null, due: true });
  assert.deepEqual(knownLevel({ ...none, level: 'unknown', th_at: NOW - 31 * MIN, attempts: 3 }, NOW), { level: null, due: false }, 'after 3 empty answers: a day');
  assert.deepEqual(knownLevel({ ...none, level: 'unknown', th_at: NOW - 25 * 60 * MIN, attempts: 3 }, NOW), { level: null, due: true });
  assert.deepEqual(knownLevel({ ...none, level: 'weird', th_at: NOW }, NOW), { level: null, due: true });
});

// ------------------------------------------------------------------ the GoPlus batch

test('tokenSecurityBatch: one request for many tokens, answers matched by address in any case, null where GoPlus has no data', async () => {
  const [a, b, c] = [addr(0x101), addr(0x102), addr(0x103)] as [string, string, string];
  w.goplus = (t) => (t === c ? { code: 1, result: {} } : goplusOk(t.toUpperCase().replace('0X', '0x'), { token_symbol: t === a ? 'AAA' : 'BBB' }));
  const answers = await tokenSecurityBatch(new Budget(10), [a, b.toUpperCase().replace('0X', '0x'), c, a, 'not-an-address']);
  assert.equal(w.goplusCalls.length, 1, 'a single request');
  assert.deepEqual(w.goplusCalls[0], [a, b, c], 'lower case, no duplicates, no rubbish');
  assert.equal(answers.size, 3);
  assert.equal(answers.get(a)!.token_symbol, 'AAA');
  assert.equal(answers.get(b)!.token_symbol, 'BBB');
  assert.equal(answers.get(c), null);
});

test('tokenSecurityBatch: an error code or an answer without a result is an error (the tokens wait), a rate limit makes the host rest', async () => {
  w.goplus = () => ({ code: 2004, message: 'param error' });
  await assert.rejects(() => tokenSecurityBatch(new Budget(10), [addr(1)]), /GoPlus token check: code 2004 \(param error\)/);
  w.goplus = () => ({ code: 1, result: [] });
  await assert.rejects(() => tokenSecurityBatch(new Budget(10), [addr(1)]), /no result/);
  w.goplus = () => ({ code: 4029, message: 'too many requests' });
  const budget = new Budget(10);
  await assert.rejects(() => tokenSecurityBatch(budget, [addr(1)]), /code 4029/);
  assert.ok((budget.cooldowns.get('api.gopluslabs.io') ?? 0) > Date.now(), 'the host is left alone for a while');
  assert.deepEqual(await tokenSecurityBatch(new Budget(10), []), new Map(), 'nothing to ask, nothing sent');
});

// ------------------------------------------------------------------ the 10-minute job

test('a wallet in quarantine whose tokens are judged clean is released: one batched request, one message, verdicts stored', async () => {
  insertWallet(LEADER, { hyg: 'pending' });
  addTokens(LEADER, 7);
  const { result, notes } = await hygiene();
  assert.deepEqual(notes, []);
  assert.equal(w.goplusCalls.length, 1);
  assert.equal(w.goplusCalls[0]!.length, 7, 'all 7 tokens in one request');
  assert.deepEqual(result, { wallets: 1, asked: 7, passed: 1, dropped: 0, pending: 0 });
  const row = walletRow(LEADER);
  assert.equal(row.status, 'watching');
  assert.equal(row.hyg_state, 'ok');
  assert.equal(row.hyg_checked, 7);
  assert.equal(row.hyg_clean, 7);
  assert.match(w.telegramText, /از بررسی سلامت توکن‌ها گذشت/);
  assert.match(w.telegramText, /7 سالم · 0 پرریسک · 0 اسکم/);
  assert.match(w.telegramText, /از حالا خریدهایش کپی می‌شود/);
  assert.equal(verdicts().length, 7);

  // the verdicts are remembered: the next run costs no request and sends nothing
  w.goplusCalls.length = 0;
  w.clearTelegram();
  const again = await hygiene(10);
  assert.equal(w.goplusCalls.length, 0);
  assert.equal(w.sent.length, 0);
  assert.equal(again.result.passed, 0);
});

test('not enough judged tokens: the wallet stays in quarantine and nothing is said', async () => {
  insertWallet(LEADER, { hyg: 'pending' });
  addTokens(LEADER, 4);
  const { result } = await hygiene();
  assert.deepEqual(result, { wallets: 1, asked: 4, passed: 0, dropped: 0, pending: 1 });
  const row = walletRow(LEADER);
  assert.equal(row.hyg_state, 'pending');
  assert.equal(row.hyg_checked, 4, 'the progress is kept for /wallet');
  assert.equal(w.sent.length, 0);
});

test('a wallet whose tokens include scam-grade ones is dropped with the reasons and the tokens that made the difference', async () => {
  insertWallet(LEADER, { hyg: 'ok', score: 77 });
  const tokens = addTokens(LEADER, 8);
  const traps = new Set(tokens.slice(0, 2));
  w.goplus = (t) => goplusOk(t, { token_symbol: traps.has(t) ? `RUG${t.slice(-2)}` : 'FINE', ...(traps.has(t) ? { is_honeypot: '1', hidden_owner: '1' } : {}) });
  const { result } = await hygiene();
  assert.equal(result.dropped, 1);
  const row = walletRow(LEADER);
  assert.equal(row.status, 'rejected');
  assert.equal(row.hyg_state, 'bad');
  assert.equal(row.hyg_scam, 2);
  assert.equal(row.hyg_clean, 6);
  const reasons = JSON.parse(row.reasons) as string[];
  assert.match(reasons[0]!, /2 of 8 tokens it bought are scam-grade \(75% safe < 90%\)/);
  assert.match(reasons.at(-1)!, /^e\.g\. RUG\w\w \(honeypot, hidden owner\) ; RUG\w\w \(honeypot, hidden owner\)$/);
  assert.match(w.telegramText, /scam-grade/);
  assert.match(w.telegramText, new RegExp(LEADER));
});

test('a wallet that was followed before the check existed keeps being copied while its history is short, and is judged once it is long enough', async () => {
  insertWallet(LEADER, { hyg: null });
  addTokens(LEADER, 3);
  await hygiene();
  assert.equal(walletRow(LEADER).hyg_state, null, 'too few tokens: it stays as it was');
  assert.equal(walletRow(LEADER).hyg_checked, 3);
  addTokens(LEADER, 4, 100);
  await hygiene(20);
  assert.equal(walletRow(LEADER).hyg_state, 'ok', 'judged ok without a message: it was never in quarantine');
  assert.equal(w.sent.length, 0);
});

test('a wallet that was judged ok stays ok while its older tokens age out of the window', async () => {
  insertWallet(LEADER, { hyg: 'ok' });
  addTokens(LEADER, 3);
  await hygiene();
  assert.equal(walletRow(LEADER).hyg_state, 'ok', 'only 3 tokens are left in the window, but the earlier verdict stands');
});

test('when GoPlus cannot answer nothing changes: the tokens wait, a note is made, and the next run judges them', async () => {
  insertWallet(LEADER, { hyg: 'pending' });
  addTokens(LEADER, 7);
  w.goplusStatus = 500;
  const down = await hygiene();
  assert.match(down.notes.join(' '), /wallet token check: .*gopluslabs/);
  assert.equal(walletRow(LEADER).hyg_state, 'pending');
  assert.equal(verdicts().length, 0, 'nothing was decided from a failed request');
  assert.equal(w.sent.length, 0);

  w.goplusStatus = 200;
  w.db.exec(`DELETE FROM kv WHERE key LIKE 'cool:%'`);
  const up = await hygiene(30);
  assert.deepEqual(up.notes, []);
  assert.equal(walletRow(LEADER).hyg_state, 'ok');
});

test('GoPlus without data for a new token: unknown is not counted, asked again after half an hour, left alone for a day after 3 empty answers', async () => {
  insertWallet(LEADER, { hyg: 'pending' });
  const tokens = addTokens(LEADER, 7);
  const fresh = tokens[0]!; // the newest one: GoPlus has not indexed it yet
  w.goplus = (t) => (t === fresh ? { code: 1, result: {} } : goplusOk(t));
  await hygiene();
  assert.equal(w.goplusCalls[0]!.length, 7);
  assert.equal(walletRow(LEADER).hyg_checked, 6, 'the unknown token is not counted either way');
  assert.equal(walletRow(LEADER).hyg_state, 'ok', '6 judged are enough');
  assert.equal(verdicts().find((v) => v.token === fresh).level, 'unknown');
  assert.equal(verdicts().find((v) => v.token === fresh).attempts, 1);

  await hygiene(10);
  assert.equal(w.goplusCalls.length, 1, 'ten minutes later: not asked again');
  await hygiene(31);
  assert.deepEqual(w.goplusCalls[1], [fresh], 'half an hour later only that token is asked about');
  await hygiene(62);
  await hygiene(93);
  assert.equal(w.goplusCalls.length, 3, 'asked a third time at 62 min, but not at 93 min: 3 empty answers');
  assert.equal(verdicts().find((v) => v.token === fresh).attempts, 3);

  w.goplus = (t) => goplusOk(t, { token_symbol: 'LATE' });
  await hygiene(27 * 60);
  assert.equal(w.goplusCalls.length, 4, 'a day later it is asked again');
  assert.equal(verdicts().find((v) => v.token === fresh).level, 'clean', 'and now GoPlus knows it');
  assert.equal(verdicts().find((v) => v.token === fresh).attempts, 0);
});

test('manual wallets are never judged, whatever their tokens are', async () => {
  insertWallet(LEADER, { source: 'manual', hyg: null });
  addTokens(LEADER, 8);
  w.goplus = (t) => goplusOk(t, { is_honeypot: '1' });
  const { result } = await hygiene();
  assert.equal(result.wallets, 0);
  assert.equal(w.goplusCalls.length, 0);
  assert.equal(walletRow(LEADER).status, 'watching');
});

test('a token the bot has already passed in its own security check is clean without asking GoPlus', async () => {
  insertWallet(LEADER, { hyg: 'pending' });
  const tokens = addTokens(LEADER, 6);
  for (const t of tokens) {
    w.db.exec(`INSERT INTO tokens (address, symbol, source, first_seen_at, last_checked_at, status, sec_ok, sec_checked_at) VALUES ('${t}', 'OWN', 'signal', ${NOW}, ${NOW}, 'signal', 1, ${NOW - 2 * DAY})`);
  }
  const { result } = await hygiene();
  assert.equal(w.goplusCalls.length, 0, 'no request at all');
  assert.equal(result.passed, 1);
  assert.equal(walletRow(LEADER).hyg_clean, 6);
});

test('WALLET_TOKEN_CHECK 0 switches the whole check off: no judging, no quarantine', async () => {
  setFilters({ WALLET_TOKEN_CHECK: 0 });
  insertWallet(LEADER, { hyg: 'pending' });
  addTokens(LEADER, 8);
  const { result } = await hygiene();
  assert.deepEqual(result, { wallets: 0, asked: 0, passed: 0, dropped: 0, pending: 0 });
  assert.equal(w.goplusCalls.length, 0);
});

test('at most two requests of 40 tokens per run: a backlog is worked off over several runs, the newest tokens first', async () => {
  insertWallet(LEADER, { hyg: 'pending' });
  setFilters({ WALLET_TOKEN_MAX_TOKENS: 100 });
  addTokens(LEADER, 100);
  await hygiene();
  assert.deepEqual(w.goplusCalls.map((c) => c.length), [40, 40]);
  await hygiene(10);
  assert.deepEqual(w.goplusCalls.map((c) => c.length), [40, 40, 20], 'the rest on the next run');
});

// ------------------------------------------------------------------ quarantine in the monitor

const start = async (): Promise<void> => {
  w.head = 1000;
  await runMonitor(w.env, NOW);
};

test('the monitor notes every buy of a followed wallet, but copies only wallets that are not in quarantine', async () => {
  const free = addr(0xdead02);
  insertWallet(LEADER, { hyg: 'pending' });
  insertWallet(free, { hyg: 'ok' });
  await start();
  w.head = 1010;
  w.leaderBuys(1, 1004, { wallet: LEADER });
  w.leaderBuys(2, 1005, { wallet: free });
  const ctx = await runMonitor(w.env, NOW + MIN);
  assert.ok(ctx);
  assert.deepEqual(ctx.notes, []);
  assert.deepEqual(signals().map((s) => s.wallet), [free], 'the quarantined wallet produced no signal');
  assert.equal(ledger(LEADER).length, 1, 'but its token is in its history');
  assert.equal(ledger(LEADER)[0].token, TOKEN);
  assert.equal(ledger(free).length, 1);
});

test('REQUIRE_PROOF 0: a wallet that is still pending is copied; manual wallets are never held back; neither is a wallet from before the check', async () => {
  const manual = addr(0xdead03);
  const legacy = addr(0xdead04);
  insertWallet(LEADER, { hyg: 'pending' });
  insertWallet(manual, { source: 'manual', hyg: 'pending' });
  insertWallet(legacy, { hyg: null });
  setFilters({ WALLET_TOKEN_REQUIRE_PROOF: 0 });
  await start();
  w.head = 1010;
  w.leaderBuys(1, 1004, { wallet: LEADER });
  await runMonitor(w.env, NOW + MIN);
  assert.equal(signals().length, 1, 'copied at once, as before');

  setFilters({});
  w.db.exec(`DELETE FROM signals; DELETE FROM positions`);
  w.head = 1020;
  w.leaderBuys(2, 1014, { wallet: manual, token: addr(0x2222) });
  w.leaderBuys(3, 1015, { wallet: legacy, token: addr(0x3333) });
  w.leaderBuys(4, 1016, { wallet: LEADER, token: addr(0x4444) });
  await runMonitor(w.env, NOW + 2 * MIN);
  assert.deepEqual(signals().map((s) => s.wallet).sort(), [manual, legacy].sort(), 'only the pending wallet is held back');
});

test('WALLET_TOKEN_CHECK 0: nothing is written to the ledger and nobody is held back', async () => {
  insertWallet(LEADER, { hyg: 'pending' });
  setFilters({ WALLET_TOKEN_CHECK: 0 });
  await start();
  w.head = 1010;
  w.leaderBuys(1, 1004, { wallet: LEADER });
  await runMonitor(w.env, NOW + MIN);
  assert.equal(signals().length, 1);
  assert.equal(ledger(LEADER).length, 0);
});

// ------------------------------------------------------------------ DexTrading: admission, quarantine, release

test('end to end: a DexTrading wallet is added in quarantine, its buys are noted but not copied, and once its tokens are judged it is copied', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  w.head = 1000;
  await runCycle(w.env, NOW);
  let row = walletRow(WALLET);
  assert.equal(row.status, 'watching');
  assert.equal(row.hyg_state, 'pending');
  assert.match(w.telegramText, /قرنطینه/);
  assert.match(w.telegramText, /تا آن موقع پولی خرج نمی‌شود/);
  w.clearTelegram();

  // it buys a token: noted, not copied
  await runMonitor(w.env, NOW + MIN);
  w.head = 1010;
  w.leaderBuys(1, 1004);
  await runMonitor(w.env, NOW + 2 * MIN);
  assert.equal(signals().length, 0);
  assert.equal(ledger(WALLET).length, 1);

  // enough more tokens (days of buys, here written directly) and the next cycle judges them and releases the wallet
  addTokens(WALLET, 6, 500);
  await runCycle(w.env, NOW + 3 * MIN);
  row = walletRow(WALLET);
  assert.equal(row.hyg_state, 'ok');
  assert.match(w.telegramText, /از بررسی سلامت توکن‌ها گذشت/);

  // its next buy is copied
  w.head = 1020;
  w.leaderBuys(2, 1014);
  await runMonitor(w.env, NOW + 4 * MIN);
  assert.equal(signals().length, 1);
  assert.equal(signals()[0].wallet, WALLET);
});

test('a wallet that was dropped for its tokens is not taken back while those tokens are on its record, and starts over when they have aged out', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(walletRow(WALLET).hyg_state, 'pending');
  const tokens = addTokens(WALLET, 8);
  w.goplus = (t) => goplusOk(t, tokens.slice(0, 3).includes(t) ? { is_honeypot: '1' } : {});
  await runCycle(w.env, NOW + 2 * MIN);
  assert.equal(walletRow(WALLET).status, 'rejected');
  assert.equal(walletRow(WALLET).hyg_state, 'bad');

  // DexTrading shows it again two days and eight days later: it stays out, with no "new wallet" and no "dropped" message either time
  w.clearTelegram();
  await runCycle(w.env, NOW + 2 * DAY);
  await runCycle(w.env, NOW + 8 * DAY);
  assert.equal(walletRow(WALLET).status, 'rejected');
  assert.equal(walletRow(WALLET).hyg_state, 'bad');
  assert.match(walletRow(WALLET).reasons, /3 of 8 tokens it bought are scam-grade/);
  assert.doesNotMatch(w.telegramText, /کیف پول جدید|از واچ‌لیست خارج شد/, 'it is refused quietly: no "new wallet" and no "dropped" message (only the bot\'s usual heartbeat is sent)');

  // a month on, the tokens are outside the look-back: the wallet starts over in quarantine
  await runCycle(w.env, NOW + 31 * DAY);
  assert.equal(walletRow(WALLET).status, 'watching');
  assert.equal(walletRow(WALLET).hyg_state, 'pending');
  assert.match(w.telegramText, /قرنطینه/);
});

test('a wallet that comes back with a good record needs no quarantine', async () => {
  w.db.exec(`INSERT INTO wallets (address, status, source, score, added_at, analyzed_at, next_check_at, reasons) VALUES ('${WALLET}', 'rejected', 'dextrading', 50, ${NOW - 5 * DAY}, ${NOW - 3 * DAY}, 0, '["win rate 40% < 58%"]')`);
  const tokens = addTokens(WALLET, 8);
  for (const t of tokens) w.db.exec(`INSERT INTO token_hygiene (token, symbol, level, reasons, checked_at) VALUES ('${t}', 'FINE', 'clean', '[]', ${NOW - DAY})`);
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  const row = walletRow(WALLET);
  assert.equal(row.status, 'watching');
  assert.equal(row.hyg_state, 'ok');
  assert.equal(row.hyg_clean, 8);
  assert.match(w.telegramText, /سلامت توکن‌ها: ✅ از 8 توکنی که خریده 8 سالم/);
  assert.doesNotMatch(w.telegramText, /قرنطینه/);
});

test('WALLET_TOKEN_CHECK 0: a DexTrading wallet is added as before, without quarantine and without the hygiene line', async () => {
  setFilters({ WALLET_TOKEN_CHECK: 0 });
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(walletRow(WALLET).status, 'watching');
  assert.equal(walletRow(WALLET).hyg_state, null);
  assert.doesNotMatch(w.telegramText, /سلامت توکن‌ها/);
});

// ------------------------------------------------------------------ Mobula: the history is judged before the wallet is added

test('Mobula: the tokens a wallet made its money on are judged before it is added - scam tokens turn it away, with the reasons', async () => {
  w.restore();
  w = new World(NOW).install();
  const bad = new Set([addr(0x7000 + 8), addr(0x7000 + 9), addr(0x7000 + 11), addr(0x7000 + 12)]);
  w.goplus = (t) => (t === TOKEN ? goplusOk(t) : goplusOk(t, bad.has(t) ? { is_honeypot: '1', token_symbol: 'SCAM' } : { token_symbol: 'GOOD' }));
  await runCycle(w.env, NOW);
  const row = walletRow(WALLET);
  assert.equal(row.status, 'rejected');
  assert.equal(row.hyg_state, 'bad');
  assert.match(row.reasons, /4 of 14 tokens it bought are scam-grade/);
  assert.match(row.reasons, /e\.g\. SCAM \(honeypot\)/);
  assert.doesNotMatch(w.telegramText, /کیف پول جدید/);
  assert.equal(ledger(WALLET).length, 14, 'the history stays in the ledger');
});

test('Mobula: GoPlus down at that moment - the wallet is added in quarantine and the 10-minute job finishes the work from the ledger', async () => {
  w.restore();
  w = new World(NOW).install();
  w.goplusStatus = 500;
  // the stage-1 security check of the pumped token needs GoPlus too: give it a pass through the cache
  w.db.exec(`INSERT INTO tokens (address, symbol, source, first_seen_at, last_checked_at, status, sec_ok, sec_checked_at) VALUES ('${TOKEN}', 'MEME', 'discovery', ${NOW}, ${NOW}, 'passed', 1, ${NOW})`);
  await runCycle(w.env, NOW);
  const row = walletRow(WALLET);
  assert.equal(row?.status, 'watching');
  assert.equal(row.hyg_state, 'pending');
  assert.match(w.telegramText, /قرنطینه/);
  assert.equal(ledger(WALLET).length, 14);

  w.goplusStatus = 200;
  w.db.exec(`DELETE FROM kv WHERE key LIKE 'cool:%'`);
  w.clearTelegram();
  await runCycle(w.env, NOW + 10 * MIN);
  assert.equal(walletRow(WALLET).hyg_state, 'ok');
  assert.match(w.telegramText, /از بررسی سلامت توکن‌ها گذشت/);
});

test('rankTradedTokens: the tokens it profited on come first, then the most recent; tokens older than the look-back are left out', () => {
  const t = (token: string, type: 'buy' | 'sell', time: number, usd: number): Trade => ({
    type, operation: 'regular', token, symbol: token.slice(-3), amountUsd: usd, amountTokens: 1000, priceUsd: usd / 1000, time, tx: '0x', labels: [],
  });
  const [win, lose, open, old] = [addr(0x1), addr(0x2), addr(0x3), addr(0x4)] as [string, string, string, string];
  const trades = [
    t(win, 'buy', NOW - 5 * DAY, 100), t(win, 'sell', NOW - 4 * DAY, 400),
    t(lose, 'buy', NOW - 3 * DAY, 100), t(lose, 'sell', NOW - 2 * DAY, 20),
    t(open, 'buy', NOW - 1 * DAY, 100),
    t(old, 'buy', NOW - 60 * DAY, 100), t(old, 'sell', NOW - 59 * DAY, 900),
  ];
  const ranked = rankTradedTokens(trades, NOW, F);
  assert.deepEqual(ranked.map((r) => r.token), [win, open, lose], 'profit first, then break-even / unsold, then losses; the 60-day-old token is out');
  assert.equal(Math.round(ranked[0]!.realizedUsd), 300);
  assert.equal(Math.round(ranked[2]!.realizedUsd), -80);
  assert.equal(rankTradedTokens(trades, NOW, { ...F, WALLET_TOKEN_MAX_TOKENS: 2 }).length, 2);
  assert.equal(rankTradedTokens(goodTrades(NOW) as unknown as Trade[], NOW, F).length, 0, 'raw API rows are not trades: nothing is read from them');
});

// ------------------------------------------------------------------ Telegram

const say = async (text: string): Promise<string> => {
  w.clearTelegram();
  await handleUpdate(w.env, { message: { chat: { id: 42 }, text } }, NOW);
  return w.telegramText;
};

test('/wallet shows the hygiene result with the latest tokens; /wallets and /status mark wallets in quarantine', async () => {
  insertWallet(LEADER, { hyg: 'pending' });
  const tokens = addTokens(LEADER, 3);
  w.db.exec(`INSERT INTO token_hygiene (token, symbol, level, reasons, checked_at) VALUES ('${tokens[0]}', 'GOOD', 'clean', '[]', ${NOW}), ('${tokens[1]}', 'BAD', 'scam', '["honeypot"]', ${NOW}), ('${tokens[2]}', 'MID', 'risky', '["mintable"]', ${NOW})`);
  w.db.exec(`UPDATE wallets SET hyg_checked = 3, hyg_clean = 1, hyg_risky = 1, hyg_scam = 1 WHERE address = '${LEADER}'`);
  const detail = await say(`/wallet ${LEADER}`);
  assert.match(detail, /قرنطینه — 1 سالم · 1 پرریسک · 1 اسکم از 3 توکن بررسی‌شده؛ 6 توکن لازم است و تا آن موقع کپی نمی‌شود/);
  assert.match(detail, /🟢 .*GOOD/);
  assert.match(detail, /🔴 .*BAD/);
  assert.match(detail, /🟡 .*MID/);
  assert.match(await say('/wallets'), /🧪 — امتیاز/);
  assert.match(await say('/wallets'), /🧪 = قرنطینه/);
  assert.match(await say('/status'), /قرنطینه‌ی سلامت توکن: 1 کیف پول \(رصد می‌شوند ولی تا بررسی توکن‌هایشان کپی نمی‌شوند\)/);
});

test('/wallet for a manual wallet says it is not judged; for a wallet from before the check it says so', async () => {
  const manual = addr(0xdead05);
  insertWallet(manual, { source: 'manual' });
  assert.match(await say(`/wallet ${manual}`), /خودتان اضافه کرده‌اید/);
  insertWallet(LEADER, { hyg: null });
  assert.match(await say(`/wallet ${LEADER}`), /قبل از این فیلتر انتخاب شده و کپی می‌شود/);
});

test('the new settings are in /filters, can be changed with /set, and are validated like the others', async () => {
  const filters = await say('/filters');
  assert.match(filters, /سلامت توکن‌های کیف پول \(ضد اسکم\)/);
  for (const key of ['WALLET_TOKEN_CHECK', 'WALLET_TOKEN_REQUIRE_PROOF', 'WALLET_TOKEN_MIN_CHECKED', 'WALLET_TOKEN_MIN_CLEAN_PCT', 'WALLET_TOKEN_MIN_SAFE_PCT', 'WALLET_TOKEN_MAX_TOKENS', 'WALLET_TOKEN_LOOKBACK_DAYS', 'DT_BOTH_PERIODS']) {
    assert.ok(filters.includes(key), key);
  }
  assert.match(await say('/set WALLET_TOKEN_MIN_CLEAN_PCT 80'), /80/);
  assert.equal(JSON.parse(w.db.row<any>(`SELECT value FROM kv WHERE key = 'filters'`)!.value).WALLET_TOKEN_MIN_CLEAN_PCT, 80);
  assert.match(await say('/set WALLET_TOKEN_MIN_CLEAN_PCT abc'), /عدد|number|معتبر/i);
});

test('ruleOf and ruleSummary: the same rule with different numbers is counted once, and only a rule that may be softened names its setting', () => {
  assert.equal(ruleOf('win rate 52% < 58%'), 'win rate # < #');
  assert.equal(ruleOf('profit taken $2.5k < $3000'), 'profit taken # < #');
  assert.equal(ruleOf('median hold 4.2 min  (too fast to copy)'), 'median hold # min (too fast to copy)');
  const rows = [
    { reasons: JSON.stringify(['win rate 52% < 58%', 'red flag: launches its own coins']) },
    { reasons: JSON.stringify(['win rate 49% < 58%']) },
    { reasons: 'not json' },
    { reasons: JSON.stringify(['only 3 of 10 tokens it bought are clean (30% < 65%)']) },
  ] as any[];
  const text = ruleSummary(rows);
  assert.match(text, /از 4 کیف پول اخیر/);
  assert.match(text, /• 2 کیف پول: win rate # &lt; # ← <code>MIN_WIN_RATE_PCT<\/code>/);
  assert.match(text, /• 1 کیف پول: red flag: launches its own coins\n/, 'a rule that guards against scams has no setting next to it');
  assert.match(text, /only # of # tokens it bought are clean \(# &lt; #\) ← <code>WALLET_TOKEN_MIN_CLEAN_PCT<\/code>/);
  assert.doesNotMatch(ruleSummary([{ reasons: JSON.stringify(['2 of 8 tokens it bought are scam-grade (75% safe < 90%)', 'e.g. RUG (honeypot)']) }] as any[]), /e\.g\./, 'the example line is not a rule');
  assert.equal(ruleSummary([]), '');
});

test('/selftest probes the batched GoPlus check, and says when the wallet token check is off', async () => {
  const text = await say('/selftest');
  assert.match(text, /GoPlus — بررسی دسته‌ای توکن‌ها/);
  assert.match(text, /2 از 2 توکن در یک درخواست قضاوت شد/);
  setFilters({ WALLET_TOKEN_CHECK: 0 });
  assert.match(await say('/selftest'), /فیلتر سلامت توکن‌های کیف پول خاموش است/);
});
