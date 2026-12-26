/**
 * #2365: one reserve rule for a conversion. Every asset update round holds
 * both sides at their channel reserve, the opener after its commitment fee
 * and anchors (`applyAssetChanges`). A conversion's start, its layout's
 * check 12 and its adoption now hold the same rule, through one function,
 * so a channel that the asset era would refuse every round on is refused at
 * the start, before anything is signed or funded, instead of being funded
 * and then refused at the adoption (or adopted and then frozen).
 *
 * The plain pairs are the fixture's (140 000 sat, dust 354 at both sides,
 * 253 sat/kw), with the acceptor's contribution set (`acceptorSats`): 0 for
 * a fresh channel whose acceptor contributed nothing, as every live plain
 * final opening has. Each start is run from both sides.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as reserves from '../../src/lightning/channel/final-commitment-reserve';
import {
	finalFunderCostMsat,
	finalFundingReserveSats
} from '../../src/lightning/channel/final-commitment-reserve';
import { applyAssetChanges } from '../../src/lightning/channel/asset-splice-update-ledger';
import { Transaction } from 'bitcoinjs-lib';
import * as branchReaders from '../../src/lightning/storage/final-branch-readers';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	FIT_TERMS,
	plainTypePair,
	scratch
} from './helpers/channel-type-pairs';
import { typed } from './helpers/channel-type-record';
import {
	fundingPair,
	kindsOf,
	REF,
	startFunding
} from './helpers/conversion-funding';
import { adoptBoth, lockRunOf } from './helpers/conversion-lock';
import {
	abandoned,
	agreeOnTerms,
	conversionPair,
	startConversion,
	type IConversionPair
} from './helpers/conversion-managers';
import { plainUpdates } from './helpers/final-plain-wire';

/** The start's refusal (#2365). */
const BELOW_RESERVE =
	'Asset conversion requires both sides at their channel reserve';
/** The shared rule's own text, as the layout and every asset update round give it. */
const SPLICE_RESERVE =
	'Splice breaches the channel reserve or commitment fee budget';

/** The plain pairs' terms and capacity. */
const POLICY = {
	localDustLimitSatoshis: 354,
	remoteDustLimitSatoshis: 354,
	commitmentFeeratePerKw: 253
};
const CAPACITY = 140_000n;
const RESERVE_MSAT = finalFundingReserveSats(CAPACITY, POLICY, true) * 1000n;
const COST_MSAT = finalFunderCostMsat(POLICY, []);

const SIDES = [
	{ label: 'the opener starts', I: 0 as const },
	{ label: 'the acceptor starts', I: 1 as const }
];

/** How a start ends: 'started' once the terms are sent, else its text. */
const startOutcome = (p: IConversionPair, I: 0 | 1): Promise<string> =>
	startConversion(p.managers[I], p.channelId, { reference: REF }).then(
		(): string => 'started',
		(e: unknown): string => (e instanceof Error ? e.message : String(e))
	);

/** Nothing of a conversion at either side: no host call, no record, no broadcast. */
function untouched(p: IConversionPair): void {
	expect(
		p.hostLog.map((c) => c.name),
		'host calls'
	).to.deep.equal([]);
	expect(p.broadcasts, 'broadcasts').to.deep.equal([[], []]);
	for (const i of [0, 1] as const)
		expect(kindsOf(p, i), 'side ' + i + ' records').to.deep.equal([]);
}

