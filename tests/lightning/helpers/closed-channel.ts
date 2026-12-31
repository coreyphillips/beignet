/**
 * A closed final channel as an application sees it: the daemon's row and every
 * figure of its balance, over a wallet on the same chain. One line says it, so
 * that a test can name each change from the close to the end.
 */
import { expect } from 'chai';
import { address, networks, payments, type Transaction } from 'bitcoinjs-lib';
import { BeignetNode } from '../../../src/cli/beignet-node';
import type { ChannelInfo } from '../../../src/cli/types';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { INodeConfig } from '../../../src/lightning/node/types';
import { electrumScriptHash, type TestChain } from './auxiliary-chain';
import type { Scratch } from './channel-type-pairs';
import {
	exitWorld,
	idle,
	type ExitWorld,
	type IExitWorldOptions
} from './final-exit-world';
import type { IReleasedFinal } from './released-final';

interface IWalletEntry {
	txid: string;
	exists: boolean;
	height: number;
	vin: { txid: string; vout: number }[];
	matchedOutputSats: number;
}

/** What an anchor holds. */
const ANCHOR = 330;

const idOf = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');

/** The wallet of `scripts` on `chain`, which hears of a transaction at once. */
export class ScriptWallet {
	/** Transactions that it has not heard of yet. */
	readonly unheard = new Set<string>();

	constructor(
		private readonly chain: TestChain,
		readonly scripts: readonly Buffer[]
	) {}

	private get history(): { tx: Transaction; height: number }[] {
		const seen = new Map<string, { tx: Transaction; height: number }>();
		for (const script of this.scripts)
			for (const { txid, height } of this.chain.history(
				electrumScriptHash(script)
			))
				if (!this.unheard.has(txid))
					seen.set(txid, { tx: this.chain.transaction(txid)!, height });
		return [...seen.values()];
	}

	/** Its addresses, as the wallet's data has them. */
	get data(): Record<string, Record<string, Record<string, object>>> {
		const own = this.scripts.map((script, index) => [
			index,
			{ address: address.fromOutputScript(script, networks.regtest) }
		]);
		return {
			addresses: {},
			changeAddresses: { p2wpkh: Object.fromEntries(own) }
		};
	}

	private owns = ({ script }: { script: Buffer }): boolean =>
		this.scripts.some((own) => own.equals(script));

	/**
	 * What its transactions have cost it, in sats: their fees, less what an
	 * anchor brought. Those whose inputs the chain does not know are given.
	 */
	get cost(): number {
		return this.history
			.map(({ tx }) => {
				const inputs = tx.ins.map(
					({ hash, index }) =>
						this.chain.transaction(idOf(hash))?.outs[index].value
				);
				return inputs.includes(undefined)
					? 0
					: inputs.reduce<number>(
							(sum, value) => sum + (value === ANCHOR ? 0 : value!),
							0
					  ) - tx.outs.reduce((sum, { value }) => sum + value, 0);
			})
			.reduce((sum, fee) => sum + fee, 0);
	}

	getBalance(): number {
		const { history } = this;
		const spent = new Set(
			history.flatMap(({ tx }) =>
				tx.ins.map(({ hash, index }) => idOf(hash) + ':' + index)
			)
		);
		return history
			.flatMap(({ tx }) =>
				tx.outs.filter(
					(out, n) => this.owns(out) && !spent.has(tx.getId() + ':' + n)
				)
			)
			.reduce((sum, { value }) => sum + value, 0);
	}

	get transactions(): Record<string, IWalletEntry> {
		return Object.fromEntries(
			this.history.map(({ tx, height }) => [
				tx.getId(),
				{
					txid: tx.getId(),
					exists: true,
					height,
					vin: tx.ins.map(({ hash, index }) => ({
						txid: idOf(hash),
						vout: index
					})),
					matchedOutputSats: tx.outs
						.filter(this.owns)
						.reduce((sum, { value }) => sum + value, 0)
				}
			])
		);
	}
}

/** The daemon's methods over `node` and `wallet`. */
export const daemonOver = (
	node: LightningNode,
	wallet: ScriptWallet
): BeignetNode =>
	Object.assign(Object.create(BeignetNode.prototype), { node, wallet });

/**
 * Every figure of `GET /balance` and `GET /info` that a channel can be in, by
 * the names of the contract, those of 0 left out: `L` lightning, `U` unsettled,
 * `P` pending close, `A` and `C` asset channels open and closing, `E` errored.
 */
