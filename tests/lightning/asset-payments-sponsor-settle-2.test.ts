/**
 * #2187 Step 6c2, contract section 10 with v1.1: the settle refusals of
 * sets and holds of parts, the renewal at a settle, the overlay as at base
 * (sections 1.2 to 1.6).
 * - G1 (a) (guard, green at base, v1.1 SHOULD-2; control A1): the switch
 *   off, the overlay (no channel of the profile), Bob's option on and his
 *   fee pool short: a payment and a hold refused as at base, with the
 *   base texts; the status read 0 times, no renewal.
 * - G5 (guard, green on the code; control A1): the same world with the
 *   switch on and the payments version read as declared: as at base; the
 *   status read 0 times.
 * - A5: a set of two parts at ready 5: failed temporary_node_failure
 *   (`fee-coins`); ready 6: settled (from #2187 Step 6c4, 5.3, the two
 *   parts on a fresh channel add the anchor child's 2). The contract's hold of two parts is
 *   not built: a hold never collects asset parts (assetSetPartRefusal's
 *   'hold'), so a hold has one part of the profile at most (A4).
 * - A6 (v1.1 MUST-3): the renewal once, before the fulfil, on a payment's
 *   settle, a hold's settle and a set's settle, each after the decision
 *   record exists; with blockRenewalRan false a settle makes no renewal,
 *   and the start's block renewal then renews once.
 * - A7 (guard, green at base, v1.1 NIT-8; its mutant: a decided HTLC
 *   refused): HTLC 0 decided with its fulfil refused, then ready 0 and the
 *   option on: the block's re-drive admits its fulfil; never failed back.
 * - A8: the real wallet, coins 50,000, 40,000, 30,000 and 20,000 (two
 *   more for Step 6c4's anchor child): pay 0 taken and four coins kept
 *   before any block; pay 1 refused (6 > 4); 10,000 and 8,000 funded and a
 *   block: pay 2 taken.
 * - A9 (diff review MUST-1): the real wallet, six coins (two more for
 *   #2187 Step 6c4's anchor child). HTLC 0 decided (its fulfil refused), 4
 *   kept (its claim's 2 and the anchor child's 2); HTLC 1's check reads the
 *   channel at 4, HTLC 1 is decided, and the channel's read faults from its
 *   renewal on: needed 6 and kept 6 (the last good count plus the 2 taken
 *   since; the child's coins already counted), the truth 6 once the read is
 *   back, and 6 again on a fault after that good read. Its hold and set
 *   forms read the count at the settle's renewal with the read faulting:
 *   6 each (the hold's last good 4 and its 2; the set's last good 0, its 4
 *   and the anchor child's 2, Step 6c4's SHOULD-5).
 * - A9 whole (diff review recheck R-1): as A9, the whole read (the
 *   openings) faulting from the renewal on: needed 6 and kept 6, each
 *   channel's last good read with the coins taken since, not the last
 *   answer alone (4). Then (R-a) the last good count and the coins of a
 *   channel gone from the openings are dropped at the next good whole
 *   read: a whole fault after it reads 6, not 8 or 10.
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	internals,
	peerAdd,
	profileNodeWorld,
	recordLogs,
	type ILogged,
	type IProfileNodeWorld
} from './helpers/asset-payments-node';
import { pay } from './helpers/asset-payments-sponsor';
import {
	heldWorld,
	kept,
	status,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	OVERLAY_T1,
	OVERLAY_T2,
	T1,
	TEMPORARY_NODE_FAILURE,
	declined,
	option,
	readyAt,
	renewals,
	renewsOf,
	statusReads
} from './helpers/asset-payments-refusals';
import {
	assetChainWorld,
	holdUnits,
	payUnits,
	type IAssetChainPair
} from './helpers/auxiliary-on-chain';
import { FixedOutputFeeError } from '../../src/lightning/wallet/fixed-output-fees';
import { computeSharedSecrets } from '../../src/lightning/onion/sphinx-crypto';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';
import type { LightningNode } from '../../src/lightning/node/lightning-node';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const hex = (b: Buffer): string => b.toString('hex');
const statusOf = (node: LightningNode, hash: Buffer): string | undefined =>
	internals(node).payments.get(hex(hash))?.status;
/** The node's COMPLETED incoming records, as a count. */
const completed = (node: LightningNode): string =>
	'completed=' +
	[...internals(node).payments.values()].filter(
		(p) => p.status === 'COMPLETED' && p.direction === 'INCOMING'
	).length;
