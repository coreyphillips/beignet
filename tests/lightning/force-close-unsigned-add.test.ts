/**
 * An offered add the peer has not signed into a local commitment of ours
 * (issue #643).
 *
 * The peer's revoke_and_ack for our commitment_signed sets addRemoteCommitted
 * one message BEFORE its own commitment_signed reaches us. Inside that gap the
 * peer holds the add on its commitment while the signature we store still
 * covers a commitment without it. A force close rebuilds what the STORED
 * signature covers, so admitting the add on addRemoteCommitted alone broadcasts
 * a transaction that signature does not verify: the funding witness is invalid,
 * nothing confirms, and the expiry backstop takes that close by itself.
 *
 * A row persisted before the flag existed cannot say which side of that gap it
 * is on, so the close verifies its rebuild against the stored signature and
 * refuses what nothing covers (issue #657).
 */

import { expect } from 'chai';
import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { INodeConfig } from '../../src/lightning/node/types';
import { Network } from '../../src/lightning/invoice/types';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG,
	HtlcState,
	IHtlcEntry,
	isAnchorChannel,
	isTaprootChannel
} from '../../src/lightning/channel/types';
import { createFundingScript } from '../../src/lightning/script/funding';
import { createTaprootFundingScript } from '../../src/lightning/script/funding-taproot';
import {
	taprootHtlcLeafSighash,
	verifyTaprootHtlcLeaf
} from '../../src/lightning/script/htlc-taproot';
import { taprootCommitmentSighash } from '../../src/lightning/channel/commitment-musig';
import {
	buildLocalCommitment,
	deriveCommitmentKeys
} from '../../src/lightning/channel/commitment-builder';
import {
	classifyOutputs,
	resolveOurCommitmentOutputs
} from '../../src/lightning/chain/output-resolver';
import { ChainMonitor } from '../../src/lightning/chain/chain-monitor';
import {
	ChainActionType,
	CommitmentType,
	ITrackedOutput,
	OutputStatus,
	OutputType
} from '../../src/lightning/chain/types';
import type { IChannelState } from '../../src/lightning/channel/channel-state';
import {
	deserializeChainMonitorState,
	serializeChainMonitorState
} from '../../src/lightning/storage/serialization';
import { generateFromSeed, MAX_INDEX } from '../../src/lightning/keys/shachain';
import {
	IChannelBasepoints,
	perCommitmentPointFromSecret
} from '../../src/lightning/keys/derivation';
import { getPublicKey, verify } from '../../src/lightning/crypto/ecdh';
import { MessageType } from '../../src/lightning/message/types';
import { seedKey } from './helpers/real-signing';
import { writableState } from './helpers/writable-state';

// ─── Node plumbing (model: errored-channel-backstops.test.ts) ───

function makeSeed(id: number): Buffer {
	return crypto
		.createHash('sha256')
		.update(Buffer.from(`unsigned-add-${id}`))
		.digest();
}

function makeBasepoints(seed: Buffer): IChannelBasepoints {
	const keys: Buffer[] = [];
	for (let i = 0; i < 5; i++) {
		keys.push(
			crypto
				.createHash('sha256')
				.update(seed)
				.update(Buffer.from([i]))
				.digest()
		);
	}
	return {
		fundingPubkey: getPublicKey(keys[0]),
		revocationBasepoint: getPublicKey(keys[1]),
		paymentBasepoint: getPublicKey(keys[2]),
		delayedPaymentBasepoint: getPublicKey(keys[3]),
		htlcBasepoint: getPublicKey(keys[4]),
		firstPerCommitmentPoint: Buffer.alloc(33)
	};
}

function makeNodeConfig(seedId: number, taproot = false): INodeConfig {
	const seed = makeSeed(seedId);
	return {
		preferTaproot: taproot,
		nodePrivateKey: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from('node-identity'))
			.digest(),
		network: Network.REGTEST,
		channelConfig: { ...DEFAULT_CHANNEL_CONFIG },
		channelBasepoints: makeBasepoints(seed),
		perCommitmentSeed: makeSeed(seedId + 100),
		fundingPrivkey: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([0]))
			.digest(),
		htlcBasepointSecret: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([4]))
			.digest()
	};
}

function createNode(seedId: number, taproot = false): LightningNode {
	const node = new LightningNode(makeNodeConfig(seedId, taproot));
	return node;
}

interface IFilter {
	allow: (from: string, type: number) => boolean;
	/** Runs once the message has been handled, to act mid-round. */
	after?: (from: string, type: number) => void;
}

