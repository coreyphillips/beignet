/** First inclusion around the stock LND deadline. Disposable miner only. */
import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import type { LndRestClient } from '../../tests/lightning/interop/lnd-client';
import type { IChainTest } from './lnd-funding-chain';

export const deadlineCases = {
	'--confirm-before-deadline': 'before',
	'--confirm-at-deadline': 'at',
	'--restart-at-deadline': 'restart',
	'--confirm-after-deadline': 'after',
	'--mempool-at-deadline': 'mempool',
	'--sixth-at-deadline': 'sixth',
	'--first-of-six-at-deadline': 'shallow'
} as const;

type Scenario = (typeof deadlineCases)[keyof typeof deadlineCases];
export function requiredDepth(scenario?: Scenario): number {
	return scenario === 'sixth' || scenario === 'shallow' ? 6 : 1;
}
type Outcome = 'open' | 'canceled';
interface IObservation {
	stage: 'held' | 'expired' | 'partial' | 'decision' | 'restarted' | 'deep';
	deadline: number;
	height: number;
	tip: string;
	channel: Outcome | 'pending';
}
export interface IDeadlineOptions {
	deadline?: Scenario;
	onDeadline?: (observation: IObservation) => Promise<void>;
}

interface IDeadlineTest extends IChainTest {
	scenario: Scenario;
	signedHex: string;
	receiver(): LndRestClient;
	stopReceiver(): Promise<void>;
	restartReceiver(): Promise<void>;
	mine(count: number): Promise<unknown>;
	canceled(): Promise<boolean>;
	observe?: IDeadlineOptions['onDeadline'];
	waitFor<T>(
		name: string,
		read: (signal: AbortSignal) => Promise<T | undefined>
	): Promise<T>;
}

