/**
 * #2151 Step 5c2b2, contract sections 5 and 6 with amendments v1.1 items
 * 11 and 12 and v1.2 item 5: the exits, the busy state and close detection
 * at an asset record's seed of N = 0 with a seed splice, and the HTLC
 * deadline sweep's skip of a plain current type.
 *
 * - M6 (P3 and P4): exits at the seed (section 5). While the seed splice
 *   is pending, each side's exits are on the record's funding and on the
 *   child; once adopted, before any round, still both (NIT-4). A force
 *   close then, with the record's funding forgotten as the watcher does,
 *   broadcasts the exit on the child, and our claim of its delayed output
 *   follows.
 * - S6 (P3, section 6): during a pending seed splice its wallet input is
 *   reserved, both conversion starts and a second splice are refused; our
 *   own pending child's spend of the record's funding is no close, and
 *   the peer's commitment on the record's funding is a close.
 * - NOTE-8 (v1.1 item 11, v1.2 item 5): the transport's HTLC deadline
 *   sweep reads no asset splice begin for a channel whose current type is
 *   a plain record (an asset opening converted to plain), and still reads
 *   one for an asset record.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	closeOf,
	dispatcher,
	SCRIPT,
	spendsOf,
	spent
} from './helpers/conversion-two-exits';
import { spliceCoinOutpoint } from './helpers/record-splice-host';
import { ChannelState } from '../../src/lightning/channel/types';
import { assetSpliceUpdateHead } from '../../src/lightning/storage/asset-update-history';
import {
	adoptBoth,
	currentTypeOf,
	forgetFunding,
	fundAssetEraSplice,
	importedOf,
	LOCK_5C1_TEXTS,
	LOCK_5C2B1_TEXTS,
	lockRun,
	observeAssetChild,
	recordOutpoint,
	recordsOf,
	seedRun,
	startAgain,
	startAssetEraSplice,
	type ILockRun
} from './helpers/conversion-lock';

const ME = 0 as const;
const PEER = 1 as const;

/** Side i's exits' funding txids (display order), sorted. */
const exitsOf = (r: ILockRun, i: 0 | 1): string[] =>
	r.p.stores[i]
		.loadFinalFundingExits(r.p.id)
		.map((e): string => Buffer.from(e.fundingTxid).reverse().toString('hex'))
		.sort();

const at = (outpoint: string): { txid: string; outputIndex: number } => {
	const [txid, index] = outpoint.split(':');
	return { txid, outputIndex: Number(index) };
};

/** M6 on `r` at its seed of 0. */
async function exitsAtSeed(r: ILockRun, label: string): Promise<void> {
	const recordTxid = recordOutpoint(recordsOf(r, ME).at(-1)!).split(':')[0];
	const child = await fundAssetEraSplice(r, label);
	for (const i of [0, 1] as const)
		expect(
			exitsOf(r, i),
			label +
				': side ' +
				i +
				"'s exits while the seed splice is pending: the record's funding and the child"
		).to.deep.equal([recordTxid, child.txid].sort());
	await observeAssetChild(r, child);
	for (const i of [0, 1] as const) {
		expect(
			importedOf(r, i),
			label + ': side ' + i + ' adopts the child'
		).to.include(child.txid);
		expect(
			exitsOf(r, i),
			label +
				': side ' +
				i +
				"'s exits after the adoption, before any round: still both (NIT-4)"
		).to.deep.equal([recordTxid, child.txid].sort());
	}
	forgetFunding(r, ME, r.cand);
	const out = r.p.managers[ME].forceClose(r.p.channelId, SCRIPT);
	expect(
		{ ok: out.ok, error: out.error },
		label + ": side 0's force close"
	).to.deep.equal({ ok: true, error: undefined });
	const raw = (
		out.actions.find((a): boolean => 'tx' in a) as { tx?: Buffer } | undefined
	)?.tx;
	expect(raw, label + ': side 0 broadcasts an exit').to.not.equal(undefined);
	expect(
		spendsOf(raw!),
		label + ": side 0's exit spends the child, the record's funding forgotten"
	).to.equal(child.txid);
	expect(
		dispatcher(r.p.stores[ME], r.p.roots[ME])(
			r.p.channelId,
			Transaction.fromBuffer(raw!),
			SCRIPT,
			2
		).filter((c): boolean => c.relativeDelay > 0).length,
		label + ': side 0 claims its delayed output of the exit'
	).to.be.greaterThan(0);
}

/** A private member of side i's asset splice transport. */
function transportOf(r: ILockRun, i: 0 | 1): Record<string, unknown> {
	const t = (
		r.p.managers[i] as unknown as { assetSplice?: Record<string, unknown> }
	).assetSplice;
	expect(t, 'side ' + i + ' has an asset splice transport').to.not.equal(
		undefined
	);
	return t!;
}

