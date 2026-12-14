/**
 * #2187 Step 3a, contract section 11, the round between two update
 * transports (P1's world, helpers/asset-payments-round.ts): sections 2 and
 * 3 with v1.1.
 *
 * - R1 to R5: a version 2 round, its capacity, the head and the claims
 *   during one, and the host's pre-check. The version rules (V1 to V8) are
 *   in asset-payments-versions.test.ts.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { assetOpeningOutputClaims } from '../../src/lightning/chain/asset-opening-claims';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import {
	PHASE,
	fee,
	fulfil,
	hashOf,
	malformed,
	onionOf,
	paymentsHost,
	paymentsWorld,
	recordOf,
	v2Add,
	withPaymentsSwitch,
	type ICheckCall,
	type PaymentsWorld
} from './helpers/asset-payments-round';

const SHA = Buffer.alloc(32, 0x11);
const SIX = [
	'allocations',
	'amountMsat',
	'cltvExpiry',
	'id',
	'offeredBy',
	'paymentHash'
];
type Add = AssetUpdateChange & { onion?: Buffer; hostRecord?: Buffer };
const addsOf = (changes: readonly AssetUpdateChange[]): Add[] =>
	changes.filter((c) => c.kind === 'add') as Add[];
const hex = (b: Buffer | undefined): string | undefined => b?.toString('hex');
/** Both heads as text. */
const heads = (w: PaymentsWorld): string[] => [w.headText(0), w.headText(1)];

