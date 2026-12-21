import { stmt } from '../db.ts';
import { DAY_MS } from '../util.ts';
import type { Ctx } from './ctx.ts';

/** Deletes old rows so the database stays small. Runs at most once an hour (inside the 10-minute cycle). */
export async function housekeeping(ctx: Ctx): Promise<void> {
  if (ctx.now - ctx.kv.num('housekeeping:at', 0) < 3_600_000) return;
  ctx.kv.set('housekeeping:at', String(ctx.now));
  const n = ctx.now;
  await ctx.db.batch([
    stmt(ctx.db, `DELETE FROM signals WHERE created_at < ? AND state != 'pending'`, n - 14 * DAY_MS),
    stmt(ctx.db, `DELETE FROM signals WHERE created_at < ?`, n - 2 * DAY_MS), // a pending signal this old is dead
    stmt(ctx.db, `DELETE FROM tokens WHERE status IN ('rejected', 'signal') AND last_checked_at < ?`, n - 7 * DAY_MS),
    stmt(ctx.db, `DELETE FROM tokens WHERE status = 'passed' AND last_checked_at < ?`, n - 60 * DAY_MS),
    stmt(ctx.db, `DELETE FROM wallet_hits WHERE seen_at < ?`, n - 60 * DAY_MS),
    stmt(ctx.db, `DELETE FROM wallet_tokens WHERE last_seen_at < ?`, n - 90 * DAY_MS),
    stmt(ctx.db, `DELETE FROM token_hygiene WHERE checked_at < ?`, n - 90 * DAY_MS),
    stmt(ctx.db, `DELETE FROM wallets WHERE status = 'rejected' AND analyzed_at < ?`, n - 30 * DAY_MS),
    stmt(ctx.db, `DELETE FROM positions WHERE status = 'closed' AND closed_at < ?`, n - 90 * DAY_MS),
    stmt(ctx.db, `DELETE FROM locks WHERE expires_at < ?`, n - 3_600_000),
  ]);
}
