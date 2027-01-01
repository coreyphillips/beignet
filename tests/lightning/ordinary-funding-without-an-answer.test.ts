/**
 * An ordinary channel while the server has no answer for the history of its
 * funding: a spend of it is found by its txid, and is handled as any other.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	computeScriptHash,
	type IFundingSpends
} from '../../src/lightning/chain/chain-watcher';
import { signRemoteCommitment } from '../../src/lightning/channel/commitment-builder';
import { ordinaryFundingSpends } from '../../src/lightning/channel/ordinary-funding-spends';
import { TransactionPlaces } from '../../src/lightning/chain/transaction-places';
import type { ICommitmentBroadcast } from '../../src/lightning/chain/types';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import type { IChannelInfo } from '../../src/lightning/node/types';
import { createFundingScript } from '../../src/lightning/script/funding';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { TestChain } from './helpers/auxiliary-chain';
import { connectNodes, createNode } from './helpers/loopback-nodes';
import {
	ordinaryWorld,
	settle,
	UnreadServer,
	type OrdinaryKind,
	type OrdinaryWorld
} from './helpers/unread-ordinary';
import { writableState } from './helpers/writable-state';

const KINDS: OrdinaryKind[] = ['static_remotekey', 'anchors', 'taproot'];
const DESTINATION = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 0x42)]);

/** The peer's state before the first payment, its current one, or this side's own. */
type Which = 'old' | 'current' | 'own';

