import { decodeUint } from '../chain/abi.ts';
import { BLOCK_MS, BURN_ADDRESSES, IGNORED_TOKENS, PANCAKE_V2_ROUTER, QUOTE_TOKENS } from '../chain/constants.ts';
import type { Rpc } from '../chain/rpc.ts';
import type { Filters } from '../config.ts';
import { all, one, placeholders, stmt } from '../db.ts';
import { BudgetExceeded, RateLimited, fetchJson } from '../http.ts';
import { paprikaMarket } from '../sources/dexpaprika.ts';
import { parsePairs } from '../sources/dexscreener.ts';
import { traderReport, type DexTrader } from '../sources/dextrading.ts';
import { poolTrades } from '../sources/geckoterminal.ts';
import { portalFrom } from '../sources/portal.ts';
import { screenAddress } from '../sources/goplusAddress.ts';
import { CreditsExhausted, type Mobula, type Trader } from '../sources/mobula.ts';
import { checkSecurity, type SecurityResult } from '../sources/security.ts';
import type { D1Stmt, TokenMarket } from '../types.ts';
import { chunk, errMsg, isAddress, lc, num } from '../util.ts';
import { backedRpc, note, type Ctx } from './ctx.ts';
import type { ScanWindow } from './dates.ts';
import { closedCoins, hasMetrics, judgeCard } from './dexScore.ts';
import { SCREEN_TTL_MS, screenKey } from './dtWallets.ts';
import { bnbPrice, learnBnbUsd } from './ledger.ts';
import { checkMarket } from './tokenFilter.ts';
import { cacheSecurityStmt, poolSet } from './tokens.ts';
import { blocksAt, readForward, readPoolHistory, timeline, traderOf, tradesFromLogs, walletsOnToken, type BlockTime, type TokenTrade } from './tokenTrades.ts';
import { hygieneStmt, ledgerBuyStmt, ledgerVerdict, pendingStmt, vetTradeHistory, type HygieneStats } from './walletHygiene.ts';
import { computeWalletMetrics } from './walletMetrics.ts';
import { judgeWalletFacts, readWalletFacts, type WalletFacts } from './walletOnchain.ts';
import { BAD_LABELS, judgeWallet, selectCandidates, type Candidate } from './walletScore.ts';
import { makeMobula } from './wallets.ts';

// /scan <token>: the wallets that made money on one token, checked with the same filters as the automatic watchlist.
//
//   1. who traded it: Mobula (with a key), else the pool's swaps on the chain plus GeckoTerminal's latest trades
//   2. candidate filters (CANDIDATE_*), without dev, snipers, bots and wallets that got the tokens from outside the pool
//   3. the address itself (DT_ONCHAIN_CHECK, MIN/MAX_WALLET_TXS, MIN_WALLET_BNB)
//   4. the wallet's history: Mobula's trades (stage 2 filters) or the DexTrading report card (DT_* filters)
//   5. its tokens (WALLET_TOKEN_*) and the GoPlus address screen (DT_ADDRESS_SCREEN)
//
// Nothing is added to the watchlist by a scan; /scan_add does that.

export const SCAN_KEY = 'scan:last'; // kv: what /scan_add can add
export const SCAN_TTL_MS = 6 * 3_600_000; // older results are not added any more
export const MAX_SCAN_WALLETS = 30;
const DEXSCREENER = 'https://api.dexscreener.com';
const DEXTRADING_HOST = 'dextrading.com';
const MAX_LOG_POOLS = 6;
const MAX_LOG_REQUESTS = 600; // only a large budget (Railway, paid Workers) gets this far
const MAX_LOGS_LARGE = 200_000; // transfers of a busy token that a server can process (the default suits a Worker)
const MAX_CANDIDATE_POOL = 90; // candidates that get the address check (D1 allows 100 parameters)
const HEAD_SLACK_BLOCKS = 400; // about 3 minutes: the log archive trails the newest block a little

export interface PoolRef {
  id: string; // pool address, or the 32-byte id of a V4 / Infinity pool
  liquidityUsd: number;
  createdAt: number | null;
  quote: string;
}

export interface FoundToken {
  market: TokenMarket;
  pools: PoolRef[];
  viaPair: boolean; // a pool address was given
}

export type Exclusion = 'dev' | 'bot' | 'sniper' | 'insider' | 'label' | 'noRoundTrip' | 'lowPnl' | 'whale';
export type ScanStatus = 'valid' | 'rejected' | 'unverified' | 'unchecked' | 'watched' | 'muted' | 'removed';

export interface WalletStats {
  winRatePct: number | null;
  wins: number | null;
  losses: number | null;
  realizedPnlUsd: number | null;
  closedTokens: number | null;
  roiPct: number | null;
  medianHoldMin: number | null;
  bigWins: number | null;
  activeDays: number | null;
  winStreak: number | null;
  walletAgeDays: number | null;
  profitableDayRatio: number | null;
}

export interface ScanResult {
  wallet: string;
  status: ScanStatus;
  source: 'mobula' | 'dextrading' | null; // where the history came from
  score: number;
  reasons: string[];
  stats: WalletStats | null;
  pnlUsd: number; // on the scanned token
  boughtUsd: number;
  soldUsd: number;
  firstBuyAt: number | null;
  hygiene: 'ok' | 'pending' | null;
  hygStats: HygieneStats | null;
  screen: 'clean' | 'unscreened' | null;
}

