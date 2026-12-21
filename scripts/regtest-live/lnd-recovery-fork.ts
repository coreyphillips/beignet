/** A second isolated Core miner has no wallets and never talks to LND. */
import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import type { IChainTest } from './lnd-funding-chain';

export type RecoveryFork =
	| 'fork-close'
	| 'fork-payout'
	| 'fork-peer'
	| 'fork-input'
	| 'fork-extend';
type Rpc = IChainTest['rpc'];
export interface IBranch {
	mineOffline(): Promise<void>;
	deliver(): Promise<void>;
	verify(): Promise<void>;
}
interface ISetup {
	mode: RecoveryFork;
	local: Rpc;
	miner: Rpc;
	address: string;
	funding: Transaction;
	accepted: readonly Transaction[];
	alternative?: Transaction;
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
	alternative
}: ISetup): Promise<IBranch> {
	const old = await tip(local);
	assert.equal((await tip(miner)).hash, old.hash);
	assert.equal(await miner('getconnectioncount'), 0);
	const input = mode === 'fork-input';
	const extend = mode === 'fork-extend';
	const payout = mode === 'fork-payout';
	assert.equal(accepted.length, input ? 0 : payout ? 2 : 1);
	const original = input
		? Transaction.fromHex(await local('getrawtransaction', funding.getId()))
		: accepted[accepted.length - 1];
	const row = await local<{ blockhash: string; confirmations: number }>(
		'getrawtransaction',
		original.getId(),
		'1'
	);
	assert.equal(row.confirmations, input ? 6 : 1);
	const height = old.height - row.confirmations + 1;
	assert.equal(await hashAt(local, height), row.blockhash);
	const forkPoint = await hashAt(local, height - 1);
	const replacement = alternative ?? original;
	assert.equal(!!alternative, input || mode === 'fork-peer');
	if (alternative) {
		assert.notEqual(alternative.getId(), original.getId());
		assert.equal(alternative.ins.length, 1);
		const source = original.ins[input ? 1 : 0];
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

	const blocks: string[] = [];
	let best: IBlock;
	return {
		mineOffline: async (): Promise<void> => {
			assert.equal(await miner('getconnectioncount'), 0);
			if (!extend) {
				await miner('invalidateblock', row.blockhash);
				assert.equal(await miner('getbestblockhash'), forkPoint);
				await miner(
					'generateblock',
					address,
					JSON.stringify([replacement.toHex()])
				);
				assert.notEqual(await hashAt(miner, height), row.blockhash);
			}
			// Empty successors cannot accidentally select a disconnected spend.
			const next = extend ? old.height + 1 : height + 1;
			for (let h = next; h <= old.height + 1; h++)
				await miner('generateblock', address, '[]');
			best = await tip(miner);
			assert.equal(best.height, old.height + 1);
			assert(BigInt('0x' + best.chainwork) > BigInt('0x' + old.chainwork));
			for (let h = extend ? old.height + 1 : height; h <= best.height; h++)
				blocks.push(await miner('getblock', await hashAt(miner, h), '0'));
		},
		deliver: async (): Promise<void> => {
			// Never invalidate a block on the recovering node. It selects the
			// higher-work branch from the raw blocks mined while it was down.
			assert.equal(await local('getbestblockhash'), old.hash);
			assert(blocks.length);
			for (const [index, block] of blocks.entries()) {
				const result = await local<string | null>('submitblock', block);
				// An equal or shorter side branch has not been connected yet.
				if (index + 1 < blocks.length && result === 'inconclusive') continue;
				assert.equal(result, null);
			}
			assert.equal(await local('getbestblockhash'), best.hash);
		},
		verify: async (): Promise<void> => {
			assert.equal((await tip(local)).hash, best.hash);
			assert.equal(await hashAt(local, height - 1), forkPoint);
			const active = await hashAt(local, height);
			assert.equal(active === row.blockhash, extend);
			const seen = await local<{
				hex: string;
				in_active_chain: boolean;
				confirmations: number;
			}>('getrawtransaction', replacement.getId(), '1', active);
			assert(
				seen.in_active_chain && seen.hex === replacement.toHex(),
				'Unexpected active spend'
			);
			assert.equal(seen.confirmations, row.confirmations + 1);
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
				oldDepth: row.confirmations,
				newDepth: seen.confirmations,
				blocks: blocks.length,
				original: original.getId(),
				active: replacement.getId()
			});
		}
	};
}
