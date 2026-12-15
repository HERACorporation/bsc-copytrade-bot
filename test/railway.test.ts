import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock, test } from 'node:test';
import { Kv, acquireLock, all, exec, one, releaseLock, stmt } from '../src/db.ts';
import { CYCLE_CRON, MONITOR_CRON } from '../src/index.ts';
import {
  MIGRATIONS_DIR,
  RAILWAY_DEFAULTS,
  Tasks,
  cleanEnv,
  cronsFor,
  publicBaseUrl,
  registerWebhook,
  requestOrigin,
  resolveDbPath,
  runTick,
  startApp,
  startScheduler,
  toRequest,
} from '../railway/runtime.ts';
import { SqliteD1, applyMigrations, openDatabase } from '../railway/sqlite.ts';
import type { Env } from '../src/types.ts';
import { MockNet } from './helpers/net.ts';

const SECRET = 'railway_secret_123';

function freshDb(): SqliteD1 {
  const sqlite = openDatabase(':memory:');
  applyMigrations(sqlite, MIGRATIONS_DIR);
  return new SqliteD1(sqlite);
}

// ---------------------------------------------------------------- database adapter

test('SqliteD1 answers like D1: first, all, run with changes, and null for a missing row', async () => {
  const db = freshDb();
  assert.equal(await exec(db, 'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)', 'a', '1', 10), 1);
  assert.equal(await exec(db, 'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)', 'b', '2', 20), 1);
  assert.deepEqual(await one<{ value: string }>(db, 'SELECT value FROM kv WHERE key = ?', 'a'), { value: '1' });
  assert.equal(await one(db, 'SELECT value FROM kv WHERE key = ?', 'missing'), null);
  const rows = await all<{ key: string }>(db, 'SELECT key FROM kv ORDER BY key');
  assert.deepEqual(rows.map((r) => r.key), ['a', 'b']);
  assert.equal(await exec(db, 'UPDATE kv SET value = ? WHERE key = ?', 'x', 'nope'), 0);
});

test('SqliteD1.batch is all-or-nothing: one failing statement undoes the others', async () => {
  const db = freshDb();
  await assert.rejects(
    db.batch([
      stmt(db, 'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)', 'kept?', '1', 1),
      stmt(db, 'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)', 'kept?', 'duplicate key', 2),
    ]),
  );
  assert.equal(await one(db, 'SELECT 1 AS x FROM kv WHERE key = ?', 'kept?'), null);
  // the connection is usable afterwards (the rollback really closed the transaction)
  const results = await db.batch([stmt(db, 'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)', 'ok', '1', 1)]);
  assert.equal(results[0]!.meta.changes, 1);
  assert.deepEqual(await one<{ value: string }>(db, 'SELECT value FROM kv WHERE key = ?', 'ok'), { value: '1' });
});

test('the real helpers of the bot run on it: kv counters and the job lock', async () => {
  const db = freshDb();
  const kv = await Kv.load(db);
  kv.set('name', 'value');
  kv.incr('count:2026-12-13', 2);
  await kv.flush(db, 1000);
  const again = await Kv.load(db);
  assert.equal(again.get('name'), 'value');
  assert.equal(again.num('count:2026-12-13'), 2);
  // an addition is done inside the database, so two overlapping runs cannot overwrite each other
  again.incr('count:2026-12-13', 3);
  const other = await Kv.load(db);
  other.incr('count:2026-12-13', 4);
  await again.flush(db, 2000);
  await other.flush(db, 2000);
  assert.equal((await Kv.load(db)).num('count:2026-12-13'), 9);

  const first = await acquireLock(db, 'monitor', 60_000, 1_000);
  assert.ok(first);
  assert.equal(await acquireLock(db, 'monitor', 60_000, 2_000), null, 'a second run must not get the lock');
  await releaseLock(db, 'monitor', first);
  assert.ok(await acquireLock(db, 'monitor', 60_000, 3_000));
});

// ---------------------------------------------------------------- migrations

