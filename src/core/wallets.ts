import { all, stmt } from '../db.ts';
import { BudgetExceeded } from '../http.ts';
import { CreditsExhausted, Mobula, type Trader } from '../sources/mobula.ts';
import type { D1Stmt, WalletMetrics } from '../types.ts';
import { DAY_MS, errMsg } from '../util.ts';
import { note, type Ctx } from './ctx.ts';
import { msgWalletAdded, msgWalletDropped, type HygieneNote } from './messages.ts';
import { computeWalletMetrics } from './walletMetrics.ts';
import { emptyStats, hygieneStmt, vetTradeHistory, type HistoryCheck } from './walletHygiene.ts';
import { judgeWallet, selectCandidates, type Candidate } from './walletScore.ts';

export function makeMobula(ctx: Ctx): Mobula | null {
  const key = ctx.env.MOBULA_API_KEY;
  if (!key) return null;
  return new Mobula({ key, budget: ctx.budget, kv: ctx.kv, dailyCap: ctx.cfg.filters.MOBULA_DAILY_CREDITS, now: ctx.now });
}

function queueWalletStmt(ctx: Ctx, c: Candidate): D1Stmt {
  return stmt(
    ctx.db,
    `INSERT INTO wallets (address, status, source, priority, funded_at, added_at, next_check_at)
     VALUES (?, 'queued', 'discovery', ?, ?, ?, 0)
     ON CONFLICT(address) DO UPDATE SET
       status = 'queued', priority = excluded.priority, attempts = 0, next_check_at = 0,
       funded_at = COALESCE(excluded.funded_at, wallets.funded_at)
     WHERE wallets.status = 'rejected'`,
    c.trader.wallet,
    c.priority,
    c.trader.fundedAt,
    ctx.now,
  );
}

function hitStmt(ctx: Ctx, token: string, t: Trader): D1Stmt {
  return stmt(
    ctx.db,
    'INSERT OR REPLACE INTO wallet_hits (wallet, token, pnl_usd, first_trade_at, seen_at) VALUES (?, ?, ?, ?, ?)',
    t.wallet,
    token,
    t.realizedPnlUsd,
    t.firstTradeAt,
    ctx.now,
  );
}

/**
 * Stage 2a. For every token that passed stage 1 and was not scanned yet, reads its traders and queues the
 * profitable, non-sniper, non-whale wallets for a full history check.
 */
export async function queueWalletsFromTokens(ctx: Ctx, mobula: Mobula): Promise<{ scanned: number; queued: number }> {
  const f = ctx.cfg.filters;
  const tokens = await all<{ address: string; symbol: string | null; pair_address: string | null }>(
    ctx.db,
    `SELECT address, symbol, pair_address FROM tokens
     WHERE status = 'passed' AND source = 'discovery' AND wallets_scanned_at IS NULL
     ORDER BY last_checked_at DESC LIMIT ?`,
    Math.max(1, f.MAX_TOKENS_PER_CYCLE),
  );
  if (tokens.length === 0) return { scanned: 0, queued: 0 };

  const knownRows = await all<{ address: string }>(
    ctx.db,
    `SELECT address FROM wallets
     WHERE status IN ('queued', 'watching', 'paused', 'removed') OR (status = 'rejected' AND analyzed_at > ?)`,
    ctx.now - 7 * DAY_MS,
  );
  const known = new Set(knownRows.map((r) => r.address));
  const statements: D1Stmt[] = [];
  let scanned = 0;
  let queued = 0;

  for (const token of tokens) {
    if (ctx.budget.remaining < 2 || mobula.creditsLeft() < 1) break;
    let traders: Trader[];
    try {
      traders = await mobula.tokenTraders(token.address, undefined, 500);
    } catch (error) {
      if (error instanceof CreditsExhausted || error instanceof BudgetExceeded) break;
      note(ctx, `Mobula traders of ${token.symbol ?? token.address}: ${errMsg(error)}`);
      continue;
    }
    scanned += 1;
    const exclude = new Set([token.address, token.pair_address ?? '']);
    for (const c of selectCandidates(traders, f, exclude, known)) {
      known.add(c.trader.wallet);
      statements.push(queueWalletStmt(ctx, c), hitStmt(ctx, token.address, c.trader));
      queued += 1;
    }
    statements.push(stmt(ctx.db, 'UPDATE tokens SET wallets_scanned_at = ? WHERE address = ?', ctx.now, token.address));
  }
  if (statements.length > 0) await ctx.db.batch(statements);
  return { scanned, queued };
}

