/**
 * Under mainnet's rules, each side of an asset channel has 8 payments open at
 * most, for as many as the wallet's coins can claim: also on a channel that was
 * opened with bitcoin and lets the peer offer up to 83, and whatever above it
 * the host's `maxHtlcs` says. A round of the peer that would leave more is
 * refused, so no commitment ever holds them. Where the host takes fewer, one
 * too many goes back at once, and the host is not asked about it. What was
 * taken stays.
 */
import { expect } from 'chai';
import path from 'path';
import {
	decodeAcceptChannel2Message,
	decodeOpenChannel2Message
} from '../../src/lightning/message/dual-funding';
import { MessageType } from '../../src/lightning/message/types';
import {
	PaymentStatus,
	type IPaymentInfo
} from '../../src/lightning/node/types';
import { constructBlindedPath } from '../../src/lightning/onion/blinded-path';
import {
	constructOnionPacket,
	encodeOnionPacket
} from '../../src/lightning/onion/construct';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';
import { computeSharedSecrets } from '../../src/lightning/onion/sphinx-crypto';
import { assetUpdateOutbox } from '../../src/lightning/storage/asset-update-outbox';
import { settledRounds } from '../../src/lightning/storage/asset-update-settled';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	announce,
	completeRecoveryHost,
	finalTestNode
} from './helpers/asset-conversion-node';
import {
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import {
	internals,
	payInvoice,
	profileNodePair,
	receivingOf,
	type IProfileNodePair,
	type IProfileNodePairOptions
} from './helpers/asset-payments-node';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import {
	TEMPORARY_CHANNEL_FAILURE,
	TEMPORARY_NODE_FAILURE
} from './helpers/asset-payments-refusals';
import {
	hashOf,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { curveOnce } from './helpers/curve-once';
import { generateFinalGeneration } from './helpers/final-generation';
import { records } from './helpers/final-network';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Node = IProfileNodePair['sender']['node'];
type Invoice = { paymentHash: Buffer; paymentSecret: Buffer };

/** What the peer's host lets it offer. Its channel takes 20 from a side. */
const PEER = { maxHtlcs: 20 };
/** The host of the wallet under the rules says nothing, or takes fewer. */
const OWN = { maxHtlcs: undefined };
const FEW = { maxHtlcs: 3 };
const INVALID_ONION_BLINDING = 0x8000 | 0x4000 | 24;

describe("Mainnet's rules: how many payments an asset channel takes from the peer", function () {
	this.timeout(120_000);
	withAssetOpens();
	const s = scratch('final-asset-limit-');
	let open: { close(): void } | undefined;
	const { from } = settledRounds;
	afterEach(() => {
		settledRounds.from = from;
		open?.close();
		open = undefined;
		s.release();
	});

	const inWorld = (test: () => Promise<void>) => (): Promise<void> =>
		withPaymentsSwitch(() => curveOnce(test));
	const storeOf = (node: Node): SqliteStorage => (node as Any).storage;
	/** Whether this side accepted the channel's opening: the receiver, and C of a forward. */
	const accepted = (store: SqliteStorage): boolean => {
		const [{ candidate }] = store.loadFinalDaemonOpenings();
		return !store.loadFinalOpening(candidate.channelId)!.isInitiator;
	};
	const keepRules = (node: Node): void => {
		records().turnOnMainnetRules(storeOf(node));
		// A node reads this once, before the hook that calls this.
		(node as Any).finalRules = true;
	};
	const pair = async (
		o: { rules?: boolean } & Partial<IProfileNodePairOptions> = {}
	): Promise<IProfileNodePair> => {
		const { rules = true, ...options } = o;
		const w = await profileNodePair(s, {
			generation: 6,
			auxiliary: PEER,
			receiverAuxiliary: OWN,
			beforeRestore: (node) => {
				if (rules && accepted(storeOf(node))) keepRules(node);
			},
			...options
		});
		open = w;
		return w;
	};
	const invoiceAt = (w: IProfileNodePair, hold = true): Invoice =>
		w.receiver.node.createInvoice({
			amountMsat: 5_000n,
			description: 'limit',
			...(hold && { hold })
		});
	/** `n` payments of the peer, each to a held invoice, offered at once. */
	const crowd = async (w: IProfileNodePair, n: number): Promise<Invoice[]> => {
		const all = Array.from({ length: n }, () => invoiceAt(w));
		for (const invoice of all) payInvoice(w, invoice);
		await w.settle();
		return all;
	};
	const paymentOf = (
		w: IProfileNodePair,
		{ paymentHash }: Invoice
	): IPaymentInfo =>
		internals(w.sender.node).payments.get(paymentHash.toString('hex'))!;
	/** The peer's payments as its wallet has them: open, done, or the failure with the hop it names. */
	const stand = (w: IProfileNodePair, all: readonly Invoice[]): string[] =>
		all.map((invoice) => {
			const { status, failureCode, failureSourceIndex } = paymentOf(w, invoice);
			return status === PaymentStatus.FAILED
				? `failed ${failureCode} at ${failureSourceIndex}`
				: status === PaymentStatus.COMPLETED
				? 'done'
				: 'open';
		});
	const BACK = `failed ${TEMPORARY_NODE_FAILURE} at 0`;
	const NEVER = 'failed undefined at undefined';
	/** What the peer heard of its rounds that were refused. */
	const heard = (w: IProfileNodePair): string[] =>
		w.managerErrors[w.sender.side].filter((e) => e.includes('refused'));
	const refusalOf = (left: number): string =>
		`Error: Asset update refused by the peer: The round would leave ${left} asset HTLCs of its sender open, and this wallet takes 8 at most`;
	/** The records that the receiver has of the channel. */
	const journal = (w: IProfileNodePair): string[] =>
		w.receiver.store
			.readAssetSpliceJournal(w.p.id)
			.records.map((r) => JSON.stringify(r));
	/** `n` payments of the receiver, held at the peer. */
	const back = async (w: IProfileNodePair, n: number): Promise<Invoice[]> => {
		const all = Array.from({ length: n }, () =>
			w.sender.node.createInvoice({
				amountMsat: 5_000n,
				description: 'back',
				hold: true
			})
		);
		for (const invoice of all)
			payInvoice({ ...w, sender: w.receiver, receiver: w.sender }, invoice);
		await w.settle();
		return all;
	};
	const backIsDone = (w: IProfileNodePair, { paymentHash }: Invoice): boolean =>
		internals(w.receiver.node).payments.get(paymentHash.toString('hex'))!
			.status === PaymentStatus.COMPLETED;
	const times = (n: number, what: string): string[] => Array(n).fill(what);
	const settleAll = async (
		w: IProfileNodePair,
		all: readonly Invoice[]
	): Promise<void> => {
		for (const { paymentHash } of all)
			expect(w.receiver.node.settleHeldHtlc(paymentHash)).to.equal(true);
		await w.settle();
	};
	/** What the receiver's host was told, as "<outcome> <id>". */
	const ends = (w: IProfileNodePair): string[] =>
		w.outcomes[w.receiver.side].map((x) => `${x.outcome} ${x.htlcId}`);
	const refusals = (w: IProfileNodePair): number =>
		w.logs[w.receiver.side].filter((l) => l.action === 'refused_over_limit')
			.length;

	it(
		'refuses a round that would leave a ninth open: the peer hears why, and the channel goes on',
		inWorld(async () => {
			const w = await pair();
			const [ours] = await back(w, 1);
			const first = await crowd(w, 5);
			// What the peer settles goes in the same round as what it offers.
			expect(w.sender.node.settleHeldHtlc(ours.paymentHash)).to.equal(true);
			expect(stand(w, await crowd(w, 4))).to.deep.equal(times(4, NEVER));
			expect(heard(w)).to.deep.equal([refusalOf(9)]);
			// The settle goes alone, at the next block.
			await w.block();
			expect(backIsDone(w, ours)).to.equal(true);
			const all = [...first, ...(await crowd(w, 3))];
			expect(stand(w, all)).to.deep.equal(times(8, 'open'));
			await settleAll(w, all);
			expect(stand(w, all)).to.deep.equal(times(8, 'done'));
			expect(w.asked[w.receiver.side].length).to.equal(8);
			expect(refusals(w)).to.equal(0);
		})
	);

	it(
		'keeps nothing of a ninth, however often the peer asks',
		inWorld(async () => {
			const w = await pair();
			const all = await crowd(w, 8);
			const before = journal(w);
			for (let n = 0; n < 5; n++)
				expect(stand(w, await crowd(w, 1))).to.deep.equal([NEVER]);
			expect(heard(w)).to.deep.equal(times(5, refusalOf(9)));
			expect(journal(w)).to.deep.equal(before);
			expect(w.asked[w.receiver.side].length).to.equal(8);
			expect(ends(w)).to.deep.equal([]);
			// There is room again once one has gone.
			await settleAll(w, all.slice(0, 1));
			expect(stand(w, await crowd(w, 1))).to.deep.equal(['open']);
		})
	);

	it(
		'takes a round that only removes, while twelve of the peer are open from before the rules',
		inWorld(async () => {
			const w = await pair({ rules: false });
			const [ours] = await back(w, 1);
			const all = await crowd(w, 12);
			records().turnOnMainnetRules(w.receiver.store);
			await w.restart(w.receiver.side);
			expect(w.sender.node.settleHeldHtlc(ours.paymentHash)).to.equal(true);
			await w.settle();
			expect(backIsDone(w, ours)).to.equal(true);
			// A round of this side brings its own payment.
			const [again] = await back(w, 1);
			expect(w.sender.node.settleHeldHtlc(again.paymentHash)).to.equal(true);
			await w.settle();
			expect(backIsDone(w, again)).to.equal(true);
			expect(heard(w)).to.deep.equal([]);
			expect(stand(w, await crowd(w, 1))).to.deep.equal([NEVER]);
			expect(heard(w)).to.deep.equal([refusalOf(13)]);
			await settleAll(w, all);
			expect(stand(w, all)).to.deep.equal(times(12, 'done'));
		})
	);

	it(
		'takes a round that it has on record when the rules begin, and sends back what is over',
		inWorld(async () => {
			const w = await pair({ rules: false });
			const [first] = await crowd(w, 1);
			// The peer does not hear that its next round was taken.
			w.p.link.cutAt({ from: w.receiver.side, name: 'asset_update' });
			const rest = await crowd(w, 11);
			expect(w.p.link.connected).to.equal(false);
			records().turnOnMainnetRules(w.receiver.store);
			await w.restart(w.receiver.side);
			expect(heard(w)).to.deep.equal([]);
			expect(stand(w, [first, ...rest])).to.deep.equal([
				...times(8, 'open'),
				...times(4, BACK)
			]);
		})
	);

	it(
		'sends one too many back at once where the host takes three, without asking it, and keeps the three',
		inWorld(async () => {
			const w = await pair({ receiverAuxiliary: FEW });
			// Without a chain the look at the funding reports errors at the start.
			const errors = [...w.nodeErrors[w.receiver.side]];
			const all = await crowd(w, 5);
			expect(stand(w, all)).to.deep.equal([
				...times(3, 'open'),
				...times(2, BACK)
			]);
			expect(w.asked[w.receiver.side].length).to.equal(3);
			expect(ends(w)).to.deep.equal(['failed 3', 'failed 4']);
			// There is room again once one has gone.
			await settleAll(w, all.slice(0, 1));
			const [next, late] = await crowd(w, 2);
			expect(stand(w, [next, late])).to.deep.equal(['open', BACK]);
			await settleAll(w, [...all.slice(1, 3), next]);
			expect(stand(w, [...all.slice(0, 3), next])).to.deep.equal(
				times(4, 'done')
			);
			expect(w.asked[w.receiver.side].length).to.equal(4);
			expect(w.nodeErrors[w.receiver.side]).to.deep.equal(errors);
			expect(heard(w)).to.deep.equal([]);
		})
	);

	it(
		'does not count one that goes back for another reason, for those after it in the same round',
		inWorld(async () => {
			const w = await pair({ receiverAuxiliary: FEW });
			const unknown = {
				paymentHash: hashOf(99),
				paymentSecret: Buffer.alloc(32, 7)
			};
			const all = [unknown, ...Array.from({ length: 3 }, () => invoiceAt(w))];
			for (const invoice of all) payInvoice(w, invoice);
			await w.settle();
			const [first, ...rest] = stand(w, all);
			expect(first).to.match(/^failed \d+ at 0$/);
			expect(rest).to.deep.equal(times(3, 'open'));
			expect(refusals(w)).to.equal(0);
		})
	);

	it(
		'takes as many as before without the rules',
		inWorld(async () => {
			const w = await pair({ rules: false });
			expect(stand(w, await crowd(w, 12))).to.deep.equal(times(12, 'open'));
			expect(refusals(w)).to.equal(0);
		})
	);

	it(
		'says so of the channel for a payment that is to be sent on, and leaves its forward unmade',
		inWorld(async () => {
			const w: IProfileForwardWorld = await profileForwardWorld(s, {
				generation: 6,
				outLane: true,
				auxiliary: PEER,
				beforeRestore: (node) => {
					if (accepted(storeOf(node))) return;
					keepRules(node);
					const { auxiliaryChannels, channelManager } = node as Any;
					Object.assign(auxiliaryChannels, FEW);
					Object.assign(channelManager.config.auxiliaryChannels, FEW);
				}
			});
			open = w;
			const add = (n: number): bigint => {
				const { ok, id } = w.cAdd({
					scid: w.outLane.alias,
					preimage: preimageOf(n)
				});
				expect(ok).to.equal(true);
				return id;
			};
			for (let n = 0; n < 4; n++) add(n);
			await w.settle();
			expect(w.asks.length).to.equal(3);
			expect(w.outLane.offered.size).to.equal(3);
			expect(w.rows().length).to.equal(3);
			expect(w.cFailed).to.deep.equal([
				`3 origin 0 code ${TEMPORARY_CHANNEL_FAILURE}`
			]);
			w.outLane.fulfil(0n, preimageOf(0));
			await w.settle();
			add(4);
			await w.settle();
			expect(w.asks.length).to.equal(4);
			expect(w.cFulfilled.length).to.equal(1);
			expect(w.cFailed.length).to.equal(1);
		})
	);

	it(
		'sends it back after a stop before it was looked at',
		inWorld(async () => {
			const w = await pair({ receiverAuxiliary: FEW });
			(w.receiver.node as Any).handleIncomingHtlc = (): void => undefined;
			const all = await crowd(w, 4);
			expect(stand(w, all)).to.deep.equal(times(4, 'open'));
			await w.crash(w.receiver.side);
			expect(stand(w, all)).to.deep.equal([...times(3, 'open'), BACK]);
			expect(w.asked[w.receiver.side].length).to.equal(3);
			await settleAll(w, all.slice(0, 3));
			expect(stand(w, all.slice(0, 3))).to.deep.equal(times(3, 'done'));
		})
	);

	it(
		'sends it back once after a stop at the write of its failure',
		inWorld(async () => {
			const w = await pair({ receiverAuxiliary: FEW });
			const store = w.receiver.store as Any;
			const append = store.appendAssetSpliceEvent;
			store.appendAssetSpliceEvent = function (...a: Any[]): unknown {
				if (a[2]?.kind === 'asset-update-outbox') throw new Error('no power');
				return append.apply(store, a);
			};
			const all = await crowd(w, 4);
			expect(stand(w, all)).to.deep.equal(times(4, 'open'));
			store.appendAssetSpliceEvent = append;
			await w.crash(w.receiver.side);
			expect(stand(w, all)).to.deep.equal([...times(3, 'open'), BACK]);
			await w.restart(w.receiver.side);
			expect(ends(w)).to.deep.equal(['failed 3']);
			await settleAll(w, all.slice(0, 3));
			expect(stand(w, all.slice(0, 3))).to.deep.equal(times(3, 'done'));
		})
	);

	it(
		'keeps what was held or settled of the twelve that a channel has when the rules begin',
		inWorld(async () => {
			const w = await pair({ rules: false });
			const taken = await crowd(w, 10);
			(w.receiver.node as Any).handleIncomingHtlc = (): void => undefined;
			const unseen = await crowd(w, 2);
			// The peer hears of the tenth only after the restart.
			expect(w.receiver.node.settleHeldHtlc(taken[9].paymentHash)).to.equal(
				true
			);
			w.cut();
			await w.settle();
			expect(stand(w, [...taken, ...unseen])).to.deep.equal(times(12, 'open'));
			records().turnOnMainnetRules(w.receiver.store);
			await w.restart(w.receiver.side);
			expect(stand(w, taken)).to.deep.equal([...times(9, 'open'), 'done']);
			expect(stand(w, unseen)).to.deep.equal(times(2, BACK));
			await settleAll(w, taken.slice(0, 9));
			expect(stand(w, taken)).to.deep.equal(times(10, 'done'));
		})
	);

	it(
		'grows by no more than any payment that goes back, when the peer tries again and again',
		inWorld(async () => {
			const TRIES = 8;
			// What each leaves before closed rounds are put together in one record.
			settledRounds.from = 1000;
			/** The records that each of `TRIES` payments that go back leaves in the journal, one after the other. */
			const grown = async (
				rules: boolean,
				invoice: (w: IProfileNodePair) => Invoice
			): Promise<{ records: number; bytes: number }> => {
				const w = await pair({ rules, receiverAuxiliary: FEW });
				const side = w.receiver.side;
				const first = await crowd(w, 3);
				const before = journal(w);
				const tries: Invoice[] = [];
				w.sender.node.on('payment:failed', () => {
					if (tries.length === TRIES) return;
					tries.push(invoice(w));
					payInvoice(w, tries.at(-1)!);
				});
				tries.push(invoice(w));
				payInvoice(w, tries[0]);
				await w.settle();
				expect(stand(w, tries).every((x) => x.startsWith('failed'))).to.equal(
					true
				);
				expect(tries.length).to.equal(TRIES);
				expect(refusals(w)).to.equal(rules ? TRIES : 0);
				expect(ends(w).length, 'the host hears of each once').to.equal(TRIES);
				expect(w.asked[side].length).to.equal(rules ? 3 : 3 + TRIES);
				expect(
					assetUpdateOutbox(w.receiver.store, w.p.id).outbox,
					'nothing waits'
				).to.equal(0);
				expect(
					(w.receiver.node as Any).receivedHtlcSharedSecrets.size
				).to.equal(3);
				expect(stand(w, first)).to.deep.equal(times(3, 'open'));
				const added = journal(w).slice(before.length);
				const half = added.length / 2;
				expect(
					added.slice(half).join('').length,
					'a later one leaves as much'
				).to.be.closeTo(added.slice(0, half).join('').length, 100 * TRIES);
				w.close();
				open = undefined;
				return {
					records: added.length / TRIES,
					bytes: added.join('').length / TRIES
				};
			};
			const other = await grown(false, () => ({
				paymentHash: Buffer.from(
					Array.from({ length: 32 }, () => Math.random() * 256)
				),
				paymentSecret: Buffer.alloc(32, 7)
			}));
			const over = await grown(true, (w) => invoiceAt(w));
			expect(over.records).to.equal(other.records);
			expect(over.bytes).to.be.at.most(1.01 * other.bytes);
		})
	).timeout(240_000);

	it(
		'counts by the same number how many parts an invoice says it takes',
		inWorld(async () => {
			for (const [rules, most] of [
				[true, 8],
				[false, 20]
			] as const) {
				const w = await pair({ rules });
				expect(
					receivingOf(w.receiver.manager, w.p.channelId)!.maxHtlcs
				).to.equal(most);
				w.close();
				open = undefined;
			}
		})
	);

	it(
		'fails one too many in a blinded path with the failure of the path',
		inWorld(async () => {
			const w = await pair({ receiverAuxiliary: FEW });
			await crowd(w, 3);
			const { manager, store } = w.sender;
			const node = Buffer.from(w.p.nodeIds[w.receiver.side], 'hex');
			const blinded = constructBlindedPath(Buffer.alloc(32, 5), [node], [{}]);
			const session = Buffer.alloc(32, 6);
			const cltvExpiry = w.tip() + 144;
			const hop = {
				pubkey: node,
				payload: {
					amountToForwardMsat: 5_000n,
					totalAmountMsat: 5_000n,
					outgoingCltvValue: cltvExpiry,
					encryptedRecipientData: blinded.blindedHops[0].encryptedData,
					blindingPoint: blinded.blindingPoint
				}
			};
			const onion = encodeOnionPacket(
				constructOnionPacket(session, [hop], hashOf(9))
			);
			const reasons: Buffer[] = [];
			manager.on('htlc:failed', (_channel, _id, reason) => {
				reasons.push(reason);
			});
			const id = nextIdOf(store, w.p.id);
			const added = profileAdd(manager, w.p.channelId, id, 9, {
				cltvExpiry,
				onion
			});
			expect(added.ok, added.error).to.equal(true);
			await w.settle();
			expect(refusals(w)).to.equal(1);
			expect(w.asked[w.receiver.side].length).to.equal(3);
			expect(reasons.length).to.equal(1);
			const { sharedSecrets } = computeSharedSecrets(session, [node]);
			const { failureCode } = decryptFailureMessage(
				sharedSecrets,
				reasons[0]
			)!.failure;
			expect(failureCode).to.equal(INVALID_ONION_BLINDING);
		})
	);

	/** The receiver's wallet is under the rules when its node is made, and its host says `maxHtlcs`. */
	const underRules = (maxHtlcs?: number): Promise<IProfileNodePair> =>
		pair({
			rules: false,
			receiverAuxiliary: { maxHtlcs },
			afterTypePair: ({ devices }) => {
				for (const { store } of devices)
					if (accepted(store)) records().turnOnMainnetRules(store);
			}
		});
	const said = (node: Node): unknown[] =>
		node
			.getActionLog()
			.filter(({ action }) => action === 'asset_payments_limited')
			.map(({ category, data }) => ({ category, ...data }));

	it(
		'says nothing at a start where the host takes 8, or names no number',
		inWorld(async () => {
			for (const maxHtlcs of [8, undefined]) {
				const w = await underRules(maxHtlcs);
				expect(said(w.receiver.node), String(maxHtlcs)).to.deep.equal([]);
				w.close();
				open = undefined;
			}
		})
	);

	it(
		"counts a host's number above 8 as 8, in what it offers and takes, and says so once at a start",
		inWorld(async () => {
			const w = await underRules(12);
			expect(said(w.receiver.node)).to.deep.equal([
				{ category: 'channel', maxHtlcs: 12, most: 8 }
			]);
			expect(said(w.sender.node), 'without the rules').to.deep.equal([]);
			await back(w, 8);
			expect(await back(w, 1).catch((e: { code?: string }) => e.code)).to.equal(
				'ASSET_HTLC_LIMIT_REACHED'
			);
			const { manager, store } = w.receiver;
			const id = nextIdOf(store, w.p.id);
			expect(
				profileAdd(manager, w.p.channelId, id, 9, {
					cltvExpiry: w.tip() + 144
				}).ok,
				'nor past the node'
			).to.equal(false);
			const all = await crowd(w, 8);
			expect(stand(w, all)).to.deep.equal(times(8, 'open'));
			expect(stand(w, await crowd(w, 1))).to.deep.equal([NEVER]);
		})
	);

	it('announces no more than 8 when an asset channel is opened, whatever the host says', () => {
		const wallet = (n: number): { db: SqliteStorage; mnemonic: string } => {
			const { mnemonic, binding } = generateFinalGeneration(6);
			const db = SqliteStorage.createFinalWallet(
				path.join(s.dir(), n + '.db'),
				binding
			);
			s.closing(() => db.close());
			records().turnOnMainnetRules(db);
			return { db, mnemonic };
		};
		const nodes = [0, 1].map((n) =>
			finalTestNode(6, {
				wallet: wallet(n),
				host: { ...completeRecoveryHost(), contribution: () => 300_000n },
				auxiliary: { maxHtlcs: 12 }
			})
		);
		open = { close: (): void => nodes.forEach((n) => n.close()) };
		const sent: { type: number; payload: Buffer }[] = [];
		for (const [i, { node }] of nodes.entries()) {
			announce(node, nodes[1 - i].node.getLocalFeatures());
			node.on('message:outbound', (_peer, type, payload) => {
				sent.push({ type, payload });
			});
		}
		const [opener, acceptor] = nodes.map(({ node }) => node);
		const payloadOf = (type: MessageType): Buffer =>
			sent.find((m) => m.type === type)!.payload;
		opener.openChannelV2(acceptor.getNodeId(), {
			dualFundedAssets: true,
			fundingSatoshis: 300_000n,
			fundingFeeratePerkw: 1000,
			commitmentFeeratePerkw: 1000
		});
		const offer = payloadOf(MessageType.OPEN_CHANNEL2);
		expect(decodeOpenChannel2Message(offer).maxAcceptedHtlcs).to.equal(8);
		acceptor.handlePeerMessage(
			opener.getNodeId(),
			MessageType.OPEN_CHANNEL2,
			offer
		);
		expect(
			decodeAcceptChannel2Message(payloadOf(MessageType.ACCEPT_CHANNEL2))
				.maxAcceptedHtlcs
		).to.equal(8);
	});
});
