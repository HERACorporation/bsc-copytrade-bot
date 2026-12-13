import { PANCAKE_V2_ROUTER, TRANSFER_TOPIC } from '../chain/constants.ts';
import { addressToTopic } from '../chain/abi.ts';
import { signerFactory } from '../chain/signer.ts';
import { FILTER_DEFAULTS, isFilterKey, resetOverrides, saveOverride, type FilterKey } from '../config.ts';
import { runJob, type Ctx } from '../core/ctx.ts';
import { closedLine, buildReport, positionLine } from '../core/report.ts';
import type { PositionRow, SignalRow, WalletRowFull } from '../core/rows.ts';
import { makeMobula } from '../core/wallets.ts';
import { tokenLink } from '../core/messages.ts';
import type { TokenRow } from '../core/tokens.ts';
import { all, exec, one } from '../db.ts';
import { dur, esc, links, localTime, pct, price, short, usd } from '../format.ts';
import { checkSecurity } from '../sources/security.ts';
import { screenAddress } from '../sources/goplusAddress.ts';
import { fetchMarkets } from '../sources/dexscreener.ts';
import { paprikaMarket } from '../sources/dexpaprika.ts';
import { copyTraders, smartMoneyCoins } from '../sources/dextrading.ts';
import { hasMetrics, judgeCard } from '../core/dexScore.ts';
import { trendingTokens } from '../sources/geckoterminal.ts';
import { makeDextools } from '../sources/dextools.ts';
import type { Env } from '../types.ts';
import { errMsg, isAddress, lc, utcDay } from '../util.ts';

export interface TelegramUpdate {
  message?: { chat?: { id?: number | string }; text?: string };
}

type Handler = (ctx: Ctx, args: string[]) => Promise<string | string[]>;

export const COMMAND_MENU: { command: string; description: string }[] = [
  { command: 'status', description: 'وضعیت ربات و سرویس‌ها' },
  { command: 'report', description: 'گزارش همین الان' },
  { command: 'wallets', description: 'واچ‌لیست کیف پول‌ها' },
  { command: 'rejected', description: 'کیف پول‌های ردشده و دلیل‌شان' },
  { command: 'tokens', description: 'توکن‌هایی که از فیلتر عبور کردند' },
  { command: 'positions', description: 'موقعیت‌های باز و بسته' },
  { command: 'signals', description: 'آخرین سیگنال‌ها' },
  { command: 'filters', description: 'فیلترها و مقدار فعلی' },
  { command: 'pause', description: 'توقف باز کردن موقعیت جدید' },
  { command: 'resume', description: 'ادامه‌ی کپی‌ترید' },
  { command: 'selftest', description: 'تست اتصال به همه‌ی سرویس‌ها' },
  { command: 'help', description: 'راهنما' },
];

const HELP = [
  '🤖 <b>ربات کپی‌ترید میم‌کوین BSC</b>',
  '',
  '<b>گزارش‌ها</b>',
  '/status — وضعیت سیستم و سرویس‌ها',
  '/report — گزارش همین الان',
  '/wallets — واچ‌لیست · <code>/wallet 0x…</code> جزئیات یک کیف پول',
  '/rejected — کیف پول‌های ردشده و دلیل دقیق ردشدن هرکدام',
  '/tokens — توکن‌هایی که از فیلتر مرحله ۱ عبور کردند',
  '/positions — موقعیت‌های باز و آخرین بسته‌شده‌ها',
  '/signals — آخرین خریدهای کیف پول‌های واچ‌لیست',
  '',
  '<b>کنترل</b>',
  '<code>/add 0x…</code> افزودن دستی کیف پول · <code>/remove 0x…</code> حذف دائمی',
  '<code>/mute 0x…</code> بی‌صدا کردن · <code>/unmute 0x…</code>',
  '<code>/close ID</code> بستن دستی موقعیت · <code>/close all</code> بستن همه',
  '/pause — باز نشدن موقعیت جدید · /resume — ادامه',
  '',
  '<b>فیلترها</b>',
  '/filters — همه‌ی آستانه‌ها',
  '<code>/set NAME VALUE</code> تغییر یک آستانه · <code>/reset [NAME]</code> بازگشت به پیش‌فرض',
  '',
  '/selftest — بررسی اتصال به DexTrading، DexScreener، DexPaprika، GeckoTerminal، GoPlus، honeypot.is و RPC (Mobula اختیاری)',
].join('\n');

const ago = (ctx: Ctx, key: string): string => {
  const at = ctx.kv.num(key, 0);
  return at > 0 ? `${dur(ctx.now - at)} پیش` : 'هنوز اجرا نشده';
};

// ---------------------------------------------------------------- status

