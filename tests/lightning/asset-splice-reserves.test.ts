/**
 * #2374: an asset splice holds both sides of its candidate at their channel
 * reserve, the opener after its commitment fee and anchors, the rule every
 * asset update round holds (`validateBothFinalReserves`, #2365). A splice
 * that raises the capacity raises the reserve, so a side with no output in
 * the layout and no balance drop could fall below its new reserve, pass
 * the old check (which held only a side that owned an output) and leave a
 * channel the asset era refuses every round on.
 *
 * The check runs once both contributions are known: the acceptor refuses
 * before its splice_ack goes, the initiator before the layout. The
 * signature round keeps the same rule as its last check before signing.
 *
 * The channels are plain pairs of the fixture (140 000 sat, dust 354 at
 * both sides, 253 sat/kw) with the acceptor's contribution set
 * (`acceptorSats`), converted to an asset; the record splice host then
 * splices in 10 000 sat from the initiator, so the reserve goes from 1400
 * to 1500 sat. A plain splice keeps its rule: the plain era lets a side
 * below its reserve be paid.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as reserves from '../../src/lightning/channel/final-commitment-reserve';
import {
	finalFunderCostMsat,
	finalFundingReserveSats
} from '../../src/lightning/channel/final-commitment-reserve';
import * as spliceTransport from '../../src/lightning/channel/asset-splice-transport';
import { MessageType } from '../../src/lightning/message/types';
import { FIT_TERMS, scratch } from './helpers/channel-type-pairs';
import {
	addAssetHtlc,
	adoptBoth,
	assembledChildOf,
	assetEraSplice,
	committedHeightOf,
	ERA_SPLICE_OUT,
	fundEraSplice,
	lockRun,
	startAssetEraSplice,
	type ILockRun
} from './helpers/conversion-lock';
import { conversionPair } from './helpers/conversion-managers';
import { RECORD_SPLICE } from './helpers/record-splice-host';

/**
 * The candidate rule, read loosely so this file compiles on a base without
 * it, where each case fails on its behaviour.
 */
const rule = (): ((
	parentValueSats: bigint,
	terms: typeof POLICY,
	parent: { localBalanceMsat: bigint; remoteBalanceMsat: bigint },
	contributions: { localSats: bigint; peerSats: bigint },
	htlcs: readonly { amountMsat: bigint }[],
	localIsOpener: boolean
) => void) =>
	(
		spliceTransport as unknown as {
			validateAssetSpliceReserves: ReturnType<typeof rule>;
		}
	).validateAssetSpliceReserves;

/** The splice's refusal (#2374). */
const BELOW_RESERVE =
	'Asset splice requires both sides at their channel reserve';
/** The shared rule's own text. */
const SPLICE_RESERVE =
	'Splice breaches the channel reserve or commitment fee budget';

const POLICY = {
	localDustLimitSatoshis: 354,
	remoteDustLimitSatoshis: 354,
	commitmentFeeratePerKw: 253
};
const BEFORE = 140_000n;
const AFTER = BEFORE + RECORD_SPLICE.delta;
const RESERVE_BEFORE = finalFundingReserveSats(BEFORE, POLICY, true);
const RESERVE_AFTER = finalFundingReserveSats(AFTER, POLICY, true);
const COST_MSAT = finalFunderCostMsat(POLICY, []);
/** The opener's balance at its reserve and fee at `capacity`, in whole sats. */
const openerFloorSats = (reserveSats: bigint): bigint =>
	(reserveSats * 1000n + COST_MSAT + 999n) / 1000n;

/** A converted asset channel whose acceptor holds `acceptorSats` of the 140 000. */
async function assetRecord(
	s: ReturnType<typeof scratch>,
	acceptorSats: bigint
): Promise<ILockRun> {
	const r = await lockRun(s, 'plain', {
		terms: { ...FIT_TERMS, acceptorSats: Number(acceptorSats) }
	});
	await adoptBoth(r);
	return r;
}

/** The wire types side i sent from `mark` on. */
const sentBy = (r: ILockRun, i: 0 | 1, mark: number): number[] =>
	r.p.link.sent
		.slice(mark)
		.filter((m) => m.from === i)
		.map((m) => m.type);

/**
 * Side `from` starts the asset splice-in and side `refuser` refuses it with
 * the text before anything is signed: no layout call at either host, no
 * assembled child, no commitment_signed or tx_signatures on the wire, and
 * the refuser's tx_abort.
 */
