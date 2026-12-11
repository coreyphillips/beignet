/**
 * #2187 Step 6d, contract section 11 with v1.1: the drained stop's read
 * (1.1 with v1.1 SHOULD-3) on a closing channel and on a forward in
 * flight (the reads are LN's `assetPaymentsDrain`, reached through
 * helpers/asset-payments-drain.ts).
 *
 * - D7 (5): 6b's `sponsorWorld`, R's decided received HTLC (its fulfil
 *   refused by S's host, so it stays in R's outbox), R's own commitment
 *   asked and mined with a sponsor coin, R's host throwing on the chain
 *   end. On the open channel R holds `['outbox']`. Closing, R's info still
 *   reads its outbox and a round in progress, but R holds only
 *   `['chainClaims']`, with no recycle under `move`; after a restart whose
 *   start sponsor read faults (no good read in this process, v1.1
 *   SHOULD-3), `['chainClaims']`; with the second-level success 5 deep,
 *   `['chainClaims']`; 6 deep (count 0, nothing held) with the host still
 *   throwing, `['undeliveredOutcomes']`; the host back, nothing.
 * - D8 (6): 5b2's `acrossWorld` (an HTLC in over ch1 from C, out over ch2
 *   to D): B holds `['htlcs', 'forwardsInFlight']` on both channels;
 *   once D fulfils and both rounds commit, `['reconnect']` on both (a
 *   round on each since its last resume).
 *
 * D6, D9, D9b, G2 and G3 are in `asset-payments-drain-2.test.ts`. Texts
 * are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import {
	LightningNode as LightningNodeClass,
	type LightningNode
} from '../../src/lightning/node/lightning-node';
import { scratch } from './helpers/channel-type-pairs';
import {
	preimageOf,
	recordOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import {
	outpointOf,
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';
import { TWO, acrossWorld } from './helpers/asset-payments-forward-across';
import {
	countRecycles,
	drainOf,
	holdsOf,
	recycled
} from './helpers/asset-payments-drain';

type Any = Record<string, unknown>;

/** The fields of a channel's info that the drain reads, for a control. */
function infoOf(node: LightningNode, id: Buffer): Record<string, unknown> {
	const i = node.getAuxiliaryChannelInfo(id) as
		| (Any & { htlcs?: unknown[] })
		| undefined;
	return {
		htlcs: i?.htlcs?.length ?? 0,
		outbox: i?.outbox,
		roundInProgress: i?.roundInProgress,
		undeliveredOutcomes: i?.undeliveredOutcomes,
		forwardsInFlight: i?.forwardsInFlight
	};
}

/** The read as `{ <id hex>: holds }`. */
function readOf(node: LightningNode, move = false): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const e of drainOf(node, move))
		out[e.channelId.toString('hex')] = [...e.holds];
	return out;
}

