import { BaseEVMStateProvider } from '../../../providers/chain-state/evm/api/csp';

export class DUCXStateProvider extends BaseEVMStateProvider {
  constructor() {
    super('DUCX');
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
