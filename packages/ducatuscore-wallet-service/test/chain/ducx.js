'use strict';

var _ = require('lodash');
var async = require('async');
var chai = require('chai');
var mongodb = require('mongodb');
var should = chai.should();
var { ChainService } = require('../../ts_build/lib/chain');
var { DucxChain } = require('../../ts_build/lib/chain/ducx');
var { WalletService } = require('../../ts_build/lib/server');


describe('Chain DUCX', function() {
 
  it('should transform addresses to the db', function() {

    let x = {address: '0x01'};
    ChainService.addressToStorageTransform('ducx', 'abc', x);
    x.address.should.equal('0x01:abc');
  });

  it('should transform addresses from the db', function() {

    let x = {address: '0x01:dfg'};
    ChainService.addressFromStorageTransform('ducx', 'dfg', x);
    x.address.should.equal('0x01');
  });

  describe('send max fees', function() {
    const quotedRate = 692000000000007;
    const balance = '20000000000000001234';
    const address = '0x0000000000000000000000000000000000000001';
    const wallet = { chain: 'ducx', network: 'livenet' };
    let server;
    let account;

    beforeEach(function() {
      server = Object.create(WalletService.prototype);
      account = { nonce: 53, pendingNonce: 53, balance };
      server.getWallet = (_opts, cb) => cb(null, wallet);
      server.getFeeLevels = (_opts, cb) => cb(null, [{ level: 'normal', feePerKb: quotedRate }]);
      server.getMainAddresses = (_opts, cb) => cb(null, [{ address }]);
      server.getPendingTxs = (_opts, cb) => cb(null, []);
      server._getBlockchainExplorer = () => ({
        getSendMaxState(from, cb) {
          from.should.equal(address);
          cb(null, account);
        }
      });
    });

    it('accepts a DWS quote above the custom fee limit', function(done) {
      server.getSendMaxInfo({ feePerKb: quotedRate }, (err, info) => {
        should.not.exist(err);
        info.feePerKb.should.equal(quotedRate);
        info.amount.should.equal('5467999999999854000');
        Number(info.amount).toLocaleString('fullwide', { useGrouping: false }).should.equal(info.amount);
        (BigInt(balance) - BigInt(info.amount) - BigInt(quotedRate) * 21000n).toString().should.equal('234');
        done();
      });
    });

    it('uses the closest compatible amount below a power-of-two boundary', function(done) {
      const feePerKb = 1000000000;
      const availableAmount = (18446744073709551615n + BigInt(feePerKb) * 21000n).toString();
      account.balance = availableAmount;
      server.getSendMaxInfo({ feePerKb }, (err, info) => {
        should.not.exist(err);
        info.amount.should.equal('18446744073709550000');
        Number(info.amount).toLocaleString('fullwide', { useGrouping: false }).should.equal(info.amount);
        done();
      });
    });

    it('uses the current normal rate when no rate is specified', function(done) {
      server.getSendMaxInfo({}, (err, info) => {
        should.not.exist(err);
        info.feePerKb.should.equal(quotedRate);
        done();
      });
    });

    it('rejects a rate above the limit when DWS did not quote it', function(done) {
      server.getSendMaxInfo({ feePerKb: quotedRate + 1 }, err => {
        err.message.should.equal('Invalid fee per KB');
        done();
      });
    });

    it('returns an insufficient fee error when the quote consumes the balance', function(done) {
      account.balance = '14532000000000147000';
      server.getSendMaxInfo({ feePerKb: quotedRate }, err => {
        err.code.should.equal('INSUFFICIENT_FUNDS_FOR_FEE');
        done();
      });
    });

    it('does not quote a send max with funds reserved by a pending transaction on the node', function(done) {
      account.balance = '43422480730299705060';
      account.pendingNonce = 54;
      server.getSendMaxInfo({ feePerKb: quotedRate }, err => {
        err.code.should.equal('LOCKED_FUNDS');
        done();
      });
    });

    it('uses the fresh balance and deducts funds locked by DWS proposals', function(done) {
      account.balance = '2344480730299705060';
      server.getBalance = (_opts, cb) => cb(null, { availableAmount: '43422480730299705060' });
      server.getPendingTxs = (_opts, cb) => cb(null, [{ outputs: [{ amount: '1000000000000000000' }] }]);
      const feePerKb = 1000000000;
      server.getSendMaxInfo({ feePerKb }, (err, info) => {
        should.not.exist(err);
        info.amount.should.equal('1344459730299705000');
        done();
      });
    });

    it('uses the exact gas cost to quote and validate a send-max proposal', function(done) {
      const gasPrice = 692000000000002;
      const gasLimit = 21000;
      server.getFeeLevels = (_opts, cb) => cb(null, [{ level: 'normal', feePerKb: gasPrice }]);

      server.getSendMaxInfo({ feePerKb: gasPrice }, (err, info) => {
        should.not.exist(err);
        info.amount.should.equal('5467999999999959000');

        const chain = new DucxChain();
        chain.checkTx = () => null;
        const proposal = { from: address, nonce: 53, outputs: [{ amount: info.amount }], gasPrice, gasLimit, fee: info.fee };
        chain.selectTxInputs(server, proposal, wallet, { fee: info.fee }, validationErr => {
          should.not.exist(validationErr);
          done();
        });
      });
    });

    it('rechecks the node when a legacy send-max proposal arrives', function(done) {
      account.pendingNonce = 54;
      const proposal = { from: address, nonce: 53 };
      new DucxChain().selectTxInputs(server, proposal, wallet, { fee: 14532000000000147000 }, err => {
        err.code.should.equal('LOCKED_FUNDS');
        done();
      });
    });

    it('rejects a send-max proposal with an out-of-date nonce after confirmation', function(done) {
      account.nonce = account.pendingNonce = 54;
      const proposal = { from: address, nonce: 53 };
      new DucxChain().selectTxInputs(server, proposal, wallet, { fee: 14532000000000147000 }, err => {
        err.code.should.equal('TX_NONCE_CONFLICT');
        done();
      });
    });

    it('reserves enough balance when the draft recovers a higher gas price from the numeric fee', async function() {
      const feePerKb = 9007199254740985;
      const gasLimit = 21000;
      const availableAmount = '189151184349560707234';
      server.getFeeLevels = (_opts, cb) => cb(null, [{ level: 'normal', feePerKb }]);
      account.balance = availableAmount;
      const info = await new Promise((resolve, reject) => {
        server.getSendMaxInfo({ feePerKb }, (err, result) => (err ? reject(err) : resolve(result)));
      });

      const draft = await new DucxChain().getFee(server, { coin: 'ducx', network: 'livenet' }, {
        feeLevel: 'normal',
        fee: info.fee,
        outputs: [{ amount: info.amount, gasLimit }]
      });
      draft.gasPrice.should.equal(feePerKb + 1);
      info.amount.should.equal('1234');
      (BigInt(info.amount) + BigInt(draft.gasPrice) * BigInt(gasLimit)).toString().should.equal(availableAmount);
    });
  });
});

