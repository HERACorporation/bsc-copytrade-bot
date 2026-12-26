import { Budget, HttpError, fetchJson } from '../http.ts';
import type { Env } from '../types.ts';

const API = 'https://api.telegram.org';

// Telegram allows 4096 characters per message; stay a little under it.
export const MAX_MESSAGE = 3900;

export function telegramConfigured(env: Env): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
}

export function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// A message can show one text and copy another only with a copy button, and a button inside the text needs a "rich message".
const COPY_BUTTON = /<tg-button type="copy_text" text="([^"]*)">[^<]*<\/tg-button>/g;

/** The message without buttons, for sendMessage: the full address in <code>, which a tap copies too. */
export function plainHtml(html: string): string {
  return html.replace(COPY_BUTTON, '<code>$1</code>');
}

/** Rich messages are parsed like a web page: a bare newline is only a space there, so paragraphs and line breaks are written out. */
export function richHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .filter((part) => part.trim() !== '')
    .map((part) => `<p>${part.replace(/^ +/gm, (spaces) => '&nbsp;'.repeat(spaces.length)).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/** A button is counted as the <code> address it falls back to, so its markup does not eat into the limit. */
const size = (html: string): number => plainHtml(html).length;

/** An item too long for one message is cut between lines; a single line that is too long is truncated. */
function fit(item: string, max: number): string[] {
  if (size(item) <= max) return [item];
  const out: string[] = [];
  let current: string | null = null;
  for (const raw of item.split('\n')) {
    const line = size(raw) > max ? `${raw.slice(0, max - 1)}…` : raw;
    if (current === null) current = line;
    else if (size(`${current}\n${line}`) <= max) current += `\n${line}`;
    else {
      out.push(current);
      current = line;
    }
  }
  if (current !== null) out.push(current);
  return out;
}

/** Packs messages into as few Telegram messages as possible; an item is only split when it cannot fit into one. */
export function packMessages(items: string[], max = MAX_MESSAGE, separator = '\n\n'): string[] {
  const out: string[] = [];
  let current = '';
  for (const item of items.flatMap((raw) => fit(raw, max))) {
    if (current === '') current = item;
    else if (size(current + separator + item) <= max) current += separator + item;
    else {
      out.push(current);
      current = item;
    }
  }
  if (current !== '') out.push(current);
  return out;
}

async function post(env: Env, budget: Budget, method: string, payload: Record<string, unknown>, retries = 1): Promise<any> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  return fetchJson<any>(budget, `${API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    retries,
  });
}

/**
 * Sends one HTML message, as a rich message when it has copy buttons. If Telegram rejects that, the same text goes
 * out with full addresses; if it rejects the markup at all, as plain text.
 */
export async function sendMessage(env: Env, budget: Budget, text: string, chatId?: string): Promise<void> {
  const chat = chatId ?? env.TELEGRAM_CHAT_ID;
  if (!chat) throw new Error('TELEGRAM_CHAT_ID is not set');
  const rejected = (error: unknown): boolean => error instanceof HttpError && error.status === 400;
  const html = plainHtml(text);
  if (html !== text) {
    try {
      await post(env, budget, 'sendRichMessage', { chat_id: chat, rich_message: { html: richHtml(text) } });
      return;
    } catch (error) {
      if (!rejected(error)) throw error;
      console.log('sendRichMessage was rejected: sending with full addresses instead');
    }
  }
  try {
    await post(env, budget, 'sendMessage', { chat_id: chat, text: html, parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (error) {
    if (!rejected(error)) throw error;
    await post(env, budget, 'sendMessage', { chat_id: chat, text: stripTags(html), disable_web_page_preview: true }, 0);
  }
}

/** Removes one message from a chat (used for a message that carries a private key). false = it may still be there. */
export async function deleteMessage(env: Env, budget: Budget, chatId: string, messageId: number): Promise<boolean> {
  try {
    const answer = await post(env, budget, 'deleteMessage', { chat_id: chatId, message_id: messageId });
    return answer?.ok === true;
  } catch {
    return false;
  }
}

export async function setWebhook(env: Env, budget: Budget, url: string, secret: string): Promise<void> {
  await post(env, budget, 'setWebhook', {
    url,
    secret_token: secret,
    allowed_updates: ['message'],
    drop_pending_updates: true,
  });
}

export async function setCommands(env: Env, budget: Budget, commands: { command: string; description: string }[]): Promise<void> {
  await post(env, budget, 'setMyCommands', { commands });
}
