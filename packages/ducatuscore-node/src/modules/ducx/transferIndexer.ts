import { EventEmitter } from 'events';
import { Db, ObjectId } from 'mongodb';
import { isDeepStrictEqual } from 'util';
import Web3 from 'web3';
import logger from '../../logger';
import { StorageService } from '../../services/storage';
import { exponentialBackoff } from '../../utils/retry';
import {
  Anchor,
  canonical,
  decodeTransfer,
  mainnet,
  stateId,
  TokenTransfer,
  TransferRange,
  TransferState,
  transferTopic
} from './tokenTransfers';

const maxRange = 1000;
const leaseMs = 60000;

async function rpc<T>(request: Promise<T>, signal?: AbortSignal) {
  let timer: NodeJS.Timeout | undefined;
  let cancel: () => void;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('DUCX log RPC timed out')), 15000);
    cancel = () => reject(new Error('DUCX scan stopped'));
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', cancel!);
  }
}

async function ensureIndexes(db: Db) {
  const transfers = db.collection('tokenTransfers');
  await transfers.createIndex({ chain: 1, network: 1, txid: 1, logIndex: 1 }, { unique: true });
  await transfers.createIndex({ chain: 1, network: 1, blockHeight: 1 });
  for (const field of ['from', 'to']) {
    await transfers.createIndex({
      chain: 1,
      network: 1,
      token: 1,
      [field]: 1,
      blockHeight: 1,
      transactionIndex: 1,
      logIndex: 1
    });
  }
}

async function persist(db: Db, transfers: TokenTransfer[], generation: number, fromBlock: number, toBlock: number) {
  // The process may pause after renewing its lease. Fence both cleanup and
  // upserts against writes from its successor, including during a reorg.
  // $not also admits entries created before generations were introduced.
  const writable = { ...mainnet, generation: { $not: { $gt: generation } } };
  const collection = db.collection('tokenTransfers');
  await collection.deleteMany({ ...writable, blockHeight: { $gte: fromBlock, $lte: toBlock } });
  if (!transfers.length) return;
  const updates = transfers.map(transfer => ({
    updateOne: {
      filter: { ...writable, txid: transfer.txid, logIndex: transfer.logIndex },
      update: { $set: { ...transfer, generation } },
      upsert: true
    }
  }));
  await collection.bulkWrite(updates);
  const keys = new Set<string>();
  for (const { from, to, token } of transfers) {
    for (const address of [from, to]) {
      keys.add(`getBalanceForAddress-DUCX-mainnet-${address}-${token}`);
    }
  }
  await db
    .collection('cache')
    .updateMany({ key: { $in: Array.from(keys) }, wallet: null }, { $set: { expireTime: 0 } });
}

async function readBatch(db: Db, web3: Web3, fromBlock: number, toBlock: number, signal?: AbortSignal) {
  const blocks = await db
    .collection('blocks')
    .find({ ...mainnet, processed: true, height: { $gte: fromBlock, $lte: toBlock } })
    .project({ height: 1, hash: 1 })
    .toArray();
  const hashes = new Map<number, string>(blocks.map(block => [block.height, block.hash]));
  if (hashes.size !== toBlock - fromBlock + 1 || blocks.length !== hashes.size) {
    throw new Error(`Waiting for contiguous DUCX blocks ${fromBlock}-${toBlock}`);
  }
  // The RPC can catch up between an empty log response and a subsequent
  // block lookup, or change forks during the query. Verify both boundaries.
  const checkTip = async () => {
    const end = await rpc(web3.eth.getBlock(toBlock, false), signal);
    if (!end || end.hash !== hashes.get(toBlock)) throw new Error(`DUCX RPC block mismatch at ${toBlock}`);
    return end;
  };
  await checkTip();
  const logs = await rpc(web3.eth.getPastLogs({ fromBlock, toBlock, topics: [transferTopic] }), signal);
  if (!Array.isArray(logs)) throw new Error('Invalid DUCX log response');
  const end = await checkTip();
  const transfers = new Map<string, TokenTransfer>();
  for (const log of logs) {
    const transfer = decodeTransfer(log);
    if (!transfer) continue;
    if (!transfer.blockHash || hashes.get(transfer.blockHeight) !== transfer.blockHash) {
      throw new Error(`DUCX log block mismatch at ${transfer.blockHeight}`);
    }
    // Match the unique index before any write so RPC ordering cannot decide the amount.
    const key = transfer.txid + ':' + transfer.logIndex;
    const previous = transfers.get(key);
    if (previous && !isDeepStrictEqual(previous, transfer)) {
      throw new Error(`Conflicting DUCX transfer logs for ${key}`);
    }
    transfers.set(key, transfer);
  }
  return { transfers: Array.from(transfers.values()), anchor: { height: toBlock, hash: end.hash } };
}

