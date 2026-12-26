import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addressToTopic } from '../src/chain/abi.ts';
import { TRANSFER_TOPIC, WBNB } from '../src/chain/constants.ts';
import type { Log, Rpc } from '../src/chain/rpc.ts';
import { gregorianToJalali, jalaliStamp, jalaliToGregorian, parseScanArgs } from '../src/core/dates.ts';
import { blocksAt } from '../src/core/tokenTrades.ts';
import { short } from '../src/format.ts';
import { handleUpdate } from '../src/telegram/commands.ts';
import { addr, DAY, HOUR, PAIR, TOKEN } from './helpers/fixtures.ts';
import { World } from './helpers/world.ts';

const TEHRAN = 210;
const NOW = Date.UTC(2026, 11, 26, 9, 0); // 1405/10/05 12:30 in Tehran
const at = (y: number, m: number, d: number, h: number, min: number, s = 0): number => Date.UTC(y, m - 1, d, h, min, s) - TEHRAN * 60_000;
const scanArgs = (text: string) => parseScanArgs(text.split(' '), NOW, TEHRAN);

test('Jalali dates agree with the Persian calendar of Intl, both ways', () => {
  const intl = new Intl.DateTimeFormat('en-US-u-ca-persian', { timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric' });
  for (let t = Date.UTC(2020, 0, 1); t < Date.UTC(2032, 0, 1); t += DAY) {
    const d = new Date(t);
    const g: [number, number, number] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
    const parts = Object.fromEntries(intl.formatToParts(d).map((p) => [p.type, p.value]));
    const j = gregorianToJalali(...g);
    assert.deepEqual(j, [Number(parts.year), Number(parts.month), Number(parts.day)], d.toISOString());
    assert.deepEqual(jalaliToGregorian(...j), g);
  }
  assert.equal(jalaliStamp(NOW, TEHRAN), '1405/10/05 12:30');
});

test('parseScanArgs: before a moment, a range, since a moment, today, Persian digits', () => {
  assert.deepEqual(scanArgs(''), { window: null, limit: null });
  assert.deepEqual(scanArgs('20'), { window: null, limit: 20 });
  assert.deepEqual(scanArgs('1405/10/04 14:30'), { window: { from: null, to: at(2026, 12, 25, 14, 30, 59) }, limit: null });
  assert.deepEqual(scanArgs('قبل از ۱۴۰۵/۱۰/۰۴ ساعت ۱۴'), { window: { from: null, to: at(2026, 12, 25, 14, 0, 59) }, limit: null });
  assert.deepEqual(scanArgs('از 1405/10/01 10:00 تا 1405/10/03 18:00 15'), { window: { from: at(2026, 12, 22, 10, 0), to: at(2026, 12, 24, 18, 0, 59) }, limit: 15 });
  assert.deepEqual(scanArgs('2026-12-24T09:00 - 11:00'), { window: { from: at(2026, 12, 24, 9, 0), to: at(2026, 12, 24, 11, 0, 59) }, limit: null });
  assert.deepEqual(scanArgs('1405/10/01 تا 1405/10/02'), { window: { from: at(2026, 12, 22, 0, 0), to: at(2026, 12, 23, 23, 59, 59) }, limit: null });
  assert.deepEqual(scanArgs('09:00 تا 11:00'), { window: { from: at(2026, 12, 26, 9, 0), to: at(2026, 12, 26, 11, 0, 59) }, limit: null });
  assert.deepEqual(scanArgs('از دیروز 20:00'), { window: { from: at(2026, 12, 25, 20, 0), to: null }, limit: null });
  assert.deepEqual(scanArgs('10:00 تا 23:00'), { window: { from: at(2026, 12, 26, 10, 0), to: null }, limit: null }, 'an end in the future means up to now');
  for (const bad of ['1405/13/01', '1405/12/30', '25:00', 'فردا', '1405/10/06 10:00 تا 1405/10/07', '1405/10/03 تا 1405/10/01']) {
    assert.ok('error' in scanArgs(bad), bad);
  }
});

test('blocksAt finds the block of a time although the block time changed, with a few batch requests', async () => {
  // 3 s blocks, then 0.75 s, then 0.45 s
  const timeOf = (n: number): number => 1e12 + Math.min(n, 1e6) * 3000 + Math.max(0, Math.min(n - 1e6, 2e6)) * 750 + Math.max(0, n - 3e6) * 450;
  let rounds = 0;
  const rpc = {
    batch: async (calls: { params: unknown[] }[]) => {
      rounds += 1;
      return calls.map((c) => ({ timestamp: '0x' + Math.floor(timeOf(Number(c.params[0])) / 1000).toString(16) }));
    },
  } as unknown as Rpc;
  const head = { block: 20e6, time: timeOf(20e6) };
  const wanted = [head.time - HOUR, head.time - 30 * DAY, timeOf(2e6), timeOf(5e5)];
  const found = await blocksAt(rpc, wanted, head, 450);
  found.forEach((b, i) => assert.ok(Math.abs(timeOf(b.block) - wanted[i]!) <= 6000, `target ${i}: off by ${timeOf(b.block) - wanted[i]!} ms`));
  assert.ok(rounds <= 10, `${rounds} rounds`);
});

// ------------------------------------------------------------------ /scan on a fake chain

const EARLY = addr(0xe1); // bought 20 h ago, sold 2 h ago
const INSIDE = addr(0xe2); // bought 9 h ago, sold 2 h ago
const HOLDER = addr(0xe3); // bought 9 h ago, never sold
const ROUTER = addr(0x5555);
const BLOCK = 450;
const HEAD = 1_000_000;

function chainWorld(): World {
  const w = new World(NOW).install();
  const blockAgo = (hours: number): number => HEAD - Math.round((hours * HOUR) / BLOCK);
  const logs: Log[] = [];
  const transfer = (coin: string, from: string, to: string, amount: bigint, block: number, tx: number): void => {
    logs.push({
      address: coin, topics: [TRANSFER_TOPIC, addressToTopic(from), addressToTopic(to)], data: '0x' + amount.toString(16).padStart(64, '0'),
      blockNumber: '0x' + block.toString(16), transactionHash: '0x' + tx.toString(16).padStart(64, '0'), logIndex: '0x' + logs.length.toString(16), removed: false,
    });
  };
  const ONE = 10n ** 18n;
  const buy = (wallet: string, hours: number, tx: number): void => {
    transfer(TOKEN, PAIR, wallet, 1000n * ONE, blockAgo(hours), tx);
    transfer(WBNB, ROUTER, PAIR, ONE, blockAgo(hours), tx); // 1 BNB = $600
  };
  const sell = (wallet: string, hours: number, tx: number): void => {
    transfer(TOKEN, wallet, PAIR, 1000n * ONE, blockAgo(hours), tx);
    transfer(WBNB, PAIR, ROUTER, 5n * ONE, blockAgo(hours), tx);
  };
  buy(addr(0xe0), 71.99, 9); // the launch sniper
  buy(EARLY, 20, 1);
  buy(INSIDE, 9, 2);
  buy(HOLDER, 9, 3);
  sell(EARLY, 2, 4);
  sell(INSIDE, 2, 5);
  w.head = HEAD;
  w.traders = []; // Mobula knows no traders: they are read from the chain
  w.handlers.eth_getBlockByNumber = ([n]) => ({ timestamp: '0x' + Math.floor((w.now - (HEAD - Number(n)) * BLOCK) / 1000).toString(16) });
  w.handlers.eth_getLogs = ([filter]) => {
    const from = Number(filter.fromBlock);
    const to = Number(filter.toBlock);
    return logs.filter((l) => {
      const block = Number(l.blockNumber);
      if (block < from || block > to || !filter.address.includes(l.address)) return false;
      return (filter.topics as (string | string[] | null)[]).every((t, i) => t === null || (Array.isArray(t) ? t.includes(l.topics[i]!) : t === l.topics[i]));
    });
  };
  return w;
}

async function say(w: World, text: string): Promise<string> {
  const before = w.sent.length;
  await handleUpdate(w.env, { message: { message_id: 1, chat: { id: 42, type: 'private' }, text } }, w.now);
  return w.sent.slice(before).map((m) => m.text).join('\n\n');
}

const stamp = (w: World, hoursAgo: number): string => jalaliStamp(w.now - hoursAgo * HOUR, TEHRAN);

test('/scan with a range lists only the wallets that bought inside it, with their later sells counted; /scan_add adds them', async () => {
  const w = chainWorld();
  try {
    const reply = await say(w, `/scan ${TOKEN} ${stamp(w, 10)} تا ${stamp(w, 8)}`);
    assert.match(reply, /خریداران بازه‌ی/, reply);
    assert.match(reply, /2 کیف پول خریدار/, reply);
    assert.ok(reply.includes(`<tg-button type="copy_text" text="${INSIDE}">${short(INSIDE)}</tg-button>`), reply);
    assert.ok(!reply.includes(EARLY) && !reply.includes(HOLDER), reply);
    assert.match(reply, /سود روی این توکن \$2400/, reply);
    assert.match(reply, /بدون خرید و فروش کامل: 1/, reply);
    assert.doesNotMatch(reply, /⚠️/, reply);
    assert.match(await say(w, '/scan_add all'), /1 کیف پول .* اضافه شد/);
  } finally {
    w.restore();
  }
});

test('/scan with one moment looks at those who bought before it; without a date at everyone', async () => {
  const w = chainWorld();
  try {
    const early = await say(w, `/scan ${TOKEN} ${stamp(w, 12)}`);
    assert.match(early, /2 کیف پول خریدار/, early);
    assert.ok(early.includes(EARLY) && !early.includes(INSIDE), early);
    const all = await say(w, `/scan ${TOKEN}`);
    assert.ok(all.includes(EARLY) && all.includes(INSIDE), all);
  } finally {
    w.restore();
  }
});

test('/scan with a window on a small request budget still judges buyers whose sells could not be read', async () => {
  const w = chainWorld();
  w.env.SUBREQUEST_LIMIT = '22';
  try {
    const reply = await say(w, `/scan ${TOKEN} ${stamp(w, 10)} تا ${stamp(w, 8)}`);
    assert.match(reply, /فقط تا .* خوانده شد/, reply);
    // both buyers of the window were looked at (wallets that are not valid are written short)
    assert.match(reply, /2 کیف پول خریدار/, reply);
    assert.ok(reply.includes('00e2') && reply.includes('00e3') && !reply.includes('00e1'), reply);
  } finally {
    w.restore();
  }
});
