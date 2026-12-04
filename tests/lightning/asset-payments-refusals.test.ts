/**
 * #2187 Step 3a, contract section 11, a round that cannot run, between two
 * update transports (helpers/asset-payments-round.ts): sections 5.2 to 5.5
 * with v1.1 MUST-1, SHOULD-2 and SHOULD-8.
 *
 * - L1: lasting refusals at the receiver are answered and free the height.
 * - L2, L2b, L2c: a kept layout across a splice being built, a kept
 *   layout's later lasting refusal, and the block's resend and re-ack.
 * - L3: the origin's own host or ledger refuses before anything is written.
 * - L4: a host fault after the offer: reported, stuck, replayed, cleared.
 * - L5: a refusal after the ack and an unmatched one; without the pair
 *   nothing is answered (guard).
 */
import { expect } from 'chai';
import {
	PHASE,
	fee,
	fulfil,
	paymentsHost,
	paymentsWorld,
	refusalPayload,
	v1Add,
	v2Add,
	withPaymentsSwitch,
	type PaymentsWorld
} from './helpers/asset-payments-round';

const heads = (w: PaymentsWorld): string[] => [w.headText(0), w.headText(1)];
const FREE = ['next=2 inProgress=false', 'next=2 inProgress=false'];
/** The layout_refused reasons a side sent. */
const refusalsFrom = (w: PaymentsWorld, i: number): string[] =>
	w.sent
		.filter((m) => m.from === i && m.phase === PHASE.layout_refused)
		.map((m) => m.payload!.subarray(40 + 74).toString('utf8'));

