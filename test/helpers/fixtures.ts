import { WBNB } from '../../src/chain/constants.ts';

// Realistic (but invented) API answers in the shapes the adapters parse.

export const addr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
export const TOKEN = addr(0x1111);
export const PAIR = addr(0xaaaa);
export const WALLET = addr(0xbbbb);
export const DEAD = '0x000000000000000000000000000000000000dead';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export function dexPair(o: { token?: string; symbol?: string; pair?: string; priceUsd?: number; priceNative?: number; liquidity?: number; h1?: number; h6?: number; h24?: number; createdAt?: number; labels?: string[]; dexId?: string; vol24?: number; mcap?: number; buys?: number; sells?: number } = {}): any {
  return {
    chainId: 'bsc',
    dexId: o.dexId ?? 'pancakeswap',
    labels: o.labels ?? ['v2'],
    pairAddress: o.pair ?? PAIR,
    baseToken: { address: o.token ?? TOKEN, name: 'Meme Coin', symbol: o.symbol ?? 'MEME' },
    quoteToken: { address: WBNB, name: 'Wrapped BNB', symbol: 'WBNB' },
    priceNative: String(o.priceNative ?? 0.0000005),
    priceUsd: String(o.priceUsd ?? 0.0003),
    txns: { h1: { buys: o.buys ?? 80, sells: o.sells ?? 60 } },
    volume: { h24: o.vol24 ?? 300_000, h6: 120_000, h1: 30_000, m5: 3_000 },
    priceChange: { m5: 2, h1: o.h1 ?? 45, h6: o.h6 ?? 120, h24: o.h24 ?? 260 },
    liquidity: { usd: o.liquidity ?? 80_000 },
    fdv: o.mcap ?? 1_500_000,
    marketCap: o.mcap ?? 1_400_000,
    pairCreatedAt: o.createdAt ?? Date.now() - 3 * DAY,
  };
}

export const geckoPools = (tokens: string[]): any => ({
  data: tokens.map((t, i) => ({
    id: `bsc_${addr(0x9000 + i)}`,
    type: 'pool',
    relationships: { base_token: { data: { id: `bsc_${t}`, type: 'token' } }, quote_token: { data: { id: `bsc_${WBNB}`, type: 'token' } } },
  })),
});

export const goplusOk = (token: string, over: Record<string, unknown> = {}): any => ({
  code: 1,
  result: {
    [token]: {
      is_honeypot: '0',
      is_open_source: '1',
      is_in_dex: '1',
      is_mintable: '0',
      hidden_owner: '0',
      buy_tax: '0.01',
      sell_tax: '0.01',
      creator_percent: '0.02',
      owner_percent: '0',
      holder_count: '1500',
      creator_address: addr(0xc0ffee),
      holders: [
        { address: PAIR, percent: '0.30', tag: 'PancakeSwap' },
        { address: addr(0x51), percent: '0.04' },
        { address: addr(0x52), percent: '0.03' },
      ],
      lp_holders: [{ address: DEAD, percent: '0.96', is_locked: 1 }],
      ...over,
    },
  },
});

/** GoPlus address_security: every flag "0" (nothing on record); `over` sets the flags a test wants. */
export const goplusAddress = (over: Record<string, unknown> = {}): any => ({
  code: 1,
  message: 'OK',
  result: {
    data_source: '',
    contract_address: '0',
    honeypot_related_address: '0',
    phishing_activities: '0',
    blackmail_activities: '0',
    stealing_attack: '0',
    fake_kyc: '0',
    malicious_mining_activities: '0',
    darkweb_transactions: '0',
    cybercrime: '0',
    money_laundering: '0',
    financial_crime: '0',
    blacklist_doubt: '0',
    sanctioned: '0',
    mixer: '0',
    gas_abuse: '0',
    number_of_malicious_contracts_created: '0',
    ...over,
  },
});

export const honeypotOk = (over: Record<string, unknown> = {}): any => ({
  honeypotResult: { isHoneypot: false },
  simulationSuccess: true,
  simulationResult: { buyTax: 1, sellTax: 1, transferTax: 0 },
  summary: { risk: 'low' },
  ...over,
});

export const mobulaTrader = (wallet: string, o: { pnl?: number; labels?: string[]; supplyPct?: number } = {}): any => ({
  walletAddress: wallet,
  realizedPnlUSD: String(o.pnl ?? 5400.25),
  unrealizedPnlUSD: '0',
  buys: 3,
  sells: 2,
  volumeBuyUSD: '2000',
  volumeSellUSD: '7400',
  avgBuyPriceUSD: '0.0001',
  firstTradeAt: new Date(Date.now() - 2 * DAY).toISOString(),
  lastTradeAt: new Date(Date.now() - DAY).toISOString(),
  walletFundAt: Date.now() - 60 * DAY,
  labels: o.labels ?? ['smartTrader'],
  percentageOfTotalSupply: String(o.supplyPct ?? 0.5),
  tokenAmountUSD: '0',
});