function wire(a: LightningNode, b: LightningNode, filter: IFilter): void {
	const route = (from: LightningNode, to: LightningNode): void => {
		from.on('message:outbound', (pk: string, t: number, p: Buffer) => {
			if (pk !== to.getNodeId()) return;
			if (!filter.allow(from.getNodeId(), t)) return;
			to.handlePeerMessage(from.getNodeId(), t, p);
			filter.after?.(from.getNodeId(), t);
		});
	};
	route(a, b);
	route(b, a);
}

function openReadyChannel(a: LightningNode, b: LightningNode): Buffer {
	const channel = a.openChannel(b.getNodeId(), 1_000_000n);
	const channelId = a.createFunding(
		channel,
		crypto.randomBytes(32),
		0,
		crypto.randomBytes(64)
	)!;
	a.handleFundingConfirmed(channelId);
	b.handleFundingConfirmed(channelId);
	return channelId;
}

const HEIGHT = 800_000;
const EXPIRY = HEIGHT + 100;
const HTLC_MSAT = 50_000_000n;
const HTLC_SATS = HTLC_MSAT / 1000n;
/** A second add, at an amount that tells its output apart from the first. */
const SECOND_MSAT = 60_000_000n;
const SECOND_SATS = SECOND_MSAT / 1000n;
/** LightningNode.OFFERED_HTLC_FORCE_CLOSE_GRACE_BLOCKS. */
const GRACE = 6;

interface IStall {
	alice: LightningNode;
	bob: LightningNode;
	channelId: Buffer;
	entry: IHtlcEntry;
	events: string[];
	broadcasts: Buffer[];
	destroy: () => void;
}

/**
 * Alice offers an HTLC and Bob stops answering.
 *
 * `signsTheAdd: false` drops Bob's commitment_signed from the start, so his
 * revoke_and_ack lands (the add may no longer be rolled back) while no local
 * commitment of Alice's was ever signed carrying it. Otherwise the round
 * completes normally and the HTLC simply sits there unresolved.
 */
function stalledAdd(
	seedBase: number,
	opts: { signsTheAdd?: boolean; preimage?: Buffer; taproot?: boolean } = {}
): IStall {
	const signsTheAdd = opts.signsTheAdd !== false;
	const alice = createNode(seedBase, opts.taproot);
	const bob = createNode(seedBase + 1, opts.taproot);
	const filter: IFilter = { allow: () => true };
	wire(alice, bob, filter);
	const channelId = openReadyChannel(alice, bob);
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const a = alice as any;
	a.currentBlockHeight = HEIGHT;

	const events: string[] = [];
	alice.on('node:error', (err: { code: string }) => events.push(err.code));
	const broadcasts: Buffer[] = [];
	alice
		.getChannelManager()
		.on('broadcast:tx', (tx: Buffer) => broadcasts.push(tx));

	const bobId = bob.getNodeId();
	let failSeen = false;
	filter.allow = (from: string, type: number): boolean => {
		if (from !== bobId) return true;
		if (!signsTheAdd) return type !== MessageType.COMMITMENT_SIGNED;
		// The add round completes, and Bob then fails an HTLC whose onion he
		// cannot read. Drop that removal and everything after it, so the add is
		// left signed in and unresolved: an ordinary stall.
		if (type === MessageType.UPDATE_FAIL_MALFORMED_HTLC) failSeen = true;
		return !failSeen;
	};

	const paymentHash = opts.preimage
		? crypto.createHash('sha256').update(opts.preimage).digest()
		: crypto.randomBytes(32);
	alice
		.getChannelManager()
		.addHtlc(channelId, HTLC_MSAT, paymentHash, EXPIRY, Buffer.alloc(1366));

	const entry = alice
		.getChannelManager()
		.getChannel(channelId)!
		.getFullState()
		.htlcs.get('offered-0')!;
	expect(entry, 'the offered entry exists').to.not.equal(undefined);
	expect(entry.addRemoteCommitted, 'the peer revoked for the add').to.equal(
		true
	);
	expect(entry.addRemoteSigned, 'whether the peer signed it in').to.equal(
		signsTheAdd
	);

	return {
		alice,
		bob,
		channelId,
		entry,
		events,
		broadcasts,
		destroy: (): void => {
			alice.destroy();
			bob.destroy();
		}
	};
}

/** The commitment the channel would broadcast, as force-close bytes. */
function plannedCommitment(
	node: LightningNode,
	channelId: Buffer
): bitcoin.Transaction {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const manager = node.getChannelManager() as any;
	const channel = manager.getChannel(channelId);
	const plan = channel.prepareForceClose(manager.signerFor(channel, true));
	expect(plan.ok, plan.error).to.equal(true);
	return bitcoin.Transaction.fromBuffer(plan.commitmentTx);
}