async function rewind(db: Db, range: TransferRange, owner: string) {
  let restored: TransferRange | undefined;
  for (const anchor of range.anchors) {
    if (await canonical(db, anchor)) {
      restored = {
        ...anchor,
        first: range.first,
        revision: new ObjectId().toHexString(),
        anchors: range.anchors.filter(a => a.height < anchor.height)
      };
      break;
    }
  }
  // A removed payment may never be replaced. Invalidate token balances
  // before publishing the rewind, even if the new tip has no events.
  await db.collection('cache').updateMany(
    { key: /^getBalanceForAddress-DUCX-mainnet-0x[0-9a-f]{40}-/, wallet: null, expireTime: { $gt: 0 } },
    { $set: { expireTime: 0 } }
  );
  const update = restored ? { $set: { range: restored } } : { $unset: { range: '' } };
  const result = await db.collection('tokenTransferState').updateOne({ _id: stateId, owner }, update);
  if (!result.matchedCount) throw new Error('Lost DUCX index lease during rewind');
  return restored;
}

function extend(range: TransferRange | undefined, first: number, anchor: Anchor): TransferRange {
  if (range && first < range.first) {
    return { ...range, first, anchors: [...range.anchors, anchor].slice(0, 32) };
  }
  const previous = range ? [{ height: range.height, hash: range.hash }, ...range.anchors] : [];
  return {
    ...anchor,
    first: range?.first ?? first,
    revision: range?.revision || new ObjectId().toHexString(),
    anchors: previous.slice(0, 32)
  };
}

export class TokenTransferIndexer {
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;
  private active?: Promise<void>;
  private failures = 0;
  private pending = false;
  private initialized?: Db;
  private sizes = { live: maxRange, archive: maxRange };
  private archiveRetryAt = 0;
  private archiveFailures = 0;

  constructor(
    private storage: StorageService,
    private getWeb3: () => Promise<Web3>,
    private events: EventEmitter,
    private startHeight = 0
  ) {}

  async start() {
    if (this.controller) return;
    this.controller = new AbortController();
    this.events.on('ducxBlock', this.wake);
    this.active = this.run(this.controller.signal);
  }

  async stop() {
    this.events.removeListener('ducxBlock', this.wake);
    if (this.timer) clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = undefined;
    this.timer = undefined;
    await this.active;
  }

  private wake = () => {
    if (!this.controller || this.failures) return;
    if (!this.timer) {
      this.pending = true;
      return;
    }
    clearTimeout(this.timer);
    this.active = this.run(this.controller.signal);
  };

  private async run(signal: AbortSignal) {
    this.timer = undefined;
    this.pending = false;
    let delay = 5000;
    try {
      const stats = await this.scan(signal);
      this.failures = 0;
      if (stats.batches) logger.info(`DUCX transfer scan complete: ${JSON.stringify(stats)}`);
      const retryIn = this.archiveRetryAt - Date.now();
      if (retryIn > 0) delay = Math.min(delay, retryIn);
      if (this.pending) delay = 0;
    } catch (error) {
      if (signal.aborted) return;
      delay = exponentialBackoff(this.failures++, { maxMs: 30000 });
      logger.error(`DUCX transfer scan failed, retrying in ${delay}ms: ${String(error)}`);
    }
    if (!signal.aborted) {
      this.timer = setTimeout(() => {
        this.active = this.run(signal);
      }, delay).unref();
    }
  }

  private nextBatch(range: TransferRange | undefined, tip: number, floor: number, preferArchive: boolean) {
    const canBackfill = !range || (range.first > floor && Date.now() >= this.archiveRetryAt);
    const archiveTurn = preferArchive && canBackfill;
    if (range && tip > range.height && !archiveTurn) {
      const fromBlock = range.height + 1;
      const toBlock = Math.min(tip, fromBlock + this.sizes.live - 1);
      return { fromBlock, toBlock, direction: 'live' as const };
    }
    if (!canBackfill) return;
    const toBlock = range ? range.first - 1 : tip;
    const fromBlock = Math.max(floor, toBlock - this.sizes.archive + 1);
    return { fromBlock, toBlock, direction: 'archive' as const };
  }

