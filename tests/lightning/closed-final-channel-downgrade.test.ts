/**
 * A closed final channel over a step back to an earlier release and forth
 * again (#2439): the earlier one goes on with the claims and leaves the row
 * `final-close/` as it is, and this version ends at the same answer as one
 * that ran all the time, also where it never saw the close itself.
 *
 * The releases are not a dependency of this repository, so each suite runs
 * when its variable names an installed copy, and is skipped without it:
 *
 *   npm install --prefix "$DIR" beignet@0.47.12
 *   BEIGNET_RELEASED_0_47_12="$DIR/node_modules/beignet" \
 *     npx mocha -r ts-node/register tests/lightning/closed-final-channel-downgrade.test.ts
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { agreedAssetClose, assetClose } from './helpers/closed-asset';
import {
	PAYMENTS,
	plainClose,
	type IPlainClose,
	type Watched
} from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import { idle, sent, type ExitWorld } from './helpers/final-exit-world';
import { meet, olderAsset, olderPlain } from './helpers/older-data';
import { releasedFinal } from './helpers/released-final';

const byUs = (w: ExitWorld): unknown => w.forceClose();
const byPeer = (w: ExitWorld): unknown => w.chain.admit(w.peers);
const PAID: IPlainClose = {
	options: { payments: PAYMENTS },
	refund: [250, 7_000]
};

for (const version of ['0.47.12', '0.47.14']) {
	const at =
		process.env['BEIGNET_RELEASED_' + version.replace(/\./g, '_')] ?? '';
	(at ? describe : describe.skip)(
		`A closed final channel and beignet ${version}`,
		function () {
			this.timeout(300_000);
			let s: Scratch;
			before((): void => {
				conversionInit();
			});
			beforeEach((): void => {
				s = scratch('closed-released-');
			});
			afterEach((): void => {
				s.release();
			});

			/** The release runs the wallet for `blocks` blocks, `act` first. */
			async function back(
				x: Watched,
				blocks: number,
				act?: (w: ExitWorld) => unknown
			): Promise<void> {
				x.w.stop();
				await x.start(undefined, releasedFinal(at));
				await act?.(x.w);
				await idle();
				for (let i = 0; i < blocks; i++) await x.w.mine();
				x.w.stop();
				await x.start();
			}

			it('goes on where the release left it, and the release where it did', async () => {
				for (const act of [byUs, byPeer]) {
					const [x, twin] = [
						await plainClose(s, { ...PAID, act }),
						await plainClose(s, { ...PAID, act })
					];
					for (const [here, there] of [
						[3, 30],
						[2, 28],
						[2, 45]
					]) {
						await x.mine(here);
						await back(x, there);
						await twin.mine(here + there);
						expect(x.line, `at ${x.w.chain.height}`).to.equal(twin.line);
					}
					expect(x.line).to.contain(' sweeping over ');
					x.w.stop();
					twin.w.stop();
				}
			});

			it('has the same answer about a close that the release alone saw', async () => {
				for (const act of [byUs, byPeer]) {
					const [x, twin] = [
						await plainClose(s, PAID),
						await plainClose(s, { ...PAID, act })
					];
					for (const blocks of [25, 85, 200]) {
						await back(x, blocks, blocks === 25 ? act : undefined);
						await twin.mine(blocks);
						// Only why it closed the channel nobody knows any more.
						expect(x.line, `at ${x.w.chain.height}`).to.equal(
							twin.line.replace('local user', 'local')
						);
					}
					expect(x.line).to.contain(' resolved over ');
					x.w.stop();
					twin.w.stop();
				}
			});

			it('has it about a close by both, too', async () => {
				const together: IPlainClose = {
					before: (w) => w.closeTogether([600, 300])
				};
				const [x, twin] = [
					await plainClose(s, together),
					await plainClose(s, together)
				];
				for (const blocks of [1, 6, 100]) {
					await back(x, blocks);
					await twin.mine(blocks);
					expect(x.line).to.equal(twin.line);
				}
				expect(x.line).to.contain(' resolved over ');
			});

			it("has it about one whose data is older than its peer's (#2434), whatever the release was asked", async () => {
				for (const older of [olderPlain, olderAsset]) {
					const make = (): Promise<Watched> =>
						older(s, { rounds: [1, 1], bare: true, act: meet });
					const [x, twin] = [await make(), await make()];
					const closes = ({ chain, known }: ExitWorld): unknown =>
						chain.admit(
							known.find(
								([name]) => name === "the peer's latest commitment"
							)![1]
						);
					// The release does not read the mark of an asset channel. The server
					// does not take the old exit.
					x.w.refuse = (): string => 'min relay fee not met';
					await back(x, 2, (w) =>
						expect(w.forceClose().ok).to.equal(older === olderAsset)
					);
					x.w.refuse = undefined;
					x.w.take();
					await x.mine(2);
					await twin.mine(4);
					expect(x.line).to.equal(twin.line);
					expect(sent(x.w.take())).to.not.include('our old commitment');
					await back(x, 1, closes);
					closes(twin.w);
					await twin.mine(1);
					expect(x.line).to.equal(twin.line);
					await x.mine(8);
					await twin.mine(8);
					expect(x.line).to.equal(twin.line);
					expect(x.line).to.contain(' sweeping over ');
				}
			});

			it('has it about an asset channel, whose units the wallet host has by then', async () => {
				const closed = (): Promise<Watched> => assetClose(s, {});
				const [x, twin] = [await closed(), await closed()];
				twin.w.chain.admit(twin.w.peers);
				await idle();
				for (const blocks of [1, 1, 6]) {
					await back(x, blocks, x.w.chain.height > 200 ? undefined : byPeer);
					await twin.mine(blocks);
					expect(x.line).to.equal(twin.line);
				}
				expect(x.line).to.contain('nothing | remote asset 201 sweeping over ');

				const [agreed, both] = [
					await agreedAssetClose(s, { side: 0 }),
					await agreedAssetClose(s, { side: 0 })
				];
				for (const blocks of [1, 6]) {
					await back(agreed, blocks);
					await both.mine(blocks);
					expect(agreed.line).to.equal(both.line);
				}
				expect(agreed.line).to.contain(' over ');
			});
		}
	);
}