export interface ScanData {
  mobula: boolean;
  chain: { hours: number; fromStart: boolean; trades: number; error?: string } | null;
  gecko: number; // trades that came from GeckoTerminal
  traders: number; // wallets that traded (with a window: that bought inside it)
  window?: WindowData;
}

export interface WindowData {
  from: number | null; // what was asked
  to: number | null;
  readFrom: number | null; // ms: the window was read back to this moment (null = nothing was read)
  complete: boolean; // the whole window was read
  readTo?: number; // ms: read from the start of the window, but only up to this moment
  capped?: boolean; // ... not, because it has too many trades
  archiveError?: string; // why the log archive did not give everything
  otherPools?: number; // pools that cannot be read from the chain (V4 / Infinity ids, other quote coins)
  sellsTo: number | null; // ms: the trades after the window were read up to here
  sellsComplete: boolean; // ... up to now
  beforeLaunch: boolean; // the window ends before the token had a pool
}

export interface ScanReport {
  token: string;
  viaPair: boolean;
  market: TokenMarket;
  security: SecurityResult | null;
  marketReasons: string[]; // why stage 1 would not take this token
  data: ScanData;
  excluded: Partial<Record<Exclusion, number>>;
  candidates: number;
  results: ScanResult[]; // valid ones first, best score first
  more: number; // candidates beyond the limit
}

export type ScanOutcome = { report: ScanReport } | { error: 'base' | 'unknown' };

// ------------------------------------------------------------------ the token

export function poolRefs(raw: unknown, token: string): PoolRef[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((p: any) => p?.chainId === 'bsc' && lc(String(p.baseToken?.address ?? '')) === token)
    .map((p: any) => ({
      id: lc(String(p.pairAddress ?? '')),
      liquidityUsd: num(p.liquidity?.usd),
      createdAt: typeof p.pairCreatedAt === 'number' && p.pairCreatedAt > 0 ? p.pairCreatedAt : null,
      quote: lc(String(p.quoteToken?.address ?? '')),
    }))
    .filter((p) => p.id.startsWith('0x'))
    .sort((a, b) => b.liquidityUsd - a.liquidityUsd);
}

async function lookup(ctx: Ctx, token: string): Promise<FoundToken | null> {
  try {
    const raw = await fetchJson<unknown>(ctx.budget, `${DEXSCREENER}/tokens/v1/bsc/${token}`, { cooldown: true });
    const market = parsePairs(raw, [token]).get(token);
    return market ? { market, pools: poolRefs(raw, token), viaPair: false } : null;
  } catch (error) {
    if (error instanceof BudgetExceeded) throw error;
    // DexScreener is not answering: DexPaprika knows the price, the liquidity and the main pool
    const market = await paprikaMarket(ctx.budget, token, true, { key: ctx.env.DEXPAPRIKA_API_KEY }).catch(() => null);
    if (!market) throw error;
    const main = { id: market.pairAddress, liquidityUsd: market.liquidityUsd, createdAt: market.pairCreatedAt, quote: market.quoteAddress };
    return { market, pools: market.pairAddress ? [main] : [], viaPair: false };
  }
}

/** The token behind an address: the token itself, or the token of a pool (chart links often carry the pool address). */
export async function findToken(ctx: Ctx, address: string): Promise<FoundToken | { error: 'base' | 'unknown' }> {
  if (IGNORED_TOKENS.has(address)) return { error: 'base' };
  const direct = await lookup(ctx, address);
  if (direct) return direct;
  try {
    const json = await fetchJson<any>(ctx.budget, `${DEXSCREENER}/latest/dex/pairs/bsc/${address}`, { cooldown: true });
    const pair = json?.pairs?.[0] ?? json?.pair;
    const base = lc(String(pair?.baseToken?.address ?? ''));
    const token = IGNORED_TOKENS.has(base) ? lc(String(pair?.quoteToken?.address ?? '')) : base;
    if (isAddress(token) && token !== address && !IGNORED_TOKENS.has(token)) {
      const found = await lookup(ctx, token);
      if (found) return { ...found, viaPair: true };
    }
  } catch (error) {
    if (error instanceof BudgetExceeded) throw error;
    note(ctx, `scan pair lookup: ${errMsg(error)}`);
  }
  return { error: 'unknown' };
}

// ------------------------------------------------------------------ who traded it

interface ChainFacts {
  head: number;
  decimals: number;
  supply: number | null;
  blockMs: number;
}

