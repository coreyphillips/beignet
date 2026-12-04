/**
 * #2187 Step 1 (P0), contract section 14 as amended (v1.1, MUST 3): the
 * outcomes of a final outgoing leg (O6, O7), a held link at the next id
 * (O8), and a forward in over a plain final channel (I1 to I6), in the
 * three-node world of helpers/final-forward-world.ts.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import { ChannelState } from '../../src/lightning/channel/types';
import { PaymentStatus } from '../../src/lightning/node/types';
import {
	commitsOf,
	feeOf,
	finalForwardWorld,
	hop,
	hopsFromWallet,
	hopsToWallet,
	member,
	pay,
	settle,
	type IWorld,
	type Wallet
} from './helpers/final-forward-world';

const TEMPORARY_CHANNEL_FAILURE = 0x1000 | 7;
const INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS = 0x4000 | 15;
const INVALID_ONION_HMAC = 0x8000 | 0x4000 | 5;

const ID_STILL_LINKED =
	'The outgoing HTLC id is still linked; nothing was offered';
const NEVER_OFFERED = 'the outgoing HTLC was never offered';
const INCOMING_LEFT = 'the incoming HTLC has left its final channel';

type Links = Map<string, { inChannelId: Buffer; inHtlcId: bigint }>;
const linksOf = (w: IWorld): Links =>
	(w.B as unknown as { forwardedHtlcs: Links }).forwardedHtlcs;

/** A pays a wallet through B over its final channel, for an invoice it holds. */
async function holdTo(
	w: IWorld,
	wallet: Wallet = 'C',
	amountMsat = 100_000n
): Promise<Buffer> {
	const inv = w.nodes[wallet].createInvoice({
		amountMsat,
		description: 'p0',
		hold: true
	});
	pay(
		w.A,
		hopsToWallet(w, wallet, amountMsat),
		inv.paymentHash,
		inv.paymentSecret
	);
	await settle();
	return inv.paymentHash;
}

/** A wallet pays A through B, in over its final channel and out over A-B, for an invoice A holds. */
async function holdFrom(
	w: IWorld,
	wallet: Wallet = 'C',
	amountMsat = 100_000n
): Promise<Buffer> {
	const inv = w.A.createInvoice({ amountMsat, description: 'p0', hold: true });
	pay(
		w.nodes[wallet],
		hopsFromWallet(w, wallet, amountMsat),
		inv.paymentHash,
		inv.paymentSecret
	);
	await settle();
	return inv.paymentHash;
}

const status = (
	w: IWorld,
	n: 'A' | 'C' | 'D',
	hash: Buffer
): string | undefined => w.nodes[n].getPayment(hash)?.status;

