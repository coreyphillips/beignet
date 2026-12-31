/**
 * Which coins of the fee wallet the claims on an asset channel's commitments
 * hold, by the keys of their records, and until when. Only one commitment of a
 * channel can be in a block. So under mainnet's rules the claims on the one
 * that is there take the coins of the others first, and the others end with it.
 */
import { Transaction } from 'bitcoinjs-lib';
import type { ISpliceWalletInput } from '../channel/channel';
import type { IFinalOpeningRuntime } from '../channel/final-opening-runtime';
import {
	outputWeight,
	P2WPKH_DUST_LIMIT,
	P2WPKH_INPUT_WEIGHT,
	spliceFeeSats
} from '../channel/splice-weight';
import { sha256 } from '../crypto/provider';
import { finalBranchReaders } from '../storage/final-branch-readers';
import {
	anchorChildHolds,
	recordsClaims,
	type ICoinHold
} from './anchor-children';
import { ASSET_HTLC_CHANGE_OUTPUT } from './asset-htlc-bitcoin';
import {
	assetHtlcChildKey,
	CLAIM_RAISE_TEXTS,
	paysAssetHtlcClaims,
	type ClaimWalletCalls
} from './claim-raise';

/**
 * The `output-claim` key of an HTLC outpoint's coin selection (#2187 Step
 * 6b, 2.4). From generation `g` 1 (#2187 Step 6c3, 2.1) it keeps either
 * form's selection, a sponsored spend's too, under a key of its own.
 */
export function assetHtlcSelectionKey(
	txid: string,
	index: number,
	g?: number
): string {
	return sha256(
		Buffer.from(
			'asset-htlc-fee-input/' + txid + ':' + index + (g ? '/' + g : '')
		)
	).toString('hex');
}

/**
 * #2187 Step 6c3 (2.1): the `output-claim` key of an HTLC outpoint's
 * retirement of generation `k`, raw the retired payout (or its selection
 * or spend when none was retained). An outpoint's generation is the count
 * of these from 0; the first record wins.
 */
export function assetHtlcRetiredKey(
	txid: string,
	index: number,
	k: number
): string {
	return sha256(
		Buffer.from('asset-htlc-retired/' + txid + ':' + index + '/' + k)
	).toString('hex');
}

/** The generation of `txid:index` among `keys` (#2187 Step 6c3, 2.1). */
export function assetHtlcGeneration(
	keys: { has(key: string): boolean },
	txid: string,
	index: number
): number {
	let g = 0;
	while (keys.has(assetHtlcRetiredKey(txid, index, g))) g++;
	return g;
}

/** The `output-claim` key of an HTLC output's end, spent 6 deep (#2187 Step 6c1, 2.1). */
export function assetHtlcEndedKey(txid: string, index: number): string {
	return sha256(Buffer.from('asset-htlc-ended/' + txid + ':' + index)).toString(
		'hex'
	);
}

type OutputClaims = readonly { template: string; raw: string }[];
type PayoutOf = (txid: string, index: number, g: number) => Buffer | undefined;

const idOf = (input: { hash: Buffer }): string =>
	Buffer.from(input.hash).reverse().toString('hex');
const pointOf = (input: { hash: Buffer; index: number }): string =>
	idOf(input) + ':' + input.index;

/**
 * #2187 Step 6c1 (2.2 with v1.1 NIT-2): what a channel's claims hold until
 * the HTLC output they serve is spent 6 deep, from its `output-claim`
 * records read by key: each selection's coins, the retained payout's coins
 * and change, every recorded child's output 0 and inputs, and a sponsored
 * second-level spend's coins and change. A group with an ended record, or
 * whose payout pays its own fee, holds nothing. #2187 Step 6c3 (2.4 with
 * v1.1 MUST-1): only the current generation's group and the next one's
 * pending its retirement record; a retired group's coins are freed.
 * `payoutOf` reads generation `g`'s slot. With them what the children of its
 * commitments hold.
 */
