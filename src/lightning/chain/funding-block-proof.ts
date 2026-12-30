/**
 * The proof that a funding is in a block, under the rules for real blocks
 * (`underMainnetRules`). Regtest's own is in asset-splice-inclusion.ts.
 *
 * What it proves: the transaction is in a block, by its branch and never as the
 * coinbase, and that block and up to 144 after it name each other in a row,
 * each with the work it claims and no less than the floor's. Up to 144 blocks
 * deep the last of them is the tip the wallet accepted, which passes the same
 * rules, so the block is at the height asked for, counted from that tip. Deeper
 * than that, 144 links are enough and the height is the server's word. Only the
 * count of confirmations hangs on it, no deadline and no delay.
 *
 * What a lying server can still do: hide the transaction, or show an old tip.
 * Nothing here notices either. To make a funding up it has to mine the
 * funding's block and each one after it up to the tip, or 144 of them, with the
 * floor's work. At the difficulty the floor was made from that is 3/8 of a
 * block's work for 3 confirmations, 3/4 for 6, and 18 blocks' work for more
 * than 144. The same blocks can hold a funding of every wallet that asks this
 * server, so that is the price of all of them together.
 *
 * Splices and conversions ask for this proof. The opening of a channel does
 * not: it rests on the height the server gives.
 */
import { Block } from 'bitcoinjs-lib';
import type { Electrum } from '../../electrum';
import type { IHeader } from '../../types/electrum';
import type { IAssetSpliceAnchor } from '../channel/asset-splice-lock';
import { DEEP_BLOCKS } from '../storage/final-wallet-network';
import {
	AssetSpliceTipChangedError,
	checkMerkleBranch
} from './asset-splice-inclusion';
import { ChainBackendUnavailableError } from './chain-watcher';
import { isUnansweredRead, unansweredRead } from './unanswered-read';

const MAX_PROOFS = 256;
/** A proof in use is asked for every minute. One left alone this long is of a closed channel. */
const UNUSED_MS = 10 * 60_000;
/** How long a wrong answer stands before its server is asked again. */
const HELD_MS = 30_000;
const SINGLE_HEADERS_AT_ONCE = 16;

const NO_HEADER = 'Asset splice header unavailable';
const NO_BRANCH = 'Asset splice transaction proof unavailable';

const unavailable = (text: string): Error =>
	unansweredRead(new ChainBackendUnavailableError(text));

/** The time since `at`, either way, so a clock that is set back holds nothing up. */
const since = (at: number): number => Math.abs(Date.now() - at);

/** The target in a header's compact form: 0, which no hash meets, for a negative one. */
const targetOf = (bits: number): bigint =>
	bits & 0x800000
		? 0n
		: BigInt(bits & 0x7fffff) << BigInt(8 * ((bits >>> 24) - 3));

/** A header that claims at least the floor's work and has the work it claims. */
export function checkedHeader(hex: unknown, floor: number): Block {
	if (typeof hex !== 'string' || !/^[0-9a-f]{160}$/.test(hex))
		throw new Error('Invalid asset splice block header');
	const block = Block.fromHex(hex);
	const target = targetOf(block.bits);
	if (target > targetOf(floor))
		throw new Error('Asset splice block header claims too little work');
	if (BigInt('0x' + block.getId()) > target)
		throw new Error('Asset splice block header lacks the work it claims');
	return block;
}

/** The wallet's tip, which passes the same rules. */
export function acceptedBlock(tip: IHeader, floor: number): Block {
	const block = checkedHeader(tip.hex, floor);
	if (block.getId() !== tip.hash)
		throw new Error('Asset splice tip hash disagrees with the accepted header');
	return block;
}

/** The headers of a list: one text, or an array since protocol 1.6. */
export function headersIn(answer: unknown, asked: number): unknown[] {
	const { hex, headers } = answer as { hex?: unknown; headers?: unknown };
	const list =
		typeof hex === 'string' && hex.length % 160 === 0
			? hex.match(/.{160}/g) ?? []
			: headers;
	if (!Array.isArray(list) || list.length > asked)
		throw new Error('Invalid asset splice block header');
	return list;
}

/**
 * Adds headers to those from the height `first` on. Each is linked to the one
 * before, and the tip's is the tip.
 */
export function appendHeaders(
	blocks: Block[],
	headers: unknown[],
	first: number,
	tip: IHeader,
	floor: number
): void {
	for (const hex of headers) {
		const block = checkedHeader(hex, floor);
		const before = blocks.at(-1);
		if (before && !block.prevHash!.equals(before.getHash()))
			throw new Error(
				'Asset splice funding block is outside the accepted header chain'
			);
		if (first + blocks.length === tip.height && block.getId() !== tip.hash)
			throw new Error(
				'Serving peer does not corroborate the accepted splice tip'
			);
		blocks.push(block);
	}
}

/**
 * Refuses a step of a branch that reads as a transaction. One of 64 bytes in a
 * real block passes for two hashes, and its second half for a transaction below
 * them, at less work than a block takes. It has one input, one output, and 4
 * bytes of script between the two. Hashes read as one by chance in about 1 of
 * 10^12 proofs.
 */
