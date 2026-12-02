# Converting a channel between an asset channel and a plain channel

Proposed design for two Beignet peers, issue [#2151](https://github.com/coreyphillips/beignet/issues/2151). Nothing here is implemented.

A conversion splice spends a channel's funding output and creates a funding output of the other type in one transaction:
- an asset channel becomes a plain Taproot channel; or
- a plain Taproot channel becomes an asset channel.

The two peers trade the balance at figures they both agreed before either signs. If the transaction never confirms, the channel goes on at its old output with its old balances, as with any pending splice. Before it confirms a conversion can be cancelled, but neither peer can take one side of the trade without giving the other.

It builds on [asset splicing](ASSET-SPLICING.md) and keeps that design's exit rule: until both locks agree, either funding output can decide who gets paid, and each peer must already be able to close and recover its share on either. Three things are new:
- **Two channel types.** The two branches have different types. A wallet runs channels of both, and a peer holds the recovery data of both types at once.
- **Balances move by agreement.** Today they change only by what a peer puts in or takes out.
- **The trade is priced.** Who holds a complete transaction first, and who can cancel, matter.

## What it is for

A wallet behind a node that converts between bitcoin and an asset (its primary) holds one unit at a time, over one channel with that node. Changing the unit today takes three steps: open a channel of the other type, trade over Lightning, then close the old channel. That is two on-chain transactions, with both channels open in between.

A conversion does it in one. The peer whose host priced the trade is the **quote giver**, usually the primary, and the other is the **quote taker**.

**To bitcoin**
- Every unit of every issuance leaves the channel, by withdrawal, to outputs of the peer that buys them.
- The new funding output is a plain final Taproot output.
- The new channel's first commitment gives each peer the agreed bitcoin.

**To an asset**
- The peer that sells units adds them as asset inputs.
- The new funding output is an asset funding output.
- The first commitment gives each peer the agreed units of each issuance and the agreed bitcoin.

**Out of scope**
- **Not a conversion:**
  - a change from one asset to another (two conversions do it);
  - a partial conversion (an asset splice already moves units in or out of an asset channel).
- **Not supported:**
  - a conversion with any HTLC in flight;
  - a channel whose peer does not run this profile, such as a channel a Lightning Labs peer opened;
  - a wallet of an earlier generation;
  - an announced channel;
  - mainnet.

## A wallet that runs both types

Today a final wallet is one generation, chosen when it is made, and the generation decides what its channels can be.
- **Generations.** `finalWalletGeneration` (`src/lightning/storage/final-wallet-generation.ts`) refuses more than one capability:
  - generation 2 runs plain final Taproot channels;
  - generations 3, 4 and 5 run asset channels (dual-funded opening, asset splices, and asset splices with revoked-commitment recovery).
- **Gates that read the generation:**
  - plain updates, splices, cooperative close and claims need `canUpdateFinalCommitments`, which is generation 2 only (`src/lightning/storage/sqlite-storage.ts`, `src/lightning/channel/final-opening-transport.ts`, `src/lightning/chain/final-output-claims.ts`);
  - the plain update log is created only for generation 2 (`src/lightning/storage/final-wallet-format.ts`);
  - `finalOutputClaims` in `src/lightning/node/lightning-node.ts` wires asset claims for every final channel of an asset wallet, plain claims for a generation 2 wallet, and nothing otherwise;
  - `assetOpeningOutputClaims` (`src/lightning/chain/asset-opening-claims.ts`) returns no claim for a channel without asset evidence.
- **What follows.** No wallet today can hold the plain parent of a conversion to an asset, or run the plain channel a conversion to bitcoin makes.

**Generation 6.** A conversion therefore needs a wallet generation of its own, chosen at initialization (`beignet init --network regtest --asset-conversion`).
- **What it holds.** Everything generation 2 does for plain final channels, and everything generation 5 does for asset channels (`--asset-splice-recovery`).
- **Tables.** They are created when the wallet is made (`installWalletMarker`), so wallets of generations 1 to 5 and their schema are untouched. No existing wallet migrates.
- **Peers.** Both peers must be generation 6. The asset type of a conversion is `ASSET_SPLICE_RECOVERY_TYPE_HEX` only, since a generation 4 wallet has no remedy for a revoked asset commitment.
- **The downgrade fence.** A build without generation 6 refuses the whole wallet at its identity and generation check ("Final wallet binding does not match", `src/lightning/storage/final-wallet-format.ts`). So a converted channel never reaches a build that would misread it.

**The current type.** In a generation 6 wallet, a channel's type is a property of the channel and of each funding branch, not of the wallet.
- **The opening record does not change.** It is re-validated on every read against the wallet's enrollment, authenticated by the device, and a backup must keep it byte for byte.
- **The type is a record.** The opening fixes the first type. Adoption of a conversion appends a current-type record to the channel's journal.
- **Every reader consults it.** Each place that today decides a channel's type from the wallet generation or from the opening's asset evidence reads that record instead:
  - the journal and the transports;
  - `handleFundingSpent`, `observedFinalExit` and `updateFinalDepth` (`src/lightning/channel/channel-manager.ts`);
  - the commitment builders `buildFinalCommitmentView` and `buildAssetSpliceCommitment` (`src/lightning/channel/final-opening-commitment.ts`), whose opening validators (`src/lightning/storage/final-opening-candidate.ts`) check the opening's type today;
  - the update signer's type check (`src/lightning/storage/final-update-signing.ts`);
  - the gates that take a session with `updateLimits` for a plain channel, since asset sessions store `updateLimits` too: the plain ledger in `src/lightning/storage/sqlite-storage.ts`, and `updatesReady` and `collectCommitmentBatch` in `src/lightning/channel/final-opening-transport.ts`;
  - `IFinalSpliceTerms.assetFundingRoots` (`src/lightning/channel/final-splice-candidate.ts`), which requires a root on both sides;
  - the claim builders.
- **In place (Step 2a).** The `channel-type` record (`src/lightning/storage/final-channel-type.ts`, written by `SqliteStorage.appendFinalChannelType`) and its readers (`loadFinalChannelType`, `loadFinalChannelTypeRecords`, and every site above) are in place, and adoption (Step 5) appends it.

## Negotiation

**The feature.** A conversion has a feature of its own: optional init bit 463, pair 462/463.
- **Why this pair.** It continues the profile bits 456, 458 and 460, and clears every pair in `FOREIGN_PAIRS` (`tests/lightning/feature-bit-collisions.test.ts`). Pairs 446/447 and 448/449 stay in the block left for asset channel type modes.
- **When to update the bit comments.** The comment in `src/lightning/features/flags.ts` and the test's description of the beignet block, which already leave out 456 to 461, are updated when the bit lands.
- **What it requires:** quiescence, splicing, `OPTION_ASSET_SPLICE` (458/459) and `OPTION_ASSET_SPLICE_RECOVERY` (460/461).
- **What 463 stands for.** A node configured with asset channels sets LND's staging Taproot bit 180, which masks bit 81 and clears simple close (`src/lightning/node/lightning-node.ts`), and the final opening depends on simple close (`src/lightning/features/final-opening.ts`). A generation 6 node keeps those masks toward every peer, for the reasons they exist (LND's staging type, and its RBF close, #1929). Between two peers that both set 463, bit 463 alone stands for the plain final type and its simple close, for channels of generation 6 wallets only. The predicate that reads the masked bits, `finalOpeningNegotiated` (`src/lightning/features/final-opening.ts`), which requires simple close and bit 80 or 81 on both inits, accepts 463 in their place between two generation 6 peers, at both of its call sites in `src/lightning/node/lightning-node.ts`. A generation 6 node opens a plain channel only that way. Its close follows from the channel's type: a final channel closes through the final transport, which reads no init features, and `peerNegotiatedSimpleClose` (`src/lightning/channel/channel-manager.ts`) governs only legacy channels.
- **How the host is checked.** The build lists `assetConversion:v1` among its surfaces (`src/lightning/channel/auxiliary-api.ts`), and the engine probes the host with a `completeAssetConversionHost` predicate. The host's planner, exit views and confirmation calls all take a channel type per branch, since every existing member assumes an asset root on both. The node masks 462/463 unless the wallet is generation 6 and the predicate passes.
- **Before construction.** A peer missing a requirement declines. The wire encodings need test vectors before implementation.

**Preconditions.** Start with the BOLT 2 quiescence handshake and finish outstanding commitment rounds. A conversion then requires all of these, and either peer declines otherwise:
- no HTLC in either direction, plain or asset;
- no pending splice or unadopted candidate;
- no update round in flight.

**In place (Step 3a).** A side declines while a commitment round is in flight, rather than waiting for it to finish: between two peers that follow the agreement a round cannot settle between the start or the accept and the `stfu` points, and the holds stop local starts of adds and fee updates for the whole attempt. Step 3 also refuses a plain parent of a plain opening whose dust limits are not both 354 or whose HTLC limit exceeds 83, where the design gives the candidate a smaller limit. Since Step 5c1 a plain parent of an asset opening (a plain record) is not checked, as the record writer does not check it: the asset opening's terms already passed its own checks, which cap `max_accepted_htlcs` at 83. Channel parameters per branch come later, with signing.

With no HTLC, the candidate's commitments have two balance outputs and their anchors. A revoked commitment of the parent may still hold HTLCs, and keeps the old type's HTLC penalty claims.

**Binding the target type.** The funding script tells an output with an asset root from one without, but not one asset type from another, or an SCID alias from none.
- **On the wire.** The target channel type travels in an even TLV of `splice_init` and `splice_ack`. Today the splice codec (`src/lightning/message/splice.ts`) skips unknown odd TLVs, and the asset path requires the re-encoded messages to equal the bytes received, so the codec learns the new TLV. Every other splice path of the same build refuses a `splice_init` or `splice_ack` that carries it, including the legacy splice handling in `src/lightning/channel/channel-manager.ts` and the plain final transcript (`src/lightning/channel/final-splice-transcript.ts`).
- **In the digests.** The type is an explicit field of the layout and final manifest digests, under a domain of its own rather than `beignet/asset-splice/` or `asset-splice-agreement/v1`.
- **To the host.** It is passed to the host's verify call.
- **In storage.** It is persisted in each exit branch before the first candidate commitment signature.
- **The alias bit.** A plain target keeps the parent's choice of the SCID alias bit, and the asset type has none.
- **In place (Step 3a).** The TLV is `ASSET_CONVERSION_TLV` (65540, `src/lightning/message/splice.ts`): the 32-byte terms digest, then the target channel type's bytes. 65538 stays unused. The terms themselves arrive before quiescence, in phase 7 (`conversion_terms`) of the asset splice envelope, after the initiator's 32-byte nonce, and the acceptor answers them in phase 8 (`conversion_reply`): an accept, or a decline with its reason. Until the parent's type can change (Step 5), the target follows from it: a plain parent converts to the recovery asset type, and an asset parent to the plain type without the alias bit.

**The terms.** Bind these in `splice_init` and `splice_ack` and in the asset splice envelope (`ASSET_SPLICE` 98, `ASSET_SPLICE_CONSENT` 99), on top of everything an asset splice binds:
- **Roles.** Which peer is the quote giver and which the quote taker.
- **The target channel type,** as above.
- **The candidate's channel parameters,** stored per branch:
  - its dust limits and `max_accepted_htlcs`;
  - to an asset from a plain opening, a dust limit of exactly 354, which is both the engine's floor (`MIN_DUST_LIMIT_SATOSHIS`) and the asset carrier, and at most 83 HTLCs, as `applyAuxiliaryFunding` (`src/lightning/channel/auxiliary-funding.ts`) and the asset splice size check require. A plain parent opened at 483 HTLCs therefore takes a smaller limit on the candidate. A channel opened as asset converts back to an asset with its opening's parameters, whatever its dust limits (Step 5c1): the asset opening caps `max_accepted_htlcs` at 83.
- **Units, by issuance:**
  - for each issuance, the debit owner, then the output serial, then the units;
  - to bitcoin, the whole of each issuance, to withdrawal outputs of the buyer;
  - to an asset, what the seller adds.
- **The first commitment of the new channel.** Each peer's bitcoin balance, and to an asset each peer's units of each issuance.
  - The balances are the two channel balances before the commitment fee and the anchors, as `IFinalBalances` holds them, and they add up to the new capacity times 1000. The opener's fee and anchors come out of the opener's balance when the commitments are built.
  - `relative_satoshis` keeps its meaning: the funding output equals the parent plus both relative contributions.
- **Fees.**
  - **Funding fee and budgets.** Who pays the funding fee, with each peer's fee budget. `feeBudgets` (`src/lightning/channel/asset-splice-manifest.ts`) already lets one peer pay all of it.
  - **The feerate.** The engine passes the feerate to the host's planner. Today the exit views carry it at exit signing, but the planner's `IAssetSpliceBitcoin` does not.
  - **Withdrawal outputs.** Who pays for them, to bitcoin.
- **The host's agreement.** An opaque reference, such as a quote ID, with its expiry.
- **Lock depth.** From three to six confirmations. A conversion takes no lock depth below three, since a one-block reorganisation and a double-spend after adoption would leave only revoked parent commitments.

**What the engine checks by itself.** These checks do not rely on either host:
- **Bitcoin.** It is conserved across the inputs, the outputs and the fee. Separately, the first commitment's balances add up to the new capacity times 1000 in millisatoshis.
- **Reserves.** Today the floor applies to a side that owns a surviving non-funding output (`src/lightning/channel/final-commitment-reserve.ts`). A conversion keeps that rule and adds one: a side whose bitcoin falls in the trade also keeps its reserve on the candidate, since in a trade a side's balance can fall without it owning such an output.
- **Carriers.** To an asset, each holder commitment meets the carrier rule of `src/lightning/channel/auxiliary-funding.ts`: the larger dust limit, with the opener's 354 sats counted after the commitment fee and both anchors.
- **Withdrawal outputs.** To bitcoin, each withdrawal output holds at least the larger of the dust limit and `DUST_LIMIT_SATS`.
- **Credits by serial parity.** Every output that credits a peer was added under that peer's own serial parity. The one exception is the shared funding output, which the initiator adds and which credits both. A peer's host then checks its recipients for exactly what the terms credit it, and a faulty host on one side cannot route the other peer's units.
- **The feerate floor.** A funding feerate below the engine's own estimate, less a margin the host sets so that two engines whose estimates differ do not deadlock, is refused. Today any feerate of at least 1 sat/kw is accepted (`src/lightning/channel/asset-splice-transport.ts`).
- **The opener.** The commitment fee stays with the peer that opened the channel. The opener drives the reserve, fee and carrier accounting and is fixed in the opening record.

Each host checks the terms against its own agreement before its node signs anything. The engine refuses the attempt when a host does not confirm the exact terms.

## From proposal to a spendable conversion

The five steps of [From proposal to a spendable splice](ASSET-SPLICING.md#from-proposal-to-a-spendable-splice) apply, with these differences.

1. **Agree on the move.** As above. A peer refuses before spending time on proofs when the preconditions fail or its host declines the terms.
   - **In place (Step 3a)** (`src/lightning/channel/asset-conversion-transport.ts`). The initiator's host proposes the terms (`conversionTerms`), both engines check them, and both hosts confirm their canonical form by digest (`verifyConversionTerms`). The initiator sends them in `conversion_terms` and the acceptor answers. The initiator then sends `stfu`, the acceptor answers, and `splice_init` and `splice_ack` carry the digest and the target type, each with a fresh candidate funding key.
   - **The fence.** The attempt goes on to the layout (Step 3b, below) and stops after it: the initiator sends `tx_abort` and the channel goes on at its parent, unchanged. Both hosts hear the end through `abandonConversion`.
   - **Memory only before `layout_ack`.** Until a side sends its `layout_ack`, its attempt is not persisted, and nothing is replayed after a reconnect.
   - **In place (Step 4a)** (`src/lightning/storage/final-conversion-attempt.ts`, `src/lightning/channel/asset-conversion-transport.ts`).
     - **The record.** Right before its `layout_ack` leaves, a side writes its attempt record: the attempt id, the peer, both roles, the quote giver, the direction, the parent, the terms, layout and plan digests, the agreement digest and the candidate key's index. It lives in a device-journal scope of its own, `conversion-attempt`, which only generation 6 reconciles and which neither the claim path nor restore counts, since nothing in it is signed. The scope alternates a record and its withdrawal, so a record is open exactly when the scope's row count is odd, and records are named by their sequence. An attempt id does not repeat through this build: the initiator draws a fresh 32-byte nonce for each attempt and folds it into the id, and the acceptor refuses a peer's id that the scope already names (see the attempt-id nonce below). A side whose record cannot be written fails the attempt with "Conversion attempt was not recorded" and sends no `layout_ack`.
     - **Quiet from `layout_ack`.** While the live attempt that wrote it holds the open record, the channel is quiet (see below).
     - **The withdrawal.** The side withdraws its record the moment it decides the attempt ends: before its own `tx_abort`, before echoing the peer's, or at the end itself for a disconnect, a destroy or the bound on the echo. Its reason is canonical: printable ASCII but `\`, every other byte written `\xNN`, at most 200 bytes, the peer's `tx_abort` data escaped from its raw bytes. At the fence each side writes one record and one withdrawal, and the channel goes on at its parent.
     - **The sweep.** The channel manager's constructor withdraws every record an earlier process left open, with "Asset conversion ended by a restart", before anything can dial or accept a peer, with or without a chain backend. When the node offers conversion, the host's `abandonConversion` hears every such record once the constructor has returned, so it may hear of an attempt from before its own start, or a second time.
     - **The bounds.** The deadline and the bound on the echo of the side's own `tx_abort` run at once, not behind a pending host call or update barrier, so an attempt ends on time.
     - **An orphan.** Nothing is signed yet, so a record that no live attempt holds never makes the channel quiet. Such an orphan is left by a withdrawal that cannot be written, by a sweep that cannot list the scope, or by a record a later read pulls in from the device after its write seemed to fail. It is withdrawn the moment it is met: at a quiet read, or when a new conversion starts or the peer's terms arrive. Its reason is the failed end's text, or "Asset conversion ended by a restart". A failure is reported once ("Asset conversion withdrawal could not be recorded: "), and only an orphan that cannot be withdrawn refuses a new conversion of the channel. The host's `abandonConversion` hears once of a record left from before the restart that the sweep could not read or list, when its orphan is first read. Any other orphan's end was already told.
   - **In place (attempt-id nonce, before Step 5)** (`src/lightning/channel/asset-conversion-transport.ts`, `src/lightning/storage/sqlite-storage.ts`).
     - **The nonce.** The initiator draws 32 bytes from the crypto provider for each attempt and sends them first in `conversion_terms`, before the terms bytes. The attempt id is `sha256('asset-conversion-attempt/v2\0' || channel id || parent txid (internal order) || u32 BE output index || terms digest || role || nonce)`, the role 0x00 when the opening's opener initiates and 0x01 when its acceptor does. The terms digest stays the digest of the terms bytes alone, so `splice_init`, the layout and every host call are unchanged in form; the nonce is not stored. The object is at most 65,568 bytes; one of 32 bytes or fewer carries no terms and is dropped.
     - **The recorded-id refusal.** The acceptor recomputes the id with the received nonce, then refuses an id that any row of the channel's `conversion-attempt` scope names with "Asset conversion attempt id was already used on this channel", before its host hears of it. A scope that does not read refuses with "Asset conversion attempt records cannot be read", and its storage error is reported once per channel per connection.
     - **The second line, kept.** The refusal of a start that repeats a withdrawn attempt too soon and the withdrawn tombstone now guard only against a repeating random source; the acceptor's refusal while its host has not answered an earlier abandon, and that hold, guard against a peer that reuses a nonce for an id this side never recorded. The told pass still withholds every untold drop of a channel with a released candidate until Step 5, although the drop's id now differs from the released attempt's.
2. **Agree on the layout.**
   - **Planners.** A conversion has a planner of its own. `planAssetSpliceBalances` (`src/lightning/channel/asset-splice-balances.ts`) refuses a candidate with no units ("Invalid candidate asset inventory") and a parent with none ("Missing parent asset inventory"). The layout's `parentRoot` is required today and checked against the parent's script.
   - **To bitcoin:** the candidate's channel output carries no asset root. The virtual transfer assigns every unit of the parent's funding asset to the agreed withdrawal outputs. For each issuance, `old funding + external asset inputs = withdrawals + change`, with nothing left in the channel.
   - **To an asset:** the parent has no root, and the candidate's channel output gets the root built from the added inputs, as a dual-funded asset opening builds it.
   - **Quiet starts here.** From the layout acknowledgement, the channel is quiet (see below), since the layout binds the state number.
   - **In place (Step 3b)** (`src/lightning/channel/asset-conversion-transport.ts`, `src/lightning/channel/asset-conversion-layout.ts`).
     - **The proposals.** Each side asks its host for a proposal (`proposeConversion`) before it allocates its key: the initiator at the peer's `stfu`, the acceptor at `splice_init`. Each sends it as its `layout` (envelope phase 0, under the conversion's own attempt id), the acceptor right after its `splice_ack` and the initiator once it takes that ack.
     - **The engine's checks.** Holding both proposals, each side has its host describe the layout (`describeConversion`), builds the layout in initiator order and checks it by itself: the negotiation against the terms, the parent and the four keys, the serials, the inputs, the output amounts, the funding output, the fee budgets, the first commitment's sum, the units against the terms, the credits by parity, the reserves with the trade rule, and to an asset the carriers. The funding feerate is also held to a floor: the local estimate less the host's `conversionFeerateMarginPerKw`, and at least 253 sat/kw. That check runs on the terms at both sides and again before each proposal.
     - **`layout_ack`.** Each side then hashes the layout, has its host prepare it (`prepareConversion`), and sends `sha256('asset-conversion-agreement/v1\0' || layout digest || plan digest)` in `layout_ack` (phase 4). Two digests that differ end the attempt ("Peers disagree on the asset conversion layout").
     - **The fence.** Since Step 4b, two equal digests no longer stop the attempt here: both sides go on to steps 3 and 4, and the fence stands after them (see step 4).
     - **The bit gate.** Bit 463 now needs the whole conversion surface (`completeAssetConversionHost`): `assetConversionVersion` 1, a margin from 0 to 100,000 sat/kw, and the six terms and planner members. A generation 6 node whose host lacks one sets neither bit.
     - **A limit.** The engine holds no per-issuance unit state for an asset parent, so to bitcoin the parent's units by holder rest on the two hosts agreeing, which the layout digest compares.
3. **Authorize the assets, then freeze the Bitcoin transaction.** As for an asset splice. Each peer verifies every input history and every output commitment, and unrelated passive assets go to owner-authorized outputs or the input is declined.
   - **In place (Step 4b)** (`src/lightning/channel/asset-conversion-transport.ts`, `src/lightning/channel/asset-conversion-signing.ts`, `src/lightning/channel/asset-conversion-layout.ts`).
     - **The phases, ours first.** After equal `layout_ack`s each side sends each object as soon as its own preconditions hold, and checks the peer's object where the asset splice checks it: its consent (`plan.consent()`, 64 bytes, subtype 99 under the conversion's attempt id), once both consents are held its authorization (`plan.authorize(consents)`, 1 byte to 4 MiB, phase 1), and once both authorizations are held the frozen funding (`plan.finalize(consents, authorizations)`) and its `final_ack` (phase 5).
     - **The frozen candidate.** The engine rebuilds the funding transaction from the layout with the splice builder, with the conversion's one asset root (the parent's to bitcoin, the candidate's to an asset), and refuses one that differs in any byte, output amount or funding index ("Frozen asset conversion disagrees with the acknowledged layout"). The `final_ack` carries `sha256('beignet/asset-conversion/final/v1\0' || layout digest || sha256(target type) || candidate txid || root or 32 zero bytes || sha256(each authorization) || proof digest)`.
     - **Memory only.** The exchange objects, the construction frames and both `commitment_signed`s live in memory. The construction runs as an asset splice's does, initiator first, and both sides send `construction_checkpoint` (phase 6) over its transaction and both last `tx_complete`s.
