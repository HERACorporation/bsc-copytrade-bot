import { addressToTopic, topicToAddress } from '../chain/abi.ts';
import { BURN_ADDRESSES, PANCAKE_V2_ROUTER, QUOTE_TOKENS, STABLES, TRANSFER_TOPIC, WBNB } from '../chain/constants.ts';
import type { Log, LogFilter, Rpc } from '../chain/rpc.ts';
import { BudgetExceeded, type Budget } from '../http.ts';
import type { PoolTrade } from '../sources/geckoterminal.ts';
import type { Trader } from '../sources/mobula.ts';
import { MAX_PORTAL_WALLETS, readPortalLogs, type Portal, type PortalFilter } from '../sources/portal.ts';
import { errMsg, lc } from '../util.ts';

// WHO TRADED A TOKEN, and how much each one made on it, without a paid service (used by /scan).
//
// Every swap moves the token into or out of one of its pools and the quote coin (WBNB or a stable coin) the other way. So the
// token's transfers plus the quote coins' transfers in and out of the pools tell, for every transaction, who bought or sold
// how much for how much, whatever router, aggregator or Telegram bot the swap went through.

export type TokenTrade = Omit<PoolTrade, 'id'>;

const amountOf = (data: string): bigint => {
  try {
    return data && data !== '0x' ? BigInt(data.slice(0, 66)) : 0n;
  } catch {
    return 0n;
  }
};

export interface TradeContext {
  token: string;
  pools: ReadonlySet<string>;
  decimals: number;
  bnbUsd: number | null; // null = trades against WBNB cannot be priced and are left out
  timeOf: (block: number) => number;
}

/** One trade per transaction from the token's transfer logs and the quote coins moved in and out of its pools. */
export function tradesFromLogs(tokenLogs: Log[], quoteLogs: Log[], c: TradeContext): TokenTrade[] {
  // USD value of the quote coin each transaction moved into the pools (negative = out of them)
  const quoteUsd = new Map<string, number>();
  const seen = new Set<string>();
  for (const log of quoteLogs) {
    if (log.removed || log.topics.length !== 3 || log.topics[0] !== TRANSFER_TOPIC) continue;
    const key = `${log.transactionHash}:${log.logIndex}`;
    if (seen.has(key)) continue; // a pool-to-pool transfer is returned by both filters
    seen.add(key);
    const coin = lc(log.address);
    const rate = STABLES.has(coin) ? 1 : coin === WBNB ? c.bnbUsd : null;
    if (rate === null || !(rate > 0)) continue;
    const usd = (Number(amountOf(log.data)) / 1e18) * rate; // every quote coin on BSC has 18 decimals
    const delta = (c.pools.has(topicToAddress(log.topics[2]!)) ? usd : 0) - (c.pools.has(topicToAddress(log.topics[1]!)) ? usd : 0);
    if (delta !== 0) quoteUsd.set(log.transactionHash, (quoteUsd.get(log.transactionHash) ?? 0) + delta);
  }

  const txs = new Map<string, { block: number; net: Map<string, bigint> }>();
  for (const log of tokenLogs) {
    if (log.removed || log.topics.length !== 3 || log.topics[0] !== TRANSFER_TOPIC || lc(log.address) !== c.token) continue;
    let tx = txs.get(log.transactionHash);
    if (!tx) txs.set(log.transactionHash, (tx = { block: Number(BigInt(log.blockNumber)), net: new Map() }));
    const amount = amountOf(log.data);
    const from = topicToAddress(log.topics[1]!);
    const to = topicToAddress(log.topics[2]!);
    tx.net.set(from, (tx.net.get(from) ?? 0n) - amount);
    tx.net.set(to, (tx.net.get(to) ?? 0n) + amount);
  }

  const scale = 10 ** c.decimals;
  const out: TokenTrade[] = [];
  for (const [hash, { block, net }] of txs) {
    let pools = 0n;
    for (const pool of c.pools) pools += net.get(pool) ?? 0n;
    const quote = quoteUsd.get(hash) ?? 0;
    // A buy takes tokens out of the pools and puts the quote coin in; a sell is the opposite. Adding or removing liquidity
    // moves both the same way, and arbitrage between two pools of the token leaves them unchanged: neither is a trade.
    const side = pools < 0n && quote > 0 ? 'buy' : pools > 0n && quote < 0 ? 'sell' : null;
    if (!side) continue;
    // the trader is whoever ended up with the most (buy) or gave the most (sell); routers in between net out to zero
    let wallet = '';
    let best = 0n;
    for (const [address, delta] of net) {
      const size = side === 'buy' ? delta : -delta;
      if (size <= best || c.pools.has(address) || address === c.token || address === PANCAKE_V2_ROUTER || BURN_ADDRESSES.has(address)) continue;
      best = size;
      wallet = address;
    }
    if (!wallet) continue;
    let share = Number(best) / Number(side === 'buy' ? -pools : pools);
    // with a transfer tax the buyer receives less than the pool sent out, but he still paid the whole price
    if (side === 'buy' && share >= 0.5) share = 1;
    const usd = Math.abs(quote) * Math.min(1, share);
    if (usd < 1) continue;
    out.push({ wallet, side, tokens: Number(best) / scale, usd, block, time: c.timeOf(block), tx: lc(hash) });
  }
  return out;
}

