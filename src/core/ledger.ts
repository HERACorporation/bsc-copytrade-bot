import { median, utcDay } from '../util.ts';
import { fromUnits } from '../chain/abi.ts';
import { USDT, WBNB } from '../chain/constants.ts';
import { ROUTER, decodeQuote, quoteCalldata } from '../chain/swap.ts';
import type { MoneyConfig } from '../config.ts';
import type { TokenMarket } from '../types.ts';
import type { Ctx } from './ctx.ts';

// Daily money counters live in the kv table under keys that end in :YYYY-MM-DD (old days are pruned).
// Counters are kept per mode so that paper trading never uses up the real limits.

const key = (prefix: string, mode: string, now: number): string => `${prefix}:${mode}:${utcDay(now)}`;

export const boughtToday = (ctx: Ctx, mode: string): number => ctx.kv.num(key('buy', mode, ctx.now));
export const lostToday = (ctx: Ctx, mode: string): number => ctx.kv.num(key('loss', mode, ctx.now));

// the same in dollars (at the price of each trade), for the limits set in dollars from Telegram
export const boughtTodayUsd = (ctx: Ctx, mode: string): number => ctx.kv.num(key('buyusd', mode, ctx.now));
export const lostTodayUsd = (ctx: Ctx, mode: string): number => ctx.kv.num(key('lossusd', mode, ctx.now));

export function recordBuy(ctx: Ctx, mode: string, bnb: number, usd: number | null = null): void {
  ctx.kv.incr(key('buy', mode, ctx.now), bnb);
  ctx.kv.incr(key('buyusd', mode, ctx.now), usd ?? bnb * ctx.kv.num('bnbusd', 0));
}

/** Adds to today's realised loss when a position closed below its cost. */
export function recordClose(ctx: Ctx, mode: string, pnlBnb: number, entryBnbUsd: number | null = null): void {
  if (pnlBnb >= 0) return;
  ctx.kv.incr(key('loss', mode, ctx.now), -pnlBnb);
  ctx.kv.incr(key('lossusd', mode, ctx.now), -pnlBnb * ctx.kv.num('bnbusd', entryBnbUsd ?? 0));
}

/** The reason a new position may not be opened with real/simulated money, or null when it may. */
export function limitReason(ctx: Ctx, mode: 'paper' | 'live', openCount: number, m: MoneyConfig = ctx.cfg.money): string | null {
  if (openCount >= m.maxOpen) return `به سقف پوزیشن‌های باز رسیده (${m.maxOpen})`;

  // A dollar limit is compared in dollars, so a moving BNB price cannot change how many buys fit in it.
  if (m.maxDailyBuyUsd !== null) {
    const buyUsd = m.buyUsd ?? m.buyBnb * ctx.kv.num('bnbusd', 0);
    if (boughtTodayUsd(ctx, mode) + buyUsd > m.maxDailyBuyUsd + 1e-6) return `به سقف خرید روزانه رسیده ($${m.maxDailyBuyUsd})`;
  } else if (boughtToday(ctx, mode) + m.buyBnb > m.maxDailyBuyBnb + 1e-9) return `به سقف خرید روزانه رسیده (${m.maxDailyBuyBnb} BNB)`;

  if (m.dailyLossLimitUsd !== null) {
    if (m.dailyLossLimitUsd > 0 && lostTodayUsd(ctx, mode) >= m.dailyLossLimitUsd - 1e-6) return `به سقف ضرر روزانه رسیده ($${m.dailyLossLimitUsd})`;
  } else if (m.dailyLossLimitBnb > 0 && lostToday(ctx, mode) >= m.dailyLossLimitBnb - 1e-9) return `به سقف ضرر روزانه رسیده (${m.dailyLossLimitBnb} BNB)`;
  return null;
}

/** The size of a buy as shown to the person. */
export const amountText = (m: MoneyConfig): string => (m.buyUsd === null ? `${m.buyBnb} BNB` : `$${m.buyUsd} (≈${Number(m.buyBnb.toFixed(5))} BNB)`);

/**
 * USD price of BNB, learned for free from WBNB-quoted pools (usd price / price in BNB) and remembered
 * for a few hours in case a run has no such pool.
 */
export function learnBnbUsd(ctx: Ctx, markets: Iterable<TokenMarket>): number | null {
  const samples: number[] = [];
  for (const m of markets) if (m.quoteAddress === WBNB && m.priceNative > 0 && m.priceUsd > 0) samples.push(m.priceUsd / m.priceNative);
  const fresh = median(samples);
  const cached = ctx.kv.num('bnbusd', 0);
  const at = ctx.kv.num('bnbusd:at', 0);
  if (fresh !== null && fresh > 0) {
    if (Math.abs(fresh / (cached || fresh) - 1) > 0.005 || ctx.now - at > 600_000) {
      ctx.kv.set('bnbusd', String(fresh));
      ctx.kv.set('bnbusd:at', String(ctx.now));
    }
    return fresh;
  }
  return cached > 0 && ctx.now - at < 6 * 3_600_000 ? cached : null;
}

/** USD price of BNB as the PancakeSwap router quotes it on the chain right now (WBNB -> USDT), or null. */
export async function quoteBnbUsd(ctx: Ctx): Promise<number | null> {
  if (!ctx.rpc) return null;
  try {
    const quote = decodeQuote(await ctx.rpc.ethCall({ to: ROUTER, data: quoteCalldata(10n ** 18n, [WBNB, USDT]) }));
    const price = quote === null ? 0 : fromUnits(quote, 18);
    if (!(price > 0)) return null;
    ctx.kv.set('bnbusd', String(price));
    ctx.kv.set('bnbusd:at', String(ctx.now));
    return price;
  } catch {
    return null;
  }
}

/** The remembered price, else one quote of the router. For display, estimates and paper trades. */
export async function bnbPrice(ctx: Ctx): Promise<number | null> {
  return learnBnbUsd(ctx, []) ?? (await quoteBnbUsd(ctx));
}
