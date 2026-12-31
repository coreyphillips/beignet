/**
 * The coin that was chosen for the claim of an asset payment that is not made
 * after all, since the store cannot keep it. Under mainnet's rules the next
 * claim can take it, and meanwhile the wallet keeps it for the open payments as
 * before. Without them it is free when its pledge runs out.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { passes } from './helpers/asset-payments-anchor';
import { outputOfValue } from './helpers/asset-payments-chain';
import { crowdWorld, keepRules, offer } from './helpers/asset-payments-crowd';
import { pointOf, type IRaiseWorld } from './helpers/asset-payments-raise';
import { goneCoin, retiring } from './helpers/asset-payments-retire';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { outpointOf } from './helpers/asset-payments-sponsor';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { curveOnce } from './helpers/curve-once';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe("The coin of an asset payment's claim that is not made", function () {
	this.timeout(240_000);
	withAssetOpens();
	const s = scratch('asset-claim-coin-back-');
	let world: IRaiseWorld | undefined;
	afterEach(() => {
		world?.close();
		world = undefined;
		s.release();
	});

	/** While it is full, R's store keeps no new claim. */
	const fullDisk = (c: IRaiseWorld): (() => void) => {
		const { storage } = (c.node(c.R) as Any).channelManager.config.finalOpening;
		const write = storage.finalSponsoredClaim.bind(storage);
		storage.finalSponsoredClaim = (
			id: string,
			key: string,
			raw?: string
		): Buffer | null => {
			if (raw) throw new Error('the disk is full');
			return write(id, key);
		};
		return () => {
			storage.finalSponsoredClaim = write;
		};
	};
	/** R can claim a payment on `parent`, which goes into a block. */
	const decided = async (
		c: IRaiseWorld,
		which: 'R' | 'S'
	): Promise<{ parent: Transaction; claims: () => Transaction[] }> => {
		const { paymentHash } = offer(c, c.S, 1_000, 40n);
		await c.w.settle();
		c.refuseFulfils(c.R);
		expect(c.w.receiver.node.settleHeldHtlc(paymentHash)).to.equal(true);
		await c.w.settle();
		const parent = c.exit(c[which]);
		return {
			parent,
			claims: () =>
				c.spends(c.R, outpointOf(parent, outputOfValue(parent, 1_000)))
		};
	};
	const block = async (c: IRaiseWorld): Promise<void> => {
		await c.advanceTo(c.book.tip + 1);
		await passes(c);
	};

	for (const [on, which] of [
		["the peer's commitment", 'S'],
		['its own', 'R']
	] as const)
		for (const rules of [true, false])
			it(`${
				rules ? 'pays for it one block later' : 'waits without the rules'
			}, on ${on}`, () =>
				withPaymentsSwitch(() =>
					curveOnce(async () => {
						const c = (world = await crowdWorld(s, { R: [200_000] }));
						if (rules) keepRules(c, c.R);
						const { parent, claims } = await decided(c, which);
						const mend = fullDisk(c);
						await c.mine(parent);
						await passes(c);
						expect(claims(), 'while the disk is full').to.deep.equal([]);
						expect(
							c.wallet[c.R].wallet.listFrozenUtxos!(),
							'kept for the payment'
						).to.have.length(1);
						mend();
						await block(c);
						expect(claims()).to.have.length(rules ? 1 : 0);
					})
				));

	it('pays one block later also for one that takes the place of another, whose coin is gone', () =>
		withPaymentsSwitch(() =>
			curveOnce(async () => {
				const c = (world = await crowdWorld(s, { R: [200_000, 150_000] }));
				keepRules(c, c.R);
				retiring(c, c.R);
				const { parent, claims } = await decided(c, 'R');
				await c.mine(parent);
				await passes(c);
				/** The coin of each version, in the order in which they went. */
				const coins = (): string[] => [
					...new Set(claims().map((tx) => pointOf(tx.ins[1])))
				];
				const [claim] = claims();
				const mend = fullDisk(c);
				await goneCoin(c, claim);
				for (let n = 0; n < 3; n++) await block(c);
				expect(coins(), 'while the disk is full').to.have.length(1);
				mend();
				await block(c);
				expect(coins()).to.have.length(2);
			})
		));
});
