/** A second isolated Core miner has no wallets and never talks to LND. */
import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import type { IChainTest } from './lnd-funding-chain';

export type RecoveryFork =
	| 'fork-close'
	| 'fork-payout'
	| 'fork-peer'
	| 'fork-input'
	| 'fork-extend'
	| 'fork-deep-provider'
	| 'fork-deep-payer'
	| 'fork-deep-peer'
	| 'fork-deep-early'
	| 'fork-deep-payout'
	| 'fork-resume-provider'
	| 'fork-resume-peer'
	| 'fork-resume-payout'
	| 'fork-prune-provider'
	| 'fork-prune-payout'
	| 'fork-prune-switch-provider'
	| 'fork-prune-switch-payout'
	| 'fork-prune-stall-provider'
	| 'fork-prune-stall-payout'
	| 'fork-prune-shared-provider'
	| 'fork-prune-shared-payout'
	| 'fork-prune-shared-restore-provider'
	| 'fork-prune-shared-restore-payout';

// Offset from the old inclusion. Negative values also replace earlier blocks.
const shifts: Partial<Record<RecoveryFork, number>> = {
	'fork-deep-provider': 4,
	'fork-deep-payer': -2,
	'fork-deep-peer': 5,
	'fork-deep-early': -1,
	'fork-deep-payout': 3,
	'fork-resume-provider': 4,
	'fork-resume-peer': 5,
	'fork-resume-payout': 3,
	'fork-prune-provider': 4,
	'fork-prune-payout': 3,
	'fork-prune-switch-provider': 280,
	'fork-prune-switch-payout': 3,
	'fork-prune-stall-provider': 4,
	'fork-prune-stall-payout': 3,
	'fork-prune-shared-provider': 4,
	'fork-prune-shared-payout': 3,
	'fork-prune-shared-restore-provider': 4,
	'fork-prune-shared-restore-payout': 3
};
type Rpc = IChainTest['rpc'];
export interface IBranch {
	mineOffline(): Promise<void>;
	deliver(): Promise<void>;
	verify(): Promise<void>;
	changeBranch(): Promise<void>;
}
interface ISetup {
	mode: RecoveryFork;
	local: Rpc;
	miner: Rpc;
	address: string;
	funding: Transaction;
	accepted: readonly Transaction[];
	alternative?: Transaction;
	successor?: Transaction;
}
interface IBlock {
	hash: string;
	height: number;
	chainwork: string;
}
const tip = async (rpc: Rpc): Promise<IBlock> =>
	rpc('getblockheader', await rpc<string>('getbestblockhash'));
const hashAt = (rpc: Rpc, height: number): Promise<string> =>
	rpc('getblockhash', String(height));
const spends = (tx: Transaction, prev: Transaction, index: number): boolean =>
	tx.ins.some(
		(input) => input.index === index && input.hash.equals(prev.getHash())
	);

