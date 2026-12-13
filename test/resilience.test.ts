import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { signerFactory } from '../src/chain/signer.ts';
import { FILTER_DEFAULTS } from '../src/config.ts';
import { runCycle } from '../src/core/jobs.ts';
import { Budget, HttpError, RateLimited, fetchJson, isOutageStatus } from '../src/http.ts';
import { paprikaMarket } from '../src/sources/dexpaprika.ts';
import { checkSecurity } from '../src/sources/security.ts';
import { handleUpdate } from '../src/telegram/commands.ts';
import { CAKE } from '../src/chain/constants.ts';
import { TOKEN, WALLET, dexTrader, goplusOk, honeypotOk, paprikaToken } from './helpers/fixtures.ts';
import { MockNet, status } from './helpers/net.ts';
import { World } from './helpers/world.ts';

const NOW = 1_800_000_000_000;
const budgetAt = (limit = 30): Budget => {
  const b = new Budget(limit);
  b.clock = () => NOW;
  return b;
};

let net: MockNet;
beforeEach(() => {
  net = new MockNet();
  net.install();
});
afterEach(() => net.restore());

test('only gateway-style statuses count as an outage', () => {
  for (const code of [502, 503, 504, 520, 522, 524]) assert.equal(isOutageStatus(code), true, String(code));
  for (const code of [200, 400, 402, 404, 429, 500, 501]) assert.equal(isOutageStatus(code), false, String(code));
});

test('a 502 pauses the host like a rate limit does: later calls cost nothing, and the pause doubles while the host stays down', async () => {
  net.on('down.test', status(502));
  const budget = budgetAt();
  const stored: [number, number, string][] = [];
  budget.onCooldown = (_h, until, ms, kind) => stored.push([until, ms, kind]);

  await assert.rejects(
    () => fetchJson(budget, 'https://down.test/a', { cooldown: true }),
    (e: Error) => e instanceof RateLimited && e instanceof HttpError && e.status === 502 && e.kind === 'outage' && !e.skipped && /server down, resting 2 min/.test(e.message),
  );
  assert.equal(budget.used, 2, 'one retry, then the host is declared down');
  assert.equal(budget.cooldowns.get('down.test'), NOW + 120_000);
  assert.equal(budget.kindOf('down.test'), 'outage');

  await assert.rejects(
    () => fetchJson(budget, 'https://down.test/b', { cooldown: true }),
    (e: Error) => e instanceof RateLimited && e.skipped && e.kind === 'outage' && /is down, resting 2 more min/.test(e.message),
  );
  assert.equal(budget.used, 2, 'the skipped call sends nothing and costs nothing');

  budget.clock = () => NOW + 3 * 60_000; // the first pause is over, the host is still down
  await assert.rejects(() => fetchJson(budget, 'https://down.test/c', { cooldown: true }), RateLimited);
  budget.clock = () => NOW + 10 * 60_000;
  await assert.rejects(() => fetchJson(budget, 'https://down.test/d', { cooldown: true }), RateLimited);
  assert.deepEqual(stored.map((s) => s[1]), [120_000, 240_000, 480_000]);
  assert.ok(stored.every((s) => s[2] === 'outage'));

  // each new failure comes right after the previous pause ended, so the streak goes on: never longer than 20 minutes
  for (let i = 0; i < 6; i++) {
    const end = budget.cooldowns.get('down.test')!;
    budget.clock = () => end + 1_000;
    await assert.rejects(() => fetchJson(budget, 'https://down.test/e', { cooldown: true }), RateLimited);
  }
  assert.deepEqual(stored.slice(3).map((s) => s[1]), [960_000, 1_200_000, 1_200_000, 1_200_000, 1_200_000, 1_200_000]);

  // one good answer ends the pause and its streak
  net.on('down.test', { ok: true });
  budget.clock = () => budget.cooldowns.get('down.test')! + 1_000;
  assert.deepEqual(await fetchJson(budget, 'https://down.test/f', { cooldown: true }), { ok: true });
  assert.equal(budget.cooldowns.size, 0);
  assert.equal(budget.pauseKinds.size, 0);
});

test('a host that does not answer at all (timeout, connection reset) is paused as down too', async () => {
  net.on('dead.test', () => {
    throw new Error('connection reset');
  });
  const budget = budgetAt();
  await assert.rejects(
    () => fetchJson(budget, 'https://dead.test/', { cooldown: true }),
    (e: Error) => e instanceof RateLimited && e.kind === 'outage' && /no answer from dead\.test/.test(e.message),
  );
  assert.equal(net.count('dead.test'), 2);
  await assert.rejects(() => fetchJson(budget, 'https://dead.test/', { cooldown: true }), (e: Error) => e instanceof RateLimited && e.skipped);
  assert.equal(net.count('dead.test'), 2);
});

