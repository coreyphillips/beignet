/**
 * A splice candidate's mempool sighting on a parent at depth (#2176), on a
 * plain opening's era and on a plain record's era. The sighting outlives the
 * parent's spend by something else until the candidate's next check. It keeps
 * the depth and clears a close seen in the mempool, but a close seen in a
 * block stays, with the depth off, until a funding's own watch is at depth.
 * So it does while the opening's asset marker outlives a conversion to plain,
 * which it does until the next block (#2294). A candidate we locked, back in
 * the mempool, does not clear one by the depth it had before (#2351), nor
 * does any funding by a depth reported before the close (#2364). Nor does a
 * sighting over a close seen in a block replace a saved force-close exit, nor
 * does the last height of an ancestor of the funding that close spent, until a
 * reorganisation takes that close off the chain. A close seen in a block moves
 * the saved exit to the funding it spent (#2350), over a depth of the splice
 * from before it too (#2364).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { fundingPair } from './helpers/conversion-funding';
import { PAIR_HEIGHT, STUB_COIN } from './helpers/conversion-managers';
import {
	closeOf,
	exitOn,
	forceExit,
	listedState,
	parentOutpoint,
	report,
	spendsOf,
	spent,
	strangerOn,
	TwoExitBackend,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	adoptBoth,
	deferred,
	depthOf,
	eraSplice,
	forgetFunding,
	fundEraSplice,
	lockRun,
	settleLong,
	splicedPlainPair,
	type IEraChild
} from './helpers/conversion-lock';

/** A channel with a funded, unconfirmed splice on `live`, its funding. */
interface IPendingSplice {
	x: IExitPair;
	live: { txid: string; outputIndex: number };
	child: IEraChild;
}

async function openingEra(s: Scratch): Promise<IPendingSplice> {
	const p = await fundingPair(s, 'plain');
	const outputIndex = p.stores[0].loadFinalActiveFunding(
		p.id
	)!.fundingOutputIndex;
	const x = { p } as IExitPair;
	const child = await fundEraSplice(x, 'opening');
	return { x, live: { txid: p.fundingTxid, outputIndex }, child };
}

/** Side 0 still holds the opening's asset marker. */
const markerHeld = ({ p }: Pick<IExitPair, 'p'>): boolean =>
	p.managers[0].assetOpeningCollateral(p.channelId) !== undefined;

async function recordEra(s: Scratch, block: boolean): Promise<IPendingSplice> {
	const r = await lockRun(s, 'asset');
	await adoptBoth(r);
	// The next block drops the opening's asset marker.
	if (block) r.p.managers[0].handleNewBlock(r.chain.tipHeight);
	expect(markerHeld(r), "the opening's marker").to.equal(!block);
	const child = await fundEraSplice(r, 'record');
	return {
		x: r,
		live: { txid: r.cand, outputIndex: r.candIndex },
		child
	};
}

const SPENT_AT = PAIR_HEIGHT + 1;

/** Side 0 sees the candidate in the mempool, then the peer's commitment on its parent at `height`. */
async function closeOverSighting(
	{ x, live, child }: IPendingSplice,
	height: number
): Promise<string> {
	const commitment = Transaction.fromBuffer(exitOn(x, 1, live.txid));
	report(x, 0, child.txid, 0, true);
	forgetFunding(x, 0, live.txid);
	await settleLong(x.p);
	expect(depthOf(x, 0), 'the sighting alone keeps the depth').to.equal(true);
	spent(x, 0, commitment, height, live);
	expect(closeOf(x.p.managers[0], x.p.id)?.txid).to.equal(commitment.getId());
	expect(depthOf(x, 0), 'the close turns the depth off').to.equal(false);
	return commitment.getId();
}

/** The funding side 0's saved exit spends. */
const savedExitOn = ({ p }: IExitPair): string =>
	spendsOf(p.stores[0].loadFinalDaemonOpening(p.id)!.exitToBroadcast!);

/** How often side 0 broadcast its exit on the funding `txid`. */
const exitsSent = (x: IExitPair, txid: string): number =>
	x.p.broadcasts[0].filter((raw) => raw.equals(exitOn(x, 0, txid))).length;

/** Side 0's operator force closes, which saves its exit on the parent. */
function forceCloseOnParent(x: IExitPair, live: { txid: string }): void {
	expect(forceExit(x, 0).ok, 'the force close').to.equal(true);
	expect(savedExitOn(x), 'the saved exit').to.equal(live.txid);
}

/**
 * Side 0, with `funding` at depth, sees `close` spend its parent in a
 * block: only `funding`'s next report in a block clears it.
 */
