# Closing on the chain when blocks are expensive

A channel's way out is a transaction that both sides signed before anybody needed it. Its fee was fixed then, and blocks may cost more when it goes out. This document says what the node does about that, what it may cost, and what an app can tell a person who waits.

It is about final channels under mainnet's rules. Today only `mainnetRulesOnRegtest` turns these rules on, for tests. Without them nothing here happens, and the fields below are absent.

## What the node does by itself

- **It sends the exit again at each block**, until a block has the channel's close.
- **A child pays for it.** Where the exit pays less than it should, the node spends the exit's anchor and confirmed coins of the wallet in a transaction that pays for the two. It does the same for the peer's commitment when that is the one that the server has.
- **The two go together.** Where the server refuses the exit alone, the node offers it both at once (`blockchain.transaction.broadcast_package`). It goes by what the server lists afterwards, whatever it said.
- **The child rises.** There is a new one every 6 blocks at most, or every 2 once a payment has 18 blocks or fewer left. For payments with a deadline it rises by half each time, and at least to 1.5 times the estimate. For the rest it follows the estimate, once that is half as high again. Where the server refused the exit alone, the rest goes 1 sat/vB above the estimate, whose decimals the wallet cuts. While the server does not show the two, it rises by half each time, up to its limit below or to 100 sat/vB. While there is no estimate, the rest waits for one for 3 blocks, and then counts it as 10 sat/vB.
- **Claims rise too.** On an asset channel, a claim with a deadline that the wallet's coins pay and that the server refuses alone goes with a child of its own.
- **Its coins are set aside.** The wallet's coins that a child spends, and what it gives back, are set aside until the close is 6 blocks deep. The balance counts them, and a send cannot use them. `GET /utxos` lists them as `frozen`. A send that finds no other coin fails with `No inputs specified in setupTransaction.`, and `POST /utxo/unfreeze` refuses them until then.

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

`GET /channels` and `GET /channel` have two fields for it. Their times count from this run of the node: a restart begins them anew.

### `exit`

`exit.waitsFor` says what the way out waits for now, and `exit.since` since when, in ms since the epoch. The field is there from the request for the exit on, or from when the server has the peer's commitment, until a block has the close.

| Word | What it means | What a person can do |
|---|---|---|
| `block` | The server has the transaction. The next blocks decide when it is in. | Nothing. With low fees it can take hours. |
| `coin` | To pay more, the node needs a confirmed coin that the wallet does not have. | Send some bitcoin to the wallet, and wait until a block has it. |
| `package` | The server refuses the exit alone, and takes no two transactions at once. | Wait until blocks cost less, or connect the wallet to a server that takes packages. |
| `fee` | The exit is at the most that it may cost, and blocks cost more now. | Wait until they cost less. The node tries at each block. |
| `server` | The server refuses the exit for another reason, or has not shown it yet. The log has the reason. | Wait for the next block. If it stays so, look at the server, or use another one. |

A word can change back. `block` becomes `server` when the server had the transaction and has it no more, and the node sends it again.

For a person, "Your money is on its way back. The network is busy, so it can take a while" is enough for `block`, `fee` and `package`. `coin` is the one that needs them: say where to send bitcoin, and how much. For a first child 660 sats for each sat/vB of the estimate are enough, and 65 more for each open payment. Count the estimate as 7 sat/vB if it is lower. `POST /channel/close` is not needed again in any of these cases.

### `fundingUnreadSince`

Since when the server has had no answer for the channel's funding, in ms since the epoch. It can be there while nobody closes the channel, and also while the wallet is offline. The first answer ends it. For a person: "We cannot check this channel right now." If it stays for hours while the wallet is online, use another server.

## In the log

`GET /logs` has these lines. The daemon prints them only at the log level `debug`.

| Line | When |
|---|---|
| `final_exit_waits` | At each change of the word, with the reason the server or the wallet gave. `waitsFor` is `null` once a block has the close. |
| `final_funding_unread` | The server has no answer for a funding. |
| `final_funding_read` | It has one again. |
