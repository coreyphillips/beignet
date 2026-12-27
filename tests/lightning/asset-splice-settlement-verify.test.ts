/**
 * Issue #2346: a settled asset update waits for the retry of the channel's
 * deferred splice locks, and that retry waited for the wallet's
 * `verifySpliceFunding`. A wallet that never answered held the channel's
 * update queue for good.
 *
 * The world: a device's manager over a released splice at its lock depth. Both
 * locks came while an update was in progress, so the adoption is deferred to
 * that update's end. `updating` stands in for the update, and
 * `retryAssetSpliceLocks` is what its settlement awaits. The last test runs
 * real rounds between both devices instead.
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

interface IHeldVerify {
	answer(): void;
	refuse(error: Error): void;
}
interface IWorld {
	manager: ChannelManager;
	txid: string;
	/** While set, a verify stays open and is kept in `held`. */
	holding: boolean;
	held: IHeldVerify[];
	/** Whether the store reads an update in progress, whatever its journal says. */
	updating: boolean;
	imports: number;
	completed: number;
	errors: string[];
	/** The chain watcher's check, at the splice's block or with no block. */
	observe(mined?: boolean): Promise<void>;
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
		const manager = new ChannelManager({
			finalOpening: {
				storage: store,
				root: party.root,
				dualFunding: {
					verifySpliceFunding: async (): Promise<void> => {
						if (x.holding)
							await new Promise<void>((answer, refuse) =>
								x.held.push({ answer, refuse })
							);
					},
					confirmSpliceFunding: async (): Promise<void> => {
						x.imports++;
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
		};
		const x: IWorld = {
			manager,
			txid,
			holding: false,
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

	it('two sides: a round the peer starts on the splice alone waits for our adoption, then completes', async () => {
		const id = pair.f.id,
			sides = [w, world(1)],
			errors: string[] = [],
			packets: { from: number; type: number; wire: Buffer }[] = [];
		const node = (i: number): string => pair.f.devices[i].party.binding.nodeId;
		const next = (): bigint[] =>
			pair.f.devices.map((d) => d.store.assetSpliceUpdateHead(id).nextNumber);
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
		const add = (n: bigint): AssetUpdateChange => ({
			kind: 'add',
			htlc: {
				offeredBy: 'local',
				id: n,
				amountMsat: 5000000n,
				cltvExpiry: 601000,
				paymentHash: sha256(Buffer.alloc(32, 13)),
				allocations: [{ assetId: '4c'.repeat(32), units: 3n }]
			}
		});
		for (const x of sides) await x.observe();
		await transports[0].start(id, [add(0n)]);
		await pump(() =>
			pair.f.devices.every(
				(d) => !!d.store.assetSpliceUpdateHead(id).inProgress
			)
		);
		for (const x of sides) expect(await x.peerLock()).to.equal(true);
		expect(sides.map((x) => x.adopted())).to.deep.equal([false, false]);
		sides[1].holding = true;
		await pump();
		expect(next(), 'the round settled on both sides').to.deep.equal([2n, 2n]);
		expect(sides.map((x) => x.adopted())).to.deep.equal([true, false]);

		await transports[0].start(id, [add(1n)]);
		await pump();
		expect(next()).to.deep.equal([2n, 2n]);
		let free = false;
		void transports[1].settled(id).then((): void => {
			free = true;
		});
		await turns(5);
		expect(free, "our side's queue is free").to.equal(true);

		for (const call of sides[1].held) call.answer();
		await pump();
		expect(sides.map((x) => x.adopted())).to.deep.equal([true, true]);
		expect(next(), 'the second round settled').to.deep.equal([3n, 3n]);
		expect(sides.flatMap((x) => x.errors)).to.deep.equal([]);
	});
});
