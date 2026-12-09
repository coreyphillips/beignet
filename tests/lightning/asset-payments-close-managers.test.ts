/**
 * #2187 Step 3b1, contract section 15 with v1.1: the never-offered close
 * between two channel managers (helpers/conversion-managers.ts), whatever
 * the connection (v1.1 MUST-1), with both live inits carrying the pair and
 * both hosts declaring the payments version.
 *
 * - C1 (5, 6): an exit closes every pending add outside a round this side
 *   signed for the peer, while the peer is away; one in such a round stays.
 *   Since #2187 Step 6a (section 1) only an add is refused after the exit:
 *   a fulfil takes the rest of the checks.
 * - B4 (5, 6), the expiry half: an add whose expiry reaches tip + 24 while
 *   it waits, the peer away, closes with every later add, never-offered in
 *   id order, and a fulfil behind them commits.
 * - K1 (6): a conversion refused with a pending add (T14) and with an
 *   unacked never-offered delivery (T15), and started once both clear.
 * - S1: the start pass delivers an unacked close at start, the peer away,
 *   and the channel then closes at each block (v1.1 SHOULD-1).
 * - S2: the node calls the start pass once, after the async payments
 *   reconcile.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { AsyncPaymentManager } from '../../src/lightning/async-payments/manager';
import { decodeCustomMessage } from '../../src/lightning/message/custom';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	agreeOnTerms,
	conversionPair,
	startConversion,
	track,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { finalTestNode } from './helpers/asset-conversion-node';
import {
	PHASE,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	acksOf,
	closesOf,
	deliverAllOf,
	neverOffered,
	nextIdOf,
	pendingOf,
	profileAdd
} from './helpers/asset-payments-outbox';

const T14 = 'Asset conversion requires no pending asset payment change';
const T15 = 'Asset conversion requires every asset update delivered';
const SCRIPT = Buffer.from('0014' + 'ab'.repeat(20), 'hex');
const ok = { ok: true, actions: [] };

function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}
const phaseOf = (m: IWireMessage): number | undefined =>
	m.name === 'asset_update'
		? decodeCustomMessage(m.payload).payload[41]
		: undefined;
const headOf = (p: IConversionPair, i: 0 | 1): string => {
	const h = p.stores[i].assetSpliceUpdateHead(p.id);
	return `next=${h.nextNumber} inProgress=${!!h.inProgress}`;
};
const tag = (p: IConversionPair, ...ids: number[]): string[] =>
	ids.map((k) => p.id.slice(0, 8) + '/' + k);
/** Side i admits an add at its next id. */
function addAt(
	p: IConversionPair,
	i: 0 | 1,
	n: number,
	cltvExpiry: number
): bigint {
	const id = nextIdOf(p.stores[i], p.id);
	expect(
		profileAdd(p.managers[i], p.channelId, id, n, { cltvExpiry })
	).to.deep.equal(ok);
	return id;
}
/** Side `from` adds one HTLC to the other side, committed. */
async function peerAdd(
	p: IConversionPair,
	from: 0 | 1,
	n: number
): Promise<bigint> {
	const id = addAt(p, from, n, PAIR_HEIGHT + 400);
	await settleLong(p);
	expect(pendingOf(p.stores[from], p.id)).to.deep.equal([]);
	return id;
}

