import type { Filters } from '../config.ts';
import { BudgetExceeded, RateLimited } from '../http.ts';
import { makeDextools } from '../sources/dextools.ts';
import { paprikaPumping } from '../sources/dexpaprika.ts';
import { smartMoneyTokens } from '../sources/dextrading.ts';
import { trendingTokens } from '../sources/geckoterminal.ts';
import { fetchMarketsAny } from '../sources/markets.ts';
import type { D1Stmt, TokenMarket } from '../types.ts';
import { errMsg } from '../util.ts';
import { note, type Ctx } from './ctx.ts';
import { ageMinutes, worthChecking } from './tokenFilter.ts';
import { discoveryVerdictStmt, loadTokens, securityFor } from './tokens.ts';

export interface PassedToken {
  address: string;
  symbol: string;
  priceUsd: number;
  liquidityUsd: number;
  h1: number;
  h24: number;
  ageMin: number | null;
}

export interface DiscoveryResult {
  candidates: number; // addresses found by the sources
  withMarket: number; // of those, tokens DexScreener knows
  eligible: number; // passed the cheap market filters
  checked: number; // security checks done this cycle
  passed: PassedToken[];
  rejected: number;
  deferred: number; // eligible but left for the next cycle (limits)
}

/** How far above its pump threshold a token is (used to check the strongest pumps first). */
export function pumpStrength(m: TokenMarket, f: Filters): number {
  return Math.max(m.change.h1 / (f.PUMP_H1_PCT || 1), m.change.h6 / (f.PUMP_H6_PCT || 1), m.change.h24 / (f.PUMP_H24_PCT || 1));
}

/**
 * Stage 1. Finds tokens that pumped, are old enough, liquid, and pass the security checks.
 * Candidate sources: GeckoTerminal trending pools (free), DexTrading smart-money coins (free), DEXTools rankings
 * (when a key is set), and DexPaprika's pump filter when all of those come back empty.
 * Market data comes from DexScreener, with DexPaprika as the fallback (DexTrading has no price or liquidity).
 */
export async function discoverTokens(ctx: Ctx): Promise<DiscoveryResult> {
  const f = ctx.cfg.filters;
  const result: DiscoveryResult = { candidates: 0, withMarket: 0, eligible: 0, checked: 0, passed: [], rejected: 0, deferred: 0 };
  const dextools = makeDextools(ctx.env, ctx.budget, f);
  const addresses = new Set<string>();

  // GeckoTerminal, one window after another: the first HTTP 429 pauses the host, so the next windows cost nothing.
  for (const window of ['1h', '6h', '24h'] as const) {
    try {
      for (const address of await trendingTokens(ctx.budget, window)) addresses.add(address);
    } catch (error) {
      note(ctx, `GeckoTerminal ${window}: ${errMsg(error)}`);
      if (error instanceof RateLimited || error instanceof BudgetExceeded) break;
    }
  }
  if (dextools) {
    try {
      for (const address of await dextools.rankings()) addresses.add(address);
    } catch (error) {
      note(ctx, `DEXTools: ${errMsg(error)}`);
    }
  }
  if (f.DT_ENABLED > 0 && ctx.now - ctx.kv.num('dt:coins:at', 0) >= f.DT_COINS_EVERY_MIN * 60_000 && ctx.budget.remaining > 8) {
    try {
      for (const address of await smartMoneyTokens(ctx.budget, f.DT_COINS_LIMIT)) addresses.add(address);
      ctx.kv.set('dt:coins:at', String(ctx.now));
    } catch (error) {
      note(ctx, `DexTrading coins: ${errMsg(error)}`);
    }
  }
  if (addresses.size === 0 && f.MARKET_FALLBACK_MAX > 0 && ctx.budget.remaining > 8) {
    try {
      for (const address of await paprikaPumping(ctx.budget, f.MIN_LIQUIDITY_USD, f.MIN_VOLUME_H24_USD, 25, { key: ctx.env.DEXPAPRIKA_API_KEY })) addresses.add(address);
      if (addresses.size > 0) note(ctx, `candidates from DexPaprika (the other lists were empty): ${addresses.size}`);
    } catch (error) {
      note(ctx, `DexPaprika candidates: ${errMsg(error)}`);
    }
  }
  result.candidates = addresses.size;
  if (addresses.size === 0) return result;

  let markets: Map<string, TokenMarket>;
  try {
    const res = await fetchMarketsAny(ctx.budget, [...addresses], { fallbackMax: f.MARKET_FALLBACK_MAX, full: true, paprikaKey: ctx.env.DEXPAPRIKA_API_KEY });
    markets = res.markets;
    if (res.source === 'dexpaprika') {
      note(ctx, `market data from DexPaprika (DexScreener unavailable): ${markets.size} of ${addresses.size} tokens`);
      if ([...markets.values()].some((m) => m.labels.includes('nochange'))) note(ctx, 'DexPaprika sent no price-change fields: its tokens cannot pass the pump filter');
    }
  } catch (error) {
    note(ctx, `DexScreener: ${errMsg(error)}`);
    return result;
  }
  result.withMarket = markets.size;

  const eligible = [...markets.values()].filter((m) => worthChecking(m, f, ctx.now)).sort((a, b) => pumpStrength(b, f) - pumpStrength(a, f));
  result.eligible = eligible.length;
  if (eligible.length === 0) return result;

  const known = await loadTokens(ctx, eligible.map((m) => m.address));
  const fresh = eligible.filter((m) => {
    const row = known.get(m.address);
    const decided = row !== undefined && row.status !== 'signal';
    return !(decided && ctx.now - row.last_checked_at < f.TOKEN_RECHECK_MIN * 60_000);
  });
  const batch = fresh.slice(0, Math.max(1, f.MAX_TOKENS_PER_CYCLE));
  result.deferred = fresh.length - batch.length;

  const statements: D1Stmt[] = [];
  const perCheck = dextools ? 3 : 2; // GoPlus + honeypot.is (+ DEXTools audit)
  for (const m of batch) {
    if (ctx.budget.remaining < perCheck) {
      result.deferred += 1;
      continue;
    }
    try {
      const outcome = await securityFor(ctx, m, known.get(m.address));
      if (outcome.status === 'unavailable') {
        note(ctx, `security check unavailable for ${m.symbol}: ${outcome.verdict.reasons.join('; ')}`);
        result.deferred += 1;
        continue;
      }
      result.checked += 1;
      if (outcome.status === 'ok') {
        statements.push(discoveryVerdictStmt(ctx, m, 'passed', [], outcome));
        // a token that merely passed its periodic re-check is not "new" and is not announced again
        if (known.get(m.address)?.status === 'passed') continue;
        result.passed.push({
          address: m.address,
          symbol: m.symbol,
          priceUsd: m.priceUsd,
          liquidityUsd: m.liquidityUsd,
          h1: m.change.h1,
          h24: m.change.h24,
          ageMin: ageMinutes(m, ctx.now),
        });
      } else {
        statements.push(discoveryVerdictStmt(ctx, m, 'rejected', outcome.verdict.reasons, outcome));
        result.rejected += 1;
      }
    } catch (error) {
      note(ctx, `security check failed for ${m.symbol}: ${errMsg(error)}`);
      if ((error as Error).name === 'BudgetExceeded') break;
    }
  }
  if (statements.length > 0) await ctx.db.batch(statements);
  return result;
}
