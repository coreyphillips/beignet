/**
 * #2151 Step 5c1, contract sections 3.1, 3.2, 3.6 and 3.7 with amendment
 * v1.1 items 4, 5 and 7 and v1.2 item 1(b): a converted channel converts
 * again.
 *
 * - D1: plain to asset to plain, through each adoption, with a payment in
 *   each type and a restart between the two conversions; in the second
 *   conversion's window the depth follows record 1 (an asset record) by
 *   the asset splice gate (v1.2 item 1(b)).
 * - D2: asset to plain to asset on the base asset pair (v1.1 item 5), the
 *   same way; its second window's gate is the plain one.
 * - D3: the host's calls for the asset parent of an asset record (on a
 *   plain opening) name the record's root (3.2, v1.1 item 4).
 * - D4: eligibility follows the writer (v1.1 item 5): an asset opening
 *   converts back whatever its parameters, a plain opening with other
 *   parameters is still refused; a twice-converted channel's restore
 *   check reads by type since #2151 Step 7 (3.7); splices after a record
 *   stay refused (3.1).
 *
 * Each later conversion has stub coins of its own and a candidate above
 * the earlier one on the same headers (v1.1 item 8).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { conversionPair, STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	assetParentError,
	callsOf,
	convertAgain,
	currentTypeOf,
	expectParentGate,
	expectPayment,
	hostRoots,
	LOCK_5C1_TEXTS,
	lockRun,
	outcome,
	parentRootOf,
	recordRootOf,
	recordsOf,
	restartBoth,
	restoreRefusal
} from './helpers/conversion-lock';

describe('Asset conversion of a converted channel 1 (#2151 Step 5c1, sections 3.1, 3.2, 3.6 and 3.7)', function () {
	this.timeout(180000);
	const s = scratch('conversion-second-1-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const [label, kind, gate] of [
		['D1', 'plain', 'assetSpliceSpendable'],
		['D2', 'asset', 'fundingDepth']
	] as const)
		it(`${label}. ${
			kind === 'plain'
				? 'plain to asset to plain'
				: 'asset to plain to asset, on the base asset pair (v1.1 item 5)'
		}: both adopt each conversion, a payment goes in each type with a restart between the two conversions and after the second, and in the second window the depth follows record 1 by its gate, ${gate} (3.1, 3.7, v1.2 item 1(b))`, async () => {
			const first = kind === 'plain' ? 'asset' : 'plain';
			const r = await lockRun(s, kind);
			await adoptBoth(r);
			await expectPayment(r, r.G, label + ' payment in the first new type');
			await restartBoth(r);
			const { r2 } = await convertAgain(r, ' ' + label + ' second');
			expect(r2.parent, 'the second parent is record 1').to.equal(r.cand);
			expectParentGate(r, r2, gate, label);
			await adoptBoth(r2);
			for (const i of [0, 1] as const) {
				expect(
					recordsOf(r2, i).map((x) => x.type),
					'side ' + i + "'s records"
				).to.deep.equal([first, kind]);
				expect(
					currentTypeOf(r2, i),
					'side ' + i + "'s current type is the opening's again"
				).to.equal(kind);
			}
			await expectPayment(r2, r2.K, label + ' payment in the second new type');
			await restartBoth(r2);
			await expectPayment(r2, r2.G, label + ' payment after a restart');
			for (const i of [0, 1] as const)
				expect(
					r2.p.errors[i].filter((e) => e.includes(LOCK_5C1_TEXTS.cannotDrop)),
					'side ' + i + ' reports no contained drop'
				).to.deep.equal([]);
		});

	it("D3. the host's calls for the asset parent of an asset record on a plain opening name the record's root: describe and prepare give it as the parent's root on both sides, and it is the only root in every call of the second conversion (3.2, v1.1 items 4 and 7)", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const root = recordRootOf(recordsOf(r, 0)[0]);
		expect(root, "record 1's root").to.match(/^[0-9a-f]{64}$/);
		const marks = [0, 1].map((i) => r.p.hosts[i].calls().length);
		const { r2 } = await convertAgain(r, ' D3 second');
		await adoptBoth(r2);
		for (const i of [0, 1] as const) {
			const calls = r.p.hosts[i].calls().slice(marks[i]);
			for (const name of ['describeConversion', 'prepareConversion'] as const) {
				const of = calls.filter((c) => c.name === name);
				expect(of.length, 'side ' + i + ' calls ' + name).to.be.greaterThan(0);
				expect(
					of.map(parentRootOf),
					'side ' + i + "'s " + name + " names record 1's root as the parent's"
				).to.deep.equal(of.map(() => root));
			}
			for (const name of [
				'signConversionExits',
				'verifyConversionFunding',
				'confirmConversionFunding'
			] as const)
				expect(
					callsOf(r2, i, name).length,
					'side ' + i + ' calls ' + name + ' in the second conversion'
				).to.be.greaterThan(0);
			expect(
				hostRoots(calls),
				'side ' +
					i +
					": every root in the second conversion's host calls is record 1's"
			).to.deep.equal([root]);
		}
	});

	describe('D4. eligibility follows the writer, and restore reads by type (3.1, 3.7, v1.1 item 5; flipped by #2151 Step 7)', () => {
		it('an asset opening whose parameters do not fit the asset type (the base asset pair) passes the storage reader once converted to plain: the old rule 3 and the parameter rule are both behind it', async () => {
			const r = await lockRun(s, 'asset');
			for (const i of [0, 1] as const) {
				const session = r.p.stores[i].loadFinalOpeningSession(r.p.id)!;
				const limits = (
					session as unknown as {
						updateLimits: {
							local: { maxAcceptedHtlcs: number };
							remote: { maxAcceptedHtlcs: number };
						};
					}
				).updateLimits;
				expect(
					[
						session.terms.localDustLimitSatoshis,
						session.terms.remoteDustLimitSatoshis,
						limits.local.maxAcceptedHtlcs,
						limits.remote.maxAcceptedHtlcs
					].some((v, k) => (k < 2 ? v !== 354 : v > 83)),
					'side ' + i + "'s opening parameters do not fit the to-asset rule"
				).to.equal(true);
			}
			await adoptBoth(r);
			for (const i of [0, 1] as const)
				expect(
					assetParentError(r.p.stores[i], r.p.id),
					'side ' + i + "'s storage reader passes the converted asset opening"
				).to.equal(undefined);
		});

		it('(expected green) a plain opening with parameters that do not fit is still refused by the parameter text', async () => {
			const p = await conversionPair(s, 'plain', {
				terms: { remoteDustLimitSatoshis: 546, maxAcceptedHtlcs: 83 }
			});
			for (const i of [0, 1] as const)
				expect(
					assetParentError(p.stores[i], p.id),
					'side ' + i + "'s storage reader"
				).to.equal(LOCK_5C1_TEXTS.parameters);
		});

		// The splice half flipped by #2151 Step 5c2a (section 3): a plain
		// record opens a plain splice session.
		it('a twice-converted channel: its restore check reads by type (flipped by #2151 Step 7), and its plain record opens a plain splice session', async () => {
			const r = await lockRun(s, 'plain');
			await adoptBoth(r);
			const { r2 } = await convertAgain(r, ' D4 second');
			await adoptBoth(r2);
			for (const i of [0, 1] as const) {
				expect(
					recordsOf(r2, i).length,
					'side ' + i + ' holds two records'
				).to.equal(2);
				expect(
					restoreRefusal(r2.p.stores[i], r2.p.id),
					'side ' + i + "'s restore check"
				).to.equal('ok');
				expect(
					outcome(() =>
						r2.p.stores[i].finalSpliceSession(r2.p.id, r2.p.roots[i])
					),
					'side ' + i + "'s splice session on the plain record"
				).to.equal('ok');
			}
		});
	});
});
