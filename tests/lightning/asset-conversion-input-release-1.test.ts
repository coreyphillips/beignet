/**
 * #2308: an ended conversion's own wallet inputs go back to the giver's
 * device. A giver with two channels to one peer: its to-asset conversion
 * on the first channel ends, by a revert after a cancel 6 deep or by a
 * drop after its inputs were bound, and its next conversion, on the other
 * channel, spends the same coin and reaches its release. On the base the
 * device keeps the coin bound to the first channel's family for good, so
 * that conversion is withdrawn with "Opening signer transcript changed".
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { conversionEvents } from './helpers/conversion-signing';
import {
	FUNDING_TEXTS as F,
	fundingPair,
	giverSide
} from './helpers/conversion-funding';
import {
	anyChannelTerms,
	bindProbe,
	convert,
	giverCoin,
	oneCoin,
	releaseSlots,
	revertByTakerCancel,
	TRANSCRIPT_CHANGED,
	twoChannelCancelPair
} from './helpers/conversion-input-release';

describe('Asset conversion input release 1 (#2308: the giver spends the coin again with another channel)', function () {
	this.timeout(150000);
	const s = scratch('conversion-input-release-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	it("R1. a reverted to-asset conversion (the taker's cancel 6 deep): the giver's next conversion with the other channel spends the same coin and reaches its release", async () => {
		const x = await twoChannelCancelPair(s);
		const { p, G } = x;
		await revertByTakerCancel(x);
		oneCoin(p);
		const next = await convert(p, G, p.extra!.id, 0x61);
		expect(
			next.aborts,
			'the giver is not withdrawn with "' + TRANSCRIPT_CHANGED + '"'
		).to.deep.equal([]);
		expect(next.kinds, 'the other channel reaches its release').to.include(
			'conversion-released'
		);
		expect(
			releaseSlots(p.stores[G]),
			'the giver released the reverted conversion once'
		).to.have.length(1);
		expect(
			p.stores[G].loadFinalSpliceWalletOutpoints().has(giverCoin()),
			'the engine holds the coin for the new conversion'
		).to.equal(true);
		expect(
			bindProbe(p.stores[G], giverCoin()),
			'the device binds the coin to the new conversion alone'
		).to.equal('throws: ' + TRANSCRIPT_CHANGED);
	});

	it("R2. a conversion dropped after its inputs were bound (the giver's host declines to sign): the same coin then funds the other channel's conversion", async () => {
		const p = await fundingPair(s, 'plain', { extraChannel: true });
		const G = giverSide(p);
		anyChannelTerms(p);
		p.hosts[G].fundingSigner = 'decline';
		const first = await convert(p, G, p.id, 0x62);
		expect(first.aborts, 'fixture: the giver declines').to.deep.equal([
			F.signFunding
		]);
		expect(
			first.kinds.slice(0, 3),
			'fixture: reserved, then dropped'
		).to.deep.equal([
			'conversion-exits',
			'funding-reserved',
			'conversion-dropped'
		]);
		p.hosts[G].fundingSigner = 'sign';
		const next = await convert(p, G, p.extra!.id, 0x63);
		expect(
			next.aborts,
			'the giver is not withdrawn with "' + TRANSCRIPT_CHANGED + '"'
		).to.deep.equal([]);
		expect(next.kinds, 'the other channel reaches its release').to.include(
			'conversion-released'
		);
		expect(
			releaseSlots(p.stores[G]),
			'the giver released the dropped conversion once'
		).to.have.length(1);
		expect(
			conversionEvents(p.stores[G], p.id).map((e): string => e.kind),
			'the first channel keeps its drop, and its host was told'
		).to.deep.equal([
			'conversion-exits',
			'funding-reserved',
			'conversion-dropped',
			'conversion-told'
		]);
	});
});
