/**
 * #2187 Step 3b1, contract section 15 with v1.1: ids and done of the
 * outbox, between two update transports with an outbox port each
 * (helpers/asset-payments-outbox.ts), side 0 the opener.
 *
 * - O2 (5, 6): the next id is the committed next id plus the pending adds,
 *   and an admitted add commits under its id after a host fault after the
 *   offer, a disconnect and a lost crossing.
 * - O4: done after both revocations, with no record of its own.
 */
import { expect } from 'chai';
import {
	PHASE,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';

const T1 = 'Asset HTLC parameters cannot be admitted';
const add = (
	id: bigint,
	n: number,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, undefined, { amountMsat: 1_000_000n, ...options });
const heads = (w: IOutboxWorld): string[] => [w.headText(0), w.headText(1)];
/** Side i's own HTLC ids in its committed state. */
const ownCommitted = (w: IOutboxWorld, i: number): string[] =>
	(w.head(i).committed?.htlcs ?? [])
		.filter((h) => h.offeredBy === 'local')
		.map((h) => h.id);
describe('Routed asset payments: ids, done and crossings of the outbox (#2187 Step 3b1, section 15, O2 and O4)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	for (const g of [5, 6] as const)
		it(`O2 (generation ${g}). the next id is the committed next id plus the pending adds; a wrong or absent id is refused T1; an admitted add commits under its id after a host fault after the offer, a disconnect and a lost crossing`, async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ generation: g, payments: [true, true] });
				w.heights[0] = undefined;
				for (const k of [0n, 1n])
					expect(w.admit(0, add(k, Number(k) + 1), k)).to.deep.equal({
						ok: true
					});
				expect(w.nextId(0)).to.equal(2n);
				for (const e of [undefined, 0n, 1n, 3n])
					expect(w.admit(0, add(2n, 3), e)).to.deep.equal({
						ok: false,
						error: T1
					});
				w.heights[0] = 600900;
				w.block(0);
				await w.drain();
				expect(heads(w)).to.deep.equal([
					'next=2 inProgress=false',
					'next=2 inProgress=false'
				]);
				expect(w.nextId(0)).to.equal(2n);
				// A host fault after the offer, at the peer: replayed at a
				// reestablish once the host recovers.
				const host = w.hosts[1];
				const sign = host.signAssetUpdateViews.bind(host);
				let faulty = true;
				host.signAssetUpdateViews = async (round): Promise<Buffer> => {
					if (faulty) throw new Error('The host fault');
					return sign(round);
				};
				expect(w.admit(0, add(2n, 3), 2n)).to.deep.equal({ ok: true });
				await w.drain();
				expect(w.errors[1]).to.include('Error: The host fault');
				expect(w.nextId(0)).to.equal(3n);
				faulty = false;
				await w.reconnect();
				expect(ownCommitted(w, 0)).to.deep.equal(['0', '1', '2']);
				// A disconnect mid-round.
				w.dropNext(1, (m) => m.phase === PHASE.authorization);
				expect(w.admit(0, add(3n, 4), 3n)).to.deep.equal({ ok: true });
				await w.drain();
				expect(w.headText(0)).to.equal('next=3 inProgress=true');
				await w.reconnect();
				expect(ownCommitted(w, 0)).to.deep.equal(['0', '1', '2', '3']);
				// A lost crossing: the acceptor's add commits at the next height
				// under the id it was admitted at.
				const h = w.head(0).nextNumber;
				expect(w.admit(1, add(0n, 10), 0n)).to.deep.equal({ ok: true });
				expect(w.admit(0, add(4n, 5), 4n)).to.deep.equal({ ok: true });
				await w.drain();
				expect(w.errors[0]).to.include(
					'Error: Another asset update has priority at this height'
				);
				expect(w.remembered(1, h)?.entry.origin).to.equal(false);
				expect(w.remembered(1, h + 1n)?.entry.origin).to.equal(true);
				expect(ownCommitted(w, 1)).to.deep.equal(['0']);
				expect(ownCommitted(w, 0)).to.deep.equal(['0', '1', '2', '3', '4']);
				expect(w.queued(0)).to.deep.equal([]);
				expect(w.queued(1)).to.deep.equal([]);
			});
		});

	it("O4. an add is done once both revocations are on disk, with no record of its own; a round secured without the peer's revocation keeps it pending", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(1, (m) => m.type === 133);
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			const from = w.journal(0).length;
			await w.drain();
			expect(w.stages(0, 1)).to.include('local-revoke');
			expect(w.stages(0, 1)).to.not.include('peer-revoke');
			expect(w.records(0, 'asset-update-secured', 1)).to.have.length(1);
			expect(w.queued(0)).to.deep.equal(['add 0']);
			expect(w.nextId(0)).to.equal(1n);
			await w.reconnect();
			expect(w.stages(0, 1)).to.include('peer-revoke');
			expect(w.queued(0)).to.deep.equal([]);
			expect(w.nextId(0)).to.equal(1n);
			// No record for "done"; the reestablish's first delivery pass
			// writes the delivery start (#2187 Step 3b2, section 8 step 1).
			// The first round stores each funding's bundle once (#2334).
			expect([
				...new Set(
					w
						.journal(0)
						.slice(from)
						.map((r) => r.kind)
				)
			]).to.have.members([
				'asset-update-peer',
				'asset-update-bundle',
				'asset-update-stage',
				'asset-update-secured',
				'asset-update-delivery-start'
			]);
		});
	});
});
