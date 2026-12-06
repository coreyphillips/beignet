/**
 * #2187 Before Step 6, the ends PR, contract sections 1 and 7 with v1.1:
 * Step 1's plain final arm reads the fulfil its ledger kept, in the world
 * of helpers/final-forward-world.ts (each lane's `ledger`, the preimages of
 * the fulfils that locked on it) and on real plain final ledgers.
 *
 * - G1 (guard, green at the base; E1 is its control): C fails its hold
 *   while A-B is cut, the link kept; after a restart A fails 4103 (the held
 *   reason died with the process) and the link goes.
 * - E1: C fulfils while A-B is cut and B's savePreimage is refused once:
 *   after a restart A completes and never fails, the preimage is committed
 *   before the settle, and one history row is written.
 * - E2: the same wallet to wallet (D to C, in over G, out over F) with G
 *   away: after a restart G is fulfilled once and D completes.
 * - E3: E1 with the restarted B's commit refused once too: the arm reads
 *   the fulfil, so nothing fails; the next block settles A.
 * - E4: E1 with F's history read throwing from the restart: A pending, a
 *   block runs whole; lifted, the next block settles A.
 * - N1 (pin, green at the base): no history read while an offer stands or
 *   a fulfil is undelivered (Step 1's R4).
 * - N2 (pin, the diff review's NOTE-2): with the switch off, a settled
 *   forward logs no asset_forward_row_failed (the settle's end returns
 *   before any read).
 * - M1 (2, 6): ChannelManager.finalLedgerPreimage on real plain final
 *   ledgers, after the acks and four later settled adds.
 *
 * Code the step adds is reached through `member`, which fails with "not
 * implemented: <name>". Texts are literals. Mutants are listed in the
 * worker's mutants log (the worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../src/lightning/channel/types';
import { sha256 } from '../../src/lightning/crypto/provider';
import {
	encodeUpdateAddHtlcMessage,
	encodeUpdateFailHtlcMessage,
	encodeUpdateFulfillHtlcMessage
} from '../../src/lightning/message/channel-update';
import { MessageType } from '../../src/lightning/message/types';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import { PaymentStatus } from '../../src/lightning/node/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	fundReadyPair,
	generateSide,
	type Side
} from './helpers/final-update-pair';
import {
	commitsOf,
	feeOf,
	finalForwardWorld,
	hop,
	hopsToWallet,
	member,
	pay,
	settle,
	type IWorld
} from './helpers/final-forward-world';

const TEMPORARY_CHANNEL_FAILURE = 0x1000 | 7;

/** The first commit whose mutations are exactly `[payment_preimage]` is refused. */
function refuseOnce(): (types: string[]) => Error | undefined {
	let refused = 0;
	return (types): Error | undefined =>
		types.length === 1 && types[0] === 'payment_preimage' && refused++ === 0
			? new Error('test: savePreimage refused')
			: undefined;
}

/** A node's payment:sent and payment:failed events for `hash`. */
function eventsOf(
	node: LightningNode,
	hash: Buffer
): { sent: number; failed: number } {
	const seen = { sent: 0, failed: 0 };
	const mine = (p: { paymentHash?: Buffer } | undefined): boolean =>
		!!p?.paymentHash && Buffer.from(p.paymentHash).equals(hash);
	node.on('payment:sent', (p: { paymentHash?: Buffer }) => {
		if (mine(p)) seen.sent++;
	});
	node.on('payment:failed', (p: { paymentHash?: Buffer }) => {
		if (mine(p)) seen.failed++;
	});
	return seen;
}

/** Whether B's file holds the hash's preimage (read on its own handle). */
function stored(w: IWorld, hash: Buffer): boolean {
	const s = new SqliteStorage(w.file);
	s.open();
	try {
		return !!s.loadPreimage(hash.toString('hex'));
	} finally {
		s.close();
	}
}

/** A pays C through B over F, for an invoice C holds. */
async function holdToC(w: IWorld, amountMsat = 100_000n): Promise<Buffer> {
	const inv = w.C.createInvoice({
		amountMsat,
		description: 'ends',
		hold: true
	});
	pay(
		w.A,
		hopsToWallet(w, 'C', amountMsat),
		inv.paymentHash,
		inv.paymentSecret
	);
	await settle();
	return inv.paymentHash;
}

/** A-B cannot carry the settle: both sides see the other go. */
function cutAB(w: IWorld): void {
	w.B.getChannelManager().handlePeerDisconnected(w.A.getNodeId());
	w.A.getChannelManager().handlePeerDisconnected(w.B.getNodeId());
}