/** Whether the stored remote signature covers the given commitment. */
function peerSigned(
	node: LightningNode,
	channelId: Buffer,
	tx: bitcoin.Transaction
): boolean {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const manager = node.getChannelManager() as any;
	const channel = manager.getChannel(channelId);
	const st = channel.getFullState();
	const funding = createFundingScript(
		st.localBasepoints.fundingPubkey,
		st.remoteBasepoints.fundingPubkey
	);
	return manager
		.signerFor(channel, true)
		.verifyCommitmentSig(
			tx,
			st.remoteCommitmentSignature,
			st.remoteBasepoints.fundingPubkey,
			funding.witnessScript,
			Number(st.fundingSatoshis)
		);
}

/**
 * Whether the key-spend witness the plan carries is a valid signature for the
 * taproot funding output: the taproot form of the same question, since the
 * stored value is a MuSig2 partial and only the aggregate is verifiable.
 */
function taprootWitnessValid(
	node: LightningNode,
	channelId: Buffer,
	tx: bitcoin.Transaction
): boolean {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const manager = node.getChannelManager() as any;
	const st = manager.getChannel(channelId).getFullState();
	const { p2trOutput, outputKey } = createTaprootFundingScript(
		st.localBasepoints.fundingPubkey,
		st.remoteBasepoints.fundingPubkey
	);
	const sighash = taprootCommitmentSighash(
		tx,
		p2trOutput,
		Number(st.fundingSatoshis)
	);
	return ecc.verifySchnorr(sighash, outputKey, tx.ins[0].witness[0]);
}

function hasHtlcOutput(tx: bitcoin.Transaction): boolean {
	return tx.outs.some((o) => BigInt(o.value) === HTLC_SATS);
}

/** The expiry of the part the peer never signs in, below the signed ones. */
const UNSIGNED_EXPIRY = EXPIRY - 40;

interface ITwins {
	/** Alice's live channel state. */
	st: IChannelState;
	/** Alice's commitment, as she would broadcast it. */
	tx: bitcoin.Transaction;
	/** Alice's node seed. */
	seed: Buffer;
	destroy: () => void;
}

/**
 * Parts of one payment at one amount: `signed` of them at EXPIRY, then one at
 * UNSIGNED_EXPIRY that Bob never signs in. Their offered scripts are identical.
 */
function twinParts(seedBase: number, taproot: boolean, signed = 1): ITwins {
	const alice = createNode(seedBase, taproot);
	const bob = createNode(seedBase + 1, taproot);
	const filter: IFilter = { allow: () => true };
	wire(alice, bob, filter);
	const channelId = openReadyChannel(alice, bob);
	// Bob leaves the parts unresolved: he would fail an onion he cannot read.
	bob.getChannelManager().removeAllListeners('htlc:forwarded');
	const bobId = bob.getNodeId();
	let signedRounds = 0;
	filter.allow = (from: string, type: number): boolean => {
		if (from !== bobId || type !== MessageType.COMMITMENT_SIGNED) return true;
		return signedRounds++ < signed;
	};

	const manager = alice.getChannelManager();
	const hash = crypto.randomBytes(32);
	const onion = Buffer.alloc(1366);
	for (let i = 0; i < signed; i++) {
		manager.addHtlc(channelId, HTLC_MSAT, hash, EXPIRY, onion);
	}
	manager.addHtlc(channelId, HTLC_MSAT, hash, UNSIGNED_EXPIRY, onion);

	const st = writableState(manager.getChannel(channelId)!);
	expect(isTaprootChannel(st.channelType)).to.equal(taproot);
	for (let i = 0; i <= signed; i++) {
		expect(st.htlcs.get(`offered-${i}`)!.addRemoteSigned).to.equal(i < signed);
	}
	return {
		st,
		tx: plannedCommitment(alice, channelId),
		seed: makeSeed(seedBase),
		destroy: (): void => {
			alice.destroy();
			bob.destroy();
		}
	};
}

/** Whether the stored HTLC signature covers a signed timeout of `output`. */
function storedSigCovers(
	{ st, tx }: ITwins,
	output: ITrackedOutput,
	timeout: bitcoin.Transaction,
	witness: Buffer[]
): boolean {
	const { remoteHtlcPubkey } = deriveCommitmentKeys(
		st.localBasepoints,
		st.remoteBasepoints!,
		perCommitmentPointFromSecret(
			generateFromSeed(
				st.localPerCommitmentSeed,
				MAX_INDEX - st.localCommitmentNumber
			)
		),
		true
	);
	const stored = st.remoteHtlcSignatures[output.htlcSigIndex!];
	return isTaprootChannel(st.channelType)
		? verifyTaprootHtlcLeaf(
				taprootHtlcLeafSighash(
					timeout,
					tx.outs[output.outputIndex].script,
					Number(output.amount),
					// <remote sig> <local sig> <timeout leaf> <control block>
					witness[2]
				),
				remoteHtlcPubkey,
				stored
		  )
		: verify(
				timeout.hashForWitnessV0(
					0,
					output.witnessScript!,
					Number(output.amount),
					isAnchorChannel(st.channelType)
						? bitcoin.Transaction.SIGHASH_SINGLE |
								bitcoin.Transaction.SIGHASH_ANYONECANPAY
						: bitcoin.Transaction.SIGHASH_ALL
				),
				remoteHtlcPubkey,
				stored
		  );
}

