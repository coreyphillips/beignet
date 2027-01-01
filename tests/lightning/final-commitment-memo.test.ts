/**
 * Issue #2488: a read of a final channel derived the commitment at its
 * opening, and both commitments at the start of each splice it ever had, every
 * time. They follow from rows that no longer change, so a store keeps what it
 * derived. What a read checks stays as it was.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import sinon from 'sinon';
import * as commitments from '../../src/lightning/channel/final-opening-commitment';
import type { IFinalBalances } from '../../src/lightning/channel/final-opening-commitment';
import {
	commitmentMemo,
	deriveCommitment,
	keptCommitments,
	type CommitmentInputs
} from '../../src/lightning/storage/final-commitment-memo';
import { finalFundingLedgers } from '../../src/lightning/storage/final-funding-updates';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	plainTypePair,
	scratch,
	type IPlainTypePair
} from './helpers/channel-type-pairs';
import { plainUpdates, plainWire } from './helpers/final-plain-wire';

/** The private reader that every public read of a plain final channel goes through. */
interface IReader {
	finalUpdateView(id: string): {
		ctx: Parameters<typeof finalFundingLedgers>[0];
		state: Parameters<typeof finalFundingLedgers>[1];
		attempts: Parameters<typeof finalFundingLedgers>[2];
		views: ReturnType<typeof finalFundingLedgers>;
	};
}
const viewOf = (
	store: SqliteStorage,
	id: string
): ReturnType<IReader['finalUpdateView']> =>
	(store as unknown as IReader).finalUpdateView(id);

