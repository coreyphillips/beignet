/**
 * A private final channel under mainnet's rules while the server has no answer
 * for the history of its funding: a spend of it is found by its txid, and is
 * handled as any other.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { assetClose, switchClose } from './helpers/closed-asset';
import type { Watched } from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	named,
	sent,
	type ExitWorld,
	type IExitWorldOptions
} from './helpers/final-exit-world';
import { meet, olderAsset, olderPlain, PAID } from './helpers/older-data';

const PAYMENTS = [
	{ sat: 15_000, expiry: 220 },
	{ received: true, sat: 20_000, expiry: 260 }
];

interface IOpened {
	options: Partial<IExitWorldOptions>;
	before(w: ExitWorld): void;
}

describe('a final channel while the server has no answer for the funding', function () {
	this.timeout(180_000);
	let s: Scratch;
	let world: ExitWorld | undefined;
	before(() => conversionInit());
	beforeEach(() => {
		s = scratch('final-unread-');
	});
	afterEach(() => {
		world?.stop();
		world = undefined;
		s.release();
	});

	type Reads = readonly string[] | undefined;
	const LIST: Reads = ['listUnspent'];
	const open = async (reads: Reads, rules = true): Promise<ExitWorld> => {
		world?.stop();
		world = exitWorld(s, { rules, byTxid: true, payments: PAYMENTS });
		await world.start();
		world.leaveUnread(world.funding, world.fundingIndex, reads);
		await world.minute();
		world.take();
		return world;
	};
	/** The channel's row. Each world has its own keys, so an id is only that. */
	const row = ({ row: { state, closeStatus } }: ExitWorld): unknown =>
		JSON.parse(
			JSON.stringify({ state, closeStatus }).replace(/[0-9a-f]{64}/g, 'an id')
		);

	for (const which of ['peersOld', 'peers', 'ours'] as const)
		it(`${which}: seen in its block, and claimed as where the history has an answer`, async () => {
			const run = async (reads: Reads): Promise<unknown[]> => {
				const w = await open(reads);
				await w.mine(w[which]);
				const seen = [row(w)];
				await w.block(21);
				const out = w
					.take()
					.filter(({ txid }) => txid)
					.map(({ height, what, said }) => `${height} ${what}: ${said}`);
				return [...seen, row(w), out];
			};
			const answered = await run(LIST);
			expect(world!.questions).to.be.empty;
			expect(world!.row.closeStatus?.closingTxid).to.equal(
				world![which].getId()
			);
			expect(answered[0]).to.have.nested.property(
				'closeStatus.confirmationHeight',
				201
			);
			expect(answered[2]).to.not.be.empty;
			expect(await run(undefined)).to.deep.equal(answered);
			expect(world!.questions.slice(-10)).to.deep.equal(
				Array(10).fill([world![which].getId()])
			);
		});

	it('forgets the close that it found once the server lists the funding again', async () => {
		const run = async (reads: Reads): Promise<unknown[]> => {
			const w = await open(reads);
			await w.mine(w.peers);
			await w.block();
			const seen = [row(w)];
			await w.reorganise(3, true);
			w.answerAll();
			await w.block(2);
			expect(w.forceClose()).to.deep.equal({ ok: true });
			w.leaveUnread(w.funding, w.fundingIndex, reads);
			w.questions.length = 0;
			for (let i = 0; i < 3; i++) {
				w.forgetAll();
				w.take();
				await w.block();
				// One read without an answer starts nothing, as at first.
				if (!i) expect(w.questions).to.be.empty;
				seen.push(row(w), sent(w.take()));
			}
			return seen;
		};
		const answered = await run(LIST);
		expect(answered[0]).to.have.nested.property('closeStatus.closer', 'remote');
		for (const at of [2, 4, 6])
			expect(answered[at]).to.include('our commitment');
		expect(await run(undefined)).to.deep.equal(answered);
		expect(world!.questions).to.not.be.empty;
	});

	it('asks for the close on record first after a start', async () => {
		const w = await open(undefined);
		await w.minute();
		await w.mine(w.peersOld);
		await w.start();
		w.questions.length = 0;
		await w.block(2);
		expect(w.questions[0][0]).to.equal(w.peersOld.getId());
		expect(w.row.closeStatus).to.include({
			closingTxid: w.peersOld.getId(),
			confirmationHeight: 201
		});
	});

	/** A channel whose data here is older than the peer's, which has said so. */
	const older = {
		'an old state that the data has': (options: object) =>
			olderPlain(s, {
				rounds: [1, 1],
				payments: [PAYMENTS[0]],
				options,
				act: meet
			}),
		'a state that the data does not have': (options: object) =>
			olderPlain(s, { ...PAID, options, act: meet }),
		'such a one of an asset channel': (options: object) =>
			olderAsset(s, { options, act: meet })
	};
	for (const [which, make] of Object.entries(older))
		it(`finds the peer's close where the data here is older than the peer's: ${which}`, async () => {
			const run = async (silent: boolean): Promise<unknown[]> => {
				const x = await make({ rules: true, byTxid: true });
				const w = (world = x.w);
				w.proveBlocks();
				if (silent) w.leaveUnread(w.funding, w.fundingIndex, undefined);
				w.take();
				for (let i = 0; i < 3; i++) await w.minute();
				// Told once, when the peer said it.
				const told = w.take().map(({ said }) => said);
				expect(told.join()).to.not.include('later commitment');
				w.chain.admit(
					which === Object.keys(older)[0]
						? w.peersOld
						: named(w, "the peer's latest commitment")
				);
				const lines = [x.line];
				for (let i = 0; i < 8; i++) {
					await x.mine(1);
					lines.push(x.line);
				}
				w.stop();
				return [...lines, sent(w.take())];
			};
			const answered = await run(false);
			expect(answered[1]).to.match(/^FORCE_CLOSED older .* 201 sweeping/);
			expect(await run(true)).to.deep.equal(answered);
		});

	it('asks for nothing without the rules, nor while the history has an answer', async () => {
		// All reads of the funding, and the history alone.
		for (const reads of [undefined, ['getScriptHashHistory']]) {
			const w = await open(reads, false);
			await w.mine(w.peersOld);
			await w.block(3);
			expect(w.questions).to.be.empty;
			expect(w.sends()).to.be.empty;
		}

		const v = await open(LIST);
		v.answerAll();
		await v.block(3);
		await v.mine(v.peers);
		await v.block(3);
		expect(v.questions).to.be.empty;
	});

	for (const lock of [false, true])
		it(`finds the splice that spends the funding, and a close on ${
			lock ? 'the funding that both sides moved to' : 'either of the two'
		}`, async () => {
			const w = (world = exitWorld(s, { rules: true, byTxid: true }));
			const child = await w.splice(lock);
			const [, peer] = w.pair.stores;
			const onChild = peer
				.loadFinalFundingExits(w.id)
				.map(({ exit }) => Transaction.fromBuffer(exit))
				.find(({ ins }) => ins[0].hash.equals(child.getHash()))!;
			await w.start();
			w.leaveUnread(w.funding, w.fundingIndex);
			w.leaveUnread(child, onChild.ins[0].index);
			await w.minute();
			await w.minute();
			if (!lock) {
				w.forgetAll();
				await w.mine(w.peers);
				expect(w.row.closeStatus?.closingTxid).to.equal(w.peers.getId());
				await w.reorganise(1, true);
				w.forgetAll();
				await w.block(2);
			}
			w.chain.seed(child);
			w.questions.length = 0;
			await w.block(2);
			expect(w.questions.flat()).to.include.members([
				child.getId(),
				onChild.getId()
			]);
			w.take();
			await w.mine(onChild);
			await w.block();
			expect(w.row.closeStatus).to.include({
				closingTxid: onChild.getId(),
				closer: 'remote'
			});
			expect(w.sends()).to.not.be.empty;
		});

	/** The rows from a close to its end, once it was in a block. */
	const rowsOf = async (
		closed: (options: IOpened) => Promise<Watched>,
		name: string,
		reads: Reads
	): Promise<string[]> => {
		const x = await closed({
			options: { rules: true, byTxid: true },
			before: (w) => {
				const [{ hash, index }] = named(w, name).ins;
				const parent = w.known
					.map(([, tx]) => tx)
					.concat([...w.chain.confirmed.values()].map(({ tx }) => tx))
					.find((tx) => tx.getHash().equals(hash))!;
				w.leaveUnread(parent, index, reads);
			}
		});
		await x.w.minute();
		await x.w.minute();
		await x.w.mine(named(x.w, name));
		await x.mine(8);
		const rows = x.take();
		x.w.stop();
		expect(x.w.questions.length > 0).to.equal(reads === undefined);
		return rows;
	};
	const CLOSES: [string, string, (options: IOpened) => Promise<Watched>][] = [
		[
			'an asset channel',
			"the peer's old state",
			(options): Promise<Watched> =>
				assetClose(s, {
					...options,
					payments: [{ n: 0, sat: 12_000, units: 0n, expiry: 230 }],
					later: true
				})
		],
		[
			'a channel of bitcoin that switches to an asset, on its new funding',
			"the peer's exit",
			(options): Promise<Watched> =>
				switchClose(s, {
					...options,
					from: 'plain',
					on: 'candidate',
					side: 0
				})
		],
		[
			'a channel of an asset that switches to bitcoin, on its old funding',
			"the peer's exit",
			(options): Promise<Watched> =>
				switchClose(s, { ...options, from: 'asset', on: 'parent', side: 0 })
		]
	];
	for (const [kind, name, closed] of CLOSES)
		it(`says the same of ${kind}, block by block, as where the history has an answer`, async () => {
			const answered = await rowsOf(closed, name, LIST);
			expect(answered[answered.length - 1]).to.include(' over ');
			expect(await rowsOf(closed, name, undefined)).to.deep.equal(answered);
		});
});
