import { COPY_MODE_KEY, MANUAL_KEY, MAX_MANUAL_WALLETS, SAFETY_KEY, manualWallets, moneyConfig, safetyOn } from '../config.ts';
import { walletAddress } from '../core/botWallet.ts';
import type { Ctx } from '../core/ctx.ts';
import { exec } from '../db.ts';
import { isAddress, lc } from '../util.ts';
import { PRIVATE_ONLY, commit, switchLines, walletLink, type Incoming } from './control.ts';

// The two switches of the copying itself, both kept in the database until the person changes them again:
// safety (are tokens checked before a buy is copied?) and the mode (automatic watchlist, or only the wallets of /manual).

const WALLET_PROMPT = 'manual:await'; // kv: until when the next message is taken as the wallet to copy
const SAFETY_PROMPT = 'safety:await'; // kv: until when /confirm_safety_off is accepted
const PROMPT_MS = 5 * 60_000;
const CONFIRM_MS = 2 * 60_000;

export const awaitingWallet = (ctx: Ctx): boolean => ctx.kv.num(WALLET_PROMPT, 0) >= ctx.now;
export const cancelWalletPrompt = (ctx: Ctx): void => ctx.kv.del(WALLET_PROMPT);

// ---------------------------------------------------------------- safety

const UNSAFE_MEANS = [
  'با safety خاموش، <b>هر توکنی</b> که کیف پول مرجع بخرد کپی می‌شود؛ بررسی honeypot و tax، نقدینگی، سن، فاصله‌ی قیمت و حداقل خرید او فقط گزارش می‌شوند.',
  'سر جایشان می‌مانند: مبلغ خرید، تعداد هم‌زمان، سقف خرید و ضرر روزانه و حد سود/ضرر. در live فقط توکن‌هایی خریدنی‌اند که استخر PancakeSwap V2 با BNB دارند (سقف اثر قیمتی ۳۰٪).',
  '⚠️ توکن honeypot خریده می‌شود ولی فروخته نمی‌شود؛ مبلغ هر خرید را کم نگه دارید.',
].join('\n');

async function turnOff(ctx: Ctx): Promise<string> {
  ctx.kv.set(SAFETY_KEY, 'off');
  ctx.kv.del(SAFETY_PROMPT);
  await commit(ctx);
  return ['⚠️ <b>Safety خاموش شد.</b>', UNSAFE_MEANS, '', 'روشن کردن: /safety_on'].join('\n');
}

export async function safetyEnable(ctx: Ctx): Promise<string> {
  ctx.kv.del(SAFETY_KEY);
  ctx.kv.del(SAFETY_PROMPT);
  await commit(ctx);
  return '🛡 <b>Safety روشن شد.</b> از خرید بعدی همه‌ی بررسی‌ها دوباره اعمال می‌شوند.';
}

/** In live mode this needs a second message: from here on real money goes into unchecked tokens. */
export async function safetyDisable(ctx: Ctx, msg: Incoming): Promise<string> {
  if (!msg.privateChat) return PRIVATE_ONLY;
  if (!safetyOn(ctx.kv)) return 'Safety از قبل خاموش است. روشن کردن: /safety_on';
  if (moneyConfig(ctx.env, ctx.kv).mode !== 'live') return turnOff(ctx);
  ctx.kv.set(SAFETY_PROMPT, String(ctx.now + CONFIRM_MS));
  await commit(ctx);
  return ['⚠️ <b>حالت واقعی روشن است.</b>', UNSAFE_MEANS, '', 'برای تأیید تا ۲ دقیقه: /confirm_safety_off'].join('\n');
}

export async function confirmSafetyOff(ctx: Ctx, msg: Incoming): Promise<string> {
  if (!msg.privateChat) return PRIVATE_ONLY;
  if (ctx.kv.num(SAFETY_PROMPT, 0) < ctx.now) return 'درخواست تأییدی باز نیست. اول /safety_off را بفرستید.';
  return turnOff(ctx);
}

export async function safetyCommand(ctx: Ctx, args: string[], msg: Incoming): Promise<string> {
  const arg = (args[0] ?? '').toLowerCase();
  if (arg === 'off') return safetyDisable(ctx, msg);
  if (arg === 'on') return safetyEnable(ctx);
  return [switchLines(ctx)[0], '', UNSAFE_MEANS].join('\n');
}

// ---------------------------------------------------------------- manual mode

const USAGE = '<code>/manual 0x…</code> (یک یا چند آدرس) · <code>/manual add 0x…</code> · <code>/manual remove 0x…</code> · برگشت: /auto';

