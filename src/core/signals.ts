import { SELECTOR, decodeUint } from '../chain/abi.ts';
import { all, placeholders, stmt } from '../db.ts';
import { pct, usd } from '../format.ts';
import { fetchMarketsAny } from '../sources/markets.ts';
import type { D1Stmt, SecurityVerdict, TokenMarket } from '../types.ts';
import { errMsg } from '../util.ts';
import { note, type Ctx } from './ctx.ts';
import { learnBnbUsd } from './ledger.ts';
import { msgSignalPassed, msgSignalRejected } from './messages.ts';
import { loadActive, openFromSignal, type OpenOutcome } from './positions.ts';
import type { OpenRequest, SignalRow, WalletRowFull } from './rows.ts';
import { checkMarket } from './tokenFilter.ts';
import { cacheSecurityStmt, cachedSecurity, loadTokens, securityFor, type SecurityOutcome, type TokenRow } from './tokens.ts';

export interface SignalsResult {
  evaluated: number;
  passed: number;
  rejected: number;
  skipped: number;
  expired: number;
  pending: number; // could not be decided yet, retried on the next run
}

/** Token decimals, from the database or (for new tokens) from the chain in one batched call. */
async function resolveDecimals(ctx: Ctx, tokens: string[], rows: Map<string, TokenRow>): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const missing: string[] = [];
  for (const t of tokens) {
    const known = rows.get(t)?.decimals;
    if (known !== null && known !== undefined) out.set(t, known);
    else missing.push(t);
  }
  if (missing.length > 0 && ctx.rpc && ctx.budget.remaining >= 1) {
    const results = await ctx.rpc.ethCallBatch(missing.map((to) => ({ to, data: SELECTOR.decimals }))).catch(() => missing.map(() => null));
    missing.forEach((token, i) => {
      const raw = results[i];
      const n = raw ? Number(decodeUint(raw)) : Number.NaN;
      out.set(token, Number.isInteger(n) && n >= 0 && n <= 36 ? n : null);
    });
  }
  return out;
}

function leaderPrice(s: SignalRow, spentUsd: number, decimals: number | null): number | null {
  if (decimals === null) return null;
  try {
    const tokens = Number(BigInt(s.leader_amount)) / 10 ** decimals;
    return tokens > 0 && spentUsd > 0 ? spentUsd / tokens : null;
  } catch {
    return null;
  }
}

interface Passed {
  s: SignalRow;
  m: TokenMarket;
  security: SecurityVerdict;
  spentUsd: number;
  leaderPriceUsd: number | null;
  chasePct: number | null;
  unsafe: string[] | null; // with /safety off: what the checks would have refused; null = safety is on
}

/**
 * Stage 3. Every buy of a watched wallet waits in the signals table as "pending". Here each one gets the same
 * market + security checks as a discovered token (market rules in "signal" mode), plus a check that the price has
 * not already run away from the leader's entry. A signal that passes opens a position and is announced.
 * With /safety off the same checks only write their findings into the message: every buy is copied.
 */
export async function evaluateSignals(ctx: Ctx): Promise<SignalsResult> {
  const f = ctx.cfg.filters;
  const result: SignalsResult = { evaluated: 0, passed: 0, rejected: 0, skipped: 0, expired: 0, pending: 0 };
  const pending = await all<SignalRow>(ctx.db, `SELECT * FROM signals WHERE state = 'pending' ORDER BY bought_at LIMIT 30`);
  if (pending.length === 0) return result;

  const statements: D1Stmt[] = [];
  const setState = (s: SignalRow, state: string, reasons: string[], extra: { symbol?: string; spentUsd?: number; leaderPrice?: number | null; price?: number } = {}): void => {
    statements.push(
      stmt(
        ctx.db,
        `UPDATE signals SET state = ?, reasons = ?, symbol = COALESCE(?, symbol), spent_usd = COALESCE(?, spent_usd),
           leader_price_usd = COALESCE(?, leader_price_usd), price_usd = COALESCE(?, price_usd), attempts = attempts + 1, evaluated_at = ?
         WHERE id = ?`,
        state, JSON.stringify(reasons), extra.symbol ?? null, extra.spentUsd ?? null, extra.leaderPrice ?? null, extra.price ?? null, ctx.now, s.id,
      ),
    );
  };

  const maxAge = f.MAX_SIGNAL_DELAY_MIN * 60_000;
  const live: SignalRow[] = [];
  for (const s of pending) {
    if (maxAge > 0 && ctx.now - s.bought_at > maxAge) {
      setState(s, 'expired', [`older than ${f.MAX_SIGNAL_DELAY_MIN} minutes when it could be evaluated`]);
      result.expired += 1;
    } else live.push(s);
  }

  try {
    if (live.length > 0) await evaluateLive(ctx, live, statements, setState, result);
  } catch (error) {
    note(ctx, `signal evaluation stopped: ${errMsg(error)}`);
  } finally {
    if (statements.length > 0) await ctx.db.batch(statements);
  }
  return result;
}