// ------------------------------------------------------------------ reading the logs

/** Block ranges tried for eth_getLogs, widest first: nodes allow very different sizes (free plans 100 to 10,000). */
export const LOG_RANGES = [5000, 2000, 500];
const PARALLEL = 4; // Workers allow six open connections
const MAX_LOGS = 30_000; // more than this cannot be processed in time

export interface PoolHistory {
  tokenLogs: Log[];
  quoteLogs: Log[];
  fromBlock: number; // the oldest block read (head + 1 = nothing)
  toBlock: number; // the newest block read (floor - 1 = nothing)
  complete: boolean; // reached the other end: the floor, or the head when reading forward
  range: number; // the block range the node accepted (0 = none)
  requests: number;
  error?: string;
  capped?: boolean; // stopped because there are more transfers than can be processed
}

export interface HistoryOptions {
  token: string;
  pools: string[];
  head: number;
  floor: number; // the block to reach (about where the first pool was created)
  maxRequests: number;
  deadline: number; // Date.now() after which no new request is started
  forward?: boolean; // read from the floor up to the head instead of from the head down to the floor
  range?: number; // the block range an earlier read found the node to accept
  maxLogs?: number;
}

/**
 * Reads the pool transfers from one end of [floor, head] (the head, or the floor when `forward`), so that whatever is read is
 * one continuous stretch from that end. A range the node refuses is retried with a smaller one.
 */
