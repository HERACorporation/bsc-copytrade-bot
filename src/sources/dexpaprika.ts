import { IGNORED_TOKENS, QUOTE_TOKENS } from '../chain/constants.ts';
import { Budget, BudgetExceeded, HttpError, RateLimited, fetchJson } from '../http.ts';
import type { TokenMarket } from '../types.ts';
import { isAddress, lc, num } from '../util.ts';

// DexPaprika: free, used only when DexScreener refuses (HTTP 429 and the like).
// Limits (docs.dexpaprika.com/knowledge-base/rate-limits, read 2026-12-12):
//   no key        15 requests/min, 10,000 credits per IP over a rolling 30 days. On Cloudflare Workers many bots share one outgoing
//                 address, so this allowance can already be gone: the answer is then HTTP 402 (retrying does not help).
//   free API key  30 requests/min, 100,000 credits over a rolling 30 days, counted per KEY and not per IP (console.dexpaprika.com, no card).
// The key is sent as the ENTIRE Authorization header value ("api_..."), without a scheme word such as Bearer.
// On api.dexpaprika.com an unreadable key is silently ignored (the call is served as keyless), so the self test shows the x-api-plan header.
// The token answer {id, name, symbol, added_at, summary:{price_usd, fdv, liquidity_usd, "24h"|"6h"|"1h"|"5m":{volume_usd, buys, sells, last_price_usd_change}}}
// matches the docs' own example (SOL). /selftest compares CAKE with DexScreener.
const BASE = 'https://api.dexpaprika.com';
const NETWORK = 'bsc';

export interface PaprikaOptions {
  /** DexPaprika free API key (secret DEXPAPRIKA_API_KEY) */
  key?: string;
  /** true = report every failure instead of treating it as "unknown token" (used by /selftest) */
  strict?: boolean;
  /** receives each successful response (the self test reads the x-api-plan header from it) */
  observe?: (response: Response) => void;
}

const authHeaders = (key: string | undefined): Record<string, string> => (key ? { authorization: key } : {});

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

function windowOf(summary: Record<string, any>, key: string): { volume: number; change: number; buys: number; sells: number } {
  const w = isObj(summary[key]) ? summary[key] : {};
  return { volume: num(w.volume_usd), change: num(w.last_price_usd_change), buys: num(w.buys), sells: num(w.sells) };
}

const toMs = (value: unknown): number | null => {
  if (typeof value !== 'string') return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > 0 ? at : null;
};

/** Token details -> a TokenMarket without pool information (pair, dex and quote token stay empty). */
export function parseTokenDetails(json: unknown, address: string): TokenMarket | null {
  if (!isObj(json) || !isObj(json.summary)) return null;
  const s = json.summary;
  const priceUsd = num(s.price_usd);
  if (!(priceUsd > 0)) return null;
  // The docs list last_price_usd_change (percent) per window, but their JUP example omits it: say so instead of reading 0 % everywhere.
  const hasChange = ['5m', '1h', '6h', '24h'].some((key) => isObj(s[key]) && s[key].last_price_usd_change != null);
  const m5 = windowOf(s, '5m');
  const h1 = windowOf(s, '1h');
  const h6 = windowOf(s, '6h');
  const h24 = windowOf(s, '24h');
  return {
    address,
    symbol: String(json.symbol ?? '?').slice(0, 24),
    name: String(json.name ?? '').slice(0, 48),
    pairAddress: '',
    dexId: '',
    labels: hasChange ? ['dexpaprika'] : ['dexpaprika', 'nochange'],
    quoteAddress: '',
    priceUsd,
    priceNative: 0,
    liquidityUsd: num(s.liquidity_usd),
    volume: { m5: m5.volume, h1: h1.volume, h6: h6.volume, h24: h24.volume },
    change: { m5: m5.change, h1: h1.change, h6: h6.change, h24: h24.change },
    txnsH1: { buys: h1.buys, sells: h1.sells },
    pairCreatedAt: toMs(json.added_at),
    marketCapUsd: s.fdv != null && num(s.fdv) > 0 ? num(s.fdv) : null,
    allPairs: [],
  };
}

