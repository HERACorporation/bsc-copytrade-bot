import { PANCAKE_V2_ROUTER, TRANSFER_TOPIC } from '../chain/constants.ts';
import { addressToTopic } from '../chain/abi.ts';
import { signerFactory } from '../chain/signer.ts';
import { FILTER_DEFAULTS, isFilterKey, isMoneyKey, manualWallets, resetOverrides, saveOverride, type FilterKey } from '../config.ts';
import { hasKey, keySource, walletKey } from '../core/botWallet.ts';
import { runJob, type Ctx } from '../core/ctx.ts';
import { bnbPrice } from '../core/ledger.ts';
import { closedLine, buildReport, positionLine } from '../core/report.ts';
import type { PositionRow, SignalRow, WalletRowFull } from '../core/rows.ts';
import { makeMobula } from '../core/wallets.ts';
import { tokenLink } from '../core/messages.ts';
import { parseJsonArray, type TokenRow } from '../core/tokens.ts';
import { all, exec, one } from '../db.ts';
import { dur, esc, localTime, pct, price, short, usd } from '../format.ts';
import { checkSecurity } from '../sources/security.ts';
import { screenAddress } from '../sources/goplusAddress.ts';
import { fetchMarkets } from '../sources/dexscreener.ts';
import { paprikaMarket } from '../sources/dexpaprika.ts';
import { copyTraders, smartMoneyCoins } from '../sources/dextrading.ts';
import { hasMetrics, judgeCard } from '../core/dexScore.ts';
import { classifyToken } from '../core/walletHygiene.ts';
import { RULE_HINTS, ruleOf } from '../core/rules.ts';
import { scanAddCommand, scanCommand } from './scan.ts';
import { tokenSecurityBatch } from '../sources/goplusTokens.ts';
import { trendingTokens } from '../sources/geckoterminal.ts';
import { makeDextools } from '../sources/dextools.ts';
import type { Env } from '../types.ts';
import { errMsg, isAddress, lc, utcDay } from '../util.ts';
import { Budget } from '../http.ts';
import { deleteMessage } from './api.ts';
import {
  awaitingKey, cancelKeyPrompt, confirmLive, goLive, goPaper, latinDigits, looksLikeSecret, modeText, moneyBlock, moneyLines, myWallet, receiveKey, removeKey,
  resetMoney, setKey, setMoney, straySecret, switchLines, walletLink, type Incoming,
} from './control.ts';
import { BackedRpc } from '../chain/rpc.ts';
import { portalFrom, readPortalLogs } from '../sources/portal.ts';
import {
  autoCommand, awaitingWallet, cancelWalletPrompt, confirmSafetyOff, manualCommand, receiveWallet, removeFromManual, safetyCommand, safetyDisable, safetyEnable,
} from './copy.ts';

export interface TelegramUpdate {
  message?: { message_id?: number; chat?: { id?: number | string; type?: string }; text?: string };
}

type Handler = (ctx: Ctx, args: string[], msg: Incoming) => Promise<string | string[]>;

