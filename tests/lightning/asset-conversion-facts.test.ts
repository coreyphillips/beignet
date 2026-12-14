/**
 * #2151 E1a, contract A6 P1 to P5 (section A3): the parent's facts in the
 * two terms contexts are the pin. Hosts build their terms from the context
 * alone, given only the giver, the issuance and the fees, and they agree
 * with the engine: the terms equal each side's `storeTerms` byte for byte
 * and the attempt reaches the fence.
 *
 * The facts are read through a local mirror of `IAssetConversionParentFacts`,
 * so on a tree without them each case fails on the facts being absent.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import sinon from 'sinon';
import type {
	IAssetConversionContext,
	IAssetConversionTerms
} from '../../src/lightning/channel';
import { ASSET_SPLICE_RECOVERY_TYPE_HEX } from '../../src/lightning/features/asset-opening';
import { scratch } from './helpers/channel-type-pairs';
import { conversionTerms } from './helpers/conversion-modules';
import {
	abandoned,
	agreeOnTerms,
	conversionPair,
	FAR_EXPIRY,
	FENCE,
	parentCommitmentFeerate,
	parentFacts,
	PLAIN_TARGET_TYPE_HEX,
	SAMPLE_ASSET_ID,
	settleOnce,
	sharedPair,
	startConversion,
	storeTerms,
	STUB_BUDGET_SATS,
	STUB_COIN,
	STUB_FEE_SATS,
	STUB_WITHDRAWAL_SATS,
	track,
	updateRound,
	type IConversionPair,
	type IParentFacts
} from './helpers/conversion-managers';
import { adoptBoth, lockRun, payAndSettle } from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';

type Role = 'opener' | 'acceptor';
type TermsCtx = Omit<IAssetConversionContext, 'attempt'> & {
	facts?: IParentFacts;
};

const TEXTS = {
	target: 'Asset conversion names a different target type',
	parameters: "Asset conversion channel parameters differ from the channel's",
	feerate: "Asset conversion commitment feerate differs from the channel's",
	first: 'Asset conversion first commitment does not add up'
} as const;

const TARGET = {
	plain: ASSET_SPLICE_RECOVERY_TYPE_HEX,
	asset: PLAIN_TARGET_TYPE_HEX
};

const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const bytesOf = (t: IAssetConversionTerms): string =>
	conversionTerms().assetConversionTermsBytes(t).toString('hex');

/** The context's facts, or a throw that names them. */
function factsOf(ctx: unknown): IParentFacts {
	const facts = (ctx as TermsCtx).facts;
	if (!facts) throw new Error('the terms context has no facts');
	return facts;
}

/**
 * A host's terms from the context alone (the probe's `fromContext`): the
 * facts give the target, the parameters, the feerate and the balances, and
 * the host adds only the giver, the issuance and the fees, as `storeTerms`.
 */
function fromContext(
	ctx: TermsCtx,
	reference: Buffer,
	giver: Role
): IAssetConversionTerms {
	const f = factsOf(ctx);
	const toAsset = ctx.direction === 'to-asset';
	const byGiver = <T>(own: T, rest: T): { opener: T; acceptor: T } =>
		giver === 'opener'
			? { opener: own, acceptor: rest }
			: { opener: rest, acceptor: own };
	const contributions = byGiver(
		toAsset ? '0' : String(-(STUB_WITHDRAWAL_SATS + STUB_FEE_SATS)),
		'0'
	);
	const balanceOf = (role: Role): string =>
		String(BigInt(f.balanceMsat[role]) + BigInt(contributions[role]) * 1000n);
	return {
		version: 1,
		channelId: ctx.channelId,
		parent: {
			txid: ctx.parent.txid,
			outputIndex: ctx.parent.outputIndex,
			stateNumber: ctx.parent.stateNumber
		},
		direction: ctx.direction,
		targetType: f.targetType,
		giver,
		candidate: {
			dustLimitSats: { ...f.dustLimitSats },
			maxAcceptedHtlcs: { ...f.maxAcceptedHtlcs }
		},
		contributions,
		units: {
			holder: giver,
			issuances: [{ assetId: SAMPLE_ASSET_ID, amount: '1000' }]
		},
		firstCommitment: {
			commitmentFeeratePerKw: f.commitmentFeeratePerKw,
			balanceMsat: {
				opener: balanceOf('opener'),
				acceptor: balanceOf('acceptor')
			},
			...(toAsset && {
				units: [
					{
						assetId: SAMPLE_ASSET_ID,
						opener: giver === 'opener' ? '1000' : '0',
						acceptor: giver === 'acceptor' ? '1000' : '0'
					}
				]
			})
		},
		fees: {
			fundingPayer: giver,
			budgets: byGiver(String(STUB_BUDGET_SATS), '0'),
			feeratePerKw: 1000,
			...(!toAsset && { withdrawalPayer: giver })
		},
		agreement: { reference: reference.toString('hex'), expiresAt: FAR_EXPIRY },
		lockDepth: 3
	};
}

