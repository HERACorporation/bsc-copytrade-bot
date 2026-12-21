import { dur, esc, links, pct, price, short, usd } from '../format.ts';
import type { DexTrader } from '../sources/dextrading.ts';
import type { SecurityVerdict, TokenMarket, WalletMetrics } from '../types.ts';
import { closedCoins } from './dexScore.ts';
import { ageMinutes } from './tokenFilter.ts';
import type { PositionRow, WalletRowFull } from './rows.ts';
import type { HygieneStats } from './walletHygiene.ts';
import type { WalletFacts } from './walletOnchain.ts';

// All Telegram texts (Persian, HTML). Technical words (Win rate, PnL, ROI, TP, SL) stay in English.

export const REASON_FA: Record<string, string> = {
  take_profit: 'حد سود',
  stop_loss: 'حد ضرر',
  trailing: 'تریلینگ استاپ',
  max_hold: 'پایان حداکثر زمان نگهداری',
  liquidity_drop: 'افت شدید نقدینگی',
  leader_sold: 'کیف پول مرجع فروخت',
  manual: 'بستن دستی',
  no_price: 'توکن از بازار ناپدید شد (احتمال راگ)',
  sell_failed: 'فروش واقعی انجام نشد',
};

const MODE_FA: Record<string, string> = { paper: 'شبیه‌سازی', live: 'واقعی', watch: 'فقط رصد' };

export const modeFa = (mode: string): string => MODE_FA[mode] ?? mode;

const walletLink = (address: string): string => `<a href="${links.wallet(address)}">${short(address)}</a>`;
export const tokenLink = (symbol: string | null, address: string): string =>
  `<a href="${links.pair(address)}">${esc(symbol ?? short(address))}</a>`;

function holdText(minutes: number | null): string {
  return minutes === null ? '—' : dur(minutes * 60_000);
}

/** What the token-hygiene check knows about a wallet at the moment it is added. */
export type HygieneNote = { state: 'ok'; stats: HygieneStats } | { state: 'pending'; checked: number; minChecked: number; requireProof: boolean };

function hygieneLine(h: HygieneNote | null | undefined): string {
  if (!h) return '';
  if (h.state === 'ok') {
    const checked = h.stats.clean + h.stats.risky + h.stats.scam;
    return `• سلامت توکن‌ها: ✅ از ${checked} توکنی که خریده ${h.stats.clean} سالم، ${h.stats.risky} پرریسک و ${h.stats.scam} اسکم بود`;
  }
  return h.requireProof
    ? `• سلامت توکن‌ها: 🧪 قرنطینه — خریدهایش ثبت و بررسی می‌شود و بعد از قضاوت ${h.minChecked} توکن (الان ${h.checked}) اگر سالم بود کپی شروع می‌شود؛ تا آن موقع پولی خرج نمی‌شود.`
    : `• سلامت توکن‌ها: 🧪 هنوز توکن کافی بررسی نشده (${h.checked} از ${h.minChecked})؛ کپی می‌شود ولی اگر توکن‌هایش بد درآمد خودکار حذف می‌شود.`;
}

