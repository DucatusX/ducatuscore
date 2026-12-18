import { LoggifyClass } from '../../../../decorators/Loggify';
import logger from '../../../../logger';
import { MongoBound } from '../../../../models/base';
import { BaseBlock } from '../../../../models/baseBlock';
import { EventStorage } from '../../../../models/events';
import { StorageService } from '../../../../services/storage';
import { IBlock } from '../../../../types/Block';
import { TransformOptions } from '../../../../types/TransformOptions';
import { IEVMBlock, IEVMTransaction } from '../types';
import { EVMTransactionStorage } from './transaction';

function isDucxMainnet(chain: string, network: string) {
  return chain === 'DUCX' && network === 'mainnet';
}

@LoggifyClass
export class EVMBlockModel extends BaseBlock<IEVMBlock> {
  constructor(storage?: StorageService) {
    super(storage);
  }

  async onConnect() {
    super.onConnect();
  }

  async addBlock(params: {
    block: IEVMBlock;
    transactions: IEVMTransaction[];
    parentChain?: string;
    forkHeight?: number;
    initialSyncComplete: boolean;
    chain: string;
    network: string;
  }) {
    // TODO: add skipReorg to config for development purposes
    const { block, chain, network } = params;

    let reorg = false;
    if (params.initialSyncComplete) {
      const headers = await this.validateLocatorHashes({ chain, network });
      if (headers.length) {
        const last = headers[headers.length - 1];
        reorg = await this.handleReorg({ block: last, chain, network });
      }

      reorg = reorg || (await this.handleReorg({ block, chain, network }));
    }

    if (reorg) {
      return Promise.reject('reorg');
    }
    return this.processBlock(params);
  }

  async processBlock(params: {
    block: IEVMBlock;
    transactions: IEVMTransaction[];
    parentChain?: string;
    forkHeight?: number;
    initialSyncComplete: boolean;
    chain: string;
    network: string;
  }) {
    const { chain, network, transactions, parentChain, forkHeight, initialSyncComplete } = params;
    const blockOp = await this.getBlockOp(params);
    const convertedBlock = { processed: params.block.processed, ...blockOp.updateOne.update.$set };
    const { height, timeNormalized, time } = convertedBlock;

    // Put in the transactions first
    await EVMTransactionStorage.batchImport({
      txs: transactions,
      blockHash: convertedBlock.hash,
      blockTime: new Date(time),
      blockTimeNormalized: new Date(timeNormalized),
      height,
      chain,
      network,
      parentChain,
      forkHeight,
      initialSyncComplete
    });

    const previousBlock = await this.collection.findOne({ hash: convertedBlock.previousBlockHash, chain, network });

    await this.collection.bulkWrite([blockOp]);
    if (previousBlock) {
      await this.collection.updateOne(
        { chain, network, hash: previousBlock.hash },
        { $set: { nextBlockHash: convertedBlock.hash } }
      );
      logger.debug('Updating previous block.nextBlockHash: %o', convertedBlock.hash);
    }

    if (initialSyncComplete) {
      EventStorage.signalBlock(convertedBlock);
    }

    await this.collection.updateOne({ hash: convertedBlock.hash, chain, network }, { $set: { processed: true } });
    if (isDucxMainnet(chain, network)) this.events.emit('ducxBlock');
  }

  async getBlockOp(params: { block: IEVMBlock; chain: string; network: string }) {
    const { block, chain, network } = params;
    const blockTime = block.time;
    const prevHash = block.previousBlockHash;

    const previousBlock = await this.collection.findOne({ hash: prevHash, chain, network });

    const timeNormalized = (() => {
      const prevTime = previousBlock ? new Date(previousBlock.timeNormalized) : null;
      if (prevTime && blockTime.getTime() <= prevTime.getTime()) {
        return new Date(prevTime.getTime() + 1);
      } else {
        return blockTime;
      }
    })();

    const height = block.height;
    logger.debug('Setting blockheight: %o', height);
    // The live worker reimports its current tip. Do not hide a completed DUCX
    // block from the transfer index while refreshing the same hash.
    const { processed, ...fields } = block;
    const update = isDucxMainnet(chain, network)
      ? { $set: { ...fields, timeNormalized }, $setOnInsert: { processed: false } }
      : { $set: { ...fields, processed, timeNormalized } };
    return {
      updateOne: {
        filter: {
          hash: block.hash,
          chain,
          network
        },
        update,
        upsert: true
      }
    };
  }

  // Transactions can be written before the block itself. A retry on a new fork
  // must remove those rows before the wallet's fallback decoder can use them.
  private async clearIncompleteFork(chain: string, network: string, block: IBlock) {
    const otherHash = { $type: 'string' as const, $ne: block.hash };
    await EVMTransactionStorage.collection.deleteMany({
      chain,
      network,
      blockHeight: block.height,
      blockHash: otherHash
    });
    await this.collection.deleteMany({ chain, network, processed: false, height: block.height, hash: otherHash });
  }

