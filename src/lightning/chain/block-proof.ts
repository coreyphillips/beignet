/**
 * Whether blocks are in the chain the wallet follows, for the wallet host. The
 * host has a transaction and its branch in a proof of its own and checks both
 * itself. What is left of funding-block-proof.ts are the headers: the block and
 * up to 144 after it, each with its work and linked to the one before, up to the
 * tip the wallet accepted where that is no further.
 *
 * A host takes units out of a balance on `wrong`, so nothing that a server sends
 * is a reason for it. A server can show another real block at any height for
 * free: it numbers all its blocks one off, the wallet's tip with them.
 */
import type { Block } from 'bitcoinjs-lib';
import type { Electrum } from '../../electrum';
import type { IHeader } from '../../types/electrum';
import { DEEP_BLOCKS } from '../storage/final-wallet-network';
import {
	acceptedBlock,
	appendHeaders,
	checkedHeader,
	headersIn,
	ProvedBlocks
} from './funding-block-proof';

/** The most blocks kept, and the most that wait for an answer at once. */
const MAX_BLOCKS = 2048;
/** ElectrumX works on 10 requests of a client at once: two are left to the engine. */
const LISTS_AT_ONCE = 8;
/** 92 KB of text. */
const LONGEST_LIST = 576;
/** No list goes out while this many are on their way: the engine's answers come over the same wire. */
const HEADERS_AT_ONCE = 2304;

const NO_RULES = 'This node proves no blocks';
const NO_TIP = 'The wallet has no tip that passes the rules';
const NO_SERVER = 'The wallet is connected to no server';
const NO_HEADERS = 'The server gave no headers';
const OTHER_SERVER = 'The server changed before it answered';
const OTHER_TIP = 'Another tip came before the answer';
const OTHER_BLOCK = 'The server has another block at this height';
const ABOVE_TIP = 'The height is above the tip';
const TOO_MANY = 'Too many blocks wait for an answer';

/** A block the wallet host asks about. */
export interface IBlockQuestion {
	/** Its 80 bytes. */
	header: Buffer;
	height: number;
}

/** What the node can say of a block. A reason is for a log. */
export type BlockAnswer =
	| {
			/** It is real: linked to the wallet's tip, or with 144 blocks on it. */
			status: 'proved';
			/** Counted from the wallet's tip. */
			confirmations: number;
			/**
			 * The headers after it link it to that tip, so the count is right and its
			 * height as sure as the tip's, which is the server's word. Else 144 of
			 * them were shown, maybe under an earlier tip, and the height and the
			 * count are the server's word.
			 */
			reachesTip: boolean;
	  }
	| {
			/** The header or the height is no block's, whatever a server says. */
			status: 'wrong';
			reason: string;
	  }
	| {
			/** Nobody knows. It may well be real. */
			status: 'unavailable';
			reason: string;
			/**
			 * The server had another block at this height when it was asked. The
			 * transaction may be in a different one by now.
			 */
			otherBlock?: true;
	  };

interface IProved {
	height: number;
	/** 144 links are on it. Any other stands only as long as its tip. */
	deep: boolean;
	/** The era of the tip that its headers reach, if they do. */
	era?: number;
}

/** What is known of a block until the call ends. */
type Finding = Exclude<BlockAnswer, { status: 'proved' }> | IProved;

interface IOpenQuestion {
	key: string;
	height: number;
	hash: string;
	found: Promise<Finding>;
	settle(finding: Finding): void;
}

interface ITip extends IHeader {
	floor: number;
}

const unavailable = (
	reason: string
): Extract<BlockAnswer, { status: 'unavailable' }> => ({
	status: 'unavailable',
	reason
});

/** The answers of a node that proves no blocks. */
export const noBlockProofs = (
	blocks: readonly IBlockQuestion[]
): BlockAnswer[] => blocks.map((): BlockAnswer => unavailable(NO_RULES));

const keyOf = (height: number, hash: string): string => `${height}/${hash}`;

/** The last header the proof of a block needs. */
const lastOf = (height: number, tip: IHeader): number =>
	Math.min(height + DEEP_BLOCKS, tip.height);

