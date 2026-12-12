/**
 * #2187 Step 7, 7c (contract section 3 with v1.1): a forward row whose
 * inbound is a channel of the private splice profile closes and retires
 * when the round that removes that inbound is irrevocable
 * (`channel:asset-round-irrevocable`), not at the next block. C forwards
 * through B toward the stand-in plain final lane G
 * (helpers/asset-payments-forward.ts, `outLane`); no case mines a block
 * unless it says so.
 *
 * - D1 (5, 6): after the round that carries C's fulfil: the incoming end
 *   told once, fulfilled, with allocations; the row retired; one history
 *   row. A later block tells nothing more.
 * - D2: a host without leg ends: the row retires at the round.
 * - D3: G fails: the incoming end failed, told, the row retired.
 * - D5: B's lock retry at the round's end throws: the row still closes
 *   at that round (the event comes before the retry).
 * - D6 (v1.1 NIT-2): the round's deferred pass throws outside its rows:
 *   contained and reported (P9 with the ledger's prefix), no uncaught
 *   exception; the next block retires the row.
 * - D7: a node destroyed before the round's deferred pass runs: the pass
 *   does nothing; the next block retires the row.
 * - D4 (guard, green at base): a stand-in row on the lane F whose out leg
 *   reads never offered is not read by the profile round's pass; the next
 *   block ends it.
 * - G2 (guard, green at base; control D1): with the switch off, and with
 *   a host without the payments version, an asset update round emits no
 *   channel:asset-round-irrevocable; nor does an overlay channel's round.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	hashOf,
	preimageOf,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { updateRound } from './helpers/conversion-managers';
import { profileNodeWorld } from './helpers/asset-payments-node';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import {
	PAYEE_FAILURE,
	QUOTE,
	cRowOf,
	profileForwardWorld,
	rowsApiOf,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { mixedWorld } from './helpers/asset-payments-mixed';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';

const EVENT = 'channel:asset-round-irrevocable';
const P9 = 'asset_forward_row_failed';
const ASSET_B = '4d'.repeat(32);
const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: ASSET_B, units: 2n }
];

const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const plain = (v: unknown): unknown =>
	JSON.parse(
		JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x))
	);
const endsText = (w: IProfileForwardWorld, leg?: string): string[] =>
	w.ends
		.filter((e) => leg === undefined || e.leg === leg)
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);
/** Each round's event on `m` from now on, by channel id (8 hex digits). */
function eventsOf(m: ChannelManager): string[] {
	const into: string[] = [];
	m.on(
		EVENT as never,
		((id: Buffer): void => {
			into.push(hex8(id));
		}) as never
	);
	return into;
}

/** C's add through B toward G, offered on G; its rounds settled. */
async function forwardOffered(
	w: IProfileForwardWorld,
	n: number,
	o: { allocations?: { assetId: string; units: bigint }[] } = {}
): Promise<{ id: bigint; out: bigint; preimage: Buffer }> {
	const preimage = preimageOf(n);
	const out = w.outLane.next;
	const add = w.cAdd({ scid: w.outLane.alias, preimage, ...o });
	await w.settle();
	expect(add.ok).to.equal(true);
	expect(w.outLane.offered.has(out), 'G offered').to.equal(true);
	return { id: add.id, out, preimage };
}

