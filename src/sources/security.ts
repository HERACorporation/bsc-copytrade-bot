import { BURN_ADDRESSES } from '../chain/constants.ts';
import type { Filters } from '../config.ts';
import { Budget, RateLimited, fetchJson } from '../http.ts';
import type { SecurityVerdict } from '../types.ts';
import { isAddress, lc, num } from '../util.ts';

export interface PartResult {
  available: boolean;
  reasons: string[];
  warnings: string[];
  buyTaxPct: number; // NaN when unknown
  sellTaxPct: number;
  creator: string | null;
}

const flag = (v: unknown): boolean => v === '1' || v === 1 || v === true;
/** GoPlus sends fractions as strings ("0.05" = 5%). */
const percent = (v: unknown): number => {
  const n = num(v, Number.NaN);
  return Number.isFinite(n) ? n * 100 : Number.NaN;
};
const empty = (): PartResult => ({ available: false, reasons: [], warnings: [], buyTaxPct: Number.NaN, sellTaxPct: Number.NaN, creator: null });

const HARD_FLAGS: [string, string][] = [
  ['is_honeypot', 'honeypot'],
  ['cannot_buy', 'cannot buy'],
  ['cannot_sell_all', 'cannot sell all'],
  ['transfer_pausable', 'transfers can be paused'],
  ['is_blacklisted', 'blacklist function'],
  ['is_whitelisted', 'whitelist-only trading'],
  ['is_mintable', 'mintable'],
  ['hidden_owner', 'hidden owner'],
  ['can_take_back_ownership', 'ownership can be taken back'],
  ['owner_change_balance', 'owner can change balances'],
  ['selfdestruct', 'self-destruct'],
  ['is_proxy', 'upgradeable proxy'],
  ['slippage_modifiable', 'tax can be changed'],
  ['personal_slippage_modifiable', 'per-wallet tax can be changed'],
  ['honeypot_with_same_creator', 'creator made honeypots before'],
  ['is_airdrop_scam', 'airdrop scam'],
];

/** GoPlus token_security entry for one token. `exclude` = pools and the token itself (not real holders). */
export function evaluateGoPlus(raw: any, f: Filters, exclude: ReadonlySet<string>): PartResult {
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length === 0) return empty();
  const reasons: string[] = [];
  const warnings: string[] = [];

  for (const [key, label] of HARD_FLAGS) if (flag(raw[key])) reasons.push(`${label} (GoPlus)`);
  if (raw.is_open_source === '0' || raw.is_open_source === 0) reasons.push('contract not verified (GoPlus)');
  if (raw.is_in_dex === '0' || raw.is_in_dex === 0) reasons.push('not traded on a DEX (GoPlus)');
  for (const [key, label] of [['trading_cooldown', 'trading cooldown'], ['is_anti_whale', 'anti-whale limits'], ['external_call', 'external calls']] as const) {
    if (flag(raw[key])) warnings.push(label);
  }

  const buyTaxPct = percent(raw.buy_tax);
  const sellTaxPct = percent(raw.sell_tax);
  if (f.MAX_BUY_TAX_PCT > 0 && buyTaxPct > f.MAX_BUY_TAX_PCT) reasons.push(`buy tax ${buyTaxPct.toFixed(1)}% > ${f.MAX_BUY_TAX_PCT}%`);
  if (f.MAX_SELL_TAX_PCT > 0 && sellTaxPct > f.MAX_SELL_TAX_PCT) reasons.push(`sell tax ${sellTaxPct.toFixed(1)}% > ${f.MAX_SELL_TAX_PCT}%`);
  if (!Number.isFinite(buyTaxPct) || !Number.isFinite(sellTaxPct)) warnings.push('tax unknown (GoPlus)');

  const creator = percent(raw.creator_percent);
  const owner = percent(raw.owner_percent);
  if (f.MAX_CREATOR_PCT > 0 && creator > f.MAX_CREATOR_PCT) reasons.push(`creator holds ${creator.toFixed(1)}%`);
  if (f.MAX_OWNER_PCT > 0 && owner > f.MAX_OWNER_PCT) reasons.push(`owner holds ${owner.toFixed(1)}%`);

  const holderCount = num(raw.holder_count, Number.NaN);
  if (f.MIN_HOLDERS > 0 && Number.isFinite(holderCount) && holderCount < f.MIN_HOLDERS) reasons.push(`only ${holderCount} holders`);

  const holders: any[] = Array.isArray(raw.holders) ? raw.holders : [];
  const top10 = holders
    .filter((h) => {
      const address = lc(String(h?.address ?? ''));
      return !exclude.has(address) && !BURN_ADDRESSES.has(address) && !/lock|burn|dead|null|pancake/i.test(String(h?.tag ?? ''));
    })
    .slice(0, 10)
    .reduce((sum, h) => sum + percent(h?.percent), 0);
  if (f.MAX_TOP10_PCT > 0 && holders.length > 0 && top10 > f.MAX_TOP10_PCT) reasons.push(`top 10 holders own ${top10.toFixed(0)}%`);

  if (f.MIN_LP_LOCKED_PCT > 0) {
    const lp: any[] = Array.isArray(raw.lp_holders) ? raw.lp_holders : [];
    if (lp.length === 0) {
      reasons.push('LP lock unknown (V3 pool or bonding curve?)');
    } else {
      const locked = lp
        .filter((h) => flag(h?.is_locked) || BURN_ADDRESSES.has(lc(String(h?.address ?? ''))))
        .reduce((sum, h) => sum + percent(h?.percent), 0);
      if (locked < f.MIN_LP_LOCKED_PCT) reasons.push(`LP locked/burned ${locked.toFixed(0)}% < ${f.MIN_LP_LOCKED_PCT}%`);
    }
  }

  const creatorAddress = typeof raw.creator_address === 'string' && isAddress(raw.creator_address) ? lc(raw.creator_address) : null;
  return { available: true, reasons, warnings, buyTaxPct, sellTaxPct, creator: creatorAddress };
}