export function figuresOf(daemon: BeignetNode): Record<string, number> {
	const balance = daemon.getBalance();
	const info = daemon as unknown as {
		getPendingCloseBalanceSats(): number;
		getErroredBalanceSats(): number;
	};
	return Object.fromEntries(
		Object.entries({
			L: balance.lightning,
			U: balance.unsettledSats ?? 0,
			P: info.getPendingCloseBalanceSats(),
			A: balance.assetChannelSats ?? 0,
			C: balance.assetChannelClosingSats ?? 0,
			E: info.getErroredBalanceSats()
		}).filter(([, sats]) => sats !== 0)
	);
}

type Close = NonNullable<ChannelInfo['closeStatus']>;
type Output = NonNullable<Close['outputs']>[number];

/** `balance 89050 time from 261`; `2nd` is on a transaction after the close, `*` with units. */
const outputText =
	(closingTxid?: string) =>
	(o: Output): string =>
		[
			o.kind + (o.asset ? '*' : ''),
			o.txid !== closingTxid && '2nd',
			o.valueSats,
			o.left && 'left',
			o.unsettled && 'open',
			o.waitsFor,
			o.fromHeight && `from ${o.fromHeight}`,
			o.untilHeight && `until ${o.untilHeight}`,
			o.spendingHeight === 0
				? 'claimed'
				: o.spendingHeight && `claimed ${o.spendingHeight}`
		]
			.filter(Boolean)
			.join(' ');

const closeText = (c: Close): string =>
	[
		[
			c.closer,
			c.reason,
			c.auxiliary && 'asset',
			c.confirmationHeight || (c.broadcast ? 'seen' : 'unseen'),
			c.resolution,
			c.over && 'over'
		]
			.filter(Boolean)
			.join(' '),
		c.outputs
			? c.outputs.map(outputText(c.closingTxid)).join(', ') || 'none'
			: '?',
		...(c.unknownPayments ? [`${c.unknownPayments} payments unknown`] : [])
	].join(' | ');

/** An application over a world: what it sees now, and each change of it. */
export class Watched {
	/** Each change since the last `take`, with its height. */
	private seen: string[] = [];
	private last = '';
	private readonly before: number;
	private readonly spent: number;
	/** What the app sees that `line` leaves out. */
	also?: () => string;
	/** What went to the payer, the peer or the wallet host so far, in sats. */
	gone: () => number = () => 0;
	/** What the close that is seen holds for this side: every line has all of it. */
	private held?: { txid: string; sats: number };

	/** `scripts` are the wallet's; what it has now is not counted. */
	constructor(
		readonly w: ExitWorld,
		private readonly extra: Partial<INodeConfig>,
		scripts: readonly Buffer[],
		readonly wallet = new ScriptWallet(w.chain, scripts)
	) {
		this.before = wallet.getBalance();
		this.spent = wallet.cost;
	}

	/** `release` runs the node in place of this version. */
	async start(look?: () => void, release?: IReleasedFinal): Promise<void> {
		this.held = undefined;
		await this.w.start(this.extra, look, release);
	}

	get daemon(): BeignetNode {
		return daemonOver(this.w.started!.node, this.wallet);
	}

	/** The daemon's row of the channel. */
	get row(): ChannelInfo {
		return this.daemon
			.listChannels()
			.find(({ channelId }) => channelId === this.w.id)!;
	}

	/**
	 * The state, `older` where this side's data is, the figures with what the
	 * wallet gained (`O`), how many balances are unknown, and the close.
	 * Each sat of a close that is seen is in one figure, in the wallet, spent on
	 * fees, or gone.
	 */
	get line(): string {
		const { row, daemon, wallet, before, spent, held } = this;
		const figures = figuresOf(daemon);
		const gained = wallet.getBalance() - before;
		const txid = row.closeStatus?.outputs && row.closeStatus.closingTxid;
		const sats = Object.values(figures).reduce(
			(sum, figure) => sum + figure,
			gained + wallet.cost - spent + this.gone()
		);
		if (txid && txid === held?.txid)
			expect(sats, 'every sat of the close').to.equal(held.sats);
		this.held = txid ? { txid, sats } : undefined;
		if (gained) figures.O = gained;
		const { unknownBalanceChannels: unknown } = daemon.getBalance();
		return [
			row.state + (row.localDataLoss ? ' older' : ''),
			Object.entries(figures)
				.map(([name, figure]) => `${name} ${figure}`)
				.join(' ') || 'nothing',
			...(unknown ? [`${unknown} balance unknown`] : []),
			...(row.exit ? [`exit ${row.exit.waitsFor}`] : []),
			...(row.closeStatus ? [closeText(row.closeStatus)] : []),
			...(this.also ? [this.also()] : [])
		].join(' | ');
	}

	/** Keep what the app sees now. Returns it, and whether it is new. */
	look(): [line: string, changed: boolean] {
		const { line } = this;
		const changed = line !== this.last;
		if (changed) this.seen.push(`${this.w.chain.height} ${line}`);
		this.last = line;
		return [line, changed];
	}

