import { Budget, BudgetExceeded } from '../http.ts';
import type { TokenMarket } from '../types.ts';
import { paprikaMarkets } from './dexpaprika.ts';
import { fetchMarkets } from './dexscreener.ts';

export interface MarketsResult {
  markets: Map<string, TokenMarket>;
  source: 'dexscreener' | 'dexpaprika';
  /**
   * true = DexScreener answered, so a token that is missing really has no pool.
   * false = the fallback answered for a few tokens only: a missing token proves nothing.
   */
  complete: boolean;
}

export interface MarketsOptions {
  /** how many tokens DexPaprika may be asked about when DexScreener fails (0 = no fallback) */
  fallbackMax: number;
  /** true = also read each token's pool (pair, dex, age): 2 requests per token instead of 1 */
  full: boolean;
  /** DexPaprika free API key (secret DEXPAPRIKA_API_KEY): its allowance is counted per key, not per shared IP */
  paprikaKey?: string;
}

/** Market data for tokens: DexScreener first, DexPaprika for the first few tokens when DexScreener fails. */
export async function fetchMarketsAny(budget: Budget, addresses: string[], options: MarketsOptions): Promise<MarketsResult> {
  try {
    return { markets: await fetchMarkets(budget, addresses), source: 'dexscreener', complete: true };
  } catch (first) {
    if (first instanceof BudgetExceeded || options.fallbackMax <= 0) throw first;
    let markets: Map<string, TokenMarket>;
    try {
      markets = await paprikaMarkets(budget, addresses, options.fallbackMax, options.full, { key: options.paprikaKey });
    } catch (second) {
      if (second instanceof BudgetExceeded) throw second;
      throw first;
    }
    if (markets.size === 0) throw first; // the fallback knew nothing: report the original failure
    return { markets, source: 'dexpaprika', complete: false };
  }
}
