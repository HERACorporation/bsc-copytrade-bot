import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { FILTER_DEFAULTS } from '../src/config.ts';
import { judgeCard } from '../src/core/dexScore.ts';
import { screenKey } from '../src/core/dtWallets.ts';
import { runCycle } from '../src/core/jobs.ts';
import { Budget } from '../src/http.ts';
import { copyTraders, parseTrader } from '../src/sources/dextrading.ts';
import { addressFlags, screenAddress } from '../src/sources/goplusAddress.ts';
import { handleUpdate } from '../src/telegram/commands.ts';
import { DAY, WALLET, addr, dexTrader, goplusAddress, goplusOk } from './helpers/fixtures.ts';
import { World } from './helpers/world.ts';

const NOW = Date.now();
let w: World;
beforeEach(() => {
  w = new World(NOW, { MOBULA_API_KEY: undefined }).install(); // DexTrading is the only wallet source here
});
afterEach(() => w.restore());

const wallets = () => w.db.rows<any>(`SELECT * FROM wallets ORDER BY address`);
const marker = (address: string): string | undefined => w.db.row<any>(`SELECT value FROM kv WHERE key = '${screenKey(address)}'`)?.value;
const say = async (text: string): Promise<string> => {
  w.clearTelegram();
  await handleUpdate(w.env, { message: { chat: { id: 42 }, text } }, NOW);
  return w.telegramText;
};

// ------------------------------------------------------------------ what GoPlus says about an address

test('addressFlags: "1" fields and a malicious-contract count are accusations; contract_address and data_source are information', () => {
  assert.deepEqual(addressFlags(goplusAddress().result), []);
  assert.deepEqual(addressFlags(goplusAddress({ honeypot_related_address: '1' }).result), ['linked to honeypot / scam tokens']);
  assert.deepEqual(addressFlags(goplusAddress({ number_of_malicious_contracts_created: '3', phishing_activities: 1 }).result), ['deployed 3 malicious contracts', 'phishing']);
  assert.deepEqual(addressFlags(goplusAddress({ number_of_malicious_contracts_created: 1 }).result), ['deployed 1 malicious contract']);
  assert.deepEqual(addressFlags(goplusAddress({ contract_address: '1', data_source: 'GoPlus' }).result), []);
  for (const unusable of [null, undefined, {}, [], 'clean']) assert.equal(addressFlags(unusable), null, 'an answer without fields says nothing and is never "clean"');
});

test('screenAddress asks about the lower-case address on BNB Chain; an answer without data is an error, not "clean"', async () => {
  const upper = '0x' + WALLET.slice(2).toUpperCase();
  assert.deepEqual(await screenAddress(new Budget(5), upper), []);
  assert.match(w.net.callsTo('address_security')[0]!.url, new RegExp(`/address_security/${WALLET}\\?chain_id=56$`));

  w.addressFlags.set(WALLET, { honeypot_related_address: '1' });
  assert.deepEqual(await screenAddress(new Budget(5), WALLET), ['linked to honeypot / scam tokens']);

  w.net.on('gopluslabs.io/api/v1/address_security', () => ({ code: 1, message: 'OK', result: {} }));
  await assert.rejects(screenAddress(new Budget(5), WALLET), /no data/);
});

test('GoPlus code 4029 (too many requests, sent inside a normal answer) is an error and rests the host', async () => {
  w.addressCode = 4029;
  const budget = new Budget(5);
  await assert.rejects(screenAddress(budget, WALLET), /code 4029/);
  assert.ok(budget.coolingUntil('api.gopluslabs.io') > 0);
});

// ------------------------------------------------------------------ inside the cycle

test('a wallet that passes every other rule is screened by GoPlus before it is watched, and the clean answer is remembered', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(wallets()[0].status, 'watching');
  assert.deepEqual(w.addressChecks, [WALLET]);
  assert.equal(marker(WALLET), String(NOW));
  assert.match(w.telegramText, /غربال GoPlus: سابقه‌ی اسکم، فیشینگ یا هانی‌پات برای این آدرس ثبت نشده/);
});

