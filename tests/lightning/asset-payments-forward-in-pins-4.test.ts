/**
 * #2187 Step 5b1: the diff review's pin on a forward from C over the
 * profile through B toward the stand-in plain final lane G
 * (helpers/asset-payments-forward.ts, `outLane`).
 *
 * - N26 (section 7): with the forward's row gone (a guardian restore keeps
 *   links and preimages, not rows) or the rows unread, D's fulfil still
 *   settles C, and B writes no history row, emits no htlc:forwarded and
 *   logs no forwarded line: never an ordinary forward at C's carrier.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { profileForwardWorld } from './helpers/asset-payments-forward';

interface IRowsStub {
	delete(id: string): void;
	isLoaded(): boolean;
	load(): void;
}

describe('Routed asset payments: forwards in over a channel of the private splice profile, the diff review pin (#2187 Step 5b1, N26)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-pins-4-');
	afterEach(() => s.release());

	for (const how of ['the row gone', 'the rows unread'] as const)
		it(`N26 (section 7, ${how}). D fulfils G: C fulfilled once, the link gone, no history row, no htlc:forwarded and no forwarded log`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, {
					generation: 5,
					outLane: true
				});
				const preimage = preimageOf(97);
				const out = w.outLane.next;
				const add = w.cAdd({ scid: w.outLane.alias, preimage });
				await w.settle();
				expect(w.outLane.offered.has(out), 'G offered').to.equal(true);
				expect(w.links().length).to.equal(1);
				const rows = (w.B.node as unknown as { assetForwardRows: IRowsStub })
					.assetForwardRows;
				if (how === 'the row gone')
					rows.delete(`${w.p.channelId.toString('hex')}:${add.id}`);
				else {
					rows.isLoaded = (): boolean => false;
					rows.load = (): void => {
						throw new Error('store busy');
					};
				}
				const forwarded: unknown[] = [];
				w.B.node.on('htlc:forwarded', (e: unknown) => forwarded.push(e));
				w.outLane.fulfil(out, preimage);
				await w.settle();
				expect(w.cFulfilled.length).to.equal(1);
				expect(w.links()).to.deep.equal([]);
				expect(w.history()).to.deep.equal([]);
				expect(forwarded).to.deep.equal([]);
				expect(w.logs.filter((l) => l.action === 'forwarded')).to.deep.equal(
					[]
				);
				w.close();
			});
		});
});