async function refusedBeforeSigning(
	r: ILockRun,
	from: 0 | 1,
	label: string
): Promise<void> {
	const refuser = (1 - from) as 0 | 1;
	const mark = r.p.link.sent.length;
	const errors = r.p.errors.map((e) => e.length);
	const { out, calls } = await startAssetEraSplice(r, label, { from });
	expect(out, 'the start itself').to.equal('ok');
	expect(
		r.p.errors[refuser].slice(errors[refuser]),
		'side ' + refuser + ' refuses'
	).to.include(BELOW_RESERVE);
	for (const i of [0, 1] as const) {
		expect(calls[i], 'side ' + i + ' host').to.not.include('describeSplice');
		expect(assembledChildOf(r, i), 'side ' + i + ' child').to.equal(undefined);
		expect(sentBy(r, i, mark), 'side ' + i + ' signs nothing')
			.to.not.include(MessageType.COMMITMENT_SIGNED)
			.and.to.not.include(MessageType.TX_SIGNATURES);
	}
	expect(sentBy(r, refuser, mark), "the refuser's tx_abort").to.include(
		MessageType.TX_ABORT
	);
	expect(
		sentBy(r, refuser, mark),
		'the acceptor sends no splice_ack'
	).to.not.include(MessageType.SPLICE_ACK);
}

/** A round in the asset type that both sides commit. */
async function roundMoves(
	r: ILockRun,
	from: 0 | 1,
	change: unknown
): Promise<void> {
	const before = [committedHeightOf(r, 0), committedHeightOf(r, 1)];
	let refused: string | undefined;
	try {
		await r.p.managers[from].startAssetSpliceUpdate(r.p.channelId, [
			change
		] as never);
	} catch (e) {
		refused = (e as Error).message;
	}
	for (let k = 0; k < 6; k++) await r.p.settle();
	expect(refused, 'the round starts').to.equal(undefined);
	for (const i of [0, 1] as const)
		expect(
			BigInt(committedHeightOf(r, i)) > BigInt(before[i]),
			'side ' + i + ' commits the round'
		).to.equal(true);
}

