/**
 * #2187 Step 6a, contract section 13 with v1.1: more ends of an offered
 * HTLC of the private splice profile on the chain (sections 4 and 5): the
 * absent arm (v1.1 MUST-1), a revoked commitment's penalty, a part of a
 * payment in parts, and a restart, on the test chain
 * (helpers/asset-payments-chain.ts). S pays R's hold invoice.
 *
 * - E3 (5, 6): S's add in flight (R's commitment and revocation dropped),
 *   S's commitment its secured one, without the add: at the commitment's
 *   h + 5 nothing; at h + 6 the key, 'timed-out', FAILED.
 * - E6 (v1.1 NIT-5): R's commitment at the state of HTLC 0 is revoked by a
 *   later round (S's view of it from its history, its empty witness taken
 *   by the permissive judge), mined; S's penalty of HTLC 0's output stood
 *   in, no preimage, 6 deep: 'timed-out'.
 * - E7: a part of a payment in parts timed out on the chain is marked
 *   failed, and the payment FAILED once no part is out.
 * - E8 (v1.1 SHOULD-2): after E1's key, restart(S): the read is
 *   'timed-out' before any header; a header later the payment stays FAILED
 *   and T1 is not logged again.
 * - E9 (5, 6): R fulfils HTLC 0 in R's round, its revoke_and_ack to S
 *   dropped (secured), or its commitment_signed too (in flight): S reads
 *   'offered'; R's exit of that round, with no HTLC output, mined: S's
 *   payment COMPLETED with the preimage of the round's intent, T2 once, no
 *   key.
 * - E10: the same with R's fail: at the commitment's h + 6 S's key,
 *   'timed-out', FAILED.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals, payInvoice } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierOf,
	carrierSat,
	outputOfValue,
	PERMISSIVE,
	profileChainWorld,
	type IProfileChainWorld
} from './helpers/asset-payments-chain';

const T1 = 'asset_htlc_timed_out_on_chain';
const T2 = 'asset_htlc_claimed_on_chain';
const COMMITMENT_SIGNED = 132;
const REVOKE_AND_ACK = 133;

interface ISent {
	hash: Buffer;
	preimage: Buffer;
	E: number;
}

/** S pays R's invoice over HTLC n (a hold unless `hold` is false). */
async function send(
	c: IProfileChainWorld,
	n: number,
	o: {
		hold?: boolean;
		amountMsat?: bigint;
		totalMsat?: bigint;
		invoice?: { paymentHash: Buffer; paymentSecret: Buffer };
	} = {}
): Promise<
	ISent & { invoice: { paymentHash: Buffer; paymentSecret: Buffer } }
> {
	const inv =
		o.invoice ??
		c.w.receiver.node.createInvoice({
			amountMsat: o.totalMsat ?? 5000n,
			description: 'chain ends 2 ' + n,
			...(o.hold !== false && { hold: true })
		});
	payInvoice(c.w, inv, {
		wireAmountMsat: carrierOf(n),
		...(o.amountMsat !== undefined && { amountMsat: o.amountMsat }),
		...(o.totalMsat !== undefined && { totalMsat: o.totalMsat })
	});
	await c.w.settle();
	const offered = c.w.sender.manager.assetPaymentsOffered(c.w.p.channelId);
	return {
		invoice: inv,
		hash: inv.paymentHash,
		preimage: internals(c.w.receiver.node).preimages.get(
			inv.paymentHash.toString('hex')
		)!,
		E: offered?.htlcs.find((h) => h.id === BigInt(n))?.cltvExpiry ?? 0
	};
}

/** S's state of its HTLC `id`, as text; T1 and T2 of its hash only. */
function stateOf(c: IProfileChainWorld, x: ISent, id = 0n): string {
	const ofHash = (action: string): number =>
		c
			.logsOf(c.S, action)
			.filter((l) => l.data.paymentHash === x.hash.toString('hex')).length;
	return [
		`key=${c.timedOut(c.S, x.hash, id)}`,
		`end=${String(
			c.w.sender.manager.assetPaymentsOfferedEnd(c.w.p.channelId, id, x.hash)
				?.end
		)}`,
		`pay=${String(c.w.sender.node.getPayment(x.hash)?.status)}`,
		`T1=${ofHash(T1)}`,
		`T2=${ofHash(T2)}`
	].join(' ');
}