describe('an ordinary channel while the server has no answer for the funding', function () {
	this.timeout(60_000);
	let world: OrdinaryWorld | undefined;
	const open = async (
		kind: OrdinaryKind = 'static_remotekey',
		payments?: number,
		confirmed?: boolean
	): Promise<OrdinaryWorld> => {
		world?.stop();
		return (world = await ordinaryWorld(kind, payments, confirmed));
	};
	afterEach(() => {
		world?.stop();
		world = undefined;
	});

	/** The close goes into the next block. What the wallet has of it and what it sends in 155 blocks. */
	async function closeWith(w: OrdinaryWorld, which: Which): Promise<object> {
		if (which === 'own') {
			const { ok, error } = w.manager.forceClose(w.id, DESTINATION, 10);
			expect(ok, error).to.equal(true);
			await w.block();
		} else await w.block(which === 'old' ? w.states[1] : w.states.at(-1));
		const { close } = w;
		await w.blocks(4);
		w.chain.advance(150);
		await w.minute();
		await w.block();
		expect(w.errors).to.deep.equal([]);
		return { close, sent: [...w.sent], after: w.close };
	}

	for (const kind of KINDS)
		for (const which of ['old', 'current', 'own'] as Which[])
			it(`${kind}: ${which}, in the same block and with the same claims as with an answer`, async () => {
				const answered = await closeWith(await open(kind), which);
				expect(answered).to.have.nested.property('close.height', 107);
				expect(answered).to.have.property('sent').that.is.not.empty;

				const w = await open(kind);
				w.silence(w.script, ...w.shared);
				await w.minute();
				expect(await closeWith(w, which)).to.deep.equal(answered);

				const again = await open(kind);
				again.silence(again.script, ...again.shared);
				await again.restart();
				await again.minute();
				expect(await closeWith(again, which)).to.deep.equal(answered);
			});

	for (const kind of KINDS)
		it(`${kind}: a store without the list of an older version finds an old state by what all states pay`, async () => {
			const w = await open(kind);
			w.store.deletePeerCommitmentTxids(w.id.toString('hex'), w.outpoint);
			w.silence(w.script);
			await w.minute();
			await w.block(w.states[1]);
			expect(w.close).to.include({
				type: 'THEIR_REVOKED_COMMITMENT',
				txid: w.states[1].getId(),
				height: 107
			});
			expect(w.sent).to.not.be.empty;
			expect(w.server.asked.flat()).to.not.include(w.states[1].getId());
		});

	it('asks for the newest states first, 20 at a time, and for the close alone once it is found', async () => {
		const w = await open('static_remotekey', 14);
		expect(w.states).to.have.length(28);
		expect(w.listed).to.deep.equal(w.states.map((state) => state.getId()));
		w.silence(w.script, ...w.shared);
		await w.minute();
		expect(w.server.asked).to.be.empty;
		await w.minute();
		const [message, last] = w.server.asked;
		expect(w.server.asked.map(({ length }) => length)).to.deep.equal([20, 9]);
		expect(message).to.include.members(w.listed.slice(-19));
		// The last one is this side's own commitment.
		expect(new Set([...message, ...last])).to.have.property('size', 29);
		expect([...message, ...last]).to.include.members(w.listed);

		w.server.asked.length = 0;
		await w.block(w.states[3]);
		expect(
			w.server.asked.flat().filter((txid) => txid === w.states[3].getId())
		).to.have.length(1);
		w.server.asked.length = 0;
		await w.blocks(2);
		expect(w.server.asked).to.deep.equal([
			[w.states[3].getId()],
			[w.states[3].getId()]
		]);
	});

	it('asks for nothing while the history has an answer, and stops with the next one', async () => {
		const w = await open();
		w.pay(2, false);
		await w.blocks(3);
		await w.minute();
		await w.restart();
		await w.block();
		expect(w.server.asked).to.be.empty;

		w.silence(w.script, ...w.shared);
		await w.blocks(2);
		expect(w.server.asked).to.not.be.empty;
		w.answer();
		await w.block();
		const { length } = w.server.asked;
		await w.block(w.states[1]);
		await w.blocks(2);
		expect(w.server.asked).to.have.length(length);
		expect(w.close).to.include({ txid: w.states[1].getId(), height: 114 });
	});

	it('asks for the close on record first after a start', async () => {
		const w = await open('static_remotekey', 14);
		w.silence(w.script, ...w.shared);
		await w.minute();
		await w.block(w.states[3]);
		await w.restart();
		await w.blocks(2);
		expect(w.server.asked[0][0]).to.equal(w.states[3].getId());
		expect(w.close).to.include({ height: 107 });
	});

	it('goes by the record of the same funding, by the delay of the peer, and by what a block has', async () => {
		const w = await open();
		const channel = w.manager.getChannel(w.id)!;
		const close = w.states[1].getId();
		const at = { txid: w.funding.getId(), outputIndex: 0 };
		const spends = (spentOutpoint = at): IFundingSpends =>
			ordinaryFundingSpends(
				channel,
				[at],
				{
					txid: close,
					blockHeight: 107,
					spentOutpoint
				} as ICommitmentBroadcast,
				() => undefined
			);
		expect(spends().first()[0]).to.equal(close);
		expect(spends().height(close)).to.equal(107);
		const other = spends({ txid: 'aa'.repeat(32), outputIndex: 0 });
		expect(other.first()).to.not.be.empty;
		expect(other.first()).to.not.include(close);
		expect(other.height(close)).to.equal(undefined);

		const state = writableState(channel);
		state.localConfig = { ...state.localConfig, toSelfDelay: 144 };
		expect(spends().within).to.equal(72);
		expect(spends().inBlock()).to.equal(true);
		// The channel is on a splice that waits for its block.
		state.unconfirmedSpliceTxs = [
			{ txid: w.funding.getHash(), txHex: w.funding.toHex() }
		];
		expect(spends().inBlock()).to.equal(false);
	});

	it('takes the height of a spend from the history of any of its outputs', async () => {
		const w = await open();
		const old = w.states[1];
		w.silence(w.script, ...w.shared, old.outs[0].script);
		await w.minute();
		await w.block(old);
		expect(w.close).to.include({ txid: old.getId(), height: 107 });
		expect(w.server.hints).to.be.empty;
	});

	it('asks for nothing after one read without an answer', async () => {
		const w = await open();
		w.silence(w.script, ...w.shared);
		w.server.announceScript(w.scriptHash);
		await settle();
		expect(w.server.histories.length).to.be.above(0);
		expect(w.server.asked).to.be.empty;
	});

	it('reads the newest of a script that has many, and the others at later blocks', async () => {
		const w = await open();
		w.store.deletePeerCommitmentTxids(w.id.toString('hex'), w.outpoint);
		const read: string[] = [];
		const get = w.server.getTransaction.bind(w.server);
		w.server.getTransaction = (txid): Promise<Buffer> => {
			read.push(txid);
			return get(txid);
		};
		const others = Array.from({ length: 50 }, (_, i) => {
			const other = new Transaction();
			other.addInput(Buffer.alloc(32, i + 1), 0);
			other.addOutput(w.shared[0], 1_000);
			w.chain.seed(other);
			return other.getId();
		});
		w.silence(w.script);
		await w.minute();
		const newest = [...others].reverse();
		for (const [from, to] of [
			[0, 20],
			[20, 40]
		]) {
			read.length = 0;
			await w.block();
			expect(read).to.have.members(newest.slice(from, to));
		}
		await w.block(w.states[1]);
		expect(w.close).to.include({ txid: w.states[1].getId() });
	});

	it('goes by the read that began last, also where another one ends after it', async () => {
		const w = await open();
		const read = w.server.getScriptHashHistory.bind(w.server);
		const late: (() => void)[] = [];
		w.server.getScriptHashHistory = async (hash): ReturnType<typeof read> => {
			if (hash === w.scriptHash && late.length < 3)
				await new Promise<void>((_, reject) =>
					late.push(() => reject(new Error('no answer')))
				);
			return read(hash);
		};
		for (let i = 0; i < 4; i++) await w.minute();
		expect(late).to.have.length(3);
		for (const end of late) end();
		await settle();
		expect(w.watcher.fundingUnreadSince(w.id)).to.equal(undefined);
		expect(w.server.asked).to.be.empty;
	});

	describe('a history without the funding itself', () => {
		it('starts the search where a block had it, and says nothing about a close', async () => {
			const w = await open();
			w.server.empty.add(w.scriptHash);
			w.silence(...w.shared);
			await w.blocks(2);
			expect(w.server.asked).to.not.be.empty;
			await w.block(w.states[1]);
			const { close } = w;
			expect(close).to.include({
				type: 'THEIR_REVOKED_COMMITMENT',
				height: 109
			});
			// Not even for a moment does such a list take it back.
			const heights = new Set<number | undefined>();
			w.manager.on('monitor:updated', () => heights.add(w.close?.height));
			await w.blocks(3);
			expect([...heights]).to.deep.equal([109]);
			expect(w.close).to.deep.equal(close);
		});

		it('is an answer where no block had it yet', async () => {
			const w = await open('static_remotekey', 0, false);
			w.server.empty.add(w.scriptHash);
			await w.blocks(3);
			expect(w.server.asked).to.be.empty;
		});

		it('is one after a start, and while the last block does not follow the one before it', async () => {
			const w = await open();
			w.server.empty.add(w.scriptHash);
			w.chain.advance(3);
			await settle();
			w.chain.advance(3);
			await settle();
			expect(w.server.asked).to.be.empty;
		});
	});

	it('takes nothing that is not the transaction itself', async () => {
		const w = await open();
		const old = w.states[1];
		// Pays somebody else, spends the funding, and has another id.
		const other = Transaction.fromBuffer(old.toBuffer());
		other.outs[0].script = DESTINATION;
		w.server.gives.set(old.getId(), other.toBuffer());
		w.server.gives.set(w.states[2].getId(), Buffer.from('no transaction'));
		w.silence(w.script, ...w.shared);
		await w.blocks(3);
		expect(w.server.asked.flat()).to.include(old.getId());
		expect(w.close).to.equal(undefined);
		expect(w.sent).to.be.empty;
		expect(w.errors).to.deep.equal([]);
	});

	it('does not take a transaction that spends something else', async () => {
		const w = await open();
		const list = w.store.loadPeerCommitmentTxids.bind(w.store);
		const other = w.coins.getId();
		w.store.loadPeerCommitmentTxids = (...args): Buffer =>
			Buffer.concat([list(...args), Buffer.from(other, 'hex')]);
		w.silence(w.script, ...w.shared);
		await w.blocks(2);
		expect(w.server.asked.flat()).to.include(other);
		expect(w.close).to.equal(undefined);
		// It is not the one that is looked for, so the others are asked for on.
		await w.block(w.states[1]);
		expect(w.close).to.include({ txid: w.states[1].getId() });
	});

	it('has the penalty sent for a spend whose height nobody tells, and learns the height later', async () => {
		const w = await open();
		const old = w.states[1];
		w.silence(w.script, ...old.outs.map(({ script }) => script));
		w.server.tellsHeight = false;
		// What the peer said of the block of the funding, which is no floor.
		writableState(w.manager.getChannel(w.id)!).fundingConfirmationHeight = 101;
		await w.minute();
		await w.block(old);
		expect(w.close).to.include({ txid: old.getId(), height: 0 });
		expect(w.server.hints).to.deep.equal([{ known: undefined }]);
		expect(w.sent.map(([height]) => height)).to.deep.equal(
			w.sent.map(() => 107)
		);
		expect(w.sent).to.not.be.empty;
		// It can need more than one turn to find the block, with no other between.
		await w.minute();
		expect(w.close).to.include({ txid: old.getId(), height: 0 });
		w.server.tellsHeight = true;
		await w.minute();
		expect(w.close).to.include({ txid: old.getId(), height: 107 });
		w.server.asked.length = 0;
		await w.minute();
		expect(w.server.asked).to.deep.equal([]);
		await w.block();
		expect(w.server.hints.at(-1)).to.deep.equal({ known: 107 });
		// What is on record is not taken back where nobody tells it any more.
		w.server.tellsHeight = false;
		await w.block();
		await w.restart();
		await w.blocks(2);
		expect(w.close).to.include({ txid: old.getId(), height: 107 });
	});

	for (const said of [0, 101, 0xffffff])
		it(`finds the block of a close on a server that says no height, with block ${said} on record for the funding`, async () => {
			const w = await open();
			writableState(w.manager.getChannel(w.id)!).fundingConfirmationHeight =
				said;
			const places = new TransactionPlaces(async (txid, heights) => {
				const at = w.chain.confirmed.get(txid)?.height;
				return heights.map((height) =>
					at === undefined ? 'none' : at === height ? 'here' : 'elsewhere'
				);
			});
			w.server.getTransactionHeight = async (
				txid,
				hints
			): Promise<number | undefined> =>
				(await places.find(txid, w.chain.height, hints)) ?? undefined;
			const [, old] = w.states;
			w.silence(w.script, ...old.outs.map(({ script }) => script));
			w.chain.mine(old);
			w.chain.advance(1_500);
			await w.minute();
			await w.minute();
			expect(w.close).to.include({ txid: old.getId() });
			await w.minute();
			expect(w.close).to.include({ txid: old.getId(), height: 107 });
		});

	it('follows a reorganisation as with an answer', async () => {
		const run = async (silent: boolean): Promise<unknown[]> => {
			const w = await open();
			if (silent) w.silence(w.script, ...w.shared);
			await w.minute();
			const [, old, , another] = w.states;
			const seen: unknown[] = [];
			await w.block(old);
			seen.push(w.close);
			await w.reorganise();
			seen.push(w.close);
			w.chain.height = 108;
			await w.block();
			seen.push(w.close);
			await w.reorganise(true);
			await w.block();
			await w.block(another);
			seen.push(w.close, [...w.sent]);
			if (silent) expect(w.server.asked.flat()).to.include(another.getId());
			return seen;
		};
		const answered = await run(false);
		expect(answered).to.have.nested.property('[3].height', 110);
		expect(await run(true)).to.deep.equal(answered);
	});

	it('finds the splice that spent the funding before, and an old state on it', async () => {
		const splice = async (w: OrdinaryWorld): Promise<Transaction> => {
			const tx = new Transaction();
			tx.version = 2;
			tx.addInput(w.funding.getHash(), 0);
			tx.addOutput(DESTINATION, 2_990_000);
			w.silence(w.script, ...w.shared);
			await w.leaveFor(tx);
			return tx;
		};
		const w = await open();
		const spent: string[] = [];
		w.watcher.on('funding:spent', (_id: Buffer, tx: Transaction) =>
			spent.push(tx.getId())
		);
		const tx = await splice(w);
		await w.minute();
		await w.minute();
		expect(w.server.asked.flat()).to.include(tx.getId());
		await w.block(tx, true);
		w.server.asked.length = 0;
		await w.blocks(2);
		expect(w.server.asked).to.deep.equal([[tx.getId()], [tx.getId()]]);
		expect(spent).to.be.empty;

		const v = await open();
		const revoked: string[] = [];
		v.watcher.on('funding:spent', (_id: Buffer, each: Transaction) =>
			revoked.push(each.getId())
		);
		await splice(v);
		await v.minute();
		await v.block(v.states[1]);
		expect(revoked).to.include(v.states[1].getId());
	});

	it('says since when the funding has no answer, from the third read on until one has', async () => {
		const w = await open();
		const since = (): number | undefined => w.watcher.fundingUnreadSince(w.id);
		expect(since()).to.equal(undefined);
		w.silence(w.script, ...w.shared);
		const before = Date.now();
		await w.minute();
		await w.minute();
		const reads = w.server.histories.filter((hash) => hash === w.scriptHash);
		expect(since()).to.equal(undefined);
		await w.minute();
		expect(since()).to.be.within(before, Date.now());
		const first = since();
		await w.blocks(2);
		expect(since()).to.equal(first);
		w.answer();
		await w.minute();
		expect(since()).to.equal(undefined);
		expect(reads.length).to.be.above(1);
	});

	it('asks nobody without the call for it, and does as before', async () => {
		const w = await open();
		w.server.findTransactions = undefined as never;
		w.silence(w.script, ...w.shared);
		await w.block(w.states[1]);
		await w.blocks(3);
		expect(w.close).to.equal(undefined);
		expect(w.errors).to.deep.equal([]);
	});

	describe('of a node', () => {
		const store = (): SqliteStorage => {
			const made = new SqliteStorage(':memory:');
			made.open();
			return made;
		};
		const nodes: LightningNode[] = [];
		afterEach(() => nodes.splice(0).forEach((node) => node.destroy()));

		/** A channel of two nodes, the first of them over this store and `server`. */
		async function openNodes(storage?: SqliteStorage): Promise<{
			node: LightningNode;
			server: UnreadServer;
			id: Buffer;
			funding: Transaction;
			theirs: () => Transaction;
		}> {
			const chain = new TestChain();
			chain.witnessScriptsOnTrust = true;
			const server = new UnreadServer(chain);
			const node = createNode('unread', 1, storage, { chainBackend: server });
			const peer = createNode('unread', 2);
			nodes.push(node, peer);
			connectNodes(node, peer);
			const channel = node.openChannel(peer.getNodeId(), 1_000_000n);
			const state = channel.getFullState();
			const funding = new Transaction();
			funding.version = 2;
			funding.addInput(Buffer.alloc(32, 9), 0);
			funding.addOutput(
				createFundingScript(
					state.localBasepoints.fundingPubkey,
					state.remoteBasepoints!.fundingPubkey
				).p2wshOutput,
				1_000_000
			);
			channel.setFundingOutpoint(funding.getHash(), 0);
			const { signature } = signRemoteCommitment(
				state as never,
				channel.getSigner()!,
				state.remoteCurrentPerCommitmentPoint!
			);
			const id = node.createFunding(channel, funding.getHash(), 0, signature)!;
			chain.seed(funding);
			await settle();
			chain.advance(6);
			await settle();
			peer.handleFundingConfirmed(id);
			await settle();
			const theirs = (): Transaction => {
				const other = peer.getChannelManager().getChannel(id)!;
				const plan = other.prepareForceClose(other.getSigner()!);
				if (!plan.ok) throw new Error(plan.error);
				return Transaction.fromBuffer(plan.commitmentTx);
			};
			return { node, server, id, funding, theirs };
		}

		for (const kept of [true, false])
			it(`finds an old state ${
				kept ? 'by its txid' : 'also without a store, by what all states pay'
			}, and its row says since when there is no answer until then`, async () => {
				const { node, server, id, funding, theirs } = await openNodes(
					kept ? store() : undefined
				);
				const old = theirs();
				expect(node.getChannelManager().updateChannelFee(id, 1000).ok).to.equal(
					true
				);
				await settle();
				expect(theirs().getId()).to.not.equal(old.getId());
				const row = (): IChannelInfo => node.listChannels()[0];
				expect(row()).to.include({ state: 'NORMAL' });

				server.silent.add(computeScriptHash(funding.outs[0].script));
				if (kept)
					for (const { script } of old.outs)
						server.silent.add(computeScriptHash(script));
				const before = Date.now();
				for (let n = 0; n < 2; n++) {
					server.chain.advance(1);
					await settle();
					expect(row()).to.not.have.property('fundingUnreadSince');
				}
				server.chain.advance(1);
				await settle();
				expect(row().fundingUnreadSince).to.be.within(before, Date.now());
				expect(server.asked.flat().includes(old.getId())).to.equal(kept);

				server.chain.mine(old);
				await settle();
				expect(row()).to.not.have.property('fundingUnreadSince');
				expect(row().closeStatus).to.include({
					closer: 'remote',
					closingTxid: old.getId(),
					confirmationHeight: server.chain.height
				});
			});

		it('lets go of the list of a funding that a splice has spent for good', async () => {
			const storage = store();
			const { node, id, funding } = await openNodes(storage);
			const lists = (): number[] =>
				[funding.getId() + ':0', 'aa'.repeat(32) + ':1'].map(
					(each) =>
						storage.loadPeerCommitmentTxids(id.toString('hex'), each).length
				);
			const state = writableState(node.getChannelManager().getChannel(id)!);
			const other = new Transaction();
			other.addInput(Buffer.alloc(32, 0xaa), 1);
			other.addOutput(DESTINATION, 1000);
			state.watchtowerRemoteCommitmentTxs!.set('old', [other.toBuffer()]);
			state.preSpliceSpendWatches = [
				{
					txid: 'aa'.repeat(32),
					outputIndex: 1,
					script: '',
					spliceTxid: funding.getId()
				}
			];
			const inside = node as unknown as {
				persistChannel(channelId: Buffer): void;
				chainWatcher: { emit(event: string, ...args: unknown[]): void };
			};
			inside.persistChannel(id);
			expect(lists()).to.deep.equal([32, 32]);
			state.watchtowerRemoteCommitmentTxs!.delete('old');
			const retire = (index: number): void =>
				inside.chainWatcher.emit(
					'funding:presplice-retired',
					id,
					'aa'.repeat(32),
					index
				);
			retire(0);
			expect(lists()).to.deep.equal([32, 32]);
			retire(1);
			expect(lists()).to.deep.equal([32, 0]);
		});
	});
});
