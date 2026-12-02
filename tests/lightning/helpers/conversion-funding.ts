/**
 * #2151 Step 4c1 (contract sections 1 to 13 and 15): the texts, readers and
 * drivers of the funding, release and replay tests. The members the step
 * adds (`signConversionSpliceFunding`, `releasedFinalConversions`, the
 * transport's released entries, `refusesClose`, `reconnect`,
 * `observeConversionSpend`, the new deps and event kinds) do not exist on
 * the base, so each is reached when a test runs, and a missing one fails
 * that test with what the contract expects instead of failing the file at
 * load time.
 */
import { createHash, randomBytes } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { encodeCommitmentSignedMessage } from '../../../src/lightning/message/channel-commitment';
import { encodeTxSignaturesMessage } from '../../../src/lightning/message/interactive-tx';
import { MessageType } from '../../../src/lightning/message/types';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { Scratch } from './channel-type-pairs';
import {
	agreeOnTerms,
	conversionPair,
	conversionTransportOf,
	startConversion,
	track,
	type IConversionPair,
	type IPairOptions,
	type ITermsOptions,
	type IWireMessage,
	type Role
} from './conversion-managers';
import {
	CONVERSION_SCOPE,
	conversionEvents,
	journalOf,
	type ConversionScopeEvent
} from './conversion-signing';
import { method } from './conversion-modules';

// ---------------------------------------------------------------------------
// Texts and bounds (sections 5, 9 and 13)
// ---------------------------------------------------------------------------

/** The new texts of section 13, exact. */
export const FUNDING_TEXTS = {
	giverInput: 'Asset conversion layout has no input from the quote giver',
	takerFirst: 'Asset conversion taker signed its funding first',
	signFunding: 'Asset conversion host could not sign the funding',
	signedBefore: 'Asset conversion candidate was signed before',
	inputSpent: 'Asset conversion peer input is spent or missing',
	inputUnverified: 'Asset conversion peer input is not verified unspent',
	giverFee: 'Asset conversion funding fee is too low for the signed inputs',
	takerFunding: 'Asset conversion taker funding is invalid: ',
	unanswered:
		'Asset conversion funding is unanswered; the channel stays quiet until the conversion is cancelled',
	releasedUpdate:
		'Peer updated a channel whose asset conversion funding is released',
	releasedClose:
		'This channel cannot close while its asset conversion funding is released; cancel the conversion or wait for it to confirm',
	unknownCandidate: 'Asset conversion candidate is not funded here',
	retransmit: 'Asset conversion does not retransmit candidate commitments',
	reserved: 'Asset conversion funding input is already reserved',
	walletHeld: 'Asset conversion records cannot be read; wallet funding is held',
	unreadable: 'Asset conversion records cannot be read: '
} as const;

/** The reused texts the funding step ends with. */
export const FUNDING_REUSED = {
	unexpected: 'Unexpected message during asset conversion',
	timedOut: 'Asset conversion timed out',
	expired: 'Asset conversion agreement has expired',
	otherAttempt: 'Another conversion of this channel is in progress',
	finalize: 'Asset conversion host could not finalize the funding',
	held: 'A conversion of this channel is in progress',
	invalidExits: 'Invalid conversion exits',
	restart: 'Asset conversion ended by a restart',
	walletWitness: 'P2TR signature does not verify against its prevout'
} as const;

/** The 4b fence, gone since Step 4c1. */
export const FENCE_4B_TEXT =
	'Asset conversion stops before its funding is signed in this build';

export const FUNDING_STEP_MS = 42_000;
export const GIVER_REPLY_MS = 120_000;
export const HOST_BOUND_MS = 15_000;
/** The unspent schedule of 5.2: the wait before each pass. */
export const UNSPENT_SCHEDULE_MS = [0, 250, 1250, 4000, 6500] as const;

export const REF = Buffer.alloc(8, 0x4f);

// ---------------------------------------------------------------------------
// Sides and runs
// ---------------------------------------------------------------------------

/** The side holding opening role `giver` (storeTerms' default is the opener). */
export function giverSide(p: IConversionPair, giver: Role = 'opener'): 0 | 1 {
	return giver === 'opener' ? p.opener : ((1 - p.opener) as 0 | 1);
}

/** A pair whose hosts sign their funding (contract 15.7, 'sign'). */
export function fundingPair(
	s: Scratch,
	kind: 'plain' | 'asset',
	options: IPairOptions = {}
): Promise<IConversionPair> {
	return conversionPair(s, kind, { fundingSigner: 'sign', ...options });
}

