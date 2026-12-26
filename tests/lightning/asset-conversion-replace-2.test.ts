/**
 * #2241: a replacement the two sides do not finish together. A restart with
 * both candidates released, a taker's signatures that never arrive, and a
 * link that drops before either side signed.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	PAIRS,
	recordsOf,
	recordTxid
} from './helpers/conversion-lock';
import {
	releasesOf,
	replaced,
	replaceOn,
	replacePair,
	runOf,
	statusOn
} from './helpers/conversion-replace';
import { settleLong } from './helpers/conversion-two-exits';

describe('A conversion replacement cut short (#2241)', function () {
	this.timeout(120_000);
	const s = scratch('conversion-replace-2');

	for (const kind of PAIRS) {
		describe('on the ' + kind + ' parent', () => {
			for (const which of [0, 1] as const)
				it(
					'after both restart, either candidate still confirms: the ' +
						(which ? 'second' : 'first'),
					async () => {
						const x = await replacePair(s, kind);
						const both = await replaced(x);
						x.p.disconnect();
						for (const i of [0, 1] as const) await x.p.restart(i);
						await x.p.reconnect();
						await settleLong(x.p);
						for (const i of [0, 1] as const) {
							expect(releasesOf(x, i)).to.have.length(2);
							const status = statusOn(x, i);
							expect(status.candidateTxid).to.equal(both[1].candidate);
							expect(status.replacesTxid).to.equal(both[0].candidate);
						}
						const r = runOf(x, both[which]);
						await adoptBoth(r);
						for (const i of [0, 1] as const) {
							expect(recordTxid(recordsOf(r, i).at(-1)!)).to.equal(
								both[which].candidate
							);
							expect(releasesOf(x, i)).to.deep.equal([]);
						}
					}
				);

			it("completes on the reconnect when the taker's signatures were lost", async () => {
				const x = await replacePair(s, kind);
				x.p.link.drop({ from: x.K, name: 'TX_SIGNATURES' });
				expect((await replaceOn(x, x.G)).error).to.equal(undefined);
				const [first, second] = releasesOf(x, x.G);
				expect(second.funding.replaces).to.equal(first.digest);
				expect(second.funded, 'not signed here yet').to.equal(undefined);
				x.p.disconnect();
				x.p.link.clearRules();
				await x.p.reconnect();
				await settleLong(x.p);
				expect(releasesOf(x, x.G)[1].funded).to.be.a('string');
				await adoptBoth(runOf(x, second));
			});

			it('a link lost before either side signed leaves the first candidate, and a new replacement can start', async () => {
				const x = await replacePair(s, kind);
				x.p.link.drop({ from: x.K, name: 'COMMITMENT_SIGNED' });
				expect((await replaceOn(x, x.G)).error).to.equal(undefined);
				for (const i of [0, 1] as const)
					expect(releasesOf(x, i)).to.have.length(1);
				x.p.disconnect();
				x.p.link.clearRules();
				await x.p.reconnect();
				await settleLong(x.p);
				for (const i of [0, 1] as const) {
					expect(statusOn(x, i).state).to.equal('funded');
					expect(statusOn(x, i)).to.not.have.property('replacing');
				}
				const both = await replaced(x);
				await adoptBoth(runOf(x, both[1]));
			});
		});
	}
});
