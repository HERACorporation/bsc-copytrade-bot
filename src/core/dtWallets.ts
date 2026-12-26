import type { Filters } from '../config.ts';
import { all, stmt } from '../db.ts';
import { BudgetExceeded, RateLimited } from '../http.ts';
import { copyTraders, traderReport, type DexPeriod, type DexStyle, type DexTrader } from '../sources/dextrading.ts';
import { screenAddress } from '../sources/goplusAddress.ts';
import type { D1Stmt } from '../types.ts';
import { DAY_MS, errMsg } from '../util.ts';
import { note, type Ctx, backedRpc } from './ctx.ts';
import { closedCoins, hasMetrics, judgeCard } from './dexScore.ts';
import { msgDexWalletAdded, msgWalletDropped, type HygieneNote } from './messages.ts';
import { HYG_BAD_TTL_MS, hygieneStmt, ledgerVerdict, pendingStmt } from './walletHygiene.ts';
import { judgeWalletFacts, readWalletFacts, type WalletFacts } from './walletOnchain.ts';
import type { WalletVerdict } from './walletScore.ts';

/**
 * Bump this when the rules for DexTrading wallets get stricter: every wallet that is watched at that moment is then judged again
 * soon (one failing check removes it instead of two), so wallets chosen under the old rules do not stay on the list for days.
 */
export const DT_RULES_VERSION = '3';

/** A wallet that GoPlus found clean is asked about again after a week (kv key scr:<address> holds the time of the last clean answer). */
export const SCREEN_TTL_MS = 7 * DAY_MS;
const SCREENS_AT_ADMISSION = 6; // GoPlus questions per run for wallets that are about to be watched
const SCREENS_PER_CYCLE = 3; // GoPlus questions per cycle for wallets that are watched already
const SCREEN_BACKOFF_MS = 15 * 60_000; // after a failed question GoPlus is left alone for this long (kv scr:down), so a refusing endpoint costs one call per quarter hour
export const screenKey = (address: string): string => `scr:${address}`;

type ScreenState = 'off' | 'clean' | 'unscreened' | { bad: string[] };

/** The styles whose ranking is read: day traders always, swing traders by default; scalpers and holders only when allowed. */
export function rankingStyles(f: Filters): DexStyle[] {
  const styles: DexStyle[] = ['dayTrader'];
  if (f.DT_ALLOW_SWING > 0) styles.push('swing');
  if (f.DT_ALLOW_SCALPER > 0) styles.push('scalper');
  if (f.DT_ALLOW_HOLDER > 0) styles.push('holder');
  return styles;
}

export interface DexSyncResult {
  ranked: number; // traders read from the DexTrading ranking this cycle
  added: number;
  rejected: number;
  dropped: number;
  rechecked: number; // report-card re-checks of watched wallets
  pending: number; // good cards that wait because the RPC could not tell what the address is
}

interface Row {
  address: string;
  status: string;
  source: string;
  score: number;
  attempts: number;
  analyzed_at: number | null;
  hyg_state: string | null;
  hyg_at: number | null;
}

/** Saves a card's numbers. A wallet that is paused, removed or added by hand is never overwritten (see the WHERE clause). */
function upsertStmt(ctx: Ctx, card: DexTrader, status: string, score: number, reasons: string[]): D1Stmt {
  return stmt(
    ctx.db,
    `INSERT INTO wallets (address, status, source, score, win_rate, realized_pnl_usd, roi, closed_tokens, big_wins, median_hold_min,
                          reasons, priority, added_at, analyzed_at, next_check_at)
     VALUES (?, ?, 'dextrading', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(address) DO UPDATE SET
       status = excluded.status, source = 'dextrading', score = excluded.score, win_rate = excluded.win_rate,
       realized_pnl_usd = excluded.realized_pnl_usd, roi = excluded.roi, closed_tokens = excluded.closed_tokens,
       big_wins = excluded.big_wins, median_hold_min = excluded.median_hold_min, reasons = excluded.reasons,
       priority = excluded.priority, analyzed_at = excluded.analyzed_at, attempts = 0, next_check_at = 0
     WHERE wallets.status IN ('rejected', 'queued') OR (wallets.status = 'watching' AND wallets.source = 'dextrading')`,
    card.wallet,
    status,
    score,
    card.winRatePct === null ? null : card.winRatePct / 100,
    card.profitTakenUsd,
    card.roiPct === null ? null : card.roiPct / 100,
    closedCoins(card),
    card.returned2x,
    card.medianHoldMin,
    JSON.stringify(reasons),
    score,
    ctx.now,
    ctx.now,
  );
}

