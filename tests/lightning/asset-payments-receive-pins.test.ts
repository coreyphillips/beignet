/**
 * #2187 Step 4b: pins for the survivors of the worker's mutation check
 * (the worker's mutants-<head>.log names each), over an asset channel of
 * the private splice profile.
 *
 * - P1: an add with no host record gives the host no hostRecord key.
 * - P2: assetPaymentsReceivedHtlc's `resolved`: 'fulfill' after a fulfil's
 *   admission, 'fail' after a fail and after a malformed fail.
 * - P3: assetPaymentsReceiving's conditions: each of the exchanged ready,
 *   an exit, a conversion refusal, a conversion hold and the funding
 *   verified takes `later` away; `maxHtlcs` is the fewer of the two limits.
 * - P4: a peer's fulfil of this side's HTLC delivered in the pass that
 *   resolves the peer's HTLC of the same id still reaches the payment.
 * - P5: the add a consumer resolves in its pass is acked in that pass.
 * - P6: with the switch off, and with it on and a host without the
 *   version, a block reads neither new manager read.
 *
 * Texts are literals.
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
import { requestExit } from './helpers/asset-payments-outbox';
import { deliveriesOf } from './helpers/asset-payments-delivery';
import {
	internals,
	payInvoice,
	peerAdd,
	profileNodePair,
	profileNodeWorld,
	receivedOf,
	receivingOf,
	sendProfile
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { sha256 } from '../../src/lightning/crypto/provider';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

/** Count the calls of a manager's methods while `f` runs. */
async function managerCalls(
	m: unknown,
	names: string[],
	f: () => Promise<void> | void
): Promise<Record<string, number>> {
	const own = m as Record<string, unknown>;
	const counts: Record<string, number> = {};
	const kept: [string, boolean, unknown][] = [];
	for (const name of names) {
		counts[name] = 0;
		kept.push([
			name,
			Object.prototype.hasOwnProperty.call(own, name),
			own[name]
		]);
		const real = own[name] as ((...a: unknown[]) => unknown) | undefined;
		own[name] = (...a: unknown[]): unknown => {
			counts[name]++;
			return real?.apply(m, a);
		};
	}
	try {
		await f();
	} finally {
		for (const [name, has, before] of kept)
			if (has) own[name] = before;
			else delete own[name];
	}
	return counts;
}

