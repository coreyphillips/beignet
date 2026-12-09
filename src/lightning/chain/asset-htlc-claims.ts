import {
	confirmAssetPayout,
	detached,
	retainAssetPayout
} from './asset-payout-receipt';
import { Transaction } from 'bitcoinjs-lib';
import type {
	IAssetOpeningHtlcPayout,
	IAuxiliaryDualFunding
} from '../channel/asset-opening-provider';
import type { IFinalOpeningRuntime } from '../channel/final-opening-runtime';
import { decodeAssetUpdateIntent } from '../channel/asset-splice-update-intent';
import type { IAssetSpliceLeaves } from '../channel/final-opening-commitment';
import { sha256 } from '../crypto/provider';
import { derivePrivateKey, deriveRevocationPrivkey } from '../keys/derivation';
import { getPerCommitmentPoint } from '../channel/channel-helpers';
import { deriveChannelKeys } from '../keys/wallet-keys';
import { decodeCommitmentSignedMessage } from '../message/channel-commitment';
import { MessageType } from '../message/types';
import {
	buildTaprootSecondLevelOutput,
	tweakTaprootKeyPathPrivkey
} from '../script/commitment-taproot';
import { verifyTaprootHtlcLeaf } from '../script/htlc-taproot';
import {
	assetUpdateHistory,
	inFlightAssetUpdates
} from '../storage/asset-update-history';
import { assetUpdateOutbox } from '../storage/asset-update-outbox';
import {
	publishableAssetSpliceEvidence,
	type AssetSpliceExitEvent
} from '../storage/asset-splice-exit-proofs';
import { assetSpliceSignatureFrame } from '../storage/asset-splice-release-replay';
import { assetHtlcSweepSigner, checkSponsoredHtlc } from './asset-htlc-bitcoin';
import { assetHtlcVirtualSigner } from './asset-htlc-signing';
import {
	type matchedAssetPayoutViews,
	retainedAssetFundingLineage
} from './asset-splice-output-view';
import {
	ASSET_HTLC_FAIL_BACK_DEPTH,
	finalHtlcClaim,
	type IFinalOutputClaim
} from './final-output-claims';

type Match = ReturnType<typeof matchedAssetPayoutViews>[number];

type Purpose = IAssetOpeningHtlcPayout['kind'];
type History = ReturnType<typeof assetUpdateHistory>;

/**
 * The private splice profile's chain rules for asset HTLCs (#2187 Step 6a,
 * sections 3 and 4.2), given only with the switch on and a host that
 * declares the payments version.
 */
export interface IProfileClaims {
	/** The preimage this node decided to settle a received HTLC with. */
	decided(hash: Buffer, htlcId: bigint): Buffer | undefined;
	/** An offered HTLC with no output on the commitment, with a disclosed preimage. */
	absent?(hash: Buffer, htlcId: bigint, preimage?: Buffer): void;
}

/** The fulfils of every intent stage, either version (#2187 Step 3a, 3.5). */
function disclosedPreimages(
	history: History,
	id: string,
	initiator: boolean
): Buffer[] {
	return [...history.stages]
		.filter(
			([stage]): boolean =>
				stage.endsWith('/intent') || stage.endsWith('/intent-v2')
		)
		.flatMap(
			([, bytes]): ReturnType<typeof decodeAssetUpdateIntent> =>
				decodeAssetUpdateIntent(id, initiator, Buffer.from(bytes, 'hex'))
		)
		.flatMap((change): Buffer[] =>
			change.kind === 'fulfill' ? [change.preimage] : []
		);
}

/**
 * #2187 Step 6a (section 4.2 with v1.1 MUST-1): the offered HTLCs with
 * allocations of the acknowledged state and of the one state above it
 * (secured, or in flight once this side signed it) that have no output on
 * the commitment, each with a preimage a fulfil disclosed. A peer that
 * broadcasts the state above the acknowledged one may have taken an HTLC
 * there, so its preimage ends it fulfilled, not failed.
 */
