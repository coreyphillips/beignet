/**
 * A funding scan while the requested exit cannot be selected (#2293). The
 * opening still reads, so the output's depth is recorded and confirmed on that
 * scan, and the exit's failure is reported on its own.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { scratch } from './helpers/channel-type-pairs';
import { conversionPair, PAIR_HEIGHT } from './helpers/conversion-managers';
import { TwoExitBackend } from './helpers/conversion-two-exits';

const FAILED = 'simulated exit read failure';

describe('Funding confirmation with an unreadable exit (#2293)', function () {
	this.timeout(60000);
	const s = scratch('final-funding-unreadable-exit-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of ['plain', 'asset'] as const)
		for (const peer of kind === 'plain'
			? ['away', 'connected']
			: ['away', 'connected', 'connected after a round'])
			it(`confirms the ${kind} opening on the first scan at depth, the peer ${peer}`, async () => {
				// After a round no channel_ready is due, so the depth resumes updates.
				const resumes = peer === 'connected after a round';
				const p = await conversionPair(s, kind, {
					skipDepth: true,
					connect: peer !== 'away',
					rounds: resumes ? 1 : 0
				});
				const [store] = p.stores;
				const [manager] = p.managers;
				if (resumes) {
					// Imported ahead of the scan, so the scan itself sets the depth.
					manager.observeAssetOpeningAnchor(p.id, true, undefined, PAIR_HEIGHT);
					await p.settle();
				}
				manager.restoreFinalOpeningBroadcasts();
				expect(store.finalOpeningExitRequested(p.id)).to.equal(false);
				store.requestFinalOpeningExit(p.id);
				sinon
					.stub(
						store as unknown as { selectedFinalExit(): string },
						'selectedFinalExit'
					)
					.throws(new Error(FAILED));
				expect(() => store.loadFinalDaemonOpening(p.id)).to.throw(FAILED);
				expect(store.finalOpeningExitRequested(p.id)).to.equal(true);

				const { fundingTxHex, fundingOutputIndex: outputIndex } =
					store.loadFinalOpening(p.id)!;
				const tx = Transaction.fromHex(fundingTxHex);
				const txid = tx.getId();
				const { script, value } = tx.outs[outputIndex];
				const hash = computeScriptHash(script);
				const backend = new TwoExitBackend();
				backend.setTransaction(tx);
				backend.setHistory(hash, [{ txid, height: PAIR_HEIGHT }]);
				backend.coins.set(hash, [
					{ txid, outputIndex, valueSat: value, height: PAIR_HEIGHT }
				]);
				const watcher = new ChainWatcher({ backend, channelManager: manager });
				const confirmed: string[] = [],
					errors: string[] = [];
				watcher.on('funding:confirmed', (_id: Buffer, funding: string) =>
					confirmed.push(funding)
				);
				watcher.on('error', (error: Error) => errors.push(error.message));
				p.errors[0].length = 0;
				const sent = p.link.sent.length;
				try {
					await watcher.start();
					backend.newBlock(PAIR_HEIGHT + 2);
					await watcher.watchFinalFundingOutput(
						p.channelId,
						txid,
						outputIndex,
						3,
						script,
						value
					);
					expect(confirmed).to.deep.equal([txid]);
					await p.settle();
					expect(errors).to.deep.equal([]);
					expect(p.errors[0]).to.deep.equal(['Exit switch failed: ' + FAILED]);
					// A closing channel sends no channel_ready.
					expect(p.link.sent.slice(sent)).to.deep.equal([]);
				} finally {
					watcher.stop();
				}
			});
});
