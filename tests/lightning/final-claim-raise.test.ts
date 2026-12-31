/**
 * Under mainnet's rules, what this side claims from a final channel's
 * commitment follows the fee rate while it waits, and is worth its cost. A
 * claim of a payment or of a revoked output starts at the deadline rate and
 * rises: on this side's commitment by a child of its change, elsewhere by
 * replacing itself, and never for more than half of what it claims. What has
 * no deadline pays the live rate, and waits while that takes more than a
 * tenth of it (#2442).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import sinon from 'sinon';
import * as library from '../../src/lightning';
import { assetOpeningOutputClaims } from '../../src/lightning/chain/asset-opening-claims';
import * as views from '../../src/lightning/chain/asset-splice-output-view';
import type { IFinalOutputClaim } from '../../src/lightning/chain/final-output-claims';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { buildTaprootToRemoteOutput } from '../../src/lightning/script/commitment-taproot';
import {
	finalChannelKeys,
	finalNetworkOf
} from '../../src/lightning/storage/final-wallet-network';
import { records } from './helpers/final-network';
import {
	assetTypePair,
	scratch,
	type Scratch
} from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	preimageOf,
	told,
	twoDigits,
	type ExitWorld,
	type IExitEvent,
	type IExitWorldOptions
} from './helpers/final-exit-world';

const FLOOR = 'min relay fee not met';
/** The height at which each commitment here is in a block. */
const MINED = 201;

/**
 * The sends of `name` as `[height, sat/vB]`, a child's with the claim it pays
 * for, and once where it goes again at each block.
 */
function rates(
	events: readonly IExitEvent[],
	name: string
): [number, number][] {
	let claim: IExitEvent | undefined;
	const children = new Set<string>();
	const all: [number, number][] = [];
	for (const e of events) {
		if (!e.tx) continue;
		if (e.what === name) claim = e;
		const child = e.what === `spend of output 1 of ${name}`;
		if (!child && e !== claim) continue;
		if (child && children.has(e.txid!)) continue;
		children.add(e.txid!);
		const fee = e.fee! + (child ? claim!.fee! : 0);
		const vsize = e.tx.virtualSize() + (child ? claim!.tx!.virtualSize() : 0);
		all.push([e.height, twoDigits(fee / vsize)]);
	}
	return all;
}

/** The limits, or "not implemented" on a tree without them. */
function finalClaimFees(): typeof import('../../src/lightning/chain/final-claim-fees') {
	try {
		return require('../../src/lightning/chain/final-claim-fees');
	} catch {
		throw new Error('not implemented: src/lightning/chain/final-claim-fees');
	}
}

/** What the claim `name` and its children pay at the end, in sats. */
function total(events: readonly IExitEvent[], name: string): number {
	const last = (what: string): number =>
		events.filter((e) => e.what === what && e.said === 'taken').at(-1)?.fee ??
		0;
	return last(name) + last(`spend of output 1 of ${name}`);
}

