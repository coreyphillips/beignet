/**
 * Under mainnet's rules, which transactions of an asset channel go to the
 * server again after a tip's reads, from the wallet's own records: a splice
 * that both sides signed, a conversion that the channel has moved to, and a
 * close. And what a record that cannot be read holds back.
 */
import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { IFinalFundingRead } from '../../src/lightning/channel/final-resend';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { closed, run, start } from './helpers/asset-close-run';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { signatureRoundFixture } from './helpers/asset-splice-signature-round';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	lockRun,
	PAIRS,
	settleLong
} from './helpers/conversion-lock';
import { stuckRun, stuckRows, stuckVerdict } from './helpers/conversion-stuck';
import { conversionInit } from './helpers/conversion-managers';
import { exitWorld } from './helpers/final-exit-world';
import { records } from './helpers/final-network';

type Resend = typeof import('../../src/lightning/channel/final-resend');
type Point = { txid: string; outputIndex: number };

/** The rules on what goes again, or "not implemented" on a tree without them. */
function resend(): Resend {
	try {
		return require('../../src/lightning/channel/final-resend') as Resend;
	} catch {
		throw new Error('not implemented: src/lightning/channel/final-resend');
	}
}

/** A read that found the output unspent. */
const listed = (at: Point): IFinalFundingRead => ({
	...at,
	unspent: 5,
	known: true
});
/** A read whose history does not have the funding. */
const missing = (at: Point): IFinalFundingRead => ({ ...at, known: false });
/** A read whose history has the funding, spent in the mempool or not listed yet. */
const known = (at: Point): IFinalFundingRead => ({ ...at, known: true });
/** A read without an answer. */
const unread = (at: Point): IFinalFundingRead => ({ ...at });

/** The ids of what goes, and what a read of the store threw. */
function goes(
	store: SqliteStorage,
	id: string,
	reads: readonly IFinalFundingRead[]
): { sent: string[]; told: string[] } {
	const told: string[] = [];
	const sent = resend()
		.finalResends(store, id, reads, (read) => {
			try {
				return read();
			} catch (error) {
				told.push((error as Error).message);
				return undefined;
			}
		})
		.map((raw) => Transaction.fromBuffer(raw).getId());
	return { sent, told };
}

