/**
 * #2187 Step 5b1, contract section 13 with v1.1: the host's refusals, the
 * gate, the fail upstream and the asset depth of a forward from C over the
 * profile through B toward the stand-in plain final lane G
 * (helpers/asset-payments-forward.ts, `outLane`).
 *
 * - I4: the host throws, answers undefined, a promise, incomingValueMsat 0
 *   or a value short of the amount and the fee: each refusal's text, the
 *   row keeping ask and in at the outbox fail, the decision written before
 *   it, the host told never-offered only after terms, 4103 from origin 0;
 *   at the fail's round (#2187 Step 7, 7c) incoming failed, the row gone.
 * - I5: the gate sees the profile's incoming leg; its refusal fails C,
 *   the host told.
 * - S1: D fails G: the decision, then the outbox fail; C reads D's code;
 *   the link goes; both ends failed.
 * - S2 (v1.1 MUST-1): failForwardUpstream with the hash's preimage stored
 *   settles C instead; the outgoing end is told once, failed.
 * - K1 (5a's S7-21): forwardHasAssetLeg's profile terms, by link.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	paymentsSwitch,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	PAYEE_FAILURE,
	cRowOf,
	feeOf,
	onOutboxChange,
	orderOf,
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { sha256 } from '../../src/lightning/crypto/provider';

const TCF = 0x1000 | 7;
const ASSET_B = '4d'.repeat(32);
const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: ASSET_B, units: 2n }
];

const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x instanceof Map
			? { map: [...x.entries()] }
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex')
			: x
	);
const plain = (v: unknown): unknown => JSON.parse(json(v));
const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

const reasonsSince = (w: IProfileForwardWorld, from: number): string[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === 'asset_forward_declined')
		.map((l) => String(l.data.reason));
const endsText = (w: IProfileForwardWorld, from = 0): string[] =>
	w.ends
		.slice(from)
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);

/** B's node internals these cases reach. */
interface IInternals {
	forwardedHtlcs: Map<string, { inChannelId: Buffer; inHtlcId: bigint }>;
	preimages: Map<string, Buffer>;
	commitMutations(label: string, mutations: unknown[], c?: unknown): boolean;
	failForwardUpstream?(
		outKey: string,
		forward: { inChannelId: Buffer; inHtlcId: bigint },
		outChannelId: Buffer,
		outHtlcId: bigint,
		reason: Buffer,
		preWrapped?: boolean
	): boolean;
	forwardHasAssetLeg?(outKey: string): boolean;
}
const nodeInternals = (w: IProfileForwardWorld): IInternals =>
	internals(w.B.node) as unknown as IInternals;