async function status(ctx: Ctx): Promise<string> {
  const money = ctx.cfg.money;
  const w = Object.fromEntries((await all<{ status: string; n: number }>(ctx.db, 'SELECT status, COUNT(*) AS n FROM wallets GROUP BY status')).map((r) => [r.status, r.n]));
  const t = Object.fromEntries((await all<{ status: string; n: number }>(ctx.db, 'SELECT status, COUNT(*) AS n FROM tokens GROUP BY status')).map((r) => [r.status, r.n]));
  const p = Object.fromEntries(
    (await all<{ mode: string; n: number }>(ctx.db, `SELECT mode, COUNT(*) AS n FROM positions WHERE status IN ('opening', 'open', 'closing') GROUP BY mode`)).map((r) => [r.mode, r.n]),
  );
  const pending = (await one<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM signals WHERE state = 'pending'`))?.n ?? 0;

  const lines = ['🩺 <b>وضعیت سیستم</b>'];
  lines.push(`حالت معامله: <b>${money.mode === 'live' ? '⚠️ واقعی (live)' : 'شبیه‌سازی (paper)'}</b>${ctx.kv.get('paused') === '1' ? ' · ⏸ متوقف' : ''}`);
  lines.push(`مبلغ هر خرید ${money.buyBnb} BNB · حداکثر ${money.maxOpen} موقعیت · سقف خرید روزانه ${money.maxDailyBuyBnb} BNB · سقف ضرر روزانه ${money.dailyLossLimitBnb} BNB`);
  lines.push('');
  lines.push(`⏱ مانیتور (هر دقیقه): ${ago(ctx, 'run:monitor:at')} · چرخه‌ی ۱۰ دقیقه‌ای: ${ago(ctx, 'run:cycle:at')}`);
  for (const job of ['monitor', 'cycle']) {
    const stats = ctx.kv.get(`run:${job}:stats`);
    const err = ctx.kv.get(`run:${job}:err`);
    if (stats) lines.push(`${job}: ${stats}`);
    if (err) lines.push(`⚠️ ${job}: ${esc(err.slice(0, 300))}`);
  }
  lines.push('');
  lines.push(`👛 کیف پول‌ها: ${w.watching ?? 0} در واچ‌لیست · ${w.queued ?? 0} در صف · ${w.paused ?? 0} بی‌صدا · ${w.rejected ?? 0} ردشده`);
  lines.push(`🔎 توکن‌ها: ${t.passed ?? 0} عبورکرده · ${t.rejected ?? 0} ردشده`);
  lines.push(`📈 موقعیت‌های فعال: ${p.paper ?? 0} شبیه‌سازی · ${p.live ?? 0} واقعی · ${p.watch ?? 0} فقط رصد · سیگنال در انتظار: ${pending}`);
  if (ctx.env.MOBULA_API_KEY) lines.push(`🔑 اعتبار Mobula امروز: ${ctx.kv.num(`mobula:credits:${utcDay(ctx.now)}`)} از ${ctx.cfg.filters.MOBULA_DAILY_CREDITS}`);
  const resting = [...ctx.budget.cooldowns].filter(([, until]) => until > ctx.now);
  if (resting.length > 0) lines.push(`⏸ سرویس‌های در استراحت (۴۲۹): ${resting.map(([host, until]) => `${host} (${Math.ceil((until - ctx.now) / 60_000)} دقیقه)`).join('، ')}`);

  const cursor = ctx.kv.num('monitor:block', 0);
  if (ctx.rpc && cursor > 0) {
    try {
      const head = await ctx.rpc.blockNumber();
      lines.push(`⛓ بلاک فعلی ${head} · مانیتور ${head - cursor} بلاک عقب‌تر (حدود ${dur((head - cursor) * 450)})`);
    } catch (error) {
      lines.push(`⛓ RPC پاسخ نداد: ${esc(errMsg(error).slice(0, 120))}`);
    }
  }
  const missing: string[] = [];
  if (!ctx.env.BSC_RPC_URL) missing.push('BSC_RPC_URL (بدون آن مانیتور کیف پول‌ها کار نمی‌کند)');
  if (money.mode === 'live' && !ctx.env.PRIVATE_KEY) missing.push('PRIVATE_KEY (برای حالت live)');
  if (missing.length > 0) lines.push('', '❗ تنظیم نشده:', ...missing.map((m) => `• ${m}`));
  return lines.join('\n');
}

// ---------------------------------------------------------------- wallets

const walletLink = (a: string): string => `<a href="${links.wallet(a)}">${short(a)}</a>`;

async function wallets(ctx: Ctx, args: string[]): Promise<string> {
  const n = Math.min(30, Math.max(1, Number(args[0]) || 15));
  const rows = await all<WalletRowFull>(ctx.db, `SELECT * FROM wallets WHERE status IN ('watching', 'paused') ORDER BY score DESC LIMIT ?`, n);
  if (rows.length === 0) return 'هنوز کیف پولی در واچ‌لیست نیست. کشف کیف پول‌ها در چرخه‌ی ۱۰ دقیقه‌ای انجام می‌شود (از DexTrading، و در صورت داشتن کلید از Mobula). با <code>/add 0x…</code> هم می‌توانید دستی اضافه کنید.';
  const lines = [`👛 <b>واچ‌لیست</b> (${rows.length} کیف پول برتر)`];
  rows.forEach((w, i) => {
    const stats = w.source === 'manual' && w.win_rate === null ? 'اضافه‌شده‌ی دستی' : `Win ${((w.win_rate ?? 0) * 100).toFixed(0)}% · PnL ${usd(w.realized_pnl_usd ?? 0)} · ${w.closed_tokens ?? 0} توکن`;
    lines.push(`${i + 1}. ${walletLink(w.address)}${w.status === 'paused' ? ' 🔇' : ''} — امتیاز <b>${w.score}</b> · ${stats}`);
  });
  return lines.join('\n');
}

/** The wallets the bot turned away lately, each with the exact reasons: the way to see which rule does the work and which one needs tuning. */
async function rejected(ctx: Ctx, args: string[]): Promise<string[]> {
  const n = Math.min(30, Math.max(1, Number(args[0]) || 10));
  const rows = await all<WalletRowFull>(ctx.db, `SELECT * FROM wallets WHERE status = 'rejected' ORDER BY analyzed_at DESC LIMIT ?`, n);
  if (rows.length === 0) return ['هنوز کیف پولی رد نشده است.'];
  const blocks = rows.map((w) => {
    let reasons: string[] = [];
    try {
      const parsed = JSON.parse(w.reasons) as unknown;
      if (Array.isArray(parsed)) reasons = parsed.map(String);
    } catch {
      /* no readable reasons */
    }
    const stats = w.win_rate === null ? '' : ` · Win ${(w.win_rate * 100).toFixed(0)}% · PnL ${usd(w.realized_pnl_usd ?? 0)} · ${w.closed_tokens ?? 0} توکن`;
    return [`${walletLink(w.address)} (${w.source}${w.analyzed_at ? `, ${dur(ctx.now - w.analyzed_at)} پیش` : ''}) — امتیاز ${w.score}${stats}`, ...reasons.slice(0, 4).map((r) => `   • ${esc(r.slice(0, 140))}`)].join('\n');
  });
  const out: string[] = [];
  let current = [`🚫 <b>آخرین کیف پول‌های ردشده</b> (${rows.length}) — هر کدام با دلیل دقیق. برای نرم‌تر کردن یک قانون: <code>/set NAME VALUE</code> (فهرست: /filters)`];
  for (const block of blocks) {
    if ((current.join('\n\n') + block).length > 3500) {
      out.push(current.join('\n\n'));
      current = [];
    }
    current.push(block);
  }
  out.push(current.join('\n\n'));
  return out;
}

async function walletDetail(ctx: Ctx, args: string[]): Promise<string> {
  const address = lc(args[0] ?? '');
  if (!isAddress(address)) return 'آدرس معتبر بدهید: <code>/wallet 0x…</code>';
  const w = await one<WalletRowFull>(ctx.db, 'SELECT * FROM wallets WHERE address = ?', address);
  if (!w) return 'این کیف پول در دیتابیس نیست.';
  const hits = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM wallet_hits WHERE wallet = ?', address))?.n ?? 0;
  const recent = await all<SignalRow>(ctx.db, 'SELECT * FROM signals WHERE wallet = ? ORDER BY id DESC LIMIT 5', address);
  const lines = [`👛 ${walletLink(address)} — وضعیت: <b>${w.status}</b> (${w.source})`];
  lines.push(`امتیاز ${w.score} · Win ${((w.win_rate ?? 0) * 100).toFixed(0)}% · PnL ${usd(w.realized_pnl_usd ?? 0)} · ROI ${w.roi === null ? '—' : pct(w.roi * 100)}`);
  lines.push(`${w.closed_tokens ?? 0} توکن بسته‌شده · ${w.big_wins ?? '—'} برد بالای +۵۰٪ · بهترین رشته‌ی برد ${w.win_streak ?? '—'} · ${w.active_days ?? '—'} روز فعال · سن ${w.wallet_age_days === null ? '—' : w.wallet_age_days.toFixed(0) + ' روز'}`);
  lines.push(`پمپ‌های کشف‌شده‌ای که در آن‌ها سود کرده: ${hits}`);
  try {
    const reasons = JSON.parse(w.reasons) as string[];
    if (reasons.length > 0) lines.push('دلیل: ' + esc(reasons.slice(0, 3).join(' ؛ ')));
  } catch {
    /* ignore */
  }
  if (recent.length > 0) {
    lines.push('', 'آخرین خریدها:');
    for (const s of recent) lines.push(`• ${tokenLink(s.symbol, s.token)} — ${s.state} (${dur(ctx.now - s.bought_at)} پیش)`);
  }
  return lines.join('\n');
}

async function addWallet(ctx: Ctx, args: string[]): Promise<string> {
  const address = lc(args[0] ?? '');
  if (!isAddress(address)) return 'آدرس معتبر بدهید: <code>/add 0x…</code>';
  await exec(
    ctx.db,
    `INSERT INTO wallets (address, status, source, added_at, analyzed_at, next_check_at) VALUES (?, 'watching', 'manual', ?, ?, 0)
     ON CONFLICT(address) DO UPDATE SET status = 'watching', source = 'manual'`,
    address, ctx.now, ctx.now,
  );
  return `✅ ${walletLink(address)} به واچ‌لیست اضافه شد (بدون بررسی فیلترها). خریدهایش از دقیقه‌ی بعد رصد می‌شود.`;
}

async function removeWallet(ctx: Ctx, args: string[]): Promise<string> {
  const address = lc(args[0] ?? '');
  if (!isAddress(address)) return 'آدرس معتبر بدهید: <code>/remove 0x…</code>';
  await exec(
    ctx.db,
    `INSERT INTO wallets (address, status, source, added_at, next_check_at) VALUES (?, 'removed', 'manual', ?, 0)
     ON CONFLICT(address) DO UPDATE SET status = 'removed'`,
    address, ctx.now,
  );
  return `🗑 ${walletLink(address)} حذف شد و دیگر خودکار اضافه نمی‌شود.`;
}

async function muteWallet(ctx: Ctx, args: string[], mute: boolean): Promise<string> {
  const address = lc(args[0] ?? '');
  if (!isAddress(address)) return `آدرس معتبر بدهید: <code>/${mute ? 'mute' : 'unmute'} 0x…</code>`;
  const changed = await exec(ctx.db, 'UPDATE wallets SET status = ? WHERE address = ? AND status = ?', mute ? 'paused' : 'watching', address, mute ? 'watching' : 'paused');
  if (changed === 0) return 'کیف پولی با این وضعیت پیدا نشد.';
  return mute ? `🔇 ${walletLink(address)} بی‌صدا شد (دیگر رصد نمی‌شود).` : `🔔 ${walletLink(address)} دوباره رصد می‌شود.`;
}

// ---------------------------------------------------------------- tokens, positions, signals

async function tokens(ctx: Ctx): Promise<string> {
  const rows = await all<TokenRow>(ctx.db, `SELECT * FROM tokens WHERE status = 'passed' ORDER BY last_checked_at DESC LIMIT 12`);
  const rejected = (await one<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM tokens WHERE status = 'rejected' AND last_checked_at > ?`, ctx.now - 86_400_000))?.n ?? 0;
  if (rows.length === 0) return `هنوز توکنی از فیلتر مرحله ۱ عبور نکرده (${rejected} توکن در ۲۴ ساعت گذشته رد شد).`;
  const lines = [`🔎 <b>توکن‌هایی که از فیلتر عبور کردند</b> (${rejected} توکن در ۲۴ ساعت گذشته رد شد)`];
  for (const t of rows) {
    lines.push(
      `• ${tokenLink(t.symbol, t.address)} · $${price(t.price_usd ?? 0)} · 1h ${pct(t.change_h1 ?? 0)} · 24h ${pct(t.change_h24 ?? 0)} · نقدینگی ${usd(t.liquidity_usd ?? 0)} · ${dur(ctx.now - t.last_checked_at)} پیش`,
    );
  }
  return lines.join('\n');
}

