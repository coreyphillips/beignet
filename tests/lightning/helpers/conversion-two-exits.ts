/**
 * #2151 Step 4c2: the shared set-up of the two-exit tests. A released pair
 * (both sides wrote `conversion-released`) with its parent and candidate
 * named, the asset pair's watched state of 11, S5, the chain driven through
 * the manager as the chain watcher drives it, and the readers the cases
 * compare (the recorded exit, the device's choice, the observed close).
 *
 * The new texts of section 9 are pinned here as literals and read from
 * where section 9 puts them, `FINAL_CONVERSION_TEXTS.exitChoice` and
 * `ASSET_CONVERSION_FUNDING_TEXTS.unreadableClose` and `.unobservedClose`;
 * on the base those members do not exist, so the case that compares them
 * fails at run time.
 */
import { createHash } from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import type { BIP32Interface } from 'bip32';
import { expect } from 'chai';
import {
	finalChannelOutputClaims,
	type IFinalOutputClaim
} from '../../../src/lightning/chain/final-output-claims';
import { ASSET_CONVERSION_FUNDING_TEXTS } from '../../../src/lightning/channel/asset-conversion-transport';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../../src/lightning/channel/types';
import {
	ChainWatcher,
	computeScriptHash,
	type IChainBackend
} from '../../../src/lightning/chain/chain-watcher';
import { ElectrumBackend } from '../../../src/lightning/chain/electrum-backend';
import { FINAL_CONVERSION_TEXTS } from '../../../src/lightning/storage/final-conversion-exits';
import {
	verifyAssetSpliceInclusion,
	type IAssetSpliceInclusionRecovery
} from '../../../src/lightning/chain/asset-splice-inclusion';
import type { IAssetSpliceAnchor } from '../../../src/lightning/channel/asset-splice-lock';
import type { IHeader } from '../../../src/types/electrum';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { ecc } from '../../../src/utils/ecc';
import type { Scratch } from './channel-type-pairs';
import {
	PAIR_HEIGHT,
	type IConversionPair,
	type IPairOptions
} from './conversion-managers';
import {
	candidateTxidOf,
	eventOf,
	fundingPair,
	giverSide,
	internalHash,
	kindsOf,
	plant,
	startFunding
} from './conversion-funding';

// ---------------------------------------------------------------------------
// Texts (section 9)
// ---------------------------------------------------------------------------

/** The new texts of section 9, exact. */
export const EXIT_TEXTS = {
	exitChoice: 'Asset conversion exit needs its funding outpoint named',
	unreadableClose:
		'This channel cannot force close while its asset conversion records do not read',
	unobservedClose:
		'Asset conversion close waits for an observed funding outpoint'
} as const;

/** The same texts as the source exports them (absent on the base). */
export function exportedExitTexts(): Record<keyof typeof EXIT_TEXTS, unknown> {
	return {
		exitChoice: FINAL_CONVERSION_TEXTS.exitChoice,
		unreadableClose: ASSET_CONVERSION_FUNDING_TEXTS.unreadableClose,
		unobservedClose: ASSET_CONVERSION_FUNDING_TEXTS.unobservedClose
	};
}

/** The base's own texts these cases meet. */
export const BASE_TEXTS = {
	notMatching: 'Requested exit does not match a current funding commitment'
} as const;

export const SCRIPT = Buffer.from('0014' + '22'.repeat(20), 'hex');
export const DESTINATION = Buffer.from('0014' + 'cd'.repeat(20), 'hex');

// ---------------------------------------------------------------------------
// The released pair
// ---------------------------------------------------------------------------

export interface IExitPair {
	p: IConversionPair;
	kind: 'plain' | 'asset';
	/** The giver and the taker. */
	G: 0 | 1;
	K: 0 | 1;
	/** The candidate's and the parent's funding txids, display order. */
	cand: string;
	parent: string;
	candIndex: number;
	parentIndex: number;
}

/** The parent and candidate of side i's retained exits. */
export function branchesOf(
	store: SqliteStorage,
	id: string
): Pick<IExitPair, 'cand' | 'parent' | 'candIndex' | 'parentIndex'> {
	const exits = eventOf(store, id, 'conversion-exits') as unknown as {
		parent: { fundingTxid: string; outputIndex: number };
		candidate: { fundingTxid: string; outputIndex: number };
	};
	return {
		cand: candidateTxidOf(store, id),
		parent: exits.parent.fundingTxid,
		candIndex: exits.candidate.outputIndex,
		parentIndex: exits.parent.outputIndex
	};
}

/**
 * A pair of `kind` whose conversion both sides released (side 0 starts,
 * the opener gives). On the asset pair the watched state of 11, S5 follows
 * at both sides: the startup restore (which creates the opening's
 * collateral entry), the opening's anchor and the parent's report at the
 * pair's height.
 */
