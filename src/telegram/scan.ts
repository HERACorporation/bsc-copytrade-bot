// /scan <token> [count] [date/time [تا date/time]] and /scan_add: the replies in Telegram.

import { addFromScan, savedScan, scanToken, MAX_SCAN_WALLETS, SCAN_TTL_MS, type Exclusion, type ScanReport, type ScanResult } from '../core/tokenScan.ts';
import { jalaliStamp, latinDigits, parseScanArgs } from '../core/dates.ts';
import { hintOf } from '../core/rules.ts';
import type { Ctx } from '../core/ctx.ts';
import { tokenLink } from '../core/messages.ts';
import { copyWallet, dur, esc, usd } from '../format.ts';
import { lc } from '../util.ts';
import { packMessages, sendMessage, telegramConfigured } from './api.ts';

const DEFAULT_WALLETS = 10;

const USAGE = [
  '🔎 <b>اسکن توکن</b>: کیف پول‌های معتبر یک توکن، با همان فیلترهای /filters',
  '',
  '<code>/scan 0x…</code> — کل تاریخچه‌ی توکن',
  '<code>/scan 0x… 1405/10/05 14:30</code> — کسانی که <b>قبل از</b> این لحظه خریده‌اند',
  '<code>/scan 0x… 1405/10/04 10:00 تا 1405/10/05 18:00</code> — خریداران <b>این بازه</b>',
  '<code>/scan 0x… 10:00 تا 14:00</code> — بازه‌ای از امروز',
  '<code>/scan 0x… از 1405/10/04 10:00</code> — از آن لحظه تا الان',
  '',
  `تاریخ شمسی یا میلادی (2026-12-26)، ارقام فارسی یا انگلیسی، به وقت تنظیم‌شده‌ی ربات (تهران). یک عدد جدا = تعداد کیف پول برای بررسی (پیش‌فرض ${DEFAULT_WALLETS}، حداکثر ${MAX_SCAN_WALLETS}): <code>/scan 0x… 20</code>`,
].join('\n');

const EXCLUDED: Record<Exclusion, string> = {
  dev: 'سازنده‌ی توکن',
  bot: 'بات (خرید و فروش در یک بلاک)',
  sniper: 'اسنایپر لانچ',
  insider: 'اینسایدر/باندل',
  label: 'برچسب مشکوک',
  noRoundTrip: 'بدون خرید و فروش کامل',
  lowPnl: 'سود کم (CANDIDATE_MIN_PNL_USD)',
  whale: 'نهنگ (CANDIDATE_MAX_SUPPLY_PCT)',
};

const reasonText = (reason: string): string => {
  const hint = hintOf(reason);
  return `${esc(reason)}${hint ? ` ← <code>${hint}</code>` : ''}`;
};

function windowLines(ctx: Ctx, report: ScanReport): string[] {
  const w = report.data.window;
  if (!w) return [];
  const at = (ts: number): string => jalaliStamp(ts, ctx.cfg.tzOffsetMin);
  const lines = [`🗓 خریداران بازه‌ی: <b>${w.from === null ? 'شروع توکن' : at(w.from)}</b> تا <b>${w.to === null ? 'الان' : at(w.to)}</b>`];
  if (w.beforeLaunch) return [...lines, '⚠️ در این زمان توکن هنوز استخر معاملاتی نداشته است.'];
  const code = (text: string): string => `<code>${esc(text.slice(0, 100))}</code>`;
  const error = report.data.chain?.error;
  const failures = [w.archiveError ? `بایگانی تاریخچه: ${code(w.archiveError)}` : '', error ? `نود RPC: ${code(error)}` : ''].filter(Boolean).join(' · ');
  if (!w.complete) {
    const why = w.capped ? 'معاملات این بازه بیش از حد زیاد است' : failures || 'سقف درخواست/زمان این اجرا تمام شد';
    lines.push(
      w.readFrom === null
        ? `⚠️ معاملات این بازه از زنجیره خوانده نشد (${ctx.rpc ? why : 'BSC_RPC_URL تنظیم نشده'}).`
        : w.readTo !== undefined
          ? `⚠️ بازه کامل خوانده نشد: فقط از ${at(w.readFrom)} تا ${at(w.readTo)} (${why}).`
          : `⚠️ بازه کامل خوانده نشد: فقط از ${at(w.readFrom)} به بعد (${why}).`,
      'راه حل: چند دقیقه‌ی بعد دوباره اسکن کنید یا بازه را کوتاه‌تر کنید؛ وضعیت منبع‌ها با /selftest.',
    );
  } else if (w.sellsComplete) {
    lines.push('✅ کل بازه خوانده شد و فروش‌های بعد از آن تا الان حساب شده است.');
    if (w.otherPools) lines.push(`ℹ️ ${w.otherPools} استخر دیگر این توکن از زنجیره خواندنی نیست؛ از آن‌ها فقط معاملات ۲۴ ساعت اخیر دیده می‌شود.`);
  }
  if (!w.sellsComplete && w.sellsTo !== null && w.readTo === undefined) {
    lines.push(`ℹ️ معاملات بعد از بازه فقط تا ${at(w.sellsTo)} خوانده شد (به‌علاوه‌ی آخرین معاملات ۲۴ ساعت)؛ خریدارانی که فروششان دیده نشد هم بررسی شدند و سودشان روی این توکن نامعلوم است.${w.complete && failures ? ` (${failures})` : ''}`);
  }
  return lines;
}

