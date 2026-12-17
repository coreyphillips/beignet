/**
 * A zero-conf splice keeps our commitment on the funding it spent (issue
 * #2248, part a).
 *
 * A zero-conf channel adopts a splice at tx_signatures, and the adoption
 * replaced the peer's signature over our commitment on the earlier funding
 * with its signature over the commitment on the splice's own output. A splice
 * that a confirmed competing spend later makes unminable then left no
 * unilateral exit of our own: every commitment the row could sign spends an
 * output that can never exist. The adoption now keeps, on the splice's
 * rebroadcast entry (#756), what rebuilding and signing that earlier
 * commitment needs, and the commitment_signed that moves the channel past the
 * adoption's commitment number deletes the signatures. Nothing here publishes
 * or refuses anything; the later parts of #2248 do.
 *
 * The pairs run option_static_remotekey, option_anchors_zero_fee_htlc_tx and
 * option_zeroconf, with an HTLC each way riding through the splice.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { Channel } from '../../src/lightning/channel/channel';
import {
	ChannelManager,
	IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import {
	createOpenerState,
	IChannelState
} from '../../src/lightning/channel/channel-state';
import {
	getPerCommitmentPoint,
	previousFundingView
} from '../../src/lightning/channel/channel-helpers';
import {
	buildLocalCommitment,
	deriveCommitmentKeys,
	getLocalCommitmentFeeRate,
	HTLC_SUCCESS_WEIGHT,
	HTLC_SUCCESS_WEIGHT_ANCHORS,
	HTLC_TIMEOUT_WEIGHT,
	HTLC_TIMEOUT_WEIGHT_ANCHORS
} from '../../src/lightning/channel/commitment-builder';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG,
	HtlcDirection,
	isAnchorChannel
} from '../../src/lightning/channel/types';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import { MessageType } from '../../src/lightning/message/types';
import {
	buildHtlcSuccessTx,
	buildHtlcTimeoutTx
} from '../../src/lightning/script/htlc';
import { getPublicKey, verify } from '../../src/lightning/crypto/ecdh';
import type { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import type { ISigner } from '../../src/lightning/keys/signer';
import {
	deserializeChannelState,
	serializeChannelState
} from '../../src/lightning/storage/serialization';
import { writableState } from './helpers/writable-state';
import { COMMIT_ALL, onPersist } from './helpers/channel-persistence';

bitcoin.initEccLib(ecc);

// ─────────────── Fixtures ───────────────

function makeSeed(id: number): Buffer {
	return crypto
		.createHash('sha256')
		.update(Buffer.from(`splice-zero-conf-previous-funding-${id}`))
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

function makeConfig(seedId: number): IChannelManagerConfig {
	const seed = makeSeed(seedId);
	return {
		localConfig: { ...DEFAULT_CHANNEL_CONFIG },
		localBasepoints: makeBasepoints(seed),
		localPerCommitmentSeed: makeSeed(seedId + 100),
		localFundingPrivkey: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([0]))
			.digest(),
		htlcBasepointSecret: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([4]))
			.digest(),
		persistence: COMMIT_ALL
	};
}

/** A P2WPKH wallet coin the opener splices in, signed by a key the test holds. */
function spliceInWallet(amountSats: bigint): {
	walletInput: {
		prevTx: Buffer;
		prevOutputIndex: number;
		value: bigint;
		sequence: number;
		signWitness: (
			tx: bitcoin.Transaction,
			inputIndex: number,
			value: bigint
		) => Buffer[];
	};
	changeScript: Buffer;
} {
	const priv = crypto
		.createHash('sha256')
		.update('splice-zero-conf-previous-funding-wallet')
		.digest();
	const pub = Buffer.from(ecc.pointFromScalar(priv, true)!);
	const script = bitcoin.payments.p2wpkh({ pubkey: pub }).output!;
	const scriptCode = bitcoin.payments.p2pkh({ pubkey: pub }).output!;
	const value = amountSats + 100_000n;
	const prevTx = new bitcoin.Transaction();
	prevTx.version = 2;
	prevTx.addInput(crypto.randomBytes(32), 0);
	prevTx.addOutput(script, Number(value));
	return {
		walletInput: {
			prevTx: prevTx.toBuffer(),
			prevOutputIndex: 0,
			value,
			sequence: 0xfffffffd,
			signWitness: (tx, inputIndex, inputValue): Buffer[] => {
				const digest = tx.hashForWitnessV0(
					inputIndex,
					scriptCode,
					Number(inputValue),
					bitcoin.Transaction.SIGHASH_ALL
				);
				return [
					bitcoin.script.signature.encode(
						Buffer.from(ecc.sign(digest, priv)),
						bitcoin.Transaction.SIGHASH_ALL
					),
					pub
				];
			}
		},
		changeScript: script
	};
}

/** option_static_remotekey, option_anchors_zero_fee_htlc_tx, option_zeroconf. */
function anchorsZeroConf(base: Buffer | null): Buffer {
	const flags = base ? FeatureFlags.fromBuffer(base) : new FeatureFlags();
	flags.setOptional(Feature.ZERO_CONF);
	flags.setOptional(Feature.ANCHOR_ZERO_FEE_HTLC);
	flags.setOptional(Feature.STATIC_REMOTE_KEY);
	return flags.toBuffer();
}

/** Wire types to drop, per direction, decided at send time. */
interface IDrop {
	o2a: (type: number) => boolean;
	a2o: (type: number) => boolean;
}
const PASS: IDrop = { o2a: () => false, a2o: () => false };

/**
 * The earlier funding's output index. The splice's own funding output lands
 * at another index, so a view that forgot the kept one builds a different
 * input.
 */
const F0_OUTPUT_INDEX = 1;

interface IPair {
	om: ChannelManager;
	am: ChannelManager;
	oCh: Channel;
	aCh: Channel;
	id: Buffer;
	f0Txid: Buffer;
}

