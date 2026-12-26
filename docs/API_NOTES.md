# API notes (what was verified, and what was not)

Researched on 2026-12-08/09 and 2026-12-11/12. Shell network access is blocked in the build sandbox, so NO endpoint
below was called live. "Docs" = read from the vendor documentation; "articles" = vendor-authored articles / registry
listings; "memory" = recalled, not re-checked.
The first live run is the real test: send `/selftest` in Telegram, then watch `/status` and `wrangler tail` for HTTP errors.

## Cloudflare (docs)
| Limit | Free | Paid ($5/mo) |
|---|---|---|
| CPU time per invocation (HTTP and cron) | 10 ms | 30 s default, up to 5 min |
| Subrequests per invocation (external fetch) | 50 | 10,000 (up to 10M) |
| D1 queries per invocation | 50 (`db.batch()` counts as ONE) | 1,000 |
| Cron Triggers per account | 5 | 1,000 |
| Cron wall time | 15 min | 15 min |
| D1 bound parameters per query | 100 | 100 |
| D1 database size | 500 MB | 10 GB |

The code counts both budgets (`SUBREQUEST_LIMIT`, `D1_QUERY_LIMIT` in wrangler.toml, defaults are free-plan safe).
The 10 ms CPU limit on Free is the real risk: JSON parsing of API responses can exceed it. If the logs show
"exceeded CPU", switch to Workers Paid and raise both limits (e.g. 900 / 900).

## DexTrading MCP (docs page + articles; NOT called live) - main wallet source
- Site: https://dextrading.com (Next.js DEX analytics). Its keyless, read-only MCP server is `POST https://dextrading.com/api/mcp`
  (stateless JSON-RPC 2.0, one `tools/call` per POST; headers `content-type: application/json` and
  `accept: application/json, text/event-stream`; the result is `result.content[0].text`, a JSON string; errors may come as
  `error` or `result.isError`). The client also accepts an SSE body (`data: {...}` lines) and JSON embedded in prose.
- Exactly 5 tools are documented (dextrading.com/mcp, Glama listing, vendor articles): `find_traders_to_copy`
  (`chain`, `period` 24h|7d|30d, `limit` **1-10** (default 5), `style` **scalper|dayTrader|swing|holder|any** (default any)),
  `trader_report_card` (`wallet`, `chain`), `compare_traders`, `build_copy_squad`, `smart_money_buying_now`
  (`chain`, `period` 24h|7d, `limit` 1-15). The bot uses three of them. Verified 2026-12-12 against the Glama listing and the vendor's
  own tutorial (dev.to, harrywalkr): the request the bot sends (headers, body, `result.content[0].text`) is the documented one.
  Earlier versions sent `limit` up to 20 (the server maximum is 10) and no `style`; now one call per style is made (day traders, swing traders).
- The vendor's ranking already leaves out coin launchers, impossible numbers, inactive wallets and wallets with more than 40% of their
  coins gone to zero. Report-card verdicts: "good pick", "copy with care", "avoid". Red flags: launches its own coins, one lucky
  coin, unsold bags, fake numbers, too fast to copy. Styles: scalper = seconds to minutes (bots in practice), dayTrader = minutes to hours,
  swing = hours to days, holder = days+. The vendor's own example copies only wallets whose median hold is >= 10 minutes.
- Reliability: Glama's monitor showed 93.3% uptime over the previous 24 h (last test 2026-12-12 14:15), and two fetches of dextrading.com/mcp
  timed out the same day, so an intermittent HTTP 502 from dextrading.com is the server, not the bot. The bot pauses the host (2, 4, 8 ... 20 min)
  and keeps watching the wallets it already has (that needs only the RPC).
- **There is no token security, price or liquidity tool.** Token pages (`/tokens/bsc/<0x...>`) and wallet pages
  (`/wallet/<addr>`) are HTML; the safety check is computed in the browser. No public JSON endpoint behind them was found.
  If you find one in the browser Network tab, it can be wired in as another source.
