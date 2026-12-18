import { Db } from 'mongodb';
import { IEVMHistoryRow, IEVMTransaction } from '../../../providers/chain-state/evm/types';
import { IBlock } from '../../../types/Block';
import { addressKey, mainnet, TokenTransfer, TransferRange } from '../tokenTransfers';

interface Payment {
  from: string;
  to: string;
  tokenAmount: string;
}

function formatPayments(rows: Payment[], total: bigint, group: boolean) {
  if (!group || rows.length < 2) return rows;
  // Share the receipt, calldata and traces across every output of this transaction.
  const tokenOutputs = rows.map(row => ({ address: row.to, amount: row.tokenAmount }));
  return [{ ...rows[0], tokenAmount: total.toString(), tokenOutputs }];
}

// Net refunds against the same address pair before combining outputs by txid.
function walletPayments(events: TokenTransfer[], owned: Map<string, string>, group: boolean) {
  const payments = new Map<string, { wallet: string; external: string; amount: bigint }>();
  const moves: Payment[] = [];
  let net = BigInt(0);
  let moved = BigInt(0);
  for (const event of events) {
    const amount = BigInt(event.amount);
    const from = owned.get(event.from);
    const to = owned.get(event.to);
    if (from && to) {
      moves.push({ from, to, tokenAmount: event.amount });
      moved += amount;
      continue;
    }
    const wallet = from || to;
    if (!wallet) continue;
    const external = from ? event.to : event.from;
    const key = wallet + external;
    const payment = payments.get(key) || { wallet, external, amount: BigInt(0) };
    const delta = from ? -amount : amount;
    payment.amount += delta;
    net += delta;
    payments.set(key, payment);
  }

  if (net === BigInt(0)) return formatPayments(moves, moved, group);

  const outgoing = net < BigInt(0);
  const outputs = Array.from(payments.values()).filter(payment => payment.amount !== BigInt(0));
  // The mobile client keeps one direction per txid. Use the wallet delta
  // when credits and debits against different counterparties remain.
  const sameDirection = outputs.filter(payment => payment.amount < BigInt(0) === outgoing);
  if (sameDirection.length !== outputs.length) {
    // The net delta cannot be attributed to one of several independent counterparties.
    const wallet = sameDirection[0].wallet;
    return [
      { from: outgoing ? wallet : '', to: outgoing ? '' : wallet, tokenAmount: (outgoing ? -net : net).toString() }
    ];
  }
  const rows = outputs.map(({ wallet, external, amount }) => ({
    from: outgoing ? wallet : external,
    to: outgoing ? external : wallet,
    tokenAmount: (outgoing ? -amount : amount).toString()
  }));
  return formatPayments(rows, outgoing ? -net : net, group);
}

export async function* tokenHistory(
  db: Db,
  range: TransferRange,
  addresses: string[],
  token: string,
  query: any,
  group: boolean
): AsyncGenerator<IEVMHistoryRow> {
  const owned = new Map(addresses.map(address => [addressKey(address), address]));
  const participants = { $in: Array.from(owned.keys()) };
  const filter = {
    ...mainnet,
    token: addressKey(token),
    $or: [{ from: participants }, { to: participants }],
    blockHeight: { $gte: range.first, $lte: range.height },
    ...(query.$or && { $and: [{ $or: query.$or }] })
  };
  const cursor = db
    .collection<TokenTransfer>('tokenTransfers')
    .find(filter)
    .sort({ blockHeight: 1, transactionIndex: 1, logIndex: 1 });
  try {
    let next = await cursor.next();
    while (next) {
      // Join metadata in bounded batches without splitting a transaction across pages.
      const groups = new Map<string, TokenTransfer[]>();
      const heights = new Set<number>();
      while (next && (groups.size < 100 || groups.has(next.txid))) {
        const events = groups.get(next.txid) || [];
        heights.add(next.blockHeight);
        events.push(next);
        groups.set(next.txid, events);
        next = await cursor.next();
      }
      // Verify the event against processed blocks independently of the
      // transaction collection, which can contain stale or missing records.
      const [transactions, blocks] = await Promise.all([
        db.collection<IEVMTransaction>('transactions')
          .find({ ...mainnet, txid: { $in: Array.from(groups.keys()) } })
          .toArray(),
        db.collection<IBlock>('blocks')
          .find({ ...mainnet, processed: true, height: { $in: Array.from(heights) } })
          .project({ height: 1, hash: 1, timeNormalized: 1, time: 1 })
          .toArray()
      ]);
      const byHeight = new Map(blocks.map(block => [block.height, block]));
      if (byHeight.size !== heights.size || blocks.length !== byHeight.size) {
        throw new Error('Missing or ambiguous DUCX blocks during history read');
      }
      const indexed = new Map(transactions.map(tx => [tx.txid + ':' + tx.blockHash, tx]));
      for (const [txid, events] of groups) {
        const canonical = events.filter(event => byHeight.get(event.blockHeight)?.hash === event.blockHash);
        if (!canonical.length) continue;
        const { blockHash, blockHeight } = canonical[0];
        const block = byHeight.get(blockHeight)!;
        const candidate = indexed.get(txid + ':' + blockHash);
        const tx = candidate?.blockHeight === blockHeight ? candidate : undefined;
        const blockTimeNormalized = tx?.blockTimeNormalized || block.timeNormalized || block.time;
        if (!blockTimeNormalized) throw new Error(`Missing DUCX block time at ${blockHeight}`);
        const dates = query.blockTimeNormalized;
        if (dates?.$gte && blockTimeNormalized < dates.$gte) continue;
        if (dates?.$lt && blockTimeNormalized >= dates.$lt) continue;
        for (const payment of walletPayments(canonical, owned, group)) {
          if (tx) {
            yield { ...tx, blockTimeNormalized, initialFrom: tx.from, ...payment };
          } else {
            yield { ...mainnet, txid, blockHash, blockHeight, blockTimeNormalized, metadataPending: true, ...payment };
          }
        }
      }
    }
  } finally {
    await cursor.close();
  }
}
