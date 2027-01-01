/**
 * The store of a private final channel has every commitment that the peer can
 * send, of each kind of channel and on each of its fundings, by txid
 * (storage/final-peer-commitments.ts).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import {
	finalPeerCommitments,
	latestFinalPeerCommitments
} from '../../src/lightning/storage/final-peer-commitments';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	assetTypePair,
	plainTypePair,
	scratch,
	type Scratch
} from './helpers/channel-type-pairs';
import { assetRounds, plainRounds } from './helpers/channel-type-record';
import { startFunding } from './helpers/conversion-funding';
import {
	adoptBoth,
	assetEraSplice,
	convertAgain,
	eraSplice,
	expectPayment,
	fundEraSplice,
	lockRun,
	lockRunOf,
	mineChild,
	restartOver,
	splicedPlainPair
} from './helpers/conversion-lock';
import { conversionInit, STUB_COIN } from './helpers/conversion-managers';
import { exitWorld } from './helpers/final-exit-world';

interface IMessage {
	from: 0 | 1;
	name: string;
}
interface IPair {
	id: string;
	stores: SqliteStorage[];
	link: { taps: ((message: IMessage) => void)[] };
}

/** Tells what a read threw. */
const read = <T>(get: () => T): T | undefined => get();
const listOf = (txids: Buffer): string[] =>
	txids.toString('hex').match(/.{64}/g) ?? [];

/**
 * What each side of a pair can send as its commitment, at each message, and
 * whether the store of the other one has it: at once, and on the funding of a
 * splice from this other side's own signature of the splice on.
 */
class Commitments {
	/** By side: the txid, and the output that it spends. */
	readonly sent = [new Map<string, string>(), new Map<string, string>()];
	readonly unknown: string[] = [];
	/** Those that a side can send now and that are not among the likeliest of the other. */
	readonly unlikely: string[] = [];
	private readonly open = new Set<string>();

	constructor(private readonly pair: IPair) {
		pair.link.taps.push((message) => this.look(message));
	}

	look(message?: IMessage): void {
		const { id, stores } = this.pair;
		const eras = stores.map(
			(store) => finalBranchReaders(store)!.finalEraRecords(id).length
		);
		for (const side of [0, 1]) {
			const store = stores[1 - side];
			for (const { exit } of stores[side].loadFinalFundingExits(id)) {
				const tx = Transaction.fromBuffer(exit);
				const [{ hash, index }] = tx.ins;
				const at = `${Buffer.from(hash).reverse().toString('hex')}:${index}`;
				if (this.sent[side].has(tx.getId())) {
					// Also while the next one is on its way. Once the other side has
					// moved to another era, a block has the spend of the funding before.
					if (
						eras[1 - side] <= eras[side] &&
						!this.open.has(tx.getId()) &&
						!latestFinalPeerCommitments(store, id, [at]).includes(tx.getId())
					)
						this.unlikely.push(`${side}: ${tx.getId()} at ${at}`);
					continue;
				}
				this.sent[side].set(tx.getId(), at);
				this.open.add(tx.getId());
			}
			const signs =
				!message || (message.from !== side && message.name === 'tx_signatures');
			for (const [txid, at] of this.sent[side]) {
				if (!this.open.has(txid)) continue;
				const has =
					listOf(finalPeerCommitments(store, id, [at], read)).includes(txid) &&
					latestFinalPeerCommitments(store, id, [at]).includes(txid);
				const first =
					[...this.sent[side]].find(([, o]) => o === at)![0] === txid;
				if (has) this.open.delete(txid);
				else if (!first || signs)
					this.unknown.push(`${side}: ${txid} at ${at}`);
			}
		}
	}

	/** Those of a side that the other store does not have now, and how many it has. */
	end(side: number): { lost: string[]; count: number } {
		this.look();
		const { id, stores } = this.pair;
		const fundings = [...new Set(this.sent[side].values())];
		const known = fundings.map((at) =>
			listOf(finalPeerCommitments(stores[1 - side], id, [at], read))
		);
		return {
			lost: [...this.sent[side]]
				.filter(([txid, at]) => !known[fundings.indexOf(at)].includes(txid))
				.map(([txid]) => txid),
			count: this.sent[side].size
		};
	}
}