describe("Routed asset payments: a profile inbound's row closes at its round's end (#2187 Step 7, 7c, section 3 with v1.1, D1 to D7 and G2)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-rows-settle-');
	afterEach(() => s.release());

	for (const generation of [5, 6] as const)
		it(`D1 (${generation}). after the round that carries C's fulfil, with no block: the incoming end told once, fulfilled, with allocations; the row retired; one history row; a later block tells nothing more`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, { generation, outLane: true });
				const tip = w.tip();
				const { id, out, preimage } = await forwardOffered(w, 91, {
					allocations: TWO
				});
				w.outLane.fulfil(out, preimage);
				await w.settle();
				await w.settle();
				expect(w.cFulfilled.length, 'C fulfilled').to.equal(1);
				expect(w.tip()).to.equal(tip);
				expect(endsText(w).sort()).to.deep.equal([
					`incoming fulfilled ${hex8(w.p.channelId)}`,
					`outgoing fulfilled ${hex8(w.outLane.id)}`
				]);
				const end = w.ends.find((e) => e.leg === 'incoming')!;
				expect(end.htlcId).to.equal(id);
				expect(plain(end.allocations)).to.deep.equal(plain(TWO));
				expect(w.rows()).to.deep.equal([]);
				expect(w.history().length).to.equal(1);
				await w.block();
				expect(w.ends.length).to.equal(2);
				expect(w.history().length).to.equal(1);
				w.close();
			});
		});

	it('D2. a host without leg ends: the row retires at the round, with no block', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, {
				generation: 5,
				outLane: true,
				legEnds: false
			});
			const tip = w.tip();
			const { id, out, preimage } = await forwardOffered(w, 92);
			expect(cRowOf(w, id), 'the row while G holds it').to.not.equal(undefined);
			w.outLane.fulfil(out, preimage);
			await w.settle();
			await w.settle();
			expect(w.cFulfilled.length).to.equal(1);
			expect(w.rows()).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			expect(w.endCalls).to.deep.equal([]);
			expect(w.tip()).to.equal(tip);
			w.close();
		});
	});

	it("D3. G fails: at the fail's round, with no block, C reads D's code, the incoming end is told failed once and the row retired", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const tip = w.tip();
			const { id, out } = await forwardOffered(w, 93);
			w.outLane.fail(out);
			await w.settle();
			await w.settle();
			expect(
				w.cFailures.map((f) => `${f.id} ${f.code ?? f.malformed}`)
			).to.deep.equal([`${id} ${PAYEE_FAILURE}`]);
			expect(endsText(w).sort()).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`,
				`outgoing failed ${hex8(w.outLane.id)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			expect(w.tip()).to.equal(tip);
			await w.block();
			expect(w.ends.length).to.equal(2);
			w.close();
		});
	});

	it("D5. B's lock retry at the round's end throws: the row still closes at that round, with no block", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const { out, preimage } = await forwardOffered(w, 96);
			const m = w.B.manager as unknown as Record<string, unknown>;
			let thrown = 0;
			m.retryAssetSpliceLocks = (): Promise<void> => {
				thrown++;
				return Promise.reject(new Error('locks down'));
			};
			try {
				w.outLane.fulfil(out, preimage);
				await w.settle();
				await w.settle();
			} finally {
				delete m.retryAssetSpliceLocks;
			}
			expect(thrown).to.be.greaterThan(0);
			expect(w.cFulfilled.length).to.equal(1);
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming fulfilled ${hex8(w.p.channelId)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	it("D6 (v1.1 NIT-2). the round's deferred pass throws outside its rows: no uncaught exception, P9 reported with the ledger's prefix; the next block retires the row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const { id, out, preimage } = await forwardOffered(w, 97);
			const node = w.B.node as unknown as Record<string, unknown>;
			const rows = (node.forwardRows as () => unknown).bind(node);
			let thrown = 0;
			node.forwardRows = (): unknown => {
				if (
					thrown === 0 &&
					String(new Error().stack).includes('closeAssetForwardRows')
				) {
					thrown++;
					throw new Error('rows down');
				}
				return rows();
			};
			const uncaught: unknown[] = [];
			const onUncaught = (e: unknown): void => {
				uncaught.push(e);
			};
			process.on('uncaughtException', onUncaught);
			const from = w.logs.length;
			try {
				w.outLane.fulfil(out, preimage);
				await w.settle();
				await w.settle();
			} finally {
				process.removeListener('uncaughtException', onUncaught);
				delete node.forwardRows;
			}
			expect(uncaught).to.deep.equal([]);
			expect(thrown).to.equal(1);
			expect(
				w.logs
					.slice(from)
					.filter((l) => l.action === P9)
					.map((l) => `${String(l.data.row)} ${String(l.data.error)}`)
			).to.deep.equal(['asset_forward rows down']);
			expect(w.cFulfilled.length).to.equal(1);
			expect(cRowOf(w, id), 'kept by the throw').to.not.equal(undefined);
			await w.block();
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming fulfilled ${hex8(w.p.channelId)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	it("D7. a node destroyed before the round's deferred pass runs: the pass does nothing, no end is told and the row is kept; the next block retires it", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const { id, out, preimage } = await forwardOffered(w, 98);
			const node = w.B.node as unknown as { _destroyed: boolean };
			// After the node's own listener has deferred its pass: destroyed
			// until that pass has run (setImmediate keeps their order).
			let armed = 0;
			const listener = (): void => {
				if (armed++ > 0) return;
				node._destroyed = true;
				setImmediate((): void => {
					node._destroyed = false;
				});
			};
			w.B.manager.on(EVENT as never, listener as never);
			w.outLane.fulfil(out, preimage);
			await w.settle();
			await w.settle();
			w.B.manager.removeListener(EVENT as never, listener as never);
			expect(armed).to.be.greaterThan(0);
			expect(node._destroyed).to.equal(false);
			expect(w.cFulfilled.length).to.equal(1);
			expect(endsText(w, 'incoming')).to.deep.equal([]);
			expect(cRowOf(w, id), 'kept').to.not.equal(undefined);
			await w.block();
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming fulfilled ${hex8(w.p.channelId)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	it("D4 (guard). a stand-in row on the lane F whose out leg reads never offered is not read by a profile round's pass; the next block ends it never offered", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			rowsApiOf(w).put({
				id: `${hex(w.lane.id)}:9`,
				state: 'open',
				paymentHash: hashOf(94),
				inChannelId: Buffer.from(w.lane.id),
				inHtlcId: 9n,
				out: {
					channelId: Buffer.from(w.p.channelId),
					htlcId: 99n,
					shortChannelId: Buffer.from(QUOTE),
					amountToForwardMsat: 5_000n,
					incomingValueMsat: 6_000n,
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }]
				}
			});
			const standIn = (): Record<string, unknown> | undefined =>
				w.rows().find((r) => r.key === `asset_forward:row:${hex(w.lane.id)}:9`)
					?.row;
			const events = eventsOf(w.B.manager);
			const { out, preimage } = await forwardOffered(w, 95);
			w.outLane.fulfil(out, preimage);
			await w.settle();
			await w.settle();
			expect(w.cFulfilled.length).to.equal(1);
			expect(standIn(), 'kept through the profile round').to.not.equal(
				undefined
			);
			expect(
				(standIn()?.out as Record<string, unknown> | undefined)?.ended,
				'unended through the profile round'
			).to.equal(undefined);
			expect(
				w.ends.filter((e) => e.incomingHtlcId === 9n),
				'nothing told of it'
			).to.deep.equal([]);
			expect(events.every((e) => e === hex8(w.p.channelId))).to.equal(true);
			await w.block();
			expect(
				w.ends
					.filter((e) => e.incomingHtlcId === 9n)
					.map((e) => `${String(e.leg)} ${String(e.outcome)}`)
			).to.deep.equal(['outgoing never-offered']);
			expect(standIn(), 'retired at the block').to.equal(undefined);
			w.close();
		});
	});

	it('G2 (guard, control D1). with the switch off, and with the switch on and a host without the payments version, an asset update round completes and emits no channel:asset-round-irrevocable', async () => {
		await withPaymentsSwitchOff(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const node = eventsOf(w.manager);
			const peer = eventsOf(w.peer);
			await updateRound(w.p);
			expect({ node, peer }, 'switch off').to.deep.equal({
				node: [],
				peer: []
			});
			await withPaymentsSwitch(async () => {
				const hosts = [
					w.p.dualFunding[0],
					w.p.dualFunding[1],
					(
						w.node as unknown as {
							auxiliaryChannels: { dualFunding: Record<string, unknown> };
						}
					).auxiliaryChannels.dualFunding
				] as unknown as Record<string, unknown>[];
				const versions = hosts.map((h) => h.assetSplicePaymentsVersion);
				for (const h of hosts) delete h.assetSplicePaymentsVersion;
				try {
					await updateRound(w.p);
					expect({ node, peer }, 'no version').to.deep.equal({
						node: [],
						peer: []
					});
				} finally {
					hosts.forEach((h, i) => {
						h.assetSplicePaymentsVersion = versions[i];
					});
				}
			});
			w.close();
		});
	});

	describe('the overlay', function () {
		withAssetForwards();

		it("G2 (guard, control D1). an overlay channel's rounds in the mixed world emit no channel:asset-round-irrevocable for it", async () => {
			await withPaymentsSwitch(async () => {
				const m = await mixedWorld(s, { generation: 5 });
				const events = eventsOf(m.w.B.manager);
				const send = m.eSend();
				await m.settle(2);
				await m.settle();
				expect(send.threw).to.equal(undefined);
				expect(m.ePayment(send.hash)).to.equal('COMPLETED');
				expect(m.overlayHtlcs()).to.deep.equal([]);
				expect(events.filter((e) => e === hex8(m.overlayId))).to.deep.equal([]);
				m.close();
			});
		});
	});
});