export const COMMAND_MENU: { command: string; description: string }[] = [
  { command: 'status', description: 'وضعیت ربات و سرویس‌ها' },
  { command: 'report', description: 'گزارش همین الان' },
  { command: 'wallets', description: 'واچ‌لیست کیف پول‌ها' },
  { command: 'rejected', description: 'کیف پول‌های ردشده و دلیل‌شان' },
  { command: 'tokens', description: 'توکن‌هایی که از فیلتر عبور کردند' },
  { command: 'rejected_tokens', description: 'توکن‌های ردشده و دلیل‌شان' },
  { command: 'positions', description: 'موقعیت‌های باز و بسته' },
  { command: 'signals', description: 'آخرین سیگنال‌ها' },
  { command: 'filters', description: 'مبلغ خرید، تعداد معامله و فیلترها' },
  { command: 'scan', description: 'کیف پول‌های معتبر یک توکن (با تاریخ/بازه)' },
  { command: 'scan_add', description: 'افزودن نتیجه‌ی اسکن به واچ‌لیست' },
  { command: 'mywallet', description: 'کیف پول ربات و موجودی' },
  { command: 'setkey', description: 'ثبت private key کیف پول ربات' },
  { command: 'live', description: 'معامله‌ی واقعی (با تأیید)' },
  { command: 'paper', description: 'برگشت به شبیه‌سازی' },
  { command: 'safety', description: 'روشن/خاموش کردن بررسی توکن‌ها' },
  { command: 'manual', description: 'کپی فقط از کیف پول دلخواه' },
  { command: 'auto', description: 'برگشت به واچ‌لیست خودکار' },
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
  '/rejected_tokens — توکن‌های ردشده و دلیل دقیق ردشدن هرکدام',
  '/positions — موقعیت‌های باز و آخرین بسته‌شده‌ها',
  '/signals — آخرین خریدهای کیف پول‌های واچ‌لیست',
  '',
  '<b>اسکن توکن</b> (کیف پول‌های معتبر یک توکن با فیلترهای /filters)',
  '<code>/scan 0x…</code> کل تاریخچه · <code>/scan 0x… 1405/10/05 14:30</code> قبل از آن لحظه',
  '<code>/scan 0x… 1405/10/04 10:00 تا 1405/10/05 18:00</code> فقط خریداران این بازه',
  '<code>/scan_add 1 3</code> یا <code>/scan_add all</code> افزودن به واچ‌لیست',
  '',
  '<b>کنترل</b>',
  '<code>/add 0x…</code> افزودن دستی کیف پول · <code>/remove 0x…</code> حذف دائمی',
  '<code>/mute 0x…</code> بی‌صدا کردن · <code>/unmute 0x…</code>',
  '<code>/close ID</code> بستن دستی موقعیت · <code>/close all</code> بستن همه',
  '/pause — باز نشدن موقعیت جدید · /resume — ادامه',
  '',
  '<b>از چه کسی و با چه بررسی‌ای کپی شود</b>',
  '<code>/manual 0x…</code> فقط همین کیف پول‌ها، تا وقتی /auto بزنید · <code>/manual add|remove 0x…</code>',
  '/auto — برگشت به واچ‌لیست خودکار',
  '/safety_off — کپی هر توکنی بدون بررسی · /safety_on — روشن کردن بررسی‌ها · /safety — وضعیت',
  '',
  '<b>پول واقعی</b> (فقط در چت خصوصی)',
  '/setkey — ثبت private key · /mywallet — آدرس و موجودی · /removekey — پاک کردن کلید',
  '/live — معامله‌ی واقعی (با تأیید) · /paper — برگشت به شبیه‌سازی',
  '<code>/set BUY_AMOUNT_USD 10</code> مبلغ خرید هر ارز · <code>/set MAX_OPEN_POSITIONS 3</code> معامله‌ی هم‌زمان',
  '',
  '<b>فیلترها</b>',
  '/filters — مبلغ خرید، تعداد معامله و همه‌ی آستانه‌ها (گروه «سلامت توکن‌های کیف پول» = فیلتر ضد اسکم)',
  '<code>/set NAME VALUE</code> تغییر یک مقدار · <code>/reset [NAME]</code> بازگشت به پیش‌فرض',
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
  lines.push(`حالت معامله: <b>${modeText(money.mode)}</b>${ctx.kv.get('paused') === '1' ? ' · ⏸ متوقف' : ''}`);
  lines.push(...switchLines(ctx));
  lines.push(...moneyLines(money, await bnbPrice(ctx)));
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
  if (ctx.cfg.filters.WALLET_TOKEN_CHECK > 0) {
    const quarantined = (await one<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM wallets WHERE status = 'watching' AND hyg_state = 'pending'`))?.n ?? 0;
    if (quarantined > 0) lines.push(`🧪 قرنطینه‌ی سلامت توکن: ${quarantined} کیف پول ${ctx.cfg.filters.WALLET_TOKEN_REQUIRE_PROOF > 0 ? '(رصد می‌شوند ولی تا بررسی توکن‌هایشان کپی نمی‌شوند)' : '(کپی می‌شوند ولی توکن‌هایشان هنوز بررسی نشده)'}`);
  }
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
  if (money.mode === 'live' && !hasKey(ctx)) missing.push('کیف پول ربات برای حالت live: /setkey (یا PRIVATE_KEY سرور)');
  if (missing.length > 0) lines.push('', '❗ تنظیم نشده:', ...missing.map((m) => `• ${m}`));
  return lines.join('\n');
}

// ---------------------------------------------------------------- wallets

async function wallets(ctx: Ctx, args: string[]): Promise<string> {
  const n = Math.min(30, Math.max(1, Number(args[0]) || 15));
  const rows = await all<WalletRowFull>(ctx.db, `SELECT * FROM wallets WHERE status IN ('watching', 'paused') ORDER BY score DESC LIMIT ?`, n);
  if (rows.length === 0) return 'هنوز کیف پولی در واچ‌لیست نیست. کشف کیف پول‌ها در چرخه‌ی ۱۰ دقیقه‌ای انجام می‌شود (از DexTrading، و در صورت داشتن کلید از Mobula). با <code>/add 0x…</code> هم می‌توانید دستی اضافه کنید.';
  const quarantine = ctx.cfg.filters.WALLET_TOKEN_CHECK > 0 && ctx.cfg.filters.WALLET_TOKEN_REQUIRE_PROOF > 0;
  let anyQuarantined = false;
  const lines = [`👛 <b>واچ‌لیست</b> (${rows.length} کیف پول برتر)`];
  if (manualWallets(ctx.kv)) lines.push('⚠️ حالت manual روشن است و این واچ‌لیست فعلاً کپی نمی‌شود (/manual · /auto).');
  rows.forEach((w, i) => {
    const stats = w.source === 'manual' && w.win_rate === null ? 'اضافه‌شده‌ی دستی' : `Win ${((w.win_rate ?? 0) * 100).toFixed(0)}% · PnL ${usd(w.realized_pnl_usd ?? 0)} · ${w.closed_tokens ?? 0} توکن`;
    const quarantined = quarantine && w.status === 'watching' && w.hyg_state === 'pending';
    lines.push(`${i + 1}. ${walletLink(w.address)}${w.status === 'paused' ? ' 🔇' : ''}${quarantined ? ' 🧪' : ''} — امتیاز <b>${w.score}</b> · ${stats}`);
    if (quarantined) anyQuarantined = true;
  });
  if (anyQuarantined) lines.push('🧪 = قرنطینه‌ی سلامت توکن: رصد می‌شود ولی تا بررسی توکن‌هایش کپی نمی‌شود (جزئیات: /wallet 0x…)');
  return lines.join('\n');
}

/** The wallets the bot turned away lately, each with the exact reasons: the way to see which rule does the work and which one needs tuning. */
async function rejected(ctx: Ctx, args: string[]): Promise<string[]> {
  const n = Math.min(30, Math.max(1, Number(args[0]) || 10));
  const recent = await all<WalletRowFull>(ctx.db, `SELECT * FROM wallets WHERE status = 'rejected' ORDER BY analyzed_at DESC LIMIT 100`);
  const rows = recent.slice(0, n);
  if (rows.length === 0) return ['هنوز کیف پولی رد نشده است.'];
  const summary = ruleSummary(recent);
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
  return splitBlocks(
    `🚫 <b>آخرین کیف پول‌های ردشده</b> (${rows.length}) — هر کدام با دلیل دقیق. برای نرم‌تر کردن یک قانون: <code>/set NAME VALUE</code> (فهرست: /filters)`,
    summary === '' ? blocks : [summary, ...blocks],
  );
}

export { ruleOf };

/** Which rules turned the most wallets away, and the setting that softens each one: the quickest way to see what keeps the watchlist small. */
export function ruleSummary(rows: WalletRowFull[]): string {
  const counts = new Map<string, number>();
  for (const w of rows) {
    let reasons: string[] = [];
    try {
      const parsed = JSON.parse(w.reasons) as unknown;
      if (Array.isArray(parsed)) reasons = parsed.map(String);
    } catch {
      /* no readable reasons */
    }
    // the "e.g. TOKEN (...)" line of a token-hygiene verdict is an illustration, not a rule
    for (const rule of new Set(reasons.filter((r) => !r.startsWith('e.g. ')).map(ruleOf))) counts.set(rule, (counts.get(rule) ?? 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6);
  if (top.length === 0) return '';
  const lines = top.map(([rule, count]) => {
    const hint = RULE_HINTS.find(([pattern]) => pattern.test(rule))?.[1];
    return `• ${count} کیف پول: ${esc(rule)}${hint ? ` ← <code>${hint}</code>` : ''}`;
  });
  return [`📊 <b>بیشترین دلیل‌های رد شدن</b> (از ${rows.length} کیف پول اخیر؛ جلوی هر قانونی که شل‌شدنی است نام تنظیمش آمده):`, ...lines].join('\n');
}

/** A header and list blocks as messages under the Telegram limit; a block is never cut in two. */
function splitBlocks(header: string, blocks: string[]): string[] {
  const out: string[] = [];
  let current = [header];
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
  if (!isAddress(address)) return 'آدرس معتبر بدهید: <code>/wallet 0x…</code> (کیف پول خود ربات: /mywallet)';
  const w = await one<WalletRowFull>(ctx.db, 'SELECT * FROM wallets WHERE address = ?', address);
  if (!w) return 'این کیف پول در دیتابیس نیست.';
  const hits = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM wallet_hits WHERE wallet = ?', address))?.n ?? 0;
  const recent = await all<SignalRow>(ctx.db, 'SELECT * FROM signals WHERE wallet = ? ORDER BY id DESC LIMIT 5', address);
  const lines = [`👛 ${walletLink(address)} — وضعیت: <b>${w.status}</b> (${w.source})`];
  lines.push(`امتیاز ${w.score} · Win ${((w.win_rate ?? 0) * 100).toFixed(0)}% · PnL ${usd(w.realized_pnl_usd ?? 0)} · ROI ${w.roi === null ? '—' : pct(w.roi * 100)}`);
  lines.push(`${w.closed_tokens ?? 0} توکن بسته‌شده · ${w.big_wins ?? '—'} برد بالای +۵۰٪ · بهترین رشته‌ی برد ${w.win_streak ?? '—'} · ${w.active_days ?? '—'} روز فعال · سن ${w.wallet_age_days === null ? '—' : w.wallet_age_days.toFixed(0) + ' روز'}`);
  lines.push(`پمپ‌های کشف‌شده‌ای که در آن‌ها سود کرده: ${hits}`);
  lines.push(...(await hygieneDetail(ctx, w)));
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

const LEVEL_ICON: Record<string, string> = { clean: '🟢', risky: '🟡', scam: '🔴' };

/** What the token-hygiene check says about a wallet, with its latest tokens (🟢 clean · 🟡 risky · 🔴 scam · ⚪ not judged yet). */
async function hygieneDetail(ctx: Ctx, w: WalletRowFull): Promise<string[]> {
  const f = ctx.cfg.filters;
  if (w.source === 'manual') return ['🧪 سلامت توکن‌ها: این کیف پول را خودتان اضافه کرده‌اید؛ توکن‌هایش قضاوت نمی‌شود.'];
  const counts = `${w.hyg_clean ?? 0} سالم · ${w.hyg_risky ?? 0} پرریسک · ${w.hyg_scam ?? 0} اسکم از ${w.hyg_checked ?? 0} توکن بررسی‌شده`;
  const head =
    w.hyg_state === 'ok'
      ? `🧪 سلامت توکن‌ها: ✅ تأیید شده (${counts})`
      : w.hyg_state === 'pending'
        ? `🧪 سلامت توکن‌ها: ⏳ قرنطینه — ${counts}؛ ${f.WALLET_TOKEN_MIN_CHECKED} توکن لازم است${f.WALLET_TOKEN_REQUIRE_PROOF > 0 ? ' و تا آن موقع کپی نمی‌شود' : ''}`
        : w.hyg_state === 'bad'
          ? `🧪 سلامت توکن‌ها: ❌ رد شد (${counts})`
          : f.WALLET_TOKEN_CHECK > 0
            ? `🧪 سلامت توکن‌ها: هنوز توکن کافی بررسی نشده (${counts}). این کیف پول قبل از این فیلتر انتخاب شده و کپی می‌شود؛ اگر توکن‌هایش بد درآمد حذف می‌شود.`
            : '🧪 سلامت توکن‌ها: فیلتر خاموش است (WALLET_TOKEN_CHECK = 0)';
  const tokens = await all<{ token: string; symbol: string | null; level: string | null; sec_ok: number | null; last_seen_at: number }>(
    ctx.db,
    `SELECT wt.token AS token, COALESCE(th.symbol, wt.symbol) AS symbol, th.level AS level, tk.sec_ok AS sec_ok, wt.last_seen_at AS last_seen_at
     FROM wallet_tokens wt LEFT JOIN token_hygiene th ON th.token = wt.token LEFT JOIN tokens tk ON tk.address = wt.token
     WHERE wt.wallet = ? ORDER BY wt.last_seen_at DESC LIMIT 8`,
    w.address,
  );
  const out = [head];
  if (tokens.length > 0) {
    out.push('آخرین توکن‌هایی که خریده:');
    for (const t of tokens) out.push(`${LEVEL_ICON[t.level ?? ''] ?? (t.sec_ok === 1 ? '🟢' : '⚪')} ${tokenLink(t.symbol, t.token)} · ${dur(ctx.now - t.last_seen_at)} پیش`);
  }
  return out;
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
  const added = `✅ ${walletLink(address)} به واچ‌لیست اضافه شد (بدون بررسی فیلترها).`;
  if (!manualWallets(ctx.kv)) return `${added} خریدهایش از دقیقه‌ی بعد رصد می‌شود.`;
  return `${added}\n⚠️ الان در حالت manual هستید و واچ‌لیست کپی نمی‌شود. برای کپی همین حالا: <code>/manual add ${address}</code>`;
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
  const fromManual = removeFromManual(ctx, address) ? ' از لیست manual هم برداشته شد.' : '';
  return `🗑 ${walletLink(address)} حذف شد و دیگر خودکار اضافه نمی‌شود.${fromManual}`;
}

async function muteWallet(ctx: Ctx, args: string[], mute: boolean): Promise<string> {
  const address = lc(args[0] ?? '');
  if (!isAddress(address)) return `آدرس معتبر بدهید: <code>/${mute ? 'mute' : 'unmute'} 0x…</code>`;
  if (mute && manualWallets(ctx.kv)?.includes(address)) return `در حالت manual برای توقف کپی این کیف پول: <code>/manual remove ${address}</code>`;
  const changed = await exec(ctx.db, 'UPDATE wallets SET status = ? WHERE address = ? AND status = ?', mute ? 'paused' : 'watching', address, mute ? 'watching' : 'paused');
  if (changed === 0) return 'کیف پولی با این وضعیت پیدا نشد.';
  return mute ? `🔇 ${walletLink(address)} بی‌صدا شد (دیگر رصد نمی‌شود).` : `🔔 ${walletLink(address)} دوباره رصد می‌شود.`;
}

// ---------------------------------------------------------------- tokens, positions, signals

/** The tokens the stage-1 security check turned away lately, each with the exact reasons. */
async function rejectedTokens(ctx: Ctx, args: string[]): Promise<string[]> {
  const n = Math.min(30, Math.max(1, Number(args[0]) || 10));
  const rows = await all<TokenRow>(ctx.db, `SELECT * FROM tokens WHERE status = 'rejected' ORDER BY last_checked_at DESC LIMIT ?`, n);
  if (rows.length === 0) return ['هنوز توکنی رد نشده است.'];
  const blocks = rows.map((t) => {
    const stats = `$${price(t.price_usd ?? 0)} · 1h ${pct(t.change_h1 ?? 0)} · 24h ${pct(t.change_h24 ?? 0)} · نقدینگی ${usd(t.liquidity_usd ?? 0)}`;
    const reasons = parseJsonArray(t.reasons).slice(0, 6).map((r) => `   • ${esc(r.slice(0, 140))}`);
    return [`${tokenLink(t.symbol, t.address)} (${dur(ctx.now - t.last_checked_at)} پیش) — ${stats}`, ...reasons].join('\n');
  });
  return splitBlocks(`🚫 <b>آخرین توکن‌های ردشده</b> (${rows.length}) — هر کدام با دلیل دقیق. برای تغییر آستانه‌ها: <code>/set NAME VALUE</code> (گروه «امنیت توکن» در /filters)`, blocks);
}

async function tokens(ctx: Ctx): Promise<string> {
  const rows = await all<TokenRow>(ctx.db, `SELECT * FROM tokens WHERE status = 'passed' ORDER BY last_checked_at DESC LIMIT 12`);
  const rejected = (await one<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM tokens WHERE status = 'rejected' AND last_checked_at > ?`, ctx.now - 86_400_000))?.n ?? 0;
  if (rows.length === 0) return `هنوز توکنی از فیلتر مرحله ۱ عبور نکرده (${rejected} توکن در ۲۴ ساعت گذشته رد شد — فهرست: /rejected_tokens).`;
  const lines = [`🔎 <b>توکن‌هایی که از فیلتر عبور کردند</b> (${rejected} توکن در ۲۴ ساعت گذشته رد شد — فهرست: /rejected_tokens)`];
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
  { title: 'کیف پول از DexTrading', keys: ['DT_ENABLED', 'DT_PERIOD_DAYS', 'DT_BOTH_PERIODS', 'DT_RANK_EVERY_MIN', 'DT_TRADERS_LIMIT', 'DT_MIN_CLOSED', 'DT_MIN_ALLIN_RATIO', 'DT_MAX_CAUTIONS', 'DT_MAX_BEST_COIN_SHARE_PCT', 'DT_MAX_ZERO_COINS_PCT', 'DT_MAX_AVG_PROFIT_USD', 'DT_REQUIRE_GOOD_PICK', 'DT_ALLOW_SWING', 'DT_ALLOW_SCALPER', 'DT_ALLOW_HOLDER', 'DT_ONCHAIN_CHECK', 'DT_ADDRESS_SCREEN', 'MIN_WALLET_TXS', 'MAX_WALLET_TXS', 'MIN_WALLET_BNB', 'DT_MIN_SCORE', 'DT_RECHECK_PER_CYCLE', 'DT_COINS_EVERY_MIN', 'DT_COINS_LIMIT'] },
  { title: 'سلامت توکن‌های کیف پول (ضد اسکم)', keys: ['WALLET_TOKEN_CHECK', 'WALLET_TOKEN_REQUIRE_PROOF', 'WALLET_TOKEN_MIN_CHECKED', 'WALLET_TOKEN_MIN_CLEAN_PCT', 'WALLET_TOKEN_MIN_SAFE_PCT', 'WALLET_TOKEN_MAX_TOKENS', 'WALLET_TOKEN_LOOKBACK_DAYS'] },
  { title: 'خروج از موقعیت', keys: ['TAKE_PROFIT_PCT', 'STOP_LOSS_PCT', 'TRAIL_ACTIVATE_PCT', 'TRAIL_PCT', 'MAX_HOLD_HOURS', 'LIQUIDITY_DROP_EXIT_PCT', 'COPY_SELL_PCT'] },
  { title: 'سرعت و بودجه', keys: ['REPORT_EVERY_MIN', 'DAILY_REPORT_HOUR', 'MOBULA_DAILY_CREDITS', 'MAX_TOKENS_PER_CYCLE', 'MAX_WALLETS_PER_CYCLE', 'MARKET_FALLBACK_MAX', 'SECURITY_MIN_SOURCES'] },
];