test('an address with a scam record is rejected with the reason and never announced as added', async () => {
  w.addressFlags.set(WALLET, { honeypot_related_address: '1', number_of_malicious_contracts_created: '4' });
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(wallets()[0].status, 'rejected');
  assert.match(wallets()[0].reasons, /GoPlus: address deployed 4 malicious contracts/);
  assert.match(wallets()[0].reasons, /linked to honeypot/);
  assert.doesNotMatch(w.telegramText, /به واچ‌لیست اضافه شد/);
  assert.equal(marker(WALLET), undefined);
});

test('a card that fails its own rules never reaches GoPlus (the screen is the last gate)', async () => {
  w.dexTraders = [dexTrader(WALLET, { verdict: 'avoid' })];
  await runCycle(w.env, NOW);
  assert.equal(wallets()[0].status, 'rejected');
  assert.deepEqual(w.addressChecks, []);
});

test('when GoPlus cannot answer the good wallets are still added (not screened yet), the failure is noted once, and the next cycle screens them', async () => {
  const second = addr(0x202);
  w.addressCode = 4029;
  w.dexTraders = [dexTrader(WALLET), dexTrader(second)];
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx);
  assert.deepEqual(wallets().map((r) => r.status), ['watching', 'watching']);
  assert.equal(w.addressChecks.length, 1, 'after the first failure the other wallet does not ask again');
  assert.match(w.telegramText, /هنوز جواب نداد/);
  assert.equal(ctx.notes.filter((n) => /GoPlus address check/.test(n)).length, 1);
  assert.equal(marker(WALLET), undefined);

  w.addressCode = 1;
  await runCycle(w.env, NOW + 10 * 60_000);
  assert.equal(w.addressChecks.length, 1, 'GoPlus is left alone for a quarter of an hour after a failure');
  await runCycle(w.env, NOW + 16 * 60_000);
  assert.equal(w.addressChecks.length, 3, 'both wallets are screened as soon as the rest is over');
  assert.ok(marker(WALLET) && marker(second));
});

test('an endpoint that keeps refusing costs one question per quarter hour, not one per cycle', async () => {
  w.addressCode = 4012;
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(w.addressChecks.length, 1);
  await runCycle(w.env, NOW + 5 * 60_000);
  await runCycle(w.env, NOW + 10 * 60_000);
  assert.equal(w.addressChecks.length, 1);
  await runCycle(w.env, NOW + 16 * 60_000);
  assert.equal(w.addressChecks.length, 2, 'asked again after the quarter hour');
  assert.equal(wallets()[0].status, 'watching', 'a refusing endpoint never removes a wallet');
});

test('a watched wallet that GoPlus flags later is removed at once; a clean one is not asked again within a week', async () => {
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(w.addressChecks.length, 1);

  await runCycle(w.env, NOW + 6 * DAY);
  assert.equal(w.addressChecks.length, 1, 'a clean answer is good for 7 days');
  assert.equal(wallets()[0].status, 'watching');

  w.clearTelegram();
  w.addressFlags.set(WALLET, { phishing_activities: '1' });
  await runCycle(w.env, NOW + 8 * DAY);
  assert.equal(w.addressChecks.length, 2);
  assert.equal(wallets()[0].status, 'rejected');
  assert.match(wallets()[0].reasons, /GoPlus: address phishing/);
  assert.match(w.telegramText, /از واچ‌لیست خارج شد/);
});

