/**
 * A chain server that may have no answer about the inputs of a splice, and the
 * clock that a look at them waits on.
 */
import type { Transaction } from 'bitcoinjs-lib';
import sinon from 'sinon';
import {
	ChainWatcher,
	classifyRemoteFundingInput,
	computeScriptHash
} from '../../../src/lightning/chain/chain-watcher';
import type { IConversionPair } from './conversion-managers';
import {
	settleLong,
	TwoExitBackend,
	type HeaderChain
} from './conversion-two-exits';

export type Verdict = 'unspent' | 'spent-or-missing' | 'unknown';

export interface IServer {
	/** The outpoints it was asked about, in order. */
	asked: string[];
	says(outpoint: string): Verdict | Promise<Verdict>;
}

/** Side i's server, which knows each coin as unspent until the test says otherwise. */
export function serverOf(p: IConversionPair, i: 0 | 1): IServer {
	const server: IServer = { asked: [], says: (): Verdict => 'unspent' };
	p.verifiers[i] = async ({ txid, vout }): Promise<Verdict> => {
		const outpoint =
			Buffer.from(txid).reverse().toString('hex') + ':' + String(vout);
		server.asked.push(outpoint);
		return server.says(outpoint);
	};
	return server;
}

export const silent = (): Verdict => 'unknown';
/** The backend waits that long for an answer before it says that there is none. */
export const silentFor = (seconds: number) => (): Promise<Verdict> =>
	new Promise((resolve) => {
		setTimeout(() => resolve('unknown'), seconds * 1000);
	});

/**
 * One server for all that side i asks: about the inputs of a splice, and for the
 * chain watcher of the channel's funding. While `silent` it answers nothing.
 */
export class WholeServer extends TwoExitBackend {
	silent = false;
	private readonly watcher: ChainWatcher;
	constructor(
		private readonly p: IConversionPair,
		i: 0 | 1,
		headers?: HeaderChain
	) {
		super();
		if (headers) this.withHeaders(headers);
		const calls = this as unknown as {
			[name: string]: ((...args: unknown[]) => Promise<unknown>) | undefined;
		};
		for (const name of [
			'listUnspent',
			'getScriptHashHistory',
			'getTransaction',
			'getAssetSpliceInclusion'
		]) {
			const answer = calls[name]?.bind(this);
			calls[name] =
				answer &&
				(async (...args): Promise<unknown> => {
					if (this.silent) throw new Error('The server has no answer');
					return answer(...args);
				});
		}
		p.verifiers[i] = ({ txid, vout, scriptPubKey }): Promise<Verdict> =>
			classifyRemoteFundingInput(this, {
				txidDisplayHex: Buffer.from(txid).reverse().toString('hex'),
				vout,
				scriptPubKey
			});
		this.watcher = new ChainWatcher({
			backend: this,
			channelManager: p.managers[i]
		});
		this.watcher.on('error', () => undefined);
		// As the node does.
		this.watcher.on('funding:depth-lost', (id: Buffer, txid?: string): void =>
			p.managers[i].forgetFinalFundingConfirmation(id, txid)
		);
	}
	/** An output that nobody has spent, in the block at `height`. */
	has(tx: Transaction, outputIndex: number, height: number): void {
		const { script, value: valueSat } = tx.outs[outputIndex];
		const hash = computeScriptHash(script);
		const txid = tx.getId();
		this.setTransaction(tx);
		this.setHistory(hash, [{ txid, height }]);
		this.coins.set(hash, [{ txid, outputIndex, valueSat, height }]);
	}
	/** Watch the channel's funding from the block `tip` on. */
	async watch(
		tx: Transaction,
		index: number,
		tip: number,
		splice = false
	): Promise<void> {
		await this.watcher.start();
		this.newBlock(tip, true);
		const { script, value } = tx.outs[index];
		void this.watcher.watchFinalFundingOutput(
			this.p.channelId,
			tx.getId(),
			index,
			3,
			script,
			value,
			splice
		);
		await settleLong(this.p);
	}
	stop(): void {
		this.watcher.stop();
	}
}

/** How often one look asks while a coin has no answer, and for how many seconds. */
export const PASSES = 5;
export const LOOK_SECONDS = 12;

export class LookClock {
	private readonly clock = sinon.useFakeTimers({
		now: 1_800_000_000_000,
		toFake: [
			'Date',
			'setTimeout',
			'clearTimeout',
			'setInterval',
			'clearInterval'
		]
	});
	stop(): void {
		this.clock.restore();
	}
	/** Let time go by, and then let both sides talk. */
	async pass(p: IConversionPair, seconds: number): Promise<void> {
		await settleLong(p);
		await this.clock.tickAsync(seconds * 1000);
		await settleLong(p);
	}
}

/** Each side of `sides` hears of `count` more blocks. */
export function mine(
	p: IConversionPair,
	count = 1,
	sides: readonly (0 | 1)[] = [0, 1]
): void {
	for (const i of sides) {
		const manager = p.managers[i];
		for (let n = 0; n < count; n++)
			manager.handleNewBlock(
				(manager as unknown as { _currentBlockHeight: number })
					._currentBlockHeight + 1
			);
	}
}

/** What side i's row says that its splice waits for, and since when. */
export const waitOf = (
	p: IConversionPair,
	i: 0 | 1
): { waitsFor: string; since: number } | undefined =>
	(
		p.managers[i].finalOpeningInfo(p.channelId)[0] as unknown as {
			spliceWait?: { waitsFor: string; since: number };
		}
	).spliceWait;
