/**
 * Under mainnet's rules, whether the funding of a final channel can still
 * confirm once the server does not have it. It cannot when something else has
 * spent one of its inputs, 6 blocks deep, in a block that this wallet has
 * proved. The coins that wait for it are free then.
 */
import { Transaction } from 'bitcoinjs-lib';
import { txidToDisplayHex } from '../../utils/identifiers';
import type { IAssetSpliceAnchor } from '../channel/asset-splice-lock';
import type { IFundingInput } from '../storage/final-branch-readers';
import {
	AssetSpliceTipChangedError,
	isUnansweredRead,
	UNANSWERED_READS_REPORTED
} from './unanswered-read';

/** As deep as a close that ends what its channel holds (`ASSET_FAIL_BACK_DEPTH`). */
const DEPTH = 6;

/** What the check reads of the chain. */
export interface ILostFundingReads {
	tip: number;
	transaction(txid: string): Promise<Buffer>;
	history(script: Buffer): Promise<{ txid: string; height: number }[]>;
	/** The proof that a block has a transaction. Absent where there is none. */
	prove?(txid: string, height: number): Promise<IAssetSpliceAnchor>;
}

/** An input is spent deep enough, and nothing proves the block that has it. */
export class UnprovenSpendError extends Error {}

/** The check of one funding. It asks for each transaction once. */
export class LostFunding {
	/** The scripts of the inputs, by outpoint. */
	private readonly scripts = new Map<string, Buffer>();
	/** Which transactions spend an input, by outpoint and txid. */
	private readonly spends = new Map<string, boolean>();
	/** How many checks in a row a failed read has left open. */
	private failed = 0;

	constructor(private readonly funding: string) {}

	/**
	 * Whether something else has spent one of `inputs` for good. Undefined
	 * where a failed read leaves that open, and the error of that read from the
	 * `UNANSWERED_READS_REPORTED`th such check in a row on.
	 */
	async check(
		inputs: readonly IFundingInput[],
		chain: ILostFundingReads
	): Promise<boolean | undefined> {
		const before = this.failed;
		this.failed = 0;
		let open = false;
		let unproven: unknown;
		let failed: unknown;
		for (const input of inputs)
			try {
				if (await this.spent(input, chain)) return true;
			} catch (error) {
				open = true;
				if (error instanceof UnprovenSpendError) unproven = error;
				else if (!(error instanceof AssetSpliceTipChangedError)) failed = error;
			}
		if (failed) this.failed = before + 1;
		if (this.failed >= UNANSWERED_READS_REPORTED) unproven ??= failed;
		if (unproven) throw unproven;
		return open ? undefined : false;
	}

	private async spent(
		{ txid, vout, script }: IFundingInput,
		chain: ILostFundingReads
	): Promise<boolean> {
		const outpoint = txid + ':' + vout;
		const read = async (id: string): Promise<Transaction> => {
			const tx = Transaction.fromBuffer(await chain.transaction(id));
			if (tx.getId() !== id)
				throw new Error('The server gave another transaction for ' + id);
			return tx;
		};
		const pays =
			script ??
			this.scripts.get(outpoint) ??
			(await read(txid)).outs[vout].script;
		this.scripts.set(outpoint, pays);
		const history = await chain.history(pays);
		const from = history.find((entry) => entry.txid === txid)?.height ?? 0;
		for (const { txid: by, height } of history) {
			if (
				by === txid ||
				by === this.funding ||
				height < Math.max(1, from) ||
				chain.tip - height < DEPTH
			)
				continue;
			const key = by + '/' + outpoint;
			if (!this.spends.has(key))
				this.spends.set(
					key,
					(await read(by)).ins.some(
						({ hash, index }) =>
							index === vout && txidToDisplayHex(hash) === txid
					)
				);
			if (this.spends.get(key)) return this.proved(by, height, chain);
		}
		return false;
	}

	private async proved(
		txid: string,
		height: number,
		{ prove }: ILostFundingReads
	): Promise<boolean> {
		if (!prove)
			throw new UnprovenSpendError('No proof of a block from this server');
		try {
			return (await prove(txid, height)).confirmations > DEPTH;
		} catch (error) {
			if (
				error instanceof AssetSpliceTipChangedError ||
				isUnansweredRead(error)
			)
				throw error;
			throw new UnprovenSpendError(
				error instanceof Error ? error.message : String(error)
			);
		}
	}
}
