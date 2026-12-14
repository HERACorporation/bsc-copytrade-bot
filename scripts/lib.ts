// Pure helpers of the deploy script (kept separate so they can be unit-tested without Cloudflare).

/** Must exist or the deploy stops before touching anything. */
export const REQUIRED_SECRETS = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'TELEGRAM_WEBHOOK_SECRET'] as const;

/** The bot runs without them but cannot do its job: the deploy continues with a warning. */
export const RECOMMENDED_SECRETS = ['BSC_RPC_URL'] as const; // wallets come from DexTrading (no key); Mobula is optional

/** Everything that is uploaded to the Worker as a secret (Cloudflare account credentials are not). */
export const WORKER_SECRETS = [
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
  'TELEGRAM_WEBHOOK_SECRET',
  'BSC_RPC_URL',
  'MOBULA_API_KEY',
  'DEXTOOLS_API_KEY',
  'DEXPAPRIKA_API_KEY',
  'DEXTOOLS_PLAN',
  'PRIVATE_KEY',
  'TX_RPC_URL',
] as const;

type Env = Record<string, string | undefined>;

const clean = (value: string | undefined): string => (value ?? '').trim();

export interface Validation {
  errors: string[];
  warnings: string[];
}

export function validateEnv(env: Env, tradeMode: string): Validation {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const name of REQUIRED_SECRETS) {
    if (!clean(env[name])) errors.push(`GitHub secret ${name} is missing`);
  }
  const secret = clean(env.TELEGRAM_WEBHOOK_SECRET);
  if (secret && !/^[A-Za-z0-9_-]{16,256}$/.test(secret)) {
    errors.push('TELEGRAM_WEBHOOK_SECRET must be 16-256 characters of A-Z a-z 0-9 _ - only (example: openssl rand -hex 24)');
  }
  const chat = clean(env.TELEGRAM_CHAT_ID);
  if (chat && !/^-?\d+$/.test(chat)) errors.push('TELEGRAM_CHAT_ID must be a number (your chat id, e.g. 123456789)');
  const token = clean(env.TELEGRAM_BOT_TOKEN);
  if (token && !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) errors.push('TELEGRAM_BOT_TOKEN does not look like a BotFather token (123456:ABC...)');
  for (const name of RECOMMENDED_SECRETS) {
    if (!clean(env[name])) warnings.push(`${name} is not set: the bot will start but cannot watch wallets on the chain (see /status)`);
  }
  const key = clean(env.PRIVATE_KEY);
  if (key && !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) errors.push('PRIVATE_KEY must be 64 hex characters (with or without 0x)');
  if (tradeMode === 'live' && !key) warnings.push('TRADE_MODE is "live" but PRIVATE_KEY is not set: no real trade can be made until a key is given with /setkey');
  if (tradeMode !== 'live' && key) warnings.push('PRIVATE_KEY is set but TRADE_MODE is "paper": the key is uploaded but never used unless live mode is confirmed with /live');
  return { errors, warnings };
}

/** Non-empty values only (an unset optional secret must not wipe or break anything). */
export function buildSecrets(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of WORKER_SECRETS) {
    const value = clean(env[name]);
    if (value) out[name] = value;
  }
  return out;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function uuidFrom(text: string): string | null {
  return UUID.exec(text)?.[0]?.toLowerCase() ?? null;
}

/** `wrangler d1 list --json` -> id of the database with this name (field names are read defensively). */
export function findDatabaseId(listJson: string, name: string): string | null {
  let rows: unknown;
  try {
    rows = JSON.parse(listJson);
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (r.name !== name) continue;
    for (const field of ['uuid', 'database_id', 'id']) {
      const value = r[field];
      if (typeof value === 'string' && UUID.test(value)) return value.toLowerCase();
    }
  }
  return null;
}

/** Puts the real database id into wrangler.toml (the file in git keeps a placeholder). */
export function setDatabaseId(toml: string, id: string): string {
  if (!/^database_id\s*=\s*"[^"]*"/m.test(toml)) throw new Error('wrangler.toml has no database_id line');
  return toml.replace(/^(database_id\s*=\s*)"[^"]*"/m, `$1"${id}"`);
}

export function readTomlString(toml: string, key: string): string | null {
  return new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm').exec(toml)?.[1] ?? null;
}

export function readD1Name(toml: string): string {
  return readTomlString(toml, 'database_name') ?? 'copytrade-db';
}

export function readWorkerName(toml: string): string {
  return readTomlString(toml, 'name') ?? 'bsc-copytrade-bot';
}

export function readTradeMode(toml: string): string {
  return readTomlString(toml, 'TRADE_MODE') ?? 'paper';
}

/** The workers.dev address printed by `wrangler deploy` (the Worker's own name, not a random one in the text). */
export function workersDevUrl(output: string, workerName: string): string | null {
  const escaped = workerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`https://${escaped}\\.[a-z0-9-]+\\.workers\\.dev`, 'i').exec(output);
  return match ? match[0].toLowerCase() : null;
}

/** Removes secret values from text before it is printed (GitHub masks them too; this protects local runs). */
export function redact(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 6) out = out.split(secret).join('***');
  }
  return out;
}
