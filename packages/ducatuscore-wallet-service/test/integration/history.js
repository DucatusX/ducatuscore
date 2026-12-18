'use strict';

var _ = require('lodash');
var async = require('async');

var chai = require('chai');
var sinon = require('sinon');
var should = chai.should();
var log = require('npmlog');
log.debug = log.verbose;

var Ducatuscore = require('@ducatuscore/lib');
var Ducatuscore_ = {
  btc: Ducatuscore,
  bch: require('@ducatuscore/lib-cash')
};

var { Common } = require('../../ts_build/lib/common');
var Utils = Common.Utils;
var Constants = Common.Constants;
var Defaults = Common.Defaults;

var Model = require('../../ts_build/lib/model');

var WalletService = require('../../ts_build/lib/server');

var HugeTxs = require('./hugetx');
var TestData = require('../testdata');
var helpers = require('./helpers');
var storage, blockchainExplorer, request;

describe('History', function() {
  this.timeout(5000);

  before(function(done) {
    helpers.before(res => {
      done();
    });
  });

  beforeEach(function(done) {
    log.level = 'error';
    helpers.beforeEach(function(res) {
      storage = res.storage;
      blockchainExplorer = res.blockchainExplorer;
      request = res.request;
      done();
    });
  });
  after(function(done) {
    helpers.after(done);
  });

  var BCHEIGHT = 10000;

  describe.skip('#checkWalletData', function() {
    it('should check wallet data', done => {
      blockchainExplorer.getBlockchainHeight = sinon.stub().callsArgWith(0, null, BCHEIGHT, 'hash');
      helpers.createAndJoinWallet(1, 1, function(s, w) {
        server = s;
        wallet = w;
        helpers.createAddresses(server, wallet, 1, 1, function(main, change) {
          mainAddresses = main;
          changeAddresses = change;
          helpers.stubFeeLevels({
            24: 10000
          });
          helpers.stubCheckData(blockchainExplorer, server, wallet.coin == 'bch', done);
        });
      });
    });
  });

  describe('#getTxHistory', function() {
    var server, wallet, mainAddresses, changeAddresses;
    beforeEach(function(done) {
      blockchainExplorer.getBlockchainHeight = sinon.stub().callsArgWith(0, null, BCHEIGHT, 'hash');
      helpers.createAndJoinWallet(1, 1, function(s, w) {
        server = s;
        wallet = w;
        helpers.createAddresses(server, wallet, 1, 1, function(main, change) {
          mainAddresses = main;
          changeAddresses = change;
          helpers.stubFeeLevels({
            24: 10000
          });
          helpers.stubCheckData(blockchainExplorer, server, wallet.coin == 'bch', done);
        });
      });
    });

    function ducHistoryFixture() {
      const tokenAddress = '0xc98983b0e68507efeba531e4714419cd271114a1';
      const ducx = { id: wallet.id, chain: 'ducx', network: 'livenet' };
      const rows = [
        { txid: 'direct', height: 8000, satoshis: '100' },
        { txid: 'bridge', height: 7000, satoshis: '117913481357722' }
      ].map(tx => ({ ...tx, chain: 'DUCX', category: 'receive', blockTime: '2026-09-09T10:00:45Z' }));
      const service = Object.create(server);
      service.syncWallet = (wallet, cb) => cb();
      service._getBlockchainHeight = (chain, network, cb) => cb(null, BCHEIGHT, 'hash');
      service.checkSwapTxs = (wallet, txs, cb) => cb(null, txs);
      const load = require('util').promisify(service.getTxHistoryV8.bind(service));
      const bc = {
        getCheckData: (wallet, cb) => cb(null, { tokenHistoryRevision: 'after' }),
        getTransactions: sinon.stub().callsFake((wallet, start, cb) => {
          cb(null, rows.filter(tx => tx.height >= start).map(tx => ({ ...tx })), 'after', BCHEIGHT + 500);
        })
      };
      return { service, rows, bc, load, ducx, tokenAddress };
    }

    it('keeps grouped DUCX token outputs intact across cached pages', async function() {
      const { bc, ducx, rows, tokenAddress, load } = ducHistoryFixture();
      const outputs = [{ address: 'alice', amount: '90071992547409931234' }, { address: 'bob', amount: '7' }];
      rows[0] = { ...rows[0], category: 'send', satoshis: '-90071992547409931241', tokenOutputs: outputs };
      rows[1] = {
        ...rows[1],
        satoshis: '9',
        tokenOutputs: [{ address: 'self', amount: '2' }, { address: 'self', amount: '7' }]
      };
      for (let pass = 0; pass < 2; pass++) {
        const sent = (await load(bc, ducx, { tokenAddress }, 0, 1)).items[0];
        sent.amount.should.equal('90071992547409931241');
        sent.outputs.should.deep.equal(outputs.slice().reverse());
        sent.addressTo.should.equal('bob');
        const received = (await load(bc, ducx, { tokenAddress }, 1, 1)).items[0];
        received.amount.should.equal('9');
        received.outputs.should.deep.equal(rows[1].tokenOutputs.slice().reverse());
      }
    });

    for (const grouped of [true, false]) {
      it('keeps DUCX moves to each owned address across cache reads, grouped=' + grouped, async function() {
        const { bc, ducx, rows, tokenAddress, load } = ducHistoryFixture();
        const outputs = [{ address: 'alice', amount: '90071992547409931234' }, { address: 'bob', amount: '7' }];
        const total = '90071992547409931241';
        const move = { ...rows[0], category: 'move', address: 'alice', satoshis: outputs[0].amount };
        if (grouped) {
          rows[0] = { ...move, satoshis: total, tokenOutputs: outputs };
        } else {
          rows[0] = move;
          rows.unshift({ ...move, address: 'bob', satoshis: '7' });
        }
        for (let pass = 0; pass < 2; pass++) {
          const result = await load(bc, ducx, { tokenAddress }, 0, 5);
          result.items.map(tx => tx.txid).should.deep.equal(['direct', 'bridge']);
          const moved = result.items[0];
          moved.action.should.equal('moved');
          moved.amount.should.equal(total);
          moved.outputs.should.deep.equal(outputs.slice().reverse());
          moved.addressTo.should.equal('bob');
        }
      });
    }

    it('does not cache incomplete history from a lagging replica for any DUCX token', async function() {
      const { bc, ducx, rows, load } = ducHistoryFixture();
      const tokenAddress = '0x0000000000000000000000000000000000000012';
      const page = () => load(bc, ducx, { tokenAddress }, 0, 25);
      bc.getTransactions.onFirstCall().callsArgWith(2, null, [{ ...rows[1] }], 'after', 7500);
      (await page()).items.map(tx => tx.txid).should.deep.equal(['bridge']);
      (await page()).items.map(tx => tx.txid).should.deep.equal(['direct', 'bridge']);
      bc.getTransactions.lastCall.args[1].should.equal(0);
      (await page()).fromCache.should.equal(true);
    });

    for (const reason of ['missing metadata', 'older wallet check', 'lagging index']) {
      it('discards the previous DUCX stream after a refresh with ' + reason, async function() {
        const { bc, ducx, rows, tokenAddress, load } = ducHistoryFixture();
        const page = skip => load(bc, ducx, { tokenAddress }, skip, 1);
        await page(0);
        (await page(1)).useStream.should.equal(true);

        // A new block is visible before the cached blockchain height and hash change.
        rows.unshift({ ...rows[0], txid: 'payout', height: BCHEIGHT + 1 });
        if (reason === 'older wallet check') {
          bc.getCheckData = sinon.stub().callsFake(bc.getCheckData);
          bc.getCheckData.onFirstCall().callsArgWith(1, null, {});
        } else {
          const height = reason === 'missing metadata' ? undefined : BCHEIGHT - 1;
          bc.getTransactions.onSecondCall().callsArgWith(2, null, [{ ...rows[0] }], 'after', height);
        }

        const ids = [];
        for (let skip = 0; skip < 4; skip++) {
          const result = await page(skip);
          ids.push(...result.items.map(tx => tx.txid));
        }
        ids.should.deep.equal(['payout', 'direct', 'bridge']);
      });
    }

    it('shows a newly indexed multisend on the second page while the cached block hash is unchanged', async function() {
      const { bc, ducx, rows, tokenAddress, load } = ducHistoryFixture();
      const page = async skip => (await load(bc, ducx, { tokenAddress }, skip, 1)).items.map(tx => tx.txid);
      await page(0);
      const pending = { ...rows[0], txid: 'pending', height: -1, category: 'send' };
      bc.getTransactions.onSecondCall().callsArgWith(2, null, [{ ...pending }], 'after', undefined);
      (await page(0)).should.deep.equal(['pending']);

      const payout = { ...rows[0], txid: 'payout', height: BCHEIGHT + 1 };
      bc.getTransactions.onThirdCall().callsArgWith(2, null, [pending, payout], 'after', payout.height);
      (await page(1)).should.deep.equal(['payout']);
      (await page(2)).should.deep.equal(['direct']);
      (await page(3)).should.deep.equal(['bridge']);
      bc.getTransactions.callCount.should.equal(3);
    });

    it('keeps DUCX streams separate across revisions with the same confirmed tip position', async function() {
      const { bc, ducx, rows, tokenAddress, load } = ducHistoryFixture();
      const page = skip => load(bc, ducx, { tokenAddress }, skip, 1);
      await page(0);
      rows.unshift({ ...rows[0], txid: 'old', height: BCHEIGHT });
      await page(0);
      bc.getCheckData = (wallet, cb) => cb(null, { tokenHistoryRevision: 'next' });
      bc.getTransactions = (wallet, start, cb) => cb(null, rows.slice(1).map(tx => ({ ...tx })), 'next', BCHEIGHT);
      await page(0);
      bc.getCheckData = (wallet, cb) => cb(null, { tokenHistoryRevision: 'after' });
      bc.getTransactions = (wallet, start, cb) => cb(null, [{ ...rows[0] }], 'after', BCHEIGHT);
      (await page(1)).items.map(tx => tx.txid).should.deep.equal(['direct']);
    });

    for (const gap of [0, 1]) {
      it('avoids overlap when a legacy replica misses the cached multisend, block gap=' + gap, async function() {
        const { rows, bc, ducx, tokenAddress, load } = ducHistoryFixture();
        const tip = BCHEIGHT - Constants.CONFIRMATIONS_TO_START_CACHING.ducx + 1;
        const direct = { ...rows[0], height: tip - gap };
        const payout = { ...rows[1], height: tip };
        rows.splice(0, rows.length, payout, direct);
        const page = async (skip, limit) => {
          const result = await load(bc, ducx, { tokenAddress }, skip, limit);
          return result.items.map(tx => tx.txid);
        };
        (await page(0, 10)).should.deep.equal(['bridge', 'direct']);

        // The signed wallet check still uses the new node. The old node can
        // return direct transfers and mempool entries but cannot see the payout.
        const recent = { ...direct, height: tip + 1, txid: 'recent' };
        const pending = { ...direct, height: -1, txid: 'pending', category: 'send' };
        bc.getTransactions = (wallet, start, cb) => {
          const visible = [pending, recent, direct].filter(tx => tx.height < 0 || tx.height >= start);
          cb(null, visible.map(tx => ({ ...tx })));
        };
        const expected = ['pending', 'recent', 'bridge', 'direct'];
        (await page(0, 10)).should.deep.equal(expected);
        const ids = [];
        for (let skip = 0; skip <= expected.length; skip++) ids.push(...await page(skip, 1));
        ids.should.deep.equal(expected);
      });
    }

    it('does not append DUC history cached by a faster concurrent request', async function() {
      const { bc, ducx, tokenAddress, load } = ducHistoryFixture();
      let release;
      const waiting = new Promise(resolve => {
        bc.getTransactions.onFirstCall().callsFake((wallet, start, cb) => {
          release = () => bc.getTransactions(wallet, start, cb);
          resolve();
        });
      });
      const slow = load(bc, ducx, { tokenAddress }, 0, 25);
      await waiting;
      const fast = await load(bc, ducx, { tokenAddress }, 0, 25);
      release();
      for (const result of [fast, await slow]) {
        result.items.map(tx => tx.txid).should.deep.equal(['direct', 'bridge']);
      }
    });

    it('paginates DUC history after a new transfer enters the confirmed cache', async function() {
      const { service, rows, bc, ducx, tokenAddress, load } = ducHistoryFixture();
      await load(bc, ducx, { tokenAddress }, 0, 1);
      rows.unshift({ ...rows[0], txid: 'newer', height: 9900, blockTime: '2026-09-10T10:00:45Z' });
      service._getBlockchainHeight = (chain, network, cb) => cb(null, BCHEIGHT + 500, 'next');
      const ids = [];
      for (let skip = 0; skip < 4; skip++) {
        const page = await load(bc, ducx, { tokenAddress }, skip, 1);
        ids.push(...page.items.map(tx => tx.txid));
      }
      ids.should.deep.equal(['newer', 'direct', 'bridge']);
    });

    it('keeps cached DUC history available when a full retry fails, then recovers', async function() {
      const { rows, bc, ducx, tokenAddress, load } = ducHistoryFixture();
      const page = () => load(bc, ducx, { tokenAddress }, 0, 25);
      bc.getCheckData = (wallet, cb) => cb(null, { tokenHistoryRevision: 'before' });
      bc.getTransactions.onFirstCall().callsArgWith(2, null, [{ ...rows[0] }], 'before', BCHEIGHT);
      await page();
      bc.getTransactions.onThirdCall().callsArgWith(2, new Error('node unavailable'));
      const fallback = await page();
      fallback.fromCache.should.equal(true);
      fallback.items.map(tx => tx.txid).should.deep.equal(['direct']);
      bc.getTransactions.lastCall.args[1].should.equal(0);
      const recovered = await page();
      recovered.items.map(tx => tx.txid).should.deep.equal(['direct', 'bridge']);
    });

    it('rebuilds DUC history past an old cache tip and serves the bridge payment once', async function() {
      const { rows, load, ducx, tokenAddress } = ducHistoryFixture();
      const oldKey = wallet.id + '-' + tokenAddress;
      const newer = { txid: 'direct', blockheight: 8000, amount: '100' };
      const { promisify } = require('util');
      await promisify(storage.storeTxHistoryCacheV8.bind(storage))(oldKey, null, [newer], 9000);
      let revision = 'before';
      let streamRevision = revision;
      const bc = {
        getCheckData: (wallet, cb) => cb(null, { tokenHistoryRevision: revision }),
        getTransactions: sinon.stub().callsFake((wallet, start, cb) => {
          const visible = rows.filter(tx => {
            if (tx.txid === 'bridge' && streamRevision !== 'after') return false;
            return tx.height >= start;
          });
          cb(null, visible.map(tx => ({ ...tx })), streamRevision, BCHEIGHT);
        })
      };
      const before = await load(bc, ducx, { tokenAddress }, 0, 25);
      before.items.map(tx => tx.txid).should.deep.equal(['direct']);
      const cached = await load(bc, ducx, { tokenAddress }, 0, 25);
      cached.fromCache.should.equal(true);
      bc.getTransactions.lastCall.args[1].should.be.above(8000);
      // The payout arrives between the wallet check and the incremental history read.
      streamRevision = 'after';
      const previousCalls = bc.getTransactions.callCount;
      const concurrent = await load(bc, ducx, { tokenAddress }, 0, 25);
      concurrent.items.map(tx => tx.txid).should.deep.equal(['direct', 'bridge']);
      concurrent.fromCache.should.equal(false);
      bc.getTransactions.callCount.should.equal(previousCalls + 2);
      bc.getTransactions.lastCall.args[1].should.equal(0);
      // A late response must not overwrite the old version.
      streamRevision = 'before';
      const old = await load(bc, ducx, { tokenAddress }, 0, 25);
      old.items.map(tx => tx.txid).should.deep.equal(['direct']);
      old.fromCache.should.equal(true);
      revision = 'after';
      // The check and the history stream can hit different replicas during a deployment.
      streamRevision = undefined;
      const legacy = await load(bc, ducx, { tokenAddress }, 0, 25);
      legacy.items.map(tx => tx.txid).should.deep.equal(['direct']);
      streamRevision = 'before';
      const lagging = await load(bc, ducx, { tokenAddress }, 0, 25);
      lagging.items.map(tx => tx.txid).should.deep.equal(['direct']);
      streamRevision = revision;
      const first = await load(bc, ducx, { tokenAddress }, 0, 25);
      bc.getTransactions.lastCall.args[1].should.equal(0);
      bc.getTransactions.firstCall.args[1].should.equal(0);
      first.items.map(tx => tx.txid).should.deep.equal(['direct', 'bridge']);
      first.items[1].action.should.equal('received');
      first.items[1].amount.should.equal('117913481357722');
      const again = await load(bc, ducx, { tokenAddress }, 0, 25);
      again.fromCache.should.equal(true);
      again.items.map(tx => tx.txid).should.deep.equal(['direct', 'bridge']);
      const page = await load(bc, ducx, { tokenAddress }, 1, 1);
      page.items.map(tx => tx.txid).should.deep.equal(['bridge']);
      bc.getCheckData = (wallet, cb) => cb(new Error('old node'));
      const uncached = await load(bc, ducx, { tokenAddress }, 1, 1);
      bc.getTransactions.lastCall.args[1].should.equal(0);
      uncached.items.map(tx => tx.txid).should.deep.equal(['bridge']);
    });

    it('should get tx history from insight, 20 items', function(done) {
      helpers.stubHistory(50, BCHEIGHT);
      server.getTxHistory({ limit: 20 }, function(err, txs, fromCache) {
        should.not.exist(err);
        fromCache.should.equal(false);
        should.exist(txs);
        txs.length.should.equal(20);
        var i = 0;
        _.each(txs, function(tx) {
          tx.txid.should.equal('txid' + i);
          tx.confirmations.should.equal(i);
          if (i) {
            tx.blockheight.should.equal(BCHEIGHT - i + 1);
          } else {
            // The first one is unconfirmed
            should.not.exist(tx.blockheight);
          }
          i++;
        });
        done();
      });
    });

    it('should filter out DUST amount', function(done) {
      let txs = helpers.createTxsV8(50, BCHEIGHT);
      txs[5].satoshis = 100;
      txs[15].satoshis = 10;
      txs[25].satoshis = 1;

      helpers.stubHistory(null, null, txs);
      server.getTxHistory({ limit: 50 }, function(err, txs, fromCache) {
        should.not.exist(err);
        fromCache.should.equal(false);
        should.exist(txs);
        txs.length.should.equal(47);
        done();
      });
    });

    it('should handle 2 incoming payments on the same txs, 2 different addr', function(done) {
      let txs = helpers.createTxsV8(3, BCHEIGHT);
      txs[1].address = txs[0].address;
      txs[1].txid = txs[0].txid;
      txs[1].id = txs[0].id;
      txs[1].satoshis = 10000;
      txs[1].address = 'other address';

      helpers.stubHistory(null, null, txs);
      server.getTxHistory({ limit: 50 }, function(err, txs, fromCache) {
        should.not.exist(err);
        fromCache.should.equal(false);
        should.exist(txs);
        txs.length.should.equal(2);
        // one tx from 2 items
        txs[0].amount.should.equal(40001);

        txs[0].outputs.should.deep.equal([
          {
            address: 'muFJi3ZPfR5nhxyD7dfpx2nYZA8Wmwzgck',
            amount: 30001
          },
          {
            address: 'other address',
            amount: 10000
          }
        ]);

        txs[0].txid.should.equal('txid0');

        txs[1].amount.should.equal(30001);
        done();
      });
    });

    it('should handle 2 incoming payments on the same txs, 2 different addr, one dust', function(done) {
      let txs = helpers.createTxsV8(3, BCHEIGHT);
      txs[1].address = txs[0].address;
      txs[1].txid = txs[0].txid;
      txs[1].id = txs[0].id;
      txs[1].satoshis = 100;
      txs[1].address = 'other address';

      helpers.stubHistory(null, null, txs);
      server.getTxHistory({ limit: 50 }, function(err, txs, fromCache) {
        should.not.exist(err);
        fromCache.should.equal(false);
        should.exist(txs);
        txs.length.should.equal(2);
        // one tx from 2 items
        txs[0].amount.should.equal(30001);

        txs[0].outputs.should.deep.equal([
          {
            address: 'muFJi3ZPfR5nhxyD7dfpx2nYZA8Wmwzgck',
            amount: 30001
          }
        ]);

        txs[0].txid.should.equal('txid0');

        txs[1].amount.should.equal(30001);
        done();
      });
    });

    it('should handle moves, filtering change addresses (case 1)', function(done) {
      let txs = helpers.createTxsV8(20, 1000);
      helpers.createAddresses(server, wallet, 1, 1, function(main, change) {
        // 2 move tx.
        txs[0].address = change[0].address;
        txs[0].txid = txs[1].txid;
        txs[0].height = txs[1].height;
        txs[1].address = main[0].address;
        txs[0].category = txs[1].category = 'move';

        helpers.stubHistory(null, null, txs);

        server.getTxHistory({ limit: 10 }, function(err, txs, fromCache) {
          should.not.exist(err);
          fromCache.should.equal(false);
          should.exist(txs);
          txs.length.should.equal(10);

          // should filter out 1 move
          txs[0].action.should.equal('moved');
          txs[1].action.should.equal('received');

          // should keep the main address
          txs[0].outputs[0].address.should.equal(main[0].address);

          done();
        });
      });
    });

    it('should handle moves, filtering change addresses (case 2)', function(done) {
      let txs = helpers.createTxsV8(20, 1000);
      helpers.createAddresses(server, wallet, 1, 1, function(main, change) {
        // 2 move tx, inverted vouts
        txs[0].address = main[0].address;
        txs[0].txid = txs[1].txid;
        txs[0].height = txs[1].height;
        txs[1].address = change[0].address;
        txs[0].category = txs[1].category = 'move';

        helpers.stubHistory(null, null, txs);

        server.getTxHistory({ limit: 10 }, function(err, txs, fromCache) {
          should.not.exist(err);
          fromCache.should.equal(false);
          should.exist(txs);
          txs.length.should.equal(10);

          // should filter out 1 move
          txs[0].action.should.equal('moved');
          txs[1].action.should.equal('received');

          // should keep the main address
          txs[0].outputs[0].address.should.equal(main[0].address);

          done();
        });
      });
    });

    it('should handle moves, filtering change addresses in multisend', function(done) {
      let txs = helpers.createTxsV8(20, 1000);
      helpers.createAddresses(server, wallet, 2, 1, function(main, change) {
        txs[0].txid = txs[1].txid = txs[2].txid = txs[3].txid;
        txs[0].height = txs[1].height = txs[2].height = txs[3].height;
        txs[0].category = txs[1].category = txs[2].category = txs[3].category = 'move';

        txs[0].address = main[0].address;
        txs[1].address = main[0].address;
        txs[2].address = change[0].address;
        txs[3].address = main[1].address;

        helpers.stubHistory(null, null, txs);

        server.getTxHistory({ limit: 10 }, function(err, txs, fromCache) {
          should.not.exist(err);
          fromCache.should.equal(false);
          should.exist(txs);
          txs.length.should.equal(10);

          // should filter out 1 move
          txs[0].action.should.equal('moved');
          txs[1].action.should.equal('received');

          // should keep the main address
          _.map(txs[0].outputs, 'address').should.include(main[0].address, main[1].address);

          _.map(txs[0].outputs, 'address').should.not.include(change[0].address);

          done();
        });
      });
    });

    it('should get tx history from cache', function(done) {
      var _cache = Defaults.CONFIRMATIONS_TO_START_CACHING;
      Defaults.CONFIRMATIONS_TO_START_CACHING = 10;
      helpers.stubHistory(50, BCHEIGHT); //(0->49)

      // this call is to fill the cache
      server.getTxHistory({ limit: 20 }, function(err, txs, fromCache) {
        fromCache = !!fromCache;
        should.not.exist(err);
        fromCache.should.equal(false);
        should.exist(txs);
        txs.length.should.equal(20);
        _.first(txs).id.should.equal('id0');
        server.getTxHistory({ skip: 20, limit: 10 }, function(err, txs, fromCache) {
          // first TX result should be:
          // txid: 19
          // confirmations: 19
          should.not.exist(err);
          fromCache.should.equal(true);
          should.exist(txs);
          txs.length.should.equal(10);
          _.first(txs).id.should.equal('id20');

          var i = 20;
          _.each(txs, function(tx) {
            tx.txid.should.equal('txid' + i);
            tx.confirmations.should.equal(i);
            tx.blockheight.should.equal(BCHEIGHT - i + 1);
            i++;
          });
          Defaults.CONFIRMATIONS_TO_START_CACHING = _cache;
          done();
        });
      });
    });

    it('should serve the cached history when the explorer fails to return new txs', function(done) {
      var _cache = Defaults.CONFIRMATIONS_TO_START_CACHING;
      Defaults.CONFIRMATIONS_TO_START_CACHING = 10;
      helpers.stubHistory(50, BCHEIGHT); //(0->49)

      // this call is to fill the cache (txs 10..49 are confirmed enough)
      server.getTxHistory({ limit: 20 }, function(err) {
        should.not.exist(err);
        // e.g. the node's indexer ran out of quota
        blockchainExplorer.getTransactions = (wallet, startBlock, cb) => cb(new Error('HTTP 502 ran out of cu'));
        server.getTxHistory({ limit: 20 }, function(err, txs, fromCache) {
          Defaults.CONFIRMATIONS_TO_START_CACHING = _cache;
          should.not.exist(err);
          fromCache.should.equal(true);
          txs.length.should.equal(20);
          _.first(txs).txid.should.equal('txid10');
          done();
        });
      });
    });

    it('should still fail when the explorer fails and there is no cached history', function(done) {
      blockchainExplorer.getTransactions = (wallet, startBlock, cb) => cb(new Error('HTTP 502 ran out of cu'));
      server.getTxHistory({ limit: 20 }, function(err) {
        should.exist(err);
        err.message.should.contain('ran out of cu');
        done();
      });
    });

    it('should get tx history from cache and bc mixed', function(done) {
      var _cache = Defaults.CONFIRMATIONS_TO_START_CACHING;
      Defaults.CONFIRMATIONS_TO_START_CACHING = 10;
      helpers.stubHistory(50, BCHEIGHT); //(0->49)

      // this call is to fill the cache
      server.getTxHistory({ limit: 20 }, function(err, txs, fromCache) {
        should.not.exist(err);
        fromCache.should.equal(false);
        should.exist(txs);
        txs.length.should.equal(20);
        _.first(txs).id.should.equal('id0');
        server.getTxHistory({ skip: 5, limit: 20 }, function(err, txs, fromCache) {
          // first TX result should be:
          // txid: 19
          // confirmations: 19
          should.not.exist(err);
          fromCache.should.equal(true);
          should.exist(txs);
          txs.length.should.equal(20);
          _.first(txs).id.should.equal('id5');

          var i = 5;
          _.each(txs, function(tx) {
            tx.txid.should.equal('txid' + i);
            tx.confirmations.should.equal(i);
            tx.blockheight.should.equal(BCHEIGHT - i + 1);
            i++;
          });
          Defaults.CONFIRMATIONS_TO_START_CACHING = _cache;
          done();
        });
      });
    });

    it('should get tx history from cache and bc mixed, updating confirmations', function(done) {
      var _cache = Defaults.CONFIRMATIONS_TO_START_CACHING;
      var _time = Defaults.BLOCKHEIGHT_CACHE_TIME;
      Defaults.CONFIRMATIONS_TO_START_CACHING = 10;

      // remove bc tip cache.
      Defaults.BLOCKHEIGHT_CACHE_TIME = 0;
      helpers.stubHistory(50, BCHEIGHT); //(0->49)

      // this call is to fill the cache
      server.getTxHistory({ limit: 20 }, function(err, txs, fromCache) {
        should.not.exist(err);
        fromCache.should.equal(false);

        // change height from 10000 to 10100
        let heightOffset = 100;
        blockchainExplorer.getBlockchainHeight = sinon.stub().callsArgWith(0, null, 10000 + heightOffset, 'hash');
        server.getTxHistory({ skip: 5, limit: 20 }, function(err, txs, fromCache) {
          should.not.exist(err);
          fromCache.should.equal(true);
          var i = 5;
          _.each(txs, function(tx) {
            tx.confirmations.should.equal(i + heightOffset);
            i++;
          });
          Defaults.BLOCKHEIGHT_CACHE_TIME = _time;
          Defaults.CONFIRMATIONS_TO_START_CACHING = _cache;
          done();
        });
      });
    });

    describe('Stream cache', () => {
      it('should not store the stream cache of a first load whose history cache write failed', function(done) {
        helpers.stubHistory(50, BCHEIGHT);
        const store = sinon.stub(server.storage, 'storeTxHistoryCacheV8').callsFake((...args) => args[4](new Error('disk full')));
        server.getTxHistory({ limit: 20 }, function(err) {
          store.restore();
          should.exist(err);
          server.storage.getTxHistoryStreamV8(server.walletId, (err, stream) => {
            should.not.exist(err);
            should.not.exist(stream);
            done();
          });
        });
      });

      it('should store the stream cache on the first call and use it for the next pages', function(done) {
        this.timeout(10000);
        var _cache = Defaults.CONFIRMATIONS_TO_START_CACHING;
        Defaults.CONFIRMATIONS_TO_START_CACHING = 10;
        helpers.stubHistory(100, 10000);
        let limit = 20;
        let allTxs = [];

        // this call is to fill the cache
        server.getTxHistory({ limit: limit }, function(err, txs, fromCache, useStream) {
          should.not.exist(err);
          fromCache.should.equal(false);
          useStream.should.equal(false);
          should.exist(txs);
          txs.length.should.equal(limit);
          _.first(txs).id.should.equal('id0');

          allTxs = allTxs.concat(txs);

          let i = limit;
          let cont = true;

          async.doWhilst(
            next => {
              server.getTxHistory({ skip: i, limit: limit }, function(err, txs, fromCache, useStream) {
                should.not.exist(err);
                if (txs && txs.length < 20) {
                  cont = false;
                  return next();
                }
                fromCache.should.equal(true);
                // the first call already stored the stream cache, so no page goes to the explorer again
                useStream.should.equal(true);
                should.exist(txs);
                allTxs = allTxs.concat(txs);
                _.first(txs).id.should.equal('id' + i);
                i += limit;
                next();
              });
            },
            () => {
              return cont;
            },
            err => {
              should.not.exist(err);
              let i = 0;
              _.each(allTxs, function(x) {
                x.id.should.equal('id' + i);
                i++;
              });
              Defaults.CONFIRMATIONS_TO_START_CACHING = _cache;
              done();
            }
          );
        });
      });

      it('should get tx history from cache and bc mixed', function(done) {
        this.timeout(10000);
        var _cache = Defaults.CONFIRMATIONS_TO_START_CACHING;
        Defaults.CONFIRMATIONS_TO_START_CACHING = 10;
        helpers.stubHistory(1000, 10000); //(0->49)
        let limit = 20;
        let allTxs = [];

        // this call is to fill the cache
        server.getTxHistory({ limit: limit }, function(err, txs, fromCache) {
          should.not.exist(err);
          fromCache.should.equal(false);
          should.exist(txs);
          txs.length.should.equal(limit);
          _.first(txs).id.should.equal('id0');

          allTxs = allTxs.concat(txs);

          let i = limit;
          let cont = true;

          async.doWhilst(
            next => {
              server.getTxHistory({ skip: i, limit: limit }, function(err, txs, fromCache) {
                should.not.exist(err);
                if (txs && txs.length < 20) {
                  cont = false;
                  return next();
                }
                fromCache.should.equal(true);
                should.exist(txs);
                allTxs = allTxs.concat(txs);
                _.first(txs).id.should.equal('id' + i);
                i += limit;
                next();
              });
            },
            () => {
              return cont;
            },
            err => {
              should.not.exist(err);
              let i = 0;
              _.each(allTxs, function(x) {
                x.id.should.equal('id' + i);
                i++;
              });
              Defaults.CONFIRMATIONS_TO_START_CACHING = _cache;
              done();
            }
          );
        });
      });

      it('should download history with prime page size and total txs', function(done) {
        this.timeout(10000);
        var _cache = Defaults.CONFIRMATIONS_TO_START_CACHING;
        Defaults.CONFIRMATIONS_TO_START_CACHING = 10;
        helpers.stubHistory(997, 10000); //(0->49)
        let limit = 17;
        let allTxs = [];

        // this call is to fill the cache
        server.getTxHistory({ limit: limit }, function(err, txs, fromCache) {
          should.not.exist(err);
          fromCache.should.equal(false);
          should.exist(txs);
          txs.length.should.equal(limit);
          _.first(txs).id.should.equal('id0');

          allTxs = allTxs.concat(txs);

          let i = limit;
          let cont = true;

          async.doWhilst(
            next => {
              server.getTxHistory({ skip: i, limit: limit }, function(err, txs, fromCache) {
                should.not.exist(err);
                if (txs && txs.length < limit) {
                  cont = false;
                  return next();
                }
                fromCache.should.equal(true);
                should.exist(txs);
                allTxs = allTxs.concat(txs);
                _.first(txs).id.should.equal('id' + i);
                i += limit;
                next();
              });
            },
            () => {
              return cont;
            },
            err => {
              should.not.exist(err);
              let i = 0;
              _.each(allTxs, function(x) {
                x.id.should.equal('id' + i);
                i++;
              });
              Defaults.CONFIRMATIONS_TO_START_CACHING = _cache;
              done();
            }
          );
        });
      });

      it('should download history with stream cache> page', function(done) {
        this.timeout(10000);
        var _cache = Defaults.CONFIRMATIONS_TO_START_CACHING;
        Defaults.CONFIRMATIONS_TO_START_CACHING = 100;
        helpers.stubHistory(997, 10000); //(0->49)
        let limit = 17;
        let allTxs = [];

        // this call is to fill the cache
        server.getTxHistory({ limit: limit }, function(err, txs, fromCache) {
          should.not.exist(err);
          fromCache.should.equal(false);
          should.exist(txs);
          txs.length.should.equal(limit);
          _.first(txs).id.should.equal('id0');

          allTxs = allTxs.concat(txs);

          let i = limit;
          let cont = true;

          async.doWhilst(
            next => {
              server.getTxHistory({ skip: i, limit: limit }, function(err, txs, fromCache) {
                should.not.exist(err);
                if (txs && txs.length < limit) {
                  cont = false;
                  return next();
                }
                if (i > 100) fromCache.should.equal(true);
                should.exist(txs);
                allTxs = allTxs.concat(txs);
                _.first(txs).id.should.equal('id' + i);
                i += limit;
                next();
              });
            },
            () => {
              return cont;
            },
            err => {
              should.not.exist(err);
              let i = 0;
              _.each(allTxs, function(x) {
                x.id.should.equal('id' + i);
                i++;
              });
              Defaults.CONFIRMATIONS_TO_START_CACHING = _cache;
              done();
            }
          );
        });
      });
    });

    it('should get tx history from insight, in 2 overlapping pages', function(done) {
      helpers.stubHistory(300, BCHEIGHT);
      server.getTxHistory({ limit: 25 }, function(err, txs, fromCache) {
        should.not.exist(err);
        fromCache.should.equal(false);
        txs.length.should.equal(25);

        // no cache
        server.getTxHistory({ skip: 5, limit: 21 }, function(err, txs2, fromCache) {
          should.not.exist(err);
          fromCache = !!fromCache;
          fromCache.should.equal(false);
          should.exist(txs2);
          txs2.length.should.equal(21);
          var i = 0;
          _.each(txs, function(tx) {
            tx.txid.should.equal('txid' + i++);
          });
          var i = 5;
          _.each(txs2, function(tx) {
            tx.txid.should.equal('txid' + i++);
          });
          done();
        });
      });
    });

    it('should include raw tx in includeExtendedInfo is passed', function(done) {
      var external = '18PzpUFkFZE8zKWUPvfykkTxmB9oMR8qP7';

      helpers.stubUtxos(server, wallet, [1, 2], function(utxos) {
        var txOpts = {
          outputs: [
            {
              toAddress: external,
              amount: 0.3e8
            }
          ],
          feePerKb: 100e2,
          customData: {
            test: true
          }
        };

        helpers.createAndPublishTx(server, txOpts, TestData.copayers[0].privKey_1H_0, function(tx) {
          should.exist(tx);

          var signatures = helpers.clientSign(tx, TestData.copayers[0].xPrivKey_44H_0H_0H);
          server.signTx(
            {
              txProposalId: tx.id,
              signatures: signatures
            },
            function(err, tx) {
              should.not.exist(err);

              helpers.stubBroadcast(tx.txid);
              server.broadcastTx(
                {
                  txProposalId: tx.id
                },
                function(err, txp) {
                  should.not.exist(err);
                  var t = new Date().toISOString();
                  var txs = [
                    {
                      id: 1,
                      txid: txp.txid,
                      confirmations: 1,
                      blockTime: t,
                      size: 226,
                      category: 'send',
                      address: external,
                      satoshis: 0.5e8,
                      height: 1000
                    },
                    {
                      id: 2,
                      txid: txp.txid,
                      confirmations: 1,
                      category: 'send',
                      blockTime: t,
                      satoshis: 0.3e8,
                      address: external,
                      height: 1000
                    },
                    {
                      id: 3,
                      txid: txp.txid,
                      confirmations: 1,
                      blockTime: t,
                      satoshis: 5460,
                      category: 'fee',
                      height: 1000
                    }
                  ];

                  helpers.stubHistory(null, null, txs);
                  helpers.stubCheckData(blockchainExplorer, server, wallet.coin == 'bch', () => {
                    server.getTxHistory(
                      {
                        includeExtendedInfo: true
                      },
                      function(err, txs) {
                        should.not.exist(err);
                        should.exist(txs);
                        txs.length.should.equal(1);
                        var tx = txs[0];

                        tx.raw.should.contain('00000000');
                        tx.createdOn.should.equal(txp.createdOn);

                        tx.action.should.equal('sent');
                        tx.amount.should.equal(0.8e8);
                        tx.addressTo.should.equal(external);
                        tx.actions.length.should.equal(1);
                        tx.actions[0].type.should.equal('accept');
                        done();
                      }
                    );
                  });
                }
              );
            }
          );
        });
      });
    });

    it('should get tx history with accepted proposal, multisend', function(done) {
      var external = '18PzpUFkFZE8zKWUPvfykkTxmB9oMR8qP7';

      helpers.stubUtxos(server, wallet, [1, 2], function(utxos) {
        var txOpts = {
          outputs: [
            {
              toAddress: external,
              amount: 0.5e8,
              message: undefined // no message
            },
            {
              toAddress: external,
              amount: 0.3e8,
              message: 'message #2'
            }
          ],
          feePerKb: 100e2,
          message: 'some message',
          customData: {
            test: true
          }
        };

        helpers.createAndPublishTx(server, txOpts, TestData.copayers[0].privKey_1H_0, function(tx) {
          should.exist(tx);

          var signatures = helpers.clientSign(tx, TestData.copayers[0].xPrivKey_44H_0H_0H);
          server.signTx(
            {
              txProposalId: tx.id,
              signatures: signatures
            },
            function(err, tx) {
              should.not.exist(err);

              helpers.stubBroadcast(tx.txid);
              server.broadcastTx(
                {
                  txProposalId: tx.id
                },
                function(err, txp) {
                  should.not.exist(err);
                  var t = new Date().toISOString();
                  var txs = [
                    {
                      id: 1,
                      txid: txp.txid,
                      confirmations: 1,
                      blockTime: t,
                      size: 226,
                      category: 'send',
                      address: external,
                      satoshis: 0.5e8,
                      height: 1000
                    },
                    {
                      id: 2,
                      txid: txp.txid,
                      confirmations: 1,
                      category: 'send',
                      blockTime: t,
                      satoshis: 0.3e8,
                      address: external,
                      height: 1000
                    },
                    {
                      id: 3,
                      txid: txp.txid,
                      confirmations: 1,
                      blockTime: t,
                      satoshis: 5460,
                      category: 'fee',
                      height: 1000
                    }
                  ];

                  helpers.stubHistory(null, null, txs);
                  helpers.stubCheckData(blockchainExplorer, server, wallet.coin == 'bch', () => {
                    server.getTxHistory({}, function(err, txs) {
                      should.not.exist(err);
                      should.exist(txs);
                      txs.length.should.equal(1);
                      var tx = txs[0];
                      tx.createdOn.should.equal(txp.createdOn);
                      tx.action.should.equal('sent');
                      tx.amount.should.equal(0.8e8);

                      should.not.exist(tx.raw);
                      tx.message.should.equal('some message');
                      tx.addressTo.should.equal(external);
                      tx.actions.length.should.equal(1);
                      tx.actions[0].type.should.equal('accept');
                      tx.actions[0].copayerName.should.equal('copayer 1');
                      tx.outputs[0].address.should.equal(external);
                      tx.outputs[0].amount.should.equal(0.5e8);
                      should.not.exist(tx.outputs[0].message);
                      should.not.exist(tx.outputs[0]['isMine']);
                      should.not.exist(tx.outputs[0]['isChange']);
                      tx.outputs[1].address.should.equal(external);
                      tx.outputs[1].amount.should.equal(0.3e8);
                      should.exist(tx.outputs[1].message);
                      tx.outputs[1].message.should.equal('message #2');
                      should.exist(tx.customData);
                      should.exist(tx.customData['test']);
                      done();
                    });
                  });
                }
              );
            }
          );
        });
      });
    });
    it.skip('should get various paginated tx history', function(done) {
      var testCases = [
        {
          opts: {},
          expected: [50, 40, 30, 20, 10]
        },
        {
          opts: {
            skip: 1,
            limit: 3
          },
          expected: [40, 30, 20]
        },
        {
          opts: {
            skip: 1,
            limit: 2
          },
          expected: [40, 30]
        },
        {
          opts: {
            skip: 2
          },
          expected: [30, 20, 10]
        },
        {
          opts: {
            limit: 4
          },
          expected: [50, 40, 30, 20]
        },
        {
          opts: {
            skip: 0,
            limit: 3
          },
          expected: [50, 40, 30]
        },
        {
          opts: {
            skip: 0,
            limit: 0
          },
          expected: []
        },
        {
          opts: {
            skip: 4,
            limit: 10
          },
          expected: [10]
        },
        {
          opts: {
            skip: 20,
            limit: 1
          },
          expected: []
        }
      ];

      var timestamps = [50, 40, 30, 20, 10];
      var txs = _.map(timestamps, function(ts, idx) {
        return {
          txid: (idx + 1).toString(),
          confirmations: ts / 10,
          fees: 100,
          time: ts,
          inputs: [
            {
              address: 'external',
              amount: 500
            }
          ],
          outputs: [
            {
              address: mainAddresses[0].address,
              amount: 200
            }
          ]
        };
      });
      helpers.stubHistory(txs);

      async.each(
        testCases,
        function(testCase, next) {
          server.getTxHistory(testCase.opts, function(err, txs) {
            should.not.exist(err);
            should.exist(txs);
            _.pluck(txs, 'time').should.deep.equal(testCase.expected);
            next();
          });
        },
        done
      );
    });
    it.skip('should fail gracefully if unable to reach the blockchain', function(done) {
      blockchainExplorer.getTransactions = sinon.stub().callsArgWith(3, 'dummy error');
      server.getTxHistory({}, function(err, txs) {
        should.exist(err);
        err.toString().should.equal('dummy error');
        done();
      });
    });

    it('should handle ETH/w ERC20 history  history ', function(done) {
      helpers.stubHistory();
      helpers.stubHistory(null, null, TestData.historyETH);

      server.getTxHistory({}, function(err, txs) {
        should.not.exist(err);
        should.exist(txs);
        txs.length.should.equal(9);
        txs[2].should.deep.equal({
          id: '5ddbf28d4ff191801711a948',
          txid: '0xf992febe3257518c00c09ae96cafe988dfe5b625bbf5515b679807f650f58e88',
          confirmations: 0,
          blockheight: 8999242,
          // EVM amounts are wei, returned as exact decimal strings
          fees: '1100740000000000',
          time: 1574695599,
          size: undefined,
          amount: '0',
          action: 'sent',
          addressTo: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
          outputs: [{ address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', amount: '0' }],
          internal: [],
          dust: false,
          abiType:
            '{"type":"ERC20","name":"transfer","params":[{"name":"_to","value":"0xeca2486a6a213fb40537658d7360ab6221eb26be","type":"address"},{"name":"_tokenId","value":"3000000","type":"uint256"}]}',
          error: undefined,
          network: 'testnet',
          chain: 'ETH',
          data: '0x',
          nonce: 57,
          gasPrice: 2500000000,
          gasLimit: 163759,
          receipt: undefined,
          lowFees: false
        });
        done();
      });
    });

    it('should keep EVM history amounts and fees exact beyond Number.MAX_SAFE_INTEGER', function(done) {
      const base = Object.assign({}, TestData.historyETH[1], { chain: 'ETH', network: 'testnet' });
      helpers.stubHistory(null, null, [
        Object.assign({}, base, {
          txid: '0xreceive',
          satoshis: '11403428223533225922559',
          fee: '7000000000000000001'
        }),
        Object.assign({}, base, {
          txid: '0xsend',
          category: 'send',
          address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
          satoshis: '-9007199254740993',
          fee: 0
        })
      ]);

      server.getTxHistory({}, function(err, txs) {
        should.not.exist(err);
        const byTxid = _.keyBy(txs, 'txid');
        byTxid['0xreceive'].amount.should.equal('11403428223533225922559');
        byTxid['0xreceive'].fees.should.equal('7000000000000000001');
        byTxid['0xreceive'].outputs[0].amount.should.equal('11403428223533225922559');
        byTxid['0xsend'].amount.should.equal('9007199254740993');
        byTxid['0xsend'].fees.should.equal('0');
        done();
      });
    });

    it.skip('should set lowFees atribute for sub-superEconomy level fees on unconfirmed txs', function(done) {
      helpers.stubFeeLevels({
        24: 10000
      });
      var txs = [
        {
          txid: '1',
          confirmations: 0,
          fees: 100,
          time: 20,
          inputs: [
            {
              address: 'external',
              amount: 500
            }
          ],
          outputs: [
            {
              address: mainAddresses[0].address,
              amount: 200
            }
          ],
          size: 500
        },
        {
          txid: '2',
          confirmations: 0,
          fees: 6000,
          time: 20,
          inputs: [
            {
              address: 'external',
              amount: 500
            }
          ],
          outputs: [
            {
              address: mainAddresses[0].address,
              amount: 200
            }
          ],
          size: 500
        },
        {
          txid: '3',
          confirmations: 6,
          fees: 100,
          time: 20,
          inputs: [
            {
              address: 'external',
              amount: 500
            }
          ],
          outputs: [
            {
              address: mainAddresses[0].address,
              amount: 200
            }
          ],
          size: 500
        }
      ];
      helpers.stubHistory(txs, BCHEIGHT);
      server.getTxHistory({}, function(err, txs) {
        should.not.exist(err);
        var tx = txs[0];
        tx.feePerKb.should.equal(200);
        tx.lowFees.should.be.true;
        tx = txs[1];
        tx.feePerKb.should.equal(12000);
        tx.lowFees.should.be.false;
        tx = txs[2];
        tx.feePerKb.should.equal(200);
        should.not.exist(tx.lowFees);
        done();
      });
    });
    it.skip('should get tx history even if fee levels are unavailable', function(done) {
      blockchainExplorer.estimateFee = sinon.stub().yields('dummy error');
      var txs = [
        {
          txid: '1',
          confirmations: 1,
          fees: 100,
          time: 20,
          inputs: [
            {
              address: 'external',
              amount: 500
            }
          ],
          outputs: [
            {
              address: mainAddresses[0].address,
              amount: 200
            }
          ],
          size: 500
        }
      ];
      helpers.stubHistory(txs);
      server.getTxHistory({}, function(err, txs) {
        should.not.exist(err);
        var tx = txs[0];
        tx.feePerKb.should.equal(200);
        should.not.exist(tx.foreignCrafted);
        should.not.exist(tx.lowFees);
        done();
      });
    });

    it.skip('should handle outgoing txs where fee > amount', function(done) {
      var x = _.cloneDeep([HugeTxs[0]]);
      x[0].vin[118].addr = mainAddresses[0].address;
      helpers.stubHistory(x);

      server.getTxHistory({}, function(err, txs) {
        should.not.exist(err);
        should.exist(txs);
        txs.length.should.equal(1);
        var tx = txs[0];
        tx.action.should.equal('sent');
        tx.amount.should.equal(3002982);
        tx.fees.should.equal(10000000);
        tx.outputs[0].address.should.equal('1DVhaBdbp5mx5Y8zR1qR9NBiQtrgL9ZNQs');
        tx.outputs[0].amount.should.equal(500000000);
        tx.foreignCrafted.should.equal(true);
        done();
      });
    });

    it.skip('should handle incoming txs with fee > incoming', function(done) {
      var x = _.cloneDeep([HugeTxs[1]]);

      x[0].vout[43].scriptPubKey.addresses = [mainAddresses[0].address];
      helpers.stubHistory(x);

      server.getTxHistory({}, function(err, txs) {
        should.not.exist(err);
        should.exist(txs);
        txs.length.should.equal(1);
        var tx = txs[0];
        tx.action.should.equal('received');
        tx.amount.should.equal(3002982);
        tx.fees.should.equal(130700);
        done();
      });
    });
  });

  describe.skip('Downloading history', function() {
    var h;
    beforeEach(function(done) {
      blockchainExplorer.getBlockchainHeight = sinon.stub().callsArgWith(0, null, 1000, 'hash');
      h = helpers.historyCacheTest(200);
      helpers.stubHistory(h, BCHEIGHT);
      server.storage.clearTxHistoryCache(server.walletId, function() {
        done();
      });
    });

    it('from 0 to 200, two times, in order', function(done) {
      async.eachSeries(
        _.range(0, 200, 5),
        function(i, next) {
          server.getTxHistory(
            {
              skip: i,
              limit: 5
            },
            function(err, txs, fromCache) {
              should.not.exist(err);
              should.exist(txs);
              txs.length.should.equal(5);
              var s = h.slice(i, i + 5);
              _.pluck(txs, 'txid').should.deep.equal(_.pluck(s, 'txid'));
              fromCache.should.equal(false);
              next();
            }
          );
        },
        function() {
          async.eachSeries(
            _.range(0, 200, 5),
            function(i, next) {
              server.getTxHistory(
                {
                  skip: i,
                  limit: 5
                },
                function(err, txs, fromCache) {
                  should.not.exist(err);
                  should.exist(txs);
                  txs.length.should.equal(5);
                  var s = h.slice(i, i + 5);
                  _.pluck(txs, 'txid').should.deep.equal(_.pluck(s, 'txid'));
                  fromCache.should.equal(i >= Defaults.CONFIRMATIONS_TO_START_CACHING && i < 200);
                  next();
                }
              );
            },
            done
          );
        }
      );
    });

    it('from 0 to 200, two times, random', function(done) {
      var indexes = _.range(0, 200, 5);
      async.eachSeries(
        _.shuffle(indexes),
        function(i, next) {
          server.getTxHistory(
            {
              skip: i,
              limit: 5
            },
            function(err, txs, fromCache) {
              should.not.exist(err);
              should.exist(txs);
              txs.length.should.equal(5);
              var s = h.slice(i, i + 5);
              _.pluck(txs, 'txid').should.deep.equal(_.pluck(s, 'txid'));
              fromCache.should.equal(false);
              next();
            }
          );
        },
        function() {
          async.eachSeries(
            _.range(0, 190, 7),
            function(i, next) {
              server.getTxHistory(
                {
                  skip: i,
                  limit: 7
                },
                function(err, txs, fromCache) {
                  should.not.exist(err);
                  should.exist(txs);
                  txs.length.should.equal(7);
                  var s = h.slice(i, i + 7);
                  _.pluck(txs, 'txid').should.deep.equal(_.pluck(s, 'txid'));
                  fromCache.should.equal(i >= Defaults.CONFIRMATIONS_TO_START_CACHING);
                  next();
                }
              );
            },
            done
          );
        }
      );
    });

    it('from 0 to 200, two times, random, with resets', function(done) {
      var indexes = _.range(0, 200, 5);
      async.eachSeries(
        _.shuffle(indexes),
        function(i, next) {
          server.getTxHistory(
            {
              skip: i,
              limit: 5
            },
            function(err, txs, fromCache) {
              should.not.exist(err);
              should.exist(txs);
              txs.length.should.equal(5);
              var s = h.slice(i, i + 5);
              _.pluck(txs, 'txid').should.deep.equal(_.pluck(s, 'txid'));
              fromCache.should.equal(false);
              next();
            }
          );
        },
        function() {
          async.eachSeries(
            _.range(0, 200, 5),
            function(i, next) {
              function resetCache(cb) {
                if (!(i % 25)) {
                  storage.softResetTxHistoryCache(server.walletId, function() {
                    return cb(true);
                  });
                } else {
                  return cb(false);
                }
              }

              resetCache(function(reset) {
                server.getTxHistory(
                  {
                    skip: i,
                    limit: 5
                  },
                  function(err, txs, fromCache) {
                    should.not.exist(err);
                    should.exist(txs);
                    txs.length.should.equal(5);
                    var s = h.slice(i, i + 5);
                    _.pluck(txs, 'txid').should.deep.equal(_.pluck(s, 'txid'));
                    fromCache.should.equal(i >= Defaults.CONFIRMATIONS_TO_START_CACHING && !reset);
                    next();
                  }
                );
              });
            },
            done
          );
        }
      );
    });
  });
});
