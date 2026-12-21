import type { Filters } from '../config.ts';
import { all, stmt } from '../db.ts';
import { BudgetExceeded } from '../http.ts';
import { GOPLUS_BATCH, tokenSecurityBatch, type RawToken } from '../sources/goplusTokens.ts';
import type { Trade } from '../sources/mobula.ts';
import type { D1Stmt } from '../types.ts';
import { DAY_MS, chunk, errMsg, num } from '../util.ts';
import { note, type Ctx } from './ctx.ts';
import { msgHygienePassed, msgWalletDropped } from './messages.ts';

// WALLET TOKEN HYGIENE. "Does this wallet keep company with scam tokens?"
//
// A wallet that makes its money with honeypots, rug pulls and tokens whose owner can print or confiscate coins is either one of the
// scammers (an insider who knows when the trap closes) or a gambler who walks into every trap. Following it means the bot is led to
// such tokens again and again. The per-token security check at copy time still guards every single buy; this is a second line that
// judges the wallet by the company it keeps:
//
//   1. every buy of a followed wallet is written to wallet_tokens (the monitor does it for free, it already reads the swap),
//      and the history that Mobula returns is added when that source is used
//   2. each token contract is judged once from its GoPlus flags (one request for up to 40 tokens): clean / risky / scam
//   3. a wallet is judged on its most recent tokens: enough of them must be clean and (almost) none may be scam-grade
//
// There is no free source that lists the tokens a BSC wallet has traded in the past (Etherscan's BSC API is paid, DexTrading's
// report card has no coin list, a node cannot scan weeks of logs), so a wallet that comes from DexTrading starts in "pending":
// watched, its buys written down, but not copied (WALLET_TOKEN_REQUIRE_PROOF = 1) until enough of its tokens are judged.

export type TokenLevel = 'clean' | 'risky' | 'scam' | 'unknown';

export interface TokenVerdict {
  level: TokenLevel;
  reasons: string[];
  symbol: string | null;
}

export interface HygieneStats {
  clean: number;
  risky: number;
  scam: number;
  unknown: number; // GoPlus had no data (yet): not counted for or against the wallet
}

export interface HygieneVerdict {
  state: 'ok' | 'bad' | 'pending';
  checked: number; // tokens that could be judged
  reasons: string[];
}

export const CLEAN_TTL_MS = 7 * DAY_MS; // a clean verdict is asked again after a week: a token can turn into a honeypot later
export const STICKY_TTL_MS = 30 * DAY_MS; // risky / scam verdicts are kept for a month
const UNKNOWN_RETRY_MS = 30 * 60_000; // GoPlus has not indexed a brand-new token yet: ask again in half an hour
const UNKNOWN_TRIES = 3; // after this many empty answers the token is left alone for a day
const BATCHES_PER_RUN = 2; // GoPlus requests per cycle
const MAX_TOKENS_CAP = 80; // D1 allows 100 bound parameters per query
const EARLY_BAD_SCAM = 3; // this many scam-grade tokens condemn a wallet even before MIN_CHECKED tokens are judged
export const SCAM_TAX_PCT = 50; // a tax this high is a trap whatever the other flags say
/** How long a wallet that was dropped for its tokens is not taken back (DexTrading would list it again every hour). */
export const HYG_BAD_TTL_MS = 7 * DAY_MS;

const flag = (v: unknown): boolean => v === '1' || v === 1 || v === true;
/** GoPlus sends fractions as strings ("0.05" = 5%). */
const percent = (v: unknown): number => {
  const n = num(v, Number.NaN);
  return Number.isFinite(n) ? n * 100 : Number.NaN;
};

/** Flags that let the creator trap or take a buyer's money: one of them makes the token scam-grade. */
const SCAM_FLAGS: [string, string][] = [
  ['is_honeypot', 'honeypot'],
  ['cannot_sell_all', 'cannot sell all'],
  ['honeypot_with_same_creator', 'creator made honeypots before'],
  ['is_airdrop_scam', 'airdrop scam'],
  ['selfdestruct', 'self-destruct'],
  ['owner_change_balance', 'owner can change balances'],
  ['is_whitelisted', 'whitelist-only trading'],
];

