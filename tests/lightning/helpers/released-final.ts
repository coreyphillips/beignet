/** The parts of an installed earlier release that run a final wallet's node. */
import path from 'path';
import type { nodeStorageView } from '../../../src/cli/node-storage-view';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { bindFinalDaemonView } from '../../../src/lightning/storage/final-daemon-admission';
import type { generateFinalDaemonWallet } from '../../../src/lightning/storage/final-wallet-generation';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';

export interface IReleasedFinal {
	LightningNode: typeof LightningNode;
	SqliteStorage: typeof SqliteStorage;
	bindFinalDaemonView: typeof bindFinalDaemonView;
	/** A store takes only a wallet that its own release generated. */
	generateFinalDaemonWallet: (
		...flags: boolean[]
	) => ReturnType<typeof generateFinalDaemonWallet>;
	nodeStorageView: typeof nodeStorageView;
}

/** `at` is the package's own folder, `node_modules/beignet` where it was installed. */
export function releasedFinal(at: string): IReleasedFinal {
	const from = (...file: string[]): unknown =>
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		require(path.join(at, 'dist', ...file));
	const pick = <K extends keyof IReleasedFinal>(
		name: K,
		...file: string[]
	): IReleasedFinal[K] => (from(...file) as IReleasedFinal)[name];
	return {
		LightningNode: pick(
			'LightningNode',
			'lightning',
			'node',
			'lightning-node.js'
		),
		SqliteStorage: pick(
			'SqliteStorage',
			'lightning',
			'storage',
			'sqlite-storage.js'
		),
		bindFinalDaemonView: pick(
			'bindFinalDaemonView',
			'lightning',
			'storage',
			'final-daemon-admission.js'
		),
		generateFinalDaemonWallet: pick(
			'generateFinalDaemonWallet',
			'lightning',
			'storage',
			'final-wallet-generation.js'
		),
		nodeStorageView: pick('nodeStorageView', 'cli', 'node-storage-view.js')
	};
}
