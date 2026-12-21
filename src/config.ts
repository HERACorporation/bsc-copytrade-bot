import type { Kv } from './db.ts';
import type { Env } from './types.ts';
import { num, isAddress } from './util.ts';

// Every filter threshold. Each one can be changed live from Telegram with /set NAME VALUE.
// For "max" style limits, 0 switches the check off.
export const FILTER_DEFAULTS = {
  // stage 1: token discovery ("pumping" = any one of the three)
  PUMP_H1_PCT: 30,
  PUMP_H6_PCT: 80,
  PUMP_H24_PCT: 150,
  MIN_TOKEN_AGE_MIN: 60,
  MAX_TOKEN_AGE_DAYS: 30,
  MIN_LIQUIDITY_USD: 20_000,
  MIN_VOLUME_H24_USD: 50_000,
  MIN_TXNS_H1: 50,
  MIN_MCAP_USD: 50_000,
  MAX_MCAP_USD: 50_000_000,
  // buy signals from watched wallets
  SIGNAL_MIN_TOKEN_AGE_MIN: 20, // brand-new tokens are where most rugs happen
  SIGNAL_MIN_LIQUIDITY_USD: 20_000,
  SIGNAL_REQUIRE_PUMP: 0, // 1 = only copy tokens that already pumped (usually too late)
  MAX_CHASE_PCT: 20, // skip if price is already this far above the leader's entry (a copy always arrives a little late)
  MIN_LEADER_BUY_USD: 150, // a $20 "test buy" is not a conviction signal
  MAX_SIGNAL_DELAY_MIN: 10,
  NOTIFY_REJECTED: 0,
  // token security (applies to both stages)
  MAX_BUY_TAX_PCT: 10,
  MAX_SELL_TAX_PCT: 10,
  MAX_CREATOR_PCT: 10,
  MAX_OWNER_PCT: 10,
  MAX_TOP10_PCT: 50,
  MIN_LP_LOCKED_PCT: 80,
  MIN_HOLDERS: 100,
  TOKEN_RECHECK_MIN: 60, // how long a verdict is trusted before the token is checked again
  // stage 2: which traders of a pumped token become candidates
  CANDIDATE_MIN_PNL_USD: 300,
  CANDIDATE_MAX_SUPPLY_PCT: 5,
  CANDIDATE_MAX_PER_TOKEN: 8,
  // stage 2: what makes a wallet worth copying
  WALLET_HISTORY_DAYS: 90,
  WALLET_MAX_PAGES: 5, // 100 trades per page, 1 Mobula credit per page
  MIN_WALLET_AGE_DAYS: 30,
  MIN_CLOSED_TOKENS: 15,
  MAX_CLOSED_TOKENS: 400, // more closed coins than this in the window is a bot, not a person
  MIN_WIN_RATE_PCT: 58,
  MAX_WIN_RATE_PCT: 90, // above this the numbers are too good to be true (insider, bot or wash trading); 0 = off
  MIN_REALIZED_PNL_USD: 3000,
  MIN_ROI_PCT: 15,
  MIN_ACTIVE_DAYS: 10,
  MIN_PROFITABLE_DAY_PCT: 50,
  MIN_WIN_STREAK: 4,
  MAX_TRADES_PER_ACTIVE_DAY: 25,
  MIN_MEDIAN_HOLD_MIN: 10, // a copy arrives 1-3 minutes late: wallets that flip a coin faster than this cannot be copied
  MAX_MEV_SHARE_PCT: 10,
  MAX_INACTIVE_DAYS: 5,
  MIN_SCORE: 60,
  MAX_WATCHED_WALLETS: 20, // fewer, better wallets: every extra wallet is one more place for a scam or a bot to get in
  REEVAL_HOURS: 72,
  // stage 2 through DexTrading (free, no key): ranked BNB Chain traders and their report cards.
  // The card has no wallet age, streak or ROI, so it is judged on its own fields (win rate, profit, hold time, cautions...).
  DT_ENABLED: 1, // 0 = do not use DexTrading
  DT_PERIOD_DAYS: 30, // ranking window: 7 or 30 (only used when DT_BOTH_PERIODS is 0)
  DT_BOTH_PERIODS: 1, // 1 = read the 7-day AND the 30-day ranking (the server gives only 10 traders per list, so two windows double the candidates); 0 = only DT_PERIOD_DAYS
  DT_RANK_EVERY_MIN: 60, // how often the ranking is read
  DT_TRADERS_LIMIT: 10, // traders read per ranking call (the server allows 1-10)
  DT_MIN_CLOSED: 20, // wins + losses: fewer trades than this prove nothing
  DT_MIN_ALLIN_RATIO: 0.7, // profit with unsold coins must be this share of the profit taken (0 = off)
  DT_MAX_CAUTIONS: 1, // harmless warnings on the card (one lucky coin, unsold bags...). Red flags (own coins, fake numbers, too fast) always reject.
  DT_MAX_BEST_COIN_SHARE_PCT: 50, // share of the profit that may come from one coin (0 = off)
  DT_MAX_ZERO_COINS_PCT: 25, // share of the traded coins that went to zero (0 = off)
  DT_MAX_AVG_PROFIT_USD: 5000, // average profit per coin: far above this is a whale or an insider, not a person whose trades can be followed (0 = off)
  DT_REQUIRE_GOOD_PICK: 1, // 1 = only the verdict "good pick" passes ("copy with care" and "avoid" are rejected)
  DT_ALLOW_SWING: 1, // also read the ranking of swing traders (hours to days) next to day traders (minutes to hours)
  DT_ALLOW_SCALPER: 0, // 1 = also read and accept scalpers (seconds to minutes): they are bots in practice and cannot be copied
  DT_ALLOW_HOLDER: 0, // 1 = also read and accept holders (days+): their profit is mostly unrealised
  DT_ONCHAIN_CHECK: 1, // 1 = look at the wallet itself through the RPC before it is watched (smart contract, brand-new, bot-scale)
  DT_ADDRESS_SCREEN: 1, // 1 = ask GoPlus whether the address is known for scams (deployer of honeypots, phishing...) before it is watched; best effort: no answer = not screened yet
  MIN_WALLET_TXS: 60, // transactions the wallet ever sent: fewer = a fresh or throwaway wallet (0 = off)
  MAX_WALLET_TXS: 40_000, // more = a bot-scale wallet (0 = off)
  MIN_WALLET_BNB: 0.002, // BNB for gas: a wallet without any is drained (0 = off)
  DT_MIN_SCORE: 60,
  DT_RECHECK_PER_CYCLE: 2, // report-card re-checks of watched wallets per cycle
  DT_COINS_EVERY_MIN: 30, // how often the smart-money coin list feeds stage 1
  DT_COINS_LIMIT: 15,
  // wallet token hygiene: does the wallet keep company with scam tokens? The tokens a followed wallet buys are judged by their
  // contract flags (GoPlus): clean / risky (mintable, hidden owner, changeable tax ...) / scam (honeypot, owner can change balances ...).
  WALLET_TOKEN_CHECK: 1, // 0 = off
  WALLET_TOKEN_REQUIRE_PROOF: 1, // 1 = a new wallet is watched but NOT copied until enough of its tokens are judged and good; 0 = copied at once, dropped later if its tokens turn out bad
  WALLET_TOKEN_MIN_CHECKED: 6, // tokens that must be judged before the wallet gets a verdict (fewer = still "pending")
  WALLET_TOKEN_MIN_CLEAN_PCT: 65, // at least this share of the judged tokens must be clean (0 = off)
  WALLET_TOKEN_MIN_SAFE_PCT: 90, // at least this share must be free of scam-grade flags (100 = not a single scam token; 0 = off)
  WALLET_TOKEN_MAX_TOKENS: 25, // the wallet's most recent tokens that are judged
  WALLET_TOKEN_LOOKBACK_DAYS: 30, // tokens older than this are not counted
  // exits
  TAKE_PROFIT_PCT: 100,
  STOP_LOSS_PCT: 30,
  TRAIL_ACTIVATE_PCT: 50,
  TRAIL_PCT: 25,
  MAX_HOLD_HOURS: 24,
  LIQUIDITY_DROP_EXIT_PCT: 50,
  COPY_SELL_PCT: 50, // close our position once watched wallets sold this much
  // pace and budgets
  REPORT_EVERY_MIN: 10,
  DAILY_REPORT_HOUR: 9, // local hour (TZ_OFFSET_MIN)
  MOBULA_DAILY_CREDITS: 320, // free plan = 10,000 per month
  MAX_TOKENS_PER_CYCLE: 5,
  MAX_WALLETS_PER_CYCLE: 5,
  MARKET_FALLBACK_MAX: 4, // tokens DexPaprika may be asked about per run when DexScreener fails (0 = off)
  SECURITY_MIN_SOURCES: 2, // 1 = accept a token when only one of GoPlus / honeypot.is answers (less safe)
};