describe('Routed asset payments: more chain ends of an offered HTLC of the private splice profile (#2187 Step 6a, section 13 with v1.1, E3, E6 to E10)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-ends-2-');
	let c: IProfileChainWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	for (const [g, selected] of [
		[5, true],
		[6, true],
		[6, false]
	] as const)
		it(`E3 (${g}). S's add in flight, S's secured commitment without it mined${
			selected ? '' : ', its requested exit unselectable (#2363)'
		}: nothing at h + 5; at h + 6 the key, timed-out, FAILED`, async () => {
			await withPaymentsSwitch(async () => {
				c = await profileChainWorld(s, { generation: g });
				const R = c.R;
				c.w.p.link.drop(
					(m) =>
						m.from === R &&
						(m.type === COMMITMENT_SIGNED || m.type === REVOKE_AND_ACK)
				);
				const x = await send(c, 0);
				const parent = c.exit(c.S);
				expect(
					parent.outs.some((o) => o.value === carrierSat(0)),
					'the add has no output'
				).to.equal(false);
				if (!selected)
					sinon
						.stub(
							c.store(c.S) as unknown as { selectedFinalExit(): string },
							'selectedFinalExit'
						)
						.throws(new Error('simulated exit read failure'));
				const h = await c.mine(parent);
				await c.advanceTo(h + 5);
				expect(stateOf(c, x)).to.equal(
					'key=false end=offered pay=PENDING T1=0 T2=0'
				);
				await c.advanceTo(h + 6);
				expect(stateOf(c, x)).to.equal(
					'key=true end=timed-out pay=FAILED T1=1 T2=0'
				);
			});
		});

	it("E6. R's commitment at HTLC 0's state, revoked by a later round, mined: S's penalty of HTLC 0's output stood in, no preimage, 6 deep: timed-out", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c, 0);
			const S = c.S;
			const n = c.store(S).assetSpliceUpdateHead(c.w.p.id).nextNumber - 1n;
			// A later round revokes R's commitment at n.
			await send(c, 1);
			expect(
				c.store(S).assetSpliceUpdateHead(c.w.p.id).nextNumber - 1n
			).to.equal(n + 1n);
			const revoked = Transaction.fromHex(
				assetUpdateHistory(c.store(S), c.w.p.id).states.get(n)!.members[0]
					.remoteCommitment
			);
			await c.mine(revoked, PERMISSIVE);
			const h = await c.standIn(revoked, outputOfValue(revoked, carrierSat(0)));
			await c.advanceTo(h + 5);
			expect(stateOf(c, x)).to.equal(
				'key=false end=offered pay=PENDING T1=0 T2=0'
			);
			await c.advanceTo(h + 6);
			expect(stateOf(c, x)).to.equal(
				'key=true end=timed-out pay=FAILED T1=1 T2=0'
			);
		});
	});

	it('E7. a part of a payment in parts timed out on the chain is marked failed, and the payment FAILED once no part is out', async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			// Two parts of three: R's set waits for the third (a hold takes no set).
			const first = await send(c, 0, {
				hold: false,
				amountMsat: 5000n,
				totalMsat: 15_000n
			});
			const x = await send(c, 1, {
				amountMsat: 5000n,
				totalMsat: 15_000n,
				invoice: first.invoice
			});
			const failed = (): string =>
				c!.w.sender.node
					.getAuxiliaryPaymentHtlcs(x.hash)
					.map((h) => `${h.htlcId}:${h.failed ?? false}`)
					.join(',');
			expect(failed()).to.equal('0:false,1:false');
			const parent = c.exit(c.R);
			await c.mine(parent);
			await c.advanceTo(first.E);
			const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
			await c.standIn(parent, outputOfValue(parent, carrierSat(1)));
			await c.advanceTo(h + 6);
			expect(failed()).to.equal('0:true,1:false');
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('PENDING');
			await c.advanceTo(h + 7);
			expect(failed()).to.equal('0:true,1:true');
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('FAILED');
		});
	});

	it("E8. after E1's key, restart(S): the read is timed-out before any header; a header later the payment stays FAILED and T1 is not logged again", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c, 0);
			const parent = c.exit(c.R);
			await c.mine(parent);
			await c.advanceTo(x.E);
			const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
			await c.advanceTo(h + 6);
			expect(stateOf(c, x)).to.equal(
				'key=true end=timed-out pay=FAILED T1=1 T2=0'
			);
			let before = '';
			const world = c;
			await c.restart(c.S, {
				onBuilt: (node): void => {
					before = String(
						node
							.getChannelManager()
							.assetPaymentsOfferedEnd(world.w.p.channelId, 0n, x.hash)?.end
					);
				}
			});
			expect(before).to.equal('timed-out');
			await c.advanceTo(h + 7);
			expect(stateOf(c, x)).to.equal(
				'key=true end=timed-out pay=FAILED T1=1 T2=0'
			);
		});
	});

	for (const [g, form] of [
		[5, 'secured'],
		[5, 'in flight'],
		[6, 'secured']
	] as const)
		it(`E9 (${g}, ${form}). R fulfils HTLC 0 in its round, its revocation dropped${
			form === 'in flight' ? ' and its commitment_signed' : ''
		}: S reads offered; R's exit of that round mined: S's payment COMPLETED with the round's preimage, T2 once, no key`, async () => {
			await withPaymentsSwitch(async () => {
				c = await profileChainWorld(s, { generation: g });
				const x = await send(c, 0);
				const R = c.R;
				c.w.p.link.drop(
					(m) =>
						m.from === R &&
						(m.type === REVOKE_AND_ACK ||
							(form === 'in flight' && m.type === COMMITMENT_SIGNED))
				);
				expect(c.w.receiver.node.settleHeldHtlc(x.hash)).to.equal(true);
				await c.w.settle();
				expect(stateOf(c, x)).to.equal(
					'key=false end=offered pay=PENDING T1=0 T2=0'
				);
				expect(c.store(c.S).loadPreimage(x.hash.toString('hex'))).to.equal(
					null
				);
				const parent = c.exit(R);
				expect(
					parent.outs.some((o) => o.value === carrierSat(0)),
					'no HTLC output'
				).to.equal(false);
				const h = await c.mine(parent);
				await c.advanceTo(h + 1);
				expect(stateOf(c, x)).to.equal(
					'key=false end=offered pay=COMPLETED T1=0 T2=1'
				);
				expect(c.w.sender.node.getPayment(x.hash)?.preimage).to.deep.equal(
					x.preimage
				);
				await c.advanceTo(h + 7);
				expect(stateOf(c, x)).to.equal(
					'key=false end=offered pay=COMPLETED T1=0 T2=1'
				);
			});
		});

	it("E10. R fails HTLC 0 in its round, its revocation dropped: R's exit of that round mined: at h + 6 S's key, timed-out, FAILED", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c, 0);
			const R = c.R;
			c.w.p.link.drop((m) => m.from === R && m.type === REVOKE_AND_ACK);
			expect(c.w.receiver.node.cancelHoldInvoice(x.hash)?.htlcsFailed).to.equal(
				1
			);
			await c.w.settle();
			expect(stateOf(c, x)).to.equal(
				'key=false end=offered pay=PENDING T1=0 T2=0'
			);
			const parent = c.exit(R);
			const h = await c.mine(parent);
			await c.advanceTo(h + 5);
			expect(stateOf(c, x)).to.equal(
				'key=false end=offered pay=PENDING T1=0 T2=0'
			);
			await c.advanceTo(h + 6);
			expect(stateOf(c, x)).to.equal(
				'key=true end=timed-out pay=FAILED T1=1 T2=0'
			);
		});
	});
});
