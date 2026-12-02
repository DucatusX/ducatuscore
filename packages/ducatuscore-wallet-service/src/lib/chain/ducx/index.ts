import { Transactions, Validation } from '@ducatuscore/crypto';
import { Web3 } from '@ducatuscore/crypto';
import _ from 'lodash';
import { IAddress } from 'src/lib/model/address';
import { IChain } from '..';
import { Common } from '../../common';
import { ClientError } from '../../errors/clienterror';
import logger from '../../logger';
import { lockedSumWei, toWeiBN, txpTotalWei } from '../weiamount';
const { toBN } = Web3.utils;

const Constants = Common.Constants;
const Defaults = Common.Defaults;
const Errors = require('../../errors/errordefinitions');

function gasPriceForFee(fee: number, gasLimit: number): number {
  return Number((fee / gasLimit).toFixed());
}

function legacyCompatibleSendMaxAmount(amount) {
  const numericAmount = Number(amount.toString());
  const roundedAmount = toWeiBN(numericAmount);
  if (roundedAmount.lte(amount)) return roundedAmount;

  // The legacy serializer rounds through a double. Use the preceding positive double
  // if its current decimal representation would spend more than the wallet has.
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, numericAmount);
  const low = bits.getUint32(4);
  if (low === 0) bits.setUint32(0, bits.getUint32(0) - 1);
  bits.setUint32(4, (low - 1) >>> 0);
  return toWeiBN(bits.getFloat64(0));
}

export class DucxChain implements IChain {
  /**
   * Converts Ducatuscore Balance Response.
   * @param {Object} ducatuscoreBalance - { unconfirmed, confirmed, balance }
   * @param {BN} locked - Sum of txp.amount, in wei
   * @returns {Object} balance - Total amount & locked amount, as decimal strings in wei.
   */
  private convertDucatuscoreBalance(ducatuscoreBalance, locked) {
    const { confirmed, balance } = ducatuscoreBalance;
    // we ASUME all locked as confirmed, for ETH.
    const totalBN = toWeiBN(balance);
    const confirmedBN = toWeiBN(confirmed);
    const lockedBN = toWeiBN(locked);
    const convertedBalance = {
      totalAmount: totalBN.toString(),
      totalConfirmedAmount: confirmedBN.toString(),
      lockedAmount: lockedBN.toString(),
      lockedConfirmedAmount: lockedBN.toString(),
      availableAmount: totalBN.sub(lockedBN).toString(),
      availableConfirmedAmount: confirmedBN.sub(lockedBN).toString(),
      byAddress: []
    };
    return convertedBalance;
  }

  getSizeSafetyMargin() {
    return 0;
  }

  getInputSizeSafetyMargin() {
    return 0;
  }

  notifyConfirmations() {
    return false;
  }

  supportsMultisig() {
    return false;
  }

  getWalletBalance(server, wallet, opts, cb) {
    const bc = server._getBlockchainExplorer(wallet.chain || wallet.coin, wallet.network);

    if (opts.tokenAddress) {
      const isSwapContract = Defaults.DUCX_CONTRACTS.includes(opts.tokenAddress);
      if (!isSwapContract) {
        wallet.tokenAddress = opts.tokenAddress;
      }
    }

    bc.getBalance(wallet, (err, balance) => {
      if (err) {
        return cb(err);
      }
      server.getPendingTxs(opts, (err, txps) => {
        if (err) return cb(err);
        // Do not lock ducx multisig amount
        const lockedSum = lockedSumWei(txps);
        const convertedBalance = this.convertDucatuscoreBalance(balance, lockedSum);
        server.storage.fetchAddresses(server.walletId, (err, addresses: IAddress[]) => {
          if (err) return cb(err);
          if (addresses.length > 0) {
            const byAddress = [
              {
                address: addresses[0].address,
                path: addresses[0].path,
                amount: convertedBalance.totalAmount
              }
            ];
            convertedBalance.byAddress = byAddress;
          }
          return cb(null, convertedBalance);
        });
      });
    });
  }

