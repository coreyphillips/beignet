/**
 * Under mainnet's rules, the way out of an asset channel while blocks are
 * expensive. A child pays for its commitment also where no payment is open, at
 * the live rate and for 25,000 sats at most, which count in the sum of what
 * the channel's end may cost. A claim with a deadline that the wallet's coins
 * pay, and that the server refuses alone, goes with a child of its change. The
 * same two go again at each block until they rise.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	assetAnchorChildKey,
	assetAnchorEndedKey
} from '../../src/lightning/chain/anchor-children';
import { unansweredRead } from '../../src/lightning/chain/unanswered-read';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	anchorKids,
	anchorOf,
	block,
	evict,
	fundingValueOf,
	inMempool,
	inputText,
	packageRate,
	passes
} from './helpers/asset-payments-anchor';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import {
	coinsPaid,
	crowdWorld,
	keepRules,
	offer,
	sumOf
} from './helpers/asset-payments-crowd';
import {
	childKey,
	children,
	claimFee,
	paid,
	pkg,
	pooled,
	raiseWorld,
	type IRaiseWorld
} from './helpers/asset-payments-raise';
import {
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import {
	expiryOf,
	outpointOf,
	pay,
	payBalances,
	type IOutpoint
} from './helpers/asset-payments-sponsor';
import type { TestChainBackend } from './helpers/auxiliary-chain';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { curveOnce } from './helpers/curve-once';
import { SetEstimate } from './helpers/final-rates';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const idOf = (tx: Transaction): string => tx.getId();

/** A server whose mempool asks for `floor` sat/vB, over a node's chain. */
class Server {
	floor = 0;
	/** Whether two at once have no answer. */
	silent = false;
	/** What it was offered, one line each: the transactions, and what it said. */
	offers: string[] = [];

	constructor(private readonly packages = true) {}

	attach(node: LightningNode): void {
		const backend = (node as Any)._chainBackend as TestChainBackend;
		const { chain } = backend;
		const take = backend.broadcastTransaction.bind(backend);
		const feeOf = (tx: Transaction, among: Transaction[]): number =>
			tx.ins.reduce((a, input): number => {
				const [txid, n] = inputText(input).split(':');
				const from =
					among.find((x) => idOf(x) === txid) ?? chain.transaction(txid);
				return a + (from?.outs[Number(n)].value ?? NaN);
			}, 0) - tx.outs.reduce((a, { value }): number => a + value, 0);
		const offered = async (txs: Transaction[]): Promise<string> => {
			const ids = txs.map(idOf);
			const at = this.offers.push(ids.join(' ')) - 1;
			const fee = txs.reduce((a, tx): number => a + feeOf(tx, txs), 0);
			const size = txs.reduce((a, tx): number => a + tx.virtualSize(), 0);
			if (
				fee < this.floor * size &&
				!ids.every((id) => chain.mempool.has(id))
			) {
				this.offers[at] += ' refused';
				backend.published.push(...txs.map((tx) => tx.toHex()));
				throw new Error(`mempool min fee not met, ${fee}`);
			}
			for (const tx of txs) await take(tx.toHex());
			return ids[0];
		};
		backend.broadcastTransaction = (raw): Promise<string> =>
			offered([Transaction.fromHex(raw)]);
		(backend as Any).broadcastPackage = async (
			raws: string[]
		): Promise<boolean> => {
			if (this.silent) {
				this.offers.push('no answer');
				throw unansweredRead(new Error('close connect'));
			}
			if (this.packages) await offered(raws.map((x) => Transaction.fromHex(x)));
			else this.offers.push('two at once');
			return this.packages;
		};
	}

	/** What was offered since the last call. */
	take(): string[] {
		return this.offers.splice(0);
	}
}

