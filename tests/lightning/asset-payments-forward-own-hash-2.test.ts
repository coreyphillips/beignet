/**
 * #2187 Before Step 6, the ends PR, contract sections 2 and 7 with v1.1: an
 * outgoing leg's end is written only for the forward's own hash, by its
 * channel's read, and a stored preimage is no end of it, in 5a's direction
 * (the lane F at B out over the private splice profile to C) and 5b1's (C
 * in over the profile toward the stand-in plain final lane G,
 * helpers/asset-payments-forward.ts).
 *
 * - H3: C holds and B learns another hash's preimage on the chain: no end,
 *   no outgoing read; C fulfils: outgoing fulfilled once, one history row
 *   with outAllocations.
 * - H4: C holds and B holds the hash's preimage: the next block settles F
 *   with no outgoing end and no history row; once C fulfils, the next
 *   block's close pass tells outgoing fulfilled once.
 * - H5: B holds the preimage, the first row put carrying the out's end
 *   throws once (P9), and C fails: the settle tells no end; the following
 *   block's close pass tells outgoing failed once, never fulfilled.
 * - H6: G holds and B learns another hash's preimage on the chain: no end,
 *   in.outEnded absent; G fails: each leg ends failed once.
 * - H7: B holds the preimage when G fails: outgoing failed once, C fulfilled
 *   once, no history row; then, with G's history read throwing at the
 *   settle (v1.1 MUST-2): no outgoing end, one P9, no history row, C
 *   fulfilled once.
 * - H8 (the diff review's SHOULD-1): a link on G at G's next id (Step 1's
 *   block drop) while B holds the hash's preimage: the drop's fail settles
 *   C instead; outgoing never-offered once and no history row.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { sha256 } from '../../src/lightning/crypto/provider';
import { RecoveryCriticality } from '../../src/lightning/recovery/types';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	cRowOf,
	onOutboxChange,
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { member } from './helpers/final-forward-world';

const P9 = 'asset_forward_row_failed';
const PAYEE_FAILURE = 0x2000 | 2;
const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
/** The ends B's host took from `from` on, as "<leg> <outcome> <channel hex8>". */
const endsText = (w: IProfileForwardWorld, from = 0): string[] =>
	w.ends
		.slice(from)
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);
/** The outgoing ends only (the lane F's incoming end is told too, in 5a's direction). */
const outsText = (w: IProfileForwardWorld): string[] =>
	w.ends
		.filter((e) => e.leg === 'outgoing')
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);
const count = (w: IProfileForwardWorld, action: string): number =>
	w.logs.filter((l) => l.action === action).length;

/** Count B's manager's reads of an offered HTLC's end. */
function offeredEndReads(w: IProfileForwardWorld): {
	n: number;
	stop(): void;
} {
	const m = w.B.manager as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const own = Object.prototype.hasOwnProperty.call(
		m,
		'assetPaymentsOfferedEnd'
	);
	const before = m.assetPaymentsOfferedEnd;
	const read = before.bind(w.B.manager);
	const counted = {
		n: 0,
		stop(): void {
			if (own) m.assetPaymentsOfferedEnd = before;
			else delete m.assetPaymentsOfferedEnd;
		}
	};
	m.assetPaymentsOfferedEnd = (...a: unknown[]): unknown => {
		counted.n++;
		return read(...a);
	};
	return counted;
}

/** B learns `preimage` on the chain, as its chain watcher reports a claim. */
function learnOnChain(w: IProfileForwardWorld, preimage: Buffer): void {
	member<(hash: Buffer, preimage: Buffer) => void>(
		w.B.node,
		'handleOnChainPreimageLearned'
	)(sha256(preimage), preimage);
}

/** B holds the hash's preimage, committed (5b2's S3). */
function holdPreimage(
	w: IProfileForwardWorld,
	hash: Buffer,
	preimage: Buffer
): void {
	const node = internals(w.B.node);
	expect(
		node.commitMutations(
			'test preimage',
			[{ type: 'payment_preimage', paymentHash: hex(hash), preimage }],
			RecoveryCriticality.SafetyCritical
		)
	).to.equal(true);
	node.preimages.set(hex(hash), preimage);
}

/** One forward from the lane by a quote to C's invoice, which C holds. */
async function heldAtC(
	w: IProfileForwardWorld
): Promise<{ hash: Buffer; preimage: Buffer }> {
	const inv = w.invoice({ hold: true });
	w.lane.add({ scid: QUOTE, hash: inv.paymentHash, secret: inv.paymentSecret });
	await w.settle();
	await w.settle();
	expect(w.links()).to.have.length(1);
	const preimage = internals(w.C.node).preimages.get(hex(inv.paymentHash));
	if (!preimage) throw new Error('test: C keeps no preimage of its invoice');
	return { hash: inv.paymentHash, preimage };
}