  getWalletSendMaxInfo(server, wallet, opts, cb) {
    const calculateSendMax = (feeErr, feePerKb) => {
      if (feeErr) return cb(feeErr);
      if (!Number.isSafeInteger(feePerKb) || feePerKb < Defaults.MIN_FEE_PER_KB) {
        return cb(new ClientError('Invalid fee per KB'));
      }

      server.getMainAddresses({ reverse: true, limit: 1 }, (err, addresses) => {
        if (err) return cb(err);
        if (!addresses.length) return cb(Errors.INSUFFICIENT_FUNDS_FOR_FEE);

        this.getSendMaxState(server, wallet, addresses[0].address, (err, state) => {
          if (err) return cb(err);
          const gasLimit = Defaults.MIN_DUCX_GAS_LIMIT;
          const fee = Number(toWeiBN(feePerKb).muln(gasLimit).toString());
          // The client sends the numeric fee back and getFee derives the gas price from it.
          const proposalGasPrice = gasPriceForFee(fee, gasLimit);
          const reservedFee = toWeiBN(Math.max(feePerKb, proposalGasPrice)).muln(gasLimit);
          const amount = state.availableAmount.sub(reservedFee);
          if (amount.lten(0)) return cb(Errors.INSUFFICIENT_FUNDS_FOR_FEE);

          return cb(null, {
            utxosBelowFee: 0,
            amountBelowFee: 0,
            amount: legacyCompatibleSendMaxAmount(amount).toString(),
            feePerKb,
            fee
          });
        });
      });
    };

    if (_.isNumber(opts.feePerKb)) return calculateSendMax(null, opts.feePerKb);
    return server._getFeePerKb(wallet, opts, calculateSendMax);
  }

  private getSendMaxState(server, wallet, address: string, cb) {
    const bc = server._getBlockchainExplorer(wallet.chain || wallet.coin, wallet.network);
    if (!bc) return cb(new Error('Could not get blockchain explorer instance'));

    bc.getSendMaxState(address, (err, state) => {
      if (err) return cb(err);
      if (state.pendingNonce > state.nonce) return cb(Errors.LOCKED_FUNDS);

      server.getPendingTxs({}, (err, txps) => {
        if (err) return cb(err);
        const totalAmount = toWeiBN(state.balance);
        return cb(null, {
          nonce: state.nonce,
          totalAmount,
          availableAmount: totalAmount.sub(lockedSumWei(txps))
        });
      });
    });
  }

  getDustAmountValue() {
    return 0;
  }

  getTransactionCount(server, wallet, from) {
    return new Promise((resolve, reject) => {
      server._getTransactionCount(wallet, from, (err, nonce) => {
        if (err) return reject(err);
        return resolve(nonce);
      });
    });
  }

  getChangeAddress() {}

  checkDust(output, opts) {}

  getFee(server, wallet, opts) {
    return new Promise(resolve => {
      server._getFeePerKb(wallet, opts, async (err, inFeePerKb) => {
        let feePerKb = inFeePerKb;
        let gasPrice = inFeePerKb;
        const { from } = opts;
        const { coin, network } = wallet;
        let inGasLimit = 0; // Per recepient gas limit
        let gasLimit = 0; // Gas limit for all recepients. used for contract interactions that rollup recepients
        let fee = 0;
        const defaultGasLimit = this.getDefaultGasLimit(opts);
        const isSendMax = _.isNumber(opts.fee);
        let outputAddresses = []; // Parameter for MuliSend contract
        let outputAmounts = []; // Parameter for MuliSend contract
        let totalValue = toBN(0); // Parameter for MuliSend contract

        for (let output of opts.outputs) {
          if (opts.multiSendContractAddress) {
            outputAddresses.push(output.toAddress);
            outputAmounts.push(toBN(output.amount));
            if (!opts.tokenAddress) {
              totalValue = totalValue.add(toBN(output.amount));
            }
            inGasLimit += output.gasLimit ? output.gasLimit : defaultGasLimit;
            continue;
          } else if (!output.gasLimit) {
            try {
              const to = opts.tokenAddress
                ? opts.tokenAddress
                : opts.multisigContractAddress
                ? opts.multisigContractAddress
                : output.toAddress;
              const value = opts.tokenAddress || opts.multisigContractAddress ? 0 : output.amount;
              inGasLimit = await server.estimateGas({
                coin,
                network,
                from,
                to,
                value,
                data: output.data,
                gasPrice,
                noGasBuffer: isSendMax
              });
              output.gasLimit = inGasLimit || defaultGasLimit;
            } catch (err) {
              output.gasLimit = defaultGasLimit;
            }
          } else {
            inGasLimit = output.gasLimit;
          }
          if (isSendMax) {
            // This is used for sendmax
            gasPrice = feePerKb = gasPriceForFee(opts.fee, inGasLimit || defaultGasLimit);
          }
          gasLimit = inGasLimit || defaultGasLimit;
          fee += feePerKb * gasLimit;
        }

        return resolve({ feePerKb, gasPrice, gasLimit, fee });
      });
    });
  }

