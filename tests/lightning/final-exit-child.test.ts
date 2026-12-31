/**
 * Under mainnet's rules, the child that pays for a final channel's commitment
 * while that waits in the server's mempool, on this side's commitment or on
 * the peer's. For payments with a deadline it brings the two to the deadline
 * rate and rises, and costs half of those payments at most, less what their
 * claims cost at the same rate. For what comes home without a deadline it
 * follows the live rate, and waits while that takes more than a tenth of it.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import {
	plainTypePair,
	scratch,
	type Scratch
} from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	ExitWorld,
	exitWorld,
	idle,
	sent,
	START,
	told,
	type IExitWorldOptions
} from './helpers/final-exit-world';

const OURS = 'our commitment';
const PEERS = "the peer's commitment";
const CHILD = `child of ${OURS}`;
/** A tenth of what comes home of this side's 90,000 sats. */
const TENTH = 8_905;

const inputsOf = (tx: Transaction): string[] =>
	tx.ins.map(
		({ hash, index }) =>
			Buffer.from(hash).reverse().toString('hex') + ':' + index
	);
/** The wallet's coins that a child spends beside the anchor. */
const coinsOf = (tx: Transaction): string[] => inputsOf(tx).slice(1);

describe("Mainnet's rules: a child pays for the commitment that waits", function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-child-');
	});
	afterEach((): void => {
		sinon.restore();
		s.release();
	});

	const started = async (
		options: Partial<IExitWorldOptions> = {}
	): Promise<ExitWorld> => {
		const w = exitWorld(s, { rules: true, ...options });
		await w.start();
		w.take();
		return w;
	};
	const close = async (w: ExitWorld): Promise<void> => {
		expect(w.forceClose()).to.deep.equal({ ok: true });
		await idle();
	};
	/** The server has the peer's commitment. */
	const peerCloses = async (w: ExitWorld): Promise<void> => {
		w.chain.admit(w.peers);
		await idle();
	};
	/** The children that go out over `blocks` more, as `[height, rate]`. */
	const over = async (
		w: ExitWorld,
		blocks: number,
		parent = w.ours
	): Promise<[number, number][]> => {
		await w.block(blocks);
		return w
			.children(w.take(), parent)
			.map(({ height, rate }): [number, number] => [height, rate]);
	};
	/** How many children the wallet has on record for `parent`. */
	const recorded = (w: ExitWorld, parent = w.ours): number =>
		finalBranchReaders(w.store)!
			.finalOutputClaimRecords(w.id)
			.map(({ raw }) => Transaction.fromHex(raw))
			.filter(({ ins }) => ins[0]?.hash.equals(parent.getHash())).length;

	describe('for what comes home without a deadline', () => {
		it('brings it to the live rate at once', async () => {
			const w = await started({ estimate: 20 });
			await close(w);
			const events = w.take();
			expect(sent(events)).to.deep.equal([OURS, CHILD]);
			const [{ rate, fee }] = w.children(events, w.ours);
			expect(rate).to.equal(20);
			expect(fee).to.be.within(7_000, TENTH);
			expect(told(events)).to.deep.equal([]);
		});

		it('is left out where the commitment pays the live rate itself', async () => {
			const w = await started({ estimate: 1 });
			await close(w);
			await w.block(8);
			expect(new Set(w.sends())).to.deep.equal(new Set([OURS]));
		});

		it('follows the live rate every 6 blocks, once that is half as high again', async () => {
			const w = await started({ estimate: 8 });
			await close(w);
			expect(w.children(w.take(), w.ours)[0].rate).to.equal(8);
			w.estimate.satPerVbyte = 11;
			expect(await over(w, 8)).to.deep.equal([[START + 1, 8]]);
			w.estimate.satPerVbyte = 13;
			expect(await over(w, 2)).to.deep.equal([[START + 9, 13]]);
			w.estimate.satPerVbyte = 20;
			expect(await over(w, 8)).to.deep.equal([
				[START + 11, 13],
				[START + 15, 20]
			]);
			w.estimate.satPerVbyte = 3;
			expect(await over(w, 8)).to.deep.equal([[START + 19, 20]]);
		});

		it('waits while the live rate takes more than a tenth of it', async () => {
			const w = await started({ estimate: 30 });
			await close(w);
			await w.block(8);
			expect(new Set(w.sends())).to.deep.equal(new Set([OURS]));
			w.estimate.satPerVbyte = 21;
			expect(await over(w, 1)).to.deep.equal([[START + 9, 21]]);
		});

		it("counts this side's own payments with it", async () => {
			// 48,998 come home by the balance and 40,000 by the payment.
			const w = await started({
				estimate: 18,
				payments: [{ sat: 40_000, expiry: START + 40 }]
			});
			await close(w);
			const [{ rate, fee }] = w.children(w.take(), w.ours);
			expect(rate).to.equal(18);
			expect(fee).to.be.greaterThan(4_899);
		});

		it('waits for an estimate, and goes at 10 sat/vB when none came in 3 blocks', async () => {
			const w = exitWorld(s, { rules: true });
			w.estimate.satPerVbyte = null;
			await w.start();
			// The blocks before one that came do not count.
			await w.block(5);
			w.estimate.satPerVbyte = 1;
			await w.block();
			w.estimate.satPerVbyte = null;
			w.take();
			await close(w);
			expect(await over(w, 2)).to.deep.equal([]);
			expect(await over(w, 1)).to.deep.equal([[START + 9, 10]]);
		});

		it('is not made by a wallet that keeps no record of its claims', async () => {
			for (const generation of [1, 3] as const) {
				const w = new ExitWorld(plainTypePair(s, 0, generation), {
					rules: true,
					estimate: 20
				});
				s.closing((): void => w.stop());
				await w.start();
				await close(w);
				await w.block(8);
				await w.mine();
				await w.block(8);
				const events = w.take();
				expect(new Set(sent(events)), String(generation)).to.deep.equal(
					new Set([OURS])
				);
				expect(told(events)).to.deep.equal([]);
				w.stop();
			}
		});
	});

	describe('for a payment with a deadline', () => {
		const RECEIVED = { received: true, sat: 40_000, expiry: START + 18 };

		it('starts at the deadline rate and rises by half every 2 blocks near the deadline, to half of the payment', async () => {
			const w = await started({ payments: [RECEIVED] });
			await close(w);
			const events = w.take();
			await w.block(12);
			events.push(...w.take());
			const children = w.children(events, w.ours);
			expect(children.map(({ height, rate }) => [height, rate])).to.deep.equal([
				[START, 10],
				[START + 2, 15],
				[START + 4, 23],
				[START + 6, 28]
			]);
			// The claim after it is 276 vB.
			const last = children.at(-1)!;
			expect(last.fee + 28 * 276).to.be.within(19_000, 20_000);
		});

		it('does not rise while the server could not be offered the first', async () => {
			const w = await started({ payments: [RECEIVED], packages: 'unknown' });
			w.floor = 20;
			await close(w);
			await w.block(6);
			expect(recorded(w)).to.equal(1);
			w.take();
			w.floor = 0;
			expect(await over(w, 1)).to.deep.equal([[START + 7, 15]]);
		});

		it('rises every 6 blocks while the deadline is far', async () => {
			const w = await started({
				payments: [{ ...RECEIVED, expiry: START + 60 }]
			});
			await close(w);
			const events = w.take();
			await w.block(13);
			events.push(...w.take());
			expect(
				w.children(events, w.ours).map(({ height, rate }) => [height, rate])
			).to.deep.equal([
				[START, 10],
				[START + 6, 15],
				[START + 12, 23]
			]);
		});

		it('follows the estimate up at 1.5 times it', async () => {
			const w = await started({ estimate: 16, payments: [RECEIVED] });
			await close(w);
			expect(w.children(w.take(), w.ours)[0].rate).to.equal(24);
		});

		it('goes at the rate that half of a small payment reaches, or at the live rate for the rest', async () => {
			const small = { ...RECEIVED, sat: 9_000 };
			const w = await started({ payments: [small] });
			await close(w);
			// (4,500 + 342) / (283 + 167 + 276)
			expect(w.children(w.take(), w.ours)[0].rate).to.equal(6.7);
			w.stop();
			const high = await started({ estimate: 16, payments: [small] });
			await close(high);
			expect(high.children(high.take(), high.ours)[0].rate).to.equal(16);
		});

		it('is not made for a payment whose preimage this side does not have', async () => {
			const w = await started({ payments: [{ ...RECEIVED, held: true }] });
			await close(w);
			await w.block(8);
			expect(new Set(w.sends())).to.deep.equal(new Set([OURS]));
		});

		it('is made for a payment that this side sent on for another', async () => {
			const w = await started({
				payments: [{ sat: 40_000, expiry: START + 10 }]
			});
			(
				w.started!.node as unknown as { forwardedHtlcs: Map<string, unknown> }
			).forwardedHtlcs.set(`${w.id}:offered-0`, {});
			await close(w);
			const events = w.take();
			await w.block(2);
			events.push(...w.take());
			expect(
				w.children(events, w.ours).map(({ height, rate }) => [height, rate])
			).to.deep.equal([
				[START, 10],
				[START + 2, 15]
			]);
		});
	});

	describe("on the peer's commitment", () => {
		it('goes on the one that the server has', async () => {
			const w = await started({
				estimate: 16,
				payments: [{ received: true, sat: 40_000, expiry: START + 40 }]
			});
			await peerCloses(w);
			const events = w.take();
			expect(sent(events)).to.include(`child of ${PEERS}`);
			expect(w.children(events, w.peers)[0].rate).to.equal(24);
			expect(w.children(events, w.ours)).to.deep.equal([]);
		});

		it("shares its coin with the child on this side's own", async () => {
			const w = await started({ estimate: 16, coins: [200_000] });
			await peerCloses(w);
			const [theirs] = w.children(w.take(), w.peers);
			w.forget(theirs.tx.getId());
			w.forget(w.peers.getId());
			await w.block();
			await close(w);
			const [ours] = w.children(w.take(), w.ours);
			expect(coinsOf(ours.tx)).to.deep.equal(coinsOf(theirs.tx));
			// And back again: the first child goes out as it was.
			w.forget(ours.tx.getId());
			w.forget(w.ours.getId());
			await peerCloses(w);
			await w.block();
			expect(
				w.children(w.take(), w.peers).map(({ tx }) => tx.getId())
			).to.deep.equal([theirs.tx.getId()]);
		});

		it('goes on one that the peer revoked, for all that is in it', async () => {
			const w = await started({
				estimate: 30,
				payments: [{ received: true, sat: 40_000, expiry: START + 40 }]
			});
			w.chain.admit(w.peersOld);
			await idle();
			const [{ rate, fee }] = w.children(w.take(), w.peersOld);
			expect(rate).to.equal(30);
			expect(fee).to.be.within(TENTH, 14_000);
			await w.block(8);
			expect(recorded(w, w.peersOld), 'nothing is pressed').to.equal(1);
			w.estimate.satPerVbyte = 45;
			await w.block(8);
			expect(recorded(w, w.peersOld), 'past a tenth').to.equal(1);
		});
	});

	describe('and the coins of the wallet', () => {
		const frozen = (w: ExitWorld): string[] =>
			w.fees.wallet.listFrozenUtxos!().map(
				({ tx_hash, tx_pos }) => `${tx_hash}:${tx_pos}`
			);
		const providerOf = (w: ExitWorld): Required<IFundingProvider> =>
			(
				w.started!.node as unknown as {
					fundingProvider: Required<IFundingProvider>;
				}
			).fundingProvider;

		it('waits for a confirmed one, and goes with it', async () => {
			const w = await started({ estimate: 20, coins: [] });
			await close(w);
			// One that waits for a block itself does not do.
			const seed = w.fees.fund(150_000);
			const waits = new Transaction();
			waits.version = 2;
			waits.addInput(seed.getHash(), 0);
			waits.addOutput(w.fees.script, 140_000);
			w.chain.admit(waits, () => undefined);
			await w.block(2);
			expect(w.children(w.take(), w.ours)).to.deep.equal([]);
			w.fees.fund(200_000);
			expect(await over(w, 1)).to.deep.equal([[START + 3, 20]]);
		});

		it('takes none that something else of the wallet holds', async () => {
			const w = await started({ estimate: 20, coins: [200_000] });
			const [coin] = w.fees.coins();
			const opening = new Transaction();
			opening.addInput(Buffer.from(coin.tx_hash, 'hex').reverse(), coin.tx_pos);
			await providerOf(w).pledgeTransactionInputs(opening.toHex());
			await close(w);
			await w.block(2);
			expect(w.children(w.take(), w.ours)).to.deep.equal([]);
		});

		it('asks for none that would bring it over its limit', async () => {
			// The third child pays 10,000 sats, and one with two coins at least 14,000.
			const w = await started({
				payments: [{ received: true, sat: 40_000, expiry: START + 18 }],
				coins: [11_000]
			});
			await close(w);
			const events = w.take();
			await w.block(5);
			const more = `${w.fees.fund(200_000).getId()}:0`;
			const asked = sinon.spy(providerOf(w), 'selectFeeBumpInputs');
			await w.block(6);
			events.push(...w.take());
			expect(
				w.children(events, w.ours).map(({ height, rate }) => [height, rate])
			).to.deep.equal([
				[START, 10],
				[START + 2, 15],
				[START + 4, 23]
			]);
			expect(asked.callCount, 'asked').to.equal(0);
			expect(frozen(w)).to.not.include(more);
		});

		it('gives back one whose child the store cannot keep', async () => {
			const w = await started({ estimate: 20, coins: [200_000] });
			const write = w.store.finalSponsoredClaim.bind(w.store);
			w.store.finalSponsoredClaim = (id, key, raw): Buffer | null => {
				if (raw) throw new Error('the disk is full');
				return write(id, key);
			};
			await close(w);
			expect(w.children(w.take(), w.ours)).to.deep.equal([]);
			expect(frozen(w)).to.deep.equal([]);
			w.store.finalSponsoredClaim = write;
			expect(await over(w, 1)).to.deep.equal([[START + 1, 20]]);
		});

		it('keeps its own until the close is 6 blocks deep, and frees it then', async () => {
			const w = await started({ estimate: 20, coins: [200_000, 150_000] });
			await close(w);
			const [child] = w.children(w.take(), w.ours);
			w.forget(child.tx.getId());
			await w.block();
			expect(frozen(w), 'evicted').to.include.members(coinsOf(child.tx));
			expect(
				w.children(w.take(), w.ours).map(({ tx }) => tx.getId())
			).to.deep.equal([child.tx.getId()]);
			// The peer's commitment takes its place, and this child ends with it.
			w.forget(child.tx.getId());
			w.forget(w.ours.getId());
			await w.mine(w.peers);
			await w.block(5);
			expect(frozen(w)).to.include.members(coinsOf(child.tx));
			await w.block(2);
			expect(frozen(w)).to.deep.equal([]);
		});

		it('frees it also when a close that both signed is 6 blocks deep', async () => {
			const w = exitWorld(s, { rules: true, estimate: 20 });
			const closes = w.closeTogether([1000, 2000]);
			const [, together] = closes;
			// The server takes neither, so the exit goes.
			w.refuse = (tx): string | undefined =>
				closes.some((each) => each.getId() === tx.getId())
					? 'the mempool is full'
					: undefined;
			await w.start();
			await close(w);
			const [child] = w.children(w.take(), w.ours);
			w.forget(child.tx.getId());
			w.forget(w.ours.getId());
			await w.block();
			expect(frozen(w)).to.include.members(coinsOf(child.tx));
			w.forget(child.tx.getId());
			w.forget(w.ours.getId());
			await w.mine(together);
			await w.block(8);
			expect(frozen(w)).to.deep.equal([]);
		});
	});

	describe('until a block has the close', () => {
		it('ends there, and goes again when a reorganisation takes the block back', async () => {
			const w = await started({ estimate: 8 });
			await close(w);
			expect(w.children(w.take(), w.ours)).to.have.length(1);
			await w.mine();
			w.estimate.satPerVbyte = 20;
			await w.block(7);
			expect(w.children(w.take(), w.ours)).to.deep.equal([]);
			w.stop();

			const again = await started({ estimate: 8 });
			await close(again);
			const first = again.children(again.take(), again.ours)[0].tx.getId();
			await again.mine();
			again.forget(first);
			again.forget(again.ours.getId());
			await again.block();
			const events = again.take();
			expect(sent(events)).to.deep.equal([OURS, CHILD]);
			expect(again.children(events, again.ours)[0].tx.getId()).to.equal(first);
		});

		it('goes again as it was after the server forgot it, alone or with the commitment', async () => {
			const w = await started({ estimate: 20 });
			await close(w);
			const [{ tx }] = w.children(w.take(), w.ours);
			w.forget(tx.getId());
			await w.block();
			expect(w.children(w.take(), w.ours)[0].tx.getId()).to.equal(tx.getId());
			w.forget(tx.getId());
			w.forget(w.ours.getId());
			await w.block();
			const events = w.take();
			expect(sent(events)).to.deep.equal([OURS, CHILD]);
			expect(w.children(events, w.ours)[0].tx.getId()).to.equal(tx.getId());
			expect(recorded(w)).to.equal(1);
		});

		it('is the same after a stop at any of its writes', async () => {
			for (const where of ['before', 'after'] as const)
				for (let nth = 1; ; nth++) {
					const w = await started({ estimate: 20 });
					const { store } = w;
					const write = store.finalSponsoredClaim.bind(store);
					let writes = 0;
					store.finalSponsoredClaim = (id, key, raw): Buffer | null => {
						if (raw === undefined) return write(id, key);
						if (++writes > nth) throw new Error('no power');
						if (writes === nth && where === 'before')
							throw new Error('no power');
						const kept = write(id, key, raw);
						if (writes === nth) throw new Error('no power');
						return kept;
					};
					await close(w);
					const label = `${where} write ${nth}`;
					const before = w.children(w.take(), w.ours);
					if (writes < nth) {
						expect(nth, 'commitment, coin and child').to.equal(4);
						w.stop();
						break;
					}
					expect(before, label).to.deep.equal([]);
					expect(recorded(w), label).to.equal(
						nth === 3 && where === 'after' ? 1 : 0
					);
					w.stop();
					await w.start();
					await w.block();
					const events = w.take();
					expect(new Set(sent(events)), label).to.deep.equal(
						new Set([OURS, CHILD])
					);
					expect(w.children(events, w.ours), label).to.have.length(1);
					await w.block(3);
					expect(recorded(w), label).to.equal(1);
					w.stop();
				}
		});

		it('is the same after a stop before it was sent', async () => {
			const w = await started({ estimate: 20 });
			w.refuse = (tx): string | undefined =>
				tx.outs.length === 1 ? 'no connection' : undefined;
			await close(w);
			const [{ tx }] = w.children(w.take(), w.ours);
			w.refuse = undefined;
			w.stop();
			await w.start();
			await w.block();
			expect(
				w.children(w.take(), w.ours).map((each) => each.tx.getId())
			).to.deep.equal([tx.getId()]);
			expect(recorded(w)).to.equal(1);
		});
	});
});
