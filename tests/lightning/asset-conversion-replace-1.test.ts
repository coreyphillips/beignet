/**
 * #2241: a negotiated fee-only replacement of a released conversion
 * candidate, through two managers over a link, on the plain parent (a
 * conversion to an asset) and the asset parent (to bitcoin). Side G is the
 * quote giver and pays the funding fee.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	attemptState,
	lockBoth,
	lockSide,
	PAIRS,
	recordsOf,
	recordTxid
} from './helpers/conversion-lock';
import {
	feeOf,
	releasesOf,
	replaced,
	replaceOn,
	replacePair,
	REPLACE_FEERATE,
	runOf,
	signedRelease,
	statusOn
} from './helpers/conversion-replace';
import { settleLong } from './helpers/conversion-two-exits';

describe('A fee-only replacement of a conversion candidate (#2241)', function () {
	this.timeout(120_000);
	const s = scratch('conversion-replace-1');

	for (const kind of PAIRS) {
		describe('on the ' + kind + ' parent', () => {
			it('spends the same inputs for a higher fee, keeps every other output, and the status names both', async () => {
				const x = await replacePair(s, kind);
				const [first, second] = await replaced(x);
				const [a, b] = [signedRelease(first), signedRelease(second)];
				const inputs = (tx: typeof a): string[] =>
					tx.ins.map((i) => i.hash.toString('hex') + ':' + i.index).sort();
				expect(inputs(b)).to.deep.equal(inputs(a));
				expect(feeOf(second) > feeOf(first)).to.equal(true);
				// Only the payer's change moved.
				const kept = (r: typeof first): string[] =>
					r.funding
						.layoutOutputs!.filter(
							(o) => !(o.role === 'change' && !o.units.length)
						)
						.map((o) => JSON.stringify(o))
						.sort();
				expect(kept(second)).to.deep.equal(kept(first));
				for (const i of [x.G, x.K] as const) {
					const status = statusOn(x, i);
					expect(status.state).to.equal('funded');
					expect(status.candidateTxid).to.equal(second.candidate);
					expect(status.replacesTxid).to.equal(first.candidate);
					expect(status.attempt).to.equal(second.funding.attempt);
					expect(status).to.not.have.property('replacing');
				}
			});

			it('is adopted by both sides once it confirms, and the first candidate no longer counts', async () => {
				const x = await replacePair(s, kind);
				const [, second] = await replaced(x);
				const r = runOf(x, second);
				await adoptBoth(r);
				for (const i of [0, 1] as const) {
					expect(recordTxid(recordsOf(r, i).at(-1)!)).to.equal(
						second.candidate
					);
					expect(releasesOf(x, i)).to.deep.equal([]);
					expect(attemptState(x, i).last?.reason).to.equal(
						'Asset conversion adopted'
					);
					const status = statusOn(x, i);
					expect(status.state).to.equal('adopted');
					expect(status.candidateTxid).to.equal(second.candidate);
				}
			});

			it('gives way to the first candidate when that one confirms', async () => {
				const x = await replacePair(s, kind);
				const [first, second] = await replaced(x);
				const r = runOf(x, first);
				await adoptBoth(r);
				for (const i of [0, 1] as const) {
					expect(recordTxid(recordsOf(r, i).at(-1)!)).to.equal(first.candidate);
					expect(releasesOf(x, i)).to.deep.equal([]);
					const status = statusOn(x, i);
					expect(status.state).to.equal('adopted');
					expect(status.candidateTxid).to.equal(first.candidate);
					expect(
						x.p.managers[i].hasConversionLock(x.p.id, second.candidate)
					).to.equal(false);
				}
			});

			it('is refused once the candidate is in a block, and once its lock is on disk', async () => {
				const x = await replacePair(s, kind);
				const [first] = releasesOf(x, x.G);
				const r = runOf(x, first);
				expect(await lockSide(r, x.G)).to.equal('ok');
				expect((await replaceOn(x, x.G)).error).to.equal(
					'Asset conversion cannot be replaced once its lock is on disk'
				);
				await lockBoth(r);
				expect((await replaceOn(x, x.G)).error).to.equal(
					'This channel has no released asset conversion to replace'
				);
				expect(recordTxid(recordsOf(r, x.G).at(-1)!)).to.equal(first.candidate);
			});

			it("the peer declines one after its own lock, and the payer's first candidate stands", async () => {
				const x = await replacePair(s, kind);
				const [first] = releasesOf(x, x.G);
				const r = runOf(x, first);
				// Only the taker has seen the block; its splice_locked is held back.
				x.p.link.hold({ from: x.K, name: 'SPLICE_LOCKED' });
				expect(await lockSide(r, x.K)).to.equal('ok');
				const out = await replaceOn(x, x.G);
				expect(out.error, 'the terms leave').to.equal(undefined);
				await settleLong(x.p);
				for (const i of [x.G, x.K] as const)
					expect(releasesOf(x, i)).to.have.length(1);
				const status = statusOn(x, x.G);
				expect(status.state).to.equal('funded');
				expect(status.candidateTxid).to.equal(first.candidate);
				expect(status).to.not.have.property('replacing');
			});
		});
	}

	it('only the payer starts one, and only at a higher rate that also covers relay', async () => {
		const x = await replacePair(s, 'plain');
		expect((await replaceOn(x, x.K)).error).to.equal(
			"This side does not pay the conversion's funding fee, so only the peer can replace it"
		);
		expect((await replaceOn(x, x.G, { feeratePerKw: 1001 })).error).to.match(
			/^Asset conversion replacement feerate is below \d+ sat\/kw$/
		);
		expect((await replaceOn(x, x.G, { feeratePerKw: 100_001 })).error).to.equal(
			'Asset conversion replacement feerate is above the limit of 100000 sat/kw'
		);
		for (const i of [0, 1] as const) expect(releasesOf(x, i)).to.have.length(1);
	});

	it('a layout that moves anything but the payer change is refused, and the first candidate still confirms', async () => {
		const x = await replacePair(
			s,
			'asset',
			{},
			{
				spoil: (d) => ({
					...d,
					outputs: [
						...d.outputs.map((o) =>
							o.kind === 'withdrawal'
								? { ...o, valueSats: o.valueSats - 1n }
								: o
						)
					].map((o) =>
						o.kind === 'change' ? { ...o, valueSats: o.valueSats + 1n } : o
					)
				})
			}
		);
		await replaceOn(x, x.G);
		for (const i of [0, 1] as const) {
			expect(releasesOf(x, i)).to.have.length(1);
			expect(statusOn(x, i).state).to.equal('funded');
		}
		await adoptBoth(runOf(x, releasesOf(x, x.G)[0]));
	});

	it('can itself be replaced, each paying more than the last', async () => {
		const x = await replacePair(s, 'plain');
		await replaced(x, 2500);
		const out = await replaceOn(x, x.G, {
			feeratePerKw: REPLACE_FEERATE + 1000
		});
		expect(out.error).to.equal(undefined);
		const all = releasesOf(x, x.G);
		expect(all).to.have.length(3);
		expect(all[2].funding.replaces).to.equal(all[1].digest);
		expect(feeOf(all[2]) > feeOf(all[1])).to.equal(true);
		await adoptBoth(runOf(x, all[1]));
		for (const i of [0, 1] as const)
			expect(statusOn(x, i).candidateTxid).to.equal(all[1].candidate);
	});
});
