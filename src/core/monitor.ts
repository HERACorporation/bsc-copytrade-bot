import { addressToTopic } from '../chain/abi.ts';
import { BLOCK_MS, TRANSFER_TOPIC } from '../chain/constants.ts';
import type { Receipt, RpcTx } from '../chain/rpc.ts';
import { all, stmt } from '../db.ts';
import type { D1Stmt } from '../types.ts';
import { note, type Ctx } from './ctx.ts';
import { classifyTx, type Flow } from './classify.ts';
import { ledgerBuyStmt } from './walletHygiene.ts';

const CONFIRMATIONS = 1; // blocks to wait before reading (BSC finalises within a couple of blocks)
const MAX_RANGE = 1000; // blocks per run (about 7.5 minutes); a longer outage is skipped, old buys are stale anyway
const MAX_TX_PER_RUN = 25; // transactions looked at per run
const RECEIPT_GRACE_MS = 3 * 60_000; // a receipt that is still missing after this long is given up on

export interface MonitorResult {
  fromBlock: number;
  toBlock: number;
  transactions: number;
  buys: number;
  sells: number;
}

/**
 * Watches the blockchain for what watched wallets do. One eth_getLogs call (two filters, one HTTP request)
 * returns every ERC-20 Transfer to or from a watched wallet; the receipts of those transactions show whether
 * it was a swap. Buys become "pending" signals, sells of the token a position was opened on are counted
 * towards the exit rule "leader sold".
 */