/** Flags that honest tokens have now and then, but that make a contract less trustworthy: the token is not "clean". */
const RISKY_FLAGS: [string, string][] = [
  ['cannot_buy', 'cannot buy'],
  ['transfer_pausable', 'transfers can be paused'],
  ['is_blacklisted', 'blacklist function'],
  ['is_mintable', 'mintable'],
  ['hidden_owner', 'hidden owner'],
  ['can_take_back_ownership', 'ownership can be taken back'],
  ['is_proxy', 'upgradeable proxy'],
  ['slippage_modifiable', 'tax can be changed'],
  ['personal_slippage_modifiable', 'per-wallet tax can be changed'],
];

/**
 * One GoPlus entry -> the verdict on the contract. Only what the contract itself can do is looked at (not liquidity, holders or
 * LP lock: a token that was fine when the wallet bought it and is dead today is not a scam). null / no data = unknown.
 */
export function classifyToken(raw: RawToken | null, f: Filters): TokenVerdict {
  if (!raw) return { level: 'unknown', reasons: [], symbol: null };
  const symbol = typeof raw.token_symbol === 'string' && raw.token_symbol.trim() !== '' ? raw.token_symbol.trim().slice(0, 24) : null;
  // an entry whose key fields are all empty says nothing (GoPlus fills a brand-new token in later): never "clean" by default
  const informative = ['is_honeypot', 'is_open_source', 'buy_tax', 'sell_tax', 'is_mintable'].some((key) => raw[key] !== undefined && raw[key] !== null && raw[key] !== '');
  if (!informative) return { level: 'unknown', reasons: [], symbol };

  const scam = SCAM_FLAGS.filter(([key]) => flag(raw[key])).map(([, label]) => label);
  const risky = RISKY_FLAGS.filter(([key]) => flag(raw[key])).map(([, label]) => label);
  if (raw.is_open_source === '0' || raw.is_open_source === 0) risky.push('contract not verified');
  const taxes: [string, number, number][] = [
    ['buy', percent(raw.buy_tax), f.MAX_BUY_TAX_PCT],
    ['sell', percent(raw.sell_tax), f.MAX_SELL_TAX_PCT],
  ];
  for (const [side, tax, limit] of taxes) {
    if (!Number.isFinite(tax)) continue;
    if (tax >= SCAM_TAX_PCT) scam.push(`${side} tax ${tax.toFixed(0)}%`);
    else if (limit > 0 && tax > limit) risky.push(`${side} tax ${tax.toFixed(0)}% > ${limit}%`);
  }
  if (scam.length > 0) return { level: 'scam', reasons: [...scam, ...risky].slice(0, 6), symbol };
  if (risky.length > 0) return { level: 'risky', reasons: risky.slice(0, 6), symbol };
  return { level: 'clean', reasons: [], symbol };
}

export const emptyStats = (): HygieneStats => ({ clean: 0, risky: 0, scam: 0, unknown: 0 });

export function addToStats(stats: HygieneStats, level: TokenLevel): void {
  stats[level] += 1;
}

/**
 * The wallet's verdict from the levels of its recent tokens. `examples` are short descriptions of its worst tokens, added to the
 * reasons so that /rejected and the Telegram message say which tokens made the difference.
 */
export function judgeHygiene(s: HygieneStats, f: Filters, examples: string[] = []): HygieneVerdict {
  const checked = s.clean + s.risky + s.scam;
  const clean = checked > 0 ? (100 * s.clean) / checked : 0;
  const safe = checked > 0 ? (100 * (s.clean + s.risky)) / checked : 0;
  const condemned = s.scam >= EARLY_BAD_SCAM && f.WALLET_TOKEN_MIN_SAFE_PCT > 0 && safe < f.WALLET_TOKEN_MIN_SAFE_PCT;
  if ((checked === 0 || checked < f.WALLET_TOKEN_MIN_CHECKED) && !condemned) { // no judged token at all is never a verdict, whatever the minimum is
    return { state: 'pending', checked, reasons: [`${checked} of ${f.WALLET_TOKEN_MIN_CHECKED} tokens judged so far`] };
  }
  const reasons: string[] = [];
  if (f.WALLET_TOKEN_MIN_SAFE_PCT > 0 && safe < f.WALLET_TOKEN_MIN_SAFE_PCT) {
    reasons.push(`${s.scam} of ${checked} tokens it bought are scam-grade (${safe.toFixed(0)}% safe < ${f.WALLET_TOKEN_MIN_SAFE_PCT}%)`);
  }
  if (f.WALLET_TOKEN_MIN_CLEAN_PCT > 0 && clean < f.WALLET_TOKEN_MIN_CLEAN_PCT) {
    reasons.push(`only ${s.clean} of ${checked} tokens it bought are clean (${clean.toFixed(0)}% < ${f.WALLET_TOKEN_MIN_CLEAN_PCT}%)`);
  }
  if (reasons.length > 0 && examples.length > 0) reasons.push(`e.g. ${examples.slice(0, 3).join(' ; ')}`);
  return { state: reasons.length > 0 ? 'bad' : 'ok', checked, reasons };
}

