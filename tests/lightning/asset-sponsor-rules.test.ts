/**
 * #2187 Step 6c1, contract section 10 with v1.1 (MUST-1, MUST-5, NIT-2,
 * NIT-6): the pure rules of the sponsor count, the held list and the coin
 * size, read from the claims module by name.
 *
 * - F1: `need` by the table of 1.4 for each kind, kept and not; the
 *   ledger count of 1.3 (decided 2, forward in 2, forward out 2, own
 *   offered 0, undecided 0; a fulfil in the outbox 2, a fail 0).
 * - F3: `assetHtlcHeldOutpoints`: a selection, a payout and its change,
 *   two children (both outputs 0 and the top's other input), a sponsored
 *   second-level spend, a coin's previous transaction (ignored), a
 *   one-input payout (nothing); an ended record removes exactly its
 *   group.
 * - F4: `assetSponsorCoinSatoshis` at 1, 10 and 37.5 sat/vB: 700, 4,030,
 *   14,205 (MUST-5: F2 measures S 284 and K 110 at generations 5 and 6,
 *   so the constant is ceil(0.75 (284 + 110 + 99)) = 370, not 390).
 *
 * Mutants are listed in the worker's mutants log (the worker's
 * mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { claimsExport, endedKey } from './helpers/asset-payments-held';

type Need = (o: {
	kind: string;
	kept: boolean;
	forwarded: boolean;
	carrierPays: boolean;
}) => number;
interface ILedgerHtlc {
	offeredBy: 'local' | 'peer';
	id: bigint;
	paymentHash: Buffer;
	resolution?: string;
}
type Ledger = (
	htlcs: readonly ILedgerHtlc[],
	decided: (h: ILedgerHtlc) => boolean,
	forwardIn: (h: ILedgerHtlc) => boolean,
	forwardOut: (h: ILedgerHtlc) => boolean
) => number;
type Held = (
	records: readonly { template: string; raw: string }[],
	payoutOf: (txid: string, index: number) => Buffer | undefined
) => Set<string>;

const sha = (s: string): string =>
	createHash('sha256').update(s).digest('hex');
const hash = (s: string): Buffer => createHash('sha256').update(s).digest();
const selectionKey = (txid: string, index: number): string =>
	sha('asset-htlc-fee-input/' + txid + ':' + index);
const childKey = (txid: string, n: number): string =>
	sha('asset-htlc-fee-child/' + txid + '/' + n);
const P2WPKH = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]);

/** A transaction spending `ins` (as [txid, index]) with `outs` values. */
function tx(ins: [string, number][], outs: number[], version = 2): Transaction {
	const t = new Transaction();
	t.version = version;
	for (const [txid, index] of ins)
		t.addInput(Buffer.from(txid, 'hex').reverse(), index, 0xfffffffd);
	for (const v of outs) t.addOutput(P2WPKH, v);
	return t;
}
const id = (s: string): string => sha('coin ' + s);