describe('Routed asset payments: the never-offered close between managers (#2187 Step 3b1, section 15, C1, B4, K1, S1 and S2)', function () {
	this.timeout(150000);
	const s = scratch('asset-payments-close-managers-');
	after(() => s.release());

	for (const g of [5, 6] as const)
		it(`C1 (generation ${g}). an exit closes every pending add outside a round this side signed for the peer, later ones included, while the peer is away; the add in that round stays`, async () => {
			await withPaymentsSwitch(async () => {
				const p = await conversionPair(s, 'asset', {
					generations: [g, g],
					payments: true
				});
				declare(p);
				const O = p.opener,
					A = (1 - O) as 0 | 1;
				// The peer's commitments and revocation are held: this side signs
				// for the peer and goes no further.
				p.link.hold(
					(m) =>
						m.from === A &&
						(m.name === 'START_BATCH' ||
							m.name === 'COMMITMENT_SIGNED' ||
							m.name === 'REVOKE_AND_ACK')
				);
				addAt(p, O, 1, PAIR_HEIGHT + 400);
				await settleLong(p);
				const h = p.stores[O].assetSpliceUpdateHead(p.id).nextNumber;
				const stages = p.stores[O].readAssetSpliceJournal<{
					kind: string;
					height?: string;
					stage?: string;
				}>(p.id)
					.records.filter(
						(r) => r.kind === 'asset-update-stage' && r.height === String(h)
					)
					.map((r) => r.stage);
				expect(stages).to.include('local-commits');
				addAt(p, O, 2, PAIR_HEIGHT + 400);
				addAt(p, O, 3, PAIR_HEIGHT + 400);
				await settleLong(p);
				expect(pendingOf(p.stores[O], p.id)).to.deep.equal([
					'add 0',
					'add 1',
					'add 2'
				]);
				p.disconnect();
				p.link.clearRules();
				const events: string[] = [];
				neverOffered(p.managers[O], events);
				expect(p.managers[O].forceClose(p.channelId, SCRIPT).ok).to.equal(true);
				p.managers[O].handleNewBlock(PAIR_HEIGHT + 1);
				await settleLong(p);
				expect(closesOf(p.stores[O], p.id)).to.deep.equal([
					{ serial: 1, ids: ['1', '2'], cause: 'exit', height: String(h) }
				]);
				expect(events).to.deep.equal(tag(p, 1, 2));
				expect(acksOf(p.stores[O], p.id)).to.have.length(2);
				expect(pendingOf(p.stores[O], p.id)).to.deep.equal(['add 0']);
				// After the exit an add is refused T4, and a resolution takes the
				// rest of the checks (#2187 Step 6a, section 1): add 0 is this
				// side's own, never committed, so no peer HTLC 0 is there to end.
				expect(
					profileAdd(
						p.managers[O],
						p.channelId,
						nextIdOf(p.stores[O], p.id),
						4,
						{ cltvExpiry: PAIR_HEIGHT + 400 }
					).error
				).to.equal('Asset channel exit requested: no change is admitted');
				expect(
					p.managers[O].fulfillHtlc(p.channelId, 0n, preimageOf(1)).error
				).to.equal('Unknown or uncommitted asset HTLC removal');
				expect(pendingOf(p.stores[O], p.id)).to.deep.equal(['add 0']);
			});
		});

	for (const g of [5, 6] as const)
		it(`B4 (generation ${g}), expiry. with the peer away, an add whose expiry reaches tip + 24 while it waits closes with every later add, never-offered in id order, and a fulfil behind them commits at the reestablish`, async () => {
			await withPaymentsSwitch(async () => {
				const p = await conversionPair(s, 'asset', {
					generations: [g, g],
					payments: true
				});
				declare(p);
				const O = p.opener,
					A = (1 - O) as 0 | 1;
				const theirs = await peerAdd(p, A, 100);
				// This side's round with add 0 stands unacknowledged.
				p.link.drop(
					(m) => m.from === A && phaseOf(m) === PHASE.layout_ack,
					true
				);
				addAt(p, O, 1, PAIR_HEIGHT + 400);
				await settleLong(p);
				const h = p.stores[O].assetSpliceUpdateHead(p.id).nextNumber;
				addAt(p, O, 2, PAIR_HEIGHT + 30);
				addAt(p, O, 3, PAIR_HEIGHT + 400);
				await settleLong(p);
				p.disconnect();
				const events: string[] = [];
				neverOffered(p.managers[O], events);
				p.managers[O].handleNewBlock(PAIR_HEIGHT + 5);
				await settleLong(p);
				expect(closesOf(p.stores[O], p.id)).to.deep.equal([]);
				p.managers[O].handleNewBlock(PAIR_HEIGHT + 6);
				await settleLong(p);
				expect(closesOf(p.stores[O], p.id)).to.deep.equal([
					{ serial: 1, ids: ['1', '2'], cause: 'expiry', height: String(h) }
				]);
				expect(events).to.deep.equal(tag(p, 1, 2));
				// A resolution needs no connection.
				expect(
					p.managers[O].fulfillHtlc(p.channelId, theirs, preimageOf(100))
				).to.deep.equal(ok);
				p.link.clearRules();
				await p.reconnect();
				await settleLong(p);
				for (const i of [O, A])
					expect(headOf(p, i)).to.equal(`next=${h + 2n} inProgress=false`);
				expect(pendingOf(p.stores[O], p.id)).to.deep.equal([]);
				expect(
					p.stores[O].assetSpliceUpdateHead(p.id).committed!.htlcs.map(
						(x) => x.offeredBy + '/' + x.id
					)
				).to.deep.equal(['local/0']);
			});
		});

	it('K1 (generation 6). a conversion is refused T14 with a pending add, T15 with an unacked never-offered delivery, and starts once both clear', async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [6, 6],
				payments: true
			});
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const start = async (): Promise<string | undefined> => {
				agreeOnTerms(p);
				const t = track(
					startConversion(p.managers[O], p.channelId, {
						reference: Buffer.alloc(8, 3)
					})
				);
				await settleLong(p);
				await t.done;
				return t.error;
			};
			// A fee round stands while the add waits.
			p.link.hold((m) => m.from === A && phaseOf(m) === PHASE.layout_ack, true);
			await p.managers[O].startAssetSpliceUpdate(p.channelId, [
				{ kind: 'fee', feeratePerKw: 300 }
			]);
			await settleLong(p);
			addAt(p, O, 1, PAIR_HEIGHT + 30);
			await settleLong(p);
			expect(pendingOf(p.stores[O], p.id)).to.deep.equal(['add 0']);
			expect(await start()).to.equal(T14);
			let down = true;
			const events: string[] = [];
			neverOffered(p.managers[O], events, () => down);
			p.managers[O].handleNewBlock(PAIR_HEIGHT + 6);
			await settleLong(p);
			expect(p.errors[O]).to.include(
				'Error: Asset HTLC never-offered delivery failed: listener down'
			);
			expect(pendingOf(p.stores[O], p.id)).to.deep.equal([]);
			expect(await start()).to.equal(T15);
			down = false;
			p.link.release();
			await settleLong(p);
			p.managers[O].handleNewBlock(PAIR_HEIGHT + 7);
			await settleLong(p);
			expect(events).to.deep.equal(tag(p, 0));
			expect(headOf(p, O)).to.equal('next=2 inProgress=false');
			const error = await start();
			expect(error).to.not.equal(T14);
			expect(error).to.not.equal(T15);
			expect(error).to.equal(undefined);
		});
	});

	it('S1. after a restart the start pass delivers an unacked close with the peer away, and puts the channel in the block pass, which closes an add at its expiry (v1.1 SHOULD-1)', async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			p.link.drop((m) => m.from === A && phaseOf(m) === PHASE.layout_ack, true);
			addAt(p, O, 1, PAIR_HEIGHT + 400);
			await settleLong(p);
			addAt(p, O, 2, PAIR_HEIGHT + 30);
			addAt(p, O, 3, PAIR_HEIGHT + 40);
			await settleLong(p);
			// Restarted, the peer away: the block pass knows the channel only
			// from the start pass.
			p.crash(O);
			const first: string[] = [];
			neverOffered(p.managers[O], first, () => true);
			deliverAllOf(p.managers[O])();
			await settleLong(p);
			p.managers[O].handleNewBlock(PAIR_HEIGHT + 6);
			await settleLong(p);
			expect(closesOf(p.stores[O], p.id)).to.deep.equal([
				{ serial: 1, ids: ['1', '2'], cause: 'expiry', height: '1' }
			]);
			expect(acksOf(p.stores[O], p.id)).to.deep.equal([]);
			expect(p.errors[O]).to.include(
				'Error: Asset HTLC never-offered delivery failed: listener down'
			);
			// Restarted again: the start pass delivers both, before any peer.
			p.crash(O);
			const second: string[] = [];
			neverOffered(p.managers[O], second);
			deliverAllOf(p.managers[O])();
			await settleLong(p);
			expect(second).to.deep.equal(tag(p, 1, 2));
			expect(acksOf(p.stores[O], p.id)).to.deep.equal([
				{ closed: 1, index: 0 },
				{ closed: 1, index: 1 }
			]);
			expect(pendingOf(p.stores[O], p.id)).to.deep.equal(['add 0']);
		});
	});

	it("S3. the start pass reports a channel it cannot read and goes on to the next: one channel never stops the node's start (diff review recheck NOTE-2)", async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			declare(p);
			const m = p.managers[p.opener];
			const store = p.stores[p.opener];
			const real = store.loadFinalDaemonOpenings();
			const broken = 'ee'.repeat(32);
			const stubs = [
				sinon.stub(store, 'loadFinalDaemonOpenings').returns([
					{
						...real[0],
						candidate: { ...real[0].candidate, channelId: broken }
					},
					...real
				]),
				sinon
					.stub(
						m as unknown as Record<string, (id: string) => boolean>,
						'assetPaymentsChannel'
					)
					.callsFake((id: string): boolean => {
						if (id === broken) throw new Error('channel unreadable');
						return id === p.id;
					})
			];
			const transport = (
				m as unknown as { assetUpdates: { deliver(id: string): void } }
			).assetUpdates;
			const deliver = sinon.stub(transport, 'deliver');
			const seen: string[] = [];
			m.on('error', (id: Buffer | null, reason: string): void => {
				seen.push(String(id?.toString('hex')) + ' ' + reason);
			});
			try {
				expect((): void => m.deliverAssetSpliceUpdates()).to.not.throw();
			} finally {
				for (const x of stubs) x.restore();
				deliver.restore();
			}
			expect(seen).to.deep.equal([broken + ' channel unreadable']);
			expect(deliver.args).to.deep.equal([[p.id]]);
		});
	});

	it('S2. the node calls the start pass once at its restore, after the async payments reconcile and before any peer', () => {
		const order: string[] = [];
		const reconcile = AsyncPaymentManager.prototype.reconcile;
		const stubs = [
			sinon
				.stub(
					ChannelManager.prototype as unknown as Record<string, () => void>,
					'deliverAssetSpliceUpdates'
				)
				.callsFake((): void => {
					order.push('deliver');
				}),
			sinon
				.stub(AsyncPaymentManager.prototype, 'reconcile')
				.callsFake(function (this: AsyncPaymentManager) {
					order.push('reconcile');
					return reconcile.call(this);
				})
		];
		try {
			const n = finalTestNode(5);
			n.close();
		} finally {
			for (const x of stubs) x.restore();
		}
		expect(order.filter((x) => x === 'deliver')).to.have.length(1);
		expect(order.slice(0, 2)).to.deep.equal(['reconcile', 'deliver']);
	});
});