// ------------------------------------------------------------------ what is already known about a token

/** The columns that say what is known about one token: token_hygiene (our verdict) and tokens (the stage-1 / signal security check). */
export interface KnownColumns {
  level: string | null;
  th_at: number | null;
  attempts: number | null;
  sec_ok: number | null;
  sec_checked_at: number | null;
}

/**
 * The level that counts for the wallet right now (null = nothing yet) and whether GoPlus should be asked (again).
 * A token the bot's own security check passed lately is clean by every flag used here. A stale verdict keeps counting
 * until the fresh one replaces it.
 */
export function knownLevel(k: KnownColumns, now: number): { level: TokenLevel | null; due: boolean } {
  const ownCheck = k.sec_ok === 1 && k.sec_checked_at !== null && now - k.sec_checked_at < CLEAN_TTL_MS && k.sec_checked_at >= (k.th_at ?? 0);
  if (ownCheck) return { level: 'clean', due: false };
  if (k.level === null || k.th_at === null) return { level: null, due: true };
  const age = now - k.th_at;
  if (k.level === 'unknown') return { level: null, due: age >= ((k.attempts ?? 0) >= UNKNOWN_TRIES ? DAY_MS : UNKNOWN_RETRY_MS) };
  if (k.level !== 'clean' && k.level !== 'risky' && k.level !== 'scam') return { level: null, due: true };
  return { level: k.level, due: age >= (k.level === 'clean' ? CLEAN_TTL_MS : STICKY_TTL_MS) };
}

function verdictStmt(ctx: Ctx, token: string, v: TokenVerdict, attempts: number): D1Stmt {
  return stmt(
    ctx.db,
    `INSERT INTO token_hygiene (token, symbol, level, reasons, checked_at, attempts) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(token) DO UPDATE SET symbol = COALESCE(excluded.symbol, token_hygiene.symbol), level = excluded.level,
       reasons = excluded.reasons, checked_at = excluded.checked_at, attempts = excluded.attempts`,
    token, v.symbol, v.level, JSON.stringify(v.reasons), ctx.now, attempts,
  );
}

/** The ledger row of a buy. The monitor calls this for every buy it classifies; the history of Mobula uses ledgerHistoryStmt. */
export function ledgerBuyStmt(ctx: Ctx, wallet: string, token: string, at: number): D1Stmt {
  return stmt(
    ctx.db,
    `INSERT INTO wallet_tokens (wallet, token, source, first_seen_at, last_seen_at, buys) VALUES (?, ?, 'monitor', ?, ?, 1)
     ON CONFLICT(wallet, token) DO UPDATE SET last_seen_at = MAX(wallet_tokens.last_seen_at, excluded.last_seen_at), buys = wallet_tokens.buys + 1`,
    wallet, token, at, at,
  );
}

function ledgerHistoryStmt(ctx: Ctx, wallet: string, t: RankedToken): D1Stmt {
  return stmt(
    ctx.db,
    `INSERT INTO wallet_tokens (wallet, token, symbol, source, first_seen_at, last_seen_at, buys, pnl_usd) VALUES (?, ?, ?, 'mobula', ?, ?, ?, ?)
     ON CONFLICT(wallet, token) DO UPDATE SET symbol = COALESCE(wallet_tokens.symbol, excluded.symbol),
       last_seen_at = MAX(wallet_tokens.last_seen_at, excluded.last_seen_at), pnl_usd = excluded.pnl_usd`,
    wallet, t.token, t.symbol, t.firstAt, t.lastAt, t.buys, t.realizedUsd,
  );
}

// ------------------------------------------------------------------ asking GoPlus

