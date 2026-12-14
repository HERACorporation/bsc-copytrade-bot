import { signerFactory } from '../chain/signer.ts';
import type { Env } from '../types.ts';
import type { Ctx } from './ctx.ts';

// The private key of the bot's own wallet. It comes from Telegram (/setkey) or from the PRIVATE_KEY secret of the server.
// A key given in Telegram is never stored in plain text: AES-256-GCM, with a cipher key derived from two server
// secrets that are not in the database, so a copy of the database alone is useless.

export const WALLET_KEY = 'wallet:key'; // kv: the encrypted key
export const WALLET_ADDRESS = 'wallet:address'; // kv: its address (not secret)

const utf8 = new TextEncoder();
const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));

async function cipherKey(env: Env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) throw new Error('the Telegram secrets are not set');
  const base = await crypto.subtle.importKey('raw', utf8.encode(`${env.TELEGRAM_BOT_TOKEN}\n${env.TELEGRAM_WEBHOOK_SECRET}`), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: utf8.encode('bsc-copytrade-bot'), info: utf8.encode('wallet-key-v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function sealKey(env: Env, privateKey: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await cipherKey(env), utf8.encode(privateKey));
  return `v1:${toHex(iv)}:${toHex(new Uint8Array(sealed))}`;
}

/** Throws when the server secrets changed since the key was stored. */
export async function unsealKey(env: Env, stored: string): Promise<string> {
  const [version, iv, data] = stored.split(':');
  if (version !== 'v1' || !iv || !data) throw new Error('unknown format of the stored key');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromHex(iv) }, await cipherKey(env), fromHex(data));
  return new TextDecoder().decode(plain);
}

export type KeySource = 'telegram' | 'server';

export function keySource(ctx: Ctx): KeySource | null {
  if (ctx.kv.get(WALLET_KEY)) return 'telegram';
  return ctx.env.PRIVATE_KEY ? 'server' : null;
}

export const hasKey = (ctx: Ctx): boolean => keySource(ctx) !== null;

/** The key of the bot's wallet: the one given in Telegram, else PRIVATE_KEY. */
export async function walletKey(ctx: Ctx): Promise<string | null> {
  const stored = ctx.kv.get(WALLET_KEY);
  // a stored key that cannot be opened never falls back to another wallet: the bought tokens are in this one
  return stored ? unsealKey(ctx.env, stored) : (ctx.env.PRIVATE_KEY ?? null);
}

export async function walletAddress(ctx: Ctx): Promise<string | null> {
  const known = ctx.kv.get(WALLET_KEY) ? ctx.kv.get(WALLET_ADDRESS) : undefined;
  if (known) return known;
  const key = await walletKey(ctx);
  return key ? (await signerFactory.create(key)).address : null;
}
