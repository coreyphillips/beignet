/**
 * #2151 Step 6c1, contract section 13 K3 and D10 (v1.1 item 4): end to
 * end with a real `ChainWatcher` per side, in 6b's world of
 * asset-conversion-conflict-8 (G1): each side's chain port forwards its
 * watches and verifies to its own watcher, whose verdicts reach the side's
 * handle, and each watcher takes its manager's broadcasts. The giver's own
 * cancel is the conflict. Each case runs on both pairs: the plain parent
 * (a conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT, stubGiverCoin } from './helpers/conversion-managers';
import {
	candidateTx,
	parentTx,
	settleLong,
	TwoExitBackend
} from './helpers/conversion-two-exits';
import {
	DIRECTION,
	expectPayment,
	PAIRS,
	quietOf
} from './helpers/conversion-lock';
import {
	revertCallsOf,
	revertCtxOf,
	scopeKinds
} from './helpers/conversion-revert';
import {
	CONFLICT_TEXTS,
	countOf,
	factsOf,
	handleOf,
	revertedRows,
	type ConflictVerdict,
	type IArmedWatch
} from './helpers/conversion-conflict';
import {
	CANCEL_REPORTS,
	cancelPair,
	cancelled,
	recordedCancel,
	type ICancelPair
} from './helpers/conversion-cancel';

const TIP = PAIR_HEIGHT + 30;

/** TwoExitBackend with a broadcast log and a switch that refuses every broadcast. */
class LoggedBackend extends TwoExitBackend {
	readonly casts: string[] = [];
	refuse = false;
	async broadcastTransaction(hex: string): Promise<string> {
		const txid = bitcoin.Transaction.fromHex(hex).getId();
		this.casts.push(txid);
		if (this.refuse) throw new Error('connect ECONNRESET');
		return txid;
	}
}

interface IWorld {
	x: ICancelPair;
	backends: [LoggedBackend, LoggedBackend];
	watchers: [ChainWatcher, ChainWatcher];
	coinScript: Buffer;
	coinRow: { txid: string; height: number };
	block(height: number, sides?: readonly (0 | 1)[]): Promise<void>;
	stop(): void;
}

const tick = async (): Promise<void> => {
	for (let n = 0; n < 40; n++)
		await new Promise((done): void => {
			setImmediate(done);
		});
};

/** The released pair, its two watchers and the chain with the candidate in the mempool. */
async function world(
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset'
): Promise<IWorld> {
	const x = await cancelPair(s, kind);
	const backends: [LoggedBackend, LoggedBackend] = [
		new LoggedBackend(),
		new LoggedBackend()
	];
	const both = (run: (b: LoggedBackend) => void): void => {
		for (const b of backends) run(b);
	};
	const coin = stubGiverCoin();
	const cand = candidateTx(x);
	for (const tx of [coin, cand]) both((b): void => b.setTransaction(tx));
	const coinScript = Buffer.from(coin.outs[0].script);
	const coinRow = { txid: coin.getId(), height: PAIR_HEIGHT - 10 };
	both((b): void =>
		b.setHistory(computeScriptHash(coinScript), [
			coinRow,
			{ txid: x.cand, height: 0 }
		])
	);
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
		w.on('broadcast:failure', (): undefined => undefined);
		w.on(
			'splice:input-conflict',
			(
				cid: Buffer,
				spliceTxid: string,
				conflictTxid: string,
				inputIndex: number,
				height: number
			): void =>
				handleOf(x, i).verdict(
					cid.toString('hex'),
					spliceTxid,
					conflictTxid,
					inputIndex,
					height
				)
		);
		await w.start();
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

/** `conflict` in a block at `height`: the candidate leaves every history (6b's v1.1 item 24). */
function mine(w: IWorld, conflict: bitcoin.Transaction, height: number): void {
	const { x } = w;
	const parent = parentTx(x, x.G);
	const out = parent.outs[x.parentIndex];
	const sh = computeScriptHash(Buffer.from(out.script));
	const cand = candidateTx(x).outs[x.candIndex];
	const csh = computeScriptHash(Buffer.from(cand.script));
	for (const backend of w.backends) {
		backend.setTransaction(conflict);
		backend.setHistory(computeScriptHash(w.coinScript), [
			w.coinRow,
			{ txid: conflict.getId(), height }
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

describe('Asset conversion cancel 8 (#2151 Step 6c1, K3 and D10: real watchers)', function () {
	this.timeout(150000);
	const s = scratch('conversion-cancel-8-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("K3. the giver's cancel, mined 6 deep, reverts both sides through 6b: each side's two 6a rows, one member 14 call each with localInput only at the giver, the reports, quiet ends, and a payment goes each way (section 3, P6)", async () => {
				const w = await world(s, kind);
				const { x } = w;
				try {
					const r = await cancelled(x, x.G);
					const cancel = recordedCancel(x, x.G);
					expect(
						w.backends[x.G].casts,
						"the giver's watcher sent the cancel"
					).to.include(r.cancelTxid);
					const H = TIP;
					await w.block(H - 1);
					mine(w, cancel, H);
					for (let tip = H; tip < H + 5; tip++) await w.block(tip);
					await w.block(H + 5, [x.G]);
					await w.block(H + 5, [x.K]);
					await w.block(H + 6);
					const index = factsOf(x, x.G).localInputs[0];
					for (const i of [0, 1] as const) {
						expect(revertedRows(x, i), 'side ' + i + ' reverted').to.deep.equal(
							[{ conflictTxid: r.cancelTxid, inputIndex: index, height: H }]
						);
						expect(
							scopeKinds(x, i),
							'side ' + i + ': both 6a rows'
						).to.include.members([
							'conversion-reverted',
							'conversion-revert-told'
						]);
						expect(
							revertCallsOf(x, i).map(
								(c): unknown => revertCtxOf(c).localInput
							),
							'side ' + i + ': one member 14 call'
						).to.deep.equal([i === x.G]);
						expect(
							countOf(x, i, CONFLICT_TEXTS.reverted),
							'side ' + i + ' reports the revert once'
						).to.equal(1);
						expect(quietOf(x, i), 'side ' + i + ': quiet ends').to.equal(false);
					}
					expect(
						countOf(x, x.G, CANCEL_REPORTS.cancelled),
						'the cancel reported once'
					).to.equal(1);
					expect(scopeKinds(x, x.G), 'the cancel row stays').to.include(
						'conversion-cancelled'
					);
					await expectPayment(x, x.G, kind + '-k3-g');
					await expectPayment(x, x.K, kind + '-k3-k');
				} finally {
					w.stop();
				}
			});

			it("D10. a candidate broadcast the giver's watcher failed and queued is not offered again after the cancel: the next block sends only the cancel (v1.1 item 4)", async () => {
				const w = await world(s, kind);
				const { x } = w;
				try {
					const backend = w.backends[x.G];
					backend.refuse = true;
					let mark = backend.casts.length;
					x.p.managers[x.G].restoreFinalOpeningBroadcasts();
					await tick();
					await settleLong(x.p);
					expect(
						backend.casts.slice(mark),
						'fixture: the candidate was offered and refused'
					).to.include(x.cand);
					const r = await cancelled(x, x.G);
					await tick();
					backend.refuse = false;
					mark = backend.casts.length;
					await w.block(TIP, [x.G]);
					const sent = backend.casts.slice(mark);
					expect(sent, 'the cancel goes').to.include(r.cancelTxid);
					expect(sent, 'never the candidate').to.not.include(x.cand);
				} finally {
					w.stop();
				}
			});
		});
});