export function msgWalletAdded(address: string, score: number, m: WalletMetrics, hygiene: HygieneNote | null = null): string {
  return [
    '✅ <b>کیف پول جدید به واچ‌لیست اضافه شد</b>',
    `${walletLink(address)} — امتیاز <b>${score}</b> از ۱۰۰`,
    `• Win rate: <b>${(m.winRate * 100).toFixed(0)}%</b> (${m.closedTokens} توکن بسته‌شده)`,
    `• PnL تحقق‌یافته: <b>${usd(m.realizedPnlUsd)}</b> | ROI: ${pct(m.roi * 100)}`,
    `• بُردهای بالای +۵۰٪: ${m.bigWins} | بیشترین برد پشت‌سرهم: ${m.winStreak}`,
    `• روز فعال: ${m.activeDays} | سن کیف پول: ${m.walletAgeDays.toFixed(0)} روز | میانه نگهداری: ${holdText(m.medianHoldMin)}`,
    hygieneLine(hygiene),
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** A wallet that joined the watchlist from a DexTrading report card (the card has no wallet age, streak or ROI). */
export function msgDexWalletAdded(card: DexTrader, score: number, facts: WalletFacts | null = null, screen: 'off' | 'clean' | 'unscreened' = 'off', hygiene: HygieneNote | null = null): string {
  const closed = closedCoins(card);
  const best = card.bestCoin;
  return [
    '✅ <b>کیف پول جدید از DexTrading به واچ‌لیست اضافه شد</b>',
    `${walletLink(card.wallet)} — امتیاز <b>${score}</b> از ۱۰۰${card.style ? ` · سبک: ${esc(card.style)}` : ''}`,
    `• Win rate: <b>${card.winRatePct === null ? '—' : card.winRatePct.toFixed(0) + '%'}</b>${card.wins !== null && card.losses !== null ? ` (${card.wins} برد / ${card.losses} باخت)` : closed !== null ? ` (${closed} کوین بسته‌شده)` : ''}`,
    `• سود برداشت‌شده: <b>${card.profitTakenUsd === null ? '—' : usd(card.profitTakenUsd)}</b> | با احتساب کوین‌های نفروخته: ${card.allInUsd === null ? '—' : usd(card.allInUsd)}`,
    `• میانه نگهداری: ${holdText(card.medianHoldMin)}${best && best.multiple !== null ? ` | بهترین کوین: ×${best.multiple.toFixed(1)}${best.sharePct !== null ? ` (${best.sharePct.toFixed(0)}٪ سود)` : ''}` : ''}`,
    card.verdict ? `• نظر DexTrading: ${esc(card.verdict)}` : '',
    card.cautions.length > 0 ? `• هشدارها: ${card.cautions.slice(0, 3).map(esc).join(' ؛ ')}` : '',
    facts ? `• روی بلاکچین: حساب عادی (نه قرارداد) · ${facts.txCount} تراکنش ارسال‌شده · ${facts.balanceBnb.toFixed(3)} BNB` : '',
    screen === 'clean' ? '• غربال GoPlus: سابقه‌ی اسکم، فیشینگ یا هانی‌پات برای این آدرس ثبت نشده ✅ (نبودِ سابقه تضمین نیست)' : '',
    screen === 'unscreened' ? '• غربال GoPlus: هنوز جواب نداد؛ در چرخه‌های بعد بررسی می‌شود و اگر سابقه‌ی اسکم داشت خودکار حذف می‌شود.' : '',
    hygieneLine(hygiene),
    '• توجه: سن کیف پول، استریک برد و ROI در این منبع نیست.',
  ].filter((line) => line !== '').join('\n');
}

export function msgWalletDropped(address: string, score: number, reasons: string[]): string {
  return [
    '⚠️ <b>کیف پول از واچ‌لیست خارج شد</b>',
    `${walletLink(address)} (امتیاز قبلی ${score})`,
    ...reasons.slice(0, 4).map((r) => `• ${esc(r)}`),
  ].join('\n');
}

/** A wallet in quarantine had enough of its tokens judged, and they were good. */
export function msgHygienePassed(address: string, stats: HygieneStats, copying: boolean): string {
  const checked = stats.clean + stats.risky + stats.scam;
  return [
    '🧪✅ <b>کیف پول از بررسی سلامت توکن‌ها گذشت</b>',
    `${walletLink(address)} — از ${checked} توکنی که خریده: ${stats.clean} سالم · ${stats.risky} پرریسک · ${stats.scam} اسکم`,
    copying ? 'از حالا خریدهایش کپی می‌شود (هر توکن جداگانه هم از فیلتر امنیت عبور می‌کند).' : 'تأیید شد.',
  ].join('\n');
}

export interface SignalView {
  wallet: string;
  walletInfo: WalletRowFull | null;
  market: TokenMarket;
  security: SecurityVerdict;
  spentUsd: number;
  spentBnb: number;
  leaderPriceUsd: number | null;
  chasePct: number | null;
  /** With /safety off: what the checks would have refused. null = safety is on and the token passed. */
  unsafe: string[] | null;
  now: number;
  /** Line describing what the bot did with the signal (position opened, tracked only, paused...) */
  action: string;
  txHash: string;
}

export function msgSignalPassed(v: SignalView): string {
  const m = v.market;
  const w = v.walletInfo;
  const age = ageMinutes(m, v.now);
  const who = w ? `${walletLink(v.wallet)} (امتیاز ${w.score}${w.win_rate !== null ? `، Win ${(w.win_rate * 100).toFixed(0)}%` : ''})` : walletLink(v.wallet);
  const lines = [
    v.unsafe === null ? '🟢 <b>سیگنال معتبر — خرید کیف پول واچ‌لیست</b>' : '🟡 <b>خرید کیف پول مرجع — safety خاموش</b>',
    `${who} خرید:`,
    `🪙 <b>${esc(m.symbol)}</b> — <a href="${links.token(m.address)}">${short(m.address)}</a>`,
    `💵 مبلغ خرید او: <b>${usd(v.spentUsd)}</b>${v.spentBnb > 0 ? ` (${v.spentBnb.toFixed(3)} BNB)` : ''}${v.leaderPriceUsd ? ` | قیمت ورود او: $${price(v.leaderPriceUsd)}` : ''}`,
    `📈 قیمت فعلی: <b>$${price(m.priceUsd)}</b>${v.chasePct !== null ? ` (${pct(v.chasePct)} نسبت به ورود او)` : ''}`,
    `💧 نقدینگی ${usd(m.liquidityUsd)}${m.marketCapUsd ? ` | MC ${usd(m.marketCapUsd)}` : ''} | سن ${age === null ? '؟' : dur(age * 60_000)}`,
    `⏱ تغییر قیمت: 1h ${pct(m.change.h1)} | 6h ${pct(m.change.h6)} | 24h ${pct(m.change.h24)}`,
    v.unsafe === null
      ? `🛡 امنیت: ✅ تأیید شد (tax خرید ${v.security.buyTaxPct.toFixed(1)}٪ / فروش ${v.security.sellTaxPct.toFixed(1)}٪)${
          v.security.warnings.length ? `\n⚠️ هشدار: ${esc(v.security.warnings.join('، '))}` : ''
        }`
      : v.unsafe.length === 0
        ? `🛡 safety خاموش (این توکن در بررسی‌ها هم مشکلی نداشت · tax خرید ${v.security.buyTaxPct.toFixed(1)}٪ / فروش ${v.security.sellTaxPct.toFixed(1)}٪)`
        : `⚠️ <b>با safety روشن رد می‌شد</b> (tax خرید ${v.security.buyTaxPct.toFixed(1)}٪ / فروش ${v.security.sellTaxPct.toFixed(1)}٪):\n${v.unsafe.slice(0, 5).map((r) => `• ${esc(r.slice(0, 120))}`).join('\n')}`,
    `📌 ${v.action}`,
    `🔗 <a href="${links.tx(v.txHash)}">تراکنش</a> · <a href="${links.pair(m.pairAddress)}">DexScreener</a> · <a href="${links.dextools(m.pairAddress)}">DEXTools</a> · <a href="${links.gmgn(m.address)}">GMGN</a>`,
  ];
  return lines.join('\n');
}

export function msgSignalRejected(wallet: string, symbol: string | null, token: string, reasons: string[], txHash: string): string {
  return [
    '🔴 <b>خرید کیف پول واچ‌لیست از فیلتر رد شد</b>',
    `${walletLink(wallet)} خرید ${tokenLink(symbol, token)}`,
    ...reasons.slice(0, 5).map((r) => `• ${esc(r)}`),
    `<a href="${links.tx(txHash)}">تراکنش</a>`,
  ].join('\n');
}

export function pnlLine(pnlPct: number | null, pnlBnb: number | null): string {
  if (pnlPct === null) return '—';
  const bnb = pnlBnb !== null && pnlBnb !== 0 ? ` (${pnlBnb > 0 ? '+' : ''}${pnlBnb.toFixed(4)} BNB)` : '';
  return `<b>${pct(pnlPct, 1)}</b>${bnb}`;
}

export function msgPositionClosed(p: PositionRow, now: number): string {
  const icon = (p.pnl_pct ?? 0) >= 0 ? '🏁' : '🔻';
  return [
    `${icon} <b>موقعیت بسته شد</b> — ${tokenLink(p.symbol, p.token)} (${modeFa(p.mode)})`,
    `دلیل: ${REASON_FA[p.close_reason ?? ''] ?? esc(p.close_reason ?? '—')}`,
    `ورود $${price(p.entry_price_usd)} ← خروج $${price(p.last_price_usd)} | PnL: ${pnlLine(p.pnl_pct, p.pnl_bnb)}`,
    `مدت نگهداری: ${dur((p.closed_at ?? now) - p.opened_at)} | کیف پول مرجع: ${walletLink(p.leader)}`,
  ].join('\n');
}

export function msgPositionOpened(p: { symbol: string | null; token: string; mode: string; sizeBnb: number; price: number; note?: string }): string {
  return `📌 <b>موقعیت ${modeFa(p.mode)} باز شد</b>: ${tokenLink(p.symbol, p.token)} | ${p.sizeBnb} BNB @ $${price(p.price)}${p.note ? `\n${esc(p.note)}` : ''}`;
}
