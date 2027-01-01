/**
 * A closed private final channel under mainnet's rules while the server has no
 * answer for the scripts of its outputs. A block that is proved to have an
 * output stands for it, and the wallet's own claim is asked for by its txid, so
 * each sat comes home as where the server answers.
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import { computeScriptHash } from '../../src/lightning/chain/chain-watcher';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { assetClose, type IAssetClose } from './helpers/closed-asset';
import {
	PAYMENTS,
	plainClose,
	type IPlainClose,
	type Watched
} from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	frozen,
	named,
	sent,
	sentAt,
	spendOf,
	START,
	told,
	type ExitWorld
} from './helpers/final-exit-world';

const LIST = 'listUnspent';
const BOTH = [LIST, 'getScriptHashHistory'];

/** Every script but these. */
class AllBut extends Set<string> {
	has(script: string): boolean {
		return !super.has(script);
	}
}

/**
 * No answer for any script but those of the funding and of the wallet's own
 * coins, or for the funding neither.
 */
function silence(w: ExitWorld, reads = BOTH, funding = false): void {
	const known = funding ? [] : w.funding.outs.map(({ script }) => script);
	const scripts = [w.fees.script, ...known].map(computeScriptHash);
	for (const read of reads) w.unread.set(read, new AllBut(scripts));
}

const OPTIONS = { rules: true, byTxid: true } as const;
/** The payer of the held one takes it back. */
const REFUND: [number, number] = [250, 7_000];

interface IClose {
	name: string;
	of(s: Scratch, before: (w: ExitWorld) => void): Promise<Watched>;
	close(w: ExitWorld): Transaction;
	/** Until all of it is over. */
	blocks: number;
}

const plain =
	(o: IPlainClose = {}): IClose['of'] =>
	(s, before) =>
		plainClose(s, {
			...o,
			options: { ...o.options, ...OPTIONS },
			before: async (w) => {
				await o.before?.(w);
				before(w);
			}
		});
const PAID: IPlainClose = { options: { payments: PAYMENTS }, refund: REFUND };
const asset =
	(o: IAssetClose = {}): IClose['of'] =>
	(s, before) =>
		assetClose(s, { ...o, options: OPTIONS, before });
const ASSET_PAID: IAssetClose = {
	payments: [
		{ n: 0, sat: 12_000, units: 3n, expiry: 230 },
		{ n: 1, received: true, sat: 9_000, units: 1n, expiry: 240 },
		{ n: 2, received: true, held: true, sat: 7_000, units: 2n, expiry: 250 },
		{ n: 3, sat: 5_000, units: 0n, expiry: 235 }
	],
	refund: REFUND
};

const CLOSES: IClose[] = [
	{
		name: "this side's commitment",
		of: plain(PAID),
		close: (w) => w.ours,
		blocks: 98
	},
	{
		name: "the peer's commitment",
		of: plain(PAID),
		close: (w) => w.peers,
		blocks: 56
	},
	{
		name: 'an old state of the peer that has payments',
		of: plain({
			options: { payments: [PAYMENTS[0], PAYMENTS[2]] },
			before: (w) => w.settle(0)
		}),
		close: (w) => w.peers,
		blocks: 8
	},
	{
		name: "this side's commitment of an asset channel",
		of: asset(ASSET_PAID),
		close: (w) => w.ours,
		blocks: 103
	},
	{
		name: "the peer's commitment of an asset channel",
		of: asset(ASSET_PAID),
		close: (w) => w.peers,
		blocks: 56
	},
	{
		name: 'an old state of the peer in an asset channel',
		of: asset({ ...ASSET_PAID, refund: undefined, later: true }),
		close: (w) => named(w, "the peer's old state"),
		blocks: 8
	}
];