/** One terms call as a host saw it: its side, its name, a copy of its facts, and the terms the host built. */
interface ISeen {
	side: 0 | 1;
	name: 'conversionTerms' | 'verifyConversionTerms';
	facts?: IParentFacts;
	built?: IAssetConversionTerms;
	error?: string;
}

/**
 * Both hosts build their terms from the context alone; each verify confirms
 * only terms equal to its own build. `tweak` changes the facts both hosts
 * build from (P4), so they agree on terms the engine must refuse. Returns
 * what each call saw.
 */
function fromContextHosts(
	p: IConversionPair,
	giver: Role,
	reference: Buffer,
	tweak?: (f: IParentFacts) => void
): ISeen[] {
	const seen: ISeen[] = [];
	for (const i of [0, 1] as const) {
		p.hosts[i].terms = (ctx, request): IAssetConversionTerms => {
			const c = ctx as TermsCtx;
			const entry: ISeen = {
				side: i,
				name: 'conversionTerms',
				facts: c.facts && copy(c.facts)
			};
			seen.push(entry);
			const facts = copy(factsOf(c));
			tweak?.(facts);
			entry.built = fromContext({ ...c, facts }, request.reference, giver);
			return entry.built;
		};
		p.hosts[i].verify = (ctx, terms): boolean => {
			const c = ctx as unknown as TermsCtx;
			const entry: ISeen = {
				side: i,
				name: 'verifyConversionTerms',
				facts: c.facts && copy(c.facts)
			};
			seen.push(entry);
			try {
				const facts = copy(factsOf(c));
				tweak?.(facts);
				entry.built = fromContext({ ...c, facts }, reference, giver);
			} catch (e) {
				entry.error = (e as Error).message;
				return false;
			}
			return bytesOf(entry.built) === bytesOf(terms);
		};
	}
	return seen;
}

/** Side I starts under `reference` and the link runs until idle. */
async function run(
	p: IConversionPair,
	I: 0 | 1,
	reference: Buffer
): Promise<ReturnType<typeof track>> {
	const start = track(
		startConversion(p.managers[I], p.channelId, { reference })
	);
	await p.settle();
	await start.done;
	return start;
}

/**
 * A start of side I with `giver` whose hosts build from the context: the
 * three calls see facts equal to each side's store's, each host's terms
 * equal its side's storeTerms byte for byte, both verify, and the attempt
 * reaches the fence, or with `fence` false (a pair whose hosts sign the
 * funding) no end before its release.
 */
async function agreesFromContext(
	p: IConversionPair,
	I: 0 | 1,
	giver: Role,
	reference = Buffer.alloc(16, 0x5e),
	fence = true
): Promise<ISeen[]> {
	const stored = [0, 1].map((i) =>
		storeTerms(p.stores[i], p.id, { giver, reference })
	);
	const expected = [parentFacts(p, 0), parentFacts(p, 1)];
	const seen = fromContextHosts(p, giver, reference);
	const told = [abandoned(p, 0).length, abandoned(p, 1).length];
	const start = await run(p, I, reference);
	// A converted pair's funding step runs past one settle.
	await settleLong(p);
	expect(
		seen.map((x) => x.side + ':' + x.name),
		'the three terms calls'
	).to.deep.equal([
		I + ':conversionTerms',
		I + ':verifyConversionTerms',
		1 - I + ':verifyConversionTerms'
	]);
	for (const x of seen) {
		expect(x.facts, x.side + ':' + x.name + ' facts').to.deep.equal(
			expected[x.side]
		);
		expect(x.error, x.name).to.equal(undefined);
		expect(bytesOf(x.built!), x.side + ':' + x.name + ' = storeTerms').to.equal(
			bytesOf(stored[x.side])
		);
	}
	expect(start.error, 'start').to.equal(undefined);
	const end = fence ? [FENCE] : [];
	expect(abandoned(p, 0).slice(told[0]), 'side 0').to.deep.equal(end);
	expect(abandoned(p, 1).slice(told[1]), 'side 1').to.deep.equal(end);
	return seen;
}

