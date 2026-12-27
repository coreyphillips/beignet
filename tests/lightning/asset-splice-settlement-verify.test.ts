/**
 * Issue #2346: a settled asset update waits for the retry of the channel's
 * deferred splice locks, and that retry waited for the wallet's
 * `verifySpliceFunding`. A wallet that never answered held the channel's
 * update queue for good.
 *
 * The world: a device's manager over a released splice at its lock depth. Both
 * locks came while an update was in progress, so the adoption is deferred to
 * that update's end. `updating` stands in for the update, and
 * `retryAssetSpliceLocks` is what its settlement awaits. The tests of two sides
 * run real rounds between both devices instead.
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import { AssetSpliceUpdateTransport } from '../../src/lightning/channel/asset-splice-update-transport';
import { sha256 } from '../../src/lightning/crypto/provider';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	decodeCustomMessage
} from '../../src/lightning/message/custom';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import {
	assetUpdateTestHost,
	setupFundedAssetUpdatePair
} from './helpers/asset-splice-update';

const MINED = 600901;

async function turns(n: number): Promise<void> {
	for (let k = 0; k < n; k++)
		await new Promise<void>((resolve): void => {
			setImmediate(resolve);
		});
}

interface IHeldCall {
	answer(): void;
	refuse(error: Error): void;
}
interface IWorld {
	manager: ChannelManager;
	txid: string;
	/** While set, a verify stays open and is kept in `held`. */
	holding: boolean;
	/** While set, an import does. */
	importing: boolean;
	held: IHeldCall[];
	/** Whether the store reads an update in progress, whatever its journal says. */
	updating: boolean;
	imports: number;
	completed: number;
	errors: string[];
	/** The chain watcher's check, at the splice's block or with no block. */
	observe(mined?: boolean): Promise<void>;
	/** With the splice out of its block, the opening is unspent again. */
	openingAtDepth(): void;
	peerLock(): Promise<boolean>;
	/** Whether the settlement's retry returned within a few turns. */
	settle(): Promise<boolean>;
	adopted(): boolean;
	/** What a round needs to start. */
	height(): number | undefined;
	awaits(): boolean;
}