/** honeypot.is v2 IsHoneypot response (a real buy and sell simulation). */
export function evaluateHoneypotIs(raw: any, f: Filters): PartResult {
  if (!raw || typeof raw !== 'object' || (raw.simulationSuccess === undefined && !raw.honeypotResult && !raw.summary)) return empty();
  const reasons: string[] = [];
  const warnings: string[] = [];
  const result = raw.honeypotResult;
  if (result?.isHoneypot === true) {
    reasons.push(`honeypot${result.honeypotReason ? `: ${String(result.honeypotReason).slice(0, 60)}` : ''} (honeypot.is)`);
  } else if (raw.simulationSuccess === false) {
    reasons.push(`buy/sell simulation failed${raw.simulationError ? `: ${String(raw.simulationError).slice(0, 60)}` : ''} (honeypot.is)`);
  }
  const buyTaxPct = num(raw.simulationResult?.buyTax, Number.NaN);
  const sellTaxPct = num(raw.simulationResult?.sellTax, Number.NaN);
  const transferTax = num(raw.simulationResult?.transferTax, 0);
  if (f.MAX_BUY_TAX_PCT > 0 && buyTaxPct > f.MAX_BUY_TAX_PCT) reasons.push(`buy tax ${buyTaxPct.toFixed(1)}% > ${f.MAX_BUY_TAX_PCT}% (honeypot.is)`);
  if (f.MAX_SELL_TAX_PCT > 0 && sellTaxPct > f.MAX_SELL_TAX_PCT) reasons.push(`sell tax ${sellTaxPct.toFixed(1)}% > ${f.MAX_SELL_TAX_PCT}% (honeypot.is)`);
  if (f.MAX_SELL_TAX_PCT > 0 && transferTax > f.MAX_SELL_TAX_PCT) reasons.push(`transfer tax ${transferTax.toFixed(1)}% (honeypot.is)`);
  const risk = String(raw.summary?.risk ?? '').toLowerCase();
  if (risk === 'very_high' || risk === 'honeypot') reasons.push(`risk level ${risk} (honeypot.is)`);
  else if (risk === 'high') warnings.push('risk level high (honeypot.is)');
  return { available: true, reasons, warnings, buyTaxPct, sellTaxPct, creator: null };
}

export interface SecurityResult {
  /** unavailable = a source could not be reached, so nothing should be cached as a verdict */
  status: 'ok' | 'rejected' | 'unavailable';
  verdict: SecurityVerdict;
}

