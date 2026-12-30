/**
 * A wallet host that needs a little more than three minutes to check a
 * conversion's funding in its block (see slow-wallet-host.test.ts, which has
 * the asset splice and the opening). The conversions here are to an asset, but
 * for one to bitcoin: what ends a call does not depend on the parent's type.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { scratch } from './helpers/channel-type-pairs';
import {
	adopted,
	confirmedRows,
	LOCK_TEXTS,
	lockKinds,
	lockRun,
	lockSide,
	PAIRS,
	remine,
	reportsOf,
	retractsOf,
	type ILockRun
} from './helpers/conversion-lock';
import {
	candidateTx,
	exitOn,
	forceExit,
	TwoExitBackend
} from './helpers/conversion-two-exits';
import {
	LOCK_MOVED,
	SLOW,
	SlowHost,
	tick,
	TWO_TIPS
} from './helpers/slow-host';

describe('A slow wallet host of a conversion', function () {
	this.timeout(60000);
	const s = scratch('slow-wallet-host-conversion-');
	after(() => s.release());
	let r: ILockRun, i: 0 | 1, host: SlowHost;
	let watcher: ChainWatcher, backend: TwoExitBackend;
	/** How many of the server's next answers are errors: the coins of a script, a block's proof. */
	let failing: number, unproved: number;
	let blocks: { [name: string]: string };
	/** The rows of `lockKinds` that `lockRun` left before the case. */
	let before: number;

	/** The server lists the candidate at `height`, unspent (0: in the mempool). */
	const list = (height: number): void => {
		const { script, value } = candidateTx(r).outs[r.candIndex];
		const hash = computeScriptHash(script);
		backend.setHistory(hash, [{ txid: r.cand, height }]);
		backend.coins.set(hash, [
			{
				txid: r.cand,
				outputIndex: r.candIndex,
				valueSat: value,
				height
			}
		]);
	};
	/** Side i's watcher over the run's headers, with the candidate mined and unspent. */
	const watch = async (): Promise<void> => {
		const tx = candidateTx(r);
		const out = tx.outs[r.candIndex];
		backend = new TwoExitBackend().withHeaders(r.chain);
		backend.setTransaction(tx);
		list(r.height);
		const listUnspent = backend.listUnspent.bind(backend);
		backend.listUnspent = async (
			hash
		): ReturnType<TwoExitBackend['listUnspent']> => {
			if (!failing) return listUnspent(hash);
			failing--;
			throw new Error('The server is busy');
		};
		const prove = backend.getAssetSpliceInclusion!.bind(backend);
		backend.getAssetSpliceInclusion = async (
			...of
		): ReturnType<typeof prove> => {
			if (!unproved) return prove(...of);
			unproved--;
			throw new Error('The server is busy');
		};
		watcher = new ChainWatcher({
			backend,
			channelManager: r.p.managers[i]
		});
		watcher.on('error', (): void => undefined);
		await watcher.start();
		backend.newBlock(r.chain.tipHeight);
		void watcher.watchFinalFundingOutput(
			r.p.channelId,
			r.cand,
			r.candIndex,
			1,
			out.script,
			out.value,
			true
		);
		await tick();
	};
	const restart = async (): Promise<void> => {
		watcher.stop();
		await r.p.restart(i);
		await watch();
	};
	/** The next blocks, of which the wallet hears the last one. */
	const grow = async (by: number, linked = by === 1): Promise<void> => {
		r.chain.extend(r.chain.tipHeight + by);
		backend.newBlock(r.chain.tipHeight, linked);
		await tick();
	};
	const twoTips = (linked: [boolean, boolean]): void => {
		const tip = r.chain.tipHeight;
		r.chain.extend(tip + 2);
		linked.forEach((l, n): void => backend.newBlock(tip + 1 + n, l));
	};
	/** Another branch wins, with the candidate in another block or in none. The answer is the way back. */
	const branch = async (
		other: 'block' | 'none',
		linked = false
	): Promise<() => Promise<void>> => {
		const back = r.chain.keep();
		if (other === 'block') blocks.elsewhere = remine(r).after;
		else {
			r.chain.vanish(r.cand);
			list(0);
		}
		await grow(1, linked);
		return async (): Promise<void> => {
			back();
			list(r.height);
			await grow(3, linked);
		};
	};
	/** The peer's exit spends the candidate in the next block. */
	const close = async (): Promise<void> => {
		const exit = Transaction.fromBuffer(exitOn(r, (1 - i) as 0 | 1, r.cand));
		const script = computeScriptHash(candidateTx(r).outs[r.candIndex].script);
		backend.setTransaction(exit);
		backend.coins.set(script, []);
		backend.setHistory(script, [
			{ txid: r.cand, height: r.height },
			{ txid: exit.getId(), height: r.chain.tipHeight + 1 }
		]);
		await grow(1);
		await tick(100);
	};
	const rows = (): string[] => lockKinds(r, i).slice(before);
	const confirmed = (): number => confirmedRows(r, i).length;

	/** What can come while the host works and leaves the funding in its block. */
	const MEANWHILE: { [what: string]: () => Promise<void> } = {
		'nothing but rechecks': async (): Promise<void> => undefined,
		'a new block': (): Promise<void> => grow(1),
		'two blocks, of which the wallet hears the second': (): Promise<void> =>
			grow(2),
		'a recheck the server does not answer': async (): Promise<void> => {
			failing = 1;
		}
	};

	const begin = async (kind: (typeof PAIRS)[number]): Promise<void> => {
		r = await lockRun(s, kind);
		i = r.K;
		failing = unproved = 0;
		before = lockKinds(r, i).length;
		blocks = { here: r.chain.hashAt(r.height) };
		host = new SlowHost();
		r.p.hosts[i].lockVerify = (ctx): Promise<void> =>
			host.answer('verify', ctx as never);
		r.p.hosts[i].lockConfirm = (ctx): Promise<void> =>
			host.answer('confirm', ctx as never);
		r.p.hosts[i].lockRetract = (ctx): Promise<void> =>
			host.answer('retract', ctx as never);
	};
	afterEach(() => {
		watcher?.stop();
		host.stop();
	});
	const peerLock = (): Promise<string> =>
		lockSide(r, (1 - i) as 0 | 1, { report: false });
	const adopt = async (): Promise<void> => {
		host.takes = { confirm: SLOW };
		await watch();
		await peerLock();
		expect(adopted(r, i)).to.equal(true);
		expect(host.times('confirm')).to.deep.equal([0]);
	};

	describe('to bitcoin', () => {
		beforeEach(() => begin('asset'));

		it("gets its answers in with the peer's lock and new blocks meanwhile, asked once for each", async () => {
			host.takes = { verify: SLOW, confirm: SLOW };
			await watch();
			await host.until(100);
			await peerLock();
			await grow(1);
			await host.until(300);
			expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
			expect(adopted(r, i)).to.equal(true);
			await grow(1);
			await host.until(450);
			expect(host.ends('confirm', blocks)).to.deep.equal([
				'190 here: answered'
			]);
			expect(confirmed()).to.equal(1);
		});
	});

	describe('that verifies the funding', () => {
		beforeEach(async () => {
			await begin('plain');
			host.takes = { verify: SLOW };
		});

		for (const [what, happens] of Object.entries(MEANWHILE))
			it(`gets its answer in with ${what} meanwhile, asked once`, async () => {
				await watch();
				await host.until(100);
				await happens();
				await host.until(250);
				expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows()).to.deep.equal(['local']);
			});

		it("gets its answer in with the peer's lock meanwhile, asked once, and the conversion is adopted", async () => {
			await watch();
			await host.until(100);
			await peerLock();
			await host.until(250);
			expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
			expect(rows()).to.have.members(['peer', 'local']);
			expect(adopted(r, i)).to.equal(true);
			expect(confirmed()).to.equal(1);
		});

		it('has an answer that comes while no check is current heard by the next', async () => {
			await watch();
			await host.until(170);
			failing = 1;
			await host.until(200);
			expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
			expect(rows(), 'before the next check').to.deep.equal([]);
			await host.until(250);
			expect(rows()).to.deep.equal(['local']);
			expect(host.asked('verify')).to.have.length(1);
		});

		it('gets its answer in though it needed more than an hour, asked once', async () => {
			host.takes = { verify: 3700 * 1000 };
			await watch();
			await host.until(3750);
			expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
			expect(rows()).to.deep.equal(['local']);
		});

		it('has its refusal reported, once, and is asked again at the next check', async () => {
			host.refuses = { verify: 'The proof does not verify' };
			await watch();
			await host.until(230);
			expect(host.times('verify')).to.deep.equal([0]);
			expect(reportsOf(r, i, LOCK_TEXTS.verifyFailed)).to.deep.equal([
				LOCK_TEXTS.verifyFailed + 'The proof does not verify'
			]);
			host.refuses = {};
			await host.until(500);
			expect(host.times('verify')).to.deep.equal([0, 240]);
			expect(rows()).to.deep.equal(['local']);
		});

		it('is asked again at once when a new block came before its refusal', async () => {
			host.refuses = { verify: 'The block is not deep enough' };
			await watch();
			await host.until(100);
			host.refuses = {};
			await grow(1);
			await host.until(400);
			expect(reportsOf(r, i, LOCK_TEXTS.verifyFailed)).to.deep.equal([]);
			expect(host.times('verify')).to.deep.equal([0, 190]);
			expect(rows()).to.deep.equal(['local']);
		});

		it('is asked again at a start, and the answer to the wallet before it is nothing to the new one', async () => {
			await watch();
			await host.until(100);
			await restart();
			await host.until(280);
			expect(rows(), 'the old answer came').to.deep.equal([]);
			await host.until(350);
			expect(host.times('verify')).to.deep.equal([0, 100]);
			expect(rows()).to.deep.equal(['local']);
		});

		it('does not lock on its answer for a block that was replaced meanwhile, and is asked for the new one', async () => {
			await watch();
			await host.until(100);
			blocks.elsewhere = remine(r).after;
			await grow(1, false);
			await host.until(280);
			expect(rows(), 'the old answer came').to.deep.equal([]);
			await host.until(450);
			expect(
				host.ends('verify', blocks).map((e) => e.split(' ')[1])
			).to.deep.equal(['here:', 'elsewhere:']);
			expect(rows()).to.deep.equal(['local']);
		});

		it('is asked again when the output was spent for a while', async () => {
			await watch();
			await host.until(100);
			const coins = new Map(backend.coins);
			backend.coins.clear();
			await host.until(130);
			backend.coins = coins;
			await host.until(400);
			expect(host.times('verify')).to.deep.equal([0, 190]);
			expect(rows()).to.deep.equal(['local']);
		});

		it('does not lock once our exit was requested meanwhile, and is asked no more', async () => {
			await watch();
			await host.until(100);
			expect(forceExit(r, i).ok, 'the exit').to.equal(true);
			await host.until(500);
			expect(host.times('verify')).to.deep.equal([0]);
			expect(rows()).to.deep.equal([]);
		});

		it('does not lock once a close spent the funding meanwhile, and is asked no more', async () => {
			await watch();
			await host.until(100);
			await close();
			await host.until(500);
			expect(host.times('verify')).to.deep.equal([0]);
			expect(rows()).to.deep.equal([]);
		});

		for (const [what, linked] of Object.entries(TWO_TIPS))
			it(`does not lock on its answer for a block that ${what} replaced`, async () => {
				await watch();
				await host.until(100);
				blocks.elsewhere = remine(r).after;
				twoTips(linked);
				await tick();
				await host.until(280);
				expect(rows(), 'the old answer came').to.deep.equal([]);
				await host.until(450);
				expect(host.ends('verify', blocks)).to.deep.equal([
					'0 here: answered',
					'190 elsewhere: answered'
				]);
				expect(rows()).to.deep.equal(['local']);
			});

		for (const other of ['block', 'none'] as const)
			it(`gets its answer in when the funding was in ${
				other === 'block' ? 'another' : 'no'
			} block meanwhile and is in the first one again`, async () => {
				await watch();
				await host.until(100);
				const back = await branch(other);
				await host.until(130);
				await back();
				await host.until(250);
				expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows()).to.deep.equal(['local']);
			});
	});

	describe('that confirms the funding', () => {
		beforeEach(() => begin('plain'));

		for (const [what, happens] of Object.entries(MEANWHILE))
			it(`gets its answer in with ${what} meanwhile, asked once`, async () => {
				await adopt();
				await host.until(100);
				await happens();
				await host.until(250);
				expect(host.ends('confirm', blocks)).to.deep.equal([
					'0 here: answered'
				]);
				expect(confirmed()).to.equal(1);
			});

		it('gets its answer in though the last check got no proof', async () => {
			await adopt();
			await host.until(170);
			unproved = 1;
			await host.until(250);
			expect(host.ends('confirm', blocks)).to.deep.equal(['0 here: answered']);
			expect(confirmed()).to.equal(1);
		});

		it('is asked again at a start, and confirms once', async () => {
			await adopt();
			await host.until(100);
			await restart();
			await host.until(350);
			expect(host.times('confirm')).to.deep.equal([0, 100]);
			expect(confirmed()).to.equal(1);
		});

		it('confirms nothing at a block that was replaced meanwhile', async () => {
			await adopt();
			await host.until(100);
			remine(r);
			await grow(1, false);
			await host.until(450);
			expect(host.ends('confirm', blocks)).to.deep.equal([
				'0 here: ' + LOCK_MOVED
			]);
			expect(confirmed()).to.equal(0);
			expect(rows().at(-1)).to.equal('reconcile');
			expect(retractsOf(r, i)).to.not.be.empty;
		});

		it('is asked again once a close spent the funding meanwhile', async () => {
			await adopt();
			await host.until(100);
			await close();
			await host.until(500);
			expect(host.ends('confirm', blocks)).to.deep.equal([
				'0 here: ' + LOCK_MOVED,
				'190 here: answered'
			]);
			expect(confirmed()).to.equal(1);
		});

		for (const [what, linked] of Object.entries(TWO_TIPS)) {
			it(`reads no lock after ${what}, until a check finds the funding in its block`, async () => {
				await adopt();
				await host.until(100);
				const [call] = host.asked('confirm');
				expect(call.holds(), 'before them').to.equal(true);
				unproved = 1;
				twoTips(linked);
				expect(call.holds(), 'in the same turn').to.equal(false);
				await host.until(110);
				expect(call.holds(), 'after a check without a proof').to.equal(false);
				await host.until(125);
				expect(call.holds(), 'after one with it').to.equal(true);
				await host.until(250);
				expect(host.ends('confirm', blocks)).to.deep.equal([
					'0 here: answered'
				]);
				expect(confirmed()).to.equal(1);
			});

			it(`reads no lock again after ${what} replaced the block`, async () => {
				await adopt();
				await host.until(100);
				const [call] = host.asked('confirm');
				remine(r);
				twoTips(linked);
				expect(call.holds(), 'in the same turn').to.equal(false);
				await host.until(180);
				expect(call.holds(), 'after two checks').to.equal(false);
				await host.until(450);
				expect(host.ends('confirm', blocks)).to.deep.equal([
					'0 here: ' + LOCK_MOVED
				]);
				expect(confirmed()).to.equal(0);
				expect(rows().at(-1)).to.equal('reconcile');
			});
		}

		it('confirms nothing once the funding was in another block meanwhile, though it is in the first one again', async () => {
			await adopt();
			await host.until(100);
			const [call] = host.asked('confirm');
			const back = await branch('block');
			await host.until(130);
			await back();
			expect(call.holds(), 'in its block again').to.equal(false);
			await host.until(450);
			expect(host.ends('confirm', blocks)).to.deep.equal([
				'0 here: ' + LOCK_MOVED
			]);
			expect(confirmed()).to.equal(0);
			expect(rows().at(-1)).to.equal('reconcile');
		});

		for (const linked of [false, true])
			it(`gets its answer in when the server had the funding in no block meanwhile, at a tip that ${
				linked ? 'is' : 'may not be'
			} on the last one, and has it in that one again`, async () => {
				await adopt();
				await host.until(100);
				const [call] = host.asked('confirm');
				const back = await branch('none', linked);
				expect(call.holds(), 'in no block').to.equal(false);
				await host.until(130);
				await back();
				expect(call.holds(), 'in its block again').to.equal(true);
				await host.until(250);
				expect(host.ends('confirm', blocks)).to.deep.equal([
					'0 here: answered'
				]);
				expect(confirmed()).to.equal(1);
			});

		it('has what it wrote as the tip changed counted, asked once', async () => {
			await adopt();
			host.atWrite.confirm = (): void => void grow(1, false);
			await host.until(400);
			expect(host.ends('confirm', blocks)).to.deep.equal(['0 here: answered']);
			expect(confirmed()).to.equal(1);
			expect(host.asked('retract')).to.be.empty;
			expect([...host.kept]).to.deep.equal([blocks.here]);
		});

		it('has what it wrote as the funding left the block taken back', async () => {
			await adopt();
			host.atWrite.confirm = (): void => {
				remine(r);
				void grow(1, false);
			};
			await host.until(400);
			expect(host.ends('confirm', blocks)).to.deep.equal(['0 here: answered']);
			expect(rows().at(-1)).to.equal('reconcile');
			expect(host.ends('retract', blocks)).to.deep.equal([
				'190 here: answered'
			]);
			expect([...host.kept]).to.be.empty;
		});
	});
});
