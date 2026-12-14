/**
 * #2187 Step 6c3, contract section 8 with v1.1: the coin a claim of the
 * profile takes (sections 1.2, 1.3) and the count after its first raise
 * (section 1.5), on the test chain (helpers/asset-payments-held.ts).
 * Carriers are 1,000 sat; the watcher's rate is its default 10 sat/vB, so
 * the coin size is 4,030 sat.
 *
 * - G1 (guard, green at base; control O1; v1.1 NIT-9): the switch off,
 *   R at 1 sat/vB (the carrier pays its claim), R's coins 100,000, 50,000
 *   and 5,000: R's claim and a fee bump as at the base (the largest free
 *   coin first); no selection passes `sponsorCoins`, the host's
 *   `retireHtlcPayout` is never called, no retirement record, no restore.
 * - O1: R's coins 100,000, 50,000 and 5,000, one decided HTLC, S's
 *   commitment mined: R's claim takes the 5,000 coin (change 2,410), its
 *   selection passing 'first'; after the next pass and prune the 50,000
 *   coin is kept and the 100,000 coin free.
 * - O2 (generations 5 and 6): the same with R's own commitment: the
 *   sponsored second-level spend takes the 5,000 coin (change 2,160), its
 *   selection passing 'first'.
 * - O3: O1 to h + 6: child 0 is the change and the 50,000 coin (48,445
 *   out); one pass later `needed` 0 and nothing kept.
 * - G1 also counts the reads of the retirement record: none with the switch
 *   off (v1.1 NIT-3, the pin of the worker's mutant G-NIT3).
 * - O3b (pin of the worker's mutant N-READ): O3 with the read of child
 *   0's record throwing at h + 7: needed reads 1, too many, never too few.
 * - O4: R's coins 6,000, 6,000 and 20,000, the two 6,000 coins kept: the
 *   claim takes a 6,000 coin (change 3,410); child 0 is the change alone;
 *   one pass later `needed` 0 and nothing kept: the other 6,000 and the
 *   20,000 coin free.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	paymentsSwitch,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import {
	childKey,
	children,
	pointOf,
	selectDirect,
	stall
} from './helpers/asset-payments-raise';
import {
	heldWorld,
	kept,
	prune,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';
import { retiredKey, retiring } from './helpers/asset-payments-retire';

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

const frozen = (c: IHeldWorld, i: 0 | 1, point: string): boolean => {
	const [txid, index] = point.split(':');
	return c.frozen(i, { txid, index: Number(index) });
};

describe('Routed asset payments: the coin a claim of the profile takes and the count after its first raise (#2187 Step 6c3, section 8 with v1.1, G1, O1 to O4)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-coin-order-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("G1 (guard; control O1). the switch off: R's claim and a fee bump as at the base, the largest free coin first; no selection passes sponsorCoins, no host retirement, no retirement record, no restore", async () => {
		const opts: Opts = [[], []];
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [100_000, 50_000, 5_000] },
				wrap: recording(opts)
			});
			c.refuseFulfils(c.R);
			await pay(c, 0);
		});
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			const w = c!;
			const R = w.R;
			expect(paymentsSwitch().enabled).to.equal(false);
			const retire = retiring(w, R);
			// The carrier pays its own claim at 1 sat/vB (6b2's G1).
			w.rate[R] = 1;
			const big = coinOf(w, R, 100_000);
			const parent = w.exit(w.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			// v1.1 NIT-3 (pin of the worker's mutant G-NIT3): no generation read.
			const store = w.store(R) as unknown as {
				finalSponsoredClaim(id: string, key: string, raw?: string): unknown;
			};
			const read = store.finalSponsoredClaim.bind(store);
			let generationReads = 0;
			store.finalSponsoredClaim = (
				id: string,
				key: string,
				raw?: string
			): unknown => {
				if (key === retiredKey(at, 0)) generationReads++;
				return read(id, key, raw);
			};
			const h = await w.mine(parent);
			const sent = w.spends(R, at);
			expect(sent, 'the claim at h').to.have.length.at.least(1);
			// The carrier pays: no wallet coin.
			expect(sent[sent.length - 1].ins).to.have.length(1);
			await stall(w, h + 8);
			expect(
				await selectDirect(w, R, 2_000n, 2_500, { confirmedOnly: true })
			).to.deep.equal([big]);
			expect(opts[R].length).to.be.at.least(1);
			expect(opts[R].filter((o) => 'sponsorCoins' in o)).to.deep.equal([]);
			expect(retire.calls).to.deep.equal([]);
			expect(
				w.records(R).filter((r) => r.template === retiredKey(at, 0))
			).to.deep.equal([]);
			expect(w.restores[R]).to.deep.equal([]);
			expect(generationReads).to.equal(0);
		});
	});

	it("O1. R's coins 100,000, 50,000 and 5,000, S's commitment mined: R's claim takes the 5,000 coin (change 2,410) with 'first'; after the next pass and prune the 50,000 coin kept, the 100,000 coin free", async () => {
		const opts: Opts = [[], []];
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [100_000, 50_000, 5_000] },
				wrap: recording(opts)
			});
			const R = c.R;
			const small = coinOf(c, R, 5_000);
			const mid = coinOf(c, R, 50_000);
			const big = coinOf(c, R, 100_000);
			c.refuseFulfils(R);
			await pay(c, 0);
			await prune(c, R);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			const claim = c.spends(R, at).slice(-1)[0];
			expect(claim.ins.slice(1).map(pointOf)).to.deep.equal([small]);
			expect(claim.outs[1].value).to.equal(2_410);
			expect(opts[R].map((o) => o.sponsorCoins)).to.deep.equal(['first']);
			await stall(c, h + 1);
			await prune(c, R);
			expect(status(c, R).needed).to.equal(1);
			expect([...kept(c, R)]).to.deep.equal([mid]);
			expect(frozen(c, R, big)).to.equal(false);
		});
	});

	for (const generation of [5, 6] as const)
		it(`O2 (generation ${generation}). R's own commitment: the sponsored second-level spend takes the 5,000 coin (change 2,160) with 'first'`, async () => {
			const opts: Opts = [[], []];
			await withPaymentsSwitch(async () => {
				c = await heldWorld(s, {
					generation,
					coins: { R: [100_000, 50_000, 5_000] },
					wrap: recording(opts)
				});
				const R = c.R;
				const small = coinOf(c, R, 5_000);
				c.refuseFulfils(R);
				await pay(c, 0);
				await prune(c, R);
				const parent = c.exit(R);
				const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
				await c.mine(parent);
				const second = c.spends(R, at).slice(-1)[0];
				expect(second, 'the second-level spend').to.not.equal(undefined);
				expect(second.ins.slice(1).map(pointOf)).to.deep.equal([small]);
				expect(second.outs[second.outs.length - 1].value).to.equal(2_160);
				expect(opts[R].map((o) => o.sponsorCoins)).to.deep.equal(['first']);
			});
		});

	it('O3. O1 to h + 6: child 0 is the change and the 50,000 coin (48,445 out); one pass later needed 0 and nothing kept', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [100_000, 50_000, 5_000] }
			});
			const R = c.R;
			const mid = coinOf(c, R, 50_000);
			const big = coinOf(c, R, 100_000);
			c.refuseFulfils(R);
			await pay(c, 0);
			await prune(c, R);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			const claim: Transaction = c.spends(R, at).slice(-1)[0];
			await stall(c, h + 6, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(1);
			expect(kids[0].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				mid
			]);
			expect(kids[0].outs[0].value).to.equal(48_445);
			await stall(c, h + 7);
			expect(status(c, R).needed).to.equal(0);
			await prune(c, R);
			expect([...kept(c, R)]).to.deep.equal([]);
			expect(frozen(c, R, big)).to.equal(false);
		});
	});

	it("O3b (pin of the worker's mutant N-READ). O3 with the read of child 0's record throwing at h + 7: needed reads 1, too many, never too few", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [100_000, 50_000, 5_000] }
			});
			const R = c.R;
			const mid = coinOf(c, R, 50_000);
			const big = coinOf(c, R, 100_000);
			c.refuseFulfils(R);
			await pay(c, 0);
			await prune(c, R);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			const claim: Transaction = c.spends(R, at).slice(-1)[0];
			await stall(c, h + 6, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(1);
			expect(kids[0].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				mid
			]);
			// 1.5: a read of child 0's record that throws reads not raised.
			const store = c.store(R) as unknown as {
				finalSponsoredClaim(id: string, key: string, raw?: string): unknown;
			};
			const read = store.finalSponsoredClaim.bind(store);
			const k0 = childKey(claim.getId(), 0);
			store.finalSponsoredClaim = (
				id: string,
				key: string,
				raw?: string
			): unknown => {
				if (key === k0 && raw === undefined)
					throw new Error('test: the child record read throws');
				return read(id, key, raw);
			};
			await stall(c, h + 7);
			expect(status(c, R).needed).to.equal(1);
			expect(big).to.not.equal(undefined);
		});
	});

	it('O4. coins 6,000, 6,000 and 20,000, the two 6,000 kept: the claim takes a 6,000 coin (change 3,410); child 0 the change alone; one pass later needed 0, nothing kept, the other coins free', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [6_000, 6_000, 20_000] }
			});
			const R = c.R;
			const sixes = c.wallet[R].coins()
				.filter((u) => u.value === 6_000)
				.map((u) => u.tx_hash + ':' + u.tx_pos);
			const twenty = coinOf(c, R, 20_000);
			c.refuseFulfils(R);
			await pay(c, 0);
			await prune(c, R);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			const claim = c.spends(R, at).slice(-1)[0];
			expect(claim.ins).to.have.length(2);
			const taken = pointOf(claim.ins[1]);
			expect(sixes).to.include(taken);
			expect(claim.outs[1].value).to.equal(3_410);
			await stall(c, h + 6, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(1);
			expect(kids[0].ins.map(pointOf)).to.deep.equal([`${claim.getId()}:1`]);
			await stall(c, h + 7);
			expect(status(c, R).needed).to.equal(0);
			await prune(c, R);
			expect([...kept(c, R)]).to.deep.equal([]);
			const other = sixes.find((x) => x !== taken)!;
			expect(frozen(c, R, other)).to.equal(false);
			expect(frozen(c, R, twenty)).to.equal(false);
		});
	});
});
