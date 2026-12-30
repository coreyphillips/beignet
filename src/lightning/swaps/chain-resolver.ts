/**
 * Swap chain resolver (issue #737, phase 2): what the chain says about one
 * swap contract, as facts. It finds the funding output, every spend of it,
 * classifies each spend (a claim with its extracted preimage, a refund, or
 * something else), tracks confirmations against the operator's policy, and
 * notices when a fact it was told last time is no longer on the chain.
 *
 * It never decides. The ledger records, the engine acts; this module only
 * answers `observe`, and every transaction it returns was fetched by txid
 * and checked to hash to that txid, so a backend answering with the wrong
 * bytes cannot plant a fact.
 *
 * Restart rule: `verifiedThisSession` is false for a contract until the
 * first observation completes after construction. An engine must not count
 * a recorded confirmation depth toward its policy until then; the recorded
 * fact might have been reorged away while the node was down.
 */

import * as bitcoin from 'bitcoinjs-lib';
import { computeScriptHash } from '../chain/chain-watcher';
import { isRefusedHistory } from '../chain/unanswered-read';
import type { ISwapHtlc } from './htlc';
import { buildSwapHtlc } from './htlc';
import { extractSwapPreimage } from './transactions';

/** A copy of the first 32-byte witness element hashing to the payment hash. */
function preimageInWitness(
	witness: Buffer[],
	paymentHash: Buffer
): Buffer | undefined {
	for (const element of witness) {
		if (
			element.length === 32 &&
			bitcoin.crypto.sha256(element).equals(paymentHash)
		) {
			return Buffer.from(element);
		}
	}
	return undefined;
}
import type { SwapResolutionKind } from './ledger';

/** The narrow chain view a swap engine needs; IChainBackend satisfies it. */
export interface ISwapChainSource {
	currentHeight(): number;
	getTransaction(txid: string): Promise<Buffer>;
	/** Changes, including the mempool. The returned disposer removes just this watch. */
	watchScriptHash?(
		scriptHash: string,
		onChange: () => void
	): Promise<() => void>;
	/** Electrum shape: height 0 means the mempool. Rejects when not answered. */
	getScriptHashHistory(
		scriptHash: string
	): Promise<Array<{ txid: string; height: number }>>;
	listUnspent?(scriptHash: string): Promise<
		Array<{
			txid: string;
			outputIndex: number;
			valueSat: number;
			height: number;
		}>
	>;
	broadcastTransaction(rawTxHex: string): Promise<string>;
}

export interface ISwapConfirmationPolicy {
	/** Depth a funding output needs before the provider relies on it. */
	fundingConfirmations: number;
	/** Depth a spend needs before the provider treats it as the outcome. */
	resolutionConfirmations: number;
}

export function validateSwapConfirmationPolicy(
	policy: ISwapConfirmationPolicy
): void {
	for (const [name, value] of [
		['fundingConfirmations', policy.fundingConfirmations],
		['resolutionConfirmations', policy.resolutionConfirmations]
	] as const) {
		if (!Number.isSafeInteger(value) || value < 1) {
			throw new Error(`${name} must be a positive integer`);
		}
	}
}

export type SwapFundingStatus =
	| { kind: 'absent' }
	| { kind: 'mempool'; tx: bitcoin.Transaction; valueSat: bigint }
	| {
			kind: 'confirmed';
			tx: bitcoin.Transaction;
			valueSat: bigint;
			height: number;
			confirmations: number;
			meetsPolicy: boolean;
	  }
	| { kind: 'reorged-out'; previousHeight: number; tx?: bitcoin.Transaction };

export interface ISwapSpendObservation {
	txid: string;
	tx: bitcoin.Transaction;
	/** 0 while in the mempool. */
	height: number;
	confirmations: number;
	kind: SwapResolutionKind;
	/** Only for a claim: the preimage extractSwapPreimage verified. */
	preimage?: Buffer;
	meetsPolicy: boolean;
}

