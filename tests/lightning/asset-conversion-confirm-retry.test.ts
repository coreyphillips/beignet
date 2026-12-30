/**
 * Issue #2312: a conversion's `confirmConversionFunding` that the host
 * refused only because newer observations of the candidate moved the lock
 * entry on during the call (its `currentLock()` then answers nothing) is
 * asked again as soon as the newest of them is done, not at the next
 * recheck. Every other refusal still waits for the next observation, the
 * retries are bounded, and none is made for an observation that is no longer
 * the entry's newest. The hosts here check `currentLock()` last, as a wallet
 * host does. A newer observation ends the call's context when its scan found
 * the output spent where the last had it unspent, or the reverse, as each one
 * here does; one that found the candidate as it was does not
 * (slow-wallet-host-conversion.test.ts). Each case runs on both pairs.
 */
import { expect } from 'chai';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import { scratch } from './helpers/channel-type-pairs';
import {
	adopted,
	callsOf,
	confirmedRows,
	ctxFields,
	deferred,
	DIRECTION,
	lockKinds,
	lockRun,
	lockSide,
	LOCK_TEXTS,
	observeOf,
	PAIRS,
	quietOf,
	remine,
	reportsOf,
	retractsOf,
	settleLong,
	type ILockRun
} from './helpers/conversion-lock';

/** The host's refusal when `currentLock()` stopped answering, with its error code before it. */
const LOCK_MOVED =
	'ERR_HOST_CONVERSION_REFUSED: Original device lock disagrees with the candidate or chain';
/** Another refusal of the same host. */
const NOT_AT_DEPTH =
	'ERR_HOST_CONVERSION_REFUSED: Asset conversion funding is not confirmed at its depth';
/** The most confirms one observation may lead to. */
const ATTEMPTS = 5;

/** Whether the scan of a run's last observation found the output unspent. */
const unspent = new WeakMap<ILockRun, boolean>();

/** One observation of the candidate at side i, as the chain watcher or a reconnect makes it, that ends the context of the call in flight. */
const reobserve = (
	r: ILockRun,
	i: 0 | 1,
	options: {
		prove?: (height: number) => Promise<IAssetSpliceAnchor>;
		fresh?: () => boolean;
	} = {}
): Promise<void> => {
	unspent.set(r, !unspent.get(r));
	return observeOf(r.p.managers[i])(
		r.p.id,
		r.cand,
		r.height,
		options.prove ??
			((h: number): Promise<IAssetSpliceAnchor> => r.chain.prove(r.cand, h)),
		options.fresh ?? ((): boolean => true),
		r.chain.tipHeight,
		unspent.get(r)
	);
};

/**
 * Side i's host runs `during(n)` inside its nth confirm, then checks the
 * lock and refuses with the lock text when it no longer answers. Returns
 * what each call came to.
 */
function lockCheckingHost(
	r: ILockRun,
	i: 0 | 1,
	during: (n: number) => Promise<void> | void
): string[] {
	const ends: string[] = [];
	let n = 0;
	r.p.hosts[i].lockConfirm = async (ctx): Promise<void> => {
		const at = n++;
		ends[at] = 'out';
		try {
			await during(at + 1);
			if (!ctx.currentLock!()) throw new Error(LOCK_MOVED);
			ends[at] = 'answered';
		} catch (error) {
			ends[at] = (error as Error).message;
			throw error;
		}
	};
	return ends;
}

const confirms = (r: ILockRun, i: 0 | 1): number =>
	callsOf(r, i, 'confirmConversionFunding').length;
const failures = (r: ILockRun, i: 0 | 1): string[] =>
	reportsOf(r, i, LOCK_TEXTS.confirmFailed);

