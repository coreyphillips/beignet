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
 * Part 2 of 4: a declining host member, the plan's shape, off by
 * one, the withdrawal receipts and the fence text (A12 to A16).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { buildAssetSpliceCommitment } from '../../src/lightning/channel/final-opening-commitment';
import { ASSET_SPLICE_RECOVERY_TYPE_HEX } from '../../src/lightning/features/asset-opening';
import { branchCommitmentType } from '../../src/lightning/storage/final-conversion-exits';
import { attemptEvents, attemptRowCount } from './helpers/conversion-attempts';
import {
	abandoned,
	agreeOnTerms,
	FENCE,
	never,
	openingRecordOf,
	roleOf,
	STUB_WITHDRAWAL_SATS,
	startConversion,
	storeTerms,
	stubExitEvidence,
	stubExitReceipt,
	stubFinalize,
	tick,
	track,
	type IConversionPair
} from './helpers/conversion-managers';
import type { IConversionExitReceipt } from './helpers/conversion-modules';
import {
	abortsFrom,
	capture,
	conversionKinds,
	filesContaining,
	flipFrameDigest,
	marks,
	OLD_FENCE,
	SRC_DIR
} from './helpers/conversion-signing';
import {
	exitPairs,
	HOST_BOUND_MS,
	type Key,
	quiet,
	R,
	REF,
	run,
	sentNames,
	T
} from './helpers/conversion-exits-suite';