function refuseTransaction(pair: Buffer): void {
	const script = pair[41];
	if (
		pair[4] === 1 &&
		script <= 4 &&
		pair[46 + script] === 1 &&
		pair.readBigUInt64LE(47 + script) <= 2_100_000_000_000_000n &&
		pair[55 + script] === 4 - script
	)
		throw new Error(
			'Asset splice transaction proof passes a 64 byte transaction off as two hashes'
		);
}

/** One proof while it runs, over the tip and the server it started with. */
class Run {
	result!: Promise<IAssetSpliceAnchor>;
	/** It ended, or a newer one took its place: nothing more goes out. */
	over = false;
	readonly source: Electrum;
	readonly server: string;
	readonly network: string;
	/** Checked, from the funding's block on. */
	private readonly blocks: Block[] = [];
	/** Whether the server gives headers in lists. */
	private lists = true;

	constructor(
		private readonly electrum: () => Electrum,
		private readonly timeoutMs: number,
		readonly tip: IHeader,
		private readonly floor: number,
		readonly txid: string,
		readonly height: number
	) {
		this.source = electrum();
		this.server = this.source.connectedServer;
		this.network = this.source.electrumNetwork;
	}

	async prove(): Promise<IAssetSpliceAnchor> {
		const { txid, height, tip } = this;
		const last = Math.min(height + DEEP_BLOCKS, tip.height);
		const [, branch] = await Promise.all([
			this.readHeaders(last),
			this.need('blockchain.transaction.get_merkle', [txid, height], NO_BRANCH)
		]);
		const [funding] = this.blocks;
		checkMerkleBranch(
			txid,
			height,
			branch,
			funding.merkleRoot!,
			refuseTransaction
		);
		while (height + this.blocks.length <= last) await this.readHeaders(last);
		this.assertCurrent();
		return {
			txid,
			blockHash: funding.getId(),
			confirmations: tip.height - height + 1
		};
	}

	/**
	 * The next headers up to `last`: a list, or single ones once a list was
	 * refused or empty. The first of those goes alone, so a server that only
	 * errs is sent three requests.
	 */
	private async readHeaders(last: number): Promise<void> {
		const next = this.height + this.blocks.length;
		const missing = last - next + 1;
		if (this.lists) {
			const answer = await this.request(
				'blockchain.block.headers',
				[next, missing],
				NO_HEADER
			);
			const list = answer ? headersIn(answer, missing) : [];
			this.take(list);
			this.lists = list.length > 0;
			if (this.lists) return;
		}
		const count = this.blocks.length ? SINGLE_HEADERS_AT_ONCE : 1;
		this.take(
			await Promise.all(
				Array.from(
					{ length: Math.min(count, missing) },
					(_, i): Promise<unknown> =>
						this.need('blockchain.block.header', [next + i], NO_HEADER)
				)
			)
		);
	}

	private take(headers: unknown[]): void {
		appendHeaders(this.blocks, headers, this.height, this.tip, this.floor);
	}

	/** An answer the proof cannot do without. */
	private async need(
		method: string,
		params: unknown[],
		missing: string
	): Promise<unknown> {
		const answer = await this.request(method, params, missing);
		if (answer === undefined || answer === null) throw unavailable(missing);
		return answer;
	}

	/** One request, undefined for an error answer. Each has the whole time limit. */
	private async request(
		method: string,
		params: unknown[],
		missing: string
	): Promise<unknown> {
		this.assertCurrent();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const answer = await Promise.race([
			this.source
				.requestFromServer(method, params)
				.catch((): undefined => undefined),
			new Promise<never>((_, reject): void => {
				timer = setTimeout(
					(): void => reject(unavailable(missing)),
					this.timeoutMs
				);
			})
		]).finally((): void => clearTimeout(timer));
		this.assertCurrent();
		return answer;
	}

	private assertCurrent(): void {
		const { height, hash, hex } = this.source.getBlockHeader();
		if (
			this.over ||
			this.electrum() !== this.source ||
			this.source.connectedServer !== this.server ||
			this.source.electrumNetwork !== this.network ||
			height !== this.tip.height ||
			hash !== this.tip.hash ||
			hex !== this.tip.hex
		)
			throw new AssetSpliceTipChangedError();
	}
}

interface IProvedBlock {
	height: number;
	/** 144 links were on it once. */
	deep: boolean;
}

/**
 * Proved blocks, in memory only: a new table would break every backup made so
 * far, and a start proves each again by one or two requests. A change of server
 * drops none. A proof is work and links under the tip the wallet accepted, not a
 * server's word, and the tip of the new server passes the same rules before it
 * moves anything here.
 */
export class ProvedBlocks<T extends IProvedBlock> {
	/** In the order they were last asked for. */
	private readonly blocks = new Map<string, T & { asked: number }>();
	/** The last tip. Every block that is not deep is linked to it. */
	private tip?: { height: number; hash: string };

	constructor(private readonly max: number) {}

