/**
 * #2187 Step 6d, contract section 11 with v1.1 (MUST-1, MUST-3): the
 * drained stop's read over a channel of the private splice profile, LN's
 * `assetPaymentsDrain(move)` (1.1) on both nodes of 4b's `profileNodePair`
 * (helpers/asset-payments-node.ts). S, the opener, pays R.
 *
 * - D1 (5, v1.1 MUST-1): idle after the build's reconnect, `[]` and no
 *   recycle. After a round, `['reconnect']` on both sides; `move: false`
 *   recycles nothing, and a peer not connected is not recycled. At the
 *   return, the read taken right after each resume call (before its
 *   queued task runs) still holds `reconnect`; once the task ends the read
 *   is `[]` and `resumedAt` is the head's next height. With `move` the
 *   peer is recycled once a next height (a second read recycles nothing
 *   more, a round later recycles again).
 * - D1e (5, pin, diff review MUST-1): R's revocation of S's fee round
 *   lost and S's resume a no-op, so S never gets it: after R's drain and a
 *   reconnect, R still holds `['reconnect']` (S's reestablish asked for
 *   that revocation again), R recycled S a second time, and a further
 *   read recycles nothing more. D1f, with S's replay taking it, is in
 *   `asset-payments-drain-2.test.ts`.
 * - D1h (5, #2347): the same revocation lost, then R's opening depth lost
 *   to a replaced tip and set again with no reconnect: R still holds
 *   `['reconnect']`.
 * - D2 (6): a held hold-invoice HTLC holds `htlcs` on both sides;
 *   cancelled, then a second hold settled: clear of `htlcs`, then
 *   `reconnect` after the round, then `[]` after a reconnect.
 * - D3 (5): probe 6d-3's stages: the hold cancelled with both hosts'
 *   `onHtlcResolved` throwing, the fail in R's outbox: R `['outbox']`, S
 *   `['htlcs']`; committed: `undeliveredOutcomes` on both; hosts back:
 *   `reconnect`, then `[]`.
 * - D4 (6): a delivery not acked (a listener of S's `htlc:fulfilled`
 *   throws): S `['undelivered']`; the listener back, the next block
 *   delivers it.
 * - D5 (5): S's own refused record at the next height (R's
 *   `checkAssetUpdate` refuses the add once): S holds `roundInProgress`
 *   (CM's read `own: 'opener'`), R does not; `move` starts one fee round at
 *   the committed feerate, once a height, which commits, then `reconnect`,
 *   then `[]`. With the start rejecting: T1 once, as CM's `error`; a
 *   start that wrote no record starts again at the next read (diff
 *   review NOTE-3). D5c, the peer offline at the first start, is in
 *   `asset-payments-drain-2.test.ts`.
 * - D5b (6, v1.1 MUST-3): S's own dropped record (the pair lost before R's
 *   ack, as B's world of `asset-payments-going-back.test.ts`), its
 *   replacement held back by unverified funding: S holds `roundInProgress`
 *   until `replace` commits it, CM's read has no `own`, and the drain
 *   starts no round of its own.
 * - G1 (5, guard, green at base; control D2): with the switch off, an HTLC
 *   held and then an idle channel after a round: the read is `[]`, and
 *   `move` recycles nothing and starts nothing. At the base no build has
 *   the read, so only its side effects are read there.
 *
 * - D1g (stub, diff review NOTE-7): two channels with one peer, on a node
 *   made by `Object.create` with stubbed reads (no pair world holds two
 *   openings with one peer): both channels' holds are read and listed
 *   `['reconnect']`, `move` recycles the peer once, a second read recycles
 *   nothing, and one channel's next height moving recycles it once more.
 *
 * Texts are literals (helpers/asset-payments-drain.ts). Mutants are listed
 * in the worker's mutants log (the worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import {
	internals,
	payInvoice,
	profileNodePair,
	type IPairSide,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { conversionInit } from './helpers/conversion-managers';
import {
	T1_DRAIN,
	countRecycles,
	drainOf,
	drainReadOf,
	holdsOf,
	recycled,
	resumedAtOf,
	updatesOf,
	wrapResume
} from './helpers/asset-payments-drain';
import {
	LightningNode as LightningNodeClass,
	type LightningNode
} from '../../src/lightning/node/lightning-node';

type Changes = readonly { kind: string; feeratePerKw?: number }[];

const statusOf = (node: LightningNode, hash: Buffer): string | undefined =>
	internals(node).payments.get(hash.toString('hex'))?.status;

/** Both sides' holds of the pair's channel, sender first. */
const both = (w: IProfileNodePair, move = false): string[][] => [
	holdsOf(w.sender.node, w.p.channelId, move),
	holdsOf(w.receiver.node, w.p.channelId, move)
];