export async function releasedPair(
	s: Scratch,
	kind: 'plain' | 'asset',
	options: IPairOptions = {}
): Promise<IExitPair> {
	const p = await fundingPair(s, kind, options);
	const G = giverSide(p);
	const K = (1 - G) as 0 | 1;
	await startFunding(p, 0);
	for (const i of [G, K])
		expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
			'conversion-released'
		);
	const x: IExitPair = { p, kind, G, K, ...branchesOf(p.stores[G], p.id) };
	if (kind === 'asset') for (const i of [G, K]) await watchedAsset(x, i);
	return x;
}

/** 11, S5: the opening's watch state on side i of an asset pair. */
export async function watchedAsset(x: IExitPair, i: 0 | 1): Promise<void> {
	const m = x.p.managers[i];
	m.restoreFinalOpeningBroadcasts();
	m.observeAssetOpeningAnchor(x.p.id, true, undefined, PAIR_HEIGHT);
	m.observeFinalFunding(x.p.id, x.parent, PAIR_HEIGHT, false);
	await settleLong(x.p);
}

/** Let the link, the host promises and the anchor tails run. */
export async function settleLong(p: IConversionPair): Promise<void> {
	for (let n = 0; n < 10; n++) {
		await new Promise((done) => setImmediate(done));
		await p.settle();
	}
}

// ---------------------------------------------------------------------------
// The chain, as the chain watcher reports it to the manager
// ---------------------------------------------------------------------------

/** A report of `txid`'s funding output to side i. */
export function report(
	x: IExitPair,
	i: 0 | 1,
	txid: string,
	height: number | undefined,
	parentAtDepth = false
): void {
	x.p.managers[i].observeFinalFunding(x.p.id, txid, height, parentAtDepth);
}

/** The parent's output spent in the mempool: its observation and depth go (CW:2825-2831). */
export function dropParent(x: IExitPair, i: 0 | 1): void {
	report(x, i, x.parent, undefined);
	x.p.managers[i].forgetFinalFundingConfirmation(x.p.channelId, x.parent);
}

/** The candidate leaves the view: its observation and depth go. */
export function dropCandidate(x: IExitPair, i: 0 | 1): void {
	report(x, i, x.cand, undefined);
	x.p.managers[i].forgetFinalFundingConfirmation(x.p.channelId, x.cand);
}

/** Nothing of the channel observed or at depth on side i. */
export function nothingObserved(x: IExitPair, i: 0 | 1): void {
	x.p.managers[i].forgetFinalFundingConfirmation(x.p.channelId);
	report(x, i, x.parent, undefined);
	report(x, i, x.cand, undefined);
}

/** The candidate in the mempool with the parent at depth, the parent's coin gone. */
export function candidateInMempool(x: IExitPair, i: 0 | 1): void {
	dropParent(x, i);
	report(x, i, x.cand, 0, true);
}

/** The candidate confirmed at depth, the parent's coin gone. */
export function candidateConfirmed(
	x: IExitPair,
	i: 0 | 1,
	height = PAIR_HEIGHT + 1
): void {
	dropParent(x, i);
	report(x, i, x.cand, height, false);
	x.p.managers[i].handleFundingConfirmed(x.p.channelId, x.cand as never);
}

/** `handleFundingSpent` of `tx` on side i, naming the outpoint it spends. */
export function spent(
	x: IExitPair,
	i: 0 | 1,
	tx: bitcoin.Transaction,
	height: number,
	outpoint: { txid: string; outputIndex: number }
): unknown {
	return x.p.managers[i].handleFundingSpent(
		x.p.channelId,
		tx,
		height,
		SCRIPT,
		10,
		undefined,
		undefined,
		undefined,
		outpoint
	);
}

/** A transaction the channel does not know, spending `outpoint`. */
export function strangerOn(outpoint: {
	txid: string;
	outputIndex: number;
}): bitcoin.Transaction {
	const tx = new bitcoin.Transaction();
	tx.addInput(internalHash(outpoint.txid), outpoint.outputIndex);
	tx.addOutput(SCRIPT, 1000);
	return tx;
}

export const parentOutpoint = (
	x: IExitPair
): { txid: string; outputIndex: number } => ({
	txid: x.parent,
	outputIndex: x.parentIndex
});
export const candidateOutpoint = (
	x: IExitPair
): { txid: string; outputIndex: number } => ({
	txid: x.cand,
	outputIndex: x.candIndex
});

