import { Budget, fetchJson } from '../http.ts';
import { lc, num } from '../util.ts';

// GoPlus "address security": does the address have a record for scams? Free, the same host as the token security check
// (so a pause after a rate limit is shared with it). Answer: { code: 1, message: "OK", result: { <flag>: "0" | "1", ... } }.
// Field meanings: docs.gopluslabs.io/reference/response-details-1 (read 2026-12-13). "1" means the address is known for it.
const HOST = 'api.gopluslabs.io';

const RISK_FLAGS: [string, string][] = [
  ['honeypot_related_address', 'linked to honeypot / scam tokens'],
  ['phishing_activities', 'phishing'],
  ['blackmail_activities', 'blackmail'],
  ['stealing_attack', 'stealing attacks'],
  ['fake_kyc', 'fake KYC'],
  ['malicious_mining_activities', 'malicious mining'],
  ['darkweb_transactions', 'dark web transactions'],
  ['cybercrime', 'cybercrime'],
  ['money_laundering', 'money laundering'],
  ['financial_crime', 'financial crime'],
  ['blacklist_doubt', 'suspected of malicious behaviour'],
  ['sanctioned', 'sanctioned'],
  ['mixer', 'coin mixer'],
  ['gas_abuse', 'gas abuse'],
];

const isFlag = (v: unknown): boolean => v === '1' || v === 1 || v === true;

/**
 * What GoPlus knows against an address. An empty list = nothing bad on record. null = the answer holds no usable fields
 * (not an object, or empty), which says nothing about the address and must never count as "clean".
 */
export function addressFlags(result: unknown): string[] | null {
  if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length === 0) return null;
  const raw = result as Record<string, unknown>;
  const flags = RISK_FLAGS.filter(([key]) => isFlag(raw[key])).map(([, label]) => label);
  const malicious = num(raw.number_of_malicious_contracts_created, 0);
  if (malicious > 0) flags.unshift(`deployed ${malicious} malicious contract${malicious === 1 ? '' : 's'}`);
  return flags;
}

/**
 * Screens one wallet. Returns the reasons it is known for scams (empty = clean). Throws when GoPlus cannot say:
 * resting after a rate limit, a failure, or an answer without data. The caller decides what "unknown" means.
 */
export async function screenAddress(budget: Budget, address: string): Promise<string[]> {
  const json = await fetchJson<any>(budget, `https://${HOST}/api/v1/address_security/${lc(address)}?chain_id=56`, { cooldown: true });
  const code = json?.code;
  if (typeof code === 'number' && code !== 1) {
    // GoPlus reports its rate limit (code 4029) inside a normal HTTP 200 answer
    if (code === 4029) budget.cool(HOST, budget.clock() + 120_000);
    throw new Error(`GoPlus address check: code ${code}${typeof json?.message === 'string' ? ` (${json.message.slice(0, 40)})` : ''}`);
  }
  const flags = addressFlags(json?.result);
  if (flags === null) throw new Error('GoPlus address check: the answer has no data');
  return flags;
}
