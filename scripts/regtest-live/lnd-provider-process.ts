/** SIGKILL only the disposable opener. Keep the payer and LND outside it. */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createInteropNode } from '../../tests/lightning/interop/shared-helpers';
import {
	IAgreement,
	IProviderOpening,
	IProviderOffer,
	IProviderReview,
	ProviderRpc,
	ProviderStop,
	proposeOpening,
	providerAgreements,
	providerStore,
	reserveProvider,
	reviewProvider,
	outpoint
} from './lnd-provider';

type Job = {
	file: string;
	start?: { agreement: IAgreement; peer: number; stop: ProviderStop };
};
type Message =
	| { method: string; params: string[] }
	| { pending: IProviderOpening }
	| { delivered: IProviderOffer }
	| { review: IProviderReview };

function request<T>(message: Message): Promise<T> {
	return new Promise((resolve) => {
		process.once('message', ({ result }: { result: T }) => resolve(result));
		process.send!(message);
	});
}

async function child(job: Job): Promise<void> {
	const store = providerStore(job.file, false);
	const rpc: ProviderRpc = (method, ...params) => request({ method, params });
	if (job.start) {
		const { agreement, peer, stop } = job.start;
		const opener = createInteropNode(42, store);
		const interrupt = (step: ProviderStop): void => {
			if (step === stop) process.kill(process.pid, 'SIGKILL');
		};
		const offer = await proposeOpening(
			opener,
			store,
			agreement,
			peer,
			rpc,
			(opening) => request({ pending: opening }),
			interrupt
		);
		await request({ delivered: offer });
		interrupt('delivered');
		throw new Error('Provider missed interruption');
	}

	// The new process receives only the database path. It cannot call a
	// mutating RPC. Exercise the same reservation entry point as a new open.
	const entries = providerAgreements(store);
	assert.equal(entries.length, 1);
	const [agreement] = entries;
	const fresh = (): string => randomBytes(32).toString('hex');
	for (const candidate of [
		agreement,
		{
			...agreement,
			requestId: fresh(),
			payer: { ...agreement.payer, txid: fresh() }
		},
		{
			...agreement,
			requestId: fresh(),
			contribution: { ...agreement.contribution, txid: fresh() }
		}
	])
		assert.throws(() => reserveProvider(store, candidate), /already reserved/);
	const review = await reviewProvider(store, agreement, rpc);
	store.close();
	process.send!({ review }, () => process.disconnect());
}

if (require.main === module && process.send) {
	process.once('message', (job: Job) => {
		child(job).catch((err: Error) => {
			console.error(err.message);
			process.exit(1);
		});
	});
	process.send({ ready: true });
}

function run(
	job: Job,
	handle: (message: Message) => Promise<unknown>
): Promise<void> {
	return new Promise((resolve, reject) => {
		const flag = ['--no-strip-types', '--no-experimental-strip-types'].find(
			(name) => process.allowedNodeEnvironmentFlags.has(name)
		);
		const worker = fork(__filename, [], {
			execArgv: [
				...(flag ? [flag] : []),
				'-r',
				require.resolve('ts-node/register/transpile-only')
			],
			cwd: join(__dirname, '../..'),
			env: { PATH: process.env.PATH },
			serialization: 'advanced'
		});
		let failure: Error | undefined;
		const deadline = (phase: string, ms: number): NodeJS.Timeout =>
			setTimeout(() => {
				failure = new Error('Provider child timed out during ' + phase);
				worker.kill('SIGKILL');
			}, ms);
		let timeout = deadline('TypeScript startup', 120000);
		worker.on('error', (err) => {
			clearTimeout(timeout);
			reject(err);
		});
		worker.on('message', (message: Message | { ready: true }) => {
			if ('ready' in message) {
				clearTimeout(timeout);
				timeout = deadline(job.start ? 'opening' : 'recovery', 60000);
				worker.send(job);
				return;
			}
			handle(message)
				.then((result) => {
					if (!('review' in message)) worker.send({ result });
				})
				.catch((error: Error) => {
					failure = error;
					worker.kill('SIGKILL');
				});
		});
		worker.on('exit', (code, signal) => {
			clearTimeout(timeout);
			if (failure) return reject(failure);
			if (job.start ? signal === 'SIGKILL' : code === 0) resolve();
			else reject(new Error('Unexpected provider exit: ' + (signal ?? code)));
		});
	});
}

