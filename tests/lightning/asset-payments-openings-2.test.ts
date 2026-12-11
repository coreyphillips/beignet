/**
 * #2187 Step 6d, contract section 11 with v1.1 (2.3 with SHOULD-4): a
 * closed opening of the private splice profile, on 6c4's held world
 * (helpers/asset-payments-anchor.ts). A close is 6 deep when CM's
 * `finalChannelClosed(id, tip)` answers true.
 *
 * - W2 (5): S pays R one HTLC whose 50,000 sat carrier pays R's success
 *   claim (3.2's world, N18), R decides it and S's host refuses the
 *   fulfil; S's commitment goes in R's mempool and R records child 0 of
 *   its anchor (R's one coin of 50,000); both are mined, and R's write of
 *   the funding outpoint's end throws while held back.
 *   (a) The two per-block scans (`fulfillSettledProfileHtlcs`,
 *   `scanExpiringProfileHtlcs`) read the channel's info
 *   (`assetPaymentsChannelInfo`) at 5 deep, and not once from 6 deep.
 *   (b) While the end is held back the sponsor walk still reads the
 *   channel (`sponsorChannelCount`) and it is not settled.
 *   (c) Once the end is written, the watcher's count 0 and nothing held,
 *   it is settled (`sponsorSettled`), and the next walk does not read it.
 * - W2b (6, v1.1 SHOULD-4): R holds S's payment (a hold invoice, no
 *   decision: its ledger counts 0) and R's builder throws at every pass;
 *   S's commitment is mined: closed 6 deep and nothing held, the watcher
 *   has no count of the channel (`finalSponsorNeed` undefined), so it is
 *   never settled and every walk still reads it, through 9 deep.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { payInvoice } from './helpers/asset-payments-node';
import { pay } from './helpers/asset-payments-sponsor';
import {
	heldWorld,
	held,
	status,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	anchorEndedKey,
	anchorKids,
	block,
	inMempool,
	inputText
} from './helpers/asset-payments-anchor';
import {
	finalChannelClosedOf,
	sponsorSettledOf
} from './helpers/asset-payments-drain';
import { managerStore } from './helpers/asset-payments-anchor-6d';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface IReads {
	/** `assetPaymentsChannelInfo` calls for the channel inside the two scans. */
	scans: number;
	/** `sponsorChannelCount` calls for the channel. */
	walks: number;
}

/**
 * Count side i's reads of the channel from now on: the two scans' info
 * reads and the sponsor walk's counts.
 */
function countReads(c: IHeldWorld, i: 0 | 1): IReads {
	const reads: IReads = { scans: 0, walks: 0 };
	const hex = c.w.p.id;
	const node = c.node(i) as Any;
	const manager = c.manager(i) as Any;
	let inScan = 0;
	for (const name of [
		'fulfillSettledProfileHtlcs',
		'scanExpiringProfileHtlcs'
	]) {
		const orig = node[name].bind(node);
		node[name] = (...a: unknown[]): unknown => {
			inScan++;
			try {
				return orig(...a);
			} finally {
				inScan--;
			}
		};
	}
	const info = manager.assetPaymentsChannelInfo.bind(manager);
	manager.assetPaymentsChannelInfo = (id: Buffer): unknown => {
		if (inScan > 0 && id.toString('hex') === hex) reads.scans++;
		return info(id);
	};
	const count = node.sponsorChannelCount.bind(node);
	node.sponsorChannelCount = (...a: unknown[]): unknown => {
		if (a[2] === hex) reads.walks++;
		return count(...a);
	};
	return reads;
}

/** Reset both counts. */
const take = (r: IReads): IReads => {
	const was = { ...r };
	r.scans = 0;
	r.walks = 0;
	return was;
};

describe('Routed asset payments: a closed opening of the profile (#2187 Step 6d, section 11 with v1.1, W2, W2b)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-openings-2-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('W2 (5). closed 6 deep: the scans read it no more; the walk reads it while its anchor group has no end; settled once the end is written, the count 0 and nothing held, then passed over', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const hex = c.w.p.id;
			const settled = sponsorSettledOf(c.node(R));
			c.refuseFulfils(R);
			const inv = c.w.receiver.node.createInvoice({
				amountMsat: 5000n,
				description: 'w2'
			});
			payInvoice(c.w, inv, { wireAmountMsat: 50_000_000n });
			await c.w.settle();
			const parent = await inMempool(c, c.S);
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0').to.not.equal(undefined);
			const [ftxid, fvout] = inputText(parent.ins[0]).split(':');
			const key = anchorEndedKey(ftxid, Number(fvout));
			const store = managerStore(c, R) as Any;
			const claim = store.finalSponsoredClaim.bind(store);
			let holdEnd = true;
			store.finalSponsoredClaim = (
				id: string,
				k: string,
				raw?: string
			): unknown => {
				if (k === key && raw !== undefined && holdEnd)
					throw new Error('test: no end');
				return claim(id, k, raw);
			};
			const ended = (): boolean =>
				c!.records(R).some((r) => r.template === key);
			const reads = countReads(c, R);
			const H = await c.mine(parent);
			await block(c, H + 4);
			take(reads);
			await block(c, H + 5);
			const at5 = take(reads);
			expect(at5.scans, 'the scans read it at 5 deep').to.be.greaterThan(0);
			expect(finalChannelClosedOf(c.manager(R), hex, H + 5), '5 deep').to.equal(
				false
			);
			for (const h of [H + 6, H + 7]) {
				await block(c, h);
				await turns();
				const at = take(reads);
				expect(finalChannelClosedOf(c.manager(R), hex, h), 'closed').to.equal(
					true
				);
				expect(at.scans, 'the scans pass over it').to.equal(0);
				expect(ended(), 'the end held back').to.equal(false);
				expect(at.walks, 'the walk reads it').to.be.greaterThan(0);
				expect(settled.has(hex), 'not settled').to.equal(false);
			}
			holdEnd = false;
			let h = H + 7;
			while (!settled.has(hex) && h < H + 11) {
				await block(c, ++h);
				await turns();
			}
			expect(ended(), 'the end written').to.equal(true);
			expect(settled.has(hex), 'settled').to.equal(true);
			expect(status(c, R).needed, 'the count').to.equal(0);
			expect(held(c, R).has(k0.getId() + ':0'), 'nothing held').to.equal(false);
			take(reads);
			await block(c, h + 1);
			await turns();
			expect(take(reads).walks, 'the next walk passes over it').to.equal(0);
		});
	});

	it('W2b (6, v1.1 SHOULD-4). the builder throws at every pass, closed 6 deep with nothing held: the watcher has no count of it, so it is never settled and the walk keeps reading it', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 6, coins: { R: [50_000] } });
			const R = c.R;
			const hex = c.w.p.id;
			const settled = sponsorSettledOf(c.node(R));
			await pay(c, 0, true);
			expect(status(c, R).needed, 'the ledger counts 0').to.equal(0);
			const watcher = (c.node(R) as Any).chainWatcher;
			watcher.finalOutputClaims = (): never => {
				throw new Error('test: no claims');
			};
			const reads = countReads(c, R);
			const H = await c.mine(c.exit(c.S));
			for (const h of [H + 6, H + 7, H + 8, H + 9]) {
				await block(c, h);
				await turns();
				expect(finalChannelClosedOf(c.manager(R), hex, h), 'closed').to.equal(
					true
				);
				expect(watcher.finalSponsorNeed(hex), 'no count').to.equal(undefined);
				expect(take(reads).walks, 'the walk reads it').to.be.greaterThan(0);
				expect(settled.has(hex), 'never settled').to.equal(false);
			}
		});
	});
});