/** The three pairs of section 15: plain at rounds 0 and 1, and asset. */
export const THREE_PAIRS: readonly {
	label: string;
	kind: 'plain' | 'asset';
	options: IPairOptions;
}[] = [
	{ label: 'plain at rounds 0', kind: 'plain', options: {} },
	{ label: 'plain at rounds 1', kind: 'plain', options: { rounds: 1 } },
	{ label: 'asset', kind: 'asset', options: {} }
];

export interface IFundingRun {
	/** The initiator. */
	I: 0 | 1;
	/** The giver and the taker. */
	G: 0 | 1;
	K: 0 | 1;
	start: ReturnType<typeof track>;
}

/** Side `I` starts with terms `terms`; the link runs until idle. */
export async function startFunding(
	p: IConversionPair,
	I: 0 | 1 = 0,
	terms: ITermsOptions = {}
): Promise<IFundingRun> {
	agreeOnTerms(p, terms);
	const G = giverSide(p, terms.giver);
	const start = track(
		startConversion(p.managers[I], p.channelId, { reference: REF })
	);
	await p.settle();
	return { I, G, K: (1 - G) as 0 | 1, start };
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export const kindsOf = (p: IConversionPair, i: 0 | 1): string[] =>
	conversionEvents(p.stores[i], p.id).map((e) => e.kind);

/** The last event of `kind` in side i's conversion scope. */
export function eventOf(
	store: SqliteStorage,
	id: string,
	kind: string
): ConversionScopeEvent | undefined {
	return conversionEvents(store, id)
		.filter((e) => e.kind === kind)
		.pop();
}

/** The candidate's txid (display order) from side i's retained exits. */
export function candidateTxidOf(store: SqliteStorage, id: string): string {
	const exits = eventOf(store, id, 'conversion-exits') as
		| { candidate: { fundingTxid: string } }
		| undefined;
	if (!exits) throw new Error('fixture: nothing retained');
	return exits.candidate.fundingTxid;
}

/** The release's `funding` object (section 6.1). */
export interface IReleaseFunding {
	role: 'giver' | 'taker';
	wire: string;
	peerWire?: string;
	transaction?: string;
	[fact: string]: unknown;
}
export function releaseOf(
	store: SqliteStorage,
	id: string
): IReleaseFunding | undefined {
	return (
		eventOf(store, id, 'conversion-released') as
			| { funding?: IReleaseFunding }
			| undefined
	)?.funding;
}

/** One entry of `releasedFinalConversions(id)` (section 6.3). */
export interface IReleasedRecord {
	digest: string;
	funding: IReleaseFunding;
	funded?: string;
	unanswered?: boolean;
	[field: string]: unknown;
}
/** The store's strict `releasedFinalConversions(id)`. */
export function releasedRecordsOf(
	store: SqliteStorage,
	id: string
): IReleasedRecord[] {
	return method<[string], IReleasedRecord[]>(
		store,
		'releasedFinalConversions',
		'SqliteStorage'
	)(id);
}

/** `loadFinalSpliceWalletOutpoints()` (6.3), strict. */
export function walletOutpointsOf(store: SqliteStorage): Set<string> {
	return store.loadFinalSpliceWalletOutpoints();
}

// ---------------------------------------------------------------------------
// The transport's released entries (sections 8 and 10)
// ---------------------------------------------------------------------------

/** One released entry, `this.released` of the transport (8.1 step 4). */
export interface IReleasedEntry {
	peer: string;
	digest: Buffer | string;
	candidate: string;
	role: 'giver' | 'taker';
	wire?: Buffer;
	transaction?: Buffer;
	funded?: unknown;
	unanswered?: boolean;
	timer?: ReturnType<typeof setTimeout>;
	refused?: unknown;
}
interface ITransportInternals {
	released?: Map<string, IReleasedEntry>;
	deps: Record<string, unknown>;
}
const internals = (manager: ChannelManager): ITransportInternals => {
	const t = conversionTransportOf(manager) as unknown as
		| ITransportInternals
		| undefined;
	if (!t) throw new Error('not implemented: ChannelManager.assetConversion');
	return t;
};

/** Side i's released entry for channel `id`, if any. */
export function releasedEntry(
	manager: ChannelManager,
	id: string
): IReleasedEntry | undefined {
	const t = internals(manager);
	if (!(t.released instanceof Map))
		throw new Error('not implemented: AssetConversionTransport.released');
	return t.released.get(id);
}

/** `ACT.refusesClose(id)` (10.3). */
export function refusesClose(
	manager: ChannelManager,
	id: string
): string | undefined {
	return method<[string], string | undefined>(
		internals(manager),
		'refusesClose',
		'AssetConversionTransport'
	)(id);
}

/** The transport's deps, to wrap `send`, `broadcast`, `watch` or `verifyInput`. */
export const depsOf = (manager: ChannelManager): Record<string, unknown> =>
	internals(manager).deps;

// ---------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------

export const isTxSignatures = (m: IWireMessage): boolean =>
	m.name === 'TX_SIGNATURES';

/** The tx_signatures side `from` put on the link since `mark`. */
export const txSignaturesFrom = (
	p: IConversionPair,
	from: 0 | 1,
	mark = 0
): IWireMessage[] =>
	p.link.sent.slice(mark).filter((m) => m.from === from && isTxSignatures(m));

/** Side i's broadcasts of the transaction with txid `txid`. */
export const broadcastsOf = (
	p: IConversionPair,
	i: 0 | 1,
	txid: string
): Buffer[] =>
	p.broadcasts[i].filter((raw) => {
		try {
			return Transaction.fromBuffer(raw).getId() === txid;
		} catch {
			return false;
		}
	});

/** Side i's watches of `txid`. */
export const watchesOf = (p: IConversionPair, i: 0 | 1, txid: string): number =>
	p.watches[i].filter((w) => w.txid === txid).length;

/** The data text of a warning or error message (channel id, length, data). */
export function wireText(payload: Buffer): string {
	const n = payload.readUInt16BE(32);
	return payload.subarray(34, 34 + n).toString('utf8');
}
/** The warning texts side `from` sent since `mark`. */
export const warningsFrom = (
	p: IConversionPair,
	from: 0 | 1,
	mark = 0
): string[] =>
	p.link.sent
		.slice(mark)
		.filter((m) => m.from === from && m.type === MessageType.WARNING)
		.map((m) => wireText(m.payload));

/** A tx_signatures for `txid` (internal order) that nobody signed. */
export function forgedTxSignatures(
	channelId: Buffer,
	txid: Buffer,
	witnesses: Buffer[][] = []
): Buffer {
	return encodeTxSignaturesMessage({
		channelId,
		txid,
		witnesses,
		sharedInputPartialSignatureWithNonce: randomBytes(98)
	} as never);
}

/** A copy of a tx_signatures with one byte of its shared partial flipped. */
export function flippedPartial(wire: Buffer): Buffer {
	const out = Buffer.from(wire);
	// The shared partial TLV sits at the end: flip a byte of the partial.
	out[out.length - 70] ^= 1;
	return out;
}

/** The candidate's hash (internal order) from its display txid. */
export const internalHash = (txid: string): Buffer =>
	Buffer.from(txid, 'hex').reverse();

// ---------------------------------------------------------------------------
// Planted records (contract 6.3 and 15.7, V2-S9)
// ---------------------------------------------------------------------------

/** Append a planted event to the scope through the store's own journal. */
export function plant(
	store: SqliteStorage,
	id: string,
	event: Record<string, unknown>
): void {
	const journal = journalOf(store);
	journal.append(
		CONVERSION_SCOPE,
		id,
		journal.read(CONVERSION_SCOPE, id),
		event
	);
}

const hash = (tag: string): Buffer =>
	createHash('sha256')
		.update('planted conversion release ' + tag)
		.digest();
const POINT =
	'02' + '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

/**
 * A well-formed `funding-reserved` and `conversion-released` (6.1 and 6.2)
 * for a retained digest, written through the store's journal as the claim
 * view tests plant rows (6.3: the strict reader checks shape and order, not
 * signatures). The released candidate is the retained exits' candidate
 * funding with its witnesses stripped; the planted side is a taker that
 * reserved nothing, so `localOutpoints` is `[]` and `funding.localInputs`
 * names no input. The field names of `funding` beyond those 6.1 names
 * (`role`, `wire`, `peerWire`, `transaction`) are this file's proposal
 * (tests-notes item 3). A digest with no exits throws "Conversion exits
 * were not retained", and a second plant of a released digest does nothing,
 * as the writer did before Step 4c1.
 */
export function plantFundingRelease(
	store: SqliteStorage,
	id: string,
	digest: string
): void {
	const events = conversionEvents(store, id);
	const exits = events.find(
		(e) => e.kind === 'conversion-exits' && e.digest === digest
	) as
		| (ConversionScopeEvent & {
				parent: {
					fundingTxid: string;
					outputIndex: number;
					funding: { fundingTxHex: string };
				};
				candidate: {
					outputIndex: number;
					funding: { fundingTxHex: string };
				};
		  })
		| undefined;
	if (!exits) throw new Error('Conversion exits were not retained');
	if (
		events.some((e) => e.kind === 'conversion-released' && e.digest === digest)
	)
		return;
	plant(store, id, plantedReservation(digest, []));
	plant(store, id, {
		kind: 'conversion-released',
		digest,
		funding: plantedFunding(
			id,
			Transaction.fromHex(exits.candidate.funding.fundingTxHex),
			exits.candidate.outputIndex,
			Transaction.fromHex(exits.parent.funding.fundingTxHex),
			exits.parent.outputIndex,
			openAttemptOf(store, id)
		)
	});
}

/**
 * The attempt id (hex) of the scope's open `conversion-attempt` record, or
 * undefined when the count is even or the scope does not read (#2151 Step
 * 5a, section 1: a release's `attempt` names it).
 */
export function openAttemptOf(
	store: SqliteStorage,
	id: string
): string | undefined {
	try {
		const records = journalOf(store).read<{ attempt?: string }>(
			'conversion-attempt',
			id
		).records;
		return records.length % 2 === 1 ? records.at(-1)?.attempt : undefined;
	} catch {
		return undefined;
	}
}

/**
 * A peer's candidate `commitment_signed` for channel `id` naming the
 * candidate `candidate` (#2151 Step 5a, section 1: the release's
 * `peerCommit`), with a zero signature field and a placeholder partial
 * signature of the right length.
 */
export function plantedPeerCommit(id: string, candidate: Transaction): string {
	return encodeCommitmentSignedMessage({
		channelId: Buffer.from(id, 'hex'),
		// A zero signature field, as a final taproot commitment_signed has, so
		// the fixture is a valid release value (#2151 Step 5a, v2.4 item 13).
		signature: Buffer.alloc(64),
		htlcSignatures: [],
		fundingTxid: candidate.getHash(),
		partialSignatureWithNonce: Buffer.concat([
			hash('commit partial'),
			Buffer.from(POINT + POINT, 'hex')
		])
	} as never).toString('hex');
}

/** A `funding-reserved` event (6.1). */
export const plantedReservation = (
	digest: string,
	localOutpoints: string[]
): Record<string, unknown> => ({
	kind: 'funding-reserved',
	digest,
	localOutpoints
});

/**
 * A taker's release `funding` object over `candidate` (6.1): every fact a
 * rebuild reads, with placeholder keys, nonces and payloads of the right
 * lengths.
 */
export function plantedFunding(
	id: string,
	candidate: Transaction,
	fundingIndex: number,
	parent: Transaction,
	parentIndex: number,
	attempt: string = hash('attempt').toString('hex')
): IReleaseFunding {
	const unsigned = candidate.clone();
	for (let i = 0; i < unsigned.ins.length; i++) unsigned.setWitness(i, []);
	const parentHash = parent.getHash();
	const sharedIndex = unsigned.ins.findIndex(
		(input) => input.hash.equals(parentHash) && input.index === parentIndex
	);
	const peerInputs = unsigned.ins
		.map((_, i) => i)
		.filter((i) => i !== sharedIndex);
	const signed = candidate.clone();
	const wire = encodeTxSignaturesMessage({
		channelId: Buffer.from(id, 'hex'),
		txid: unsigned.getHash(),
		witnesses: [],
		sharedInputPartialSignatureWithNonce: Buffer.concat([
			hash('partial'),
			Buffer.from(POINT + POINT, 'hex')
		])
	} as never).toString('hex');
	const parentOut = parent.outs[parentIndex];
	return {
		role: 'taker',
		wire,
		peerWire: wire,
		transaction: signed.toHex(),
		unsigned: unsigned.toHex(),
		fundingIndex,
		sharedIndex: sharedIndex < 0 ? 0 : sharedIndex,
		localInputs: [],
		peerInputs,
		scripts: unsigned.ins.map((_, i) =>
			i === sharedIndex
				? Buffer.from(parentOut.script).toString('hex')
				: '5120' + hash('script ' + i).toString('hex')
		),
		values: unsigned.ins.map((_, i) =>
			String(i === sharedIndex ? parentOut.value : 10_000)
		),
		localNonce: POINT + POINT,
		peerNonce: POINT + POINT,
		localTxComplete: Buffer.alloc(32).toString('hex'),
		peerTxComplete: Buffer.alloc(32).toString('hex'),
		// #2151 Step 5a (section 1): the peer's candidate commitment_signed
		// and the released attempt's id.
		peerCommit: plantedPeerCommit(id, unsigned),
		attempt,
		terms: {
			parent: parent.toHex(),
			parentIndex,
			oldLocalKey: POINT,
			oldPeerKey: POINT,
			newLocalKey: POINT,
			newPeerKey: POINT,
			conversionRoots: { candidate: hash('root').toString('hex') },
			localIsSpliceInitiator: false,
			localDelta: '0',
			peerDelta: '0',
			localFeeBudget: '0',
			feerate: 1000,
			dust: '354',
			locktime: unsigned.locktime
		}
	};
}

/** Expect `run` to throw `text` exactly. */
export function expectThrows(run: () => unknown, text: string): void {
	let message: string | undefined;
	try {
		run();
	} catch (e) {
		message = e instanceof Error ? e.message : String(e);
	}
	expect(message, 'thrown').to.equal(text);
}

export { MessageType };
