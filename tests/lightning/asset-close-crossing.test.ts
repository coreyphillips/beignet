/**
 * A cooperative close of an asset channel that crosses a splice, or a switch
 * to bitcoin, that the other side begins. The close cannot be taken back, so
 * what is not agreed yet ends and the close goes on by itself: with no block,
 * no reconnect and no wait for the two minutes a proposal lives. What a side
 * has signed for release is never given up.
 */
import { expect } from 'chai';
import { ChannelErrorCode } from '../../src/lightning/channel/channel-actions';
import { encodeShutdownMessage } from '../../src/lightning/message/channel-close';
import { MessageType } from '../../src/lightning/message/types';
import { closed, run, SCRIPTS, type IRun } from './helpers/asset-close-run';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { scratch } from './helpers/channel-type-pairs';
import { cross, sentOf } from './helpers/close-messages';
import { releasedEntry } from './helpers/conversion-funding';
import {
	agreeOnTerms,
	attemptOf,
	startConversion,
	type WireMatch
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	installRecordSplice,
	RECORD_SPLICE
} from './helpers/record-splice-host';

const SIDES = [0, 1] as const;

interface ISplices {
	negotiating(id: string): boolean;
	endForClose?(id: string): void;
}

describe('A cooperative close of an asset channel that crosses', function () {
	this.timeout(120_000);
	const s = scratch('asset-close-crossing-');
	afterEach((): void => s.release());

	const splices = (r: IRun, i: 0 | 1): ISplices =>
		(r.p.managers[i] as unknown as { assetSplice: ISplices }).assetSplice;

	describe("the other side's splice", () => {
		interface ISpliceRun extends IRun {
			/** What each side's splice host was asked. */
			asked: ReturnType<typeof installRecordSplice>;
			begin(i: 0 | 1): Promise<unknown>;
		}
		async function spliceRun(): Promise<ISpliceRun> {
			const r = await run(s, 'era');
			const asked = installRecordSplice(r.p, 'cross');
			return {
				...r,
				asked,
				begin: (i): Promise<unknown> =>
					r.p.managers[i]
						.startAssetSplice(r.p.channelId, {
							fundingFeeratePerkw: RECORD_SPLICE.feerate,
							minimumDepth: 3
						})
						.catch((error: Error) => error)
			};
		}
		const crossing = (
			r: ISpliceRun,
			S: 0 | 1,
			first: 0 | 1
		): ReturnType<typeof cross> =>
			cross(r.p, {
				begin: () => r.begin(S),
				closer: (1 - S) as 0 | 1,
				script: SCRIPTS[1 - S],
				read: 0,
				first
			});

		for (const S of SIDES)
			for (const first of ['stfu', 'shutdown'] as const)
				it(`of side ${S}, whose ${first} is read first: the splice ends and the close goes on`, async () => {
					await withPaymentsSwitch(async () => {
						const r = await spliceRun();
						const C = (1 - S) as 0 | 1;
						const mark = r.p.link.sent.length;
						expect(await crossing(r, S, first === 'stfu' ? S : C)).to.include({
							ok: true
						});
						closed(r);
						expect(splices(r, S).negotiating(r.p.id)).to.equal(false);
						expect(sentOf(r.p, mark, 'TX_ABORT')).to.deep.equal([
							`${C}:TX_ABORT`
						]);
						expect(sentOf(r.p, mark, 'SHUTDOWN').sort()).to.deep.equal([
							'0:SHUTDOWN',
							'1:SHUTDOWN'
						]);
						expect(r.p.errors[C]).to.deep.equal([]);
						expect(r.p.errors[S]).to.deep.equal([
							'Asset splice ended: the channel is closing'
						]);
						expect(r.p.recycled).to.deep.equal([[], []]);
					});
				});

		for (const S of SIDES)
			it(`of side ${S}, though a closing side of an earlier version does not answer the stfu`, async () => {
				await withPaymentsSwitch(async () => {
					const r = await spliceRun();
					const C = (1 - S) as 0 | 1;
					r.p.link.hold('STFU');
					const begun = r.begin(S);
					await settleLong(r.p);
					r.p.link.clearRules();
					r.p.link.drop({ from: C, name: 'TX_ABORT' });
					r.p.managers[C].initiateShutdown(r.p.channelId, SCRIPTS[C]);
					r.p.link.release();
					await settleLong(r.p);
					await begun;
					closed(r);
				});
			});

		for (const S of SIDES)
			it(`of side ${S}, though it is of an earlier version and does not end it at our shutdown`, async () => {
				await withPaymentsSwitch(async () => {
					const r = await spliceRun();
					const C = (1 - S) as 0 | 1;
					splices(r, S).endForClose = (): void => undefined;
					const mark = r.p.link.sent.length;
					await crossing(r, S, C);
					closed(r);
					expect(sentOf(r.p, mark, 'TX_ABORT')).to.deep.equal([
						`${C}:TX_ABORT`,
						`${S}:TX_ABORT`
					]);
					// The stored one, once more when the splice has ended there.
					const told = r.p.link.sent
						.slice(mark)
						.filter((m) => m.from === C && m.name === 'SHUTDOWN')
						.map((m) => m.payload.toString('hex'));
					expect(told).to.have.length(2);
					expect(told[0]).to.equal(told[1]);
					expect(r.p.errors[C]).to.deep.equal([]);
				});
			});

		/** Side 0's splice is held at `held`, and it reads a `shutdown` of side 1. */
		async function shutdownAt(held: WireMatch): Promise<ISpliceRun> {
			const r = await spliceRun();
			r.p.link.hold(held);
			void r.begin(0);
			await settleLong(r.p);
			expect(r.p.link.held).to.not.deep.equal([]);
			r.p.managers[0].handleMessage(
				r.p.nodeIds[1],
				MessageType.SHUTDOWN,
				encodeShutdownMessage({
					channelId: r.p.channelId,
					scriptPubkey: SCRIPTS[1]
				})
			);
			await settleLong(r.p);
			r.p.link.clearRules();
			r.p.link.release();
			await settleLong(r.p);
			return r;
		}

		it('while both still agree on it: the peer hears of the end, and the close goes on', async () => {
			await withPaymentsSwitch(async () => {
				const r = await shutdownAt('asset_splice:0');
				expect(
					r.p.link.sent.some((m) => m.from === 0 && m.name === 'TX_ABORT')
				).to.equal(true);
				closed(r);
			});
		});

		it('but not one that a side has signed for release: the splice is funded, and the close waits for it', async () => {
			await withPaymentsSwitch(async () => {
				const r = await shutdownAt('asset_splice:1');
				expect(
					r.p.link.sent.some((m) => m.name === 'TX_ABORT'),
					'nothing is given up'
				).to.equal(false);
				for (const i of SIDES) {
					expect(splices(r, i).negotiating(r.p.id)).to.equal(true);
					expect(r.asked[i].map((c) => String(c))).to.not.include(
						'abandonSplice'
					);
				}
				expect(
					r.p.stores[0].loadFinalSimpleClose(r.p.id)!.localTransaction
				).to.equal(undefined);
			});
		});
	});

	describe("the other side's switch to bitcoin", () => {
		async function switchRun(): Promise<IRun> {
			const r = await run(s, 6, { fundingSigner: 'sign' });
			agreeOnTerms(r.p);
			return r;
		}
		const begin = (r: IRun, i: 0 | 1) => (): void =>
			void startConversion(r.p.managers[i], r.p.channelId, {
				reference: Buffer.alloc(8, 0x31)
			}).catch(() => undefined);

		for (const S of SIDES)
			for (const read of [0, 1, 2, 3])
				it(`of side ${S}, after ${read} of its messages: the switch ends and the close goes on`, async () => {
					await withPaymentsSwitch(async () => {
						const r = await switchRun();
						const C = (1 - S) as 0 | 1;
						expect(
							await cross(r.p, {
								begin: begin(r, S),
								closer: C,
								script: SCRIPTS[C],
								read,
								first: S
							})
						).to.include({ ok: true });
						closed(r);
						for (const m of r.p.managers)
							expect(attemptOf(m, r.p.id)).to.equal(undefined);
						expect(r.p.recycled).to.deep.equal([[], []]);
					});
				});

		it('when the giver has released it: the taker refuses to close, and the switch goes through', async () => {
			await withPaymentsSwitch(async () => {
				const r = await switchRun();
				const { p } = r;
				p.link.hold('TX_SIGNATURES');
				begin(r, 0)();
				await settleLong(p);
				const giver = p.link.held[0].from;
				const taker = (1 - giver) as 0 | 1;
				expect(
					p.managers[taker].initiateShutdown(p.channelId, SCRIPTS[taker])
				).to.include({ ok: false, code: ChannelErrorCode.BUSY });
				expect(p.stores[taker].loadFinalSimpleClose(p.id)).to.equal(null);
				p.link.clearRules();
				p.link.release();
				await settleLong(p);
				for (const m of p.managers)
					expect(!!releasedEntry(m, p.id)).to.equal(true);
			});
		});
	});
});
