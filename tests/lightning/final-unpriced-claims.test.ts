/**
 * Under mainnet's rules, what can wait is given no feerate before a server has
 * told one in this run: a wallet starts with numbers that it makes up, and the
 * wallet host keeps the first payout that it makes. This side's own output
 * goes at the estimate, or at 10 sat/vB where there is none 144 blocks after
 * it could be claimed and 3 blocks into the run. A balance with an asset that
 * the peer revoked waits 3 blocks, and none once half of the peer's delay is
 * over. The log says once in a run what waits. What has a deadline waits for
 * nothing. With an estimate, the delayed output of an asset payment's claim pays
 * the live rate.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { matchedAssetPayoutViews } from '../../src/lightning/chain/asset-splice-output-view';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { keepRules } from './helpers/asset-payments-crowd';
import {
	children,
	claimFee,
	paid,
	pkg,
	raiseWorld,
	stall,
	type IRaiseWorld
} from './helpers/asset-payments-raise';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	outpointOf,
	pay,
	payBalances,
	type IOutpoint
} from './helpers/asset-payments-sponsor';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	type ExitWorld,
	type IExitWorldOptions
} from './helpers/final-exit-world';
import { SetEstimate } from './helpers/final-rates';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe("Mainnet's rules: claims without an estimate of the feerate", function () {
	this.timeout(120_000);
	const s = scratch('final-unpriced-claims-');
	before(() => conversionInit());
	/** The outputs that a node's log says wait. */
	const waiting = (
		logs: readonly { action: string; data?: Record<string, unknown> }[]
	): unknown[] =>
		logs
			.filter(({ action }) => action === 'claim_waits_for_estimate')
			.map(({ data }) => data!.output);

	describe('on a plain channel', () => {
		afterEach(() => s.release());

		const start = async (
			options: Partial<IExitWorldOptions> = {}
		): Promise<ExitWorld> => {
			const w = exitWorld(s, { rules: true, ...options });
			w.estimate.satPerVbyte = null;
			await w.start();
			w.take();
			return w;
		};
		const own = (tx: Transaction): number =>
			Math.max(...tx.outs.map(({ value }) => value));
		/** The sends of `name` since the last call, as [height, sat/vB]. */
		const sends = (w: ExitWorld, name: string): [number, number][] =>
			w
				.take()
				.filter(({ what }) => what === name)
				.map(({ height, fee, tx }) => [
					height,
					Math.round(fee! / tx!.virtualSize())
				]);

		it("holds back this side's output of the peer's commitment, until one comes", async () => {
			const w = await start();
			await w.mine(w.peers);
			const claim = w.claimOf(w.peers, own(w.peers));
			await w.block(5);
			expect(sends(w, claim)).to.deep.equal([]);
			const index = w.peers.outs.findIndex((o) => o.value === own(w.peers));
			expect(waiting(w.logs)).to.deep.equal([`${w.peers.getId()}:${index}`]);
			w.estimate.satPerVbyte = 3;
			// The rule of the openings: at most two hours old.
			w.estimate.ageMs = 2 * 3_600_000 + 1_000;
			await w.block();
			expect(sends(w, claim), 'an old one').to.deep.equal([]);
			w.estimate.ageMs = 0;
			await w.block();
			expect(sends(w, claim)).to.deep.equal([[w.chain.height, 3]]);
		});

		it('holds back its own delayed output', async () => {
			const w = await start();
			await w.mine(w.ours);
			const claim = w.claimOf(w.ours, own(w.ours));
			const { remoteToSelfDelay } = w.store.loadFinalOpeningSession(
				w.id
			)!.terms;
			w.chain.height += remoteToSelfDelay - 3;
			await w.block(5);
			expect(sends(w, claim)).to.deep.equal([]);
			w.estimate.satPerVbyte = 3;
			await w.block();
			expect(sends(w, claim)).to.deep.equal([[w.chain.height, 3]]);
		});

		it('sends it at 10 sat/vB after 144 blocks, also where no run lasts as long', async () => {
			const w = await start();
			await w.mine(w.peers);
			const mined = w.chain.height;
			const claim = w.claimOf(w.peers, own(w.peers));
			for (const n of [60, 60, 23]) {
				await w.block(n);
				if (n === 23) break;
				w.stop();
				await w.start();
			}
			expect(w.chain.height).to.equal(mined + 143);
			expect(sends(w, claim)).to.deep.equal([]);
			expect(waiting(w.logs).length, 'one line in each run').to.equal(3);
			await w.block();
			expect(sends(w, claim)).to.deep.equal([[mined + 144, 10]]);
		});

		for (const estimate of [undefined, 4])
			it(`gives an estimate 3 blocks to come after a month away${
				estimate ? ', and goes by it' : ''
			}`, async () => {
				const w = await start();
				await w.mine(w.peers);
				const claim = w.claimOf(w.peers, own(w.peers));
				w.stop();
				w.chain.height += 4_000;
				await w.start();
				await w.block(2);
				expect(sends(w, claim)).to.deep.equal([]);
				if (estimate) w.estimate.satPerVbyte = estimate;
				await w.block();
				expect(sends(w, claim)).to.deep.equal([
					[w.chain.height, estimate ?? 10]
				]);
			});

		it('claims a payment and a revoked balance at once', async () => {
			const w = await start({
				payments: [{ received: true, sat: 20_000, expiry: 400 }]
			});
			await w.mine(w.peers);
			expect(sends(w, w.claimOf(w.peers, 20_000))).to.deep.equal([
				[w.chain.height, 10]
			]);
			expect(waiting(w.logs).length, "this side's balance").to.equal(1);
			w.stop();
			s.release();
			const old = await start({ payments: [{ sat: 20_000, expiry: 400 }] });
			await old.mine(old.peersOld);
			const theirs = old.peersOld.outs
				.map(({ value }) => value)
				.filter((v) => v !== own(old.peersOld) && v !== 330);
			expect(theirs.length).to.equal(1);
			expect(sends(old, old.claimOf(old.peersOld, theirs[0]))).to.deep.equal([
				[old.chain.height, 10]
			]);
		});
	});

	describe('on an asset channel', () => {
		withAssetOpens();
		let world: IRaiseWorld | undefined;
		afterEach(() => {
			world?.close();
			world = undefined;
			s.release();
		});

		interface IUnpriced extends IRaiseWorld {
			/** What R's server says. */
			estimate: SetEstimate;
			/** What R's host was asked to pay a balance out at, as "<output> <sat/vB>". */
			asked: string[];
		}
		/** Both sides under the rules, S's server at 1 sat/vB and R's without an estimate. */
		const start = async (coins: number[] = []): Promise<IUnpriced> => {
			const estimates = [new SetEstimate(1), new SetEstimate(1)];
			const c = (world = await raiseWorld(s, {
				generation: 6,
				coins: { R: coins },
				beforeRestore: (node, i) => {
					(node as Any).feeEstimator = estimates[i];
				}
			}));
			payBalances(c);
			for (const i of [0, 1] as const) keepRules(c, i);
			const estimate = estimates[c.R];
			estimate.satPerVbyte = null;
			const asked: string[] = [];
			const host = c.w.p.dualFunding[c.R] as Any;
			const payout = host.recoverOutput;
			host.recoverOutput = async (ctx: Any): Promise<unknown> => {
				asked.push(`${ctx.outputIndex} ${ctx.feeRate}`);
				return payout(ctx);
			};
			return Object.assign(c, { estimate, asked });
		};
		/** The rate of a claim on R's side, in sat/vB. */
		const rateOf = (c: IRaiseWorld, tx: Transaction): number =>
			Math.round(claimFee(c, c.R, tx) / tx.virtualSize());

		it("asks the host for no payout of this side's balance until one comes, and then once", () =>
			withPaymentsSwitch(async () => {
				const c = await start();
				const h = await c.mine(c.exit(c.S));
				for (let n = 1; n < 6; n++) await stall(c, h + n);
				expect(c.asked).to.deep.equal([]);
				expect(waiting(c.node(c.R).getActionLog()).length).to.equal(1);
				c.estimate.satPerVbyte = 20;
				await stall(c, h + 6);
				// It is never signed again, so it goes 1 sat/vB above the estimate.
				expect(c.asked.map((x) => x.split(' ')[1])).to.deep.equal(['21']);
				c.estimate.satPerVbyte = 40;
				await stall(c, h + 7);
				expect(c.asked.length, 'the host keeps its payout').to.equal(1);
			}));

		/** S's first commitment, revoked, and in a block. */
		const revoked = async (
			c: IUnpriced
		): Promise<{ h: number; at: number; delay: number }> => {
			const { S, R } = c;
			const { id } = c.w.p;
			const old = Transaction.fromBuffer(
				c.store(S).loadFinalFundingExits(id)[0].exit
			);
			await pay(c, 0, true);
			const [{ view }] = matchedAssetPayoutViews(c.store(R), id, old);
			return {
				h: await c.mine(old),
				at: view.outputMap.toLocal!,
				delay: view.toSelfDelay
			};
		};

		it('asks for a balance that the peer revoked after 3 blocks, at 10 sat/vB', () =>
			withPaymentsSwitch(async () => {
				const c = await start();
				const { h, at } = await revoked(c);
				await stall(c, h + 1);
				expect(c.asked).to.deep.equal([]);
				await stall(c, h + 2);
				expect(c.asked).to.deep.equal([`${at} 10`]);
				const said = waiting(c.node(c.R).getActionLog()).map(String);
				expect(said.filter((x) => x.endsWith(':' + at)).length).to.equal(1);
			}));

		it('asks for it at 1.5 times an estimate that comes before', () =>
			withPaymentsSwitch(async () => {
				const c = await start();
				const { h, at } = await revoked(c);
				c.estimate.satPerVbyte = 4;
				// The watcher still has the rate of the block before.
				c.rate[c.R] = 10;
				await stall(c, h + 1);
				expect(c.asked).to.include(`${at} 10`);
				world!.close();
				s.release();
				const d = await start();
				const again = await revoked(d);
				d.estimate.satPerVbyte = 20;
				d.rate[d.R] = 10;
				await stall(d, again.h + 1);
				expect(d.asked).to.include(`${again.at} 30`);
			}));

		it("does not wait for it once half of the peer's delay is over", () =>
			withPaymentsSwitch(async () => {
				const c = await start();
				const { h, at, delay } = await revoked(c);
				const half = Math.ceil(delay / 2);
				// One block of this run, however many the chain has seen.
				await stall(c, h + half, { skip: true });
				expect(c.asked).to.deep.equal([`${at} 10`]);
				world!.close();
				s.release();
				const d = await start();
				const again = await revoked(d);
				await stall(d, again.h + half - 1, { skip: true });
				expect(d.asked).to.deep.equal([]);
			}));

		/** R's second-level claim of S's payment, deep enough for its output to be claimed. */
		const delayed = async (
			c: IUnpriced
		): Promise<{ out: IOutpoint; h: number }> => {
			const { R } = c;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			await c.mine(parent);
			const second = c.spends(R, at).at(-1)!;
			const h = await c.mineSpend(R, at);
			const { remoteToSelfDelay } = c.store(R).loadFinalDaemonOpening(c.w.p.id)!
				.session.terms;
			await c.advanceTo(h + remoteToSelfDelay - 1);
			return { out: outpointOf(second, 0), h: h + remoteToSelfDelay - 1 };
		};

		it("holds back the output of an asset payment's own claim, which then pays 1 sat/vB above the live rate", () =>
			withPaymentsSwitch(async () => {
				const c = await start([90_000, 90_000, 90_000]);
				const { out, h } = await delayed(c);
				await stall(c, h + 4);
				expect(c.spends(c.R, out)).to.deep.equal([]);
				expect(
					waiting(c.node(c.R).getActionLog()).filter(
						(x) => x === `${out.txid}:${out.index}`
					).length
				).to.equal(1);
				c.estimate.satPerVbyte = 20;
				c.rate[c.R] = 30;
				await stall(c, h + 5);
				const [claim, ...more] = c.spends(c.R, out);
				expect(more).to.deep.equal([]);
				expect(rateOf(c, claim)).to.equal(21);
			}));

		it('goes on with one that it began at an estimate, though there is none any more', () =>
			withPaymentsSwitch(async () => {
				const c = await start([90_000, 90_000, 90_000]);
				c.estimate.satPerVbyte = 20;
				c.rate[c.R] = 30;
				const host = c.w.p.dualFunding[c.R] as Any;
				const recover = host.recoverHtlc;
				host.recoverHtlc = async (ctx: Any): Promise<unknown> => {
					if (ctx.kind === 'second_level_delayed') throw new Error('no answer');
					return recover(ctx);
				};
				const { out, h } = await delayed(c);
				expect(c.spends(c.R, out)).to.deep.equal([]);
				host.recoverHtlc = recover;
				c.estimate.satPerVbyte = null;
				await stall(c, h + 1);
				expect(c.spends(c.R, out).map((tx) => rateOf(c, tx))).to.deep.equal([
					21
				]);
			}));

		it('raises it with the live rate, once that is half as high again, and no further', () =>
			withPaymentsSwitch(async () => {
				const c = await start([90_000, 90_000, 90_000]);
				c.estimate.satPerVbyte = 20;
				c.rate[c.R] = 30;
				const { R } = c;
				const { out, h } = await delayed(c);
				const claim = c.spends(R, out).at(-1)!;
				expect(rateOf(c, claim)).to.equal(21);
				const raised = (): number[] =>
					children(c, R, claim).map((child) =>
						Math.round(
							pkg(claim, claimFee(c, R, claim), child, paid(c, R, child))
						)
					);
				c.estimate.satPerVbyte = 29;
				await stall(c, h + 12);
				expect(raised(), 'at 29 sat/vB').to.deep.equal([]);
				c.estimate.satPerVbyte = 40;
				await stall(c, h + 24);
				expect(raised(), 'at 40 sat/vB').to.deep.equal([41]);
				c.estimate.satPerVbyte = null;
				await stall(c, h + 36);
				expect(raised(), 'without one').to.deep.equal([41]);
			}));
	});
});