describe('Asset conversion facts (#2151 E1a, A6 P1 to P5: the parent facts in the terms contexts)', function () {
	this.timeout(120000);
	const s = scratch('conversion-facts-');
	const pairs = {
		plain: sharedPair(s, 'plain'),
		asset: sharedPair(s, 'asset')
	};
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
		sinon.restore();
	});

	describe('P1. both directions, both initiators, both givers', () => {
		for (const kind of ['plain', 'asset'] as const)
			for (const [I, giver] of [
				[0, 'opener'],
				[1, 'opener'],
				[0, 'acceptor'],
				[1, 'acceptor']
			] as const)
				it(`${kind} parent, side ${I} starts, the ${giver} gives: the hosts' terms from the context equal storeTerms, both verify, and the target is the facts'`, async () => {
					const p = await pairs[kind]();
					const seen = await agreesFromContext(p, I, giver);
					for (const x of seen)
						expect(x.facts?.targetType, 'the target').to.equal(TARGET[kind]);
				});
	});

	describe('P2. after an update round and after a payment', () => {
		for (const kind of ['plain', 'asset'] as const) {
			it(`${kind} parent, after an update round: the feerate fact is the parent's new one`, async () => {
				const p = await pairs[kind]();
				await updateRound(p);
				const opened = p.stores[0].loadFinalOpeningSession(p.id)!.terms
					.commitmentFeeratePerKw;
				const now = parentCommitmentFeerate(p.stores[0], p.id, kind);
				expect(now, 'the round moved the feerate').to.not.equal(opened);
				const seen = await agreesFromContext(p, 1, 'acceptor');
				for (const x of seen)
					expect(x.facts?.commitmentFeeratePerKw).to.equal(now);
			});

			it(`${kind} parent, after a payment: the balance facts are the parent's moved ones`, async () => {
				const p = await pairs[kind]();
				expect(
					await payAndSettle({ p }, 0, 'E1a P2 ' + kind),
					'the payment'
				).to.deep.equal({ fulfil: undefined });
				const opening = p.stores[0].loadFinalOpening(p.id)!;
				const contributions = [
					String(BigInt(opening.localContributionSats) * 1000n),
					String(BigInt(opening.remoteContributionSats) * 1000n)
				].sort();
				const seen = await agreesFromContext(p, 0, 'opener');
				for (const x of seen)
					expect(
						[x.facts!.balanceMsat.opener, x.facts!.balanceMsat.acceptor].sort(),
						'not the opening contributions'
					).to.not.deep.equal(contributions);
			});
		}
	});

	describe('P3. the facts agree across the three calls and add up', () => {
		for (const kind of ['plain', 'asset'] as const)
			it(`${kind} parent: the three calls carry equal facts, and the balances add up to parentValueSats times 1000, the listing's fundingSatoshis`, async () => {
				const p = await pairs[kind]();
				const seen = await agreesFromContext(p, 0, 'opener');
				for (const x of seen) {
					expect(x.facts, x.name).to.deep.equal(seen[0].facts);
					const f = x.facts!;
					expect(
						BigInt(f.balanceMsat.opener) + BigInt(f.balanceMsat.acceptor),
						'the sum'
					).to.equal(BigInt(f.parentValueSats) * 1000n);
					expect(BigInt(f.parentValueSats), 'the listing').to.equal(
						p.managers[x.side].finalOpeningInfo(p.channelId)[0].fundingSatoshis
					);
				}
			});

		for (const kind of ['plain', 'asset'] as const)
			it(`${kind} opening adopted once, then a second start: the same holds, and parentValueSats is the adopted candidate's value`, async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const p = r.p;
				STUB_COIN.salt = ' E1a P3 second';
				agreeOnTerms(p, {});
				const opened = Transaction.fromHex(
					p.stores[0].loadFinalOpening(p.id)!.fundingTxHex
				);
				const openedValue = String(
					opened.outs[p.stores[0].loadFinalOpening(p.id)!.fundingOutputIndex]
						.value
				);
				const seen = await agreesFromContext(
					p,
					0,
					'opener',
					Buffer.alloc(16, 0x5e),
					false
				);
				for (const x of seen) {
					const f = x.facts!;
					expect(x.facts, x.name).to.deep.equal(seen[0].facts);
					expect(
						BigInt(f.balanceMsat.opener) + BigInt(f.balanceMsat.acceptor),
						'the sum'
					).to.equal(BigInt(f.parentValueSats) * 1000n);
					expect(BigInt(f.parentValueSats), 'the listing').to.equal(
						p.managers[x.side].finalOpeningInfo(p.channelId)[0].fundingSatoshis
					);
					if (kind === 'asset')
						expect(f.parentValueSats, 'not the opening').to.not.equal(
							openedValue
						);
				}
			});
	});

	describe("P4. each fact moved by one unit in the initiator's terms gives the engine's own text (an asset pair, whose dust differs by role)", () => {
		const atStart: [string, string, (f: IParentFacts) => void][] = [
			[
				'the target',
				TEXTS.target,
				(f): void => {
					f.targetType =
						f.targetType.slice(0, -1) +
						(f.targetType.endsWith('0') ? '1' : '0');
				}
			],
			[
				"the opener's dust",
				TEXTS.parameters,
				(f): void => {
					f.dustLimitSats.opener = String(BigInt(f.dustLimitSats.opener) + 1n);
				}
			],
			[
				"the acceptor's dust",
				TEXTS.parameters,
				(f): void => {
					f.dustLimitSats.acceptor = String(
						BigInt(f.dustLimitSats.acceptor) + 1n
					);
				}
			],
			[
				"the opener's HTLC limit",
				TEXTS.parameters,
				(f): void => {
					f.maxAcceptedHtlcs.opener += 1;
				}
			],
			[
				"the acceptor's HTLC limit",
				TEXTS.parameters,
				(f): void => {
					f.maxAcceptedHtlcs.acceptor += 1;
				}
			],
			[
				'the feerate',
				TEXTS.feerate,
				(f): void => {
					f.commitmentFeeratePerKw += 1;
				}
			]
		];
		for (const [label, text, tweak] of atStart)
			it(`${label}: the start ends with "${text}"`, async () => {
				const p = await pairs.asset();
				const seen = fromContextHosts(
					p,
					'opener',
					Buffer.alloc(16, 0x5e),
					tweak
				);
				const start = await run(p, 0, Buffer.alloc(16, 0x5e));
				expect(seen[0]?.facts, 'facts').to.not.equal(undefined);
				expect(start.error).to.equal(text);
				expect(
					seen.map((x) => x.name),
					'no verify'
				).to.deep.equal(['conversionTerms']);
			});

		for (const role of ['opener', 'acceptor'] as const)
			it(`the ${role}'s balance: the terms pass the start, and the attempt ends at the layout with "${TEXTS.first}"`, async () => {
				const p = await pairs.asset();
				const told = [abandoned(p, 0).length, abandoned(p, 1).length];
				const seen = fromContextHosts(
					p,
					'opener',
					Buffer.alloc(16, 0x5e),
					(f): void => {
						f.balanceMsat[role] = String(BigInt(f.balanceMsat[role]) + 1n);
					}
				);
				const start = await run(p, 0, Buffer.alloc(16, 0x5e));
				expect(seen[0]?.facts, 'facts').to.not.equal(undefined);
				expect(start.error, 'the start').to.equal(undefined);
				await settleLong(p);
				expect(
					[
						...abandoned(p, 0).slice(told[0]),
						...abandoned(p, 1).slice(told[1])
					],
					'the end'
				).to.include(TEXTS.first);
			});
	});

	// P5's two cases are guards, green on the base: no context but the two
	// terms calls' carries facts. Their hosts take storeTerms, so they need
	// no facts to run.
	describe('P5. no other context carries facts', () => {
		it('the planner calls, the end and every later call of an attempt have no facts, on both sides', async () => {
			const p = await pairs.plain();
			agreeOnTerms(p);
			for (const h of p.hosts) h.verify = (): boolean => true;
			const log = p.hostLog.length;
			const start = await run(p, 0, Buffer.alloc(16, 0x5e));
			expect(start.error, 'start').to.equal(undefined);
			await settleLong(p);
			const later = p.hostLog
				.slice(log)
				.filter(
					(c) =>
						c.name !== 'conversionTerms' && c.name !== 'verifyConversionTerms'
				);
			for (const side of [0, 1])
				expect(
					later.filter((c) => c.side === side).map((c) => c.name),
					'side ' + side
				).to.include.members([
					'proposeConversion',
					'describeConversion',
					'abandonConversion'
				]);
			for (const c of later)
				expect(c.args[0], c.side + ':' + c.name).to.not.have.property('facts');
		});

		it("the context rebuilt after a restart has no facts, and is the verify context's without them", async () => {
			const p = await conversionPair(s, 'plain');
			agreeOnTerms(p);
			p.link.hold('asset_splice:4');
			const start = await run(p, 0, Buffer.alloc(16, 0x5e));
			expect(start.error, 'start').to.equal(undefined);
			const { facts: _facts, ...ctx } = p.hosts[0].calls(
				'verifyConversionTerms'
			)[0].args[0] as Record<string, unknown>;
			const calls = p.hostLog.length;
			p.link.clearRules();
			p.link.held.splice(0);
			p.crash(0);
			await settleOnce();
			await settleOnce();
			const after = p.hostLog.slice(calls).filter((c) => c.side === 0);
			expect(
				after.map((c) => c.name),
				'one abandon'
			).to.deep.equal(['abandonConversion']);
			expect(after[0].args[0], 'no facts').to.not.have.property('facts');
			expect(after[0].args[0], 'the rebuilt context').to.deep.equal(ctx);
		});
	});
});