/**
 * Stage 2 through DexTrading. Reads the ranked BNB Chain traders (once per DT_RANK_EVERY_MIN), judges every report card
 * with its own fields, and puts the good ones on the watchlist. Watched wallets that are no longer ranked get a
 * report-card re-check now and then. A wallet is dropped only after two failing checks in a row, and never because the
 * card could not be read.
 */
export async function syncDexWallets(ctx: Ctx): Promise<DexSyncResult> {
  const f = ctx.cfg.filters;
  const result: DexSyncResult = { ranked: 0, added: 0, rejected: 0, dropped: 0, rechecked: 0, pending: 0 };
  if (f.DT_ENABLED <= 0) return result;

  // A wallet that was dropped for the tokens it buys stays in this list for a week: it is not judged again (and not added again) meanwhile.
  const rows = await all<Row>(
    ctx.db,
    `SELECT address, status, source, score, attempts, analyzed_at, hyg_state, hyg_at FROM wallets
     WHERE status IN ('watching', 'paused', 'removed', 'queued') OR analyzed_at > ? OR (hyg_state = 'bad' AND hyg_at > ?)`,
    ctx.now - DAY_MS,
    ctx.now - HYG_BAD_TTL_MS,
  );
  const byAddress = new Map(rows.map((r) => [r.address, r]));
  const watched = rows.filter((r) => r.status === 'watching').map((r) => ({ address: r.address, score: r.score, source: r.source }));
  const statements: D1Stmt[] = [];
  const seen = new Set<string>();

  if (ctx.kv.get('dt:rules') !== DT_RULES_VERSION) {
    // new, stricter rules: the watched DexTrading wallets are judged again soon and one failing check is enough to remove them
    for (const row of rows) {
      if (row.status === 'watching' && row.source === 'dextrading') {
        row.attempts = Math.max(row.attempts, 1);
        row.analyzed_at = 0;
      }
    }
    statements.push(stmt(ctx.db, `UPDATE wallets SET attempts = MAX(attempts, 1), analyzed_at = 0 WHERE status = 'watching' AND source = 'dextrading'`));
    ctx.kv.set('dt:rules', DT_RULES_VERSION);
  }

  // What the address itself looks like on the chain (contract? brand new? bot scale?): one batched RPC request for all wallets.
  // When the check is on but the RPC cannot answer, a wallet is "unknown": it waits, it is neither added nor rejected.
  const vetting = f.DT_ONCHAIN_CHECK > 0 && ctx.rpc !== null;
  let facts = new Map<string, WalletFacts | null>();
  const vet = (address: string): { state: 'ok' } | { state: 'unknown' } | { state: 'bad'; reasons: string[] } => {
    if (!vetting) return { state: 'ok' }; // the check is off or there is no RPC: the card decides alone
    const fact = facts.get(address);
    if (!fact) return { state: 'unknown' };
    const reasons = judgeWalletFacts(fact, f);
    return reasons.length > 0 ? { state: 'bad', reasons } : { state: 'ok' };
  };

  /** A card of a wallet that is already watched (from DexTrading): refresh it, or count a strike against it. */
  const reviewWatched = (row: Row, card: DexTrader, verdict: WalletVerdict): void => {
    if (verdict.ok) {
      statements.push(upsertStmt(ctx, card, 'watching', verdict.score, []));
      const w = watched.find((x) => x.address === row.address);
      if (w) w.score = verdict.score;
    } else if (row.attempts + 1 >= 2) {
      statements.push(upsertStmt(ctx, card, 'rejected', verdict.score, verdict.reasons));
      const at = watched.findIndex((x) => x.address === row.address);
      if (at >= 0) watched.splice(at, 1);
      ctx.out.push(msgWalletDropped(row.address, row.score, verdict.reasons));
      result.dropped += 1;
    } else {
      statements.push(stmt(ctx.db, 'UPDATE wallets SET attempts = attempts + 1, analyzed_at = ? WHERE address = ?', ctx.now, row.address));
    }
  };

  // GoPlus address screen. Best effort: when GoPlus cannot answer, the wallet is not rejected for that, it stays "not screened"
  // and is asked again in a later cycle (a rate-limited host would otherwise keep every good wallet out for hours).
  let screensLeft = SCREENS_AT_ADMISSION;
  // after one failure the other wallets of this run, and the next cycles for a quarter of an hour, do not ask again
  let screenDown = ctx.kv.num('scr:down', 0) > ctx.now;
  const screenFor = async (address: string): Promise<ScreenState> => {
    if (f.DT_ADDRESS_SCREEN <= 0) return 'off';
    if (screenDown || screensLeft <= 0 || ctx.budget.remaining < 3) return 'unscreened';
    screensLeft -= 1;
    try {
      const flags = await screenAddress(ctx.budget, address);
      if (flags.length > 0) return { bad: flags };
      ctx.kv.set(screenKey(address), String(ctx.now));
      return 'clean';
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      screenDown = true;
      ctx.kv.set('scr:down', String(ctx.now + SCREEN_BACKOFF_MS));
      note(ctx, `${errMsg(error)}: new wallets are added without the scam screen and screened later`);
      return 'unscreened';
    }
  };

  const rankDue = ctx.now - ctx.kv.num('dt:rank:at', 0) >= f.DT_RANK_EVERY_MIN * 60_000;
  if (rankDue && ctx.budget.remaining >= 2) {
    // one call per style: the server then ranks only that style, so the list is not filled with scalpers that get rejected afterwards
    const cards: DexTrader[] = [];
    const known = new Set<string>();
    let answered = 0;
    // The server gives at most 10 traders per list, so the 7-day and the 30-day ranking are both read: the candidates double
    // without any rule becoming softer (every card is judged by the same rules whichever list it came from).
    const periods: DexPeriod[] = f.DT_BOTH_PERIODS > 0 ? ['30d', '7d'] : [f.DT_PERIOD_DAYS <= 7 ? '7d' : '30d'];
    let resting = false;
    for (const period of periods) {
      for (const style of rankingStyles(f)) {
        if (resting || ctx.budget.remaining < 2) break;
        try {
          const part = await copyTraders(ctx.budget, period, f.DT_TRADERS_LIMIT, ctx.now, style);
          answered += 1;
          for (const card of part) {
            if (known.has(card.wallet)) continue;
            known.add(card.wallet);
            cards.push(card);
          }
        } catch (error) {
          if (error instanceof BudgetExceeded) throw error;
          note(ctx, `DexTrading ranking (${style}, ${period}): ${errMsg(error)}`);
          if (error instanceof RateLimited) resting = true; // the host is resting: the other calls would fail the same way
        }
      }
    }
    if (answered > 0) ctx.kv.set('dt:rank:at', String(ctx.now));
    result.ranked = cards.length;
    if (cards.length > 0 && cards.every((c) => !hasMetrics(c))) note(ctx, 'DexTrading: the cards had no readable win rate and profit (did the format change? try /selftest)');

    const judged = cards.map((card) => ({ card, verdict: judgeCard(card, f, ctx.now) })).sort((a, b) => b.verdict.score - a.verdict.score);

    if (vetting && ctx.rpc && ctx.budget.remaining >= 2) {
      const toVet = new Set<string>();
      for (const { card, verdict } of judged) {
        const row = byAddress.get(card.wallet);
        if (verdict.ok && (!row || row.status === 'queued' || row.status === 'rejected')) toVet.add(card.wallet);
      }
      for (const row of rows) if (row.status === 'watching' && row.source === 'dextrading') toVet.add(row.address);
      if (toVet.size > 0) {
        try {
          facts = await readWalletFacts(backedRpc(ctx.env, ctx.budget)!, [...toVet]);
        } catch (error) {
          if (error instanceof BudgetExceeded) throw error;
          note(ctx, `wallet check (RPC): ${errMsg(error)}`);
        }
      }
    }

    for (const { card, verdict } of judged) {
      seen.add(card.wallet);
      const row = byAddress.get(card.wallet);
      if (row && row.status !== 'queued' && !(row.status === 'watching' && row.source === 'dextrading')) continue; // paused, removed, manual, Mobula, or judged lately
      if (row?.status === 'watching') {
        reviewWatched(row, card, verdict);
        continue;
      }
      if (!verdict.ok) {
        statements.push(upsertStmt(ctx, card, 'rejected', verdict.score, verdict.reasons));
        result.rejected += 1;
        continue;
      }
      const onChain = vet(card.wallet);
      if (onChain.state === 'unknown') {
        result.pending += 1; // not rejected, not added: asked again with the next ranking
        continue;
      }
      if (onChain.state === 'bad') {
        statements.push(upsertStmt(ctx, card, 'rejected', verdict.score, onChain.reasons));
        result.rejected += 1;
        continue;
      }
      // The tokens this wallet bought while it was followed earlier are still on record: a wallet that was dropped for them is not
      // taken back (it would be dropped again at once), and one whose record is good needs no quarantine.
      const past = f.WALLET_TOKEN_CHECK > 0 ? await ledgerVerdict(ctx, card.wallet) : null;
      if (past?.verdict.state === 'bad') {
        statements.push(upsertStmt(ctx, card, 'rejected', verdict.score, past.verdict.reasons), hygieneStmt(ctx, card.wallet, 'bad', past.stats));
        result.rejected += 1;
        continue;
      }
      const full = f.MAX_WATCHED_WALLETS > 0 && watched.length >= f.MAX_WATCHED_WALLETS;
      let replaced: { address: string; score: number; source: string } | undefined;
      if (full) {
        const weakest = watched.filter((w) => w.source === 'discovery' || w.source === 'dextrading').sort((a, b) => a.score - b.score)[0];
        if (!weakest || verdict.score < weakest.score + 5) {
          statements.push(upsertStmt(ctx, card, 'rejected', verdict.score, [`watchlist is full (score ${verdict.score})`]));
          result.rejected += 1;
          continue;
        }
        replaced = weakest;
      }
      // the last gate, asked only for a wallet that is about to be watched: does GoPlus have a scam record for the address?
      const screen = await screenFor(card.wallet);
      if (typeof screen === 'object') {
        statements.push(upsertStmt(ctx, card, 'rejected', verdict.score, screen.bad.map((x) => `GoPlus: address ${x}`)));
        result.rejected += 1;
        continue;
      }
      // Its tokens are usually not known yet: the wallet waits in quarantine (watched, noted, not copied) until enough of them are judged.
      const proven = past?.verdict.state === 'ok';
      const hygiene: HygieneNote | null =
        past === null
          ? null
          : proven
            ? { state: 'ok', stats: past.stats }
            : { state: 'pending', checked: past.verdict.checked, minChecked: f.WALLET_TOKEN_MIN_CHECKED, requireProof: f.WALLET_TOKEN_REQUIRE_PROOF > 0 };
      const hygieneWrite = (): D1Stmt[] => (past === null ? [] : [proven ? hygieneStmt(ctx, card.wallet, 'ok', past.stats) : pendingStmt(ctx, card.wallet)]);
      if (!replaced) {
        statements.push(upsertStmt(ctx, card, 'watching', verdict.score, []), ...hygieneWrite());
        watched.push({ address: card.wallet, score: verdict.score, source: 'dextrading' });
        ctx.out.push(msgDexWalletAdded(card, verdict.score, facts.get(card.wallet) ?? null, screen, hygiene));
        result.added += 1;
        continue;
      }
      const why = [`replaced by a better wallet (${verdict.score} vs ${replaced.score})`];
      statements.push(
        stmt(ctx.db, `UPDATE wallets SET status = 'rejected', reasons = ?, analyzed_at = ? WHERE address = ?`, JSON.stringify(why), ctx.now, replaced.address),
        upsertStmt(ctx, card, 'watching', verdict.score, []),
      );
      statements.push(...hygieneWrite());
      watched.splice(watched.indexOf(replaced), 1, { address: card.wallet, score: verdict.score, source: 'dextrading' });
      ctx.out.push(msgWalletDropped(replaced.address, replaced.score, why));
      ctx.out.push(msgDexWalletAdded(card, verdict.score, facts.get(card.wallet) ?? null, screen, hygiene));
      result.added += 1;
      result.dropped += 1;
    }
    if (result.pending > 0) note(ctx, `wallet check: the RPC did not answer for ${result.pending} good wallet(s), they wait for the next ranking`);

    // wallets that are already watched but turn out to be contracts, throwaway or bot-scale addresses are removed at once
    // (what the chain says is a fact, not an opinion: no second strike needed)
    if (vetting) {
      for (const row of rows) {
        if (row.status !== 'watching' || row.source !== 'dextrading') continue;
        const at = watched.findIndex((w) => w.address === row.address);
        if (at < 0) continue; // already dropped above
        const onChain = vet(row.address);
        if (onChain.state !== 'bad') continue;
        statements.push(
          stmt(ctx.db, `UPDATE wallets SET status = 'rejected', reasons = ?, analyzed_at = ? WHERE address = ? AND status = 'watching' AND source = 'dextrading'`, JSON.stringify(onChain.reasons), ctx.now, row.address),
        );
        watched.splice(at, 1);
        ctx.out.push(msgWalletDropped(row.address, row.score, onChain.reasons));
        result.dropped += 1;
      }
    }
  }

  // Wallets that are watched already: GoPlus screens each one when it joined without an answer, and again every week.
  // A few per cycle, the longest-waiting first.
  if (f.DT_ADDRESS_SCREEN > 0 && !screenDown) {
    const due = watched
      .filter((w) => w.source === 'dextrading' && ctx.now - ctx.kv.num(screenKey(w.address), 0) >= SCREEN_TTL_MS)
      .sort((a, b) => ctx.kv.num(screenKey(a.address), 0) - ctx.kv.num(screenKey(b.address), 0))
      .slice(0, SCREENS_PER_CYCLE);
    for (const w of due) {
      const screen = await screenFor(w.address);
      if (screen === 'unscreened') break; // GoPlus is not answering (or the budget is used up): the next cycle tries again
      if (typeof screen !== 'object') continue; // clean: the time of the answer is remembered
      const reasons = screen.bad.map((x) => `GoPlus: address ${x}`);
      statements.push(
        stmt(ctx.db, `UPDATE wallets SET status = 'rejected', reasons = ?, analyzed_at = ? WHERE address = ? AND status = 'watching' AND source = 'dextrading'`, JSON.stringify(reasons), ctx.now, w.address),
      );
      watched.splice(watched.indexOf(w), 1);
      ctx.out.push(msgWalletDropped(w.address, w.score, reasons));
      result.dropped += 1;
    }
  }

  // Watched DexTrading wallets that the latest ranking did not show: ask for their report card now and then.
  const stale = rows
    .filter((r) => r.status === 'watching' && r.source === 'dextrading' && !seen.has(r.address) && watched.some((x) => x.address === r.address) && (r.analyzed_at ?? 0) < ctx.now - f.REEVAL_HOURS * 3_600_000)
    .sort((a, b) => (a.analyzed_at ?? 0) - (b.analyzed_at ?? 0))
    .slice(0, Math.max(0, f.DT_RECHECK_PER_CYCLE));
  for (const row of stale) {
    if (ctx.budget.remaining < 3) break;
    let card: DexTrader | null;
    try {
      card = await traderReport(ctx.budget, row.address, ctx.now);
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      note(ctx, `DexTrading card ${row.address.slice(0, 8)}: ${errMsg(error)}`);
      if (error instanceof RateLimited) break;
      continue;
    }
    result.rechecked += 1;
    if (!card || !hasMetrics(card)) {
      // an unreadable card never removes a wallet; look again after the next interval
      statements.push(stmt(ctx.db, 'UPDATE wallets SET analyzed_at = ? WHERE address = ?', ctx.now, row.address));
      note(ctx, `DexTrading card ${row.address.slice(0, 8)}: no readable win rate/profit, kept`);
      continue;
    }
    reviewWatched(row, card, judgeCard(card, f, ctx.now));
  }

  if (statements.length > 0) await ctx.db.batch(statements);
  return result;
}
