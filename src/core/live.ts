import { decodeUint, fromUnits, toWei } from '../chain/abi.ts';
import { CHAIN_ID, WBNB } from '../chain/constants.ts';
import { Rpc } from '../chain/rpc.ts';
import { signerFactory, type Signer } from '../chain/signer.ts';
import {
  MAX_UINT, ROUTER, allowanceCalldata, approveCalldata, balanceOfCalldata, buyCalldata, decodeQuote, proceedsFromReceipt, quoteCalldata, sellCalldata,
} from '../chain/swap.ts';
import { COPY_MODE_KEY, MANUAL_KEY, SAFETY_KEY, TRADE_MODE_KEY, parseAddressList, type MoneyConfig } from '../config.ts';
import { all, exec, stmt } from '../db.ts';
import { esc, links, price } from '../format.ts';
import type { D1Stmt, TokenMarket } from '../types.ts';
import { errMsg } from '../util.ts';
import { hasKey, walletKey } from './botWallet.ts';
import { alertOnce, note, type Ctx } from './ctx.ts';
import { amountText, recordBuy, recordClose } from './ledger.ts';
import { REASON_FA, msgPositionClosed, tokenLink } from './messages.ts';
import type { OpenRequest, PositionRow } from './rows.ts';

// REAL-MONEY TRADING. New buys only happen in live mode (/live or TRADE_MODE) with a wallet key (/setkey or PRIVATE_KEY).
// It supports PancakeSwap V2 pools quoted in WBNB (fee-on-transfer safe swap functions), nothing else.
// State machine of a live position: opening -> open -> closing -> closed (or closed with buy_failed).

const TX_TIMEOUT_MS = 3 * 60_000; // a transaction not mined after this long is treated as dropped
const MAX_IMPACT_PCT = 8; // refuse a buy that would move the pool price by more than this
const MAX_IMPACT_UNSAFE_PCT = 30; // with /safety off: only a pool so thin that the money would just evaporate is refused
const MAX_SELL_ATTEMPTS = 5;
const MAX_APPROVE_ATTEMPTS = 3;

const signers = new WeakMap<object, Promise<Signer>>();

async function openSigner(ctx: Ctx): Promise<Signer> {
  try {
    const key = await walletKey(ctx);
    if (!key) throw new Error('no key');
    return await signerFactory.create(key);
  } catch {
    // the library's own error text could quote the key, so it is not passed on
    alertOnce(ctx, 'wallet-key', '❗ <b>کلید کیف پول ربات در دسترس نیست</b>؛ خرید و فروش واقعی انجام نمی‌شود. کلید همان کیف پول را دوباره با /setkey بفرستید.', 3_600_000);
    throw new Error('the wallet key is missing or cannot be opened (/setkey)');
  }
}

function signerFor(ctx: Ctx): Promise<Signer> {
  let signer = signers.get(ctx);
  if (!signer) {
    signer = openSigner(ctx);
    signers.set(ctx, signer);
  }
  return signer;
}

/**
 * /paper, /pause, /safety on and a change of the copied wallets sent while this run was already under way still count:
 * they are read again from the database right before money moves.
 */
async function stoppedMeanwhile(ctx: Ctx, leader: string): Promise<boolean> {
  const rows = await all<{ key: string; value: string }>(
    ctx.db,
    `SELECT key, value FROM kv WHERE key IN ('paused', ?, ?, ?, ?)`,
    TRADE_MODE_KEY, SAFETY_KEY, COPY_MODE_KEY, MANUAL_KEY,
  );
  const stored = new Map(rows.map((r) => [r.key, r.value]));
  if (stored.get('paused') === '1' || stored.get(TRADE_MODE_KEY) === 'paper') return true;
  if (!ctx.cfg.safety && stored.get(SAFETY_KEY) !== 'off') return true; // safety was switched back on
  if (stored.get(COPY_MODE_KEY) === 'manual') return !parseAddressList(stored.get(MANUAL_KEY)).includes(leader);
  return ctx.cfg.manual !== null; // back to automatic: the chosen wallet is not what is copied any more
}

