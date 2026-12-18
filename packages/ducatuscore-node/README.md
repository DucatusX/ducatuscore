# Ducatuscore Node

**A standardized API to interact with multiple blockchain networks**

Currently supporting:
**[Bitcoin](https://bitcoin.org/), [Bitcoin Cash](https://bitcoincash.org/), [Ripple](https://ripple.com/), [Ethereum](https://ethereum.org/) and [Ducatus](https://google.com/)**


## ERC-20 history on DUCX mainnet

Deploy the updated node and wallet service together. The main process starts a background indexer automatically when DUCX mainnet is enabled. Its RPC must serve historical `eth_getLogs` and block headers for chain ID 26483. MongoDB must have space for the transfer collection and its indexes.

The indexer starts with the latest locally processed blocks, fills older ranges down to `syncStartHeight` (block 1 by default), and gives new blocks priority during recovery. When both ends need work, it alternates between new and historical batches so a growing chain cannot stall the backfill. It reads up to 1,000 blocks per query and adjusts the batch sizes for recent and historical blocks independently. If an individual historical block remains unavailable, the background indexer retries it with exponential backoff while continuing to process new blocks. A local block import wakes it immediately. It also checks every five seconds for blocks imported by separate workers. One MongoDB lease coordinates processes sharing a database. Each new lease increments a generation counter so a delayed writer cannot replace or delete a newer worker's entries. After a crash another process can resume when the lease expires, within 60 seconds of the last renewal.

The scanner filters by the standard `Transfer(address,address,uint256)` event signature across contracts. It accepts two indexed addresses and a single uint256 data word. It skips removed logs and the four-topic ERC-721 format. Event shape alone cannot verify a token's authenticity. Native DUCX continues to use its existing history.

MongoDB creates the indexes automatically. `tokenTransfers` stores amounts in base units as decimal strings and enforces uniqueness by chain, network, transaction hash and log index. The document with ID `DUCX:mainnet` in `tokenTransferState` publishes `range.first`, `range.height` and `range.hash` only after a complete batch. The scanner verifies the final block hash before and after each log query. It counts identical events once and retries the affected blocks if the RPC returns conflicting events for one transaction hash and log index or returns a non-array result. The DUCX mainnet sync worker keeps processed blocks visible when it imports the same hash again. If an interrupted live import resumes with a different block at the next height, the worker clears transactions and unfinished blocks from the discarded branch at that height. During a rollback, it preserves the common parent and removes detached transactions before deleting their blocks so it can retry an interrupted cleanup. On a fork, the scanner expires cached DUCX mainnet token balances, then resumes from the latest retained matching checkpoint or rebuilds the range. Check the node logs for `DUCX transfer scan` and compare the indexed range with the processed blocks. Missing local blocks or an RPC mismatch prevent the affected range from advancing.

The wallet uses the event index for covered blocks and the previous transaction decoder for pending transactions and uncovered blocks. The decoder includes pending payments and limits confirmed transfers to the latest processed local height. It groups payments by transaction and applies refunds to the corresponding address pair. A multisend within one wallet keeps each destination and amount. When a transaction also pays external addresses, only the external payments count toward the amount sent. If both incoming and outgoing payments remain across different counterparties, the wallet shows the net change without assigning it to one counterparty. It reads the wallet's current addresses, including later imports. The node sends `X-Token-Indexed-Height` only when the index matches its latest processed block at the start of the response. The wallet service caches history only when the signed wallet check and stream revisions agree and the index covers both the requested height and all confirmed rows in the response. Extending the index to earlier blocks invalidates cached history. If transaction details are unavailable, the node can still show a transfer from its event and the matching processed block. It marks the row with `metadataPending` and omits the unknown fee. The wallet service skips cache writes for this response and fetches the details on the next request. Missing or ambiguous blocks, replacement of the indexed block during receipt lookup, and database read errors abort the stream so the wallet service can fall back to previously confirmed entries. No mobile update or manual database migration is needed.

For DUCX mainnet token history, the wallet service requests `groupTokenTransfers=true`. Each indexed multisend then transmits its receipt, calldata and traces once. The row contains the signed total in `satoshis` and an array of `tokenOutputs` with `address` and unsigned decimal-string `amount` in base units. Clients that omit the option still receive separate rows. The wallet service also accepts those rows during a rolling upgrade. For indexed tokens it requests new transfers after the last fully cached block, so replicas that miss a multisend cannot duplicate earlier entries. A request handled entirely by an older node can still omit multisends until the rollout finishes.

## Getting Started

### Requirements

- Trusted P2P Client with an open RPC endpoint
- MongoDB Server >= v3.4
- make g++ gcc 

### Checkout the repo


```sh
git clone google.com
git checkout master
npm install
```

## Setup Guide

### 1. Setup Ducatuscore config

The definition for all the chain configuration can be found in `src/types/Config.ts`

<details>
<summary>Example ducatuscore.config.json</summary>
<br>

```json
{
  "ducatuscoreNode": {
    "chains": {
      "BTC": {
        "mainnet": {
          "chainSource": "p2p",
          "trustedPeers": [
            {
              "host": "127.0.0.1",
              "port": 20008
            }
          ],
          "rpc": {
            "host": "127.0.0.1",
            "port": 20009,
            "username": "username",
            "password": "password"
          }
        },
        "regtest": {
          "chainSource": "p2p",
          "trustedPeers": [
            {
              "host": "127.0.0.1",
              "port": 20020
            }
          ],
          "rpc": {
            "host": "127.0.0.1",
            "port": 20021,
            "username": "username",
            "password": "password"
          }
        }
      },
      "BCH": {
        "mainnet": {
          "parentChain": "BTC",
          "forkHeight": 478558,
          "trustedPeers": [
            {
              "host": "127.0.0.1",
              "port": 30008
            }
          ],
          "rpc": {
            "host": "127.0.0.1",
            "port": 30009,
            "username": "username",
            "password": "password"
          }
        },
        "regtest": {
          "chainSource": "p2p",
          "trustedPeers": [
            {
              "host": "127.0.0.1",
              "port": 30020
            }
          ],
          "rpc": {
            "host": "127.0.0.1",
            "port": 30021,
            "username": "username",
            "password": "password"
          }
        }
      }
    }
  }
}
```

</details>

### 2. Setup Your Blockchain Nodes

<details>
<summary>Example Bitcoin Mainnet Config</summary>

```sh
whitelist=127.0.0.1
txindex=0
listen=1
server=1
irc=1
upnp=1

# Make sure port & rpcport matches the
# ducatuscore.config.json ports for BTC mainnet

# if using Bitcoin Core v0.17+ prefix
# [main]

port=20008
rpcport=20009
rpcallowip=127.0.0.1

rpcuser=username
rpcpassword=password
```

</details>

### 3. Run Your Blockchain Nodes

<details>
<summary>Example Starting a Bitcoin Node</summary>

```sh
# Path to your bitcoin application and path to the config above
/Applications/Bitcoin-Qt.app/Contents/MacOS/Bitcoin-Qt -datadir=/Users/username/blockchains/bitcoin-core/networks/mainnet/
```

</details>

### 4. Start Ducatuscore

```sh
npm run node
```

Ducatuscore will begin using your blockchain nodes to synchronize its own database so that you can use standardized queries to get data from each of your supported blockchains.

## API Documentation

- [REST API parameters and example responses](./docs/api-documentation.md)

- [Websockets API namespaces, event names and parameters](./docs/sockets-api.md)

- [Testing Ducatuscore-node in RegTest](./docs/wallet-guide.md)