describe("Mainnet's rules: the way out of an asset channel while blocks are expensive", function () {
	this.timeout(240_000);
	withAssetOpens();
	const s = scratch('asset-exit-child-');
	let world: IRaiseWorld | undefined;
	afterEach(() => {
		world?.close();
		world = undefined;
		s.release();
	});

	interface IServed extends IRaiseWorld {
		/** What R's server says of the rate, and what it takes. */
		estimate: SetEstimate;
		server: Server;
	}
	/** A channel whose R side keeps the rules, with `coins`, and with a server of its own. */
	const start = async (
		coins: number[],
		{ rules = true, packages = true } = {}
	): Promise<IServed> => {
		const estimates = [new SetEstimate(1), new SetEstimate(1)];
		const servers = [new Server(packages), new Server(packages)];
		const c = (world = await raiseWorld(s, {
			generation: 6,
			coins: { R: coins },
			beforeRestore: (node, i) => {
				(node as Any).feeEstimator = estimates[i];
				servers[i].attach(node);
			}
		}));
		payBalances(c);
		if (rules) keepRules(c, c.R);
		return Object.assign(c, { estimate: estimates[c.R], server: servers[c.R] });
	};
	/** The server says `satPerVbyte`; the deadline rate is 1.5 times it. */
	const say = (c: IServed, satPerVbyte: number): void => {
		c.estimate.satPerVbyte = satPerVbyte;
		c.rate[c.R] = Math.max(10, Math.ceil(1.5 * satPerVbyte));
	};
	const blocks = async (c: IServed, n: number): Promise<void> => {
		for (let k = 0; k < n; k++) await block(c, c.book.tip + 1);
	};
	const wordOf = (c: IServed): string | undefined =>
		(c.node(c.R).listChannels()[0] as Any).exit?.waitsFor;

	describe('the child of its commitment', () => {
		/** The rates of R's children on `parent`, in sat/vB, each with it. */
		const rates = (c: IServed, parent: Transaction): number[] =>
			anchorKids(c, c.R, parent).map((child) =>
				Math.round(
					packageRate(
						parent,
						fundingValueOf(c, c.R),
						child,
						paid(c, c.R, child)
					)
				)
			);

		for (const holder of ['S', 'R'] as const)
			it(`goes where no payment is open, at the live rate, on ${
				holder === 'S' ? "the peer's" : "this side's own"
			}`, () =>
				withPaymentsSwitch(async () => {
					const c = await start([60_000, 60_000]);
					say(c, 20);
					const parent = await inMempool(c, c[holder]);
					expect(rates(c, parent)).to.deep.equal([20]);
					const [child] = anchorKids(c, c.R, parent);
					expect(pooled(c, c.R, child)).to.equal(true);
					expect(child.ins[0].index).to.equal(anchorOf(c, c.R, parent).index);
					say(c, 29);
					await blocks(c, 7);
					expect(rates(c, parent)).to.deep.equal([20]);
					say(c, 40);
					await blocks(c, 1);
					expect(rates(c, parent)).to.deep.equal([20, 40]);
				}));

		it('goes without the rules only for a payment', () =>
			withPaymentsSwitch(async () => {
				const c = await start([60_000, 60_000], { rules: false });
				say(c, 20);
				const parent = await inMempool(c, c.S);
				await blocks(c, 2);
				expect(rates(c, parent)).to.deep.equal([]);
			}));

		it('goes also where the wallet host takes no payments', async () => {
			let c: IServed;
			await withPaymentsSwitch(async () => {
				c = await start([60_000]);
			});
			await withPaymentsSwitchOff(async () => {
				say(c, 20);
				const parent = await inMempool(c, c.S);
				expect(rates(c, parent)).to.deep.equal([20]);
			});
		});

		it('waits for a live rate that 25,000 sats reach', () =>
			withPaymentsSwitch(async () => {
				const c = await start([90_000, 90_000]);
				say(c, 80);
				const parent = await inMempool(c, c.S);
				expect(rates(c, parent)).to.deep.equal([]);
				expect(wordOf(c)).to.equal('fee');
				say(c, 60);
				await blocks(c, 1);
				expect(rates(c, parent)).to.deep.equal([60]);
				expect(wordOf(c)).to.equal('block');
			}));

		it('goes for a payment at the rate that 25,000 sats reach', () =>
			withPaymentsSwitch(async () => {
				const c = await start([90_000, 90_000, 90_000]);
				say(c, 200);
				c.refuseFulfils(c.R);
				await pay(c, 0);
				const parent = await inMempool(c, c.S);
				const [child, ...more] = anchorKids(c, c.R, parent);
				expect(more).to.deep.equal([]);
				expect(paid(c, c.R, child)).to.equal(25_000);
				expect(wordOf(c)).to.equal('fee');
				await blocks(c, 7);
				expect(anchorKids(c, c.R, parent).map(idOf)).to.deep.equal([
					idOf(child)
				]);
			}));

		it('goes with its commitment where the server refuses that alone', () =>
			withPaymentsSwitch(async () => {
				const c = await start([60_000, 60_000]);
				const { R } = c;
				say(c, 20);
				c.server.floor = 10;
				const id = Buffer.from(c.w.p.id, 'hex');
				const script = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 7)]);
				expect(c.node(R).forceCloseChannel(id, script).ok).to.equal(true);
				await passes(c);
				const parent = c.exit(R);
				expect(rates(c, parent)).to.deep.equal([21]);
				const [child] = anchorKids(c, R, parent);
				expect(c.server.take().slice(0, 3)).to.deep.equal([
					// The channel's funding, which this server does not have yet.
					inputText(parent.ins[0]).split(':')[0],
					idOf(parent) + ' refused',
					idOf(parent) + ' ' + idOf(child)
				]);
				expect(pooled(c, R, parent)).to.equal(true);
				expect(pooled(c, R, child)).to.equal(true);
				expect(wordOf(c)).to.equal('block');
			}));

		for (const rules of [true, false])
			it(
				rules
					? 'shares its coins and its end with a child on another funding of the channel'
					: 'shares neither without the rules',
				() =>
					withPaymentsSwitch(async () => {
						const c = await start(Array<number>(4).fill(60_000), { rules });
						const { R } = c;
						say(c, 20);
						const store =
							c.node(R)['channelManager']['config'].finalOpening!.storage;
						const record = (key: string, tx: Transaction): unknown =>
							store.finalSponsoredClaim(c.w.p.id, key, tx.toHex());
						// What a splice leaves on record that fell out of the mempool.
						const funding = Buffer.alloc(32, 9);
						const other = new Transaction();
						other.addInput(funding, 0);
						other.addOutput(c.wallet[R].script, 330);
						const coin = c.wallet[R].coins().at(-1)!;
						const { chain } = (c.node(R) as Any)._chainBackend;
						const before = new Transaction();
						before.addInput(other.getHash(), 0);
						before.addInput(
							Buffer.from(coin.tx_hash, 'hex').reverse(),
							coin.tx_pos
						);
						before.addOutput(c.wallet[R].script, 50_000);
						record(idOf(other), other);
						record(coin.tx_hash, chain.transaction(coin.tx_hash));
						record(assetAnchorChildKey(idOf(other), 0), before);
						c.refuseFulfils(R);
						await pay(c, 0);
						await blocks(c, 1);
						const parent = await inMempool(c, c.S);
						const [child] = anchorKids(c, R, parent);
						expect(
							child.ins
								.map(inputText)
								.includes(coin.tx_hash + ':' + coin.tx_pos)
						).to.equal(rules);
						await blocks(c, (await c.mine(parent)) + 7 - c.book.tip);
						const ended = (txid: string, index: number): boolean =>
							c
								.records(R)
								.some((r) => r.template === assetAnchorEndedKey(txid, index));
						const [own] = parent.ins;
						expect(
							ended(Buffer.from(own.hash).reverse().toString('hex'), own.index)
						).to.equal(true);
						expect(ended(funding.toString('hex'), 0)).to.equal(rules);
					})
			);

		it('counts in the sum that the claims after it share', () =>
			withPaymentsSwitch(() =>
				curveOnce(async () => {
					const c = (world = await crowdWorld(s, {
						S: Array<number>(20).fill(40_000)
					}));
					const { R, S } = c;
					for (let n = 0; n < 17; n++) offer(c, S, 1_000 + n, BigInt(n + 1));
					await c.w.settle();
					keepRules(c, S);
					c.rate[S] = 450;
					(c.node(S) as Any).feeEstimator = new SetEstimate(20);
					const parent = await inMempool(c, R, S);
					const [child] = anchorKids(c, S, parent);
					const fee = paid(c, S, child);
					expect(fee).to.be.within(20_000, 25_000);
					await c.mine(parent);
					await c.advanceTo(expiryOf(c, 0) + 1);
					// The anchor is one of the outputs. The last payment, for which
					// nothing is left, goes at the least that a relay takes.
					expect(sumOf(coinsPaid(c, S, parent))).to.be.within(262_000, 265_300);
				})
			));

		it('has what the claims left of the sum once a reorganisation took the block back', () =>
			withPaymentsSwitch(async () => {
				const c = await start(Array<number>(4).fill(60_000));
				const { R } = c;
				say(c, 200);
				c.refuseFulfils(R);
				await pay(c, 0);
				const parent = c.exit(c.S);
				await c.mine(parent);
				await passes(c);
				const at = outputOfValue(parent, carrierSat(0));
				const [claim] = c.spends(R, outpointOf(parent, at));
				expect(claimFee(c, R, claim)).to.be.within(24_700, 25_000);
				evict(c, R, idOf(claim));
				const { chain } = (c.node(R) as Any)._chainBackend;
				chain.confirmed.delete(idOf(parent));
				chain.mempool.set(idOf(parent), { tx: parent, fee: 0, vsize: 1 });
				await blocks(c, 1);
				// Of 40,000 sats for one payment.
				const [child] = anchorKids(c, R, parent);
				expect(paid(c, R, child)).to.be.within(15_000, 15_300);
			}));
	});

	describe('a claim that the server refuses alone', () => {
		interface IRefused {
			parent: Transaction;
			at: IOutpoint;
			h: number;
			/** R's claim of the payment. */
			claim: Transaction;
		}
		/** S's payment to R, decided; `holder`'s commitment in a block, and R's claim refused. */
		const refused = async (
			c: IServed,
			holder: 'S' | 'R' = 'S',
			ready?: (at: IOutpoint) => void
		): Promise<IRefused> => {
			c.refuseFulfils(c.R);
			await pay(c, 0);
			const parent = c.exit(c[holder]);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			c.server.take();
			ready?.(at);
			const h = await c.mine(parent);
			await passes(c);
			return { parent, at, h, claim: c.spends(c.R, at).at(-1)! };
		};
		/** The rates of the claim with each child on record. */
		const rates = (c: IServed, claim: Transaction): number[] =>
			children(c, c.R, claim).map((child) =>
				Math.round(
					pkg(claim, claimFee(c, c.R, claim), child, paid(c, c.R, child))
				)
			);
		/** What the server was offered of `claim`, alone or with a child, without what it said. */
		const offersOf = (c: IServed, claim: Transaction): string[] =>
			c.server
				.take()
				.filter((line) => line.startsWith(idOf(claim)))
				.map((line) => line.split(' ').slice(0, 2).join(' '));

		for (const holder of ['S', 'R'] as const)
			it(`goes with a child of its change at once, from ${
				holder === 'S' ? "the peer's commitment" : "this side's own"
			}`, () =>
				withPaymentsSwitch(async () => {
					const c = await start([60_000, 60_000, 60_000]);
					say(c, 20);
					c.server.floor = 40;
					const { claim } = await refused(c, holder);
					expect(rates(c, claim)).to.deep.equal([45]);
					const [child] = children(c, c.R, claim);
					expect(pooled(c, c.R, claim)).to.equal(true);
					expect(pooled(c, c.R, child)).to.equal(true);
					expect(inputText(child.ins[0])).to.equal(idOf(claim) + ':1');
					expect(offersOf(c, claim).slice(0, 2)).to.deep.equal([
						idOf(claim) + ' refused',
						idOf(claim) + ' ' + idOf(child)
					]);
					await blocks(c, 2);
					expect(children(c, c.R, claim)).to.have.length(1);
				}));

		it('goes with the same one at each block, until that rises by half', () =>
			withPaymentsSwitch(async () => {
				const c = await start([60_000, 60_000, 60_000]);
				say(c, 20);
				c.server.floor = 60;
				const { claim } = await refused(c);
				const [child] = children(c, c.R, claim);
				c.server.take();
				for (let n = 0; n < 5; n++) {
					await blocks(c, 1);
					expect([...new Set(offersOf(c, claim))]).to.deep.equal([
						idOf(claim) + ' refused',
						idOf(claim) + ' ' + idOf(child)
					]);
				}
				await blocks(c, 1);
				expect(rates(c, claim)).to.deep.equal([45, 68]);
				const last = children(c, c.R, claim)[1];
				expect(pooled(c, c.R, last)).to.equal(true);
				expect(last.ins.map(inputText)).to.include.members(
					child.ins.map(inputText)
				);
			}));

		it('goes with it once at each height, while two at once have no answer', () =>
			withPaymentsSwitch(async () => {
				const c = await start([60_000, 60_000, 60_000]);
				say(c, 20);
				c.server.floor = 40;
				c.server.silent = true;
				const { claim } = await refused(c);
				const silences = (): number =>
					c.server.take().filter((line) => line === 'no answer').length;
				for (let n = 0; n < 2; n++) {
					// The connection is back at the same height.
					(c.node(c.R) as Any)._chainBackend.chain.announce([], true);
					await passes(c);
				}
				expect(silences()).to.equal(1);
				await blocks(c, 1);
				expect(silences()).to.equal(1);
				c.server.silent = false;
				await blocks(c, 1);
				expect(pooled(c, c.R, claim)).to.equal(true);
			}));

		it('goes with it again once the server has dropped both', () =>
			withPaymentsSwitch(async () => {
				const c = await start([60_000, 60_000, 60_000]);
				say(c, 20);
				const { claim } = await refused(c);
				expect(children(c, c.R, claim), 'one that it takes').to.have.length(0);
				await blocks(c, 6);
				const [child] = children(c, c.R, claim);
				expect(rates(c, claim)).to.deep.equal([45]);
				c.server.floor = 40;
				evict(c, c.R, idOf(child));
				evict(c, c.R, idOf(claim));
				await blocks(c, 1);
				expect(pooled(c, c.R, claim)).to.equal(true);
				expect(pooled(c, c.R, child)).to.equal(true);
				expect(rates(c, claim)).to.deep.equal([45]);
			}));

		it('goes with the same one after a stop at any write', () =>
			withPaymentsSwitch(async () => {
				for (const where of ['before', 'after'] as const)
					for (let nth = 1; ; nth++) {
						// The change of the claim does not pay for the child.
						const c = await start(Array<number>(5).fill(9_000));
						const { R } = c;
						say(c, 20);
						c.server.floor = 40;
						const store = c.store(R) as Any;
						const write = store.finalSponsoredClaim.bind(store);
						let writes = 0;
						let last = '';
						const { claim } = await refused(c, 'S', (at) => {
							store.finalSponsoredClaim = (
								id: string,
								key: string,
								raw?: string
							): unknown => {
								// From the refusal of the claim on.
								if (raw === undefined || !c.spends(R, at).length)
									return write(id, key, raw);
								if (++writes > nth) throw new Error('no power');
								if (writes === nth && where === 'before')
									throw new Error('no power');
								const kept = write(id, key, raw);
								last = key;
								if (writes === nth) throw new Error('no power');
								return kept;
							};
						});
						store.finalSponsoredClaim = write;
						const label = `${where} write ${nth}`;
						const before = children(c, R, claim).map(idOf);
						if (writes < nth) {
							expect(nth, 'its coins and the child').to.be.at.least(3);
							c.close();
							world = undefined;
							s.release();
							break;
						}
						expect(before, label).to.have.length(
							last === childKey(idOf(claim), 0) ? 1 : 0
						);
						await c.restart(R);
						await blocks(c, 2);
						const after = children(c, R, claim).map(idOf);
						expect(after, label).to.have.length(1);
						if (before.length) expect(after, label).to.deep.equal(before);
						expect(pooled(c, R, claim), label).to.equal(true);
						c.close();
						world = undefined;
						s.release();
					}
			}));

		it('goes with a child one block later where the store could not keep it', () =>
			withPaymentsSwitch(async () => {
				// One coin for the claim, and two for its child.
				const c = await start([9_000, 9_000, 9_000]);
				const { R } = c;
				say(c, 20);
				c.server.floor = 40;
				const store = c.store(R) as Any;
				const write = store.finalSponsoredClaim.bind(store);
				const { claim } = await refused(c, 'S', (at) => {
					store.finalSponsoredClaim = (
						id: string,
						key: string,
						raw?: string
					): unknown => {
						// From the refusal of the claim on.
						if (raw !== undefined && c.spends(R, at).length)
							throw new Error('the disk is full');
						return write(id, key, raw);
					};
				});
				store.finalSponsoredClaim = write;
				expect(children(c, R, claim)).to.have.length(0);
				await blocks(c, 1);
				expect(children(c, R, claim)).to.have.length(1);
				expect(pooled(c, R, claim)).to.equal(true);
			}));

		it('goes alone where the server takes one at a time, and has one child on record', () =>
			withPaymentsSwitch(async () => {
				const c = await start([60_000, 60_000, 60_000], { packages: false });
				say(c, 20);
				c.server.floor = 40;
				const { claim, h } = await refused(c);
				c.server.take();
				await blocks(c, 14);
				expect(c.book.tip).to.equal(h + 14);
				const sent = c.server.take();
				const alone = sent.filter((x) => x === idOf(claim) + ' refused');
				expect(alone.length).to.be.at.least(14);
				expect(sent).to.include('two at once');
				expect(children(c, c.R, claim)).to.have.length(1);
				c.server.floor = 0;
				await blocks(c, 1);
				expect(pooled(c, c.R, claim)).to.equal(true);
			}));

		it('goes alone without the rules', () =>
			withPaymentsSwitch(async () => {
				const c = await start([60_000, 60_000, 60_000], { rules: false });
				say(c, 20);
				c.server.floor = 40;
				const { claim } = await refused(c);
				await blocks(c, 2);
				expect(
					c.records(c.R).some((r) => r.template === childKey(idOf(claim), 0))
				).to.equal(false);
				expect([...new Set(offersOf(c, claim))]).to.deep.equal([
					idOf(claim) + ' refused'
				]);
			}));
	});
});
