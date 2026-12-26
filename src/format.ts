// Text helpers shared by filters (reasons) and Telegram messages.

export function usd(n: number): string {
  if (!Number.isFinite(n)) return '$?';
  const a = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${sign}$${(a / 1e3).toFixed(1)}k`;
  if (a >= 100) return `${sign}$${a.toFixed(0)}`;
  if (a >= 1) return `${sign}$${a.toFixed(2)}`;
  return `${sign}$${price(a)}`;
}

/** Price with enough significant digits for tiny meme-coin prices. */
export function price(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  if (n >= 1) return n.toFixed(4);
  const digits = Math.min(12, Math.max(4, 3 - Math.floor(Math.log10(n))));
  return n.toFixed(digits);
}

export function pct(n: number, digits = 0): string {
  if (!Number.isFinite(n)) return '?%';
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

export function short(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** A wallet written short; a tap on it copies the full address. (A rich-message button: see telegram/api.ts.) */
export function copyWallet(address: string): string {
  return `<tg-button type="copy_text" text="${address}">${short(address)}</tg-button>`;
}

/** The same, followed by a link to the wallet on BscScan. */
export function walletLink(address: string): string {
  return `${copyWallet(address)} <a href="${links.wallet(address)}">↗</a>`;
}

export function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function dur(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 2880) return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
  return `${Math.round(m / 1440)}d`;
}

export function localTime(ts: number, offsetMin: number): string {
  const d = new Date(ts + offsetMin * 60_000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

export function localHour(ts: number, offsetMin: number): number {
  return new Date(ts + offsetMin * 60_000).getUTCHours();
}

export function localDay(ts: number, offsetMin: number): string {
  return new Date(ts + offsetMin * 60_000).toISOString().slice(0, 10);
}

export const links = {
  token: (a: string): string => `https://bscscan.com/token/${a}`,
  wallet: (a: string): string => `https://bscscan.com/address/${a}`,
  tx: (h: string): string => `https://bscscan.com/tx/${h}`,
  pair: (a: string): string => `https://dexscreener.com/bsc/${a}`,
  dextools: (a: string): string => `https://www.dextools.io/app/en/bnb/pair-explorer/${a}`,
  gmgn: (a: string): string => `https://gmgn.ai/bsc/token/${a}`,
};