/** An output paying the contract script, for a swap whose funding we await. */
export interface ISwapFundingCandidate {
	txid: string;
	vout: number;
	valueSat: bigint;
	height: number;
}

export interface ISwapChainObservation {
	height: number;
	funding: SwapFundingStatus;
	/** Every spend of the funding outpoint the history shows, any depth. */
	spends: ISwapSpendObservation[];
	/** The confirmed spend with the greatest depth, if any. */
	winning?: ISwapSpendObservation;
	/** A recorded resolution the chain no longer shows at its recorded height. */
	demoted?: { previousTxid: string; previousHeight?: number };
	/** Outputs paying the contract, when no funding outpoint was given. */
	candidates: ISwapFundingCandidate[];
	verifiedThisSession: boolean;
}

export interface ISwapObserveParams {
	htlc: ISwapHtlc;
	/** The funding outpoint once known; omitted to discover candidates. */
	funding?: { txid: string; vout: number };
	recorded?: {
		fundingHeight?: number;
		resolutionTxid?: string;
		resolutionHeight?: number;
	};
}

/** What a transaction in a contract's history says about the contract. */
interface IContractTxFacts {
	/** Outputs paying the contract script. */
	pays: Array<{ vout: number; valueSat: bigint }>;
	/** The outpoints its inputs spend, as txid:vout. */
	spent: string[];
}

const TX_CACHE_LIMIT = 512;
/**
 * Contracts whose history facts are kept. Every row the engines poll is
 * observed each block and so stays recent; this only has to exceed them.
 */
const HISTORY_FACTS_SCRIPT_LIMIT = 1024;

export class SwapChainResolver {
	private readonly txCache = new Map<string, bitcoin.Transaction>();
	private readonly verified = new Set<string>();
	/**
	 * Per contract script hash, least recently observed first. A txid fixes
	 * a transaction's inputs and outputs, so each history entry is fetched
	 * once however many payments an attacker adds to the address, instead
	 * of once per observe after they push it past the transaction cache.
	 */
	private readonly historyFacts = new Map<
		string,
		Map<string, IContractTxFacts>
	>();

	constructor(
		private readonly source: ISwapChainSource,
		private readonly policy: ISwapConfirmationPolicy,
		private readonly network: bitcoin.Network = bitcoin.networks.bitcoin
	) {
		validateSwapConfirmationPolicy(policy);
	}

	/** Notifications are hints. Always read and verify the spend via observe. */
	watchOutput(
		outputScript: Buffer,
		onChange: () => void
	): Promise<() => void> | undefined {
		return this.source.watchScriptHash?.(
			computeScriptHash(outputScript),
			onChange
		);
	}

	/** Broadcast and insist the backend acknowledged these exact bytes. */
	async broadcast(rawTxHex: string): Promise<string> {
		const expected = bitcoin.Transaction.fromHex(rawTxHex).getId();
		const reported = await this.source.broadcastTransaction(rawTxHex);
		if (reported !== expected) {
			throw new Error(
				`Broadcast returned txid ${reported}, expected ${expected}`
			);
		}
		return expected;
	}