  getDucatuscoreTx(txp, opts = { signed: true }) {
    const { data, outputs, tokenAddress, tokenId } = txp;
    const isERC20 = tokenAddress;
    const isERC721 = isERC20 && tokenId;

    let chain = isERC721 ? 'DUCXERC721' : isERC20 ? 'DUCXERC20' : 'DUCX';

    const recipients = outputs.map(output => {
      return {
        amount: output.amount,
        address: output.toAddress,
        data: output.data,
        gasLimit: output.gasLimit
      };
    });
    // Backwards compatibility DWC <= 8.9.0
    if (data) {
      recipients[0].data = data;
    }
    const unsignedTxs = [];

    for (let index = 0; index < recipients.length; index++) {
      let params = {
        ...recipients[index],
        nonce: Number(txp.nonce) + Number(index),
        recipients: [recipients[index]]
      };
      unsignedTxs.push(Transactions.create({ ...txp, chain, ...params }));
    }

    let tx = {
      uncheckedSerialize: () => unsignedTxs,
      txid: () => txp.txid,
      toObject: () => {
        let ret = _.clone(txp);
        ret.outputs[0].satoshis = ret.outputs[0].amount;
        return ret;
      },
      getFee: () => {
        return txp.fee;
      },
      getChangeOutput: () => null
    };

    if (opts.signed) {
      const sigs = txp.getCurrentSignatures();
      sigs.forEach(x => {
        this.addSignaturesToDucatuscoreTx(tx, txp.inputs, txp.inputPaths, x.signatures, x.xpub);
      });
    }

    return tx;
  }

  getDefaultGasLimit(opts) {
    if (opts.isContractCall) {
      return Defaults.DEFAULT_DUCX_CONTRACT_GAS_LIMIT;
    } else if (opts.tokenAddress) {
      return Defaults.DEFAULT_DUCX_ERC20_GAS_LIMIT;
    }

    return Defaults.DEFAULT_DUCX_GAS_LIMIT;
  }

  convertFeePerKb(p, feePerKb) {
    return [p, feePerKb];
  }

  checkTx(txp) {
    try {
      const tx = this.getDucatuscoreTx(txp);
    } catch (ex) {
      logger.debug('Error building Ducatuscore transaction: %o', ex);
      return ex;
    }

    return null;
  }

  checkTxUTXOs(server, txp, opts, cb) {
    return cb();
  }

  selectTxInputs(server, txp, wallet, opts, cb) {
    const checkBalance = (err, balance) => {
      if (err) return cb(err);

      const totalAmount = toWeiBN(balance.totalAmount);
      const availableAmount = toWeiBN(balance.availableAmount);

      const txpTotalAmount = txpTotalWei(txp);
      const fee =
        txp.outputs?.length === 1 && Number.isSafeInteger(txp.gasPrice) && Number.isSafeInteger(txp.gasLimit)
          ? toWeiBN(txp.gasPrice).mul(toWeiBN(txp.gasLimit))
          : toWeiBN(txp.fee);

      if (totalAmount.lt(txpTotalAmount)) {
        return cb(Errors.INSUFFICIENT_FUNDS);
      } else if (availableAmount.lt(txpTotalAmount)) {
        return cb(Errors.LOCKED_FUNDS);
      } else {
        if (opts.tokenAddress || opts.multisigContractAddress) {
          // ETH linked wallet balance
          server.getBalance({}, (err, ethBalance) => {
            if (err) return cb(err);
            const fee = toWeiBN(txp.fee);
            if (toWeiBN(ethBalance.totalAmount).lt(fee)) {
              return cb(this.getInsufficientFeeError(txp));
            } else if (toWeiBN(ethBalance.availableAmount).lt(fee)) {
              return cb(this.getLockedFeeError(txp));
            } else {
              return cb(this.checkTx(txp));
            }
          });
        } else if (availableAmount.sub(fee).lt(txpTotalAmount)) {
          return cb(
            new ClientError(
              Errors.codes.INSUFFICIENT_FUNDS_FOR_FEE,
              `${Errors.INSUFFICIENT_FUNDS_FOR_FEE.message}. RequiredFee: ${txp.fee}`,
              {
                requiredFee: txp.fee
              }
            )
          );
        } else {
          return cb(this.checkTx(txp));
        }
      }
    };

    // Older clients pass the fee from Send Max without the sendMax flag.
    const isNativeSendMax = !opts.tokenAddress && !opts.multisigContractAddress && (opts.sendMax || _.isNumber(opts.fee));
    if (!isNativeSendMax) return server.getBalance({ wallet, tokenAddress: opts.tokenAddress }, checkBalance);

    this.getSendMaxState(server, wallet, txp.from, (err, state) => {
      if (err) return cb(err);
      if (Number(txp.nonce) !== state.nonce) return cb(Errors.TX_NONCE_CONFLICT);
      return checkBalance(null, state);
    });
  }