export async function monitorWallets(ctx: Ctx): Promise<MonitorResult | null> {
  const rpc = ctx.rpc;
  if (!rpc) {
    note(ctx, 'BSC_RPC_URL is not set: wallet monitoring is off');
    return null;
  }
  // Buys are copied only from the followed wallets (manual mode: the chosen ones). Whoever an open position was copied
  // from stays watched for his sale, even when he is no longer followed.
  const f = ctx.cfg.filters;
  const watchRows = ctx.cfg.manual === null ? await all<{ address: string; source: string; hyg_state: string | null }>(ctx.db, `SELECT address, source, hyg_state FROM wallets WHERE status = 'watching'`) : [];
  const followed = ctx.cfg.manual ?? watchRows.map((r) => r.address);
  // Wallets in quarantine (their tokens are not judged yet, see walletHygiene.ts) are watched and their buys are noted, but not copied.
  const quarantined = new Set(
    f.WALLET_TOKEN_CHECK > 0 && f.WALLET_TOKEN_REQUIRE_PROOF > 0 ? watchRows.filter((r) => r.hyg_state === 'pending' && r.source !== 'manual').map((r) => r.address) : [],
  );
  const leaders = await all<{ leader: string }>(ctx.db, `SELECT DISTINCT leader FROM positions WHERE status IN ('opening', 'open')`);
  const copied = new Set(followed);
  const wallets = [...new Set([...followed, ...leaders.map((r) => r.leader)])];
  const head = await rpc.blockNumber();
  const latest = head - CONFIRMATIONS;
  const cursor = ctx.kv.num('monitor:block', 0);
  const result: MonitorResult = { fromBlock: 0, toBlock: latest, transactions: 0, buys: 0, sells: 0 };

  if (cursor > latest) {
    // The node answered with an older head than we already processed (fail-over to a slower node): wait,
    // never move the cursor backwards (that would count the same sells twice). A huge gap = wrong network.
    if (cursor - latest > MAX_RANGE) {
      note(ctx, `RPC head ${latest} is far behind the saved cursor ${cursor}: cursor reset`);
      ctx.kv.set('monitor:block', String(latest));
    }
    return result;
  }
  if (wallets.length === 0 || cursor === 0) {
    ctx.kv.set('monitor:block', String(latest)); // nothing to read yet: start from now
    return result;
  }
  let from = cursor + 1;
  if (from > latest) return result;
  if (latest - from + 1 > MAX_RANGE) {
    note(ctx, `monitor was behind by ${latest - from + 1} blocks, older blocks skipped`);
    from = latest - MAX_RANGE + 1;
  }
  result.fromBlock = from;

  const topics = wallets.map(addressToTopic);
  const [incoming, outgoing] = await rpc.getLogsBatch([
    { fromBlock: from, toBlock: latest, topics: [TRANSFER_TOPIC, null, topics] },
    { fromBlock: from, toBlock: latest, topics: [TRANSFER_TOPIC, topics, null] },
  ]);
  if (!incoming || !outgoing) throw new Error('eth_getLogs failed (the range is read again on the next run)');

  const blockOfTx = new Map<string, number>();
  for (const log of [...incoming, ...outgoing]) {
    if (log.removed || log.topics.length !== 3) continue; // ERC-20 transfers only
    blockOfTx.set(log.transactionHash, Number(BigInt(log.blockNumber)));
  }
  let ordered = [...blockOfTx.entries()].sort((a, b) => a[1] - b[1]);
  let processedTo = latest;
  if (ordered.length > MAX_TX_PER_RUN) {
    // cut at a block boundary so that no transaction of a block is left behind
    const boundary = ordered[MAX_TX_PER_RUN - 1]![1];
    ordered = ordered.filter(([, block]) => block <= boundary);
    processedTo = boundary;
  }
  result.transactions = ordered.length;

  const flows: Flow[] = [];
  if (ordered.length > 0) {
    const hashes = ordered.map(([hash]) => hash);
    const answers = await rpc.batch<RpcTx | Receipt>([
      ...hashes.map((hash) => ({ method: 'eth_getTransactionByHash', params: [hash] })),
      ...hashes.map((hash) => ({ method: 'eth_getTransactionReceipt', params: [hash] })),
    ]);
    const walletSet = new Set(wallets);
    for (let i = 0; i < ordered.length; i++) {
      const [, block] = ordered[i]!;
      const tx = (answers[i] ?? null) as RpcTx | null;
      const receipt = (answers[hashes.length + i] ?? null) as Receipt | null;
      if (!receipt) {
        const age = (head - block) * BLOCK_MS; // how old the block is
        if (age < RECEIPT_GRACE_MS) {
          // the node does not have it yet: stop here and read this block again on the next run
          processedTo = Math.min(processedTo, block - 1);
          break;
        }
        continue;
      }
      flows.push(...classifyTx(walletSet, tx, receipt));
    }
    processedTo = Math.max(processedTo, cursor);
  }

  const statements: D1Stmt[] = [];
  for (const flow of flows) {
    if (flow.block > processedTo) continue; // will be read again next run
    const boughtAt = ctx.now - (head - flow.block) * BLOCK_MS;
    if (flow.kind === 'buy') {
      if (!copied.has(flow.wallet)) continue;
      result.buys += 1;
      // the token joins the wallet's history, whether or not the buy is copied (the hygiene job judges the tokens later)
      if (f.WALLET_TOKEN_CHECK > 0) statements.push(ledgerBuyStmt(ctx, flow.wallet, flow.token, boughtAt));
      if (quarantined.has(flow.wallet)) continue;
      statements.push(
        stmt(
          ctx.db,
          `INSERT OR IGNORE INTO signals (wallet, token, tx_hash, block, bought_at, leader_amount, spent_bnb, spent_stable_usd, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
          flow.wallet, flow.token, flow.tx, flow.block, boughtAt, flow.amount.toString(), flow.bnb, flow.stableUsd, ctx.now,
        ),
      );
    } else {
      result.sells += 1;
      statements.push(
        // the share of the leader's position that has been sold, relative to what he bought
        stmt(
          ctx.db,
          `UPDATE positions SET leader_sold_fraction = MIN(1.0, leader_sold_fraction + ? / CAST(leader_amount AS REAL))
           WHERE leader = ? AND token = ? AND status IN ('opening', 'open') AND leader_amount IS NOT NULL AND CAST(leader_amount AS REAL) > 0`,
          Number(flow.amount), flow.wallet, flow.token,
        ),
        // a signal that was not evaluated yet is no longer worth following
        stmt(
          ctx.db,
          `UPDATE signals SET state = 'skipped', reasons = '["leader already sold the token"]', evaluated_at = ?
           WHERE wallet = ? AND token = ? AND state = 'pending'`,
          ctx.now, flow.wallet, flow.token,
        ),
      );
    }
  }
  // The cursor moves in the same transaction as the effects of the blocks it covers, so a failure can never
  // apply the same sell twice.
  statements.push(
    stmt(
      ctx.db,
      `INSERT INTO kv (key, value, updated_at) VALUES ('monitor:block', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      String(processedTo), ctx.now,
    ),
  );
  await ctx.db.batch(statements);
  ctx.kv.set('monitor:block', String(processedTo));
  return result;
}