/**
 * Probe ends-1's recipe: C holds, A-B is cut, B's savePreimage is refused
 * once, then C settles. F's offer has left the ledger, its fulfil is
 * delivered, the link stays and the preimage is in memory only.
 */
async function fulfilledUnsaved(
	w: IWorld
): Promise<{ hash: Buffer; a: { sent: number; failed: number } }> {
	const hash = await holdToC(w);
	const a = eventsOf(w.A, hash);
	cutAB(w);
	commitsOf(w.B, refuseOnce());
	expect(w.C.settleHeldHtlc(hash)).to.equal(true);
	await settle();
	expect(w.F.htlcs.has('B:5')).to.equal(false);
	expect(w.F.undeliveredFulfils.size).to.equal(0);
	expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
	expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.PENDING);
	expect(w.C.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
	expect(stored(w, hash)).to.equal(false);
	return { hash, a };
}

/** Count B's manager's history reads (the world's stub, or the build's own). */
function ledgerReads(node: LightningNode): { n: number } {
	const count = { n: 0 };
	const cm = node.getChannelManager() as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const read = member<(...a: unknown[]) => unknown>(cm, 'finalLedgerPreimage');
	cm.finalLedgerPreimage = (...a: unknown[]): unknown => {
		count.n++;
		return read(...a);
	};
	return count;
}

const P = Buffer.alloc(32, 234);
const Q = Buffer.alloc(32, 77);