/** Transactions can be sent through a separate (private / MEV-protected) RPC. */
function sendingRpc(ctx: Ctx): Rpc {
  if (ctx.env.TX_RPC_URL) return new Rpc(ctx.env.TX_RPC_URL, ctx.budget);
  if (!ctx.rpc) throw new Error('BSC_RPC_URL is not set');
  return ctx.rpc;
}

async function sendTransaction(ctx: Ctx, signer: Signer, tx: { to: string; data: string; value: bigint }): Promise<string> {
  const rpc = ctx.rpc;
  if (!rpc) throw new Error('BSC_RPC_URL is not set');
  const capWei = BigInt(Math.round(ctx.cfg.money.maxGasGwei * 1e9));
  const [priceHex, nonceHex] = await rpc.batch<string>([
    { method: 'eth_gasPrice', params: [] },
    { method: 'eth_getTransactionCount', params: [signer.address, 'pending'] },
  ]);
  if (!priceHex || !nonceHex) throw new Error('could not read the gas price or nonce');
  const gasPrice = BigInt(priceHex);
  if (capWei > 0n && gasPrice > capWei) {
    throw new Error(`gas price ${(Number(gasPrice) / 1e9).toFixed(2)} gwei is above the limit of ${ctx.cfg.money.maxGasGwei} gwei`);
  }
  const bumped = (gasPrice * 11n) / 10n;
  const finalPrice = capWei > 0n && bumped > capWei ? capWei : bumped;
  // eth_estimateGas runs the transaction: a honeypot or a failing swap stops here, before any money moves.
  const estimate = await rpc.estimateGas({ from: signer.address, to: tx.to, data: tx.data, value: tx.value });
  const raw = await signer.sign({
    chainId: CHAIN_ID,
    nonce: Number(BigInt(nonceHex)),
    gasPrice: finalPrice,
    gas: (estimate * 13n) / 10n,
    to: tx.to,
    value: tx.value,
    data: tx.data,
  });
  return sendingRpc(ctx).sendRawTransaction(raw);
}

const deadline = (ctx: Ctx): bigint => BigInt(Math.floor(ctx.now / 1000) + 120);
const txLink = (hash: string): string => `<a href="${links.tx(hash)}">تراکنش</a>`;

export type LiveOpen = { ok: true; action: string } | { ok: false; reason: string };

