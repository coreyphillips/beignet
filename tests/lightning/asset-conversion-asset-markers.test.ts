/**
 * #2151 Step 5b, contract section 4 as amended by v1.1 item 3 and v1.2
 * item 9: asset markers follow the current type. A channel converted to an
 * asset holds one collateral marker for the record's funding, made at the
 * confirmation and at every start, whose `funded` follows the record
 * funding's report; its force close is counted as closing until its payout
 * is spent, which the chain watcher's claims report; only a report of the
 * record's own funding clears its observed close; a record to plain drops
 * the marker, and the old asset era's revoked commitment is still claimed
 * by the asset type. The manager's `assetOpeningCollateral(id)` is the
 * proxy for the node's `isFundingBroadcastOrConfirmed` (contract N6).
 */
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import {
	finalChannelOutputClaims,
	type IFinalOutputClaim
} from '../../src/lightning/chain/final-output-claims';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../src/lightning/channel/types';
import { assetTypePair, scratch } from './helpers/channel-type-pairs';
import {
	appendBoth,
	assetHtlcRound,
	assetReporting,
	buildConversion,
	exitOf,
	openingParent,
	valueOutputs
} from './helpers/channel-type-record';
import {
	candidateOutpoint,
	closeOf,
	exitOn,
	listedState,
	spent,
	TwoExitBackend
} from './helpers/conversion-two-exits';
import {
	adoptBoth,
	lockRun,
	settleLong,
	type ILockRun
} from './helpers/conversion-lock';

const DESTINATION = Buffer.from('0014' + 'cd'.repeat(20), 'hex');

interface IMarkers {
	assetCollateral: Map<string, unknown>;
	assetFundingChannels: Map<string, string>;
}
const markersOf = (m: ChannelManager): IMarkers => m as unknown as IMarkers;
const collateral = (
	r: ILockRun,
	i: 0 | 1
): { funded: boolean; payoutSpent: boolean } | undefined =>
	r.p.managers[i].assetOpeningCollateral(r.p.channelId);