async function filters(ctx: Ctx): Promise<string[]> {
  const out: string[] = [];
  let current = ['🎛 <b>فیلترها</b> (✏️ = تغییر داده‌شده · <code>/set NAME VALUE</code> · مقدار ۰ در حدّهای «حداکثر» یعنی خاموش)', ...switchLines(ctx), ...(await moneyBlock(ctx))];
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

async function setFilter(ctx: Ctx, args: string[], msg: Incoming): Promise<string> {
  const key = (args[0] ?? '').toUpperCase();
  if (isMoneyKey(key)) return setMoney(ctx, key, args[1], msg);
  const value = Number(latinDigits(args[1] ?? ''));
  if (!isFilterKey(key)) return 'نام فیلتر نامعتبر است. لیست: /filters';
  if (!Number.isFinite(value) || value < 0 || args[1] === undefined || args[1] === '') return 'مقدار باید یک عدد صفر یا مثبت باشد. مثال: <code>/set MIN_WIN_RATE_PCT 60</code>';
  saveOverride(ctx.kv, key, value);
  return `✅ <code>${key}</code> = <b>${value}</b> (پیش‌فرض ${FILTER_DEFAULTS[key]}). از اجرای بعدی اعمال می‌شود.`;
}

async function resetFilter(ctx: Ctx, args: string[], msg: Incoming): Promise<string> {
  const key = (args[0] ?? '').toUpperCase();
  if (key === '') {
    resetOverrides(ctx.kv);
    return '♻️ همه‌ی فیلترها به مقدار پیش‌فرض برگشتند. (مبلغ خرید و سقف‌ها دست نخوردند.)';
  }
  if (isMoneyKey(key)) return resetMoney(ctx, key, msg);
  if (!isFilterKey(key)) return 'نام فیلتر نامعتبر است. لیست: /filters';
  resetOverrides(ctx.kv, key);
  return `♻️ <code>${key}</code> به پیش‌فرض (${FILTER_DEFAULTS[key]}) برگشت.`;
}

// ---------------------------------------------------------------- self test

const CAKE = '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82';
const BSC_ETH = '0x2170ed0880ac9a755fd29b2688956bd959f933f8'; // ETH on BSC: a second well-known token for the batch probe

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
  if (f.WALLET_TOKEN_CHECK > 0) {
    await check('GoPlus — بررسی دسته‌ای توکن‌ها (فیلتر سلامت توکن‌های کیف پول)', async () => {
      const answers = await tokenSecurityBatch(ctx.budget, [CAKE, BSC_ETH]);
      const judged = [...answers.values()].map((raw) => classifyToken(raw, f)).filter((v) => v.level !== 'unknown');
      if (judged.length === 0) throw new Error('جواب داد ولی برای توکن‌های آزمایشی داده‌ای نداشت (فرمت عوض شده؟)');
      return `${judged.length} از ${answers.size} توکن در یک درخواست قضاوت شد`;
    });
  } else lines.push('➖ فیلتر سلامت توکن‌های کیف پول خاموش است (WALLET_TOKEN_CHECK = 0)');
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
    const nodes = new BackedRpc(ctx.env.BSC_RPC_URL!, ctx.budget, ctx.env.BSC_RPC_BACKUP_URL).backups;
    if (nodes.length > 0) {
      await check('نود پشتیبان (بررسی کیف پول‌ها)', async () => {
        const answers = await Promise.allSettled(nodes.map((n) => n.blockNumber()));
        const ok = answers.filter((a) => a.status === 'fulfilled').length;
        if (ok === 0) throw (answers[0] as PromiseRejectedResult).reason;
        return `${ok} از ${nodes.length} جواب داد`;
      });
    } else lines.push('➖ نود پشتیبان خاموش است (BSC_RPC_BACKUP_URL = off)');
    const portal = portalFrom(ctx.env);
    if (portal) {
      await check('بایگانی تاریخچه (SQD Portal، برای /scan با تاریخ)', async () => {
        const head = await rpc.blockNumber();
        const from = Math.max(0, head - 1000);
        const got = await readPortalLogs(ctx.budget, portal, {
          from, to: from + 100, filters: [{ address: [CAKE], topic0: [TRANSFER_TOPIC] }], deadline: Date.now() + 10_000, maxRequests: 3, maxLogs: 20_000,
        });
        if (!got.complete) throw new Error(got.error ?? 'پاسخ ناقص');
        return `خوانده شد (${got.logs.length} انتقال)`;
      });
    } else lines.push('➖ بایگانی تاریخچه خاموش است (LOGS_PORTAL_URL = off)');
  } else lines.push('❌ RPC: BSC_RPC_URL تنظیم نشده');

  const source = keySource(ctx);
  if (source) {
    await check(`کیف پول ربات (${source === 'telegram' ? 'کلید ثبت‌شده در تلگرام' : 'PRIVATE_KEY'})`, async () => {
      const key = await walletKey(ctx).catch(() => null);
      const signer = key ? await signerFactory.create(key).catch(() => null) : null;
      if (!signer) throw new Error('کلید خوانده نمی‌شود (دوباره /setkey)');
      const bal = ctx.rpc ? Number(await ctx.rpc.getBalance(signer.address)) / 1e18 : null;
      return `${short(signer.address)}${bal === null ? '' : ` · موجودی ${bal.toFixed(4)} BNB`}`;
    });
  } else lines.push(`➖ کیف پول ربات: تنظیم نشده، /setkey یا PRIVATE_KEY ${ctx.cfg.money.mode === 'live' ? '(برای حالت live لازم است!)' : '(در حالت شبیه‌سازی لازم نیست)'}`);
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
  rejected_tokens: (ctx, a) => rejectedTokens(ctx, a),
  positions: (ctx) => positions(ctx),
  signals: (ctx) => signals(ctx),
  close: (ctx, a) => closePosition(ctx, a),
  filters: (ctx) => filters(ctx),
  scan: (ctx, a) => scanCommand(ctx, a),
  scan_add: (ctx, a) => scanAddCommand(ctx, a),
  set: (ctx, a, msg) => setFilter(ctx, a, msg),
  reset: (ctx, a, msg) => resetFilter(ctx, a, msg),
  setkey: (ctx, a, msg) => setKey(ctx, a, msg),
  removekey: (ctx, _a, msg) => removeKey(ctx, msg),
  mywallet: (ctx) => myWallet(ctx),
  live: (ctx, _a, msg) => goLive(ctx, msg),
  confirm_live: (ctx, _a, msg) => confirmLive(ctx, msg),
  paper: (ctx) => goPaper(ctx),
  safety: (ctx, a, msg) => safetyCommand(ctx, a, msg),
  safety_on: (ctx) => safetyEnable(ctx),
  safety_off: (ctx, _a, msg) => safetyDisable(ctx, msg),
  confirm_safety_off: (ctx, _a, msg) => confirmSafetyOff(ctx, msg),
  manual: (ctx, a, msg) => manualCommand(ctx, a, msg),
  auto: (ctx, _a, msg) => autoCommand(ctx, msg),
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

