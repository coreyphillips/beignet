/**
 * #2187 Step 6d, contract section 11 with v1.1 (3.1 with MUST-4, 3.2 with
 * NIT-11): the anchor groups' end written once and gated, and the anchor
 * child for a commitment whose deadline claims pay their own fee, on 6c4's
 * held world (helpers/asset-payments-anchor.ts). The watcher's rate is 10
 * sat/vB.
 *
 * - A5 (5): child 0 on R's own commitment, then S's commitment wins: 6
 *   deep one end of the funding outpoint, with S's commitment's raw,
 *   written once across four more blocks. R's anchor claim on S's
 *   commitment ends the groups itself (its `ended`, at the same depth), so
 *   the scan does not call the manager's `endAssetAnchorGroups` for the
 *   outpoint (a close with this node's anchor claim).
 * - A6 (6) (guard, green at base; control A1's end at 6 deep): a stand-in
 *   spend of the funding outpoint that R's manager reports as an asset
 *   splice successor wins over S's commitment with child 0: at 5 deep
 *   nothing is written (the records are read, by the sponsor walk, the
 *   counter's control); with the switch off from there, no end and no read
 *   of R's `output-claim` records (`finalOutputClaimRecords`, CA's reads,
 *   v1.1 MUST-4) through 6 and 7 deep.
 * - N18 (5, 3.2): one received HTLC that R decides, its 50,000 sat
 *   carrier paying its own success claim at 10 sat/vB, S's commitment (at
 *   about 1 sat/vB) in R's mempool, R's one coin of 4,100 paying no
 *   child: `needed` keeps the anchor child's 2 (red: 0); a 20,000 coin
 *   funded, child 0 at the next pass (red: none); the success claim has a
 *   deadline (`assetHtlcHasDeadline`).
 * - N19 (6) (guard, green at base; control N18): S's own payment's
 *   timeout only (R holds it): S's commitment in S's mempool: no child,
 *   S's `needed` 0.
 * - N20 (5, pin, diff review NOTE-2; control N18): S's revoked commitment
 *   at the state that held a paid HTLC with a 50,000 sat carrier, in R's
 *   mempool: R's penalty of it pays its own fee and has no deadline mark
 *   (the cheater's delay is its deadline, not the commitment's
 *   confirmation), R's `needed` is 0 with a coin of 4,100, and no child
 *   once a 20,000 coin is funded (red: `needed` 2, then child 0).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { outputOfValue, PERMISSIVE } from './helpers/asset-payments-chain';
import { internals, payInvoice } from './helpers/asset-payments-node';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import { pay } from './helpers/asset-payments-sponsor';
import {
	heldWorld,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	anchorEndedKey,
	anchorKids,
	block,
	builderClaims,
	evict,
	inMempool,
	passes
} from './helpers/asset-payments-anchor';
import {
	countRecordReads,
	fundingOf,
	managerStore,
	standInSpend
} from './helpers/asset-payments-anchor-6d';
import {
	countManagerEnds,
	hasDeadlineOf
} from './helpers/asset-payments-drain';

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

describe('Routed asset payments: the anchor groups end once and behind the switch, and a self-paying claim takes a child (#2187 Step 6d, section 11 with v1.1, A5, A6, N18, N19, N20)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-anchor-8-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("A5 (5). child 0 on R's own commitment, S's commitment wins: one end, with S's commitment's raw, written once; the anchor claim on S's commitment ends it, not the scan", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 50_000] }
			});
			const R = c.R;
			const ends = countManagerEnds(c.manager(R));
			c.refuseFulfils(R);
			await pay(c, 0);
			const own = await inMempool(c, R);
			const [k0] = anchorKids(c, R, own);
			expect(k0, 'child 0').to.not.equal(undefined);
			const funding = fundingOf(own);
			evict(c, R, k0.getId());
			evict(c, R, own.getId());
			const theirs = c.exit(c.S);
			expect(fundingOf(theirs)).to.equal(funding);
			const [ftxid, fvout] = funding.split(':');
			const key = anchorEndedKey(ftxid, Number(fvout));
			const store = managerStore(c, R) as Any;
			const claim = store.finalSponsoredClaim.bind(store);
			let writes = 0;
			store.finalSponsoredClaim = (
				id: string,
				k: string,
				raw?: string
			): unknown => {
				if (k === key && raw !== undefined) writes++;
				return claim(id, k, raw);
			};
			const H = await c.mine(theirs);
			await block(c, H + 5);
			expect(endsOf(c, R, funding), '5 deep').to.deep.equal([]);
			await block(c, H + 6);
			await block(c, H + 9);
			expect(endsOf(c, R, funding), 'one end').to.deep.equal([theirs.toHex()]);
			expect(writes, 'written once').to.equal(1);
			expect(
				ends.get(funding) ?? 0,
				"the scan leaves a close with R's anchor claim to that claim"
			).to.equal(0);
		});
	});

	it("A6 (6) (guard, green at base; control A1's end at 6 deep). a splice successor wins: nothing at 5 deep; with the switch off, no end and no read of R's output-claim records through 7 deep", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100] }
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = await inMempool(c, c.S);
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0').to.not.equal(undefined);
			const funding = fundingOf(parent);
			const splice = standInSpend(parent, 0x5a);
			const m = c.manager(R) as Any;
			const successor = m.isAssetSpliceSuccessor.bind(m);
			m.isAssetSpliceSuccessor = (
				id: string,
				txid: string,
				outpoint: string
			): boolean =>
				txid === splice.getId() ? true : successor(id, txid, outpoint);
			evict(c, R, k0.getId());
			evict(c, R, parent.getId());
			const H = await c.mine(splice, PERMISSIVE);
			await block(c, H + 4);
			// The counter's control: the sponsor walk reads them with the switch on.
			const reads = countRecordReads(managerStore(c, R));
			await block(c, H + 5);
			expect(endsOf(c, R, funding), '5 deep').to.deep.equal([]);
			expect(reads.reads, 'read with the switch on').to.be.greaterThan(0);
			reads.reads = 0;
			await withPaymentsSwitchOff(async (): Promise<void> => {
				await block(c!, H + 6);
				await block(c!, H + 7);
			});
			expect(endsOf(c, R, funding), 'the switch off').to.deep.equal([]);
			expect(reads.reads, 'no record read').to.equal(0);
		});
	});

	it("N18 (5, 3.2). a decided HTLC whose 50,000 sat carrier pays its success claim, the commitment in the mempool: needed keeps the anchor child's 2; a coin funded, child 0; the claim has a deadline", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [4_100] } });
			const R = c.R;
			c.refuseFulfils(R);
			const inv = c.w.receiver.node.createInvoice({
				amountMsat: 5000n,
				description: 'n18'
			});
			payInvoice(c.w, inv, { wireAmountMsat: 50_000_000n });
			await c.w.settle();
			const parent = await inMempool(c, c.S);
			const carrier = outputOfValue(parent, 50_000);
			await block(c, c.book.tip + 1);
			expect(anchorKids(c, R, parent), 'no coin pays a child').to.deep.equal(
				[]
			);
			expect(status(c, R).needed, "the anchor child's 2").to.equal(2);
			c.fund(R, 20_000);
			await block(c, c.book.tip + 1);
			await passes(c);
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0').to.not.equal(undefined);
			// The received HTLC's claim, by its mark: R's balance output is
			// 50,000 sat too, so the value alone finds the balance's claim.
			const success = builderClaims(c, R, parent).find(
				(x) =>
					!('anchor' in x) && (x as { received?: boolean }).received === true
			);
			expect(success, 'the success claim').to.not.equal(undefined);
			expect(parent.outs[success!.outputIndex].value, 'its carrier').to.equal(
				parent.outs[carrier].value
			);
			expect('need' in success!, 'a claim of the profile').to.equal(true);
			expect(success!.need, 'the carrier pays').to.equal(0);
			expect(hasDeadlineOf(success!), 'its deadline').to.equal(true);
		});
	});

	it("N19 (6) (guard, green at base; control N18). S's own payment's timeout only: no child, S's needed 0", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { S: [50_000], R: [50_000] }
			});
			const S = c.S;
			await pay(c, 0, true);
			const parent: Transaction = await inMempool(c, S, S);
			await block(c, c.book.tip + 1);
			await block(c, c.book.tip + 1);
			expect(anchorKids(c, S, parent), 'no child').to.deep.equal([]);
			expect(status(c, S).needed, 'count 0').to.equal(0);
		});
	});

	it("N20 (5, pin, diff review NOTE-2; control N18). S's revoked commitment whose HTLC's 50,000 sat carrier pays R's penalty, in R's mempool: the penalty has no deadline, R's needed 0 with a coin too small for a child, and no child once a coin is funded", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [4_100] } });
			const R = c.R;
			const inv = c.w.receiver.node.createInvoice({
				amountMsat: 5000n,
				description: 'n20'
			});
			payInvoice(c.w, inv, { wireAmountMsat: 50_000_000n });
			await c.w.settle();
			expect(
				internals(c.w.sender.node).payments.get(inv.paymentHash.toString('hex'))
					?.status,
				'paid, so the state with the HTLC is revoked'
			).to.equal('COMPLETED');
			// R's copy of S's commitment at the state that holds the HTLC.
			const history = assetUpdateHistory(c.store(R), c.w.p.id);
			const n = [...history.states.keys()].find(
				(k): boolean => history.states.get(k)!.htlcs.length === 1
			)!;
			const revoked = Transaction.fromHex(
				history.states.get(n)!.members[0].remoteCommitment
			);
			c.book.admit(revoked, PERMISSIVE);
			await passes(c);
			await block(c, c.book.tip + 1);
			// The penalty: the claim of the profile that is not the anchor's.
			const penalties = builderClaims(c, R, revoked).filter(
				(x): boolean => 'need' in x && !('anchor' in x)
			);
			expect(
				penalties.map((x): number => revoked.outs[x.outputIndex].value),
				"the penalty of the HTLC's carrier"
			).to.deep.equal([50_000]);
			expect(penalties[0].need, 'its carrier pays').to.equal(0);
			expect(status(c, R).needed, 'count 0').to.equal(0);
			c.fund(R, 20_000);
			await block(c, c.book.tip + 1);
			await passes(c);
			expect(anchorKids(c, R, revoked), 'no child').to.deep.equal([]);
			expect(hasDeadlineOf(penalties[0]), 'no deadline').to.equal(false);
		});
	});
});
