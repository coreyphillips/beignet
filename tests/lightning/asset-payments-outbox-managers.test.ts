/**
 * #2187 Step 3b1, contract section 15 with v1.1: the manager's branches of
 * the outbox, between two channel managers (helpers/conversion-managers.ts)
 * with both live inits carrying the pair and both hosts declaring the
 * payments version, and in the asset era a conversion made (6c:
 * `lockRun(s, 'plain', { payments: true })` and `adoptBoth(r)`).
 *
 * - O5 (5, 6, 6c): addHtlc, fulfillHtlc, failHtlc and failMalformedHtlc on
 *   a channel of the profile write to the outbox and answer; an offered
 *   fail is refused T5, and addHtlc's other options T1.
 * - O5 guard (green at base): with the switch off each answers "Channel
 *   not found" and writes nothing, and a reestablish and a block read the
 *   journal no more than at the base (v1.1 SHOULD-6). Its control is O5.
 * - C2 (6c): a layout refused by the peer's ledger and by its
 *   checkAssetUpdate in the era closes the adds, and the fulfil commits.
 */
import { expect } from 'chai';
import { HtlcDirection } from '../../src/lightning/channel/types';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	conversionPair,
	type IConversionPair
} from './helpers/conversion-managers';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';
import {
	paymentsHost,
	paymentsSwitch,
	preimageOf,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import {
	closesOf,
	neverOffered,
	nextIdOf,
	pendingOf,
	profileAdd
} from './helpers/asset-payments-outbox';

const T1 = 'Asset HTLC parameters cannot be admitted';
const T5 = 'Asset HTLC is not incoming';
const SHA = Buffer.alloc(32, 0x44);
const REASON = Buffer.alloc(292, 9);

/** Both hosts declare the payments version (the stub host gains it only here). */
function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}
const records = (p: IConversionPair, i: 0 | 1, kind: string): number =>
	p.stores[i]
		.readAssetSpliceJournal<{ kind: string }>(p.id)
		.records.filter((r) => r.kind === kind).length;
const headOf = (p: IConversionPair, i: 0 | 1): string => {
	const h = p.stores[i].assetSpliceUpdateHead(p.id);
	return `next=${h.nextNumber} inProgress=${!!h.inProgress}`;
};
const ok = { ok: true, actions: [] };
const refusal = (error: string): object => ({
	ok: false,
	actions: [],
	error,
	admissionRejected: true
});

/** Side `from` adds `count` HTLCs to the other side through its outbox, committed. */
async function addsFrom(
	p: IConversionPair,
	from: 0 | 1,
	count: number,
	cltvExpiry: number
): Promise<bigint[]> {
	const ids: bigint[] = [];
	for (let k = 0; k < count; k++) {
		const id = nextIdOf(p.stores[from], p.id);
		expect(
			profileAdd(p.managers[from], p.channelId, id, 100 + Number(id), {
				cltvExpiry
			})
		).to.deep.equal(ok);
		await settleLong(p);
		ids.push(id);
	}
	expect(pendingOf(p.stores[from], p.id)).to.deep.equal([]);
	return ids;
}

/** An asset era a conversion made, with the pair on both inits (6c). */
async function era(s: ReturnType<typeof scratch>): Promise<IConversionPair> {
	const r = await lockRun(s, 'plain', { payments: true });
	await adoptBoth(r);
	return r.p;
}

