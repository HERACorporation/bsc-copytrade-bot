import { all, one } from '../db.ts';
import { dur, localDay, localHour, localTime, pct } from '../format.ts';
import { DAY_MS, utcDay } from '../util.ts';
import type { Ctx } from './ctx.ts';
import type { DexSyncResult } from './dtWallets.ts';
import type { DiscoveryResult } from './discovery.ts';
import { modeFa, tokenLink } from './messages.ts';
import { simulatedResult } from './positions.ts';
import type { PositionRow } from './rows.ts';
import type { AnalysisResult } from './wallets.ts';

export interface CycleSummary {
  discovery?: DiscoveryResult;
  queued?: { scanned: number; queued: number };
  analysis?: AnalysisResult;
  dex?: DexSyncResult;
}

/** Profit or loss of an open position at its last known price, after taxes. */
export function unrealizedPct(p: PositionRow): number {
  if (p.mode === 'live') return ((p.last_price_usd / p.entry_price_usd) * (1 - p.sell_tax / 100) - 1) * 100;
  return simulatedResult(p, p.last_price_usd).pnlPct;
}

export function positionLine(p: PositionRow, now: number): string {
  const pnl = unrealizedPct(p);
  const state = p.status === 'opening' ? ' ⏳ در حال خرید' : p.status === 'closing' ? ' ⏳ در حال فروش' : '';
  const sold = p.leader_sold_fraction > 0 ? ` · مرجع ${Math.round(p.leader_sold_fraction * 100)}٪ فروخته` : '';
  return `${pnl >= 0 ? '🟢' : '🔴'} ${tokenLink(p.symbol, p.token)} <b>${pct(pnl, 1)}</b> (${modeFa(p.mode)}) · ${dur(now - p.opened_at)}${sold}${state} · <code>#${p.id}</code>`;
}

export function closedLine(p: PositionRow): string {
  return `${(p.pnl_pct ?? 0) >= 0 ? '✅' : '❌'} ${tokenLink(p.symbol, p.token)} <b>${p.pnl_pct === null ? '—' : pct(p.pnl_pct, 1)}</b> (${modeFa(p.mode)})`;
}

const manualLine = (ctx: Ctx): string => `🎯 حالت manual: <b>${ctx.cfg.manual!.length}</b> کیف پول انتخابی`;

