/**
 * #2187 Step 1 (P0), contract section 14 as amended (v1.1, MUST 1, MUST 2,
 * NIT 3 and NIT 4): the manager, the ledger and the claims on real plain
 * final ledgers of generations 2 and 6. E1 and E2 (the event and the
 * aliases), D1 and D2 (the owed preimage at the deadline and in the claim),
 * A1 and O2's manager half (guards), I4b (a resolved add is not delivered
 * again) and the undelivered fulfil reader of MUST 1.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import type { IFinalOpeningRuntime } from '../../src/lightning/channel/final-opening-runtime';
import {
	finalChannelOutputClaims,
	finalOpeningOutputClaims
} from '../../src/lightning/chain/final-output-claims';
import { sha256 } from '../../src/lightning/crypto/provider';
import { decodeChannelReadyMessage } from '../../src/lightning/message/channel-funding';
import {
	encodeUpdateAddHtlcMessage,
	encodeUpdateFailHtlcMessage,
	encodeUpdateFulfillHtlcMessage
} from '../../src/lightning/message/channel-update';
import { MessageType } from '../../src/lightning/message/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch } from './helpers/channel-type-pairs';
import { conversionPair, PAIR_HEIGHT } from './helpers/conversion-managers';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import { plainUpdates } from './helpers/final-plain-wire';
import {
	fundReadyPair,
	generateSide,
	type Side
} from './helpers/final-update-pair';
import { createNode } from './helpers/loopback-nodes';
import { member } from './helpers/final-forward-world';

const NOT_ADMITTED = 'Final HTLC parameters cannot be admitted';
const GENERATIONS = [2, 6] as const;
const destination = Buffer.from('0014' + 'cd'.repeat(20), 'hex');
/** The preimage final-plain-wire's add pays. */
const WIRE_PREIMAGE = Buffer.alloc(32, 234);

type Aliases = Array<{ channelId: Buffer; local?: Buffer; peer?: Buffer }>;

/** Two original stores of one generation with a ready plain channel. */
function storePair(
	dir: string,
	generation: 2 | 6
): { stores: SqliteStorage[]; sides: Side[]; id: string } {
	const sides = [generateSide(generation), generateSide(generation)];
	const stores = sides.map((s, i) =>
		SqliteStorage.createFinalWallet(path.join(dir, 'w' + i), s.binding)
	);
	return {
		stores,
		sides,
		id: fundReadyPair(stores[0], stores[1], sides[0], sides[1])
	};
}

/** A bare manager over one store, as the plain gates tests build one. */
function managerOver(
	storage: SqliteStorage,
	side: Side,
	id: string
): { manager: ChannelManager; broadcasts: Transaction[]; errors: string[] } {
	const funding = Transaction.fromHex(
		storage.loadFinalOpening(id)!.fundingTxHex
	);
	const manager = Object.assign(Object.create(ChannelManager.prototype), {
		config: { finalOpening: { storage, root: side.root } },
		assetCollateral: new Map(),
		finalObservedFunding: new Map(),
		finalDepthByChannel: new Map([[id, new Set([funding.getId()])]]),
		finalObservedClose: new Map(),
		finalReads: new Map(),
		deadlinesChecked: new Set(),
		deadlineErrors: new Map(),
		finalTransport: { closed: (): void => undefined }
	}) as ChannelManager;
	const broadcasts: Transaction[] = [],
		errors: string[] = [];
	manager.on('broadcast:tx', (raw: Buffer) =>
		broadcasts.push(Transaction.fromBuffer(raw))
	);
	manager.on('error', (_id: Buffer | null, message: string) => {
		errors.push(message);
	});
	return { manager, broadcasts, errors };
}