describe('Asset conversion signs both exits up to the 4b fence (#2151 step 4b, section 13, the exits file)', function () {
	this.timeout(240000);
	const { pairs, shared } = exitPairs();

	describe('A host member declines (A12)', () => {
		type Member =
			| 'consent'
			| 'authorize'
			| 'finalize'
			| 'signExits'
			| 'verifyExits'
			| 'retainExits';
		const MEMBERS: [Member, string, unknown][] = [
			['consent', T.consent, Buffer.alloc(63, 1)],
			['authorize', T.authorize, Buffer.alloc(0)],
			['finalize', T.finalize, null],
			['signExits', T.sign, Buffer.alloc(0)],
			['verifyExits', T.verify, null],
			['retainExits', T.retain, null]
		];
		for (const [member, text, wrong] of MEMBERS)
			for (const how of ['a throw', 'a wrong shape', 'no answer'] as const)
				for (const side of [0, 1] as const)
					it(`A12. ends with "${text}" when side ${side}'s ${member} gives ${how}, with no conversion-exits`, async () => {
						const p = await shared('plain');
						const base = marks(p);
						const clock =
							how === 'no answer'
								? sinon.useFakeTimers({
										now: Date.now(),
										toFake: ['Date', 'setTimeout', 'clearTimeout']
								  })
								: undefined;
						const answer = (): unknown => {
							if (how === 'a throw') throw new Error('host refused');
							if (how === 'a wrong shape') return wrong;
							return never();
						};
						(p.hosts[side] as unknown as Record<Member, () => unknown>)[
							member
						] = answer;
						const mark = p.link.sent.length;
						agreeOnTerms(p);
						const start = track(
							startConversion(p.managers[0], p.channelId, { reference: REF })
						);
						await p.settle();
						if (clock) {
							await tick(p, clock, HOST_BOUND_MS + 1000);
							await tick(p, clock, HOST_BOUND_MS + 1000);
							clock.restore();
						}
						await start.done;
						expect(
							p.hosts[side].calls(
								member === 'signExits'
									? 'signConversionExits'
									: member === 'verifyExits'
									? 'verifyConversionExits'
									: member === 'retainExits'
									? 'retainConversionExits'
									: member
							),
							'the member was called'
						).to.have.length(1);
						expect(abortsFrom(p, side, mark), 'on the wire').to.include(text);
						expect(abandoned(p, side), 'in abandon').to.deep.equal([text]);
						// The declining side retains nothing. Its peer retains exactly
						// when the side failed after the peer accepted the side's
						// commitment_signed: at its retain (section 1, step 8), then
						// drops at the end (7.1).
						const peerRetains = member === 'retainExits';
						for (const i of [0, 1] as const) {
							const retains = i !== side && peerRetains;
							expect(
								conversionKinds(p.stores[i], p.id).slice(base.conversions[i]),
								'side ' + i + ' no conversion-exits'
							).to.deep.equal(
								retains ? ['conversion-exits', 'conversion-dropped'] : []
							);
							if (i !== side)
								expect(
									p.hosts[i].calls('retainConversionExits').length > 0,
									'side ' + i + ' retain call'
								).to.equal(retains);
							expect(
								attemptEvents(p.stores[i], p.id)
									.slice(base.attempts[i])
									.map((e) => e.kind),
								'side ' + i + ' withdrawn'
							).to.deep.equal(['conversion-attempt', 'conversion-withdrawn']);
						}
						expect(quiet(p)).to.deep.equal([false, false]);
					});
	});

	describe("The plan's shape (A13)", () => {
		for (const missing of ['consent', 'authorize', 'finalize'] as const)
			it(`A13. fails with PREPARE before the record when the plan lacks ${missing}, with no layout_ack`, async () => {
				const p = await shared('plain');
				const base = p.stores.map((st) => attemptRowCount(st, p.id));
				const h = p.hosts[0];
				h.prepare = (ctx, proposals, bitcoin, layoutDigest): unknown => {
					const plan = h.planFor(
						ctx,
						proposals,
						bitcoin,
						layoutDigest
					) as unknown as Record<string, unknown>;
					delete plan[missing];
					return plan;
				};
				const mark = p.link.sent.length;
				await run(p, 0);
				expect(abandoned(p, 0), 'side 0').to.deep.equal([R.prepare]);
				expect(attemptRowCount(p.stores[0], p.id), 'no record').to.equal(
					base[0]
				);
				expect(sentNames(p, 0, mark), 'no layout_ack').to.not.include(
					'asset_splice:4'
				);
			});
	});

	describe('Off by one (A14)', () => {
		/** Side 0 initiates; `setup` breaks one thing; the side named ends with `text`. */
		async function offByOne(
			key: Key,
			side: 0 | 1,
			text: string,
			setup: (p: IConversionPair, mark: number) => void,
			middle?: (p: IConversionPair) => Promise<void>
		): Promise<void> {
			const p = await shared(key);
			const base = marks(p);
			const mark = p.link.sent.length;
			setup(p, mark);
			agreeOnTerms(p);
			const start = track(
				startConversion(p.managers[0], p.channelId, { reference: REF })
			);
			await p.settle();
			if (middle) await middle(p);
			await start.done;
			expect(abandoned(p, side), 'side ' + side).to.deep.equal([text]);
			expect(abortsFrom(p, side, mark).length, 'on the wire').to.be.greaterThan(
				0
			);
			// The refusing side retains nothing. Its peer retains exactly when
			// the side failed after the peer accepted its commitment_signed:
			// at the receipt checks (section 1, step 8); it then drops (7.1).
			const peerRetains = text === T.receipt || text === T.withdrawal;
			for (const i of [0, 1] as const) {
				const retains = i !== side && peerRetains;
				expect(
					conversionKinds(p.stores[i], p.id).slice(base.conversions[i]),
					'side ' + i + ' no conversion-exits'
				).to.deep.equal(
					retains ? ['conversion-exits', 'conversion-dropped'] : []
				);
				if (i !== side)
					expect(
						p.hosts[i].calls('retainConversionExits').length > 0,
						'side ' + i + ' retain call'
					).to.equal(retains);
				expect(
					attemptEvents(p.stores[i], p.id)
						.slice(base.attempts[i])
						.map((e) => e.kind)
				).to.deep.equal(['conversion-attempt', 'conversion-withdrawn']);
			}
		}

		it('A14. refuses a finalize output 1 sat lower', async () => {
			await offByOne('plain', 0, T.frozen, (p) => {
				p.hosts[0].finalize = (facts): unknown =>
					stubFinalize({
						...facts,
						description: {
							...facts.description,
							outputs: facts.description.outputs.map((o) =>
								o.kind === 'funding' ? o : { ...o, valueSats: o.valueSats - 1n }
							)
						}
					});
			});
		});

		for (const [name, phase, text] of [
			['final_ack', 'asset_splice:5', T.finalAck],
			['checkpoint', 'asset_splice:6', T.checkpoint]
		] as const)
			it(`A14. refuses the peer's ${name} one bit off`, async () => {
				await offByOne(
					'plain',
					0,
					text,
					(p) => p.link.hold({ from: 1, name: phase }),
					async (p) => {
						for (const m of p.link.held) m.payload = flipFrameDigest(m);
						p.link.clearRules();
						p.link.release();
						await p.settle();
					}
				);
			});

		it("A14. refuses the receipt's candidate localBalanceMsat 1 msat off", async () => {
			await offByOne('plain', 0, T.receipt, (p) => {
				const h = p.hosts[0];
				h.retainExits = (ctx, views, exact): unknown => {
					const r = stubExitReceipt(h, ctx, views, exact);
					const rec = r.candidate.localRecovery as { localBalanceMsat: string };
					rec.localBalanceMsat = String(BigInt(rec.localBalanceMsat) + 1n);
					return r;
				};
			});
		});

		it('A14. refuses a receipt commitment rebuilt at a balance 1 sat higher', async () => {
			await offByOne('plain', 0, T.receipt, (p) => {
				const h = p.hosts[0];
				h.retainExits = (ctx, views, exact): unknown => {
					const shifted = {
						...views,
						candidate: {
							...views.candidate,
							remote: {
								...views.candidate.remote,
								localBalanceMsat:
									views.candidate.remote.localBalanceMsat + 1000n,
								remoteBalanceMsat:
									views.candidate.remote.remoteBalanceMsat - 1000n
							}
						}
					} as typeof views;
					const record = openingRecordOf(h.store(), ctx.channelId);
					const leaves = stubExitEvidence(h, ctx, views).candidate!.remote;
					const leaf = (l?: {
						script: string;
						leafVersion?: number;
					}): { script: Buffer; leafVersion?: number } | undefined =>
						l && {
							script: Buffer.from(l.script, 'hex'),
							leafVersion: l.leafVersion
						};
					const b = shifted.candidate as Extract<
						typeof shifted.candidate,
						{ type: 'asset' }
					>;
					const rebuilt = buildAssetSpliceCommitment(
						record.candidate as never,
						views.terms,
						'remote',
						Buffer.from(b.remote.point),
						BigInt(ctx.parent.stateNumber),
						{
							localBalanceMsat: b.remote.localBalanceMsat,
							remoteBalanceMsat: b.remote.remoteBalanceMsat
						},
						[],
						b.funding,
						Buffer.alloc(0),
						{
							fundingRoot: b.fundingRoot,
							toLocal: leaf(leaves.toLocal),
							toRemote: leaf(leaves.toRemote)
						},
						branchCommitmentType(ASSET_SPLICE_RECOVERY_TYPE_HEX, undefined)
					).tx;
					return stubExitReceipt(h, ctx, shifted, {
						...exact,
						candidate: { ...exact.candidate, remote: rebuilt }
					});
				};
			});
		});

		const withdrawalCases: [string, (r: IConversionExitReceipt) => void][] = [
			[
				'1 unit off',
				(r): void => {
					const w = r.withdrawals[0] as { units: string };
					w.units = String(BigInt(w.units) - 1n);
				}
			],
			[
				'at the wrong output index',
				(r): void => {
					(r.withdrawals[0] as { outputIndex: number }).outputIndex += 1;
				}
			],
			[
				'missing',
				(r): unknown =>
					(r as unknown as { withdrawals: unknown[] }).withdrawals.pop()
			],
			[
				'extra',
				(r): unknown =>
					(r as unknown as { withdrawals: unknown[] }).withdrawals.push({
						...r.withdrawals[0]
					})
			],
			[
				'with an empty proof',
				(r): void => {
					(r.withdrawals[0] as { proof: string }).proof = '';
				}
			]
		];
		for (const [what, change] of withdrawalCases)
			it(`A14. refuses, to bitcoin, a withdrawal receipt ${what}`, async () => {
				// The buyer is the giver, the opener of the asset pair's opening.
				const p0 = await pairs.asset1();
				const buyer = (roleOf(p0.stores[0], p0.id) === 'opener' ? 0 : 1) as
					| 0
					| 1;
				await offByOne('asset1', buyer, T.withdrawal, (p) => {
					const h = p.hosts[buyer];
					h.retainExits = (ctx, views, exact): unknown => {
						const r = stubExitReceipt(h, ctx, views, exact);
						change(r);
						return r;
					};
				});
			});

		it('A14. refuses, to bitcoin, parent evidence with one proof byte changed', async () => {
			await offByOne('asset1', 0, T.parentProofs, (p) => {
				const h = p.hosts[0];
				h.verifyExits = (ctx, views): unknown => {
					const e = stubExitEvidence(h, ctx, views);
					const proofs = e.parent!.local.proofs;
					e.parent!.local.proofs =
						(proofs[0] === '0' ? '1' : '0') + proofs.slice(1);
					return e;
				};
			});
		});

		it("A14. refuses the peer's commitment_signed with one partial-signature byte changed", async () => {
			const p = await shared('plain');
			const base = marks(p);
			p.link.hold({ from: 1, name: 'COMMITMENT_SIGNED' });
			const start = await run(p, 0);
			void start;
			expect(p.link.held, 'the peer commitment_signed waits').to.have.length(1);
			const m = p.link.held[0];
			const payload = Buffer.from(m.payload);
			payload[payload.length - 10] ^= 1;
			m.payload = payload;
			p.link.clearRules();
			p.link.release();
			await p.settle();
			const told = abandoned(p, 0);
			expect(told, 'side 0 ends').to.have.length(1);
			expect(told[0]).to.not.equal(FENCE);
			// Side 0 retains nothing. Side 1 took side 0's commitment_signed
			// before the abort and retained (section 1, step 8), then drops.
			for (const i of [0, 1] as const)
				expect(
					conversionKinds(p.stores[i], p.id).slice(base.conversions[i]),
					'side ' + i
				).to.deep.equal(
					i === 1 ? ['conversion-exits', 'conversion-dropped'] : []
				);
			expect(
				p.hosts[1].calls('retainConversionExits'),
				'side 1 retain call'
			).to.have.length(1);
		});
	});

	describe('Withdrawal receipts (A15)', () => {
		it('A15. returns, to bitcoin, one receipt per withdrawal the buyer owns and none for the seller, and pins views.withdrawals', async () => {
			const p = await shared('asset1');
			const c = capture(p);
			await run(p, 0);
			const buyer = (roleOf(p.stores[0], p.id) === 'opener' ? 0 : 1) as 0 | 1;
			const seller = (1 - buyer) as 0 | 1;
			for (const i of [0, 1] as const) {
				const views = c.views[i];
				expect(views, 'side ' + i + ' signed').to.not.equal(undefined);
				const frozen = Transaction.fromBuffer(c.fundings[i]!.transaction);
				const terms = storeTerms(p.stores[i], p.id);
				const issuance = terms.units.issuances[0];
				const withdrawal = frozen.outs.findIndex(
					(o) => o.value === Number(STUB_WITHDRAWAL_SATS)
				);
				expect(
					views!.withdrawals!.map((w) => ({
						assetId: w.assetId,
						outputIndex: w.outputIndex,
						owner: w.owner
					})),
					'side ' + i
				).to.deep.equal(
					views!.withdrawals!.map(() => ({
						assetId: issuance.assetId,
						outputIndex: withdrawal,
						owner: i === buyer ? 'local' : 'remote'
					}))
				);
				expect(
					views!.withdrawals!.reduce((a, w) => a + w.units, 0n),
					'every unit'
				).to.equal(BigInt(issuance.amount));
			}
			expect(c.receipts[buyer]!.withdrawals.length).to.equal(
				c.views[buyer]!.withdrawals!.length
			);
			expect(c.receipts[seller]!.withdrawals).to.deep.equal([]);
		});
	});

	describe('The fence text (A16)', () => {
		it('A16. sends the 4b fence, and no file under src/ has the old text', async () => {
			const p = await shared('plain');
			const mark = p.link.sent.length;
			await run(p, 0);
			expect(abortsFrom(p, 0, mark)).to.deep.equal([FENCE]);
			expect(filesContaining(SRC_DIR, OLD_FENCE)).to.deep.equal([]);
		});
	});
});