function coinHolds(
	byKey: ReadonlyMap<string, Transaction>,
	payoutOf: PayoutOf,
	lost?: ReadonlySet<string>
): ICoinHold[] {
	const holds = anchorChildHolds(byKey, lost);
	for (const [key, tx] of byKey) {
		const input = tx.ins[0];
		// A coin's previous transaction is keyed by its own txid.
		if (!input || !tx.outs.length || key === tx.getId()) continue;
		const { index } = input,
			txid = idOf(input);
		if (byKey.has(assetHtlcEndedKey(txid, index))) continue;
		// Under mainnet's rules a second-level transaction is on record before
		// the claim of what it made. It makes output n of its input n.
		const second = byKey.get(txid)?.ins[index];
		const hold: ICoinHold = {
			from: second ? [txid, idOf(second)] : [txid],
			at: { txid, index },
			by: [],
			held: new Set()
		};
		const spends = (of: Transaction, from: number): void => {
			for (const each of of.ins.slice(from)) hold.held.add(pointOf(each));
		};
		/** A claim, with its change in `output` if it has one, and its children. */
		const add = (claim: Transaction, output?: number): void => {
			spends(claim, 1);
			hold.by.push(claim.getId());
			if (output !== undefined) hold.held.add(claim.getId() + ':' + output);
			for (let n = 0; ; n++) {
				const child = byKey.get(assetHtlcChildKey(claim.getId(), n));
				if (!child) break;
				hold.by.push(child.getId());
				hold.held.add(child.getId() + ':0');
				spends(child, 0);
			}
		};
		const last = tx.outs.length > 1 ? tx.outs.length - 1 : undefined;
		if (last !== undefined) hold.change = tx.outs[last].script;
		const g = assetHtlcGeneration(byKey, txid, index);
		const at = [g, g + 1].find(
			(k): boolean => k > 0 && key === assetHtlcSelectionKey(txid, index, k)
		);
		if (at === undefined && g > 0) continue;
		if (at !== undefined || key === assetHtlcSelectionKey(txid, index)) {
			const raw = payoutOf(txid, index, at ?? 0);
			const payout = raw && Transaction.fromBuffer(raw);
			// The host's one-input payout pays its own fee (6b's MUST-2 end).
			if (payout && payout.ins.length === 1) continue;
			// A generation's sponsored spend before its slot is written.
			if (!payout) add(tx, at !== undefined ? last : undefined);
			else {
				spends(tx, 1);
				add(payout, ASSET_HTLC_CHANGE_OUTPUT);
			}
		} else {
			// A sponsored zero-fee second-level spend, keyed by its template.
			const template = new Transaction();
			template.version = tx.version;
			template.locktime = tx.locktime;
			template.addInput(Buffer.from(input.hash), index, input.sequence);
			template.addOutput(Buffer.from(tx.outs[0].script), tx.outs[0].value);
			if (key !== template.getId()) continue;
			// #2187 Step 6c2 (4.5): its raises' children, as a payout's.
			add(tx, last);
		}
		holds.push(hold);
	}
	return holds;
}

const byTemplate = (records: OutputClaims): Map<string, Transaction> =>
	new Map(
		records.map(({ template, raw }) => [template, Transaction.fromHex(raw)])
	);

/**
 * The outpoints that a channel's claims and children hold, from its
 * `output-claim` records. The children of a funding in `lost` hold none.
 */
export function assetHtlcHeldOutpoints(
	records: OutputClaims,
	payoutOf: PayoutOf,
	lost?: ReadonlySet<string>
): Set<string> {
	return new Set(
		coinHolds(byTemplate(records), payoutOf, lost).flatMap(({ held }) => [
			...held
		])
	);
}

type ClaimStorage = IFinalOpeningRuntime['storage'];

const recordedHolds = (
	storage: ClaimStorage,
	id: string
): { records: Map<string, Transaction>; holds: ICoinHold[] } => {
	const readers = recordsClaims(storage)
		? finalBranchReaders(storage)
		: undefined;
	const records = byTemplate(readers?.finalOutputClaimRecords(id) ?? []);
	const holds = coinHolds(
		records,
		(txid, index, g) =>
			storage.assetOpeningPayout(
				id,
				txid,
				undefined,
				index,
				undefined,
				...(g ? [g] : [])
			) ?? undefined
	);
	return { records, holds };
};

/** Whether a child or a claim of the channel holds a coin. */
export const claimsHoldCoins = (storage: ClaimStorage, id: string): boolean =>
	recordedHolds(storage, id).holds.some(({ held }) => held.size > 0);

/** A coin that something on another commitment holds, as the wallet gives it back by name. */
interface ISpareCoin {
	spec: { prevTx: Buffer; prevOutputIndex: number; sequence: number };
	value: number;
	/** What spends it there. */
	by: string[];
	/** Where that gives its change. */
	change: Buffer;
}

/**
 * The coins that the claims and children on the channel's other commitments
 * hold, less those that something on `commitment` has. Only one commitment can
 * be in a block, so a coin can serve one claim on each.
 */