describe("the peer's commitments in the store of a final channel", function () {
	this.timeout(180_000);
	let s: Scratch;
	before(() => conversionInit());
	beforeEach(() => {
		s = scratch('final-commitments-');
	});
	afterEach(() => {
		STUB_COIN.salt = '';
		s.release();
	});

	it('has every commitment of the peer on each funding of a channel of bitcoin that is spliced and switched', async () => {
		const { p } = await splicedPlainPair(s, 'before');
		const seen = new Commitments(p as unknown as IPair);
		await expectPayment({ p }, 0, 'a');
		await startFunding(p);
		const run = await lockRunOf(p);
		await adoptBoth(run);
		await expectPayment(run, 1, 'b');
		await assetEraSplice(run, 'one');
		await expectPayment(run, 0, 'c');
		const { r2 } = await convertAgain(run, ' back');
		await adoptBoth(r2);
		await expectPayment(r2, 0, 'd');
		const child = await fundEraSplice(r2, 'two');
		await expectPayment(r2, 1, 'e');
		await mineChild(r2, child);
		await expectPayment(r2, 0, 'f');
		for (const side of [0, 1]) {
			const { lost, count } = seen.end(side);
			expect(lost).to.be.empty;
			expect(count).to.be.above(15);
		}
		expect(seen.unknown).to.be.empty;
		expect(seen.unlikely).to.be.empty;
	});

	it('has them of a channel of an asset, too', async () => {
		const run = await lockRun(s, 'asset');
		const seen = new Commitments(run.p as unknown as IPair);
		await adoptBoth(run);
		await expectPayment(run, 0, 'a');
		const one = await eraSplice(run, 'one');
		const { r2 } = await convertAgain(run, ' again');
		await adoptBoth(r2);
		await expectPayment(r2, 1, 'b');
		const two = await assetEraSplice(r2, 'two');
		await restartOver(r2, [
			[one.txid, one.height!],
			[two.txid, two.height!]
		]);
		for (const side of [0, 1]) {
			const { lost, count } = seen.end(side);
			expect(lost).to.be.empty;
			expect(count).to.be.above(8);
		}
		expect(seen.unknown).to.be.empty;
		expect(seen.unlikely).to.be.empty;
	});

	for (const [kind, open, update] of [
		['bitcoin', plainTypePair, plainRounds],
		['an asset', assetTypePair, assetRounds],
		['bitcoin that has no updates', (of: Scratch) => plainTypePair(of, 0, 1)]
	] as const)
		it(`has the one of the opening of a channel of ${kind}`, async () => {
			const { id, devices } = await open(s);
			const [{ store }, peer] = devices;
			const [{ exit }] = peer.store.loadFinalFundingExits(id);
			const tx = Transaction.fromBuffer(exit);
			const [{ hash, index }] = tx.ins;
			const at = [Buffer.from(hash).reverse().toString('hex') + ':' + index];
			const list = (): string[] =>
				listOf(finalPeerCommitments(store, id, at, read));
			expect(list()).to.deep.equal([tx.getId()]);
			expect(latestFinalPeerCommitments(store, id, at)).to.deep.equal(list());
			await update?.(devices, id, 1);
			expect(list()).to.include(tx.getId());
			expect(list().length > 1).to.equal(!!update);
		});

	it('gives the one that brings the peer the most last', async () => {
		const w = exitWorld(s, {
			rules: false,
			payments: [
				{ sat: 15_000, expiry: 220 },
				{ received: true, sat: 20_000, expiry: 260 }
			]
		});
		const { store, id } = w;
		const at = `${w.funding.getId()}:${w.fundingIndex}`;
		const { revoked, remote } = store.loadFinalResolutionStates(id)!;
		const balance = new Map(
			[...revoked, ...remote].map(({ tx, remoteBalanceMsat }) => [
				Transaction.fromBuffer(tx).getId(),
				remoteBalanceMsat
			])
		);
		const list = listOf(finalPeerCommitments(store, id, [at], read));
		const balances = list.map((txid) => balance.get(txid)!);
		expect(new Set(balances).size).to.be.above(1);
		expect(balances).to.deep.equal([...balances].sort((a, b) => Number(a - b)));
		expect(list).to.have.length(balance.size);
		expect(finalPeerCommitments(store, id, ['none'], read)).to.be.empty;
	});
});