async function positions(ctx: Ctx): Promise<string> {
  const active = await all<PositionRow>(ctx.db, `SELECT * FROM positions WHERE status IN ('opening', 'open', 'closing') ORDER BY opened_at DESC LIMIT 20`);
  const closed = await all<PositionRow>(ctx.db, `SELECT * FROM positions WHERE status = 'closed' AND close_reason != 'buy_failed' ORDER BY closed_at DESC LIMIT 6`);
  const lines = ['📈 <b>موقعیت‌های باز / در رصد</b>'];
  if (active.length === 0) lines.push('موردی نیست.');
  for (const p of active) lines.push(positionLine(p, ctx.now));
  if (closed.length > 0) {
    lines.push('', '🏁 <b>آخرین بسته‌شده‌ها</b>');
    for (const p of closed) lines.push(`${closedLine(p)} · ${dur(ctx.now - (p.closed_at ?? ctx.now))} پیش`);
  }
  return lines.join('\n');
}

const STATE_ICON: Record<string, string> = { passed: '🟢', rejected: '🔴', skipped: '⚪', expired: '⌛', pending: '⏳' };

async function signals(ctx: Ctx): Promise<string> {
  const rows = await all<SignalRow>(ctx.db, 'SELECT * FROM signals ORDER BY id DESC LIMIT 10');
  if (rows.length === 0) return 'هنوز خریدی از کیف پول‌های واچ‌لیست دیده نشده.';
  const lines = ['📡 <b>آخرین خریدهای کیف پول‌های واچ‌لیست</b>'];
  for (const s of rows) {
    let reason = '';
    try {
      const reasons = JSON.parse(s.reasons) as string[];
      if (reasons.length > 0) reason = ` — ${esc(reasons[0]!.slice(0, 70))}`;
    } catch {
      /* ignore */
    }
    lines.push(`${STATE_ICON[s.state] ?? '•'} ${tokenLink(s.symbol, s.token)} ← ${walletLink(s.wallet)} · ${dur(ctx.now - s.bought_at)} پیش${reason}`);
  }
  return lines.join('\n');
}