/** Sends the real buy. The position row is written first so a crash can never leave bought tokens untracked. */
export async function openLivePosition(ctx: Ctx, req: OpenRequest, money: MoneyConfig = ctx.cfg.money): Promise<LiveOpen> {
  const { signal: s, market: m, security } = req;
  const rpc = ctx.rpc;
  if (!hasKey(ctx)) return { ok: false, reason: 'کیف پول ربات تنظیم نشده (/setkey یا PRIVATE_KEY)' };
  if (!rpc) return { ok: false, reason: 'BSC_RPC_URL تنظیم نشده' };
  if (m.quoteAddress !== WBNB || m.dexId !== 'pancakeswap' || m.labels.some((l) => /v3|v4|infinity/i.test(l))) {
    return { ok: false, reason: 'خرید واقعی فقط برای استخر PancakeSwap V2 با جفت WBNB پشتیبانی می‌شود' };
  }
  if (!req.bnbUsd) return { ok: false, reason: 'قیمت BNB در دسترس نیست' };

  let signer: Signer;
  try {
    signer = await signerFor(ctx);
  } catch {
    return { ok: false, reason: 'کلید کیف پول ربات خوانده نمی‌شود (/setkey)' };
  }

  try {
    const value = toWei(money.buyBnb);
    const balance = await rpc.getBalance(signer.address);
    if (balance < value + toWei(money.gasReserveBnb)) {
      return { ok: false, reason: `موجودی BNB کیف پول ربات کافی نیست (${fromUnits(balance, 18).toFixed(4)} BNB)` };
    }
    const quote = decodeQuote(await rpc.ethCall({ to: ROUTER, data: quoteCalldata(value, [WBNB, m.address]) }).catch(() => null));
    if (quote === null || quote === 0n) return { ok: false, reason: 'استخر V2/WBNB برای این توکن پیدا نشد' };

    const expected = (money.buyBnb * req.bnbUsd) / m.priceUsd;
    const got = fromUnits(quote, req.decimals ?? 18);
    const impactPct = (1 - got / expected) * 100;
    if (!(got / expected < 1.5)) return { ok: false, reason: 'قیمت استخر با قیمت بازار نمی‌خواند' };
    if (impactPct > (ctx.cfg.safety ? MAX_IMPACT_PCT : MAX_IMPACT_UNSAFE_PCT)) return { ok: false, reason: `اثر قیمتی خرید زیاد است (${impactPct.toFixed(1)}٪)` };

    const bps = Math.min(4000, Math.round((money.slippagePct + security.buyTaxPct) * 100));
    const minOut = (quote * BigInt(10_000 - bps)) / 10_000n;

    if (await stoppedMeanwhile(ctx, s.wallet)) return { ok: false, reason: 'خرید واقعی متوقف شد: تنظیمات همین الان عوض شد (/paper، /pause، /safety یا /manual)' };

    const inserted = await exec(
      ctx.db,
      `INSERT OR IGNORE INTO positions (token, symbol, leader, signal_id, mode, status, entry_price_usd, peak_price_usd, last_price_usd,
          entry_liquidity_usd, size_bnb, bnb_usd, decimals, buy_tax, sell_tax, leader_amount, note, opened_at)
       VALUES (?, ?, ?, ?, 'live', 'opening', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'buy pending', ?)`,
      m.address, m.symbol, s.wallet, s.id, m.priceUsd, m.priceUsd, m.priceUsd, m.liquidityUsd, money.buyBnb, req.bnbUsd, req.decimals,
      security.buyTaxPct, security.sellTaxPct, s.leader_amount, ctx.now,
    );
    if (inserted === 0) return { ok: false, reason: 'برای این توکن پوزیشن فعال دیگری وجود دارد' };

    let hash: string;
    try {
      hash = await sendTransaction(ctx, signer, { to: ROUTER, data: buyCalldata(minOut, m.address, signer.address, deadline(ctx)), value });
    } catch (error) {
      await exec(
        ctx.db,
        `UPDATE positions SET status = 'closed', close_reason = 'buy_failed', pnl_pct = 0, pnl_bnb = 0, note = ?, closed_at = ?
         WHERE token = ? AND mode = 'live' AND status = 'opening'`,
        errMsg(error).slice(0, 200), ctx.now, m.address,
      );
      return { ok: false, reason: `خرید واقعی ارسال نشد: ${errMsg(error).slice(0, 120)}` };
    }
    await exec(ctx.db, `UPDATE positions SET buy_tx = ?, tx_sent_at = ? WHERE token = ? AND mode = 'live' AND status = 'opening'`, hash, ctx.now, m.address);
    recordBuy(ctx, 'live', money.buyBnb, money.buyUsd ?? money.buyBnb * req.bnbUsd);
    return { ok: true, action: `خرید <b>واقعی</b> ارسال شد: ${amountText(money)} — ${txLink(hash)} (پس از تأیید اعلام می‌شود)` };
  } catch (error) {
    return { ok: false, reason: `خرید واقعی انجام نشد: ${errMsg(error).slice(0, 120)}` };
  }
}

async function tokenBalance(rpc: Rpc, token: string, owner: string): Promise<bigint | null> {
  const [hex] = await rpc.ethCallBatch([{ to: token, data: balanceOfCalldata(owner) }]);
  return hex === null || hex === undefined ? null : decodeUint(hex);
}

