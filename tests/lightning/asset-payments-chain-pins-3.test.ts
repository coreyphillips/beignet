/**
 * #2187 Step 6a: pins of the mutation check's survivors in the update
 * transport and the deadline arm's round reads (the worker's
 * mutants-<head>.log names each), on 4b's node pair and two channel
 * managers (helpers/conversion-managers.ts). S is the opener.
 *
 * - K15 (v1.1 SHOULD-4, NIT-3): S's own fee round formed with R away, then
 *   S's exit: at the next block the transport no longer keeps the channel.
 * - K16 (section 2 c): R's round with its add, R's offer withheld, stands
 *   on S as the round in progress with no offer of S's: S's committed HTLC
 *   a in the window gives no exit at a's E - 18; at a's E + 6 S exits.
 * - K17 (section 2 c): S's round past S's offer fails R's HTLC b, which has
 *   the id of S's own HTLC a: a stays in the round's next state, so S
 *   exits at a's E - 18. In a wallet that waits for the word of its peer
 *   (#2434) it does so once R has spoken.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { decodeCustomMessage } from '../../src/lightning/message/custom';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import { scratch } from './helpers/channel-type-pairs';
import {
	conversionPair,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { PHASE, fee, withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	nextIdOf,
	profileAdd,
	requestExit
} from './helpers/asset-payments-outbox';
import {
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { broadcastsOf, carrierOf } from './helpers/asset-payments-chain';

const REASON = Buffer.from('10070000', 'hex');

const phaseOf = (m: IWireMessage): number | undefined =>
	m.name === 'asset_update'
		? decodeCustomMessage(m.payload).payload[41]
		: undefined;

/** Two managers of a generation 5 channel of the profile, both hosts declaring the version. */
async function managers(s: ReturnType<typeof scratch>): Promise<{
	p: IConversionPair;
	S: 0 | 1;
	R: 0 | 1;
	tip: number;
	at(h: number): Buffer[];
}> {
	const p = await conversionPair(s, 'asset', {
		generations: [5, 5],
		payments: true
	});
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
	const S = p.opener,
		R = (1 - S) as 0 | 1;
	const tip = (p.managers[S] as unknown as { _currentBlockHeight: number })
		._currentBlockHeight;
	const sent = broadcastsOf(p.managers[S]);
	return {
		p,
		S,
		R,
		tip,
		at(h: number): Buffer[] {
			(
				p.managers[S].checkFinalHtlcDeadlines.bind(p.managers[S]) as (
					...a: unknown[]
				) => void
			)(h, 18, 6, undefined, (): boolean => false);
			return sent;
		}
	};
}