export type FilterKey = keyof typeof FILTER_DEFAULTS;
export type Filters = Record<FilterKey, number>;

export interface MoneyConfig {
  mode: 'paper' | 'live';
  buyBnb: number;
  maxOpen: number;
  maxDailyBuyBnb: number;
  dailyLossLimitBnb: number;
  slippagePct: number;
  maxGasGwei: number;
  gasReserveBnb: number;
  // amounts set from Telegram, in US dollars. null = not set: the BNB value above (server setting) applies
  buyUsd: number | null;
  maxDailyBuyUsd: number | null;
  dailyLossLimitUsd: number | null;
}

// Money settings that can also be changed from Telegram with /set NAME VALUE (private chat only).
export const MONEY_SETTINGS = {
  BUY_AMOUNT_USD: { field: 'buyUsd', min: 1, max: 10_000, whole: false },
  MAX_OPEN_POSITIONS: { field: 'maxOpen', min: 1, max: 25, whole: true },
  MAX_DAILY_BUY_USD: { field: 'maxDailyBuyUsd', min: 1, max: 100_000, whole: false },
  DAILY_LOSS_LIMIT_USD: { field: 'dailyLossLimitUsd', min: 0, max: 100_000, whole: false }, // 0 = off
} as const;

export type MoneyKey = keyof typeof MONEY_SETTINGS;
export type MoneyOverrides = Partial<Record<MoneyKey, number>>;