export async function exerciseDeadline({
	rpc,
	funding,
	signedHex,
	scenario,
	receiver,
	canceled,
	waitFor,
	waitForTip,
	mine,
	stopReceiver,
	restartReceiver,
	observe
}: IDeadlineTest): Promise<Outcome> {
	const id = funding.getId();
	const point = id + ':0';
	const signed = Transaction.fromHex(signedHex);
	assert.equal(signed.getId(), id);
	assert(signed.ins.every((input) => input.witness.length > 0));
	const pending = async (remaining: number): Promise<void> => {
		const rows = (await receiver().pendingChannels()).pending_open_channels;
		const row = rows.find((entry) => entry.channel.channel_point === point);
		assert(row);
		assert.equal(row.funding_expiry_blocks, remaining);
		assert.equal(row.confirmation_height, 0);
		assert.equal(row.confirmations_until_active, requiredDepth(scenario));
	};
	const outcome = (): Promise<Outcome> =>
		waitFor<Outcome>('LND opening result', async (signal) => {
			const rows = (await receiver().listChannels(signal)).channels;
			const open = rows.some((row) => row.channel_point === point);
			const closed = await canceled();
			assert(!(open && closed));
			if (!open && !closed) return undefined;
			const waiting = (await receiver().pendingChannels(signal))
				.pending_open_channels;
			assert(!waiting.some((row) => row.channel.channel_point === point));
			return open ? 'open' : 'canceled';
		});
	const window = 2016;
	await pending(window);
	const start = await rpc<number>('getblockcount');
	const deadline = start + window;
	const inclusion =
		deadline +
		{
			before: -1,
			at: 0,
			restart: 0,
			after: 1,
			mempool: 0,
			sixth: -5,
			shallow: 0
		}[scenario];
	const inPool = scenario === 'mempool';
	console.log({
		scenario,
		start,
		deadline,
		inclusion,
		requiredConfs: requiredDepth(scenario)
	});
	const report = async (
		stage: IObservation['stage'],
		channel: IObservation['channel']
	): Promise<void> => {
		const height = await rpc<number>('getblockcount');
		const tip = await rpc<string>('getbestblockhash');
		assert.equal((await receiver().getInfo()).block_hash, tip);
		console.log({ stage, height, tip, channel });
		await observe?.({ stage, height, tip, channel, deadline });
	};
	const checkHeld = async (): Promise<void> => {
		assert.deepEqual(await rpc('getrawmempool'), inPool ? [id] : []);
		if (inPool) {
			assert.equal(await rpc('getrawtransaction', id), signedHex);
			return;
		}
		assert.equal(await rpc('gettxout', id, '0'), null);
		for (const input of funding.ins)
			assert(
				await rpc(
					'gettxout',
					Buffer.from(input.hash).reverse().toString('hex'),
					String(input.index)
				)
			);
	};
	await checkHeld();
	if (inPool) assert(await rpc('prioritisetransaction', id, '0', '-100000'));
	// Stop before the deadline block even if publication will be later.
	const holdHeight = Math.min(inclusion, deadline) - 1;
	for (let left = holdHeight - start; left > 0; ) {
		const batch = Math.min(200, left);
		await mine(batch);
		await waitForTip();
		await checkHeld();
		left -= batch;
	}
	assert.equal(await rpc('getblockcount'), holdHeight);
	await pending(deadline - holdHeight);
	await report('held', 'pending');
	if (scenario === 'after') {
		await mine(1);
		await waitForTip();
		await checkHeld();
		assert.equal(await outcome(), 'canceled');
		await report('expired', 'canceled');
		await restartReceiver();
		assert.equal(await outcome(), 'canceled');
		await checkHeld();
	}
	if (scenario === 'restart') await stopReceiver();
	assert.equal(await rpc('getblockcount'), inclusion - 1);
	// Model a delayed copy of the original signer response reaching the
	// isolated miner. No owner retry or signing API participates here.
	if (inPool) assert(await rpc('prioritisetransaction', id, '0', '100000'));
	else assert.equal(await rpc('sendrawtransaction', signedHex), id);
	assert.deepEqual(await rpc('getrawmempool'), [id]);
	assert.equal(await rpc('getrawtransaction', id), signedHex);
	await mine(1);
	assert.equal(await rpc('getblockcount'), inclusion);
	const block = await rpc<string>('getblockhash', String(inclusion));
	assert.equal(await rpc('getrawtransaction', id, '0', block), signedHex);
	assert.deepEqual(await rpc('getrawmempool'), []);
	if (scenario === 'restart') await restartReceiver();
	await waitForTip();
	if (scenario === 'sixth') {
		await mine(4);
		await waitForTip();
		assert.equal(await rpc('getblockcount'), deadline - 1);
		const partial = await waitFor(
			'five confirmations in LND',
			async (signal) => {
				const rows = (await receiver().pendingChannels(signal))
					.pending_open_channels;
				return rows.find(
					(row) =>
						row.channel.channel_point === point &&
						row.confirmation_height === inclusion &&
						row.confirmations_until_active === 1
				);
			}
		);
		assert.equal(partial.funding_expiry_blocks, 1);
		await report('partial', 'pending');
		await mine(1);
		await waitForTip();
		assert.equal(await rpc('getblockcount'), deadline);
	}
	const first = await outcome();
	if (scenario === 'before') assert.equal(first, 'open');
	if (scenario === 'after' || scenario === 'shallow')
		assert.equal(first, 'canceled');
	await report('decision', first);
	await restartReceiver();
	assert.equal(await outcome(), first);
	await report('restarted', first);
	if (scenario !== 'sixth') await mine(5);
	await waitForTip();
	assert.equal(await rpc('getblockhash', String(inclusion)), block);
	const coin = await rpc<{
		confirmations: number;
		scriptPubKey: { hex: string };
	}>('gettxout', id, '0');
	assert.equal(coin.confirmations, 6);
	assert.equal(coin.scriptPubKey.hex, funding.outs[0].script.toString('hex'));
	assert.equal(await outcome(), first);
	await report('deep', first);
	return first;
}