interface WalletRow {
  address: string;
  status: string;
  source: string;
  score: number;
  funded_at: number | null;
  attempts: number;
  hyg_state: string | null;
}

interface Watched {
  address: string;
  score: number;
  source: string;
}

export interface AnalysisResult {
  analyzed: number;
  added: number;
  dropped: number;
  rejected: number;
  deferred: number;
}

function saveStmt(ctx: Ctx, address: string, status: string, score: number, m: WalletMetrics, reasons: string[]): D1Stmt {
  return stmt(
    ctx.db,
    `UPDATE wallets SET status = ?, score = ?, win_rate = ?, realized_pnl_usd = ?, roi = ?, closed_tokens = ?, big_wins = ?,
       active_days = ?, profitable_day_ratio = ?, win_streak = ?, median_hold_min = ?, wallet_age_days = ?,
       reasons = ?, analyzed_at = ?, attempts = 0, next_check_at = 0
     WHERE address = ?`,
    status, score, m.winRate, m.realizedPnlUsd, m.roi, m.closedTokens, m.bigWins, m.activeDays, m.profitableDayRatio,
    m.winStreak, m.medianHoldMin, m.walletAgeDays, JSON.stringify(reasons), ctx.now, address,
  );
}

/**
 * Stage 2b. Loads the trade history of queued wallets (and re-checks watched ones now and then),
 * computes win rate / PnL / ROI / streaks, and moves wallets onto or off the watchlist.
 */