export class BlockProofs {
	private readonly proved = new ProvedBlocks<IProved>(MAX_BLOCKS);
	/** Every question without an answer, by its block. */
	private readonly open = new Map<string, IOpenQuestion>();
	/** Those that no list is on its way for, the oldest call's first. */
	private readonly waiting = new Set<IOpenQuestion>();
	private lists = 0;
	/** The headers that the lists on their way were asked for. */
	private headers = 0;
	/** The lists that came back with nothing since the last one that did not. */
	private empty = 0;
	/** Counts the tips that did not build on the one before. */
	private era = 0;

	constructor(
		private readonly electrum: () => Electrum,
		private readonly timeoutMs: number,
		/** The floor of the rules for real blocks, or undefined where they do not run. */
		private readonly floor: () => number | undefined
	) {}

	/** One answer for each block, in the order asked. Always ends, and no server makes it reject. */
	async prove(blocks: readonly IBlockQuestion[]): Promise<BlockAnswer[]> {
		if (this.floor() === undefined) return noBlockProofs(blocks);
		// All before the first is opened: one that a hole in the list left open
		// would never get an answer.
		const questions = blocks.map(({ header, height }) => ({ header, height }));
		if (!this.lists) this.empty = 0;
		const tip = this.look();
		const fresh: IOpenQuestion[] = [];
		const findings = questions.map((asked) => this.find(asked, tip, fresh));
		for (const question of fresh.sort((a, b) => a.height - b.height))
			this.waiting.add(question);
		this.send();
		const found = await Promise.all(findings);
		const last = this.look();
		return found.map((finding) => this.answer(finding, last));
	}

	/** The block of a funding the engine proved under this tip, for the host's question that follows. */
	learn(height: number, hash: string, tip: IHeader): void {
		const now = this.look();
		if (now?.hash !== tip.hash || now.height !== tip.height) return;
		const key = keyOf(height, hash);
		if (this.proved.get(key)) return;
		const depth = tip.height - height;
		this.proved.keep(key, {
			height,
			deep: depth >= DEEP_BLOCKS,
			era: depth <= DEEP_BLOCKS ? this.era : undefined
		});
	}

	/** The wallet's tip now, or undefined while it has none that passes the rules. */
	private look(): ITip | undefined {
		const floor = this.floor();
		const tip = { ...this.electrum().getBlockHeader() };
		if (floor === undefined || !Number.isSafeInteger(tip.height))
			return undefined;
		try {
			if (this.proved.follow(tip, acceptedBlock(tip, floor)) === 'other')
				this.era++;
		} catch {
			return undefined;
		}
		return { ...tip, floor };
	}

	private find(
		{ header, height }: IBlockQuestion,
		tip: ITip | undefined,
		fresh: IOpenQuestion[]
	): Finding | Promise<Finding> {
		// First: while the network's own work is below the floor, a real header is
		// too, and is not wrong.
		if (!tip) return unavailable(NO_TIP);
		let hash: string;
		try {
			const hex = Buffer.from(header).toString('hex');
			hash = checkedHeader(hex, tip.floor).getId();
			if (!Number.isSafeInteger(height) || height < 1)
				throw new Error('Invalid block height');
		} catch (error) {
			return { status: 'wrong', reason: (error as Error).message };
		}
		if (height > tip.height) return unavailable(ABOVE_TIP);
		const key = keyOf(height, hash);
		const known = this.proved.get(key);
		if (known) return known;
		const open = this.open.get(key);
		if (open) return open.found;
		if (this.open.size >= MAX_BLOCKS) return unavailable(TOO_MANY);
		let settle!: (finding: Finding) => void;
		const found = new Promise<Finding>((done) => (settle = done));
		const question = { key, height, hash, found, settle };
		this.open.set(key, question);
		fresh.push(question);
		return found;
	}

	private answer(finding: Finding, tip: ITip | undefined): BlockAnswer {
		if ('status' in finding) return finding;
		const { height, deep, era } = finding;
		const reachesTip = era === this.era;
		if (!tip) return unavailable(NO_TIP);
		if (!deep && !reachesTip) return unavailable(OTHER_TIP);
		if (height > tip.height) return unavailable(ABOVE_TIP);
		return {
			status: 'proved',
			confirmations: tip.height - height + 1,
			reachesTip
		};
	}

