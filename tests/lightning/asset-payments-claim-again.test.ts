/**
 * A claim of an asset payment that takes a coin of the wallet, when its output
 * is looked at again before the claim is in the mempool: while the wallet host
 * still builds it, and later within the block in which it was built.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { chainOf } from './helpers/asset-payments-chain';
import { heldWorld, type IHeldWorld } from './helpers/asset-payments-held';
import { pooled, stall, stalledClaim } from './helpers/asset-payments-raise';
import { generationOf, retiring } from './helpers/asset-payments-retire';
import { withPaymentsSwitch } from './helpers/asset-payments-round';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('A claim whose output is looked at again before it is in the mempool', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('claim-again-');
	let c: IHeldWorld;
	afterEach(() => {
		c.close();
		s.release();
	});
	const world = async (): Promise<void> => {
		c = await heldWorld(s, {
			generation: 5,
			coins: { R: [50_000, 40_000, 30_000] }
		});
	};
	const look = async (): Promise<void> => {
		await (c.node(c.R) as Any).getChainWatcher().recheckAllWatches();
		await new Promise((resolve) => setTimeout(resolve, 200));
	};
	/** What the claim's side says of a claim that waits. */
	const waits = (): string[] =>
		c.w.nodeErrors[c.R].filter((line) => line.includes('claim waits'));

	it('still has its coin, and goes out again as it is', () =>
		withPaymentsSwitch(async () => {
			await world();
			const host = retiring(c, c.R);
			const { claim, at, h } = await stalledClaim(c);
			expect(claim.ins, 'with a coin of the wallet').to.have.length(2);
			/** The server has the claim no longer. */
			const drop = (): void => {
				c.drop(c.R, claim.getId());
				const { byScript } = chainOf(c.node(c.R)) as Any;
				for (const known of byScript.values()) known.delete(claim.getId());
				expect(pooled(c, c.R, claim)).to.equal(false);
			};
			drop();
			await look();
			expect(pooled(c, c.R, claim)).to.equal(true);
			expect(waits()).to.deep.equal([]);
			// Nor does the next block bring another claim in its place.
			drop();
			await stall(c, h + 1);
			expect(pooled(c, c.R, claim)).to.equal(true);
			expect(waits()).to.deep.equal([]);
			expect(generationOf(c, c.R, at)).to.equal(0);
			expect(host.calls).to.deep.equal([]);
		}));

	it('goes out once the wallet host has built it, and not at the next look', () =>
		withPaymentsSwitch(async () => {
			await world();
			const host = c.w.p.dualFunding[c.R] as Any;
			const build = host.recoverHtlc;
			let built: Transaction | undefined;
			let ready!: () => void;
			const gate = new Promise<void>((resolve) => (ready = resolve));
			let asked = 0;
			host.recoverHtlc = async (context: Any): Promise<Transaction> => {
				asked++;
				await gate;
				return (built = await build(context));
			};
			// It ends without the claim, which is still being built.
			expect(
				await stalledClaim(c).then(
					() => 'sent',
					(error) => error.message
				)
			).to.equal('raise: no claim at h');
			await look();
			expect(asked).to.equal(1);
			ready();
			while (!built) await new Promise((resolve) => setTimeout(resolve, 5));
			await c.w.settle();
			const claim = built as Transaction;
			expect(claim.ins, 'with a coin of the wallet').to.have.length(2);
			expect(pooled(c, c.R, claim)).to.equal(true);
			expect(waits()).to.deep.equal([]);
		}));
});
