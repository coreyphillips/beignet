/**
 * #2187 Step 1 (P0): pins for the mutation check's survivors, each named
 * by the guard or branch it holds. Node-level pins run in the world of
 * helpers/final-forward-world.ts; the manager, ledger and claim pins on
 * real plain final ledgers.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import * as outputClaims from '../../src/lightning/chain/final-output-claims';
import { OutputType } from '../../src/lightning/chain/types';
import { BITCOIN_CHAIN_HASH } from '../../src/lightning/channel/types';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import type { IFinalOpeningRuntime } from '../../src/lightning/channel/final-opening-runtime';
import { sha256 } from '../../src/lightning/crypto/provider';
import {
	decodeChannelUpdateMessage,
	encodeChannelUpdateMessage
} from '../../src/lightning/gossip/messages';
import type { IChannelUpdateMessage } from '../../src/lightning/gossip/types';
import { signChannelUpdate } from '../../src/lightning/gossip/validation';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import {
	encodeUpdateAddHtlcMessage,
	encodeUpdateFailHtlcMessage,
	encodeUpdateFulfillHtlcMessage
} from '../../src/lightning/message/channel-update';
import { MessageType } from '../../src/lightning/message/types';
import { PaymentStatus } from '../../src/lightning/node/types';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { finalTestNode } from './helpers/asset-conversion-node';
import { scratch } from './helpers/channel-type-pairs';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import { conversionPair } from './helpers/conversion-managers';
import { plainUpdates } from './helpers/final-plain-wire';
import {
	fundReadyPair,
	generateSide,
	type Side
} from './helpers/final-update-pair';
import {
	commitsOf,
	field,
	finalForwardWorld,
	hop,
	hopsFromWallet,
	hopsToWallet,
	member,
	nodeKeyOf,
	pay,
	settle,
	type IWorld
} from './helpers/final-forward-world';

const TEMPORARY_CHANNEL_FAILURE = 0x1000 | 7;
const INVALID_ONION_BLINDING = 0x8000 | 0x4000 | 24;
const WIRE_PREIMAGE = Buffer.alloc(32, 234);
const destination = Buffer.from('0014' + 'cd'.repeat(20), 'hex');

type Links = Map<string, { inChannelId: Buffer; inHtlcId: bigint }>;
const linksOf = (w: IWorld): Links =>
	(w.B as unknown as { forwardedHtlcs: Links }).forwardedHtlcs;

async function holdToC(w: IWorld, amountMsat = 100_000n): Promise<Buffer> {
	const inv = w.C.createInvoice({ amountMsat, description: 'pin', hold: true });
	pay(
		w.A,
		hopsToWallet(w, 'C', amountMsat),
		inv.paymentHash,
		inv.paymentSecret
	);
	await settle();
	return inv.paymentHash;
}

async function holdFromC(w: IWorld, amountMsat = 100_000n): Promise<Buffer> {
	const inv = w.A.createInvoice({ amountMsat, description: 'pin', hold: true });
	pay(
		w.C,
		hopsFromWallet(w, 'C', amountMsat),
		inv.paymentHash,
		inv.paymentSecret
	);
	await settle();
	return inv.paymentHash;
}

const preimageOf = (node: IWorld['A'], hash: Buffer): Buffer =>
	(node as unknown as { preimages: Map<string, Buffer> }).preimages.get(
		hash.toString('hex')
	)!;

function signedUpdate(msg: IChannelUpdateMessage, key: Buffer): Buffer {
	const payload = encodeChannelUpdateMessage({
		...msg,
		signature: Buffer.alloc(64)
	});
	signChannelUpdate(payload, key).copy(payload, 0);
	return payload;
}

describe('#2187 P0 final forwards, part 5: pins of the mutation check', function () {
	this.timeout(150_000);
	let w: IWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
		sinon.restore();
	});

	describe('the node', () => {
		it("a 'channel:final-usable' before any local alias enters nothing and throws nothing", async () => {
			w = await finalForwardWorld({
				tag: 'ff5-usable',
				usable: false,
				localReady: false
			});
			w.usable('F', 'B');
			await settle();
			expect([
				...field<Map<string, Buffer>>(w.B, 'finalScidToChannelId').keys()
			]).to.deep.equal([]);
		});

		it('an add that throws takes its committed link back from the store and from memory', async () => {
			w = await finalForwardWorld({ tag: 'ff5-throw' });
			w.F.addMode.B = { kind: 'throw' };
			const inv = w.C.createInvoice({
				amountMsat: 50_000n,
				description: 'pin'
			});
			try {
				pay(
					w.A,
					hopsToWallet(w, 'C', 50_000n),
					inv.paymentHash,
					inv.paymentSecret
				);
			} catch {
				// the throw may surface at the payer's call in a loopback world
			}
			await settle();
			expect(w.F.adds).to.have.length(1);
			expect(w.links()).to.deep.equal([]);
			expect(w.storedLinks()).to.deep.equal([]);
		});

		it('a refused add whose link delete is refused keeps the link on disk as in memory', async () => {
			w = await finalForwardWorld({ tag: 'ff5-staged' });
			commitsOf(w.B, (types) =>
				types.join() === 'delete_forwarded_htlc'
					? new Error('world: refused')
					: undefined
			);
			w.F.addMode.B = { kind: 'refuse', error: 'world: away' };
			const hash = await holdToC(w);
			expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.FAILED);
			expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
			expect(w.storedLinks()).to.deep.equal(['F:offered-5 <- AB:0']);
		});

		it('an offer that timed out on the chain fails its inbound back at the next block', async () => {
			w = await finalForwardWorld({ tag: 'ff5-terminal' });
			const hash = await holdToC(w);
			w.F.terminal.add('B:5');
			w.B.handleNewBlock(201);
			await settle();
			expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.FAILED);
			expect(w.A.getPayment(hash)?.failureCode).to.equal(
				TEMPORARY_CHANNEL_FAILURE
			);
			expect(w.links()).to.deep.equal([]);
		});

		it('a settled forward whose outgoing channel is neither a channel nor a final one writes no history row', async () => {
			w = await finalForwardWorld({ tag: 'ff5-nopeel' });
			const hash = await holdToC(w);
			const links = linksOf(w);
			const forward = links.get(w.F.id.toString('hex') + ':offered-5')!;
			links.delete(w.F.id.toString('hex') + ':offered-5');
			links.set('ee'.repeat(32) + ':offered-5', forward);
			(w.B as unknown as { preimages: Map<string, Buffer> }).preimages.set(
				hash.toString('hex'),
				preimageOf(w.C, hash)
			);
			member<(id: Buffer) => void>(w.B, 'settleForwardsOwedUpstream')(w.ab);
			await settle();
			expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
			expect(w.B.listForwards()).to.deep.equal([]);
		});

		it('an incoming onion that no longer peels writes no row, and the settle goes on', async () => {
			w = await finalForwardWorld({ tag: 'ff5-peel', secondWallet: true });
			const inv = w.C.createInvoice({
				amountMsat: 100_000n,
				description: 'pin',
				hold: true
			});
			pay(
				w.D,
				[
					hop(w.B, w.G.alias.D, 102_010n, 90),
					hop(w.C, w.F.alias.B, 100_000n, 40)
				],
				inv.paymentHash,
				inv.paymentSecret
			);
			await settle();
			expect(w.links()).to.deep.equal(['F:offered-5 <- G:7']);
			const entry = w.G.htlcs.get('D:7')!;
			entry.onion = Buffer.alloc(entry.onion.length, 1);
			expect(w.C.settleHeldHtlc(inv.paymentHash)).to.equal(true);
			await settle();
			expect(w.D.getPayment(inv.paymentHash)?.status).to.equal(
				PaymentStatus.COMPLETED
			);
			expect(w.B.listForwards()).to.deep.equal([]);
		});

		it('a preimage settles only the final inbound of its own hash', async () => {
			w = await finalForwardWorld({ tag: 'ff5-gate', bOpens: true });
			const first = await holdFromC(w, 100_000n);
			await holdFromC(w, 90_000n);
			expect(w.links().sort()).to.deep.equal([
				'AB:offered-0 <- F:9',
				'AB:offered-1 <- F:10'
			]);
			member<(hash: Buffer, preimage: Buffer) => void>(
				w.B,
				'handleOnChainPreimageLearned'
			)(first, preimageOf(w.A, first));
			await settle();
			expect(w.F.log).to.include('B fulfil F id=9');
			expect(w.F.log).to.not.include('B fulfil F id=10');
			expect(w.links()).to.deep.equal(['AB:offered-1 <- F:10']);
		});

		it('a refused commit of the preimage asks no fulfil of F and keeps the link', async () => {
			w = await finalForwardWorld({ tag: 'ff5-commit', bOpens: true });
			const hash = await holdFromC(w);
			let refuse = true;
			commitsOf(w.B, (types) =>
				refuse && types.join() === 'payment_preimage'
					? new Error('world: refused')
					: undefined
			);
			expect(w.A.settleHeldHtlc(hash)).to.equal(true);
			await settle();
			expect(w.F.log).to.not.include('B fulfil F id=9');
			expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
			refuse = false;
			w.B.handleNewBlock(201);
			await settle();
			expect(w.C.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		});

		it("a final inbound's settle frees its shared secret and emits the history event", async () => {
			w = await finalForwardWorld({ tag: 'ff5-secret', bOpens: true });
			const settled: Array<{ inChannelId: Buffer; outChannelId: Buffer }> = [];
			w.B.on(
				'htlc:forwarded',
				(e: { inChannelId: Buffer; outChannelId: Buffer }) => settled.push(e)
			);
			const hash = await holdFromC(w);
			const secrets = (): Map<string, Buffer> =>
				(w!.B as unknown as { receivedHtlcSharedSecrets: Map<string, Buffer> })
					.receivedHtlcSharedSecrets;
			const key = w.F.id.toString('hex') + ':9';
			expect(secrets().has(key)).to.equal(true);
			expect(w.A.settleHeldHtlc(hash)).to.equal(true);
			await settle();
			expect(secrets().has(key)).to.equal(false);
			expect(
				settled.map((e) => [
					w!.nameOf(e.inChannelId),
					w!.nameOf(e.outChannelId)
				])
			).to.deep.equal([['F', 'AB']]);
		});

		it("a blinded final inbound, known by its entry's blinding point, fails malformed with its received onion's hash", async () => {
			w = await finalForwardWorld({ tag: 'ff5-blinded', bOpens: true });
			const hash = await holdFromC(w);
			const entry = w.F.htlcs.get('C:9')!;
			entry.blindingPoint = getPublicKey(crypto.randomBytes(32));
			(
				w.B as unknown as { blindedIncomingHtlcs: Map<string, string> }
			).blindedIncomingHtlcs.clear();
			w.A.cancelHoldInvoice(hash);
			await settle();
			expect(w.F.malformed.map((m) => [m.by, m.id, m.code])).to.deep.equal([
				['B', 9n, INVALID_ONION_BLINDING]
			]);
			expect(w.F.malformed[0].sha256OfOnion).to.deep.equal(sha256(entry.onion));
			expect(w.links()).to.deep.equal([]);
		});

		it('a fail F refuses keeps the link, and the block pass fails it later', async () => {
			w = await finalForwardWorld({ tag: 'ff5-failok', bOpens: true });
			const hash = await holdFromC(w);
			w.F.removalMode.B = { kind: 'refuse', error: 'world: away' };
			w.A.cancelHoldInvoice(hash);
			await settle();
			expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
			expect(w.storedLinks()).to.deep.equal(['AB:offered-0 <- F:9']);
			expect(w.C.getPayment(hash)?.status).to.equal(PaymentStatus.PENDING);
			w.F.removalMode.B = { kind: 'deliver' };
			w.B.handleNewBlock(201);
			await settle();
			expect(w.C.getPayment(hash)?.status).to.equal(PaymentStatus.FAILED);
			expect(w.links()).to.deep.equal([]);
		});

		it('a final inbound fail back emits htlc:forward-failed', async () => {
			w = await finalForwardWorld({ tag: 'ff5-failevent', bOpens: true });
			const failed: Array<{ inChannelId: Buffer }> = [];
			w.B.on('htlc:forward-failed', (e: { inChannelId: Buffer }) =>
				failed.push(e)
			);
			pay(
				w.C,
				hopsFromWallet(w, 'C', 100_000n),
				crypto.randomBytes(32),
				crypto.randomBytes(32)
			);
			await settle();
			expect(failed.map((e) => w!.nameOf(e.inChannelId))).to.deep.equal(['F']);
		});

		it('the owed pass skips a final inbound with no update status, and keeps its link', async () => {
			w = await finalForwardWorld({ tag: 'ff5-nostatus', bOpens: true });
			await holdFromC(w);
			w.F.plain = false;
			member<(id: Buffer) => void>(w.B, 'settleForwardsOwedUpstream')(w.F.id);
			await settle();
			expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
		});

		it('the owed pass drops no link of an ordinary inbound whose entry is gone', async () => {
			w = await finalForwardWorld({ tag: 'ff5-ordinary' });
			linksOf(w).set(w.F.id.toString('hex') + ':offered-4', {
				inChannelId: w.ab,
				inHtlcId: 77n
			});
			member<(id: Buffer) => void>(w.B, 'settleForwardsOwedUpstream')(w.ab);
			await settle();
			expect(w.links()).to.deep.equal(['F:offered-4 <- AB:77']);
			expect(w.logs.map((l) => l.action)).to.not.include(
				'forward_link_dropped'
			);
		});

		it("a fail back in over F waits for the outgoing leg's removal round (the hash is read off the final entry)", async () => {
			w = await finalForwardWorld({ tag: 'ff5-deferred', bOpens: true });
			pay(
				w.C,
				hopsFromWallet(w, 'C', 100_000n),
				crypto.randomBytes(32),
				crypto.randomBytes(32)
			);
			await settle();
			expect(w.logs.map((l) => l.action)).to.include('forward_fail_deferred');
			expect(w.F.log).to.include('B fail F id=9');
		});

		it('a stale final link whose delete is refused stays in memory', async () => {
			w = await finalForwardWorld({ tag: 'ff5-dropcheck', bOpens: true });
			await holdFromC(w);
			w.F.htlcs.delete('C:9');
			let refuse = true;
			commitsOf(w.B, (types) =>
				refuse && types.join() === 'delete_forwarded_htlc'
					? new Error('world: refused')
					: undefined
			);
			member<(id: Buffer) => void>(w.B, 'settleForwardsOwedUpstream')(w.F.id);
			await settle();
			expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
			refuse = false;
			member<(id: Buffer) => void>(w.B, 'settleForwardsOwedUpstream')(w.F.id);
			await settle();
			expect(w.links()).to.deep.equal([]);
		});

		it('a final status that throws keeps a held link through the block pass', async () => {
			w = await finalForwardWorld({ tag: 'ff5-throws' });
			linksOf(w).set(w.F.id.toString('hex') + ':offered-5', {
				inChannelId: w.ab,
				inHtlcId: 99n
			});
			w.F.statusThrows = true;
			w.B.handleNewBlock(201);
			await settle();
			expect(w.links()).to.deep.equal(['F:offered-5 <- AB:99']);
		});

		it('a chain timeout of another hash fails no final inbound', async () => {
			w = await finalForwardWorld({ tag: 'ff5-hash', bOpens: true });
			await holdFromC(w);
			member<(...args: unknown[]) => void>(w.B, 'handleOnChainOutputResolved')(
				w.ab,
				OutputType.OFFERED_HTLC,
				crypto.randomBytes(32),
				0n
			);
			await settle();
			expect(w.F.log).to.not.include('B fail F id=9');
			expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
		});

		it("a preimage learned on the chain leaves another hash's forward out over F linked", async () => {
			w = await finalForwardWorld({ tag: 'ff5-channel' });
			const first = await holdToC(w, 100_000n);
			const second = await holdToC(w, 90_000n);
			member<(hash: Buffer, preimage: Buffer) => void>(
				w.B,
				'handleOnChainPreimageLearned'
			)(first, preimageOf(w.C, first));
			await settle();
			expect(w.A.getPayment(first)?.status).to.equal(PaymentStatus.COMPLETED);
			expect(w.links()).to.deep.equal(['F:offered-6 <- AB:1']);
			expect(w.C.settleHeldHtlc(second)).to.equal(true);
			await settle();
			expect(w.A.getPayment(second)?.status).to.equal(PaymentStatus.COMPLETED);
		});

		it("the block's deadline check is given the node's owed preimage", async () => {
			w = await finalForwardWorld({ tag: 'ff5-deadline' });
			const spy = sinon.spy(w.B.getChannelManager(), 'checkFinalHtlcDeadlines');
			w.B.handleNewBlock(201);
			const owed = spy.lastCall.args[3] as unknown as
				| ((id: string, htlcId: bigint, hash: Buffer) => Buffer | undefined)
				| undefined;
			expect(owed).to.be.a('function');
			const preimage = Buffer.alloc(32, 5);
			(w.B as unknown as { preimages: Map<string, Buffer> }).preimages.set(
				sha256(preimage).toString('hex'),
				preimage
			);
			linksOf(w).set(w.ab.toString('hex') + ':offered-7', {
				inChannelId: w.F.id,
				inHtlcId: 4n
			});
			expect(owed!(w.F.id.toString('hex'), 4n, sha256(preimage))).to.deep.equal(
				preimage
			);
		});

		it('no NO_ROUTING_HINTS for a wallet whose only final channel is of an asset type', async () => {
			w = await finalForwardWorld({ tag: 'ff5-warn' });
			w.F.plain = false;
			const errors: string[] = [];
			w.C.on('node:error', (e: { code: string }) => errors.push(e.code));
			w.C.createInvoice({ amountMsat: 1000n, description: 'pin' });
			expect(errors).to.not.include('NO_ROUTING_HINTS');
		});

		it("the adoption ignores an update naming C's alias from another node, on another chain, signed by C, or no newer; and the early slot is emptied", async () => {
			w = await finalForwardWorld({
				tag: 'ff5-adopt',
				chainHashes: [Buffer.alloc(32, 0x0f)]
			});
			const C = w.C as unknown as {
				earlyPeerUpdates: Map<string, Map<string, Buffer>>;
			};
			expect(C.earlyPeerUpdates.get(w.B.getNodeId())).to.equal(undefined);
			const sent = w.wire.filter(
				(m) =>
					m.from === 'B' &&
					m.to === 'C' &&
					m.type === MessageType.CHANNEL_UPDATE
			);
			const update = decodeChannelUpdateMessage(sent[sent.length - 1].payload);
			const kept = (): Record<string, unknown> | undefined =>
				field<Map<string, Record<string, unknown>>>(
					w!.C,
					'finalPeerPolicies'
				).get(w!.F.id.toString('hex'));
			const before = { ...kept() };
			const deliver = (
				from: 'A' | 'B',
				msg: IChannelUpdateMessage,
				key: Buffer
			): void =>
				w!.C.handlePeerMessage(
					w!.nodes[from].getNodeId(),
					MessageType.CHANNEL_UPDATE,
					signedUpdate(msg, key)
				);
			const later = (fee: number, plus: number): IChannelUpdateMessage => ({
				...update,
				feeBaseMsat: fee,
				timestamp: update.timestamp + plus
			});
			// From A, signed by A, with the direction bit that names A.
			const aFirst =
				Buffer.compare(
					Buffer.from(w.A.getNodeId(), 'hex'),
					Buffer.from(w.C.getNodeId(), 'hex')
				) < 0;
			deliver(
				'A',
				{ ...later(7000, 3), channelFlags: aFirst ? 0 : 1 },
				nodeKeyOf(w.tag, 'A')
			);
			// Another chain.
			deliver(
				'B',
				{ ...later(7100, 4), chainHash: BITCOIN_CHAIN_HASH },
				nodeKeyOf(w.tag, 'B')
			);
			// Signed by C with C's own direction bit, sent as B's.
			deliver(
				'B',
				{ ...later(7200, 5), channelFlags: update.channelFlags ^ 1 },
				nodeKeyOf(w.tag, 'C')
			);
			// No newer than the kept one.
			deliver('B', later(7300, 0), nodeKeyOf(w.tag, 'B'));
			expect(kept()).to.deep.equal(before);
		});
	});

	describe('the claim builders the node wires', () => {
		for (const generation of [2, 6] as const) {
			it(`generation ${generation}: the chain watcher's claim builder is given the node's owed preimage`, () => {
				const running = finalTestNode(generation);
				try {
					const name =
						generation === 6
							? 'finalChannelOutputClaims'
							: 'finalOpeningOutputClaims';
					const stub = sinon.stub(outputClaims, name).returns([]);
					const watcher = (
						running.node as unknown as {
							chainWatcher: {
								finalOutputClaims(
									id: Buffer,
									parent: Transaction,
									destination: Buffer,
									rate: number,
									trimmed?: unknown
								): unknown;
							};
						}
					).chainWatcher;
					const id = Buffer.alloc(32, 3);
					watcher.finalOutputClaims(id, new Transaction(), destination, 1);
					const args = stub.lastCall.args as unknown[];
					// #2187 Step 6a (section 3): the generation 6 builder takes the
					// profile's claims after the owed preimage; mainnet's rules are last.
					const owed = args[args.length - (generation === 6 ? 3 : 2)] as (
						hash: Buffer,
						htlcId: bigint
					) => Buffer | undefined;
					expect(owed).to.be.a('function');
					const n = running.node as unknown as {
						preimages: Map<string, Buffer>;
						forwardedHtlcs: Links;
					};
					const preimage = Buffer.alloc(32, 6);
					n.preimages.set(sha256(preimage).toString('hex'), preimage);
					n.forwardedHtlcs.set('ab'.repeat(32) + ':offered-1', {
						inChannelId: id,
						inHtlcId: 2n
					});
					expect(owed(sha256(preimage), 2n)).to.deep.equal(preimage);
				} finally {
					running.close();
				}
			});
		}
	});

	describe('the manager, the ledger and the claims', () => {
		let dir: string;
		let stores: SqliteStorage[] = [];
		beforeEach(() => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-forward-pins-'));
		});
		afterEach(() => {
			for (const s of stores.splice(0)) s.close();
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const storePair = (
			generation: 2 | 6
		): { stores: SqliteStorage[]; sides: Side[]; id: string } => {
			const sides = [generateSide(generation), generateSide(generation)];
			const made = sides.map((s, i) =>
				SqliteStorage.createFinalWallet(path.join(dir, 'w' + i), s.binding)
			);
			stores = made;
			return {
				stores: made,
				sides,
				id: fundReadyPair(made[0], made[1], sides[0], sides[1])
			};
		};

		it('an unknown channel has no aliases', async () => {
			const s = scratch('ff5-aliases-');
			try {
				const p = await conversionPair(s, 'plain', { generations: [2, 2] });
				expect(
					member<(id?: Buffer) => unknown[]>(
						p.managers[0],
						'finalAliases'
					)(Buffer.alloc(32, 1))
				).to.deep.equal([]);
			} finally {
				s.release();
			}
		});

		it("an adoption to an asset type emits no 'channel:final-usable'", async () => {
			const s = scratch('ff5-toasset-');
			try {
				const r = await lockRun(s, 'plain');
				const heard: string[] = [];
				for (const m of r.p.managers)
					m.on('channel:final-usable', (id: Buffer): void => {
						heard.push(id.toString('hex'));
					});
				await adoptBoth(r);
				expect(heard).to.deep.equal([]);
			} finally {
				s.release();
			}
		});

		it("the undelivered fulfil reader counts only the peer's fulfil of that id", () => {
			const pair = storePair(2);
			const [a, b] = pair.stores;
			const [alice, bob] = pair.sides;
			const id = Buffer.from(pair.id, 'hex');
			const add = (n: bigint): Buffer =>
				encodeUpdateAddHtlcMessage({
					channelId: id,
					id: n,
					amountMsat: 8_000_000n,
					paymentHash: sha256(WIRE_PREIMAGE),
					cltvExpiry: 1100,
					onionRoutingPacket: Buffer.alloc(1366)
				});
			const stage = (
				from: SqliteStorage,
				to: SqliteStorage,
				type: MessageType,
				wire: Buffer
			): void => {
				from.stageFinalHtlcUpdate(pair.id, 'local', type, wire);
				to.stageFinalHtlcUpdate(pair.id, 'peer', type, wire);
			};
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
			// Commitment rounds both ways until neither side owes one.
			const round = (): void => {
				for (let i = 0; i < 6; i++)
					for (const [from, to, f, t] of [
						[a, b, alice, bob],
						[b, a, bob, alice]
					] as const)
						if (from.loadFinalUpdateStatus(pair.id)!.needsPeerCommitment)
							exchange(from, to, f, t);
			};
			// a offers 0 and b offers 0; a fulfils b's 0; b fails a's 0.
			stage(a, b, MessageType.UPDATE_ADD_HTLC, add(0n));
			stage(b, a, MessageType.UPDATE_ADD_HTLC, add(0n));
			round();
			stage(
				a,
				b,
				MessageType.UPDATE_FULFILL_HTLC,
				encodeUpdateFulfillHtlcMessage({
					channelId: id,
					id: 0n,
					paymentPreimage: WIRE_PREIMAGE
				})
			);
			stage(
				b,
				a,
				MessageType.UPDATE_FAIL_HTLC,
				encodeUpdateFailHtlcMessage({
					channelId: id,
					id: 0n,
					reason: Buffer.alloc(292, 1)
				})
			);
			round();
			round();
			// The reader needs only the storage.
			const manager = Object.assign(Object.create(ChannelManager.prototype), {
				config: { finalOpening: { storage: a, root: alice.root } }
			}) as ChannelManager;
			const types = a
				.loadFinalUpdateDeliveries(pair.id)
				.map((d) => `${d.direction}:${d.type}`);
			expect(types).to.include('local:' + MessageType.UPDATE_FULFILL_HTLC);
			expect(types).to.include('peer:' + MessageType.UPDATE_FAIL_HTLC);
			expect(
				member<(id: string, htlcId: bigint) => boolean>(
					manager,
					'finalFulfilUndelivered'
				)(pair.id, 0n)
			).to.equal(false);
		});

		it("a resolution drops only this node's own resolution of the peer's add: not on a peer removal, not our own add, not the peer's other updates", () => {
			const pair = storePair(6);
			const [a, b] = pair.stores;
			const [alice, bob] = pair.sides;
			const id = Buffer.from(pair.id, 'hex');
			const add = (n: bigint): Buffer =>
				encodeUpdateAddHtlcMessage({
					channelId: id,
					id: n,
					amountMsat: 8_000_000n,
					paymentHash: sha256(WIRE_PREIMAGE),
					cltvExpiry: 1100,
					onionRoutingPacket: Buffer.alloc(1366)
				});
			const stage = (
				from: SqliteStorage,
				to: SqliteStorage,
				type: MessageType,
				wire: Buffer
			): void => {
				from.stageFinalHtlcUpdate(pair.id, 'local', type, wire);
				to.stageFinalHtlcUpdate(pair.id, 'peer', type, wire);
			};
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
			// Commitment rounds both ways until neither side owes one.
			const round = (): void => {
				for (let i = 0; i < 6; i++)
					for (const [from, to, f, t] of [
						[a, b, alice, bob],
						[b, a, bob, alice]
					] as const)
						if (from.loadFinalUpdateStatus(pair.id)!.needsPeerCommitment)
							exchange(from, to, f, t);
			};
			const kinds = (): string[] =>
				a
					.loadFinalUpdateDeliveries(pair.id)
					.map(
						(d) => `${d.direction}:${d.type}:${d.payload.readBigUInt64BE(32)}`
					);
			// a offers 0 and 1, b offers 0 and 1; all locked, nothing delivered.
			stage(a, b, MessageType.UPDATE_ADD_HTLC, add(0n));
			stage(a, b, MessageType.UPDATE_ADD_HTLC, add(1n));
			stage(b, a, MessageType.UPDATE_ADD_HTLC, add(0n));
			stage(b, a, MessageType.UPDATE_ADD_HTLC, add(1n));
			round();
			// b fulfils a's 1: a peer fulfil of id 1 waits for its delivery.
			stage(
				b,
				a,
				MessageType.UPDATE_FULFILL_HTLC,
				encodeUpdateFulfillHtlcMessage({
					channelId: id,
					id: 1n,
					paymentPreimage: WIRE_PREIMAGE
				})
			);
			round();
			round();
			// b fails a's 0: a peer removal of id 0 keeps b's add 0.
			b.stageFinalHtlcUpdate(
				pair.id,
				'local',
				MessageType.UPDATE_FAIL_HTLC,
				encodeUpdateFailHtlcMessage({
					channelId: id,
					id: 0n,
					reason: Buffer.alloc(292, 1)
				})
			);
			a.stageFinalHtlcUpdate(
				pair.id,
				'peer',
				MessageType.UPDATE_FAIL_HTLC,
				encodeUpdateFailHtlcMessage({
					channelId: id,
					id: 0n,
					reason: Buffer.alloc(292, 1)
				})
			);
			expect(kinds(), 'after a peer removal').to.include(
				'peer:' + MessageType.UPDATE_ADD_HTLC + ':0'
			);
			// a fails b's 0: b's add 0 goes; a's own add 0 stays.
			a.stageFinalHtlcUpdate(
				pair.id,
				'local',
				MessageType.UPDATE_FAIL_HTLC,
				encodeUpdateFailHtlcMessage({
					channelId: id,
					id: 0n,
					reason: Buffer.alloc(292, 1)
				})
			);
			const after = kinds();
			expect(after).to.not.include(
				'peer:' + MessageType.UPDATE_ADD_HTLC + ':0'
			);
			expect(after).to.include('local:' + MessageType.UPDATE_ADD_HTLC + ':0');
			// a fails b's 1: b's add 1 goes; b's fulfil of a's 1 stays.
			a.stageFinalHtlcUpdate(
				pair.id,
				'local',
				MessageType.UPDATE_FAIL_HTLC,
				encodeUpdateFailHtlcMessage({
					channelId: id,
					id: 1n,
					reason: Buffer.alloc(292, 1)
				})
			);
			const last = kinds();
			expect(last).to.not.include('peer:' + MessageType.UPDATE_ADD_HTLC + ':1');
			expect(last).to.include('peer:' + MessageType.UPDATE_FULFILL_HTLC + ':1');
		});

		it('generation 6: the owed preimage reaches the plain builder through a branch too', () => {
			const pair = storePair(6);
			plainUpdates(pair.stores, pair.sides, pair.id).add(1100);
			const store = pair.stores[1];
			const parent = Transaction.fromBuffer(
				store.loadFinalResolutionStates(pair.id)!.local.tx
			);
			const branch = finalBranchReaders(store)!.finalChannelFundings(
				pair.id
			)[0];
			const claims = outputClaims.finalChannelOutputClaims(
				{
					root: pair.sides[1].root,
					storage: store
				} as unknown as IFinalOpeningRuntime,
				Buffer.from(pair.id, 'hex'),
				parent,
				destination,
				1,
				undefined,
				undefined,
				(): 'plain' => 'plain',
				{},
				branch,
				(): Buffer => WIRE_PREIMAGE
			);
			expect(
				claims.some((c) =>
					(c.tx?.ins[0].witness ?? []).some((item) =>
						item.equals(WIRE_PREIMAGE)
					)
				)
			).to.equal(true);
		});
	});
});
