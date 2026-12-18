import { Transform } from 'stream';
import { MongoBound } from '../../../../models/base';
import { IEVMHistoryRow } from '../types';

export class EVMListTransactionsStream extends Transform {
  private readonly walletAddresses: Set<string>;

  constructor(addresses: string[], private normalize: (address: string) => string = address => address) {
    super({ objectMode: true });
    this.walletAddresses = new Set(addresses.map(address => normalize(address)));
  }

  _transform(transaction: MongoBound<IEVMHistoryRow>, _, done) {
    const sending = this.walletAddresses.has(this.normalize(transaction.from));
    const receiving = this.walletAddresses.has(this.normalize(transaction.to));
    if (!sending && !receiving) return done();

    const category = sending ? (receiving ? 'move' : 'send') : 'receive';
    let satoshis = transaction.tokenAmount ?? transaction.value;
    if (category === 'send') {
      satoshis = transaction.tokenAmount != null ? '-' + transaction.tokenAmount : -Number(transaction.value);
    }
    const row = {
      id: transaction._id,
      txid: transaction.txid,
      metadataPending: transaction.metadataPending,
      fee: transaction.fee,
      category,
      tokenOutputs: transaction.tokenOutputs,
      satoshis,
      height: transaction.blockHeight,
      from: transaction.from,
      initialFrom: transaction.metadataPending ? undefined : transaction.initialFrom || transaction.from,
      gasPrice: transaction.gasPrice,
      gasLimit: transaction.gasLimit,
      receipt: transaction.receipt,
      address: transaction.to,
      blockTime: transaction.blockTimeNormalized,
      abiType: transaction.abiType,
      error: transaction.error,
      internal: transaction.internal,
      calls: transaction.calls,
      network: transaction.network,
      chain: transaction.chain,
      data: transaction.data ? transaction.data.toString() : '',
      nonce: transaction.nonce
    };
    return done(null, JSON.stringify(row) + '\n');
  }
}
