/**
 * A reconnect while an adopted asset splice cannot read its begin (#2177).
 *
 * Once the begin is assembled, the transport reads the adopted receipt, and
 * that read refuses while the wallet's import of the adopted splice is
 * awaited, or while its funding needs reconciliation. A reconnect, the
 * transport's resume and its capacity check each report that channel and go
 * on, so the peer's channels all reestablish and the coordinator retries the
 * wallet step that would clear the state. Each reconnect handler of the
 * manager runs in its own containment.
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AssetSpliceConfirmationCoordinator } from '../../src/lightning/channel/asset-splice-confirmation';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import type { ChannelAction } from '../../src/lightning/channel/channel-actions';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../src/lightning/channel/types';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import { MessageType } from '../../src/lightning/message/types';
import { setupAssetSplicePeerTransport } from './helpers/asset-splice-peer-transport';
import { IDLE_CHANNEL_MEMBERS } from './helpers/channel-stub';

type Pair = ReturnType<typeof setupAssetSplicePeerTransport>;
type Mode = 'import' | 'reconcile';

const BLOCK = 'b1'.repeat(32),
	REORGED = 'b2'.repeat(32),
	LEGACY = '5e'.repeat(32);
const UNREADABLE: Record<Mode, string> = {
	import: 'Asset splice adoption is awaiting its wallet proof',
	reconcile: 'Asset splice funding needs reconciliation'
};
const OPENING_HOST_METHODS = [
	'contribution',
	'propose',
	'abandon',
	'describe',
	'prepare',
	'signExits',
	'verifyExits',
	'signFunding',
	'confirmFunding',
	'retractFunding',
	'recoverOutput'
] as const;

interface ISent {
	to: string;
	type: number;
	payload: Buffer;
}
interface IManagerInternals {
	assetSplice?: unknown;
	peerManager: unknown;
	channels: Map<string, unknown>;
	channelPeers: Map<string, string>;
}
interface ITransportInternals {
	checkCapacity(): void;
	inbound: Map<string, unknown>;
}
interface IAwaiting {
	pair: Pair;
	manager: ChannelManager;
	peer: string;
	txid: string;
	sent: ISent[];
	reports: string[];
	imports(): number;
	retractions(): number;
	legacyReestablished(): number;
	addLegacyChannel(): void;
}

function outcome(run: () => void): string {
	try {
		run();
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

async function settle(): Promise<void> {
	for (let i = 0; i < 40; i++)
		await new Promise<void>((resolve): void => {
			setImmediate(resolve);
		});
}

/** The rest of a complete asset opening host: the manager wires its asset splice transport only for one. */
function unusedOpeningHost(): Record<string, unknown> {
	const host: Record<string, unknown> = { version: 1 };
	for (const method of OPENING_HOST_METHODS)
		host[method] = (): never => {
			throw Error('Unused asset opening host method');
		};
	return host;
}

function spliceFeatures(): FeatureFlags {
	const features = new FeatureFlags();
	features.setOptional(Feature.QUIESCE);
	features.setOptional(Feature.SPLICE);
	return features;
}

/**
 * An asset splice negotiated and assembled on the two original devices, then
 * locked by side 0's own manager and by side 1's coordinator. In `import`
 * mode side 0's wallet refuses its first import of the adopted splice; in
 * `reconcile` mode the import lands, a later block puts the splice elsewhere
 * and side 0's wallet refuses its first retraction.
 */
