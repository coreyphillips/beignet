/**
 * #2151 Step 4c1, contract section 15.4: the parent's watch reads the
 * candidate as its successor, and the giver's timer (sections 7 and 9).
 * W1a to W4.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import {
	ChainWatcher,
	computeScriptHash,
	type IChainBackend
} from '../../src/lightning/chain/chain-watcher';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import type { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { COMMIT_ALL } from './helpers/channel-persistence';
import { scratch } from './helpers/channel-type-pairs';
import { conversionQuiet } from './helpers/conversion-attempts';
import { adopted, lockBoth, lockRunOf } from './helpers/conversion-lock';
import {
	PAIR_HEIGHT,
	tick,
	type IConversionPair
} from './helpers/conversion-managers';
import { abortsFrom } from './helpers/conversion-signing';
import {
	broadcastsOf,
	candidateTxidOf,
	eventOf,
	flippedPartial,
	FUNDING_TEXTS as F,
	fundingPair,
	giverSide,
	GIVER_REPLY_MS,
	kindsOf,
	MessageType,
	plant,
	startFunding
} from './helpers/conversion-funding';

const fakeClock = (): sinon.SinonFakeTimers =>
	sinon.useFakeTimers({
		now: Date.now(),
		toFake: ['Date', 'setTimeout', 'clearTimeout']
	});
const SCRIPT = Buffer.from('0014' + '22'.repeat(20), 'hex');
/** What W1a reads of a sinon spy. */
interface ISpyView {
	getCalls(): { args: unknown[] }[];
}

function makeBasepoints(seed: Buffer): IChannelBasepoints {
	const keys: Buffer[] = [];
	for (let i = 0; i < 6; i++)
		keys.push(
			getPublicKey(
				crypto
					.createHash('sha256')
					.update(seed)
					.update(Buffer.from([i]))
					.digest()
			)
		);
	return {
		fundingPubkey: keys[0],
		revocationBasepoint: keys[1],
		paymentBasepoint: keys[2],
		delayedPaymentBasepoint: keys[3],
		htlcBasepoint: keys[4],
		firstPerCommitmentPoint: keys[5]
	};
}

/** The chain watcher unit tests' mock backend (`chain-watcher.test.ts`), copied. */
class MockChainBackend implements IChainBackend {
	private headerCallbacks: Array<(height: number) => void> = [];
	private scriptHashCallbacks: Map<string, Array<() => void>> = new Map();
	private scriptHashHistory: Map<
		string,
		Array<{ txid: string; height: number }>
	> = new Map();
	private transactions: Map<string, Buffer> = new Map();
	private broadcastedTxs: string[] = [];

	// Control methods
	simulateNewBlock(height: number): void {
		for (const cb of this.headerCallbacks) {
			cb(height);
		}
	}

	simulateScriptHashChange(scriptHash: string): void {
		const callbacks = this.scriptHashCallbacks.get(scriptHash);
		if (callbacks) {
			for (const cb of callbacks) {
				cb();
			}
		}
	}

	setHistory(
		scriptHash: string,
		history: Array<{ txid: string; height: number }>
	): void {
		this.scriptHashHistory.set(scriptHash, history);
	}

	setTransaction(txid: string, rawTx: Buffer): void {
		this.transactions.set(txid, rawTx);
	}

	getBroadcastedTxs(): string[] {
		return this.broadcastedTxs;
	}

	// IChainBackend implementation
	async subscribeToHeaders(
		onNewBlock: (height: number) => void
	): Promise<void> {
		this.headerCallbacks.push(onNewBlock);
	}

	/**
	 * Keep only the FIRST callback registered per script hash, which is what
	 * the real Electrum client does: rn-electrum-client answers a repeat
	 * subscription for a script hash it already holds with "Already
	 * Subscribed." and never wires the new callback (issue #468).
	 */
	onlyFirstScriptHashCallback = false;

	async subscribeToScriptHash(
		scriptHash: string,
		onChange: () => void
	): Promise<void> {
		const existing = this.scriptHashCallbacks.get(scriptHash) || [];
		if (this.onlyFirstScriptHashCallback && existing.length > 0) return;
		existing.push(onChange);
		this.scriptHashCallbacks.set(scriptHash, existing);
	}

