/**
 * #2187 Step 6c4, contract section 11 with v1.1 (MUST-2): the anchor
 * child's pure rules, no node.
 *
 * - P1 (v1.1 MUST-2): `assetAnchorCoins` at (0, 10) 0; (1, 10) 2;
 *   (7, 10) 2; (8, 10) 3; (14, 10) 3; (15, 10) 4; (16, 10) 4; (1, 20) 2;
 *   (8, 20) 3; (6, 29) 2; (6, 30) 3; (7, 11) 3; (1, 1) 1 (a mutant pin);
 *   each the smallest n (n - 1
 *   leaves less than 294 over the child and the change output's second
 *   31 vB); the named constants 240, 43, 99 and 31.
 * - P2: `assetAnchorChildKey(t, n)` is sha256("asset-anchor-child/<t>/<n>"),
 *   `assetAnchorEndedKey(t, i)` is sha256("asset-anchor-ended/<t>:<i>").
 * - P3: `assetHtlcHeldOutpoints` with a commitment's raw and children 0
 *   and 1: each child's output 0 and inputs from 1 held, never the anchor;
 *   with the end of the commitment's funding outpoint on record, none of
 *   them; a 6b selection beside them holds as at the base.
 * - P4 (guard, green at base; control N1's fee): the price's arithmetic,
 *   `assetHtlcRaiseTarget({ first: 0, current: 1.018, rate: 10 })` 10 and
 *   with `current: 10` null; `assetHtlcChildFee` of the two-coin child
 *   (235 vB, a 64-byte input 0) 4,892.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import {
	assetHtlcHeldOutpoints,
	assetHtlcSelectionKey
} from '../../src/lightning/chain/asset-htlc-claims';
import { claimsExport } from './helpers/asset-payments-held';
import { childFee, raiseTarget } from './helpers/asset-payments-raise';
import {
	anchorChildKey,
	anchorEndedKey,
	measuredChild
} from './helpers/asset-payments-anchor';

const coinAt = (rate: number): number => Math.ceil(370 * rate) + 330;
/** What n coins of the size leave over the child, as MUST-2 counts it. */
const left = (n: number, htlcs: number, rate: number): number =>
	n * coinAt(rate) +
	330 -
	Math.ceil(rate * (240 + 43 * htlcs + 99)) -
	Math.ceil(rate * (68 * n + 31));

const P2WPKH = (b: number): Buffer =>
	Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, b)]);
const hash = (s: string): Buffer => createHash('sha256').update(s).digest();
const idOf = (h: Buffer): string => Buffer.from(h).reverse().toString('hex');

