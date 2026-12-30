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
	LOCK_TEXTS,
	PAIRS,
	remine,
	settleLong,
	type ILockRun
} from './helpers/conversion-lock';
import { conflictLockRun } from './helpers/conversion-conflict';
import {
	claimsOnParent,
	parentCommitmentOf,
	stuckRows,
	stuckVerdict
} from './helpers/conversion-stuck';
import { forceExit } from './helpers/conversion-two-exits';
import { FundingServer } from './helpers/funding-proof-server';

const DEEP = 5000;
const LEFT_OUT =
	'Asset conversion funding locked 144 or more blocks ago but the server does not list it';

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

	describe('finished, and left out by the server', () => {
		/**
		 * A finished conversion that is not listed at two tips in a row, the second
		 * `depth` blocks above its own: the rows it wrote for that, and its reports.
		 */
		const leftOut = async (
			depth: number,
			rules: boolean
		): Promise<{ r: ILockRun; rows: string[]; reports: string[] }> => {
			const r = await lockRun(s, PAIRS[0]);
			await adoptBoth(r);
			const { G: i } = r;
			if (rules) turnOnMainnetRules(r.p.stores[i]);
			const before = lockKinds(r, i).length;
			for (const tip of [r.height + depth - 1, r.height + depth]) {
				r.chain.extend(tip);
				expect(lockKinds(r, i)).to.have.length(before);
				expect(await lockSide(r, i, { height: undefined })).to.equal('ok');
			}
			return {
				r,
				rows: lockKinds(r, i).slice(before),
				reports: r.p.errors[i]
			};
		};

		it('is held for good up to 143 blocks deep, where a reorganisation can still go, and on regtest at any depth', async () => {
			for (const [depth, rules] of [
				[143, true],
				[144, false],
				[1000, false]
			] as const) {
				const { rows, reports } = await leftOut(depth, rules);
				expect(rows, String(depth)).to.deep.equal(['reconcile']);
				expect(reports, String(depth)).to.deep.equal([LOCK_TEXTS.leftChain]);
			}
		});

		it('is reported and nothing more from 144 blocks deep, and goes on once it is listed again', async () => {
			for (const depth of [144, DEEP]) {
				const { r, rows, reports } = await leftOut(depth, true);
				const { G: i } = r;
				expect(rows, String(depth)).to.deep.equal([]);
				expect(reports, String(depth)).to.deep.equal([LEFT_OUT]);
				r.chain.extend(r.height + depth + 1);
				await lockSide(r, i, { height: undefined });
				expect(await new Side(r, i).check()).to.deep.equal([
					'ok',
					`headers ${r.height} 145`,
					`branch ${r.height}`
				]);
				expect(lockKinds(r, i)).to.not.include('reconcile');
				expect(r.p.errors[i], 'said once').to.deep.equal([LEFT_OUT]);
			}
		});

		for (const kind of PAIRS)
			it(`has no exit of its own when it was double-spent meanwhile, and is paid by the peer's close of the parent (${DIRECTION[kind]})`, async () => {
				const r = await conflictLockRun(s, kind);
				await adoptBoth(r);
				const { G: away, K: peer } = r;
				const locked = r.chain.tipHeight;
				const goneAt = async (i: 0 | 1, tip: number): Promise<void> => {
					for (const at of [tip, tip + 1]) {
						r.chain.extend(at);
						expect(await lockSide(r, i, { height: undefined })).to.equal('ok');
					}
					stuckVerdict(r, i);
					await settleLong(r.p);
				};
				await goneAt(peer, locked + 1);
				expect(forceExit(r, peer), 'the peer, online').to.deep.equal({
					ok: true,
					branch: 'parent'
				});

				turnOnMainnetRules(r.p.stores[away]);
				await goneAt(away, locked + DEEP);
				expect(r.p.errors[away]).to.deep.equal([LEFT_OUT]);
				expect(lockKinds(r, away)).to.not.include('reconcile');
				expect(stuckRows(r, away)).to.deep.equal([]);
				const { claims, values } = await claimsOnParent(
					r,
					away,
					parentCommitmentOf(r, peer)
				);
				expect(claims.map((c): number => c.delay)).to.deep.equal([1]);
				expect(values).to.include(claims[0].out);
				expect(forceExit(r, away), 'its own').to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
			});
	});
});