describe('Routed asset payments: the version 2 round between two transports (#2187 Step 3a, section 11, R1 to R5)', function () {
	this.timeout(150000);
	let w: PaymentsWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	for (const g of [5, 6] as const)
		it(`R1 (generation ${g}). a version 2 round with two adds, a fulfil and a malformed fail commits: intent-v2 only, the onions and records read back byte for byte on both sides, and the secured HTLC keeps its six fields`, async () => {
			await withPaymentsSwitch(async () => {
				w = await paymentsWorld({
					generation: g,
					payments: [true, true],
					hosts: (i) => paymentsHost(i)
				});
				expect(
					await w.pay(1, [v2Add(0n, 11, recordOf(11, 8)), v2Add(1n, 12)])
				).to.equal('resolved');
				await w.drain();
				const second = [
					v2Add(0n, 1, recordOf(1, 40)),
					v2Add(1n, 2),
					fulfil(0n, 11),
					malformed('peer', 1n, SHA, 0xc005)
				];
				expect(await w.pay(0, second)).to.equal('resolved');
				await w.drain();
				expect(heads(w), 'both rounds commit').to.deep.equal([
					'next=3 inProgress=false',
					'next=3 inProgress=false'
				]);
				expect(w.errors).to.deep.equal([[], []]);
				for (const i of [0, 1])
					for (const h of [1, 2]) {
						expect(w.stages(i, h), `side ${i} at ${h}`).to.include('intent-v2');
						expect(w.stages(i, h), `side ${i} at ${h}`).to.not.include(
							'intent'
						);
					}
				for (const i of [0, 1]) {
					const r = w.remembered(i, 2)!;
					expect(r.version, 'side ' + i).to.equal(2);
					const adds = addsOf(r.changes);
					expect(adds.map((a) => hex(a.onion))).to.deep.equal([
						hex(onionOf(1)),
						hex(onionOf(2))
					]);
					expect(adds.map((a) => hex(a.hostRecord))).to.deep.equal([
						hex(recordOf(1, 40)),
						''
					]);
					expect(r.changes.map((c) => c.kind)).to.deep.equal([
						'add',
						'add',
						'fulfill',
						'malformed'
					]);
					const first = addsOf(w.remembered(i, 1)!.changes);
					expect(
						first.map((a) => hex(a.hostRecord)),
						'height 1'
					).to.deep.equal([hex(recordOf(11, 8)), '']);
					const secured = w.records(
						i,
						'asset-update-secured',
						2
					)[0] as unknown as {
						htlcs: Record<string, unknown>[];
					};
					expect(secured.htlcs, 'the two new adds').to.have.length(2);
					for (const h of secured.htlcs)
						expect(Object.keys(h).sort(), 'the secured HTLC').to.deep.equal(
							SIX
						);
				}
			});
		});

	for (const g of [5, 6] as const)
		it(`R2 (generation ${g}). 13 adds with 1,024-byte records in one round and the 14th in the next both commit`, async () => {
			await withPaymentsSwitch(async () => {
				w = await paymentsWorld({ generation: g, payments: [true, true] });
				const adds = Array.from({ length: 13 }, (_, k) =>
					v2Add(BigInt(k), 200 + k, recordOf(k, 1024))
				);
				expect(await w.pay(0, adds)).to.equal('resolved');
				await w.drain();
				expect(await w.pay(0, [v2Add(13n, 213, recordOf(13, 1024))])).to.equal(
					'resolved'
				);
				await w.drain();
				expect(heads(w)).to.deep.equal([
					'next=3 inProgress=false',
					'next=3 inProgress=false'
				]);
				expect(w.errors).to.deep.equal([[], []]);
				expect(addsOf(w.remembered(1, 1)!.changes)).to.have.length(13);
				expect(
					addsOf(w.remembered(1, 1)!.changes).every(
						(a) => a.hostRecord?.length === 1024
					)
				).to.equal(true);
			});
		});

	it('R3. during a version 2 round (intent-v2 at the next height) the asset splice guard and a start are refused on both sides', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.authorization, PHASE.exit, PHASE.final);
			expect(await w.pay(0, [v2Add(0n, 31)])).to.equal('resolved');
			await w.drain();
			for (const i of [0, 1]) {
				expect(w.stages(i, 1), 'side ' + i).to.include('intent-v2');
				expect(w.headText(i)).to.equal('next=1 inProgress=true');
				expect(w.guard(i), 'side ' + i).to.equal(
					'refused: An asset commitment update is still in progress'
				);
			}
			expect(await w.start(0, [fee(400)])).to.equal(
				'rejected: Another asset update is awaiting settlement'
			);
			expect(await w.pay(1, [v2Add(0n, 32)])).to.equal(
				'rejected: Another asset update is awaiting settlement'
			);
		});
	});

	it('R4. the claim builder takes a preimage disclosed only in an intent-v2 stage', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			expect(await w.pay(1, [v2Add(0n, 41)])).to.equal('resolved');
			await w.drain();
			const d = w.f.devices[0];
			const claims = (): number => {
				const s = w!.records(0, 'asset-update-secured', 1)[0] as unknown as {
					members: { localCommitment: string }[];
				};
				return assetOpeningOutputClaims(
					{ storage: d.store, root: d.party.root },
					Buffer.from(w!.id, 'hex'),
					Transaction.fromHex(s.members[0].localCommitment),
					Buffer.from('0014' + 'ae'.repeat(20), 'hex'),
					1
				).length;
			};
			const before = claims();
			expect(d.store.loadPreimage(hashOf(41).toString('hex'))).to.equal(null);
			w.dropPhases(1, PHASE.authorization, PHASE.exit, PHASE.final);
			expect(await w.pay(0, [fulfil(0n, 41)])).to.equal('resolved');
			await w.drain();
			expect(w.stages(0, 2)).to.deep.equal(['intent-v2', 'offer']);
			expect(
				claims(),
				'the received HTLC is claimed with the disclosed preimage'
			).to.equal(before + 1);
		});
	});

	it('R5. checkAssetUpdate is called once per attempt on each side before its record, with the onion and record; not for a replay; not for a host without the version', async () => {
		await withPaymentsSwitch(async () => {
			const calls: ICheckCall[] = [];
			let world: PaymentsWorld | undefined;
			w = world = await paymentsWorld({
				payments: [true, true],
				hosts: (i) =>
					paymentsHost(i, {
						calls,
						store: () => world!.store(i),
						id: () => world!.id
					})
			});
			expect(await w.pay(0, [v2Add(0n, 51, recordOf(51, 12))])).to.equal(
				'resolved'
			);
			await w.drain();
			expect(
				calls.map((c) => [c.side, c.stateNumber, c.recordedBefore])
			).to.deep.equal([
				[0, 1n, false],
				[1, 1n, false]
			]);
			for (const c of calls) {
				const [a] = addsOf(c.changes);
				expect(
					hex(Buffer.from(a.onion!)),
					'the onion in round.changes'
				).to.equal(hex(onionOf(51)));
				expect(hex(Buffer.from(a.hostRecord!))).to.equal(hex(recordOf(51, 12)));
			}
			expect(calls[0].digest, 'one round on both sides').to.equal(
				calls[1].digest
			);
			// A replay after a lost answer calls nothing again.
			w.dropPhases(1);
			expect(await w.pay(0, [v2Add(1n, 52)])).to.equal('resolved');
			await w.drain();
			expect(calls).to.have.length(4);
			w.deliverAll();
			await w.reconnect();
			expect(w.headText(0)).to.equal('next=3 inProgress=false');
			expect(calls, 'no call for the replay').to.have.length(4);
			w.close();
			// A host without the version: never called.
			const none: ICheckCall[] = [];
			w = await paymentsWorld({
				payments: [true, true],
				hosts: (i) => paymentsHost(i, { calls: none, withoutVersion: true })
			});
			expect(await w.pay(0, [v2Add(0n, 53)])).to.equal('resolved');
			await w.drain();
			expect(w.headText(1)).to.equal('next=2 inProgress=false');
			expect(none).to.deep.equal([]);
		});
	});
});
