/**
 * A conversion of any age under the rules for real blocks: its lock asks the
 * engine's own backend, which needs two requests at any depth
 * (funding-block-proof.test.ts). Without the option regtest keeps its limit
 * of 2,016 blocks: L10 (asset-conversion-lock-2.test.ts), G4 and G5
 * (asset-conversion-reorg-1.test.ts) and P18
 * (asset-conversion-review-pins-5b.test.ts).
 */
import { expect } from 'chai';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import {
	bindFinalBackend,
	turnOnMainnetRules
} from '../../src/lightning/storage/final-wallet-network';
import { scratch } from './helpers/channel-type-pairs';
import { lastRowid, lifecycleScopes } from './helpers/conversion-signing';
import {
	adoptBoth,
	adopted,
	confirmedRows,
	DIRECTION,
	hasConversionLock,
	lockKinds,
	lockRun,
	lockSide,
	PAIRS,
	remine,
	settleLong,
	type ILockRun
} from './helpers/conversion-lock';
import { FundingServer } from './helpers/funding-proof-server';

const DEEP = 5000;

/** Side i's own server, asked through the engine's backend, as a wallet has it since its start. */
class Side {
	readonly server: FundingServer;
	private readonly backend: ElectrumBackend;
	constructor(
		private readonly r: ILockRun,
		private readonly i: 0 | 1
	) {
		this.server = new FundingServer(r.chain);
		this.backend = new ElectrumBackend(this.server as never);
		bindFinalBackend(r.p.stores[i], this.backend);
	}
	/** What the chain watcher does at a block, and the requests it cost. */
	async check(): Promise<string[]> {
		const result = await lockSide(this.r, this.i, {
			prove: (height) =>
				this.backend.getAssetSpliceInclusion(this.r.cand, height)
		});
		return [result, ...this.server.requests.splice(0)];
	}
}

describe('A conversion of any age under the rules for real blocks', function () {
	this.timeout(180000);
	const s = scratch('funding-block-proof-lock-');
	after(() => s.release());

	for (const kind of PAIRS) {
		it(`is adopted ${DEEP} blocks deep (${DIRECTION[kind]})`, async () => {
			const r = await lockRun(s, kind, {}, DEEP);
			const sides = ([0, 1] as const).map((i) => {
				turnOnMainnetRules(r.p.stores[i]);
				return new Side(r, i);
			});
			const proof = [`headers ${r.height} 145`, `branch ${r.height}`];
			for (const i of [r.G, r.K])
				expect(await sides[i].check()).to.deep.equal(['ok', ...proof]);
			await settleLong(r.p);
			for (const i of [0, 1] as const) {
				expect(adopted(r, i), `side ${i} adopted`).to.equal(true);
				expect(confirmedRows(r, i), `side ${i} confirmed`).to.have.length(1);
				expect(await sides[i].check(), 'checked again').to.deep.equal(['ok']);
				expect(r.p.errors[i]).to.deep.equal([]);
			}
		});

		it(`is still checked once finished, also after a start, and that writes nothing (${DIRECTION[kind]})`, async () => {
			const r = await lockRun(s, kind);
			await adoptBoth(r);
			const i = r.G;
			const store = r.p.stores[i];
			turnOnMainnetRules(store);
			r.chain.extend(r.height + DEEP);
			const locked = (): boolean =>
				hasConversionLock(r.p.managers[i], r.p.id, r.cand);
			const proof = [`headers ${r.height} 145`, `branch ${r.height}`];

			let before = lastRowid(store);
			const running = new Side(r, i);
			expect(await running.check()).to.deep.equal(['ok', ...proof]);
			expect(await running.check()).to.deep.equal(['ok']);
			expect(locked(), 'at runtime').to.equal(true);
			expect(lifecycleScopes(store, r.p.id, before)).to.deep.equal([]);

			await r.p.restart(i);
			r.p.managers[i].handleNewBlock(r.chain.tipHeight);
			r.p.managers[i].restoreFinalOpeningBroadcasts();
			await settleLong(r.p);
			expect(locked(), 'at a start').to.equal(true);
			before = lastRowid(store);
			expect(await new Side(r, i).check()).to.deep.equal(['ok', ...proof]);
			expect(lifecycleScopes(store, r.p.id, before)).to.deep.equal([]);

			// The check is a real one: it finds a block put in the place of its own.
			remine(r);
			expect(await new Side(r, i).check()).to.deep.equal(['ok', ...proof]);
			expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
		});
	}
});
