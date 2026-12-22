/** Only for the isolated miner and disposable wallets created by the harness. */
import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';

type Rpc = <T>(...args: string[]) => Promise<T>;

export interface IChainTest {
	rpc: Rpc;
	waitForTip(): Promise<void>;
	funding: Transaction;
}

async function minerAddress(rpc: Rpc): Promise<string> {
	return rpc<string>('-rpcwallet=miner', 'getnewaddress');
}

async function blockHash(rpc: Rpc, height: number): Promise<string> {
	return rpc<string>('getblockhash', String(height));
}

/** Replace the cancellation block and its six descendants. Include the exact
 * original transaction at the same height on a longer, different branch. */
export async function replaceCancellation(
	{ rpc, waitForTip, funding }: IChainTest,
	height: number
): Promise<void> {
	const original = await blockHash(rpc, height);
	const first = await blockHash(rpc, height + 1);
	assert.equal(await rpc('getblockcount'), height + 6);
	await rpc('invalidateblock', original);
	assert.equal(await rpc('getblockcount'), height - 1);
	assert.deepEqual(await rpc('getrawmempool'), [funding.getId()]);
	const address = await minerAddress(rpc);
	await rpc('generateblock', address, '[]');
	await rpc('generatetoaddress', '7', address);
	await waitForTip();
	const replacement = await blockHash(rpc, height);
	assert.notEqual(replacement, original);
	assert.notEqual(await blockHash(rpc, height + 1), first);
	const output = await rpc<{ confirmations: number }>(
		'gettxout',
		funding.getId(),
		'0'
	);
	assert.equal(output.confirmations, 7);
	assert.equal(await rpc('getblockcount'), height + 7);
	console.log({
		height,
		original,
		replacement,
		confirmations: output.confirmations
	});
}

export type Contributor = 'payer' | 'provider';
export type ConflictStage =
	| 'conflict-confirmed'
	| 'conflict-mempool'
	| 'funding-confirmed'
	| 'funding-disconnected';

export interface IConflictOptions {
	conflict?: Contributor;
	onConflict?: (stage: ConflictStage, alternateId: string) => Promise<void>;
}

/** Set up two mutually exclusive histories. Each fixture wallet spends only
 * its own test coin, back to a new address in that same wallet. */
export async function walletFixture(
	rpc: Rpc,
	funding: Transaction,
	wallet: Contributor
): Promise<Transaction> {
	const index = wallet === 'payer' ? 0 : 1;
	const input = funding.ins[index];
	const walletArg = '-rpcwallet=' + wallet;
	// The provider now holds a persistent lock, so listunspent can omit
	// its input. Only this isolated conflict fixture explicitly spends it.
	const coin = {
		txid: Buffer.from(input.hash).reverse().toString('hex'),
		vout: input.index
	};
	const output = await rpc<{
		value: number;
		scriptPubKey: { address: string };
	}>('gettxout', coin.txid, String(coin.vout));
	assert(output);
	const owner = await rpc<{ ismine: boolean }>(
		walletArg,
		'getaddressinfo',
		output.scriptPubKey.address
	);
	assert(owner.ismine);
	const destination = await rpc<string>(walletArg, 'getnewaddress');
	const raw = await rpc<string>(
		'createrawtransaction',
		JSON.stringify([{ txid: coin.txid, vout: coin.vout }]),
		JSON.stringify({ [destination]: (output.value - 0.00001).toFixed(8) })
	);
	const signed = await rpc<{ complete: boolean; hex: string }>(
		walletArg,
		'signrawtransactionwithwallet',
		raw
	);
	assert(signed.complete);
	return Transaction.fromHex(signed.hex);
}

export async function exerciseConflict(
	{ rpc, waitForTip, funding }: IChainTest,
	alternate: Transaction,
	options: IConflictOptions
): Promise<void> {
	const id = funding.getId();
	const alt = alternate.getId();
	const signed = await rpc<string>('getrawtransaction', id);
	assert.equal(Transaction.fromHex(signed).getId(), id);
	const output = (txid: string): Promise<{ confirmations: number } | null> =>
		rpc('gettxout', txid, '0', 'true');
	const height = (await rpc<number>('getblockcount')) + 1;
	const include = async (hex: string): Promise<string> => {
		const result = await rpc<{ hash: string }>(
			'generateblock',
			await minerAddress(rpc),
			JSON.stringify([hex])
		);
		return result.hash;
	};
	const stage = async (name: ConflictStage): Promise<void> => {
		await waitForTip();
		await options.onConflict?.(name, alt);
		console.log({
			wallet: options.conflict,
			stage: name,
			funding: id,
			alternate: alt
		});
	};
	// Pick the other spend in a block. This requires no relay policy change.
	const block = await include(alternate.toHex());
	assert.equal(await blockHash(rpc, height), block);
	assert.equal((await output(alt))?.confirmations, 1);
	assert.equal(await output(id), null);
	const other = funding.ins[options.conflict === 'payer' ? 1 : 0];
	assert(
		await rpc(
			'gettxout',
			Buffer.from(other.hash).reverse().toString('hex'),
			String(other.index)
		)
	);
	await stage('conflict-confirmed');

	// Disconnect that block. Core puts its transaction back into the mempool.
	// Extend the new branch with empty blocks so LND can follow the fork.
	await rpc('invalidateblock', block);
	await includeEmptyBlocks(rpc, 2);
	assert.notEqual(await blockHash(rpc, height), block);
	assert.deepEqual(await rpc('getrawmempool'), [alt]);
	assert.equal((await output(alt))?.confirmations, 0);
	assert.equal(await output(id), null);
	await stage('conflict-mempool');

	// The miner can still include the original signed bytes. The owner
	// never unlocks, signs again or resubmits through the SDK.
	const original = await include(signed);
	await rpc('generatetoaddress', '5', await minerAddress(rpc));
	assert.equal((await output(id))?.confirmations, 6);
	assert.equal(await output(alt), null);
	await stage('funding-confirmed');

	await rpc('invalidateblock', original);
	await includeEmptyBlocks(rpc, 7);
	assert.notEqual(await blockHash(rpc, height + 2), original);
	assert.equal((await output(id))?.confirmations, 0);
	assert.deepEqual(await rpc('getrawmempool'), [id]);
	await stage('funding-disconnected');
}

async function includeEmptyBlocks(rpc: Rpc, count: number): Promise<void> {
	const address = await minerAddress(rpc);
	for (let i = 0; i < count; i++) await rpc('generateblock', address, '[]');
}