const DEST = Buffer.from('0014' + '11'.repeat(20), 'hex');

function offeredOutputs(monitor: ChainMonitor): ITrackedOutput[] {
	return monitor
		.getTrackedOutputs()
		.filter((o) => o.outputType === OutputType.OFFERED_HTLC);
}

/**
 * A monitor that recorded the close as a build before issue #2272 did. That
 * classifier did not read the stamp on an unsigned add, so without it the
 * present one gives the same answer.
 */
function recordedBeforeFix(twins: ITwins, height: number): ChainMonitor {
	const { st, tx, seed } = twins;
	const unsigned = [...st.htlcs.values()].find(
		(h) => h.cltvExpiry === UNSIGNED_EXPIRY
	)!;
	delete unsigned.addRemoteSigned;
	const monitor = new ChainMonitor(
		st,
		DEST,
		10,
		seedKey(seed, 1),
		seedKey(seed, 2),
		bitcoin.networks.regtest,
		seedKey(seed, 3),
		seedKey(seed, 4)
	);
	monitor.handleFundingSpent(tx, height);
	unsigned.addRemoteSigned = false;

	const wrong = offeredOutputs(monitor)[0];
	expect(wrong.htlcId, 'recorded as the unsigned part').to.equal(unsigned.id);
	expect(wrong.cltvExpiry).to.equal(UNSIGNED_EXPIRY);
	const timeout = bitcoin.Transaction.fromHex(wrong.sweepTxHex!);
	expect(
		storedSigCovers(twins, wrong, timeout, timeout.ins[0].witness),
		'the recorded timeout is invalid'
	).to.equal(false);
	return monitor;
}

/** The monitor after an upgrade: written to a row, and read back. */
function restarted({ st, seed }: ITwins, monitor: ChainMonitor): ChainMonitor {
	return ChainMonitor.restore(
		deserializeChainMonitorState(
			serializeChainMonitorState(monitor.getFullState())
		),
		st,
		DEST,
		10,
		seedKey(seed, 1),
		seedKey(seed, 2),
		bitcoin.networks.regtest,
		seedKey(seed, 3),
		seedKey(seed, 4)
	);
}

/** The output holds a timeout at EXPIRY that the stored signature covers. */
function expectSignedTimeout(twins: ITwins, output: ITrackedOutput): void {
	expect(output.cltvExpiry).to.equal(EXPIRY);
	const timeout = bitcoin.Transaction.fromHex(output.sweepTxHex!);
	expect(timeout.locktime).to.equal(EXPIRY);
	expect(
		storedSigCovers(twins, output, timeout, timeout.ins[0].witness),
		'the stored HTLC signature covers the HTLC-timeout'
	).to.equal(true);
}

