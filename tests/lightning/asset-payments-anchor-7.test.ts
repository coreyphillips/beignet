/**
 * #2187 Step 6d, contract section 11 with v1.1 (3.1 with MUST-4): an
 * anchor group ends when anything other than its commitment spends its
 * funding outpoint 6 deep, on 6c4's held world
 * (helpers/asset-payments-anchor.ts). S pays R HTLC 0 (a 1,000 sat
 * carrier), which R decides and S's host refuses to fulfil; S's commitment
 * is broadcast through R's backend and R records child 0 of its anchor on
 * it. Each case makes another spend of the funding outpoint win.
 *
 * - A2 (6, v1.1 MUST-4): a conversion successor wins: a stand-in spend of
 *   the funding outpoint that R's manager reports as the conversion's
 *   (`observeConversionSpend`), adopted at the pair's lock depth (3), when
 *   the channel's current type turns plain (`currentAssetType` false from
 *   then on). A real conversion cannot be signed with an HTLC in flight
 *   (6c2's preconditions), so this race needs a cancelled conversion's
 *   transaction: the stand-in is that transaction. At the adoption the
 *   group leaves the held set (the named early release); 6 deep the end
 *   is written with the conversion's raw, though the type is plain.
 * - A3 (5): S's revoked commitment with no output of R's wins: R's
 *   builder answers no anchor claim for it (this world's acceptor holds
 *   50,000 sat above its reserve at every state, so the case leaves R's
 *   anchor claim out of the builder's answer for that commitment, as for a
 *   commitment with no output of R's). 6 deep the end is written with the
 *   revoked commitment's raw.
 * - A4 (6): R's builder throws at every pass once child 0 is recorded;
 *   S's commitment and child 0 are mined: 6 deep the end is written by the
 *   scan, with the commitment's raw.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { PERMISSIVE } from './helpers/asset-payments-chain';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import { pay } from './helpers/asset-payments-sponsor';
import {
	heldWorld,
	held,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	anchorEndedKey,
	anchorKids,
	block,
	evict,
	inMempool,
	inputText
} from './helpers/asset-payments-anchor';
import { fundingOf, standInSpend } from './helpers/asset-payments-anchor-6d';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Side i's ends of `funding` (`txid:index`), raw. */
function endsOf(c: IHeldWorld, i: 0 | 1, funding: string): string[] {
	const [txid, index] = funding.split(':');
	const key = anchorEndedKey(txid, Number(index));
	return c
		.records(i)
		.filter((r) => r.template === key)
		.map((r) => r.raw);
}

/** Child 0's group: its coins and its output 0. */
const groupOf = (k0: Transaction): string[] => [
	...k0.ins.slice(1).map(inputText),
	k0.getId() + ':0'
];

/** HTLC 0 decided by R, its fulfil refused; S's commitment in R's mempool with child 0. */
async function staged(
	c: IHeldWorld
): Promise<{ parent: Transaction; k0: Transaction }> {
	c.refuseFulfils(c.R);
	await pay(c, 0);
	const parent = await inMempool(c, c.S);
	const [k0] = anchorKids(c, c.R, parent);
	expect(k0, 'child 0').to.not.equal(undefined);
	return { parent, k0 };
}

describe('Routed asset payments: an anchor group ends on any spend of its funding (#2187 Step 6d, section 11 with v1.1, A2 to A4)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-anchor-7-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("A2 (6, v1.1 MUST-4). a conversion successor adopted at the lock depth (3), the type plain from then: the group leaves the held set at the adoption, and 6 deep the end is written with the conversion's raw", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100] }
			});
			const R = c.R;
			const { parent, k0 } = await staged(c);
			const funding = fundingOf(parent);
			const conversion = standInSpend(parent, 0x2c);
			const m = c.manager(R) as Any;
			const observe = m.observeConversionSpend.bind(m);
			m.observeConversionSpend = (
				id: string,
				tx: Transaction,
				height: number
			): boolean =>
				tx.getId() === conversion.getId() ? true : observe(id, tx, height);
			await block(c, c.book.tip + 1);
			await turns();
			for (const x of groupOf(k0))
				expect(held(c, R).has(x), 'held ' + x).to.equal(true);
			evict(c, R, k0.getId());
			evict(c, R, parent.getId());
			const H = await c.mine(conversion, PERMISSIVE);
			await block(c, H + 1);
			// The adoption at 3 confirmations: the channel is plain from here.
			const type = m.currentAssetType.bind(m);
			m.currentAssetType = (id: string, asset: boolean): boolean =>
				id === c!.w.p.id ? false : type(id, asset);
			await block(c, H + 2);
			await block(c, H + 3);
			await turns();
			for (const x of groupOf(k0))
				expect(held(c, R).has(x), 'freed at the adoption ' + x).to.equal(false);
			await block(c, H + 5);
			expect(endsOf(c, R, funding), '5 deep').to.deep.equal([]);
			await block(c, H + 6);
			expect(endsOf(c, R, funding), '6 deep').to.deep.equal([
				conversion.toHex()
			]);
		});
	});

	it("A3 (5). S's revoked commitment with no anchor of R's wins: 6 deep the end is written with its raw", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100] }
			});
			const R = c.R;
			await pay(c, 1);
			const { parent, k0 } = await staged(c);
			const funding = fundingOf(parent);
			// The state the first payment's fulfil left with no HTLC, revoked since.
			const history = assetUpdateHistory(c.store(R), c.w.p.id);
			const n = [...history.states.keys()].find(
				(k) => history.states.get(k)!.htlcs.length === 0
			)!;
			const revoked = Transaction.fromHex(
				history.states.get(n)!.members[0].remoteCommitment
			);
			expect(fundingOf(revoked)).to.equal(funding);
			const watcher = (c.node(R) as Any).chainWatcher;
			const build = watcher.finalOutputClaims;
			watcher.finalOutputClaims = (...a: Any[]): Any[] => {
				const claims = build(...a) as Any[];
				return (a[1] as Transaction).getId() === revoked.getId()
					? claims.filter((x) => !('anchor' in x))
					: claims;
			};
			evict(c, R, k0.getId());
			evict(c, R, parent.getId());
			const H = await c.mine(revoked, PERMISSIVE);
			await block(c, H + 5);
			expect(endsOf(c, R, funding), '5 deep').to.deep.equal([]);
			await block(c, H + 6);
			expect(endsOf(c, R, funding), '6 deep').to.deep.equal([revoked.toHex()]);
		});
	});

	it("A4 (6). R's builder throws at every pass, the commitment and child 0 mined: 6 deep the scan writes the end with the commitment's raw", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100] }
			});
			const R = c.R;
			const { parent } = await staged(c);
			const funding = fundingOf(parent);
			const watcher = (c.node(R) as Any).chainWatcher;
			watcher.finalOutputClaims = (): never => {
				throw new Error('test: no claims');
			};
			const H = await c.mine(parent);
			await block(c, H + 5);
			expect(endsOf(c, R, funding), '5 deep').to.deep.equal([]);
			await block(c, H + 6);
			expect(endsOf(c, R, funding), '6 deep').to.deep.equal([parent.toHex()]);
		});
	});
});
