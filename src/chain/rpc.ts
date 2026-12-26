import { Budget, fetchJson } from '../http.ts';

export class RpcError extends Error {
  readonly code: number;
  constructor(method: string, code: number, message: string) {
    super(`${method}: ${message}`);
    this.name = 'RpcError';
    this.code = code;
  }
}

export interface Log {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
  removed?: boolean;
}

export interface RpcTx {
  hash: string;
  from: string;
  to: string | null;
  value: string;
}

export interface Receipt {
  status: string;
  transactionHash: string;
  blockNumber: string;
  logs: Log[];
}

export interface TxCall {
  from?: string;
  to: string;
  data?: string;
  value?: bigint;
}

export interface LogFilter {
  fromBlock: number;
  toBlock: number;
  address?: string[];
  topics: (string | string[] | null)[];
}

const hex = (n: number | bigint): string => '0x' + n.toString(16);

function callObject(tx: TxCall): Record<string, string> {
  const out: Record<string, string> = { to: tx.to };
  if (tx.from) out.from = tx.from;
  if (tx.data) out.data = tx.data;
  if (tx.value !== undefined) out.value = hex(tx.value);
  return out;
}

/** JSON-RPC client with fail-over between the configured URLs. */
export class Rpc {
  private readonly urls: string[];
  private readonly budget: Budget;

  constructor(urls: string, budget: Budget) {
    this.urls = urls.split(',').map((u) => u.trim()).filter(Boolean);
    this.budget = budget;
  }

  async call<T = any>(method: string, params: unknown[] = []): Promise<T> {
    if (this.urls.length === 0) throw new Error('BSC_RPC_URL is not set');
    let lastError: unknown;
    for (const url of this.urls) {
      try {
        const json = await fetchJson<any>(this.budget, url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          retries: 0,
        });
        if (json.error) {
          const error = new RpcError(method, json.error.code, String(json.error.message));
          // A revert is an answer, not an outage: do not ask the next node.
          if (/revert|insufficient funds|nonce too low|already known/i.test(error.message)) throw error;
          lastError = error;
          continue;
        }
        return json.result as T;
      } catch (error) {
        if (error instanceof RpcError || (error as Error).name === 'BudgetExceeded') throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  /** Many calls in one HTTP request. Failed entries come back as null. */
  async batch<T = any>(calls: { method: string; params: unknown[] }[]): Promise<(T | null)[]> {
    if (calls.length === 0) return [];
    const body = JSON.stringify(calls.map((c, i) => ({ jsonrpc: '2.0', id: i, method: c.method, params: c.params })));
    let lastError: unknown;
    for (const url of this.urls) {
      try {
        const json = await fetchJson<any>(this.budget, url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          retries: 0,
        });
        if (!Array.isArray(json)) throw new Error('RPC node does not accept batch requests');
        const out: (T | null)[] = new Array(calls.length).fill(null);
        for (const item of json) {
          if (typeof item.id === 'number' && !item.error) out[item.id] = item.result as T;
        }
        return out;
      } catch (error) {
        if ((error as Error).name === 'BudgetExceeded') throw error;
        lastError = error;
      }
    }
    throw lastError ?? new Error('BSC_RPC_URL is not set');
  }

  async blockNumber(): Promise<number> {
    return Number(await this.call<string>('eth_blockNumber'));
  }

  getLogs(filter: LogFilter): Promise<Log[]> {
    return this.call<Log[]>('eth_getLogs', [{ ...filter, fromBlock: hex(filter.fromBlock), toBlock: hex(filter.toBlock) }]);
  }

  /** Several eth_getLogs filters in one HTTP request. Failed entries come back as null. */
  getLogsBatch(filters: LogFilter[]): Promise<(Log[] | null)[]> {
    return this.batch<Log[]>(
      filters.map((f) => ({ method: 'eth_getLogs', params: [{ ...f, fromBlock: hex(f.fromBlock), toBlock: hex(f.toBlock) }] })),
    );
  }

  /** Several eth_call in one HTTP request. A call that reverted or failed comes back as null. */
  ethCallBatch(txs: TxCall[]): Promise<(string | null)[]> {
    return this.batch<string>(txs.map((tx) => ({ method: 'eth_call', params: [callObject(tx), 'latest'] })));
  }

  getTransactions(hashes: string[]): Promise<(RpcTx | null)[]> {
    return this.batch<RpcTx>(hashes.map((h) => ({ method: 'eth_getTransactionByHash', params: [h] })));
  }

  getReceipts(hashes: string[]): Promise<(Receipt | null)[]> {
    return this.batch<Receipt>(hashes.map((h) => ({ method: 'eth_getTransactionReceipt', params: [h] })));
  }

  getReceipt(hash: string): Promise<Receipt | null> {
    return this.call<Receipt | null>('eth_getTransactionReceipt', [hash]);
  }

  getCodes(addresses: string[]): Promise<(string | null)[]> {
    return this.batch<string>(addresses.map((a) => ({ method: 'eth_getCode', params: [a, 'latest'] })));
  }

  ethCall(tx: TxCall): Promise<string> {
    return this.call<string>('eth_call', [callObject(tx), 'latest']);
  }

  async getBalance(address: string): Promise<bigint> {
    return BigInt(await this.call<string>('eth_getBalance', [address, 'latest']));
  }

  async gasPrice(): Promise<bigint> {
    return BigInt(await this.call<string>('eth_gasPrice'));
  }

  async estimateGas(tx: TxCall): Promise<bigint> {
    return BigInt(await this.call<string>('eth_estimateGas', [callObject(tx)]));
  }

  async nonce(address: string): Promise<number> {
    return Number(await this.call<string>('eth_getTransactionCount', [address, 'pending']));
  }

  sendRawTransaction(raw: string): Promise<string> {
    return this.call<string>('eth_sendRawTransaction', [raw]);
  }
}

/** Free public nodes without a key. They answer balances, nonces, code and blocks, but refuse eth_getLogs. */
export const BACKUP_RPC_URLS = 'https://bsc-dataseed.bnbchain.org,https://bsc-rpc.publicnode.com';

/**
 * For reads any node can answer: what the configured node does not answer (rate limit, refused batch, outage) is asked at
 * the backup nodes, one after the other. Not used for logs or for sending transactions.
 */
export class BackedRpc extends Rpc {
  readonly backups: Rpc[];

