/**
 * #2151 Step 4b, contract section 13, the exits file: after equal
 * `layout_ack`s both peers authorize the assets, freeze the funding, run the
 * construction, build and sign the candidate's first commitments, check and
 * retain both branches, and the initiator then sends the 4b fence; each side
 * drops its retained candidate and withdraws its attempt record
 * (`conversion-dropped`, then `conversion-withdrawn`), and the channel goes
 * on at its parent. Numbers in titles are the contract's (A1 to A29 of
 * section 13, then the V5 and V10 additions, then W2's burst).
 *
 * Three pairs serve most tests: plain to asset on a plain pair (N = 0),
 * asset to plain on an asset pair at k = 1 (N = 1) and at k = 0 (N = 0, V3).
 *
 * Part 4 of 4: the parameters, asset parents with no secured
 * state, the peer's commitment_signed, the guards with Z5, Z3 and
 * W2 (A27 to A40).
 */
import { expect } from 'chai';
import { randomBytes } from 'crypto';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { finalSpliceFeeError } from '../../src/lightning/channel/final-splice-candidate';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../../src/lightning/message/custom';
import { encodeAssetOpenConsent } from '../../src/lightning/message/asset-open';
import {
	encodeTxAddOutputMessage,
	encodeTxInitRbfMessage,
	encodeTxRemoveInputMessage,
	encodeTxSignaturesMessage
} from '../../src/lightning/message/interactive-tx';
import { MessageType } from '../../src/lightning/message/types';
import { assetTypePair } from './helpers/channel-type-pairs';
import { deviceAuthority } from './helpers/channel-type-record';
import { attemptRowCount } from './helpers/conversion-attempts';
import {
	abandoned,
	agreeOnTerms,
	attemptOf,
	conversionPair,
	customPayload,
	enrolledAssetParent,
	FENCE,
	openingAssetBranch,
	PAIR_HEIGHT,
	rawFrame,
	startConversion,
	stubExitEvidence,
	stubExitReceipt,
	stubFinalize,
	tick,
	track,
	updateRound,
	type IConversionPair
} from './helpers/conversion-managers';
import type { IConversionExitReceipt } from './helpers/conversion-modules';
import {
	abortsFrom,
	candidateHash,
	capture,
	conversionEvents,
	conversionKinds,
	expectEnded,
	forgedCommitmentSigned,
	frameDigests,
	gate,
	isConstruction,
	marks,
	OLD_FENCE,
	toPhase,
	endedKinds
} from './helpers/conversion-signing';
import { setOpeningDepth } from './helpers/final-opening';
import {
	clean,
	exitPairs,
	type Key,
	lastRecord,
	R,
	REF,
	run,
	sentNames,
	sha256,
	T
} from './helpers/conversion-exits-suite';