	async observe(params: ISwapObserveParams): Promise<ISwapChainObservation> {
		const { witnessScript, outputScript } = buildSwapHtlc(
			params.htlc,
			this.network
		);
		const scriptHash = computeScriptHash(outputScript);
		const height = this.source.currentHeight();
		const history = await this.source.getScriptHashHistory(scriptHash);
		const facts = this.historyFactsOf(scriptHash, history);
		const key = params.funding
			? `${params.funding.txid}:${params.funding.vout}`
			: scriptHash;
		const verifiedThisSession = this.verified.has(key);

		const candidates: ISwapFundingCandidate[] = [];
		let funding: SwapFundingStatus = { kind: 'absent' };
		let fundingTx: bitcoin.Transaction | undefined;

		if (params.funding) {
			const entry = history.find((h) => h.txid === params.funding!.txid);
			if (entry) {
				fundingTx = await this.fetch(entry.txid);
				const out = fundingTx.outs[params.funding.vout];
				if (!out || !out.script.equals(outputScript)) {
					throw new Error(
						`Funding ${params.funding.txid}:${params.funding.vout} does not pay the swap contract`
					);
				}
				const valueSat = BigInt(out.value);
				if (entry.height > 0) {
					const confirmations = height - entry.height + 1;
					funding = {
						kind: 'confirmed',
						tx: fundingTx,
						valueSat,
						height: entry.height,
						confirmations,
						meetsPolicy: confirmations >= this.policy.fundingConfirmations
					};
				} else if (params.recorded?.fundingHeight) {
					funding = {
						kind: 'reorged-out',
						previousHeight: params.recorded.fundingHeight,
						tx: fundingTx
					};
				} else {
					funding = { kind: 'mempool', tx: fundingTx, valueSat };
				}
			} else if (params.recorded?.fundingHeight) {
				funding = {
					kind: 'reorged-out',
					previousHeight: params.recorded.fundingHeight
				};
			}
		} else {
			for (const entry of history) {
				const { pays } = await this.txFacts(facts, entry.txid, outputScript);
				for (const out of pays) {
					candidates.push({
						txid: entry.txid,
						vout: out.vout,
						valueSat: out.valueSat,
						height: entry.height
					});
				}
			}
		}

		const spends: ISwapSpendObservation[] = [];
		if (params.funding && fundingTx) {
			const fundingHash = fundingTx.getHash();
			const outputIndex = params.funding.vout;
			const outpoint = `${fundingTx.getId()}:${outputIndex}`;
			for (const entry of history) {
				if (entry.txid === params.funding.txid) continue;
				const { spent } = await this.txFacts(facts, entry.txid, outputScript);
				if (!spent.includes(outpoint)) continue;
				const tx = await this.fetch(entry.txid);
				const inputIndex = tx.ins.findIndex(
					(input) =>
						input.hash.equals(fundingHash) && input.index === outputIndex
				);
				if (inputIndex < 0) continue;
				// The canonical claim first; failing that, any 32-byte witness
				// element of the spending input that hashes to the payment
				// hash. The spend is bound to our outpoint, and a mined or
				// relayed spend is valid by definition, so a preimage in a
				// non-canonical witness (high-S signature, a MINIMALIF byte
				// other than 0x01, an odd sighash type) is a preimage all the
				// same. Missing it would leave the hold to be swept back to
				// the client after they took the coins.
				const preimage =
					extractSwapPreimage(tx, {
						htlc: params.htlc,
						fundingTransaction: fundingTx,
						outputIndex
					}) ??
					preimageInWitness(
						tx.ins[inputIndex].witness,
						params.htlc.paymentHash
					);
				let kind: SwapResolutionKind = 'unknown';
				if (preimage) {
					kind = 'claim';
				} else {
					const witness = tx.ins[inputIndex].witness;
					if (
						witness.length === 3 &&
						witness[1].length === 0 &&
						witness[2].equals(witnessScript)
					) {
						kind = 'refund';
					}
				}
				const confirmations = entry.height > 0 ? height - entry.height + 1 : 0;
				spends.push({
					txid: entry.txid,
					tx,
					height: entry.height,
					confirmations,
					kind,
					preimage,
					meetsPolicy: confirmations >= this.policy.resolutionConfirmations
				});
			}
		}

		let winning: ISwapSpendObservation | undefined;
		for (const spend of spends) {
			if (spend.height === 0) continue;
			if (!winning || spend.confirmations > winning.confirmations) {
				winning = spend;
			}
		}

		let demoted: ISwapChainObservation['demoted'];
		if (params.recorded?.resolutionTxid) {
			const seen = spends.find(
				(s) => s.txid === params.recorded!.resolutionTxid
			);
			const recordedHeight = params.recorded.resolutionHeight;
			if (
				!seen ||
				(recordedHeight !== undefined &&
					recordedHeight > 0 &&
					seen.height !== recordedHeight)
			) {
				demoted = {
					previousTxid: params.recorded.resolutionTxid,
					previousHeight: recordedHeight
				};
			}
		}

		this.verified.add(key);
		return {
			height,
			funding,
			spends,
			winning,
			demoted,
			candidates,
			verifiedThisSession
		};
	}