  getInsufficientFeeError(txp) {
    return new ClientError(
      Errors.codes.INSUFFICIENT_DUCX_FEE,
      `${Errors.INSUFFICIENT_DUCX_FEE.message}. RequiredFee: ${txp.fee}`,
      {
        requiredFee: txp.fee
      }
    );
  }

  getLockedFeeError(txp) {
    return new ClientError(Errors.codes.LOCKED_DUCX_FEE, `${Errors.LOCKED_DUCX_FEE.message}. RequiredFee: ${txp.fee}`, {
      requiredFee: txp.fee
    });
  }

  checkUtxos(opts) {}

  checkValidTxAmount(output): boolean {
    try {
      if (
        output.amount == null ||
        output.amount < 0 ||
        isNaN(output.amount) ||
        Web3.utils.toBN(output.amount).toString() !== output.amount.toString()
      ) {
        throw new Error('output.amount is not a valid value: ' + output.amount);
      }
      return true;
    } catch (err) {
      logger.warn(`Invalid output amount (${output.amount}) in checkValidTxAmount: $o`, err);
      return false;
    }
  }

  isUTXOChain() {
    return false;
  }
  isSingleAddress() {
    return true;
  }

  addressFromStorageTransform(network, address): void {
    if (network != 'livenet') {
      const x = address.address.indexOf(':' + network);
      if (x >= 0) {
        address.address = address.address.substr(0, x);
      }
    }
  }

  addressToStorageTransform(network, address): void {
    if (network != 'livenet') address.address += ':' + network;
  }

  addSignaturesToDucatuscoreTx(tx, inputs, inputPaths, signatures, xpub) {
    if (signatures.length === 0) {
      throw new Error('Signatures Required');
    }

    const chain = 'DUCX'; // TODO use lowercase always to avoid confusion
    const unsignedTxs = tx.uncheckedSerialize();
    const signedTxs = [];
    for (let index = 0; index < signatures.length; index++) {
      const signed = Transactions.applySignature({
        chain,
        tx: unsignedTxs[index],
        signature: signatures[index]
      });
      signedTxs.push(signed);

      // ducatuscore users id for txid...
      tx.id = Transactions.getHash({ tx: signed, chain });
    }
    tx.uncheckedSerialize = () => signedTxs;
  }

  validateAddress(wallet, inaddr, opts) {
    const chain = 'ducx';
    const isValidTo = Validation.validateAddress(chain, wallet.network, inaddr);
    if (!isValidTo) {
      throw Errors.INVALID_ADDRESS;
    }
    const isValidFrom = Validation.validateAddress(chain, wallet.network, opts.from);
    if (!isValidFrom) {
      throw Errors.INVALID_ADDRESS;
    }
    return;
  }

  onCoin(coin) {
    return null;
  }

  onTx(tx) {
    // TODO: Multisig ERC20 - Internal txs ¿?
    let tokenAddress;
    let multisigContractAddress;
    let address;
    let amount;
    if (tx.abiType && tx.abiType.type === 'ERC20') {
      tokenAddress = tx.to;
      address = Web3.utils.toChecksumAddress(tx.abiType.params[0].value);
      amount = tx.abiType.params[1].value;
    } else {
      address = tx.to;
      amount = tx.value;
    }
    return {
      txid: tx.txid,
      out: {
        address,
        amount,
        tokenAddress,
        multisigContractAddress
      }
    };
  }
}
