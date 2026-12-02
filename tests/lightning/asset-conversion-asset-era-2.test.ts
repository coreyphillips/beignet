/**
 * #2151 Step 5c2b1, contract sections 1 and 2 with amendments v1.1 items
 * 9, 10, 13 and 18 and v1.2 items 2, 3 and 5: the seed refusal by current
 * type, and an era 0 asset splice's leftovers under a later asset record.
 *
 * Flipped by #2151 Step 5c2b2 (section 1; v1.1 item 6, v1.2 item 1): the
 * seed refusal is gone, so an asset record splices at its seed. The K3
 * cases each build their own fixtures (v1.1 item 6, NIT-11).
 * - K3 (a): an asset record at its seed (no update round since its
 *   conversion), on the P3 shape from side 0 and on the P4 shape from side
 *   1 (so each side starts once and takes the peer's STFU once): the
 *   splice goes and binds the seed state; a second start at the seed from
 *   the other side while it is pending is refused as busy; no refusal at
 *   the seed carries the removed seed text (v1.1 item 12, NIT-8).
 * - K3 (b): the committed window (v1.1 item 13 of 5c2b1): while round
 *   N + 1 is secured on our side and its revocation not yet received, our
 *   start gets "An asset commitment update is still in progress"; once
 *   the round completes the splice goes and binds N + 1, on both shapes.
 * - K3 (c): a P3 record at N = 9 splices at its seed, at state 9.
 * - K3 (d): the direct pins (v1.1 item 9 as v1.2 item 2 rewrites it), on
 *   an asset opening that spliced in era 0 (P5): the signature round's
 *   constructor and `retainAssetSpliceExitProofs` refuse a plain record
 *   with 2a's text (expected green, as our start does); on the asset
 *   record at its seed of 0 they refuse era 0's receipt, whose parent is
 *   no member of the seed state, with "Asset splice parent differs from
 *   signed predecessor" (5c2b2 v1.1 item 10 as v1.2 items 1 and 2 read
 *   it).
 * - K4 (P5): after the asset record's adoption in the same process, the
 *   coordinator holds no era 0 entry and an observation of era 0's child
 *   writes nothing (v1.1 item 18); after a round, era 0's assembled begin
 *   does not block the record era: the splice goes, locks and is adopted,
 *   and era 0's lock rows are unchanged.
 * - NOTE-3 (the diff review, P3 then plain): a plain opening converted
 *   to asset, an in-era splice, then a later conversion back to plain
 *   over the child. On that plain record over a plain opening the
 *   signature round's constructor, given the in-era splice's own layout,
 *   and the proof retention keep 2a's text.
 * - C5 (the 5c2b1 mutation checks, P5): right after the plain record's
 *   adoption (record 1) in the same process, the coordinator holds no era
 *   0 entry either, and an observation of era 0's child writes nothing: a
 *   plain record's era registers no asset splice (v1.1 item 18).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { MessageType } from './helpers/conversion-funding';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	addAssetHtlc,
	adoptBoth,
	assetEraSplice,
	committedHeightOf,
	convertAgain,
	coordinatorHas,
	currentTypeOf,
	expectPayment,
	fundAssetEraSplice,
	LOCK_5C1_TEXTS,
	LOCK_5C2B1_TEXTS,
	LOCK_5C2B2_TEXTS,
	lockRun,
	outcome,
	recordsOf,
	settleLong,
	spliceReceiptsOf,
	splicedAssetRun,
	startAssetEraSplice,
	type ILockRun
} from './helpers/conversion-lock';
import { assetSpliceUpdateHead } from '../../src/lightning/storage/asset-update-history';
import { retainAssetSpliceExitProofs } from '../../src/lightning/storage/asset-splice-exit-proofs';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';

const TWO_A = 'throws: ' + LOCK_5C1_TEXTS.splice;
const PREDECESSOR = 'throws: ' + LOCK_5C2B2_TEXTS.predecessor;
/**
 * The 5c2b1 seed refusal's text, which #2151 Step 5c2b2 removes (section 1;
 * v1.1 item 12, NIT-8): the one place a test names it, to pin that no
 * refusal at a seed carries it.
 */
const REMOVED_SEED_TEXT =
	'Asset splice of a converted channel needs an update round since its conversion';

/** The P3 or P4 asset record at its seed, adopted. */
async function seedShape(
	s: Scratch,
	kind: 'P3' | 'P4',
	label: string
): Promise<ILockRun> {
	const r = await lockRun(s, kind === 'P3' ? 'plain' : 'asset');
	await adoptBoth(r);
	if (kind === 'P3') return r;
	const { r2 } = await convertAgain(r, ' ' + label);
	await adoptBoth(r2);
	return r2;
}