- Documented trader fields (from vendor examples): `wallet, rank (text), style, profitTakenUsd, allInUsd (incl. unsold),
  winRatePct, wins, losses, medianHold (text such as "1.9 h"), bestCoin{coin, multiple, shareOfProfitPct}, verdict
  (the only seen value is "good pick"), cautions[]`; report card: `wallet, verdict, rankings[{period, rank, winRatePct}], reportCard{...}`.
  NOT documented (so never required): wallet age, win streak, ROI, trade timestamps. `parseTrader` reads aliases
  (`address`, `winRate` as a fraction, `medianHoldMin`, ...) and accepts "$6.12M", "+8.2%", "x3.4", "1.9 h" style strings.
- Not verified: the real response envelope; whether `smart_money_buying_now` returns token contract addresses (if it only
  returns symbols, the stage-1 feed from it is silently empty and `/selftest` says "0 addresses"); whether the ranking
  has a rate limit (calls are throttled by `DT_RANK_EVERY_MIN` / `DT_COINS_EVERY_MIN` and paused on 429).

## DexPaprika (official docs read 2026-12-12; NOT called live) - keyless market-data fallback
- Base `https://api.dexpaprika.com`, network id `bsc`. Limits (docs.dexpaprika.com/knowledge-base/rate-limits, read 2026-12-12):
  keyless = 15 requests/min and 10,000 credits per IP over a rolling 30 days; free key (console.dexpaprika.com, no card) = 30 requests/min and
  100,000 credits per KEY. When the allowance is gone the answer is **HTTP 402** (retrying does not help). On Cloudflare Workers the outgoing IP is
  shared, so the keyless allowance may already be used up by someone else: that is the most likely reason /selftest used to say "test token not found"
  (the bot treated every failure except 429 as "unknown token"). Now a 402 pauses the host for 6 h and /selftest prints the real status.
  The key goes into the `Authorization` header as the whole value ("api_...", no "Bearer"); a key the server cannot read is silently ignored
  (served as keyless), and the response header `x-api-plan` (keyless|free|...) tells which plan was used: /selftest prints it.
  It stays a fallback: `MARKET_FALLBACK_MAX` tokens per run, sequential, stops at the first 429.
- `GET /networks/bsc/tokens/{addr}` -> `{id, name, symbol, decimals, added_at, summary:{price_usd, fdv, liquidity_usd, pools, "24h"|"6h"|"1h"|"30m"|"15m"|"5m": {volume_usd, buys, sells, txns, last_price_usd_change}}}`.
  The field docs call `last_price_usd_change` a PERCENT change (examples 50, 10, 2, -0.5), but the docs' JUP response example omits it.
  If a real answer has none of them, the market gets the label `nochange`: `/selftest` shows a warning and the cycle notes that such tokens cannot pass the pump filter
  (security, price and liquidity are still read, so the fallback still serves positions and signals).
- `GET /networks/bsc/pools/search` (documented in the "pool filtering" tutorial). Parameters used: `token_address`, `order_by=volume_usd_24h|price_change_percentage_1h`,
  `sort=desc`, `limit` (default 50, max 100), `liquidity_usd_min`, `volume_usd_24h_min`. Other documented filters: `price_change_percentage_{5m,1h,6h,24h,48h}_{min,max}`,
  `txns_24h_min`, `created_after` (free/keyless tiers do not see the last hour), `dex_name`. Paging by `cursor` needs a key.
  Pool item: `id` (pool address), `dex_id`, `dex_name`, `created_at`, `volume_usd_24h`, `liquidity_usd`, `price_usd`, `transactions_24h`, `tokens[]` (the docs' sample shows it empty,
  so `tokens[].id` is assumed; if it is missing the pool is ignored and the price is kept).
