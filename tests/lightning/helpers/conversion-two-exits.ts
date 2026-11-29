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
import { expect } from 'chai';
import { ASSET_CONVERSION_FUNDING_TEXTS } from '../../../src/lightning/channel/asset-conversion-transport';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../../src/lightning/channel/types';
import {
	ChainWatcher,
	computeScriptHash,
	type IChainBackend
} from '../../../src/lightning/chain/chain-watcher';
import { FINAL_CONVERSION_TEXTS } from '../../../src/lightning/storage/final-conversion-exits';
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
	notMatching: 'Requested exit does not match a current funding commitment',
	restore:
		'Restore of a channel with a pending type conversion is not supported yet'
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
function branchesOf(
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

export class TwoExitBackend implements IChainBackend {
	private heads: Array<(height: number) => void> = [];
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
	newBlock(height: number): void {
		for (const cb of this.heads) cb(height);
	}
	async subscribeToHeaders(cb: (height: number) => void): Promise<void> {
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
	height: number
): Promise<IWatchedCandidate> {
	const backend = new TwoExitBackend();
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
	backend.newBlock(PAIR_HEIGHT + 6);
	const settle = async (): Promise<void> => {
		for (let n = 0; n < 20; n++)
			await new Promise((done) => setImmediate(done));
	};
	await watcher.watchFinalFundingOutput(
		x.p.channelId,
		x.cand,
		x.candIndex,
		1,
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
