/**
 * #2187 Step 5b1, contract section 13 with v1.1: a forward from C over the
 * profile through B toward the stand-in plain final lane G
 * (helpers/asset-payments-forward.ts, `outLane`) whose inbound's settle or
 * fail is refused once, whose link names nothing offered, and near the
 * inbound's expiry.
 *
 * - S3 (v1.1 MUST-1): B's profile fulfil refused once: logged, the
 *   preimage on disk, the link kept; the next block admits it; C fulfilled
 *   once, one history row, the outgoing end told once.
 * - S4 (v1.1 MUST-1): B's profile fail refused once: the decision on the
 *   row, the link kept; the next block fails it once, with D's failure from
 *   origin 1 (#2187 Step 7, 7e: the reason is kept on the link; before, B's
 *   4103); the outgoing end told once.
 * - S5 (v1.1 MUST-1): a link on G at G's next id at a block (Step 1's
 *   drop): never-offered told once, never failed; 4103 at C.
 * - T1 (v1.1 NIT-4): the owed pass stubbed, G failed while B's fail is
 *   refused once: nothing at 20 blocks from C's expiry; at 19 the scan
 *   fails C, 4110.
 * - T2 (v1.1 NIT-4): G still offered at 19 and 18 blocks from C's expiry:
 *   no fail, no force close, the link and the row kept. Since #2187 Step 6a
 *   (contract section 2 a) the deadline arm exits the profile channel, the
 *   forward's incoming leg with its outgoing leg unresolved, at C's expiry
 *   less the claim buffer, so at 18; before 6a it had no exit at either.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	PAYEE_FAILURE,
	cRowOf,
	profileForwardWorld,
	refuseProfileB,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { sha256 } from '../../src/lightning/crypto/provider';

const TCF = 0x1000 | 7;
const EXPIRY_TOO_SOON = 0x1000 | 14;

const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const endsText = (w: IProfileForwardWorld, leg?: string): string[] =>
	w.ends
		.filter((e) => leg === undefined || e.leg === leg)
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);
const logsOf = (
	w: IProfileForwardWorld,
	action: string
): Record<string, unknown>[] =>
	w.logs.filter((l) => l.action === action).map((l) => l.data);

/** C's add at the least expiry the admission and the delta of 40 allow (v1.1 NIT-4). */
const SHORT = 44;