/** The four branches, with the switch on, on a pair whose hosts declare the version. */
async function branches(p: IConversionPair): Promise<void> {
	declare(p);
	const O = p.opener,
		A = (1 - O) as 0 | 1;
	const m: ChannelManager = p.managers[O];
	const tip = (m as unknown as { _currentBlockHeight: number })
		._currentBlockHeight;
	const theirs = await addsFrom(p, A, 3, tip + 400);
	const errors = p.errors[O].length;
	const outbox = (): number => records(p, O, 'asset-update-outbox');
	const before = outbox();
	const mine = nextIdOf(p.stores[O], p.id);
	expect(
		profileAdd(m, p.channelId, mine, 1, { cltvExpiry: tip + 400 })
	).to.deep.equal(ok);
	expect(
		m.fulfillHtlc(p.channelId, theirs[0], preimageOf(100 + Number(theirs[0])))
	).to.deep.equal(ok);
	expect(m.failHtlc(p.channelId, theirs[1], REASON)).to.deep.equal(ok);
	expect(
		m.failMalformedHtlc(p.channelId, theirs[2], SHA, 0x8000 | 4)
	).to.deep.equal(ok);
	expect(outbox()).to.equal(before + 4);
	// An offered fail, and the options a profile add does not take.
	expect(
		m.failHtlc(p.channelId, mine, REASON, HtlcDirection.OFFERED)
	).to.deep.equal(refusal(T5));
	for (const extra of [
		{ blindingPoint: Buffer.alloc(33, 2) },
		{ skimmedFeeMsat: 0n },
		{ extra: { customRecords: new Map() } },
		{ extra: { forwardOf: { channelId: p.channelId, htlcId: 0n } } },
		{ extra: { forwardTerms: {} } }
	])
		expect(
			profileAdd(m, p.channelId, mine + 1n, 2, {
				cltvExpiry: tip + 400,
				...extra
			})
		).to.deep.equal(refusal(T1));
	expect(outbox()).to.equal(before + 4);
	expect(p.errors[O].length, 'no error event').to.equal(errors);
	await settleLong(p);
	expect(pendingOf(p.stores[O], p.id)).to.deep.equal([]);
	const committed = p.stores[O].assetSpliceUpdateHead(p.id).committed!.htlcs;
	expect(committed.map((h) => h.offeredBy + '/' + h.id)).to.deep.equal([
		'local/' + mine
	]);
	expect(headOf(p, O)).to.equal(headOf(p, A));
}

