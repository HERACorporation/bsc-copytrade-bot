import type { Rpc } from '../chain/rpc.ts';
import type { Filters } from '../config.ts';
import { chunk, lc } from '../util.ts';

// DexTrading's cards say how a wallet traded, but not what the address is. Three cheap RPC reads (one HTTP request for
// a whole batch of wallets) catch what a card cannot:
//   - the address is a smart contract (a bot, router or relayer, not a person: it also cannot be followed through its transfers)
//   - it has sent only a handful of transactions (a fresh or throwaway wallet, the usual shape of an insider / scam wallet)
//   - it has sent tens of thousands (bot scale: no person clicks that often)
//   - it holds no BNB at all (drained: it cannot even pay gas)

export interface WalletFacts {
  /** true = a smart contract. A plain account, or an account that delegates to code (EIP-7702, prefix 0xef0100), is false. */
  isContract: boolean;
  txCount: number; // transactions sent from the address (its nonce)
  balanceBnb: number;
}

const EIP7702_DELEGATION = /^0xef0100[0-9a-f]{40}$/i;

export function isContractCode(code: string): boolean {
  if (code === '0x' || code === '0x0' || code === '') return false;
  return !EIP7702_DELEGATION.test(code);
}

/** Facts for each address; an address whose answer is missing or unreadable is null ("unknown", never a rejection). */
export async function readWalletFacts(rpc: Rpc, addresses: string[]): Promise<Map<string, WalletFacts | null>> {
  const out = new Map<string, WalletFacts | null>();
  for (const group of chunk([...new Set(addresses.map(lc))], 30)) {
    const calls = group.flatMap((address) => [
      { method: 'eth_getCode', params: [address, 'latest'] },
      { method: 'eth_getTransactionCount', params: [address, 'latest'] },
      { method: 'eth_getBalance', params: [address, 'latest'] },
    ]);
    const answers = await rpc.batch<string>(calls);
    group.forEach((address, i) => {
      const code = answers[i * 3];
      const nonce = answers[i * 3 + 1];
      const balance = answers[i * 3 + 2];
      if (typeof code !== 'string' || typeof nonce !== 'string' || typeof balance !== 'string') {
        out.set(address, null);
        return;
      }
      try {
        out.set(address, { isContract: isContractCode(code), txCount: Number(BigInt(nonce)), balanceBnb: Number(BigInt(balance)) / 1e18 });
      } catch {
        out.set(address, null);
      }
    });
  }
  return out;
}

/** Reasons to reject a wallet from what its address looks like on the chain (empty = it looks like a normal person's wallet). */
export function judgeWalletFacts(facts: WalletFacts, f: Filters): string[] {
  const reasons: string[] = [];
  if (facts.isContract) reasons.push('the address is a smart contract (a bot or router, not a person)');
  if (f.MIN_WALLET_TXS > 0 && facts.txCount < f.MIN_WALLET_TXS) reasons.push(`only ${facts.txCount} transactions ever sent (a new or throwaway wallet) < ${f.MIN_WALLET_TXS}`);
  if (f.MAX_WALLET_TXS > 0 && facts.txCount > f.MAX_WALLET_TXS) reasons.push(`${facts.txCount} transactions sent: bot scale (limit ${f.MAX_WALLET_TXS})`);
  if (f.MIN_WALLET_BNB > 0 && facts.balanceBnb < f.MIN_WALLET_BNB) reasons.push(`holds only ${facts.balanceBnb.toFixed(4)} BNB (drained wallet)`);
  return reasons;
}
