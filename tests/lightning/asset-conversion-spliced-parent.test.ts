/**
 * #2151 Step 5c1, contract sections 1 and 2 with amendment v1.1 items 1, 2,
 * 3 and 11 and v1.2 items 1 and 2: a plain channel that spliced converts,
 * and the peer's commitment at N on the spliced parent is claimed by its
 * plain branch.
 *
 * - S1 and S2: a spliced plain channel converts to an asset with no payment
 *   since the splice (S1) and with one (S2, the adoption seed's secret
 *   bound of v1.1 item 3): release, lock, adoption, a payment in the asset
 *   type, a restart and a second payment. Between the adoption and the
 *   confirmation the depth follows the splice child (v1.1 item 1, v1.2
 *   item 1).
 * - S3: the peer's commitment at N on the spliced parent, claimed by its
 *   plain branch before and after the adoption, cases (a) to (c) of
 *   section 2, and the penalty of v1.2 item 2 once the new type has a
 *   round. Cases (a) and (b) and the penalty run on the store-level
 *   fixture of v1.2 item 2 (1): a real plain splice, then 2a's retained
 *   exits and record over it, with no reestablish between, so the plain
 *   journal holds no view of the splice at the adoption. Case (c) runs on
 *   a full pair.
 * - S4: an aborted plain splice whose view a reestablish stored leaves the
 *   opening the parent (v1.1 item 11).
 * - Added after the code (the 5c1 mutation checks): S3 own revoked, our own
 *   commitment at N on the splice after a round in the new type gets no
 *   claim through the fallback (v1.2 item 2); S5, the release's own depth
 *   hold over a spliced parent, plain and asset (v1.2 item 1, 4c2's D1).
 */
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import { MessageType as M } from '../../src/lightning/message/types';
import { plainTypePair, scratch } from './helpers/channel-type-pairs';
import {
	appendBoth,
	assetHtlcRound,
	assetReporting,
	buildConversion,
	conversionExits,
	exitOf,
	plainParentBranch,
	retainBoth,
	valueOutputs
} from './helpers/channel-type-record';
import {
	fundingPair,
	kindsOf,
	startFunding
} from './helpers/conversion-funding';
import {
	abandoned,
	conversionPair,
	PAIR_HEIGHT,
	type IConversionPair
} from './helpers/conversion-managers';
import {
	candidateInMempool,
	captureWatches,
	dispatcher,
	exitOn,
	spendsOf,
	spendWatch,
	watchOf,
	type ISpendWatch
} from './helpers/conversion-two-exits';
import { plainUpdates, plainWire } from './helpers/final-plain-wire';
import {
	adoptBoth,
	adopted,
	closeKept,
	confirmedRows,
	deferred,
	depthGates,
	expectPayment,
	LOCK_5C1_TEXTS,
	LOCK_TEXTS,
	lockBoth,
	lockRunOf,
	plantClose,
	recordsOf,
	reportsOf,
	restartBoth,
	setFundingDepth,
	settleLong,
	splicedAssetRun,
	splicedPlainPair,
	type ILockRun
} from './helpers/conversion-lock';

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;

/** Side i's contained reports of the 5c1 refusals this file lifts. */
const liftedReports = (p: IConversionPair, i: 0 | 1): string[] =>
	p.errors[i].filter(
		(e) =>
			e.includes(LOCK_5C1_TEXTS.parentDiffers) ||
			e.includes(LOCK_5C1_TEXTS.missingSecret)
	);

/**
 * Side 0 starts a conversion of the spliced pair; both sides must release
 * it with no abandon and no lifted refusal reported (section 1).
 */
async function releaseOver(p: IConversionPair, label: string): Promise<void> {
	const run = await startFunding(p, 0);
	await run.start.done;
	await settleLong(p);
	expect(run.start.error, label + ': side 0 starts with no refusal').to.equal(
		undefined
	);
	for (const i of [0, 1] as const) {
		expect(
			abandoned(p, i),
			label + ': side ' + i + "'s host is told no abandon"
		).to.deep.equal([]);
		expect(
			liftedReports(p, i),
			label + ': side ' + i + ' reports no lifted refusal'
		).to.deep.equal([]);
		expect(
			kindsOf(p, i),
			label + ': side ' + i + ' releases the conversion'
		).to.include('conversion-released');
	}
}