function absentOffered(
	storage: IFinalOpeningRuntime['storage'],
	id: string,
	match: Match
): { hash: Buffer; htlcId: bigint; preimage?: Buffer }[] {
	const history = match.history ?? assetUpdateHistory(storage, id);
	// The acknowledged state, by assetSpliceUpdateHead's rule.
	const newest = history.latest;
	const last = newest ? BigInt(newest.height) : 0n;
	const acknowledged =
		newest &&
		(history.seedHeight === last ||
			(history.stages.has(last + '/local-revoke') &&
				history.stages.has(last + '/peer-revoke')));
	const current = acknowledged ? newest : history.states.get(last - 1n);
	const above = current ? BigInt(current.height) + 1n : 1n;
	const next =
		history.states.get(above) ??
		(history.stages.has(above + '/local-commits')
			? inFlightAssetUpdates(history).get(above)
			: undefined);
	const outputs = new Set(
		match.view.htlcs
			.filter((h): boolean => h.htlc.offeredBy === 'local')
			.map((h): string => String(h.htlc.id))
	);
	const opening = storage.loadFinalDaemonOpening(id)!;
	const disclosed = disclosedPreimages(
		history,
		id,
		opening.candidate.isInitiator
	);
	const found = new Map<
		string,
		{ hash: Buffer; htlcId: bigint; preimage?: Buffer }
	>();
	for (const h of [...(current?.htlcs ?? []), ...(next?.htlcs ?? [])]) {
		if (
			h.offeredBy !== 'local' ||
			!h.allocations.length ||
			outputs.has(h.id) ||
			found.has(h.id)
		)
			continue;
		const hash = Buffer.from(h.paymentHash, 'hex');
		found.set(h.id, {
			hash,
			htlcId: BigInt(h.id),
			preimage: [...disclosed, storage.loadPreimage(h.paymentHash)].find(
				(p): p is Buffer => !!p && p.length === 32 && sha256(p).equals(hash)
			)
		});
	}
	return [...found.values()];
}

