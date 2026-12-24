/** Disposable regtest chain. No host wallet, published port or shared test stack. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import * as bitcoin from 'bitcoinjs-lib';
import type { IFundingProvider } from '../../../src/lightning/node/types';

const execute = promisify(execFile);
const image = 'btcpayserver/bitcoin:31.0';

export interface RegtestCore {
	rpc<T>(method: string, args?: unknown[]): Promise<T>;
	mine(n: number): Promise<number>;
	fundingProvider: IFundingProvider;
}

function channelFunder(rpc: RegtestCore['rpc']): IFundingProvider {
	return {
		async buildFundingTransaction(
			address,
			amount,
			_rate,
			max
		): ReturnType<IFundingProvider['buildFundingTransaction']> {
			assert(!max, 'The fixture only opens fixed-size channels');
			const script = bitcoin.address.toOutputScript(
				address,
				bitcoin.networks.regtest
			);
			const raw = await rpc<string>('createrawtransaction', [
				[],
				[{ [address]: Number(amount) / 1e8 }]
			]);
			const funded = await rpc<{ hex: string }>('fundrawtransaction', [raw]);
			const signed = await rpc<{ hex: string; complete: boolean }>(
				'signrawtransactionwithwallet',
				[funded.hex]
			);
			assert(signed.complete);
			const tx = bitcoin.Transaction.fromHex(signed.hex);
			const outputIndex = tx.outs.findIndex(
				(out) => out.script.equals(script) && BigInt(out.value) === amount
			);
			assert(outputIndex >= 0, 'Missing channel funding output');
			return { txHex: signed.hex, txid: tx.getHash(), outputIndex };
		},
		broadcastTransaction: (hex) => rpc<string>('sendrawtransaction', [hex])
	};
}

export async function withRegtest<T>(
	fn: (chain: RegtestCore) => Promise<T>
): Promise<T> {
	const name = 'offline-reverse-' + randomBytes(10).toString('hex');
	const started = execute('docker', [
		'run',
		'--detach',
		'--rm',
		'--pull=never',
		'--network=none',
		'--name',
		name,
		'--tmpfs',
		'/data:rw,nosuid,nodev,size=256m',
		'--entrypoint',
		'bitcoind',
		image,
		'-datadir=/data',
		'-regtest',
		'-listen=0',
		'-dnsseed=0',
		'-discover=0',
		'-txindex=1',
		'-fallbackfee=0.00002',
		'-printtoconsole=0'
	]);
	let removing: Promise<unknown> | undefined;
	const cleanup = (): Promise<unknown> =>
		(removing ??= started.then(({ stdout }) =>
			execute('docker', ['rm', '--force', stdout.trim()])
		));
	const interrupted = (): void => {
		void cleanup().finally(() => process.exit(130));
	};
	process.once('SIGINT', interrupted);
	process.once('SIGTERM', interrupted);
	try {
		const id = (await started).stdout.trim();
		let wallet = false;
		const rpc = async <R>(method: string, args: unknown[] = []): Promise<R> => {
			// Keep signed transactions and their witnesses out of process arguments.
			const input = args
				.map((arg) => {
					const line = typeof arg === 'string' ? arg : JSON.stringify(arg);
					assert(!/[\r\n]/.test(line));
					return line + '\n';
				})
				.join('');
			const job = execute(
				'docker',
				[
					'exec',
					'-i',
					id,
					'bitcoin-cli',
					'-regtest',
					'-datadir=/data',
					'-rpcwait',
					'-rpcwaittimeout=30',
					...(wallet ? ['-rpcwallet=miner'] : []),
					'-stdin',
					method
				],
				{ timeout: 60000, maxBuffer: 16 * 1024 * 1024 }
			);
			job.child.stdin?.end(input);
			const raw = (await job).stdout.trim();
			if (!raw) return null as R;
			try {
				return JSON.parse(raw);
			} catch {
				return raw as R;
			}
		};

		assert.equal(
			(await rpc<{ chain: string }>('getblockchaininfo')).chain,
			'regtest'
		);
		await rpc('createwallet', ['miner']);
		wallet = true;
		const address = await rpc<string>('getnewaddress');
		const mine = async (n: number): Promise<number> => {
			await rpc('generatetoaddress', [n, address]);
			return rpc<number>('getblockcount');
		};
		await mine(110);
		return await fn({ rpc, mine, fundingProvider: channelFunder(rpc) });
	} finally {
		process.off('SIGINT', interrupted);
		process.off('SIGTERM', interrupted);
		await cleanup();
	}
}