4. **Secure both exits and the units before funding signatures.**
   - **Commitment views.** Each peer builds the candidate's first commitment views in the new type, at the state number the layout bound and at the agreed balances:
     - to bitcoin, the plain final Taproot commitment of Step 13;
     - to an asset, the asset commitment of Step 14, with its leaves and proof templates.
   - **Host check.** Each host verifies the candidate's commitment balances against its agreement before its node signs.
   - **What each peer persists:**
     - for the candidate: the signed funding transfer, a fully enforceable local exit of the new type, the matching remote view and, to an asset, the proof templates for its outputs;
     - for the parent: the current state of the old type, which stays live.
   - **The buyer's units.** To bitcoin, the buyer's whole side of the trade is its withdrawal outputs. Its host persists the signed transfer and proof of each withdrawal it receives before its node signs funding, and the engine checks that receipt as it checks `retainSpliceExits`. Without this, a crash or a peer that withholds the proof leaves the buyer having paid bitcoin for units it cannot spend.
   - **In place (Step 4b)** (`src/lightning/channel/asset-conversion-signature-round.ts`).
     - **The views by branch.** Each side builds the parent's views in the current type and the candidate's in the target type, at the layout's state number and the terms' balances and commitment feerate, with the channel's own parameters. The host's views carry no leaves; an asset branch's leaves come from the verified evidence.
     - **The host's three members.** `signConversionExits` gives this side's exit share (phase 3), `verifyConversionExits` checks both shares and returns the evidence (only the asset branch has any; to bitcoin the parent's equals its enrolled receipt), and once both candidate `commitment_signed`s are exchanged, `retainConversionExits` persists this side's exits and, to bitcoin on the buyer's side, each withdrawal's signed transfer and proof. The engine checks the receipt's branches against its own and the withdrawal receipts against the layout. The share signs nothing new over the parent's outputs.
     - **The records.** Each side then retains both branches (`conversion-exits`). At any end, before or after it, the withdrawal writer first drops every retained candidate (`conversion-dropped`) and then withdraws the attempt record. Nothing resumes after a reconnect.
     - **Since Step 4c1** the fence is gone: once both sides retained, the attempt goes on to step 5. An attempt that ends before its release still drops its candidate and withdraws its record as above.
     - **The host.** A side that sends its own `tx_abort` tells its host through `abandonConversion` as soon as its withdrawal is on disk, with the `tx_abort` text, in a microtask after the `tx_abort` leaves. So a crash while it waits for the echo still leaves its host told. The channel stays held until the echo arrives or its bound expires (30 seconds after our candidate `commitment_signed` left, otherwise 15), and a new conversion or update meanwhile gets the in-progress text. Every other end tells the host when the attempt ends.
5. **Sign and broadcast.**
   - **Expiry.** Immediately before a peer releases its funding witness, its host checks again that the agreement has not expired, beside the existing currency check of the attempt. If it has, the peer sends `tx_abort`.
   - **The order.** The order of `tx_signatures` is fixed by role, not by contribution: the quote giver sends first. The taker then holds the complete transaction, broadcasts it at once and sends its own. Today the splice initiator, whose contribution includes the shared input, almost always sends second.
   - **The giver's timeout.** It is longer than the taker's own work before it signs: today the second sender checks that the inputs are unspent only after the first sender's `tx_signatures` arrive, retrying for about 12 seconds (`src/lightning/channel/asset-splice-signature-round.ts`), then its host signs, and a disconnect delays delivery until replay on reconnect. When the timeout passes, the giver first looks for the candidate in its mempool and on chain, and takes the taker's witness from it if it is there. Only otherwise does it treat the candidate as publishable and cancel it (below).
   - **After a witness leaves.** The expiry has no force on chain, and hosts take a late confirmation as the trade agreed.
   - **In place (Step 4c1)** (`src/lightning/channel/asset-conversion-transport.ts`, `src/lightning/channel/final-splice-funding.ts`).
     - **The giver's input.** Layout check 14 refuses a layout with no wallet input of the quote giver ("Asset conversion layout has no input from the quote giver"), in both directions, at both sides, before `layout_ack`.
     - **The giver first.** Once secured, the giver checks the agreement and the taker's wallet inputs (unspent, on the schedule of the asset splice), reserves its own inputs (`funding-reserved`), has its host sign them (`signConversionFunding`), checks the fee with each taker input priced at two 73-byte witness items, then releases the candidate (`conversion-released`, which carries its exact `tx_signatures` and the facts a replay needs) and hands the channel to a released entry in one synchronous step, and only then sends its `tx_signatures`. A taker `tx_signatures` before that fails the attempt ("Asset conversion taker signed its funding first").
     - **The taker.** It keeps the giver's packet, checks it once secured, checks the giver's inputs, signs (a zero-coin host is asked with no input and answers `[]`), assembles the candidate, releases it with the assembled transaction and hands off, then broadcasts it and sends its own `tx_signatures`. The giver records the funded candidate (`conversion-funded`) and broadcasts it too.
     - **What is sent is on disk.** Each side sends the packet read back from its committed release; a release whose scope does not read back sends nothing, and its channel is quiet and refused.
     - **Quiet for good.** From the release on, nothing withdraws, drops or tells the host, across restarts, with or without a host. A peer update, `shutdown` or splice of the channel is refused with a warning and a disconnect; a local cooperative close is refused ("This channel cannot close while its asset conversion funding is released") until Step 6 adds the cancel. Step 4c2 added the force close (below).
     - **The parent's watch.** A released candidate spending the parent is its successor, not a close.
     - **The giver's timer.** After 120 seconds with no taker packet the giver records `conversion-unanswered` and reports it; the channel stays quiet, and a later packet or the candidate on chain still records it as funded.
     - **Replay.** A giver with no funded candidate names it in its `channel_reestablish`; a released taker then sends its packet again, byte for byte, and a side that does not hold the candidate answers `tx_abort` ("Asset conversion candidate is not funded here"). A restart restores the watch and rebroadcasts a funded candidate.
     - **Adoption** (`splice_locked`, the `channel-type` record) is Step 5a's (see "Lock and recovery").
   - **In place (Step 4c2)** (`src/lightning/channel/channel-manager.ts`, `src/lightning/storage/sqlite-storage.ts`, `src/lightning/channel/asset-conversion-transport.ts`, `src/lightning/chain/chain-watcher.ts`).
     - **Two exits.** From the release on, the channel has the parent's commitment and the candidate's. An exit is asked by its funding ("Asset conversion exit needs its funding outpoint named" otherwise), and the device records the choice.
     - **The force close from either branch.** `forceClose`, the final transport's failure hook and the asset splice close hook take the exit on the funding an observed close spends (a mempool-only close of the parent does not count once the candidate is at a height or at depth), else on the observed candidate (at a height, at depth, or in the mempool with its parent at depth), else on the parent while it is observed, else the exit already recorded. With none of these, the close is refused ("Asset conversion close waits for an observed funding outpoint"), and a hook reports its refusal as an `error`. A released entry whose records do not read refuses it ("This channel cannot force close while its asset conversion records do not read"), and a read of the entry that throws refuses it with the read's own text, requesting nothing. The released entry and quiet stay.
     - **The exit follows the observed branch.** A parent exit asked while the candidate was unobserved moves to the candidate's exit on the first report that observes it, and back to the parent's on the parent's next report at a height once the candidate leaves the view. No switch runs while a confirmed close is set, nor on a candidate report in the mempool while any close is set; a candidate confirmed at a height clears a mempool-only close of the parent, since the two spend one output. A switch that throws leaves the exit as it was, and is reported once per channel and text, until a switch on that channel succeeds.
     - **The close by the candidate's type.** A commitment that spends the candidate marks the channel `FORCE_CLOSED` on either parent kind, and both sides claim their outputs by the candidate's type: a plain candidate's sweeps, an asset candidate's through the host's `recoverOutput`. A restart after a force close on the parent rebroadcasts the parent's exit and not the funded candidate (`asset-conversion-transport.ts`).
     - **The depth kept until adoption.** From the candidate's broadcast on, the channel keeps its parent's depth while the candidate is observed and no close is set, or while the only close is a mempool-only close of the parent and the candidate is confirmed: it lists as ready, `my_current_funding_locked` names the parent, and a payment, a splice start and a local cooperative close are refused as under quiet. This replaces the depth going at the broadcast. A spend of the candidate's output, or any other observed close of either branch, ends it.
     - **The anchor.** The candidate's watch never stands in for an asset parent's opening anchor: the chain watcher names the watched funding to `assetOpeningAnchor` (`chain-watcher.ts`), and no `confirmFunding` or `retractFunding` reaches the host from the candidate's watch.
     - **Told once.** A channel the startup sweep could not read, and whose first use reads it cleanly with no release, has its open record's end told to the host in that same start (`asset-conversion-transport.ts`).
     - **The recorded exit bytes.** A chosen candidate exit is committed to the wallet before the device records the choice, and kept once written, so the wallet still opens, backs up and rebroadcasts the chosen exit when the conversion records stop reading.
     - **Restore** of a channel with a released candidate stays refused ("Restore of a channel with a pending type conversion is not supported yet") until Step 7.

## While both outputs are live

**Quiet.** From the layout acknowledgement until both peers' `splice_locked` name the candidate, neither branch takes an update: no add, fee update, fulfil or fail. Quiet ends only:
- at adoption, once the host confirmed the adopted candidate (`conversion-confirmed`, Step 5a): the record alone does not end it;
- when the attempt is aborted before any funding witness has left;
- when a conflict cancels the candidate (below);
- when the parent is closed unilaterally.

There is no cooperative close during quiet. Before a witness leaves, the attempt is aborted instead.

Updates would be unsafe for three reasons:
- the two branches hold different balances, so the asset splice rule of updates "within the intersection of all live views" does not apply;
- an update would need one batch to sign commitments of two types;
- a payment one branch could carry may be impossible on the other.

Today both kinds of splice take updates before adoption:
- `assetUpdateHeight` (`src/lightning/channel/channel-manager.ts`) releases asset updates once a single pending candidate is mined at current inclusion;
- a plain final splice takes updates while its funded candidate waits for its locks. `finalSpliceQuiescent` holds them only before funding, during a replacement, while an abort is echoed or its inputs are unreleased, and from the second lock to adoption.

A conversion keeps one persisted quiet flag that both consult. Inbound asset updates already park (`src/lightning/channel/asset-splice-update-transport.ts`). A payment asked for meanwhile is refused with a reason a host can show, so a wallet can say a switch is under way.

**In place (Step 4a).** The persisted flag is the side's open attempt record, held by its live attempt. While both hold, the node refuses with "A conversion of this channel is in progress" every local update of a plain parent (add, fee update, fulfil and fail), every change kind of an asset parent, and a plain or asset splice start. A new conversion of the channel is refused while the attempt is live, and with "Another conversion of this channel is in progress" while an orphan record cannot be withdrawn, and so are the peer's terms. A peer's update during quiet is not refused: it ends the attempt, whose withdrawal is on disk before the update is delivered. No funding witness leaves in this build, so quiet always ends at the withdrawal. Since Step 4b quiet lasts through signing as well, up to the fence, under a deadline armed again at the agreement.

**Cancelling.** Any peer that added an input of its own can double-spend it before the candidate confirms, even with the candidate in the mempool:
- to an asset, the seller's asset inputs;
- in either direction, the fee payer's bitcoin inputs.

The design makes cancellation clean rather than trying to forbid it:
- **The revert.** A conversion takes the conflicted-splice revert of [Depth-locked splices](SPLICE-LOCK-DEPTH.md) section 2 (`splice_conflict`, `splice_conflict_ack`). Once both peers have each verified, on their own chain view, a conflict 6 blocks deep (`SPLICE_CONFLICT_DEPTH`) with no confirmed candidate, the channel returns to the parent and quiet ends. This is simple here, since neither branch took an update. Today the revert exists only for legacy channels.
- **The giver can always cancel.** The quote giver contributes at least one input of its own, so it can cancel by double-spending that input, never by having to close the channel. That bounds the taker's option to hold the complete transaction once the cancel confirms. If the taker has already broadcast, the cancel has to pay more than the candidate's whole fee to replace it.
- **The giver's own option.** It cuts both ways: until the candidate confirms, the giver can cancel after the price moves, at the cost of a double-spend that outbids the candidate. The engine cannot stop a wallet from spending its own coin. A taker's host prices that option, and the feerate floor keeps the window to about a block while fees hold.
- **What the taker risks.** A giver that cancels costs the taker the trade, not its balance: the parent stands with the old figures.
- **Only before adoption.** A revert is refused once the candidate is adopted, as that extension refuses one for a splice that is locked or confirmed. A reorganisation deeper than the lock depth that returns an adopted candidate to the mempool, followed by a double-spend, leaves both peers with only revoked commitments of the parent. Recovery then needs a fresh parent state that both peers sign. The floor of three confirmations narrows this, but does not remove it.
- **After a revert.** The candidate's exit data and watch are kept, and its claim builder reads the same secret store. As that extension says, a reorganisation deeper than 6 blocks that undoes the conflict can let the candidate confirm after the parent's next update has revoked the state they share.
  - **What settles.** Only the withdrawal outputs and asset inputs settle at the trade's figures. Neither peer then holds an unrevoked commitment on the candidate, and HTLCs added on the parent after the revert have no output there.
  - **What the kept data does.** It lets a peer punish the other's publication of a revoked candidate commitment.
  - **What recovers the balances.** A cooperative close, or a fresh candidate state that both peers sign, as that extension says for this case.

**Fees and a slow candidate**
- **The floor.** The funding feerate is at least each engine's own estimate.
- **Replacement.** An asset splice's replacement rules hold: only the quiescence initiator proposes one, while quiescent. A fee payer that is not the initiator first opens a new quiescence handshake as initiator, since the conversion's quiet is not BOLT quiescence. A conversion's replacement may only raise the fee, funded by the fee payer, and keeps every trade figure, recipient, allocation and the giver's cancel input. Any other replacement is declined. The revert treats every signed candidate as one splice, and quiet ends only when all of them are conflicted.
- **What the other peer can do.** It can raise the fee only by CPFP through a commitment of the new channel and its anchor, which means closing that channel. Its other choice is to wait.

## Lock and recovery

**At lock.** Each peer verifies the candidate's inclusion, its depth and, to an asset, its proofs before it sends `splice_locked`. Adopt only when both locks name the same txid on the local accepted chain.

Adoption is one journal event, in one scope: the current-type record. A journal append extends one scope's hash chain and claims its slot in the signer's database first (`src/lightning/storage/final-device-journal.ts`), and `appendAssetSpliceEvent` refuses to run inside an outer transaction. So the rest is derived from that event, again on every replay:
- to an asset, the new asset state is installed and the confirmed proofs imported;
- to bitcoin, the buyer's withdrawal receipts are confirmed.

- **In place (Step 5a)** (`src/lightning/channel/asset-conversion-lock.ts`, `src/lightning/channel/asset-conversion-transport.ts`, `src/lightning/channel/channel-manager.ts`, `src/lightning/storage/sqlite-storage.ts`, `src/lightning/storage/final-conversion-exits.ts`, `src/lightning/chain/chain-watcher.ts`).
  - **The release keeps two more facts.** The peer's candidate `commitment_signed` (`peerCommit`, the plain seed's `local.signed`) and the released attempt's id (`attempt`), checked by the release writer.
  - **The lock.** One `ConversionLockCoordinator` entry per released, unconfirmed candidate runs `AssetSpliceLock` over `conversion-lock` rows of the `conversion` scope. The chain watcher's conversion case proves the candidate's inclusion (regtest headers, within 2,016 of the tip); at the terms' `lockDepth` the host's `verifyConversionFunding` and a dry run of the record writer's checks come before our `local`, then our `splice_locked`. No lock while an exit is requested or a close is observed, other than a mempool-only parent close the confirmed candidate supersedes. The peer's lock, by `splice_locked` or by TLV 5 naming the candidate, writes `peer` in the routing turn; any other `splice_locked` of a released channel is dropped silently.
  - **The adoption** is the `channel-type` record, built from disk by `conversionTypeInput` and written at the second lock. From it, on every start until each is on disk: the attempt record's close ("Asset conversion adopted", no drop, no host told), the host's `confirmConversionFunding` and `conversion-confirmed`, then the told pass for drops under other attempt ids.
  - **Until the confirmation** the channel stays quiet: local updates get the in-progress text, and once the peer's lock is in, its updates and commitments are parked (at most 16 per connection) and replayed in order at the confirmation. Our TLV 5 names the candidate only while the peer has not locked, or once confirmed. A reestablish across the mixed state (one side adopted) reads the other side's TLV 5 and nonces on its own funding, until a commitment round in the new type completes. A connection whose reestablish was handled before our record exchanged its nonces in the parent's type: at our confirmation its parked messages are dropped, and it reconnects once, with no warning, reporting "Asset conversion reconnects to exchange the new type's nonces"; the next reestablish renews both sides' nonces on the record's funding. The chain watcher never waits on the host's verify: a close of the candidate is seen while the host is out.
  - **After it** the record's funding is the channel's: its depth counts from the lock depth, payments run in the new type, a force close is claimed by the new type, and a restart watches the record's funding. A reorganisation of an adopted, unconfirmed candidate writes `reconcile` and is reported ("Asset conversion funding left the chain after adoption"); since Step 5b the same holds after the confirmation, and the host retracts (below).
