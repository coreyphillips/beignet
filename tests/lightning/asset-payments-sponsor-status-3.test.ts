/**
 * #2187 Step 6c1, contract section 10 with v1.1 (MUST-2, SHOULD-6): the
 * watcher's tally on a revoked commitment, on this side's own commitment
 * and while a claim waits in the mempool, on the test chain
 * (helpers/asset-payments-held.ts). Carriers are 1,000 sat; the watcher's
 * rate is its default 10 sat/vB.
 *
 * - S4: a revoked commitment of S mined (6b's K4), R's first selection
 *   failing: 4 for HTLC 0's output, 3 once R's penalty is selected.
 * - S5: R's own commitment (6b's K3): the zero-fee second-level spend
 *   counts 2 at the pass that sends it (read before `sponsorFinalClaim`);
 *   1 while it waits in the mempool (its raise, #2187 Step 6c2, 4.6);
 *   dropped from the mempool after it, 1 at the next pass.
 * - S6 (MUST-2): R's claim in the mempool for 2 blocks, `needed` 1 at
 *   each; in another world, R's commitment in the mempool, then dropped
 *   and S's mined: the tally holds only S's commitment's outputs.
 *
 * - M4 (diff review MUST-4): S's commitment mined with R's decided HTLC 0
 *   (its first selection failing) and an undecided HTLC 1 that stands for
 *   a forward's in (`forwardIn` stubbed, deciding nothing): the ledger
 *   counts 4 before (2 and, from #2187 Step 6c4, the anchor child's 2),
 *   the watcher 4 after.
 * - M4b (diff review MUST-4): as M4 with the forward read throwing for
 *   HTLC 1: it counts as a forward's in, 4.
 * - M4c (recheck R-c): M4 through the node's own `forwardIn`, its
 *   `linkedForward` naming a forward for HTLC 1 whose out key no offered
 *   end reads, and R without HTLC 1's preimage (so the owed path decides
 *   nothing either): 6 by the ledger (4 and the anchor child's 2, from
 *   Step 6c4), 4 by the watcher.
 * - N10b (recheck R-a): a new provider's first block renewal finds an
 *   empty listing, so adopted pledges stay unkeepable; the owed swap
 *   funding is renewed behind each renewal until one has found a listing,
 *   then no more.
 * - N10 (diff review NOTE-10): with the provider's adopted pledges
 *   keepable, the first block renewal queues the renewal of an owed
 *   reverse swap funding right behind it (a FUNDED one is not), then no
 *   more.
 *
 * Mutants are listed in the worker's mutants log (the worker's
 * mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierSat,
	outputOfValue,
	PERMISSIVE
} from './helpers/asset-payments-chain';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import { stall, stalledClaim } from './helpers/asset-payments-raise';
import {
	heldWorld,
	member,
	revokedOfS,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe("Routed asset payments: the watcher's sponsor tally (#2187 Step 6c1, section 10 with v1.1, S4, S5, S6)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-status-3-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("S4. a revoked commitment of S mined: 4 for HTLC 0's output, 3 once R's penalty is selected", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			await pay(c, 0, true);
			await pay(c, 1, true);
			const revoked = revokedOfS(c);
			const at = outpointOf(revoked, outputOfValue(revoked, carrierSat(0)));
			c.failSelects[R] = 1;
			const h = await c.mine(revoked, PERMISSIVE);
			expect(c.spends(R, at), 'no penalty yet').to.deep.equal([]);
			expect(status(c, R).needed, 'no coin kept').to.equal(4);
			// The pass that selects reads the need before it: the next one counts the kept coin.
			await stall(c, h + 1);
			expect(c.spends(R, at), 'the penalty').to.have.length(1);
			await stall(c, h + 2);
			expect(status(c, R).needed, 'the penalty selected').to.equal(3);
		});
	});

	it("S5. R's own commitment: the second-level spend counts 2 before sponsorFinalClaim, 1 after", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000, 40_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			const second = c.spends(R, at);
			expect(second, 'the second-level success').to.have.length(1);
			expect(second[0].ins.length).to.equal(2);
			// Read at the pass, before sponsorFinalClaim kept its coin.
			expect(status(c, R).needed, 'before sponsorFinalClaim').to.equal(2);
			// In the mempool it keeps its count: its raise may take the child
			// coin (#2187 Step 6c2, 4.6).
			await stall(c, h + 1);
			expect(status(c, R).needed, 'in the mempool').to.equal(1);
			c.drop(R, second[0].getId());
			await stall(c, h + 2);
			expect(status(c, R).needed, 'after sponsorFinalClaim').to.equal(1);
		});
	});

	async function m4(forwardIn: (id: bigint) => boolean): Promise<void> {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			await pay(c, 1, true);
			// HTLC 1 stands for a forward's in: forwardIn alone, which decides nothing.
			const node = c.node(R) as Any;
			const claims = node.profileClaims.bind(node);
			node.profileClaims = (...a: unknown[]): unknown => {
				const got = claims(...a);
				return got && { ...got, forwardIn };
			};
			// #2187 Step 6c4 (5.2): the ledger adds the anchor child's 2.
			expect(status(c, R).needed, 'the ledger').to.equal(4);
			c.failSelects[R] = 1;
			const parent = c.exit(c.S);
			await c.mine(parent);
			expect(status(c, R).needed, 'the watcher').to.equal(4);
		});
	}

	it("M4 (diff review MUST-4). S's commitment mined with R's decided HTLC 0 and an undecided forward's in HTLC 1: the watcher counts 4, not 2", async () => {
		await m4((id: bigint): boolean => id === 1n);
	});

	it('M4b (diff review MUST-4). as M4 with the forward read throwing for HTLC 1: counted, 4', async () => {
		await m4((id: bigint): boolean => {
			if (id === 1n) throw new Error('test: the forward read fails');
			return false;
		});
	});

	it('N10 (diff review NOTE-10). the first block renewal queues an owed reverse swap funding right behind it; once a process', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const node = c.node(R) as Any;
			const p = node.fundingProvider;
			// A provider that has already let adopted pledges be kept.
			p.adoptedKeepable = true;
			const order: string[] = [];
			const renew = p.renewFinalOpeningPledges.bind(p);
			p.renewFinalOpeningPledges = (): Promise<void> => {
				order.push('renew');
				return renew();
			};
			const owed = c.wallet[R].coins()[0];
			const draft = new Transaction();
			draft.addInput(Buffer.from(owed.tx_hash, 'hex').reverse(), owed.tx_pos);
			draft.addOutput(c.wallet[R].script, 1_000);
			const pledge = p.pledgeTransactionInputs.bind(p);
			p.pledgeTransactionInputs = (raw: string): Promise<void> => {
				if (raw === draft.toHex()) order.push('swap');
				return pledge(raw);
			};
			node.swapLedger = {
				unresolved: (): Any[] => [
					{
						direction: 'reverse',
						state: 'FUNDING_BROADCAST',
						fundingTxHex: draft.toHex()
					},
					{ direction: 'reverse', state: 'FUNDED', fundingTxHex: '00' }
				]
			};
			node.swapFundingsRenewed = false;
			node.retryPendingFundingBroadcasts();
			node.retryPendingFundingBroadcasts();
			expect(order).to.deep.equal(['renew', 'swap', 'renew']);
		});
	});

	it("M4c (recheck R-c). M4 through the node's own forwardIn: the undecided HTLC 1 linked to a forward whose out decides nothing, 6 by the ledger and 4 by the watcher", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const { hash } = await pay(c, 1, true);
			const node = c.node(R) as Any;
			// Without its preimage at R, the forward's owed path decides nothing.
			node.preimages.delete(hash.toString('hex'));
			const linked = node.linkedForward.bind(node);
			// An out key no offered end reads: the link decides nothing.
			node.linkedForward = (ch: Buffer, id: bigint): unknown =>
				id === 1n
					? { outKey: 'not-an-out', forward: { inChannelId: ch, inHtlcId: id } }
					: linked(ch, id);
			// #2187 Step 6c4 (5.2): the ledger adds the anchor child's 2.
			expect(status(c, R).needed, 'the ledger').to.equal(6);
			c.failSelects[R] = 1;
			const parent = c.exit(c.S);
			await c.mine(parent);
			expect(status(c, R).needed, 'the watcher').to.equal(4);
		});
	});

	it('N10b (recheck R-a). the first block renewal finds an empty listing: the owed swap funding is renewed again behind the renewals until one has found a listing', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const node = c.node(R) as Any;
			const p = node.fundingProvider;
			// A new provider at a restart: adopted pledges not yet keepable.
			p.adoptedKeepable = false;
			const order: string[] = [];
			const renew = p.renewFinalOpeningPledges.bind(p);
			p.renewFinalOpeningPledges = (): Promise<void> => {
				order.push('renew');
				return renew();
			};
			const owed = c.wallet[R].coins()[0];
			const draft = new Transaction();
			draft.addInput(Buffer.from(owed.tx_hash, 'hex').reverse(), owed.tx_pos);
			draft.addOutput(c.wallet[R].script, 1_000);
			const pledge = p.pledgeTransactionInputs.bind(p);
			p.pledgeTransactionInputs = (raw: string): Promise<void> => {
				if (raw === draft.toHex()) order.push('swap');
				return pledge(raw);
			};
			node.swapLedger = {
				unresolved: (): Any[] => [
					{
						direction: 'reverse',
						state: 'FUNDING_BROADCAST',
						fundingTxHex: draft.toHex()
					}
				]
			};
			node.swapFundingsRenewed = false;
			const settled = (): Promise<void> =>
				p.releaseInputPledges([{ txid: '00'.repeat(32), vout: 0 }]);
			const wallet = c.wallet[R].wallet;
			const list = wallet.listUtxos!.bind(wallet);
			wallet.listUtxos = (): Any[] => [];
			try {
				node.retryPendingFundingBroadcasts();
				await settled();
			} finally {
				wallet.listUtxos = list;
			}
			expect(p.adoptedKeepable, 'not opened by an empty listing').to.equal(
				false
			);
			node.retryPendingFundingBroadcasts();
			await settled();
			expect(p.adoptedKeepable).to.equal(true);
			node.retryPendingFundingBroadcasts();
			node.retryPendingFundingBroadcasts();
			expect(order).to.deep.equal([
				'renew',
				'swap',
				'renew',
				'swap',
				'renew',
				'swap',
				'renew'
			]);
		});
	});

	it("S6 (MUST-2). R's claim in the mempool 2 blocks: needed 1 at each; R's commitment in the mempool, then S's mined: only S's outputs tallied", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { h } = await stalledClaim(c);
			await stall(c, h + 1);
			expect(status(c, R).needed).to.equal(1);
			await stall(c, h + 2);
			expect(status(c, R).needed).to.equal(1);
		});
		c!.close();
		c = undefined;
		s.release();
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const own = c.exit(R);
			await (c.node(R) as Any)._chainBackend.broadcastTransaction(own.toHex());
			await stall(c, c.book.tip + 1);
			const watcher = (c.node(R) as Any).chainWatcher;
			const id = c.w.p.id;
			const keys = (): string[] => [
				...(
					member<Map<string, Map<string, number>>>(
						watcher,
						'finalSponsorNeeds'
					).get(id) ?? new Map()
				).keys()
			];
			expect(keys(), "R's commitment tallied").to.have.length.at.least(1);
			expect(keys().every((k) => k.startsWith(own.getId()))).to.equal(true);
			// R's commitment leaves the mempool and S's is mined.
			c.drop(R, own.getId());
			const theirs = c.exit(c.S);
			await c.mine(theirs);
			expect(keys(), "S's commitment tallied").to.have.length.at.least(1);
			expect(keys().every((k) => k.startsWith(theirs.getId()))).to.equal(true);
			expect(status(c, R).needed).to.equal(2);
		});
	});
});
