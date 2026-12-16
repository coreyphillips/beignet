/**
 * #2151 Step 6b, contract section 13 B6 and G1 as amended by v1.1 item 24:
 * end to end with a real `ChainWatcher` per side over one `TwoExitBackend`,
 * as probe P5 of section 0 does. Each side's chain port forwards to its own
 * watcher, whose `splice:input-conflict` reaches the side's handle as the
 * node's does; each manager's final watches are armed on its watcher too.
 * Once the double-spend of the giver's coin is in a block, the backend
 * drops the candidate from every history and lists the parent's funding
 * coin unspent at its height, as a real server does (v1.1 item 24). Each
 * case runs on both pairs: the plain parent (a conversion to an asset)
 * and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { ASSET_CLOSE_TEXTS } from '../../src/lightning/channel/asset-close-transport';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT, stubGiverCoin } from './helpers/conversion-managers';
import {
	candidateTx,
	parentTx,
	settleLong,
	SCRIPT,
	TwoExitBackend
} from './helpers/conversion-two-exits';
import {
	DIRECTION,
	expectPayment,
	PAIRS,
	quietOf
} from './helpers/conversion-lock';
import { revertCallsOf, scopeKinds } from './helpers/conversion-revert';
import {
	CONFLICT_TEXTS,
	conflictPair,
	conflictRows,
	conflictTx,
	countOf,
	handleOf,
	inputsOf,
	revertedRows,
	type ConflictVerdict,
	type IArmedWatch,
	type IConflictPair
} from './helpers/conversion-conflict';

const TIP = PAIR_HEIGHT + 30;

interface IWorld {
	x: IConflictPair;
	/** One backend per side, with the same chain, so a side can be a block behind. */
	backends: [TwoExitBackend, TwoExitBackend];
	watchers: [ChainWatcher, ChainWatcher];
	verdicts: [unknown[][], unknown[][]];
	conflict: bitcoin.Transaction;
	coinScript: Buffer;
	coinRow: { txid: string; height: number };
	/** One block at `height` on `sides`, then the watchers' and the link's work. */
	block(height: number, sides?: readonly (0 | 1)[]): Promise<void>;
	stop(): void;
}

const tick = async (): Promise<void> => {
	for (let n = 0; n < 40; n++)
		await new Promise((done): void => {
			setImmediate(done);
		});
};