describe('Routed asset payments: the anchor child, pure rules (#2187 Step 6c4, section 11 with v1.1, P1 to P4)', () => {
	it('P1 (v1.1 MUST-2). assetAnchorCoins: the smallest n that pays the child and the change output twice; the named constants', () => {
		const coins =
			claimsExport<(h: number, r: number) => number>('assetAnchorCoins');
		const table: [number, number, number][] = [
			[0, 10, 0],
			[1, 10, 2],
			[7, 10, 2],
			[8, 10, 3],
			[14, 10, 3],
			[15, 10, 4],
			[16, 10, 4],
			[1, 20, 2],
			[8, 20, 3],
			[6, 29, 2],
			[6, 30, 3],
			[7, 11, 3],
			// A pin of the worker's mutant N-COINS-OFF: one coin at 1 sat/vB.
			[1, 1, 1]
		];
		for (const [h, r, n] of table) {
			expect(coins(h, r), `(${h}, ${r})`).to.equal(n);
			if (n === 0) continue;
			expect(left(n, h, r), `(${h}, ${r}) pays`).to.be.at.least(294);
			if (n > 1)
				expect(left(n - 1, h, r), `(${h}, ${r}) n - 1`).to.be.below(294);
		}
		const named = [
			'ASSET_ANCHOR_COMMITMENT_VBYTES',
			'ASSET_ANCHOR_HTLC_VBYTES',
			'ASSET_ANCHOR_CHILD_VBYTES',
			'ASSET_ANCHOR_CHANGE_VBYTES'
		].map((name) => claimsExport<number>(name));
		expect(named).to.deep.equal([240, 43, 99, 31]);
	});

	it('P2. the keys of a child and of an end', () => {
		const child = claimsExport<(t: string, n: number) => string>(
			'assetAnchorChildKey'
		);
		const ended = claimsExport<(t: string, i: number) => string>(
			'assetAnchorEndedKey'
		);
		const t = 'cd'.repeat(32);
		expect(child(t, 0)).to.equal(anchorChildKey(t, 0));
		expect(child(t, 3)).to.equal(anchorChildKey(t, 3));
		expect(child(t, 0)).to.not.equal(child(t, 1));
		expect(ended(t, 1)).to.equal(anchorEndedKey(t, 1));
		expect(ended(t, 0)).to.not.equal(ended(t, 1));
	});

	it('P3. the held list: each child holds its output 0 and inputs from 1, never the anchor; the end of the funding outpoint frees them; a 6b selection as at the base', () => {
		const funding = hash('p3 funding');
		const commitment = new Transaction();
		commitment.version = 2;
		commitment.addInput(funding, 0);
		commitment.addOutput(P2WPKH(1), 50_000);
		commitment.addOutput(P2WPKH(2), 330);
		const anchor = 1;
		const coin = (s: string): { hash: Buffer; index: number } => ({
			hash: hash('p3 coin ' + s),
			index: 0
		});
		const [a, b, x] = [coin('a'), coin('b'), coin('x')];
		const child = (coins: { hash: Buffer; index: number }[]): Transaction => {
			const t = new Transaction();
			t.version = 2;
			t.locktime = 600_001 + coins.length;
			t.addInput(commitment.getHash(), anchor, 0xfffffffd);
			for (const k of coins) t.addInput(k.hash, k.index, 0xfffffffd);
			t.addOutput(P2WPKH(3), 3_000 + coins.length);
			return t;
		};
		const k0 = child([a, b]);
		const k1 = child([a, b, x]);
		// A 6b selection of an HTLC outpoint, no payout yet: its coin held.
		const htlc = { hash: hash('p3 htlc'), index: 2 };
		const d = coin('d');
		const selection = new Transaction();
		selection.version = 2;
		selection.addInput(htlc.hash, htlc.index);
		selection.addInput(d.hash, d.index);
		selection.addOutput(P2WPKH(4), 1_000);
		const records = [
			{ template: commitment.getId(), raw: commitment.toHex() },
			{ template: anchorChildKey(commitment.getId(), 0), raw: k0.toHex() },
			{ template: anchorChildKey(commitment.getId(), 1), raw: k1.toHex() },
			{
				template: assetHtlcSelectionKey(idOf(htlc.hash), htlc.index),
				raw: selection.toHex()
			}
		];
		const none = (): undefined => undefined;
		const text = (k: { hash: Buffer; index: number }): string =>
			idOf(k.hash) + ':' + k.index;
		const group = [
			k0.getId() + ':0',
			k1.getId() + ':0',
			text(a),
			text(b),
			text(x)
		];
		expect([...assetHtlcHeldOutpoints(records, none)].sort()).to.deep.equal(
			[...group, text(d)].sort()
		);
		expect(
			assetHtlcHeldOutpoints(records, none).has(
				commitment.getId() + ':' + anchor
			),
			'never the anchor'
		).to.equal(false);
		const ended = [
			...records,
			{
				template: anchorEndedKey(idOf(funding), 0),
				raw: commitment.toHex()
			}
		];
		expect([...assetHtlcHeldOutpoints(ended, none)]).to.deep.equal([text(d)]);
		// The commitment's end, not the funding outpoint's: still held.
		const wrong = [
			...records,
			{
				template: anchorEndedKey(commitment.getId(), anchor),
				raw: commitment.toHex()
			}
		];
		expect([...assetHtlcHeldOutpoints(wrong, none)].sort()).to.deep.equal(
			[...group, text(d)].sort()
		);
	});

	it("P4 (guard, green at base; control N1's fee). the price: target 10 below the deadline rate, null at it; the two-coin child's fee 4,892", () => {
		expect(raiseTarget({ first: 0, current: 1.018, rate: 10 })).to.equal(10);
		expect(raiseTarget({ first: 0, current: 10, rate: 10 })).to.equal(null);
		expect(measuredChild(2)).to.equal(235);
		expect(measuredChild(1)).to.equal(167);
		expect(
			childFee({
				target: 10,
				claimFee: 288,
				claimVsize: 283,
				vsize: 235,
				children: []
			})
		).to.equal(4_892);
	});
});
