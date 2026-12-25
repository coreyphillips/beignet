/**
 * Issue #2279: the host's confirm context names the next HTLC ids of the
 * adopted record's seed, by opening role, so a host can start its own ledger
 * of the new type and rebuild the seed digest its first round binds.
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import type {
	IAssetConversionContext,
	IAssetConversionHostExitViews
} from '../../src/lightning/channel/asset-opening-provider';
import { taggedHash } from '../../src/lightning/crypto/hash';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import { fundingPair, startFunding } from './helpers/conversion-funding';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	callsOf,
	confirmedRows,
	convertAgain,
	ctxOf,
	expectPayment,
	lockBoth,
	lockRunOf,
	lockSide,
	payIn,
	paymentOf,
	recordsOf,
	settleLong,
	type ILockRun
} from './helpers/conversion-lock';

type Ids = { opener: string; acceptor: string };

/** A released pair whose opener paid twice and whose acceptor paid once. */
async function paidRun(
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset'
): Promise<ILockRun> {
	const p = await fundingPair(s, kind);
	const O = p.opener,
		A = (1 - O) as 0 | 1;
	await expectPayment({ p }, O, 'the opener pays');
	await expectPayment({ p }, O, 'the opener pays again');
	await expectPayment({ p }, A, 'the acceptor pays');
	await startFunding(p, 0);
	return lockRunOf(p);
}

/** Every id field side i's host got from `name`, for the run's conversion. */
const idsOf = (
	r: ILockRun,
	i: 0 | 1,
	name:
		| 'verifyConversionFunding'
		| 'confirmConversionFunding'
		| 'retractConversionFunding'
): (Ids | undefined)[] =>
	callsOf(r, i, name)
		.map(ctxOf)
		.filter((c) => c.finalDigest === r.digest)
		.map((c) => c.nextHtlcIds);

/** The seed digest as a host computes it: from its own exit calls and `ids`. */
function hostDigest(r: ILockRun, i: 0 | 1, ids: Ids): string {
	const [ctx, views, exact] = callsOf(r, i, 'retainConversionExits').at(-1)!
		.args as unknown as [
		IAssetConversionContext,
		IAssetConversionHostExitViews,
		Record<'candidate', Record<'local' | 'remote', Transaction>>
	];
	const c = views.candidate;
	if (c.type !== 'asset') throw new Error('fixture: a plain candidate');
	const opener = <T>(local: T, remote: T): [T, T] =>
		ctx.isOpener ? [local, remote] : [remote, local];
	return taggedHash(
		'beignet/channel-type-seed/v1',
		Buffer.from(
			JSON.stringify([
				ctx.channelId,
				ctx.parent.stateNumber,
				r.cand,
				c.funding.fundingOutputIndex,
				c.fundingRoot.toString('hex'),
				opener(
					String(c.local.localBalanceMsat),
					String(c.local.remoteBalanceMsat)
				),
				views.terms.commitmentFeeratePerKw,
				[ids.opener, ids.acceptor],
				[],
				opener(exact.candidate.local.getId(), exact.candidate.remote.getId())
			])
		)
	).toString('hex');
}

describe("A converted channel's seed HTLC ids at the host (issue #2279)", function () {
	this.timeout(180000);
	const s = scratch('conversion-seed-ids-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it('to an asset after bitcoin payments: both hosts confirm with the same ids, rebuild the seed digest from them, and the first adds take them', async () => {
		const r = await paidRun(s, 'plain');
		await adoptBoth(r);
		const ids = { opener: '2', acceptor: '1' };
		for (const i of [0, 1] as const) {
			expect(
				idsOf(r, i, 'verifyConversionFunding'),
				'side ' + i + ' verifies before the record'
			).to.deep.equal([undefined]);
			expect(
				idsOf(r, i, 'confirmConversionFunding'),
				'side ' + i + ' confirms'
			).to.deep.equal([ids]);
			const { digest } = recordsOf(r, i)[0].seed as { digest: string };
			expect(hostDigest(r, i, ids), 'side ' + i + "'s digest").to.equal(digest);
			expect(
				hostDigest(r, i, { opener: '0', acceptor: '0' }),
				'the ids are hashed'
			).to.not.equal(digest);
		}
		// `payIn` adds under the id side i's own record names.
		for (const [i, id] of [
			[r.p.opener, ids.opener],
			[1 - r.p.opener, ids.acceptor]
		] as [0 | 1, string][]) {
			const { nextLocalId } = recordsOf(r, i)[0].seed as {
				nextLocalId: string;
			};
			expect(nextLocalId, 'side ' + i + "'s first id").to.equal(id);
			expect(await payIn(r, i, paymentOf('first ' + i).hash)).to.equal(
				undefined
			);
			await settleLong(r.p);
		}
	});

	it('to bitcoin and back: the ids continue through both conversions, and each confirm names its own record', async () => {
		const r = await paidRun(s, 'asset');
		await adoptBoth(r);
		await expectPayment(r, r.p.opener, 'the opener pays in bitcoin');
		const { r2 } = await convertAgain(r, ' seed ids second');
		await adoptBoth(r2);
		for (const i of [0, 1] as const) {
			expect(idsOf(r, i, 'confirmConversionFunding')).to.deep.equal([
				{ opener: '2', acceptor: '1' }
			]);
			expect(idsOf(r2, i, 'confirmConversionFunding')).to.deep.equal([
				{ opener: '3', acceptor: '1' }
			]);
		}
	});

	it('a confirm asked again after a restart, and a retraction, name the same ids', async () => {
		const r = await paidRun(s, 'plain');
		const i = r.K;
		const ids = { opener: '2', acceptor: '1' };
		r.p.hosts[i].lockConfirm = (): never => {
			throw new Error('host down');
		};
		await lockBoth(r, r.G);
		await r.p.restart(i);
		await settleLong(r.p);
		r.p.hosts[i].lockConfirm = (): undefined => undefined;
		await lockSide(r, i);
		expect(confirmedRows(r, i)).to.have.length(1);
		const confirms = idsOf(r, i, 'confirmConversionFunding');
		expect(confirms.length).to.be.at.least(2);
		expect(confirms).to.deep.equal(confirms.map(() => ids));
		// Another block at the same height: the lock reconciles.
		r.chain.include(r.cand, r.height + 1, r.height + r.depth);
		await lockSide(r, i, { height: r.height + 1 });
		expect(idsOf(r, i, 'retractConversionFunding')).to.deep.equal([ids]);
	});

	it('a failed read of the ids is retried at the next observation, not left waiting for a restart', async () => {
		const r = await paidRun(s, 'plain');
		const i = r.K;
		const readers = finalBranchReaders(r.p.stores[i])!;
		const read = readers.conversionSeedHtlcIds;
		let armed = true;
		readers.conversionSeedHtlcIds = (id, digest): Ids | undefined => {
			const ids = read(id, digest);
			if (ids && armed) {
				armed = false;
				throw new Error('planted read failure');
			}
			return ids;
		};
		await lockSide(r, r.G);
		expect(await lockSide(r, i)).to.equal('throws: planted read failure');
		expect(callsOf(r, i, 'confirmConversionFunding')).to.deep.equal([]);
		expect(await lockSide(r, i)).to.equal('ok');
		expect(idsOf(r, i, 'confirmConversionFunding')).to.deep.equal([
			{ opener: '2', acceptor: '1' }
		]);
		expect(confirmedRows(r, i)).to.have.length(1);
	});
});
