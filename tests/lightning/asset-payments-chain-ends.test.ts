/**
 * #2187 Step 6a, contract section 13 with v1.1: an offered HTLC of the
 * private splice profile ends on the chain (sections 4 and 5), on the test
 * chain (helpers/asset-payments-chain.ts): each node's own watcher reads
 * the mined commitment and the stand-in spends of its outputs. S pays R's
 * hold invoice over HTLC 0 (1,000 sat).
 *
 * - G3 (guard, green at base; control E1): the switch turned off after the
 *   send: at 6 deep, no key, the payment PENDING, no T1.
 * - E1 (5, 6): R's commitment mined; a stand-in spend of HTLC 0's output
 *   with no preimage at h, at or after its expiry: at h + 5 nothing; at h +
 *   6 S's htlc-timeout key, the read 'timed-out', the payment FAILED, its
 *   view onchain-resolved and terminal, T1 once; at h + 7 and h + 101 no
 *   second T1, and one payment:htlc-resolved (v1.1 SHOULD-3).
 * - E2: S's commitment mined and its second-level timeout stood in: the
 *   same at 6.
 * - E2b (#2363): E2 while S's requested exit cannot be selected: the same.
 * - E4 (v1.1 NIT-5): R's stand-in claim of HTLC 0 with the preimage: S's
 *   payment COMPLETED, T2 once, no key, and the part's view fulfilled.
 * - E5 (guard, green at base; control E1): a spend in the mempool never
 *   ends HTLC 0, at any tip.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import type { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	paymentsSwitch,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { internals, payInvoice } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierOf,
	carrierSat,
	outputOfValue,
	PERMISSIVE,
	profileChainWorld,
	standIn,
	type IProfileChainWorld
} from './helpers/asset-payments-chain';

const T1 = 'asset_htlc_timed_out_on_chain';
const T2 = 'asset_htlc_claimed_on_chain';

interface ISent {
	hash: Buffer;
	preimage: Buffer;
	E: number;
}

/** S pays R's hold invoice over HTLC 0. */
async function send(c: IProfileChainWorld): Promise<ISent> {
	const inv = c.w.receiver.node.createInvoice({
		amountMsat: 5000n,
		description: 'chain ends',
		hold: true
	});
	payInvoice(c.w, inv, { wireAmountMsat: carrierOf(0) });
	await c.w.settle();
	return {
		hash: inv.paymentHash,
		preimage: internals(c.w.receiver.node).preimages.get(
			inv.paymentHash.toString('hex')
		)!,
		E: c.w.sender.manager.assetPaymentsOffered(c.w.p.channelId)!.htlcs[0]
			.cltvExpiry
	};
}

/** S's state of HTLC 0, as text. */
function stateOf(c: IProfileChainWorld, x: ISent): string {
	const S = c.S;
	const view = c.w.sender.node
		.getOutgoingHtlcs(x.hash)
		.htlcs.map((h) => h.state + '/' + String(h.terminal))
		.join(',');
	return [
		`key=${c.timedOut(S, x.hash, 0n)}`,
		`end=${String(
			c.w.sender.manager.assetPaymentsOfferedEnd(c.w.p.channelId, 0n, x.hash)
				?.end
		)}`,
		`pay=${String(c.w.sender.node.getPayment(x.hash)?.status)}`,
		`view=${view}`,
		`T1=${c.logsOf(S, T1).length}`,
		`T2=${c.logsOf(S, T2).length}`
	].join(' ');
}

/** Each payment:htlc-resolved of S's node for a hash, from now on. */
function resolvedOf(c: IProfileChainWorld, hash: Buffer): string[] {
	const into: string[] = [];
	c.w.sender.node.on(
		'payment:htlc-resolved' as never,
		((e: { paymentHash?: Buffer; htlcId?: bigint }) => {
			if (e.paymentHash?.equals(hash)) into.push(String(e.htlcId));
		}) as never
	);
	return into;
}

