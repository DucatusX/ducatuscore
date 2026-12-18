import { Transform } from 'stream';
import { MongoBound } from '../../../../models/base';
import { IEVMHistoryRow, IEVMTransactionTransformed } from '../types';
import { BaseEVMStateProvider } from './csp';

export class PopulateReceiptTransform extends Transform {
  private lastIndexed?: IEVMTransactionTransformed;

  constructor() {
    super({ objectMode: true });
  }

  async _transform(tx: MongoBound<IEVMHistoryRow>, _, done) {
    if (tx.metadataPending) return done(null, tx);
    // Indexed outputs for the same transaction are consecutive in this stream.
    const previous = tx.tokenAmount == null ? undefined : this.lastIndexed;
    if (previous && previous.txid === tx.txid && previous.blockHash === tx.blockHash) {
      tx.receipt = previous.receipt;
      tx.fee = previous.fee;
    } else {
      try {
        const EVM = new BaseEVMStateProvider(tx.chain);
        await EVM.populateReceipt(tx);
      } catch (e) {}
    }
    this.lastIndexed = tx.tokenAmount == null ? undefined : tx;
    this.push(tx);
    return done();
  }
}