	/**
	 * A tip that names the last one as its parent carries every block along.
	 * Under any other only a deep one stands.
	 */
	follow({ height, hash }: IHeader, block: Block): 'same' | 'next' | 'other' {
		const last = this.tip;
		if (last?.hash === hash && last.height === height) return 'same';
		this.tip = { height, hash };
		const parent = Buffer.from(block.prevHash!).reverse().toString('hex');
		if (!last || (parent === last.hash && height === last.height + 1))
			return 'next';
		for (const [key, proved] of this.blocks) {
			proved.deep ||= last.height - proved.height >= DEEP_BLOCKS;
			if (!proved.deep) this.blocks.delete(key);
		}
		return 'other';
	}

	get(key: string): T | undefined {
		const proved = this.blocks.get(key);
		if (!proved) return undefined;
		proved.asked = Date.now();
		this.blocks.delete(key);
		this.blocks.set(key, proved);
		return proved;
	}

	/** With no room, one still in use is not dropped for a new one. */
	keep(key: string, proved: T): void {
		if (this.blocks.size >= this.max) {
			const [[oldest, { asked }]] = this.blocks;
			if (since(asked) <= UNUSED_MS) return;
			this.blocks.delete(oldest);
		}
		this.blocks.set(key, { ...proved, asked: Date.now() });
	}
}

interface IProof extends IProvedBlock {
	blockHash: string;
}

interface IRefusal {
	error: Error;
	server: string;
	tip: string;
	height: number;
	at: number;
	/** The second within the time: it stands at any tip and height. */
	again: boolean;
}

/** The proofs of one chain backend. */
export class FundingBlockProofs {
	private readonly proofs = new ProvedBlocks<IProof>(MAX_PROOFS);
	private readonly runs = new Map<string, Run>();
	/** One for each transaction, since the server also says at what height it is. */
	private readonly refusals = new Map<string, IRefusal>();

	constructor(
		private readonly electrum: () => Electrum,
		private readonly timeoutMs: number,
		/** Told of the block of each funding proved, and of the tip then. */
		private readonly proved: (
			height: number,
			hash: string,
			tip: IHeader
		) => void
	) {}

	async prove(
		txid: string,
		height: number,
		floor: number
	): Promise<IAssetSpliceAnchor> {
		const source = this.electrum();
		const tip = { ...source.getBlockHeader() };
		if (
			!/^[0-9a-f]{64}$/.test(txid) ||
			!Number.isSafeInteger(height) ||
			height < 1 ||
			!Number.isSafeInteger(tip.height) ||
			tip.height > 0xffffffff ||
			tip.height < height
		)
			throw new Error('Invalid or unsupported asset splice funding height');
		if (this.proofs.follow(tip, acceptedBlock(tip, floor)) !== 'same') {
			for (const run of this.runs.values()) run.over = true;
			this.runs.clear();
		}

		const key = `${source.electrumNetwork}/${txid}/${height}`;
		const proof = this.proofs.get(key);
		if (proof)
			return {
				txid,
				blockHash: proof.blockHash,
				confirmations: tip.height - height + 1
			};
		const server = source.connectedServer;
		if (!server) throw unavailable(NO_HEADER);
		const held = this.refusals.get(`${source.electrumNetwork}/${txid}`);
		if (
			held?.server === server &&
			since(held.at) < HELD_MS &&
			(held.again || (held.tip === tip.hash && held.height === height))
		)
			throw held.error;
		let run = this.runs.get(key);
		if (!run || run.source !== source || run.server !== server) {
			if (run) run.over = true;
			run = new Run(this.electrum, this.timeoutMs, tip, floor, txid, height);
			this.runs.set(key, run);
			run.result = this.finish(key, run);
		}
		return run.result;
	}

	private async finish(key: string, run: Run): Promise<IAssetSpliceAnchor> {
		try {
			const anchor = await run.prove();
			if (!run.over) {
				this.proofs.keep(key, {
					height: run.height,
					blockHash: anchor.blockHash,
					deep: anchor.confirmations > DEEP_BLOCKS
				});
				this.proved(run.height, anchor.blockHash, run.tip);
			}
			return anchor;
		} catch (error) {
			if (
				!isUnansweredRead(error) &&
				!(error instanceof AssetSpliceTipChangedError)
			)
				this.hold(run, error as Error);
			throw error;
		} finally {
			run.over = true;
			if (this.runs.get(key) === run) this.runs.delete(key);
		}
	}

	/**
	 * A wrong answer stands for 30 seconds: at its tip and height, and the second
	 * in that time at all of them, so that no server is asked without a pause.
	 */
	private hold(run: Run, error: Error): void {
		for (const [other, { at }] of this.refusals)
			if (since(at) >= HELD_MS) this.refusals.delete(other);
		const key = `${run.network}/${run.txid}`;
		this.refusals.set(key, {
			error,
			server: run.server,
			tip: run.tip.hash,
			height: run.height,
			at: Date.now(),
			again: this.refusals.get(key)?.server === run.server
		});
	}
}
