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
    let server;

    beforeEach(function() {
      server = Object.create(WalletService.prototype);
      server.getWallet = (_opts, cb) => cb(null, { chain: 'ducx', network: 'livenet' });
      server.getFeeLevels = (_opts, cb) => cb(null, [{ level: 'normal', feePerKb: quotedRate }]);
      server.getBalance = (_opts, cb) => cb(null, { availableAmount: balance });
    });

    it('accepts a DWS quote above the custom fee limit', function(done) {
      server.getSendMaxInfo({ feePerKb: quotedRate }, (err, info) => {
        should.not.exist(err);
        info.feePerKb.should.equal(quotedRate);
        info.amount.should.equal('5467999999999854234');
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
      server.getBalance = (_opts, cb) => cb(null, { availableAmount: '14532000000000147000' });
      server.getSendMaxInfo({ feePerKb: quotedRate }, err => {
        err.code.should.equal('INSUFFICIENT_FUNDS_FOR_FEE');
        done();
      });
    });

    it('uses the exact gas cost to quote and validate a send-max proposal', function(done) {
      const gasPrice = 692000000000002;
      const gasLimit = 21000;
      server.getFeeLevels = (_opts, cb) => cb(null, [{ level: 'normal', feePerKb: gasPrice }]);
      server.getBalance = (_opts, cb) => cb(null, { totalAmount: balance, availableAmount: balance });

      server.getSendMaxInfo({ feePerKb: gasPrice }, (err, info) => {
        should.not.exist(err);
        info.amount.should.equal('5467999999999959234');

        const chain = new DucxChain();
        chain.checkTx = () => null;
        const proposal = { outputs: [{ amount: info.amount }], gasPrice, gasLimit, fee: info.fee };
        chain.selectTxInputs(server, proposal, {}, {}, validationErr => {
          should.not.exist(validationErr);
          done();
        });
      });
    });
  });
});

