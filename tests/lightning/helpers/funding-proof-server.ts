/**
 * An Electrum server as the proof of a funding under the rules for real
 * blocks asks it: one method at a time, over the connection the wallet has.
 * It answers from a chain of headers and keeps every request, and a case can
 * put another answer in the place of any of them.
 */
import fs from 'fs';
import path from 'path';
import { Block, crypto } from 'bitcoinjs-lib';
import { AssetSpliceTipChangedError } from '../../../src/lightning/chain/asset-splice-inclusion';
import { ChainBackendUnavailableError } from '../../../src/lightning/chain/chain-watcher';
import { isUnansweredRead } from '../../../src/lightning/chain/unanswered-read';
import type { IAssetSpliceAnchor } from '../../../src/lightning/channel/asset-splice-lock';
import type { IHeader } from '../../../src/types/electrum';

/** A chain of headers with the transactions placed in it (`HeaderChain`, or the real one below). */
export interface IChainSource {
	tip(): IHeader;
	hexAt(height: number): string;
	branch(txid: string, height: number): unknown;
}

interface IRealProof {
	txid: string;
	height: number;
	pos: number;
	merkle: string[];
}
/** 170 real blocks in a row across a change of difficulty, with their source. */
export const realBlocks = JSON.parse(
	fs.readFileSync(
		path.join(__dirname, '..', 'fixtures', 'mainnet-block-headers.json'),
		'utf8'
	)
) as {
	firstHeight: number;
	headers: string[];
	transaction: IRealProof;
	/** The coinbase of the same block. */
	coinbase: IRealProof;
	/** The last block easier than the floor, from 2021. */
	headerOf697535: string;
	/** The block of the least difficulty since taproot is active (709,632). */
	headerOf711648: string;
};

/** The real blocks, with `top` as the last. */
export function realChain(top: number): IChainSource {
	const hexAt = (height: number): string => {
		const hex = realBlocks.headers[height - realBlocks.firstHeight];
		if (!hex || height > top) throw new Error('no such block');
		return hex;
	};
	return {
		hexAt,
		tip: (): IHeader => headerAt(top, hexAt(top)),
		branch: (txid, height): unknown => {
			const found = [realBlocks.transaction, realBlocks.coinbase].find(
				(p): boolean => p.txid === txid && p.height === height
			);
			return found
				? { block_height: height, merkle: found.merkle, pos: found.pos }
				: { error: 'not in block' };
		}
	};
}

/** A header as the wallet holds its tip. */
export const headerAt = (height: number, hex: string): IHeader => ({
	height,
	hash: Block.fromHex(hex).getId(),
	hex
});

/** A regtest header with some of it changed, mined again unless told not to. */
export function altered(
	hex: string,
	change: (raw: Buffer) => void,
	mined = true
): string {
	const raw = Buffer.from(hex, 'hex');
	change(raw);
	const works = (): boolean => crypto.hash256(raw)[31] < 0x80;
	for (let nonce = 0; works() !== mined; nonce++) raw.writeUInt32LE(nonce, 76);
	return raw.toString('hex');
}

/** What an answer is made of: the request as `requests` has it, and the honest answer. */
export type Answer = (request: string, honest: () => unknown) => unknown;

export const inHex = (headers: string[]): object => ({
	count: headers.length,
	hex: headers.join(''),
	max: 2016
});
/** Another answer in the place of the list of headers. */
export const list =
	(change: (headers: string[]) => unknown): Answer =>
	(request, honest): unknown =>
		request.startsWith('headers')
			? change((honest() as { hex: string }).hex.match(/.{160}/g) ?? [])
			: honest();
/** The list with its header at `at` changed. */
export const swap = (at: number, change: (hex: string) => string): Answer =>
	list((headers) =>
		inHex(headers.map((hex, i): string => (i === at ? change(hex) : hex)))
	);

/** Time for what is on its way, requests that should not go out included. */
export const idle = async (): Promise<void> => {
	for (let n = 0; n < 6; n++) await new Promise((done) => setImmediate(done));
};

export class FundingServer {
	/** In order: 'headers <first> <count>', 'header <height>' or 'branch <height>'. */
	readonly requests: string[] = [];
	/** The most requests that waited for an answer at once. */
	atOnce = 0;
	private waiting = 0;
	/** As `Electrum` names the server the wallet is connected to, '' for none. */
	connectedServer = 'one.example|ssl|50002';
	/** What the wallet holds as its tip, where it is not the chain's. */
	accepted?: Partial<IHeader>;
	answer?: Answer;
	/** The most headers one answer holds. */
	max = 2016;

	constructor(
		public chain: IChainSource,
		public electrumNetwork = 'bitcoinRegtest'
	) {}

	getBlockHeader(): IHeader {
		return { ...this.chain.tip(), ...this.accepted };
	}

	async requestFromServer(method: string, params: unknown[]): Promise<unknown> {
		const [request, honest] = this.read(method, params);
		this.requests.push(request);
		this.atOnce = Math.max(this.atOnce, ++this.waiting);
		await new Promise((done) => setImmediate(done));
		try {
			return await (this.answer ? this.answer(request, honest) : honest());
		} finally {
			this.waiting--;
		}
	}

	private read(method: string, params: unknown[]): [string, () => unknown] {
		const tip = this.chain.tip().height;
		if (method === 'blockchain.block.headers') {
			const [first, count] = params as number[];
			const given = Math.max(0, Math.min(count, this.max, tip - first + 1));
			return [
				`headers ${first} ${count}`,
				(): unknown => ({
					count: given,
					hex: this.headers(first, given).join(''),
					max: this.max
				})
			];
		}
		if (method === 'blockchain.block.header')
			return [
				`header ${params[0]}`,
				(): unknown => this.chain.hexAt(params[0] as number)
			];
		if (method === 'blockchain.transaction.get_merkle') {
			const [txid, height] = params as [string, number];
			return [
				`branch ${height}`,
				(): unknown => this.chain.branch(txid, height)
			];
		}
		throw new Error('The proof asked for ' + method);
	}

	headers(first: number, count: number): string[] {
		return Array.from({ length: count }, (_, i): string =>
			this.chain.hexAt(first + i)
		);
	}
}

/** The error answer of a server, as the client hands it on: a text, no Error. */
export const refusing = (text: string): Promise<never> => Promise.reject(text);

/**
 * How a lookup ended: 'proved <confirmations>', 'wrong: <words>',
 * 'unavailable: <words>', or 'moved' for a tip or server that changed.
 */
export async function outcome(
	lookup: Promise<IAssetSpliceAnchor>
): Promise<string> {
	try {
		return `proved ${(await lookup).confirmations}`;
	} catch (error) {
		if (error instanceof AssetSpliceTipChangedError) return 'moved';
		const missing =
			isUnansweredRead(error) && error instanceof ChainBackendUnavailableError;
		return `${missing ? 'unavailable' : 'wrong'}: ${(error as Error).message}`;
	}
}
