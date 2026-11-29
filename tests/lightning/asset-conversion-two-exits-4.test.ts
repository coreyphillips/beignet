/**
 * #2151 Step 4c2, 11.4: a commitment on the candidate closes the channel by
 * the candidate's type, its claims, and the stored exit bytes (sections 3
 * and 1.2). C4 to C7b, on the three pairs at both roles unless a case says
 * otherwise.
 */
import path from 'path';
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import {
	finalChannelOutputClaims,
	type IFinalOutputClaim
} from '../../src/lightning/chain/final-output-claims';
import type {
	IAssetOpeningPayout,
	IAuxiliaryDualFunding
} from '../../src/lightning/channel/asset-opening-provider';
import { ChannelState } from '../../src/lightning/channel/types';
import { verifyOpeningSigning } from '../../src/lightning/storage/final-opening-signing';
import { scratch } from './helpers/channel-type-pairs';
import {
	attemptRowCount,
	conversionQuiet
} from './helpers/conversion-attempts';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	eventOf,
	FUNDING_TEXTS as F,
	fundingPair,
	giverSide,
	internalHash,
	kindsOf,
	releasedEntry,
	startFunding,
	THREE_PAIRS,
	walletOutpointsOf
} from './helpers/conversion-funding';
import {
	attempt,
	authorityOf,
	BASE_TEXTS,
	candidateConfirmed,
	candidateOutpoint,
	candidateTx,
	choiceOf,
	closeOf,
	crashAtExitCommit,
	DESTINATION,
	dropCandidate,
	EXIT_TEXTS as X,
	exitOn,
	forceExit,
	listedState,
	openingNonces,
	parentOutpoint,
	plantR5,
	recordedBranch,
	releasedPair,
	report,
	SCRIPT,
	settleLong,
	sha256Hex,
	spent,
	storedExitBytes,
	validTaprootWitness,
	watchedAsset,
	writeStoredExitBytes,
	type IExitPair
} from './helpers/conversion-two-exits';

interface IRecovered {
	parent: string;
	outputIndex: number;
	delay: number;
}
/** A provider that records each asset payout it is asked to recover (asset-conversion-wallet.test.ts). */
function recordingProvider(calls: IRecovered[]): IAuxiliaryDualFunding {
	return {
		assetSpliceRecoveryVersion: 1,
		outputRecoveryReceipt(
			_c: string,
			_p: string,
			_i: number,
			payout: bitcoin.Transaction
		): Buffer {
			return Buffer.from(payout.getId(), 'hex');
		},
		async restoreOutputReceipt(): Promise<void> {
			return undefined;
		},
		async recoverOutput(
			ctx: IAssetOpeningPayout
		): Promise<bitcoin.Transaction> {
			calls.push({
				parent: ctx.parent.getId(),
				outputIndex: ctx.outputIndex,
				delay: ctx.delay
			});
			const sweep = new bitcoin.Transaction();
			sweep.version = 2;
			sweep.addInput(ctx.parent.getHash(), ctx.outputIndex, ctx.delay);
			sweep.addOutput(
				DESTINATION,
				ctx.parent.outs[ctx.outputIndex].value - 400
			);
			sweep.setWitness(0, ctx.signSweep(sweep, [ctx.parent]));
			return sweep;
		}
	} as unknown as IAuxiliaryDualFunding;
}

/** Side i's claims of `tx` through the dispatcher, as the node asks for them. */
function claimsOf(
	x: IExitPair,
	i: 0 | 1,
	tx: bitcoin.Transaction,
	provider?: IAuxiliaryDualFunding
): IFinalOutputClaim[] {
	const store = x.p.stores[i];
	return finalChannelOutputClaims(
		{ storage: store, root: x.p.roots[i] } as never,
		x.p.channelId,
		tx,
		DESTINATION,
		1,
		provider,
		undefined,
		(cid) => store.loadFinalChannelKind(cid)
	);
}

