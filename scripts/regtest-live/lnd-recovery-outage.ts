/** Node lifecycle controls stay in the disposable fixture, outside owner IPC. */
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import type { IBranch } from './lnd-recovery-fork';
import type { IChainTest } from './lnd-funding-chain';

export interface IOutage {
	scope: 'core' | 'lnd' | 'both';
	mempool: 'restore' | 'empty';
	stopOwner(): Promise<void>;
	probe(unavailable: 'core' | 'lnd' | 'backend'): Promise<void>;
}

interface INodes extends IChainTest {
	prepareBranch?: () => Promise<IBranch>;
	core: ChildProcess;
	receiver: ChildProcess;
	startCore(restore: boolean): Promise<void>;
	startReceiver(): Promise<void>;
	canceled(): Promise<boolean>;
}

export async function crash(child: ChildProcess): Promise<void> {
	assert(child.pid && child.exitCode === null && child.signalCode === null);
	const exited = once(child, 'exit');
	assert(child.kill('SIGKILL'));
	const [code, signal] = await exited;
	assert.equal(code, null);
	assert.equal(signal, 'SIGKILL');
}

export async function interruptRecovery(
	nodes: INodes,
	{ scope, mempool, stopOwner, probe }: IOutage
): Promise<void> {
	const { rpc, funding, core, receiver } = nodes;
	const restartCore = scope !== 'lnd';
	const restartLnd = scope !== 'core';
	const restore = mempool === 'restore';
	assert(restartCore || restore);
	await nodes.waitForTip();
	assert(await nodes.canceled());
	const tip = await rpc<string>('getbestblockhash');
	const original = await rpc<{
		hex: string;
		blockhash: string;
		confirmations: number;
	}>('getrawtransaction', funding.getId(), '1');
	assert(original.confirmations >= 6);
	const ids = await rpc<string[]>('getrawmempool');
	if (!restore)
		assert.equal(ids.length, 1, 'Expected one pending recovery transaction');
	const pending = await Promise.all(
		ids.map((id) => rpc<string>('getrawtransaction', id))
	);
	if (restartCore) {
		// Hold confirmed history fixed. Only the mempool is varied.
		const flushed = await rpc<{ bestblock: string }>('gettxoutsetinfo', 'none');
		assert.equal(flushed.bestblock, tip);
		if (restore) await rpc('savemempool');
	}

	const branch = await nodes.prepareBranch?.();
	if (branch) assert(scope === 'both' && ids.length === 0);
	// Signal every selected child before waiting for any of them to exit.
	await Promise.all([
		stopOwner(),
		...(restartCore ? [crash(core)] : []),
		...(restartLnd ? [crash(receiver)] : [])
	]);
	await branch?.mineOffline();
	if (restartCore) {
		await probe('core');
		await nodes.startCore(restore);
		assert.equal(await rpc('getbestblockhash'), tip);
	}
	if (restartLnd) {
		await probe('lnd');
	} else {
		// This stock LND build keeps the previous RPC cookie while Core
		// rotates it. Observe the failure before reopening the same node.
		await assert.rejects(
			nodes.waitForTip(),
			/unable to get best block info: status code: 401/
		);
		await probe('backend');
	}
	await branch?.deliver();
	await nodes.startReceiver();
	await nodes.waitForTip();
	assert(await nodes.canceled());
	if (branch) return branch.verify();
	const current = await rpc<typeof original>(
		'getrawtransaction',
		funding.getId(),
		'1'
	);
	assert(current.hex === original.hex, 'Changed funding transaction');
	assert.equal(current.blockhash, original.blockhash);
	assert.equal(current.confirmations, original.confirmations);
	assert.deepEqual(
		(await rpc<string[]>('getrawmempool')).sort(),
		restore ? ids.slice().sort() : []
	);
	if (restore)
		for (const [index, id] of ids.entries()) {
			assert(
				(await rpc('getrawtransaction', id)) === pending[index],
				'Changed mempool transaction'
			);
		}
	console.log({
		scope,
		mempool,
		before: ids.length,
		after: restore ? ids.length : 0
	});
}