function failBuy(ctx: Ctx, p: PositionRow, why: string, statements: D1Stmt[]): void {
  statements.push(
    stmt(ctx.db, `UPDATE positions SET status = 'closed', close_reason = 'buy_failed', pnl_pct = 0, pnl_bnb = 0, note = ?, closed_at = ? WHERE id = ?`, why.slice(0, 200), ctx.now, p.id),
  );
  ctx.out.push(`❌ <b>خرید واقعی ناموفق بود</b> — ${tokenLink(p.symbol, p.token)}\n${esc(why)}`);
}

async function stepOpening(ctx: Ctx, p: PositionRow, statements: D1Stmt[]): Promise<void> {
  const rpc = ctx.rpc!;
  let timedOut = false;
  if (!p.buy_tx) {
    if (ctx.now - p.opened_at < 2 * 60_000) return; // the transaction is still being sent
    timedOut = true; // the hash was lost: the balance decides
  } else {
    const receipt = await rpc.getReceipt(p.buy_tx);
    if (!receipt) {
      if (ctx.now - (p.tx_sent_at ?? p.opened_at) <= TX_TIMEOUT_MS) return;
      timedOut = true;
    } else if (receipt.status !== '0x1') {
      failBuy(ctx, p, 'تراکنش خرید در بلاک‌چین ناموفق بود (revert)', statements);
      return;
    }
  }

  const signer = await signerFor(ctx);
  const balance = await tokenBalance(rpc, p.token, signer.address);
  if (balance === null) return; // try again next minute
  if (balance === 0n) {
    failBuy(ctx, p, timedOut ? 'تراکنش خرید تأیید نشد و توکنی دریافت نشد' : 'تراکنش موفق بود اما توکنی دریافت نشد', statements);
    return;
  }

  const tokens = fromUnits(balance, p.decimals ?? 18);
  const effective = p.bnb_usd && tokens > 0 ? (p.size_bnb * p.bnb_usd) / tokens : p.entry_price_usd;
  statements.push(
    stmt(ctx.db, `UPDATE positions SET status = 'open', token_amount = ?, entry_price_usd = ?, note = NULL WHERE id = ?`, balance.toString(), effective, p.id),
  );
  ctx.out.push(`✅ <b>خرید واقعی تأیید شد</b> — ${tokenLink(p.symbol, p.token)}\nقیمت مؤثر ورود (با اسلیپیج و tax): $${price(effective)}`);

  // Approve the router right away so that a later sale needs one transaction less.
  try {
    const hash = await sendTransaction(ctx, signer, { to: p.token, data: approveCalldata(ROUTER, MAX_UINT), value: 0n });
    statements.push(stmt(ctx.db, 'UPDATE positions SET approve_tx = ?, tx_sent_at = ? WHERE id = ?', hash, ctx.now, p.id));
  } catch (error) {
    note(ctx, `approve after buy failed (will retry when selling): ${errMsg(error)}`);
  }
}

function closeLive(ctx: Ctx, p: PositionRow, m: TokenMarket | undefined, proceedsBnb: number | null, reason: string, statements: D1Stmt[]): void {
  const pnlBnb = proceedsBnb === null ? null : proceedsBnb - p.size_bnb;
  const pnlPct = proceedsBnb === null || p.size_bnb <= 0 ? null : (proceedsBnb / p.size_bnb - 1) * 100;
  const last = m && m.priceUsd > 0 ? m.priceUsd : p.last_price_usd;
  statements.push(
    stmt(
      ctx.db,
      `UPDATE positions SET status = 'closed', last_price_usd = ?, proceeds_bnb = ?, pnl_pct = ?, pnl_bnb = ?, close_reason = ?, closed_at = ?, note = NULL WHERE id = ?`,
      last, proceedsBnb, pnlPct, pnlBnb, reason, ctx.now, p.id,
    ),
  );
  if (pnlBnb !== null) recordClose(ctx, 'live', pnlBnb, p.bnb_usd);
  ctx.out.push(msgPositionClosed({ ...p, status: 'closed', last_price_usd: last, pnl_pct: pnlPct, pnl_bnb: pnlBnb, close_reason: reason, closed_at: ctx.now }, ctx.now));
}