/** Adds pool information (pair address, dex, quote token, creation time) from a pools/search answer. */
export function applyPool(market: TokenMarket, json: unknown): TokenMarket {
  const pools = isObj(json) && Array.isArray(json.results) ? json.results : [];
  const mine = pools.filter((p) => isObj(p) && Array.isArray(p.tokens) && p.tokens.some((t: any) => lc(String(t?.id ?? '')) === market.address));
  if (mine.length === 0) return market;
  const quoteOf = (p: Record<string, any>): string => lc(String(p.tokens.find((t: any) => lc(String(t?.id ?? '')) !== market.address)?.id ?? ''));
  const best = mine.find((p) => QUOTE_TOKENS.has(quoteOf(p))) ?? mine[0]!;
  const dexId = String(best.dex_id ?? '');
  const labels = new Set(market.labels);
  if (/v3|infinity|v4/i.test(dexId)) labels.add('v3');
  else if (/v2/i.test(dexId)) labels.add('v2');
  const pair = lc(String(best.id ?? ''));
  return {
    ...market,
    pairAddress: isAddress(pair) ? pair : '',
    dexId: /pancake/i.test(dexId) ? 'pancakeswap' : dexId,
    labels: [...labels],
    quoteAddress: quoteOf(best),
    pairCreatedAt: toMs(best.created_at) ?? market.pairCreatedAt,
    allPairs: mine.map((p) => lc(String(p.id ?? ''))).filter(isAddress),
  };
}

/** One token: details (1 request) and, in "full" mode, its pools (1 more request). Null when DexPaprika does not know it. */
export async function paprikaMarket(budget: Budget, address: string, full: boolean, options: PaprikaOptions = {}): Promise<TokenMarket | null> {
  let market: TokenMarket | null;
  try {
    const json = await fetchJson<unknown>(budget, `${BASE}/networks/${NETWORK}/tokens/${address}`, {
      cooldown: true,
      retries: 0,
      headers: authHeaders(options.key),
      observe: options.observe,
    });
    market = parseTokenDetails(json, address);
    if (!market && options.strict) throw new Error('DexPaprika answered without summary.price_usd (did the format change?)');
  } catch (error) {
    if (error instanceof BudgetExceeded || error instanceof RateLimited) throw error;
    if (options.strict && !(error instanceof HttpError && error.status === 404)) throw error;
    return null; // unknown token (404) or a failure: treated as "no data"
  }
  if (!market || !full) return market;
  try {
    const pools = await fetchJson<unknown>(
      budget,
      `${BASE}/networks/${NETWORK}/pools/search?token_address=${address}&order_by=volume_usd_24h&sort=desc&limit=3`,
      { cooldown: true, retries: 0, headers: authHeaders(options.key) },
    );
    return applyPool(market, pools);
  } catch (error) {
    if (error instanceof BudgetExceeded || error instanceof RateLimited) throw error;
    return market; // price and liquidity are still useful without the pool
  }
}

/** The first `max` addresses, one after another. A rate limit ends the loop and keeps what was read. */
export async function paprikaMarkets(budget: Budget, addresses: string[], max: number, full: boolean, options: PaprikaOptions = {}): Promise<Map<string, TokenMarket>> {
  const out = new Map<string, TokenMarket>();
  for (const address of [...new Set(addresses.map(lc).filter(isAddress))].slice(0, Math.max(0, max))) {
    if (budget.remaining < (full ? 4 : 3)) break;
    try {
      const market = await paprikaMarket(budget, address, full, options);
      if (market) out.set(address, market);
    } catch (error) {
      if (error instanceof RateLimited) break;
      throw error;
    }
  }
  return out;
}

/** Candidate tokens that are pumping, found by DexPaprika's own pool filters (one request). */
export async function paprikaPumping(budget: Budget, minLiquidityUsd: number, minVolume24hUsd: number, limit = 25, options: PaprikaOptions = {}): Promise<string[]> {
  const query = new URLSearchParams({
    order_by: 'price_change_percentage_1h',
    sort: 'desc',
    limit: String(Math.min(50, limit)),
    liquidity_usd_min: String(Math.round(minLiquidityUsd)),
    volume_usd_24h_min: String(Math.round(minVolume24hUsd)),
  });
  const json = await fetchJson<unknown>(budget, `${BASE}/networks/${NETWORK}/pools/search?${query.toString()}`, { cooldown: true, retries: 0, headers: authHeaders(options.key) });
  const pools = isObj(json) && Array.isArray(json.results) ? json.results : [];
  const out = new Set<string>();
  for (const pool of pools) {
    if (!isObj(pool) || !Array.isArray(pool.tokens)) continue;
    for (const token of pool.tokens) {
      const id = lc(String(token?.id ?? ''));
      if (isAddress(id) && !IGNORED_TOKENS.has(id)) out.add(id);
    }
  }
  return [...out];
}