	/** Each change since the last call. */
	take(): string[] {
		this.look();
		return this.seen.splice(0);
	}

	/**
	 * Stop, and start over the same file: nothing that the app sees changes,
	 * neither before the first read of the chain nor after it. `exit` is of one
	 * run, so before that read the close itself is in its place.
	 */
	async restart(): Promise<void> {
		const { line, row } = this;
		const [state, figures] = line.split(' | ');
		this.w.stop();
		await this.start((): void => {
			const now = this.line;
			if (row.exit) expect(now).to.match(/ (seen|unseen) pending /);
			expect(
				row.exit ? now.split(' | ').slice(0, 2) : now,
				'before the first read'
			).to.deep.equal(row.exit ? [state, figures] : line);
		});
		expect(this.line, 'after a restart').to.equal(line);
	}

	/** `n` blocks, with a restart after each change where `restarts` says so. */
	async mine(n: number, restarts = false): Promise<void> {
		for (let i = 0; i < n; i++) {
			await this.w.mine();
			if (this.look()[1] && restarts) await this.restart();
		}
	}
}

/** What the app sees from a close on: each change, with its height. */
export class Trail {
	private readonly changes: { height: number; line: string }[];

	/**
	 * `undone` is what it sees from the first reorganisation on, where claims
	 * that were sent before it get into a block earlier.
	 */
	constructor(
		trail: readonly string[],
		private readonly undone?: readonly string[]
	) {
		this.changes = trail.map((text) => ({
			height: Number.parseInt(text),
			line: text.replace(/^\d+ /, '')
		}));
	}

	/** The line at a height. */
	at(height: number): string {
		const past = this.changes.filter((change) => change.height <= height);
		return (past[past.length - 1] ?? this.changes[0]).line;
	}

	/** The checks of each row: block by block, with restarts, and with reorganisations. */
	checks(closed: () => Promise<Watched>): void {
		const [first, ...later] = this.changes.map(({ height }) => height);
		it('says where each sat is until nothing more is to come, also after a restart at each change', async () => {
			const x = await closed();
			expect(x.line).to.equal(this.at(first));
			await x.restart();
			while (x.w.chain.height < later[later.length - 1]) {
				await x.w.mine();
				const { height } = x.w.chain;
				const [line, changed] = x.look();
				expect(line, `at ${height}`).to.equal(this.at(height));
				if (changed) await x.restart();
			}
		});

		it('takes back what a reorganisation of 1 or of 5 blocks undoes', async () => {
			const x = await closed();
			const again = this.undone ? new Trail(this.undone) : this;
			let undone = false;
			// At each change, and once the close is 5 deep.
			for (const tip of [...later, first + 5].sort((a, b) => a - b))
				for (const blocks of [1, 5]) {
					if (tip - blocks < first) continue;
					while (x.w.chain.height < tip) await x.w.mine();
					expect(x.line, `at ${tip}`).to.equal((undone ? again : this).at(tip));
					await x.w.reorganise(blocks);
					undone = true;
					expect(x.line, `${tip}, ${blocks} blocks less`).to.equal(
						again.at(tip - blocks)
					);
				}
		});
	}
}

/** One the peer can still take, one that is this side's, and one of unknown preimage. */
export const PAYMENTS = [
	{ sat: 12_000, expiry: 230 },
	{ received: true, sat: 9_000, expiry: 240 },
	{ received: true, held: true, sat: 7_000, expiry: 250 }
];

export interface IPlainClose {
	options?: Partial<IExitWorldOptions>;
	/** Before the node starts. */
	before?: (w: ExitWorld) => unknown;
	/** Once it runs, the channel open. */
	act?: (w: ExitWorld) => unknown;
	/** What a payer takes back, in sats, and the height from which it is his. */
	refund?: [height: number, sats: number];
	/** An agreed close pays an address that is not the wallet's. */
	foreign?: true;
}

/** A plain channel and what its owner sees, once `act` is done. */
export async function plainClose(
	s: Scratch,
	{ options, before, act, refund, foreign }: IPlainClose
): Promise<Watched> {
	const w = exitWorld(s, { rules: false, ...options });
	await before?.(w);
	const { paymentBasepoint } = w.pair.sides[0].keys.channelBasepoints;
	const x = new Watched(w, { sweepDestinationScript: w.fees.script }, [
		w.fees.script,
		...(foreign ? [] : [payments.p2wpkh({ pubkey: paymentBasepoint }).output!])
	]);
	if (refund)
		x.gone = (): number => (w.chain.height >= refund[0] ? refund[1] : 0);
	await x.start();
	await act?.(w);
	await idle();
	x.take();
	return x;
}
