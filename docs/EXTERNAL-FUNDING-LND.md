# One funding transaction to a stock LND recipient

A Beignet opener and an external Bitcoin wallet can fund a channel to LND in one transaction. LND accepts an ordinary v1 anchor channel. The recipient can spend the initial balance after activation. This is a regtest experiment for [#2280](https://github.com/coreyphillips/beignet/issues/2280). There is no new payment method in the daemon or change to `bgnq`.

## Try the connected web flow

The [Roux Web walkthrough](https://github.com/coreyphillips/roux-web/blob/feat/channel-funding-preview/docs/channel-regtest.md) uses this same disposable fixture. The owner reviews the exact opening through Roux before the payer signs. The controller pauses with one funding transaction in the mempool, then again with a direct invoice once stock LND reports the channel active. Only the controller can mine blocks or invoke `lncli`.

The interactive payment specifies the outgoing channel and zero fee limit. The fixture checks the payment hash, amount, fee, successful hop, provider identity and new local balance on the original channel point. The ordinary CLI cases still run unattended. The interactive hooks reject offline, competing and provider interruption cases.

This is a local interoperability test. See the [mainnet pilot assessment](https://github.com/coreyphillips/roux/blob/feat/lnd-channel-receive/docs/lnd-pilot.md) before considering any live use.

## Reproduce the opening

Install the development dependencies and the optional `better-sqlite3` native binding for your Node version. This experiment uses Beignet’s SQLite channel store. Put `bitcoind`, `bitcoin-cli`, `lnd` and `lncli` on PATH. The test ran with Bitcoin Core 30.99 and LND v0.21.0-beta built with the standard `routerrpc` and `walletrpc` tags. The recovery setup and the companion Roux tests use WalletKit.

```sh
npx ts-node scripts/regtest-live/external-funding-lnd.ts --run
npx ts-node scripts/regtest-live/external-funding-lnd.ts --run --recover-offline
```

The script starts fresh regtest processes on loopback and removes their temporary data on exit. Setup mines coins for two Core wallets. The transaction count starts once those coins exist.

| Funding transaction | Sats |
| --- | ---: |
| Payer input | 101,000 |
| Provider input | 50,000 |
| Channel output | 150,000 |
| Miner fee | 1,000 |

The opener offers a 100,000 sat push. The script constructs the unsigned transaction and uses its stable SegWit outpoint in the commitment exchange. It waits for Beignet's `funding:authorized` event and LND's matching pending channel before asking either wallet to sign. Core signs each input with its own wallet. The script checks that the txid stays fixed, that the mempool contains exactly that transaction, and that the funding output confirms at the negotiated script. In the online case LND reports 100,000 sats locally and pays a 1,000 sat invoice. Core still reports **one confirmation** after payment.

### When can the owner pay?

The receiving node [chooses the depth](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/server.go#L1602-L1622). Without an override, this version of LND [scales from one to six](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/lnwallet/confscale.go#L21-L58) based on capacity and the push. For the example above it requested one. The paired test also runs with `--bitcoin.defaultchanconfs=6`. At one confirmation the channel is still pending and LND reports five more required. After the sixth, the same payment succeeds. In both cases the test waits for an active link and a route before submitting the invoice once.

The offline recovery tests retain six confirmations for review. The 144-block wait for the delayed output starts from the close and is separate from opening depth.

The provider's 50,000 sat contribution also covers the commitment fee and anchors. Reserves constrain spending. Report capacity, initial balance and usable liquidity separately.

## Recover without the provider

The second command advances the two WalletKit key families independently in the disposable wallet. The provider negotiates the opening and signs its own Bitcoin input. The test then stops the provider and restarts LND with the same database **before the payer signs**. It verifies the exact pending outpoint and local balance with no peer connected.

After the payer publishes and the funding output confirms, LND can close without ever having an active link. The test traces the closing transaction to the funding output. It waits for the delayed 100,000 sat output to mature, checks that the sweep spends that specific output and finds the confirmed coin in LND. In the test run the sweep paid 184 sats in fees and returned 99,816 sats. The close and sweep are separate from the one-transaction opening.

The standalone commands use the harness's Core signer. [Roux #10](https://github.com/coreyphillips/roux/pull/10) replaces that step through a local test callback. The owner controls the payer wallet and LND. Roux verifies the allocation and both inputs, checks fees, locks the selected coin and publishes locally. It tests a lost broadcast reply by reopening the ledger and looking up the output without signing again. No node credentials or payer witness travel to the opener through this callback.

## Recover a provider reservation after a crash

The [provider harness](../scripts/regtest-live/lnd-provider.ts) uses the same private SQLite database for its channel and its funding journal. It reserves the request ID and both input outpoints in one transaction **before contacting the peer**. The record includes the identities, network, amounts, fee and input scripts. The provider locks only its own coin in Bitcoin Core. Its record of the payer outpoint prevents another offer in this database from reusing that input.

The store uses [full synchronous writes](https://www.sqlite.org/pragma.html#pragma_synchronous). Each transition checks the previous record and both reservations. Before asking the wallet to sign, the provider checks both live inputs and its wallet lock. It then verifies the saved channel, opening commitment and exact transaction again in the transaction that records signing intent. No peer or wallet call runs inside a database transaction.

Run a single provider interruption directly from Beignet with `npx ts-node scripts/regtest-live/external-funding-lnd.ts --run --provider-crash signed`. Replace `signed` with any of `reserved`, `claimed`, `accepted`, `prepared`, `sent`, `committed`, `signing`, `after-sign` or `delivered`. The standalone test uses a disposable Core payer. Only the last two stages with a saved signature (`signed` and `delivered`) continue to funding. The paired Roux tests also exercise the owner journal.

The [interruption tests](../scripts/regtest-live/lnd-provider-process.ts) kill only the provider child with `SIGKILL`. After unloading and reloading the provider wallet, the parent starts a fresh process with just the existing database path and access to read-only Core calls. It supplies no request ID, transaction or LND credentials. The process tries the original request and new requests reusing each input separately. All must fail.

| Stop point | Last saved step | Result after restart |
| --- | --- | --- |
| After reservation or after the temporary wallet claim | `reserved` | The reloaded Core wallet has no lock. Both reservations still block reuse. |
| After the recipient accepts the channel | `negotiating` | The persistent coin lock survives. No funding offer is available. |
| Before or immediately after dispatching `funding_created` | `prepared` | The original unsigned transaction is on disk. Peer receipt remains uncertain. |
| After the commitment exchange | `committed` | The channel and evidence are present. No provider input signature is available. |
| Immediately before or after Core signs | `signing` | Both cases look the same on disk. The provider never signs again. |
| After saving the verified partial transaction or after delivering it | `signed` | Only the original bytes can pass review. Roux must still verify the opening independently. |

A signed record is usable for review only while both inputs are unspent, the provider lock is present and the stored channel is still waiting for its first confirmation. The provider rebuilds the funding script and commitment from the channel, checks the saved evidence and verifies the original input witness. The test compares the recovered bytes with the actual signer response. After the payer submits the transaction, another provider review must refuse to return the offer.

The delivery test also reopens a SQLite backup made before signing. That copy retains both reservations and reports `committed`. It cannot produce an offer. The current database returns the exact offer delivered before the crash. No restart path reconnects, unlocks a coin, requests another signature or broadcasts.

Run the storage tests in Beignet, then run the ten interruption cases from the paired [Roux checkout](https://github.com/coreyphillips/roux/pull/10) with its local backup reader on PATH.

```sh
npx mocha --exit --timeout 30000 -r ts-node/register tests/lightning/lnd-provider-reservations.test.ts
cd ../roux
ROUX_LND_PROVIDER_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-provider-regtest.test.ts
```

These tests cover a trusted, private regtest database. Keep the database and its SQLite side files private. The fixture uses deterministic test keys and removes its data after each run. Missing records, an incomplete signed record or inconsistent reservations block recovery. A complete rollback to a time before the reservation could erase all evidence of it. This experiment cannot detect arbitrary database replacement, safely release a reservation or resume a live provider service.

## Delay publication of a signed transaction until the deadline

The [deadline tests](../scripts/regtest-live/lnd-funding-deadline.ts) distinguish a signed transaction that Bitcoin Core has never seen in its mempool from a transaction the miner delays after submission. The provider goes offline before the payer signs. Six tests hold a copy of the fully signed transaction outside the mempool. The harness checks that the funding output is absent and both inputs remain unspent. The isolated miner then receives the exact bytes once. The seventh test submits immediately and delays mining as a control.

LND reported 2,016 blocks remaining at height 107. This puts the [timeout](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/funding/manager.go#L3291-L3352) at height 2,123. The harness derives the height on each run. It mines the inclusion block separately, checks the full transaction including witnesses in that block, and waits for Core and LND to agree on the tip hash. LND [waits for both confirmation and timeout](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/funding/manager.go#L3018-L3056). A tie has no assumed winner.

Run one option at a time with `npx ts-node scripts/regtest-live/external-funding-lnd.ts --run`. The heights below use the example starting block. Allow several minutes per test.

| Option | First inclusion | Required depth | What to check |
| --- | ---: | ---: | --- |
| `--confirm-before-deadline` | 2,122 | 1 | LND keeps the channel. Verify a native close and sweep. |
| `--confirm-at-deadline` | 2,123 | 1 | Observe the live receiver at the exact deadline. |
| `--restart-at-deadline` | 2,123 | 1 | Stop LND before submission and restart it after the block. |
| `--confirm-after-deadline` | 2,124 | 1 | Observe cancellation with an empty mempool, restart LND, then release the signed bytes. |
| `--mempool-at-deadline` | 2,123 | 1 | The original transaction stays in the mempool until the deadline block. |
| `--first-of-six-at-deadline` | 2,123 | 6 | First inclusion cannot satisfy the negotiated depth at expiry. |
| `--sixth-at-deadline` | 2,118 | 6 | Check five confirmations with one block left, then mine the sixth separately. |

The last two cases use the stock `--bitcoin.defaultchanconfs=6` setting. The timeout stays unchanged. At the decision block the test checks the channel point against the pending, open and canceled lists. It restarts LND at that same tip and checks again at six confirmations. An open channel must support a native close and sweep. For a canceled opening native force-close must report `channel not found`. These standalone scenarios never sign a historical commitment.

In a paired run with one confirmation required, inclusion one block early returned 99,816 sats through the native sweep. At the deadline, the funding output confirmed but LND canceled the opening. We also observed cancellation when LND was offline across the deadline block. With six confirmations required, first inclusion at 2,123 left the opening canceled. When inclusion was at 2,118 and the sixth confirmation arrived at 2,123, either outcome was possible. Of nine reviewer runs with Core 31.0 and LND v0.21.0-beta, six opened and swept 99,816 sats. Three canceled and native force-close returned `channel not found` despite six confirmations. They do not establish a reliable last block for publication.

The paired [Roux tests](https://github.com/coreyphillips/roux/pull/10) kill the owner at a saved signing step. Only the disposable harness can release the held copy. A fresh owner reads the original journal without submitting anything. A real wallet should never use these test options to publish a saved transaction.

## Recover when the owner missed cancellation

The separate [Roux history tests](https://github.com/coreyphillips/roux/pull/10) kill the signing process before publication. The provider is already offline. The owner is absent through the deadline and six confirmations. The fixture stops the original receiver cleanly and gives its trusted local reader a read-only descriptor for this disposable node's channel database. The reader inspects a private copy using the same LND version. It cannot sign. The fixture closes the descriptor and restarts the same receiver before any recovery signature.

For the exact outpoint, LND must have archived both initial commitments while still pending. The local commitment, peer signature, payout and opening keys must agree with the verified backup. The owner checks for earlier inclusion, competing tips, changed ledger data and a spent output. If the channel opened, use LND's native close. If the test miner replaces the cancellation block, the owner refuses both signatures even when the original funding transaction has seven confirmations.

For a verified unused opening, the test traces the close and the 144-block delayed sweep into the original wallet. The 100,000 sat output pays 99,500 sats after a 500 sat test fee. These transactions are additional to the single funding transaction. The experiment assumes uninterrupted database history, a trusted miner and no other copies of the node. Never use this harness on a real wallet or restored database.

## Interrupt the owner during a unilateral close

[The paired Roux suite](https://github.com/coreyphillips/roux/pull/10) uses a fresh disposable receiver and a real 2,016-block timeout for every case. Run the following command in Roux after building both local readers in its setup guide.

```sh
ROUX_LND_DELAY_REGTEST=1 ROUX_LND_EXIT_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-exit-regtest.test.ts
```

The provider is offline. The test keeps Bitcoin Core and stock LND running while killing the owner process. One path uses the cancellation checkpoint. The other reopens a private, read-only copy of the original receiver's history captured at clean shutdown. Only the disposable test fixture supplies the signer, payout address, miner and publisher. Its independent checks count both signature requests and both transactions, trace their exact inputs and confirm the 99,500 sat sweep coin in LND.

- A successful run stops ten times, from the reviewed destination through the confirmed payout. The owner reconstructs the original packets and verifies saved signatures, then checks the exact close and sweep with Core. There are two signature requests and two broadcasts in total.
- If the process loses a WalletKit signature before saving it, recovery stops. A publication intent with no matching transaction also stops. When Core has the exact transaction, a fresh owner recognizes it without a second send.
- At 143 close confirmations Core rejects the sweep as premature. At 144 it accepts the sweep for the next block. If the close confirms at H, the earliest sweep confirmation in this fixture is H + 144. These are separate from the channel's opening confirmations.
- The miner disconnects the sweep or the entire close branch. Removing the close can leave the sweep immature again. The miner explicitly includes the original bytes in replacement blocks at the same heights. The owner must refuse further actions on the changed history. Miner inclusion during this test never counts as an owner broadcast.

This covers process loss with trusted local storage. Coordinated rollback, loss of node data and machine power failure remain outside the test. Never point these fixtures at real wallets.

## Concurrent recovery with one receiving wallet

Append `--grep race-` to the recovery command above to run the seven paired cases. Every owner gets the same reservation path from the disposable receiver. This path stays fixed when a second process uses a different copy of the owner journal. The file belongs to the local test and is separate from LND's database.

- Two processes contend at the initial review, both signing steps and both publications. With one journal the stale owner write fails. With separate copies the shared wallet rejects the second reservation for that outpoint and action.
- Four runs release a stale process after the winner dies with a missing signature reply or a recorded but unsent transaction. A fresh owner must also refuse the uncertain action.
- One run keeps the first process alive. Other processes check for the close and sweep immediately before sending and after Core accepts each one, while the owner is waiting for its reply. The stale review copy cannot resume.

The [receiver fixture](../scripts/regtest-live/lnd-recovery-crash.ts) inspects each unsigned PSBT before asking WalletKit to sign. It checks that the sweep names the expected close and that the close spends the original opening. It records transaction IDs and counts publication attempts before awaiting the RPC. A duplicate request fails the test even if the first reply is still pending. The successful runs each require two signatures, two broadcasts and the exact 99,500 sat coin in LND.

These checks require trusted local processes sharing one intact reservation file. They do not coordinate independent machines or protect against a caller bypassing the test owner. The provider never sees the recovery records.

## Recovery after simultaneous outages

Append `--grep outage-` to the paired recovery command to run four scenarios. The [outage controller](../scripts/regtest-live/lnd-recovery-outage.ts) abruptly stops the disposable owner, Core and LND together. It also exercises each node separately with the owner. The controller survives and restarts the same local nodes with their original data. The provider remains offline.

Before stopping Core, the controller flushes confirmed chain state with `gettxoutsetinfo none`. It checks the funding bytes, inclusion block, depth and best block again after restart. It waits for the transaction index and mempool to finish loading. The fixture checks the original LND identity, chain tip and cancellation before recovery resumes.

- With `savemempool`, Core must reload each pending transaction with the same witness bytes. The owner can monitor it without sending again.
- With `-persistmempool=0`, the isolated miner starts empty after accepting the close or sweep. Two fresh attempts must leave the wallet and owner records unchanged. The test controller later mines the exact original bytes using `generateblock`. Only the controller can request this inclusion. It never asks the owner to resubmit.
- When Core restarts while LND stays up, the tested receiver reports a backend authentication error. The owner must stop until the fixture reopens the original receiver and checks synchronization.
- A close signature returned just before all three processes die cannot be recreated from an intent. With no saved response the test requires zero broadcasts.

The successful paths verify a confirmed 99,500 sat coin in the original receiving wallet. These cases vary process availability and mempool persistence while preserving the confirmed chain and local records. They give no guarantee of later inclusion or recovery from lost storage.

## A second miner changes the chain during the outage

Append `--grep fork-` to the paired recovery command for twenty-three cases. Use `--grep fork-deep-` for the five cases starting at 24 confirmations and `--grep fork-resume-` for three starting at 306. Use `--grep fork-prune-` for ten interrupted restorations, including two with another chain change, two with stalled sources and four with concurrent requesters. Only these cases bind a local regtest peer port. A [second miner](../scripts/regtest-live/lnd-recovery-fork.ts) with its own data directory and no wallet catches up over loopback. It disables networking and verifies the original tip before the controller kills the owner, primary Core node and LND.

Once all three processes have exited, the second miner either extends the original branch or replaces a block and its descendants. It produces one extra block of work. The recovering Core node first starts on its saved tip. The controller supplies the new raw blocks through `submitblock`. The primary node never calls `invalidateblock` in these tests. Intermediate submissions can return `inconclusive` before the branch wins. The final submission must succeed and the new tip must match the miner's exact hash.

- Two forks include the original witnessed close or sweep again at the same height. The owner must reject the changed block hash even though depth increased.
- For a competing close, the disposable provider prepares its signed initial commitment before disconnecting. The replacement spends the same channel output. No provider reconnect or new owner signature is needed.
- For a competing input, the provider fixture prepares a transaction back to its own wallet. It spends the provider input on the replacement branch. The owner must stop before recovery signing.
- The extension control preserves the close block. Recovery can continue through the original relative delay and verify the exact wallet payout.

The five deeper cases start with 24 confirmations of the original transaction. Only the disconnected miner changes history. It replaces 24 to 26 blocks and mines one extra block of work. It mines empty blocks during the gap before a later spend and checks that the mempool is empty before mining successors.

| Transaction on the new branch | Height relative to the original | New confirmations |
| --- | ---: | ---: |
| Payer coin spent back to its own wallet | 2 earlier | 27 |
| Provider coin spent back to its own wallet | 4 later | 21 |
| Peer commitment replacing the decision and close | 1 earlier | 26 |
| Peer commitment replacing only the close and its descendants | 5 later | 20 |
| Original signed payout | 3 later | 22 |

Roux compares its short lookup against a rescan from the saved observation for both funding inputs. The owner must stop even if the same transaction confirms again. In the provider case the controller subsequently extends the winning branch to 289 blocks above the common ancestor. Both the monitor and the owner must reject this review as incomplete.

The fixture checks the common ancestor, cumulative work, exact active bytes, active and displaced block membership and the conflicting prevout. The owner separately checks its saved blocks and wallet records. These tests preserve local data and use a never-active channel. They provide no automatic procedure for accepting a replacement branch.

### Restarting an interrupted scan

Use `--grep fork-resume-` for three longer cases. The disconnected miner replaces 306 blocks with 307 while the original nodes and owner are down. It mines the selected transaction explicitly and checks that its mempool is empty before generating successors. Only the disconnected miner calls `invalidateblock`. The recovering node chooses the branch with more work.

- The provider input is spent four blocks later. The controller extends the chain between owner processes. After 308 replacement blocks the competing transaction has 304 confirmations.
- The peer close confirms five blocks later. After Roux saves the first batch and the owner exits, the miner builds another branch with 308 blocks, including the original signed close. The fixture checks that the former peer spend is stale and waits for LND to synchronize again.
- The original signed payout moves three blocks later. The owner loses its process before and after saving the final batch. The wallet still sees the original payout, but the saved block has changed.

Roux owns the private progress file. The miner receives no progress record or wallet credentials. A completed scan can explain the conflict. It cannot replace the original funding observation or authorize a payment.

### Restoring missing blocks on the original node

All eight `fork-prune-` tests start with 306 confirmations. The controller verifies a 307-block replacement and adds 300 successors. After LND catches up, the fixture restarts the same disposable Core directory with manual pruning and no transaction index. Small test block files let [pruneblockchain](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/pruneblockchain/) remove the beginning of the replacement branch. The test checks the missing data through Core.

In the first two cases the second miner retains the complete replacement blocks. The test controller reconnects that miner over loopback. It requests one later transaction block first and disconnects the source. Roux must still stop at the first earlier gap. After seven consecutive blocks arrive, fresh owners die on either side of the progress write. The controller then stops Core and LND abruptly after another delivery. It reopens the same directories, checks the tip and LND cancellation, and lets Roux determine the next missing block.

The provider case must identify the competing spend with 603 confirmations. The payout case must reject the changed block with 604 confirmations while LND retains the original 99,500 sat payout. The owner cannot prune, reconnect peers or download blocks through its process interface. Restoring historical blocks does not authorize signing or publication.

### Reorganizing while both history sources are unavailable

Use `--grep fork-prune-switch-` on the paired recovery suite for two more cases. The controller syncs two walletless archives to the same extended tip before pruning. Both serve old blocks over loopback. Roux holds one RPC reply while the controller disconnects both sources and a miner builds a branch with one more block of work. The test supplies the raw branch directly to Core. It verifies zero peer connections, the join above the prune height, displacement of the old tip and synchronization of the original LND receiver.

| Case | What changes during the pending reply |
| --- | --- |
| `fork-prune-switch-provider` | The fixture prepares two mutually exclusive transactions before the owner signs. A 327-block reorganization replaces the first provider spend at height 2,404 with the second at 2,407. The monitor must reject the stale request reply and report only the winning spend with 325 confirmations. |
| `fork-prune-switch-payout` | A 12-block reorganization interrupts a restored block read. The payout at 2,277 remains on the shared prefix. The original payout record still refers to a different block. |

The gap itself is below the second fork. A matching block hash alone cannot validate the old review. Both disconnected peer IDs fail. Only one archive reconnects for the remaining history. The tests require 608 verified replacement blocks and no additional wallet operations. Neither branch change needs undo data that Core already pruned.

### A connected archive stops delivering blocks

Use `--grep fork-prune-stall-` for two cases with a separate walletless backup. The controller connects the primary first and records its current peer ID. It pauses only that disposable process with `SIGSTOP` and resumes it with `SIGCONT` in a cleanup block. The owner process has no such controls.

Both tests first allow the delayed block to arrive before a switch. Checking Core locally must avoid a redundant request. The tests then pause the primary at the eighth block.

- `fork-prune-stall-provider` holds the scheduling reply as well. The second archive delivers the same block before the first responds. The late reply must leave the progress file untouched.
- `fork-prune-stall-payout` prunes the backup through the required height and checks the pruning result before connecting it. The backup disconnects on request. The original peer's delayed block crosses the socket but remains unavailable locally. A new review must find the same gap before a fresh request to the full source.

The controller checks both peer traffic and local block availability. Each run requires 607 verified blocks, unchanged wallet reservations and no new signing or publication.

### Concurrent restoration and peer ID reuse

Run `--grep fork-prune-shared-` on the paired recovery suite. The controller synchronizes two walletless archives and connects them one at a time using v2 transport. Two separate Roux processes contend for the same missing block. The controller can forward only the approved hash and peer. The losing process must stop before submitting.

- `fork-prune-shared-provider` keeps the primary connected but paused. After Core schedules the winner's request, the controller kills the requester before it receives the reply. The block arrives when the source resumes. No second request is needed.
- `fork-prune-shared-payout` kills the winner after it saves the attempt and before dispatch. The controller flushes the first seven blocks, restarts Core and LND, and connects the backup first. The old peer ID now belongs to a different v2 session. The stale decision must cause zero downloads. A new selection can restore the block.

Use `--grep fork-prune-shared-restore-` for two runs that change the request directory after Roux saves the winner's attempt. Each run uses a separate trusted sibling for the attempt history and locks. The controller checks that repair is blocked while the winner holds its lock.

- `fork-prune-shared-restore-provider` removes the directory from its original path with a download in flight. After the winner dies, repair preserves the attempt. The paused archive supplies block 2,131 without a repeat request.
- `fork-prune-shared-restore-payout` restores an earlier request file in place, then substitutes a copy of the latest directory after the crash. Neither can authorize a download. After repair, the old selection fails even before Core restarts. Only a fresh choice can request block 2,281.

Repair requires an intact, current sibling. If both records are rolled back together, the local files alone cannot establish freshness. Only the disposable test controller changes directories. The provider never repairs owner storage.

The tests verify the original journal and reservations, 607 replacement blocks and the same provider and payout outcomes as the first two pruning cases. No signing or publication is authorized by a history request.

## Delay confirmation until LND is about to cancel or has canceled

Run each case separately. Allow several minutes for each run.

```sh
npx ts-node scripts/regtest-live/external-funding-lnd.ts --run --before-expiry
npx ts-node scripts/regtest-live/external-funding-lnd.ts --run --after-expiry
```

Both cases stop the provider before the payer signs. The disposable Core miner uses `prioritisetransaction` to leave the original transaction in the mempool while mining empty blocks. The signed bytes and fee stay the same. The harness reads the real [remote opening timeout](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/funding/manager.go#L3291-L3352) from LND and checks the countdown with 144 blocks left.

| When the miner includes the transaction | What the test verifies |
| --- | --- |
| After 2,009 empty blocks, with seven blocks left | Six confirmations arrive before expiry. LND can force-close and sweep the exact delayed payout into its wallet without the provider. |
| After all 2,016 blocks | LND reports `FUNDING_CANCELED` while the original transaction is still in the mempool. LND restarts, the transaction gets six confirmations and the channel is absent from both the pending and open lists. A normal force-close returns `channel not found`. |

**The standalone late test stops at that failure.** The paired [Roux test](https://github.com/coreyphillips/roux/pull/10) also verifies and saves LND's pending single-channel backup before funding. It records cancellation before inclusion and checks the cancellation block after restart. In this never-active fixture, the owner's WalletKit signs a sweep and the local commitment without exporting private keys. The harness publishes the close, checks that Core rejects a premature sweep, waits 144 blocks and verifies a confirmed 99,500 sat coin in the owner's wallet after a 500 sat test fee.

Never publish an opening commitment for a channel that could have updated. The state may be [revoked](https://github.com/lightning/bolts/blob/master/03-transactions.md#to_local-output). Neither a missing open channel nor a late confirmation proves the opening commitment is safe.

## Replace blocks and exercise competing inputs

Use the same disposable setup. None of these commands connects to a live wallet. Each launches a fresh Core miner and LND. The provider disconnects before the payer signs the funding transaction.

```sh
npx ts-node scripts/regtest-live/external-funding-lnd.ts --run --reorg-cancellation
npx ts-node scripts/regtest-live/external-funding-lnd.ts --run --conflict-payer
npx ts-node scripts/regtest-live/external-funding-lnd.ts --run --conflict-provider
```

**Cancellation reorg.** The miner waits for the full timeout, restarts LND and confirms the original transaction six times. Core then disconnects the cancellation block and its six descendants with `invalidateblock`. The original transaction returns to the mempool. A new empty block replaces the cancellation block. The same funding transaction appears at the same height as before and reaches seven confirmations on the longer branch. The harness checks that both block hashes changed and waits for LND to report Core's exact tip. It skips the recovery transaction callback. The paired Roux test reloads the old checkpoint and requires the test signer to reject it before either signature.

**Competing inputs.** The harness prepares a second transaction from the selected fixture wallet back to itself before submitting funding. It lets the isolated miner select the competing spend directly in a block. This tests chain history independently of relay policy. Each run checks four observations.

1. The competing spend confirms. The funding output is absent and the other contributor's coin remains unspent.
2. The miner disconnects that block and creates two empty blocks. Core returns the competing transaction to its mempool.
3. The miner includes the original signed funding bytes and adds five blocks. The opening has six confirmations. No second payer signature or SDK submission is needed for that opening.
4. The miner replaces those six blocks with seven empty blocks. The funding transaction is back in the mempool.

The [Roux tests](https://github.com/coreyphillips/roux/pull/10) also verify the conflicting transaction ID, which input it spends and whether it is confirmed. They reload the prior observation after each fork and reject another attempt to pay with the reserved coin. Neither a conflict nor a lost confirmation makes a retry safe.

## Interrupt the owner while the nodes keep running

The companion [Roux setup guide](https://github.com/coreyphillips/roux/pull/10) covers the local backup reader and sibling checkouts. With those in place, run this from the Roux checkout on a POSIX system.

```sh
ROUX_LND_CRASH_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-crash-regtest.test.ts
```

The tests use a disposable owner process. Only that process receives `SIGKILL`. The parent keeps Core, LND and the temporary wallets available. As in the other offline cases, the provider stops before the payer signs the opening. Each restart receives the wallet connection and ledger path. It discovers the request ID on disk.

- Seven runs stop before submission, including both sides of the coin claim, persistence of the lock and both sides of signing. The harness requires an empty mempool, an absent funding output and both original coins still unspent. The ledger can still reserve the payer coin.
- Two runs stop after Core accepts the transaction, on either side of saving the submission result. Roux locates the original bytes in the mempool. The harness confirms the opening and follows the normal LND force-close and sweep.
- Two runs stop with one block left before LND cancels. One owner remains offline until the funding transaction confirms. The other observes cancellation and stops before and after committing that observation. Both runs restart LND and confirm the original funding transaction. Only the owner with the saved cancellation block can identify a late confirmation. Neither run requests recovery signatures.

A missing reply, a canceled opening or an unspent coin alone cannot authorize another payment. These owner tests isolate process failure. The provider interruption suite above covers the other side of the opening. Neither suite simulates machine power loss.

## Race two owners for the same payer coin

Append `--grep races` to the Roux command above. Five regtest cases start two owner processes. The fixture counts every claim, lock persistence request, signature and submission at the payer RPC boundary. It checks that the selected outpoint and provider-signed transaction belong to the approved opening and rejects an unlock from either owner.

The two signing races negotiate **two real pending channels** to the same unmodified LND. Each provider has its own identity, funding keys and 50,000 sat coin. The two transactions spend the same 101,000 sat payer coin. Both providers sign their own contributions and stop. LND restarts and reports both channel points before the owner processes race.

- With a shared ledger only one owner reaches the wallet. With separate ledgers both reach the wallet and [Core rejects one claim](https://github.com/bitcoin/bitcoin/blob/v30.0/src/wallet/rpc/coins.cpp#L300-L319).
- In each case the winner dies just after the sole payer signature. The fixture unloads and reloads the payer wallet, verifies the persistent lock on the original coin and checks all three inputs remain unspent, both funding outputs are absent and the mempool is empty.
- The other races cover a duplicate request, death immediately after reservation and death immediately after broadcast. Each published case checks the exact transaction and a confirmed unilateral sweep.

Use a single shared ledger for recovery. A Core lock alone cannot identify the authorized request or stop another wallet client from explicitly spending the coin. Two separate opening tests remove the lock from an independent client before signing or publication and verify that Roux stops without submitting.

## What an independent payer can learn

The [BOLT 3 funding output](https://github.com/lightning/bolts/blob/master/03-transactions.md#funding-transaction-output) commits to two keys. Holding both keys and the capacity fixed, changing the push changes the commitment transactions while leaving the funding output identical. A provider can show a payer a valid-looking output without establishing who controls either key or what the recipient gets. An LND pending channel lists an outpoint and balance. The [BOLT 2 funding_created message](https://github.com/lightning/bolts/blob/master/02-peer-protocol.md#the-funding_created-message) gives LND that outpoint before LND sees the Bitcoin transaction. The pending row alone cannot establish that its script matches.

A helper on the receiving device can check more without changing LND. The optional observer in this test reads the recipient's own node through a local, read-only connection. The provider supplies the unsigned funding transaction, its funding public key, its unsigned initial commitment and LND's compact `funding_signed` signature on that commitment. For the recovery test it also relays the recipient's first public per-commitment point. Roux checks that point against the delayed output in LND's own backup.

1. Check the expected node identities, Bitcoin network, incoming channel point, capacity, reserve and local balance in the recipient's own LND.
2. Use [WalletKit DeriveKey](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/lnrpc/walletrpc/walletkit.proto) to obtain the local public keys for funding and payment. Search [families 0 and 3](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/keychain/derivation.go) independently within a bounded local range. Never assume matching indices or index zero on an existing node.
3. Rebuild the sorted funding script, match its amount and outpoint, and verify the recipient's signature on the provider commitment with the local funding key. For this v1 P2WSH case [BIP 143](https://github.com/bitcoin/bips/blob/master/bip-0143.mediawiki) binds the outpoint, witness script, amount and outputs under SIGHASH_ALL.
4. Match the commitment's anchored `to_remote` output to the local payment key and the approved initial balance. Reject missing or inconsistent evidence. [Roux #9](https://github.com/coreyphillips/roux/issues/9) tracks the independent receiver check.

## Limits

A payer who controls the receiving node can obtain those facts locally. A third party needs an independently authenticated binding to the recipient. For example, a local helper could attest to a fresh request only after the checks above, binding both identities, network, nonce, expiry, terms and exact transaction. A generic node message signature alone only authenticates a statement. A passive recipient's URI gives the payer no such binding. This experiment provides no general proof for that case.

The test controls both wallets and both nodes. It uses fresh test keys, two confirmed inputs, one output, a fixed fee and no change. The provider must participate through commitment exchange and its input signature. The outage tests kill selected processes and keep their data directories intact. The offline fork tests use a second isolated miner. The harness does not exercise public relay policies, public mining competition, data loss, machine failure or a previously active channel with updated commitments. Do not use this harness to authorize real spends. A standard v2 open omits the push. If dual funding was negotiated, reject this mode.