function pair(seed: number, drop: IDrop): IPair {
	const oc = makeConfig(seed);
	const ac = makeConfig(seed + 1);
	const op = oc.localBasepoints.fundingPubkey.toString('hex');
	const ap = ac.localBasepoints.fundingPubkey.toString('hex');
	const om = new ChannelManager(oc);
	const am = new ChannelManager(ac);
	om.on('error', () => {});
	am.on('error', () => {});
	om.on('message:outbound', (peer: string, type: number, payload: Buffer) => {
		if (peer === ap && !drop.o2a(type)) am.handleMessage(op, type, payload);
	});
	am.on('message:outbound', (peer: string, type: number, payload: Buffer) => {
		if (peer === op && !drop.a2o(type)) om.handleMessage(ap, type, payload);
	});
	const oCh = om.openChannel(ap, 1_000_000n);
	const f0Txid = crypto.randomBytes(32);
	om.createFunding(oCh, f0Txid, F0_OUTPUT_INDEX, crypto.randomBytes(64));
	const id = oCh.getChannelId()!;
	om.handleFundingConfirmed(id);
	am.handleFundingConfirmed(id);
	const aCh = am.getChannelsByPeer(op)[0];
	for (const ch of [oCh, aCh]) {
		writableState(ch).channelType = anchorsZeroConf(
			ch.getFullState().channelType
		);
		writableState(ch).minimumDepth = 0;
	}
	return { om, am, oCh, aCh, id, f0Txid };
}

function signerOf(m: ChannelManager, ch: Channel): ISigner {
	return (
		m as unknown as { signerFor(c: Channel, h: boolean): ISigner }
	).signerFor(ch, true);
}

const sha = (b: Buffer): Buffer =>
	crypto.createHash('sha256').update(b).digest();

/** A deep copy of a channel's row, as a restart would read it. */
const rowOf = (ch: Channel): IChannelState =>
	deserializeChannelState(
		JSON.parse(JSON.stringify(serializeChannelState(ch.getFullState())))
	);

/** The force-close plan's commitment bytes; the plan must be accepted. */
function planBytes(ch: Channel, signer: ISigner): Buffer {
	const plan = ch.prepareForceClose(signer);
	expect(plan.ok, plan.ok ? '' : plan.error).to.equal(true);
	return (plan as { commitmentTx: Buffer }).commitmentTx;
}

/** One side of a pair, as it stood just before the splice. */
interface ISide {
	ch: Channel;
	m: ChannelManager;
	signer: ISigner;
	before: IChannelState;
	f0Plan: Buffer;
}

interface ISetup {
	p: IPair;
	opener: ISide;
	acceptor: ISide;
	preB: Buffer;
	preC: Buffer;
	spliceTxid: Buffer;
}

/** Quiesce and splice `amountSats` in from the opener; both sides adopt. */
function spliceIn(p: IPair, amountSats: bigint): Buffer {
	const q = p.om.initiateQuiescence(p.id);
	expect(q.ok, q.ok ? '' : q.error).to.equal(true);
	const wallet = spliceInWallet(amountSats);
	p.oCh.setSpliceInInputs([wallet.walletInput], wallet.changeScript);
	const before = Buffer.from(p.oCh.getFullState().fundingTxid!);
	const sp = p.om.initiateSplice(p.id, amountSats, 253);
	expect(sp.ok, sp.ok ? '' : sp.error).to.equal(true);
	const adopted = Buffer.from(p.oCh.getFullState().fundingTxid!);
	for (const ch of [p.oCh, p.aCh]) {
		const s = ch.getFullState();
		expect(s.state, 'adopted at zero confirmations').to.equal(
			ChannelState.NORMAL
		);
		expect(s.spliceInFlight ?? null).to.equal(null);
		expect(s.fundingTxid!.equals(before)).to.equal(false);
		expect(s.fundingTxid!.equals(adopted)).to.equal(true);
	}
	return adopted;
}

/**
 * A pair with HTLC A settled (so both sides hold a balance), HTLC B offered
 * by the opener and HTLC C offered by the acceptor left committed across a
 * zero-conf splice-in of 100,000 sats by the opener.
 */
function setup(seed: number, drop: IDrop): ISetup {
	const p = pair(seed, drop);
	const preA = crypto.randomBytes(32);
	expect(
		p.om.addHtlc(
			p.id,
			20_000_000n,
			sha(preA),
			500_000,
			crypto.randomBytes(1366)
		).ok
	).to.equal(true);
	expect(p.am.fulfillHtlc(p.id, 0n, preA).ok).to.equal(true);
	const preB = crypto.randomBytes(32);
	expect(
		p.om.addHtlc(
			p.id,
			30_000_000n,
			sha(preB),
			500_100,
			crypto.randomBytes(1366)
		).ok
	).to.equal(true);
	const preC = crypto.randomBytes(32);
	expect(
		p.am.addHtlc(p.id, 5_000_000n, sha(preC), 500_200, crypto.randomBytes(1366))
			.ok
	).to.equal(true);
	const side = (ch: Channel, m: ChannelManager): ISide => {
		const signer = signerOf(m, ch);
		return { ch, m, signer, before: rowOf(ch), f0Plan: planBytes(ch, signer) };
	};
	const opener = side(p.oCh, p.om);
	const acceptor = side(p.aCh, p.am);
	for (const s of [opener, acceptor]) {
		const tx = bitcoin.Transaction.fromBuffer(s.f0Plan);
		expect(tx.outs, 'two anchors, to_local, to_remote, B and C').to.have.length(
			6
		);
		expect(s.before.remoteHtlcSignatures).to.have.length(2);
	}
	const spliceTxid = spliceIn(p, 100_000n);
	expect(
		p.oCh.getFullState().fundingOutputIndex,
		'the splice output sits at another index than the earlier funding'
	).to.not.equal(F0_OUTPUT_INDEX);
	return { p, opener, acceptor, preB, preC, spliceTxid };
}

/** The test's reading of what an entry keeps. */
interface IKept {
	fundingTxid: Buffer;
	fundingOutputIndex: number;
	fundingSatoshis: bigint;
	remoteFundingPubkey: Buffer;
	localOffsetMsat: bigint;
	remoteOffsetMsat: bigint;
	remoteCommitmentSignature?: Buffer;
	remoteHtlcSignatures?: Buffer[];
	lastSignedCommitFeeratePerKw?: number;
	lastSignedCommitLeaseBlockheight?: number;
	localCommitmentNumber: bigint;
}

interface IEntry {
	txid: Buffer;
	txHex: string;
	previous?: IKept;
}

const entriesOf = (state: Readonly<IChannelState>): IEntry[] =>
	(state.unconfirmedSpliceTxs ?? []) as IEntry[];