export async function readPoolHistory(rpc: Rpc, o: HistoryOptions): Promise<PoolHistory> {
  const pools = o.pools.map(addressToTopic);
  const quotes = [...QUOTE_TOKENS];
  const filters = (fromBlock: number, toBlock: number): LogFilter[] => [
    { fromBlock, toBlock, address: [o.token], topics: [TRANSFER_TOPIC] },
    { fromBlock, toBlock, address: quotes, topics: [TRANSFER_TOPIC, null, pools] },
    { fromBlock, toBlock, address: quotes, topics: [TRANSFER_TOPIC, pools, null] },
  ];
  const out: PoolHistory = { tokenLogs: [], quoteLogs: [], fromBlock: o.head + 1, toBlock: o.floor - 1, complete: false, range: 0, requests: 0 };
  let failure = '';
  const read = async ([from, to]: [number, number]): Promise<Log[][] | null> => {
    try {
      const [token, into, outOf] = await rpc.getLogsBatch(filters(from, to));
      if (token && into && outOf) return [token, into, outOf];
      failure = 'the node refused the log request';
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      failure = errMsg(error);
    }
    return null;
  };

  let size = Math.max(0, LOG_RANGES.indexOf(o.range ?? 0));
  let cursor = o.forward ? o.floor : o.head; // the next block to read
  const left = (): boolean => (o.forward ? cursor <= o.head : cursor >= o.floor);
  const next = (): [number, number] => {
    const width = LOG_RANGES[size]!;
    const range: [number, number] = o.forward ? [cursor, Math.min(o.head, cursor + width - 1)] : [Math.max(o.floor, cursor - width + 1, 0), cursor];
    cursor = o.forward ? range[1] + 1 : range[0] - 1;
    return range;
  };
  try {
    while (left() && out.requests < o.maxRequests && Date.now() < o.deadline && out.tokenLogs.length + out.quoteLogs.length < (o.maxLogs ?? MAX_LOGS)) {
      // the first request goes alone (it finds the range the node accepts), then several at once
      const width = out.range === 0 ? 1 : PARALLEL;
      const group: [number, number][] = [];
      while (group.length < width && left() && out.requests + group.length < o.maxRequests) group.push(next());
      out.requests += group.length;
      const answers = await Promise.all(group.map(read));
      const broken = answers.indexOf(null);
      for (let i = 0; i < (broken < 0 ? answers.length : broken); i++) {
        const [token, into, outOf] = answers[i]!;
        out.tokenLogs = out.tokenLogs.concat(token!);
        out.quoteLogs = out.quoteLogs.concat(into!, outOf!);
        out.fromBlock = Math.min(out.fromBlock, group[i]![0]);
        out.toBlock = Math.max(out.toBlock, group[i]![1]);
        out.range = LOG_RANGES[size]!;
      }
      if (broken < 0) continue;
      if (size === LOG_RANGES.length - 1) break;
      size += 1; // too wide or too busy: go on with a smaller range from the first block that is missing
      cursor = group[broken]![o.forward ? 0 : 1];
    }
  } catch (error) {
    if (!(error instanceof BudgetExceeded)) throw error;
    failure = errMsg(error);
  }
  out.complete = o.forward ? out.toBlock >= o.head : out.fromBlock <= o.floor;
  if (!out.complete && failure) out.error = failure.slice(0, 160);
  if (!out.complete && out.tokenLogs.length + out.quoteLogs.length >= (o.maxLogs ?? MAX_LOGS)) out.capped = true;
  return out;
}

// ------------------------------------------------------------------ reading forward, the log archive first

export interface ForwardOptions extends HistoryOptions {
  /** only the transactions in which one of these sent or received the token (the archive can filter this, a node cannot) */
  wallets?: string[];
}

function archiveFilters(o: ForwardOptions): PortalFilter[] {
  const address = [o.token];
  const topic0 = [TRANSFER_TOPIC];
  if (o.wallets && o.wallets.length <= MAX_PORTAL_WALLETS) {
    const wallets = o.wallets.map(addressToTopic);
    // transactionLogs: the whole transaction comes back, with the money that moved in or out of the pool
    return [{ address, topic0, topic1: wallets, transactionLogs: true }, { address, topic0, topic2: wallets, transactionLogs: true }];
  }
  const pools = o.pools.map(addressToTopic);
  const quotes = [...QUOTE_TOKENS];
  return [{ address, topic0 }, { address: quotes, topic0, topic2: pools }, { address: quotes, topic0, topic1: pools }];
}

/**
 * Reads [floor, head] from the floor up: the log archive first, then the node for the blocks after the last one the archive
 * gave. When the archive gives nothing, nothing is asked of the node here (toBlock < floor): the caller decides how to read.
 */