- **In place (Step 5b)** (`src/lightning/channel/asset-conversion-lock.ts`, `src/lightning/channel/asset-conversion-transport.ts`, `src/lightning/channel/channel-manager.ts`, `src/lightning/storage/sqlite-storage.ts`, `src/lightning/storage/final-conversion-exits.ts`, `src/lightning/chain/chain-watcher.ts`).
  - **Lineage spends.** A spend of one of the channel's fundings by the next funding on the latest record's ancestor chain (an adopted plain splice, an asset splice, or a record's funding) is not a close: the chain watcher takes it as the expected spender once the asset splice and conversion successor tests have said no, and `handleFundingSpent` records no close for it (`fundingLineageSpend`). A sibling that was never adopted still closes the channel when it spends a funding.
  - **The parent's watch on every start.** A recorded channel watches every earlier funding at the opening's depth on every start, for each parent kind: plain splice candidates (not aborted ones), asset splice candidates, earlier records' fundings and undropped conversion candidates, so a commitment on any of them, current or revoked, reaches the claims by its branch; a plain era is claimed from its ledger rows, so a plain splice adopted with no commitment round in its era has none to claim from yet (Step 5c). Since Step 5c1 a plain parent's commitment that the rows do not hold is claimed from the retained parent of a conversion over it, through the same secret lookup, so the peer's commitment at a conversion's state number on a spliced parent is claimed. The opening's funding transaction is no longer rebroadcast at a start once a record exists.
  - **The reorganisation check.** The lock entry lives past the confirmation and is registered again from disk at each start, before the record funding's watch, so a reorganisation that moves or removes the adopted candidate is observed before or after the host's confirmation. A confirmed entry otherwise does nothing: no host call, no `splice_locked`, no parking. `reconcile` needs positive evidence: the chain watcher's tip goes with each observation; a tip below the highest seen, or an anchor on our lock block with fewer than `lockDepth` confirmations, writes nothing; an anchor on another block writes it at once; an absence counts only at a tip above the last observation that found the funding on our lock block, and writes it only at a second counted absence at a higher tip, with no good anchor between. After a start the tip our own lock saw is both the highest tip and that last sighting. One `reconcile` may follow `conversion-confirmed`, and nothing after it.
  - **The hold.** Once the journal holds `reconcile` after the adoption the channel is held for good, read from disk, so a restart keeps it, and an unreadable conversion scope holds it too. Local updates, splice starts and the cooperative close get "Asset conversion funding left the chain after adoption". The peer's updates, commitments, splice and closing messages are refused before the transports read them, with that text in a warning once per connection and a disconnect at most once per process, so a peer message never fails the channel. An asset record reads as an asset splice reconciliation. The listing is `ERRORED`, with its balances and no usable HTLC, until a close is seen or an exit requested. A force close stays open on the record's exit. A refused `update_fulfill_htlc` on a plain record still records its preimage and settles upstream when its id names an HTLC we offered whose hash it matches; a refused `revoke_and_ack` is not taken, since the peer's unrevoked commitment stays a valid close.
  - **The host's retraction.** On `reconcile` the report goes once, the candidate as this side holds it signed (the taker's assembled candidate, the giver's `conversion-funded`) is rebroadcast once per process and at a start, and the host's `retractConversionFunding` (member 13, which bit 463 needs) drops what `confirmConversionFunding` imported for our lock block, once per block per process, after any confirmation of that block still in flight, off the lock's chain; a throw is reported ("Asset conversion host retract failed: ") and asked again at the next observation.
  - **Reestablish.** Once a record adopts the candidate, our reestablish names no `next_funding_txid`, and the peer's naming it is taken and answered with nothing (no `tx_signatures`, no `tx_abort`); its nonce entry, the record funding's, stays. A retransmit request naming it is still refused. Step 5a's mixed-window bound stays: after a commitment round in the new type, a TLV 5 naming the parent reaches the validators unchanged.
  - **Asset markers.** A channel converted to an asset holds one collateral marker for its record's funding, made at the confirmation and at each start and funded from that funding's reports, so it counts in `assetChannelSats` while open and leaves `assetChannelClosingSats` once its force close's payout is spent, as an asset opening does. A record to plain drops the marker; the old asset era's commitments are still claimed by its asset type.
  - **The inclusion window.** The reorganisation check ends once the record's funding is deeper than the inclusion lookup's 2,016 headers below the tip, where it cannot run: the entry retires with no report, at runtime or at a start. A reconciled entry never retires, so its host retraction keeps being asked and a start still rebroadcasts its candidate. Every watch, exit and remedy stays, and a hold already on disk stays.
- **In place (Step 5c2a)** (`src/lightning/storage/sqlite-storage.ts`, `src/lightning/channel/channel-manager.ts`, `src/lightning/channel/final-opening-transport.ts`, `src/lightning/channel/final-splice-session.ts`, `src/lightning/storage/final-channel-updates.ts`). A converted channel whose current type is plain splices in and out, and converts again over its splices.
  - **Eras.** Each record starts an era: era 0 is the opening's, era k is record k's. A plain splice attempt belongs to the era whose root funding (the opening's, or record k's) is its `intent.parent`, or whose adopted attempt's funding is, so an aborted attempt with no candidate is placed too. One helper places them, and every reader of the attempts uses it: the live attempts are the current era's, a past era's claim reader takes that era's own, and a first record's parent is the opening or an era 0 splice. Before, a record hid every attempt, and an earlier era's attempts must stay hidden: their views would not conserve the record's capacity.
  - **Plain splices on a plain record.** The session opens for a plain current type and refuses an asset one ("Final splice requires a plain final channel"). It builds and signs each commitment in the record's type, which the ledger snapshot carries, not in the opening candidate's. Reestablish opens the session for a plain record, so the peer's lock of a funded in-era child is taken; the peer may still name the record's funding or any released attempt of the era. Our TLV 5 names the era's adopted splice ahead of the record's funding.
  - **The live funding.** An era's live funding is its latest adopted plain splice, else its root, and one function computes it: `loadFinalActiveFunding` (none while an era attempt is pending), `loadFinalChannelType().funding`, the conversion's parent and the record writer's parent rule read it, and the record reader accepts record k+1's parent only when it equals era k's live funding. A later conversion therefore spends the child, and its record's parent is the child. A record's spend of the child, and the child's spend of the record's funding, are lineage, walked back from the live funding. The listing shows the child's funding and capacity. The exit choice keys on the current type: a plain record takes the plain rule, the selected view's exit first, so a force close before any chain report takes the child's exit.
  - **Depth by the funding's own type.** A plain record's era with an adopted splice or a released candidate reads its depth as era 0 reads the opening's: while the candidate is pending, our lock, the candidate's parent at depth or either watch counts and clears an observed close; once a splice is adopted, only its own watch does, since the watcher forgets the record's funding once the child spends it. An era with no splice, or only aborted attempts, keeps the record's path. A plain funding drives the plain gate whatever the current kind (`plainFundingDepth`), which also gives the splice transport its depth evidence when a plain record lands on an asset opening; a release's parent takes the gate of its own type, so an in-era plain splice of an asset opening's plain record takes the plain gate.
  - **The close of a recorded channel.** The asset branch of `handleFundingSpent` is the opening era's only: any recorded channel takes the plain branch, so the peer's commitment on an asset record's funding over an asset opening is now a force close, and an era 0 asset splice's spend of the opening reported after a restart is not.
  - **Limits.** An asset splice on an asset record stayed refused with Step 2a's text until Step 5c2b1 (below), which keeps that text for a plain record. Restore stays refused (Step 7), and so do a splice's cancel and replacement (Step 6).
- **In place (Step 5c2b1)** (`src/lightning/storage/sqlite-storage.ts`, `src/lightning/channel/channel-manager.ts`, `src/lightning/channel/asset-splice-transport.ts`, `src/lightning/channel/asset-splice-signature-round.ts`, `src/lightning/channel/asset-splice-confirmation.ts`, `src/lightning/chain/asset-splice-output-view.ts`). A converted channel whose current type is asset splices assets in and out, on either opening, at any secured state of its era: since Step 5c2b2 at its seed too, right after the conversion with no payment or fee update first.
  - **The asset era rule.** An asset splice belongs to the era whose root funding (the opening's, or record k's) its parent chain starts at: a begin and a funding receipt are in the era when their parent is the root or a candidate the era already holds, and the lock and import rows follow their receipt's digest. One helper places them, read behind the asset splice wallet only, and every reader of the scope uses it: the record's funding info (active, pending, adopted, reconciliation and closing), the era's live funding, the update members, the busy state, the transport's begins, the coordinator's entries, the claim views and a first record's parents (era 0's chain from the opening). Era 0 keeps the whole scope while no record exists.
  - **The record's era.** The record's member stands in as the active funding until an in-era splice is imported; it names one funding as parent and candidate, so the transport never reads it as an adoption. An in-era candidate the peers adopted but the wallet has not imported is still pending. The live funding follows the imported child: the active funding is none while the child is pending, `loadFinalChannelType().funding` names the record's funding until the import, and the child after it, and a later conversion's parent is the child. The listing shows the era: `SPLICING` with the pending child, then the child's funding and capacity with the record's funding as the previous and locked funding.
  - **The seed (Step 5c2b2).** An asset record at its own state N, its seed, splices as after a round: Step 5c2b1's seed refusal is gone, and a plain record keeps Step 2a's text at our start, at the peer's STFU and in the signature round and the proof retention. A splice binds the committed state, so while round N + 1 is secured and not yet acknowledged a start gets "An asset commitment update is still in progress", and after it the splice binds N + 1.
    - **No digest at a seed of 0.** At a record's seed of 0 the splice binds state 0 and no prior digest, as at an opening's state 0, and its receipt carries none. The readers of state 0 take the seed at 0 so, keyed on the era's seed height: the funding check before the release, the round's freshness check, the update members, the claim views of a commitment on the child at that state (live and as a past era) and the proof retention, which still checks the parent against the seed's members at the seed's feerate. The record keeps its seed's digest, which a conversion over the seed, the first update round after the record and the claim views of the record's own commitments still bind. At a seed of N >= 1 the splice binds the seed's digest, as a round's.
    - **No parent HTLC signatures at a seed member.** At a seed of N >= 1 the parent the conversion created holds the conversion's commitment transactions, not `commitment_signed` wires, and no HTLC: the host returns no `htlcSignatures` for it, and any value, the empty string too, is refused ("Asset splice parent from a conversion has no HTLC signatures"). The candidate's stay required. A parent that is an earlier splice's child at the seed has its splice's record, as after any round. At state 0 none are checked, as for an opening.
    - **The first round after the record** takes the seed's nonce for the record's member, found by its outpoint wherever the outpoint order puts it, and an in-era splice's, pending or adopted, from its construction, so it signs the record's funding and a pending child, or an adopted child alone.
    - **Exits.** At the seed the exits are the record's funding and its in-era splices at the seed's state, pending or adopted; with the record's funding forgotten, a force close takes the child's exit.
  - **Gates, reservations and the round.** The record's funding is available once its conversion is confirmed and its funding at the lock depth, the update height's rule; an adopted child, through the coordinator. An in-era begin counts toward the transport's cap, expires at its HTLC deadline, holds a conversion off while it is negotiating (on a plain opening too), and is read again at a reconnect; the HTLC deadline sweep reads no begin for a plain current type, which has none (Step 5c2b2). Its wallet inputs are reserved node-wide. The signature round and the proof retention build and sign in the record's type, with the opening's evidence root only when the opening has one.
  - **Updates, lock and depth.** Every round signs the era's live output, and both outputs while a candidate is pending. The coordinator registers the record era's splices at a start and after a funding, and drops an earlier era's entries at a record's adoption, as a start does. The update height and the asset gate follow an imported child by era 0's rule (its depth, the coordinator's inclusion and its availability); as in era 0, both are off while an adopted child awaits its import or under the era's own `reconcile`, and the record's own depth holds while the era has neither and no child is adopted. A restart watches the era's candidates at their receipts' depth. The record's collateral marker moves to the adopted child, so the child's report clears a mempool-only close, also while a later conversion over the child is released; a release's asset parent takes the asset gate on either opening.
  - **Close and claims.** Our own pending in-era candidate's spend of the record's funding is no close, by the coordinator or by the era's pending list; an adopted child's spend is lineage. A close of an asset current type records what it spends, so the coordinator stops verifying a candidate a close spent. A commitment on an in-era child at the splice's own state is matched by its receipt, which names the splice and no round: the peer's revoked one is punished on every value output and the peer's current one and our own are claimed, live and as a past era. Our own commitment's HTLC pending at the splice's state is claimed with the peer's signatures from the splice's frame live only: a later conversion needs a channel with no HTLC, so the round that settles it revokes that commitment first. With no round since an adoption, the exit spends the child.
  - **Limits.** The engine's tests use a host that reads the engine's own store: a real host must find a conversion-created parent's root, proofs, leaves and branch in its own conversion results, accept a prior digest it never saw, and return no HTLC signatures for that parent at the seed, before an app uses asset splices on a converted channel. Restore stays refused (Step 7), and so do a splice's cancel and replacement (Step 6).

The old type's state is **not** dropped at adoption.

**Until the reorg window closes**, at `IRREVOCABLE_DEPTH` (100 blocks, `src/lightning/chain/types.ts`) past adoption, and after it: nothing is pruned, as today's splices keep theirs. Each peer keeps for the parent, for good:
- the old type's evidence, proofs, exit data, ledgers and watches;
- every remedy of a revoked parent commitment, including its HTLC penalty claims;
- on its host, the proofs and payout locators that the host's `recoverOutput` (called from `src/lightning/chain/asset-opening-claims.ts`) and `confirmAssetPayout` (`src/lightning/chain/asset-payout-receipt.ts`) need for an asset parent.

After every restart the parent's watch is armed again, with every earlier funding's, from the channel's funding list rather than from `AssetSpliceConfirmationCoordinator.restore` (`src/lightning/channel/asset-splice-confirmation.ts`), which skips a recorded channel. A reorganisation after adoption holds the channel for good, as an asset splice's reconciliation does: there is no path back to updates, and a force close on the record's exits stays open.

**Revocation secrets cross the type change**
- **Numbering continues.** Commitment numbers and per-commitment points continue: same seed, and the obscured number from the opening's basepoints.
- **The ledgers do not continue today:**
  - the plain ledger starts at height 0 from the opening and enforces the BOLT 3 shachain buckets ("Missing preceding revocation secret", `src/lightning/storage/final-channel-updates.ts`);
  - the asset ledger expects the prior state's point (`src/lightning/channel/asset-splice-update-batch.ts`).
- **The rule.** The new type's ledger is seeded at the conversion's state number with the peer's current and next points and every secret the old ledger holds.
- **One store.** The peer's secrets are read through one store: one reader over each type's ledger and the records' shachains, looked up per height and read by both claim builders. Each secret stays only where its own ledger records it; there is no second record of it. A plain revocation then also punishes an asset commitment of the parent published after a reorganisation, and the reverse.
- **Today.** Plain claims read secrets from `loadFinalResolutionStates`, and asset claims look for them only at the asset journal's `peer-revoke` stage (`src/lightning/chain/asset-splice-output-view.ts`).

**Claiming by branch**
- **The watcher.** It has one hook, which receives the spending transaction.
- **The claim builders.** They match the branch by prevout and txid, as `matchedAssetPayoutViews` (`src/lightning/chain/asset-splice-output-view.ts`) does today. Then they build the claims of that branch's recorded type:
  - the parent's commitments, current or revoked, by the old type's claims;
  - the candidate's first commitment, which is never revoked before lock, by the new type's.
- **Asset-only reporting.** Today the asset builder marks every balance output as an asset balance (`assetOpeningOutputClaims`), and that drives the payout and collateral reporting. A plain branch must not trigger either.
- **Per-branch views.** `IAssetSpliceExitBranch` (`src/lightning/storage/asset-splice-exit-proofs.ts`) requires a `fundingRoot`, `fundingProofs` and asset proofs on both branches, and `spliceRecoveryView` (`src/lightning/storage/asset-splice-recovery.ts`) uses one opening type and root. In a generation 6 wallet, each branch records its type, a plain branch has no root or proofs, and the recovery view is built per branch. Conversion exits, with recovery views and claims per branch, are in place, and Step 4 writes them.

## Restart and backups

**Restart.** As for an asset splice, persist these before the messages that depend on them:
- the manifests, signed transactions and proof material;
- both types' exits and the buyer's withdrawal receipts;
- the quiet flag, the locks and the outbound messages.

Then reconcile the full set of live outpoints on reestablish.

**Backups**
- **What does not apply.** Static channel backups and recovery capsules never cover final wallets (`requireLegacyWallet` in `src/lightning/node/lightning-node.ts` and `src/lightning/recovery/capsule.ts`), and a conversion changes nothing there.
- **What `beignet restore asset-channel` does today.** It needs a funded opening with asset evidence, and it authenticates only the opening and the asset splice journal prefix.
- **What a generation 6 wallet needs instead.** A restore that rebuilds each branch by its recorded type, and authenticates the stream that holds the new type's updates and the current-type record, with signing authority on the enrolled original device. It also restores the host's payout locators and, to bitcoin, the buyer's withdrawal receipts.
- **Which channels it covers.** A plain channel of such a wallet, a channel with a pending conversion in either direction, and a converted channel together with its parent's remedies through the reorg window.

## Checks before enabling the feature

Acceptance cases, each in both directions:
- **Shapes:**
  - a conversion with each peer as initiator;
  - one with each peer as quote giver;
  - one with each peer paying the fee;
  - one at the smallest balances that meet reserve and carrier.
- **Refusals before any signature:**
  - a host that declines the terms;
  - terms that differ by one unit or one sat;
  - an expired agreement at the final check;
  - a target type, alias bit, dust limit or HTLC limit that differs from what was bound;
  - a feerate below the estimate;
  - a pending HTLC of either kind;
  - a peer of generation 4 or 5;
  - a `splice_init` carrying the target type on a legacy or plain final splice path.
- **Interruptions:**
  - a disconnect, and a SIGKILL, on either side of each signature, with exact replay after restart;
  - a giver that never receives the taker's `tx_signatures`;
  - a taker that never broadcasts;
  - a crash of the buyer between the withdrawal receipt and its funding signature.
- **Cancellation and replacement:**
  - a double-spend of the giver's input, with the revert at 6 blocks on both chain views;
  - after a revert and a parent update, a reorganisation that lets the candidate confirm: the withdrawals and asset inputs settle, a revoked candidate commitment published by either peer is punished, and the balances are recovered by a cooperative close or a fresh candidate state;
  - a revert refused after adoption;
  - a giver whose timeout passes while the candidate is already in its mempool, which takes the taker's witness and does not cancel;
  - a fee-only replacement by the payer;
  - a candidate dropped from the mempool.
- **Reorganisations:**
  - a candidate mined and reorged out below lock depth;
  - one mined in a separate run after the parent's close.
- **Chain exits.** On each funding output before lock, each peer publishes:
  - its current commitment;
  - a revoked commitment of the parent, with HTLCs.

  The defender claims everything by the right type's rules.
- **After adoption:**
  - a unilateral close and a revoked commitment of the new type on the candidate's output;
  - a restart, which re-arms the parent's watch;
  - updates of the new type with revocations, then a reorganisation deeper than lock depth in which the peer publishes a revoked parent commitment that the new type's revocation covers. It must be punished.
- **Restore:**
  - from backups taken before the conversion, while it is pending in each direction, and after adoption and new-type updates, followed by a deep reorganisation;
  - payments, a further asset splice after a conversion to an asset, and a cooperative close.

In every case, compare the actual outpoints, the per-issuance receipts and the spendable balances of both peers against the agreed terms.

## Decisions

The owner settled the two questions the review left open:
1. **Who sends `tx_signatures` first.** The quote giver, so a user never depends on a primary to publish. A primary serving many wallets then carries the taker's option to hold the complete transaction, bounded by its own cancel, and the taker carries the giver's option to cancel until confirmation, priced by its host.
2. **Moving an existing generation 5 wallet to generation 6.** No. A generation 6 wallet is a new wallet, as for every earlier generation.

The underlying protocols are those of [asset splicing](ASSET-SPLICING.md), [BOLT 2, channel splicing](https://github.com/lightning/bolts/blob/master/02-peer-protocol.md#channel-splicing) and [Depth-locked splices](SPLICE-LOCK-DEPTH.md).