export async function dispatch(ctx: Ctx, text: string, msg: Incoming): Promise<string[]> {
  const parsed = parseCommand(text);
  try {
    // after /setkey the next plain message is the key, after a bare /manual it is the wallet; another command cancels that
    if (!parsed && awaitingKey(ctx)) return [await receiveKey(ctx, text, msg)];
    if (parsed?.command !== 'setkey' && looksLikeSecret(text)) return [await straySecret(msg)];
    if (!parsed) return awaitingWallet(ctx) ? [await receiveWallet(ctx, text, msg)] : [];
    if (parsed.command !== 'setkey') cancelKeyPrompt(ctx);
    if (parsed.command !== 'manual') cancelWalletPrompt(ctx);
    const handler = HANDLERS[parsed.command];
    if (!handler) return ['دستور ناشناخته است. راهنما: /help'];
    const reply = await handler(ctx, parsed.args, msg);
    return Array.isArray(reply) ? reply : [reply];
  } catch (error) {
    return [`⚠️ دستور انجام نشد: <code>${esc(errMsg(error).slice(0, 200))}</code>`];
  }
}

/** Entry point for a Telegram update. Only the configured chat is answered; everyone else is ignored. */
export async function handleUpdate(env: Env, update: TelegramUpdate, now: number = Date.now()): Promise<void> {
  const message = update.message;
  const text = message?.text?.trim();
  const chat = message?.chat?.id;
  if (!text || chat === undefined || !env.TELEGRAM_CHAT_ID || String(chat) !== String(env.TELEGRAM_CHAT_ID)) return;
  const id = message?.message_id;
  let erased: Promise<boolean> | undefined;
  const msg: Incoming = {
    privateChat: message?.chat?.type === 'private',
    erase: () => (erased ??= id === undefined ? Promise.resolve(false) : deleteMessage(env, new Budget(3), String(chat), id)),
  };
  // A key leaves the chat before anything else happens, so that a database problem cannot keep it there.
  if (looksLikeSecret(text)) await msg.erase();
  await runJob(
    env,
    'command',
    0,
    async (ctx) => {
      for (const reply of await dispatch(ctx, text, msg)) ctx.out.push(reply);
    },
    now,
  );
}
