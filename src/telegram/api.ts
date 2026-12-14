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

/** Packs messages into as few Telegram messages as possible without ever splitting one in the middle. */
export function packMessages(items: string[], max = MAX_MESSAGE, separator = '\n\n'): string[] {
  const out: string[] = [];
  let current = '';
  for (const raw of items) {
    const item = raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
    if (current === '') current = item;
    else if (current.length + separator.length + item.length <= max) current += separator + item;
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

/** Sends one HTML message. If Telegram rejects the markup the text is sent again as plain text. */
export async function sendMessage(env: Env, budget: Budget, text: string, chatId?: string): Promise<void> {
  const chat = chatId ?? env.TELEGRAM_CHAT_ID;
  if (!chat) throw new Error('TELEGRAM_CHAT_ID is not set');
  try {
    await post(env, budget, 'sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) {
      await post(env, budget, 'sendMessage', { chat_id: chat, text: stripTags(text), disable_web_page_preview: true }, 0);
      return;
    }
    throw error;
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