/** The plain journal's view of the splice on each side: 'no row' or its alternatives' count. */
function journalAlternatives(
	stores: readonly unknown[],
	id: string
): (number | 'no row')[] {
	return stores.map((st) => {
		const s = st as {
			finalOpeningRecord(id: string): unknown;
			latestFinalUpdate(
				record: unknown
			): { alternatives?: Record<string, unknown> } | null | undefined;
		};
		const row = s.latestFinalUpdate(s.finalOpeningRecord(id));
		return row ? Object.keys(row.alternatives ?? {}).length : 'no row';
	});
}

/**
 * Manager `i` of `p` built over its store now: the watches its start arms,
 * then a chain watcher on the watch of `parent`'s funding output that
 * scans `commitment`'s spend at `tip`, with the wallet's claim dispatcher.
 */
async function claimThroughStartWatch(
	p: IConversionPair,
	i: 0 | 1,
	parent: { tx: bitcoin.Transaction; index: number },
	commitment: bitcoin.Transaction,
	tip: number,
	label: string
): Promise<ISpendWatch> {
	const m = p.managers[i];
	const watches = captureWatches(m, p.id);
	m.handleNewBlock(tip);
	m.restoreFinalOpeningBroadcasts();
	await settleLong(p);
	const watch = watches.find(
		(w) => w.txid === parent.tx.getId() && w.index === parent.index
	);
	expect(
		watch,
		label + ': side ' + i + "'s start watches the spliced parent"
	).to.not.equal(undefined);
	return spendWatch(
		m,
		p.channelId,
		watch!,
		[parent.tx, commitment],
		[
			{ txid: parent.tx.getId(), height: tip - 20 },
			{ txid: commitment.getId(), height: tip - 1 }
		],
		tip,
		dispatcher(p.stores[i], p.roots[i])
	);
}

/** The claim indices a spend watch built for `commitment`, sorted, and whether any reports an asset. */
function claimed(
	w: ISpendWatch,
	commitment: bitcoin.Transaction,
	label: string
): { outputs: number[]; asset: number } {
	expect(
		w.handled,
		label + ': the spend reaches handleFundingSpent'
	).to.include(commitment.getId());
	const built = w.built.find((b) => b.parent === commitment.getId());
	expect(built, label + ': a claim build for the commitment').to.not.equal(
		undefined
	);
	return {
		outputs: built!.claims.map((c) => c.outputIndex).sort((a, b) => a - b),
		asset: built!.claims.filter(assetReporting).length
	};
}

