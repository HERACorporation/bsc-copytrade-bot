import { Budget, fetchJson } from '../http.ts';
import { isAddress, lc } from '../util.ts';

// GoPlus "token security" for MANY tokens in one request: contract_addresses takes a comma-separated list (the vendor's SDKs
// join the addresses with ","; third-party notes say about 100 are accepted). The answer is { code: 1, result: { <address>: {...} } }
// with the addresses in lower case, the same shape the single-token call has. This batch is used only by the wallet token
// hygiene check; the buy decision for one token keeps using sources/security.ts (GoPlus + honeypot.is).
// Not verified against the live API from the build environment (the network was closed): /selftest probes it.
const HOST = 'api.gopluslabs.io';

/** Tokens per request. Well below the documented limit, so that the URL stays short and one odd address cannot spoil much. */
export const GOPLUS_BATCH = 40;

export type RawToken = Record<string, unknown>;

const isObj = (v: unknown): v is RawToken => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Asks GoPlus about up to GOPLUS_BATCH tokens at once. Returns one entry per token asked: the raw GoPlus entry, or null when
 * GoPlus has no data for that token (yet). Throws when GoPlus cannot answer at all (resting after a rate limit, a failure,
 * an error code, an answer without a result): the caller then leaves every token for a later run.
 */
export async function tokenSecurityBatch(budget: Budget, tokens: string[]): Promise<Map<string, RawToken | null>> {
  const list = [...new Set(tokens.map(lc).filter(isAddress))].slice(0, GOPLUS_BATCH);
  const out = new Map<string, RawToken | null>();
  if (list.length === 0) return out;
  const json = await fetchJson<any>(budget, `https://${HOST}/api/v1/token_security/56?contract_addresses=${list.join(',')}`, { cooldown: true });
  const code = json?.code;
  if (typeof code === 'number' && code !== 1) {
    // GoPlus reports its rate limit (code 4029) inside a normal HTTP 200 answer
    if (code === 4029) budget.cool(HOST, budget.clock() + 120_000);
    throw new Error(`GoPlus token check: code ${code}${typeof json?.message === 'string' ? ` (${json.message.slice(0, 40)})` : ''}`);
  }
  const result: unknown = json?.result;
  if (!isObj(result)) throw new Error('GoPlus token check: the answer has no result');
  // keys are compared in lower case, whatever case GoPlus used
  const byLower = new Map<string, unknown>(Object.entries(result).map(([key, value]) => [lc(key), value]));
  for (const token of list) {
    const raw = byLower.get(token);
    out.set(token, isObj(raw) && Object.keys(raw).length > 0 ? raw : null);
  }
  return out;
}