describe('Routed asset payments: forwards in over a channel of the private splice profile, refused resolutions and expiry (#2187 Step 5b1, section 13 with v1.1, S3 to S5, T1, T2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-3-');
	afterEach(() => s.release());

	it("S3. B's profile fulfil refused once: asset_fulfill_not_admitted, the preimage on disk, the link kept; the next block's owed pass admits it; C fulfilled once, one history row, the outgoing end told once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(71);
			const add = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			const refused = refuseProfileB(w, 'fulfillHtlc');
			expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
			w.outLane.fulfil(0n, preimage);
			expect(refused.refused).to.equal(1);
			expect(
				logsOf(w, 'asset_fulfill_not_admitted').map((d) => d.htlcId)
			).to.deep.equal([String(add.id)]);
			const logged = logsOf(w, 'asset_fulfill_not_admitted')[0];
			expect(logged.paymentHash).to.equal(hex(add.hash));
			expect(logged.channelId).to.equal(w.p.id);
			expect(w.B.store.loadPreimage(hex(add.hash))?.equals(preimage)).to.equal(
				true
			);
			expect(w.links()).to.deep.equal([
				`offered-0 <- ${hex8(w.p.channelId)}:${add.id}`
			]);
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([]);
			await w.block();
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.links()).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			await w.block();
			expect(endsText(w, 'outgoing')).to.deep.equal([
				`outgoing fulfilled ${hex8(w.outLane.id)}`
			]);
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming fulfilled ${hex8(w.p.channelId)}`
			]);
			expect(w.cFailed).to.deep.equal([]);
			w.close();
		});
	});

	it("S4. B's profile fail refused once: the decision on the row, the link kept; the next block's owed pass fails it once with D's failure (7e); the outgoing end told once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const add = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(72) });
			await w.settle();
			const refused = refuseProfileB(w, 'failHtlc');
			expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
			w.outLane.fail(0n);
			expect(refused.refused).to.equal(1);
			expect(
				(cRowOf(w, add.id) as Record<string, Record<string, unknown>>).in
					.decision
			).to.equal('fail');
			expect(w.links()).to.deep.equal([
				`offered-0 <- ${hex8(w.p.channelId)}:${add.id}`
			]);
			await w.settle();
			expect(w.cFailed).to.deep.equal([]);
			await w.block();
			await w.settle();
			expect(w.cFailed).to.deep.equal([
				`${add.id} origin 1 code ${PAYEE_FAILURE}`
			]);
			expect(w.links()).to.deep.equal([]);
			await w.block();
			await w.block();
			expect(w.cFailed.length).to.equal(1);
			expect(endsText(w, 'outgoing')).to.deep.equal([
				`outgoing failed ${hex8(w.outLane.id)}`
			]);
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`
			]);
			w.close();
		});
	});

	it("S5 (v1.1 MUST-1). a link on G at G's next id at a block (Step 1's drop): the host hears outgoing never-offered once, never failed; C reads 4103", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const add = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(73) });
			await w.settle();
			expect(w.links().length).to.equal(1);
			w.outLane.forget(0n);
			await w.block();
			await w.settle();
			expect(w.links()).to.deep.equal([]);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			await w.block();
			expect(endsText(w, 'outgoing')).to.deep.equal([
				`outgoing never-offered ${hex8(w.outLane.id)}`
			]);
			const told = w.ends.find((e) => e.leg === 'outgoing')!;
			expect(told.htlcId).to.equal(undefined);
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`
			]);
			expect(PAYEE_FAILURE).to.equal(0x2002);
			w.close();
		});
	});

	it("T1 (v1.1 NIT-4). the owed pass stubbed, G failed while B's fail is refused once: at 20 blocks from C's expiry nothing; at 19 scanForwardTimeouts fails C's HTLC, 4110", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const cltv = w.tip() + SHORT;
			const add = w.cAdd({
				scid: w.outLane.alias,
				preimage: preimageOf(74),
				cltv,
				outgoingCltv: cltv - 40
			});
			expect(add.ok).to.equal(true);
			await w.settle();
			expect(w.outLane.adds.map((a) => a.answer)).to.deep.equal(['ok']);
			(
				internals(w.B.node) as unknown as {
					settleForwardsOwedUpstream: (id: Buffer) => void;
				}
			).settleForwardsOwedUpstream = (): void => undefined;
			refuseProfileB(w, 'failHtlc');
			expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
			w.outLane.fail(0n);
			await w.settle();
			while (cltv - w.tip() > 20) await w.block();
			expect(cltv - w.tip()).to.equal(20);
			await w.settle();
			expect(w.cFailed).to.deep.equal([]);
			expect(w.links().length).to.equal(1);
			await w.block();
			await w.settle();
			expect(cltv - w.tip()).to.equal(19);
			expect(w.cFailed).to.deep.equal([
				`${add.id} origin 0 code ${EXPIRY_TOO_SOON}`
			]);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it("T2 (v1.1 NIT-4). G still offered at 19 and 18 blocks from C's expiry: no fail, no FORWARD_TIMEOUT_FORCE_CLOSE, the profile channel exited at 18 (Step 6a), the link and the row kept", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const cltv = w.tip() + SHORT;
			const add = w.cAdd({
				scid: w.outLane.alias,
				preimage: preimageOf(75),
				cltv,
				outgoingCltv: cltv - 40
			});
			await w.settle();
			const errors: string[] = [];
			w.B.node.on('node:error', (e: { code?: string }) =>
				errors.push(String(e.code))
			);
			while (cltv - w.tip() > 19) await w.block();
			for (const left of [19, 18]) {
				expect(cltv - w.tip()).to.equal(left);
				await w.settle();
				expect(w.cFailed, String(left)).to.deep.equal([]);
				expect(w.links(), String(left)).to.deep.equal([
					`offered-0 <- ${hex8(w.p.channelId)}:${add.id}`
				]);
				expect(cRowOf(w, add.id), String(left)).to.not.equal(undefined);
				expect(errors, String(left)).to.not.include(
					'FORWARD_TIMEOUT_FORCE_CLOSE'
				);
				// Step 6a's deadline arm (section 2 a): the incoming leg exits at
				// C's expiry less the claim buffer (18), none at 19.
				const exit = w.B.store.loadFinalDaemonOpening(w.p.id)?.exitToBroadcast;
				if (left === 18)
					expect(Buffer.isBuffer(exit), String(left)).to.equal(true);
				else expect(exit, String(left)).to.equal(undefined);
				if (left === 19) await w.block();
			}
			expect(w.outLane.offered.has(0n)).to.equal(true);
			expect(sha256(preimageOf(75)).equals(add.hash)).to.equal(true);
			w.close();
		});
	});
});
