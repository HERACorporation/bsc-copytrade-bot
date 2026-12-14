import { moneyInBnb, usesDollars, type Filters } from '../config.ts';
import { all, stmt } from '../db.ts';
import { fetchMarketsAny } from '../sources/markets.ts';
import type { D1Stmt, TokenMarket } from '../types.ts';
import { errMsg } from '../util.ts';
import { note, type Ctx } from './ctx.ts';
import { amountText, bnbPrice, learnBnbUsd, limitReason, quoteBnbUsd, recordBuy, recordClose } from './ledger.ts';
import { openLivePosition, stepLivePosition } from './live.ts';
import { msgPositionClosed } from './messages.ts';
import type { OpenRequest, PositionMode, PositionRow } from './rows.ts';

// Simulated trades pay for what a real DEX trade costs: pool fees and slippage of a round trip.
export const PAPER_FRICTION = 0.02;
// A token that vanished from the market data for this long is treated as a rug.
const MISSING_MS = 15 * 60_000;
// Upper bound for positions that are only tracked (no money), so the table and the reports stay small.
export const MAX_TRACKED = 25;

export interface ExitInput {
  entry: number;
  peak: number;
  price: number;
  entryLiquidity: number | null;
  liquidity: number;
  openedAt: number;
  leaderSold: number; // 0..1
  manual: boolean;
}

/** The first exit rule that fires (checked in this order), or null. A limit of 0 switches its rule off. */
export function exitReason(i: ExitInput, f: Filters, now: number): string | null {
  if (i.manual) return 'manual';
  if (f.COPY_SELL_PCT > 0 && i.leaderSold * 100 >= f.COPY_SELL_PCT) return 'leader_sold';
  const gain = (i.price / i.entry - 1) * 100;
  if (f.STOP_LOSS_PCT > 0 && gain <= -f.STOP_LOSS_PCT) return 'stop_loss';
  if (f.TAKE_PROFIT_PCT > 0 && gain >= f.TAKE_PROFIT_PCT) return 'take_profit';
  const peakGain = (i.peak / i.entry - 1) * 100;
  if (f.TRAIL_PCT > 0 && peakGain >= f.TRAIL_ACTIVATE_PCT && i.price <= i.peak * (1 - f.TRAIL_PCT / 100)) return 'trailing';
  if (f.LIQUIDITY_DROP_EXIT_PCT > 0 && i.entryLiquidity && i.liquidity <= i.entryLiquidity * (1 - f.LIQUIDITY_DROP_EXIT_PCT / 100)) {
    return 'liquidity_drop';
  }
  if (f.MAX_HOLD_HOURS > 0 && now - i.openedAt >= f.MAX_HOLD_HOURS * 3_600_000) return 'max_hold';
  return null;
}

/** Result of a simulated round trip: both token taxes and the DEX friction come off the price ratio. */
export function simulatedResult(p: Pick<PositionRow, 'entry_price_usd' | 'buy_tax' | 'sell_tax' | 'size_bnb'>, exitPrice: number): {
  pnlPct: number;
  proceedsBnb: number;
  pnlBnb: number;
} {
  const ratio = (exitPrice / p.entry_price_usd) * (1 - p.buy_tax / 100) * (1 - p.sell_tax / 100) * (1 - PAPER_FRICTION);
  const proceedsBnb = p.size_bnb * ratio;
  return { pnlPct: (ratio - 1) * 100, proceedsBnb, pnlBnb: proceedsBnb - p.size_bnb };
}

export interface Active {
  tokens: Set<string>;
  counts: Record<PositionMode, number>;
}

export async function loadActive(ctx: Ctx): Promise<Active> {
  const rows = await all<{ token: string; mode: PositionMode }>(
    ctx.db,
    `SELECT token, mode FROM positions WHERE status IN ('opening', 'open', 'closing')`,
  );
  const active: Active = { tokens: new Set(), counts: { paper: 0, live: 0, watch: 0 } };
  for (const r of rows) {
    active.tokens.add(r.token);
    active.counts[r.mode] += 1;
  }
  return active;
}

export interface OpenOutcome {
  mode: PositionMode | null; // null = nothing was opened
  action: string; // one line for the Telegram message
}