	/**
	 * Sends lists while there is room on the way. Each that came back with
	 * nothing takes the place of one, so a dead server is sent 8 in all.
	 */
	private send(): void {
		while (
			this.lists < LISTS_AT_ONCE - this.empty &&
			this.headers < HEADERS_AT_ONCE
		) {
			const tip = this.look();
			if (!tip) return this.giveUp(NO_TIP);
			if (!this.electrum().connectedServer) return this.giveUp(NO_SERVER);
			this.giveUp(ABOVE_TIP, tip.height);
			const [oldest] = this.waiting;
			if (!oldest) return;
			const first = oldest.height;
			const batch = [...this.waiting].filter(
				({ height }) =>
					height >= first && lastOf(height, tip) < first + LONGEST_LIST
			);
			for (const question of batch) this.waiting.delete(question);
			const last = Math.max(...batch.map(({ height }) => lastOf(height, tip)));
			const asked = last - first + 1;
			this.lists++;
			this.headers += asked;
			void this.read(batch, first, last, tip).then((some) => {
				this.lists--;
				this.headers -= asked;
				this.empty = some ? 0 : this.empty + 1;
				this.send();
			});
		}
		if (this.empty >= LISTS_AT_ONCE) this.giveUp(NO_HEADERS);
	}

	/** Ends what waits, or only what is above a height. */
	private giveUp(reason: string, height = 0): void {
		const ended = [...this.waiting].filter(
			(question) => question.height > height
		);
		for (const question of ended) this.waiting.delete(question);
		this.settle(ended, () => unavailable(reason));
	}

	private settle(
		questions: IOpenQuestion[],
		finding: (question: IOpenQuestion) => Finding
	): void {
		for (const question of questions) {
			this.open.delete(question.key);
			question.settle(finding(question));
		}
	}

	/** Reads one list for the blocks it holds the proofs of. Whether it gave any headers. */
	private async read(
		batch: IOpenQuestion[],
		first: number,
		last: number,
		tip: ITip
	): Promise<boolean> {
		const { era } = this;
		const blocks: Block[] = [];
		const fault = await this.readHeaders(blocks, first, last, tip);
		this.look();
		const end = first + blocks.length - 1;
		this.settle(batch, ({ key, height, hash }): Finding => {
			if (lastOf(height, tip) > end) return unavailable(fault);
			const deep = tip.height - height >= DEEP_BLOCKS;
			if (!deep && era !== this.era) return unavailable(OTHER_TIP);
			if (blocks[height - first].getId() !== hash)
				return { ...unavailable(OTHER_BLOCK), otherBlock: true };
			const proved = {
				height,
				deep,
				era: end === tip.height ? era : undefined
			};
			this.proved.keep(key, proved);
			return proved;
		});
		return blocks.length > 0;
	}

	/**
	 * Reads the headers from `first` to `last` in as many parts as the server
	 * gives them in, for 30 seconds in all. What kept it from the end, or ''.
	 */
	private async readHeaders(
		blocks: Block[],
		first: number,
		last: number,
		tip: ITip
	): Promise<string> {
		const source = this.electrum();
		const server = source.connectedServer;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<undefined>((end): void => {
			timer = setTimeout(() => end(undefined), this.timeoutMs);
		});
		try {
			while (first + blocks.length <= last) {
				const next = first + blocks.length;
				const missing = last - next + 1;
				const answer = await Promise.race([
					source
						.requestFromServer('blockchain.block.headers', [next, missing])
						.catch((): undefined => undefined),
					late
				]);
				if (this.electrum() !== source || source.connectedServer !== server)
					return OTHER_SERVER;
				const headers = answer ? headersIn(answer, missing) : [];
				if (!headers.length) return NO_HEADERS;
				appendHeaders(blocks, headers, first, tip, tip.floor);
			}
			return '';
		} catch (error) {
			return (error as Error).message;
		} finally {
			clearTimeout(timer);
		}
	}
}