describe('The force-close rebuild and an unsigned add (issue #643)', function () {
	this.timeout(20_000);

	it('drops the add the expiry backstop would otherwise broadcast', function () {
		// The issue's reproduction: the peer fails the add it never signed in,
		// then disconnects, and markForReestablish rolls the entry back to
		// COMMITTED with addRemoteSigned still false.
		const f = stalledAdd(600, { signsTheAdd: false });
		f.bob.getChannelManager().failHtlc(f.channelId, 0n, Buffer.alloc(32));
		expect(f.entry.state, 'the peer failed it').to.equal(HtlcState.FAILED);
		f.alice.getChannelManager().handlePeerDisconnected(f.bob.getNodeId());
		expect(f.entry.state, 'the disconnect rolled the fail back').to.equal(
			HtlcState.COMMITTED
		);

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(f.alice as any).scanExpiringOfferedHtlcs(EXPIRY + GRACE);

		expect(f.events, 'the backstop took the close').to.include(
			'HTLC_EXPIRY_FORCE_CLOSE'
		);
		expect(
			f.alice.getChannelManager().getChannel(f.channelId)!.getFullState().state
		).to.equal(ChannelState.FORCE_CLOSED);
		expect(f.broadcasts, 'one commitment broadcast').to.have.length(1);
		const tx = bitcoin.Transaction.fromBuffer(f.broadcasts[0]);
		expect(hasHtlcOutput(tx), 'no HTLC output the signature predates').to.equal(
			false
		);
		expect(
			peerSigned(f.alice, f.channelId, tx),
			'the stored remote signature covers what we broadcast'
		).to.equal(true);
		f.destroy();
	});

	it('drops it with no removal in the picture at all', function () {
		// The add alone is enough: the inclusion comes from the live-entry arm,
		// not from anything the fail or the rollback did.
		const f = stalledAdd(610, { signsTheAdd: false });

		const tx = plannedCommitment(f.alice, f.channelId);

		expect(hasHtlcOutput(tx), 'no HTLC output').to.equal(false);
		expect(
			peerSigned(f.alice, f.channelId, tx),
			'the stored remote signature covers what we broadcast'
		).to.equal(true);
		f.destroy();
	});

	it('keeps an add the peer did sign into our commitment', function () {
		// The ordinary stall, and the case the fix must not touch: the peer
		// signed the add in and simply never resolved it, so the output belongs
		// in the commitment and the timeout path is what reclaims it.
		const f = stalledAdd(620);

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(f.alice as any).scanExpiringOfferedHtlcs(EXPIRY + GRACE);

		expect(f.events).to.include('HTLC_EXPIRY_FORCE_CLOSE');
		expect(f.broadcasts, 'one commitment broadcast').to.have.length(1);
		const tx = bitcoin.Transaction.fromBuffer(f.broadcasts[0]);
		expect(hasHtlcOutput(tx), 'the HTLC output is in the commitment').to.equal(
			true
		);
		expect(
			peerSigned(f.alice, f.channelId, tx),
			'the stored remote signature covers what we broadcast'
		).to.equal(true);
		f.destroy();
	});

	it('returns the deduction when the peer fulfills an add it never signed', function () {
		// The peer can reveal the preimage inside the same gap. The stored
		// signature covers the pre-add balances, so the ordinary fulfill
		// accounting (credit the peer, keep our deduction) rebuilds a
		// commitment that signature does not verify.
		const preimage = crypto.randomBytes(32);
		const f = stalledAdd(640, { signsTheAdd: false, preimage });
		f.bob.getChannelManager().fulfillHtlc(f.channelId, 0n, preimage);
		expect(f.entry.state, 'the peer fulfilled it').to.equal(
			HtlcState.FULFILLED
		);

		const tx = plannedCommitment(f.alice, f.channelId);

		expect(
			peerSigned(f.alice, f.channelId, tx),
			'the stored remote signature covers what we broadcast'
		).to.equal(true);
		f.destroy();
	});

	it('keeps the credit when one signature covers the add and its fulfillment', function () {
		// The peer may reveal the preimage between its revoke_and_ack and its own
		// commitment_signed, so the FIRST signature to reach the add is one that
		// also settles it. That signature credits the peer, and the rebuild must
		// credit the peer too: the flag has to be stamped on a settled entry.
		const preimage = crypto.randomBytes(32);
		const paymentHash = crypto.createHash('sha256').update(preimage).digest();
		const alice = createNode(650);
		const bob = createNode(651);
		const filter: IFilter = { allow: () => true };
		wire(alice, bob, filter);
		const channelId = openReadyChannel(alice, bob);
		const aliceId = alice.getNodeId();
		let holdAlice = false;
		filter.allow = (from: string): boolean => !(holdAlice && from === aliceId);
		filter.after = (from: string, type: number): void => {
			if (from === aliceId || type !== MessageType.REVOKE_AND_ACK) return;
			// Withhold our revocation from here on, so the settled entry is still
			// there to rebuild instead of being dropped by the round completing.
			holdAlice = true;
			bob.getChannelManager().fulfillHtlc(channelId, 0n, preimage);
		};

		alice
			.getChannelManager()
			.addHtlc(channelId, HTLC_MSAT, paymentHash, EXPIRY, Buffer.alloc(1366));

		const entry = alice
			.getChannelManager()
			.getChannel(channelId)!
			.getFullState()
			.htlcs.get('offered-0')!;
		expect(entry.state, 'the peer fulfilled it').to.equal(HtlcState.FULFILLED);
		expect(entry.addRemoteCommitted, 'the peer revoked for the add').to.equal(
			true
		);

		const tx = plannedCommitment(alice, channelId);

		expect(
			peerSigned(alice, channelId, tx),
			'the stored remote signature covers what we broadcast'
		).to.equal(true);
		alice.destroy();
		bob.destroy();
	});

	it('drops an unstamped add the stored signature does not cover (issue #657)', function () {
		// The residue of the legacy default: a row persisted by pre-flag code
		// INSIDE the window, where absent reads as signed and the rebuild is not
		// the commitment the stored signature covers. Nothing on the row says so,
		// so the signature is what says so.
		const f = stalledAdd(660, { signsTheAdd: false });
		delete f.entry.addRemoteSigned;

		const tx = plannedCommitment(f.alice, f.channelId);

		expect(hasHtlcOutput(tx), 'no HTLC output').to.equal(false);
		expect(
			peerSigned(f.alice, f.channelId, tx),
			'the stored remote signature covers what we broadcast'
		).to.equal(true);
		f.destroy();
	});

	it('drops an unstamped taproot add the stored partial does not cover (issue #657)', function () {
		// The taproot half of the same question. The stored value is a MuSig2
		// partial, so what has to verify is the aggregated key-spend signature
		// the witness carries.
		const f = stalledAdd(690, { signsTheAdd: false, taproot: true });
		const state = f.alice
			.getChannelManager()
			.getChannel(f.channelId)!
			.getFullState();
		expect(isTaprootChannel(state.channelType), 'taproot channel').to.equal(
			true
		);
		delete f.entry.addRemoteSigned;

		const tx = plannedCommitment(f.alice, f.channelId);

		expect(hasHtlcOutput(tx), 'no HTLC output').to.equal(false);
		expect(
			taprootWitnessValid(f.alice, f.channelId, tx),
			'the key-spend witness is a valid signature'
		).to.equal(true);
		f.destroy();
	});

	it('keeps the older add when only the newer one is unsigned (issue #657)', function () {
		// A legacy state can hold both readings at once: an older add the stored
		// signature covers, a newer one inside the window, and no stamp on
		// either. Reading the whole unstamped set one way or the other reaches
		// neither commitment, so a close that is there would be refused.
		const alice = createNode(680);
		const bob = createNode(681);
		const filter: IFilter = { allow: () => true };
		wire(alice, bob, filter);
		const channelId = openReadyChannel(alice, bob);
		const bobId = bob.getNodeId();
		let signedRounds = 0;
		filter.allow = (from: string, type: number): boolean => {
			if (from !== bobId) return true;
			// Bob cannot read either add's onion. Holding his removals back
			// leaves both entries in place to rebuild.
			if (type === MessageType.UPDATE_FAIL_MALFORMED_HTLC) return false;
			if (type !== MessageType.COMMITMENT_SIGNED) return true;
			// Only the first add's round is signed in. The second stalls between
			// Bob's revoke_and_ack and the commitment_signed that would cover it.
			return signedRounds++ === 0;
		};

		const manager = alice.getChannelManager();
		const onion = Buffer.alloc(1366);
		manager.addHtlc(
			channelId,
			HTLC_MSAT,
			crypto.randomBytes(32),
			EXPIRY,
			onion
		);
		manager.addHtlc(
			channelId,
			SECOND_MSAT,
			crypto.randomBytes(32),
			EXPIRY,
			onion
		);

		const htlcs = manager.getChannel(channelId)!.getFullState().htlcs;
		const older = htlcs.get('offered-0')!;
		const newer = htlcs.get('offered-1')!;
		expect(older.addRemoteSigned, 'the older add is signed in').to.equal(true);
		expect(
			newer.addRemoteCommitted,
			'the peer revoked for the newer add'
		).to.equal(true);
		expect(newer.addRemoteSigned, 'the newer add is not').to.equal(false);
		delete older.addRemoteSigned;
		delete newer.addRemoteSigned;

		const tx = plannedCommitment(alice, channelId);

		expect(hasHtlcOutput(tx), 'the signed add keeps its output').to.equal(true);
		expect(
			tx.outs.some((o) => BigInt(o.value) === SECOND_SATS),
			'the unsigned add has none'
		).to.equal(false);
		expect(
			peerSigned(alice, channelId, tx),
			'the stored remote signature covers what we broadcast'
		).to.equal(true);
		alice.destroy();
		bob.destroy();
	});

	for (const taproot of [false, true]) {
		const kind = taproot ? 'taproot' : 'witness v0';
		const seedBase = taproot ? 750 : 730;

		it(`gives the output of a signed part to it, not to its unsigned twin (issue #2272, ${kind})`, function () {
			// The later part has the lower expiry and Bob never signs it in, so
			// the one output is the older part's.
			const twins = twinParts(seedBase, taproot);
			const { st, tx, seed } = twins;
			const tracked = classifyOutputs(
				tx,
				st,
				CommitmentType.OUR_COMMITMENT,
				st.localCommitmentNumber
			);
			const offered = tracked.filter(
				(o) => o.outputType === OutputType.OFFERED_HTLC
			);
			expect(offered, 'one output for the hash').to.have.length(1);
			expect(offered[0].htlcId, 'owned by the signed part').to.equal(0n);
			expect(offered[0].cltvExpiry).to.equal(EXPIRY);

			const { spendTx, witness } = resolveOurCommitmentOutputs(
				st,
				tracked,
				st.localCommitmentNumber,
				DEST,
				10,
				new Map(),
				seedKey(seed, 3),
				seedKey(seed, 4),
				st.remoteHtlcSignatures
			).find((r) => r.trackedOutput === offered[0])!;
			expect(spendTx!.locktime).to.equal(EXPIRY);
			expect(
				storedSigCovers(twins, offered[0], spendTx!, witness!),
				'the stored HTLC signature covers the HTLC-timeout'
			).to.equal(true);
			twins.destroy();
		});

		it(`a restored monitor corrects the part once the close is reported again (issue #2345, ${kind})`, function () {
			const twins = twinParts(seedBase + 2, taproot);
			const monitor = restarted(twins, recordedBeforeFix(twins, HEIGHT));

			const actions = monitor.handleFundingSpent(twins.tx, HEIGHT);

			expect(actions, 'the timeout is held, not sent').to.deep.equal([]);
			const [output] = offeredOutputs(monitor);
			expect(output.htlcId, 'the signed part').to.equal(0n);
			expect(output.status).to.equal(OutputStatus.CONFIRMED);
			expect(output.confirmationHeight).to.equal(HEIGHT);
			expectSignedTimeout(twins, output);

			// The correction is what a later restart reads, and stands.
			const again = restarted(twins, monitor);
			const before = serializeChainMonitorState(again.getFullState());
			expect(again.handleFundingSpent(twins.tx, HEIGHT)).to.deep.equal([]);
			expect(serializeChainMonitorState(again.getFullState())).to.equal(before);

			const timeouts = (height: number): bitcoin.Transaction[] =>
				again
					.handleNewBlock(height)
					.flatMap((a) =>
						a.type === ChainActionType.FEE_BUMP_AND_BROADCAST ||
						a.type === ChainActionType.BROADCAST_TX
							? [bitcoin.Transaction.fromBuffer(a.tx)]
							: []
					)
					.filter((t) => t.ins[0].index === output.outputIndex);
			expect(timeouts(EXPIRY - 1)).to.have.length(0);
			expect(timeouts(EXPIRY).map((t) => t.toHex())).to.deep.equal([
				output.sweepTxHex
			]);
			twins.destroy();
		});

		it(`takes back a timeout already sent under the wrong part, at a new height (issue #2345, ${kind})`, function () {
			const twins = twinParts(seedBase + 4, taproot);
			const old = recordedBeforeFix(twins, HEIGHT);
			old.handleNewBlock(UNSIGNED_EXPIRY);
			expect(offeredOutputs(old)[0].status).to.equal(
				OutputStatus.SPEND_BROADCAST
			);
			const monitor = restarted(twins, old);

			const actions = monitor.handleFundingSpent(twins.tx, HEIGHT + 2);

			const [output] = offeredOutputs(monitor);
			expect(
				actions.some(
					(a) =>
						'tx' in a &&
						bitcoin.Transaction.fromBuffer(a.tx).ins[0].index ===
							output.outputIndex
				),
				'no timeout goes out before its expiry'
			).to.equal(false);
			expect(output.status).to.equal(OutputStatus.CONFIRMED);
			expect(output.broadcastHeight).to.equal(undefined);
			expect(output.confirmationHeight).to.equal(HEIGHT + 2);
			expect(output.maturityHeight).to.equal(EXPIRY);
			expectSignedTimeout(twins, output);
			twins.destroy();
		});

		it(`keeps the record of a spend, and holds a valid timeout for its eviction (issue #2345, ${kind})`, function () {
			const twins = twinParts(seedBase + 6, taproot);
			const old = recordedBeforeFix(twins, HEIGHT);
			const { outputIndex } = offeredOutputs(old)[0];
			const txid = twins.tx.getId();
			const claim = new bitcoin.Transaction();
			claim.addInput(twins.tx.getHash(), outputIndex);
			claim.addOutput(DEST, 1_000);
			old.handleOutputSpent(txid, outputIndex, claim, HEIGHT + 3);
			const monitor = restarted(twins, old);

			monitor.handleFundingSpent(twins.tx, HEIGHT);

			const [output] = offeredOutputs(monitor);
			expect(output.status).to.equal(OutputStatus.SPEND_CONFIRMED);
			expect(output.resolutionTxid).to.equal(claim.getId());
			expect(output.confirmationHeight).to.equal(HEIGHT + 3);
			expect(output.htlcId, 'the signed part').to.equal(0n);

			monitor.handleSpendUnconfirmed(txid, outputIndex);
			expect(output.status).to.equal(OutputStatus.CONFIRMED);
			expect(output.maturityHeight).to.equal(EXPIRY);
			expectSignedTimeout(twins, output);
			twins.destroy();
		});
	}

	it('never gives two outputs the same part (issue #2345)', function () {
		// Two signed parts at one expiry. The unsigned part took the first output
		// and pushed the first signed part onto the second, where the signature
		// covers it: only the second signed part is left for the first output.
		const twins = twinParts(770, false, 2);
		const monitor = restarted(twins, recordedBeforeFix(twins, HEIGHT));
		expect(offeredOutputs(monitor).map((o) => o.htlcId)).to.deep.equal([
			2n,
			0n
		]);
		const untouched = { ...offeredOutputs(monitor)[1] };

		monitor.handleFundingSpent(twins.tx, HEIGHT);

		const [first, second] = offeredOutputs(monitor);
		expect(first.htlcId).to.equal(1n);
		expectSignedTimeout(twins, first);
		expect(second).to.deep.equal(untouched);
		twins.destroy();
	});

	it('leaves the record alone when no stored signature proves another part (issue #2345)', function () {
		const twins = twinParts(780, false);
		const monitor = restarted(twins, recordedBeforeFix(twins, HEIGHT));
		twins.st.remoteHtlcSignatures = [crypto.randomBytes(64)];
		const before = serializeChainMonitorState(monitor.getFullState());

		expect(monitor.handleFundingSpent(twins.tx, HEIGHT)).to.deep.equal([]);

		expect(serializeChainMonitorState(monitor.getFullState())).to.equal(before);
		twins.destroy();
	});

	it('rebuilds when the default reading trims every output (issue #657)', function () {
		// The dust refusal judges the DEFAULT reading, and legacy code had no
		// send guard against an add that trims every output. On those rows the
		// reading the signature covers can be the one that still has an output,
		// so refusing before the candidates leaves a closeable channel with no
		// unilateral exit.
		const f = stalledAdd(720, { signsTheAdd: false });
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const manager = f.alice.getChannelManager() as any;
		const state = manager.getChannel(f.channelId).getFullState();
		// Legacy, because anchor outputs would survive the trimming regardless.
		state.channelType = null;
		state.fundingSatoshis = 2_500n;
		state.localConfig.dustLimitSatoshis = 1_062n;
		state.localConfig.feeratePerKw = 253;
		state.remoteConfig.feeratePerKw = 253;
		state.lastSignedCommitFeeratePerKw = 253;
		state.localBalanceMsat = 1_062_000n;
		state.remoteBalanceMsat = 638_000n;
		f.entry.amountMsat = 800_000n;

		// Bob's stored signature covers the unsigned reading, where the add's
		// amount is still ours and lifts our output back over the dust limit.
		f.entry.addRemoteSigned = false;
		const built = buildLocalCommitment(
			state,
			perCommitmentPointFromSecret(
				generateFromSeed(
					state.localPerCommitmentSeed,
					MAX_INDEX - state.localCommitmentNumber
				)
			),
			undefined,
			true
		);
		expect(
			built.result.tx.outs,
			'the unsigned reading has an output'
		).to.have.length(1);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const bobManager = f.bob.getChannelManager() as any;
		state.remoteCommitmentSignature = bobManager
			.signerFor(bobManager.getChannel(f.channelId), true)
			.signCommitmentTx(
				built.result.tx,
				built.fundingWitnessScript,
				built.fundingAmount
			);
		delete f.entry.addRemoteSigned;

		const tx = plannedCommitment(f.alice, f.channelId);

		expect(tx.outs, 'the close keeps that output').to.have.length(1);
		expect(
			peerSigned(f.alice, f.channelId, tx),
			'the stored remote signature covers what we broadcast'
		).to.equal(true);
		f.destroy();
	});

	it('refuses a close no rebuild the signature covers (issue #657)', function () {
		// Neither reading of the adds produces the commitment the stored
		// signature covers. Returning the plan anyway means broadcasting a
		// transaction with an invalid funding witness and calling the channel
		// closed.
		const f = stalledAdd(670, { signsTheAdd: false });
		delete f.entry.addRemoteSigned;
		const channel = f.alice.getChannelManager().getChannel(f.channelId)!;
		writableState(channel).remoteCommitmentSignature = crypto.randomBytes(64);

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const manager = f.alice.getChannelManager() as any;
		const plan = channel.prepareForceClose(manager.signerFor(channel, true));

		expect(plan.ok).to.equal(false);
		expect((plan as { error: string }).error).to.match(
			/stored peer signature does not cover/
		);
		f.destroy();
	});

	it('keeps the output for a row persisted before the flag existed', function () {
		// Absent means "already signed": a row written before addRemoteSigned
		// must keep reading as one the signature covers, or the rebuild drops an
		// output that is genuinely in the commitment.
		const f = stalledAdd(630);
		delete f.entry.addRemoteSigned;

		const tx = plannedCommitment(f.alice, f.channelId);

		expect(hasHtlcOutput(tx), 'the HTLC output is in the commitment').to.equal(
			true
		);
		expect(
			peerSigned(f.alice, f.channelId, tx),
			'the stored remote signature covers what we broadcast'
		).to.equal(true);
		f.destroy();
	});
});