- Not verified live: the real response envelope, and `tokens[].id`. `/selftest` compares the CAKE price from DexPaprika with DexScreener and warns when they differ by > 10 %.
- Fallback markets carry the label `dexpaprika`, `priceNative = 0` and no pair/quote info unless the pool answer provides it: live buys are refused for them
  (WBNB / PancakeSwap V2 only), the liquidity-drop exit is skipped for them, and a token missing from the fallback answer is never treated as rugged.

## HTTP 429 handling (design; the cause is a HYPOTHESIS)
- Suspected cause: Cloudflare Workers egress IPs are shared and free APIs rate-limit per IP; Workers send no User-Agent by default.
  GoPlus can answer HTTP 200 with body `code: 4029` for the same thing.
- Behaviour (`src/http.ts`, `src/core/ctx.ts`): default `User-Agent`; a 429 without a short `Retry-After` is not retried; the host rests for
  `Retry-After` or 2 min, doubling (up to 30 min) when it limits again within 15 min of the previous pause; the pause is stored in D1
  (`kv` key `cool:<host>`), so later cron runs skip the host without spending subrequests; one success clears it; `/selftest` clears all pauses.
  Only hosts whose calls pass `cooldown: true` participate (GeckoTerminal, DexScreener, DexPaprika, GoPlus, honeypot.is, DexTrading).
  RPC and Telegram calls never use it.

## Mobula (docs) - optional extra wallet source (only when `MOBULA_API_KEY` is set)
- Base `https://api.mobula.io/api/2`, header `Authorization: <key>` (raw key, no Bearer). Free: 10,000 credits/month, 1 request/second.
- BNB Smart Chain = `evm:56`. Chain parameter names conflict in the docs (`blockchain`/`chainId` on token endpoints,
  `blockchains`/`chainIds` on wallet endpoints): the client sends both and remembers the working variant.
- `GET /token/trader-positions` (`address`, `limit` up to 1000, `offset`, `label`, `walletAddresses`) - 1 credit per call.
  Response `{ data: [...], totalCount }`; item: `walletAddress, realizedPnlUSD, unrealizedPnlUSD, buys, sells, volumeBuyUSD,
  volumeSellUSD, avgBuyPriceUSD, firstTradeAt, lastTradeAt, walletFundAt, labels[], percentageOfTotalSupply, tokenAmountUSD, fundingInfo`.
  Labels: sniper, insider, bundler, proTrader, smartTrader, freshTrader, freshTrader30d, dev, liquidityPool, locker.
- `GET /wallet/trades` (`wallet`, `limit` max 100, `offset`, `order`, `from`/`to` in ms) - not in the credit table, so 1 credit per call.
  Response `{ data: [...], pagination }`; item: `type` (buy|sell), `operation` (regular|mev|mev_sandwiched|deposit|withdrawal|bond),
  `baseToken{address,symbol,decimals}`, `quoteToken`, `baseTokenAmount`, `baseTokenAmountUSD`, `quoteTokenAmountUSD`,
  `baseTokenPriceUSD`, `date` (ms), `transactionHash`, `labels`.
- `GET /wallet/analysis` costs 5 credits and is limited to 5 requests/minute: NOT used (trades are cheaper and richer).
- Not verified: whether `percentageOfTotalSupply` is a fraction or a percent.

## RPC (memory / design)
- Wallet monitoring uses `eth_getLogs` with topic filters only (no contract address), one range per run.
  Some free BSC nodes refuse that or cap the block range: use a NodeReal / Ankr / QuickNode style endpoint
  (comma-separate several URLs in `BSC_RPC_URL` for fail-over). BSC block time is about 0.45 s.
- The wallet check (`src/core/walletOnchain.ts`) sends `eth_getCode`, `eth_getTransactionCount` and `eth_getBalance` for 10 wallets per HTTP request
  (30 calls in a JSON-RPC batch), so it stays under the batch limit of public and paid nodes; a failed request only makes its own wallets "unknown".
- Live trading only supports PancakeSwap V2 router `0x10ED43C718714eb63d5aA57B78B54704E256024E` with a WBNB pair.

