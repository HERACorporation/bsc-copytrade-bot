import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  REQUIRED_SECRETS, WORKER_SECRETS, buildSecrets, findDatabaseId, readD1Name, readTomlString, readTradeMode, readWorkerName, redact, setDatabaseId, uuidFrom, validateEnv, workersDevUrl,
} from '../scripts/lib.ts';
import { readFileSync } from 'node:fs';

const good = {
  CLOUDFLARE_API_TOKEN: 'cf-token',
  CLOUDFLARE_ACCOUNT_ID: 'abc123',
  TELEGRAM_BOT_TOKEN: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
  TELEGRAM_CHAT_ID: '987654321',
  TELEGRAM_WEBHOOK_SECRET: 'a'.repeat(48),
  BSC_RPC_URL: 'https://bsc.example/rpc',
  MOBULA_API_KEY: 'mk',
};

test('a complete configuration validates cleanly', () => {
  assert.deepEqual(validateEnv(good, 'paper'), { errors: [], warnings: [] });
});

test('every required secret is reported when missing', () => {
  const { errors } = validateEnv({}, 'paper');
  for (const name of REQUIRED_SECRETS) assert.ok(errors.some((e) => e.includes(name)), name);
  assert.equal(errors.length, REQUIRED_SECRETS.length);
});

test('format mistakes are caught before anything is deployed', () => {
  const bad = { ...good, TELEGRAM_WEBHOOK_SECRET: 'short!', TELEGRAM_CHAT_ID: '@mychannel', TELEGRAM_BOT_TOKEN: 'nope', PRIVATE_KEY: '0x1234' };
  const { errors } = validateEnv(bad, 'paper');
  assert.equal(errors.length, 4);
  assert.ok(errors.some((e) => /WEBHOOK_SECRET/.test(e)));
  assert.ok(errors.some((e) => /CHAT_ID/.test(e)));
  assert.ok(errors.some((e) => /BOT_TOKEN/.test(e)));
  assert.ok(errors.some((e) => /PRIVATE_KEY/.test(e)));
  assert.equal(validateEnv({ ...good, TELEGRAM_CHAT_ID: '-1001234567890' }, 'paper').errors.length, 0, 'group chat ids are negative');
});

test('warnings for the recommended secrets and for a live/paper mismatch', () => {
  const { errors, warnings } = validateEnv({ ...good, BSC_RPC_URL: '' }, 'paper');
  assert.equal(errors.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings.join(), /BSC_RPC_URL/);
  assert.deepEqual(validateEnv({ ...good, MOBULA_API_KEY: ' ' }, 'paper'), { errors: [], warnings: [] }, 'Mobula is optional now');
  assert.match(validateEnv(good, 'live').warnings.join(), /live.*PRIVATE_KEY/);
  assert.match(validateEnv({ ...good, PRIVATE_KEY: '1'.repeat(64) }, 'paper').warnings.join(), /never used/);
  assert.deepEqual(validateEnv({ ...good, PRIVATE_KEY: '0x' + 'a'.repeat(64) }, 'live'), { errors: [], warnings: [] });
});

test('only the Worker secrets are uploaded, trimmed, and never the Cloudflare credentials', () => {
  const secrets = buildSecrets({ ...good, DEXTOOLS_API_KEY: '', PRIVATE_KEY: '  ', TX_RPC_URL: ' https://private/rpc ', UNRELATED: 'x' });
  assert.deepEqual(Object.keys(secrets).sort(), ['BSC_RPC_URL', 'MOBULA_API_KEY', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'TELEGRAM_WEBHOOK_SECRET', 'TX_RPC_URL']);
  assert.equal(secrets.TX_RPC_URL, 'https://private/rpc');
  assert.ok(!('CLOUDFLARE_API_TOKEN' in secrets) && !('CLOUDFLARE_ACCOUNT_ID' in secrets));
});

const ID = '3f2a9c1e-7b4d-4a8e-9c55-0123456789ab';