function insertStmt(ctx: Ctx, req: OpenRequest, mode: PositionMode, sizeBnb: number, noteText: string | null): D1Stmt {
  const { signal: s, market: m, security: sec } = req;
  return stmt(
    ctx.db,
    `INSERT OR IGNORE INTO positions (token, symbol, leader, signal_id, mode, status, entry_price_usd, peak_price_usd, last_price_usd,
        entry_liquidity_usd, size_bnb, bnb_usd, decimals, buy_tax, sell_tax, leader_amount, note, opened_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    m.address, m.symbol, s.wallet, s.id, mode, m.priceUsd, m.priceUsd, m.priceUsd, m.liquidityUsd, sizeBnb, req.bnbUsd, req.decimals,
    sec.buyTaxPct, sec.sellTaxPct, s.leader_amount, noteText, ctx.now,
  );
}

const exits = (f: Filters): string =>
  [f.TAKE_PROFIT_PCT > 0 ? `حد سود +${f.TAKE_PROFIT_PCT}٪` : '', f.STOP_LOSS_PCT > 0 ? `حد ضرر −${f.STOP_LOSS_PCT}٪` : ''].filter(Boolean).join(' / ');

/**
 * Decides what to do with a signal that passed every filter. A position is opened in the configured
 * mode (paper or live). When a limit stops that, the token is still tracked (mode "watch") so it stays
 * in the reports and its closing is announced.
 */
export async function openFromSignal(ctx: Ctx, active: Active, req: OpenRequest, statements: D1Stmt[]): Promise<OpenOutcome> {
  const m = req.market;
  const money = ctx.cfg.money;
  if (active.tokens.has(m.address)) {
    return { mode: null, action: 'ℹ️ این توکن از قبل در پوزیشن/رصد فعال است؛ این خرید یک تأییدیه‌ی دیگر محسوب می‌شود.' };
  }

  let blocked: string | null = null;
  let size = money;
  let bnbUsd = req.bnbUsd;
  if (ctx.kv.get('paused') === '1') blocked = 'کپی‌ترید با /pause متوقف شده';
  else {
    // A dollar amount decides how much BNB is spent, so real money is only sized with the price the chain
    // itself quotes: one bad market entry must not turn $10 into a hundred times that.
    if (usesDollars(money)) bnbUsd = money.mode === 'live' ? await quoteBnbUsd(ctx) : (bnbUsd ?? (await bnbPrice(ctx)));
    const converted = moneyInBnb(money, bnbUsd);
    if (!converted) blocked = 'قیمت BNB معلوم نیست، پس مبلغ دلاری به BNB تبدیل نشد';
    else {
      size = converted;
      blocked = limitReason(ctx, size.mode, active.counts[size.mode], size);
    }
  }

  if (blocked === null && size.mode === 'live') {
    const live = await openLivePosition(ctx, { ...req, bnbUsd }, size);
    if (live.ok) {
      active.tokens.add(m.address);
      active.counts.live += 1;
      return { mode: 'live', action: live.action };
    }
    blocked = live.reason;
  }

  if (blocked === null) {
    statements.push(insertStmt(ctx, { ...req, bnbUsd }, 'paper', size.buyBnb, null));
    recordBuy(ctx, 'paper', size.buyBnb, size.buyUsd ?? (bnbUsd === null ? null : size.buyBnb * bnbUsd));
    active.tokens.add(m.address);
    active.counts.paper += 1;
    return {
      mode: 'paper',
      action: `موقعیت <b>شبیه‌سازی</b> باز شد: ${amountText(size)} @ $${m.priceUsd} (${exits(ctx.cfg.filters)})`,
    };
  }

  if (active.tokens.size >= MAX_TRACKED) return { mode: null, action: `ℹ️ رصد نشد (${blocked}؛ سقف توکن‌های رصدی پر است)` };
  statements.push(insertStmt(ctx, req, 'watch', 0, blocked));
  active.tokens.add(m.address);
  active.counts.watch += 1;
  return { mode: 'watch', action: `فقط <b>رصد</b> می‌شود، پول خرج نشد (${blocked}). در گزارش‌ها می‌ماند و بسته شدنش اعلام می‌شود.` };
}

function closeSimulated(ctx: Ctx, p: PositionRow, price: number, reason: string, statements: D1Stmt[]): void {
  const r = simulatedResult(p, price);
  const tracked = p.mode === 'watch';
  const pnlBnb = tracked ? 0 : r.pnlBnb;
  statements.push(
    stmt(
      ctx.db,
      `UPDATE positions SET status = 'closed', last_price_usd = ?, peak_price_usd = MAX(peak_price_usd, ?), proceeds_bnb = ?, pnl_pct = ?, pnl_bnb = ?,
         close_reason = ?, closed_at = ?, missing_since = NULL
       WHERE id = ? AND status IN ('opening', 'open', 'closing')`,
      price, price, tracked ? null : r.proceedsBnb, r.pnlPct, pnlBnb, reason, ctx.now, p.id,
    ),
  );
  if (!tracked) recordClose(ctx, p.mode, pnlBnb, p.bnb_usd);
  ctx.out.push(
    msgPositionClosed({ ...p, status: 'closed', last_price_usd: price, pnl_pct: r.pnlPct, pnl_bnb: pnlBnb, close_reason: reason, closed_at: ctx.now }, ctx.now),
  );
}

export interface ManageResult {
  checked: number;
  closed: number;
}

/** Runs every minute: updates prices, applies the exit rules and moves live trades forward. */
export async function managePositions(ctx: Ctx): Promise<ManageResult> {
  const f = ctx.cfg.filters;
  const positions = await all<PositionRow>(ctx.db, `SELECT * FROM positions WHERE status IN ('opening', 'open', 'closing') ORDER BY id`);
  const result: ManageResult = { checked: positions.length, closed: 0 };
  if (positions.length === 0) return result;

  let markets = new Map<string, TokenMarket>();
  let marketsOk = false;
  try {
    const res = await fetchMarketsAny(ctx.budget, positions.map((p) => p.token), { fallbackMax: f.MARKET_FALLBACK_MAX, full: false, paprikaKey: ctx.env.DEXPAPRIKA_API_KEY });
    markets = res.markets;
    marketsOk = res.complete; // a token missing from the fallback's few answers proves nothing, so it never counts as "gone"
    if (!res.complete) note(ctx, `prices from DexPaprika (DexScreener unavailable): ${markets.size} of ${positions.length}`);
  } catch (error) {
    note(ctx, `prices unavailable: ${errMsg(error)}`);
  }
  learnBnbUsd(ctx, markets.values());

  const statements: D1Stmt[] = [];
  for (const p of positions) {
    const m = markets.get(p.token);
    const priced = m !== undefined && m.priceUsd > 0;
    const peak = priced ? Math.max(p.peak_price_usd, m.priceUsd) : p.peak_price_usd;
    const manual = p.close_requested !== null;

    // A token that is missing from the market data for a long time (only counted while the price
    // request itself works) has most likely been rugged.
    let missingLong = false;
    if (!priced && marketsOk) {
      missingLong = ctx.now - (p.missing_since ?? ctx.now) >= MISSING_MS;
      if (p.missing_since === null) statements.push(stmt(ctx.db, 'UPDATE positions SET missing_since = ? WHERE id = ?', ctx.now, p.id));
    }

    let reason: string | null = null;
    if (p.status === 'open') {
      if (priced) {
        reason = exitReason(
          {
            entry: p.entry_price_usd,
            peak,
            price: m.priceUsd,
            entryLiquidity: p.entry_liquidity_usd,
            liquidity: m.labels.includes('dexpaprika') ? (p.entry_liquidity_usd ?? m.liquidityUsd) : m.liquidityUsd, // the fallback counts liquidity differently
            openedAt: p.opened_at,
            leaderSold: p.leader_sold_fraction,
            manual,
          },
          f,
          ctx.now,
        );
      } else if (manual) reason = 'manual';
      else if (missingLong) reason = 'no_price';
    }

    if (p.mode === 'live') {
      try {
        await stepLivePosition(ctx, p, priced ? m : undefined, reason, statements);
      } catch (error) {
        if ((error as Error).name === 'BudgetExceeded') break;
        note(ctx, `live position ${p.id}: ${errMsg(error)}`);
      }
      continue;
    }

    if (reason) {
      closeSimulated(ctx, p, priced ? m.priceUsd : reason === 'no_price' ? 0 : p.last_price_usd, reason, statements);
      result.closed += 1;
    } else if (priced && (peak !== p.peak_price_usd || Math.abs(m.priceUsd / p.last_price_usd - 1) > 0.002 || p.missing_since !== null)) {
      statements.push(
        stmt(ctx.db, 'UPDATE positions SET last_price_usd = ?, peak_price_usd = ?, missing_since = NULL WHERE id = ?', m.priceUsd, peak, p.id),
      );
    }
  }
  if (statements.length > 0) await ctx.db.batch(statements);
  return result;
}
