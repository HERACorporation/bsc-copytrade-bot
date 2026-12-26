import type { Log, Receipt, RpcTx } from '../../src/chain/rpc.ts';
import type { Env } from '../../src/types.ts';
import { FakeD1 } from './d1.ts';
import { DAY, PAIR, TOKEN, WALLET, dexPair, geckoPools, goodTrades, goplusAddress, goplusOk, honeypotOk, mobulaTrader, paprikaPools, paprikaToken } from './fixtures.ts';
import { MockNet, jsonRpc, status } from './net.ts';
import { BNB, PANCAKE_V2_ROUTER, receipt, rpcTx, transferLog, txHash, withdrawalLog, word } from './chain.ts';

/** Pair address of a token in the fake market (TOKEN keeps the fixture's PAIR). */
export const pairOf = (token: string): string => (token === TOKEN ? PAIR : '0x' + token.slice(2, 22) + 'f'.repeat(20));

export const RPC_URL = 'https://rpc.test/bsc';
export const TELEGRAM_TOKEN = '123456:TEST-TOKEN';
export const SECRET = 'webhook_secret_123';

/**
 * A complete fake outside world: market data, security APIs, Mobula, a BSC node and Telegram.
 * Tests change its fields and then run the real jobs against it.
 */
export class World {
  net = new MockNet();
  db = new FakeD1();
  now: number;
  env: Env;

  // market: every token that DexScreener knows (options of dexPair); TOKEN by default
  pairs = new Map<string, Parameters<typeof dexPair>[0]>([[TOKEN, {}]]);
  bnbUsd = 600;
  trending: string[] = [TOKEN];
  dexDown = false;
  // security
  goplus: (token: string) => unknown = (t) => goplusOk(t);
  goplusCalls: string[][] = []; // the tokens of every GoPlus token_security request (a batch has several)
  goplusStatus = 200; // HTTP status of the GoPlus token check (the address check is a separate route)
  honeypot: () => unknown = () => honeypotOk();
  // GoPlus address check (the scam screen of wallets): flags per address (an address that is not listed is clean)
  addressFlags = new Map<string, Record<string, unknown>>();
  addressCode = 1; // answer code of the address check; 4029 = too many requests
  addressChecks: string[] = []; // the addresses that were asked about
  // Mobula
  traders: unknown[] = [mobulaTrader(WALLET)];
  trades: () => unknown[];
  // DexTrading MCP payloads (the JSON inside result.content[0].text)
  dexTraders: unknown[] = [];
  dexReports = new Map<string, unknown>(); // trader_report_card answer per wallet
  dexCoins: unknown[] = [];
  dexTradingStatus = 200; // HTTP status of dextrading.com
  dexTradingSse = false; // answer as a server-sent-events stream
  dexCalls: { name: string; args: any }[] = [];
  // DexPaprika answers from the same fake market as DexScreener
  paprikaStatus = 200;
  // chain
  head = 1000;
  logs: Log[] = [];
  txs = new Map<string, RpcTx>();
  receipts = new Map<string, Receipt>();
  decimals = 18;
  rpcDown = false;
  balanceWei = 2n * 10n ** 18n;
  // what the chain says about an address (the on-chain wallet check); the default is an ordinary, well-used account with 2 BNB
  codes = new Map<string, string>();
  nonces = new Map<string, number>();
  balances = new Map<string, bigint>();
  /** JSON-RPC methods of the fake node; tests may add or replace entries (live trading tests do). */
  handlers: Record<string, (params: any[]) => unknown> = {
    eth_blockNumber: () => '0x' + this.head.toString(16),
    eth_getBalance: ([address]) => '0x' + (this.balances.get(String(address).toLowerCase()) ?? this.balanceWei).toString(16),
    eth_getCode: ([address]) => this.codes.get(String(address).toLowerCase()) ?? '0x',
    eth_getTransactionCount: ([address]) => '0x' + (this.nonces.get(String(address).toLowerCase()) ?? 800).toString(16),
    eth_getLogs: ([filter]) => {
      const from = Number(BigInt(filter.fromBlock));
      const to = Number(BigInt(filter.toBlock));
      const incoming = filter.topics[2] !== null && filter.topics[2] !== undefined;
      const wanted = new Set((incoming ? filter.topics[2] : filter.topics[1]) as string[]);
      return this.logs.filter((l) => {
        const block = Number(BigInt(l.blockNumber));
        if (block < from || block > to || l.topics[0] !== filter.topics[0]) return false;
        return wanted.has(incoming ? l.topics[2]! : l.topics[1]!);
      });
    },
    eth_getTransactionByHash: ([hash]) => this.txs.get(hash) ?? null,
    eth_getTransactionReceipt: ([hash]) => this.receipts.get(hash) ?? null,
    eth_call: ([call]) => {
      if (String(call.data).startsWith('0x313ce567')) return word(BigInt(this.decimals));
      throw new Error(`unexpected eth_call ${call.data}`);
    },
  };
  // telegram
  sent: { chat: unknown; text: string; parse_mode?: string }[] = [];
  deleted: number[] = []; // message ids removed with deleteMessage
  deleteFails = false;
  telegramStatus = 200;

