# Routed asset payments on the private splice profile

Proposed design for two Beignet peers, issue [#2187](https://github.com/coreyphillips/beignet/issues/2187) Step 2. Nothing here is implemented. Code is cited at `e768e977`, the integration branch after Step 1.

An asset channel of the private splice profile (a dual-funded asset opening, or the asset era of a [conversion](ASSET-CONVERSION-SPLICE.md)) changes its commitments only in update rounds of its own (`startAssetSpliceUpdate`, [EXTENSIONS.md](EXTENSIONS.md), "Private asset splices on regtest"). A round already carries HTLCs with allocations by asset ID, and the commitment already has their outputs, second-level spends and claims. What a routed payment needs above that is missing: an onion, a way into the node's payment layer, the node's asset rules, and a chain exit at each HTLC's deadline.

Three things are new:
- **A version 2 round intent.** Its add also carries the onion and a small record for the host.
- **An outbox and a delivery list** in the channel's journal. The node's own changes are admitted to the outbox, and what a round commits for the peer reaches the node from the delivery list, each exactly once.
- **A channel view.** The node's asset payment paths take a channel of the profile beside the overlay's `Channel`.

The overlay's asset payment rules ([EXTENSIONS.md](EXTENSIONS.md), "Forwards with an asset leg" to "A plain HTLC on an asset channel") apply unless this note says otherwise.

## What the code does today

Each row was read at `e768e977`, and those marked "checked" were run on a scratch copy.

| Asked | Answer | Where |
| --- | --- | --- |
| When does `startAssetSpliceUpdate` resolve? | Once its intent has left, before the round commits (checked) | `src/lightning/channel/asset-splice-update-transport.ts:453-456` |
| Two intents cross at one height | The opener's commits. The other side's intent is replaced in its own journal with no error to its caller. The opener reports "Another asset update has priority at this height" (checked) | `asset-splice-update-transport.ts:274-281` |
| A round that cannot complete | A side that cannot take a layout reports it locally and answers nothing. The origin replays the same bytes only at a reestablish, and an opener can never replace them. A failure after the `offer` stage leaves both heads in progress for good (checked) | `asset-splice-update-transport.ts:658-682`, `:869-881`; `src/lightning/storage/asset-update-history.ts:292-304` |
| This side's adds | The ledger takes them only in id order (checked) | `src/lightning/channel/asset-splice-update-ledger.ts:225` |
| A round near an HTLC's expiry | Refused when an add expires within 18 blocks, or when any HTLC left after the round does. A round that resolves every HTLC inside 18 blocks commits, the settling fulfil included (checked) | ledger `:232`, `:301-302` |
| The claim of a received asset HTLC | Takes any preimage of its hash from the node's preimage store, and an invoice stores its preimage when it is made | `src/lightning/chain/asset-htlc-claims.ts:84-88`, `src/lightning/node/lightning-node.ts:5702-5707` |
| Claims that pay their fee from the HTLC output | The success and timeout claims from the peer's commitment, the delayed claim of a second-level output and the revocation sweeps. None can be built at a 354 sat carrier at any rate (checked) | `src/lightning/chain/final-output-claims.ts:91-97`, `:130-137` |
| A final HTLC's timeout | Reported to the node at 100 blocks | `src/lightning/chain/chain-watcher.ts:2624-2634`, `src/lightning/chain/types.ts:520` |
| An asset splice start | Refused only while the head reads a round in progress, from the `intent` stage | `src/lightning/storage/sqlite-storage.ts:1105-1109`, `asset-update-history.ts:292-304` |
| This build reading a journal with record kinds it does not know | Its history, claims and next round run as before. It cannot decode a version 2 intent: under the `intent` stage its claim builder throws "Wrong asset update intent or channel", and a remembered one at its next height stops that height (checked) | `asset-htlc-claims.ts:74-83`, `asset-splice-update-transport.ts:261` |
| A cooperative close of an asset type | None: `shutdown` is routed only for a plain current type | `src/lightning/channel/channel-manager.ts:7244-7258`, `:4745` |

## Scope

- **Which channels.** An asset current type of the recovery profile: an asset opening of generation 5, and an asset era of a generation 6 channel, which keeps the generation 5 type. Not generations 3 and 4: they have no remedy for a revoked asset commitment with HTLCs (ASSET-CONVERSION-SPLICE.md, "A wallet that runs both types").
- **Where.** Private channels on regtest, as the profile is (final wallets are refused off regtest, `src/lightning/storage/final-daemon-admission.ts:48`), between two Beignet peers that both set the feature pair below.
- **Refused on asset legs**, as on the overlay, for unchanged reasons:
  - blinded paths: a path is built from the node's own channels, and a blinded asset part is refused;
  - holds for an offline receiver: `hold_htlc` rides a blinded path;
  - announcement: BOLT 7 cannot verify a Taproot funding output or say how many units cross it, and #2098 step 17 keeps the profile private.
- **No bitcoin payment** takes an asset channel of the profile. The node offers no HTLC without units over one. A peer's plain HTLC that ends at the node is failed back `temporary_channel_failure` before the host is asked (Step 4b, decision 42): no peer of this engine sends one, since admission takes an add with 1 to 483 allocations.
- **Not here:** payments on the overlay (#2098), interop with other implementations, a conversion of the overlay, the just-in-time open of a wallet's first channel (its own design, chicory#156), and a cooperative close of an asset type (owner, 4 December: filed on its own after Step 7).

## The wire

**The feature pair.** Optional init bit 465, pair 464/465, `OPTION_ASSET_SPLICE_PAYMENTS`.
- **Why this pair.** It continues 456 to 463 and clears every pair in `FOREIGN_PAIRS` (`tests/lightning/feature-bit-collisions.test.ts:23-72`, nothing between 262 and 560). 463 is the conversion's, and a peer of an earlier build refuses a version 2 intent (`src/lightning/channel/asset-splice-update-intent.ts:87-96`), so the bit must say that the peer reads one.
- **When the bit lands,** the beignet block test (`feature-bit-collisions.test.ts:163-174`) and the comment in `src/lightning/features/flags.ts:89-92` move from 456-463 to 456-465.
- **What it requires:** bit 461, and so 459 and 457, with quiescence and splicing.
- **When a node sets it.** All of these hold:
  - the build switch `assetSplicePayments` is on (new, in `src/lightning/channel/auxiliary-switch.ts`, off until Step 6);
  - the wallet is generation 5 or 6 and its host is complete for recovery (`asset-splice-update-transport.ts:104-117`);
  - the host declares `assetSplicePaymentsVersion: 1` on its dual-funding member set, as it declares the recovery and conversion versions (`src/lightning/channel/asset-opening-provider.ts:747`, `:820`). That says its hooks read HTLCs of the profile, and its update members and `checkAssetUpdate` (below) read an asset era a conversion made;
  - the host supplies `checkAssetUpdate` and `valueIncomingHtlc`.
- **The surface.** `AUXILIARY_CHANNELS_API.declared` names `assetSplicePayments:v1` from Step 3, and it moves to `surfaces` in Step 6, when the switch turns on.

**When a node sends version 2**
- Every new round between two peers whose current inits both carry 465 is version 2, and no other round is. The inits are read when the round starts.
- A peer without 465 is never sent a version 2 intent. Its channel carries no routed payment:
  - an add over it is refused before anything is written;
  - the asset invoice's hint check does not count it;
  - a forward toward it fails back.

  Fulfils and fails of HTLCs already in flight, and fee changes, go as version 1 intents, which can carry them. A malformed fail owed then goes as a version 1 `fail` whose reason is the 32-byte `sha256_of_onion` and the 2-byte `failure_code` (34 bytes, shorter than any BOLT 4 failure), which a peer of this build reads as BOLT 2's receiver of `update_fail_malformed_htlc` does.
- **A version 1 intent is taken from any peer:** it is a round remembered before the pair was negotiated, or an earlier build's. Its add carries no onion, so it is failed back with `temporary_channel_failure` (`10 07 00 00`), with no event, and never reaches a hook.
- **A remembered intent replays its exact bytes** at reestablish, except the opener's own version 2 intent when the opener has no stage at its height and the pair is not negotiated on this connection (either init lacks 465: a side that lost the bit cannot run version 2 either). Step 3a decided this, as below.
  - **The drop is the opener's.** The opener appends `asset-update-dropped` (which `remembered` skips) and forms a replacement at the same height, as a payment round would, with `start`'s checks: the dropped intent's fulfils, fails (a malformed fail as its 34-byte fail) and fee, in the version the pair then gives, or with none of those a fee round at the committed feerate. The replacement is read from the journal at each reestablish and each block, so a restart still forms it, and a head past that height ends it. Its adds stay in the dropped record, and the outbox closes them as never offered. Without the drop an opener can neither replace a remembered intent nor have it taken (`:274-281`), and the channel's rounds stop at that height (checked).
  - **The receiver of a version 2 layout stages nothing until the origin's offer arrives.** It records the intent and acks it, and writes its `intent-v2` and `offer` stages only once the origin's offer arrives. The origin writes its offer only after the ack, so an opener with no stage knows its peer has none, and the acceptor replaces the opener's unstaged version 2 record with the opener's next layout at that height. Had the receiver staged at once, the opener's replacement would meet "Asset update conflicts with an existing round" there (checked).
  - **The head counts the peer's standing version 2 record** as the round in progress until the receiver stages, so its starts and asset splices wait during that window.
  - **An acceptor drops nothing.** Its own next round at that height replaces its own record (`:274-281`). An acceptor drop with nothing to send would leave the opener's starts refused for good.
  - **The one version 2 replay to a peer without 465** is the acceptor's own unacknowledged version 2 intent. An opener of this build takes it (it remembers it) or answers it with `layout_refused`, and an earlier build refuses it before recording it (`asset-splice-update-transport.ts:261`). Every new version 2 intent needs the pair.
- With the pair negotiated, `startAssetSpliceUpdate` takes fee changes only. With the switch on it does so on every channel of the profile, pair or not, so the outbox is the only author of the node's adds and resolutions there. Adds, fulfils and fails belong to the payment layer and to the ids of its outbox.

**The intent.** Version 2 keeps version 1's canonical JSON, re-encoded on decode and compared byte for byte (`asset-splice-update-intent.ts:157`): `[2, channelId, changes]`, at most 967 changes and 65,533 bytes (`:35`, `:70-72`). "Offerer" is the role (`initiator` or `acceptor`) of the side that offered the HTLC.

| Change | Version 1 | Version 2 |
| --- | --- | --- |
| add | `["add", offerer, id, msat, hash, cltv, allocations]` | the same, then `onion` (1,366 bytes, hex) and `host` (0 to 1,024 bytes, hex, `""` when empty) |
| fulfill | `["fulfill", offerer, id, preimage]` | unchanged |
| fail | `["fail", offerer, id, reason]` | unchanged |
| malformed | none | `["malformed", offerer, id, sha256OfOnion, failureCode]`, the code with BADONION (0x8000) set, as BOLT 2's `update_fail_malformed_htlc` |
| fee | `["fee", feeratePerKw]` | unchanged |

Between two peers with the pair, subtype 100 gains a phase, `layout_refused`: the attempt id and a reason of at most 256 bytes ("A round that cannot run", below).

- **The onion** is the BOLT 4 packet that `update_add_htlc` would carry. There is no blinding point, since no asset leg is blinded, and no other TLV of the add.
- **The host record** is opaque to the engine and read by the two hosts only. It holds what tapd's record 65538 holds on the overlay: a quote reference.
- **What a round holds.** At 1,024 bytes a record bounds a round to about 13 adds, and with no record about 22. A round holds about 570 fulfils, and about 100 fails with a 292-byte BOLT 4 failure. The outbox carries the rest in the next rounds.
- **Binding.** The attempt id is a hash of the whole intent and `layout_ack` echoes it (`asset-splice-update-transport.ts:83-92`), so both sides already agree on the onion and the record. Version 2's batch digest also binds them: its domain is `asset-update-batch/v2` beside version 1's (`src/lightning/channel/asset-splice-update-batch.ts:263`), and each add's signed change adds the SHA-256 of its onion and its host record. The device offer (`:488`) and the hosts' signatures then commit to the route and the quote, not only to the attempt.
- **In the journal,** a version 2 round stores its intent stage as `intent-v2` and every other record as version 1 does, since a build without this decodes every `intent` stage as version 1 in its claim builder and then builds no claim for the channel.
  - Every reader of the `intent` stage reads `intent-v2` as well: `assetSpliceUpdateHead`'s `inProgress` (`asset-update-history.ts:292-304`), on which `assertAssetSpliceCanStart` (`sqlite-storage.ts:1105-1109`), `startAssetSpliceUpdate`'s refusal (`asset-splice-update-transport.ts:359-361`) and the crossing rule (`:278`) rely, and the claim builder's disclosures (`asset-htlc-claims.ts:75-84`).
  - The remembered `asset-update-peer` record keeps a version 2 intent's bytes under its version 1 kind.
  - The secured record keeps no onion or host record (`IAssetUpdateSavedHtlc`, `asset-update-history.ts:13-20`), and stays so.

**Limits**

| What | Bound |
| --- | --- |
| The node's own HTLCs on the channel | at most the peer's `max_accepted_htlcs` and its value in flight (`asset-splice-update-ledger.ts:293-299`), and at most the node's `maxHtlcs` (1 to 83, 8 when unset). A dual-funded asset opening also announces `maxHtlcs` as this side's limit (`channel-manager.ts:11630-11636`); an asset era a conversion made keeps its plain opening's limits, at most 83 (`sqlite-storage.ts:3220-3229`). Over it: `ASSET_HTLC_LIMIT_REACHED` |
| The carrier, in msat | at least the peer's `htlc_minimum_msat` (ledger `:229`). For an add with units, its whole sats are at least the larger of the two dust limits (354 sat on the profile), so it has an output on both commitments (`src/lightning/channel/final-opening-commitment.ts:363`, `:393`, `:535-539`). Checked at admission and by the ledger, so no round fails at the hosts' verify, as one does today. The claims the carrier cannot pay take a wallet coin ("Sponsor coins", below) |
| The expiry | more than 24 blocks out: the ledger's 18 (ledger `:232`), and 6 so that a block during a round cannot bring an add inside it, which `fresh` refuses at every later stage (`asset-splice-update-batch.ts:332-334`). Below 500,000,000, and within 5,040 blocks of the tip, as for a plain final add (`channel-manager.ts:4027-4030`) |
| Units | 1 to 2^64 - 1 per issuance, 1 to 483 distinct issuances per add of the node (`asset-splice-update-intent.ts:113-133`) |
| The host record | 0 to 1,024 bytes |
| The onion | exactly 1,366 bytes |
| One round | 967 changes and 65,533 bytes |
| Reserves | per live funding, as today (ledger `:303-313`) |
| Outcomes the host has not taken | 1,000 per channel, as on the overlay |

## The channel

**One author per round.** Every change in a round is its author's: its own adds, its fulfils and fails of HTLCs the other side offered, and fee changes from the opener only (`asset-splice-update-transport.ts:118-134`). Unchanged.

**The outbox.** On a channel of the profile, `addHtlc`, `fulfillHtlc`, `failHtlc` and `failMalformedHtlc` do not start a round. Each writes one record, `asset-update-outbox`, to the channel's asset journal and returns. The transport drains the outbox into rounds.
- **Admitted means written.** The call answers `{ ok: true }` once that write has committed, and `{ ok: false }` only when nothing was written. An admitted change is never answered refused later: it commits, or an add ends as never offered and is delivered so (below). (Step 1's diff review, MUST-1: an add answered refused while the ledger held it.) If the write throws, a fresh read decides, since the signer's entry commits before the wallet row and the next read copies it in: the record found, or a read that throws too, answers ok.
- **Checked at admission,** against the ledger after every change still pending in the outbox: the author, the HTLC id, every limit above, the reserve, the conversion's refusal and hold (`asset-splice-update-transport.ts:350-356`), a requested exit, the pair and the switch. A refusal here leaves nothing behind. The ledger runs at block 0, since its window test comes before the reserve and another HTLC's window must not refuse an add that can wait. The add's own expiry is checked apart: more than 24 blocks past the tip, and at most 5,040. An add carries 1 to 483 allocations, since the ledger takes one with none. A resolution runs after the pending resolutions only, so no pending add refuses a settle. Units are not checked here, since the engine holds none: the hosts check them (`checkAssetUpdate`, below).
- **The id of an add** is fixed at admission: the latest committed `nextLocalId` plus the adds still pending in the outbox. The ledger takes this side's adds only in id order (ledger `:225`), so no id is ever skipped.
  - The caller passes the id it prepared for as `expectedHtlcId`. It reads that id from this view, never from a `Channel` or the plain final ledger (Step 1's lesson: an outgoing id from the wrong ledger).
  - A different id is refused ("Asset HTLC parameters cannot be admitted").
  - A peer's round never moves this side's next id, so an add keeps its id through any number of lost crossings (checked).
- **Idempotent per HTLC.** A second fulfil of one HTLC with the same preimage, or a second identical fail, answers ok and writes nothing. A fulfil after a fail, or the reverse, is refused ("Multiple resolutions for one HTLC").
- **Batching.** A round takes the outbox's fulfils, fails and malformed fails first, oldest first, then its adds in id order, while the intent stays within its bounds and the ledger accepts it.
  - It tries the longest such prefix first, since the ledger refuses a round that removes one of two HTLCs inside 18 blocks and commits one that removes both (checked).
  - An add the ledger refuses when its round is formed (its reserve after a fee change or a splice, its expiry) is closed as never offered, never left at the head of the outbox. A lone first add that the ledger refuses at block 0 (its reserve) closes too, so it never holds back the sends behind it.
  - Without the pair, a round carries resolutions only, each malformed fail as its 34-byte fail, and the pending adds close as never offered, since such a peer reads no version 2 intent.
  - A round starts when the outbox holds a change, the channel is connected with its funding verified, and no round is in progress.
- **Done** once a round that carries the change is bilaterally irrevocable: both revocations are on disk (`asset-splice-update-batch.ts:189-194`). That is derived from the acknowledged head, with no second write: an add once the head's next local id passes it, a resolution once the head's committed state no longer holds that peer HTLC. Done records stay in the journal: "pending" below means not yet done.
- **Never offered.** An admitted add can end before it is offered:
  - **When.** Its round has not reached this side's `commitment_signed` (the round's `local-commits` stage), and one of these holds:
    - an exit is requested, checked at each trigger whatever the connection;
    - its expiry comes within 24 blocks of the tip while it waits, checked at each trigger whatever the connection, unless a record of this side standing at the next height carries it;
    - the peer loses the pair;
    - the ledger refuses the add itself when its round is formed (its reserve, or its expiry within 24 blocks). A refusal only because of another HTLC's window does not count: the add waits;
    - its round is refused (`layout_refused`, or this side's own `checkAssetUpdate` or ledger before the round is recorded).

    A `layout_refused` for another HTLC's window ("A pending asset HTLC needs a timely chain exit") closes nothing: the round's changes wait for the next trigger. An add whose round this side remembered and the peer has not refused waits for that round, or for an exit.
  - **How.** The add is closed by a journal record (`asset-update-closed`) together with every later add of the outbox, in id order, and each is delivered like a peer change as `htlc:never-offered`, then acked (`asset-update-delivered`). The closes and their deliveries run at start (`deliverAssetSpliceUpdates`), after each admission, at each round's end, at each block and at each reestablish.
  - **The id again.** The next add is admitted at the lowest closed id, and only once every closed add's delivery is acked and its link deleted. Until then an add on the channel is refused (`ASSET_HTLC_NOT_ADMITTED`). The link's half is the node's: its listener deletes the part's mapping or the forward's link before it returns, and Step 1's held-link refusal covers a delete that failed.
  - **The bar.** This side never writes a stage of a round that carries a closed add, so a reorganisation that lowers the tip cannot commit it after its payment failed.
  - **Otherwise.** An add whose round did reach `commitment_signed` may be on a commitment the peer holds (`inFlightAssetUpdates`), so the chain resolves it.

**A stalled round.** A version 2 record at the next height, with no stage on this side and an add within 18 blocks of the tip, can never be staged, so it would hold the height for good. Both sides drop it, since a version 2 receiver stages nothing before the origin's offer. Its origin closes its adds and every later one, once: an id it names may then carry a new add, which closes only by its own causes. An opener origin also writes `asset-update-dropped` for 3a's replacement, and an acceptor origin's next round replaces its record on both sides. The opener as its receiver forms its next round over it, which replaces it on both sides. A round past its offer cannot be taken back: if an HTLC its next state keeps comes within 18 blocks of the tip, the channel's rounds stop until a force close, so Step 6's deadline arm requests that exit too (Step 6a).

**A round that cannot run**
- **The host checks first.** A host that declares `assetSplicePaymentsVersion: 1` supplies `checkAssetUpdate(round)`, synchronous, which judges each add's allocations against its units and each host record. Each side calls it when it forms a round and when a peer's layout arrives, before the round's record and its `intent` and `offer` stages are written (`asset-splice-update-batch.ts:500-534`). A host without its era lookups for a conversion-created era refuses here, before the offer, never inside the round.
- **A refusal is answered.** Between two peers with the pair, a side that refuses a layout for a lasting reason (its ledger, its limits, `checkAssetUpdate`, the conversion's refusal) answers `layout_refused` and writes no stage of that attempt. It also answers a version 2 layout from a peer without the pair, whose sender reads `layout_refused`; it answers only while it holds no record and no stage of that attempt at that height, and never answers a version 1 layout without the pair. The origin writes `asset-update-refused` (height, attempt), `remembered` skips a refused attempt, and the height is free on both sides. The origin's outbox closes the round's adds as never offered and sends its resolutions again at the next height. A refusal of the origin's own round by its own host or ledger does the same, with nothing sent.
- **A passing reason is not a refusal.** Funding not yet verified keeps the layout, as one awaiting funding is kept today (`asset-splice-update-transport.ts:666-681`), and takes it when the cause clears. With the pair a busy funding keeps it too: a splice being built (`asset-splice-update-batch.ts:301-304`), funding not settled or under reconciliation, or an unreleased candidate. Without the pair a busy layout is reported and dropped, as before. A kept layout that later meets a lasting refusal is answered then. With the pair, the origin sends its remembered, unacknowledged layout again on each block, and a receiver acks again a layout it remembers and has not staged.
- **After the offer,** a failure (a signature or verification fault, or the host's HTLC signature record over the wire limit, `asset-splice-update-batch.ts:117`, `:713-718`) is a fault of a peer or a host. The round is replayed at each reestablish, the deadline exits bound it, and `getAuxiliaryChannelInfo` reports `roundStuck: true`.

**Crossings**
- **The opener wins.** Two intents at one height: the opener's wins, as today (`asset-splice-update-transport.ts:275-281`). The other side's intent is replaced in its journal. Its outbox changes stay and go at the next height under the same ids.
- **The winner yields.** The side whose intent won a crossing starts no round at the next height until the other side's intent arrives, or for one second after its own round completes. Without this, a busy opener would win every crossing and hold the other side's fulfils back. The opener is usually the primary, since it opens the wallet's channel. The rule is local, so the wire does not change.
- **Nothing recorded twice.** The outbox retries, not the caller, and the HTLC is recorded once, in the round that commits it.

**The journal's cost.** One round already makes about 400 whole-journal reads and 13 appends on each side, each read about 0.05 ms per record, and adds about 29 KB to the journal (54 KB with an add). So a round's cost grows with the journal: 3.2 s a side at 146 records. A read at about 150 records is about 9 ms, four fifths of it the device's check of every slot. The cached reader (#2193, after Step 3) keeps each asset journal's verified prefix per open store: each read compares the stored rows with it byte for byte, asks the device only past its end, and decrypts only the records after it. A round at about 150 records then takes about 2 s for both sides instead of 7 to 9, and each record is decrypted once per open store while its journal is among the last 8 read. What is left, about 0.25 ms a read at 150 records, still grows with the journal. The cached reader came before Step 4's fund-relevant work.

**Messages outside the round.** A peer's `update_add_htlc` on such a channel is still dropped (`channel-manager.ts:7244-7258`). A peer that sets the pair never sends one there.

## Delivery to the payment layer

**What is delivered.** Once a round is bilaterally irrevocable, its changes are delivered in order:
- a peer's add as `htlc:forwarded` (channel, id, carrier, hash), as the plain final path does (`channel-manager.ts:2594-2603`). Its onion and host record are read from the intent stage of the round that added it (byte for byte the remembered record's), and its allocations from the acknowledged state, by a profile twin of `finalReceivedHtlc`;
- a peer's fulfil of the node's add: the preimage is recorded, then `htlc:fulfilled(channel, id, preimage, true)`;
- a peer's fail as `htlc:failed`, and a malformed fail with its code (`channel-manager.ts:2617-2638`);
- one of the node's own adds that was never offered, as a new event, `htlc:never-offered(channel, id)`;
- every removal of an asset HTLC, in either direction, to the host's outcomes.

Nothing is delivered before both revocations: "a committed add is acted on only after both revocations" (the issue's order rule). Every round this build completes is delivered, whatever its version: a peer's fulfil or fail in a version 1 round is the node's only off-chain word on that HTLC. A version 1 add has no onion: it is failed back with `temporary_channel_failure` (`10 07 00 00`), with no event, and never reaches a hook. Rounds completed before this build's first start on the channel are not delivered: that start records the height it begins at (`asset-update-delivery-start`).

**Exactly once**
- **Each delivery is acked.** It is kept until its synchronous consumer returns, and then acked by a journal record (`asset-update-delivered`: its height and index), as the plain transport acks each of its own (`src/lightning/channel/final-commitment-transport.ts:102-120`). A crash delivers again at most the one that was running.
- **The node's handlers are idempotent.** The link guard stops a second dispatch (`lightning-node.ts:23562`), a fulfil is replayed, and a fail finds no link left.
- **A resolved add is never delivered again** (Step 1's contract review, MUST 2). A peer's add is skipped when the node has a fulfil or fail of that HTLC in its outbox or in any remembered intent. The rule reads the same journal, so it holds from the moment that outbox write commits.
- **A fulfil is never read as a fail** (the same review, MUST 1). The node reads an offered HTLC as failed only from its delivered fail, or on the chain. While a peer's fulfil of it is undelivered, the node's terminal-failure test finds nothing, whatever the latest round lists. A plain final out (Step 1) reads failed only once its offer has left the ledger with no fulfil of its hash undelivered or in the ledger's history (its current plain era's), and the owed pass settles with that preimage once committed (the ends PR).
- **Two streams, each with its own acks.** One goes to the payment layer, as above. The other goes to the host's outcomes and is retried until `onHtlcResolved` returns, so a host that throws never holds a payment back. Outcomes not yet taken count toward the bound of 1,000.

**When.** At the end of each round (the transport's `afterSettlement`, `asset-splice-update-transport.ts:445`, which today only retries splice locks, `channel-manager.ts:1564`), at each start before any peer connects, and at each reestablish (the transport's `resume`, `channel-manager.ts:1446-1449`). A channel with a delivery or an outcome left unacked goes again at each block: the host's retries.

**As Step 3b built it**
- **The gate.** Deliveries run only with the switch on and a host that declares `assetSplicePaymentsVersion: 1`, the manager's predicate for a channel of the profile. Without both, no record is written and nothing is delivered, so a version 1 round with the switch off runs as before. Read without the gate, "whatever its version" would fail back every version 1 add of today's rounds.
- **The version 1 add's fail.** Its reason is the bare failure message `10 07 00 00` (`temporary_channel_failure` with an empty `channel_update`): an add with no onion gives no shared secret to wrap it under. It goes through the outbox's admission and is acked once admitted (or already resolved), or once an exit leaves it to the chain; any other refusal is reported once and tried again at the next pass.
- **The start.** The first pass writes `asset-update-delivery-start` at the head's next height, except at a round's end, where it is that round's height: every round a running process completes is this build's, and a channel that becomes ready after the start pass has no reestablish before its first round. If that pass throws before the start is written, the process keeps the round's height until a pass completes, and the next pass starts there. Only a crash between the round's last revocation and that write leaves the round undelivered.
- **The read.** A pass reads each round's intent from its `intent` or `intent-v2` stage in one history read (the batch's canonical intent, byte for byte the remembered record's), and walks every round from the start, acked or not, as do admission's count of outcomes, the fulfil check and the conversion's precondition. The cached reader removes the device check and the decryption of the records it holds, not this walk; a bound that stops re-reading the history on every call belongs to a later performance pull request (Step 4b's contract review measured the decodes at 1 to 8% of each walk).
- **The host's call before Step 4.** `onHtlcResolved` gets each outcome with the channel and the peer but no `state`, through one cast: Step 4 makes `state` optional and adds the allocations. A host without the callback is owed no outcome: the host's stream has its own start (`stream: 'outcomes'`), written only at a pass with a host that takes outcomes, so nothing is written or counted for one that never does.
- **The conversion's count.** A conversion of an asset era also waits for every round delivery and every host outcome to be acked, since a pass reads the current era only.

## The node and the hooks

**The channel view.** The node's asset sites read an internal view instead of `Channel.auxiliaryState`, which `lightning-node.ts` reads at 69 sites. The view is built from the `Channel` for the overlay and from the final storage for the profile.
- **Info.** `getAuxiliaryChannelInfo` answers for a channel of the profile only when the host declares `assetSplicePaymentsVersion: 1`, and answers undefined otherwise, as today (`lightning-node.ts:37318-37327`).
  - It gains `kind`: `'profile'`, or `'overlay'` for the overlay.
  - Its HTLCs carry `allocations` and `hostRecord`, and `nextLocalHtlcId` is the outbox's next id.
  - It gains `outbox` and `undelivered` (changes pending and deliveries not acked), `roundInProgress` (an intent stage at the head's next height, or a remembered intent there of either origin) and `roundStuck`, each present only when not zero or false.
  - `localAssetBalance` and `remoteAssetBalance` are absent for a channel of the profile: the engine keeps no unit balances there, and the host reads them from the views it signed. `channelData` is empty, and `temporaryChannelId` is the channel id.
- **Listing.** The row keeps `auxiliary: true` and `htlcUsable: false`, so no bitcoin route and no first hop picks it (`channel-manager.ts:13512`, `lightning-node.ts:20350-20359`). It gains its local alias as `shortChannelId`.
- **Ids in the forwarding map.** Step 1 enters every final opening's local alias at restore, whatever its type. The lookup resolves an asset type only on an asset path: an asset incoming leg, or the host's request and terms. A cleartext bitcoin leg never resolves one but to ask its host (`lightning-node.ts:32959-32979`; Step 5a, departure 9). A profile incoming leg also resolves a plain final alias, which is a plain type, and an overlay incoming leg resolves neither (Step 5b1). A profile incoming leg resolves a profile alias too, its own channel's refused before the host is asked (Step 5b2).
- **`maxHtlcs`.** The node's own asset HTLCs on the channel, in the ledger and the outbox, stay within `maxHtlcs`.
- **Invoices and hints**
  - The asset invoice's hint check (`lightning-node.ts:20160-20165`, `:20222-20230`) and its basic_mpp count also take a channel of the profile that takes asset HTLCs now or once its peer is back, with the HTLC limits its opening negotiated.
  - An asset invoice whose hint leads over a channel of the profile takes a `minFinalCltvExpiry` above 24, the admission bound (40 by default, `src/lightning/invoice/types.ts:109`); a smaller one is refused (`ASSET_INVOICE_INVALID`).
  - The node's own hints never name an asset channel: Step 1's rule (owner, 4 December) stands. A node with no usable ordinary channel hints its plain final channels only.
- **Sends.**
  - `sendPaymentToRoute({ assetPayment })` takes `allocations` and an optional `hostRecord` instead of `customRecords` for a channel of the profile, and exactly one of the two matching the channel's kind (`ASSET_PAYMENT_INVALID` otherwise).
  - The channel check (`lightning-node.ts:21350-21360`) takes the profile, and parts follow `sendInParts`.
  - The record and its mapping are written before the outbox add, as now.
- **The final hop.** A delivered peer add that ends at the node goes to `valueIncomingHtlc` with its allocations and host record. Sets in parts and holds follow the overlay. A plain HTLC is failed back unasked (Step 4b).
- **The final hop after a stop.** The overlay's re-drives read `Channel` HTLCs (`lightning-node.ts:4642-4736`), and a delivery here is acked when its synchronous consumer returns, before a hold is settled or a set completes. So for a channel of the profile:
  - at each start before any peer connects and on each block, each received HTLC of the latest round that a COMPLETED payment lists in `settledHtlcs`, with no fulfil of it in the outbox or a remembered intent, has its fulfil admitted. A refused admission is tried again on the next block, and the exit claims it by its decision at the claim buffer. No reestablish arm: a fulfil's admission needs no connection (Step 4b);
  - at the channel's first reestablish after a start, or at the next block once the channel takes a fulfil now, each received HTLC of the latest round with no resolution in the outbox, no link, no held entry and no decision is dispatched again, as the overlay's restart redispatch does at `channel:restore-ready`, so a set is collected again only while it can settle, and fails by `mpp_timeout` when it does not complete. The start pass's deliveries wait for that dispatch (Step 4b).
- **The expiry scans.** `scanExpiringHtlcs` and `scanForwardTimeouts` read the view as well (`lightning-node.ts:40950`, `:41446`). A fail by time on a channel of the profile is made at more than 18 blocks before the expiry (the claim buffer plus one), outside the ledger's window. A forward's profile inbound is failed by the owed pass at the first block once its outgoing leg reads failed, whatever its expiry; the scan's arm matters only when that fail was refused (Step 5b1).
- **Able to fulfil now,** for a set or a held settle on a channel of the profile: connected with the pair, funding verified, no exit, no conversion refusal or hold, and no HTLC on the channel other than the parts being settled within 18 blocks of its expiry. A splice under construction is not read: rounds wait for it. Otherwise a set is failed back before anything is written, as on the overlay, and a held settle throws with the parts held, since failing a hold back would override the host's choice (Step 4b).
- **Forwards, in all three directions**
  - The directions: bitcoin in (ordinary or plain final) and asset out (the profile); asset in (the profile) and bitcoin out; asset in and asset out between two channels of the profile, and from Step 7 between an overlay channel and one of the profile.
  - The outgoing leg's link is committed before its outbox add, by Step 1's rule (`lightning-node.ts:34290-34305`).
  - A link at an id with no outbox record and no HTLC in the ledger is dropped at restore and at each block (Step 1's contract review, MUST 3). At restore its inbound is dispatched or delivered again; at a block it fails back (Step 5a).
  - A channel of the profile has no HTLC entries, so for a leg of the profile the ask mark, the host's terms, the worth and the next hop go in the node row that keeps its leg ends, and so does an incoming asset leg's decision to fail. A profile inbound's worth is kept whatever the hooks, since a plain final out's add takes no terms and history needs it (Step 5b1). The row is written before the forward's link and the link before the outbox add, each on its own (Step 5a: no row can ride the link's commit). A stop between the mark and the answer delivers the incoming add again (it was not acked), and the host is asked again, as on the overlay.
- **Outcomes.** `onHtlcResolved` comes from the outcome stream. An incoming profile leg's end comes from the node's own admission and the manager's read of the inbound, once that read no longer lists it (Step 5b1): the node cannot read the host's stream, which starts only for a host with `onHtlcResolved`. An outgoing profile leg's end comes from the payment stream's delivery, where the node acts on it (Step 5a); at a settle it is written for the forward's own hash only, by the channel's read, and a stored preimage is no end of it (the ends PR). A profile leg's end is kept in that node row until the host returns, since a channel of the profile has no channel row. With both legs in one row, each end is written over the row as stored (Step 5b2).
- **History.** A row with a profile leg is an asset forward's row (`auxiliary: true`, values rather than carriers). Each profile leg's allocations go in the existing `auxiliary_json` column, with no schema change.

**As Step 4a built it**
- **The view.** One manager read, `assetPaymentsChannelInfo`, in the shape of `IAuxiliaryChannelInfo`, from one outbox read and one history read. Its HTLCs are the acknowledged state's, less each peer HTLC this side has resolved in its outbox or a remembered intent, then this side's pending adds in id order, as the overlay lists its pending HTLCs and leaves out the resolved ones. `roundInProgress` takes the wider reading: an intent stage or a standing record at the next height, or any record of an attempt there, refused or dropped included, so an idle channel can read it until its next round. `roundStuck` clears once the round writes another stage at its height.
- **The info's `state`** is `NORMAL` while the channel takes an asset HTLC now (the pair on the connection, and no conversion refusal or hold), else its listing row's, which reads `CHANNEL_READY` for a ready channel of the profile. `kind` is `'profile'`, and absent on the overlay; `IAuxiliaryPayment.customRecords` stays required, and a send over the profile passes an empty map. Only `state` (on the two host contexts) and the info's asset balances became optional.
- **The outgoing view.** A mapped part on a channel whose stored opening has an asset current type is never terminal until it is fulfilled: `fulfilled` with its preimage stored, else `onchain-pending` once the channel goes to the chain, else `offered`, whatever the switch, and a read that throws reads `offered`. Every other end deletes the mapping first, so a fulfil is never read as a fail, with no read of deliveries.
- **Never offered.** The node's listener for `htlc:never-offered` ends the part as never sent by the restore's write, and returns once its mapping is gone on disk; a write that does not commit throws, so the delivery is tried again and the id stays held. The host hears `'never-sent'` after the ack, and again at each block until it returns. At a restore, and at each block for a mapped part, a part on a channel of the profile is never sent when the outbox lists no offered HTLC at its id and hash and has not handed the id out; a listed one is live, and any other is live while its mapping stands. An id of the profile is held while a link, a mapping or a never-sent report owed names it.
- **The retries.** The host's stream stops a pass at eight refusals and the next pass starts behind the last outcome it tried, and a block queues one round pass per channel.

**As Step 4b built it**
- **The reads.** Two public manager reads: `assetPaymentsReceivedHtlc` (a peer HTLC of the acknowledged state with its add's onion and host record, and `resolved` when this side has a fulfil or fail of it in its outbox or a remembered intent) and `assetPaymentsReceiving` (`now`, `later` and `maxHtlcs`, from the opening, with no journal read). Both answer undefined off the profile before any read. The manager emits `channel:restore-ready` once for a channel of the profile whose deliveries the start pass ran, at its first reestablish.
- **The final hop.** A delivered peer add goes to `valueIncomingHtlc` with `allocations`, `hostRecord`, an empty `customRecords` and no `state`. One this side resolved, a version 1 add and another hash are not dispatched, and an add with no allocations is failed back `temporary_channel_failure` unasked. After a start, a channel's adds wait for its first dispatch (below), so the start pass's deliveries are acked undecided.
- **The decision before a fulfil.** A single HTLC commits the payment's COMPLETED record, naming `<channel>:<id>` and carrying the preimage, as safety critical before its fulfil is admitted to the outbox; a record that does not commit throws, with nothing changed, and the delivery is tried again. A refused or throwing admission after it is logged (`asset_fulfill_not_admitted`) and left to the re-drive. `payment:received` and `invoice:settled` fire at the decision. A single HTLC takes no "able to fulfil now" check: its fulfil waits in the outbox across a disconnect.
- **Sets and holds.** "Able to fulfil now" is read from the channel's receive read and its info: `now`, each part listed unresolved and owed no fail, more than the claim buffer from its expiry, and no other HTLC in the window (`window`). A set's record ('commit a set of asset parts') is its profile parts' decision, and a profile part's fulfil that throws after it is refused, logged and admitted by the re-drive. A held settle checks first and throws with the parts held, then writes the COMPLETED record with the preimage, in memory at once; a profile part whose fulfil is refused counts as resolved, a hash already COMPLETED goes straight to the fulfils and is never cancelled, and a units read that throws leaves the set unmarked, so the settle or cancel is asked again. Mixed sets are one set under the overlay's rule.
- **The re-drives.** At start and at each block, the fulfil of each received HTLC a COMPLETED record lists is admitted, none past its expiry, and a held hash with such a record is settled again. A channel restored at start is dispatched once it takes a fulfil now, at its first `channel:restore-ready` or at a later block; a throw keeps it waiting and is reported. No reestablish arm.
- **MUST 2 within a pass.** The transport notes each peer HTLC its admissions resolve during a round pass, and that pass acks a later delivery of its add with no event.
- **The scans.** An HTLC with no decision, no hold, no link and no fail owed is failed `expiry_too_soon` at the claim buffer plus one; the secret goes only once the fail is admitted. A fail owed (a set's, a timeout's or a late part's whose admission was refused) is tried again at each block, with its secret, while the channel lists the HTLC unresolved. The hold sweeper reads a profile part from its channel, cancels it one block earlier, and neither the cancel nor the give-up meets a COMPLETED hash.
- **Invoices.** The hint check and basic_mpp count a channel of the profile taking HTLCs now or later, with the fewer of the HTLCs either side accepts, and such a hint needs a `minFinalCltvExpiry` above 24.
- **Not here:** the walks' bound, which moves to a later performance pull request with 3a's NOTE-2 and #2193's NOTE-3; a chain exit for a decided receive, sponsor coins and the drained stop (Step 6).

**As Step 5a built it**
- **The rows.** A forward with a leg that has no `Channel` entry (an outgoing leg of the profile, or a plain final inbound's marks) keeps a node row in the `metadata` table, under `asset_forward:row:<inChannel>:<inHtlcId>`, found by key scan, loaded on first use with the switch on: the ask mark, `taken`, the outgoing leg (`out`, with `ended` once it ends, whatever the hooks) and the ends owed to the host. A new recovery mutation type or column would break going back, so the row is written before the link and the link before the outbox add, two durable writes; a row with no link is ended at the restore and each block from the manager's read. A row retires once it has no ends, no link names its incoming HTLC, its outgoing leg is absent or ended, and, when it holds an ask mark or the host took the forward, its inbound is no longer held (the mark tells a delivery after a stop that the host was asked, and a refusal can tell the outgoing end before the inbound's fail is staged, when the inbound's own end is still owed). A row write that throws in a delivery handler or a pass is logged (`asset_forward_row_failed`) and left to the next pass; a consumer of the payment stream never waits for a row.
- **The lookup.** A bitcoin leg resolves the profile's alias, after Step 1's plain final lookup, only to ask its host: `forwardHtlcOnto` refuses a profile out, so nothing goes out over the profile without the host's terms. An asset incoming leg resolves no profile alias (a profile incoming leg does from Step 5b2).
- **The terms.** `outgoingChannel` may name a channel of the profile. `outgoingHtlc` is read by the outgoing channel's kind: allocations of 1 to 483 issuances, an optional record of at most 1,024 bytes, a carrier above zero and an empty or absent map for the profile; custom records only for the overlay. The fee is the node's default.
- **The pre-checks** (before the ask for a named channel, after the terms for a quote): the channel takes an HTLC now, the node's own offered HTLCs under `maxHtlcs`, the outcomes and leg ends not taken, and an outgoing expiry more than 24 and at most 5,040 blocks past the tip. The carrier, the peer's limits and the reserve are the admission's, which writes nothing when it refuses.
- **The outgoing end.** One manager read, `assetPaymentsOfferedEnd`, from the outbox and the history: offered, a fulfil not delivered, fulfilled (with its preimage, read from the round that removed the add), failed, closed as never offered, or no add of that id and hash. The terminal-failure arm fails the leg only on failed or closed, and the owed pass commits a fulfilled leg's preimage before it settles upstream, so a fulfil whose preimage missed the disk is never read as a fail. The leg's end is recorded from the payment stream's delivery, by the never-offered listener, and by the owed pass and the scans.
- **The ends and counts.** Each end is told until a call returns, eight refusals a pass (`forward_leg_end_refused`), never inside the restore; a new placement drops an untold never-offered end of an earlier try. `undeliveredForwardLegEnds` adds the rows' ends on the channel, and `forwardsInFlight` counts its links. Forwarding history carries the outgoing leg's `outAllocations` (`auxiliary_json` and the frame, units as decimal strings).
- **Refused** (Step 7's mixes): a forward between an overlay channel and one of the profile, and one from a plain final channel to the overlay.

**As Step 5b1 built it**
- **The guard and the incoming leg.** A peer add of the profile that carries allocations and is not for this node takes the forward path while asset forwards are on and the host supplies `prepareForward`; else it is refused unasked, as before. The host is asked with `incoming.kind: 'profile'`, the allocations, the record and an empty map.
- **The lookup and the mixes.** A profile incoming leg resolves a plain final channel's alias after the overlay's ids, and no profile alias (until Step 5b2), which takes the quote path. An onion naming an overlay channel is refused before the ask (P3). After a quote's terms, the incoming channel itself, an overlay channel (P3) and another channel of the profile (P10, until 5b2 removed it) are refused, the host told. A plain final out must take an HTLC now before the ask; its add's admission checks the rest after the terms, and the add carries no forward terms.
- **The row's `in`.** The ask mark and the incoming leg (carrier, allocations, record) are one write before the host is asked. The worth (`valueMsat`) is written whatever the hooks, and the decision to fail before a fail is admitted, best effort. `resolution` is what the node admitted, `outEnded` how a plain final out ended (one end a leg for one try; a new answer clears it), and `ended` is written with the incoming end. A row the host took waits for `ended`, and the retire rule reads a profile inbound itself, so a store fault keeps the row.
- **The settle.** The `payment_preimage` commits with the link kept, then `fulfillHtlc` is admitted, once, then the link's delete with the history row. A refused or throwing admission is logged (`asset_fulfill_not_admitted`) and left to the owed pass; a history fault writes no row and never holds the fulfil back.
- **The fail.** Only while the outgoing leg reads failed, judged again before the fail, never after a fulfil of the node's own, and after the decision; a stored preimage of the hash settles instead. A refused fail keeps the link.
- **The owed pass and the scans.** The owed pass reads a profile inbound at each block and at its first `channel:restore-ready`, and drops its link only on a read that answers none. At a block, a plain final link that names nothing offered is dropped and its profile inbound failed back, its out ended never offered; at restore the inbound is dispatched again. `scanForwardTimeouts` fails a profile inbound whose outgoing leg failed, but whose fail was refused, at the claim buffer plus one with `expiry_too_soon`; an unresolved outgoing leg is Step 6's. A forward with a profile inbound takes the fail back at 6 blocks.
- **The incoming end.** The close pass, at restore and each block, tells it once the manager no longer lists the inbound: as the node resolved it, or, when that write threw before a stop, by a stored preimage of its hash. No manager event and no outcome stream are added.
- **History and the gate.** A forward with a profile inbound is an asset forward's row, with the worth, `inAllocations`, `inAuxiliaryAmount` and `inWireAmountMsat`; with its forward row gone (a guardian restore) or the rows unread, none is written, never an ordinary row at the carrier. The gate sees the incoming leg as an asset leg.

**As Step 5b2 built it**
- **The lookup.** A profile incoming leg resolves a profile alias too, after the plain final lookup. The incoming channel's own alias is refused before the host is asked ("the onion names the asset channel the HTLC came in on"), with nothing written.
- **The named and quote paths.** A channel of the profile the onion names is asked as a named forward (`outgoing.kind: 'profile'`) after 5a's pre-checks; a quote naming one takes 5a's pre-checks after the terms. P10 is gone. An overlay channel is still refused (P3), before the ask when named and after the terms for a quote.
- **Placement.** Through the gate, which sees the profile inbound as an asset leg with its units, then 5a's profile add: one row holds the incoming leg (`in`) and the outgoing one (`out`).
- **The ends.** Each leg's end is written over the row as stored, so the close pass's copy never writes back an out that ended in the same pass.
- **The block drop.** A profile out whose link the block's drop deleted, with no add of that id and hash and no preimage held, reads failed for its profile inbound, which fails back at that block.
- **History.** One row with both allocations, both carriers and both unit counts, with no history code: the forward's one row gives both legs.

**As the ends PR built it (before Step 6)**
- **The plain final arm and the owed pass.** Step 1's plain final out reads failed only once its offer has left the ledger with no fulfil of the forward's hash undelivered or in the ledger's history, the read the plain claims take (`ChannelManager.finalLedgerPreimage`); a history read that throws reads not failed. Once the offer is gone and no fulfil is undelivered, the owed pass reads the preimage there, commits it (`payment_preimage`, safety critical), then settles upstream, so a fulfil whose preimage missed the disk is never failed back while its fulfil is in the channel's current plain era. This runs whatever the switch.
- **The settle's end.** At a settle, an outgoing leg's end is written only for the forward's own hash, by its channel's read: a profile out ends fulfilled, failed or never offered as the manager reads it, and one still offered is left to the close pass; a profile inbound's plain final out ends failed when it reads failed, else fulfilled. Another hash's preimage, or a stored one of the hash, ends nothing, and a read that throws ends nothing (P9).
- **The close pass** ends a profile out by the manager's read alone: a stored preimage of the hash is no end of the leg.
- **History.** A forward whose outgoing leg did not end fulfilled writes no row: a profile out or a plain final out ended failed or never offered. An end not written is read again (a read that throws counts as not fulfilled), so a fulfilled out whose end write threw still writes its one row.

**The hook fields** (`src/lightning/channel/auxiliary-funding.ts:44`, `:104`, `:163`, `:175`, `:386`; `src/lightning/channel/auxiliary-forward.ts:23`, `:39`, `:99`, `:106`)

| Type | Gains | Becomes optional |
| --- | --- | --- |
| `IAuxiliaryDualFunding` | `assetSplicePaymentsVersion`, `checkAssetUpdate(round)` | |
| `IAuxiliaryIncomingHtlc` | `allocations`, `hostRecord` | `state` (absent for the profile); `customRecords` is empty there |
| `IAuxiliaryPayment` | `allocations`, `hostRecord` | `customRecords` |
| `IAuxiliaryForwardIncoming` | `kind`, `allocations`, `hostRecord` | `customRecords` stays required and is empty for a leg of the profile |
| `IAuxiliaryForwardChannel` | `kind` | |
| `IAuxiliaryForwardTerms.outgoingHtlc` | `allocations`, `hostRecord` | none: `customRecords` stays required and is empty for a leg of the profile (Step 5a) |
| `IAuxiliaryForwardLegResolution`, `IAuxiliaryHtlcResolution` | `allocations` | |
| the `onHtlcResolved` context | | `state` |
| `IAuxiliaryChannelInfo`, `IAuxiliaryChannelHtlc` | `kind`, `outbox`, `undelivered`, `roundInProgress`, `roundStuck`; `allocations`, `hostRecord` | `localAssetBalance`, `remoteAssetBalance` |

`auxiliaryAmount` stays the sum of an HTLC's units across its issuances, as on the overlay. `allocations` is present only for an HTLC of the profile, and `hostRecord` only when its add carried one. With `kind` on both channels of a request, a host answers `allocations` or `customRecords` without a second read. The forward rows (`IAuxiliaryForwardIncoming`, `IAuxiliaryForwardChannel`, `IAuxiliaryForwardTerms.outgoingHtlc` and `IAuxiliaryForwardLegResolution`) land in Step 5, which fills them; Step 4a made the others, as its paragraph above says.

**The overlay's rules that carry over unchanged:**
- the host is asked once for each incoming HTLC, and its answer is kept;
- the engine's checks whatever the host answers: both channels, the deltas, the limits, the reserve, the carrier, the fee, and the ends not taken;
- the delta of 40 (`ASSET_FORWARD_MIN_CLTV_DELTA`, `lightning-node.ts:802`) and the fail back at 6 blocks (`ASSET_FORWARD_FAIL_BACK_DEPTH`, `:813`);
- the payment and forward gates, and the spending limits;
- sets in both directions, the proof marks, a plain HTLC valued by the host, and the forwarding history.

**What changes**
- **Units** come from the allocations, not from the provider's custom records (`validateHtlc`, `getHtlcAmount`). The hosts check them in `checkAssetUpdate`, before the round is written, and again in the round, before either side revokes.
- **The fee coin pool** of the fixed mode (feature 451) becomes sponsor coins (below).
- **The decision to settle** is the channel's outbox record together with the node's own durable decision, in place of the channel row's `htlcDecisions`.
- **The outgoing channel's policy** is the node's forwarding default, since `setChannelPolicy` refuses a final id (owner, 4 December). The delta is never under 40, and a quote's hint carries that fee and delta.
- **Quiescence.** The round's one-author rule and the outbox replace `stfu`.

## The chain

**Deadline exits.** `checkFinalHtlcDeadlines` gains an asset arm. It runs at every block, from the acknowledged state's HTLCs and every state above it (Step 6a), whether or not the peer is connected, and requests the exit of the latest secured local commitment:
- **A received HTLC** that has a decision to settle (below), or is the incoming leg of a forward whose outgoing leg is unresolved: at a height of at least its expiry less the claim buffer. The buffer is `max(18, htlcSafetyMargin)` (`src/lightning/node/config.ts:66`, `lightning-node.ts:39929-39935`).
- **An offered HTLC:** at a height of at least its expiry plus 6 (`OFFERED_HTLC_FORCE_CLOSE_GRACE_BLOCKS`, `lightning-node.ts:43206`).
- **A received HTLC with no decision** has no exit: the peer takes it back at its timeout.

**The ledger's 18-block rule** (`asset-splice-update-ledger.ts:232`, `:301-302`; checked again at each stage, `asset-splice-update-batch.ts:331-334`). A round is refused when an add expires within 18 blocks, or when any HTLC left after the round does. A round that resolves every HTLC inside 18 blocks commits (checked). It follows that:
- inside the window an HTLC can still be failed off the chain, or fulfilled by a peer that has not gone to the chain;
- an offered HTLC that the peer leaves unresolved freezes the channel's rounds from 18 blocks before its expiry until its exit at expiry plus 6;
- a fulfil the node decided must commit before the claim buffer: the exit fires there, and no round completes once an exit is requested (`asset-splice-update-batch.ts:331`);
- HTLCs of both authors inside the window cannot be cleared by one round, and their exits take them to the chain.

The rule stays as it is in version 2: no new commitment is in flight while an HTLC needs its exit.

**The decision before a fulfil.** For a received HTLC of the profile, in this order:
1. The node commits its decision as safety critical. For a receive, that is the COMPLETED record naming `<channel>:<id>` in `settledHtlcs`, as the plain receive does (`lightning-node.ts:30581-30599`). For a forward, it is the `payment_preimage`, with the link kept (Step 1's settle).
2. `fulfillHtlc` writes the outbox record.
3. The round's intent is remembered before its layout leaves (`asset-splice-update-transport.ts:274-286`).
4. The preimage leaves in the layout.

A stop between two steps leaves the next one to the owed pass, the final hop's re-drive or the outbox, and the exit covers the deadline.

**The claim reads the decision.** Today the claim of a received asset HTLC takes any preimage of its hash, and an invoice stores its preimage when it is made. So an asset HTLC the node failed, or never valued, would be claimed with the invoice's preimage. From Step 6, the claim of a received HTLC of the profile takes a preimage only from one of these:
- a fulfil of that HTLC by this node, in its outbox or in a remembered intent;
- the node's `decidedPreimage(channel, id, hash)`, which answers for a COMPLETED receive naming the HTLC, or for a forward link naming it as the incoming leg with its stored preimage. This is Step 1's `owedPreimage`, extended to the asset builder.

The deadline exit uses the same test. As on the overlay, a claim of a received asset HTLC is made by the node's decision to settle it and by nothing else.

**Timeouts and the fail back.** The chain watcher reports a timed-out asset HTLC of the profile at `ASSET_FORWARD_FAIL_BACK_DEPTH`, not at `IRREVOCABLE_DEPTH` (100), where it reports every final timeout today (`chain-watcher.ts:2624-2634`, recorded by `finalHtlcTimedOut`, `sqlite-storage.ts:7408-7423`). Step 6 adds:
- the asset builder marks the claim of an offered asset HTLC (`failBackDepth: 6`);
- a spend of that output 6 deep at a height seen since the start, with no preimage in its witness, calls a new hook, `finalAssetTimeout(id, hash, htlcId)`, which writes the existing `htlc-timeout` key that today's arm writes at 100 (Step 6a);
- at the 6th block of a confirmed commitment of the channel, each offered HTLC of the acknowledged state and of the state above it (secured or in flight) with no output on it calls the same hook, unless a fulfil disclosed it (Step 6a);
- the final arm of `isOutgoingLegTerminallyFailed` reads that record for a profile leg, and `forwardHasAssetLeg` reads the view, so a profile leg in either position takes the depth of 6.

With an outgoing expiry E and the delta of 40: the exit goes at E + 6, the timeout spend can confirm at about E + 7 and is 6 deep at about E + 13, and the incoming leg's own exit comes at E + 22 or later, so the inbound is failed back in its channel, not closed.

**As Step 6a built it**
- **The deadline arm** (`checkFinalHtlcDeadlines`, before the plain gate, the switch and the host's version read first): one outbox read a channel and block, the history only with a round in progress. A channel goes to the chain at the first of: a received HTLC of the acknowledged state at its expiry less the claim buffer, fulfilled by this side or decided by the node (one this side failed never); an offered HTLC of that state, or of any state above it, at its expiry plus 6; a round past this side's offer whose next state keeps an HTLC within 18 blocks of the tip, which `fresh` refuses at every later stage (an add in flight therefore exits at its expiry less 18). The exit is `forceClose`'s final branch, once a channel, whatever the connection. An opener's own version 2 record with no stage is dropped once its next state keeps any HTLC within 18, not only an add, and the pump reads it at each block until it stages.
- **Resolutions after an exit.** A fulfil, fail or malformed fail of a peer HTLC is admitted and written after an exit, never sent; adds are refused. A decision taken on a closing channel, a forward's settle on a closing inbound among them, is then in the journal the claim reads. A close of the channel observed with no exit of this side ends every round as an exit does, so this side's adds that no commitment holds close never offered (diff review MUST-1).
- **The claim by decision.** With the switch on and the host's version, `IProfileClaims` gives the asset builder the node's `decidedProfilePreimage` (a COMPLETED receive naming the HTLC, else Step 1's owed preimage): a received HTLC is claimed with this side's fulfil (outbox or remembered intent) or that decision, never the store's preimage. Either read that throws reads as none. Without them the builder runs as before.
- **The offered ends.** The builder marks each offered asset HTLC's claim `failBackDepth: 6`, and a revoked commitment's too, with its id. The watcher's spend arm calls `finalAssetClaimed` for a spend that shows the preimage, before `finalPreimage`, so the out's end is written before the settle reads it, and `finalAssetTimeout` for a spend with none 6 deep at a current tip; the 100-deep arm skips a marked claim. The builder reports each offered HTLC of the acknowledged state and of the state above it with no output on the commitment, with a preimage a fulfil disclosed in an intent stage: claimed at once, else timed out 6 deep. The record is the existing `htlc-timeout` key, written once (`asset_htlc_timed_out_on_chain`), and the fail back runs at every report; `asset_htlc_claimed_on_chain` is logged once a process.
- **The reads.** `assetPaymentsOfferedEnd` answers `timed-out` for an add still offered with the key. The terminal arm, the sent part's view (`onchain-resolved`) and its on-chain end, and the forward rows' outgoing ends (`failed`, `onChain: true`) read it.
- **The incoming end.** `assetPaymentsReceivedHtlc` answers `onChain` on a closing channel, and the close pass told a profile inbound's end there by this node's resolution, once known; since Step 6b the end is the claim's own, 6 deep. Its row retires once that end is recorded, or for a row the host did not take, once the resolution is known.
- **The start re-drive.** Until the first block's work, a decided fulfil within the claim buffer of the stored height is left to the first block, judged at the chain's tip.
- **Limits:** a closing channel's resolutions keep `outbox` above zero and its pump reading the outbox each block (6d, or the later performance pull request); a peer commitment in the mempool holds this node's exit back until it confirms or leaves (6c's anchor child); version 1 HTLCs committed before the switch turns on lose the stored-preimage claim (6d's turn-on notes); a held HTLC on a closing channel cannot be settled (Step 7); a reorganisation deeper than 6 blocks.

**Sponsor coins.** Every spend with a deadline of an asset HTLC of the profile whose own output cannot pay for it takes a confirmed wallet coin, as the overlay's fixed mode pays such spends with its fee coins ([EXTENSIONS.md](EXTENSIONS.md), `fixedOutputFees`). Owner, 4 December.
- **The second-level spends from this node's own commitment** are zero-fee children that a wallet coin always pays for (`sponsorFinalClaim`, `final-output-claims.ts:765-788`, wired at `lightning-node.ts:3329-3341`). No final commitment has an anchor child yet: it is added in 6c.
- **The claims that today take their fee from the HTLC output,** and build nothing when what is left is dust (`final-output-claims.ts:91-97`, `:130-137`; `asset-htlc-claims.ts:213-229`): the success and timeout claims from the peer's commitment, the delayed claim of this side's second-level output, and the revocation sweeps of a revoked commitment's HTLC outputs and of the peer's second-level outputs (`final-output-claims.ts:742-750`).
  - When the carrier cannot pay the claim's fee at the node's sweep rate (`getSweepFeeRatePerVbyte`, 10 sat/vB without one, `chain-watcher.ts:2435`), the claim keeps the carrier whole in its output and takes a wallet coin as an extra input, which pays the fee and takes its change. At a 354 sat carrier that is every such claim, at any rate (checked); the test pair's larger dust limit is 1,000 sat, at which no claim from the peer's commitment is built at 10 sat/vB either (Step 6a's probe).
  - Step 6 widens the host payout's one-input, one-output template (`src/lightning/chain/asset-htlc-bitcoin.ts:45-56`) to that shape, and its value check, which today requires the fee to come from the carrier (`:75-80`). It selects the coin before this node signs. The wallet host's `recoverHtlc` takes the extra input.
  - **The coin is the claim's.** The coin selected for such a claim is retained with it and pledged from its selection until the claim is in a block or its output is spent otherwise (`pledgeTransactionInputs`, as the zero-fee path does at `final-output-claims.ts:774-777`). A restart then reuses the same coin and the host's retained payout (`asset-htlc-claims.ts:273-279`). The wallet signs its input after the host returns the payout and it is retained.
- **Ready** means that the wallet lists enough confirmed P2WPKH coins that no other spend holds, two for each spend with a deadline that the node may have to sponsor on its channels of the profile: one pays the spend, its extra input and change included, and one pays its first raise (Step 6b2). Each is worth at least one coin size, `ceil(370 * rate) + 330` sat at the rate the claims are signed at (10 sat/vB without an estimate), 370 vB being the larger of the largest such spend with a coin and its change (284 vB, the second-level success) and the size at which two coins pay that spend and its first raise. Those spends are (owner's decision in Step 6c1, Q2 (b)):
  - the claim of each received HTLC this node decided or fulfils, and of each leg of a forward, from either commitment: 2 each;
  - each penalty of a revoked commitment's HTLC output, and of the peer's second-level output that spends it, counted twice for that race, as the overlay counts them: 4, and 2 for the penalty of a second-level output;
  - one anchor child for each channel of the profile with a spend with a deadline (Step 6c3).

  The delayed claim of this side's own second-level output is not counted: on the latest commitment nobody else can spend that output, so it waits for a coin with no loss. Until a channel's commitment is on the chain the count reads both commitments' HTLCs and the pending adds of its ledger; from the watcher's first pass of that commitment it is each claim's own count, one less once its coin is kept, 0 for a claim its carrier pays and for the node's own payment's timeout. A new read, `getFinalSponsorStatus()`, says what is `needed`, what is ready, the shortfall, the coin size and the rate.
- **The coins are kept.** They are ordinary wallet coins until kept. From Step 6c1 the funding provider keeps `needed` of them, the smallest of the size first, frozen in the wallet under its pledge tag, and keeps every coin a claim of the profile holds frozen until the HTLC output it serves is spent 6 deep, whether or not the wallet lists it. A freeze reaches every path: the wallet's own sends and send max leave them with the wallet's own text, and the provider's opens and splices with `SPONSOR_COINS_RESERVED`. Only a fee bump may take a kept coin, after the free ones. That is a visible change.
- **Raises.** A sponsored claim is kept as first signed (`final-output-claims.ts:774-778`); from Step 6c2 the zero-fee second-level spends from this node's own commitment, which a wallet coin pays, are raised as the claims below are, while they wait in the mempool. A claim the wallet's coins pay is signed once, at the node's deadline rate (owner, 9 December): a fee spike after its broadcast can leave it behind the peer's other path. While it waits in the mempool it is raised by a wallet child of its change (CPFP), with no host call, as Step 6b2 built it (below).

- **The option.** `requireFeeCoinsToSettle` (`auxiliary-funding.ts:260`) also governs the profile (owner's decision).
  - On, which is the rule for a forwarding primary: an asset HTLC that ends at the node is taken only while sponsor coins are ready, that is while `needed`, with 2 for each such undecided part, is at most `ready`. A payment of one HTLC, or a keysend, fails back with `temporary_node_failure` when it arrives (`asset_settle_declined`, "the sponsor coins ready would not pay to claim it on the chain"); `settleHeldHtlc` throws `FEE_COINS_SHORT` (`wait`, "settleHeldHtlc: the sponsor coins ready would not pay to claim the asset HTLCs on the chain; the parts stay held") and keeps the parts held; a set fails back with `temporary_node_failure` (`fee-coins`). A decided HTLC is never refused.
  - Off, the default and a wallet's rule: the HTLC is taken, the read shows the shortfall, and the app warns.
- **A forward** with a leg on a channel of the profile is taken only while sponsor coins are ready, on every node, whatever the option: `needed`, with 2 for each such leg, at most `ready`. The incoming leg is checked before the host is asked and again when the forward is placed (a forward the async receive hold parked is judged at its release); the outgoing leg, with the incoming one, before the host is asked for a named channel, or for a quote once its channel is known. Otherwise it is refused with `temporary_channel_failure`, as the overlay refuses a forward with a leg of the fixed mode when its fee coins are short (`asset_forward_declined`, "the sponsor coins ready are <ready> and the forward would leave the node needing <needed>", or "the sponsor coins could not be read: " and the reason). A node with no fee wallet, or a provider that does not say its sponsor coins, refuses every such forward.
- **The node's own sends** are never refused for it: the peer can take an offered HTLC only with its preimage.
- **The limit.** A wallet with no coin and the option off can lose an in-flight HTLC on the chain, as on the overlay: a claim with no coin waits, and the status says so.

**As Step 6b built it**
- **The five claims.** With the switch on and the host's version, the asset builder passes `whole`: the success and timeout claims from the peer's commitment (`htlc_success`, `htlc_timeout`), the delayed claim of this side's second-level output (`second_level_delayed`), and the penalties of a revoked commitment's HTLC output and of the peer's second-level output (`htlc_revocation`, `second_level_revocation`) keep the carrier whole when it cannot pay, as an unsigned template. Such a claim, or one whose outpoint has a kept selection, takes the coin path; a carrier that pays keeps the one-input claim. The zero-fee second-level children keep `sponsorFinalClaim`.
- **The coin path,** in `recover`, in order: a retained payout is pledged again and returned; one call at a time for the outpoint; the kept selection, or a new one (`selectFeeBumpInputs`, confirmed coins only, every coin it gives taken), written with each coin's previous transaction before the host is called; the pledge, at every call; the coins' signers, restored from the records after a restart; the host, given the transaction with `feeInputs`, its `signSweep` signing the HTLC input over every prevout; the value check (the carrier whole in output 0, the coins pay the fee and the change is output 1, P2WPKH), or the one-input check for a host that kept such a payout; the wallet signs its inputs, then the whole is retained.
- **The records** are two `output-claim` key forms in the final journal: the selection under the hash of `asset-htlc-fee-input/<txid>:<index>`, and each coin's previous transaction under its own txid. The selection is the claim's template whatever the rate, so a rate that falls never moves a claim off its coin. At start, before the watcher's first pass, every kept selection is pledged again, so a long stop never frees its coin for another claim.
- **The wait.** A claim with no coin throws `Asset HTLC claim waits for a wallet coin: ` with its reason (the node has no fee wallet, the coin leaves dust change, the coin is no longer the wallet's, or the wallet's own refusal) and the channel and outpoint, reported once a block; nothing is kept before a coin is chosen, and a coin funded later is taken at the next block.
- **The rate** is the watcher's (1.5 times the live estimate, at least 10 sat/vB), when the coin is selected; the claim is signed once at it and rebroadcast as it is.
- **A received HTLC's end** is exact: the builder marks its claim on a commitment that is not revoked `received`, and watches one with no decision through a claim with no transaction. A spend of its output ends it 6 deep at a current tip, fulfilled with the preimage and failed without, once a process. One of the acknowledged state with no output ends fulfilled by this side's own fulfil of it, else failed, one of the state above failed, and every one on a revoked commitment failed, 6 deep. A forward's inbound row ends then, told, and no longer by this node's resolution.
- **The host's outcomes.** Each chain end is an `asset-update-chain-end` record of the asset journal, once per HTLC of the acknowledged state or the state above it, with its allocations there; a failed received HTLC this node decided, or fulfilled, carries `preimageRevealed`. The round pass tells the untold ones after the round outcomes, under the same eight refusals, and acks each with `asset-update-chain-told`; a host without `onHtlcResolved` has each acked at once. `undeliveredOutcomes` counts them.
- **A forward's undelivered fulfil.** The node's decision on a received HTLC also reads a forward link naming it as the inbound, its out fulfilled in an irrevocable round, delivered or not.
- **Limits:** a wallet of P2WPKH coins only; a kept selection's coin is pledged again for 60 minutes at every start after its claim ended another way, until 6c releases it once the output is spent 6 deep; a claim that ended through the one-input path is not pledged again; a selected coin whose claim is not called for 60 minutes (no block, or its claim that long in the mempool) can be taken by any selection then, and a coin taken from the wallet after its selection leaves its claim waiting (6c's reservation keeps both); with the fee wallet as built, a coin spent elsewhere after its selection shows as a refused broadcast each block, not T5; a host call that never returns holds its claim until a restart; a COMPLETED receive whose claim lost stays COMPLETED, its host hearing `failed` with `preimageRevealed`; a peer commitment in the mempool holds this node's exit back, and this node's exit has no anchor child (6c); an earlier build builds, rebroadcasts and imports no claim whose carrier cannot pay at its rate, of any kind, sees no timeout end of such an offered HTLC and tells no untold chain end, and going back with a claim waiting frees its coin; a reorganisation deeper than 6 blocks.

**As Step 6b2 built it**
- **The arm.** The watcher reads a claim in the mempool only in the history loop of its output, so there, for a spend at height 0, it calls the claim's `raise` and broadcasts what it returns; a fault is reported as the claims pass reports one, and the loop goes on. Only the five kinds of the coin path have one, and only the outpoint's retained payout of two inputs or more is raised: a claim its carrier paid has no change.
- **The cadence.** Every 6 blocks, or every 2 within 18 blocks of the claim's deadline, counted from the top child's locktime, else from the height this process sent the claim, else, after a restart, from its due height. The deadline is the HTLC's expiry for a success claim, the peer's delayed path (the second-level transaction's height plus `toSelfDelay`) for a penalty of the peer's second-level output, and the due height for a forward's outgoing timeout, whose inbound can expire behind it. The node's own payment's timeout (the peer's preimage spend pays it), a penalty of an HTLC output (a lost race leaves the second-level penalty) and the delayed claim have none.
- **The rate and the cap.** Each child brings the package of the claim and the child to 1.5 times its current rate or the node's deadline rate, whichever is larger, capped at 10 times the claim's first rate or the deadline rate, whichever is larger. The current rate is the claim's with the last recorded child, so a refused child makes the next raise higher, never lower.
- **The child.** Version 2, its locktime the tip, every input at sequence `0xfffffffd`, one output to the claim's change script. Its first input is the claim's change (output 1). It replaces the child before it under BIP 125: it pays at least the largest recorded child's fee plus its own vsize, at a higher rate than each, measured with a 72-byte signature and a 33-byte key on each input. More coins come from `selectFeeBumpInputs`, confirmed only, when its output would be dust.
- **The kept coins.** At every pass the change and every recorded child's output 0 are pledged while the wallet lists them, so no other spend takes them, whichever child stands. Of the top child's other inputs a replacement keeps only those the wallet no longer lists and a recorded child still spends, restored through `restoreFeeBumpInputs` with `spentBy`; a coin the wallet lists again may be another spend's now, so it is never taken back. For the same reason a top child of more than one input is not sent again; a top of the change alone is sent again at each pass while the claim waits.
- **The records.** Each child, signed, is an `output-claim` record under the hash of `asset-htlc-fee-child/<claim txid>/<n>`, written before it is broadcast (the first record of a key holds), after each new coin's previous transaction under its own txid. The start renewal of kept selections skips them.
- **The end.** The raises end when the claim or another spend of its output is in a block. Nothing is released: a release cannot tell this raise's pledge from another spend's, so the change and the top's output keep their renewed pledge until it expires, 60 minutes after the last pass, and a refused child's fresh coins their selection's, 10 minutes, as 6b's claim coin, until 6c's reservation releases them once the output is spent 6 deep.
- **A restart.** The records survive and the claim comes back through `recover`; the next pass sends a top of the change alone again and counts from its locktime, and the change, on which the new process holds no pledge, is restored by name.
- **The wallet.** `restoreFeeBumpInputs(inputs, { spentBy })` restores only a coin the wallet does not list that a named transaction spends, as the wallet's server returns it, every output of which pays a P2WPKH the wallet derives and one output of which the wallet lists (a server may still serve a transaction that left the mempool); never an owned pledge, and it pledges nothing. It trusts the server as the wallet's listing does.
- **The texts.** `Asset HTLC claim raise waits: ` with the reason (the node has no fee wallet; the claim and its child pay their cap; the claim's change is not in the wallet yet; the claim's coins are not on record; the wallet coin leaves change below the dust limit; or the wallet's own refusal) and the channel and outpoint, as a `node:error`. The cap's line is reported, not thrown, so the top child is still sent.
- **Limits:** a claim the mempools dropped below their minimum rate takes no child through an Electrum backend, which has no package relay: it is sent again alone; the first child waits until the wallet lists the claim's change, its scan after the claim went out, reported at each due pass until then; after a restart a claim with no child is raised at its first due pass; a spike in the live estimate to N sat/vB can cost about 1.5 N times 369 sat for one claim, whatever the HTLC carries; every child pays the claim's change script, one address for up to about 12 transactions, the wallet's own change; a child of two inputs or more that the backend refused, or that left the mempool, is not sent again, and the next due pass replaces it, keeping its coins only where a recorded child still spends them, while at the cap such a top is neither sent again nor replaced; between a child leaving the mempool and the next pass its coins and the change are any spend's, and between the wallet first listing the change or a child's output and the next pass a selection that takes unconfirmed coins, or the wallet's own send, may spend it, so the next replacement must outbid that spend as well, refused until it does or evicting it (6c's reservation keeps them all); after the end the coins stay frozen until their pledges expire; the zero-fee second-level spends from this node's own commitment are signed once and never raised (6c raises them); an earlier build never raises and never releases a child's coins; a child of two inputs or more that was recorded but never broadcast is not sent again, and the claim waits until the next due pass; at the cap, the cap's line is reported at every block; a claim whose source the watcher sees with no height is raised every 2 blocks; a top whose output another spend already spent is not replaced once a selection's prune has dropped the change's pledge: the raise reports that the change is not in the wallet and waits; before that prune, the replacement must outbid that spend or evict it (6c's reservation closes both); a reorganisation deeper than 6 blocks.

**As Step 6c1 built it**
- **The rule.** The node gives one rule to whichever funding provider it holds, at the provider's first use, each block, each claims build and each status read (`keepSponsorCoins`). The provider reads it at every prune, before each selection, and at every block renewal, which then prunes too: it adopts an earlier run's pledges, renews the final openings' coins, runs the spent and expired arms with every held outpoint kept from them, then pledges the held outpoints the wallet lists, releases those it held at the last read and not at this one, and releases and chooses the kept coins. With the switch off the rule answers nothing and nothing moves; a rule that throws counts as its last answer, and no refused pledge or release fails a selection.
- **The count.** Each channel of the profile counts 2 for each received HTLC this side decided or fulfils (a fulfil still in the outbox included) or forwards, and for each offered HTLC that is a forward's out, over both commitments' HTLCs and the pending adds. Once the watcher passes the channel's commitment, its claims count instead: 2 for a success claim, a forward's timeout or a second-level success, and for a forward's in not yet decided, 4 for a penalty of an HTLC output, 2 for the penalty of a second-level output, each one less once its coin is kept, and kept while the claim waits in the mempool, when its raise may take the child coin. A channel whose read throws is reported once a process (`Sponsor coins could not be counted: `) and counts its last good read.
- **The kept coins** are the confirmed P2WPKH coins of at least the coin size that no other spend, the user, the final openings or the fee pool hold, smallest first. The same coins stay kept from read to read; a kept coin leaves when `needed` falls, when a fee bump takes it, or when another freezer takes its freeze over, and an earlier run's kept coins are kept again from the start's first block renewal, behind which the node renews every transaction it still owes. `SPONSOR_COINS_RESERVED: the wallet keeps <n> confirmed coin(s) of at least <c> sat for asset HTLC claims on the chain; ` then `<purpose> needs <need> sat and <free> sat are free`, or `<purpose> names <outpoint>`, replaces a provider refusal the kept coins would have covered: a splice-in, a version 2 contribution or a max open short of funds, and a coin-control open or splice-in naming a kept coin. A funding transaction the wallet refused or altered reads `funding needs <need> sat and <free> sat are free: <the wallet's reason>`, so a refusal for another reason still says why. A coin-control open or splice-in naming a held coin reads `SPONSOR_COINS_RESERVED: the wallet holds <outpoint> for an asset HTLC claim on the chain; <purpose> names it`.
- **The held coins** of each channel are read from its `output-claim` records at every read: each selection's coins, the retained payout's coins and change, every recorded child's output 0 and inputs, and a sponsored second-level spend's coins and change. A group whose payout has one input holds nothing.
- **The end.** When a spend of an HTLC output is 6 blocks deep at a current tip, the watcher marks the claim's end, once a process: an `output-claim` record under the hash of `asset-htlc-ended/<txid>:<index>`, the spend's raw, the first record holding, then a renewal so the release lands at once. A write that throws is reported (`Asset HTLC claim end could not be recorded: `, with the channel and the outpoint) and made at the next pass. The start renewal skips a selection whose output has one.
- **Visible (from 6d), the wallet:**
  - the kept and held coins are frozen under the provider's pledge tag: `getBalanceBreakdown().frozen` grows by them and `spendable` drops, and `listFrozenUtxos` lists them;
  - send max sends the balance less the kept and held coins less the fee, and its estimate agrees; a wallet whose only coin is kept has nothing to send, refused with the wallet's own text;
  - an on-chain send that needs a kept or held coin is refused with the wallet's own text, and an open or splice-in through the provider with `SPONSOR_COINS_RESERVED`, a coin-control one naming the coin;
  - the provider's quotes leave them: `quoteSpliceIn` and `quoteDualFundingMax` report less;
  - a kept or held coin the user unfreezes by hand is frozen again at the next block or selection; a coin the user freezes stays the user's, never kept and never released by the provider;
  - the frozen set moves with `needed` and the rate, one wallet write for each coin frozen or thawed;
  - a claim's coin is the wallet's largest free confirmed coin, and a kept coin only when the free ones fall short, so a wallet whose larger coins are kept pays a claim from a smaller free one; its change stays frozen until the HTLC output is 6 deep;
  - with a fixed-output fee policy (the overlay) the provider prepares its fee coins only from unfrozen coins, so `getFixedOutputFeeStatus()` can show less while coins are kept;
  - a claim's coins stay frozen until its HTLC output is spent 6 deep, and a new read, `getFinalSponsorStatus()`.
- **Limits:** a coin is kept whole, so a wallet with one large coin keeps it while `needed` is 1 or more; coins below the size count for nothing and are never kept; `needed` moves at the next block or selection, so a wallet send between a new HTLC and that read is not refused for it; a fee bump takes the kept coins after the free ones, so a claim's later raises, to 10 times the first rate, another claim, and the plain channels' anchors and sweeps may take a coin counted for another HTLC and leave its claim short (2 an HTLC pays its spend and its first raise only); the daemon's on-chain sends name the wallet's text, not `SPONSOR_COINS_RESERVED` (6d); a host that builds a conversion funding from coins its wallet does not read as frozen is refused nothing new; a new child's output 0 or a claim's change is frozen from the first renewal after the wallet lists it; a coin whose claim ended while the node was down is freed at the first pass after the start, which writes the ended record; a claim whose output nobody ever spends keeps its coin held; with the switch turned off, or after going back to an earlier build, the kept and held coins stay frozen until the provider's first selection, open, splice or fee bump frees them, and a node that never selects through the provider keeps them frozen until the user unfreezes them; a pledge adopted from an earlier run that its owner renews only after the start's first block renewal may be kept, and taken by a fee bump, before that renewal: the node renews the fundings and splices it owes and its reverse swap fundings right behind that renewal, so this is a transaction owed outside those (a ledger read of the swaps that throws at start is retried at the next block; a submarine swap spends no coin of the node's wallet); a withheld reverse swap funding already broadcast has its coins frozen by that renewal until the reverse engine's next pass releases them, the same pledge that engine's own pass makes; a child claim's own count (the delayed claim or the penalty of a second-level output) is not carried through a claims pass that throws while reading it; the second-level timeout spend is not measured for the coin size, as BOLT 3's weights make it smaller than the second-level success it is measured by; a reorganisation deeper than 6 blocks.

**As Step 6c2 built it**
- **The refusals.** With the switch on and the host's version, a status read counts 2 for each undecided part or leg against `ready` (`profileSponsorShort`): `requireFeeCoinsToSettle`'s arm for the profile comes ahead of the overlay's, at arrival, the keysend, `settleHeldHtlc` (its parts counted together) and a set (its parts counted together); the forward refusal on every node, at the incoming leg before the host is asked, at the outgoing leg last among its checks (4 for two legs of the profile), and again at a profile incoming leg's placement. A read that throws refuses, for as long as the fault lasts: a store read that keeps failing on one channel refuses every forward from it (`the sponsor coins could not be read: `) and, with the option, every settle on it, and writes nothing. A channel's read that faults counts its last good read plus the coins the settles and forwards over it took since (diff review MUST-1), and a fault of the whole read counts at least every channel's so (its recheck R-1).
- **The renewal.** Once a settle or forward over a channel of the profile is taken, the decision or link counted, the provider's renewal is queued on its selection lock, ahead of any later selection, so the kept coins are chosen then, not at the next block; before the start's first block renewal nothing is renewed, as that renewal chooses them with the owed renewals behind it.
- **The preconditions.** A conversion waits (`Asset conversion requires no asset update round in progress`) while the channel's round is in flight or a record of one stands at its next height that no refusal or drop of its attempt follows (`rememberedAssetUpdate`, not the outbox's `standing`), and (`Asset conversion requires no settle or fail owed upstream for a forward over the channel`) while a forward whose out is over the channel owes its upstream resolution, on either side, at every step, after the store's texts.
- **The raise.** The zero-fee second-level spends from this node's own commitment are raised by 6b2's child of their change while they wait in the mempool: their coins' previous transactions are recorded at the selection, the first raise counts from the height the spend was retained, the success's deadline is the HTLC's expiry and a forward's timeout's its due height, and the children join the held list. The children show in the wallet's history as spends of the spend's change, each paying a fee, their outputs held until the HTLC output is 6 deep.
- **Limits:** `ready` counts the kept and free coins of the size at the check, so a selection queued ahead of the renewal, a wallet send, a plain channel's anchor or sweep, or another claim's later raise may take a counted coin before the renewal keeps it; the anchor child, for either commitment, is not built or counted until 6c3, one coin a channel short; a sponsored spend whose change was folded into its fee is never raised, and keeps `needed` 1 in the mempool until it confirms; a sponsored spend retained by an earlier build or with the switch off has no coin record, and reports `raiseWaits` with `unpriced` at each due pass; with the switch off a conversion is as before, and between a fulfil and its owed upstream settle it still loses the forward; each settle and forward check reads the status, one walk of every opening, and with the switch on a forward from a plain final channel reads its opening once more at the incoming leg's check; a channel whose read fails from its first read in a process (after a restart) counts only 6c1's floor; each renewal runs the provider's whole prune under the wallet lock, so the frozen balance can fall at a settle too (for 6d's measurement).

## Interplay

**A conversion** needs a channel with no HTLC in either direction (`sqlite-storage.ts:3192-3202`).
- **Who stops new HTLCs.** Each host stops them on its own side before a conversion is asked for. It stops its sends and its quotes over the channel and fails new arrivals back (`valueIncomingHtlc` throws, and `prepareForward` refuses), as the issue decides. The app cancels unpaid invoices first (#157).
- **How the rest drain.** They settle or fail through the outbox. The start is refused while any HTLC, outbox change not yet done or undelivered delivery exists: the precondition gains the last two. From Step 6c2 it is refused too while the channel's asset update round is in flight or a record of one stands at its next height, and while a forward over the channel owes its upstream settle or fail.
- **During the quiet window and the holds,** every local change is refused at admission with the conversion's text, before anything is written (`asset-splice-update-transport.ts:350-356`):
  - a send throws `ASSET_HTLC_NOT_ADMITTED`;
  - a forward fails back `temporary_channel_failure`, with the text in `forward_refused`, as for a plain final channel since Step 1;
  - a peer's round ends an attempt that is not yet released, or is parked once the peer has locked (`src/lightning/channel/asset-conversion-transport.ts:4353-4368`).

  Before an adoption no HTLC exists, so no settle or fail is owed. A hold that starts after an adoption to an asset (ASSET-CONVERSION-SPLICE.md, "A late confirmation") can meet HTLCs of the new era. It refuses their fulfils and fails too, so they resolve only on the chain, and while the era's funding is off the chain no exit of it can confirm. That is a limit of this design, and #2151 Step 8 holds an HTLC across such a hold.
- **After the adoption**
  - To bitcoin, the plain channel routes as in Step 1.
  - To an asset, payments run in the new era's rounds. HTLC ids continue from the seed's `nextLocalId`, so no link key repeats across eras.
  - `assetSplicePaymentsVersion: 1` also declares that the host's update members and `checkAssetUpdate` read a conversion-created asset era. A host without its era lookups refuses at `checkAssetUpdate`, before the offer, never inside the round.

**An asset splice with HTLCs in flight** is allowed today:
- it starts only while every pending HTLC is outside its claim margin (`src/lightning/channel/asset-splice-transport.ts:602-613`);
- it carries every committed HTLC into the candidate (ASSET-SPLICING.md, "While several funding outputs are live");
- it ends quiescence after 60 seconds or at the claim margin (`:93`).

Rounds wait while the splice is built (`asset-splice-update-batch.ts:296-304`), and from its funding signatures each round signs every live funding. For payments, admission goes on, and the outbox waits within `maxHtlcs`. An asset splice is refused while a version 2 round is in progress, since the head reads `intent-v2` too.

**A close**
- **A force close with HTLCs in flight** goes by the exits and claims above. Adds that were never offered are closed and fail upstream.
- **There is no cooperative close of an asset type today:** `initiateShutdown` needs a plain update status (`channel-manager.ts:4745`), and `shutdown` is routed only for a plain current type. It stays out of #2187 and is filed on its own after Step 7 (owner, 4 December). When one is built, Step 1's diff review MUST-2 binds it:
  - a shutdown with HTLCs pending still takes fulfils and fails, and the outbox drains until none is left;
  - no owed settle waits for the state `NORMAL`.

**Mixed forwards** between an overlay channel and a channel of the profile (Step 7):
- units come from custom records on the overlay leg and from allocations on the profile leg;
- the host's terms take the outgoing leg's form;
- each leg's chain spends are checked: the fee coin pool for an overlay leg of the fixed mode, and sponsor coins for a profile leg;
- either leg fails back at 6 blocks.

**Restore and #2151 Steps 7 and 8**
- **#2187 Step 7** makes today's `beignet restore asset-channel` carry payments. That restore covers asset channels of generations 5 and 6 with no type record (`sqlite-storage.ts:1635-1695`).
  - The outbox, the delivery acks and the intents are journal records, authenticated with the journal's prefix.
  - A payment or forward that is PENDING while the restored ledger lacks its HTLC is marked unresolved, never failed, by `CHANNEL_OMITTED_AT_RESTORE`'s rule ([EXTENSIONS.md](EXTENSIONS.md), "Asset channels").
  - A delivery the restored records do not ack is delivered again, under the MUST 2 skip, and no HTLC id is reused.
- **#2151 Step 7** extends restore to plain channels and to channels with a type record, with the same payment rules, so the restore covers the payment rows once (owner's order).
- **#2151 Step 8 tests:**
  - a routed payment in each direction after a conversion each way: to bitcoin by Step 1's routing, and to an asset by a version 2 round in the new era;
  - a conversion refused while there is an HTLC, an outbox change not yet done or an undelivered delivery, and started once they are gone;
  - an HTLC of the new era held across a hold after adoption;
  - a restore with an HTLC in flight on an asset era.

## Restart, backups and going back

**What is durable, and in which order.** The rule, as in Step 1: what lets value leave is on disk first. On the way out, the link or the payment record comes before the outbox add. On the way in, the decision comes before the fulfil.

| Stop after | On disk | After the restart |
| --- | --- | --- |
| Out: the row, before the link | the row | Its outgoing leg is ended never offered (Step 5a), and the inbound is dispatched or delivered again |
| Out: the link, before the outbox add | the row and the link | No outbox add of its id and hash: the link is dropped before the channel resumes, and the inbound is dispatched or delivered again (Step 5a) |
| Out: the outbox add, before a round, or in a lost crossing | the link and the outbox record | the outbox sends it in the next round, under the same id |
| Out: a round secured, without both revocations | the outbox and the secured round | reestablish replays the round |
| Out: the peer's fulfil irrevocable and not delivered | the link and the round | delivered at start: the preimage, then the settle upstream. The node reads no failure meanwhile |
| Out: the peer's fulfil delivered and acked, its preimage not on disk | the link, and the round (the profile) or the ledger's history (a plain final out) | the owed pass reads the preimage there, commits it, then settles upstream; never a fail (Step 5a; the ends PR for a plain final out, within its current plain era) |
| In: a round irrevocable, the add not delivered | the round | delivered at start |
| In: delivered and forwarded, the ack not written | the link and the round | delivered again, and the link guard stops a second dispatch |
| In: the forward refused, its fail in the outbox, the ack not written | the outbox fail | the add is skipped (MUST 2) |
| In: the add delivered and acked, its set not complete or its hold not settled | the round | dispatched again at start, or kept held |
| In: a hold or a set settled, the COMPLETED record written, a part's fulfil not admitted | the record | the fulfil is admitted at start |
| In: the decision committed, the fulfil not admitted | the decision and the link | the owed pass admits it, and the exit claims by the decision at the deadline |
| In: the fulfil in the outbox, the link not deleted | the decision, the link and the outbox | the owed pass sends the fulfil again (a no-op), then deletes the link |

**Backups**
- Static channel backups and capsules never cover final wallets, as today.
- A `backup asset-channel` frame holds the opening and the splice journal's prefix, and the payment records ride in that journal.
- The node's own rows (payments, links and preimages) stay in the wallet's database.

**Going back** to a build without this is safe only with no routed HTLC in flight on a channel of the profile:
- **The host stops** its sends, quotes and forwards over channels of the profile.
- **The node waits** until, on every such channel, `getAuxiliaryChannelInfo` lists no HTLC, no `undeliveredOutcomes`, no `forwardsInFlight`, no `undeliveredForwardLegEnds`, no `outbox`, no `undelivered` and no `roundInProgress`. It then waits for one reconnect of each such peer after the last round, at which a missing revocation is sent again, since an earlier build cannot answer a replay of a version 2 round. A refused or dropped intent at the head's next height counts as a round in progress. The drained stop moves past it: the opener runs a fee round at the current feerate, and the acceptor's own next intent replaces it (`asset-splice-update-transport.ts:274-286`), so the last record at that height is one an earlier build can read.
- **A drained stop** (`POST /stop` with `drain`) waits for that as well as for asset forwards, and reports which channels hold it.
- **A node with no channel of the profile** goes back freely.

What the earlier build does:
- It ignores the new record kinds and the `intent-v2` stage, so its history, claims and next rounds run (checked). Of the new records, only an opener's own refused or dropped record at its next height stops it: its `remembered` still returns the record, so the opener's start there is refused "Another asset update has priority at this height" and the acceptor's layout there is reported so. An acceptor's own refused record there is replaced by its next start (checked).
- It cannot decode a remembered version 2 intent: one at its next height is reported "Wrong asset update intent or channel" at each reconnect, and the opener's, held by either side, stops that height, while an acceptor's is replaced by the earlier build's next start; one at its last height cannot answer a peer that replays it for a missing revocation (checked). An `intent-v2` stage at its next height reads as no round: its asset splice guard allows a splice over it, and its next start there is refused "Asset update conflicts with an existing round". An acceptor's standing version 2 record at an opener of this build that stayed is counted as a round in progress there, so the opener waits until the acceptor replays it or starts its own next round there. An acceptor that went back replays nothing it cannot decode, and a wallet may not start a round soon, so the drained stop keeps the acceptor from going back with one. It sets no pair, so it carries no routed payment.
- It builds, rebroadcasts and imports no claim whose carrier cannot pay at its rate, of any kind, sees no timeout end of such an offered HTLC, and tells the host no untold chain end (#2187 Step 6b); going back with a claim waiting frees its coin. Going forward again does all but the last.
- It never raises a claim in the mempool: a child already out stays out, its coins and the change expire from their pledges, and its start renewal passes over the children's `output-claim` records, which it reads only by key (#2187 Step 6b2).
- It never raises a second-level spend from its own commitment: a raised spend's child output is freed at its first prune past the pledge, and the spend is not raised again; it reads the coins' previous transactions and the children by key only (#2187 Step 6c2).
- It reads no sponsor rule: the ended records are `output-claim` records it reads only by key, so its start renewal passes over them, though it renews a selection whose output has one; it adopts the kept and held coins' freezes at their first freeze time and frees them at its first prune, so until its first selection, open, splice or fee bump they stay frozen, and a node that never selects keeps them frozen until the user unfreezes them (#2187 Step 6c1).
- If the rule above was broken, it delivers none of the peer's committed changes and has no asset deadline exit. A routed HTLC then waits for its timeout or for the build's return. As EXTENSIONS.md says of asset channels and 0.42.0, a downgrade is for getting back, not for staying.

## Checks before the switch turns on

The switch turns on in Step 6, once the deadline exits are in and these acceptance cases pass. Each runs on generation 5 and generation 6 where the generation or the type record matters (a conversion-created era).
- **The wire:**
  - vectors for each change kind and for `layout_refused`, re-encoded exactly;
  - each bound, at the bound and one over it;
  - a round of 13 adds with full records, with the 14th in the next round;
  - a peer without the pair is never sent version 2;
  - a version 1 intent from a peer with the pair is taken, and its add failed back;
  - a remembered intent replays in its own version;
  - an upgrade with a version 1 intent in flight that the peer never recorded; a peer that loses 465 with a version 2 intent unacknowledged;
  - the pair against the collision table.
- **The channel:**
  - a refused add writes nothing;
  - an admitted add still commits under its id after a signer fault, a disconnect or a lost crossing;
  - crossings each way, nothing recorded twice, and the winner's yield;
  - batching, resolutions first, and the longest prefix under the window;
  - a repeated fulfil is a no-op, and a fulfil after a fail is refused;
  - a layout refused by the peer's ledger and by `checkAssetUpdate`: the height is free, the adds never offered, and a fulfil queued behind them commits in the next round;
  - a layout kept across a splice being built;
  - a host fault after the offer: replayed, reported, bounded by the exits;
  - a never-offered close by an exit and by expiry, with later adds in the outbox: all closed, ids reused only after their deliveries are acked;
  - a close followed by a tip moved back: nothing commits.
- **Delivery:**
  - a stop before each ack, for each kind, still delivers once;
  - the MUST 2 skip;
  - an undelivered fulfil never reads as a fail;
  - a host that throws holds no payment back;
  - the peer's init loses 465 with an HTLC in flight, and its fulfil in a version 1 round settles the forward upstream.
- **The node:**
  - forwards in each direction;
  - sends of one HTLC and in parts;
  - receives of one HTLC, sets, holds and a plain HTLC;
  - asset invoice hints, basic_mpp and the final CLTV over a channel of the profile;
  - `maxHtlcs`, outcomes, history and the gate;
  - a held settle and a set part interrupted after the decision, re-driven at start;
  - a set part dispatched again after a restart and failed by `mpp_timeout`;
  - fails by time outside the window, and a set refused when another HTLC of its channel is inside it.
- **The chain:**
  - the exit of a received HTLC with a decision at the claim buffer, and none without one;
  - the exit of an offered HTLC at its expiry plus 6;
  - a claim by decision, and none with only an invoice's preimage stored;
  - a forward's outgoing leg timed out on each commitment, failing its inbound back at 6 blocks with no close of the incoming channel;
  - an outgoing leg on no output of the confirmed commitment, failed back at 6 blocks;
  - at a 354 sat carrier, a received HTLC claimed from the peer's commitment, an offered one timed out there, the delayed claim of a second-level output, a revoked commitment's asset HTLC punished, and the peer's second-level output from a revoked commitment swept, each with a sponsor coin and with none (the claim waits, and the status says so);
  - a claim's selected coin kept across a restart, and refused to a later send;
  - the sponsor refusals: a forward always, a settle with the option on, and `SPONSOR_COINS_RESERVED` for the wallet's own spends (Step 6c2's `asset-payments-sponsor-settle*` and `-sponsor-forward*` tests in the engine);
  - a zero-fee second-level spend from the own commitment raised in a fee spike (Step 6c2's `asset-payments-raise-second*` tests);
  - a claim with no wallet coin waits, and the status says so.
- **The 18-block window:**
  - an offered HTLC the peer leaves unresolved;
  - a decided fulfil just before the claim buffer;
  - HTLCs of both authors inside the window.
- **Interplay:**
  - a conversion refused for each of an HTLC, an outbox change not yet done, an undelivered delivery, a standing round and an owed upstream resolution (Step 6c2's `asset-payments-conversion-owed*` tests);
  - the refusals during the quiet window;
  - an asset splice with routed HTLCs in flight, which settle across it;
  - an asset splice refused while a version 2 round is in progress;
  - a force close by either side with HTLCs in flight.
- **Restart:** each row of the table above, with a SIGKILL at each.
- **Going back:**
  - the drained stop, with a routed HTLC and without, and its reconnect;
  - the earlier build reads the channel and claims a force close.

In every case, compare the payment records, links, deliveries, outcomes and balances of both peers.

## The steps

Each step is a pull request into `feat/profile-payments`, with tests first. "Survey" is the step's name in the survey behind the issue. "H" steps are the wallet host's. Sizes are source lines inserted, comments included, and Step 1 is the yardstick: its contract estimated about 490, and it inserted 825.

| Step | Survey | What it delivers | Source lines | After |
| --- | --- | --- | --- | --- |
| 3 | P2 | The pair and the switch; the version 2 codec, its digest, `intent-v2` and its readers; `layout_refused` and the calls to `checkAssetUpdate`; the outbox with admission, ids, resolutions first, the longest prefix, the never-offered close with its cascade and id reuse, and the winner's yield; the version 1 intake and the unacknowledged version 2 drop; deliveries of every round with acks in two streams and their start; the manager's branches for add, fulfil and fail; `htlc:never-offered`; `startAssetSpliceUpdate` taking fees only; the conversion's precondition. Behind the switch | 1,700 to 2,700 | 2 |
| 4 | P3 | In two parts, 4a and 4b. The view, info and listing; the hook fields but the forward rows; sends of one HTLC and in parts; the final hop, sets and holds, and their re-drives after a stop; the expiry scan `scanExpiringHtlcs` and "able to fulfil now"; asset invoice hints, basic_mpp and the final CLTV; the outcome stream; `maxHtlcs`. Fund-relevant | 1,550 to 2,550 | 3 |
| H1 | H1 | `assetSplicePaymentsVersion` and `checkAssetUpdate` (units, records, the era refusal); the host's payments over the second kind: listing by `kind`, balances from its receipts, allocations and host records for sends, values from allocations and the record | 950 to 1,700 | 4 |
| 5 | P4 | Forwards in three directions: the lookup, the link before the outbox add, `expectedHtlcId`, the inbound's settle and fail through the outbox, the owed pass, the host's allocations, the ask marks and leg ends in node rows, history and the gate; the hook table's forward rows and `scanForwardTimeouts`. Fund-relevant | 950 to 1,600 | 4 |
| H2 | H2 | `prepareForward` answering allocations and host records; the primary's quotes over channels of the profile, with hints at the node's default fee and a delta of at least 40 | 400 to 800 | 5, H1 |
| 6 | P5 | In four parts, 6a to 6d. The asset deadline arm; the claim by decision; `finalAssetTimeout` at 6 blocks with the absent arm, and the claimed end; resolutions after an exit (6a). The wallet coin as an extra input to the claims the carrier cannot pay, with the widened payout template, a received HTLC's exact chain end and the host's outcomes on the chain (6b). Sponsor readiness, the read and the reservation; `requireFeeCoinsToSettle` for the profile; the conversion's two preconditions (6c). The drained stop and the openings; the switch turns on, and the surface moves to `surfaces` (6d). Fund-relevant | 1,150 to 1,900; about 2,530 by the split, 3,000 to 3,800 expected | 5 |
| H3 | H3 | Claims of routed HTLCs through `recoverHtlc`, which exists, now with a sponsor input; the sponsor policy; the app's warning when no sponsor coin is ready; H1 and H2 against the packed engine | 250 to 550 | 6, H2 |
| 7 | P6 | Mixed forwards with the overlay; `restore asset-channel` with payments in flight; a regtest between a bitcoin payer, a primary and a wallet behind it, both ways, with force closes on each channel and restarts, run on the wallet host | 300 to 600, and the harness | 6, H3 |

H1 and H2 test against a stand-in of the engine's hooks until Step 6, since the switch is internal and off until then (`src/lightning/channel/auxiliary-switch.ts`, "the package does not export it"). Their integration against a packed engine runs once Step 6 turns the switch on, before H3. No step turns payments on early.

A cached journal reader landed as its own pull request after Step 3 and before Step 4 (#2193, "The journal's cost", above); the delivery walk's bound moves to a later performance pull request (Step 4b). The ends PR landed before Step 6: Step 1's plain final arm reads a fulfil from the ledger, and an outgoing end is written only for the forward's own hash. Step 6 ends a profile out whose add went to the chain: the ends PR leaves that end to the chain's read. The verified-opening memo, one entry per channel and kind and at most 8 of each per store, landed as its own pull request before Step 6.

The engine's total is 5,650 to 9,350 source lines. Corrections to the survey's split:
- Step 3 grows by the outbox, the refusal phase, the never-offered close, the version rules and the two delivery streams, which the survey did not size.
- Step 6 gains the claim by decision, the fail back at 6 blocks, and the sponsor inputs, reservation and raises.
- The restore marks are split: `restore asset-channel` with payments goes in Step 7 here, and the plain and conversion channels go in #2151 Step 7.

## Decisions and open questions

**Decisions**

Taken by the owner:
1. Payments come before #2151 Step 7 (owner, on #2187), so the restore covers the payment rows once.
2. The steps go into `feat/profile-payments`, which reaches master with `feat/asset-conversion` after #2151 Step 8 (owner).
3. A wallet's on-chain claim follows the overlay's rule: `requireFeeCoinsToSettle`, on for a forwarding primary, off by default on a wallet, with the app warning when no fee coin is ready (owner). It reuses that option, measured in sponsor coins, so a host sets one rule for both kinds of asset channel.
4. Hints come only from a node with no usable ordinary channel (owner, 4 December). A channel of the profile is never in the node's own hints, since asset invoices carry the host's hints only.
5. A final channel forwards at the node's default fee (owner, 4 December). Profile legs use the same default, with the asset delta of at least 40, and the quote's hint carries both, since `setChannelPolicy` refuses final ids.
6. Wallet coins pay, as on the overlay (owner, 4 December). Carriers stay at the larger dust limit, and every claim the carrier cannot pay at the node's sweep rate takes a wallet coin as an extra input, counted in sponsor readiness.
7. A cooperative close of an asset channel of the profile stays out of #2187 and is filed on its own after Step 7 (owner, 4 December).

Decided here:
8. The sponsor coins are reserved from the wallet's own sends, opens, splices and conversions (`SPONSOR_COINS_RESERVED`), a visible change, since ordinary coins are not frozen as the overlay's fee coins are.
9. Only the recovery type carries payments, since generations 3 and 4 cannot punish a revoked asset commitment with HTLCs.
10. Private and regtest only, like the profile.
11. Blinded paths, holds for an offline receiver and announcement stay refused on asset legs: nothing in the profile changes their reasons.
12. A version 2 intent rather than BOLT 2 adds beside the round, since the round is already the unit both hosts sign and both sides replay. A second transcript would be a second ledger.
13. The pair is 464/465, not 463: 463 is the conversion's, and an earlier peer refuses a version 2 intent.
14. Version 2 is version 1's canonical JSON with two fields per add, plus a malformed fail, which a bad onion needs because it cannot be failed under a shared secret; without the pair it goes as a 34-byte version 1 fail.
15. The host record is opaque and at most 1,024 bytes, so the engine stays out of the quote format, as in #2098.
16. The version 2 batch digest binds each onion's hash and its host record, so the device offer and the hosts' signatures commit to the route and the quote.
17. A version 2 intent stage is named `intent-v2`, and every reader of the `intent` stage reads it too, since an earlier build's claim builder throws on a version 2 `intent` stage and the head guards asset splices.
18. A version 1 intent is taken from any peer, and an unacknowledged version 2 intent is dropped when the peer loses the pair, so no channel wedges across an upgrade or a going back.
19. With the pair negotiated, `startAssetSpliceUpdate` takes fees only, since the payment layer owns every HTLC and its ids.
20. Admission is the outbox write, since `start` resolves before a round commits and a lost crossing drops its intent silently (checked).
21. An add's id is fixed at admission and checked by `expectedHtlcId`; a never-offered close takes every later add with it, and its id is reused only once every closed delivery is acked, since the ledger takes adds only in order (checked).
22. A round that cannot run is refused by `layout_refused`, after the host's synchronous `checkAssetUpdate`, so no height wedges and no settle waits behind a bad add.
23. The outbox sends resolutions before adds, and tries the longest prefix under the window.
24. The opener still wins a crossing, and the winner yields the next height for up to one second: fairness with no wire change.
25. Deliveries come after both revocations, for every round whatever its version, each acked, in two streams, so a throwing host cannot hold the payment layer.
26. The MUST 2 skip is read from the journal, so it holds from the outbox write with no second write.
27. The final hop is re-driven from the latest round at each start, reestablish and block, since a delivery is acked before a hold or a set settles.
28. The 18-block rule stays: no new commitment is in flight while an HTLC needs its exit. An add needs 24 blocks, and a fail by time is made outside the window.
29. A claim of a received HTLC needs the node's decision, since the preimage store also holds every invoice's own preimage.
30. A timed-out profile leg is reported at 6 blocks by its own hook, since the final timeout hook reports at 100.
31. Sponsor readiness is always required for a forward and required by the option for a settle, as the overlay does with fee coins.
32. Hooks see HTLCs of the profile only for a host that declares `assetSplicePaymentsVersion: 1`, so a host written for the overlay never misreads one.
33. A channel of the profile stays `htlcUsable: false`, so no bitcoin route or first hop picks an asset channel.
34. A carrier below the larger dust limit is refused at admission, not after both hosts have worked.
35. A profile leg's ask mark, terms and leg ends go in a node row with its link; history uses the existing column, with no schema change.
36. H1 and H2 run against a stand-in until Step 6; Step 7's regtest runs on the wallet host after H3, since a stand-in cannot show quotes or values.
37. Step 3a: the receiver of a version 2 layout stages only after the origin's offer, and only the opener drops, with no stage on its side and the pair not negotiated, then forms a replacement at that height, since an acceptor's stages cannot be taken back and an acceptor drop could freeze the opener.
38. Step 3b: the outbox's closes and their deliveries run at each trigger whatever the connection; without the pair the adds close and the resolutions go as version 1; a stalled version 2 round with no stage on this side is dropped by both sides; and with the switch on, `startAssetSpliceUpdate` takes fees only on a channel of the profile, pair or not, so the outbox is the only author of the node's changes there.
39. Step 3b2: deliveries are gated by the switch and the host's version; a version 1 add is failed back with the bare `10 07 00 00`; at a round's end the delivery start is that round's height; the host's stream starts only with a host that takes outcomes, and its call omits `state` until Step 4; and a conversion waits for every delivery and outcome.
40. The cached journal reader: the `asset-splice` scope only, a verified prefix per database handle checked against the rows on every read, the device asked only past it, fresh objects from the kept plaintext, and at most 8 journals per handle; the walk's low-water mark goes to Step 4.
41. Step 4a: the view is `IAuxiliaryChannelInfo`'s shape from one manager read; a mapped profile part is never terminal before its delivered end; the hook table's forward rows and `scanForwardTimeouts` go to Step 5; the delivery walks' bound goes to a later performance pull request (Step 4b).
42. Step 4b: the final hop writes the COMPLETED record before the fulfil and throws when it does not commit; sets and held settles need the channel to take a fulfil now and no other HTLC in the window, while a single HTLC does not; undecided HTLCs are dispatched again at the first reestablish after a start, and a decided fulfil at start and each block; a peer's add with no allocations is failed back unasked.
43. Step 5a: a forward's node row lives in the metadata table, written before its link, and the link before the outbox add; the outgoing profile leg reads failed only from its delivered fail or a never-offered close; its end comes from the payment stream's delivery; a plain final inbound keeps its ask mark in the row; forwards between the overlay and the profile, and from a plain final channel to the overlay, are refused.
44. Step 5b1: a profile incoming leg's ask mark, incoming leg, worth and decision to fail live in its forward row; its fulfil is admitted only after the preimage commits, and its fail only once the outgoing leg reads failed, a stored preimage settling instead; its end comes from the node's own admission and the manager's read once the removal is irrevocable, with no new event or outcome stream; forwards from the profile toward the overlay are refused, and toward the profile until 5b2.
45. Step 5b2: an asset forward between two channels of the profile resolves the other channel's alias (the incoming one's refused before the ask), passes the gate and 5a's profile add, and keeps both legs in one row, each end written over the row as stored; the block drop of a profile out fails a profile inbound at once; forwards with the overlay stay refused (Step 7).
46. The ends PR: Step 1's plain final arm reads a fulfil from the ledger's history (the plain claims' read), never as a fail, and the owed pass commits its preimage before it settles; an outgoing leg's end is written for the forward's own hash only, by its channel's read, a stored preimage being no end of it; a profile out or a plain final out not ended fulfilled writes no history row.
47. The opening memo keeps one verified opening per channel and kind, at most 8 of each per store, least recently used out. Every read still compares both cells' digests, the locator and the live index.
48. Step 6a: the deadline arm runs from the outbox's committed state and every state above it, and exits for a stalled round; a decision taken after an exit is written, so the claim reads it from the journal; a received HTLC is claimed by this node's fulfil or decision only; an offered HTLC's chain end is the existing timeout key at 6 blocks, or the claimed report; a profile inbound's chain end is told by the decision until 6b.

**Open questions for the owner**

None. The fold raised none that is the owner's.