type SetState = (s: SignalRow, state: string, reasons: string[], extra?: { symbol?: string; spentUsd?: number; leaderPrice?: number | null; price?: number }) => void;

async function evaluateLive(ctx: Ctx, live: SignalRow[], statements: D1Stmt[], setState: SetState, result: SignalsResult): Promise<void> {
  const f = ctx.cfg.filters;
  const { safety, manual } = ctx.cfg;
  if (manual) {
    // a buy that was noted before /manual, from a wallet that was not chosen
    live = live.filter((s) => {
      if (manual.includes(s.wallet)) return true;
      setState(s, 'skipped', ['manual mode: this wallet is not copied']);
      result.skipped += 1;
      return false;
    });
    if (live.length === 0) return;
  }
  const tokens = [...new Set(live.map((s) => s.token))];
  let markets: Map<string, TokenMarket>;
  try {
    const res = await fetchMarketsAny(ctx.budget, tokens, { fallbackMax: f.MARKET_FALLBACK_MAX, full: true, paprikaKey: ctx.env.DEXPAPRIKA_API_KEY });
    markets = res.markets;
    if (res.source === 'dexpaprika') note(ctx, `signals: prices from DexPaprika (DexScreener unavailable), ${markets.size} of ${tokens.length} tokens`);
  } catch (error) {
    note(ctx, `DexScreener (signals): ${errMsg(error)}`);
    result.pending += live.length;
    return;
  }
  const bnbUsd = learnBnbUsd(ctx, markets.values());
  const known = await loadTokens(ctx, tokens);
  const decimals = await resolveDecimals(ctx, tokens, known);
  const memo = new Map<string, SecurityOutcome>();
  const passed: Passed[] = [];

  const reject = (s: SignalRow, m: TokenMarket, reasons: string[], extra: { spentUsd?: number; leaderPrice?: number | null } = {}): void => {
    setState(s, 'rejected', reasons, { symbol: m.symbol, price: m.priceUsd, ...extra });
    result.rejected += 1;
    if (f.NOTIFY_REJECTED) ctx.out.push(msgSignalRejected(s.wallet, m.symbol, s.token, reasons, s.tx_hash));
  };

  for (const s of live) {
    const m = markets.get(s.token);
    if (!m) {
      result.pending += 1; // the pool is not indexed yet
      continue;
    }
    const bnbPart = s.spent_bnb > 0 ? s.spent_bnb * (bnbUsd ?? Number.NaN) : 0;
    const spentUsd = s.spent_stable_usd + bnbPart;
    if (!Number.isFinite(spentUsd)) {
      result.pending += 1;
      note(ctx, 'BNB price is unknown, signal waits');
      continue;
    }
    result.evaluated += 1;
    const dec = decimals.get(s.token) ?? null;
    const ignored: string[] = []; // what /safety off lets through

    if (spentUsd < f.MIN_LEADER_BUY_USD) {
      const why = `leader spent only ${usd(spentUsd)} (minimum ${usd(f.MIN_LEADER_BUY_USD)})`;
      if (safety) {
        setState(s, 'skipped', [why], { symbol: m.symbol, spentUsd, price: m.priceUsd });
        result.skipped += 1;
        continue;
      }
      ignored.push(why);
    }
    const marketReasons = checkMarket(m, f, ctx.now, 'signal');
    if (marketReasons.length > 0 && (safety || !(m.priceUsd > 0))) {
      reject(s, m, marketReasons, { spentUsd });
      continue;
    }
    ignored.push(...marketReasons);

    let outcome = memo.get(s.token);
    if (!outcome) {
      if (ctx.budget.remaining < 3 && !cachedSecurity(known.get(s.token), f.TOKEN_RECHECK_MIN, ctx.now)) {
        result.pending += 1;
        continue;
      }
      try {
        outcome = await securityFor(ctx, m, known.get(s.token));
      } catch (error) {
        result.pending += 1;
        if ((error as Error).name === 'BudgetExceeded') break;
        note(ctx, `security check failed for ${m.symbol}: ${errMsg(error)}`);
        continue;
      }
      memo.set(s.token, outcome);
      const cache = cacheSecurityStmt(ctx, m, outcome, dec);
      if (cache) statements.push(cache);
    }
    // with safety off the answer is still asked for: the token taxes set the slippage, and the person is told what was found
    if (outcome.status === 'unavailable') {
      note(ctx, `security check unavailable for ${m.symbol}: ${outcome.verdict.reasons.join('; ')}`);
      if (safety) {
        result.pending += 1;
        continue;
      }
    }
    if (outcome.status === 'rejected' && safety) {
      reject(s, m, outcome.verdict.reasons, { spentUsd });
      continue;
    }
    if (outcome.status !== 'ok') ignored.push(...outcome.verdict.reasons);

    const entry = leaderPrice(s, spentUsd, dec);
    let chase = entry ? (m.priceUsd / entry - 1) * 100 : null;
    if (chase !== null && (chase < -95 || chase > 5000)) chase = null; // implausible: the token units are probably unusual
    if (chase !== null && f.MAX_CHASE_PCT > 0 && chase > f.MAX_CHASE_PCT) {
      const why = `price is already ${pct(chase)} above the leader's entry (limit ${f.MAX_CHASE_PCT}%)`;
      if (safety) {
        reject(s, m, [why], { spentUsd, leaderPrice: entry });
        continue;
      }
      ignored.push(why);
    }
    passed.push({ s, m, security: outcome.verdict, spentUsd, leaderPriceUsd: entry, chasePct: chase, unsafe: safety ? null : ignored });
  }
  if (passed.length === 0) return;

  const wallets = [...new Set(passed.map((p) => p.s.wallet))];
  const infos = new Map<string, WalletRowFull>();
  for (const w of await all<WalletRowFull>(ctx.db, `SELECT * FROM wallets WHERE address IN (${placeholders(wallets.length)})`, ...wallets)) infos.set(w.address, w);

  const active = await loadActive(ctx);
  for (const x of passed) {
    const req: OpenRequest = { signal: x.s, market: x.m, security: x.security, bnbUsd, decimals: decimals.get(x.s.token) ?? null };
    let outcome: OpenOutcome;
    try {
      outcome = await openFromSignal(ctx, active, req, statements);
    } catch (error) {
      note(ctx, `opening a position failed: ${errMsg(error)}`);
      outcome = { mode: null, action: `⚠️ باز کردن موقعیت انجام نشد: ${errMsg(error).slice(0, 100)}` };
    }
    setState(x.s, 'passed', [], { symbol: x.m.symbol, spentUsd: x.spentUsd, leaderPrice: x.leaderPriceUsd, price: x.m.priceUsd });
    result.passed += 1;
    ctx.out.push(
      msgSignalPassed({
        wallet: x.s.wallet,
        walletInfo: infos.get(x.s.wallet) ?? null,
        market: x.m,
        security: x.security,
        spentUsd: x.spentUsd,
        spentBnb: x.s.spent_bnb,
        leaderPriceUsd: x.leaderPriceUsd,
        chasePct: x.chasePct,
        unsafe: x.unsafe,
        now: ctx.now,
        action: outcome.action,
        txHash: x.s.tx_hash,
      }),
    );
  }
}
