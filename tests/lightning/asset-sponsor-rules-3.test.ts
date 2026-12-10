/**
 * #2187 Step 6c3, contract section 8 with v1.1: the pure rules of the
 * count after the first raise and of the generations.
 * - P1 (1.5): `assetSponsorNeed` with `raised`: a kept success counts 0, a
 *   kept penalty of an HTLC output 2, `raised` without `kept` changes
 *   nothing, a carrier that pays counts 0.
 * - P2 (2.1): `assetHtlcSelectionKey(t, i)` and `(t, i, 0)` are the base's
 *   key, `(t, i, 1)` is sha256("asset-htlc-fee-input/<t>:<i>/1");
 *   `assetHtlcRetiredKey(t, i, k)` is sha256("asset-htlc-retired/<t>:<i>/<k>").
 * - P3 (2.4 with v1.1 MUST-1): `assetHtlcHeldOutpoints` with generation 0
 *   retired holds none of its coins or children, and generation 1's
 *   coins, change and children; a generation 1 selection with no
 *   retirement record of generation 0 is held with generation 0's group.
 * - P4 (2.4 with v1.1 MUST-1): `assetHtlcSelections` returns generation
 *   1's selection, not the retired generation 0's; with no retirement
 *   record, both.
 * Texts and keys are literals. Mutants are listed in the worker's mutants
 * log (the worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { claimsExport } from './helpers/asset-payments-held';
import { childKey } from './helpers/asset-payments-raise';
import { retiredKey, selectionKeyAt } from './helpers/asset-payments-retire';

type Need = (o: {
	kind: string;
	kept: boolean;
	forwarded: boolean;
	carrierPays: boolean;
	raised?: boolean;
}) => number;
type Held = (
	records: readonly { template: string; raw: string }[],
	payoutOf: (txid: string, index: number, g?: number) => Buffer | undefined
) => Set<string>;
type Selections = (
	records: readonly { template: string; raw: string }[]
) => string[];

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const P2WPKH = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]);
/** A transaction spending `ins` (as [txid, index]) with `outs` values. */
function tx(ins: [string, number][], outs: number[]): Transaction {
	const t = new Transaction();
	t.version = 2;
	for (const [txid, index] of ins)
		t.addInput(Buffer.from(txid, 'hex').reverse(), index, 0xfffffffd);
	for (const v of outs) t.addOutput(P2WPKH, v);
	return t;
}
const id = (s: string): string => sha('coin ' + s);
const C = id('commitment');
const at = { txid: C, index: 2 };

/** One generation of the coin path: its selection, payout and child 0. */
function generation(tag: string): {
	coin: string;
	extra: string;
	selection: Transaction;
	payout: Transaction;
	child: Transaction;
} {
	const coin = id('coin ' + tag);
	const extra = id('extra ' + tag);
	const selection = tx(
		[
			[C, 2],
			[coin, 0]
		],
		[1_000, 3_000]
	);
	const payout = tx(
		[
			[C, 2],
			[coin, 0]
		],
		[1_000, 2_900]
	);
	const child = tx(
		[
			[payout.getId(), 1],
			[extra, 0]
		],
		[5_000]
	);
	return { coin, extra, selection, payout, child };
}