describe('Asset conversion asset markers (#2151 Step 5b, section 4)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-markers-');
	after(() => s.release());

	describe('a channel converted to an asset (the plain parent)', () => {
		it('M1. the confirmation makes one marker for the record funding, funded from its report, and the next block keeps it (4, v1.1 item 3)', async () => {
			const r = await lockRun(s, 'plain');
			await adoptBoth(r);
			for (const i of [0, 1] as const) {
				const m = r.p.managers[i];
				expect(collateral(r, i), 'the marker at ' + i).to.deep.equal({
					funded: true,
					payoutSpent: false
				});
				expect(
					markersOf(m).assetFundingChannels.get(r.cand),
					'the record funding maps the channel at ' + i
				).to.equal(r.p.id);
				m.handleNewBlock(r.chain.tipHeight + 1);
				expect(collateral(r, i), 'kept at the next block at ' + i).to.not.equal(
					undefined
				);
			}
		});

		it("M2. at a start the marker is made unobserved: funded is false until the record funding's report at a height, false after forgetFinalFundingConfirmation, and true again at the next report (v1.1 item 3)", async () => {
			const r = await lockRun(s, 'plain');
			await adoptBoth(r);
			const i = r.K;
			await r.p.restart(i);
			const m = r.p.managers[i];
			m.restoreFinalOpeningBroadcasts();
			await settleLong(r.p);
			expect(collateral(r, i), 'made at the start, unobserved').to.deep.equal({
				funded: false,
				payoutSpent: false
			});
			expect(markersOf(m).assetFundingChannels.get(r.cand)).to.equal(r.p.id);
			m.observeFinalFunding(r.p.id, r.cand, r.height, false);
			expect(collateral(r, i)?.funded, 'reported at a height').to.equal(true);
			m.forgetFinalFundingConfirmation(r.p.channelId);
			expect(collateral(r, i)?.funded, 'forgotten').to.equal(false);
			m.observeFinalFunding(r.p.id, r.cand, r.height, false);
			expect(collateral(r, i)?.funded, 'reported again').to.equal(true);
		});

		it("M3. after the peer's force close on the record funding the channel counts as closing, and the chain watcher's claims mark its payout spent (4, v1.1 item 3, N3)", async () => {
			const r = await lockRun(s, 'plain');
			await adoptBoth(r);
			const i = r.K;
			const m = r.p.managers[i];
			m.observeFinalFunding(r.p.id, r.cand, r.height, false);
			const close = bitcoin.Transaction.fromBuffer(
				exitOn(r, (1 - i) as 0 | 1, r.cand)
			);
			const payout = valueOutputs(close)[0];
			const sweep = new bitcoin.Transaction();
			sweep.addInput(close.getHash(), payout);
			sweep.addOutput(DESTINATION, 1000);
			const backend = new TwoExitBackend();
			const claims: IFinalOutputClaim[] = [
				{
					outputIndex: payout,
					relativeDelay: 0,
					absoluteHeight: 0,
					tx: null,
					assetBalanceOutput: true
				}
			];
			const watcher = new ChainWatcher({
				backend,
				channelManager: m,
				missingDebounceMs: 0,
				finalOutputClaims: () => claims
			} as never);
			watcher.on('error', (): undefined => undefined);
			await watcher.start();
			const funding = bitcoin.Transaction.fromBuffer(
				r.p.broadcasts[r.K].find(
					(b) => bitcoin.Transaction.fromBuffer(b).getId() === r.cand
				)!
			);
			const out = funding.outs[r.candIndex];
			const closeAt = r.height + 1;
			backend.setTransaction(funding);
			backend.setTransaction(close);
			backend.setHistory(computeScriptHash(Buffer.from(out.script)), [
				{ txid: r.cand, height: r.height },
				{ txid: close.getId(), height: closeAt }
			]);
			const payoutScript = computeScriptHash(
				Buffer.from(close.outs[payout].script)
			);
			backend.setHistory(payoutScript, [
				{ txid: close.getId(), height: closeAt }
			]);
			backend.coins.set(payoutScript, [
				{
					txid: close.getId(),
					outputIndex: payout,
					valueSat: close.outs[payout].value,
					height: closeAt
				}
			]);
			backend.newBlock(closeAt + 2);
			const tick = async (): Promise<void> => {
				for (let n = 0; n < 60; n++)
					await new Promise((done) => setImmediate(done));
			};
			await watcher.watchFinalFundingOutput(
				r.p.channelId,
				r.cand,
				r.candIndex,
				1,
				Buffer.from(out.script),
				out.value,
				true
			);
			await tick();
			try {
				expect(closeOf(m, r.p.id)?.txid, 'the close seen').to.equal(
					close.getId()
				);
				expect(listedState(r, i)).to.equal(ChannelState.FORCE_CLOSED);
				expect(collateral(r, i), 'counted as closing').to.deep.equal({
					funded: true,
					payoutSpent: false
				});
				// The payout is swept in the next block.
				backend.setTransaction(sweep);
				backend.coins.set(payoutScript, []);
				backend.setHistory(payoutScript, [
					{ txid: close.getId(), height: closeAt },
					{ txid: sweep.getId(), height: closeAt + 1 }
				]);
				backend.newBlock(closeAt + 3);
				await tick();
				expect(collateral(r, i)?.payoutSpent, 'payout spent').to.equal(true);
			} finally {
				watcher.stop();
			}
		});

		it("M4. only a report of the record's own funding clears the marker's observed close: a report of the parent at a height keeps it (v1.2 item 9)", async () => {
			const r = await lockRun(s, 'plain');
			await adoptBoth(r);
			const i = r.K;
			const m = r.p.managers[i];
			expect(collateral(r, i), 'the record marker').to.not.equal(undefined);
			const close = bitcoin.Transaction.fromBuffer(
				exitOn(r, (1 - i) as 0 | 1, r.cand)
			);
			spent(r, i, close, r.height + 1, candidateOutpoint(r));
			expect(closeOf(m, r.p.id)?.txid, 'the close').to.equal(close.getId());
			m.observeFinalFunding(r.p.id, r.parent, r.height - 5, false);
			expect(
				closeOf(m, r.p.id)?.txid,
				"kept after the parent's report"
			).to.equal(close.getId());
		});
	});

	describe('a channel converted to bitcoin (the asset parent)', () => {
		it('M5 (expected green). a record to plain drops the opening marker at the next block', async () => {
			const r = await lockRun(s, 'asset');
			expect(collateral(r, r.K), 'the opening marker').to.not.equal(undefined);
			await adoptBoth(r);
			for (const i of [0, 1] as const) {
				r.p.managers[i].handleNewBlock(r.chain.tipHeight + 1);
				expect(collateral(r, i), 'dropped at ' + i).to.equal(undefined);
				expect(
					[...markersOf(r.p.managers[i]).assetFundingChannels.values()],
					'no funding maps it at ' + i
				).to.not.include(r.p.id);
			}
		});

		it("M6 (expected green). the old asset era's revoked commitment on the asset parent, published after a record to plain, is claimed by the asset type (4, asset-opening-claims.ts)", async () => {
			const pair = await assetTypePair(s, 0);
			const { id, devices } = pair;
			let revoked: bitcoin.Transaction | undefined;
			const htlc = await assetHtlcRound(devices, id, {
				added: () => {
					revoked = exitOf(devices[1], id);
				}
			});
			const c = buildConversion(devices, id, {
				type: 'plain',
				stateNumber: Number(htlc.settled),
				parent: openingParent(devices[0].store, id)
			});
			appendBoth(devices, c);
			const { store, root } = devices[0];
			const claims = finalChannelOutputClaims(
				{ storage: store, root },
				Buffer.from(id, 'hex'),
				revoked!,
				DESTINATION,
				1,
				undefined,
				undefined,
				(cid) => store.loadFinalChannelKind(cid)
			);
			expect(
				claims.map((x) => x.outputIndex).sort((a, b) => a - b),
				'every value output'
			).to.deep.equal(valueOutputs(revoked!));
			for (const x of claims)
				expect(assetReporting(x), 'by the asset type').to.equal(true);
		});
	});
});
