/** What the tests of a final channel's feerates share. */
import { payments, Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { IFinalFeerate } from '../../../src/lightning/channel/final-feerates';
import { sha256 } from '../../../src/lightning/crypto/provider';
import { decodeOpenChannel2Message } from '../../../src/lightning/message/dual-funding';
import { MessageType } from '../../../src/lightning/message/types';
import type {
	IChannelInfo,
	IFeeEstimator
} from '../../../src/lightning/node/types';
import type { FinalOpeningAuthority } from '../../../src/lightning/storage/final-opening-authority';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { FIT_TERMS, type Scratch } from './channel-type-pairs';
import { setEraProvider } from './conversion-lock';
import {
	conversionPair,
	PAIR_HEIGHT,
	type IConversionPair,
	type IPairOptions
} from './conversion-managers';
import { channelOf, type ILiveNodes } from './final-life';
import type { IReadyPairTerms } from './final-update-pair';
import { records } from './final-network';

/** An estimator whose last answer a test sets: a rate in sat/vB and its age, or none yet. */
export class SetEstimate implements IFeeEstimator {
	constructor(
		public satPerVbyte: number | null = null,
		public ageMs = 0
	) {}

	async estimateFee(): Promise<number> {
		return this.satPerVbyte ?? -1;
	}

	lastEstimate(): { satPerVbyte: number; timestamp: number } | null {
		return this.satPerVbyte === null
			? null
			: {
					satPerVbyte: this.satPerVbyte,
					timestamp: Date.now() - this.ageMs
			  };
	}
}

/** The funding and commitment feerates of the first open_channel2, in sat/kw. */
export function offeredRates(live: ILiveNodes): [number, number] {
	const { payload } = live.sent.find(
		(m): boolean => m.type === MessageType.OPEN_CHANNEL2
	)!;
	const open = decodeOpenChannel2Message(payload);
	return [open.fundingFeeratePerkw, open.commitmentFeeratePerkw];
}

/** The funding transaction and each side's first commitment. */
export function openedTransactions(live: ILiveNodes): Transaction[] {
	const id = channelOf(live);
	return [
		Transaction.fromHex(
			live.wallets[0].store.loadFinalOpening(id)!.fundingTxHex
		),
		...live.wallets.map(
			({ store }): Transaction =>
				Transaction.fromBuffer(store.loadFinalOpeningExit(id)!)
		)
	];
}

export const valueOf = (tx: Transaction): number =>
	tx.outs.reduce((sum, out): number => sum + out.value, 0);

// ---------------------------------------------------------------------------
// A ready plain channel between two managers
// ---------------------------------------------------------------------------

/** The capacity of a rated pair, in sats. Each side's reserve is 1,000. */
export const CAPACITY = 140_000;
export const RESERVE = 1000;
/** What the opener's commitment costs at `rate` with `n` payments above dust, in sats. */
export const commitmentCost = (rate: number, n = 0): number =>
	Math.floor(((968 + 172 * n) * rate) / 1000) + 660;

export interface IRatedPair extends IConversionPair {
	acceptor: 0 | 1;
	closeScripts: [Buffer, Buffer];
}
export interface IRatedPairOptions extends Omit<IPairOptions, 'built'> {
	/** What the opener has of the 140,000 sats (default 90,000). */
	openerSats?: number;
	/** Whether each role's wallet runs under mainnet's rules (default both). */
	rules?: { opener: boolean; acceptor: boolean };
	terms?: IReadyPairTerms;
}

const managerStore = (m: ChannelManager): SqliteStorage =>
	(
		m as unknown as {
			config: { finalOpening: { storage: SqliteStorage } };
		}
	).config.finalOpening.storage;

/**
 * A ready plain channel at 253 sat/kw between two managers whose wallets run
 * under mainnet's rules, also after a restart. Side 0 is the opener.
 */
export async function ratedPair(
	s: Scratch,
	{ openerSats, rules, terms, ...options }: IRatedPairOptions = {}
): Promise<IRatedPair> {
	const under = rules
		? [rules.opener, rules.acceptor]
		: ([true, true] as const);
	const closeScripts = [0x11, 0x22].map(
		(byte): Buffer => payments.p2wpkh({ hash: Buffer.alloc(20, byte) }).output!
	) as [Buffer, Buffer];
	const p = await conversionPair(s, 'plain', {
		...options,
		terms: {
			...FIT_TERMS,
			...terms,
			...(openerSats !== undefined && { acceptorSats: CAPACITY - openerSats })
		},
		built: (m, i): void => {
			if (under[i]) records().turnOnMainnetRules(managerStore(m));
			m.setMonitorDestinationScript(closeScripts[i]);
		}
	});
	expect(p.opener).to.equal(0);
	setEraProvider(p);
	return Object.assign(p, { acceptor: 1 as const, closeScripts });
}

/** Both sides lose power and come back from their files. */
export async function restartBoth(p: IConversionPair): Promise<void> {
	for (const i of [0, 1] as const) p.crash(i, { reopen: true });
	setEraProvider(p);
	await p.reconnect();
	await p.settle();
}

/** The two connect and talk. A side that came back does not know the depth yet. */
export async function connectBeforeDepth(p: IConversionPair): Promise<void> {
	p.link.connected = true;
	for (const i of [0, 1] as const)
		p.managers[i].handlePeerReconnected(p.nodeIds[1 - i]);
	await p.settle();
}
/** Side i's chain watch finds the funding deep enough. */
export function reportDepth(p: IConversionPair, i: 0 | 1): void {
	const height = PAIR_HEIGHT - 10;
	p.managers[i].observeFinalFunding(p.id, p.fundingTxid, height, false);
	p.managers[i].handleFundingConfirmed(p.channelId, p.fundingTxid);
}

const sinkPeers = {
	sendToPeer: (): void => undefined,
	getPeer: (): undefined => undefined,
	recyclePeer: (): void => undefined,
	disconnectPeer: (): void => undefined
};
/** Where a stop falls at a write: neither file has it, one has, or both have. */
export type StopAt = 'before' | 'between the two files' | 'after both';

/**
 * Side i loses power at its `nth` write of the channel from now on: right
 * before it, when the signer's file has it and the wallet's has not, or right
 * after both have it. Nothing this side does later goes out or is kept.
 * `slots` says which writes count: those of its updates, and those of its
 * splices if asked.
 */
export function losePowerAt(
	p: IConversionPair,
	i: 0 | 1,
	nth: number,
	where: StopAt,
	slots: readonly ('update/' | 'splice/')[] = ['update/']
): { lost: boolean } {
	const store = p.stores[i] as unknown as {
		openingAuthority: FinalOpeningAuthority;
		updateFinalLedger(...args: unknown[]): unknown;
		finalJournal(): { append(...args: unknown[]): unknown };
	};
	const signer = store.openingAuthority;
	const write = signer.commitLifecycleEntry.bind(signer);
	const journal = store.finalJournal.bind(store);
	const power = { lost: false };
	let writes = 0;
	const off = (): never => {
		power.lost = true;
		(p.managers[i] as unknown as { peerManager: unknown }).peerManager =
			sinkPeers;
		throw new Error('no power');
	};
	signer.commitLifecycleEntry = (slot, value): void => {
		if (power.lost) off();
		const counts = slots.some((of): boolean => slot.startsWith(of));
		if (counts && where === 'before' && writes + 1 === nth) off();
		write(slot, value);
		if (!counts) return;
		writes++;
		if (where === 'between the two files' && writes === nth) off();
	};
	const upTo =
		(change: (...args: unknown[]) => unknown) =>
		(...args: unknown[]): unknown => {
			if (power.lost) off();
			const before = writes;
			const result = change(...args);
			if (where === 'after both' && before < nth && writes >= nth) off();
			return result;
		};
	store.updateFinalLedger = upTo(store.updateFinalLedger.bind(store));
	store.finalJournal = (): ReturnType<typeof journal> => {
		const made = journal();
		made.append = upTo(made.append.bind(made));
		return made;
	};
	return power;
}

/** What side i lists of the channel. */
export const rowOf = (p: IConversionPair, i: 0 | 1): IChannelInfo =>
	p.managers[i].finalOpeningInfo(p.channelId)[0];
/** The rate side i's commitment has, and how far it may change it now. */
export const feerateOf = (
	p: IConversionPair,
	i: 0 | 1
): IFinalFeerate | undefined =>
	p.managers[i].finalFeerates().find((f): boolean => f.channelId === p.id);

export const setRate = (
	p: IConversionPair,
	rate: number,
	i: 0 | 1 = p.opener
): ReturnType<ChannelManager['updateChannelFee']> =>
	p.managers[i].updateChannelFee(p.channelId, rate);

let offered = 0;
/** Side i offers a payment. Returns its id and preimage, or the refusal. */
export function offer(
	p: IConversionPair,
	i: 0 | 1,
	msat = 1_000_000n
): { id: bigint; preimage: Buffer; error?: string } {
	const preimage = Buffer.alloc(32);
	preimage.writeUInt32BE(++offered, 0);
	const id = p.stores[i].loadFinalUpdateStatus(p.id)!.nextLocalHtlcId;
	const out = p.managers[i].addHtlc(
		p.channelId,
		msat,
		sha256(preimage),
		PAIR_HEIGHT + 200,
		Buffer.alloc(1366)
	);
	return { id, preimage, ...(!out.ok && { error: out.error }) };
}

/** Each side pays the other, and both payments end. */
export async function payBothWays(
	p: IConversionPair,
	msat = 1_000_000n
): Promise<void> {
	for (const from of [0, 1] as const) {
		const to = (1 - from) as 0 | 1;
		const before = rowOf(p, to).localBalanceMsat;
		const { id, preimage, error } = offer(p, from, msat);
		expect(error, `side ${from} pays`).to.equal(undefined);
		await p.settle();
		expect(
			p.managers[to].fulfillHtlc(p.channelId, id, preimage),
			`side ${to} takes it`
		).to.include({ ok: true });
		await p.settle();
		expect(rowOf(p, to).localBalanceMsat - before).to.equal(msat);
	}
}

/** Both sides hold the same channel at `rate`, with nothing under way and nothing closed. */
export function expectAgreed(
	p: IConversionPair,
	rate: number,
	htlcs = 0,
	label = ''
): void {
	const [a, b] = p.stores.map((s) => s.loadFinalUpdateStatus(p.id)!);
	for (const status of [a, b]) {
		expect(status.feeratePerKw, label + ' rate').to.equal(rate);
		expect(status.pending, label + ' waits').to.equal(null);
		expect(status.htlcs.length, label + ' payments').to.equal(htlcs);
	}
	expect(a.localHeight, label).to.equal(b.remoteHeight);
	expect(a.remoteHeight, label).to.equal(b.localHeight);
	expect(a.localBalanceMsat, label).to.equal(b.remoteBalanceMsat);
	expect(a.remoteBalanceMsat, label).to.equal(b.localBalanceMsat);
	expect(
		p.broadcasts.map((all): number => all.length),
		label + ' closed by force'
	).to.deep.equal([0, 0]);
	for (const i of [0, 1] as const)
		expect(rowOf(p, i).feeratePerKw, label + ' listed').to.equal(rate);
}