	private historyHolds = 0;
	/** One gate per parked fetch, oldest first, so they can be released
	 * individually. Arbitration between two overlapping scans turns on which
	 * one STARTED first and which one FINISHES first, and only staged release
	 * can express both independently. */
	private historyGates: Array<() => void> = [];

	/** Park the next `count` history fetches until they are released. */
	holdHistory(count = 1): void {
		this.historyHolds = count;
	}

	/** Release every parked fetch. */
	releaseHistory(): void {
		this.historyHolds = 0;
		const gates = this.historyGates;
		this.historyGates = [];
		for (const release of gates) release();
	}

	/** Release the oldest parked fetch only, leaving the rest held. */
	releaseNextHistory(): void {
		const release = this.historyGates.shift();
		release?.();
	}

	async getScriptHashHistory(
		scriptHash: string
	): Promise<Array<{ txid: string; height: number }>> {
		// The snapshot is taken BEFORE parking, so a held call answers with
		// the history as it was when it started, which is what a stalled scan
		// really holds.
		const snapshot = this.scriptHashHistory.get(scriptHash) || [];
		if (this.historyHolds > 0) {
			this.historyHolds--;
			await new Promise<void>((resolve) => {
				this.historyGates.push(resolve);
			});
		}
		return snapshot;
	}

	private transactionHolds = 0;
	/** Staged release, as for the history gates: a scan can stall in either
	 * fetch, and the spend-height race turns on stalling in this one. */
	private transactionGates: Array<() => void> = [];

	/** Park the next `count` transaction fetches until they are released. */
	holdTransactions(count = 1): void {
		this.transactionHolds = count;
	}

	/** Release the oldest parked transaction fetch only. */
	releaseNextTransaction(): void {
		const release = this.transactionGates.shift();
		release?.();
	}

	private transactionFailures = 0;

	/** Fail the next `count` transaction fetches, parked calls excepted. */
	failTransactions(count = 1): void {
		this.transactionFailures = count;
	}

	/** Transaction fetches asked of this backend, per txid. */
	transactionReads: Map<string, number> = new Map();

	async getTransaction(txid: string): Promise<Buffer> {
		this.transactionReads.set(txid, (this.transactionReads.get(txid) ?? 0) + 1);
		if (this.transactionFailures > 0) {
			this.transactionFailures--;
			throw new Error(`Transaction unavailable: ${txid}`);
		}
		const tx = this.transactions.get(txid);
		if (!tx) throw new Error(`Transaction not found: ${txid}`);
		if (this.transactionHolds > 0) {
			this.transactionHolds--;
			await new Promise<void>((resolve) => {
				this.transactionGates.push(resolve);
			});
		}
		return tx;
	}

	async broadcastTransaction(rawTxHex: string): Promise<string> {
		this.broadcastedTxs.push(rawTxHex);
		// Compute txid from the raw transaction
		const txBuf = Buffer.from(rawTxHex, 'hex');
		const hash = crypto
			.createHash('sha256')
			.update(crypto.createHash('sha256').update(txBuf).digest())
			.digest();
		return Buffer.from(hash).reverse().toString('hex');
	}
}

interface IUnfunded {
	p: IConversionPair;
	G: 0 | 1;
	K: 0 | 1;
	txid: string;
	candidate: bitcoin.Transaction;
	takerPacket: Buffer;
}

