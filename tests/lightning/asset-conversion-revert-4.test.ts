/**
 * #2151 Step 6a, contract section 9 V3 as amended by v1.1 items 4 and 5:
 * the transport and the lock after a revert. Each case runs on both pairs:
 * the plain parent (a conversion to an asset) and the asset parent (to
 * bitcoin).
 *
 * - T1: quiet ends and the depth follows the parent's own watch, with the
 *   listing back to the parent's state and balances (ACT `revert`, CM
 *   `releasedDepthHeld`).
 * - T2: no lock entry (ACL `unregister`); T3: a splice_locked naming the
 *   reverted candidate is dropped with no report and no warning (CM 6543,
 *   v1.1 item 5).
 * - T4: no reconnect field names the candidate (ACT `reconnectFields`).
 * - T5: parent payments both ways, after a reconnect and after a restart
 *   of both sides (P1).
 * - T6: the cooperative close goes once the released entry is gone (ACT
 *   `refusesClose`); an asset parent whose hosts do not close asset
 *   channels is refused as an unconverted one is (#2226).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { decodeChannelReestablishMessage } from '../../src/lightning/message/channel-reestablish';
import { ASSET_CLOSE_TEXTS } from '../../src/lightning/channel/asset-close-transport';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import {
	fundingPair,
	giverSide,
	internalHash,
	kindsOf,
	MessageType,
	startFunding
} from './helpers/conversion-funding';
import { PAIR_HEIGHT, type IWireMessage } from './helpers/conversion-managers';
import {
	branchesOf,
	candidateInMempool,
	hasDepth,
	listedState,
	releasedPair,
	report,
	SCRIPT,
	settleLong,
	watchedAsset,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	DIRECTION,
	expectPayment,
	hasConversionLock,
	listingOf,
	PAIRS,
	quietOf,
	spliceLockedFor,
	warnings
} from './helpers/conversion-lock';
import {
	REVERT_BASE_TEXTS,
	revertBoth,
	revertSide
} from './helpers/conversion-revert';

const reestablishFrom =
	(i: 0 | 1) =>
	(m: IWireMessage): boolean =>
		m.from === i && m.type === MessageType.CHANNEL_REESTABLISH;

/** Reconnect; side `from`'s channel_reestablish as it left. */
async function reconnectFrom(
	x: IExitPair,
	from: 0 | 1
): Promise<ReturnType<typeof decodeChannelReestablishMessage>> {
	x.p.disconnect();
	await x.p.settle();
	const mark = x.p.link.sent.length;
	await x.p.reconnect();
	await settleLong(x.p);
	const m = x.p.link.sent.slice(mark).find(reestablishFrom(from));
	expect(m, 'the reestablish of ' + from).to.not.equal(undefined);
	return decodeChannelReestablishMessage(m!.payload, { finalTaproot: true });
}

/** The state each pair lists when ready over the parent. */
const READY = {
	plain: ChannelState.NORMAL,
	asset: ChannelState.CHANNEL_READY
} as const;