/** Head block, token decimals and supply, and the real block time (BSC has changed it several times). One batch request. */
async function chainFacts(rpc: Rpc, token: string): Promise<ChainFacts> {
  const head = await rpc.blockNumber();
  const older = Math.max(1, head - 20_000);
  const [d, s, now, then] = await rpc.batch<any>([
    { method: 'eth_call', params: [{ to: token, data: '0x313ce567' }, 'latest'] },
    { method: 'eth_call', params: [{ to: token, data: '0x18160ddd' }, 'latest'] },
    { method: 'eth_getBlockByNumber', params: ['0x' + head.toString(16), false] },
    { method: 'eth_getBlockByNumber', params: ['0x' + older.toString(16), false] },
  ]);
  const decimals = typeof d === 'string' && d !== '0x' ? Number(decodeUint(d)) : 18;
  const supply = typeof s === 'string' && s !== '0x' ? Number(decodeUint(s)) / 10 ** decimals : null;
  const measured = now?.timestamp && then?.timestamp && head > older ? ((Number(now.timestamp) - Number(then.timestamp)) * 1000) / (head - older) : 0;
  return { head, decimals, supply, blockMs: measured > 100 && measured < 5000 ? measured : BLOCK_MS };
}

interface FreeScan {
  found: FoundToken;
  creator: string | null;
  limit: number;
  logDeadline: number;
  window: ScanWindow | null;
}

/**
 * The free sources: the pools' swaps on the chain, and GeckoTerminal's latest trades for what the chain did not cover.
 * With a time window, the window is read first (it decides WHO is looked at), then the blocks after it (their later sells).
 */
