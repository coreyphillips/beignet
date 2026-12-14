/**
 * #2187 Step 3a, contract section 11, the version rules between two update
 * transports (P1's world, helpers/asset-payments-round.ts): section 4 with
 * v1.1 SHOULD-1, SHOULD-5 and SHOULD-6.
 *
 * - V1: no pair: version 1 only, a malformed fail as a 34-byte fail.
 * - V2: a version 1 intent from a peer with the pair is taken.
 * - V3: exact replays in either version, and each round commits.
 * - V4: an upgrade with a version 1 intent in flight.
 * - V5: the opener's drop and its replacement, also across a restart.
 * - V6: the acceptor's unacknowledged version 2 intent, the pair lost.
 * - V7: the head's standing version 2 record of the peer.
 * - V8: `startAssetSpliceUpdate` takes fee changes only with the pair.
 */
import { expect } from 'chai';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import {
	fail,
	fee,
	fulfil,
	layoutsOf,
	malformed,
	malformedOf,
	paymentsWorld,
	v1Add,
	v2Add,
	withPaymentsSwitch,
	type PaymentsWorld
} from './helpers/asset-payments-round';

const SHA = Buffer.alloc(32, 0x11);
type Add = AssetUpdateChange & { onion?: Buffer; hostRecord?: Buffer };
const addsOf = (changes: readonly AssetUpdateChange[]): Add[] =>
	changes.filter((c) => c.kind === 'add') as Add[];
const hex = (b: Buffer | undefined): string | undefined => b?.toString('hex');
/** Both heads as text. */
const heads = (w: PaymentsWorld): string[] => [w.headText(0), w.headText(1)];
/** Every complete layout a side sent, as its JSON. */
const sentLayouts = (w: PaymentsWorld, from?: number): unknown[][] =>
	layoutsOf(w.sent.filter((m) => from === undefined || m.from === from)).map(
		(b) => JSON.parse(b.toString()) as unknown[]
	);