## Token market data (memory)
- DexScreener `GET /tokens/v1/bsc/{addr1,addr2,...}` (up to 30), 300 requests/minute, no key. Pair fields used:
  `chainId, dexId, pairAddress, baseToken, quoteToken, priceUsd, priceNative, liquidity.usd, volume.*, priceChange.*, txns.h1, pairCreatedAt (ms), marketCap, fdv`.
- GeckoTerminal (docs, confirmed shape) `GET https://api.geckoterminal.com/api/v2/networks/bsc/trending_pools?duration=5m|1h|6h|24h`,
  keyless, about 30 calls/minute, header `Accept: application/json;version=20230302`. Pool id `bsc_<pool>`, `relationships.base_token.data.id = bsc_<token>`.

## Token security (memory)
- GoPlus `GET https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=<addr>` -> `result[<lowercase addr>]`;
  flags are strings "0"/"1"; tax and percent fields are fractions as strings ("0.05" = 5%).
- GoPlus address security (the scam screen of wallets, `src/sources/goplusAddress.ts`; docs read 2026-12-13, NOT called live):
  `GET https://api.gopluslabs.io/api/v1/address_security/<addr>?chain_id=56` -> `{code: 1, message, result: {<flag>: "0"|"1", ...}}`.
  Fields read: `honeypot_related_address, phishing_activities, blackmail_activities, stealing_attack, fake_kyc, malicious_mining_activities,
  darkweb_transactions, cybercrime, money_laundering, financial_crime, blacklist_doubt, sanctioned, mixer, gas_abuse` ("1" = known for it)
  and `number_of_malicious_contracts_created` (a count; > 0 = the address deployed scam contracts). `contract_address` and `data_source` are
  information, not accusations. The docs page lists an `Authorization: Bearer` header without saying it is mandatory; the bot sends none
  (like for token_security), so if GoPlus refuses keyless calls the screen reports "not screened" and `/selftest` shows the error code.
  An answer without any fields is treated as "no data", never as clean. It shares the host (and the 2-minute pause after code 4029) with token_security.
- honeypot.is `GET https://api.honeypot.is/v2/IsHoneypot?address=<addr>&chainID=56` -> `honeypotResult.isHoneypot`,
  `simulationSuccess`, `simulationResult.buyTax/sellTax` (percent), `summary.risk`.

## Wallet token hygiene (`src/core/walletHygiene.ts`; researched 2026-12-21, NOT called live)
- GoPlus `token_security` with SEVERAL tokens: `GET .../token_security/56?contract_addresses=<a>,<b>,<c>` -> `result[<lowercase addr>]` for each.
  The vendor's SDKs join the addresses with `,`; third-party notes say about 100 per request. The bot sends at most 40. A token GoPlus
  does not know is absent from `result` (or an empty object): both are read as "unknown", never as clean. `/selftest` probes it with two tokens.
- Why the bot keeps its own ledger of the tokens a wallet buys instead of asking a service for the history of a BSC wallet:
  Etherscan's V2 API (which replaced BscScan's) lists BNB Smart Chain as "Not Available" on the Free tier (docs.etherscan.io/supported-chains);
  DexTrading's `trader_report_card` is described as: rank, profit, win rate, hold time, best coin, coins gone to zero, coins it is buying now, red flags, verdict
  (no output schema is published, no list of the coins it traded is promised); `compare_traders` gives the coins several wallets bought in common (2-5 wallets, not a history);
  `eth_getLogs` over weeks is refused or truncated by most node plans (the monitor itself reads at most 1000 blocks per run, about 7.5 minutes at 0.45 s per block).
  Mobula's wallet trades are the one history source (optional key), used when present.
- Token verdicts judge the CONTRACT only (honeypot / sell-block / owner powers / tax / verified source); liquidity, holder count and LP lock are left to the
  buy-time security check, because a token that was fine when a wallet bought it and is dead today is not a scam.