describe('Asset conversion release 2: the parent watch and the timer (#2151 Step 4c1, 15.4)', function () {
	this.timeout(180000);
	const s = scratch('conversion-release-2-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	/** Both released, the taker's packet dropped on the link: the giver has no conversion-funded. */
	async function unfunded(kind: 'plain' | 'asset'): Promise<IUnfunded> {
		const p = await fundingPair(s, kind);
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		p.link.drop({ from: K, name: 'TX_SIGNATURES' });
		await startFunding(p, 0);
		const txid = candidateTxidOf(p.stores[G], p.id);
		expect(kindsOf(p, G)).to.deep.equal([
			'conversion-exits',
			'funding-reserved',
			'conversion-released'
		]);
		const raw = broadcastsOf(p, K, txid);
		expect(raw, 'the taker broadcast').to.have.length(1);
		const takerPacket = p.link.dropped.find(
			(m) => m.from === K && m.name === 'TX_SIGNATURES'
		)!.payload;
		return {
			p,
			G,
			K,
			txid,
			candidate: bitcoin.Transaction.fromBuffer(raw[0]),
			takerPacket
		};
	}
	const observe = (
		m: ChannelManager,
		id: string,
		tx: bitcoin.Transaction,
		height: number
	): boolean =>
		(
			m as unknown as {
				observeConversionSpend(
					id: string,
					tx: bitcoin.Transaction,
					h: number
				): boolean;
			}
		).observeConversionSpend(id, tx, height);
	const closeMarked = (m: ChannelManager, id: string): boolean =>
		(
			m as unknown as { finalObservedClose: Map<string, unknown> }
		).finalObservedClose.has(id);

	for (const kind of ['plain', 'asset'] as const)
		it(`W1a (${kind} parent). handleFundingSpent with the candidate marks no close; observeConversionSpend is true and the giver records conversion-funded once (S8, S11)`, async () => {
			const { p, G, K, candidate } = await unfunded(kind);
			for (const i of [G, K]) {
				const m = p.managers[i];
				const ft = (m as unknown as { finalTransport: Record<string, unknown> })
					.finalTransport;
				const spies = ['fundingDepth', 'assetFundingSpendable']
					.filter((name) => typeof ft[name] === 'function')
					.map((name) => sinon.spy(ft, name as never) as unknown as ISpyView);
				const actions = m.handleFundingSpent(
					p.channelId,
					candidate,
					PAIR_HEIGHT + 1,
					SCRIPT
				);
				expect(actions, 'no chain action ' + i).to.deep.equal([]);
				expect(closeMarked(m, p.id), 'no close ' + i).to.equal(false);
				for (const spy of spies)
					expect(
						spy
							.getCalls()
							.some((c) => c.args[0] === p.id && c.args[1] === false),
						'no depth loss ' + i
					).to.equal(false);
			}
			expect(observe(p.managers[G], p.id, candidate, PAIR_HEIGHT + 1)).to.equal(
				true
			);
			expect(observe(p.managers[G], p.id, candidate, PAIR_HEIGHT + 1)).to.equal(
				true
			);
			expect(observe(p.managers[K], p.id, candidate, PAIR_HEIGHT + 1)).to.equal(
				true
			);
			expect(
				kindsOf(p, G).filter((k) => k === 'conversion-funded')
			).to.have.length(1);
			expect(kindsOf(p, K)).to.not.include('conversion-funded');
		});

	describe('W1b. the chain watcher asks observeConversionSpend first', () => {
		async function watched(hook: () => boolean): Promise<{
			spent: string[];
			asked: string[];
			spend(height: number): Promise<void>;
			stop(): void;
		}> {
			const backend = new MockChainBackend();
			const manager = new ChannelManager({
				localBasepoints: makeBasepoints(crypto.randomBytes(32)),
				localPerCommitmentSeed: crypto.randomBytes(32),
				localFundingPrivkey: crypto.randomBytes(32),
				persistence: COMMIT_ALL
			});
			manager.on('error', () => undefined);
			const spent: string[] = [];
			const asked: string[] = [];
			(manager as unknown as Record<string, unknown>).handleFundingSpent = (
				_id: Buffer,
				tx: bitcoin.Transaction
			): unknown[] => {
				spent.push(tx.getId());
				return [];
			};
			(manager as unknown as Record<string, unknown>).observeConversionSpend = (
				_id: string,
				tx: bitcoin.Transaction
			): boolean => {
				asked.push(tx.getId());
				return hook();
			};
			const watcher = new ChainWatcher({
				backend,
				channelManager: manager,
				missingDebounceMs: 0
			});
			await watcher.start();
			const channelId = crypto.randomBytes(32);
			const script = Buffer.concat([
				Buffer.from([0x51, 32]),
				crypto.randomBytes(32)
			]);
			const sh = computeScriptHash(script);
			const parent = new bitcoin.Transaction();
			parent.addInput(crypto.randomBytes(32), 0);
			parent.addOutput(script, 50_000);
			const txid = parent.getId();
			let coins = [{ txid, outputIndex: 0, valueSat: 50_000, height: 98 }];
			Object.assign(backend, { listUnspent: async () => coins });
			backend.setTransaction(txid, parent.toBuffer());
			backend.setHistory(sh, [{ txid, height: 98 }]);
			backend.simulateNewBlock(100);
			await watcher.watchFinalFundingOutput(
				channelId,
				txid,
				0,
				1,
				script,
				50_000
			);
			const settle = (): Promise<void> =>
				new Promise((done) => setImmediate(done));
			return {
				spent,
				asked,
				async spend(height: number): Promise<void> {
					const candidate = new bitcoin.Transaction();
					candidate.addInput(parent.getHash(), 0);
					candidate.addOutput(script, 49_000);
					backend.setTransaction(candidate.getId(), candidate.toBuffer());
					coins = [];
					backend.setHistory(sh, [
						{ txid, height: 98 },
						{ txid: candidate.getId(), height }
					]);
					// The spend scan of each watch, as a script notification of a
					// confirmed watch runs it (CW:3365).
					const inner = watcher as unknown as {
						watchedFundings: Map<string, unknown>;
						lifecycleGeneration: number;
						checkFundingSpent(
							watched: unknown,
							generation: number,
							key: string
						): Promise<void>;
					};
					for (const [key, entry] of inner.watchedFundings)
						await inner.checkFundingSpent(
							entry,
							inner.lifecycleGeneration,
							key
						);
					for (let n = 0; n < 10; n++) await settle();
				},
				stop: () => watcher.stop()
			};
		}

		for (const [what, height] of [
			['a mempool', 0],
			['a confirmed', 101]
		] as const)
			it(`W1b. ${what} spend of the parent by the candidate calls no handleFundingSpent`, async () => {
				const w = await watched(() => true);
				try {
					await w.spend(height);
					expect(w.asked, 'the hook was asked').to.have.length.greaterThan(0);
					expect(w.spent, 'no close handled').to.deep.equal([]);
				} finally {
					w.stop();
				}
			});

		it('W1b. a throwing hook counts as false and the spend goes on to handleFundingSpent (V2-N8)', async () => {
			const w = await watched(() => {
				throw new Error('hook failed');
			});
			try {
				await w.spend(101);
				// The spend reaches handleFundingSpent (as on the base), and the
				// hook was asked first.
				expect(w.spent, 'handled as a close').to.have.length(1);
				expect(w.asked, 'the hook was asked').to.have.length.greaterThan(0);
			} finally {
				w.stop();
			}
		});
	});

	it("W1c. with an unreadable scope the candidate is named from the signer's enforceable-exit claim, so no close is marked (V2-S3)", async () => {
		const { p, G, candidate } = await unfunded('plain');
		plant(p.stores[G], p.id, {
			kind: 'conversion-other',
			digest: eventOf(p.stores[G], p.id, 'conversion-exits')!.digest
		});
		p.crash(G);
		await p.reconnect();
		const m = p.managers[G];
		expect(observe(m, p.id, candidate, PAIR_HEIGHT + 1)).to.equal(true);
		const other = candidate.clone();
		other.locktime += 1;
		expect(
			observe(m, p.id, other, PAIR_HEIGHT + 1),
			'another spender'
		).to.equal(false);
		expect(
			m.handleFundingSpent(p.channelId, candidate, PAIR_HEIGHT + 1, SCRIPT)
		).to.deep.equal([]);
		expect(closeMarked(m, p.id)).to.equal(false);
	});

	it('W2. another spender of the parent after release, the parent commitment, is still a close', async () => {
		const { p, G } = await unfunded('plain');
		const exits = eventOf(p.stores[G], p.id, 'conversion-exits') as unknown as {
			parent: { localCommitment: string };
		};
		const commitment = bitcoin.Transaction.fromHex(
			exits.parent.localCommitment
		);
		const m = p.managers[G];
		expect(observe(m, p.id, commitment, PAIR_HEIGHT + 1)).to.equal(false);
		m.handleFundingSpent(p.channelId, commitment, PAIR_HEIGHT + 1, SCRIPT);
		expect(closeMarked(m, p.id), 'a close').to.equal(true);
	});

	describe('W3. the giver timer (section 9)', () => {
		it('W3. with the candidate seen, the timer records nothing', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const clock = fakeClock();
			await startFunding(p, 0);
			expect(kindsOf(p, G)).to.include('conversion-funded');
			const kinds = kindsOf(p, G);
			await tick(p, clock, GIVER_REPLY_MS + 1000);
			expect(kindsOf(p, G)).to.deep.equal(kinds);
			expect(p.errors[G]).to.not.include(F.unanswered);
		});

		it('W3. unanswered: conversion-unanswered and one report; a taker packet after that still records conversion-funded and broadcasts once', async () => {
			const clock = fakeClock();
			const { p, G, txid, takerPacket } = await unfunded('plain');
			await tick(p, clock, GIVER_REPLY_MS - 1000);
			expect(kindsOf(p, G)).to.not.include('conversion-unanswered');
			await tick(p, clock, 2000);
			expect(kindsOf(p, G).slice(-1)).to.deep.equal(['conversion-unanswered']);
			expect(p.errors[G].filter((e) => e === F.unanswered)).to.have.length(1);
			expect(conversionQuiet(p.managers[G], p.id)).to.equal(true);
			const before = broadcastsOf(p, G, txid).length;
			p.link.clearRules();
			p.link.inject((1 - G) as 0 | 1, MessageType.TX_SIGNATURES, takerPacket);
			await p.settle();
			expect(kindsOf(p, G).slice(-1)).to.deep.equal(['conversion-funded']);
			expect(broadcastsOf(p, G, txid).length).to.equal(before + 1);
		});

		it('W3. an invalid taker packet is reported with T.takerFunding and changes nothing else (V2-N11)', async () => {
			const { p, G, K, takerPacket } = await unfunded('plain');
			const kinds = kindsOf(p, G);
			const mark = p.link.sent.length;
			p.link.clearRules();
			p.link.inject(K, MessageType.TX_SIGNATURES, flippedPartial(takerPacket));
			await p.settle();
			expect(
				p.errors[G].filter((e) => e.startsWith(F.takerFunding))
			).to.have.length(1);
			expect(kindsOf(p, G)).to.deep.equal(kinds);
			expect(abortsFrom(p, G, mark)).to.deep.equal([]);
			expect(conversionQuiet(p.managers[G], p.id)).to.equal(true);
		});
	});

	it('W3b. invalid taker packets on one connection are reported once (5.5, diff review N7)', async () => {
		const { p, G, K, takerPacket } = await unfunded('plain');
		const kinds = kindsOf(p, G);
		p.link.clearRules();
		const bad = flippedPartial(takerPacket);
		p.link.inject(K, MessageType.TX_SIGNATURES, bad);
		p.link.inject(K, MessageType.TX_SIGNATURES, bad);
		await p.settle();
		expect(
			p.errors[G].filter((e) => e.startsWith(F.takerFunding))
		).to.have.length(1);
		expect(kindsOf(p, G)).to.deep.equal(kinds);
		expect(conversionQuiet(p.managers[G], p.id)).to.equal(true);
	});

	// #2151 Step 5a (section 12): the funding report alone, with no inclusion
	// lookup, still locks nothing; the lock and the record come only through
	// the conversion's inclusion path (asset-conversion-lock.test.ts).
	it("W4. the candidate's funding report alone sends no splice_locked and writes no channel-type record; at lockDepth through the inclusion path both sides lock and record", async () => {
		const p = await fundingPair(s, 'plain');
		const G = giverSide(p);
		await startFunding(p, 0);
		const txid = candidateTxidOf(p.stores[G], p.id) as never;
		const types = p.stores.map((st) => st.loadFinalChannelType(p.id));
		const mark = p.link.sent.length;
		for (const i of [0, 1] as const) {
			p.managers[i].observeFinalFunding(p.id, txid, PAIR_HEIGHT + 1, false);
			p.managers[i].handleFundingConfirmed(p.channelId, txid);
		}
		await p.settle();
		expect(
			p.link.sent.slice(mark).filter((m) => m.name === 'SPLICE_LOCKED')
		).to.deep.equal([]);
		expect(p.stores.map((st) => st.loadFinalChannelType(p.id))).to.deep.equal(
			types
		);
		for (const i of [0, 1] as const)
			expect(kindsOf(p, i)).to.include('conversion-released');
		// Through the inclusion path at lockDepth: both lock and both record.
		const r = await lockRunOf(p);
		await lockBoth(r, r.G);
		expect(
			p.link.sent.slice(mark).filter((m) => m.name === 'SPLICE_LOCKED').length,
			'both splice_locked'
		).to.equal(2);
		for (const i of [0, 1] as const)
			expect(adopted(r, i), 'side ' + i + ' recorded').to.equal(true);
	});
});