/** Side i's reads of its asset splice begin for the channel in one HTLC deadline sweep. */
function beginReadsInSweep(r: ILockRun, i: 0 | 1): number {
	const t = transportOf(r, i);
	const pending = t.pending as (id: string) => unknown;
	let reads = 0;
	t.pending = function (this: unknown, id: string): unknown {
		if (id === r.p.id) reads++;
		return pending.call(this, id);
	};
	try {
		(t.checkHtlcDeadlines as (height: number, margin: number) => void).call(
			t,
			r.chain.tipHeight,
			0
		);
	} finally {
		delete t.pending;
	}
	return reads;
}

describe('Asset splices at an asset record seed 4 (#2151 Step 5c2b2, sections 5 and 6: exits, the busy state and closes)', function () {
	this.timeout(180000);
	const s: Scratch = scratch('conversion-asset-seed-4-');
	after((): void => s.release());
	afterEach((): void => {
		STUB_COIN.salt = '';
	});

	for (const shape of ['P3', 'P4'] as const)
		it(
			'M6 (' +
				shape +
				", N = 0). exits at the seed: while the seed splice is pending, on the record's funding and on the child; after the adoption, before any round, still both; a force close then, with the record's funding forgotten, broadcasts the exit on the child and its claim follows (section 5)",
			async (): Promise<void> => {
				await exitsAtSeed(
					await seedRun(s, shape, 'M6 ' + shape),
					'M6 ' + shape
				);
			}
		);

	it("S6 (P3, N = 0), section 6. during a pending seed splice its wallet input is reserved, both conversion starts and a second splice are refused; our own pending child's spend of the record's funding is no close, the peer's commitment on the record's funding is a close", async (): Promise<void> => {
		const r = await seedRun(s, 'P3', 'S6');
		const record = recordOutpoint(recordsOf(r, ME).at(-1)!);
		const before = [...r.p.stores[ME].loadFinalSpliceWalletOutpoints()];
		const child = await fundAssetEraSplice(r, 'S6');
		expect(
			[...r.p.stores[ME].loadFinalSpliceWalletOutpoints()].filter(
				(o): boolean => !before.includes(o)
			),
			"side 0 reserves the seed splice's wallet input while it is pending"
		).to.deep.equal([spliceCoinOutpoint('S6')]);
		for (const from of [0, 1] as const)
			expect(
				(await startAgain(r.p, ' S6 conversion ' + from, from)).run.start.error,
				'side ' + from + "'s conversion start while the seed splice is pending"
			).to.equal(LOCK_5C1_TEXTS.pendingSplice);
		expect(
			(await startAssetEraSplice(r, 'S6 second')).out,
			"side 0's second splice while the seed splice is pending"
		).to.equal('throws: ' + LOCK_5C2B1_TEXTS.idle);
		spent(r, ME, child.tx, 0, at(record));
		expect(
			closeOf(r.p.managers[ME], r.p.id),
			"side 0 records no close for its own pending child's spend of the record's funding"
		).to.equal(undefined);
		const peerOnRecord = assetSpliceUpdateHead(
			r.p.stores[PEER],
			r.p.id
		).committed!.members.find(
			(m): boolean => m.fundingTxid + ':' + m.outputIndex === record
		);
		expect(
			peerOnRecord,
			"the peer's seed member on the record's funding"
		).to.not.equal(undefined);
		spent(
			r,
			ME,
			Transaction.fromHex(peerOnRecord!.localCommitment),
			0,
			at(record)
		);
		expect(
			closeOf(r.p.managers[ME], r.p.id)?.state,
			"side 0 records the peer's commitment on the record's funding while the seed splice is pending as a close"
		).to.equal(ChannelState.FORCE_CLOSED);
	});

	it('NOTE-8 (v1.1 item 11, v1.2 item 5). the HTLC deadline sweep reads no asset splice begin for a plain current type, and reads one for an asset record', async (): Promise<void> => {
		const plain = await lockRun(s, 'asset');
		await adoptBoth(plain);
		const asset = await seedRun(s, 'P3', 'NOTE-8');
		for (const i of [0, 1] as const) {
			expect(
				currentTypeOf(plain, i),
				'side ' + i + "'s current type: a plain record over an asset opening"
			).to.equal('plain');
			expect(
				beginReadsInSweep(plain, i),
				'side ' + i + "'s sweep reads no begin for the plain record's channel"
			).to.equal(0);
			expect(
				beginReadsInSweep(asset, i),
				'side ' + i + "'s sweep reads the asset record's begin once"
			).to.equal(1);
		}
	});
});