/** Side i ended confirmed: one row, the updates' quiet over. */
function expectConfirmed(r: ILockRun, i: 0 | 1): void {
	expect(confirmedRows(r, i), 'confirmed').to.have.length(1);
	expect(quietOf(r, i), 'quiet ends').to.equal(false);
}
/** Side i adopted and waits, unconfirmed and quiet, for its next observation. */
function expectWaiting(r: ILockRun, i: 0 | 1): void {
	expect(adopted(r, i), 'adopted').to.equal(true);
	expect(confirmedRows(r, i), 'unconfirmed').to.deep.equal([]);
	expect(quietOf(r, i), 'quiet').to.equal(true);
}

describe('Asset conversion confirm retry (issue #2312)', function () {
	this.timeout(180000);
	const s = scratch('conversion-confirm-retry-');
	after(() => s.release());

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('C1. a confirm refused because re-proofs ended its context is asked again at once at the same block, answered, and not reported', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const ends = lockCheckingHost(r, i, async (n) => {
					if (n > 1) return;
					await reobserve(r, i);
					await reobserve(r, i);
				});
				await lockSide(r, r.G);
				const start = Date.now();
				// The one observation from outside the call: no recheck follows it.
				await lockSide(r, i);
				expect(ends).to.deep.equal([LOCK_MOVED, 'answered']);
				expect(Date.now() - start, 'well before a recheck').to.be.below(20000);
				const [first, second] = callsOf(r, i, 'confirmConversionFunding');
				expect(ctxFields(second), 'the same confirm').to.deep.equal(
					ctxFields(first)
				);
				expectConfirmed(r, i);
				expect(failures(r, i)).to.deep.equal([]);
			});

			it('C2. the same after a restart with the confirm still owed', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				r.p.hosts[i].lockConfirm = (): never => {
					throw new Error('host down');
				};
				await lockSide(r, r.K);
				await lockSide(r, i);
				expectWaiting(r, i);
				await r.p.restart(i);
				await settleLong(r.p);
				const ends = lockCheckingHost(r, i, async (n) => {
					if (n === 1) await reobserve(r, i);
				});
				await lockSide(r, i);
				expect(ends).to.deep.equal([LOCK_MOVED, 'answered']);
				expectConfirmed(r, i);
			});

			it('C3. a refusal with another text waits for the next observation, though re-proofs crossed the call', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const ends = lockCheckingHost(r, i, async (n) => {
					if (n > 1) return;
					await reobserve(r, i);
					throw new Error(NOT_AT_DEPTH);
				});
				await lockSide(r, r.G);
				await lockSide(r, i);
				expect(ends, 'not asked again').to.deep.equal([NOT_AT_DEPTH]);
				expect(failures(r, i)).to.deep.equal([
					LOCK_TEXTS.confirmFailed + NOT_AT_DEPTH
				]);
				expectWaiting(r, i);
				await lockSide(r, i);
				expect(ends).to.deep.equal([NOT_AT_DEPTH, 'answered']);
				expectConfirmed(r, i);
			});

			it('C4. the lock text with nothing moved during the call waits for the next observation: at the first ask, and at a retry', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				let refuse = true;
				let cross = false;
				const ends = lockCheckingHost(r, i, async () => {
					if (cross) {
						cross = false;
						await reobserve(r, i);
					}
					if (refuse) throw new Error(LOCK_MOVED);
				});
				await lockSide(r, r.G);
				await lockSide(r, i);
				expect(ends, 'the first ask').to.deep.equal([LOCK_MOVED]);
				expect(failures(r, i)).to.deep.equal([
					LOCK_TEXTS.confirmFailed + LOCK_MOVED
				]);
				expectWaiting(r, i);
				// The next ask is crossed once, and its one retry by nothing.
				cross = true;
				await lockSide(r, i);
				expect(ends, 'one retry').to.have.length(3);
				expectWaiting(r, i);
				refuse = false;
				await lockSide(r, i);
				expect(ends.at(-1)).to.equal('answered');
				expect(ends).to.have.length(4);
				expectConfirmed(r, i);
			});

			it(`C5. the retries are bounded: with every call crossed, ${ATTEMPTS} asks, one report, then the next observation asks afresh`, async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				let crossed = true;
				const ends = lockCheckingHost(r, i, async (n) => {
					// A run past the bound ends here, not in a loop.
					if (crossed && n < 4 * ATTEMPTS) await reobserve(r, i);
				});
				await lockSide(r, r.G);
				await lockSide(r, i);
				expect(ends).to.deep.equal(Array(ATTEMPTS).fill(LOCK_MOVED));
				expect(failures(r, i)).to.deep.equal([
					LOCK_TEXTS.confirmFailed + LOCK_MOVED
				]);
				expectWaiting(r, i);
				crossed = false;
				await lockSide(r, i);
				expect(ends.slice(ATTEMPTS)).to.deep.equal(['answered']);
				expectConfirmed(r, i);
			});

			it('C6 (pin). refused while a newer observation is in its proof, no ask is made before that proof ends, and then its own ask is the only one', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const proof = deferred();
				let proving = false;
				const provingAtAsk: boolean[] = [];
				const ends = lockCheckingHost(r, i, async (n) => {
					provingAtAsk.push(proving);
					if (n > 1) return;
					const begun = deferred();
					void reobserve(r, i, {
						prove: async (h) => {
							proving = true;
							begun.resolve();
							await proof.promise;
							proving = false;
							return r.chain.prove(r.cand, h);
						}
					});
					await begun.promise;
				});
				await lockSide(r, r.G);
				await lockSide(r, i);
				expect(ends, 'waits for the proof').to.deep.equal([LOCK_MOVED]);
				proof.resolve();
				await settleLong(r.p);
				expect(ends).to.deep.equal([LOCK_MOVED, 'answered']);
				expect(provingAtAsk).to.deep.equal([false, false]);
				// Met while the newest observation still proved: reported as before.
				expect(failures(r, i)).to.deep.equal([
					LOCK_TEXTS.confirmFailed + LOCK_MOVED
				]);
				expectConfirmed(r, i);
			});

			it('C7 (pin). no retry stands on an older observation: when the newest one in the call failed its proof, the next observation asks', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const ends = lockCheckingHost(r, i, async (n) => {
					if (n > 1) return;
					await reobserve(r, i);
					await reobserve(r, i, {
						prove: async (): Promise<never> => {
							throw new Error('no inclusion now');
						}
					});
				});
				await lockSide(r, r.G);
				await lockSide(r, i);
				expect(ends).to.deep.equal([LOCK_MOVED]);
				expectWaiting(r, i);
				await lockSide(r, i);
				expect(ends).to.deep.equal([LOCK_MOVED, 'answered']);
				expectConfirmed(r, i);
			});

			it('C8 (pin). no retry is made past the tip of the newest observation: the next one asks', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				let tip = 0;
				const ends = lockCheckingHost(r, i, async (n) => {
					if (n > 1) return;
					await reobserve(r, i, { fresh: (): boolean => tip === 0 });
					tip++;
				});
				await lockSide(r, r.G);
				await lockSide(r, i);
				expect(ends).to.deep.equal([LOCK_MOVED]);
				expectWaiting(r, i);
				await lockSide(r, i);
				expect(ends).to.deep.equal([LOCK_MOVED, 'answered']);
				expectConfirmed(r, i);
			});

			it('C9 (pin). a reorganisation seen during the call is not confirmed again: the refusal is reported and followed by the retraction alone', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const ends = lockCheckingHost(r, i, async (n) => {
					if (n > 1) return;
					await reobserve(r, i);
					remine(r);
					await reobserve(r, i);
					throw new Error(LOCK_MOVED);
				});
				await lockSide(r, r.G);
				await lockSide(r, i);
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				expect(ends).to.deep.equal([LOCK_MOVED]);
				expect(confirms(r, i)).to.equal(1);
				expect(failures(r, i), 'reported once').to.deep.equal([
					LOCK_TEXTS.confirmFailed + LOCK_MOVED
				]);
				expect(retractsOf(r, i)).to.have.length(1);
				expect(confirmedRows(r, i)).to.deep.equal([]);
			});
		});
	}
});
