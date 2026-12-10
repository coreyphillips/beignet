/**
 * #2187 Step 6b2, contract section 9 with v1.1: a raise across a restart,
 * and a child the backend refuses (sections 1, 2.5 and 2.8), on the test
 * chain (helpers/asset-payments-raise.ts).
 *
 * - S1 (5, 6): C1 stalled to h + 12 (children 0 and 1), then a crash and a
 *   stall to h + 13: the claim sent again by `recover`, child 1 sent again
 *   byte for byte, no new record; a direct selection (its prune); at
 *   h + 18 child 2 with the change restored through `spentBy`, taken.
 * - S2: R's backend refuses child 0 once: the record written at h + 6 and
 *   the refusal reported; at h + 7 the same bytes sent and taken; one
 *   record.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	children,
	pointOf,
	pooled,
	raiseWorld,
	selectDirect,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './helpers/asset-payments-raise';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('Routed asset payments: a raise across a restart and a refused child (#2187 Step 6b2, section 9 with v1.1, S1, S2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-restart-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	for (const g of [5, 6] as const)
		it(`S1 (${g}). children 0 and 1, a crash: the claim and child 1 sent again byte for byte, no new record; after a prune, child 2 at h + 18 with the change restored through spentBy`, async () => {
			await withPaymentsSwitch(async () => {
				c = await raiseWorld(s, { generation: g, coins: { R: [50_000] } });
				const R = c.R;
				const { claim, h } = await stalledClaim(c);
				await stall(c, h + 6, { skip: true });
				await stall(c, h + 12, { skip: true });
				const kids = children(c, R, claim);
				expect(kids).to.have.length(2);
				const k1 = kids[1];
				const n = c.published(R).length;
				const records = c.records(R).length;
				await c.crash(R);
				await stall(c, h + 13);
				const after = c.published(R).slice(n);
				expect(
					after.some((t) => t.getId() === claim.getId()),
					'the claim sent again'
				).to.equal(true);
				const again = after.filter((t) => t.getId() === k1.getId());
				expect(again, 'child 1 sent again').to.have.length.at.least(1);
				expect(again[0].toHex()).to.equal(k1.toHex());
				expect(pooled(c, R, k1)).to.equal(true);
				expect(c.records(R)).to.have.length(records);
				await selectDirect(c, R, 100_000n, 2_500, { confirmedOnly: true });
				await stall(c, h + 18, { skip: true });
				const k2 = children(c, R, claim)[2];
				expect(k2, 'child 2').to.not.equal(undefined);
				expect(k2.ins.map(pointOf)).to.deep.equal([`${claim.getId()}:1`]);
				// #2187 Step 6c1 (3.3): the held change keeps its pledge, so it
				// is restored as an owned pledge, not through spentBy.
				expect(
					c.restores[R].some(
						(x) => x.ok && !x.spentBy && x.inputs[0] === `${claim.getId()}:1`
					)
				).to.equal(true);
				expect(pooled(c, R, k2)).to.equal(true);
			});
		});

	it('S2. the backend refuses child 0 once: recorded and reported at h + 6; at h + 7 the same bytes taken; one record', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			const backend = (c.node(R) as Any)._chainBackend;
			const send = backend.broadcastTransaction.bind(backend);
			let refused = 0;
			backend.broadcastTransaction = async (hex: string): Promise<string> => {
				const tx = Transaction.fromHex(hex);
				if (
					!refused &&
					tx.ins.some((i) => pointOf(i) === `${claim.getId()}:1`)
				) {
					refused++;
					throw new Error('test: the backend refuses child 0');
				}
				return send(hex);
			};
			await stall(c, h + 6, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(1);
			expect(refused).to.equal(1);
			expect(pooled(c, R, kids[0])).to.equal(false);
			expect(
				c.w.nodeErrors[R].filter((m) =>
					m.includes('test: the backend refuses child 0')
				)
			).to.have.length(1);
			await stall(c, h + 7);
			expect(pooled(c, R, kids[0])).to.equal(true);
			expect(children(c, R, claim)).to.have.length(1);
			expect(
				c.spends(R, { txid: claim.getId(), index: 1 }).map((t) => t.toHex())
			).to.deep.equal([kids[0].toHex()]);
		});
	});
});
