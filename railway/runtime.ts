import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manualWallets, moneyConfig, safetyOn } from '../src/config.ts';
import { Kv } from '../src/db.ts';
import { Budget } from '../src/http.ts';
import worker, { CYCLE_CRON, MONITOR_CRON, handleRequest } from '../src/index.ts';
import { sendMessage, setCommands, setWebhook } from '../src/telegram/api.ts';
import { COMMAND_MENU } from '../src/telegram/commands.ts';
import type { Env } from '../src/types.ts';
import { errMsg } from '../src/util.ts';
import { SqliteD1, applyMigrations, openDatabase } from './sqlite.ts';

// Runs the Worker's code as an ordinary long-lived Node process (Railway):
//   - the same handleRequest() answers HTTP requests (/health, the Telegram webhook, /setup/<secret>),
//   - a timer plays the two Cloudflare cron triggers (every minute: monitor, every 10th minute: full cycle),
//   - the database is a SQLite file on a Railway volume instead of D1.
// Nothing in src/ knows about this folder, so the Cloudflare deploy keeps working unchanged.

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

/** Largest request body accepted. A Telegram update is a few kilobytes. */
const MAX_BODY_BYTES = 1_000_000;

/**
 * wrangler.toml keeps SUBREQUEST_LIMIT=42 and D1_QUERY_LIMIT=45 because the Workers FREE plan caps a run at 50 of each.
 * A Node process has no such caps, so without an explicit value here a run would be cut short for no reason.
 * (README: 900 is the value for a plan without those caps.) Set either variable in Railway to override.
 */
export const RAILWAY_DEFAULTS: Record<string, string> = { SUBREQUEST_LIMIT: '900', D1_QUERY_LIMIT: '900', SCAN_TIME_LIMIT_SEC: '180' };

/** Trims every value (a pasted secret often carries a space or a newline), drops empty ones and adds RAILWAY_DEFAULTS. */
export function cleanEnv(source: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(source)) {
    const value = raw?.trim();
    if (value) out[key] = value;
  }
  for (const [key, value] of Object.entries(RAILWAY_DEFAULTS)) out[key] ??= value;
  return out;
}

export interface DbLocation {
  path: string;
  /** false = a file inside the container that is lost at the next deploy */
  persistent: boolean;
}

/** DB_PATH, else a file on the attached Railway volume, else ./data (which Railway throws away at every deploy). */
export function resolveDbPath(vars: Record<string, string | undefined>, cwd: string): DbLocation {
  if (vars.DB_PATH) return { path: vars.DB_PATH, persistent: vars.DB_PATH !== ':memory:' };
  if (vars.RAILWAY_VOLUME_MOUNT_PATH) return { path: join(vars.RAILWAY_VOLUME_MOUNT_PATH, 'copytrade.db'), persistent: true };
  return { path: join(cwd, 'data', 'copytrade.db'), persistent: false };
}

/** The https address of this service, used to register the Telegram webhook at start-up. */
export function publicBaseUrl(vars: Record<string, string | undefined>): string | null {
  const explicit = vars.PUBLIC_URL?.trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  const domain = vars.RAILWAY_PUBLIC_DOMAIN?.trim();
  return domain ? `https://${domain}` : null;
}

const firstValue = (value: string | string[] | undefined): string | undefined => {
  const text = Array.isArray(value) ? value[0] : value;
  return text?.split(',')[0]?.trim() || undefined;
};

/**
 * Railway ends TLS at its edge and talks plain http to the container, so the real scheme and host come from the
 * x-forwarded-* headers. Without this /setup/<secret> would register an http:// webhook, which Telegram refuses.
 */
export function requestOrigin(headers: IncomingHttpHeaders): string {
  const proto = firstValue(headers['x-forwarded-proto']) === 'https' ? 'https' : 'http';
  const host = firstValue(headers['x-forwarded-host']) ?? firstValue(headers.host) ?? 'localhost';
  return `${proto}://${host}`;
}

const HOP_BY_HOP = new Set(['connection', 'content-length', 'keep-alive', 'transfer-encoding', 'upgrade']);

/** Turns a Node request into the standard Request that handleRequest() expects. Throws on a malformed host or path. */
export function toRequest(req: Pick<IncomingMessage, 'url' | 'method' | 'headers'>, body: string | null): Request {
  const url = new URL(req.url ?? '/', requestOrigin(req.headers));
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const method = req.method ?? 'GET';
  const withBody = body !== null && body !== '' && method !== 'GET' && method !== 'HEAD';
  return new Request(url, { method, headers, body: withBody ? body : undefined });
}

