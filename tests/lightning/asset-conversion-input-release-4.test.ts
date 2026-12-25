/**
 * #2308: a reservation the device never bound is not read as a binding.
 * Since #2308 a conversion's reservation is on disk before the device
 * binds its inputs, so a bind the device refuses leaves a `funding-reserved`
 * row whose inputs this conversion never bound. A giver with two channels
 * to one peer:
 * - R10: the first channel's reverted conversion lost its release, so the
 *   coin is still bound to that channel's family; the other channel's
 *   conversion reserves the coin, the device refuses the bind, and its drop
 *   records its own release and leaves the coin bound to the first
 *   channel's family. The next start frees the coin, and the other
 *   channel's next conversion reaches its release.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { conversionEvents } from './helpers/conversion-signing';
import {
	bindProbe,
	convert,
	deviceOf,
	deviceRelease,
	giverCoin,
	oneCoin,
	parentOf,
	releaseSlots,
	revertByTakerCancel,
	TRANSCRIPT_CHANGED,
	twoChannelCancelPair,
	walletFamily
} from './helpers/conversion-input-release';

const REFUSED = 'throws: ' + TRANSCRIPT_CHANGED;

describe('Asset conversion input release 4 (#2308: a reservation the device never bound)', function () {
	this.timeout(150000);
	const s = scratch('conversion-input-release-4-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	it("R10. the device refuses the other channel's bind after its reservation: the drop's release leaves the coin bound to the first channel's family, and the next start frees it", async () => {
		const x = await twoChannelCancelPair(s);
		const { p, G } = x;
		const extra = p.extra!.id;
		deviceRelease(p.stores[G]);
		const lost = sinon
			.stub(
				deviceOf(p.stores[G]) as unknown as {
					releaseFundingInputs(): boolean;
				},
				'releaseFundingInputs'
			)
			.throws(new Error('the device write is lost'));
		await revertByTakerCancel(x);
		lost.restore();
		const first = walletFamily(p.id, parentOf(p.stores[G], p.id));
		const other = walletFamily(extra, parentOf(p.stores[G], extra));
		oneCoin(p);
		const refused = await convert(p, G, extra, 0x68);
		expect(refused.aborts, 'the device refuses the bind').to.deep.equal([
			TRANSCRIPT_CHANGED
		]);
		expect(
			refused.kinds.slice(0, 3),
			'reserved before the refused bind, then dropped'
		).to.deep.equal([
			'conversion-exits',
			'funding-reserved',
			'conversion-dropped'
		]);
		expect(
			releaseSlots(p.stores[G]),
			"the drop records the other channel's release alone"
		).to.have.length(1);
		expect(
			bindProbe(p.stores[G], giverCoin(), other),
			'the coin is not freed by a release of a family that never bound it'
		).to.equal(REFUSED);
		expect(
			bindProbe(p.stores[G], giverCoin(), first),
			"the coin keeps the first channel's family"
		).to.equal('binds');
		p.crash(G, { reopen: true });
		await p.reconnect();
		expect(
			releaseSlots(p.stores[G]),
			"the next start records the first channel's release"
		).to.have.length(2);
		const next = await convert(p, G, extra, 0x69);
		expect(
			next.aborts,
			'the giver is not withdrawn with "' + TRANSCRIPT_CHANGED + '"'
		).to.deep.equal([]);
		expect(next.kinds, 'the other channel reaches its release').to.include(
			'conversion-released'
		);
		expect(
			conversionEvents(p.stores[G], extra).filter(
				(e): boolean => e.kind === 'funding-reserved'
			),
			'two reservations on the other channel'
		).to.have.length(2);
	});
});
