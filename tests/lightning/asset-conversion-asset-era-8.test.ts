/**
 * #2151 Step 5c2b1, contract sections 2, 3, 5 and 6 with amendments v1.1
 * items 1, 2 and 5: the busy state of an in-era asset splice, its wallet
 * input reservation, and a later conversion over the child.
 *
 * - L5 (P3 and P4, v1.1 items 1 and 2): while an in-era attempt is under
 *   way and unsigned (stopped in its construction, the transport's queue
 *   empty), a conversion start, ours and the peer's, is refused with
 *   "Asset conversion requires no pending splice", and the splice-in's
 *   wallet input is reserved node-wide; the peer's abort of the unsigned
 *   attempt releases it. While a funded candidate is pending: both
 *   conversion starts, the storage's conversion parent reader and the
 *   record writer refuse, a second splice is refused, and the funded
 *   splice's wallet input stays reserved.
 * - L6 (P3, v1.1 item 5): a later conversion over the child, with no
 *   round since the splice: release, the depth of the release's parent
 *   (the child) by the asset gate, lock, adoption, a payment, a restart
 *   and a payment; the new record's parent is the child.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { buildConversion } from './helpers/channel-type-record';
import { MessageType } from './helpers/conversion-funding';
import {
	STUB_COIN,
	txAbort,
	type IWireMessage
} from './helpers/conversion-managers';
import { candidateTx } from './helpers/conversion-two-exits';
import { spliceCoinOutpoint } from './helpers/record-splice-host';
import {
	adoptBoth,
	assetEraSplice,
	assetParentError,
	checkTypeOf,
	committedHeightOf,
	convertAgain,
	depthGates,
	expectPayment,
	fundAssetEraSplice,
	LOCK_5C1_TEXTS,
	LOCK_5C2B1_TEXTS,
	lockRun,
	outcome,
	recordsOf,
	restartBoth,
	setFundingDepth,
	settleLong,
	startAgain,
	startAssetEraSplice,
	type IAssetEraChild,
	type ILockRun
} from './helpers/conversion-lock';

const PENDING = LOCK_5C1_TEXTS.pendingSplice;

/** The P3 or P4 asset record, adopted. */
async function shape(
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

/** Side 0's node-wide reserved wallet outpoints. */
const reserved = (r: ILockRun): string[] => [
	...r.p.stores[0].loadFinalSpliceWalletOutpoints()
];

/** A conversion start of side `from` and its refusal, or undefined when it went. */
async function conversionStart(
	r: ILockRun,
	from: 0 | 1,
	salt: string
): Promise<string | undefined> {
	const started = await startAgain(r.p, salt, from);
	return started.run.start.error;
}

/**
 * The record writer's checks (dry) on side 0 for a conversion back to
 * plain over the live funding at the committed state: 'ok' or its refusal.
 */
function recordWriter(r: ILockRun): string {
	const devices = r.p.stores.map((store, i) => ({ store, root: r.p.roots[i] }));
	const live = candidateTx(r);
	const c = buildConversion(
		devices,
		r.p.id,
		{
			type: 'plain',
			stateNumber: Number(committedHeightOf(r, 0)),
			parent: { tx: live, index: r.candIndex }
		},
		'asset'
	);
	return outcome(() => checkTypeOf(r, 0, c.inputs[0]));
}

async function busyState(r: ILockRun, label: string): Promise<void> {
	await expectPayment(r, r.G, label + ' a round in the era');
	const before = reserved(r);
	// Window 1: the attempt stops in its construction, unsigned.
	const unsigned = label + ' unsigned';
	r.p.link.hold(
		(m: IWireMessage): boolean => m.from === 1 && m.name === 'asset_splice:6'
	);
	const { out, calls } = await startAssetEraSplice(r, unsigned);
	expect(out, label + ': side 0 starts the asset splice').to.equal('ok');
	for (const i of [0, 1] as const)
		expect(
			r.p.stores[i]
				.readAssetSpliceJournal<{ kind: string }>(r.p.id)
				.records.some((x) => x.kind === 'construction-start'),
			label + ': side ' + i + ' is in the construction'
		).to.equal(true);
	expect(
		reserved(r).filter((o) => !before.includes(o)),
		label +
			": side 0 reserves the unsigned attempt's wallet input node-wide (v1.1 item 2)"
	).to.deep.equal([spliceCoinOutpoint(unsigned)]);
	for (const from of [0, 1] as const)
		expect(
			await conversionStart(r, from, ' ' + label + ' window 1 ' + from),
			label +
				': side ' +
				from +
				"'s conversion start while the in-era attempt is unsigned (v1.1 item 1)"
		).to.equal(PENDING);
	// The peer aborts the unsigned attempt.
	r.p.link.clearRules();
	r.p.link.held.splice(0);
	r.p.link.inject(
		1,
		MessageType.TX_ABORT,
		txAbort(r.p.channelId, 'Splice abandoned')
	);
	await settleLong(r.p);
	expect(calls[0], label + ": side 0's host is told to abandon").to.include(
		'abandonSplice'
	);
	expect(
		reserved(r).filter((o) => !before.includes(o)),
		label +
			": the peer's abort of side 0's unsigned attempt releases its wallet input"
	).to.deep.equal([]);
	// Window 2: a funded candidate pending.
	await fundAssetEraSplice(r, label + ' funded');
	expect(
		reserved(r).filter((o) => !before.includes(o)),
		label +
			": side 0 reserves the funded splice's wallet input while it is pending"
	).to.deep.equal([spliceCoinOutpoint(label + ' funded')]);
	for (const from of [0, 1] as const)
		expect(
			await conversionStart(r, from, ' ' + label + ' window 2 ' + from),
			label +
				': side ' +
				from +
				"'s conversion start while the candidate is pending"
		).to.equal(PENDING);
	for (const i of [0, 1] as const)
		expect(
			assetParentError(r.p.stores[i], r.p.id),
			label +
				': side ' +
				i +
				"'s conversion parent reader while the candidate is pending"
		).to.equal(PENDING);
	expect(
		recordWriter(r),
		label + ": side 0's record writer while the candidate is pending"
	).to.equal('throws: Channel type record requires no pending splice attempt');
	const second = await startAssetEraSplice(r, label + ' second');
	expect(
		second.out,
		label + ": side 0's second splice while the candidate is pending"
	).to.equal('throws: ' + LOCK_5C2B1_TEXTS.idle);
}

describe('Asset splices on a converted channel 8 (#2151 Step 5c2b1, sections 2, 3, 5 and 6)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-era-8-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const kind of ['P3', 'P4'] as const)
		it(
			'L5 (' +
				kind +
				"), v1.1 items 1 and 2. an unsigned in-era attempt refuses both conversion starts and reserves its wallet input until the peer's abort releases it; a funded pending candidate refuses both conversion starts, the conversion parent reader, the record writer and a second splice, and keeps its wallet input reserved",
			async () => {
				await busyState(await shape(s, kind, 'L5 ' + kind), 'L5 ' + kind);
			}
		);

	it("L6 (P3), v1.1 item 5. a later conversion over the child with no round since the splice: in the release window the release's parent, the child, sets the depth by the asset gate; then lock, adoption, a payment, a restart and a payment, and the new record's parent is the child", async () => {
		const r = await shape(s, 'P3', 'L6');
		await expectPayment(r, r.G, 'L6 a round in the era');
		const child: IAssetEraChild = await assetEraSplice(r, 'L6');
		const { r2 } = await convertAgain(r, ' L6 later');
		expect(
			r2.parent + ':' + r2.parentIndex,
			"G's later conversion parent is the child"
		).to.equal(child.outpoint);
		const G = r2.G;
		// The record's funding was spent by the child: the watcher forgot it.
		setFundingDepth(r2, G, r2.p.fundingTxid, false);
		setFundingDepth(r2, G, r.cand, false);
		setFundingDepth(r2, G, r2.cand, false);
		setFundingDepth(r2, G, child.txid, false);
		expect(
			depthGates(r2, G),
			"G's depth in the release window with the child off depth, by the asset gate"
		).to.deep.equal([['assetSpliceSpendable', false]]);
		setFundingDepth(r2, G, child.txid, true);
		expect(
			depthGates(r2, G),
			"G's depth in the release window with the child at depth, by the asset gate"
		).to.deep.equal([['assetSpliceSpendable', true]]);
		setFundingDepth(r2, G, r2.p.fundingTxid, true);
		r2.p.managers[G].observeFinalFunding(
			r2.p.id,
			child.txid,
			child.height!,
			false
		);
		await adoptBoth(r2);
		for (const i of [0, 1] as const)
			expect(
				recordsOf(r2, i).at(-1)!.parent,
				'side ' + i + "'s new record's parent is the child"
			).to.deep.equal({ txid: child.txid, outputIndex: child.index });
		await expectPayment(r2, r2.K, 'L6 in the new type');
		await restartBoth(r2);
		await expectPayment(r2, r2.G, 'L6 after a restart');
	});
});
