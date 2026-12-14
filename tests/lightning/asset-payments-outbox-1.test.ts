/**
 * #2187 Step 3b1, contract section 15 with v1.1: admission to the outbox,
 * between two update transports with an outbox port each
 * (helpers/asset-payments-outbox.ts), generation 5, side 0 the opener.
 *
 * - O1: each refusal of section 2 (checks 1 to 9, one case each) answers
 *   its text and leaves the journal as it was; an admitted add answers ok
 *   only with its record on disk (v1.1 MUST-6). Since #2187 Step 6a
 *   (section 1) check 4 refuses adds only: a fulfil, a fail and a
 *   malformed fail of a peer HTLC are admitted after an exit.
 * - O1b: the wallet insert throws after the device commit: ok, and the add
 *   commits under its id (v1.1 MUST-6).
 * - O3: a repeated fulfil, fail and malformed fail is ok and writes
 *   nothing, before and after commit; a second, different one is refused.
 * - O6: with the profile and no pair, a start takes fee changes only, and
 *   the pending outbox add keeps its id (v1.1 MUST-3).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import {
	PHASE,
	encodeIntent,
	fail,
	fulfil,
	malformed,
	onionOf,
	recordOf,
	v1Add,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	outboxWorld,
	requestExit,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import { deviceAuthority } from './helpers/channel-type-record';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';

const T1 = 'Asset HTLC parameters cannot be admitted';
const T2 = 'Asset HTLC adds need the payments pair with the peer';
const T3 = 'Asset HTLC ids wait for never-offered deliveries';
const T4 = 'Asset channel exit requested: no change is admitted';
const T6 = 'Multiple resolutions for one HTLC';
const HELD = 'A conversion of this channel is in progress';
const SHA = Buffer.alloc(32, 0x5a);

/** An add of side 0 at `id`, payment `n`. */
const add = (
	id: bigint,
	n: number,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, undefined, { amountMsat: 1_000_000n, ...options });

/** Side 1 adds peer HTLCs `ids` to side 0, committed on both sides. */
async function peerAdds(w: IOutboxWorld, ...ids: bigint[]): Promise<void> {
	for (const id of ids) {
		expect(w.admit(1, add(id, 100 + Number(id)), id)).to.deep.equal({
			ok: true
		});
		await w.drain();
	}
	expect(w.queued(1)).to.deep.equal([]);
}

/** Expect side 0 to refuse `change` with `text`, writing nothing. */
function refused(
	w: IOutboxWorld,
	change: AssetUpdateChange,
	expected: bigint | undefined,
	text: string
): void {
	const before = w.journal(0).length;
	expect(w.admit(0, change, expected)).to.deep.equal({
		ok: false,
		error: text
	});
	expect(w.journal(0).length, 'nothing written').to.equal(before);
}