test('migrations are applied once and remembered', () => {
  const sqlite = openDatabase(':memory:');
  const first = applyMigrations(sqlite, MIGRATIONS_DIR);
  assert.ok(first.includes('0001_init.sql'));
  assert.deepEqual(applyMigrations(sqlite, MIGRATIONS_DIR), [], 'the second start applies nothing');
  const tables = (sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((t) => t.name);
  for (const table of ['kv', 'locks', 'tokens', 'wallets', 'wallet_hits', 'signals', 'positions', '_migrations']) assert.ok(tables.includes(table), table);
});

test('a new migration file is picked up, and a broken one is rolled back completely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'copytrade-mig-'));
  try {
    writeFileSync(join(dir, '0001_a.sql'), 'CREATE TABLE a (id INTEGER);');
    writeFileSync(join(dir, 'notes.txt'), 'not a migration');
    const sqlite = new DatabaseSync(':memory:');
    assert.deepEqual(applyMigrations(sqlite, dir), ['0001_a.sql']);

    writeFileSync(join(dir, '0002_b.sql'), 'CREATE TABLE b (id INTEGER);');
    writeFileSync(join(dir, '0003_broken.sql'), 'CREATE TABLE c (id INTEGER); INSERT INTO no_such_table VALUES (1);');
    assert.throws(() => applyMigrations(sqlite, dir), /0003_broken\.sql failed and was rolled back/);
    const names = (sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((t) => t.name);
    assert.ok(names.includes('b'), '0002 was applied before the broken one');
    assert.ok(!names.includes('c'), 'nothing of the broken migration is kept');
    const remembered = (sqlite.prepare('SELECT name FROM _migrations ORDER BY name').all() as { name: string }[]).map((r) => r.name);
    assert.deepEqual(remembered, ['0001_a.sql', '0002_b.sql']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the database file and its folder are created, and the data survives a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'copytrade-db-'));
  try {
    const path = join(dir, 'nested', 'copytrade.db');
    const first = new SqliteD1(openDatabase(path));
    applyMigrations(first.sqlite, MIGRATIONS_DIR);
    await exec(first, 'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)', 'k', 'v', 1);
    first.close();
    const second = new SqliteD1(openDatabase(path));
    assert.deepEqual(applyMigrations(second.sqlite, MIGRATIONS_DIR), []);
    assert.deepEqual(await one<{ value: string }>(second, 'SELECT value FROM kv WHERE key = ?', 'k'), { value: 'v' });
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- settings

test('cleanEnv trims values, drops empty ones and fills in the limits that only exist for the Workers free plan', () => {
  const env = cleanEnv({ TELEGRAM_BOT_TOKEN: '  123:abc\n', BSC_RPC_URL: '   ', MAX_OPEN_POSITIONS: '3', UNSET: undefined });
  assert.equal(env.TELEGRAM_BOT_TOKEN, '123:abc');
  assert.equal(env.MAX_OPEN_POSITIONS, '3');
  assert.ok(!('BSC_RPC_URL' in env) && !('UNSET' in env));
  assert.equal(env.SUBREQUEST_LIMIT, RAILWAY_DEFAULTS.SUBREQUEST_LIMIT);
  assert.equal(env.D1_QUERY_LIMIT, RAILWAY_DEFAULTS.D1_QUERY_LIMIT);
  assert.equal(cleanEnv({ SUBREQUEST_LIMIT: '100' }).SUBREQUEST_LIMIT, '100', 'a value set in Railway wins');
});

test('the database is kept on the volume when there is one, and the live mode refuses a database that is lost at every deploy', async () => {
  assert.deepEqual(resolveDbPath({ DB_PATH: '/x/my.db', RAILWAY_VOLUME_MOUNT_PATH: '/data' }, '/app'), { path: '/x/my.db', persistent: true });
  assert.deepEqual(resolveDbPath({ RAILWAY_VOLUME_MOUNT_PATH: '/data' }, '/app'), { path: '/data/copytrade.db', persistent: true });
  assert.deepEqual(resolveDbPath({}, '/app'), { path: '/app/data/copytrade.db', persistent: false });
  assert.equal(resolveDbPath({ DB_PATH: ':memory:' }, '/app').persistent, false);

  const cwd = mkdtempSync(join(tmpdir(), 'copytrade-cwd-'));
  const original = process.cwd();
  try {
    process.chdir(cwd);
    await assert.rejects(startApp({ processEnv: { TRADE_MODE: 'live' }, port: 0, scheduler: false, webhook: false, log: () => {} }), /needs a database that survives a deploy/);
    await assert.rejects(startApp({ processEnv: { TRADE_MODE: 'live', DB_PATH: ':memory:' }, port: 0, scheduler: false, webhook: false, log: () => {} }), /survives a deploy/);
  } finally {
    process.chdir(original);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('the public address comes from PUBLIC_URL or from the domain Railway generated', () => {
  assert.equal(publicBaseUrl({ PUBLIC_URL: 'https://bot.example.com/', RAILWAY_PUBLIC_DOMAIN: 'x.up.railway.app' }), 'https://bot.example.com');
  assert.equal(publicBaseUrl({ RAILWAY_PUBLIC_DOMAIN: 'x.up.railway.app' }), 'https://x.up.railway.app');
  assert.equal(publicBaseUrl({}), null);
});

// ---------------------------------------------------------------- http adapter

test('behind Railway the request is https and the host is the public one (otherwise Telegram would get an http webhook)', () => {
  assert.equal(requestOrigin({ host: 'localhost:8080', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'bot.up.railway.app' }), 'https://bot.up.railway.app');
  assert.equal(requestOrigin({ host: 'bot.up.railway.app', 'x-forwarded-proto': 'https,http' }), 'https://bot.up.railway.app');
  assert.equal(requestOrigin({ host: 'localhost:3000' }), 'http://localhost:3000');
  assert.equal(requestOrigin({ 'x-forwarded-proto': 'javascript' }), 'http://localhost');

  const request = toRequest(
    { url: '/telegram/abc?x=1', method: 'POST', headers: { host: 'a.b', 'x-forwarded-proto': 'https', 'content-length': '2', 'x-telegram-bot-api-secret-token': 'abc' } },
    '{}',
  );
  assert.equal(request.url, 'https://a.b/telegram/abc?x=1');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.get('x-telegram-bot-api-secret-token'), 'abc');
  assert.throws(() => toRequest({ url: '/x', method: 'GET', headers: { host: 'bad host with spaces' } }, null));
});

test('the server answers /health, refuses a wrong webhook secret and registers an https webhook through /setup', async () => {
  const net = new MockNet();
  const telegram: { method: string; body: any }[] = [];
  net.on('api.telegram.org', (call) => {
    telegram.push({ method: call.url.split('/').pop()!, body: call.body });
    return { ok: true, result: true };
  });
  const app = await startApp({
    processEnv: { DB_PATH: ':memory:', TELEGRAM_BOT_TOKEN: '1:T', TELEGRAM_CHAT_ID: '42', TELEGRAM_WEBHOOK_SECRET: SECRET },
    port: 0,
    scheduler: false,
    webhook: false,
    log: () => {},
  });
  const realFetch = globalThis.fetch;
  // the app's calls to Telegram go to the mock; the calls of this test to the local server go through
  net.install();
  const mocked = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) => (String(input?.url ?? input).startsWith(`http://127.0.0.1:${app.port}`) ? realFetch(input, init) : mocked(input, init))) as typeof fetch;
  try {
    const base = `http://127.0.0.1:${app.port}`;
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), 'ok');

    assert.equal((await fetch(`${base}/telegram/wrong`, { method: 'POST', body: '{}' })).status, 403);
    assert.equal((await fetch(`${base}/setup/wrong`)).status, 403);
    assert.equal((await fetch(`${base}/nothing-here`)).status, 404);

    const setup = await fetch(`${base}/setup/${SECRET}`, { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'bot.up.railway.app' } });
    assert.equal(setup.status, 200);
    const webhook = telegram.find((t) => t.method === 'setWebhook');
    assert.ok(webhook, 'setWebhook was called');
    assert.equal(webhook.body.url, `https://bot.up.railway.app/telegram/${SECRET}`);
    assert.equal(webhook.body.secret_token, SECRET);
    assert.ok(telegram.some((t) => t.method === 'setMyCommands'));

    // a body that is too large is refused before it is read in full
    const big = await fetch(`${base}/telegram/${SECRET}`, { method: 'POST', body: 'x'.repeat(1_100_000), headers: { 'x-telegram-bot-api-secret-token': SECRET } });
    assert.equal(big.status, 413);
  } finally {
    globalThis.fetch = realFetch;
    net.restore();
    assert.equal(await app.stop(2000), true);
  }
});

test('a Telegram update is answered at once and handled in the background, and a stop waits for it', async () => {
  const net = new MockNet();
  const sent: any[] = [];
  net.on('api.telegram.org', (call) => {
    if (call.url.endsWith('/sendMessage')) sent.push(call.body);
    return { ok: true, result: true };
  });
  const app = await startApp({
    processEnv: { DB_PATH: ':memory:', TELEGRAM_BOT_TOKEN: '1:T', TELEGRAM_CHAT_ID: '42', TELEGRAM_WEBHOOK_SECRET: SECRET },
    port: 0,
    scheduler: false,
    webhook: false,
    log: () => {},
  });
  const realFetch = globalThis.fetch;
  net.install();
  const mocked = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) => (String(input?.url ?? input).startsWith(`http://127.0.0.1:${app.port}`) ? realFetch(input, init) : mocked(input, init))) as typeof fetch;
  try {
    const update = { update_id: 1, message: { message_id: 1, chat: { id: 42 }, from: { id: 42 }, text: '/help' } };
    const response = await fetch(`http://127.0.0.1:${app.port}/telegram/${SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
      body: JSON.stringify(update),
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ok');
    assert.equal(await app.tasks.drain(5000), true, 'the background work finishes');
    assert.equal(sent.length > 0, true, 'the bot answered the command in the chat');
    assert.equal(String(sent[0].chat_id), '42');
  } finally {
    globalThis.fetch = realFetch;
    net.restore();
    await app.stop(2000);
  }
});

// ---------------------------------------------------------------- cron

test('the minute timer plays both cron triggers of wrangler.toml', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.ok(toml.includes(`"${MONITOR_CRON}"`) && toml.includes(`"${CYCLE_CRON}"`), 'index.ts and wrangler.toml agree');
  const at = (hour: number, minute: number): number => Date.UTC(2026, 11, 13, hour, minute);
  assert.deepEqual(cronsFor(at(9, 0)), [MONITOR_CRON, CYCLE_CRON]);
  assert.deepEqual(cronsFor(at(9, 1)), [MONITOR_CRON]);
  assert.deepEqual(cronsFor(at(9, 9)), [MONITOR_CRON]);
  assert.deepEqual(cronsFor(at(9, 10)), [MONITOR_CRON, CYCLE_CRON]);
  assert.deepEqual(cronsFor(at(23, 50)), [MONITOR_CRON, CYCLE_CRON]);
  assert.deepEqual(cronsFor(at(23, 59)), [MONITOR_CRON]);
});

test('the scheduler fires at the start of every minute, keeps going after an error and stops when told to', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let clock = Date.UTC(2026, 11, 13, 12, 0, 30); // 30 s into the minute
    const ticks: number[] = [];
    const errors: unknown[] = [];
    const scheduler = startScheduler(
      (scheduledTime) => {
        ticks.push(scheduledTime);
        if (ticks.length === 2) throw new Error('boom');
      },
      { now: () => clock, onError: (error) => errors.push(error) },
    );
    const advance = (ms: number): void => {
      clock += ms;
      mock.timers.tick(ms);
    };
    advance(29_000);
    assert.deepEqual(ticks, [], 'not yet');
    advance(1_200);
    assert.deepEqual(ticks, [Date.UTC(2026, 11, 13, 12, 1)]);
    advance(60_000);
    assert.deepEqual(ticks, [Date.UTC(2026, 11, 13, 12, 1), Date.UTC(2026, 11, 13, 12, 2)]);
    assert.equal(errors.length, 1, 'the error was reported');
    advance(60_000);
    assert.equal(ticks.length, 3, 'and the timer kept going');
    scheduler.stop();
    advance(180_000);
    assert.equal(ticks.length, 3, 'stopped');
  } finally {
    mock.timers.reset();
  }
});

test('a tick runs the real monitor job on the SQLite database and records it', async () => {
  const db = freshDb();
  const env = { DB: db, SUBREQUEST_LIMIT: '900', D1_QUERY_LIMIT: '900', TRADE_MODE: 'paper' } as unknown as Env;
  const tasks = new Tasks();
  const lines: string[] = [];
  const net = new MockNet();
  net.install(); // nothing may leave the machine
  try {
    const scheduledTime = Date.UTC(2026, 11, 13, 12, 1); // minute 1: only the monitor is due
    runTick(env, tasks, scheduledTime, (line) => lines.push(line));
    assert.ok(tasks.size >= 1, 'the run is tracked');
    assert.equal(await tasks.drain(5000), true);
  } finally {
    net.restore();
  }
  assert.deepEqual(lines, []);
  const kv = await Kv.load(db);
  assert.ok(kv.num('run:monitor:at') > 0, 'the monitor ran and wrote its heartbeat');
  assert.equal(kv.get('run:cycle:at'), undefined, 'the cycle was not due at minute 1');
  assert.match(kv.get('run:monitor:err') ?? '', /BSC_RPC_URL is not set/);
  assert.deepEqual(net.unmatched, []);
});

test('registerWebhook explains itself instead of throwing when something is missing', async () => {
  const lines: string[] = [];
  const env = { DB: freshDb() } as unknown as Env;
  assert.equal(await registerWebhook(env, 'https://a.b', (l) => lines.push(l)), false);
  assert.match(lines[0]!, /TELEGRAM_BOT_TOKEN or TELEGRAM_WEBHOOK_SECRET is missing/);
  const withSecrets = { ...env, TELEGRAM_BOT_TOKEN: '1:T', TELEGRAM_WEBHOOK_SECRET: SECRET } as unknown as Env;
  assert.equal(await registerWebhook(withSecrets, 'http://a.b', (l) => lines.push(l)), false);
  assert.match(lines[1]!, /https/);
});

test('the files Railway needs are in place', () => {
  const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /^FROM node:(2[2-9]|[3-9]\d)/m, 'Node >= 22.18 (native TypeScript)');
  for (const folder of ['src', 'railway', 'migrations']) assert.match(dockerfile, new RegExp(`COPY ${folder} `), folder);
  assert.match(dockerfile, /railway\/server\.ts/);
  assert.match(read('package.json'), /"start": "node [^"]*railway\/server\.ts"/);
  assert.match(read('.dockerignore'), /node_modules/);
  assert.match(read('.github/workflows/deploy.yml'), /vars\.CLOUDFLARE_DEPLOY != 'off'/, 'CLOUDFLARE_DEPLOY=off stops the Cloudflare deploy (RAILWAY.md)');
});

test('the start message tells when safety is off or manual mode is on (both survive a restart)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'copytrade-start-'));
  const file = join(dir, 'bot.db');
  const seed = openDatabase(file);
  applyMigrations(seed, MIGRATIONS_DIR);
  const db = new SqliteD1(seed);
  await exec(db, `INSERT INTO kv (key, value, updated_at) VALUES ('safety', 'off', 1), ('copy_mode', 'manual', 1), ('manual_wallets', ?, 1)`, JSON.stringify(['0x' + '7'.repeat(40)]));
  seed.close();

  const net = new MockNet();
  const sent: string[] = [];
  net.on('api.telegram.org', (call) => {
    if (call.url.endsWith('/sendMessage')) sent.push(String(call.body.text));
    return { ok: true, result: true };
  });
  net.install();
  try {
    const app = await startApp({
      processEnv: { DB_PATH: file, TELEGRAM_BOT_TOKEN: '1:T', TELEGRAM_CHAT_ID: '42', TELEGRAM_WEBHOOK_SECRET: SECRET, PUBLIC_URL: 'https://bot.example.com' },
      port: 0,
      scheduler: false,
      log: () => {},
    });
    assert.equal(await app.tasks.drain(5000), true);
    await app.stop(2000);
    assert.match(sent.join('\n'), /Safety خاموش/);
    assert.match(sent.join('\n'), /manual \(1 کیف پول\)/);
  } finally {
    net.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});
