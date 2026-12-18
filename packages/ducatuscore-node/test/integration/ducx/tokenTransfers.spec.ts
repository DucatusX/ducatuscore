import { expect } from 'chai';
import { Db, ObjectId } from 'mongodb';
import sinon from 'sinon';
import { PassThrough, Readable } from 'stream';
import Web3 from 'web3';
import { Modules } from '../../../src/modules';
import { DUCX } from '../../../src/modules/ducx/api/csp';
import { indexedRange, mainnet, transferTopic } from '../../../src/modules/ducx/tokenTransfers';
import { TokenTransferIndexer } from '../../../src/modules/ducx/transferIndexer';
import { BaseEVMStateProvider } from '../../../src/providers/chain-state/evm/api/csp';
import { EVMBlockStorage } from '../../../src/providers/chain-state/evm/models/block';
import { EVMTransactionStorage } from '../../../src/providers/chain-state/evm/models/transaction';
import { EVMP2pWorker } from '../../../src/providers/chain-state/evm/p2p/p2p';
import { Storage } from '../../../src/services/storage';
import { StreamWalletTransactionsParams } from '../../../src/types/namespaces/ChainStateProvider';
import { intBeforeHelper } from '../../helpers/integration';

describe('DUCX ERC20 log index', function() {
  this.timeout(15000);
  const sandbox = sinon.createSandbox();
  const web3 = new Web3();
  const alice = '0x4aad4fde4b123456789012345676733386d43a6e';
  const bob = '0x00000000000000000000000000000000000000cd';
  const router = '0x00000000000000000000000000000000000000ff';
  const token = '0xc98983b0e68507efeba531e4714419cd271114a1';
  const other = '0x0000000000000000000000000000000000000012';
  const wallet = { ...mainnet, _id: new ObjectId(), singleAddress: true, name: 'test', pubKey: '', path: '' };
  const makeIndexer = () => new TokenTransferIndexer(Storage, async () => web3, EVMBlockStorage.events);
  let db: Db, original: Db, indexer: TokenTransferIndexer;
  let getLogs: sinon.SinonStub;
  let logs: ReturnType<typeof payment>[];
  const block = (height: number) => ({ ...mainnet, height, hash: 'block' + height, processed: true });
  const tx = (height: number) => ({
    ...mainnet,
    txid: 'tx' + height,
    blockHeight: height,
    blockHash: 'block' + height,
    transactionIndex: 0,
    blockTimeNormalized: new Date(height * 1000),
    from: bob,
    to: router,
    wallets: [],
    gasPrice: 1,
    fee: 100,
    data: Buffer.from('0xabcdefab'),
    receipt: { transactionHash: 'tx' + height, blockHash: 'block' + height, status: true }
  });

  function payment(
    height: number,
    logIndex = 0,
    amount = '117913481357722',
    from = router,
    to = alice,
    address = token
  ) {
    return {
      address,
      logIndex,
      blockNumber: height,
      blockHash: 'block' + height,
      transactionIndex: 0,
      transactionHash: 'tx' + height,
      topics: [transferTopic, Web3.utils.padLeft(from, 64), Web3.utils.padLeft(to, 64)],
      data: Web3.utils.padLeft(Web3.utils.toHex(amount), 64)
    };
  }

  async function history(tokenAddress = token, args = {}, setHeader = sandbox.stub()) {
    const rows: any[] = [];
    const res = Object.assign(new PassThrough(), { setHeader });
    const done = new Promise<void>((resolve, reject) => {
      res.on('data', data => rows.push(JSON.parse(data.toString())));
      res.on('end', resolve);
      res.on('error', reject);
    });
    await DUCX.streamWalletTransactions(({
      ...mainnet,
      wallet,
      res,
      args: { tokenAddress, ...args }
    } as unknown) as StreamWalletTransactionsParams);
    await done;
    return rows;
  }

  async function waitForHeight(height: number, edge: 'height' | 'first' = 'height') {
    const deadline = Date.now() + 5000;
    while ((await indexedRange(db))?.[edge] !== height && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect((await indexedRange(db))?.[edge]).to.equal(height);
  }

  before(intBeforeHelper);
  beforeEach(async () => {
    original = Storage.db!;
    db = Storage.client!.db('ducx_transfer_test_' + new ObjectId().toHexString());
    Storage.db = db;
    indexer = makeIndexer();
    logs = [payment(1)];
    sandbox.stub(BaseEVMStateProvider.prototype, 'getWeb3').resolves({ web3 });
    sandbox.stub(web3.eth, 'getChainId').resolves(26483);
    sandbox.stub(web3.eth, 'getBlock').callsFake(async height => ({ hash: 'block' + height }));
    getLogs = sandbox
      .stub(web3.eth, 'getPastLogs')
      .callsFake(async ({ fromBlock, toBlock }) =>
        logs.filter(log => log.blockNumber >= Number(fromBlock) && log.blockNumber <= Number(toBlock))
      );
    await db.collection('blocks').insertOne(block(1));
    await db.collection('transactions').insertOne(tx(1));
    await db.collection('walletaddresses').insertOne({ ...mainnet, address: alice, wallet: wallet._id });
  });
  afterEach(async () => {
    await Modules.stop();
    await indexer.stop();
    sandbox.restore();
    Storage.db = original;
    await db.dropDatabase();
  });

  it('scans all contracts by topic and isolates tokens, addresses and NFT transfers', async () => {
    const nft = payment(1, 4);
    nft.topics.push(nft.data);
    logs.push(payment(1, 1, '2'), payment(1, 2, '9', router, bob), payment(1, 3, '12', bob, alice, other), nft);
    logs.push({ ...payment(1, 5), data: '0x01' }, Object.assign(payment(1, 6), { removed: true }));
    const key = `getBalanceForAddress-DUCX-mainnet-${alice}-${other}`;
    await db.collection('cache').insertOne({ key, expireTime: 30000 });
    const result = await indexer.scan();
    expect(result.events).to.equal(4);
    expect(getLogs.firstCall.args[0]).to.deep.equal({ fromBlock: 1, toBlock: 1, topics: [transferTopic] });
    expect((await db.collection('cache').findOne({ key })).expireTime).to.equal(0);
    const rows = await history(Web3.utils.toChecksumAddress(token));
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ category: 'receive', satoshis: '117913481357724', address: alice, from: router });
    expect((await history(other))[0].satoshis).to.equal('12');
    expect(await history(bob)).to.deep.equal([]);
    expect(await history(token, { startBlock: 2 })).to.deep.equal([]);
    expect(await history(token, { startDate: new Date(5000).toISOString() })).to.deep.equal([]);
  });

  it('finds later imports without wallet tags and preserves large outgoing, self and refund amounts', async () => {
    await db.collection('walletaddresses').deleteMany({});
    await db.collection('blocks').insertMany([block(2), block(3)]);
    await db.collection('transactions').insertMany([tx(2), tx(3)]);
    logs = [
      payment(1, 0, '90071992547409931234', alice, bob),
      payment(2, 0, '5', alice, alice),
      payment(3, 0, '23', alice, router),
      payment(3, 1, '10', router, alice)
    ];
    await indexer.scan();
    expect(await history()).to.deep.equal([]);
    await DUCX.updateWallet({ ...mainnet, wallet, addresses: [Web3.utils.toChecksumAddress(alice)] });
    const rows = await history();
    expect(rows.map(row => [row.category, row.satoshis])).to.deep.equal([
      ['send', '-90071992547409931234'],
      ['move', '5'],
      ['send', '-13']
    ]);
  });

  it('uses logs once even when the transaction already has a decoded transfer and traces, retaining pending sends', async () => {
    const direct = {
      ...tx(1),
      from: router,
      to: token,
      wallets: [wallet._id],
      abiType: { type: 'ERC20', name: 'transfer', params: [{ value: alice }, { value: '99' }] },
      calls: [{ to: token }],
      internal: [{ action: { to: token } }]
    };
    await db.collection('transactions').replaceOne({ txid: 'tx1' }, direct);
    await db.collection('transactions').insertOne({
      ...direct,
      txid: 'pending',
      from: alice,
      blockHeight: -1,
      abiType: { ...direct.abiType, params: [{ value: bob }, { value: '10' }] }
    });
    await indexer.scan();
    const rows = await history(token, { startBlock: 1, includeMempool: true });
    expect(rows.map(row => row.txid).sort()).to.deep.equal(['pending', 'tx1']);
    expect(rows.find(row => row.txid === 'tx1').satoshis).to.equal('117913481357722');
    expect((await history(token, { startBlock: 1 })).map(row => row.txid)).to.deep.equal(['tx1']);
    const pending = await history(token, { startBlock: 2, includeMempool: true });
    expect(pending.map(row => row.txid)).to.deep.equal(['pending']);
  });

  it('counts a pending transfer once if it confirms between the two legacy history reads', async () => {
    await indexer.scan();
    const direct = {
      ...tx(2),
      to: token,
      wallets: [wallet._id],
      abiType: { type: 'ERC20', name: 'transfer', params: [{ value: alice }, { value: '99' }] }
    };
    const transactions = db.collection('transactions');
    await transactions.insertOne({ ...direct, blockHeight: -1, blockHash: undefined, receipt: undefined });
    const read = DUCX['legacyWalletTransactions'].bind(DUCX);
    const legacy = sandbox.stub(DUCX as any, 'legacyWalletTransactions').callThrough();
    legacy.onFirstCall().callsFake((...args: Parameters<typeof read>) => {
      const first = read(...args);
      async function* confirmAfterRead() {
        yield* first;
        await transactions.replaceOne({ txid: direct.txid }, direct);
        await db.collection('blocks').insertOne(block(2));
      }
      return Readable.from(confirmAfterRead());
    });
    const rows = await history(token, { startBlock: 1, includeMempool: true });
    const payments = rows.filter(row => row.txid === direct.txid);
    expect(payments.map(row => [row.height, row.satoshis])).to.deep.equal([[2, '99']]);
  });

  it('withholds cache coverage when the local tip advances ahead of the event index', async () => {
    await indexer.scan();
    await db.collection('blocks').insertOne(block(2));
    await db.collection('transactions').insertOne(tx(2));
    logs.push(payment(2));
    const headers = sandbox.stub();
    const ids = async () => (await history(token, {}, headers)).map(row => row.txid);
    expect(await ids()).to.deep.equal(['tx1']);
    expect(headers.calledWith('X-Token-Indexed-Height')).to.equal(false);
    const revision = (await DUCX.walletCheck({ ...mainnet, wallet: wallet._id })).tokenHistoryRevision;
    expect(headers.calledWith('X-Token-History-Revision', revision)).to.equal(true);

    await indexer.scan();
    headers.resetHistory();
    expect(await ids()).to.deep.equal(['tx1', 'tx2']);
    expect(headers.calledWith('X-Token-Indexed-Height', '2')).to.equal(true);
    expect(headers.calledWith('X-Token-History-Revision', revision)).to.equal(true);
  });

  it('only confirms a direct transfer after the block is processed, even before indexing starts', async () => {
    const direct = {
      ...tx(2),
      to: token,
      wallets: [wallet._id],
      abiType: { type: 'ERC20', name: 'transfer', params: [{ value: alice }, { value: '99' }] }
    };
    await db.collection('transactions').insertMany([
      direct,
      { ...direct, txid: 'pending', blockHeight: -1, blockHash: undefined, receipt: undefined }
    ]);
    const ids = async () => (await history(token, { includeMempool: true })).map(row => row.txid).sort();
    expect(await ids()).to.deep.equal(['pending']);
    await db.collection('blocks').insertOne({ ...block(2), processed: false });
    expect(await ids()).to.deep.equal(['pending']);
    await db.collection('blocks').updateOne({ height: 2 }, { $set: { processed: true } });
    expect(await ids()).to.deep.equal(['pending', 'tx2']);
  });

  it('keeps old and new direct transfers visible while filling a hole in the archive', async () => {
    const direct = (height: number) => ({
      ...tx(height),
      from: router,
      to: token,
      wallets: [wallet._id],
      abiType: { type: 'ERC20', name: 'transfer', params: [{ value: alice }, { value: '99' }] }
    });
    const check = () => DUCX.walletCheck({ ...mainnet, wallet: wallet._id });
    await db.collection('blocks').insertOne(block(3));
    await db.collection('transactions').replaceOne({ txid: 'tx1' }, direct(1));
    await db.collection('transactions').insertMany([tx(3), direct(4)]);
    logs.push(payment(3), payment(4));
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
    const interrupted = await indexer.scan().catch(e => e);
    expect(interrupted.message).to.contain('contiguous');
    expect(await indexedRange(db)).to.include({ first: 3, height: 3 });
    // The local chain has moved ahead while the archive is still incomplete.
    await db.collection('blocks').insertOne(block(4));
    expect((await check()).tokenHistoryRevision).to.equal(undefined);
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx1', 'tx3', 'tx4']);
    await db.collection('blocks').insertOne(block(2));
    await makeIndexer().scan();
    expect((await check()).tokenHistoryRevision).to.match(/^[a-f0-9]{64}$/);
    const rows = await history();
    expect(rows.map(row => row.txid)).to.deep.equal(['tx1', 'tx3', 'tx4']);
    expect(rows.every(row => row.satoshis === '117913481357722')).to.equal(true);
  });

  it('invalidates cached history when an earlier sync start uncovers old multisends', async () => {
    const check = () => DUCX.walletCheck({ ...mainnet, wallet: wallet._id });
    await db.collection('blocks').insertOne(block(2));
    await db.collection('transactions').insertOne(tx(2));
    logs.push(payment(2));
    const config = DUCX.config;
    sandbox.stub(DUCX, 'config').value({ ...config, mainnet: { ...config.mainnet, syncStartHeight: 2 } });
    await new TokenTransferIndexer(Storage, async () => web3, EVMBlockStorage.events, 2).scan();
    const before = (await check()).tokenHistoryRevision;
    expect(before).to.be.a('string');
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx2']);

    DUCX.config.mainnet.syncStartHeight = 1;
    expect((await check()).tokenHistoryRevision).to.equal(undefined);
    await indexer.scan();
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx1', 'tx2']);
    const after = (await check()).tokenHistoryRevision;
    expect(after).to.be.a('string').and.not.to.equal(before);
  });

  it('fails the history stream if a legacy cursor breaks after the indexed rows', async () => {
    await indexer.scan();
    const transactions = db.collection('transactions');
    const cursor = transactions.find({});
    sandbox.stub(cursor as any, '_next').callsFake(callback => callback(new Error('cursor interrupted')));
    sandbox.stub(EVMTransactionStorage, 'collection').get(() => transactions);
    const find = sandbox.stub(transactions, 'find').callThrough();
    find.onSecondCall().returns(cursor);
    const result = await history().catch(err => err);
    expect(result).to.be.an('error');
    expect(result.message).to.equal('cursor interrupted');
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
  });

  it('shows a canonical payment while transaction metadata is missing and restores details on retry', async () => {
    await indexer.scan();
    await db.collection('blocks').updateOne({}, { $set: { timeNormalized: new Date(1000) } });
    await db.collection('transactions').deleteOne({ txid: 'tx1' });
    const lookup = sandbox.stub(web3.eth, 'getTransactionReceipt').resolves(null);
    const rows = await history();
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({
      txid: 'tx1',
      category: 'receive',
      satoshis: '117913481357722',
      blockTime: new Date(1000).toISOString(),
      metadataPending: true
    });
    expect(rows[0].fee).to.equal(undefined);
    expect(lookup.called).to.equal(false);
    expect(await history(token, { startDate: new Date(2000).toISOString() })).to.deep.equal([]);
    await db.collection('transactions').insertOne(tx(1));
    const restored = await history();
    expect(restored).to.have.length(1);
    expect(restored[0].metadataPending).to.equal(undefined);
    expect(restored[0].fee).to.equal(100);
  });

  it('uses metadata from the matching block when a stale copy of a transaction exists', async () => {
    await indexer.scan();
    await db.collection('transactions').insertOne({ ...tx(1), blockHash: 'detached', fee: 999 });
    const rows = await history();
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ txid: 'tx1', fee: 100, satoshis: '117913481357722' });
  });

  it('never reconstructs an unmatched log from a detached block', async () => {
    await indexer.scan();
    await db.collection('transactions').deleteOne({ txid: 'tx1' });
    await db.collection('tokenTransfers').updateOne({}, { $set: { blockHash: 'detached' } });
    expect(await history()).to.deep.equal([]);
  });

  it('rejects incomplete or ambiguous block metadata before it can enter the history cache', async () => {
    const blocks = db.collection('blocks');
    await blocks.insertOne(block(2));
    await indexer.scan();
    await blocks.deleteOne({ height: 1 });
    expect((await history().catch(err => err)).message).to.contain('Missing or ambiguous');
    await blocks.insertMany([block(1), { ...block(1), hash: 'fork' }]);
    expect((await history().catch(err => err)).message).to.contain('Missing or ambiguous');
    await blocks.deleteOne({ hash: 'fork' });
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
  });

  it('preserves transaction boundaries and order across metadata batches', async () => {
    const heights = Array.from({ length: 101 }, (_, i) => i + 2);
    await db.collection('blocks').insertMany(heights.map(block));
    await db.collection('transactions').insertMany(heights.map(tx));
    logs.push(...heights.map(h => payment(h)), payment(100, 1, '1'));
    await indexer.scan();
    const rows = await history();
    expect(rows.map(row => row.height)).to.deep.equal([1, ...heights]);
    expect(rows[99].satoshis).to.equal('117913481357723');
    expect((await history(token, { startBlock: 100, endBlock: 101 })).map(row => row.height)).to.deep.equal([100, 101]);
  });

  it('shrinks rejected batches, prioritizes the live tip and resumes the archive without a gap', async () => {
    await db.collection('blocks').insertMany([block(2), block(3), block(4)]);
    getLogs.onFirstCall().rejects(new Error('range limit'));
    getLogs.onSecondCall().callsFake(async () => {
      await db.collection('blocks').insertOne(block(5));
      return [];
    });
    await indexer.scan();
    expect(getLogs.getCalls().map(call => [call.args[0].fromBlock, call.args[0].toBlock])).to.deep.equal([
      [1, 4],
      [3, 4],
      [5, 5],
      [1, 2]
    ]);
    expect(await indexedRange(db)).to.include({ first: 1, height: 5 });
    expect((await makeIndexer().scan()).batches).to.equal(0);
    expect(getLogs.callCount).to.equal(4);
  });

  it('indexes older payouts while new blocks arrive on every RPC query', async () => {
    await db.collection('blocks').insertMany(Array.from({ length: 1000 }, (_, i) => block(i + 2)));
    let tip = 1001;
    getLogs.callsFake(async ({ fromBlock }) => {
      if (getLogs.callCount <= 5) await db.collection('blocks').insertOne(block(++tip));
      return Number(fromBlock) === 1 ? logs : [];
    });
    await indexer.scan();
    expect(getLogs.secondCall.args[0].fromBlock).to.equal(1002);
    expect(getLogs.thirdCall.args[0].fromBlock).to.equal(1);
    expect(await indexedRange(db)).to.include({ first: 1, height: tip });
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
  });

  it('keeps new payouts current when the RPC cannot serve an older block', async () => {
    await db.collection('blocks').insertMany([block(2), block(3), block(4)]);
    let unavailable = true;
    getLogs.callsFake(async ({ fromBlock, toBlock }) => {
      if (unavailable && Number(fromBlock) <= 2) throw new Error('archive unavailable');
      return logs.filter(log => log.blockNumber >= Number(fromBlock) && log.blockNumber <= Number(toBlock));
    });
    await indexer.start();
    await waitForHeight(4);
    const heights = [5, 6, 7, 8, 9];
    logs.push(payment(9));
    await db.collection('transactions').insertOne(tx(9));
    await db.collection('blocks').insertMany(heights.map(block));
    EVMBlockStorage.events.emit('ducxBlock');
    await waitForHeight(9);
    expect((await indexedRange(db))!.first).to.equal(3);
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx9']);
    expect((await DUCX.walletCheck({ ...mainnet, wallet: wallet._id })).tokenHistoryRevision).to.equal(undefined);
    unavailable = false;
    await waitForHeight(1, 'first');
    expect((await DUCX.walletCheck({ ...mainnet, wallet: wallet._id })).tokenHistoryRevision).to.be.a('string');
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx1', 'tx9']);
  });

  it('never publishes partial writes and safely retries a lost reply after writing the events', async () => {
    const cache = db.collection('cache');
    const proto = Object.getPrototypeOf(cache);
    const update = sandbox.stub(proto, 'updateMany').rejects(new Error('interrupted'));
    const err = await indexer.scan().catch(error => error);
    expect(err.message).to.equal('interrupted');
    expect(await indexedRange(db)).to.equal(undefined);
    expect(await db.collection('tokenTransfers').countDocuments()).to.equal(1);
    update.restore();
    logs.push(payment(1));
    await makeIndexer().scan();
    expect(await db.collection('tokenTransfers').countDocuments()).to.equal(1);
    expect(await history()).to.have.length(1);
  });

  it('retries a malformed eth_getLogs response after restart instead of publishing an empty block', async () => {
    const rpc = new Web3();
    rpc.setProvider({
      sendAsync: (payload, callback) => callback(null, { id: Number(payload.id), jsonrpc: '2.0', result: '' })
    });
    getLogs.onFirstCall().callsFake(filter => rpc.eth.getPastLogs(filter));
    expect((await indexer.scan().catch(err => err)).message).to.contain('Invalid DUCX log response');
    expect(await indexedRange(db)).to.equal(undefined);
    expect((await makeIndexer().scan()).events).to.equal(1);
    expect((await history()).map(row => row.satoshis)).to.deep.equal(['117913481357722']);
  });

  it('rejects conflicting transfer logs and counts identical duplicates only once on retry', async () => {
    await indexer.scan();
    await db.collection('blocks').insertOne(block(2));
    await db.collection('transactions').insertOne(tx(2));
    logs = [payment(2), payment(2, 0, '999')];
    expect((await indexer.scan().catch(err => err)).message).to.contain('Conflicting DUCX transfer');
    expect((await indexedRange(db))!.height).to.equal(1);
    expect(await db.collection('tokenTransfers').countDocuments()).to.equal(1);
    logs = [payment(2), payment(2)];
    expect((await makeIndexer().scan()).events).to.equal(1);
    expect((await history()).map(row => row.satoshis)).to.deep.equal(['117913481357722', '117913481357722']);
  });

  it('rejects incorrect RPC networks, mismatched blocks and failed requests without advancing', async () => {
    (web3.eth.getChainId as sinon.SinonStub).onFirstCall().resolves(1);
    expect((await indexer.scan().catch(e => e)).message).to.contain('mainnet');
    expect(getLogs.called).to.equal(false);
    getLogs.onFirstCall().rejects(new Error('unavailable'));
    expect((await indexer.scan().catch(e => e)).message).to.equal('unavailable');
    (web3.eth.getBlock as sinon.SinonStub).onCall(1).resolves({ hash: 'wrong' });
    expect((await indexer.scan().catch(e => e)).message).to.contain('mismatch');
    logs[0].blockHash = 'stale';
    expect((await indexer.scan().catch(e => e)).message).to.contain('mismatch');
    expect(await indexedRange(db)).to.equal(undefined);
    logs = [payment(1)];
    await indexer.scan();
    expect(await history()).to.have.length(1);
  });

  it('does not publish an empty result if the RPC catches up right after returning logs', async () => {
    let behind = true;
    (web3.eth.getBlock as sinon.SinonStub).callsFake(async () => (behind ? null : block(1)));
    getLogs.callsFake(async () => {
      const result = behind ? [] : logs;
      behind = false;
      return result;
    });
    const first = await indexer.scan().catch(err => err);
    expect(first).to.be.an('error');
    expect(await indexedRange(db)).to.equal(undefined);
    behind = false;
    expect((await makeIndexer().scan()).events).to.equal(1);
    expect(await history()).to.have.length(1);
  });

  it('rejects empty logs when the RPC branch changes during the query', async () => {
    getLogs.callsFake(async () => {
      (web3.eth.getBlock as sinon.SinonStub).resolves({ hash: 'replacement' });
      return [];
    });
    expect((await indexer.scan().catch(err => err)).message).to.contain('mismatch');
    expect(await indexedRange(db)).to.equal(undefined);
  });

  it('expires detached balances when a reorg removes a transfer without a replacement', async () => {
    await indexer.scan();
    await db.collection('blocks').insertOne(block(2));
    logs = [payment(2)];
    await indexer.scan();
    const prefix = `getBalanceForAddress-DUCX-mainnet-${alice}`;
    const key = `${prefix}-${token}`;
    const cache = db.collection('cache');
    await cache.insertMany([key, prefix].map(k => ({ key: k, created: Date.now(), expireTime: 60000 })));
    await db.collection('blocks').deleteOne({ height: 2 });
    await indexer.scan();
    expect((await indexedRange(db))!.height).to.equal(1);
    expect((await cache.findOne({ key })).expireTime).to.equal(0);
    expect((await cache.findOne({ key: prefix })).expireTime).to.equal(60000);
  });

  it('retries failed balance invalidation after a rollback below the first indexed block', async () => {
    await indexer.scan();
    await db.collection('blocks').deleteMany({});
    const cache = db.collection('cache');
    const key = `getBalanceForAddress-DUCX-mainnet-${alice}-${token}`;
    await cache.insertOne({ key, expireTime: 60000, created: Date.now() });
    const failure = sandbox.stub(Object.getPrototypeOf(cache), 'updateMany').rejects(new Error('interrupted'));
    expect((await indexer.scan().catch(err => err)).message).to.equal('interrupted');
    failure.restore();
    const state = db.collection('tokenTransferState');
    expect((await state.findOne({})).range.height).to.equal(1);
    await makeIndexer().scan();
    expect((await state.findOne({})).range).to.equal(undefined);
    expect((await cache.findOne({ key })).expireTime).to.equal(0);
  });

  it('rewinds a detached block, evicts the orphan and changes the cache revision', async () => {
    await indexer.scan();
    const before = await DUCX.walletCheck({ ...mainnet, wallet: wallet._id });
    await db.collection('blocks').insertOne(block(2));
    await db.collection('transactions').insertOne(tx(2));
    logs.push(payment(2));
    await indexer.scan();
    expect((await DUCX.walletCheck({ ...mainnet, wallet: wallet._id })).tokenHistoryRevision).to.equal(
      before.tokenHistoryRevision
    );
    expect(await history()).to.have.length(2);
    await db.collection('blocks').updateOne({ height: 2 }, { $set: { hash: 'replacement' } });
    await db.collection('transactions').deleteOne({ txid: 'tx2' });
    (web3.eth.getBlock as sinon.SinonStub).resolves({ hash: 'replacement' });
    logs.pop();
    await indexer.scan();
    expect(await db.collection('tokenTransfers').countDocuments()).to.equal(1);
    expect(await history()).to.have.length(1);
    expect((await DUCX.walletCheck({ ...mainnet, wallet: wallet._id })).tokenHistoryRevision).not.to.equal(
      before.tokenHistoryRevision
    );
  });

  function importEmptyBlock(height: number, hash: string) {
    const previousBlockHash = height === 1 ? 'genesis' : 'block' + (height - 1);
    const incoming = { ...block(height), hash, previousBlockHash, time: new Date(height * 1000), processed: false };
    return EVMBlockStorage.addBlock({ ...mainnet, block: incoming as any, transactions: [], initialSyncComplete: true });
  }

  it('keeps the existing index visible during an interrupted reimport of the same block', async () => {
    await indexer.scan();
    const before = await indexedRange(db);
    const blocks = db.collection('blocks');
    sandbox.stub(EVMBlockStorage, 'collection').get(() => blocks);
    const finish = sandbox.stub(blocks, 'updateOne').rejects(new Error('interrupted'));
    const failure = await importEmptyBlock(1, 'block1').catch(err => err);
    expect(failure.message).to.equal('interrupted');
    finish.restore();
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
    await makeIndexer().scan();
    await importEmptyBlock(1, 'block1');
    expect(await indexedRange(db)).to.deep.equal(before);
    expect(getLogs.callCount).to.equal(1);
  });

  it('does not publish an interrupted first import until it finishes on retry', async () => {
    await indexer.scan();
    const blocks = db.collection('blocks');
    sandbox.stub(EVMBlockStorage, 'collection').get(() => blocks);
    const finish = sandbox.stub(blocks, 'updateOne').callThrough();
    finish.onSecondCall().rejects(new Error('interrupted'));
    const failure = await importEmptyBlock(2, 'block2').catch(err => err);
    expect(failure.message).to.equal('interrupted');
    finish.restore();
    expect((await blocks.findOne({ height: 2 })).processed).to.equal(false);
    expect((await makeIndexer().scan()).batches).to.equal(0);
    await importEmptyBlock(2, 'block2');
    expect((await makeIndexer().scan()).batches).to.equal(1);
    expect((await indexedRange(db))!.height).to.equal(2);
  });

  for (const stage of ['before writing the block', 'before marking it processed']) {
    it(`excludes a transfer from an unfinished fork after a crash ${stage}`, async () => {
      await indexer.scan();
      const blocks = db.collection('blocks');
      const transactions = db.collection('transactions');
      sandbox.stub(EVMBlockStorage, 'collection').get(() => blocks);
      const failure = new Error('interrupted');
      if (stage === 'before writing the block') {
        sandbox.stub(blocks, 'bulkWrite').callThrough().onFirstCall().rejects(failure);
      } else {
        sandbox.stub(blocks, 'updateOne').callThrough().onSecondCall().rejects(failure);
      }
      const transfer = {
        ...tx(2),
        from: alice,
        to: token,
        abiType: { type: 'ERC20', name: 'transfer', params: [{ value: bob }, { value: '99' }] }
      };
      const incoming = { ...block(2), previousBlockHash: 'block1', time: new Date(2000), processed: false };
      const first = EVMBlockStorage.addBlock({
        ...mainnet,
        block: incoming as any,
        transactions: [transfer as any],
        initialSyncComplete: true
      });
      expect(await first.catch(err => err)).to.equal(failure);
      expect(await transactions.countDocuments({ txid: 'tx2' })).to.equal(1);
      expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
      await transactions.insertMany([
        { ...tx(2), txid: 'pending', blockHeight: -1, blockHash: null },
        { ...tx(2), txid: 'current', blockHash: 'replacement' },
        { ...tx(2), txid: 'other-chain', chain: 'ETH' }
      ]);
      await importEmptyBlock(2, 'replacement');
      // Until the event index catches up, the wallet reads direct transfers here.
      expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
      expect(await transactions.distinct('txid', {})).to.have.members(['tx1', 'current', 'pending', 'other-chain']);
      expect(await blocks.distinct('hash', { height: 2 })).to.deep.equal(['replacement']);
      (web3.eth.getBlock as sinon.SinonStub).resolves({ hash: 'replacement' });
      logs = [{ ...payment(2), blockHash: 'replacement', transactionHash: 'current' }];
      await makeIndexer().scan();
      expect((await history()).map(row => row.txid)).to.deep.equal(['tx1', 'current']);
    });
  }

  for (const failedCollection of ['transactions', 'blocks']) {
    it(`retries an interrupted rollback when deleting ${failedCollection} fails`, async () => {
      const blocks = db.collection('blocks');
      const transactions = db.collection('transactions');
      await blocks.updateOne({}, { $set: { nextBlockHash: 'block2', timeNormalized: new Date(1000) } });
      await blocks.insertOne({ ...block(2), previousBlockHash: 'block1' });
      await transactions.insertOne(tx(2));
      logs.push(payment(2));
      await indexer.scan();
      sandbox.stub(EVMBlockStorage, 'collection').get(() => blocks);
      sandbox.stub(EVMTransactionStorage, 'collection').get(() => transactions);
      const collection = failedCollection === 'transactions' ? transactions : blocks;
      const remove = sandbox.stub(collection, 'deleteMany').rejects(new Error('interrupted'));
      const failure = await importEmptyBlock(2, 'replacement').catch(err => err);
      expect(failure.message).to.equal('interrupted');
      remove.restore();
      expect((await EVMBlockStorage.getLocalTip(mainnet)).hash).to.equal('block2');
      await importEmptyBlock(2, 'replacement');
      expect(await transactions.distinct('txid', {})).to.deep.equal(['tx1']);
      (web3.eth.getBlock as sinon.SinonStub).callsFake(async height => ({ hash: height === 2 ? 'replacement' : 'block1' }));
      logs.pop();
      await makeIndexer().scan();
      expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
    });
  }

  for (const depth of [1, 2]) {
    it(`keeps the common parent and its transfers after a ${depth}-block reorg in P2P sync`, async () => {
      const blocks = db.collection('blocks');
      const heights = Array.from({ length: depth + 1 }, (_, i) => i + 1);
      const tip = depth + 1;
      for (const height of heights.slice(1)) {
        await blocks.updateOne({ height: height - 1 }, { $set: { nextBlockHash: 'block' + height } });
        await blocks.insertOne({ ...block(height), previousBlockHash: 'block' + (height - 1) });
        await db.collection('transactions').insertOne(tx(height));
        logs.push(payment(height));
      }
      await db.collection('state').insertOne({ initialSyncComplete: ['DUCX:mainnet'] });
      await indexer.scan();
      const before = await indexedRange(db);
      expect((await history()).map(row => row.txid)).to.deep.equal(heights.map(h => 'tx' + h));

      const worker = new EVMP2pWorker({ ...mainnet, chainConfig: { threads: 0 } });
      Object.assign(worker, { web3 });
      const hash = (height: number) => (height === 1 ? 'block1' : 'replacement' + height);
      sandbox.stub(web3.eth, 'getBlockNumber').resolves(tip);
      sandbox.stub(worker, 'getBlock').callsFake(async height => ({
        number: height,
        hash: hash(height),
        parentHash: hash(height - 1),
        timestamp: height,
        transactions: [],
        miner: '',
        transactionsRoot: '',
        extraData: '',
        logsBloom: '',
        sha3Uncles: '',
        receiptsRoot: '',
        stateRoot: ''
      }));
      (web3.eth.getBlock as sinon.SinonStub).callsFake(async height => ({ hash: hash(Number(height)) }));
      logs = [payment(1)];
      expect(await worker.sync()).to.equal(true);
      const synced = await blocks.find({}).sort({ height: 1 }).toArray();
      expect(synced.map(b => b.hash)).to.deep.equal(heights.map(hash));
      expect(await EVMBlockStorage.validateLocatorHashes(mainnet)).to.deep.equal([]);
      expect(await db.collection('transactions').distinct('txid', {})).to.deep.equal(['tx1']);
      await makeIndexer().scan();
      expect((await indexedRange(db))!.revision).not.to.equal(before!.revision);
      expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
    });
  }

  it('serializes competing workers and recovers after an abandoned lease expires', async () => {
    const blocked = new Promise<void>(resolve => {
      getLogs.onFirstCall().callsFake(async () => {
        expect((await makeIndexer().scan()).batches).to.equal(0);
        resolve();
        return logs;
      });
    });
    await indexer.scan();
    await blocked;
    expect(getLogs.callCount).to.equal(1);
    await db.collection('tokenTransferState').updateOne({}, { $set: { owner: 'crashed', expires: Date.now() - 1 } });
    await db.collection('blocks').insertOne(block(2));
    expect((await makeIndexer().scan()).batches).to.equal(1);
    expect(await history()).to.have.length(1);
  });

  it('protects the published batch if a paused writer resumes after its lease was taken over', async () => {
    const transfers = db.collection('tokenTransfers');
    const proto = Object.getPrototypeOf(transfers);
    const originalDelete = proto.deleteMany;
    const pause = sandbox.stub(proto, 'deleteMany').callsFake(async function(this: any, ...args: any[]) {
      pause.restore();
      await db.collection('tokenTransferState').updateOne({}, { $set: { expires: 0 } });
      await db.collection('blocks').updateOne({ height: 1 }, { $set: { hash: 'replacement' } });
      await db
        .collection('transactions')
        .updateOne({}, { $set: { blockHash: 'replacement' }, $unset: { receipt: '' } });
      (web3.eth.getBlock as sinon.SinonStub).resolves({ hash: 'replacement' });
      logs = [0, 1].map(i => ({ ...payment(1, i, '21'), blockHash: 'replacement' }));
      expect((await makeIndexer().scan()).events).to.equal(2);
      return originalDelete.apply(this, args);
    });
    const stopped = await indexer.scan().catch(err => err);
    expect(stopped).to.be.an('error');
    expect((await makeIndexer().scan()).batches).to.equal(0);
    expect((await history()).map(row => row.satoshis)).to.deep.equal(['42']);
    expect(await transfers.countDocuments({ blockHash: 'replacement' })).to.equal(2);
  });

  it('keeps individual recipients when one of them refunds part of a multisend', async () => {
    logs = [payment(1, 0, '11', alice, bob), payment(1, 1, '12', alice, router), payment(1, 2, '5', router, alice)];
    await indexer.scan();
    expect((await history()).map(row => [row.address, row.satoshis])).to.deep.equal([
      [bob, '-11'],
      [router, '-7']
    ]);
  });

  it('does not attribute the wallet delta to the first recipient when an unrelated address pays in', async () => {
    logs = [payment(1, 0, '11', alice, bob), payment(1, 1, '12', alice, router), payment(1, 2, '5', other, alice)];
    await indexer.scan();
    const rows = await history();
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ category: 'send', satoshis: '-18', address: '' });
  });

  it('resumes pre-generation state and filters detached logs even when the transaction hash is reused', async () => {
    const transfers = db.collection('tokenTransfers');
    await indexer.scan();
    const stored = await transfers.findOne({ txid: 'tx1' });
    await db.collection('tokenTransferState').updateOne({}, { $unset: { generation: '' } });
    await transfers.updateOne({}, { $unset: { generation: '' } });
    await db.collection('blocks').updateOne({ height: 1 }, { $set: { hash: 'replacement' } });
    await db
      .collection('transactions')
      .updateOne({}, { $set: { blockHash: 'replacement', 'receipt.blockHash': 'replacement' } });
    (web3.eth.getBlock as sinon.SinonStub).resolves({ hash: 'replacement' });
    logs = [{ ...payment(1, 1, '8'), blockHash: 'replacement' }];
    await makeIndexer().scan();
    expect(await transfers.countDocuments()).to.equal(1);
    // Late inserts with a different log index do not conflict with the unique index.
    await transfers.insertOne(stored);
    expect((await history()).map(row => row.satoshis)).to.deep.equal(['8']);
  });

  it('does not extend the old index with a new fork while acquiring the RPC connection', async () => {
    await indexer.scan();
    const previous = await indexedRange(db);
    await db.collection('blocks').insertOne(block(2));
    // The local sync process replaces both blocks after the initial checkpoint check.
    (web3.eth.getChainId as sinon.SinonStub).onSecondCall().callsFake(async () => {
      await db.collection('blocks').deleteMany({});
      await db.collection('blocks').insertMany([
        { ...block(1), hash: 'fork1' },
        { ...block(2), hash: 'fork2', previousBlockHash: 'fork1' }
      ]);
      await db.collection('transactions').updateOne({ txid: 'tx1' }, { $set: { blockHash: 'fork1' } });
      logs = [{ ...payment(1, 0, '42'), blockHash: 'fork1' }];
      (web3.eth.getBlock as sinon.SinonStub).callsFake(async height => ({ hash: 'fork' + height }));
      return 26483;
    });
    await indexer.scan();
    expect((await history()).map(row => row.satoshis)).to.deep.equal(['42']);
    expect((await indexedRange(db))!.revision).not.to.equal(previous!.revision);
  });

  it('groups the outputs of a large indexed multisend only for clients requesting one row per transaction', async () => {
    const recipients = Array.from({ length: 150 }, (_, i) => Web3.utils.padLeft(Web3.utils.toHex(i + 1000), 40));
    const amounts = recipients.map((_, i) => (BigInt('90071992547409931234') + BigInt(i)).toString());
    logs = recipients.map((to, i) => payment(1, i, amounts[i], alice, to));
    await db.collection('transactions').updateOne({}, { $set: { 'receipt.logs': logs } });
    await indexer.scan();
    const rows = await history(token, { groupTokenTransfers: 'true' });
    expect(rows).to.have.length(1);
    const total = amounts.reduce((sum, amount) => sum + BigInt(amount), BigInt(0));
    expect(rows[0]).to.include({ category: 'send', satoshis: '-' + total.toString() });
    expect(rows[0].receipt.logs).to.have.length(recipients.length);
    expect(rows[0].tokenOutputs).to.deep.equal(recipients.map((address, i) => ({ address, amount: amounts[i] })));
    const legacy = await history();
    expect(legacy.map(row => row.address)).to.deep.equal(recipients);
    expect(legacy.every(row => row.tokenOutputs === undefined)).to.equal(true);
  });

  it('keeps each owned address and amount when a multisend stays inside the wallet', async () => {
    await db.collection('walletaddresses').insertMany([bob, other].map(address => ({
      ...mainnet, address, wallet: wallet._id
    })));
    const amount = '90071992547409931234';
    logs = [payment(1, 0, amount, alice, bob), payment(1, 1, '7', alice, other)];
    await indexer.scan();
    const [move] = await history(token, { groupTokenTransfers: 'true' });
    expect(move).to.include({ category: 'move', satoshis: '90071992547409931241' });
    expect(move.tokenOutputs).to.deep.equal([{ address: bob, amount }, { address: other, amount: '7' }]);
    expect((await history()).map(row => [row.category, row.address, row.satoshis])).to.deep.equal([
      ['move', bob, amount],
      ['move', other, '7']
    ]);
  });

  it('excludes a move to an owned address from the amount sent outside the wallet', async () => {
    await db.collection('walletaddresses').insertOne({ ...mainnet, address: bob, wallet: wallet._id });
    logs = [payment(1, 0, '15', alice, bob), payment(1, 1, '7', alice, other)];
    await indexer.scan();
    const rows = await history(token, { groupTokenTransfers: 'true' });
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ category: 'send', satoshis: '-7', address: other });
  });

  it('keeps individual credits and exact totals in grouped incoming transfers', async () => {
    logs = [payment(1, 0, '15', router, alice), payment(1, 1, '27', bob, alice)];
    await indexer.scan();
    const rows = await history(token, { groupTokenTransfers: 'true' });
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ category: 'receive', satoshis: '42' });
    expect(rows[0].tokenOutputs).to.deep.equal([{ address: alice, amount: '15' }, { address: alice, amount: '27' }]);
  });

  it('fetches a missing receipt once for multiple outputs of a single indexed send', async () => {
    logs = [payment(1, 0, '11', alice, router), payment(1, 1, '12', alice, bob)];
    await db.collection('transactions').updateOne({}, { $unset: { receipt: '' } });
    const receipt = { transactionHash: 'tx1', blockHash: 'block1', status: true, gasUsed: 75 };
    const lookup = sandbox.stub(web3.eth, 'getTransactionReceipt').resolves(receipt);
    await indexer.scan();
    const rows = await history();
    expect(rows.map(row => row.satoshis)).to.deep.equal(['-11', '-12']);
    expect(rows.map(row => row.fee)).to.deep.equal([75, 75]);
    expect(lookup.callCount).to.equal(1);
  });

  it('aborts history when the indexed block is replaced during receipt lookup and retries on the new fork', async () => {
    await db.collection('transactions').updateOne({}, { $unset: { receipt: '' } });
    await indexer.scan();
    sandbox.stub(web3.eth, 'getTransactionReceipt').callsFake(async () => {
      await db.collection('blocks').updateOne({ height: 1 }, { $set: { hash: 'replacement' } });
      await db.collection('transactions').deleteOne({ txid: 'tx1' });
      return null;
    });
    const result = await history().catch(err => err);
    expect(result).to.be.an('error');
    expect(result.message).to.contain('DUCX branch changed');
    (web3.eth.getBlock as sinon.SinonStub).resolves({ hash: 'replacement' });
    logs = [];
    await makeIndexer().scan();
    expect(await history()).to.deep.equal([]);
  });

  it('accepts a normal chain extension during receipt lookup', async () => {
    await db.collection('transactions').updateOne({}, { $unset: { receipt: '' } });
    await indexer.scan();
    sandbox.stub(web3.eth, 'getTransactionReceipt').callsFake(async () => {
      await db.collection('blocks').insertOne(block(2));
      await makeIndexer().scan();
      return { transactionHash: 'tx1', blockHash: 'block1', status: true, gasUsed: 75 };
    });
    expect((await history()).map(row => row.txid)).to.deep.equal(['tx1']);
    expect((await indexedRange(db))!.height).to.equal(2);
  });

  it('does not persist or display a receipt from a different branch for an indexed transfer', async () => {
    await db.collection('transactions').updateOne({}, { $unset: { receipt: '' } });
    sandbox.stub(web3.eth, 'getTransactionReceipt').resolves({
      transactionHash: 'tx1',
      blockHash: 'detached',
      status: false,
      gasUsed: 75
    });
    await indexer.scan();
    const rows = await history();
    expect(rows).to.have.length(1);
    expect(rows[0].receipt).to.equal(undefined);
    expect((await db.collection('transactions').findOne({ txid: 'tx1' })).receipt).to.equal(undefined);
  });

  it('repairs a cached receipt that belongs to a replaced block', async () => {
    const receipt = { transactionHash: 'tx1', blockHash: 'block1', status: true, gasUsed: 75 };
    const detached = { ...receipt, blockHash: 'detached', status: false };
    await db.collection('transactions').updateOne({}, { $set: { receipt: detached } });
    sandbox.stub(web3.eth, 'getTransactionReceipt').resolves(receipt);
    await indexer.scan();
    expect((await history())[0].receipt).to.deep.equal(receipt);
    expect((await db.collection('transactions').findOne({ txid: 'tx1' })).receipt).to.deep.equal(receipt);
  });

  it('starts on node startup and wakes when another local block is committed', async () => {
    await Modules.start();
    await waitForHeight(1);
    const nextBlock = { ...block(2), processed: false, time: new Date(), previousBlockHash: 'block1' };
    await EVMBlockStorage.processBlock({
      ...mainnet,
      block: nextBlock as any,
      transactions: [],
      initialSyncComplete: false
    });
    await waitForHeight(2);
    expect(getLogs.callCount).to.equal(2);
  });

  it('releases the lease on shutdown during RPC and resumes immediately without publishing a partial range', async () => {
    const started = new Promise<void>(resolve => {
      getLogs.onFirstCall().callsFake(() => {
        resolve();
        return new Promise(() => {});
      });
    });
    await indexer.start();
    await started;
    await indexer.stop();
    expect(await indexedRange(db)).to.equal(undefined);
    expect((await makeIndexer().scan()).events).to.equal(1);
    expect(await history()).to.have.length(1);
  });
});