describe("#2187 Before Step 6, the ends PR: Step 1's plain final arm reads the fulfil its ledger kept (sections 1 and 7 with v1.1, G1, E1 to E4, N1, N2, M1)", function () {
	this.timeout(150_000);
	let w: IWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it('G1 (guard; E1 its control). C fails its hold while A-B is cut: the link kept; after a restart A fails 4103 (the held reason died with the process) and the link goes', async () => {
		w = await finalForwardWorld({ tag: 'ffe-g1' });
		const hash = await holdToC(w);
		cutAB(w);
		expect(w.C.cancelHeldHtlc(hash)).to.equal(true);
		await settle();
		expect(w.F.htlcs.has('B:5')).to.equal(false);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.PENDING);
		await w.restartB();
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.FAILED);
		expect(w.A.getPayment(hash)?.failureCode).to.equal(
			TEMPORARY_CHANNEL_FAILURE
		);
		expect(w.links()).to.deep.equal([]);
		expect(w.storedLinks()).to.deep.equal([]);
	});

	it("E1. C's fulfil delivered while A-B is cut and B's savePreimage refused once: after a restart A completes and never fails; the preimage is committed alone before the settle's commit; the link gone on disk; one history row with the re-peeled amount", async () => {
		w = await finalForwardWorld({ tag: 'ffe-e1' });
		const amount = 100_000n;
		const { hash, a } = await fulfilledUnsaved(w);
		let commits: string[][] = [];
		await w.restartB((node) => {
			commits = commitsOf(node);
		});
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(a).to.deep.equal({ sent: 1, failed: 0 });
		expect(w.C.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(stored(w, hash)).to.equal(true);
		const alone = commits.findIndex(
			(c) => c.length === 1 && c[0] === 'payment_preimage'
		);
		const settled = commits.findIndex((c) =>
			c.includes('delete_forwarded_htlc')
		);
		expect(alone, JSON.stringify(commits)).to.be.at.least(0);
		expect(settled, JSON.stringify(commits)).to.be.greaterThan(alone);
		expect(w.links()).to.deep.equal([]);
		expect(w.storedLinks()).to.deep.equal([]);
		const rows = w.B.listForwards();
		expect(rows).to.have.length(1);
		expect(rows[0]).to.include({
			inChannelId: w.ab.toString('hex'),
			outChannelId: w.F.id.toString('hex'),
			amountInMsat: amount + feeOf(amount),
			amountOutMsat: amount
		});
	});

	it("E2. wallet to wallet, D to C in over G and out over F: G away when C fulfils and B's savePreimage refused once; after a restart, G NORMAL and usable: B fulfils G once and D completes, never failed", async () => {
		w = await finalForwardWorld({ tag: 'ffe-e2', secondWallet: true });
		const amount = 100_000n;
		const inv = w.C.createInvoice({
			amountMsat: amount,
			description: 'ends',
			hold: true
		});
		const hash = inv.paymentHash;
		pay(
			w.D,
			[
				hop(w.B, w.G.alias.D, amount + feeOf(amount), 90),
				hop(w.C, w.F.alias.B, amount, 40)
			],
			hash,
			inv.paymentSecret
		);
		await settle();
		expect(w.links()).to.deep.equal(['F:offered-5 <- G:7']);
		const d = eventsOf(w.D, hash);
		w.G.state.B = ChannelState.AWAITING_REESTABLISH;
		commitsOf(w.B, refuseOnce());
		expect(w.C.settleHeldHtlc(hash)).to.equal(true);
		await settle();
		expect(w.F.htlcs.has('B:5')).to.equal(false);
		expect(w.links()).to.deep.equal(['F:offered-5 <- G:7']);
		expect(stored(w, hash)).to.equal(false);
		expect(w.G.log).to.not.include('B fulfil G id=7');
		await w.restartB();
		w.G.state.B = ChannelState.NORMAL;
		w.usable('G', 'B');
		await settle();
		expect(w.G.log.filter((l) => l === 'B fulfil G id=7')).to.have.length(1);
		expect(w.G.log.filter((l) => l.startsWith('B fail G'))).to.deep.equal([]);
		expect(w.D.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(d.failed).to.equal(0);
		expect(w.links()).to.deep.equal([]);
	});

	it("E3. E1 with the restarted B's commit refused once too: after the reconnect A is neither failed nor completed and the link kept (the arm reads the fulfil); the next block settles A once", async () => {
		w = await finalForwardWorld({ tag: 'ffe-e3' });
		const { hash, a } = await fulfilledUnsaved(w);
		let commits: string[][] = [];
		await w.restartB((node) => {
			commits = commitsOf(node, refuseOnce());
		});
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.PENDING);
		expect(a).to.deep.equal({ sent: 0, failed: 0 });
		expect(
			commits.filter((c) => c.length === 1 && c[0] === 'payment_preimage')
		).to.have.length(1);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(w.storedLinks()).to.deep.equal(['F:offered-5 <- AB:0']);
		w.B.handleNewBlock(201);
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(a).to.deep.equal({ sent: 1, failed: 0 });
		expect(w.links()).to.deep.equal([]);
		expect(stored(w, hash)).to.equal(true);
	});

	it("E4. E1 with F's history read throwing from the restart: A pending and the link kept; a block runs whole (handleNewBlock does not throw, scanForwardTimeouts runs); lifted, the next block settles A once", async () => {
		w = await finalForwardWorld({ tag: 'ffe-e4' });
		const { hash, a } = await fulfilledUnsaved(w);
		w.F.ledgerThrows = true;
		await w.restartB();
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.PENDING);
		expect(a).to.deep.equal({ sent: 0, failed: 0 });
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		const node = w.B as unknown as Record<string, (...x: unknown[]) => unknown>;
		const scan = node.scanForwardTimeouts.bind(w.B);
		let scans = 0;
		node.scanForwardTimeouts = (...x: unknown[]): unknown => {
			scans++;
			return scan(...x);
		};
		expect(() => w!.B.handleNewBlock(201)).to.not.throw();
		await settle();
		expect(scans).to.equal(1);
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.PENDING);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		w.F.ledgerThrows = false;
		w.B.handleNewBlock(202);
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(a).to.deep.equal({ sent: 1, failed: 0 });
		expect(w.links()).to.deep.equal([]);
	});

	it("N1 (pin). no history read while F's offer stands (two blocks and the owed pass), nor in R4's state (C's fulfil locked, its delivery held) across a block and the owed pass with A pending; released, A completes", async () => {
		w = await finalForwardWorld({ tag: 'ffe-n1' });
		const reads = ledgerReads(w.B);
		const hash = await holdToC(w);
		const owed = member<(id: Buffer) => void>(
			w.B,
			'settleForwardsOwedUpstream'
		);
		w.B.handleNewBlock(201);
		w.B.handleNewBlock(202);
		owed(w.ab);
		await settle();
		expect(reads.n).to.equal(0);
		w.F.removalMode.C = { kind: 'hold-delivery' };
		expect(w.C.settleHeldHtlc(hash)).to.equal(true);
		await settle();
		expect(w.F.htlcs.has('B:5')).to.equal(false);
		expect(w.F.undeliveredFulfils.has('B:5')).to.equal(true);
		w.B.handleNewBlock(203);
		owed(w.ab);
		await settle();
		expect(reads.n).to.equal(0);
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.PENDING);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		w.release('F');
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
	});

	it('N2 (pin). with the switch off, A pays C over F and C settles: A completes and B logs no asset_forward_row_failed', async () => {
		w = await finalForwardWorld({ tag: 'ffe-n2' });
		const p9: unknown[] = [];
		w.B.on('log', (l: { action?: string }): void => {
			if (l.action === 'asset_forward_row_failed') p9.push(l);
		});
		const hash = await holdToC(w);
		expect(w.C.settleHeldHtlc(hash)).to.equal(true);
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(p9).to.deep.equal([]);
	});

	describe('M1: the manager reads a peer fulfil of our add from the ledger history', () => {
		let dir: string;
		const stores: SqliteStorage[] = [];
		beforeEach(() => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-forward-ends-'));
		});
		afterEach(() => {
			for (const s of stores.splice(0)) s.close();
			fs.rmSync(dir, { recursive: true, force: true });
		});

		for (const generation of [2, 6] as const)
			it(`M1 (${generation}). a offers 0 (P) and 1 (Q), b fulfils 0 and fails 1, every delivery acked and four later adds settled: finalLedgerPreimage answers P for sha256(P), and undefined for sha256(Q), an unknown hash and an unknown channel`, () => {
				const sides = [generateSide(generation), generateSide(generation)];
				const [a, b] = sides.map((s, i) =>
					SqliteStorage.createFinalWallet(path.join(dir, 'w' + i), s.binding)
				);
				stores.push(a, b);
				const [alice, bob] = sides as Side[];
				const id = fundReadyPair(a, b, alice, bob);
				const cid = Buffer.from(id, 'hex');
				const add = (n: bigint, preimage: Buffer): Buffer =>
					encodeUpdateAddHtlcMessage({
						channelId: cid,
						id: n,
						amountMsat: 8_000_000n,
						paymentHash: sha256(preimage),
						cltvExpiry: 1100,
						onionRoutingPacket: Buffer.alloc(1366)
					});
				const stage = (
					from: SqliteStorage,
					to: SqliteStorage,
					type: MessageType,
					wire: Buffer
				): void => {
					from.stageFinalHtlcUpdate(id, 'local', type, wire);
					to.stageFinalHtlcUpdate(id, 'peer', type, wire);
				};
				const exchange = (
					from: SqliteStorage,
					to: SqliteStorage,
					f: Side,
					t: Side
				): void => {
					const sig = from.signFinalUpdateCommitment(id, f.root);
					from.acceptFinalUpdateRevocation(
						id,
						to.acceptFinalUpdateCommitment(id, t.root, sig)
					);
				};
				// Commitment rounds both ways until neither side owes one.
				const round = (): void => {
					for (let i = 0; i < 6; i++)
						for (const [from, to, f, t] of [
							[a, b, alice, bob],
							[b, a, bob, alice]
						] as const)
							if (from.loadFinalUpdateStatus(id)!.needsPeerCommitment)
								exchange(from, to, f, t);
				};
				const ackAll = (): void => {
					for (const d of a.loadFinalUpdateDeliveries(id))
						a.ackFinalUpdateDelivery(id, d.id);
				};
				stage(a, b, MessageType.UPDATE_ADD_HTLC, add(0n, P));
				stage(a, b, MessageType.UPDATE_ADD_HTLC, add(1n, Q));
				round();
				ackAll();
				stage(
					b,
					a,
					MessageType.UPDATE_FULFILL_HTLC,
					encodeUpdateFulfillHtlcMessage({
						channelId: cid,
						id: 0n,
						paymentPreimage: P
					})
				);
				stage(
					b,
					a,
					MessageType.UPDATE_FAIL_HTLC,
					encodeUpdateFailHtlcMessage({
						channelId: cid,
						id: 1n,
						reason: Buffer.alloc(292, 1)
					})
				);
				round();
				round();
				ackAll();
				// Later traffic: the removals are not the newest states.
				for (let n = 2n; n < 6n; n++) {
					const pre = Buffer.alloc(32, Number(n));
					stage(a, b, MessageType.UPDATE_ADD_HTLC, add(n, pre));
					round();
					stage(
						b,
						a,
						MessageType.UPDATE_FULFILL_HTLC,
						encodeUpdateFulfillHtlcMessage({
							channelId: cid,
							id: n,
							paymentPreimage: pre
						})
					);
					round();
					round();
					ackAll();
				}
				expect(a.loadFinalOfferedHtlc(id, 0n)).to.equal(null);
				expect(a.loadFinalOfferedHtlc(id, 1n)).to.equal(null);
				expect(a.loadFinalUpdateDeliveries(id)).to.deep.equal([]);
				// The reader needs only the storage.
				const manager = Object.assign(Object.create(ChannelManager.prototype), {
					config: { finalOpening: { storage: a, root: alice.root } }
				}) as ChannelManager;
				const read = member<(id: string, hash: Buffer) => Buffer | undefined>(
					manager,
					'finalLedgerPreimage'
				);
				expect(read(id, sha256(P))).to.deep.equal(P);
				expect(read(id, sha256(Q))).to.equal(undefined);
				expect(read(id, sha256(Buffer.alloc(32, 99)))).to.equal(undefined);
				expect(read('ab'.repeat(32), sha256(P))).to.equal(undefined);
			});
	});
});