describe("Mainnet's rules: what this side claims from a commitment", function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-claim-raise-');
	});
	afterEach((): void => {
		sinon.restore();
		s.release();
	});

	/** A started world with one of its commitments in a block. */
	const settled = async (
		which: 'ours' | 'peers' | 'peersOld',
		options: Partial<IExitWorldOptions>,
		before?: (w: ExitWorld) => void
	): Promise<{ w: ExitWorld; of: Transaction; events: IExitEvent[] }> => {
		const w = exitWorld(s, { rules: true, ...options });
		await w.start();
		w.take();
		before?.(w);
		await w.mine(w[which]);
		return { w, of: w[which], events: w.take() };
	};
	/** `n` blocks that leave the claims in the server's mempool. */
	const wait = async (
		at: { w: ExitWorld; events: IExitEvent[] },
		n: number
	): Promise<void> => {
		await at.w.block(n);
		at.events.push(...at.w.take());
	};
	/** The server takes nothing below `rate`, but the commitment. */
	const floor =
		(rate: number) =>
		(w: ExitWorld): void => {
			w.refuse = (tx): string | undefined => {
				if (tx.ins.length === 1 && tx.outs.length > 2) return undefined;
				const paid =
					tx.ins.reduce(
						(a, { hash, index }): number =>
							a +
							(w.chain.transaction(Buffer.from(hash).reverse().toString('hex'))
								?.outs[index].value ?? 0),
						0
					) - tx.outs.reduce((a, { value }): number => a + value, 0);
				return paid / tx.virtualSize() < rate ? FLOOR : undefined;
			};
		};

	describe('on its own commitment', () => {
		it('rises by a child of its change every 6 blocks, by half or to the deadline rate', async () => {
			const at = await settled('ours', {
				payments: [{ sat: 60_000, expiry: 180 }]
			});
			const claim = at.w.claimOf(at.of, 60_000);
			expect(rates(at.events, claim)).to.deep.equal([[MINED, 10]]);
			await wait(at, 5);
			expect(rates(at.events, claim)).to.deep.equal([[MINED, 10]]);
			await wait(at, 1);
			at.w.estimate.satPerVbyte = 20;
			await wait(at, 12);
			expect(rates(at.events, claim)).to.deep.equal([
				[MINED, 10],
				[MINED + 6, 15],
				[MINED + 12, 30],
				[MINED + 18, 45]
			]);
			expect(at.w.chain.mempool.size, 'the claim and one child').to.equal(2);
		});

		it('rises every 2 blocks where 18 or fewer are left', async () => {
			const at = await settled('ours', {
				payments: [{ received: true, sat: 45_000, expiry: MINED + 21 }]
			});
			const claim = at.w.claimOf(at.of, 45_000);
			await wait(at, 8);
			expect(rates(at.events, claim)).to.deep.equal([
				[MINED, 10],
				[MINED + 3, 15],
				[MINED + 5, 23],
				[MINED + 7, 34]
			]);
		});

		it('rises every 2 blocks for the outgoing payment of a forward, whose incoming one can run out', async () => {
			const at = await settled(
				'ours',
				{ payments: [{ sat: 60_000, expiry: 180 }] },
				(w) => {
					const { forwardedHtlcs } = w.started!.node as unknown as {
						forwardedHtlcs: Map<string, unknown>;
					};
					forwardedHtlcs.has = (key): boolean => key === `${w.id}:offered-0`;
				}
			);
			await wait(at, 4);
			expect(rates(at.events, at.w.claimOf(at.of, 60_000))).to.deep.equal([
				[MINED, 10],
				[MINED + 2, 15],
				[MINED + 4, 23]
			]);
		});

		it('never costs more than half of the payment, with its child', async () => {
			const at = await settled('ours', {
				payments: [{ sat: 20_000, expiry: 180 }]
			});
			const claim = at.w.claimOf(at.of, 20_000);
			at.w.estimate.satPerVbyte = 200;
			await wait(at, 24);
			const paid = total(at.events, claim);
			expect(paid).to.be.within(9_900, 10_000);
			const [, ...raised] = rates(at.events, claim);
			expect(raised, 'one child').to.have.length(1);
			expect(
				at.events.filter((e) => !e.tx).map((e) => e.said),
				'it is quiet at its limit'
			).to.deep.equal([]);
		});

		it('is signed again at the raised rate when the server does not take it, with the same coin', async () => {
			const at = await settled(
				'ours',
				{ payments: [{ sat: 60_000, expiry: 180 }] },
				floor(25)
			);
			const claim = at.w.claimOf(at.of, 60_000);
			at.w.estimate.satPerVbyte = 20;
			await wait(at, 8);
			const sends = at.events.filter((e) => e.what === claim);
			expect(rates(at.events, claim)).to.deep.equal([
				...[0, 1, 2, 3, 4, 5].map((n): [number, number] => [MINED + n, 10]),
				[MINED + 6, 30]
			]);
			const coins = sends.map(({ tx }): string =>
				Buffer.concat([tx!.ins[1].hash, Buffer.of(tx!.ins[1].index)]).toString(
					'hex'
				)
			);
			expect(new Set(coins).size).to.equal(1);
			expect(sends.at(-1)!.said).to.equal('taken');
		});

		it('takes more coins where the first no longer pays', async () => {
			const at = await settled(
				'ours',
				{ payments: [{ sat: 60_000, expiry: 180 }], coins: [5_000, 7_000] },
				floor(25)
			);
			const claim = at.w.claimOf(at.of, 60_000);
			at.w.estimate.satPerVbyte = 20;
			await wait(at, 6);
			const last = at.events.filter((e) => e.what === claim).at(-1)!;
			expect(last.said).to.equal('taken');
			expect(last.tx!.ins).to.have.length(3);
		});

		it('leaves a payment that costs more than half of itself at the least rate', async () => {
			const { w, of, events } = await settled('ours', {
				payments: [
					{ sat: 500, expiry: 180 },
					{ sat: 5_000, expiry: 180 }
				]
			});
			expect(rates(events, w.claimOf(of, 500))).to.deep.equal([]);
			expect(rates(events, w.claimOf(of, 5_000))).to.deep.equal([[MINED, 9.6]]);
		});

		it('spends no coin that is not in a block', async () => {
			const at = await settled('ours', {
				payments: [{ sat: 60_000, expiry: 180 }],
				coins: []
			});
			const coin = at.w.fees.fund(100_000);
			const { height } = at.w.chain;
			at.w.chain.confirmed.get(coin.getId())!.height = 0;
			await wait(at, 2);
			const claim = at.w.claimOf(at.of, 60_000);
			expect(rates(at.events, claim)).to.deep.equal([]);
			at.w.chain.confirmed.get(coin.getId())!.height = height + 2;
			await wait(at, 1);
			expect(rates(at.events, claim)).to.deep.equal([[MINED + 3, 10]]);
		});

		describe('with few coins in the wallet', () => {
			/** The coins that the wallet has set aside, by value. */
			const aside = (w: ExitWorld): number[] =>
				w.fees.wallet.listFrozenUtxos!()
					.map(({ tx_hash, tx_pos }) => ({ tx_hash, tx_pos }))
					.flatMap((f) =>
						w.fees
							.coins()
							.filter((u) => u.tx_hash === f.tx_hash && u.tx_pos === f.tx_pos)
							.map(({ value }) => value)
					);
			/** What the node asks the wallet for from now on. */
			const watched = (w: ExitWorld): { callCount: number } => {
				const { fundingProvider } = w.started!.node as unknown as {
					fundingProvider: Required<IFundingProvider>;
				};
				return sinon.spy(fundingProvider, 'selectFeeBumpInputs');
			};
			/** The payments that are claimed, in the order in which their claims went. */
			const claimed = (
				{
					w,
					of,
					events
				}: { w: ExitWorld; of: Transaction; events: IExitEvent[] },
				...values: readonly number[]
			): number[] =>
				events.flatMap(({ what, txid }) =>
					txid ? values.filter((v) => what === w.claimOf(of, v)) : []
				);

			it('asks for none where a payment cannot pay for a claim that spends one', async () => {
				let asked!: ReturnType<typeof watched>;
				const at = await settled(
					'ours',
					{
						payments: [
							{ sat: 520, expiry: 180 },
							{ received: true, sat: 540, expiry: MINED + 60 }
						]
					},
					(w) => {
						asked = watched(w);
					}
				);
				await wait(at, 3);
				expect(claimed(at, 520, 540)).to.deep.equal([]);
				expect(asked.callCount, 'asked').to.equal(0);
				expect(aside(at.w)).to.deep.equal([]);
				expect(told(at.events)).to.deep.equal([]);
			});

			it('claims a larger payment beside such a one with the only coin', async () => {
				const at = await settled('ours', {
					payments: [
						{ sat: 450, expiry: 180 },
						{ sat: 9_000, expiry: 180 }
					],
					coins: [200_000]
				});
				expect(claimed(at, 450, 9_000)).to.deep.equal([9_000]);
				expect(told(at.events)).to.deep.equal([]);
			});

			it('claims the payment that is worth most first', async () => {
				const at = await settled('ours', {
					payments: [
						{ sat: 5_000, expiry: 180 },
						{ sat: 20_000, expiry: 180 },
						{ sat: 9_000, expiry: 180 }
					],
					coins: [200_000, 200_000]
				});
				expect(claimed(at, 5_000, 9_000, 20_000)).to.deep.equal([
					20_000, 9_000
				]);
				// A coin is there again once the first of them is 6 blocks deep.
				await at.w.mine();
				await wait(at, 6);
				expect(claimed(at, 5_000)).to.deep.equal([5_000]);
			});

			it('claims them in the order of their outputs without the rules, as before', async () => {
				const at = await settled('ours', {
					rules: false,
					payments: [
						{ sat: 20_000, expiry: 180 },
						{ sat: 5_000, expiry: 180 }
					],
					coins: [200_000]
				});
				expect(claimed(at, 5_000, 20_000)).to.deep.equal([5_000]);
			});

			for (const [what, small, forwarded] of [
				['that it received', { received: true, sat: 9_000 }, false],
				['that it sent on for another', { sat: 9_000 }, true]
			] as const)
				it(`claims a payment ${what} before a larger one of its own, which can wait`, async () => {
					const at = await settled(
						'ours',
						{
							payments: [
								{ sat: 20_000, expiry: 180 },
								{ ...small, expiry: small.received ? MINED + 60 : 180 }
							],
							coins: [200_000]
						},
						(w) => {
							const { forwardedHtlcs } = w.started!.node as unknown as {
								forwardedHtlcs: Map<string, unknown>;
							};
							forwardedHtlcs.has = (key): boolean =>
								forwarded && key === `${w.id}:offered-1`;
						}
					);
					expect(claimed(at, 9_000, 20_000)).to.deep.equal([9_000]);
				});

			describe('beside a larger payment with 150 blocks left', () => {
				const larger = {
					received: true,
					sat: 26_000,
					expiry: MINED + 150
				} as const;

				// At the deadline rate, 15 sat/vB, a claim with its coin costs about 4,300 sats.
				for (const [goes, what, sat, left] of [
					['goes first', 'has 18', 20_000, 18],
					['goes first', 'has 18 and pays the rate with its half', 9_000, 18],
					['waits', 'does not pay the rate with its half', 8_000, 18],
					['waits', 'has 19', 20_000, 19]
				] as const)
					it(`a payment ${goes} that ${what}`, async () => {
						const at = await settled('ours', {
							estimate: 10,
							payments: [larger, { received: true, sat, expiry: MINED + left }],
							coins: [200_000]
						});
						expect(claimed(at, sat, larger.sat)).to.deep.equal([
							goes === 'waits' ? larger.sat : sat
						]);
					});

				it('a payment goes first that it sent on for another', async () => {
					const at = await settled(
						'ours',
						{
							payments: [larger, { sat: 20_000, expiry: 180 }],
							coins: [200_000]
						},
						(w) => {
							const { forwardedHtlcs } = w.started!.node as unknown as {
								forwardedHtlcs: Map<string, unknown>;
							};
							forwardedHtlcs.has = (key): boolean =>
								key === `${w.id}:offered-0`;
						}
					);
					expect(claimed(at, 20_000, larger.sat)).to.deep.equal([20_000]);
				});
			});

			/**
			 * The heights at which blocks have the claims of two received payments,
			 * by their values. One comes every ten minutes and takes a claim with its
			 * child for `price` sat/vB or more.
			 */
			const inBlocks = async (
				price: number,
				left: { [sat: number]: number }
			): Promise<{ [sat: number]: number }> => {
				const clock = sinon.useFakeTimers({
					now: Date.now(),
					toFake: ['Date']
				});
				const { w, of } = await settled('ours', {
					payments: Object.entries(left).map(([sat, blocks]) => ({
						received: true,
						sat: Number(sat),
						expiry: MINED + blocks
					})),
					coins: [200_000]
				});
				const { chain } = w;
				for (let n = 0; n < 40; n++) {
					clock.tick(600_000);
					const waits = [...chain.mempool.values()];
					const paid = waits.some(({ tx }) => {
						if (!tx.ins[0].hash.equals(of.getHash())) return false;
						const both = waits.filter(
							(each) =>
								each.tx === tx ||
								each.tx.ins.some(({ hash }) => hash.equals(tx.getHash()))
						);
						const fee = both.reduce((a, each): number => a + each.fee, 0);
						return (
							fee / both.reduce((a, each): number => a + each.vsize, 0) >= price
						);
					});
					await (paid ? w.mine() : w.block());
				}
				return Object.fromEntries(
					Object.keys(left).map((sat) => {
						const at = of.outs.findIndex(({ value }) => value === Number(sat));
						const by = chain.spender(of.getId(), at);
						return [sat, chain.confirmed.get(by ?? '')?.height ?? Infinity];
					})
				);
			};

			for (const [price, left] of [
				[12, { 26_000: 150, 20_000: 18 }],
				[12, { 26_000: 150, 20_000: 12 }],
				[16, { 26_000: 150, 20_000: 18 }],
				[16, { 26_000: 150, 20_000: 12 }],
				[20, { 26_000: 150, 20_000: 18 }],
				[20, { 26_000: 150, 20_000: 12 }],
				[16, { 26_000: 18, 20_000: 150 }]
			] as const)
				it(`has two payments in time one after the other, at ${price} sat/vB with ${left[26_000]} and ${left[20_000]} blocks left`, async () => {
					const had = await inBlocks(price, left);
					expect(had[26_000]).to.be.below(MINED + left[26_000]);
					expect(had[20_000]).to.be.below(MINED + left[20_000]);
				});

			it('asks for none for a raise that costs too much with one more', async () => {
				// The first raise pays 2,970 sats of the change, and the next would need
				// 1.6 times that with a second coin. Half of the payment has 4,000 left.
				const at = await settled('ours', {
					payments: [{ sat: 13_280, expiry: 180 }],
					coins: [6_340]
				});
				const claim = at.w.claimOf(at.of, 13_280);
				at.w.fees.fund(200_000);
				const asked = watched(at.w);
				await wait(at, 14);
				expect(rates(at.events, claim)).to.deep.equal([
					[MINED, 10],
					[MINED + 6, 15]
				]);
				expect(asked.callCount, 'asked').to.equal(0);
				expect(aside(at.w)).to.not.include(200_000);
			});

			for (const [why, breaks] of [
				[
					'the store cannot keep the claim',
					({ store }): (() => void) => {
						const write = store.finalSponsoredClaim.bind(store);
						store.finalSponsoredClaim = (id, key, raw): Buffer | null => {
							if (raw) throw new Error('the disk is full');
							return write(id, key);
						};
						return () => {
							store.finalSponsoredClaim = write;
						};
					}
				],
				[
					'the wallet cannot sign for it',
					(w): (() => void) => {
						const { fundingProvider } = w.started!.node as unknown as {
							fundingProvider: Required<IFundingProvider>;
						};
						const select = fundingProvider.selectFeeBumpInputs;
						fundingProvider.selectFeeBumpInputs = async (...args) => {
							const chosen = await select(...args);
							for (const input of chosen.inputs)
								input.signWitness = (): Buffer[] => {
									throw new Error('no key');
								};
							return chosen;
						};
						return () => {
							fundingProvider.selectFeeBumpInputs = select;
						};
					}
				]
			] as readonly [string, (w: ExitWorld) => () => void][]) {
				it(`gives a coin back where ${why}`, async () => {
					let mend!: () => void;
					const at = await settled(
						'ours',
						{ payments: [{ sat: 60_000, expiry: 180 }], coins: [200_000] },
						(w) => {
							mend = breaks(w);
						}
					);
					expect(claimed(at, 60_000)).to.deep.equal([]);
					expect(aside(at.w)).to.deep.equal([]);
					mend();
					await wait(at, 1);
					expect(claimed(at, 60_000)).to.deep.equal([60_000]);
				});

				it(`gives a raise's coin back where ${why}`, async () => {
					const at = await settled('ours', {
						payments: [{ sat: 60_000, expiry: 180 }],
						coins: [3_400]
					});
					const claim = at.w.claimOf(at.of, 60_000);
					at.w.fees.fund(200_000);
					const mend = breaks(at.w);
					await wait(at, 6);
					expect(rates(at.events, claim)).to.deep.equal([[MINED, 10]]);
					expect(aside(at.w)).to.not.include(200_000);
					mend();
					await wait(at, 1);
					expect(rates(at.events, claim).at(-1)).to.deep.equal([MINED + 7, 15]);
				});
			}

			it('gives them back where several cost too much for the payment', async () => {
				const at = await settled('ours', {
					payments: [{ sat: 600, expiry: 180 }],
					coins: [500, 480]
				});
				await wait(at, 1);
				expect(claimed(at, 600)).to.deep.equal([]);
				expect(aside(at.w)).to.deep.equal([]);
				at.w.fees.fund(3_000);
				await wait(at, 1);
				expect(claimed(at, 600)).to.deep.equal([600]);
			});
		});

		it('goes on with the same claim and children after a stop at any write', async () => {
			for (let nth = 1; nth <= 4; nth++) {
				const at = await settled(
					'ours',
					{ payments: [{ sat: 60_000, expiry: 180 }] },
					(w) => {
						const write = w.store.finalSponsoredClaim.bind(w.store);
						let writes = 0;
						w.store.finalSponsoredClaim = (...args): Buffer | null => {
							if (writes >= nth) throw new Error('no power');
							const result = write(...args);
							if (args[2] && ++writes >= nth) throw new Error('no power');
							return result;
						};
					}
				);
				await wait(at, 7);
				const claim = at.w.claimOf(at.of, 60_000);
				const ids = (what: string): Set<string> =>
					new Set(at.events.filter((e) => e.what === what).map((e) => e.txid!));
				const before = ids(claim).size;
				await at.w.start();
				at.events.push(...at.w.take());
				await wait(at, 9);
				expect(before, 'the first claim').to.be.at.most(1);
				expect(ids(claim).size, 'one claim after write ' + nth).to.equal(1);
				expect(
					rates(at.events, claim).at(-1)![1],
					'raised after write ' + nth
				).to.be.at.least(15);
				at.w.stop();
			}
		});
	});

	// The peer's own path to a revoked output opens after 17 blocks here.
	for (const which of ['ours', 'peers'] as const)
		it(`claims a forwarded payment when its preimage comes, and rises from there, on ${
			which === 'ours' ? 'our' : "the peer's"
		} commitment`, async () => {
			const at = await settled(which, {
				payments: [{ received: true, held: true, sat: 30_000, expiry: 400 }]
			});
			const claim = at.w.claimOf(at.of, 30_000);
			await wait(at, 4);
			expect(rates(at.events, claim), 'no preimage').to.deep.equal([]);
			const { node } = at.w.started! as unknown as {
				node: { owedFinalPreimage(): Buffer };
			};
			node.owedFinalPreimage = (): Buffer => preimageOf(0);
			await wait(at, 7);
			expect(rates(at.events, claim)).to.deep.equal([
				[MINED + 5, 10],
				[MINED + 11, 15]
			]);
		});

	for (const [title, which, payment, every] of [
		["on the peer's commitment", 'peers', { sat: 60_000, expiry: 180 }, 6],
		['on a revoked commitment', 'peersOld', undefined, 2]
	] as const)
		describe(title, () => {
			const value = payment?.sat ?? 50_000;

			it(`replaces itself every ${every} blocks, by half or to the deadline rate`, async () => {
				const at = await settled(
					which,
					payment
						? { payments: [payment] }
						: {
								payments: [{ sat: 15_000, expiry: 400 }]
						  }
				);
				const claim = at.w.claimOf(at.of, value);
				expect(rates(at.events, claim)).to.deep.equal([[MINED, 10]]);
				await wait(at, every - 1);
				expect(rates(at.events, claim)).to.have.length(1);
				await wait(at, 1);
				at.w.estimate.satPerVbyte = 100;
				await wait(at, every);
				expect(rates(at.events, claim)).to.deep.equal([
					[MINED, 10],
					[MINED + every, 15],
					[MINED + 2 * every, 150]
				]);
				expect(
					at.events.filter((e) => e.what === claim && e.said !== 'taken')
				).to.deep.equal([]);
			});

			it('rises while the server does not take it', async () => {
				const at = await settled(
					which,
					payment
						? { payments: [payment] }
						: {
								payments: [{ sat: 15_000, expiry: 400 }]
						  },
					floor(20)
				);
				const claim = at.w.claimOf(at.of, value);
				await wait(at, 2 * every);
				const blocks = Array.from({ length: every }, (_, n): number => n);
				expect(rates(at.events, claim)).to.deep.equal([
					...blocks.map((n): [number, number] => [MINED + n, 10]),
					...blocks.map((n): [number, number] => [MINED + every + n, 15]),
					[MINED + 2 * every, 23]
				]);
			});

			it('takes half of the output at most, whatever the server says', async () => {
				const at = await settled(which, {
					payments: payment
						? [payment, { sat: 5_000, expiry: 180 }]
						: [{ sat: 15_000, expiry: 400 }],
					estimate: 5_000
				});
				await wait(at, 12);
				for (const each of payment ? [value, 5_000] : [value]) {
					const claim = at.w.claimOf(at.of, each);
					expect(rates(at.events, claim), 'one claim').to.have.length(1);
					expect(total(at.events, claim)).to.be.within(
						each / 2 - 100,
						each / 2
					);
				}
			});
		});

	it('pays 500 sat/vB at most, whatever it claims and the server says', () => {
		const fees = finalClaimFees();
		const value = 10_000_000;
		expect(fees.mostForClaim(value, 200)).to.equal(100_000);
		expect(fees.mostAtRate(value, 200)).to.equal(100_000);
		expect(fees.boundedClaimFee({ value, rate: 5_000, vsize: 200 })).to.equal(
			100_000
		);
		expect(
			fees.boundedClaimFee({ value, rate: 5_000, vsize: 200, over: 99_800 }),
			'a replacement'
		).to.equal(100_000);
		expect(
			fees.boundedClaimFee({ value, rate: 5_000, vsize: 200, over: 99_801 }),
			'one past it'
		).to.equal(undefined);
		expect(fees.restFee(value, 5_000, 100)).to.equal(50_000);
		expect(fees.cappedClaimRate(5_000, value, 200)).to.equal(500);
	});

	describe('without a deadline (#2442)', () => {
		/** Our own balance on each commitment: the largest output. */
		const own = (tx: Transaction): number =>
			Math.max(...tx.outs.map((o): number => o.value));

		it("pays the live rate for this side's output of the peer's commitment", async () => {
			const at = await settled('peers', { estimate: 3 });
			expect(rates(at.events, at.w.claimOf(at.of, own(at.of)))).to.deep.equal([
				[MINED, 3]
			]);
		});

		it('pays the live rate for a delayed output, and for that of a claimed payment', async () => {
			const at = await settled('ours', {
				payments: [{ sat: 20_000, expiry: 180 }],
				estimate: 3
			});
			await at.w.mine();
			const { remoteToSelfDelay } = at.w.store.loadFinalOpeningSession(
				at.w.id
			)!.terms;
			at.w.chain.height += remoteToSelfDelay - 3;
			at.events.length = 0;
			await wait(at, 3);
			expect(rates(at.events, at.w.claimOf(at.of, own(at.of)))).to.deep.equal([
				[MINED + remoteToSelfDelay - 1, 3]
			]);
			const claim = at.w.claimOf(at.of, 20_000);
			expect(rates(at.events, `spend of output 0 of ${claim}`)).to.deep.equal([
				[MINED + remoteToSelfDelay, 3]
			]);
		});

		it('pays it also for the output of an asset channel that holds no asset', async () => {
			const { id, devices } = await assetTypePair(s);
			const [{ store, root }, peer] = devices;
			const parent = Transaction.fromBuffer(
				peer.store.loadFinalFundingExits(id)[0].exit
			);
			const [match] = views.matchedAssetPayoutViews(store, id, parent);
			const keys = finalChannelKeys(
				finalNetworkOf(store),
				root,
				store.loadFinalOpeningSession(id)!.channelKeyIndex
			);
			// Each of this channel's outputs holds one, so ours is made anew.
			parent.outs[match.view.outputMap.toRemote!].script =
				buildTaprootToRemoteOutput(
					keys.channelBasepoints.paymentBasepoint,
					undefined,
					'final'
				).output;
			const assets = { ...match.assets, toRemote: undefined };
			sinon
				.stub(views, 'matchedAssetPayoutViews')
				.returns([{ ...match, assets }]);
			const paid = (rules?: object): number => {
				const [{ tx, outputIndex }] = (
					assetOpeningOutputClaims as (
						...args: unknown[]
					) => IFinalOutputClaim[]
				)(
					{ storage: store, root },
					Buffer.from(id, 'hex'),
					parent,
					Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 7)]),
					10,
					...Array(4),
					rules
				);
				const fee = parent.outs[outputIndex].value - tx!.outs[0].value;
				return Math.round(fee / tx!.virtualSize());
			};
			expect([paid(), paid({ live: 3 })]).to.deep.equal([10, 3]);
		});

		describe('at a server whose floor has decimals, which the estimate has lost', () => {
			/** The server says 20 sat/vB, and takes nothing below 20.02. */
			const full = (w: ExitWorld): void => {
				w.floor = 20.02;
			};

			it("goes 1 sat/vB above the estimate for this side's output of the peer's commitment", async () => {
				const at = await settled('peers', { estimate: 20 }, full);
				const claim = at.w.claimOf(at.of, own(at.of));
				await wait(at, 3);
				expect(rates(at.events, claim)).to.deep.equal([
					[MINED, 20],
					[MINED, 21]
				]);
				expect(at.events.at(-1)!.said).to.equal('taken');
				expect(told(at.events)).to.deep.equal([]);
			});

			it('goes so for a delayed output, and for that of a claimed payment', async () => {
				const at = await settled('ours', {
					payments: [{ sat: 30_000, expiry: 180 }],
					estimate: 20
				});
				await at.w.mine();
				full(at.w);
				const { remoteToSelfDelay } = at.w.store.loadFinalOpeningSession(
					at.w.id
				)!.terms;
				at.w.chain.height += remoteToSelfDelay - 3;
				at.events.length = 0;
				await wait(at, 4);
				const both = (height: number): [number, number][] => [
					[height, 20],
					[height, 21]
				];
				expect(rates(at.events, at.w.claimOf(at.of, own(at.of)))).to.deep.equal(
					both(MINED + remoteToSelfDelay - 1)
				);
				const claim = at.w.claimOf(at.of, 30_000);
				expect(rates(at.events, `spend of output 0 of ${claim}`)).to.deep.equal(
					both(MINED + remoteToSelfDelay)
				);
			});

			it('goes so once after each refusal while the server wants more, and is told once', async () => {
				const at = await settled('peers', { estimate: 20 }, (w) => {
					w.floor = 30;
				});
				const claim = at.w.claimOf(at.of, own(at.of));
				await wait(at, 2);
				expect(rates(at.events, claim)).to.deep.equal(
					[0, 1, 2].flatMap((n) => [
						[MINED + n, 20],
						[MINED + n, 21]
					])
				);
				expect(told(at.events).map((x) => x.split(':')[0])).to.deep.equal(
					[0, 1, 2].map((n) => `${MINED + n} CHAIN_WATCHER_ERROR`)
				);
			});

			for (const [what, answer] of [
				['has it already', 'txn-already-in-mempool'],
				['says that it is spent', 'bad-txns-inputs-missingorspent']
			])
				it(`does not go again where the server ${what}`, async () => {
					const at = await settled('peers', { estimate: 20 }, (w) => {
						w.refuse = (tx): string | undefined =>
							tx.ins.length === 1 && tx.outs.length === 1 ? answer : undefined;
					});
					const claim = at.w.claimOf(at.of, own(at.of));
					expect(rates(at.events, claim)).to.deep.equal([[MINED, 20]]);
				});

			it('does not go for more than a tenth of what it claims', async () => {
				const at = await settled('peers', { estimate: 20 }, full);
				const value = own(at.of);
				const [first] = at.events.filter(
					(e) => e.what === at.w.claimOf(at.of, value)
				);
				const vsize = first.tx!.virtualSize();
				at.w.stop();
				s.release();
				// The estimate just below a tenth of it, and 1 more just above.
				const most = Math.floor(value / 10 / vsize);
				const tight = await settled('peers', { estimate: most }, (w) => {
					w.floor = most + 0.02;
				});
				expect(
					rates(tight.events, tight.w.claimOf(tight.of, value)).length
				).to.equal(1);
			});
		});

		it('waits while the live rate takes more than a tenth of it', async () => {
			const at = await settled('peers', { estimate: 100 });
			const claim = at.w.claimOf(at.of, own(at.of));
			await wait(at, 3);
			expect(rates(at.events, claim)).to.deep.equal([]);
			at.w.estimate.satPerVbyte = 60;
			await wait(at, 1);
			expect(rates(at.events, claim)).to.deep.equal([[MINED + 4, 60]]);
		});

		it('says what the least output is that comes back', () => {
			const { leastClaimedOutput } = library.chain as {
				leastClaimedOutput?: (
					store: object,
					script: Buffer,
					ours: boolean,
					satPerVbyte?: number
				) => number;
			};
			expect(leastClaimedOutput).to.be.a('function');
			const { bindFinalNetwork, turnOnMainnetRules } = records();
			const [before, rules] = [{}, {}];
			for (const store of [before, rules])
				bindFinalNetwork(store, JSON.stringify([6, 'node', 'regtest']));
			turnOnMainnetRules(rules);
			const p2wpkh = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20)]);
			const p2tr = Buffer.concat([Buffer.of(0x51, 32), Buffer.alloc(32)]);
			const least = (store: object, script: Buffer, rate?: number): number[] =>
				[true, false].map((ours) =>
					leastClaimedOutput!(store, script, ours, rate)
				);
			expect(least(rules, p2wpkh)).to.deep.equal([420, 411]);
			expect(least(rules, p2wpkh, 10)).to.deep.equal([1_554, 1_464]);
			expect(least(rules, p2wpkh, 50)).to.deep.equal([63_000, 58_500]);
			for (const rate of [undefined, 1, 10]) {
				expect(least(before, p2wpkh, rate)).to.deep.equal([1_554, 1_464]);
				expect(least(before, p2tr, rate)).to.deep.equal([1_734, 1_644]);
			}
		});
	});
});