## DEXTools (NOT verified)
- v2 base is believed to be `https://public-api.dextools.io/{plan}/v2` with header `x-api-key`;
  paths believed to be `/ranking/bsc/gainers`, `/ranking/bsc/hotpools`, `/token/bsc/{address}/audit`.
  The developer portal renders with JavaScript and could not be read; the adapter is defensive and optional
  (any error is logged and the free sources carry on). Set `DEXTOOLS_PLAN` to the plan name of your key.

## Deployment tooling (docs, read 2026-12-10)
`scripts/deploy.ts` (run by the GitHub Action) relies on these wrangler 4 behaviours:
- `wrangler d1 list --json` lists databases (field names are not documented: the code reads `uuid`, `database_id` or `id`).
- `wrangler d1 create <NAME>` creates the database; `wrangler d1 migrations apply <DB> --remote` applies `migrations/`
  and, when run in CI / non-interactively, skips the confirmation prompt. Applied migrations are never re-run: never edit
  `0001_init.sql` after the first deploy, add `0002_*.sql` instead.
- `wrangler deploy --secrets-file <json|.env>` uploads secrets together with the new version; secrets not named in the file are kept.
  The script writes the file with mode 0600 in a temp directory and deletes it in a `finally` block.
- The Cloudflare token needs the "Edit Cloudflare Workers" template plus Account -> D1 -> Edit.

## Not verified (checked only by mocks)
1. Every third-party response shape above (DexTrading, DexPaprika, DexScreener, GeckoTerminal, GoPlus, honeypot.is, Mobula, DEXTools): run `/selftest` in Telegram right after the first deploy.
   DexTrading and DexPaprika are the newest and least certain: their field names come from articles/docs, not from a live call.
1b. GoPlus `address_security` without a key (see above) and the real wording of DexTrading cautions: the red-flag list in `CRITICAL_CAUTION`
   (`src/core/dexScore.ts`) is a regex over words the vendor is said to use; a flag worded differently would only count as a mild caution.
   `/rejected` shows the reasons of every turned-away wallet, so a wrong rule is visible in the first days.
1c. GoPlus `token_security` with a comma-separated list (wallet token hygiene): the answer shape is assumed to be the single-token shape with one entry per address.
2. Mobula `percentageOfTotalSupply` units, and the Mobula chain parameter names (the client tries the variants and remembers the one that works).
3. The `viem` package (`viem/accounts` `privateKeyToAccount().signTransaction`) was not installed in the build sandbox (network off); CI installs it and typechecks.
4. The 10 ms CPU limit of Workers Free: could not be measured locally. Use Workers Paid for the full cycle.
5. Live trading on mainnet (PancakeSwap V2 / WBNB pairs only). Paper mode is the default; test live with a very small `BUY_AMOUNT_BNB` first.
6. Wallets whose swaps are executed by a relayer / router contract (the wallet is not the transaction sender) may be missed by the monitor.

## SQD Portal (log archive of /scan with dates)

- `POST https://portal.sqd.dev/datasets/binance-mainnet/stream`, body `{type:"evm", fromBlock, toBlock, fields, logs:[{address, topic0, topic1, topic2, transactionLogs}]}`.
- The answer is one JSON line per block; blocks with a match plus the first and last block covered. It may end early: ask again from the last block + 1. `204` = above the newest block it has.
- Public endpoint: no key, shared, 20 requests per 10 s; `429` / `529` carry `Retry-After`. Keys (other portals) go in `x-api-key`. Request body limit 256 KiB.
- Checked against docs.sqd.dev in December 2026, **not** against the live service (the build environment has no network). `/selftest` probes it.

## Public backup RPC nodes

- `https://bsc-dataseed.bnbchain.org` (10,000 requests per 5 minutes, `eth_getLogs` disabled) and `https://bsc-rpc.publicnode.com`.
- Used only for balance, nonce, code and block reads the configured node did not answer. Not probed live from the build environment.