function header(ctx: Ctx, report: ScanReport): string {
  const { data, market, security } = report;
  const lines = [`🔎 <b>اسکن ${esc(market.symbol)}</b> ${tokenLink('نمودار', report.token)}`, `<code>${report.token}</code>`];
  if (report.viaPair) lines.push('(آدرس استخر داده شده بود؛ توکن آن اسکن شد)');
  lines.push(...windowLines(ctx, report));
  const chain = data.chain;
  const sources = [
    data.mobula ? 'Mobula' : '',
    chain && !data.window ? `زنجیره: ${chain.fromStart ? 'کل عمر توکن' : chain.hours > 0 ? `${dur(chain.hours * 3_600_000)} اخیر` : 'خوانده نشد'}` : '',
    data.gecko > 0 ? `${data.gecko} معامله از GeckoTerminal` : '',
  ].filter(Boolean);
  lines.push(`👥 ${data.traders} کیف پول ${data.window ? 'خریدار' : 'معامله‌گر'}${sources.length ? ` · ${sources.join(' · ')}` : ''}`);
  if (chain?.error && !data.window) lines.push(`⚠️ تاریخچه ناقص است: <code>${esc(chain.error.slice(0, 100))}</code>`);
  if (security) {
    const bad = security.status === 'rejected' ? security.verdict.reasons : [];
    lines.push(security.status === 'ok' ? '🛡 بررسی امنیت توکن: سالم' : security.status === 'rejected' ? `⛔️ <b>توکن ناامن:</b> ${esc(bad.slice(0, 3).join(' · '))}` : '🛡 بررسی امنیت توکن: سرویس در دسترس نبود');
  }
  if (report.marketReasons.length > 0) lines.push(`📉 بازار فعلی از مرحله ۱ رد می‌شود: ${esc(report.marketReasons.slice(0, 3).join(' · '))}`);
  const excluded = (Object.entries(report.excluded) as [Exclusion, number][]).map(([why, n]) => `${EXCLUDED[why]}: ${n}`);
  if (excluded.length > 0) lines.push(`🧹 کنار رفتند — ${excluded.join(' · ')}`);
  return lines.join('\n');
}

