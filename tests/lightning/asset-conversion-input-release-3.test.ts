/**
 * #2308: the other two ends of a released conversion release its coin too,
 * and the signer reserves before it binds.
 * - R7: the reservation is on disk when the device binds the giver's coin,
 *   so a refused reservation leaves nothing bound;
 * - R8: a close of the parent 6 deep ends the giver's released to-asset
 *   conversion on one channel (`conversion-parent-closed`, cause
 *   `parent-close`): its bitcoin coin then funds its conversion with the
 *   other channel;
 * - R9: after an adoption a reorganisation undid, a conflict 6 deep makes
 *   the conversion stuck (`conversion-stuck`): its coin goes back too.
 * On the base the device keeps each coin bound for good, and binds it
 * before the reservation.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { abortsFrom, conversionEvents } from './helpers/conversion-signing';
import {
	fundingPair,
	giverSide,
	startFunding
} from './helpers/conversion-funding';
import { cancelPair, reservedOutpoints } from './helpers/conversion-cancel';
import { revertCallsOf, revertCtxOf } from './helpers/conversion-revert';
import { exitOn } from './helpers/conversion-two-exits';
import {
	closeLadder,
	parentClosedRows,
	stuckConflict,
	stuckRun,
	writeStuck
} from './helpers/conversion-stuck';
import {
	anyChannelTerms,
	bindProbe,
	convert,
	deviceOf,
	giverCoin,
	TRANSCRIPT_CHANGED
} from './helpers/conversion-input-release';

const REFUSED = 'throws: ' + TRANSCRIPT_CHANGED;

describe('Asset conversion input release 3 (#2308: the parent close, the stuck row and the order of the reservation)', function () {
	this.timeout(150000);
	const s = scratch('conversion-input-release-3-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	it("R7a. the giver's reservation is on disk when its device binds the coin", async () => {
		const p = await fundingPair(s, 'plain');
		const G = giverSide(p);
		const device = deviceOf(p.stores[G]);
		const bind = device.bindFundingInputs.bind(device);
		const seen: string[][] = [];
		sinon
			.stub(device, 'bindFundingInputs')
			.callsFake((outpoints: readonly string[], transcript: string): void => {
				seen.push(
					conversionEvents(p.stores[G], p.id).map((e): string => e.kind)
				);
				bind(outpoints, transcript);
			});
		await startFunding(p, 0);
		expect(seen, 'one bind').to.have.length(1);
		expect(seen[0], 'the scope at the bind').to.deep.equal([
			'conversion-exits',
			'funding-reserved'
		]);
		expect(
			conversionEvents(p.stores[G], p.id).map((e): string => e.kind),
			'fixture: released'
		).to.include('conversion-released');
	});

	it('R7b. a refused reservation leaves the coin unbound', async () => {
		const p = await fundingPair(s, 'plain');
		const G = giverSide(p);
		const refused = 'the reservation is refused';
		sinon
			.stub(p.stores[G], 'reserveFinalConversionFunding')
			.throws(new Error(refused));
		const mark = p.link.sent.length;
		await startFunding(p, 0);
		expect(abortsFrom(p, G, mark), 'fixture: the giver ends').to.deep.equal([
			refused
		]);
		expect(
			conversionEvents(p.stores[G], p.id).map((e): string => e.kind),
			'fixture: nothing reserved'
		).to.not.include('funding-reserved');
		expect(
			bindProbe(p.stores[G], giverCoin()),
			'the device never bound the coin'
		).to.equal('binds');
	});

	it("R8. a close of the parent 6 deep ends the released to-asset conversion (cause parent-close): the giver's bitcoin coin then funds its conversion with the other channel", async () => {
		const x = await cancelPair(s, 'plain', { extraChannel: true });
		const { p, G } = x;
		anyChannelTerms(p);
		const store = p.stores[G];
		expect(
			reservedOutpoints(x, G),
			"fixture: the giver's one input is its bitcoin coin"
		).to.deep.equal([giverCoin()]);
		expect(
			bindProbe(store, giverCoin()),
			'fixture: bound while released'
		).to.equal(REFUSED);
		const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
		await closeLadder(x, close, PAIR_HEIGHT + 11, [1, 6]);
		expect(parentClosedRows(x, G), "fixture: the giver's row").to.have.length(
			1
		);
		expect(
			revertCallsOf(x, G).map((c): unknown => revertCtxOf(c, true).cause),
			'fixture: the host hears the parent close'
		).to.deep.equal(['parent-close']);
		expect(
			store.loadFinalSpliceWalletOutpoints().has(giverCoin()),
			'fixture: the engine holds the coin no more'
		).to.equal(false);
		const next = await convert(p, G, p.extra!.id, 0x67);
		expect(
			next.aborts,
			'the giver is not withdrawn with "' + TRANSCRIPT_CHANGED + '"'
		).to.deep.equal([]);
		expect(next.kinds, 'the other channel reaches its release').to.include(
			'conversion-released'
		);
	});

	it("R9. a conflict 6 deep after an undone adoption makes the conversion stuck: the giver's coin goes back to its device", async () => {
		const r = await stuckRun(s, 'plain');
		const store = r.p.stores[r.G];
		expect(
			bindProbe(store, giverCoin()),
			'fixture: bound while adopted'
		).to.equal(REFUSED);
		const c = stuckConflict(r);
		expect(
			writeStuck(r, r.G, {
				txid: c.tx.getId(),
				inputIndex: c.index,
				height: c.height
			}),
			'fixture: the row'
		).to.equal('ok: true');
		expect(
			store.loadFinalSpliceWalletOutpoints().has(giverCoin()),
			'fixture: the engine holds it no more'
		).to.equal(false);
		expect(
			bindProbe(store, giverCoin()),
			'the device binds it to another family'
		).to.equal('binds');
	});
});