/**
 * Trade history of a good trader: 20 tokens, one per ~2 days, 14 winners (+60%) and 6 losers (-20%),
 * the losers spread out so that the best win streak is 5. Newest trade first (like the API).
 */
export function goodTrades(now: number, opts: { count?: number } = {}): any[] {
  const out: any[] = [];
  const count = opts.count ?? 20;
  for (let i = 0; i < count; i++) {
    const loser = i % 5 === 4 || (i === 17 && false);
    const token = addr(0x7000 + i);
    const buyAt = now - (count - i) * 2 * DAY + 3 * HOUR - DAY; // oldest first, the last one a day ago
    const sellAt = buyAt + 2 * HOUR;
    const usdIn = 500;
    const usdOut = loser ? 400 : 800;
    const qty = 1_000_000;
    const base = (type: string, at: number, usd: number): any => ({
      type,
      operation: 'regular',
      baseToken: { address: token, symbol: `T${i}`, decimals: 18 },
      quoteToken: { address: WBNB, symbol: 'WBNB', decimals: 18 },
      baseTokenAmount: String(qty),
      baseTokenAmountUSD: String(usd),
      baseTokenPriceUSD: String(usd / qty),
      date: at,
      transactionHash: `0x${i.toString(16).padStart(2, '0')}${type === 'buy' ? 'b' : 's'}`.padEnd(66, '0'),
    });
    out.push(base('buy', buyAt, usdIn), base('sell', sellAt, usdOut));
  }
  return out.sort((a, b) => b.date - a.date);
}

/** One row of DexTrading's find_traders_to_copy / report card, with the documented fields only (no ROI, no trade count). */
export const dexTrader = (wallet = WALLET, over: Record<string, unknown> = {}): any => ({
  wallet,
  rank: '#3 of 5,000 (top 1%)',
  style: 'day trader',
  profitTakenUsd: 18_400,
  allInUsd: 15_900,
  winRatePct: 72,
  wins: 18,
  losses: 7,
  medianHold: '1.9 h',
  bestCoin: { coin: 'PEPE2', multiple: 11.5, shareOfProfitPct: 34 },
  verdict: 'good pick',
  cautions: [],
  ...over,
});

const iso = (ms: number): string => new Date(ms).toISOString();

/** DexPaprika GET /networks/bsc/tokens/{address} */
export const paprikaToken = (o: { token?: string; symbol?: string; priceUsd?: number; liquidity?: number; h1?: number; h6?: number; h24?: number; createdAt?: number; mcap?: number; vol24?: number; buys?: number; sells?: number } = {}): any => ({
  id: o.token ?? TOKEN,
  name: 'Meme Coin',
  symbol: o.symbol ?? 'MEME',
  decimals: 18,
  added_at: iso(o.createdAt ?? Date.now() - 3 * DAY),
  summary: {
    price_usd: o.priceUsd ?? 0.0003,
    fdv: o.mcap ?? 1_500_000,
    liquidity_usd: o.liquidity ?? 80_000,
    pools: 2,
    '24h': { volume_usd: o.vol24 ?? 300_000, buys: 900, sells: 700, txns: 1600, last_price_usd_change: o.h24 ?? 260 },
    '6h': { volume_usd: 120_000, buys: 400, sells: 300, txns: 700, last_price_usd_change: o.h6 ?? 120 },
    '1h': { volume_usd: 30_000, buys: o.buys ?? 80, sells: o.sells ?? 60, txns: 140, last_price_usd_change: o.h1 ?? 45 },
    '5m': { volume_usd: 3_000, buys: 6, sells: 5, txns: 11, last_price_usd_change: 2 },
  },
});

/** DexPaprika GET /networks/bsc/pools/search?token_address=... */
export const paprikaPools = (o: { token?: string; pair?: string; createdAt?: number; dexId?: string } = {}): any => ({
  results: [
    {
      id: o.pair ?? PAIR,
      dex_id: o.dexId ?? 'pancakeswap_v2',
      dex_name: 'PancakeSwap v2',
      chain: 'bsc',
      created_at: iso(o.createdAt ?? Date.now() - 3 * DAY),
      volume_usd_24h: 300_000,
      liquidity_usd: 80_000,
      tokens: [
        { id: o.token ?? TOKEN, chain: 'bsc' },
        { id: WBNB, chain: 'bsc' },
      ],
    },
  ],
  has_next_page: false,
});
