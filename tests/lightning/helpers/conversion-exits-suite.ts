/**
 * The shared helpers of the exits file, `tests/lightning/asset-conversion-exits-1.test.ts`
 * to `-4.test.ts` (#2151 Step 4b, contract section 13), moved here unchanged
 * when the file was split into parts, and the setup its describe runs first.
 */
import { createHash } from 'crypto';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { createTaprootFundingScript } from '../../../src/lightning/script/funding-taproot';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { IFinalFundingReference } from '../../../src/lightning/channel/final-splice-candidate';
import { scratch } from './channel-type-pairs';
import { attemptEvents, conversionQuiet } from './conversion-attempts';
import {
	agreeOnTerms,
	conversionPair,
	decodeSpliceAck,
	decodeSpliceInit,
	enrolledAssetParent,
	openingRecordOf,
	roleOf,
	sharedPair,
	startConversion,
	storeTerms,
	stubConversionDescription,
	stubExitEvidence,
	stubProposal,
	track,
	type IConversionPair,
	type IWireMessage
} from './conversion-managers';
import {
	conversionEvents,
	defaultSigning,
	REUSED_TEXTS,
	SIGNING_TEXTS,
	walletDb
} from './conversion-signing';
import type { Scratch } from './channel-type-pairs';

export const REF = Buffer.alloc(8, 0x4d);
export const T = SIGNING_TEXTS;
export const R = REUSED_TEXTS;
export const HOST_BOUND_MS = 15_000;
export const sha256 = (b: Buffer): Buffer =>
	createHash('sha256').update(b).digest();
export const hex = (b: Buffer | Uint8Array): string =>
	Buffer.from(b).toString('hex');

export type Key = 'plain' | 'asset1' | 'asset0';
export const KIND: Record<Key, 'plain' | 'asset'> = {
	plain: 'plain',
	asset1: 'asset',
	asset0: 'asset'
};
export const LABEL: Record<Key, string> = {
	plain: 'plain to asset',
	asset1: 'asset to plain at N = 1',
	asset0: 'asset to plain at N = 0'
};

/** Undo what a test changed on a shared pair's hosts and link. */
export function clean(p: IConversionPair): void {
	p.link.clearRules();
	p.link.held.splice(0);
	p.link.taps.splice(0);
	p.hostLog.splice(0);
	for (const i of [0, 1] as const) {
		p.errors[i].splice(0);
		p.recycled[i].splice(0);
		const h = p.hosts[i];
		h.verify = (): unknown => true;
		h.abandon = (): unknown => undefined;
		h.propose = (): unknown => stubProposal(i);
		h.describe = (ctx, _proposals, bitcoin): unknown =>
			stubConversionDescription(ctx, h.termsFor(ctx), bitcoin);
		h.verifyExits = (ctx, views): unknown => stubExitEvidence(h, ctx, views);
		p.feerateEstimates[i] = async (): Promise<number> => 1000;
	}
	defaultSigning(p);
	agreeOnTerms(p);
}

/** End whatever a test left live: both sides disconnect and reconnect. */
export async function reset(p: IConversionPair): Promise<void> {
	p.link.clearRules();
	p.link.held.splice(0);
	p.link.taps.splice(0);
	p.disconnect();
	await p.reconnect();
}

/** Side `I` starts and the link runs until idle. */
export async function run(
	p: IConversionPair,
	I: 0 | 1 = 0
): Promise<ReturnType<typeof track>> {
	agreeOnTerms(p);
	const start = track(
		startConversion(p.managers[I], p.channelId, { reference: REF })
	);
	await p.settle();
	await start.done;
	return start;
}

export const sentNames = (
	p: IConversionPair,
	from: 0 | 1,
	mark = 0
): string[] =>
	p.link.sent
		.slice(mark)
		.filter((m) => m.from === from)
		.map((m) => m.name);
export const findSent = (
	p: IConversionPair,
	from: 0 | 1,
	name: string,
	mark = 0
): IWireMessage | undefined =>
	p.link.sent.slice(mark).find((m) => m.from === from && m.name === name);
export const quiet = (p: IConversionPair): boolean[] =>
	p.managers.map((m) => conversionQuiet(m, p.id));

/** The candidate keys of the splice_init and splice_ack on the wire, initiator first. */
export function candidateKeys(
	p: IConversionPair,
	I: 0 | 1,
	mark: number
): [Buffer, Buffer] {
	const A = (1 - I) as 0 | 1;
	const init = decodeSpliceInit(findSent(p, I, 'SPLICE', mark)!.payload);
	const ack = decodeSpliceAck(findSent(p, A, 'SPLICE_ACK', mark)!.payload);
	return [init.fundingPubkey, ack.fundingPubkey];
}

/** The last attempt record of side i (its key index and digests). */
export function lastRecord(
	store: SqliteStorage,
	id: string
): { keyIndex: number; attempt: string } {
	const records = attemptEvents(store, id).filter(
		(e) => e.kind === 'conversion-attempt'
	) as unknown as { keyIndex: number; attempt: string }[];
	return records[records.length - 1];
}