async function closePosition(ctx: Ctx, args: string[]): Promise<string> {
  const target = (args[0] ?? '').toLowerCase();
  if (target === 'all') {
    const n = await exec(ctx.db, `UPDATE positions SET close_requested = 'manual', sell_attempts = 0 WHERE status IN ('open', 'opening', 'closing')`);
    return n > 0 ? `🔒 درخواست بستن ${n} موقعیت ثبت شد؛ تا یک دقیقه‌ی دیگر اجرا می‌شود.` : 'موقعیت بازی نیست.';
  }
  const id = Number(target);
  if (!Number.isInteger(id) || id <= 0) return 'شماره‌ی موقعیت را بدهید: <code>/close 17</code> (شماره در /positions کنار هر ردیف است) یا <code>/close all</code>';
  const n = await exec(ctx.db, `UPDATE positions SET close_requested = 'manual', sell_attempts = 0 WHERE id = ? AND status IN ('open', 'opening', 'closing')`, id);
  return n > 0 ? `🔒 درخواست بستن موقعیت #${id} ثبت شد؛ تا یک دقیقه‌ی دیگر اجرا می‌شود.` : 'موقعیت باز با این شماره پیدا نشد.';
}

// ---------------------------------------------------------------- filters

const GROUPS: { title: string; keys: FilterKey[] }[] = [
  { title: 'مرحله ۱ — پامپ و بازار', keys: ['PUMP_H1_PCT', 'PUMP_H6_PCT', 'PUMP_H24_PCT', 'MIN_TOKEN_AGE_MIN', 'MAX_TOKEN_AGE_DAYS', 'MIN_LIQUIDITY_USD', 'MIN_VOLUME_H24_USD', 'MIN_TXNS_H1', 'MIN_MCAP_USD', 'MAX_MCAP_USD'] },
  { title: 'امنیت توکن', keys: ['MAX_BUY_TAX_PCT', 'MAX_SELL_TAX_PCT', 'MAX_CREATOR_PCT', 'MAX_OWNER_PCT', 'MAX_TOP10_PCT', 'MIN_LP_LOCKED_PCT', 'MIN_HOLDERS', 'TOKEN_RECHECK_MIN'] },
  { title: 'سیگنال خرید', keys: ['SIGNAL_MIN_TOKEN_AGE_MIN', 'SIGNAL_MIN_LIQUIDITY_USD', 'SIGNAL_REQUIRE_PUMP', 'MAX_CHASE_PCT', 'MIN_LEADER_BUY_USD', 'MAX_SIGNAL_DELAY_MIN', 'NOTIFY_REJECTED'] },
  { title: 'مرحله ۲ — انتخاب کیف پول', keys: ['CANDIDATE_MIN_PNL_USD', 'CANDIDATE_MAX_SUPPLY_PCT', 'CANDIDATE_MAX_PER_TOKEN', 'WALLET_HISTORY_DAYS', 'WALLET_MAX_PAGES', 'MIN_WALLET_AGE_DAYS', 'MIN_CLOSED_TOKENS', 'MAX_CLOSED_TOKENS', 'MIN_WIN_RATE_PCT', 'MAX_WIN_RATE_PCT', 'MIN_REALIZED_PNL_USD', 'MIN_ROI_PCT', 'MIN_ACTIVE_DAYS', 'MIN_PROFITABLE_DAY_PCT', 'MIN_WIN_STREAK', 'MAX_TRADES_PER_ACTIVE_DAY', 'MIN_MEDIAN_HOLD_MIN', 'MAX_MEV_SHARE_PCT', 'MAX_INACTIVE_DAYS', 'MIN_SCORE', 'MAX_WATCHED_WALLETS', 'REEVAL_HOURS'] },
  { title: 'کیف پول از DexTrading', keys: ['DT_ENABLED', 'DT_PERIOD_DAYS', 'DT_RANK_EVERY_MIN', 'DT_TRADERS_LIMIT', 'DT_MIN_CLOSED', 'DT_MIN_ALLIN_RATIO', 'DT_MAX_CAUTIONS', 'DT_MAX_BEST_COIN_SHARE_PCT', 'DT_MAX_ZERO_COINS_PCT', 'DT_MAX_AVG_PROFIT_USD', 'DT_REQUIRE_GOOD_PICK', 'DT_ALLOW_SWING', 'DT_ALLOW_SCALPER', 'DT_ALLOW_HOLDER', 'DT_ONCHAIN_CHECK', 'DT_ADDRESS_SCREEN', 'MIN_WALLET_TXS', 'MAX_WALLET_TXS', 'MIN_WALLET_BNB', 'DT_MIN_SCORE', 'DT_RECHECK_PER_CYCLE', 'DT_COINS_EVERY_MIN', 'DT_COINS_LIMIT'] },
  { title: 'خروج از موقعیت', keys: ['TAKE_PROFIT_PCT', 'STOP_LOSS_PCT', 'TRAIL_ACTIVATE_PCT', 'TRAIL_PCT', 'MAX_HOLD_HOURS', 'LIQUIDITY_DROP_EXIT_PCT', 'COPY_SELL_PCT'] },
  { title: 'سرعت و بودجه', keys: ['REPORT_EVERY_MIN', 'DAILY_REPORT_HOUR', 'MOBULA_DAILY_CREDITS', 'MAX_TOKENS_PER_CYCLE', 'MAX_WALLETS_PER_CYCLE', 'MARKET_FALLBACK_MAX', 'SECURITY_MIN_SOURCES'] },
];