describe('An asset splice holds both sides to their new reserve (#2374)', function () {
	this.timeout(240000);
	const s = scratch('asset-splice-reserves-');
	afterEach(() => {
		sinon.restore();
		s.release();
	});

	describe('the candidate rule', () => {
		const check = (
			parent: { opener: bigint; acceptor: bigint },
			deltas: { opener: bigint; acceptor: bigint },
			localIsOpener: boolean
		): string | undefined => {
			try {
				rule()(
					BEFORE,
					POLICY,
					localIsOpener
						? {
								localBalanceMsat: parent.opener,
								remoteBalanceMsat: parent.acceptor
						  }
						: {
								localBalanceMsat: parent.acceptor,
								remoteBalanceMsat: parent.opener
						  },
					localIsOpener
						? { localSats: deltas.opener, peerSats: deltas.acceptor }
						: { localSats: deltas.acceptor, peerSats: deltas.opener },
					[],
					localIsOpener
				);
				return undefined;
			} catch (e) {
				return (e as Error).message;
			}
		};
		for (const localIsOpener of [true, false]) {
			const who = localIsOpener ? 'read by the opener' : 'read by the acceptor';
			it(`holds the peer of a splice-in to the reserve the new capacity raises (${who})`, () => {
				const opener = BEFORE * 1000n - RESERVE_AFTER * 1000n;
				const splice = { opener: RECORD_SPLICE.delta, acceptor: 0n };
				expect(RESERVE_AFTER > RESERVE_BEFORE).to.equal(true);
				expect(
					check(
						{ opener, acceptor: RESERVE_AFTER * 1000n },
						splice,
						localIsOpener
					)
				).to.equal(undefined);
				expect(
					check(
						{ opener: opener + 1n, acceptor: RESERVE_AFTER * 1000n - 1n },
						splice,
						localIsOpener
					)
				).to.equal(SPLICE_RESERVE);
				// At its old reserve: enough before the splice, not after it.
				expect(
					check(
						{
							opener: BEFORE * 1000n - RESERVE_BEFORE * 1000n,
							acceptor: RESERVE_BEFORE * 1000n
						},
						splice,
						localIsOpener
					)
				).to.equal(SPLICE_RESERVE);
			});

			it(`holds the opener to its new reserve and fee when the acceptor splices in (${who})`, () => {
				const floor = RESERVE_AFTER * 1000n + COST_MSAT;
				const splice = { opener: 0n, acceptor: RECORD_SPLICE.delta };
				expect(
					check(
						{ opener: floor, acceptor: BEFORE * 1000n - floor },
						splice,
						localIsOpener
					)
				).to.equal(undefined);
				expect(
					check(
						{ opener: floor - 1n, acceptor: BEFORE * 1000n - floor + 1n },
						splice,
						localIsOpener
					)
				).to.equal(SPLICE_RESERVE);
			});

			it(`lowers the reserve with a splice-out and holds the side that withdraws (${who})`, () => {
				const out = -10_500n;
				const capacity = BEFORE + out;
				const reserve = finalFundingReserveSats(capacity, POLICY, true);
				expect(reserve < RESERVE_BEFORE).to.equal(true);
				const floor = reserve * 1000n + COST_MSAT;
				const splice = { opener: out, acceptor: 0n };
				// The acceptor at the lower reserve is enough after the splice-out.
				const acceptor = reserve * 1000n;
				const opener = BEFORE * 1000n - acceptor;
				expect(check({ opener, acceptor }, splice, localIsOpener)).to.equal(
					undefined
				);
				// The opener withdraws down to exactly its floor, then one msat more.
				const atFloor = floor - out * 1000n;
				expect(
					check(
						{ opener: atFloor, acceptor: BEFORE * 1000n - atFloor },
						splice,
						localIsOpener
					)
				).to.equal(undefined);
				expect(
					check(
						{ opener: atFloor - 1n, acceptor: BEFORE * 1000n - atFloor + 1n },
						splice,
						localIsOpener
					)
				).to.equal(SPLICE_RESERVE);
			});
		}

		it('is the shared rule at the splice and the signature round, and a plain splice keeps its own', async () => {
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
			const plainOwners: unknown[] = [];
			const realPlain = reserves.validateFinalSpliceReserves;
			sinon
				.stub(reserves, 'validateFinalSpliceReserves')
				.callsFake((...args: Parameters<typeof realPlain>): void => {
					if ((new Error().stack ?? '').includes('final-splice-session'))
						plainOwners.push(args[5]);
					return realPlain(...args);
				});
			const r = await assetRecord(s, RESERVE_AFTER);
			callers.clear();
			await assetEraSplice(r, 'the shared rule');
			expect([...callers].sort()).to.include.members([
				'channel/asset-splice-signature-round.ts',
				'channel/asset-splice-transport.ts'
			]);
			// A plain splice of a fresh plain channel: the trade rule.
			callers.clear();
			const p = await conversionPair(s, 'plain', {
				terms: { ...FIT_TERMS, acceptorSats: 0 }
			});
			await fundEraSplice({ p }, 'a plain splice');
			expect(
				[...callers].filter((c) => c.includes('splice')),
				'no splice site'
			).to.deep.equal([]);
			expect(plainOwners.length, 'the plain session checked').to.be.greaterThan(
				0
			);
		});
	});

	it('refuses before signing a splice-in that leaves the acceptor below its new reserve (the opener splices)', async () => {
		const r = await assetRecord(s, (RESERVE_BEFORE + RESERVE_AFTER) / 2n);
		await refusedBeforeSigning(r, 0, 'acceptor below');
	});

	it('refuses before signing a splice-in that leaves the opener below its new reserve and fee (the acceptor splices)', async () => {
		// Above the old floor, so the conversion goes; between the new reserve and the new floor.
		const opener = openerFloorSats((RESERVE_BEFORE + RESERVE_AFTER) / 2n);
		expect(opener >= RESERVE_AFTER).to.equal(true);
		expect(opener * 1000n < RESERVE_AFTER * 1000n + COST_MSAT).to.equal(true);
		const r = await assetRecord(s, BEFORE - opener);
		await refusedBeforeSigning(r, 1, 'opener in its fee band');
	});

	it('splices in, adopts and moves a round with the acceptor at its new reserve (the opener splices)', async () => {
		const r = await assetRecord(s, RESERVE_AFTER);
		await assetEraSplice(r, 'acceptor at its new reserve', { from: 0 });
		const before = [committedHeightOf(r, 0), committedHeightOf(r, 1)];
		await addAssetHtlc(r, 0, 'after the splice');
		for (let k = 0; k < 6; k++) await r.p.settle();
		for (const i of [0, 1] as const)
			expect(
				BigInt(committedHeightOf(r, i)) > BigInt(before[i]),
				'side ' + i + ' commits the round'
			).to.equal(true);
	});

	it('splices in, adopts and moves a round with the opener at its new reserve and fee (the acceptor splices)', async () => {
		const opener = openerFloorSats(RESERVE_AFTER);
		const r = await assetRecord(s, BEFORE - opener);
		await assetEraSplice(r, 'opener at its new floor', { from: 1 });
		await roundMoves(r, 0, { kind: 'fee', feeratePerKw: 253 });
	});

	it('keeps a plain splice as it was: a fresh channel splices out with its acceptor below its reserve', async () => {
		const p = await conversionPair(s, 'plain', {
			terms: { ...FIT_TERMS, acceptorSats: 0 }
		});
		const child = await fundEraSplice(
			{ p },
			'a plain splice-out',
			ERA_SPLICE_OUT
		);
		expect(child.value).to.equal(Number(BEFORE) - 10_500);
	});
});
