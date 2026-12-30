/**
 * Which force close transaction is saved, and which close is on record, after
 * orders of chain events around a splice (#2350, #2364). The chain watcher,
 * the manager and the store are the engine's. The server shows what a row
 * says, at a new tip each time.
 *
 * P is the channel's funding and S a splice of it. C is the peer's commitment
 * on P, Cs the peer's commitment on S. S or C spends P, never both.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { fundingPair } from './helpers/conversion-funding';
import { PAIR_HEIGHT, STUB_COIN } from './helpers/conversion-managers';
import {
	closeOf,
	exitOn,
	forceExit,
	spendsOf,
	spent,
	strangerOn,
	TwoExitBackend,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	adoptBoth,
	depthOf,
	forgetFunding,
	fundEraSplice,
	lockRun,
	settleLong,
	splicedPlainPair
} from './helpers/conversion-lock';

/** Confirmations at which the watcher reports a funding at depth. */
const DEPTH = 3;

interface IFunding {
	txid: string;
	index: number;
	tx: Transaction;
}

/** Side 0 of a plain channel with a released splice, both fundings watched. */
class Orders {
	private readonly chain: { S?: number; C?: number; Cs?: number } = {};
	private readonly backend = new TwoExitBackend();
	private readonly commitments: { C: Transaction; Cs: Transaction };
	private readonly held: (() => void)[] = [];
	private holding = false;
	private tip = PAIR_HEIGHT + 20;
	private watcher?: ChainWatcher;

	constructor(
		private readonly x: IExitPair,
		private readonly P: IFunding,
		private readonly S: IFunding
	) {
		this.commitments = {
			C: Transaction.fromBuffer(exitOn(x, 1, P.txid)),
			Cs: Transaction.fromBuffer(exitOn(x, 1, S.txid))
		};
		const { C, Cs } = this.commitments;
		for (const tx of [P.tx, S.tx, C, Cs]) this.backend.setTransaction(tx);
		const coins = this.backend.listUnspent.bind(this.backend);
		this.backend.listUnspent = async (hash): ReturnType<typeof coins> => {
			const answer = await coins(hash);
			if (this.holding && hash === this.hashOf(S))
				await new Promise<void>((go) => this.held.push(go));
			return answer;
		};
		// The pair's own set-up reported P at depth. The watcher takes over.
		x.p.managers[0].forgetFinalFundingConfirmation(x.p.channelId);
	}

	/** The watcher starts on the chain as it is: P unspent at first. */
	async start(): Promise<void> {
		const m = this.x.p.managers[0];
		this.watcher = new ChainWatcher({
			backend: this.backend,
			channelManager: m,
			missingDebounceMs: 0
		} as never);
		// As the node does.
		this.watcher.on('funding:depth-lost', (id: Buffer, txid: string) =>
			m.forgetFinalFundingConfirmation(id, txid)
		);
		await this.watcher.start();
		await this.show();
		for (const { txid, index, tx } of [this.P, this.S])
			await this.watcher.watchFinalFundingOutput(
				this.x.p.channelId,
				txid,
				index,
				DEPTH,
				Buffer.from(tx.outs[index].script),
				tx.outs[index].value,
				true
			);
		await this.settle();
	}

	stop(): void {
		this.watcher?.stop();
	}

	async run(event: string): Promise<void> {
		const { p } = this.x;
		if (event === 'force close')
			expect(forceExit(this.x, 0).ok, 'the force close').to.equal(true);
		else if (event === 'both lock') {
			// Our side locks with its own watcher, the peer's by this report.
			const at = this.chain.S!;
			p.managers[1].observeFinalFunding(p.id, this.S.txid, at, false);
			p.managers[1].handleFundingConfirmed(p.channelId, this.S.txid as never);
			await this.settle();
			const adopted = p.stores[0].loadFinalSpliceAttempts(p.id).at(-1)!.adopted;
			expect(adopted, 'both locked the splice').to.equal(this.S.txid);
		} else if (event === 'restart') {
			this.stop();
			p.crash(0, { reopen: true });
			p.managers[0].restoreFinalOpeningBroadcasts();
			await this.start();
			await this.show();
		} else if (event === "S's coin is slow to read") this.holding = true;
		else if (event === "S's coin is read") {
			this.holding = false;
			for (const go of this.held.splice(0)) go();
		} else await this.show(event);
		await this.settle();
	}

	/** The saved exit's funding, the close on record and the depth gate. */
	now(): string {
		const { p } = this.x;
		const saved = p.stores[0].loadFinalDaemonOpening(p.id)!.exitToBroadcast;
		const on = saved && spendsOf(saved);
		const close = closeOf(p.managers[0], p.id) as
			| { txid: string; height?: number }
			| undefined;
		const { C, Cs } = this.commitments;
		const name =
			close && [C, Cs].find((tx) => tx.getId() === close.txid) === C
				? 'C'
				: 'Cs';
		return [
			!on ? '-' : on === this.P.txid ? 'P' : 'S',
			!close ? '-' : name + (close.height! > 0 ? '' : '~'),
			depthOf(this.x, 0) ? 'on' : 'off'
		].join(' / ');
	}

