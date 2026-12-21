// Row types of the database tables (see migrations/0001_init.sql and 0002_wallet_hygiene.sql).

import type { SecurityVerdict, TokenMarket } from '../types.ts';

export type PositionMode = 'paper' | 'live' | 'watch';
export type PositionStatus = 'opening' | 'open' | 'closing' | 'closed';

export interface PositionRow {
  id: number;
  token: string;
  symbol: string | null;
  leader: string;
  signal_id: number | null;
  mode: PositionMode;
  status: PositionStatus;
  entry_price_usd: number;
  peak_price_usd: number;
  last_price_usd: number;
  entry_liquidity_usd: number | null;
  size_bnb: number;
  bnb_usd: number | null;
  decimals: number | null;
  token_amount: string | null;
  buy_tax: number;
  sell_tax: number;
  leader_amount: string | null;
  leader_sold_fraction: number;
  buy_tx: string | null;
  approve_tx: string | null;
  sell_tx: string | null;
  tx_sent_at: number | null;
  proceeds_bnb: number | null;
  pnl_pct: number | null;
  pnl_bnb: number | null;
  close_reason: string | null;
  close_requested: string | null;
  sell_attempts: number;
  approve_attempts: number;
  missing_since: number | null;
  note: string | null;
  opened_at: number;
  closed_at: number | null;
}

export interface SignalRow {
  id: number;
  wallet: string;
  token: string;
  symbol: string | null;
  tx_hash: string;
  block: number;
  bought_at: number;
  leader_amount: string;
  spent_bnb: number;
  spent_stable_usd: number;
  spent_usd: number | null;
  leader_price_usd: number | null;
  price_usd: number | null;
  state: string; // pending | passed | rejected | expired | skipped
  reasons: string;
  attempts: number;
  created_at: number;
  evaluated_at: number | null;
}

export interface WalletRowFull {
  address: string;
  status: string;
  source: string;
  score: number;
  win_rate: number | null;
  realized_pnl_usd: number | null;
  roi: number | null;
  closed_tokens: number | null;
  big_wins: number | null;
  active_days: number | null;
  profitable_day_ratio: number | null;
  win_streak: number | null;
  median_hold_min: number | null;
  wallet_age_days: number | null;
  reasons: string;
  priority: number;
  attempts: number;
  funded_at: number | null;
  added_at: number;
  analyzed_at: number | null;
  next_check_at: number;
  // token hygiene (migrations/0002): hyg_state is null for a wallet that was followed before the check existed
  hyg_state: string | null;
  hyg_checked: number | null;
  hyg_clean: number | null;
  hyg_risky: number | null;
  hyg_scam: number | null;
  hyg_at: number | null;
}


/** Everything needed to open a position from an evaluated signal. */
export interface OpenRequest {
  signal: SignalRow;
  market: TokenMarket;
  security: SecurityVerdict;
  bnbUsd: number | null;
  decimals: number | null;
}