/** What settleHeldHtlc does: "true", "false" or the error's code and text. */
function settleOf(
	node: LightningNode,
	hash: Buffer,
	preimage?: Buffer
): string {
	try {
		return String(node.settleHeldHtlc(hash, preimage));
	} catch (e) {
		return e instanceof FixedOutputFeeError
			? `${e.code} ${e.remedy} ${e.message}`
			: (e as Error).message;
	}
}

/** The reasons of the asset_set_not_settled logs. */
const setReasons = (logs: ILogged[]): string[] =>
	logs
		.filter((l) => l.action === 'asset_set_not_settled')
		.map((l) => String(l.data.reason));
/** Section 18's node world that takes parts, valued at the onion's amount. */
const partsWorld = (): Promise<IProfileNodeWorld> =>
	profileNodeWorld(s0, {
		generation: 5,
		verifyAtBuild: true,
		auxiliary: {
			receiveInParts: true,
			valueIncomingHtlc: (x: Record<string, unknown>): bigint =>
				(x.hopPayload as { amountToForwardMsat: bigint }).amountToForwardMsat
		}
	});
/** Two parts of 2,500 msat of `inv` from the peer. */
async function parts(
	w: IProfileNodeWorld,
	inv: { paymentHash: Buffer; paymentSecret: Buffer }
): Promise<void> {
	for (let k = 0; k < 2; k++) {
		expect(
			peerAdd(w, {
				hash: inv.paymentHash,
				secret: inv.paymentSecret,
				amountMsat: 2_500n,
				totalMsat: 5_000n
			}).ok
		).to.equal(true);
		await w.settle();
	}
	await w.settle();
}
/** The failures the peer manager is delivered, under peerAdd's session key (as asset-payments-receive-sets.test.ts reads them). */
function peerFailures(w: IProfileNodeWorld): string[] {
	const into: string[] = [];
	const nodeKey = Buffer.from(w.p.nodeIds[w.N], 'hex');
	(
		w.peer as unknown as {
			on(e: string, f: (...a: unknown[]) => void): void;
		}
	).on('htlc:failed', (_c, id, reason, code): void => {
		if (code !== undefined) {
			into.push(`malformed ${String(id)} ${String(code)}`);
			return;
		}
		const read = decryptFailureMessage(
			computeSharedSecrets(Buffer.alloc(32, 0x42), [nodeKey]).sharedSecrets,
			reason as Buffer
		);
		into.push(`failed ${String(id)} ${String(read?.failure.failureCode)}`);
	});
	return into;
}
const s0 = scratch('asset-payments-sponsor-settle-2-');