describe('Routed asset payments: pins of the Step 6a transport keep and round reads (#2187 Step 6a, K15 to K17)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-pins-3-');
	let close: (() => void) | undefined;
	afterEach(() => {
		close?.();
		close = undefined;
		s.release();
	});

	// H4 (an exit does not end the transport's keep).
	it("K15. S's own fee round formed with R away, then S's exit: at the next block the transport no longer keeps the channel", async () => {
		await withPaymentsSwitch(async () => {
			const w: IProfileNodePair = await profileNodePair(s, { generation: 5 });
			close = (): void => w.close();
			const S = w.sender.side;
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5000n,
				description: 'chain pins 3',
				hold: true
			});
			payInvoice(w, inv, { wireAmountMsat: carrierOf(0) });
			await w.settle();
			w.p.link.drop((m) => m.from === S);
			void (
				w.sender.manager as ChannelManager & {
					startAssetSpliceUpdate(id: Buffer, c: unknown[]): Promise<unknown>;
				}
			)
				.startAssetSpliceUpdate(w.p.channelId, [fee(400)])
				.catch(() => undefined);
			await w.settle();
			w.cut();
			w.p.link.clearRules();
			const kept = (
				w.sender.manager as unknown as {
					assetUpdates: { outboxed: Set<string> };
				}
			).assetUpdates.outboxed;
			expect(kept.has(w.p.id)).to.equal(true);
			requestExit(w.p.stores[S], w.p.id);
			const tip = (
				w.sender.manager as unknown as { _currentBlockHeight: number }
			)._currentBlockHeight;
			await w.jump(tip + 1);
			expect(kept.has(w.p.id)).to.equal(false);
		});
	});

	// X9 (the stalled round without this side's offer stage).
	it("K16. R's round with its add, R's offer withheld: on S it is the round in progress with no offer of S's, and S's HTLC a gives no exit at a's E - 18; at a's E + 6 S exits", async () => {
		await withPaymentsSwitch(async () => {
			const x = await managers(s);
			const { p, S, R, tip } = x;
			const a = nextIdOf(p.stores[S], p.id);
			expect(
				profileAdd(p.managers[S], p.channelId, a, 1, { cltvExpiry: tip + 144 })
					.ok
			).to.equal(true);
			await settleLong(p);
			p.link.drop((m) => m.from === R && phaseOf(m) === PHASE.authorization);
			const b = nextIdOf(p.stores[R], p.id);
			expect(
				profileAdd(p.managers[R], p.channelId, b, 2, { cltvExpiry: tip + 300 })
					.ok
			).to.equal(true);
			await settleLong(p);
			const head = p.stores[S].assetSpliceUpdateHead(p.id);
			expect(head.inProgress?.changes.map((c) => c.kind)).to.deep.equal([
				'add'
			]);
			expect(
				assetUpdateHistory(p.stores[S], p.id).stages.has(
					head.nextNumber + '/offer'
				)
			).to.equal(false);
			expect(x.at(tip + 144 - 18)).to.have.length(0);
			expect(x.at(tip + 144 + 5)).to.have.length(0);
			expect(x.at(tip + 144 + 6)).to.have.length(1);
		});
	});

	// H5 (a resolution of the other side's HTLC removes this side's HTLC of
	// the same id from the round's next state).
	const exitsInTheWindow = async (waits: boolean): Promise<void> => {
		await withPaymentsSwitch(async () => {
			const x = await managers(s);
			const { p, S, R, tip } = x;
			const a = nextIdOf(p.stores[S], p.id);
			expect(
				profileAdd(p.managers[S], p.channelId, a, 1, { cltvExpiry: tip + 144 })
					.ok
			).to.equal(true);
			await settleLong(p);
			const b = nextIdOf(p.stores[R], p.id);
			expect(b).to.equal(a);
			expect(
				profileAdd(p.managers[R], p.channelId, b, 2, { cltvExpiry: tip + 300 })
					.ok
			).to.equal(true);
			await settleLong(p);
			// R's commitments and revocation are held: S signs for R and goes
			// no further.
			p.link.hold(
				(m) =>
					m.from === R &&
					(m.name === 'START_BATCH' ||
						m.name === 'COMMITMENT_SIGNED' ||
						m.name === 'REVOKE_AND_ACK')
			);
			expect(p.managers[S].failHtlc(p.channelId, b, REASON).ok).to.equal(true);
			await settleLong(p);
			const head = p.stores[S].assetSpliceUpdateHead(p.id);
			expect(head.inProgress?.changes.map((c) => c.kind)).to.deep.equal([
				'fail'
			]);
			expect(
				assetUpdateHistory(p.stores[S], p.id).stages.has(
					head.nextNumber + '/offer'
				)
			).to.equal(true);
			const manager = p.managers[S] as unknown as {
				config: { finalPaymentLimit?: () => null };
				finalTransport: { heardAt(): number | undefined };
			};
			if (waits) {
				manager.config.finalPaymentLimit = (): null => null;
				manager.finalTransport.heardAt = (): undefined => undefined;
				const key = 'final-exit-wanted/' + p.id;
				const counted = (): unknown => p.stores[S].loadMetadataByPrefix(key);
				x.at(tip + 144 - 25);
				expect(counted()).to.deep.equal([]);
				x.at(tip + 144 - 24);
				const value = JSON.stringify({ [`local/${a}`]: tip + 144 - 24 });
				expect(counted()).to.deep.equal([{ key, value }]);
				expect(x.at(tip + 144 - 18)).to.have.length(0);
				manager.finalTransport.heardAt = (): number => 0;
			} else expect(x.at(tip + 144 - 19)).to.have.length(0);
			expect(x.at(tip + 144 - 18)).to.have.length(1);
		});
	};
	it("K17. S's round past its offer fails R's HTLC b, of the id of S's HTLC a: S exits at a's E - 18", () =>
		exitsInTheWindow(false));
	it('K17. The same in a wallet that waits for the word of its peer (#2434), from 6 blocks before on: S exits once R has spoken', () =>
		exitsInTheWindow(true));
});