describe('#2187 P0 final forwards: the manager, the ledger and the claims', function () {
	this.timeout(150_000);
	let dir: string;
	let stores: SqliteStorage[] = [];
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-forward-manager-'));
	});
	afterEach(() => {
		for (const s of stores.splice(0)) s.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	for (const generation of GENERATIONS) {
		describe(`generation ${generation}`, () => {
			it("E2. finalAliases: each side's local alias is its channel_ready's, and its peer alias is the other side's local one", async () => {
				const s = scratch('ff-e2-');
				try {
					const p = await conversionPair(s, 'plain', {
						generations: [generation, generation]
					});
					const aliases = [0, 1].map((i) =>
						member<(id?: Buffer) => Aliases>(
							p.managers[i],
							'finalAliases'
						)(p.channelId)
					);
					for (const i of [0, 1] as const) {
						const local = decodeChannelReadyMessage(
							p.stores[i].loadFinalLocalChannelReady(p.id)!
						).shortChannelId!;
						const peer = decodeChannelReadyMessage(
							p.stores[i].loadFinalPeerChannelReady(p.id)!
						).shortChannelId!;
						expect(aliases[i]).to.deep.equal([
							{ channelId: p.channelId, local, peer }
						]);
					}
					expect(aliases[0][0].local).to.deep.equal(aliases[1][0].peer);
					expect(aliases[1][0].local).to.deep.equal(aliases[0][0].peer);
					expect(
						member<(id?: Buffer) => Aliases>(p.managers[0], 'finalAliases')()
					).to.deep.equal(aliases[0]);
				} finally {
					s.release();
				}
			});

			it("E1. 'channel:final-usable' fires on both sides at a reconnect of a ready plain pair", async () => {
				const s = scratch('ff-e1-');
				try {
					const p = await conversionPair(s, 'plain', {
						generations: [generation, generation]
					});
					const heard: string[][] = [[], []];
					for (const i of [0, 1] as const)
						p.managers[i].on(
							'channel:final-usable' as never,
							((id: Buffer): void => {
								heard[i].push(id.toString('hex'));
							}) as never
						);
					// A reconnect follows a disconnect.
					p.disconnect();
					await p.reconnect();
					for (const i of [0, 1] as const) {
						expect(heard[i].length, 'side ' + i).to.be.greaterThan(0);
						expect(new Set(heard[i])).to.deep.equal(new Set([p.id]));
					}
				} finally {
					s.release();
				}
			});

			it("D1. the deadline exit takes a received HTLC to the chain at the claim buffer when the owed preimage answers, and not without (today's rule)", () => {
				const pair = storePair(dir, generation);
				stores = pair.stores;
				plainUpdates(pair.stores, pair.sides, pair.id).add(1100);
				const { manager, broadcasts, errors } = managerOver(
					pair.stores[1],
					pair.sides[1],
					pair.id
				);
				const asked: string[] = [];
				const owed = (
					id: string,
					htlcId: bigint,
					hash: Buffer
				): Buffer | undefined => {
					asked.push(
						`${id === pair.id}:${htlcId}:${hash.equals(sha256(WIRE_PREIMAGE))}`
					);
					return WIRE_PREIMAGE;
				};
				const check = manager.checkFinalHtlcDeadlines.bind(manager) as (
					...args: unknown[]
				) => void;
				check(1090, 10, 0);
				expect(broadcasts, "today's rule").to.deep.equal([]);
				check(1089, 10, 0, owed);
				expect(broadcasts, 'before the buffer').to.deep.equal([]);
				check(1090, 10, 0, (): undefined => undefined);
				expect(broadcasts, 'nothing owed').to.deep.equal([]);
				check(1090, 10, 0, owed);
				expect(errors).to.deep.equal([]);
				expect(broadcasts, 'exit at the buffer').to.have.length(1);
				expect(asked).to.include('true:0:true');
			});

			it('D2. the plain claim of a received HTLC takes the owed preimage, passed after the branch; none without it', () => {
				const pair = storePair(dir, generation);
				stores = pair.stores;
				plainUpdates(pair.stores, pair.sides, pair.id).add(1100);
				const store = pair.stores[1];
				// The receiver's latest commitment, which holds the HTLC.
				const parent = Transaction.fromBuffer(
					store.loadFinalResolutionStates(pair.id)!.local.tx
				);
				const runtime = {
					root: pair.sides[1].root,
					storage: store
				} as unknown as IFinalOpeningRuntime;
				const id = Buffer.from(pair.id, 'hex');
				const carries = (
					claims: ReturnType<typeof finalOpeningOutputClaims>
				): boolean =>
					claims.some((c) =>
						(c.tx?.ins[0].witness ?? []).some((item) =>
							item.equals(WIRE_PREIMAGE)
						)
					);
				const seen: string[] = [];
				const owed = (hash: Buffer, htlcId: bigint): Buffer => {
					seen.push(`${hash.equals(sha256(WIRE_PREIMAGE))}:${htlcId}`);
					return WIRE_PREIMAGE;
				};
				const plain = finalOpeningOutputClaims as unknown as (
					...args: unknown[]
				) => ReturnType<typeof finalOpeningOutputClaims>;
				const dispatched = finalChannelOutputClaims as unknown as (
					...args: unknown[]
				) => ReturnType<typeof finalOpeningOutputClaims>;
				expect(
					carries(plain(runtime, id, parent, destination, 1)),
					'none without'
				).to.equal(false);
				expect(
					carries(
						plain(
							runtime,
							id,
							parent,
							destination,
							1,
							undefined,
							undefined,
							owed
						)
					)
				).to.equal(true);
				const kind = (): 'plain' => 'plain';
				expect(
					carries(
						dispatched(
							runtime,
							id,
							parent,
							destination,
							1,
							undefined,
							undefined,
							kind,
							{},
							undefined
						)
					),
					'dispatch, none without'
				).to.equal(false);
				expect(
					carries(
						dispatched(
							runtime,
							id,
							parent,
							destination,
							1,
							undefined,
							undefined,
							kind,
							{},
							undefined,
							owed
						)
					),
					'dispatch passes it'
				).to.equal(true);
				expect(seen).to.include('true:0');
			});

			it('I4b. after a local fail and after a local fulfil of a received HTLC, its add is no longer undelivered', () => {
				const pair = storePair(dir, generation);
				stores = pair.stores;
				const [a, b] = pair.stores;
				const [alice, bob] = pair.sides;
				const add = (n: bigint): Buffer =>
					encodeUpdateAddHtlcMessage({
						channelId: Buffer.from(pair.id, 'hex'),
						id: n,
						amountMsat: 8_000_000n,
						paymentHash: sha256(WIRE_PREIMAGE),
						cltvExpiry: 1100,
						onionRoutingPacket: Buffer.alloc(1366)
					});
				const exchange = (
					from: SqliteStorage,
					to: SqliteStorage,
					f: Side,
					t: Side
				): void => {
					const sig = from.signFinalUpdateCommitment(pair.id, f.root);
					from.acceptFinalUpdateRevocation(
						pair.id,
						to.acceptFinalUpdateCommitment(pair.id, t.root, sig)
					);
				};
				for (const n of [0n, 1n]) {
					b.stageFinalHtlcUpdate(
						pair.id,
						'local',
						MessageType.UPDATE_ADD_HTLC,
						add(n)
					);
					a.stageFinalHtlcUpdate(
						pair.id,
						'peer',
						MessageType.UPDATE_ADD_HTLC,
						add(n)
					);
				}
				exchange(b, a, bob, alice);
				exchange(a, b, alice, bob);
				const addsFor = (n: bigint): number =>
					a
						.loadFinalUpdateDeliveries(pair.id)
						.filter(
							(d) =>
								d.direction === 'peer' &&
								d.type === MessageType.UPDATE_ADD_HTLC &&
								d.payload.readBigUInt64BE(32) === n
						).length;
				expect([addsFor(0n), addsFor(1n)]).to.deep.equal([1, 1]);
				a.stageFinalHtlcUpdate(
					pair.id,
					'local',
					MessageType.UPDATE_FAIL_HTLC,
					encodeUpdateFailHtlcMessage({
						channelId: Buffer.from(pair.id, 'hex'),
						id: 0n,
						reason: Buffer.alloc(292, 1)
					})
				);
				expect(addsFor(0n), 'after the fail').to.equal(0);
				expect(addsFor(1n), 'another HTLC keeps its add').to.equal(1);
				a.stageFinalHtlcUpdate(
					pair.id,
					'local',
					MessageType.UPDATE_FULFILL_HTLC,
					encodeUpdateFulfillHtlcMessage({
						channelId: Buffer.from(pair.id, 'hex'),
						id: 1n,
						paymentPreimage: WIRE_PREIMAGE
					})
				);
				expect(addsFor(1n), 'after the fulfil').to.equal(0);
			});

			it("MUST 1's reader. an offer the peer fulfilled is gone from the ledger while its fulfil is undelivered: finalFulfilUndelivered says so until it is delivered", () => {
				const pair = storePair(dir, generation);
				stores = pair.stores;
				const wire = plainUpdates(pair.stores, pair.sides, pair.id);
				wire.add(1100);
				wire.stage(
					1,
					MessageType.UPDATE_FULFILL_HTLC,
					encodeUpdateFulfillHtlcMessage({
						channelId: Buffer.from(pair.id, 'hex'),
						id: 0n,
						paymentPreimage: WIRE_PREIMAGE
					})
				);
				wire.exchange(1);
				wire.exchange(0);
				const { manager } = managerOver(pair.stores[0], pair.sides[0], pair.id);
				const undelivered = member<(id: string, htlcId: bigint) => boolean>(
					manager,
					'finalFulfilUndelivered'
				);
				expect(
					manager.finalOfferedHtlc(pair.id, 0n, sha256(WIRE_PREIMAGE))
				).to.equal(null);
				expect(undelivered(pair.id, 0n)).to.equal(true);
				expect(undelivered(pair.id, 1n)).to.equal(false);
				for (const d of pair.stores[0].loadFinalUpdateDeliveries(pair.id))
					pair.stores[0].ackFinalUpdateDelivery(pair.id, d.id);
				expect(undelivered(pair.id, 0n)).to.equal(false);
			});
		});
	}

	it('I4b. a received add a manager failed back inside its delivery is not delivered again when the ack is missed', async () => {
		const s = scratch('ff-i4b-');
		try {
			const p = await conversionPair(s, 'plain', { generations: [2, 2] });
			const delivered: bigint[] = [];
			const inside: number[] = [];
			const failed: boolean[] = [];
			const ack = p.stores[0].ackFinalUpdateDelivery.bind(p.stores[0]);
			let missed = false;
			p.stores[0].ackFinalUpdateDelivery = (
				id: string,
				delivery: bigint
			): void => {
				// The stop between the staged fail and the ack: one ack is lost.
				if (!missed && delivered.length === 1) {
					missed = true;
					return;
				}
				ack(id, delivery);
			};
			p.managers[0].on('htlc:forwarded', (_id: Buffer, htlcId: bigint) => {
				delivered.push(htlcId);
				if (delivered.length > 1) return;
				failed.push(
					p.managers[0].failHtlc(p.channelId, htlcId, Buffer.alloc(292, 1)).ok
				);
				inside.push(
					p.stores[0]
						.loadFinalUpdateDeliveries(p.id)
						.filter((d) => d.type === MessageType.UPDATE_ADD_HTLC).length
				);
			});
			const added = p.managers[1].addHtlc(
				p.channelId,
				1_000_000n,
				sha256(WIRE_PREIMAGE),
				PAIR_HEIGHT + 100,
				Buffer.alloc(1366)
			);
			expect(added.ok, added.error).to.equal(true);
			await p.settle();
			expect(failed, 'the fail back was staged').to.deep.equal([true]);
			expect(delivered, 'delivered once').to.deep.equal([0n]);
			expect(inside, 'the add left the deliveries with the fail').to.deep.equal(
				[0]
			);
		} finally {
			s.release();
		}
	});

	it('A1 and O2 (guards, green at base). the final add refuses custom records, forwardOf, forwardTerms and a moved expected id, and stages nothing (control: the add at the next id)', async () => {
		const s = scratch('ff-a1-');
		try {
			const p = await conversionPair(s, 'plain', { generations: [2, 2] });
			const m = p.managers[0];
			const next = (): bigint => m.finalUpdateStatus(p.id)!.nextLocalHtlcId;
			const before = next();
			const add = (options: Record<string, unknown>): string | undefined =>
				m.addHtlc(
					p.channelId,
					1_000_000n,
					sha256(WIRE_PREIMAGE),
					PAIR_HEIGHT + 100,
					Buffer.alloc(1366),
					undefined,
					undefined,
					options
				).error;
			expect(
				add({ customRecords: new Map([[65543n, Buffer.alloc(8)]]) })
			).to.equal(NOT_ADMITTED);
			expect(
				add({ forwardOf: { channelId: p.channelId, htlcId: 0n } })
			).to.equal(NOT_ADMITTED);
			expect(
				add({
					forwardTerms: {
						shortChannelId: Buffer.alloc(8),
						amountToForwardMsat: 1n,
						incomingValueMsat: 1n
					}
				})
			).to.equal(NOT_ADMITTED);
			expect(add({ expectedHtlcId: before + 1n })).to.equal(NOT_ADMITTED);
			expect(next()).to.equal(before);
			expect(m.finalUpdateStatus(p.id)!.pending).to.equal(null);
			expect(add({ expectedHtlcId: before })).to.equal(undefined);
			expect(next()).to.equal(before + 1n);
		} finally {
			s.release();
		}
	});

	it("E1. no 'channel:final-usable' for an asset pair's reconnect; one at a generation 6 adoption to plain", async () => {
		const s = scratch('ff-e1b-');
		try {
			const asset = await conversionPair(s, 'asset', { generations: [6, 6] });
			const heard: string[] = [];
			for (const m of asset.managers)
				m.on(
					'channel:final-usable' as never,
					((id: Buffer): void => {
						heard.push(id.toString('hex'));
					}) as never
				);
			asset.disconnect();
			await asset.reconnect();
			expect(heard, 'asset reconnect').to.deep.equal([]);
			const r = await lockRun(s, 'asset');
			const adopted: string[][] = [[], []];
			for (const i of [0, 1] as const)
				r.p.managers[i].on(
					'channel:final-usable' as never,
					((id: Buffer): void => {
						adopted[i].push(id.toString('hex'));
					}) as never
				);
			await adoptBoth(r);
			for (const i of [0, 1] as const)
				expect(adopted[i], 'side ' + i).to.include(r.p.id);
		} finally {
			s.release();
		}
	});

	it("D2. the node's owed preimage answers only for a received HTLC a link names", () => {
		const node = createNode('ff-d2-node', 7);
		try {
			const preimage = Buffer.alloc(32, 9);
			const hash = sha256(preimage);
			const id = Buffer.alloc(32, 4);
			const n = node as unknown as {
				preimages: Map<string, Buffer>;
				forwardedHtlcs: Map<string, { inChannelId: Buffer; inHtlcId: bigint }>;
			};
			n.preimages.set(hash.toString('hex'), preimage);
			const owed = member<
				(id: string, htlcId: bigint, hash: Buffer) => Buffer | undefined
			>(node, 'owedFinalPreimage');
			expect(owed(id.toString('hex'), 3n, hash), 'no link').to.equal(undefined);
			n.forwardedHtlcs.set('ab'.repeat(32) + ':offered-0', {
				inChannelId: id,
				inHtlcId: 3n
			});
			expect(owed(id.toString('hex'), 3n, hash)).to.deep.equal(preimage);
			expect(owed(id.toString('hex'), 4n, hash), 'another HTLC').to.equal(
				undefined
			);
		} finally {
			node.destroy();
		}
	});
});