test('DT_ADDRESS_SCREEN = 0 switches the screen off: GoPlus is never asked about a wallet', async () => {
  w.db.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('filters', '{"DT_ADDRESS_SCREEN":0}', 0)`);
  w.addressFlags.set(WALLET, { honeypot_related_address: '1' });
  w.dexTraders = [dexTrader(WALLET)];
  await runCycle(w.env, NOW);
  assert.equal(wallets()[0].status, 'watching');
  assert.equal(w.addressChecks.length, 0);
  assert.doesNotMatch(w.telegramText, /غربال GoPlus/);
});

test('at most six wallets are screened when they join in one run; the others follow three per cycle', async () => {
  w.dexTraders = Array.from({ length: 12 }, (_, i) => dexTrader(addr(0x300 + i)));
  await runCycle(w.env, NOW);
  assert.equal(wallets().filter((r) => r.status === 'watching').length, 12);
  assert.equal(w.addressChecks.length, 6);
  await runCycle(w.env, NOW + 10 * 60_000);
  assert.equal(w.addressChecks.length, 9);
  await runCycle(w.env, NOW + 20 * 60_000);
  assert.equal(w.addressChecks.length, 12);
  assert.equal(new Set(w.addressChecks).size, 12, 'every wallet exactly once');
});

test('a flagged newcomer does not take the place of a watched wallet when the list is full', async () => {
  w.db.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('filters', '{"MAX_WATCHED_WALLETS":1}', 0)`);
  w.dexTraders = [dexTrader(WALLET, { winRatePct: 66, profitTakenUsd: 9000, allInUsd: 9000, wins: 20, losses: 8 })];
  await runCycle(w.env, NOW);
  const better = addr(0x444);
  w.addressFlags.set(better, { honeypot_related_address: '1' });
  w.dexTraders = [dexTrader(better, { winRatePct: 85, profitTakenUsd: 80_000, allInUsd: 80_000, wins: 40, losses: 7 })];
  await runCycle(w.env, NOW + 61 * 60_000);
  assert.equal(wallets().find((r) => r.address === WALLET).status, 'watching', 'the weaker wallet stays');
  assert.equal(wallets().find((r) => r.address === better).status, 'rejected');
  assert.match(wallets().find((r) => r.address === better).reasons, /GoPlus/);
});

// ------------------------------------------------------------------ whale / insider scale

test('profit per coin far above a normal budget is a whale or an insider: rejected, and 0 switches the rule off', () => {
  const whale = { profitTakenUsd: 421_200, allInUsd: 421_200, wins: 25, losses: 15, winRatePct: 62 };
  const verdict = judgeCard(parseTrader(dexTrader(WALLET, whale), NOW)!, FILTER_DEFAULTS, NOW);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(' | '), /profit per coin \$10[.,]?5k.*whale or insider/i);
  assert.equal(judgeCard(parseTrader(dexTrader(WALLET, whale), NOW)!, { ...FILTER_DEFAULTS, DT_MAX_AVG_PROFIT_USD: 0 }, NOW).ok, true);
  assert.equal(judgeCard(parseTrader(dexTrader(WALLET, { profitTakenUsd: 60_000, allInUsd: 60_000, wins: 30, losses: 20 }), NOW)!, FILTER_DEFAULTS, NOW).ok, true, '$1.2k per coin is an ordinary good trader');
});

// ------------------------------------------------------------------ /rejected and /selftest

