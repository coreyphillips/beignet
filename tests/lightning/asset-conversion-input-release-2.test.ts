/**
 * #2308: the release of an ended conversion's wallet inputs never loosens
 * a later binding. A giver with two channels to one peer, whose to-asset
 * conversion on the first channel is reverted (the taker's cancel 6 deep):
 * - R3: a second attempt on the same channel and parent spends the same
 *   coin and is live; a restart and a repeat of the first attempt's
 *   release leave the coin bound to it;
 * - R4: the first attempt's release was lost, the second attempt holds the
 *   coin, and the start pass releases the first attempt without freeing
 *   it;
 * - R5: the revert is on disk and the device's release is lost (a crash
 *   between the two): the coin stays bound, and the next start releases
 *   it before anything else can bind;
 * - R6: only the ended attempt's own inputs are released, never another
 *   slot of its family, nor an opening's.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { randomBytes } from 'crypto';
import { scratch } from './helpers/channel-type-pairs';
import { revertCallsOf } from './helpers/conversion-revert';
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
	startPass,
	TRANSCRIPT_CHANGED,
	twoChannelCancelPair,
	walletFamily
} from './helpers/conversion-input-release';
import type { ICancelPair } from './helpers/conversion-cancel';

const REFUSED = 'throws: ' + TRANSCRIPT_CHANGED;

/** The family of the pair's other channel, at its live parent. */
const extraFamily = (x: ICancelPair): string =>
	walletFamily(x.p.extra!.id, parentOf(x.p.stores[x.G], x.p.extra!.id));

/** The giver's device loses every release from now on, until restored. */
function loseReleases(x: ICancelPair): sinon.SinonStub {
	deviceRelease(x.p.stores[x.G]);
	return sinon
		.stub(
			deviceOf(x.p.stores[x.G]) as unknown as {
				releaseFundingInputs(): boolean;
			},
			'releaseFundingInputs'
		)
		.throws(new Error('the device write is lost'));
}

describe('Asset conversion input release 2 (#2308: a release never undoes a later binding)', function () {
	this.timeout(150000);
	const s = scratch('conversion-input-release-2-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	it("R3. attempt 1 reverted, attempt 2 on the same channel and parent live with the same coin: a restart and a repeat of attempt 1's release leave the coin bound to attempt 2", async () => {
		const x = await twoChannelCancelPair(s);
		const { p, G } = x;
		await revertByTakerCancel(x);
		const released = releaseSlots(p.stores[G]);
		oneCoin(p);
		const again = await convert(p, G, p.id, 0x64);
		expect(again.aborts, 'fixture: attempt 2 goes').to.deep.equal([]);
		expect(again.kinds, 'fixture: attempt 2 is released').to.include(
			'conversion-released'
		);
		await p.restart(G);
		startPass(p.stores[G])();
		expect(released, 'attempt 1 was released once').to.have.length(1);
		const family = walletFamily(p.id, parentOf(p.stores[G], p.id));
		expect(
			deviceRelease(p.stores[G])(
				released[0].slice('wallet-release/'.length),
				[giverCoin()],
				family
			),
			"a repeat of attempt 1's release"
		).to.equal(false);
		expect(
			releaseSlots(p.stores[G]),
			'attempt 1 has one release, attempt 2 none'
		).to.deep.equal(released);
		expect(
			bindProbe(p.stores[G], giverCoin(), extraFamily(x)),
			'the other channel is still refused the coin'
		).to.equal(REFUSED);
		expect(
			bindProbe(p.stores[G], giverCoin(), family),
			"the coin keeps attempt 2's family"
		).to.equal('binds');
		expect(
			p.stores[G].loadFinalSpliceWalletOutpoints().has(giverCoin()),
			'attempt 2 holds the coin'
		).to.equal(true);
	});

	it("R4. attempt 1's release was lost and attempt 2 on the same channel holds the coin: the start pass records attempt 1's release and leaves the coin bound", async () => {
		const x = await twoChannelCancelPair(s);
		const { p, G } = x;
		const lost = loseReleases(x);
		await revertByTakerCancel(x);
		expect(lost.called, 'fixture: the revert asked the device').to.equal(true);
		expect(
			revertCallsOf(x, G),
			'the revert goes on: the host hears it once'
		).to.have.length(1);
		lost.restore();
		expect(releaseSlots(p.stores[G]), 'nothing released').to.deep.equal([]);
		oneCoin(p);
		const again = await convert(p, G, p.id, 0x65);
		expect(again.kinds, 'fixture: attempt 2 is released').to.include(
			'conversion-released'
		);
		await p.restart(G);
		expect(
			releaseSlots(p.stores[G]),
			"the start pass records attempt 1's release"
		).to.have.length(1);
		expect(
			bindProbe(p.stores[G], giverCoin(), extraFamily(x)),
			'the other channel is still refused the coin'
		).to.equal(REFUSED);
	});

	it('R5. the revert on disk and the release lost (a crash between them): the coin stays bound, and the next start releases it before the other channel converts', async () => {
		const x = await twoChannelCancelPair(s);
		const { p, G } = x;
		const lost = loseReleases(x);
		await revertByTakerCancel(x);
		lost.restore();
		expect(releaseSlots(p.stores[G]), 'nothing released').to.deep.equal([]);
		expect(
			bindProbe(p.stores[G], giverCoin(), extraFamily(x)),
			'the coin stays bound until the next start'
		).to.equal(REFUSED);
		p.crash(G, { reopen: true });
		await p.reconnect();
		expect(
			releaseSlots(p.stores[G]),
			'the next start released it'
		).to.have.length(1);
		oneCoin(p);
		const next = await convert(p, G, p.extra!.id, 0x66);
		expect(
			next.aborts,
			'the giver is not withdrawn with "' + TRANSCRIPT_CHANGED + '"'
		).to.deep.equal([]);
		expect(next.kinds, 'the other channel reaches its release').to.include(
			'conversion-released'
		);
	});

	it("R6. only the ended attempt's own coin is released: a plain splice's input of the same channel and parent and an opening's input stay bound through the release and the start pass", async () => {
		const x = await twoChannelCancelPair(s);
		const { p, G } = x;
		const store = p.stores[G];
		const family = walletFamily(p.id, parentOf(store, p.id));
		const splice = randomBytes(32).toString('hex') + ':0';
		const opening = randomBytes(32).toString('hex') + ':1';
		const openingTranscript = randomBytes(32).toString('hex');
		deviceOf(store).bindFundingInputs([splice], family);
		deviceOf(store).bindFundingInputs([opening], openingTranscript);
		await revertByTakerCancel(x);
		await p.restart(G);
		expect(
			bindProbe(store, giverCoin()),
			"the reverted conversion's coin is released"
		).to.equal('binds');
		startPass(store)();
		for (const [what, outpoint] of [
			['the splice input', splice],
			['the opening input', opening]
		] as const)
			expect(
				bindProbe(store, outpoint),
				what + ' refuses another family'
			).to.equal(REFUSED);
		expect(
			bindProbe(store, splice, family),
			'the splice keeps its family'
		).to.equal('binds');
		expect(
			bindProbe(store, opening, openingTranscript),
			'the opening keeps its transcript'
		).to.equal('binds');
	});
});