async function awaiting(dir: string, mode: Mode): Promise<IAwaiting> {
	const pair = setupAssetSplicePeerTransport(dir);
	await pair.start();
	await pair.drain();
	expect(pair.errors, 'the splice negotiates').to.deep.equal([]);
	const { f, id } = pair;
	const txid = pair.s.tx.getId();
	expect(
		pair.broadcasts.some((b): boolean => b.tx.getId() === txid),
		'the splice is assembled'
	).to.equal(true);
	const peer = f.devices[1].party.binding.nodeId,
		self = f.devices[0].party.binding.nodeId;
	let imports = 0,
		retractions = 0,
		legacy = 0;
	const host = {
		...pair.walletHosts[0],
		...unusedOpeningHost(),
		confirmSpliceFunding: async (): Promise<void> => {
			imports++;
			if (mode === 'import' && imports === 1)
				throw Error('The wallet import is unavailable');
		},
		retractSpliceFunding: async (): Promise<void> => {
			retractions++;
			if (retractions === 1)
				throw Error('The wallet retraction is unavailable');
		}
	};
	const features = spliceFeatures();
	const manager = new ChannelManager({
		finalOpening: {
			storage: f.devices[0].store,
			root: f.devices[0].party.root
		},
		auxiliaryChannels: { dualFunding: host },
		verifyRemoteFundingInput: async (): Promise<string> => 'unspent',
		localFeatures: features,
		persistence: { persist: (): string => 'committed' }
	} as unknown as IChannelManagerConfig);
	const internals = manager as unknown as IManagerInternals;
	expect(
		!!internals.assetSplice,
		"side 0's manager wires its asset splice transport"
	).to.equal(true);
	const sent: ISent[] = [],
		reports: string[] = [];
	internals.peerManager = {
		getPeer: (): unknown => ({
			getRemoteInit: (): unknown => ({ features })
		}),
		sendToPeer: (to: string, type: number, payload: Buffer): void => {
			sent.push({ to, type, payload: Buffer.from(payload) });
		},
		recyclePeer: (): void => undefined
	};
	manager.on('error', (_id: Buffer | null, message: string): void => {
		reports.push(message);
	});

	const prove =
		(blockHash: string): (() => Promise<IAssetSpliceAnchor>) =>
		async (): Promise<IAssetSpliceAnchor> => ({
			txid,
			blockHash,
			confirmations: 3
		});
	manager.restoreAssetSpliceWatches(id);
	await manager.observeAssetSpliceFunding(
		id,
		txid,
		4,
		prove(BLOCK),
		(): boolean => true
	);
	const locks: Buffer[] = [];
	const other = new AssetSpliceConfirmationCoordinator(
		f.devices[1].store,
		pair.walletHosts[1],
		(): void => undefined,
		(_to: string, wire: Buffer): void => {
			locks.push(wire);
		}
	);
	other.restore(id);
	await other.observe(id, txid, 4, prove(BLOCK), (): boolean => true);
	expect(locks.length, 'side 1 locks').to.equal(1);
	const received = await manager.receiveAssetSpliceLocked(peer, locks[0]).then(
		(): string => 'ok',
		(e: Error): string => 'throws: ' + e.message
	);
	expect(received, "side 0 takes side 1's lock").to.equal(
		mode === 'import' ? 'throws: The wallet import is unavailable' : 'ok'
	);
	const lock = sent.find((m): boolean => m.type === MessageType.SPLICE_LOCKED);
	expect(lock, 'side 0 locks').to.not.equal(undefined);
	expect(await other.receive(self, lock!.payload)).to.equal(true);
	expect(
		f.devices[1].store.loadAdoptedAssetSpliceReceipt(id)?.candidate.fundingTxid,
		'side 1 adopts and imports the splice'
	).to.equal(txid);
	if (mode === 'reconcile') {
		const moved = await manager
			.observeAssetSpliceFunding(
				id,
				txid,
				5,
				prove(REORGED),
				(): boolean => true
			)
			.then(
				(): string => 'ok',
				(e: Error): string => 'throws: ' + e.message
			);
		expect(moved, "side 0's first retraction is refused").to.equal(
			'throws: The wallet retraction is unavailable'
		);
	}
	expect(
		outcome((): void => {
			f.devices[0].store.loadAdoptedAssetSpliceReceipt(id);
		}),
		"side 0's adopted receipt does not read"
	).to.equal('throws: ' + UNREADABLE[mode]);
	return {
		pair,
		manager,
		peer,
		txid,
		sent,
		reports,
		imports: (): number => imports,
		retractions: (): number => retractions,
		legacyReestablished: (): number => legacy,
		addLegacyChannel: (): void => {
			// Another channel with the same peer, waiting for its reestablish.
			internals.channels.set(LEGACY, {
				...IDLE_CHANNEL_MEMBERS,
				getState: (): ChannelState => ChannelState.AWAITING_REESTABLISH,
				getChannelId: (): Buffer => Buffer.from(LEGACY, 'hex'),
				getTemporaryChannelId: (): Buffer => Buffer.from(LEGACY, 'hex'),
				getFullState: (): Record<string, never> => ({}),
				setSpliceNegotiated: (): void => undefined,
				takeReestablishSecretMissingNotice: (): undefined => undefined,
				createReestablish: (): ChannelAction[] => {
					legacy++;
					return [];
				}
			});
			internals.channelPeers.set(LEGACY, peer);
		}
	};
}