describe('Asset conversion revert 4 (#2151 Step 6a, V3: the transport and the lock)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-4-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("T1. the candidate in the mempool holds the parent's depth while released; after the revert quiet ends, the depth follows the parent's own watch, and the listing goes back to the parent's state and balances (section 6, P1)", async () => {
				const x = await releasedPair(s, kind);
				const listed = [0, 1].map((i) => listingOf(x, i as 0 | 1));
				for (const i of [x.G, x.K]) candidateInMempool(x, i);
				await settleLong(x.p);
				for (const i of [x.G, x.K])
					expect(
						hasDepth(x, i),
						'side ' + i + ': the depth is held while released'
					).to.equal(true);
				await revertBoth(x);
				for (const i of [x.G, x.K]) {
					expect(quietOf(x, i), 'side ' + i + ': quiet ends').to.equal(false);
					expect(
						hasDepth(x, i),
						'side ' +
							i +
							": the depth follows the parent's watch, which the mempool spend took"
					).to.equal(false);
				}
				// The parent back at its height, as its watch reports it.
				for (const i of [x.G, x.K]) {
					report(x, i, x.cand, undefined);
					report(x, i, x.parent, PAIR_HEIGHT, false);
					x.p.managers[i].handleFundingConfirmed(
						x.p.channelId,
						x.parent as never
					);
				}
				await settleLong(x.p);
				for (const i of [x.G, x.K]) {
					expect(
						hasDepth(x, i),
						'side ' + i + ': the parent at depth'
					).to.equal(true);
					expect(listedState(x, i), 'side ' + i + ': listed ready').to.equal(
						READY[kind]
					);
					const now = listingOf(x, i);
					expect(
						[now.localBalanceMsat, now.remoteBalanceMsat],
						'side ' + i + ": the parent's balances"
					).to.deep.equal([
						listed[i].localBalanceMsat,
						listed[i].remoteBalanceMsat
					]);
				}
			});

			it('T2. the lock entry goes at the revert (ACL unregister, section 3)', async () => {
				const x = await releasedPair(s, kind);
				for (const i of [x.G, x.K])
					expect(
						hasConversionLock(x.p.managers[i], x.p.id, x.cand),
						'side ' + i + ': the entry while released'
					).to.equal(true);
				await revertBoth(x);
				for (const i of [x.G, x.K])
					expect(
						hasConversionLock(x.p.managers[i], x.p.id, x.cand),
						'side ' + i + ': no entry after the revert'
					).to.equal(false);
			});

			it("T3. a splice_locked from the channel's peer naming the reverted candidate is dropped with no report, no warning and no disconnect, on both sides (v1.1 item 5)", async () => {
				const x = await releasedPair(s, kind);
				await revertBoth(x);
				for (const i of [x.G, x.K]) {
					const peer = (1 - i) as 0 | 1;
					const marks = {
						errors: x.p.errors[i].length,
						recycled: x.p.recycled[i].length,
						sent: x.p.link.sent.length
					};
					const raw = spliceLockedFor(x, x.cand);
					x.p.managers[i].handleMessage(
						x.p.nodeIds[peer],
						MessageType.SPLICE_LOCKED,
						raw
					);
					x.p.managers[i].handleMessage(
						x.p.nodeIds[peer],
						MessageType.SPLICE_LOCKED,
						raw
					);
					await settleLong(x.p);
					expect(
						x.p.errors[i].slice(marks.errors),
						'side ' + i + ': no report'
					).to.deep.equal([]);
					expect(
						warnings(x, i, marks.sent),
						'side ' + i + ': no warning'
					).to.deep.equal([]);
					expect(
						x.p.recycled[i].slice(marks.recycled),
						'side ' + i + ': no disconnect'
					).to.deep.equal([]);
					expect(x.p.link.connected, 'still connected').to.equal(true);
				}
			});

			it("T4. an unfunded giver's channel_reestablish names the candidate while released, and names nothing after the revert (section 3, ACT reconnectFields)", async () => {
				const p = await fundingPair(s, kind);
				const G = giverSide(p);
				const K = (1 - G) as 0 | 1;
				p.link.cutAt({ from: K, name: 'TX_SIGNATURES' });
				await startFunding(p, 0);
				p.link.clearRules();
				p.link.drop({ from: K, name: 'TX_SIGNATURES' });
				await p.reconnect();
				await settleLong(p);
				expect(kindsOf(p, G), 'the giver is unfunded').to.not.include(
					'conversion-funded'
				);
				const x: IExitPair = {
					p,
					kind,
					G,
					K,
					...branchesOf(p.stores[G], p.id)
				};
				if (kind === 'asset') for (const i of [G, K]) await watchedAsset(x, i);
				const before = await reconnectFrom(x, G);
				expect(
					before.nextFundingTxid?.equals(internalHash(x.cand)),
					"the giver's next_funding_txid names the candidate while released"
				).to.equal(true);
				for (const i of [G, K])
					expect(await revertSide(x, i), 'side ' + i + ' reverts').to.equal(
						'ok'
					);
				await settleLong(p);
				const after = await reconnectFrom(x, G);
				expect(
					after.nextFundingTxid?.toString('hex'),
					'the giver names nothing after the revert'
				).to.equal(undefined);
			});

			it('T5. parent payments go both ways after the revert, after a reconnect, and after a restart of both sides (P1)', async () => {
				const x = await releasedPair(s, kind);
				await revertBoth(x);
				const marks = [x.p.errors[0].length, x.p.errors[1].length];
				await expectPayment(x, x.G, 't5-g1');
				await expectPayment(x, x.K, 't5-k1');
				x.p.disconnect();
				await x.p.reconnect();
				await settleLong(x.p);
				await expectPayment(x, x.G, 't5-g2');
				for (const i of [0, 1] as const) await x.p.restart(i);
				for (const i of [0, 1] as const) {
					x.p.managers[i].handleNewBlock(PAIR_HEIGHT + 10);
					x.p.managers[i].restoreFinalOpeningBroadcasts();
					report(x, i, x.parent, PAIR_HEIGHT, false);
				}
				await settleLong(x.p);
				await x.p.reconnect();
				await settleLong(x.p);
				for (const i of [0, 1] as const)
					expect(
						quietOf(x, i),
						'side ' + i + ': not quiet after the start'
					).to.equal(false);
				await expectPayment(x, x.K, 't5-k2');
				await expectPayment(x, x.G, 't5-g3');
				for (const i of [0, 1] as const)
					expect(
						x.p.errors[i]
							.slice(marks[i])
							.filter(
								(e): boolean =>
									!e.startsWith('Waiting for final channel_reestablish')
							),
						'side ' + i + ': no report'
					).to.deep.equal([]);
			});

			it('T6. the cooperative close is refused while released and, after the revert, takes the ordinary final path: a plain parent sends its shutdown, an asset parent answers as an unconverted asset channel does, refused since its hosts do not close asset channels (section 3; #2226)', async () => {
				const x = await releasedPair(s, kind);
				const m = x.p.managers[x.G];
				// The pair's config has no local basepoints: the close's wallet script.
				m.setMonitorDestinationScript(SCRIPT);
				expect(
					m.initiateShutdown(x.p.channelId, SCRIPT),
					'refused while released'
				).to.deep.include({
					ok: false,
					error: REVERT_BASE_TEXTS.releasedClose
				});
				await revertBoth(x);
				const mark = x.p.link.sent.length;
				const r = m.initiateShutdown(x.p.channelId, SCRIPT);
				await settleLong(x.p);
				const sent = x.p.link.sent
					.slice(mark)
					.filter((w): boolean => w.from === x.G)
					.map((w): string => w.name);
				// The pair's hosts lack IAssetCloseHost: an asset parent's close is
				// refused, and a force close stays (#2226).
				if (kind === 'plain') {
					expect(r, 'the close goes').to.deep.include({ ok: true });
					expect(sent, 'the shutdown is sent').to.include('SHUTDOWN');
				} else
					expect(r, "the asset parent's ordinary answer").to.deep.include({
						ok: false,
						error: 'Error: ' + ASSET_CLOSE_TEXTS.unsupported
					});
			});
		});
});