const maxFinite = (values: number[]): number => {
  const finite = values.filter(Number.isFinite);
  return finite.length ? Math.max(...finite) : 0;
};

export function combine(parts: PartResult[], extraReasons: string[], missing: string[], minSources = 2): SecurityResult {
  const reasons = [...new Set([...parts.flatMap((p) => p.reasons), ...extraReasons])];
  const warnings = [...new Set(parts.flatMap((p) => p.warnings))];
  const enough = missing.length === 0 || (minSources <= 1 && parts.length >= 1);
  const status = reasons.length > 0 ? 'rejected' : enough ? 'ok' : 'unavailable';
  if (status === 'ok' && missing.length > 0) warnings.push(`only one security source answered (${missing.join(', ')} missing)`);
  if (status === 'unavailable') reasons.push(`no answer from ${missing.join(' and ')}`);
  return {
    status,
    verdict: {
      ok: status === 'ok',
      reasons,
      warnings,
      buyTaxPct: maxFinite(parts.map((p) => p.buyTaxPct)),
      sellTaxPct: maxFinite(parts.map((p) => p.sellTaxPct)),
      creatorAddress: parts.find((p) => p.creator)?.creator ?? null,
    },
  };
}

/**
 * Two independent checks must both answer: GoPlus (static analysis of the contract) and honeypot.is
 * (a real buy/sell simulation). A definite red flag from either rejects at once; a missing answer
 * means "try again later" and is never stored as a verdict.
 */
export async function checkSecurity(
  budget: Budget,
  address: string,
  f: Filters,
  exclude: ReadonlySet<string>,
  extraAudit?: (address: string) => Promise<string[]>,
): Promise<SecurityResult> {
  const token = lc(address);
  // Both sources are needed (SECURITY_MIN_SOURCES = 2) but one of them is resting after a 429 or an outage: asking the other one
  // would only spend its rate limit on an answer that cannot be used. Nothing is sent, the token is asked again later.
  if (f.SECURITY_MIN_SOURCES >= 2 && budget.respectCooldowns) {
    const resting = ['api.gopluslabs.io', 'api.honeypot.is'].filter((host) => budget.coolingUntil(host) > 0);
    if (resting.length > 0) {
      const names = resting.map((host) => (host.includes('goplus') ? 'GoPlus' : 'honeypot.is'));
      return combine([], [], names.map((n) => `${n} (resting)`), f.SECURITY_MIN_SOURCES);
    }
  }
  const [goplus, honeypot, extra] = await Promise.allSettled([
    fetchJson<any>(budget, `https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=${token}`, { cooldown: true }),
    fetchJson<any>(budget, `https://api.honeypot.is/v2/IsHoneypot?address=${token}&chainID=56`, { cooldown: true }),
    extraAudit ? extraAudit(token) : Promise.resolve([] as string[]),
  ]);
  const parts: PartResult[] = [];
  const missing: string[] = [];

  if (goplus.status === 'fulfilled') {
    const code = goplus.value?.code;
    if (typeof code === 'number' && code !== 1) {
      // GoPlus reports its rate limit (code 4029) inside a normal HTTP 200 answer
      if (code === 4029) {
        const ms = 120_000;
        budget.cool('api.gopluslabs.io', budget.clock() + ms, ms);
      }
      missing.push(`GoPlus (code ${code}${typeof goplus.value?.message === 'string' ? `: ${goplus.value.message.slice(0, 40)}` : ''})`);
    } else {
      const part = evaluateGoPlus(goplus.value?.result?.[token], f, new Set([...exclude, token]));
      if (part.available) parts.push(part);
      else missing.push('GoPlus (no data yet)');
    }
  } else missing.push(goplus.reason instanceof RateLimited ? 'GoPlus (rate limited)' : 'GoPlus');

  if (honeypot.status === 'fulfilled') {
    const part = evaluateHoneypotIs(honeypot.value, f);
    if (part.available) parts.push(part);
    else missing.push('honeypot.is');
  } else missing.push(honeypot.reason instanceof RateLimited ? 'honeypot.is (rate limited)' : 'honeypot.is');

  return combine(parts, extra.status === 'fulfilled' ? extra.value : [], missing, f.SECURITY_MIN_SOURCES);
}
