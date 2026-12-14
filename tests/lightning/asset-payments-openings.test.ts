/**
 * #2187 Step 6d, contract section 11 with v1.1 (2.1, 2.2, NIT-2, NIT-8):
 * the openings with the switch on, in probe 6d-2's world (gen 5 asset
 * openings of one store under a node whose host declares version 1).
 *
 * - W1: nine openings, a block after a warm block makes 0 full checks
 *   (red at base: 99, the memo bound of 8 cycles), and the two per-block
 *   scans call `finalAliases()` once a block between them (red at base:
 *   twice, one list per scan).
 * - W3 (guard, green at base; control W1's call count): one opening
 *   reads the store's openings at most 42 times a block.
 * - O5: the memo's bound is 64 (`openingMemo.held`), so the nine read
 *   twice make 0 full checks the second time (red at base: 9).
 *
 * Probe 6d-2 measured the base: 42 opening reads a block at one opening,
 * and at nine 378 reads with 99 full checks (about 5.8 s a block). The
 * worlds take about 12 s to build, so the file sets 120 s.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	completeRecoveryHost,
	finalTestNode,
	type IFinalTestNode
} from './helpers/asset-conversion-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { openingMemo } from './helpers/asset-payments-drain';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	assetOpenings,
	checksOf,
	type IAssetOpenings
} from './helpers/final-opening-memo';

/** Let the block's queued work run. */
const flush = (): Promise<void> =>
	new Promise((resolve): void => {
		setTimeout(resolve, 30);
	});

/** A node over the openings' left store, with a host declaring version 1. */
function nodeOver(w: IAssetOpenings): IFinalTestNode {
	const host = Object.assign(completeRecoveryHost([]), {
		assetSplicePaymentsVersion: 1,
		checkAssetUpdate: (): undefined => undefined,
		retireHtlcPayout: (): undefined => undefined
	});
	return finalTestNode(5, {
		wallet: {
			db: w.left.store,
			mnemonic: (w.left as unknown as { mnemonic: string }).mnemonic
		},
		host: host as unknown as NonNullable<
			Parameters<typeof finalTestNode>[1]
		>['host'],
		auxiliary: { valueIncomingHtlc: (): bigint => 1000n }
	});
}

/** The store under a node's manager. */
const storeOf = (node: LightningNode): SqliteStorage =>
	(
		node.getChannelManager() as unknown as {
			config: { finalOpening: { storage: SqliteStorage } };
		}
	).config.finalOpening.storage;

interface IBlockCounts {
	reads: number;
	checks: number;
	/** `finalAliases()` calls with no argument made inside the two scans. */
	scanLists: number;
}

/**
 * Count one block's opening reads, full checks and the two scans' list
 * reads. The scans are LN's `fulfillSettledProfileHtlcs` and
 * `scanExpiringProfileHtlcs`; a call of `finalAliases()` with no argument
 * made while either runs is counted once.
 */
async function blockCounts(
	node: LightningNode,
	height: number
): Promise<IBlockCounts> {
	const own = node as unknown as Record<string, (...a: unknown[]) => unknown>;
	const manager = node.getChannelManager() as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	let inScan = 0;
	let scanLists = 0;
	const wraps: [Record<string, unknown>, string, unknown][] = [];
	const wrap = (
		target: Record<string, (...a: unknown[]) => unknown>,
		name: string,
		f: (orig: (...a: unknown[]) => unknown, a: unknown[]) => unknown
	): void => {
		const had = Object.prototype.hasOwnProperty.call(target, name);
		const orig = target[name];
		wraps.push([target, name, had ? orig : undefined]);
		target[name] = function (this: unknown, ...a: unknown[]): unknown {
			return f(orig.bind(target), a);
		};
	};
	for (const scan of ['fulfillSettledProfileHtlcs', 'scanExpiringProfileHtlcs'])
		wrap(own, scan, (orig, a): unknown => {
			inScan++;
			try {
				return orig(...a);
			} finally {
				inScan--;
			}
		});
	wrap(manager, 'finalAliases', (orig, a): unknown => {
		if (inScan > 0 && a.length === 0) scanLists++;
		return orig(...a);
	});
	let counts: { reads: number; checks: number };
	try {
		counts = checksOf(storeOf(node), (): void => node.handleNewBlock(height));
		await flush();
	} finally {
		for (const [target, name, orig] of wraps.reverse())
			if (orig === undefined) delete target[name];
			else target[name] = orig;
	}
	return { ...counts, scanLists };
}

describe('Routed asset payments: the openings with the switch on (#2187 Step 6d, section 11 with v1.1, W1, W3, O5)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-openings-');
	let t: IFinalTestNode | undefined;
	afterEach(() => {
		t?.node.destroy();
		t = undefined;
		sinon.restore();
	});
	after(() => s.release());

	describe('nine gen 5 openings on one store', function () {
		let w: IAssetOpenings;
		before(() => {
			w = assetOpenings(s, 9, 5);
		});

		// O5 reads the store first: W1's node closes it at its end.

		it('O5. the bound is 64: the nine read twice make 0 full checks the second time', () => {
			expect(openingMemo().held, 'openingMemo.held').to.equal(64);
			const store = w.left.store;
			const read = (id: string): void => {
				expect(store.loadFinalOpening(id), id.slice(0, 8)).to.not.equal(null);
			};
			w.ids.forEach(read);
			expect(
				checksOf(store, (): void => w.ids.forEach(read)),
				'the second pass'
			).to.deep.equal({ reads: 9, checks: 0 });
		});

		it('W1. a block after a warm block makes 0 full checks, and the two scans read the list once', async () => {
			await withPaymentsSwitch(async (): Promise<void> => {
				t = nodeOver(w);
				const node = t.node;
				expect(
					(
						node as unknown as { profileCandidates(): Buffer[] }
					).profileCandidates().length,
					'the profile channels'
				).to.equal(9);
				node.handleNewBlock(200);
				await flush();
				const counts = await blockCounts(node, 201);
				expect(
					{ checks: counts.checks, scanLists: counts.scanLists },
					'a block at nine'
				).to.deep.equal({ checks: 0, scanLists: 1 });
			});
		});
	});

	it('W3 (guard, green at base; control W1). one opening reads the openings at most 42 times a block', async () => {
		const w = assetOpenings(s, 1, 5);
		await withPaymentsSwitch(async (): Promise<void> => {
			t = nodeOver(w);
			t.node.handleNewBlock(200);
			await flush();
			const counts = await blockCounts(t.node, 201);
			expect(counts.reads, 'opening reads a block').to.be.at.most(42);
			expect(counts.checks, 'full checks a block').to.equal(0);
		});
	});
});
