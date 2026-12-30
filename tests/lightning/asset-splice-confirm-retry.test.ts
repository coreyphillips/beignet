/**
 * Issue #2344: an asset splice's `confirmSpliceFunding` that the host
 * refused only because a newer observation of the splice ended the call's
 * context during it (its `currentLock()` then answers nothing) is asked
 * again at once by that newer observation, which waited for the call, not
 * at the next observation of the splice. This is the asset splice side of
 * #2312. Every other refusal stands and is reported as before, the asks
 * are bounded, an answered confirm is not asked again, and the import
 * lands once. The hosts here check `currentLock()` last, as a wallet host
 * does. A newer observation ends the context when its scan found the output
 * spent where the last had it unspent, or the reverse; one that found the
 * splice as it was does not (slow-wallet-host.test.ts).
 *
 * The world: device 0's coordinator over the retained splice, the peer's
 * `splice_locked` taken, then one observation at the lock depth, which
 * verifies, adopts and asks the import. A crossing observation is one that
 * a confirm in flight begins: it ends the context, proves, verifies and waits
 * for that call.
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	AssetSpliceConfirmationCoordinator,
	type IAssetSpliceConfirmation
} from '../../src/lightning/channel/asset-splice-confirmation';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import {
	loadAssetSpliceExitProofs,
	recordAssetSpliceFundingPhase
} from '../../src/lightning/storage/asset-splice-exit-proofs';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';

/** The host's refusal when `currentLock()` stopped answering, with its error code before it. */
const LOCK_MOVED =
	'ERR_HOST_SPLICE_REFUSED: Original device lock disagrees with the candidate or chain';
/** Another refusal of the same host. */
const NOT_READY =
	'ERR_HOST_SPLICE_REFUSED: Asset splice proofs are not ready to import';
/** The most confirms one burst of crossing observations may lead to. */
const ATTEMPTS = 5;
/** The splice's block at its lock depth. */
const BLOCK = 'ba'.repeat(32);

/** Let promise chains and immediates run `n` turns. */
async function turns(n: number): Promise<void> {
	for (let k = 0; k < n; k++)
		await new Promise<void>((resolve): void => {
			setImmediate(resolve);
		});
}
/** Let promise chains and immediates run until `done`, a bounded number of turns. */
async function until(done: () => boolean): Promise<void> {
	for (let n = 0; n < 200 && !done(); n++) await turns(1);
	expect(done(), 'the awaited step came').to.equal(true);
}

/** What a confirm's context names, without its lock. */
const fieldsOf = (ctx: IAssetSpliceConfirmation): Record<string, unknown> => ({
	channelId: ctx.channelId,
	finalDigest: ctx.finalDigest,
	fundingTxid: ctx.fundingTxid,
	fundingOutputIndex: ctx.fundingOutputIndex,
	blockHash: ctx.blockHash,
	blockHeight: ctx.blockHeight
});

interface IWorld {
	txid: string;
	/** What each confirm came to, in order: 'answered' or its refusal. */
	ends: string[];
	/** Each confirm's context, without its lock. */
	asked: Record<string, unknown>[];
	/** Runs inside the nth confirm (from 1), before the host checks the lock. */
	before: (n: number) => Promise<void> | void;
	/** Runs inside the nth confirm, after the host checked the lock. */
	after: (n: number) => Promise<void> | void;
	/** The host's refusal of the nth confirm whatever the lock says, if any. */
	refusal: (n: number) => string | undefined;
	/** Whether an observation that begins now stays current. */
	current: () => boolean;
	/** Whether the scan of an observation that begins now finds the output unspent. */
	unspent: boolean;
	/** What each observation came to, in the order begun: 'running', 'resolved' or its rejection. */
	outcomes: string[];
	verifies: number;
	retracts: number;
	/** Each `adopted` told, by txid. */
	adopted: string[];
	/** Each `imported` told, by channel. */
	imported: string[];
	/** Each `splice_locked` sent. */
	sent: number;
	/** Whether the store reads an asset update in progress, as a batch begun does. */
	updating: boolean;
	/** Begin an observation at the lock depth; resolves when it is done. */
	observe(): Promise<void>;
	/** The coordinator's `retry`, as a completed update batch calls it. */
	retry(): Promise<void>;
	/** Wait for every observation begun, including those begun meanwhile. */
	settle(): Promise<void>;
	/** The journal's import records of the splice. */
	records(): number;
	available(): boolean;
	/** Drop the splice's entry with no ticket move, as a restore of a later era does. */
	drop(): void;
}