/**
 * Every kept HTLC signature verifies against the HTLC outputs of the
 * commitment the plan witnessed: the rebuild of `view` (or of one of the
 * fallback views prepareForceClose tries) whose bytes are the plan's.
 * Returns how many verified.
 */
function keptHtlcSignaturesVerify(view: IChannelState, planTx: Buffer): number {
	const n = view.localCommitmentNumber;
	const point = getPerCommitmentPoint(view.localPerCommitmentSeed, n);
	const planTxid = bitcoin.Transaction.fromBuffer(planTx).getId();
	const probe = new Channel(view) as unknown as {
		_fallbackCloseViews(v: IChannelState): IChannelState[];
	};
	const witnessed = [view, ...probe._fallbackCloseViews(view)].find(
		(c) =>
			buildLocalCommitment(c, point, n, true).result.tx.getId() === planTxid
	);
	expect(witnessed, 'a rebuild matches the planned bytes').to.not.equal(
		undefined
	);
	const w = witnessed!;
	const built = buildLocalCommitment(w, point, n, true);
	const { htlcs, htlcOriginalIndices } = built.result.outputMap;
	expect(htlcs.length, 'one kept signature per HTLC output').to.equal(
		w.remoteHtlcSignatures.length
	);
	const keys = deriveCommitmentKeys(
		w.localBasepoints,
		w.remoteBasepoints!,
		point,
		true
	);
	const rate = getLocalCommitmentFeeRate(w, true);
	const anchors = isAnchorChannel(w.channelType);
	const sighash = anchors
		? bitcoin.Transaction.SIGHASH_SINGLE |
		  bitcoin.Transaction.SIGHASH_ANYONECANPAY
		: bitcoin.Transaction.SIGHASH_ALL;
	const txid = built.result.tx.getId();
	htlcs.forEach((outputIndex, k) => {
		const meta = built.htlcOutputs[htlcOriginalIndices[k]];
		const second =
			meta.direction === HtlcDirection.OFFERED
				? buildHtlcTimeoutTx(
						txid,
						outputIndex,
						meta.amount,
						meta.cltvExpiry,
						keys.revocationPubkey,
						keys.localDelayedPubkey,
						w.remoteConfig.toSelfDelay,
						BigInt(
							Math.floor(
								((anchors ? HTLC_TIMEOUT_WEIGHT_ANCHORS : HTLC_TIMEOUT_WEIGHT) *
									rate) /
									1000
							)
						),
						anchors
				  )
				: buildHtlcSuccessTx(
						txid,
						outputIndex,
						meta.amount,
						keys.revocationPubkey,
						keys.localDelayedPubkey,
						w.remoteConfig.toSelfDelay,
						BigInt(
							Math.floor(
								((anchors ? HTLC_SUCCESS_WEIGHT_ANCHORS : HTLC_SUCCESS_WEIGHT) *
									rate) /
									1000
							)
						),
						anchors
				  );
		const digest = second.hashForWitnessV0(
			0,
			meta.script,
			Number(meta.amount),
			sighash
		);
		expect(
			verify(digest, keys.remoteHtlcPubkey, w.remoteHtlcSignatures[k], true),
			`kept HTLC signature ${k} verifies`
		).to.equal(true);
	});
	return htlcs.length;
}

/**
 * The commitment on the funding entry `index` spent, built from the row as a
 * restart reads it: its bytes equal `expected` and its kept HTLC signatures
 * verify.
 */
function expectEarlierCommitment(
	label: string,
	side: { ch: Channel; signer: ISigner },
	expected: Buffer,
	index = 0
): void {
	const row = rowOf(side.ch);
	expect(
		entriesOf(row)[index]?.previous,
		`${label}: the adoption kept the earlier funding`
	).to.not.equal(undefined);
	const view = previousFundingView(row, index);
	expect(view, `${label}: a view of the earlier funding`).to.not.equal(null);
	const rebuilt = new Channel(view!);
	rebuilt.setSigner(side.signer);
	const plan = planBytes(rebuilt, side.signer);
	expect(
		plan.toString('hex'),
		`${label}: our commitment on the earlier funding, byte for byte`
	).to.equal(expected.toString('hex'));
	expect(keptHtlcSignaturesVerify(view!, plan), label).to.equal(2);
}

function nums(ch: Channel): { L: bigint; R: bigint } {
	const s = ch.getFullState();
	return { L: s.localCommitmentNumber, R: s.remoteCommitmentNumber };
}

// ─────────────── A Channel at its point of no return ───────────────

function zeroConfType(): Buffer {
	const flags = new FeatureFlags();
	flags.setOptional(Feature.ZERO_CONF);
	return flags.toBuffer();
}

/**
 * A channel one completeSplice away from adopting `spliceTx`, with no splice
 * session: the record alone drives the adoption, as after a restart. The
 * record names a funding key the peer rotated for the splice, as CLN and LDK
 * do.
 */
