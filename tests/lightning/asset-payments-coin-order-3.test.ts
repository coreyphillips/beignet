/**
 * #2187 Step 6c3, contract section 8 with v1.1 SHOULD-6: the count after a
 * retirement (sections 1.5, 2.3), on the test chain
 * (helpers/asset-payments-retire.ts). The watcher's rate is its default
 * 10 sat/vB, so the coin size is 4,030 sat.
 *
 * - O9: R's coins 4,100, 6,000, 20,000 and 30,000, the host with
 *   `retireHtlcPayout`: the claim takes the kept 4,100 coin and child 0
 *   the kept 6,000 coin; one pass later the count is 0 and nothing kept.
 *   The claim's coin then gone (spent by another transaction, mined):
 *   at the second pass that reads it gone the claim retires to generation
 *   1, whose selection passes 'first' and, nothing kept, takes the largest
 *   free coin (30,000); its payout is sent; the next pass and prune count
 *   1 and keep a free coin again, for generation 1's first raise. Then
 *   (diff review MUST-1) a read of generation 0's retirement record that
 *   throws counts generation 1's claim as not kept (2), never generation
 *   0's raised claim (0), and the prune keeps two free coins, not none.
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
	stall,
	stalledClaim
} from './helpers/asset-payments-raise';
import {
	heldWorld,
	kept,
	prune,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	generationOf,
	goneCoin,
	recordOf,
	retiredKey,
	retiring,
	selectionKeyAt
} from './helpers/asset-payments-retire';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Each side's fee bump selections' options, in call order. */
type Opts = [Record<string, unknown>[], Record<string, unknown>[]];

/** A world wrap recording each `selectFeeBumpInputs` call's options. */
function recording(opts: Opts): (p: Any, i: 0 | 1) => void {
	return (p: Any, i: 0 | 1): void => {
		const select = p.selectFeeBumpInputs.bind(p);
		p.selectFeeBumpInputs = (
			target: bigint,
			rate: number,
			o?: Record<string, unknown>
		): Promise<unknown> => {
			opts[i].push({ ...(o ?? {}) });
			return select(target, rate, o);
		};
	};
}

/** Side i's listed coin of `value` sat, as an outpoint. */
function coinOf(c: IHeldWorld, i: 0 | 1, value: number): string {
	const u = c.wallet[i].coins().find((x) => x.value === value);
	if (!u) throw new Error('no coin of ' + value);
	return u.tx_hash + ':' + u.tx_pos;
}

describe('Routed asset payments: the count after a retirement (#2187 Step 6c3, section 8 with v1.1 SHOULD-6, O9)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-coin-order-3-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("O9. a claim with its first raise recorded (count 0) whose coin is then gone, free coins present: generation 1's 'first' selection takes the largest free coin, and the next prune keeps a free coin again (count 1)", async () => {
		const opts: Opts = [[], []];
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 6_000, 20_000, 30_000] },
				wrap: recording(opts)
			});
			const R = c.R;
			const retire = retiring(c, R);
			const small = coinOf(c, R, 4_100);
			const six = coinOf(c, R, 6_000);
			const big = coinOf(c, R, 30_000);
			const { claim, h, at } = await stalledClaim(c);
			expect(pointOf(claim.ins[1])).to.equal(small);
			await stall(c, h + 6, { skip: true });
			const [k0] = children(c, R, claim);
			expect(k0.ins.map(pointOf)).to.deep.equal([`${claim.getId()}:1`, six]);
			await stall(c, h + 7);
			expect(status(c, R).needed, 'the first raise recorded').to.equal(0);
			await prune(c, R);
			expect([...kept(c, R)]).to.deep.equal([]);
			c.drop(R, k0.getId());
			await goneCoin(c, claim);
			const picks = opts[R].length;
			const t = c.book.tip;
			for (let x = t + 1; x <= t + 3 && generationOf(c, R, at) === 0; x++)
				await stall(c, x);
			expect(generationOf(c, R, at), 'retired to generation 1').to.equal(1);
			expect(retire.calls).to.deep.equal([
				`${c.w.p.id} ${at.txid}:${at.index}`
			]);
			const raw = recordOf(c, R, selectionKeyAt(at, 1));
			expect(raw, "generation 1's selection").to.not.equal(undefined);
			const selection = Transaction.fromHex(raw!);
			expect(selection.ins.slice(1).map(pointOf)).to.deep.equal([big]);
			expect(opts[R].slice(picks).map((o) => o.sponsorCoins)).to.deep.equal([
				'first'
			]);
			const payout = c.spends(R, at).slice(-1)[0];
			expect(payout.getId()).to.not.equal(claim.getId());
			expect(payout.ins.slice(1).map(pointOf)).to.deep.equal([big]);
			await stall(c, c.book.tip + 1);
			await prune(c, R);
			expect(status(c, R).needed, "generation 1's first raise").to.equal(1);
			expect([...kept(c, R)], 'a free coin kept again').to.have.length(1);
			// Diff review MUST-1: the generation's read throws, too many.
			const store = c.store(R) as Any;
			const read = store.finalSponsoredClaim.bind(store);
			const bad = retiredKey(at, 0);
			store.finalSponsoredClaim = (
				id: string,
				key: string,
				signed?: string
			): Any => {
				if (key === bad && signed === undefined) throw new Error('test: busy');
				return read(id, key, signed);
			};
			await stall(c, c.book.tip + 1);
			expect(status(c, R).needed, 'a generation read that throws').to.equal(2);
			await prune(c, R);
			expect([...kept(c, R)], 'two free coins kept').to.have.length(2);
			store.finalSponsoredClaim = read;
		});
	});
});
