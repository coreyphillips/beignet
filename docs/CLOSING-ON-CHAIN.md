# Closing on the chain when blocks are expensive

A channel's way out is a transaction that both sides signed before anybody needed it. Its fee was fixed then, and blocks may cost more when it goes out. This document says what the node does about that, what it may cost, and what an app can tell a person who waits. After that it says where the money is once the close is there, when everything is over, and what is different where the data here is older than the peer's.

It is about final channels. The parts up to [What the close brings](#what-the-close-brings) hold under mainnet's rules: on mainnet, and on regtest with the option `mainnetRulesOnRegtest`, for tests. Without them nothing of that happens, `fundingUnreadSince` is absent, and the only word of `exit` is `peer`. The rest holds for every final channel. An ordinary channel has [`fundingUnreadSince`](#fundingunreadsince) too.

## What the node does by itself

- **It sends the exit again at each block**, until a block has the channel's close.
- **A child pays for it.** Where the exit pays less than it should, the node spends the exit's anchor and confirmed coins of the wallet in a transaction that pays for the two. It does the same for the peer's commitment when that is the one that the server has.
- **The two go together.** Where the server refuses the exit alone, the node offers it both at once (`blockchain.transaction.broadcast_package`). It goes by what the server lists afterwards, whatever it said.
- **The child rises.** There is a new one every 6 blocks at most, or every 2 once a payment has 18 blocks or fewer left. For payments with a deadline it rises by half each time, and at least to 1.5 times the estimate. For the rest it follows the estimate, once that is half as high again. Where the server refused the exit alone, the rest goes 1 sat/vB above the estimate, whose decimals the wallet cuts. While the server does not show the two, it rises by half each time, up to its limit below or to 100 sat/vB. While there is no estimate, the rest waits for one for 3 blocks, and then counts it as 10 sat/vB.
- **Claims rise too.** On an asset channel, a claim with a deadline that the wallet's coins pay and that the server refuses alone goes with a child of its own. A claim without a deadline goes at the estimate, and 1 sat/vB above it once the server has refused that. One that is signed only once, as those of assets are, pays that much more from the start.
- **Some claims need a coin of the wallet.** They are those of payments on this side's own commitment, and on an asset channel those on the peer's as well. They take the coins in turn. On a channel without assets, those come first that have to be home soon and where half of the payment pays today's rate for its claim: what this side sent on for another, and what it received and has 18 blocks or fewer left for. Then come the others with a deadline, and last its own, which can wait. In each group the largest is first. A payment there that cannot pay for such a claim at 1 sat/vB is not claimed, and no coin is set aside for it: under about 525 sats that this side sent, or 555 that it received.
- **Coins are set aside.** The wallet's coins that a child or a claim spends are set aside, as those of an opening and a splice are. So is what a child, or a claim on an asset channel, gives back. The balance counts them, and a send cannot use them. `GET /utxos` lists them as `frozen`. A send that finds no other coin fails with `No inputs specified in setupTransaction.`, and `POST /utxo/unfreeze` refuses them until they are free. There is one exception: it does not refuse the coin of a claim on a channel without assets, and who frees that one takes it from the claim. A coin that was chosen for a child or a claim that is not made after all is free again at once.

When the Electrum client's short timer expires while the node reads a
script's history, the node tries that read up to twice more. Only a complete
answer can establish that the history is empty. A refusal or a persistent
timeout still reports an error.

### When the coins are free again

| Coins | Set aside until |
|---|---|
| Of a child, or of a claim on an asset channel | The close is 6 blocks deep. |
| Of these, where no close is left: the peer's commitment has left the server, or a reorganisation took the close away, and nobody here has asked for the exit | The server has shown no close for 6 blocks. A block or two are enough for one that somebody still wants. If it comes back later, its coins are set aside again and the same transactions go again. |
| Of claims on a commitment of an asset channel that a reorganisation took away, where there is another one | The child of the other one and the claims on it take them first. The rest is free once that close is 6 blocks deep. |
| Of a claim on a channel without assets | A block has the claim. Where none can have it any more, since the peer took the payment or a reorganisation took the commitment away, an hour later. |
| Of an opening or a splice | A block has the funding, or it can never have it: something else has spent one of its inputs, and that is 6 blocks deep. In the second case the coins of a child on its commitment are free as well. If a reorganisation takes that spend back, all of them are set aside again. A splice that this side has not signed yet keeps its coins until it has, since it signs with all of them, or until the splice or the channel ends. |
| Of an opening or a splice that the two nodes still talked about when this one stopped | The next start, also without mainnet's rules. |

A coin that was let go can go to something else at once. It stays with that, also where the old commitment comes back: a child whose coin is gone takes another one, or waits for one.

Only the coins are let go. The channel's record stays, and its funding and its exit go to the server at each block as before. A channel with a splice that can never confirm takes no other splice, and the two sides cannot close it together. It can still be closed by force. While the server has no answer nothing changes, and a start sets the coins aside until there is one.

For a funding that can never confirm, the wallet proves the block that has the other spend. Where the server does not give what that takes, or keeps failing to say what has spent an input, the coins stay set aside, and the log has the line `coins_held_unproven`. Another server helps.

### What it may cost

The wallet's coins pay for the child. No rate goes above 500 sat/vB.

| What the exit brings this side | The child costs at most | At that limit |
|---|---|---|
| Payments that can be claimed until a deadline | Half of them, less what their claims cost at the same rate | It goes at the rate that the limit reaches |
| Its own balance and the payments that it sent | A tenth of them | It waits until the estimate is lower |
| Anything on an asset channel | 25,000 sats | As above, for each of the two |

The claim of a payment has a limit of its own, half of the payment. So for a small payment near its deadline the two together can cost most of it, which is still better than to lose it. With 40,000 sats, 18 blocks left and an estimate of 20 sat/vB the child took 12,266 sats and the claim, with a child of its own, 20,000: 81% in all.

On an asset channel the child shares one sum with all claims: 25,000 sats, and 15,000 more for each payment open in the commitment, up to 265,000. Past the sum the claim of a payment still goes out, at 1 sat/vB.

## What the channel's row says

`GET /channels` and `GET /channel` have two fields for the time before a block has the close. Their times count from this run of the node: a restart begins them anew.

### `exit`

`exit.waitsFor` says what the way out waits for now, and `exit.since` since when, in ms since the epoch. The field is there from the request for the exit on, or from when the server has the peer's commitment, until a block has the close. The word `peer` comes before all that.

| Word | What it means | What a person can do |
|---|---|---|
| `block` | The server has the transaction. The next blocks decide when it is in. | Nothing. With low fees it can take hours. |
| `coin` | To pay more, the node needs a confirmed coin that the wallet does not have. | Send some bitcoin to the wallet, and wait until a block has it. |
| `package` | The server refuses the exit alone, and takes no two transactions at once. | Wait until blocks cost less, or connect the wallet to a server that takes packages. |
| `fee` | The exit is at the most that it may cost, and blocks cost more now. | Wait until they cost less. The node tries at each block. |
| `server` | The server refuses the exit for another reason, or has not shown it yet. The log has the reason. | Wait for the next block. If it stays so, look at the server, or use another one. |
| `peer` | Nothing is sent yet. The time limit of a payment wants the channel closed, and the node waits for [the word of the peer](#before-the-peer-has-spoken). It closes without it at the block `exit.untilHeight`. The word is there up to 6 blocks before the close is due. | Nothing. Keep the wallet online, so that the peer can connect. |

A word can change back. `block` becomes `server` when the server had the transaction and has it no more, and the node sends it again.

For a person, "Your money is on its way back. The network is busy, so it can take a while" is enough for `block`, `fee` and `package`. `coin` is the one that needs them: say where to send bitcoin, and how much. For a first child 660 sats for each sat/vB of the estimate are enough, and 65 more for each open payment. Count the estimate as 7 sat/vB if it is lower. `POST /channel/close` is not needed again in any of these cases.

### `fundingUnreadSince`

Since when the server has had no answer for the channel's funding, in ms since the epoch. It can be there while nobody closes the channel, and also while the wallet is offline. The first answer ends it. An ordinary channel has it from the third read in a row without an answer on. For a person: "We cannot check this channel right now." If it stays for hours while the wallet is online, use another server.

Meanwhile the node asks the server for the transactions that can end the channel by their ids, some at each block. One that the server has is handled as any other close.

## What the close brings

A channel that closes has `closeStatus` in its row, with the fields it has on every other channel: who closed it and why, the transaction, the height of its block, and how far it is. While `exit` is there, `closeStatus` comes with the block of the close, and `exit` goes. A close that both sides agreed to has it all the time.

`closeStatus.closingTxid` is the transaction that spent the channel's funding, whoever signed it. In a close that both sides agreed to, each side signs a version of its own, and a block can take either. A reorganisation can change it.

A final channel has three more fields there.

### `closeStatus.outputs`

The outputs of the close that are this side's, or may become it, each at the place where it is now. A payment that this side claims with a second transaction moves on to the output of that one. What the peer took in a block is not in the list any more. The list is absent until the close is seen, and where this side cannot tell what is on it.

| Field | What it says |
|---|---|
| `kind` | `balance` is this side's balance. `sent` and `received` are payments that were open. `penalty` is what the peer gave up by closing with an old state. |
| `valueSats` | What the output holds. The fee of its claim goes off it. |
| `asset` | It carries units of an asset. |
| `waitsFor` | What it waits for, as below. Absent once nothing more is to come of it. |
| `unsettled` | A payment that is not decided: the peer can still take it. |
| `left` | It is too small to pay for its own claim. It stays behind, and nothing waits for it. |
| `spendingTxid`, `spendingHeight` | The transaction that spends it, and the height of its block, 0 while it has none. |

| `waitsFor` | What it means | What a person can do |
|---|---|---|
| `time` | The channel holds it back for some blocks. The claim can be in block `fromHeight` at the earliest, and the node sends it by itself. | Nothing. Say how long: a block takes ten minutes on average. |
| `block` | The transaction that has it, or the one that brings it home, is in no block yet. | Nothing. |
| `depth` | It is home, in a block that is not 6 deep. | Nothing. |
| `preimage` | A payment to this side that nobody has settled. From `untilHeight` on the payer can take it back. | Settle the invoice before then, if the app holds it. |
| `fee` | Its claim costs too much now, or there is no fee estimate. | Wait until blocks cost less. The node tries at each block. |
| `coin` | A confirmed coin of the wallet has to pay for its claim, and there is none. | Send some bitcoin to the wallet, and wait until a block has it. |
| `host` | The wallet host has yet to pay its units out, or to take them in. | Nothing. If it stays so, the host's log has the reason. |
| `server` | The server has not taken the claim, or has not shown it. | Wait for the next block. If it stays so, look at the server, or use another one. |

Under mainnet's rules the claims go out also while the server has no answer for an output, once it proves that a block has the close. What the peer does with such an output is not seen until there is an answer. If the peer takes it, it stays in the list with `server` until then.

### `closeStatus.over`

True once nothing more is to come: every output is settled, and all of it is 6 blocks deep. For a person: "This channel is closed, and nothing more is on its way." What has `left` stays behind.

A reorganisation takes it back, and so does the preimage of a payment that this side did not have when the payment expired. `resolution` is `resolved` once all of it is 100 blocks deep. A server that does not answer changes neither.

It is `false` as long as the node does not know that. That is for good after a close whose outputs this side cannot tell, and after this side closed with a state that it had given up, which the node does not claim. Nor does the node follow the close of a plain channel that makes no payments, in a wallet that has neither `--final-commitment-updates` nor `--asset-conversion`.

### `closeStatus.auxiliary`

The transaction that closed the channel is an asset channel's. The row's own `auxiliary` is the channel's type now, and a channel can close with the other one while it switches between bitcoin and an asset.

### In the balance

From the moment the node has seen the close, each sat of this side is in one figure:

| Where it is | Figure |
|---|---|
| Not home, after the close of a bitcoin channel | `pendingCloseBalanceSats` of `GET /info` |
| Not home, after the close of an asset channel, under units or not | `assetChannelClosingSats` of `GET /balance` |
| In a payment that is not decided | `unsettledSats` of `GET /balance` |
| Home | `onchain` of `GET /balance` |
| Paid as a fee, taken by the peer, `left`, an anchor's 330 sats, or paid by an agreed close to an address that is not the wallet's | None |

Bitcoin is home once the wallet's history has the transaction that brings it, which can be before a block has that. So the coin of an agreed close counts as `onchain` from the mempool on, whichever side's version it is. The sats under units leave the figure once a block has their payout and the wallet host has it: they stay under the units.

The figures go by the transaction that closed the channel, and not by the channel's type now. Until the node has seen it, the channel's balance is in the first or the second figure, by its type, and its payments under way are in the third.

## When the data here is older than the peer's

A disk or a virtual machine that is put back to an earlier day brings a wallet back whose channels have gone on since. Any state that this side could close with may be one that it has given up, and sending that can cost the channel's whole balance. So the node sends nothing more on such a channel. It refuses a force close, a payment, a splice and a close with the peer.

One of two things has to prove it. A word of the peer alone does not:

- The peer shows, when it connects, a secret that only this side can have given it.
- The chain has a commitment that both sides have signed and that the data here does not have.

From then on the channel's row has `localDataLoss: true`, for good.

### Before the peer has spoken

The node closes a channel by itself where a payment is still open at its time limit. An older copy can have such a payment that was settled long ago, and it cannot know that before the peer has said how far the channel is. So a close of this kind waits until the peer has connected in this run of the node, and one minute more, in which it can settle the payment.

If the peer stays away, the node closes without its word, in a run that has lasted for a minute, since a peer that is online needs some seconds to connect. The wait begins 6 blocks before the close is due, so where it is 6 blocks long a node that runs all the time closes no later by it. The blocks count from the first one at which a run sees the payment that near, over all runs:

| The payment | The close waits at most |
|---|---|
| Sent by this wallet for itself | 144 blocks, about a day |
| Sent by this wallet with a ceiling for its time limit (`cltvLimit`), as for a swap | 6 blocks, or until 12 are left before the ceiling |
| To this wallet, or forwarded by it | 6 blocks, or until 12 are left before the money could be lost |

With 12 or fewer left when a run begins it is one block, and with 1 or 2 left only the minute. An app that runs for minutes at a time can need one run more for its close. Where the peer stays away and few blocks are left, its claim can then come some blocks too late, so keep the app open while `exit.waitsFor` is `peer`.

A close that a person asks for does not wait. On a copy that is older than the peer's it can lose the channel's money, so let the peer connect first if a backup was put back.

A wallet that [was moved, or put back from a copy of its files](../src/cli/README.md#a-wallet-that-was-moved-or-put-back-from-a-copy), knows that it may be an older one. There the waiting has no end: `restoreRecencyUnproven: true` is on the channel's row until the peer has said that the data here is the newest, and no start, deadline or block closes the channel before that. A force close that a person asks for is refused too, unless it comes with `acceptStaleStateRisk: true`.

A virtual machine that is put back together with its memory goes on in the same run of the node, and there the peer has spoken already. Restart the node right after that.

### Until the peer closes

`state` is `ERRORED`. The two balances are not known. They read 0, and `unknownBalanceChannels` of `GET /balance` counts the channel, so that an app can say that a figure is missing.

Only the peer can close the channel. The node tells it at each connection how far the data here is, and a peer that runs beignet closes a bitcoin channel by itself then. It does not do so for an asset channel: ask the one who runs it. For a person: "This wallet is an older copy. The other side has to close this channel. Your money comes back after that."

### Once it has closed

`closeStatus` is there as after any other close, and what is this side's comes home in the same way:

| On the close | What becomes of it |
|---|---|
| This side's balance, in bitcoin alone | It comes home. |
| On a bitcoin channel, a payment that the data here has | It is claimed, or taken back once it has expired, if the peer connected before it closed. |
| Any other payment | Nothing looks after it. `closeStatus.unknownPayments` says how many there are, at least. |
| This side's balance with units of an asset | It stays where it is, and so do the sats under it. `closeStatus.outputs` is absent, and the balance goes on being unknown. |

`closeStatus.over` speaks of what is in `outputs`. It says nothing of `unknownPayments`.

## In the log

`GET /logs` has these lines. The daemon prints them only at the log level `debug`.

| Line | When |
|---|---|
| `final_exit_waits` | At each change of the word, with the reason the server or the wallet gave. `waitsFor` is `null` once a block has the close, and once the wait for the peer is over. |
| `final_funding_unread` | The server has no answer for a funding. |
| `final_funding_read` | It has one again. |
| `coins_held_unproven` | The server does not have a funding that coins wait for, and the wallet cannot tell whether something else has spent for good what that funding needs. Either nothing proves the block that has such a spend, or a read has failed at three blocks in a row. With the reason. The coins stay set aside. Once for each funding. |