describe('Routed asset payments: admission to the outbox (#2187 Step 3b1, section 15, O1, O1b, O3 and O6)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	describe('O1. each refusal of section 2 answers its text and writes nothing', () => {
		it('check 1: an add with no expectedHtlcId, or another id than the next, is refused T1', async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				w.heights[0] = undefined;
				expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
				refused(w, add(1n, 2), undefined, T1);
				refused(w, add(0n, 2), 0n, T1);
				refused(w, add(2n, 2), 2n, T1);
				expect(w.nextId(0)).to.equal(1n);
			});
		});

		it('check 4 (before check 2, v1.1 NIT-1): with an exit requested an add is refused T4 and a resolution is admitted (#2187 Step 6a, section 1)', async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				await peerAdds(w, 0n, 1n, 2n);
				requestExit(w.store(0), w.id);
				w.payments[0] = false;
				refused(w, add(0n, 1), 0n, T4);
				// Step 6a, section 1: each resolution on its own peer HTLC is
				// admitted and written after the exit.
				expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
				expect(w.queued(0)).to.deep.equal(['fulfill 0']);
				expect(w.admit(0, fail(1n))).to.deep.equal({ ok: true });
				expect(w.queued(0)).to.deep.equal(['fulfill 0', 'fail 1']);
				expect(
					w.admit(0, malformed('peer', 2n, SHA, 0x8000 | 4))
				).to.deep.equal({ ok: true });
				expect(w.queued(0)).to.deep.equal([
					'fulfill 0',
					'fail 1',
					'malformed 2'
				]);
			});
		});

		it('check 2: an add without the pair is refused T2; a resolution without it is admitted', async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				await peerAdds(w, 0n);
				w.payments[0] = false;
				refused(w, add(0n, 1), 0n, T2);
				w.heights[0] = undefined;
				expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
				expect(w.queued(0)).to.deep.equal(['fulfill 0']);
			});
		});

		it("check 3: the conversion's refusal answers every change with its text, and its hold refuses an add", async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				await peerAdds(w, 0n);
				w.refusals[0] = 'The conversion keeps the channel quiet';
				refused(w, add(0n, 1), 0n, 'The conversion keeps the channel quiet');
				refused(
					w,
					fulfil(0n, 100),
					undefined,
					'The conversion keeps the channel quiet'
				);
				w.refusals[0] = undefined;
				w.holds[0] = true;
				refused(w, add(0n, 1), 0n, HELD);
			});
		});

		it('check 5: an add is refused T3 while a never-offered delivery is unacked, and admitted at the lowest closed id once it is', async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				w.heights[0] = undefined;
				expect(
					w.admit(0, add(0n, 1, { cltvExpiry: 600930 }), 0n)
				).to.deep.equal({ ok: true });
				w.throwNext(0);
				w.tips[0] = 600906;
				w.block(0);
				await w.drain();
				expect(w.closes(0)).to.have.length(1);
				expect(w.acks(0)).to.deep.equal([]);
				expect(w.nextId(0)).to.equal(0n);
				w.tips[0] = undefined;
				refused(w, add(0n, 2), 0n, T3);
				w.block(0);
				await w.drain();
				expect(w.acks(0)).to.deep.equal([{ closed: 1, index: 0 }]);
				expect(w.admit(0, add(0n, 2), 0n)).to.deep.equal({ ok: true });
			});
		});

		it("check 6: an add's own parameters, each refused T1: 0 and 484 issuances, a 1,365-byte onion, a 1,025-byte record, a carrier under the larger dust limit, and expiries at tip + 24, past tip + 5,040, at 500,000,000 and not an integer, and a tip of 0", async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				const id = (k: number): string => k.toString(16).padStart(64, '0');
				for (const change of [
					add(0n, 1, { allocations: [] }),
					add(0n, 1, {
						allocations: Array.from({ length: 484 }, (_, k) => ({
							assetId: id(k + 1),
							units: 1n
						}))
					}),
					{ ...add(0n, 1), onion: onionOf(1).subarray(1) } as AssetUpdateChange,
					v2Add(0n, 1, recordOf(1, 1025), { amountMsat: 1_000_000n }),
					add(0n, 1, { amountMsat: 999_999n }),
					add(0n, 1, { cltvExpiry: 600924 }),
					add(0n, 1, { cltvExpiry: 605941 }),
					add(0n, 1, { cltvExpiry: 500000000 }),
					add(0n, 1, { cltvExpiry: 600950.5 })
				])
					refused(w, change, 0n, T1);
				w.tips[0] = 0;
				refused(w, add(0n, 1, { cltvExpiry: 1000 }), 0n, T1);
				w.tips[0] = undefined;
				// At the bounds: 1 and 483 issuances, a 1,024-byte record, the
				// dust limit, tip + 25 and tip + 5,040.
				w.heights[0] = undefined;
				for (const [k, change] of [
					add(0n, 1, {
						allocations: Array.from({ length: 483 }, (_, j) => ({
							assetId: id(j + 1),
							units: 1n
						})),
						cltvExpiry: 600925
					}),
					v2Add(1n, 2, recordOf(2, 1024), {
						amountMsat: 1_000_000n,
						cltvExpiry: 605940
					})
				].entries())
					expect(w.admit(0, change, BigInt(k))).to.deep.equal({ ok: true });
			});
		});

		it("check 7: the node's own HTLCs, committed and pending, at its bound: the overlay's text", async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
				await w.drain();
				w.heights[0] = undefined;
				expect(w.admit(0, add(1n, 2), 1n)).to.deep.equal({ ok: true });
				w.maxHtlcs[0] = 2;
				refused(
					w,
					add(2n, 3),
					2n,
					'This node has 2 asset HTLCs of its own open on the channel and offers no more than 2 at once: the payment can be sent once one of them has ended'
				);
			});
		});

		it('check 8: a different resolution of an HTLC that already has one is refused T6', async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				await peerAdds(w, 0n);
				w.heights[0] = undefined;
				expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
				refused(w, fail(0n), undefined, T6);
				refused(w, fulfil(0n, 7), undefined, T6);
			});
		});

		it("check 9: the ledger after every pending change at block 0 answers its text: the author, the peer's limits, the reserve, an unknown HTLC, a wrong preimage, and a busy funding (v1.1 SHOULD-3)", async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				await peerAdds(w, 0n);
				w.heights[0] = undefined;
				refused(
					w,
					add(0n, 1, { offeredBy: 'peer' }),
					0n,
					'Peer cannot authorize another wallet commitment change'
				);
				refused(
					w,
					{
						...(fulfil(0n, 100) as object),
						offeredBy: 'local'
					} as AssetUpdateChange,
					undefined,
					'Peer cannot authorize another wallet commitment change'
				);
				refused(
					w,
					add(0n, 1, { amountMsat: 1n << 40n }),
					0n,
					'Asset HTLC exceeds negotiated live-view limits'
				);
				refused(
					w,
					add(0n, 1, { amountMsat: 95_000_000n }),
					0n,
					'Splice breaches the channel reserve or commitment fee budget'
				);
				refused(
					w,
					fail(9n),
					undefined,
					'Unknown or uncommitted asset HTLC removal'
				);
				refused(w, fulfil(0n, 7), undefined, 'Invalid asset HTLC resolution');
				// The pending changes count: adds of 60,000,000 and 50,000,000
				// msat each fit alone, not together.
				expect(
					w.admit(0, add(0n, 1, { amountMsat: 60_000_000n }), 0n)
				).to.deep.equal({ ok: true });
				refused(
					w,
					add(1n, 2, { amountMsat: 50_000_000n }),
					1n,
					'Asset HTLC exceeds negotiated live-view limits'
				);
				const store = w.store(0);
				const info = store.loadAssetSpliceFundingInfo.bind(store);
				const stub = sinon
					.stub(store, 'loadAssetSpliceFundingInfo')
					.callsFake((id: string) => ({ ...info(id), reconciliation: true }));
				try {
					refused(
						w,
						fail(0n),
						undefined,
						'Asset funding membership is under reconciliation'
					);
				} finally {
					stub.restore();
				}
			});
		});

		it('an admitted add answers ok only once its record is on disk: the record, a refusal when the append fails before the device, and ok when the append fails after it or the journal cannot be read again (v1.1 MUST-6)', async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				w.heights[0] = undefined;
				const change = add(0n, 1);
				expect(w.admit(0, change, 0n)).to.deep.equal({ ok: true });
				expect(w.journal(0).at(-1)).to.deep.equal({
					kind: 'asset-update-outbox',
					bytes: encodeIntent(w.id, true, [change], 2).toString('hex')
				});
				const store = w.store(0);
				const authority = deviceAuthority(store);
				const commit = authority.commitLifecycleEntry.bind(authority);
				// Before the device: nothing is written, and the throw answers.
				let stub = sinon
					.stub(authority, 'commitLifecycleEntry')
					.callsFake((): void => {
						throw new Error('device unavailable');
					});
				try {
					refused(w, add(1n, 2), 1n, 'device unavailable');
				} finally {
					stub.restore();
				}
				// After the device, with the journal unreadable again: ok.
				const read = store.readAssetSpliceJournal.bind(store);
				let failing = false;
				const reader = sinon.stub(store, 'readAssetSpliceJournal').callsFake(((
					id: string
				) => {
					if (failing) throw new Error('journal unreadable');
					return read(id);
				}) as typeof store.readAssetSpliceJournal);
				stub = sinon
					.stub(authority, 'commitLifecycleEntry')
					.callsFake((slot: string, encoded: string): void => {
						commit(slot, encoded);
						failing = true;
						throw new Error('wallet insert failed');
					});
				try {
					expect(w.admit(0, add(1n, 2), 1n)).to.deep.equal({ ok: true });
				} finally {
					stub.restore();
					reader.restore();
				}
				expect(w.queued(0)).to.deep.equal(['add 0', 'add 1']);
			});
		});
	});

	it('O1b. the wallet insert throws after the device commit: admit answers ok, the next read brings the record in, and the add commits under its id', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			const store = w.store(0);
			const authority = deviceAuthority(store);
			const commit = authority.commitLifecycleEntry.bind(authority);
			let once = true;
			const stub = sinon
				.stub(authority, 'commitLifecycleEntry')
				.callsFake((slot: string, encoded: string): void => {
					commit(slot, encoded);
					if (once) {
						once = false;
						throw new Error('wallet insert failed');
					}
				});
			try {
				expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			} finally {
				stub.restore();
			}
			expect(w.outboxRecords(0)).to.equal(1);
			await w.drain();
			expect([w.headText(0), w.headText(1)]).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
			expect(
				w.head(0).committed!.htlcs.map((h) => h.offeredBy + '/' + h.id)
			).to.deep.equal(['local/0']);
			expect(w.queued(0)).to.deep.equal([]);
		});
	});

	it('O3. a second identical fulfil, fail and malformed fail answer ok and write nothing, before and after their round commits; a fulfil after a fail, and the reverse, answer T6', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await peerAdds(w, 0n, 1n, 2n);
			w.heights[0] = undefined;
			const fulfil0 = fulfil(0n, 100),
				fail1 = fail(1n),
				bad2 = malformed('peer', 2n, SHA, 0x8000 | 5);
			for (const c of [fulfil0, fail1, bad2])
				expect(w.admit(0, c)).to.deep.equal({ ok: true });
			const records = w.outboxRecords(0);
			const again = (): void => {
				for (const c of [fulfil0, fail1, bad2])
					expect(w!.admit(0, c)).to.deep.equal({ ok: true });
				// A malformed fail equals its 34-byte fail.
				const code = Buffer.alloc(2);
				code.writeUInt16BE(0x8000 | 5);
				expect(w!.admit(0, fail(2n, Buffer.concat([SHA, code])))).to.deep.equal(
					{ ok: true }
				);
				expect(w!.outboxRecords(0), 'nothing written').to.equal(records);
				refused(w!, fail(0n), undefined, T6);
				refused(w!, fulfil(1n, 101), undefined, T6);
				refused(w!, fulfil(2n, 102), undefined, T6);
			};
			again();
			expect(w.queued(0)).to.deep.equal(['fulfill 0', 'fail 1', 'malformed 2']);
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(w.headText(0)).to.equal('next=5 inProgress=false');
			expect(w.queued(0)).to.deep.equal([]);
			again();
			expect(w.headText(0)).to.equal('next=5 inProgress=false');
		});
	});

	it('O6. with the profile and no pair, a start with an add or a fulfil is refused with the fee-only text, and the pending outbox add keeps its id (v1.1 MUST-3)', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await peerAdds(w, 0n);
			// Side 0's round with its add stands unacknowledged.
			w.dropPhases(0, PHASE.layout);
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.remembered(0, 2)?.entry.origin).to.equal(true);
			w.payments[0] = w.payments[1] = false;
			const text =
				'rejected: Asset update starts take fee changes only with the payments pair';
			expect(
				await w.start(0, [v1Add(0n, 9, { amountMsat: 1_000_000n })])
			).to.equal(text);
			expect(await w.start(0, [fulfil(0n, 100)])).to.equal(text);
			expect(w.nextId(0)).to.equal(1n);
			expect(w.queued(0)).to.deep.equal(['add 0']);
			// Off the profile the start is as before: the standing record wins.
			w.enabled[0] = false;
			expect(await w.start(0, [fulfil(0n, 100)])).to.equal(
				'rejected: Another asset update has priority at this height'
			);
		});
	});
});