	/**
	 * A new tip over `state`: P with neither spend, or S, C and Cs in a block,
	 * with `~` in the mempool, with `+` at depth.
	 */
	private async show(state?: string): Promise<void> {
		this.tip++;
		if (state !== undefined) {
			for (const k of ['S', 'C', 'Cs'] as const) delete this.chain[k];
			for (const word of state.split(' ').filter((w) => w !== 'P'))
				this.chain[word.replace(/[~+]/, '') as 'S' | 'C' | 'Cs'] =
					word.endsWith('~')
						? 0
						: word.endsWith('+')
						? this.tip - DEPTH + 1
						: this.tip;
		}
		const { P, S, chain } = this;
		const row = (
			txid: string,
			height: number | undefined
		): { txid: string; height: number }[] =>
			height === undefined ? [] : [{ txid, height }];
		const { C, Cs } = this.commitments;
		const spends = [...row(S.txid, chain.S), ...row(C.getId(), chain.C)];
		this.backend.setHistory(this.hashOf(P), [
			...row(P.txid, PAIR_HEIGHT),
			...spends
		]);
		this.backend.setHistory(this.hashOf(S), [
			...row(S.txid, chain.S),
			...row(Cs.getId(), chain.Cs)
		]);
		const coin = (f: IFunding, height: number | undefined): void => {
			this.backend.coins.set(
				this.hashOf(f),
				row(f.txid, height).map((r) => ({
					...r,
					outputIndex: f.index,
					valueSat: f.tx.outs[f.index].value
				}))
			);
		};
		coin(P, spends.length ? undefined : PAIR_HEIGHT);
		coin(S, chain.Cs === undefined ? chain.S : undefined);
		this.backend.newBlock(this.tip);
		await this.settle();
	}

	private readonly hashOf = ({ tx, index }: IFunding): string =>
		computeScriptHash(Buffer.from(tx.outs[index].script));

	private async settle(): Promise<void> {
		for (let i = 0; i < 3; i++) await settleLong(this.x.p);
	}
}

/** What happens, then `saved exit / close on record / depth gate`. */
type Step = [event: string, then: string];

const ROWS: [name: string, steps: Step[]][] = [
	[
		'takes the splice again when a reorganisation puts it back in the mempool after both sides locked it',
		[
			['S+', '- / - / on'],
			['both lock', '- / - / on'],
			['force close', 'S / - / on'],
			['C', 'P / C / off'],
			['S~', 'S / C / off'],
			['restart', 'S / - / off'],
			['S', 'S / - / off'],
			['S+', 'S / - / on']
		]
	],
	[
		'takes the splice again when it is back with a commitment on it in the mempool',
		[
			['S~', '- / - / on'],
			['force close', 'S / - / on'],
			['C', 'P / C / off'],
			['S~ Cs~', 'S / Cs~ / off'],
			['restart', 'S / Cs~ / off']
		]
	],
	[
		'takes the splice again when it is mined again with a commitment on it in the mempool',
		[
			['S', '- / - / on'],
			['force close', 'S / - / on'],
			['C', 'P / C / off'],
			['S Cs~', 'S / Cs~ / off'],
			['S+ Cs', 'S / Cs / off']
		]
	],
	[
		'takes the splice at the next block when a first force close took the parent under a commitment on the splice',
		[
			['S Cs~', '- / Cs~ / off'],
			['force close', 'P / Cs~ / off'],
			['S Cs~', 'S / Cs~ / off']
		]
	],
	// Not settled here. A close that left the chain can stay on record, with
	// payments off, and one in the mempool moves no exit.
	[
		'keeps a close that left the chain on record until a restart once our side locked the splice',
		[
			['S+', '- / - / on'],
			['force close', 'S / - / on'],
			["S's coin is slow to read", 'S / - / on'],
			['C', 'P / C / off'],
			['P', 'P / C / off'],
			["S's coin is read", 'P / C / off'],
			['P', 'P / C / off'],
			['restart', 'P / - / off']
		]
	],
	[
		'keeps the splice while the close of its parent is in the mempool only',
		[
			['force close', 'P / - / on'],
			['S Cs', 'S / Cs / off'],
			['C~', 'S / C~ / off'],
			['restart', 'S / C~ / off'],
			['C', 'P / C / off']
		]
	]
];

