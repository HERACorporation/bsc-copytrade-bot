import { timing } from './util.ts';

/** Why a host is left alone: it answered 429 (rate limit), a gateway error such as 502 (outage), or 402 (free quota used up). */
export type PauseKind = 'rate_limit' | 'outage' | 'quota';

// Workers free plan: 50 external requests per invocation (paid: 10,000). Everything goes through a Budget.
export class Budget {
  used = 0;
  readonly limit: number;
  /**
   * Hosts that answered "429 too many requests", with the time (ms) until which they are left alone.
   * runJob loads them from the kv table and stores new ones there, so the pause survives between runs.
   */
  readonly cooldowns = new Map<string, number>();
  /** Length (ms) of the last pause of a host: the next pause is twice as long while the host keeps answering 429. */
  readonly pauseLengths = new Map<string, number>();
  /** The reason of each active pause (a host without an entry was paused for a rate limit). */
  readonly pauseKinds = new Map<string, PauseKind>();
  onCooldown: ((host: string, until: number, ms: number, kind: PauseKind) => void) | null = null;
  onRecovered: ((host: string) => void) | null = null;
  /** false = ignore the pauses (the /selftest command really probes every service) */
  respectCooldowns = true;
  clock: () => number = Date.now;

  constructor(limit: number) {
    this.limit = limit;
  }
  get remaining(): number {
    return this.limit - this.used;
  }
  take(): void {
    if (this.used >= this.limit) throw new BudgetExceeded('request');
    this.used += 1;
  }
  /** Time until which the host is paused, or 0 when it may be called. */
  coolingUntil(host: string): number {
    const until = this.cooldowns.get(host) ?? 0;
    return until > this.clock() ? until : 0;
  }
  cool(host: string, until: number, ms = 0, kind: PauseKind = 'rate_limit'): void {
    this.cooldowns.set(host, until);
    if (kind === 'rate_limit') this.pauseKinds.delete(host);
    else this.pauseKinds.set(host, kind);
    if (ms > 0) this.pauseLengths.set(host, ms);
    this.onCooldown?.(host, until, ms, kind);
  }
  kindOf(host: string): PauseKind {
    return this.pauseKinds.get(host) ?? 'rate_limit';
  }
  /** The host answered normally again: forget its pause and its streak. */
  recovered(host: string): void {
    if (!this.cooldowns.has(host) && !this.pauseLengths.has(host)) return;
    this.cooldowns.delete(host);
    this.pauseLengths.delete(host);
    this.pauseKinds.delete(host);
    this.onRecovered?.(host);
  }
}

export class BudgetExceeded extends Error {
  constructor(what = 'request') {
    super(`${what} budget for this run is used up`);
    this.name = 'BudgetExceeded';
  }
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, host: string) {
    // Only the host is reported: paths can contain API keys (Telegram, NodeReal).
    super(`HTTP ${status} from ${host}`);
    this.name = 'HttpError';
    this.status = status;
  }
}

/**
 * The host is not answering usefully, so it is left alone for a while: a rate limit (HTTP 429), an outage (502, 503, 504,
 * Cloudflare 52x or a request that never came back) or a used-up free quota (HTTP 402). Also thrown, without sending anything,
 * while such a pause is still running. The name stays "RateLimited" because every caller treats the three the same way:
 * stop asking this host now and carry on with the other sources.
 */
export class RateLimited extends HttpError {
  readonly host: string;
  readonly until: number;
  /** true = the request was not even sent because the host is still paused */
  readonly skipped: boolean;
  readonly kind: PauseKind;
  constructor(host: string, until: number, skipped: boolean, now: number, kind: PauseKind = 'rate_limit', status = 429) {
    super(status, host);
    this.name = 'RateLimited';
    this.host = host;
    this.until = until;
    this.skipped = skipped;
    this.kind = kind;
    const minutes = Math.max(1, Math.round((until - now) / 60_000));
    const rest = minutes >= 120 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
    const left = minutes >= 120 ? `${Math.round(minutes / 60)} more h` : `${minutes} more min`;
    if (kind === 'quota') this.message = skipped ? `${host} free quota is used up, resting ${left}` : `HTTP ${status} from ${host} (free quota used up, resting ${rest})`;
    else if (kind === 'outage') this.message = skipped ? `${host} is down, resting ${left}` : `${status === 0 ? `no answer from ${host}` : `HTTP ${status} from ${host}`} (server down, resting ${rest})`;
    else this.message = skipped ? `${host} is rate limited, resting ${minutes} more min` : `HTTP 429 from ${host} (rate limited, resting ${minutes} min)`;
  }
}

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
  /** true = after a 429 the host is paused for a while and later calls fail at once (market, security and wallet APIs) */
  cooldown?: boolean;
  /** 'text' returns the raw body (used for answers that may be a server-sent-events stream) */
  as?: 'json' | 'text';
  /** called with every successful response before its body is read (the self test reads headers from it) */
  observe?: (response: Response) => void;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown host';
  }
}