/** The signature round's constructor arguments captured per store from era 0's splice. */
type RoundArgs = Parameters<SqliteStorage['assetSpliceSignatureRound']>;

/** P5 (section 0): an asset opening spliced in era 0, to plain, back to asset, with what K3 (d) reads on the way. */
interface IP5 {
	r: ILockRun;
	r2: ILockRun;
	/** Era 0's adopted asset splice child, the first conversion's parent. */
	era0: string;
	/** Each side's outcomes on the plain record (record 1). */
	plain: { start: string; round: string; retain: string }[];
	/** Side i's direct outcomes now: the signature round's constructor and the proof retention. */
	direct(i: 0 | 1): { round: string; retain: string };
	/**
	 * Right after record 1's adoption: whether each side's coordinator holds
	 * era 0's child, the outcome of an observation of era 0's child at
	 * another block on both sides ('ok' or the throw), and each side's asset
	 * splice scope row count before and after it.
	 */
	atPlain: { held: boolean[]; observed: string; rows: [number[], number[]] };
}

async function buildP5(s: Scratch): Promise<IP5> {
	const proto = SqliteStorage.prototype as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const original = proto.assetSpliceSignatureRound;
	const captured = new Map<object, RoundArgs>();
	proto.assetSpliceSignatureRound = function (
		this: object,
		...a: unknown[]
	): unknown {
		if (!captured.has(this)) captured.set(this, a as RoundArgs);
		return original.apply(this, a);
	};
	let run: Awaited<ReturnType<typeof splicedAssetRun>>;
	try {
		run = await splicedAssetRun(s);
	} finally {
		proto.assetSpliceSignatureRound = original;
	}
	const { r } = run;
	await adoptBoth(r);
	const rows = (i: 0 | 1): number =>
		r.p.stores[i].readAssetSpliceJournal(r.p.id).records.length;
	const held = [0, 1].map((i): boolean =>
		coordinatorHas(r, i as 0 | 1, r.parent)
	);
	const before = [rows(0), rows(1)];
	// Contained, so a throw is C5's finding and the other P5 cases still run.
	let observed = 'ok';
	try {
		for (const i of [0, 1] as const)
			await r.p.managers[i].observeAssetSpliceFunding(
				r.p.id,
				r.parent,
				r.chain.tipHeight,
				async (): Promise<IAssetSpliceAnchor> => ({
					txid: r.parent,
					blockHash: 'cf'.repeat(32),
					confirmations: 4
				}),
				(): boolean => true
			);
	} catch (e) {
		observed = 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
	await settleLong(r.p);
	const atPlain: IP5['atPlain'] = {
		held,
		observed,
		rows: [before, [rows(0), rows(1)]]
	};
	const direct = (i: 0 | 1): { round: string; retain: string } => {
		const store = r.p.stores[i];
		const args = captured.get(store);
		return {
			round: args
				? outcome(() => store.assetSpliceSignatureRound(...args))
				: 'no era 0 signature round',
			retain: outcome(() =>
				retainAssetSpliceExitProofs(
					store,
					r.p.id,
					spliceReceiptsOf(r, i).at(-1)!
				)
			)
		};
	};
	const plain = [];
	for (const i of [0, 1] as const) {
		const { out } = await startAssetEraSplice(r, 'P5 plain record ' + i, {
			from: i
		});
		plain.push({ start: out, ...direct(i) });
	}
	const { r2 } = await convertAgain(r, ' P5 second');
	await adoptBoth(r2);
	return { r, r2, era0: r.parent, plain, direct, atPlain };
}

describe('Asset splices on a converted channel 2 (#2151 Step 5c2b1, sections 1 and 2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-era-2-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	let p5: Promise<IP5> | undefined;
	const sharedP5 = (): Promise<IP5> => (p5 ??= buildP5(s));

	it('K3 (a), flipped by 5c2b2. an asset record at its seed splices, on P3 from side 0 and on P4 from side 1: the splice goes and binds the seed state; a second start at the seed from the other side is refused as busy; no refusal at the seed carries the removed seed text (v1.1 items 6 and 12)', async (): Promise<void> => {
		for (const [label, from] of [
			['P3', 0],
			['P4', 1]
		] as const) {
			const r = await seedShape(s, label, 'K3 (a) ' + label);
			const n = recordsOf(r, 0).at(-1)!.stateNumber;
			for (const i of [0, 1] as const) {
				expect(
					currentTypeOf(r, i),
					label + ': side ' + i + "'s current type"
				).to.equal('asset');
				expect(
					committedHeightOf(r, i),
					label + ': side ' + i + ' is at the seed'
				).to.equal(n);
			}
			const marks = [r.p.errors[0].length, r.p.errors[1].length];
			const child = await fundAssetEraSplice(r, 'K3 (a) ' + label, { from });
			expect(
				child.state,
				label + ': side ' + from + "'s splice binds the seed state"
			).to.equal(n);
			const other = (1 - from) as 0 | 1;
			const second = await startAssetEraSplice(
				r,
				'K3 (a) ' + label + ' second',
				{ from: other }
			);
			expect(
				second.out,
				label +
					': side ' +
					other +
					"'s second start at the seed while the splice is pending"
			).to.equal('throws: ' + LOCK_5C2B1_TEXTS.idle);
			const refusals = [
				second.out,
				...r.p.errors[0].slice(marks[0]),
				...r.p.errors[1].slice(marks[1])
			];
			expect(
				refusals.filter((x): boolean => x.includes(REMOVED_SEED_TEXT)),
				label +
					': no refusal at the seed, started or reported on either side, carries the removed seed text (NIT-8)'
			).to.deep.equal([]);
		}
	});

	it("K3 (b), flipped by 5c2b2. the committed window (v1.1 item 13 of 5c2b1): while round N + 1 is secured on side 0 and the peer's revocation is held, side 0's start gets the update in progress text; once the round completes the splice goes and binds N + 1, on P3 and P4", async (): Promise<void> => {
		for (const label of ['P3', 'P4'] as const) {
			const r = await seedShape(s, label, 'K3 (b) ' + label);
			const n = recordsOf(r, 0).at(-1)!.stateNumber;
			const held = (m: { from: number; type: number }): boolean =>
				m.from === 1 && m.type === MessageType.REVOKE_AND_ACK;
			r.p.link.hold(held);
			await addAssetHtlc(r, 0, 'K3 (b) ' + label);
			const head = assetSpliceUpdateHead(r.p.stores[0], r.p.id);
			expect(
				{
					committed: head.committed?.height,
					inProgress: !!head.inProgress,
					secured: [
						...new Set(
							r.p.stores[0]
								.readAssetSpliceJournal<{ kind: string; height?: string }>(
									r.p.id
								)
								.records.filter((x) => x.kind === 'asset-update-secured')
								.map((x) => x.height)
						)
					].at(-1)
				},
				label + ': side 0 has secured round N + 1 and is committed at N'
			).to.deep.equal({
				committed: n,
				inProgress: true,
				secured: String(BigInt(n) + 1n)
			});
			const { out } = await startAssetEraSplice(r, 'K3 (b) window ' + label);
			expect(
				out,
				label +
					": side 0's start in the window gets the update in progress text"
			).to.equal('throws: ' + LOCK_5C2B1_TEXTS.inProgress);
			r.p.link.clearRules();
			r.p.link.release();
			await settleLong(r.p);
			const next = String(BigInt(n) + 1n);
			for (const i of [0, 1] as const)
				expect(
					committedHeightOf(r, i),
					label + ': side ' + i + ' completes round N + 1'
				).to.equal(next);
			const child = await fundAssetEraSplice(r, 'K3 (b) ' + label);
			expect(
				child.state,
				label + ": side 0's splice binds N + 1, the HTLC pending"
			).to.equal(next);
		}
	});

	it('K3 (c), flipped by 5c2b2. a P3 record at N = 9 splices at its seed, at state 9', async (): Promise<void> => {
		const r = await lockRun(s, 'plain', { rounds: 9 });
		await adoptBoth(r);
		for (const i of [0, 1] as const)
			expect(
				recordsOf(r, i).at(-1)!.stateNumber,
				'side ' + i + "'s record is at N = 9"
			).to.equal('9');
		const child = await fundAssetEraSplice(r, 'K3 (c)');
		expect(child.state, "side 0's splice at the seed binds state 9").to.equal(
			'9'
		);
	});

	it("K3 (d), flipped by 5c2b2. the direct pins on P5 (v1.1 item 9, v1.2 item 2): on the plain record, our start, the signature round's constructor and retainAssetSpliceExitProofs keep 2a's text (expected green); on the asset record at its seed of 0, the constructor and retainAssetSpliceExitProofs refuse era 0's receipt as no member of the seed state (5c2b2 v1.2 item 1)", async (): Promise<void> => {
		const { plain, direct } = await sharedP5();
		for (const i of [0, 1] as const)
			expect(
				plain[i],
				'side ' + i + "'s refusals on the plain record (record 1)"
			).to.deep.equal({ start: TWO_A, round: TWO_A, retain: TWO_A });
		for (const i of [0, 1] as const)
			expect(
				direct(i),
				'side ' +
					i +
					"'s refusals of era 0's receipt on the asset record at its seed of 0 (record 2)"
			).to.deep.equal({ round: PREDECESSOR, retain: PREDECESSOR });
	});

	it("NOTE-3 (P3 then plain), diff review. on a plain record over a plain opening, the signature round's constructor and retainAssetSpliceExitProofs keep 2a's text (v1.2 item 2)", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		await expectPayment(r, r.G, 'NOTE-3 a round in the era');
		const proto = SqliteStorage.prototype as unknown as Record<
			string,
			(...a: unknown[]) => unknown
		>;
		const original = proto.assetSpliceSignatureRound;
		const captured = new Map<object, RoundArgs>();
		proto.assetSpliceSignatureRound = function (
			this: object,
			...a: unknown[]
		): unknown {
			if (!captured.has(this)) captured.set(this, a as RoundArgs);
			return original.apply(this, a);
		};
		let child: Awaited<ReturnType<typeof assetEraSplice>>;
		try {
			child = await assetEraSplice(r, 'NOTE-3');
		} finally {
			proto.assetSpliceSignatureRound = original;
		}
		const { r2 } = await convertAgain(r, ' NOTE-3 later');
		await adoptBoth(r2);
		for (const i of [0, 1] as const) {
			const store = r2.p.stores[i];
			const args = captured.get(store);
			expect(
				{
					type: currentTypeOf(r2, i),
					openingAsset: !!store.loadFinalOpeningSession(r2.p.id)?.assetEvidence
				},
				'NOTE-3: side ' + i + "'s plain record over a plain opening"
			).to.deep.equal({ type: 'plain', openingAsset: false });
			expect(
				{
					round: args
						? outcome((): unknown => store.assetSpliceSignatureRound(...args))
						: 'no in-era signature round',
					retain: outcome((): unknown =>
						retainAssetSpliceExitProofs(
							store,
							r2.p.id,
							spliceReceiptsOf(r2, i).find(
								(e): boolean => e.candidate.fundingTxid === child.txid
							)!
						)
					)
				},
				'NOTE-3: side ' + i + "'s refusals on the plain record"
			).to.deep.equal({ round: TWO_A, retain: TWO_A });
		}
	});

	it("C5 (P5), the 5c2b1 mutation checks. right after the plain record's adoption (record 1) in the same process, neither coordinator holds era 0's child and an observation of it at another block writes nothing (v1.1 item 18)", async () => {
		const { atPlain } = await sharedP5();
		expect(
			atPlain.held,
			"neither side's coordinator holds era 0's child once the plain record is adopted"
		).to.deep.equal([false, false]);
		expect(
			atPlain.observed,
			"an observation of era 0's child under the plain record throws on neither side"
		).to.equal('ok');
		expect(
			atPlain.rows[1],
			"neither side's asset splice scope gains a row from an observation of era 0's child under the plain record"
		).to.deep.equal(atPlain.rows[0]);
	});

	it("K4 (P5). after the asset record's adoption in the same process, the coordinator holds no era 0 entry and an observation of era 0's child writes nothing (v1.1 item 18); after a round, era 0's assembled begin does not block the record era: the splice goes, locks and is adopted, and era 0's lock rows are unchanged", async () => {
		const { r2, era0 } = await sharedP5();
		const rows = (i: 0 | 1): number =>
			r2.p.stores[i].readAssetSpliceJournal(r2.p.id).records.length;
		const before = [rows(0), rows(1)];
		for (const i of [0, 1] as const)
			expect(
				coordinatorHas(r2, i, era0),
				'side ' + i + "'s coordinator holds no entry for era 0's child"
			).to.equal(false);
		// The chain watcher reports era 0's child in another block.
		for (const i of [0, 1] as const)
			await r2.p.managers[i].observeAssetSpliceFunding(
				r2.p.id,
				era0,
				r2.chain.tipHeight,
				async (): Promise<IAssetSpliceAnchor> => ({
					txid: era0,
					blockHash: 'ce'.repeat(32),
					confirmations: 4
				}),
				(): boolean => true
			);
		await settleLong(r2.p);
		expect(
			[rows(0), rows(1)],
			"neither side's asset splice scope gains a row from an observation of era 0's child"
		).to.deep.equal(before);
		const era0Locks = (i: 0 | 1): unknown[] =>
			r2.p.stores[i]
				.readAssetSpliceJournal<{
					kind: string;
					event?: { terms: { txid: string } };
				}>(r2.p.id)
				.records.filter(
					(x) => x.kind === 'asset-splice-lock' && x.event?.terms.txid === era0
				);
		const locks = [era0Locks(0), era0Locks(1)];
		await expectPayment(r2, r2.G, 'K4 a round in the era');
		const child = await assetEraSplice(r2, 'K4');
		expect(
			Transaction.fromHex(child.tx.toHex()).ins.some(
				(input) => Buffer.from(input.hash).reverse().toString('hex') === r2.cand
			),
			"side 0's child spends the asset record's funding"
		).to.equal(true);
		expect(
			[era0Locks(0), era0Locks(1)],
			"both sides' era 0 lock rows are unchanged"
		).to.deep.equal(locks);
	});
});