async function filters(ctx: Ctx): Promise<string[]> {
  const out: string[] = [];
  let current = ['🎛 <b>فیلترها</b> (✏️ = تغییر داده‌شده · <code>/set NAME VALUE</code> · مقدار ۰ در حدّهای «حداکثر» یعنی خاموش)'];
  for (const g of GROUPS) {
    const block = [`\n<b>${g.title}</b>`];
    for (const key of g.keys) {
      const value = ctx.cfg.filters[key];
      block.push(`<code>${key}</code> = ${value}${value !== FILTER_DEFAULTS[key] ? ` ✏️ (پیش‌فرض ${FILTER_DEFAULTS[key]})` : ''}`);
    }
    if ((current.join('\n') + block.join('\n')).length > 3500) {
      out.push(current.join('\n'));
      current = [];
    }
    current.push(...block);
  }
  out.push(current.join('\n'));
  return out;
}

async function setFilter(ctx: Ctx, args: string[]): Promise<string> {
  const key = (args[0] ?? '').toUpperCase();
  const value = Number(args[1]);
  if (!isFilterKey(key)) return 'نام فیلتر نامعتبر است. لیست: /filters';
  if (!Number.isFinite(value) || value < 0 || args[1] === undefined || args[1] === '') return 'مقدار باید یک عدد صفر یا مثبت باشد. مثال: <code>/set MIN_WIN_RATE_PCT 60</code>';
  saveOverride(ctx.kv, key, value);
  return `✅ <code>${key}</code> = <b>${value}</b> (پیش‌فرض ${FILTER_DEFAULTS[key]}). از اجرای بعدی اعمال می‌شود.`;
}

