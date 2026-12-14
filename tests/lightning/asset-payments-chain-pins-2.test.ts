/**
 * #2187 Step 6a: more pins of the mutation check's survivors (the worker's
 * mutants-<head>.log names each), on 4b's node pair and the test chain
 * (helpers/asset-payments-chain.ts). S pays R.
 *
 * - K7 (v1.1 SHOULD-2): after R's stand-in claim with the preimage, a
 *   second report of the same claim logs no second T2.
 * - K8 (v1.1 MUST-2): the claimed hook commits the preimage first: with
 *   that commit refused, no T2 is logged.
 * - K9: the claimed hook reads the switch itself: a report with the switch
 *   off (one that crosses the switch turned off between the build and the
 *   spend's lookup) commits nothing and logs no T2.
 * - K10 (v1.1 SHOULD-1): the deadline arm's exit is forceClose's final
 *   branch: the final transport forgets the channel.
 * - K11: the read is 'timed-out' only for an add still offered: an
 *   htlc-timeout key beside a fulfilled HTLC leaves it 'fulfilled'.
 * - K12 (section 4.2): S's commitment without S's in-flight add, in the
 *   mempool only, never ends the add, at any tip.
 * - K13 (section 4.2): the absent report's read throwing is contained: the
 *   builder reports nothing and still builds its claims.
 * - K14 (v1.1 MUST-1): a round whose peer commitment S kept but never
 *   signed (the signing throws) is no state above the acknowledged one:
 *   with R's acknowledged commitment mined, S's add in it is not ended
 *   absent at 6 deep.
 * - D1 (diff review MUST-1): the same add with R's acknowledged commitment
 *   mined and no exit of S: at the next block S's transport closes it never
 *   offered, as an exit does, and the payment is FAILED; no key, no T1.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import { AssetSpliceUpdateBatch } from '../../src/lightning/channel/asset-splice-update-batch';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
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
	profileChainWorld,
	refuseFulfilsOf,
	type IProfileChainWorld
} from './helpers/asset-payments-chain';

const T1 = 'asset_htlc_timed_out_on_chain';
const T2 = 'asset_htlc_claimed_on_chain';
const COMMITMENT_SIGNED = 132;
const REVOKE_AND_ACK = 133;

type Hook = (...a: unknown[]) => unknown;

interface ISent {
	hash: Buffer;
	preimage: Buffer;
	E: number;
}

/** S pays R's invoice (a hold unless `hold` is false) over HTLC 0. */
async function send(c: IProfileChainWorld, hold = true): Promise<ISent> {
	const inv = c.w.receiver.node.createInvoice({
		amountMsat: 5000n,
		description: 'chain pins 2',
		...(hold && { hold: true })
	});
	payInvoice(c.w, inv, { wireAmountMsat: carrierOf(0) });
	await c.w.settle();
	return {
		hash: inv.paymentHash,
		preimage: internals(c.w.receiver.node).preimages.get(
			inv.paymentHash.toString('hex')
		)!,
		E:
			c.w.sender.manager
				.assetPaymentsOffered(c.w.p.channelId)
				?.htlcs.find((h) => h.id === 0n)?.cltvExpiry ?? 0
	};
}

/** R's commitment mined and R's stand-in claim of HTLC 0 with the preimage: its height. */
async function claimed(c: IProfileChainWorld, x: ISent): Promise<number> {
	const parent = c.exit(c.R);
	await c.mine(parent);
	return c.standIn(parent, outputOfValue(parent, carrierSat(0)), {
		preimage: x.preimage
	});
}

const own = (o: unknown): Record<string, Hook> =>
	o as unknown as Record<string, Hook>;

