import { createHash } from 'crypto';
import { pipeline, Readable } from 'stream';
import Web3 from 'web3';
import logger from '../../../logger';
import { BaseEVMStateProvider } from '../../../providers/chain-state/evm/api/csp';
import { PopulateReceiptTransform } from '../../../providers/chain-state/evm/api/populateReceiptTransform';
import { EVMListTransactionsStream } from '../../../providers/chain-state/evm/api/transform';
import { Storage } from '../../../services/storage';
import { StreamWalletTransactionsParams, WalletCheckParams } from '../../../types/namespaces/ChainStateProvider';
import { addressKey, canonical, indexedRange, TransferRange } from '../tokenTransfers';
import { tokenHistory } from './tokenHistory';

export class DUCXStateProvider extends BaseEVMStateProvider {
  constructor() {
    super('DUCX');
  }

  // Never cache a partial backfill. Appending new blocks can reuse the confirmed
  // history, but a reorg, a deeper backfill or an address import must invalidate it.
  private revision(range: TransferRange | undefined, addresses: string[]) {
    const floor = Math.max(1, this.config.mainnet.syncStartHeight || 0);
    if (!range || range.first > floor) return;
    return (
      createHash('sha256')
        // Older versions collapsed multisends between owned addresses into one output.
        .update('token-history-v4:')
        .update(JSON.stringify([range.revision, range.first, addresses.map(addressKey).sort()]))
        .digest('hex')
    );
  }

  async walletCheck(
    params: WalletCheckParams
  ): Promise<{ sum: number; lastAddress?: string; tokenHistoryRevision?: string }> {
    const check = await super.walletCheck(params);
    if (params.network !== 'mainnet') return check;
    const addresses = (await this.getWalletAddresses(params.wallet)).map(row => row.address);
    const tokenHistoryRevision = this.revision(await indexedRange(Storage.db!), addresses);
    return { ...check, tokenHistoryRevision };
  }

  private async *transactions(
    params: StreamWalletTransactionsParams,
    web3: Web3,
    addresses: string[],
    range?: TransferRange
  ) {
    const query = this.getWalletTransactionQuery(params);
    if (range) {
      const before = { blockHeight: { $gte: 0, $lt: range.first } };
      yield* this.legacyWalletTransactions(params, web3, { $and: [query, before] });
      const group = params.args.groupTokenTransfers === 'true';
      yield* tokenHistory(Storage.db!, range, addresses, params.args.tokenAddress, query, group);
    }
    // Transaction rows are written before the block is complete. Read the tip
    // after streaming older rows so a pending payment can confirm in the meantime.
    const tip = await this.getLocalTip(params);
    const confirmed = { $gt: range?.height ?? -1, $lte: tip?.height ?? -1 };
    const recent = { $or: [{ blockHeight: { $lt: 0 } }, { blockHeight: confirmed }] };
    yield* this.legacyWalletTransactions(params, web3, { $and: [query, recent] });
  }

  async streamWalletTransactions(params: StreamWalletTransactionsParams) {
    const token = params.args?.tokenAddress;
    if (params.network !== 'mainnet' || typeof token !== 'string' || !token) {
      return super.streamWalletTransactions(params);
    }
    const { res, wallet } = params;
    res.setHeader('Cache-Control', 'no-store');
    const range = await indexedRange(Storage.db!);
    const { web3 } = await this.getWeb3(params.network);
    const addresses = (await this.getWalletAddresses(wallet._id!)).map(row => row.address);
    const revision = this.revision(range, addresses);
    if (range && revision) {
      res.setHeader('X-Token-History-Revision', revision);
      // The wallet service can still have an older height cached. A missing
      // multisend leaves no transaction row that would reveal the gap.
      const tip = await this.getLocalTip(params);
      if (tip?.height === range.height && tip.hash === range.hash) {
        res.setHeader('X-Token-Indexed-Height', String(range.height));
      }
    }
    pipeline(
      Readable.from(this.transactions(params, web3, addresses, range)),
      new PopulateReceiptTransform(),
      new EVMListTransactionsStream(addresses, addressKey),
      async function* verifyBranch(rows: AsyncIterable<string>) {
        yield* rows;
        // Receipt lookups can outlive the event cursor. Recheck the original
        // anchor before the wallet service accepts and caches the response.
        if (range && !(await canonical(Storage.db!, range))) {
          throw new Error('DUCX branch changed during history read');
        }
      },
      res,
      err => {
        if (err) logger.error(`DUCX history stream failed: ${err}`);
      }
    );
  }

  async getSendMaxState(network: string, address: string) {
    const { web3 } = await this.getWeb3(network);
    const block = await web3.eth.getBlockNumber();
    const [nonce, balance] = await Promise.all([
      web3.eth.getTransactionCount(address, block),
      web3.eth.getBalance(address, block)
    ]);
    const pendingNonce = await web3.eth.getTransactionCount(address, 'pending');
    return { nonce, pendingNonce, balance };
  }
}

export const DUCX = new DUCXStateProvider();