/** A paid invoice from S to R, settled. */
async function paid(w: IProfileNodePair, tag: string): Promise<void> {
	const inv = w.receiver.node.createInvoice({
		amountMsat: 5_000n,
		description: tag
	});
	expect(payInvoice(w, inv).status).to.equal('PENDING');
	await w.settle();
	expect(statusOf(w.sender.node, inv.paymentHash), tag).to.equal('COMPLETED');
}

/** A held hold-invoice HTLC from S to R. */
async function held(w: IProfileNodePair, tag: string): Promise<Buffer> {
	const inv = w.receiver.node.createInvoice({
		amountMsat: 5_000n,
		description: tag,
		hold: true
	});
	expect(payInvoice(w, inv).status).to.equal('PENDING');
	await w.settle();
	return inv.paymentHash;
}

/**
 * Wrap a side's update transport's `resume`: the holds read right after
 * each call returns, before its queued task runs (MUST-1's window).
 */
function holdsAtResume(side: IPairSide, id: Buffer): string[] {
	const t = updatesOf(side.manager) as unknown as {
		resume(peer: string, id: string, peerCurrent?: boolean): void;
	};
	const into: string[] = [];
	const resume = t.resume.bind(t);
	t.resume = (peer: string, hex: string, peerCurrent?: boolean): void => {
		resume(peer, hex, peerCurrent);
		try {
			into.push(holdsOf(side.node, id).join(','));
		} catch (e) {
			into.push('threw ' + (e as Error).message);
		}
	};
	return into;
}

/**
 * Wrap a side's update transport's `start`, where every fee round starts
 * (CM's `startAssetSpliceUpdate` runs it), recording its changes; while
 * `reject.value` is set the start rejects with it.
 */
function startsOf(side: IPairSide): {
	calls: Changes[];
	reject: { value?: string };
} {
	const t = updatesOf(side.manager) as unknown as {
		start(id: string, changes: Changes): Promise<void>;
	};
	const calls: Changes[] = [];
	const reject: { value?: string } = {};
	const start = t.start.bind(t);
	t.start = (id: string, changes: Changes): Promise<void> => {
		calls.push(
			changes.map((c): { kind: string; feeratePerKw?: number } => ({ ...c }))
		);
		return reject.value !== undefined
			? Promise.reject(new Error(reject.value))
			: start(id, changes);
	};
	return { calls, reject };
}

/** Give R's host a `checkAssetUpdate` that refuses a round with an add while `refusing.value`, once. */
function refuseAddOnce(w: IProfileNodePair): { value: boolean } {
	const host = w.p.dualFunding[w.receiver.side] as unknown as {
		checkAssetUpdate?: (round: { changes: { kind: string }[] }) => unknown;
	};
	const was = host.checkAssetUpdate;
	const refusing = { value: false };
	host.checkAssetUpdate = (round: { changes: { kind: string }[] }): unknown => {
		if (
			refusing.value &&
			round.changes.some((c): boolean => c.kind === 'add')
		) {
			refusing.value = false;
			throw new Error('No units');
		}
		return was?.(round);
	};
	return refusing;
}

/** The drain read where the build has it, as JSON; `[]` where it does not (G1's base). */
const drainIfBuilt = (node: LightningNode, move: boolean): string =>
	typeof (node as unknown as Record<string, unknown>).assetPaymentsDrain ===
	'function'
		? JSON.stringify(drainOf(node, move))
		: '[]';