async function freeTraders(ctx: Ctx, o: FreeScan): Promise<{ traders: Trader[]; data: ScanData }> {
  const { found, window } = o;
  const f = ctx.cfg.filters;
  const token = found.market.address;
  let trades: TokenTrade[] = [];
  let chain: ScanData['chain'] = null;
  let launchBlock: number | null = null;
  let supply: number | null = null;
  const info: WindowData | null = window && { from: window.from, to: window.to, readFrom: null, complete: false, sellsTo: null, sellsComplete: false, beforeLaunch: false };
  // the window as block numbers, once the chain has told them
  let blocks: { from: number; to: number } | null = null;
  const born = Math.min(...found.pools.map((p) => p.createdAt ?? Infinity), found.market.pairCreatedAt ?? Infinity);
  if (info && window && window.to !== null && window.to < born && Number.isFinite(born)) info.beforeLaunch = true;

  const pools = found.pools.filter((p) => isAddress(p.id) && QUOTE_TOKENS.has(p.quote)).slice(0, MAX_LOG_POOLS);
  if (ctx.rpc && pools.length > 0 && !info?.beforeLaunch) {
    try {
      // block numbers and times are simple reads: public nodes help when the configured one does not answer
      const reader = backedRpc(ctx.env, ctx.budget)!;
      const facts = await chainFacts(reader, token);
      supply = facts.supply;
      const head = { block: facts.head, time: ctx.now };
      // about the block of the first pool, with a margin for the estimate
      let floor = Number.isFinite(born) ? Math.max(0, facts.head - Math.ceil(((ctx.now - born) / facts.blockMs) * 1.05) - 200) : 0;
      let from = floor;
      let to = facts.head;
      const anchors: BlockTime[] = [head];
      if (window) {
        // the launch, the start and the end of the window, all looked up together
        const asked = [Number.isFinite(born) ? born - 60_000 : null, window.from, window.to];
        const at = await blocksAt(reader, asked.filter((t): t is number => t !== null), head, facts.blockMs);
        anchors.push(...at);
        const rest = [...at];
        const [launch, start, end] = asked.map((t) => (t === null ? null : rest.shift()!));
        if (launch) floor = launch.block;
        from = Math.max(floor, start?.block ?? floor);
        to = Math.min(facts.head, end?.block ?? facts.head);
        blocks = { from, to };
      }
      const timeOf = timeline(anchors, facts.blockMs);
      const bnbUsd = learnBnbUsd(ctx, [found.market]) ?? (await bnbPrice(ctx));
      // requests kept for the rest of the scan: GeckoTerminal, the address checks, the history and screen of each wallet
      const reserve = 4 + Math.ceil(Math.min(MAX_CANDIDATE_POOL, o.limit * 3) / 10) + o.limit * 2 + 3;
      const spare = ctx.budget.remaining - reserve;
      // a window the user asked for gets at least half of what is left, even if fewer wallets can be judged then
      const maxRequests = Math.max(0, Math.min(MAX_LOG_REQUESTS, window ? Math.max(spare, Math.floor(ctx.budget.remaining / 2)) : spare));
      const read = { token, pools: pools.map((p) => p.id), deadline: o.logDeadline, maxLogs: ctx.budget.limit > 100 ? MAX_LOGS_LARGE : undefined };
      // A date range is read from the free log archive (one request covers what takes the node hundreds), oldest first;
      // the node finishes what the archive did not give, and does it all when the archive is not there.
      let portal = window ? portalFrom(ctx.env) : null;
      let main = portal ? await readForward(ctx.rpc, ctx.budget, portal, { ...read, head: to, floor: from, maxRequests }) : null;
      let archiveError = main?.archiveError;
      let used = 0; // requests of this scan that went into reading the history
      if (!main || main.toBlock < from) {
        used = main?.requests ?? 0;
        portal = null; // not there now: not asked again in this scan
        main = await readPoolHistory(ctx.rpc, { ...read, head: to, floor: from, maxRequests: maxRequests - used });
      } else if (to === facts.head && main.toBlock >= facts.head - HEAD_SLACK_BLOCKS) main.complete = true;
      used += main.requests;
      let { tokenLogs, quoteLogs, error } = main;
      const known = { token, pools: new Set(pools.map((p) => p.id)), decimals: facts.decimals, bnbUsd, timeOf };
      let sellsTo = main.toBlock;
      if (window && to < facts.head && main.toBlock >= main.fromBlock && used < maxRequests) {
        // only the later trades of those who bought in the window matter
        const buyers = [...new Set(tradesFromLogs(tokenLogs, quoteLogs, known).filter((t) => t.side === 'buy').map((t) => t.wallet))];
        const rest = { ...read, head: facts.head, floor: to + 1, maxRequests: maxRequests - used, range: main.range };
        let after = portal && buyers.length > 0 ? await readForward(ctx.rpc, ctx.budget, portal, { ...rest, wallets: buyers }) : null;
        archiveError ??= after?.archiveError;
        if (buyers.length === 0 && main.complete) sellsTo = facts.head;
        else {
          if (!after || after.toBlock <= to) after = await readPoolHistory(ctx.rpc, { ...rest, forward: true });
          tokenLogs = tokenLogs.concat(after.tokenLogs);
          quoteLogs = quoteLogs.concat(after.quoteLogs);
          sellsTo = Math.max(to, after.toBlock);
          error ??= after.error;
        }
      }
      if (archiveError) note(ctx, `scan log archive: ${archiveError}`);
      trades = tradesFromLogs(tokenLogs, quoteLogs, known);
      // snipers can only be told apart when the history starts at the launch
      if (main.complete && from <= floor) launchBlock = trades.reduce<number | null>((min, t) => (min === null || t.block < min ? t.block : min), null);
      const hours = (Math.max(0, to - main.fromBlock + 1) * facts.blockMs) / 3_600_000;
      chain = { hours, fromStart: main.complete && from <= floor, trades: trades.length, error };
      if (info) {
        const read = main.toBlock >= main.fromBlock && main.fromBlock <= to;
        info.readFrom = read ? timeOf(main.fromBlock) : null;
        info.complete = main.complete;
        if (read && !main.complete && main.toBlock < to) info.readTo = timeOf(main.toBlock);
        info.capped = main.capped;
        info.archiveError = main.complete && sellsTo >= facts.head - HEAD_SLACK_BLOCKS ? undefined : archiveError;
        info.sellsTo = read ? timeOf(sellsTo) : null;
        info.otherPools = found.pools.length - pools.length;
        info.sellsComplete = main.complete && sellsTo >= facts.head - (portal ? HEAD_SLACK_BLOCKS : 0);
      }
    } catch (error) {
      note(ctx, `scan history: ${errMsg(error)}`);
      chain = { hours: 0, fromStart: false, trades: 0, error: errMsg(error) };
    }
  }

  let gecko = 0;
  // needed when the chain history is not whole, or some pools cannot be read from the chain (V4 / Infinity)
  const missing = info ? !info.sellsComplete : !chain?.fromStart;
  if (!info?.beforeLaunch && (missing || found.pools.length > pools.length)) {
    const sizes = [...new Set([0, Math.max(100, f.MIN_LEADER_BUY_USD)])]; // the second list reaches further back
    const answers = await Promise.allSettled(found.pools.slice(0, 2).flatMap((p) => sizes.map((min) => poolTrades(ctx.budget, p.id, token, min))));
    const onChain = new Set(trades.map((t) => t.tx));
    const seen = new Set<string>();
    for (const answer of answers) {
      if (answer.status === 'rejected') {
        note(ctx, `GeckoTerminal trades: ${errMsg(answer.reason)}`);
        continue;
      }
      for (const { id, ...trade } of answer.value) {
        if (seen.has(id) || onChain.has(trade.tx) || (window?.from != null && trade.time < window.from)) continue;
        seen.add(id);
        trades.push(trade);
        gecko += 1;
      }
    }
  }

  let wallets = [...walletsOnToken(trades).values()];
  if (window) {
    // only wallets that BOUGHT inside the window
    const inside = (t: TokenTrade): boolean =>
      blocks && t.block > 0 ? t.block >= blocks.from && t.block <= blocks.to : (window.from === null || t.time >= window.from) && (window.to === null || t.time <= window.to);
    const buyers = new Set(trades.filter((t) => t.side === 'buy' && inside(t)).map((t) => t.wallet));
    wallets = wallets.filter((w) => buyers.has(w.wallet));
  }
  const data: ScanData = { mobula: false, chain, gecko, traders: wallets.length, ...(info ? { window: info } : {}) };
  return { traders: wallets.map((w) => traderOf(w, { creator: o.creator, launchBlock, supply })), data };
}

async function findTraders(ctx: Ctx, o: FreeScan, mobula: Mobula | null): Promise<{ traders: Trader[]; data: ScanData }> {
  const { found, creator } = o;
  // Mobula's list of traders covers all time and has no dates, so a window is read from the chain
  if (!o.window && mobula && mobula.creditsLeft() >= 1) {
    try {
      const list = await mobula.tokenTraders(found.market.address, undefined, 500);
      if (list.length > 0) {
        const traders = list.map((t) => (t.wallet === creator ? { ...t, labels: [...t.labels, 'dev'] } : t));
        return { traders, data: { mobula: true, chain: null, gecko: 0, traders: new Set(list.map((t) => t.wallet)).size } };
      }
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      note(ctx, `Mobula traders: ${errMsg(error)}`);
    }
  }
  return freeTraders(ctx, o);
}