describe('Routed asset payments: pins of the Step 4b mutation check (#2187 Step 4b, P1 to P6)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-pins-');
	afterEach(() => s.release());

	it('P1. an add with no host record gives the host no hostRecord key', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p1'
			});
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			expect(w.asked[R].length).to.equal(1);
			expect('hostRecord' in w.asked[R][0]).to.equal(false);
			w.close();
		});
	});

	it("P2. assetPaymentsReceivedHtlc reads 'fulfill' after a fulfil's admission, and 'fail' after a fail and a malformed fail", async () => {
		await withPaymentsSwitch(async () => {
			// The restore pass held (#2187 Step 7, 7c): the first dispatch
			// after the build waits for a block, so the adds stay undecided.
			const w = await profileNodeWorld(s, {
				generation: 5,
				restoreHeld: true
			});
			for (const n of [70, 71, 72])
				expect(
					peerAdd(w, { hash: hashOf(n), secret: Buffer.alloc(32, 9) }).ok
				).to.equal(true);
			await w.settle();
			const read = (id: bigint): string =>
				String(receivedOf(w.manager, w.p.channelId, id)?.resolved);
			expect([0n, 1n, 2n].map(read)).to.deep.equal([
				'undefined',
				'undefined',
				'undefined'
			]);
			expect(
				w.manager.fulfillHtlc(w.p.channelId, 0n, preimageOf(70)).ok
			).to.equal(true);
			expect(
				w.manager.failHtlc(w.p.channelId, 1n, Buffer.from('10070000', 'hex')).ok
			).to.equal(true);
			expect(
				w.manager.failMalformedHtlc(
					w.p.channelId,
					2n,
					sha256(Buffer.alloc(1366)),
					0x8000 | 0x4000 | 5
				).ok
			).to.equal(true);
			expect([0n, 1n, 2n].map(read)).to.deep.equal(['fulfill', 'fail', 'fail']);
			w.close();
		});
	});

	it('P3. assetPaymentsReceiving: the exchanged ready, an exit, a conversion refusal, a conversion hold and the funding verified each take `later` away; maxHtlcs is the fewer limit', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const m = w.manager as unknown as Record<string, unknown> & {
				assetConversion: Record<string, unknown>;
			};
			const store = w.store(w.N) as unknown as Record<string, unknown>;
			const read = (): unknown => receivingOf(w.manager, w.p.channelId);
			expect(read()).to.deep.equal({ now: true, later: false, maxHtlcs: 20 });
			w.cut();
			expect(read()).to.deep.equal({ now: false, later: true, maxHtlcs: 20 });
			const loadOpening = (
				store.loadFinalDaemonOpening as (id: string) => Record<string, unknown>
			).bind(w.store(w.N));
			const later = (stub: () => () => void): unknown => {
				const undo = stub();
				try {
					return (read() as { later: boolean }).later;
				} finally {
					undo();
				}
			};
			const own =
				(target: Record<string, unknown>, name: string, value: unknown) =>
				(): (() => void) => {
					const has = Object.prototype.hasOwnProperty.call(target, name);
					const before = target[name];
					target[name] = value;
					return (): void => {
						if (has) target[name] = before;
						else delete target[name];
					};
				};
			expect(
				later(
					own(store, 'loadFinalDaemonOpening', (id: string) => ({
						...loadOpening(id),
						readyExchanged: undefined
					}))
				),
				'ready not exchanged'
			).to.equal(false);
			expect(
				later(own(m, 'conversionRefusal', () => 'a conversion holds it')),
				'a conversion refusal'
			).to.equal(false);
			expect(
				later(own(m.assetConversion, 'held', () => true)),
				'a conversion hold'
			).to.equal(false);
			expect(
				later(own(m, 'assetUpdateHeight', () => undefined)),
				'funding not verified'
			).to.equal(false);
			const undo = own(store, 'loadFinalDaemonOpening', (id: string) => {
				const o = loadOpening(id) as {
					session: { updateLimits: { local: object; remote: object } };
				};
				return {
					...o,
					session: {
						...o.session,
						updateLimits: {
							local: { ...o.session.updateLimits.local, maxAcceptedHtlcs: 3 },
							remote: { ...o.session.updateLimits.remote, maxAcceptedHtlcs: 20 }
						}
					}
				};
			})();
			expect((read() as { maxHtlcs: number }).maxHtlcs).to.equal(3);
			undo();
			expect(read()).to.deep.equal({ now: false, later: true, maxHtlcs: 20 });
			requestExit(w.store(w.N) as SqliteStorage, w.p.id);
			expect(read(), 'an exit').to.deep.equal({
				now: false,
				later: false,
				maxHtlcs: 20
			});
			w.close();
		});
	});

	it("P4. the peer's fulfil of the node's HTLC 0, delivered in the pass that fails the peer's HTLC 0, still completes the node's payment", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, {
				generation: 5,
				verifyAtBuild: true
			});
			expect(sendProfile(w, 80).status).to.equal('PENDING');
			await w.settle();
			let down = true;
			w.manager.prependListener('htlc:forwarded', (): void => {
				if (down) throw new Error('consumer down');
			});
			w.manager.prependListener('htlc:fulfilled', (): void => {
				if (down) throw new Error('consumer down');
			});
			// Round 1: the peer's add 0, a hash the node does not know.
			expect(
				peerAdd(w, { hash: hashOf(81), secret: Buffer.alloc(32, 9) }).ok
			).to.equal(true);
			await w.settle();
			// Round 2: the peer's fulfil of the node's HTLC 0.
			expect(w.peer.fulfillHtlc(w.p.channelId, 0n, preimageOf(80)).ok).to.equal(
				true
			);
			await w.settle();
			expect(
				internals(w.node).payments.get(hashOf(80).toString('hex'))?.status
			).to.equal('PENDING');
			down = false;
			await w.block();
			await w.settle();
			expect(
				internals(w.node).payments.get(hashOf(80).toString('hex'))?.status
			).to.equal('COMPLETED');
			w.close();
		});
	});

	it('P5. the peer add a consumer of the pass resolves is acked in that pass, with no round after it', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, {
				generation: 5,
				verifyAtBuild: true
			});
			w.manager.on('htlc:forwarded', (_c: Buffer, id: bigint): void => {
				if (id !== 0n) return;
				// No round of the node's after this pass: its messages are held.
				w.p.link.hold((msg) => msg.from === w.N);
				w.manager.failHtlc(w.p.channelId, 1n, Buffer.from('10070000', 'hex'));
			});
			expect(
				[
					peerAdd(w, { hash: hashOf(90), secret: Buffer.alloc(32, 9) }),
					peerAdd(w, { hash: hashOf(91), secret: Buffer.alloc(32, 9) })
				].map((r) => r.ok)
			).to.deep.equal([true, true]);
			await w.settle();
			expect(deliveriesOf(w.store(w.N), w.p.id).payments).to.deep.equal([]);
			w.p.link.clearRules();
			w.p.link.release();
			await w.settle();
			w.close();
		});
	});

	it('P6. with the switch off, and with it on and a host without the version, a block calls neither assetPaymentsChannelInfo nor assetPaymentsReceiving', async () => {
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// builds its world with the switch off itself, as at the base.
		await withPaymentsSwitchOff(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const names = ['assetPaymentsChannelInfo', 'assetPaymentsReceiving'];
			expect(
				await managerCalls(w.manager, names, () => w.block())
			).to.deep.equal({
				assetPaymentsChannelInfo: 0,
				assetPaymentsReceiving: 0
			});
			await withPaymentsSwitch(async () => {
				const host = w.p.dualFunding[w.N] as unknown as Record<string, unknown>;
				const nodeHost = (
					w.node as unknown as {
						auxiliaryChannels: { dualFunding: Record<string, unknown> };
					}
				).auxiliaryChannels.dualFunding;
				const version = host.assetSplicePaymentsVersion;
				delete host.assetSplicePaymentsVersion;
				delete nodeHost.assetSplicePaymentsVersion;
				try {
					expect(
						await managerCalls(w.manager, names, () => w.block())
					).to.deep.equal({
						assetPaymentsChannelInfo: 0,
						assetPaymentsReceiving: 0
					});
				} finally {
					host.assetSplicePaymentsVersion = version;
					nodeHost.assetSplicePaymentsVersion = version;
				}
			});
			w.close();
			void ASSET;
		});
	});
});