describe('Routed asset payments: the version rules between two transports (#2187 Step 3a, section 11, V1 to V8)', function () {
	this.timeout(150000);
	let w: PaymentsWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it('V1. without the pair: a start with an add runs version 1; startPaymentRound refuses an add; a malformed fail goes as a 34-byte version 1 fail; every layout either side sends, also in a replay, is version 1', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [false, false] });
			expect(await w.start(0, [v1Add(0n, 61)])).to.equal('resolved');
			await w.drain();
			expect(w.stages(1, 1)).to.include('intent');
			expect(await w.pay(0, [v2Add(1n, 62)])).to.equal(
				'rejected: Asset HTLC adds need the payments pair with the peer'
			);
			expect(w.records(0, 'asset-update-peer', 2)).to.deep.equal([]);
			expect(await w.pay(1, [malformed('peer', 0n, SHA, 0xc005)])).to.equal(
				'resolved'
			);
			await w.drain();
			const r = w.remembered(0, 2)!;
			expect([r.version, r.changes[0].kind]).to.deep.equal([1, 'fail']);
			const reason = (r.changes[0] as { reason: Buffer }).reason;
			expect(reason.length).to.equal(34);
			const back = malformedOf(reason)!;
			expect([hex(back.sha256OfOnion), back.failureCode]).to.deep.equal([
				hex(SHA),
				0xc005
			]);
			// A replay after a reestablish.
			w.dropPhases(1);
			expect(await w.start(0, [fee(400)])).to.equal('resolved');
			await w.drain();
			w.deliverAll();
			await w.reconnect();
			expect(heads(w)).to.deep.equal([
				'next=4 inProgress=false',
				'next=4 inProgress=false'
			]);
			const layouts = sentLayouts(w);
			expect(layouts.length).to.be.at.least(4);
			expect(layouts.map((l) => l[0])).to.deep.equal(layouts.map(() => 1));
			expect(w.errors).to.deep.equal([[], []]);
		});
	});

	for (const g of [5, 6] as const)
		it(`V2 (generation ${g}). a version 1 intent from a peer with the pair is taken; its record reads version 1 and its add has no onion`, async () => {
			await withPaymentsSwitch(async () => {
				w = await paymentsWorld({ generation: g, payments: [false, true] });
				expect(await w.start(0, [v1Add(0n, 71)])).to.equal('resolved');
				await w.drain();
				expect(heads(w)).to.deep.equal([
					'next=2 inProgress=false',
					'next=2 inProgress=false'
				]);
				const r = w.remembered(1, 1)!;
				expect(r.version).to.equal(1);
				expect(addsOf(r.changes)[0].onion).to.equal(undefined);
				expect(w.stages(1, 1)).to.include('intent');
				expect(w.errors).to.deep.equal([[], []]);
			});
		});

	it('V3. a remembered intent replays its exact bytes after a reconnect, in version 2 (an add, then a fee only) and in version 1, and each round then commits', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			const rounds: [string, () => Promise<string>, number][] = [
				[
					'a version 2 add',
					(): Promise<string> => w!.pay(0, [v2Add(0n, 81)]),
					2
				],
				['a version 2 fee', (): Promise<string> => w!.start(0, [fee(400)]), 2],
				[
					'a version 1 add',
					(): Promise<string> => w!.start(0, [v1Add(1n, 82)]),
					1
				]
			];
			for (const [k, [label, run, version]] of rounds.entries()) {
				if (version === 1) w.payments.splice(0, 2, false, false);
				w.dropPhases(1);
				const mark = w.sent.length;
				expect(await run(), label).to.equal('resolved');
				await w.drain();
				const first = layoutsOf(w.sent.slice(mark).filter((m) => m.from === 0));
				expect(first, label + ': one layout').to.have.length(1);
				w.deliverAll();
				const replayMark = w.sent.length;
				await w.reconnect();
				const replays = layoutsOf(
					w.sent.slice(replayMark).filter((m) => m.from === 0)
				);
				expect(replays.length, label + ': replayed').to.be.at.least(1);
				for (const r of replays)
					expect(hex(r), label + ': the exact bytes').to.equal(hex(first[0]));
				expect(JSON.parse(first[0].toString())[0], label).to.equal(version);
				expect(heads(w), label + ' commits').to.deep.equal([
					`next=${k + 2} inProgress=false`,
					`next=${k + 2} inProgress=false`
				]);
			}
			expect(w.stages(0, 2)).to.include('intent-v2');
			expect(w.stages(0, 3)).to.include('intent');
		});
	});

	for (const g of [5, 6] as const)
		it(`V4 (generation ${g}). an upgrade: the opener's version 1 intent remembered before 465, never received, is taken once both inits carry 465 and commits as version 1`, async () => {
			await withPaymentsSwitch(async () => {
				w = await paymentsWorld({ generation: g, payments: [false, false] });
				w.dropPhases(0);
				expect(await w.start(0, [fee(400)])).to.equal('resolved');
				await w.drain();
				expect(w.records(1, 'asset-update-peer')).to.deep.equal([]);
				w.payments.splice(0, 2, true, true);
				w.deliverAll();
				await w.reconnect();
				expect(heads(w)).to.deep.equal([
					'next=2 inProgress=false',
					'next=2 inProgress=false'
				]);
				for (const i of [0, 1]) {
					expect(w.stages(i, 1), 'side ' + i).to.include('intent');
					expect(w.remembered(i, 1)!.version).to.equal(1);
				}
				expect(w.errors).to.deep.equal([[], []]);
			});
		});

	describe('V5. the opener loses the pair with a version 2 intent unacknowledged (P2 in version 2)', () => {
		const DROPPED =
			'Error: Asset update version 2 intent dropped: the payments pair is not negotiated';

		it('the acceptor acked and has no stage; the opener drops its intent and its replacement, its fulfil as version 1, replaces the record at the acceptor and commits', async () => {
			await withPaymentsSwitch(async () => {
				w = await paymentsWorld({ payments: [true, true] });
				expect(await w.pay(1, [v2Add(0n, 91)])).to.equal('resolved');
				await w.drain();
				w.dropPhases(1);
				expect(await w.pay(0, [fulfil(0n, 91), v2Add(0n, 92)])).to.equal(
					'resolved'
				);
				await w.drain();
				expect(w.stages(1, 2), 'the acceptor has no stage').to.deep.equal([]);
				expect(w.records(1, 'asset-update-peer', 2)).to.have.length(1);
				expect(w.headText(1), 'the acceptor counts the record').to.equal(
					'next=2 inProgress=true'
				);
				const dropped = w.remembered(0, 2)!.entry.attempt;
				w.payments.splice(0, 2, false, false);
				w.deliverAll();
				await w.reconnect();
				expect(
					w.records(0, 'asset-update-dropped', 2).map((r) => r.attempt)
				).to.deep.equal([dropped]);
				expect(w.errors[0]).to.deep.equal([DROPPED]);
				expect(heads(w)).to.deep.equal([
					'next=3 inProgress=false',
					'next=3 inProgress=false'
				]);
				for (const i of [0, 1]) {
					const r = w.remembered(i, 2)!;
					expect(
						[r.version, r.changes.map((c) => c.kind)],
						'side ' + i
					).to.deep.equal([1, ['fulfill']]);
					expect(w.stages(i, 2)).to.include('intent');
				}
				expect(w.errors[1]).to.deep.equal([]);
			});
		});

		it('with only adds the replacement is a fee round at the committed feerate; a restart of the opener between the drop and the replacement forms it at its next resume', async () => {
			await withPaymentsSwitch(async () => {
				w = await paymentsWorld({ payments: [true, true] });
				w.dropPhases(1);
				expect(await w.pay(0, [v2Add(0n, 93)])).to.equal('resolved');
				await w.drain();
				w.payments.splice(0, 2, false, false);
				w.heights[0] = undefined;
				w.deliverAll();
				await w.reconnect();
				expect(w.records(0, 'asset-update-dropped', 1)).to.have.length(1);
				expect(w.errors[0]).to.deep.equal([
					DROPPED,
					'Error: Asset update is waiting for verified live funding'
				]);
				expect(w.headText(1), 'the acceptor still holds the record').to.equal(
					'next=1 inProgress=true'
				);
				w.heights[0] = 600900;
				w.restart(0);
				await w.reconnect();
				expect(heads(w)).to.deep.equal([
					'next=2 inProgress=false',
					'next=2 inProgress=false'
				]);
				const terms = w.store(0).loadFinalOpeningSession(w.id)!.terms;
				for (const i of [0, 1]) {
					const r = w.remembered(i, 1)!;
					expect([r.version, r.changes], 'side ' + i).to.deep.equal([
						1,
						[{ kind: 'fee', feeratePerKw: terms.commitmentFeeratePerKw }]
					]);
				}
				expect(w.records(0, 'asset-update-dropped')).to.have.length(1);
			});
		});
	});

	it("V6. the acceptor's version 2 intent unacknowledged and the pair lost: no drop; an opener that remembers it takes the replay; one that does not answers layout_refused and the height is free", async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(0);
			expect(await w.pay(1, [v2Add(0n, 101)])).to.equal('resolved');
			await w.drain();
			expect(
				w.records(0, 'asset-update-peer', 1),
				'the opener remembers it'
			).to.have.length(1);
			w.payments.splice(0, 2, false, false);
			w.deliverAll();
			await w.reconnect();
			expect(w.records(1, 'asset-update-dropped')).to.deep.equal([]);
			expect(heads(w)).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
			expect(w.stages(0, 1)).to.include('intent-v2');
			expect(w.errors).to.deep.equal([[], []]);
			// The opener never got the next one.
			w.payments.splice(0, 2, true, true);
			w.dropPhases(1);
			expect(await w.pay(1, [v2Add(1n, 102)])).to.equal('resolved');
			await w.drain();
			expect(w.records(0, 'asset-update-peer', 2)).to.deep.equal([]);
			w.payments.splice(0, 2, false, false);
			w.deliverAll();
			await w.reconnect();
			const gate = 'Asset update intent version 2 needs the payments pair';
			expect(w.errors[0]).to.deep.equal(['Error: ' + gate]);
			expect(w.errors[1]).to.deep.equal([
				'Error: Asset update refused by the peer: ' + gate
			]);
			expect(w.records(1, 'asset-update-refused', 2)).to.have.length(1);
			expect(w.records(0, 'asset-update-peer', 2)).to.deep.equal([]);
			expect(w.remembered(1, 2)).to.equal(undefined);
			expect(heads(w)).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
			expect(await w.start(1, [v1Add(1n, 103)]), 'the height is free').to.equal(
				'resolved'
			);
			await w.drain();
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});

	it("V7. with an acceptor's version 2 record standing at the opener (4.4's window), the opener's starts and its asset splice guard are refused", async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(0);
			expect(await w.pay(1, [v2Add(0n, 111)])).to.equal('resolved');
			await w.drain();
			expect(w.stages(0, 1)).to.deep.equal([]);
			expect(w.headText(0)).to.equal('next=1 inProgress=true');
			expect(await w.start(0, [fee(400)])).to.equal(
				'rejected: Another asset update is awaiting settlement'
			);
			expect(await w.pay(0, [v2Add(0n, 112)])).to.equal(
				'rejected: Another asset update is awaiting settlement'
			);
			expect(w.guard(0)).to.equal(
				'refused: An asset commitment update is still in progress'
			);
		});
	});

	it('V8. with the pair, startAssetSpliceUpdate refuses an add, a fulfil and a fail, and a fee change runs as version 2', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			const text =
				'rejected: Asset update starts take fee changes only with the payments pair';
			expect(await w.start(0, [v2Add(0n, 121)]), 'an add').to.equal(text);
			expect(await w.start(0, [v1Add(0n, 121)]), 'a version 1 add').to.equal(
				text
			);
			expect(await w.start(1, [fulfil(0n, 121)]), 'a fulfil').to.equal(text);
			expect(await w.start(1, [fail(0n)]), 'a fail').to.equal(text);
			expect(w.sent).to.deep.equal([]);
			expect(await w.start(0, [fee(400)])).to.equal('resolved');
			await w.drain();
			expect(heads(w)).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
			for (const i of [0, 1]) {
				expect(w.stages(i, 1)).to.include('intent-v2');
				expect(w.remembered(i, 1)!.version).to.equal(2);
			}
		});
	});
});