export async function analyzeWallets(ctx: Ctx, mobula: Mobula): Promise<AnalysisResult> {
  const f = ctx.cfg.filters;
  const result: AnalysisResult = { analyzed: 0, added: 0, dropped: 0, rejected: 0, deferred: 0 };
  const rows = await all<WalletRow>(
    ctx.db,
    `SELECT address, status, source, score, funded_at, attempts, hyg_state FROM wallets
     WHERE (status = 'queued' AND next_check_at <= ?)
        OR (status = 'watching' AND source = 'discovery' AND (analyzed_at IS NULL OR analyzed_at < ?))
     ORDER BY (status = 'queued') DESC, priority DESC LIMIT ?`,
    ctx.now,
    ctx.now - f.REEVAL_HOURS * 3_600_000,
    Math.max(1, f.MAX_WALLETS_PER_CYCLE),
  );
  if (rows.length === 0) return result;

  const watched: Watched[] = await all<Watched>(ctx.db, `SELECT address, score, source FROM wallets WHERE status = 'watching'`);
  const statements: D1Stmt[] = [];
  const pages = Math.max(1, f.WALLET_MAX_PAGES);

  for (const row of rows) {
    if (ctx.budget.remaining < pages || mobula.creditsLeft() < pages) {
      result.deferred += 1;
      continue;
    }
    let fetched;
    try {
      fetched = await mobula.walletTrades(row.address, f.WALLET_HISTORY_DAYS, pages);
    } catch (error) {
      if (error instanceof CreditsExhausted || error instanceof BudgetExceeded) {
        result.deferred += 1;
        break;
      }
      const attempts = row.attempts + 1;
      note(ctx, `Mobula trades of ${row.address.slice(0, 8)}: ${errMsg(error)}`);
      if (row.status === 'watching') continue; // keep it, try again at the next re-check
      if (attempts >= 3) {
        statements.push(
          stmt(ctx.db, `UPDATE wallets SET status = 'rejected', reasons = ?, analyzed_at = ?, attempts = ? WHERE address = ?`,
            JSON.stringify([`could not load trades (${errMsg(error)})`]), ctx.now, attempts, row.address),
        );
        result.rejected += 1;
      } else {
        statements.push(
          stmt(ctx.db, 'UPDATE wallets SET attempts = ?, next_check_at = ? WHERE address = ?', attempts, ctx.now + attempts * 30 * 60_000, row.address),
        );
      }
      continue;
    }

    result.analyzed += 1;
    const metrics = computeWalletMetrics(fetched.trades, ctx.now, row.funded_at);
    let verdict = judgeWallet(metrics, f, ctx.now);

    // The last gate: the company the wallet keeps. Its most profitable (and most recent) tokens are judged by their contract flags.
    // The history is at hand here, so a wallet whose tokens are bad is turned away before it is ever watched.
    let hygiene: HistoryCheck | null = null;
    if (verdict.ok && f.WALLET_TOKEN_CHECK > 0) {
      try {
        hygiene = await vetTradeHistory(ctx, row.address, fetched.trades, statements);
      } catch (error) {
        if (error instanceof BudgetExceeded) {
          result.deferred += 1;
          break;
        }
        note(ctx, `wallet token check ${row.address.slice(0, 8)}: ${errMsg(error)}`);
      }
      if (hygiene?.verdict.state === 'bad') verdict = { ok: false, score: verdict.score, reasons: hygiene.verdict.reasons };
    }
    // good tokens = ok at once; too few judged = pending (quarantine); a wallet that was judged ok before stays ok
    const hygStats = hygiene?.stats ?? emptyStats();
    const hygState: 'ok' | 'pending' | null = !verdict.ok || f.WALLET_TOKEN_CHECK <= 0 ? null : hygiene?.verdict.state === 'ok' || row.hyg_state === 'ok' ? 'ok' : 'pending';
    const hygieneNote: HygieneNote | null =
      hygState === null
        ? null
        : hygState === 'ok'
          ? { state: 'ok', stats: hygStats }
          : { state: 'pending', checked: hygStats.clean + hygStats.risky + hygStats.scam, minChecked: f.WALLET_TOKEN_MIN_CHECKED, requireProof: f.WALLET_TOKEN_REQUIRE_PROOF > 0 };
    const saveHygiene = (): void => {
      if (hygState !== null) statements.push(hygieneStmt(ctx, row.address, hygState, hygStats));
    };

    if (verdict.ok) {
      if (row.status === 'watching') {
        statements.push(saveStmt(ctx, row.address, 'watching', verdict.score, metrics, []));
        // a wallet that was followed before the check existed (hyg_state NULL) is not put into quarantine by a re-check that has too few tokens
        if (!(row.hyg_state === null && hygState === 'pending')) saveHygiene();
        const w = watched.find((x) => x.address === row.address);
        if (w) w.score = verdict.score;
        continue;
      }
      const full = f.MAX_WATCHED_WALLETS > 0 && watched.length >= f.MAX_WATCHED_WALLETS;
      if (!full) {
        statements.push(saveStmt(ctx, row.address, 'watching', verdict.score, metrics, []));
        saveHygiene();
        watched.push({ address: row.address, score: verdict.score, source: 'discovery' });
        ctx.out.push(msgWalletAdded(row.address, verdict.score, metrics, hygieneNote));
        result.added += 1;
        continue;
      }
      const weakest = watched.filter((w) => w.source === 'discovery').sort((a, b) => a.score - b.score)[0];
      if (weakest && verdict.score >= weakest.score + 5) {
        statements.push(
          stmt(ctx.db, `UPDATE wallets SET status = 'rejected', reasons = ?, analyzed_at = ? WHERE address = ?`,
            JSON.stringify([`replaced by a better wallet (${verdict.score} vs ${weakest.score})`]), ctx.now, weakest.address),
          saveStmt(ctx, row.address, 'watching', verdict.score, metrics, []),
        );
        saveHygiene();
        watched.splice(watched.indexOf(weakest), 1, { address: row.address, score: verdict.score, source: 'discovery' });
        ctx.out.push(msgWalletDropped(weakest.address, weakest.score, [`replaced by a better wallet (${verdict.score})`]));
        ctx.out.push(msgWalletAdded(row.address, verdict.score, metrics, hygieneNote));
        result.added += 1;
        result.dropped += 1;
        continue;
      }
      statements.push(saveStmt(ctx, row.address, 'rejected', verdict.score, metrics, [`watchlist is full (score ${verdict.score})`]));
      result.rejected += 1;
      continue;
    }

    statements.push(saveStmt(ctx, row.address, 'rejected', verdict.score, metrics, verdict.reasons));
    if (hygiene?.verdict.state === 'bad') statements.push(hygieneStmt(ctx, row.address, 'bad', hygiene.stats));
    if (row.status === 'watching') {
      watched.splice(watched.findIndex((w) => w.address === row.address), 1);
      ctx.out.push(msgWalletDropped(row.address, row.score, verdict.reasons));
      result.dropped += 1;
    } else {
      result.rejected += 1;
    }
  }
  if (statements.length > 0) await ctx.db.batch(statements);
  return result;
}