/** The parent's funding transaction of a released pair, from side i's latest retained exits. */
export function parentTx(x: IExitPair, i: 0 | 1): bitcoin.Transaction {
	const exits = eventOf(
		x.p.stores[i],
		x.p.id,
		'conversion-exits'
	) as unknown as {
		parent: { funding: { fundingTxHex: string } };
	};
	return bitcoin.Transaction.fromHex(exits.parent.funding.fundingTxHex);
}

/** The candidate transaction as side i holds it (its broadcast or its released entry). */
export function candidateTx(x: IExitPair): bitcoin.Transaction {
	for (const i of [x.K, x.G]) {
		const raw = x.p.broadcasts[i].find((b) => {
			try {
				return bitcoin.Transaction.fromBuffer(b).getId() === x.cand;
			} catch {
				return false;
			}
		});
		if (raw) return bitcoin.Transaction.fromBuffer(raw);
	}
	throw new Error('fixture: the candidate was not broadcast');
}

// ---------------------------------------------------------------------------
// Exits and choices
// ---------------------------------------------------------------------------

/** The display txid the first input of `raw` spends. */
export function spendsOf(raw: Buffer | bitcoin.Transaction): string {
	const tx = Buffer.isBuffer(raw) ? bitcoin.Transaction.fromBuffer(raw) : raw;
	return Buffer.from(tx.ins[0].hash).reverse().toString('hex');
}

/** Side i's own signed exit on the funding `txid`, from its exit set. */
export function exitOn(x: IExitPair, i: 0 | 1, txid: string): Buffer {
	const found = x.p.stores[i]
		.loadFinalFundingExits(x.p.id)
		.find((e) => e.fundingTxid.equals(internalHash(txid)));
	if (!found) throw new Error('fixture: no exit on ' + txid);
	return found.exit;
}

export const sha256Hex = (raw: Buffer): string =>
	createHash('sha256').update(raw).digest('hex');

interface IAuthorityView {
	exitRequest(id: string): unknown;
	chosenFundingExit(id: string): string | null;
	recordExitRequest(id: string, exit: string): void;
	recordFundingExitChoice(id: string, digest: string): void;
}
export const authorityOf = (store: SqliteStorage): IAuthorityView =>
	(store as unknown as { openingAuthority: IAuthorityView }).openingAuthority;

/** The device's recorded choice digest on side i. */
export const choiceOf = (x: IExitPair, i: 0 | 1): string | null =>
	authorityOf(x.p.stores[i]).chosenFundingExit(x.p.id);

/** What the funding of side i's recorded exit (`exitToBroadcast`) is: 'parent', 'candidate', 'none' or the txid. */
export function recordedBranch(x: IExitPair, i: 0 | 1): string {
	const raw = x.p.stores[i].loadFinalDaemonOpening(x.p.id)?.exitToBroadcast;
	return raw ? branchOf(x, raw) : 'none';
}
export function branchOf(x: IExitPair, raw: Buffer): string {
	const txid = spendsOf(raw);
	return txid === x.parent ? 'parent' : txid === x.cand ? 'candidate' : txid;
}

/** The exits side i broadcast since `mark`, by branch. */
export function exitBroadcasts(x: IExitPair, i: 0 | 1, mark: number): string[] {
	const exits = [x.parent, x.cand].map((t) => {
		try {
			return bitcoin.Transaction.fromBuffer(exitOn(x, i, t)).getId();
		} catch {
			return '';
		}
	});
	return x.p.broadcasts[i]
		.slice(mark)
		.map((raw) => bitcoin.Transaction.fromBuffer(raw).getId())
		.filter((id) => id === exits[0] || id === exits[1])
		.map((id) => (id === exits[0] ? 'parent' : 'candidate'));
}

/** Side i's operator force close, summarised. */
export function forceExit(
	x: IExitPair,
	i: 0 | 1
): { ok: boolean; error?: string; branch?: string } {
	const r = x.p.managers[i].forceClose(x.p.channelId, SCRIPT);
	const tx = r.actions.find((a) => 'tx' in a) as { tx?: Buffer } | undefined;
	return {
		ok: r.ok,
		...(r.error !== undefined && { error: r.error }),
		...(tx?.tx && { branch: branchOf(x, tx.tx) })
	};
}

/** The manager's private `observedFinalExit(id)`, by branch, or 'throws: ...'. */
export function observedBranch(x: IExitPair, i: 0 | 1): string {
	try {
		const h = (
			x.p.managers[i] as unknown as {
				observedFinalExit(id: string): Buffer | undefined;
			}
		).observedFinalExit(x.p.id);
		if (!h) return 'undefined';
		const txid = Buffer.from(h).reverse().toString('hex');
		return txid === x.parent ? 'parent' : txid === x.cand ? 'candidate' : txid;
	} catch (e) {
		return 'throws: ' + (e as Error).message;
	}
}