test('an answer with an unreadable body is a problem of that answer: it does not pause the whole host', async () => {
  net.on('junk.test', () => new Response('<html>oops</html>', { status: 200 }));
  const budget = budgetAt();
  await assert.rejects(() => fetchJson(budget, 'https://junk.test/', { cooldown: true }), (e: Error) => !(e instanceof RateLimited));
  assert.equal(budget.cooldowns.size, 0);
});

test('a 500 or a 404 is an answer about one request: the host is not paused; hosts without cooldown (RPC) are never paused', async () => {
  net.on('odd.test', status(500));
  net.on('gone.test', status(404));
  net.on('rpc.test', status(502));
  const budget = budgetAt();
  await assert.rejects(() => fetchJson(budget, 'https://odd.test/', { cooldown: true }), (e: Error) => !(e instanceof RateLimited) && (e as HttpError).status === 500);
  await assert.rejects(() => fetchJson(budget, 'https://gone.test/', { cooldown: true }), (e: Error) => !(e instanceof RateLimited) && (e as HttpError).status === 404);
  await assert.rejects(() => fetchJson(budget, 'https://rpc.test/', { retries: 0 }), (e: Error) => !(e instanceof RateLimited) && (e as HttpError).status === 502);
  assert.equal(budget.cooldowns.size, 0);
});

test('HTTP 402 (the free allowance is used up) pauses the host for hours and is never retried', async () => {
  net.on('paid.test', status(402));
  const budget = budgetAt();
  await assert.rejects(
    () => fetchJson(budget, 'https://paid.test/', { cooldown: true }),
    (e: Error) => e instanceof RateLimited && e.status === 402 && e.kind === 'quota' && /free quota used up, resting 6 h/.test(e.message),
  );
  assert.equal(budget.used, 1);
  assert.equal(budget.cooldowns.get('paid.test'), NOW + 6 * 3_600_000);
  await assert.rejects(() => fetchJson(budget, 'https://paid.test/', { cooldown: true }), (e: Error) => e instanceof RateLimited && e.skipped && /free quota is used up/.test(e.message));
  assert.equal(net.count('paid.test'), 1);
});

test('observe sees every successful response (the self test reads the plan header from it)', async () => {
  net.on('plan.test', () => new Response('{"a":1}', { status: 200, headers: { 'x-api-plan': 'free' } }));
  let plan = '';
  await fetchJson(budgetAt(), 'https://plan.test/', { observe: (r) => (plan = r.headers.get('x-api-plan') ?? '') });
  assert.equal(plan, 'free');
});

// ------------------------------------------------------------------ DexPaprika

const paprikaUrl = `https://api.dexpaprika.com/networks/bsc/tokens/${TOKEN}`;

test('DexPaprika: the free key is sent as the whole Authorization value (no Bearer); without a key nothing is sent', async () => {
  net.on('api.dexpaprika.com/networks/bsc/tokens/', paprikaToken());
  await paprikaMarket(budgetAt(), TOKEN, false);
  await paprikaMarket(budgetAt(), TOKEN, false, { key: 'api_abc123' });
  const [plain, keyed] = net.callsTo(paprikaUrl);
  assert.equal((plain!.headers as any).authorization, undefined);
  assert.equal((keyed!.headers as any).authorization, 'api_abc123');
});

test('DexPaprika: the self test (strict) shows the real failure, normal use treats it as "no data"', async () => {
  net.on('api.dexpaprika.com/networks/bsc/tokens/', status(500));
  assert.equal(await paprikaMarket(budgetAt(), TOKEN, false), null, 'the market fallback never throws on a broken token');
  await assert.rejects(() => paprikaMarket(budgetAt(), TOKEN, false, { strict: true }), (e: Error) => (e as HttpError).status === 500);

  net.on('api.dexpaprika.com/networks/bsc/tokens/', status(404));
  assert.equal(await paprikaMarket(budgetAt(), TOKEN, false, { strict: true }), null, 'a real 404 is simply an unknown token');

  net.on('api.dexpaprika.com/networks/bsc/tokens/', { id: TOKEN, summary: {} });
  await assert.rejects(() => paprikaMarket(budgetAt(), TOKEN, false, { strict: true }), /summary\.price_usd/);

  // the used-up free allowance is reported as such (it used to look like "token not found")
  net.on('api.dexpaprika.com/networks/bsc/tokens/', status(402));
  await assert.rejects(() => paprikaMarket(budgetAt(), TOKEN, false, { strict: true }), (e: Error) => e instanceof RateLimited && e.kind === 'quota');
});

// ------------------------------------------------------------------ security sources