async function resetFilter(ctx: Ctx, args: string[]): Promise<string> {
  const key = (args[0] ?? '').toUpperCase();
  if (key === '') {
    resetOverrides(ctx.kv);
    return '♻️ همه‌ی فیلترها به مقدار پیش‌فرض برگشتند.';
  }
  if (!isFilterKey(key)) return 'نام فیلتر نامعتبر است. لیست: /filters';
  resetOverrides(ctx.kv, key);
  return `♻️ <code>${key}</code> به پیش‌فرض (${FILTER_DEFAULTS[key]}) برگشت.`;
}

// ---------------------------------------------------------------- self test

const CAKE = '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82';

/** One quick call to every service the bot depends on. This is how a new deployment is verified. */
async function selftest(ctx: Ctx): Promise<string> {
  const lines = ['🧪 <b>تست اتصال به سرویس‌ها</b>'];
  const check = async (name: string, body: () => Promise<string>): Promise<void> => {
    try {
      lines.push(`✅ ${name}: ${esc(await body())}`);
    } catch (error) {
      lines.push(`❌ ${name}: ${esc(errMsg(error).slice(0, 160))}`);
    }
  };
  const f = ctx.cfg.filters;
  // a self test really probes every service: the rest periods after earlier 429 answers are cleared first
  for (const host of ctx.budget.cooldowns.keys()) ctx.kv.del(`cool:${host}`);
  ctx.budget.cooldowns.clear();
  ctx.budget.pauseLengths.clear();
  ctx.budget.pauseKinds.clear();

  await check('DexTrading — تریدرهای برتر BSC', async () => {
    const traders = await copyTraders(ctx.budget, f.DT_PERIOD_DAYS <= 7 ? '7d' : '30d', 5, ctx.now, 'dayTrader');
    const first = traders[0];
    if (!first) throw new Error('لیست خالی یا ناخوانا (فرمت پاسخ عوض شده؟)');
    const verdict = judgeCard(first, f, ctx.now);
    const readable = traders.filter(hasMetrics).length;
    return `${traders.length} تریدر، ${readable} کارنامه‌ی خوانا · نمونه ${short(first.wallet)}: Win ${first.winRatePct === null ? '?' : first.winRatePct.toFixed(0) + '%'}، سود ${first.profitTakenUsd === null ? '?' : usd(first.profitTakenUsd)}، نظر «${first.verdict || '—'}»، قاضی: ${verdict.ok ? 'قبول' : 'رد (' + (verdict.reasons[0] ?? '?') + ')'}`;
  });
  await check('DexTrading — کوین‌های سمارت‌مانی', async () => {
    const r = await smartMoneyCoins(ctx.budget, 5);
    if (r.coins === 0) return 'وصل است، لیست خالی';
    return `${r.coins} کوین، ${r.found.length} آدرس قرارداد${r.found.length === 0 ? ' (سرور آدرس نمی‌دهد، پس برای مرحله ۱ استفاده نمی‌شود)' : ''}`;
  });
  await check('GeckoTerminal (trending)', async () => {
    const found = await trendingTokens(ctx.budget, '1h');
    if (found.length === 0) throw new Error('پاسخ خالی');
    return `${found.length} توکن`;
  });
  let screenerPrice = 0;
  await check('DexScreener (بازار)', async () => {
    const m = (await fetchMarkets(ctx.budget, [CAKE])).get(CAKE);
    if (!m) throw new Error('توکن آزمایشی پیدا نشد');
    screenerPrice = m.priceUsd;
    return `قیمت CAKE $${price(m.priceUsd)}، نقدینگی ${usd(m.liquidityUsd)}`;
  });
  await check('DexPaprika (پشتیبان قیمت)', async () => {
    let plan = '';
    const m = await paprikaMarket(ctx.budget, CAKE, true, { key: ctx.env.DEXPAPRIKA_API_KEY, strict: true, observe: (r) => (plan = r.headers.get('x-api-plan') ?? '') });
    if (!m) throw new Error('DexPaprika توکن آزمایشی را نمی‌شناسد (۴۰۴)');
    const gap = screenerPrice > 0 ? Math.abs(m.priceUsd / screenerPrice - 1) * 100 : null;
    const compare = gap === null ? '' : gap <= 10 ? ' · با DexScreener هم‌خوان' : ` · ⚠️ ${gap.toFixed(0)}٪ اختلاف قیمت با DexScreener`;
    const change = m.labels.includes('nochange') ? '⚠️ تغییر قیمت در پاسخ نیست (برای فیلتر پامپ مرحله ۱ بی‌فایده است)' : `24h ${m.change.h24.toFixed(1)}٪`;
    const planText = ctx.env.DEXPAPRIKA_API_KEY ? (plan === 'free' ? ' · کلید رایگان فعال' : plan ? ` · ⚠️ کلید خوانده نشد، پلن «${plan}»` : ' · کلید فرستاده شد') : plan ? ` · بدون کلید (پلن ${plan}؛ سهمیه‌ی هر IP مشترک است)` : '';
    return `قیمت CAKE $${price(m.priceUsd)}، نقدینگی ${usd(m.liquidityUsd)}، ${change}، استخر ${m.pairAddress ? short(m.pairAddress) : 'نامعلوم'}${compare}${planText}`;
  });
  await check('GoPlus + honeypot.is (امنیت)', async () => {
    const r = await checkSecurity(ctx.budget, CAKE, f, new Set());
    if (r.status === 'unavailable') throw new Error(r.verdict.reasons.join(' ؛ '));
    return `هر دو پاسخ دادند (${r.status})`;
  });
  if (f.DT_ADDRESS_SCREEN > 0) {
    await check('GoPlus — غربال آدرس کیف پول', async () => {
      const flags = await screenAddress(ctx.budget, PANCAKE_V2_ROUTER); // a well-known address: it must come back clean
      return flags.length === 0 ? 'پاسخ داد (آدرس آزمایشی تمیز است)' : `پاسخ داد ولی آدرس آزمایشی علامت دارد: ${flags.join('، ')}`;
    });
  } else lines.push('➖ غربال آدرس GoPlus خاموش است (DT_ADDRESS_SCREEN = 0)');
  const dextools = makeDextools(ctx.env, ctx.budget, f);
  if (dextools) {
    await check('DEXTools (اختیاری)', async () => `${(await dextools.rankings()).length} توکن در رتبه‌بندی`);
  } else lines.push('➖ DEXTools: کلید تنظیم نشده (اختیاری است)');

  const mobula = makeMobula(ctx);
  if (mobula) {
    await check('Mobula (۱ اعتبار مصرف می‌شود)', async () => {
      const traders = await mobula.tokenTraders(CAKE, undefined, 5);
      if (traders.length === 0) throw new Error('لیست معامله‌گران خالی بود');
      return `${traders.length} معامله‌گر خوانده شد`;
    });
  } else lines.push('➖ Mobula: کلید ندارید (اختیاری است؛ کیف پول‌ها از DexTrading می‌آیند)');

  if (ctx.rpc) {
    const rpc = ctx.rpc;
    await check('RPC بلاک‌چین', async () => `بلاک ${await rpc.blockNumber()}`);
    await check('RPC — getLogs بدون آدرس (برای مانیتور لازم است)', async () => {
      const head = await rpc.blockNumber();
      const [logs] = await rpc.getLogsBatch([{ fromBlock: head - 5, toBlock: head - 1, topics: [TRANSFER_TOPIC, null, [addressToTopic(CAKE)]] }]);
      if (!logs) throw new Error('این RPC فیلتر بدون آدرس را نمی‌پذیرد؛ یک سرویس‌دهنده‌ی دیگر (NodeReal / Ankr / QuickNode) امتحان کنید');
      return 'پذیرفته شد';
    });
  } else lines.push('❌ RPC: BSC_RPC_URL تنظیم نشده');

  if (ctx.env.PRIVATE_KEY) {
    await check('کیف پول ربات (PRIVATE_KEY)', async () => {
      const signer = await signerFactory.create(ctx.env.PRIVATE_KEY!);
      const bal = ctx.rpc ? Number(await ctx.rpc.getBalance(signer.address)) / 1e18 : null;
      return `${short(signer.address)}${bal === null ? '' : ` · موجودی ${bal.toFixed(4)} BNB`}`;
    });
  } else lines.push(`➖ PRIVATE_KEY: تنظیم نشده ${ctx.cfg.money.mode === 'live' ? '(برای حالت live لازم است!)' : '(در حالت شبیه‌سازی لازم نیست)'}`);
  if (lines.some((l) => /429|rate limited/i.test(l))) {
    lines.push('', 'ℹ️ ۴۲۹ یعنی سرویس به‌خاطر تعداد درخواست محدود کرده. روی Cloudflare Workers آی‌پی خروجی بین چند Worker مشترک است (حدس، تأییدنشده). ربات هر سرویس ۴۲۹‌دار را چند دقیقه استراحت می‌دهد (هر بار دو برابر) و برای قیمت از DexPaprika کمک می‌گیرد.');
  }
  if (lines.some((l) => /HTTP 50[234]|HTTP 52\d|server down|no answer from/i.test(l))) {
    lines.push('', 'ℹ️ ۵۰۲/۵۰۳/۵۰۴ یعنی خودِ سرور آن سرویس خراب یا شلوغ است، نه مشکل ربات. ربات آن سرویس را ۲ تا ۲۰ دقیقه استراحت می‌دهد (هر بار دو برابر) و بعد دوباره امتحان می‌کند؛ کیف‌پول‌هایی که قبلاً در واچ‌لیست‌اند بدون DexTrading هم رصد می‌شوند.');
  }
  if (lines.some((l) => /HTTP 402|quota/i.test(l))) {
    lines.push('', 'ℹ️ ۴۰۲ یعنی سهمیه‌ی رایگانِ بدون‌کلید تمام شده (برای DexPaprika ۱۰٬۰۰۰ اعتبار به‌ازای هر IP است و IP مشترک است). راه‌حل: در console.dexpaprika.com یک کلید رایگان بگیرید (بدون کارت) و آن را به‌عنوان سکرت <code>DEXPAPRIKA_API_KEY</code> بگذارید؛ سهمیه‌ی آن مال خودتان است.');
  }
  lines.push('', `⏱ ${localTime(ctx.now, ctx.cfg.tzOffsetMin)} · ${ctx.budget.used} درخواست`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- dispatch

const HANDLERS: Record<string, Handler> = {
  start: async () => HELP,
  help: async () => HELP,
  status: (ctx) => status(ctx),
  report: async (ctx) => (await buildReport(ctx, ctx.now - 3_600_000, {}, true)) ?? 'گزارشی نیست.',
  wallets: (ctx, a) => wallets(ctx, a),
  wallet: (ctx, a) => walletDetail(ctx, a),
  rejected: (ctx, a) => rejected(ctx, a),
  add: (ctx, a) => addWallet(ctx, a),
  remove: (ctx, a) => removeWallet(ctx, a),
  mute: (ctx, a) => muteWallet(ctx, a, true),
  unmute: (ctx, a) => muteWallet(ctx, a, false),
  tokens: (ctx) => tokens(ctx),
  positions: (ctx) => positions(ctx),
  signals: (ctx) => signals(ctx),
  close: (ctx, a) => closePosition(ctx, a),
  filters: (ctx) => filters(ctx),
  set: (ctx, a) => setFilter(ctx, a),
  reset: (ctx, a) => resetFilter(ctx, a),
  pause: async (ctx) => {
    ctx.kv.set('paused', '1');
    return '⏸ کپی‌ترید متوقف شد: خریدها همچنان رصد و اعلام می‌شوند اما موقعیت جدیدی باز نمی‌شود (موقعیت‌های فعلی طبق قوانین خروج بسته می‌شوند). ادامه: /resume';
  },
  resume: async (ctx) => {
    ctx.kv.set('paused', '0');
    return '▶️ کپی‌ترید ادامه پیدا کرد.';
  },
  selftest: (ctx) => selftest(ctx),
};

/** Parses "/cmd@botname arg1 arg2" into a command and its arguments. */
export function parseCommand(text: string): { command: string; args: string[] } | null {
  if (!text.startsWith('/')) return null;
  const parts = text.trim().split(/\s+/);
  const command = parts[0]!.slice(1).split('@')[0]!.toLowerCase();
  return command ? { command, args: parts.slice(1) } : null;
}

export async function dispatch(ctx: Ctx, text: string): Promise<string[]> {
  const parsed = parseCommand(text);
  if (!parsed) return [];
  const handler = HANDLERS[parsed.command];
  if (!handler) return ['دستور ناشناخته است. راهنما: /help'];
  try {
    const reply = await handler(ctx, parsed.args);
    return Array.isArray(reply) ? reply : [reply];
  } catch (error) {
    return [`⚠️ دستور انجام نشد: <code>${esc(errMsg(error).slice(0, 200))}</code>`];
  }
}

/** Entry point for a Telegram update. Only the configured chat is answered; everyone else is ignored. */
export async function handleUpdate(env: Env, update: TelegramUpdate, now: number = Date.now()): Promise<void> {
  const text = update.message?.text?.trim();
  const chat = update.message?.chat?.id;
  if (!text || chat === undefined || !env.TELEGRAM_CHAT_ID || String(chat) !== String(env.TELEGRAM_CHAT_ID)) return;
  await runJob(
    env,
    'command',
    0,
    async (ctx) => {
      for (const message of await dispatch(ctx, text)) ctx.out.push(message);
    },
    now,
  );
}