  /** backupUrls: comma separated; empty = the public nodes above; "off" = no backup */
  constructor(urls: string, budget: Budget, backupUrls?: string) {
    super(urls, budget);
    const set = backupUrls?.trim();
    this.backups = (set === 'off' ? '' : set || BACKUP_RPC_URLS).split(',').map((u) => u.trim()).filter(Boolean).map((u) => new Rpc(u, budget));
  }

  override async call<T = any>(method: string, params: unknown[] = []): Promise<T> {
    try {
      return await super.call<T>(method, params);
    } catch (error) {
      // a revert is an answer
      if ((error as Error).name === 'BudgetExceeded' || (error instanceof RpcError && /revert/i.test(error.message))) throw error;
      for (const node of this.backups) {
        try {
          return await node.call<T>(method, params);
        } catch (failed) {
          if ((failed as Error).name === 'BudgetExceeded') break;
        }
      }
      throw error; // the problem of the configured node is the one to report
    }
  }

  override async batch<T = any>(calls: { method: string; params: unknown[] }[]): Promise<(T | null)[]> {
    let out: (T | null)[] = new Array(calls.length).fill(null);
    let problem: unknown;
    try {
      out = await super.batch<T>(calls);
    } catch (error) {
      if ((error as Error).name === 'BudgetExceeded') throw error;
      problem = error;
    }
    for (const node of this.backups) {
      const missing = out.flatMap((value, i) => (value === null ? [i] : []));
      if (missing.length === 0) break;
      try {
        const answers = await node.batch<T>(missing.map((i) => calls[i]!));
        missing.forEach((i, k) => (out[i] = answers[k] ?? null));
      } catch (error) {
        // what is there already is kept
        if ((error as Error).name === 'BudgetExceeded') break;
      }
    }
    if (problem && out.every((value) => value === null)) throw problem;
    return out;
  }
}