// ------------------------------------------------------------------ candidate filters

/** Why a trader is not a candidate (the rules of selectCandidates, plus bots), or null. */
export function exclusionOf(t: Trader, f: Filters, sellsUnseen = false): Exclusion | null {
  if (t.labels.includes('dev')) return 'dev';
  if (t.labels.includes('bot')) return 'bot';
  if (t.labels.includes('sniper')) return 'sniper';
  if (t.labels.includes('insider') || t.labels.includes('bundler')) return 'insider';
  if (t.labels.some((l) => BAD_LABELS.has(l))) return 'label';
  // a buyer without a sell is not judged on this token when the chain could not be read up to now: the sell may be in the gap
  if (!(sellsUnseen && t.buys >= 1 && t.sells < 1)) {
    if (t.buys < 1 || t.sells < 1) return 'noRoundTrip';
    if (t.realizedPnlUsd < f.CANDIDATE_MIN_PNL_USD) return 'lowPnl';
  }
  if (f.CANDIDATE_MAX_SUPPLY_PCT > 0 && t.percentOfSupply > f.CANDIDATE_MAX_SUPPLY_PCT) return 'whale';
  return null;
}

function filterCandidates(traders: Trader[], f: Filters, exclude: ReadonlySet<string>, sellsUnseen: boolean): { kept: Trader[]; excluded: Partial<Record<Exclusion, number>> } {
  const merged = new Map<string, Trader>();
  for (const t of traders) {
    const previous = merged.get(t.wallet);
    merged.set(t.wallet, previous ? { ...previous, labels: [...new Set([...previous.labels, ...t.labels])] } : t);
  }
  const kept: Trader[] = [];
  const excluded: Partial<Record<Exclusion, number>> = {};
  for (const t of merged.values()) {
    if (exclude.has(t.wallet) || BURN_ADDRESSES.has(t.wallet)) continue;
    const why = exclusionOf(t, f, sellsUnseen);
    if (why) excluded[why] = (excluded[why] ?? 0) + 1;
    else kept.push(t);
  }
  return { kept, excluded };
}

// ------------------------------------------------------------------ judging each candidate

const blank = (c: Candidate, status: ScanStatus): ScanResult => ({
  wallet: c.trader.wallet, status, source: null, score: 0, reasons: [], stats: null,
  pnlUsd: c.trader.realizedPnlUsd, boughtUsd: c.trader.volumeBuyUsd, soldUsd: c.trader.volumeSellUsd, firstBuyAt: c.trader.firstTradeAt,
  hygiene: null, hygStats: null, screen: null,
});

const cardStats = (c: DexTrader): WalletStats => ({
  winRatePct: c.winRatePct, wins: c.wins, losses: c.losses, realizedPnlUsd: c.profitTakenUsd, closedTokens: closedCoins(c), roiPct: c.roiPct,
  medianHoldMin: c.medianHoldMin, bigWins: c.returned2x, activeDays: null, winStreak: null, walletAgeDays: null, profitableDayRatio: null,
});

interface Judging {
  ctx: Ctx;
  deadline: number;
  statements: D1Stmt[];
  dexDown: string | null; // why DexTrading is not asked any more
  dexFailures: number;
  screenDown: boolean;
}

/** The last gate, as for every new wallet: GoPlus' record of the address. No answer = valid but "not screened". */
async function screened(j: Judging, r: ScanResult): Promise<ScanResult> {
  const { ctx } = j;
  const valid: ScanResult = { ...r, status: 'valid' };
  if (ctx.cfg.filters.DT_ADDRESS_SCREEN <= 0) return valid;
  if (ctx.now - ctx.kv.num(screenKey(r.wallet), 0) < SCREEN_TTL_MS) return { ...valid, screen: 'clean' };
  if (!j.screenDown && ctx.kv.num('scr:down', 0) <= ctx.now && ctx.budget.remaining >= 2) {
    try {
      const flags = await screenAddress(ctx.budget, r.wallet);
      if (flags.length > 0) return { ...r, status: 'rejected', reasons: flags.map((x) => `GoPlus: address ${x}`) };
      ctx.kv.set(screenKey(r.wallet), String(ctx.now));
      return { ...valid, screen: 'clean' };
    } catch (error) {
      j.screenDown = true;
      note(ctx, errMsg(error));
    }
  }
  return { ...valid, screen: 'unscreened' };
}

