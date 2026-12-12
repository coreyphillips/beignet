/**
 * #2187 Step 5b2, contract section 11 with v1.1: the ends of a forward from
 * C over ch1 through B toward ch2, a second channel of the private splice
 * profile to D (helpers/asset-payments-forward-across.ts), with both legs
 * in one row, and C's settle or fail refused once.
 *
 * - E2 (5b1's diff review NOTE-1): the first row write carrying the out's
 *   fulfilled end throws once (P9) in the settle: C is fulfilled once, C's
 *   round completes before the next block, whose close pass ends both legs
 *   in one pass; the host hears each end once.
 * - S1: B's fulfil of C refused once: asset_fulfill_not_admitted, the
 *   preimage on disk, the link kept; the next block's owed pass admits it;
 *   C fulfilled once, one history row, the outgoing end told once.
 * - S2: D fails while B's fail of C is refused once: the decision on the
 *   row, the link kept; the next block's owed pass fails C once with D's
 *   failure from origin 1 (#2187 Step 7, 7e: the reason is kept on the
 *   link; before, B's own, origin 0, 4103); each end once.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	PAYEE_FAILURE,
	cRowOf,
	refuseProfileB
} from './helpers/asset-payments-forward';
import {
	acrossWorld,
	endsText,
	hex8,
	logsOf
} from './helpers/asset-payments-forward-across';

const P9 = 'asset_forward_row_failed';

describe('Routed asset payments: forwards between two channels of the private splice profile, both legs in one row and refused resolutions (#2187 Step 5b2, section 11 with v1.1, E2, S1, S2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-ends-');
	afterEach(() => s.release());

	it("E2 (5b1's NOTE-1). the first row write with the out's fulfilled end throws once (P9): C fulfilled once, and its round's close pass (7c) ends both legs in one pass; the host hears each end once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const preimage = preimageOf(71);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			expect(receivedOf(w.second.D, ch2, k)).to.not.equal(undefined);
			// The first row write that carries the out's fulfilled end throws.
			const store = w.B.store as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const save = store.saveMetadata.bind(w.B.store);
			let thrown = 0;
			let endsAtThrow = -1;
			store.saveMetadata = (
				key: unknown,
				value: unknown,
				...a: unknown[]
			): unknown => {
				if (
					thrown === 0 &&
					String(key).startsWith('asset_forward:row:') &&
					(JSON.parse(String(value)) as { out?: { ended?: string } }).out
						?.ended === 'fulfilled'
				) {
					thrown++;
					endsAtThrow = w.ends.length;
					throw new Error('store busy');
				}
				return save(key, value, ...a);
			};
			const p9 = logsOf(w, P9).length;
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(thrown).to.equal(1);
			expect(logsOf(w, P9).length).to.be.greaterThan(p9);
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			// Nothing was told at the throw; C's round is done (B no longer
			// lists C's HTLC), and its close pass ended both legs in one pass
			// at the round's end, with no block (#2187 Step 7, 7c, section 3).
			expect(endsAtThrow).to.equal(0);
			expect(receivedOf(w.B.manager, ch1, add.id)).to.equal(undefined);
			expect(cRowOf(w, add.id)).to.equal(undefined);
			expect(endsText(w).sort()).to.deep.equal([
				`incoming fulfilled ${hex8(ch1)}`,
				`outgoing fulfilled ${hex8(ch2)}`
			]);
			// The close pass's put kept the out's end: nothing is told again.
			await w.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming fulfilled ${hex8(ch1)}`,
				`outgoing fulfilled ${hex8(ch2)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			delete store.saveMetadata;
			w.close();
		});
	});

	it("S1. B's fulfil of C refused once: asset_fulfill_not_admitted, the preimage on disk, the link kept; the next block's owed pass admits it; C fulfilled once, one history row, the outgoing end told once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const preimage = preimageOf(72);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			const refused = refuseProfileB(w, 'fulfillHtlc');
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(refused.refused).to.equal(1);
			const logged = logsOf(w, 'asset_fulfill_not_admitted');
			expect(logged.map((d) => d.htlcId)).to.deep.equal([String(add.id)]);
			expect(logged[0].paymentHash).to.equal(add.hash.toString('hex'));
			expect(logged[0].channelId).to.equal(w.p.id);
			expect(
				w.B.store.loadPreimage(add.hash.toString('hex'))?.equals(preimage)
			).to.equal(true);
			expect(w.links()).to.deep.equal([
				`offered-${k} <- ${hex8(ch1)}:${add.id}`
			]);
			expect(w.cFulfilled).to.deep.equal([]);
			await w.block();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.links()).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			await w.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming fulfilled ${hex8(ch1)}`,
				`outgoing fulfilled ${hex8(ch2)}`
			]);
			expect(w.cFailed).to.deep.equal([]);
			w.close();
		});
	});

	it("S2. D fails while B's fail of C is refused once: the decision on the row, the link kept; the next block's owed pass fails C once with D's failure from origin 1 (7e); each end once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage: preimageOf(73) });
			await w.settle();
			const refused = refuseProfileB(w, 'failHtlc');
			expect(w.second.fail(k).ok).to.equal(true);
			await w.settle();
			expect(refused.refused).to.equal(1);
			expect(
				(cRowOf(w, add.id) as Record<string, Record<string, unknown>>).in
					.decision
			).to.equal('fail');
			expect(w.links()).to.deep.equal([
				`offered-${k} <- ${hex8(ch1)}:${add.id}`
			]);
			expect(w.cFailed).to.deep.equal([]);
			await w.block();
			expect(w.cFailed).to.deep.equal([
				`${add.id} origin 1 code ${PAYEE_FAILURE}`
			]);
			expect(w.links()).to.deep.equal([]);
			await w.block();
			expect(w.cFailed.length).to.equal(1);
			expect(endsText(w).sort()).to.deep.equal([
				`incoming failed ${hex8(ch1)}`,
				`outgoing failed ${hex8(ch2)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});
});
