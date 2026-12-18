# Depth-locked splices and conflicted-splice revert (beignet extensions)

Two beignet extensions to BOLT 2 splicing, introduced for issue #760 so a
lightning-first wallet can take an on-chain payment from a payer it has not
paired with as a splice of its existing channel, instead of a second channel.
Both are wire-compatible with peers that do not implement them: the first is
an odd TLV a peer may ignore (with the consequence described), the second
rides beignet's custom message type and is never sent to a peer that has not
spliced with a lock depth.

Section 3 is no extension and adds no message: it is what a node keeps when
it adopts a zero-conf splice at zero confirmations, and how it detects, holds
and refuses the case where that splice can never confirm (issue #2248).

## 1. Per-splice lock depth

### Problem

On an `option_zeroconf` channel, `splice_locked` is sent the moment
`tx_signatures` completes, so a splice funded by a third party's coin becomes
the live funding at zero confirmations. If that third party double spends its
input, both sides sit on a funding output that will never exist. That is why
the direct-funding receiver used to keep every unpaired payer on the
new-channel path.

### Extension

`splice_init` carries an optional TLV:

| type  | name         | value | meaning |
|-------|--------------|-------|---------|
| 65537 | `lock_depth` | `u16` | the confirmations this splice must reach before either side sends `splice_locked`, whatever the channel type; 1 to 2016 |

The type is odd (a peer that does not know it ignores it) and in the
experimental range, so it cannot collide with a type the splicing spec assigns
later. The acceptor echoes the same TLV in `splice_ack` when it will honour
it. An initiator that asked and got no echo sends `tx_abort` before any
`tx_add_input` leaves: a peer that would lock at broadcast is exactly the peer
the depth exists to protect against.

Requirements:

- An acceptor MUST NOT honour a `lock_depth` larger than it is prepared to
  wait: until the lock the channel cannot cooperatively close, so the depth is
  how long it has only a unilateral exit. Beignet honours at most 6
  (`SPLICE_LOCK_DEPTH_ACCEPT_MAX`), asks for at most 6, and answers a larger
  request with `tx_abort` before any input is added.
- A node that sent or echoed `lock_depth` MUST NOT send `splice_locked` for
  that splice before the splice transaction has `lock_depth` confirmations,
  even if `option_zeroconf` was negotiated. (The splicing draft already says a
  zero-conf node MAY send `splice_locked` immediately; this makes the wait a
  MUST for that one splice.)
- The funding watch for the splice output MUST use at least `lock_depth` as
  its depth.
- Nothing changes for the pending-lock window itself: both commitments are
  kept in lockstep, HTLCs may flow, and the balance the splice adds is not
  usable until both sides have locked.

Beignet: `ISpliceInFlight.lockAtDepth`, set through
`LightningNode.spliceInWithInputs(..., { lockAtDepth })`; the direct-funding
receiver sets it for an unpaired payer (`unpairedSpliceDepth`, default 3).

### Closing inside the window (issue #764)

Being on chain and being locked are two facts, and the close paths need the
first one on its own. The moment the splice is mined the pre-splice funding
output is spent, so every commitment built against it is unconfirmable, while
`splice_locked` still owes the chain another `lock_depth - 1` blocks. An
ordinary splice has the same window, between its first confirmation and
`minimum_depth`.

- The funding watch reports both: `funding:seen` (in a block, at any depth,
  stamped on the record as `confirmedHeight`) and `funding:confirmed`
  (`max(minimum_depth, lock_depth)` reached, which is what sends the lock).
- A force close planned in the window is built against the SPLICE: the peer's
  signature over the post-splice commitment is on the in-flight record, so the
  commitment exists whether or not the lock was ever sent.
- It is a broadcast decision, not an adoption. The channel stays on the
  pre-splice funding, because a splice at one confirmation can still be reorged
  out, and only an unmoved channel can still build the pre-splice commitment.
  `closeSpendsSpliceTxid` records which of the two fundings the transaction on
  the network spends; `funding:unseen` retracts the sighting and re-drives the
  close on the old funding. The adoption proper still happens at the lock
  depth, and re-drives the same close onto identical bytes.
- Cooperative close still waits for the lock: `shutdown` is refused for the
  whole SPLICING window rather than negotiating against a funding that can
  change under the negotiation.

## 2. Conflicted-splice revert

### Problem

Past `tx_signatures` BOLT 2 offers no abort, only RBF, and beignet has no
splice RBF. If a depth-locked splice's third-party input is spent elsewhere
and that spend confirms, the splice can never confirm and the channel would
stay mid-splice: HTLCs still flow, but no further splice (channelize,
just-in-time splices, splice-out sends) can start.

### Extension

Both peers still hold valid commitments on the pre-splice funding (the live
state never left it: adoption happens at `splice_locked`, which never came).
So the recovery is to drop the splice candidate on both sides and continue on
the old funding, once BOTH have verified the conflict on their own chain view.
Neither side ever reverts on the other's word.

Detection: while a depth-locked splice is pending, BOTH sides watch every
splice input that is neither the shared 2-of-2 funding input nor one of their
own wallet inputs (the acceptor therefore watches the initiator's inputs too,
so a wallet that double spends and goes silent cannot pin the LSP). A
confirmed spend of such an outpoint by a transaction other than the splice,
at `SPLICE_CONFLICT_DEPTH` (6) confirmations, while the splice itself has no
confirmed entry, is a conflict. A mempool-only conflict is not.

Messages, on beignet's custom message type (44069):

| subtype | name                 | layout |
|---------|----------------------|--------|
| 64      | `splice_conflict`    | `[32 channel_id][32 splice_txid][32 conflict_txid][u16 input_index]` (98 bytes; txids in internal byte order) |
| 65      | `splice_conflict_ack`| `[32 channel_id][32 splice_txid][u8 agreed][u16 reason_len][reason utf8]` (`agreed` 0 or 1; reason at most 256 bytes) |

Flow. The exchange runs under quiescence, as every fundamental channel
change does: between one side's revert and the other's, no update may be in
flight, or a commitment round crossing that window would be signed against
one funding on one side and two on the other.

1. A node that observes the conflict records it durably on its in-flight
   record and opens a quiescence handshake (`stfu`, initiator) on the
   channel. Only once the channel is QUIESCENT with it as initiator does it
   send `splice_conflict`, naming the splice, the conflicting transaction and
   the splice input it spends. A handshake the peer owns is not contested:
   the peer is asking the same thing, and the node answers instead. The
   request is re-made on reconnect and on every block until the splice is
   reverted, with a backoff after a request that timed out.
2. The receiver requires the channel to be quiescent with the peer as
   initiator (else `agreed = 0`, "not quiescent", nothing changes), then
   verifies independently: the splice must be its own pending, unlocked,
   unconfirmed one; the named input must not be the shared 2-of-2 funding
   input; the conflicting transaction must spend that input and sit
   `SPLICE_CONFLICT_DEPTH` deep in the input's script history while the splice
   does not. If all of that holds it reverts, commits the revert to disk, and
   answers `agreed = 1`; a revert whose commit failed answers `agreed = 0` so
   the peer re-asks. Otherwise `agreed = 0` with a reason and nothing changes.
   One verification runs per channel at a time and a refuted claim is not
   re-fetched until the next block.
3. `splice_conflict_ack` ends the quiescence session on both sides, whatever
   it says: the receiver leaves it as it acks (the revert itself exits
   quiescence), the requester as it acts on the ack. A node whose request is
   answered `agreed = 1` reverts. `agreed = 0` keeps the record (the peer may
   be behind on the chain), leaves quiescence, and the next block re-asks.
   Ordered delivery makes the remaining window safe: the receiver's updates
   after its ack arrive after the ack, by which time the requester has
   reverted, and neither side sends an update before its own revert because
   both are quiescent. Both sides may detect and ask at once; the funder
   tie-break decides whose session it is, the other side answers, and an ack
   for a splice already reverted is ignored.
4. A requester that hears nothing within 60 seconds (a peer that does not
   speak the extension, or one whose handshake never completed) abandons the
   request and disconnects the peer: quiescence has no un-stfu, and a
   disconnect is the one reset the spec gives it. The reconnect re-asks
   after a backoff.
5. A node that has already reverted a splice answers `agreed = 1` to a late
   request about it, from a durable list, so a restart on one side cannot
   leave the other mid-splice.

A released asset conversion ([Asset conversion splice](ASSET-CONVERSION-SPLICE.md))
rides the same two messages directly on its channel, with no `stfu`: its
quiet already refuses every update on both sides, so none can cross between
the two reverts. Each side watches all of the candidate's own inputs, its own
coins included. A request unanswered in 60 seconds sets the backoff with no
disconnect, since there is no quiescence session to reset. The requester
takes an `agreed = 1` on its own recorded verdict also with no request
pending, and a side that has reverted sends one unprompted `agreed = 1` at
each reconnect until a round of the parent channel passes the conversion's
state number. A peer that never released answers `agreed = 0` with "Asset
conversion candidate is not released here"; a requester holding its own
verdict, whose own revert would not be refused, then reverts alone, since its
verdict means the candidate cannot confirm short of a reorganisation deeper
than the conflict's depth. After an adoption that a reorganisation undid, a
conflict at depth on the reconciled candidate is recorded by each side alone,
with no exchange.

Reverting: drop the in-flight record and session, return to the pre-splice
state, drop the splice's pre-splice spend watch and rebroadcast obligation,
re-arm the funding watch on the old outpoint (a splice watch replaces it),
persist, and emit `splice:reverted`. Signature material for the abandoned
splice is retained on the channel for the residual below.

Residuals. A depth-locked splice that never confirms and never sees a
confirmed conflict either (the payer's parent transaction reorged out and
replaced, an input the network will not relay, a mempool-only double spend
kept alive) leaves the channel SPLICING: HTLCs still flow and a force close on
the old funding still works, but no further splice can start until the
transaction confirms or a conflict does. The per-block rebroadcast covers
eviction only. A reorg deeper than `SPLICE_CONFLICT_DEPTH` that un-mines the
double spend and lets the splice confirm after both sides reverted would put
the channel's funds in the new 2-of-2. That funding is closeable
cooperatively, or with the retained signatures only if no update followed the
revert: the retained signature covers our spliced commitment at the
`commitmentNumber` recorded with it, and the channel keeps advancing (and
revoking) on the old funding with the shared commitment number, so after the
first post-revert update the retained commitment is a revoked state on the
new funding and broadcasting it would hand the peer a penalty. Beignet builds
no recovery path for this; it records the material and states the residual.
The same depth class the rest of the node treats as final.

## 3. An adopted zero-conf splice that can never confirm

### Problem

An `option_zeroconf` channel without a lock depth sends `splice_locked` at
`tx_signatures` and adopts the splice at zero confirmations: its output
becomes the funding, and the peer's signature over our commitment on that
output replaces its signature over our commitment on the funding the splice
spends. Should a competing spend of one of the splice's other inputs then
confirm, the splice can never be mined, and neither can any commitment on its
output. BOLT 2 lets a node discard its commitments on an ancestor funding once
both sides have locked, and beignet did, so such a channel was left with no
unilateral exit of its own.

### What the adoption keeps

The splice's rebroadcast entry (`unconfirmedSpliceTxs`, issue #756) carries a
`previous` record from the adoption until the chain takes the splice:

- the earlier funding's outpoint and value, and the peer's funding key on it
  (a peer may send a fresh key in each splice);
- the balance offsets, the earlier funding's balances minus the adopted ones,
  signed: an HTLC added after the adoption takes its value out of the balance
  on both fundings alike, so the earlier balances are the live ones plus the
  offsets, never the figures at the adoption;
- the peer's commitment signature and HTLC signatures over our commitment on
  the earlier funding, with the feerate and lease height they cover;
- our commitment number at the adoption.

The splice's own commitment exchange signs at the current number with no
revocation, so that commitment stays unrevoked until the next
`commitment_signed` we take: the `revoke_and_ack` it answers reveals that
number's secret, which revokes the commitment on every funding. The write that
moves our number past the adoption's, the one that `revoke_and_ack` waits on,
deletes the two signatures and keeps the rest of the record.

The first release with the record only kept it. A zero-conf splice adopted
before that release kept nothing, so its earlier commitment cannot be rebuilt
from the channel's row. A held channel's closes publish that commitment when
it is provably safe (below, "The exit on the earlier funding").

### Detection

From the adoption until the chain takes the splice, the node watches every
input of each entry but the shared one, its own wallet inputs included: the
only legitimate spender of a coin pledged to a splice the channel already
stands on is that splice (a zero-conf channel cannot RBF a splice). The shared
input is the one spending the outpoint of the pre-splice leg (issue #479)
that names the splice, so a wallet coin spending another output of the same
earlier funding is watched too; a row with no leg skips only the inputs
spending an output of a transaction the channel funded on.

The watches are armed at the adoption, on the funding watch the adoption asks
for, and at every start for each row that reaches its funding watch, a force
closed one included. Each arming reads the inputs at once rather than at the
next block: the hold has to be in place before the channel's first update. At
a start, the channel's `channel_reestablish` waits for that first read while
it answers not-ready (no block header yet), and goes once it answers; a read
that fails, or 30 seconds from the peer's connection, lets it go as before.

Only the node's own chain reads count, and only a confirmed spend of the
watched outpoint by another transaction. A mempool spend, a broadcast refusal
of any wording, the splice's absence from the mempool and a missing parent do
not: the splice is rebroadcast as before (issue #756). Below six
confirmations the watcher reports the conflict (`splice:input-conflict-seen`,
with its depth); at six (`SPLICE_CONFLICT_DEPTH`) the node records it.

### The record and the hold

The record is the entry's `conflict`: the competing transaction (display
order), the input it spends, its height and when it was recorded. The channel
is held while any entry carries one, from that entry on: each later splice
spends the output of the one before it, so it is dead too, while an earlier
entry is still owed and still rebroadcast. The record is written best effort,
like the funding quarantine (issue #593): the hold applies in memory at once,
and an unwritten record is raised again by the first read after a restart. A
restart reads the hold from the row before any chain read. A malformed record
is dropped on read and the entry kept.

While held:

- the dead splices are no longer rebroadcast, nor their pledges renewed; the
  watcher's queue drops them, and on a row already force closed on a dead
  splice's output, that close's commitment and its anchor child, whose CPFP
  stops re-bidding;
- `BROADCAST_PERMANENT_FAILURE` and `SPLICE_BROADCAST_REFUSED` stop recurring
  for them, and a broadcast report about one says `retained: false`; the
  refusal of the offer below is raised as `BROADCAST_FAILED` at most once per
  hold and conflict, and logged each time;
- nothing is rolled back: the funding, the locked and earlier fundings, the
  entry with its bytes and `previous`, and both chain watches stay.

Each block, the node reads each held splice again. The splice in a block, or
in the mempool, lifts the hold, as does the funding watch reporting it
confirmed; on a lift the inputs are watched afresh, so a conflict that
confirms again is reported again. A confirmed spender of the outpoint keeps
the hold at any depth, and the record follows it when the conflict was
replaced and the replacement mined. The conflict back in the mempool (a reorg
of its block) keeps the hold. A read finding neither the conflict nor the
splice keeps it and offers the splice to the network once for that block,
without renewing its pledges or queueing it for retries; accepted, the next
read sees it and lifts. A lift also sends again a close of ours on a dead
splice's output that the hold gave up: its commitment and anchor child go
out through the same re-arm a restart uses.

A start reads a held channel's inputs before its `channel_reestablish`, and a
read overtaken by a block header is read again rather than taken as an
answer, so a conflict it saw is recorded before the channel resumes.

### What the hold refuses

The texts below share one core, C: `the funding transaction <splice> can never
confirm: its input <i> was spent by <conflict> at height <h>`, txids in display
order.

**The soft hold, one to five confirmations.** From the watcher's first report
of a confirmed competing spend (`splice:input-conflict-seen`) until the full
hold, the channel takes no new HTLC either way, in memory only and with no
wire change. An add of ours is refused with `Cannot add HTLC: a competing
spend of the channel's funding transaction <splice> is confirmed at depth
<d>` (code `HELD`). An add of the peer's is committed, as BOLT 2 requires, and
failed back once irrevocably committed, never forwarded or settled; the HTLC
is stamped when it arrives, so one admitted under a hold is failed back even
if the hold has lifted since, and after a restart. Nothing else is refused:
settles, fails, fee rounds, commitments, splices and closes go on. Each block
the node reads the conflict again, and any read that does not show it
confirmed lifts the soft hold, the inputs then watched afresh; the full hold
replaces it at six.

**The full hold, six confirmations.** The channel signs nothing on a funding
that can never confirm:

- an add of ours: `Cannot add HTLC: C, so the channel signs no new
  commitments` (code `HELD`);
- a fulfil, a fail or a fee update of ours: `Cannot settle HTLC: C`, `Cannot
  fail HTLC: C`, `Cannot update fee: C`. The channel answers that it cannot
  settle, so the obligations stay queued: a fulfil without a commitment round
  moves only the dead output and claims nothing;
- a commitment of ours, by any path that would sign a new one (an update
  round, a pending-splice batch, a splice's own commitment exchange):
  `Cannot sign a commitment: C`;
- the peer's `commitment_signed`, plain or as a `start_batch` batch, is met
  first, before any batch is collected: a channel-scoped `warning` and a
  disconnect, `Refusing commitment_signed: C; this node signs no new
  commitments on it`, with no `revoke_and_ack` and nothing written. The peer's
  update messages themselves are taken, and a fulfil of the peer's releases
  its preimage upstream at once;
- splices: `Cannot splice: C` (a refusal, not a busy channel to retry), and a
  peer's `splice_init` gets `tx_abort` with `the channel funding can never
  confirm`. A splice on top still before our `tx_signatures` when the hold
  lands is aborted; one past them completes as a dead later entry, and is not
  published;
- cooperative close: `Cannot close cooperatively: C, so no close of it can be
  mined`; a peer's `shutdown` gets a warning and a disconnect, `Refusing
  shutdown: C`. A close the shutdown exchange began before the hold signs
  nothing more: our proposals are refused with the same text, the peer's
  `closing_signed`, `closing_complete` and `closing_sig` get a warning and a
  disconnect (`Refusing <message>: C`), and a reconnect resumes no
  negotiation. A recorded mutual close on the dead output is not rebroadcast,
  by `rebroadcastClose` or at a restart;
- force close on the dead output: never. When the exit below is open, every
  close publishes our commitment on the earlier funding instead; otherwise
  `Cannot force close: C, so a commitment on it cannot be mined; no commitment
  on the earlier funding <earlier> is safe to publish (<why>)`, after the
  never-broadcast refusals of a stale or revoked state. No reason passes it,
  the operator's (`'user'`) and `acceptStaleStateRisk` included, and every
  path into a close meets it: the HTLC backstops, the stuck channel scan, the
  peer's `error`, `rebroadcastClose`, the restart's CPFP re-arm (which
  returns without a word) and `rescueFforEpoch`.

What stays allowed: `channel_reestablish` (ours unchanged, naming the adopted
splice in `my_current_funding_locked`), retransmissions of what was already
sent (a `revoke_and_ack` or a `commitment_signed` signed before the hold), the
peer's `revoke_and_ack` for a commitment signed before the hold, and every
chain path: a close of the peer's on the earlier funding, current or revoked,
is classified and swept or punished as any peer close is, and the record
stays.

After each `channel_reestablish` the peer receives one channel-scoped
`warning` per connection: `C; this node signs no new commitments on this
channel`.

When the full hold lifts on a live connection, what a `channel_reestablish`
under it held back goes at once rather than at the next reconnect: a
`commitment_signed` owed to the peer, the settles owed on the channel, the
restore repair and a close negotiation under way.

**HTLCs while held.**

- With the exit open, each HTLC deadline backstop closes as on any channel,
  on the earlier funding. Otherwise each one that would force close the
  channel (claiming an inbound HTLC, timing out an offered one, moving a
  forward on chain) declines and raises `node:error` `HTLC_DEADLINE_HELD`,
  kind `funding-conflict`:
  the channel, the HTLC, its expiry and the height, C, and the hold's exit
  sentence (that of `SPLICE_FUNDING_CONFLICT` below), throttled per HTLC and
  backstop like the recency hold's notices. No acknowledged force close is
  named: none can be mined.
- With the exit open, the stuck channel scan times a held channel out as any
  other, and its close is on the earlier funding; a close refused all the
  same is logged once per hold (`stuck_close_refused_funding_conflict`) and
  never reported as a close. Otherwise it skips a held channel and drops its
  reestablish, errored and shutdown timers, so it never reports a close it
  did not make, and a hold that lifts on a channel disconnected meanwhile
  starts its patience from that block.
- A peer's fail of an HTLC we forwarded over a held channel is deferred to a
  removal round that never completes, so the upstream HTLC is not failed off
  chain: at its own deadline the backstop of that healthy upstream channel
  force closes it. A peer's fulfil is released upstream at once. An HTLC the
  peer offered after the adoption exists only on the dead output and is lost
  whatever happens; one offered before it is lost unless the peer closes the
  earlier funding or cooperates.
- A received HTLC that becomes irrevocably committed under the full hold (the
  peer's `revoke_and_ack` for a round signed before it) is neither forwarded,
  settled nor failed while held. Once the hold lifts, one admitted under a
  hold is failed back and any other is handled as on any channel.

**Residuals.** A held downstream channel can force close healthy upstream
channels at their HTLC deadlines, as above. A peer without this change keeps
offering updates and meets a warning and a disconnect on each
`commitment_signed`. A held channel left in SHUTTING_DOWN ends every
connection to that peer right after `channel_reestablish`, for all its
channels with us: both sides retransmit `shutdown` at a reconnect, and the
peer's meets a warning and a disconnect. Where the exit below is closed, the
hold is the answer.

### The exit on the earlier funding

Our commitment on the funding a held splice spent is safe to publish exactly
when the secret for its number never left and the peer's signatures kept at
the adoption cover the bytes published: the splice's commitment exchange
signs at the current number with no revocation, and one secret revokes a
number on every funding. So the one exit is our commitment there at the
adoption's number, and every close of the channel takes it when the gate
passes:

| Case | Exit | Why |
|---|---|---|
| Our number still the adoption's, the entry adopted with the record, the first entry; opener or acceptor; peer present or gone; NORMAL, ERRORED, AWAITING_REESTABLISH, force closed on the dead output, or closed by a mutual close on it that can never be mined | Every close publishes our commitment on the earlier funding, and a close already on the dead output is re-driven there | The secret never left; the kept signatures cover the bytes; the role changes only who pays the commitment fee |
| As above, adopted before the record | None of our own: hold, until the peer's signature is imported ("A row adopted before 0.47.1" below) | Nothing on the row signs the earlier commitment; the peer's own commitment there is unrevoked, and a close of it is swept |
| Any revocation of ours since the adoption | None: hold, never publish | Our earlier commitments are revoked; a peer watching that funding could take all of it |
| An earlier splice still unconfirmed | None: hold | The funding the held splice spent is not on chain |
| The splice seen in a block after all (a reorg) | The hold lifts, and a close on the earlier funding is re-driven onto the splice's output | Our commitment there at the adoption's number is unrevoked too |
| A close on the dead output of any kind | Never | It can never be mined |

The gate, every clause of it, after the never-broadcast refusals of a stale
or revoked state: the held entry is the first and kept the peer's
signatures; our commitment number is the one kept with them; nothing but our
own commitment is recorded spending the earlier funding; the kept commitment
signature covers the commitment rebuilt from the earlier funding (the live
state with that funding's outpoint, value and peer key, the kept signatures,
feerate and lease height, and the live balances plus the kept offsets); and
each kept HTLC signature verifies against the HTLC outputs of that very
rebuild, at its feerate, so an HTLC the peer fulfilled or failed during the
hold, in a round we never signed, is asked about where it stands on the bytes
published. A refusal says which clause failed, as `<why>`:

- `a later commitment was signed after the adoption`;
- `its signature was not kept (adopted before this version)` (see "A row
  adopted before 0.47.1" below);
- `an earlier splice is still unconfirmed`;
- `the earlier funding is already spent by <txid>`;
- `the kept signatures do not cover the commitment`.

The channel lists `fundingConflict.exit` `'earlier-funding-close'` while the
gate passes, and `'none'` with `exitBlockedBy` (the `<why>`) otherwise; the
`SPLICE_FUNDING_CONFLICT` report's exit sentence follows the gate the same
way.

The close stamps `closeSpendsFundingTxid` with the earlier funding and stays
on the dead splice's row; the anchor child and the monitor read the earlier
funding's view, and a restart rebuilds that view from the stamp and the kept
record, so the restored monitor, the startup CPFP re-arm and a rebroadcast
claim and price on the earlier funding with its signatures. The entry and its
record stay on the row until that close resolves. A row already force closed
on the dead output is re-driven onto the earlier funding when the hold is
recorded, and when it is read from the row at a start (once the restored
watches have read). If the splice is then seen in a block after all, the hold
lifts and the close is re-driven onto the splice's output. A hold lifted any
other way (the splice seen in a mempool again) leaves the close on the earlier
funding standing until then: a rebroadcast or a restart's re-arm sends it
again, and its view stays the earlier funding's.

**HTLCs after the close.** The close carries the HTLCs our commitment at the
adoption's number carried: received ones are claimed by HTLC-success with the
kept signatures, offered ones by timeout, and one the peer fulfilled during
the hold sits at its own output. An offered HTLC absent from the close (added
after the adoption, on the dead output alone) can never be claimed by
anyone, so once the close is irrevocably confirmed its upstream is failed off
chain rather than force closed at its deadline; one whose preimage the peer
revealed during the hold settles upstream instead and is never failed. Absent
means no offered output of the close carries its payment hash: one that
shares a hash with an HTLC on the close keeps the path it had before, its
upstream force closed at its deadline.

#### A row adopted before 0.47.1

A splice adopted before 0.47.1 kept no record of the earlier funding, so its
exit stays shut with `its signature was not kept (adopted before this
version)`. The peer still holds its own signature over our commitment on the
earlier funding: the last `commitment_signed` it sent before the adoption,
cached for retransmission. Two operator commands move it across, with no new
wire message.

**The export, on the peer.** `beignet channel export-earlier-signature <id>`
(`POST /channel/export-earlier-signature`, admin only) prints the peer's
cached signature over our commitment and its HTLC signatures, its commitment
number for us, `lastSentWasRevoke` and its funding key, or writes them to
`--out <file>`. It is read only, and the signature was sent to us once
already. The export is useless once the cache is replaced, which any
`commitment_signed` the peer sends on the channel after the adoption does
(one we then refuse included), as does an adoption of its own with a batch
outstanding or one that drove a new round at once. A peer fully held on
0.47.2 or later signs nothing, so its cache keeps; a peer that is not fully
held (under the soft hold, or with no chain read) still signs. Export before
the peer reconnects to us, with `--offline` (the daemon stopped). A taproot
channel, or one on which nothing was sent, is refused with `Cannot export the
earlier funding signature: <reason>`.

**The import, on our node.** `beignet channel import-earlier-signature <id>
<file>` (`POST /channel/import-earlier-signature`, admin only) writes the
record 0.47.1 would have written and opens the exit. The peer can sign any
commitment of ours at our number over the earlier funding, so nothing the
record holds comes from the file but the peer's two signatures: the funding
key comes from our own kept splice, the value is pinned by our own signature
on the splice, and the split by our own cached signature over the peer's
earlier commitment or by the operator. The import waits for the restored
funding watches to read and reads the earlier funding's value from the
chain, then checks, in order, each refusing with `Cannot import the earlier
funding signature: <reason>` and writing nothing:

1. The file is exactly the export's seven keys, for this channel (`the file
   is malformed (<field>)`), and the operator's values are well formed
   (`the operator value is malformed (<field>)`).
2. The channel is not taproot (`taproot channels are not covered`), is held
   on its first unconfirmed splice (`the channel is not held on its first
   unconfirmed splice`), is in a state that admits a force close (`the
   channel's state admits no force close`), and is not under the
   never-broadcast refusal (that refusal's own text).
3. The entry's signature is not kept already (`its signature is already
   kept`), and every later entry has its record (`a later splice has no
   earlier funding record`).
4. A pre-splice spend watch names the earlier funding (`no spend watch names
   the earlier funding`), and the kept splice's input spending it carries the
   2-of-2 witness whose script is the watch's (`the splice does not spend the
   earlier funding as recorded`). The peer's earlier key is that script's
   other key, and the export's key must be it (`the export's funding key is
   not the earlier funding's`).
5. The value: the chain's, then the operator's, the first our own signature
   on the splice verifies at (`the earlier funding value is unknown; give
   earlierFundingSatoshis`, or `the earlier funding value does not match our
   own signature on the splice (tried <v>[, <v>])`).
6. The split of `(earlier value - spliced capacity) * 1000` msat, the spliced
   capacity being the next entry's earlier value when a later splice sits on
   top: the operator's `localOffsetMsat` alone, or else "all ours" or "all
   theirs", taken only when our own cached signature covers the peer's
   earlier commitment rebuilt from it and not from the other. When it covers
   both (both main outputs of that commitment trimmed under each), neither
   is pinned (`the split of the earlier funding is not pinned; give
   localOffsetMsat from your own records of the splice`).
7. The exit's gate on the channel with that record, at the live feerate and
   then the committed one. Its reasons pass through (`the earlier funding is
   already spent by <txid>`); when nothing passes, `no candidate earlier
   funding commitment at commitment number <L> is covered by the signature
   (the export's signature is at commitment number <n>)`, where an `<n>`
   past `<L>` says the peer's cache was replaced.

The record is written with the feerate it verified at, in one durable write
of the row; a write that does not commit is undone (`the write did not
commit; nothing was imported`), a write that throws included. A node stopped
meanwhile answers `the node stopped before its funding watches read`. One
whose chain watcher did not start in this run, or whose restored funding
watches were not read within the minute the import waits (`the restored
funding watches were not read within 60 s; try again once the chain watcher
has read them`), refuses (`CHAIN_NOT_SYNCED`). The answer is `{ imported:
true, exit: 'earlier-funding-close', localCommitmentNumber, redriven }`, and
the node logs `earlier_signature_imported`.

**The operator's values** never come from the file. `--earlier-funding-sats`
(`earlierFundingSatoshis`) gives the earlier funding's value when the chain
does not; it is still pinned by our own signature. `--local-offset-msat`
(`localOffsetMsat`) gives the split from your own records of the splice, when
our cached signature cannot pin it (we sent a `commitment_signed` since the
adoption, or a feerate was staged since). An offset is the earlier funding's
balance minus the adopted one's: ours is `local before - local after`, and
the peer's is the rest of the sum. A splice-in of ours gives a negative
`localOffsetMsat`; a splice-out of ours a positive one.

**After an import** the channel lists `exit` `'earlier-funding-close'`, and
`conflictedBalanceMsat` becomes the live balance plus the offsets, as for a
row adopted on 0.47.1 or later. The import never closes an open channel, but
the automatic closes (the stuck-channel scan, the HTLC backstops) may close
it on the earlier funding at the next block, as for any row whose exit is
open. A row already force closed on the dead splice is re-driven onto the
earlier funding at once. With `--offline` the import waits for Electrum (a
minute, importing nothing without it, or when the funding watches were not
read) and, on such a row, for the re-driven close to reach the network; if it
is not seen, it answers `broadcast: false` with `broadcastError` (the last
broadcast error) and names `beignet channel forceclose <id> --offline` as the
next step.

### What the node reports

- `node:error` code `SPLICE_FUNDING_CONFLICT`, once per splice and conflict,
  naming the splice, the input, the conflict and its height, and the exit.
  With the exit open: our commitment on the earlier funding is safe for this
  node to publish, every force close of the channel publishes it there, and
  the HTLCs on it are claimed on chain (not those added after the adoption,
  which are not on it). Otherwise: no commitment on the earlier
  funding is safe for this node to publish, so the funds come back through
  the peer's close of that funding, the chain taking the splice, or the
  peer's cooperation, and HTLCs on the channel are lost unless the peer
  closes the earlier funding or cooperates.
- The events `splice:funding-conflicted` and `splice:funding-conflict-cleared`,
  relayed by the daemon.
- The channel lists `fundingConflict`: the held splice, the conflict, its
  input and height, the earlier funding, `closeOnSplice` for a channel already
  force closed on a dead splice's output, and `exit` (`'earlier-funding-close'`
  while the exit above is open, else `'none'` with `exitBlockedBy`).
  `htlcUsable` is false and nothing is sendable; `state` is unchanged.
- `getBalance()` moves the channel out of `localBalanceMsat`,
  `remoteBalanceMsat` and `unsettledBalanceMsat` into `conflictedBalanceMsat`
  (the daemon's `conflictedSats`, out of `lightning` and `total`): our balance
  on the earlier funding, the live balance plus the kept offsets, which leaves
  out what a splice-in added (its other coins come back on chain as their
  pledges lapse). Without `previous`, the live figure, flagged
  `conflictedBalanceIncludesSplice`. The daemon's errored and pending-close
  figures count a held channel the same way.
- The liquidity snapshots leave the channel out of what is active and
  sendable.
- Structured logs `adopted_conflict`, `adopted_conflict_cleared`,
  `adopted_conflict_offered`, `adopted_conflict_offer_refused` (each refused
  offer), `adopted_conflict_read_failed` (a first read or a held splice's
  read that failed; the hold is kept) and `adopted_input_parent_missing` (an
  input whose parent transaction the server does not give: raised once as
  `CHAIN_WATCHER_ERROR`, then only logged until the parent is read or the
  watch ends); for the soft hold `adopted_conflict_soft` (raised, or deeper)
  and `adopted_conflict_soft_cleared` (with the read that lifted it); and
  `refused_funding_conflict` (a peer's HTLC failed back),
  `close_skipped_funding_conflict` (a backstop that declined) and
  `stuck_close_refused_funding_conflict` (a stuck-scan close of a held
  channel refused although its exit was open); the re-drives log
  `splice_close_redriven` or `splice_close_redrive_refused`; an import of
  the peer's earlier signature logs `earlier_signature_imported` (the
  channel, our commitment number, where the value and the split came from,
  and the feerate), never the signatures.

### Downgrade

A build without the record (0.47.0 and earlier) reads such an entry as its
txid and transaction alone and drops `previous` and `conflict` on its next
write of the channel, after which the earlier commitment cannot be rebuilt
from the row and the hold is gone: that build rebroadcasts the splice, signs
commitments on its output and closes on it. A build with `previous` but
without the hold drops `conflict` the same way. A build with the hold but
without the exit refuses every force close of a held channel, and after a
restart it reads a close on the earlier funding against the dead splice's
funding, whose HTLC signatures claim nothing there. Do not downgrade below the
first release with the record while a zero-conf splice is unconfirmed, below
the release with the hold while a channel is held, nor below the release with
the exit while a close on the earlier funding is unresolved.

## Interaction with the rest of the node

- Direct funding: an unpaired payer's offer is serviced as a depth-locked
  splice only when the operator allowed it (`allowUnpairedSplice`) and the
  offered coin is confirmed; while any splice with the liquidity peer is
  negotiating or waiting on depth, further offers are declined before the
  payer's witness leaves, so the payer falls back to a plain send instead of a
  second channel. A reverted splice fails the request behind it. The splice
  is quoted at the node's live fee estimate, held between the relay floor and
  the splice ceiling (issue #763), so a stranger's splice is not signed at a
  feerate the mempool has already left behind, with no splice RBF to raise it
  later. The quote is capped at the highest rate the payer's coin and
  `max_total_fee_sat` can carry: the fee has to fit in the coin's headroom over
  the amount, and when that headroom is above the payer's ceiling the fee also
  has to leave a change output at or above the channel's dust floor, since the
  channel turns smaller change into fee and the payer would then pay the whole
  headroom. A coin and ceiling that cannot carry the relay floor are refused
  before the splice starts, and an operator-pinned `spliceFeeratePerKw` is
  used as given.
- Just-in-time receives: a held payment never rides a depth-locked splice; a
  hold arriving while any splice is pending fails fast with nothing fronted.
- HTLC deadlines: the per-block backstops that force close to claim an inbound
  HTLC whose preimage we hold, to time out an offered HTLC the peer sits on
  past its expiry, or to move an unresolved forward on chain all run on a
  SPLICING channel exactly as on NORMAL, in every phase of the splice (issue
  #774). The close is planned against whichever funding the chain has. The
  off-chain fail those scans prefer needs update traffic, which only the
  pending-lock window of an ECDSA splice carries; before that the scans wait
  for it rather than close, and the on-chain backstops stand behind them.
