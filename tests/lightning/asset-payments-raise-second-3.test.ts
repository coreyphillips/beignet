/**
 * #2187 Step 6c2, contract section 10 with v1.1: the second-level raises'
 * limits (sections 4.1, 4.2 and 4.6 with v1.1 NIT-5), in 6c1's S5 world
 * (R's own commitment mined at h, R's sponsored second-level success in
 * R's mempool). Carriers 1,000 sat; the watcher's rate 10 sat/vB, so the
 * sponsored spend pays 2,840 sat (probe 6c2-2 (a)).
 * - L7: R's only coin worth the spend's fee plus 200 sat, R's wallet
 *   asked 200 sat less than its own rule needs (the test wallet always
 *   leaves a change of at least the dust limit, so a fold needs a wallet
 *   that selects closer): the change is folded into the fee; `needed` 1
 *   in the mempool (NIT-5's limit); no child, no child record and no raise
 *   line by h + 8.
 * - L8: the spend retained with no coin record (the profile predicate
 *   answering no at the selection): at its due pass one raiseWaits line
 *   with `unpriced`, no child.
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	T6,
	T9,
	childKey,
	children,
	raiseLines,
	stall
} from './helpers/asset-payments-raise';
import {
	heldWorld,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';
import { ownSpend } from './helpers/asset-payments-refusals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('Routed asset payments: the limits of the second-level raises (#2187 Step 6c2, section 10 with v1.1, L7, L8)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-second-3-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("L7. R's only coin worth the fee plus 200 sat: no change; needed 1 in the mempool; no child, no child record, no raise line by h + 8", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [2_840 + 200] },
				wrap: (p: Any, i): void => {
					if (i !== 1) return;
					const select = p.selectFeeBumpInputs.bind(p);
					p.selectFeeBumpInputs = (target: bigint, ...a: unknown[]): unknown =>
						select(target - 200n, ...a);
				}
			});
			expect(c.R).to.equal(1);
			const R = c.R;
			const { h, spend } = await ownSpend(c);
			expect(spend.ins).to.have.length(2);
			expect(spend.outs).to.have.length(1);
			await stall(c, h + 1);
			expect(status(c, R).needed).to.equal(1);
			const errors = c.w.nodeErrors[R].length;
			await stall(c, h + 8);
			expect(
				c.w.nodeErrors[R].slice(errors),
				'no error by h + 8'
			).to.deep.equal([]);
			expect(children(c, R, spend)).to.deep.equal([]);
			expect(
				c.records(R).filter((r) => r.template === childKey(spend.getId(), 0))
			).to.deep.equal([]);
			expect(raiseLines(c, R)).to.deep.equal([]);
			expect(
				c.w.nodeErrors[R].filter((m) => m.includes('raise'))
			).to.deep.equal([]);
		});
	});

	it('L8. the spend retained with no coin record: at its due pass one raiseWaits line with unpriced, no child', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000, 40_000] } });
			const R = c.R;
			const node = c.node(R) as Any;
			const own = node.profileChannel.bind(node);
			let answered = 0;
			node.profileChannel = (id: Buffer): boolean => {
				if (String(new Error().stack).includes('claimFinalOutput')) {
					answered++;
					return false;
				}
				return own(id);
			};
			const { h, spend } = await ownSpend(c);
			expect(answered, 'the predicate read at the selection').to.be.at.least(1);
			expect(
				c
					.records(R)
					.filter((r) => r.template === Transaction.fromHex(r.raw).getId())
			).to.deep.equal([]);
			await stall(c, h + 5);
			expect(raiseLines(c, R)).to.deep.equal([]);
			await stall(c, h + 6);
			expect(raiseLines(c, R, T9)).to.have.length(1);
			expect(raiseLines(c, R)[0].startsWith(T6 + T9)).to.equal(true);
			expect(children(c, R, spend)).to.deep.equal([]);
		});
	});
});
