import { BudgetExceeded } from '../http.ts';
import type { Env } from '../types.ts';
import { errMsg } from '../util.ts';
import { alertOnce, note, runJob, type Ctx } from './ctx.ts';
import { discoverTokens } from './discovery.ts';
import { housekeeping } from './housekeeping.ts';
import { monitorWallets } from './monitor.ts';
import { managePositions } from './positions.ts';
import { maybeDailyReport, sendPeriodicReport, type CycleSummary } from './report.ts';
import { evaluateSignals } from './signals.ts';
import { syncDexWallets } from './dtWallets.ts';
import { runHygiene } from './walletHygiene.ts';
import { analyzeWallets, makeMobula, queueWalletsFromTokens } from './wallets.ts';

/** Runs one phase. A failing phase is noted (and reported once an hour) but never stops the phases after it. */
export async function phase<T>(ctx: Ctx, name: string, body: () => Promise<T>): Promise<T | undefined> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof BudgetExceeded) {
      note(ctx, `${name}: stopped, ${errMsg(error)}`);
    } else {
      note(ctx, `${name}: ${errMsg(error)}`);
      alertOnce(ctx, `phase-${name}`, `⚠️ مرحله‌ی <b>${name}</b> با خطا روبه‌رو شد:\n<code>${errMsg(error).slice(0, 250).replace(/[<>&]/g, '')}</code>`, 3_600_000);
    }
    return undefined;
  }
}

/** Every minute: new buys/sells of watched wallets, signal checks, prices and exits of open positions. */
export function runMonitor(env: Env, now: number = Date.now()): Promise<Ctx | null> {
  return runJob(
    env,
    'monitor',
    3 * 60_000,
    async (ctx) => {
      await phase(ctx, 'monitor', () => monitorWallets(ctx));
      await phase(ctx, 'signals', () => evaluateSignals(ctx));
      await phase(ctx, 'positions', () => managePositions(ctx));
    },
    now,
  );
}

/** Every 10 minutes: stage 1 (tokens), stage 2 (wallets), housekeeping and the report. */
export function runCycle(env: Env, now: number = Date.now()): Promise<Ctx | null> {
  return runJob(
    env,
    'cycle',
    8 * 60_000,
    async (ctx) => {
      const summary: CycleSummary = {};
      // manual mode copies only the chosen wallets: nothing is searched for, and no API quota is spent on it
      if (ctx.cfg.manual === null) {
        summary.discovery = await phase(ctx, 'discovery', () => discoverTokens(ctx));
        // DexTrading (free, no key) is the main source of wallets; Mobula is an optional extra when its key is set
        summary.dex = await phase(ctx, 'dextrading', () => syncDexWallets(ctx));
        const mobula = makeMobula(ctx);
        if (mobula) {
          summary.queued = await phase(ctx, 'wallet-queue', () => queueWalletsFromTokens(ctx, mobula));
          summary.analysis = await phase(ctx, 'wallet-analysis', () => analyzeWallets(ctx, mobula));
        } else if (ctx.cfg.filters.DT_ENABLED <= 0) {
          note(ctx, 'wallet discovery is off: DT_ENABLED is 0 and MOBULA_API_KEY is not set');
        }
        // the company a wallet keeps: its tokens are judged, wallets with scam tokens are dropped, quarantined wallets that are good are released
        await phase(ctx, 'wallet-hygiene', () => runHygiene(ctx));
      }
      await phase(ctx, 'housekeeping', () => housekeeping(ctx));
      await phase(ctx, 'report', async () => {
        await sendPeriodicReport(ctx, summary);
        await maybeDailyReport(ctx);
      });
    },
    now,
  );
}