/**
 * Asks GoPlus about the tokens (at most BATCHES_PER_RUN requests) and queues the verdicts for saving. Returns the fresh verdicts.
 * A GoPlus that cannot answer (resting, rate limited, an error code) is noted and simply leaves the tokens for the next run.
 */
async function askGoPlus(ctx: Ctx, tokens: string[], attempts: Map<string, number>, statements: D1Stmt[]): Promise<Map<string, TokenVerdict>> {
  const fresh = new Map<string, TokenVerdict>();
  for (const group of chunk(tokens, GOPLUS_BATCH).slice(0, BATCHES_PER_RUN)) {
    if (ctx.budget.remaining < 3) break;
    let answers: Map<string, RawToken | null>;
    try {
      answers = await tokenSecurityBatch(ctx.budget, group);
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      note(ctx, `wallet token check: ${errMsg(error)}`);
      break; // resting, rate limited or failing: the next request would fail the same way right now
    }
    for (const [token, raw] of answers) {
      const verdict = classifyToken(raw, ctx.cfg.filters);
      const tries = verdict.level === 'unknown' ? (attempts.get(token) ?? 0) + 1 : 0;
      statements.push(verdictStmt(ctx, token, verdict, tries));
      fresh.set(token, verdict);
    }
  }
  return fresh;
}

// ------------------------------------------------------------------ the 10-minute job

interface WalletHygRow {
  address: string;
  source: string;
  score: number;
  hyg_state: string | null;
  hyg_checked: number | null;
  hyg_clean: number | null;
  hyg_risky: number | null;
  hyg_scam: number | null;
}

interface LedgerRow extends KnownColumns {
  wallet: string;
  token: string;
  wt_symbol: string | null;
  last_seen_at: number;
  th_symbol: string | null;
  th_reasons: string | null;
}

export interface HygieneResult {
  wallets: number; // followed wallets that are judged by their tokens
  asked: number; // tokens GoPlus was asked about
  passed: number; // pending -> ok
  dropped: number;
  pending: number; // still without enough judged tokens
}

/** The most recent tokens of each wallet (MAX_TOKENS within the look-back window) with what is known about them. */
async function loadLedger(ctx: Ctx, wallets: string[], f: Filters): Promise<LedgerRow[]> {
  const since = ctx.now - f.WALLET_TOKEN_LOOKBACK_DAYS * DAY_MS;
  const out: LedgerRow[] = [];
  for (const group of chunk(wallets, 80)) {
    out.push(
      ...(await all<LedgerRow>(
        ctx.db,
        `SELECT * FROM (
           SELECT wt.wallet AS wallet, wt.token AS token, wt.symbol AS wt_symbol, wt.last_seen_at AS last_seen_at,
                  th.level AS level, th.checked_at AS th_at, th.attempts AS attempts, th.symbol AS th_symbol, th.reasons AS th_reasons,
                  tk.sec_ok AS sec_ok, tk.sec_checked_at AS sec_checked_at,
                  ROW_NUMBER() OVER (PARTITION BY wt.wallet ORDER BY wt.last_seen_at DESC) AS rn
           FROM wallet_tokens wt
           LEFT JOIN token_hygiene th ON th.token = wt.token
           LEFT JOIN tokens tk ON tk.address = wt.token
           WHERE wt.wallet IN (${group.map(() => '?').join(',')}) AND wt.last_seen_at >= ?
         ) WHERE rn <= ? ORDER BY wallet, last_seen_at DESC`,
        ...group,
        since,
        Math.max(1, f.WALLET_TOKEN_MAX_TOKENS),
      )),
    );
  }
  return out;
}

