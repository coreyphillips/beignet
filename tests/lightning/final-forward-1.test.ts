/**
 * #2187 Step 1 (P0), contract section 14: the final channel index (X1 to
 * X3) and a forward out over a plain final channel (O1 to O5), in the
 * three-node world of helpers/final-forward-world.ts. Generation does not
 * matter at this level: the world stands in for the plain ledger both
 * generations share.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import { constructBlindedPath } from '../../src/lightning/onion/blinded-path';
import { PaymentStatus } from '../../src/lightning/node/types';
import {
	B_POLICY,
	commitsOf,
	feeOf,
	field,
	finalForwardWorld,
	hop,
	hopsToWallet,
	member,
	pay,
	settle,
	type IWorld
} from './helpers/final-forward-world';

const UNKNOWN_NEXT_PEER = 0x4000 | 10;
const TEMPORARY_CHANNEL_FAILURE = 0x1000 | 7;
const FEE_INSUFFICIENT = 0x1000 | 12;
const INCORRECT_CLTV_EXPIRY = 0x1000 | 13;

const LINK_NOT_RETAINED =
	'Forward link could not be retained; nothing was offered';
const NOT_ADMITTED = 'Final HTLC parameters cannot be admitted';
const IN_FLIGHT = 'HTLC exceeds negotiated in-flight limits';
const CONVERSION_HOLD = 'A conversion of this channel is in progress';

type Refused = { reason: string; outChannelId: Buffer };

/** A pays C through B over F, for an invoice C holds. */
async function holdToC(
	w: IWorld,
	amountMsat = 100_000n,
	shortfall: { fee?: bigint; delta?: number } = {}
): Promise<{ hash: Buffer; status: () => string | undefined }> {
	const inv = w.C.createInvoice({ amountMsat, description: 'p0', hold: true });
	pay(
		w.A,
		hopsToWallet(w, 'C', amountMsat, shortfall),
		inv.paymentHash,
		inv.paymentSecret
	);
	await settle();
	return {
		hash: inv.paymentHash,
		status: (): string | undefined => w.A.getPayment(inv.paymentHash)?.status
	};
}

function refusals(w: IWorld): Refused[] {
	const out: Refused[] = [];
	w.B.on('htlc:forward-refused', (r: Refused) => out.push(r));
	return out;
}