test('/rejected lists the turned-away wallets with every reason, newest first', async () => {
  assert.match(await say('/rejected'), /هنوز کیف پولی رد نشده/);
  const scalper = addr(0x501);
  const whale = addr(0x502);
  w.dexTraders = [dexTrader(scalper, { style: 'scalper (seconds to minutes)' }), dexTrader(whale, { profitTakenUsd: 500_000, allInUsd: 500_000 })];
  await runCycle(w.env, NOW);
  const text = await say('/rejected');
  assert.match(text, /آخرین کیف پول‌های ردشده/);
  assert.match(text, /seconds or minutes/);
  assert.match(text, /whale or insider scale/);
  assert.ok(text.includes(scalper) && text.includes(whale), 'both wallets are linked');
  assert.equal((await say('/rejected 1')).split('\n\n').length, 3, 'the count limits the list: a header, the summary of the rules and one wallet');
  // the summary counts the rules over the recent wallets (numbers replaced) and names the setting of a rule that can be softened
  assert.match(text, /بیشترین دلیل‌های رد شدن/);
  assert.match(text, /1 کیف پول: profit per coin # &gt; #: whale or insider scale, its trades cannot be followed ← <code>DT_MAX_AVG_PROFIT_USD<\/code>/);
  assert.doesNotMatch(text, /seconds or minutes[^\n]*← <code>/, 'a rule that guards against bots and scams has no setting named next to it');
});

test('/rejected_tokens lists the tokens the security check turned away, with the reasons', async () => {
  assert.match(await say('/rejected_tokens'), /هنوز توکنی رد نشده/);
  const trap = addr(0x601);
  const taxed = addr(0x602);
  w.pairs.set(trap, { symbol: 'TRAP<&>' });
  w.pairs.set(taxed, { symbol: 'TAXED' });
  w.trending = [trap, taxed];
  w.goplus = (t) => goplusOk(t, t === trap ? { is_honeypot: '1' } : { sell_tax: '0.5' });
  await runCycle(w.env, NOW);
  const text = await say('/rejected_tokens');
  assert.match(text, /آخرین توکن‌های ردشده<\/b> \(2\)/);
  assert.match(text, /honeypot \(GoPlus\)/);
  assert.match(text, /sell tax 50\.0%/);
  assert.match(text, /TRAP&lt;&amp;&gt;/, 'a token name cannot break the message markup');
  assert.ok(text.includes(trap) && text.includes(taxed), 'both tokens are linked');
  assert.equal((await say('/rejected_tokens 1')).split('\n\n').length, 2, 'the count limits the list: a header and one token');

  // the longest list is split over several messages, every one under the Telegram limit and no token lost
  for (let i = 0; i < 40; i++) {
    w.db.exec(`INSERT INTO tokens (address, symbol, first_seen_at, last_checked_at, status, reasons)
               VALUES ('${addr(0x700 + i)}', 'T${i}', ${NOW}, ${NOW}, 'rejected', '${JSON.stringify(Array(8).fill('x'.repeat(60)))}')`);
  }
  await say('/rejected_tokens 999');
  assert.ok(w.sent.length > 1);
  assert.ok(w.sent.every((m) => m.text.length <= 4096));
  assert.equal(w.telegramText.match(/dexscreener\.com/g)!.length, 30);
});

test('/selftest probes the wallet screen, and reports when it is switched off', async () => {
  assert.match(await say('/selftest'), /GoPlus — غربال آدرس کیف پول: پاسخ داد/);
  assert.deepEqual(w.addressChecks, ['0x10ed43c718714eb63d5aa57b78b54704e256024e']);
  w.db.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('filters', '{"DT_ADDRESS_SCREEN":0}', 0)`);
  assert.match(await say('/selftest'), /غربال آدرس GoPlus خاموش است/);
});

// ------------------------------------------------------------------ the ranking call

test('copyTraders: a server that turns the style argument down is asked again without it, and a call without a style is never repeated', async () => {
  const seen: any[] = [];
  w.net.on('dextrading.com/api/mcp', (call) => {
    const args = call.body.params.arguments;
    seen.push(args);
    if (args.style) return { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params: style' } };
    return { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ traders: [dexTrader(WALLET)] }) }] } };
  });
  const cards = await copyTraders(new Budget(10), '30d', 10, NOW, 'dayTrader');
  assert.equal(cards.length, 1);
  assert.deepEqual(seen.map((a) => a.style), ['dayTrader', undefined]);

  seen.length = 0;
  w.net.on('dextrading.com/api/mcp', (call) => {
    seen.push(call.body.params.arguments);
    return { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad request' } };
  });
  await assert.rejects(copyTraders(new Budget(10), '30d', 10, NOW), /bad request/);
  assert.equal(seen.length, 1);
});