/** Stage 2 filters on the wallet's Mobula trade history, then the tokens it bought. */
async function judgeByMobula(j: Judging, mobula: Mobula, c: Candidate, pages: number): Promise<ScanResult> {
  const { ctx } = j;
  const f = ctx.cfg.filters;
  const fetched = await mobula.walletTrades(c.trader.wallet, f.WALLET_HISTORY_DAYS, pages);
  const m = computeWalletMetrics(fetched.trades, ctx.now, c.trader.fundedAt);
  let verdict = judgeWallet(m, f, ctx.now);
  const result: ScanResult = {
    ...blank(c, 'rejected'),
    source: 'mobula',
    score: verdict.score,
    stats: {
      winRatePct: m.winRate * 100, wins: null, losses: null, realizedPnlUsd: m.realizedPnlUsd, closedTokens: m.closedTokens, roiPct: m.roi * 100,
      medianHoldMin: m.medianHoldMin, bigWins: m.bigWins, activeDays: m.activeDays, winStreak: m.winStreak, walletAgeDays: m.walletAgeDays,
      profitableDayRatio: m.profitableDayRatio,
    },
  };
  if (verdict.ok && f.WALLET_TOKEN_CHECK > 0) {
    result.hygiene = 'pending';
    try {
      const check = await vetTradeHistory(ctx, c.trader.wallet, fetched.trades, j.statements);
      if (check.verdict.state === 'bad') verdict = { ok: false, score: verdict.score, reasons: check.verdict.reasons };
      result.hygiene = check.verdict.state === 'ok' ? 'ok' : 'pending';
      result.hygStats = check.stats;
    } catch (error) {
      note(ctx, `scan token check ${c.trader.wallet.slice(0, 8)}: ${errMsg(error)}`);
    }
  }
  return verdict.ok ? screened(j, result) : { ...result, reasons: verdict.reasons };
}

/** The DT_* filters on the wallet's DexTrading report card, then what is already known about its tokens. */
async function judgeByDexTrading(j: Judging, c: Candidate): Promise<ScanResult> {
  const { ctx } = j;
  const f = ctx.cfg.filters;
  const unverified = (why: string): ScanResult => ({ ...blank(c, 'unverified'), reasons: [why] });
  let card: DexTrader | null;
  try {
    // a short timeout of its own: one slow card must not cost the others their time, or pause DexTrading for the whole bot
    const timeoutMs = Math.max(3000, Math.min(12_000, j.deadline - Date.now()));
    card = await traderReport(ctx.budget, c.trader.wallet, ctx.now, { timeoutMs, retries: 0, cooldown: false });
  } catch (error) {
    if (error instanceof BudgetExceeded) return blank(c, 'unchecked');
    const message = errMsg(error);
    if (error instanceof RateLimited) {
      ctx.budget.cool(error.host, error.until, Math.max(60_000, error.until - ctx.now));
      j.dexDown = 'DexTrading is rate limited';
    } else if (!message.startsWith('DexTrading:') && ++j.dexFailures >= 3) j.dexDown = 'DexTrading is not answering';
    return unverified(`DexTrading did not give a report card (${message.slice(0, 100)})`);
  }
  j.dexFailures = 0;
  if (!card || !hasMetrics(card)) return unverified('DexTrading has no report card for this wallet');
  const verdict = judgeCard(card, f, ctx.now);
  const result: ScanResult = { ...blank(c, 'rejected'), source: 'dextrading', score: verdict.score, stats: cardStats(card) };
  if (!verdict.ok) return { ...result, reasons: verdict.reasons };
  if (f.WALLET_TOKEN_CHECK > 0) {
    const past = await ledgerVerdict(ctx, c.trader.wallet);
    if (past.verdict.state === 'bad') return { ...result, reasons: past.verdict.reasons };
    result.hygiene = past.verdict.state === 'ok' ? 'ok' : 'pending';
    result.hygStats = past.stats;
  }
  return screened(j, result);
}

/** Judges the candidates, Mobula's history first (one at a time: 1 request per second), else report cards, three at a time. */
async function judgeAll(j: Judging, picked: Candidate[], mobula: Mobula | null): Promise<ScanResult[]> {
  const f = j.ctx.cfg.filters;
  const results: ScanResult[] = [];
  let rest = picked;
  if (mobula) {
    const pages = Math.max(1, f.WALLET_MAX_PAGES);
    rest = [];
    for (const c of picked) {
      if (Date.now() >= j.deadline) results.push(blank(c, 'unchecked'));
      else if (j.ctx.budget.remaining < pages + 2 || mobula.creditsLeft() < pages) rest.push(c);
      else {
        try {
          results.push(await judgeByMobula(j, mobula, c, pages));
        } catch (error) {
          if (!(error instanceof BudgetExceeded || error instanceof CreditsExhausted)) note(j.ctx, `Mobula trades of ${c.trader.wallet.slice(0, 8)}: ${errMsg(error)}`);
          rest.push(c);
        }
      }
    }
  }
  for (const group of chunk(rest, 3)) {
    if (f.DT_ENABLED <= 0) {
      results.push(...group.map((c) => ({ ...blank(c, 'unverified'), reasons: ['DexTrading is off (DT_ENABLED = 0)'] })));
      continue;
    }
    if (Date.now() >= j.deadline - 3000 || j.ctx.budget.remaining < group.length + 1) {
      results.push(...group.map((c) => blank(c, 'unchecked')));
      continue;
    }
    if (!j.dexDown && j.ctx.budget.coolingUntil(DEXTRADING_HOST) > 0) j.dexDown = 'DexTrading is resting after an error';
    if (j.dexDown) {
      results.push(...group.map((c) => ({ ...blank(c, 'unverified'), reasons: [j.dexDown!] })));
      continue;
    }
    results.push(...(await Promise.all(group.map((c) => judgeByDexTrading(j, c)))));
  }
  return results;
}