describe('Routed asset payments: the sponsor rules (#2187 Step 6c1, section 10 with v1.1, F1, F3, F4)', () => {
	it('F1. need by the table of 1.4, kept and not; the ledger count of 1.3 with MUST-1', () => {
		const need = claimsExport<Need>('assetSponsorNeed');
		const row = (kind: string, forwarded = false): number[] => [
			need({ kind, kept: false, forwarded, carrierPays: false }),
			need({ kind, kept: true, forwarded, carrierPays: false })
		];
		expect(row('htlc_success')).to.deep.equal([2, 1]);
		expect(row('htlc_timeout', true)).to.deep.equal([2, 1]);
		expect(row('htlc_timeout')).to.deep.equal([0, 0]);
		expect(row('htlc_second_level_success')).to.deep.equal([2, 1]);
		expect(row('htlc_second_level_timeout', true)).to.deep.equal([2, 1]);
		expect(row('htlc_second_level_timeout')).to.deep.equal([0, 0]);
		expect(row('second_level_delayed')).to.deep.equal([0, 0]);
		expect(row('htlc_revocation')).to.deep.equal([4, 3]);
		expect(row('second_level_revocation')).to.deep.equal([2, 1]);
		for (const kind of [
			'htlc_success',
			'htlc_revocation',
			'second_level_revocation'
		])
			expect(
				need({ kind, kept: false, forwarded: true, carrierPays: true }),
				kind + ' paid by its carrier'
			).to.equal(0);

		const count = claimsExport<Ledger>('assetSponsorLedgerCount');
		const h = (
			offeredBy: 'local' | 'peer',
			n: number,
			resolution?: string
		): ILedgerHtlc => ({
			offeredBy,
			id: BigInt(n),
			paymentHash: hash('h' + n),
			...(resolution && { resolution })
		});
		const decided = (x: ILedgerHtlc): boolean => x.id === 1n;
		const forwardIn = (x: ILedgerHtlc): boolean => x.id === 2n;
		const forwardOut = (x: ILedgerHtlc): boolean => x.id === 3n;
		const one = (x: ILedgerHtlc): number =>
			count([x], decided, forwardIn, forwardOut);
		expect(one(h('peer', 1)), 'decided').to.equal(2);
		expect(one(h('peer', 2)), 'forward in').to.equal(2);
		expect(one(h('local', 3)), 'forward out').to.equal(2);
		expect(one(h('local', 4)), 'own offered').to.equal(0);
		expect(one(h('peer', 5)), 'undecided').to.equal(0);
		expect(one(h('peer', 5, 'fulfill')), 'fulfil in the outbox').to.equal(2);
		expect(one(h('peer', 1, 'fail')), 'failed by this side').to.equal(0);
		expect(one(h('local', 1)), 'an offered id decides nothing').to.equal(0);
		expect(
			count(
				[h('peer', 1), h('peer', 2), h('local', 3), h('local', 4)],
				decided,
				forwardIn,
				forwardOut
			)
		).to.equal(6);
	});

	it('F3. the held list: selection, payout and change, two children, a sponsored second-level spend; a previous transaction ignored, a one-input payout nothing; an ended record removes exactly its group', () => {
		const heldOf = claimsExport<Held>('assetHtlcHeldOutpoints');
		const C = id('commitment');
		const [A, B, D, E, F] = ['A', 'B', 'D', 'E', 'F'].map(id);
		// O1 = C:1: its selection, payout, child 0 and child 1.
		const selection1 = tx(
			[
				[C, 1],
				[A, 0]
			],
			[1_000, 3_410]
		);
		const payout1 = tx(
			[
				[C, 1],
				[A, 0]
			],
			[1_000, 3_410],
			3
		);
		const k0 = tx([[payout1.getId(), 1]], [2_900]);
		const k1 = tx(
			[
				[payout1.getId(), 1],
				[B, 0]
			],
			[7_000]
		);
		// A coin's previous transaction, keyed by its own txid.
		const prevA = tx([[id('prev'), 0]], [6_000]);
		// O2 = C:2: a sponsored zero-fee second-level spend with a coin and change.
		const zero = tx([[C, 2]], [1_000]);
		const attached = tx(
			[
				[C, 2],
				[D, 0]
			],
			[1_000, 2_200]
		);
		// O3 = C:3: ended. O4 = C:4: a one-input payout.
		const selection3 = tx(
			[
				[C, 3],
				[E, 0]
			],
			[1_000, 3_000]
		);
		const selection4 = tx(
			[
				[C, 4],
				[F, 0]
			],
			[1_000, 3_000]
		);
		const payout4 = tx([[C, 4]], [800]);
		const records = [
			{ template: selectionKey(C, 1), raw: selection1.toHex() },
			{ template: childKey(payout1.getId(), 0), raw: k0.toHex() },
			{ template: childKey(payout1.getId(), 1), raw: k1.toHex() },
			{ template: prevA.getId(), raw: prevA.toHex() },
			{ template: zero.getId(), raw: attached.toHex() },
			{ template: selectionKey(C, 3), raw: selection3.toHex() },
			{ template: endedKey(C, 3), raw: tx([[C, 3]], [900]).toHex() },
			{ template: selectionKey(C, 4), raw: selection4.toHex() }
		];
		const payouts = new Map<string, Transaction>([
			[C + ':1', payout1],
			[C + ':4', payout4]
		]);
		const payoutOf = (txid: string, index: number): Buffer | undefined =>
			payouts.get(txid + ':' + index)?.toBuffer();
		const one = [
			A + ':0',
			payout1.getId() + ':1',
			k0.getId() + ':0',
			k1.getId() + ':0',
			B + ':0'
		];
		const two = [D + ':0', attached.getId() + ':1'];
		expect([...heldOf(records, payoutOf)].sort()).to.deep.equal(
			[...one, ...two].sort()
		);
		const ended = [
			...records,
			{ template: endedKey(C, 1), raw: tx([[C, 1]], [900]).toHex() }
		];
		expect([...heldOf(ended, payoutOf)].sort()).to.deep.equal([...two].sort());
		const ended2 = [
			...records,
			{ template: endedKey(C, 2), raw: tx([[C, 2]], [900]).toHex() }
		];
		expect([...heldOf(ended2, payoutOf)].sort()).to.deep.equal(
			[...one].sort()
		);
	});

	it('F4. the coin size at 1, 10 and 37.5 sat/vB: 700, 4,030 and 14,205', () => {
		const size = claimsExport<(rate: number) => number>(
			'assetSponsorCoinSatoshis'
		);
		expect([size(1), size(10), size(37.5)]).to.deep.equal([700, 4_030, 14_205]);
	});
});