const parseReasons = (text: string | null): string[] => {
  try {
    const parsed: unknown = JSON.parse(text ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

const tokenName = (symbol: string | null, token: string): string => symbol ?? `${token.slice(0, 6)}…${token.slice(-4)}`;

/** "SYMBOL (reason, reason)" for the worst tokens of a wallet: scam-grade first, then risky ones. */
function examplesOf(rows: { token: string; symbol: string | null; level: TokenLevel | null; reasons: string[] }[]): string[] {
  const rank = (l: TokenLevel | null): number => (l === 'scam' ? 0 : 1);
  return rows
    .filter((r) => r.level === 'scam' || r.level === 'risky')
    .sort((a, b) => rank(a.level) - rank(b.level))
    .slice(0, 3)
    .map((r) => `${tokenName(r.symbol, r.token)}${r.reasons.length > 0 ? ` (${r.reasons.slice(0, 2).join(', ')})` : ''}`);
}

/**
 * The 10-minute job. Judges every token of the followed wallets that has no verdict yet (or an old one) with one or two GoPlus
 * requests, then gives each wallet its verdict: pending (too few judged tokens), ok, or bad (the wallet is dropped, with the reasons).
 * Wallets added by hand (/add, /manual) are never judged: they were chosen by a person.
 */
export async function runHygiene(ctx: Ctx): Promise<HygieneResult> {
  const f = ctx.cfg.filters;
  const result: HygieneResult = { wallets: 0, asked: 0, passed: 0, dropped: 0, pending: 0 };
  if (f.WALLET_TOKEN_CHECK <= 0) return result;
  const wallets = await all<WalletHygRow>(
    ctx.db,
    `SELECT address, source, score, hyg_state, hyg_checked, hyg_clean, hyg_risky, hyg_scam FROM wallets WHERE status = 'watching' AND source != 'manual'`,
  );
  result.wallets = wallets.length;
  if (wallets.length === 0) return result;

  const rows = await loadLedger(ctx, wallets.map((w) => w.address), f);
  const attempts = new Map<string, number>();
  const known = new Map<string, TokenLevel | null>();
  const latest = new Map<string, number>(); // when any followed wallet bought the token last
  const dueSet = new Set<string>();
  for (const r of rows) {
    const k = knownLevel(r, ctx.now);
    known.set(r.token, k.level);
    attempts.set(r.token, r.attempts ?? 0);
    latest.set(r.token, Math.max(latest.get(r.token) ?? 0, r.last_seen_at));
    if (k.due) dueSet.add(r.token);
  }
  const due = [...dueSet].sort((a, b) => (latest.get(b) ?? 0) - (latest.get(a) ?? 0));
  const statements: D1Stmt[] = [];
  const toAsk = due.slice(0, BATCHES_PER_RUN * GOPLUS_BATCH);
  const fresh = toAsk.length > 0 ? await askGoPlus(ctx, toAsk, attempts, statements) : new Map<string, TokenVerdict>();
  result.asked = fresh.size;

  const byWallet = new Map<string, LedgerRow[]>();
  for (const r of rows) {
    const list = byWallet.get(r.wallet);
    if (list) list.push(r);
    else byWallet.set(r.wallet, [r]);
  }

  for (const w of wallets) {
    const stats = emptyStats();
    const detail: { token: string; symbol: string | null; level: TokenLevel | null; reasons: string[] }[] = [];
    for (const r of byWallet.get(w.address) ?? []) {
      const answer = fresh.get(r.token);
      const judged = answer !== undefined && answer.level !== 'unknown'; // an empty answer keeps the older verdict, if there is one
      const level = judged ? answer.level : (known.get(r.token) ?? null);
      addToStats(stats, level ?? 'unknown');
      detail.push({
        token: r.token,
        symbol: answer?.symbol ?? r.th_symbol ?? r.wt_symbol,
        level,
        reasons: judged ? answer.reasons : parseReasons(r.th_reasons),
      });
    }
    const verdict = judgeHygiene(stats, f, examplesOf(detail));
    const previous = w.hyg_state;
    const checked = stats.clean + stats.risky + stats.scam;

    if (verdict.state === 'bad') {
      statements.push(
        stmt(
          ctx.db,
          `UPDATE wallets SET status = 'rejected', reasons = ?, analyzed_at = ?, hyg_state = 'bad', hyg_checked = ?, hyg_clean = ?, hyg_risky = ?, hyg_scam = ?, hyg_at = ?
           WHERE address = ? AND status = 'watching' AND source != 'manual'`,
          JSON.stringify(verdict.reasons), ctx.now, checked, stats.clean, stats.risky, stats.scam, ctx.now, w.address,
        ),
      );
      ctx.out.push(msgWalletDropped(w.address, w.score, verdict.reasons));
      result.dropped += 1;
      continue;
    }

    // a wallet that was judged ok stays ok while its older tokens age out of the window; a wallet that was followed before this
    // check existed (hyg_state NULL) keeps being copied while its history builds up
    const next = verdict.state === 'ok' ? 'ok' : previous;
    if (next === 'pending') result.pending += 1;
    const changed = next !== previous || checked !== w.hyg_checked || stats.clean !== w.hyg_clean || stats.risky !== w.hyg_risky || stats.scam !== w.hyg_scam;
    if (changed) {
      statements.push(
        stmt(
          ctx.db,
          `UPDATE wallets SET hyg_state = ?, hyg_checked = ?, hyg_clean = ?, hyg_risky = ?, hyg_scam = ?, hyg_at = ? WHERE address = ? AND status = 'watching'`,
          next, checked, stats.clean, stats.risky, stats.scam, ctx.now, w.address,
        ),
      );
    }
    if (previous === 'pending' && next === 'ok') {
      ctx.out.push(msgHygienePassed(w.address, stats, f.WALLET_TOKEN_REQUIRE_PROOF > 0));
      result.passed += 1;
    }
  }
  if (statements.length > 0) await ctx.db.batch(statements);
  return result;
}

// ------------------------------------------------------------------ history from Mobula (judged before the wallet is added)

export interface RankedToken {
  token: string;
  symbol: string;
  realizedUsd: number; // profit taken on the token (average-cost accounting, like walletMetrics)
  firstAt: number;
  lastAt: number;
  buys: number;
}

/**
 * The tokens a wallet traded, the ones it made the most profit on first ("the coins that pumped for it"), then the most recent ones,
 * at most `max` within the look-back window.
 */
export function rankTradedTokens(trades: Trade[], now: number, f: Filters): RankedToken[] {
  const since = now - f.WALLET_TOKEN_LOOKBACK_DAYS * DAY_MS;
  const sorted = trades.filter((t) => t.amountUsd > 0 && t.amountTokens > 0 && t.time > 0).sort((a, b) => a.time - b.time);
  const state = new Map<string, { qty: number; cost: number; token: RankedToken }>();
  for (const t of sorted) {
    let s = state.get(t.token);
    if (!s) {
      s = { qty: 0, cost: 0, token: { token: t.token, symbol: t.symbol, realizedUsd: 0, firstAt: t.time, lastAt: t.time, buys: 0 } };
      state.set(t.token, s);
    }
    s.token.lastAt = Math.max(s.token.lastAt, t.time);
    if (t.type === 'buy') {
      s.qty += t.amountTokens;
      s.cost += t.amountUsd;
      s.token.buys += 1;
      continue;
    }
    if (s.qty <= 0) continue; // a sell whose cost is unknown
    const matched = Math.min(t.amountTokens, s.qty);
    const basis = s.cost * (matched / s.qty);
    s.token.realizedUsd += t.amountUsd * (matched / t.amountTokens) - basis;
    s.qty -= matched;
    s.cost -= basis;
  }
  return [...state.values()]
    .map((s) => s.token)
    .filter((t) => t.lastAt >= since && t.buys > 0)
    .sort((a, b) => b.realizedUsd - a.realizedUsd || b.lastAt - a.lastAt)
    .slice(0, Math.min(MAX_TOKENS_CAP, Math.max(1, f.WALLET_TOKEN_MAX_TOKENS)));
}

export interface HistoryCheck {
  verdict: HygieneVerdict;
  stats: HygieneStats;
}

/**
 * What the ledger already says about a wallet, judged only from verdicts that are on record (no request is made): for a wallet that
 * is about to be (re)admitted. A wallet that was followed earlier left its tokens behind; one whose record is bad is not taken back,
 * one whose record is good needs no quarantine.
 */
export async function ledgerVerdict(ctx: Ctx, address: string): Promise<HistoryCheck> {
  const f = ctx.cfg.filters;
  const stats = emptyStats();
  const detail: { token: string; symbol: string | null; level: TokenLevel | null; reasons: string[] }[] = [];
  for (const r of await loadLedger(ctx, [address], f)) {
    const level = knownLevel(r, ctx.now).level;
    addToStats(stats, level ?? 'unknown');
    detail.push({ token: r.token, symbol: r.th_symbol ?? r.wt_symbol, level, reasons: parseReasons(r.th_reasons) });
  }
  return { verdict: judgeHygiene(stats, f, examplesOf(detail)), stats };
}

/** A wallet that has just been added to the watchlist: its tokens are not judged yet (it waits in quarantine). */
export function pendingStmt(ctx: Ctx, address: string): D1Stmt {
  return stmt(
    ctx.db,
    `UPDATE wallets SET hyg_state = 'pending', hyg_checked = NULL, hyg_clean = NULL, hyg_risky = NULL, hyg_scam = NULL, hyg_at = ? WHERE address = ? AND status = 'watching'`,
    ctx.now, address,
  );
}

/** Writes a hygiene result into the wallet row. */
export function hygieneStmt(ctx: Ctx, address: string, state: 'ok' | 'pending' | 'bad', stats: HygieneStats): D1Stmt {
  return stmt(
    ctx.db,
    `UPDATE wallets SET hyg_state = ?, hyg_checked = ?, hyg_clean = ?, hyg_risky = ?, hyg_scam = ?, hyg_at = ? WHERE address = ?`,
    state, stats.clean + stats.risky + stats.scam, stats.clean, stats.risky, stats.scam, ctx.now, address,
  );
}

/**
 * Judges the tokens in a wallet's Mobula trade history. Writes them to the ledger and their verdicts to token_hygiene (both through
 * `statements`). With GoPlus resting the wallet is simply "pending": the 10-minute job finishes the work from the ledger.
 */
export async function vetTradeHistory(ctx: Ctx, wallet: string, trades: Trade[], statements: D1Stmt[]): Promise<HistoryCheck> {
  const f = ctx.cfg.filters;
  const ranked = rankTradedTokens(trades, ctx.now, f);
  for (const t of ranked) statements.push(ledgerHistoryStmt(ctx, wallet, t));

  const stats = emptyStats();
  if (ranked.length === 0) return { verdict: judgeHygiene(stats, f), stats };
  const tokens = ranked.map((t) => t.token);
  const cached = await all<KnownColumns & { token: string; th_symbol: string | null; th_reasons: string | null }>(
    ctx.db,
    `WITH w(token) AS (VALUES ${tokens.map(() => '(?)').join(',')})
     SELECT w.token AS token, th.level AS level, th.checked_at AS th_at, th.attempts AS attempts, th.symbol AS th_symbol, th.reasons AS th_reasons,
            tk.sec_ok AS sec_ok, tk.sec_checked_at AS sec_checked_at
     FROM w LEFT JOIN token_hygiene th ON th.token = w.token LEFT JOIN tokens tk ON tk.address = w.token`,
    ...tokens,
  );
  const levels = new Map<string, TokenLevel | null>();
  const attempts = new Map<string, number>();
  const missing: string[] = [];
  const names = new Map<string, string | null>();
  const reasonsOf = new Map<string, string[]>();
  for (const row of cached) {
    const k = knownLevel(row, ctx.now);
    levels.set(row.token, k.level);
    attempts.set(row.token, row.attempts ?? 0);
    names.set(row.token, row.th_symbol);
    reasonsOf.set(row.token, parseReasons(row.th_reasons));
    if (k.due) missing.push(row.token);
  }
  const fresh = missing.length > 0 ? await askGoPlus(ctx, missing, attempts, statements) : new Map<string, TokenVerdict>();

  const detail: { token: string; symbol: string | null; level: TokenLevel | null; reasons: string[] }[] = [];
  for (const t of ranked) {
    const verdict = fresh.get(t.token);
    const level = verdict && verdict.level !== 'unknown' ? verdict.level : (levels.get(t.token) ?? null);
    addToStats(stats, level ?? 'unknown');
    detail.push({
      token: t.token,
      symbol: verdict?.symbol ?? names.get(t.token) ?? t.symbol,
      level,
      reasons: verdict && verdict.level !== 'unknown' ? verdict.reasons : (reasonsOf.get(t.token) ?? []),
    });
  }
  return { verdict: judgeHygiene(stats, f, examplesOf(detail)), stats };
}

/** One line for /wallet and the messages: "12 judged: 9 clean · 2 risky · 1 scam". */
export function statsLine(stats: HygieneStats): string {
  const checked = stats.clean + stats.risky + stats.scam;
  return `${checked} judged: ${stats.clean} clean · ${stats.risky} risky · ${stats.scam} scam${stats.unknown > 0 ? ` · ${stats.unknown} no data yet` : ''}`;
}