describe('What a final channel read derives is kept (issue #2488)', function () {
	this.timeout(60000);
	const s = scratch('final-commitment-memo-');
	const { held } = commitmentMemo;
	afterEach(() => {
		sinon.restore();
		commitmentMemo.held = held;
	});

	/** One plain channel with `splices` adopted splices, and no payment since. */
	async function spliced(splices = 1): Promise<IPlainTypePair> {
		const pair = plainTypePair(s, 0);
		const wire = plainWire(pair.stores, pair.sides, pair.id);
		for (let n = 0; n < splices; n++) {
			await wire.spliceOut();
			const child = Transaction.fromHex(
				pair.stores[0].loadFinalSpliceAttempts(pair.id)[n].funded!
			);
			wire.adopt(child);
			for (const depth of wire.depths) depth.add(child.getId());
		}
		wire.destroy();
		return pair;
	}
	const derived = (f: () => unknown): CommitmentInputs[] => {
		const spy = sinon.spy(commitments, 'buildFinalCommitmentView');
		try {
			f();
			return spy.args as CommitmentInputs[];
		} finally {
			spy.restore();
		}
	};

	it('a second read derives nothing, and says the same', async () => {
		const pair = await spliced();
		for (const i of [0, 1]) {
			const store = pair.restart(i);
			const reads: [string, () => unknown][] = [
				['status', () => store.loadFinalUpdateStatus(pair.id)],
				[
					'what the watcher reads',
					() => store.loadFinalResolutionStates(pair.id)
				],
				['the views', () => viewOf(store, pair.id).views.map((v) => v.s)]
			];
			let first: unknown[] = [];
			expect(
				derived(() => (first = reads.map(([, read]) => read()))),
				'the opening, and both sides of the splice'
			).to.have.length(3);
			reads.forEach(([name, read], n) => {
				let again: unknown;
				expect(
					derived(() => (again = read())),
					name
				).to.have.length(0);
				expect(again, name).to.deep.equal(first[n]);
			});
		}
	});

	it('each splice is derived once', async () => {
		const pair = await spliced(3);
		const store = pair.restart(0);
		const read = (): unknown => store.loadFinalUpdateStatus(pair.id);
		expect(derived(read)).to.have.length(1 + 3 * 2);
		expect(derived(read)).to.have.length(0);
	});

	it('a payment after the splice works on what was kept, and a fresh read agrees', async () => {
		const pair = await spliced();
		for (const i of [0, 1]) pair.restart(i);
		for (const store of pair.stores) store.loadFinalUpdateStatus(pair.id);
		const updates = plainUpdates(pair.stores, pair.sides, pair.id);
		updates.add();
		updates.fulfill();
		for (const i of [0, 1]) {
			const warm = [
				pair.stores[i].loadFinalUpdateStatus(pair.id),
				pair.stores[i].loadFinalResolutionStates(pair.id)
			];
			const store = pair.restart(i);
			expect([
				store.loadFinalUpdateStatus(pair.id),
				store.loadFinalResolutionStates(pair.id)
			]).to.deep.equal(warm);
		}
	});

	it('a read hands out objects of its own', async () => {
		const pair = await spliced();
		const store = pair.restart(0);
		const read = (): string =>
			JSON.stringify(viewOf(store, pair.id).views.map((v) => v.s));
		const before = read();
		const [view] = viewOf(store, pair.id).views;
		view.s.remote.tx = '00';
		view.s.locked.local = '1';
		view.s.local.nextNonce.pub = '00';
		expect(read()).to.equal(before);
	});

	it('an exit that does not fit is refused, whatever is kept', async () => {
		const pair = await spliced();
		const store = pair.restart(0);
		store.loadFinalUpdateStatus(pair.id);
		const again = (
			change: (c: {
				localExit: string;
				localDelta: string;
				peerDelta: string;
			}) => void
		): (() => unknown) => {
			const { ctx, attempts } = viewOf(store, pair.id);
			const { state } = viewOf(store, pair.id);
			delete state.alternatives;
			const copy = JSON.parse(JSON.stringify(attempts));
			change(copy[0].candidate);
			return () => finalFundingLedgers(ctx, state, copy);
		};
		expect(again(() => {})).to.not.throw();
		expect(
			again((c) => {
				const tx = Transaction.fromHex(c.localExit);
				tx.ins[0].witness[0][10] ^= 1;
				c.localExit = tx.toHex();
			})
		).to.throw('Invalid splice commitment exit signature');
		expect(
			again((c) => {
				c.localDelta = (BigInt(c.localDelta) - 1n).toString();
				c.peerDelta = (BigInt(c.peerDelta) + 1n).toString();
			})
		).to.throw('Splice exit does not match the local commitment');
	});

	it('each input counts', async () => {
		const pair = await spliced();
		const store = pair.restart(0);
		const calls = derived(() => store.loadFinalUpdateStatus(pair.id));
		const inputs = calls[2];
		const [candidate, terms, owner, , height, balances, , funding] = inputs;
		const but = (changes: Record<number, unknown>): CommitmentInputs =>
			Array.from({ length: 9 }, (_, n) =>
				n in changes ? changes[n] : inputs[n]
			) as unknown as CommitmentInputs;
		const less = (sats: bigint, peer = 0n): IFinalBalances => ({
			localBalanceMsat: balances.localBalanceMsat - sats * 1000n,
			remoteBalanceMsat: balances.remoteBalanceMsat + peer * 1000n
		});
		const otherFunding = Transaction.fromHex(funding!.fundingTxHex);
		otherFunding.locktime++;
		const variants: CommitmentInputs[] = [
			inputs,
			but({ 1: { ...terms, localToSelfDelay: terms.localToSelfDelay + 1 } }),
			but({ 1: { ...terms, commitmentFeeratePerKw: 300 } }),
			but({ 2: owner === 'local' ? 'remote' : 'local' }),
			but({ 3: Buffer.from(terms.localBasepoints.htlcBasepoint, 'hex') }),
			but({ 4: height + 1n }),
			but({ 5: less(1n, 1n) }),
			but({
				5: less(2000n),
				6: [
					{
						id: 0n,
						offeredBy: 'local',
						amountMsat: 2_000_000n,
						paymentHash: Buffer.alloc(32, 7),
						cltvExpiry: 500
					}
				]
			}),
			but({ 7: { ...funding!, fundingTxHex: otherFunding.toHex() } }),
			but({ 8: { channelType: candidate.channelType } })
		];
		const plain = variants.map((v) => deriveCommitment(...v).toHex());
		const kept = keptCommitments();
		const spy = sinon.spy(commitments, 'buildFinalCommitmentView');
		for (const round of ['derived', 'kept'])
			variants.forEach((v, n) =>
				expect(kept(...v).toHex(), `${round} ${n}`).to.equal(plain[n])
			);
		expect(spy.callCount).to.equal(variants.length);
		expect(new Set(plain.slice(0, 9)).size, 'they differ').to.equal(9);
		for (const channelType of ['', '00'])
			expect(
				() => kept(...but({ 8: { channelType } })),
				channelType
			).to.throw();
	});

	it('what is refused is not kept', async () => {
		const pair = await spliced();
		const store = pair.restart(0);
		const [inputs] = derived(() => store.loadFinalUpdateStatus(pair.id));
		const bad = [...inputs] as CommitmentInputs;
		bad[4] = -1n;
		const kept = keptCommitments();
		const spy = sinon.spy(commitments, 'buildFinalCommitmentView');
		for (let n = 0; n < 2; n++) expect(() => kept(...bad)).to.throw();
		expect(spy.callCount).to.equal(2);
	});

	it('past the bound the one used longest ago goes', async () => {
		const pair = await spliced();
		const store = pair.restart(0);
		const [a, b, c] = derived(() => store.loadFinalUpdateStatus(pair.id));
		commitmentMemo.held = 2;
		const kept = keptCommitments();
		const spy = sinon.spy(commitments, 'buildFinalCommitmentView');
		const took = (v: CommitmentInputs): number => {
			const before = spy.callCount;
			kept(...v);
			return spy.callCount - before;
		};
		expect([a, b, a, c, a, b].map(took)).to.deep.equal([1, 1, 0, 1, 0, 1]);
	});
});