export const MONEY_KEY = 'money'; // kv: the amounts set from Telegram (JSON)
export const TRADE_MODE_KEY = 'trade_mode'; // kv: set by /confirm_live and /paper; wins over TRADE_MODE of the server

export const SAFETY_KEY = 'safety'; // kv: 'off' after /safety off: every buy of a followed wallet is copied, whatever the token
export const COPY_MODE_KEY = 'copy_mode'; // kv: 'manual' after /manual: only the wallets of MANUAL_KEY are copied, until /auto
export const MANUAL_KEY = 'manual_wallets'; // kv: JSON list of addresses
export const MAX_MANUAL_WALLETS = 10;

export const safetyOn = (kv: Kv): boolean => kv.get(SAFETY_KEY) !== 'off';

export function parseAddressList(raw: string | undefined): string[] {
  try {
    const list: unknown = JSON.parse(raw ?? '[]');
    return Array.isArray(list) ? list.filter((a): a is string => typeof a === 'string' && isAddress(a)) : [];
  } catch {
    return [];
  }
}

/** The wallets of manual mode, or null in automatic mode. An unreadable list stays manual and empty: never back to automatic by itself. */
export const manualWallets = (kv: Kv): string[] | null => (kv.get(COPY_MODE_KEY) === 'manual' ? parseAddressList(kv.get(MANUAL_KEY)) : null);

export function isMoneyKey(key: string): key is MoneyKey {
  return Object.prototype.hasOwnProperty.call(MONEY_SETTINGS, key);
}

export function validMoney(key: MoneyKey, value: unknown): value is number {
  const rule = MONEY_SETTINGS[key];
  return typeof value === 'number' && value >= rule.min && value <= rule.max && (!rule.whole || Number.isInteger(value));
}