describe('Routed asset payments: the settle refusals of sets and holds, the renewal and the overlay (#2187 Step 6c2, section 10 with v1.1, G1 (a), G5, A5 to A8)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = s0;
	const world = assetChainWorld();
	let c: IHeldWorld | undefined;
	let n: IProfileNodeWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		n?.close();
		n = undefined;
		world.dispose();
		s.release();
	});

	/** The overlay pair of auxiliary-fee-preparation.test.ts: Bob forwards and asks for the option. */
	const overlay = async (tag: string): Promise<IAssetChainPair> => {
		const valueIncomingHtlc = (x: { auxiliaryAmount?: bigint }): bigint =>
			(x.auxiliaryAmount ?? 0n) * 1000n;
		const pair = await world.open(tag, {
			realInit: true,
			feeWallet: { alice: true, bob: true },
			hooks: {
				alice: { valueIncomingHtlc, allowLegacyHtlcSignatures: undefined },
				bob: {
					valueIncomingHtlc,
					allowLegacyHtlcSignatures: undefined,
					prepareForward: (): undefined => undefined,
					requireFeeCoinsToSettle: true
				}
			}
		});
		for (const wallet of [pair.wallets.alice!, pair.wallets.bob!])
			for (let i = 0; i < 3; i++) wallet.fund(200_000);
		return pair;
	};
	/** The overlay's settles as at base: a payment and a hold refused while the pool is short. */
	const overlayAsAtBase = async (pair: IAssetChainPair): Promise<void> => {
		const bob = pair.bob.node;
		const reads = statusReads(bob);
		const reasons = declined(bob, 'asset_settle_declined');
		const order = renewals(bob);
		let refused: string | undefined;
		try {
			await payUnits(pair, 1000n);
		} catch (e) {
			refused = (e as Error).message;
		}
		expect(refused, 'the payment failed').to.include('FAILED');
		expect(reasons).to.deep.equal([OVERLAY_T1]);
		const held = await holdUnits(pair, 1000n, 'overlay-hold');
		expect(settleOf(bob, held.paymentHash, held.preimage)).to.equal(
			`FEE_COINS_SHORT wait ${OVERLAY_T2}`
		);
		expect(reads.count).to.equal(0);
		expect(renewsOf(order)).to.deep.equal([]);
	};

	it('G1 (a) (guard, green at base; control A1). the switch off, the overlay, the option on and the pool short: a payment and a hold refused with the base texts; the status read 0 times, no renewal', async () => {
		await overlayAsAtBase(await overlay('sponsor-settle-g1a'));
	});

	it('G5 (guard; control A1). the switch on with the payments version read as declared, the overlay: as at base; the status read 0 times', async () => {
		await withPaymentsSwitch(async () => {
			const pair = await overlay('sponsor-settle-g5');
			(pair.bob.node as Any).profilePaymentsOn = (): boolean => true;
			await overlayAsAtBase(pair);
		});
	});

	it('A5. a set of two parts at ready 5: failed temporary_node_failure (fee-coins), no record; at ready 6 settled', async () => {
		await withPaymentsSwitch(async () => {
			n = await partsWorld();
			const node = n.node;
			option(node, true);
			const logs: ILogged[] = [];
			recordLogs(node, logs);
			const failures = peerFailures(n);
			// A set of two parts. (A hold of asset parts is never collected,
			// assetSetPartRefusal's 'hold', so a hold has one part at most.)
			// #2187 Step 6c4 (5.3): the two parts on a fresh channel add its
			// anchor child's 2, so the threshold is 6.
			readyAt(node, 5);
			const set = node.createInvoice({
				amountMsat: 5_000n,
				description: 'a5 set'
			});
			await parts(n, set);
			expect(setReasons(logs)).to.deep.equal(['fee-coins']);
			expect(statusOf(node, set.paymentHash)).to.not.equal('COMPLETED');
			expect(failures).to.deep.equal([
				`failed 0 ${TEMPORARY_NODE_FAILURE}`,
				`failed 1 ${TEMPORARY_NODE_FAILURE}`
			]);
			readyAt(node, 6);
			const again = node.createInvoice({
				amountMsat: 5_000n,
				description: 'a5 set 2'
			});
			await parts(n, again);
			expect(setReasons(logs)).to.deep.equal(['fee-coins']);
			expect(statusOf(node, again.paymentHash)).to.equal('COMPLETED');
		});
	});

	it("A6 (v1.1 MUST-3). the renewal once, before the fulfil, after the decision record, on a payment's, a hold's and a set's settle; before the start's first block renewal none, and that renewal renews once", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000, 40_000] } });
			const node = c.node(c.R);
			option(node, false);
			const order = renewals(node, () => completed(node));
			await pay(c, 0);
			await turns();
			expect(order).to.deep.equal(['renew completed=1', 'fulfil 0']);
			const { hash } = await pay(c, 1, true);
			order.length = 0;
			expect(node.settleHeldHtlc(hash)).to.equal(true);
			await turns();
			expect(order).to.deep.equal(['renew completed=2', 'fulfil 1']);
			// Before the start's first block renewal (6c1's R2a): none.
			(node as Any).blockRenewalRan = false;
			order.length = 0;
			await pay(c, 2);
			await turns();
			expect(order).to.deep.equal(['fulfil 2']);
			(node as Any).retryPendingFundingBroadcasts();
			await turns();
			expect(renewsOf(order)).to.deep.equal(['renew completed=3']);
			c.close();
			c = undefined;
			// A set's settle.
			n = await partsWorld();
			const r = n.node;
			const setOrder = renewals(r, () => completed(r));
			const set = r.createInvoice({
				amountMsat: 5_000n,
				description: 'a6 set'
			});
			await parts(n, set);
			expect(statusOf(r, set.paymentHash)).to.equal('COMPLETED');
			expect(setOrder).to.deep.equal([
				'renew completed=1',
				'fulfil 0',
				'fulfil 1'
			]);
		});
	});

	it('A7 (guard, green at base; its mutant: a decided HTLC refused). HTLC 0 decided with its fulfil refused, then ready 0 and the option on: the block re-drive admits its fulfil; never failed back', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5 });
			const node = c.node(c.R);
			const lift = c.refuseFulfils(c.R);
			const { hash } = await pay(c, 0);
			expect(statusOf(node, hash)).to.equal('COMPLETED');
			readyAt(node, 0);
			option(node, true);
			const reasons = declined(node, 'asset_settle_declined');
			lift();
			await c.advanceTo(c.book.tip + 1);
			await c.w.settle();
			expect(c.w.sender.node.getPayment(hash)?.status).to.equal('COMPLETED');
			expect(reasons).to.deep.equal([]);
		});
	});

	it('A8. the real wallet, coins 50,000, 40,000, 30,000 and 20,000: pay 0 taken and four coins kept before any block; pay 1 refused (6 > 4); 10,000 and 8,000 funded and a block: pay 2 taken', async () => {
		await withPaymentsSwitch(async () => {
			// #2187 Step 6c4 (5.3): two more coins for HTLC 0's anchor child.
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000, 30_000, 20_000] }
			});
			const R = c.R;
			const node = c.node(R);
			option(node, true);
			c.refuseFulfils(R);
			const reasons = declined(node, 'asset_settle_declined');
			expect(kept(c, R).size).to.equal(0);
			const zero = await pay(c, 0);
			await turns();
			expect(statusOf(node, zero.hash)).to.equal('COMPLETED');
			expect(kept(c, R).size, 'kept before any block').to.equal(4);
			const one = await pay(c, 1);
			expect(reasons).to.deep.equal([T1]);
			expect(statusOf(node, one.hash)).to.not.equal('COMPLETED');
			c.fund(R, 10_000);
			c.fund(R, 8_000);
			await c.advanceTo(c.book.tip + 1);
			const two = await pay(c, 2);
			expect(reasons).to.deep.equal([T1]);
			expect(statusOf(node, two.hash)).to.equal('COMPLETED');
		});
	});

	it('A9 (diff review MUST-1). HTLC 1 taken, then the channel read faults from its renewal on: needed 6 and kept 6, the last good count plus the 2 taken since', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				// #2187 Step 6c4 (5.3): two more coins for HTLC 0's anchor child.
				coins: { R: [50_000, 40_000, 30_000, 20_000, 10_000, 8_000] }
			});
			const R = c.R;
			const node = c.node(R) as Any;
			option(c.node(R), true);
			c.refuseFulfils(R);
			await pay(c, 0);
			await turns();
			expect(kept(c, R).size, 'kept for HTLC 0').to.equal(4);
			let faulty = false;
			const count = node.sponsorChannelCount.bind(node);
			node.sponsorChannelCount = (...a: unknown[]): number => {
				if (faulty) throw new Error('test: the channel read fails');
				return count(...a);
			};
			const renew = node.renewSponsorCoins.bind(node);
			node.renewSponsorCoins = (id: Buffer): void => {
				faulty = true;
				renew(id);
			};
			await pay(c, 1);
			await turns();
			const read = `needed ${status(c, R).needed} kept ${kept(c, R).size}`;
			faulty = false;
			const truth = status(c, R).needed;
			console.log(
				'      A9: while the read faults ' + read + ', the truth ' + truth
			);
			expect(truth, 'the truth').to.equal(6);
			expect(read, 'while the read faults').to.equal('needed 6 kept 6');
			// A good read reads the taken coins itself and forgets them: a
			// fault after it counts its last good 6 alone (a round 3 pin).
			faulty = true;
			expect(status(c, R).needed, 'a fault after a good read').to.equal(6);
			faulty = false;
		});
	});

	it('A9 whole (diff review recheck R-1). HTLC 1 taken, then the whole read faults from its renewal on: needed 6 and kept 6', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				// #2187 Step 6c4 (5.3): two more coins for HTLC 0's anchor child.
				coins: { R: [50_000, 40_000, 30_000, 20_000, 10_000, 8_000] }
			});
			const R = c.R;
			const node = c.node(R) as Any;
			option(c.node(R), true);
			c.refuseFulfils(R);
			await pay(c, 0);
			await turns();
			expect(kept(c, R).size, 'kept for HTLC 0').to.equal(4);
			let faulty = false;
			const store = node.channelManager['config'].finalOpening.storage;
			const load = store.loadFinalDaemonOpenings.bind(store);
			// Only the sponsor count's whole read fails.
			store.loadFinalDaemonOpenings = (): unknown => {
				if (faulty && (new Error().stack ?? '').includes('sponsorCount'))
					throw new Error('test: the openings read fails');
				return load();
			};
			const renew = node.renewSponsorCoins.bind(node);
			node.renewSponsorCoins = (id: Buffer): void => {
				faulty = true;
				renew(id);
			};
			await pay(c, 1);
			await turns();
			const read = `needed ${status(c, R).needed} kept ${kept(c, R).size}`;
			// Diff review recheck R-a: the last good count and the coins of a
			// channel gone from the openings are dropped at the next good
			// whole read, so a whole fault after it counts the last good 4
			// alone.
			const gone = 'ff'.repeat(32);
			node.sponsorTakenSince.set(gone, 2);
			node.sponsorChannels.set(gone, { count: 2, held: new Set<string>() });
			faulty = false;
			expect(status(c, R).needed, 'the truth').to.equal(6);
			expect(node.sponsorTakenSince.has(gone), 'gone dropped').to.equal(false);
			expect(node.sponsorChannels.has(gone), 'gone read dropped').to.equal(
				false
			);
			faulty = true;
			expect(status(c, R).needed, 'a whole fault after it').to.equal(6);
			faulty = false;
			expect(read, 'while the whole read faults').to.equal('needed 6 kept 6');
		});
	});

	/** The node's count at its next renewal, with the channel's read faulting, and the renewal then made. */
	const neededAtRenewal = (node: Any): { needed?: number } => {
		const at: { needed?: number } = {};
		let faulty = false;
		const count = node.sponsorChannelCount.bind(node);
		node.sponsorChannelCount = (...a: unknown[]): number => {
			if (faulty) throw new Error('test: the channel read fails');
			return count(...a);
		};
		const renew = node.renewSponsorCoins.bind(node);
		node.renewSponsorCoins = (id: Buffer): void => {
			faulty = true;
			at.needed = node.getFinalSponsorStatus().needed;
			faulty = false;
			renew(id);
		};
		return at;
	};

	it("A9 hold (diff review MUST-1, a round 3 pin). HTLC 0 decided, HTLC 1 held: at the hold's settle the channel's read faulting counts 6, its last good 4 and the 2 taken", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5 });
			const R = c.R;
			const node = c.node(R) as Any;
			option(c.node(R), true);
			readyAt(c.node(R), 100);
			c.refuseFulfils(R);
			await pay(c, 0);
			const { hash } = await pay(c, 1, true);
			const at = neededAtRenewal(node);
			expect(c.node(R).settleHeldHtlc(hash)).to.equal(true);
			// #2187 Step 6c4: its last good count holds HTLC 0's anchor child.
			expect(at.needed).to.equal(6);
		});
	});

	it("A9 set (diff review MUST-1, a round 3 pin). a set of two parts: at its settle the channel read faulting counts 6, its last good 0, the 4 taken and the anchor child's 2", async () => {
		await withPaymentsSwitch(async () => {
			n = await partsWorld();
			option(n.node, true);
			const at = neededAtRenewal(n.node as Any);
			const set = n.node.createInvoice({
				amountMsat: 5_000n,
				description: 'a9 set'
			});
			await parts(n, set);
			expect(statusOf(n.node, set.paymentHash)).to.equal('COMPLETED');
			// #2187 Step 6c4 (5.3, v1.1 SHOULD-5): the fault adds the child's 2.
			expect(at.needed).to.equal(6);
		});
	});
});