/** Each claim's sweep spends its output of `tx` with a valid witness, at its delay. */
function expectSignedSweeps(
	claims: readonly IFinalOutputClaim[],
	tx: bitcoin.Transaction
): void {
	expect(claims.length, 'claims').to.be.greaterThan(0);
	for (const c of claims) {
		expect(c.tx, 'a sweep of output ' + c.outputIndex).to.not.equal(null);
		const sweep = c.tx!;
		expect(sweep.ins[0].hash.equals(tx.getHash())).to.equal(true);
		expect(sweep.ins[0].index).to.equal(c.outputIndex);
		expect(sweep.ins[0].sequence, 'sequence').to.equal(c.relativeDelay);
		const out = tx.outs[c.outputIndex];
		expect(
			validTaprootWitness(sweep, 0, Buffer.from(out.script), out.value),
			'witness of output ' + c.outputIndex
		).to.equal(true);
	}
}

describe('Asset conversion two exits 4: the close by type, the claims and the stored bytes (#2151 Step 4c2, 11.4)', function () {
	this.timeout(180000);
	const s = scratch('conversion-two-exits-4-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	describe('C4. a commitment on the candidate closes the channel (section 3)', () => {
		for (const pair of THREE_PAIRS.filter((q) => q.kind === 'plain'))
			it(`C4 (${pair.label}, pin). the giver's commitment on the candidate marks FORCE_CLOSED at both sides and both list FORCE_CLOSED`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				const tx = bitcoin.Transaction.fromBuffer(exitOn(x, x.G, x.cand));
				for (const i of [x.G, x.K]) {
					candidateConfirmed(x, i);
					dropCandidate(x, i);
					spent(x, i, tx, PAIR_HEIGHT + 2, candidateOutpoint(x));
					expect(closeOf(x.p.managers[i], x.p.id)).to.deep.include({
						txid: tx.getId(),
						state: ChannelState.FORCE_CLOSED
					});
					expect(listedState(x, i), 'listed ' + i).to.equal(
						ChannelState.FORCE_CLOSED
					);
				}
			});

		it('C4 (asset). a spend matched only by spentOutpoint is not the candidate (N11); the commitment on the candidate marks FORCE_CLOSED with assetFundingSpendable(id, false), no fundingDepth and no retractFunding, and both list FORCE_CLOSED', async () => {
			const x = await releasedPair(s, 'asset');
			const tx = bitcoin.Transaction.fromBuffer(exitOn(x, x.G, x.cand));
			const other = new bitcoin.Transaction();
			other.addInput(Buffer.alloc(32, 0x5a), 0);
			other.addOutput(SCRIPT, 1000);
			for (const i of [x.G, x.K]) {
				const m = x.p.managers[i];
				candidateConfirmed(x, i);
				await settleLong(x.p);
				const ft = (m as unknown as { finalTransport: object }).finalTransport;
				const depth = sinon.spy(
					ft as { fundingDepth(id: string, c: boolean): void },
					'fundingDepth'
				);
				const spendable = sinon.spy(
					ft as { assetFundingSpendable(id: string, s: boolean): void },
					'assetFundingSpendable'
				);
				const retract = sinon.spy(
					x.p.dualFunding[i] as unknown as {
						retractFunding(...a: unknown[]): Promise<void>;
					},
					'retractFunding'
				);
				dropCandidate(x, i);
				spent(x, i, other, PAIR_HEIGHT + 2, candidateOutpoint(x));
				expect(closeOf(m, x.p.id), 'not a close ' + i).to.equal(undefined);
				spent(x, i, tx, PAIR_HEIGHT + 2, candidateOutpoint(x));
				await settleLong(x.p);
				expect(closeOf(m, x.p.id), 'close ' + i).to.deep.include({
					txid: tx.getId(),
					state: ChannelState.FORCE_CLOSED
				});
				expect(
					spendable
						.getCalls()
						.some(
							(c: { args: unknown[] }): boolean =>
								c.args[0] === x.p.id && !c.args[1]
						),
					'assetFundingSpendable(id, false)'
				).to.equal(true);
				expect(depth.called, 'no fundingDepth').to.equal(false);
				expect(retract.called, 'no retractFunding').to.equal(false);
				expect(listedState(x, i), 'listed ' + i).to.equal(
					ChannelState.FORCE_CLOSED
				);
				sinon.restore();
			}
		});
	});

	for (const pair of [THREE_PAIRS[0], THREE_PAIRS[2]])
		it(`RSUCC (${pair.label}). the candidate on the parent's watch while the first-use read throws is the successor by the signer's claim, not a close; once the reads work, forceClose takes the candidate exit (7.3, the Invariant, recheck R2)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const i = x.G;
			const sequence = attemptRowCount(x.p.stores[i], x.p.id);
			// The sweep leaves the channel to its first use (8.4).
			x.p.crash(i, {
				afterCrash: () => {
					const store = x.p.stores[i] as unknown as {
						withdrawOpenConversionAttempts(reason: string): unknown;
					};
					const list = store.withdrawOpenConversionAttempts;
					store.withdrawOpenConversionAttempts = (): unknown => {
						store.withdrawOpenConversionAttempts = list;
						return [{ channelId: x.p.id, sequence, unreadable: true }];
					};
				}
			});
			const m = x.p.managers[i];
			const store = x.p.stores[i] as unknown as {
				finalBranchRows(id: string, scope?: string): number;
			};
			const rows = store.finalBranchRows.bind(store);
			let failing = true;
			let thrown = 0;
			sinon
				.stub(store, 'finalBranchRows')
				.callsFake((id: string, scope?: string): number => {
					if (failing && scope === 'conversion') {
						thrown++;
						throw new Error('count failed');
					}
					return rows(id, scope);
				});
			const cand = candidateTx(x);
			// The parent's spend scan: the successor check, then handleFundingSpent.
			const successor = (
				m as unknown as {
					observeConversionSpend(
						id: string,
						tx: bitcoin.Transaction,
						h: number
					): boolean;
				}
			).observeConversionSpend(x.p.id, cand, PAIR_HEIGHT + 1);
			if (!successor) spent(x, i, cand, PAIR_HEIGHT + 1, parentOutpoint(x));
			failing = false;
			expect(thrown, 'the reads threw').to.be.greaterThan(0);
			const close = closeOf(m, x.p.id);
			// The reads work again: the candidate's watch reports it.
			report(x, i, x.cand, PAIR_HEIGHT + 1);
			const r = forceExit(x, i);
			expect(
				{ successor, close: close?.txid ?? null, force: r.branch ?? r.error },
				'the candidate is no close, and the force close takes its exit'
			).to.deep.equal({ successor: true, close: null, force: 'candidate' });
		});

	for (const pair of THREE_PAIRS)
		it(`C5 (${pair.label}). the giver's force close on the candidate is claimed by the candidate's type: its to_local after its delay and the taker's to_remote`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			candidateConfirmed(x, x.G);
			expect(forceExit(x, x.G)).to.deep.equal({
				ok: true,
				branch: 'candidate'
			});
			const tx = bitcoin.Transaction.fromBuffer(
				x.p.stores[x.G].loadFinalDaemonOpening(x.p.id)!.exitToBroadcast!
			);
			const calls: IRecovered[] = [];
			const own = claimsOf(x, x.G, tx, recordingProvider(calls));
			const theirs = claimsOf(x, x.K, tx, recordingProvider(calls));
			expect(own, 'our to_local').to.have.length(1);
			expect(own[0].relativeDelay, 'to_local delay').to.be.greaterThan(1);
			expect(theirs, 'their to_remote').to.have.length(1);
			expect(theirs[0].relativeDelay, 'to_remote delay').to.equal(1);
			if (pair.kind === 'asset') {
				// The candidate is plain: signed sweeps, no asset reporting.
				for (const c of [...own, ...theirs])
					expect(c.recover, 'no asset recovery').to.equal(undefined);
				expectSignedSweeps(own, tx);
				expectSignedSweeps(theirs, tx);
			} else {
				// The candidate is an asset channel: the host recovers each balance output.
				for (const c of [...own, ...theirs]) await c.recover!();
				expect(calls).to.deep.equal([
					{
						parent: tx.getId(),
						outputIndex: own[0].outputIndex,
						delay: own[0].relativeDelay
					},
					{
						parent: tx.getId(),
						outputIndex: theirs[0].outputIndex,
						delay: theirs[0].relativeDelay
					}
				]);
			}
		});

	for (const pair of THREE_PAIRS)
		it(`C6 (${pair.label}). a giver with conversion-unanswered force closes on the parent: the parent exit, claims by the parent's type, the released entry and the reservation unchanged`, async () => {
			const p = await fundingPair(s, pair.kind, pair.options);
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			p.hosts[K].fundingSigner = 'decline';
			await startFunding(p, 0);
			expect(kindsOf(p, G)).to.include.members([
				'conversion-released',
				'conversion-unanswered'
			]);
			const store = p.stores[G];
			const exits = eventOf(store, p.id, 'conversion-exits') as unknown as {
				parent: { fundingTxid: string; outputIndex: number };
				candidate: { fundingTxid: string; outputIndex: number };
			};
			const x: IExitPair = {
				p,
				kind: pair.kind,
				G,
				K,
				cand: exits.candidate.fundingTxid,
				parent: exits.parent.fundingTxid,
				candIndex: exits.candidate.outputIndex,
				parentIndex: exits.parent.outputIndex
			};
			if (pair.kind === 'asset') await watchedAsset(x, G);
			const entry = JSON.stringify(releasedEntry(p.managers[G], p.id)?.digest);
			const reserved = [...walletOutpointsOf(store)].sort();
			report(x, G, x.parent, PAIR_HEIGHT - 10);
			expect(forceExit(x, G)).to.deep.equal({ ok: true, branch: 'parent' });
			const tx = bitcoin.Transaction.fromBuffer(exitOn(x, G, x.parent));
			const calls: IRecovered[] = [];
			const claims = claimsOf(x, G, tx, recordingProvider(calls));
			expect(claims, 'our to_local').to.have.length(1);
			if (pair.kind === 'plain') expectSignedSweeps(claims, tx);
			else expect(claims[0].recover, 'by the asset type').to.be.a('function');
			expect(
				JSON.stringify(releasedEntry(p.managers[G], p.id)?.digest)
			).to.equal(entry);
			expect([...walletOutpointsOf(store)].sort(), 'reservation').to.deep.equal(
				reserved
			);
		});

	for (const pair of THREE_PAIRS)
		it(`C7 (${pair.label}). a force close on the confirmed candidate, then 4c1 R5's scope and a crash: the wallet opens, the daemon readers and backup() work, exitToBroadcast is the chosen candidate exit and the restart rebroadcasts it (M2)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const chosen: Buffer[] = [];
			for (const i of [x.G, x.K]) {
				candidateConfirmed(x, i);
				expect(forceExit(x, i)).to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
				chosen[i] = exitOn(x, i, x.cand);
			}
			for (const i of [x.G, x.K]) {
				plantR5(x, i);
				expect(
					attempt(() => x.p.crash(i, { reopen: true })),
					'reopen ' + i
				).to.equal('ok');
				const store = x.p.stores[i];
				expect(
					store
						.loadFinalDaemonOpening(x.p.id)
						?.exitToBroadcast?.equals(chosen[i]),
					'exitToBroadcast ' + i
				).to.equal(true);
				expect(attempt(() => store.loadFinalDaemonOpenings().length)).to.equal(
					'ok: 1'
				);
				const dest = path.join(s.dir(), 'c7-' + i + '.db');
				await store.backup(dest);
				await store.backup(dest);
				const mark = x.p.broadcasts[i].length;
				x.p.managers[i].restoreFinalOpeningBroadcasts();
				expect(
					x.p.broadcasts[i].slice(mark).some((b) => b.equals(chosen[i])),
					'rebroadcast ' + i
				).to.equal(true);
				await x.p.reconnect();
				expect(conversionQuiet(x.p.managers[i], x.p.id), 'quiet').to.equal(
					true
				);
				expect(
					x.p.managers[i].initiateShutdown(x.p.channelId, SCRIPT)
				).to.deep.include({ ok: false, error: F.releasedClose });
				expect(forceExit(x, i)).to.deep.include({
					ok: false,
					error: X.unreadableClose
				});
				// 1.2: the tolerant claim read gives no claim for the chosen exit
				// while the scope does not read (v2.6; Step 7 moves it).
				const read = attempt(
					() => claimsOf(x, i, bitcoin.Transaction.fromBuffer(chosen[i])).length
				);
				expect(read, 'the claim read').to.equal('ok: 0');
			}
		});

	it('DR3 and DR11 (plain at rounds 0). the validator refuses a malformed stored exit, and bytes the choice digest does not name are never returned (1.2, diff review S3 and N1)', async () => {
		const x = await releasedPair(s, 'plain');
		const i = x.G;
		candidateConfirmed(x, i);
		expect(forceExit(x, i)).to.deep.equal({ ok: true, branch: 'candidate' });
		const store = x.p.stores[i];
		expect(storedExitBytes(store, x.p.id), 'stored').to.equal(
			exitOn(x, i, x.cand).toString('hex')
		);
		// DR11: FOS checks the field's encoding and bound.
		const candidate = store.loadFinalOpening(x.p.id)!;
		const index = store.loadChannelKeyIndex(x.p.id);
		const withExit = (hex: string): never => {
			const n = JSON.parse(JSON.stringify(openingNonces(store, x.p.id))) as {
				signing: { conversionExit?: string };
			};
			n.signing.conversionExit = hex;
			return n as never;
		};
		expect(() =>
			verifyOpeningSigning(candidate, withExit('ab'.repeat(8)), index)
		).to.not.throw();
		for (const bad of ['zz', 'abc', 'AB', 'ab'.repeat(100_069)])
			expect(
				() => verifyOpeningSigning(candidate, withExit(bad), index),
				'malformed ' + bad.slice(0, 8)
			).to.throw('Invalid stored opening signature encoding');
		// DR3: valid bytes the device's choice digest does not name (the
		// parent's own exit) are refused as the base refuses, not broadcast.
		writeStoredExitBytes(store, x.p.id, exitOn(x, i, x.parent).toString('hex'));
		plantR5(x, i);
		expect(
			attempt(() => x.p.crash(i, { reopen: true })),
			'reopen'
		).to.equal('throws: ' + BASE_TEXTS.notMatching);
	});

	describe('C7b. the crash window between the device and the wallet commits (1.2, V2-M1)', () => {
		for (const pair of THREE_PAIRS)
			it(`C7b (${pair.label}). the device records the candidate choice and the wallet does not; a reopen completes it; with R5 planted after, a second reopen opens with the candidate exit; the device first and no bytes still throws`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				const store = x.p.stores[x.G];
				const exit = exitOn(x, x.G, x.cand);
				crashAtExitCommit(store);
				expect(
					attempt(() =>
						store.requestFinalOpeningExit(x.p.id, internalHash(x.cand))
					)
				).to.equal('throws: crash after the device commit');
				expect(choiceOf(x, x.G), 'the device chose').to.equal(sha256Hex(exit));
				x.p.crash(x.G, { reopen: true });
				expect(recordedBranch(x, x.G), 'completed at open').to.equal(
					'candidate'
				);
				plantR5(x, x.G);
				expect(attempt(() => x.p.crash(x.G, { reopen: true }))).to.equal('ok');
				expect(
					x.p.stores[x.G]
						.loadFinalDaemonOpening(x.p.id)
						?.exitToBroadcast?.equals(exit)
				).to.equal(true);
				// The order 1.2 forbids: the device's records with no bytes.
				const K = x.K;
				const theirs = exitOn(x, K, x.cand);
				const authority = authorityOf(x.p.stores[K]);
				authority.recordExitRequest(x.p.id, theirs.toString('hex'));
				authority.recordFundingExitChoice(x.p.id, sha256Hex(theirs));
				plantR5(x, K);
				expect(attempt(() => x.p.crash(K, { reopen: true }))).to.equal(
					'throws: ' + BASE_TEXTS.notMatching
				);
			});

		for (const pair of THREE_PAIRS)
			it(`C7b (${pair.label}). the crash window with R5 planted before the first reopen: the wallet opens and exitToBroadcast is the candidate exit`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				for (const i of [x.G, x.K]) {
					const store = x.p.stores[i];
					const exit = exitOn(x, i, x.cand);
					crashAtExitCommit(store);
					expect(
						attempt(() =>
							store.requestFinalOpeningExit(x.p.id, internalHash(x.cand))
						)
					).to.equal('throws: crash after the device commit');
					plantR5(x, i);
					expect(
						attempt(() => x.p.crash(i, { reopen: true })),
						'reopen ' + i
					).to.equal('ok');
					expect(
						x.p.stores[i]
							.loadFinalDaemonOpening(x.p.id)
							?.exitToBroadcast?.equals(exit),
						'exitToBroadcast ' + i
					).to.equal(true);
				}
			});
	});
});