/** Sends the approval or the sell transaction, whichever is needed next. Writes are immediate (money is moving). */
async function beginSell(ctx: Ctx, p: PositionRow, m: TokenMarket | undefined, reason: string, statements: D1Stmt[]): Promise<void> {
  const rpc = ctx.rpc!;
  const signer = await signerFor(ctx);
  const [balHex, allowHex] = await rpc.ethCallBatch([
    { to: p.token, data: balanceOfCalldata(signer.address) },
    { to: p.token, data: allowanceCalldata(signer.address, ROUTER) },
  ]);
  if (balHex === null || balHex === undefined) throw new Error('could not read the token balance');
  const balance = decodeUint(balHex);
  if (balance === 0n) {
    closeLive(ctx, p, m, null, reason, statements); // nothing left to sell (sold by hand?)
    return;
  }
  const allowance = allowHex ? decodeUint(allowHex) : 0n;
  const attempt = p.sell_attempts;

  try {
    if (allowance < balance) {
      // A token whose approval does not take effect would otherwise be approved (and paid for) again every minute.
      if (p.approve_attempts >= MAX_APPROVE_ATTEMPTS) throw new Error(`the approval did not take effect after ${MAX_APPROVE_ATTEMPTS} tries`);
      const hash = await sendTransaction(ctx, signer, { to: p.token, data: approveCalldata(ROUTER, MAX_UINT), value: 0n });
      await exec(
        ctx.db,
        `UPDATE positions SET status = 'closing', close_requested = COALESCE(close_requested, ?), approve_tx = ?, tx_sent_at = ?, token_amount = ?,
           approve_attempts = approve_attempts + 1, note = 'approving' WHERE id = ?`,
        reason, hash, ctx.now, balance.toString(), p.id,
      );
      return;
    }
    const quote = decodeQuote(await rpc.ethCall({ to: ROUTER, data: quoteCalldata(balance, [p.token, WBNB]) }).catch(() => null));
    const slippage = Math.min(90, ctx.cfg.money.slippagePct + p.sell_tax + attempt * 15);
    // after four failed attempts any price is accepted: being stuck in a dying token is worse
    const minOut = quote !== null && attempt < 4 ? (quote * BigInt(10_000 - Math.round(slippage * 100))) / 10_000n : 0n;
    const hash = await sendTransaction(ctx, signer, {
      to: ROUTER,
      data: sellCalldata(balance, minOut, p.token, signer.address, deadline(ctx)),
      value: 0n,
    });
    await exec(
      ctx.db,
      `UPDATE positions SET status = 'closing', close_requested = COALESCE(close_requested, ?), sell_tx = ?, tx_sent_at = ?,
         sell_attempts = sell_attempts + 1, token_amount = ?, note = NULL WHERE id = ?`,
      reason, hash, ctx.now, balance.toString(), p.id,
    );
    ctx.out.push(`📤 <b>فروش واقعی ارسال شد</b> (${REASON_FA[reason] ?? esc(reason)}) — ${tokenLink(p.symbol, p.token)} ${txLink(hash)}`);
  } catch (error) {
    await exec(
      ctx.db,
      `UPDATE positions SET status = 'closing', close_requested = COALESCE(close_requested, ?), sell_attempts = sell_attempts + 1, note = ? WHERE id = ?`,
      reason, `sell failed: ${errMsg(error).slice(0, 150)}`, p.id,
    );
    note(ctx, `sell of position ${p.id} failed: ${errMsg(error)}`);
  }
}