describe('An asset splice confirm refused during a burst of re-proofs is asked again at once (#2344)', function () {
	this.timeout(30000);
	let dir: string, f: ReturnType<typeof setupAssetSpliceProofs>;
	beforeEach((): void => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-confirm-retry-'));
		f = setupAssetSpliceProofs(dir);
		f.fundOpening();
	});
	afterEach((): void => {
		for (const d of f.devices) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** Device 0's coordinator over the retained splice, the peer's lock taken. */
	async function world(): Promise<IWorld> {
		const d = f.devices[0],
			peer = f.devices[1].party.binding.nodeId,
			id = f.id;
		const e = f.evidence(0);
		f.retain(0);
		recordAssetSpliceFundingPhase(
			d.store,
			loadAssetSpliceExitProofs(d.store, id, e.finalDigest)!
		);
		const txid = e.candidate.fundingTxid;
		const running: Promise<void>[] = [];
		const store = d.store as unknown as {
			assetSpliceUpdateHead(channel: string): { inProgress: boolean };
		};
		const head = store.assetSpliceUpdateHead.bind(store);
		store.assetSpliceUpdateHead = (
			channel: string
		): { inProgress: boolean } => {
			const read = head(channel);
			return w.updating ? { ...read, inProgress: true } : read;
		};
		const w: IWorld = {
			txid,
			ends: [],
			asked: [],
			before: (): void => {},
			after: (): void => {},
			refusal: (): undefined => undefined,
			current: (): boolean => true,
			unspent: true,
			outcomes: [],
			verifies: 0,
			retracts: 0,
			adopted: [],
			imported: [],
			sent: 0,
			updating: false,
			observe: (): Promise<void> => Promise.resolve(),
			retry: (): Promise<void> => c.retry(id),
			settle: async (): Promise<void> => {
				while (running.length) await Promise.all(running.splice(0));
			},
			records: (): number =>
				d.store
					.readAssetSpliceJournal<{ kind: string; txid?: string }>(id)
					.records.filter(
						(r): boolean =>
							r.kind === 'asset-splice-imported' && r.txid === txid
					).length,
			available: (): boolean => !!c.status(id, txid)?.available,
			drop: (): void => {
				(c as unknown as { entries: Map<string, unknown> }).entries.clear();
			}
		};
		const c = new AssetSpliceConfirmationCoordinator(
			d.store,
			{
				verifySpliceFunding: async (): Promise<void> => {
					w.verifies++;
				},
				confirmSpliceFunding: async (
					ctx: IAssetSpliceConfirmation
				): Promise<void> => {
					const at = w.ends.length;
					w.ends.push('out');
					w.asked.push(fieldsOf(ctx));
					try {
						await w.before(at + 1);
						const refusal = w.refusal(at + 1);
						if (refusal) throw new Error(refusal);
						if (!ctx.currentLock()) throw new Error(LOCK_MOVED);
						await w.after(at + 1);
						w.ends[at] = 'answered';
					} catch (error) {
						w.ends[at] = (error as Error).message;
						throw error;
					}
				},
				retractSpliceFunding: async (): Promise<void> => {
					w.retracts++;
				}
			},
			(): void => {},
			(): void => {
				w.sent++;
			},
			(_id: string, t: string): void => {
				w.adopted.push(t);
			},
			undefined,
			(channel: string): void => {
				w.imported.push(channel);
			}
		);
		c.restore(id);
		const wire = encodeSpliceLockedMessage({
			channelId: Buffer.from(id, 'hex'),
			fundingTxid: Buffer.from(txid, 'hex').reverse()
		});
		expect(await c.receive(peer, wire), "the peer's lock").to.equal(true);
		const prove = async (): Promise<IAssetSpliceAnchor> => ({
			txid,
			blockHash: BLOCK,
			confirmations: 3
		});
		w.observe = (): Promise<void> => {
			const n = w.outcomes.length;
			w.outcomes.push('running');
			const current = w.current;
			const done = c
				.observe(id, txid, 4, prove, current, undefined, w.unspent)
				.then(
					(): void => {
						w.outcomes[n] = 'resolved';
					},
					(error: Error): void => {
						w.outcomes[n] = error.message;
					}
				);
			running.push(done);
			return done;
		};
		return w;
	}

	/**
	 * A newer observation that crosses the confirm in flight and ends its
	 * context: it begins, proves and verifies, and is left waiting for the
	 * call.
	 */
	async function cross(w: IWorld): Promise<void> {
		const verifies = w.verifies,
			n = w.outcomes.length;
		w.unspent = !w.unspent;
		void w.observe();
		await until((): boolean => w.verifies > verifies);
		await turns(3);
		expect(w.outcomes[n], 'the newer observation waits for the call').to.equal(
			'running'
		);
	}

	/** The import landed once: one record, `adopted` and `imported` told once, our lock sent once, available. */
	function expectLanded(w: IWorld): void {
		expect({
			records: w.records(),
			adopted: w.adopted,
			imported: w.imported,
			sent: w.sent,
			available: w.available(),
			retracts: w.retracts
		}).to.deep.equal({
			records: 1,
			adopted: [w.txid],
			imported: [f.id],
			sent: 1,
			available: true,
			retracts: 0
		});
	}
	/** Nothing landed: no record, nothing told or sent, not available. */
	function expectUnlanded(w: IWorld): void {
		expect({
			records: w.records(),
			adopted: w.adopted,
			imported: w.imported,
			sent: w.sent,
			available: w.available(),
			retracts: w.retracts
		}).to.deep.equal({
			records: 0,
			adopted: [],
			imported: [],
			sent: 0,
			available: false,
			retracts: 0
		});
	}

	it('S1 (red at base). a confirm a newer observation crossed and the host refused with the lock text is asked again at once, with no other observation, answered and landed once; a later observation asks nothing', async (): Promise<void> => {
		const w = await world();
		w.before = (n): Promise<void> | void => (n === 1 ? cross(w) : undefined);
		await w.observe();
		await w.settle();
		expect(w.ends).to.deep.equal([LOCK_MOVED, 'answered']);
		expect(w.asked[1], 'the same confirm').to.deep.equal(w.asked[0]);
		expect(w.outcomes, 'two observations, nothing reported').to.deep.equal([
			'resolved',
			'resolved'
		]);
		expectLanded(w);
		await w.observe();
		await w.settle();
		expect(w.ends, 'not asked again').to.have.length(2);
		expectLanded(w);
	});

	it('S2 (red at base). refused twice in a row, each time crossed, it lands at the third ask', async (): Promise<void> => {
		const w = await world();
		w.before = (n): Promise<void> | void => (n <= 2 ? cross(w) : undefined);
		await w.observe();
		await w.settle();
		expect(w.ends).to.deep.equal([LOCK_MOVED, LOCK_MOVED, 'answered']);
		expect(w.asked[2], 'the same confirm').to.deep.equal(w.asked[0]);
		expect(w.outcomes, 'nothing reported').to.deep.equal([
			'resolved',
			'resolved',
			'resolved'
		]);
		expectLanded(w);
	});

	it(`S3 (red at base). the asks are bounded: with every call crossed, ${ATTEMPTS} asks and one report, by the newest observation; the next observation asks afresh and lands`, async (): Promise<void> => {
		const w = await world();
		let crossing = true;
		w.before = (n): Promise<void> | void =>
			// A run past the bound ends here, not in a loop.
			crossing && n < 4 * ATTEMPTS ? cross(w) : undefined;
		await w.observe();
		await w.settle();
		expect(w.ends).to.deep.equal(Array(ATTEMPTS).fill(LOCK_MOVED));
		expect(w.outcomes, 'one report, by the newest').to.deep.equal([
			...Array(ATTEMPTS).fill('resolved'),
			LOCK_MOVED
		]);
		expectUnlanded(w);
		crossing = false;
		await w.observe();
		await w.settle();
		expect(w.ends.slice(ATTEMPTS)).to.deep.equal(['answered']);
		expect(w.outcomes.at(-1)).to.equal('resolved');
		expectLanded(w);
	});

	it('S4 (pin, green at base). a refusal with another text is not asked again, though a newer observation crossed the call: that observation reports it, and the next observation asks', async (): Promise<void> => {
		const w = await world();
		w.before = (n): Promise<void> | void => (n === 1 ? cross(w) : undefined);
		w.refusal = (n): string | undefined => (n === 1 ? NOT_READY : undefined);
		await w.observe();
		await w.settle();
		expect(w.ends, 'not asked again').to.deep.equal([NOT_READY]);
		expect(w.outcomes).to.deep.equal(['resolved', NOT_READY]);
		expectUnlanded(w);
		await w.observe();
		await w.settle();
		expect(w.ends).to.deep.equal([NOT_READY, 'answered']);
		expectLanded(w);
	});

	it('S5 (red at base). the lock text with nothing moved during the call is not asked again: at the first ask, and at a retry; the next observation asks', async (): Promise<void> => {
		const w = await world();
		let refuse = true,
			crossNext = false;
		w.refusal = (): string | undefined => (refuse ? LOCK_MOVED : undefined);
		w.before = (): Promise<void> | void => {
			if (!crossNext) return;
			crossNext = false;
			return cross(w);
		};
		await w.observe();
		await w.settle();
		expect(w.ends, 'the first ask').to.deep.equal([LOCK_MOVED]);
		expect(w.outcomes, 'its own observation reports it').to.deep.equal([
			LOCK_MOVED
		]);
		expectUnlanded(w);
		// The next ask is crossed once, and its one retry by nothing.
		crossNext = true;
		await w.observe();
		await w.settle();
		expect(w.ends, 'one retry').to.deep.equal(Array(3).fill(LOCK_MOVED));
		expect(w.outcomes, 'the retrying observation reports it').to.deep.equal([
			LOCK_MOVED,
			'resolved',
			LOCK_MOVED
		]);
		expectUnlanded(w);
		refuse = false;
		await w.observe();
		await w.settle();
		expect(w.ends.at(-1)).to.equal('answered');
		expect(w.ends).to.have.length(4);
		expectLanded(w);
	});

	it('S6 (red at base). an answered confirm that a newer observation crossed after the lock check is not asked again: that observation lands it once', async (): Promise<void> => {
		const w = await world();
		w.after = (n): Promise<void> | void => (n === 1 ? cross(w) : undefined);
		await w.observe();
		await w.settle();
		expect(w.ends, 'asked once').to.deep.equal(['answered']);
		expect(w.outcomes).to.deep.equal(['resolved', 'resolved']);
		expectLanded(w);
	});

	it('S7 (pin, green at base). no retry is made by a newer observation that is no longer current at the refusal: nothing is reported, and the next observation asks', async (): Promise<void> => {
		const w = await world();
		let fresh = true;
		w.before = async (n): Promise<void> => {
			if (n !== 1) return;
			w.current = (): boolean => fresh;
			await cross(w);
			w.current = (): boolean => true;
			fresh = false;
		};
		await w.observe();
		await w.settle();
		expect(w.ends).to.deep.equal([LOCK_MOVED]);
		expect(w.outcomes, 'nothing reported').to.deep.equal([
			'resolved',
			'resolved'
		]);
		expectUnlanded(w);
		await w.observe();
		await w.settle();
		expect(w.ends).to.deep.equal([LOCK_MOVED, 'answered']);
		expectLanded(w);
	});

	it('S8 (red at base). two newer observations wait for the same refused call: only the newest asks again, once', async (): Promise<void> => {
		const w = await world();
		w.before = async (n): Promise<void> => {
			if (n !== 1) return;
			await cross(w);
			await cross(w);
		};
		await w.observe();
		await w.settle();
		expect(w.ends).to.deep.equal([LOCK_MOVED, 'answered']);
		expect(w.outcomes, 'nothing reported').to.deep.equal([
			'resolved',
			'resolved',
			'resolved'
		]);
		expectLanded(w);
	});

	it("S9 (pin, green at base). no retry is made while an asset update is in progress: the refusal is reported, and the retry at the update's end asks", async (): Promise<void> => {
		const w = await world();
		w.before = async (n): Promise<void> => {
			if (n !== 1) return;
			await cross(w);
			w.updating = true;
		};
		await w.observe();
		await w.settle();
		expect(w.ends).to.deep.equal([LOCK_MOVED]);
		expect(w.outcomes).to.deep.equal(['resolved', LOCK_MOVED]);
		expectUnlanded(w);
		w.updating = false;
		await w.retry();
		expect(w.ends).to.deep.equal([LOCK_MOVED, 'answered']);
		expectLanded(w);
	});

	it('S10 (pin, green at base). an entry dropped during the call, with no ticket move, is not asked again by the observation that waited: that observation reports the refusal', async (): Promise<void> => {
		const w = await world();
		w.before = async (n): Promise<void> => {
			if (n !== 1) return;
			await cross(w);
			w.drop();
		};
		await w.observe();
		await w.settle();
		expect(w.ends, 'not asked again').to.deep.equal([LOCK_MOVED]);
		expect(w.outcomes).to.deep.equal(['resolved', LOCK_MOVED]);
		expectUnlanded(w);
	});

	it('S11 (red at base and at 40ab35b4). an answer for an entry dropped after the lock check is not landed by the observation that waited', async (): Promise<void> => {
		const w = await world();
		w.after = async (n): Promise<void> => {
			if (n !== 1) return;
			await cross(w);
			w.drop();
		};
		await w.observe();
		await w.settle();
		expect(w.ends, 'asked once').to.deep.equal(['answered']);
		expect(w.outcomes).to.deep.equal(['resolved', 'resolved']);
		expectUnlanded(w);
	});

	it('S12 (pin, green at base). the lock text not at the end of the message is another refusal: not asked again, reported', async (): Promise<void> => {
		const w = await world();
		w.before = (n): Promise<void> | void => (n === 1 ? cross(w) : undefined);
		w.refusal = (n): string | undefined =>
			n === 1 ? LOCK_MOVED + ': try later' : undefined;
		await w.observe();
		await w.settle();
		expect(w.ends).to.deep.equal([LOCK_MOVED + ': try later']);
		expect(w.outcomes).to.deep.equal(['resolved', LOCK_MOVED + ': try later']);
		expectUnlanded(w);
	});
});
