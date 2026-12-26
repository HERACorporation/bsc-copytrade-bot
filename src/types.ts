// Shared types. D1 is described structurally so no Cloudflare type package is needed.

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: { changes?: number; last_row_id?: number; [k: string]: unknown };
}

export interface D1Stmt {
  bind(...values: unknown[]): D1Stmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Like {
  prepare(sql: string): D1Stmt;
  batch(statements: D1Stmt[]): Promise<D1Result[]>;
}

export interface Env {
  DB: D1Like;
  // secrets
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  BSC_RPC_URL?: string; // one URL or several separated by commas
  BSC_RPC_BACKUP_URL?: string; // backup nodes for simple reads (comma separated); empty = two free public nodes, "off" = none
  LOGS_PORTAL_URL?: string; // log archive used by /scan with dates; empty = the free public SQD Portal, "off" = only the RPC node
  LOGS_PORTAL_KEY?: string; // API key of a paid or own Portal
  MOBULA_API_KEY?: string;
  DEXTOOLS_API_KEY?: string;
  DEXPAPRIKA_API_KEY?: string; // optional free key from console.dexpaprika.com: its allowance is per key, not per (shared) IP
  DEXTOOLS_PLAN?: string; // trial | standard | advanced | partner
  PRIVATE_KEY?: string; // the wallet can also be given in Telegram with /setkey
  DB_PERSISTENT?: string; // set by the Railway wrapper: '0' = the database is lost at the next deploy
  TX_RPC_URL?: string; // optional private / MEV-protected RPC used only to send transactions
  // vars (wrangler.toml)
  TRADE_MODE?: string;
  BUY_AMOUNT_BNB?: string;
  MAX_OPEN_POSITIONS?: string;
  MAX_DAILY_BUY_BNB?: string;
  DAILY_LOSS_LIMIT_BNB?: string;
  SLIPPAGE_PCT?: string;
  MAX_GAS_GWEI?: string;
  TZ_OFFSET_MIN?: string;
  SUBREQUEST_LIMIT?: string;
  D1_QUERY_LIMIT?: string;
  SCAN_TIME_LIMIT_SEC?: string; // how long /scan may work (22 s on Workers; the Railway wrapper sets 180)
}

export interface TokenMarket {
  address: string; // lower case
  symbol: string;
  name: string;
  pairAddress: string;
  dexId: string;
  labels: string[];
  quoteAddress: string;
  priceUsd: number;
  priceNative: number;
  liquidityUsd: number;
  volume: { m5: number; h1: number; h6: number; h24: number };
  change: { m5: number; h1: number; h6: number; h24: number };
  txnsH1: { buys: number; sells: number };
  pairCreatedAt: number | null; // ms
  marketCapUsd: number | null;
  allPairs: string[]; // every pool of this token, used to exclude pools from holder maths
}

export interface SecurityVerdict {
  ok: boolean;
  reasons: string[];
  warnings: string[];
  buyTaxPct: number;
  sellTaxPct: number;
  creatorAddress: string | null;
}

export interface WalletMetrics {
  winRate: number; // 0..1
  closedTokens: number;
  bigWins: number; // tokens closed with +50% or more
  realizedPnlUsd: number;
  roi: number; // realised PnL / bought volume (of closed tokens)
  activeDays: number;
  profitableDayRatio: number; // 0..1
  winStreak: number; // longest run of consecutive winning tokens
  tradesPerActiveDay: number;
  medianHoldMin: number | null;
  holdSamples: number;
  mevShare: number; // 0..1
  topWinShare: number; // share of all profit coming from the single best token
  walletAgeDays: number;
  lastTradeAt: number | null;
  tradeCount: number;
  labels: string[];
}
