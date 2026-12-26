// SQD's Portal: an archive of BSC's event logs. The public one needs no key. One request covers what takes an RPC node
// hundreds of eth_getLogs calls, so /scan uses it for whatever the node cannot read (docs/API_NOTES.md).
// Free and shared: 20 requests per 10 s, little bandwidth, "429" / "529" = try again shortly; SQD offers it for
// exploration and development, not as a guaranteed service. API: https://docs.sqd.dev/en/portal/evm/api
//
// The answer is one JSON line per block, in order. One answer may stop early: the next request starts after its last block.
// The lines are read as they arrive, so what came before a time limit is kept.

import type { Log } from '../chain/rpc.ts';
import { USER_AGENT, hostOf, parseRetryAfter, type Budget } from '../http.ts';
import { errMsg, lc, timing } from '../util.ts';

export const PORTAL_URL = 'https://portal.sqd.dev/datasets/binance-mainnet';
/** The Portal refuses a query over 256 KiB: this many wallet addresses fit in two topic filters. */
export const MAX_PORTAL_WALLETS = 1500;

export interface Portal {
  url: string;
  key?: string;
}

/** LOGS_PORTAL_URL = another Portal (a paid one or your own), or "off" to use only the RPC node. LOGS_PORTAL_KEY = its API key. */
export function portalFrom(env: { LOGS_PORTAL_URL?: string; LOGS_PORTAL_KEY?: string }): Portal | null {
  const set = env.LOGS_PORTAL_URL?.trim();
  if (set === 'off') return null;
  const key = env.LOGS_PORTAL_KEY?.trim();
  return { url: (set || PORTAL_URL).replace(/\/+$/, ''), ...(key ? { key } : {}) };
}

export interface PortalFilter {
  address?: string[];
  topic0?: string[];
  topic1?: string[];
  topic2?: string[];
  transactionLogs?: boolean; // also return every other log of the transactions that matched
}

export interface PortalQuery {
  from: number;
  to: number;
  filters: PortalFilter[];
  deadline: number; // Date.now() at which reading stops
  maxRequests: number;
  maxLogs: number;
}

export interface PortalLogs {
  logs: Log[];
  toBlock: number; // every block from `from` up to this one was read (from - 1 = none)
  complete: boolean;
  requests: number;
  capped?: boolean; // stopped because there are more logs than can be processed
  error?: string;
}

const RETRIES = 6; // "too many requests" / "no capacity" in a row before giving up
const PAUSE_MS = 2500;
const MAX_PAUSE_MS = 15_000; // the shared Portal usually asks for 10 s // a longer announced pause is not worth waiting for inside a command
const IDLE_MS = 20_000; // an answer that stops arriving

class BadAnswer extends Error {}

/** Adds one line (= one whole block) of an answer. */
function addBlock(out: PortalLogs, line: string): void {
  let block: any;
  try {
    block = JSON.parse(line);
  } catch {
    throw new BadAnswer('unreadable answer from the Portal');
  }
  const number = block?.header?.number;
  if (!Number.isInteger(number) || number <= out.toBlock) throw new BadAnswer('unexpected answer from the Portal');
  const logs = (block.logs ?? []).map((log: any): Log => {
    if (typeof log?.address !== 'string' || !Array.isArray(log.topics) || typeof log.transactionHash !== 'string' || !Number.isInteger(log.logIndex)) {
      throw new BadAnswer('unexpected log from the Portal');
    }
    return {
      address: lc(log.address),
      topics: log.topics.map((t: unknown) => lc(String(t))),
      data: String(log.data ?? '0x'),
      blockNumber: '0x' + number.toString(16),
      transactionHash: lc(log.transactionHash),
      logIndex: '0x' + log.logIndex.toString(16),
    };
  });
  for (const log of logs) out.logs.push(log);
  out.toBlock = number; // what was read so far is usable even if a later line is not
}

/** Never throws: what could be read is returned, with `error` saying why the rest is missing. */
export async function readPortalLogs(budget: Budget, portal: Portal, q: PortalQuery): Promise<PortalLogs> {
  const out: PortalLogs = { logs: [], toBlock: q.from - 1, complete: false, requests: 0 };
  const host = hostOf(portal.url);
  const fields = { block: { number: true }, log: { address: true, topics: true, data: true, logIndex: true, transactionHash: true } };
  const headers = { 'content-type': 'application/json', 'user-agent': USER_AGENT, ...(portal.key ? { 'x-api-key': portal.key } : {}) };
  let failures = 0;
  const retries = budget.limit > 100 ? RETRIES : 1; // a run with few requests (Workers free plan) cannot spend them on waiting
  while (out.toBlock < q.to && out.requests < q.maxRequests && Date.now() < q.deadline && out.logs.length < q.maxLogs && budget.remaining > 0) {
    budget.take();
    out.requests += 1;
    const before = out.toBlock;
    const stop = new AbortController();
    const total = setTimeout(() => stop.abort(), Math.max(1, q.deadline - Date.now()));
    let idle = setTimeout(() => stop.abort(), IDLE_MS);
    try {
      const response = await fetch(`${portal.url}/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type: 'evm', fromBlock: out.toBlock + 1, toBlock: q.to, fields, logs: q.filters }),
        signal: stop.signal,
      });
      if (response.status === 204) {
        out.error = 'the Portal does not have these blocks yet';
        break;
      }
      if (!response.ok) {
        out.error = `HTTP ${response.status} from ${host}`;
        const passing = response.status === 429 || response.status === 503 || response.status === 529;
        const wait = parseRetryAfter(response.headers.get('retry-after'), Date.now()) ?? PAUSE_MS;
        if (!passing || ++failures > retries || wait > MAX_PAUSE_MS || Date.now() + wait >= q.deadline) break;
        await timing.sleep(wait);
        continue;
      }
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      while (out.logs.length < q.maxLogs) {
        const { done, value } = await reader.read();
        clearTimeout(idle);
        idle = setTimeout(() => stop.abort(), IDLE_MS);
        text += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
        let end: number;
        while ((end = text.indexOf('\n')) >= 0 && out.logs.length < q.maxLogs) {
          const line = text.slice(0, end);
          text = text.slice(end + 1);
          if (line.trim()) addBlock(out, line);
        }
        if (done) break;
      }
      if (out.logs.length >= q.maxLogs) await reader.cancel().catch(() => {});
      failures = 0;
      delete out.error;
      if (out.toBlock === before) break; // nothing came: the block is above the newest one the Portal has
    } catch (error) {
      out.error = Date.now() >= q.deadline ? 'the time of this scan ran out' : stop.signal.aborted ? `${host} stopped answering` : error instanceof BadAnswer ? error.message : `request to ${host} failed (${errMsg(error).slice(0, 80)})`;
      if (error instanceof BadAnswer) break;
      // a connection that broke after giving something is continued; one that gave nothing is tried once more
      if (out.toBlock === before && ++failures > 1) break;
    } finally {
      clearTimeout(total);
      clearTimeout(idle);
    }
  }
  out.complete = out.toBlock >= q.to;
  if (out.complete) delete out.error;
  else if (out.logs.length >= q.maxLogs) out.capped = true;
  return out;
}