describe('Routed asset payments: more pins of the Step 6a chain arms (#2187 Step 6a, K7 to K14)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-pins-2-');
	let c: IProfileChainWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	// E25 (T2 at every report).
	it("K7. R's stand-in claim reported again: T2 stays at one", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c);
			const h = await claimed(c, x);
			await c.advanceTo(h + 1);
			expect(c.logsOf(c.S, T2)).to.have.length(1);
			own(c.w.sender.node).finalAssetClaimed.call(
				c.w.sender.node,
				c.w.p.channelId,
				x.hash,
				0n,
				x.preimage
			);
			expect(c.logsOf(c.S, T2)).to.have.length(1);
		});
	});

	// E26 (the claimed hook without its commit).
	it("K8. the claimed hook's commit of the preimage refused: asked once, no T2", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c);
			const node = own(c.w.sender.node);
			const commit = node.commitMutations.bind(c.w.sender.node);
			const asked: string[] = [];
			node.commitMutations = (...a: unknown[]): unknown => {
				if (a[0] !== 'final asset HTLC claimed') return commit(...a);
				asked.push(
					(a[1] as { type: string; paymentHash: string }[])
						.map((m) => m.type + ' ' + m.paymentHash)
						.join(',')
				);
				return false;
			};
			const h = await claimed(c, x);
			await c.advanceTo(h + 1);
			expect(asked).to.deep.equal([
				'payment_preimage ' + x.hash.toString('hex')
			]);
			expect(c.logsOf(c.S, T2)).to.deep.equal([]);
		});
	});

	// G5 (the claimed hook's switch read dropped).
	it('K9. the claimed hook called with the switch off commits nothing and logs no T2', async () => {
		let x: ISent | undefined;
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			x = await send(c);
		});
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			expect(paymentsSwitch().enabled).to.equal(false);
			const node = own(c!.w.sender.node);
			const commit = node.commitMutations.bind(c!.w.sender.node);
			const labels: string[] = [];
			node.commitMutations = (...a: unknown[]): unknown => {
				labels.push(String(a[0]));
				return commit(...a);
			};
			node.finalAssetClaimed.call(
				c!.w.sender.node,
				c!.w.p.channelId,
				x!.hash,
				0n,
				x!.preimage
			);
			expect(labels).to.deep.equal([]);
			expect(c!.logsOf(c!.S, T2)).to.deep.equal([]);
		});
	});

	// X16 (the arm's exit bypasses forceClose's final branch).
	it("K10. R's deadline exit at E - 18 is forceClose's final branch: the final transport forgets the channel", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			refuseFulfilsOf(c.w, c.R);
			const x = await send(c, false);
			expect(c.w.receiver.node.getPayment(x.hash)?.status).to.equal(
				'COMPLETED'
			);
			const transport = (
				c.w.receiver.manager as unknown as {
					finalTransport: { connections: Map<string, unknown> };
				}
			).finalTransport;
			await c.advanceTo(x.E - 19);
			expect(c.exitOf(c.R)).to.equal(undefined);
			expect(transport.connections.has(c.w.p.id)).to.equal(true);
			await c.advanceTo(x.E - 18);
			expect(c.exitOf(c.R)).to.not.equal(undefined);
			expect(transport.connections.has(c.w.p.id)).to.equal(false);
		});
	});

	// E28 (the timed-out read over any end).
	it("K11. an htlc-timeout key beside a fulfilled HTLC: S's read stays fulfilled", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await send(c, false);
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('COMPLETED');
			const read = (): string | undefined =>
				c!.w.sender.manager.assetPaymentsOfferedEnd(
					c!.w.p.channelId,
					0n,
					x.hash
				)?.end;
			expect(read()).to.equal('fulfilled');
			expect(
				c.store(c.S).finalHtlcTimedOut(c.w.p.id, x.hash, 0n, true)
			).to.equal(true);
			expect(c.timedOut(c.S, x.hash, 0n)).to.equal(true);
			expect(read()).to.equal('fulfilled');
		});
	});

	// E10 (the absent arm for a commitment in the mempool).
	it("K12. S's commitment without its in-flight add, in the mempool only: no key and the payment PENDING at any tip", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const R = c.R;
			c.w.p.link.drop(
				(m) =>
					m.from === R &&
					(m.type === COMMITMENT_SIGNED || m.type === REVOKE_AND_ACK)
			);
			const x = await send(c);
			const parent: Transaction = c.exit(c.S);
			expect(parent.outs.some((o) => o.value === carrierSat(0))).to.equal(
				false
			);
			c.book.admit(parent);
			const tip = c.book.tip;
			for (const h of [tip + 1, tip + 6, tip + 50]) {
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
			expect(c.timedOut(c.S, x.hash, 0n)).to.equal(false);
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('PENDING');
			expect(
				c.w.sender.manager.assetPaymentsOfferedEnd(c.w.p.channelId, 0n, x.hash)
					?.end
			).to.equal('offered');
		});
	});

	// E19 (a throwing absent report not contained).
	it("K13. the absent report's read throwing: nothing reported, S's claims still built", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const R = c.R;
			c.w.p.link.drop(
				(m) =>
					m.from === R &&
					(m.type === COMMITMENT_SIGNED || m.type === REVOKE_AND_ACK)
			);
			await send(c);
			const parent = c.exit(c.S);
			const build = (): { claims: number; reported: string[] } => {
				const reported: string[] = [];
				const claims = c!.claimsOf(c!.S, parent, 1, (_hash, htlcId) => {
					reported.push(String(htlcId));
				}).length;
				return { claims, reported };
			};
			const control = build();
			expect(control.reported).to.deep.equal(['0']);
			expect(control.claims).to.be.greaterThan(0);
			const store = own(c.store(c.S));
			const load = store.loadPreimage;
			store.loadPreimage = (): never => {
				throw new Error('test: preimage read down');
			};
			let down: { claims: number; reported: string[] };
			try {
				down = build();
			} finally {
				store.loadPreimage = load;
			}
			expect(down).to.deep.equal({ claims: control.claims, reported: [] });
		});
	});

	// E16 (the in-flight state above taken before this side signed it).
	it("K14. S's add in a round S kept the peer's commitment of but never signed: R's acknowledged commitment mined, no key and no T1 at 6 deep", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const S = c.S;
			// Each side's signing of the peer's commitments throws during the
			// send: the peer's commitment is kept (peer-exits), never signed.
			const proto = AssetSpliceUpdateBatch.prototype as unknown as Record<
				string,
				Hook
			>;
			const sign = proto.commitments;
			let refused = 0;
			proto.commitments = (): never => {
				refused++;
				throw new Error('test: no signature');
			};
			let x: ISent;
			try {
				x = await send(c);
			} finally {
				proto.commitments = sign;
			}
			expect(refused).to.be.greaterThan(0);
			const history = assetUpdateHistory(c.store(S), c.w.p.id);
			const above = c.store(S).assetSpliceUpdateHead(c.w.p.id).nextNumber;
			expect(
				[`${above}/peer-exits`, `${above}/local-commits`].map((k) =>
					history.stages.has(k)
				)
			).to.deep.equal([true, false]);
			// R's acknowledged commitment, without the add, mined: S requested
			// no exit, so no exit close ended the add first.
			const parent = c.exit(c.R);
			expect(parent.outs.some((o) => o.value === carrierSat(0))).to.equal(
				false
			);
			const h = await c.mine(parent);
			await c.advanceTo(h + 7);
			expect(c.exitOf(S)).to.equal(undefined);
			expect(c.timedOut(S, x.hash, 0n)).to.equal(false);
			expect(c.logsOf(S, T1)).to.deep.equal([]);
		});
	});

	it("D1. S's add in a round S never signed, R's acknowledged commitment mined with no exit of S: at the next block the add is closed and the payment FAILED", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const S = c.S;
			const proto = AssetSpliceUpdateBatch.prototype as unknown as Record<
				string,
				Hook
			>;
			const sign = proto.commitments;
			proto.commitments = (): never => {
				throw new Error('test: no signature');
			};
			let x: ISent;
			try {
				x = await send(c);
			} finally {
				proto.commitments = sign;
			}
			const parent = c.exit(c.R);
			const h = await c.mine(parent);
			await c.advanceTo(h + 1);
			expect(c.exitOf(S)).to.equal(undefined);
			expect(
				c.manager(S).assetPaymentsOfferedEnd(c.w.p.channelId, 0n, x.hash)?.end
			).to.equal('closed');
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('FAILED');
			expect(c.timedOut(S, x.hash, 0n)).to.equal(false);
			expect(c.logsOf(S, T1)).to.deep.equal([]);
		});
	});
});