async function setManual(ctx: Ctx, wallets: string[]): Promise<string> {
  const own = await walletAddress(ctx).catch(() => null);
  if (own && wallets.includes(lc(own))) return '⛔️ این کیف پول خود ربات است؛ آدرس کیف پولی را بدهید که می‌خواهید از آن تقلید شود.';
  ctx.kv.set(COPY_MODE_KEY, 'manual');
  ctx.kv.set(MANUAL_KEY, JSON.stringify(wallets));
  ctx.kv.del(WALLET_PROMPT);
  await commit(ctx);
  const sellPct = ctx.cfg.filters.COPY_SELL_PCT;
  return [
    wallets.length > 0 ? '🎯 <b>حالت manual</b>؛ فقط خریدهای این‌ها کپی می‌شود:' : '🎯 <b>حالت manual</b> با لیست خالی: فعلاً هیچ خریدی کپی نمی‌شود.',
    ...wallets.map((a) => `• ${walletLink(a)}`),
    'تا وقتی /auto نزنید همین می‌ماند (کشف خودکار کیف پول هم متوقف است).',
    safetyOn(ctx.kv) ? '🛡 Safety روشن است، پس فقط خریدهای تأییدشده کپی می‌شوند. برای کپی همه‌ی خریدها: /safety_off' : '⚠️ Safety خاموش است: همه‌ی خریدهایش کپی می‌شود.',
    `فروش: ${sellPct > 0 ? `وقتی او دست‌کم ${sellPct}٪ را بفروشد، یا ` : ''}با حد سود/ضرر خودتان (/filters).`,
    ...(moneyConfig(ctx.env, ctx.kv).mode === 'live' ? ['⚠️ حالت واقعی است: با پول واقعی کپی می‌شود.'] : []),
    ...(ctx.env.BSC_RPC_URL ? [] : ['❗ BSC_RPC_URL تنظیم نشده و کیف پول‌ها رصد نمی‌شوند.']),
    ...(ctx.env.DB_PERSISTENT === '0' ? ['⚠️ دیتابیس روی Volume نیست: با دیپلوی بعدی به حالت خودکار برمی‌گردد.'] : []),
  ].join('\n');
}

export async function manualCommand(ctx: Ctx, args: string[], msg: Incoming): Promise<string> {
  const current = manualWallets(ctx.kv);
  if (args.length === 0 && current) return [switchLines(ctx)[1], USAGE].join('\n');
  if (!msg.privateChat) return PRIVATE_ONLY;
  if (args.length === 0) {
    ctx.kv.set(WALLET_PROMPT, String(ctx.now + PROMPT_MS));
    await commit(ctx);
    return 'آدرس کیف پولی که می‌خواهید از آن تقلید شود را در پیام بعدی بفرستید (تا ۵ دقیقه).';
  }

  const action = args[0]!.toLowerCase();
  const rest = action === 'add' || action === 'remove' ? args.slice(1) : args;
  const given = rest.join(' ').split(/[\s,،]+/).filter(Boolean).map(lc);
  if (given.length === 0 || !given.every(isAddress)) return `آدرس معتبر بدهید. ${USAGE}`;
  if (action === 'remove' && !current) return 'حالت manual روشن نیست.';

  const wallets =
    action === 'remove' ? current!.filter((a) => !given.includes(a)) : [...new Set([...(action === 'add' ? (current ?? []) : []), ...given])];
  if (wallets.length > MAX_MANUAL_WALLETS) return `در حالت manual حداکثر ${MAX_MANUAL_WALLETS} کیف پول.`;
  return setManual(ctx, wallets);
}

/** The message after a bare /manual: an address, or a link that contains one. */
export async function receiveWallet(ctx: Ctx, text: string, msg: Incoming): Promise<string> {
  cancelWalletPrompt(ctx);
  const addresses = text.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g);
  return addresses ? manualCommand(ctx, addresses, msg) : '❌ آدرس کیف پولی در پیام نبود. دوباره: /manual';
}

export async function autoCommand(ctx: Ctx, msg: Incoming): Promise<string> {
  if (!msg.privateChat) return PRIVATE_ONLY;
  if (!manualWallets(ctx.kv)) return 'کپی همین الان هم خودکار است (از واچ‌لیست).';
  ctx.kv.del(COPY_MODE_KEY);
  ctx.kv.del(MANUAL_KEY);
  // a buy of a chosen wallet that is not on the watchlist is not copied any more
  await exec(
    ctx.db,
    `UPDATE signals SET state = 'skipped', reasons = '["back in automatic mode: this wallet is not followed"]', evaluated_at = ?
     WHERE state = 'pending' AND wallet NOT IN (SELECT address FROM wallets WHERE status = 'watching')`,
    ctx.now,
  );
  await commit(ctx);
  return '🎯 <b>برگشت به حالت خودکار</b>: کیف پول‌های واچ‌لیست کپی می‌شوند. موقعیت‌های باز مثل قبل مدیریت می‌شوند.';
}

/** /remove also takes a wallet off the manual list: removed means never copied. */
export function removeFromManual(ctx: Ctx, address: string): boolean {
  const wallets = manualWallets(ctx.kv);
  if (!wallets?.includes(address)) return false;
  ctx.kv.set(MANUAL_KEY, JSON.stringify(wallets.filter((a) => a !== address)));
  return true;
}