describe('A settled asset update does not wait for the splice wallet (#2346)', function () {
	this.timeout(120000);
	let dir: string, w: IWorld;
	let pair: Awaited<ReturnType<typeof setupFundedAssetUpdatePair>>;
	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-settlement-'));
		pair = await setupFundedAssetUpdatePair(dir);
		w = world(0);
	});
	afterEach(() => {
		for (const d of pair?.f.devices ?? []) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function world(side: 0 | 1): IWorld {
		const { store, party } = pair.f.devices[side],
			id = pair.f.id,
			peer = pair.f.devices[1 - side].party.binding.nodeId;
		const { candidate, minimumDepth } =
			store.loadAssetSpliceFundingInfo(id).pending[0];
		const txid = candidate.fundingTxid;
		const head = store.assetSpliceUpdateHead.bind(store);
		store.assetSpliceUpdateHead = (
			channel: string
		): ReturnType<typeof head> => ({
			...head(channel),
			...(x.updating && { inProgress: { stateNumber: 1n, changes: [] } })
		});
		const hold = (): Promise<void> =>
			new Promise<void>((answer, refuse) => x.held.push({ answer, refuse }));
		const manager = new ChannelManager({
			finalOpening: {
				storage: store,
				root: party.root,
				dualFunding: {
					verifySpliceFunding: async (): Promise<void> => {
						if (x.holding) await hold();
					},
					confirmSpliceFunding: async (): Promise<void> => {
						x.imports++;
						if (x.importing) await hold();
					}
				}
			},
			verifyRemoteFundingInput: async (): Promise<string> => 'unspent',
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		const seen = manager as unknown as {
			assetUpdateHeight(id: string): number | undefined;
			assetSpliceConfirmation: {
				awaitsAdoption(id: string, txid: string): boolean;
			};
			finalTransport: {
				assetSpliceSpendable(id: string, ready: boolean): void;
			};
		};
		const x: IWorld = {
			manager,
			txid,
			holding: false,
			importing: false,
			held: [],
			updating: true,
			imports: 0,
			completed: 0,
			errors: [],
			observe: async (mined = true): Promise<void> => {
				await manager.observeAssetSpliceFunding(
					id,
					txid,
					mined ? MINED : undefined,
					async () => ({
						txid,
						blockHash: 'a3'.repeat(32),
						confirmations: minimumDepth
					}),
					() => true
				);
			},
			openingAtDepth: (): void =>
				seen.finalTransport.assetSpliceSpendable(id, true),
			peerLock: (): Promise<boolean> =>
				manager.receiveAssetSpliceLocked(
					peer,
					encodeSpliceLockedMessage({
						channelId: Buffer.from(id, 'hex'),
						fundingTxid: Buffer.from(txid, 'hex').reverse()
					})
				),
			settle: async (): Promise<boolean> => {
				x.updating = false;
				let returned = false;
				void manager.retryAssetSpliceLocks(id).then((): void => {
					returned = true;
				});
				await turns(10);
				return returned;
			},
			adopted: (): boolean =>
				!!store.loadAssetSpliceFundingInfo(id).active?.candidate,
			height: (): number | undefined => seen.assetUpdateHeight(id),
			awaits: (): boolean =>
				seen.assetSpliceConfirmation.awaitsAdoption(id, txid)
		};
		manager.on('error', (_id: Buffer | null, message: string): void => {
			x.errors.push(message);
		});
		manager.on('splice:complete', (): void => {
			x.completed++;
		});
		manager.restoreAssetSpliceWatches(id);
		manager.handleNewBlock(MINED + minimumDepth - 1);
		manager.observeFinalFunding(id, txid, MINED, false);
		manager.handleFundingConfirmed(Buffer.from(id, 'hex'), txid);
		return x;
	}
	/** Both locks on record, the adoption deferred by the update in progress. */
	async function locked(): Promise<void> {
		await w.observe();
		expect(await w.peerLock()).to.equal(true);
		expect(w.adopted(), 'deferred').to.equal(false);
		expect(w.height(), 'the round in progress goes on').to.be.a('number');
	}

	it('returns while the wallet has not answered, starts no round, and adopts at the answer with no other check', async () => {
		await locked();
		w.holding = true;
		expect(await w.settle(), 'the settlement returned').to.equal(true);
		expect(w.held).to.have.length(1);
		expect(w.adopted()).to.equal(false);
		// The peer has both locks as well and can have adopted the splice.
		expect(w.height(), 'no round starts').to.equal(undefined);
		w.held[0].answer();
		await turns(10);
		expect(w.adopted()).to.equal(true);
		expect(w.height(), 'rounds start again').to.be.a('number');
		expect([w.imports, w.completed]).to.deep.equal([1, 1]);
		expect(w.errors).to.deep.equal([]);
	});

	it('adopts at the next check when the answer never comes, and a late one changes nothing', async () => {
		await locked();
		w.holding = true;
		expect(await w.settle()).to.equal(true);
		w.holding = false;
		await w.observe();
		expect(w.adopted()).to.equal(true);
		expect(w.height()).to.be.a('number');
		w.held[0].answer();
		await turns(10);
		expect([w.imports, w.completed]).to.deep.equal([1, 1]);
		expect(w.errors).to.deep.equal([]);
	});

	it('reports a refusal and starts no round until a later check adopts the splice', async () => {
		await locked();
		w.holding = true;
		expect(await w.settle()).to.equal(true);
		w.held[0].refuse(new Error('wallet temporarily unavailable'));
		await turns(10);
		expect(w.errors).to.deep.equal(['wallet temporarily unavailable']);
		expect(w.height()).to.equal(undefined);
		w.holding = false;
		await w.observe();
		expect(w.adopted()).to.equal(true);
		expect(w.height()).to.be.a('number');
	});

	it('lets rounds start while the wallet has never verified the splice, since the peer has no lock of ours', async () => {
		w.holding = true;
		void w.observe();
		await turns(5);
		void w.peerLock();
		await turns(5);
		expect(await w.settle()).to.equal(true);
		expect(w.height()).to.be.a('number');
		expect(w.adopted()).to.equal(false);
		for (const call of w.held) call.answer();
		await turns(10);
		expect(w.adopted()).to.equal(true);
		expect([w.imports, w.completed]).to.deep.equal([1, 1]);
	});

	it('holds no round back for a splice that left its block', async () => {
		await locked();
		w.holding = true;
		expect(await w.settle()).to.equal(true);
		expect(w.awaits()).to.equal(true);
		await w.observe(false);
		expect(w.awaits()).to.equal(false);
	});

	/** Both devices with real rounds between them, their frames held until pumped. */
	function peers() {
		const id = pair.f.id,
			sides = [w, world(1)],
			errors: string[] = [],
			packets: { from: number; type: number; wire: Buffer }[] = [];
		const node = (i: number): string => pair.f.devices[i].party.binding.nodeId;
		const heads = () =>
			pair.f.devices.map((d) => d.store.assetSpliceUpdateHead(id));
		const transports = pair.f.devices.map(
			({ store, party }, i) =>
				new AssetSpliceUpdateTransport(
					{ storage: store, root: party.root },
					{
						...assetUpdateTestHost(i),
						// Two fundings before the adoption, one after it.
						signAssetUpdateViews: async (): Promise<Buffer> =>
							Buffer.from([1 + i])
					},
					() => ({ peer: node(1 - i), originalInitiator: i === 0 }),
					() => sides[i].height(),
					(_peer, type, wire): void => {
						packets.push({ from: i, type, wire });
					},
					() => sides[i].manager.retryAssetSpliceLocks(id),
					(_id, error): void => {
						errors.push(error);
					}
				)
		);
		for (const [i, x] of sides.entries()) {
			x.updating = false;
			const inner = x.manager as unknown as {
				assetUpdates: AssetSpliceUpdateTransport;
				finalTransport: { connected(id: string): boolean };
			};
			inner.assetUpdates = transports[i];
			inner.finalTransport.connected = (): boolean => true;
		}
		/** Deliver frames until `done`, or until both sides are quiet. */
		const pump = async (done = (): boolean => false): Promise<void> => {
			for (let idle = 0; idle < 50 && !done() && !errors.length; idle++) {
				const p = packets.shift();
				if (p) {
					idle = 0;
					const to = transports[1 - p.from];
					if (p.type === BEIGNET_CUSTOM_MESSAGE_TYPE)
						to.custom(node(p.from), decodeCustomMessage(p.wire).payload);
					else to.handle(node(p.from), p.type, p.wire);
				}
				await turns(1);
			}
			expect(errors).to.deep.equal([]);
		};
		/** One side's add of its HTLC `n`. */
		const start = (from: number, n: bigint): Promise<void> => {
			const add: AssetUpdateChange = {
				kind: 'add',
				htlc: {
					offeredBy: 'local',
					id: n,
					amountMsat: 5000000n,
					cltvExpiry: 601000,
					paymentHash: sha256(Buffer.alloc(32, 13)),
					allocations: [{ assetId: '4c'.repeat(32), units: 3n }]
				}
			};
			return transports[from].start(id, [add]);
		};
		return {
			sides,
			pump,
			start,
			next: (): bigint[] => heads().map((h) => h.nextNumber),
			staged: (): boolean[] => heads().map((h) => !!h.inProgress),
			adopted: (): boolean[] => sides.map((x) => x.adopted()),
			errors: (): string[] => sides.flatMap((x) => x.errors),
			settled: (i: number): Promise<void> => transports[i].settled(id)
		};
	}
	/** Both locks came during a round, and side 1's wallet holds the retry at its end. */
	async function oneSideAdopted(): Promise<ReturnType<typeof peers>> {
		const p = peers();
		for (const x of p.sides) await x.observe();
		await p.start(0, 0n);
		await p.pump(() => p.staged().every(Boolean));
		for (const x of p.sides) expect(await x.peerLock()).to.equal(true);
		expect(p.adopted()).to.deep.equal([false, false]);
		p.sides[1].holding = true;
		await p.pump();
		expect(p.next(), 'the round settled on both sides').to.deep.equal([2n, 2n]);
		expect(p.adopted()).to.deep.equal([true, false]);
		return p;
	}

	it('two sides: a round the peer starts on the splice alone waits for our adoption, then completes', async () => {
		const p = await oneSideAdopted();
		await p.start(0, 1n);
		await p.pump();
		expect(p.next()).to.deep.equal([2n, 2n]);
		let free = false;
		void p.settled(1).then((): void => {
			free = true;
		});
		await turns(5);
		expect(free, "our side's queue is free").to.equal(true);

		for (const call of p.sides[1].held) call.answer();
		await p.pump();
		expect(p.adopted()).to.deep.equal([true, true]);
		expect(p.next(), 'the second round settled').to.deep.equal([3n, 3n]);
		expect(p.errors()).to.deep.equal([]);
	});

	it('two sides: a round the peer starts while our wallet imports the splice is kept, then completes', async () => {
		const p = await oneSideAdopted(),
			side = p.sides[1];
		side.importing = true;
		side.held.shift()!.answer();
		await turns(10);
		expect(side.held, 'the import is out').to.have.length(1);
		await p.start(0, 1n);
		await p.pump();
		expect(p.next()).to.deep.equal([2n, 2n]);
		side.held[0].answer();
		await p.pump();
		expect(p.next(), 'the second round settled').to.deep.equal([3n, 3n]);
		expect(p.errors()).to.deep.equal([]);
	});

	/** Side 0 has the peer's lock and settled a round, and its wallet has not verified the splice yet. */
	async function firstAnswerHeld(): Promise<ReturnType<typeof peers>> {
		const p = peers(),
			[side, peer] = p.sides;
		await peer.observe();
		side.holding = true;
		void side.observe();
		await turns(5);
		await p.start(0, 0n);
		await p.pump(() => p.staged().every(Boolean));
		void side.peerLock();
		await p.pump();
		expect(p.next()).to.deep.equal([2n, 2n]);
		return p;
	}

	it('two sides: a first answer does not adopt the splice under a round this side has sent', async () => {
		const p = await firstAnswerHeld(),
			side = p.sides[0];
		await p.start(0, 1n);
		await p.pump(() => p.staged()[1]);
		expect(p.staged(), 'the acknowledgement is on its way').to.deep.equal([
			false,
			true
		]);
		side.holding = false;
		for (const call of side.held) call.answer();
		await turns(10);
		expect(p.adopted()).to.deep.equal([false, false]);
		await p.pump();
		expect(p.next(), 'the second round settled').to.deep.equal([3n, 3n]);
		expect(p.adopted(), 'adopted at its end').to.deep.equal([true, false]);
		expect(p.errors()).to.deep.equal([]);
	});

	it('two sides: nor under a round this side sends in the turn of that answer', async () => {
		const p = await firstAnswerHeld(),
			side = p.sides[0];
		side.holding = false;
		for (const call of side.held) call.answer();
		// The layout leaves after the wallet's part and before the lock's write.
		await Promise.resolve();
		await Promise.resolve();
		await p.start(0, 1n);
		await turns(10);
		expect(p.adopted()).to.deep.equal([false, false]);
		await p.pump();
		expect(p.next(), 'the second round settled').to.deep.equal([3n, 3n]);
		expect(p.adopted(), 'adopted at its end').to.deep.equal([true, false]);
		expect(p.errors()).to.deep.equal([]);
	});

	it('two sides: a round begun while the splice was out of its block completes once it returns', async () => {
		const p = peers();
		for (const x of p.sides) await x.observe();
		await p.start(0, 0n);
		await p.pump(() => p.staged().every(Boolean));
		for (const x of p.sides) {
			expect(await x.peerLock()).to.equal(true);
			x.holding = true;
		}
		await p.pump();
		expect(p.next()).to.deep.equal([2n, 2n]);
		expect(p.sides.map((x) => x.awaits())).to.deep.equal([true, true]);

		for (const x of p.sides) {
			await x.observe(false);
			x.openingAtDepth();
		}
		await p.start(0, 1n);
		await p.pump(() => p.staged().every(Boolean));
		for (const x of p.sides) {
			x.holding = false;
			await x.observe();
		}
		await p.pump();
		expect(p.next(), 'the second round settled').to.deep.equal([3n, 3n]);
		expect(p.adopted()).to.deep.equal([true, true]);
		expect(p.errors()).to.deep.equal([]);
	});

	it('two sides: a round whose acknowledgement is on its way when the splice returns completes while both wallets hold', async () => {
		const p = peers();
		for (const x of p.sides) await x.observe();
		await p.start(0, 0n);
		await p.pump(() => p.staged().every(Boolean));
		for (const x of p.sides) {
			expect(await x.peerLock()).to.equal(true);
			await x.observe(false);
			x.openingAtDepth();
			x.holding = true;
		}
		await p.pump();
		// The settlement read the depth again.
		for (const x of p.sides) x.openingAtDepth();
		await p.start(0, 1n);
		await p.pump(() => p.staged()[1]);
		expect(p.staged()).to.deep.equal([false, true]);

		for (const x of p.sides) void x.observe();
		await turns(5);
		await p.pump();
		expect(p.next(), 'the second round settled').to.deep.equal([3n, 3n]);
		expect(p.adopted()).to.deep.equal([false, false]);
		for (const x of p.sides) for (const call of x.held) call.answer();
		await turns(10);
		expect(p.adopted()).to.deep.equal([true, true]);
		expect(p.errors()).to.deep.equal([]);
	});
});
