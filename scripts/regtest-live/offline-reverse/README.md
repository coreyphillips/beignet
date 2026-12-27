# Closing the browser during a reverse swap

This regtest experiment asks whether a Lightning payer can finish a Bitcoin
payout after a browser disappears and the provider withholds the transaction.
The paying wallet can do it if it has the signed payout, learns the Lightning
preimage and gets the transaction confirmed before the provider refunds.

The experiment changes no public API, provider messages or existing swap flow.
It simulates the browser with a local signer. A compatible paying wallet takes
over before payment. Roux Web could remain a static client without operating a
relay or asking the user to run a watcher. **Scanning an ordinary Lightning
invoice cannot provide these protections.**

## Run the experiment

Use Node.js 24, Docker and a checkout of Beignet. From the repository root run

```sh
npm ci
docker pull btcpayserver/bitcoin:31.0
node_modules/.bin/ts-node scripts/regtest-live/offline-reverse/run.ts --run
```

The runner creates a new Bitcoin Core regtest container with no external
network, published ports or mounted wallet. It funds a one million satoshi
channel between two Beignet nodes on loopback. It removes its own container
and temporary SQLite database and journal on exit. It never connects to a
shared regtest stack. Docker and Core are test infrastructure.

Run the deterministic checks without Docker using

```sh
node_modules/.bin/mocha --exit -r ts-node/register tests/lightning/offline-reverse-regtest.test.ts tests/lightning/outgoing-cltv-ceiling.test.ts
```

## Who can finish the payout

1. The provider chooses a fresh preimage, issues a hold invoice for 100,600
   sats and locks 100,000 sats in a Bitcoin contract using the same hash.
   Its refund becomes available at the chosen locktime, 144 blocks from setup.
   The user supplies a separate one-time claim public key and payout address.
2. The simulated browser reconstructs a single-input, single-output claim.
   It signs with [SIGHASH_ALL](https://github.com/bitcoin/bips/blob/master/bip-0143.mediawiki)
   so the recipient gets 99,500 sats and the miner fee is 500 sats. The
   provider and wallet get the same ticket. Neither receives the claim key.
   No further browser action is needed.
3. The wallet compares the ticket to the user's independently approved order,
   including the claim public key. It checks the invoice, signature and fee
   floor, and looks up the exact unspent contract on its own chain backend.
   It requires a funding confirmation **before** dispatch. It saves the ticket
   by payment hash and refuses to pay that hash twice.
4. The wallet caps outgoing HTLC expiries at the refund height minus 72 blocks.
   [BOLT 11](https://github.com/lightning/bolts/blob/master/11-payment-encoding.md#tagged-fields)
   gives a minimum final delta. The actual route can require more time.
   Beignet applies the absolute cap when sending.
5. The provider can finish and broadcast the signed claim. If it settles
   Lightning and withholds the payout, the paying wallet obtains the missing
   preimage from the outgoing payment, verifies it and publishes the same claim.
   It can repeat this check after reopening its SQLite database and journal.
   An expired invoice does not invalidate an existing claim.

## What the live checks cover

| Case | Required observation |
| --- | --- |
| Provider publishes, provider withholds, or paying node restarts after settlement | One payout to the approved address for exactly 99,500 sats in each case |
| Unconfirmed funding, including a lost confirmation | No outgoing payment |
| Invoice minimum fits but route exceeds the ceiling | No payment record or outgoing HTLC, and the journal prevents replay |
| Unpaid reservation | Early refund rejected, mature refund confirmed and spent backing rejected |

## Limits

The browser can be offline. The paying wallet must be able to recover in time.
An HTLC expiry limits the payment's locktime. It cannot guarantee when the
wallet learns the preimage in a channel dispute or when miners include the
claim. If the wallet stays offline too long and the provider confirms a refund
first, the user can lose the payout. The 72-block margin and one confirmation
are experiment parameters. The fixed fee cannot adapt to later fee spikes.

The live cases use one direct channel, a clean node restart and a local ticket
transfer. They do not test a crash during writes, a post-payment reorg,
contested channel closes, multi-hop payments or split payments. Production
work would also need authenticated order transfer, protection against reuse
across wallets, fee management and a limit on unpaid reservations. Each
unpaid example locks 100,000 sats for up to 144 blocks. Keep this experiment
on regtest pending independent protocol review.