	/**
	 * The txid of another transaction, confirmed to the resolution depth,
	 * that spends one of `tx`'s inputs: proof `tx` can never confirm. An
	 * answer of undefined proves nothing, since the backend may simply not
	 * have shown the conflict.
	 */
	async conflictingSpend(tx: bitcoin.Transaction): Promise<string | undefined> {
		const txid = tx.getId();
		const height = this.source.currentHeight();
		for (const input of tx.ins) {
			const parent = await this.fetch(
				Buffer.from(input.hash).reverse().toString('hex')
			);
			const spent = parent.outs[input.index];
			if (!spent) continue;
			let history;
			try {
				history = await this.source.getScriptHashHistory(
					computeScriptHash(spent.script)
				);
			} catch (err) {
				// The next input's spend is as good a proof (#2440).
				if (!isRefusedHistory(err)) throw err;
				continue;
			}
			for (const entry of history) {
				if (entry.txid === txid || entry.height <= 0) continue;
				if (height - entry.height + 1 < this.policy.resolutionConfirmations) {
					continue;
				}
				const other = await this.fetch(entry.txid);
				if (
					other.ins.some(
						(i) => i.hash.equals(input.hash) && i.index === input.index
					)
				) {
					return entry.txid;
				}
			}
		}
		return undefined;
	}

	/**
	 * The facts kept for a contract, trimmed to its current history so
	 * replaced or reorged entries do not accumulate.
	 */
	private historyFactsOf(
		scriptHash: string,
		history: Array<{ txid: string }>
	): Map<string, IContractTxFacts> {
		const facts =
			this.historyFacts.get(scriptHash) ?? new Map<string, IContractTxFacts>();
		this.historyFacts.delete(scriptHash);
		this.historyFacts.set(scriptHash, facts);
		if (this.historyFacts.size > HISTORY_FACTS_SCRIPT_LIMIT) {
			const oldest = this.historyFacts.keys().next().value;
			if (oldest !== undefined) this.historyFacts.delete(oldest);
		}
		const present = new Set(history.map((h) => h.txid));
		for (const txid of facts.keys()) {
			if (!present.has(txid)) facts.delete(txid);
		}
		return facts;
	}

	private async txFacts(
		facts: Map<string, IContractTxFacts>,
		txid: string,
		outputScript: Buffer
	): Promise<IContractTxFacts> {
		const known = facts.get(txid);
		if (known) return known;
		const tx = await this.fetch(txid);
		const found: IContractTxFacts = { pays: [], spent: [] };
		tx.outs.forEach((out, vout) => {
			if (out.script.equals(outputScript)) {
				found.pays.push({ vout, valueSat: BigInt(out.value) });
			}
		});
		for (const input of tx.ins) {
			found.spent.push(
				`${Buffer.from(input.hash).reverse().toString('hex')}:${input.index}`
			);
		}
		facts.set(txid, found);
		return found;
	}

	/** Fetch by txid and refuse bytes that do not hash to it. */
	private async fetch(txid: string): Promise<bitcoin.Transaction> {
		const cached = this.txCache.get(txid);
		if (cached) return cached;
		const raw = await this.source.getTransaction(txid);
		const tx = bitcoin.Transaction.fromBuffer(raw);
		if (tx.getId() !== txid) {
			throw new Error(
				`Chain source returned transaction ${tx.getId()} for ${txid}`
			);
		}
		if (this.txCache.size >= TX_CACHE_LIMIT) {
			const oldest = this.txCache.keys().next().value;
			if (oldest !== undefined) this.txCache.delete(oldest);
		}
		this.txCache.set(txid, tx);
		return tx;
	}
}
