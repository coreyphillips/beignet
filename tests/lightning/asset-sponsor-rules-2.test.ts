/**
 * #2187 Step 6c2, contract section 10 with v1.1: the pure rules of the
 * second-level raises.
 * - P1 (4.4): `assetHtlcRaiseDue` gives `htlc_second_level_success` the
 *   HTLC's expiry as its deadline (every 6 at E - 19, every 2 from E - 18)
 *   and a forward's `htlc_second_level_timeout` its due height (every 2
 *   within 18 of it, every 6 when not forwarded); the base kinds are
 *   unchanged.
 * - P2 (4.5): `assetHtlcHeldOutpoints` holds a sponsored spend's coin and
 *   change and every recorded child's output 0 and inputs; the HTLC
 *   output's ended record removes them all; a child record of another
 *   txid adds nothing.
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { claimsExport, endedKey } from './helpers/asset-payments-held';
import {
	childKey,
	raiseDue,
	type IRaiseDue
} from './helpers/asset-payments-raise';

type Held = (
	records: readonly { template: string; raw: string }[],
	payoutOf: (txid: string, index: number) => Buffer | undefined
) => Set<string>;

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

/** Whether a raise is due at `tip`, `gap` blocks after the last. */
const due = (o: Omit<IRaiseDue, 'since'>, gap: number): boolean =>
	raiseDue({ ...o, since: o.tip - gap });

describe('Routed asset payments: the second-level raise rules (#2187 Step 6c2, section 10 with v1.1, P1, P2)', () => {
	it('P1. the second-level success every 6 at E - 19 and every 2 from E - 18; a forwarded second-level timeout every 2 within 18 of its due, every 6 when not forwarded; the base kinds unchanged', () => {
		const E = 1_000;
		const D = 900;
		const base = {
			due: D,
			sourceHeight: 800,
			cltvExpiry: E,
			toSelfDelay: 144
		};
		const at = (
			kind: string,
			tip: number,
			forwarded?: boolean
		): Omit<IRaiseDue, 'since'> => ({
			...base,
			kind,
			tip,
			...(forwarded !== undefined && { forwarded })
		});
		// The second-level success: the HTLC's expiry is its deadline.
		const success = 'htlc_second_level_success';
		expect(due(at(success, E - 19), 2), 'E - 19, 2').to.equal(false);
		expect(due(at(success, E - 19), 5), 'E - 19, 5').to.equal(false);
		expect(due(at(success, E - 19), 6), 'E - 19, 6').to.equal(true);
		expect(due(at(success, E - 18), 2), 'E - 18, 2').to.equal(true);
		expect(due(at(success, E - 18), 1), 'E - 18, 1').to.equal(false);
		expect(due(at(success, E + 3), 2), 'past E, 2').to.equal(true);
		// A forward's second-level timeout: its due height.
		const timeout = 'htlc_second_level_timeout';
		expect(due(at(timeout, D - 19, true), 2), 'D - 19').to.equal(false);
		expect(due(at(timeout, D - 18, true), 2), 'D - 18').to.equal(true);
		expect(due(at(timeout, D + 4, true), 2), 'D + 4').to.equal(true);
		expect(due(at(timeout, D + 4, true), 1), 'D + 4, 1').to.equal(false);
		// Not forwarded: every 6.
		expect(due(at(timeout, D + 4, false), 2), 'own, 2').to.equal(false);
		expect(due(at(timeout, D + 4, false), 5), 'own, 5').to.equal(false);
		expect(due(at(timeout, D + 4, false), 6), 'own, 6').to.equal(true);
		expect(due(at(timeout, D + 4), 2), 'own, no flag').to.equal(false);
		// The base kinds.
		expect(due(at('htlc_success', E - 19), 2)).to.equal(false);
		expect(due(at('htlc_success', E - 18), 2)).to.equal(true);
		expect(due(at('htlc_timeout', D - 18, true), 2)).to.equal(true);
		expect(due(at('htlc_timeout', D - 19, true), 2)).to.equal(false);
		expect(due(at('htlc_timeout', D + 4, false), 2)).to.equal(false);
		expect(due(at('htlc_timeout', D + 4, false), 6)).to.equal(true);
		expect(due(at('second_level_revocation', 800 + 144 - 18), 2)).to.equal(
			true
		);
		expect(due(at('second_level_revocation', 800 + 144 - 19), 2)).to.equal(
			false
		);
		expect(due(at('second_level_delayed', E + 5), 2)).to.equal(false);
		expect(due(at('second_level_delayed', E + 5), 6)).to.equal(true);
	});

	it('P2. a sponsored spend with two children holds its coin, its change, both children output 0 and the top other input; the ended record removes all; a child record of another txid adds nothing', () => {
		const heldOf = claimsExport<Held>('assetHtlcHeldOutpoints');
		const C = id('commitment');
		const coin = id('coin');
		const extra = id('extra');
		const other = id('other');
		// The zero-fee second-level spend of C:2, its template keyed.
		const template = tx([[C, 2]], [1_000]);
		const spend = tx(
			[
				[C, 2],
				[coin, 0]
			],
			[1_000, 47_160]
		);
		const s = spend.getId();
		// Child 0 spends the change alone; child 1 the change and a coin.
		const k0 = tx([[s, 1]], [46_000]);
		const k1 = tx(
			[
				[s, 1],
				[extra, 3]
			],
			[48_000]
		);
		// A child record of another txid.
		const stray = tx([[other, 1]], [5_000]);
		const records = [
			{ template: template.getId(), raw: spend.toHex() },
			{ template: childKey(s, 0), raw: k0.toHex() },
			{ template: childKey(s, 1), raw: k1.toHex() },
			{ template: childKey(other, 0), raw: stray.toHex() }
		];
		const none = (): undefined => undefined;
		expect([...heldOf(records, none)].sort()).to.deep.equal(
			[
				coin + ':0',
				s + ':1',
				k0.getId() + ':0',
				k1.getId() + ':0',
				extra + ':3'
			].sort()
		);
		// The HTLC output's ended record removes the whole group.
		expect([
			...heldOf(
				[
					...records,
					{ template: endedKey(C, 2), raw: tx([[C, 2]], [900]).toHex() }
				],
				none
			)
		]).to.deep.equal([]);
		// Without the children's records: the coin and the change only.
		expect([...heldOf(records.slice(0, 1), none)].sort()).to.deep.equal(
			[coin + ':0', s + ':1'].sort()
		);
		expect([...heldOf(records.slice(3), none)]).to.deep.equal([]);
	});
});