function recordedSplice(options: { zeroConf: boolean; lockAtDepth?: number }): {
	channel: Channel;
	f0Sig: Buffer;
	f0HtlcSig: Buffer;
	priorRemoteKey: Buffer;
	rotatedRemoteKey: Buffer;
	spliceTxid: Buffer;
} {
	const state = createOpenerState({
		temporaryChannelId: crypto.randomBytes(32),
		fundingSatoshis: 1_000_000n,
		pushMsat: 0n,
		localConfig: { ...DEFAULT_CHANNEL_CONFIG },
		localBasepoints: makeBasepoints(Buffer.alloc(32, 1)),
		localPerCommitmentSeed: Buffer.alloc(32, 3)
	});
	state.state = ChannelState.NORMAL;
	state.channelId = crypto.randomBytes(32);
	state.fundingTxid = crypto.randomBytes(32);
	state.fundingOutputIndex = F0_OUTPUT_INDEX;
	state.remoteBasepoints = makeBasepoints(Buffer.alloc(32, 2));
	state.localBalanceMsat = 700_000_000n;
	state.remoteBalanceMsat = 300_000_000n;
	state.localCommitmentNumber = 7n;
	state.remoteCommitmentNumber = 8n;
	const f0Sig = crypto.randomBytes(64);
	const f0HtlcSig = crypto.randomBytes(64);
	state.remoteCommitmentSignature = f0Sig;
	state.remoteHtlcSignatures = [f0HtlcSig];
	if (options.zeroConf) state.channelType = zeroConfType();
	const spliceTx = new bitcoin.Transaction();
	spliceTx.version = 2;
	spliceTx.addInput(Buffer.from(state.fundingTxid), F0_OUTPUT_INDEX);
	spliceTx.addOutput(
		bitcoin.payments.p2wsh({
			redeem: { output: bitcoin.script.compile([bitcoin.opcodes.OP_TRUE]) }
		}).output!,
		1_149_000
	);
	spliceTx.ins[0].witness = [Buffer.alloc(72, 1), Buffer.alloc(72, 2)];
	const spliceTxid = Buffer.from(spliceTx.getHash());
	const rotatedRemoteKey = makeBasepoints(Buffer.alloc(32, 9)).fundingPubkey;
	state.spliceInFlight = {
		spliceTxid,
		newFundingOutputIndex: 0,
		newFundingSatoshis: 1_149_000n,
		spliceTxHex: spliceTx.toHex(),
		fullySigned: true,
		isInitiator: true,
		localRelativeSatoshis: 100_000n,
		remoteRelativeSatoshis: 50_000n,
		remoteFundingPubkey: rotatedRemoteKey,
		ourSharedInputSig: Buffer.alloc(64),
		ourWalletWitnesses: [],
		ourWalletInputIndices: [],
		inputPrevouts: [],
		remoteCommitmentSig: crypto.randomBytes(64),
		remoteHtlcSignatures: [crypto.randomBytes(64)],
		sentTxSignatures: true,
		receivedTxSignatures: true,
		localSpliceLocked: false,
		remoteSpliceLocked: false,
		confirmed: false,
		...(options.lockAtDepth ? { lockAtDepth: options.lockAtDepth } : {})
	};
	return {
		channel: new Channel(state),
		f0Sig,
		f0HtlcSig,
		priorRemoteKey: Buffer.from(state.remoteBasepoints.fundingPubkey),
		rotatedRemoteKey,
		spliceTxid
	};
}

const complete = (channel: Channel): void =>
	(channel as unknown as { completeSplice: () => void }).completeSplice();

// ─────────────── Tests ───────────────

