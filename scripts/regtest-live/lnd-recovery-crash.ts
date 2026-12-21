/** Capabilities for the paired owner's disposable restart tests only. */
import assert from 'node:assert/strict';
import { address, networks, Psbt, Transaction } from 'bitcoinjs-lib';
import type { IOutage } from './lnd-recovery-outage';
import type { IChainTest } from './lnd-funding-chain';

export interface IExitWallet {
	walletFile: string;
	destination: string;
	signPsbt(packet: string): Promise<string>;
}
export interface IHistoryFixture {
	prune(): Promise<void>;
	connect(backupFirst?: boolean): Promise<number>;
	disconnect(): Promise<void>;
	restart(): Promise<void>;
	/** Suspend only the disposable primary archive, keeping its socket open. */
	pausePrimary?(): () => void;
}
export interface IExitFixture extends IExitWallet {
	archive?: string;
	publish(hex: string): Promise<string>;
	mine(count: number): Promise<void>;
	outage(plan: IOutage): Promise<void>;
	includeMissing(kind: 'close' | 'sweep'): Promise<void>;
	replace(height: number): Promise<void>;
	changeBranch?(): Promise<void>;
	history?: IHistoryFixture;
}

export type ExitTest = (fixture: IExitFixture) => Promise<void>;

// Audit both external actions independently of the restartable owner. Keep
// mining, wallet signing and broadcast separate from its read-only RPCs.
export async function exerciseExit(
	{ rpc, waitForTip, funding }: IChainTest,
	wallet: IExitWallet,
	archive: string | undefined,
	mine: (blocks: number) => Promise<unknown>,
	coin: (sweep: Transaction) => Promise<void>,
	outage: (plan: IOutage, accepted: readonly Transaction[]) => Promise<void>,
	run: ExitTest
): Promise<void> {
	const accepted: Transaction[] = [];
	const destination = address.toOutputScript(
		wallet.destination,
		networks.regtest
	);
	const advance = async (count: number): Promise<void> => {
		assert(Number.isInteger(count) && count > 0 && count <= 200);
		await mine(count);
		await waitForTip();
	};
	// Record the unsigned IDs before awaiting either RPC. A duplicate can
	// arrive while the first call is in flight. Count attempts, not replies.
	let sweepId: string | undefined;
	let closeId: string | undefined;
	let expectedClose: Buffer | undefined;
	let publications = 0;
	await run({
		archive,
		walletFile: wallet.walletFile,
		destination: wallet.destination,
		signPsbt: async (packet) => {
			assert.equal(accepted.length, 0);
			const psbt = Psbt.fromBase64(packet, { network: networks.regtest });
			const tx = Transaction.fromBuffer(
				psbt.data.globalMap.unsignedTx.toBuffer()
			);
			assert.equal(tx.ins.length, 1);
			const [input] = tx.ins;
			if (!sweepId) {
				assert.equal(input.sequence, 144);
				assert.equal(tx.outs.length, 1);
				assert.equal(tx.outs[0].value, 99500);
				assert(tx.outs[0].script.equals(destination));
				sweepId = tx.getId();
				expectedClose = input.hash;
			} else {
				assert(!closeId, 'Duplicate close signing request');
				assert(
					expectedClose?.equals(tx.getHash()),
					'Expected the reviewed close'
				);
				assert(input.hash.equals(funding.getHash()) && input.index === 0);
				closeId = tx.getId();
			}
			return wallet.signPsbt(packet);
		},
		mine: advance,
		outage: (plan) => outage(plan, accepted),
		// A separate miner retained the exact accepted bytes. The owner
		// cannot supply a transaction here or call this through IPC.
		includeMissing: async (kind) => {
			assert.equal(accepted.length, kind === 'close' ? 1 : 2);
			const tx = accepted[accepted.length - 1];
			assert.deepEqual(await rpc('getrawmempool'), []);
			const miner = await rpc<string>('-rpcwallet=miner', 'getnewaddress');
			await rpc('generateblock', miner, JSON.stringify([tx.toHex()]));
			await waitForTip();
			const row = await rpc<{ hex: string; confirmations: number }>(
				'getrawtransaction',
				tx.getId(),
				'1'
			);
			assert(
				row.hex === tx.toHex() && row.confirmations === 1,
				'Missing miner inclusion'
			);
		},
		publish: async (hex) => {
			assert(sweepId && closeId);
			assert.equal(
				publications,
				accepted.length,
				'Overlapping recovery publication'
			);
			assert(publications < 2);
			const tx = Transaction.fromHex(hex);
			assert.equal(
				tx.getId(),
				publications === 0 ? closeId : sweepId,
				'Unexpected or repeated recovery transaction'
			);
			publications++;
			assert.equal(tx.ins.length, 1);
			const [input] = tx.ins;
			const [close] = accepted;
			if (!close) {
				assert(input.hash.equals(funding.getHash()));
				assert.equal(input.index, 0);
				assert.equal(tx.outs.length, 4);
				assert.equal(tx.outs.filter((o) => o.value === 100000).length, 1);
			} else {
				assert(input.hash.equals(close.getHash()));
				assert.equal(close.outs[input.index].value, 100000);
				assert.equal(input.sequence, 144);
				assert.equal(tx.outs.length, 1);
				assert(tx.outs[0].script.equals(destination));
				assert.equal(tx.outs[0].value, 99500);
				const output = await rpc<{ confirmations: number }>(
					'gettxout',
					close.getId(),
					String(input.index)
				);
				assert.equal(output.confirmations, 144);
			}
			const id = await rpc<string>('sendrawtransaction', hex);
			assert.equal(id, tx.getId());
			assert((await rpc('getrawtransaction', id)) === hex);
			accepted.push(tx);
			return id;
		},
		replace: async (height) => {
			const old = await rpc<string>('getblockhash', String(height));
			const tip = await rpc<number>('getblockcount');
			assert(height <= tip && tip - height < 150);
			// Disconnecting the close makes the sweep immature again. Core can
			// remove it from the mempool. The isolated miner includes the original
			// bytes at their original heights, without another owner submission.
			if (accepted[1]) await coin(accepted[1]);
			const blocks: number[] = [];
			for (const tx of accepted) {
				const row = await rpc<{ confirmations: number }>(
					'getrawtransaction',
					tx.getId(),
					'1'
				);
				assert(row.confirmations >= 1);
				blocks.push(tip - row.confirmations + 1);
			}
			await rpc('invalidateblock', old);
			const fresh = await rpc<string>('-rpcwallet=miner', 'getnewaddress');
			let next = height;
			for (const [index, block] of blocks.entries()) {
				if (block < height) continue;
				if (block > next)
					await rpc('generatetoaddress', String(block - next), fresh);
				await rpc(
					'generateblock',
					fresh,
					JSON.stringify([accepted[index].toHex()])
				);
				next = block + 1;
			}
			await rpc('generatetoaddress', String(tip - next + 2), fresh);
			await waitForTip();
			assert.notEqual(await rpc('getblockhash', String(height)), old);
			for (const tx of accepted) {
				const row = await rpc<{ hex: string; confirmations: number }>(
					'getrawtransaction',
					tx.getId(),
					'1'
				);
				assert(row.hex === tx.toHex() && row.confirmations >= 1);
			}
		}
	});
	const [, sweep] = accepted;
	if (sweep) await coin(sweep);
	console.log({
		signatures: Number(!!sweepId) + Number(!!closeId),
		broadcasts: accepted.length,
		recoveredSat: sweep?.outs[0].value
	});
}