describe('#2187 P0 final forwards, part 2: outcomes out, a held id, and forwards in', function () {
	this.timeout(150_000);
	let w: IWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("O6. a fail back from C: A fails with C's code, read as C's, at once; a malformed fail from C is originated by B", async () => {
		w = await finalForwardWorld({ tag: 'ff2-o6' });
		// A hash C does not know: C fails it as unknown.
		const unknown = crypto.randomBytes(32);
		pay(w.A, hopsToWallet(w, 'C', 100_000n), unknown, crypto.randomBytes(32));
		await settle();
		const record = w.A.getPayment(unknown)!;
		expect(record.status).to.equal(PaymentStatus.FAILED);
		expect(record.failureCode).to.equal(INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS);
		expect(record.failureSourceIndex).to.equal(1);
		expect(w.logs.map((l) => l.action)).to.not.include('forward_fail_deferred');
		expect(w.F.log).to.deep.equal(['B add F id=5', 'C fail F id=5']);
		expect(w.links()).to.deep.equal([]);
		// A corrupted onion: C fails it malformed, and B originates the failure.
		w.F.corrupt.B = true;
		const inv = w.C.createInvoice({ amountMsat: 70_000n, description: 'o6' });
		pay(w.A, hopsToWallet(w, 'C', 70_000n), inv.paymentHash, inv.paymentSecret);
		await settle();
		const malformed = w.A.getPayment(inv.paymentHash)!;
		expect(malformed.status).to.equal(PaymentStatus.FAILED);
		expect(malformed.failureCode).to.equal(INVALID_ONION_HMAC);
		expect(malformed.failureSourceIndex).to.equal(0);
		expect(w.links()).to.deep.equal([]);
	});

	it("O7. two forwards in flight on F take ids 5 and 6, and each settles its own inbound (P2's overwrite gone)", async () => {
		w = await finalForwardWorld({ tag: 'ff2-o7' });
		const first = await holdTo(w, 'C', 100_000n);
		const second = await holdTo(w, 'C', 120_000n);
		expect(w.links().sort()).to.deep.equal([
			'F:offered-5 <- AB:0',
			'F:offered-6 <- AB:1'
		]);
		expect(w.storedLinks().sort()).to.deep.equal([
			'F:offered-5 <- AB:0',
			'F:offered-6 <- AB:1'
		]);
		expect(w.C.settleHeldHtlc(second)).to.equal(true);
		await settle();
		expect(status(w, 'A', second)).to.equal(PaymentStatus.COMPLETED);
		expect(status(w, 'A', first)).to.equal(PaymentStatus.PENDING);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(w.C.settleHeldHtlc(first)).to.equal(true);
		await settle();
		expect(status(w, 'A', first)).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
		expect(w.B.listForwards()).to.have.length(2);
	});

	it("O8 (MUST 3). with a link held at F's next id, a forward and B's own send over F are refused and link nothing; a refused delete keeps the id held until the block pass drops it", async () => {
		w = await finalForwardWorld({ tag: 'ff2-o8' });
		const refused: string[] = [];
		w.B.on('htlc:forward-refused', (r: { reason: string }) =>
			refused.push(r.reason)
		);
		// A link left at F's next id (5), naming nothing offered.
		linksOf(w).set(w.F.id.toString('hex') + ':offered-5', {
			inChannelId: w.ab,
			inHtlcId: 99n
		});
		const blocked = await holdTo(w);
		expect(status(w, 'A', blocked)).to.equal(PaymentStatus.FAILED);
		expect(w.A.getPayment(blocked)?.failureCode).to.equal(
			TEMPORARY_CHANNEL_FAILURE
		);
		expect(w.F.adds).to.deep.equal([]);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:99']);
		expect(refused).to.deep.equal([ID_STILL_LINKED]);
		// B's own payment over F at that id.
		const inv = w.C.createInvoice({ amountMsat: 40_000n, description: 'o8' });
		expect(() =>
			pay(
				w!.B,
				[hop(w!.C, w!.F.alias.B, 40_000n, 40)],
				inv.paymentHash,
				inv.paymentSecret
			)
		).to.throw(ID_STILL_LINKED);
		expect(w.F.adds).to.deep.equal([]);
		// The block pass drops it, logged, and the next forward goes out.
		w.B.handleNewBlock(201);
		await settle();
		expect(w.links()).to.deep.equal([]);
		expect(
			w.logs
				.filter((l) => l.action === 'forward_link_dropped')
				.map((l) => l.data.reason)
		).to.deep.equal([NEVER_OFFERED]);
		// A refused add whose link delete is refused keeps the id held.
		commitsOf(w.B, (types) =>
			types.length === 1 && types[0] === 'delete_forwarded_htlc'
				? new Error('world: refused')
				: undefined
		);
		w.F.addMode.B = { kind: 'refuse', error: 'world: away' };
		const refusedAdd = await holdTo(w, 'C', 60_000n);
		expect(status(w, 'A', refusedAdd)).to.equal(PaymentStatus.FAILED);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:1']);
		w.F.addMode.B = { kind: 'deliver' };
		const held = await holdTo(w, 'C', 70_000n);
		expect(status(w, 'A', held)).to.equal(PaymentStatus.FAILED);
		expect(refused.at(-1)).to.equal(ID_STILL_LINKED);
		expect(w.F.adds).to.have.length(1);
	});

	it('I1. three nodes, C to A in over F: B fulfils F id 9 once A settles, the link goes, one history row, C completes', async () => {
		w = await finalForwardWorld({ tag: 'ff2-i1', bOpens: true });
		const amount = 100_000n;
		const hash = await holdFrom(w, 'C', amount);
		expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
		expect(w.storedLinks()).to.deep.equal(['AB:offered-0 <- F:9']);
		expect(w.A.settleHeldHtlc(hash)).to.equal(true);
		await settle();
		expect(w.F.log).to.include('B fulfil F id=9');
		expect(status(w, 'C', hash)).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
		expect(w.storedLinks()).to.deep.equal([]);
		const rows = w.B.listForwards();
		expect(rows).to.have.length(1);
		expect(rows[0]).to.include({
			inChannelId: w.F.id.toString('hex'),
			outChannelId: w.ab.toString('hex'),
			amountInMsat: amount + feeOf(amount),
			amountOutMsat: amount,
			feeMsat: feeOf(amount)
		});
		expect(rows[0].inScid).to.equal(undefined);
	});

	it("I2. a fail back in: A fails, B fails F with A's reason wrapped, C fails with A's code", async () => {
		w = await finalForwardWorld({ tag: 'ff2-i2', bOpens: true });
		const unknown = crypto.randomBytes(32);
		pay(w.C, hopsFromWallet(w, 'C', 100_000n), unknown, crypto.randomBytes(32));
		await settle();
		expect(w.F.log).to.include('B fail F id=9');
		const record = w.C.getPayment(unknown)!;
		expect(record.status).to.equal(PaymentStatus.FAILED);
		expect(record.failureCode).to.equal(INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS);
		expect(record.failureSourceIndex).to.equal(1);
		expect(w.links()).to.deep.equal([]);
		expect(w.storedLinks()).to.deep.equal([]);
	});

	it("I3. F refuses the upstream fulfil: the preimage is on disk before the fulfil is asked, the link stays; the next block settles it, and so does 'channel:final-usable'", async () => {
		w = await finalForwardWorld({ tag: 'ff2-i3', bOpens: true });
		for (const drive of ['block', 'usable'] as const) {
			const hash = await holdFrom(
				w,
				'C',
				drive === 'block' ? 100_000n : 90_000n
			);
			const onDisk: boolean[] = [];
			const cm = w.B.getChannelManager() as unknown as Record<string, Function>;
			const fulfil = cm.fulfillHtlc;
			cm.fulfillHtlc = (id: Buffer, ...rest: unknown[]): unknown => {
				if (id.equals(w!.F.id))
					onDisk.push(
						w!
							.storage()
							.loadAllPreimages()
							.some((p) => p.paymentHash === hash.toString('hex'))
					);
				return fulfil(id, ...rest);
			};
			w.F.removalMode.B = { kind: 'refuse', error: 'world: away' };
			expect(w.A.settleHeldHtlc(hash)).to.equal(true);
			await settle();
			expect(onDisk.length, 'a fulfil of F was asked').to.be.greaterThan(0);
			expect(onDisk.every((d) => d)).to.equal(true);
			expect(status(w, 'C', hash)).to.equal(PaymentStatus.PENDING);
			expect(w.links().length).to.equal(1);
			w.F.removalMode.B = { kind: 'deliver' };
			if (drive === 'block') w.B.handleNewBlock(201);
			else w.usable('F', 'B');
			await settle();
			expect(status(w, 'C', hash), drive).to.equal(PaymentStatus.COMPLETED);
			expect(w.links()).to.deep.equal([]);
			cm.fulfillHtlc = fulfil;
		}
	});

	it('I3b (NIT 5). an owed settle toward an away final peer writes nothing', async () => {
		w = await finalForwardWorld({ tag: 'ff2-i3b', bOpens: true });
		const hash = await holdFrom(w);
		const commits = commitsOf(w.B);
		w.F.state.B = ChannelState.AWAITING_REESTABLISH;
		expect(w.A.settleHeldHtlc(hash)).to.equal(true);
		await settle();
		const before = commits.filter(
			(c) => c.join() === 'payment_preimage'
		).length;
		w.B.handleNewBlock(201);
		w.B.handleNewBlock(202);
		await settle();
		expect(
			commits.filter((c) => c.join() === 'payment_preimage').length
		).to.equal(before);
		expect(w.F.log).to.not.include('B fulfil F id=9');
		w.F.state.B = ChannelState.NORMAL;
		w.B.handleNewBlock(203);
		await settle();
		expect(status(w, 'C', hash)).to.equal(PaymentStatus.COMPLETED);
	});

	it('I4. a final add delivered again while its forward is linked is not forwarded again', async () => {
		w = await finalForwardWorld({ tag: 'ff2-i4', bOpens: true });
		const hash = await holdFrom(w);
		expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
		w.redeliver('F', 'C', 9n);
		await settle();
		expect(
			w.B.getChannelManager().getChannel(w.ab)!.getFullState().localHtlcCounter
		).to.equal(1n);
		expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
		expect(w.A.settleHeldHtlc(hash)).to.equal(true);
		await settle();
		expect(status(w, 'C', hash)).to.equal(PaymentStatus.COMPLETED);
	});

	it('I5. wallet to wallet, D to C in over G and out over F: settle and fail', async () => {
		w = await finalForwardWorld({ tag: 'ff2-i5', secondWallet: true });
		const amount = 100_000n;
		const inv = w.C.createInvoice({ amountMsat: amount, description: 'i5' });
		const hops = [
			hop(w.B, w.G.alias.D, amount + feeOf(amount), 90),
			hop(w.C, w.F.alias.B, amount, 40)
		];
		pay(w.D, hops, inv.paymentHash, inv.paymentSecret);
		await settle();
		expect(status(w, 'D', inv.paymentHash)).to.equal(PaymentStatus.COMPLETED);
		expect(status(w, 'C', inv.paymentHash)).to.equal(PaymentStatus.COMPLETED);
		expect(w.G.log).to.include('B fulfil G id=7');
		expect(w.links()).to.deep.equal([]);
		const rows = w.B.listForwards();
		expect(rows).to.have.length(1);
		expect(rows[0]).to.include({
			inChannelId: w.G.id.toString('hex'),
			outChannelId: w.F.id.toString('hex'),
			amountInMsat: amount + feeOf(amount),
			amountOutMsat: amount
		});
		const unknown = crypto.randomBytes(32);
		pay(w.D, hops, unknown, crypto.randomBytes(32));
		await settle();
		expect(w.D.getPayment(unknown)?.failureCode).to.equal(
			INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS
		);
		expect(w.D.getPayment(unknown)?.failureSourceIndex).to.equal(1);
		expect(w.links()).to.deep.equal([]);
	});

	it('I6. a link whose incoming HTLC left its final channel is dropped by the owed pass, logged, with no history row', async () => {
		w = await finalForwardWorld({ tag: 'ff2-i6', bOpens: true });
		await holdFrom(w);
		expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
		// Our own removal of F id 9 finalized before the link delete reached disk.
		w.F.htlcs.delete('C:9');
		member<(id: Buffer) => void>(w.B, 'settleForwardsOwedUpstream')(w.F.id);
		await settle();
		expect(w.links()).to.deep.equal([]);
		expect(w.storedLinks()).to.deep.equal([]);
		const dropped = w.logs.filter((l) => l.action === 'forward_link_dropped');
		expect(dropped.map((l) => l.data)).to.deep.equal([
			{
				outKey: w.ab.toString('hex') + ':offered-0',
				inChannelId: w.F.id.toString('hex'),
				inHtlcId: 9,
				reason: INCOMING_LEFT
			}
		]);
		expect(w.B.listForwards()).to.deep.equal([]);
	});
});