/** The address itself: a contract, a throwaway, a bot-scale or a drained wallet is turned away before its history is asked. */
async function checkAddresses(ctx: Ctx, candidates: Candidate[]): Promise<{ passed: Candidate[]; failed: ScanResult[] }> {
  const f = ctx.cfg.filters;
  if (f.DT_ONCHAIN_CHECK <= 0 || !ctx.rpc || candidates.length === 0) return { passed: candidates, failed: [] };
  let facts = new Map<string, WalletFacts | null>();
  try {
    facts = await readWalletFacts(backedRpc(ctx.env, ctx.budget)!, candidates.map((c) => c.trader.wallet));
  } catch (error) {
    note(ctx, `scan address check: ${errMsg(error)}`);
  }
  const passed: Candidate[] = [];
  const failed: ScanResult[] = [];
  for (const c of candidates) {
    const fact = facts.get(c.trader.wallet);
    if (!fact) failed.push({ ...blank(c, 'unverified'), reasons: ['the RPC could not check the address'] });
    else {
      const reasons = judgeWalletFacts(fact, f);
      if (reasons.length > 0) failed.push({ ...blank(c, 'rejected'), reasons });
      else passed.push(c);
    }
  }
  return { passed, failed };
}

// ------------------------------------------------------------------ the scan

export async function scanToken(ctx: Ctx, address: string, limit: number, window: ScanWindow | null = null): Promise<ScanOutcome> {
  const started = Date.now();
  // on Cloudflare a command has 30 s after the answer to Telegram; the Railway wrapper sets a longer time
  const time = Math.max(8, num(ctx.env.SCAN_TIME_LIMIT_SEC, 22)) * 1000;
  const f = ctx.cfg.filters;
  const found = await findToken(ctx, address);
  if ('error' in found) return found;
  const { market } = found;
  const token = market.address;

  const statements: D1Stmt[] = [];
  let security: SecurityResult | null = null;
  try {
    security = await checkSecurity(ctx.budget, token, f, poolSet(market));
    const cache = cacheSecurityStmt(ctx, market, { ...security, cached: false, checkedAt: ctx.now }, null);
    if (cache) statements.push(cache);
  } catch (error) {
    note(ctx, `scan security: ${errMsg(error)}`);
  }

  const mobula = makeMobula(ctx);
  const logDeadline = started + time * (window ? 0.6 : 0.45);
  const { traders, data } = await findTraders(ctx, { found, creator: security?.verdict.creatorAddress ?? null, limit, logDeadline, window }, mobula);
  const exclude = new Set([token, PANCAKE_V2_ROUTER, ...poolSet(market), ...found.pools.map((p) => p.id)]);
  const { kept, excluded } = filterCandidates(traders, f, exclude, data.window !== undefined && !data.window.sellsComplete);
  const most = Math.min(MAX_CANDIDATE_POOL, limit * 3);
  // proven profit on this token first, then (only with unread sells) the biggest buyers
  const open = kept.filter((t) => t.sells < 1).sort((a, b) => b.volumeBuyUsd - a.volumeBuyUsd);
  const ranked = [...selectCandidates(kept, { ...f, CANDIDATE_MAX_PER_TOKEN: most }, exclude, new Set()), ...open.map((trader) => ({ trader, priority: 0 }))].slice(0, most);

  // wallets that are followed, muted or removed already are only listed
  const rows = ranked.length === 0 ? [] : await all<{ address: string; status: string }>(ctx.db, `SELECT address, status FROM wallets WHERE address IN (${placeholders(ranked.length)})`, ...ranked.map((c) => c.trader.wallet));
  const known = new Map(rows.map((r) => [r.address, r.status]));
  const listed: ScanResult[] = [];
  const unknown: Candidate[] = [];
  for (const c of ranked) {
    const status = known.get(c.trader.wallet);
    if (status === 'watching' || status === 'paused' || status === 'removed') listed.push(blank(c, status === 'watching' ? 'watched' : status === 'paused' ? 'muted' : 'removed'));
    else unknown.push(c);
  }

  const { passed, failed } = await checkAddresses(ctx, unknown);
  const picked = passed.slice(0, limit);
  const judged = await judgeAll({ ctx, deadline: started + time, statements, dexDown: null, dexFailures: 0, screenDown: false }, picked, mobula);
  const results = [...judged, ...failed, ...listed];
  const valid = results.filter((r) => r.status === 'valid').sort((a, b) => b.score - a.score);

  if (statements.length > 0) {
    try {
      await ctx.db.batch(statements);
    } catch (error) {
      note(ctx, `scan cache: ${errMsg(error)}`);
    }
  }
  saveScan(ctx, market, valid);

  return {
    report: {
      token,
      viaPair: found.viaPair,
      market,
      security,
      marketReasons: checkMarket(market, f, ctx.now, 'discovery'),
      data,
      excluded,
      candidates: kept.length,
      results: [...valid, ...results.filter((r) => r.status !== 'valid')],
      more: passed.length - picked.length,
    },
  };
}

// ------------------------------------------------------------------ /scan_add

