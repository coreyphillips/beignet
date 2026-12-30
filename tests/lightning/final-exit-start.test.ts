/**
 * A deadline that passed while the wallet was away: the start's read
 * of a channel's funding is followed by the deadline check that a block does.
 * Until the watch's timer has run once the peer is given its minute: only a
 * received payment that this side can claim, with 6 blocks or fewer left,
 * closes the channel before that. A check that fails is made again after the
 * next read: so an asset channel closes also while its splice waits for its
 * lock. And a close that a reorganisation took back stops no deadline check
 * (#2446). All of this holds for every final wallet.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	broadcastsOf,
	carrierOf,
	refuseFulfilsOf
} from './helpers/asset-payments-chain';
import {
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { block } from './helpers/asset-payments-anchor';
import {
	assembled,
	installHtlcSplice,
	managerStore,
	seedBook,
	startSplice
} from './helpers/asset-payments-anchor-6d';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	expiryOf,
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { fundingPair } from './helpers/conversion-funding';
import {
	forgetFunding,
	fundEraSplice,
	settleLong
} from './helpers/conversion-lock';
import { conversionInit, PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	closeOf,
	exitOn,
	HeaderChain,
	listedState,
	report,
	spent,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	exitWorld,
	sentAt,
	START,
	told,
	type ExitWorld,
	type IOpenPayment
} from './helpers/final-exit-world';
import { records } from './helpers/final-network';
import { spliceCoin } from './helpers/record-splice-host';

const OURS = 'our commitment';
const sat = 20_000;

describe('A deadline that passed while a final wallet was away', function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-start-');
	});
	afterEach((): void => s.release());

	const started = async (
		rules: boolean,
		payment: IOpenPayment
	): Promise<ExitWorld> => {
		const w = exitWorld(s, { rules, payments: [payment] });
		await w.start();
		return w;
	};
	const exits = (w: ExitWorld): number[] => sentAt(w.take(), OURS);

	for (const rules of [false, true])
		describe(
			rules ? "under mainnet's rules" : "without mainnet's rules",
			() => {
				it('closes at the start for a claim with 6 blocks left, and not with 7', async () => {
					const due = await started(rules, {
						received: true,
						sat,
						expiry: START + 6
					});
					expect(exits(due)).to.deep.equal([START]);
					await due.minute();
					expect(exits(due), 'once').to.deep.equal([]);
					due.stop();

					const early = await started(rules, {
						received: true,
						sat,
						expiry: START + 7
					});
					expect(exits(early)).to.deep.equal([]);
					await early.minute();
					expect(exits(early), 'within a minute').to.deep.equal([START]);
					await early.minute();
					expect(exits(early), 'once').to.deep.equal([]);
				});

				it('keeps the margins of the block check a minute later', async () => {
					for (const [payment, closes] of [
						[{ received: true, sat, expiry: START + 18 }, true],
						[{ received: true, sat, expiry: START + 19 }, false],
						[{ sat, expiry: START - 6 }, true],
						[{ sat, expiry: START - 5 }, false],
						[{ received: true, held: true, sat, expiry: START - 6 }, false]
					] as const) {
						const w = await started(rules, payment);
						expect(exits(w), 'at the start').to.deep.equal([]);
						await w.minute();
						expect(exits(w), JSON.stringify(payment)).to.deep.equal(
							closes ? [START] : []
						);
						w.stop();
					}
				});

				it('leaves the channel open when the peer settles within the minute', async () => {
					const w = await started(rules, { sat, expiry: START - 40 });
					w.settle(0);
					await w.minute();
					await w.block(2);
					expect(exits(w)).to.deep.equal([]);
				});

				it('closes at a block within the minute as before, and once', async () => {
					const w = await started(rules, { sat, expiry: START - 40 });
					await w.block();
					await w.minute();
					await w.block();
					expect(exits(w)).to.deep.equal([START + 1]);
				});

				it('closes at the block whose read is the first to answer again', async () => {
					const w = await started(rules, { sat, expiry: START - 5 });
					await w.minute();
					w.leaveUnread(w.funding, w.fundingIndex);
					await w.minute();
					w.answerAll();
					expect(exits(w)).to.deep.equal([]);
					await w.block();
					expect(exits(w)).to.deep.equal([START + 1]);
				});

				it('is checked once for each block', async () => {
					const w = await started(rules, { sat, expiry: START + 200 });
					await w.minute();
					const { store } = w;
					const read = store.loadFinalResolutionStates.bind(store);
					let checks = 0;
					store.loadFinalResolutionStates = (
						...args
					): ReturnType<typeof read> => {
						checks++;
						return read(...args);
					};
					await w.block(3);
					await w.minute();
					expect(checks).to.equal(3);
				});

				it('is checked again at the next read when a check fails, which is told once a block', async () => {
					const w = await started(rules, { sat, expiry: START - 4 });
					await w.minute();
					w.take();
					const { store } = w;
					const read = store.loadFinalResolutionStates.bind(store);
					let failing = Infinity;
					store.loadFinalResolutionStates = (
						...args
					): ReturnType<typeof read> => {
						if (failing-- > 0) throw new Error('disk I/O error');
						return read(...args);
					};
					await w.block();
					failing = 1;
					await w.block();
					const events = w.take();
					expect(told(events)).to.deep.equal(
						[START + 1, START + 2].map(
							(height) => `${height} CHANNEL_ERROR: disk I/O error`
						)
					);
					expect(sentAt(events, OURS)).to.deep.equal([START + 2]);
				});
			}
		);
});

describe('A close that a reorganisation took back stops no deadline check (#2446)', function () {
	this.timeout(180_000);
	withAssetOpens();
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-absent-');
	});
	afterEach((): void => s.release());

	it('of a bitcoin channel, while the splice that the close had replaced waits again', async () => {
		const w = exitWorld(s, {
			rules: false,
			payments: [{ sat, expiry: START + 2 }]
		});
		const child = await w.splice();
		await w.start();
		w.forget(child.getId());
		await w.mine(w.peers);
		await w.block(2);
		w.forget(w.peers.getId());
		w.chain.admit(child);
		w.take();
		await w.block(8);
		expect(sentAt(w.take(), "the splice's commitment")).to.deep.equal([
			START + 8
		]);
	});

	it('of an asset channel', async () => {
		let w: IProfileNodePair | undefined;
		try {
			await withPaymentsSwitch(async () => {
				w = await profileNodePair(s, { generation: 6 });
				const { sender, receiver, p } = w;
				refuseFulfilsOf(w, receiver.side);
				const invoice = receiver.node.createInvoice({
					amountMsat: 5000n,
					description: 'a deadline'
				});
				payInvoice(w, invoice, { wireAmountMsat: carrierOf(1) });
				await w.settle();
				const expiry = sender.manager
					.assetPaymentsOffered(p.channelId)!
					.htlcs.find((h) => h.id === 0n)!.cltvExpiry;
				const m = receiver.manager;
				const close = Transaction.fromBuffer(
					p.stores[sender.side].loadFinalFundingExits(p.id)[0].exit
				);
				const [{ hash, index }] = close.ins;
				const outpoint = {
					txid: Buffer.from(hash).reverse().toString('hex'),
					outputIndex: index
				};
				m.handleFundingSpent(
					p.channelId,
					close,
					w.tip(),
					Buffer.alloc(22),
					10,
					undefined,
					undefined,
					undefined,
					outpoint
				);
				expect(closeOf(m, p.id)?.txid).to.equal(close.getId());
				const sent = broadcastsOf(m);
				const check = (): void =>
					m.checkFinalHtlcDeadlines(
						expiry - 18,
						18,
						6,
						undefined,
						(): boolean => true
					);
				check();
				expect(sent, 'while the close is on the chain').to.have.length(0);
				m.handleFundingSpendAbsent(p.channelId, outpoint);
				check();
				expect(sent, 'once it is not').to.have.length(1);
			});
		} finally {
			w?.close();
		}
	});

	it('nor keeps the channel listed as closed where our own lock waits', async () => {
		const p = await fundingPair(s, 'plain');
		const x = { p } as IExitPair;
		const live = {
			txid: p.fundingTxid as string,
			outputIndex: p.stores[0].loadFinalActiveFunding(p.id)!.fundingOutputIndex
		};
		const child = await fundEraSplice(x, 'opening');
		const m: ChannelManager = p.managers[0];
		report(x, 0, child.txid, PAIR_HEIGHT + 1, true);
		m.handleFundingConfirmed(p.channelId, child.txid as never);
		forgetFunding(x, 0, live.txid);
		await settleLong(p);
		expect(
			p.stores[0].loadFinalSpliceAttempts(p.id).at(-1)!.localLock
		).to.equal(child.txid);
		// A reorganisation puts the peer's commitment where the splice was.
		m.forgetFinalFundingConfirmation(p.channelId, child.txid as never);
		report(x, 0, child.txid, undefined);
		const close = Transaction.fromBuffer(exitOn(x, 1, live.txid));
		spent(x, 0, close, PAIR_HEIGHT + 1, live);
		report(x, 0, live.txid, undefined);
		expect(listedState(x, 0)).to.equal(ChannelState.FORCE_CLOSED);
		// Another takes that out as well: the parent is unspent.
		m.handleFundingSpendAbsent(p.channelId, live);
		report(x, 0, live.txid, PAIR_HEIGHT, true);
		expect(closeOf(m, p.id)).to.equal(undefined);
		expect(listedState(x, 0)).to.not.equal(ChannelState.FORCE_CLOSED);
	});
});

describe('A deadline that comes while an asset splice waits for its lock, the peer away', function () {
	this.timeout(180_000);
	withAssetOpens();
	let s: Scratch;
	let w: ISponsorWorld | undefined;
	beforeEach((): void => {
		s = scratch('final-exit-splice-');
	});
	afterEach((): void => {
		w?.close();
		w = undefined;
		s.release();
	});

	const NOT_KNOWN =
		'Asset splice close needs one confirmed unspent funding outpoint';

	for (const [title, mined, rules] of [
		['closes the channel on the splice in a block', true, false],
		["and under mainnet's rules", true, true],
		['closes it on the funding before a splice in the mempool', false, true]
	] as const)
		it(title, () =>
			withPaymentsSwitch(async () => {
				w = await sponsorWorld(s, { generation: 6 });
				const { S, book } = w;
				const { id, channelId } = w.w.p;
				// A payment of ours that the peer holds.
				await pay(w, 0, true);
				const due = expiryOf(w, 0) + 6;
				seedBook(w, spliceCoin('deadline'));
				installHtlcSplice(w, 'deadline');
				expect(await startSplice(w.manager(S), channelId)).to.equal('ok');
				const splice = (await assembled(w))!;
				if (rules) records().turnOnMainnetRules(managerStore(w, S));

				// Every block's header, for the proof that the splice is in one.
				const headers = new HeaderChain();
				for (const { tx, height } of book.confirmed)
					if (height > headers.base)
						headers.include(tx.getId(), height, book.tip);
				if (mined) headers.include(splice.getId(), book.tip + 1);
				const { _chainBackend: backend, chainWatcher: watcher } = w.node(
					S
				) as unknown as {
					_chainBackend: {
						broadcastTransaction(hex: string): Promise<string>;
						getAssetSpliceInclusion: unknown;
					};
					chainWatcher: { _recheckTimer: { _onTimeout(): void } };
				};
				backend.getAssetSpliceInclusion = async (
					txid: string,
					height: number,
					recovery: never
				): Promise<unknown> => {
					headers.extend(book.tip);
					return headers.prove(txid, height, recovery);
				};
				w.w.cut();
				if (mined) await w.mine(splice);
				else await backend.broadcastTransaction(splice.toHex());
				watcher._recheckTimer._onTimeout();
				await w.w.settle();

				const exit = Transaction.fromBuffer(
					managerStore(w, S)
						.loadFinalFundingExits(id)
						.find(
							(x) =>
								(Buffer.from(x.fundingTxid).reverse().toString('hex') ===
									splice.getId()) ===
								mined
						)!.exit
				).getId();
				const exits = (): string[] =>
					w!
						.published(S)
						.map((tx) => tx.getId())
						.filter((txid) => txid === exit);
				const errors = w.w.managerErrors[S];
				await block(w, due - 1, { skip: true });
				expect(exits(), 'a block before').to.deep.equal([]);
				expect(errors, 'a block before').to.deep.equal([]);
				await block(w, due);
				expect(exits(), 'at the deadline').to.deep.equal([exit]);
				// At a new tip nothing is known until the read of it.
				expect(errors, 'at the deadline').to.deep.equal([NOT_KNOWN]);
			})
		);
});