describe('The saved force close over orders of chain events (#2350, #2364)', function () {
	this.timeout(180000);
	const s = scratch('final-exit-orders-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	async function opened(d: Scratch): Promise<Orders> {
		const p = await fundingPair(d, 'plain');
		const { fundingOutputIndex } = p.stores[0].loadFinalActiveFunding(p.id)!;
		return orders({ p } as IExitPair, p.fundingTxid, fundingOutputIndex);
	}

	async function converted(d: Scratch): Promise<Orders> {
		const x = await lockRun(d, 'asset');
		await adoptBoth(x);
		x.p.managers[0].handleNewBlock(x.chain.tipHeight);
		return orders(x, x.cand, x.candIndex);
	}

	async function orders(
		x: IExitPair,
		txid: string,
		index: number
	): Promise<Orders> {
		const child = await fundEraSplice(x, 'the splice');
		const parent = x.p.managers[0].finalSpliceParent(x.p.id, child.txid)!;
		const tx = Transaction.fromHex(parent.fundingTxHex);
		return new Orders(x, { txid, index, tx }, child);
	}

	for (const [kind, setup] of [
		['opened as plain', opened],
		['converted to plain', converted]
	] as const)
		for (const [name, steps] of ROWS)
			it(`${name}, on a channel ${kind}`, async () => {
				const o = await setup(s);
				try {
					await o.start();
					for (const [i, [event, then]] of steps.entries()) {
						await o.run(event);
						expect(o.now(), `${i + 1}. ${event}`).to.equal(then);
					}
				} finally {
					o.stop();
				}
			});

	/** The funding that side 0's saved exit spends. */
	const savedOn = ({ p }: IExitPair): string =>
		spendsOf(p.stores[0].loadFinalDaemonOpening(p.id)!.exitToBroadcast!);

	it("answers a force close over the parent's mined close with the splice's exit once the channel was used on the splice", async () => {
		const { p, child, opening } = await splicedPlainPair(s, 'after');
		const x = { p } as IExitPair;
		const { fundingOutputIndex } = p.stores[0].loadFinalOpening(p.id)!;
		const live = { txid: opening, outputIndex: fundingOutputIndex };
		// A reorganisation puts a commitment on the parent in the splice's place.
		forgetFunding(x, 0, opening);
		forgetFunding(x, 0, child.getId());
		spent(x, 0, strangerOn(live), PAIR_HEIGHT + 1, live);
		// The peer's fault closes by the same choice.
		(
			p.managers[0] as unknown as {
				finalTransport: { fail(peer: string, id: Buffer, why: string): void };
			}
		).finalTransport.fail(p.nodeIds[1], p.channelId, 'a fault of the peer');
		expect(savedOn(x), 'the fault').to.equal(child.getId());
		expect(forceExit(x, 0).ok, 'the force close').to.equal(true);
		expect(savedOn(x), 'the force close').to.equal(child.getId());
	});

	it('leaves the exit on a funding that is reported in a block when a scan of it, which can be the older one, finds the splice', async () => {
		const p = await fundingPair(s, 'plain');
		const x = { p } as IExitPair;
		const { fundingOutputIndex } = p.stores[0].loadFinalActiveFunding(p.id)!;
		const live = { txid: p.fundingTxid, outputIndex: fundingOutputIndex };
		const splice = await fundEraSplice(x, 'the splice');
		p.managers[0].observeFinalFunding(p.id, live.txid, PAIR_HEIGHT, false);
		expect(forceExit(x, 0).ok, 'the force close').to.equal(true);
		expect(savedOn(x), 'the force close').to.equal(live.txid);
		const scan = (): unknown => spent(x, 0, splice.tx, 0, live);
		scan();
		expect(savedOn(x), 'the scan').to.equal(live.txid);
		// The funding's own check finds its coin gone.
		forgetFunding(x, 0, live.txid);
		scan();
		expect(savedOn(x), 'the next scan').to.equal(splice.txid);
	});

	it('leaves the exit on a second splice when a scan of the first funding finds the first splice', async () => {
		const { p, child, childIndex, opening } = await splicedPlainPair(s);
		const x = { p } as IExitPair;
		const second = await fundEraSplice(x, 'the second splice');
		const m = p.managers[0];
		m.observeFinalFunding(p.id, second.txid, 0, true);
		expect(forceExit(x, 0).ok, 'the force close').to.equal(true);
		expect(savedOn(x), 'the force close').to.equal(second.txid);
		// A commitment in the mempool spends the second splice's coin, so no
		// check reports any of the three.
		const last = { txid: second.txid, outputIndex: second.index };
		spent(x, 0, strangerOn(last), 0, last);
		for (const txid of [opening, child.getId(), second.txid])
			forgetFunding(x, 0, txid);
		const { fundingOutputIndex } = p.stores[0].loadFinalOpening(p.id)!;
		m.handleFundingSpendAbsent(p.channelId, {
			txid: opening,
			outputIndex: fundingOutputIndex,
			expectedSpendTxid: child.getId()
		});
		expect(savedOn(x), 'the scan of the opening').to.equal(second.txid);
		const first = { txid: child.getId(), outputIndex: childIndex };
		spent(x, 0, second.tx, 0, first);
		expect(savedOn(x), 'the scan of the first splice').to.equal(second.txid);
	});
});
