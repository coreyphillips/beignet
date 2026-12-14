/**
 * #2187 Step 1 (P0), contract section 14 as amended (v1.1, MUST 1 and
 * MUST 3): restarts with a forward over a plain final channel in flight
 * (R1 to R4) and the chain's answers for either leg (C1, C2), in the
 * three-node world of helpers/final-forward-world.ts, with B over a
 * SqliteStorage file.
 */
import { expect } from 'chai';
import { OutputType } from '../../src/lightning/chain/types';
import { PaymentStatus } from '../../src/lightning/node/types';
import {
	commitsOf,
	feeOf,
	finalForwardWorld,
	hopsFromWallet,
	hopsToWallet,
	member,
	pay,
	settle,
	type IWorld
} from './helpers/final-forward-world';

const PERMANENT_CHANNEL_FAILURE = 0x4000 | 8;
const NEVER_OFFERED = 'the outgoing HTLC was never offered';

async function holdToC(w: IWorld, amountMsat = 100_000n): Promise<Buffer> {
	const inv = w.C.createInvoice({ amountMsat, description: 'p0', hold: true });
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
	const inv = w.A.createInvoice({ amountMsat, description: 'p0', hold: true });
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

describe('#2187 P0 final forwards, part 3: restarts and the chain', function () {
	this.timeout(150_000);
	let w: IWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("R1. a restart with a forward out over F in flight: C's later fulfil settles A, and the history row's out amount is the re-peeled onion's", async () => {
		w = await finalForwardWorld({ tag: 'ff3-r1' });
		const amount = 100_000n;
		const hash = await holdToC(w, amount);
		expect(w.storedLinks()).to.deep.equal(['F:offered-5 <- AB:0']);
		await w.restartB();
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(w.C.settleHeldHtlc(hash)).to.equal(true);
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
		const rows = w.B.listForwards();
		expect(rows).to.have.length(1);
		expect(rows[0]).to.include({
			inChannelId: w.ab.toString('hex'),
			outChannelId: w.F.id.toString('hex'),
			amountInMsat: amount + feeOf(amount),
			amountOutMsat: amount
		});
	});

	it('R2. a restart with a forward in over F in flight: A settles after the restart, and F is fulfilled', async () => {
		w = await finalForwardWorld({ tag: 'ff3-r2', bOpens: true });
		const hash = await holdFromC(w);
		expect(w.storedLinks()).to.deep.equal(['AB:offered-0 <- F:9']);
		await w.restartB();
		expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
		expect(w.A.settleHeldHtlc(hash)).to.equal(true);
		await settle();
		expect(w.F.log).to.include('B fulfil F id=9');
		expect(w.C.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
		expect(w.storedLinks()).to.deep.equal([]);
	});

	it('R3 (MUST 3). a stop after the link commit and before the add: the restart drops the link before F resumes, the inbound is forwarded again, and C is paid once', async () => {
		w = await finalForwardWorld({ tag: 'ff3-r3' });
		const first = w.B;
		// Once stopped, the old process writes nothing more.
		commitsOf(first, () =>
			w!.dead.val || w!.B !== first ? new Error('world: stopped') : undefined
		);
		w.F.addMode.B = { kind: 'stop' };
		const inv = w.C.createInvoice({ amountMsat: 100_000n, description: 'r3' });
		pay(
			w.A,
			hopsToWallet(w, 'C', 100_000n),
			inv.paymentHash,
			inv.paymentSecret
		);
		await settle();
		expect(w.storedLinks()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(w.F.next.B).to.equal(5n);
		w.F.addMode.B = { kind: 'deliver' };
		let atRestore: string[] = [];
		await w.restartB(() => {
			atRestore = w!.links();
		});
		expect(atRestore, 'gone before any final channel resumes').to.deep.equal(
			[]
		);
		expect(
			w.logs
				.filter((l) => l.action === 'forward_link_dropped')
				.map((l) => l.data.reason)
		).to.deep.equal([NEVER_OFFERED]);
		await settle();
		expect(w.A.getPayment(inv.paymentHash)?.status).to.equal(
			PaymentStatus.COMPLETED
		);
		expect(w.C.getPayment(inv.paymentHash)?.status).to.equal(
			PaymentStatus.COMPLETED
		);
		expect(w.F.log.filter((l) => l.startsWith('B add F'))).to.deep.equal([
			'B add F id=5'
		]);
		expect(w.links()).to.deep.equal([]);
	});

	it("R4 (MUST 1). C's fulfil locked and undelivered: the inbound's owed pass runs first and fails nothing; the delivery then settles A", async () => {
		w = await finalForwardWorld({ tag: 'ff3-r4' });
		const hash = await holdToC(w);
		w.F.removalMode.C = { kind: 'hold-delivery' };
		expect(w.C.settleHeldHtlc(hash)).to.equal(true);
		await settle();
		// The offer left B's ledger; its fulfil is not delivered yet.
		expect(w.F.htlcs.has('B:5')).to.equal(false);
		w.B.handleNewBlock(201);
		member<(id: Buffer) => void>(w.B, 'settleForwardsOwedUpstream')(w.ab);
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.PENDING);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		w.release('F');
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
	});

	it('C1. on the chain, F out: a preimage C revealed settles A-B; a timeout on F fails A-B back', async () => {
		w = await finalForwardWorld({ tag: 'ff3-c1' });
		const hash = await holdToC(w);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		member<(hash: Buffer, preimage: Buffer) => void>(
			w.B,
			'handleOnChainPreimageLearned'
		)(hash, preimageOf(w.C, hash));
		await settle();
		expect(w.A.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
		const timedOut = await holdToC(w, 80_000n);
		expect(w.links()).to.deep.equal(['F:offered-6 <- AB:1']);
		member<(...args: unknown[]) => void>(w.B, 'handleOnChainOutputResolved')(
			w.F.id,
			OutputType.OFFERED_HTLC,
			timedOut,
			6n
		);
		await settle();
		expect(w.A.getPayment(timedOut)?.status).to.equal(PaymentStatus.FAILED);
		expect(w.A.getPayment(timedOut)?.failureCode).to.equal(
			PERMANENT_CHANNEL_FAILURE
		);
		expect(w.links()).to.deep.equal([]);
	});

	it('C2. on the chain, F in: a preimage learned on the chain settles F; a downstream timeout fails F back', async () => {
		w = await finalForwardWorld({ tag: 'ff3-c2', bOpens: true });
		const hash = await holdFromC(w);
		expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
		member<(hash: Buffer, preimage: Buffer) => void>(
			w.B,
			'handleOnChainPreimageLearned'
		)(hash, preimageOf(w.A, hash));
		await settle();
		expect(w.F.log).to.include('B fulfil F id=9');
		expect(w.C.getPayment(hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
		const timedOut = await holdFromC(w, 80_000n);
		expect(w.links()).to.deep.equal(['AB:offered-1 <- F:10']);
		member<(...args: unknown[]) => void>(w.B, 'handleOnChainOutputResolved')(
			w.ab,
			OutputType.OFFERED_HTLC,
			timedOut,
			1n
		);
		await settle();
		expect(w.F.log).to.include('B fail F id=10');
		expect(w.C.getPayment(timedOut)?.status).to.equal(PaymentStatus.FAILED);
		expect(w.C.getPayment(timedOut)?.failureCode).to.equal(
			PERMANENT_CHANNEL_FAILURE
		);
		expect(w.links()).to.deep.equal([]);
	});
});
