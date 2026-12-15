/**
 * A node's own spend is not bid again at the block that confirms it.
 *
 * The watcher hands each header to the channel manager at once, and learns
 * of the spends in that block later, from the scripthash scans the block
 * starts. A raise decided at the header (a sweep rebuilt at a higher rate,
 * an anchor HTLC's fee attach issued again, a commitment's CPFP child
 * re-bid) therefore bid against the node's own spend whenever that spend
 * confirmed in the very block that made the raise due: the chain refused
 * the rebuild 13 times and the node reported a permanent failure, and a
 * CPFP child was paid for a parent that had confirmed. A raise now waits
 * for the spends it bids for to be read.
 *
 * Two channel managers, each with its own chain watcher on one TestChain
 * (as tests/lightning/helpers/ordinary-force-close.ts has them). Alice
 * force closes with one HTLC she offered still in flight.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChainWatcher } from '../../src/lightning/chain/chain-watcher';
import type { ChainMonitor } from '../../src/lightning/chain/chain-monitor';
import { signRemoteCommitment } from '../../src/lightning/channel/commitment-builder';
import { isTaprootChannel } from '../../src/lightning/channel/types';
import type { IChannelState } from '../../src/lightning/channel/channel-state';
import { createFundingScript } from '../../src/lightning/script/funding';
import { createTaprootFundingScript } from '../../src/lightning/script/funding-taproot';
import {
	ITrackedOutput,
	OutputStatus,
	OutputType
} from '../../src/lightning/chain/types';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { ecc } from '../../src/utils/ecc';
import { configOf, privAt, seedFor } from './helpers/taproot-revoked-fixture';
import { TestChain, TestChainBackend } from './helpers/auxiliary-chain';

const sha = (value: Buffer | string): Buffer =>
	crypto.createHash('sha256').update(value).digest();

/** Let every promise the chain's news started run to its end. */
const settle = async (): Promise<void> => {
	for (let turn = 0; turn < 12; turn++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
};

/** The spend check a watcher hands its channel manager (when it does). */
type Check = (what: {
	outputs: ReadonlyArray<{ txid: string; outputIndex: number }>;
	channels: ReadonlyArray<Buffer>;
}) => Promise<void>;

/** Forty-eight confirmed coins for fee bumps, spent in order. */
function feeWallet(chain: TestChain, label: string): IFundingProvider {
	const key = sha(`raise fee key ${label}`);
	const pubkey = Buffer.from(ecc.pointFromScalar(key, true)!);
	const script = bitcoin.payments.p2wpkh({ pubkey }).output!;
	const coins = new bitcoin.Transaction();
	coins.version = 2;
	coins.addInput(sha(`raise fee coins ${label}`), 0);
	for (let index = 0; index < 48; index++) coins.addOutput(script, 50_000);
	chain.seed(coins);
	const txid = coins.getId();
	const prevTx = coins.toBuffer();
	return {
		selectFeeBumpInputs: async () => {
			let index = 0;
			while (index < 48 && chain.spender(txid, index)) index++;
			return {
				inputs: [
					{
						prevTx,
						prevOutputIndex: index,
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

type Kind = 'static_remotekey' | 'anchors' | 'taproot';

interface IWorld {
	chain: TestChain;
	alice: ChannelManager;
	bob: ChannelManager;
	backend: TestChainBackend;
	bobBackend: TestChainBackend;
	aliceWatcher: ChainWatcher;
	id: Buffer;
	errors: string[];
	permanent: string[];
	/** What Alice's backend kept back instead of publishing, as hex. */
	stash: string[];
	stashIf: (tx: bitcoin.Transaction) => boolean;
	commitment?: bitcoin.Transaction;
	stop: () => void;
}

interface IWorldOptions {
	/** Blocks from the tip to the expiry of Alice's HTLC. */
	htlcExpiry?: number;
	/** Wraps the spend check Alice's watcher hands her manager. */
	wrapCheck?: (check: Check) => Check;
}

async function world(
	kind: Kind,
	tag: string,
	options: IWorldOptions = {}
): Promise<IWorld> {
	const chain = new TestChain();
	chain.witnessScriptsOnTrust = kind !== 'taproot';
	const backends = {
		alice: new TestChainBackend(chain),
		bob: new TestChainBackend(chain)
	};
	const errors: string[] = [];
	const permanent: string[] = [];
	const config = (
		name: 'alice' | 'bob'
	): ReturnType<typeof configOf> & Record<string, unknown> => {
		const seed = seedFor(name === 'alice' ? 4400 : 4401);
		return {
			...configOf(seed, kind === 'taproot' && name === 'alice'),
			...(kind === 'anchors' ? { preferAnchors: true } : {}),
			revocationBasepointSecret: privAt(seed, 1),
			paymentBasepointSecret: privAt(seed, 2),
			delayedPaymentBasepointSecret: privAt(seed, 3)
		};
	};
	const configs = { alice: config('alice'), bob: config('bob') };
	const managers = {
		alice: new ChannelManager(configs.alice),
		bob: new ChannelManager(configs.bob)
	};
	const pubkeys = {
		alice: configs.alice.localBasepoints.fundingPubkey,
		bob: configs.bob.localBasepoints.fundingPubkey
	};
	if (options.wrapCheck) {
		// Only where the manager takes a check at all.
		const target = managers.alice as unknown as {
			setSpendCheck?: (check: Check | undefined) => void;
		};
		const set = target.setSpendCheck?.bind(managers.alice);
		const wrap = options.wrapCheck;
		if (set) {
			target.setSpendCheck = (check): void =>
				set(check ? wrap(check) : undefined);
		}
	}
	const dest = (b: number): Buffer =>
		Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, b)]);
	const watchers: ChainWatcher[] = [];
	const w: Partial<IWorld> = { stash: [], stashIf: () => false };
	// Alice's backend can keep a transaction back, as a mempool that has not
	// relayed it yet.
	const publish = backends.alice.broadcastTransaction.bind(backends.alice);
	backends.alice.broadcastTransaction = async (
		hex: string
	): Promise<string> => {
		const tx = bitcoin.Transaction.fromHex(hex);
		if (w.stashIf!(tx)) {
			w.stash!.push(hex);
			return tx.getId();
		}
		return publish(hex);
	};
	for (const name of ['alice', 'bob'] as const) {
		const other = name === 'alice' ? 'bob' : 'alice';
		const source = managers[name];
		const target = managers[other];
		source.setFundingProvider(feeWallet(chain, `${tag}-${name}`));
		source.on('error', (_id: unknown, message: unknown) =>
			errors.push(`${name}: ${String(message)}`)
		);
		source.on(
			'message:outbound',
			(peer: string, type: number, payload: Buffer) => {
				if (peer === pubkeys[other].toString('hex')) {
					target.handleMessage(pubkeys[name].toString('hex'), type, payload);
				}
			}
		);
		const watcher = new ChainWatcher({
			backend: backends[name],
			channelManager: source,
			destinationScript: dest(name === 'alice' ? 0x42 : 0x43),
			getSweepFeeRatePerVbyte: (): number => 10
		});
		watcher.on('error', (e: Error) =>
			errors.push(`${name} watcher: ${e.message}`)
		);
		watcher.on('broadcast:permanent_failure', (e: Error) =>
			permanent.push(`${name}: ${e.message}`)
		);
		watcher.on('watch:output:requested', (txid: string, i: number) => {
			watcher
				.watchOutputByTxid(txid, i)
				.catch((e: Error) => errors.push(`${name} watch: ${e.message}`));
		});
		watchers.push(watcher);
		await watcher.start();
	}
	const { alice, bob } = managers;
	const channel = alice.openChannel(
		pubkeys.bob.toString('hex'),
		3_000_000n,
		1_000_000_000n
	);
	const state = channel.getFullState();
	const taproot = isTaprootChannel(state.channelType);
	const funding = new bitcoin.Transaction();
	funding.version = 2;
	funding.addInput(sha(`raise coin ${tag}`), 0);
	funding.addOutput(
		taproot
			? createTaprootFundingScript(pubkeys.alice, pubkeys.bob).p2trOutput
			: createFundingScript(pubkeys.alice, pubkeys.bob).p2wshOutput,
		3_000_000
	);
	const fundingTxid = Buffer.from(funding.getHash());
	let signature: Buffer = Buffer.alloc(64, 1);
	if (!taproot) {
		channel.setFundingOutpoint(fundingTxid, 0);
		signature = signRemoteCommitment(
			state as IChannelState,
			channel.getSigner()!,
			state.remoteCurrentPerCommitmentPoint!
		).signature;
	}
	const id = alice.createFunding(channel, fundingTxid, 0, signature);
	if (!id) throw new Error(`funding failed: ${errors.join('; ')}`);
	chain.seed(funding);
	await settle();
	chain.advance(6);
	await settle();
	const added = alice.addHtlc(
		id,
		45_000_000n,
		sha(`raise htlc ${tag}`),
		chain.height + (options.htlcExpiry ?? 40),
		Buffer.alloc(1366, 7)
	);
	if (!added.ok) throw new Error(`add: ${added.error}`);
	Object.assign(w, {
		chain,
		alice,
		bob,
		backend: backends.alice,
		bobBackend: backends.bob,
		aliceWatcher: watchers[0],
		id,
		errors,
		permanent,
		stop: () => {
			for (const watcher of watchers) watcher.stop();
			backends.alice.close();
			backends.bob.close();
		}
	});
	return w as IWorld;
}

const txidOf = (hex: string): string =>
	bitcoin.Transaction.fromHex(hex).getId();

const spends = (
	tx: bitcoin.Transaction,
	out: { txid: string; outputIndex: number }
): boolean =>
	tx.ins.some(
		(i) =>
			Buffer.from(i.hash).reverse().toString('hex') === out.txid &&
			i.index === out.outputIndex
	);

async function forceClose(w: IWorld): Promise<void> {
	let raw: Buffer | undefined;
	const grab = (tx: Buffer): void => {
		raw ??= tx;
	};
	w.alice.on('broadcast:tx', grab);
	const closed = w.alice.forceClose(
		w.id,
		Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, 0x42)]),
		10
	);
	if (!closed.ok) throw new Error(`force close: ${closed.error}`);
	w.alice.off('broadcast:tx', grab);
	w.commitment = bitcoin.Transaction.fromBuffer(raw!);
	await settle();
}

function monitorOf(m: ChannelManager, id: Buffer): ChainMonitor {
	const monitor = m.getMonitor(id);
	if (!monitor) throw new Error('no monitor');
	return monitor;
}

/** Alice's tracked output of a type, first or second level. */
function tracked(
	w: IWorld,
	type: OutputType,
	secondLevel = false
): ITrackedOutput | undefined {
	return monitorOf(w.alice, w.id)
		.getTrackedOutputs()
		.find(
			(o) =>
				o.outputType === type && (o.isSecondLevelHtlc === true) === secondLevel
		);
}

async function mine(w: IWorld, blocks = 1): Promise<void> {
	for (let i = 0; i < blocks; i++) {
		w.chain.mine();
		await settle();
	}
}

async function mineUntil(
	w: IWorld,
	done: () => boolean,
	most = 400
): Promise<void> {
	for (let i = 0; i < most && !done(); i++) await mine(w);
	if (!done()) throw new Error(`never reached; ${w.errors.join(' | ')}`);
}

/** Every spend of an output Alice sent out: kept back or published. */
function bidsOf(
	w: IWorld,
	out: { txid: string; outputIndex: number }
): string[] {
	return [...w.stash, ...w.backend.published]
		.filter((hex) => spends(bitcoin.Transaction.fromHex(hex), out))
		.map(txidOf);
}

/** The chain's refusals of a spend of an output, at a backend. */
function refusalsOf(
	backend: TestChainBackend,
	out: { txid: string; outputIndex: number }
): string[] {
	return backend.refused
		.filter((refusal) => {
			const hex = backend.published.find((h) => txidOf(h) === refusal.txid);
			return hex !== undefined && spends(bitcoin.Transaction.fromHex(hex), out);
		})
		.map((refusal) => `${refusal.txid}: ${refusal.reason}`);
}

/** Mine until Alice's output of a type has gone out, and return it. */
async function sentOut(
	w: IWorld,
	type: OutputType,
	secondLevel = false
): Promise<ITrackedOutput> {
	await mineUntil(
		w,
		() => tracked(w, type, secondLevel)?.status === OutputStatus.SPEND_BROADCAST
	);
	return tracked(w, type, secondLevel)!;
}

/**
 * The output's one spend went out, confirmed, and nothing else was bid for
 * it through 14 more blocks: no refusal, no permanent failure.
 */
async function expectOneBid(
	w: IWorld,
	type: OutputType,
	out: ITrackedOutput,
	secondLevel = false
): Promise<void> {
	await mine(w, 14);
	const bids = bidsOf(w, out);
	expect(refusalsOf(w.backend, out), 'refusals').to.deep.equal([]);
	expect(bids, 'bids').to.have.length(1);
	expect(tracked(w, type, secondLevel)!.resolutionTxid).to.equal(bids[0]);
	expect(w.permanent, 'permanent failures').to.deep.equal([]);
}

describe('A raise waits for the spends of its block to be read', function () {
	this.timeout(60_000);

	for (const [name, kind] of [
		['R1a', 'static_remotekey'],
		['R1b', 'anchors'],
		['R1c', 'taproot']
	] as const) {
		it(`${name} (${kind}): a to_local sweep confirmed in the block six after it, heard of at once, is not bid again`, async () => {
			const w = await world(kind, `r1-${kind}`);
			try {
				await forceClose(w);
				const out = await sentOut(w, OutputType.TO_LOCAL);
				w.chain.advance(6);
				await settle();
				expect(tracked(w, OutputType.TO_LOCAL)!.status).to.equal(
					OutputStatus.SPEND_CONFIRMED
				);
				await expectOneBid(w, OutputType.TO_LOCAL, out);
			} finally {
				w.stop();
			}
		});
	}

	it('R2: a sweep kept out of five blocks and confirmed in the sixth is not bid again', async () => {
		const w = await world('static_remotekey', 'r2');
		try {
			await forceClose(w);
			let toLocal: ITrackedOutput | undefined;
			w.stashIf = (tx): boolean =>
				!!toLocal && spends(tx, toLocal) && w.stash.length === 0;
			const out = await (async (): Promise<ITrackedOutput> => {
				await mineUntil(w, () => {
					toLocal ??= tracked(w, OutputType.TO_LOCAL);
					return toLocal?.status === OutputStatus.SPEND_BROADCAST;
				});
				return tracked(w, OutputType.TO_LOCAL)!;
			})();
			expect(w.stash).to.have.length(1);
			const at = out.broadcastHeight!;
			await mine(w, 5);
			w.chain.admit(bitcoin.Transaction.fromHex(w.stash[0]));
			await mine(w);
			expect(w.chain.height - at).to.equal(6);
			await expectOneBid(w, OutputType.TO_LOCAL, out);
		} finally {
			w.stop();
		}
	});

	it('R3 (anchors): an HTLC timeout whose fee attach confirmed six blocks on gets no second attach', async () => {
		const w = await world('anchors', 'r3');
		try {
			await forceClose(w);
			const out = await sentOut(w, OutputType.OFFERED_HTLC);
			w.chain.advance(6);
			await settle();
			await expectOneBid(w, OutputType.OFFERED_HTLC, out);
		} finally {
			w.stop();
		}
	});

	it('R4 (anchors): the sweep of a second-level output confirmed six blocks on is not bid again', async () => {
		const w = await world('anchors', 'r4');
		try {
			await forceClose(w);
			// The HTLC timeout's own output, delayed as to_local is.
			const out = await sentOut(w, OutputType.TO_LOCAL, true);
			w.chain.advance(6);
			await settle();
			await expectOneBid(w, OutputType.TO_LOCAL, out, true);
		} finally {
			w.stop();
		}
	});

	it("R5 (static_remotekey): the peer's claim made at the mempool sighting and confirmed with the commitment is not bid again", async () => {
		const w = await world('static_remotekey', 'r5');
		try {
			await forceClose(w);
			await mine(w, 20);
			const bobMonitor = monitorOf(w.bob, w.id);
			const claim = bobMonitor
				.getTrackedOutputs()
				.find((o) => o.outputType === OutputType.TO_REMOTE);
			expect(claim?.status).to.equal(OutputStatus.SPEND_CONFIRMED);
			expect(refusalsOf(w.bobBackend, claim!), 'refusals').to.deep.equal([]);
			expect(w.bobBackend.refused, 'all refusals at Bob').to.deep.equal([]);
			expect(w.permanent).to.deep.equal([]);
		} finally {
			w.stop();
		}
	});

	it("R10 (static_remotekey): the peer's claim made at the mempool sighting is dated from the tip and first raised six blocks after it (issue #2213)", async () => {
		const w = await world('static_remotekey', 'r10');
		try {
			// Bob's spends stay out of the mempool for good: only his raises
			// can show when he bid again.
			const kept: string[] = [];
			w.bobBackend.broadcastTransaction = async (
				hex: string
			): Promise<string> => {
				kept.push(hex);
				return txidOf(hex);
			};
			const sightedAt = w.chain.height;
			await forceClose(w);
			const claimOf = (): ITrackedOutput | undefined =>
				monitorOf(w.bob, w.id)
					.getTrackedOutputs()
					.find((o) => o.outputType === OutputType.TO_REMOTE);
			const claim = claimOf()!;
			expect(claim.status).to.equal(OutputStatus.SPEND_BROADCAST);
			expect(claim.broadcastHeight, 'dated from the tip').to.equal(sightedAt);
			const bids = (): number =>
				kept.filter((hex) => spends(bitcoin.Transaction.fromHex(hex), claim))
					.length;
			expect(bids(), 'at the sighting').to.equal(1);
			// The commitment confirms in the first of these blocks.
			await mine(w, 5);
			expect(w.chain.confirmed.has(w.commitment!.getId())).to.equal(true);
			expect(bids(), 'five blocks on').to.equal(1);
			await mine(w);
			expect(bids(), 'six blocks on').to.equal(2);
			expect(claimOf()!.broadcastHeight).to.equal(sightedAt + 6);
		} finally {
			w.stop();
		}
	});

	it('P9 (anchors): a re-armed CPFP waits for the funding spend to be read, and a commitment that confirmed unheard gets no child (issue #2213)', async () => {
		const w = await world('anchors', 'p9');
		try {
			// The commitment and every child stay out of the mempool.
			w.stashIf = (): boolean => true;
			await forceClose(w);
			const commitment = w.commitment!;
			const anchors = commitment.outs
				.map((o, outputIndex) => (o.value === 330 ? outputIndex : -1))
				.filter((outputIndex) => outputIndex >= 0)
				.map((outputIndex) => ({ txid: commitment.getId(), outputIndex }));
			const children = (): string[] =>
				[...w.stash, ...w.backend.published].filter((hex) =>
					anchors.some((anchor) =>
						spends(bitcoin.Transaction.fromHex(hex), anchor)
					)
				);
			const first = children().length;
			expect(first).to.be.greaterThan(0);
			// Away: the commitment confirms in a block Alice hears nothing of.
			w.backend.hold();
			w.chain.admit(commitment);
			w.chain.mine();
			// Back: the CPFP tracking is memory only, and a start re-arms it.
			(
				w.alice as unknown as { _pendingCommitmentCpfp: Map<string, unknown> }
			)._pendingCommitmentCpfp.delete(w.id.toString('hex'));
			expect(monitorOf(w.alice, w.id).isCommitmentConfirmed()).to.equal(false);
			w.alice.rearmCommitmentCpfp(w.id, 20);
			await settle();
			expect(children().slice(first), 'children re-armed').to.deep.equal([]);
			expect(monitorOf(w.alice, w.id).isCommitmentConfirmed()).to.equal(true);
			w.backend.release();
			await settle();
		} finally {
			w.stop();
		}
	});

	it('P10 (anchors): a re-armed CPFP for a commitment still in no block goes out once the funding spend is read', async () => {
		const w = await world('anchors', 'p10');
		try {
			w.stashIf = (): boolean => true;
			await forceClose(w);
			const commitment = w.commitment!;
			const anchors = commitment.outs
				.map((o, outputIndex) => (o.value === 330 ? outputIndex : -1))
				.filter((outputIndex) => outputIndex >= 0)
				.map((outputIndex) => ({ txid: commitment.getId(), outputIndex }));
			const children = (): string[] =>
				[...w.stash, ...w.backend.published].filter((hex) =>
					anchors.some((anchor) =>
						spends(bitcoin.Transaction.fromHex(hex), anchor)
					)
				);
			const first = children().length;
			(
				w.alice as unknown as { _pendingCommitmentCpfp: Map<string, unknown> }
			)._pendingCommitmentCpfp.delete(w.id.toString('hex'));
			w.alice.rearmCommitmentCpfp(w.id, 20);
			await settle();
			expect(children().slice(first), 'children re-armed').to.have.length(1);
			expect(
				w.stash.some((hex) => txidOf(hex) === commitment.getId()),
				'the commitment sent again'
			).to.equal(true);
		} finally {
			w.stop();
		}
	});

	for (const [name, confirmIn, rebids] of [
		['R6', 6, 0],
		['P2', 5, 0]
	] as const) {
		it(`${name} (anchors): a commitment confirmed in block ${confirmIn} of a stalled CPFP package gets no child after the first`, async () => {
			const w = await world('anchors', `cpfp-${confirmIn}`);
			try {
				// Keep the commitment and every child back: a package the
				// mempool has not taken.
				w.stashIf = (): boolean => true;
				await forceClose(w);
				const commitment = w.commitment!;
				const anchors = commitment.outs
					.map((o, outputIndex) => (o.value === 330 ? outputIndex : -1))
					.filter((outputIndex) => outputIndex >= 0)
					.map((outputIndex) => ({ txid: commitment.getId(), outputIndex }));
				const children = (): string[] =>
					[...w.stash, ...w.backend.published].filter((hex) =>
						anchors.some((anchor) =>
							spends(bitcoin.Transaction.fromHex(hex), anchor)
						)
					);
				const first = children().length;
				expect(first).to.be.greaterThan(0);
				// The node's per-block work, after the watcher's block: the
				// re-bid at a rate above the first child's.
				for (let block = 1; block <= 6; block++) {
					if (block === confirmIn) {
						w.stashIf = (): boolean => false;
						w.chain.admit(commitment);
					}
					w.chain.mine();
					w.alice.reCpfpStuckCommitments(w.chain.height, block === 6 ? 20 : 10);
					await settle();
				}
				await settle();
				expect(w.chain.confirmed.has(commitment.getId())).to.equal(true);
				expect(
					children().slice(first),
					'children after the first'
				).to.have.length(rebids);
			} finally {
				w.stop();
			}
		});
	}

	it('P7 (anchors): a CPFP re-bid whose funding read runs past the next block starts no second one', async () => {
		let hold = false;
		const held: Array<() => void> = [];
		const w = await world('anchors', 'p7', {
			wrapCheck:
				(check) =>
				(what): Promise<void> => {
					const read = check(what);
					if (!hold || what.channels.length === 0) return read;
					return new Promise<void>((resolve) =>
						held.push(() => void read.then(resolve))
					);
				}
		});
		try {
			// The commitment and every child stay out of the mempool.
			w.stashIf = (): boolean => true;
			await forceClose(w);
			const commitment = w.commitment!;
			const anchors = commitment.outs
				.map((o, outputIndex) => (o.value === 330 ? outputIndex : -1))
				.filter((outputIndex) => outputIndex >= 0)
				.map((outputIndex) => ({ txid: commitment.getId(), outputIndex }));
			const children = (): string[] =>
				[...w.stash, ...w.backend.published].filter((hex) =>
					anchors.some((anchor) =>
						spends(bitcoin.Transaction.fromHex(hex), anchor)
					)
				);
			const first = children().length;
			hold = true;
			// The stall's re-bid at a higher rate, then the next block's pass
			// while its read still runs.
			for (let block = 1; block <= 7; block++) {
				w.chain.mine();
				w.alice.reCpfpStuckCommitments(w.chain.height, block >= 6 ? 20 : 10);
				await settle();
			}
			hold = false;
			held.splice(0).forEach((release) => release());
			await settle();
			expect(
				children().slice(first),
				'children after the first'
			).to.have.length(1);
		} finally {
			w.stop();
		}
	});

	it("R7: a block's scripthash news heard before its header still leaves its spend unbid", async () => {
		const w = await world('static_remotekey', 'r7');
		try {
			await forceClose(w);
			const out = await sentOut(w, OutputType.TO_LOCAL);
			// The block's news reaches Alice scripts first, then its header,
			// in one go: the scans the scripts start are still reading when
			// the header is handled, as reads from a server are.
			const history = w.backend.getScriptHashHistory.bind(w.backend);
			w.backend.getScriptHashHistory = async (
				hash: string
			): Promise<Array<{ txid: string; height: number }>> => {
				await new Promise<void>((resolve) => setImmediate(resolve));
				return history(hash);
			};
			const heldScripts: string[] = [];
			const heldBlocks: number[] = [];
			const announceBlock = w.backend.announceBlock.bind(w.backend);
			const announceScript = w.backend.announceScript.bind(w.backend);
			w.backend.announceBlock = (height: number): void => {
				heldBlocks.push(height);
			};
			w.backend.announceScript = (hash: string): void => {
				heldScripts.push(hash);
			};
			w.chain.advance(6);
			w.backend.announceBlock = announceBlock;
			w.backend.announceScript = announceScript;
			for (const hash of heldScripts) announceScript(hash);
			for (const height of heldBlocks) announceBlock(height);
			await settle();
			await expectOneBid(w, OutputType.TO_LOCAL, out);
		} finally {
			w.stop();
		}
	});

	it('R8: a read held past the next header raises nothing that header has not read', async () => {
		// Alice's HTLC times out one block after her to_local sweep goes out,
		// so the two are due one block apart.
		let holdNext = false;
		const held: Array<() => void> = [];
		const w = await world('anchors', 'r8', {
			htlcExpiry: 146,
			wrapCheck:
				(check) =>
				(what): Promise<void> => {
					const read = check(what);
					if (!holdNext) return read;
					holdNext = false;
					return new Promise<void>((resolve) =>
						held.push(() => void read.then(resolve))
					);
				}
		});
		try {
			await forceClose(w);
			let toLocal: ITrackedOutput | undefined;
			let timeout: ITrackedOutput | undefined;
			// The sweep is kept back for good; the timeout until it confirms.
			w.stashIf = (tx): boolean =>
				(!!toLocal && spends(tx, toLocal) && bidsOf(w, toLocal).length === 0) ||
				(!!timeout && spends(tx, timeout) && bidsOf(w, timeout).length === 0);
			await mineUntil(w, () => {
				toLocal ??= tracked(w, OutputType.TO_LOCAL);
				timeout ??= tracked(w, OutputType.OFFERED_HTLC);
				return (
					toLocal?.status === OutputStatus.SPEND_BROADCAST &&
					timeout?.status === OutputStatus.SPEND_BROADCAST
				);
			});
			const sweepAt = tracked(w, OutputType.TO_LOCAL)!.broadcastHeight!;
			const timeoutAt = tracked(w, OutputType.OFFERED_HTLC)!.broadcastHeight!;
			expect(timeoutAt - sweepAt).to.equal(1);
			while (w.chain.height < sweepAt + 5) await mine(w);
			// The sweep is due at this block; its read is held.
			holdNext = true;
			await mine(w);
			// Where the manager takes a check at all, that read is held.
			const takesCheck =
				typeof (w.alice as unknown as { setSpendCheck?: unknown })
					.setSpendCheck === 'function';
			expect(held).to.have.length(takesCheck ? 1 : 0);
			// The timeout confirms in the next block, where it is due too.
			const timeoutHex = w.stash.find((hex) =>
				spends(bitcoin.Transaction.fromHex(hex), timeout!)
			)!;
			w.chain.admit(bitcoin.Transaction.fromHex(timeoutHex));
			w.chain.mine();
			held.splice(0).forEach((release) => release());
			await settle();
			const sweep = tracked(w, OutputType.TO_LOCAL)!;
			expect(refusalsOf(w.backend, timeout!), 'refusals').to.deep.equal([]);
			expect(bidsOf(w, timeout!), 'timeout bids').to.have.length(1);
			expect(sweep.broadcastHeight).to.equal(w.chain.height);
			expect(bidsOf(w, sweep), 'sweep bids').to.have.length(2);
		} finally {
			w.stop();
		}
	});

	it('P1: a sweep kept back for good is raised six blocks on, and the raise becomes the resolution', async () => {
		const w = await world('static_remotekey', 'p1');
		try {
			await forceClose(w);
			let toLocal: ITrackedOutput | undefined;
			w.stashIf = (tx): boolean =>
				!!toLocal && spends(tx, toLocal) && w.stash.length === 0;
			await mineUntil(w, () => {
				toLocal ??= tracked(w, OutputType.TO_LOCAL);
				return toLocal?.status === OutputStatus.SPEND_BROADCAST;
			});
			const out = tracked(w, OutputType.TO_LOCAL)!;
			const at = out.broadcastHeight!;
			await mine(w, 6);
			const bids = bidsOf(w, out);
			expect(bids, 'bids').to.have.length(2);
			expect(tracked(w, OutputType.TO_LOCAL)!.broadcastHeight).to.equal(at + 6);
			await mine(w);
			expect(tracked(w, OutputType.TO_LOCAL)!.resolutionTxid).to.equal(bids[1]);
			expect(refusalsOf(w.backend, out)).to.deep.equal([]);
		} finally {
			w.stop();
		}
	});

	it('P3: a spend found at the raise height, then evicted, is re-armed and raised six blocks later', async () => {
		const w = await world('static_remotekey', 'p3');
		try {
			await forceClose(w);
			const out = await sentOut(w, OutputType.TO_LOCAL);
			w.chain.advance(6);
			await settle();
			const found = tracked(w, OutputType.TO_LOCAL)!;
			expect(found.status).to.equal(OutputStatus.SPEND_CONFIRMED);
			const sweepTxid = found.resolutionTxid!;
			const before = bidsOf(w, out).length;
			// The block that held the sweep is gone: the backend no longer shows
			// it, and the watcher reports the eviction.
			const history = w.backend.getScriptHashHistory.bind(w.backend);
			w.backend.getScriptHashHistory = async (
				hash: string
			): Promise<Array<{ txid: string; height: number }>> =>
				(await history(hash)).filter((entry) => entry.txid !== sweepTxid);
			w.alice.handleOutputUnspent(out.txid, out.outputIndex);
			await settle();
			const rearmed = tracked(w, OutputType.TO_LOCAL)!;
			expect(rearmed.status).to.equal(OutputStatus.SPEND_BROADCAST);
			expect(rearmed.broadcastHeight).to.equal(w.chain.height);
			const rearmedAt = w.chain.height;
			await mine(w, 6);
			expect(tracked(w, OutputType.TO_LOCAL)!.broadcastHeight).to.equal(
				rearmedAt + 6
			);
			expect(bidsOf(w, out).length).to.be.greaterThan(before);
		} finally {
			w.stop();
		}
	});

	it('P4: a read that never answers holds a raise back 60 seconds, not for good', async () => {
		const w = await world('static_remotekey', 'p4');
		let clock: sinon.SinonFakeTimers | undefined;
		try {
			await forceClose(w);
			let toLocal: ITrackedOutput | undefined;
			w.stashIf = (tx): boolean => !!toLocal && spends(tx, toLocal);
			await mineUntil(w, () => {
				toLocal ??= tracked(w, OutputType.TO_LOCAL);
				return toLocal?.status === OutputStatus.SPEND_BROADCAST;
			});
			const out = tracked(w, OutputType.TO_LOCAL)!;
			const at = out.broadcastHeight!;
			// From here every history read of Alice's backend hangs: a lost
			// response on a backend with no call timeout.
			w.backend.getScriptHashHistory = (): Promise<
				Array<{ txid: string; height: number }>
			> => new Promise(() => undefined);
			while (w.chain.height < at + 5) await mine(w);
			clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			await mine(w);
			await clock.tickAsync(60_000);
			await settle();
			expect(bidsOf(w, out), 'bids').to.have.length(2);
			expect(tracked(w, OutputType.TO_LOCAL)!.broadcastHeight).to.equal(at + 6);
		} finally {
			clock?.restore();
			w.stop();
		}
	});

	it('P5: a raise made after a read that set the monitor back to a lower block is stamped with the tip', async () => {
		let late: (() => void) | undefined;
		const w = await world('static_remotekey', 'p5', {
			wrapCheck:
				(check) =>
				async (what): Promise<void> => {
					late?.();
					late = undefined;
					await check(what);
				}
		});
		try {
			await forceClose(w);
			let toLocal: ITrackedOutput | undefined;
			w.stashIf = (tx): boolean =>
				!!toLocal && spends(tx, toLocal) && w.stash.length === 0;
			await mineUntil(w, () => {
				toLocal ??= tracked(w, OutputType.TO_LOCAL);
				return toLocal?.status === OutputStatus.SPEND_BROADCAST;
			});
			const out = tracked(w, OutputType.TO_LOCAL)!;
			const at = out.broadcastHeight!;
			while (w.chain.height < at + 5) await mine(w);
			// The read reports the spend of the HTLC output again, found late
			// in its own block, long before the sweep went out.
			const htlc = tracked(w, OutputType.OFFERED_HTLC)!;
			const spent = w.chain.confirmed.get(htlc.resolutionTxid!)!;
			expect(spent.height).to.be.lessThan(at);
			late = (): void => {
				w.alice.handleOutputSpent(
					htlc.txid,
					htlc.outputIndex,
					spent.tx,
					spent.height
				);
			};
			// Whether or not a read runs, the spend is reported in this block.
			const report = late;
			await mine(w);
			if (late === report) {
				late = undefined;
				report();
			}
			await settle();
			const after = tracked(w, OutputType.TO_LOCAL)!;
			expect(bidsOf(w, out), 'bids').to.have.length(2);
			expect(after.broadcastHeight).to.equal(w.chain.height);
		} finally {
			w.stop();
		}
	});

	it('P6: a read pending when the watcher stops raises nothing; the start after it raises', async () => {
		let hold = false;
		const held: Array<() => void> = [];
		const w = await world('static_remotekey', 'p6', {
			wrapCheck:
				(check) =>
				(what): Promise<void> => {
					const read = check(what);
					if (!hold) return read;
					return new Promise<void>((resolve) =>
						held.push(() => void read.then(resolve))
					);
				}
		});
		try {
			await forceClose(w);
			let toLocal: ITrackedOutput | undefined;
			w.stashIf = (tx): boolean =>
				!!toLocal && spends(tx, toLocal) && w.stash.length === 0;
			await mineUntil(w, () => {
				toLocal ??= tracked(w, OutputType.TO_LOCAL);
				return toLocal?.status === OutputStatus.SPEND_BROADCAST;
			});
			const out = tracked(w, OutputType.TO_LOCAL)!;
			const at = out.broadcastHeight!;
			while (w.chain.height < at + 5) await mine(w);
			hold = true;
			await mine(w);
			w.aliceWatcher.stop();
			const written: string[] = [];
			const sent: string[] = [];
			const onWrite = (idHex: string): void => {
				written.push(idHex);
			};
			const onSend = (tx: Buffer): void => {
				sent.push(bitcoin.Transaction.fromBuffer(tx).getId());
			};
			w.alice.on('monitor:updated', onWrite);
			w.alice.on('broadcast:tx', onSend);
			hold = false;
			held.splice(0).forEach((release) => release());
			await settle();
			w.alice.off('monitor:updated', onWrite);
			w.alice.off('broadcast:tx', onSend);
			expect(written, 'monitor writes while stopped').to.deep.equal([]);
			expect(sent, 'sent while stopped').to.deep.equal([]);
			await w.aliceWatcher.start();
			await settle();
			await mine(w);
			const bids = bidsOf(w, out);
			expect(bids, 'bids').to.have.length(2);
		} finally {
			w.stop();
		}
	});

	it('P8: an output with no watch that cannot be read is raised at the first header after a start, as before', async () => {
		const w = await world('static_remotekey', 'p8');
		try {
			await forceClose(w);
			let toLocal: ITrackedOutput | undefined;
			w.stashIf = (tx): boolean =>
				!!toLocal && spends(tx, toLocal) && w.stash.length === 0;
			await mineUntil(w, () => {
				toLocal ??= tracked(w, OutputType.TO_LOCAL);
				return toLocal?.status === OutputStatus.SPEND_BROADCAST;
			});
			const out = tracked(w, OutputType.TO_LOCAL)!;
			const at = out.broadcastHeight!;
			// Away while the sweep stays out of every block.
			w.aliceWatcher.stop();
			await mine(w, 6);
			// Back, with a server that cannot give the commitment now.
			const getTransaction = w.backend.getTransaction.bind(w.backend);
			w.backend.getTransaction = async (txid: string): Promise<Buffer> => {
				if (txid === out.txid) throw new Error('not available now');
				return getTransaction(txid);
			};
			await w.aliceWatcher.start();
			await settle();
			expect(bidsOf(w, out), 'bids').to.have.length(2);
			expect(tracked(w, OutputType.TO_LOCAL)!.broadcastHeight).to.equal(at + 6);
			expect(w.errors).to.deep.equal([]);
		} finally {
			w.stop();
		}
	});

	it('R9: a sweep that confirmed while the watcher was stopped is not bid again at the first header after the start', async () => {
		const w = await world('static_remotekey', 'r9');
		try {
			await forceClose(w);
			const out = await sentOut(w, OutputType.TO_LOCAL);
			const at = out.broadcastHeight!;
			// Away: the sweep confirms in the next block, unheard.
			w.aliceWatcher.stop();
			await mine(w, 6);
			expect(w.chain.height - at).to.equal(6);
			// Back: the first header comes inside start(); the node arms its
			// output watches again after it (restoreChainWatches), with a
			// server read first.
			await w.aliceWatcher.start();
			await new Promise<void>((resolve) => setImmediate(resolve));
			for (const o of monitorOf(w.alice, w.id).getTrackedOutputs()) {
				if (o.status === OutputStatus.IRREVOCABLY_RESOLVED) continue;
				const seeded = o.status === OutputStatus.SPEND_CONFIRMED;
				await w.aliceWatcher.watchOutputByTxid(
					o.txid,
					o.outputIndex,
					seeded ? o.resolutionTxid : undefined,
					seeded ? o.confirmationHeight : undefined
				);
			}
			await settle();
			await expectOneBid(w, OutputType.TO_LOCAL, out);
		} finally {
			w.stop();
		}
	});

	it('the node prepares no fee coins while an asset channel raise waits for its read', async () => {
		const seed = seedFor(4402);
		const manager = new ChannelManager(configOf(seed, false));
		const id = sha('raise stub channel');
		let release: () => void = () => undefined;
		const read = new Promise<void>((resolve) => {
			release = resolve;
		});
		const stub = {
			isFullyResolved: (): boolean => false,
			isCommitmentConfirmed: (): boolean => true,
			handleNewBlock: (): [] => [],
			stuckSpendsDue: (): Array<{ txid: string; outputIndex: number }> => [
				{ txid: '11'.repeat(32), outputIndex: 0 }
			],
			raiseStuckSpends: (): [] => [],
			getChannelState: (): Partial<IChannelState> => ({
				auxiliaryState: {} as IChannelState['auxiliaryState']
			}),
			getTrackedOutputs: (): ITrackedOutput[] => [],
			getFullState: (): Record<string, never> => ({})
		};
		(manager as unknown as { monitors: Map<string, unknown> }).monitors.set(
			id.toString('hex'),
			stub
		);
		(
			manager as unknown as { setSpendCheck?: (check: Check) => void }
		).setSpendCheck?.(() => read);
		manager.on('error', () => undefined);
		expect(manager.fixedOutputFeesWaiting()).to.equal(false);
		manager.handleNewBlock(500);
		expect(manager.fixedOutputFeesWaiting(), 'while the read runs').to.equal(
			true
		);
		release();
		await settle();
		expect(manager.fixedOutputFeesWaiting(), 'once it has settled').to.equal(
			false
		);
	});
});