test('while GoPlus rests, honeypot.is is not asked either (its answer could not be used) - unless the self test probes', async () => {
  net.on('api.honeypot.is', honeypotOk());
  net.on('api.gopluslabs.io', goplusOk(TOKEN));
  const budget = budgetAt();
  budget.cool('api.gopluslabs.io', NOW + 120_000, 120_000);

  const rested = await checkSecurity(budget, TOKEN, FILTER_DEFAULTS, new Set());
  assert.equal(rested.status, 'unavailable');
  assert.match(rested.verdict.reasons.join(' '), /GoPlus \(resting\)/);
  assert.equal(net.calls.length, 0, 'nothing was sent');
  assert.equal(budget.used, 0);

  // one source is enough when the user chose so: honeypot.is is asked and decides
  const lenient = await checkSecurity(budget, TOKEN, { ...FILTER_DEFAULTS, SECURITY_MIN_SOURCES: 1 }, new Set());
  assert.equal(lenient.status, 'ok');
  assert.equal(net.count('api.honeypot.is'), 1);
  assert.equal(net.count('api.gopluslabs.io'), 0);

  budget.respectCooldowns = false; // /selftest
  const probed = await checkSecurity(budget, TOKEN, FILTER_DEFAULTS, new Set());
  assert.equal(net.count('api.gopluslabs.io'), 1);
  assert.notEqual(probed.status, 'unavailable', probed.verdict.reasons.join('; '));
});

// ------------------------------------------------------------------ inside the bot

test('DexTrading answers 502: the cycle asks once, notes it, remembers the pause (kind outage) and asks nothing more while it lasts', async () => {
  net.restore();
  const w = new World(NOW, { MOBULA_API_KEY: undefined }).install();
  try {
    w.dexTradingStatus = 502;
    w.dexTraders = [dexTrader(WALLET)];
    const first = await runCycle(w.env, NOW);
    assert.ok(first);
    const asked = w.net.count('dextrading.com');
    assert.ok(asked >= 2 && asked <= 4, `asked ${asked} times (ranking + smart-money coins, one retry each)`);
    assert.match(first.notes.join(' '), /DexTrading coins: HTTP 502 from dextrading\.com \(server down.*DexTrading ranking \(dayTrader\): dextrading\.com is down, resting 2 more min/);
    assert.match(w.db.row<any>(`SELECT value FROM kv WHERE key = 'cool:dextrading.com'`)!.value, new RegExp(`^${NOW + 120_000}:120000:outage$`));
    assert.equal(w.db.row<any>(`SELECT value FROM kv WHERE key = 'dt:rank:at'`), undefined, 'the ranking is asked again as soon as the pause is over');

    await runCycle(w.env, NOW + 60_000);
    assert.equal(w.net.count('dextrading.com'), asked, 'still paused: nothing sent');

    w.dexTradingStatus = 200; // the server is back
    await runCycle(w.env, NOW + 3 * 60_000);
    assert.equal(w.db.row<any>(`SELECT status FROM wallets WHERE address = ?`, WALLET)?.status, 'watching');
    assert.equal(w.db.row<any>(`SELECT value FROM kv WHERE key = 'cool:dextrading.com'`), undefined, 'one good answer clears the pause');
  } finally {
    w.restore();
  }
});

test('/selftest explains a 502, a 402 and a 429 in words and shows the DexPaprika error instead of "token not found"', async () => {
  net.restore();
  const w = new World(NOW, { MOBULA_API_KEY: undefined }).install();
  const original = signerFactory.create;
  try {
    w.dexTradingStatus = 502;
    w.net.on('api.dexpaprika.com', status(402));
    w.net.on('api.dexscreener.com', new Response('{}', { status: 429 }));
    w.pairs.set(CAKE, { token: CAKE, priceUsd: 2.5 });
    w.clearTelegram();
    await handleUpdate(w.env, { message: { chat: { id: 42 }, text: '/selftest' } }, NOW);
    const text = w.telegramText;
    assert.match(text, /❌ DexTrading — تریدرهای برتر BSC: HTTP 502 from dextrading\.com/);
    assert.match(text, /❌ DexPaprika[^\n]*HTTP 402[^\n]*quota/);
    assert.doesNotMatch(text, /توکن آزمایشی پیدا نشد/);
    assert.match(text, /۵۰۲\/۵۰۳\/۵۰۴ یعنی خودِ سرور/);
    assert.match(text, /DEXPAPRIKA_API_KEY/);
    assert.match(text, /۴۲۹ یعنی سرویس/);
  } finally {
    w.restore();
    signerFactory.create = original;
  }
});

test('GoPlus code 4029 is remembered as a 2-minute rate limit', async () => {
  net.on('api.gopluslabs.io', { code: 4029, message: 'too many requests' });
  net.on('api.honeypot.is', honeypotOk());
  const budget = budgetAt();
  budget.respectCooldowns = false;

  const result = await checkSecurity(budget, TOKEN, FILTER_DEFAULTS, new Set());
  assert.equal(result.status, 'unavailable');
  assert.equal(budget.coolingUntil('api.gopluslabs.io'), NOW + 120_000);
  assert.equal(budget.kindOf('api.gopluslabs.io'), 'rate_limit');
});