  async scan(signal?: AbortSignal) {
    const db = this.storage.db!;
    const states = db.collection<TransferState>('tokenTransferState');
    if (this.initialized !== db) {
      await ensureIndexes(db);
      await states.updateOne({ _id: stateId }, { $setOnInsert: { expires: 0 } }, { upsert: true });
      this.initialized = db;
    }
    const stats = { batches: 0, events: 0 };
    const owner = new ObjectId().toHexString();
    const lock = await states.findOneAndUpdate(
      { _id: stateId, expires: { $lte: Date.now() } },
      { $inc: { generation: 1 }, $set: { owner, expires: Date.now() + leaseMs } },
      { returnOriginal: false }
    );
    if (!lock.value) return stats;
    const filter = { _id: stateId, owner };
    let range = lock.value.range;
    let preferArchive = false;
    let web3: Web3 | undefined;
    // Genesis cannot contain transaction logs.
    const floor = Math.max(1, this.startHeight);
    try {
      while (!signal?.aborted) {
        const tip = await db
          .collection('blocks')
          .findOne({ ...mainnet, processed: true }, { sort: { height: -1 }, projection: { height: 1 } });
        if (range && !(await canonical(db, range))) range = await rewind(db, range, owner);
        if (!tip || tip.height < floor) break;
        const bounds = this.nextBatch(range, tip.height, floor, preferArchive);
        if (!bounds) break;
        if (!web3) {
          web3 = await rpc(this.getWeb3(), signal);
          if ((await rpc(web3.eth.getChainId(), signal)) !== 26483) throw new Error('Expected DUCX mainnet');
        }
        const { fromBlock, toBlock, direction } = bounds;
        const count = toBlock - fromBlock + 1;
        let batch: Awaited<ReturnType<typeof readBatch>>;
        try {
          batch = await readBatch(db, web3, fromBlock, toBlock, signal);
        } catch (err) {
          if (signal?.aborted) throw err;
          if (count > 1) {
            this.sizes[direction] = Math.floor(count / 2);
            preferArchive = false;
            continue;
          }
          // Only a running indexer can schedule another attempt. A one-off
          // scan still reports the error to its caller.
          if (!this.controller || !range || direction !== 'archive') throw err;
          const delay = exponentialBackoff(this.archiveFailures++, { maxMs: 30000 });
          this.archiveRetryAt = Date.now() + delay;
          logger.error(`DUCX archive block ${fromBlock} failed, retrying in ${delay}ms: ${String(err)}`);
          continue;
        }
        if (signal?.aborted) break;
        const renewal = await states.updateOne(filter, { $set: { expires: Date.now() + leaseMs } });
        if (!renewal.matchedCount) break;
        await persist(db, batch.transfers, lock.value.generation, fromBlock, toBlock);
        // A reorg can replace the old tip before we read the next batch. Its end
        // can already be canonical on the new fork while the prefix is obsolete.
        if (range && !(await canonical(db, range))) continue;
        if (!(await canonical(db, batch.anchor))) throw new Error('DUCX branch changed during scan');
        const next = extend(range, fromBlock, batch.anchor);
        const saved = await states.updateOne(filter, { $set: { range: next, expires: Date.now() + leaseMs } });
        if (!saved.matchedCount) throw new Error('Lost DUCX index lease');
        // A busy chain can advance during every RPC call. Give the archive
        // a turn after each successful forward batch so it still completes.
        preferArchive = direction === 'live';
        if (direction === 'archive') {
          this.archiveRetryAt = 0;
          this.archiveFailures = 0;
        }
        range = next;
        stats.batches++;
        stats.events += batch.transfers.length;
        if (stats.batches % 100 === 0)
          logger.info(`DUCX transfers indexed from ${range.first} through ${range.height}`);
        if (count === this.sizes[direction]) this.sizes[direction] = Math.min(maxRange, count * 2);
      }
      return stats;
    } finally {
      await states.updateOne(filter, { $unset: { owner: '' }, $set: { expires: 0 } });
    }
  }
}