export function assetHtlcClaims(
	runtime: IFinalOpeningRuntime,
	id: string,
	parent: Transaction,
	destination: Buffer,
	rate: number,
	match: Match,
	provider?: IAuxiliaryDualFunding,
	trimmed?: (hash: Buffer, htlcId: bigint, preimage?: Buffer) => void,
	payments?: IProfileClaims
): IFinalOutputClaim[] {
	const { storage } = runtime,
		{ view, point, state, holder } = match;
	// A pending conversion's candidate has an empty HTLC ledger (#2151 step 2b).
	if (match.conversion) return [];
	// #2187 Step 6a (section 4.2): before the early returns, since a
	// commitment with no HTLC output can still end one. A throw reports
	// nothing and builds every claim.
	if (payments?.absent && storage.canRecoverAssetSplice) {
		let absent: ReturnType<typeof absentOffered> = [];
		try {
			absent = absentOffered(storage, id, match);
		} catch {
			absent = [];
		}
		for (const a of absent)
			try {
				payments.absent(a.hash, a.htlcId, a.preimage);
			} catch {
				// The watcher's report is contained; no claim is lost to it.
			}
	}
	if (
		!storage.canRecoverAssetSplice ||
		(!view.htlcs.length && (!trimmed || state === 0n))
	)
		return [];
	const opening = storage.loadFinalDaemonOpening(id)!;
	const history = match.history ?? assetUpdateHistory(storage, id),
		secured = history.states.get(state),
		// A peer commitment we signed in an unsecured round names the same obligations.
		ledger =
			secured ??
			(holder === 'remote'
				? inFlightAssetUpdates(history).get(state)
				: undefined);
	if (!ledger) throw Error('Missing signed asset HTLC state');
	// A version 2 round's intent is staged as `intent-v2` (#2187 Step 3a, 3.5).
	const disclosures = disclosedPreimages(
		history,
		id,
		opening.candidate.isInitiator
	);
	const preimageFor = (hash: Buffer): Buffer | undefined =>
		[...disclosures, storage.loadPreimage(hash.toString('hex'))].find(
			(p): p is Buffer => !!p && p.length === 32 && sha256(p).equals(hash)
		);
	if (trimmed) {
		const offeredOutputs = new Set(
			view.htlcs
				.filter((h) => h.htlc.offeredBy === 'local')
				.map((h) => String(h.htlc.id))
		);
		for (const h of ledger.htlcs) {
			if (h.offeredBy !== 'local' || offeredOutputs.has(h.id)) continue;
			if (h.allocations.length)
				throw Error('Signed asset HTLC missing its commitment output');
			const hash = Buffer.from(h.paymentHash, 'hex');
			trimmed(hash, BigInt(h.id), preimageFor(hash));
		}
	}
	if (!view.htlcs.length) return [];
	const keys = deriveChannelKeys(
		runtime.root,
		1,
		opening.session.channelKeyIndex
	);
	const local = holder === 'local';
	if (
		local &&
		!getPerCommitmentPoint(keys.perCommitmentSeed, state).equals(point)
	)
		throw Error('Local HTLC commitment point differs from this device');
	const htlcKey = derivePrivateKey(
			keys.htlcBasepointSecret,
			point,
			keys.channelBasepoints.htlcBasepoint
		),
		delayedKey = derivePrivateKey(
			keys.delayedPaymentBasepointSecret,
			point,
			keys.channelBasepoints.delayedPaymentBasepoint
		);
	const revoked =
		match.revoked &&
		deriveRevocationPrivkey(
			keys.revocationBasepointSecret,
			match.revoked,
			keys.channelBasepoints.revocationBasepoint,
			point
		);
	let signed: ReturnType<typeof decodeCommitmentSignedMessage> | undefined;
	if (local) {
		if (!secured) throw Error('Missing signed asset HTLC state');
		const memberIndex = secured.members.findIndex(
			(b) => Transaction.fromHex(b.localCommitment).getId() === parent.getId()
		);
		let raw =
			memberIndex < 0
				? undefined
				: Buffer.from(secured.peerCommitments[memberIndex], 'hex');
		if (!raw) {
			const receipt = publishableAssetSpliceEvidence(
				storage.readAssetSpliceJournal<AssetSpliceExitEvent>(id).records,
				id
			).find(
				(r) =>
					r.stateNumber === String(state) &&
					Transaction.fromHex(r.candidate.localCommitment).getId() ===
						parent.getId()
			);
			if (receipt)
				raw = assetSpliceSignatureFrame(
					storage,
					id,
					receipt.finalDigest,
					false,
					MessageType.COMMITMENT_SIGNED
				);
		}
		if (!raw)
			throw Error('Missing peer signatures for this observed HTLC commitment');
		signed = decodeCommitmentSignedMessage(raw, { customRecords: true });
		if (
			signed.channelId.toString('hex') !== id ||
			!signed.fundingTxid?.equals(parent.ins[0].hash) ||
			signed.htlcSignatures.length !== view.htlcs.length ||
			view.htlcs.some(
				(h, i) =>
					!verifyTaprootHtlcLeaf(
						h.digest,
						view.keys.remoteHtlcPubkey,
						signed!.htlcSignatures[i]
					)
			)
		)
			throw Error('Peer HTLC signatures differ from the observed commitment');
	}
	// #2187 Step 6a (section 3): with the profile's rules a received HTLC is
	// claimed only by this side's fulfil or the node's decision, never by a
	// stored invoice preimage. Either read that throws reads as none.
	let own: ReturnType<typeof assetUpdateOutbox>['ownResolutions'] | undefined;
	const decidedPreimage = (
		rules: IProfileClaims,
		hash: Buffer,
		htlcId: bigint
	): Buffer | undefined => {
		const matches = (p: Buffer | undefined): p is Buffer =>
			!!p && p.length === 32 && sha256(p).equals(hash);
		try {
			own ??= assetUpdateOutbox(storage, id).ownResolutions;
		} catch {
			own = new Map();
		}
		const fulfil = own.get('peer/' + htlcId);
		if (fulfil?.kind === 'fulfill' && matches(fulfil.preimage))
			return fulfil.preimage;
		try {
			const decided = rules.decided(hash, htlcId);
			return matches(decided) ? decided : undefined;
		} catch {
			return undefined;
		}
	};
	return view.htlcs.flatMap((h, i) => {
		const { htlc } = h,
			offered = htlc.offeredBy === 'local';
		const obligation = ledger.htlcs.find(
			(v) => v.id === String(htlc.id) && v.offeredBy === htlc.offeredBy
		);
		if (
			!obligation ||
			obligation.paymentHash !== htlc.paymentHash.toString('hex') ||
			obligation.cltvExpiry !== htlc.cltvExpiry ||
			obligation.amountMsat !== String(htlc.amountMsat)
		)
			throw Error('HTLC differs from the signed obligation');
		const allocations = obligation.allocations.map((a) => ({
			assetId: a.assetId,
			units: BigInt(a.units)
		}));
		const leaves: IAssetSpliceLeaves = match.assets;
		const aux = leaves.htlcs?.find(
			(a) => a.offeredBy === htlc.offeredBy && a.id === htlc.id
		);
		if (!!aux !== !!allocations.length)
			throw Error(
				'HTLC asset recovery leaves differ from the signed allocations'
			);
		const second = buildTaprootSecondLevelOutput(
			view.keys.revocationPubkey,
			view.keys.localDelayedPubkey,
			view.toSelfDelay,
			undefined,
			aux ? { finalLeaf: aux.secondLevel } : 'final'
		);
		const preimage =
			payments && !offered
				? decidedPreimage(payments, htlc.paymentHash, htlc.id)
				: preimageFor(htlc.paymentHash);
		const claim = finalHtlcClaim({
			h,
			parent,
			local,
			revoked,
			delayedKey,
			htlcKey,
			destination: aux
				? Buffer.concat([Buffer.of(0x51, 32), Buffer.alloc(32)])
				: destination,
			feeRate: rate,
			preimage,
			peerSignature: signed?.htlcSignatures[i],
			second,
			toSelfDelay: view.toSelfDelay
		});
		if (!claim) return [];
		if (!aux) return [claim];
		const kind: Purpose = revoked
			? 'htlc_revocation'
			: local
			? offered
				? 'htlc_second_level_timeout'
				: 'htlc_second_level_success'
			: offered
			? 'htlc_timeout'
			: 'htlc_success';
		const bind = (
			plain: IFinalOutputClaim,
			source: Transaction,
			purpose: Purpose
		): IFinalOutputClaim => {
			const template = plain.tx && detached(plain.tx);
			const wrapped: IFinalOutputClaim = {
				...plain,
				confirmedOnly: true,
				tx: null,
				sponsor: false,
				child: undefined
			};
			if (!plain.sponsor)
				wrapped.confirmAssetPayout = confirmAssetPayout(
					storage,
					provider,
					id,
					source.getId(),
					plain.outputIndex
				);
			if (
				!template ||
				provider?.assetSpliceRecoveryVersion !== 1 ||
				!provider.recoverHtlc
			)
				return wrapped;
			const sponsored = plain.sponsor;
			if (sponsored) {
				wrapped.tx = detached(template);
				wrapped.sponsor = true;
			}
			wrapped.recover = async (feeTx) => {
				const retained = storage.assetOpeningPayout(
					id,
					source.getId(),
					undefined,
					plain.outputIndex
				);
				if (retained) return Transaction.fromBuffer(retained);
				const draft = detached(template);
				if (sponsored) checkSponsoredHtlc(template, feeTx);
				else draft.setWitness(0, []);
				const childSpend = purpose.startsWith('second_level_');
				const secret = revoked
					? tweakTaprootKeyPathPrivkey(
							revoked,
							childSpend ? second.merkleRoot : h.tree.merkleRoot
					  )
					: childSpend
					? delayedKey
					: htlcKey;
				const leaf = revoked
					? undefined
					: childSpend
					? second.delay
					: offered
					? h.tree.timeout
					: h.tree.success;
				const bitcoin = assetHtlcSweepSigner(
					template,
					source.outs[plain.outputIndex],
					secret,
					leaf
				);
				const context = {
					walletGeneration: 5 as const,
					fundingLineage:
						match.lineage?.map((e) => ({ ...e })) ??
						retainedAssetFundingLineage(
							storage,
							id,
							opening.candidate,
							Buffer.from(parent.ins[0].hash).reverse().toString('hex'),
							parent.ins[0].index
						),
					candidate: JSON.parse(
						JSON.stringify(opening.candidate)
					) as typeof opening.candidate,
					holder,
					virtualPayout: {
						channelId: id,
						fundingTxid: Buffer.from(parent.ins[0].hash)
							.reverse()
							.toString('hex'),
						fundingOutputIndex: parent.ins[0].index,
						stateNumber: String(state),
						revocationPubkey: Buffer.from(view.keys.revocationPubkey)
					},
					fundingProofs: Buffer.from(match.fundingProofs, 'hex'),
					exitProofs: Buffer.from(match.exitProofs, 'hex'),
					commitment: detached(parent),
					parent: detached(source),
					outputIndex: plain.outputIndex,
					commitmentOutputIndex: h.outputIndex,
					kind: purpose,
					htlc: {
						...htlc,
						paymentHash: Buffer.from(htlc.paymentHash),
						allocations: allocations.map((a) => ({ ...a }))
					},
					keys: {
						localDelayedPubkey: Buffer.from(view.keys.localDelayedPubkey),
						remotePaymentPubkey: Buffer.from(view.keys.remotePaymentPubkey),
						revocationPubkey: Buffer.from(view.keys.revocationPubkey),
						localHtlcPubkey: Buffer.from(view.keys.localHtlcPubkey),
						remoteHtlcPubkey: Buffer.from(view.keys.remoteHtlcPubkey)
					},
					toSelfDelay: view.toSelfDelay,
					preimage: preimage
						? Buffer.from(preimage)
						: childSpend
						? source.ins[plain.outputIndex]?.witness.find(
								(w) => w.length === 32 && sha256(w).equals(htlc.paymentHash)
						  )
						: undefined,
					peerHtlcSignatures: signed?.customRecords?.get(65537n),
					childSignatureIndex: i,
					secondLevelTemplate: detached(h.secondLevelTx),
					transaction: detached(sponsored ? feeTx! : draft)
				};
				let active = true;
				const virtual = assetHtlcVirtualSigner(
					context,
					h,
					htlcKey,
					delayedKey,
					revoked
				);
				let payout: Transaction | null;
				try {
					payout = await provider.recoverHtlc!({
						...context,
						signVirtual(spend) {
							if (!active) throw Error('Expired HTLC signing callback');
							return virtual(spend);
						},
						signSweep(tx) {
							if (sponsored || !active)
								throw Error('Invalid HTLC signing stage');
							return bitcoin.sign(tx);
						}
					});
				} finally {
					active = false;
				}
				if (!payout) return null;
				if (
					sponsored
						? !feeTx!.toBuffer().equals(payout.toBuffer())
						: !bitcoin.accepts(payout)
				)
					throw Error('Wallet returned an unauthorized asset HTLC transaction');
				if (!sponsored)
					return retainAssetPayout(
						storage,
						provider,
						id,
						source.getId(),
						plain.outputIndex,
						payout
					);
				return Transaction.fromBuffer(
					storage.assetOpeningPayout(
						id,
						source.getId(),
						payout.toBuffer(),
						plain.outputIndex
					)!
				);
			};
			return wrapped;
		};
		const resolved = bind(claim, parent, kind);
		// #2187 Step 6a (section 4.1): the profile's offered HTLC ends on the
		// chain at 6 blocks, whatever its claim's tx, and a penalty's spend
		// ends it too.
		if (payments && offered) {
			resolved.failBackDepth = ASSET_HTLC_FAIL_BACK_DEPTH;
			resolved.htlcId = htlc.id;
		}
		if (claim.child)
			resolved.child = (spend, index) => {
				const input = spend.ins[index];
				if (
					!input ||
					spend.version !== h.secondLevelTx.version ||
					spend.locktime !== h.secondLevelTx.locktime ||
					!input.hash.equals(parent.getHash()) ||
					input.index !== h.outputIndex ||
					input.sequence !== h.secondLevelTx.ins[0].sequence
				)
					return null;
				const child = claim.child!(spend, index);
				return (
					child &&
					bind(
						child,
						spend,
						revoked ? 'second_level_revocation' : 'second_level_delayed'
					)
				);
			};
		return [resolved];
	});
}
