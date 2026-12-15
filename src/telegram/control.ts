import { normalizeKey, signerFactory } from '../chain/signer.ts';
import {
  MONEY_KEY, MONEY_SETTINGS, TRADE_MODE_KEY, manualWallets, moneyConfig, moneyInBnb, parseMoneyOverrides, safetyOn, validMoney, type MoneyConfig, type MoneyKey,
} from '../config.ts';
import { WALLET_ADDRESS, WALLET_KEY, keySource, sealKey, walletAddress, walletKey } from '../core/botWallet.ts';
import type { Ctx } from '../core/ctx.ts';
import { bnbPrice } from '../core/ledger.ts';
import { one } from '../db.ts';
import { links, short, usd } from '../format.ts';

// Everything that touches real money: the bot's own wallet (/setkey), the trade mode (/live, /paper) and the amounts
// (/set BUY_AMOUNT_USD ...). Except /paper, all of it is only accepted in a private chat with the owner.

/** What a command needs to know about the message that carried it. */
export interface Incoming {
  privateChat: boolean;
  /** Deletes that message from the chat. false = it is still there. */
  erase(): Promise<boolean>;
}

const KEY_PROMPT = 'wallet:await'; // kv: until when the next message is taken as the private key
const LIVE_PROMPT = 'live:await'; // kv: until when /confirm_live is accepted
const KEY_WINDOW_MS = 5 * 60_000;
const LIVE_WINDOW_MS = 2 * 60_000;

export const PRIVATE_ONLY = '⛔️ این دستور فقط در چت خصوصی با ربات اجرا می‌شود.';

export const modeText = (mode: string): string => (mode === 'live' ? '⚠️ واقعی (live)' : 'شبیه‌سازی (paper)');
export const walletLink = (address: string): string => `<a href="${links.wallet(address)}">${short(address)}</a>`;

/** The two copy switches (safety and manual mode) as shown in /status, /filters and /live. */
export function switchLines(ctx: Ctx): [string, string] {
  const manual = manualWallets(ctx.kv);
  return [
    safetyOn(ctx.kv) ? '🛡 Safety: <b>روشن</b> · خاموش کردن: /safety_off' : '⚠️ Safety: <b>خاموش</b> (توکن‌ها بررسی نمی‌شوند) · روشن کردن: /safety_on',
    manual
      ? `🎯 کپی: <b>manual</b>، فقط ${manual.length > 0 ? manual.map(walletLink).join('، ') : 'هیچ کیف پولی (لیست خالی است)'} · خودکار: /auto`
      : '🎯 کپی: خودکار از واچ‌لیست · دستی: /manual',
  ];
}

/** Persian and Arabic digits are accepted where a number is typed. */
export const latinDigits = (text: string): string =>
  text.replace(/[۰-۹٠-٩]/g, (d) => String(d.charCodeAt(0) & 0xf)).replace(/٫/g, '.').replace(/٬/g, ',');

/** "10", "$10", "2.5", "1,000". Anything else is refused rather than guessed: "1,5" must not become 15. */
export function parseAmount(raw: string): number {
  let text = latinDigits(raw).replace(/\$/g, '');
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) text = text.replace(/,/g, '');
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
}

const looksLikeSeed = (text: string): boolean => {
  const words = text.replace(/^\/\S+\s*/, '').trim().toLowerCase().split(/\s+/);
  return [12, 15, 18, 21, 24].includes(words.length) && words.every((w) => /^[a-z]{3,8}$/.test(w));
};

/** A private key (also a slightly mistyped one: 60+ hex characters) or a recovery phrase. An address has only 40. */
export const looksLikeSecret = (text: string): boolean => /[0-9a-fA-F]{60}/.test(text) || looksLikeSeed(text);

export const awaitingKey = (ctx: Ctx): boolean => ctx.kv.num(KEY_PROMPT, 0) >= ctx.now;
export const cancelKeyPrompt = (ctx: Ctx): void => ctx.kv.del(KEY_PROMPT);

/** A secret that arrived without /setkey: removed from the chat and not stored. */
export async function straySecret(msg: Incoming): Promise<string> {
  const erased = (await msg.erase()) ? 'از چت پاک شد' : '<b>پاک نشد؛ خودتان همین الان پاکش کنید</b>';
  return `⚠️ این پیام شبیه private key یا عبارت بازیابی بود؛ ذخیره نشد و ${erased}.\nبرای ثبت کیف پول ربات اول /setkey را بفرستید.`;
}