  async handleReorg(params: { block: IBlock; chain: string; network: string }): Promise<boolean> {
    const { block, chain, network } = params;
    const prevHash = block.previousBlockHash;
    const localTip = await this.getLocalTip(params);
    if (!localTip || localTip.hash === block.hash) return false;
    const ducxMainnet = isDucxMainnet(chain, network);
    if (localTip.hash === prevHash) {
      if (ducxMainnet && block.height === localTip.height + 1 && block.hash) {
        await this.clearIncompleteFork(chain, network, block);
      }
      return false;
    }
    if (localTip.height === 0) return false;

    const prevBlock = await this.collection.findOne({ chain, network, hash: prevHash });
    if (!prevBlock) {
      logger.error("Previous block isn't in the DB need to roll back until we have a block in common");
    }
    // A replacement block is imported immediately when its parent is known.
    // Removing that parent would leave a hole in the DUCX transfer index.
    const keepParent = ducxMainnet && prevBlock?.processed && prevBlock.height + 1 === block.height;
    const rollbackHeight = keepParent ? block.height : prevBlock?.height ?? localTip.height;
    logger.info(`Resetting tip to ${rollbackHeight - 1}`, { chain, network });
    const removeBlocks = () => this.collection.deleteMany({ chain, network, height: { $gte: rollbackHeight } });
    const removeTransactions = () =>
      EVMTransactionStorage.collection.deleteMany({ chain, network, blockHeight: { $gte: rollbackHeight } });
    if (ducxMainnet) {
      // The old tip triggers rollback on retry. Keep it until transaction cleanup succeeds.
      await removeTransactions();
      await removeBlocks();
    } else {
      await Promise.all([removeBlocks(), removeTransactions()]);
    }

    logger.debug('Removed data starting at blockHeight: %o', rollbackHeight);
    return !prevBlock;
  }

  _apiTransform(block: Partial<MongoBound<IEVMBlock>>, options?: TransformOptions): any {
    const transform = {
      _id: block._id,
      chain: block.chain,
      network: block.network,
      hash: block.hash,
      height: block.height,
      size: block.size,
      gasLimit: block.gasLimit,
      gasUsed: block.gasUsed,
      merkleRoot: block.merkleRoot,
      time: block.time,
      timeNormalized: block.timeNormalized,
      nonce: block.nonce,
      previousBlockHash: block.previousBlockHash,
      nextBlockHash: block.nextBlockHash,
      reward: block.reward,
      transactionCount: block.transactionCount,
      difficulty: block.difficulty,
      totalDifficulty: block.totalDifficulty
    };
    if (options && options.object) {
      return transform;
    }
    return JSON.stringify(transform);
  }

  async getBlockSyncGaps(params: { chain: string; network: string; startHeight?: number, endHeight?: number }): Promise<number[]> {
    const { chain, network, startHeight = 0, endHeight } = params;
    const self = this;
    return new Promise(async (resolve, reject) => {
      let timeout;
      try {
        const heightQuery = { $gte: startHeight };
        if (endHeight) {
          heightQuery['$lte'] = endHeight;
        }
        const stream = self.collection
          .find({
            chain,
            network,
            height: heightQuery
          })
          .sort({ chain: 1, network: 1, processed: 1, height: -1 }) // guarantee index use by using this sort
          .addCursorFlag('noCursorTimeout', true);

        let block = (await stream.next()) as IEVMBlock;
        const maxBlock = block;
        if (!maxBlock) {
          return resolve([]);
        }
        const maxHeight = maxBlock.height;
        let prevBlock: IEVMBlock | undefined;
        const outOfSync: number[] = [];
        timeout = setInterval(
          () =>
            logger.info(
              `${chain}:${network} Block verification progress: ${(
                ((maxHeight - block.height) / (maxHeight - startHeight)) *
                100
              ).toFixed(1)}%`
            ),
          1000 * 2
        );
        // we are descending in blockHeight as we iterate
        for (let syncHeight = maxHeight; syncHeight >= startHeight; syncHeight--) {
          if (!block || block.height !== syncHeight) {
            outOfSync.push(syncHeight);
          } else {
            // prevBlock should be the next block up in height
            if (prevBlock && !block.nextBlockHash && block.height === prevBlock.height - 1) {
              const res = await self.collection.updateOne(
                { chain, network, hash: block.hash },
                { $set: { nextBlockHash: prevBlock.hash } }
              );
              if (res.modifiedCount === 1) {
                block.nextBlockHash = prevBlock.hash;
              }
            }
            prevBlock = block;
            block = (await stream.next()) as IEVMBlock;
            while (block && prevBlock && block.height === prevBlock.height) { // uncaught reorg?
              logger.error('Conflicting blocks found at height %o. %o <-> %o', block.height, block.hash, prevBlock.hash);
              block = (await stream.next()) as IEVMBlock;
            }
          }
        }
        resolve(outOfSync.reverse()); // reverse order so that they are in ascending order
      } catch (err) {
        reject(err);
      } finally {
        clearTimeout(timeout);
      }
    });
  }
}

export let EVMBlockStorage = new EVMBlockModel();