function validBlock(ctx: Ctx, r: ScanResult, i: number): string {
  const s = r.stats;
  const facts = [
    `امتیاز ${Math.round(r.score)}`,
    s?.winRatePct != null ? `وین‌ریت ${Math.round(s.winRatePct)}%` : '',
    s?.realizedPnlUsd != null ? `سود کل ${usd(s.realizedPnlUsd)}` : '',
    s?.closedTokens != null ? `${s.closedTokens} ارز بسته` : '',
  ].filter(Boolean);
  const onToken = r.soldUsd > 0 ? `سود روی این توکن ${usd(r.pnlUsd)} (خرید ${usd(r.boughtUsd)} · فروش ${usd(r.soldUsd)})` : `خرید ${usd(r.boughtUsd)} · فروشی دیده نشد`;
  return [
    `✅ <b>${i + 1}.</b> ${copyWallet(r.wallet)}`,
    `   ${facts.join(' · ')}`,
    `   ${onToken}${r.firstBuyAt ? ` · اولین خرید ${jalaliStamp(r.firstBuyAt, ctx.cfg.tzOffsetMin)}` : ''}`,
    r.screen === 'unscreened' || r.hygiene === 'pending' ? `   ⏳ ${[r.screen === 'unscreened' ? 'آدرس در GoPlus بررسی نشد' : '', r.hygiene === 'pending' ? 'سلامت توکن‌هایش بعداً بررسی می‌شود' : ''].filter(Boolean).join(' · ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function scanMessages(ctx: Ctx, report: ScanReport): string[] {
  const of = (...status: ScanResult['status'][]): ScanResult[] => report.results.filter((r) => status.includes(r.status));
  const valid = of('valid').slice(0, MAX_SCAN_WALLETS);
  const blocks = [header(ctx, report)];
  if (valid.length > 0) {
    blocks.push(`<b>کیف پول‌های معتبر (${valid.length})</b>`, ...valid.map((r, i) => validBlock(ctx, r, i)));
  } else blocks.push(report.candidates === 0 ? '❌ هیچ کیف پولی از فیلتر اولیه نگذشت.' : '❌ هیچ کیف پول معتبری پیدا نشد.');
  const lines = (title: string, list: ScanResult[]): void => {
    if (list.length === 0) return;
    const shown = list.slice(0, 12).map((r) => `• ${copyWallet(r.wallet)} ${reasonText(r.reasons[0] ?? '')}`);
    if (list.length > shown.length) shown.push(`… و ${list.length - shown.length} مورد دیگر`);
    blocks.push([`<b>${title} (${list.length})</b>`, ...shown].join('\n'));
  };
  lines('رد شده', of('rejected'));
  lines('تأیید نشده (داده در دسترس نبود)', of('unverified'));
  const unchecked = of('unchecked').length;
  if (unchecked > 0) blocks.push(`⏳ ${unchecked} کیف پول به‌خاطر سقف زمان/درخواست بررسی نشد؛ اسکن را دوباره بزنید یا سقف را بالا ببرید.`);
  if (report.more > 0) blocks.push(`➕ ${report.more} کاندید دیگر هم هست؛ برای بررسی بیشتر عدد بدهید، مثلاً <code>/scan ${report.token} ${MAX_SCAN_WALLETS}</code> (با همان تاریخ).`);
  const known = of('watched', 'muted', 'removed');
  if (known.length > 0) blocks.push(`👀 از قبل ثبت شده: ${known.slice(0, 10).map((r) => `${copyWallet(r.wallet)} ${r.status === 'watched' ? '(واچ‌لیست)' : r.status === 'muted' ? '(بی‌صدا)' : '(حذف‌شده)'}`).join(' · ')}`);
  if (valid.length > 0) blocks.push('افزودن به واچ‌لیست: <code>/scan_add all</code> یا <code>/scan_add 1 2</code>');
  return packMessages(blocks);
}

export async function scanCommand(ctx: Ctx, args: string[]): Promise<string[]> {
  // the address may come inside a chart link
  const index = args.findIndex((a) => /0x[0-9a-f]{40}(?![0-9a-f])/i.test(a));
  if (index < 0) return [USAGE];
  const token = lc(/0x[0-9a-f]{40}(?![0-9a-f])/i.exec(args[index]!)![0]);
  const parsed = parseScanArgs(args.filter((_, i) => i !== index), ctx.now, ctx.cfg.tzOffsetMin);
  if ('error' in parsed) return [`⚠️ ${esc(parsed.error)}\n\n${USAGE}`];
  const limit = Math.max(1, Math.min(MAX_SCAN_WALLETS, parsed.limit ?? DEFAULT_WALLETS));
  // a scan can take a while (minutes on Railway): say that it has started
  if (telegramConfigured(ctx.env) && ctx.budget.remaining > 10) await sendMessage(ctx.env, ctx.budget, '⏳ در حال اسکن توکن…').catch(() => {});
  const outcome = await scanToken(ctx, token, limit, parsed.window);
  if ('error' in outcome) {
    return [outcome.error === 'base' ? '⚠️ این ارز پایه است (WBNB / استیبل‌کوین)؛ آدرس یک توکن بدهید.' : '⚠️ توکنی با این آدرس روی BSC در DexScreener پیدا نشد.'];
  }
  return scanMessages(ctx, outcome.report);
}

export async function scanAddCommand(ctx: Ctx, args: string[]): Promise<string> {
  const scan = savedScan(ctx);
  if (!scan || ctx.now - scan.at > SCAN_TTL_MS || scan.wallets.length === 0) return 'نتیجه‌ی تازه‌ای برای افزودن نیست. اول <code>/scan 0x…</code> بزنید.';
  const words = args.map((a) => lc(latinDigits(a).replace(/[,،]/g, ''))).filter(Boolean);
  const picks = words.includes('all') || words.includes('همه') ? scan.wallets : scan.wallets.filter((w, i) => words.includes(String(i + 1)) || words.includes(w.wallet));
  if (picks.length === 0) return `شماره‌ی کیف پول را از گزارش اسکن ${esc(scan.symbol)} بدهید (1 تا ${scan.wallets.length}) یا <code>/scan_add all</code>`;
  const out = await addFromScan(ctx, scan, picks);
  const list = (wallets: string[]): string => wallets.map(copyWallet).join(' · ');
  return [
    out.added.length > 0 ? `✅ ${out.added.length} کیف پول از اسکن ${esc(scan.symbol)} به واچ‌لیست اضافه شد: ${list(out.added)}` : 'چیزی اضافه نشد.',
    out.known.length > 0 ? `از قبل ثبت شده بود: ${list(out.known)}` : '',
    out.full.length > 0 ? `واچ‌لیست پر است (<code>MAX_WATCHED_WALLETS</code>): ${list(out.full)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