export function parseMoneyOverrides(raw: string | undefined): MoneyOverrides {
  if (!raw) return {};
  try {
    const out: MoneyOverrides = {};
    for (const [key, value] of Object.entries(JSON.parse(raw) as Record<string, unknown>)) {
      if (isMoneyKey(key) && validMoney(key, value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export interface Limits {
  subrequests: number;
  dbQueries: number;
}

export interface Config {
  filters: Filters;
  money: MoneyConfig;
  limits: Limits;
  tzOffsetMin: number;
  safety: boolean; // false = no token checks before a copy (money limits and exits stay)
  manual: string[] | null; // the only wallets that are copied; null = the automatic watchlist
}

export function moneyFromEnv(env: Env): MoneyConfig {
  return {
    mode: env.TRADE_MODE === 'live' ? 'live' : 'paper',
    buyBnb: num(env.BUY_AMOUNT_BNB, 0.01),
    maxOpen: num(env.MAX_OPEN_POSITIONS, 5),
    maxDailyBuyBnb: num(env.MAX_DAILY_BUY_BNB, 0.05),
    dailyLossLimitBnb: num(env.DAILY_LOSS_LIMIT_BNB, 0.03),
    slippagePct: num(env.SLIPPAGE_PCT, 12),
    maxGasGwei: num(env.MAX_GAS_GWEI, 3),
    gasReserveBnb: 0.003,
    buyUsd: null,
    maxDailyBuyUsd: null,
    dailyLossLimitUsd: null,
  };
}

/** The server settings with everything that was changed from Telegram on top. */
export function moneyConfig(env: Env, kv: Kv): MoneyConfig {
  const money = moneyFromEnv(env);
  const mode = kv.get(TRADE_MODE_KEY);
  if (mode === 'live' || mode === 'paper') money.mode = mode;
  for (const [key, value] of Object.entries(parseMoneyOverrides(kv.get(MONEY_KEY)))) {
    money[MONEY_SETTINGS[key as MoneyKey].field] = value;
  }
  return money;
}

export const usesDollars = (m: MoneyConfig): boolean => m.buyUsd !== null || m.maxDailyBuyUsd !== null || m.dailyLossLimitUsd !== null;

/** The same settings with the dollar amounts turned into BNB at this price. null = dollar amounts are set but the price is unknown. */
export function moneyInBnb(m: MoneyConfig, bnbUsd: number | null): MoneyConfig | null {
  if (!usesDollars(m)) return m;
  if (bnbUsd === null || !(bnbUsd > 0)) return null;
  return {
    ...m,
    buyBnb: m.buyUsd === null ? m.buyBnb : m.buyUsd / bnbUsd,
    maxDailyBuyBnb: m.maxDailyBuyUsd === null ? m.maxDailyBuyBnb : m.maxDailyBuyUsd / bnbUsd,
    dailyLossLimitBnb: m.dailyLossLimitUsd === null ? m.dailyLossLimitBnb : m.dailyLossLimitUsd / bnbUsd,
  };
}

export function isFilterKey(key: string): key is FilterKey {
  return Object.prototype.hasOwnProperty.call(FILTER_DEFAULTS, key);
}

export function parseOverrides(raw: string | undefined): Partial<Filters> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<Filters> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isFilterKey(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function buildConfig(env: Env, kv: Kv): Config {
  return {
    filters: { ...FILTER_DEFAULTS, ...parseOverrides(kv.get('filters')) },
    money: moneyConfig(env, kv),
    safety: safetyOn(kv),
    manual: manualWallets(kv),
    limits: {
      subrequests: Math.max(5, num(env.SUBREQUEST_LIMIT, 42)),
      dbQueries: Math.max(5, num(env.D1_QUERY_LIMIT, 45)),
    },
    tzOffsetMin: num(env.TZ_OFFSET_MIN, 210),
  };
}

export function saveOverride(kv: Kv, key: FilterKey, value: number): void {
  const current = parseOverrides(kv.get('filters'));
  current[key] = value;
  kv.set('filters', JSON.stringify(current));
}

export function resetOverrides(kv: Kv, key?: FilterKey): void {
  if (!key) {
    kv.del('filters');
    return;
  }
  const current = parseOverrides(kv.get('filters'));
  delete current[key];
  kv.set('filters', JSON.stringify(current));
}