describe('Routed asset payments: the drained stop on a closing channel and a forward in flight (#2187 Step 6d, section 11 with v1.1, D7, D8)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-drain-4-');
	let c: ISponsorWorld | undefined;
	const open: { close(): void }[] = [];
	afterEach(() => {
		c?.close();
		c = undefined;
		for (const w of open.splice(0)) w.close();
		s.release();
	});

	it("D7 (5). a closing channel: no htlcs, outbox, roundInProgress or reconnect; chainClaims until the claim's spend is 6 deep (and after a restart with no good sponsor read), then undeliveredOutcomes while the host throws on the chain end, then nothing", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const id = c.w.p.channelId;
			const hex = c.w.p.id;
			c.refuseFulfils(R);
			await pay(c, 0);
			// Control: open, R's fulfil waits in its outbox.
			expect(holdsOf(c.node(R), id)).to.deep.equal(['outbox']);
			const parent = c.exit(R);
			const at = outputOfValue(parent, carrierSat(0));
			c.down[R] = true;
			const h = await c.mine(parent);
			await c.advanceTo(h + 1);
			// Control: the info still reads the outbox and a round in progress.
			expect(infoOf(c.node(R), id)).to.deep.include({
				outbox: 1,
				roundInProgress: true
			});
			expect(holdsOf(c.node(R), id)).to.deep.equal(['chainClaims']);
			const recycles = countRecycles(c.manager(R));
			expect(readOf(c.node(R), true)).to.deep.equal({
				[hex]: ['chainClaims']
			});
			expect(recycled(recycles)).to.equal(0);
			// SHOULD-3: R restarts and its start sponsor read faults, so the
			// channel has no good read in this process.
			const proto = Object.getPrototypeOf(c.node(R)) as Any;
			const count = proto.sponsorChannelCount;
			proto.sponsorChannelCount = function (): never {
				throw new Error('test: no count');
			};
			try {
				await c.restart(R, { block: false });
			} finally {
				proto.sponsorChannelCount = count;
			}
			expect(
				(
					c.node(R) as unknown as { sponsorChannels: Map<string, unknown> }
				).sponsorChannels.has(hex)
			).to.equal(false);
			expect(holdsOf(c.node(R), id)).to.deep.equal(['chainClaims']);
			await c.advanceTo(h + 2);
			const h2 = await c.mineSpend(R, outpointOf(parent, at));
			await c.advanceTo(h2 + 5);
			expect(holdsOf(c.node(R), id)).to.deep.equal(['chainClaims']);
			// 6 deep: nothing counted or held; the chain end is untold.
			await c.advanceTo(h2 + 6);
			expect(infoOf(c.node(R), id).undeliveredOutcomes).to.equal(1);
			expect(holdsOf(c.node(R), id)).to.deep.equal(['undeliveredOutcomes']);
			c.down[R] = false;
			await c.advanceTo(h2 + 7);
			expect(infoOf(c.node(R), id).undeliveredOutcomes).to.equal(undefined);
			expect(readOf(c.node(R))).to.deep.equal({});
		});
	});

	it("D7b (pin; the worker's mutants log names each mutant). a closing channel's chainClaims: held while its last good read counts a coin with nothing held, holds a coin with a count of 0, or has none, or while a settle took coins since; clear otherwise", () => {
		const rule = (
			LightningNodeClass.prototype as unknown as {
				drainChainClaims(this: unknown, hex: string): boolean;
			}
		).drainChainClaims;
		const hex = 'cd'.repeat(32);
		const of = (
			read: { count: number; held: string[] } | undefined,
			taken = 0
		): boolean =>
			rule.call(
				{
					sponsorChannels: new Map(
						read
							? [
									[
										hex,
										{ count: read.count, htlcs: 1, held: new Set(read.held) }
									]
							  ]
							: []
					),
					sponsorTakenSince: new Map(taken ? [[hex, taken]] : [])
				},
				hex
			);
		expect(of({ count: 2, held: [] }), 'a coin counted').to.equal(true);
		expect(of({ count: 0, held: ['ab:0'] }), 'a coin held').to.equal(true);
		expect(of(undefined), 'no good read').to.equal(true);
		expect(of({ count: 0, held: [] }, 2), 'coins taken since').to.equal(true);
		expect(of({ count: 0, held: [] }), 'nothing').to.equal(false);
	});

	it("D8 (6). a forward in flight from ch1 to ch2: B holds ['htlcs', 'forwardsInFlight'] on both; once D fulfils and both commit, ['reconnect'] on both", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 6 });
			open.push(w);
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const k = w.second.nextId();
			const preimage = preimageOf(11);
			const add = w.cAdd({
				scid: w.second.alias(),
				preimage,
				allocations: TWO,
				hostRecord: recordOf(4, 100)
			});
			expect(add.ok).to.equal(true);
			await w.settle();
			// Control: the link holds both channels.
			for (const ch of [ch1, ch2])
				expect(infoOf(w.B.node, ch)).to.deep.include({
					htlcs: 1,
					forwardsInFlight: 1
				});
			expect(readOf(w.B.node)).to.deep.equal({
				[ch1.toString('hex')]: ['htlcs', 'forwardsInFlight'],
				[ch2.toString('hex')]: ['htlcs', 'forwardsInFlight']
			});
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(readOf(w.B.node)).to.deep.equal({
				[ch1.toString('hex')]: ['reconnect'],
				[ch2.toString('hex')]: ['reconnect']
			});
		});
	});
});