/** The released pair, its two watchers and the chain before the conflict. */
async function world(
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset'
): Promise<IWorld> {
	const x = await conflictPair(s, kind);
	const backends: [TwoExitBackend, TwoExitBackend] = [
		new TwoExitBackend(),
		new TwoExitBackend()
	];
	const both = (run: (b: TwoExitBackend) => void): void => {
		for (const b of backends) run(b);
	};
	const coin = stubGiverCoin();
	const index = inputsOf(x, x.G)[0];
	const conflict = conflictTx(x, [index]);
	const cand = candidateTx(x);
	for (const tx of [coin, conflict, cand])
		both((b): void => b.setTransaction(tx));
	const coinScript = Buffer.from(coin.outs[0].script);
	const coinRow = { txid: coin.getId(), height: PAIR_HEIGHT - 10 };
	both((b): void =>
		b.setHistory(computeScriptHash(coinScript), [
			coinRow,
			{ txid: x.cand, height: 0 }
		])
	);
	// The parent's funding output, spent by the candidate in the mempool.
	const parent = parentTx(x, x.G);
	const parentOut = parent.outs[x.parentIndex];
	const parentScript = Buffer.from(parentOut.script);
	const candOut = cand.outs[x.candIndex];
	both((b): void => {
		b.setTransaction(parent);
		b.setHistory(computeScriptHash(parentScript), [
			{ txid: x.parent, height: PAIR_HEIGHT - 10 },
			{ txid: x.cand, height: 0 }
		]);
		b.setHistory(computeScriptHash(Buffer.from(candOut.script)), [
			{ txid: x.cand, height: 0 }
		]);
		b.coins.set(computeScriptHash(Buffer.from(candOut.script)), [
			{
				txid: x.cand,
				outputIndex: x.candIndex,
				valueSat: candOut.value,
				height: 0
			}
		]);
	});
	const verdicts: [unknown[][], unknown[][]] = [[], []];
	const watchers = [0, 1].map(
		(i): ChainWatcher =>
			new ChainWatcher({
				backend: backends[i],
				channelManager: x.p.managers[i],
				missingDebounceMs: 0
			} as never)
	) as [ChainWatcher, ChainWatcher];
	for (const i of [0, 1] as const) {
		const w = watchers[i];
		w.on('error', (): undefined => undefined);
		w.on(
			'splice:input-conflict',
			(
				cid: Buffer,
				spliceTxid: string,
				conflictTxid: string,
				inputIndex: number,
				height: number
			): void => {
				verdicts[i].push([
					cid.toString('hex'),
					spliceTxid,
					conflictTxid,
					inputIndex,
					height
				]);
				handleOf(x, i).verdict(
					cid.toString('hex'),
					spliceTxid,
					conflictTxid,
					inputIndex,
					height
				);
			}
		);
		await w.start();
		// The parent's own watch, as the node arms it: the depth follows it
		// after the revert.
		await w.watchFinalFundingOutput(
			x.p.channelId,
			x.parent,
			x.parentIndex,
			x.p.stores[i].loadFinalOpening(x.p.id)!.minimumDepth,
			parentScript,
			parentOut.value
		);
		x.ports[i]!.forward({
			watch: (id: string, candidate: string, input: IArmedWatch): void =>
				w.watchSpliceInput(Buffer.from(id, 'hex'), candidate, {
					txid: input.txid,
					vout: input.vout,
					script: Buffer.from(input.script, 'hex'),
					inputIndex: input.inputIndex
				}),
			unwatch: (id: string, candidate: string): void =>
				w.unwatchSpliceInputs(Buffer.from(id, 'hex'), candidate),
			verify: (
				unsigned: string,
				conflictTxid: string,
				sharedIndex: number
			): Promise<ConflictVerdict> =>
				w.verifySpliceInputConflict(unsigned, conflictTxid, sharedIndex)
		});
	}
	return {
		x,
		backends,
		watchers,
		verdicts,
		conflict,
		coinScript,
		coinRow,
		block: async (
			height: number,
			sides: readonly (0 | 1)[] = [0, 1]
		): Promise<void> => {
			for (const i of sides) backends[i].newBlock(height);
			await tick();
			await settleLong(x.p);
			await tick();
			await settleLong(x.p);
		},
		stop: (): void => {
			for (const w of watchers) w.stop();
		}
	};
}

/** The double-spend in a block at `height`: the candidate leaves every history (v1.1 item 24). */
function mineConflict(w: IWorld, height: number): void {
	const { x } = w;
	const parent = parentTx(x, x.G);
	const out = parent.outs[x.parentIndex];
	const sh = computeScriptHash(Buffer.from(out.script));
	const cand = candidateTx(x).outs[x.candIndex];
	const csh = computeScriptHash(Buffer.from(cand.script));
	for (const backend of w.backends) {
		backend.setHistory(computeScriptHash(w.coinScript), [
			w.coinRow,
			{ txid: w.conflict.getId(), height }
		]);
		backend.setHistory(sh, [{ txid: x.parent, height: PAIR_HEIGHT - 10 }]);
		backend.coins.set(sh, [
			{
				txid: x.parent,
				outputIndex: x.parentIndex,
				valueSat: out.value,
				height: PAIR_HEIGHT - 10
			}
		]);
		backend.setHistory(csh, []);
		backend.coins.set(csh, []);
	}
}