async function stepClosing(ctx: Ctx, p: PositionRow, m: TokenMarket | undefined, reason: string | null, statements: D1Stmt[]): Promise<void> {
  const rpc = ctx.rpc!;
  const why = p.close_requested ?? reason ?? 'manual';
  if (p.sell_tx) {
    const receipt = await rpc.getReceipt(p.sell_tx);
    if (!receipt) {
      if (ctx.now - (p.tx_sent_at ?? 0) > TX_TIMEOUT_MS) {
        statements.push(stmt(ctx.db, `UPDATE positions SET sell_tx = NULL, note = 'sell was not mined, trying again' WHERE id = ?`, p.id));
      }
      return;
    }
    if (receipt.status === '0x1') {
      const proceeds = proceedsFromReceipt(receipt);
      closeLive(ctx, p, m, proceeds > 0n ? fromUnits(proceeds, 18) : null, why, statements);
      return;
    }
    statements.push(stmt(ctx.db, `UPDATE positions SET sell_tx = NULL, note = 'sell reverted, trying again' WHERE id = ?`, p.id));
    return;
  }
  if (p.approve_tx) {
    // Only an approval that was sent as part of this sale is waited for; an older one (from the buy) never delays
    // a sale, because beginSell reads the real allowance anyway.
    if (p.note === 'approving') {
      const receipt = await rpc.getReceipt(p.approve_tx);
      if (!receipt && ctx.now - (p.tx_sent_at ?? 0) <= TX_TIMEOUT_MS) return; // still waiting for the approval
    }
    await exec(ctx.db, 'UPDATE positions SET approve_tx = NULL WHERE id = ?', p.id);
    p.approve_tx = null;
  }
  if (p.sell_attempts >= MAX_SELL_ATTEMPTS) {
    alertOnce(
      ctx,
      `stuck:${p.id}`,
      `❗ <b>فروش واقعی ${tokenLink(p.symbol, p.token)} ${p.sell_attempts} بار ناموفق بود.</b>\nتوکن را دستی بفروشید، یا بعد از رفع مشکل <code>/close ${p.id}</code> را دوباره بزنید.`,
      6 * 3_600_000,
    );
    return;
  }
  await beginSell(ctx, p, m, why, statements);
}

async function stepOpen(ctx: Ctx, p: PositionRow, m: TokenMarket | undefined, reason: string | null, statements: D1Stmt[]): Promise<void> {
  const rpc = ctx.rpc!;
  if (p.approve_tx) {
    const receipt = await rpc.getReceipt(p.approve_tx);
    if (receipt || ctx.now - (p.tx_sent_at ?? 0) > TX_TIMEOUT_MS) {
      // written at once (not queued): a sale started below may store a new approval hash that a queued
      // statement would wipe out when the batch is applied at the end of the run
      await exec(ctx.db, 'UPDATE positions SET approve_tx = NULL WHERE id = ?', p.id);
      p.approve_tx = null;
    }
  }
  if (m && m.priceUsd > 0) {
    const peak = Math.max(p.peak_price_usd, m.priceUsd);
    if (peak !== p.peak_price_usd || Math.abs(m.priceUsd / p.last_price_usd - 1) > 0.002 || p.missing_since !== null) {
      statements.push(stmt(ctx.db, 'UPDATE positions SET last_price_usd = ?, peak_price_usd = ?, missing_since = NULL WHERE id = ?', m.priceUsd, peak, p.id));
    }
  }
  if (reason) await beginSell(ctx, p, m, reason, statements);
}

/** One minute of life of a live position: confirm the buy, follow prices, sell when an exit rule fires. */
export async function stepLivePosition(ctx: Ctx, p: PositionRow, m: TokenMarket | undefined, reason: string | null, statements: D1Stmt[]): Promise<void> {
  if (!ctx.rpc) {
    note(ctx, 'a live position needs BSC_RPC_URL');
    return;
  }
  if (p.status === 'opening') await stepOpening(ctx, p, statements);
  else if (p.status === 'open') await stepOpen(ctx, p, m, reason, statements);
  else if (p.status === 'closing') await stepClosing(ctx, p, m, reason, statements);
}