describe('Routed asset payments: the count after the first raise and the generations (#2187 Step 6c3, section 8 with v1.1, P1 to P4)', () => {
	it('P1. a kept and raised success counts 0, a kept and raised penalty of an HTLC output 2; raised without kept changes nothing; a carrier that pays counts 0', () => {
		const need = claimsExport<Need>('assetSponsorNeed');
		const of = (kind: string, kept: boolean, raised: boolean, o = {}): number =>
			need({ kind, kept, raised, forwarded: false, carrierPays: false, ...o });
		expect(of('htlc_success', true, true)).to.equal(0);
		expect(of('htlc_second_level_success', true, true)).to.equal(0);
		expect(of('second_level_revocation', true, true)).to.equal(0);
		expect(of('htlc_timeout', true, true, { forwarded: true })).to.equal(0);
		expect(of('htlc_revocation', true, true)).to.equal(2);
		// Kept alone: one less, as at the base.
		expect(of('htlc_success', true, false)).to.equal(1);
		expect(of('htlc_revocation', true, false)).to.equal(3);
		// Raised without kept: as at the base.
		expect(of('htlc_success', false, true)).to.equal(2);
		expect(of('htlc_revocation', false, true)).to.equal(4);
		expect(of('htlc_success', true, true, { carrierPays: true })).to.equal(0);
		expect(of('htlc_timeout', true, true)).to.equal(0);
	});

	it('P2. the selection key at generation 0, absent or 0, is the base; at 1 it gains "/1"; the retirement key is sha256("asset-htlc-retired/<t>:<i>/<k>")', () => {
		const key = claimsExport<(t: string, i: number, g?: number) => string>(
			'assetHtlcSelectionKey'
		);
		const base = sha('asset-htlc-fee-input/' + C + ':2');
		expect(key(C, 2)).to.equal(base);
		expect(key(C, 2, 0)).to.equal(base);
		expect(key(C, 2, 1)).to.equal(sha('asset-htlc-fee-input/' + C + ':2/1'));
		expect(key(C, 2, 1)).to.equal(selectionKeyAt(at, 1));
		expect(key(C, 2, 2)).to.equal(selectionKeyAt(at, 2));
		const retired = claimsExport<(t: string, i: number, k: number) => string>(
			'assetHtlcRetiredKey'
		);
		expect(retired(C, 2, 0)).to.equal(sha('asset-htlc-retired/' + C + ':2/0'));
		expect(retired(C, 2, 3)).to.equal(retiredKey(at, 3));
	});

	it('P3. with generation 0 retired, none of its coins or children held, and generation 1 coins, change and children held; a generation 1 selection with no retirement record held with generation 0 group', () => {
		const heldOf = claimsExport<Held>('assetHtlcHeldOutpoints');
		const g0 = generation('0');
		const g1 = generation('1');
		const records = [
			{ template: selectionKeyAt(at, 0), raw: g0.selection.toHex() },
			{ template: childKey(g0.payout.getId(), 0), raw: g0.child.toHex() },
			{ template: retiredKey(at, 0), raw: g0.payout.toHex() },
			{ template: selectionKeyAt(at, 1), raw: g1.selection.toHex() },
			{ template: childKey(g1.payout.getId(), 0), raw: g1.child.toHex() }
		];
		const payouts = (
			txid: string,
			index: number,
			g?: number
		): Buffer | undefined =>
			txid === C && index === 2
				? (g ?? 0) === 0
					? g0.payout.toBuffer()
					: g === 1
					? g1.payout.toBuffer()
					: undefined
				: undefined;
		const group = (x: ReturnType<typeof generation>): string[] => [
			x.coin + ':0',
			x.payout.getId() + ':1',
			x.child.getId() + ':0',
			x.extra + ':0'
		];
		expect([...heldOf(records, payouts)].sort()).to.deep.equal(
			group(g1).sort()
		);
		// MUST-1: the next generation's selection recorded, the retirement
		// not yet: held with generation 0's group, its payout not retained.
		// generation 1 has no child yet.
		const pending = records.filter(
			(r) =>
				r.template !== retiredKey(at, 0) &&
				r.template !== childKey(g1.payout.getId(), 0)
		);
		const noSlot1 = (
			txid: string,
			index: number,
			g?: number
		): Buffer | undefined =>
			(g ?? 0) === 0 ? payouts(txid, index, 0) : undefined;
		expect([...heldOf(pending, noSlot1)].sort()).to.deep.equal(
			[
				...group(g0),
				g1.coin + ':0',
				// The selection's last output, as a sponsored spend's change.
				g1.selection.getId() + ':1'
			].sort()
		);
	});

	it('P4. the selections: generation 1 and not the retired generation 0; with no retirement record, both', () => {
		const selections = claimsExport<Selections>('assetHtlcSelections');
		const g0 = generation('0');
		const g1 = generation('1');
		const records = [
			{ template: selectionKeyAt(at, 0), raw: g0.selection.toHex() },
			{ template: retiredKey(at, 0), raw: g0.payout.toHex() },
			{ template: selectionKeyAt(at, 1), raw: g1.selection.toHex() }
		];
		expect(selections(records)).to.deep.equal([g1.selection.toHex()]);
		expect(
			selections(records.filter((r) => r.template !== retiredKey(at, 0)))
		).to.deep.equal([g0.selection.toHex(), g1.selection.toHex()]);
		// Generation 2's selection pending once 0 is retired: 1 and 2.
		const g2 = generation('2');
		expect(
			selections([
				...records,
				{ template: selectionKeyAt(at, 2), raw: g2.selection.toHex() }
			])
		).to.deep.equal([g1.selection.toHex(), g2.selection.toHex()]);
	});
});
