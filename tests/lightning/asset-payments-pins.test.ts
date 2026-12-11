/**
 * #2187 Step 3a: pins the mutation checks asked for (the worker's
 * mutants-<head>.log names each), between two update transports
 * (helpers/asset-payments-round.ts).
 *
 * - The version 2 batch digest by its formula, with an add's onion and
 *   record hashes and a malformed fail's fields (3.3, 3.4).
 * - A funding under reconciliation keeps a layout with the pair (5.2).
 * - A host that declares the version without checkAssetUpdate is not
 *   asked (section 2), and a promise it returns is caught (section 2).
 * - The node's masks of 464 and 465 when its configured features carry
 *   them, and 465's dependence on 461 read live (section 1).
 * - The head counts only the peer's standing version 2 record, and an end
 *   record of another attempt hides nothing (3.6, 4.5).
 * - The transport's classifications and the origin's reading of a
 *   refusal at their edges (4.4, 4.6, 4.7, 4.8, 5.2, 5.3, 5.5).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import { assetUpdateTestHost } from './helpers/asset-splice-update';
import type { IAuxiliaryDualFunding } from '../../src/lightning/channel/asset-opening-provider';
import { FeatureFlags } from '../../src/lightning/features/flags';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type { AssetSpliceUpdateTransport } from '../../src/lightning/channel/asset-splice-update-transport';
import { decodeCustomMessage } from '../../src/lightning/message/custom';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	conversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	completeRecoveryHost,
	finalTestNode
} from './helpers/asset-conversion-node';
import {
	ASSET,
	PHASE,
	hashOf,
	malformed,
	onionOf,
	paymentsHost,
	attemptOf,
	encodeIntent,
	fee,
	fulfil,
	paymentRoundOf,
	paymentsWorld,
	recordOf,
	refusalPayload,
	v1Add,
	v2Add,
	withPaymentsSwitch,
	type PaymentsWorld
} from './helpers/asset-payments-round';

const SHA = Buffer.alloc(32, 0x11);
const sha = (b: Buffer): Buffer => createHash('sha256').update(b).digest();
const hex = (b: Buffer): string => b.toString('hex');
const json = (v: unknown): Buffer => Buffer.from(JSON.stringify(v));

interface IBatchFields {
	digest: string;
	prior?: { digest: string };
	next: { feerate: number };
	localPoint: Buffer;
	peerPoint: Buffer;
	sources: {
		funding: { fundingTxHex: string; fundingOutputIndex: number };
		root: string;
		localBalanceMsat: bigint;
		remoteBalanceMsat: bigint;
	}[];
}
/** Side 0's (the opener's) batch at `height`, its private fields read. */
function batchOf(
	w: PaymentsWorld,
	height: bigint,
	changes: AssetUpdateChange[]
): IBatchFields {
	const d = w.f.devices[0];
	return (
		d.store.assetSpliceUpdateBatch as unknown as (
			...a: unknown[]
		) => IBatchFields
	)(w.id, d.party.root, height, changes, () => 600900, 2);
}
/** The version 2 digest formula, from the batch's points and members. */
function formula(
	w: PaymentsWorld,
	height: bigint,
	b: IBatchFields,
	signed: unknown[]
): string {
	const members = b.sources.map((s) => [
		Transaction.fromHex(s.funding.fundingTxHex).getId() +
			':' +
			s.funding.fundingOutputIndex,
		s.root,
		String(s.localBalanceMsat),
		String(s.remoteBalanceMsat)
	]);
	return hex(
		sha(
			Buffer.concat([
				Buffer.from('asset-update-batch/v2\0'),
				json([
					w.id,
					String(height),
					b.prior?.digest ?? null,
					b.next.feerate,
					signed,
					[hex(b.localPoint), hex(b.peerPoint)],
					members
				])
			])
		)
	);
}

