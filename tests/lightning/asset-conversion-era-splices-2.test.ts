/**
 * #2151 Step 5c2a, contract sections 5, 6 and 8 with amendments v1.1 items
 * 1, 2, 3, 9, 10 and 19, v1.2 item 1 and v1.3 item 1: a conversion over an
 * in-era plain splice, the record chain, lineage, claims and the depth
 * gate by the funding's own type.
 *
 * - H1: an asset opening to plain, a splice, back to asset over the
 *   child: release, lock, adoption, a payment, a restart and a payment;
 *   the record chain reads after the restart and record 2's parent is the
 *   child.
 * - H1 (v1.1 item 3): the reader takes exactly the writer's one parent:
 *   after two in-era splices, a record whose parent is record 1's funding,
 *   or the first child, is refused with the reader's text.
 * - H2: a plain opening, plain to asset to plain, a splice, to asset: the
 *   same checks, record 3's parent the child.
 * - H3 (section 8, v1.1 item 9): a later conversion over an in-era splice
 *   with a payment after the splice: era 1's reader holds our commitment
 *   on the child at N, and the peer's revoked commitments on record 1's
 *   funding and on the child are punished on every value output. With
 *   only a reconnect after the splice: era 1's reader holds it, and our
 *   own parent commitment at N is claimed.
 * - H4 (v1.1 item 10): the child's spend of the record's funding is
 *   lineage, live and after a restart: no close, `fundingLineageSpend`
 *   true, and the chain watcher reports no `funding:spent` and builds no
 *   claim for it; the later record's spend of the child is no close.
 * - H5 (section 6, v1.1 items 1, 2 and 19, v1.3 item 1): 5c1 N2's case
 *   (record 1 plain on an asset opening, after record 2's adoption and a
 *   restart, at depth before the confirmation); the release's in-era
 *   plain parent on an asset opening drives the plain gate, and a close of
 *   it survives while it is off depth; a mempool close of the record's
 *   funding is cleared at our lock on the confirmed child; and (expected
 *   green) a confirmed close of record k+1's funding survives
 *   `updateFinalDepth` while record k is forgotten and record k+1 is in
 *   the depth set.
 * - Added after the code (the 5c2a mutation checks): H5 (e), D16. The
 *   release's in-era plain parent on an asset opening, after the later
 *   asset record's adoption with G's confirmation held and a restart:
 *   the parent takes the plain gate, with the splice transport's evidence,
 *   whatever the current kind.
 *
 * Every depth pin on an asset opening restarts first (v1.1 item 19): the
 * opening era's in-memory import survives a conversion in the process.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	assetReporting,
	typed,
	valueOutputs
} from './helpers/channel-type-record';
import { never, STUB_COIN } from './helpers/conversion-managers';
import {
	candidateTx,
	captureWatches,
	closeOf,
	dispatcher,
	exitOn,
	spendWatch,
	spent,
	strangerOn,
	watchOf
} from './helpers/conversion-two-exits';
import {
	adopted,
	adoptBoth,
	closeKept,
	confirmedRows,
	convertAgain,
	depthGates,
	depthOf,
	eraSplice,
	eraStatesOf,
	expectPayment,
	forgetFunding,
	fundEraSplice,
	lineageSpend,
	LOCK_5C2A_TEXTS,
	lockBoth,
	lockRun,
	mineChild,
	outcome,
	plantClose,
	plantRecord,
	recordOutpoint,
	recordsOf,
	restartBoth,
	restartOver,
	setFundingDepth,
	settleLong,
	spliceEvidenceOf,
	txidsOf,
	type IEraChild,
	type ILockRun
} from './helpers/conversion-lock';

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;
const outpoint = (
	txid: string,
	outputIndex: number
): { txid: string; outputIndex: number } => ({ txid, outputIndex });

/**
 * A later conversion over the in-era child, through release, lock and
 * adoption, a payment in the new type, a restart and a payment: the
 * release's parent is the child, and after the restart the record chain
 * reads with the new record's parent the child (H1, H2).
 */