describe("Mainnet's rules: an asset channel's splice, conversion and close go again", function () {
	this.timeout(180_000);

	describe('a splice', () => {
		let dir: string;
		let t: ReturnType<typeof signatureRoundFixture>;
		beforeEach((): void => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-exit-moves-'));
			t = signatureRoundFixture(dir);
		});
		afterEach((): void => {
			for (const d of t.f.devices) d.store.close();
			fs.rmSync(dir, { recursive: true, force: true });
		});

		/** Side 0 has both sides' signatures of the splice only with `whole`. */
		async function released(whole: boolean): Promise<SqliteStorage> {
			t.construct();
			const [a, b] = [t.round(0), t.round(1)];
			const shares = (await Promise.all([
				a.signExitShares(t.hosts[0], t.ctx(0)),
				b.signExitShares(t.hosts[1], t.ctx(1))
			])) as [Buffer, Buffer];
			const left = await a.verifyExitShares(t.hosts[0], t.ctx(0), shares);
			const right = await b.verifyExitShares(t.hosts[1], t.ctx(1), shares);
			const [ours, theirs] = [
				a.commitmentSigned(left),
				b.commitmentSigned(right)
			];
			a.acceptCommitmentSigned(left, theirs);
			b.acceptCommitmentSigned(right, ours);
			await a.retainExits(t.hosts[0], t.ctx(0), left);
			await b.retainExits(t.hosts[1], t.ctx(1), right);
			const unspent = async (): Promise<'unspent'> => 'unspent';
			const first = await b.nextFunding(t.hosts[1], t.ctx(1), unspent);
			assert(first);
			if (!whole) return t.f.devices[1].store;
			a.receiveFunding(first);
			assert(await a.nextFunding(t.hosts[0], t.ctx(0), unspent));
			return t.f.devices[0].store;
		}

		it('goes while the server has its parent unspent and not the splice', async () => {
			const store = await released(true);
			const { layout, tx } = t.s;
			const parent = {
				txid: layout.parent.getId(),
				outputIndex: layout.parentIndex
			};
			const splice = { txid: tx.getId(), outputIndex: 0 };
			const at = (...reads: IFinalFundingRead[]): string[] => {
				const { sent, told } = goes(store, t.f.id, reads);
				expect(told).to.deep.equal([]);
				return sent;
			};
			expect(at(listed(parent), missing(splice))).to.deep.equal([splice.txid]);
			expect(at(listed(parent), listed(splice)), 'listed').to.deep.equal([]);
			expect(at(listed(parent), known(splice)), 'known').to.deep.equal([]);
			expect(at(listed(parent), unread(splice)), 'unread').to.deep.equal([]);
			expect(at(known(parent), missing(splice)), 'spent').to.deep.equal([]);
			expect(at(unread(parent), missing(splice))).to.deep.equal([]);
			expect(at(missing(splice)), 'its parent not read').to.deep.equal([]);
		});

		it("waits for the peer's signatures", async () => {
			const store = await released(false);
			const { layout, tx } = t.s;
			expect(
				goes(store, t.f.id, [
					listed({
						txid: layout.parent.getId(),
						outputIndex: layout.parentIndex
					}),
					missing({ txid: tx.getId(), outputIndex: 0 })
				])
			).to.deep.equal({ sent: [], told: [] });
		});
	});

	describe('a conversion', () => {
		let s: Scratch;
		beforeEach((): void => {
			s = scratch('final-exit-moves-');
		});
		afterEach((): void => s.release());

		for (const kind of PAIRS)
			it(`goes once ${
				kind === 'plain' ? 'a plain' : 'an asset'
			} channel has moved to it, from either side`, async () => {
				const r = await lockRun(s, kind);
				const parent = { txid: r.parent, outputIndex: r.parentIndex };
				const moved = { txid: r.cand, outputIndex: r.candIndex };
				const at = (i: 0 | 1, ...reads: IFinalFundingRead[]): string[] =>
					r.p.managers[i]
						.finalResends(r.p.id, reads)
						.map((raw) => Transaction.fromBuffer(raw).getId());
				for (const i of [0, 1] as const)
					records().turnOnMainnetRules(r.p.stores[i]);
				for (const i of [0, 1] as const)
					expect(
						at(i, listed(parent), missing(moved)),
						'pending'
					).to.deep.equal([]);
				await adoptBoth(r);
				for (const i of [0, 1] as const) {
					expect(at(i, listed(parent), missing(moved)), `${i}`).to.deep.equal([
						moved.txid
					]);
					expect(at(i, listed(parent), listed(moved))).to.deep.equal([]);
					expect(at(i, known(parent), missing(moved))).to.deep.equal([]);
				}
			});

		it('ends when another spend of its inputs made it impossible', async () => {
			const r = await stuckRun(s, 'plain');
			const reads = [
				listed({ txid: r.parent, outputIndex: r.parentIndex }),
				missing({ txid: r.cand, outputIndex: r.candIndex })
			];
			const store = r.p.stores[r.G];
			expect(goes(store, r.p.id, reads).sent).to.deep.equal([r.cand]);
			stuckVerdict(r, r.G);
			expect(stuckRows(r, r.G)).to.have.length(1);
			expect(goes(store, r.p.id, reads)).to.deep.equal({ sent: [], told: [] });
		});
	});

	describe('a close that both sides agreed on', () => {
		let s: Scratch;
		beforeEach((): void => {
			s = scratch('final-exit-moves-');
		});
		afterEach((): void => s.release());

		it('goes until the server has it, from either side', async () => {
			await withPaymentsSwitch(async () => {
				const r = await run(s, 6);
				expect(start(r, r.O).ok).to.equal(true);
				await settleLong(r.p);
				const close = closed(r);
				const [{ hash, index }] = close.ins;
				const at = {
					txid: Buffer.from(hash).reverse().toString('hex'),
					outputIndex: index
				};
				const txid = close.getId();
				for (const store of r.p.stores) {
					for (const read of [listed(at), unread(at)])
						expect(goes(store, r.p.id, [read])).to.deep.equal({
							sent: [txid],
							told: []
						});
					for (const height of [0, 9])
						expect(
							goes(store, r.p.id, [{ ...known(at), spentBy: { txid, height } }])
						).to.deep.equal({ sent: [], told: [] });
				}
			});
		});
	});

	describe('an attempt at a splice', () => {
		let s: Scratch;
		before((): void => {
			conversionInit();
		});
		beforeEach((): void => {
			s = scratch('final-exit-moves-');
		});
		afterEach((): void => s.release());

		it('does not go once a newer one replaced it, or it was given up', async () => {
			const w = exitWorld(s, { rules: true });
			const child = await w.splice();
			const first = child.clone();
			first.outs[0].value -= 1;
			const { store, id } = w;
			const [attempt] = store.loadFinalSpliceAttempts(id);
			const held = { ...attempt, funded: first.toHex() };
			const reads = [
				listed({ txid: w.funding.getId(), outputIndex: w.fundingIndex }),
				missing({ txid: first.getId(), outputIndex: 0 }),
				missing({ txid: child.getId(), outputIndex: 0 })
			];
			const sent = (...attempts: (typeof attempt)[]): string[] => {
				store.loadFinalSpliceAttempts = (): typeof attempts => attempts;
				return goes(store, id, reads).sent;
			};
			expect(sent(held)).to.deep.equal([first.getId()]);
			expect(sent(held, attempt)).to.deep.equal([child.getId()]);
			expect(sent({ ...held, aborted: 'given up' })).to.deep.equal([]);
		});
	});

	describe('a record that cannot be read', () => {
		let s: Scratch;
		before((): void => {
			conversionInit();
		});
		beforeEach((): void => {
			s = scratch('final-exit-moves-');
		});
		afterEach((): void => s.release());

		it('holds back what depends on it, and nothing else', async () => {
			const w = exitWorld(s, { rules: true });
			const child = await w.splice();
			const at = { txid: w.funding.getId(), outputIndex: w.fundingIndex };
			const reads = [
				listed(at),
				missing({ txid: child.getId(), outputIndex: 0 })
			];
			const { store, id } = w;
			expect(goes(store, id, reads).sent).to.deep.equal([child.getId()]);

			const requested = store.finalOpeningExitRequested.bind(store);
			store.finalOpeningExitRequested = (): never => {
				throw new Error('no exit');
			};
			expect(goes(store, id, reads), 'maybe an exit').to.deep.equal({
				sent: [],
				told: ['no exit']
			});
			store.finalOpeningExitRequested = requested;

			store.requestFinalOpeningExit(id, w.funding.getHash());
			store.loadFinalSpliceAttempts = (): never => {
				throw new Error('no splices');
			};
			expect(goes(store, id, reads), 'an exit').to.deep.equal({
				sent: [w.ours.getId()],
				told: ['no splices']
			});
		});
	});
});