export async function prepareBranch({
	mode,
	local,
	miner,
	address,
	funding,
	accepted,
	alternative,
	successor
}: ISetup): Promise<IBranch> {
	const old = await tip(local);
	assert.equal((await tip(miner)).hash, old.hash);
	assert.equal(await miner('getconnectioncount'), 0);
	const shift = shifts[mode] ?? 0;
	const input =
		mode === 'fork-input' ||
		mode === 'fork-deep-provider' ||
		mode === 'fork-deep-payer' ||
		mode === 'fork-resume-provider' ||
		(mode.startsWith('fork-prune-') && mode.endsWith('-provider'));
	const extend = mode === 'fork-extend';
	const payout =
		mode === 'fork-payout' ||
		mode === 'fork-deep-payout' ||
		mode === 'fork-resume-payout' ||
		(mode.startsWith('fork-prune-') && mode.endsWith('-payout'));
	assert.equal(accepted.length, input ? 0 : payout ? 2 : 1);
	const original = input
		? Transaction.fromHex(await local('getrawtransaction', funding.getId()))
		: accepted[accepted.length - 1];
	const row = await local<{ blockhash: string; confirmations: number }>(
		'getrawtransaction',
		original.getId(),
		'1'
	);
	const initialDepth =
		mode.startsWith('fork-resume-') || mode.startsWith('fork-prune-')
			? 306
			: shift
			? 24
			: input
			? 6
			: 1;
	assert.equal(row.confirmations, initialDepth);
	const height = old.height - row.confirmations + 1;
	assert.equal(await hashAt(local, height), row.blockhash);
	const replacementHeight = height + shift;
	const first = extend ? old.height + 1 : Math.min(height, replacementHeight);
	const forkPoint = await hashAt(local, first - 1);
	const displaced = extend ? undefined : await hashAt(local, first);
	const replacement = alternative ?? original;
	assert.equal(!!alternative, !payout && mode !== 'fork-close' && !extend);
	if (alternative) {
		assert.notEqual(alternative.getId(), original.getId());
		assert.equal(alternative.ins.length, 1);
		const source = original.ins[input && mode !== 'fork-deep-payer' ? 1 : 0];
		assert(
			source.hash.equals(alternative.ins[0].hash) &&
				source.index === alternative.ins[0].index
		);
	}
	if (input) assert.equal(original.getId(), funding.getId());
	else if (payout) {
		const index = original.ins[0].index;
		assert(spends(original, accepted[0], index));
		assert.equal(accepted[0].outs[index].value, 100000);
	} else assert(spends(original, funding, 0));

	const build = async (
		previous: IBlock,
		tx: Transaction,
		at: number
	): Promise<IBlock> => {
		assert.equal(await miner('getconnectioncount'), 0);
		assert.equal((await tip(miner)).hash, previous.hash);
		if (!extend) {
			await miner('invalidateblock', await hashAt(miner, first));
			assert.equal(await miner('getbestblockhash'), forkPoint);
			for (let h = first; h < at; h++)
				await miner('generateblock', address, '[]');
			await miner('generateblock', address, JSON.stringify([tx.toHex()]));
		}
		// The explicit inclusion must remove any disconnected competitor
		// before mining a long run of empty successors.
		assert.deepEqual(await miner('getrawmempool'), []);
		const count = previous.height + 1 - (extend ? previous.height : at);
		await miner('generatetoaddress', String(count), address);
		const best = await tip(miner);
		assert.equal(best.height, previous.height + 1);
		assert(BigInt('0x' + best.chainwork) > BigInt('0x' + previous.chainwork));
		return best;
	};
	const submit = async (
		previous: IBlock,
		best: IBlock,
		start = first
	): Promise<void> => {
		// Only the remote miner invalidates blocks. The recovering node
		// selects a higher-work chain from raw blocks.
		assert.equal(await local('getbestblockhash'), previous.hash);
		for (let h = start; h <= best.height; h++) {
			const block = await miner<string>(
				'getblock',
				await hashAt(miner, h),
				'0'
			);
			const result = await local<string | null>('submitblock', block).catch(
				(error: NodeJS.ErrnoException & { signal?: string }) => {
					throw new Error(
						`Block ${h} submission failed (${error.signal ?? error.code})`
					);
				}
			);
			if (h < best.height && result === 'inconclusive') continue;
			assert.equal(result, null);
		}
		assert.equal(await local('getbestblockhash'), best.hash);
	};
	// The pruned node can only switch where it still has undo data.
	// Keep the gap in the shared prefix, but replace the spender or the tip.
	const switchDuringRestore = async (): Promise<void> => {
		const previous = await tip(local);
		assert.equal((await tip(miner)).hash, previous.hash);
		assert.equal(await local('getconnectioncount'), 0);
		assert.equal(await miner('getconnectioncount'), 0);
		const start = input ? replacementHeight : previous.height - 11;
		const join = await hashAt(local, start - 1);
		const stale = await hashAt(local, start);
		const { pruned, pruneheight } = await local<{
			pruned: boolean;
			pruneheight: number;
		}>('getblockchaininfo');
		assert(pruned && start > pruneheight);
		await miner('invalidateblock', stale);
		assert.equal(await miner('getbestblockhash'), join);
		if (input) {
			assert(successor && alternative);
			assert.notEqual(successor.getId(), alternative.getId());
			assert.equal(successor.ins.length, 1);
			assert(successor.ins[0].hash.equals(alternative.ins[0].hash));
			assert.equal(successor.ins[0].index, alternative.ins[0].index);
			for (let h = start; h < start + 3; h++)
				await miner('generateblock', address, '[]');
			await miner(
				'generateblock',
				address,
				JSON.stringify([successor.toHex()])
			);
		}
		assert.deepEqual(await miner('getrawmempool'), []);
		await miner(
			'generatetoaddress',
			String(previous.height + 1 - (await tip(miner)).height),
			address
		);
		const next = await tip(miner);
		assert.equal(next.height, previous.height + 1);
		assert(BigInt('0x' + next.chainwork) > BigInt('0x' + previous.chainwork));
		await submit(previous, next, start);
		assert.equal(await hashAt(local, start - 1), join);
		assert.notEqual(await hashAt(local, start), stale);
		assert.equal(
			(await local<{ confirmations: number }>('getblockheader', previous.hash))
				.confirmations,
			-1
		);
		const active = await hashAt(
			local,
			successor ? start + 3 : replacementHeight
		);
		const tx = successor ?? replacement;
		const restored = await local<{
			in_active_chain: boolean;
			hex: string;
			confirmations: number;
		}>('getrawtransaction', tx.getId(), '1', active);
		assert(restored.in_active_chain && restored.hex === tx.toHex());
		if (successor)
			assert.equal(await local('gettxout', replacement.getId(), '0'), null);
		console.log({
			mode,
			disconnectedDuringRestore: previous.height - start + 1,
			activeHeight: next.height,
			confirmed: restored.confirmations
		});
	};
	let best: IBlock;
	return {
		mineOffline: async (): Promise<void> => {
			best = await build(old, replacement, replacementHeight);
		},
		deliver: (): Promise<void> => submit(old, best),
		changeBranch: async (): Promise<void> => {
			if (mode.startsWith('fork-prune-switch-')) return switchDuringRestore();
			assert.equal(mode, 'fork-resume-peer');
			const stale = await hashAt(local, replacementHeight);
			const next = await build(best, original, height);
			await submit(best, next);
			assert.equal(await hashAt(local, first - 1), forkPoint);
			const active = await hashAt(local, height);
			assert.notEqual(active, row.blockhash);
			const restored = await local<{
				hex: string;
				in_active_chain: boolean;
				confirmations: number;
			}>('getrawtransaction', original.getId(), '1', active);
			assert(restored.in_active_chain && restored.hex === original.toHex());
			assert.equal(restored.confirmations, 308);
			const former = await local<{ in_active_chain: boolean }>(
				'getrawtransaction',
				replacement.getId(),
				'1',
				stale
			);
			assert.equal(former.in_active_chain, false);
			console.log({
				mode,
				secondBranch: restored.confirmations,
				formerSpendActive: former.in_active_chain
			});
		},
		verify: async (): Promise<void> => {
			assert.equal((await tip(local)).hash, best.hash);
			assert.equal(await hashAt(local, first - 1), forkPoint);
			if (displaced) assert.notEqual(await hashAt(local, first), displaced);
			assert.equal((await hashAt(local, height)) === row.blockhash, extend);
			const active = await hashAt(local, replacementHeight);
			const seen = await local<{
				hex: string;
				in_active_chain: boolean;
				confirmations: number;
			}>('getrawtransaction', replacement.getId(), '1', active);
			assert(
				seen.in_active_chain && seen.hex === replacement.toHex(),
				'Unexpected active spend'
			);
			assert.equal(seen.confirmations, row.confirmations + 1 - shift);
			if (shift) assert(seen.confirmations > 12 && best.height - first >= 13);
			const stale = await local<{ in_active_chain: boolean }>(
				'getrawtransaction',
				original.getId(),
				'1',
				row.blockhash
			);
			assert.equal(stale.in_active_chain, extend);
			if (alternative) {
				assert.equal(await local('gettxout', original.getId(), '0'), null);
				assert(await local('gettxout', alternative.getId(), '0'));
				assert(
					!(await local<string[]>('getrawmempool')).includes(original.getId())
				);
			}
			console.log({
				mode,
				height,
				replacementHeight,
				disconnected: old.height - first + 1,
				oldDepth: row.confirmations,
				newDepth: seen.confirmations,
				blocks: best.height - first + 1,
				original: original.getId(),
				active: replacement.getId()
			});
		}
	};
}