async function convertOverChild(
	r: ILockRun,
	child: IEraChild,
	types: string[],
	label: string
): Promise<ILockRun> {
	const { r2 } = await convertAgain(r, ' ' + label + ' later');
	expect(
		r2.parent + ':' + r2.parentIndex,
		label + ": the later conversion's parent is the child"
	).to.equal(child.outpoint);
	await adoptBoth(r2);
	await expectPayment(r2, r2.K, label + ' in the new type');
	await restartBoth(r2);
	for (const i of [0, 1] as const) {
		const records = recordsOf(r2, i);
		expect(
			records.map((x) => x.type),
			label + ': side ' + i + "'s records read after a restart"
		).to.deep.equal(types);
		expect(
			records.at(-1)!.parent,
			label + ': side ' + i + "'s latest record's parent is the child"
		).to.deep.equal(outpoint(child.txid, child.index));
	}
	await expectPayment(r2, r2.G, label + ' after a restart');
	return r2;
}

/** Restart side i and capture the watches its start arms (claims through them). */
async function restartWatching(
	r: ILockRun,
	i: 0 | 1
): Promise<ReturnType<typeof captureWatches>> {
	await r.p.restart(i);
	const m = r.p.managers[i];
	const watches = captureWatches(m, r.p.id);
	m.handleNewBlock(r.chain.tipHeight);
	m.restoreFinalOpeningBroadcasts();
	await settleLong(r.p);
	return watches;
}

/**
 * Side i's claims of `commitment` through the chain watcher on the start's
 * watch of `funding` (its creation at `height`, the commitment at the tip).
 */
async function claimsThrough(
	r: ILockRun,
	i: 0 | 1,
	watches: ReturnType<typeof captureWatches>,
	funding: Transaction,
	height: number,
	commitment: Transaction,
	label: string
): Promise<{ outputs: number[]; asset: number }> {
	const watch = watches.find((w) => w.txid === funding.getId());
	expect(
		watch,
		label + ': side ' + i + "'s start watches the funding"
	).to.not.equal(undefined);
	const w = await spendWatch(
		r.p.managers[i],
		r.p.channelId,
		watch!,
		[funding, commitment],
		[
			{ txid: funding.getId(), height },
			{ txid: commitment.getId(), height: r.chain.tipHeight }
		],
		r.chain.tipHeight + 1,
		dispatcher(r.p.stores[i], r.p.roots[i])
	);
	try {
		const built = w.built.find((b) => b.parent === commitment.getId());
		expect(built, label + ': side ' + i + ' builds claims').to.not.equal(
			undefined
		);
		return {
			outputs: built!.claims.map((c) => c.outputIndex).sort((a, b) => a - b),
			asset: built!.claims.filter(assetReporting).length
		};
	} finally {
		w.stop();
	}
}