/** The manager's private `finalObservedClose` entry of the channel. */
export function closeOf(
	m: ChannelManager,
	id: string
): { txid: string; state: ChannelState; spends?: string[] } | undefined {
	return (
		m as unknown as {
			finalObservedClose: Map<
				string,
				{ txid: string; state: ChannelState; spends?: string[] }
			>;
		}
	).finalObservedClose.get(id);
}

/** Side i's listed state of the channel. */
export const listedState = (x: IExitPair, i: 0 | 1): ChannelState | undefined =>
	x.p.managers[i].finalOpeningInfo(x.p.channelId)[0]?.state;

/** Side i's final transport depth of the channel. */
export const hasDepth = (x: IExitPair, i: 0 | 1): boolean =>
	(
		x.p.managers[i] as unknown as {
			finalTransport: { hasDepth(id: string): boolean };
		}
	).finalTransport.hasDepth(x.p.id);

/** Run `run`, returning 'ok', the value's text or 'throws: <message>'. */
export function attempt(run: () => unknown): string {
	try {
		const v = run();
		if (v === undefined) return 'ok';
		return Buffer.isBuffer(v)
			? 'ok: ' + v.length + ' bytes'
			: 'ok: ' + String(v);
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

type IStoredNonces = { signing?: { conversionExit?: string } };
interface IOpeningRecordView {
	finalOpeningRecord(id: string): { nonces: IStoredNonces } | null;
	updateOpeningNonces(id: string, fn: (state: IStoredNonces) => void): unknown;
}
const recordView = (store: SqliteStorage): IOpeningRecordView =>
	store as unknown as IOpeningRecordView;

/** The opening's nonces as the wallet stores them (its private record read). */
export const openingNonces = (
	store: SqliteStorage,
	id: string
): IStoredNonces => recordView(store).finalOpeningRecord(id)!.nonces;

/** 1.2's stored candidate exit bytes (`signing.conversionExit`), hex. */
export const storedExitBytes = (
	store: SqliteStorage,
	id: string
): string | undefined => openingNonces(store, id).signing?.conversionExit;

/** Replace 1.2's stored bytes through the wallet's own commit. */
export function writeStoredExitBytes(
	store: SqliteStorage,
	id: string,
	hex: string
): void {
	recordView(store).updateOpeningNonces(id, (state) => {
		state.signing!.conversionExit = hex;
	});
}

/** 4c1 R5's malformed scope on side i. */
export function plantR5(x: IExitPair, i: 0 | 1): void {
	plant(x.p.stores[i], x.p.id, {
		kind: 'conversion-other',
		digest: eventOf(x.p.stores[i], x.p.id, 'conversion-exits')!.digest
	});
}

/**
 * Make side i's next wallet commit that sets `exitRequested` fail after
 * its callback ran: the device (its own signer file) has recorded the
 * request and the choice, the wallet's nonces have not, which is what a
 * crash between the two leaves (1.2, V2-M1). Commits before it, such as
 * the stored exit bytes of 1.2, go through.
 */
export function crashAtExitCommit(store: SqliteStorage): () => void {
	type Update = (
		id: string,
		fn: (
			nonces: { signing?: { exitRequested?: boolean } },
			...a: unknown[]
		) => unknown
	) => unknown;
	const owner = store as unknown as { updateOpeningNonces: Update };
	const original = owner.updateOpeningNonces;
	owner.updateOpeningNonces = function (this: unknown, id, fn): unknown {
		return original.call(this, id, (nonces, ...a) => {
			const before = !!nonces.signing?.exitRequested;
			const out = fn(nonces, ...a);
			if (!before && nonces.signing?.exitRequested) {
				owner.updateOpeningNonces = original;
				throw new Error('crash after the device commit');
			}
			return out;
		});
	};
	return (): void => {
		owner.updateOpeningNonces = original;
	};
}

// ---------------------------------------------------------------------------
// Witnesses
// ---------------------------------------------------------------------------

/**
 * Whether input `index` of `tx` carries a valid BIP 341 witness for the
 * P2TR prevout `script` of `value`: a key-path signature, or a script-path
 * signature by the 32-byte key that leads the revealed leaf.
 */
export function validTaprootWitness(
	tx: bitcoin.Transaction,
	index: number,
	script: Buffer,
	value: number
): boolean {
	const w = tx.ins[index].witness;
	if (!w.length || script.length !== 34 || script[0] !== 0x51) return false;
	const sigOf = (sig: Buffer): { sig: Buffer; type: number } =>
		sig.length === 65
			? { sig: sig.subarray(0, 64), type: sig[64] }
			: { sig, type: bitcoin.Transaction.SIGHASH_DEFAULT };
	if (w.length === 1) {
		const { sig, type } = sigOf(w[0]);
		const hash = tx.hashForWitnessV1(index, [script], [value], type);
		return ecc.verifySchnorr(hash, script.subarray(2), sig);
	}
	const control = w[w.length - 1];
	const leaf = w[w.length - 2];
	if (leaf[0] !== 0x20) return false;
	const version = control[0] & 0xfe;
	const leafHash = bitcoin.crypto.taggedHash(
		'TapLeaf',
		Buffer.concat([Buffer.from([version]), compactSize(leaf.length), leaf])
	);
	const { sig, type } = sigOf(w[0]);
	const hash = tx.hashForWitnessV1(index, [script], [value], type, leafHash);
	return ecc.verifySchnorr(hash, leaf.subarray(1, 33), sig);
}
function compactSize(n: number): Buffer {
	if (n < 0xfd) return Buffer.from([n]);
	const b = Buffer.alloc(3);
	b[0] = 0xfd;
	b.writeUInt16LE(n, 1);
	return b;
}

// ---------------------------------------------------------------------------
// A chain watcher over a real pair manager (the unit style of
// chain-watcher.test.ts, with a smaller mock backend)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// #2151 Step 5a: regtest headers, so the chain inclusion verifier of
// src/lightning/chain/asset-splice-inclusion.ts accepts an anchor
// ---------------------------------------------------------------------------

const REGTEST_BITS = 0x207fffff;
const tagged = (tag: string): Buffer =>
	createHash('sha256')
		.update('two-exit headers ' + tag)
		.digest();

/** A regtest header over `prev` and `root`, mined to the regtest target. */
function minedHeader(prev: Buffer, root: Buffer, time: number): bitcoin.Block {
	const block = new bitcoin.Block();
	block.version = 0x20000000;
	block.prevHash = prev;
	block.merkleRoot = root;
	block.timestamp = time;
	block.bits = REGTEST_BITS;
	block.nonce = 0;
	while (!block.checkProofOfWork()) block.nonce++;
	return block;
}

/**
 * A chain of regtest headers from `base` up, with transactions placed at
 * position 1 of a block (position 0 is a placeholder coinbase, which the
 * verifier refuses). `include` and `remine` rebuild the block at a height
 * and every block above it, so their hashes change, as a reorganisation
 * does; `vanish` takes a transaction out of its block the same way.
 */
export class HeaderChain {
	private blocks: bitcoin.Block[] = [];
	private readonly placed = new Map<number, string>();
	private readonly salts = new Map<number, number>();

	constructor(readonly base = PAIR_HEIGHT - 20) {}

	get tipHeight(): number {
		return this.base + this.blocks.length - 1;
	}

	private coinbase(height: number): Buffer {
		return tagged('coinbase ' + height + ' ' + (this.salts.get(height) ?? 0));
	}

	private rootAt(height: number): Buffer {
		const txid = this.placed.get(height);
		if (!txid)
			return tagged('empty ' + height + ' ' + (this.salts.get(height) ?? 0));
		return bitcoin.crypto.hash256(
			Buffer.concat([this.coinbase(height), Buffer.from(txid, 'hex').reverse()])
		);
	}

	/** Rebuild every block from `from` up to `tip` (at least the current tip). */
	private rebuild(from: number, tip = this.tipHeight): void {
		const top = Math.max(tip, this.tipHeight, from);
		this.blocks = this.blocks.slice(0, Math.max(0, from - this.base));
		for (let h = this.base + this.blocks.length; h <= top; h++) {
			const prev = this.blocks.length
				? this.blocks[this.blocks.length - 1].getHash()
				: tagged('genesis');
			this.blocks.push(minedHeader(prev, this.rootAt(h), 1_700_000_000 + h));
		}
	}

	/** Grow the chain to `tip`. */
	extend(tip: number): void {
		if (tip > this.tipHeight) this.rebuild(this.tipHeight + 1, tip);
	}

	/** Place `txid` in the block at `height` and grow the chain to `tip`. */
	include(txid: string, height: number, tip = height): void {
		for (const [h, t] of this.placed) if (t === txid) this.placed.delete(h);
		this.placed.set(height, txid);
		this.rebuild(height, Math.max(tip, height));
	}

	/** Mine the block at `height` again (a new hash; the same transactions). */
	remine(height: number): void {
		this.salts.set(height, (this.salts.get(height) ?? 0) + 1);
		this.rebuild(height);
	}

	/** Take `txid` out of its block (a reorganisation that drops it). */
	vanish(txid: string): void {
		for (const [h, t] of [...this.placed])
			if (t === txid) {
				this.placed.delete(h);
				this.salts.set(h, (this.salts.get(h) ?? 0) + 1);
				this.rebuild(h);
			}
	}

	/** Keep the chain as it is. The answer puts it back: its branch wins again. */
	keep(): () => void {
		const blocks = [...this.blocks],
			placed = [...this.placed],
			salts = [...this.salts];
		return (): void => {
			this.blocks = [...blocks];
			this.placed.clear();
			for (const [h, t] of placed) this.placed.set(h, t);
			this.salts.clear();
			for (const [h, n] of salts) this.salts.set(h, n);
		};
	}

	/** The height `txid` is placed at, if any. */
	heightOf(txid: string): number | undefined {
		for (const [h, t] of this.placed) if (t === txid) return h;
		return undefined;
	}

	/** The block hash (display order) at `height`. */
	hashAt(height: number): string {
		return this.block(height).getId();
	}

	private block(height: number): bitcoin.Block {
		const b = this.blocks[height - this.base];
		if (!b) throw new Error('Asset splice header unavailable');
		return b;
	}

	tip(): IHeader {
		const b = this.block(this.tipHeight);
		return { height: this.tipHeight, hash: b.getId(), hex: b.toHex(true) };
	}

	/** The 80-byte header at `height`, hex, as `blockchain.block.header` answers it. */
	hexAt(height: number): string {
		return this.block(height).toHex(true);
	}

	/** The electrum `blockchain.transaction.get_merkle` answer. */
	branch(txid: string, height: number): unknown {
		if (this.placed.get(height) !== txid) return { error: 'not in block' };
		return {
			block_height: height,
			pos: 1,
			merkle: [Buffer.from(this.coinbase(height)).reverse().toString('hex')]
		};
	}

	/** `getAssetSpliceInclusion` over these headers, through the engine's verifier. */
	prove(
		txid: string,
		height: number,
		recovery?: IAssetSpliceInclusionRecovery
	): Promise<IAssetSpliceAnchor> {
		const tip = this.tip();
		return verifyAssetSpliceInclusion(
			txid,
			height,
			tip,
			async (h: number): Promise<string> => this.block(h).toHex(true),
			async (): Promise<unknown> => this.branch(txid, height),
			(): void => undefined,
			recovery
		);
	}
}

/** The reads `electrumOver`'s source answers with an error, each counted down as it is read. */
export interface IElectrumFaults {
	/** Header reads (`getBlockHex`). */
	headers: number;
	/** Merkle branch reads (`getTransactionMerkle`). */
	proofs: number;
	/** Every branch is answered with a wrong sibling: a refusal, not a failed read. */
	wrongBranch?: boolean;
	/** The next failed header read answers only once this settles (taken by that read). */
	hold?: Promise<void>;
}

/**
 * #2383: the engine's `ElectrumBackend.getAssetSpliceInclusion` over a stub
 * Electrum source serving `chain`'s headers and branches, so a read that
 * fails throws from the production site.
 */
export function electrumOver(
	chain: HeaderChain,
	faults: IElectrumFaults
): ElectrumBackend {
	const source = {
		electrumNetwork: 'bitcoinRegtest',
		getBlockHeader: (): IHeader => chain.tip(),
		getBlockHex: async ({ height }: { height: number }): Promise<unknown> => {
			if (faults.headers > 0) {
				faults.headers--;
				const hold = faults.hold;
				faults.hold = undefined;
				await hold;
				return { isErr: (): boolean => true, error: new Error('Timed Out.') };
			}
			return { isErr: (): boolean => false, value: chain.hexAt(height) };
		},
		getTransactionMerkle: async (q: {
			tx_hash: string;
			height: number;
		}): Promise<unknown> => {
			if (faults.proofs > 0) {
				faults.proofs--;
				return { error: true, data: 'Timed Out.' };
			}
			const branch = chain.branch(q.tx_hash, q.height) as object;
			return faults.wrongBranch
				? { ...branch, merkle: ['00'.repeat(32)] }
				: branch;
		}
	};
	return new ElectrumBackend(source as never, 4000);
}

export class TwoExitBackend implements IChainBackend {
	private heads: Array<(height: number, linked?: boolean) => void> = [];
	/**
	 * #2151 Step 5a: the inclusion lookup, set only by `withHeaders`, so a
	 * backend built without headers has none (contract 2.3, N12).
	 */
	getAssetSpliceInclusion?: (
		txid: string,
		height: number,
		recovery?: IAssetSpliceInclusionRecovery
	) => Promise<IAssetSpliceAnchor>;
	/** Answer `getAssetSpliceInclusion` from `chain`, and record each call. */
	withHeaders(chain: HeaderChain, calls: unknown[][] = []): this {
		this.getAssetSpliceInclusion = (
			txid,
			height,
			recovery
		): Promise<IAssetSpliceAnchor> => {
			calls.push([txid, height, recovery]);
			return chain.prove(txid, height, recovery);
		};
		return this;
	}
	private readonly history = new Map<
		string,
		{ txid: string; height: number }[]
	>();
	private readonly txs = new Map<string, Buffer>();
	coins = new Map<
		string,
		{ txid: string; outputIndex: number; valueSat: number; height: number }[]
	>();
	setHistory(sh: string, h: { txid: string; height: number }[]): void {
		this.history.set(sh, h);
	}
	setTransaction(tx: bitcoin.Transaction): void {
		this.txs.set(tx.getId(), tx.toBuffer());
	}
	newBlock(height: number, linked?: boolean): void {
		for (const cb of this.heads) cb(height, linked);
	}
	async subscribeToHeaders(
		cb: (height: number, linked?: boolean) => void
	): Promise<void> {
		this.heads.push(cb);
	}
	async subscribeToScriptHash(): Promise<void> {
		return undefined;
	}
	async getScriptHashHistory(
		sh: string
	): Promise<{ txid: string; height: number }[]> {
		return this.history.get(sh) ?? [];
	}
	async getTransaction(txid: string): Promise<Buffer> {
		const raw = this.txs.get(txid);
		if (!raw) throw new Error('Transaction not found: ' + txid);
		return raw;
	}
	async broadcastTransaction(hex: string): Promise<string> {
		return bitcoin.Transaction.fromHex(hex).getId();
	}
	async listUnspent(
		sh: string
	): Promise<
		{ txid: string; outputIndex: number; valueSat: number; height: number }[]
	> {
		return this.coins.get(sh) ?? [];
	}
}

export interface IWatchedCandidate {
	watcher: ChainWatcher;
	backend: TwoExitBackend;
	confirmed: string[];
	settle(): Promise<void>;
	stop(): void;
}

/**
 * A chain watcher on a mock backend over side i's real manager, watching
 * the candidate's funding output as a splice watch, with the candidate in
 * the mempool (`height` 0) or confirmed at `height`.
 */
export async function watchCandidateOutput(
	x: IExitPair,
	i: 0 | 1,
	height: number,
	options: {
		/** #2151 Step 5a: serve inclusion from these headers, tip included. */
		chain?: HeaderChain;
		/** The watch's minimum depth (default 1, the opening's). */
		depth?: number;
		/** The parent's history row, so the watcher computes `parentAtDepth`. */
		parentHeight?: number;
	} = {}
): Promise<IWatchedCandidate> {
	const backend = new TwoExitBackend();
	if (options.chain) backend.withHeaders(options.chain);
	const watcher = new ChainWatcher({
		backend,
		channelManager: x.p.managers[i],
		missingDebounceMs: 0
	} as never);
	const confirmed: string[] = [];
	watcher.on('funding:confirmed', (_id: Buffer, txid: string) =>
		confirmed.push(txid)
	);
	watcher.on('error', () => undefined);
	await watcher.start();
	const tx = candidateTx(x);
	const out = tx.outs[x.candIndex];
	const sh = computeScriptHash(Buffer.from(out.script));
	backend.setTransaction(tx);
	backend.setHistory(sh, [{ txid: x.cand, height }]);
	backend.coins.set(sh, [
		{ txid: x.cand, outputIndex: x.candIndex, valueSat: out.value, height }
	]);
	if (options.parentHeight !== undefined) {
		const parent = x.p.managers[i].finalSpliceParent(x.p.id, x.cand);
		if (parent) {
			const ptx = bitcoin.Transaction.fromHex(parent.fundingTxHex);
			backend.setHistory(
				computeScriptHash(ptx.outs[parent.fundingOutputIndex].script),
				[
					{ txid: ptx.getId(), height: options.parentHeight },
					{ txid: x.cand, height }
				]
			);
		}
	}
	backend.newBlock(options.chain ? options.chain.tipHeight : PAIR_HEIGHT + 6);
	const settle = async (): Promise<void> => {
		for (let n = 0; n < 20; n++)
			await new Promise((done) => setImmediate(done));
	};
	await watcher.watchFinalFundingOutput(
		x.p.channelId,
		x.cand,
		x.candIndex,
		options.depth ?? 1,
		Buffer.from(out.script),
		out.value,
		true
	);
	await settle();
	return {
		watcher,
		backend,
		confirmed,
		settle,
		stop: (): void => watcher.stop()
	};
}

// ---------------------------------------------------------------------------
// #2151 Step 5b, shared since Step 5c1: a start's watches and a chain
// watcher over a manager that scans one funding output's spend
// ---------------------------------------------------------------------------

export interface IWatchArgs {
	txid: string;
	index: number;
	depth: number;
	script: Buffer;
	value: number;
	splice?: boolean;
}

/** The final watches manager `m` arms for channel `id` from now on, with every argument. */
export function captureWatches(m: ChannelManager, id: string): IWatchArgs[] {
	const out: IWatchArgs[] = [];
	m.on(
		'watch:final-opening',
		(
			cid: Buffer,
			txid: string,
			index: number,
			depth: number,
			script: Buffer,
			value: number,
			splice?: boolean
		) => {
			if (cid.toString('hex') === id)
				out.push({
					txid,
					index,
					depth,
					script: Buffer.from(script),
					value,
					...(splice !== undefined && { splice })
				});
		}
	);
	return out;
}

export type ClaimBuilder = (
	id: Buffer,
	parent: bitcoin.Transaction,
	destination: Buffer,
	rate: number,
	trimmed?: (hash: Buffer, htlcId: bigint, preimage?: Buffer) => void
) => IFinalOutputClaim[];

/** The claim dispatcher of a wallet, as the node's chain watcher is given it. */
export const dispatcher =
	(storage: SqliteStorage, root: BIP32Interface): ClaimBuilder =>
	(id, parent, destination, rate, trimmed): IFinalOutputClaim[] =>
		finalChannelOutputClaims(
			{ storage, root },
			id,
			parent,
			destination,
			rate,
			undefined,
			trimmed,
			(cid) => storage.loadFinalChannelKind(cid)
		);

export interface ISpendWatch {
	/** handleFundingSpent's spending txids for the channel. */
	handled: string[];
	/** funding:spent's spending txids. */
	spent: string[];
	/** Each claim build: the commitment and the claims. */
	built: { parent: string; claims: IFinalOutputClaim[] }[];
	block(height: number): Promise<void>;
	stop(): void;
}

/**
 * A chain watcher on a mock backend over manager `m`, watching one funding
 * output with `history` on its script and no coin left, so a spend scan
 * runs; `build` answers the claims (none by default).
 */
export async function spendWatch(
	m: ChannelManager,
	channelId: Buffer,
	watch: IWatchArgs,
	txs: bitcoin.Transaction[],
	history: { txid: string; height: number }[],
	tip: number,
	build: ClaimBuilder = (): IFinalOutputClaim[] => []
): Promise<ISpendWatch> {
	const out: ISpendWatch = {
		handled: [],
		spent: [],
		built: [],
		block: async () => undefined,
		stop: () => undefined
	};
	const backend = new TwoExitBackend();
	for (const tx of txs) backend.setTransaction(tx);
	backend.setHistory(computeScriptHash(watch.script), history);
	const handle = m.handleFundingSpent;
	m.handleFundingSpent = function (
		this: ChannelManager,
		...a: Parameters<ChannelManager['handleFundingSpent']>
	): ReturnType<ChannelManager['handleFundingSpent']> {
		if (a[0].equals(channelId)) out.handled.push(a[1].getId());
		return handle.apply(this, a);
	};
	const watcher = new ChainWatcher({
		backend,
		channelManager: m,
		missingDebounceMs: 0,
		finalOutputClaims: ((...a: Parameters<ClaimBuilder>) => {
			const claims = build(...a);
			out.built.push({ parent: a[1].getId(), claims });
			return claims;
		}) as ClaimBuilder
	} as never);
	watcher.on('error', (): undefined => undefined);
	watcher.on('funding:spent', (cid: Buffer, tx: bitcoin.Transaction) => {
		if (cid.equals(channelId)) out.spent.push(tx.getId());
	});
	await watcher.start();
	const tick = async (): Promise<void> => {
		for (let n = 0; n < 60; n++)
			await new Promise((done) => setImmediate(done));
	};
	backend.newBlock(tip);
	await watcher.watchFinalFundingOutput(
		channelId,
		watch.txid,
		watch.index,
		watch.depth,
		watch.script,
		watch.value,
		watch.splice
	);
	await tick();
	out.block = async (height: number): Promise<void> => {
		backend.newBlock(height);
		await tick();
	};
	out.stop = (): void => {
		watcher.stop();
		m.handleFundingSpent = handle;
	};
	return out;
}

/** The watch arguments of a funding output, at `depth`. */
export function watchOf(
	tx: bitcoin.Transaction,
	index: number,
	depth: number,
	splice?: boolean
): IWatchArgs {
	return {
		txid: tx.getId(),
		index,
		depth,
		script: Buffer.from(tx.outs[index].script),
		value: tx.outs[index].value,
		...(splice !== undefined && { splice })
	};
}