describe('One reserve rule for a conversion (#2365)', function () {
	this.timeout(240000);
	const s = scratch('conversion-reserves-');
	afterEach(() => {
		sinon.restore();
		s.release();
	});

	describe('the shared rule', () => {
		const check = (
			opener: bigint,
			acceptor: bigint,
			localIsOpener: boolean
		): string | undefined => {
			try {
				reserves.validateBothFinalReserves(
					CAPACITY,
					POLICY,
					localIsOpener
						? { localBalanceMsat: opener, remoteBalanceMsat: acceptor }
						: { localBalanceMsat: acceptor, remoteBalanceMsat: opener },
					[],
					localIsOpener
				);
				return undefined;
			} catch (e) {
				return (e as Error).message;
			}
		};
		for (const localIsOpener of [true, false])
			it(
				'holds both sides at their reserve, the opener after its fee and anchors, ' +
					(localIsOpener ? 'read by the opener' : 'read by the acceptor'),
				() => {
					const floor = RESERVE_MSAT + COST_MSAT;
					expect(check(floor, RESERVE_MSAT, localIsOpener)).to.equal(undefined);
					expect(check(floor - 1n, RESERVE_MSAT, localIsOpener)).to.equal(
						SPLICE_RESERVE
					);
					expect(check(floor, RESERVE_MSAT - 1n, localIsOpener)).to.equal(
						SPLICE_RESERVE
					);
					expect(check(floor, 0n, localIsOpener)).to.equal(SPLICE_RESERVE);
					// Between the reserve and the reserve plus the fee.
					expect(
						check(RESERVE_MSAT + COST_MSAT / 2n, RESERVE_MSAT, localIsOpener)
					).to.equal(SPLICE_RESERVE);
				}
			);

		it('holds an asset update round to it: the opener after its fee, the acceptor at its bare reserve', () => {
			const funding = new Transaction();
			funding.addInput(Buffer.alloc(32, 1), 0);
			funding.addOutput(Buffer.from('5120' + '11'.repeat(32), 'hex'), 140_000);
			const limit = {
				htlcMinimumMsat: '1000',
				maxHtlcValueInFlightMsat: '18446744073709551615',
				maxAcceptedHtlcs: 83,
				channelReserveSats: '1400'
			};
			const round = (local: bigint, isInitiator: boolean): string => {
				try {
					applyAssetChanges(
						[{ kind: 'fee', feeratePerKw: 253 }],
						undefined,
						[
							{
								minimumDepth: 3,
								funding: {
									fundingTxHex: funding.toHex(),
									fundingOutputIndex: 0
								},
								root: '',
								proofs: '',
								localBalanceMsat: local,
								remoteBalanceMsat: CAPACITY * 1000n - local
							}
						] as never,
						{ isInitiator } as never,
						{ ...POLICY } as never,
						{ local: limit, remote: limit } as never,
						100
					);
					return 'admitted';
				} catch (e) {
					return (e as Error).message;
				}
			};
			const floor = RESERVE_MSAT + COST_MSAT;
			expect(round(floor, true), 'the opener at its floor').to.equal(
				'admitted'
			);
			expect(round(floor - 1n, true), 'the opener below it').to.equal(
				SPLICE_RESERVE
			);
			expect(
				round(RESERVE_MSAT, false),
				'the acceptor at its reserve'
			).to.equal('admitted');
			expect(round(RESERVE_MSAT - 1n, false), 'the acceptor below it').to.equal(
				SPLICE_RESERVE
			);
		});

		it('is the one function the start, the layout, the adoption and every asset update round call', async () => {
			// The first frame under src/ that is not the rule's own module.
			const callers = new Set<string>();
			const real = reserves.validateBothFinalReserves;
			sinon
				.stub(reserves, 'validateBothFinalReserves')
				.callsFake((...args: Parameters<typeof real>): void => {
					const frame = (new Error().stack ?? '')
						.split('\n')
						.find(
							(line) =>
								line.includes('/src/lightning/') &&
								!line.includes('final-commitment-reserve')
						);
					const file = /\/src\/lightning\/([^:]+\.ts)/.exec(frame ?? '');
					if (file) callers.add(file[1]);
					return real(...args);
				});
			// The start, the layout and the adoption: a conversion to adoption.
			const p = plainTypePair(s, 0, 6, { ...FIT_TERMS, acceptorSats: 0 });
			const pay = plainUpdates(p.stores, p.sides, p.id);
			pay.add();
			pay.fulfill();
			const c = await fundingPair(s, 'plain', {
				existing: {
					id: p.id,
					stores: p.stores,
					roots: p.sides.map((side) => side.root),
					nodeIds: [p.sides[0].binding.nodeId, p.sides[1].binding.nodeId]
				}
			});
			await startFunding(c, 0);
			await adoptBoth(await lockRunOf(c));
			// An asset update round.
			const funding = new Transaction();
			funding.addInput(Buffer.alloc(32, 1), 0);
			funding.addOutput(Buffer.from('5120' + '11'.repeat(32), 'hex'), 140_000);
			const limit = {
				htlcMinimumMsat: '1000',
				maxHtlcValueInFlightMsat: '18446744073709551615',
				maxAcceptedHtlcs: 83,
				channelReserveSats: '1400'
			};
			applyAssetChanges(
				[{ kind: 'fee', feeratePerKw: 253 }],
				undefined,
				[
					{
						minimumDepth: 3,
						funding: { fundingTxHex: funding.toHex(), fundingOutputIndex: 0 },
						root: '',
						proofs: '',
						localBalanceMsat: 70_000_000n,
						remoteBalanceMsat: 70_000_000n
					}
				] as never,
				{ isInitiator: true } as never,
				{ ...POLICY } as never,
				{ local: limit, remote: limit } as never,
				100
			);
			expect([...callers].sort()).to.deep.equal([
				'channel/asset-conversion-layout.ts',
				'channel/asset-conversion-transport.ts',
				'channel/asset-splice-update-ledger.ts',
				'storage/final-channel-type.ts'
			]);
		});
	});

	for (const { label, I } of SIDES) {
		it(`starts with the acceptor exactly at its reserve (${label})`, async () => {
			const p = await conversionPair(s, 'plain', {
				terms: { ...FIT_TERMS, acceptorSats: Number(RESERVE_MSAT / 1000n) }
			});
			agreeOnTerms(p);
			expect(await startOutcome(p, I)).to.equal('started');
		});

		it(`starts with the opener at its reserve and the fee, to the sat (${label})`, async () => {
			const openerSats = (RESERVE_MSAT + COST_MSAT + 999n) / 1000n;
			const p = await conversionPair(s, 'plain', {
				terms: {
					...FIT_TERMS,
					acceptorSats: Number(CAPACITY - openerSats)
				}
			});
			agreeOnTerms(p, { giver: 'acceptor' });
			expect(await startOutcome(p, I)).to.equal('started');
		});

		it(`refuses at the start a fresh plain channel whose acceptor holds nothing, before anything is signed or funded (${label})`, async () => {
			const p = await conversionPair(s, 'plain', {
				terms: { ...FIT_TERMS, acceptorSats: 0 }
			});
			agreeOnTerms(p);
			expect(await startOutcome(p, I)).to.equal(BELOW_RESERVE);
			await p.settle();
			untouched(p);
		});

		// The candidate's capacity: the opener's 60 000 sat contribution raises
		// the acceptor's reserve from 1400 to 2000 sat, its balance unchanged.
		const RAISED = CAPACITY + 60_000n;
		const RAISED_RESERVE = finalFundingReserveSats(RAISED, POLICY, true);

		it(`refuses at the start terms whose contribution raises the acceptor's reserve past it, before any host verifies them (${label})`, async () => {
			const p = await conversionPair(s, 'plain', {
				terms: { ...FIT_TERMS, acceptorSats: Number(RESERVE_MSAT / 1000n) }
			});
			agreeOnTerms(p, { contributions: { opener: '60000', acceptor: '0' } });
			expect(await startOutcome(p, I)).to.equal(BELOW_RESERVE);
			await p.settle();
			expect(
				p.hostLog.map((c) => c.side + ':' + c.name),
				'host calls'
			).to.deep.equal([I + ':conversionTerms']);
			expect(p.broadcasts, 'broadcasts').to.deep.equal([[], []]);
			for (const i of [0, 1] as const)
				expect(kindsOf(p, i), 'side ' + i + ' records').to.deep.equal([]);
		});

		it(`starts with terms that keep the acceptor at its reserve on the raised capacity (${label})`, async () => {
			const p = await conversionPair(s, 'plain', {
				terms: { ...FIT_TERMS, acceptorSats: Number(RAISED_RESERVE) }
			});
			agreeOnTerms(p, { contributions: { opener: '60000', acceptor: '0' } });
			expect(await startOutcome(p, I)).to.equal('started');
		});

		it(`converts and adopts once a payment puts the acceptor at its reserve (${label})`, async () => {
			const p = plainTypePair(s, 0, 6, { ...FIT_TERMS, acceptorSats: 0 });
			// 8000 sat to the acceptor, above its 1400 sat reserve.
			const pay = plainUpdates(p.stores, p.sides, p.id);
			pay.add();
			pay.fulfill();
			const c = await fundingPair(s, 'plain', {
				existing: {
					id: p.id,
					stores: p.stores,
					roots: p.sides.map((side) => side.root),
					nodeIds: [p.sides[0].binding.nodeId, p.sides[1].binding.nodeId]
				}
			});
			await startFunding(c, I);
			for (const i of [0, 1] as const)
				expect(kindsOf(c, i), 'side ' + i).to.include('conversion-released');
			await adoptBoth(await lockRunOf(c));
			for (const i of [0, 1] as const)
				expect(
					typed(c.stores[i]).loadFinalChannelType(c.id)!.type,
					'side ' + i + ' type'
				).to.equal('asset');
		});

		it(`refuses at the start an opener between its reserve and its reserve plus the fee, which would be adopted and then frozen (${label})`, async () => {
			// The opener takes, with no output of its own: the old layout held
			// it to nothing and the old adoption to its bare reserve, so the
			// channel was adopted and every asset round then refused.
			const openerSats = (RESERVE_MSAT + COST_MSAT / 2n) / 1000n;
			const p = await conversionPair(s, 'plain', {
				terms: {
					...FIT_TERMS,
					acceptorSats: Number(CAPACITY - openerSats)
				}
			});
			agreeOnTerms(p, { giver: 'acceptor' });
			expect(await startOutcome(p, I)).to.equal(BELOW_RESERVE);
			await p.settle();
			untouched(p);
		});

		it(`refuses at the start a conversion to bitcoin whose taker is below its reserve (${label})`, async () => {
			const p = await conversionPair(s, 'asset');
			agreeOnTerms(p);
			// The asset fixtures hold both sides above the reserve, and the asset
			// era keeps them there, so the parent reader's answer is lowered to
			// stand for a parent whose acceptor holds less than its reserve (an
			// asset opening it contributed little to, or a splice that raised
			// the capacity).
			const real = branchReaders.finalBranchReaders;
			sinon
				.stub(branchReaders, 'finalBranchReaders')
				.callsFake((storage: Parameters<typeof real>[0]) => {
					const r = real(storage);
					if (!r) return r;
					return {
						...r,
						assetConversionParent: (
							id: string,
							digest?: string
						): ReturnType<typeof r.assetConversionParent> => {
							const parent = r.assetConversionParent(id, digest);
							const { terms } = (
								storage as SqliteStorage
							).loadFinalOpeningSession(id)!;
							const below =
								finalFundingReserveSats(
									parent.parentValueSats,
									terms,
									!parent.opener
								) *
									1000n -
								1n;
							return parent.opener
								? { ...parent, remoteBalanceMsat: below }
								: { ...parent, localBalanceMsat: below };
						}
					};
				});
			expect(await startOutcome(p, I)).to.equal(BELOW_RESERVE);
			await p.settle();
			untouched(p);
		});

		it(`refuses at the responder a responder below its own reserve, before its host hears of it, and the initiator ends with its text (${label})`, async () => {
			// Each side holds itself to v2ReserveWeKeep and its peer to the
			// lower v2ReserveWeEnforce, so below 54 600 sat of capacity the
			// initiator's start can pass where the responder's refuses. The
			// responder's reader alone is lowered to stand for that band.
			const p = await conversionPair(s, 'plain');
			agreeOnTerms(p);
			const R = (1 - I) as 0 | 1;
			const real = branchReaders.finalBranchReaders;
			sinon
				.stub(branchReaders, 'finalBranchReaders')
				.callsFake((storage: Parameters<typeof real>[0]) => {
					const r = real(storage);
					const store = storage as SqliteStorage;
					if (
						!r ||
						store.loadFinalOpening(p.id)?.isInitiator !== (p.opener === R)
					)
						return r;
					return {
						...r,
						assetConversionParent: (
							id: string,
							digest?: string
						): ReturnType<typeof r.assetConversionParent> => {
							const parent = r.assetConversionParent(id, digest);
							const { terms } = store.loadFinalOpeningSession(id)!;
							const below =
								finalFundingReserveSats(parent.parentValueSats, terms, true) *
									1000n +
								(parent.opener
									? finalFunderCostMsat(
											{
												...terms,
												commitmentFeeratePerKw: parent.commitmentFeeratePerKw
											},
											[]
									  )
									: 0n) -
								1n;
							return {
								...parent,
								localBalanceMsat: below,
								remoteBalanceMsat: parent.parentValueSats * 1000n - below
							};
						}
					};
				});
			expect(
				await startOutcome(p, I),
				'the initiator sends its terms'
			).to.equal('started');
			await p.settle();
			expect(
				p.hostLog.filter((c) => c.side === R).map((c) => c.name),
				"the responder's host"
			).to.deep.equal([]);
			expect(
				p.hostLog.filter((c) => c.side === I).map((c) => c.name),
				"the initiator's host"
			).to.deep.equal([
				'conversionTerms',
				'verifyConversionTerms',
				'abandonConversion'
			]);
			expect(abandoned(p, I), 'the initiator ends with the text').to.deep.equal(
				[BELOW_RESERVE]
			);
			expect(p.broadcasts, 'broadcasts').to.deep.equal([[], []]);
			expect(kindsOf(p, R), 'the responder records').to.deep.equal([]);
		});
	}
});
