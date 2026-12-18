import { BaseModule } from '..';
import { EVMBlockStorage } from '../../providers/chain-state/evm/models/block';
import { EVMVerificationPeer } from '../../providers/chain-state/evm/p2p/EVMVerificationPeer';
import { EVMP2pWorker } from '../../providers/chain-state/evm/p2p/p2p';
import { DUCXStateProvider } from './api/csp';
import { DucxRoutes } from './api/ducx-routes';
import { TokenTransferIndexer } from './transferIndexer';

export default class DUCXModule extends BaseModule {
  constructor(services: BaseModule['ducatuscoreServices']) {
    super(services);
    services.P2P.register('DUCX', EVMP2pWorker);
    const provider = new DUCXStateProvider();
    services.CSP.registerService('DUCX', provider);
    services.Api.app.use(DucxRoutes);
    services.Verification.register('DUCX', EVMVerificationPeer);
    const mainnet = services.Config.get().chains.DUCX?.mainnet;
    if (mainnet && !mainnet.disabled) {
      const getWeb3 = async () => (await provider.getWeb3('mainnet')).web3;
      this.internalServices.push(
        new TokenTransferIndexer(
          services.Storage,
          getWeb3,
          EVMBlockStorage.events,
          provider.config.mainnet.syncStartHeight
        )
      );
    }
  }
}