describe('A zero-conf splice keeps the earlier commitment (issue #2248, part a)', function () {
	this.timeout(60_000);

	it('a1 a real zero-conf adoption keeps the earlier funding with L_a and the offsets, on both sides', () => {
		const s = setup(2248_10, PASS);
		for (const [label, side] of [
			['opener', s.opener],
			['acceptor', s.acceptor]
		] as Array<[string, ISide]>) {
			const live = side.ch.getFullState();
			const entries = entriesOf(live);
			expect(entries, `${label}: the #756 entry`).to.have.length(1);
			expect(entries[0].txid.equals(s.spliceTxid)).to.equal(true);
			const kept = entries[0].previous;
			expect(
				kept,
				`${label}: the adoption kept the earlier funding`
			).to.not.equal(undefined);
			const before = side.before;
			expect(kept!.fundingTxid.toString('hex')).to.equal(
				before.fundingTxid!.toString('hex')
			);
			expect(kept!.fundingTxid.equals(s.p.f0Txid)).to.equal(true);
			expect(kept!.fundingOutputIndex).to.equal(F0_OUTPUT_INDEX);
			expect(kept!.fundingSatoshis).to.equal(1_000_000n);
			expect(kept!.fundingSatoshis).to.not.equal(live.fundingSatoshis);
			expect(kept!.remoteFundingPubkey.toString('hex')).to.equal(
				before.remoteBasepoints!.fundingPubkey.toString('hex')
			);
			// L_a: the splice's own commitment exchange signs at the current
			// number, so the adoption leaves the numbers where they were.
			expect(kept!.localCommitmentNumber).to.equal(
				before.localCommitmentNumber
			);
			expect(live.localCommitmentNumber).to.equal(before.localCommitmentNumber);
			// Signed offsets, the earlier funding's balance minus the adopted
			// one's, never absolute balances.
			expect(kept!.localOffsetMsat).to.equal(
				before.localBalanceMsat - live.localBalanceMsat
			);
			expect(kept!.remoteOffsetMsat).to.equal(
				before.remoteBalanceMsat - live.remoteBalanceMsat
			);
			expect(kept).to.not.have.property('localBalanceMsat');
			expect(kept).to.not.have.property('remoteBalanceMsat');
			// The peer's signatures over our commitment on the earlier funding,
			// which the live row no longer holds: it holds the adopted ones.
			expect(kept!.remoteCommitmentSignature!.toString('hex')).to.equal(
				before.remoteCommitmentSignature!.toString('hex')
			);
			expect(
				live.remoteCommitmentSignature!.equals(kept!.remoteCommitmentSignature!)
			).to.equal(false);
			expect(
				kept!.remoteHtlcSignatures!.map((b) => b.toString('hex'))
			).to.deep.equal(
				before.remoteHtlcSignatures.map((b) => b.toString('hex'))
			);
		}
		// The splice-in moved the opener's balance and, on the acceptor's side,
		// the remote balance: each side carries a non-zero offset, negative.
		const o = entriesOf(s.opener.ch.getFullState())[0].previous!;
		const a = entriesOf(s.acceptor.ch.getFullState())[0].previous!;
		expect(o.localOffsetMsat < 0n).to.equal(true);
		expect(o.remoteOffsetMsat).to.equal(0n);
		expect(a.localOffsetMsat).to.equal(0n);
		expect(a.remoteOffsetMsat < 0n).to.equal(true);
		expect(o.localOffsetMsat).to.equal(a.remoteOffsetMsat);
	});

	it('a1 a peer that rotated its funding key for the splice: the kept key is the earlier one, and the view carries it', () => {
		const r = recordedSplice({ zeroConf: true });
		const before = rowOf(r.channel);
		complete(r.channel);
		const live = r.channel.getFullState();
		expect(
			live.remoteBasepoints!.fundingPubkey.equals(r.rotatedRemoteKey)
		).to.equal(true);
		const kept = entriesOf(live)[0]?.previous;
		expect(kept, 'the adoption kept the earlier funding').to.not.equal(
			undefined
		);
		expect(kept!.remoteFundingPubkey.toString('hex')).to.equal(
			r.priorRemoteKey.toString('hex')
		);
		expect(kept!.fundingTxid.equals(before.fundingTxid!)).to.equal(true);
		expect(kept!.fundingOutputIndex).to.equal(F0_OUTPUT_INDEX);
		expect(kept!.fundingSatoshis).to.equal(1_000_000n);
		expect(kept!.localCommitmentNumber).to.equal(7n);
		expect(kept!.remoteCommitmentSignature!.equals(r.f0Sig)).to.equal(true);
		expect(
			kept!.remoteHtlcSignatures!.map((b) => b.toString('hex'))
		).to.deep.equal([r.f0HtlcSig.toString('hex')]);
		expect(kept!.localOffsetMsat).to.equal(
			before.localBalanceMsat - live.localBalanceMsat
		);
		expect(kept!.remoteOffsetMsat).to.equal(
			before.remoteBalanceMsat - live.remoteBalanceMsat
		);
		expect(kept!.localOffsetMsat).to.not.equal(0n);
		expect(kept!.remoteOffsetMsat).to.not.equal(0n);

		const view = previousFundingView(rowOf(r.channel), 0)!;
		expect(view.remoteBasepoints!.fundingPubkey.toString('hex')).to.equal(
			r.priorRemoteKey.toString('hex')
		);
		expect(view.localBasepoints.fundingPubkey.toString('hex')).to.equal(
			before.localBasepoints.fundingPubkey.toString('hex')
		);
		expect(view.fundingTxid!.equals(before.fundingTxid!)).to.equal(true);
		expect(view.fundingOutputIndex).to.equal(F0_OUTPUT_INDEX);
		expect(view.fundingSatoshis).to.equal(1_000_000n);
		expect(view.localBalanceMsat).to.equal(before.localBalanceMsat);
		expect(view.remoteBalanceMsat).to.equal(before.remoteBalanceMsat);
		expect(view.remoteCommitmentSignature!.equals(r.f0Sig)).to.equal(true);
		expect(
			view.remoteHtlcSignatures.map((b) => b.toString('hex'))
		).to.deep.equal([r.f0HtlcSig.toString('hex')]);
		// The view leaves the live row alone.
		expect(live.fundingTxid!.equals(r.spliceTxid)).to.equal(true);
		expect(live.remoteCommitmentSignature!.equals(r.f0Sig)).to.equal(false);
	});

	it('a2 (i) with no update since the adoption, the earlier funding view builds the pre-splice commitment, with valid HTLC signatures, on both sides', () => {
		const s = setup(2248_20, PASS);
		expect(nums(s.opener.ch)).to.deep.equal({ L: 4n, R: 4n });
		expect(nums(s.acceptor.ch)).to.deep.equal({ L: 4n, R: 4n });
		expectEarlierCommitment('opener', s.opener, s.opener.f0Plan);
		expectEarlierCommitment('acceptor', s.acceptor, s.acceptor.f0Plan);
	});

	it("a2 (ii) the peer's update_fulfill_htlc taken with its commitment_signed withheld: both sides still build it", () => {
		let hold = false;
		const cs = (t: number): boolean =>
			hold && t === MessageType.COMMITMENT_SIGNED;
		const s = setup(2248_30, { o2a: cs, a2o: cs });
		hold = true;
		const b = [...s.p.aCh.getFullState().htlcs.values()].find((h) =>
			h.paymentHash.equals(sha(s.preB))
		)!;
		expect(s.p.am.fulfillHtlc(s.p.id, b.id, s.preB).ok).to.equal(true);
		// The opener took the fulfil and signed nothing it received; the
		// acceptor signed the opener's next commitment, but its own number
		// stays at the adoption's.
		expect(nums(s.opener.ch)).to.deep.equal({ L: 4n, R: 4n });
		expect(nums(s.acceptor.ch)).to.deep.equal({ L: 4n, R: 5n });
		expectEarlierCommitment('opener', s.opener, s.opener.f0Plan);
		expectEarlierCommitment('acceptor', s.acceptor, s.acceptor.f0Plan);
	});

	it("a2 (iii) our add sent, the peer's revoke_and_ack taken, its commitment_signed withheld: the opener builds it from live plus offsets; the acceptor revoked and keeps no signatures", () => {
		let hold = false;
		const s = setup(2248_40, {
			o2a: () => false,
			a2o: (t) => hold && t === MessageType.COMMITMENT_SIGNED
		});
		hold = true;
		const add = s.p.om.addHtlc(
			s.p.id,
			7_000_000n,
			sha(crypto.randomBytes(32)),
			500_300,
			crypto.randomBytes(1366)
		);
		expect(add.ok).to.equal(true);
		// The add left the opener's balance on both fundings alike: an
		// absolute earlier balance would count it twice.
		expect(nums(s.opener.ch)).to.deep.equal({ L: 4n, R: 5n });
		expectEarlierCommitment('opener', s.opener, s.opener.f0Plan);

		// The acceptor took the opener's commitment_signed and revoked
		// number 4: not A1. Its kept signatures are gone, the rest stays.
		expect(nums(s.acceptor.ch)).to.deep.equal({ L: 5n, R: 5n });
		const kept = entriesOf(s.acceptor.ch.getFullState())[0].previous;
		expect(kept, 'the record outlives the signatures').to.not.equal(undefined);
		expect(kept!.localCommitmentNumber).to.equal(4n);
		expect(kept!.remoteCommitmentSignature).to.equal(undefined);
		expect(kept!.remoteHtlcSignatures).to.equal(undefined);
		expect(kept!.fundingTxid.equals(s.p.f0Txid)).to.equal(true);
		expect(previousFundingView(rowOf(s.acceptor.ch), 0)).to.equal(null);
	});

	it('a2 (iv) the view rebuilds at the feerate the kept signature covers, not the one the adoption fell back to', () => {
		const r = recordedSplice({ zeroConf: true });
		const w = writableState(r.channel);
		// An opener's fee round in flight at the adoption: the peer revoked
		// for our update_fee, so the rate is committed, and its covering
		// commitment_signed has not come, so the signature over our commitment
		// on the earlier funding covers the old rate. The record's splice-side
		// signature carries no rate, and the adoption falls back to live.
		w.lastSignedCommitFeeratePerKw = 253;
		w.lastSignedCommitLeaseBlockheight = 800_000;
		w.localConfig = { ...w.localConfig, feeratePerKw: 1000 };
		w.awaitingLocalFeeCommitment = true;
		const before = rowOf(r.channel);
		complete(r.channel);
		expect(r.channel.getFullState().lastSignedCommitFeeratePerKw).to.not.equal(
			253
		);
		const view = previousFundingView(rowOf(r.channel), 0)!;
		expect(view.lastSignedCommitFeeratePerKw).to.equal(
			before.lastSignedCommitFeeratePerKw
		);
		expect(view.lastSignedCommitLeaseBlockheight).to.equal(
			before.lastSignedCommitLeaseBlockheight
		);
		expect(entriesOf(rowOf(r.channel))[0].previous).to.include({
			lastSignedCommitFeeratePerKw: 253,
			lastSignedCommitLeaseBlockheight: 800_000
		});
	});

	it('a2 (v) an update_fee after the adoption with both commitment_signed withheld: both sides still build the pre-splice commitment', () => {
		// The diff review's probe D3. The opener's fee is staged on the
		// acceptor and neither side took a commitment at the new rate, so
		// both stay at L_a and the kept rate is the one their signatures cover.
		let hold = false;
		const cs = (t: number): boolean =>
			hold &&
			(t === MessageType.COMMITMENT_SIGNED || t === MessageType.START_BATCH);
		const s = setup(2248_45, { o2a: cs, a2o: cs });
		hold = true;
		const rate = s.p.oCh.getFullState().localConfig.feeratePerKw * 2;
		const fee = s.p.om.updateChannelFee(s.p.id, rate);
		expect(fee.ok, fee.ok ? '' : fee.error).to.equal(true);
		expect(s.p.aCh.getFullState().pendingFeeratePerKw).to.equal(rate);
		expect(nums(s.opener.ch).L).to.equal(4n);
		expect(nums(s.acceptor.ch).L).to.equal(4n);
		expectEarlierCommitment('opener', s.opener, s.opener.f0Plan);
		expectEarlierCommitment('acceptor', s.acceptor, s.acceptor.f0Plan);
	});

	it('a3 nothing is kept on an ordinary channel, for a depth-locked splice, or for a record confirmed at adoption', () => {
		const ordinary = recordedSplice({ zeroConf: false });
		complete(ordinary.channel);
		expect(
			ordinary.channel.getFullState().fundingTxid!.equals(ordinary.spliceTxid)
		).to.equal(true);
		expect(entriesOf(ordinary.channel.getFullState())).to.deep.equal([]);

		const depth = recordedSplice({ zeroConf: true, lockAtDepth: 3 });
		complete(depth.channel);
		expect(
			depth.channel.getFullState().fundingTxid!.equals(depth.spliceTxid)
		).to.equal(true);
		expect(entriesOf(depth.channel.getFullState())).to.deep.equal([]);

		const confirmed = recordedSplice({ zeroConf: true });
		confirmed.channel.markSpliceConfirmed();
		complete(confirmed.channel);
		expect(
			confirmed.channel.getFullState().fundingTxid!.equals(confirmed.spliceTxid)
		).to.equal(true);
		expect(entriesOf(confirmed.channel.getFullState())).to.deep.equal([]);
	});

	it("a4 a second zero-conf splice on top keeps each entry's own predecessor, and each view builds its own commitment", () => {
		const s = setup(2248_50, PASS);
		const f1Txid = Buffer.from(s.p.oCh.getFullState().fundingTxid!);
		const firstKept = (ch: Channel): string =>
			JSON.stringify(
				serializeChannelState(ch.getFullState()).unconfirmedSpliceTxs![0]
			);
		const opener0 = firstKept(s.p.oCh);
		const acceptor0 = firstKept(s.p.aCh);
		const atF1 = {
			opener: {
				before: rowOf(s.p.oCh),
				plan: planBytes(s.p.oCh, s.opener.signer)
			},
			acceptor: {
				before: rowOf(s.p.aCh),
				plan: planBytes(s.p.aCh, s.acceptor.signer)
			}
		};
		const second = spliceIn(s.p, 50_000n);
		for (const [label, side, f1] of [
			['opener', s.opener, atF1.opener],
			['acceptor', s.acceptor, atF1.acceptor]
		] as Array<[string, ISide, { before: IChannelState; plan: Buffer }]>) {
			const live = side.ch.getFullState();
			const entries = entriesOf(live);
			expect(entries, `${label}: one entry per splice`).to.have.length(2);
			expect(entries[1].txid.equals(second)).to.equal(true);
			// The first entry is untouched by the second adoption.
			expect(firstKept(side.ch)).to.equal(
				label === 'opener' ? opener0 : acceptor0
			);
			expect(entries[0].previous!.fundingTxid.equals(s.p.f0Txid)).to.equal(
				true
			);
			// The second names the first splice's output as its predecessor.
			const kept = entries[1].previous!;
			expect(kept.fundingTxid.equals(f1Txid)).to.equal(true);
			expect(kept.fundingOutputIndex).to.equal(f1.before.fundingOutputIndex);
			expect(kept.fundingSatoshis).to.equal(f1.before.fundingSatoshis);
			expect(kept.localCommitmentNumber).to.equal(4n);
			expect(kept.localOffsetMsat).to.equal(
				f1.before.localBalanceMsat - live.localBalanceMsat
			);
			expect(kept.remoteOffsetMsat).to.equal(
				f1.before.remoteBalanceMsat - live.remoteBalanceMsat
			);
			expect(kept.remoteCommitmentSignature!.toString('hex')).to.equal(
				f1.before.remoteCommitmentSignature!.toString('hex')
			);
			// Each view rebuilds its own predecessor: the first splice's output
			// from entry 1, the original funding from entry 0 with both offsets.
			expectEarlierCommitment(`${label} F1`, side, f1.plan, 1);
			expectEarlierCommitment(`${label} F0`, side, side.f0Plan, 0);
		}
	});

	it('a5 the kept funding round-trips through the row, signed offsets and deleted signatures included', () => {
		const s = setup(2248_60, PASS);
		for (const side of [s.opener, s.acceptor]) {
			const state = side.ch.getFullState();
			const kept = entriesOf(state)[0].previous!;
			const serialized = JSON.parse(
				JSON.stringify(serializeChannelState(state))
			);
			const entry = serialized.unconfirmedSpliceTxs[0];
			// A sibling of the two fields every reader maps, so an older reader
			// takes the entry and drops the member.
			expect(Object.keys(entry).sort()).to.deep.equal([
				'previous',
				'txHex',
				'txid'
			]);
			const back = entriesOf(deserializeChannelState(serialized))[0].previous!;
			expect(back.fundingTxid.equals(kept.fundingTxid)).to.equal(true);
			expect(back.fundingOutputIndex).to.equal(kept.fundingOutputIndex);
			expect(back.fundingSatoshis).to.equal(kept.fundingSatoshis);
			expect(
				back.remoteFundingPubkey.equals(kept.remoteFundingPubkey)
			).to.equal(true);
			expect(back.localOffsetMsat).to.equal(kept.localOffsetMsat);
			expect(back.remoteOffsetMsat).to.equal(kept.remoteOffsetMsat);
			expect(back.localCommitmentNumber).to.equal(kept.localCommitmentNumber);
			expect(
				back.remoteCommitmentSignature!.equals(kept.remoteCommitmentSignature!)
			).to.equal(true);
			expect(
				back.remoteHtlcSignatures!.map((b) => b.toString('hex'))
			).to.deep.equal(kept.remoteHtlcSignatures!.map((b) => b.toString('hex')));
			expect(Object.keys(back).sort()).to.deep.equal(Object.keys(kept).sort());
		}
		// The negative offset survives as a signed figure.
		const o = entriesOf(rowOf(s.p.oCh))[0].previous!;
		expect(o.localOffsetMsat).to.equal(
			entriesOf(s.p.oCh.getFullState())[0].previous!.localOffsetMsat
		);
		expect(o.localOffsetMsat < 0n).to.equal(true);

		// Without signatures (deleted past L_a) the record still round-trips,
		// and writes no signature fields.
		const unsigned = JSON.parse(
			JSON.stringify(serializeChannelState(s.p.oCh.getFullState()))
		);
		delete unsigned.unconfirmedSpliceTxs[0].previous.remoteCommitmentSignature;
		delete unsigned.unconfirmedSpliceTxs[0].previous.remoteHtlcSignatures;
		const readUnsigned = entriesOf(deserializeChannelState(unsigned))[0]
			.previous!;
		expect(readUnsigned.localCommitmentNumber).to.equal(4n);
		expect(readUnsigned).to.not.have.property('remoteCommitmentSignature');
		expect(readUnsigned).to.not.have.property('remoteHtlcSignatures');
		const rewritten = JSON.parse(
			JSON.stringify(serializeChannelState(deserializeChannelState(unsigned)))
		);
		expect(rewritten.unconfirmedSpliceTxs[0].previous).to.deep.equal(
			unsigned.unconfirmedSpliceTxs[0].previous
		);
	});

	it('a5 an old row, an entry with only the #756 fields, reads and writes back as one', () => {
		const r = recordedSplice({ zeroConf: true });
		complete(r.channel);
		const old = JSON.parse(
			JSON.stringify(serializeChannelState(r.channel.getFullState()))
		);
		old.unconfirmedSpliceTxs = old.unconfirmedSpliceTxs.map(
			(e: { txid: string; txHex: string }) => ({ txid: e.txid, txHex: e.txHex })
		);
		const oldRead = deserializeChannelState(old);
		expect(entriesOf(oldRead)).to.have.length(1);
		expect(entriesOf(oldRead)[0].txid.equals(r.spliceTxid)).to.equal(true);
		expect(Object.keys(entriesOf(oldRead)[0]).sort()).to.deep.equal([
			'txHex',
			'txid'
		]);
		const oldWritten = JSON.parse(
			JSON.stringify(serializeChannelState(oldRead))
		);
		expect(
			Object.keys(oldWritten.unconfirmedSpliceTxs[0]).sort()
		).to.deep.equal(['txHex', 'txid']);
	});

	it('a5 the downgrade: a d8f70d3f build writes each entry back as its txid and txHex alone, and this build then reads nothing kept', () => {
		// docs/SPLICE-LOCK-DEPTH.md section 3. A d8f70d3f build maps each
		// entry to its txid and txHex (serialization.ts at d8f70d3f, lines
		// 1160-1165 and 1840-1845), so its next write drops the members (the
		// contract review's probe R5 read and wrote such an entry, carrying
		// `previous` and the held `conflict` of #2248 part b, and printed
		// ["txid","txHex"]). Read back by this build, that entry keeps
		// nothing: the earlier commitment and the hold are lost, never
		// invented.
		const r = recordedSplice({ zeroConf: true });
		complete(r.channel);
		const written = JSON.parse(
			JSON.stringify(serializeChannelState(r.channel.getFullState()))
		);
		written.unconfirmedSpliceTxs[0].conflict = {
			txid: crypto.randomBytes(32).toString('hex'),
			inputIndex: 1,
			height: 195,
			at: 1_765_000_000_000
		};
		expect(Object.keys(written.unconfirmedSpliceTxs[0]).sort()).to.deep.equal([
			'conflict',
			'previous',
			'txHex',
			'txid'
		]);
		const downgraded = JSON.parse(JSON.stringify(written));
		downgraded.unconfirmedSpliceTxs = downgraded.unconfirmedSpliceTxs.map(
			(e: { txid: string; txHex: string }) => ({ txid: e.txid, txHex: e.txHex })
		);
		const upgraded = deserializeChannelState(downgraded);
		expect(entriesOf(upgraded)).to.have.length(1);
		expect(entriesOf(upgraded)[0].txid.equals(r.spliceTxid)).to.equal(true);
		expect(entriesOf(upgraded)[0]).to.not.have.property('previous');
		expect(entriesOf(upgraded)[0]).to.not.have.property('conflict');
	});

	it('a5 a malformed kept record is dropped on read: the entry and the channel row still load', () => {
		const s = setup(2248_65, PASS);
		const written = JSON.stringify(
			serializeChannelState(s.p.oCh.getFullState())
		);
		const malformed: Array<[string, (p: Record<string, unknown>) => void]> = [
			[
				'no commitment number',
				(p): void => {
					delete p.localCommitmentNumber;
				}
			],
			[
				'a txid of the wrong length',
				(p): void => {
					p.fundingTxid = 'abcd';
				}
			],
			[
				'a signature that is not hex',
				(p): void => {
					p.remoteCommitmentSignature = 'zz'.repeat(64);
				}
			],
			[
				'an HTLC signature list that is not a list',
				(p): void => {
					p.remoteHtlcSignatures = 'ab';
				}
			],
			[
				'an output index as a string',
				(p): void => {
					p.fundingOutputIndex = '1';
				}
			],
			[
				'a signed feerate as a string',
				(p): void => {
					p.lastSignedCommitFeeratePerKw = '253';
				}
			]
		];
		for (const [label, spoil] of malformed) {
			const row = JSON.parse(written);
			spoil(row.unconfirmedSpliceTxs[0].previous);
			let read: IChannelState | undefined;
			expect(() => {
				read = deserializeChannelState(row);
			}, label).to.not.throw();
			const entries = entriesOf(read!);
			expect(entries, label).to.have.length(1);
			expect(entries[0].txid.equals(s.spliceTxid), label).to.equal(true);
			expect(entries[0], label).to.not.have.property('previous');
		}
		// The shape this build writes still reads whole.
		const whole = entriesOf(deserializeChannelState(JSON.parse(written)))[0];
		expect(whole.previous?.remoteCommitmentSignature).to.not.equal(undefined);
		expect(whole.previous?.lastSignedCommitFeeratePerKw).to.be.a('number');
	});

	it('a6 the commitment_signed that moves L past L_a deletes the kept signatures in the write the revoke waits on, and keeps the rest', () => {
		const s = setup(2248_70, PASS);
		const keptBefore = {
			opener: entriesOf(s.p.oCh.getFullState())[0].previous!,
			acceptor: entriesOf(s.p.aCh.getFullState())[0].previous!
		};
		expect(keptBefore.opener.remoteCommitmentSignature).to.not.equal(undefined);
		expect(keptBefore.acceptor.remoteCommitmentSignature).to.not.equal(
			undefined
		);
		// No row is ever written past L_a with the signatures still in it.
		const written: Array<{ who: string; L: bigint; signed: boolean }> = [];
		for (const [who, m] of [
			['opener', s.p.om],
			['acceptor', s.p.am]
		] as Array<[string, ChannelManager]>) {
			onPersist(m, (request) => {
				const state = request.channel.getFullState();
				const kept = entriesOf(state)[0]?.previous;
				if (!kept) return;
				written.push({
					who,
					L: state.localCommitmentNumber,
					signed: kept.remoteCommitmentSignature !== undefined
				});
			});
		}
		const b = [...s.p.aCh.getFullState().htlcs.values()].find((h) =>
			h.paymentHash.equals(sha(s.preB))
		)!;
		expect(s.p.am.fulfillHtlc(s.p.id, b.id, s.preB).ok).to.equal(true);
		expect(nums(s.opener.ch).L).to.equal(5n);
		expect(nums(s.acceptor.ch).L).to.equal(5n);
		for (const who of ['opener', 'acceptor']) {
			const mine = written.filter((w) => w.who === who);
			expect(
				mine.some((w) => w.L === 5n),
				`${who} wrote at L 5`
			).to.equal(true);
			expect(
				mine.filter((w) => w.L > 4n && w.signed),
				`${who}: a row past L_a still signed`
			).to.deep.equal([]);
		}
		for (const [label, ch, before] of [
			['opener', s.p.oCh, keptBefore.opener],
			['acceptor', s.p.aCh, keptBefore.acceptor]
		] as Array<[string, Channel, IKept]>) {
			const kept = entriesOf(ch.getFullState())[0].previous;
			expect(kept, `${label}: the record stays`).to.not.equal(undefined);
			expect(kept).to.not.have.property('remoteCommitmentSignature');
			expect(kept).to.not.have.property('remoteHtlcSignatures');
			expect(kept!.localCommitmentNumber, `${label}: L_a kept`).to.equal(4n);
			expect(kept!.fundingTxid.equals(before.fundingTxid)).to.equal(true);
			expect(kept!.fundingOutputIndex).to.equal(before.fundingOutputIndex);
			expect(kept!.fundingSatoshis).to.equal(before.fundingSatoshis);
			expect(
				kept!.remoteFundingPubkey.equals(before.remoteFundingPubkey)
			).to.equal(true);
			expect(kept!.localOffsetMsat).to.equal(before.localOffsetMsat);
			expect(kept!.remoteOffsetMsat).to.equal(before.remoteOffsetMsat);
			expect(previousFundingView(rowOf(ch), 0), label).to.equal(null);
			const row = JSON.stringify(serializeChannelState(ch.getFullState()));
			expect(
				row.includes(before.remoteCommitmentSignature!.toString('hex'))
			).to.equal(false);
		}
	});

	it("a6 with two stacked entries, the round past L_a deletes both entries' signatures before the revoke and keeps their numbers", () => {
		// The diff review's probe D5.
		const s = setup(2248_75, PASS);
		spliceIn(s.p, 50_000n);
		const written: Array<{ who: string; L: bigint; signed: number }> = [];
		for (const [who, m] of [
			['opener', s.p.om],
			['acceptor', s.p.am]
		] as Array<[string, ChannelManager]>) {
			onPersist(m, (request) => {
				const state = request.channel.getFullState();
				written.push({
					who,
					L: state.localCommitmentNumber,
					signed: entriesOf(state).filter(
						(e) => e.previous?.remoteCommitmentSignature !== undefined
					).length
				});
			});
		}
		const b = [...s.p.aCh.getFullState().htlcs.values()].find((h) =>
			h.paymentHash.equals(sha(s.preB))
		)!;
		expect(s.p.am.fulfillHtlc(s.p.id, b.id, s.preB).ok).to.equal(true);
		for (const ch of [s.p.oCh, s.p.aCh]) {
			expect(nums(ch).L).to.equal(5n);
			const entries = entriesOf(ch.getFullState());
			expect(entries).to.have.length(2);
			for (const e of entries) {
				expect(e.previous).to.not.have.property('remoteCommitmentSignature');
				expect(e.previous).to.not.have.property('remoteHtlcSignatures');
				expect(e.previous!.localCommitmentNumber).to.equal(4n);
			}
			expect(previousFundingView(rowOf(ch), 0)).to.equal(null);
			expect(previousFundingView(rowOf(ch), 1)).to.equal(null);
		}
		for (const who of ['opener', 'acceptor']) {
			expect(
				written.some((w) => w.who === who && w.L === 5n),
				`${who} wrote at L 5`
			).to.equal(true);
		}
		expect(written.filter((w) => w.L > 4n && w.signed > 0)).to.deep.equal([]);
	});
});
