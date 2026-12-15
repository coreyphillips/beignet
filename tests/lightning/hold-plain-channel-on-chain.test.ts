/**
 * A hold parked on an ordinary channel whose commitment is on the chain.
 *
 * Such a channel takes no fail or fulfil any more ("wrong state"), and
 * nothing ended a hold from the chain on it: a cancel erred, the sweeper's
 * own cancel erred at every block for good, a settle erred, and the hold
 * stayed ACCEPTED after the chain had settled its HTLC. The part is now left
 * to the chain: a cancel answers that the resolution is pending and changes
 * nothing, a settle outside the cancel margin hands the preimage to the
 * claim there, and the hold ends by how the chain ended its HTLC.
 *
 * The two-node loopback harness of hold-invoices.test.ts, with the force
 * close told to each node by hand and no chain behind it.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	IFundingProvider,
	INodeConfig,
	PaymentStatus
} from '../../src/lightning/node/types';
import { Network } from '../../src/lightning/invoice/types';
import {
	DEFAULT_CHANNEL_CONFIG,
	BITCOIN_CHAIN_HASH
} from '../../src/lightning/channel/types';
import { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import {
	IChannelAnnouncementMessage,
	IChannelUpdateMessage,
	encodeShortChannelId
} from '../../src/lightning/gossip/types';
import { ITrackedOutput, OutputType } from '../../src/lightning/chain/types';
import { serializeChainMonitorState } from '../../src/lightning/storage/serialization';
import { ecc } from '../../src/utils/ecc';

// ─────────────── Harness (as hold-invoices.test.ts) ───────────────

const sha = (value: Buffer | string): Buffer =>
	crypto.createHash('sha256').update(value).digest();

/** Let a claim's fee attach, which asks the wallet first, go out. */
const settle = async (): Promise<void> => {
	for (let turn = 0; turn < 8; turn++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
};

function makeSeed(id: number): Buffer {
	return sha(Buffer.from(`hold-invoice-seed-${id}`));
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

function createNode(
	seedId: number,
	taproot: boolean,
	anchors = true
): LightningNode {
	const seed = makeSeed(seedId);
	const keyed = (tag: Buffer): Buffer =>
		crypto.createHash('sha256').update(seed).update(tag).digest();
	const config: INodeConfig = {
		preferTaproot: taproot,
		preferAnchors: anchors,
		nodePrivateKey: keyed(Buffer.from('node-identity')),
		network: Network.REGTEST,
		channelConfig: { ...DEFAULT_CHANNEL_CONFIG },
		channelBasepoints: makeBasepoints(seed),
		perCommitmentSeed: makeSeed(seedId + 100),
		fundingPrivkey: keyed(Buffer.from([0])),
		htlcBasepointSecret: keyed(Buffer.from([4]))
	};
	return new LightningNode(config);
}

function connectNodes(a: LightningNode, b: LightningNode): void {
	const route = (from: LightningNode, to: LightningNode): void => {
		from.on('message:outbound', (pk: string, type: number, payload: Buffer) => {
			if (pk === to.getNodeId())
				to.handlePeerMessage(from.getNodeId(), type, payload);
		});
	};
	route(a, b);
	route(b, a);
}

function openReadyChannel(alice: LightningNode, bob: LightningNode): Buffer {
	const channel = alice.openChannel(bob.getNodeId(), 1_000_000n);
	const channelId = alice.createFunding(
		channel,
		crypto.randomBytes(32),
		0,
		crypto.randomBytes(64)
	)!;
	alice.handleFundingConfirmed(channelId);
	bob.handleFundingConfirmed(channelId);
	return channelId;
}

const scidAt = (i: number): Buffer =>
	encodeShortChannelId({ block: 500, txIndex: i + 1, outputIndex: 0 });

/** Direct alice->bob channels on Alice's graph, one SCID each. */
function buildGraph(
	alice: LightningNode,
	bob: LightningNode,
	channelIds: Buffer[]
): void {
	const alicePubkey = Buffer.from(alice.getNodeId(), 'hex');
	const bobPubkey = Buffer.from(bob.getNodeId(), 'hex');
	const aliceIsNode1 = Buffer.compare(alicePubkey, bobPubkey) < 0;
	channelIds.forEach((channelId, i) => {
		const announcement: IChannelAnnouncementMessage = {
			nodeSignature1: Buffer.alloc(64),
			nodeSignature2: Buffer.alloc(64),
			bitcoinSignature1: Buffer.alloc(64),
			bitcoinSignature2: Buffer.alloc(64),
			features: Buffer.alloc(0),
			chainHash: BITCOIN_CHAIN_HASH,
			shortChannelId: scidAt(i),
			nodeId1: aliceIsNode1 ? alicePubkey : bobPubkey,
			nodeId2: aliceIsNode1 ? bobPubkey : alicePubkey,
			bitcoinKey1: Buffer.alloc(33, 2),
			bitcoinKey2: Buffer.alloc(33, 3)
		};
		alice.getGraph().addChannelAnnouncement(announcement);
		const update: IChannelUpdateMessage = {
			signature: Buffer.alloc(64),
			chainHash: BITCOIN_CHAIN_HASH,
			shortChannelId: scidAt(i),
			timestamp: Math.floor(Date.now() / 1000),
			messageFlags: 1,
			channelFlags: 0,
			cltvExpiryDelta: 40,
			htlcMinimumMsat: 1000n,
			feeBaseMsat: 1000,
			feeProportionalMillionths: 1,
			htlcMaximumMsat: 1_000_000_000n
		};
		alice.getGraph().applyChannelUpdate(update);
		alice.getGraph().applyChannelUpdate({ ...update, channelFlags: 1 });
		alice.registerChannelScid(channelId, scidAt(i));
	});
}

/** Fee coins for the claims' fee attach, with no chain behind them. */
function feeWallet(label: string): IFundingProvider {
	const key = sha(`hold fee key ${label}`);
	const pubkey = Buffer.from(ecc.pointFromScalar(key, true)!);
	const script = bitcoin.payments.p2wpkh({ pubkey }).output!;
	let next = 0;
	return {
		selectFeeBumpInputs: async () => {
			const coin = new bitcoin.Transaction();
			coin.version = 2;
			coin.addInput(sha(`hold fee coin ${label} ${next++}`), 0);
			coin.addOutput(script, 50_000);
			return {
				inputs: [
					{
						prevTx: coin.toBuffer(),
						prevOutputIndex: 0,
						value: 50_000n,
						sequence: 0xfffffffd,
						confirmed: true,
						signWitness: (
							tx: bitcoin.Transaction,
							i: number,
							value: bigint
						): Buffer[] => {
							const hashType = bitcoin.Transaction.SIGHASH_ALL;
							const digest = tx.hashForWitnessV0(
								i,
								bitcoin.payments.p2pkh({ pubkey }).output!,
								Number(value),
								hashType
							);
							return [
								bitcoin.script.signature.encode(
									Buffer.from(ecc.sign(digest, key)),
									hashType
								),
								pubkey
							];
						}
					}
				],
				changeScript: script
			};
		}
	} as unknown as IFundingProvider;
}

// ─────────────── The scene ───────────────

const DEST = Buffer.concat([
	Buffer.from('0014', 'hex'),
	Buffer.alloc(20, 0x44)
]);
/** The height the commitment confirms at, and the tip before it. */
const CLOSED_AT = 1001;

interface IScene {
	alice: LightningNode;
	bob: LightningNode;
	channelIds: Buffer[];
	hash: Buffer;
	preimage: Buffer;
	/** The earliest expiry of the parked parts. */
	expiry: number;
	/** Bob's node:error events, from the close on. */
	errors: string[];
	/** Bob's hold log actions, from the close on. */
	logs: string[];
	/** Bob's hold events, from the close on. */
	events: string[];
	/** What Bob's channel manager sent out, from the close on. */
	sent: bitcoin.Transaction[];
}

interface ISceneOptions {
	closer?: 'alice' | 'bob';
	taproot?: boolean;
	/** False for a static_remotekey channel. */
	anchors?: boolean;
	amountMsat?: bigint;
	/** The channel each part is paid over (index into the channels opened). */
	parts?: number[];
}

function scene(seed: number, options: ISceneOptions = {}): IScene {
	const parts = options.parts ?? [0];
	const taproot = options.taproot === true;
	const amountMsat = options.amountMsat ?? 5_000_000n;
	const anchors = options.anchors !== false;
	const alice = createNode(seed, taproot, anchors);
	const bob = createNode(seed + 1, taproot, anchors);
	connectNodes(alice, bob);
	alice.handleNewBlock(CLOSED_AT - 1);
	bob.handleNewBlock(CLOSED_AT - 1);
	bob.getChannelManager().setFundingProvider(feeWallet(`bob ${seed}`));
	const channelIds: Buffer[] = [];
	for (let i = 0; i <= Math.max(...parts); i++) {
		channelIds.push(openReadyChannel(alice, bob));
	}
	buildGraph(alice, bob, channelIds);
	const preimage = crypto.randomBytes(32);
	const hash = sha(preimage);
	const invoice = bob.createInvoice({
		amountMsat,
		description: 'hold on a plain channel on chain',
		hold: true,
		paymentHash: hash
	});
	if (parts.length === 1) {
		alice.sendPayment(invoice.bolt11);
	} else {
		for (const i of parts) {
			alice.sendPaymentToRoute(
				{
					hops: [
						{
							pubkey: Buffer.from(bob.getNodeId(), 'hex'),
							shortChannelId: scidAt(i),
							amountToForwardMsat: amountMsat / BigInt(parts.length),
							outgoingCltvValue: 40
						}
					]
				},
				hash,
				40,
				invoice.paymentSecret,
				amountMsat
			);
		}
	}
	expect(bob.listHeldHtlcs().map((h) => h.htlcCount)).to.deep.equal([
		parts.length
	]);
	const expiries: number[] = [];
	for (const channelId of channelIds) {
		const state = bob.getChannelManager().getChannel(channelId)!.getFullState();
		for (const [key, htlc] of state.htlcs) {
			if (key.startsWith('received-')) expiries.push(htlc.cltvExpiry);
		}
	}
	const expiry = Math.min(...expiries);
	const s: IScene = {
		alice,
		bob,
		channelIds,
		hash,
		preimage,
		expiry,
		errors: [],
		logs: [],
		events: [],
		sent: []
	};
	const closing = options.closer === 'alice' ? alice : bob;
	let raw: Buffer | undefined;
	const grab = (tx: Buffer): void => {
		raw ??= tx;
	};
	closing.getChannelManager().on('broadcast:tx', grab);
	const closed = closing.forceCloseChannel(channelIds[0], DEST);
	expect(closed.ok, closed.error).to.equal(true);
	closing.getChannelManager().off('broadcast:tx', grab);
	const commitment = bitcoin.Transaction.fromBuffer(raw!);
	bob.on('node:error', (e: { code: string; message: string }) =>
		s.errors.push(`${e.code}: ${e.message}`)
	);
	bob.on('log', (entry: { action?: string }) => {
		if (/held|hold/.test(String(entry.action)))
			s.logs.push(String(entry.action));
	});
	for (const name of ['hold:accepted', 'hold:settled', 'hold:cancelled']) {
		bob.on(name as 'hold:settled', () => s.events.push(name));
	}
	bob
		.getChannelManager()
		.on('broadcast:tx', (tx: Buffer) =>
			s.sent.push(bitcoin.Transaction.fromBuffer(tx))
		);
	bob.handleFundingSpent(channelIds[0], commitment, CLOSED_AT, DEST);
	if (options.closer === 'alice') {
		alice.handleFundingSpent(channelIds[0], commitment, CLOSED_AT, DEST);
	}
	bob.handleNewBlock(CLOSED_AT);
	return s;
}

/** Both nodes take each block from `from` to `to`. */
function blocks(s: IScene, from: number, to: number): void {
	for (let height = from; height <= to; height++) {
		s.bob.handleNewBlock(height);
		s.alice.handleNewBlock(height);
	}
}

function holdState(s: IScene): string | undefined {
	return s.bob
		.listHoldInvoices()
		.find((invoice) => invoice.paymentHash === s.hash.toString('hex'))?.state;
}

const count = (logs: string[], action: string): number =>
	logs.filter((logged) => logged === action).length;

/** Bob's first-level received HTLC outputs on the closed channel. */
function receivedOutputs(s: IScene): ITrackedOutput[] {
	return s.bob
		.getChannelManager()
		.getMonitor(s.channelIds[0])!
		.getTrackedOutputs()
		.filter(
			(o) => o.outputType === OutputType.RECEIVED_HTLC && !o.isSecondLevelHtlc
		);
}

const spends = (tx: bitcoin.Transaction, out: ITrackedOutput): boolean =>
	tx.ins.some(
		(i) =>
			Buffer.from(i.hash).reverse().toString('hex') === out.txid &&
			i.index === out.outputIndex
	);

/** A spend of outputs whose witness shows the preimage, or not. */
function spendOf(
	outs: ITrackedOutput[],
	preimage?: Buffer
): bitcoin.Transaction {
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	for (const out of outs) {
		tx.addInput(Buffer.from(out.txid, 'hex').reverse(), out.outputIndex);
	}
	tx.ins.forEach((input) => {
		input.witness = [
			Buffer.alloc(64, 1),
			preimage ?? Buffer.alloc(0),
			Buffer.alloc(33, 0xc0)
		];
	});
	tx.addOutput(DEST, 1_000);
	return tx;
}

/** Report a spend of each output to Bob, at a height. */
function reportSpend(
	s: IScene,
	outs: ITrackedOutput[],
	tx: bitcoin.Transaction,
	height: number
): void {
	for (const out of outs) {
		s.bob
			.getChannelManager()
			.handleOutputSpent(out.txid, out.outputIndex, tx, height);
	}
}

/**
 * The hold is still parked through `parkedUntil`, then has ended CANCELLED
 * by the last block, with one hold event and no node error.
 */
function expectCancelledByChain(s: IScene, parkedUntil: number): void {
	blocks(s, CLOSED_AT + 1, parkedUntil);
	expect(holdState(s), `at ${parkedUntil}`).to.equal('ACCEPTED');
	expect(s.events).to.deep.equal([]);
	blocks(s, parkedUntil + 1, s.expiry + 130);
	expect(holdState(s)).to.equal('CANCELLED');
	expect(s.bob.getPayment(s.hash)?.status).to.equal(PaymentStatus.FAILED);
	expect(s.bob.listHeldHtlcs()).to.deep.equal([]);
	expect(s.events).to.deep.equal(['hold:cancelled']);
	expect(s.errors, 'node errors').to.deep.equal([]);
}

/** As expectCancelledByChain, for a claim that settles it. */
function expectSettledByChain(s: IScene, parkedUntil: number): void {
	blocks(s, CLOSED_AT + 1, parkedUntil);
	expect(holdState(s), `at ${parkedUntil}`).to.equal('ACCEPTED');
	expect(s.events).to.deep.equal([]);
	blocks(s, parkedUntil + 1, s.expiry + 130);
	expect(holdState(s)).to.equal('SETTLED');
	expect(s.bob.getPayment(s.hash)?.status).to.equal(PaymentStatus.COMPLETED);
	expect(s.bob.listHeldHtlcs()).to.deep.equal([]);
	expect(s.events).to.deep.equal(['hold:settled']);
	expect(s.errors, 'node errors').to.deep.equal([]);
}

/** Settle after the close; the claim Bob's monitor makes for `out`. */
async function settleAndClaim(
	s: IScene,
	out: ITrackedOutput
): Promise<bitcoin.Transaction> {
	expect(s.bob.settleHeldHtlc(s.hash, s.preimage), 'settle').to.equal(true);
	await settle();
	expect(count(s.logs, 'held_settle_taken_on_chain')).to.equal(1);
	expect(
		s.bob
			.getChannelManager()
			.getMonitor(s.channelIds[0])!
			.getKnownPreimages()
			.has(s.hash.toString('hex'))
	).to.equal(true);
	const claim = s.sent.find((tx) => spends(tx, out));
	expect(claim, 'claim').to.not.equal(undefined);
	return claim!;
}

/**
 * Alice's own HTLC-timeout of the HTLC behind `out`, on her commitment,
 * with the preimage in place of her signature. Bob's presigned signature
 * alone opens the offered HTLC's preimage branch, and the output still
 * goes to Alice's second-level output.
 */
function aliceTimeoutWithPreimage(
	s: IScene,
	out: ITrackedOutput
): bitcoin.Transaction {
	const own = s.alice
		.getChannelManager()
		.getMonitor(s.channelIds[0])!
		.getTrackedOutputs()
		.find(
			(o) =>
				o.outputType === OutputType.OFFERED_HTLC &&
				o.txid === out.txid &&
				o.outputIndex === out.outputIndex
		);
	expect(own?.sweepTxHex, "Alice's HTLC-timeout").to.be.a('string');
	const tx = bitcoin.Transaction.fromHex(own!.sweepTxHex!);
	const index = tx.ins.findIndex(
		(input) =>
			Buffer.from(input.hash).reverse().toString('hex') === out.txid &&
			input.index === out.outputIndex
	);
	// <> <bob's signature> <alice's signature> <> <script>
	const [, bobSignature, , , script] = tx.ins[index].witness;
	tx.ins[index].witness = [bobSignature, s.preimage, script];
	// Bob's signature is good for this spend under the preimage branch.
	const { signature, hashType } = bitcoin.script.signature.decode(bobSignature);
	const bobHtlcKey = bitcoin.script
		.decompile(script)!
		.find(
			(chunk): chunk is Buffer => Buffer.isBuffer(chunk) && chunk.length === 33
		)!;
	const digest = tx.hashForWitnessV0(
		index,
		script,
		Number(out.amount),
		hashType
	);
	expect(ecc.verify(digest, bobHtlcKey, signature), 'signature').to.equal(true);
	expect(tx.locktime).to.equal(out.cltvExpiry);
	return tx;
}

// ─────────────── Tests ───────────────

describe('A hold on a plain channel on the chain is left to the chain', function () {
	this.timeout(60_000);

	for (const [name, closer, seed] of [
		['H1', 'bob', 7501],
		['H2', 'alice', 7511]
	] as const) {
		it(`${name}: a cancel after the close (${closer} closes) changes nothing, and the hold ends CANCELLED by the chain`, () => {
			const s = scene(seed, { closer });
			expect(s.bob.cancelHoldInvoice(s.hash)).to.equal(null);
			expect(s.errors, 'at the cancel').to.deep.equal([]);
			expect(s.bob.listHeldHtlcs()).to.have.length(1);
			// The expiry has passed; the commitment is 99 deep.
			expectCancelledByChain(s, CLOSED_AT + 99);
			expect(count(s.logs, 'held_cancel_refused')).to.equal(1);
		});
	}

	it('H3: with no cancel, the sweeper leaves the hold and logs no refusal', () => {
		const s = scene(7521);
		expectCancelledByChain(s, CLOSED_AT + 99);
		expect(count(s.logs, 'held_cancel_refused')).to.equal(0);
	});

	it('H4: a cancel bound to the set is refused once, then not tried at every block', () => {
		const s = scene(7531);
		expect(
			s.bob.cancelHeldHtlc(s.hash, 0x400f, 'api', true),
			'bound cancel'
		).to.equal(false);
		expect(s.errors, 'at the cancel').to.deep.equal([]);
		expectCancelledByChain(s, CLOSED_AT + 99);
		expect(count(s.logs, 'held_cancel_refused')).to.equal(1);
	});

	for (const [name, taproot, seed] of [
		['H5a', false, 7541],
		['H5b', true, 7551]
	] as const) {
		it(`${name} (${
			taproot ? 'taproot' : 'anchors'
		}): a settle after the close is taken, and the hold ends SETTLED once the claim is 100 deep`, async () => {
			const s = scene(seed, { taproot });
			const [out] = receivedOutputs(s);
			const claim = await settleAndClaim(s, out);
			reportSpend(s, [out], claim, CLOSED_AT + 2);
			// 99 deep: past the expiry, and the commitment over 100 deep.
			expectSettledByChain(s, CLOSED_AT + 2 + 99);
			expect(count(s.logs, 'held_cancel_refused')).to.equal(0);
		});
	}

	it("H6: a cancel, then the payer's timeout on the chain: CANCELLED", () => {
		const s = scene(7561);
		expect(s.bob.cancelHoldInvoice(s.hash)).to.equal(null);
		const [out] = receivedOutputs(s);
		blocks(s, CLOSED_AT + 1, s.expiry + 1);
		expect(holdState(s)).to.equal('ACCEPTED');
		reportSpend(s, [out], spendOf([out]), s.expiry + 1);
		expectCancelledByChain(s, s.expiry + 1);
	});

	it("H13: a settle taken after the close, then the payer's timeout wins the race: CANCELLED", async () => {
		const s = scene(7651);
		const [out] = receivedOutputs(s);
		expect(s.bob.settleHeldHtlc(s.hash, s.preimage), 'settle').to.equal(true);
		await settle();
		expect(count(s.logs, 'held_settle_taken_on_chain')).to.equal(1);
		// The claim never confirms; the payer's timeout does, after the expiry.
		blocks(s, CLOSED_AT + 1, s.expiry + 1);
		reportSpend(s, [out], spendOf([out]), s.expiry + 1);
		// The commitment is over 100 deep and the expiry has passed, but the
		// preimage is held: only the depth of the spend ends the part.
		blocks(s, s.expiry + 2, s.expiry + 100);
		expect(holdState(s), 'the spend 99 deep').to.equal('ACCEPTED');
		expect(s.events).to.deep.equal([]);
		blocks(s, s.expiry + 101, s.expiry + 130);
		// The set was bound to its settle, and the chain says it failed.
		expect(holdState(s)).to.equal('CANCELLED');
		expect(s.bob.getPayment(s.hash)?.status).to.equal(PaymentStatus.FAILED);
		expect(s.bob.listHeldHtlcs()).to.deep.equal([]);
		expect(s.events).to.deep.equal(['hold:cancelled']);
		expect(s.errors, 'node errors').to.deep.equal([]);
	});

	it('H7: a settle inside the cancel margin answers no, the sweeper leaves the set, and the claim settles it', async () => {
		const s = scene(7571);
		const [out] = receivedOutputs(s);
		const margin = s.expiry - 18;
		blocks(s, CLOSED_AT + 1, margin);
		expect(holdState(s)).to.equal('ACCEPTED');
		expect(s.bob.settleHeldHtlc(s.hash, s.preimage), 'settle').to.equal(false);
		await settle();
		expect(s.errors, 'at the settle').to.deep.equal([]);
		const claim = s.sent.find((tx) => spends(tx, out));
		expect(claim, 'claim').to.not.equal(undefined);
		reportSpend(s, [out], claim!, margin + 1);
		expectSettledByChain(s, margin + 1 + 99);
		expect(count(s.logs, 'held_cancel_refused')).to.equal(0);
	});

	for (const [name, taproot, seed] of [
		['H8a', false, 7581],
		['H8b', true, 7591]
	] as const) {
		it(`${name} (${
			taproot ? 'taproot' : 'anchors'
		}): a claim recorded without its transaction ends by the witness's proof, or waits without it`, async () => {
			const s = scene(seed, { taproot });
			const [out] = receivedOutputs(s);
			const claim = await settleAndClaim(s, out);
			reportSpend(s, [out], claim, CLOSED_AT + 2);
			// A row of an earlier build: nothing of the spend kept but the
			// witness's proof, where the script ends the witness.
			const [recorded] = receivedOutputs(s);
			delete recorded.resolutionTxHex;
			delete (recorded as { receivedHtlcSpendShown?: unknown })
				.receivedHtlcSpendShown;
			if (!taproot) {
				expect(recorded.receivedHtlcSpend?.preimage).to.equal(
					s.preimage.toString('hex')
				);
				expectSettledByChain(s, CLOSED_AT + 2 + 99);
				return;
			}
			// A taproot script-path claim leaves no proof: the ending is not
			// known, and the hold stays parked.
			expect(recorded.receivedHtlcSpend).to.equal(undefined);
			blocks(s, CLOSED_AT + 1, s.expiry + 130);
			expect(holdState(s)).to.equal('ACCEPTED');
			expect(s.bob.listHeldHtlcs()).to.have.length(1);
			expect(s.events).to.deep.equal([]);
			expect(s.errors, 'node errors').to.deep.equal([]);
		});
	}

	it('H9: two parts, one channel on the chain: a cancel fails the open part back, and the chain ends the other', () => {
		const s = scene(7601, { parts: [0, 1] });
		s.bob.cancelHoldInvoice(s.hash);
		expect(s.errors, 'at the cancel').to.deep.equal([]);
		expect(s.bob.listHeldHtlcs().map((h) => h.htlcCount)).to.deep.equal([1]);
		const refusedAtCancel = count(s.logs, 'held_cancel_refused');
		blocks(s, CLOSED_AT + 1, s.expiry + 130);
		expect(count(s.logs, 'held_cancel_refused')).to.equal(refusedAtCancel);
		expect(holdState(s)).to.equal('CANCELLED');
		expect(s.bob.listHeldHtlcs()).to.deep.equal([]);
		expect(s.events).to.deep.equal(['hold:cancelled']);
		expect(s.errors, 'node errors').to.deep.equal([]);
	});

	it('H10 (taproot): two parts spent by one transaction with no preimage, after a cancel: both end, CANCELLED', () => {
		const s = scene(7611, { taproot: true, parts: [0, 0] });
		expect(s.bob.cancelHoldInvoice(s.hash)).to.equal(null);
		const outs = receivedOutputs(s);
		expect(outs).to.have.length(2);
		// Reported in the commitment's own block, so that the spend, not the
		// expiry, is what ends each part.
		reportSpend(s, outs, spendOf(outs), CLOSED_AT);
		expectCancelledByChain(s, CLOSED_AT + 99);
	});

	it('H10b (taproot): two settled parts claimed by one transaction: both end, SETTLED', () => {
		const s = scene(7621, { taproot: true, parts: [0, 0] });
		expect(s.bob.settleHeldHtlc(s.hash, s.preimage), 'settle').to.equal(true);
		const outs = receivedOutputs(s);
		expect(outs).to.have.length(2);
		reportSpend(s, outs, spendOf(outs, s.preimage), CLOSED_AT + 2);
		expectSettledByChain(s, CLOSED_AT + 2 + 99);
	});

	it('H14 (taproot): one transaction claiming many parts leaves a record on each that does not grow with the batch', () => {
		const parts = 12;
		const s = scene(7661, {
			closer: 'alice',
			taproot: true,
			parts: new Array<number>(parts).fill(0),
			amountMsat: 24_000_000n
		});
		expect(s.bob.settleHeldHtlc(s.hash, s.preimage), 'settle').to.equal(true);
		const outs = receivedOutputs(s);
		expect(outs).to.have.length(parts);
		const monitor = s.bob.getChannelManager().getMonitor(s.channelIds[0])!;
		const rowBytes = (): number =>
			serializeChainMonitorState(monitor.getFullState()).length;
		const before = rowBytes();
		// A batch of script-path claims that pays its fee from a wallet
		// coin, spent first: each claim's input carries a signature, the
		// preimage, a script and a control block.
		const batch = new bitcoin.Transaction();
		batch.version = 2;
		batch.addInput(sha('hold batch fee coin'), 0);
		for (const out of outs) {
			batch.addInput(Buffer.from(out.txid, 'hex').reverse(), out.outputIndex);
		}
		batch.addOutput(DEST, 1_000);
		batch.ins.forEach((input, i) => {
			input.witness =
				i === 0
					? [Buffer.alloc(72, 3), Buffer.alloc(33, 2)]
					: [
							Buffer.alloc(64, 1),
							s.preimage,
							Buffer.alloc(100, 2),
							Buffer.alloc(65, 0xc0)
					  ];
		});
		expect(batch.byteLength()).to.be.greaterThan(parts * 250);
		reportSpend(s, outs, batch, CLOSED_AT + 2);
		// Each spent output records its status, its spend's txid and what its
		// own input showed: about 210 bytes of JSON, held twice in the row
		// (the tracked outputs and the commitment's record of them). So at
		// most 500 bytes a part, however many inputs the batch has; a copy of
		// the batch on each part would be the batch's bytes, in hex, twice.
		expect(rowBytes() - before, 'row growth').to.be.at.most(parts * 500);
		expectSettledByChain(s, CLOSED_AT + 2 + 99);
	});

	for (const [name, anchors, seed] of [
		['H15a', true, 7671],
		['H15b', false, 7681]
	] as const) {
		it(`${name} (${
			anchors ? 'anchors' : 'static_remotekey'
		}): a cancel, then Alice's HTLC-timeout with the preimage in place of her signature: CANCELLED`, () => {
			const s = scene(seed, { closer: 'alice', anchors });
			const paid: string[] = [];
			for (const event of ['invoice:settled', 'payment:received']) {
				s.bob.on(event as 'payment:received', () => paid.push(event));
			}
			expect(s.bob.cancelHoldInvoice(s.hash)).to.equal(null);
			const [out] = receivedOutputs(s);
			const timeout = aliceTimeoutWithPreimage(s, out);
			blocks(s, CLOSED_AT + 1, s.expiry + 1);
			expect(holdState(s)).to.equal('ACCEPTED');
			reportSpend(s, [out], timeout, s.expiry + 1);
			// Both records of the spend say it showed Bob no preimage.
			const [spent] = receivedOutputs(s);
			expect(spent.receivedHtlcSpendShown).to.deep.equal({
				txid: timeout.getId(),
				preimage: false
			});
			expect(spent.receivedHtlcSpend).to.deep.equal({ txid: timeout.getId() });
			blocks(s, s.expiry + 2, s.expiry + 100);
			expect(holdState(s), 'the spend 99 deep').to.equal('ACCEPTED');
			blocks(s, s.expiry + 101, s.expiry + 130);
			expect(holdState(s)).to.equal('CANCELLED');
			expect(s.bob.getPayment(s.hash)?.status).to.equal(PaymentStatus.FAILED);
			expect(s.bob.listHeldHtlcs()).to.deep.equal([]);
			expect(s.events).to.deep.equal(['hold:cancelled']);
			expect(paid).to.deep.equal([]);
			expect(s.errors, 'node errors').to.deep.equal([]);
		});
	}

	for (const [name, anchors, seed] of [
		['H16a', true, 7691],
		['H16b', false, 7701]
	] as const) {
		it(`${name} (${
			anchors ? 'anchors' : 'static_remotekey'
		}): a settle after Alice's close, and Bob's own claim on her commitment: SETTLED`, async () => {
			const s = scene(seed, { closer: 'alice', anchors });
			const [out] = receivedOutputs(s);
			expect(s.bob.settleHeldHtlc(s.hash, s.preimage), 'settle').to.equal(true);
			await settle();
			// On an anchor channel the claim waits a block for its CSV of 1.
			s.bob.handleNewBlock(CLOSED_AT + 1);
			await settle();
			const claim = s.sent.find((tx) => spends(tx, out));
			expect(claim, 'claim').to.not.equal(undefined);
			reportSpend(s, [out], claim!, CLOSED_AT + 2);
			expectSettledByChain(s, CLOSED_AT + 2 + 99);
		});
	}

	for (const [name, how, seed] of [
		['H11', 'settle', 7631],
		['H12', 'cancel', 7641]
	] as const) {
		it(`${name}: a part under the dust limit on a node with nothing of its own on the commitment (${how}) ends CANCELLED once the commitment is 100 deep`, () => {
			const s = scene(seed, { amountMsat: 200_000n });
			expect(receivedOutputs(s)).to.deep.equal([]);
			if (how === 'settle') {
				expect(s.bob.settleHeldHtlc(s.hash, s.preimage), 'settle').to.equal(
					false
				);
			} else {
				expect(s.bob.cancelHoldInvoice(s.hash)).to.equal(null);
			}
			expect(s.errors, `at the ${how}`).to.deep.equal([]);
			s.bob.handleNewBlock(CLOSED_AT + 1);
			expect(
				s.bob.getChannelManager().getMonitor(s.channelIds[0])!.isFullyResolved()
			).to.equal(true);
			expectCancelledByChain(s, CLOSED_AT + 99);
		});
	}
});