describe('Routed asset payments: forwards in over a channel of the private splice profile, refusals, the gate and the fail (#2187 Step 5b1, section 13 with v1.1, I4, I5, S1, S2, K1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-2-');
	afterEach(() => s.release());

	it("I4. the host throws, answers undefined, a promise, incomingValueMsat 0, a value short of the fee: each text; the row keeps ask and in at the outbox fail; the decision before it; the host told never-offered only after terms; 4103 from origin 0; at the fail's round (7c) incoming failed and the row gone", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const order = orderOf(w);
			// #2187 Step 7, 7c (v1.1 NIT-3): each row as B's outbox takes its
			// fail, before the fail's round and its close pass.
			const atFail = new Map<bigint, Record<string, unknown> | undefined>();
			const lift = onOutboxChange(w, (c): void => {
				if (!c.startsWith('fail ')) return;
				const id = BigInt(c.slice('fail '.length));
				atFail.set(id, cRowOf(w, id));
			});
			const cases: [string, () => unknown, boolean][] = [
				[
					'the host refused the forward: host down',
					(): unknown => {
						throw new Error('host down');
					},
					false
				],
				['the host does not take the forward', (): unknown => undefined, false],
				[
					'the host answered with a promise',
					(): unknown => Promise.resolve({ incomingValueMsat: 9_000n }),
					false
				],
				[
					'the terms are refused: incomingValueMsat is not an amount above zero within a u64',
					(): unknown => ({ incomingValueMsat: 0n }),
					true
				],
				[
					"the incoming HTLC's value does not cover the amount to forward and the outgoing channel's fee",
					(): unknown => ({ incomingValueMsat: 5_000n + feeOf(5_000n) - 1n }),
					true
				]
			];
			for (const [i, [text, answer, after]] of cases.entries()) {
				w.answer.terms = answer;
				const n0 = w.logs.length;
				const told = w.ends.length;
				const o0 = order.length;
				const add = w.cAdd({
					scid: w.outLane.alias,
					preimage: preimageOf(40 + i)
				});
				await w.settle();
				expect(reasonsSince(w, n0), text).to.deep.equal([text]);
				expect(w.cFailed[i], text).to.equal(`${add.id} origin 0 code ${TCF}`);
				const row = atFail.get(add.id);
				expect(row?.ask, text).to.not.equal(undefined);
				const inLeg = row?.in as Record<string, unknown> | undefined;
				expect(inLeg?.wireAmountMsat, text).to.equal('1000000');
				expect(inLeg?.decision, text).to.equal('fail');
				const mine = order.slice(o0);
				const decided = mine.findIndex((x) => x.includes('+in.decision'));
				expect(decided, text).to.be.greaterThan(-1);
				expect(mine.indexOf(`outbox fail ${add.id}`), text).to.be.greaterThan(
					decided
				);
				expect(
					endsText(w, told).filter((e) =>
						e.startsWith('outgoing never-offered')
					),
					text
				).to.deep.equal(
					after ? [`outgoing never-offered ${hex8(w.outLane.id)}`] : []
				);
				// A forward the host took ends its inbound failed at the fail's
				// round; one refused before the terms tells no incoming end.
				expect(
					endsText(w, told).filter((e) => e.startsWith('incoming')),
					text
				).to.deep.equal(
					after ? [`incoming failed ${hex8(w.p.channelId)}`] : []
				);
				expect(cRowOf(w, add.id), text).to.equal(undefined);
			}
			lift();
			expect(w.asks.length).to.equal(cases.length);
			expect(w.outLane.adds).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it('I5. the gate sees the incoming leg of the profile (auxiliaryChannel, units 9, the worth) and a bitcoin outgoing leg; its refusal fails C, 4103, the host told', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const seen: Record<string, unknown>[] = [];
			w.B.node.setAuxiliaryForwardGate((f): string => {
				seen.push(f as unknown as Record<string, unknown>);
				return 'not today';
			});
			const n0 = w.logs.length;
			const add = w.cAdd({
				scid: w.outLane.alias,
				preimage: preimageOf(51),
				allocations: TWO
			});
			await w.settle();
			expect(seen.length).to.equal(1);
			const incoming = seen[0].incoming as Record<string, unknown>;
			const outgoing = seen[0].outgoing as Record<string, unknown>;
			expect(incoming.auxiliaryChannel).to.equal(true);
			expect(incoming.auxiliaryAmount).to.equal(9n);
			expect(incoming.valueMsat).to.equal(5_000n + feeOf(5_000n));
			expect(incoming.wireAmountMsat).to.equal(1_000_000n);
			expect(outgoing.auxiliaryChannel).to.equal(false);
			expect((outgoing.channelId as Buffer).equals(w.outLane.id)).to.equal(
				true
			);
			expect(reasonsSince(w, n0)).to.deep.equal([
				'the gate refused the forward: not today'
			]);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			expect(endsText(w)).to.include(
				`outgoing never-offered ${hex8(w.outLane.id)}`
			);
			expect(w.outLane.adds).to.deep.equal([]);
			w.close();
		});
	});

	it("S1. D fails G: B's fail of C's HTLC is admitted after the decision; C reads origin 1 with D's code; the link goes; ends outgoing failed (G) and incoming failed (profile)", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const add = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(61) });
			await w.settle();
			expect(w.outLane.adds.map((a) => a.answer)).to.deep.equal(['ok']);
			const order = orderOf(w);
			expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
			w.outLane.fail(0n);
			expect(
				order.filter(
					(x) => x.includes('+in.decision') || x.startsWith('outbox')
				)
			).to.deep.equal([
				order.find((x) => x.includes('+in.decision'))!,
				`outbox fail ${add.id}`
			]);
			expect(w.links()).to.deep.equal([]);
			await w.settle();
			expect(w.cFailed).to.deep.equal([
				`${add.id} origin 1 code ${PAYEE_FAILURE}`
			]);
			await w.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`,
				`outgoing failed ${hex8(w.outLane.id)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			expect(w.history()).to.deep.equal([]);
			w.close();
		});
	});

	it("S2 (v1.1 MUST-1). failForwardUpstream with the hash's preimage committed settles C instead: fulfilled, no fail in the outbox; the outgoing end told once, failed", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(62);
			const add = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			const n = nodeInternals(w);
			const hashHex = hex(sha256(preimage));
			expect(
				n.commitMutations('savePreimage', [
					{ type: 'payment_preimage', paymentHash: hashHex, preimage }
				])
			).to.equal(true);
			n.preimages.set(hashHex, preimage);
			const order = orderOf(w);
			const outKey = `${hex(w.outLane.id)}:offered-0`;
			const forward = n.forwardedHtlcs.get(outKey);
			expect(forward, 'the link on G').to.not.equal(undefined);
			expect(typeof n.failForwardUpstream).to.equal('function');
			n.failForwardUpstream!(
				outKey,
				forward!,
				w.outLane.id,
				0n,
				Buffer.alloc(256),
				true
			);
			expect(order.filter((x) => x.startsWith('outbox'))).to.deep.equal([
				`outbox fulfill ${add.id}`
			]);
			await w.settle();
			await w.block();
			await w.block();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.cFailed).to.deep.equal([]);
			expect(endsText(w).filter((e) => e.startsWith('outgoing'))).to.deep.equal(
				[`outgoing failed ${hex8(w.outLane.id)}`]
			);
			expect(endsText(w).filter((e) => e.startsWith('incoming'))).to.deep.equal(
				[`incoming fulfilled ${hex8(w.p.channelId)}`]
			);
			w.close();
		});
	});

	it("K1 (5a's S7-21). forwardHasAssetLeg: a link out over the profile, true; a link on G whose inbound is the profile, true; one on G whose inbound is the lane F, false; the switch off, all false", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = nodeInternals(w);
			expect(typeof n.forwardHasAssetLeg).to.equal('function');
			const links: [string, { inChannelId: Buffer; inHtlcId: bigint }][] = [
				[`${w.p.id}:offered-0`, { inChannelId: w.lane.id, inHtlcId: 0n }],
				[
					`${hex(w.outLane.id)}:offered-0`,
					{ inChannelId: Buffer.from(w.p.channelId), inHtlcId: 0n }
				],
				[
					`${hex(w.outLane.id)}:offered-1`,
					{ inChannelId: w.lane.id, inHtlcId: 1n }
				]
			];
			for (const [k, v] of links) n.forwardedHtlcs.set(k, v);
			try {
				expect(links.map(([k]) => n.forwardHasAssetLeg!(k))).to.deep.equal([
					true,
					true,
					false
				]);
				paymentsSwitch().enabled = false;
				expect(links.map(([k]) => n.forwardHasAssetLeg!(k))).to.deep.equal([
					false,
					false,
					false
				]);
			} finally {
				paymentsSwitch().enabled = true;
				for (const [k] of links) n.forwardedHtlcs.delete(k);
			}
			expect(plain(links.length)).to.equal(3);
			w.close();
		});
	});
});