export interface ICrashResult {
	stage: IProviderReview['stage'];
	signatures: number;
	deliveries: number;
	locked: boolean;
}

export async function interruptProvider(
	file: string,
	agreement: IAgreement,
	peer: number,
	stop: ProviderStop,
	rpc: ProviderRpc,
	pending: (opening: IProviderOpening) => Promise<void>,
	reload: () => Promise<void>,
	inspected: (result: ICrashResult) => void
): Promise<IProviderOffer | undefined> {
	let opening: IProviderOpening | undefined;
	let delivered: IProviderOffer | undefined;
	let review: IProviderReview | undefined;
	const calls: string[] = [];
	let signedHex: string | undefined;
	const handle = async (message: Message): Promise<unknown> => {
		if ('review' in message) {
			assert(!review);
			review = message.review;
			return;
		}
		if ('pending' in message) {
			assert(!opening);
			opening = message.pending;
			await pending(opening);
			// Preserve a real pre-signing snapshot independently of the current database.
			if (stop === 'delivered') {
				const source = providerStore(file, false);
				try {
					await source.backup(file + '.earlier');
				} finally {
					source.close();
				}
			}
			return;
		}
		if ('delivered' in message) {
			assert(!delivered && stop === 'delivered');
			delivered = message.delivered;
			return;
		}
		const { method, params } = message;
		if (method === 'lockunspent') {
			const { txid, vout } = agreement.contribution;
			assert.deepEqual(params, [
				'false',
				JSON.stringify([{ txid, vout }]),
				calls.length ? 'true' : 'false'
			]);
			calls.push('lock');
		} else if (method === 'signrawtransactionwithwallet') {
			assert.deepEqual(calls, ['lock', 'lock']);
			assert(opening);
			assert.deepEqual(params, [opening.evidence.fundingHex]);
			calls.push('sign');
			const result = await rpc<{ hex: string }>(method, ...params);
			signedHex = result.hex;
			return result;
		} else
			assert(
				['getblockchaininfo', 'listlockunspent', 'gettxout'].includes(method)
			);
		return rpc(method, ...params);
	};
	await run({ file, start: { agreement, peer, stop } }, handle);
	await reload();
	const locked = (
		await rpc<(typeof agreement.contribution)[]>('listlockunspent')
	).some((coin) => outpoint(coin) === outpoint(agreement.contribution));
	assert.equal(locked, stop !== 'reserved' && stop !== 'claimed');
	const readOnly = async (message: Message): Promise<unknown> => {
		if (!('review' in message))
			assert(
				'method' in message &&
					['getblockchaininfo', 'listlockunspent', 'gettxout'].includes(
						message.method
					)
			);
		return handle(message);
	};
	if (stop === 'delivered') {
		await run({ file: file + '.earlier' }, readOnly);
		assert.deepEqual(review, { stage: 'committed' });
		review = undefined;
	}
	await run({ file }, readOnly);
	assert(review);
	if (review.offer) {
		assert.equal(review.offer.providerSignedHex, signedHex);
		const { providerSignedHex: _, ...restored } = review.offer;
		assert.deepEqual(restored, opening);
		if (delivered) assert.deepEqual(review.offer, delivered);
	}
	inspected({
		stage: review.stage,
		signatures: calls.filter((c) => c === 'sign').length,
		deliveries: Number(!!delivered),
		locked
	});
	return review.offer;
}