export interface SavedWallet {
  wallet: string;
  source: 'mobula' | 'dextrading';
  score: number;
  stats: WalletStats;
  pnlUsd: number;
  firstBuyAt: number | null;
  hygiene: 'ok' | 'pending' | null;
  hygStats: HygieneStats | null;
}

export interface SavedScan {
  token: string;
  symbol: string;
  at: number;
  wallets: SavedWallet[]; // in the order of the report: /scan_add 1 is the first one
}

function saveScan(ctx: Ctx, market: TokenMarket, valid: ScanResult[]): void {
  const wallets: SavedWallet[] = valid.slice(0, MAX_SCAN_WALLETS).map((r) => ({
    wallet: r.wallet, source: r.source!, score: r.score, stats: r.stats!, pnlUsd: r.pnlUsd, firstBuyAt: r.firstBuyAt, hygiene: r.hygiene, hygStats: r.hygStats,
  }));
  const scan: SavedScan = { token: market.address, symbol: market.symbol, at: ctx.now, wallets };
  ctx.kv.set(SCAN_KEY, JSON.stringify(scan));
}

export function savedScan(ctx: Ctx): SavedScan | null {
  try {
    const scan = JSON.parse(ctx.kv.get(SCAN_KEY) ?? 'null') as SavedScan | null;
    return scan && Array.isArray(scan.wallets) ? scan : null;
  } catch {
    return null;
  }
}

function watchStmt(ctx: Ctx, w: SavedWallet): D1Stmt {
  const s = w.stats;
  return stmt(
    ctx.db,
    `INSERT INTO wallets (address, status, source, score, win_rate, realized_pnl_usd, roi, closed_tokens, big_wins, active_days,
       profitable_day_ratio, win_streak, median_hold_min, wallet_age_days, priority, added_at, analyzed_at, next_check_at)
     VALUES (?, 'watching', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(address) DO UPDATE SET status = 'watching', source = excluded.source, score = excluded.score,
       win_rate = excluded.win_rate, realized_pnl_usd = excluded.realized_pnl_usd, roi = excluded.roi,
       closed_tokens = excluded.closed_tokens, big_wins = excluded.big_wins, active_days = excluded.active_days,
       profitable_day_ratio = excluded.profitable_day_ratio, win_streak = excluded.win_streak,
       median_hold_min = excluded.median_hold_min, wallet_age_days = excluded.wallet_age_days, reasons = '[]',
       priority = excluded.priority, analyzed_at = excluded.analyzed_at, attempts = 0, next_check_at = 0
     WHERE wallets.status IN ('rejected', 'queued')`,
    w.wallet, w.source === 'mobula' ? 'discovery' : 'dextrading', w.score, s.winRatePct === null ? null : s.winRatePct / 100,
    s.realizedPnlUsd, s.roiPct === null ? null : s.roiPct / 100, s.closedTokens, s.bigWins, s.activeDays, s.profitableDayRatio,
    s.winStreak, s.medianHoldMin, s.walletAgeDays, w.score, ctx.now, ctx.now,
  );
}

export interface AddOutcome {
  added: string[];
  known: string[]; // already on the watchlist, muted, removed or added by hand
  full: string[]; // left out because the watchlist is full
}

/** Puts wallets of a scan on the watchlist, like the automatic sources do (re-checked later, tokens judged first). */
export async function addFromScan(ctx: Ctx, scan: SavedScan, picks: SavedWallet[]): Promise<AddOutcome> {
  const f = ctx.cfg.filters;
  const out: AddOutcome = { added: [], known: [], full: [] };
  if (picks.length === 0) return out;
  const rows = await all<{ address: string; status: string }>(ctx.db, `SELECT address, status FROM wallets WHERE address IN (${placeholders(picks.length)})`, ...picks.map((w) => w.wallet));
  const status = new Map(rows.map((r) => [r.address, r.status]));
  let watching = (await one<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM wallets WHERE status = 'watching'`))?.n ?? 0;
  const statements: D1Stmt[] = [];
  for (const w of picks) {
    const current = status.get(w.wallet);
    if (current && current !== 'rejected' && current !== 'queued') {
      out.known.push(w.wallet);
      continue;
    }
    if (f.MAX_WATCHED_WALLETS > 0 && watching >= f.MAX_WATCHED_WALLETS) {
      out.full.push(w.wallet);
      continue;
    }
    watching += 1;
    out.added.push(w.wallet);
    statements.push(
      watchStmt(ctx, w),
      stmt(ctx.db, 'INSERT OR REPLACE INTO wallet_hits (wallet, token, pnl_usd, first_trade_at, seen_at) VALUES (?, ?, ?, ?, ?)', w.wallet, scan.token, w.pnlUsd, w.firstBuyAt, ctx.now),
    );
    if (f.WALLET_TOKEN_CHECK > 0) {
      // the scanned token is one of the tokens it bought, and counts in the token check like the others
      statements.push(ledgerBuyStmt(ctx, w.wallet, scan.token, w.firstBuyAt ?? scan.at));
      statements.push(w.hygiene === 'ok' && w.hygStats ? hygieneStmt(ctx, w.wallet, 'ok', w.hygStats) : pendingStmt(ctx, w.wallet));
    }
  }
  if (statements.length > 0) await ctx.db.batch(statements);
  return out;
}