describe("Routed asset payments: the drained stop's read (#2187 Step 6d, section 11 with v1.1, D1 to D5, D5b, G1)", function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-drain-');
	let w: IProfileNodePair | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
		s.release();
	});

	it('D1 (5, v1.1 MUST-1). idle after the reconnect: [] and no recycle; after a round reconnect on both sides, cleared only once the resume task ends; move recycles a connected peer once a next height', async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			const id = w.p.channelId;
			const sides = [w.sender, w.receiver];
			const counts = sides.map(
				(x): Map<string, number> => countRecycles(x.manager)
			);
			const recycles = (): number[] => counts.map(recycled);
			for (const x of sides)
				expect(drainOf(x.node, true), 'idle, side ' + x.side).to.deep.equal([]);
			expect(recycles(), 'idle').to.deep.equal([0, 0]);

			await paid(w, 'd1-a');
			expect(both(w), 'after a round').to.deep.equal([
				['reconnect'],
				['reconnect']
			]);
			expect(recycles(), 'move: false').to.deep.equal([0, 0]);
			w.cut();
			expect(both(w, true), 'not connected').to.deep.equal([
				['reconnect'],
				['reconnect']
			]);
			expect(recycles(), 'not connected: no recycle').to.deep.equal([0, 0]);

			// The return: established, then the queued resume; the read holds
			// until the task ends.
			const at = sides.map((x): string[] => holdsAtResume(x, id));
			await w.reconnect();
			for (const [i, reads] of at.entries()) {
				expect(reads.length, 'resume calls, side ' + i).to.be.above(0);
				expect(
					[...new Set(reads)],
					'at each resume call, side ' + i
				).to.deep.equal(['reconnect']);
			}
			expect(both(w), 'after the resume tasks').to.deep.equal([[], []]);
			for (const x of sides)
				expect(
					resumedAtOf(x.manager, w.p.id),
					'resumedAt, side ' + x.side
				).to.equal(x.store.assetSpliceUpdateHead(w.p.id).nextNumber);
			expect(recycles()).to.deep.equal([0, 0]);

			// Connected: move recycles each side's peer once a next height.
			await paid(w, 'd1-b');
			expect(both(w)).to.deep.equal([['reconnect'], ['reconnect']]);
			expect(
				drainOf(w.sender.node, true).map((e): string[] => e.holds)
			).to.deep.equal([['reconnect']]);
			expect(
				counts[0].get(w.p.nodeIds[w.receiver.side]),
				'S recycles R'
			).to.equal(1);
			expect(recycles(), 'S once').to.deep.equal([1, 0]);
			drainOf(w.sender.node, true);
			drainOf(w.sender.node, false);
			expect(recycles(), 'S once a next height').to.deep.equal([1, 0]);
			drainOf(w.receiver.node, true);
			expect(
				counts[1].get(w.p.nodeIds[w.sender.side]),
				'R recycles S'
			).to.equal(1);
			// The stand-in peer manager does not drop the link: the test does.
			w.cut();
			await w.reconnect();
			expect(both(w, true), 'reconnected').to.deep.equal([[], []]);
			expect(recycles()).to.deep.equal([1, 1]);
			// A round since then: recycled again.
			await paid(w, 'd1-c');
			expect(both(w, true)).to.deep.equal([['reconnect'], ['reconnect']]);
			expect(recycles(), 'a round later').to.deep.equal([2, 2]);
		});
	});

	it("D1g (stub, diff review NOTE-7). two channels with one peer: both read and listed ['reconnect'], move recycles the peer once; a second read nothing; one channel's next height moved, once more", () => {
		const [a, b] = [Buffer.alloc(32, 0xa1), Buffer.alloc(32, 0xb2)];
		const heights = new Map<string, bigint>([
			[a.toString('hex'), 3n],
			[b.toString('hex'), 7n]
		]);
		const reads: string[] = [];
		const recycles: string[] = [];
		const node = Object.create(LightningNodeClass.prototype) as Record<
			string,
			unknown
		>;
		Object.assign(node, {
			drainRecycled: new Map(),
			profilePaymentsOn: (): boolean => true,
			profileCandidates: (): Buffer[] => [a, b],
			profileChannel: (): boolean => true,
			getAuxiliaryChannelInfo: (): Record<string, unknown> => ({ htlcs: [] }),
			channelManager: {
				finalChannelClosing: (): boolean => false,
				assetPaymentsDrainRead: (
					id: Buffer
				): { nextHeight: bigint; committed: boolean; behind: number } => {
					reads.push(id.toString('hex'));
					return {
						nextHeight: heights.get(id.toString('hex'))!,
						committed: true,
						behind: 0
					};
				},
				getPeerForChannel: (): string => 'the-peer',
				peerManager: {
					getPeer: (): object => ({}),
					recyclePeer: (peer: string): void => {
						recycles.push(peer);
					}
				}
			}
		});
		const read = (): string[][] =>
			(node as unknown as LightningNode)
				.assetPaymentsDrain(true)
				.map((e): string[] => [e.channelId.toString('hex'), ...e.holds]);
		const listed = [
			[a.toString('hex'), 'reconnect'],
			[b.toString('hex'), 'reconnect']
		];
		expect(read(), 'both listed').to.deep.equal(listed);
		expect(reads, 'both read').to.deep.equal([
			a.toString('hex'),
			b.toString('hex')
		]);
		expect(recycles, 'the peer once').to.deep.equal(['the-peer']);
		expect(read()).to.deep.equal(listed);
		expect(recycles, 'nothing more').to.have.length(1);
		heights.set(b.toString('hex'), 8n);
		expect(read()).to.deep.equal(listed);
		expect(recycles, "b's next height moved").to.deep.equal([
			'the-peer',
			'the-peer'
		]);
	});

	it("D1c (6, pin, v1.1 MUST-1; the worker's mutants log names its mutant). a resume task that throws before its replay leaves the reconnect held; the next resume clears it", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 6 });
			await paid(w, 'd1c');
			expect(both(w), 'after a round').to.deep.equal([
				['reconnect'],
				['reconnect']
			]);
			const t = updatesOf(w.receiver.manager) as unknown as {
				remembered: (...a: unknown[]) => unknown;
			};
			const remembered = t.remembered;
			let throwing = true;
			t.remembered = function (this: unknown, ...a: unknown[]): unknown {
				if (throwing) throw new Error('test: no replay');
				return remembered.apply(this, a);
			};
			w.cut();
			await w.reconnect();
			expect(both(w), "R's resume threw before its replay").to.deep.equal([
				[],
				['reconnect']
			]);
			throwing = false;
			w.cut();
			await w.reconnect();
			expect(both(w), 'the next resume ran').to.deep.equal([[], []]);
		});
	});

	it("D1d (5, pin, v1.1 MUST-1; the worker's mutants log names its mutant). a channel with no committed round holds no reconnect, though no resume ran in this process", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			expect(
				w.receiver.store.assetSpliceUpdateHead(w.p.id).committed,
				'no round'
			).to.equal(undefined);
			await w.restart(w.receiver.side, { connect: false });
			expect(
				resumedAtOf(w.receiver.manager, w.p.id),
				'no resume in this process'
			).to.equal(undefined);
			expect(drainOf(w.receiver.node, true)).to.deep.equal([]);
		});
	});

	it("D1e (5, pin, diff review MUST-1). R's revocation of S's fee round lost: after a reconnect R holds reconnect while S lacks it, and move recycles S again once a resume found it behind", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			const S = w.sender.side,
				R = w.receiver.side;
			await paid(w, 'd1e');
			const feerate = w.p.stores[S].assetSpliceUpdateHead(w.p.id).committed!
				.feerate;
			w.p.link.drop((m): boolean => m.from === R && m.type === 133);
			await w.sender.manager.startAssetSpliceUpdate(w.p.channelId, [
				{ kind: 'fee', feeratePerKw: feerate }
			]);
			await w.settle();
			const at = w.p.stores[S].assetSpliceUpdateHead(w.p.id).inProgress!
				.stateNumber;
			expect(both(w), "R's revocation lost").to.deep.equal([
				['roundInProgress'],
				['reconnect']
			]);
			w.p.link.clearRules();
			// S replays nothing, so its round stays without R's revocation
			// whatever R1c's replay does.
			(
				updatesOf(w.sender.manager) as unknown as { resume: () => void }
			).resume = (): void => undefined;
			const counts = countRecycles(w.receiver.manager);
			drainOf(w.receiver.node, true);
			expect(recycled(counts), 'the first recycle').to.equal(1);
			w.cut();
			await w.reconnect();
			expect(
				w.p.stores[S].assetSpliceUpdateHead(w.p.id).inProgress?.stateNumber,
				"S still lacks R's revocation"
			).to.equal(at);
			expect(holdsOf(w.receiver.node, w.p.channelId, true)).to.deep.equal([
				'reconnect'
			]);
			expect(recycled(counts), 'again, the peer was behind').to.equal(2);
			drainOf(w.receiver.node, true);
			expect(recycled(counts), 'once a resume behind').to.equal(2);
		});
	});

	it("D1h (5, #2347). R's revocation of S's fee round lost, then R's opening depth lost to a replaced tip and set again: R still holds reconnect, and counts no resume behind", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			const S = w.sender.side,
				R = w.receiver.side;
			await paid(w, 'd1h');
			const feerate = w.p.stores[S].assetSpliceUpdateHead(w.p.id).committed!
				.feerate;
			w.p.link.drop((m): boolean => m.from === R && m.type === 133);
			await w.sender.manager.startAssetSpliceUpdate(w.p.channelId, [
				{ kind: 'fee', feeratePerKw: feerate }
			]);
			await w.settle();
			const lost = [['roundInProgress'], ['reconnect']];
			expect(both(w), "R's revocation lost").to.deep.equal(lost);
			w.p.link.drop((): boolean => true);
			const resumes = wrapResume(w.receiver.manager);
			const depth = (): boolean =>
				(
					w!.receiver.manager as unknown as {
						finalTransport: { hasDepth(id: string): boolean };
					}
				).finalTransport.hasDepth(w!.p.id);
			// As the chain watcher does at a replaced tip, then its next check.
			w.receiver.manager.forgetFinalFundingConfirmation(w.p.channelId);
			expect(depth(), 'the depth lost').to.equal(false);
			await w.fund(R);
			expect(depth(), 'the depth again').to.equal(true);
			expect(resumes.ended, 'which resumed the channel').to.equal(1);
			expect(both(w), 'after the resume').to.deep.equal(lost);
			expect(
				(
					updatesOf(w.receiver.manager) as unknown as {
						resumedBehind(id: string): number;
					}
				).resumedBehind(w.p.id),
				'no resume behind'
			).to.equal(0);
		});
	});

	it('D2 (6). a held hold-invoice HTLC holds htlcs on both sides; cancelled, and a second hold settled: clear of htlcs, then reconnect, then [] after a reconnect', async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 6 });
			const first = await held(w, 'd2-a');
			expect(both(w), 'held').to.deep.equal([['htlcs'], ['htlcs']]);
			expect(w.receiver.node.cancelHeldHtlc(first)).to.equal(true);
			await w.settle();
			expect(statusOf(w.sender.node, first)).to.equal('FAILED');
			expect(both(w), 'cancelled').to.deep.equal([
				['reconnect'],
				['reconnect']
			]);
			const second = await held(w, 'd2-b');
			expect(both(w), 'held again').to.deep.equal([['htlcs'], ['htlcs']]);
			expect(w.receiver.node.settleHeldHtlc(second)).to.equal(true);
			await w.settle();
			expect(statusOf(w.sender.node, second)).to.equal('COMPLETED');
			expect(both(w), 'settled').to.deep.equal([['reconnect'], ['reconnect']]);
			w.cut();
			await w.reconnect();
			expect(both(w), 'reconnected').to.deep.equal([[], []]);
		});
	});

	it("D3 (5). the fail in R's outbox with both hosts throwing: R outbox, S htlcs; committed: undeliveredOutcomes on both; hosts back: reconnect, then []", async () => {
		await withPaymentsSwitch(async () => {
			const down = { value: false };
			w = await profileNodePair(s, {
				generation: 5,
				auxiliary: {
					onHtlcResolved: (): void => {
						if (down.value) throw new Error('host down');
					}
				}
			});
			const hash = await held(w, 'd3');
			expect(both(w), 'held').to.deep.equal([['htlcs'], ['htlcs']]);
			down.value = true;
			expect(w.receiver.node.cancelHeldHtlc(hash)).to.equal(true);
			expect(both(w), 'the fail in the outbox').to.deep.equal([
				['htlcs'],
				['outbox']
			]);
			await w.settle();
			expect(both(w), 'committed, hosts down').to.deep.equal([
				['undeliveredOutcomes'],
				['undeliveredOutcomes']
			]);
			down.value = false;
			for (let i = 0; i < 3; i++) await w.block();
			expect(both(w), 'hosts back').to.deep.equal([
				['reconnect'],
				['reconnect']
			]);
			w.cut();
			await w.reconnect();
			expect(both(w), 'reconnected').to.deep.equal([[], []]);
		});
	});

	it("D4 (6). a delivery not acked (a listener of S's htlc:fulfilled throws): S undelivered; the listener back, the next block delivers it", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 6 });
			const down = { value: true };
			w.sender.manager.on('htlc:fulfilled', (): void => {
				if (down.value) throw new Error('listener down');
			});
			await paid(w, 'd4');
			expect(both(w), 'undelivered').to.deep.equal([
				['undelivered'],
				['reconnect']
			]);
			down.value = false;
			await w.block();
			expect(both(w), 'delivered').to.deep.equal([
				['reconnect'],
				['reconnect']
			]);
		});
	});

	it("D5 (5). S's own refused record: S holds roundInProgress, R does not; move starts one fee round at the committed feerate, once a height, which commits, then reconnect, then []; a rejected start is T1 once, and starts again at the next read when it formed no round", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			const refusing = refuseAddOnce(w);
			await paid(w, 'd5-a');
			const feerate = w.sender.store.assetSpliceUpdateHead(w.p.id).committed!
				.feerate;
			refusing.value = true;
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'd5-b'
			});
			payInvoice(w, inv);
			await w.settle();
			expect(refusing.value, 'refused once').to.equal(false);
			expect(statusOf(w.sender.node, inv.paymentHash)).to.equal('FAILED');
			const next = w.sender.store.assetSpliceUpdateHead(w.p.id).nextNumber;
			const read = drainReadOf(w.sender.manager, w.p.channelId);
			expect(read?.own, "S's own").to.equal('opener');
			expect(read?.nextHeight).to.equal(next);
			expect(drainReadOf(w.receiver.manager, w.p.channelId)?.own).to.equal(
				undefined
			);
			const starts = startsOf(w.sender);
			expect(both(w), 'refused').to.deep.equal([
				['roundInProgress'],
				['reconnect']
			]);
			expect(starts.calls, 'move: false starts nothing').to.deep.equal([]);
			expect(holdsOf(w.sender.node, w.p.channelId, true)).to.deep.equal([
				'roundInProgress'
			]);
			holdsOf(w.sender.node, w.p.channelId, true);
			expect(
				starts.calls,
				'one fee round at the committed feerate'
			).to.deep.equal([[{ kind: 'fee', feeratePerKw: feerate }]]);
			await w.settle();
			expect(w.sender.store.assetSpliceUpdateHead(w.p.id).nextNumber).to.equal(
				next + 1n
			);
			expect(both(w), 'the fee round committed').to.deep.equal([
				['reconnect'],
				['reconnect']
			]);
			w.cut();
			await w.reconnect();
			expect(both(w), 'reconnected').to.deep.equal([[], []]);

			// T1: the start rejects; once a height.
			refusing.value = true;
			payInvoice(
				w,
				w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'd5-c'
				})
			);
			await w.settle();
			expect(refusing.value, 'refused again').to.equal(false);
			starts.calls.length = 0;
			starts.reject.value = 'start down';
			const before = w.managerErrors[w.sender.side].length;
			expect(holdsOf(w.sender.node, w.p.channelId, true)).to.deep.equal([
				'roundInProgress'
			]);
			await w.settle();
			holdsOf(w.sender.node, w.p.channelId, true);
			await w.settle();
			const t1 = w.managerErrors[w.sender.side]
				.slice(before)
				.map((m): string => String(m))
				.filter((m): boolean => m.includes(T1_DRAIN));
			expect(t1, 'T1 once').to.have.length(1);
			expect(t1[0]).to.contain(
				T1_DRAIN + 'start down (channel ' + w.p.id + ')'
			);
			// Diff review NOTE-3: the stub's rejection wrote no record, so the
			// next read starts the round again; T1 stays once a height.
			expect(
				starts.calls,
				'again at the next read, no round formed'
			).to.have.length(2);
			expect(both(w), 'still held').to.deep.equal([['roundInProgress'], []]);
		});
	});

	it("D5b (6, v1.1 MUST-3). S's own dropped record: held roundInProgress until replace commits it; CM's read has no own, and the drain starts no round", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 6 });
			await paid(w, 'd5b-a');
			// R's frames are lost, so S's next round has no ack and no stage.
			const rpm = (
				w.receiver.manager as unknown as {
					peerManager: { sendToPeer: (...a: unknown[]) => void };
				}
			).peerManager;
			const send = rpm.sendToPeer;
			const dropping = { value: true };
			rpm.sendToPeer = (...a: unknown[]): void => {
				if (!dropping.value) send(...a);
			};
			payInvoice(
				w,
				w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'd5b-b'
				})
			);
			await w.settle();
			// The pair lost (R's init without 464/465) and S's funding not
			// verified, so S drops its intent at the reconnect and its
			// replacement waits.
			w.cut();
			dropping.value = false;
			const init = conversionInit();
			init.clearBit(464);
			init.clearBit(465);
			w.p.inits[w.receiver.side] = init;
			const t = updatesOf(w.sender.manager) as unknown as {
				currentHeight: (id: string) => number | undefined;
			};
			const current = t.currentHeight;
			const hold = { value: true };
			t.currentHeight = (hex: string): number | undefined =>
				hold.value ? undefined : current(hex);
			await w.reconnect();
			const records = w.sender.store
				.readAssetSpliceJournal<{ kind: string }>(w.p.id)
				.records.map((r): string => r.kind);
			expect(records, 'the dropped record').to.include('asset-update-dropped');
			const starts = startsOf(w.sender);
			expect(
				drainReadOf(w.sender.manager, w.p.channelId)?.own,
				'no own'
			).to.equal(undefined);
			expect(both(w, true), 'held').to.deep.equal([
				['roundInProgress'],
				['roundInProgress']
			]);
			await w.block();
			expect(both(w, true), 'held at a block').to.deep.equal([
				['roundInProgress'],
				['roundInProgress']
			]);
			expect(starts.calls, 'no drain round').to.deep.equal([]);
			hold.value = false;
			const next = w.sender.store.assetSpliceUpdateHead(w.p.id).nextNumber;
			await w.block();
			expect(w.sender.store.assetSpliceUpdateHead(w.p.id).nextNumber).to.equal(
				next + 1n
			);
			expect(starts.calls, 'the replacement is replace').to.deep.equal([]);
			expect(both(w), 'replaced').to.deep.equal([['reconnect'], ['reconnect']]);
			w.cut();
			await w.reconnect();
			expect(both(w), 'reconnected').to.deep.equal([[], []]);
		});
	});

	it('G1 (5, guard, green at base; control D2). the switch off: [] with an HTLC held and on an idle channel after a round, and move recycles nothing and starts nothing', async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			const sides = [w.sender, w.receiver];
			const counts = sides.map(
				(x): Map<string, number> => countRecycles(x.manager)
			);
			const starts = sides.map(startsOf);
			const hash = await held(w, 'g1');
			await withPaymentsSwitchOff((): void => {
				for (const x of sides)
					expect(drainIfBuilt(x.node, true), 'held, side ' + x.side).to.equal(
						'[]'
					);
			});
			expect(w.receiver.node.settleHeldHtlc(hash)).to.equal(true);
			await w.settle();
			await withPaymentsSwitchOff((): void => {
				for (const x of sides) {
					expect(drainIfBuilt(x.node, true), 'idle, side ' + x.side).to.equal(
						'[]'
					);
					expect(drainIfBuilt(x.node, false)).to.equal('[]');
				}
			});
			await w.settle();
			expect(counts.map(recycled), 'no recycle').to.deep.equal([0, 0]);
			expect(
				starts.map((x): number => x.calls.length),
				'no start'
			).to.deep.equal([0, 0]);
		});
	});
});
