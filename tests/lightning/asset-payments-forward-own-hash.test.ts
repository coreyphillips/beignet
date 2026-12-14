/**
 * #2187 Before Step 6, the ends PR, contract sections 2 and 7 with v1.1: an
 * outgoing leg's end is written only for the forward's own hash, by its
 * channel's read, for a forward from C over ch1 through B toward ch2, a
 * second channel of the private splice profile to D
 * (helpers/asset-payments-forward-across.ts).
 *
 * - H1: D holds the add over ch2 and B learns another hash's preimage on
 *   the chain: no end is told, no outgoing read is made (the hash gate
 *   returns first), the link stays and C is neither fulfilled nor failed.
 *   D fails: C reads origin 1 code 8194, each leg ends failed once, and no
 *   history row is written.
 * - H2 (5b2's S3 flow): B holds the hash's preimage, committed, when D
 *   fails: the fail is deferred; the next block tells outgoing failed once
 *   before C's fulfil is admitted, and C is fulfilled once; incoming
 *   fulfilled at the following block; no history row.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { sha256 } from '../../src/lightning/crypto/provider';
import { RecoveryCriticality } from '../../src/lightning/recovery/types';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals, receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { cRowOf, orderOf } from './helpers/asset-payments-forward';
import {
	acrossWorld,
	endsText,
	hex8,
	logsOf,
	type IAcrossWorld
} from './helpers/asset-payments-forward-across';
import { member } from './helpers/final-forward-world';

const PAYEE_FAILURE = 0x2000 | 2;
const hex = (b: Buffer): string => b.toString('hex');

/** Count B's manager's reads of an offered HTLC's end. */
function offeredEndReads(w: IAcrossWorld): { n: number; stop(): void } {
	const m = w.B.manager as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const own = Object.prototype.hasOwnProperty.call(
		m,
		'assetPaymentsOfferedEnd'
	);
	const before = m.assetPaymentsOfferedEnd;
	const read = before.bind(w.B.manager);
	const count = {
		n: 0,
		stop(): void {
			if (own) m.assetPaymentsOfferedEnd = before;
			else delete m.assetPaymentsOfferedEnd;
		}
	};
	m.assetPaymentsOfferedEnd = (...a: unknown[]): unknown => {
		count.n++;
		return read(...a);
	};
	return count;
}

/** B learns `preimage` on the chain, as its chain watcher reports a claim. */
function learnOnChain(w: IAcrossWorld, preimage: Buffer): void {
	member<(hash: Buffer, preimage: Buffer) => void>(
		w.B.node,
		'handleOnChainPreimageLearned'
	)(sha256(preimage), preimage);
}

/** B holds the hash's preimage, committed (5b2's S3). */
function holdPreimage(w: IAcrossWorld, hash: Buffer, preimage: Buffer): void {
	const node = internals(w.B.node);
	expect(
		node.commitMutations(
			'test preimage',
			[{ type: 'payment_preimage', paymentHash: hex(hash), preimage }],
			RecoveryCriticality.SafetyCritical
		)
	).to.equal(true);
	node.preimages.set(hex(hash), preimage);
}

describe("Routed asset payments: an outgoing leg's end only for the forward's own hash, between two channels of the private splice profile (#2187 Before Step 6, the ends PR, sections 2 and 7 with v1.1, H1, H2)", function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-own-hash-');
	afterEach(() => s.release());

	it("H1. D holds the add over ch2 and B learns another hash's preimage on the chain: no end told and no outgoing read, out.ended absent, the link kept, C neither fulfilled nor failed; D fails: C reads origin 1 code 8194, outgoing failed (ch2) and incoming failed (ch1) once each, no history row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage: preimageOf(61) });
			await w.settle();
			expect(receivedOf(w.second.D, ch2, k)).to.not.equal(undefined);
			const reads = offeredEndReads(w);
			learnOnChain(w, preimageOf(62));
			await w.settle();
			reads.stop();
			expect(reads.n).to.equal(0);
			expect(endsText(w)).to.deep.equal([]);
			expect(cRowOf(w, add.id)?.out?.ended).to.equal(undefined);
			expect(w.links()).to.deep.equal([
				`offered-${k} <- ${hex8(ch1)}:${add.id}`
			]);
			expect(w.cFulfilled).to.deep.equal([]);
			expect(w.cFailed).to.deep.equal([]);
			expect(w.second.fail(k).ok).to.equal(true);
			await w.settle();
			await w.block();
			expect(w.cFailed).to.deep.equal([
				`${add.id} origin 1 code ${PAYEE_FAILURE}`
			]);
			expect(w.cFulfilled).to.deep.equal([]);
			expect(endsText(w).sort()).to.deep.equal([
				`incoming failed ${hex8(ch1)}`,
				`outgoing failed ${hex8(ch2)}`
			]);
			expect(w.history()).to.deep.equal([]);
			w.close();
		});
	});

	it("H2 (5b2's S3 flow). B holds the hash's preimage, committed, when D fails: forward_fail_deferred; the next block tells outgoing failed (ch2) once, before C's fulfil is admitted, and fulfils C once, never failed; incoming fulfilled (ch1) once at C's fulfil round (7c); no history row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const preimage = preimageOf(81);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			expect(receivedOf(w.second.D, ch2, k)).to.not.equal(undefined);
			holdPreimage(w, add.hash, preimage);
			const order = orderOf(w);
			// The host's ends, in the same order as B's writes.
			const hooks = (
				w.B.node as unknown as {
					auxiliaryChannels: Record<
						string,
						(e: Record<string, unknown>) => void
					>;
				}
			).auxiliaryChannels;
			const hook = hooks.onForwardLegResolved;
			hooks.onForwardLegResolved = (e: Record<string, unknown>): void => {
				order.push(`told ${String(e.leg)} ${String(e.outcome)}`);
				hook(e);
			};
			const deferred = logsOf(w, 'forward_fail_deferred').length;
			expect(w.second.fail(k).ok).to.equal(true);
			await w.settle();
			expect(logsOf(w, 'forward_fail_deferred').length - deferred).to.equal(1);
			expect(endsText(w)).to.deep.equal([]);
			expect(w.cFulfilled).to.deep.equal([]);
			expect(w.cFailed).to.deep.equal([]);
			await w.block();
			// The incoming end at C's fulfil round, in that block's settle
			// (#2187 Step 7, 7c, section 3).
			expect(endsText(w)).to.deep.equal([
				`outgoing failed ${hex8(ch2)}`,
				`incoming fulfilled ${hex8(ch1)}`
			]);
			const told = order.indexOf('told outgoing failed');
			const admitted = order.indexOf(`outbox fulfill ${add.id}`);
			expect(told, JSON.stringify(order)).to.be.at.least(0);
			expect(admitted, JSON.stringify(order)).to.be.greaterThan(told);
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.cFailed).to.deep.equal([]);
			await w.block();
			expect(endsText(w)).to.deep.equal([
				`outgoing failed ${hex8(ch2)}`,
				`incoming fulfilled ${hex8(ch1)}`
			]);
			expect(w.cFulfilled.length).to.equal(1);
			expect(w.cFailed).to.deep.equal([]);
			expect(w.history()).to.deep.equal([]);
			w.close();
		});
	});
});