describe("Routed asset payments: the manager's branches (#2187 Step 3b1, section 15, O5 and C2 in the era)", function () {
	this.timeout(150000);
	const s = scratch('asset-payments-outbox-managers-');
	after(() => s.release());

	for (const g of [5, 6] as const)
		it(`O5 (generation ${g}). with the switch on, the four branches write to the outbox and answer with no error event; an offered fail answers T5 and the other add options T1`, async () => {
			await withPaymentsSwitch(async () => {
				await branches(
					await conversionPair(s, 'asset', {
						generations: [g, g],
						payments: true
					})
				);
			});
		});

	it('O5 (6c). the same four branches in an asset era a conversion made', async () => {
		await withPaymentsSwitch(async () => {
			await branches(await era(s));
		});
	});

	it('O5 guard (green at base; control: O5 above). with the switch off each branch answers "Channel not found" and writes nothing, and a reestablish and a block read the journal no more than at the base (v1.1 SHOULD-6)', async () => {
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			declare(p);
			expect(paymentsSwitch().enabled).to.equal(false);
			const O = p.opener;
			const m = p.managers[O];
			const missing = {
				ok: false,
				actions: [],
				error: `Channel not found: ${p.id}`
			};
			const length = (): number =>
				p.stores[O].readAssetSpliceJournal(p.id).records.length;
			const before = length();
			const r = profileAdd(m, p.channelId, 0n, 1, {
				cltvExpiry: PAIR_HEIGHT + 400
			});
			expect({ ok: r.ok, actions: r.actions, error: r.error }).to.deep.equal(
				missing
			);
			expect(m.fulfillHtlc(p.channelId, 0n, preimageOf(1))).to.deep.equal(
				missing
			);
			expect(m.failHtlc(p.channelId, 0n, REASON)).to.deep.equal(missing);
			expect(
				m.failMalformedHtlc(p.channelId, 0n, SHA, 0x8000 | 4)
			).to.deep.equal(missing);
			expect(length()).to.equal(before);
			// The journal reads of a reestablish and a block, on both sides.
			let reads = 0;
			const restore: (() => void)[] = [];
			for (const store of p.stores) {
				const read = store.readAssetSpliceJournal.bind(store);
				store.readAssetSpliceJournal = ((id: string) => {
					reads++;
					return read(id);
				}) as typeof store.readAssetSpliceJournal;
				restore.push(() => {
					delete (store as unknown as Record<string, unknown>)
						.readAssetSpliceJournal;
				});
			}
			try {
				p.disconnect();
				await p.reconnect();
				await settleLong(p);
				const resumeReads = reads;
				for (const x of p.managers) x.handleNewBlock(PAIR_HEIGHT + 1);
				await settleLong(p);
				expect({
					resume: resumeReads,
					block: reads - resumeReads
				}).to.deep.equal(BASE_READS);
			} finally {
				for (const f of restore) f();
			}
		});
	});

	it("C2 (6c). in the era, a layout refused by the peer's ledger with its tip ahead and by its checkAssetUpdate closes the round's adds, the height is free, and the fulfil commits at it", async () => {
		await withPaymentsSwitch(async () => {
			const p = await era(s);
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			let refuse: string | undefined;
			Object.assign(p.dualFunding[A], {
				checkAssetUpdate: paymentsHost(A, { refuse: () => refuse })
					.checkAssetUpdate
			});
			const m = p.managers[O];
			const tip = (m as unknown as { _currentBlockHeight: number })
				._currentBlockHeight;
			const theirs = await addsFrom(p, A, 2, tip + 400);
			const events: string[] = [];
			neverOffered(m, events);
			const h = p.stores[O].assetSpliceUpdateHead(p.id).nextNumber;
			// The peer's ledger, its tip ahead.
			p.managers[A].handleNewBlock(tip + 190);
			expect(
				profileAdd(m, p.channelId, nextIdOf(p.stores[O], p.id), 1, {
					cltvExpiry: tip + 200
				})
			).to.deep.equal(ok);
			expect(
				m.fulfillHtlc(
					p.channelId,
					theirs[0],
					preimageOf(100 + Number(theirs[0]))
				)
			).to.deep.equal(ok);
			await settleLong(p);
			expect(p.errors[O]).to.include(
				'Error: Asset update refused by the peer: Invalid or near-expiry asset HTLC'
			);
			expect(closesOf(p.stores[O], p.id).map((c) => c.cause)).to.deep.equal([
				'refused'
			]);
			m.handleNewBlock(tip + 1);
			await settleLong(p);
			expect(headOf(p, O)).to.equal(`next=${h + 1n} inProgress=false`);
			// The peer's checkAssetUpdate.
			refuse = 'The host holds no such units';
			expect(
				profileAdd(m, p.channelId, nextIdOf(p.stores[O], p.id), 2, {
					cltvExpiry: tip + 400
				})
			).to.deep.equal(ok);
			expect(
				m.fulfillHtlc(
					p.channelId,
					theirs[1],
					preimageOf(100 + Number(theirs[1]))
				)
			).to.deep.equal(ok);
			await settleLong(p);
			refuse = undefined;
			expect(p.errors[O]).to.include(
				'Error: Asset update refused by the peer: The host holds no such units'
			);
			expect(closesOf(p.stores[O], p.id).map((c) => c.cause)).to.deep.equal([
				'refused',
				'refused'
			]);
			m.handleNewBlock(tip + 2);
			await settleLong(p);
			expect(events).to.have.length(2);
			for (const i of [O, A])
				expect(headOf(p, i)).to.equal(`next=${h + 2n} inProgress=false`);
			expect(pendingOf(p.stores[O], p.id)).to.deep.equal([]);
			expect(
				p.stores[O].assetSpliceUpdateHead(p.id).committed!.htlcs
			).to.deep.equal([]);
		});
	});
});

/**
 * The base's journal reads of a reestablish and a block at 99902cac (measured
 * there), and one more on each side for what its peer's reestablish says of
 * how far the channel is (#2434).
 */
const BASE_READS = { resume: 46, block: 0 };
