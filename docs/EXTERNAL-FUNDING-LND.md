# One funding transaction to a stock LND recipient

A Beignet opener and an external Bitcoin wallet can fund a channel to LND in one transaction. LND accepts an ordinary v1 anchor channel. The recipient can spend the initial balance after activation. This is a regtest experiment for [#2280](https://github.com/coreyphillips/beignet/issues/2280). There is no new payment method in the daemon or change to `bgnq`.

## Reproduce the opening

Install the development dependencies. Put `bitcoind`, `bitcoin-cli`, `lnd` and `lncli` on PATH. The test ran with Bitcoin Core 30.99 and LND v0.21.0-beta built with the standard `routerrpc` and `walletrpc` tags. The optional Roux check uses WalletKit.

```sh
npx ts-node scripts/regtest-live/external-funding-lnd.ts --run
```

The script starts fresh regtest processes on loopback and removes their temporary data on exit. Setup mines coins for two Core wallets. The transaction count starts once those coins exist.

| Funding transaction | Sats |
| --- | ---: |
| Payer input | 101,000 |
| Provider input | 50,000 |
| Channel output | 150,000 |
| Miner fee | 1,000 |

The opener offers a 100,000 sat push. The script constructs the unsigned transaction and uses its stable SegWit outpoint in the commitment exchange. It waits for Beignet's `funding:authorized` event and LND's matching pending channel before asking either wallet to sign. Core signs each input with its own wallet. The script checks that the txid stays fixed, that the mempool contains exactly that transaction, and that the funding output confirms at the negotiated script. After six blocks LND reports 100,000 sats locally and pays a 1,000 sat invoice over the new channel.

The provider's 50,000 sat contribution also covers the commitment fee and anchors. Reserves constrain spending. Report capacity, initial balance and usable liquidity separately.

## What an independent payer can learn

The [BOLT 3 funding output](https://github.com/lightning/bolts/blob/master/03-transactions.md#funding-transaction-output) commits to two keys. Holding both keys and the capacity fixed, changing the push changes the commitment transactions while leaving the funding output identical. A provider can show a payer a valid-looking output without establishing who controls either key or what the recipient gets. An LND pending channel lists an outpoint and balance. The [BOLT 2 funding_created message](https://github.com/lightning/bolts/blob/master/02-peer-protocol.md#the-funding_created-message) gives LND that outpoint before LND sees the Bitcoin transaction. The pending row alone cannot establish that its script matches.

A helper on the receiving device can check more without changing LND. The optional observer in this test reads the recipient's own node through a local, read-only connection. The provider supplies the unsigned funding transaction, its funding public key, its unsigned initial commitment and LND's compact `funding_signed` signature on that commitment. The provider keeps its own commitment signature private.

1. Check the expected node identities, Bitcoin network, incoming channel point, capacity, reserve and local balance in the recipient's own LND.
2. Use [WalletKit DeriveKey](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/lnrpc/walletrpc/walletkit.proto) to obtain the local public keys for funding and payment. The first open of this fresh node uses index zero in [families 0 and 3](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/keychain/derivation.go). A general wallet needs reliable locators. Never assume index zero on an existing node.
3. Rebuild the sorted funding script, match its amount and outpoint, and verify the recipient's signature on the provider commitment with the local funding key. For this v1 P2WSH case [BIP 143](https://github.com/bitcoin/bips/blob/master/bip-0143.mediawiki) binds the outpoint, witness script, amount and outputs under SIGHASH_ALL.
4. Match the commitment's anchored `to_remote` output to the local payment key and the approved initial balance. Reject missing or inconsistent evidence. [Roux #9](https://github.com/coreyphillips/roux/issues/9) tracks the independent receiver check.

## Limits

A payer who controls the receiving node can obtain those facts locally. A third party needs an independently authenticated binding to the recipient. For example, a local helper could attest to a fresh request only after the checks above, binding both identities, network, nonce, expiry, terms and exact transaction. A generic node message signature alone only authenticates a statement. A passive recipient's URI gives the payer no such binding. This experiment provides no general proof for that case.

The test controls both wallets and both nodes. It assumes a cooperative opener and uses fresh test keys, two confirmed inputs, one output, a fixed fee and no change. It does not prove persistence across crashes, safe abort, eventual publication, continued service, or independent input and fee verification. Do not use this harness to authorize real spends. A production design must also handle lost signatures, expired pending channels, conflicting spends, recovery and a unilateral exit. A standard v2 open omits the push. If dual funding was negotiated, reject this mode.