describe('Asset conversion over a spliced plain parent (#2151 Step 5c1, sections 1 and 2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-spliced-parent-');
	after(() => s.release());

	for (const [label, pay] of [
		['S1', 'none'],
		['S2', 'after']
	] as const)
		it(`${label}. a plain channel spliced out and adopted, with ${
			pay === 'none'
				? 'no payment since the splice'
				: 'one add and fulfil since the splice (v1.1 item 3)'
		}, converts to an asset: both release, lock and adopt; between the adoption and the confirmation the depth follows the splice child, by the plain gate (v1.1 item 1, v1.2 item 1); then an asset payment, a restart and a second payment go (1)`, async () => {
			const f = await splicedPlainPair(s, pay);
			const { p, child, childIndex, opening } = f;
			await releaseOver(p, label);
			const r: ILockRun = await lockRunOf(p);
			expect(r.parent, 'the parent is the splice child').to.equal(
				child.getId()
			);
			const G = r.G;
			const confirm = deferred();
			r.p.hosts[G].lockConfirm = (): Promise<void> => confirm.promise;
			await lockBoth(r);
			for (const i of [0, 1] as const) {
				expect(
					reportsOf(r, i, LOCK_TEXTS.adoptionRefused),
					'side ' + i + ' reports no refused adoption'
				).to.deep.equal([]);
				expect(adopted(r, i), 'side ' + i + ' adopts').to.equal(true);
			}
			expect(
				confirmedRows(r, G).filter((c) => c.digest === r.digest),
				"G's confirmation is held"
			).to.deep.equal([]);
			// The window: the candidate unobserved, so the release's own
			// depth hold is off and only the parent decides.
			setFundingDepth(r, G, r.cand, false);
			setFundingDepth(r, G, opening, false);
			setFundingDepth(r, G, child.getId(), true);
			expect(
				depthGates(r, G),
				'G: the splice child at depth and the opening not gives depth, by the plain gate'
			).to.deep.equal([['fundingDepth', true]]);
			setFundingDepth(r, G, child.getId(), false);
			setFundingDepth(r, G, opening, true);
			plantClose(r, G, child.getId() + ':' + childIndex);
			expect(
				depthGates(r, G),
				'G: the opening at depth and the splice child not gives no depth'
			).to.deep.equal([['fundingDepth', false]]);
			expect(
				closeKept(r, G),
				"G: a close of the splice child's output survives the depth update"
			).to.equal(true);
			// Back to the chain's view, and the confirmation goes.
			(
				r.p.managers[G] as unknown as {
					finalObservedClose: Map<string, unknown>;
				}
			).finalObservedClose.delete(r.p.id);
			setFundingDepth(r, G, child.getId(), true);
			r.p.managers[G].observeFinalFunding(r.p.id, r.cand, r.height, false);
			confirm.resolve();
			await settleLong(r.p);
			for (const i of [0, 1] as const) {
				expect(
					confirmedRows(r, i).filter((c) => c.digest === r.digest),
					'side ' + i + ' confirms'
				).to.have.length(1);
				expect(
					recordsOf(r, i).map((x) => x.type),
					'side ' + i + "'s records"
				).to.deep.equal(['asset']);
			}
			await expectPayment(r, G, label + ' asset payment 1');
			await restartBoth(r);
			await expectPayment(r, other(G), label + ' asset payment 2');
			for (const i of [0, 1] as const)
				expect(
					liftedReports(r.p, i),
					'side ' + i + ' reports no lifted refusal at the end'
				).to.deep.equal([]);
		});

	describe("S3. the peer's commitment at N on the spliced parent is claimed by its plain branch (2, v1.1 item 2, v1.2 item 2)", () => {
		/**
		 * The store-level fixture of v1.2 item 2 (1): a plain channel spliced
		 * out and adopted with no reestablish after, `pay` before the splice
		 * or not, then 2a's exits of a conversion to an asset at N over the
		 * splice, retained on both devices with the live funding's parent.
		 */
		async function storeLevel(pay: 'none' | 'before'): Promise<{
			pair: ReturnType<typeof plainTypePair>;
			splice: { tx: bitcoin.Transaction; index: number };
			commitment: bitcoin.Transaction;
			own: bitcoin.Transaction;
			c: ReturnType<typeof buildConversion>;
		}> {
			const pair = plainTypePair(s, 0);
			const { id, devices, stores, sides } = pair;
			if (pay === 'before') {
				const u = plainUpdates(stores, sides, id);
				u.add();
				u.fulfill();
			}
			const wire = plainWire(stores, sides, id);
			const child = await wire.spliceOut();
			wire.adopt(child);
			wire.destroy();
			const splice = {
				tx: child,
				index: stores[0].loadFinalActiveFunding(id)!.fundingOutputIndex
			};
			// The fact the fallback is for (v1.1 item 2): no view of the splice
			// in the plain journal at the adoption.
			expect(
				journalAlternatives(stores, id),
				pay === 'none'
					? 'case (a): no plain journal row on either side'
					: 'case (b): a plain journal row with no alternative on either side'
			).to.deep.equal(pay === 'none' ? ['no row', 'no row'] : [0, 0]);
			const commitment = exitOf(devices[1], id);
			expect(
				spendsOf(commitment),
				"the peer's commitment spends the splice"
			).to.equal(child.getId());
			const own = exitOf(devices[0], id);
			const n = Number(stores[0].loadFinalUpdateStatus(id)?.localHeight ?? 0);
			const c = buildConversion(devices, id, {
				type: 'asset',
				stateNumber: n,
				parent: splice
			});
			const parents = devices.map((d) => plainParentBranch(d.store, id));
			for (const [i, b] of parents.entries())
				expect(
					b.type === 'plain' && b.fundingTxid,
					'device ' + i + "'s parent branch is on the splice"
				).to.equal(child.getId());
			retainBoth(devices, id, conversionExits(devices, c, parents));
			return { pair, splice, commitment, own, c };
		}

		/** Managers over the fixture's stores, built with no reestablish. */
		const managersOver = (
			pair: ReturnType<typeof plainTypePair>
		): Promise<IConversionPair> =>
			conversionPair(s, 'plain', {
				existing: {
					id: pair.id,
					stores: pair.stores,
					roots: pair.sides.map((x) => x.root),
					nodeIds: [pair.sides[0].binding.nodeId, pair.sides[1].binding.nodeId]
				},
				connect: false,
				skipDepth: true
			});

		const TIP = PAIR_HEIGHT + 20;

		for (const [label, pay] of [
			['(a) no payment ever', 'none'],
			['(b) a payment before the splice and none after', 'before']
		] as const)
			it(`S3 ${label}: our side claims its own output of the peer's commitment on the splice at N, by the plain branch, before the adoption (expected green: the retained exits match) and after it, each through its start's watch of the splice`, async () => {
				const { pair, splice, commitment, c } = await storeLevel(pay);
				const values = valueOutputs(commitment);
				const p = await managersOver(pair);
				const before = await claimThroughStartWatch(
					p,
					0,
					splice,
					commitment,
					TIP,
					'before the adoption'
				);
				try {
					const got = claimed(before, commitment, 'before the adoption');
					expect(
						got.outputs.length,
						'side 0 claims one output of the commitment before the adoption'
					).to.equal(1);
					expect(values, 'a value output').to.include(got.outputs[0]);
					expect(got.asset, 'by the plain branch').to.equal(0);
				} finally {
					before.stop();
				}
				appendBoth(pair.devices, c);
				await p.restart(0);
				const after = await claimThroughStartWatch(
					p,
					0,
					splice,
					commitment,
					TIP,
					'after the adoption'
				);
				try {
					const got = claimed(after, commitment, 'after the adoption');
					expect(
						got.outputs.length,
						'side 0 claims one output of the commitment after the adoption'
					).to.equal(1);
					expect(values, 'a value output').to.include(got.outputs[0]);
					expect(got.asset, 'by the plain branch').to.equal(0);
				} finally {
					after.stop();
				}
			});

		it("S3 penalty (v1.2 item 2): after case (a) and an asset round in the new type, the peer's commitment at N on the splice is punished on every value output, by the plain branch, through the start's watch of the splice", async () => {
			const { pair, splice, commitment, c } = await storeLevel('none');
			appendBoth(pair.devices, c);
			await assetHtlcRound(pair.devices, pair.id);
			const p = await managersOver(pair);
			const w = await claimThroughStartWatch(
				p,
				0,
				splice,
				commitment,
				TIP,
				'after an asset round'
			);
			try {
				const got = claimed(w, commitment, 'after an asset round');
				expect(
					got.outputs,
					"side 0 punishes every value output of the peer's revoked parent commitment"
				).to.deep.equal(valueOutputs(commitment));
				expect(got.asset, 'by the plain branch').to.equal(0);
			} finally {
				w.stop();
			}
		});

		it("S3 own revoked (v1.2 item 2): after case (a) and an asset round in the new type, our own commitment at N on the splice, revoked by that round, gets no claim from side 0 through the fallback, by the start's watch of the splice", async () => {
			const { pair, splice, own, c } = await storeLevel('none');
			expect(spendsOf(own), 'our own commitment spends the splice').to.equal(
				splice.tx.getId()
			);
			appendBoth(pair.devices, c);
			await assetHtlcRound(pair.devices, pair.id);
			const p = await managersOver(pair);
			const w = await claimThroughStartWatch(
				p,
				0,
				splice,
				own,
				TIP,
				'our own, after an asset round'
			);
			try {
				expect(
					claimed(w, own, 'our own, after an asset round').outputs,
					'side 0 claims nothing of its own revoked commitment at N'
				).to.deep.equal([]);
			} finally {
				w.stop();
			}
		});

		it("S3 (c) (expected green before the adoption; after it, red until section 1's seed bound): with a payment after the splice, the peer's commitment at N on the splice is claimed by its plain branch through a chain watcher on the parent's output before the adoption, and through the start's watch after it", async () => {
			const f = await splicedPlainPair(s, 'after');
			const { p, child, childIndex } = f;
			await releaseOver(p, 'S3 (c)');
			const r = await lockRunOf(p);
			const i = r.K;
			const commitment = bitcoin.Transaction.fromBuffer(
				exitOn(r, other(i), r.parent)
			);
			const depth = p.stores[i].loadFinalOpening(p.id)!.minimumDepth;
			const live = await spendWatch(
				p.managers[i],
				p.channelId,
				watchOf(child, childIndex, depth),
				[child, commitment],
				[
					{ txid: child.getId(), height: r.height - 10 },
					{ txid: commitment.getId(), height: r.height }
				],
				r.chain.tipHeight,
				dispatcher(p.stores[i], p.roots[i])
			);
			try {
				const got = claimed(live, commitment, 'before the adoption');
				expect(
					got.outputs.length,
					'side K claims its output before the adoption'
				).to.be.greaterThan(0);
				expect(got.asset, 'by the plain branch').to.equal(0);
			} finally {
				live.stop();
			}
			// A reorganisation puts the candidate where the commitment was. The
			// lock waits until the candidate's report in a block has cleared that
			// close (#2364), and `lockBoth` reports only after it observes.
			p.managers[i].observeFinalFunding(p.id, r.cand, r.height, false);
			await lockBoth(r);
			for (const j of [0, 1] as const) {
				expect(
					reportsOf(r, j, LOCK_TEXTS.adoptionRefused),
					'side ' + j + ' reports no refused adoption'
				).to.deep.equal([]);
				expect(adopted(r, j), 'side ' + j + ' adopts').to.equal(true);
			}
			await p.restart(i);
			const after = await claimThroughStartWatch(
				p,
				i,
				{ tx: child, index: childIndex },
				commitment,
				r.chain.tipHeight,
				'after the adoption'
			);
			try {
				const got = claimed(after, commitment, 'after the adoption');
				expect(
					got.outputs.length,
					'side K claims its output after the adoption'
				).to.be.greaterThan(0);
				expect(got.asset, 'by the plain branch').to.equal(0);
			} finally {
				after.stop();
			}
		});
	});

	it("S4. a plain channel that never spliced, with an aborted plain splice whose view a reestablish stored on one side (its remotes are the opening's and the aborted splice's), converts with the opening as its parent (v1.1 item 11)", async () => {
		const pair = plainTypePair(s, 0);
		const { id, stores, sides } = pair;
		// The splice runs until both commitment_signed are on the wire; only
		// side 1's reaches side 0, so side 0 holds a signed candidate and
		// neither side has sent tx_signatures.
		const wire = plainWire(stores, sides, id, false);
		await wire.drain();
		const out = bitcoin.payments.p2wpkh({
			pubkey: sides[0].keys.channelBasepoints.fundingPubkey
		}).output!;
		wire.splices[0].start(id, {
			localDelta: '-10500',
			feeBudget: '500',
			feerate: 253,
			locktime: 0,
			inputs: [],
			outputs: [{ value: '10000', script: out.toString('hex') }]
		});
		const tick = (): Promise<void> =>
			new Promise<void>((done) => setImmediate(done));
		for (let n = 0; n < 200; n++) {
			await tick();
			const packet = wire.messages[0];
			if (!packet) {
				await tick();
				if (!wire.messages.length) break;
				continue;
			}
			if (packet.type === M.COMMITMENT_SIGNED) break;
			wire.messages.shift();
			wire.sockets[1 - packet.from].queue(
				sides[packet.from].binding.nodeId,
				id,
				packet
			);
			await tick();
		}
		const k = wire.messages.findIndex(
			(m) => m.from === 1 && m.type === M.COMMITMENT_SIGNED
		);
		expect(k, "side 1's commitment_signed is on the wire").to.be.at.least(0);
		const [signed] = wire.messages.splice(k, 1);
		wire.sockets[0].queue(sides[1].binding.nodeId, id, signed);
		for (let n = 0; n < 10; n++) await tick();
		wire.messages.splice(0);
		wire.destroy();
		expect(
			stores.map((st) => !!st.loadFinalSpliceAttempts(id)[0]?.candidate),
			'side 0 holds a signed candidate, side 1 none'
		).to.deep.equal([true, false]);
		const opening = bitcoin.Transaction.fromHex(
			stores[0].loadFinalOpening(id)!.fundingTxHex
		).getId();
		// The pair's reestablish aborts the splice on both sides and stores
		// side 0's view of it.
		const p = await fundingPair(s, 'plain', {
			existing: {
				id,
				stores,
				roots: sides.map((x) => x.root),
				nodeIds: [sides[0].binding.nodeId, sides[1].binding.nodeId]
			}
		});
		await settleLong(p);
		for (const i of [0, 1] as const)
			expect(
				stores[i].loadFinalSpliceAttempts(id)[0]?.aborted,
				'side ' + i + ' reads the splice aborted'
			).to.be.a('string');
		expect(
			journalAlternatives(stores, id),
			"the reestablish stored the aborted splice's view on side 0"
		).to.deep.equal([1, 0]);
		expect(
			stores.map((st) => st.loadFinalResolutionStates(id)?.remote.length),
			"side 0's remotes are the opening's and the aborted splice's"
		).to.deep.equal([2, 1]);
		await releaseOver(p, 'S4');
		const r = await lockRunOf(p);
		expect(r.parent, 'the parent is the opening').to.equal(opening);
		await adoptBoth(r);
	});

	describe("S5. the release's own depth hold over a spliced parent (v1.2 item 1, 4c2's D1)", () => {
		it("S5 (plain splice). with the candidate in the mempool on a parent at depth, then the splice child's and the opening's depth forgotten, each side's depth is held by the release, by the plain gate", async () => {
			const f = await splicedPlainPair(s, 'none');
			await releaseOver(f.p, 'S5 plain');
			const r = await lockRunOf(f.p);
			expect(r.parent, 'the parent is the splice child').to.equal(
				f.child.getId()
			);
			for (const i of [r.G, r.K]) {
				setFundingDepth(r, i, f.opening, false);
				candidateInMempool(r, i);
				expect(
					depthGates(r, i),
					'side ' + i + ': the depth is held by the release, by the plain gate'
				).to.deep.equal([['fundingDepth', true]]);
			}
		});

		it("S5 (asset splice). with the candidate in the mempool on a parent at depth, then the asset splice's and the opening's depth forgotten, each side's depth is held by the release, by the asset splice gate", async () => {
			const { r } = await splicedAssetRun(s);
			for (const i of [r.G, r.K]) {
				setFundingDepth(r, i, r.p.fundingTxid, false);
				candidateInMempool(r, i);
				expect(
					depthGates(r, i),
					'side ' +
						i +
						': the depth is held by the release, by the asset splice gate'
				).to.deep.equal([['assetSpliceSpendable', true]]);
			}
		});
	});
});
