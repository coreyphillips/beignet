import {
	confirmAssetPayout,
	detached,
	ownAssetPayout,
	retainAssetPayout
} from './asset-payout-receipt';
import { AssetClaimBudget } from './asset-claim-budget';
import { assetHtlcClaims, type IProfileClaims } from './asset-htlc-claims';
import {
	waitsForEstimate,
	type ClaimAt,
	type ClaimFee,
	type IFinalClaimRules
} from './claim-raise';
import {
	cappedClaimRate,
	keptClaimRate,
	leastFees,
	PLAIN_RATE,
	restFee
} from './final-claim-fees';
import { assetAnchorClaim } from './asset-anchor-child';
import { markAssetCloseBuild } from './asset-close-recovery';
import { markFinalClose, partsOfCommitment } from './final-close';
import type { IExitWorth } from './exit-child-price';
import { ecc } from '../../utils/ecc';
import { getPublicKey, privateAdd } from '../crypto/ecdh';
import { Transaction } from 'bitcoinjs-lib';
import type { IAuxiliaryDualFunding } from '../channel/asset-opening-provider';
import {
	matchedAssetPayoutViews,
	retainedAssetFundingLineage
} from './asset-splice-output-view';
import { generateFromSeed, MAX_INDEX } from '../keys/shachain';
import type { IFinalOpeningRuntime } from '../channel/final-opening-runtime';
import type { IFinalChannelFunding } from '../storage/final-branch-readers';
import {
	finalChannelKeys,
	finalNetworkOf
} from '../storage/final-wallet-network';
import {
	assetPayoutRevocationTweak,
	type IAssetPayoutScope
} from '../channel/asset-payout-revocation';
import { derivePrivateKey, deriveRevocationPrivkey } from '../keys/derivation';
import {
	buildTaprootToLocalOutput,
	buildTaprootToRemoteOutput,
	type ITaprootLeafSpend
} from '../script/commitment-taproot';
import { tapleafHash, signTaprootHtlcLeaf } from '../script/htlc-taproot';
import { MAX_STANDARD_TX_WEIGHT } from '../interactive-tx/validation';
import {
	commitmentClaims,
	finalLeafClaim,
	type IFinalOutputClaim,
	recordedChannelType,
	resting,
	rising
} from './final-output-claims';
import { laterCommitment } from './later-commitment';

/** What the wallet host's payout of a balance weighs at most, in vB: one input, one output. */
const PAYOUT_VBYTES = 155;
/** What it leaves in that output at least, in sats. */
const PAYOUT_DUST = 330;

/**
 * The rate at which the wallet host pays a balance of `value` sats out, or
 * undefined while it waits: the host keeps the first payout that it makes.
 * Under mainnet's rules this side's own goes at 1 sat/vB above the live rate,
 * or at that rate if it is too small for more, and one that the peer revoked at
 * the deadline `rate`. That one may take all the sats: what the asset with them
 * is worth is not known here.
 */
function payoutRate(o: {
	outpoint: string;
	value: number;
	rate: number;
	rules: IFinalClaimRules | undefined;
	at: ClaimAt | undefined;
	/** The blocks until its own claim of it can be in one. */
	delay: number;
	/** The peer's delay on one that it revoked. */
	penalty?: number;
}): number | undefined {
	const { outpoint, value, rules, at } = o;
	if (!rules) return o.rate;
	if (o.penalty !== undefined) {
		// The peer can take it back once its delay is over.
		const late = !!at && 2 * (at.tip - at.sourceHeight) >= o.penalty;
		return !late && waitsForEstimate(rules, outpoint)
			? undefined
			: cappedClaimRate(
					// The pass's rate can still be from before the estimate.
					Math.max(o.rate, 1.5 * (rules.live ?? 0)),
					value - PAYOUT_DUST,
					PAYOUT_VBYTES
			  );
	}
	const claim = { relativeDelay: o.delay, absoluteHeight: 0 };
	if (waitsForEstimate(rules, outpoint, claim, at)) return undefined;
	const fee = (rate: number): number | undefined =>
		restFee(value, rate, PAYOUT_VBYTES);
	const kept = fee(keptClaimRate(rules.live));
	// Where that leaves too little, the least that can go.
	const sats =
		kept !== undefined && value - kept < PAYOUT_DUST
			? fee(rules.live ?? PLAIN_RATE)
			: kept;
	return sats === undefined ? undefined : sats / PAYOUT_VBYTES;
}