describe('Routed asset payments: a round that cannot run (#2187 Step 3a, section 11, L1 to L5)', function () {
	this.timeout(150000);
	let w: PaymentsWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	for (const g of [5, 6] as const)
		it(`L1 (generation ${g}). lasting refusals at the receiver are answered: its ledger with its tip ahead, checkAssetUpdate and the conversion's refusal; it writes nothing, the origin writes asset-update-refused, both heads are free, and a fulfil started next at that height commits`, async () => {
			await withPaymentsSwitch(async () => {
				let refuse: string | undefined;
				w = await paymentsWorld({
					generation: g,
					payments: [true, true],
					heights: [600900, 600990],
					hosts: (i) =>
						paymentsHost(
							i,
							i === 1 ? { refuse: (): string | undefined => refuse } : {}
						)
				});
				expect(
					await w.pay(1, [v2Add(0n, 1, undefined, { cltvExpiry: 602000 })])
				).to.equal('resolved');
				await w.drain();
				expect(heads(w)).to.deep.equal(FREE);
				const conversion = 'Asset conversion keeps this channel quiet';
				const cases: [string, () => void, () => void, string][] = [
					[
						'the ledger',
						(): void => undefined,
						(): void => undefined,
						'Invalid or near-expiry asset HTLC'
					],
					[
						'checkAssetUpdate',
						(): void => {
							refuse = 'The host holds no such units';
						},
						(): void => {
							refuse = undefined;
						},
						'The host holds no such units'
					],
					[
						"the conversion's refusal",
						(): void => {
							w!.refusals[1] = conversion;
						},
						(): void => {
							w!.refusals[1] = undefined;
						},
						conversion
					]
				];
				for (const [k, [label, arm, disarm, text]] of cases.entries()) {
					arm();
					// The ledger case expires inside the receiver's 18 blocks only.
					const expiry = k === 0 ? 601000 : 602000;
					expect(
						await w.pay(0, [
							v2Add(0n, 10 + k, undefined, { cltvExpiry: expiry })
						]),
						label
					).to.equal('resolved');
					await w.drain();
					disarm();
					expect(refusalsFrom(w, 1).at(-1), label + ': the answer').to.equal(
						text
					);
					expect(w.records(0, 'asset-update-refused', 2), label).to.have.length(
						k + 1
					);
					expect(
						w.records(1, 'asset-update-peer', 2),
						label + ': the refuser writes nothing'
					).to.deep.equal([]);
					expect(w.stages(1, 2), label).to.deep.equal([]);
					expect(w.errors[0].at(-1), label).to.equal(
						'Error: Asset update refused by the peer: ' + text
					);
					expect(w.errors[1].at(-1), label).to.equal('Error: ' + text);
					expect(w.remembered(0, 2), label).to.equal(undefined);
					expect(heads(w), label).to.deep.equal(FREE);
				}
				expect(await w.pay(0, [fulfil(0n, 1)])).to.equal('resolved');
				await w.drain();
				expect(heads(w)).to.deep.equal([
					'next=3 inProgress=false',
					'next=3 inProgress=false'
				]);
			});
		});

	it('L2 (generation 6). a layout kept across a splice being built: no answer and nothing written; once the splice ends, the next block takes it and the round commits', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ generation: 6, payments: [true, true] });
			w.append(1, { kind: 'peer-splice', index: 77 });
			expect(await w.pay(0, [v2Add(0n, 21)])).to.equal('resolved');
			await w.drain();
			expect(refusalsFrom(w, 1)).to.deep.equal([]);
			expect(w.records(1, 'asset-update-peer')).to.deep.equal([]);
			expect(w.stages(1, 1)).to.deep.equal([]);
			expect(w.errors).to.deep.equal([[], []]);
			w.append(1, { kind: 'peer-splice-stage', index: 77, field: 'retired' });
			w.block(0);
			w.block(1);
			await w.drain();
			expect(heads(w)).to.deep.equal(FREE);
			expect(w.errors).to.deep.equal([[], []]);
		});
	});

	for (const g of [5, 6] as const)
		it(`L2b (generation ${g}). a layout kept while the receiver's funding is not verified, whose re-drive meets a lasting refusal: layout_refused goes on that block, the origin writes asset-update-refused, both heads are free`, async () => {
			await withPaymentsSwitch(async () => {
				w = await paymentsWorld({
					generation: g,
					payments: [true, true],
					heights: [600900, undefined]
				});
				expect(
					await w.pay(0, [v2Add(0n, 31, undefined, { cltvExpiry: 601000 })])
				).to.equal('resolved');
				await w.drain();
				expect(w.records(1, 'asset-update-peer')).to.deep.equal([]);
				expect(refusalsFrom(w, 1)).to.deep.equal([]);
				w.heights[1] = 600990;
				w.block(1);
				await w.drain();
				expect(refusalsFrom(w, 1)).to.deep.equal([
					'Invalid or near-expiry asset HTLC'
				]);
				expect(w.records(0, 'asset-update-refused', 1)).to.have.length(1);
				expect(w.records(1, 'asset-update-peer')).to.deep.equal([]);
				expect(heads(w)).to.deep.equal([
					'next=1 inProgress=false',
					'next=1 inProgress=false'
				]);
				expect(w.remembered(0, 1)).to.equal(undefined);
			});
		});

	it("L2c. an origin's layout lost once in flight is sent again on the next block and commits; a lost ack is sent again for the next block's resend; no reconnect", async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			w.dropNext(0, (m) => m.phase === PHASE.layout);
			expect(await w.pay(0, [v2Add(0n, 41)])).to.equal('resolved');
			await w.drain();
			expect(w.records(1, 'asset-update-peer')).to.deep.equal([]);
			w.block(0);
			await w.drain();
			expect(heads(w), 'the resend commits').to.deep.equal(FREE);
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			expect(await w.pay(0, [v2Add(1n, 42)])).to.equal('resolved');
			await w.drain();
			expect(w.records(1, 'asset-update-peer', 2)).to.have.length(1);
			expect(w.stages(0, 2)).to.deep.equal([]);
			w.block(0);
			await w.drain();
			expect(
				heads(w),
				'the ack is sent again and the round commits'
			).to.deep.equal(['next=3 inProgress=false', 'next=3 inProgress=false']);
			expect(w.errors).to.deep.equal([[], []]);
		});
	});

	it("L3. the origin's own host or ledger refusal rejects the start and writes and sends nothing: a host's text, a thrown value with no message, a promise, near expiry, and an add over the peer's max_accepted_htlcs", async () => {
		await withPaymentsSwitch(async () => {
			let mode = 'refuse';
			w = await paymentsWorld({
				payments: [true, true],
				hosts: (i) =>
					paymentsHost(
						i,
						i === 0
							? {
									refuse: (): string | undefined =>
										mode === 'refuse' ? 'The origin host refuses' : undefined,
									throwValue:
										mode === 'value'
											? (): unknown => 'not an error'
											: undefined,
									answer: (): unknown =>
										mode === 'promise'
											? Promise.reject(new Error('late'))
											: undefined
							  }
							: {}
					)
			});
			const nothing = (label: string): void => {
				expect(w!.records(0, 'asset-update-peer'), label).to.deep.equal([]);
				expect(w!.stages(0, 1), label).to.deep.equal([]);
				expect(w!.sent, label).to.deep.equal([]);
			};
			expect(await w.pay(0, [v2Add(0n, 51)])).to.equal(
				'rejected: The origin host refuses'
			);
			nothing('the host');
			mode = 'promise';
			expect(await w.pay(0, [v2Add(0n, 51)])).to.equal(
				'rejected: Asset update check must be synchronous'
			);
			nothing('a promise');
			mode = 'none';
			expect(
				await w.pay(0, [v2Add(0n, 52, undefined, { cltvExpiry: 600910 })])
			).to.equal('rejected: Invalid or near-expiry asset HTLC');
			nothing('near expiry');
			const many = Array.from({ length: 21 }, (_, k) =>
				v2Add(BigInt(k), 60 + k, undefined, { amountMsat: 1_000_000n })
			);
			expect(await w.pay(0, many)).to.equal(
				'rejected: Asset HTLC exceeds negotiated live-view limits'
			);
			nothing("over the peer's max_accepted_htlcs");
			w.close();
			w = await paymentsWorld({
				payments: [true, true],
				hosts: (i) =>
					paymentsHost(
						i,
						i === 0 ? { throwValue: (): unknown => 'not an error' } : {}
					)
			});
			expect(await w.pay(0, [v2Add(0n, 53)])).to.equal(
				'rejected: Asset update refused by its host'
			);
			nothing('a thrown value');
		});
	});

	it('L4. a host fault after the offer: reported, roundStuck gives the height, replayed at a reestablish and cleared once the host recovers and the round commits', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			const host = w.hosts[1];
			const sign = host.signAssetUpdateViews.bind(host);
			let faulty = true;
			host.signAssetUpdateViews = async (round): Promise<Buffer> => {
				if (faulty) throw new Error('The host fault');
				return sign(round);
			};
			expect(await w.pay(0, [v2Add(0n, 61)])).to.equal('resolved');
			await w.drain();
			const faults = w.errors[1].length;
			expect(faults).to.be.at.least(1);
			expect([...new Set(w.errors[1])]).to.deep.equal([
				'Error: The host fault'
			]);
			expect(w.stuck(1)).to.equal(1n);
			expect(w.stuck(0)).to.equal(undefined);
			expect(w.headText(1)).to.equal('next=1 inProgress=true');
			await w.reconnect();
			expect(w.errors[1].length, 'replayed at the reestablish').to.be.above(
				faults
			);
			expect([...new Set(w.errors[1])]).to.deep.equal([
				'Error: The host fault'
			]);
			expect(w.stuck(1)).to.equal(1n);
			faulty = false;
			await w.reconnect();
			expect(heads(w)).to.deep.equal(FREE);
			expect([w.stuck(0), w.stuck(1)]).to.deep.equal([undefined, undefined]);
		});
	});

	it('L5. a refusal after the ack and an unmatched refusal are reported and write nothing', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.authorization, PHASE.exit, PHASE.final);
			expect(await w.pay(0, [v2Add(0n, 71)])).to.equal('resolved');
			await w.drain();
			expect(w.stages(0, 1)).to.include('intent-v2');
			const attempt = Buffer.from(w.remembered(0, 1)!.entry.attempt, 'hex');
			w.inject(1, refusalPayload(w.id, 1n, attempt, Buffer.from('too late')));
			await w.drain();
			expect(w.errors[0]).to.deep.equal([
				'Error: Asset update refusal after its acknowledgement'
			]);
			w.inject(
				1,
				refusalPayload(w.id, 1n, Buffer.alloc(32, 0x99), Buffer.from('who'))
			);
			await w.drain();
			expect(w.errors[0].at(-1)).to.equal(
				'Error: Unmatched asset update refusal'
			);
			expect(w.records(0, 'asset-update-refused')).to.deep.equal([]);
			expect(w.remembered(0, 1)!.entry.attempt).to.equal(
				attempt.toString('hex')
			);
		});
	});

	it('L5. without the pair a ledger refusal at the receiver sends no frame and is only reported (guard, green at base)', async () => {
		w = await paymentsWorld({
			payments: [false, false],
			heights: [600900, 600990]
		});
		expect(await w.start(0, [v1Add(0n, 72, { cltvExpiry: 601000 })])).to.equal(
			'resolved'
		);
		await w.drain();
		expect(w.errors[1]).to.deep.equal([
			'Error: Invalid or near-expiry asset HTLC'
		]);
		expect(w.sent.filter((m) => m.from === 1)).to.deep.equal([]);
		expect(w.records(1, 'asset-update-peer')).to.deep.equal([]);
		expect(w.headText(0)).to.equal('next=1 inProgress=false');
		expect(
			await w.start(0, [fee(400)]),
			'its height stays taken until a reconnect'
		).to.equal('rejected: Another asset update has priority at this height');
	});
});