// Workers send no User-Agent of their own and several free APIs treat that as a bot.
export const USER_AGENT = 'Mozilla/5.0 (compatible; bsc-copytrade-bot/1.0)';
const DEFAULT_COOLDOWN_MS = 120_000;
const MIN_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 30 * 60_000;
/** A new 429 within this time after a pause ended counts as the same streak, so the pause doubles. */
export const COOLDOWN_STREAK_MS = 15 * 60_000;
const MAX_INLINE_WAIT_MS = 2_500;
/** A host that answers with a gateway error (or not at all) is left alone this long, doubling while it stays down. */
const OUTAGE_MIN_MS = 2 * 60_000;
const OUTAGE_MAX_MS = 20 * 60_000;
/** HTTP 402 = the free allowance is used up: asking again is pointless for hours. */
const QUOTA_COOLDOWN_MS = 6 * 3_600_000;

/** Gateway-style failures that say "the host or its edge is down", not "this request was wrong". */
export function isOutageStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 524);
}

/** Retry-After as milliseconds (the header holds seconds or a date). */
export function parseRetryAfter(value: string | null | undefined, now: number): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export async function fetchJson<T = any>(budget: Budget, url: string, options: FetchOptions = {}): Promise<T> {
  const { method = 'GET', headers = {}, body, timeoutMs = 10_000, retries = 1, cooldown = false, as = 'json', observe } = options;
  const host = hostOf(url);
  if (cooldown && budget.respectCooldowns) {
    const until = budget.coolingUntil(host);
    if (until > 0) throw new RateLimited(host, until, true, budget.clock(), budget.kindOf(host), budget.kindOf(host) === 'quota' ? 402 : budget.kindOf(host) === 'outage' ? 503 : 429);
  }
  let lastError: unknown;
  let limited = false;
  let unreachable = false; // the last attempt got no HTTP answer at all (timeout, connection reset)
  let retryAfterMs: number | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    budget.take();
    let answered = false;
    try {
      const response = await fetch(url, {
        method,
        headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...headers },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      answered = true;
      unreachable = false;
      if (response.ok) {
        if (cooldown) budget.recovered(host);
        observe?.(response);
        return (as === 'text' ? await response.text() : await response.json()) as T;
      }
      lastError = new HttpError(response.status, host);
      if (response.status === 429) {
        limited = true;
        retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), budget.clock());
        // A shared-IP limit lasts about a minute: retrying right away only burns requests. Wait only for a short, announced pause.
        if (retryAfterMs === null || retryAfterMs > MAX_INLINE_WAIT_MS) break;
      } else {
        limited = false;
        if (response.status < 500) break;
      }
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      limited = false;
      unreachable = !answered; // an answer whose body cannot be read is a problem of that answer, not of the host
      lastError = new Error(`request to ${host} failed`);
    }
    if (attempt < retries && budget.remaining > 0) {
      await timing.sleep(limited && retryAfterMs !== null ? Math.min(retryAfterMs, MAX_INLINE_WAIT_MS) : 800 * (attempt + 1));
    }
  }
  if (limited) {
    const now = budget.clock();
    let ms = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, retryAfterMs ?? DEFAULT_COOLDOWN_MS));
    const last = budget.pauseLengths.get(host);
    const lastEnd = budget.cooldowns.get(host);
    if (retryAfterMs === null && last !== undefined && lastEnd !== undefined && now - lastEnd < COOLDOWN_STREAK_MS) ms = Math.min(MAX_COOLDOWN_MS, last * 2);
    const until = now + ms;
    if (cooldown) budget.cool(host, until, ms);
    throw new RateLimited(host, until, false, now);
  }
  if (cooldown) {
    // Not a rate limit, but the host is no use for a while either: pause it instead of paying 2 requests per run to find out again.
    const status = lastError instanceof HttpError ? lastError.status : unreachable ? 0 : -1; // 0 = nothing came back (timeout, connection reset)
    const now = budget.clock();
    if (status === 402) {
      const until = now + QUOTA_COOLDOWN_MS;
      budget.cool(host, until, QUOTA_COOLDOWN_MS, 'quota');
      throw new RateLimited(host, until, false, now, 'quota', 402);
    }
    if (status === 0 || isOutageStatus(status)) {
      let ms = OUTAGE_MIN_MS;
      const last = budget.pauseLengths.get(host);
      const lastEnd = budget.cooldowns.get(host);
      if (last !== undefined && lastEnd !== undefined && now - lastEnd < COOLDOWN_STREAK_MS) ms = Math.min(OUTAGE_MAX_MS, Math.max(OUTAGE_MIN_MS, last * 2));
      const until = now + ms;
      budget.cool(host, until, ms, 'outage');
      throw new RateLimited(host, until, false, now, 'outage', status);
    }
  }
  throw lastError;
}
