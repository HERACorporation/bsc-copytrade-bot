import { BackedRpc, Rpc } from '../chain/rpc.ts';
import { buildConfig, type Config } from '../config.ts';
import { CountingDb, Kv, acquireLock, stmt } from '../db.ts';
import { Budget, BudgetExceeded, COOLDOWN_STREAK_MS } from '../http.ts';
import { Outbox } from '../telegram/outbox.ts';
import type { Env } from '../types.ts';
import { errMsg, num } from '../util.ts';

export type JobName = 'monitor' | 'cycle' | 'command';

/** Everything a job needs, created once per invocation. */
export interface Ctx {
  env: Env;
  job: JobName;
  db: CountingDb;
  kv: Kv;
  cfg: Config;
  budget: Budget; // external requests
  now: number;
  rpc: Rpc | null;
  out: Outbox;
  notes: string[]; // problems found during the run, shown in /status and in the logs
}

export function note(ctx: Ctx, text: string): void {
  if (ctx.notes.length < 30) ctx.notes.push(text.slice(0, 300));
}

export function buildRpc(env: Env, budget: Budget): Rpc | null {
  return env.BSC_RPC_URL ? new Rpc(env.BSC_RPC_URL, budget) : null;
}

/** For simple reads (wallet checks, block times): the configured node, and free public nodes for what it does not answer. */
export function backedRpc(env: Env, budget: Budget): Rpc | null {
  return env.BSC_RPC_URL ? new BackedRpc(env.BSC_RPC_URL, budget, env.BSC_RPC_BACKUP_URL) : null;
}

/** Sends a Telegram alert at most once per cooldown for the same key (used for repeating problems). */
export function alertOnce(ctx: Ctx, key: string, text: string, cooldownMs: number): void {
  const k = `alert:${key}`;
  if (ctx.now - ctx.kv.num(k, 0) < cooldownMs) return;
  ctx.kv.set(k, String(ctx.now));
  ctx.out.push(text);
}

const SEND_RESERVE = 6; // requests kept for the final Telegram messages

/**
 * Runs one job under a lock: loads the kv table once, runs the body, sends the queued Telegram
 * messages and writes all state back in a single database batch. Returns null when another run of
 * the same job still holds the lock. A ttl of 0 runs without a lock (used for Telegram commands).
 */
export async function runJob(
  env: Env,
  name: JobName,
  ttlMs: number,
  body: (ctx: Ctx) => Promise<void>,
  now: number = Date.now(),
): Promise<Ctx | null> {
  const db = new CountingDb(env.DB, Math.max(8, num(env.D1_QUERY_LIMIT, 45)));
  const kv = await Kv.load(db);
  const cfg = buildConfig(env, kv);
  db.limit = Math.max(8, cfg.limits.dbQueries);
  const owner = ttlMs > 0 ? await acquireLock(db, name, ttlMs, now) : 'unlocked';
  if (!owner) return null;

  const budget = new Budget(cfg.limits.subrequests);
  budget.clock = () => now;
  // Hosts that answered "429 too many requests" (or are down, or used up a free quota) stay paused between runs:
  // kv key cool:<host> = "<resume time>:<pause length>" plus ":outage" or ":quota" when it was not a rate limit.
  for (const key of kv.keys()) {
    if (!key.startsWith('cool:')) continue;
    const [untilText, lengthText, kindText] = (kv.get(key) ?? '').split(':');
    const until = Number(untilText);
    const length = Number(lengthText);
    if (!Number.isFinite(until) || now - until > COOLDOWN_STREAK_MS) {
      kv.del(key); // the pause is long over and the streak is forgotten
      continue;
    }
    const host = key.slice(5);
    if (until > now) budget.cooldowns.set(host, until);
    if (kindText === 'outage' || kindText === 'quota') budget.pauseKinds.set(host, kindText);
    if (Number.isFinite(length) && length > 0) {
      budget.pauseLengths.set(host, length);
      if (until <= now) budget.cooldowns.set(host, until); // kept so that a new 429 can see the streak
    }
  }
  budget.onCooldown = (host, until, ms, kind) => kv.set(`cool:${host}`, kind === 'rate_limit' ? `${until}:${ms}` : `${until}:${ms}:${kind}`);
  budget.onRecovered = (host) => kv.del(`cool:${host}`);
  const ctx: Ctx = { env, job: name, db, kv, cfg, budget, now, rpc: buildRpc(env, budget), out: new Outbox(), notes: [] };
  const started = Date.now();
  let failure: string | null = null;
  try {
    await body(ctx);
  } catch (error) {
    failure = errMsg(error);
    if (error instanceof BudgetExceeded) note(ctx, `stopped early: ${failure}`);
    else {
      note(ctx, `${name} failed: ${failure}`);
      alertOnce(ctx, `${name}-error`, `⚠️ خطا در اجرای <b>${name}</b>:\n<code>${failure.slice(0, 300).replace(/[<>&]/g, '')}</code>`, 3_600_000);
    }
  } finally {
    db.allow(SEND_RESERVE);
    try {
      const sendError = await ctx.out.flush(env, kv, new Budget(SEND_RESERVE));
      if (sendError) note(ctx, sendError);
      kv.set(`run:${name}:at`, String(now));
      kv.set(`run:${name}:err`, ctx.notes.join(' | ').slice(0, 600));
      // statistics change on every run; the every-minute job records them only every 10th minute (fewer D1 writes)
      if (name !== 'monitor' || Math.floor(now / 60_000) % 10 === 0 || ctx.notes.length > 0) {
        kv.set(`run:${name}:stats`, `${Date.now() - started} ms · ${budget.used} requests · ${db.used} queries`);
      }
      kv.pruneDays(now);
      const writes = kv.statements(db, now);
      if (ttlMs > 0) writes.push(stmt(db, 'DELETE FROM locks WHERE name = ? AND owner = ?', name, owner));
      if (writes.length > 0) await db.batch(writes);
    } catch (error) {
      note(ctx, `final write failed: ${errMsg(error)}`);
    }
    console.log(
      JSON.stringify({ job: name, ms: Date.now() - started, subrequests: budget.used, d1: db.used, notes: ctx.notes }),
    );
  }
  return ctx;
}
