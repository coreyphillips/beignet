/**
 * #2151 Step 6a, contract section 9 V6 as amended by v1.1 items 8 and 10:
 * claims on a reverted candidate that confirmed later (Q7), and a
 * commitment on it recorded as a close. Each case runs on both pairs: the
 * plain parent (a conversion to an asset candidate) and the asset parent
 * (to a plain candidate). The commitments are each side's candidate exits,
 * taken while released, before the revert withdraws them.
 *
 * - C1 (P2, v1.1 item 10): after one parent round the peer's candidate
 *   commitment at N is revoked, and its claim takes every value output
 *   (FOC 325, ASOV 400).
 * - C2 (guard, green at base): our own candidate commitment, unrevoked
 *   with no parent round, is claimed.
 * - C4 (v1.1 item 10): after one parent round it is revoked, and nothing
 *   of it is claimed as ours (FOC `ownRevoked`, the ASOV local authority).
 * - C3 (P3, v1.1 item 8): a commitment on the reverted candidate is
 *   recorded as a close, FORCE_CLOSED, on both parent types (CM 5602-5634
 *   for the asset parent), and the close outranks the hold in the listing.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import {
	candidateTx,
	exitOn,
	listedState,
	parentOutpoint,
	releasedPair,
	settleLong,
	spent,
	type IExitPair
} from './helpers/conversion-two-exits';
import { DIRECTION, expectPayment, PAIRS } from './helpers/conversion-lock';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { claimsOnCandidate, revertBoth } from './helpers/conversion-revert';
import {
	assetSpliceUpdateHead,
	assetUpdateHistory
} from '../../src/lightning/storage/asset-update-history';
import { assetUpdateTestHost } from './helpers/asset-splice-update';

/** Each side's candidate commitment (its exit on the candidate), taken while released. */
function candidateCommitments(
	x: IExitPair
): [bitcoin.Transaction, bitcoin.Transaction] {
	return [0, 1].map((i) =>
		bitcoin.Transaction.fromBuffer(exitOn(x, i as 0 | 1, x.cand))
	) as [bitcoin.Transaction, bitcoin.Transaction];
}

describe('Asset conversion revert 8 (#2151 Step 6a, V6: claims on the reverted candidate)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-8-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("C1. after one parent round the peer's candidate commitment at N is revoked: the giver's claim takes every value output (P2, v1.1 item 10)", async () => {
				const x = await releasedPair(s, kind);
				const commits = candidateCommitments(x);
				await revertBoth(x);
				await expectPayment(x, x.G, 'c1');
				const r = await claimsOnCandidate(x, x.G, commits[x.K]);
				expect(r.handled, 'the commitment is handled').to.deep.equal([
					commits[x.K].getId()
				]);
				expect(r.values.length, 'two value outputs').to.equal(2);
				expect(r.claimed, 'every value output is claimed').to.deep.equal(
					r.values
				);
			});

			it('C2 (guard). our own candidate commitment, unrevoked with no parent round, is claimed after the revert (section 5)', async () => {
				const x = await releasedPair(s, kind);
				const commits = candidateCommitments(x);
				await revertBoth(x);
				const r = await claimsOnCandidate(x, x.G, commits[x.G]);
				expect(r.handled, 'the commitment is handled').to.deep.equal([
					commits[x.G].getId()
				]);
				expect(r.claimed.length, 'our output is claimed').to.equal(1);
				expect(r.values, 'among its value outputs').to.include(r.claimed[0]);
				expect(
					r.claims.every((c): boolean => c.delay > 0),
					'our own output, after its delay'
				).to.equal(true);
			});

			it('C4. after one parent round our own candidate commitment at N is revoked, and nothing of it is claimed as ours (v1.1 item 10)', async () => {
				const x = await releasedPair(s, kind);
				const commits = candidateCommitments(x);
				await revertBoth(x);
				await expectPayment(x, x.G, 'c4');
				const r = await claimsOnCandidate(x, x.G, commits[x.G]);
				expect(r.handled, 'the commitment is handled').to.deep.equal([
					commits[x.G].getId()
				]);
				expect(
					r.claims,
					'no claim of a revoked commitment of ours'
				).to.deep.equal([]);
			});

			if (kind === 'asset')
				it("C5. once our revocation at N + 1 is saved and before the peer's arrives, our own candidate commitment at N counts as revoked, and nothing of it is claimed as ours (v1.1 item 10; pins own-revoked-stage)", async () => {
					const x = await releasedPair(s, kind);
					const commits = candidateCommitments(x);
					await revertBoth(x);
					const G = x.G;
					// One fee round at N + 1 on both stores, driven up to our
					// revocation only: the peer's never arrives.
					const head = assetSpliceUpdateHead(x.p.stores[G], x.p.id);
					const next = head.nextNumber;
					const feerate = (head.committed?.feerate ?? 1000) + 10;
					const rounds = [0, 1].map((i) =>
						x.p.stores[i].assetSpliceUpdateBatch(
							x.p.id,
							x.p.roots[i],
							next,
							[{ kind: 'fee', feeratePerKw: feerate }],
							() => PAIR_HEIGHT + 5
						)
					);
					const hosts = [0, 1].map((i) => assetUpdateTestHost(i, [], 1));
					const offers = rounds.map((r) => r.offer());
					rounds.forEach((r, i) => r.acceptOffer(offers[1 - i]));
					const joint = (await Promise.all(
						rounds.map((r, i) => r.signAssetShares(hosts[i]))
					)) as [Buffer, Buffer];
					const children = (await Promise.all(
						rounds.map((r, i) => r.signAssetHtlcs(hosts[i], joint))
					)) as [Buffer, Buffer];
					await Promise.all(
						rounds.map((r, i) => r.verifyAssetShares(hosts[i], joint, children))
					);
					const commitments = rounds.map((r) => r.commitments());
					await Promise.all(
						rounds.map((r, i) =>
							r.acceptCommitments(hosts[i], commitments[1 - i])
						)
					);
					rounds[G].revocation();
					expect(
						assetUpdateHistory(x.p.stores[G], x.p.id).stages.has(
							next + '/local-revoke'
						),
						'our local-revoke at N + 1'
					).to.equal(true);
					expect(
						assetSpliceUpdateHead(x.p.stores[G], x.p.id).nextNumber,
						'the committed round is still N'
					).to.equal(next);
					const r = await claimsOnCandidate(x, G, commits[G]);
					expect(r.handled, 'the commitment is handled').to.deep.equal([
						commits[G].getId()
					]);
					expect(
						r.claims,
						'no claim of a revoked commitment of ours'
					).to.deep.equal([]);
				});

			it('C3. a commitment on the reverted candidate is recorded as a close, FORCE_CLOSED, after the hold of its late confirmation, which it outranks in the listing (P3, v1.1 item 8)', async () => {
				const x = await releasedPair(s, kind);
				const commits = candidateCommitments(x);
				await revertBoth(x);
				for (const i of [x.G, x.K]) {
					const at = i;
					const peer = (1 - i) as 0 | 1;
					spent(x, at, candidateTx(x), PAIR_HEIGHT + 20, parentOutpoint(x));
					await settleLong(x.p);
					expect(listedState(x, at), 'side ' + at + ': held').to.equal(
						ChannelState.ERRORED
					);
					const r = await claimsOnCandidate(x, at, commits[peer]);
					expect(r.close, 'side ' + at + ': the close').to.deep.equal({
						txid: commits[peer].getId(),
						state: ChannelState.FORCE_CLOSED
					});
					expect(r.listed, 'side ' + at + ': listed').to.equal(
						ChannelState.FORCE_CLOSED
					);
				}
			});
		});
});
