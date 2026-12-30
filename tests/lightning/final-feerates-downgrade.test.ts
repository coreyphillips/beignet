/**
 * A node of this version under mainnet's rules against one of an earlier
 * release, each as the opener and as the acceptor of a plain final channel:
 * the feerates it opens with, the updates it sends, payments both ways across
 * them, a payment that crosses the most its opener can send, and one that
 * crosses the start of a splice.
 *
 * The releases are not a dependency of this repository, so each suite runs
 * when its variable names an installed copy, and is skipped without it:
 *
 *   npm install --prefix "$DIR" beignet@0.47.11
 *   BEIGNET_RELEASED_0_47_11="$DIR/node_modules/beignet" \
 *     npx mocha -r ts-node/register tests/lightning/final-feerates-downgrade.test.ts
 */
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { FeatureFlags } from '../../src/lightning/features/flags';
import { MessageType } from '../../src/lightning/message/types';
import { PaymentStatus } from '../../src/lightning/node/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { ERA_SPLICE_OUT } from './helpers/conversion-lock';
import { conversionInit } from './helpers/conversion-managers';
import {
	channelOf,
	mineOnBoth,
	openPlainChannel,
	readyChannel,
	type ILifeSide,
	type ILiveNodes
} from './helpers/final-life';
import { offeredRates, SetEstimate } from './helpers/final-rates';
import { releasedFinal } from './helpers/released-final';