async function expectOutranked(
	x: IExitPair,
	close: Transaction,
	parent: { txid: string; outputIndex: number },
	funding: string
): Promise<void> {
	const m = x.p.managers[0];
	const closed = (label: string): void => {
		expect(closeOf(m, x.p.id)?.txid, label).to.equal(close.getId());
		expect(depthOf(x, 0), label).to.equal(false);
		expect(listedState(x, 0), label).to.equal(ChannelState.FORCE_CLOSED);
	};
	spent(x, 0, close, SPENT_AT, parent);
	closed('the close is reported');
	report(x, 0, parent.txid, undefined);
	closed("the parent's watch reports");
	m.forgetFinalFundingConfirmation(x.p.channelId, parent.txid);
	closed("the parent's depth is forgotten");
	report(x, 0, funding, 0, true);
	closed('the funding is reported in the mempool');
	report(x, 0, funding, SPENT_AT, true);
	await settleLong(x.p);
	expect(closeOf(m, x.p.id), 'the funding is reported again').to.equal(
		undefined
	);
	expect(depthOf(x, 0), 'the funding is reported again').to.equal(true);
}

describe('A stale splice sighting and an observed close (#2176)', function () {
	this.timeout(180000);
	const s = scratch('final-splice-stale-sighting-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const [era, setup] of [
		["a plain opening's era", openingEra],
		["a plain record's era", (d: Scratch) => recordEra(d, true)],
		[
			"a plain record's era before its first block",
			(d: Scratch) => recordEra(d, false)
		]
	] as const) {
		it(`keeps a confirmed close and the depth off in ${era}, until the candidate's own watch is at depth`, async () => {
			const pending = await setup(s);
			const { x, live, child } = pending;
			const m = x.p.managers[0];
			const close = await closeOverSighting(pending, SPENT_AT);
			const evaluations: [string, () => void][] = [
				[
					"the parent's watch reports",
					(): void => report(x, 0, live.txid, undefined)
				],
				[
					'a depth is forgotten',
					(): void => m.forgetFinalFundingConfirmation(x.p.channelId, live.txid)
				]
			];
			for (const [label, evaluate] of evaluations) {
				evaluate();
				expect(closeOf(m, x.p.id)?.txid, label).to.equal(close);
				expect(depthOf(x, 0), label).to.equal(false);
				expect(listedState(x, 0), label).to.equal(ChannelState.FORCE_CLOSED);
			}
			// A reorganisation put the candidate where the close was.
			report(x, 0, child.txid, SPENT_AT, true);
			expect(
				closeOf(m, x.p.id)?.txid,
				'the candidate in a block, not yet at depth'
			).to.equal(close);
			m.handleFundingConfirmed(x.p.channelId, child.txid as never);
			await settleLong(x.p);
			expect(closeOf(m, x.p.id)).to.equal(undefined);
			expect(depthOf(x, 0)).to.equal(true);
		});

		it(`clears a mempool close in ${era}`, async () => {
			const pending = await setup(s);
			const { x, live, child } = pending;
			const m = x.p.managers[0];
			const cleared = (label: string): void => {
				report(x, 0, live.txid, undefined);
				expect(closeOf(m, x.p.id), label).to.equal(undefined);
				expect(depthOf(x, 0), label).to.equal(true);
			};
			for (const height of [0, -1]) {
				await closeOverSighting(pending, height);
				cleared('reported at height ' + height);
			}
			// It outranks no depth from before it either (#2364).
			report(x, 0, child.txid, SPENT_AT, true);
			m.handleFundingConfirmed(x.p.channelId, child.txid as never);
			const commitment = Transaction.fromBuffer(exitOn(x, 1, live.txid));
			spent(x, 0, commitment, 0, live);
			expect(closeOf(m, x.p.id)?.txid).to.equal(commitment.getId());
			cleared('over a depth from before it');
		});

		it(`keeps a confirmed close over a depth reported before it in ${era}, until the candidate is reported again (#2364)`, async () => {
			const { x, live, child } = await setup(s);
			const m = x.p.managers[0];
			report(x, 0, child.txid, SPENT_AT, true);
			m.handleFundingConfirmed(x.p.channelId, child.txid as never);
			forgetFunding(x, 0, live.txid);
			await settleLong(x.p);
			expect(depthOf(x, 0), 'the candidate is at depth').to.equal(true);
			const commitment = Transaction.fromBuffer(exitOn(x, 1, live.txid));
			await expectOutranked(x, commitment, live, child.txid);
			// So does its depth, reported again without its height.
			spent(x, 0, commitment, SPENT_AT, live);
			expect(closeOf(m, x.p.id)?.txid).to.equal(commitment.getId());
			m.handleFundingConfirmed(x.p.channelId, child.txid as never);
			expect(closeOf(m, x.p.id), 'the depth alone').to.equal(undefined);
			expect(depthOf(x, 0), 'the depth alone').to.equal(true);
		});

		it(`takes the parent's exit over a depth its splice had before the parent's mined close in ${era}, until the splice is reported again (#2350, #2364)`, async () => {
			const { x, live, child } = await setup(s);
			const m = x.p.managers[0];
			report(x, 0, child.txid, SPENT_AT, true);
			m.handleFundingConfirmed(x.p.channelId, child.txid as never);
			forgetFunding(x, 0, live.txid);
			expect(forceExit(x, 0).ok, 'the force close').to.equal(true);
			expect(savedExitOn(x), 'the splice at depth').to.equal(child.txid);
			// A block takes the splice's place with the peer's commitment, and the
			// splice's watch has not read it yet.
			const commitment = Transaction.fromBuffer(exitOn(x, 1, live.txid));
			spent(x, 0, commitment, SPENT_AT, live);
			expect(savedExitOn(x), 'the close').to.equal(live.txid);
			expect(forceExit(x, 0).ok, 'a repeated force close').to.equal(true);
			expect(savedExitOn(x), 'a repeated force close').to.equal(live.txid);
			forgetFunding(x, 0, child.txid);
			expect(savedExitOn(x), 'the splice absent').to.equal(live.txid);
			report(x, 0, child.txid, SPENT_AT, true);
			expect(savedExitOn(x), 'the splice in a block').to.equal(child.txid);
			// The same over its height alone, before it is at depth.
			spent(x, 0, commitment, SPENT_AT + 1, live);
			expect(savedExitOn(x), 'a close over its height').to.equal(live.txid);
		});

		it(`keeps the saved parent exit when the sighting follows a confirmed close in ${era}, until the candidate is in a block (#2350)`, async () => {
			const { x, live, child } = await setup(s);
			forceCloseOnParent(x, live);
			forgetFunding(x, 0, live.txid);
			spent(
				x,
				0,
				Transaction.fromBuffer(exitOn(x, 1, live.txid)),
				SPENT_AT,
				live
			);
			for (const height of [0, -1, undefined]) {
				report(x, 0, child.txid, height, height !== undefined);
				const label = 'the candidate reported at height ' + height;
				expect(savedExitOn(x), label).to.equal(live.txid);
				expect(exitsSent(x, child.txid), label).to.equal(0);
			}
			// A reorganisation put the candidate where the close was.
			report(x, 0, child.txid, SPENT_AT);
			expect(savedExitOn(x), 'the candidate in a block').to.equal(child.txid);
			expect(exitsSent(x, child.txid), 'the candidate in a block').to.equal(1);
		});

		it(`switches the saved parent exit when the sighting follows a mempool close in ${era} (#2350)`, async () => {
			const { x, live, child } = await setup(s);
			forceCloseOnParent(x, live);
			forgetFunding(x, 0, live.txid);
			spent(x, 0, Transaction.fromBuffer(exitOn(x, 1, live.txid)), 0, live);
			report(x, 0, child.txid, 0, true);
			expect(savedExitOn(x)).to.equal(child.txid);
			expect(exitsSent(x, child.txid)).to.equal(1);
		});

		it(`moves the saved exit back to the parent when a close of it is mined after the splice took the exit in ${era}, through a restart (#2350)`, async () => {
			const { x, live, child } = await setup(s);
			forceCloseOnParent(x, live);
			forgetFunding(x, 0, live.txid);
			report(x, 0, child.txid, 0, true);
			expect(savedExitOn(x), 'the splice in the mempool').to.equal(child.txid);
			const commitment = Transaction.fromBuffer(exitOn(x, 1, live.txid));
			const close = (): unknown => spent(x, 0, commitment, SPENT_AT, live);
			const steps: [string, () => unknown, number][] = [
				['the close', close, 2],
				['the close, reported at the next block', close, 2],
				[
					'the splice absent',
					(): void => report(x, 0, child.txid, undefined),
					2
				],
				[
					'a restart',
					(): void => {
						x.p.crash(0, { reopen: true });
						x.p.managers[0].restoreFinalOpeningBroadcasts();
					},
					3
				]
			];
			for (const [label, run, onParent] of steps) {
				run();
				expect(savedExitOn(x), label).to.equal(live.txid);
				expect(exitsSent(x, live.txid), label).to.equal(onParent);
				expect(exitsSent(x, child.txid), label).to.equal(1);
			}
		});

		it(`moves the saved exit to the splice when the parent's own scan finds it where a mined close was in ${era} (#2350)`, async () => {
			const { x, live, child } = await setup(s);
			forceCloseOnParent(x, live);
			forgetFunding(x, 0, live.txid);
			const commitment = Transaction.fromBuffer(exitOn(x, 1, live.txid));
			const sighting = (): void => report(x, 0, child.txid, 0, true);
			const steps: [string, () => unknown, string][] = [
				['the splice in the mempool', sighting, child.txid],
				[
					'the close',
					(): unknown => spent(x, 0, commitment, SPENT_AT, live),
					live.txid
				],
				['a sighting that can be older', sighting, live.txid],
				// A reorganisation: the watcher drops a scan older than the last.
				[
					"the parent's scan",
					(): unknown => spent(x, 0, child.tx, 0, live),
					child.txid
				],
				[
					'the close, mined again',
					(): unknown => spent(x, 0, commitment, SPENT_AT + 1, live),
					live.txid
				]
			];
			for (const [label, run, on] of steps) {
				run();
				expect(savedExitOn(x), label).to.equal(on);
			}
			expect(exitsSent(x, child.txid), 'broadcasts on the splice').to.equal(2);
		});

		it(`keeps the saved splice exit when the splice's own close is confirmed in ${era} and only the parent's last height is left (#2350)`, async () => {
			const { x, live, child } = await setup(s);
			const m = x.p.managers[0];
			report(x, 0, live.txid, PAIR_HEIGHT);
			report(x, 0, child.txid, 0, true);
			expect(forceExit(x, 0).ok, 'the force close').to.equal(true);
			expect(savedExitOn(x), 'the saved exit').to.equal(child.txid);
			// The parent's script changed: its depth goes, its height stays until
			// the watch's next answer.
			m.forgetFinalFundingConfirmation(x.p.channelId, live.txid);
			const commitment = Transaction.fromBuffer(exitOn(x, 1, child.txid));
			spent(x, 0, commitment, SPENT_AT, {
				txid: child.txid,
				outputIndex: child.index
			});
			const reports: [string, () => void][] = [
				['the delayed sighting', (): void => report(x, 0, child.txid, 0, true)],
				['the splice absent', (): void => report(x, 0, child.txid, undefined)],
				[
					"the parent's delayed height",
					(): void => report(x, 0, live.txid, PAIR_HEIGHT)
				],
				['the parent absent', (): void => report(x, 0, live.txid, undefined)]
			];
			for (const [label, run] of reports) {
				run();
				expect(closeOf(m, x.p.id)?.txid, label).to.equal(commitment.getId());
				expect(savedExitOn(x), label).to.equal(child.txid);
				expect(exitsSent(x, live.txid), label).to.equal(0);
			}
		});
	}

	for (const [from, to] of [
		['asset', 'plain'],
		['plain', 'asset']
	] as const)
		it(`keeps a confirmed close of a conversion's parent over the depth its funding had before, and over its late sighting, on a channel converted to ${to} (#2364)`, async () => {
			const x = await lockRun(s, from);
			await adoptBoth(x);
			const m = x.p.managers[0];
			m.handleNewBlock(x.chain.tipHeight);
			report(x, 0, x.cand, SPENT_AT);
			m.handleFundingConfirmed(x.p.channelId, x.cand as never);
			forgetFunding(x, 0, x.parent);
			await settleLong(x.p);
			expect(depthOf(x, 0), "the conversion's funding is at depth").to.equal(
				true
			);
			const parent = parentOutpoint(x);
			await expectOutranked(x, strangerOn(parent), parent, x.cand);
		});

	it("takes the splice's exit when the splice and its own close are mined before the splice was seen (#2350)", async () => {
		const { x, live, child } = await openingEra(s);
		forceCloseOnParent(x, live);
		forgetFunding(x, 0, live.txid);
		spent(x, 0, Transaction.fromBuffer(exitOn(x, 1, child.txid)), SPENT_AT, {
			txid: child.txid,
			outputIndex: child.index
		});
		expect(savedExitOn(x)).to.equal(child.txid);
		expect(exitsSent(x, child.txid)).to.equal(1);
	});

	it('keeps the saved parent exit when a reorganisation puts its close back in the mempool over a late sighting (#2350)', async () => {
		const { x, live, child } = await openingEra(s);
		forceCloseOnParent(x, live);
		forgetFunding(x, 0, live.txid);
		const commitment = Transaction.fromBuffer(exitOn(x, 1, live.txid));
		spent(x, 0, commitment, SPENT_AT, live);
		report(x, 0, child.txid, 0, true);
		spent(x, 0, commitment, 0, live);
		expect(savedExitOn(x)).to.equal(live.txid);
		expect(exitsSent(x, child.txid)).to.equal(0);
	});

	it("keeps the first splice's saved exit when a second one's sighting follows the first's confirmed close (#2350)", async () => {
		const x = await lockRun(s, 'asset');
		await adoptBoth(x);
		x.p.managers[0].handleNewBlock(x.chain.tipHeight);
		const first = await eraSplice(x, 'first');
		const second = await fundEraSplice(x, 'second');
		const live = { txid: first.txid, outputIndex: first.index };
		forceCloseOnParent(x, live);
		// The record's funding keeps its last height, with its depth gone.
		report(x, 0, x.cand, PAIR_HEIGHT);
		x.p.managers[0].forgetFinalFundingConfirmation(x.p.channelId, x.cand);
		forgetFunding(x, 0, first.txid);
		const commitment = Transaction.fromBuffer(exitOn(x, 1, first.txid));
		spent(x, 0, commitment, SPENT_AT, live);
		for (const height of [0, undefined]) {
			report(x, 0, second.txid, height, height !== undefined);
			const label = 'the second splice reported at height ' + height;
			expect(closeOf(x.p.managers[0], x.p.id)?.txid, label).to.equal(
				commitment.getId()
			);
			expect(savedExitOn(x), label).to.equal(first.txid);
			expect(exitsSent(x, x.cand), label).to.equal(0);
			expect(exitsSent(x, second.txid), label).to.equal(0);
		}
		// A reorganisation drops the close before the second is checked again.
		report(x, 0, second.txid, 0, true);
		report(x, 0, first.txid, PAIR_HEIGHT);
		x.p.managers[0].handleFundingConfirmed(x.p.channelId, first.txid as never);
		expect(closeOf(x.p.managers[0], x.p.id)).to.equal(undefined);
		expect(savedExitOn(x), 'the close is gone').to.equal(first.txid);
		expect(exitsSent(x, second.txid), 'the close is gone').to.equal(0);
	});

	/** A splice of side 0's channel and the funding it spent. */
	interface ISpliceStep {
		x: IExitPair;
		parent: { tx: Transaction; index: number };
		child: { tx: Transaction; index: number };
	}

	async function adoptedOnOpening(): Promise<ISpliceStep> {
		const { p, child, childIndex } = await splicedPlainPair(s);
		const opening = p.stores[0].loadFinalOpening(p.id)!;
		return {
			x: { p } as IExitPair,
			parent: {
				tx: Transaction.fromHex(opening.fundingTxHex),
				index: opening.fundingOutputIndex
			},
			child: { tx: child, index: childIndex }
		};
	}

	async function adoptedOnRecord(): Promise<ISpliceStep> {
		const x = await lockRun(s, 'asset');
		await adoptBoth(x);
		const child = await eraSplice(x, 'adopted');
		const { funding } = x.p.stores[0].loadFinalChannelTypeRecords(x.p.id)[0];
		return {
			x,
			parent: {
				tx: Transaction.fromHex(funding.fundingTxHex),
				index: funding.fundingOutputIndex
			},
			child: { tx: child.tx, index: child.index }
		};
	}

	/** The same steps for a splice still waiting for its lock, seen in the mempool. */
	const waiting =
		(setup: typeof openingEra) => async (): Promise<ISpliceStep> => {
			const { x, child } = await setup(s);
			const spends = x.p.managers[0].finalSpliceParent(x.p.id, child.txid)!;
			report(x, 0, child.txid, 0, true);
			return {
				x,
				parent: {
					tx: Transaction.fromHex(spends.fundingTxHex),
					index: spends.fundingOutputIndex
				},
				child: { tx: child.tx, index: child.index }
			};
		};

	for (const [state, era, spliced] of [
		['adopted', "a plain opening's era", adoptedOnOpening],
		['adopted', "a plain record's era", adoptedOnRecord],
		['pending', "a plain opening's era", waiting(openingEra)],
		['pending', "a plain record's era", waiting((d) => recordEra(d, true))]
	] as const)
		for (const [tip, blocks] of [
			['the same height', 0],
			['the next height', 1]
		] as const)
			it(`moves the saved exit to the parent when a new tip at ${tip} drops the ${state} splice and its confirmed close in ${era} (#2350)`, async () => {
				const { x, parent, child } = await spliced();
				const m = x.p.managers[0];
				const [parentTxid, childTxid] = [parent.tx.getId(), child.tx.getId()];
				const tipHeight = PAIR_HEIGHT + 20;
				const commitment = Transaction.fromBuffer(exitOn(x, 1, childTxid));
				expect(forceExit(x, 0).ok, 'the force close').to.equal(true);
				expect(savedExitOn(x), 'the saved exit').to.equal(childTxid);

				const backend = new TwoExitBackend();
				for (const tx of [parent.tx, child.tx, commitment])
					backend.setTransaction(tx);
				const watcher = new ChainWatcher({
					backend,
					channelManager: m,
					missingDebounceMs: 0
				} as never);
				const errors: Error[] = [];
				watcher.on('error', (e: Error) => errors.push(e));
				// As the node does.
				watcher.on('funding:depth-lost', (id: Buffer, txid: string) =>
					m.forgetFinalFundingConfirmation(id, txid)
				);
				const serve = (
					{ tx, index }: ISpliceStep['parent'],
					history: { txid: string; height: number }[],
					unspentAt?: number
				): void => {
					const { script, value } = tx.outs[index];
					const hash = computeScriptHash(Buffer.from(script));
					backend.setHistory(hash, history);
					backend.coins.set(
						hash,
						unspentAt === undefined
							? []
							: [
									{
										txid: tx.getId(),
										outputIndex: index,
										valueSat: value,
										height: unspentAt
									}
							  ]
					);
				};
				const parentRow = { txid: parentTxid, height: PAIR_HEIGHT };
				const childRow = { txid: childTxid, height: tipHeight - 1 };
				serve(parent, [parentRow, childRow]);
				serve(child, [
					childRow,
					{ txid: commitment.getId(), height: tipHeight }
				]);
				await watcher.start();
				try {
					for (const { tx, index } of [parent, child]) {
						forgetFunding(x, 0, tx.getId());
						const { script, value } = tx.outs[index];
						await watcher.watchFinalFundingOutput(
							x.p.channelId,
							tx.getId(),
							index,
							1,
							Buffer.from(script),
							value,
							true
						);
					}
					for (const label of ['the close', 'a new tip that keeps it']) {
						backend.newBlock(tipHeight);
						await settleLong(x.p);
						expect(closeOf(m, x.p.id)?.txid, label).to.equal(
							commitment.getId()
						);
						expect(savedExitOn(x), label).to.equal(childTxid);
						expect(exitsSent(x, parentTxid), label).to.equal(0);
					}

					serve(parent, [parentRow], PAIR_HEIGHT);
					serve(child, []);
					backend.newBlock(tipHeight + blocks);
					await settleLong(x.p);
					expect(savedExitOn(x), 'the splice is gone').to.equal(parentTxid);
					expect(exitsSent(x, parentTxid), 'the splice is gone').to.equal(1);
					expect(forceExit(x, 0).ok, 'a repeated force close').to.equal(true);
					expect(savedExitOn(x), 'a repeated force close').to.equal(parentTxid);
					expect(errors).to.deep.equal([]);
				} finally {
					watcher.stop();
				}
			});

	/**
	 * The candidate's check, held since before the parent's close confirms,
	 * reports after it. Side 0's operator force closes before the check with
	 * `forced`, else once it has reported.
	 */
	async function heldCheck(block: boolean, forced: boolean): Promise<void> {
		const x = await lockRun(s, 'asset');
		const m = x.p.managers[0];
		const live = { txid: x.cand, outputIndex: x.candIndex };
		const backend = new TwoExitBackend();
		const watcher = new ChainWatcher({
			backend,
			channelManager: m,
			missingDebounceMs: 0
		} as never);
		const errors: Error[] = [];
		watcher.on('error', (e: Error) => errors.push(e));
		await watcher.start();
		// The watcher's last block is before the adoption: one after it drops the marker.
		backend.newBlock(SPENT_AT);
		await adoptBoth(x);
		if (block) backend.newBlock(SPENT_AT);
		const child = await fundEraSplice(x, 'record');
		if (forced) forceCloseOnParent(x, live);

		const commitment = Transaction.fromBuffer(exitOn(x, 1, live.txid));
		const parent = Transaction.fromHex(
			m.finalSpliceParent(x.p.id, child.txid)!.fundingTxHex
		).outs[live.outputIndex];
		const output = child.tx.outs[child.index];
		const parentHash = computeScriptHash(Buffer.from(parent.script));
		const parentRow = { txid: live.txid, height: PAIR_HEIGHT };

		for (const tx of [child.tx, commitment]) backend.setTransaction(tx);
		backend.setHistory(parentHash, [
			parentRow,
			{ txid: child.txid, height: 0 }
		]);
		backend.coins.set(computeScriptHash(Buffer.from(output.script)), [
			{
				txid: child.txid,
				outputIndex: child.index,
				valueSat: output.value,
				height: 0
			}
		]);
		// The first read of the parent's history is the candidate check's.
		const asked = deferred();
		const release = deferred();
		const read = backend.getScriptHashHistory.bind(backend);
		let held = false;
		backend.getScriptHashHistory = async (hash): ReturnType<typeof read> => {
			const rows = await read(hash);
			if (hash === parentHash && !held) {
				held = true;
				asked.resolve();
				await release.promise;
			}
			return rows;
		};
		try {
			// The watcher forgets the parent's depth once the splice spends it.
			forgetFunding(x, 0, live.txid);
			const candidate = watcher.watchFinalFundingOutput(
				x.p.channelId,
				child.txid,
				child.index,
				1,
				Buffer.from(output.script),
				output.value,
				true
			);
			await asked.promise;
			backend.setHistory(parentHash, [
				parentRow,
				{ txid: commitment.getId(), height: SPENT_AT }
			]);
			await watcher.watchFinalFundingOutput(
				x.p.channelId,
				live.txid,
				live.outputIndex,
				1,
				Buffer.from(parent.script),
				parent.value,
				true
			);
			await settleLong(x.p);
			const closed = (label: string): void => {
				expect(closeOf(m, x.p.id)?.txid, label).to.equal(commitment.getId());
				expect(depthOf(x, 0), label).to.equal(false);
				expect(listedState(x, 0), label).to.equal(ChannelState.FORCE_CLOSED);
				if (!forced) return;
				expect(savedExitOn(x), label).to.equal(live.txid);
				expect(exitsSent(x, child.txid), label).to.equal(0);
			};
			closed("the parent's watch reports the close");
			release.resolve();
			await candidate;
			await settleLong(x.p);
			expect(
				(
					m as unknown as {
						finalObservedFunding: Map<string, Map<string, unknown>>;
					}
				).finalObservedFunding
					.get(x.p.id)
					?.get(child.txid),
				'the held check reported the sighting'
			).to.deep.equal({ height: 0, parentAtDepth: true });
			expect(markerHeld(x), "the opening's marker").to.equal(!block);
			closed("the candidate's held check reports");
			if (!forced) forceCloseOnParent(x, live);
			report(x, 0, child.txid, undefined);
			closed('the candidate is reported absent');
			expect(errors).to.deep.equal([]);
		} finally {
			release.resolve();
			watcher.stop();
		}
	}

	it("keeps a confirmed close when the candidate's check, held since before the close, reports after it and before the first block (#2294)", () =>
		heldCheck(false, false));

	it("keeps the saved parent exit when the candidate's check, held since before the close, reports after it (#2350)", () =>
		heldCheck(true, true));

	describe('a locked candidate loses its depth in a reorganisation (#2351)', () => {
		/** Side 0's watcher has the candidate at depth and locked, the peer has not. */
		async function lockedRun(): Promise<{
			x: IExitPair;
			watcher: ChainWatcher;
			backend: TwoExitBackend;
			commitment: Transaction;
			lost: string[];
			errors: Error[];
			/** The candidate's coin, and the parent's history. */
			childHash: string;
			parentHash: string;
			/** The replacement chain: the candidate unmined, the peer's commitment in a block. */
			reorganise(): void;
			candidateDepth(): boolean;
			closed(label: string): void;
		}> {
			const { x, live, child } = await openingEra(s);
			const m = x.p.managers[0];
			const backend = new TwoExitBackend();
			const watcher = new ChainWatcher({
				backend,
				channelManager: m,
				missingDebounceMs: 0
			} as never);
			const errors: Error[] = [];
			const lost: string[] = [];
			watcher.on('error', (e: Error) => errors.push(e));
			// As the node wires it.
			watcher.on('funding:depth-lost', (id: Buffer, txid: string) => {
				lost.push(txid);
				m.forgetFinalFundingConfirmation(id, txid);
			});
			await watcher.start();
			backend.newBlock(SPENT_AT);

			const commitment = Transaction.fromBuffer(exitOn(x, 1, live.txid));
			const parent = Transaction.fromHex(
				m.finalSpliceParent(x.p.id, child.txid)!.fundingTxHex
			).outs[live.outputIndex];
			const output = child.tx.outs[child.index];
			const parentHash = computeScriptHash(Buffer.from(parent.script));
			const childHash = computeScriptHash(Buffer.from(output.script));
			const parentRow = { txid: live.txid, height: PAIR_HEIGHT };
			const coin = {
				txid: child.txid,
				outputIndex: child.index,
				valueSat: output.value
			};
			for (const tx of [child.tx, commitment]) backend.setTransaction(tx);
			backend.setHistory(parentHash, [
				parentRow,
				{ txid: child.txid, height: SPENT_AT }
			]);
			backend.coins.set(childHash, [{ ...coin, height: SPENT_AT }]);
			await watcher.watchFinalFundingOutput(
				x.p.channelId,
				live.txid,
				live.outputIndex,
				1,
				Buffer.from(parent.script),
				parent.value
			);
			await watcher.watchFinalFundingOutput(
				x.p.channelId,
				child.txid,
				child.index,
				1,
				Buffer.from(output.script),
				output.value,
				true
			);
			// The watcher forgets the parent's depth once the splice spends it.
			forgetFunding(x, 0, live.txid);
			await settleLong(x.p);
			const attempt = x.p.stores[0].loadFinalSpliceAttempts(x.p.id).at(-1)!;
			expect(
				[attempt.localLock, attempt.peerLock, attempt.adopted],
				"our lock is made, the peer's is pending"
			).to.deep.equal([child.txid, undefined, undefined]);
			expect(depthOf(x, 0), 'the locked candidate is at depth').to.equal(true);
			lost.length = 0;
			return {
				x,
				watcher,
				backend,
				commitment,
				lost,
				errors,
				childHash,
				parentHash,
				reorganise: (): void => {
					backend.coins.set(childHash, [{ ...coin, height: 0 }]);
					backend.setHistory(parentHash, [
						parentRow,
						{ txid: commitment.getId(), height: SPENT_AT }
					]);
				},
				candidateDepth: (): boolean =>
					!!(
						m as unknown as { finalDepthByChannel: Map<string, Set<string>> }
					).finalDepthByChannel
						.get(x.p.id)
						?.has(child.txid),
				closed: (label): void => {
					expect(closeOf(m, x.p.id)?.txid, label).to.equal(commitment.getId());
					expect(depthOf(x, 0), label).to.equal(false);
					expect(listedState(x, 0), label).to.equal(ChannelState.FORCE_CLOSED);
				}
			};
		}

		/** Hold the candidate check's read of the parent's history, the first after this. */
		function holdParentRead(
			backend: TwoExitBackend,
			parentHash: string
		): { asked: Promise<void>; release(error?: Error): void } {
			const asked = deferred();
			const held = deferred();
			const read = backend.getScriptHashHistory.bind(backend);
			let first = true;
			backend.getScriptHashHistory = async (hash): ReturnType<typeof read> => {
				const rows = await read(hash);
				if (hash === parentHash && first) {
					first = false;
					asked.resolve();
					await held.promise;
				}
				return rows;
			};
			return {
				asked: asked.promise,
				release: (error): void => (error ? held.reject(error) : held.resolve())
			};
		}

		/** The commitment's report, as the parent's watch makes it. */
		const reportClose = (r: Awaited<ReturnType<typeof lockedRun>>): void => {
			const { x, commitment } = r;
			const [input] = commitment.ins;
			spent(x, 0, commitment, SPENT_AT, {
				txid: Buffer.from(input.hash).reverse().toString('hex'),
				outputIndex: input.index
			});
		};

		for (const again of [false, true])
			it(
				'keeps the confirmed close when the periodic recheck, held on the parent, reports the candidate in the mempool' +
					(again ? ", with the parent's watch reporting twice" : ''),
				async () => {
					const r = await lockedRun();
					const { x, watcher, backend } = r;
					// The parent's own check reads its coin first: only the candidate's reads this history.
					const parentCoins = deferred();
					const list = backend.listUnspent.bind(backend);
					backend.listUnspent = async (hash): ReturnType<typeof list> => {
						if (hash === r.parentHash) await parentCoins.promise;
						return list(hash);
					};
					const hold = holdParentRead(backend, r.parentHash);
					try {
						r.reorganise();
						watcher.recheckAllWatches();
						await hold.asked;
						parentCoins.resolve();
						await settleLong(x.p);
						r.closed("the parent's watch reports the close");
						if (again) {
							// The parent is checked again while the candidate's check is held.
							report(x, 0, x.p.fundingTxid, undefined);
							r.closed("the parent's watch reports again");
						}
						hold.release();
						await settleLong(x.p);
						r.closed("the candidate's held check reports");
						expect(r.candidateDepth(), "the candidate's depth").to.equal(false);
						expect(r.lost).to.have.length(1);
						expect(r.errors).to.deep.equal([]);
					} finally {
						parentCoins.resolve();
						hold.release();
						watcher.stop();
					}
				}
			);

		for (const mined of [false, true])
			it(
				"keeps the confirmed close when the parent's next spend scan fails while the candidate's coin is read, " +
					(mined
						? 'until the candidate is read in a block again'
						: 'and after the candidate is read in the mempool') +
					' (#2364)',
				async () => {
					const r = await lockedRun();
					const { x, watcher, backend } = r;
					const coins = deferred();
					const list = backend.listUnspent.bind(backend);
					backend.listUnspent = async (hash): ReturnType<typeof list> => {
						if (hash === r.childHash) await coins.promise;
						return list(hash);
					};
					const settled = backend.coins.get(r.childHash)!;
					try {
						r.reorganise();
						watcher.recheckAllWatches();
						await settleLong(x.p);
						r.closed("the parent's watch reports the close");
						const read = backend.getScriptHashHistory.bind(backend);
						backend.getScriptHashHistory = async (
							hash
						): ReturnType<typeof read> => {
							if (hash !== r.parentHash) return read(hash);
							backend.getScriptHashHistory = read;
							throw new Error('chain unavailable');
						};
						watcher.recheckAllWatches();
						await settleLong(x.p);
						expect(r.errors.map((e) => e.message)).to.deep.equal([
							'chain unavailable'
						]);
						expect(r.candidateDepth(), 'the candidate is still read').to.equal(
							true
						);
						r.closed("the parent's spend scan fails");
						if (mined) backend.coins.set(r.childHash, settled);
						coins.resolve();
						await settleLong(x.p);
						expect(r.candidateDepth(), "the candidate's depth").to.equal(mined);
						if (mined) {
							expect(closeOf(x.p.managers[0], x.p.id)).to.equal(undefined);
							expect(depthOf(x, 0)).to.equal(true);
						} else r.closed('the candidate is read in the mempool');
					} finally {
						coins.resolve();
						watcher.stop();
					}
				}
			);

		it("keeps the confirmed close when the candidate's coin cannot be read", async () => {
			const r = await lockedRun();
			try {
				reportClose(r);
				r.closed('the close is reported');
				const list = r.backend.listUnspent.bind(r.backend);
				r.backend.listUnspent = async (hash): ReturnType<typeof list> => {
					if (hash === r.childHash) throw new Error('chain unavailable');
					return list(hash);
				};
				// Only the candidate's watch reads: the parent's would report the close again.
				r.watcher.removeWatchedFunding(r.x.p.channelId);
				r.watcher.recheckAllWatches();
				await settleLong(r.x.p);
				expect(r.errors.map((e) => e.message)).to.deep.equal([
					'chain unavailable'
				]);
				r.closed("the candidate's check fails");
				expect(r.candidateDepth(), "the candidate's depth").to.equal(false);
			} finally {
				r.watcher.stop();
			}
		});

		it("keeps the confirmed close when the parent's history cannot be read", async () => {
			const r = await lockedRun();
			const hold = holdParentRead(r.backend, r.parentHash);
			try {
				r.watcher.removeWatchedFunding(r.x.p.channelId);
				// The candidate's coin is read before the reorganisation, so it is at depth still.
				r.watcher.recheckAllWatches();
				await hold.asked;
				reportClose(r);
				r.closed('the close is reported');
				hold.release(new Error('chain unavailable'));
				await settleLong(r.x.p);
				expect(r.errors.map((e) => e.message)).to.deep.equal([
					'chain unavailable'
				]);
				r.closed("the candidate's check fails");
				expect(r.candidateDepth(), "the candidate's depth").to.equal(false);
			} finally {
				hold.release();
				r.watcher.stop();
			}
		});
	});
});
