/**
 * A funding scan while the requested exit cannot be selected (#2293). The
 * opening still reads, so the output's depth is recorded and confirmed on that
 * scan, and the exit's failure is reported on its own. So too at a chain
 * start (#2349): the opening's watch is registered without its exit, which
 * the first scan that selects it sends (#2362). A close mined meanwhile is
 * reported and claimed on the scan that finds it (#2363).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch } from './helpers/channel-type-pairs';
import {
	conversionPair,
	PAIR_HEIGHT,
	type IConversionPair
} from './helpers/conversion-managers';
import { claimBytes } from './helpers/channel-type-record';
import {
	candidateTx,
	dispatcher,
	exitOn,
	parentTx,
	releasedPair,
	spendWatch,
	TwoExitBackend,
	watchOf
} from './helpers/conversion-two-exits';

const FAILED = 'simulated exit read failure';

function failSelection(store: SqliteStorage): sinon.SinonStub {
	return sinon
		.stub(
			store as unknown as { selectedFinalExit(): string },
			'selectedFinalExit'
		)
		.throws(new Error(FAILED));
}

/** The opening's funding output, and a backend where it is mined and unspent. */
function minedFunding(
	store: SqliteStorage,
	id: string
): {
	backend: TwoExitBackend;
	txid: string;
	outputIndex: number;
	script: Buffer;
	value: number;
} {
	const { fundingTxHex, fundingOutputIndex: outputIndex } =
		store.loadFinalOpening(id)!;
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
	return { backend, txid, outputIndex, script, value };
}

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
				failSelection(store);
				expect(() => store.loadFinalDaemonOpening(p.id)).to.throw(FAILED);
				expect(store.finalOpeningExitRequested(p.id)).to.equal(true);

				const { backend, txid, outputIndex, script, value } = minedFunding(
					store,
					p.id
				);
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

	/** Side 0 reopened with its exit saved and unsent, and a watcher on its mined funding, wired as the node does. */
	async function reopened(
		kind: 'plain' | 'asset',
		generation: 1 | 6 = 6
	): Promise<{
		p: IConversionPair;
		watcher: ChainWatcher;
		funding: ReturnType<typeof minedFunding>;
		confirmed: string[];
		/** The next block, and every scan it starts. */
		block(): Promise<void>;
		/** A start's restoration, its scans and the errors it reported. */
		restore(): Promise<string[]>;
		/** How often the exit was handed over since the last restoration began. */
		sentExits(): number;
	}> {
		const p = await conversionPair(s, kind, {
			skipDepth: true,
			connect: false,
			generations: [generation, generation]
		});
		const exit = p.stores[0].requestFinalOpeningExit(p.id).toString('hex');
		p.crash(0, { reopen: true });
		const [manager] = p.managers;
		const funding = minedFunding(p.stores[0], p.id);
		const { backend } = funding;
		const watcher = new ChainWatcher({ backend, channelManager: manager });
		const confirmed: string[] = [],
			scans: Promise<void>[] = [];
		watcher.on('funding:confirmed', (_id: Buffer, txid: string) =>
			confirmed.push(txid)
		);
		manager.on('watch:final-opening', (...watch) => {
			scans.push(watcher.watchFinalFundingOutput(...watch));
		});
		let height = PAIR_HEIGHT + 2;
		await watcher.start();
		backend.newBlock(height);
		return {
			p,
			watcher,
			funding,
			confirmed,
			block: async (): Promise<void> => {
				backend.newBlock(++height);
				await p.settle();
			},
			restore: async (): Promise<string[]> => {
				p.errors[0].length = p.watches[0].length = p.broadcasts[0].length = 0;
				manager.restoreFinalOpeningBroadcasts();
				const errors = [...p.errors[0]];
				await Promise.all(scans);
				return errors;
			},
			sentExits: (): number =>
				p.broadcasts[0].filter((raw) => raw.toString('hex') === exit).length
		};
	}

	for (const kind of ['plain', 'asset'] as const)
		it(`a chain start watches and confirms the ${kind} opening, and sends its exit once that is selected (#2349)`, async () => {
			const { p, watcher, funding, confirmed, restore, sentExits } =
				await reopened(kind);
			const selection = failSelection(p.stores[0]);
			try {
				expect(await restore()).to.deep.equal([FAILED]);
				expect(
					p.watches[0].map((w) => [w.channelId, w.txid, w.outputIndex])
				).to.deep.equal([[p.id, funding.txid, funding.outputIndex]]);
				expect(confirmed).to.deep.equal([funding.txid]);
				expect(sentExits()).to.equal(0);

				selection.restore();
				expect(await restore()).to.deep.equal([]);
				expect(sentExits()).to.equal(1);
			} finally {
				watcher.stop();
			}
		});

	for (const [kind, generation] of [
		['plain', 6],
		['asset', 6],
		// Its wallet never switches an exit.
		['plain', 1]
	] as const)
		it(`an exit the start could not select goes out once, on the first scan that selects it: ${kind}, generation ${generation} (#2362)`, async () => {
			const { p, watcher, block, restore, sentExits } = await reopened(
				kind,
				generation
			);
			const selection = failSelection(p.stores[0]);
			try {
				expect(await restore()).to.deep.equal([FAILED]);
				await block();
				expect(sentExits()).to.equal(0);

				selection.restore();
				// Another funding's report does not show the exit's output unspent.
				p.managers[0].observeFinalFunding(
					p.id,
					'ab'.repeat(32),
					PAIR_HEIGHT,
					false
				);
				expect(sentExits()).to.equal(0);
				for (let n = 0; n < 3; n++) {
					await block();
					expect(sentExits()).to.equal(1);
				}
			} finally {
				watcher.stop();
			}
		});

	for (const generation of [6, 1] as const)
		it(`a scan sends the exit whose request the start could not read: generation ${generation} (#2362)`, async () => {
			const { p, watcher, confirmed, block, restore, sentExits } =
				await reopened('plain', generation);
			sinon
				.stub(p.stores[0], 'finalOpeningExitRequested')
				.callThrough()
				.onFirstCall()
				.throws(new Error(FAILED));
			try {
				expect(await restore()).to.deep.equal([FAILED]);
				expect(confirmed).to.have.length(1);
				// By the scan of the watch that start registered.
				expect(sentExits()).to.equal(1);
				await block();
				expect(sentExits()).to.equal(1);
			} finally {
				watcher.stop();
			}
		});

	it('a scan does not send a missed exit again after an operator closes the channel (#2362)', async () => {
		const { p, watcher, block, restore, sentExits } = await reopened('plain');
		const selection = failSelection(p.stores[0]);
		try {
			expect(await restore()).to.deep.equal([FAILED]);
			selection.restore();
			expect(
				p.managers[0].forceClose(p.channelId, Buffer.alloc(0)).ok
			).to.equal(true);
			expect(sentExits()).to.equal(1);
			await block();
			expect(sentExits()).to.equal(1);
		} finally {
			watcher.stop();
		}
	});

	it('a scan sends the exit a start never reached after its funding broadcast threw (#2362)', async () => {
		const { p, watcher, block, restore, sentExits } = await reopened('plain');
		const refuse = (): void => {
			throw new Error('simulated listener failure');
		};
		p.managers[0].prependListener('broadcast:tx', refuse);
		try {
			expect(await restore()).to.deep.equal(['simulated listener failure']);
			// By the scan of the watch that start registered.
			expect(sentExits()).to.equal(1);
			await block();
			expect(sentExits()).to.equal(1);
		} finally {
			watcher.stop();
		}
	});

	/** Side 0 watching `funding`, which `close` spends in a block: what the first scan reported and claimed. */
	async function scanClose(
		p: IConversionPair,
		funding: Transaction,
		outputIndex: number,
		close: Transaction
	): Promise<{ spent: string[]; claims: unknown[][] }> {
		const watch = await spendWatch(
			p.managers[0],
			p.channelId,
			watchOf(funding, outputIndex, 3),
			[funding, close],
			[
				{ txid: funding.getId(), height: PAIR_HEIGHT },
				{ txid: close.getId(), height: PAIR_HEIGHT + 1 }
			],
			PAIR_HEIGHT + 2,
			dispatcher(p.stores[0], p.roots[0])
		);
		watch.stop();
		return {
			spent: watch.spent,
			claims: watch.built.map((b) => claimBytes(b.claims))
		};
	}

	/** The first scan while the exit cannot be selected reports `close`, and claims what a scan that selects it does. */
	async function claimedUnselected(
		p: IConversionPair,
		funding: Transaction,
		outputIndex: number,
		close: Transaction
	): Promise<void> {
		const selection = failSelection(p.stores[0]);
		const scanned = await scanClose(p, funding, outputIndex, close);
		expect(scanned.spent).to.deep.equal([close.getId()]);
		expect(scanned.claims[0]).to.not.be.empty;
		selection.restore();
		expect(scanned).to.deep.equal(
			await scanClose(p, funding, outputIndex, close)
		);
	}

	for (const [kind, generation, rounds, ledger] of [
		['plain', 6, 0, 'before channel_ready'],
		['plain', 6, 0, 'before a round'],
		['plain', 6, 1, 'after a round'],
		['asset', 5, 1, 'after a round'],
		['asset', 6, 0, 'before a round'],
		['asset', 6, 1, 'after a round']
	] as const)
		it(`a mined close is reported and claimed on that scan: ${kind}, generation ${generation}, ${ledger} (#2363)`, async () => {
			const p = await conversionPair(s, kind, {
				skipDepth: true,
				connect: false,
				rounds,
				generations: [generation, generation]
			});
			const closes = p.stores.map((store) =>
				Transaction.fromBuffer(store.requestFinalOpeningExit(p.id))
			);
			p.crash(0, { reopen: true });
			// The store has no commitment ledger until both sides are ready.
			if (ledger === 'before channel_ready')
				sinon
					.stub(
						p.stores[0] as unknown as { finalUpdateView(): null },
						'finalUpdateView'
					)
					.returns(null);
			const { fundingTxHex, fundingOutputIndex } = p.stores[0].loadFinalOpening(
				p.id
			)!;
			for (const close of closes)
				await claimedUnselected(
					p,
					Transaction.fromHex(fundingTxHex),
					fundingOutputIndex,
					close
				);
		});

	for (const kind of ['plain', 'asset'] as const)
		for (const branch of ['parent', 'candidate'] as const)
			it(`a mined close of a released conversion's ${branch} is claimed on that scan, from ${kind} (#2363)`, async () => {
				const x = await releasedPair(s, kind);
				const [tx, index, txid] =
					branch === 'parent'
						? [parentTx(x, 0), x.parentIndex, x.parent]
						: [candidateTx(x), x.candIndex, x.cand];
				const close = Transaction.fromBuffer(exitOn(x, 1, txid));
				x.p.stores[0].requestFinalOpeningExit(
					x.p.id,
					Buffer.from(txid, 'hex').reverse()
				);
				await claimedUnselected(x.p, tx, index, close);
			});
});