describe('Asset conversion signs both exits up to the 4b fence (#2151 step 4b, section 13, the exits file)', function () {
	this.timeout(240000);
	const { s, shared, fresh } = exitPairs();
	/** A conversion pair over an asset pair whose splice both sides adopted. */
	const splicedPair = async (
		spliced: Awaited<ReturnType<typeof assetTypePair>>
	): Promise<IConversionPair> => {
		await spliced.p.start();
		await spliced.p.drain();
		await spliced.p.adopt();
		const p = await conversionPair(s, 'asset', {
			existing: {
				id: spliced.id,
				stores: spliced.devices.map((d) => d.store),
				roots: spliced.devices.map((d) => d.root),
				nodeIds: [spliced.bindings[0].nodeId, spliced.bindings[1].nodeId]
			}
		});
		clean(p);
		return p;
	};

	describe("The candidate's parameters (A27)", () => {
		it("A27. refuses a candidate dust that differs from the session's after the record, with the parameters text", async () => {
			const p = await shared('plain');
			const base = marks(p);
			const store = p.stores[0];
			p.link.taps.push((m) => {
				if (m.from !== 0 || m.name !== 'asset_splice:4') return;
				const load = store.loadFinalOpeningSession.bind(store);
				sinon.stub(store, 'loadFinalOpeningSession').callsFake((id: string) => {
					const session = load(id)!;
					return {
						...session,
						terms: {
							...session.terms,
							localDustLimitSatoshis:
								Number(session.terms.localDustLimitSatoshis) + 1
						}
					} as typeof session;
				});
			});
			const mark = p.link.sent.length;
			await run(p, 0);
			expect(abandoned(p, 0)).to.deep.equal([R.parameters]);
			expect(
				p.link.sent
					.slice(mark)
					.filter(isConstruction)
					.filter((m) => m.from === 0),
				'no construction'
			).to.deep.equal([]);
			expect(attemptRowCount(p.stores[0], p.id) - base.attempts[0]).to.equal(2);
			expect(
				conversionKinds(store, p.id).slice(base.conversions[0])
			).to.deep.equal([]);
		});
	});

	describe('Asset parents with no secured state (A28, A29)', () => {
		it('A28. converts an asset parent at N = 0 and retains the opening branch at 0', async () => {
			const p = await shared('asset0');
			const spies = p.stores.map((st) =>
				sinon.spy(st, 'retainFinalConversionExits')
			);
			await run(p, 0);
			expect(abandoned(p, 0)).to.deep.equal([FENCE]);
			for (const i of [0, 1] as const) {
				expect(spies[i].callCount, 'side ' + i).to.equal(1);
				const exits = spies[i].firstCall.args[1];
				expect(exits.stateNumber).to.equal('0');
				expect(exits.parent).to.deep.equal(
					openingAssetBranch(p.stores[i], p.id)
				);
			}
		});

		for (const k of [0, 1])
			it(`A29. converts after an adopted asset splice with ${
				k === 0
					? 'no update since (the receipt candidate)'
					: 'one update since (the added member)'
			}`, async () => {
				// k = 1: one update round on the adopted candidate, through the
				// pair, since the splice fixture cannot adopt at k = 1 directly.
				const p = await splicedPair(await assetTypePair(s, 0));
				if (k === 1) await updateRound(p);
				const spies = p.stores.map((st) =>
					sinon.spy(st, 'retainFinalConversionExits')
				);
				await run(p, 0);
				expect(abandoned(p, 0)).to.deep.equal([FENCE]);
				for (const i of [0, 1] as const) {
					expect(spies[i].callCount, 'side ' + i).to.equal(1);
					const exits = spies[i].firstCall.args[1];
					const expected = enrolledAssetParent(
						p.stores[i],
						p.id,
						BigInt(exits.stateNumber)
					);
					expect(exits.parent.fundingTxid).to.equal(expected.fundingTxid);
					expect(exits.parent).to.deep.equal({
						...expected,
						localCommitment: exits.parent.localCommitment,
						remoteCommitment: exits.parent.remoteCommitment
					});
				}
			});
	});

	describe("The branches' minimum depth in the views (#2270)", () => {
		/** Both hosts retain the depths their views name, with nothing read from the store. */
		const convertsFromViews = async (
			p: IConversionPair,
			depth: { parent: number; candidate: number }
		): Promise<void> => {
			for (const h of p.hosts)
				h.retainExits = (ctx, views, exact): unknown => {
					const r = stubExitReceipt(h, ctx, views, exact);
					for (const name of ['parent', 'candidate'] as const)
						(r[name] as { minimumDepth?: number }).minimumDepth =
							views[name].minimumDepth;
					return r;
				};
			const c = capture(p);
			const spies = p.stores.map((st) =>
				sinon.spy(st, 'retainFinalConversionExits')
			);
			await run(p, 0);
			for (const i of [0, 1] as const) {
				const views = c.views[i]!;
				expect(
					{
						parent: views.parent.minimumDepth,
						candidate: views.candidate.minimumDepth
					},
					'side ' + i + "'s views"
				).to.deep.equal(depth);
				expect(abandoned(p, i), 'side ' + i).to.deep.equal([FENCE]);
				expect(spies[i].callCount, 'side ' + i + ' retained').to.equal(1);
				const exits = spies[i].firstCall.args[1];
				expect(exits.parent.minimumDepth).to.equal(depth.parent);
				expect(exits.candidate.minimumDepth).to.equal(depth.candidate);
			}
		};

		for (const kind of ['plain', 'asset'] as const)
			it(`converts a channel opened at depth 5 from the depths the views name (${kind} parent)`, async () => {
				const p = await fresh(kind, { openingDepth: 5 });
				await convertsFromViews(p, { parent: 5, candidate: 3 });
			});

		it("names the splice's depth, not the opening's, for an asset parent that spliced", async () => {
			const undo = setOpeningDepth(5);
			let spliced: Awaited<ReturnType<typeof assetTypePair>>;
			try {
				spliced = await assetTypePair(s, 0);
			} finally {
				undo();
			}
			const p = await splicedPair(spliced);
			expect(
				p.stores[0].loadFinalOpening(p.id)!.minimumDepth,
				"the opening's depth"
			).to.equal(5);
			await convertsFromViews(p, { parent: 3, candidate: 3 });
		});
	});

	describe("The peer's commitment_signed (V5: A30 to A32)", () => {
		it("A30. holds the peer's commitment_signed until our verify returned and our own left", async () => {
			const p = await shared('plain');
			const g = gate();
			const h = p.hosts[0];
			const verify = h.verifyExits;
			h.verifyExits = (ctx, views, shares): unknown =>
				g.wait.then(() => verify(ctx, views, shares));
			let retainedWhenOursLeft = -1;
			p.link.taps.push((m) => {
				if (m.from === 0 && m.name === 'COMMITMENT_SIGNED')
					retainedWhenOursLeft = h.calls('retainConversionExits').length;
			});
			const mark = p.link.sent.length;
			const start = await run(p, 0);
			expect(start.error).to.equal(undefined);
			expect(
				p.hosts[1].calls('verifyConversionExits'),
				'side 1 verified and sent its commitment_signed'
			).to.have.length(1);
			expect(sentNames(p, 1, mark)).to.include('COMMITMENT_SIGNED');
			expect(
				h.calls('retainConversionExits'),
				'side 0 holds it'
			).to.have.length(0);
			expect(attemptOf(p.managers[0], p.id)?.state).to.equal('securing');
			g.open();
			await p.settle();
			expect(retainedWhenOursLeft, 'ours left before the accept').to.equal(0);
			expect(abandoned(p, 0)).to.deep.equal([FENCE]);
		});

		it('A31. aborts with UNEXPECTED on a candidate commitment_signed before both exit shares are exchanged', async () => {
			const p = await shared('plain');
			const c = capture(p);
			const at = await toPhase(p, 'P5', 0);
			p.managers[0].handleMessage(
				p.nodeIds[1],
				MessageType.COMMITMENT_SIGNED,
				forgedCommitmentSigned(p.channelId, candidateHash(c.fundings[0]!))
			);
			await p.settle();
			expect(abandoned(p, 0)).to.deep.equal([R.unexpected]);
			await at.release();
		});

		for (const differing of [false, true])
			it(`A32. ${
				differing
					? 'aborts with UNEXPECTED on a second commitment_signed that differs'
					: 'drops an identical second commitment_signed'
			}`, async () => {
				const p = await shared('plain');
				const g = gate();
				const h = p.hosts[0];
				const retain = h.retainExits;
				h.retainExits = (ctx, views, exact): unknown =>
					g.wait.then(() => retain(ctx, views, exact));
				p.link.hold({ from: 1, name: 'COMMITMENT_SIGNED' });
				agreeOnTerms(p);
				const start = track(
					startConversion(p.managers[0], p.channelId, { reference: REF })
				);
				await p.settle();
				expect(p.link.held, 'the peer commitment_signed waits').to.have.length(
					1
				);
				const copy = Buffer.from(p.link.held[0].payload);
				if (differing) copy[copy.length - 5] ^= 1;
				p.link.clearRules();
				p.link.release();
				p.link.inject(1, MessageType.COMMITMENT_SIGNED, copy);
				await p.settle();
				g.open();
				await p.settle();
				await start.done;
				expect(abandoned(p, 0)).to.deep.equal([
					differing ? R.unexpected : FENCE
				]);
			});
	});

	describe('The guards (V10: A33 to A40)', () => {
		/** Side 0 initiates with `setup` applied; returns side `side`'s end text. */
		async function guarded(
			key: Key,
			setup: (p: IConversionPair) => void,
			side: 0 | 1 = 0,
			/** The side fails after the peer accepted its commitment_signed. */
			peerRetains = false
		): Promise<{
			p: IConversionPair;
			text: string;
			mark: number;
			base: ReturnType<typeof marks>;
		}> {
			const p = await shared(key);
			const base = marks(p);
			setup(p);
			const mark = p.link.sent.length;
			await run(p, 0);
			const told = abandoned(p, side);
			expect(told, 'side ' + side + ' ended once').to.have.length(1);
			// The failing side retains nothing. Its peer retains exactly when
			// the side failed after the peer accepted its commitment_signed
			// (section 1, step 8), and then drops (7.1).
			for (const i of [0, 1] as const) {
				const retains = i !== side && peerRetains;
				expect(
					conversionKinds(p.stores[i], p.id).slice(base.conversions[i]),
					'side ' + i
				).to.deep.equal(endedKinds(p, i, retains));
				if (i !== side)
					expect(
						p.hosts[i].calls('retainConversionExits').length > 0,
						'side ' + i + ' retain call'
					).to.equal(retains);
			}
			return { p, text: told[0], mark, base };
		}
		const afterRecord = (
			p: IConversionPair,
			side: 0 | 1,
			act: () => void
		): void => {
			p.link.taps.push((m) => {
				if (m.from === side && m.name === 'asset_splice:4') act();
			});
		};

		for (const [what, stub] of [
			[
				'the key allocation',
				(p: IConversionPair): void =>
					afterRecord(p, 0, () =>
						sinon
							.stub(deviceAuthority(p.stores[0]), 'requireAllocatedChannelKey')
							.throws(new Error('test: key not allocated'))
					)
			],
			[
				'the original device',
				// Installed as finalize is called: the device check serves the
				// parent rechecks too, so an earlier stub ends before finalize.
				(p: IConversionPair): void => {
					const finalize = p.hosts[0].finalize;
					p.hosts[0].finalize = (...args): unknown => {
						sinon
							.stub(p.stores[0], 'requireOpeningAuthority')
							.throws(new Error('test: not the original device'));
						return finalize(...args);
					};
				}
			],
			[
				'the current ledger',
				(p: IConversionPair): void =>
					afterRecord(p, 0, () =>
						sinon
							.stub(
								p.stores[0] as unknown as {
									currentLedgerCommitments(): unknown;
								},
								'currentLedgerCommitments'
							)
							.returns(null)
					)
			]
		] as const)
			it(`A33. (proposed) refuses at the round's constructor when ${what} check fails, before any construction turn`, async () => {
				const { p, text, mark } = await guarded('plain', stub);
				expect(text).to.not.be.oneOf([FENCE, OLD_FENCE]);
				expect(
					p.link.sent.slice(mark).filter(isConstruction),
					'no construction'
				).to.deep.equal([]);
				expect(p.hosts[0].calls('finalize'), 'after finalize').to.have.length(
					1
				);
			});

		it(`Z5. refuses a consent naming the attempt in laid-out with "${T.premature}" (5.4)`, async () => {
			const p = await shared('plain');
			const mark = p.link.sent.length;
			// A's layout_ack and the consent that follows it wait: I stays laid-out.
			p.link.hold(
				(m) =>
					m.from === 1 &&
					(m.name === 'asset_splice:4' || m.name === 'asset_splice_consent')
			);
			agreeOnTerms(p);
			const start = track(
				startConversion(p.managers[0], p.channelId, { reference: REF })
			);
			await p.settle();
			expect(attemptOf(p.managers[0], p.id)?.state).to.equal('laid-out');
			const [agreement] = frameDigests(p, 0, 'asset_splice:4', mark);
			const attempt = Buffer.from(lastRecord(p.stores[0], p.id).attempt, 'hex');
			p.managers[0].handleAssetOpenFrame(
				p.nodeIds[1],
				BeignetCustomSubtype.ASSET_SPLICE_CONSENT,
				encodeAssetOpenConsent({
					attempt,
					digest: agreement,
					signature: Buffer.alloc(64, 1)
				})
			);
			await p.settle();
			expect(abandoned(p, 0)).to.deep.equal([T.premature]);
			p.link.clearRules();
			p.link.held.splice(0);
			await p.settle();
			await start.done;
		});

		it(`A34. refuses a peer exit frame while consents are exchanged with "${T.premature}"`, async () => {
			const p = await shared('plain');
			const at = await toPhase(p, 'P1', 0);
			const attempt = Buffer.from(lastRecord(p.stores[0], p.id).attempt, 'hex');
			p.managers[0].handleAssetOpenFrame(
				p.nodeIds[1],
				BeignetCustomSubtype.ASSET_SPLICE,
				rawFrame({
					phase: 3,
					attempt,
					digest: sha256(Buffer.from('x')),
					total: 1,
					offset: 0,
					bytes: Buffer.from('x')
				})
			);
			await p.settle();
			expect(abandoned(p, 0)).to.deep.equal([T.premature]);
			await at.release();
		});

		for (const differs of [true, false])
			it(`A34. ${
				differs
					? `refuses a second consent that differs with "${T.conflicting}"`
					: 'drops an identical second consent and reaches the fence'
			}`, async () => {
				const p = await shared('plain');
				p.link.hold({ from: 1, name: 'asset_splice_consent' });
				agreeOnTerms(p);
				const start = track(
					startConversion(p.managers[0], p.channelId, { reference: REF })
				);
				await p.settle();
				expect(attemptOf(p.managers[0], p.id)?.state, 'side 0 agreed').to.equal(
					'agreed'
				);
				const held = p.link.held.find((m) => m.name === 'asset_splice_consent');
				expect(held, 'the peer consent waits').to.not.equal(undefined);
				const copy = Buffer.from(held!.payload);
				if (differs) copy[copy.length - 1] ^= 1;
				p.link.clearRules();
				p.link.release();
				p.link.inject(1, BEIGNET_CUSTOM_MESSAGE_TYPE, copy);
				await p.settle();
				await start.done;
				expect(abandoned(p, 0)).to.deep.equal([
					differs ? T.conflicting : FENCE
				]);
			});

		const frozenCases: [
			string,
			Key,
			(f: Record<string, unknown>) => void,
			string
		][] = [
			[
				'a layout digest one bit off',
				'plain',
				(f): void => {
					const d = Buffer.from(f.layoutDigest as Buffer);
					d[0] ^= 1;
					f.layoutDigest = d;
				},
				T.frozen
			],
			[
				'a root of 31 bytes, to an asset',
				'plain',
				(f): void => {
					f.fundingRoot = (f.fundingRoot as Buffer).subarray(1);
				},
				T.frozen
			],
			[
				'empty funding proofs, to an asset',
				'plain',
				(f): void => {
					f.fundingProofs = Buffer.alloc(0);
				},
				T.frozen
			],
			[
				'no root, to an asset',
				'plain',
				(f): void => {
					delete f.fundingRoot;
				},
				T.frozen
			],
			[
				'a root, to bitcoin',
				'asset1',
				(f): void => {
					f.fundingRoot = Buffer.alloc(32, 1);
					f.fundingProofs = Buffer.alloc(1, 1);
				},
				T.frozen
			],
			[
				'a proof digest of 31 bytes',
				'plain',
				(f): void => {
					f.proofDigest = (f.proofDigest as Buffer).subarray(1);
				},
				T.frozen
			],
			[
				'an extra output',
				'plain',
				(f): void => {
					const tx = Transaction.fromBuffer(f.transaction as Buffer);
					tx.addOutput(
						Buffer.concat([Buffer.from([0x51, 0x20]), Buffer.alloc(32, 9)]),
						1000
					);
					f.transaction = tx.toBuffer();
				},
				T.frozen
			],
			[
				'a transaction that is not an object field',
				'plain',
				(f): void => {
					f.transaction = 'not bytes';
				},
				T.finalize
			]
		];
		for (const [what, key, change, text] of frozenCases)
			it(`A35. (proposed) refuses a finalize answer with ${what} with "${text}"`, async () => {
				const { text: got } = await guarded(key, (p) => {
					p.hosts[0].finalize = (facts): unknown => {
						const f = stubFinalize(facts) as unknown as Record<string, unknown>;
						change(f);
						return f;
					};
				});
				expect(got).to.equal(text);
			});

		const evidenceCases: [
			string,
			Key,
			(e: {
				parent: unknown;
				candidate: Record<
					string,
					{ proofs: string; toLocal?: { script: string } }
				> | null;
			}) => void
		][] = [
			[
				'plain evidence that is not null',
				'plain',
				(e): void => {
					e.parent = { local: { proofs: 'aa' }, remote: { proofs: 'aa' } };
				}
			],
			[
				'uppercase proofs',
				'plain',
				(e): void => {
					e.candidate!.local.proofs = e.candidate!.local.proofs.toUpperCase();
				}
			],
			[
				'an invalid leaf',
				'plain',
				(e): void => {
					e.candidate!.local.toLocal = { script: 'zz' };
				}
			]
		];
		for (const [what, key, change] of evidenceCases)
			it(`A36. refuses evidence with ${what} with "${T.evidence}"`, async () => {
				const { text } = await guarded(key, (p) => {
					const h = p.hosts[0];
					h.verifyExits = (ctx, views): unknown => {
						const e = stubExitEvidence(h, ctx, views) as never;
						change(e);
						return e;
					};
				});
				expect(text).to.equal(T.evidence);
			});

		const receiptCases: [
			string,
			(r: Record<string, unknown> & IConversionExitReceipt) => void
		][] = [
			[
				'another channel id',
				(r): void => {
					r.channelId = 'ab'.repeat(32);
				}
			],
			[
				'another final digest',
				(r): void => {
					r.finalDigest = 'ab'.repeat(32);
				}
			],
			[
				'another state number',
				(r): void => {
					r.stateNumber = String(BigInt(r.stateNumber) + 1n);
				}
			],
			[
				'another owned output index',
				(r): void => {
					const rec = r.candidate.localRecovery as {
						ownedOutputIndex?: number | null;
					};
					rec.ownedOutputIndex = (rec.ownedOutputIndex ?? 0) + 1;
				}
			]
		];
		for (const [what, change] of receiptCases)
			it(`A37. refuses a receipt with ${what} with "${T.receipt}"`, async () => {
				const { text } = await guarded(
					'plain',
					(p) => {
						const h = p.hosts[0];
						h.retainExits = (ctx, views, exact): unknown => {
							const r = stubExitReceipt(h, ctx, views, exact) as never;
							change(r);
							return r;
						};
					},
					0,
					true
				);
				expect(text).to.equal(T.receipt);
			});

		// Since #2151 Step 4c1 a tx_signatures in securing is no longer
		// unexpected at both sides (section 2): the two A38 cases after the
		// loop pin it by role.
		const unexpected: [string, (p: IConversionPair) => [number, Buffer]][] = [
			[
				'tx_remove_input',
				(p): [number, Buffer] => [
					MessageType.TX_REMOVE_INPUT,
					encodeTxRemoveInputMessage({ channelId: p.channelId, serialId: 1n })
				]
			],
			[
				'tx_init_rbf',
				(p): [number, Buffer] => [
					MessageType.TX_INIT_RBF,
					encodeTxInitRbfMessage({
						channelId: p.channelId,
						locktime: PAIR_HEIGHT,
						feerate: 2000
					} as never)
				]
			],
			[
				'a phase 2 frame',
				(p): [number, Buffer] => [
					BEIGNET_CUSTOM_MESSAGE_TYPE,
					encodeCustomMessage(
						BeignetCustomSubtype.ASSET_SPLICE,
						rawFrame({
							phase: 2,
							attempt: Buffer.from(
								lastRecord(p.stores[0], p.id).attempt,
								'hex'
							),
							digest: sha256(Buffer.from('h')),
							total: 1,
							offset: 0,
							bytes: Buffer.from('h')
						})
					)
				]
			]
		];
		for (const [what, make] of unexpected)
			it(`A38. aborts with UNEXPECTED on ${what} in securing`, async () => {
				const p = await shared('plain');
				const at = await toPhase(p, 'P5', 0);
				const [type, payload] = make(p);
				if (type === BEIGNET_CUSTOM_MESSAGE_TYPE) {
					const { subtype, frame } = customPayload(payload);
					p.managers[0].handleAssetOpenFrame(p.nodeIds[1], subtype, frame);
				} else p.managers[0].handleMessage(p.nodeIds[1], type, payload);
				await p.settle();
				expect(abandoned(p, 0)).to.deep.equal([R.unexpected]);
				await at.release();
			});

		/** A tx_signatures for `txid` (internal order) that nobody signed. */
		const txSignatures = (p: IConversionPair, txid: Buffer): Buffer =>
			encodeTxSignaturesMessage({
				channelId: p.channelId,
				txid,
				witnesses: []
			} as never);

		it('A38. a peer tx_signatures at the giver in securing fails with "Asset conversion taker signed its funding first" (4c1 section 2)', async () => {
			const p = await shared('plain');
			const at = await toPhase(p, 'P5', 0);
			// The default terms' giver is the opener.
			const G = p.opener;
			p.managers[G].handleMessage(
				p.nodeIds[1 - G],
				MessageType.TX_SIGNATURES,
				txSignatures(p, randomBytes(32))
			);
			await p.settle();
			expect(abandoned(p, G)).to.deep.equal([
				'Asset conversion taker signed its funding first'
			]);
			await at.release();
		});

		it('A38. a tx_signatures that does not name the candidate, at the taker in securing, aborts with UNEXPECTED (4c1 section 2)', async () => {
			const p = await shared('plain');
			const at = await toPhase(p, 'P5', 0);
			const K = (1 - p.opener) as 0 | 1;
			p.managers[K].handleMessage(
				p.nodeIds[1 - K],
				MessageType.TX_SIGNATURES,
				txSignatures(p, randomBytes(32))
			);
			await p.settle();
			expect(abandoned(p, K)).to.deep.equal([R.unexpected]);
			await at.release();
		});

		it('A39. counts conversionRoots as asset roots in finalSpliceFeeError, so no Eclair quote exception applies', () => {
			const terms = {
				localIsSpliceInitiator: false,
				localDelta: 0n,
				peerDelta: -10_000n,
				localFeeBudget: 0n,
				feerate: 1000
			};
			const weight = 1000;
			const quote = BigInt(Math.floor(((weight - 2) * terms.feerate) / 1000));
			expect(
				finalSpliceFeeError(quote, weight, terms as never, true),
				'the exception'
			).to.equal(null);
			expect(
				finalSpliceFeeError(
					quote,
					weight,
					{
						...terms,
						conversionRoots: { candidate: Buffer.alloc(32, 1) }
					} as never,
					true
				),
				'a conversion takes none'
			).to.not.equal(null);
		});

		it("A40. refuses a construction turn that differs from the frozen transaction with the construction core's text", async () => {
			const p = await shared('plain');
			const at = await toPhase(p, 'P4', 0);
			const c = conversionEvents(p.stores[0], p.id);
			void c;
			p.managers[1].handleMessage(
				p.nodeIds[0],
				MessageType.TX_ADD_OUTPUT,
				encodeTxAddOutputMessage({
					channelId: p.channelId,
					serialId: 1000n,
					amountSats: 5000n,
					scriptPubkey: Buffer.concat([
						Buffer.from([0x51, 0x20]),
						randomBytes(32)
					])
				})
			);
			await p.settle();
			expect(abandoned(p, 1)).to.deep.equal([
				'Unexpected asset splice construction turn or contribution'
			]);
			await at.release();
		});

		it('A40. ends at the terms expiry while signing (parentUnchanged after an await)', async () => {
			const p = await shared('plain');
			const at = await toPhase(p, 'P7a', 0);
			const clock = sinon.useFakeTimers({
				now: 4_000_000_001 * 1000,
				toFake: ['Date']
			});
			try {
				await at.release();
			} finally {
				clock.restore();
			}
			expect(abandoned(p, 0)[0]).to.equal(
				'Asset conversion agreement has expired'
			);
		});

		it('A40. bounds the echo of a tx_abort sent after our commitment_signed at 30 s, not 15 s (V2)', async () => {
			const p = await shared('plain');
			const g = gate();
			const h = p.hosts[0];
			h.retainExits = (): unknown =>
				g.wait.then(() => {
					throw new Error('host refused');
				});
			p.link.drop({ from: 1, name: 'TX_ABORT' });
			const clock = sinon.useFakeTimers({
				now: Date.now(),
				toFake: ['Date', 'setTimeout', 'clearTimeout']
			});
			try {
				agreeOnTerms(p);
				const start = track(
					startConversion(p.managers[0], p.channelId, { reference: REF })
				);
				await p.settle();
				expect(
					h.calls('retainConversionExits'),
					'side 0 retains'
				).to.have.length(1);
				g.open();
				await p.settle();
				expect(abortsFrom(p, 0)).to.include(T.retain);
				await tick(p, clock, 16_000);
				expect(p.recycled[0], 'no disconnect at 15 s').to.deep.equal([]);
				await tick(p, clock, 15_000);
				expect(p.recycled[0].length, 'a disconnect at 30 s').to.be.greaterThan(
					0
				);
				await start.done;
			} finally {
				clock.restore();
			}
		});
	});

	describe('Z3. The echo bound before our commitment_signed', () => {
		it('Z3. bounds the echo of a tx_abort sent before our commitment_signed left at 15 s (V2)', async () => {
			const p = await shared('plain');
			p.hosts[0].verifyExits = (): unknown => {
				throw new Error('host refused');
			};
			p.link.drop({ from: 1, name: 'TX_ABORT' });
			const mark = p.link.sent.length;
			const clock = sinon.useFakeTimers({
				now: Date.now(),
				toFake: ['Date', 'setTimeout', 'clearTimeout']
			});
			try {
				agreeOnTerms(p);
				const start = track(
					startConversion(p.managers[0], p.channelId, { reference: REF })
				);
				await p.settle();
				expect(abortsFrom(p, 0, mark)).to.include(T.verify);
				expect(
					sentNames(p, 0, mark).filter((n) => n === 'COMMITMENT_SIGNED'),
					'our commitment_signed never left'
				).to.deep.equal([]);
				await tick(p, clock, 14_000);
				expect(p.recycled[0], 'no disconnect at 14 s').to.deep.equal([]);
				await tick(p, clock, 2_000);
				expect(p.recycled[0].length, 'a disconnect at 16 s').to.be.greaterThan(
					0
				);
				await start.done;
			} finally {
				clock.restore();
			}
		});
	});

	describe('W2. The fence in one read with the commitment_signed', () => {
		it("W2-burst. retains once per side when the initiator's commitment_signed and fence arrive in one turn, and the acceptor echoes after its conversion-exits", async () => {
			const p = await shared('plain');
			const base = marks(p);
			const I = 0 as const;
			const A = 1 as const;
			p.link.hold(
				(m) =>
					m.from === I &&
					(m.name === 'COMMITMENT_SIGNED' || m.name === 'TX_ABORT')
			);
			let exitsAtEcho = -1;
			p.link.taps.push((m) => {
				if (m.from === A && m.name === 'TX_ABORT')
					exitsAtEcho = conversionKinds(p.stores[A], p.id)
						.slice(base.conversions[A])
						.indexOf('conversion-exits');
			});
			agreeOnTerms(p);
			const start = track(
				startConversion(p.managers[I], p.channelId, { reference: REF })
			);
			await p.settle();
			expect(
				p.link.held.map((m) => m.name),
				'held in order'
			).to.deep.equal(['COMMITMENT_SIGNED', 'TX_ABORT']);
			p.link.clearRules();
			p.link.burst(
				(m) =>
					m.from === I &&
					(m.name === 'COMMITMENT_SIGNED' || m.name === 'TX_ABORT')
			);
			p.link.release();
			await p.settle();
			await start.done;
			for (const i of [0, 1] as const) {
				expect(
					p.hosts[i].calls('retainConversionExits'),
					'side ' + i + ' retained once'
				).to.have.length(1);
				expectEnded(p, i, base, true, FENCE);
			}
			expect(exitsAtEcho, 'the echo after conversion-exits').to.equal(0);
		});

		it("W2-burst 2. queues the acceptor's tx_abort that arrives with its commitment_signed behind the initiator's retain, and ends both without a disconnect", async () => {
			const p = await fresh('plain');
			const base = marks(p);
			const A = 1 as const;
			// The acceptor's host refuses its retain after the acceptor's own
			// commitment_signed left, so its tx_abort follows that message.
			p.hosts[A].retainExits = (): unknown =>
				Promise.reject(new Error('test: acceptor refuses its retain'));
			const pair = (m: { from: number; name: string }): boolean =>
				m.from === A &&
				(m.name === 'COMMITMENT_SIGNED' || m.name === 'TX_ABORT');
			p.link.hold(pair);
			agreeOnTerms(p);
			const start = track(
				startConversion(p.managers[0], p.channelId, { reference: REF })
			);
			await p.settle();
			expect(
				p.link.held.map((m) => m.name),
				'held in order'
			).to.deep.equal(['COMMITMENT_SIGNED', 'TX_ABORT']);
			p.link.clearRules();
			p.link.burst(pair);
			p.link.release();
			await p.settle();
			await start.done;
			expect(abortsFrom(p, 0), "the initiator's fence").to.deep.equal([FENCE]);
			expect(abandoned(p, 0), 'side 0').to.deep.equal([FENCE]);
			expect(abandoned(p, 1), 'side 1').to.deep.equal([T.retain]);
			expect(
				conversionKinds(p.stores[0], p.id).slice(base.conversions[0]),
				'the initiator retained, then dropped'
			).to.deep.equal(endedKinds(p, 0));
			expect(
				conversionKinds(p.stores[1], p.id).slice(base.conversions[1]),
				'the acceptor retained nothing'
			).to.deep.equal([]);
			expect(p.recycled[0], 'no disconnect').to.deep.equal([]);
			expect(p.recycled[1], 'no disconnect').to.deep.equal([]);
		});
	});
});
