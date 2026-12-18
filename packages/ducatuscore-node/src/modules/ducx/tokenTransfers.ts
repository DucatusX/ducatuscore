import { Db } from 'mongodb';
import Web3 from 'web3';
import { Log } from 'web3-core';

export const mainnet = { chain: 'DUCX', network: 'mainnet' };
export const transferTopic = Web3.utils.keccak256('Transfer(address,address,uint256)');
export const stateId = 'DUCX:mainnet';

export interface Anchor {
  height: number;
  hash: string;
}

export interface TransferRange extends Anchor {
  first: number;
  revision: string;
  anchors: Anchor[];
}

export interface TransferState {
  _id: string;
  generation: number;
  owner?: string;
  expires?: number;
  range?: TransferRange;
}

export interface TokenTransfer {
  chain: string;
  network: string;
  token: string;
  txid: string;
  blockHeight: number;
  blockHash: string;
  transactionIndex: number;
  logIndex: number;
  from: string;
  to: string;
  amount: string;
}

export function addressKey(address: string) {
  return address ? '0x' + address.toLowerCase().replace(/^0x/, '') : '';
}

// ERC-721 has the same signature but indexes the token ID as a fourth topic.
export function decodeTransfer(log: Log & { removed?: boolean }): TokenTransfer | undefined {
  const [signature, from, to] = log.topics;
  if (log.removed || signature?.toLowerCase() !== transferTopic || log.topics.length !== 3) return;
  const paddedAddress = /^0x0{24}[0-9a-f]{40}$/i;
  if (!paddedAddress.test(from) || !paddedAddress.test(to) || !/^0x[0-9a-f]{64}$/i.test(log.data)) return;
  if (!/^0x[0-9a-f]{40}$/i.test(log.address) || !log.transactionHash) throw new Error('Invalid transfer identity');
  for (const index of [log.logIndex, log.transactionIndex, log.blockNumber]) {
    if (!Number.isSafeInteger(index) || index < 0) throw new Error('Invalid transfer position');
  }
  return {
    ...mainnet,
    token: addressKey(log.address),
    txid: log.transactionHash,
    blockHeight: log.blockNumber,
    blockHash: log.blockHash,
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
    from: addressKey(from.slice(-40)),
    to: addressKey(to.slice(-40)),
    amount: BigInt(log.data).toString()
  };
}

export async function canonical(db: Db, anchor: Anchor) {
  const { height, hash } = anchor;
  return !!(await db
    .collection('blocks')
    .findOne({ ...mainnet, processed: true, height, hash }, { projection: { _id: 1 } }));
}

// The cursor publishes only complete ranges. Partial writes and detached forks stay invisible.
export async function indexedRange(db: Db) {
  const state = await db.collection<TransferState>('tokenTransferState').findOne({ _id: stateId });
  const range = state?.range;
  if (range && (await canonical(db, range))) return range;
  return undefined;
}