/** A monitor run that is under way still works with the wallet and mode it read when it started. */
async function monitorRunning(ctx: Ctx): Promise<boolean> {
  return (await one(ctx.db, `SELECT 1 AS n FROM locks WHERE name = 'monitor' AND expires_at > ?`, ctx.now)) !== null;
}

/** Writes right away: "saved" is only answered once it really is. */
export const commit = (ctx: Ctx): Promise<void> => ctx.kv.flush(ctx.db, ctx.now);

const BUSY = '⏳ همین الان یک اجرای معامله در جریان است. چند ثانیه‌ی دیگر دوباره بفرستید.';

async function openLiveCount(ctx: Ctx): Promise<number> {
  const row = await one<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM positions WHERE mode = 'live' AND status IN ('opening', 'open', 'closing')`);
  return row?.n ?? 0;
}

async function balanceOf(ctx: Ctx, address: string, price: number | null): Promise<{ line: string; bnb: number | null }> {
  if (!ctx.rpc) return { line: 'موجودی: نامعلوم (BSC_RPC_URL تنظیم نشده)', bnb: null };
  try {
    const bnb = Number(await ctx.rpc.getBalance(address)) / 1e18;
    return { line: `موجودی: <b>${bnb.toFixed(4)} BNB</b>${price ? ` (≈${usd(bnb * price)})` : ''}`, bnb };
  } catch {
    return { line: 'موجودی: RPC پاسخ نداد', bnb: null };
  }
}

// ---------------------------------------------------------------- amounts

export function moneyLines(money: MoneyConfig, price: number | null): [string, string, string, string] {
  const amount = (dollars: number | null, bnb: number): string =>
    dollars === null ? `${bnb} BNB${price ? ` ≈ ${usd(bnb * price)}` : ''} (تنظیم سرور)` : `$${dollars}`;
  const lossOff = money.dailyLossLimitUsd === 0 || (money.dailyLossLimitUsd === null && money.dailyLossLimitBnb <= 0);
  return [
    `💵 خرید از هر ارز: <b>${amount(money.buyUsd, money.buyBnb)}</b>`,
    `🔢 معامله‌ی هم‌زمان: <b>${money.maxOpen}</b>`,
    `📅 سقف خرید روزانه: <b>${amount(money.maxDailyBuyUsd, money.maxDailyBuyBnb)}</b>`,
    `🛑 سقف ضرر روزانه: <b>${lossOff ? 'خاموش' : amount(money.dailyLossLimitUsd, money.dailyLossLimitBnb)}</b>`,
  ];
}

/** Settings that would quietly stop the bot from doing what was asked. */
export function moneyWarnings(money: MoneyConfig, price: number | null): string[] {
  const sized = moneyInBnb(money, price);
  if (!sized) return ['⚠️ قیمت BNB الان در دسترس نیست؛ تا خوانده نشود خرید جدیدی انجام نمی‌شود.'];
  const fits = Math.floor(sized.maxDailyBuyBnb / sized.buyBnb + 1e-6); // buys that fit in one day
  const dollars = money.buyUsd ?? (price ? sized.buyBnb * price : null);
  const fix = dollars === null ? '' : `\nبرای بالا بردنش: <code>/set MAX_DAILY_BUY_USD ${Math.ceil(dollars * sized.maxOpen - 1e-6)}</code>`;
  if (fits < 1) return [`⚠️ سقف خرید روزانه از یک خرید کمتر است، پس هیچ خریدی انجام نمی‌شود.${fix}`];
  if (fits < sized.maxOpen) return [`ℹ️ با این سقف، حداکثر ${fits} خرید در روز انجام می‌شود.${fix}`];
  return [];
}

/** The first block of /filters: the money settings and how to change them. */
export async function moneyBlock(ctx: Ctx): Promise<string[]> {
  const money = ctx.cfg.money;
  const price = await bnbPrice(ctx);
  const [buy, open, daily, loss] = moneyLines(money, price);
  return [
    `\n<b>💰 معامله</b> — حالت: <b>${modeText(money.mode)}</b> (/live · /paper)`,
    buy, '<code>/set BUY_AMOUNT_USD 10</code>',
    open, '<code>/set MAX_OPEN_POSITIONS 3</code>',
    daily, '<code>/set MAX_DAILY_BUY_USD 50</code>',
    loss, '<code>/set DAILY_LOSS_LIMIT_USD 20</code>',
    ...moneyWarnings(money, price),
  ];
}

export async function setMoney(ctx: Ctx, key: MoneyKey, raw: string | undefined, msg: Incoming): Promise<string> {
  if (!msg.privateChat) return PRIVATE_ONLY;
  const rule = MONEY_SETTINGS[key];
  const value = parseAmount(raw ?? '');
  if (!validMoney(key, value)) {
    return `مقدار باید ${rule.whole ? 'عدد صحیح ' : ''}بین ${rule.min} و ${rule.max} باشد. مثال: <code>/set ${key} ${rule.whole ? 3 : 10}</code>`;
  }
  ctx.kv.set(MONEY_KEY, JSON.stringify({ ...parseMoneyOverrides(ctx.kv.get(MONEY_KEY)), [key]: value }));
  await commit(ctx);
  const money = moneyConfig(ctx.env, ctx.kv);
  const price = await bnbPrice(ctx);
  return [
    `✅ <code>${key}</code> = <b>${value}</b> ثبت شد و از خرید بعدی اعمال می‌شود.`,
    ...moneyLines(money, price),
    ...moneyWarnings(money, price),
    ...(money.mode === 'live' ? ['⚠️ حالت واقعی است: خریدهای بعدی با همین تنظیمات پول واقعی خرج می‌کنند.'] : []),
  ].join('\n');
}

export async function resetMoney(ctx: Ctx, key: MoneyKey, msg: Incoming): Promise<string> {
  if (!msg.privateChat) return PRIVATE_ONLY;
  const rest = parseMoneyOverrides(ctx.kv.get(MONEY_KEY));
  delete rest[key];
  if (Object.keys(rest).length > 0) ctx.kv.set(MONEY_KEY, JSON.stringify(rest));
  else ctx.kv.del(MONEY_KEY);
  await commit(ctx);
  const money = moneyConfig(ctx.env, ctx.kv);
  return [`♻️ <code>${key}</code> به تنظیم سرور برگشت.`, ...moneyLines(money, await bnbPrice(ctx))].join('\n');
}

// ---------------------------------------------------------------- the bot's wallet

export async function setKey(ctx: Ctx, args: string[], msg: Incoming): Promise<string> {
  if (args.length > 0) return receiveKey(ctx, args.join(' '), msg);
  if (!msg.privateChat) return PRIVATE_ONLY;
  ctx.kv.set(KEY_PROMPT, String(ctx.now + KEY_WINDOW_MS));
  await commit(ctx); // before the reply leaves: the key may come back within a second
  return [
    '🔑 <b>private key</b> کیف پول ربات را در پیام بعدی بفرستید (تا ۵ دقیقه). پیام بلافاصله پاک می‌شود و کلید رمزنگاری‌شده ذخیره می‌شود.',
    '',
    '⚠️ فقط یک <b>کیف پول جدید و جدا</b> با مبلغ کمی که از دست دادنش برایتان قابل‌تحمل است. پیام‌های ربات رمزنگاری سرتاسری ندارند و هر کس به تلگرام شما دسترسی پیدا کند می‌تواند ربات را کنترل کند؛ <b>تأیید دومرحله‌ای تلگرام</b> را روشن کنید.',
    '⛔️ عبارت بازیابی (۱۲ یا ۲۴ کلمه) را هرگز نفرستید.',
    'اگر ربات جواب نداد، پیام‌تان را خودتان پاک کنید.',
  ].join('\n');
}

export async function receiveKey(ctx: Ctx, raw: string, msg: Incoming): Promise<string> {
  const erased = (await msg.erase()) ? '🧹 پیام حاوی کلید از چت پاک شد.' : '⚠️ پیام حاوی کلید پاک نشد؛ همین الان خودتان پاکش کنید.';
  ctx.kv.del(KEY_PROMPT);
  const fail = (why: string): string => `${why}\n${erased}`;

  if (!msg.privateChat) return fail('⛔️ کلید فقط در چت خصوصی پذیرفته می‌شود. این کلید در گروه دیده شده و دیگر امن نیست؛ موجودی‌اش را جابه‌جا کنید.');
  if (looksLikeSeed(raw)) return fail('⛔️ این عبارت بازیابی (seed phrase) است و کل کیف پول شما را باز می‌کند. هرگز آن را جایی نفرستید؛ فقط private key یک کیف پول جدا. دوباره: /setkey');
  const key = normalizeKey(raw);
  if (!key) return fail('❌ این private key نیست (۶۴ کاراکتر hex، با یا بدون 0x). دوباره: /setkey');

  let address: string;
  try {
    address = (await signerFactory.create(key)).address;
  } catch {
    return fail('❌ کلید خوانده نشد. دوباره: /setkey'); // the library's error text could quote the key
  }

  // another wallet must not take over while real money is (or can be) at work: the tokens stay in the old one
  const current = await walletAddress(ctx).catch(() => null);
  if (current !== null && current !== address) {
    const open = await openLiveCount(ctx);
    if (open > 0) return fail(`⛔️ ${open} موقعیت واقعی باز است و توکن‌هایش در کیف پول فعلی است. اول /close all و بعد از بسته شدن دوباره /setkey`);
    if (ctx.cfg.money.mode === 'live') return fail('⛔️ در حالت واقعی کیف پول عوض نمی‌شود. اول /paper، بعد /setkey و بعد /live');
    if (await monitorRunning(ctx)) return fail(BUSY);
  }
  // A first wallet while the server says TRADE_MODE=live: real money still waits for the person's own /live.
  const holdLive = current === null && ctx.cfg.money.mode === 'live';
  if (holdLive) ctx.kv.set(TRADE_MODE_KEY, 'paper');
  // open positions but no wallet (the server key was removed): only the wallet that holds the tokens can sell them
  const orphans = current === null ? await openLiveCount(ctx) : 0;

  ctx.kv.set(WALLET_KEY, await sealKey(ctx.env, key));
  ctx.kv.set(WALLET_ADDRESS, address);
  ctx.kv.del(LIVE_PROMPT);
  await commit(ctx);
  const price = await bnbPrice(ctx);
  return [
    '✅ <b>کیف پول ربات ذخیره شد</b> (رمزنگاری‌شده)',
    `<code>${address}</code>`,
    (await balanceOf(ctx, address, price)).line,
    erased,
    ...(ctx.env.DB_PERSISTENT === '0' ? ['⚠️ دیتابیس روی Volume نیست و این کلید با دیپلوی بعدی پاک می‌شود.'] : []),
    ...(orphans > 0 ? [`⚠️ ${orphans} موقعیت واقعی باز است؛ فقط کیف پولی که آن توکن‌ها را دارد می‌تواند بفروشدشان.`] : []),
    !holdLive && ctx.cfg.money.mode === 'live' ? 'حالت واقعی روشن است.' : 'برای معامله‌ی واقعی: /live',
  ].join('\n');
}

export async function removeKey(ctx: Ctx, msg: Incoming): Promise<string> {
  if (!msg.privateChat) return PRIVATE_ONLY;
  ctx.kv.del(KEY_PROMPT);
  if (!ctx.kv.get(WALLET_KEY)) {
    return `کلیدی از تلگرام ذخیره نشده است.${ctx.env.PRIVATE_KEY ? ' (PRIVATE_KEY سرور فقط از تنظیمات سرور پاک می‌شود.)' : ''}`;
  }
  const open = await openLiveCount(ctx);
  if (open > 0) return `⛔️ ${open} موقعیت واقعی باز است و فروختن‌شان این کلید را لازم دارد. اول /close all`;
  if (await monitorRunning(ctx)) return BUSY;
  ctx.kv.del(WALLET_KEY);
  ctx.kv.del(WALLET_ADDRESS);
  ctx.kv.del(LIVE_PROMPT);
  ctx.kv.set(TRADE_MODE_KEY, 'paper');
  await commit(ctx);
  return `🗑 کلید پاک شد و حالت به شبیه‌سازی برگشت.${ctx.env.PRIVATE_KEY ? '\nℹ️ PRIVATE_KEY سرور همچنان تنظیم است.' : ''}`;
}

export async function myWallet(ctx: Ctx): Promise<string> {
  const source = keySource(ctx);
  if (!source) return '👛 کیف پولی برای ربات تنظیم نشده. با /setkey تنظیمش کنید.';
  const address = await walletAddress(ctx).catch(() => null);
  if (!address) return '❌ کلید کیف پول خوانده نمی‌شود. دوباره /setkey (یا PRIVATE_KEY سرور را درست کنید).';
  return [
    '👛 <b>کیف پول ربات</b>',
    `<code>${address}</code>`,
    (await balanceOf(ctx, address, await bnbPrice(ctx))).line,
    `کلید: ${source === 'telegram' ? 'از تلگرام (رمزنگاری‌شده) · پاک کردن: /removekey' : 'متغیر PRIVATE_KEY سرور'}`,
    `حالت: <b>${modeText(ctx.cfg.money.mode)}</b>`,
  ].join('\n');
}

// ---------------------------------------------------------------- paper <-> live

async function liveProblems(ctx: Ctx): Promise<{ problems: string[]; address: string }> {
  const problems: string[] = [];
  let address = '';
  if (!keySource(ctx)) problems.push('کیف پول ربات تنظیم نشده: /setkey');
  else {
    try {
      address = (await signerFactory.create((await walletKey(ctx))!)).address; // proves that the key opens and is usable
    } catch {
      problems.push('کلید کیف پول خوانده نمی‌شود: دوباره /setkey');
    }
  }
  if (!ctx.rpc) problems.push('BSC_RPC_URL روی سرور تنظیم نشده');
  if (ctx.env.DB_PERSISTENT === '0') problems.push('دیتابیس روی Volume نیست و موقعیت‌های باز با دیپلوی بعدی فراموش می‌شوند (در Railway یک Volume با مسیر /data وصل کنید)');
  return { problems, address };
}

const notYet = (problems: string[]): string => ['⛔️ هنوز نمی‌شود حالت واقعی را روشن کرد:', ...problems.map((p) => `• ${p}`)].join('\n');

/** Step 1: show what would happen. Nothing changes until /confirm_live. */
export async function goLive(ctx: Ctx, msg: Incoming): Promise<string> {
  if (!msg.privateChat) return PRIVATE_ONLY;
  const { problems, address } = await liveProblems(ctx);
  if (problems.length > 0) return notYet(problems);
  const money = ctx.cfg.money;
  const price = await bnbPrice(ctx);
  const sized = moneyInBnb(money, price);
  const balance = await balanceOf(ctx, address, price);
  const low = sized !== null && balance.bnb !== null && balance.bnb < sized.buyBnb + sized.gasReserveBnb;
  const live = money.mode === 'live';
  if (!live) {
    ctx.kv.set(LIVE_PROMPT, String(ctx.now + LIVE_WINDOW_MS));
    await commit(ctx);
  }
  return [
    live ? 'ℹ️ حالت واقعی (live) از قبل روشن است.' : '⚠️ <b>رفتن به حالت واقعی: از این به بعد پول واقعی خرج می‌شود.</b>',
    '',
    `<code>${address}</code>`,
    balance.line,
    ...moneyLines(money, price),
    ...moneyWarnings(money, price),
    ...switchLines(ctx),
    ...(low ? ['⚠️ موجودی برای یک خرید به‌اضافه‌ی کارمزد کافی نیست.'] : []),
    '',
    ...(live
      ? ['برگشت به شبیه‌سازی: /paper']
      : ['حالت واقعی هنوز روی شبکه‌ی اصلی تست نشده؛ با مبلغ خیلی کم شروع کنید و تراکنش‌ها را در BscScan ببینید.', 'برای تأیید (تا ۲ دقیقه): /confirm_live']),
  ].join('\n');
}

export async function confirmLive(ctx: Ctx, msg: Incoming): Promise<string> {
  if (!msg.privateChat) return PRIVATE_ONLY;
  if (ctx.kv.num(LIVE_PROMPT, 0) < ctx.now) return 'اول /live را بفرستید (تأیید فقط ۲ دقیقه معتبر است).';
  ctx.kv.del(LIVE_PROMPT);
  const { problems } = await liveProblems(ctx);
  if (problems.length > 0) return notYet(problems);
  ctx.kv.set(TRADE_MODE_KEY, 'live');
  await commit(ctx);
  return [
    '✅ <b>حالت واقعی (live) روشن شد.</b> از سیگنال بعدی خرید واقعی انجام می‌شود.',
    ...(safetyOn(ctx.kv) ? [] : ['⚠️ Safety خاموش است: هر توکنی که کیف پول مرجع بخرد، خریده می‌شود (/safety_on).']),
    ...(ctx.kv.get('paused') === '1' ? ['⏸ فعلاً /pause فعال است؛ برای خرید /resume'] : []),
    'برگشت: /paper · توقف خرید: /pause · فروش همه: /close all',
  ].join('\n');
}

export async function goPaper(ctx: Ctx): Promise<string> {
  ctx.kv.set(TRADE_MODE_KEY, 'paper');
  ctx.kv.del(LIVE_PROMPT);
  await commit(ctx);
  const open = await openLiveCount(ctx);
  const rest = open > 0 ? `\n${open} موقعیت واقعی هنوز باز است و طبق حد سود/ضرر مدیریت و فروخته می‌شود. برای فروش همین حالا: /close all` : '';
  return `📝 حالت شبیه‌سازی (paper) روشن شد؛ خرید واقعی جدیدی انجام نمی‌شود.${rest}`;
}