describe('Asset conversion conflict 8 (#2151 Step 6b, B6 and G1: end to end with real watchers)', function () {
	this.timeout(150000);
	const s = scratch('conversion-conflict-8-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("B6. each side's watcher arms its release's inputs through the port and gives its verdict once, at 6 deep and not before; each side writes its row (section 1, section 2, P5)", async () => {
				const w = await world(s, kind);
				const { x } = w;
				try {
					// Neither side may revert in this case: the requests are dropped.
					x.p.link.drop((m): boolean => m.name === 'custom:64');
					for (const i of [0, 1] as const)
						expect(
							w.watchers[i]
								.spliceInputWatchesFor(x.p.channelId)
								.map((v): number => v.inputIndex),
							'side ' + i + ' watches its inputs'
						).to.deep.equal(inputsOf(x, i));
					const H = TIP;
					await w.block(H - 1);
					mineConflict(w, H);
					for (let tip = H; tip < H + 5; tip++) await w.block(tip);
					expect(w.verdicts, 'no verdict at 5 deep').to.deep.equal([[], []]);
					await w.block(H + 5);
					await w.block(H + 6);
					const index = inputsOf(x, x.G)[0];
					for (const i of [0, 1] as const) {
						expect(w.verdicts[i], 'side ' + i + ': one verdict').to.deep.equal([
							[x.p.id, x.cand, w.conflict.getId(), index, H]
						]);
						expect(
							conflictRows(x, i).map((r): unknown[] => [
								r.conflictTxid,
								r.inputIndex,
								r.height
							]),
							'side ' + i + ': the row'
						).to.deep.equal([[w.conflict.getId(), index, H]]);
					}
				} finally {
					w.stop();
				}
			});

			it("G1. the giver's coin double-spent and mined 6 deep: both sides revert through the exchange, each with both 6a rows and one host call, then a parent payment goes both ways and the cooperative close goes (section 4)", async () => {
				const w = await world(s, kind);
				const { x } = w;
				try {
					const H = TIP;
					await w.block(H - 1);
					mineConflict(w, H);
					for (let tip = H; tip < H + 5; tip++) await w.block(tip);
					// The giver's watcher sees the sixth block first: it asks, and
					// the taker, a block behind, answers notDeep.
					await w.block(H + 5, [x.G]);
					expect(revertedRows(x, x.G), 'the giver waits').to.deep.equal([]);
					expect(
						countOf(x, x.G, CONFLICT_TEXTS.refused + CONFLICT_TEXTS.notDeep),
						'the taker refused it'
					).to.equal(1);
					// The taker's sees it next: it asks, the giver reverts on its
					// own verdict and agrees, and the taker reverts on the ack.
					await w.block(H + 5, [x.K]);
					await w.block(H + 6);
					const index = inputsOf(x, x.G)[0];
					for (const i of [0, 1] as const) {
						expect(revertedRows(x, i), 'side ' + i + ' reverted').to.deep.equal(
							[
								{
									conflictTxid: w.conflict.getId(),
									inputIndex: index,
									height: H
								}
							]
						);
						expect(
							scopeKinds(x, i),
							'side ' + i + ': both 6a rows'
						).to.include.members([
							'conversion-reverted',
							'conversion-revert-told'
						]);
						expect(
							revertCallsOf(x, i),
							'side ' + i + ': one host call'
						).to.have.length(1);
						expect(
							countOf(x, i, CONFLICT_TEXTS.reverted),
							'side ' + i + ' reports it once'
						).to.equal(1);
						expect(quietOf(x, i), 'side ' + i + ': quiet ends').to.equal(false);
						expect(
							w.watchers[i].spliceInputWatchesFor(x.p.channelId),
							'side ' + i + ': its input watches are gone'
						).to.deep.equal([]);
					}
					await expectPayment(x, x.G, kind + '-g1-g');
					await expectPayment(x, x.K, kind + '-g1-k');
					const m = x.p.managers[x.G];
					m.setMonitorDestinationScript(SCRIPT);
					const mark = x.p.link.sent.length;
					const r = m.initiateShutdown(x.p.channelId, SCRIPT);
					await settleLong(x.p);
					const sent = x.p.link.sent
						.slice(mark)
						.filter((v): boolean => v.from === x.G)
						.map((v): string => v.name);
					// The pair's hosts lack IAssetCloseHost: an asset parent's close is
					// refused, as an unconverted asset channel's is, and a force close
					// stays (#2226).
					if (kind === 'plain') {
						expect(r, 'the close goes').to.deep.include({ ok: true });
						expect(sent, 'the shutdown is sent').to.include('SHUTDOWN');
					} else
						expect(r, "the asset parent's ordinary answer").to.deep.include({
							ok: false,
							error: 'Error: ' + ASSET_CLOSE_TEXTS.unsupported
						});
				} finally {
					w.stop();
				}
			});
		});
});