/** Identify the wallet's output by reconstructing the complete signed commitment and its tree. */
export function assetOpeningOutputClaims(
	runtime: IFinalOpeningRuntime,
	channelId: Buffer,
	observed: Transaction,
	destination: Buffer,
	feeRate: number,
	provider?: IAuxiliaryDualFunding,
	trimmed?: (hash: Buffer, htlcId: bigint, preimage?: Buffer) => void,
	branch?: IFinalChannelFunding,
	/** The private splice profile's claim rules (#2187 Step 6a, section 3). */
	payments?: IProfileClaims,
	rules?: IFinalClaimRules
): IFinalOutputClaim[] {
	const { storage, root } = runtime,
		id = channelId.toString('hex');
	if (
		!storage.canOpenDualFundedAssets ||
		!Number.isFinite(feeRate) ||
		feeRate <= 0
	)
		return [];
	// The exit is not selected here: a commitment is claimed also while the
	// requested exit cannot be (#2363).
	const candidate = storage.loadFinalOpening(id),
		session = storage.loadFinalOpeningSession(id);
	// A branch (#2151 step 2b) carries its own asset base, also on a plain
	// opening. Collateral stays keyed by the current asset markers: an old
	// asset era after a record to plain has no marker and no listing
	// consumer, and its commitments, revoked ones too, are claimed here by
	// their branch's asset type (#2151 Step 5b, section 4).
	if (
		(!branch &&
			(recordedChannelType(storage, id) || !session?.assetEvidence)) ||
		!candidate ||
		!session ||
		!storage.loadFinalLocalTxSignatures(id)
	)
		return [];
	const parent = detached(observed);
	const keys = finalChannelKeys(
		finalNetworkOf(storage),
		root,
		session.channelKeyIndex
	);
	const [match] = matchedAssetPayoutViews(storage, id, parent, branch);
	if (!match) {
		const later = laterCommitment(runtime, id, parent);
		if (!later) return [];
		const { toLocal, toRemote } = later.view.outputMap;
		const balance = later.holder === 'local' ? toLocal : toRemote;
		// The keys tell this side's balance only where it has no units.
		return balance === undefined
			? markFinalClose([], { local: false, asset: true, later: {} })
			: commitmentClaims(runtime, id, parent, destination, feeRate, rules, {
					...later,
					asset: true,
					preimageOf: () => undefined
			  });
	}
	const {
		revoked,
		holder,
		view,
		assets,
		point,
		state,
		fundingProofs,
		exitProofs,
		splice,
		update
	} = match;
	if (revoked && !getPublicKey(revoked).equals(point))
		throw Error('Asset payout revocation differs from its commitment point');
	const virtualPayout: IAssetPayoutScope | undefined =
		storage.canRecoverAssetSplice
			? {
					channelId: id,
					fundingTxid: Buffer.from(parent.ins[0].hash)
						.reverse()
						.toString('hex'),
					fundingOutputIndex: parent.ins[0].index,
					stateNumber: String(state),
					revocationPubkey: Buffer.from(view.keys.revocationPubkey)
			  }
			: undefined;
	const balances = (revoked ? [false, true] : [false]).flatMap(
		(penalty): IFinalOutputClaim[] => {
			const local = holder === 'local' || penalty;
			const outputIndex = local
				? view.outputMap.toLocal
				: view.outputMap.toRemote;
			if (outputIndex === undefined) return [];
			const aux = local ? assets.toLocal : assets.toRemote;
			const format = aux ? { finalLeaf: aux } : 'final';
			const delay = penalty ? 0 : local ? view.toSelfDelay : 1;
			let leaf: ITaprootLeafSpend, secret: Buffer, output: Buffer;
			if (local) {
				if (
					!penalty &&
					(splice || update) &&
					!getPublicKey(
						generateFromSeed(keys.perCommitmentSeed, MAX_INDEX - state)
					).equals(point)
				)
					throw new Error(
						'Watched asset commitment point differs from this wallet'
					);
				const tree = buildTaprootToLocalOutput(
					view.keys.revocationPubkey,
					view.keys.localDelayedPubkey,
					view.toSelfDelay,
					undefined,
					format
				);
				leaf = penalty ? tree.revoke : tree.delay;
				output = tree.output;
				secret = penalty
					? deriveRevocationPrivkey(
							keys.revocationBasepointSecret,
							revoked!,
							keys.channelBasepoints.revocationBasepoint,
							point
					  )
					: derivePrivateKey(
							keys.delayedPaymentBasepointSecret,
							point,
							keys.channelBasepoints.delayedPaymentBasepoint
					  );
			} else {
				const tree = buildTaprootToRemoteOutput(
					keys.channelBasepoints.paymentBasepoint,
					undefined,
					format
				);
				leaf = tree.spend;
				output = tree.output;
				secret = keys.paymentBasepointSecret;
			}
			if (!parent.outs[outputIndex].script.equals(output))
				throw new Error('Wrong asset payout script');
			const balanceOutput = {
				outputIndex,
				relativeDelay: delay,
				absoluteHeight: 0,
				tx: null,
				assetBalanceOutput: true
			};
			if (!aux) {
				const make = (
					fee: number | ClaimFee,
					height?: number
				): IFinalOutputClaim | null =>
					finalLeafClaim(
						parent,
						outputIndex,
						output,
						leaf,
						secret,
						destination,
						fee,
						delay,
						height
					);
				// The peer can take a revoked one back once its own delay is over.
				const claim = penalty
					? rising(
							{
								rules,
								rate: feeRate,
								source: parent,
								index: outputIndex,
								kind: 'second_level_revocation',
								toSelfDelay: view.toSelfDelay
							},
							make
					  )
					: resting(parent, outputIndex, feeRate, rules, make);
				return [
					{
						...balanceOutput,
						...claim,
						...(virtualPayout && {
							matchesAssetPayout: (spend: Transaction) => {
								const witness = spend.ins.find(
									(input) =>
										input.index === outputIndex &&
										input.hash.equals(parent.getHash())
								)?.witness;
								return (
									!!witness &&
									witness.length === 3 &&
									witness[1].equals(leaf.script) &&
									witness[2].equals(leaf.controlBlock)
								);
							}
						})
					}
				];
			}
			const payoutIndex = virtualPayout ? outputIndex : undefined;
			const retained = () =>
				storage.assetOpeningPayout(id, parent.getId(), undefined, payoutIndex);
			const claim = {
				...balanceOutput,
				...(virtualPayout && {
					confirmAssetPayout: confirmAssetPayout(
						storage,
						provider,
						id,
						parent.getId(),
						outputIndex
					),
					ownAssetPayout: ownAssetPayout(
						storage,
						provider,
						id,
						parent.getId(),
						outputIndex
					)
				})
			};
			if (
				!provider ||
				(virtualPayout && provider.assetSpliceRecoveryVersion !== 1)
			)
				return [claim];
			const recover = async (
				_sponsored?: Transaction,
				at?: ClaimAt
			): Promise<Transaction | null> => {
				const cached = retained();
				if (cached) return Transaction.fromBuffer(cached);
				const satPerVbyte = payoutRate({
					outpoint: parent.getId() + ':' + outputIndex,
					value: parent.outs[outputIndex].value,
					rate: feeRate,
					rules,
					at,
					delay,
					...(penalty && { penalty: view.toSelfDelay })
				});
				if (satPerVbyte === undefined) {
					at?.waits?.('fee');
					return null;
				}
				let authorized:
						| { txid: string; index: number; stack: Buffer[] }
						| undefined,
					active = true;
				const signSweep = (
					tx: Transaction,
					prevTxs: readonly Transaction[]
				): Buffer[] => {
					if (
						!active ||
						tx.version !== 2 ||
						!tx.ins.length ||
						!tx.outs.length ||
						tx.weight() > MAX_STANDARD_TX_WEIGHT ||
						prevTxs.length !== tx.ins.length
					)
						throw new Error('Invalid asset payout transaction');
					const index = tx.ins.findIndex(
						(input) =>
							input.hash.equals(parent.getHash()) && input.index === outputIndex
					);
					if (index < 0 || tx.ins[index].sequence !== delay)
						throw new Error('Wrong asset payout outpoint or sequence');
					const seen = new Set<string>();
					const coins = tx.ins.map((input, i) => {
						const prev = prevTxs[i],
							coin = prev?.outs[input.index],
							key = input.hash.toString('hex') + ':' + input.index;
						if (
							!coin ||
							!prev.getHash().equals(input.hash) ||
							seen.has(key) ||
							(i !== index && input.hash.equals(parent.getHash()))
						)
							throw new Error('Wrong asset payout prevout');
						seen.add(key);
						return coin;
					});
					if (authorized && authorized.txid !== tx.getId())
						throw new Error('Asset payout transaction changed');
					const digest = tx.hashForWitnessV1(
						index,
						coins.map((c) => c.script),
						coins.map((c) => c.value),
						Transaction.SIGHASH_DEFAULT,
						tapleafHash(leaf.script, leaf.leafVersion)
					);
					const stack = [
						signTaprootHtlcLeaf(digest, secret),
						leaf.script,
						leaf.controlBlock
					];
					authorized = { txid: tx.getId(), index, stack };
					return stack.map((b) => Buffer.from(b));
				};
				const signedVirtual = new Map<string, Buffer>();
				const signVirtual = (assetId: string, digest: Buffer): Buffer => {
					if (
						!penalty ||
						!virtualPayout ||
						!active ||
						!Buffer.isBuffer(digest) ||
						digest.length !== 32
					)
						throw Error('Invalid asset revocation signing request');
					const previous = signedVirtual.get(assetId);
					if (previous && !previous.equals(digest))
						throw Error('Asset revocation payout changed during signing');
					const key = privateAdd(
						secret,
						assetPayoutRevocationTweak(virtualPayout, assetId)
					);
					signedVirtual.set(assetId, Buffer.from(digest));
					return signTaprootHtlcLeaf(digest, key);
				};
				let tx: Transaction | null;
				try {
					tx = await provider.recoverOutput({
						...(virtualPayout && {
							walletGeneration: 5 as const,
							fundingLineage:
								match.lineage?.map((e) => ({ ...e })) ??
								retainedAssetFundingLineage(
									storage,
									id,
									candidate,
									virtualPayout.fundingTxid,
									virtualPayout.fundingOutputIndex
								),
							virtualPayout: {
								...virtualPayout,
								revocationPubkey: Buffer.from(virtualPayout.revocationPubkey)
							}
						}),
						...(penalty && { revocation: { signVirtual } }),
						candidate: {
							...candidate,
							inputs: candidate.inputs.map((input) => ({ ...input })),
							outputSerialIds: [...candidate.outputSerialIds]
						},
						holder,
						parent: detached(parent),
						outputIndex,
						delay,
						feeRate: satPerVbyte,
						fundingProofs: Buffer.from(fundingProofs, 'hex'),
						exitProofs: Buffer.from(exitProofs, 'hex'),
						...(splice && { splice: { ...splice } }),
						...(update && { update: { ...update } }),
						signSweep
					});
				} finally {
					active = false;
				}
				if (!tx) return null;
				tx = detached(tx);
				// The host can commit its completed proof and sweep immediately before a crash.
				// Its version-one payout has one input, whose prevout is fully known here.
				if (
					!authorized &&
					tx.version === 2 &&
					tx.ins.length === 1 &&
					tx.outs.length &&
					tx.ins[0].index === outputIndex &&
					tx.ins[0].hash.equals(parent.getHash()) &&
					tx.ins[0].sequence === delay
				) {
					const stack = tx.ins[0].witness,
						coin = parent.outs[outputIndex];
					const digest = tx.hashForWitnessV1(
						0,
						[coin.script],
						[coin.value],
						Transaction.SIGHASH_DEFAULT,
						tapleafHash(leaf.script, leaf.leafVersion)
					);
					if (
						stack.length === 3 &&
						stack[1].equals(leaf.script) &&
						stack[2].equals(leaf.controlBlock) &&
						stack[0].length === 64 &&
						ecc.verifySchnorr(
							digest,
							getPublicKey(secret).subarray(1),
							stack[0]
						)
					) {
						authorized = { txid: tx.getId(), index: 0, stack };
					}
				}
				if (
					!authorized ||
					tx.getId() !== authorized.txid ||
					tx.weight() > MAX_STANDARD_TX_WEIGHT ||
					tx.ins.some((input) => !input.witness.length) ||
					tx.ins[authorized.index].witness.length !== authorized.stack.length ||
					authorized.stack.some(
						(e, i) => !e.equals(tx!.ins[authorized!.index].witness[i])
					)
				)
					throw new Error('Provider returned an unauthorized asset payout');
				if (virtualPayout)
					return retainAssetPayout(
						storage,
						provider,
						id,
						parent.getId(),
						outputIndex,
						tx
					);
				return Transaction.fromBuffer(
					storage.assetOpeningPayout(
						id,
						parent.getId(),
						tx.toBuffer(),
						payoutIndex
					)!
				);
			};
			return [{ ...claim, recover }];
		}
	);
	const budget =
		rules &&
		new AssetClaimBudget(
			storage,
			id,
			parent.getId(),
			view.htlcs.length,
			!!revoked
		);
	const htlcs = assetHtlcClaims(
		runtime,
		id,
		parent,
		destination,
		feeRate,
		match,
		provider,
		trimmed,
		payments,
		rules && budget && { rules, budget }
	);
	// #2187 Step 6c4 (1.1): this node's anchor, after the HTLC claims whose
	// `need` it reads.
	const claimHost = payments ?? rules;
	const anchor =
		claimHost && storage.canRecoverAssetSplice && (rules || !match.conversion)
			? assetAnchorClaim({
					storage,
					id,
					parent,
					match,
					keys,
					rate: feeRate,
					payments: claimHost,
					claims: htlcs,
					...(rules && {
						mainnet: {
							rules,
							// Each output with an asset of this side's is worth it.
							worth: (expiry): IExitWorth => ({
								...(expiry !== undefined && {
									payments: { value: 0, vsize: 0, expiry }
								}),
								rest: balances.length + htlcs.length,
								left: budget!.most(parent.getId())
							})
						}
					})
			  })
			: undefined;
	const built = markFinalClose(
		balances.concat(htlcs, anchor ? [anchor] : []),
		partsOfCommitment({
			view,
			of: holder === 'local' ? 'local' : revoked ? 'revoked' : 'remote',
			paymentBasepoint: keys.channelBasepoints.paymentBasepoint,
			destination,
			least: leastFees(!!rules, feeRate, true),
			assets,
			known: ({ htlc, outputIndex }): boolean => {
				const claim = htlcs.find((c) => c.outputIndex === outputIndex);
				if (claim)
					return !claim.received || !!claim.child || !!claim.confirmAssetPayout;
				// One without units has no claim at a rate that it cannot pay. This is
				// for the channel's row alone, so a read that fails costs no claim.
				try {
					return !!(payments
						? payments.decided(htlc.paymentHash, htlc.id)
						: storage.loadPreimage(htlc.paymentHash.toString('hex')));
				} catch {
					return false;
				}
			}
		})
	);
	if (!payments || !storage.canRecoverAssetSplice) return built;
	// #2360: a commitment matched with the profile's rules, so its close can
	// be read recovered; the view's HTLC outputs with no claim go with it.
	const claimed = new Set(htlcs.map((c): number => c.outputIndex));
	const unclaimed = view.htlcs.filter(
		(h): boolean => !claimed.has(h.outputIndex)
	);
	return markAssetCloseBuild(
		built,
		unclaimed.map((h): number => h.outputIndex),
		holder === 'local'
			? new Map(
					unclaimed.map((h): [number, Buffer] => [
						h.outputIndex,
						Buffer.from(h.htlc.paymentHash)
					])
			  )
			: undefined
	);
}