/**
 * The candidate's commitment facts on side i (4.1 and 4.2), computed here:
 * N, the terms' balances by role, the terms' feerate over the session's
 * terms, the points at N from the parent and the candidate's funding.
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- the facts' shape is the builders' arguments
export function candidateFacts(
	p: IConversionPair,
	i: 0 | 1,
	I: 0 | 1,
	mark: number,
	transaction: Buffer
) {
	const store = p.stores[i];
	const record = openingRecordOf(store, p.id);
	const terms = storeTerms(store, p.id, { reference: REF });
	const N = BigInt(terms.parent.stateNumber);
	const role = roleOf(store, p.id);
	const other = role === 'opener' ? 'acceptor' : 'opener';
	const balances = {
		localBalanceMsat: BigInt(terms.firstCommitment.balanceMsat[role]),
		remoteBalanceMsat: BigInt(terms.firstCommitment.balanceMsat[other])
	};
	const session = store.loadFinalOpeningSession(p.id)!;
	const candidateTerms = {
		...session.terms,
		commitmentFeeratePerKw: terms.firstCommitment.commitmentFeeratePerKw
	};
	let points: { local: Buffer; remote: Buffer };
	if (p.kind === 'plain') {
		const states = store.loadFinalResolutionStates(p.id)!;
		points = { local: states.local.point, remote: states.remote[0].point };
	} else {
		const parent = enrolledAssetParent(store, p.id, N);
		points = {
			local: Buffer.from(parent.localRecovery.point, 'hex'),
			remote: Buffer.from(parent.remoteRecovery.point, 'hex')
		};
	}
	const keys = candidateKeys(p, I, mark);
	const ours = i === I ? keys[0] : keys[1];
	const theirs = i === I ? keys[1] : keys[0];
	const frozen = Transaction.fromBuffer(transaction);
	const openingRoot = record.nonces.session.assetEvidence
		? Buffer.from(record.nonces.session.assetEvidence.fundingRoot, 'hex')
		: undefined;
	return {
		store,
		record,
		terms,
		N,
		balances,
		candidateTerms,
		points,
		keys,
		frozen,
		openingRoot,
		funding: (root?: Buffer): IFinalFundingReference => ({
			fundingTxHex: frozen.toHex(),
			fundingOutputIndex: frozen.outs.findIndex((o) =>
				o.script.equals(
					createTaprootFundingScript(keys[0], keys[1], undefined, root)
						.p2trOutput
				)
			),
			localFundingPubkey: hex(ours),
			remoteFundingPubkey: hex(theirs),
			localFundingKeyIndex: lastRecord(store, p.id).keyIndex
		})
	};
}

/** The refusal text of a local start, 'accepted', or a note that it never answered. */
export async function refusal(start: () => unknown): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const out = await Promise.race([
			Promise.resolve().then(start),
			new Promise((done) => {
				timer = setTimeout(
					() => done({ ok: false, error: 'no answer within 2 s' }),
					2000
				);
			})
		]);
		const r = out as { ok?: boolean; error?: string } | undefined;
		return r && r.ok === false ? String(r.error) : 'accepted';
	} catch (e) {
		return (e as Error).message;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Claims as bytes: transactions and buffers as hex, functions left out. */
export function claimBytes(claims: unknown): string {
	return JSON.stringify(claims, (_k, v: unknown) => {
		if (typeof v === 'function') return undefined;
		if (typeof v === 'bigint') return v.toString();
		if (v instanceof Transaction) return v.toHex();
		if (
			v &&
			typeof v === 'object' &&
			(v as { type?: string }).type === 'Buffer' &&
			Array.isArray((v as { data?: unknown }).data)
		)
			return Buffer.from((v as { data: number[] }).data).toString('hex');
		return v;
	});
}

export interface IExitPairs {
	s: Scratch;
	pairs: Record<Key, () => Promise<IConversionPair>>;
	shared: (key: Key) => Promise<IConversionPair>;
	fresh: (
		kind?: 'plain' | 'asset',
		options?: Parameters<typeof conversionPair>[2]
	) => Promise<IConversionPair>;
}

/**
 * The setup each part's describe runs first: its scratch, the three shared
 * pairs, and the hooks that restore sinon and reset the pairs a test used.
 */
export function exitPairs(): IExitPairs {
	const s = scratch('conversion-exits-');
	const used = new Set<Key>();
	const pairs: Record<Key, () => Promise<IConversionPair>> = {
		plain: sharedPair(s, 'plain'),
		asset1: sharedPair(s, 'asset', { rounds: 1 }),
		asset0: sharedPair(s, 'asset')
	};
	const shared = (key: Key): Promise<IConversionPair> => {
		used.add(key);
		return pairs[key]().then((p) => {
			clean(p);
			return p;
		});
	};
	const fresh = async (
		kind: 'plain' | 'asset' = 'plain',
		options?: Parameters<typeof conversionPair>[2]
	): Promise<IConversionPair> => {
		const p = await conversionPair(s, kind, options);
		clean(p);
		return p;
	};
	afterEach(async () => {
		sinon.restore();
		for (const key of [...used]) await reset(await pairs[key]());
		used.clear();
	});
	after(() => s.release());
	return { s, pairs, shared, fresh };
}

/** `<scope>:<kind>` of a channel's conversion and attempt rows, in insertion order. */
export function lifecycleKinds(store: SqliteStorage, id: string): string[] {
	const attempts = attemptEvents(store, id).map(
		(e) => 'conversion-attempt:' + e.kind
	);
	const conversions = conversionEvents(store, id).map(
		(e) => 'conversion:' + e.kind
	);
	const order = (
		walletDb(store)
			.prepare(
				"SELECT scope FROM final_lifecycle_log WHERE channel_id = ? AND scope IN ('conversion', 'conversion-attempt') ORDER BY rowid"
			)
			.all(id) as { scope: string }[]
	).map((r) => r.scope);
	const out: string[] = [];
	let a = 0;
	let c = 0;
	for (const scope of order)
		out.push(scope === 'conversion' ? conversions[c++] : attempts[a++]);
	return out;
}
