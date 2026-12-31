/**
 * Starts of a node over a final wallet's store, with no extension or with
 * one a case gives (#2403).
 *
 * `startAnswer` asks only what a start answers. Its alias is one no node
 * takes, so a start that is not refused for its assets ends at that alias,
 * before the node writes a row, reads the chain or dials. A world can then
 * be asked after each of its records and go on. `startNode` is a start that
 * runs.
 */
import type { BIP32Interface } from 'bip32';
import { nodeStorageView } from '../../../src/cli/node-storage-view';
import type { IChainBackend } from '../../../src/lightning/chain/chain-watcher';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { IFinalOpeningRuntime } from '../../../src/lightning/channel/final-opening-runtime';
import { Network } from '../../../src/lightning/invoice/types';
import { deriveLightningKeys } from '../../../src/lightning/keys/wallet-keys';
import { LightningNode } from '../../../src/lightning/node/lightning-node';
import {
	AuxiliaryProviderRequiredError,
	type IFundingProvider,
	type INodeConfig
} from '../../../src/lightning/node/types';
import { bindFinalDaemonView } from '../../../src/lightning/storage/final-daemon-admission';
import { FinalDeviceJournal } from '../../../src/lightning/storage/final-device-journal';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import {
	electrumScriptHash,
	TestChain,
	TestChainBackend
} from './auxiliary-chain';
import type { IReleasedFinal } from './released-final';

/** What supplies the node's asset channels; nothing by default. */
export type Auxiliary = INodeConfig['auxiliaryChannels'];

type Unspent = Awaited<ReturnType<Required<IChainBackend>['listUnspent']>>;

const BAD_ALIAS = 'Node alias contains';

/** What a node over a final wallet is made of: this version's parts, or an earlier release's. */
type NodeParts = Pick<
	IReleasedFinal,
	'LightningNode' | 'nodeStorageView' | 'bindFinalDaemonView'
>;
const PARTS: NodeParts = {
	LightningNode,
	nodeStorageView,
	bindFinalDaemonView
};

function configOf(
	store: SqliteStorage,
	root: BIP32Interface,
	auxiliaryChannels: Auxiliary,
	chain: TestChain,
	parts: NodeParts = PARTS
): INodeConfig & { chainBackend: TestChainBackend } {
	const keys = deriveLightningKeys(root, 1);
	const storage = parts.nodeStorageView(store) as SqliteStorage;
	const chainBackend = Object.assign(new TestChainBackend(chain), {
		// What the depth of a final funding is read from.
		async listUnspent(hash: string): Promise<Unspent> {
			const found: Unspent = [];
			for (const { txid, height } of chain.history(hash))
				for (const [outputIndex, out] of chain
					.transaction(txid)!
					.outs.entries())
					if (
						electrumScriptHash(out.script) === hash &&
						chain.output(txid, outputIndex)
					)
						found.push({ txid, outputIndex, height, valueSat: out.value });
			return found;
		}
	});
	const unexpected = async (): Promise<never> => {
		throw new Error('Funding is not part of this test');
	};
	const fundingProvider: IFundingProvider = {
		buildFundingTransaction: unexpected,
		broadcastTransaction: async (hex): Promise<string> =>
			chainBackend.broadcastTransaction(hex),
		resolveFinalOpeningInputs: unexpected
	};
	parts.bindFinalDaemonView(storage, root, fundingProvider, chainBackend);
	return {
		...keys,
		network: Network.REGTEST,
		storage,
		chainBackend,
		fundingProvider,
		peerStorageEnabled: false,
		...(auxiliaryChannels && { auxiliaryChannels })
	};
}

export type StartAnswer = 'starts' | 'refused' | 'unread';

/** The refusal of a start over `store` with `auxiliaryChannels`, or undefined when it goes on. */
export function startRefusal(
	store: SqliteStorage,
	root: BIP32Interface,
	auxiliaryChannels?: Auxiliary
): AuxiliaryProviderRequiredError | undefined {
	const chain = new TestChain();
	const { chainBackend, ...config } = configOf(
		store,
		root,
		auxiliaryChannels,
		chain
	);
	try {
		new LightningNode({ ...config, chainBackend, alias: '\u{fdd0}' });
	} catch (error) {
		if (error instanceof AuxiliaryProviderRequiredError) return error;
		if (error instanceof Error && error.message.startsWith(BAD_ALIAS))
			return undefined;
		throw error;
	} finally {
		chainBackend.close();
	}
	throw new Error('fixture: a node took the alias no node takes');
}