test('finds the D1 database id in the JSON list, whichever field name wrangler uses', () => {
  assert.equal(findDatabaseId(JSON.stringify([{ uuid: ID, name: 'copytrade-db' }, { uuid: '11111111-1111-4111-8111-111111111111', name: 'other' }]), 'copytrade-db'), ID);
  assert.equal(findDatabaseId(JSON.stringify([{ database_id: ID.toUpperCase(), name: 'copytrade-db' }]), 'copytrade-db'), ID);
  assert.equal(findDatabaseId(JSON.stringify([{ id: ID, name: 'copytrade-db' }]), 'copytrade-db'), ID);
  assert.equal(findDatabaseId(JSON.stringify([{ uuid: ID, name: 'copytrade-db-2' }]), 'copytrade-db'), null);
  assert.equal(findDatabaseId('not json', 'copytrade-db'), null);
  assert.equal(findDatabaseId('{"a":1}', 'copytrade-db'), null);
  assert.equal(findDatabaseId(JSON.stringify([null, 5, { name: 'copytrade-db', uuid: 'nope' }]), 'copytrade-db'), null);
  assert.equal(uuidFrom(`✅ Successfully created DB\n[[d1_databases]]\ndatabase_id = "${ID}"`), ID);
  assert.equal(uuidFrom('nothing here'), null);
});

test('the real wrangler.toml gets the database id and keeps everything else', () => {
  const toml = readFileSync('wrangler.toml', 'utf8');
  const updated = setDatabaseId(toml, ID);
  assert.match(updated, new RegExp(`^database_id = "${ID}"`, 'm'));
  assert.equal(updated.replace(ID, '00000000-0000-0000-0000-000000000000'), toml);
  assert.throws(() => setDatabaseId('name = "x"', ID), /no database_id/);
  assert.equal(readWorkerName(toml), 'bsc-copytrade-bot');
  assert.equal(readD1Name(toml), 'copytrade-db');
  assert.equal(readTradeMode(toml), 'paper');
  assert.equal(readTomlString(toml, 'nothing'), null);
});

test('the Worker address is read from the deploy output', () => {
  const out = 'Uploaded bsc-copytrade-bot (3.2 sec)\nDeployed bsc-copytrade-bot triggers (1.1 sec)\n  https://bsc-copytrade-bot.my-sub.workers.dev\n  schedule: * * * * *\n';
  assert.equal(workersDevUrl(out, 'bsc-copytrade-bot'), 'https://bsc-copytrade-bot.my-sub.workers.dev');
  assert.equal(workersDevUrl('https://other.my-sub.workers.dev', 'bsc-copytrade-bot'), null);
  assert.equal(workersDevUrl('no url', 'bsc-copytrade-bot'), null);
});

test('secrets are removed from printed text', () => {
  assert.equal(redact('token=123456:SECRETVALUE end', ['123456:SECRETVALUE']), 'token=*** end');
  assert.equal(redact('a b', ['a']), 'a b', 'very short values are left alone (they would shred the text)');
  assert.equal(redact('x SECRET1 y SECRET1', ['SECRET1', '']), 'x *** y ***');
});

test('the workflow file is in place and runs typecheck, tests and the deploy script', () => {
  const workflow = readFileSync('.github/workflows/deploy.yml', 'utf8');
  for (const needle of ['npm run typecheck', 'npm test', 'node scripts/deploy.ts', 'CLOUDFLARE_API_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'workflow_dispatch']) {
    assert.ok(workflow.includes(needle), needle);
  }
  // every secret the deploy script knows (the single list in scripts/lib.ts) must be passed to the deploy step: a secret that is
  // missing here is silently never uploaded to the Worker, whatever the README says
  for (const name of new Set([...REQUIRED_SECRETS, ...WORKER_SECRETS])) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`), name);
  }
  assert.doesNotMatch(workflow, /pull_request_target/, 'forks must never get the secrets');
});