describe('#2187 P0 final forwards, part 1: the index and the forward out', function () {
	this.timeout(150_000);
	let w: IWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("X1. the index at restore: B's local alias resolves after a restart, the peer's alias never does", async () => {
		w = await finalForwardWorld({ tag: 'ff1-x1', usable: false });
		await w.restartB();
		const index = field<Map<string, Buffer>>(w.B, 'finalScidToChannelId');
		expect(index.get(w.F.alias.B.toString('hex'))).to.deep.equal(w.F.id);
		expect(index.has(w.F.alias.C.toString('hex'))).to.equal(false);
		// The lookup: a forward naming B's alias goes out over F at once.
		const paid = await holdToC(w);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(paid.status()).to.equal(PaymentStatus.PENDING);
		// One naming C's alias (the peer's) is unknown, as today.
		const inv = w.C.createInvoice({ amountMsat: 50_000n, description: 'x1' });
		const hops = hopsToWallet(w, 'C', 50_000n);
		hops[1].shortChannelId = w.F.alias.C;
		const p = pay(w.A, hops, inv.paymentHash, inv.paymentSecret);
		await settle();
		expect(w.A.getPayment(p.paymentHash)?.failureCode).to.equal(
			UNKNOWN_NEXT_PEER
		);
	});

	it("X2. 'channel:final-usable' enters the local alias live, once", async () => {
		w = await finalForwardWorld({
			tag: 'ff1-x2',
			usable: false,
			localReady: false
		});
		const index = (): Map<string, Buffer> =>
			field<Map<string, Buffer>>(w!.B, 'finalScidToChannelId');
		// Nothing before a local ready exists.
		expect([...index().keys()]).to.deep.equal([]);
		w.F.localReady.B = true;
		w.F.localReady.C = true;
		w.usable('F', 'B');
		w.usable('F', 'B');
		await settle();
		expect([...index().entries()]).to.deep.equal([
			[w.F.alias.B.toString('hex'), w.F.id]
		]);
		await holdToC(w);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
	});

	describe('X3 (guards, green at base): what the index never serves', () => {
		it('a null status (an asset current type) resolves nothing: unknown_next_peer as today (control: O1)', async () => {
			w = await finalForwardWorld({ tag: 'ff1-x3a' });
			w.F.plain = false;
			const inv = w.C.createInvoice({ amountMsat: 50_000n, description: 'x3' });
			const p = pay(
				w.A,
				hopsToWallet(w, 'C', 50_000n),
				inv.paymentHash,
				inv.paymentSecret
			);
			await settle();
			expect(w.A.getPayment(p.paymentHash)?.failureCode).to.equal(
				UNKNOWN_NEXT_PEER
			);
			expect(w.F.adds).to.deep.equal([]);
		});

		it('a blinded hop naming the alias fails invalid_onion_blinding as today (control: the hop decrypts, intro role)', async () => {
			w = await finalForwardWorld({ tag: 'ff1-x3b' });
			const B = w.B as unknown as Record<string, unknown>;
			const blinded: string[] = [];
			B.failBlindedIncomingHtlc = (
				_c: Buffer,
				_id: bigint,
				role: string
			): boolean => {
				blinded.push(role);
				return true;
			};
			const path = constructBlindedPath(
				crypto.randomBytes(32),
				[
					Buffer.from(w.B.getNodeId(), 'hex'),
					Buffer.from(w.C.getNodeId(), 'hex')
				],
				[
					{
						shortChannelId: w.F.alias.B,
						paymentRelay: {
							cltvExpiryDelta: 60,
							feeProportionalMillionths: 1000,
							feeBaseMsat: 5000
						},
						paymentConstraints: { maxCltvExpiry: 100_000, htlcMinimumMsat: 1n }
					},
					{}
				]
			);
			member<(...args: unknown[]) => void>(w.B, 'handleForwardHtlc')(
				w.ab,
				77n,
				crypto.randomBytes(32),
				{
					hopPayload: {
						amountToForwardMsat: 0n,
						outgoingCltvValue: 0,
						encryptedRecipientData: path.blindedHops[0].encryptedData,
						blindingPoint: path.blindingPoint,
						omitForwardAmounts: true
					},
					nextPacket: {
						version: 0,
						ephemeralKey: Buffer.alloc(33, 2),
						routingInfo: Buffer.alloc(1300),
						hmac: Buffer.alloc(32)
					},
					sharedSecret: Buffer.alloc(32, 1)
				},
				200_000n,
				400
			);
			await settle();
			expect(blinded).to.deep.equal(['intro']);
			expect(w.F.adds).to.deep.equal([]);
		});

		it('an asset-incoming leg naming the alias takes the quote path as today (control: the ask is reached)', async () => {
			w = await finalForwardWorld({ tag: 'ff1-x3c' });
			const B = w.B as unknown as Record<string, unknown>;
			const calls: string[] = [];
			B.forwardAssetIntoAsset = (): void => {
				calls.push('asset-into-asset');
			};
			B.forwardAssetIntoBitcoin = (): void => {
				calls.push('asset-into-bitcoin');
			};
			member<(...args: unknown[]) => void>(w.B, 'handleForwardHtlc')(
				w.ab,
				78n,
				crypto.randomBytes(32),
				{
					hopPayload: {
						amountToForwardMsat: 100_000n,
						outgoingCltvValue: 240,
						shortChannelId: w.F.alias.B
					},
					nextPacket: {
						version: 0,
						ephemeralKey: Buffer.alloc(33, 2),
						routingInfo: Buffer.alloc(1300),
						hmac: Buffer.alloc(32)
					},
					sharedSecret: Buffer.alloc(32, 1)
				},
				1000n,
				300,
				undefined,
				{ auxiliaryAmount: 5n, customRecords: new Map() }
			);
			await settle();
			expect(calls).to.deep.equal(['asset-into-asset']);
			expect(w.F.adds).to.deep.equal([]);
		});
	});

	it("O1. three nodes, A to C over F: C paid the onion amount, the link F:offered-5, A completes with C's preimage, one history row, htlc:forward and htlc:forwarded", async () => {
		w = await finalForwardWorld({ tag: 'ff1-o1' });
		const placed: Array<{ out: string; amount: bigint }> = [];
		w.B.on('htlc:forward', (_in: Buffer, out: Buffer, amount: bigint): void => {
			placed.push({ out: w!.nameOf(out), amount });
		});
		const settled: Array<Record<string, unknown>> = [];
		w.B.on('htlc:forwarded', (e: Record<string, unknown>) => settled.push(e));
		const amount = 100_000n;
		const fee = feeOf(amount);
		const p = await holdToC(w, amount);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(w.storedLinks()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(w.F.adds.map((a) => a.amountMsat)).to.deep.equal([amount]);
		expect(placed).to.deep.equal([{ out: 'F', amount }]);
		expect(w.C.settleHeldHtlc(p.hash)).to.equal(true);
		await settle();
		const record = w.A.getPayment(p.hash)!;
		expect(record.status).to.equal(PaymentStatus.COMPLETED);
		expect(record.preimage).to.deep.equal(
			w.C.getPayment(p.hash)?.preimage ?? record.preimage
		);
		expect(w.C.getPayment(p.hash)?.status).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
		expect(w.storedLinks()).to.deep.equal([]);
		const rows = w.B.listForwards();
		expect(rows).to.have.length(1);
		expect(rows[0]).to.include({
			inChannelId: w.ab.toString('hex'),
			outChannelId: w.F.id.toString('hex'),
			amountInMsat: amount + fee,
			amountOutMsat: amount,
			feeMsat: fee
		});
		expect(rows[0].outScid).to.equal(undefined);
		expect(settled).to.have.length(1);
		expect(settled[0]).to.include({
			amountInMsat: amount + fee,
			amountOutMsat: amount,
			feeMsat: fee
		});
		expect(fee).to.equal(
			BigInt(B_POLICY.feeBaseMsat) +
				(amount * BigInt(B_POLICY.feePropMillionths)) / 1_000_000n
		);
	});

	it("O2. the add carries the ledger's next id; a next id that moves between the read and the add is refused, and nothing is linked", async () => {
		w = await finalForwardWorld({ tag: 'ff1-o2' });
		const refused = refusals(w);
		await holdToC(w);
		expect(w.F.adds[0]?.options?.expectedHtlcId).to.equal(5n);
		w.F.addMode.B = { kind: 'bump' };
		const second = await holdToC(w, 60_000n);
		expect(second.status()).to.equal(PaymentStatus.FAILED);
		expect(w.A.getPayment(second.hash)?.failureCode).to.equal(
			TEMPORARY_CHANNEL_FAILURE
		);
		expect(w.F.adds[1]?.options?.expectedHtlcId).to.equal(6n);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(w.storedLinks()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(refused.map((r) => r.reason)).to.deep.equal([NOT_ADMITTED]);
	});

	it('O3. the link is committed on its own before the add; a refused commit offers nothing and fails back with the new reason', async () => {
		w = await finalForwardWorld({ tag: 'ff1-o3' });
		const order: string[] = [];
		commitsOf(w.B, (types) => {
			order.push('commit ' + types.join(','));
			return undefined;
		});
		const cm = w.B.getChannelManager() as unknown as Record<string, Function>;
		const add = cm.addHtlc;
		cm.addHtlc = (id: Buffer, ...rest: unknown[]): unknown => {
			if (id.equals(w!.F.id)) order.push('add F');
			return add(id, ...rest);
		};
		await holdToC(w);
		const at = order.indexOf('add F');
		expect(at, JSON.stringify(order)).to.be.greaterThan(0);
		expect(order[at - 1]).to.equal('commit forwarded_htlc');
		expect(order.filter((o) => o.includes('forwarded_htlc'))).to.deep.equal([
			'commit forwarded_htlc'
		]);
		// A refused commit of the link: no add, a fail back, the reason.
		const refused = refusals(w);
		commitsOf(w.B, (types) =>
			types.length === 1 && types[0] === 'forwarded_htlc'
				? new Error('world: refused')
				: undefined
		);
		const second = await holdToC(w, 60_000n);
		expect(w.F.adds).to.have.length(1);
		expect(second.status()).to.equal(PaymentStatus.FAILED);
		expect(w.A.getPayment(second.hash)?.failureCode).to.equal(
			TEMPORARY_CHANNEL_FAILURE
		);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:0']);
		expect(refused.map((r) => r.reason)).to.deep.equal([LINK_NOT_RETAINED]);
		expect(
			w.logs
				.filter((l) => l.action === 'forward_refused')
				.map((l) => l.data.reason)
		).to.deep.equal([LINK_NOT_RETAINED]);
		expect(w.errors.map((e) => `${e.code} ${e.message}`)).to.include(
			'PERSISTENCE_ERROR final channel forward link: world: refused'
		);
	});

	for (const reason of [IN_FLIGHT, CONVERSION_HOLD]) {
		it(`O4. a refused add (${reason}): the link goes from memory and the store, the payer fails, forward_refused carries the reason, no JIT hold is asked`, async () => {
			w = await finalForwardWorld({ tag: 'ff1-o4-' + reason.length });
			const refused = refusals(w);
			const asked: string[] = [];
			(w.B as unknown as Record<string, unknown>).jitReceiveManager = new Proxy(
				{},
				{
					get: (_t, prop): unknown =>
						prop === 'tryHoldForSplice'
							? (): boolean => {
									asked.push('tryHoldForSplice');
									return true;
							  }
							: (): undefined => undefined
				}
			);
			w.F.addMode.B = { kind: 'refuse', error: reason };
			const p = await holdToC(w);
			expect(p.status()).to.equal(PaymentStatus.FAILED);
			expect(w.A.getPayment(p.hash)?.failureCode).to.equal(
				TEMPORARY_CHANNEL_FAILURE
			);
			expect(w.F.adds).to.have.length(1);
			expect(w.links()).to.deep.equal([]);
			expect(w.storedLinks()).to.deep.equal([]);
			expect(refused.map((r) => r.reason)).to.deep.equal([reason]);
			expect(refused[0].outChannelId).to.deep.equal(w.F.id);
			expect(asked).to.deep.equal([]);
		});
	}

	it("O5. B's policy for F: a short fee fails fee_insufficient, a short delta incorrect_cltv_expiry; a withheld send keeps the link", async () => {
		w = await finalForwardWorld({ tag: 'ff1-o5' });
		const fee = await holdToC(w, 100_000n, { fee: 1n });
		expect(w.A.getPayment(fee.hash)?.failureCode).to.equal(FEE_INSUFFICIENT);
		const delta = await holdToC(w, 100_000n, { delta: 1 });
		expect(w.A.getPayment(delta.hash)?.failureCode).to.equal(
			INCORRECT_CLTV_EXPIRY
		);
		expect(w.F.adds).to.deep.equal([]);
		w.F.addMode.B = { kind: 'withhold' };
		// A-B ids 0 and 1 went to the two refused forwards.
		const withheld = await holdToC(w);
		expect(withheld.status()).to.equal(PaymentStatus.PENDING);
		expect(w.links()).to.deep.equal(['F:offered-5 <- AB:2']);
		expect(w.storedLinks()).to.deep.equal(['F:offered-5 <- AB:2']);
		w.release('F');
		await settle();
		expect(w.C.settleHeldHtlc(withheld.hash)).to.equal(true);
		await settle();
		expect(withheld.status()).to.equal(PaymentStatus.COMPLETED);
		expect(w.links()).to.deep.equal([]);
	});

	it('a direct payment from B to C over F still works (control for the world)', async () => {
		w = await finalForwardWorld({ tag: 'ff1-ctl' });
		const inv = w.C.createInvoice({ amountMsat: 50_000n, description: 'ctl' });
		const p = pay(
			w.B,
			[hop(w.C, w.F.alias.B, 50_000n, 40)],
			inv.paymentHash,
			inv.paymentSecret
		);
		await settle();
		expect(w.B.getPayment(p.paymentHash)?.status).to.equal(
			PaymentStatus.COMPLETED
		);
	});
});