async function walletCounts(ctx: Ctx): Promise<Record<string, number>> {
  const rows = await all<{ status: string; n: number }>(ctx.db, 'SELECT status, COUNT(*) AS n FROM wallets GROUP BY status');
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

/** Lines that describe the discovery side of a cycle. */
function cycleLines(c: CycleSummary): string[] {
  const lines: string[] = [];
  const d = c.discovery;
  if (d && d.passed.length > 0) {
    lines.push(
      `🔎 توکن‌های جدیدی که از فیلتر مرحله ۱ رد شدند: ${d.passed
        .slice(0, 6)
        .map((t) => `${tokenLink(t.symbol, t.address)} (${pct(t.h1)} در 1h)`)
        .join('، ')}`,
    );
  }
  if (c.queued && c.queued.queued > 0) lines.push(`👀 ${c.queued.queued} کیف پول کاندید از ${c.queued.scanned} توکن به صف بررسی اضافه شد`);
  if (c.dex && (c.dex.added > 0 || c.dex.dropped > 0)) {
    lines.push(`🧭 DexTrading: ${c.dex.added} کیف پول اضافه، ${c.dex.dropped} حذف (از ${c.dex.ranked} تریدر رتبه‌بندی‌شده)`);
  }
  if (c.analysis && (c.analysis.added > 0 || c.analysis.dropped > 0)) {
    lines.push(`👛 واچ‌لیست: ${c.analysis.added} اضافه، ${c.analysis.dropped} حذف`);
  }
  return lines;
}

/**
 * The report sent every REPORT_EVERY_MIN minutes: the watched tokens/positions and what happened since the last
 * report. When nothing is open and nothing happened, nothing is sent (a short "alive" message goes out every 6 hours).
 */
export async function sendPeriodicReport(ctx: Ctx, cycle: CycleSummary): Promise<void> {
  const gap = ctx.cfg.filters.REPORT_EVERY_MIN * 60_000;
  const last = ctx.kv.num('report:last', 0);
  if (last > 0 && ctx.now - last < gap - 90_000) return;
  const text = await buildReport(ctx, last > 0 ? last : ctx.now - gap, cycle, false);
  if (text === null) {
    if (ctx.now - ctx.kv.num('report:heartbeat', 0) > 6 * 3_600_000) {
      ctx.kv.set('report:heartbeat', String(ctx.now));
      const w = await walletCounts(ctx);
      const followed = ctx.cfg.manual ? `حالت manual با ${ctx.cfg.manual.length} کیف پول انتخابی` : `${w.watching ?? 0} کیف پول در واچ‌لیست، ${w.queued ?? 0} در صف بررسی`;
      ctx.out.push(`💓 ربات فعال است — ${followed}. موقعیت بازی وجود ندارد.`);
    }
    return;
  }
  ctx.kv.set('report:last', String(ctx.now));
  ctx.kv.set('report:heartbeat', String(ctx.now)); // a real report is proof of life too
  ctx.out.push(text);
}

/** Builds the report text. Returns null when there is nothing to report (unless `always`). */
export async function buildReport(ctx: Ctx, since: number, cycle: CycleSummary, always: boolean): Promise<string | null> {
  const active = await all<PositionRow>(ctx.db, `SELECT * FROM positions WHERE status IN ('opening', 'open', 'closing') ORDER BY opened_at DESC LIMIT 15`);
  const closed = await all<PositionRow>(ctx.db, `SELECT * FROM positions WHERE status = 'closed' AND closed_at > ? AND close_reason != 'buy_failed' ORDER BY closed_at DESC LIMIT 8`, since);
  const signalRows = await all<{ state: string; n: number }>(ctx.db, 'SELECT state, COUNT(*) AS n FROM signals WHERE created_at > ? GROUP BY state', since);
  const signals = Object.fromEntries(signalRows.map((r) => [r.state, r.n]));
  const extra = cycleLines(cycle);

  const news = closed.length + (signals.passed ?? 0) + (signals.rejected ?? 0) + extra.length;
  if (!always && active.length === 0 && news === 0) return null;

  const w = await walletCounts(ctx);
  const lines = [`📊 <b>گزارش</b> · ${localTime(ctx.now, ctx.cfg.tzOffsetMin)}`];
  const followed = ctx.cfg.manual ? manualLine(ctx) : `👛 واچ‌لیست: <b>${w.watching ?? 0}</b> کیف پول · در صف بررسی: ${w.queued ?? 0}`;
  lines.push(`${followed}${ctx.kv.get('paused') === '1' ? ' · ⏸ کپی‌ترید متوقف است' : ''}${ctx.cfg.safety ? '' : ' · ⚠️ safety خاموش'}`);
  if (active.length > 0) {
    lines.push('', `📈 <b>توکن‌های در رصد / موقعیت‌های باز (${active.length})</b>`);
    for (const p of active) lines.push(positionLine(p, ctx.now));
  } else lines.push('', 'موقعیت بازی وجود ندارد.');

  const changes: string[] = [];
  if (signals.passed) changes.push(`${signals.passed} سیگنال معتبر`);
  if (signals.rejected) changes.push(`${signals.rejected} سیگنال ردشده`);
  if (changes.length > 0 || closed.length > 0 || extra.length > 0) {
    lines.push('', '🆕 <b>از گزارش قبلی</b>');
    if (changes.length > 0) lines.push(changes.join(' · '));
    for (const p of closed) lines.push(`بسته شد: ${closedLine(p)}`);
    lines.push(...extra);
  }
  return lines.join('\n');
}

/** Once a day at DAILY_REPORT_HOUR (local time): results of the last 24 hours. */
export async function maybeDailyReport(ctx: Ctx): Promise<void> {
  const f = ctx.cfg.filters;
  const tz = ctx.cfg.tzOffsetMin;
  if (localHour(ctx.now, tz) !== f.DAILY_REPORT_HOUR) return;
  const key = `daily:sent:${localDay(ctx.now, tz)}`;
  if (ctx.kv.get(key)) return;
  ctx.kv.set(key, '1');

  const since = ctx.now - DAY_MS;
  const signalRows = await all<{ state: string; n: number }>(ctx.db, 'SELECT state, COUNT(*) AS n FROM signals WHERE created_at > ? GROUP BY state', since);
  const signals = Object.fromEntries(signalRows.map((r) => [r.state, r.n]));
  const results = await all<{ mode: string; n: number; wins: number; bnb: number | null; avg: number | null }>(
    ctx.db,
    `SELECT mode, COUNT(*) AS n, SUM(pnl_pct > 0) AS wins, SUM(pnl_bnb) AS bnb, AVG(pnl_pct) AS avg
     FROM positions WHERE status = 'closed' AND closed_at > ? AND close_reason != 'buy_failed' GROUP BY mode`,
    since,
  );
  const best = await one<{ symbol: string | null; token: string; pnl_pct: number }>(
    ctx.db, `SELECT symbol, token, pnl_pct FROM positions WHERE closed_at > ? AND pnl_pct IS NOT NULL ORDER BY pnl_pct DESC LIMIT 1`, since,
  );
  const worst = await one<{ symbol: string | null; token: string; pnl_pct: number }>(
    ctx.db, `SELECT symbol, token, pnl_pct FROM positions WHERE closed_at > ? AND pnl_pct IS NOT NULL ORDER BY pnl_pct ASC LIMIT 1`, since,
  );
  const tokens = await one<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM tokens WHERE source = 'discovery' AND status = 'passed' AND first_seen_at > ?`, since);
  const w = await walletCounts(ctx);

  const lines = [`🗓 <b>گزارش روزانه</b> — ۲۴ ساعت گذشته`];
  lines.push(ctx.cfg.manual ? manualLine(ctx) : `👛 واچ‌لیست: ${w.watching ?? 0} کیف پول · صف: ${w.queued ?? 0} · ردشده: ${w.rejected ?? 0}`);
  lines.push(`🔎 توکن‌های جدید از فیلتر مرحله ۱: ${tokens?.n ?? 0}`);
  lines.push(
    `🟢 سیگنال‌ها: ${signals.passed ?? 0} معتبر · ${signals.rejected ?? 0} ردشده · ${signals.skipped ?? 0} نادیده · ${signals.expired ?? 0} منقضی`,
  );
  if (results.length === 0) lines.push('📉 موقعیتی بسته نشد.');
  for (const r of results) {
    lines.push(
      `📉 ${modeFa(r.mode)}: ${r.n} بسته‌شده · ${r.wins ?? 0} سودده · میانگین ${pct(r.avg ?? 0, 1)}${r.mode === 'watch' ? '' : ` · مجموع ${(r.bnb ?? 0) >= 0 ? '+' : ''}${(r.bnb ?? 0).toFixed(4)} BNB`}`,
    );
  }
  if (best) lines.push(`🏆 بهترین: ${tokenLink(best.symbol, best.token)} ${pct(best.pnl_pct, 1)}`);
  if (worst && worst.token !== best?.token) lines.push(`💔 بدترین: ${tokenLink(worst.symbol, worst.token)} ${pct(worst.pnl_pct, 1)}`);
  if (ctx.env.MOBULA_API_KEY) {
    const used = ctx.kv.num(`mobula:credits:${utcDay(ctx.now)}`);
    lines.push(`🔑 اعتبار Mobula امروز: ${used} از ${f.MOBULA_DAILY_CREDITS}`);
  }
  ctx.out.push(lines.join('\n'));
}

