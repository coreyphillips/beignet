/**
 * A cooperative close that a restart cuts, of a channel that was opened with
 * an asset and switched to bitcoin. Its depth is that of the switch's funding,
 * and its channel_reestablish waits for it even before its first payment.
 */
import { payments } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { adoptBoth, lockRun, setEraProvider } from './helpers/conversion-lock';
import { conversionInit } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { connectBeforeDepth } from './helpers/final-rates';

const CLOSE = ['SHUTDOWN', 'CLOSING_COMPLETE', 'CLOSING_SIG'];
const SCRIPTS = [0x11, 0x22].map(
	(byte): Buffer => payments.p2wpkh({ hash: Buffer.alloc(20, byte) }).output!
);

describe('A cooperative close of a switched channel that a restart cuts', function () {
	this.timeout(60_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-close-switched-');
	});
	afterEach((): void => s.release());

	for (const side of [0, 1] as const)
		for (const name of CLOSE)
			for (const from of [0, 1] as const)
				it(`ends when side ${side} restarts while the ${name} of side ${from} is on its way`, async () => {
					const r = await lockRun(s, 'asset');
					await adoptBoth(r);
					const { p } = r;
					setEraProvider(p);
					for (const i of [0, 1])
						p.managers[i].setMonitorDestinationScript(SCRIPTS[i]);
					p.link.cutAt({ from, name });
					expect(
						p.managers[0].initiateShutdown(p.channelId, SCRIPTS[0])
					).to.have.property('ok', true);
					await p.settle();
					expect(p.link.connected).to.equal(false);

					p.link.clearRules();
					p.crash(side, { reopen: true });
					setEraProvider(p);
					const manager = p.managers[side];
					manager.setMonitorDestinationScript(SCRIPTS[side]);
					manager.handleNewBlock(r.chain.tipHeight);
					manager.restoreFinalOpeningBroadcasts();
					const before = p.link.sent.length;
					await connectBeforeDepth(p);
					manager.observeFinalFunding(p.id, r.cand, r.height, false);
					manager.handleFundingConfirmed(p.channelId, r.cand as never);
					await settleLong(p);

					const [a, b] = p.stores.map(
						(store) => store.loadFinalSimpleClose(p.id)!
					);
					for (const state of [a, b]) {
						expect(state.localTransaction).to.be.a('string');
						expect(state.peerTransaction).to.be.a('string');
					}
					expect(a.localTransaction).to.equal(b.peerTransaction);
					expect(b.localTransaction).to.equal(a.peerTransaction);
					expect(p.errors).to.deep.equal([[], []]);
					const sent = p.link.sent
						.slice(before)
						.filter((m) => m.name !== 'CLOSING_SIG' && CLOSE.includes(m.name))
						.map((m) => m.from + ':' + m.name);
					expect(sent).to.deep.equal([...new Set(sent)]);
				});
});