function spareClaimCoins(
	storage: ClaimStorage,
	id: string,
	commitment: string
): ISpareCoin[] {
	const { records, holds } = recordedHolds(storage, id);
	const here = holds.filter(({ from }) => from.includes(commitment));
	const others = holds.filter(({ from }) => !from.includes(commitment));
	const taken = new Set(here.flatMap(({ held }) => [...held]));
	const parents = new Set(others.flatMap(({ from }) => from));
	/** What builds on another commitment is gone with it, and so is what it gave back. */
	const gone = (txid: string): boolean =>
		parents.has(txid) ||
		!!records.get(txid)?.ins.some((input) => gone(idOf(input)));
	const coins: ISpareCoin[] = [];
	for (const { by, held, change } of others)
		for (const outpoint of held) {
			const [txid, index] = outpoint.split(':');
			const coin = records.get(txid)?.outs[Number(index)];
			if (!coin || taken.has(outpoint) || gone(txid)) continue;
			taken.add(outpoint);
			coins.push({
				spec: {
					prevTx: records.get(txid)!.toBuffer(),
					prevOutputIndex: Number(index),
					sequence: 0xfffffffd
				},
				value: coin.value,
				by,
				change: change ?? coin.script
			});
		}
	return coins;
}

/**
 * Under mainnet's rules, the fee wallet as the claims on one commitment of an
 * asset channel see it. It first gives them the spare coins of the others: the
 * smallest that pays alone, else the largest first, and only then its own.
 */
export function claimWallet(
	wallet: ClaimWalletCalls | null | undefined,
	storage: ClaimStorage,
	id: string,
	commitment: string
): ClaimWalletCalls | null | undefined {
	if (!paysAssetHtlcClaims(wallet)) return wallet;
	return {
		pledgeTransactionInputs: (raw) => wallet.pledgeTransactionInputs(raw),
		restoreFeeBumpInputs: (specs, how) =>
			wallet.restoreFeeBumpInputs(specs, how),
		selectFeeBumpInputs: async (amount, feeratePerKw, opts) => {
			const cost = (weight: number): bigint =>
				spliceFeeSats(weight, feeratePerKw);
			/** What so many coins must bring, as the wallet itself counts it. */
			const target = (coins: number): bigint =>
				amount +
				cost(coins * P2WPKH_INPUT_WEIGHT + outputWeight(22)) +
				P2WPKH_DUST_LIMIT;
			const spare = spareClaimCoins(storage, id, commitment)
				.filter(({ value }) => BigInt(value) > cost(P2WPKH_INPUT_WEIGHT))
				.sort((a, b) => a.value - b.value);
			const alone = spare.findIndex(({ value }) => BigInt(value) >= target(1));
			const small = spare.splice(0, alone < 0 ? spare.length : alone);
			const inputs: ISpliceWalletInput[] = [];
			let sum = 0n;
			for (const { spec, by, change } of [...spare, ...small.reverse()]) {
				try {
					inputs.push(
						...(await wallet.restoreFeeBumpInputs([spec], { spentBy: by }))
					);
				} catch {
					// No longer the wallet's.
					continue;
				}
				sum = inputs.reduce((a, { value }) => a + value, 0n);
				if (sum >= target(inputs.length))
					return { inputs, changeScript: change };
			}
			const short = amount + cost(inputs.length * P2WPKH_INPUT_WEIGHT) - sum;
			const own = await wallet.selectFeeBumpInputs(
				short > 0n ? short : 1n,
				feeratePerKw,
				opts
			);
			return { ...own, inputs: [...inputs, ...own.inputs] };
		},
		recheck: (inputs, output) => {
			const taken = new Set(
				recordedHolds(storage, id)
					.holds.filter(
						({ from, at }) =>
							from.includes(commitment) &&
							!(at?.txid === idOf(output) && at.index === output.index)
					)
					.flatMap(({ held }) => [...held])
			);
			for (const { prevTx, prevOutputIndex } of inputs)
				if (
					taken.has(
						Transaction.fromBuffer(prevTx).getId() + ':' + prevOutputIndex
					)
				)
					throw Error(CLAIM_RAISE_TEXTS.coinTaken);
		}
	};
}

/** The outputs whose claims hold coins and are not on the commitment `close`. */
export const otherClaims = (
	storage: ClaimStorage,
	id: string,
	close: string
): { txid: string; index: number }[] =>
	recordedHolds(storage, id).holds.flatMap(({ at, from }) =>
		at && !from.includes(close) ? [at] : []
	);