describe('the claims of a final channel while the server has no answer for their scripts', function () {
	this.timeout(180_000);
	let s: Scratch;
	before(() => conversionInit());
	beforeEach(() => {
		s = scratch('final-claims-');
	});
	afterEach(() => s.release());

	/** Its owner, before the close. The server proves what a block has. */
	const open = (
		{ of }: IClose,
		quiet?: (w: ExitWorld) => void
	): Promise<Watched> =>
		of(s, (w) => {
			w.proveBlocks();
			quiet?.(w);
		});

	/** The close in a block, and what the application sees at each one from there on. */
	const run = async (
		each: IClose,
		quiet?: (w: ExitWorld) => void,
		restarts = false,
		{ blocks }: { blocks: number } = each
	): Promise<{
		x: Watched;
		trail: string[];
		sends: string[];
		words: string[];
	}> => {
		const x = await open(each, quiet);
		const { w } = x;
		for (let i = 0; i < 2; i++) await w.minute();
		w.take();
		await w.mine(each.close(w));
		const trail = [x.line];
		for (let i = 0; i < blocks; i++) {
			await x.mine(1, restarts);
			trail.push(x.line);
		}
		const events = w.take();
		return { x, trail, sends: sent(events), words: told(events) };
	};

	/**
	 * The same at each block, and the same sends, as where the server answers.
	 * `said`: the heights at which it is told that a script has no answer.
	 */
	const same = async (
		each: IClose,
		quiet: (w: ExitWorld) => void,
		restarts = false,
		said: number[] = []
	): Promise<void> => {
		const answered = await run(each);
		expect(answered.trail.at(-1)).to.contain(' over ');
		answered.x.w.stop();
		const { x, trail, sends, words } = await run(each, quiet, restarts);
		for (const [at, line] of trail.entries())
			expect(line, `${at} blocks later`).to.equal(answered.trail[at]);
		// A start sends once more what waits.
		if (!restarts) expect(sends).to.deep.equal(answered.sends);
		expect(new Set(sends)).to.deep.equal(new Set(answered.sends));
		expect(answered.words).to.be.empty;
		expect(words).to.deep.equal(
			said.map((at) => `${at} CHAIN_WATCHER_ERROR: no answer for this script`)
		);
		// Of a claim it knows the block of the output that it spends, and its own.
		const close = each.close(x.w).getId();
		const places = x.w.places.filter(({ txid }) => txid !== close);
		expect(places.every(({ since = 0 }) => since > START)).to.equal(true);
		expect(places.some(({ known = 0 }) => known > START)).to.equal(true);
	};

	const [OURS, PEERS, OLD, ASSET, , ASSET_OLD] = CLOSES;

	for (const each of CLOSES)
		it(`${each.name}: each output comes home at the same height`, () =>
			same(each, silence));

	for (const each of [OURS, OLD, ASSET_OLD])
		it(`${each.name}: also with a start after each change`, () =>
			// At 230 a claim waits for a block, and nothing proves its output yet.
			same(each, silence, true, each === OURS ? [230] : []));

	for (const each of [OLD, ASSET_OLD])
		it(`${each.name}: also while the funding has no answer either`, () =>
			same(
				each,
				(w) => silence(w, BOTH, true),
				false,
				Array.from({ length: each.blocks + 1 }, (_, i) => START + 1 + i)
			));

	for (const read of BOTH)
		it(`${OLD.name}: also where only ${read} has no answer`, () =>
			same(OLD, (w) => silence(w, [read])));

	/** Blocks undone and mined, and whether the server has nothing more that was in them. */
	type Undone = [number, number, true?][];
	for (const [each, undo] of [
		[
			OURS,
			[
				[1, 2],
				[5, 7],
				[14, 3],
				[3, 100, true]
			]
		],
		[PEERS, [[12, 56, true]]]
	] as [IClose, Undone][])
		it(`${each.name}: takes back what a reorganisation undoes, and claims again`, async () => {
			const trails = [];
			for (const quiet of [undefined, silence]) {
				const { x } = await run(each, quiet, false, { blocks: 12 });
				const trail = [x.line];
				for (const [undone, blocks, gone] of undo) {
					await x.w.reorganise(undone, gone);
					trail.push(x.line);
					for (let i = 0; i < blocks; i++) {
						await x.mine(1);
						trail.push(x.line);
					}
				}
				trails.push(trail);
				x.w.stop();
			}
			expect(trails[1]).to.deep.equal(trails[0]);
			expect(trails[1].at(-1)).to.contain(' over ');
		});

	/** Nothing was sent, and no coin is set aside, or these alone. */
	const nothingSent = (x: Watched, coins: string[] = []): void => {
		const { w } = x;
		expect(sent(w.take())).to.deep.equal([]);
		expect(frozen(w)).to.deep.equal(coins);
	};

	it("claims nothing on the server's word alone", async () => {
		for (const refuse of [
			(w: ExitWorld): void => {
				w.proof = async () => {
					throw new Error('the branch does not prove it');
				};
			},
			(w: ExitWorld): void => {
				w.proof = undefined;
			}
		]) {
			const { x } = await run(
				OURS,
				(w) => {
					silence(w);
					refuse(w);
				},
				false,
				{ blocks: 0 }
			);
			await x.mine(100);
			nothingSent(x);
			expect(x.line).to.contain(' server');
			x.w.stop();
		}
	});

	it('asks for each proof once at a tip, and claims nothing on an old one', async () => {
		const { x } = await run(OURS, silence, false, { blocks: 5 });
		const { w } = x;
		const asked: string[] = [];
		w.proof = async (txid) => {
			asked.push(txid);
			throw new Error('the branch does not prove it');
		};
		w.take();
		while (w.chain.height < 235) {
			asked.length = 0;
			await w.mine();
			expect(asked).to.include(w.ours.getId());
			expect(new Set(asked).size).to.equal(asked.length);
		}
		// The payment that this side takes back from 230 on.
		expect(sent(w.take())).to.deep.equal([]);
	});

	it('claims nothing without a connection, nor before a block has the close', async () => {
		const x = await open(OLD, silence);
		const { w } = x;
		w.take();
		w.chain.admit(w.peers);
		await w.reconnect();
		nothingSent(x);
		expect(x.line).to.contain('FORCE_CLOSED').and.to.contain('exit block');
		w.outage = true;
		await w.mine();
		await w.block(3);
		nothingSent(x);
		w.outage = false;
		await w.block();
		expect(sent(w.take())).to.not.be.empty;
	});

	it("waits for the server as before where mainnet's rules do not stand", async () => {
		const w = exitWorld(s, { rules: false, byTxid: true, payments: PAYMENTS });
		w.proveBlocks();
		silence(w);
		await w.start();
		w.take();
		await w.mine(w.peers);
		await w.block(5);
		expect(sent(w.take())).to.deep.equal([]);
	});

	const MISSING = 'bad-txns-inputs-missingorspent';
	const inputsOf = (tx: Transaction): string[] =>
		tx.ins.map(
			({ hash, index }) =>
				Buffer.from(hash).reverse().toString('hex') + ':' + index
		);
	const outputOf = (tx: Transaction, sats: number): string =>
		`${tx.getId()}:${tx.outs.findIndex(({ value }) => value === sats)}`;

	for (const each of [OURS, OLD, ASSET])
		it(`${each.name}: sends nothing more and sets no coin aside once all of it is over for good`, async () => {
			const { x } = await run(each);
			const { w } = x;
			for (let i = 0; i < 100; i++) await w.mine();
			const { line } = x;
			expect(line).to.contain(' over ');
			// Of an asset channel, what it paid home.
			const coins = frozen(w);
			w.take();
			// One read without an answer, then all of them.
			each
				.close(w)
				.outs.forEach((_, i) => w.leaveUnread(each.close(w), i, [LIST]));
			await w.mine();
			w.answerAll();
			nothingSent(x, coins);
			silence(w);
			for (let i = 0; i < 8; i++) await w.mine();
			nothingSent(x, coins);
			w.stop();
			await x.start();
			for (let i = 0; i < 8; i++) await w.mine();
			nothingSent(x, coins);
			expect(x.line).to.equal(line);

			// Then for what the claims pay alone.
			w.answerAll();
			for (const { tx } of w.chain.confirmed.values())
				if (tx.ins.some(({ hash }) => hash.equals(each.close(w).getHash())))
					w.leaveUnread(tx, 0);
			for (let i = 0; i < 2; i++) await w.mine();
			nothingSent(x, coins);
		});

	it('sends a claim that takes no coin again some blocks after it was refused as spent', async () => {
		const x = await open(OLD, silence);
		const { w } = x;
		w.refuse = (): string => MISSING;
		w.take();
		await w.mine(w.peers);
		const at = w.chain.height;
		const first = w.take();
		expect(
			new Set(first.flatMap((e) => (e.txid ? [e.height] : [])))
		).to.deep.equal(new Set([at]));
		await w.block(5);
		expect(sent(w.take())).to.deep.equal([]);
		w.refuse = undefined;
		w.forgetAll();
		await w.mine();
		expect(w.chain.height).to.equal(at + 6);
		expect(sent(w.take())).to.deep.equal(sent(first));
		await x.mine(2);
		expect(x.line).to.not.contain(' server');
	});

	it('goes on with a claim while only a coin of its fee is missing', async () => {
		const { w } = await open(OURS, silence);
		const claim = w.claimOf(w.ours, 12_000);
		const output = outputOf(w.ours, 12_000);
		await w.mine(w.ours);
		while (w.chain.height < 229) await w.mine();
		w.take();
		/** The coin that pays the fee, which another transaction took. */
		let coin: string | undefined;
		w.refuse = (tx): string | undefined => {
			const inputs = inputsOf(tx);
			if (!inputs.includes(output)) return undefined;
			if (!coin) {
				coin = inputs.find((input) => input !== output)!;
				w.inBlock(spendOf(coin), w.chain.height);
			}
			return MISSING;
		};
		await w.block(3);
		const events = w.take();
		expect(sentAt(events, claim)).to.deep.equal([230, 231, 232]);
		// The server's reason is told once.
		expect(told(events)).to.have.length(1);
		expect(told(events)[0]).to.contain(MISSING);
	});

	/** What comes after the server refused a claim as one whose output is spent. */
	const AFTER: [string, (w: ExitWorld) => Promise<void>][] = [
		[
			'once the server lists the output again',
			async (w): Promise<void> => {
				w.unread.clear();
				await w.block();
				silence(w);
			}
		],
		[
			'after a start of the same watcher',
			async (w): Promise<void> => {
				const { node } = w.started!;
				(
					node as unknown as { chainWatcher: { stop(): void } }
				).chainWatcher.stop();
				await node.startChainWatcher();
			}
		]
	];
	for (const [when, then] of AFTER)
		it(`sends a claim that was refused as spent again ${when}`, async () => {
			const { w } = await open(OURS, silence);
			const claim = w.claimOf(w.ours, 12_000);
			const output = outputOf(w.ours, 12_000);
			await w.mine(w.ours);
			while (w.chain.height < 229) await w.mine();
			w.take();
			w.refuse = (tx): string | undefined =>
				inputsOf(tx).includes(output) ? MISSING : undefined;
			await w.block(3);
			expect(sentAt(w.take(), claim)).to.deep.equal([230]);
			w.refuse = undefined;
			await then(w);
			w.forgetAll();
			w.take();
			await w.block();
			expect(sentAt(w.take(), claim)).to.deep.equal([w.chain.height]);
		});

	it('asks for no coin and sends nothing more once another has the output, until that is undone', async () => {
		/** How often a coin was asked for. */
		let coins = 0;
		const x = await open(OURS, (w) => {
			silence(w);
			w.prepare = (built): void => {
				const { fundingProvider: from } = built as unknown as {
					fundingProvider: Required<IFundingProvider>;
				};
				const { selectFeeBumpInputs } = from;
				from.selectFeeBumpInputs = (
					...args
				): ReturnType<typeof selectFeeBumpInputs> => {
					coins += 1;
					return selectFeeBumpInputs(...args);
				};
			};
		});
		const { w } = x;
		const claim = w.claimOf(w.ours, 12_000);
		await w.mine(w.ours);
		while (w.chain.height < 228) await w.mine();
		w.take();
		const taken = outputOf(w.ours, 12_000);
		w.inBlock(spendOf(taken), 229);
		await w.mine();
		w.refuse = (tx): string | undefined =>
			inputsOf(tx).includes(taken) ? MISSING : undefined;
		coins = 0;
		await w.mine();
		expect(w.chain.height).to.equal(230);
		const events = w.take();
		expect(sentAt(events, claim)).to.deep.equal([230]);
		expect(told(events)).to.have.length(1);
		expect(told(events)[0]).to.contain('missingorspent');
		expect(coins).to.equal(1);
		await w.block(7);
		expect(coins).to.equal(1);
		const later = w.take();
		expect(sentAt(later, claim)).to.deep.equal([]);
		expect(told(later)).to.deep.equal([]);

		w.refuse = undefined;
		await w.reorganise(9, true);
		w.take();
		await w.mine();
		await w.mine();
		expect(sentAt(w.take(), claim)).to.deep.equal([230]);
		await w.mine();
		expect(x.line).to.contain('sent 2nd 12000');
	});
});