export async function readForward(rpc: Rpc, budget: Budget, portal: Portal, o: ForwardOptions): Promise<PoolHistory & { archiveError?: string }> {
  const maxLogs = o.maxLogs ?? MAX_LOGS;
  const got = await readPortalLogs(budget, portal, { from: o.floor, to: o.head, filters: archiveFilters(o), deadline: o.deadline, maxRequests: o.maxRequests, maxLogs });
  const out: PoolHistory & { archiveError?: string } = {
    tokenLogs: [], quoteLogs: [], fromBlock: o.floor, toBlock: got.toBlock, complete: got.toBlock >= o.head, range: o.range ?? 0,
    requests: got.requests, capped: got.capped, archiveError: got.error,
  };
  const seen = new Set<string>();
  for (const log of got.logs) {
    const key = `${log.transactionHash}:${log.logIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (log.address === o.token) out.tokenLogs.push(log);
    else if (QUOTE_TOKENS.has(log.address)) out.quoteLogs.push(log);
  }
  if (got.toBlock < o.floor || out.complete || out.capped || out.requests >= o.maxRequests) return out;
  const rest = await readPoolHistory(rpc, { ...o, floor: got.toBlock + 1, forward: true, maxRequests: o.maxRequests - out.requests, maxLogs: maxLogs - got.logs.length });
  out.tokenLogs = out.tokenLogs.concat(rest.tokenLogs);
  out.quoteLogs = out.quoteLogs.concat(rest.quoteLogs);
  out.toBlock = Math.max(out.toBlock, rest.toBlock);
  out.complete = out.toBlock >= o.head;
  out.requests += rest.requests;
  out.range = rest.range || out.range;
  out.capped = rest.capped;
  out.error = rest.error;
  return out;
}

// ------------------------------------------------------------------ the block at a given time

export interface BlockTime {
  block: number;
  time: number; // ms
}

/** How far from the asked time a block may be (ms). */
const TIME_TOLERANCE = 5000;

/**
 * The blocks at the given times. BSC has changed its block time several times, so each guess is checked against the block's
 * own timestamp and corrected. Every round is one batch request for all the times together (usually 2 or 3 rounds).
 */
export async function blocksAt(rpc: Rpc, times: number[], head: BlockTime, blockMs: number): Promise<BlockTime[]> {
  const clamp = (n: number, min: number, max: number): number => Math.max(min, Math.min(max, Math.round(n)));
  const search = times.map((target) => ({
    target,
    low: null as BlockTime | null, // the newest block seen that is older than the target
    high: head, // the oldest block seen that is not older than the target
    guess: clamp(head.block - (head.time - target) / blockMs, 1, head.block),
    found: target >= head.time ? head : (null as BlockTime | null),
  }));
  for (let round = 0; round < 16; round++) {
    const open = search.filter((s) => !s.found);
    if (open.length === 0) break;
    const blocks = await rpc.batch<{ timestamp?: string }>(open.map((s) => ({ method: 'eth_getBlockByNumber', params: ['0x' + s.guess.toString(16), false] })));
    open.forEach((s, i) => {
      const stamp = blocks[i]?.timestamp;
      if (!stamp) throw new Error('the RPC node did not return a block of that time');
      const at = { block: s.guess, time: Number(stamp) * 1000 };
      if (at.time >= s.target) s.high = at;
      else s.low = at;
      const min = s.low ? s.low.block + 1 : 1;
      if (Math.abs(at.time - s.target) <= TIME_TOLERANCE) s.found = at;
      else if (s.high.block <= min) s.found = s.high;
      else {
        const rate = s.low ? (s.high.time - s.low.time) / (s.high.block - s.low.block) : blockMs;
        const guess = Math.round(at.block + (s.target - at.time) / rate);
        // outside the known bounds, or a slow crawl: halve the distance instead
        s.guess = s.low && (guess < min || guess >= s.high.block || (round >= 6 && round % 2 === 0)) ? Math.floor((min + s.high.block) / 2) : clamp(guess, min, s.high.block - 1);
      }
    });
  }
  return search.map((s) => s.found ?? s.high);
}

/** The time of any block, on the straight lines between blocks whose time is known. */
export function timeline(anchors: BlockTime[], blockMs: number): (block: number) => number {
  const known = [...anchors].sort((a, b) => a.block - b.block).filter((a, i, all) => i === 0 || a.block > all[i - 1]!.block);
  return (block) => {
    const above = known.findIndex((a) => a.block >= block);
    if (above === 0) return known[0]!.time - (known[0]!.block - block) * blockMs;
    if (above < 0) return known[known.length - 1]!.time + (block - known[known.length - 1]!.block) * blockMs;
    const a = known[above - 1]!;
    const b = known[above]!;
    return a.time + ((block - a.block) * (b.time - a.time)) / (b.block - a.block);
  };
}

// ------------------------------------------------------------------ each wallet's result on the token

export interface WalletOnToken {
  wallet: string;
  buys: number;
  sells: number;
  boughtUsd: number;
  soldUsd: number;
  boughtTokens: number;
  soldTokens: number;
  /** average-cost accounting; tokens whose purchase was not seen are left out of the profit */
  realizedPnlUsd: number;
  peakTokens: number; // the most it held of what it bought
  firstBuyAt: number | null;
  firstBuyBlock: number | null;
  lastTradeAt: number;
  sameBlock: boolean; // bought and sold within one block: a sandwich / arbitrage bot
}

export function walletsOnToken(trades: TokenTrade[]): Map<string, WalletOnToken> {
  // oldest first; within one block the buy comes first
  const sorted = [...trades].sort((a, b) => a.block - b.block || a.time - b.time || (a.side === b.side ? 0 : a.side === 'buy' ? -1 : 1));
  const books = new Map<string, WalletOnToken & { qty: number; cost: number; buyBlocks: Set<number> }>();
  for (const t of sorted) {
    let w = books.get(t.wallet);
    if (!w) {
      w = {
        wallet: t.wallet, buys: 0, sells: 0, boughtUsd: 0, soldUsd: 0, boughtTokens: 0, soldTokens: 0, realizedPnlUsd: 0,
        peakTokens: 0, firstBuyAt: null, firstBuyBlock: null, lastTradeAt: t.time, sameBlock: false, qty: 0, cost: 0, buyBlocks: new Set(),
      };
      books.set(t.wallet, w);
    }
    w.lastTradeAt = t.time;
    if (t.side === 'buy') {
      w.buys += 1;
      w.boughtUsd += t.usd;
      w.boughtTokens += t.tokens;
      w.qty += t.tokens;
      w.cost += t.usd;
      w.peakTokens = Math.max(w.peakTokens, w.qty);
      w.firstBuyAt ??= t.time;
      w.firstBuyBlock ??= t.block;
      w.buyBlocks.add(t.block);
      continue;
    }
    w.sells += 1;
    w.soldUsd += t.usd;
    w.soldTokens += t.tokens;
    if (t.block > 0 && w.buyBlocks.has(t.block)) w.sameBlock = true;
    if (w.qty <= 0) continue; // the purchase is unknown
    const matched = Math.min(t.tokens, w.qty);
    const basis = w.cost * (matched / w.qty);
    w.realizedPnlUsd += t.usd * (matched / t.tokens) - basis;
    w.qty -= matched;
    w.cost -= basis;
  }
  return books;
}

/** A wallet that buys within this many blocks of the very first trade is a sniper bot (about 5 seconds). */
export const SNIPE_BLOCKS = 10;

export interface LabelContext {
  creator: string | null;
  /** block of the first trade ever; null when the history does not reach it (snipers cannot be told apart then) */
  launchBlock: number | null;
  supply: number | null; // total supply in token units
}

/** The same shape and labels as Mobula's traders, so that the same candidate rules apply to both sources. */
export function traderOf(w: WalletOnToken, c: LabelContext): Trader {
  const labels: string[] = [];
  if (w.wallet === c.creator) labels.push('dev');
  if (w.sameBlock) labels.push('bot');
  if (c.launchBlock !== null) {
    if (w.firstBuyBlock !== null && w.firstBuyBlock <= c.launchBlock + SNIPE_BLOCKS) labels.push('sniper');
    // sold much more than it ever bought from a pool: the tokens were handed to it (team, bundle or airdrop)
    if (w.soldTokens > w.boughtTokens * 1.1) labels.push('insider');
  }
  return {
    wallet: w.wallet,
    realizedPnlUsd: w.realizedPnlUsd,
    unrealizedPnlUsd: 0,
    buys: w.buys,
    sells: w.sells,
    volumeBuyUsd: w.boughtUsd,
    volumeSellUsd: w.soldUsd,
    avgBuyPriceUsd: w.boughtTokens > 0 ? w.boughtUsd / w.boughtTokens : 0,
    firstTradeAt: w.firstBuyAt,
    lastTradeAt: w.lastTradeAt,
    fundedAt: null,
    labels,
    percentOfSupply: c.supply && c.supply > 0 ? (100 * w.peakTokens) / c.supply : 0,
    tokenAmountUsd: 0,
  };
}