describe('Routed asset payments: mutation pins (#2187 Step 3a)', function () {
	this.timeout(120000);
	let w: PaymentsWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it('the version 2 digest is its formula: an add signs its onion and record hashes, and a malformed fail its hash and code', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			const record = recordOf(1, 16);
			const add = batchOf(w, 1n, [v2Add(0n, 1, record)]);
			expect(add.digest, 'an add').to.equal(
				formula(w, 1n, add, [
					[
						'add',
						'initiator',
						'0',
						'5000000',
						hex(hashOf(1)),
						601000,
						[[ASSET, '3']],
						hex(sha(onionOf(1))),
						hex(sha(record))
					]
				])
			);
			expect(await w.pay(1, [v2Add(0n, 2)])).to.equal('resolved');
			await w.drain();
			const m = batchOf(w, 2n, [malformed('peer', 0n, SHA, 0xc005)]);
			expect(m.digest, 'a malformed fail').to.equal(
				formula(w, 2n, m, [['malformed', 'acceptor', '0', hex(SHA), 49157]])
			);
		});
	});

	it('with the pair, a layout that meets a funding under reconciliation is kept: no answer, nothing written, nothing reported', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			const r = w.store(1).loadAssetSpliceFundingInfo(w.id).pending[0];
			w.append(1, {
				kind: 'asset-splice-lock',
				event: {
					kind: 'reconcile',
					terms: {
						channelId: w.id,
						finalDigest: r.finalDigest,
						txid: r.candidate.fundingTxid,
						outputIndex: r.candidate.outputIndex,
						minimumDepth: r.minimumDepth
					}
				}
			});
			expect(await w.pay(0, [v2Add(0n, 3)])).to.equal('resolved');
			await w.drain();
			expect(
				w.sent.filter((m) => m.from === 1 && m.phase === PHASE.layout_refused)
			).to.deep.equal([]);
			expect(w.records(1, 'asset-update-peer')).to.deep.equal([]);
			expect(w.errors[1]).to.deep.equal([]);
			const kept = (
				w.sides[1] as unknown as {
					sessions: Map<string, { awaitingAdmission?: boolean }>;
				}
			).sessions.get(w.id);
			expect(kept?.awaitingAdmission).to.equal(true);
		});
	});

	it('a host that declares the version without checkAssetUpdate is not asked, and its rounds run', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({
				payments: [true, true],
				hosts: (i) => ({
					...assetUpdateTestHost(i),
					assetSplicePaymentsVersion: 1,
					// #2187 Step 6d (section 5): required for bit 465.
					retireHtlcPayout: (): undefined => undefined
				})
			});
			expect(await w.pay(0, [v2Add(0n, 4)])).to.equal('resolved');
			await w.drain();
			expect([w.headText(0), w.headText(1)]).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
		});
	});

	it('a promise from checkAssetUpdate is refused and its later rejection is caught, never unhandled', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({
				payments: [true, true],
				hosts: (i) =>
					paymentsHost(i, {
						answer: (): unknown => Promise.reject(new Error('late'))
					})
			});
			const unhandled: unknown[] = [];
			const listen = (reason: unknown): void => {
				unhandled.push(reason);
			};
			process.on('unhandledRejection', listen);
			try {
				expect(await w.pay(0, [v2Add(0n, 5)])).to.equal(
					'rejected: Asset update check must be synchronous'
				);
				for (let k = 0; k < 5; k++)
					await new Promise<void>((r) => setImmediate(r));
			} finally {
				process.off('unhandledRejection', listen);
			}
			expect(unhandled).to.deep.equal([]);
		});
	});

	describe("the node's masks of the pair (section 1)", () => {
		const payments = (omit: readonly string[] = []): IAuxiliaryDualFunding => {
			const h: Record<string, unknown> = {
				...completeRecoveryHost(),
				assetSplicePaymentsVersion: 1,
				checkAssetUpdate: (): void => undefined,
				// #2187 Step 6d (section 5): required for bit 465.
				retireHtlcPayout: (): undefined => undefined
			};
			for (const key of omit) delete h[key];
			return h as unknown as IAuxiliaryDualFunding;
		};
		const valued = { valueIncomingHtlc: (): undefined => undefined };
		const configured = (): FeatureFlags => {
			const f = LightningNode.defaultFeatures();
			f.setBit(464);
			f.setBit(465);
			return f;
		};
		const pair = (f: FeatureFlags): number[] =>
			f.listSetBits().filter((b) => b === 464 || b === 465);

		it('a node configured with 464 and 465 never advertises 464, and 465 only with a payments host', async () => {
			await withPaymentsSwitch(() => {
				for (const [label, h, expected] of [
					['a payments host', payments(), [465]],
					['no checkAssetUpdate', payments(['checkAssetUpdate']), []]
				] as const) {
					const n = finalTestNode(6, {
						host: h,
						auxiliary: valued,
						localFeatures: configured()
					});
					try {
						const f = n.node.getLocalFeatures();
						expect(f.hasBit(464), label + ': 464').to.equal(false);
						expect(pair(f), label + ': listed').to.deep.equal(expected);
						expect(
							pair(FeatureFlags.fromBuffer(f.toBuffer())),
							label + ': on the wire'
						).to.deep.equal(expected);
					} finally {
						n.close();
					}
				}
			});
		});

		it('465 needs 461, and 461 needs 459, read live', async () => {
			await withPaymentsSwitch(() => {
				for (const cleared of [461, 459]) {
					const n = finalTestNode(6, { host: payments(), auxiliary: valued });
					try {
						const f = n.node.getLocalFeatures();
						expect(pair(f), 'before').to.deep.equal([465]);
						f.clearBit(cleared);
						expect(f.hasBit(461), 'without ' + cleared + ', 461').to.equal(
							false
						);
						expect(pair(f), 'without ' + cleared).to.deep.equal([]);
					} finally {
						n.close();
					}
				}
			});
		});
	});

	it("the head counts only the peer's standing version 2 record, and an end record of another attempt hides nothing", async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(1);
			expect(await w.pay(0, [v2Add(0n, 6)])).to.equal('resolved');
			await w.drain();
			expect(w.headText(0), "the opener's own record").to.equal(
				'next=1 inProgress=false'
			);
			expect(w.headText(1), "the opener's record at the acceptor").to.equal(
				'next=1 inProgress=true'
			);
			for (const i of [0, 1])
				w.append(i, {
					kind: 'asset-update-dropped',
					height: '1',
					attempt: 'cd'.repeat(32)
				});
			expect(
				w.remembered(1, 1)?.version,
				'another attempt hides nothing'
			).to.equal(2);
			expect(w.headText(1)).to.equal('next=1 inProgress=true');
			// Nor is it a drop of the opener's own record: a reconnect replays
			// that record, forms no replacement, and the round commits.
			const attempt = w.remembered(0, 1)!.entry.attempt;
			w.deliverAll();
			await w.reconnect();
			expect(w.errors[0], 'no replacement').to.deep.equal([]);
			expect(w.records(0, 'asset-update-peer', 1)).to.have.length(1);
			expect([w.headText(0), w.headText(1)]).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
			expect(w.remembered(0, 1)!.entry.attempt).to.equal(attempt);
			w.close();
			// A version 1 record of the peer at the next height is not counted.
			w = await paymentsWorld({ payments: [true, true] });
			const bytes = encodeIntent(w.id, false, [fee(300)], 1);
			w.append(1, {
				kind: 'asset-update-peer',
				height: '1',
				attempt: attemptOf(w.id, 1n, bytes).toString('hex'),
				origin: false,
				bytes: bytes.toString('hex')
			});
			expect(w.remembered(1, 1)?.version).to.equal(1);
			expect(w.headText(1), 'a version 1 peer record').to.equal(
				'next=1 inProgress=false'
			);
		});
	});

	it("without the pair, a busy layout is reported and dropped, and the conversion's refusal is not read: a version 1 round runs as before", async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [false, false] });
			w.append(1, { kind: 'peer-splice', index: 77 });
			expect(await w.start(0, [v1Add(0n, 7)])).to.equal('resolved');
			await w.drain();
			expect(w.errors[1]).to.deep.equal([
				'Error: Asset update requires all splice construction and signing rounds to finish'
			]);
			const kept = (
				w.sides[1] as unknown as { sessions: Map<string, unknown> }
			).sessions.get(w.id);
			expect(kept, 'no layout kept').to.equal(undefined);
			w.close();
			w = await paymentsWorld({ payments: [false, false] });
			w.refusals[1] = 'Asset conversion keeps this channel quiet';
			expect(await w.start(0, [v1Add(0n, 8)])).to.equal('resolved');
			await w.drain();
			expect([w.headText(0), w.headText(1)]).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
		});
	});

	it('with the pair a version 1 layout its ledger refuses is answered; a refused layout recorded or staged here is not', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({
				payments: [false, true],
				heights: [600900, 600990]
			});
			expect(await w.start(0, [v1Add(0n, 9, { cltvExpiry: 601000 })])).to.equal(
				'resolved'
			);
			await w.drain();
			const answers = (from: number): number =>
				w!.sent.filter(
					(m) => m.from === from && m.phase === PHASE.layout_refused
				).length;
			expect(answers(1), 'a version 1 layout with the pair').to.equal(1);
			w.close();
			// A record of another attempt there: the acceptor's own, whose
			// layout was lost, does not stop the answer to the opener's.
			w = await paymentsWorld({
				payments: [true, true],
				heights: [600900, 600990]
			});
			w.dropNext(1, (m) => m.phase === PHASE.layout);
			expect(
				await w.pay(1, [v2Add(0n, 20, undefined, { cltvExpiry: 602000 })])
			).to.equal('resolved');
			await w.drain();
			expect(w.records(1, 'asset-update-peer', 1)).to.have.length(1);
			expect(
				await w.pay(0, [v2Add(0n, 21, undefined, { cltvExpiry: 601000 })])
			).to.equal('resolved');
			await w.drain();
			expect(answers(1), 'another attempt recorded').to.equal(1);
			expect(w.records(0, 'asset-update-refused', 1)).to.have.length(1);
			w.close();
			// Recorded: the receiver remembers the layout, its ack is lost, its
			// tip then moves the add inside 18 blocks, and the resend is not
			// answered.
			w = await paymentsWorld({ payments: [true, true] });
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			expect(
				await w.pay(0, [v2Add(0n, 10, undefined, { cltvExpiry: 601000 })])
			).to.equal('resolved');
			await w.drain();
			expect(w.records(1, 'asset-update-peer', 1)).to.have.length(1);
			w.heights[1] = 600990;
			w.block(0);
			await w.drain();
			expect(answers(1), 'a recorded layout').to.equal(0);
			expect(w.records(0, 'asset-update-refused')).to.deep.equal([]);
			w.close();
			// Staged: both sides staged the opener's round at 1; a layout of
			// the acceptor's at 1 its ledger refuses is not answered.
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.authorization, PHASE.exit, PHASE.final);
			expect(await w.pay(0, [v2Add(0n, 11)])).to.equal('resolved');
			await w.drain();
			expect(w.stages(0, 1)).to.include('intent-v2');
			const intent = Buffer.from(
				JSON.stringify([
					2,
					w.id,
					[['fulfill', 'initiator', '0', '11'.repeat(32)]]
				])
			);
			const attempt = attemptOf(w.id, 1n, intent);
			const h = Buffer.alloc(8);
			h.writeBigUInt64BE(1n);
			const frame = Buffer.alloc(74 + intent.length);
			frame[0] = 1;
			frame[1] = PHASE.layout;
			attempt.copy(frame, 2);
			createHash('sha256').update(intent).digest().copy(frame, 34);
			frame.writeUInt32BE(intent.length, 66);
			frame.writeUInt32BE(0, 70);
			intent.copy(frame, 74);
			w.inject(1, Buffer.concat([Buffer.from(w.id, 'hex'), h, frame]));
			await w.drain();
			expect(answers(0), 'a staged height').to.equal(0);
			expect(w.errors[0].at(-1)).to.equal(
				'Error: Unknown or uncommitted asset HTLC removal'
			);
		});
	});

	it("the origin's reading of a refusal: the peer's record, a version 1 record without the pair, an ack with no stage, and a stage after a reconnect", async () => {
		await withPaymentsSwitch(async () => {
			const refuse = (from: number, height: bigint, attempt: string): void =>
				w!.inject(
					from,
					refusalPayload(
						w!.id,
						height,
						Buffer.from(attempt, 'hex'),
						Buffer.from('no')
					)
				);
			// The peer's record at the opener.
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(0);
			expect(await w.pay(1, [v2Add(0n, 12)])).to.equal('resolved');
			await w.drain();
			refuse(1, 1n, w.remembered(0, 1)!.entry.attempt);
			await w.drain();
			expect(w.errors[0].at(-1), "the peer's record").to.equal(
				'Error: Unmatched asset update refusal'
			);
			expect(w.records(0, 'asset-update-refused')).to.deep.equal([]);
			w.close();
			// A version 1 record without the pair.
			w = await paymentsWorld({ payments: [false, false] });
			w.dropPhases(1);
			expect(await w.start(0, [fee(400)])).to.equal('resolved');
			await w.drain();
			refuse(1, 1n, w.remembered(0, 1)!.entry.attempt);
			await w.drain();
			expect(w.errors[0].at(-1), 'a version 1 record').to.equal(
				'Error: Unmatched asset update refusal'
			);
			expect(w.records(0, 'asset-update-refused')).to.deep.equal([]);
			w.close();
			// An ack with no stage: the origin's funding is unverified when the
			// ack arrives.
			w = await paymentsWorld({ payments: [true, true] });
			expect(await w.pay(0, [v2Add(0n, 13)])).to.equal('resolved');
			w.heights[0] = undefined;
			await w.drain();
			expect(w.stages(0, 1)).to.deep.equal([]);
			refuse(1, 1n, w.remembered(0, 1)!.entry.attempt);
			await w.drain();
			expect(w.errors[0].at(-1), 'an ack with no stage').to.equal(
				'Error: Asset update refusal after its acknowledgement'
			);
			expect(w.records(0, 'asset-update-refused')).to.deep.equal([]);
			w.close();
			// A stage after a reconnect: the new session has no ack yet.
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.authorization, PHASE.exit, PHASE.final);
			expect(await w.pay(0, [v2Add(0n, 14)])).to.equal('resolved');
			await w.drain();
			w.dropPhases(1);
			await w.reconnect();
			refuse(1, 1n, w.remembered(0, 1)!.entry.attempt);
			await w.drain();
			expect(w.errors[0].at(-1), 'a stage after a reconnect').to.equal(
				'Error: Asset update refusal after its acknowledgement'
			);
			expect(w.records(0, 'asset-update-refused')).to.deep.equal([]);
		});
	});

	it('a failure before the offer marks no height stuck', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(1);
			expect(await w.pay(0, [v2Add(0n, 25)])).to.equal('resolved');
			await w.drain();
			// A layout_ack whose digest is not its attempt fails the origin's step.
			const attempt = Buffer.from(w.remembered(0, 1)!.entry.attempt, 'hex');
			const h = Buffer.alloc(8);
			h.writeBigUInt64BE(1n);
			const frame = Buffer.alloc(74);
			frame[0] = 1;
			frame[1] = PHASE.layout_ack;
			attempt.copy(frame, 2);
			Buffer.alloc(32, 0x42).copy(frame, 34);
			w.inject(1, Buffer.concat([Buffer.from(w.id, 'hex'), h, frame]));
			await w.drain();
			expect(w.errors[0]).to.deep.equal([
				'Error: Unmatched asset update acknowledgement'
			]);
			expect(w.stuck(0)).to.equal(undefined);
		});
	});

	it('with the pair, a layout still busy at a block is kept, unanswered and unacknowledged', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			w.append(1, { kind: 'peer-splice', index: 78 });
			expect(await w.pay(0, [v2Add(0n, 26)])).to.equal('resolved');
			await w.drain();
			w.block(1);
			await w.drain();
			expect(w.sent.filter((m) => m.from === 1)).to.deep.equal([]);
			expect(w.errors[1]).to.deep.equal([]);
			expect(w.records(1, 'asset-update-peer')).to.deep.equal([]);
		});
	});

	it('after a refusal the block sends no layout of the refused attempt, and a refused height is not stuck on either side', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({
				payments: [true, true],
				hosts: (i) =>
					paymentsHost(i, i === 1 ? { refuse: (): string => 'No units' } : {})
			});
			expect(await w.pay(0, [v2Add(0n, 15)])).to.equal('resolved');
			await w.drain();
			expect(w.records(0, 'asset-update-refused')).to.have.length(1);
			const mark = w.sent.length;
			w.block(0);
			await w.drain();
			expect(w.sent.slice(mark), 'nothing after the block').to.deep.equal([]);
			expect([w.stuck(0), w.stuck(1)]).to.deep.equal([undefined, undefined]);
		});
	});

	it('the opener that staged its version 2 round drops nothing when the pair is lost; the round commits as version 2', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.exit, PHASE.final);
			expect(await w.pay(0, [v2Add(0n, 16)])).to.equal('resolved');
			await w.drain();
			expect(w.stages(0, 1)).to.include('intent-v2');
			w.payments.splice(0, 2, false, false);
			w.deliverAll();
			await w.reconnect();
			expect(w.records(0, 'asset-update-dropped')).to.deep.equal([]);
			expect([w.headText(0), w.headText(1)]).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
			expect(w.remembered(0, 1)!.version).to.equal(2);
		});
	});

	it("a crossing of two version 2 intents at one height: the opener's commits and the acceptor's is replaced", async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			expect(await w.pay(0, [v2Add(0n, 17)])).to.equal('resolved');
			await w.drain();
			// The acceptor's fulfil of the opener's HTLC crosses the opener's add.
			const both = await Promise.all([
				w.pay(0, [v2Add(1n, 18)]),
				w.pay(1, [fulfil(0n, 17)])
			]);
			expect(both).to.deep.equal(['resolved', 'resolved']);
			await w.drain();
			expect([w.headText(0), w.headText(1)]).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
			const r = w.remembered(1, 2)!;
			expect([r.entry.origin, r.changes.map((c) => c.kind)]).to.deep.equal([
				false,
				['add']
			]);
			expect(w.errors[0]).to.deep.equal([
				'Error: Another asset update has priority at this height'
			]);
			// The crossing is reported only, never answered (5.2).
			expect(
				w.sent.filter((m) => m.phase === PHASE.layout_refused),
				'no layout_refused'
			).to.deep.equal([]);
			expect(w.errors[1]).to.deep.equal([]);
		});
	});

	it("a replacement fee round takes the committed feerate, not the terms'", async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			expect(await w.start(0, [fee(400)])).to.equal('resolved');
			await w.drain();
			w.dropPhases(1);
			expect(await w.pay(0, [v2Add(0n, 23)])).to.equal('resolved');
			await w.drain();
			w.payments.splice(0, 2, false, false);
			w.deliverAll();
			await w.reconnect();
			expect([w.headText(0), w.headText(1)]).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
			expect(w.remembered(1, 2)!.changes).to.deep.equal([
				{ kind: 'fee', feeratePerKw: 400 }
			]);
		});
	});

	it('a kept layout answered at its deferred admission is answered once: the next block finds no session', async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({
				payments: [true, true],
				heights: [600900, undefined]
			});
			expect(
				await w.pay(0, [v2Add(0n, 24, undefined, { cltvExpiry: 601000 })])
			).to.equal('resolved');
			await w.drain();
			w.heights[1] = 600990;
			w.block(1);
			await w.drain();
			w.block(1);
			await w.drain();
			expect(
				w.sent.filter((m) => m.from === 1 && m.phase === PHASE.layout_refused)
			).to.have.length(1);
			expect(w.errors[0]).to.deep.equal([
				'Error: Asset update refused by the peer: Invalid or near-expiry asset HTLC'
			]);
		});
	});

	describe('the manager calls the transport each block (4.8)', function () {
		const sc = scratch('asset-payments-pins-');
		after(() => sc.release());

		it("an origin's layout lost once is sent again at the manager's next block and the round commits", async () => {
			await withPaymentsSwitch(async () => {
				const p = await conversionPair(sc, 'asset', {
					generations: [5, 5],
					payments: true
				});
				const O = p.opener,
					A = (1 - O) as 0 | 1;
				const layout = (m: IWireMessage): boolean =>
					m.from === O &&
					m.name === 'asset_update' &&
					decodeCustomMessage(m.payload).payload[41] === PHASE.layout;
				p.link.drop(layout, true);
				const t = (
					p.managers[O] as unknown as {
						assetUpdates: AssetSpliceUpdateTransport;
					}
				).assetUpdates;
				await paymentRoundOf(t)(p.id, [
					v2Add(0n, 22, undefined, {
						amountMsat: 1_000_000n,
						cltvExpiry: PAIR_HEIGHT + 400
					})
				]);
				await settleLong(p);
				expect(p.stores[A].assetSpliceUpdateHead(p.id).nextNumber).to.equal(1n);
				p.managers[O].handleNewBlock(PAIR_HEIGHT + 1);
				p.managers[A].handleNewBlock(PAIR_HEIGHT + 1);
				await settleLong(p);
				for (const i of [O, A])
					expect(
						p.stores[i].assetSpliceUpdateHead(p.id).nextNumber,
						'side ' + i
					).to.equal(2n);
			});
		});
	});
});