  constructor(now = Date.now(), env: Partial<Env> = {}) {
    this.now = now;
    this.trades = () => goodTrades(now);
    this.env = {
      DB: this.db,
      TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN,
      TELEGRAM_CHAT_ID: '42',
      TELEGRAM_WEBHOOK_SECRET: SECRET,
      BSC_RPC_URL: RPC_URL,
      MOBULA_API_KEY: 'mobula-key',
      TRADE_MODE: 'paper',
      SUBREQUEST_LIMIT: '900',
      D1_QUERY_LIMIT: '900',
      TZ_OFFSET_MIN: '210',
      ...env,
    };
    this.wire();
  }

  private wire(): void {
    const net = this.net;
    net.on('geckoterminal.com', () => geckoPools(this.trending));
    net.on('api.dexscreener.com', (call) => {
      if (this.dexDown) return new Response('down', { status: 503 });
      const wanted = call.url.split('/tokens/v1/bsc/')[1]!.split(',').map((a) => a.toLowerCase());
      return wanted.filter((t) => this.pairs.has(t)).map((t) => dexPair({ token: t, pair: pairOf(t), createdAt: this.now - 3 * DAY, ...this.pairs.get(t) }));
    });
    net.on('gopluslabs.io', (call) => {
      // one token, or a comma-separated batch (the wallet token-hygiene check): the answer holds one entry per token asked
      const tokens = /contract_addresses=([0-9a-fx,]+)/i.exec(call.url)![1]!.toLowerCase().split(',');
      this.goplusCalls.push(tokens);
      if (this.goplusStatus !== 200) return new Response('{}', { status: this.goplusStatus });
      const answers = tokens.map((t) => this.goplus(t) as { code?: number; result?: Record<string, unknown> });
      if (tokens.length === 1) return answers[0];
      return { ...answers[0], result: Object.assign({}, ...answers.map((a) => a?.result ?? {})) };
    });
    net.on('honeypot.is', () => this.honeypot());
    net.on('gopluslabs.io/api/v1/address_security', (call) => {
      const address = /address_security\/(0x[0-9a-f]{40})/i.exec(call.url)![1]!.toLowerCase();
      this.addressChecks.push(address);
      if (this.addressCode !== 1) return { code: this.addressCode, message: 'too many requests', result: null };
      return goplusAddress(this.addressFlags.get(address) ?? {});
    });
    net.on('api.mobula.io/api/2/token/trader-positions', () => ({ data: this.traders }));
    net.on('api.mobula.io/api/2/wallet/trades', () => ({ data: this.trades() }));
    net.on('dextrading.com/api/mcp', (call) => {
      if (this.dexTradingStatus !== 200) return new Response('{}', { status: this.dexTradingStatus });
      const name = String(call.body?.params?.name);
      const args = call.body?.params?.arguments ?? {};
      this.dexCalls.push({ name, args });
      const payload =
        name === 'find_traders_to_copy'
          ? { traders: this.dexTraders, rankedAt: '2026-12-10T00:00:00Z' }
          : name === 'trader_report_card'
            ? (this.dexReports.get(String(args.wallet).toLowerCase()) ?? { wallet: args.wallet, verdict: '', rankings: [], reportCard: {} })
            : { coins: this.dexCoins };
      const message = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } };
      return this.dexTradingSse ? new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }) : message;
    });
    net.on('api.dexpaprika.com', (call) => {
      if (this.paprikaStatus !== 200) return new Response('{}', { status: this.paprikaStatus });
      const byToken = /\/tokens\/(0x[0-9a-f]{40})/i.exec(call.url)?.[1]?.toLowerCase();
      if (byToken) {
        const o = this.pairs.get(byToken);
        return o ? paprikaToken({ token: byToken, ...o, createdAt: this.now - 3 * DAY }) : status(404);
      }
      const wanted = /token_address=(0x[0-9a-f]{40})/i.exec(call.url)?.[1]?.toLowerCase();
      if (wanted && this.pairs.has(wanted)) return paprikaPools({ token: wanted, pair: pairOf(wanted), createdAt: this.now - 3 * DAY });
      return { results: [], has_next_page: false };
    });
    net.on('api.telegram.org', (call) => {
      if (this.telegramStatus !== 200) return new Response('{}', { status: this.telegramStatus });
      if (call.url.endsWith('/sendMessage')) this.sent.push({ chat: call.body.chat_id, text: call.body.text, parse_mode: call.body.parse_mode });
      if (call.url.endsWith('/sendRichMessage')) {
        const text = String(call.body.rich_message.html).replace(/<\/p><p>/g, '\n\n').replace(/<br>/g, '\n').replace(/<\/?p>/g, '').replace(/&nbsp;/g, ' ');
        this.sent.push({ chat: call.body.chat_id, text, parse_mode: 'rich' });
      }
      if (call.url.endsWith('/deleteMessage')) {
        if (this.deleteFails) return new Response('{"ok":false}', { status: 400 });
        this.deleted.push(Number(call.body.message_id));
      }
      return { ok: true, result: {} };
    });
    const node = jsonRpc(this.handlers);
    net.on(RPC_URL, (call) => (this.rpcDown ? new Response('bad gateway', { status: 502 }) : node(call)));
  }

  /** A watched wallet buys `tokens` whole tokens of a token paying `bnb` BNB, in a block. Returns the tx hash. */
  leaderBuys(n: number, block: number, o: { wallet?: string; token?: string; bnb?: number; tokens?: bigint } = {}): string {
    const wallet = o.wallet ?? WALLET;
    const token = o.token ?? TOKEN;
    const hash = txHash(n);
    const log = transferLog(token, token === TOKEN ? PAIR : pairOf(token), wallet, (o.tokens ?? 1_000_000n) * 10n ** 18n, block, hash);
    this.logs.push(log);
    this.txs.set(hash, rpcTx(hash, wallet, BNB(o.bnb ?? 0.5)));
    this.receipts.set(hash, receipt(hash, block, [log]));
    return hash;
  }

  /** A watched wallet sells `tokens` whole tokens and receives BNB through the router's WBNB unwrapping. */
  leaderSells(n: number, block: number, o: { tokens: bigint; wallet?: string; token?: string }): string {
    const wallet = o.wallet ?? WALLET;
    const token = o.token ?? TOKEN;
    const hash = txHash(n);
    const logs = [
      transferLog(token, wallet, token === TOKEN ? PAIR : pairOf(token), o.tokens * 10n ** 18n, block, hash, 0),
      withdrawalLog(PANCAKE_V2_ROUTER, BNB(0.6), block, hash, 1),
    ];
    this.logs.push(...logs);
    this.txs.set(hash, rpcTx(hash, wallet, 0n));
    this.receipts.set(hash, receipt(hash, block, logs));
    return hash;
  }

  /** Options of the market of TOKEN (the usual one in the tests). */
  get pair(): Parameters<typeof dexPair>[0] {
    return this.pairs.get(TOKEN)!;
  }
  set pair(options: Parameters<typeof dexPair>[0]) {
    this.pairs.set(TOKEN, options);
  }

  /** Moves the price of a token (USD and BNB price stay consistent with bnbUsd). */
  setPrice(usd: number, token = TOKEN, extra: Parameters<typeof dexPair>[0] = {}): void {
    this.pairs.set(token, { ...this.pairs.get(token), ...extra, priceUsd: usd, priceNative: usd / this.bnbUsd });
  }

  install(): this {
    this.net.install();
    return this;
  }

  restore(): void {
    this.net.restore();
  }

  /** Text of all Telegram messages sent so far, joined. */
  get telegramText(): string {
    return this.sent.map((m) => m.text).join('\n---\n');
  }

  clearTelegram(): void {
    this.sent.length = 0;
  }
}

/** Puts a wallet on the watchlist without running the (slow) discovery path. */
export function watchWallet(db: FakeD1, address: string, now: number, score = 80): void {
  db.exec(
    `INSERT INTO wallets (address, status, source, score, win_rate, realized_pnl_usd, closed_tokens, added_at, analyzed_at, next_check_at)
     VALUES ('${address}', 'watching', 'manual', ${score}, 0.8, 4400, 20, ${now}, ${now}, 0)`,
  );
}