/** `startRefusal` of a start that must be refused. */
export function refusedStart(
	store: SqliteStorage,
	root: BIP32Interface,
	auxiliaryChannels?: Auxiliary
): AuxiliaryProviderRequiredError {
	const refusal = startRefusal(store, root, auxiliaryChannels);
	if (!refusal) throw new Error('the start was not refused');
	return refusal;
}

/** `startRefusal` in a word: 'unread' when a record that does not read is the only reason. */
export function startAnswer(
	store: SqliteStorage,
	root: BIP32Interface,
	auxiliaryChannels?: Auxiliary
): StartAnswer {
	const refusal = startRefusal(store, root, auxiliaryChannels);
	if (!refusal) return 'starts';
	return refusal.channelIds.length ? 'refused' : 'unread';
}

export interface IStartedNode {
	node: LightningNode;
	errors: string[];
	backend: TestChainBackend;
	/** Stops the node; the store stays open. */
	close(): void;
}

/** A start that runs, over `chain`: `LightningNode.create`, as an application calls it. */
export async function startNode(
	store: SqliteStorage,
	root: BIP32Interface,
	auxiliaryChannels?: Auxiliary,
	chain = new TestChain(),
	extra: Partial<INodeConfig> = {},
	parts: NodeParts = PARTS
): Promise<IStartedNode> {
	const config = configOf(store, root, auxiliaryChannels, chain, parts);
	const errors: string[] = [];
	let node: LightningNode;
	try {
		node = await parts.LightningNode.create({
			...config,
			...extra,
			beforeRestore: (built): void => {
				built.on('node:error', (error): void => {
					errors.push(error.message);
				});
				built
					.getChannelManager()
					.on('error', (_id: unknown, message: string): void => {
						errors.push(String(message));
					});
				extra.beforeRestore?.(built);
			}
		});
	} catch (error) {
		config.chainBackend.close();
		throw error;
	}
	return {
		node,
		errors,
		backend: config.chainBackend,
		close(): void {
			node.destroy();
			config.chainBackend.close();
		}
	};
}

/** One record of a channel's conversion journals and what a start right after it answers. */
export type RecordStep = [record: string, answer: StartAnswer];

const WALKED = ['conversion-attempt', 'conversion', 'channel-type'];

/**
 * From here on, each record that side 0 or 1 of a pair appends to its
 * channel's conversion journals, with what a start with no extension over
 * that side's store answers right after it. The answers are read inside the
 * append, so no record is passed over. `built` is the pair's option of that
 * name: it tells the walk each side's store and root.
 */
export function walkRecords(): {
	built(manager: ChannelManager, i: 0 | 1): void;
	steps: [RecordStep[], RecordStep[]];
	stop(): void;
} {
	const sides: IFinalOpeningRuntime[] = [];
	const steps: [RecordStep[], RecordStep[]] = [[], []];
	const append = FinalDeviceJournal.prototype.append;
	const dbOf = (from: unknown): unknown => (from as { db: unknown }).db;
	FinalDeviceJournal.prototype.append = function (
		this: FinalDeviceJournal,
		scope,
		id,
		head,
		event
	): ReturnType<FinalDeviceJournal['append']> {
		const next = append.call(this, scope, id, head, event);
		const i = sides.findIndex((x): boolean => dbOf(x.storage) === dbOf(this));
		if ((i === 0 || i === 1) && WALKED.includes(scope)) {
			const e = event as {
				kind?: string;
				type?: string;
				event?: { kind: string };
			};
			steps[i].push([
				scope === 'channel-type'
					? 'channel-type ' + e.type
					: e.kind + (e.event ? ' ' + e.event.kind : ''),
				startAnswer(sides[i].storage, sides[i].root)
			]);
		}
		return next;
	} as FinalDeviceJournal['append'];
	return {
		built(manager, i): void {
			sides[i] = (
				manager as unknown as { config: { finalOpening: IFinalOpeningRuntime } }
			).config.finalOpening;
		},
		steps,
		stop(): void {
			FinalDeviceJournal.prototype.append = append;
		}
	};
}