for (const version of ['0.47.10', '0.47.11']) {
	const at =
		process.env['BEIGNET_RELEASED_' + version.replace(/\./g, '_')] ?? '';
	(at ? describe : describe.skip)(
		`A plain final channel with beignet ${version}`,
		function () {
			this.timeout(120_000);
			let s: Scratch;
			const lives: ILiveNodes[] = [];
			before((): void => {
				conversionInit();
			});
			beforeEach((): void => {
				s = scratch('final-rates-old-');
			});
			afterEach((): void => {
				for (const live of lives.splice(0)) live.close();
				s.release();
			});

			const opened = async (
				sides: readonly [ILifeSide, ILifeSide]
			): Promise<ILiveNodes> => {
				const live = await openPlainChannel(s, {}, sides);
				lives.push(live);
				await readyChannel(live);
				return live;
			};
			/** Side `from` pays an invoice of the other. */
			const pay = (
				live: ILiveNodes,
				from: 0 | 1,
				sats: number
			): (() => void) => {
				const [payer, payee] = [
					live.nodes[from].node,
					live.nodes[1 - from].node
				];
				const { bolt11 } = payee.createInvoice({
					amountMsat: BigInt(sats) * 1000n,
					description: 'rates'
				});
				const { paymentHash } = payer.sendPayment(bolt11);
				return (): void => {
					expect(payer.getPayment(paymentHash)?.status).to.equal(
						PaymentStatus.COMPLETED
					);
				};
			};
			/** Both sides hold the channel at `rate`, and can leave it by themselves. */
			const agreed = (live: ILiveNodes, rate: number): void => {
				const id = channelOf(live);
				const [a, b] = live.wallets.map(
					({ store }) => store.loadFinalUpdateStatus(id)!
				);
				for (const status of [a, b]) {
					expect(status.feeratePerKw).to.equal(rate);
					expect(status.pending).to.equal(null);
					expect(status.htlcs).to.have.length(0);
				}
				expect(a.localBalanceMsat).to.equal(b.remoteBalanceMsat);
				expect(b.localBalanceMsat).to.equal(a.remoteBalanceMsat);
				for (const { store } of live.wallets) {
					const [{ exit }] = store.loadFinalFundingExits(id);
					const paid = live.chains[0].accept(Transaction.fromBuffer(exit));
					// The anchor of a side that has nothing is left out.
					expect(paid.fee).to.be.within(
						Math.floor((968 * rate) / 1000),
						Math.floor((968 * rate) / 1000) + 330
					);
				}
				expect(
					live.nodes.map((n): string[] => n.errors),
					'errors of either node'
				).to.deep.equal([[], []]);
			};
			const updates = (live: ILiveNodes): number =>
				live.sent.filter((m): boolean => m.type === MessageType.UPDATE_FEE)
					.length;

			it("that this version opens, at the estimate's rates, and moves with it", async () => {
				const estimate = new SetEstimate(5);
				const live = await opened([
					{ rules: true, feeEstimator: estimate },
					{ release: releasedFinal(at) }
				]);
				expect(offeredRates(live)).to.deep.equal([1250, 1250]);
				pay(live, 0, 100_000);
				await live.pump();
				agreed(live, 1250);
				let sent = 0;
				for (const [satPerVbyte, rate] of [
					[50, 2500],
					[1, 253],
					[4, 1000]
				]) {
					estimate.satPerVbyte = satPerVbyte;
					// A payment of the earlier release meets the update on its way.
					for (const chain of live.chains) chain.mine();
					await live.pump((): boolean => updates(live) > sent);
					expect(updates(live)).to.equal(++sent);
					const paid = [pay(live, 1, 1000)];
					await live.pump();
					paid.push(pay(live, 0, 1010));
					await live.pump();
					for (const done of paid) done();
					agreed(live, rate);
					await mineOnBoth(live, undefined, 6);
				}
				// Both sides come back from a lost connection with it.
				live.reconnect();
				await live.pump();
				const paid = [pay(live, 0, 2000), pay(live, 1, 2000)];
				await live.pump();
				for (const done of paid) done();
				agreed(live, 1000);
			});

			it('that it opens at its 253, and moves by hand', async () => {
				const live = await opened([
					{ release: releasedFinal(at) },
					// The acceptor's own estimate is far away, and moves nothing.
					{ rules: true, feeEstimator: new SetEstimate(50) }
				]);
				expect(offeredRates(live)).to.deep.equal([253, 253]);
				pay(live, 0, 100_000);
				await live.pump();
				await mineOnBoth(live, undefined, 7);
				expect(updates(live)).to.equal(0);
				agreed(live, 253);
				const id = Buffer.from(channelOf(live), 'hex');
				for (const rate of [2500, 1000]) {
					expect(live.nodes[0].node.updateChannelFee(id, rate)).to.include({
						ok: true
					});
					const paid = [pay(live, 1, 1000)];
					await live.pump();
					paid.push(pay(live, 0, 1000));
					await live.pump();
					for (const done of paid) done();
					agreed(live, rate);
				}
			});

			const older = (): ILifeSide => ({ release: releasedFinal(at) });
			for (const [name, sides, closes] of [
				[
					'this version takes the payment from its opener',
					(): [ILifeSide, ILifeSide] => [older(), {}],
					false
				],
				[
					'it takes the payment from an opener under the rules, which keeps room',
					(): [ILifeSide, ILifeSide] => [
						{ rules: true, feeEstimator: new SetEstimate(1) },
						older()
					],
					false
				],
				[
					'it closes by force on an opener without them, as it always did',
					(): [ILifeSide, ILifeSide] => [{}, older()],
					true
				]
			] as const)
				it(`the most that the opener can send crosses a payment: ${name}`, async () => {
					const live = await opened(sides());
					pay(live, 0, 100_000);
					await live.pump();
					const most = live.wallets[0].store.loadFinalUpdateStatus(
						channelOf(live)
					)!.spendableOutboundMsat;
					const paid = [pay(live, 0, Number(most / 1000n)), pay(live, 1, 1000)];
					await live.pump();
					if (closes)
						expect(live.nodes[1].errors.join()).to.match(
							/HTLC would spend the channel reserve/
						);
					else {
						for (const done of paid) done();
						agreed(live, 253);
					}
				});

			/** Both managers can splice with each other. Returns which of them ask for a new connection. */
			const peersOf = (live: ILiveNodes): number[] => {
				const asked: number[] = [];
				for (const i of [0, 1] as const) {
					const features = FeatureFlags.fromBuffer(
						live.nodes[1 - i].node.getLocalFeatures().toBuffer()
					);
					const manager = live.nodes[i].node.getChannelManager();
					// The splice spends no coin of the wallet, so there is nothing to sign.
					manager.setFundingProvider({
						resolveFinalSpliceInputs:
							async () =>
							(_tx: unknown, indices: readonly number[]): Buffer[][] =>
								indices.map((): Buffer[] => [])
					} as never);
					Object.assign(manager, {
						peerManager: {
							getPeer: (): object => ({
								getRemoteInit: (): object => ({ features })
							}),
							sendToPeer: (_: string, type: number, payload: Buffer): void => {
								live.sent.push({ from: i, type, payload });
							},
							recyclePeer: (): void => {
								asked.push(i);
							}
						}
					});
				}
				return asked;
			};
			for (const [name, sides, asks] of [
				[
					'this version sends it, and makes the connection again',
					(): [ILifeSide, ILifeSide] => [{}, older()],
					[0]
				],
				[
					'it sends it, and both wait for the next connection, as before',
					(): [ILifeSide, ILifeSide] => [older(), {}],
					[]
				]
			] as const)
				it(`a payment crosses the start of a splice: ${name}`, async () => {
					const live = await opened(sides());
					const id = channelOf(live);
					const asked = peersOf(live);
					const splice = async (): Promise<void> => {
						live.nodes[1].node
							.getChannelManager()
							.startFinalSplice(Buffer.from(id, 'hex'), ERA_SPLICE_OUT);
						await live.pump();
					};
					pay(live, 0, 100_000);
					await live.pump();
					const done = pay(live, 0, 1000);
					await splice();
					expect(asked).to.deep.equal(asks);
					const waiting = (): unknown[] =>
						live.wallets.map(
							({ store }) => store.loadFinalUpdateStatus(id)!.pending
						);
					expect(waiting()[0], 'the payment waits').to.not.equal(null);
					live.reconnect();
					await live.pump();
					done();
					expect(waiting()).to.deep.equal([null, null]);
					await splice();
					for (const { store } of live.wallets)
						expect(
							store.loadFinalSpliceAttempts(id).at(-1)!.funded,
							'the splice, started again'
						).to.be.a('string');
				});
		}
	);
}