async function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > limit) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

/** ctx.waitUntil() of Workers: remembers the background work so that a shutdown can wait for it. */
export class Tasks {
  private readonly pending = new Set<Promise<void>>();
  waitUntil(promise: Promise<unknown>): void {
    const tracked: Promise<void> = promise
      .then(
        () => undefined,
        () => undefined, // the callers log their own failures
      )
      .finally(() => {
        this.pending.delete(tracked);
      });
    this.pending.add(tracked);
  }
  get size(): number {
    return this.pending.size;
  }
  /** true = everything finished, false = the time ran out first. */
  async drain(timeoutMs: number): Promise<boolean> {
    if (this.pending.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const finished = (async (): Promise<boolean> => {
      while (this.pending.size > 0) await Promise.all([...this.pending]);
      return true;
    })();
    const ok = await Promise.race([finished, timeout]);
    clearTimeout(timer);
    return ok;
  }
}

/** The cron triggers of wrangler.toml: the monitor every minute, the full cycle every 10th minute. */
export function cronsFor(scheduledTime: number): string[] {
  const minute = Math.floor(scheduledTime / 60_000);
  return minute % 10 === 0 ? [MONITOR_CRON, CYCLE_CRON] : [MONITOR_CRON];
}

/** Starts the jobs due at this minute through the very same scheduled() handler that Cloudflare calls. */
export function runTick(env: Env, tasks: Tasks, scheduledTime: number, log: (line: string) => void = console.log): void {
  for (const cron of cronsFor(scheduledTime)) {
    tasks.waitUntil(worker.scheduled({ cron, scheduledTime }, env, tasks).catch((error) => log(`scheduled run failed: ${errMsg(error)}`)));
  }
}

export interface Scheduler {
  stop(): void;
}

/** Calls onTick(startOfMinute) once at the start of every minute, for as long as it is not stopped. */
export function startScheduler(
  onTick: (scheduledTime: number) => void,
  options: { now?: () => number; onError?: (error: unknown) => void } = {},
): Scheduler {
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const arm = (): void => {
    // 200 ms after the minute starts, so a timer that fires a little early still lands inside the right minute
    timer = setTimeout(fire, 60_000 - (now() % 60_000) + 200);
  };
  const fire = (): void => {
    if (stopped) return;
    try {
      onTick(Math.floor(now() / 60_000) * 60_000);
    } catch (error) {
      options.onError?.(error);
    } finally {
      arm();
    }
  };
  arm();
  return {
    stop(): void {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** Points Telegram at this service and fills the command menu (what /setup/<secret> does by hand). */
export async function registerWebhook(env: Env, baseUrl: string, log: (line: string) => void): Promise<boolean> {
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!env.TELEGRAM_BOT_TOKEN || !secret) {
    log('webhook not registered: TELEGRAM_BOT_TOKEN or TELEGRAM_WEBHOOK_SECRET is missing');
    return false;
  }
  if (!baseUrl.startsWith('https://')) {
    log('webhook not registered: Telegram only accepts an https:// address');
    return false;
  }
  try {
    const budget = new Budget(5);
    await setWebhook(env, budget, `${baseUrl}/telegram/${secret}`, secret);
    await setCommands(env, budget, COMMAND_MENU);
    log(`Telegram webhook registered: ${baseUrl}/telegram/<secret>`);
    return true;
  } catch (error) {
    log(`webhook registration failed (${errMsg(error)}); open ${baseUrl}/setup/<TELEGRAM_WEBHOOK_SECRET> once in a browser`);
    return false;
  }
}

/** The mode in force: /live and /paper (kept in the database) win over TRADE_MODE. */
async function tradeMode(env: Env): Promise<'paper' | 'live'> {
  return moneyConfig(env, await Kv.load(env.DB)).mode;
}

/** The two copy switches set from Telegram, for the start message: empty when both are at their defaults. */
async function switches(env: Env): Promise<string[]> {
  const kv = await Kv.load(env.DB);
  const manual = manualWallets(kv);
  return [
    ...(manual ? [`🎯 کپی: manual (${manual.length} کیف پول)`] : []),
    ...(safetyOn(kv) ? [] : ['⚠️ Safety خاموش است']),
  ];
}

async function announceStart(env: Env, webhookOk: boolean, log: (line: string) => void): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const lines = ['🚂 بات روی Railway بالا آمد', `حالت: ${(await tradeMode(env)) === 'live' ? 'واقعی (live)' : 'شبیه‌سازی (paper)'}`, ...(await switches(env))];
  if (!webhookOk) lines.push('⚠️ وب‌هوک تلگرام ثبت نشد، پس دستورات کار نمی‌کنند. در Railway ← Settings ← Networking یک دامنه بسازید و لاگ را ببینید.');
  lines.push('برای بررسی اتصال سرویس‌ها /selftest را بفرستید.');
  try {
    await sendMessage(env, new Budget(3), lines.join('\n'));
  } catch (error) {
    log(`start-up message not sent: ${errMsg(error)}`);
  }
}

export interface AppOptions {
  /** Where the settings come from (default: process.env). */
  processEnv?: Record<string, string | undefined>;
  /** 0 picks a free port (tests). Default: $PORT, else 3000. */
  port?: number;
  /** false = do not start the minute timer (tests). */
  scheduler?: boolean;
  /** false = do not talk to Telegram at start-up (tests). */
  webhook?: boolean;
  log?: (line: string) => void;
}

export interface App {
  server: Server;
  port: number;
  env: Env;
  db: SqliteD1;
  tasks: Tasks;
  /** Stops new work, waits up to drainMs for the running jobs, closes the database. true = nothing was cut off. */
  stop(drainMs?: number): Promise<boolean>;
}

export async function startApp(options: AppOptions = {}): Promise<App> {
  const log = options.log ?? ((line: string) => console.log(`[railway] ${line}`));
  const vars = cleanEnv(options.processEnv ?? process.env);

  const location = resolveDbPath(vars, process.cwd());
  if (vars.TRADE_MODE === 'live' && !location.persistent) {
    throw new Error(
      'TRADE_MODE=live needs a database that survives a deploy, otherwise open positions are forgotten. ' +
        'Add a Volume to the service (mount path /data) or set DB_PATH to a file on persistent storage.',
    );
  }
  if (!location.persistent && vars.TRADE_MODE !== 'live') log(`no Volume found: the database ${location.path} is lost at every deploy. Add a Volume (mount path /data) to keep the watch-list.`);

  const sqlite = openDatabase(location.path);
  const applied = applyMigrations(sqlite, MIGRATIONS_DIR);
  const db = new SqliteD1(sqlite);
  log(`database ${location.path}${applied.length > 0 ? `, migrations applied: ${applied.join(', ')}` : ', schema up to date'}`);

  // Workers hand every variable and secret to the code in one object; the process environment plays that role here.
  const env = { ...vars, DB: db, DB_PERSISTENT: location.persistent ? '1' : '0' } as unknown as Env;
  const tasks = new Tasks();

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const method = req.method ?? 'GET';
        const body = method === 'GET' || method === 'HEAD' ? null : await readBody(req, MAX_BODY_BYTES);
        if (body === null && method !== 'GET' && method !== 'HEAD') {
          res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
          res.end('payload too large');
          return;
        }
        let request: Request;
        try {
          request = toRequest(req, body);
        } catch {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('bad request');
          return;
        }
        await sendResponse(res, await handleRequest(request, env, tasks));
      } catch (error) {
        log(`request failed: ${errMsg(error)}`);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('server error');
      }
    })();
  });
  const wanted = options.port ?? (Number(vars.PORT) || 3000);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(wanted, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  log(`listening on port ${port}, trade mode ${await tradeMode(env)}`);

  const scheduler = options.scheduler === false ? null : startScheduler((scheduledTime) => runTick(env, tasks, scheduledTime, log), { onError: (error) => log(`tick failed: ${errMsg(error)}`) });

  if (options.webhook !== false) {
    const base = publicBaseUrl(vars);
    tasks.waitUntil(
      (async () => {
        let ok = false;
        if (base) ok = await registerWebhook(env, base, log);
        else log('no public address: generate a domain in Railway (Settings > Networking) or set PUBLIC_URL, otherwise Telegram commands cannot reach the bot');
        await announceStart(env, ok, log);
      })(),
    );
  }

  return {
    server,
    port,
    env,
    db,
    tasks,
    async stop(drainMs = 25_000): Promise<boolean> {
      scheduler?.stop();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const clean = await tasks.drain(drainMs);
      server.closeAllConnections();
      await closed;
      db.close();
      return clean;
    },
  };
}
