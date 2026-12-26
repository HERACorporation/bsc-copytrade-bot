import { IGNORED_TOKENS } from '../chain/constants.ts';
import { Budget, fetchJson } from '../http.ts';
import { isAddress, lc, num } from '../util.ts';

const BASE = 'https://api.geckoterminal.com/api/v2';
const HEADERS = { accept: 'application/json;version=20230302' };

/** Base-token addresses of the pools in a GeckoTerminal list response. */
export function tokensFromPools(json: unknown): string[] {
  const rows = Array.isArray((json as any)?.data) ? (json as any).data : [];
  const out = new Set<string>();
  for (const row of rows) {
    const id = row?.relationships?.base_token?.data?.id;
    if (typeof id !== 'string') continue;
    const address = lc(id.replace(/^bsc_/i, ''));
    if (isAddress(address) && !IGNORED_TOKENS.has(address)) out.add(address);
  }
  return [...out];
}

export type TrendingWindow = '5m' | '1h' | '6h' | '24h';

/** Free, keyless (about 30 calls per minute). */
export async function trendingTokens(budget: Budget, duration: TrendingWindow): Promise<string[]> {
  const json = await fetchJson<unknown>(budget, `${BASE}/networks/bsc/trending_pools?duration=${duration}&page=1`, {
    headers: HEADERS,
    cooldown: true,
  });
  return tokensFromPools(json);
}

export async function newTokens(budget: Budget): Promise<string[]> {
  const json = await fetchJson<unknown>(budget, `${BASE}/networks/bsc/new_pools?page=1`, { headers: HEADERS, cooldown: true });
  return tokensFromPools(json);
}

export interface PoolTrade {
  id: string;
  wallet: string; // the address that signed the transaction
  side: 'buy' | 'sell';
  tokens: number;
  usd: number;
  block: number;
  time: number; // ms
  tx: string;
}

/** A pool's trades seen from `token`. The side comes from which way the token moved, whatever the pool calls its base token. */
export function tradesFromGecko(json: unknown, token: string): PoolTrade[] {
  const rows = Array.isArray((json as any)?.data) ? (json as any).data : [];
  const out: PoolTrade[] = [];
  for (const row of rows) {
    const a = row?.attributes;
    const to = lc(String(a?.to_token_address ?? ''));
    const from = lc(String(a?.from_token_address ?? ''));
    const side = to === token ? 'buy' : from === token ? 'sell' : a?.kind === 'buy' || a?.kind === 'sell' ? (a.kind as 'buy' | 'sell') : null;
    const wallet = lc(String(a?.tx_from_address ?? ''));
    const tx = lc(String(a?.tx_hash ?? ''));
    const tokens = num(side === 'buy' ? a?.to_token_amount : a?.from_token_amount);
    const usd = num(a?.volume_in_usd);
    const time = Date.parse(String(a?.block_timestamp ?? ''));
    if (!side || !isAddress(wallet) || !tx || !(tokens > 0) || !(usd > 0) || !Number.isFinite(time)) continue;
    out.push({ id: String(row.id ?? `${tx}:${out.length}`), wallet, side, tokens, usd, block: num(a?.block_number), time, tx });
  }
  return out;
}

/** The pool's trades of the last 24 hours (at most the newest 300). Free, keyless. */
export async function poolTrades(budget: Budget, pool: string, token: string, minUsd = 0): Promise<PoolTrade[]> {
  const query = `token=${token}${minUsd > 0 ? `&trade_volume_in_usd_greater_than=${minUsd}` : ''}`;
  const json = await fetchJson<unknown>(budget, `${BASE}/networks/bsc/pools/${pool}/trades?${query}`, { headers: HEADERS, cooldown: true, retries: 0 });
  return tradesFromGecko(json, token);
}
