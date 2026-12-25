/**
 * What a start hands to the chain backend of a plain channel with a splice
 * (#2172): the opening's funding and the splice's until the splice is adopted,
 * and neither after it, unless the chain has lost the opening.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { scratch } from './helpers/channel-type-pairs';
import { fundingPair } from './helpers/conversion-funding';
import { PAIR_HEIGHT, STUB_COIN } from './helpers/conversion-managers';
import {
	fundEraSplice,
	settleLong,
	splicedPlainPair
} from './helpers/conversion-lock';
import { TwoExitBackend, type IExitPair } from './helpers/conversion-two-exits';

describe('The fundings a start broadcasts again (#2172)', function () {
	this.timeout(180000);
	const s = scratch('final-splice-restart-broadcast-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	async function startSends(p: IExitPair['p']): Promise<string[]> {
		await p.restart(0);
		const mark = p.broadcasts[0].length;
		p.managers[0].restoreFinalOpeningBroadcasts();
		await settleLong(p);
		return p.broadcasts[0]
			.slice(mark)
			.map((raw) => Transaction.fromBuffer(raw).getId());
	}

	it('sends the opening and a pending splice', async () => {
		const p = await fundingPair(s, 'plain');
		const child = await fundEraSplice({ p }, 'pending');
		expect(await startSends(p)).to.have.members([p.fundingTxid, child.txid]);
	});

	it('sends neither once the splice is adopted', async () => {
		const { p, child, opening } = await splicedPlainPair(s);
		const sent = await startSends(p);
		expect(sent).to.not.include(opening);
		expect(sent).to.not.include(child.getId());
	});

	it('sends the opening of an adopted splice once the chain lists neither, and closes on it', async () => {
		const { p, child, childIndex, opening } = await splicedPlainPair(s);
		await p.restart(0);
		const manager = p.managers[0];
		const { fundingTxHex, fundingOutputIndex } = p.stores[0].loadFinalOpening(
			p.id
		)!;
		const parent = Transaction.fromHex(fundingTxHex);
		const { script, value } = parent.outs[fundingOutputIndex];
		const parentHash = computeScriptHash(script);
		const backend = new TwoExitBackend();
		backend.setTransaction(parent);
		backend.setTransaction(child);
		const rows = [
			{ txid: opening, height: PAIR_HEIGHT - 20 },
			{ txid: child.getId(), height: PAIR_HEIGHT - 10 }
		];
		backend.setHistory(parentHash, rows);
		backend.setHistory(computeScriptHash(child.outs[childIndex].script), rows);
		const watcher = new ChainWatcher({ backend, channelManager: manager });
		// As the node wires it.
		manager.on('watch:final-opening', (...args) => {
			void watcher.watchFinalFundingOutput(...args);
		});
		const mark = p.broadcasts[0].length;
		const sent = (): string[] =>
			p.broadcasts[0]
				.slice(mark)
				.map((raw) => Transaction.fromBuffer(raw).getId());
		const block = async (height: number): Promise<void> => {
			backend.newBlock(height);
			await settleLong(p);
		};
		try {
			await watcher.start();
			await block(PAIR_HEIGHT);
			manager.restoreFinalOpeningBroadcasts();
			await settleLong(p);
			expect(sent(), 'both in the chain').to.not.include(opening);
			// An empty reply to the block before comes once a new tip lists both.
			const lookup = backend.getScriptHashHistory.bind(backend);
			const late: (() => void)[] = [];
			backend.getScriptHashHistory = (hash): ReturnType<typeof lookup> =>
				hash === parentHash
					? new Promise((done) => late.push(() => done([])))
					: lookup(hash);
			await block(PAIR_HEIGHT + 1);
			expect(late).to.not.have.length(0);
			backend.getScriptHashHistory = lookup;
			backend.newBlock(PAIR_HEIGHT + 2);
			for (const reply of late) reply();
			await settleLong(p);
			expect(sent(), 'a reply from before the tip').to.not.include(opening);
			backend.setHistory(parentHash, []);
			backend.setHistory(computeScriptHash(child.outs[childIndex].script), []);
			await block(PAIR_HEIGHT + 3);
			await block(PAIR_HEIGHT + 4);
			expect(sent().filter((txid) => txid === opening)).to.have.length(1);
			const height = PAIR_HEIGHT + 5;
			backend.setHistory(parentHash, [{ txid: opening, height }]);
			backend.coins.set(parentHash, [
				{
					txid: opening,
					outputIndex: fundingOutputIndex,
					valueSat: value,
					height
				}
			]);
			await block(height);
			const closed = p.broadcasts[0].length;
			expect(manager.forceClose(p.channelId, Buffer.alloc(0)).ok).to.equal(
				true
			);
			const exit = Transaction.fromBuffer(p.broadcasts[0][closed]);
			expect(exit.ins[0].hash.equals(parent.getHash())).to.equal(true);
		} finally {
			watcher.stop();
		}
	});
});