describe('Plain splices on a converted channel 2 (#2151 Step 5c2a, sections 5, 6 and 8)', function () {
	this.timeout(180000);
	const s = scratch('conversion-era-splices-2-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it("H1. an asset opening to plain, a splice, then back to asset over the child: release, lock, adoption, a payment, a restart and a payment go; the record chain reads after the restart and record 2's parent is the child (sections 5 and 8)", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const child = await eraSplice(r, 'H1');
		await expectPayment(r, r.G, 'H1 era 1 after the splice');
		await convertOverChild(r, child, ['plain', 'asset'], 'H1');
	});

	it("H1 (v1.1 item 3). after two in-era splices the record reader takes only era 1's live funding as record 2's parent: a record whose parent is record 1's funding, or the first child, is refused with the reader's text", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const record1 = recordsOf(r, 0)[0];
		const first = await eraSplice(r, 'H1 item 3 first');
		const second = await eraSplice(r, 'H1 item 3 second');
		for (const i of [0, 1] as const)
			expect(
				typed(r.p.stores[i]).loadFinalChannelType(r.p.id)?.funding,
				'side ' + i + "'s live funding is the second child"
			).to.deep.equal(outpoint(second.txid, second.index));
		const [loose, earlier] = [recordOutpoint(record1), first.outpoint].map(
			(o) => {
				const [txid, index] = o.split(':');
				return {
					...record1,
					parent: { ...record1.parent, txid, outputIndex: Number(index) }
				};
			}
		);
		plantRecord(r, 0, loose);
		plantRecord(r, 1, earlier);
		for (const [i, label] of [
			[0, "record 1's funding"],
			[1, 'the first child']
		] as const)
			expect(
				outcome(() => typed(r.p.stores[i]).loadFinalChannelTypeRecords(r.p.id)),
				'side ' + i + ' refuses a record whose parent is ' + label
			).to.equal('throws: ' + LOCK_5C2A_TEXTS.recordParent);
	});

	it("H2. a plain opening, plain to asset to plain, a splice, then to asset over the child: the same as H1, and record 3's parent is the child", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' H2 second');
		await adoptBoth(r2);
		const child = await eraSplice(r2, 'H2');
		await expectPayment(r2, r2.G, 'H2 era 2 after the splice');
		await convertOverChild(r2, child, ['asset', 'plain', 'asset'], 'H2');
	});

	it("H3 (a payment after the splice, v1.1 item 9). an asset opening to plain, a payment, a splice, a payment, then back to asset over the child: era 1's reader holds our commitment on the child at N, and the peer's revoked commitments on record 1's funding and on the child, published after the later adoption, are punished on every value output by the plain builder", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const me = r.K;
		const peer = other(me);
		const record1 = candidateTx(r);
		const revokedOnRecord = Transaction.fromBuffer(exitOn(r, peer, r.cand));
		await expectPayment(r, r.G, 'H3 a before the splice');
		const child = await eraSplice(r, 'H3 a');
		const revokedOnChild = Transaction.fromBuffer(exitOn(r, peer, child.txid));
		await expectPayment(r, r.G, 'H3 a after the splice');
		const { r2 } = await convertAgain(r, ' H3 a later');
		const ours = Transaction.fromBuffer(exitOn(r2, me, child.txid));
		await adoptBoth(r2);
		const era1 = eraStatesOf(r2, me, 1);
		expect(
			era1 && txidsOf(era1.locals),
			"side K's era 1 reader holds our commitment on the child at N"
		).to.include(ours.getId());
		const watches = await restartWatching(r2, me);
		for (const [label, funding, height, commitment] of [
			["revoked on record 1's funding", record1, r.height, revokedOnRecord],
			['revoked on the child', child.tx, child.height!, revokedOnChild]
		] as const) {
			const claims = await claimsThrough(
				r2,
				me,
				watches,
				funding,
				height,
				commitment,
				label
			);
			expect(
				claims,
				"side K punishes every value output of the peer's commitment " +
					label +
					', by the plain builder'
			).to.deep.equal({ outputs: valueOutputs(commitment), asset: 0 });
		}
	});

	it("H3 (only a reconnect after the splice, v1.1 item 9). an asset opening to plain, a splice, a reconnect, then back to asset over the child: era 1's reader holds our commitment on the child at N, and our own parent commitment at N, published after the later adoption, is claimed by the plain builder", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const me = r.K;
		const child = await eraSplice(r, 'H3 b');
		r.p.disconnect();
		await r.p.settle();
		await r.p.reconnect();
		await settleLong(r.p);
		const { r2 } = await convertAgain(r, ' H3 b later');
		const ours = Transaction.fromBuffer(exitOn(r2, me, child.txid));
		await adoptBoth(r2);
		const era1 = eraStatesOf(r2, me, 1);
		expect(
			era1 && txidsOf(era1.locals),
			"side K's era 1 reader holds our commitment on the child at N"
		).to.include(ours.getId());
		const watches = await restartWatching(r2, me);
		const claims = await claimsThrough(
			r2,
			me,
			watches,
			child.tx,
			child.height!,
			ours,
			'our own parent commitment at N'
		);
		expect(
			claims.outputs.length,
			'side K claims its output of its own parent commitment at N'
		).to.be.greaterThan(0);
		expect(claims.asset, 'by the plain builder').to.equal(0);
	});

	it("H4 (v1.1 item 10). the child's spend of record 1's funding is lineage, live and after a restart: no close, fundingLineageSpend true, and a chain watcher on record 1's funding reports no funding:spent and builds no claim for it; record 2's spend of the child, after a later conversion, is no close either", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const i = r.K;
		const child = await eraSplice(r, 'H4');
		const record1 = candidateTx(r);
		const spentRecord = outpoint(r.cand, r.candIndex);
		const depth = r.p.stores[i].loadFinalOpening(r.p.id)!.minimumDepth;
		const check = async (when: string): Promise<void> => {
			const m = r.p.managers[i];
			spent(r, i, child.tx, child.height!, spentRecord);
			expect(
				closeOf(m, r.p.id),
				when +
					": side K records no close for the child's spend of record 1's funding"
			).to.equal(undefined);
			expect(
				lineageSpend(m, r.p.id, spentRecord, child.txid),
				when + ": side K's fundingLineageSpend(record 1's funding, the child)"
			).to.equal(true);
			const w = await spendWatch(
				m,
				r.p.channelId,
				watchOf(record1, r.candIndex, depth),
				[record1, child.tx],
				[
					{ txid: r.cand, height: r.height },
					{ txid: child.txid, height: child.height! }
				],
				r.chain.tipHeight + 1,
				dispatcher(r.p.stores[i], r.p.roots[i])
			);
			try {
				expect(
					w.spent,
					when + ": side K's watcher reports no funding:spent for the child"
				).to.deep.equal([]);
				expect(
					w.built.map((b) => b.parent),
					when + ": side K's watcher builds no claim for the child"
				).to.deep.equal([]);
			} finally {
				w.stop();
			}
		};
		await check('live');
		await restartOver(r, [[child.txid, child.height!]]);
		await check('after a restart');
		const { r2 } = await convertAgain(r, ' H4 later');
		await adoptBoth(r2);
		const m = r2.p.managers[i];
		spent(r2, i, candidateTx(r2), r2.height, outpoint(child.txid, child.index));
		expect(
			closeOf(m, r2.p.id),
			"side K records no close for record 2's spend of the child"
		).to.equal(undefined);
		expect(
			lineageSpend(m, r2.p.id, outpoint(child.txid, child.index), r2.cand),
			"side K reads record 2's spend of the child as lineage"
		).to.equal(true);
	});

	describe("H5. the depth gate by the funding's own type (section 6, v1.1 items 1, 2 and 19, v1.3 item 1)", () => {
		it("H5 (a), 5c1 N2. record 1 plain on an asset opening, after record 2's adoption and a restart, before the confirmation: record 1 at depth gives G depth by the plain gate, with the splice transport's evidence; record 1 off gives none", async () => {
			const r = await lockRun(s, 'asset');
			await adoptBoth(r);
			const { r2 } = await convertAgain(r, ' H5 a');
			const G = r2.G;
			r2.p.hosts[G].lockConfirm = (): Promise<void> => never();
			await lockBoth(r2);
			expect(adopted(r2, G), 'G adopts record 2').to.equal(true);
			expect(
				confirmedRows(r2, G).filter((c) => c.digest === r2.digest),
				"G's confirmation of record 2 is held"
			).to.deep.equal([]);
			await r2.p.restart(G);
			r2.p.managers[G].handleNewBlock(r2.chain.tipHeight);
			r2.p.managers[G].restoreFinalOpeningBroadcasts();
			await settleLong(r2.p);
			setFundingDepth(r2, G, r2.p.fundingTxid, false);
			setFundingDepth(r2, G, r2.cand, false);
			setFundingDepth(r2, G, r.cand, true);
			expect(
				depthGates(r2, G),
				'G after a restart: record 1 at depth, by the plain gate'
			).to.deep.equal([['fundingDepth', true]]);
			expect(depthOf(r2, G), 'G is at depth before the confirmation').to.equal(
				true
			);
			expect(
				spliceEvidenceOf(r2, G),
				"G's splice transport holds the depth evidence"
			).to.equal(true);
			setFundingDepth(r2, G, r.cand, false);
			expect(
				depthGates(r2, G),
				'G after a restart: record 1 off depth, by the plain gate'
			).to.deep.equal([['fundingDepth', false]]);
			expect(depthOf(r2, G), 'G has no depth').to.equal(false);
		});

		it("H5 (b). the release's parent in-era plain splice on an asset opening, after a restart in the window: the child at depth gives depth by the plain gate; the child off depth gives none and a close of the child survives; the child's own watch at depth clears it", async () => {
			const r = await lockRun(s, 'asset');
			await adoptBoth(r);
			const child = await eraSplice(r, 'H5 b');
			const { r2 } = await convertAgain(r, ' H5 b later');
			expect(
				r2.parent + ':' + r2.parentIndex,
				"the release's parent is the child"
			).to.equal(child.outpoint);
			for (const i of [0, 1] as const) await r2.p.restart(i);
			for (const i of [0, 1] as const) {
				r2.p.managers[i].handleNewBlock(r2.chain.tipHeight);
				r2.p.managers[i].restoreFinalOpeningBroadcasts();
			}
			await settleLong(r2.p);
			for (const i of [0, 1] as const) {
				setFundingDepth(r2, i, r2.p.fundingTxid, false);
				setFundingDepth(r2, i, r.cand, false);
				setFundingDepth(r2, i, r2.cand, false);
				setFundingDepth(r2, i, child.txid, true);
				expect(
					depthGates(r2, i),
					'side ' + i + ': the child at depth, by the plain gate'
				).to.deep.equal([['fundingDepth', true]]);
				expect(depthOf(r2, i), 'side ' + i + ' is at depth').to.equal(true);
				setFundingDepth(r2, i, child.txid, false);
				setFundingDepth(r2, i, r.cand, true);
				setFundingDepth(r2, i, r2.p.fundingTxid, true);
				plantClose(r2, i, child.outpoint);
				expect(
					depthGates(r2, i),
					'side ' +
						i +
						': the child off depth, record 1 and the opening at depth, by the plain gate'
				).to.deep.equal([['fundingDepth', false]]);
				expect(
					closeKept(r2, i),
					'side ' +
						i +
						"'s close of the child survives while the child is off depth"
				).to.equal(true);
				setFundingDepth(r2, i, child.txid, true);
				expect(
					depthGates(r2, i),
					'side ' + i + ': the child back at depth'
				).to.deep.equal([['fundingDepth', true]]);
				expect(
					closeKept(r2, i),
					'side ' +
						i +
						"'s close of the child is cleared by the child's own watch"
				).to.equal(false);
				// A block takes the child's place with a close of record 1, and
				// the child's watch has not read it yet (#2364).
				const parent = outpoint(r.cand, r.candIndex);
				const height = r2.chain.tipHeight;
				spent(r2, i, strangerOn(parent), height, parent);
				expect(
					[depthGates(r2, i), closeKept(r2, i)],
					'side ' + i + ": the child's earlier depth clears no confirmed close"
				).to.deep.equal([[['fundingDepth', false]], true]);
				const m = r2.p.managers[i];
				m.observeFinalFunding(r2.p.id, child.txid, height, false);
				expect(
					[depthGates(r2, i), closeKept(r2, i)],
					'side ' + i + ': the child reported again clears it'
				).to.deep.equal([[['fundingDepth', true]], false]);
			}
		});

		it("H5 (c), v1.1 item 2. plain to asset to plain, a splice funded: the peer's commitment on record 2's funding in the mempool is a close; the child confirms instead, and the close is cleared at our lock on it, before the peer's lock", async () => {
			const r = await lockRun(s, 'plain');
			await adoptBoth(r);
			const { r2 } = await convertAgain(r, ' H5 c');
			await adoptBoth(r2);
			const child = await fundEraSplice(r2, 'H5 c');
			const X = 0 as const;
			const commitment = Transaction.fromBuffer(exitOn(r2, other(X), r2.cand));
			// The peer's commitment takes record 2's output in the mempool: the
			// watcher forgets the output's depth and reports the spend at 0.
			forgetFunding(r2, X, r2.cand);
			spent(r2, X, commitment, 0, outpoint(r2.cand, r2.candIndex));
			expect(
				closeKept(r2, X),
				"side 0 records the mempool close of the record's funding"
			).to.equal(true);
			expect(depthOf(r2, X), 'side 0 has no depth').to.equal(false);
			await mineChild(r2, child, [X]);
			const attempt = r2.p.stores[X].loadFinalSpliceAttempts(r2.p.id).at(-1);
			expect(
				{ localLock: attempt?.localLock, peerLock: attempt?.peerLock },
				'side 0 locked the child, the peer has not'
			).to.deep.equal({ localLock: child.txid, peerLock: undefined });
			expect(
				closeKept(r2, X),
				"side 0's mempool close is cleared at its lock on the confirmed child, before the peer's lock"
			).to.equal(false);
			expect(depthOf(r2, X), 'side 0 is at depth again').to.equal(true);
		});

		it("H5 (d), v1.3 item 1 (expected green). plain to asset to plain, record 2 adopted and its confirmation held: with record 1 forgotten and record 2 in the depth set, a confirmed close of record 2's funding survives updateFinalDepth", async () => {
			const r = await lockRun(s, 'plain');
			await adoptBoth(r);
			const { r2 } = await convertAgain(r, ' H5 d');
			const G = r2.G;
			r2.p.hosts[G].lockConfirm = (): Promise<void> => never();
			await lockBoth(r2);
			expect(adopted(r2, G), 'G adopts record 2').to.equal(true);
			expect(
				confirmedRows(r2, G).filter((c) => c.digest === r2.digest),
				"G's confirmation of record 2 is held"
			).to.deep.equal([]);
			setFundingDepth(r2, G, r.cand, false);
			setFundingDepth(r2, G, r2.cand, true);
			plantClose(r2, G, recordOutpoint(recordsOf(r2, G).at(-1)!));
			depthGates(r2, G);
			expect(
				closeKept(r2, G),
				"G's confirmed close of record 2's funding survives: neither record 2's depth nor the release's hold clears it"
			).to.equal(true);
		});

		it("H5 (e) (the 5c2a mutation checks, D16). the release's in-era plain parent on an asset opening, after record 2's adoption with G's confirmation held and a restart of both: G's child at depth gives depth by the plain gate with the splice transport's evidence; the child off gives none", async () => {
			const r = await lockRun(s, 'asset');
			await adoptBoth(r);
			const child = await eraSplice(r, 'H5 e');
			const { r2 } = await convertAgain(r, ' H5 e later');
			expect(
				r2.parent + ':' + r2.parentIndex,
				"the release's parent is the child"
			).to.equal(child.outpoint);
			const G = r2.G;
			r2.p.hosts[G].lockConfirm = (): Promise<void> => never();
			await lockBoth(r2);
			expect(adopted(r2, G), 'G adopts record 2').to.equal(true);
			expect(
				confirmedRows(r2, G).filter((c) => c.digest === r2.digest),
				"G's confirmation of record 2 is held"
			).to.deep.equal([]);
			for (const i of [0, 1] as const) await r2.p.restart(i);
			for (const i of [0, 1] as const) {
				r2.p.managers[i].handleNewBlock(r2.chain.tipHeight);
				r2.p.managers[i].restoreFinalOpeningBroadcasts();
			}
			await settleLong(r2.p);
			setFundingDepth(r2, G, r2.p.fundingTxid, false);
			setFundingDepth(r2, G, r.cand, false);
			setFundingDepth(r2, G, r2.cand, false);
			setFundingDepth(r2, G, child.txid, true);
			expect(
				depthGates(r2, G),
				'G after a restart: the child at depth, by the plain gate'
			).to.deep.equal([['fundingDepth', true]]);
			expect(
				depthOf(r2, G),
				'G is at depth while record 2 is current, before the confirmation'
			).to.equal(true);
			expect(
				spliceEvidenceOf(r2, G),
				"G's splice transport holds the depth evidence"
			).to.equal(true);
			setFundingDepth(r2, G, child.txid, false);
			expect(
				depthGates(r2, G),
				'G after a restart: the child off depth, by the plain gate'
			).to.deep.equal([['fundingDepth', false]]);
			expect(depthOf(r2, G), 'G has no depth').to.equal(false);
		});
	});
});