describe('Routed asset payments: an offered HTLC of the private splice profile ends on the chain (#2187 Step 6a, section 13 with v1.1, G3, E1, E2, E4, E5)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-ends-');
	let c: IProfileChainWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('G3 (guard; control E1). the switch turned off after the send: at 6 deep, no key, the payment PENDING, no T1', async () => {
		let x: ISent | undefined;
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			x = await send(c);
		});
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			const w = c!;
			expect(paymentsSwitch().enabled).to.equal(false);
			const parent = w.exit(w.R);
			await w.mine(parent);
			await w.advanceTo(x!.E);
			const h = await w.standIn(parent, outputOfValue(parent, carrierSat(0)));
			await w.advanceTo(h + 6);
			expect(w.timedOut(w.S, x!.hash, 0n)).to.equal(false);
			expect(w.w.sender.node.getPayment(x!.hash)?.status).to.equal('PENDING');
			expect(w.logsOf(w.S, T1)).to.deep.equal([]);
		});
	});

	for (const g of [5, 6] as const)
		it(`E1 (${g}). R's commitment mined, a stand-in spend of HTLC 0 with no preimage at h: nothing at h + 5; at h + 6 S's key, timed-out, FAILED, onchain-resolved, T1 once; at h + 7 and h + 101 no second T1, one payment:htlc-resolved`, async () => {
			await withPaymentsSwitch(async () => {
				c = await profileChainWorld(s, { generation: g });
				const x = await send(c);
				const resolved = resolvedOf(c, x.hash);
				const parent = c.exit(c.R);
				await c.mine(parent);
				await c.advanceTo(x.E);
				const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
				await c.advanceTo(h + 5);
				expect(stateOf(c, x)).to.equal(
					'key=false end=offered pay=PENDING view=onchain-pending/false T1=0 T2=0'
				);
				await c.advanceTo(h + 6);
				expect(stateOf(c, x)).to.equal(
					'key=true end=timed-out pay=FAILED view=onchain-resolved/true T1=1 T2=0'
				);
				expect(c.logsOf(c.S, T1)[0].data).to.deep.equal({
					channelId: c.w.p.id,
					htlcId: '0',
					paymentHash: x.hash.toString('hex')
				});
				await c.advanceTo(h + 7);
				await c.advanceTo(h + 101);
				expect(c.logsOf(c.S, T1)).to.have.length(1);
				expect(resolved).to.deep.equal(['0']);
			});
		});

	it("E2. S's commitment mined and its second-level timeout stood in: nothing at h + 5, the same ends at h + 6", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c);
			const parent = c.exit(c.S);
			await c.mine(parent);
			await c.advanceTo(x.E);
			const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
			await c.advanceTo(h + 5);
			expect(stateOf(c, x)).to.equal(
				'key=false end=offered pay=PENDING view=onchain-pending/false T1=0 T2=0'
			);
			await c.advanceTo(h + 6);
			expect(stateOf(c, x)).to.equal(
				'key=true end=timed-out pay=FAILED view=onchain-resolved/true T1=1 T2=0'
			);
		});
	});

	it("E2b. E2 while S's requested exit cannot be selected: the same ends at h + 6 (#2363)", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c);
			const parent = c.exit(c.S);
			const selection = sinon
				.stub(
					c.store(c.S) as unknown as { selectedFinalExit(): string },
					'selectedFinalExit'
				)
				.throws(new Error('simulated exit read failure'));
			await c.mine(parent);
			await c.advanceTo(x.E);
			const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
			await c.advanceTo(h + 6);
			// The watcher reports an end once: one lost here would stay lost.
			selection.restore();
			expect(stateOf(c, x)).to.equal(
				'key=true end=timed-out pay=FAILED view=onchain-resolved/true T1=1 T2=0'
			);
		});
	});

	it("E4. R's stand-in claim of HTLC 0 with the preimage: S's payment COMPLETED, T2 once, no key, the part's view fulfilled", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c);
			const parent = c.exit(c.R);
			await c.mine(parent);
			const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)), {
				preimage: x.preimage
			});
			await c.advanceTo(h + 1);
			expect(stateOf(c, x)).to.equal(
				'key=false end=offered pay=COMPLETED view=fulfilled/true T1=0 T2=1'
			);
			expect(c.logsOf(c.S, T2)[0].data).to.deep.equal({
				channelId: c.w.p.id,
				htlcId: '0',
				paymentHash: x.hash.toString('hex')
			});
			await c.advanceTo(h + 7);
			expect(c.logsOf(c.S, T2)).to.have.length(1);
			expect(c.timedOut(c.S, x.hash, 0n)).to.equal(false);
		});
	});

	it('E5 (guard; control E1). a spend in the mempool never ends HTLC 0, at any tip', async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c);
			const parent = c.exit(c.R);
			await c.mine(parent);
			const spend: Transaction = standIn(
				parent,
				outputOfValue(parent, carrierSat(0))
			);
			c.book.admit(spend, PERMISSIVE);
			// Blocks that leave the mempool as it is.
			for (const h of [x.E, x.E + 6, x.E + 50]) {
				for (const chain of c.book.chains.values()) {
					chain.height = h;
					(
						chain as unknown as {
							announce(hashes: string[], block: boolean): void;
						}
					).announce([], true);
				}
				c.book.tip = h;
				await c.w.jump(h);
			}
			expect(stateOf(c, x)).to.equal(
				'key=false end=offered pay=PENDING view=onchain-pending/false T1=0 T2=0'
			);
		});
	});
});