function reestablishedFor(
	sent: readonly ISent[],
	to: string,
	id: string
): number {
	return sent.filter(
		(m): boolean =>
			m.to === to &&
			m.type === MessageType.CHANNEL_REESTABLISH &&
			m.payload.subarray(0, 32).toString('hex') === id
	).length;
}

describe('A reconnect while an adopted asset splice cannot read its begin (#2177)', function () {
	this.timeout(120000);
	let dir: string;
	let w: IAwaiting | undefined;
	beforeEach((): void => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-reconnect-'));
		w = undefined;
	});
	afterEach((): void => {
		w?.manager.stopAssetOpenings();
		w?.pair.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	for (const mode of ['import', 'reconcile'] as const) {
		it(
			mode +
				': the peer reconnects through the manager, both of its channels reestablish, and the coordinator retries the wallet step',
			async (): Promise<void> => {
				w = await awaiting(dir, mode);
				const { manager, peer, pair } = w;
				manager.handlePeerDisconnected(peer);
				w.addLegacyChannel();
				const sentMark = w.sent.length,
					reportMark = w.reports.length;
				const out = outcome((): void => manager.handlePeerReconnected(peer));
				await settle();
				expect(
					{
						out,
						asset: reestablishedFor(w.sent.slice(sentMark), peer, pair.id),
						other: w.legacyReestablished()
					},
					'the reconnect goes through and both channels reestablish'
				).to.deep.equal({ out: 'ok', asset: 1, other: 1 });
				expect(
					w.reports.slice(reportMark),
					'the asset splice transport reports the channel it cannot read, once'
				).to.deep.equal([UNREADABLE[mode]]);
				if (mode === 'import')
					expect(
						{
							imports: w.imports(),
							adopted: pair.f.devices[0].store.loadAdoptedAssetSpliceReceipt(
								pair.id
							)?.candidate.fundingTxid
						},
						"side 0's coordinator retries the import, which lands"
					).to.deep.equal({ imports: 2, adopted: w.txid });
				else
					expect(
						w.retractions(),
						"side 0's coordinator retries the retraction"
					).to.equal(2);
			}
		);

		it(
			mode +
				": the transport's own reconnect and resume report the channel instead of throwing",
			async (): Promise<void> => {
				w = await awaiting(dir, mode);
				const { pair, peer } = w;
				const side = pair.sides[0];
				const mark = pair.errors.length;
				expect(
					[
						outcome((): void => side.reconnected(peer)),
						outcome((): void => side.resume(peer, pair.id))
					],
					"side 0's transport reconnect and resume go"
				).to.deep.equal(['ok', 'ok']);
				expect(
					pair.errors.slice(mark),
					'each reports the channel once'
				).to.deep.equal([UNREADABLE[mode], UNREADABLE[mode]]);
			}
		);

		it(
			mode +
				": the transport's reconnect still reads the peer's channels after an unreadable one",
			async (): Promise<void> => {
				w = await awaiting(dir, mode);
				const { pair, peer } = w;
				const store = pair.f.devices[0].store as unknown as {
					loadFinalOpenings(): { channelId: string }[];
				};
				const real = store.loadFinalOpenings.bind(store);
				// The same channel listed twice stands in for a second channel
				// with the peer after the unreadable one.
				store.loadFinalOpenings = (): { channelId: string }[] => [
					...real(),
					...real()
				];
				const mark = pair.errors.length;
				let out: string;
				try {
					out = outcome((): void => pair.sides[0].reconnected(peer));
				} finally {
					store.loadFinalOpenings = real;
				}
				expect(
					{ out, errors: pair.errors.slice(mark) },
					'each channel is read and reported in its own containment'
				).to.deep.equal({
					out: 'ok',
					errors: [UNREADABLE[mode], UNREADABLE[mode]]
				});
			}
		);

		it(
			mode +
				": the transport's capacity check goes and counts the channel as active",
			async (): Promise<void> => {
				w = await awaiting(dir, mode);
				// The check every asset splice start and inbound STFU on the
				// node reads first.
				const t = w.pair.sides[0] as unknown as ITransportInternals;
				expect(
					outcome((): void => t.checkCapacity()),
					"the capacity check goes with the channel's begin unreadable"
				).to.equal('ok');
				// Seven other channels' requests: the unreadable channel is the
				// eighth, so it reaches the cap only when it counts as active.
				const others = [1, 2, 3, 4, 5, 6, 7].map(
					(n): string => 'ff'.repeat(31) + String(n).padStart(2, '0')
				);
				for (const key of others)
					t.inbound.set(key, {
						peer: 'other',
						htlcDeadline: null,
						deadline: Date.now() + 60000
					});
				let full: string;
				try {
					full = outcome((): void => t.checkCapacity());
				} finally {
					for (const key of others) t.inbound.delete(key);
				}
				expect(full, 'the unreadable channel counts toward the cap').to.equal(
					'throws: Too many unfinished asset splice attempts'
				);
			}
		);
	}
});

describe("A manager's reconnect handlers each run in their own containment (#2177)", function () {
	const PEER = '02' + 'ab'.repeat(32);
	const HANDLERS = [
		'asset opening',
		'asset splice',
		'splice coordinator',
		'final transport'
	] as const;
	type Handler = (typeof HANDLERS)[number];

	interface ICase {
		failing: Handler;
		asynchronous: boolean;
		title: string;
		report: string;
	}
	const CASES: ICase[] = [
		...HANDLERS.map(
			(failing): ICase => ({
				failing,
				asynchronous: false,
				title: 'the ' + failing + ' handler throws',
				report: 'The ' + failing + ' reconnect failed'
			})
		),
		{
			failing: 'splice coordinator',
			asynchronous: true,
			title: "the splice coordinator's retry rejects later",
			report: 'The splice coordinator retry failed'
		}
	];

	function reconnect(
		failing: Handler,
		asynchronous: boolean,
		listenerThrows: boolean
	): { out: string; ran: string[]; reports: string[] } {
		const manager = new ChannelManager({
			persistence: { persist: (): string => 'committed' }
		} as unknown as IChannelManagerConfig);
		const ran: string[] = [],
			reports: string[] = [];
		manager.on('error', (_id: Buffer | null, message: string): void => {
			reports.push(message);
		});
		// A host listener that throws after the recording one: a report made
		// with a plain emit would let its throw out of the containment.
		if (listenerThrows)
			manager.on('error', (): void => {
				throw Error('An error listener failed');
			});
		const step = (name: Handler): void => {
			ran.push(name);
			if (name === failing && !asynchronous)
				throw Error('The ' + name + ' reconnect failed');
		};
		Object.assign(manager as object, {
			assetOpening: { reconnect: (): void => step('asset opening') },
			assetSplice: { reconnected: (): void => step('asset splice') },
			assetSpliceConfirmation: {
				reconnected: (): Promise<void> => {
					step('splice coordinator');
					return failing === 'splice coordinator' && asynchronous
						? Promise.reject(Error('The splice coordinator retry failed'))
						: Promise.resolve();
				}
			},
			finalTransport: { reconnected: (): void => step('final transport') }
		});
		const internals = manager as unknown as IManagerInternals;
		internals.channels.set(LEGACY, {
			...IDLE_CHANNEL_MEMBERS,
			getState: (): ChannelState => ChannelState.AWAITING_REESTABLISH,
			getChannelId: (): Buffer => Buffer.from(LEGACY, 'hex'),
			getTemporaryChannelId: (): Buffer => Buffer.from(LEGACY, 'hex'),
			getFullState: (): Record<string, never> => ({}),
			setSpliceNegotiated: (): void => undefined,
			takeReestablishSecretMissingNotice: (): undefined => undefined,
			createReestablish: (): ChannelAction[] => {
				ran.push('channel_reestablish');
				return [];
			}
		});
		internals.channelPeers.set(LEGACY, PEER);
		return {
			out: outcome((): void => manager.handlePeerReconnected(PEER)),
			ran,
			reports
		};
	}

	for (const c of CASES)
		for (const listenerThrows of [false, true])
			it(
				c.title +
					(listenerThrows ? ' and an error listener throws' : '') +
					': it is reported once and every other step runs',
				async (): Promise<void> => {
					const r = reconnect(c.failing, c.asynchronous, listenerThrows);
					await settle();
					expect(r).to.deep.equal({
						out: 'ok',
						ran: [...HANDLERS, 'channel_reestablish'],
						reports: [c.report]
					});
				}
			);
});