/** The out's stored end, of the one row. */
const outEnded = (w: IProfileForwardWorld): unknown =>
	w.rows()[0]?.row.out?.ended;

/** The row's plain final out's end (5b1), of C's add `id`. */
const outEndedIn = (w: IProfileForwardWorld, id: bigint): unknown =>
	(cRowOf(w, id) as { in?: { outEnded?: unknown } } | undefined)?.in?.outEnded;

describe("Routed asset payments: an outgoing leg's end only for the forward's own hash, by its channel's read, toward and from the private splice profile (#2187 Before Step 6, the ends PR, sections 2 and 7 with v1.1, H3 to H8)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-own-hash-2-');
	afterEach(() => s.release());

	it("H3. C holds and B learns another hash's preimage on the chain: no end, no outgoing read, out.ended absent; C fulfils: outgoing fulfilled told once, one history row with outAllocations", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const { hash } = await heldAtC(w);
			const reads = offeredEndReads(w);
			learnOnChain(w, preimageOf(63));
			await w.settle();
			reads.stop();
			expect(reads.n).to.equal(0);
			expect(outsText(w)).to.deep.equal([]);
			expect(outEnded(w)).to.equal(undefined);
			expect(w.links()).to.have.length(1);
			expect(w.lane.fulfilled).to.deep.equal([]);
			expect(w.C.node.settleHeldHtlc(hash)).to.equal(true);
			await w.settle();
			await w.settle();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(outsText(w)).to.deep.equal([
				`outgoing fulfilled ${hex8(w.p.channelId)}`
			]);
			await w.block();
			expect(outsText(w)).to.deep.equal([
				`outgoing fulfilled ${hex8(w.p.channelId)}`
			]);
			const history = w.history();
			expect(history).to.have.length(1);
			expect(history[0].outAllocations).to.deep.equal([
				{ assetId: ASSET, units: 7n }
			]);
			w.close();
		});
	});

	it("H4. C holds and B holds the hash's preimage, committed: the next block's owed pass settles F once with no outgoing end, out.ended absent, no history row and the link gone; C fulfils: the next block's close pass tells outgoing fulfilled once; still no history row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const { hash, preimage } = await heldAtC(w);
			holdPreimage(w, hash, preimage);
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(outsText(w)).to.deep.equal([]);
			expect(outEnded(w)).to.equal(undefined);
			expect(w.history()).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			expect(w.C.node.settleHeldHtlc(hash)).to.equal(true);
			await w.settle();
			await w.settle();
			expect(outsText(w)).to.deep.equal([]);
			await w.block();
			expect(outsText(w)).to.deep.equal([
				`outgoing fulfilled ${hex8(w.p.channelId)}`
			]);
			await w.block();
			expect(outsText(w).length).to.equal(1);
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.history()).to.deep.equal([]);
			w.close();
		});
	});

	it("H5. B holds the preimage, the first row put carrying out.ended throws once, and C fails: deferred; the next block settles F, tells no end and logs P9; the following block's close pass tells outgoing failed once, never fulfilled", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const { hash, preimage } = await heldAtC(w);
			holdPreimage(w, hash, preimage);
			const store = w.B.store as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const save = store.saveMetadata.bind(w.B.store);
			let thrown = 0;
			store.saveMetadata = (
				key: unknown,
				value: unknown,
				...a: unknown[]
			): unknown => {
				if (
					thrown === 0 &&
					String(key).startsWith('asset_forward:row:') &&
					(JSON.parse(String(value)) as { out?: { ended?: string } }).out
						?.ended !== undefined
				) {
					thrown++;
					throw new Error('store busy');
				}
				return save(key, value, ...a);
			};
			const deferred = count(w, 'forward_fail_deferred');
			expect(w.C.node.cancelHeldHtlc(hash)).to.not.equal(false);
			await w.settle();
			await w.settle();
			expect(count(w, 'forward_fail_deferred') - deferred).to.equal(1);
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.lane.fulfilled).to.deep.equal([]);
			const p9 = count(w, P9);
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(thrown).to.equal(1);
			expect(count(w, P9)).to.be.greaterThan(p9);
			expect(outsText(w)).to.deep.equal([]);
			expect(outEnded(w)).to.equal(undefined);
			await w.block();
			expect(outsText(w)).to.deep.equal([
				`outgoing failed ${hex8(w.p.channelId)}`
			]);
			await w.block();
			expect(outsText(w).length).to.equal(1);
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.history()).to.deep.equal([]);
			delete store.saveMetadata;
			w.close();
		});
	});

	it("H6. G holds and B learns another hash's preimage on the chain: no end, in.outEnded absent; G fails: outgoing failed (G) once and incoming failed once; C reads origin 1", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const out = w.outLane.next;
			const add = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(91) });
			await w.settle();
			expect(w.outLane.offered.has(out)).to.equal(true);
			learnOnChain(w, preimageOf(92));
			await w.settle();
			expect(endsText(w)).to.deep.equal([]);
			expect(cRowOf(w, add.id)).to.not.equal(undefined);
			expect(outEndedIn(w, add.id)).to.equal(undefined);
			expect(w.cFulfilled).to.deep.equal([]);
			expect(w.cFailed).to.deep.equal([]);
			w.outLane.fail(out);
			await w.settle();
			await w.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`,
				`outgoing failed ${hex8(w.outLane.id)}`
			]);
			expect(w.cFailed).to.deep.equal([
				`${add.id} origin 1 code ${PAYEE_FAILURE}`
			]);
			expect(w.cFulfilled).to.deep.equal([]);
			expect(w.history()).to.deep.equal([]);
			w.close();
		});
	});

	it("H7. B holds the hash's preimage when G fails: deferred; the next block tells outgoing failed (G) once and fulfils C once, no history row; incoming fulfilled once, at C's fulfil round (7c). Again with G's history read throwing at the settle: no outgoing end, in.outEnded absent, one P9, no history row, C fulfilled once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const G = hex8(w.outLane.id);
			const ch = hex8(w.p.channelId);
			const preimage = preimageOf(93);
			const out = w.outLane.next;
			const add = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			expect(w.outLane.offered.has(out)).to.equal(true);
			holdPreimage(w, add.hash, preimage);
			const deferred = count(w, 'forward_fail_deferred');
			w.outLane.fail(out);
			await w.settle();
			expect(count(w, 'forward_fail_deferred') - deferred).to.equal(1);
			expect(endsText(w)).to.deep.equal([]);
			expect(w.cFailed).to.deep.equal([]);
			await w.block();
			// The incoming end at C's fulfil round, in that block's settle
			// (#2187 Step 7, 7c, section 3).
			expect(endsText(w)).to.deep.equal([
				`outgoing failed ${G}`,
				`incoming fulfilled ${ch}`
			]);
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.history()).to.deep.equal([]);
			await w.block();
			expect(endsText(w)).to.deep.equal([
				`outgoing failed ${G}`,
				`incoming fulfilled ${ch}`
			]);
			expect(w.cFulfilled.length).to.equal(1);
			expect(w.cFailed).to.deep.equal([]);

			// v1.1 MUST-2: the same flow, G's history read throwing at the settle.
			const e0 = w.ends.length;
			const again = preimageOf(94);
			const out2 = w.outLane.next;
			const add2 = w.cAdd({ scid: w.outLane.alias, preimage: again });
			await w.settle();
			expect(w.outLane.offered.has(out2)).to.equal(true);
			holdPreimage(w, add2.hash, again);
			// #2187 Step 7, 7c (v1.1 NIT-3): the row as B's outbox takes C's
			// fulfil, after the settle's read and before the round's pass.
			let atFulfil: Record<string, unknown> | undefined;
			const lift = onOutboxChange(w, (c): void => {
				if (c === `fulfill ${add2.id}`) atFulfil = cRowOf(w, add2.id);
			});
			w.outLane.fail(out2);
			await w.settle();
			expect(count(w, 'forward_fail_deferred') - deferred).to.equal(2);
			w.outLane.ledgerThrows = true;
			const p9 = count(w, P9);
			await w.block();
			lift();
			// No outgoing end; incoming fulfilled at C's fulfil round (7c).
			expect(endsText(w, e0)).to.deep.equal([`incoming fulfilled ${ch}`]);
			expect(atFulfil).to.not.equal(undefined);
			expect(
				(atFulfil as { in?: { outEnded?: unknown } }).in?.outEnded
			).to.equal(undefined);
			expect(count(w, P9) - p9).to.equal(1);
			expect(w.cFulfilled).to.deep.equal([
				`${add.id} ${hex8(preimage)}`,
				`${add2.id} ${hex8(again)}`
			]);
			await w.block();
			expect(endsText(w, e0)).to.deep.equal([`incoming fulfilled ${ch}`]);
			expect(w.cFailed).to.deep.equal([]);
			expect(w.history()).to.deep.equal([]);
			w.outLane.ledgerThrows = false;
			w.close();
		});
	});

	it("H8. a link on G at G's next id (Step 1's block drop) while B holds the hash's preimage, committed: C fulfilled once, never failed; outgoing never-offered (G) once; no history row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(95);
			const out = w.outLane.next;
			const add = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			expect(w.links().length).to.equal(1);
			holdPreimage(w, add.hash, preimage);
			w.outLane.forget(out);
			await w.block();
			await w.settle();
			await w.block();
			expect(w.links()).to.deep.equal([]);
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.cFailed).to.deep.equal([]);
			expect(
				endsText(w).filter((e): boolean => e.startsWith('outgoing'))
			).to.deep.equal([`outgoing never-offered ${hex8(w.outLane.id)}`]);
			expect(w.history()).to.deep.equal([]);
			w.close();
		});
	});
});
